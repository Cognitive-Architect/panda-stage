import { execFile } from 'node:child_process';
import { hash, randomUUID } from 'node:crypto';
import { lstat, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { ShotService } from '../../src/domain/services/ShotService';
import { AudioClipService } from '../../src/domain/services/AudioClipService';
import { AssetImportService } from '../../src/main/services/AssetImportService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { createDesktopAutomationAssetImporter } from '../../src/main/ipc/desktop-automation-asset-import';
import { previewDesktopLibrary } from '../../src/main/ipc/desktop-automation-library';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { selectedSourceVersion } from '../../src/main/services/selected-source-version';
import { DesktopLibraryCommandSchema } from '../../src/shared/desktop-automation-api';
import { readWaveMetadata } from '../../src/shared/wave-audio-metadata';

const cleanup = vi.hoisted(() => ({ pause: undefined as (() => Promise<void>) | undefined }));
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, rm: async (...args: Parameters<typeof fs.rm>) => {
    if (String(args[0]).includes('panda-library-preview-')) await cleanup.pause?.();
    return fs.rm(...args);
  } };
});

const ffmpegPath = process.env.PANDA_TEST_FFMPEG ??
  (process.platform === 'win32' ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe') : 'ffmpeg');
const media = new FFmpegAdapter({ ffmpegPath, ffprobePath: process.platform === 'win32'
  ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe') : 'ffprobe' });

it('pins the selected audio bytes and exposes the actual decoded source interval, not a longer requested interval', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'arsenal-audio-pin-')));
  try {
    const relativePath = '门声.wav';
    const source = path.join(root, relativePath);
    await promisify(execFile)(ffmpegPath, ['-loglevel', 'error', '-f', 'lavfi', '-i',
      'anoisesrc=color=pink:duration=1:sample_rate=48000:seed=12', '-c:a', 'pcm_s16le', source]);
    const metadata = selectedSourceVersion(await lstat(source, { bigint: true }));
    const digest = hash('sha256', await readFile(source));
    const preview = async (expectedSource: string, startMs: number, endMs: number) => {
      const request = DesktopLibraryCommandSchema.parse({ name: 'library.preview', candidates: [{
        root, relativePath, expectedSource, verifyAudio: true, auditionRange: { startMs, endMs },
      }] });
      if (request.name !== 'library.preview') throw Error('Expected preview');
      const reply = await previewDesktopLibrary(request, undefined, new AbortController().signal, media);
      if (!reply.ok) throw Error(reply.message);
      return (reply.data.results as Array<{ status: string; audioSourceVersion?: string; audioBase64?: string; previewRange?: { startMs: number; endMs: number } }>)[0]!;
    };
    const sample = await preview(metadata, 150, 410);
    expect(sample).toMatchObject({ status: 'ready', audioSourceVersion: expect.stringContaining(digest),
      previewRange: { startMs: 150, endMs: 410 },
      nextCommand: { name: 'asset.import', params: { expectedSourceVersion: expect.stringContaining(digest) } } });
    expect(readWaveMetadata(Buffer.from(sample.audioBase64!, 'base64'))?.durationSeconds).toBeCloseTo(0.26);
    expect(await preview(sample.audioSourceVersion!, 800, 1500)).toMatchObject({
      status: 'ready', previewRange: { startMs: 800, endMs: 1000 }, audioSourceVersion: sample.audioSourceVersion,
    });
    expect(await preview(metadata + ':sha256:' + 'a'.repeat(64), 150, 410)).toMatchObject({ status: 'unavailable', reason: 'SOURCE_CHANGED' });

    const projectService = new ProjectService();
    const doc = await projectService.createAt(root, '门声工程', { name: '门声工程' });
    const project = new ShotService().create(doc.project, { name: '关门', durationMs: 2000 });
    const openInstanceId = 1;
    const snapshot = { projectRoot: doc.projectRoot, project, revision: 0, openInstanceId };
    const importer = createDesktopAutomationAssetImporter(new AssetImportService({
      projectService, audioProbe: media, getCurrentProjectSnapshot: () => snapshot,
    }), () => snapshot);
    const imported = await importer(doc.projectRoot, {
      name: 'asset.import', session: { sessionId: randomUUID(), projectId: project.id, instanceId: openInstanceId },
      expectedRevision: 0, paths: [source], expectedSourceVersion: sample.audioSourceVersion,
    });
    if (!imported.ok || imported.status !== 'completed') throw Error('Import did not complete');
    const asset = imported.results[0]!.asset!;
    expect(asset).toMatchObject({ kind: 'audio', sha256: digest, durationMs: 1000 });
    const selected = sample.previewRange!;
    const withClip = new AudioClipService().create(imported.project, { shotId: project.shots[0]!.id, assetId: asset.id,
      role: 'sfx', startMs: 370, offsetMs: selected.startMs, endMs: 370 + selected.endMs - selected.startMs });
    await projectService.save(doc.projectRoot, withClip, imported.savedRevision + 1);
    expect(hash('sha256', await readFile(source))).toBe(digest);
    await rm(source);
    const reopened = await projectService.openReadOnly(doc.projectRoot);
    expect(reopened.project.assets[0]).toMatchObject({ sha256: digest, kind: 'audio' });
    expect(reopened.project.shots[0]!.audioClips).toMatchObject([{ assetId: asset.id, role: 'sfx',
      startMs: 370, endMs: 630, offsetMs: 150 }]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 15000);

it.each(['revoke', 'abort'] as const)('does not disclose an audition when the source grant changes during scratch cleanup: %s', async mode => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'arsenal-audio-cleanup-')));
  let release = () => {};
  try {
    const relativePath = '测试声.wav';
    const file = path.join(root, relativePath);
    await promisify(execFile)(ffmpegPath, ['-loglevel', 'error', '-f', 'lavfi', '-i',
      'anoisesrc=color=pink:duration=1:sample_rate=48000:seed=32', '-c:a', 'pcm_s16le', file]);
    const request = DesktopLibraryCommandSchema.parse({ name: 'library.preview', candidates: [{
      root, relativePath, verifyAudio: true,
      expectedSource: selectedSourceVersion(await lstat(file, { bigint: true })),
      auditionRange: { startMs: 100, endMs: 300 },
    }] });
    if (request.name !== 'library.preview') throw Error('Expected preview');
    const control = new AbortController();
    let allowed = true;
    let enter = () => {};
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const blocked = new Promise<void>(resolve => { release = resolve; });
    cleanup.pause = async () => { enter(); await blocked; };
    const running = previewDesktopLibrary(request, undefined, control.signal, media, undefined, undefined, () => allowed);
    await entered;
    if (mode === 'abort') control.abort();
    else allowed = false;
    release();
    if (mode === 'abort') await expect(running).rejects.toMatchObject({ name: 'AbortError' });
    else {
      const response = await running;
      expect(response.ok).toBe(true);
      if (!response.ok) throw Error(response.message);
      const [result] = response.data.results as Record<string, unknown>[];
      expect(result).toMatchObject({ status: 'unavailable', reason: 'AGENT_PREVIEW_DISABLED' });
      expect(result).not.toHaveProperty('audioBase64');
      expect(result).not.toHaveProperty('audioSourceVersion');
      expect(result).not.toHaveProperty('nextCommand');
    }
  } finally {
    release();
    cleanup.pause = undefined;
    await rm(root, { recursive: true, force: true });
  }
}, 15000);
