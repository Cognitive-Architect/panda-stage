import { execFile } from 'node:child_process';
import { randomUUID, hash } from 'node:crypto';
import { lstat, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { previewDesktopLibrary, type LibraryVideoReader } from '../../src/main/ipc/desktop-automation-library';
import { createDesktopAutomationAssetImporter } from '../../src/main/ipc/desktop-automation-asset-import';
import { AssetImportService } from '../../src/main/services/AssetImportService';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { FFmpegThumbnailGenerator } from '../../src/main/services/ThumbnailService';
import { FlaEmbeddedVideoService } from '../../src/main/services/FlaEmbeddedVideoService';
import { encodeRgbaPng, decodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { ProjectService } from '../../src/main/services/ProjectService';
import { selectedSourceVersion, withSelectedSourceDigest } from '../../src/main/services/selected-source-version';
import { readFlaNativeVideoStream, readFlaNativeVideoFrames } from '../../src/main/services/fla-native-video-probe';
import { DesktopLibraryCommandSchema } from '../../src/shared/desktop-automation-api';
import { editorProjectStore as store } from '../../src/renderer/stores/EditorProjectStore';

const ffmpegPath = process.env.PANDA_TEST_FFMPEG ??
  (process.platform === 'win32' ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe') : 'ffmpeg');
const media = new FFmpegAdapter({ ffmpegPath, ffprobePath: process.platform === 'win32'
  ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe') : 'ffprobe' });
const exec = promisify(execFile);

it('verifies the selected original WebM alpha frame and separately reports an opaque green sample, then formally imports the pinned still', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'arsenal-verified-video-')));
  const signal = new AbortController().signal;
  try {
    const pixels = Buffer.alloc(32 * 16 * 4);
    for (let i = 0; i < pixels.length / 4; i++) {
      pixels[i * 4 + 1] = 255; pixels[i * 4 + 3] = i % 32 < 16 ? 0 : 255;
    }
    const png = path.join(root, 'source.png');
    await writeFile(png, encodeRgbaPng({ width: 32, height: 16, data: pixels }));
    const alpha = path.join(root, '透明.webm'), green = path.join(root, '绿幕.mp4');
    await exec(ffmpegPath, ['-loglevel', 'error', '-loop', '1', '-framerate', '5', '-i', png, '-frames:v', '5',
      '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-auto-alt-ref', '0', '-lossless', '1', alpha]);
    await exec(ffmpegPath, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=lime:size=32x16:rate=5:d=1',
      '-c:v', 'mpeg4', green]);
    const range = { startMs: 200, endMs: 600 };
    async function verify(file: string) {
      const metadata = selectedSourceVersion(await lstat(file, { bigint: true }));
      const command = DesktopLibraryCommandSchema.parse({ name: 'library.preview', candidates: [{ root,
        relativePath: path.basename(file), expectedSource: metadata, referenceRange: range, verifyVideo: true }] });
      if (command.name !== 'library.preview') throw Error('preview required');
      const result = await previewDesktopLibrary(command, new FFmpegThumbnailGenerator(ffmpegPath), signal, undefined, undefined, media);
      if (!result.ok) throw Error(result.message);
      return (result.data.results as { status: string; videoSourceVersion: string; videoStillCommand: { params: object }; pngBase64: string }[])[0]!;
    }
    const verified = await verify(alpha);
    const digest = hash('sha256', await readFile(alpha));
    expect(verified).toMatchObject({ status: 'ready', videoSourceVersion: expect.stringContaining(digest),
      videoEvidence: { range, alphaTagged: true, sample: { pixels: 512, transparent: expect.any(Number), greenDominantOpaque: expect.any(Number) } } });
    const rgba = decodeRgbaPng(Buffer.from(verified.pngBase64, 'base64')).data;
    expect(rgba[3]).toBe(0);
    expect(rgba[(31 * 4) + 3]).toBe(255);
    const opaque = await verify(green);
    expect(opaque).toMatchObject({ status: 'ready', videoEvidence: { alphaTagged: false,
      sample: { pixels: 512, transparent: 0, translucent: 0, greenDominantOpaque: 512 } } });
    const wrong = await previewDesktopLibrary({ name: 'library.preview', candidates: [{ root,
      relativePath: path.basename(alpha), expectedSource: withSelectedSourceDigest(selectedSourceVersion(await lstat(alpha, { bigint: true })), 'b'.repeat(64)),
      referenceRange: range, verifyVideo: true }] }, new FFmpegThumbnailGenerator(ffmpegPath), signal, undefined, undefined, media);
    expect(wrong).toMatchObject({ data: { results: [{ status: 'unavailable', reason: 'SOURCE_CHANGED' }] } });

    const projectService = new ProjectService(), doc = await projectService.createAt(root, '验证采用', { name: '验证采用' });
    store.open(doc.projectRoot, doc.project);
    const snapshot = () => ({ ...store.getSnapshot()!, openInstanceId: store.getProjectInstanceId() });
    const importer = createDesktopAutomationAssetImporter(new AssetImportService({ projectService, getCurrentProjectSnapshot: snapshot, videoProbe: media }), snapshot, media);
    const session = { sessionId: randomUUID(), projectId: doc.project.id, instanceId: store.getProjectInstanceId() };
    const command = { name: 'asset.import', session, expectedRevision: 0, ...verified.videoStillCommand.params } as Parameters<typeof importer>[1];
    const result = await importer(doc.projectRoot, command);
    expect(result).toMatchObject({ ok: true, status: 'completed' });
    const saved = await projectService.openReadOnly(doc.projectRoot);
    const asset = saved.project.assets.find(item => item.kind === 'image')!;
    expect(asset).toMatchObject({ videoExtract: { sourceSha256: digest, sourceBasename: path.basename(alpha), startMs: 200, endMs: 400 } });
    const actual = decodeRgbaPng(await readFile(path.join(doc.projectRoot, asset.relativePath))).data;
    expect(actual[3]).toBe(0);
    expect(actual[(31 * 4) + 3]).toBe(255);
    const keyed = await projectService.createAt(root, '绿幕局部', { name: '绿幕局部' });
    store.open(keyed.projectRoot, keyed.project);
    const keySession = { sessionId: randomUUID(), projectId: keyed.project.id, instanceId: store.getProjectInstanceId()! };
    expect(await importer(keyed.projectRoot, { name: 'asset.import', session: keySession, expectedRevision: 0,
      paths: [green], expectedSourceVersion: opaque.videoSourceVersion, referenceRange: range,
      videoFrames: { mode: 'still', picture: { crop: { left: 0.25, top: 0, right: 0.75, bottom: 1 }, removeGreen: true } },
    })).toMatchObject({ ok: true, status: 'completed' });
    const extracted = (await projectService.openReadOnly(keyed.projectRoot)).project.assets[0]!;
    const cut = decodeRgbaPng(await readFile(path.join(keyed.projectRoot, extracted.relativePath)));
    expect(cut).toMatchObject({ width: 16, height: 16 });
    expect(cut.data[3]).toBe(0);
    expect((await verify(green)).videoSourceVersion).toBe(opaque.videoSourceVersion);
    const refDoc = await projectService.createAt(root, '视频参考', { name: '视频参考' });
    store.open(refDoc.projectRoot, refDoc.project);
    const refSession = { sessionId: randomUUID(), projectId: refDoc.project.id, instanceId: store.getProjectInstanceId()! };
    expect(await importer(refDoc.projectRoot, { name: 'asset.import', session: refSession, expectedRevision: 0,
      paths: [alpha], expectedSourceVersion: verified.videoSourceVersion, referenceRange: range }))
      .toMatchObject({ ok: true, status: 'completed' });
    const reference = (await projectService.openReadOnly(refDoc.projectRoot)).project.assets[0]!;
    expect(reference).toMatchObject({ kind: 'video', sha256: digest,
      videoTiming: { codec: 'vp9', alphaMode: true, referenceRange: range } });
    if (reference.kind !== 'video') throw Error('Expected reference video.');
    const playback = new FlaEmbeddedVideoService({ ffmpegAdapter: media });
    try {
      for (const retainedBytes of [undefined, await readFile(alpha)]) {
        const picture = await playback.readSampleFrame({ projectRoot: refDoc.projectRoot, asset: reference, sampleIndex: 0, retainedBytes });
        if (!picture.ok) throw Error(picture.message);
        const decoded = decodeRgbaPng(picture.bytes).data;
        expect(decoded[3]).toBe(0);
        expect(decoded[31 * 4 + 3]).toBe(255);
      }
    } finally { await playback.dispose(); }
  } finally { store.clear(); await rm(root, { recursive: true, force: true }); }
}, 20_000);

it('covers the last displayed picture when the first timestamp repeats instead of showing the discarded first decode', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'arsenal-repeated-video-')));
  try {
    const source = path.join(root, 'source.mp4');
    await exec(ffmpegPath, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=red:size=16x16:rate=10:d=1', '-c:v', 'mpeg4', source]);
    const red = encodeRgbaPng({ width: 1, height: 1, data: Uint8Array.from([255, 0, 0, 255]) });
    const green = encodeRgbaPng({ width: 1, height: 1, data: Uint8Array.from([0, 255, 0, 255]) });
    const fake: LibraryVideoReader = { async probeReferenceVideo() {
      return readFlaNativeVideoFrames({ frames: [0, 0, 100, 200].map(best_effort_timestamp => ({ best_effort_timestamp, pkt_duration: 100 })) },
        readFlaNativeVideoStream({ streams: [{ codec_type: 'video', codec_name: 'mpeg4', index: 0, width: 1, height: 1, time_base: '1/1000' }] }, true));
    }, async decodeFlaVideoFramesSequential({ outputDirectory, maxFrames }) {
      expect(maxFrames).toBe(2);
      const framePaths = [red, green].map((_, i) => path.join(outputDirectory, i + '.png'));
      await Promise.all(framePaths.map((file, i) => writeFile(file, i ? green : red)));
      return { framePaths };
    } };
    const result = await previewDesktopLibrary({ name: 'library.preview', candidates: [{ root, relativePath: 'source.mp4',
      expectedSource: selectedSourceVersion(await lstat(source, { bigint: true })), verifyVideo: true }] },
      { generate: async (source, output) => writeFile(output, await readFile(source)) }, new AbortController().signal, undefined, undefined, fake);
    expect(result).toMatchObject({ data: { results: [{ status: 'ready', pngBase64: Buffer.from(green).toString('base64') }] } });
  } finally { await rm(root, { recursive: true, force: true }); }
});
