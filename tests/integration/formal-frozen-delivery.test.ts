import { saveEditorialSequence } from '../../src/domain/services/EditorialSequenceService';
import { saveSequencePresentation } from '../../src/domain/services/EditorialPresentationService';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { AudioClipService, buildFormalExportAudioMixPlan, ProjectSchema, type Project } from '../../src/domain';
import { ExportPreparationService, type TrackedProjectSnapshot } from '../../src/main/services/ExportPreparationService';
import { frozenAssetPath, NodeExportPreparationFileStore } from '../../src/main/services/ExportPreparationFileStore';
import { ExportQueue } from '../../src/main/services/ExportQueue';
import { ExportQueueStore } from '../../src/main/services/ExportQueueStore';
import { ExportService, type FrameRenderer, type FullProbeExportResult } from '../../src/main/services/ExportService';
import { ExportVisualIntermediate } from '../../src/main/services/export-visual-intermediate';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { FileSystemService } from '../../src/main/services/FileSystemService';
import { ProjectFileSystemService } from '../../src/main/services/ProjectFileSystemService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { decodeRgbaPng, encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../src/shared/export-output-profile';
import { QueueReceiptSchema } from '../../src/shared/export-queue';
import type { ExportLoadFormalRequest } from '../../src/shared/export-types';
import { buildProject, IDS } from '../unit/domain/testProject';

const faults = vi.hoisted(() => ({ rejectedDestination: '', count: 0 }));
vi.mock('node:fs/promises', async importOriginal => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return { ...original, link: (source: string, destination: string) => {
    // Fail just the first attempt to link the validated new file. The same
    // production replacement mechanism must restore the backed-up old file.
    if (String(destination) === faults.rejectedDestination) {
      faults.rejectedDestination = '';
      faults.count++;
      return Promise.reject(Object.assign(new Error('Simulated sharing violation'), { code: 'EBUSY' }));
    }
    return original.link(source, destination);
  } };
});

const run = promisify(execFile);
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const image = (red: number) => Uint8Array.from(encodeRgbaPng({
  width: 16, height: 16,
  data: Uint8Array.from({ length: 16 * 16 * 4 }, (_, index) => [red, 41, 47, 255][index % 4]!),
}));

it('keeps frozen A isolated from live B and protects the playable old film through queue and replacement failures', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-frozen-delivery-')));
  vi.stubEnv('PANDA_STAGE_EXPORT_INDEPENDENT_MP4', '1');
  let resumeCapture: (() => void) | undefined;
  let pendingCompletion: Promise<FullProbeExportResult> | undefined;
  let current: TrackedProjectSnapshot | null = null;
  let queue: ExportQueue | undefined;
  const preparation = new ExportPreparationService({
    fileStore: new NodeExportPreparationFileStore(path.join(root, 'preparations')),
    getCurrentProjectSnapshot: () => current,
  });
  try {
    const onWindows = process.platform === 'win32';
    const executable = process.env.PANDA_STAGE_FFMPEG_PATH ?? (onWindows
      ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe') : 'ffmpeg');
    const ffmpegPath = path.isAbsolute(executable) ? executable : (await run('which', [executable], { timeout: 5000 })).stdout.trim();
    const ffprobePath = process.env.PANDA_STAGE_FFPROBE_PATH ?? (onWindows
      ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe') : 'ffprobe');
    const adapter = new FFmpegAdapter({ ffmpegPath, ffprobePath });
    const fs = new FileSystemService(path.join(root, 'work'), {
      inspectWindowsVolume: async () => ({ driveType: 'Fixed', fileSystem: 'NTFS' }),
    });
    const projectRoot = path.join(root, 'episode.pandastage');
    const filmA = path.join(root, 'frozen-a.mp4'), filmB = path.join(root, 'previous-b.mp4');
    const oldAudioRef = path.join(root, 'a.wav'), newAudioRef = path.join(root, 'b.wav');
    await Promise.all([[oldAudioRef, 350], [newAudioRef, 930]].map(async ([file, frequency]) => {
      await run(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=' + frequency + ':duration=0.35', String(file)], { timeout: 5000 });
    }));
    const [audioA, audioB] = await Promise.all([readFile(oldAudioRef), readFile(newAudioRef)]);
    const base = buildProject(), original = base.shots[0]!;
    const background = original.layers.find(layer => layer.id === original.backgroundLayerId)!;
    const imageTemplate = base.assets.find(asset => asset.id === IDS.assetBg)!;
    const secondImageId = randomUUID(), audioId = randomUUID();
    const commonImage = image(25), aImage = image(90), bImage = image(215);
    const firstAsset = { ...imageTemplate, relativePath: 'assets/common.png', width: 16, height: 16, sha256: sha(commonImage) };
    const firstShot = { ...original, durationMs: 2000, audioClips: [], dialogues: [], timelineEvents: [],
      layers: [background] };
    const secondShot = { ...firstShot, id: randomUUID(), name: '听者切镜', durationMs: 1000,
      layers: [{ ...background, source: { kind: 'asset' as const, assetId: secondImageId } }] };
    const edition = (name: string, visual: Uint8Array, voice: Uint8Array) => new AudioClipService().create(
      ProjectSchema.parse({ ...base, name, shots: [firstShot, secondShot],
        assets: [...base.assets.filter(asset => asset.id !== firstAsset.id), firstAsset, { ...firstAsset, id: secondImageId, relativePath: 'assets/listener.png', sha256: sha(visual) }, {
          id: audioId, kind: 'audio', name: '同期声', relativePath: 'assets/tone.wav', mimeType: 'audio/wav', durationMs: 350,
          sha256: sha(voice), metadata: { status: 'ready', warnings: [] },
        }] }), { shotId: secondShot.id, assetId: audioId, role: 'sfx', startMs: 25 });
    const a = edition('A', aImage, audioA), b = edition('B', bImage, audioB);
    const disk = new ProjectFileSystemService();
    await disk.createProjectTree(projectRoot);
    await disk.writeProjectFileAtomically(projectRoot, JSON.stringify(b));
    await writeFile(path.join(projectRoot, 'assets', 'common.png'), commonImage);
    const save = new ProjectService();
    async function editAndSave(project: Project, picture: Uint8Array, audio: Uint8Array, revision: number) {
      await Promise.all([writeFile(path.join(projectRoot, 'assets', 'listener.png'), picture),
        writeFile(path.join(projectRoot, 'assets', 'tone.wav'), audio)]);
      await save.save(projectRoot, project, revision);
      current = { project: (await save.open(projectRoot)).project, revision, dirty: false, openInstanceId: 1 };
    }
    let loaded: ExportLoadFormalRequest;
    let captureStarted: (() => void) | undefined;
    let capturedA = false;
    const renderer: FrameRenderer = {
      visualCacheIdentity: 'frozen-delivery-fixture',
      loadProbe: async () => { throw new Error('Expected formal renderer'); },
      loadFormal: async request => { loaded = request; return { jobId: request.jobId, acknowledged: true }; },
      renderFrame: async request => {
        const isSecond = request.shotId === secondShot.id;
        const selected = loaded.media.find(asset => asset.assetId === (isSecond ? secondImageId : IDS.assetBg));
        if (!selected) throw new Error('Expected frozen visual asset.');
        if (isSecond && loaded.project.name === 'A' && captureStarted) {
          const ready = captureStarted;
          captureStarted = undefined;
          await new Promise<void>(resolve => { resumeCapture = resolve; ready(); });
          capturedA = true;
        }
        expect(selected.bytes).toEqual(isSecond ? loaded.project.name === 'A' ? aImage : bImage : commonImage);
        const width = loaded.renderSettings!.width, height = loaded.renderSettings!.height;
        if (width === 16 && height === 16) return { ...request, width, height, pngBytes: Uint8Array.from(selected.bytes) };
        // This fixture substitutes representative source pixels for the hidden
        // renderer; the adapter still writes and probes real MP4 and audio.
        const color = isSecond ? loaded.project.name === 'A' ? 90 : 215 : 25;
        return { ...request, width, height, pngBytes: Uint8Array.from(encodeRgbaPng({ width, height,
          data: Uint8Array.from({ length: width * height * 4 }, (_, i) => [color, 41, 47, 255][i % 4]!) })) };
      },
      cancelJob: () => false,
    };
    const exporter = new ExportService(renderer, fs, adapter,
      new ExportVisualIntermediate(path.join(root, 'cache'), 'frozen-delivery-fixture'));
    const options = { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width: 16, height: 16, fps: 24 as const, audio: true };
    async function start(target: string, pause?: Promise<void>) {
      if (!current) throw new Error('Expected a tracked Project snapshot.');
      const { project, revision, dirty, openInstanceId } = current;
      const chosen = await preparation.selectOutput({ projectRoot, projectId: project.id,
        projectName: project.name, openInstanceId: openInstanceId! }, target, async () => true);
      if (chosen.status !== 'selected') throw new Error(JSON.stringify(chosen));
      const check = await preparation.prepare({ selectionId: chosen.selectionId, attemptId: randomUUID(),
        projectRoot, projectId: project.id, project, revision, dirty, openInstanceId: openInstanceId!,
        cameraMode: 'static', output: options });
      if (check.status !== 'PREPARATION_READY') throw new Error(JSON.stringify(check));
      const { snapshotId } = check.candidate;
      const frozen = await preparation.acquireCandidateForExport(snapshotId);
      const handle = exporter.startFormalExport(frozen, () => preparation.assertOutputTargetUnchanged(snapshotId));
      const completion = handle.completion.then(
        async result => { await preparation.finalizeCandidateExport(snapshotId); return result; },
        async (error: unknown) => { await preparation.retainCandidateForRetry(snapshotId); throw error; },
      );
      pendingCompletion = completion;
      if (pause) await Promise.race([pause, completion.then(() => { throw new Error('Export ended before the edited shot.'); })]);
      return { handle, completion, frozen };
    }
    const frames = async (film: string, select: '0:v:0' | '0:a:0') => (await run(ffmpegPath,
      ['-v', 'error', '-i', film, '-map', select, '-f', 'framemd5', '-'], { timeout: 5000 })).stdout;
    const frameHashes = (output: string) => output.split('\n').filter(line => /^0,/u.test(line)).map(line => line.split(',').at(-1)?.trim());

    await editAndSave(b, bImage, audioB, 1);
    const old = await (await start(filmB)).completion;
    const oldBytes = await readFile(filmB);
    const oldVoice = await frames(filmB, '0:a:0');
    const oldPixels = frameHashes(await frames(filmB, '0:v:0'));
    expect(old.probe).toMatchObject({ frameCount: 72, hasAudio: true });
    expect(old.exportStats).toMatchObject({ renderedFrames: 72, encoderInputFrames: 72, encodedReuseFrames: 0,
      executionWork: { encoder: 'software', foregroundYield: { resumedTurns: 0 },
        renderPressure: { peakPendingWrites: expect.any(Number), mainMemory: { rssPeak: expect.any(Number) } },
        ffmpegProcessSamples: { stages: { 'drawing-encoding': { count: expect.any(Number), sampledPeak: expect.any(Number) },
          verification: { count: expect.any(Number), sampledPeak: expect.any(Number) } } } },
      intervals: { independentSegmentsMs: expect.any(Number), probeMs: expect.any(Number) } });
    const coldPressure = old.exportStats!.executionWork!;
    expect(coldPressure.renderPressure!.peakPendingWrites).toBeGreaterThan(0);
    const memory = coldPressure.renderPressure!.mainMemory;
    expect(memory.rssPeak).toBeGreaterThanOrEqual(Math.max(memory.rssStart, memory.rssEnd));
    expect(memory.heapUsedPeak).toBeGreaterThanOrEqual(Math.max(memory.heapUsedStart, memory.heapUsedEnd));
    const samples = coldPressure.ffmpegProcessSamples!;
    const sampledStages = Object.values(samples.stages!);
    expect(samples.count).toBe(sampledStages.reduce((sum, stage) => sum + stage.count, 0));
    expect(samples.sampledPeak).toBe(Math.max(...sampledStages.map(stage => stage.sampledPeak)));
    // This cold delivery either uses an independently measured mix + mux,
    // or a combined operation; never invent an independent mix measurement.
    expect(samples.stages?.['audio-composition'] ?? samples.stages?.['audio-mix']).toBeDefined();
    await editAndSave(a, aImage, audioA, 2);
    const inFlight = await start(filmA, new Promise<void>(resolve => { captureStarted = resolve; }));
    expect(inFlight.frozen.candidate).toMatchObject({ revision: 2, project: { name: 'A' } });
    expect(exporter.getJob(inFlight.handle.jobId)).toMatchObject({ status: 'running' });
    await editAndSave(b, bImage, audioB, 3);
    expect((await new ProjectService().open(projectRoot)).project.name).toBe('B');
    resumeCapture!();
    const done = await inFlight.completion;
    expect(capturedA).toBe(true);
    expect(done.probe).toMatchObject({ frameCount: 72, hasAudio: true, audioCodecName: 'aac' });
    expect(done.exportStats, done.diagnostics?.join('；')).toMatchObject({ route: 'segments', encodedReuseFrames: 48, renderedFrames: 24,
      executionWork: { encoder: 'software-and-reuse' } });
    const aPixels = frameHashes(await frames(filmA, '0:v:0'));
    expect(aPixels).toHaveLength(72);
    expect(aPixels.slice(0, 48)).toEqual(oldPixels.slice(0, 48));
    expect(aPixels.slice(48)).not.toEqual(oldPixels.slice(48));
    // Mix the known A source independently without the frozen candidate,
    // renderer, cached soundtrack or published film. Compare decoded samples
    // and timestamps, not just inequality with B (which would permit silence).
    const aAudioControl = path.join(root, 'a-independent-mix.m4a');
    const aClip = a.shots[1]!.audioClips[0]!;
    await adapter.renderFormalMp4Soundtrack(buildFormalExportAudioMixPlan(3000, [{
      clipId: aClip.id, assetId: audioId, role: 'sfx', sourcePath: oldAudioRef,
      startMs: 2025, endMs: 2375, offsetMs: 0, volume: 1,
    }]), aAudioControl, new AbortController().signal);
    const aVoice = await frames(filmA, '0:a:0');
    expect(aVoice).toEqual(await frames(aAudioControl, '0:a:0'));
    expect(aVoice).not.toEqual(oldVoice);

    await editAndSave(a, aImage, audioA, 4);
    faults.rejectedDestination = filmB;
    const failed = await start(filmB);
    await expect(failed.completion).rejects.toThrow('Simulated sharing violation');
    expect(faults.count).toBe(1);
    expect(exporter.getJob(failed.handle.jobId)).toMatchObject({ status: 'failed' });
    expect(exporter.getCompletedOutputPath(failed.handle.jobId)).toBeNull();
    const failedSnapshotId = failed.frozen.candidate.snapshotId;
    expect(await preparation.getSnapshotRetryStatus(failedSnapshotId)).toMatchObject({ available: true });
    await editAndSave(b, bImage, audioB, 5);
    await expect(preparation.acquireCandidateForExport(failedSnapshotId)).rejects.toThrow('PROJECT_SNAPSHOT_CHANGED');
    expect(await readFile(filmB)).toEqual(oldBytes);
    expect(await frames(filmB, '0:a:0')).toBe(oldVoice);

    // A separate persisted acceptance must still use only its owned media
    // after reopening the queue. B is playable and has the same live asset
    // paths/IDs, but its different bytes cannot fill a hole in A.
    const queueRoot = path.join(root, 'queue');
    const queueStore = new ExportQueueStore(queueRoot, {
      encryptStringAsync: async value => Buffer.from(value),
      decryptStringAsync: async bytes => ({ result: bytes.toString(), shouldReEncrypt: false }),
    }, { getCurrentProjectSnapshot: () => current });
    queue = new ExportQueue(queueStore, exporter);
    await queue.open();
    await queue.command({ kind: 'pause' });
    const scheduled: Array<{ jobId: string; revision: number; filename: string; byteLength: number; sha256: string }> = [];
    for (const assetId of [secondImageId, audioId]) {
      await editAndSave(a, aImage, audioA, assetId === secondImageId ? 6 : 7);
      if (!current) throw new Error('Expected the authored A snapshot.');
      const jobId = randomUUID();
      await queue.submit(projectRoot, current, { jobId, outputPath: filmB, startPaused: true,
        target: { format: 'mp4', output: options, overwrite: true, scope: { kind: 'project' } } });
      await vi.waitFor(async () => expect(await queue!.command({ kind: 'status', jobId }))
        .toMatchObject({ projectName: 'A', state: 'paused', attempts: 0 }), { timeout: 5000 });
      const paused = QueueReceiptSchema.parse(await queue.command({ kind: 'status', jobId }));
      if (!paused.snapshotId) throw new Error('Expected persistent freeze evidence.');
      const frozen = await queueStore.candidate(paused.snapshotId, jobId);
      const asset = frozen.mediaManifest.find(entry => entry.assetId === assetId);
      if (!asset) throw new Error('Expected an owned A asset.');
      const filename = frozenAssetPath(path.join(queueRoot, paused.snapshotId), asset.contentHandleId, asset.mimeType);
      const original = await readFile(filename);
      expect(sha(original)).toBe(asset.sha256);
      scheduled.push({ jobId, revision: paused.revision, filename, byteLength: original.byteLength, sha256: asset.sha256 });
    }
    await editAndSave(b, bImage, audioB, 8);
    expect((await new ProjectService().open(projectRoot)).project.name).toBe('B');
    expect(await readFile(path.join(projectRoot, 'assets', 'listener.png'))).toEqual(Buffer.from(bImage));
    expect(await readFile(path.join(projectRoot, 'assets', 'tone.wav'))).toEqual(audioB);
    await unlink(scheduled[0]!.filename);
    // Equally long B audio is insufficient: only A's frozen hash is valid.
    expect(audioB.byteLength).toBe(scheduled[1]!.byteLength);
    expect(sha(audioB)).not.toBe(scheduled[1]!.sha256);
    await writeFile(scheduled[1]!.filename, audioB);
    queue.close();
    queue = new ExportQueue(queueStore, exporter);
    await queue.open();
    const started = vi.spyOn(exporter, 'startFormalExport');
    const rendererCapture = vi.spyOn(renderer, 'renderFrame');
    try {
      for (const { jobId } of scheduled) await queue.command({ kind: 'resume', jobId });
      await queue.command({ kind: 'resume' });
      const verifyUnavailable = async (item: typeof scheduled[number]) => {
        await vi.waitFor(async () => {
          const state = await queue!.command({ kind: 'status', jobId: item.jobId });
          expect(state).toMatchObject({ state: 'attention', reason: 'FROZEN_INPUT_UNAVAILABLE',
            projectName: 'A', revision: item.revision, attempts: 1 });
          expect(state).not.toHaveProperty('media');
          expect(state).not.toHaveProperty('completedAt');
        }, { timeout: 5000 });
      };
      await Promise.all(scheduled.map(verifyUnavailable));
      expect(await queue.command({ kind: 'retry', jobId: scheduled[0]!.jobId }))
        .toMatchObject({ state: 'queued', attempts: 0 });
      await verifyUnavailable(scheduled[0]!);
      // Image verification is eager; audio holds its exact owned locator
      // until AV preparation. Neither fault lets frame rendering begin.
      expect(started.mock.calls.map(([input]) => input.candidate.attemptId)).toEqual([scheduled[1]!.jobId]);
      expect(rendererCapture).not.toHaveBeenCalled();
      expect(await readFile(filmB)).toEqual(oldBytes);
      expect(await frames(filmB, '0:a:0')).toBe(oldVoice);
    } finally { started.mockRestore(); rendererCapture.mockRestore(); }
    // Same source sequence + exact same source revision yields two independent
    // real MP4s through the actual GUI queue handoff, never touching filmB.
    const sequenceId = randomUUID(), portraitId = randomUUID();
    const shared = saveSequencePresentation(saveEditorialSequence(a, {
      id: sequenceId, name: '共同表演', occurrences: [...a.shots].reverse().map(shot => ({
        id: randomUUID(), shotId: shot.id, sourceInMs: 0, sourceOutMs: shot.durationMs,
      })), subtitleCues: [{ id: randomUUID(), text: 'Contact', startMs: 2100, endMs: 2500 }],
    }), sequenceId, { id: portraitId, name: '竖版', width: 18, height: 32, fit: 'cover', cropPosition: .8, subtitleFit: 'viewport' });
    await editAndSave(shared, aImage, audioA, 9);
    const snapshot = current as TrackedProjectSnapshot | null;
    if (!snapshot) throw new Error('Expected shared cut');
    const horizontal = path.join(root, 'both.mp4'), vertical = path.join(root, 'both-竖版.mp4');
    const gif = path.join(root, 'both.gif'), png = path.join(root, 'both-PNG');
    const context = { projectRoot, projectId: snapshot.project.id, openInstanceId: snapshot.openInstanceId! };
    const selected = await preparation.selectOutput({ ...context, projectName: shared.name }, horizontal);
    expect(selected.status).toBe('selected');
    if (selected.status !== 'selected') throw new Error('Expected a new location');
    const prepared = await preparation.prepare({ ...context, selectionId: selected.selectionId, attemptId: randomUUID(),
      project: snapshot.project, revision: snapshot.revision, dirty: false, cameraMode: 'static',
      scope: { kind: 'sequence', sequenceId }, output: { ...options, width: 32, height: 18 } });
    if (prepared.status !== 'PREPARATION_READY') throw new Error(JSON.stringify(prepared));
    await queue.accept(await preparation.acquireCandidateForExport(prepared.candidate.snapshotId), undefined, undefined, portraitId, ['gif', 'png-sequence'], 'delivery');
    await preparation.finalizeCandidateExport(prepared.candidate.snapshotId);
    await vi.waitFor(async () => {
      const page = await queue!.command({ kind: 'list' });
      if (!('items' in page)) throw new Error('Expected queue');
      const pair = page.items.filter(row => [horizontal, vertical, gif, png].includes(row.outputPath));
      expect(pair).toHaveLength(4);
      expect(new Set(pair.map(row => row.jobId)).size).toBe(4);
      expect(pair.every(row => row.revision === 9 && row.purpose === 'delivery' && row.deliverySpec?.scope.kind === 'sequence')).toBe(true);
      expect(new Set(pair.map(row => row.snapshotId)).size).toBe(4);
      expect(pair.find(row => row.outputPath === horizontal)?.deliverySpec?.renderSettings).toMatchObject({ width: 32, height: 18, fps: 24 });
      expect(pair.find(row => row.outputPath === vertical)?.deliverySpec).toMatchObject({ presentationId: portraitId, renderSettings: { width: 18, height: 32, fps: 24 } });
      expect(pair.find(row => row.outputPath === gif)?.deliverySpec?.renderSettings).toMatchObject({ audio: false });
      expect(pair.find(row => row.outputPath === png)?.deliverySpec?.renderSettings).toMatchObject({ audio: false });
      expect(pair.every(row => row.state === 'completed')).toBe(true);
      expect(pair.find(row => row.outputPath === horizontal)?.stats?.executionWork).toMatchObject({
        encoder: expect.any(String), hardwareEvaluation: expect.any(String),
        ffmpegProcessSamples: { count: expect.any(Number), sampledPeak: expect.any(Number), stages: { verification: { count: expect.any(Number) } } },
        renderPressure: { peakPendingWrites: expect.any(Number), mainMemory: { rssPeak: expect.any(Number) } },
      });
      expect(pair.find(row => row.outputPath === horizontal)?.media).toMatchObject({ width: 32, height: 18, audio: 'aac', frames: 72 });
      expect(pair.find(row => row.outputPath === vertical)?.media).toMatchObject({ width: 18, height: 32, audio: 'aac', frames: 72 });
      expect(pair.find(row => row.outputPath === gif)?.media).toMatchObject({ width: 32, height: 18, frames: 72 });
      expect(pair.find(row => row.outputPath === png)).toMatchObject({ totalFrames: 72, completedFrames: 72, stats: { encoderInputFrames: 0 } });
    }, { timeout: 25_000 });
    expect(await adapter.probeVideo(gif)).toMatchObject({ codecName: 'gif', hasAudio: false, frameCount: 72 });
    expect((await readdir(png)).sort()).toEqual(Array.from({ length: 72 }, (_, i) => 'frame_' + String(i).padStart(6, '0') + '.png'));
    expect(decodeRgbaPng(await readFile(path.join(png, 'frame_000000.png')))).toMatchObject({ width: 32, height: 18 });
    expect(decodeRgbaPng(await readFile(path.join(png, 'frame_000000.png'))).data[0]).toBe(90);
    expect(decodeRgbaPng(await readFile(path.join(png, 'frame_000071.png'))).data[0]).toBe(25);
    expect(await frames(horizontal, '0:a:0')).toEqual(await frames(vertical, '0:a:0'));
    // Explicit CLI-equivalent batch: the conflicting GIF never replaces
    // the valid copy; the independent image sequence still publishes.
    const oldGif = await readFile(gif), shortSequence = path.join(root, 'short-frames');
    const scope = { kind: 'shot' as const, shotId: firstShot.id };
    const jobs = [randomUUID(), randomUUID()];
    const { deliveries } = await queue.submitMany(projectRoot, snapshot, [
      { jobId: jobs[0]!, outputPath: gif, target: { format: 'gif', scope, output: { ...options, audio: false } } },
      { jobId: jobs[1]!, outputPath: shortSequence, target: { format: 'png-sequence', scope,
        options: { shotId: firstShot.id, transparent: false }, output: { ...options, audio: false } } },
    ]);
    expect(deliveries[0]).toMatchObject({ ok: false, reason: 'OUTPUT_TARGET_CHANGED' });
    expect(deliveries[1]).toMatchObject({ ok: true });
    await vi.waitFor(async () => {
      expect(QueueReceiptSchema.parse(await queue!.command({ kind: 'status', jobId: jobs[1]! }))).toMatchObject({ state: 'completed', completedFrames: 48 });
    }, { timeout: 10_000 });
    expect(await readFile(gif)).toEqual(oldGif);
    expect(await readdir(shortSequence)).toHaveLength(48);

    expect(await readFile(filmB)).toEqual(oldBytes);
    const reopened = await new ProjectService().open(projectRoot);
    expect(reopened.project.editorialSequences?.find(row => row.id === sequenceId)?.subtitleCues).toEqual(shared.editorialSequences?.[0]?.subtitleCues);

  } finally {
    queue?.close();
    resumeCapture?.();
    await pendingCompletion?.catch(() => undefined);
    await preparation.dispose();
    faults.rejectedDestination = '';
    faults.count = 0;
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 70_000);
