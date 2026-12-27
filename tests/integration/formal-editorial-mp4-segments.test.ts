import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { mapProjectTime } from '../../src/domain/selectors/projectTime';
import { editorialClock } from '../../src/domain/selectors/editorialClock';
import { bindEffectCue, setEffectMarker } from '../../src/domain/services/EffectCueService';
import { DEFAULT_PARTICLE_EMITTER } from '../../src/domain/models/particleEmitter';
import { sampleAttachedParticles } from '../../src/domain/particle-attachment';
import { planEditorialCueRetime, planOccurrenceSound } from '../../src/domain/services/EditorialCueRetimeService';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { sequenceSubtitleCaptions } from '../../src/domain/services/EditorialPresentationService';
import { shotTakeOverrides } from '../../src/domain/services/RehearsalChanges';
import { ExportService, type FrameRenderer } from '../../src/main/services/ExportService';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { FileSystemService } from '../../src/main/services/FileSystemService';
import { ExportVisualIntermediate } from '../../src/main/services/export-visual-intermediate';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { readSegmentSlots } from '../../src/main/services/export-cache-budget';
import { ExportPreparationService, type TrackedProjectSnapshot } from '../../src/main/services/ExportPreparationService';
import { NodeExportPreparationFileStore } from '../../src/main/services/ExportPreparationFileStore';
import { ProjectFileSystemService } from '../../src/main/services/ProjectFileSystemService';
import { ExportSegmentEvidenceSchema } from '../../src/shared/export-production-check';
import { iterateFormalProjectFrameSchedule, iterateScopedExportFrames } from '../../src/shared/export-types';
import type { ExportScope } from '../../src/shared/export-preparation-types';
import { DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../src/shared/export-output-profile';
import { buildProject, IDS } from '../unit/domain/testProject';

const run = promisify(execFile);
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

it('seals saved editorial still groups, reuses only verified cut slots and remixes the global audio', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-editorial-segments-'));
  vi.stubEnv('PANDA_STAGE_EXPORT_INDEPENDENT_MP4', '1');
  try {
    const windows = process.platform === 'win32';
    const executable = process.env.PANDA_STAGE_FFMPEG_PATH ?? (windows ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe') : 'ffmpeg');
    const ffmpegPath = path.isAbsolute(executable) ? executable : (await run('which', [executable])).stdout.trim();
    const ffprobePath = process.env.PANDA_STAGE_FFPROBE_PATH ?? (windows ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe') : 'ffprobe');
    const adapter = new FFmpegAdapter({ ffmpegPath, ffprobePath });
    const fs = new FileSystemService(path.join(root, 'work'), {
      inspectWindowsVolume: async () => ({ driveType: 'Fixed', fileSystem: 'NTFS' }),
    });
    const base = buildProject(), sequenceId = randomUUID(), soundId = randomUUID();
    const wav = path.join(root, 'signal.wav');
    await run(ffmpegPath, ['-v', 'error', '-n', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', wav]);
    const image = Uint8Array.from(encodeRgbaPng({ width: 16, height: 16, data: new Uint8Array(1024).fill(255) }));
    const sound = Uint8Array.from(await readFile(wav));
    const shot = { ...base.shots[0]!, durationMs: 4000, dialogues: [], timelineEvents: [],
      layers: base.shots[0]!.layers.filter(layer => layer.source.kind === 'asset'),
      audioClips: [{ id: randomUUID(), name: 'signal', role: 'sfx', assetId: soundId,
        startMs: 0, endMs: 2000, offsetMs: 0, volume: 1 }] };
    const otherShot = { ...shot, id: randomUUID(), name: 'Second cut',
      layers: shot.layers.map(layer => ({ ...layer, id: randomUUID() })), audioClips: [] };
    otherShot.backgroundLayerId = otherShot.layers[0]!.id;
    const project = ProjectSchema.parse({ ...base, shots: [shot, otherShot], assets: [...base.assets.map(asset => asset.id === IDS.assetBg
      ? { ...asset, relativePath: 'assets/scene.png', sha256: sha(image), width: 16, height: 16 } : asset),
      { id: soundId, kind: 'audio', name: 'signal', relativePath: 'assets/signal.wav', mimeType: 'audio/wav',
        sha256: sha(sound), durationMs: 2000, metadata: { status: 'ready', warnings: [] } }], activeEditorialSequenceId: sequenceId,
      editorialSequences: [{ id: sequenceId, name: 'Cut', occurrences: [
        { id: randomUUID(), shotId: shot.id, sourceInMs: 17, sourceOutMs: 1111 },
        { id: randomUUID(), shotId: shot.id, sourceInMs: 31, sourceOutMs: 1511, reverse: true, rate: 1.25,
          transitionIn: { kind: 'dissolve', durationMs: 301 } },
        { id: randomUUID(), shotId: otherShot.id, sourceInMs: 17, sourceOutMs: 1111 },
      ] }] });
    const projectRoot = path.join(root, 'episode.pandastage');
    const disk = new ProjectFileSystemService();
    await disk.createProjectTree(projectRoot);
    await writeFile(path.join(projectRoot, 'assets', 'scene.png'), image);
    await writeFile(path.join(projectRoot, 'assets', 'signal.wav'), sound);
    let tracked: TrackedProjectSnapshot | null = null;
    let revision = 0;
    const preparation = new ExportPreparationService({
      fileStore: new NodeExportPreparationFileStore(path.join(root, 'preparations')),
      getCurrentProjectSnapshot: () => tracked,
    });
    let lastHandles: string[] | undefined;
    const captures: number[] = [];
    let renderingProject = project;
    const renderer: FrameRenderer = {
      loadProbe: async () => { throw Error('formal only'); },
      loadFormal: async request => { renderingProject = request.project; return { jobId: request.jobId, acknowledged: true }; },
      renderFrame: async request => {
        captures.push(request.frameIndex);
        // Controlled formal renderer, deterministic global frame payload.
        const current = mapProjectTime(renderingProject, request.timeMs).shot!;
        const offset = Math.round(current.layers[1]!.x);
        const data = Uint8Array.from({ length: 1024 }, (_, i) => i % 4 === 3 ? 255 : (i + request.frameIndex * 7 + offset) % 255);
        return { ...request, width: 16, height: 16, pngBytes: Uint8Array.from(encodeRgbaPng({ width: 16, height: 16, data })) };
      },
      cancelJob: () => true,
    };
    const deliver = async (name: string, cache: string, frozenProject = project) => {
      captures.length = 0;
      const outputPath = path.join(root, name + '.mp4');
      const service = new ExportService(renderer, fs, adapter, new ExportVisualIntermediate(cache, 'editorial-test'));
      await disk.writeProjectFileAtomically(projectRoot, JSON.stringify(frozenProject));
      tracked = { project: frozenProject, revision: ++revision, dirty: false, openInstanceId: 1 };
      const chosen = await preparation.selectOutput({ projectRoot, projectId: frozenProject.id,
        projectName: frozenProject.name, openInstanceId: 1 }, outputPath, async () => true);
      if (chosen.status !== 'selected') throw Error(JSON.stringify(chosen));
      const prepared = await preparation.prepare({ selectionId: chosen.selectionId, attemptId: randomUUID(),
        projectRoot, projectId: frozenProject.id, project: frozenProject, revision, dirty: false, openInstanceId: 1,
        cameraMode: 'static', scope: { kind: 'sequence', sequenceId },
        output: { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width: 16, height: 16, fps: 24 } });
      if (prepared.status !== 'PREPARATION_READY') throw Error(JSON.stringify(prepared));
      const snapshotId = prepared.candidate.snapshotId;
      const handles = prepared.candidate.mediaManifest.flatMap(row => [row.contentHandleId, row.contentRelativePath]);
      expect(handles.length).toBeGreaterThan(0);
      if (lastHandles) expect(handles.every(handle => !lastHandles!.includes(handle))).toBe(true);
      lastHandles = handles;
      try {
        const frozen = await preparation.acquireCandidateForExport(snapshotId);
        const result = await service.startFormalExport(frozen, () => preparation.assertOutputTargetUnchanged(snapshotId)).completion;
        return { result, outputPath, captures: [...captures] };
      } finally { await preparation.finalizeCandidateExport(snapshotId); }
    };
    const cached = path.join(root, 'cache'), retry = path.join(root, 'retry');
    const first = await deliver('first', cached);
    expect(first.result.deliveryWarnings ?? [], first.result.diagnostics?.join('；')).toEqual([]);
    expect((await readSegmentSlots(cached)).filter(Boolean)).toHaveLength(3);
    // Carry only genuinely sealed segment slots, not a complete video or
    // soundtrack checkpoint, into the second isolated cache.
    await cp(path.join(cached, 'segments'), path.join(retry, 'segments'), { recursive: true });
    const second = await deliver('second', retry);
    expect(second.result.deliveryWarnings ?? []).toEqual([]);
    expect(second.result.render.encodedSegmentsReused).toBe(3);
    const editorial = ExportSegmentEvidenceSchema.parse(second.result.exportStats?.segmentEvidence).segments
      .flatMap(row => row.editorial ? [row.editorial] : []);
    // The actual resolved source clock rounds fractional-rate samples just as
    // the formal frame schedule does; do not confuse source and output clocks.
    expect(editorial.find(row => row.rate === 1.25 && row.reverse)).toBeDefined();
    expect(second.result.render.segmentRedrawReasons).toMatchObject({ 'unverified-editorial-transition': 7 });
    expect(second.captures.length).toBeGreaterThan(0);
    expect(second.captures.length).toBeLessThan(first.captures.length);
    const decoded = async (file: string) => (await run(ffmpegPath,
      ['-v', 'error', '-i', file, '-map', '0:v:0', '-map', '0:a:0', '-f', 'framemd5', '-'])).stdout;
    const initialBytes = await readFile(first.outputPath);
    const expected = await decoded(first.outputPath);
    expect(await decoded(second.outputPath)).toBe(expected);
    // Isolate only sealed slots again, then damage one same-sized payload.
    const damaged = path.join(root, 'damaged');
    await cp(path.join(cached, 'segments'), path.join(damaged, 'segments'), { recursive: true });
    const slot = (await readSegmentSlots(damaged)).findIndex(Boolean);
    const file = path.join(damaged, 'segments', String(slot), 'silent.track');
    const bytes = await readFile(file);
    bytes[bytes.length >> 1] = bytes[bytes.length >> 1]! ^ 0xff;
    await writeFile(file, bytes);
    const repaired = await deliver('repaired', damaged);
    expect(repaired.result.render.encodedSegmentsReused).toBe(2);
    expect(repaired.captures.length).toBeGreaterThan(second.captures.length);
    expect(await decoded(repaired.outputPath)).toBe(expected);
    const changed = ProjectSchema.parse({ ...project, shots: project.shots.map(row => row.id === otherShot.id
      ? { ...row, layers: row.layers.map((layer, index) => index === 1 ? { ...layer, x: layer.x + 120 } : layer) }
      : row) });
    const partial = path.join(root, 'partial');
    await cp(path.join(cached, 'segments'), path.join(partial, 'segments'), { recursive: true });
    const edited = await deliver('edited', partial, changed);
    const cold = await deliver('cold', path.join(root, 'cold'), changed);
    expect(edited.result.deliveryWarnings ?? []).toEqual([]);
    // Both unchanged straight occurrences remain independently qualified,
    // including the retimed reverse source; the transition stays private.
    expect(edited.result.render.encodedSegmentsReused).toBe(2);
    expect(edited.captures.length).toBeLessThan(cold.captures.length);
    expect(await decoded(edited.outputPath)).toBe(await decoded(cold.outputPath));
    expect(await decoded(edited.outputPath)).not.toBe(expected);
    // Change only the explicit SFX in one repeated occurrence's private take.
    // The actual preparation, encode/concat and mux still run on the global
    // sequence clock; no old mix may be attached just because pictures match.
    const source = project.shots[0]!;
    const activeTakeId = randomUUID(), soundTakeId = randomUUID();
    const soundTake = { ...source, audioClips: source.audioClips.map(clip => ({ ...clip,
      startMs: clip.startMs + 125, endMs: clip.endMs + 125 })) };
    const audioRevision = ProjectSchema.parse({ ...project,
      updatedAt: new Date(Date.parse(project.updatedAt) + 1000).toISOString(),
      shotTakes: [{ shotId: source.id, activeId: activeTakeId, takes: [
        { id: activeTakeId, name: 'Original', overrides: [] },
        { id: soundTakeId, name: 'Shifted sound', overrides: shotTakeOverrides(source, soundTake) },
      ] }], editorialSequences: project.editorialSequences!.map(sequence => ({ ...sequence,
        occurrences: sequence.occurrences.map((occurrence, index) => index === 1 ? { ...occurrence, takeId: soundTakeId } : occurrence),
      })) });
    const audioCache = path.join(root, 'audio-change');
    await cp(path.join(cached, 'segments'), path.join(audioCache, 'segments'), { recursive: true });
    const editedAudio = await deliver('edited-audio', audioCache, audioRevision);
    const coldAudio = await deliver('cold-audio', path.join(root, 'cold-audio'), audioRevision);
    const decodedStream = async (file: string, stream: 'v' | 'a') => (await run(ffmpegPath,
      ['-v', 'error', '-i', file, '-map', `0:${stream}:0`, '-f', 'framemd5', '-'])).stdout;
    expect(editedAudio.result.deliveryWarnings ?? []).toEqual([]);
    expect(editedAudio.result.render.encodedSegmentsReused).toBe(3);
    expect(editedAudio.result.render.segmentRedrawReasons).toMatchObject({ 'unverified-editorial-transition': 7 });
    expect(editedAudio.captures).toHaveLength(7);
    expect(editedAudio.captures.length).toBeLessThan(coldAudio.captures.length);
    expect(await decodedStream(editedAudio.outputPath, 'v')).toBe(await decodedStream(first.outputPath, 'v'));
    expect(await decoded(editedAudio.outputPath)).toBe(await decoded(coldAudio.outputPath));
    expect(await decodedStream(editedAudio.outputPath, 'a')).not.toBe(await decodedStream(first.outputPath, 'a'));
    expect(await readFile(first.outputPath)).toEqual(initialBytes);
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

it('reuses qualified encoded pictures after a formal second-appearance SFX adoption without reusing stale sound', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-editorial-cue-proof-'));
  vi.stubEnv('PANDA_STAGE_EXPORT_INDEPENDENT_MP4', undefined);
  const editor = new EditorProjectStore();
  try {
    const windows = process.platform === 'win32';
    const executable = process.env.PANDA_STAGE_FFMPEG_PATH ?? (windows ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe') : 'ffmpeg');
    const ffmpegPath = path.isAbsolute(executable) ? executable : (await run('which', [executable])).stdout.trim();
    const ffprobePath = process.env.PANDA_STAGE_FFPROBE_PATH ?? (windows ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe') : 'ffprobe');
    const adapter = new FFmpegAdapter({ ffmpegPath, ffprobePath });
    const fs = new FileSystemService(path.join(root, 'work'), {
      inspectWindowsVolume: async () => ({ driveType: 'Fixed', fileSystem: 'NTFS' }),
    });
    const base = buildProject(), sequenceId = randomUUID(), soundId = randomUUID(), clipId = randomUUID(), eventId = randomUUID();
    const wave = Buffer.alloc(44 + 24000 * 2);
    wave.write('RIFF'); wave.writeUInt32LE(wave.length - 8, 4); wave.write('WAVEfmt ', 8);
    wave.writeUInt32LE(16, 16); wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22);
    wave.writeUInt32LE(48000, 24); wave.writeUInt32LE(96000, 28); wave.writeUInt16LE(2, 32); wave.writeUInt16LE(16, 34);
    wave.write('data', 36); wave.writeUInt32LE(wave.length - 44, 40);
    // Deterministic synthetic impact, centered exactly at 120ms. Not a recording.
    for (let i = 0; i < 480; i++) wave.writeInt16LE(Math.round(22000 * Math.sin(i * Math.PI / 4)), 44 + (5760 + i) * 2);
    const image = Uint8Array.from(encodeRgbaPng({ width: 16, height: 16, data: new Uint8Array(1024).fill(255) }));
    const source = { ...base.shots[0]!, durationMs: 2000, dialogues: [],
      timelineEvents: [{ id: eventId, layerId: IDS.layerAsset, type: 'move' as const, startMs: 958, endMs: 1250,
        from: { x: 500, y: 600 }, to: { x: 620, y: 600 }, easing: 'linear' as const }],
      layers: base.shots[0]!.layers.filter(layer => layer.source.kind === 'asset'),
      audioClips: [{ id: clipId, name: 'synthetic impact', role: 'sfx', assetId: soundId,
        startMs: 838, endMs: 1338, offsetMs: 0, volume: 1, syncPointSourceMs: 120 }] };
    const other = { ...source, id: randomUUID(), name: 'middle',
      layers: source.layers.map(layer => ({ ...layer, id: randomUUID() })), timelineEvents: [], audioClips: [] };
    other.backgroundLayerId = other.layers[0]!.id;
    const rows = [source, other, source].map((shot, index) => ({ id: randomUUID(), shotId: shot.id,
      sourceInMs: 0, sourceOutMs: 2000, rate: index === 1 ? 2 : 1 }));
    const plain = ProjectSchema.parse({ ...base, shots: [source, other], activeEditorialSequenceId: sequenceId,
      editorialSequences: [{ id: sequenceId, name: '5s cut', occurrences: rows, range: { startMs: 0, endMs: 5000 } }],
      assets: [...base.assets.map(asset => asset.id === IDS.assetBg
        ? { ...asset, relativePath: 'assets/scene.png', sha256: sha(image), width: 16, height: 16 } : asset),
      { id: soundId, name: 'synthetic impact', kind: 'audio', relativePath: 'assets/impact.wav',
        mimeType: 'audio/wav', durationMs: 500, sha256: sha(wave), metadata: { status: 'ready', warnings: [] } }] });
    const marked = setEffectMarker(plain, source.id, { name: 'impact', timeMs: 958 });
    const bound = bindEffectCue(marked.project, source.id, { name: 'impact', driver: { kind: 'marker', id: marked.marker.id },
      layerIds: [], eventIds: [eventId], audioClipIds: [clipId] });
    const project = bound.project;
    const projectRoot = path.join(root, 'episode.pandastage');
    const disk = new ProjectFileSystemService();
    await disk.createProjectTree(projectRoot);
    await writeFile(path.join(projectRoot, 'assets', 'scene.png'), image);
    await writeFile(path.join(projectRoot, 'assets', 'impact.wav'), wave);
    editor.open(projectRoot, project);
    let tracked: TrackedProjectSnapshot | null = null;
    let revision = 0;
    const preparation = new ExportPreparationService({
      fileStore: new NodeExportPreparationFileStore(path.join(root, 'preparations')),
      getCurrentProjectSnapshot: () => tracked,
    });
    let renderingProject = project;
    let rawFrames = 0;
    const captures: number[] = [];
    const renderer: FrameRenderer = {
      loadProbe: async () => { throw Error('formal only'); },
      loadFormal: async request => {
        if (request.rgbaAttemptId) expect(request.preserveAuthorRaster).toBe(true);
        renderingProject = request.project;
        return { jobId: request.jobId, acknowledged: true };
      },
      renderFrame: async request => {
        captures.push(request.frameIndex);
        // Representative formal evaluation driving a controlled PNG payload;
        // real FFmpeg encoding/concat/mix, not physical Windows pixel proof.
        const pos = mapProjectTime(renderingProject, request.timeMs);
        const evaluated = evaluateExportShotAtTime(renderingProject, pos.shot!, pos.shotLocalTimeMs, undefined, undefined, undefined, undefined, pos.occurrenceId);
        // This fixture also exercises the native particle visual clock; the
        // controlled PNG records actual particle samples from that evaluation.
        const particles = pos.shot!.layers.flatMap(layer => {
          const pose = evaluated.layers.find(row => row.id === layer.id);
          return layer.particleEmitter && pose ? sampleAttachedParticles(renderingProject, pos.shot!, layer, pose, evaluated.timeMs) : [];
        });
        const caption = sequenceSubtitleCaptions(renderingProject, request.timeMs)?.length ? 41 : 0;
        const offset = caption + Math.round(evaluated.layers[1]!.x) + particles.reduce((n, sprite) => n + 17 + Math.round(sprite.x + sprite.y), 0);
        const data = Uint8Array.from({ length: 1024 }, (_, i) => i % 4 === 3 ? 255 : (i + request.timeMs * 7 + offset) % 255);
        if (request.rgbaAttemptId) {
          rawFrames++;
          return { ...request, rgbaAttemptId: request.rgbaAttemptId, width: 16, height: 16, rgbaBytes: data };
        }
        return { ...request, width: 16, height: 16, pngBytes: Uint8Array.from(encodeRgbaPng({ width: 16, height: 16, data })) };
      },
      cancelJob: () => true,
    };
    const serviceFor = (name: string, supportsRawRgba = false) => new ExportService({ ...renderer, supportsRawRgba }, fs, adapter,
      new ExportVisualIntermediate(path.join(root, name), 'editorial-cue-test'));
    const warm = serviceFor('warm');
    const deliver = async (name: string, frozenProject: typeof project, service = warm, scope: ExportScope | null = { kind: 'sequence', sequenceId }, expectedFrames = 120, expectedRoute = 'segments', expectedWarnings: string[] = []) => {
      captures.length = 0;
      const outputPath = path.join(root, name + '.mp4');
      await disk.writeProjectFileAtomically(projectRoot, JSON.stringify(frozenProject));
      tracked = { project: frozenProject, revision: ++revision, dirty: false, openInstanceId: 1 };
      const chosen = await preparation.selectOutput({ projectRoot, projectId: frozenProject.id,
        projectName: frozenProject.name, openInstanceId: 1 }, outputPath, async () => true);
      if (chosen.status !== 'selected') throw Error(JSON.stringify(chosen));
      const prepared = await preparation.prepare({ selectionId: chosen.selectionId, attemptId: randomUUID(),
        projectRoot, projectId: frozenProject.id, project: frozenProject, revision, dirty: false, openInstanceId: 1,
        cameraMode: 'static', scope: scope ?? undefined,
        output: { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width: 16, height: 16, fps: 24 } });
      if (prepared.status !== 'PREPARATION_READY') throw Error(JSON.stringify(prepared));
      const snapshotId = prepared.candidate.snapshotId;
      try {
        const frozen = await preparation.acquireCandidateForExport(snapshotId);
        const result = await service.startFormalExport(frozen, () => preparation.assertOutputTargetUnchanged(snapshotId)).completion;
        expect(result.deliveryWarnings ?? [], result.diagnostics?.join('；')).toEqual(expectedWarnings);
        expect(result.totalFrames).toBe(expectedFrames);
        expect(result.exportStats?.route).toBe(expectedRoute);
        return { result, outputPath, captures: [...captures] };
      } finally { await preparation.finalizeCandidateExport(snapshotId); }
    };
    const baseline = await deliver('on-beat', project);
    const originalBytes = await readFile(baseline.outputPath);
    const input = { sequenceId, occurrenceId: rows[2]!.id, cueId: bound.cue.id, clipId,
      takeId: null, sourceSha256: sha(wave), mode: 'early-three' as const };
    const choose = (mode: 'early-three' | 'on-beat', takeId: string | null) => {
      const before = editor.getSnapshot()!.project;
      const candidate = planOccurrenceSound(before, { ...input, takeId, mode });
      // Same official planner / EditorProjectStore transaction used by native
      // occurrence-sound-accept. The GUI/Agent observation gate has its own tests.
      editor.updateProject(candidate.project, '仅采纳此出场响点');
      expect(editor.getSnapshot()!.project.shots).toEqual(before.shots);
      return candidate.takeId;
    };
    const earlyId = choose('early-three', null);
    const earlier = editor.getSnapshot()!.project;
    expect(editorialClock(earlier).spans.map(span => span.shot.audioClips[0]?.startMs)).toEqual([838, undefined, 713]);
    expect(editorialClock(earlier).spans[2]!.shot.effectCues?.[0]?.audioSyncOffsets).toEqual([{ clipId, offsetMs: -125 }]);
    expect(editorialClock(earlier).spans[2]!.shot.timelineEvents).toEqual(project.shots[0]!.timelineEvents);
    const early = await deliver('early', earlier);
    const cold = await deliver('early-cold', earlier, serviceFor('cold'));
    const decoded = async (file: string, stream: 'v' | 'a') => (await run(ffmpegPath,
      ['-v', 'error', '-i', file, '-map', '0:' + stream + ':0', '-f', 'framemd5', '-'])).stdout;
    const video = await decoded(baseline.outputPath, 'v');
    expect(await decoded(early.outputPath, 'v')).toBe(video);
    expect(await decoded(early.outputPath, 'v')).toBe(await decoded(cold.outputPath, 'v'));
    expect(await decoded(early.outputPath, 'a')).toBe(await decoded(cold.outputPath, 'a'));
    expect(await decoded(early.outputPath, 'a')).not.toBe(await decoded(baseline.outputPath, 'a'));
    const pulse = async (file: string, fromMs: number) => {
      const pcm = (await run(ffmpegPath, ['-v', 'error', '-i', file, '-map', '0:a:0', '-ac', '1', '-ar', '48000',
        '-f', 's16le', '-'], { encoding: 'buffer', maxBuffer: 2 * 1024 * 1024 })).stdout;
      for (let i = (fromMs - 30) * 48; i < (fromMs + 30) * 48; i++)
        if (Math.abs(pcm.readInt16LE(i * 2)) > 7000) return i;
      throw Error('synthetic impact missing');
    };
    const first = await pulse(baseline.outputPath, 958);
    const later = await pulse(baseline.outputPath, 3958);
    expect(Math.abs(first - 958 * 48)).toBeLessThan(96);
    expect(Math.abs(later - 3958 * 48)).toBeLessThan(96);
    expect(Math.abs(await pulse(early.outputPath, 958) - first)).toBeLessThan(96);
    expect(Math.abs(later - await pulse(early.outputPath, 3833) - 6000)).toBeLessThan(96);
    // The base source has never changed and a new private Take really was pinned.
    expect(earlier.editorialSequences![0]!.occurrences.map(row => row.takeId ?? null)).toEqual([null, null, earlyId]);
    expect(early.result.exportStats?.soundtrack).toBe('mixed');
    const expectEncodedPictureReuse = (delivery: typeof baseline) => {
      expect(delivery.captures).toHaveLength(0);
      expect(delivery.result.exportStats).toMatchObject({ renderedFrames: 0, encoderInputFrames: 0, encodedReuseFrames: 120, encodedSegmentsReused: 3 });
    };
    expectEncodedPictureReuse(early);
    const defaultProject = await deliver('default-project', earlier, warm, { kind: 'project' });
    expectEncodedPictureReuse(defaultProject);
    // The legacy omitted-scope iterator and explicit project iterator use
    // the same formal floor sampling (not the authoring grid's rounding).
    // Time-sensitive actual PNGs and FFmpeg establish that equivalence.
    expect([...iterateFormalProjectFrameSchedule(earlier, 24)].map(row => [row.timeMs, row.shotLocalTimeMs]))
      .toEqual([...iterateScopedExportFrames(earlier, { kind: 'project' }, 24)].map(row => [row.sourceTimeMs, row.shotLocalTimeMs]));
    const omitted = await deliver('omitted-scope', earlier, warm, null);
    const omittedCold = await deliver('omitted-scope-cold', earlier, serviceFor('omitted-cold'), null);
    expectEncodedPictureReuse(omitted);
    expect(await decoded(omitted.outputPath, 'v')).toBe(await decoded(defaultProject.outputPath, 'v'));
    expect(await decoded(omitted.outputPath, 'a')).toBe(await decoded(defaultProject.outputPath, 'a'));
    expect(await decoded(omitted.outputPath, 'v')).toBe(await decoded(omittedCold.outputPath, 'v'));
    expect(await decoded(omitted.outputPath, 'a')).toBe(await decoded(omittedCold.outputPath, 'a'));
    const fullRange = { kind: 'range', startMs: 0, endMs: 5000 } as const;
    const rawService = serviceFor('raw', true);
    const firstRange = await deliver('first-raw', project, rawService, fullRange);
    expect(rawFrames).toBe(120);
    expect(await decoded(firstRange.outputPath, 'v')).toBe(video);
    const remixed = await deliver('remixed-raw', earlier, rawService, fullRange);
    expectEncodedPictureReuse(remixed);
    expect(await decoded(remixed.outputPath, 'v')).toBe(video);
    expect(await decoded(remixed.outputPath, 'a')).toBe(await decoded(early.outputPath, 'a'));
    const subtitleService = serviceFor('subtitles', true);
    const withCaption = (visible: boolean) => ProjectSchema.parse({ ...project,
      editorialSequences: project.editorialSequences!.map(sequence => ({ ...sequence, subtitleCues: visible
        ? [{ id: randomUUID(), startMs: 2200, endMs: 2600, text: 'Second cut' }] : [] })) });
    const captioned = await deliver('with-caption', withCaption(true), subtitleService);
    const cleared = await deliver('without-caption', withCaption(false), subtitleService);
    expect(cleared.result.exportStats).toMatchObject({ encodedReuseFrames: 96, encoderInputFrames: 24 });
    expect(await decoded(cleared.outputPath, 'v')).toBe(video);
    expect(await decoded(captioned.outputPath, 'v')).not.toBe(video);
    expect(await decoded(cleared.outputPath, 'a')).toBe(await decoded(captioned.outputPath, 'a'));
    const selected = await deliver('selected-5s', earlier, warm, fullRange);
    expectEncodedPictureReuse(selected);
    expect(await decoded(selected.outputPath, 'v')).toBe(video);
    expect(await decoded(selected.outputPath, 'a')).toBe(await decoded(early.outputPath, 'a'));
    const savedRange = await deliver('saved-5s', earlier, warm, { kind: 'sequence', sequenceId, selectedRange: true });
    expectEncodedPictureReuse(savedRange);
    const suffixScope = { kind: 'range', startMs: 2000, endMs: 5000 } as const;
    const suffix = await deliver('selected-suffix', earlier, warm, suffixScope, 72);
    const suffixCold = await deliver('selected-suffix-cold', earlier, serviceFor('suffix-cold'), suffixScope, 72);
    expect(suffix.captures).toHaveLength(0);
    expect(suffix.result.exportStats).toMatchObject({ renderedFrames: 0, encoderInputFrames: 0, encodedReuseFrames: 72, encodedSegmentsReused: 2 });
    expect(await decoded(suffix.outputPath, 'v')).toBe(await decoded(suffixCold.outputPath, 'v'));
    expect(await decoded(suffix.outputPath, 'a')).toBe(await decoded(suffixCold.outputPath, 'a'));
    expect(Math.abs(await pulse(suffix.outputPath, 1833) - 1833 * 48)).toBeLessThan(96);
    const offGridScope = { kind: 'range', startMs: 2001, endMs: 5000 } as const;
    const offGrid = await deliver('off-grid', earlier, warm, offGridScope, 72);
    const offGridCold = await deliver('off-grid-cold', earlier, serviceFor('off-grid-cold'), offGridScope, 72);
    expect(offGrid.captures.length).toBeGreaterThan(0);
    expect(offGrid.result.exportStats?.encodedReuseFrames).toBe(0);
    expect(await decoded(offGrid.outputPath, 'v')).toBe(await decoded(offGridCold.outputPath, 'v'));
    expect(await decoded(offGrid.outputPath, 'a')).toBe(await decoded(offGridCold.outputPath, 'a'));
    const evidence = ExportSegmentEvidenceSchema.parse(early.result.exportStats?.segmentEvidence);
    const priorProof = ExportSegmentEvidenceSchema.parse(baseline.result.exportStats?.segmentEvidence).editorialDependencies!;
    const currentProof = evidence.editorialDependencies!;
    expect(currentProof).toEqual({ ...priorProof, soundMix: expect.stringMatching(/^[a-f0-9]{24}$/u) });
    expect(currentProof.soundMix).not.toBe(priorProof.soundMix);
    expect(currentProof.visualSources).toMatch(/^[a-f0-9]{24}$/u);
    expect(currentProof.soundSources).toMatch(/^[a-f0-9]{24}$/u);
    expect(currentProof.renderer).toMatch(/^[a-f0-9]{24}$/u);
    expect(currentProof.encoder).toMatch(/^[a-f0-9]{24}$/u);
    expect(currentProof.soundMix).toBe(cold.result.exportStats?.segmentEvidence?.editorialDependencies?.soundMix);
    expect(evidence.segments.map(row => row.editorial)).toEqual(rows.map((row, i) => expect.objectContaining({
      occurrenceId: row.id, takeId: i === 2 ? earlyId : i === 0 ? earlier.shotTakes![0]!.activeId : null,
      sourceInMs: 0, sourceOutMs: 2000, rate: row.rate,
      identityBasis: 'resolved-occurrence-picture', conservativeReasons: [],
    })));
    expect(evidence.segments.map(row => row.outcome)).toEqual(['retained', 'retained', 'retained']);
    expect(evidence.segments.map(row => row.redrawReason)).toEqual([undefined, undefined, undefined]);
    expect(evidence.segments.map(row => row.cacheIdentity)).toEqual(baseline.result.exportStats!.segmentEvidence!.segments.map(row => row.cacheIdentity));
    expect(evidence.segments.map(row => row.editorial?.frozenAudioSources)).toEqual([1, 1, 1]);
    expect(early.result.exportStats?.renderedFrames).toBe(early.captures.length);
    const encodedPicture = async (file: string) => (await run(ffmpegPath,
      ['-v', 'error', '-i', file, '-map', '0:v:0', '-c', 'copy', '-f', 'hash', '-hash', 'sha256', '-'])).stdout;
    expect(await encodedPicture(early.outputPath)).toBe(await encodedPicture(baseline.outputPath));
    // Directly edited (no cue-driven planner) control retains the same cue;
    // it must have the same qualified picture and newly mixed soundtrack.
    const directId = randomUUID(), activeId = randomUUID();
    const direct = ProjectSchema.parse({ ...project,
      shotTakes: [{ shotId: source.id, activeId, takes: [{ id: activeId, name: 'Original', overrides: [] },
        { id: directId, name: 'Direct SFX', overrides: shotTakeOverrides(project.shots[0]!,
          { ...project.shots[0]!, audioClips: [{ ...project.shots[0]!.audioClips[0]!, startMs: 713, endMs: 1213 }] }) }] }],
      editorialSequences: project.editorialSequences!.map(seq => ({ ...seq,
        occurrences: seq.occurrences.map(row => row.id === input.occurrenceId ? { ...row, takeId: directId } : row) })) });
    const edited = await deliver('direct', direct);
    expect(edited.result.exportStats?.segmentEvidence?.segments.every(row => row.editorial?.identityBasis === 'resolved-occurrence-picture')).toBe(true);
    expectEncodedPictureReuse(edited);
    expect(edited.result.exportStats?.segmentEvidence?.editorialDependencies).toEqual(currentProof);
    expect(await decoded(edited.outputPath, 'v')).toBe(video);
    expect(await decoded(edited.outputPath, 'a')).toBe(await decoded(early.outputPath, 'a'));
    const returnedId = choose('on-beat', earlyId);
    expect(returnedId).not.toBe(earlyId);
    const returned = await deliver('returned', editor.getSnapshot()!.project);
    expect(await decoded(returned.outputPath, 'v')).toBe(video);
    expect(await decoded(returned.outputPath, 'a')).toBe(await decoded(baseline.outputPath, 'a'));
    expect(returned.result.exportStats?.segmentEvidence?.editorialDependencies).toEqual(priorProof);
    expectEncodedPictureReuse(returned);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.editorialSequences![0]!.occurrences[2]!.takeId).toBe(earlyId);
    const undo = await deliver('undo', editor.getSnapshot()!.project);
    expect(await decoded(undo.outputPath, 'a')).toBe(await decoded(early.outputPath, 'a'));
    expect(undo.result.exportStats?.segmentEvidence?.editorialDependencies).toEqual(currentProof);
    expectEncodedPictureReuse(undo);
    // Moving the actual same cue (rather than its independent recording)
    // also moves its visual follower. It must not borrow the old encoded picture.
    const moved = planEditorialCueRetime(earlier, { sequenceId, occurrenceId: input.occurrenceId,
      cueId: input.cueId, deltaFrames: 2 });
    expect(editorialClock(moved.project).spans[2]!.shot.timelineEvents[0]!.startMs).not.toBe(958);
    expect(editorialClock(moved.project).spans[0]!.shot.timelineEvents[0]!.startMs).toBe(958);
    const visualEdit = await deliver('visual-edit', moved.project);
    expect(visualEdit.captures).toHaveLength(48);
    expect(visualEdit.result.exportStats).toMatchObject({ renderedFrames: 48, encoderInputFrames: 48, encodedReuseFrames: 72, encodedSegmentsReused: 2 });
    const visualCold = await deliver('visual-edit-cold', moved.project, serviceFor('visual-cold'));
    // The legacy omitted scope must still qualify the selected Take per cut.
    // Its source-shot checkpoint cannot stand in for this private visual edit.
    await deliver('raw-omitted', earlier, rawService, null);
    const changedTake = await deliver('raw-omitted-moved', moved.project, rawService, null);
    expect(changedTake.result.exportStats).toMatchObject({ renderedFrames: 48, encodedReuseFrames: 72 });
    expect(await decoded(changedTake.outputPath, 'v')).toBe(await decoded(visualCold.outputPath, 'v'));

    // Failure of the segment reader must not change the projection on retry.
    const read = vi.spyOn(renderer, 'renderFrame').mockRejectedValueOnce(new Error('Lost segment readback'));
    const retried = await deliver('retry-raw', project, serviceFor('retry', true), fullRange, 120, 'pipe',
      ['独立片段输出不可用，已用同一冻结工程按原方式导出。']);
    read.mockRestore();
    expect(retried.result.exportStats?.fallbacks).toEqual(['segments']);
    expect(await decoded(visualEdit.outputPath, 'v')).toBe(await decoded(visualCold.outputPath, 'v'));
    expect(await decoded(visualEdit.outputPath, 'a')).toBe(await decoded(visualCold.outputPath, 'a'));
    expect(await decoded(visualEdit.outputPath, 'v')).not.toBe(video);
    // A native bitmap particle can follow a recording directly, without the
    // EffectCue relationship used above. Changing only its driver timing must
    // re-encode the corresponding image, not silently borrow the old particles.
    const particleProject = ProjectSchema.parse({ ...project, shots: project.shots.map(row => row.id === source.id ? { ...row,
      effectCues: undefined,
      layers: row.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer,
        particleEmitter: { ...DEFAULT_PARTICLE_EMITTER, count: 2, lifetimeMs: 240, lifetimeVariation: 0,
          space: 'local', driver: { kind: 'audio', id: clipId, edge: 'start' } } } : layer),
    } : row) });
    const particleWarm = serviceFor('particle-warm');
    const oldParticles = await deliver('particle-base', particleProject, particleWarm);
    const particleRetimed = ProjectSchema.parse({ ...particleProject, shots: particleProject.shots.map(row => row.id === source.id
      ? { ...row, audioClips: row.audioClips.map(clip => clip.id === clipId ? { ...clip, startMs: 713, endMs: 1213 } : clip) }
      : row) });
    const newParticles = await deliver('particle-edit', particleRetimed, particleWarm);
    expect(newParticles.captures.length).toBeGreaterThan(0);
    expect(newParticles.result.exportStats?.segmentEvidence?.segments.every(row =>
      row.editorial?.identityBasis === 'conservative-document' && row.editorial.conservativeReasons.includes('audio-driven-particle'))).toBe(true);
    expect(await decoded(newParticles.outputPath, 'v')).not.toBe(await decoded(oldParticles.outputPath, 'v'));
    // Forced compatible fallback must not restore a stale whole-track
    // checkpoint when an actual picture consumes the sound clock.
    vi.stubEnv('PANDA_STAGE_EXPORT_INDEPENDENT_MP4', '0');
    const fallback = serviceFor('particle-fallback');
    const defaultScope = { kind: 'sequence', sequenceId } as const;
    const fallbackOld = await deliver('particle-fallback-base', particleProject, fallback, defaultScope, 120, 'pipe');
    const fallbackNew = await deliver('particle-fallback-edit', particleRetimed, fallback, defaultScope, 120, 'pipe');
    const fallbackCold = await deliver('particle-fallback-cold', particleRetimed, serviceFor('particle-fallback-cold'), defaultScope, 120, 'pipe');
    expect(fallbackNew.captures.length).toBeGreaterThan(0);
    expect(await decoded(fallbackNew.outputPath, 'v')).not.toBe(await decoded(fallbackOld.outputPath, 'v'));
    expect(await decoded(fallbackNew.outputPath, 'v')).toBe(await decoded(fallbackCold.outputPath, 'v'));
    expect(await decoded(fallbackNew.outputPath, 'a')).toBe(await decoded(fallbackCold.outputPath, 'a'));
    expect(await readFile(baseline.outputPath)).toEqual(originalBytes);
  } finally {
    editor.clear();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 90_000);
