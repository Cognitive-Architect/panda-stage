import { execFile } from 'node:child_process';
import { hash, randomUUID } from 'node:crypto';
import { lstat, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { ShotService } from '../../src/domain/services/ShotService';
import { createDesktopAutomationAssetImporter } from '../../src/main/ipc/desktop-automation-asset-import';
import { previewDesktopLibrary } from '../../src/main/ipc/desktop-automation-library';
import { AssetImportService } from '../../src/main/services/AssetImportService';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { FFmpegThumbnailGenerator } from '../../src/main/services/ThumbnailService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { selectedSourceVersion } from '../../src/main/services/selected-source-version';
import { executeDesktopAssetImport } from '../../src/renderer/shell/desktopAutomationAssetImport';
import { editorProjectStore as store } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema, DesktopLibraryCommandSchema } from '../../src/shared/desktop-automation-api';
import { readWaveMetadata } from '../../src/shared/wave-audio-metadata';

const ffmpegPath = process.env.PANDA_TEST_FFMPEG ??
  (process.platform === 'win32' ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe') : 'ffmpeg');
const media = new FFmpegAdapter({ ffmpegPath, ffprobePath: process.platform === 'win32'
  ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe') : 'ffprobe' });

it('keeps late sound aligned, rejects empty cuts, and places the selected original audio in one undo step', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'arsenal-audio-')));
  try {
    const relativePath = '海风.mov';
    const file = path.join(root, relativePath);
    await promisify(execFile)(ffmpegPath, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=red:size=96x54:rate=10:d=2',
      '-itsoffset', '0.45', '-f', 'lavfi', '-i', 'anoisesrc=color=pink:duration=0.8:sample_rate=48000:seed=18',
      '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'mpeg4', '-c:a', 'pcm_s16le', file]);
    const expectedSource = selectedSourceVersion(await lstat(file, { bigint: true }));
    const referenceRange = { startMs: 150, endMs: 710 };
    const read = async (mode: 'preview' | 'select', motion?: true | 'with-audio', verifyVideo?: true) => {
      const command = DesktopLibraryCommandSchema.parse({ name: 'library.preview', mode,
        candidates: [{ root, relativePath, expectedSource, referenceRange, motion, verifyVideo }] });
      if (command.name !== 'library.preview') throw Error('preview required');
      const result = await previewDesktopLibrary(command, new FFmpegThumbnailGenerator(ffmpegPath),
        new AbortController().signal, undefined, undefined, media);
      if (!result.ok) throw Error(result.message);
      return (result.data.results as { motionBase64?: string; videoAudioCommand?: { name: string; params: object } }[])[0]!;
    };
    expect(await read('preview')).toMatchObject({ status: 'ready', hasAudio: true,
      levels: { preview: 'supported', use: 'supported', edit: 'unverified' },
      videoAudioCommand: { name: 'asset.import', params: { referenceRange, videoAudio: {} } } });
    const previewFile = path.join(root, 'preview.webm');
    const audible = await read('preview', 'with-audio');
    expect(audible).toMatchObject({ motionDurationMs: 560, motionBase64: expect.any(String) });
    await writeFile(previewFile, Buffer.from(audible.motionBase64!, 'base64'));
    expect((await media.probeReferenceVideo(previewFile)).hasAudio).toBe(true);
    const silent = await read('preview', true);
    await writeFile(previewFile, Buffer.from(silent.motionBase64!, 'base64'));
    expect((await media.probeReferenceVideo(previewFile)).hasAudio).toBe(false);
    const chosen = await read('select');
    const digest = hash('sha256', await readFile(file));
    expect(await read('preview', undefined, true)).toMatchObject({ videoSourceVersion: expect.stringContaining(digest),
      videoEvidence: { range: referenceRange, hasAudio: true },
      videoAudioCommand: { name: 'asset.import', params: { expectedSourceVersion: expect.stringContaining(digest), referenceRange } } });
    expect(chosen).toMatchObject({ status: 'selected', levels: { preview: 'unverified' }, videoAudioCommand: { name: 'asset.import',
      params: { paths: [file], referenceRange, expectedSourceVersion: expect.stringContaining(digest), videoAudio: {} } } });
    const projectService = new ProjectService();
    const doc = await projectService.createAt(root, '潮汐', { name: '潮汐' });
    const project = new ShotService().create(doc.project, { name: '沙滩', durationMs: 2000 });
    const shotId = project.shots[0]!.id;
    store.open(doc.projectRoot, project);
    const readSnapshot = () => ({ ...store.getSnapshot()!, openInstanceId: store.getProjectInstanceId() });
    const importAssets = createDesktopAutomationAssetImporter(new AssetImportService({
      projectService, getCurrentProjectSnapshot: readSnapshot,
    }), readSnapshot, media);
    const session = { sessionId: randomUUID(), projectId: project.id, instanceId: store.getProjectInstanceId() };
    const submit = (params: object = {}) => {
      const request = DesktopAutomationRendererRequestSchema.parse({
        requestId: randomUUID(), appVersion: '0.1.0', sessionId: session.sessionId, deadlineMs: Date.now() + 15000,
        command: { ...chosen.videoAudioCommand!.params, ...params, name: 'asset.import', session,
          expectedRevision: store.getSnapshot()!.revision },
      });
      const command = request.command;
      if (command.name !== 'asset.import') throw Error('expected asset.import');
      return executeDesktopAssetImport(request, command, { importAssets: () => importAssets(doc.projectRoot, command) },
        async () => undefined, () => true);
    };
    const place = (startTimeMs: number) => submit({ videoAudio: { placement: { shotId, startTimeMs } } });
    expect(await submit({ videoFrames: {} })).toMatchObject({ ok: false });
    expect(await submit({ referenceRange: { startMs: 10, endMs: 110 } })).toMatchObject({ ok: false });
    expect(await place(2000)).toMatchObject({ ok: false });
    expect(await readdir(path.join(doc.projectRoot, 'assets'))).toEqual([]);
    expect(store.getSnapshot()!.project).toEqual(project);
    const result = await place(370);
    if (!result.ok) throw Error(result.message);
    expect(result).toMatchObject({ ok: true, data: { allSucceeded: true, editorSynced: true, audioClipId: expect.any(String),
      results: [{ status: 'imported', assetKind: 'audio' }] } });
    const saved = store.getSnapshot()!;
    expect(saved.project.animations).toHaveLength(0);
    const shot = saved.project.shots[0]!;
    expect(shot.layers).toHaveLength(0);
    const asset = saved.project.assets[0]!;
    expect(shot.audioClips).toMatchObject([{ role: 'sfx', assetId: asset.id, offsetMs: 0, startMs: 370, endMs: 930 }]);
    expect(asset).toMatchObject({ kind: 'audio', durationMs: 560, mimeType: 'audio/wav',
      videoExtract: { sourceBasename: relativePath, sourceSha256: digest, ...referenceRange } });
    const bytes = await readFile(path.join(doc.projectRoot, asset.relativePath));
    const wave = readWaveMetadata(bytes)!;
    expect(wave).toMatchObject({ sampleRate: 48000, channels: 2, dataBytes: 560 * 192 });
    const pcm = bytes.subarray(wave.dataOffset!);
    expect(pcm.findIndex(byte => byte !== 0)).toBe(300 * 192);
    expect(await submit()).toMatchObject({ ok: true, data: { changed: false,
      results: [{ status: 'duplicate', assetId: asset.id }] } });
    expect(store.getSnapshot()!.revision).toBe(saved.revision);
    expect(store.undo()).toBe(true);
    expect(store.getSnapshot()!.project).toEqual(project);
    expect(store.redo()).toBe(true);
    const revised = { startMs: 300, endMs: 1000 };
    const both = { videoAudio: undefined, videoFrames: { withAudio: true, placement: { shotId, startTimeMs: 600 },
      picture: { crop: { left: 0.25, top: 0, right: 0.75, bottom: 1 } } } };
    expect(await submit({ ...both, referenceRange: { startMs: 10, endMs: 110 } })).toMatchObject({ ok: false });
    expect(store.getSnapshot()!.project).toEqual(saved.project);
    const placed = await submit({ ...both, referenceRange: revised });
    if (!placed.ok) throw Error(placed.message);
    expect(placed).toMatchObject({ data: { allSucceeded: true, frameCount: 7, durationMs: 700,
      layerId: expect.any(String), audioClipId: expect.any(String) } });
    const withPair = store.getSnapshot()!.project;
    const current = withPair.shots[0]!;
    expect(current.audioClips[0]).toEqual(shot.audioClips[0]);
    expect(current.audioClips[1]).toMatchObject({ startMs: 600, endMs: 1300, offsetMs: 0 });
    const sound = withPair.assets.find(row => row.id === current.audioClips[1]!.assetId)!;
    expect(sound).toMatchObject({ kind: 'audio', durationMs: 700, videoExtract: {
      sourceBasename: relativePath, sourceSha256: digest, ...revised } });
    expect(current.layers[0]).toMatchObject({ startTimeMs: 600, source: { animationId: withPair.animations[0]!.id } });
    expect(withPair.animations[0]).toMatchObject({ durationMs: 700, source: { mediaRange: revised, sha256: digest,
      canvas: { width: 48, height: 54 } } });
    expect(withPair.animations[0]!.frames.at(-1)).toMatchObject({ startMs: 600, durationMs: 100 });
    expect(store.undo()).toBe(true);
    expect(store.getSnapshot()!.project).toEqual(saved.project);
    expect(store.redo()).toBe(true);
    await rm(file);
    expect((await projectService.openReadOnly(doc.projectRoot)).project).toEqual(withPair);
    expect(await submit({ ...both, referenceRange: revised })).toMatchObject({ ok: false });
    expect(store.getSnapshot()!.project).toEqual(withPair);
  } finally {
    store.clear();
    await rm(root, { recursive: true, force: true });
  }
}, 20000);
