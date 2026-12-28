import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { FlaLibraryOperationSchema } from '../../src/shared/fla-library-api';
import { DesktopLibraryCommandSchema } from '../../src/shared/desktop-automation-api';
import { createDesktopLibraryDirectoryIndex } from '../../src/main/ipc/desktop-automation-library-index';
import { previewDesktopLibrary } from '../../src/main/ipc/desktop-automation-library';
import { createLibraryVisualSearch } from '../../src/main/ipc/desktop-library-visual';

it('filters filename fallback by both text and relative path before paging', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-visual-'));
  const index = createDesktopLibraryDirectoryIndex(root);
  const engine = createLibraryVisualSearch(root, index);
  const signal = new AbortController().signal;
  try {
    for (const folder of ['epA', 'epB']) {
      await mkdir(path.join(root, folder));
      await writeFile(path.join(root, folder, 'actor.png'), 'fixture');
    }
    await writeFile(path.join(root, 'epB', 'actor2.png'), 'fixture');
    await writeFile(path.join(root, 'epB', 'prop.png'), 'fixture');
    const command = { name: 'library.visual' as const, method: 'color-layout' as const, roots: [root],
      text: 'actor', search: 'EPB', limit: 1 };
    expect(await engine.search(command, signal)).toMatchObject({ ok: true, data: {
      method: 'filename', candidates: [{ relativePath: 'epB/actor.png' }], nextOffset: 1 } });
    expect(await engine.search({ ...command, fileOffset: 1 }, signal)).toMatchObject({ ok: true, data: {
      candidates: [{ relativePath: 'epB/actor2.png' }], nextOffset: null } });
  } finally { await engine.close(); index.close(); await rm(root, { recursive: true, force: true }); }
});

it('previews and ranks mislabeled WebP covers without promising direct import of the original', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-webp-'));
  const index = createDesktopLibraryDirectoryIndex(root);
  const signal = new AbortController().signal;
  const webp = Buffer.from('UklGRhwAAABXRUJQVlA4TA8AAAAvA0AAAAcQ9Y/+ByKi/wEA', 'base64');
  const png = await readFile('tests/fixtures/fla-object-motion/animate-5.png');
  const generate = vi.fn(async (_source: string, output: string) => { await writeFile(output, png); });
  const decode = vi.fn(async (source: string, side: number) => {
    expect(await readFile(source)).toEqual(png);
    return Buffer.alloc(side * side * 4, 255);
  });
  const engine = createLibraryVisualSearch(root, index, decode, { generate });
  const candidate = { root, relativePath: 'pose.png' };
  try {
    await writeFile(path.join(root, 'pose.png'), webp);
    await writeFile(path.join(root, 'other.webp'), webp);
    await writeFile(path.join(root, 'broken.png'), webp.subarray(0, 16));
    const preview = await previewDesktopLibrary({ name: 'library.preview',
      candidates: [candidate, { root, relativePath: 'broken.png' }] }, { generate }, signal);
    expect(preview).toMatchObject({ data: { results: [{ status: 'ready', width: 4, height: 2,
      capability: { directImport: 'unsupported' } }, { status: 'unavailable' }] } });
    if (preview.ok) expect(preview.data).not.toHaveProperty('results.0.nextCommand');
    expect(generate).toHaveBeenCalledTimes(1);
    const result = await engine.search({ name: 'library.visual', roots: [root], references: [candidate] }, signal);
    expect(result).toMatchObject({ data: { scan: { filesScanned: 3, unreadable: 1 },
      candidates: expect.arrayContaining([expect.objectContaining({ relativePath: 'pose.png' }),
        expect.objectContaining({ relativePath: 'other.webp' })]) } });
    expect(decode).toHaveBeenCalledTimes(2);
    expect(await readFile(path.join(root, 'pose.png'))).toEqual(webp);
  } finally {
    await engine.close();
    index.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('requires a positive query, rejects invalid crops and limits the number of references', () => {
  const base = { name: 'library.visual', roots: ['C:/素材'] };
  const reference = { root: 'C:/截图', relativePath: 'a.png' };
  expect(DesktopLibraryCommandSchema.safeParse({ ...base, text: '红发少年' }).success).toBe(true);
  expect(DesktopLibraryCommandSchema.safeParse({ ...base, references: [reference] }).success).toBe(true);
  for (const references of [[], [{ ...reference, avoid: true }], Array(9).fill(reference),
    [{ ...reference, region: { x: 0.75, y: 0, width: 0.5, height: 1 } }]]) {
    expect(DesktopLibraryCommandSchema.safeParse({ ...base, references }).success).toBe(false);
  }
});

it('only accepts fixed-size RGBA samples from the editor, without file paths', () => {
  const visual = { kind: 'visual', pixels: new Uint8Array(224 * 224 * 4) };
  expect(FlaLibraryOperationSchema.safeParse(visual).success).toBe(true);
  for (const fields of [{ pixels: new Uint8Array(7) }, { pixels: 'invalid' }, { file: 'clip.mp4' },
    { reference: { relativePath: 'a.png', sourceVersion: 'v1' } }]) {
    expect(FlaLibraryOperationSchema.safeParse({ ...visual, ...fields }).success).toBe(false);
  }
});

it('ranks local images, pages past unreadable files and reuses unchanged features after restart', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-visual-'));
  const index = createDesktopLibraryDirectoryIndex(root);
  const decode = vi.fn(async (source: string, side: number) => {
    const bitmap = Buffer.alloc(side * side * 4, 255);
    if (source.endsWith('blue.png')) for (let i = 2; i < bitmap.length; i += 4) bitmap[i] = 0;
    return bitmap;
  });
  let engine = createLibraryVisualSearch(root, index, decode);
  const reference = { root, relativePath: 'red.png' };
  const command = { name: 'library.visual' as const, roots: [root], references: [reference] };
  const signal = new AbortController().signal;
  try {
    await copyFile('tests/fixtures/fla-object-motion/animate-5.png', path.join(root, 'red.png'));
    await copyFile(path.join(root, 'red.png'), path.join(root, 'blue.png'));
    await writeFile(path.join(root, 'red.fla'), 'uninspected');
    await writeFile(path.join(root, 'bad.png'), 'not a picture');
    const page = await engine.search({ ...command, fileLimit: 2 }, signal);
    expect(page).toMatchObject({ data: { budget: { fileLimit: 2, remainingFiles: 0, stopReason: 'file-limit' } } });
    expect(page).toMatchObject({ ok: true, data: { method: 'color-layout',
      scan: { filesScanned: 2, nextFileOffset: 2, unreadable: 1 }, candidates: [{ relativePath: 'blue.png' }] } });
    expect(await engine.search({ ...command, fileOffset: 2 }, signal)).toMatchObject({ data: {
      scan: { filesScanned: 1, nextFileOffset: null }, candidates: [{ relativePath: 'red.png', score: 1,
        related: [{ relation: 'same-stem', nextCommand: { name: 'library.search', params: { file: 'red.fla' } } }] }] } });
    await engine.close();
    engine = createLibraryVisualSearch(root, index, decode);
    decode.mockClear();
    expect(await engine.search(command, signal)).toMatchObject({ data: {
      budget: { fileLimit: 1000, remainingFiles: 997, stopReason: 'complete' },
      scan: { reusedFiles: 2 }, candidates: [{ relativePath: 'red.png' }, { relativePath: 'blue.png' }] } });
    // A transient cyan frame uses browser RGBA, whereas the two indexed bitmaps use Electron BGRA.
    const pixels = new Uint8Array(224 * 224 * 4).fill(255);
    for (let i = 0; i < pixels.length; i += 4) pixels[i] = 0;
    const frame = { name: 'library.visual' as const, roots: [root] };
    expect(await engine.search(frame, signal, pixels)).toMatchObject({ data: {
      evidence: [{ kind: 'frame' }], scan: { reusedFiles: 2 },
      candidates: [{ relativePath: 'blue.png', score: 1 }, { relativePath: 'red.png' }] } });
    expect(await engine.search(frame, signal, pixels, 'color')).toMatchObject({ data: {
      framing: 'subject', evidence: [{ kind: 'frame', aspect: 'color' }], candidates: [
        { relativePath: 'blue.png', score: 1 }, { relativePath: 'red.png', score: 0 }] } });
    expect(await engine.search({ ...frame, references: [{ ...reference, aspect: 'color' }] }, signal)).toMatchObject({
      data: { evidence: [{ kind: 'reference', aspect: 'color' }], candidates: [
        { relativePath: 'red.png', score: 1 }, { relativePath: 'blue.png', score: 0 }] } });
    for (let i = 3; i < pixels.length; i += 4) pixels[i] = 0;
    expect(await engine.search(frame, signal, pixels)).toMatchObject({ data: {
      candidates: [{ relativePath: 'red.png', score: 1 }, { relativePath: 'blue.png' }] } });
    expect(decode.mock.calls.map(call => call[0].split(path.sep).at(-1)).sort()).toEqual(['blue.png', 'red.png']);
    decode.mockClear();
    expect(await engine.search(frame, signal, pixels, 'composition')).toMatchObject({ data: { framing: 'full' } });
    expect(await engine.search({ ...frame, framing: 'full' }, signal, pixels, 'pose')).toMatchObject({ data: { framing: 'full' } });
    expect(decode).not.toHaveBeenCalled();
    const cache = await readFile(path.join(root, 'desktop-library-visual-v1.sqlite'));
    expect(cache.includes(Buffer.from('red.png'))).toBe(false);
    await writeFile(path.join(root, 'red.png'), 'now broken');
    expect((await engine.search(command, signal)).ok).toBe(false);
    expect((await engine.search({ ...command, references: [{ ...reference, relativePath: '../red.png' }] }, signal)).ok).toBe(false);
    expect((await engine.search({ ...command, references: [{ ...reference, relativePath: 'blue.png', expectedSource: 'stale' }] }, signal)).ok).toBe(false);
    expect(await engine.search({ name: 'library.visual', roots: [root], text: 'blue' }, signal)).toMatchObject({
      data: { method: 'filename', candidates: [{ relativePath: 'blue.png' }] } });
  } finally { await engine.close(); index.close(); await rm(root, { recursive: true, force: true }); }
});
