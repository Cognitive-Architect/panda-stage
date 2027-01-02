import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi, type MockInstance } from 'vitest';
import { DialogueService, ProjectSchema, frameTimeMs, type Project } from '../../src/domain';
import { unchangedOffsetFrames } from '../../src/main/ipc/desktop-automation-flat-reuse';
import { rehearsalChanges } from '../../src/domain/services/RehearsalChanges';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { createDesktopFrameObservationJobs, faceRepairHasException } from '../../src/main/ipc/desktop-automation-frame-observation';
import { ExportPreparationService, MainProjectAssetReader } from '../../src/main/services/ExportPreparationService';
import { AssetCanvasImageService } from '../../src/main/services/AssetCanvasImageService';
import { recordPartSourceEvidence } from '../../src/domain/services/PartSourceEvidenceService';
import { planStoryboardQa } from '../../src/main/services/storyboard-qa';
import { ExportService, type FrameRenderer } from '../../src/main/services/ExportService';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { encodeStereoPcm16Wav } from '../../src/main/services/audio-inprocess-mixer';
import { clipObservationPcmPrefix, measureObservationPcm16, readWaveMetadata } from '../../src/shared/wave-audio-metadata';
import { FileSystemService } from '../../src/main/services/FileSystemService';
import {
  DesktopAutomationCommandSchema, DesktopAutomationSocketCommandSchema,
  type DesktopAutomationResult, type DesktopFrameObservationCommand,
} from '../../src/shared/desktop-automation-api';
import { DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../src/shared/export-output-profile';
import { applyPngOffsets, extractPngOffsetContinuation, type ExportEncodePngBatchRequest, ExportLoadFormalRequestSchema, type ExportLoadFormalRequest, type ExportRenderFrameRequest } from '../../src/shared/export-types';
import { buildProject, IDS } from './domain/testProject';
import { RehearsalChangeSchema } from '../../src/shared/desktop-automation-rehearsal-api';
import { buildFaceRepairFixture } from '../helpers/faceRepairFixture';
import { buildBoneFixture, withBones, withClip } from '../helpers/boneTreeFixtures';

const jobId = '10000000-0000-4000-8000-000000000100';
const secondJobId = '10000000-0000-4000-8000-000000000101';
const secondShotId = '50000000-0000-4000-8000-000000000002';
const controlId = '60000000-0000-4000-8000-000000000004';

function data(result: DesktopAutomationResult) {
  expect(result.ok, result.ok ? undefined : result.message).toBe(true);
  if (!result.ok) throw new Error(result.message);
  return result.data;
}

type FixtureRequest = DesktopFrameObservationCommand & {
  samples: Extract<DesktopFrameObservationCommand['samples'], { kind: 'times' }>;
};

async function fixture(run: (setup: {
  request: FixtureRequest;
  root: string;
  observation: ReturnType<typeof createDesktopFrameObservationJobs>;
  renders: ExportRenderFrameRequest[];
  nativeStarts: MockInstance<ExportService['startPngSequenceExport']>;
  soundtrackMixes: MockInstance<ExportService['renderObservationSoundtrack']>;
  renderer: FrameRenderer;
  loads: ExportLoadFormalRequest[];
  releaseJob: ReturnType<typeof vi.fn<(id: string) => void>>;
  result(targetJobId?: string): Promise<Record<string, unknown>>;
  moveControl(x: number): void;
  reopenProject(): void;
  replaceSnapshot(next?: Project): void;
  readProject(): Project;
}) => Promise<void>, authored = false, animated = false, canLeaseRenderer = () => true,
  waitForRenderer?: (signal: AbortSignal) => Promise<(() => void) | void>, projectOverride?: Project, actualSound: boolean | number | Uint8Array = false, readVisualEpoch?: () => string | undefined) {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-observe-test-'));
  const base = buildProject();
  const original = { ...base.shots[0]!, backgroundLayerId: null, layers: [] };
  const control = {
    ...base.shots[0]!.layers[1]!, id: controlId, source: { kind: 'control' as const }, x: 120, y: 90, zIndex: 0,
  };
  const second = { ...original, id: secondShotId, layers: [control], ...(animated ? {
    camera: { mode: 'manual', keys: [
      { timeMs: 0, centerX: 960, centerY: 540, zoom: 1.5, rotationDeg: 0, interpolationToNext: 'linear' },
      { timeMs: 1000, centerX: 1160, centerY: 540, zoom: 1.5, rotationDeg: 0, interpolationToNext: 'linear' },
    ] },
    timelineEvents: [{ id: '10000000-0000-4000-8000-000000000118', type: 'move', layerId: controlId,
      startMs: 0, endMs: 1500, from: { x: 120, y: 90 }, to: { x: 270, y: 90 }, easing: 'linear' }],
  } : {}) };
  let project = projectOverride ?? ProjectSchema.parse({ ...base, assets: [], characters: [], voiceProfiles: [], shots: [original, second] });
  if (actualSound) {
    const bytes = actualSound instanceof Uint8Array ? actualSound : await readFile('tests/fixtures/assets/熊猫 声音.wav');
    const id = randomUUID();
    await mkdir(path.join(root, 'assets'), { recursive: true });
    await writeFile(path.join(root, 'assets/voice.wav'), bytes);
    project = ProjectSchema.parse({ ...project,
      assets: [{ id, name: 'Existing audio fixture', kind: 'audio', mimeType: 'audio/wav', relativePath: 'assets/voice.wav',
        durationMs: 250, sha256: createHash('sha256').update(bytes).digest('hex') }],
      shots: project.shots.map(shot => shot.id !== secondShotId ? shot : { ...shot, audioClips:
        Array.from({ length: typeof actualSound === 'number' ? actualSound : 1 }, (_, index) =>
          ({ id: randomUUID(), name: 'Existing audio fixture', assetId: id, role: 'sfx',
            startMs: index * 250, endMs: (index + 1) * 250, offsetMs: 0, volume: actualSound instanceof Uint8Array ? 1.5 : 1 })),
      }) });
  }
  if (authored) project = new DialogueService().createManyTimed(project, { shotId: secondShotId, lines: [{
    text: '开始。', speakerType: 'narrator', startMs: 500, endMs: 1000, durationMode: 'manual',
  }] }).project;
  let revision = 8;
  let instanceId = 1;
  const moveControl = (x: number) => {
    project = { ...project, shots: project.shots.map(shot => shot.id !== secondShotId ? shot : {
      ...shot, layers: shot.layers.map(layer => layer.id !== controlId ? layer : { ...layer, x }),
    }) };
    revision++;
  };
  const loads: ExportLoadFormalRequest[] = [];
  const renders: ExportRenderFrameRequest[] = [];
  const releaseJob = vi.fn<(id: string) => void>();
  const renderer: FrameRenderer = {
    loadProbe: async () => { throw new Error('Observation may not use probe rendering.'); },
    loadFormal: async request => {
      const parsed = ExportLoadFormalRequestSchema.parse(request);
      loads.push({ ...parsed, project: ProjectSchema.parse(parsed.project) });
      return { jobId: request.jobId, acknowledged: true };
    },
    renderFrame: async request => {
      renders.push(request);
      const load = loads.find(entry => entry.jobId === request.jobId)!;
      const { width, height } = load.observationRegion ?? load.renderSettings!;
      // The adapter simulates capture; dimensions, staging, and publication are checked by real ExportService.
      const pngBytes = Buffer.alloc(26);
      Buffer.from('89504e470d0a1a0a', 'hex').copy(pngBytes);
      pngBytes.writeUInt32BE(width, 16);
      pngBytes.writeUInt32BE(height, 20);
      // The native soundtrack fixture also carries actual complete PNG bytes
      // (still an adapter capture, not an original installed-product frame).
      return { ...request, width, height, pngBytes: actualSound
        ? new Uint8Array(encodeRgbaPng({ width, height, data: new Uint8Array(width * height * 4).fill(255) })) : pngBytes };
    },
    releaseJob,
    cancelJob: () => true,
  };
  const exporter = new ExportService(renderer, new FileSystemService(path.join(root, 'native')), actualSound ? new FFmpegAdapter({
    ffmpegPath: process.env.PANDA_STAGE_FFMPEG_PATH ?? 'ffmpeg', ffprobePath: process.env.PANDA_STAGE_FFPROBE_PATH ?? 'ffprobe',
  }) : undefined);
  const nativeStarts = vi.spyOn(exporter, 'startPngSequenceExport');
  const soundtrackMixes = vi.spyOn(exporter, 'renderObservationSoundtrack');
  const observation = createDesktopFrameObservationJobs(exporter, candidateRoot => candidateRoot !== root ? null
    : { project, revision, dirty: true, openInstanceId: instanceId }, root, canLeaseRenderer, waitForRenderer, undefined, undefined, readVisualEpoch);
  const request: FixtureRequest = {
    name: 'observe.frames', jobId, shotId: secondShotId, expectedRevision: 8,
    session: { sessionId: IDS.project, projectId: project.id, instanceId: 1 },
    samples: { kind: 'times', timesMs: [42, 1251] }, output: { width: 96, height: 54, transparent: true, fit: 'crop' },
    layerIds: [controlId],
  };
  const result = async (targetJobId = jobId) => {
    const completion = observation.whenSettled(targetJobId);
    expect(completion).toBeDefined();
    await completion;
    const current = data(observation.inspect({ name: 'job.status', jobId: targetJobId }));
    expect(current.status).not.toBe('running');
    return current;
  };
  try {
    await run({ request, root, observation, renders, nativeStarts, soundtrackMixes, renderer, loads, releaseJob, result, moveControl, reopenProject: () => { instanceId++; },
      replaceSnapshot: next => { project = next ?? structuredClone(project); if (next) revision++; }, readProject: () => project });
  } finally {
    // Never compete with a renderer that still owns the fixture directory,
    // including when an assertion fails before polling the terminal receipt.
    try {
      await observation.whenSettled(jobId);
      await observation.whenSettled(secondJobId);
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 75 });
    }
  }
}

describe('formal desktop frame observation', () => {
  it('measures exact PCM rail samples, silence and rejects an incomplete observation waveform', () => {
    const silence = new Float32Array(480 * 2);
    expect(measureObservationPcm16(encodeStereoPcm16Wav(silence), 10)).toEqual({
      channels: 2, sampleRate: 48000, sampleFrames: 480, peakMagnitude: 0, railSamples: 0, firstRailSampleFrame: undefined,
    });
    silence[11] = -1;
    silence[12] = 1;
    silence[13] = 0.5;
    const wave = encodeStereoPcm16Wav(silence);
    expect(measureObservationPcm16(wave, 10)).toEqual({
      channels: 2, sampleRate: 48000, sampleFrames: 480, peakMagnitude: 32768, railSamples: 2, firstRailSampleFrame: 5,
    });
    expect(() => measureObservationPcm16(wave, 11)).toThrow();
    expect(() => measureObservationPcm16(wave.subarray(0, -2), 10)).toThrow();
  });

  it('reports actual full-scale samples in a retained native rehearsal soundtrack and withdraws the evidence with the waveform', async () => {
    const pcm = new Float32Array(48_000 * 0.25 * 2);
    // Synthetic stereo plateau, with explicit 1.5× gain in the fixture to reach the output rail.
    pcm.fill(1, 4800 * 2, 6000 * 2);
    const wave = encodeStereoPcm16Wav(pcm);
    await fixture(async ({ root, observation, request, result, readProject }) => {
      const setId = randomUUID();
      const before = readProject();
      const action = { kind: 'observe' as const, setId, shotId: request.shotId, jobId,
        expectedRevision: request.expectedRevision, candidateIds: [setId], output: { width: 2, height: 2 },
        continuous: { startFrame: 1, endFrame: 4, audit: {} } };
      expect(observation.requestRehearsal(action, request.session, root, [{ id: setId, label: '原版', version: 1, changes: [] }]).ok).toBe(true);
      const receipt = await result();
      expect(receipt).toMatchObject({ status: 'completed', candidates: [{ audit: {
        soundReview: 'available-not-listened', soundLevelEvidence: {
          basis: 'retained-pcm16-lane', startMs: 42, endMs: 208, sampleRate: 48000,
          channels: 2, peakMagnitude: 32767, railSamples: expect.any(Number), firstRail: { frame: 2, timeMs: 83 },
        },
      } }] });
      const lane = (receipt.candidates as Array<{ audioPath: string; audit: { soundLevelEvidence: { railSamples: number } } }>)[0]!;
      const retained = await readFile(lane.audioPath);
      const meta = readWaveMetadata(retained)!;
      let railSamples = 0;
      for (let i = meta.dataOffset!; i < meta.dataOffset! + meta.dataBytes; i += 2) {
        const sample = retained.readInt16LE(i);
        if (sample === -32768 || sample === 32767) railSamples++;
      }
      expect(railSamples).toBeGreaterThan(0);
      expect(lane.audit.soundLevelEvidence.railSamples).toBe(railSamples);
      const diagnostic = data(observation.inspect({ name: 'job.status', jobId, receiptMode: 'diagnostic' }));
      expect(diagnostic).toMatchObject({ candidates: [{ audit: { soundLevelEvidence: lane.audit.soundLevelEvidence } }] });
      expect(JSON.stringify(diagnostic)).not.toContain(lane.audioPath);
      const summary = data(observation.summarizeRehearsalFrames({ name: 'rehearsal.frame.summary', jobId, shotId: request.shotId,
        session: request.session, expectedRevision: request.expectedRevision, budget: { level: 'custom', maxImages: 1 } }, root));
      expect(summary).toMatchObject({ groups: [{ frameIndex: 2, reason: 'audit-evidence' }], auditEvidence: {
        candidates: [{ soundLevelEvidence: lane.audit.soundLevelEvidence }] } });
      await writeFile(lane.audioPath, Buffer.from('changed retained waveform'));
      const invalidated = data(observation.inspect({ name: 'job.status', jobId }));
      const invalidatedAudit = (invalidated.candidates as Array<{ audit: unknown }>)[0]!.audit;
      expect(invalidatedAudit).not.toHaveProperty('soundLevelEvidence');
      expect(invalidatedAudit).toMatchObject({ retainedFrames: [{ startFrame: 1, endFrame: 4 }] });
      expect(readProject()).toEqual(before);
    }, false, false, undefined, undefined, undefined, wave);
  });

  it.each(['share', 'cancel-first', 'cancel-second', 'epoch', 'different-frame', 'different-pending', 'unknown-epoch', 'source-change'] as const)('shares only an exact in-flight still: %s', async mode => {
    const base = buildProject();
    const png = encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16).fill(255) });
    const asset = { ...base.assets.find(row => row.id === IDS.assetBg)!, relativePath: 'assets/still.png',
      sha256: createHash('sha256').update(png).digest('hex'), width: 2, height: 2 };
    const original = base.shots[0]!;
    const project = ProjectSchema.parse({ ...base, assets: [asset], characters: [], voiceProfiles: [], shots: [{
      ...original, id: secondShotId, layers: [original.layers.find(layer => layer.source.kind === 'asset')!],
      timelineEvents: [], dialogues: [], audioClips: [],
    }] });
    let epoch = mode === 'unknown-epoch' ? undefined : 'renderer-1';
    await fixture(async ({ observation, request, root, renderer, result, nativeStarts }) => {
      await mkdir(path.join(root, 'assets'));
      await writeFile(path.join(root, 'assets', 'still.png'), png);
      const samples = { kind: 'times' as const, timesMs: mode === 'different-pending' ? [42, 125] : [42] };
      let keys: string[] | undefined;
      if (mode === 'different-pending') {
        const seed = { ...request, jobId: randomUUID(), layerIds: undefined, samples, qa: {} };
        expect(observation.request(seed, root).ok).toBe(true);
        keys = ((await result(seed.jobId)).qa as { keys: string[] }).keys;
        expect(new Set(keys).size).toBe(2);
        epoch = 'renderer-after-seed';
        nativeStarts.mockClear();
      }
      let enter!: () => void, release!: () => void;
      const entered = new Promise<void>(resolve => { enter = resolve; });
      const held = new Promise<void>(resolve => { release = resolve; });
      const originalRender = renderer.renderFrame.bind(renderer);
      renderer.renderFrame = async input => { enter(); await held; return originalRender(input); };
      const first = { ...request, layerIds: undefined, samples, qa: keys && { reviewedKeys: keys.slice(0, 1) } };
      expect(observation.request(first, root).ok).toBe(true);
      await entered;
      try {
        const second = { ...first, jobId: secondJobId,
          qa: keys && { reviewedKeys: keys.slice(1) },
          samples: mode === 'different-frame' ? { kind: 'times' as const, timesMs: [125] } : samples };
        expect(observation.request(second, root).ok).toBe(true);
        if (mode === 'cancel-first' || mode === 'cancel-second') {
          expect(data(observation.inspect({ name: 'job.cancel', jobId: mode === 'cancel-first' ? jobId : secondJobId }))).toMatchObject({ accepted: true });
        }
        if (mode === 'epoch') epoch = 'renderer-2';
        if (mode === 'source-change') await writeFile(path.join(root, 'assets', 'still.png'),
          encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16).fill(50) }));
      } finally { release(); }
      const a = await result(), b = await result(secondJobId);
      expect(a.status).toBe(mode === 'cancel-first' ? 'cancelled' : 'completed');
      expect(b.status).toBe(mode === 'cancel-second' ? 'cancelled' : mode === 'source-change' ? 'failed' : 'completed');
      if (mode === 'different-pending') {
        expect(a.frames).toMatchObject([{ shotTimeMs: 125 }]);
        expect(b.frames).toMatchObject([{ shotTimeMs: 42 }]);
      }
      expect(nativeStarts).toHaveBeenCalledTimes(keys || mode === 'epoch' || mode === 'different-frame' || mode === 'unknown-epoch' ? 2 : 1);
      if (mode === 'share') expect(b.frames).toEqual(a.frames);
      if (mode === 'cancel-first') expect(a.frames).toBeUndefined();
    }, false, false, undefined, undefined, project, false, () => epoch);
  });

  it('rechecks a retained suspect using the formal original without accepting or editing it', async () => {
    await fixture(async ({ request, observation, root, renders, readProject, renderer }) => {
      const render = renderer.renderFrame.bind(renderer);
      renderer.renderFrame = async input => {
        const frame = await render(input);
        if (frame.width !== 96 || frame.height !== 54) return frame;
        return { ...frame, pngBytes: new Uint8Array(encodeRgbaPng({ width: 96, height: 54, data: new Uint8Array(96 * 54 * 4) })) };
      };
      const before = readProject();
      const run = async (qa?: DesktopFrameObservationCommand['qa']) => data(await observation.requestStoryboard({
        ...request, jobId: randomUUID(), qa, layerIds: undefined, samples: { kind: 'frames', frameIndexes: [1] },
        storyboard: [{ shotId: IDS.shot, frameIndex: 1 }],
      }, root));
      const first = await run();
      const key = (first.shots as { qa: { keys: string[] } }[])[0]!.qa.keys[0]!;
      const result = await run({ review: { key, verdict: 'fail' }, verifyOriginal: true });
      expect(result.fullReviewMs).toEqual(expect.any(Number));
      expect(result.fullReviewMs).toBeGreaterThanOrEqual(result.overviewReadyMs as number);
      expect(result).toMatchObject({ reusedCount: 2, aiObservationCount: 0, shots: [
        { qa: { pendingCount: 1, originalEvidence: { jobId: expect.any(String), sha256: expect.any(String) },
          followUp: { automaticEdit: false, repair: { reason: 'not-authorized' } } } }, {},
      ] });
      expect(renders).toHaveLength(3);
      expect(readProject()).toBe(before);
    }, false, false, undefined, undefined, undefined, false, () => 'renderer-1');
  });

  it('checks the bounded native original and durable budget even when the face file is absent', async () => {
    const png = encodeRgbaPng({ width: 640, height: 640, data: new Uint8Array(640 * 640 * 4).fill(255) });
    const { project, scope } = buildFaceRepairFixture(createHash('sha256').update(png).digest('hex'));
    const other = { ...project.shots[0]!, id: secondShotId, layers: [], backgroundLayerId: null,
      timelineEvents: [], dialogues: [], audioClips: [] };
    const model = ProjectSchema.parse({ ...project, shots: [...project.shots, other],
      assets: project.assets.map(row => row.id === IDS.assetBg ? { ...row, relativePath: 'assets/background.png' } : row) });
    await fixture(async ({ request, observation, root, readProject, replaceSnapshot }) => {
      await mkdir(path.join(root, 'assets'));
      await writeFile(path.join(root, 'assets/original.png'), png);
      await writeFile(path.join(root, 'assets/background.png'), png);
      let fingerprint = '';
      const run = async (consumed: number, approve?: true, expectedRevision = 8) => {
        const result = data(await observation.requestStoryboard({
          ...request, expectedRevision, jobId: randomUUID(), shotId: scope.shotId, layerIds: undefined, samples: { kind: 'frames', frameIndexes: [5] },
          qa: { faceProbe: { expressionEventId: scope.expressionEventId, originalSha256: scope.originalSha256, allowVerifiedRestore: approve } },
          storyboard: [{ shotId: secondShotId, frameIndex: 1 }],
        }, root, undefined, undefined, async () => ({ consumed })));
        const qa = (result.shots as { qa: { faceCheck: unknown; inputFingerprint: string } }[])[0]!.qa;
        fingerprint = qa.inputFingerprint;
        return qa.faceCheck;
      };
      expect(await run(0)).toMatchObject({ reason: 'not-authorized' });
      expect(await run(1, true)).toMatchObject({ status: 'candidate', round: 2, scope: { expressionEventId: scope.expressionEventId } });
      expect(await run(2, true)).toMatchObject({ reason: 'round-limit-reached' });
      await writeFile(path.join(root, 'assets/missing.png'), png);
      expect(await run(0, true)).toMatchObject({ reason: 'source-or-protection-unverified' });
      expect(readProject()).toBe(model);
      await unlink(path.join(root, 'assets/missing.png'));
      replaceSnapshot(ProjectSchema.parse({ ...model, storyboardExceptions: [{ id: randomUUID(), directorApproved: true,
        reason: '旧构图', issueCode: 'background-edge-gap', targets: [{ shotId: scope.shotId, inputFingerprint: '0'.repeat(64) }] }] }));
      expect(await run(0, true, 9)).toMatchObject({ status: 'candidate', round: 1 });
      expect(await faceRepairHasException(root, readProject(), scope)).toBe(false);
      const protectedShot = ProjectSchema.parse({ ...model, storyboardExceptions: [{ id: randomUUID(), directorApproved: true,
        reason: '保留缺脸', issueCode: 'missing-face', targets: [{ shotId: scope.shotId, inputFingerprint: fingerprint }] }] });
      replaceSnapshot(protectedShot);
      expect(await run(0, true, 10)).toMatchObject({ reason: 'creative-exception-active' });
      expect(await faceRepairHasException(root, protectedShot, scope)).toBe(true);
      const id = randomUUID();
      replaceSnapshot(ProjectSchema.parse({ ...model, activeEditorialSequenceId: id, editorialSequences: [
        { id, name: '变速', occurrences: [{ id: randomUUID(), shotId: scope.shotId, sourceInMs: 100, sourceOutMs: 900, rate: 2 }] },
      ] }));
      expect(await run(0, true, 11)).toMatchObject({ status: 'pending', reason: 'no-bound-comparison' });
    }, false, false, undefined, undefined, model, false, () => 'renderer-1');
  });

  it('keeps six current storyboard slots, refreshes L20, fills a missing PNG and rejects interrupted capture', async () => {
    const base = buildProject();
    const shots = ['L08', 'L17', 'L20', 'L28', 'L40', 'L49'].map(name => ({
      ...base.shots[0]!, name, id: randomUUID(), backgroundLayerId: null, layers: [], timelineEvents: [], audioClips: [],
      dialogues: [{ id: randomUUID(), speakerType: 'narrator', startMs: 0, endMs: 1500, text: name,
        subtitleStyleId: base.subtitleStyles[0]!.id }],
    }));
    const project = ProjectSchema.parse({ ...base, shots, assets: [], characters: [], voiceProfiles: [] });
    let epoch = 'renderer-1';
    await fixture(async ({ request, observation, root, renderer, replaceSnapshot, renders }) => {
      const original = renderer.renderFrame.bind(renderer);
      renderer.renderFrame = async input => {
        const frame = await original(input);
        if (frame.width !== 96 || frame.height !== 54) return frame;
        return { ...frame, pngBytes: new Uint8Array(encodeRgbaPng({ width: 96, height: 54, data: new Uint8Array(96 * 54 * 4).fill(255) })) };
      };
      const rows = shots.map(({ id }) => ({ shotId: id, frameIndex: project.fps,
        qa: { reviewedKeys: [] } as NonNullable<DesktopFrameObservationCommand['qa']> }));
      const run = (expectedRevision = 8, denied = false) => observation.requestStoryboard({ ...request, layerIds: undefined,
        jobId: randomUUID(), expectedRevision, shotId: rows[0]!.shotId, qa: rows[0]!.qa,
        samples: { kind: 'frames', frameIndexes: [project.fps] }, storyboard: rows.slice(1) }, root, undefined,
        async () => denied ? { ok: false, code: 'PAUSED', message: 'Paused during capture' } : undefined);
      const first = data(await run());
      expect(first).toMatchObject({ capturedCount: 6, reusedCount: 0, pendingCount: 0, fullReviewMs: null, aiObservationCount: 0 });
      expect(first.overviewDecodes).toBe(6);
      expect(data(await run())).toMatchObject({ overviewDecodes: 0, overviewPngBase64: first.overviewPngBase64 });
      expect(Buffer.from(String(first.overviewPngBase64), 'base64').readUInt32BE(16)).toBe(1152);
      type Receipt = { qa: { keys: string[] }; frames: { path: string }[] };
      (first.shots as Receipt[]).forEach((shot, i) => { rows[i]!.qa.reviewedKeys = shot.qa.keys; });
      expect(new Set(rows.map(row => row.qa.reviewedKeys![0])).size).toBe(6);
      rows[1]!.qa.review = { key: rows[1]!.qa.reviewedKeys![0]!, verdict: 'suspect' };
      expect(await run(8, true)).toMatchObject({ ok: false, code: 'PAUSED' });
      delete rows[1]!.qa.review;
      rows[4]!.qa.review = { key: rows[4]!.qa.reviewedKeys![0]!, verdict: 'suspect' };
      const edit = structuredClone(project);
      edit.shots[2]!.dialogues[0]!.text = '改字';
      replaceSnapshot(edit);
      const delta = data(await run(9));
      expect(delta).toMatchObject({ overviewDecodes: 1, capturedCount: 1, reusedCount: 5, pendingCount: 0, repeatFetchCount: 0 });
      expect(renders).toHaveLength(7);
      expect((delta.shots as Receipt[]).map((row, i) => row.qa.keys[0] === rows[i]!.qa.reviewedKeys![0]))
        .toEqual([true, true, false, true, true, true]);
      expect((delta.shots as Receipt[])[1]!.qa).not.toHaveProperty('verdict.verdict');
      expect((delta.shots as Receipt[])[4]!.qa).toMatchObject({ verdict: { verdict: 'suspect' }, followUp: {
        automaticEdit: false, original: { name: 'observe.frames', shotId: rows[4]!.shotId, expectedRevision: 9 },
        adjacentWithAudio: { name: 'observe.clip', expectedRevision: 9 } } });
      await rm((delta.shots as Receipt[])[4]!.frames[0]!.path);
      const capture = renderer.renderFrame;
      renderer.renderFrame = async () => { throw new Error('Transiently missing'); };
      const hole = data(await run(9));
      expect(hole).toMatchObject({ capturedCount: 0, reusedCount: 5, pendingCount: 1 });
      expect((hole.shots as Receipt[])[4]).toMatchObject({ status: 'pending', frames: [], qa: { keys: [], pendingCount: 1 } });
      renderer.renderFrame = capture;
      const retry = data(await run(9));
      expect(retry).toMatchObject({ capturedCount: 1, reusedCount: 5, pendingCount: 0 });
      expect(renders).toHaveLength(8);
      const short = structuredClone(edit);
      short.shots[2]!.dialogues = [];
      short.shots[2]!.durationMs = frameTimeMs(short.fps, short.fps);
      replaceSnapshot(ProjectSchema.parse(short));
      const shortened = data(await run(10));
      expect(shortened).toMatchObject({ pendingCount: 1, reusedCount: 5, capturedCount: 0 });
      expect((shortened.shots as Receipt[])[2]).toMatchObject({ frameIndex: project.fps, status: 'pending', frames: [], qa: { keys: [] } });
      expect(shortened.overviewPngBase64).toBeTruthy();
      expect(renders).toHaveLength(8);
      rows[0]!.qa.verifyOriginal = true;
      rows[2]!.qa.verifyOriginal = true;
      const partial = data(await run(10));
      expect(partial.fullReviewMs).toBeNull();
      expect((partial.shots as Receipt[])[0]!.qa).toHaveProperty('originalEvidence.jobId');
      const count = renders.length;
      const again = data(await run(10));
      expect((again.shots as Receipt[])[0]!.qa).toHaveProperty('originalEvidence.jobId');
      expect(renders).toHaveLength(count);
      epoch = 'renderer-2';
      renderer.renderFrame = async input => { replaceSnapshot(project); return original(input); };
      expect(await run(10)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    }, false, false, undefined, undefined, project, false, () => epoch);
  });

  it('invalidates just the reviewed recording slot when only project-use permission changes', async () => {
    await fixture(async ({ request, observation, root, readProject, replaceSnapshot }) => {
      const project = readProject(), asset = project.assets[0]!;
      const allowed = recordPartSourceEvidence(project, asset.id, asset.sha256!,
        { use: 'project-use', decision: 'allowed', basis: 'test' });
      replaceSnapshot(allowed);
      const run = async (expectedRevision: number, key?: string) => data(await observation.requestStoryboard({
        ...request, layerIds: undefined, shotId: secondShotId, expectedRevision,
        qa: key ? { review: { key, verdict: 'pass' } } : {}, samples: { kind: 'frames', frameIndexes: [1] },
        storyboard: [{ shotId: IDS.shot, frameIndex: 1 }],
      }, root));
      const first = await run(9);
      const key = (first.shots as { qa: { keys: string[] } }[])[0]!.qa.keys[0]!;
      expect((await run(9, key)).shots).toMatchObject([{ qa: { verdict: { verdict: 'pass' } } }, {}]);
      replaceSnapshot(recordPartSourceEvidence(allowed, asset.id, asset.sha256!,
        { use: 'project-use', decision: 'restricted', basis: 'revoked' }));
      expect(await run(10, key)).toMatchObject({ reusedCount: 1, shots: [
        { qa: { pendingCount: 1, verdict: undefined } }, { status: 'reused' },
      ] });
    }, false, false, undefined, undefined, undefined, true, () => 'renderer-1');
  });

  it('invalidates a storyboard exception after a physical asset swap with unchanged project metadata', async () => {
    const base = buildProject();
    const png = encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16).fill(255) });
    const asset = { ...base.assets.find(row => row.id === IDS.assetBg)!, relativePath: 'assets/still.png',
      sha256: createHash('sha256').update(png).digest('hex'), width: 2, height: 2 };
    const original = base.shots[0]!;
    const shot = { ...original, id: secondShotId, layers: [original.layers.find(layer => layer.source.kind === 'asset')!],
      timelineEvents: [], dialogues: [], audioClips: [] };
    const project = ProjectSchema.parse({ ...base, assets: [asset], characters: [], voiceProfiles: [],
      shots: [shot, { ...shot, id: IDS.shot, layers: [], backgroundLayerId: null }] });
    await fixture(async ({ observation, request, root, replaceSnapshot }) => {
      await mkdir(path.join(root, 'assets'));
      const file = path.join(root, 'assets', 'still.png');
      await writeFile(file, png);
      const run = async (qa?: DesktopFrameObservationCommand['qa'], expectedRevision = 8) => {
        const batch = data(await observation.requestStoryboard({ ...request, layerIds: undefined, qa, expectedRevision,
          samples: { kind: 'frames', frameIndexes: [1] }, storyboard: [{ shotId: IDS.shot, frameIndex: 1 }] }, root));
        return (batch.shots as { qa: { inputFingerprint: string; issues: { exceptionId?: string }[] } }[])[0]!.qa;
      };
      const allowed = recordPartSourceEvidence(project, asset.id, asset.sha256,
        { use: 'project-use', decision: 'allowed', basis: 'author' });
      replaceSnapshot(allowed);
      const { inputFingerprint } = await run(undefined, 9);
      const exception = { id: randomUUID(), issueCode: 'background-edge-gap', directorApproved: true as const,
        shotId: secondShotId, reason: 'Intentional border', inputFingerprint };
      const qa = { exceptions: [exception] };
      expect((await run(qa, 9)).issues.some(issue => issue.exceptionId === exception.id)).toBe(true);
      replaceSnapshot(recordPartSourceEvidence(allowed, asset.id, asset.sha256,
        { use: 'project-use', decision: 'restricted', basis: 'revoked' }));
      expect((await run(qa, 10)).issues.every(issue => !issue.exceptionId)).toBe(true);
      replaceSnapshot(allowed);
      expect((await run(qa, 11)).issues.some(issue => issue.exceptionId === exception.id)).toBe(true);
      await writeFile(file, encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16).fill(50) }));
      const changed = await run(qa, 11);
      expect(changed.inputFingerprint).not.toBe(inputFingerprint);
      expect(changed.issues).toContainEqual(expect.objectContaining({ code: 'background-edge-gap' }));
      expect(changed.issues.every(issue => !issue.exceptionId)).toBe(true);
    }, false, false, undefined, undefined, project, false, () => 'renderer-1');
  });

  it('rechecks only the affected frames when a dialogue overlap exception is withdrawn', async () => {
    await fixture(async ({ request }) => {
      const project = buildProject();
      const shot = project.shots[0]!;
      const common = { speakerType: 'narrator' as const, subtitleStyleId: project.subtitleStyles[0]!.id };
      shot.dialogues = [
        { ...common, id: randomUUID(), startMs: 100, endMs: 1500, text: '第一句' },
        { ...common, id: randomUUID(), startMs: 1000, endMs: 1700, text: '接话' },
      ];
      const timesMs = [42, 1251, 1500];
      const plan = (qa?: DesktopFrameObservationCommand['qa']) => planStoryboardQa(project, {
        ...request, shotId: shot.id, samples: { kind: 'times', timesMs }, qa,
      }, timesMs, 'same-scope');
      const accepted = plan({ exceptions: [{ id: randomUUID(), issueCode: 'dialogue-overlap', directorApproved: true,
        reason: 'Intentional interruption', shotId: shot.id, inputFingerprint: plan().inputFingerprint }] });
      expect(plan({ reviewedKeys: accepted.keys }).pendingTimesMs).toEqual([1251]);
    });
  });

  it('keeps shot exceptions and reviewed frames across shorter retries and unrelated imports', async () => {
    await fixture(async ({ request }) => {
      const source = buildProject();
      const shotId = source.shots[0]!.id;
      const bg = { ...source.assets[0]!, width: 480 };
      const project = { ...source, assets: [bg, ...source.assets.slice(1)] };
      const plan = (p: Project, timesMs: number[], qa?: DesktopFrameObservationCommand['qa']) =>
        planStoryboardQa(p, { ...request, shotId, samples: { kind: 'times', timesMs }, qa }, timesMs, 'same-scope');
      const { inputFingerprint } = plan(project, [42, 1251]);
      const exceptions = [{ id: randomUUID(), issueCode: 'background-edge-gap', directorApproved: true as const,
        reason: 'Intentional border', shotId, inputFingerprint }];
      const full = plan(project, [42, 1251], { exceptions });
      expect(full.issues).toContainEqual(expect.objectContaining({ exceptionId: exceptions[0]!.id }));
      const qa = { exceptions, reviewedKeys: full.keys };
      expect.soft(plan(project, [1251], qa).pendingCount).toBe(0);
      const unrelated = { ...bg, id: randomUUID(), relativePath: 'unused.png' };
      expect.soft(plan({ ...project, assets: [...project.assets, unrelated] }, [1251], qa))
        .toMatchObject({ inputFingerprint, pendingCount: 0 });
      const changed = plan(source, [1251], qa);
      expect(changed.inputFingerprint).not.toBe(inputFingerprint);
      expect(changed.pendingCount).toBe(1);
    });
  });

  it('reuses only explicitly reviewed matching storyboard frames and asks for changed inputs again', async () => {
    await fixture(async ({ observation, request, root, result, renders, moveControl }) => {
      expect(observation.request({ ...request, qa: {} }, root).ok).toBe(true);
      const first = await result();
      expect(first).toMatchObject({ status: 'completed', qa: { pendingCount: 2, repeatFetchCount: 0 } });
      const reviewedKeys = (first.qa as { keys: string[] }).keys;
      expect(reviewedKeys).toHaveLength(2);
      const count = renders.length;
      const retry = { ...request, jobId: randomUUID(), qa: { reviewedKeys } };
      expect(data(observation.request(retry, root))).toMatchObject({
        status: 'completed', delivery: 'review-reuse', qa: { pendingCount: 0, repeatFetchCount: 0 },
      });
      expect(renders).toHaveLength(count);
      const partial = { ...request, jobId: randomUUID(), qa: { reviewedKeys: reviewedKeys.slice(0, 1) } };
      expect(observation.request(partial, root).ok).toBe(true);
      expect(await result(partial.jobId)).toMatchObject({ status: 'completed', totalFrames: 1,
        frames: [{ shotTimeMs: 1251 }], qa: { pendingCount: 1, repeatFetchCount: 1 } });
      const one = { ...request, jobId: randomUUID(), qa: {}, samples: { kind: 'times' as const, timesMs: [1251] } };
      expect(observation.request(one, root).ok).toBe(true);
      const fingerprint = (first.qa as { inputFingerprint: string }).inputFingerprint;
      expect(await result(one.jobId)).toMatchObject({ status: 'completed', qa: {
        inputFingerprint: fingerprint, pendingCount: 1, repeatFetchCount: 1,
      } });
      moveControl(205);
      expect(data(observation.request({ ...retry, jobId: randomUUID(), expectedRevision: request.expectedRevision + 1 }, root)))
        .toMatchObject({ status: 'running' });
    });
  });

  it('sends a self-contained observed shot on its local clock while keeping the full project for fallback', async () => {
    await fixture(async ({ observation, request, root, renderer, result, loads }) => {
      const clocks: number[][] = [], shots: string[][] = [];
      renderer.encodeDirectPngBatch = async args => {
        clocks.push(args.frames.map(frame => frame.timeMs));
        shots.push(args.project.shots.map(shot => shot.id));
        return { requestId: randomUUID(), jobId: args.jobId, ok: false, error: 'use formal' };
      };
      expect(observation.request(request, root).ok).toBe(true);
      expect(await result()).toMatchObject({ status: 'completed' });
      expect(clocks).toEqual([[42, 1251]]);
      expect(shots).toEqual([[request.shotId]]);
      expect(loads[0]!.project.shots).toHaveLength(2);
    }, false, false, undefined, undefined, undefined, false, () => 'epoch');
  });

  it('rechecks the full evaluated pose between offset keys and rejects simultaneous artwork edits', () => {
    const initial = buildProject();
    const id = initial.shots[0]!.id;
    const offset = (value: number): Project => ProjectSchema.parse({ ...initial,
      shots: initial.shots.map(shot => shot.id !== id ? shot : { ...shot,
        layers: shot.layers.map((layer, i) => i !== 1 ? layer : { ...layer,
          shotMotion: { tracks: [{ property: 'transform.offsetX', target: { kind: 'layer', layerId: layer.id },
            keys: [0, 500, 1000].map(timeMs => ({ timeMs, value: timeMs ? 50 : value, interpolationToNext: 'linear' })) }] } }),
      }) });
    const a = offset(0), b = offset(100);
    const base = { project: a, requestId: jobId } as ExportEncodePngBatchRequest;
    const next = { previousRequestId: jobId, requestId: secondJobId, jobId, frames: [], offsets: [100, 50, 50] };
    expect(applyPngOffsets(base, next)?.project).toEqual(b);
    expect(applyPngOffsets(base, { ...next, previousRequestId: secondJobId })).toBeUndefined();
    expect(applyPngOffsets(base, { ...next, offsets: [100] })).toBeUndefined();
    expect(base.project).toEqual(offset(0));
    const compare = unchangedOffsetFrames(a, b, id)!;
    const samples = [0, 250, 500, 1000].map(compare);
    expect(samples.map(sample => sample.unchanged)).toEqual([false, false, true, true]);
    // Both the repaired frame and unchanged neighbours publish the current pose.
    expect(samples.map(sample => sample.evaluated.layers.find(layer => layer.id === IDS.layerAsset)?.x))
      .toEqual([600, 575, 550, 550]);
    expect(compare(0).evaluated).toBe(samples[0]!.evaluated);
    expect(compare(500).evaluated).toBe(samples[2]!.evaluated);
    const changed = structuredClone(b);
    changed.shots[0]!.layers[0]!.opacity = 0.4;
    expect(unchangedOffsetFrames(a, changed, id)).toBeUndefined();
    expect(unchangedOffsetFrames(a, { ...b, name: 'different project metadata' }, id)).toBeUndefined();
    expect(unchangedOffsetFrames(a, { ...b, updatedAt: '2026-12-29T00:00:00.000Z' }, id)).toBeUndefined();

    const sharedOther = { ...initial.shots[0]!, id: secondShotId, name: 'Other' };
    const multiA = ProjectSchema.parse({ ...a, shots: [a.shots[0]!, sharedOther] });
    const multiB = { ...multiA, shots: [b.shots[0]!, multiA.shots[1]!] };
    const multiSame = unchangedOffsetFrames(multiA, multiB, id)!;
    expect([0, 250, 500, 1000].map(time => multiSame(time).unchanged)).toEqual([false, false, true, true]);
    const otherMutated = { ...multiB, shots: [multiB.shots[0]!, { ...multiB.shots[1]!, name: 'Mutated' }] };
    expect(unchangedOffsetFrames(multiA, otherMutated, id)).toBeUndefined();
    const interpChanged = structuredClone(b);
    interpChanged.shots[0]!.layers[1]!.shotMotion!.tracks[0]!.keys[0]!.interpolationToNext = 'step';
    expect(unchangedOffsetFrames(a, interpChanged, id)).toBeUndefined();

    const mediaBytes = Uint8Array.from([1, 2, 3, 4]);
    const prevReq: ExportEncodePngBatchRequest = {
      requestId: jobId,
      jobId,
      project: a,
      cameraMode: 'static',
      renderSettings: { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width: 640, height: 360, fps: 24 },
      solidClear: true,
      media: [{ assetId: IDS.assetBg, mimeType: 'image/png', bytes: mediaBytes }],
      frames: [{ frameIndex: 0, timeMs: 0, shotId: id, shotLocalTimeMs: 0 }],
    };
    const nextReq: Omit<ExportEncodePngBatchRequest, 'requestId'> = {
      jobId: secondJobId,
      project: b,
      cameraMode: 'static',
      renderSettings: { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width: 640, height: 360, fps: 24 },
      solidClear: true,
      media: [{ assetId: IDS.assetBg, mimeType: 'image/png', bytes: Uint8Array.from([1, 2, 3, 4]) }],
      frames: [{ frameIndex: 0, timeMs: 0, shotId: id, shotLocalTimeMs: 0 }],
    };
    const cont = extractPngOffsetContinuation(prevReq, nextReq, secondJobId, Buffer.compare);
    expect(cont).toEqual({
      previousRequestId: jobId,
      requestId: secondJobId,
      jobId: secondJobId,
      frames: nextReq.frames,
      offsets: [100, 50, 50],
    });
    expect(applyPngOffsets(prevReq, cont!)?.project).toEqual(b);
    expect(extractPngOffsetContinuation(prevReq, {
      ...nextReq,
      media: [{ assetId: IDS.assetBg, mimeType: 'image/png', bytes: Uint8Array.from([1, 2, 3, 9]) }],
    }, secondJobId, Buffer.compare)).toBeUndefined();
    expect(extractPngOffsetContinuation(prevReq, { ...nextReq, project: changed }, secondJobId, Buffer.compare)).toBeUndefined();
    expect(extractPngOffsetContinuation(prevReq, {
      ...nextReq,
      renderSettings: { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width: 320, height: 180, fps: 24 },
    }, secondJobId, Buffer.compare)).toBeUndefined();
  });

  it('publishes same-version observations separately and never serves stale pixels after replacement', async () => {
    const base = buildProject();
    const png = encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16).fill(255) });
    const asset = { ...base.assets.find(row => row.id === IDS.assetBg)!, relativePath: 'assets/image.png',
      sha256: createHash('sha256').update(png).digest('hex'), width: 2, height: 2 };
    const original = base.shots[0]!;
    const project = ProjectSchema.parse({ ...base, assets: [asset], characters: [], voiceProfiles: [], shots: [{
      ...original, id: secondShotId, layers: [original.layers.find(layer => layer.source.kind === 'asset')!],
      timelineEvents: [], dialogues: [], audioClips: [],
    }] });
    let epoch = 'renderer-1';
    await fixture(async ({ observation, request, root, result, nativeStarts, replaceSnapshot }) => {
      await mkdir(path.join(root, 'assets'));
      const source = path.join(root, asset.relativePath);
      await writeFile(source, png);
      const sample = async () => {
        const cmd = { ...request, layerIds: undefined, jobId: randomUUID() };
        expect(observation.request(cmd, root).ok).toBe(true);
        return await result(cmd.jobId) as { status: string; frames: { path: string; state: unknown }[] };
      };
      const first = await sample(), second = await sample();
      expect(first.status).toBe('completed');
      expect(second.status).toBe('completed');
      expect(second.frames[0]!.path).not.toEqual(first.frames[0]!.path);
      expect(second.frames[0]!.state).toEqual(first.frames[0]!.state);
      expect(await readFile(second.frames[0]!.path)).toEqual(await readFile(first.frames[0]!.path));
      expect(nativeStarts).toHaveBeenCalledTimes(1);
      const more = { ...request, jobId: randomUUID(), layerIds: undefined,
        samples: { kind: 'times' as const, timesMs: [42, 875] } };
      expect(observation.request(more, root).ok).toBe(true);
      expect(await result(more.jobId)).toMatchObject({ status: 'completed' });
      expect(observation.observationTiming(more.jobId)).toMatchObject({ frozenInput: 'reused' });
      epoch = 'renderer-2';
      expect((await sample()).status).toBe('completed');
      expect(nativeStarts).toHaveBeenCalledTimes(3);
      replaceSnapshot();
      expect((await sample()).status).toBe('completed');
      expect(nativeStarts).toHaveBeenCalledTimes(4);
      await writeFile(source, encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16).fill(77) }));
      expect((await sample()).status).toBe('failed');
    }, false, false, undefined, undefined, project, false, () => epoch);
  });

  it('takes the existing renderer once background media work no longer reserves it', async () => {
    let reservedByExport = true;
    await fixture(async ({ observation, request, root, result, renders }) => {
      expect(observation.request(request, root)).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
      expect(observation.hasActiveCapture()).toBe(false);
      reservedByExport = false;
      expect(data(observation.request(request, root))).toMatchObject({ status: 'running' });
      expect(observation.hasActiveCapture()).toBe(true);
      expect(await result()).toMatchObject({ status: 'completed', completedFrames: 2 });
      expect(renders.map(frame => frame.shotLocalTimeMs)).toEqual([42, 1251]);
      expect(observation.hasActiveCapture()).toBe(false);
    }, false, false, () => !reservedByExport);
  });

  it.each(['match', 'discard', 'reopen', 'multiple', 'tampered'] as const)('prepares the first changed sample for a matching live request: %s', async mode => {
    await fixture(async ({ observation, renderer, request, root, result, replaceSnapshot, readProject, reopenProject }) => {
      const offset = (value: number) => ProjectSchema.parse({ ...readProject(),
        shots: readProject().shots.map(shot => shot.id !== secondShotId ? shot : { ...shot,
          layers: shot.layers.map(layer => ({ ...layer, shotMotion: { tracks: [{
            property: 'transform.offsetX', target: { kind: 'layer', layerId: layer.id },
            keys: [0, 500].map(timeMs => ({ timeMs, value: timeMs && mode !== 'multiple' ? 50 : value, interpolationToNext: 'linear' })),
          }] } })) }) });
      const batches: number[][] = [];
      renderer.encodeDirectPngBatch = async ({ jobId, frames }) => {
        batches.push(frames.map(frame => frame.timeMs));
        const png = encodeRgbaPng({ width: 96, height: 54, data: new Uint8Array(96 * 54 * 4).fill(batches.length) });
        return { ok: true, jobId, requestId: randomUUID(), frameIndices: frames.map(frame => frame.frameIndex),
          frameUniqueMap: frames.map(() => 0), workerCount: 1, paintedFrames: 1, paintMs: 1, encodeMs: 1,
          uniquePngs: new Uint8Array(png), uniquePngSizes: [png.byteLength] };
      };
      replaceSnapshot(offset(0));
      const first = { ...request, layerIds: undefined, expectedRevision: 9 };
      expect(observation.request(first, root).ok).toBe(true);
      const previous = await result();
      expect(previous).toMatchObject({ status: 'completed' });
      const oldPath = (previous.frames as { path: string }[])[1]!.path;
      const original = await readFile(oldPath);
      if (mode === 'tampered') {
        await writeFile(oldPath, 'external replacement');
        const status = await observation.inspectAuthorized({ name: 'job.status', jobId, receiptMode: 'diagnostic' });
        expect(data(status)).toMatchObject({ frames: [{ available: true }, { available: false }] });
      }
      replaceSnapshot(offset(100));
      await observation.prepareRecentFrame(root);
      expect(batches).toEqual([[42, 1251], [42]]);
      expect(observation.request({ ...first, jobId: secondJobId }, root)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
      const next = { ...first, expectedRevision: 10, jobId: secondJobId };
      if (mode === 'reopen') {
        reopenProject();
        expect(observation.request(next, root)).toMatchObject({ ok: false, code: 'STALE_SESSION' });
        return;
      }
      if (mode === 'discard') await observation.discardPreparedFrame();
      expect(observation.request(next, root).ok).toBe(true);
      const receipt = await result(secondJobId);
      expect(receipt).toMatchObject({ status: 'completed', revision: 10 });
      if (mode === 'multiple') {
        expect(batches).toEqual([[42, 1251], [42], [42, 1251]]);
        return;
      }
      expect(batches).toHaveLength(mode === 'discard' ? 3 : 2);
      const [a, b] = receipt.frames as { path: string }[];
      expect(await readFile(b!.path)).toEqual(original);
      if (mode === 'tampered') expect(await readFile(oldPath, 'utf8')).toBe('external replacement');
      expect(await readFile(a!.path)).not.toEqual(await readFile(b!.path));
    }, false, false, undefined, undefined, undefined, false, () => 'test-renderer');
  });

  it.each(['repair', 'unsupported', 'replaced', 'cancel'] as const)('publishes a single missing PNG from the verified worker: %s', async mode => {
    await fixture(async ({ observation, renderer, request, root, result, nativeStarts, replaceSnapshot }) => {
      const batches: number[][] = [];
      const reusable: boolean[] = [];
      renderer.encodeDirectPngBatch = async ({ jobId, frames }, _signal, observationRepair) => {
        reusable.push(Boolean(observationRepair));
        batches.push(frames.map(frame => frame.timeMs));
        const requestId = randomUUID();
        if (batches.length === 2) {
          if (mode === 'unsupported') return { ok: false, jobId, requestId, error: 'not supported' };
          if (mode === 'replaced') replaceSnapshot();
          if (mode === 'cancel') {
            expect(data(observation.inspect({ name: 'job.status', jobId: secondJobId }))).not.toHaveProperty('waitingForRenderer');
            expect(data(observation.inspect({ name: 'job.cancel', jobId: secondJobId })).accepted).toBe(true);
          }
        }
        const png = encodeRgbaPng({ width: 96, height: 54, data: new Uint8Array(96 * 54 * 4).fill(batches.length) });
        return { ok: true, jobId, requestId, frameIndices: frames.map(frame => frame.frameIndex),
          frameUniqueMap: frames.map(() => 0), workerCount: 1, paintedFrames: 1, paintMs: 1, encodeMs: 1,
          uniquePngs: new Uint8Array(png), uniquePngSizes: [png.byteLength] };
      };
      const first = { ...request, layerIds: undefined };
      expect(observation.request(first, root).ok).toBe(true);
      expect(await result()).toMatchObject({ status: 'completed' });
      const next = { ...first, jobId: secondJobId, samples: { kind: 'times' as const, timesMs: [42, 875] } };
      expect(observation.request(next, root).ok).toBe(true);
      const receipt = await result(secondJobId);
      expect(receipt.status).toBe(mode === 'replaced' ? 'failed' : mode === 'cancel' ? 'cancelled' : 'completed');
      expect(nativeStarts).toHaveBeenCalledTimes(mode === 'unsupported' ? 2 : 1);
      expect(batches[1]).toEqual([875]);
      if (mode === 'repair') {
        expect(reusable).toEqual([true, true]);
        const [first, second] = receipt.frames as { path: string }[];
        expect(await readFile(first!.path)).not.toEqual(await readFile(second!.path));
      }
    }, false, false, undefined, undefined, undefined, false, () => 'test-renderer');
  });

  it('projects four ordinary observation receipt modes without re-rendering or leaking diagnostic paths', async () => {
    await fixture(async ({ observation, request, root, result, renders, renderer }) => {
      expect(observation.request(request, root).ok).toBe(true);
      await result();
      const status = { name: 'job.status', jobId } as const;
      const standard = data(await observation.inspectAuthorized(status));
      for (const receiptMode of ['brief', 'standard', 'detailed', 'diagnostic'] as const)
        expect(DesktopAutomationSocketCommandSchema.safeParse({ ...status, receiptMode }).success).toBe(true);
      expect(DesktopAutomationSocketCommandSchema.safeParse({ ...status, receiptMode: 'raw' }).success).toBe(false);
      expect(DesktopAutomationSocketCommandSchema.safeParse({ name: 'job.cancel', jobId, receiptMode: 'brief' }).success).toBe(false);
      expect(data(await observation.inspectAuthorized({ ...status, receiptMode: 'standard' }))).toEqual(standard);
      const brief = data(await observation.inspectAuthorized({ ...status, receiptMode: 'brief' }));
      expect(brief).toMatchObject({ receiptMode: 'brief', jobId, status: 'completed', revision: 8, shotId: secondShotId,
        completedFrames: 2, frames: [{ shotTimeMs: 42, available: true }, { shotTimeMs: 1251, available: true }],
        nextAction: { ...status, receiptMode: 'standard' } });
      expect(brief).not.toHaveProperty('outputPath');
      const detailed = data(await observation.inspectAuthorized({ ...status, receiptMode: 'detailed' }));
      expect(detailed).toMatchObject({ ...standard, receiptMode: 'detailed', evidenceSummary: { frameReceipts: 2, readableFrames: 2 } });
      const diagnostic = data(await observation.inspectAuthorized({ ...status, receiptMode: 'diagnostic' }));
      expect(diagnostic).toMatchObject({ ...brief, receiptMode: 'diagnostic', evidenceSummary: { readableFrames: 2 },
        evidenceChecks: { picture: 'verified-readable', ownerQuality: 'not-certified' } });
      expect(JSON.stringify(diagnostic)).not.toContain(root);
      expect(renders).toHaveLength(2);
      const frame = (standard.frames as Array<{ path: string }>)[0]!;
      await unlink(frame.path);
      expect(data(await observation.inspectAuthorized({ ...status, receiptMode: 'diagnostic' }))).toMatchObject({
        evidenceSummary: { frameReceipts: 2, readableFrames: 1 }, evidenceChecks: { picture: 'partially-readable' },
        frames: [{ available: false }, { available: true }],
      });
      expect(renders).toHaveLength(2);
      vi.spyOn(renderer, 'renderFrame').mockRejectedValueOnce(new Error('private path ' + root));
      expect(observation.request({ ...request, jobId: secondJobId }, root).ok).toBe(true);
      await result(secondJobId);
      const failed = data(await observation.inspectAuthorized({ name: 'job.status', jobId: secondJobId, receiptMode: 'diagnostic' }));
      expect(failed).toMatchObject({ status: 'failed', jobId: secondJobId, errorRecorded: true, evidenceChecks: { failureDetails: 'recorded-in-standard' } });
      expect(failed).not.toHaveProperty('error');
      expect(JSON.stringify(failed)).not.toContain(root);
      expect(await observation.inspectAuthorized({ name: 'job.status', jobId: randomUUID(), receiptMode: 'brief' }))
        .toMatchObject({ ok: false, code: 'NOT_FOUND' });
    });
  });

  it.each([false, true])('holds one renderer, isolates cancellation, and refuses a stale queued revision (%s)', async cancel => {
    let leased = true;
    let release!: () => void;
    let ready!: () => void;
    const waiting = new Promise<void>(resolve => { ready = resolve; });
    const turnReleased = vi.fn();
    await fixture(async ({ observation, request, root, result, renders, moveControl }) => {
      expect(data(observation.request(request, root))).toMatchObject({ status: 'running' });
      await waiting;
      expect(data(observation.inspect({ name: 'job.status', jobId }))).toMatchObject({ waitingForRenderer: true });
      expect(data(observation.request({ ...request, jobId: secondJobId }, root)))
        .toMatchObject({ jobId: secondJobId, status: 'running', phase: 'queued' });
      expect(renders).toEqual([]);
      moveControl(400);
      if (cancel) {
        expect(data(observation.inspect({ name: 'job.cancel', jobId: secondJobId })))
          .toMatchObject({ accepted: true, status: 'cancelled' });
        expect(await result(secondJobId)).toMatchObject({ status: 'cancelled' });
        expect(data(observation.inspect({ name: 'job.cancel', jobId }))).toMatchObject({ accepted: true });
        expect(await result()).toMatchObject({ status: 'cancelled' });
        expect(renders).toEqual([]);
      } else {
        leased = false;
        release();
        expect(await result()).toMatchObject({ status: 'completed', revision: 8, completedFrames: 2 });
        expect(renders.map(frame => frame.shotLocalTimeMs)).toEqual([42, 1251]);
        expect(await result(secondJobId)).toMatchObject({ status: 'failed', revision: 8,
          error: expect.stringContaining('changed while queued') });
        expect(turnReleased).toHaveBeenCalledOnce();
      }
    }, false, false, () => !leased, signal => new Promise((resolve, reject) => {
      release = () => resolve(turnReleased);
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      ready();
    }));
  });

  it('queues a second request once, rejects job ID collisions and renders serially', async () => {
    await fixture(async ({ request, root, observation, renders, result }) => {
      expect(observation.request(request, root).ok).toBe(true);
      const queued = { ...request, jobId: secondJobId };
      expect(data(observation.request(queued, root))).toMatchObject({ jobId: secondJobId, phase: 'queued' });
      expect(data(observation.request(queued, root))).toMatchObject({ jobId: secondJobId, phase: 'queued' });
      expect(observation.request({ ...queued, samples: { kind: 'times', timesMs: [42] } }, root))
        .toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
      await result();
      expect((await result(secondJobId)).status).toBe('completed');
      expect(renders).toHaveLength(4);
    });
  });

  it('loads one frozen formal renderer and publishes exact shot-local samples alongside projected state', async () => {
    await fixture(async ({ request, root, observation, renders, loads, releaseJob, result }) => {
      expect(DesktopAutomationSocketCommandSchema.safeParse(request).success).toBe(true);
      expect(DesktopAutomationCommandSchema.safeParse(request).success).toBe(false);
      expect(DesktopAutomationSocketCommandSchema.safeParse({ ...request, outputPath: '/arbitrary' }).success).toBe(false);
      expect(data(observation.request(request, root))).toMatchObject({ kind: 'frame-observation', status: 'running', totalFrames: 2 });
      expect(data(observation.request(request, root))).toMatchObject({ jobId });
      expect(data(observation.request({ ...request, jobId: secondJobId }, root)))
        .toMatchObject({ jobId: secondJobId, status: 'running', phase: 'queued' });
      expect(data(observation.inspect({ name: 'job.cancel', jobId: secondJobId })))
        .toMatchObject({ accepted: true, status: 'cancelled' });
      const final = await result();
      expect(final).toMatchObject({
        status: 'completed', revision: 8, snapshotId: expect.any(String), completedFrames: 2, temporary: true,
        retentionMs: 900000, maxReceipts: 12,
        frames: [
          { width: 96, height: 54, frameIndex: 1, shotTimeMs: 42, state: { layers: [{ layerId: controlId, world: expect.anything() }] } },
          { width: 96, height: 54, frameIndex: null, shotTimeMs: 1251, state: { layers: [{ layerId: controlId, x: 120, y: 90 }] } },
        ],
      });
      expect(loads).toHaveLength(1);
      expect(loads[0]).toMatchObject({ renderSettings: { fit: 'crop', transparent: true } });
      expect(renders.map(({ shotId, shotLocalTimeMs, timeMs }) => [shotId, shotLocalTimeMs, timeMs]))
        .toEqual([[secondShotId, 42, 3042], [secondShotId, 1251, 4251]]);
      expect(releaseJob).toHaveBeenCalledOnce();
      const directory = String(final.outputPath);
      const canonical = await realpath(directory);
      expect(path.relative(await realpath(root), canonical).split(path.sep)).toEqual([
        expect.stringMatching(/^panda-observe-.+/), 'frames',
      ]);
      const list = await readdir(directory);
      expect(list).toHaveLength(2);
      expect((await readFile(path.join(directory, list[0]!))).readUInt32BE(16)).toBe(96);
    });
  });

  it('publishes a formal saved-project frame without changing or borrowing the open editor snapshot', async () => {
    await fixture(async ({ request, root, observation, loads, renders, result, moveControl, readProject }) => {
      const historicalRoot = path.join(root, 'archived.pandastage');
      await mkdir(historicalRoot);
      const saved = { ...readProject(), name: 'Archived' };
      const verified = { jobId, root: historicalRoot, sourceVersion: 'saved-v1',
        project: saved, shotId: secondShotId, timeMs: 42 };
      moveControl(600);
      expect(data(observation.requestSaved(verified))).toMatchObject({
        status: 'running', source: 'saved-project', sourceVersion: 'saved-v1',
      });
      expect(data(observation.requestSaved(verified))).toMatchObject({ jobId });
      expect(observation.requestSaved({ ...verified, sourceVersion: 'saved-v2' })).toMatchObject({
        ok: false, code: 'INVALID_REQUEST',
      });
      expect(data(observation.request({ ...request, expectedRevision: 9, jobId: secondJobId }, root)))
        .toMatchObject({ jobId: secondJobId, phase: 'queued' });
      const historical = await result();
      expect(historical.status, JSON.stringify(historical)).toBe('completed');
      expect(historical).not.toHaveProperty('instanceId');
      expect(historical).not.toHaveProperty('revision');
      expect(historical).toMatchObject({
        status: 'completed', source: 'saved-project', sourceVersion: 'saved-v1',
        frames: [{ shotTimeMs: 42, width: 640, height: 360,
          state: { layers: [{ layerId: controlId, x: 120 }] }, path: expect.any(String) }],
      });
      expect(renders).toHaveLength(1);
      expect(loads[0]?.project).toMatchObject({ name: 'Archived' });
      expect(await result(secondJobId)).toMatchObject({ status: 'completed', revision: 9, instanceId: 1,
        frames: expect.arrayContaining([expect.objectContaining({
          state: expect.objectContaining({ layers: [expect.objectContaining({ layerId: controlId, x: 600 })] }),
        })]) });
    });
  });

  it('publishes an approved saved frame only through the current delivery authorization', async () => {
    await fixture(async ({ root, observation, readProject }) => {
      let allowed = true;
      const input = { jobId, root, sourceVersion: 'saved-version', project: readProject(), shotId: secondShotId, timeMs: 42,
        authorization: { key: 'approved-performance', isCurrent: async () => allowed } };
      const status = { name: 'job.status', jobId } as const;
      expect(data(observation.requestSaved(input))).toMatchObject({ jobId, status: 'running' });
      await observation.whenSettled(jobId);
      expect(data(observation.inspect(status))).toEqual({
        jobId, kind: 'frame-observation', status: 'completed', cancelling: false,
        jobType: 'observation', phase: 'completed', nextActions: ['job.status'],
      });
      expect(data(await observation.inspectAuthorized(status))).toMatchObject({
        status: 'completed', frames: [{ shotTimeMs: 42, path: expect.any(String) }],
      });
      // A mode never bypasses the current authorization. Direct inspect is
      // still the protected progress-only view.
      expect(data(observation.inspect({ ...status, receiptMode: 'diagnostic' }))).not.toHaveProperty('frames');
      expect(data(await observation.inspectAuthorized({ ...status, receiptMode: 'brief' }))).toMatchObject({
        status: 'completed', frames: [{ shotTimeMs: 42, available: true }],
      });

      expect(await observation.readSavedStill(jobId)).toMatch(/^data:image\/png;base64,/u);

      allowed = false;
      expect(await observation.inspectAuthorized(status)).toEqual({
        ok: false, code: 'REVISION_CONFLICT', message: '表演认可或保存来源已变化，请重新查找。',
      });
      expect(await observation.inspectAuthorized({ ...status, receiptMode: 'diagnostic' })).toEqual({
        ok: false, code: 'REVISION_CONFLICT', message: '表演认可或保存来源已变化，请重新查找。',
      });
      expect(await observation.readSavedStill(jobId)).toBeUndefined();
    });
  });

  it('returns an authorized contiguous saved frame window without local paths and invalidates reads after withdrawal', async () => {
    await fixture(async ({ root, observation, readProject, renders }) => {
      let allowed = true;
      const input = { jobId, root, sourceVersion: 'saved-version', project: readProject(), shotId: secondShotId, timeMs: 42,
        frameIndexes: [1, 2], authorization: { key: 'approved-performance-window', isCurrent: async () => allowed } };
      expect(observation.requestSaved({ ...input, frameIndexes: [1, 3] })).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
      expect(data(observation.requestSaved(input))).toMatchObject({ jobId, status: 'running' });
      await observation.whenSettled(jobId);
      const status = { name: 'job.status', jobId } as const;
      expect(data(await observation.inspectAuthorized(status))).not.toHaveProperty('frames');
      expect(data(await observation.inspectAuthorized(status))).not.toHaveProperty('outputPath');
      const frames = await observation.readSavedFrameWindow(jobId);
      expect(frames).toEqual([{ shotTimeMs: 42, png: expect.stringMatching(/^data:image\/png;base64,/) },
        { shotTimeMs: 83, png: expect.stringMatching(/^data:image\/png;base64,/) }]);
      expect(await observation.readSavedFrameWindow(jobId)).toEqual(frames);
      expect(renders).toHaveLength(2);
      allowed = false;
      expect(await observation.inspectAuthorized(status)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
      expect(await observation.readSavedFrameWindow(jobId)).toBeUndefined();
    });
  });

  it('reads thirteen approved native frame slots in bounded windows without exposing an unapproved tail', async () => {
    await fixture(async ({ root, observation, readProject }) => {
      let allowed = true;
      const project = readProject();
      const fps = project.fps;
      const approval = { key: 'approved-long-window', isCurrent: async () => allowed };
      const actual: number[] = [];
      for (const [start, count] of [[1, 6], [7, 6], [13, 1]] as const) {
        const id = randomUUID();
        expect(data(observation.requestSaved({ jobId: id, root, sourceVersion: 'saved-version', project,
          shotId: secondShotId, timeMs: frameTimeMs(start, fps),
          frameIndexes: Array.from({ length: count }, (_, offset) => start + offset),
          authorization: approval, approvedEndMs: frameTimeMs(14, fps) }))).toMatchObject({ jobId: id });
        const frames = await observation.readSavedFrameWindow(id);
        expect(frames).toHaveLength(count);
        for (const frame of frames!) {
          expect(frame.png).toMatch(/^data:image\/png;base64,/u);
          actual.push(frame.shotTimeMs);
        }
        if (start === 13) {
          allowed = false;
          expect(await observation.readSavedFrameWindow(id)).toBeUndefined();
        }
      }
      expect(actual).toEqual(Array.from({ length: 13 }, (_, i) => frameTimeMs(i + 1, fps)));
    });
  });

  it.runIf(process.env.PANDA_STAGE_REAL_MIX === '1')('renders only approved saved soundtrack intervals from the existing managed audio fixture', async () => {
    await fixture(async ({ root, observation, readProject }) => {
      let allowed = true;
      const input = { jobId, root, sourceVersion: 'saved-version', project: readProject(), shotId: secondShotId, timeMs: 42,
        frameIndexes: [1, 2], approvedEndMs: 125, authorization: { key: 'approved-performance-window', isCurrent: async () => allowed } };
      expect(data(observation.requestSaved(input))).toMatchObject({ jobId, status: 'running' });
      await observation.whenSettled(jobId);
      const sound = await observation.readSavedSoundtrack(jobId);
      expect(sound).toMatchObject({ status: 'retained-not-listened', startMs: 42, endMs: 125 });
      expect(readWaveMetadata(Buffer.from(sound!.wav.split(',')[1]!, 'base64'))?.durationSeconds).toBeCloseTo(0.083, 3);
      expect(data(await observation.inspectAuthorized({ name: 'job.status', jobId }))).not.toHaveProperty('soundtrack');
      expect(data(observation.requestSaved({ ...input, jobId: secondJobId, approvedEndMs: 100 }))).toMatchObject({ status: 'running' });
      await observation.whenSettled(secondJobId);
      const tail = await observation.readSavedSoundtrack(secondJobId);
      expect(tail).toMatchObject({ status: 'retained-not-listened', startMs: 42, endMs: 100 });
      expect(readWaveMetadata(Buffer.from(tail!.wav.split(',')[1]!, 'base64'))?.durationSeconds).toBeCloseTo(0.058, 3);
      allowed = false;
      expect(await observation.readSavedSoundtrack(jobId)).toBeUndefined();
    }, false, false, undefined, undefined, undefined, true);
  });

  it('validates exact approved-range PCM after native observation completes and retains legacy manual windows', async () => {
    await fixture(async ({ root, observation, readProject, soundtrackMixes }) => {
      const project = readProject();
      const authorization = { key: 'approved-pcm-clock', isCurrent: async () => true };
      // Exercise the real observation job lifecycle and owned-file delivery,
      // substituting only the media encoder output to isolate malformed WAVs.
      const cases = [
        { sampleRate: 48000, samples: 3984, whole: true, allowed: true },
        { sampleRate: 48000, samples: 3983, whole: true, allowed: false },
        { sampleRate: 24000, samples: 1992, whole: true, allowed: false },
        { sampleRate: 48000, samples: 3983, whole: false, allowed: true },
      ];
      for (const { sampleRate, samples, whole, allowed } of cases) {
        const bytes = Buffer.alloc(44 + samples * 2);
        bytes.write('RIFF', 0); bytes.writeUInt32LE(bytes.length - 8, 4);
        bytes.write('WAVEfmt ', 8); bytes.writeUInt32LE(16, 16);
        bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
        bytes.writeUInt32LE(sampleRate, 24); bytes.writeUInt32LE(sampleRate * 2, 28);
        bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34);
        bytes.write('data', 36); bytes.writeUInt32LE(samples * 2, 40);
        // The legacy duration check alone accepts each of these files.
        expect(Math.abs(readWaveMetadata(bytes)!.durationSeconds * 1000 - 83)).toBeLessThan(1);
        soundtrackMixes.mockImplementationOnce(async (_input, outputPath) => {
          await writeFile(outputPath, bytes);
          return true;
        });
        const id = randomUUID();
        expect(data(observation.requestSaved({ jobId: id, root, sourceVersion: 'saved-version', project,
          shotId: secondShotId, timeMs: 42, frameIndexes: [1, 2], approvedEndMs: 125, authorization,
          soundScope: whole ? 'approved-range' : undefined }))).toMatchObject({ jobId: id });
        await observation.whenSettled(id);
        expect(data(observation.inspect({ name: 'job.status', jobId: id }))).toMatchObject({ status: 'completed' });
        expect(await observation.readSavedFrameWindow(id)).toHaveLength(2);
        const sound = await observation.readSavedSoundtrack(id);
        if (allowed) expect(sound).toMatchObject({ status: 'retained-not-listened', startMs: 42, endMs: 125 });
        else expect(sound).toBeUndefined();
      }
      expect(soundtrackMixes).toHaveBeenCalledTimes(cases.length);
    }, false, false, undefined, undefined, undefined, true);
  });

  it.runIf(process.env.PANDA_STAGE_REAL_MIX === '1')('retains one real WAV across consecutive approved PNG windows with a clipped last interval', async () => {
    await fixture(async ({ root, observation, readProject, soundtrackMixes }) => {
      const project = readProject();
      let allowed = true;
      const authorization = { key: 'approved-contiguous-history', isCurrent: async () => allowed };
      const approvedEndMs = 560;
      const actual: number[] = [];
      let soundtrackJob: string | undefined;
      let finalJob: string | undefined;
      for (const [first, count] of [[1,6],[7,6],[13,1]] as const) {
        const id = randomUUID();
        finalJob = id;
        expect(data(observation.requestSaved({ jobId:id, root, sourceVersion:'same-saved-version', project, shotId:secondShotId,
          timeMs:frameTimeMs(first,project.fps), frameIndexes:Array.from({length:count},(_,i)=>i+first), approvedEndMs, authorization,
          soundScope:first===1?'approved-range':'none' }))).toMatchObject({jobId:id});
        const frames = await observation.readSavedFrameWindow(id);
        expect(frames).toHaveLength(count);
        for (const frame of frames!) {
          expect(Buffer.from(frame.png.split(',')[1]!, 'base64').length).toBeGreaterThan(26);
          actual.push(frame.shotTimeMs);
        }
        const sound = await observation.readSavedSoundtrack(id);
        if (first === 1) {
          soundtrackJob = id;
          expect(sound).toMatchObject({status:'retained-not-listened',startMs:42,endMs:560});
          const bytes = Buffer.from(sound!.wav.split(',')[1]!, 'base64');
          const pcm = clipObservationPcmPrefix(bytes, 518, 1000, 518);
          const wave = readWaveMetadata(pcm)!;
          expect(wave.dataBytes / wave.blockAlign).toBe(24864);
          for (const [start,end] of [[0,12000],[12000,24000],[24000,24864]] as const)
            expect(pcm.subarray(44+start*wave.blockAlign,44+end*wave.blockAlign).some(byte=>byte!==0)).toBe(true);
        } else expect(sound).toBeUndefined();
      }
      expect(actual).toEqual([42,83,125,167,208,250,292,333,375,417,458,500,542]);
      expect(soundtrackMixes).toHaveBeenCalledTimes(1);
      allowed = false;
      expect(await observation.readSavedFrameWindow(finalJob!)).toBeUndefined();
      expect(await observation.readSavedSoundtrack(soundtrackJob!)).toBeUndefined();
    }, false, false, undefined, undefined, undefined, 3);
  });

  it('reuses only matching composed crop pixels and recomputes the layer metadata for each request', async () => {
    await fixture(async ({ request, root, observation, renders, result }) => {
      const region = { x: 11, y: 7, width: 26, height: 13 };
      const capture = async (x: number, timesMs: number[], layerIds?: string[]) => {
        const cmd = { ...request, jobId: randomUUID(), region: { ...region, x }, layerIds,
          samples: { kind: 'times' as const, timesMs } };
        expect(observation.request(cmd, root).ok).toBe(true);
        const final = await result(cmd.jobId);
        expect(final.status).toBe('completed');
        return final.frames as { path: string; width: number; height: number; state: { layers: unknown[] } }[];
      };
      const first = await capture(11, [42, 1251], [controlId]);
      const again = await capture(11, [42, 1251]);
      expect(again[0]).toMatchObject({ width: 26, height: 13 });
      expect(again[0]!.path).not.toEqual(first[0]!.path);
      expect(await readFile(again[0]!.path)).toEqual(await readFile(first[0]!.path));
      expect(renders).toHaveLength(2);
      await capture(11, [42, 900]);
      expect(renders.map(render => render.shotLocalTimeMs)).toEqual([42, 1251, 900]);
      await capture(12, [42, 900]);
      expect(renders).toHaveLength(5);
    }, false, false, undefined, undefined, undefined, false, () => 'renderer');
  });

  it.each([13, 25])('publishes a single ordered %i-frame sequence in short native turns', async count => {
    await fixture(async ({ request, root, observation, result, nativeStarts, renders }) => {
      const command = { ...request, samples: { kind: 'sequence' as const, startFrame: 1, count, step: 2 } };
      expect(DesktopAutomationSocketCommandSchema.parse(command)).toEqual(command);
      expect(observation.request(command, root).ok).toBe(true);
      const done = await result();
      expect(done, String(done.error)).toMatchObject({ status: 'completed', completedFrames: count });
      const frames = done.frames as { path: string; frameIndex: number }[];
      expect(nativeStarts.mock.calls.map(call => call[2]!.length)).toEqual(count === 13 ? [12, 1] : [12, 12, 1]);
      expect(frames.map(row => row.frameIndex)).toEqual(Array.from({ length: count }, (_, i) => 1 + i * 2));
      expect(renders).toHaveLength(count);
      expect((await readdir(String(done.outputPath))).sort()).toEqual(frames.map(row => path.basename(row.path)));
      expect(path.basename(frames.at(-1)!.path)).toBe('frame_' + String(count - 1).padStart(6, '0') + '.png');
      expect(new Set(nativeStarts.mock.calls.map(call => call[0].candidate.snapshotId)).size).toBe(1);
    }, false, false, undefined, undefined, undefined, false, () => 'same-renderer');
  });

  it.each(['cancel', 'edit', 'foreground'])('settles a long observation safely at a batch boundary: %s', async mode => {
    await fixture(async ({ request, root, observation, result, renderer, moveControl, renders }) => {
      const original = renderer.renderFrame.bind(renderer);
      renderer.renderFrame = async arg => {
        const frame = await original(arg);
        if (renders.length === 12) {
          if (mode === 'cancel') observation.inspect({ name: 'job.cancel', jobId });
          if (mode === 'edit') moveControl(70);
          if (mode === 'foreground') expect(observation.request({ ...request, jobId: secondJobId,
            samples: { kind: 'times', timesMs: [1777] } }, root).ok).toBe(true);
        }
        return frame;
      };
      expect(observation.request({ ...request, samples: { kind: 'sequence', startFrame: 0, count: 25 } }, root).ok).toBe(true);
      const done = await result();
      if (mode === 'foreground') {
        expect(done.status, String(done.error)).toBe('completed');
        expect((await result(secondJobId)).status).toBe('completed');
        expect(renders[12]!.shotLocalTimeMs).toBe(1777);
      } else {
        expect(done.status).toBe(mode === 'edit' ? 'failed' : 'cancelled');
        expect(done.outputPath).toBeFalsy();
        expect(renders.length).toBeLessThanOrEqual(12);
        expect((await readdir(root)).filter(name => name.startsWith('panda-observe-'))).toEqual([]);
      }
    });
  });

  it('captures twelve requested frames with a pixel crop after the whole formal scene is composed', async () => {
    await fixture(async ({ request, root, observation, renders, loads, result }) => {
      const region = { x: 11, y: 7, width: 26, height: 13 };
      const sample = { ...request, samples: { kind: 'sequence' as const, startFrame: 1, count: 12 }, region };
      expect(observation.request({ ...sample, samples: { ...sample.samples, count: 121 } }, root))
        .toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
      expect(observation.request({ ...sample, region: { ...region, x: 90 } }, root))
        .toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
      expect(await readdir(root)).toEqual([]);
      expect(data(observation.request(sample, root))).toMatchObject({ totalFrames: 12,
        renderSettings: { width: 96, height: 54, fit: 'crop' },
        captureRegion: { ...region, space: 'output-pixels' },
      });
      const final = await result();
      expect(final).toMatchObject({ status: 'completed', completedFrames: 12, captureRegion: { ...region, space: 'output-pixels' } });
      const frames = final.frames as Array<{ path: string; width: number; height: number; frameIndex: number }>;
      expect(frames.map(frame => frame.frameIndex)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
      expect(frames.every(frame => frame.width === 26 && frame.height === 13)).toBe(true);
      expect(loads).toHaveLength(1);
      expect(loads[0]).toMatchObject({ observationRegion: region, renderSettings: { width: 96, height: 54 } });
      expect(loads[0]).not.toHaveProperty('outputLayerId');
      expect(renders).toHaveLength(12);
      const png = await readFile(frames[11]!.path);
      expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([26, 13]);
    });
  });

  it('pairs before and after frames by exact scope and reports actual state changes without reusing replaced pixels', async () => {
    await fixture(async ({ request, root, observation, result, moveControl }) => {
      expect(observation.request(request, root).ok).toBe(true);
      const previous = await result();
      const oldFrames = previous.frames as Array<{ path: string }>;
      await writeFile(oldFrames[1]!.path, 'replaced outside the observation');
      moveControl(175);
      const compare = { ...request, jobId: secondJobId, expectedRevision: 9, compareToJobId: jobId };
      expect(observation.request({ ...compare, samples: { kind: 'times', timesMs: [1251, 42] } }, root))
        .toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
      expect(observation.request({ ...compare, region: { x: 0, y: 0, width: 12, height: 12 } }, root))
        .toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
      expect(observation.request(compare, root).ok).toBe(true);
      const next = await result(secondJobId);
      expect(next).toMatchObject({
        status: 'completed', revision: 9,
        comparison: { jobId: request.jobId, revision: 8, priorRetained: true, frames: [
          { shotTimeMs: 42, beforePath: oldFrames[0]!.path, afterPath: expect.any(String),
            stateChanges: { camera: false, sampledLayerIds: [controlId], truncated: false } },
          { shotTimeMs: 1251, beforePath: null, afterPath: expect.any(String),
            stateChanges: { sampledLayerIds: [controlId] } },
        ] },
      });
      expect(await readFile(oldFrames[1]!.path, 'utf8')).toBe('replaced outside the observation');
    });
  });

  it('rechecks historical files on every completed receipt and degrades after removal, replacement, or expiry', async () => {
    const expire: Array<() => void> = [];
    const actualTimeout = globalThis.setTimeout;
    const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) => {
      if (delay === 15 * 60_000) expire.push(() => callback(...args));
      return actualTimeout(callback, delay, ...args);
    });
    try {
      await fixture(async ({ request, root, observation, result, moveControl }) => {
        expect(observation.request(request, root).ok).toBe(true);
        const before = (await result()).frames as Array<{ path: string }>;
        moveControl(200);
        const compare = { ...request, jobId: secondJobId, expectedRevision: 9, compareToJobId: jobId };
        expect(observation.request(compare, root).ok).toBe(true);
        const initial = await result(secondJobId);
        const paths = (receipt: Record<string, unknown>) => {
          const comparison = receipt.comparison as { priorRetained: boolean; frames: Array<{ beforePath: string | null }> };
          return [comparison.priorRetained, comparison.frames.map(frame => frame.beforePath)];
        };
        const inspect = () => data(observation.inspect({ name: 'job.status', jobId: secondJobId }));
        expect(paths(initial)).toEqual([true, before.map(frame => frame.path)]);
        const scope = { projectId: request.session.projectId, instanceId: request.session.instanceId,
          beforeRevision: 8, afterRevision: 9, shotIds: [request.shotId] };
        const review = () => observation.reviewComparison(secondJobId, scope);
        expect(review()).toMatchObject({ status: 'available', shotId: request.shotId });
        const [firstTime, secondTime] = review()!.frames.map(frame => frame.shotTimeMs);
        expect(await observation.readReviewStill(secondJobId, scope, firstTime!)).toMatchObject({
          shotId: request.shotId, shotTimeMs: firstTime, before: expect.any(Buffer), after: expect.any(Buffer),
        });
        expect(observation.reviewComparison(secondJobId, { ...scope, beforeRevision: 7 })).toBeUndefined();
        expect(observation.reviewComparison(secondJobId, { ...scope, shotIds: [] })).toBeUndefined();
        await unlink(before[0]!.path);
        expect(paths(inspect())).toEqual([true, [null, before[1]!.path]]);
        expect(review()?.status).toBe('partial');
        const after = initial.frames as Array<{ path: string }>;
        await unlink(after[1]!.path);
        await writeFile(after[1]!.path, 'replaced current frame');
        expect(await observation.readReviewStill(secondJobId, scope, secondTime!)).toBeUndefined();
        expect(await observation.readReviewStill(secondJobId, scope, firstTime!)).toBeUndefined();
        expect(paths(data(observation.request(compare, root)))).toEqual([true, [null, before[1]!.path]]);
        expect(inspect()).toMatchObject({ frames: [{ path: after[0]!.path }, { path: null }],
          comparison: { frames: [{ afterPath: after[0]!.path }, { afterPath: null }] } });
        expect(data(observation.inspect({ name: 'job.status', jobId }))).toMatchObject({
          frames: [{ path: null }, { path: before[1]!.path }],
        });
        expect(await readFile(after[1]!.path, 'utf8')).toBe('replaced current frame');
        expect(review()).toMatchObject({ status: 'unavailable', frames: [
          { beforePath: null, afterPath: after[0]!.path }, { beforePath: before[1]!.path, afterPath: null },
        ] });
        await unlink(before[1]!.path);
        await writeFile(before[1]!.path, 'not an owned frame');
        expect(paths(data(observation.request(compare, root)))).toEqual([true, [null, null]]);
        expect(expire).toHaveLength(2);
        expire[0]!();
        expect(observation.has(jobId)).toBe(false);
        expect(paths(inspect())).toEqual([false, [null, null]]);
        expect(await readFile(before[1]!.path, 'utf8')).toBe('not an owned frame');
      });
    } finally {
      timer.mockRestore();
    }
  });

  it('rejects a substituted app output directory even if it supplies the expected filenames', async () => {
    await fixture(async ({ request, root, observation, result }) => {
      expect(observation.request(request, root).ok).toBe(true);
      const prior = await result();
      const compare = { ...request, jobId: secondJobId, compareToJobId: jobId };
      expect(observation.request(compare, root).ok).toBe(true);
      await result(secondJobId);
      const directory = String(prior.outputPath);
      await rename(directory, directory + '-moved');
      await mkdir(directory);
      const foreign = path.join(directory, path.basename((prior.frames as Array<{ path: string }>)[0]!.path));
      await writeFile(foreign, 'replacement folder');
      const receipt = data(observation.inspect({ name: 'job.status', jobId: secondJobId }));
      expect(receipt).toMatchObject({ comparison: { priorRetained: true, frames: [{ beforePath: null }, { beforePath: null }] } });
      expect(await readFile(foreign, 'utf8')).toBe('replacement folder');
    });
  });

  it('measures the actual mirrored bone tip from the Clip center in project-screen pixels', () => {
    const rig = buildBoneFixture(1);
    const boneId = '10000000-0000-4000-8000-000000000120';
    const clipped = withClip(withBones(rig.project, rig.characterId, [{
      id: boneId, name: '已标定指尖', parentBoneId: null, restLocal: { x: 140, y: 60, rotationDeg: 0 },
    }]), rig.shotId, rig.layerId);
    const project = ProjectSchema.parse({ ...clipped, shots: clipped.shots.map(shot => shot.id !== rig.shotId ? shot : {
      ...shot, layers: shot.layers.map(layer => layer.id !== rig.layerId ? layer : {
        ...layer, scaleX: 1, scaleY: 1, flipX: true, rotationDeg: 90,
        shotMotion: { ...layer.shotMotion, adaptiveBasis: { ...layer.shotMotion!.adaptiveBasis,
          fixedCharacterCenter: { x: 100, y: 50 } } },
      }),
    }) });
    const render = vi.fn();
    const observation = createDesktopFrameObservationJobs({
      getActiveJobId: vi.fn(), getJob: vi.fn(), cancelJob: vi.fn(), startPngSequenceExport: render,
    }, () => ({ project, revision: 8, dirty: false, openInstanceId: 1 }), undefined, () => false);
    const request = DesktopAutomationSocketCommandSchema.parse({
      name: 'observe.frames', jobId, shotId: rig.shotId, delivery: 'geometry', expectedRevision: 8,
      session: { sessionId: IDS.project, projectId: project.id, instanceId: 1 },
      samples: { kind: 'frames', frameIndexes: [0, 0, 1] },
      reachProbe: {
        tip: { layerId: rig.layerId, boneId, x: 10, y: 0 },
        torsoBox: { layerId: rig.layerId, x: 0, y: 0, width: 40, height: 20 },
      },
    }) as DesktopFrameObservationCommand;
    const reply = data(observation.request(request, '/test/project'));
    expect(reply.geometry).toMatchObject({ reach: {
      visibility: 'unknown-not-measured', completeConsecutiveFrames: true,
      outsideSampleRuns: [{ startFrame: 0, endFrame: 1 }],
      coverage: { requestedSamples: 3, measuredSamples: 3 },
    } });
    const geometry = reply.geometry as { reach: { observations: { protrusionPx: number }[] } };
    for (const row of geometry.reach.observations) expect(row.protrusionPx).toBeCloseTo(10, 5);
    expect(data(observation.inspect({ name: 'job.status', jobId, receiptMode: 'diagnostic' }))).toMatchObject({
      status: 'completed', delivery: 'geometry', reach: { visibility: 'unknown-not-measured', completeConsecutiveFrames: true,
        coverage: { requestedSamples: 3, measuredSamples: 3 } }, evidenceChecks: { geometry: 'formal-evaluation', picture: 'not-reported' },
    });
    expect(render).not.toHaveBeenCalled();
  });

  it('joins a screening terminal write only while settling and retains the original proof after an unsuccessful write', async () => {
    await fixture(async ({ observation, request, root, result }) => {
      const setId = randomUUID(), receiptId = randomUUID();
      const action = { kind: 'observe' as const, setId, jobId, shotId: request.shotId,
        expectedRevision: request.expectedRevision, candidateIds: [setId], candidateVersions: [{ id: setId, version: 1 }],
        samples: { kind: 'frames' as const, frameIndexes: [0] },
        output: { width: 2, height: 2 }, screening: { receiptId, imageLimit: 1, timeLimitMs: 60_000 } };
      const scope = { root, session: request.session, setId, shotId: request.shotId,
        revision: request.expectedRevision, receiptId, frameIndexes: [0], continuous: false,
        candidateVersions: action.candidateVersions, pin: [] };
      let begin!: () => void, finish!: (value: boolean) => void;
      const started = new Promise<void>(resolve => { begin = resolve; });
      const pending = new Promise<boolean>(resolve => { finish = resolve; });
      let settlements = 0;
      expect(observation.requestRehearsal(action, request.session, root, [{ id: setId, version: 1, label: '原版', changes: [] }],
        undefined, async read => {
          expect(await read(scope)).toMatchObject({ status: 'completed' });
          if (settlements++ > 0) return true;
          begin(); return pending;
        }).ok).toBe(true);
      try {
        await started;
        expect(data(observation.inspect({ name: 'job.status', jobId }))).toMatchObject({ status: 'running', screeningSettlement: 'settling' });
        expect(await observation.waitForScreeningSettlement(1)).toBe(false);
        let joined = false;
        const close = observation.waitForScreeningSettlement().then(value => { joined = value; });
        await Promise.resolve();
        expect(joined).toBe(false);
        finish(false);
        await close;
        expect(joined).toBe(false);
        expect(await result()).toMatchObject({ status: 'completed', screeningSettlement: 'outcome-unknown' });
        expect(await observation.waitForScreeningSettlement()).toBe(false);
        expect(await observation.screeningEvidence(jobId, scope)).toMatchObject({ status: 'completed',
          candidates: [{ id: setId, frames: [{ timeMs: 0, sha256: expect.stringMatching(/^[a-f0-9]{64}$/) }] }] });
        expect(await observation.reconcileScreeningEvidence(jobId, { ...scope, receiptId: randomUUID() })).toBe(false);
        expect(await observation.waitForScreeningSettlement()).toBe(false);
        expect(await observation.reconcileScreeningEvidence(jobId, scope)).toBe(true);
        expect(settlements).toBe(2);
        expect(await observation.waitForScreeningSettlement()).toBe(true);
        expect(data(observation.inspect({ name: 'job.status', jobId }))).toMatchObject({ screeningSettlement: 'durable' });
      } finally { finish(false); }
    });
  });

  it('rejects a common reach window when its intentionally omitted endpoint is beyond a shortened candidate', async () => {
    await fixture(async ({ observation, request, root, result, readProject, loads }) => {
      const project = readProject();
      const candidateId = randomUUID(), setId = randomUUID();
      const shortened = ProjectSchema.parse({ ...project, shots: project.shots.map(shot => shot.id === request.shotId
        ? { ...shot, durationMs: frameTimeMs(12, project.fps) } : shot) });
      const probe = { tip: { layerId: IDS.layerChar, x: 120, y: 10 },
        torsoBox: { layerId: IDS.layerChar, x: 0, y: 0, width: 100, height: 100 } };
      expect(observation.requestRehearsal({ kind: 'observe', setId, jobId, shotId: request.shotId,
        expectedRevision: request.expectedRevision, candidateIds: [setId, candidateId], delivery: 'geometry',
        samples: { kind: 'reach-window', startFrame: 10, endFrame: 12, omitFrames: [12] }, reachProbe: probe },
        request.session, root, [
          { id: setId, version: 1, label: '原版', changes: [] },
          { id: candidateId, version: 1, label: '缩短版', changes: RehearsalChangeSchema.array().parse(rehearsalChanges(project, shortened, [request.shotId])) },
        ]).ok).toBe(true);
      expect(await result()).toMatchObject({ status: 'partial', candidates: [
        { status: 'completed', geometry: { reach: { coverageWindow: { expectedFrames: 3, measuredFrames: 0 } } } },
        { status: 'failed', error: expect.stringContaining('Reach window') },
      ] });
      expect(loads).toHaveLength(0);
    });
  });

  it.each([false, true])('keeps a queued comparison source under receipt pressure and releases it when done (%s)', async cancel => {
    await fixture(async ({ observation, request, root, renderer, result }) => {
      expect(observation.request(request, root).ok).toBe(true);
      expect(await result()).toMatchObject({ status: 'completed' });
      const comparisonId = '10000000-0000-4000-8000-000000000136';
      let release!: () => void;
      const hold = new Promise<void>(resolve => { release = resolve; });
      const render = renderer.renderFrame;
      renderer.renderFrame = async incoming => { await hold; return render(incoming); };
      const geometryQuery = () => observation.request({ ...request, jobId: randomUUID(),
        delivery: 'geometry', output: undefined }, root);
      try {
        expect(observation.request({ ...request, jobId: secondJobId }, root).ok).toBe(true);
        expect(data(observation.request({ ...request, jobId: comparisonId, compareToJobId: jobId }, root)))
          .toMatchObject({ status: 'running', phase: 'queued' });
        for (let index = 0; index < 10; index++) expect(geometryQuery().ok).toBe(true);
        expect(data(observation.inspect({ name: 'job.status', jobId }))).toMatchObject({ status: 'completed' });
        if (cancel) {
          expect(data(observation.inspect({ name: 'job.cancel', jobId: comparisonId }))).toMatchObject({ status: 'cancelled' });
          expect(await result(comparisonId)).toMatchObject({ status: 'cancelled' });
        }
        release();
        await result(secondJobId);
        if (!cancel) expect(await result(comparisonId)).toMatchObject({ status: 'completed',
          comparison: { priorRetained: true } });
        expect(geometryQuery().ok).toBe(true);
        expect(observation.inspect({ name: 'job.status', jobId })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
      } finally {
        release();
        await observation.whenSettled(comparisonId);
      }
    });
  });

  it('follows the fixed-center bone through mirror, rotation, parent space and output fit without inventing hidden points', async () => {
    const rig = buildBoneFixture(1);
    const boneId = '10000000-0000-4000-8000-000000000130';
    const setId = '10000000-0000-4000-8000-000000000131';
    const hiddenId = '10000000-0000-4000-8000-000000000132';
    const clipped = withClip(withBones(rig.project, rig.characterId, [{
      id: boneId, name: '固定中心脚点', parentBoneId: null, restLocal: { x: 140, y: 60, rotationDeg: 0 },
    }]), rig.shotId, rig.layerId);
    const shot = clipped.shots[0]!;
    const parent = shot.layers.find(layer => layer.id === IDS.layerAsset)!;
    const character = shot.layers.find(layer => layer.id === rig.layerId)!;
    const png = encodeRgbaPng({ width: 640, height: 640, data: new Uint8Array(640 * 640 * 4).fill(255) });
    const project = ProjectSchema.parse({ ...clipped,
      assets: clipped.assets.map(asset => asset.id !== IDS.assetChar ? asset : {
        ...asset, relativePath: 'assets/char.png', sha256: createHash('sha256').update(png).digest('hex'),
      }),
      shots: [{ ...shot, backgroundLayerId: null, layers: [
        { ...parent, source: { kind: 'asset', assetId: IDS.assetChar }, x: 400, y: 200, scaleX: 2, scaleY: 2, rotationDeg: 0, depth: 0, zIndex: 0 },
        { ...character, parentLayerId: parent.id, x: 200, y: 150, scaleX: 1, scaleY: 1, flipX: true,
          rotationDeg: 90, depth: 0, zIndex: 1, shotMotion: { ...character.shotMotion, adaptiveBasis: {
            ...character.shotMotion!.adaptiveBasis, fixedCharacterCenter: { x: 100, y: 50 },
          } } },
      ] }],
    });
    const hidden: Project = { ...project, shots: project.shots.map(row => ({ ...row,
      layers: row.layers.map(layer => layer.id === rig.layerId ? { ...layer, visible: false } : layer),
    })) };
    await fixture(async ({ root, observation, request, result }) => {
      await mkdir(path.join(root, 'assets'));
      await writeFile(path.join(root, 'assets', 'char.png'), png);
      const action = { kind: 'observe' as const, setId, shotId: rig.shotId, expectedRevision: request.expectedRevision,
        jobId, candidateIds: [setId, hiddenId], output: { width: 320, height: 240, fit: 'fit' as const },
        continuous: { startFrame: 0, endFrame: 1, follow: { width: 20, height: 20,
          targets: [{ layerId: rig.layerId, boneId, offsetX: 10 }],
          tracks: [{ candidateId: hiddenId, frames: [{ frameIndex: 1, points: [{ x: 80, y: 90 }] }] }],
        } },
      };
      expect(data(observation.requestRehearsal(action, request.session, root, [
        { id: setId, label: '原版', version: 1, changes: [] },
        { id: hiddenId, label: '隐藏角色', version: 1, changes: RehearsalChangeSchema.array().parse(rehearsalChanges(project, hidden, [rig.shotId])) },
      ]))).toMatchObject({ status: 'running' });
      // Clip-local (50, 10) -> mirrored/rotated child (190, 100) -> world
      // (780, 400) -> fitted output (130, 96.67), including 30px letterbox.
      expect(await result()).toMatchObject({ status: 'completed', candidates: [
        { frames: [{ region: { x: 120, y: 87, width: 20, height: 20 } }, { region: { x: 120, y: 87 } }] },
        { frames: [{ region: null }, { region: { x: 70, y: 80, width: 20, height: 20 } }] },
      ] });
    }, false, false, undefined, undefined, project);
  });

  it('preserves the validated replacement queue position and neighbouring observations', async () => {
    await fixture(async ({ request, root, observation, result, renderer, renders, readProject }) => {
      const setId = '10000000-0000-4000-8000-000000000125';
      const newId = '10000000-0000-4000-8000-000000000126';
      const otherSet = '10000000-0000-4000-8000-000000000127';
      const variants = (id: string) => [{ id, version: 1, label: '原版', changes: [] }];
      const action = {
        kind: 'observe' as const, setId, shotId: request.shotId, expectedRevision: request.expectedRevision,
        jobId: secondJobId, candidateIds: [setId], output: request.output,
        continuous: { startFrame: 20, endFrame: 20 },
      };
      // Same-class continuous neighbours preserve the replacement's FIFO age.
      // A later single-frame Agent request has higher priority and may pass
      // these three at the safe dispatch boundary.
      const predecessor = { ...action, jobId: randomUUID(), continuous: { startFrame: 6, endFrame: 6 } };
      const successor = { ...action, jobId: randomUUID(), continuous: { startFrame: 12, endFrame: 12 } };
      const still = { ...request, jobId: randomUUID(), samples: { kind: 'times' as const, timesMs: [375] } };
      let unblock!: () => void;
      let markActive!: () => void;
      const active = new Promise<void>(resolve => { markActive = resolve; });
      const gate = new Promise<void>(resolve => { unblock = resolve; });
      const renderOriginal = renderer.renderFrame;
      renderer.renderFrame = async incoming => {
        markActive();
        await gate;
        return renderOriginal(incoming);
      };
      try {
        expect(observation.request(request, root).ok).toBe(true);
        await active;
        expect(data(observation.requestRehearsal(predecessor, request.session, root, variants(setId)))).toMatchObject({ status: 'running', queued: true });
        expect(data(observation.requestRehearsal(action, request.session, root, variants(setId))))
          .toMatchObject({ status: 'running', queued: true });
        expect(data(observation.requestRehearsal(successor, request.session, root, variants(setId)))).toMatchObject({ status: 'running', queued: true });
        expect(data(observation.request(still, root))).toMatchObject({ phase: 'queued' });
        const replacement = { ...action, jobId: newId,
          continuous: { startFrame: 21, endFrame: 21, replaceQueuedJobId: secondJobId } };
        const envelope = { name: 'rehearsal', session: request.session, action: replacement };
        expect(DesktopAutomationSocketCommandSchema.safeParse(envelope).success).toBe(true);
        expect(DesktopAutomationSocketCommandSchema.safeParse({ ...envelope, action: {
          ...replacement, continuous: { ...replacement.continuous, reuseOf: secondJobId },
        } }).success).toBe(false);
        expect(observation.requestRehearsal({ ...replacement, setId: otherSet, candidateIds: [otherSet] },
          request.session, root, variants(otherSet))).toMatchObject({ ok: false });
        expect(data(observation.inspect({ name: 'job.status', jobId: secondJobId })))
          .toMatchObject({ status: 'running', queued: true });
        expect(observation.requestRehearsal({ ...replacement, layerIds: [otherSet] },
          request.session, root, variants(setId))).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
        expect(data(observation.inspect({ name: 'job.status', jobId: secondJobId })))
          .toMatchObject({ status: 'running', queued: true });
        const accepted = data(observation.requestRehearsal(replacement, request.session, root, variants(setId)));
        expect(accepted).toMatchObject({ jobId: newId, queued: true, replacesJobId: secondJobId });
        expect(data(observation.requestRehearsal(replacement, request.session, root, variants(setId)))).toEqual(accepted);
        expect(await result(secondJobId)).toMatchObject({ status: 'cancelled', replacedByJobId: newId });
        expect(data(observation.inspect({ name: 'job.status', jobId }))).toMatchObject({ status: 'running' });
        unblock();
        expect(await result(newId)).toMatchObject({ status: 'completed', completedCandidates: 1 });
        expect(await result(predecessor.jobId)).toMatchObject({ status: 'completed' });
        expect(await result(successor.jobId)).toMatchObject({ status: 'completed' });
        expect(await result(still.jobId)).toMatchObject({ status: 'completed' });
        expect(renders.map(frame => frame.shotLocalTimeMs)).toEqual([42, 1251, 375, ...[6, 21, 12].map(frame => frameTimeMs(frame, readProject().fps))]);
      } finally {
        unblock();
        await Promise.all([observation.whenSettled(newId), observation.whenSettled(predecessor.jobId),
          observation.whenSettled(successor.jobId), observation.whenSettled(still.jobId)]);
      }
    });
  });

  it.each(['all-borrowed', 'part-borrowed', 'reopened', 'current'] as const)(
    'settles queued rehearsal reuse against its actual Project identity (%s)', async scenario => {
      await fixture(async ({ observation, request, root, renderer, result, renders, moveControl, reopenProject, readProject }) => {
        const setId = '10000000-0000-4000-8000-000000000134';
        const attemptId = '10000000-0000-4000-8000-000000000135';
        const variant = { id: setId, version: 1, label: '原版', changes: [] };
        const base = { kind: 'observe' as const, setId, shotId: request.shotId, expectedRevision: request.expectedRevision,
          jobId: secondJobId, candidateIds: [setId], output: request.output, continuous: { startFrame: 20, endFrame: 21 } };
        expect(observation.requestRehearsal(base, request.session, root, [variant]).ok).toBe(true);
        const original = await result(secondJobId);
        expect(original).toMatchObject({ status: 'completed', playbackAvailable: true });
        let release!: () => void;
        const hold = new Promise<void>(resolve => { release = resolve; });
        const render = renderer.renderFrame;
        renderer.renderFrame = async incoming => { await hold; return render(incoming); };
        try {
          expect(observation.request(request, root).ok).toBe(true);
          const attempt = { ...base, jobId: attemptId, continuous: { startFrame: 21,
            endFrame: scenario === 'part-borrowed' ? 22 : 21, reuseOf: secondJobId } };
          expect(data(observation.requestRehearsal(attempt, request.session, root, [variant])))
            .toMatchObject({ status: 'running', queued: true });
          if (scenario === 'reopened') reopenProject();
          else if (scenario !== 'current') moveControl(410);
          if (scenario !== 'current') {
            expect(data(observation.inspect({ name: 'job.status', jobId: attemptId }))).toMatchObject({
              queued: true, completedCandidates: 0, playbackAvailable: false, candidates: [{ completedFrames: 0 }],
            });
          }
          release();
          await result();
          const settled = await result(attemptId);
          if (scenario === 'current') {
            expect(settled).toMatchObject({ status: 'completed', playbackAvailable: true, completedCandidates: 1 });
          } else {
            expect(settled).toMatchObject({ status: 'failed', playbackAvailable: false, completedCandidates: 0,
              candidates: [{ status: 'failed', completedFrames: 0 }] });
            expect(settled).not.toHaveProperty('playbackPath');
            expect(observation.controls(attemptId, root, request.session, request.expectedRevision, 'open')).toMatchObject({ ok: false });
          }
          expect(renders.filter(frame => frame.shotLocalTimeMs === frameTimeMs(21, readProject().fps))).toHaveLength(1);
          expect(renders.some(frame => frame.shotLocalTimeMs === frameTimeMs(22, readProject().fps))).toBe(false);
          expect(await result(secondJobId)).toEqual(original);
        } finally {
          release();
          await observation.whenSettled(attemptId);
        }
      });
    });

  it('does not start a stale continuous capture after an external renderer lease wait', async () => {
    let available = false;
    let unblock!: () => void;
    let reached!: () => void;
    const waiting = new Promise<void>(resolve => { reached = resolve; });
    await fixture(async ({ observation, request, root, result, renders, moveControl }) => {
      const setId = '10000000-0000-4000-8000-000000000139';
      try {
        expect(observation.requestRehearsal({ kind: 'observe', setId, jobId, shotId: request.shotId,
          expectedRevision: request.expectedRevision, candidateIds: [setId], output: request.output,
          continuous: { startFrame: 20, endFrame: 21 },
        }, request.session, root, [{ id: setId, label: '原版', version: 1, changes: [] }]).ok).toBe(true);
        await waiting;
        moveControl(412);
        available = true;
        unblock();
        expect(await result()).toMatchObject({ status: 'failed', completedCandidates: 0, playbackAvailable: false });
        expect(renders).toEqual([]);
      } finally {
        available = true;
        unblock?.();
      }
    }, false, false, () => available, () => new Promise<void>(resolve => { unblock = resolve; reached(); }));
  });

  it('returns changing formal layer and camera trajectories without pixels while a PNG job owns the renderer', async () => {
    await fixture(async ({ request, root, observation, result, loads }) => {
      const { output, ...sampleRequest } = request;
      const geometry = { ...sampleRequest, jobId: secondJobId, delivery: 'geometry' as const,
        samples: { kind: 'times' as const, timesMs: [0, 1000] } };
      expect(DesktopAutomationSocketCommandSchema.safeParse(geometry).success).toBe(true);
      expect(observation.request({ ...geometry, output }, root)).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
      expect(observation.request({ ...geometry, expectedRevision: 7 }, root)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
      expect(await readdir(root)).toEqual([]);
      expect(observation.request(request, root).ok).toBe(true);
      const receipt = data(observation.request(geometry, root));
      expect(receipt).toMatchObject({
        delivery: 'geometry', completedFrames: 2, status: 'completed', revision: 8,
        geometry: { pixelCapture: false, source: 'formal-evaluation',
          samples: [{ shotTimeMs: 0 }, { shotTimeMs: 1000 }], camera: [{ centerX: 960 }, { centerX: 1160 }],
          tracks: [{ layerId: controlId, anchors: [{ x: 120, y: 90 }, { x: 220, y: 90 }], bones: [] }],
        },
      });
      expect(receipt).not.toHaveProperty('outputPath');
      expect(receipt).not.toHaveProperty('frames');
      expect(receipt).not.toHaveProperty('renderSettings');
      expect(data(observation.inspect({ name: 'job.status', jobId: secondJobId }))).toEqual(receipt);
      expect((await result()).status).toBe('completed');
      expect(loads).toHaveLength(1);
    }, false, true);
  });

  it('turns authored milestones into bounded actual render requests and reasons', async () => {
    await fixture(async ({ request, root, observation, renders, result }) => {
      const { layerIds: selected, ...unfiltered } = request;
      expect(selected).toEqual([controlId]);
      expect(data(observation.request({ ...unfiltered, samples: { kind: 'milestones', limit: 4 } }, root)))
        .toMatchObject({ totalFrames: 4, milestones: [
          { timeMs: 0, reasons: ['opening'] }, { timeMs: 500, reasons: ['dialogue-start'] },
          { timeMs: 1000, reasons: ['dialogue-end'] }, { timeMs: 2958, reasons: ['closing'] },
        ] });
      expect(await result()).toMatchObject({ status: 'completed', frames: [
        { shotTimeMs: 0 }, { shotTimeMs: 500 }, { shotTimeMs: 1000 }, { shotTimeMs: 2958 },
      ] });
      expect(renders.map(frame => frame.shotLocalTimeMs)).toEqual([0, 500, 1000, 2958]);
    }, true);
  });

  it('keeps the observation active until frozen output cleanup finishes', async () => {
    const original = ExportPreparationService.prototype.finalizeCandidateExport;
    let reachedCleanup!: () => void;
    let allowCleanup!: () => void;
    const reached = new Promise<void>(resolve => { reachedCleanup = resolve; });
    const allowed = new Promise<void>(resolve => { allowCleanup = resolve; });
    const cleanup = vi.spyOn(ExportPreparationService.prototype, 'finalizeCandidateExport')
      .mockImplementation(async function (this: ExportPreparationService, snapshotId) {
        reachedCleanup();
        await allowed;
        return original.call(this, snapshotId);
      });
    try {
      await fixture(async ({ request, root, observation, result }) => {
        try {
          expect(observation.request(request, root).ok).toBe(true);
          await Promise.race([reached, observation.whenSettled(jobId)]);
          expect(cleanup).toHaveBeenCalledOnce();
          expect(data(observation.inspect({ name: 'job.status', jobId }))).toMatchObject({ status: 'running', phase: 'committing' });
          expect(data(observation.request({ ...request, jobId: secondJobId }, root)))
        .toMatchObject({ jobId: secondJobId, status: 'running', phase: 'queued' });
      expect(data(observation.inspect({ name: 'job.cancel', jobId: secondJobId })))
        .toMatchObject({ accepted: true, status: 'cancelled' });
        } finally {
          allowCleanup();
        }
        expect(await result()).toMatchObject({ status: 'completed' });
      });
    } finally {
      allowCleanup();
      cleanup.mockRestore();
    }
  });

  it('rejects out-of-domain frames and stale revisions before creating output, and supports cancellation during preparation', async () => {
    await fixture(async ({ request, root, observation, loads, result }) => {
      expect(observation.request({ ...request, expectedRevision: 7 }, root)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
      expect(observation.request({ ...request, samples: { kind: 'sequence', startFrame: 70, count: 3 } }, root))
        .toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
      expect(await readdir(root)).toEqual([]);
      expect(observation.request(request, root).ok).toBe(true);
      expect(data(observation.inspect({ name: 'job.cancel', jobId }))).toMatchObject({ accepted: true });
      expect(await result()).toMatchObject({ status: 'cancelled' });
      expect(loads).toEqual([]);
      expect(await readdir(root)).toEqual([]);
    });
  });
});

it('cancels a queued rehearsal batch without capturing its remaining candidates', async () => {
  let waiting!: () => void;
  const queued = new Promise<void>(resolve => { waiting = resolve; });
  await fixture(async ({ observation, request, root, result, renders }) => {
    const ids = [
      '10000000-0000-4000-8000-000000000140',
      '10000000-0000-4000-8000-000000000141',
    ];
    const action = { kind: 'observe' as const, setId: secondJobId, shotId: request.shotId, jobId,
      candidateIds: ids, expectedRevision: request.expectedRevision, samples: request.samples, output: request.output };
    const start = data(observation.requestRehearsal(action, request.session, root,
      ids.map((id, i) => ({ id, label: 'candidate ' + i, version: 1, changes: [] }))));
    expect(start.status).toBe('running');
    await queued;
    expect(data(observation.inspect({ name: 'job.cancel', jobId }))).toMatchObject({ accepted: true });
    expect(await result()).toMatchObject({ status: 'cancelled', completedCandidates: 0,
      candidates: [{ id: ids[0], status: 'cancelled' }, { id: ids[1], status: 'cancelled' }] });
    expect(renders).toEqual([]);
    expect(observation.hasActiveCapture()).toBe(false);
  }, false, false, () => false, signal => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    waiting();
  }));
});

it('keeps the first capture when cancelling a second candidate before it acquires the renderer', async () => {
  let available = () => true;
  let released = 0;
  let second!: () => void;
  const ready = new Promise<void>(resolve => { second = resolve; });
  await fixture(async ({ request, root, observation, result, loads }) => {
    available = () => loads.length !== 1;
    const ids = [jobId, secondJobId];
    const action = { kind: 'observe' as const, setId: secondJobId, shotId: request.shotId, jobId,
      candidateIds: ids, expectedRevision: request.expectedRevision, samples: request.samples, output: request.output };
    expect(observation.requestRehearsal(action, request.session, root,
      ids.map(id => ({ id, label: id, version: 1, changes: [] }))).ok).toBe(true);
    await ready;
    expect(released).toBe(1);
    available = () => true;
    expect(data(observation.inspect({ name: 'job.cancel', jobId })).accepted).toBe(true);
    const settled = await result();
    expect(settled).toMatchObject({ status: 'cancelled', completedCandidates: 1,
      candidates: [{ status: 'completed' }, { status: 'cancelled' }] });
    const first = (settled.candidates as { frames: { path: string }[] }[])[0]!.frames[0]!.path;
    expect((await readFile(first)).length).toBeGreaterThan(0);
    expect(loads).toHaveLength(1);
    expect(observation.request({ ...request, jobId: secondJobId }, root).ok).toBe(true);
    expect((await result(secondJobId)).status).toBe('completed');
    expect(released).toBe(2);
  }, false, false, () => available(), async signal => {
    if (available()) return () => { released++; };
    second();
    await new Promise<void>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  });
});

it('cleans an interrupted PNG sequence after the first frame and allows immediate retry', async () => {
  await fixture(async ({ request, root, observation, result, renderer, renders }) => {
    const render = renderer.renderFrame.bind(renderer);
    vi.spyOn(renderer, 'renderFrame').mockImplementationOnce(render).mockRejectedValueOnce(new Error('Capture failed'));
    expect(observation.request(request, root).ok).toBe(true);
    expect(await result()).toMatchObject({ status: 'failed' });
    expect(renders).toHaveLength(1);
    expect((await readdir(root)).filter(name => name.startsWith('panda-observe-'))).toEqual([]);
    expect(observation.request({ ...request, jobId: secondJobId }, root).ok).toBe(true);
    expect(await result(secondJobId)).toMatchObject({ status: 'completed', completedFrames: 2 });
  });
});

describe('six-shot storyboard shared verified frozen media (#2741)', () => {
  it('shares verified frozen media across L08/L17/L20/L28/L40/L49 so 30 shared assets are read and hashed <= 30 times total, isolates post-freeze edits and single-shot errors, and releases on cancel', async () => {
    const base = buildProject();
    const assetCount = 30;
    const pngs: Uint8Array[] = [];
    const sharedAssets = Array.from({ length: assetCount }, (_, idx) => {
      const dataBytes = new Uint8Array(2 * 2 * 4).fill(255);
      dataBytes[0] = (idx * 7) % 256;
      dataBytes[1] = (idx * 13) % 256;
      const bytes = encodeRgbaPng({ width: 2, height: 2, data: dataBytes });
      pngs.push(bytes);
      return {
        ...base.assets.find(row => row.id === IDS.assetBg)!,
        id: randomUUID(),
        name: `shared-${idx}.png`,
        relativePath: `assets/shared-${idx}.png`,
        width: 2,
        height: 2,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      };
    });
    const extraL20Bytes = encodeRgbaPng({ width: 2, height: 2, data: Uint8Array.from({ length: 16 }, (_, i) => (i % 4 === 3 ? 255 : 199)) });
    const extraL20Asset = {
      ...base.assets.find(row => row.id === IDS.assetBg)!,
      id: randomUUID(),
      name: 'l20-only.png',
      relativePath: 'assets/l20-only.png',
      width: 2,
      height: 2,
      sha256: createHash('sha256').update(extraL20Bytes).digest('hex'),
    };
    const templateLayer = base.shots[0]!.layers.find(layer => layer.source.kind === 'asset')!;
    const shotNames = ['L08', 'L17', 'L20', 'L28', 'L40', 'L49'] as const;
    const shots = shotNames.map(name => ({
      ...base.shots[0]!,
      name,
      id: randomUUID(),
      backgroundLayerId: null,
      timelineEvents: [],
      audioClips: [],
      dialogues: [],
      layers: [
        ...sharedAssets.map((asset, idx) => ({
          ...templateLayer,
          id: randomUUID(),
          name: `${name}-layer-${idx}`,
          zIndex: idx,
          source: { kind: 'asset' as const, assetId: asset.id },
        })),
        ...(name === 'L20' ? [{
          ...templateLayer,
          id: randomUUID(),
          name: 'L20-extra',
          zIndex: assetCount,
          source: { kind: 'asset' as const, assetId: extraL20Asset.id },
        }] : []),
      ],
    }));
    const project = ProjectSchema.parse({
      ...base,
      assets: [...sharedAssets, extraL20Asset],
      characters: [],
      voiceProfiles: [],
      shots,
    });

    await fixture(async ({ request, observation, root, renderer, loads }) => {
      await mkdir(path.join(root, 'assets'), { recursive: true });
      for (let i = 0; i < assetCount; i++) {
        await writeFile(path.join(root, sharedAssets[i]!.relativePath), pngs[i]!);
      }
      await writeFile(path.join(root, extraL20Asset.relativePath), extraL20Bytes);

      const originalRender = renderer.renderFrame.bind(renderer);
      let mutatedAfterShot1 = false;
      renderer.renderFrame = async input => {
        const frame = await originalRender(input);
        if (!mutatedAfterShot1 && loads.length === 1) {
          mutatedAfterShot1 = true;
          // Mutate shared-0 on disk AFTER Shot 1 (L08) has frozen it:
          // remaining shots in THIS batch must keep the frozen bytes, not mix in post-freeze edits!
          await writeFile(path.join(root, sharedAssets[0]!.relativePath), encodeRgbaPng({
            width: 2, height: 2, data: new Uint8Array(16).fill(11),
          }));
        }
        return {
          ...frame,
          pngBytes: new Uint8Array(encodeRgbaPng({ width: frame.width, height: frame.height, data: new Uint8Array(frame.width * frame.height * 4).fill(255) })),
        };
      };

      const diskReadSpy = vi.spyOn(AssetCanvasImageService.prototype, 'readFromValidatedProject');
      const rows = shots.map(({ id }) => ({ shotId: id, frameIndex: 1 }));
      const res1 = data(await observation.requestStoryboard({
        ...request,
        layerIds: undefined,
        jobId: randomUUID(),
        shotId: rows[0]!.shotId,
        samples: { kind: 'frames', frameIndexes: [1] },
        storyboard: rows.slice(1),
      }, root));
      expect(res1).toMatchObject({ capturedCount: 6, pendingCount: 0, reusedCount: 0 });
      // 30 shared assets + 1 L20-only asset = 31 unique assets -> disk reads must be <= 31 (NOT 6 * 30 = 181)!
      expect(diskReadSpy.mock.calls.length).toBeLessThanOrEqual(assetCount + 1);
      // Verify all 6 loads received the original frozen bytes of shared-0 (not the post-freeze disk overwrite)
      const shared0Loads = loads.map(l => l.media.find(m => m.assetId === sharedAssets[0]!.id)?.bytes);
      expect(shared0Loads).toHaveLength(6);
      for (const b of shared0Loads) {
        expect(Buffer.compare(Buffer.from(b!), Buffer.from(pngs[0]!))).toBe(0);
      }

      // Restore shared-0, corrupt ONLY L20's unique asset on disk, and run a NEW storyboard batch:
      // shared-0 is clean again; L20 must fail with pending while the other 5 shots still deliver!
      await writeFile(path.join(root, sharedAssets[0]!.relativePath), pngs[0]!);
      await writeFile(path.join(root, extraL20Asset.relativePath), encodeRgbaPng({
        width: 2, height: 2, data: new Uint8Array(16).fill(42),
      }));
      diskReadSpy.mockClear();
      // Force fresh capture by changing output width so retained frames are not reused
      const res2 = data(await observation.requestStoryboard({
        ...request,
        layerIds: undefined,
        output: { width: 128, height: 72, transparent: true, fit: 'crop' },
        jobId: randomUUID(),
        shotId: rows[0]!.shotId,
        samples: { kind: 'frames', frameIndexes: [1] },
        storyboard: rows.slice(1),
      }, root));
      expect(res2).toMatchObject({ capturedCount: 5, pendingCount: 1, reusedCount: 0 });
      expect((res2.shots as { status: string }[])[2]).toMatchObject({ status: 'pending' });
      // Next batch read fresh from disk (no stale cache from batch 1) and stayed <= 31 reads!
      expect(diskReadSpy.mock.calls.length).toBeLessThanOrEqual(assetCount + 1);

      // Disconnect/cancel mid-batch releases temp work and allows clean retry on next batch
      await writeFile(path.join(root, extraL20Asset.relativePath), extraL20Bytes);
      let connected = true;
      let callsInCancelled = 0;
      const prevRender = renderer.renderFrame;
      renderer.renderFrame = async input => {
        callsInCancelled++;
        if (callsInCancelled === 2) connected = false;
        return prevRender(input);
      };
      const cancelled = await observation.requestStoryboard({
        ...request,
        layerIds: undefined,
        output: { width: 160, height: 90, transparent: true, fit: 'crop' },
        jobId: randomUUID(),
        shotId: rows[0]!.shotId,
        samples: { kind: 'frames', frameIndexes: [1] },
        storyboard: rows.slice(1),
      }, root, () => connected);
      expect(cancelled).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });

      // Retry after cancellation succeeds cleanly
      renderer.renderFrame = prevRender;
      const retried = data(await observation.requestStoryboard({
        ...request,
        layerIds: undefined,
        output: { width: 160, height: 90, transparent: true, fit: 'crop' },
        jobId: randomUUID(),
        shotId: rows[0]!.shotId,
        samples: { kind: 'frames', frameIndexes: [1] },
        storyboard: rows.slice(1),
      }, root));
      expect(retried).toMatchObject({ capturedCount: 6, pendingCount: 0 });
    }, false, false, undefined, undefined, project, false, () => 'renderer-1');
  }, 30_000);

  it('keeps MainProjectAssetReader instanceof and prototype.read intact so untrusted readers still fall back safely', async () => {
    const reader = MainProjectAssetReader.createTaskScoped({
      projectRoot: path.resolve('C:/nonexistent-project-a'),
      projectId: randomUUID(),
    });
    expect(reader).toBeInstanceOf(MainProjectAssetReader);
    expect(reader.read).toBe(MainProjectAssetReader.prototype.read);
    reader.dispose();
  });
});
