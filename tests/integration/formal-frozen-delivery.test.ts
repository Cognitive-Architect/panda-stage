import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { AudioClipService, buildFormalExportAudioMixPlan, ProjectSchema, type Project } from '../../src/domain';
import { ExportPreparationService, type TrackedProjectSnapshot } from '../../src/main/services/ExportPreparationService';
import { NodeExportPreparationFileStore } from '../../src/main/services/ExportPreparationFileStore';
import { ExportService, type FrameRenderer, type FullProbeExportResult } from '../../src/main/services/ExportService';
import { ExportVisualIntermediate } from '../../src/main/services/export-visual-intermediate';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { FileSystemService } from '../../src/main/services/FileSystemService';
import { ProjectFileSystemService } from '../../src/main/services/ProjectFileSystemService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../src/shared/export-output-profile';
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

it('publishes the frozen two-shot picture and audio across an editor save and restores the playable old film if commit fails', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-frozen-delivery-')));
  vi.stubEnv('PANDA_STAGE_EXPORT_INDEPENDENT_MP4', '1');
  let resumeCapture: (() => void) | undefined;
  let pendingCompletion: Promise<FullProbeExportResult> | undefined;
  let current: TrackedProjectSnapshot | null = null;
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
        return { ...request, width: 16, height: 16, pngBytes: Uint8Array.from(selected.bytes) };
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
    expect(done.exportStats, done.diagnostics?.join('；')).toMatchObject({ route: 'segments', encodedReuseFrames: 48, renderedFrames: 24 });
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
  } finally {
    resumeCapture?.();
    await pendingCompletion?.catch(() => undefined);
    await preparation.dispose();
    faults.rejectedDestination = '';
    faults.count = 0;
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 45_000);
