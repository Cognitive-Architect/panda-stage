import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { crc32 } from 'node:zlib';
import { expect, it } from 'vitest';
import { previewDesktopLibrary, searchDesktopLibrary, type LibraryVideoReader } from '../../src/main/ipc/desktop-automation-library';
import { createFlaSymbolBrowser } from '../../src/main/ipc/fla-symbol-browser';
import { createDesktopLibraryDirectoryIndex } from '../../src/main/ipc/desktop-automation-library-index';
import { createLibraryVisualSearch } from '../../src/main/ipc/desktop-library-visual';
import { FlaLibraryResultSchema } from '../../src/shared/fla-library-api';
import { DesktopLibraryCommandSchema } from '../../src/shared/desktop-automation-api';

const ffmpeg = process.env.PANDA_TEST_FFMPEG ??
  (process.platform === 'win32' ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe') : 'ffmpeg');

async function samples(root: string) {
  const make = async (name: string, args: string[]) => promisify(execFile)(ffmpeg, [
    '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=80x48:rate=5:duration=0.8', ...args, path.join(root, name),
  ]);
  await make('光点.apng', ['-plays', '3', '-final_delay', '1/2', '-f', 'apng']);
  const insertText = async (source: string, target: string) => {
    const png = await readFile(path.join(root, source));
    const chunk = Buffer.alloc(8192 + 12, 65);
    chunk.writeUInt32BE(8192);
    chunk.write('tEXtNote\0acTL', 4);
    chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
    await writeFile(path.join(root, target), Buffer.concat([png.subarray(0, 33), chunk, png.subarray(33)]));
  };
  await insertText('光点.apng', '透明动图.png');
  await make('光球.webp', ['-lossless', '1', '-loop', '2', '-f', 'webp']);
  await make('单张.webp', ['-frames:v', '1', '-f', 'webp']);
  await make('单张.png', ['-frames:v', '1']);
  await insertText('单张.png', '伪装.png');
}

it('finds animated PNG and WebP as motion without mixing in static pictures or trusting suffixes', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'arsenal-animated-')));
  try {
    await samples(root);
    const find = async (offset = 0, limit = 12) => {
      const command = DesktopLibraryCommandSchema.parse({ name: 'library.search', roots: [root], scope: 'media',
        extensions: ['png', 'apng', 'webp'], offset, limit });
      if (command.name !== 'library.search') throw Error('search required');
      const result = await searchDesktopLibrary(command, new AbortController().signal);
      if (!result.ok) throw Error(result.message);
      return result.data.candidates as { relativePath: string; kind: string; animatedImage: string; sourceVersion: string }[];
    };
    const all = await find();
    expect(all.map(row => [row.relativePath, row.kind, row.animatedImage])).toEqual([
      ['光点.apng', 'video', 'apng'], ['光球.webp', 'video', 'webp'], ['透明动图.png', 'video', 'apng'],
    ]);
    expect([...(await find(0, 2)), ...(await find(2, 2))]).toEqual(all);
    const [file] = all;
    const range = { startMs: 350, endMs: 910 };
    const preview = async (mode: 'preview' | 'select') => {
      const command = DesktopLibraryCommandSchema.parse({ name: 'library.preview', mode, candidates: [{
        root, relativePath: file!.relativePath, expectedSource: file!.sourceVersion, referenceRange: range, motion: true,
      }] });
      if (command.name !== 'library.preview') throw Error('preview required');
      const video: LibraryVideoReader = {
        async probeReferenceVideo() { throw Error('Unexpected movie probe'); },
        async decodeFlaVideoFramesSequential() { throw Error('Unexpected movie decode'); },
        async readAnimatedImage(request, emit) {
          expect(request).toMatchObject({ format: 'apng', mode: 'motion', range });
          await emit({ index: 1, startMs: 0, durationMs: 50, png: Uint8Array.of(1) });
          await emit({ index: 2, startMs: 50, durationMs: 200, png: Uint8Array.of(2) });
          await emit({ index: 3, startMs: 250, durationMs: 310, png: Uint8Array.of(3) });
          return { width: 80, height: 48, frameCount: 3, durationMs: 560, playCount: 3, ...range };
        },
      };
      const result = await previewDesktopLibrary(command, undefined, new AbortController().signal, undefined, undefined, video);
      if (!result.ok) throw Error(result.message);
      return result.data.results;
    };
    expect(await preview('preview')).toMatchObject([{ status: 'ready', animatedImage: 'apng', playCount: 3,
      levels: { preview: 'supported', use: 'supported', edit: 'unverified' },
      frameCount: 3, durationMs: 560, pngBase64: 'AQ==', motionFrames: [
        { durationMs: 50 }, { durationMs: 200 }, { durationMs: 310 },
      ] }]);
    expect(await preview('select')).toMatchObject([{ status: 'selected', nextCommand: { name: 'asset.import',
      params: { videoFrames: {}, referenceRange: range, expectedSourceVersion: expect.stringContaining(':sha256:') } },
      videoStillCommand: { params: { videoFrames: { mode: 'still' } } } }]);
    await copyFile(path.join(root, '单张.png'), path.join(root, '透明动图.png'));
    expect((await find()).map(row => row.relativePath)).toEqual(['光点.apng', '光球.webp']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 20000);

it('uses the first visible picture for matching and keeps animation metadata on the selected cover', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'arsenal-moving-covers-')));
  const index = createDesktopLibraryDirectoryIndex();
  const video: LibraryVideoReader = {
    async probeReferenceVideo() { throw Error('Unexpected movie probe'); },
    async decodeFlaVideoFramesSequential() { throw Error('Unexpected movie decode'); },
    async readAnimatedImage(request, emit) {
      expect(request.mode).toBe('cover');
      await emit({ index: 0, startMs: 0, durationMs: 200, png: Uint8Array.of(1) });
      return { width: 80, height: 48, frameCount: 4, startMs: 0, endMs: 800, durationMs: 800, playCount: 2 };
    },
  };
  const visual = createLibraryVisualSearch(root, index, async (_source, side) => Buffer.alloc(side * side * 4, 255),
    undefined, video);
  const browser = createFlaSymbolBrowser(() => undefined, undefined, index, { visual,
    media: { ...video, async probeAudioFile() { throw Error('Unexpected audio'); } } });
  try {
    await samples(root);
    await promisify(execFile)(ffmpeg, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=80x48:rate=5:duration=0.8',
      '-loop', '1', path.join(root, '跳灯.gif')]);
    const page = FlaLibraryResultSchema.parse(await browser.read(root, { kind: 'visual' }));
    if (page.kind !== 'pictures') throw Error('missing pictures');
    expect(page.items).toHaveLength(7);
    for (const relativePath of ['光点.apng', '光球.webp', '透明动图.png', '跳灯.gif']) {
      const { sourceVersion } = page.items.find(row => row.relativePath === relativePath)!;
      const info = { relativePath, sourceVersion };
      const result = FlaLibraryResultSchema.parse(await browser.read(root, { kind: 'thumbnail', preferBitmap: true, ...info }));
      expect(result).toMatchObject({ kind: 'thumbnail', pngBase64: 'AQ==', frameCount: 4, playCount: 2 });
      expect(await browser.read(root, { kind: 'visual', reference: info })).toMatchObject({
        kind: 'pictures', scanned: 7, skipped: 0, items: expect.arrayContaining([expect.objectContaining(info)]),
      });
    }
  } finally {
    browser.close();
    await visual.close();
    index.close();
    await rm(root, { recursive: true, force: true });
  }
});
