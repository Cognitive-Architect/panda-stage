import { copyFile, lstat, mkdir, mkdtemp, realpath, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { FlaLibraryOperationSchema } from '../../src/shared/fla-library-api';
import { DesktopLibraryCommandSchema } from '../../src/shared/desktop-automation-api';
import { createDesktopLibraryDirectoryIndex } from '../../src/main/ipc/desktop-automation-library-index';
import { previewDesktopLibrary } from '../../src/main/ipc/desktop-automation-library';
import { createLibraryVisualSearch } from '../../src/main/ipc/desktop-library-visual';
import { selectedSourceVersion } from '../../src/main/services/selected-source-version';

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
      visualProgress: { unit: 'picture-window', discovered: 3, compared: 2, semanticCompared: 0, notCompared: 1, verificationUnknown: 0, outsideWindow: 'none' },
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
    // Expire only the final progress re-pin budget after normal comparisons.
    // Existing top results remain usable, and unexplored evidence stays unknown.
    const flush = index.flush.bind(index), now = performance.now.bind(performance);
    let expired = false;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now() + (expired ? 10_000 : 0));
    const flushSpy = vi.spyOn(index, 'flush').mockImplementationOnce(async () => { await flush(); expired = true; });
    try {
      expect(await engine.search(command, signal)).toMatchObject({ ok: true, data: {
        candidates: [{ relativePath: 'red.png' }, { relativePath: 'blue.png' }],
        visualProgress: { discovered: 3, compared: 0, semanticCompared: 0, notCompared: 1, verificationUnknown: 2 },
      } });
    } finally { clock.mockRestore(); flushSpy.mockRestore(); }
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

it('reports separate identity and subjective mood comparison cues with exact source and weight, not an actor verdict', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-visual-dimensions-')));
  const index = createDesktopLibraryDirectoryIndex(root);
  const decode = vi.fn(async (source: string, side: number) => {
    const bitmap = Buffer.alloc(side * side * 4, 255);
    for (let i = 0; i < side * side; i++) {
      const bright = (i % side >= side / 2) !== source.endsWith('different.png');
      bitmap.fill(bright ? 200 : 50, i * 4, i * 4 + 3);
    }
    return bitmap;
  });
  const engine = createLibraryVisualSearch(root, index, decode);
  try {
    const fixture = 'tests/fixtures/fla-object-motion/animate-5.png';
    for (const name of ['reference.png', 'different.png']) await copyFile(fixture, path.join(root, name));
    const crop = { x: 0, y: 0, width: .5, height: .5 };
    const expectedSource = selectedSourceVersion(await lstat(path.join(root, 'reference.png'), { bigint: true }));
    const command = DesktopLibraryCommandSchema.parse({ name: 'library.visual', roots: [root], references: [
      { root, relativePath: 'reference.png', expectedSource, aspect: 'identity', region: crop, candidateRegion: crop, weight: 3 },
      { root, relativePath: 'reference.png', aspect: 'mood', weight: 1 },
      { root, relativePath: 'different.png', aspect: 'outfit', avoid: true, weight: .5 },
    ] });
    if (command.name !== 'library.visual') throw Error('unexpected command');
    const result = await engine.search(command, new AbortController().signal);
    expect(result).toMatchObject({ ok: true, data: {
      evidence: expect.arrayContaining([expect.objectContaining({ kind: 'reference', index: 0, aspect: 'identity', region: crop, weight: 3 })]),
      candidates: [expect.objectContaining({ relativePath: 'reference.png', comparisons: [
        expect.objectContaining({ aspect: 'identity', basis: 'identity-luminance-hypothesis', weight: 3, region: crop, similarity: 1 }),
        expect.objectContaining({ aspect: 'mood', basis: 'mood-visual-hypothesis', weight: 1 }),
        expect.objectContaining({ aspect: 'outfit', avoid: true, weight: .5 }),
      ] }), expect.objectContaining({ relativePath: 'different.png' })],
    } });
  } finally { await engine.close(); index.close(); await rm(root, { recursive: true, force: true }); }
});

it('stops cross-root visual work when the exact reference is revoked during decode', async () => {
  const profile = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-visual-access-')));
  const a = path.join(profile, 'a'), b = path.join(profile, 'b');
  await mkdir(a); await mkdir(b);
  const source = 'tests/fixtures/fla-object-motion/animate-5.png';
  await copyFile(source, path.join(a, 'reference.png'));
  await copyFile(source, path.join(b, 'actor.png'));
  const { createArsenalShelf } = await import('../../src/main/ipc/arsenal-shelf');
  const shelf = createArsenalShelf(profile), index = createDesktopLibraryDirectoryIndex(profile);
  const decode = vi.fn(async (file: string, side: number) => {
    if (file === path.join(a, 'reference.png')) await shelf.setAgentPreview(a, false);
    return Buffer.alloc(side * side * 4, 255);
  });
  const engine = createLibraryVisualSearch(profile, index, decode);
  const signal = new AbortController().signal;
  const command = { name: 'library.visual' as const, method: 'color-layout' as const, roots: [a, b], references: [{ root: a, relativePath: 'reference.png' }] };
  try {
    expect(await engine.search(command, signal, undefined, undefined, shelf)).toMatchObject({ ok: false });
    expect(decode.mock.calls.map(call => call[0])).toEqual([path.join(a, 'reference.png')]);
    const pixels = new Uint8Array(224 * 224 * 4).fill(255);
    expect(await engine.search({ ...command, references: undefined }, signal, pixels, undefined, shelf)).toMatchObject({
      ok: true, data: { candidates: [{ root: b, relativePath: 'actor.png' }] } });
    await shelf.setAgentPreview(a, true);
    decode.mockClear();
    await engine.search(command, signal, undefined, undefined, shelf);
    expect(decode.mock.calls.some(call => call[0] === path.join(a, 'reference.png'))).toBe(true);
  } finally { await engine.close(); index.close(); shelf.close(); await rm(profile, { recursive: true, force: true }); }
});

it('redacts a revoked candidate at final publication without discarding other roots', async () => {
  const profile = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-visual-publish-')));
  const a = path.join(profile, 'a'), b = path.join(profile, 'b');
  await mkdir(a); await mkdir(b);
  const source = 'tests/fixtures/fla-object-motion/animate-5.png';
  await copyFile(source, path.join(a, 'first.png'));
  await copyFile(source, path.join(b, 'second.png'));
  const { createArsenalShelf } = await import('../../src/main/ipc/arsenal-shelf');
  const shelf = createArsenalShelf(profile), index = createDesktopLibraryDirectoryIndex(profile);
  const engine = createLibraryVisualSearch(profile, index, async (_file, side) => Buffer.alloc(side * side * 4, 255));
  const signal = new AbortController().signal, pixels = new Uint8Array(224 * 224 * 4).fill(255);
  const realFlush = index.flush;
  const flush = vi.spyOn(index, 'flush').mockImplementation(async () => {
    await shelf.setAgentPreview(a, false);
    await realFlush();
  });
  try {
    const result = await engine.search({ name: 'library.visual', method: 'color-layout', roots: [a, b] }, signal, pixels, undefined, shelf);
    expect(result).toMatchObject({ ok: true, data: { candidates: [{ root: b, relativePath: 'second.png' }] } });
    expect(await readFile(path.join(a, 'first.png'))).toEqual(await readFile(source));
    await shelf.setAgentPreview(a, true);
    expect(await engine.search({ name: 'library.visual', method: 'color-layout', roots: [b],
      references: [{ root: a, relativePath: 'first.png' }] }, signal, undefined, undefined, shelf)).toMatchObject({
      ok: false, code: 'UNAVAILABLE', message: 'AGENT_PREVIEW_DISABLED' });
  } finally { flush.mockRestore(); await engine.close(); index.close(); shelf.close(); await rm(profile, { recursive: true, force: true }); }
});
