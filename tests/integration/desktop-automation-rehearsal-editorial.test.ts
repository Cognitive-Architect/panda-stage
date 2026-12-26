import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow, IpcMain } from 'electron';
import { expect, it, onTestFinished, vi } from 'vitest';
import { evaluatedLayerWorldMatrix, ProjectSchema, type Project } from '../../src/domain';
import { shotTakeOverrides } from '../../src/domain/services/RehearsalChanges';
import { editorialView } from '../../src/domain/selectors/editorialClock';
import { readWaveMetadata } from '../../src/shared/wave-audio-metadata';
import type { RehearsalPlaybackTail } from '../../src/shared/rehearsal-playback';
import { editorialReviewOccurrences } from '../../src/shared/rehearsal-editorial-observation';
import { mapProjectTime } from '../../src/domain/selectors/projectTime';
import { sequenceSubtitleCaptions } from '../../src/domain/services/EditorialPresentationService';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { createDesktopFrameObservationJobs } from '../../src/main/ipc/desktop-automation-frame-observation';
import { ExportService, type FrameRenderer } from '../../src/main/services/ExportService';
import { MainProjectAssetReader } from '../../src/main/services/ExportPreparationService';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { FileSystemService } from '../../src/main/services/FileSystemService';
import { decodeRgbaPng, encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import type { ExportLoadFormalRequest } from '../../src/shared/export-types';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';
import { buildProject, IDS } from '../unit/domain/testProject';

it('compares a cropped, retimed, repeated two-Shot cut with the frozen editorial soundtrack', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-rehearsal-edit-'));
  const root = path.join(directory, 'story.pandastage');
  const source = buildProject();
  const first = source.shots[0]!, secondId = randomUUID();
  const assetId = randomUUID(), sequenceId = randomUUID(), dissolveId = randomUUID(), videoSequenceId = randomUUID();
  const shortId = randomUUID(), dissolveOutgoing = randomUUID(), tooShort = randomUUID();
  const videoId = randomUUID(), videoShotId = randomUUID(), appearances = [randomUUID(), randomUUID(), randomUUID()];
  const png = encodeRgbaPng({ width: 2, height: 2, data: Buffer.alloc(16, 255) });
  const wave = Buffer.alloc(44 + 48_000 * 2);
  wave.write('RIFF'); wave.writeUInt32LE(wave.length - 8, 4); wave.write('WAVEfmt ', 8);
  wave.writeUInt32LE(16, 16); wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(48_000, 24); wave.writeUInt32LE(96_000, 28);
  wave.writeUInt16LE(2, 32); wave.writeUInt16LE(16, 34); wave.write('data', 36);
  wave.writeUInt32LE(wave.length - 44, 40);
  for (let i = 44; i < wave.length; i += 2) wave.writeInt16LE(6000 * Math.sin((i - 44) * Math.PI * 440 / 48_000), i);
  const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
  const image = { ...source.assets.find(asset => asset.id === IDS.assetBg)!, width: 2, height: 2,
    relativePath: 'assets/item.png', sha256: hash(png) };
  const layer = first.layers.find(item => item.id === IDS.layerAsset)!;
  const native = { ...first, backgroundLayerId: null, layers: [{ ...layer, x: 10 }], dialogues: [], audioClips: [], timelineEvents: [] };
  const reviewMarker = randomUUID();
  const project = ProjectSchema.parse({ ...source, characters: [], voiceProfiles: [], activeEditorialSequenceId: undefined,
    shots: [{ ...native, audioClips: [{ id: randomUUID(), assetId, name: '开场声', role: 'sfx',
      startMs: 1000, endMs: 2000, offsetMs: 0, volume: 1 }],
      timelineEvents: [{ id: reviewMarker, type: 'visibility', layerId: layer.id, startMs: 75, endMs: 75, visible: true }] }, { ...native, id: secondId, name: '听者', timelineMarkers: [], layers: [{ ...layer, x: 20 }] },
      { ...native, id: videoShotId, name: '视频出镜', layers: [{ ...layer, source: { kind: 'video', assetId: videoId } }] }],
    assets: [image, { id: assetId, kind: 'audio', name: '跨切声音', relativePath: 'assets/cut.wav',
      mimeType: 'audio/wav', durationMs: 1000, sha256: hash(wave) }, {
      id: videoId, kind: 'video', name: '测试视频', relativePath: 'assets/video.mp4',
      mimeType: 'video/mp4', width: 2, height: 2, sha256: 'a'.repeat(64),
      videoTiming: { codec: 'h264', timeBase: { numerator: 1, denominator: 24 }, startTick: 0, endTick: 24,
        presentationTicks: Array.from({ length: 24 }, (_, i) => i), hasAudio: false },
    }],
    editorialSequences: [{ id: sequenceId, name: '试演顺序', occurrences: [
      { id: appearances[0], shotId: first.id, sourceInMs: 500, sourceOutMs: 625 },
      { id: appearances[1], shotId: secondId, sourceInMs: 200, sourceOutMs: 450, rate: 2 },
      { id: appearances[2], shotId: first.id, sourceInMs: 75, sourceOutMs: 200 },
    ], audioMix: { clips: [{ id: randomUUID(), assetId, name: '跨切声音', bus: 'effects',
      startMs: 110, endMs: 322, offsetMs: 0, gain: 1 }] } },
      { id: dissolveId, name: '溶接', occurrences: [
        { id: dissolveOutgoing, shotId: first.id, sourceInMs: 500, sourceOutMs: 625 },
        { id: randomUUID(), shotId: secondId, sourceInMs: 200, sourceOutMs: 325,
          transitionIn: { kind: 'dissolve', durationMs: 100 } },
      ] },
      { id: shortId, name: '无整帧出镜', occurrences: [
        { id: randomUUID(), shotId: secondId, sourceInMs: 200, sourceOutMs: 225 },
        { id: tooShort, shotId: first.id, sourceInMs: 100, sourceOutMs: 105 },
        { id: randomUUID(), shotId: secondId, sourceInMs: 200, sourceOutMs: 325 },
      ] },
      { id: videoSequenceId, name: '视频待验', occurrences: [
        { id: randomUUID(), shotId: first.id, sourceInMs: 500, sourceOutMs: 625 },
        { id: randomUUID(), shotId: videoShotId, sourceInMs: 200, sourceOutMs: 550 },
      ] },
    ],
  });
  expect(editorialReviewOccurrences(editorialView(project, dissolveId), first.id)).toMatchObject([
    { id: dissolveOutgoing, first: 0, last: 0 },
  ]);
  expect(editorialReviewOccurrences(editorialView(project, shortId), first.id)).toEqual([]);
  await mkdir(path.join(root, 'assets'), { recursive: true });
  await writeFile(path.join(root, image.relativePath), png);
  const audioFile = path.join(root, 'assets/cut.wav');
  await writeFile(audioFile, wave);

  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const senderFrame = { routingId: 4 };
  const sender = { id: 12, mainFrame: senderFrame, isLoadingMainFrame: () => false, send: (_channel: string, raw: unknown) => {
    const request = DesktopAutomationRendererRequestSchema.parse(raw);
    const result = executeDesktopAutomation(request, () => false);
    if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
      hasProject: true, dirty: false, paused: false, busy: false,
      navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true,
    };
    ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
  } };
  let frozen: ExportLoadFormalRequest;
  const dissolved: number[] = [];
  const projectTimes: number[] = [];
  const sequenceCaptures: number[] = [];
  let rendererEpoch = 'original-renderer';
  let changeEpochOnNextCapture = false;
  const renderer: FrameRenderer = {
    loadProbe: async () => { throw new Error('Expected a formal capture'); },
    loadFormal: async request => { frozen = request; return { jobId: request.jobId, acknowledged: true }; },
    renderFrame: async request => {
      const mapped = mapProjectTime(frozen.project, request.timeMs);
      if (frozen.project.activeEditorialSequenceId === sequenceId) {
        sequenceCaptures.push(request.timeMs);
        if (changeEpochOnNextCapture) {
          changeEpochOnNextCapture = false;
          rendererEpoch = 'changed-during-capture';
        }
      }
      if (!frozen.project.activeEditorialSequenceId) projectTimes.push(request.timeMs);
      else expect([sequenceId, dissolveId]).toContain(frozen.project.activeEditorialSequenceId);
      expect([request.shotId, request.shotLocalTimeMs]).toEqual([mapped.shot?.id, mapped.shotLocalTimeMs]);
      const evaluated = evaluateExportShotAtTime(frozen.project, mapped.shot!, mapped.shotLocalTimeMs);
      const blend = Math.round((mapped.transition?.progress ?? 1) * 100);
      if (frozen.project.activeEditorialSequenceId === dissolveId) dissolved.push(blend);
      const data = new Uint8Array([evaluated.layers[0]!.x, mapped.shotLocalTimeMs % 255, blend, 255,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
      return { ...request, width: 2, height: 2, pngBytes: Uint8Array.from(encodeRgbaPng({ width: 2, height: 2, data })) };
    },
    cancelJob: () => true,
  };
  const ff = new FFmpegAdapter({
    ffmpegPath: process.env.PANDA_STAGE_FFMPEG_PATH ?? (process.platform === 'win32'
      ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe') : 'ffmpeg'),
    ffprobePath: process.env.PANDA_STAGE_FFPROBE_PATH ?? (process.platform === 'win32'
      ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe') : 'ffprobe'),
  });
  const service = new ExportService(renderer, new FileSystemService(directory), ff);
  // Round-trip through JSON so activeEditorialSequenceId is omitted (not an
  // undefined own key), matching real project.json files loaded from disk.
  const jsonProject = JSON.parse(JSON.stringify(project));
  delete jsonProject.activeEditorialSequenceId;
  editorProjectStore.open(root, ProjectSchema.parse(jsonProject));
  const before = editorProjectStore.getSnapshot()!;
  const observation = createDesktopFrameObservationJobs(service, candidateRoot => {
    const current = editorProjectStore.getSnapshot();
    return current && candidateRoot === root ? { ...current, openInstanceId: editorProjectStore.getProjectInstanceId() } : null;
  }, directory, undefined, undefined, undefined, undefined, () => rendererEpoch);
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, cliFile: 'panda-live.cjs',
    userData: directory, appVersion: 'test', frameObservation: observation,
    getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
  try {
    const sessionFile = (await readdir(directory)).find(name => name.startsWith('desktop-automation-'))!;
    const run = await desktopAutomationSocket(path.join(directory, sessionFile));
    const { session, revision } = (await run('query', { target: { kind: 'project' } })).data;
    const start = { kind: 'start', goal: '跨切对照', expectedRevision: revision,
      variants: [{ label: '后镜闪躲', operations: [{ name: 'layer.keyframe', shotId: secondId, layerId: layer.id,
        edit: { kind: 'upsert', timeMs: 0, values: { 'transform.offsetX': 40 } } }] }] };
    const incomplete = (await run('rehearsal', { session, action: { ...start, shotIds: [secondId] } })).data;
    const full = (await run('rehearsal', { session, action: { ...start, shotIds: [first.id, secondId] } })).data;
    const request = { kind: 'observe', setId: full.setId, shotId: secondId, jobId: randomUUID(), expectedRevision: revision,
      candidateIds: [full.setId, full.candidates[0].id], continuous: { editorialSequenceId: sequenceId, startFrame: 2, endFrame: 7 },
      output: { width: 2, height: 2 } };
    await expect(run('rehearsal', { session, action: { ...request, jobId: randomUUID(), shotId: first.id,
      setId: incomplete.setId, candidateIds: [incomplete.candidates[0].id] } })).rejects.toThrow(/not in this rehearsal/);
    expect((await run('rehearsal', { session, action: request })).ok).toBe(true);
    await observation.whenSettled(request.jobId);
    const result = (await run('job.status', { jobId: request.jobId })).data;
    expect(result).toMatchObject({ status: 'completed', editorialSequenceId: sequenceId, frameIndexes: [2, 3, 4, 5, 6, 7],
      playbackAvailable: true, progress: { firstReadableFrameMs: expect.any(Number), firstPlayableMs: expect.any(Number) } });
    const [original, edited] = result.candidates;
    for (const row of [original, edited]) {
      expect(row.frames.map((frame: { shotTimeMs: number; editorial: { occurrenceId: string; timeMs: number } }) =>
        [frame.editorial.timeMs, frame.shotTimeMs, frame.editorial.occurrenceId])).toEqual([
        [83, 583, appearances[0]], [125, 200, appearances[1]], [166, 282, appearances[1]],
        [208, 366, appearances[1]], [250, 75, appearances[2]], [291, 116, appearances[2]],
      ]);
      expect((await ff.probeAudioFile(row.audioPath)).durationSeconds).toBeCloseTo(0.25, 2);
    }
    const picture = async (files: { path: string }[]) => Promise.all(files.map(async frame => decodeRgbaPng(await readFile(frame.path)).data[0]));
    expect(await picture(original.frames)).toEqual([10, 20, 20, 20, 10, 10]);
    expect(await picture(edited.frames)).toEqual([10, 60, 60, 60, 10, 10]);
    // Same public request, new receipt: both picture lanes and the independently
    // verified exact-window PCM can borrow the existing artifacts.
    sequenceCaptures.length = 0;
    const repeat = { ...request, jobId: randomUUID() };
    expect((await run('rehearsal', { session, action: repeat })).ok).toBe(true);
    await observation.whenSettled(repeat.jobId);
    const repeated = (await run('job.status', { jobId: repeat.jobId })).data;
    expect(repeated.status).toBe('completed');
    expect(sequenceCaptures).toEqual([]);
    expect(repeated.progress.soundtrackStages).toEqual(expect.arrayContaining(
      repeated.candidates.map((lane: { id: string }) => expect.objectContaining({ candidateId: lane.id, stage: 'full', outcome: 'reused' }))));
    for (const [index, lane] of repeated.candidates.entries()) {
      expect(await picture(lane.frames)).toEqual(await picture(result.candidates[index].frames));
      expect(lane.audioPath).toBe(result.candidates[index].audioPath);
      expect(await readFile(lane.audioPath)).toEqual(await readFile(result.candidates[index].audioPath));
    }
    const shifted = { ...request, jobId: randomUUID(),
      continuous: { ...request.continuous, startFrame: 1, endFrame: 6 } };
    await run('rehearsal', { session, action: shifted });
    await observation.whenSettled(shifted.jobId);
    const shiftedResult = (await run('job.status', { jobId: shifted.jobId })).data;
    expect(shiftedResult.status).toBe('completed');
    for (const [index, lane] of shiftedResult.candidates.entries()) {
      expect(lane.audioPath).not.toBe(result.candidates[index].audioPath);
    }
    // Candidate now borrows the unchanged F1 (41 ms) of shot1 (which carries
    // an audio clip and visibility event) directly from Original via editorialShotPoseProof.
    expect(sequenceCaptures).toEqual([41]);
    expect(await picture(shiftedResult.candidates[1].frames)).toEqual([10, 10, 60, 60, 60, 10]);
    rendererEpoch = 'new-renderer';
    sequenceCaptures.length = 0;
    const afterEpoch = { ...request, jobId: randomUUID() };
    await run('rehearsal', { session, action: afterEpoch });
    await observation.whenSettled(afterEpoch.jobId);
    expect((await run('job.status', { jobId: afterEpoch.jobId })).data.status).toBe('completed');
    // All 6 frames are freshly rendered for Original in the new epoch; Candidate
    // borrows the 3 unchanged shot1 frames (83, 250, 291) from Original in the
    // same new epoch instead of re-rendering them (zero reuse from the old epoch).
    expect(sequenceCaptures).toHaveLength(9);
    changeEpochOnNextCapture = true;
    const interrupted = { ...shifted, jobId: randomUUID() };
    await run('rehearsal', { session, action: interrupted });
    await observation.whenSettled(interrupted.jobId);
    const interruptedResult = (await run('job.status', { jobId: interrupted.jobId })).data;
    expect(changeEpochOnNextCapture).toBe(false);
    expect(interruptedResult.playbackAvailable).toBe(false);
    const freshFrame = await run('rehearsal.frame.read', { session, expectedRevision: revision, jobId: interrupted.jobId,
      shotId: secondId, candidateId: interruptedResult.candidates[0].id, frameIndex: 1 });
    expect(freshFrame.ok).toBe(true);
    expect(interruptedResult.candidates[0].frames.slice(1).map((frame: { path: string | null }) => frame.path))
      .toEqual([null, null, null, null, null]);


    const retained = (await run('rehearsal.frame.read', { session, expectedRevision: revision, jobId: request.jobId,
      shotId: secondId, candidateId: edited.id, frameIndex: 6 })).data;
    expect(retained.editorial).toEqual({ timeMs: 250, shotId: first.id, occurrenceId: appearances[2] });

    const renderedWave = await readFile(original.audioPath);
    expect(renderedWave).toEqual(await readFile(edited.audioPath));
    let payload = 12;
    while (payload + 8 < renderedWave.length && renderedWave.toString('ascii', payload, payload + 4) !== 'data') {
      const bytes = renderedWave.readUInt32LE(payload + 4);
      payload += 8 + bytes + bytes % 2;
    }
    expect(renderedWave.toString('ascii', payload, payload + 4)).toBe('data');
    const channels = renderedWave.readUInt16LE(22), sampleRate = renderedWave.readUInt32LE(24);
    const peak = (from: number, to: number) => {
      let result = 0;
      for (let i = Math.ceil(sampleRate * from / 1000); i < Math.floor(sampleRate * to / 1000); i++) {
        result = Math.max(result, Math.abs(renderedWave.readInt16LE(payload + 8 + i * channels * 2)));
      }
      return result;
    };
    // The clip begins 27 ms inside the segment; the first cut is at 42 ms.
    expect(peak(0, 15)).toBe(0);
    expect(peak(29, 39)).toBeGreaterThan(1000);
    expect(peak(48, 64)).toBeGreaterThan(1000);

    const gui = ipc.handle.mock.calls.find(([channel]) => channel === IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL)![1];
    const guiRequest = { ...request, jobId: randomUUID(), setId: incomplete.setId,
      candidateIds: [incomplete.setId, incomplete.candidates[0].id] };
    expect(await gui({ sender, senderFrame }, { name: 'rehearsal', session, action: guiRequest }))
      .toEqual({ ok: true, data: { admitted: true } });
    await observation.whenSettled(guiRequest.jobId);
    const fromWorkbench = (await run('job.status', { jobId: guiRequest.jobId })).data;
    expect(fromWorkbench).toMatchObject({ status: 'completed', editorialSequenceId: sequenceId, playbackAvailable: true });
    expect(await picture(fromWorkbench.candidates[1].frames)).toEqual(await picture(edited.frames));

    expect(observation.controls(request.jobId, root, session, revision, 'open')).toMatchObject({ ok: true });
    const editorialReview = { occurrenceId: appearances[2], frame: 6, category: 'composition',
      expectation: '第二次出镜对象仍在画内', note: '疑似挡住：人工记录', layerId: layer.id,
      source: { kind: 'timeline-event', id: reviewMarker } };
    const review = { ...request, shotId: first.id, jobId: randomUUID(),
      continuous: { editorialSequenceId: sequenceId, startFrame: 5, endFrame: 7, editorialReview } };
    const wrongAppearance = { ...review, jobId: randomUUID(),
      continuous: { ...review.continuous, editorialReview: { ...editorialReview, occurrenceId: appearances[0] } } };
    await expect(run('rehearsal', { session, action: wrongAppearance })).rejects.toThrow(/不是该镜头的指定出镜/);
    expect(await gui({ sender, senderFrame }, { name: 'rehearsal', session, action: review })).toEqual({ ok: true, data: { admitted: true } });
    await observation.whenSettled(review.jobId);
    const clue = (await run('job.status', { jobId: review.jobId })).data;
    expect(clue).toMatchObject({ editorialReview, frameIndexes: [5, 6, 7], status: 'completed', playbackAvailable: true });
    for (const lane of clue.candidates) {
      expect(lane.editorialEvidence).toEqual({ authored: 'matched', picture: 'retained', sound: 'retained-not-listened',
        position: { occurrenceId: appearances[2], shotId: first.id, frame: 6, timeMs: 250, sourceTimeMs: 75 } });
      expect(lane.frames[0].editorial.occurrenceId).toBe(appearances[1]);
      expect(lane.frames[1].editorial.occurrenceId).toBe(appearances[2]);
      expect((await ff.probeAudioFile(lane.audioPath)).durationSeconds).toBeCloseTo(0.125, 2);
    }
    expect(await readFile(clue.playbackPath, 'utf8')).toContain('let index=1, playing=false');
    // A caller may request exact cross-cut continuity while no native hand
    // exists in this fixture. Return unresolved even with real retained audio.
    const seam = { ...review, jobId: randomUUID(), continuous: {...review.continuous,
      editorialReview: {...editorialReview,continuity:{
        left:{occurrenceId:appearances[1],shotId:secondId,takeId:null,actorLayerId:layer.id,boneId:randomUUID()},
        right:{occurrenceId:appearances[2],shotId:first.id,takeId:null,actorLayerId:layer.id,boneId:randomUUID()},
      }}}};
    await run('rehearsal',{session,action:seam});
    await observation.whenSettled(seam.jobId);
    const seamResult=(await run('job.status',{jobId:seam.jobId})).data;
    for (const lane of seamResult.candidates) {
      expect(lane.editorialEvidence).toMatchObject({picture:'retained',sound:'retained-not-listened',
        continuity:{status:'unavailable',evidence:'authored-stage-world-seam',leftFrame:5,rightFrame:6}});
      expect(lane.editorialEvidence.continuity).not.toHaveProperty('jointDistancePx');
      expect((await ff.probeAudioFile(lane.audioPath)).durationSeconds).toBeCloseTo(.125,2);
    }

    const seamSummary = (await run('rehearsal.frame.summary', { session, expectedRevision: revision,
      shotId: first.id, jobId: seam.jobId, budget: { level: 'custom', maxImages: 8 } })).data;
    expect(seamSummary.auditEvidence.editorialSeams).toEqual(seamResult.candidates.map((lane: {
      id: string; version: number; editorialEvidence: { continuity: unknown };
    }) => expect.objectContaining({ candidateId: lane.id, candidateVersion: lane.version,
      continuity: lane.editorialEvidence.continuity, endpoints: [
        expect.objectContaining({ frame: 5, retained: true, editorial: expect.objectContaining({ occurrenceId: appearances[1], shotId: secondId }) }),
        expect.objectContaining({ frame: 6, retained: true, editorial: expect.objectContaining({ occurrenceId: appearances[2], shotId: first.id }) }),
      ] })));
    expect(seamSummary.groups).toEqual(expect.arrayContaining([5, 6].map(frameIndex =>
      expect.objectContaining({ frameIndex, reason: 'audit-evidence', completeGroup: true }))));
    for (const { candidateId, endpoints } of seamSummary.auditEvidence.editorialSeams) {
      for (const endpoint of endpoints) {
        const read = (await run('rehearsal.frame.read', { session, expectedRevision: revision, shotId: first.id,
          jobId: seam.jobId, candidateId, frameIndex: endpoint.frame })).data;
        expect(read).toMatchObject({ editorial: endpoint.editorial, shotTimeMs: endpoint.sourceTimeMs, mimeType: 'image/png' });
      }
    }
    // A request-scoped technique for a non-actor/non-motion event cannot
    // qualify; another occurrence is explicitly not this intended target.
    const unknownIntent = { ...review, jobId: randomUUID(), continuous: {
      ...review.continuous, editorialReview: { ...editorialReview, technique: { kind: 'intentional-airborne' } },
    } };
    await run('rehearsal', { session, action: unknownIntent });
    await observation.whenSettled(unknownIntent.jobId);
    const intentResult = (await run('job.status', { jobId: unknownIntent.jobId })).data;
    for (const lane of intentResult.candidates) {
      expect(lane.editorialEvidence.techniqueSamples.map((sample: { frame: number; status: string }) => [sample.frame, sample.status]))
        .toEqual([[5, 'outside-occurrence'], [6, 'unavailable'], [7, 'unavailable']]);
    }
    await unlink(intentResult.candidates[1].frames[1].path);
    const missingIntent = (await run('job.status', { jobId: unknownIntent.jobId })).data;
    expect(missingIntent.candidates[1].editorialEvidence.techniqueSamples[1]).toEqual({ frame: 6, status: 'frame-missing' });

    await unlink(clue.candidates[1].frames[1].path);
    const partial = (await run('job.status', { jobId: review.jobId })).data;
    expect(partial.playbackAvailable).toBe(false);
    expect(partial.candidates[1]).toMatchObject({ editorialEvidence: { authored: 'matched', picture: 'incomplete', sound: 'unavailable' },
      missing: [{ startFrame: 6, endFrame: 6 }] });
    expect(partial.candidates[1]).not.toHaveProperty('audioPath');
    const recovered = { ...review, jobId: randomUUID() };
    await run('rehearsal', { session, action: recovered });
    await observation.whenSettled(recovered.jobId);
    const fresh = (await run('job.status', { jobId: recovered.jobId })).data;
    expect(fresh.candidates[1]).toMatchObject({ editorialEvidence: { picture: 'retained', sound: 'retained-not-listened' } });
    expect(fresh.playbackAvailable).toBe(true);

    const dissolve = { ...request, jobId: randomUUID(), continuous: { editorialSequenceId: dissolveId,
      startFrame: 1, endFrame: 3 } };
    expect((await run('rehearsal', { session, action: dissolve })).ok).toBe(true);
    await observation.whenSettled(dissolve.jobId);
    const faded = (await run('job.status', { jobId: dissolve.jobId })).data;
    expect(faded.status).toBe('completed');
    expect(dissolved).toEqual([16, 58, 100, 16, 58, 100]);
    for (const row of faded.candidates) {
      const pixels = await Promise.all(row.frames.map(async (frame: { path: string }) =>
        decodeRgbaPng(await readFile(frame.path)).data[2]));
      expect(pixels).toEqual([16, 58, 100]);
    }

    // This video is intentionally not provisioned. Before any renderer or media
    // playback can claim it, reject the unsupported per-appearance supply.
    const video = { ...request, shotId: first.id, jobId: randomUUID(), continuous: {
      editorialSequenceId: videoSequenceId, startFrame: 2, endFrame: 7 } };
    expect((await run('rehearsal', { session, action: video })).ok).toBe(true);
    await observation.whenSettled(video.jobId);
    const blocked = (await run('job.status', { jobId: video.jobId })).data;
    expect(blocked).toMatchObject({ status: 'failed', playbackAvailable: false,
      editorialSupport: {
        blockedRanges: [expect.objectContaining({ startFrame: 3, endFrame: 7, reason: 'embedded-video', shotId: videoShotId })],
        usableRanges: [{ startFrame: 2, endFrame: 2, containsTargetShot: true }],
      },
      candidates: expect.arrayContaining([expect.objectContaining({ completedFrames: 0, error: expect.stringContaining('嵌入视频') })]) });
    expect(blocked.candidates[0].error).toContain('F3–F7');
    expect(blocked.candidates[0].error).not.toContain('F2');
    expect(editorProjectStore.getSnapshot()).toBe(before);

    // Five seconds across the native cut, with the selected key pose first.
    const adjacent = { ...guiRequest, jobId: randomUUID(), candidateIds: [incomplete.candidates[0].id],
      continuous: { projectTimeline: true, startFrame: 24, endFrame: 143, priorityFrames: [73], previewInitialPlayback: true } };
    expect((await run('rehearsal', { session, action: adjacent })).ok).toBe(true);
    await observation.whenSettled(adjacent.jobId);
    const across = (await run('job.status', { jobId: adjacent.jobId })).data;
    expect(across, across.candidates[0].error).toMatchObject({ status: 'completed', playbackAvailable: true, projectTimeline: true,
      priorityFramesReady: true, candidates: [{ completedFrames: 120 }] });
    // The still opening can reuse pixels. The receipt still needs every frame.
    expect(across.candidates[0].frames).toHaveLength(120);
    expect(projectTimes[0]).toBe(3041);
    const lane = across.candidates[0];
    expect(lane.frames[47].editorial).toMatchObject({ shotId: first.id, timeMs: 2958 });
    expect(lane.frames[48].editorial).toMatchObject({ shotId: secondId, timeMs: 3000 });
    expect(await picture(lane.frames.slice(47, 49))).toEqual([10, 60]);
    expect((await ff.probeAudioFile(lane.audioPath)).durationSeconds).toBeCloseTo(5, 2);
    const prefix = await readFile(across.prefixPlaybackPath, 'utf8');
    const src = /"audioSrc":"([^"]+\.wav)"/u.exec(prefix)![1]!;
    const startAudio = path.resolve(path.dirname(across.prefixPlaybackPath), decodeURIComponent(src));
    expect((await ff.probeAudioFile(startAudio)).durationSeconds).toBeCloseTo(0.5, 2);
    expect(editorProjectStore.getSnapshot()).toBe(before);

    // The eye audit only binds the selected occurrence; the source layer is
    // unavailable in this tiny one-layer fixture, but actual composed ROI pairs
    // still establish pixel differences without claiming occlusion.
    const eyeAudit = { ...request, jobId: randomUUID(), continuous: {
      editorialSequenceId: sequenceId, editorialOccurrenceId: appearances[1], startFrame: 2, endFrame: 5,
      audit: { eyeOcclusion: { occluderLayerId: layer.id, subjectLayerId: IDS.layerChar,
        eyeRegion: { x: 0, y: 0, width: 10, height: 10 } },
        pictureComparison: { referenceId: full.setId, candidateId: full.candidates[0].id,
          region: { x: 0, y: 0, width: 1, height: 1 } } },
    } };
    expect((await run('rehearsal', { session, action: eyeAudit })).ok).toBe(true);
    await observation.whenSettled(eyeAudit.jobId);
    const audited = (await run('job.status', { jobId: eyeAudit.jobId })).data;
    expect(audited.candidates[1].audit.performanceReview.eye).toMatchObject({
      outputScope: { sequenceId, occurrenceId: appearances[1], candidateId: full.candidates[0].id, exclusiveFrames: [3, 4, 5] },
      status: 'unverified', evidence: 'geometric-suspicion',
    });
    expect(audited.candidates[1].audit.pictureEvidence).toMatchObject({
      compared: [{ startFrame: 3, endFrame: 5 }], unexamined: [{ startFrame: 2, endFrame: 2 }],
      changes: [3, 4, 5].map(frame => expect.objectContaining({ frame, changedPixels: 1 })),
    });
    // A new job must not audition a same-name replacement. Frozen results
    // already materialized by the previous job remain valid and separate.
    const replaced = Buffer.from(wave);
    replaced[44] = replaced[44]! ^ 1;
    await writeFile(audioFile, replaced);
    const missingSound = { ...review, jobId: randomUUID() };
    expect((await run('rehearsal', { session, action: missingSound })).ok).toBe(true);
    await observation.whenSettled(missingSound.jobId);
    const unavailable = (await run('job.status', { jobId: missingSound.jobId })).data;
    expect(unavailable).toMatchObject({ status: 'completed', playbackAvailable: true });
    for (const row of unavailable.candidates) {
      expect(row).not.toHaveProperty('audioPath');
      expect(row.audioError).toContain('208–333 ms 不可试听');
      expect(row.audioError).toContain('第 3 次出镜');
      expect(row.editorialEvidence).toMatchObject({ picture: 'retained', sound: 'unavailable' });
    }
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    const copy = path.join(directory, 'other-copy.pandastage');
    await mkdir(copy);
    const scope = { session, expectedRevision: revision, jobId: missingSound.jobId,
      shotId: first.id, candidateId: clue.candidates[1].id, frameIndex: 6 };
    expect((await run('rehearsal.frame.read', scope)).data.editorial.occurrenceId).toBe(appearances[2]);
    editorProjectStore.open(copy, project);
    await expect(run('rehearsal.frame.read', scope)).rejects.toThrow();
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  } finally {
    observation.cancelActiveCapture();
    close();
    editorProjectStore.clear();
    await rm(directory, { recursive: true, force: true });
  }
}, 20_000);

it('rehearses a 24 fps editorial sequence for 3s and 5s (up to 120 frames) across cuts with independent repeated occurrences', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-rehearsal-edit-120-'));
  const root = path.join(directory, 'story.pandastage');
  const source = buildProject();
  const first = source.shots[0]!, secondId = randomUUID();
  const assetId = randomUUID(), sequenceId = randomUUID(), firstTakeId = randomUUID(), altTakeId = randomUUID();
  const appearances = [randomUUID(), randomUUID(), randomUUID()];
  const png = encodeRgbaPng({ width: 2, height: 2, data: Buffer.alloc(16, 255) });
  const wave = Buffer.alloc(44 + 48_000 * 2);
  wave.write('RIFF'); wave.writeUInt32LE(wave.length - 8, 4); wave.write('WAVEfmt ', 8);
  wave.writeUInt32LE(16, 16); wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(48_000, 24); wave.writeUInt32LE(96_000, 28);
  wave.writeUInt16LE(2, 32); wave.writeUInt16LE(16, 34); wave.write('data', 36);
  wave.writeUInt32LE(wave.length - 44, 40);
  for (let i = 44; i < wave.length; i += 2) wave.writeInt16LE(6000 * Math.sin((i - 44) * Math.PI * 440 / 48_000), i);
  const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
  const image = { ...source.assets.find(asset => asset.id === IDS.assetBg)!, width: 2, height: 2,
    relativePath: 'assets/item.png', sha256: hash(png) };
  const layer = first.layers.find(item => item.id === IDS.layerAsset)!;
  const motionTrack = (offsetX: number) => ({
    tracks: [{ target: { kind: 'layer' as const, layerId: layer.id }, property: 'transform.offsetX' as const,
      keys: [{ timeMs: 0, value: offsetX, interpolationToNext: 'linear' as const }] }],
  });
  const baseFirst = { ...first, durationMs: 3000, backgroundLayerId: null,
    layers: [{ ...layer, x: 10, shotMotion: motionTrack(0) }],
    dialogues: [], audioClips: [], timelineEvents: [], timelineMarkers: [] };
  const altFirst = { ...baseFirst, layers: [{ ...layer, x: 10, shotMotion: motionTrack(5) }] };
  const baseSecond = { ...first, id: secondId, name: '过渡镜', durationMs: 3000, backgroundLayerId: null,
    layers: [{ ...layer, x: 20 }], dialogues: [], audioClips: [], timelineEvents: [], timelineMarkers: [] };
  // Sequence: occ0=first[0..2000] (pinned altTakeId, x=15), occ1=second[0..2000, rate=2] (1000ms, x=20), occ2=first[500..2500] (active shot, x=10 -> candidate moves to x=50).
  // Total = 5000ms = 120 frames at 24fps.
  const project = ProjectSchema.parse({ ...source, characters: [], voiceProfiles: [], activeEditorialSequenceId: sequenceId,
    shots: [baseFirst, baseSecond],
    assets: [image, { id: assetId, kind: 'audio', name: '跨切声', relativePath: 'assets/cut.wav',
      mimeType: 'audio/wav', durationMs: 1000, sha256: hash(wave) }],
    shotTakes: [{ shotId: first.id, activeId: firstTakeId, takes: [
      { id: firstTakeId, name: '主演法', overrides: [] },
      { id: altTakeId, name: '锁定旧演法', overrides: shotTakeOverrides(baseFirst, altFirst) },
    ] }],
    editorialSequences: [{ id: sequenceId, name: '长序列', occurrences: [
      { id: appearances[0], shotId: first.id, takeId: altTakeId, sourceInMs: 0, sourceOutMs: 2000 },
      { id: appearances[1], shotId: secondId, sourceInMs: 0, sourceOutMs: 2000, rate: 2 },
      { id: appearances[2], shotId: first.id, sourceInMs: 500, sourceOutMs: 2500 },
    ], audioMix: { clips: [{ id: randomUUID(), assetId, name: '跨切声', bus: 'effects',
      startMs: 1800, endMs: 2800, offsetMs: 0, gain: 1 },
      { id: randomUUID(), assetId, name: '目标拍声音', bus: 'effects', startMs: 3200, endMs: 4200, offsetMs: 0, gain: 1 }] } }],
  });
  await mkdir(path.join(root, 'assets'), { recursive: true });
  await writeFile(path.join(root, image.relativePath), png);
  await writeFile(path.join(root, 'assets/cut.wav'), wave);

  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const senderFrame = { routingId: 4 };
  const sender = { id: 12, mainFrame: senderFrame, isLoadingMainFrame: () => false, send: (_channel: string, raw: unknown) => {
    const request = DesktopAutomationRendererRequestSchema.parse(raw);
    const result = executeDesktopAutomation(request, () => false);
    if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
      hasProject: true, dirty: false, paused: false, busy: false,
      navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true,
    };
    ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
  } };
  let frozen: ExportLoadFormalRequest;
  const renderedOrder: number[] = [];
  let holdRemainder = false;
  let releaseRemainder!: () => void;
  let remainderReached!: () => void;
  const reachedRemainder = new Promise<void>(resolve => { remainderReached = resolve; });
  const remainderGate = new Promise<void>(resolve => { releaseRemainder = resolve; });
  let holdNeighbor = false;
  let releaseNeighbor!: () => void;
  let neighborReached!: () => void;
  const reachedNeighbor = new Promise<void>(resolve => { neighborReached = resolve; });
  const neighborGate = new Promise<void>(resolve => { releaseNeighbor = resolve; });
  const renderer: FrameRenderer = {
    loadProbe: async () => { throw new Error('Expected formal capture'); },
    loadFormal: async request => { frozen = request; return { jobId: request.jobId, acknowledged: true }; },
    renderFrame: async request => {
      renderedOrder.push(request.timeMs);
      if (holdNeighbor && request.timeMs === 3666) {
        neighborReached();
        await neighborGate;
      }
      if (holdRemainder && request.timeMs === 0) {
        remainderReached();
        await remainderGate;
      }
      const mapped = mapProjectTime(frozen.project, request.timeMs);
      const evaluated = evaluateExportShotAtTime(frozen.project, mapped.shot!, mapped.shotLocalTimeMs);
      const data = new Uint8Array([evaluated.layers[0]!.x, Math.floor(mapped.shotLocalTimeMs / 5) % 256, 0, 255, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
      return { ...request, width: 2, height: 2, pngBytes: Uint8Array.from(encodeRgbaPng({ width: 2, height: 2, data })) };
    },
    cancelJob: () => true,
  };
  const ff = new FFmpegAdapter({
    ffmpegPath: process.env.PANDA_STAGE_FFMPEG_PATH ?? (process.platform === 'win32'
      ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe') : 'ffmpeg'),
    ffprobePath: process.env.PANDA_STAGE_FFPROBE_PATH ?? (process.platform === 'win32'
      ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe') : 'ffprobe'),
  });
  const service = new ExportService(renderer, new FileSystemService(directory), ff);
  // Round-trip through JSON so activeEditorialSequenceId is omitted (not an
  // undefined own key), matching real project.json files loaded from disk.
  const jsonProject = JSON.parse(JSON.stringify(project));
  delete jsonProject.activeEditorialSequenceId;
  editorProjectStore.open(root, ProjectSchema.parse(jsonProject));
  const observation = createDesktopFrameObservationJobs(service, candidateRoot => {
    const current = editorProjectStore.getSnapshot();
    return current && candidateRoot === root ? { ...current, openInstanceId: editorProjectStore.getProjectInstanceId() } : null;
  }, directory);
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, cliFile: 'panda-live.cjs',
    userData: directory, appVersion: 'test', frameObservation: observation,
    getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
  try {
    const sessionFile = (await readdir(directory)).find(name => name.startsWith('desktop-automation-'))!;
    const run = await desktopAutomationSocket(path.join(directory, sessionFile));
    const { session, revision } = (await run('query', { target: { kind: 'project' } })).data;
    const set = (await run('rehearsal', { session, action: {
      kind: 'start', goal: '仅改第二次出镜', expectedRevision: revision, shotIds: [first.id],
      variants: [{ label: '二出场右移', operations: [{ name: 'layer.keyframe', shotId: first.id, layerId: layer.id,
        edit: { kind: 'upsert', timeMs: 0, values: { 'transform.offsetX': 40 } } }] }],
    } })).data;
    const base = { kind: 'observe', setId: set.setId, shotId: first.id, expectedRevision: revision,
      candidateIds: [set.setId, set.candidates[0].id], output: { width: 2, height: 2 } };
    await expect(run('rehearsal', { session, action: { ...base, jobId: randomUUID(),
      continuous: { editorialSequenceId: sequenceId, projectTimeline: true, startFrame: 0, endFrame: 10 } } })).rejects.toThrow();
    await expect(run('rehearsal', { session, action: { ...base, jobId: randomUUID(),
      continuous: { editorialSequenceId: sequenceId, startFrame: 0, endFrame: 120 } } })).rejects.toThrow();

    // 24-frame baseline over the cut (frames 60..83) for exact parity with 3s/5s runs.
    const baseline24 = { ...base, jobId: randomUUID(),
      continuous: { editorialSequenceId: sequenceId, startFrame: 60, endFrame: 83 } };
    expect((await run('rehearsal', { session, action: baseline24 })).ok).toBe(true);
    await observation.whenSettled(baseline24.jobId);
    const base24Result = (await run('job.status', { jobId: baseline24.jobId })).data;
    expect(base24Result.status).toBe('completed');

    // 3s (72 frames) across cuts, centered around cut 2 into the 2nd appearance of first.id.
    renderedOrder.length = 0;
    const threeSec = { ...base, jobId: randomUUID(),
      continuous: { editorialSequenceId: sequenceId, startFrame: 24, endFrame: 95, priorityFrames: [73], previewInitialPlayback: true } };
    expect((await run('rehearsal', { session, action: threeSec })).ok).toBe(true);
    await observation.whenSettled(threeSec.jobId);
    const threeResult = (await run('job.status', { jobId: threeSec.jobId })).data;
    expect(threeResult, threeResult.candidates[0]?.error).toMatchObject({ status: 'completed', playbackAvailable: true,
      priorityFramesReady: true, candidates: [{ completedFrames: 72 }, { completedFrames: 72 }] });
    expect(renderedOrder[0]).toBe(3041);
    const xAt = async (frame: { path: string }) => decodeRgbaPng(await readFile(frame.path)).data[0];
    // Overlapping frames 60..83 in 3s match the 24-frame baseline identically.
    expect(await Promise.all(threeResult.candidates[1].frames.slice(36, 60).map(xAt)))
      .toEqual(await Promise.all(base24Result.candidates[1].frames.map(xAt)));
    expect(threeResult.candidates[1].frames.slice(36, 60).map((f: { editorial: unknown }) => f.editorial))
      .toEqual(base24Result.candidates[1].frames.map((f: { editorial: unknown }) => f.editorial));

    // 5s (120 frames) covering both appearances + cut transitions + rate=2 middle occurrence.
    const fiveSec = { ...base, jobId: randomUUID(),
      continuous: { editorialSequenceId: sequenceId, startFrame: 0, endFrame: 119, priorityFrames: [89, 88, 90], previewInitialPlayback: 'target' } };
    holdRemainder = true;
    holdNeighbor = true;
    expect((await run('rehearsal', { session, action: fiveSec })).ok).toBe(true);
    try {
      await Promise.race([reachedNeighbor, observation.whenSettled(fiveSec.jobId)]);
      // The actual F88 capture is blocked. Both exact F89 targets must already
      // be readable, with no promise that neighbors or sound are ready yet.
      const target = await observation.readPriorityFrame(fiveSec.jobId, root, session, revision, 89);
      expect(target.ok && target.data.rows).toMatchObject(base.candidateIds.map(id => ({ id })));
      const targetStatus = (await run('job.status', { jobId: fiveSec.jobId })).data;
      expect(targetStatus).toMatchObject({ status: 'running', priorityFramesReady: false,
        progress: { targetReadableMs: expect.any(Number) } });
      expect(targetStatus.progress).not.toHaveProperty('firstPlayableMs');
      expect(targetStatus.progress.pictureStages.slice(0, 2)).toMatchObject(base.candidateIds.map(candidateId =>
        ({ candidateId, stage: 'target', requestedFrames: 1, keyFramesChecked: 1, proofMs: expect.any(Number) })));
      expect(targetStatus.progress.pictureStages.some((row: { stage: string }) => row.stage === 'remainder')).toBe(false);
      holdNeighbor = false;
      releaseNeighbor();
      await Promise.race([reachedRemainder, observation.whenSettled(fiveSec.jobId)]);
      const nearby = (await run('job.status', { jobId: fiveSec.jobId })).data;
      expect(nearby).toMatchObject({ status: 'running', playbackAvailable: false,
        prefixPlaybackFrames: Array.from({ length: 12 }, (_, i) => 83 + i),
        progress: { firstAudiblePlayableMs: expect.any(Number) } });
      const page = await readFile(nearby.prefixPlaybackPath, 'utf8');
      const tracks = [...page.matchAll(/"audioSrc":"([^"]+\.wav)"/gu)].map(match =>
        path.resolve(path.dirname(nearby.prefixPlaybackPath), decodeURIComponent(match[1]!)));
      expect(tracks).toHaveLength(2);
      for (const track of tracks) {
        expect((await ff.probeAudioFile(track)).durationSeconds).toBeCloseTo(12 / 24, 2);
        const pcm = await readFile(track);
        const wave = readWaveMetadata(pcm)!;
        expect(wave.sampleRate).toBe(48000);
        expect(wave.dataBytes / wave.blockAlign).toBe(12 * 2000);
        expect(pcm.subarray(-1000).some(byte => byte !== 0)).toBe(true);
      }
      // A local range is not the first 12 frames of the five-second output.
      const watch = observation.playbackTail(fiveSec.jobId, root, session, revision, nearby.prefixPlaybackPath)!;
      expect(watch.isCurrent?.()).toBe(true);
      expect(watch.viewerKey).toBeTruthy();
      const repeat = observation.playbackTail(fiveSec.jobId, root, session, revision, nearby.prefixPlaybackPath)!;
      expect(repeat.viewerKey).toBe(watch.viewerKey);
      expect(repeat.isCurrent?.()).toBe(true);
      expect(observation.playbackTail(threeSec.jobId, root, session, revision, nearby.prefixPlaybackPath)).toBeUndefined();
      const publish = vi.fn(), terminal = watch(publish);
      await unlink(tracks[1]!);
      expect(watch.isCurrent?.()).toBe(false);
      expect(repeat.isCurrent?.()).toBe(false);
      expect(await terminal).toBeNull();
      expect(publish).not.toHaveBeenCalled();
      expect((await run('job.status', { jobId: fiveSec.jobId })).data).not.toHaveProperty('prefixPlaybackPath');
      expect(observation.controls(fiveSec.jobId, root, session, revision, 'open-target-preview').ok).toBe(false);
    } finally {
      holdNeighbor = false;
      releaseNeighbor();
      holdRemainder = false;
      releaseRemainder();
    }
    await observation.whenSettled(fiveSec.jobId);
    const fiveResult = (await run('job.status', { jobId: fiveSec.jobId })).data;
    expect(fiveResult, fiveResult.candidates[0]?.error).toMatchObject({ status: 'completed', playbackAvailable: true,
      priorityFramesReady: true, candidates: [{ completedFrames: 120 }, { completedFrames: 120 }] });
    expect(observation.controls(fiveSec.jobId, root, session, revision, 'invalidate-target-preview').ok).toBe(true);
    expect(observation.controls(fiveSec.jobId, root, session, revision, 'open').ok).toBe(true);
    const fullViewer = observation.playbackTail(fiveSec.jobId, root, session, revision, fiveResult.playbackPath)!;
    expect(fullViewer.viewerKey).toBeTruthy();
    expect(fullViewer.isCurrent?.()).toBe(true);
    expect(fullViewer.isLive?.()).toBe(true);
    const [original, edited] = fiveResult.candidates;
    // First appearance (frames 0..47) pinned to altTakeId stays x=15; middle (48..71) stays x=20; 2nd appearance (72..119) changes to x=50.
    expect(await xAt(original.frames[0])).toBe(15);
    expect(await xAt(original.frames[48])).toBe(20);
    expect(await xAt(original.frames[72])).toBe(10);
    expect(await xAt(edited.frames[0])).toBe(15);
    expect(await xAt(edited.frames[48])).toBe(20);
    expect(await xAt(edited.frames[72])).toBe(50);
    expect(await xAt(edited.frames[119])).toBe(50);
    expect(edited.frames[0].editorial.occurrenceId).toBe(appearances[0]);
    expect(edited.frames[48].editorial.occurrenceId).toBe(appearances[1]);
    expect(edited.frames[72].editorial.occurrenceId).toBe(appearances[2]);
    // Overlapping frames 60..83 in 5s match the 24-frame baseline identically.
    expect(await Promise.all(edited.frames.slice(60, 84).map(xAt)))
      .toEqual(await Promise.all(base24Result.candidates[1].frames.map(xAt)));
    // Both real synthetic tone intervals are mixed into the full five-second context.
    expect((await ff.probeAudioFile(edited.audioPath)).durationSeconds).toBeCloseTo(5, 2);
    // Tail (< 5s): end at frame 119 starting from frame 60 (60 frames = 2.5s, overlaps audio 2500..2800ms).
    const shortTail = { ...base, jobId: randomUUID(),
      continuous: { editorialSequenceId: sequenceId, startFrame: 60, endFrame: 119, previewInitialPlayback: true } };
    expect((await run('rehearsal', { session, action: shortTail })).ok).toBe(true);
    await observation.whenSettled(shortTail.jobId);
    const shortResult = (await run('job.status', { jobId: shortTail.jobId })).data;
    expect(shortResult, shortResult.candidates[0]?.error).toMatchObject({ status: 'completed', playbackAvailable: true,
      progress: { firstAudiblePlayableMs: expect.any(Number) },
      candidates: [{ completedFrames: 60 }, { completedFrames: 60 }] });
    expect((await ff.probeAudioFile(shortResult.candidates[1].audioPath)).durationSeconds).toBeCloseTo(60 / 24, 2);
    // Target and adjacent output frames use the selected second appearance,
    // not the source chronology. Each lane is independently readable.
    for (const [frame, clock] of [[89, 241], [88, 233], [90, 250]] as const) {
      const result = await observation.readPriorityFrame(fiveSec.jobId, root, session, revision, frame);
      expect(result.ok).toBe(true);
      if (!result.ok) throw Error(result.message);
      const rows = result.data.rows as { id: string; pngBase64: string }[];
      expect(result.data.frameIndex).toBe(frame);
      expect(rows.map(row => row.id)).toEqual(base.candidateIds);
      // At second appearance F72 maps to source 500ms; F88/89/90
      // therefore sample 1166/1208/1250ms, each a distinct clock sentinel.
      expect(rows.map(row => [...decodeRgbaPng(Buffer.from(row.pngBase64, 'base64')).data.subarray(0, 2)]))
        .toEqual([[10, clock], [50, clock]]);
    }
    // Simulate one retained lane being lost after capture. Keep the other
    // correctly identified frame, never use a prior frame as the missing lane.
    await unlink(edited.frames[89].path);
    // Main's bounded lifetime scan must find a lost published frame even
    // before requesting the stronger full warm-reopen proof.
    expect(Array.from({ length: 12 }, () => fullViewer.isLive?.()).some(valid => valid === false)).toBe(true);
    expect(fullViewer.isCurrent?.()).toBe(false);
    const partial = await observation.readPriorityFrame(fiveSec.jobId, root, session, revision, 89);
    expect(partial).toMatchObject({ ok: true, data: { frameIndex: 89,
      rows: [{ id: original.id, version: original.version }],
      missingRows: [{ id: edited.id, version: edited.version }] } });

  } finally {
    observation.cancelActiveCapture();
    close();
    editorProjectStore.clear();
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);

it('isolates candidate edits to the chosen occurrence even when the first occurrence has no pinned takeId', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-rehearsal-edit-occ-'));
  const root = path.join(directory, 'story.pandastage');
  const source = buildProject();
  const first = source.shots[0]!, secondId = randomUUID(), sequenceId = randomUUID();
  const appearances = [randomUUID(), randomUUID(), randomUUID()];
  const png = encodeRgbaPng({ width: 2, height: 2, data: Buffer.alloc(16, 255) });
  const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
  const image = { ...source.assets.find(asset => asset.id === IDS.assetBg)!, width: 2, height: 2,
    relativePath: 'assets/item.png', sha256: hash(png) };
  const layer = first.layers.find(item => item.id === IDS.layerAsset)!;
  const motionTrack = (offsetX: number) => ({
    tracks: [{ target: { kind: 'layer' as const, layerId: layer.id }, property: 'transform.offsetX' as const,
      keys: [{ timeMs: 0, value: offsetX, interpolationToNext: 'linear' as const }] }],
  });
  const baseFirst = { ...first, durationMs: 3000, backgroundLayerId: null,
    layers: [{ ...layer, x: 10, shotMotion: motionTrack(0) }],
    dialogues: [], audioClips: [], timelineEvents: [], timelineMarkers: [] };
  const baseSecond = { ...first, id: secondId, name: '间隔镜', durationMs: 3000, backgroundLayerId: null,
    layers: [{ ...layer, x: 20 }], dialogues: [], audioClips: [], timelineEvents: [], timelineMarkers: [] };
  // Neither occurrence of first.id has a pre-pinned takeId.
  const project = ProjectSchema.parse({ ...source, characters: [], voiceProfiles: [], activeEditorialSequenceId: sequenceId,
    shots: [baseFirst, baseSecond], assets: [image],
    editorialSequences: [{ id: sequenceId, name: '未锁定双出场', occurrences: [
      { id: appearances[0], shotId: first.id, sourceInMs: 0, sourceOutMs: 2000 },
      { id: appearances[1], shotId: secondId, sourceInMs: 0, sourceOutMs: 2000, rate: 2 },
      { id: appearances[2], shotId: first.id, sourceInMs: 500, sourceOutMs: 2500 },
    ] }],
  });
  await mkdir(path.join(root, 'assets'), { recursive: true });
  await writeFile(path.join(root, image.relativePath), png);
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const senderFrame = { routingId: 4 };
  const sender = { id: 12, mainFrame: senderFrame, isLoadingMainFrame: () => false, send: (_channel: string, raw: unknown) => {
    const request = DesktopAutomationRendererRequestSchema.parse(raw);
    const result = executeDesktopAutomation(request, () => false);
    if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
      hasProject: true, dirty: false, paused: false, busy: false,
      navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true,
    };
    ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
  } };
  let frozen: ExportLoadFormalRequest;
  const capturedTimes: number[] = [];
  let rendererEpoch: string | undefined = 'stable-renderer';
  const renderer: FrameRenderer = {
    loadProbe: async () => { throw new Error('Expected formal capture'); },
    loadFormal: async request => { frozen = request; return { jobId: request.jobId, acknowledged: true }; },
    renderFrame: async request => {
      capturedTimes.push(request.timeMs);
      const mapped = mapProjectTime(frozen.project, request.timeMs);
      const evaluated = evaluateExportShotAtTime(frozen.project, mapped.shot!, mapped.shotLocalTimeMs);
      const data = new Uint8Array([evaluated.layers[0]!.x, 0, 0, 255, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
      return { ...request, width: 2, height: 2, pngBytes: Uint8Array.from(encodeRgbaPng({ width: 2, height: 2, data })) };
    },
    cancelJob: () => true,
  };
  const ff = new FFmpegAdapter({
    ffmpegPath: process.env.PANDA_STAGE_FFMPEG_PATH ?? (process.platform === 'win32'
      ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe') : 'ffmpeg'),
    ffprobePath: process.env.PANDA_STAGE_FFPROBE_PATH ?? (process.platform === 'win32'
      ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe') : 'ffprobe'),
  });
  const service = new ExportService(renderer, new FileSystemService(directory), ff);
  editorProjectStore.open(root, project);
  const observation = createDesktopFrameObservationJobs(service, candidateRoot => {
    const current = editorProjectStore.getSnapshot();
    return current && candidateRoot === root ? { ...current, openInstanceId: editorProjectStore.getProjectInstanceId() } : null;
  }, directory, undefined, undefined, undefined, undefined, () => rendererEpoch);
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, cliFile: 'panda-live.cjs',
    userData: directory, appVersion: 'test', frameObservation: observation,
    getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
  try {
    const sessionFile = (await readdir(directory)).find(name => name.startsWith('desktop-automation-'))!;
    const run = await desktopAutomationSocket(path.join(directory, sessionFile));
    const { session, revision } = (await run('query', { target: { kind: 'project' } })).data;
    const set = (await run('rehearsal', { session, action: {
      kind: 'start', goal: '未锁定只改第二次出镜', expectedRevision: revision, shotIds: [first.id],
      variants: [{ label: '二出场右移', operations: [{ name: 'layer.keyframe', shotId: first.id, layerId: layer.id,
        edit: { kind: 'upsert', timeMs: 0, values: { 'transform.offsetX': 40 } } }] }],
    } })).data;
    const action = {
      kind: 'observe', setId: set.setId, shotId: first.id, jobId: randomUUID(), expectedRevision: revision,
      candidateIds: [set.setId, set.candidates[0].id], output: { width: 2, height: 2 },
      continuous: { editorialSequenceId: sequenceId, editorialOccurrenceId: appearances[2], startFrame: 0, endFrame: 119 },
    };
    expect((await run('rehearsal', { session, action })).ok).toBe(true);
    await observation.whenSettled(action.jobId);
    const result = (await run('job.status', { jobId: action.jobId })).data;
    expect(result, result.candidates[1]?.error).toMatchObject({ status: 'completed', playbackAvailable: true });
    const xAt = async (frame: { path: string }) => decodeRgbaPng(await readFile(frame.path)).data[0];
    expect([await xAt(result.candidates[0].frames[0]), await xAt(result.candidates[0].frames[72])]).toEqual([10, 10]);
    expect([await xAt(result.candidates[1].frames[0]), await xAt(result.candidates[1].frames[48]), await xAt(result.candidates[1].frames[72])]).toEqual([10, 20, 50]);
    // occurrences[2] overlaps occurrences[0] across source 500..2000 ms (36 frames at 24 fps), so Original reuses those 36 frames.
    expect(capturedTimes).toHaveLength(132);
    expect(result.candidates.map((lane: { pictureFrames: unknown }) => lane.pictureFrames))
      .toEqual([{ reused: 36, freshlyCaptured: 84 }, { reused: 72, freshlyCaptured: 48 }]);
    expect(result.candidates[1].frames.slice(0, 72).map((f: { path: string }) => f.path))
      .toEqual(result.candidates[0].frames.slice(0, 72).map((f: { path: string }) => f.path));
    // A shorter window starts after the original PNG owner has left the cut.
    // The repeated occurrence must retain its own timing even when sharing that PNG.
    const shorter = { ...action, jobId: randomUUID(), continuous: { ...action.continuous,
      startFrame: 48, priorityFrames: [89] } };
    capturedTimes.length = 0;
    await run('rehearsal', { session, action: shorter });
    await observation.whenSettled(shorter.jobId);
    const trimmed = (await run('job.status', { jobId: shorter.jobId })).data;
    expect(trimmed).toMatchObject({ status: 'completed', playbackAvailable: true, priorityFramesReady: true });
    expect(capturedTimes).toEqual([]);
    for (const [index, candidateId] of action.candidateIds.entries()) {
      const lane = trimmed.candidates[index];
      expect(lane).toMatchObject({ id: candidateId, pictureFrames: { reused: 72, freshlyCaptured: 0 } });
      expect(lane.frames).toEqual(result.candidates[index].frames.slice(48));
      expect(lane.frames[24]).toMatchObject({ frameIndex: 72, shotTimeMs: 500,
        editorial: { timeMs: 3000, occurrenceId: appearances[2] } });
    }
    expect(trimmed.candidates[0].frames[24].path).toBe(result.candidates[0].frames[12].path);
    expect(trimmed.candidates[0].frames[24].path).not.toBe(trimmed.candidates[1].frames[24].path);
    expect((await observation.readPriorityFrame(shorter.jobId, root, session, revision, 89)).ok).toBe(true);
    const derived = (await run('rehearsal', { session, action: {
      kind: 'derive', setId: set.setId, candidateId: set.candidates[0].id,
      variant: { label: '第二次出镜只微调中段', operations: [1000, 1500, 2000].map(timeMs => ({
        name: 'layer.keyframe', shotId: first.id, layerId: layer.id, edit: { kind: 'upsert', timeMs,
          values: { 'transform.offsetX': timeMs === 1500 ? 58 : 40 } },
      })) },
    } })).data.candidate;
    const refined = { ...action, jobId: randomUUID(), candidateIds: [set.setId, derived.id],
      continuous: { ...action.continuous, priorityFrames: [89, 88, 90], previewInitialPlayback: 'target' } };
    capturedTimes.length = 0;
    await run('rehearsal', { session, action: refined });
    await observation.whenSettled(refined.jobId);
    const revised = (await run('job.status', { jobId: refined.jobId })).data;
    expect(revised.status, revised.candidates[1]?.error).toBe('completed');
    const work = [...capturedTimes];
    expect(work).toHaveLength(23);
    expect(revised.progress.pictureStages.slice(0, 2)).toMatchObject(refined.candidateIds.map(candidateId =>
      ({ candidateId, stage: 'target', requestedFrames: 1, keyFramesChecked: 1 })));
    for (const candidateId of refined.candidateIds) expect(revised.progress.pictureStages
      .filter((row: { candidateId: string }) => row.candidateId === candidateId)
      .reduce((sum: number, row: { keyFramesChecked: number }) => sum + row.keyFramesChecked, 0)).toBe(120);
    expect(revised.candidates.map((lane: { pictureFrames: unknown }) => lane.pictureFrames))
      .toEqual([{ reused: 120, freshlyCaptured: 0 }, { reused: 97, freshlyCaptured: 23 }]);
    expect(work.every(time => time > 3500 && time < 4500)).toBe(true);
    expect(revised.candidates[0].frames.map((f: { path: string }) => f.path))
      .toEqual(result.candidates[0].frames.map((f: { path: string }) => f.path));
    rendererEpoch = undefined;
    capturedTimes.length = 0;
    const cold = { ...refined, jobId: randomUUID() };
    await run('rehearsal', { session, action: cold });
    await observation.whenSettled(cold.jobId);
    const full = (await run('job.status', { jobId: cold.jobId })).data;
    expect(capturedTimes).toHaveLength(240);
    const allPng = (lane: { frames: { path: string }[] }) => Promise.all(lane.frames.map(f => readFile(f.path)));
    expect(await allPng(revised.candidates[1])).toEqual(await allPng(full.candidates[1]));
    rendererEpoch = 'stable-renderer';
    const lost = revised.candidates[1].frames[96];
    await unlink(lost.path);
    capturedTimes.length = 0;
    const recover = { ...refined, jobId: randomUUID() };
    await run('rehearsal', { session, action: recover });
    await observation.whenSettled(recover.jobId);
    const restored = (await run('job.status', { jobId: recover.jobId })).data;
    expect(restored.status).toBe('completed');
    expect(capturedTimes).toEqual([4000]);
    expect(await allPng(restored.candidates[1])).toEqual(await allPng(full.candidates[1]));

    // Actual donor alias bytes are no authority after the declared source
    // path changes beneath the unchanged revision (same PNG dimensions).
    const invalidBytes = encodeRgbaPng({ width: 2, height: 2, data: Buffer.alloc(16, 127) });
    await writeFile(path.join(root, image.relativePath), invalidBytes);
    const invalid = { ...refined, jobId: randomUUID() };
    await run('rehearsal', { session, action: invalid });
    await observation.whenSettled(invalid.jobId);
    const stale = (await run('job.status', { jobId: invalid.jobId })).data;
    expect(stale.priorityFramesReady).toBe(false);
    expect(stale.progress).not.toHaveProperty('targetReadableMs');
    expect((await observation.readPriorityFrame(invalid.jobId, root, session, revision, 89)).ok).toBe(false);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  } finally {
    observation.cancelActiveCapture();
    close();
    editorProjectStore.clear();
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);

it('isolates edits on a pre-pinned occurrence without affecting unpinned siblings and captures the recommended usable range on video dissolve', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-rehearsal-edit-pinned-'));
  const root = path.join(directory, 'story.pandastage');
  const source = buildProject();
  const first = source.shots[0]!, secondId = randomUUID(), videoShotId = randomUUID(), videoId = randomUUID();
  const repeatedId = randomUUID(), repeatedSequenceId = randomUUID();
  const sequenceId = randomUUID(), dissolveSeqId = randomUUID(), activeTakeId = randomUUID(), altTakeId = randomUUID();
  const appearances = [randomUUID(), randomUUID(), randomUUID()];
  const png = encodeRgbaPng({ width: 2, height: 2, data: Buffer.alloc(16, 255) });
  const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
  const image = { ...source.assets.find(asset => asset.id === IDS.assetBg)!, width: 2, height: 2,
    relativePath: 'assets/item.png', sha256: hash(png) };
  const layer = first.layers.find(item => item.id === IDS.layerAsset)!;
  const motionTrack = (offsetX: number) => ({
    tracks: [{ target: { kind: 'layer' as const, layerId: layer.id }, property: 'transform.offsetX' as const,
      keys: [{ timeMs: 0, value: offsetX, interpolationToNext: 'linear' as const }] }],
  });
  const baseFirst = { ...first, durationMs: 3000, backgroundLayerId: null,
    layers: [{ ...layer, x: 10, shotMotion: motionTrack(0) }],
    dialogues: [], audioClips: [], timelineEvents: [], timelineMarkers: [] };
  const altFirst = { ...baseFirst, layers: [{ ...layer, x: 10, shotMotion: motionTrack(5) }] };
  const baseSecond = { ...first, id: secondId, name: '间隔镜', durationMs: 3000, backgroundLayerId: null,
    layers: [{ ...layer, x: 20 }], dialogues: [], audioClips: [], timelineEvents: [], timelineMarkers: [] };
  const videoShot = { ...first, id: videoShotId, name: '叠化视频镜', durationMs: 1000, backgroundLayerId: null,
    layers: [{ ...layer, source: { kind: 'video' as const, assetId: videoId } }],
    dialogues: [], audioClips: [], timelineEvents: [], timelineMarkers: [] };
  const project = ProjectSchema.parse({ ...source, characters: [], voiceProfiles: [], activeEditorialSequenceId: sequenceId,
    shots: [baseFirst, baseSecond, videoShot],
    assets: [image, {
      id: videoId, kind: 'video', name: '视频', relativePath: 'assets/v.mp4', mimeType: 'video/mp4',
      width: 2, height: 2, sha256: 'a'.repeat(64),
      videoTiming: { codec: 'h264', timeBase: { numerator: 1, denominator: 24 }, startTick: 0, endTick: 24,
        presentationTicks: Array.from({ length: 24 }, (_, i) => i), hasAudio: false },
    }],
    shotTakes: [{ shotId: first.id, activeId: activeTakeId, takes: [
      { id: activeTakeId, name: '默认演法', overrides: [] },
      { id: altTakeId, name: '已锁定演法', overrides: shotTakeOverrides(baseFirst, altFirst) },
    ] }],
    editorialSequences: [
      { id: sequenceId, name: '锁定目标出场', occurrences: [
        { id: appearances[0], shotId: first.id, sourceInMs: 0, sourceOutMs: 2000 },
        { id: appearances[1], shotId: secondId, sourceInMs: 0, sourceOutMs: 2000, rate: 2 },
        { id: appearances[2], shotId: first.id, takeId: altTakeId, sourceInMs: 500, sourceOutMs: 2500 },
      ] },
      { id: repeatedSequenceId, name: '跨视频重复出场', occurrences: [
        { id: randomUUID(), shotId: first.id, sourceInMs: 0, sourceOutMs: 1000 },
        { id: randomUUID(), shotId: videoShotId, sourceInMs: 0, sourceOutMs: 1000 },
        { id: repeatedId, shotId: first.id, sourceInMs: 0, sourceOutMs: 1000 },
      ] },
      { id: dissolveSeqId, name: '叠化视频', occurrences: [
        { id: randomUUID(), shotId: first.id, sourceInMs: 0, sourceOutMs: 250 },
        { id: randomUUID(), shotId: videoShotId, sourceInMs: 0, sourceOutMs: 250, transitionIn: { kind: 'dissolve', durationMs: 100 } },
      ] },
    ],
  });
  await mkdir(path.join(root, 'assets'), { recursive: true });
  await writeFile(path.join(root, image.relativePath), png);
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const senderFrame = { routingId: 4 };
  const sender = { id: 12, mainFrame: senderFrame, isLoadingMainFrame: () => false, send: (_channel: string, raw: unknown) => {
    const request = DesktopAutomationRendererRequestSchema.parse(raw);
    const result = executeDesktopAutomation(request, () => false);
    if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
      hasProject: true, dirty: false, paused: false, busy: false,
      navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true,
    };
    ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
  } };
  let frozen: ExportLoadFormalRequest;
  const renderer: FrameRenderer = {
    loadProbe: async () => { throw new Error('Expected formal capture'); },
    loadFormal: async request => { frozen = request; return { jobId: request.jobId, acknowledged: true }; },
    renderFrame: async request => {
      const mapped = mapProjectTime(frozen.project, request.timeMs);
      const evaluated = evaluateExportShotAtTime(frozen.project, mapped.shot!, mapped.shotLocalTimeMs);
      const data = new Uint8Array([evaluated.layers[0]!.x, 0, 0, 255, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
      return { ...request, width: 2, height: 2, pngBytes: Uint8Array.from(encodeRgbaPng({ width: 2, height: 2, data })) };
    },
    cancelJob: () => true,
  };
  const ff = new FFmpegAdapter({
    ffmpegPath: process.env.PANDA_STAGE_FFMPEG_PATH ?? (process.platform === 'win32'
      ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe') : 'ffmpeg'),
    ffprobePath: process.env.PANDA_STAGE_FFPROBE_PATH ?? (process.platform === 'win32'
      ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe') : 'ffprobe'),
  });
  const service = new ExportService(renderer, new FileSystemService(directory), ff);
  editorProjectStore.open(root, project);
  const observation = createDesktopFrameObservationJobs(service, candidateRoot => {
    const current = editorProjectStore.getSnapshot();
    return current && candidateRoot === root ? { ...current, openInstanceId: editorProjectStore.getProjectInstanceId() } : null;
  }, directory);
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, cliFile: 'panda-live.cjs',
    userData: directory, appVersion: 'test', frameObservation: observation,
    getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
  try {
    const sessionFile = (await readdir(directory)).find(name => name.startsWith('desktop-automation-'))!;
    const run = await desktopAutomationSocket(path.join(directory, sessionFile));
    const { session, revision } = (await run('query', { target: { kind: 'project' } })).data;
    const set = (await run('rehearsal', { session, action: {
      kind: 'start', goal: '已锁定出场隔离与叠化可用段', expectedRevision: revision, shotIds: [first.id],
      variants: [{ label: '目标右移', operations: [{ name: 'layer.keyframe', shotId: first.id, layerId: layer.id,
        edit: { kind: 'upsert', timeMs: 0, values: { 'transform.offsetX': 40 } } }] }],
    } })).data;
    const pinnedAction = {
      kind: 'observe', setId: set.setId, shotId: first.id, jobId: randomUUID(), expectedRevision: revision,
      candidateIds: [set.setId, set.candidates[0].id], output: { width: 2, height: 2 },
      continuous: { editorialSequenceId: sequenceId, editorialOccurrenceId: appearances[2], startFrame: 0, endFrame: 119 },
    };
    await expect(run('rehearsal', { session, action: {
      ...pinnedAction, jobId: randomUUID(),
      continuous: { editorialSequenceId: sequenceId, editorialOccurrenceId: appearances[2], startFrame: 0, endFrame: 23 },
    } })).rejects.toThrow(/不在当前选定的帧范围内/);
    expect((await run('rehearsal', { session, action: pinnedAction })).ok).toBe(true);
    await observation.whenSettled(pinnedAction.jobId);
    const pinned = (await run('job.status', { jobId: pinnedAction.jobId })).data;
    expect(pinned, pinned.candidates[1]?.error).toMatchObject({ status: 'completed', playbackAvailable: true });
    const xAt = async (frame: { path: string }) => decodeRgbaPng(await readFile(frame.path)).data[0];
    expect([await xAt(pinned.candidates[0].frames[0]), await xAt(pinned.candidates[0].frames[48]), await xAt(pinned.candidates[0].frames[72])]).toEqual([10, 20, 15]);
    expect([await xAt(pinned.candidates[1].frames[0]), await xAt(pinned.candidates[1].frames[48]), await xAt(pinned.candidates[1].frames[72])]).toEqual([10, 20, 50]);

    // Video dissolve blocks F3–F5 and F6–F7 and recommends F0–F2, which then captures cleanly.
    const blockedAction = {
      kind: 'observe', setId: set.setId, shotId: first.id, jobId: randomUUID(), expectedRevision: revision,
      candidateIds: [set.setId, set.candidates[0].id], output: { width: 2, height: 2 },
      continuous: { editorialSequenceId: dissolveSeqId, startFrame: 0, endFrame: 7 },
    };
    expect((await run('rehearsal', { session, action: blockedAction })).ok).toBe(true);
    await observation.whenSettled(blockedAction.jobId);
    const blocked = (await run('job.status', { jobId: blockedAction.jobId })).data;
    expect(blocked).toMatchObject({
      status: 'failed', playbackAvailable: false,
      editorialSupport: {
        blockedRanges: [
          expect.objectContaining({ startFrame: 3, endFrame: 5, reason: 'video-transition', transitionKind: 'dissolve', message: expect.stringContaining('叠化') }),
          expect.objectContaining({ startFrame: 6, endFrame: 7, reason: 'embedded-video', shotId: videoShotId }),
        ],
        usableRanges: [{ startFrame: 0, endFrame: 2, containsTargetShot: true }],
      },
    });
    const usable = blocked.editorialSupport.usableRanges[0]!;
    const retryUsable = {
      ...blockedAction, jobId: randomUUID(),
      continuous: { editorialSequenceId: dissolveSeqId, startFrame: usable.startFrame, endFrame: usable.endFrame },
    };
    expect((await run('rehearsal', { session, action: retryUsable })).ok).toBe(true);
    await observation.whenSettled(retryUsable.jobId);
    const usableResult = (await run('job.status', { jobId: retryUsable.jobId })).data;
    expect(usableResult, usableResult.candidates[0]?.error).toMatchObject({
      status: 'completed', playbackAvailable: true, frameIndexes: [0, 1, 2],
      candidates: [{ completedFrames: 3 }, { completedFrames: 3 }],
    });

    const repeated = { ...blockedAction, jobId: randomUUID(), continuous: {
      editorialSequenceId: repeatedSequenceId, editorialOccurrenceId: repeatedId, startFrame: 0, endFrame: 71,
    } };
    await run('rehearsal', { session, action: repeated });
    await observation.whenSettled(repeated.jobId);
    const support = (await run('job.status', { jobId: repeated.jobId })).data.editorialSupport;
    const offers = support.usableRanges.filter((range: { containsTargetShot: boolean }) => range.containsTargetShot);
    expect(offers).toEqual([{ startFrame: 48, endFrame: 71, containsTargetShot: true }]);
    const retry = { ...repeated, jobId: randomUUID(), continuous: {
      ...repeated.continuous, startFrame: offers[0].startFrame, endFrame: offers[0].endFrame,
    } };
    await run('rehearsal', { session, action: retry });
    await observation.whenSettled(retry.jobId);
    expect((await run('job.status', { jobId: retry.jobId })).data.status).toBe('completed');
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  } finally {
    observation.cancelActiveCapture();
    close();
    editorProjectStore.clear();
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);

async function setupComplexEditorialFixture(options?: {
  propKeys?: readonly { timeMs: number; value: number; interpolationToNext: 'linear' }[];
  subtitleCues?: readonly { id: string; text: string; startMs: number; endMs: number; styleId?: string; anchorY?: number }[];
  encodeCaptionState?: boolean;
  encodeExtraLayerId?: string;
  sequenceTailSound?: boolean;
  customizeShot1?: (ids: {
    propLayerId: string;
    controlId: string;
    compositeLayerId: string;
    sfxClipId: string;
    propAssetId: string;
  }, shot: Project['shots'][number]) => Project['shots'][number];
}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-rehearsal-complex-'));
  const root = path.join(directory, 'complex.pandastage');
  const source = buildProject();
  const baseShot = source.shots[0]!;
  const secondId = randomUUID();
  const sequenceId = randomUUID();
  const occ1 = randomUUID(), occ2 = randomUUID(), occ3 = randomUUID();
  const propAssetId = randomUUID(), propLayerId = randomUUID();
  const bodyAssetId = randomUUID(), headAssetId = randomUUID();
  const compositeCharId = randomUUID(), compositeLayerId = randomUUID(), compositeVoiceId = randomUUID();
  const exprA = randomUUID(), exprB = randomUUID();
  const controlId = randomUUID();
  const voiceAssetId = randomUUID(), voiceClipId = randomUUID();
  const sfxAssetId = randomUUID(), sfxClipId = randomUUID();

  const png = encodeRgbaPng({ width: 2, height: 2, data: Buffer.alloc(16, 255) });
  const wave = Buffer.alloc(44 + 48_000 * 2 * 2);
  wave.write('RIFF'); wave.writeUInt32LE(wave.length - 8, 4); wave.write('WAVEfmt ', 8);
  wave.writeUInt32LE(16, 16); wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(48_000, 24); wave.writeUInt32LE(96_000, 28);
  wave.writeUInt16LE(2, 32); wave.writeUInt16LE(16, 34); wave.write('data', 36);
  wave.writeUInt32LE(wave.length - 44, 40);
  for (let i = 44; i < wave.length; i += 2) wave.writeInt16LE(4000 * Math.sin((i - 44) * Math.PI * 440 / 48_000), i);
  const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
  const img = (id: string, name: string, rel: string) => ({
    id, kind: 'image' as const, name, relativePath: rel, mimeType: 'image/png' as const,
    width: 2, height: 2, sha256: sha(png), usage: 'uncategorized' as const, keywords: [],
  });
  const bgLayer = baseShot.layers.find(l => l.id === IDS.layerBg)!;
  const propKeys = options?.propKeys ? [...options.propKeys] : [
    { timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
    { timeMs: 583, value: 341, interpolationToNext: 'linear' as const },
    { timeMs: 833, value: 372, interpolationToNext: 'linear' as const },
    { timeMs: 1167, value: 378, interpolationToNext: 'linear' as const },
  ];
  const shot1 = {
    ...baseShot,
    name: '新门',
    durationMs: 2000,
    camera: {
      mode: 'manual' as const,
      keys: [
        { timeMs: 0, centerX: 960, centerY: 540, zoom: 1, rotationDeg: 0, interpolationToNext: 'linear' as const },
        { timeMs: 1208, centerX: 900, centerY: 540, zoom: 1.1, rotationDeg: 0, interpolationToNext: 'linear' as const },
      ],
    },
    layers: [
      bgLayer,
      {
        id: controlId, name: '控制层', anchor: 'center' as const, locked: false,
        source: { kind: 'control' as const },
        x: 500, y: 600, scaleX: 1, scaleY: 1, rotationDeg: 0, opacity: 1, visible: true, flipX: false, zIndex: 1,
        shotMotion: {
          tracks: [{
            target: { kind: 'layer' as const, layerId: controlId }, property: 'transform.offsetX' as const,
            keys: [
              { timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
              { timeMs: 583, value: 0, interpolationToNext: 'linear' as const },
              { timeMs: 833, value: 20, interpolationToNext: 'linear' as const },
            ],
          }],
        },
      },
      {
        id: compositeLayerId, name: '角色层', anchor: 'center' as const, locked: false, parentLayerId: controlId,
        source: { kind: 'character' as const, characterId: compositeCharId, expressionId: exprA },
        x: 0, y: 0, scaleX: 1, scaleY: 1, rotationDeg: 0, opacity: 1, visible: true, flipX: false, zIndex: 2,
      },
      {
        id: propLayerId, name: '麻袋', anchor: 'center' as const, locked: false,
        source: { kind: 'asset' as const, assetId: propAssetId },
        x: 800, y: 600, scaleX: 1, scaleY: 1, rotationDeg: 0, opacity: 1, visible: true, flipX: false, zIndex: 3,
        shotMotion: {
          tracks: [{
            target: { kind: 'layer' as const, layerId: propLayerId }, property: 'transform.offsetX' as const,
            keys: propKeys,
          }],
        },
      },
    ],
    dialogues: [{
      id: randomUUID(), audioClipId: voiceClipId, subtitleStyleId: IDS.subtitle,
      startMs: 0, endMs: 1500, text: '我刚提的新门啊……', speakerType: 'narrator' as const,
      subtitleStyleInherits: true, audioDurationMode: 'auto' as const,
    }],
    audioClips: [
      { id: voiceClipId, assetId: voiceAssetId, name: '旁白', role: 'dialogue' as const, startMs: 0, endMs: 1500, offsetMs: 0, volume: 1 },
      { id: sfxClipId, assetId: sfxAssetId, name: '闷响', role: 'sfx' as const, startMs: 708, endMs: 1208, offsetMs: 0, volume: 1 },
    ],
    timelineEvents: [{ id: randomUUID(), layerId: compositeLayerId, startMs: 1000, endMs: 1000, type: 'expression' as const, expressionId: exprB }],
  };
  const shot2 = {
    ...baseShot, id: secondId, name: '反打', durationMs: 2000,
    layers: [bgLayer], dialogues: [], audioClips: [], timelineEvents: [], timelineMarkers: [],
  };
  const project = ProjectSchema.parse({
    ...source,
    activeEditorialSequenceId: undefined,
    assets: [
      ...source.assets.map(a => ({ ...a, width: 2, height: 2, relativePath: `assets/${path.basename(a.relativePath)}`, sha256: sha(png) })),
      img(propAssetId, '麻袋', 'assets/bag.png'),
      img(bodyAssetId, '身体', 'assets/body.png'),
      img(headAssetId, '头', 'assets/head.png'),
      { id: voiceAssetId, kind: 'audio' as const, name: '旁白', relativePath: 'assets/voice.wav', mimeType: 'audio/wav' as const, durationMs: 2000, sha256: sha(wave) },
      { id: sfxAssetId, kind: 'audio' as const, name: '闷响', relativePath: 'assets/thud.wav', mimeType: 'audio/wav' as const, durationMs: 1000, sha256: sha(wave) },
    ],
    characters: [
      ...source.characters,
      {
        id: compositeCharId, mode: 'composite' as const, name: '狗蛋', baseAssetId: headAssetId, bodyAssetId,
        defaultVoiceProfileId: compositeVoiceId,
        expressions: [{ id: exprA, name: '平静', assetId: headAssetId }, { id: exprB, name: '惊讶', assetId: IDS.assetChar2 }],
        defaultExpressionId: exprA, defaultScale: 1, defaultFlipX: false,
        facePlacement: { offsetX: 0, offsetY: -120, scale: 1 },
      },
    ],
    voiceProfiles: [...source.voiceProfiles, { id: compositeVoiceId, name: '狗蛋配音', characterId: compositeCharId, locale: 'zh-CN', rate: 1, pitch: 0 }],
    shots: [
      options?.customizeShot1
        ? options.customizeShot1({ propLayerId, controlId, compositeLayerId, sfxClipId, propAssetId }, shot1)
        : shot1,
      shot2,
    ],
    editorialSequences: [{
      id: sequenceId, name: '复杂序列',
      ...(options?.sequenceTailSound && { audioMix: { clips: [{ id: randomUUID(), assetId: sfxAssetId, name: '仅尾声',
        bus: 'effects', startMs: 3800, endMs: 4200, offsetMs: 0, gain: 1 }] } }),
      ...(options?.subtitleCues !== undefined ? { subtitleCues: [...options.subtitleCues] } : {}),
      occurrences: [
        { id: occ1, shotId: shot1.id, sourceInMs: 0, sourceOutMs: 2000 },
        { id: occ2, shotId: secondId, sourceInMs: 0, sourceOutMs: 2000, rate: 2 },
        { id: occ3, shotId: shot1.id, sourceInMs: 0, sourceOutMs: 2000 },
      ],
    }],
  });

  await mkdir(path.join(root, 'assets'), { recursive: true });
  for (const asset of project.assets) {
    await writeFile(path.join(root, asset.relativePath), asset.kind === 'audio' ? wave : png);
  }

  const ff = new FFmpegAdapter({
    ffmpegPath: process.env.PANDA_STAGE_FFMPEG_PATH ?? (process.platform === 'win32'
      ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe') : 'ffmpeg'),
    ffprobePath: process.env.PANDA_STAGE_FFPROBE_PATH ?? (process.platform === 'win32'
      ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe') : 'ffprobe'),
  });
  let beforeCapture: ((timeMs: number) => Promise<void>) | undefined;
  const makeRenderer = (renderedTimes: number[], loadedNativeJobs?: string[]) => {
    let frozen: ExportLoadFormalRequest;
    const renderer: FrameRenderer = {
      loadProbe: async () => { throw new Error('Expected formal capture'); },
      loadFormal: async request => { frozen = request; loadedNativeJobs?.push(request.jobId); return { jobId: request.jobId, acknowledged: true }; },
      renderFrame: async request => {
        if (loadedNativeJobs) await beforeCapture?.(request.timeMs);
        renderedTimes.push(request.timeMs);
        const mapped = mapProjectTime(frozen.project, request.timeMs);
        const evaluated = evaluateExportShotAtTime(frozen.project, mapped.shot!, mapped.shotLocalTimeMs);
        const prop = evaluated.layers.find(l => l.id === propLayerId);
        const actor = evaluated.layers.find(l => l.id === compositeLayerId);
        const actorWorldX = actor ? evaluatedLayerWorldMatrix(actor).tx : 0;
        let captionMode = 0;
        let captionMarker = 0;
        if (options?.encodeCaptionState) {
          const captions = sequenceSubtitleCaptions(frozen.project, request.timeMs);
          if (captions !== undefined) {
            captionMode = captions.length === 0 ? 1 : 2;
            captionMarker = captions.length === 0 ? 0 : captions[0]!.text === '开场字幕' ? 1 : captions[0]!.text === '修改后字幕' ? 2 : 3;
          }
        }
        let extraVisual = 0;
        if (options?.encodeExtraLayerId) {
          const extra = evaluated.layers.find(l => l.id === options.encodeExtraLayerId);
          extraVisual = extra && extra.visible ? Math.max(1, Math.round(extra.opacity * 100)) & 0xff : 0;
        }
        const data = new Uint8Array([
          Math.round(prop?.x ?? 0) & 0xff,
          Math.round(actorWorldX) & 0xff,
          mapped.shotLocalTimeMs & 0xff,
          255,
          captionMode,
          captionMarker,
          extraVisual,
          255,
          0, 0, 0, 0, 0, 0, 0, 0,
        ]);
        return { ...request, width: 2, height: 2, pngBytes: Uint8Array.from(encodeRgbaPng({ width: 2, height: 2, data })) };
      },
      cancelJob: () => true,
    };
    return renderer;
  };
  const readPixel = async (file: string) => decodeRgbaPng(await readFile(file)).data;

  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const senderFrame = { routingId: 8 };
  function makeSender(id: number, channel: EventEmitter) {
    const sender = { id, mainFrame: senderFrame, isLoadingMainFrame: () => false, send: (_channel: string, raw: unknown) => {
      const request = DesktopAutomationRendererRequestSchema.parse(raw);
      const result = executeDesktopAutomation(request, () => false);
      if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
        hasProject: true, dirty: false, paused: false, busy: false,
        navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true,
      };
      channel.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
    } };
    return sender;
  }
  const sender = makeSender(24, ipc);
  const renderedTimes: number[] = [];
  const loadedNativeJobs: string[] = [];
  const service = new ExportService(makeRenderer(renderedTimes, loadedNativeJobs), new FileSystemService(directory), ff);
  const mix = vi.spyOn(ff, 'renderObservationSoundtrack');
  let visualEpoch = 'stable-epoch';
  let observation: ReturnType<typeof createDesktopFrameObservationJobs> | undefined;
  let close: (() => void) | undefined;
  try {
    editorProjectStore.open(root, project);
    observation = createDesktopFrameObservationJobs(service, candidateRoot => {
      const current = editorProjectStore.getSnapshot();
      return current && candidateRoot === root ? { ...current, openInstanceId: editorProjectStore.getProjectInstanceId() } : null;
    }, directory, undefined, undefined, undefined, undefined, () => visualEpoch);
    close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, cliFile: 'panda-live.cjs',
      userData: directory, appVersion: 'test', frameObservation: observation,
      getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
  } catch (error) {
    observation?.cancelActiveCapture();
    close?.();
    editorProjectStore.clear();
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  const sessionFile = (await readdir(directory)).find(name => name.startsWith('desktop-automation-'))!;
  const run = await desktopAutomationSocket(path.join(directory, sessionFile));
  let session: unknown;
  let revision: number;
  let start: { setId: string; candidates: { id: string }[] };
  try {
    ({ session, revision } = (await run('query', { target: { kind: 'project' } })).data);
    start = (await run('rehearsal', {
      session, action: {
        kind: 'start', goal: '复杂镜动作区间复用', expectedRevision: revision, shotIds: [shot1.id, secondId],
        variants: [{ label: '麻袋440', operations: [{ name: 'layer.keyframe', shotId: shot1.id, layerId: propLayerId,
          edit: { kind: 'upsert', timeMs: 708, values: { 'transform.offsetX': 440 } } }] }],
      },
    })).data;
  } catch (error) {
    observation.cancelActiveCapture();
    close();
    editorProjectStore.clear();
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  const observe = async (candidateId: string, options?: { jobId: string; startFrame: number; endFrame: number }) => {
    renderedTimes.length = 0;
    const { jobId = randomUUID(), startFrame = 0, endFrame = 119 } = options ?? {};
    await run('rehearsal', {
      session, action: {
        kind: 'observe', setId: start.setId, shotId: shot1.id, jobId, expectedRevision: revision,
        candidateIds: [start.setId, candidateId],
        continuous: { editorialSequenceId: sequenceId, editorialOccurrenceId: occ3, startFrame, endFrame, previewInitialPlayback: true },
        output: { width: 2, height: 2 },
      },
    });
    await observation!.whenSettled(jobId);
    return (await run('job.status', { jobId })).data;
  };
  // Render a single variant inside a completely separate observation cache
  // and rehearsal session with no visual epoch, disabling both cross-lane and history reuse.
  const renderStandalone = async (operations: readonly unknown[] | null) => {
    const freshDir = await mkdtemp(path.join(tmpdir(), 'panda-rehearsal-fresh-'));
    const freshRendered: number[] = [];
    const freshService = new ExportService(makeRenderer(freshRendered), new FileSystemService(freshDir), ff);
    const freshObservation = createDesktopFrameObservationJobs(freshService, candidateRoot => {
      const current = editorProjectStore.getSnapshot();
      return current && candidateRoot === root ? { ...current, openInstanceId: editorProjectStore.getProjectInstanceId() } : null;
    }, freshDir, undefined, undefined, undefined, undefined, () => undefined);
    const freshIpc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
    const freshSender = makeSender(25, freshIpc);
    const freshClose = await startDesktopAutomation({ ipcMain: freshIpc as unknown as IpcMain, cliFile: 'panda-live.cjs',
      userData: freshDir, appVersion: 'test', frameObservation: freshObservation,
      getWindow: () => ({ isDestroyed: () => false, webContents: freshSender }) as unknown as BrowserWindow });
    try {
      const freshSessionFile = (await readdir(freshDir)).find(name => name.startsWith('desktop-automation-'))!;
      const freshRun = await desktopAutomationSocket(path.join(freshDir, freshSessionFile));
      const { session: freshSession, revision: freshRev } = (await freshRun('query', { target: { kind: 'project' } })).data;
      const freshStart = (await freshRun('rehearsal', {
        session: freshSession, action: {
          kind: 'start', goal: '独立完整重画对照', expectedRevision: freshRev, shotIds: [shot1.id, secondId],
          variants: [{ label: '独立对照', operations: operations ?? [{ name: 'layer.keyframe', shotId: shot1.id, layerId: propLayerId,
            edit: { kind: 'upsert', timeMs: 708, values: { 'transform.offsetX': 440 } } }] }],
        },
      })).data;
      const targetId = operations === null ? freshStart.setId : freshStart.candidates[0].id;
      const jobId = randomUUID();
      await freshRun('rehearsal', {
        session: freshSession, action: {
          kind: 'observe', setId: freshStart.setId, shotId: shot1.id, jobId, expectedRevision: freshRev,
          candidateIds: [targetId],
          continuous: { editorialSequenceId: sequenceId, editorialOccurrenceId: occ3, startFrame: 0, endFrame: 119, previewInitialPlayback: true },
          output: { width: 2, height: 2 },
        },
      });
      await freshObservation.whenSettled(jobId);
      const status = (await freshRun('job.status', { jobId })).data;
      expect(status.status).toBe('completed');
      expect(status.candidates[0].pictureFrames).toEqual({ reused: 0, freshlyCaptured: 120 });
      expect(freshRendered).toHaveLength(120);
      const bytes = await Promise.all(status.candidates[0].frames.map((frame: { path: string }) => readFile(frame.path)));
      return { status, bytes, renderedTimes: freshRendered };
    } finally {
      freshObservation.cancelActiveCapture();
      freshClose();
      await rm(freshDir, { recursive: true, force: true });
    }
  };
  const cleanup = async () => {
    observation.cancelActiveCapture();
    close();
    editorProjectStore.clear();
    await rm(directory, { recursive: true, force: true });
  };
  return {
    root, project, shot1, secondId, sequenceId, occ1, occ2, occ3, propLayerId, controlId, sfxClipId,
    run, session, start, cand440: start.candidates[0]!.id, renderedTimes, observe,
    whenSettled: (jobId: string) => observation.whenSettled(jobId), observation, renderStandalone, readPixel, cleanup, mix,
    changeVisualEpoch: () => { visualEpoch = randomUUID(); },
    pictureJobs: () => loadedNativeJobs.map(id => service.getJob(id)),
    setBeforeCapture: (callback: typeof beforeCapture) => { beforeCapture = callback; },
  };
}

it('reuses unchanged frames inside a complex character/control/camera editorial cut across prop tweak, repeat, undo, control edit, and SFX edit', async () => {
  const ctx = await setupComplexEditorialFixture();
  try {
    const { run, session, start, cand440, shot1, propLayerId, controlId, sfxClipId, renderedTimes, observe, renderStandalone, readPixel } = ctx;

    // 1) Initial 341 -> 440: Original draws 72 unique frames (occ3 reuses occ1); Candidate borrows 115 and draws only F87–F91 (5 frames).
    const j1 = await observe(cand440);
    expect(j1.status, JSON.stringify({ sheetError: j1.sheetError, c0: j1.candidates[0]?.error, c1: j1.candidates[1]?.error })).toBe('completed');
    expect(j1.candidates[0].pictureFrames).toEqual({ reused: 48, freshlyCaptured: 72 });
    expect(j1.candidates[1].pictureFrames).toEqual({ reused: 115, freshlyCaptured: 5 });
    expect(renderedTimes).toHaveLength(77);
    expect(j1.candidates[0].frames[72].path).toBe(j1.candidates[0].frames[0].path);
    expect(j1.candidates[0].frames[72].editorial).toMatchObject({ timeMs: 3000, occurrenceId: ctx.occ3 });

    // 2) Repeat unchanged: 0 newly drawn frames on both lanes.
    const j2 = await observe(cand440);
    expect(j2.candidates[0].pictureFrames).toEqual({ reused: 120, freshlyCaptured: 0 });
    expect(j2.candidates[1].pictureFrames).toEqual({ reused: 120, freshlyCaptured: 0 });
    expect(renderedTimes).toEqual([]);

    // 3) Micro-adjust 440 -> 460: Original draws 0; Candidate draws only 5 frames (F87–F91).
    const cand460 = (await run('rehearsal', {
      session, action: { kind: 'derive', setId: start.setId, variant: { label: '麻袋460', operations: [{
        name: 'layer.keyframe', shotId: shot1.id, layerId: propLayerId,
        edit: { kind: 'upsert', timeMs: 708, values: { 'transform.offsetX': 460 } },
      }] } },
    })).data.candidate.id;
    const j3 = await observe(cand460);
    expect(j3.candidates[0].pictureFrames).toEqual({ reused: 120, freshlyCaptured: 0 });
    expect(j3.candidates[1].pictureFrames).toEqual({ reused: 115, freshlyCaptured: 5 });
    expect(renderedTimes.map(t => Math.round(t * 24 / 1000))).toEqual([87, 88, 89, 90, 91]);

    // 4) Undo back to 440: prefers exact retained full-window batch -> 0 newly drawn frames.
    const j4 = await observe(cand440);
    expect(j4.candidates[0].pictureFrames).toEqual({ reused: 120, freshlyCaptured: 0 });
    expect(j4.candidates[1].pictureFrames).toEqual({ reused: 120, freshlyCaptured: 0 });
    expect(renderedTimes).toEqual([]);

    // 5) Control-layer edit (linked composite character): redraws only affected interval F87–F91 (5 frames)
    // and updates the linked character position pixel on F89 without touching F17.
    const candCtrl = (await run('rehearsal', {
      session, action: { kind: 'derive', setId: start.setId, variant: { label: '控制层联动', operations: [{
        name: 'layer.keyframe', shotId: shot1.id, layerId: controlId,
        edit: { kind: 'upsert', timeMs: 708, values: { 'transform.offsetX': 80 } },
      }] } },
    })).data.candidate.id;
    const j5 = await observe(candCtrl);
    expect(j5.candidates[0].pictureFrames).toEqual({ reused: 120, freshlyCaptured: 0 });
    expect(j5.candidates[1].pictureFrames).toEqual({ reused: 115, freshlyCaptured: 5 });
    expect(renderedTimes.map(t => Math.round(t * 24 / 1000))).toEqual([87, 88, 89, 90, 91]);
    const origF17 = await readPixel(j5.candidates[0].frames[17].path);
    const origF89 = await readPixel(j5.candidates[0].frames[89].path);
    const ctrlF17 = await readPixel(j5.candidates[1].frames[17].path);
    const ctrlF89 = await readPixel(j5.candidates[1].frames[89].path);
    expect(ctrlF17[1]).toBe(origF17[1]); // occ1 unchanged: 500 + 10 = 510 -> 254
    expect(origF89[1]).toBe(510 & 0xff);
    expect(ctrlF89[1]).toBe(580 & 0xff); // linked composite moved with control layer: 500 + 80 = 580 -> 68

    // 6) Sound-only SFX edit: 0 newly drawn frames, soundtrack bytes freshly changed for this batch.
    const candSfx = (await run('rehearsal', {
      session, action: { kind: 'derive', setId: start.setId, variant: { label: '仅改音效', operations: [{
        name: 'audio.edit', shotId: shot1.id, clipId: sfxClipId, edit: { kind: 'volume', volume: 0.5 },
      }] } },
    })).data.candidate.id;
    const j6 = await observe(candSfx);
    expect(j6.candidates[0].pictureFrames).toEqual({ reused: 120, freshlyCaptured: 0 });
    expect(j6.candidates[1].pictureFrames).toEqual({ reused: 120, freshlyCaptured: 0 });
    expect(renderedTimes).toEqual([]);
    expect(j6.candidates[1].audioPath, JSON.stringify({ audioError: j6.candidates[1].audioError, j1Audio: j1.candidates[1].audioPath })).toBeTruthy();
    expect(await readFile(j6.candidates[1].audioPath)).not.toEqual(await readFile(j1.candidates[1].audioPath));

    // 7) Standalone full render of candidate 460 in an isolated cache (reused: 0, freshlyCaptured: 120)
    // matches incremental adjust_460 PNGs byte-for-byte.
    const fresh460 = await renderStandalone([{
      name: 'layer.keyframe', shotId: shot1.id, layerId: propLayerId,
      edit: { kind: 'upsert', timeMs: 708, values: { 'transform.offsetX': 460 } },
    }]);
    for (let i = 0; i < 120; i++) {
      expect(await readFile(j3.candidates[1].frames[i].path)).toEqual(fresh460.bytes[i]);
    }
  } finally {
    await ctx.cleanup();
  }
}, 60_000);

it.each([
  { startFrame: 0, endFrame: 119, middleEnd: 65, tailOnly: false },
  { startFrame: 1, endFrame: 108, middleEnd: 60, tailOnly: false },
  { startFrame: 0, endFrame: 119, middleEnd: 65, tailOnly: true },
])('streams two audible editorial lanes from F$startFrame (late audio only: $tailOnly)', async ({ startFrame, endFrame, middleEnd, tailOnly }) => {
  const ctx = await setupComplexEditorialFixture(tailOnly ? {
    customizeShot1: (_ids, shot) => ({ ...shot, audioClips: [], dialogues: [] }),
    sequenceTailSound: true,
  } : undefined);
  try {
    const { root, run, cand440, observation } = ctx;
    const { revision, session } = (await run('query', { target: { kind: 'project' } })).data;
    const jobId = randomUUID();
    let page: string | undefined;
    let tail: Promise<RehearsalPlaybackTail | null> | undefined;
    const additions: RehearsalPlaybackTail[] = [];
    ctx.setBeforeCapture(async time => {
      if (page || time < 500 + Math.floor(startFrame * 1000 / 24)) return;
      const opened = observation.controls(jobId, root, session, revision, 'open');
      if (!opened.ok) throw new Error(opened.message);
      page = opened.data.playbackPath as string;
      tail = observation.playbackTail(jobId, root, session, revision, page)?.(part => additions.push(part));
    });
    const status = await ctx.observe(cand440, { jobId, startFrame, endFrame });
    expect(status.status).toBe('completed');
    expect(page).toBeTruthy();
    const final = await tail;
    expect(additions).toHaveLength(1);
    const middle = additions[0]!;
    expect(middle).toMatchObject({ afterFrame: startFrame + 11, progressiveAudio: true, more: true });
    expect(middle.lanes).toHaveLength(2);
    expect(final).toMatchObject({ afterFrame: middleEnd, progressiveAudio: true });
    const count = middleEnd - startFrame + 1;
    const jobs = ctx.pictureJobs();
    expect(jobs.length).toBeGreaterThan(2);
    expect(new Set(jobs.map(job => job?.snapshotId)).size).toBe(2);
    for (const [index, lane] of middle.lanes.entries()) {
      expect(lane.frames.map(frame => frame.frameIndex)).toEqual(Array.from({ length: count - 12 }, (_, i) => i + 12 + startFrame));
      expect(final?.lanes[index]?.audioSrc).toBeTruthy();
      if (tailOnly) {
        expect(lane.audioSrc).toBeNull();
        continue;
      }
      expect(lane.audioSrc).toBeTruthy();
      const part = await readFile(path.resolve(path.dirname(page!), decodeURIComponent(lane.audioSrc!)));
      const full = await readFile(status.candidates[index].audioPath);
      const offset = readWaveMetadata(full)!.dataOffset!;
      const size = readWaveMetadata(part)!.dataBytes;
      expect(size).toBe(count * 48000 / 24 * readWaveMetadata(full)!.blockAlign);
      expect(part.subarray(readWaveMetadata(part)!.dataOffset!).equals(full.subarray(offset, offset + size))).toBe(true);
    }
  } finally { await ctx.cleanup(); }
}, 30_000);

it('rechecks borrowed media before a late viewer can receive the editorial middle', async () => {
  const ctx = await setupComplexEditorialFixture();
  try {
    const { root, observation, shot1 } = ctx;
    const { session, revision } = (await ctx.run('query', { target: { kind: 'project' } })).data;
    const prop = shot1.layers.find(layer => layer.id === ctx.propLayerId)!;
    if (prop.source.kind !== 'asset') throw new Error('The fixture must use an actual image.');
    const assetId = prop.source.assetId;
    const file = path.join(root, ctx.project.assets.find(asset => asset.id === assetId)!.relativePath);
    const replacement = await readFile(file);
    replacement[replacement.length - 1] = replacement[replacement.length - 1]! ^ 0xff;
    const jobId = randomUUID();
    const received: RehearsalPlaybackTail[] = [];
    let tail: Promise<RehearsalPlaybackTail | null> | undefined;
    ctx.setBeforeCapture(async time => {
      // The middle is already queued, and work has moved to the final segment.
      if (tail || time < 2750) return;
      const opened = observation.controls(jobId, root, session, revision, 'open');
      if (!opened.ok) throw new Error(opened.message);
      const source = observation.playbackTail(jobId, root, session, revision, opened.data.playbackPath as string)!;
      await writeFile(file, replacement);
      tail = source(update => received.push(update));
    });
    const result = await ctx.observe(ctx.cand440, { jobId, startFrame: 0, endFrame: 119 });
    expect(tail).toBeDefined();
    expect(await tail).toBeNull();
    expect(received).toHaveLength(0);
    expect(result.playbackAvailable).toBe(false);
  } finally { await ctx.cleanup(); }
}, 30_000);

it('keeps a complete editorial lane audible when the changed lane loses a tail frame', async () => {
  const ctx = await setupComplexEditorialFixture();
  try {
    ctx.setBeforeCapture(async time => {
      // The baseline reuses F17. Only the edited second appearance needs a fresh F89.
      if (time === 3708) throw new Error('Lost edited picture.');
    });
    const result = await ctx.observe(ctx.cand440);
    const [original, changed] = result.candidates;
    expect(original.completedFrames).toBe(120);
    expect(changed.completedFrames).toBeLessThan(120);
    expect(changed.audioPath).toBeUndefined();
    expect(original.audioPath).toEqual(expect.any(String));
    expect(original.audioError).toBeUndefined();
    const html = await readFile(result.playbackPath, 'utf8');
    expect([...html.matchAll(/"audioSrc":"([^"]+\.wav)"/gu)]).toHaveLength(1);
  } finally { await ctx.cleanup(); }
}, 30_000);

it('uses the silent prefix receipt after both lanes lose one shared waveform', async () => {
  const ctx = await setupComplexEditorialFixture();
  try {
    const observed = await ctx.observe(ctx.cand440);
    expect(observed.status).toBe('completed');
    const original = await readFile(observed.prefixPlaybackPath, 'utf8');
    const tracks = [...original.matchAll(/"audioSrc":"([^"]+\.wav)"/gu)].map(match =>
      path.resolve(path.dirname(observed.prefixPlaybackPath), decodeURIComponent(match[1]!)));
    expect(tracks).toHaveLength(2);
    expect(tracks[0]).toBe(tracks[1]);
    await unlink(tracks[0]!);
    const fallback = (await ctx.run('job.status', { jobId: observed.jobId })).data;
    expect(fallback).toMatchObject({ prefixAudioUnavailable: true, playbackAvailable: true });
    expect(fallback.prefixPlaybackPath).not.toBe(observed.prefixPlaybackPath);
    const silent = await readFile(fallback.prefixPlaybackPath, 'utf8');
    expect(silent).not.toMatch(/"audioSrc":"[^"]+\.wav"/u);
  } finally { await ctx.cleanup(); }
}, 30_000);

it('does not borrow sequence audio when its current duration metadata cannot authorize the clip', async () => {
  const ctx = await setupComplexEditorialFixture();
  try {
    const assetId = randomUUID(), clipId = randomUUID();
    const source = ctx.project.assets.find(asset => asset.kind === 'audio')!;
    const newPath = 'assets/sequence-fx.wav';
    await writeFile(path.join(ctx.root, newPath), await readFile(path.join(ctx.root, source.relativePath)));
    const current = editorProjectStore.getSnapshot()!.project;
    editorProjectStore.updateProject(ProjectSchema.parse({ ...current,
      assets: [...current.assets, { ...source, id: assetId, relativePath: newPath }],
      editorialSequences: current.editorialSequences!.map(sequence => sequence.id === ctx.sequenceId ? { ...sequence,
        audioMix: { clips: [{ id: clipId, assetId, name: '跨镜拟音', bus: 'effects', startMs: 0, endMs: 500, offsetMs: 0, gain: 1 }] },
      } : sequence),
    }), '准备独立序列拟音素材');
    const observe = async () => {
      const { session, revision } = (await ctx.run('query', { target: { kind: 'project' } })).data;
      const started = (await ctx.run('rehearsal', { session, action: { kind: 'start', goal: '素材时长核验', expectedRevision: revision,
        shotIds: [ctx.shot1.id], variants: [{ label: '视觉候选', operations: [{ name: 'layer.keyframe', shotId: ctx.shot1.id,
          layerId: ctx.propLayerId, edit: { kind: 'upsert', timeMs: 708, values: { 'transform.offsetX': 460 } } }] }] } })).data;
      const jobId = randomUUID();
      expect((await ctx.run('rehearsal', { session, action: { kind: 'observe', setId: started.setId, shotId: ctx.shot1.id,
        jobId, expectedRevision: revision, candidateIds: [started.setId],
        continuous: { editorialSequenceId: ctx.sequenceId, editorialOccurrenceId: ctx.occ3, startFrame: 0, endFrame: 119, previewInitialPlayback: true },
        output: { width: 2, height: 2 } } })).ok).toBe(true);
      await ctx.whenSettled(jobId);
      return (await ctx.run('job.status', { jobId })).data;
    };
    const baseline = await observe();
    expect(baseline.status).toBe('completed');
    expect(baseline.candidates[0].audioPath).toBeTruthy();
    const before = editorProjectStore.getSnapshot()!.project;
    editorProjectStore.updateProject(ProjectSchema.parse({ ...before,
      assets: before.assets.map(asset => asset.id === assetId ? { ...asset, durationMs: undefined } : asset),
    }), '素材时长不可核验');
    const rejected = await observe();
    expect(rejected.candidates[0].completedFrames).toBe(120);
    expect(rejected.candidates[0].audioPath).toBeUndefined();
    expect(rejected.progress.soundtrackStages).toMatchObject([{ outcome: 'unavailable' }, { outcome: 'unavailable' }]);
  } finally { await ctx.cleanup(); }
}, 30_000);

it('matches an independent full recompute for the original #2022 375/708/958 ms linear keyframe interval and preserves cuts', async () => {
  const ctx = await setupComplexEditorialFixture({
    propKeys: [
      { timeMs: 0, value: 0, interpolationToNext: 'linear' },
      { timeMs: 375, value: 341, interpolationToNext: 'linear' },
      { timeMs: 708, value: 341, interpolationToNext: 'linear' },
      { timeMs: 958, value: 378, interpolationToNext: 'linear' },
    ],
  });
  try {
    const { run, session, start, cand440, shot1, propLayerId, renderedTimes, observe, renderStandalone, readPixel } = ctx;
    const ops460 = [{
      name: 'layer.keyframe', shotId: shot1.id, layerId: propLayerId,
      edit: { kind: 'upsert', timeMs: 708, values: { 'transform.offsetX': 460 } },
    }];
    const cand460 = (await run('rehearsal', {
      session, action: { kind: 'derive', setId: start.setId, variant: { label: '麻袋460', operations: ops460 } },
    })).data.candidate.id;

    // 341 -> 440 -> repeat -> 460
    const j1 = await observe(cand440);
    const j1Rendered = [...renderedTimes];
    expect(j1.status).toBe('completed');

    const j2 = await observe(cand440);
    expect(j2.status).toBe('completed');
    expect(j2.candidates[0].pictureFrames).toEqual({ reused: 120, freshlyCaptured: 0 });
    expect(j2.candidates[1].pictureFrames).toEqual({ reused: 120, freshlyCaptured: 0 });
    expect(renderedTimes).toEqual([]);

    const j3 = await observe(cand460);
    expect(j3.status).toBe('completed');
    const j3Rendered = [...renderedTimes];

    // Independent full renders of Original and Candidate 460 establish the exact changed frame set
    // (run after session observes because module-scoped rehearsal sets reset on a new session).
    const fullOrig = await renderStandalone(null);
    const full460 = await renderStandalone(ops460);
    const expectedChanged: number[] = [];
    for (let i = 0; i < 120; i++) {
      if (!fullOrig.bytes[i]!.equals(full460.bytes[i]!)) expectedChanged.push(i);
    }
    expect(expectedChanged.length).toBeGreaterThan(5);
    expect(expectedChanged).toContain(89);
    expect(expectedChanged).not.toContain(17);

    expect(j1.candidates[0].pictureFrames).toEqual({ reused: 48, freshlyCaptured: 72 });
    expect(j1.candidates[1].pictureFrames).toEqual({ reused: 120 - expectedChanged.length, freshlyCaptured: expectedChanged.length });
    expect(j1Rendered.slice(72).map(t => Math.round(t * 24 / 1000))).toEqual(expectedChanged);
    expect(j3.candidates[0].pictureFrames).toEqual({ reused: 120, freshlyCaptured: 0 });
    expect(j3.candidates[1].pictureFrames).toEqual({ reused: 120 - expectedChanged.length, freshlyCaptured: expectedChanged.length });
    expect(j3Rendered.map(t => Math.round(t * 24 / 1000))).toEqual(expectedChanged);

    for (let i = 0; i < 120; i++) {
      expect(await readFile(j3.candidates[1].frames[i].path)).toEqual(full460.bytes[i]);
    }
    // Check F17 (unchanged occ1), F89 (updated occ3), and cuts F47/48 and F71/72.
    expect((await readPixel(j3.candidates[1].frames[17].path))[0]).toBe((800 + 341) & 0xff);
    expect((await readPixel(j3.candidates[1].frames[89].path))[0]).toBe((800 + 460) & 0xff);
    for (const cutFrame of [47, 48, 71, 72]) {
      expect(await readFile(j3.candidates[0].frames[cutFrame].path)).toEqual(fullOrig.bytes[cutFrame]);
      expect(await readFile(j3.candidates[1].frames[cutFrame].path)).toEqual(full460.bytes[cutFrame]);
    }
  } finally {
    await ctx.cleanup();
  }
}, 60_000);

it('reuses unchanged occurrences under empty subtitleCues: [] and partial subtitle gaps without leaking native subtitles', async () => {
  for (const scenario of [
    { name: 'empty', cues: [], check: [{ frame: 0, mode: 1 }, { frame: 30, mode: 1 }, { frame: 60, mode: 1 }, { frame: 89, mode: 1 }] },
    { name: 'partial', cues: [{ id: randomUUID(), text: '开场字幕', startMs: 0, endMs: 1000, styleId: IDS.subtitle }],
      check: [{ frame: 0, mode: 2 }, { frame: 23, mode: 2 }, { frame: 24, mode: 1 }, { frame: 60, mode: 1 }, { frame: 89, mode: 1 }] },
  ]) {
    const ctx = await setupComplexEditorialFixture({ subtitleCues: scenario.cues, encodeCaptionState: true });
    try {
      const { run, session, start, cand440, shot1, propLayerId, renderedTimes, observe, renderStandalone, readPixel } = ctx;
      const ops460 = [{
        name: 'layer.keyframe', shotId: shot1.id, layerId: propLayerId,
        edit: { kind: 'upsert', timeMs: 708, values: { 'transform.offsetX': 460 } },
      }];
      const cand460 = (await run('rehearsal', {
        session, action: { kind: 'derive', setId: start.setId, variant: { label: `字幕${scenario.name}-460`, operations: ops460 } },
      })).data.candidate.id;
      const j1 = await observe(cand440);
      expect(j1.status).toBe('completed');
      expect(j1.candidates[0].pictureFrames).toEqual(
        scenario.name === 'empty' ? { reused: 48, freshlyCaptured: 72 } : { reused: 24, freshlyCaptured: 96 },
      );
      // occ1 (F0–47) and occ2 (F48–71) plus unchanged occ3 frames must reuse even with subtitleCues: [] or gaps!
      expect(j1.candidates[1].pictureFrames).toEqual({ reused: 115, freshlyCaptured: 5 });

      const j2 = await observe(cand460);
      expect(j2.status).toBe('completed');
      expect(j2.candidates[0].pictureFrames).toEqual({ reused: 120, freshlyCaptured: 0 });
      expect(j2.candidates[1].pictureFrames).toEqual({ reused: 115, freshlyCaptured: 5 });
      expect(renderedTimes.map(t => Math.round(t * 24 / 1000))).toEqual([87, 88, 89, 90, 91]);

      const full460 = await renderStandalone(ops460);
      for (let i = 0; i < 120; i++) {
        expect(await readFile(j2.candidates[1].frames[i].path)).toEqual(full460.bytes[i]);
      }
      for (const item of scenario.check) {
        const px = await readPixel(j2.candidates[1].frames[item.frame].path);
        expect(px[4], `${scenario.name} F${item.frame}`).toBe(item.mode);
      }

      // Switching subtitleCues (empty -> undefined native, or cue A -> cue B) inside the same
      // observation instance must never borrow frames across differing subtitle states.
      const nextSequenceCues = scenario.name === 'empty'
        ? undefined
        : [{ id: scenario.cues[0]!.id, text: '修改后字幕', startMs: 0, endMs: 1000, styleId: IDS.subtitle }];
      const switchedProject = {
        ...ctx.project,
        editorialSequences: ctx.project.editorialSequences?.map(seq => seq.id !== ctx.sequenceId
          ? seq
          : { ...seq, subtitleCues: nextSequenceCues }),
      };
      editorProjectStore.open(ctx.root, switchedProject);
      const { session: nextSession, revision: nextRevision } = (await run('query', { target: { kind: 'project' } })).data;
      const nextStart = (await run('rehearsal', {
        session: nextSession, action: {
          kind: 'start', goal: '字幕状态切换不借错帧', expectedRevision: nextRevision, shotIds: [shot1.id, ctx.secondId],
          variants: [{ label: '麻袋460', operations: ops460 }],
        },
      })).data;
      renderedTimes.length = 0;
      const switchJobId = randomUUID();
      await run('rehearsal', {
        session: nextSession, action: {
          kind: 'observe', setId: nextStart.setId, shotId: shot1.id, jobId: switchJobId, expectedRevision: nextRevision,
          candidateIds: [nextStart.setId, nextStart.candidates[0].id],
          continuous: { editorialSequenceId: ctx.sequenceId, editorialOccurrenceId: ctx.occ3, startFrame: 0, endFrame: 119, previewInitialPlayback: true },
          output: { width: 2, height: 2 },
        },
      });
      await ctx.whenSettled(switchJobId);
      const jSwitch = (await run('job.status', { jobId: switchJobId })).data;
      expect(jSwitch.status).toBe('completed');
      expect(jSwitch.candidates[0].pictureFrames).toEqual(
        scenario.name === 'empty' ? { reused: 48, freshlyCaptured: 72 } : { reused: 24, freshlyCaptured: 96 },
      );
      const native = scenario.name === 'empty';
      const oldF0 = await readPixel(j2.candidates[1].frames[0].path);
      expect([...oldF0.slice(4, 6)]).toEqual(native ? [1, 0] : [2, 1]);
      expect(jSwitch.candidates).toHaveLength(2);
      for (const version of jSwitch.candidates) {
        const opening = await readPixel(version.frames[0].path);
        const gap = await readPixel(version.frames[24].path);
        expect([...opening.slice(4, 6)]).toEqual(native ? [0, 0] : [2, 2]);
        expect([...gap.slice(4, 6)]).toEqual(native ? [0, 0] : [1, 0]);
      }
    } finally {
      await ctx.cleanup();
    }
  }
}, 60_000);

// Tracks #2031: settled effectCue reuse, sound-only edits, marker retime, and undo.
it('reuses unchanged frames while retaining a settled effectCue, updates sound on volume edits, and tracks marker retimes and undo', async () => {
  const markerId = randomUUID();
  const cueId = randomUUID();
  const ctx = await setupComplexEditorialFixture({
    propKeys: [
      { timeMs: 0, value: 0, interpolationToNext: 'linear' },
      { timeMs: 375, value: 341, interpolationToNext: 'linear' },
      { timeMs: 708, value: 341, interpolationToNext: 'linear' },
      { timeMs: 958, value: 378, interpolationToNext: 'linear' },
      { timeMs: 1167, value: 378, interpolationToNext: 'linear' },
    ],
    customizeShot1: (ids, shot) => ({
      ...shot,
      timelineMarkers: [{ id: markerId, name: '麻袋砸门板', timeMs: 958 }],
      effectCues: [{
        id: cueId,
        name: '麻袋砸门板',
        driver: { kind: 'marker', id: markerId },
        lastDriverMs: 958,
        sourceLayerId: ids.propLayerId,
        layerIds: [ids.propLayerId],
        eventIds: [],
        audioClipIds: [ids.sfxClipId],
      }],
    }),
  });
  try {
    const { run, session, start, cand440, shot1, propLayerId, sfxClipId, renderedTimes, observe, renderStandalone, readPixel } = ctx;
    const ops460 = [{
      name: 'layer.keyframe', shotId: shot1.id, layerId: propLayerId,
      edit: { kind: 'upsert', timeMs: 708, values: { 'transform.offsetX': 460 } },
    }];
    const cand460 = (await run('rehearsal', {
      session, action: { kind: 'derive', setId: start.setId, variant: { label: '麻袋460', operations: ops460 } },
    })).data.candidate.id;

    const j1 = await observe(cand440);
    expect(j1.status).toBe('completed');
    const j2 = await observe(cand440);
    expect(j2.status).toBe('completed');
    expect(j2.candidates[0].pictureFrames).toEqual({ reused: 120, freshlyCaptured: 0 });
    expect(j2.candidates[1].pictureFrames).toEqual({ reused: 120, freshlyCaptured: 0 });
    expect(renderedTimes).toEqual([]);

    const j3 = await observe(cand460);
    expect(j3.status).toBe('completed');
    const j3Rendered = [...renderedTimes];

    // SFX volume-only edit reuses all 240 picture frames and produces a new soundtrack.
    const candSfx = (await run('rehearsal', {
      session, action: { kind: 'derive', setId: start.setId, variant: { label: '仅改音效音量', operations: [{
        name: 'audio.edit', shotId: shot1.id, clipId: sfxClipId, edit: { kind: 'volume', volume: 0.4 },
      }] } },
    })).data.candidate.id;
    const jSfx = await observe(candSfx);
    expect(jSfx.status).toBe('completed');
    expect(jSfx.candidates[0].pictureFrames).toEqual({ reused: 120, freshlyCaptured: 0 });
    expect(jSfx.candidates[1].pictureFrames).toEqual({ reused: 120, freshlyCaptured: 0 });
    expect(await readFile(jSfx.candidates[1].audioPath)).not.toEqual(await readFile(j1.candidates[1].audioPath));

    // Retiming the bound 958 ms marker shifts both the sack motion and the linked sound.
    const opsRetime = [{ name: 'effects.retime', shotId: shot1.id, cueId, targetTimeMs: 1083 }];
    const candRetime = (await run('rehearsal', {
      session, action: { kind: 'derive', setId: start.setId, variant: { label: '移标记1083', operations: opsRetime } },
    })).data.candidate.id;
    const jRetime = await observe(candRetime);
    expect(jRetime.status).toBe('completed');
    const jRetimeRendered = [...renderedTimes];
    // The second appearance starts at 3 s. The 500 ms thud moves 708 → 833 ms
    // within it. Compare actual samples, excluding WAV header metadata.
    const original = await readFile(j1.candidates[0].audioPath);
    const shifted = await readFile(jRetime.candidates[1].audioPath);
    const wave = readWaveMetadata(original)!;
    expect(readWaveMetadata(shifted)).toEqual(wave);
    const at = (ms: number) => wave.dataOffset! + Math.round(ms * wave.sampleRate / 1000) * wave.blockAlign;
    const sameAudio = (from: number, to: number) =>
      original.subarray(at(from), at(to)).equals(shifted.subarray(at(from), at(to)));
    expect(sameAudio(0, 3708)).toBe(true);
    expect(sameAudio(3708, 3709)).toBe(false);
    expect(sameAudio(4332, 4333)).toBe(false);
    expect(sameAudio(4333, 5000)).toBe(true);

    // Undo back to 958 ms restores both picture and sound equivalence with Original.
    const opsUndo = [{ name: 'effects.retime', shotId: shot1.id, cueId, targetTimeMs: 958 }];
    const candUndo = (await run('rehearsal', {
      session, action: { kind: 'derive', setId: start.setId, candidateId: candRetime, variant: { label: '撤回958', operations: opsUndo } },
    })).data.candidate.id;
    const jUndo = await observe(candUndo);
    expect(jUndo.status).toBe('completed');
    expect(await readFile(jUndo.candidates[1].audioPath)).toEqual(await readFile(j1.candidates[0].audioPath));

    // Independent full renders establish exact changed intervals without hardcoding frame numbers.
    const fullOrig = await renderStandalone(null);
    const full460 = await renderStandalone(ops460);
    const fullRetime = await renderStandalone(opsRetime);
    const expectedChanged460: number[] = [];
    const expectedChangedRetime: number[] = [];
    for (let i = 0; i < 120; i++) {
      if (!fullOrig.bytes[i]!.equals(full460.bytes[i]!)) expectedChanged460.push(i);
      if (!fullOrig.bytes[i]!.equals(fullRetime.bytes[i]!)) expectedChangedRetime.push(i);
    }
    expect(expectedChanged460).toContain(89);
    expect(expectedChanged460).not.toContain(17);
    expect(expectedChangedRetime.length).toBeGreaterThan(0);

    expect(j3.candidates[0].pictureFrames).toEqual({ reused: 120, freshlyCaptured: 0 });
    expect(j3.candidates[1].pictureFrames).toEqual({ reused: 120 - expectedChanged460.length, freshlyCaptured: expectedChanged460.length });
    expect(j3Rendered.map(t => Math.round(t * 24 / 1000))).toEqual(expectedChanged460);
    expect(jRetime.candidates[1].pictureFrames.reused).toBeGreaterThan(72);
    expect(jRetimeRendered.length).toBeGreaterThan(0);

    for (let i = 0; i < 120; i++) {
      expect(await readFile(j3.candidates[1].frames[i].path)).toEqual(full460.bytes[i]);
      expect(await readFile(jRetime.candidates[1].frames[i].path)).toEqual(fullRetime.bytes[i]);
      expect(await readFile(jUndo.candidates[1].frames[i].path)).toEqual(fullOrig.bytes[i]);
    }
    expect((await readPixel(j3.candidates[1].frames[17].path))[0]).toBe((800 + 341) & 0xff);
    expect((await readPixel(j3.candidates[1].frames[89].path))[0]).toBe((800 + 460) & 0xff);
    for (const cutFrame of [47, 48, 71, 72]) {
      expect(await readFile(j3.candidates[0].frames[cutFrame].path)).toEqual(fullOrig.bytes[cutFrame]);
      expect(await readFile(j3.candidates[1].frames[cutFrame].path)).toEqual(full460.bytes[cutFrame]);
    }
  } finally {
    await ctx.cleanup();
  }
}, 60_000);

// Tracks #2031: visual effectCue invalidation and conservative fallback for unsettled cues.
it('prevents stale frames when moving a visual effectCue and falls back conservatively for unsettled cues', async () => {
  const markerId = randomUUID();
  const cueId = randomUUID();
  const flashLayerId = randomUUID();
  const showFlashEventId = randomUUID();
  const hideFlashEventId = randomUUID();
  const ctx = await setupComplexEditorialFixture({
    encodeExtraLayerId: flashLayerId,
    customizeShot1: (ids, shot) => ({
      ...shot,
      layers: [
        ...shot.layers,
        {
          id: flashLayerId,
          name: '撞击闪光',
          anchor: 'center',
          locked: false,
          source: { kind: 'asset', assetId: ids.propAssetId },
          x: 640, y: 360, scaleX: 1, scaleY: 1, rotationDeg: 0, opacity: 1, visible: false, flipX: false, zIndex: 10,
        },
      ],
      timelineEvents: [
        ...shot.timelineEvents,
        { id: showFlashEventId, layerId: flashLayerId, startMs: 958, endMs: 958, type: 'visibility', visible: true },
        { id: hideFlashEventId, layerId: flashLayerId, startMs: 1125, endMs: 1125, type: 'visibility', visible: false },
      ],
      timelineMarkers: [{ id: markerId, name: '撞击闪光标记', timeMs: 958 }],
      effectCues: [{
        id: cueId,
        name: '撞击闪光联动',
        driver: { kind: 'marker', id: markerId },
        lastDriverMs: 958,
        sourceLayerId: ids.propLayerId,
        layerIds: [flashLayerId],
        eventIds: [showFlashEventId, hideFlashEventId],
        audioClipIds: [ids.sfxClipId],
      }],
    }),
  });
  try {
    const { run, session, start, shot1, renderedTimes, observe, renderStandalone, readPixel } = ctx;
    const opsMove = [{ name: 'effects.retime', shotId: shot1.id, cueId, targetTimeMs: 1208 }];
    const candMove = (await run('rehearsal', {
      session, action: { kind: 'derive', setId: start.setId, variant: { label: '移闪光1208', operations: opsMove } },
    })).data.candidate.id;

    const jMove = await observe(candMove);
    expect(jMove.status).toBe('completed');
    const fullOrig = await renderStandalone(null);
    const fullMove = await renderStandalone(opsMove);

    for (let i = 0; i < 120; i++) {
      expect(await readFile(jMove.candidates[1].frames[i].path)).toEqual(fullMove.bytes[i]);
    }
    // Old flash window (958 ms -> local frame 23 -> occ3 F95) must be cleared; new window (1208 ms -> local frame 29 -> occ3 F101) must show flash.
    expect((await readPixel(jMove.candidates[0].frames[95].path))[6]).toBe(100);
    expect((await readPixel(jMove.candidates[1].frames[95].path))[6]).toBe(0);
    expect((await readPixel(jMove.candidates[0].frames[101].path))[6]).toBe(0);
    expect((await readPixel(jMove.candidates[1].frames[101].path))[6]).toBe(100);
    // Unchanged frames outside old and new flash windows must stay reused.
    expect(jMove.candidates[1].pictureFrames.reused).toBeGreaterThan(100);

    // Moving the marker without settling lastDriverMs forces conservative full re-capture of occ3 (72/48).
    const unsettledProject = {
      ...ctx.project,
      shots: ctx.project.shots.map(shot => shot.id !== shot1.id ? shot : {
        ...shot,
        timelineMarkers: [{ id: markerId, name: '撞击闪光标记', timeMs: 1300 }],
      }),
    };
    editorProjectStore.open(ctx.root, unsettledProject);
    const { session: nextSession, revision: nextRevision } = (await run('query', { target: { kind: 'project' } })).data;
    const nextStart = (await run('rehearsal', {
      session: nextSession, action: {
        kind: 'start', goal: '未结算联动保守重画', expectedRevision: nextRevision, shotIds: [shot1.id, ctx.secondId],
        variants: [{ label: '微调460', operations: [{ name: 'layer.keyframe', shotId: shot1.id, layerId: ctx.propLayerId,
          edit: { kind: 'upsert', timeMs: 708, values: { 'transform.offsetX': 460 } } }] }],
      },
    })).data;
    renderedTimes.length = 0;
    const jobId = randomUUID();
    await run('rehearsal', {
      session: nextSession, action: {
        kind: 'observe', setId: nextStart.setId, shotId: shot1.id, jobId, expectedRevision: nextRevision,
        candidateIds: [nextStart.setId, nextStart.candidates[0].id],
        continuous: { editorialSequenceId: ctx.sequenceId, editorialOccurrenceId: ctx.occ3, startFrame: 0, endFrame: 119, previewInitialPlayback: true },
        output: { width: 2, height: 2 },
      },
    });
    await ctx.whenSettled(jobId);
    const jUnsettled = (await run('job.status', { jobId })).data;
    expect(jUnsettled.status).toBe('completed');
    expect(jUnsettled.candidates[1].pictureFrames).toEqual({ reused: 72, freshlyCaptured: 48 });
    expect(fullOrig.bytes[95]).not.toEqual(fullMove.bytes[95]);
  } finally {
    await ctx.cleanup();
  }
}, 60_000);

it('retains a verified native contour through the original occurrence ReviewMark command, never a caller-supplied approval', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-occ-mark-proof-'));
  const root = path.join(directory, 'story.pandastage');
  const base = buildProject(), frontId = randomUUID(), sequenceId = randomUUID(), first = randomUUID(), second = randomUUID();
  const red = [220, 10, 10, 255], blue = [10, 10, 220, 255];
  const back = encodeRgbaPng({ width: 4, height: 4, data: Uint8Array.from(Array.from({ length: 16 }, () => red).flat()) });
  const front = encodeRgbaPng({ width: 4, height: 4, data: Uint8Array.from(Array.from({ length: 16 }, (_, i) => i ? blue : [0, 0, 0, 0]).flat()) });
  const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
  const source = base.assets.find(asset => asset.id === IDS.assetBg)!;
  const markId = randomUUID(), handMarkId = randomUUID();
  const project = ProjectSchema.parse({ ...base, characters: [], voiceProfiles: [],
    assets: [{ ...source, relativePath: 'assets/back.png', width: 4, height: 4, sha256: hash(back) },
      { ...source, id: frontId, relativePath: 'assets/front.png', width: 4, height: 4, sha256: hash(front) }],
    shots: [{ ...base.shots[0]!, backgroundLayerId: null, dialogues: [], audioClips: [], timelineEvents: [],
      layers: [{ ...base.shots[0]!.layers[0]!, x: 102, y: 102 },
        { ...base.shots[0]!.layers[1]!, x: 102, y: 102, source: { kind: 'asset', assetId: frontId } }],
      reviewMarks: [{ id: markId, tool: 'box', timeMs: 125, points: [{ x: 100, y: 100 }, { x: 104, y: 104 }], camera: true,
        target: { layerId: IDS.layerBg, name: '背景', position: { x: 102, y: 102 } }, occurrence: { sequenceId, occurrenceId: second } },
      { id: handMarkId, tool: 'box', timeMs: 125, points: [{ x: 100, y: 100 }, { x: 101, y: 101 }], camera: true,
        target: { layerId: IDS.layerBg, name: '手部', position: { x: 102, y: 102 } }, occurrence: { sequenceId, occurrenceId: second } }] }],
    activeEditorialSequenceId: sequenceId, editorialSequences: [{ id: sequenceId, name: '重复出场', occurrences: [first, second].map(id =>
      ({ id, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1000 })) }],
  });
  await mkdir(path.join(root, 'assets'), { recursive: true });
  await writeFile(path.join(root, 'assets/back.png'), back); await writeFile(path.join(root, 'assets/front.png'), front);
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const senderFrame = { routingId: 4 };
  const sender = { id: 12, mainFrame: senderFrame, isLoadingMainFrame: () => false, send: (_channel: string, raw: unknown) => {
    const request = DesktopAutomationRendererRequestSchema.parse(raw);
    const result = executeDesktopAutomation(request, () => false);
    if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
      hasProject: true, dirty: false, paused: false, busy: false, navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true,
    };
    ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
  } };
  const rgba = new Uint8Array(project.width * project.height * 4);
  for (let y = 100; y < 104; y++) for (let x = 100; x < 104; x++)
    rgba.set(x === 100 && y === 100 ? red : blue, (y * project.width + x) * 4);
  const png = Uint8Array.from(encodeRgbaPng({ width: project.width, height: project.height, data: rgba }));
  const renderer: FrameRenderer = {
    loadProbe: async () => { throw Error('Expected formal capture'); },
    loadFormal: async request => ({ jobId: request.jobId, acknowledged: true }),
    renderFrame: async request => ({ ...request, width: project.width, height: project.height, pngBytes: png }),
    cancelJob: () => true,
  };
  const service = new ExportService(renderer, new FileSystemService(directory), new FFmpegAdapter({
    ffmpegPath: process.env.PANDA_STAGE_FFMPEG_PATH ?? (process.platform === 'win32'
      ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe') : 'ffmpeg'),
    ffprobePath: process.env.PANDA_STAGE_FFPROBE_PATH ?? (process.platform === 'win32'
      ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe') : 'ffprobe'),
  }));
  editorProjectStore.open(root, project);
  const observation = createDesktopFrameObservationJobs(service, candidateRoot => {
    const current = editorProjectStore.getSnapshot();
    return current && candidateRoot === root ? { ...current, openInstanceId: editorProjectStore.getProjectInstanceId() } : null;
  }, directory);
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, cliFile: 'panda-live.cjs',
    userData: directory, appVersion: 'test', frameObservation: observation,
    getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
  try {
    const sessionFile = (await readdir(directory)).find(name => name.startsWith('desktop-automation-'))!;
    const run = await desktopAutomationSocket(path.join(directory, sessionFile));
    const { session, revision } = (await run('query', { target: { kind: 'project' } })).data;
    const started = (await run('rehearsal', { session, action: { kind: 'start', goal: '核对留档', expectedRevision: revision,
      shotIds: [IDS.shot], variants: [{ label: '另版', operations: [{ name: 'layer.keyframe', shotId: IDS.shot, layerId: IDS.layerAsset,
        edit: { kind: 'upsert', timeMs: 0, values: { 'transform.offsetX': 4 } } }] }] } })).data;
    // Output F25 maps to 41ms in the source (its nearest native mark is at 42ms).
    // Contour evidence remains useful, but cannot be attached to a different instant.
    for (const regionKind of ['eye', 'hand'] as const) {
      const offGridJob = randomUUID();
      await run('rehearsal', { session, action: { kind: 'observe', setId: started.setId, shotId: IDS.shot, jobId: offGridJob,
        expectedRevision: revision, candidateIds: [started.setId], output: { width: project.width, height: project.height },
        continuous: { editorialSequenceId: sequenceId, editorialOccurrenceId: second, startFrame: 25, endFrame: 25, priorityFrames: [25],
          audit: { eyeOcclusion: { occluderLayerId: IDS.layerAsset, subjectLayerId: IDS.layerBg, regionKind,
            eyeRegion: { x: 100, y: 100, width: regionKind === 'eye' ? 4 : 1, height: regionKind === 'eye' ? 4 : 1 } } } } } });
      await observation.whenSettled(offGridJob);
      const offGrid = (await run('job.status', { jobId: offGridJob })).data;
      expect(offGrid.candidates[0].audit.performanceReview.eye.contourSamples).toMatchObject([{
        frame: 25, timeMs: 1041, pngSha256: hash(png), nativeMarkClock: 'off-grid',
        coveredPixels: regionKind === 'eye' ? 15 : 0, exposedPixels: 1, unknownPixels: 0,
      }]);
      await expect(run('review.mark.occlusion-note', { session, expectedRevision: revision, shotId: IDS.shot,
        markId: regionKind === 'eye' ? markId : handMarkId, confirm: true,
        ...(regionKind === 'hand' && { purpose: 'visible-hand' }),
        observation: { jobId: offGridJob, candidateId: started.setId, candidateVersion: offGrid.candidates[0].version, frameIndex: 25 },
      })).rejects.toThrow('未与原生批注帧对齐');
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    }
    const jobId = randomUUID();
    await run('rehearsal', { session, action: { kind: 'observe', setId: started.setId, shotId: IDS.shot, jobId, expectedRevision: revision,
      candidateIds: [started.setId], output: { width: project.width, height: project.height },
      continuous: { editorialSequenceId: sequenceId, editorialOccurrenceId: second, startFrame: 27, endFrame: 27, priorityFrames: [27],
        audit: { eyeOcclusion: { occluderLayerId: IDS.layerAsset, subjectLayerId: IDS.layerBg,
          eyeRegion: { x: 100, y: 100, width: 4, height: 4 } } } } } });
    await observation.whenSettled(jobId);
    const receipt = (await run('job.status', { jobId })).data;
    expect(receipt.candidates[0].audit.performanceReview.eye.contourSamples).toMatchObject([
      { frame: 27, coveredPixels: 15, exposedPixels: 1, unknownPixels: 0, pngSha256: hash(png), nativeMarkClock: 'exact' },
    ]);
    const request = { session, expectedRevision: revision, shotId: IDS.shot, markId, confirm: true,
      observation: { jobId, candidateId: started.setId, candidateVersion: receipt.candidates[0].version, frameIndex: 27 } };
    await expect(run('review.mark.occlusion-note', { ...request, observation: { ...request.observation, frameIndex: 26 } })).rejects.toThrow();
    await expect(run('review.mark.occlusion-note', { ...request, observation: { ...request.observation, candidateId: started.candidates[0].id } })).rejects.toThrow();
    const saved = await run('review.mark.occlusion-note', request);
    expect(saved.data.mark.intentionalOcclusion[0].retainedPicture).toMatchObject({ jobId, candidateId: started.setId, candidateVersion: receipt.candidates[0].version, frame: 27,
      pngSha256: hash(png), occurrenceId: second, timeMs: 1125, sourceTimeMs: 125 });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.reviewMarks![0]!.intentionalOcclusion).toBeUndefined();
    const fresh = (await run('query', { target: { kind: 'project' } })).data;
    const hands = (await run('rehearsal', { session: fresh.session, action: { kind: 'start', goal: '可见手框', expectedRevision: fresh.revision,
      shotIds: [IDS.shot], variants: [{ label: '另版', operations: [{ name: 'layer.keyframe', shotId: IDS.shot, layerId: IDS.layerAsset,
        edit: { kind: 'upsert', timeMs: 0, values: { 'transform.offsetX': 4 } } }] }] } })).data;
    const handJob = randomUUID();
    await run('rehearsal', { session: fresh.session, action: { kind: 'observe', setId: hands.setId, shotId: IDS.shot, jobId: handJob,
      expectedRevision: fresh.revision, candidateIds: [hands.setId], output: { width: project.width, height: project.height },
      continuous: { editorialSequenceId: sequenceId, editorialOccurrenceId: second, startFrame: 27, endFrame: 27, priorityFrames: [27],
        audit: { eyeOcclusion: { occluderLayerId: IDS.layerAsset, subjectLayerId: IDS.layerBg, regionKind: 'hand',
          eyeRegion: { x: 100, y: 100, width: 1, height: 1 } } } } } });
    await observation.whenSettled(handJob);
    const handReceipt = (await run('job.status', { jobId: handJob })).data;
    expect(handReceipt.candidates[0].audit.performanceReview.eye.contourSamples).toMatchObject([{ exposedPixels: 1, coveredPixels: 0, unknownPixels: 0, nativeMarkClock: 'exact' }]);
    const handRequest = { session: fresh.session, expectedRevision: fresh.revision, shotId: IDS.shot, markId: handMarkId,
      confirm: true, purpose: 'visible-hand' };
    await expect(run('review.mark.occlusion-note', handRequest)).rejects.toThrow();
    const handSaved = await run('review.mark.occlusion-note', { ...handRequest, observation: { jobId: handJob, candidateId: hands.setId,
      candidateVersion: handReceipt.candidates[0].version, frameIndex: 27 } });
    expect(handSaved.data.mark.visibleHand.retainedPicture).toMatchObject({ regionKind: 'hand', exposedPixels: 1, pngSha256: hash(png) });
    expect(handSaved.data.mark.intentionalOcclusion).toBeUndefined();

    // A direct problem annotation uses the actual original frame without a
    // caller-provided mark or a false acceptance. Reopening the observation
    // after intentional acknowledgement suppresses only the matching frame.
    async function observeMouth() {
      const state = (await run('query', { target: { kind: 'project' } })).data;
      const rehearsal = (await run('rehearsal', { session: state.session, action: { kind: 'start', goal: '原框返修',
        expectedRevision: state.revision, shotIds: [IDS.shot], variants: [{ label: '另一版', operations: [{ name: 'layer.keyframe',
          shotId: IDS.shot, layerId: IDS.layerAsset, edit: { kind: 'upsert', timeMs: 0, values: { 'transform.offsetX': 4 } } }] }] } })).data;
      const job = randomUUID();
      await run('rehearsal', { session: state.session, action: { kind: 'observe', setId: rehearsal.setId, shotId: IDS.shot, jobId: job,
        expectedRevision: state.revision, candidateIds: [rehearsal.setId], output: { width: project.width, height: project.height },
        continuous: { editorialSequenceId: sequenceId, editorialOccurrenceId: second, startFrame: 27, endFrame: 30, priorityFrames: [27],
          audit: { eyeOcclusion: { occluderLayerId: IDS.layerAsset, subjectLayerId: IDS.layerBg, regionKind: 'mouth',
            eyeRegion: { x: 100, y: 100, width: 4, height: 4 } } } } } });
      await observation.whenSettled(job);
      const receipt = (await run('job.status', { jobId: job })).data.candidates[0];
      return { eye: receipt.audit.performanceReview.eye, request: { session: state.session, expectedRevision: state.revision,
        shotId: IDS.shot, confirm: true, observation: { jobId: job, candidateId: rehearsal.setId, candidateVersion: receipt.version, frameIndex: 27 } } };
    }
    const problemReview = await observeMouth();
    const problem = await run('review.mark.occlusion-note', { ...problemReview.request, purpose: 'problem' });
    expect(problem.data.mark.retainedProblem.retainedPicture).toMatchObject({ regionKind: 'mouth', occurrenceId: second, frame: 27 });
    expect(problem.data.mark.intentionalOcclusion).toBeUndefined();
    expect(problem.data.pictureLocation).toMatchObject({ occurrenceId: second, frame: 27, sourceTimeMs: 125, sourceEditable: false });
    await expect(run('review.mark.occlusion-note', { ...problemReview.request, purpose: 'problem' })).rejects.toThrow();
    const intentionReview = await observeMouth();
    await run('review.mark.occlusion-note', { ...intentionReview.request, markId: problem.data.markId });
    const confirmed = await observeMouth();
    expect(confirmed.eye.intentionalOcclusionFrames).toEqual([27]);
    expect(confirmed.eye.contourSamples).toEqual(expect.arrayContaining([expect.objectContaining({ frame: 27, coveredPixels: 15 })]));
    expect(confirmed.eye.suspiciousRanges).toMatchObject([{ peakFrame: 29 }, { peakFrame: 30 }]);
    expect(confirmed.eye.peak?.frame).toBe(29);
    expect(confirmed.eye.peakPictureFrames.map((row: { frame: number }) => row.frame)).toEqual([29, 28, 30]);
    // F30 was retained but is outside the measured three contour samples.
    // It remains a valid problem reference, with unknown pixels and no proof
    // of intentional occlusion or independent source editing.
    const unknownRequest = { ...confirmed.request, observation: { ...confirmed.request.observation, frameIndex: 30 } };
    await expect(run('review.mark.occlusion-note', { ...unknownRequest, markId })).rejects.toThrow();
    const unknown = await run('review.mark.occlusion-note', { ...unknownRequest, purpose: 'problem' });
    expect(unknown.data.mark.retainedProblem.retainedPicture).toMatchObject({ frame: 30, unknownPixels: 16, coveredPixels: 0 });
    expect(unknown.data.mark.intentionalOcclusion).toBeUndefined();


  } finally { observation.cancelActiveCapture(); close(); editorProjectStore.clear(); await rm(directory, { recursive: true, force: true }); }
}, 20_000);

it('publishes one explicit F86–97 beat window for both mapped occurrence sounds and retains the full context', async () => {
  const cueId = randomUUID(), markerId = randomUUID();
  const ctx = await setupComplexEditorialFixture({ customizeShot1: (ids, shot) => ({ ...shot,
    audioClips: shot.audioClips.map(clip => clip.id === ids.sfxClipId ? { ...clip, startMs: 838, endMs: 1078, syncPointSourceMs: 120 } : clip),
    timelineMarkers: [{ id: markerId, name: '接点', timeMs: 958 }],
    effectCues: [{ id: cueId, name: '接点', driver: { kind: 'marker', id: markerId }, lastDriverMs: 958,
      layerIds: [], eventIds: [], audioClipIds: [ids.sfxClipId] }],
  }) });
  try {
    const { run, session, start, shot1, sfxClipId, sequenceId, occ3, whenSettled } = ctx;
    const { revision } = (await run('query', { target: { kind: 'project' } })).data;
    const early = (await run('rehearsal', { session, action: { kind: 'derive', setId: start.setId,
      variant: { label: '提前3帧', operations: [{ name: 'audio.edit', shotId: shot1.id, clipId: sfxClipId,
        edit: { kind: 'move', startMs: 713 } }] } } })).data.candidate.id;
    const jobId = randomUUID();
    const continuous = { editorialSequenceId: sequenceId, editorialOccurrenceId: occ3, startFrame: 0, endFrame: 119,
      priorityFrames: [89, 88, 90], previewInitialPlayback: 'target', beatAnchor: { cueId, clipId: sfxClipId } };
    const action = { kind: 'observe', setId: start.setId, shotId: shot1.id, jobId, expectedRevision: revision,
      candidateIds: [start.setId, early], output: { width: 2, height: 2 }, continuous };
    expect((await run('rehearsal', { session, action })).ok).toBe(true);
    await whenSettled(jobId);
    const status = (await run('job.status', { jobId })).data;
    expect(status).toMatchObject({ status: 'completed', priorityFramesReady: true, playbackAvailable: true,
      prefixPlaybackFrames: Array.from({ length: 12 }, (_, index) => 86 + index),
      beatPreview: { status: 'available', startFrame: 86, endFrame: 97, lanes: [
        { onsetMs: 3958, tailEndMs: 4078, sound: 'scheduled' }, { onsetMs: 3833, tailEndMs: 3953, sound: 'scheduled' },
      ] }, progress: { targetReadableMs: expect.any(Number), openingPicturesReadableMs: expect.any(Number),
        openingSoundReadyMs: expect.any(Number), firstPlayableMs: expect.any(Number), fullReadyMs: expect.any(Number),
        lanes: [
          { candidateId: start.setId, targetPngReadableMs: expect.any(Number), openingSoundReadyMs: expect.any(Number), openingSound: 'verified-waveform' },
          { candidateId: early, targetPngReadableMs: expect.any(Number), openingSoundReadyMs: expect.any(Number), openingSound: 'verified-waveform' },
        ], clientPresentation: 'not-observed-by-main' }, candidates: [{ completedFrames: 120 }, { completedFrames: 120 }] });
    // The real formal job receipts distinguish snapshot preparation from
    // per-segment renderer/output leases: each fresh candidate freezes once,
    // then each capture has its own job. No weaker pixel or audio acceptance.
    const pictureJobs = ctx.pictureJobs();
    expect(pictureJobs.length).toBeGreaterThan(2);
    expect(pictureJobs.every(job => job?.status === 'completed')).toBe(true);
    // The other lane is pure-audio and uses the same qualified picture.
    expect(new Set(pictureJobs.map(job => job?.jobId)).size).toBe(pictureJobs.length);
    expect(new Set(pictureJobs.map(job => job?.snapshotId)).size).toBe(1);
    expect(status.progress.pictureStages.reduce((sum: number, row: { frozenBuilds?: number }) => sum + (row.frozenBuilds ?? 0), 0)).toBe(1);
    expect(status.progress.pictureStages.reduce((sum: number, row: { frozenReuses?: number }) => sum + (row.frozenReuses ?? 0), 0)).toBe(pictureJobs.length - 1);
    expect(status.progress.openingPicturesReadableMs).toBeGreaterThanOrEqual(status.progress.targetReadableMs);
    expect(status.progress.openingSoundReadyMs).toBeGreaterThanOrEqual(status.progress.openingPicturesReadableMs);
    expect(status.progress.firstPlayableMs).toBeGreaterThanOrEqual(status.progress.openingSoundReadyMs);
    expect(status.progress.fullReadyMs).toBeGreaterThanOrEqual(status.progress.firstPlayableMs);
    const page = await readFile(status.prefixPlaybackPath, 'utf8');
    expect(page).toContain('"jobId":"'+jobId+'"');
    expect(page).toContain('"onsetOffsetMs":375');
    expect(page).toContain('"onsetOffsetMs":250');
    const tracks = [...page.matchAll(/"audioSrc":"([^"]+\.wav)"/gu)].map(match =>
      path.resolve(path.dirname(status.prefixPlaybackPath), decodeURIComponent(match[1]!)));
    expect(tracks).toHaveLength(2);
    for (const track of tracks) {
      const wave = readWaveMetadata(await readFile(track))!;
      expect(wave.dataBytes / wave.blockAlign).toBe(24000);
    }
    const priorMixCount = ctx.mix.mock.calls.length;
    const visualOnly = (await run('rehearsal', { session, action: { kind: 'derive', setId: start.setId,
      candidateId: early, variant: { label: '视觉微调460', operations: [{ name: 'layer.keyframe', shotId: shot1.id,
        layerId: ctx.propLayerId, edit: { kind: 'upsert', timeMs: 708, values: { 'transform.offsetX': 460 } } }] } } })).data.candidate.id;
    const visualJob = randomUUID(), beforeVisualJobs = ctx.pictureJobs().length;
    // Invalidate the renderer epoch so no donor picture job can be borrowed.
    // The admitted sound must not depend on that picture lease.
    ctx.changeVisualEpoch();
    expect((await run('rehearsal', { session, action: { ...action, jobId: visualJob,
      candidateIds: [start.setId, visualOnly] } })).ok).toBe(true);
    await whenSettled(visualJob);
    const visual = (await run('job.status', { jobId: visualJob })).data;
    expect(visual).toMatchObject({ status: 'completed', playbackAvailable: true,
      beatPreview: { status: 'available' },
      progress: { soundtrackStages: expect.arrayContaining([
        expect.objectContaining({ candidateId: visualOnly, stage: 'opening', outcome: 'reused' }),
        expect.objectContaining({ candidateId: visualOnly, stage: 'full', outcome: 'reused' }),
      ]) } });
    expect(ctx.mix.mock.calls.length).toBe(priorMixCount);
    expect(await readFile(visual.candidates[1].audioPath)).toEqual(await readFile(status.candidates[1].audioPath));
    const previousPictures = new Set(status.candidates.flatMap((row: { frames: { path: string }[] }) => row.frames.map(frame => frame.path)));
    expect(visual.candidates.every((row: { frames: { path: string }[] }) => row.frames.every(frame => !previousPictures.has(frame.path)))).toBe(true);
    expect(visual.candidates[1].pictureFrames.freshlyCaptured).toBeGreaterThan(0);
    const visualPictures = ctx.pictureJobs().slice(beforeVisualJobs);
    expect(visualPictures.length).toBeGreaterThan(2);
    expect(new Set(visualPictures.map(job => job?.jobId)).size).toBe(visualPictures.length);
    expect(new Set(visualPictures.map(job => job?.snapshotId)).size).toBe(2);
    expect(visual.progress.pictureStages.reduce((sum: number, row: { frozenBuilds?: number }) => sum + (row.frozenBuilds ?? 0), 0)).toBe(2);

    expect(visual.candidates[1].audioPath).toBe(status.candidates[1].audioPath);

    // Same picture identity, incompatible sound: actual gain change must mix
    // the affected lane only. A replacement of the retained WAV must also
    // lose its proof, even if the new source plan is otherwise unchanged.
    const changedGain = (await run('rehearsal', { session, action: { kind: 'derive', setId: start.setId,
      candidateId: early, variant: { label: '声音微调', operations: [{ name: 'audio.edit', shotId: shot1.id,
        clipId: sfxClipId, edit: { kind: 'volume', volume: 0.4 } }] } } })).data.candidate.id;
    const gainJob = randomUUID();
    expect((await run('rehearsal', { session, action: { ...action, jobId: gainJob,
      candidateIds: [start.setId, changedGain] } })).ok).toBe(true);
    await whenSettled(gainJob);
    const gain = (await run('job.status', { jobId: gainJob })).data;
    expect(gain).toMatchObject({ status: 'completed', playbackAvailable: true, progress: { soundtrackStages: expect.arrayContaining([
      expect.objectContaining({ candidateId: start.setId, stage: 'full', outcome: 'reused' }),
      expect.objectContaining({ candidateId: changedGain, stage: 'opening', outcome: 'mixed' }),
      expect.objectContaining({ candidateId: changedGain, stage: 'full', outcome: 'mixed' }),
    ]) } });
    expect(ctx.mix.mock.calls.length).toBe(priorMixCount + 2);
    expect(gain.candidates[1].pictureFrames.freshlyCaptured).toBe(0);
    expect(await readFile(gain.candidates[1].audioPath)).not.toEqual(await readFile(status.candidates[1].audioPath));
    const beforeRepair = await readFile(gain.candidates[1].audioPath);
    await writeFile(gain.candidates[1].audioPath, Buffer.from('altered waveform'));
    const repairedJob = randomUUID();
    expect((await run('rehearsal', { session, action: { ...action, jobId: repairedJob,
      candidateIds: [start.setId, changedGain] } })).ok).toBe(true);
    await whenSettled(repairedJob);
    const repaired = (await run('job.status', { jobId: repairedJob })).data;
    expect(repaired).toMatchObject({ status: 'completed', playbackAvailable: true, progress: { soundtrackStages: expect.arrayContaining([
      expect.objectContaining({ candidateId: changedGain, stage: 'opening', outcome: 'reused' }),
      expect.objectContaining({ candidateId: changedGain, stage: 'full', outcome: 'mixed' }),
    ]) } });
    expect(ctx.mix.mock.calls.length).toBe(priorMixCount + 3);
    expect(await readFile(repaired.candidates[1].audioPath)).toEqual(beforeRepair);
    const targetViewer = ctx.observation.playbackTail(repairedJob, ctx.root,
      session as Parameters<typeof ctx.observation.playbackTail>[2], revision, repaired.prefixPlaybackPath)!;
    expect(targetViewer.isCurrent?.()).toBe(true);
    expect(await targetViewer.verifyAudioSources?.()).toBe(true);
    const targetAsset = ctx.project.assets.find(asset => asset.id === shot1.audioClips.find(clip => clip.id === sfxClipId)!.assetId)!;
    const targetSourcePath = path.join(ctx.root, targetAsset.relativePath), originalSource = await readFile(targetSourcePath);
    const sameLengthReplacement = Buffer.from(originalSource);
    sameLengthReplacement.writeUInt8(sameLengthReplacement.readUInt8(sameLengthReplacement.length - 1) ^ 0xff, sameLengthReplacement.length - 1);
    await writeFile(targetSourcePath, sameLengthReplacement);
    expect(await targetViewer.verifyAudioSources?.()).toBe(false);
    await writeFile(targetSourcePath, originalSource);
    expect(await targetViewer.verifyAudioSources?.()).toBe(true);

    // If the declared context itself is the common beat window, the full
    // publication still measures the exact same artifact stages without a fake prefix.
    const fullJob = randomUUID();
    expect((await run('rehearsal', { session, action: { ...action, jobId: fullJob, continuous: {
      ...continuous, startFrame: 86, endFrame: 97,
    } } })).ok).toBe(true);
    await whenSettled(fullJob);
    const full = (await run('job.status', { jobId: fullJob })).data;
    expect(full).toMatchObject({ status: 'completed', playbackAvailable: true,
      beatPreview: { status: 'full-context', startFrame: 86, endFrame: 97 }, progress: {
        observationId: fullJob, openingPicturesReadableMs: expect.any(Number), openingSoundReadyMs: expect.any(Number),
        fullReadyMs: expect.any(Number), lanes: [{ openingSound: 'verified-waveform' }, { openingSound: 'verified-waveform' }],
      } });
    expect(full).not.toHaveProperty('prefixPlaybackFrames');
    const invalidJob = randomUUID();
    expect((await run('rehearsal', { session, action: { ...action, jobId: invalidJob, continuous: {
      ...continuous, startFrame: 83, endFrame: 94,
    } } })).ok).toBe(true);
    await whenSettled(invalidJob);
    const invalid = (await run('job.status', { jobId: invalidJob })).data;
    expect(invalid).toMatchObject({ status: 'completed', priorityFramesReady: true, playbackAvailable: true,
      beatPreview: { status: 'unavailable', reason: 'outside-context' } });
    expect(invalid).not.toHaveProperty('prefixPlaybackFrames');
    expect(invalid.progress).not.toHaveProperty('openingSoundReadyMs');
    // Source bytes must still verify even when a retained WAV exists. The
    // fixture's declared identity remains unchanged while its file changes.
    const asset = ctx.project.assets.find(asset => asset.id === shot1.audioClips.find(clip => clip.id === sfxClipId)!.assetId)!;
    const viewer = ctx.observation.playbackTail(fullJob, ctx.root,
      session as Parameters<typeof ctx.observation.playbackTail>[2], revision, full.playbackPath)!;
    expect(viewer.isCurrent?.()).toBe(true);
    expect(await viewer.verifyAudioSources?.()).toBe(true);
    // Mutate the original without changing revision, retained WAV, or even the
    // source length. A new open/replay of this existing observation fails.
    const sourcePath = path.join(ctx.root, asset.relativePath), changedSource = await readFile(sourcePath);
    changedSource.writeUInt8(changedSource.readUInt8(changedSource.length - 1) ^ 0xff, changedSource.length - 1);
    await writeFile(sourcePath, changedSource);
    expect(viewer.isCurrent?.()).toBe(true); // retained artifact identity alone was insufficient
    expect(await viewer.verifyAudioSources?.()).toBe(false);
    expect(editorProjectStore.getSnapshot()?.revision).toBe(revision);
    await writeFile(sourcePath, Buffer.from('source replaced'));
    const missingSourceJob = randomUUID();
    expect((await run('rehearsal', { session, action: { ...action, jobId: missingSourceJob,
      candidateIds: [start.setId, changedGain] } })).ok).toBe(true);
    await whenSettled(missingSourceJob);
    const missingSource = (await run('job.status', { jobId: missingSourceJob })).data;
    expect(missingSource.beatPreview).toMatchObject({ status: 'unavailable', reason: 'sound-unavailable' });
    expect(missingSource.progress.soundtrackStages).toEqual(expect.arrayContaining([
      expect.objectContaining({ candidateId: changedGain, stage: 'opening', outcome: 'unavailable' }),
    ]));
    expect(missingSource.progress.soundtrackStages.every((row: { outcome: string }) => row.outcome !== 'reused')).toBe(true);
    expect(editorProjectStore.getSnapshot()?.revision).toBe(revision);
  } finally { await ctx.cleanup(); }
}, 30_000);

it('invalidates a staged freeze when its actual same-path image changes after target capture and cleans its native leases', async () => {
  const ctx = await setupComplexEditorialFixture();
  try {
    const { run, session, start, sequenceId, occ3, shot1, root, observation, whenSettled } = ctx;
    const { revision } = (await run('query', { target: { kind: 'project' } })).data;
    const prop = shot1.layers.find(layer => layer.id === ctx.propLayerId)!;
    if (prop.source.kind !== 'asset') throw new Error('The fixture must use an actual image.');
    const assetId = prop.source.assetId;
    const asset = ctx.project.assets.find(row => row.id === assetId)!;
    const file = path.join(root, asset.relativePath);
    const original = await readFile(file);
    // Actual on-disk bytes differ, not just a declared SHA or filename.
    const replacement = Buffer.from(original);
    replacement[replacement.length - 1] = replacement[replacement.length - 1]! ^ 0xff;
    let changed = false;
    ctx.setBeforeCapture(async time => {
      if (!changed && time !== 3708) {
        changed = true;
        await writeFile(file, replacement);
      }
    });
    const jobId = randomUUID();
    const action = { kind: 'observe', setId: start.setId, shotId: shot1.id, jobId, expectedRevision: revision,
      candidateIds: [start.setId, ctx.cand440], output: { width: 2, height: 2 },
      continuous: { editorialSequenceId: sequenceId, editorialOccurrenceId: occ3, startFrame: 0, endFrame: 119,
        priorityFrames: [89, 88, 90], previewInitialPlayback: 'target' } };
    expect((await run('rehearsal', { session, action })).ok).toBe(true);
    await whenSettled(jobId);
    expect(changed).toBe(true);
    const status = (await run('job.status', { jobId })).data;
    expect(status).toMatchObject({ status: 'failed', priorityFramesReady: false, playbackAvailable: false });
    expect((await observation.readPriorityFrame(jobId, root,
      session as Parameters<typeof observation.readPriorityFrame>[2], revision, 89)).ok).toBe(false);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    const snapshots = new Set(ctx.pictureJobs().flatMap(job => job?.snapshotId ? [job.snapshotId] : []));
    expect(snapshots.size).toBeGreaterThan(0);
    for (const id of snapshots) {
      await expect(stat(path.join(tmpdir(), 'panda-stage', 'export-preparations', id))).rejects.toMatchObject({ code: 'ENOENT' });
    }
  } finally { await ctx.cleanup(); }
}, 30_000);

it('keeps the exact F88–102 beat window and all 300ms of both mapped sound tails before completing the five-second context', async () => {
  const cueId = randomUUID(), markerId = randomUUID();
  const ctx = await setupComplexEditorialFixture({ customizeShot1: (ids, shot) => ({ ...shot,
    // Isolate the representative synthetic SFX waveform so the tail can be
    // measured, rather than confusing speech or ambience with its sound.
    audioClips: shot.audioClips.map(clip => clip.id === ids.sfxClipId
      ? { ...clip, startMs: 838, endMs: 1258, syncPointSourceMs: 120 }
      : { ...clip, muted: true }),
    timelineMarkers: [{ id: markerId, name: '接点', timeMs: 958 }],
    effectCues: [{ id: cueId, name: '接点', driver: { kind: 'marker', id: markerId }, lastDriverMs: 958,
      layerIds: [], eventIds: [], audioClipIds: [ids.sfxClipId] }],
  }) });
  try {
    const { run, session, start, shot1, sfxClipId, sequenceId, occ3, whenSettled } = ctx;
    const { revision } = (await run('query', { target: { kind: 'project' } })).data;
    const early = (await run('rehearsal', { session, action: { kind: 'derive', setId: start.setId,
      variant: { label: '提前3帧', operations: [{ name: 'audio.edit', shotId: shot1.id, clipId: sfxClipId,
        edit: { kind: 'move', startMs: 713 } }] } } })).data.candidate.id;
    const jobId = randomUUID();
    expect((await run('rehearsal', { session, action: {
      kind: 'observe', setId: start.setId, shotId: shot1.id, jobId, expectedRevision: revision,
      candidateIds: [start.setId, early], output: { width: 2, height: 2 },
      continuous: { editorialSequenceId: sequenceId, editorialOccurrenceId: occ3, startFrame: 0, endFrame: 119,
        priorityFrames: [89, 88, 90], previewInitialPlayback: 'target', beatAnchor: { cueId, clipId: sfxClipId, tailMs: 300 } },
    } })).ok).toBe(true);
    await whenSettled(jobId);
    const status = (await run('job.status', { jobId })).data;
    expect(status).toMatchObject({ status: 'completed', playbackAvailable: true, priorityFramesReady: true,
      prefixPlaybackFrames: Array.from({ length: 15 }, (_, index) => 88 + index),
      beatPreview: { status: 'available', startFrame: 88, endFrame: 102,
        lanes: [{ onsetMs: 3958, tailEndMs: 4258 }, { onsetMs: 3833, tailEndMs: 4133 }] },
      candidates: [{ completedFrames: 120 }, { completedFrames: 120 }] });
    const page = await readFile(status.prefixPlaybackPath, 'utf8');
    const tracks = [...page.matchAll(/"audioSrc":"([^"]+\.wav)"/gu)].map(match =>
      path.resolve(path.dirname(status.prefixPlaybackPath), decodeURIComponent(match[1]!)));
    expect(tracks).toHaveLength(2);
    const waves = await Promise.all(tracks.map(track => readFile(track)));
    const tailIsAudible = waves.map(bytes => {
      const meta = readWaveMetadata(bytes)!;
      expect(meta.dataBytes / meta.blockAlign).toBe(30000);
      // F88 begins at 3666ms. Probe 4200–4230ms, after the early
      // version's tail but inside the actual original 300ms tail.
      const left = meta.dataOffset! + (4200 - 3666) * 48 * meta.blockAlign;
      const right = meta.dataOffset! + (4230 - 3666) * 48 * meta.blockAlign;
      return bytes.subarray(left, right).some(byte => byte !== 0);
    });
    expect(tailIsAudible).toEqual([true, false]);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  } finally { await ctx.cleanup(); }
}, 30_000);

it('rejects an all-borrowed warm observation when a same-path image changes during new short-window audio mixing', async () => {
  const cueId = randomUUID(), markerId = randomUUID();
  const ctx = await setupComplexEditorialFixture({ customizeShot1: (ids, shot) => ({ ...shot,
    audioClips: shot.audioClips.map(clip => clip.id === ids.sfxClipId ? { ...clip, startMs: 838, endMs: 1078, syncPointSourceMs: 120 } : clip),
    timelineMarkers: [{ id: markerId, name: '接点', timeMs: 958 }],
    effectCues: [{ id: cueId, name: '接点', driver: { kind: 'marker', id: markerId }, lastDriverMs: 958,
      layerIds: [], eventIds: [], audioClipIds: [ids.sfxClipId] }],
  }) });
  try {
    const { run, session, start, shot1, sfxClipId, sequenceId, occ3, whenSettled, root, observation } = ctx;
    const { revision } = (await run('query', { target: { kind: 'project' } })).data;
    const continuous = { editorialSequenceId: sequenceId, editorialOccurrenceId: occ3, startFrame: 0, endFrame: 119,
      priorityFrames: [89, 88, 90], previewInitialPlayback: 'target', beatAnchor: { cueId, clipId: sfxClipId } };
    const gain = async (volume: number) => (await run('rehearsal', { session, action: { kind: 'derive', setId: start.setId,
      variant: { label: '响点音量', operations: [{ name: 'audio.edit', shotId: shot1.id, clipId: sfxClipId,
        edit: { kind: 'volume', volume } }] } } })).data.candidate.id;
    const first = await gain(0.5), firstJob = randomUUID();
    const action = { kind: 'observe', setId: start.setId, shotId: shot1.id, expectedRevision: revision,
      candidateIds: [start.setId, first], output: { width: 2, height: 2 }, continuous };
    expect((await run('rehearsal', { session, action: { ...action, jobId: firstJob } })).ok).toBe(true);
    await whenSettled(firstJob);
    expect((await run('job.status', { jobId: firstJob })).data).toMatchObject({ status: 'completed', playbackAvailable: true });
    const before = ctx.pictureJobs().length;
    const prop = shot1.layers.find(layer => layer.id === ctx.propLayerId)!;
    if (prop.source.kind !== 'asset') throw new Error('The fixture must use an actual image.');
    const assetId = prop.source.assetId;
    const asset = ctx.project.assets.find(row => row.id === assetId)!;
    const file = path.join(root, asset.relativePath), original = await readFile(file), replacement = Buffer.from(original);
    replacement[replacement.length - 1] = replacement[replacement.length - 1]! ^ 0xff;
    const second = await gain(0.25), secondJob = randomUUID();
    const reads = vi.spyOn(MainProjectAssetReader.prototype, 'read');
    onTestFinished(() => reads.mockRestore());
    let imageReadsBeforeEdit = -1;
    let changed = false;
    let ready: Awaited<ReturnType<typeof observation.readPriorityFrame>> | undefined;
    ctx.mix.mockImplementationOnce(async function (this: FFmpegAdapter, ...args) {
      ready = await observation.readPriorityFrame(secondJob, root,
        session as Parameters<typeof observation.readPriorityFrame>[2], revision, 89);
      imageReadsBeforeEdit = reads.mock.calls.filter(([, , asset]) => asset.kind === 'image').length;
      changed = true;
      await writeFile(file, replacement);
      return FFmpegAdapter.prototype.renderObservationSoundtrack.call(this, ...args);
    });
    expect((await run('rehearsal', { session, action: { ...action, jobId: secondJob,
      candidateIds: [start.setId, second] } })).ok).toBe(true);
    await whenSettled(secondJob);
    expect(changed).toBe(true);
    expect(ready?.ok).toBe(true); // the new target had genuinely been borrowed before the mutation
    expect(imageReadsBeforeEdit).toBe(0); // unchanged file identities do not need a second full read
    expect(ctx.pictureJobs().length).toBe(before); // all picture inputs were loans, not a fresh capture
    const status = (await run('job.status', { jobId: secondJob })).data;
    expect(status).toMatchObject({ status: 'failed', playbackAvailable: false, priorityFramesReady: false });
    expect(status).not.toHaveProperty('prefixPlaybackPath');
    expect((await observation.readPriorityFrame(secondJob, root,
      session as Parameters<typeof observation.readPriorityFrame>[2], revision, 89)).ok).toBe(false);

    // A new request after repair can still borrow the exact intact donor.
    // An identical byte rewrite during its next mix requires re-verification,
    // not a spurious picture redraw or collateral cancellation.
    await writeFile(file, original);
    expect((await run('job.status', { jobId: firstJob })).data).toMatchObject({ status: 'completed', playbackAvailable: true });
    const third = await gain(0.75), thirdJob = randomUUID();
    let identicalRewrite = false;
    ctx.mix.mockImplementationOnce(async function (this: FFmpegAdapter, ...args) {
      identicalRewrite = true;
      await writeFile(file, original);
      return FFmpegAdapter.prototype.renderObservationSoundtrack.call(this, ...args);
    });
    expect((await run('rehearsal', { session, action: { ...action, jobId: thirdJob,
      candidateIds: [start.setId, third] } })).ok).toBe(true);
    await whenSettled(thirdJob);
    expect(identicalRewrite).toBe(true);
    expect(reads.mock.calls.some(([, , asset]) => asset.id === assetId)).toBe(true);
    expect((await run('job.status', { jobId: thirdJob })).data).toMatchObject({ status: 'completed',
      playbackAvailable: true, priorityFramesReady: true });
    expect(ctx.pictureJobs().length).toBe(before);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  } finally { await ctx.cleanup(); }
}, 30_000);
