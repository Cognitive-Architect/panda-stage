import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { FlaLibraryOperationSchema } from '../../src/shared/fla-library-api';
import { DesktopLibraryCommandSchema } from '../../src/shared/desktop-automation-api';
import { createDesktopLibraryDirectoryIndex } from '../../src/main/ipc/desktop-automation-library-index';
import { createLibraryVisualSearch } from '../../src/main/ipc/desktop-library-visual';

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
    expect(page).toMatchObject({ ok: true, data: { method: 'color-layout',
      scan: { filesScanned: 2, nextFileOffset: 2, unreadable: 1 }, candidates: [{ relativePath: 'blue.png' }] } });
    expect(await engine.search({ ...command, fileOffset: 2 }, signal)).toMatchObject({ data: {
      scan: { filesScanned: 1, nextFileOffset: null }, candidates: [{ relativePath: 'red.png', score: 1,
        related: [{ relation: 'same-stem', nextCommand: { name: 'library.search', params: { file: 'red.fla' } } }] }] } });
    await engine.close();
    engine = createLibraryVisualSearch(root, index, decode);
    decode.mockClear();
    expect(await engine.search(command, signal)).toMatchObject({ data: {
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
