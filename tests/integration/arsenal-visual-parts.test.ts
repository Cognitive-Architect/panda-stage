import { copyFile, mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { createDesktopLibraryDirectoryIndex } from '../../src/main/ipc/desktop-automation-library-index';
import { createLibraryVisualSearch } from '../../src/main/ipc/desktop-library-visual';
import { createFlaSymbolBrowser } from '../../src/main/ipc/fla-symbol-browser';
import { createArsenalShelf } from '../../src/main/ipc/arsenal-shelf';
import { selectedSourceVersion } from '../../src/main/services/selected-source-version';
import { FlaLibraryOperationSchema, FlaLibraryResultSchema } from '../../src/shared/fla-library-api';

const pinHook = vi.hoisted(() => ({
  availability: undefined as undefined | ((source: string) => Promise<'local' | 'cloud-only' | 'unknown' | undefined>),
  leafPaths: [] as string[],
  recordLeaves: false,
}));
vi.mock('../../src/main/services/windows-volume', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/main/services/windows-volume')>();
  return { ...actual, queryWindowsFileAvailability: async (source: string, signal?: AbortSignal) =>
    await pinHook.availability?.(source) ?? await actual.queryWindowsFileAvailability(source, signal) };
});
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, realpath: async (source: string) => {
    if (pinHook.recordLeaves) pinHook.leafPaths.push(source);
    return actual.realpath(source);
  } };
});
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const wrapped = Object.assign((source: string) => {
    if (pinHook.recordLeaves) pinHook.leafPaths.push(source);
    return actual.realpathSync(source);
  }, { native: (source: string) => {
    if (pinHook.recordLeaves) pinHook.leafPaths.push(source);
    return actual.realpathSync.native(source);
  } });
  return { ...actual, realpathSync: wrapped };
});

it('retains independent best-source suggestions outside the combined top N, preserves other refs on replacement, and rechecks publication grants', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-visual-parts-')));
  const redRoot = path.join(root, 'a-candidates'), blueRoot = path.join(root, 'b-candidates');
  const refRoot = path.join(root, 'refs');
  for (const folder of [redRoot, blueRoot, refRoot]) await mkdir(folder);
  const index = createDesktopLibraryDirectoryIndex(root), shelf = createArsenalShelf(root);
  const face = { x: 0, y: 0, width: 1, height: 0.5 }, clothes = { x: 0, y: 0.5, width: 1, height: 0.5 };
  const decode = vi.fn(async (file: string, side: number) => {
    const red = file.endsWith('red.png'), green = file.endsWith('green.png');
    return Buffer.from(Array.from({ length: side * side }, () => red ? [0, 0, 255, 255] : green ? [0, 255, 0, 255] : [255, 0, 0, 255]).flat());
  });
  const visual = createLibraryVisualSearch(root, index, decode);
  const browser = createFlaSymbolBrowser(() => undefined, undefined, index, { visual });
  const realFlush = index.flush;
  const fixture = 'tests/fixtures/fla-object-motion/animate-5.png';
  try {
    for (const file of ['refs/face-red.png', 'refs/cloth-blue.png', 'refs/cloth-green.png',
      'a-candidates/face-red.png', 'b-candidates/cloth-blue.png']) await copyFile(fixture, path.join(root, file));
    const pin = async (relativePath: string) => selectedSourceVersion(await stat(path.join(refRoot, relativePath), { bigint: true }));
    const first = { root: refRoot, relativePath: 'face-red.png', expectedSource: await pin('face-red.png'),
      region: face, candidateRegion: face, aspect: 'appearance' as const, weight: 2 };
    const second = { root: refRoot, relativePath: 'cloth-blue.png', expectedSource: await pin('cloth-blue.png'),
      region: clothes, candidateRegion: clothes, aspect: 'color' as const };
    const command = { name: 'library.visual' as const, roots: [redRoot, blueRoot], method: 'color-layout' as const, references: [first, second], limit: 1 };
    const access = { mayPreview: shelf.mayPreview, takeVisual: vi.fn((source: string) => source.startsWith(root)) };
    const run = (input = command) => visual.search(input, new AbortController().signal, undefined, undefined, access);
    const result = await run();
    expect(result).toMatchObject({ ok: true, data: { candidates: [expect.objectContaining({ root: redRoot, relativePath: 'face-red.png' })], composition: 'suggestions-only', completeMatch: 'not-determined',
      partSuggestions: [
        { referenceIndex: 0, reference: { root: refRoot, relativePath: 'face-red.png', sourceVersion: first.expectedSource, region: face },
          candidate: { root: redRoot, relativePath: 'face-red.png', comparison: { similarity: 1, candidateRegion: face },
            nextCommand: { name: 'library.preview', params: { candidates: [{ root: redRoot, relativePath: 'face-red.png', expectedSource: expect.any(String) }] } } } },
        { referenceIndex: 1, reference: { root: refRoot, relativePath: 'cloth-blue.png', sourceVersion: second.expectedSource, region: clothes },
          candidate: { root: blueRoot, relativePath: 'cloth-blue.png', comparison: { similarity: 1, candidateRegion: clothes } } },
      ] } });
    expect(access.takeVisual).toHaveBeenCalledTimes(2);
    // Only the changed clothing source needs fresh feature work.
    decode.mockClear();
    const third = { ...second, relativePath: 'cloth-green.png', expectedSource: await pin('cloth-green.png') };
    expect(await run({ ...command, references: [first, third] })).toMatchObject({ data: { partSuggestions: [
      { reference: { relativePath: first.relativePath, sourceVersion: first.expectedSource, region: face }, candidate: { comparison: { similarity: 1 } } },
      { reference: { relativePath: third.relativePath, sourceVersion: third.expectedSource, region: clothes }, candidate: { comparison: { similarity: 0 } } },
    ] } });
    expect(decode.mock.calls.map(row => path.basename(row[0]))).toEqual(['cloth-green.png']);
    // Native GUI uses same production visual owner and retains both source pins.
    const native = FlaLibraryOperationSchema.parse({ kind: 'visual', pathFilter: 'candidates/', references: [
      { relativePath: 'refs/face-red.png', sourceVersion: first.expectedSource, region: face, aspect: 'appearance' },
      { relativePath: 'refs/cloth-blue.png', sourceVersion: second.expectedSource, region: clothes, aspect: 'color' },
    ] });
    expect(FlaLibraryResultSchema.parse(await browser.read(root, native))).toMatchObject({ kind: 'pictures', partSuggestions: [
      { referenceIndex: 0, candidate: { relativePath: 'a-candidates/face-red.png' } },
      { referenceIndex: 1, candidate: { relativePath: 'b-candidates/cloth-blue.png' } },
    ] });
    const flush = vi.spyOn(index, 'flush').mockImplementation(async () => {
      await shelf.setAgentPreview(redRoot, false);
      await realFlush();
    });
    expect(await run()).toMatchObject({ ok: true, data: { partSuggestions: [{ candidate: null },
      { candidate: { root: blueRoot, relativePath: 'cloth-blue.png' } }] } });
    flush.mockRestore();
    await shelf.setAgentPreview(redRoot, true);
    // First candidate passed its async pin. Changing it during the second
    // candidate's pin must remove it from both the combined and part lists.
    let publishing = false;
    const markPublication = vi.spyOn(index, 'flush').mockImplementation(async () => {
      await realFlush(); publishing = true;
    });
    pinHook.availability = async source => {
      if (publishing && source === path.join(blueRoot, 'cloth-blue.png')) {
        await writeFile(path.join(redRoot, 'face-red.png'), 'changed during later pin');
      }
      return undefined;
    };
    const raced = await run();
    expect(raced).toMatchObject({ ok: true, data: { partSuggestions: [{ candidate: null },
      { candidate: { root: blueRoot, relativePath: 'cloth-blue.png' } }] } });
    if (raced.ok) expect(raced.data.candidates).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ root: redRoot, relativePath: 'face-red.png' }),
    ]));
    pinHook.availability = undefined;
    markPublication.mockRestore();
    await copyFile(fixture, path.join(redRoot, 'face-red.png'));
    // An unchanged metadata pin can now be cloud-only or unknown. No final
    // check may canonicalize that leaf (which may trigger provider recall).
    let late = false;
    const cloudFlush = vi.spyOn(index, 'flush').mockImplementation(async () => {
      await realFlush(); late = true; pinHook.recordLeaves = true;
    });
    pinHook.availability = async source => late && source === path.join(redRoot, 'face-red.png') ? 'cloud-only' : undefined;
    const cloud = await run();
    expect(cloud).toMatchObject({ ok: true, data: { candidates: [], partSuggestions: [{ candidate: null },
      { candidate: { root: blueRoot, relativePath: 'cloth-blue.png' } }] } });
    expect(pinHook.leafPaths).not.toContain(path.join(redRoot, 'face-red.png'));
    late = false; pinHook.recordLeaves = false; pinHook.leafPaths.length = 0;
    pinHook.availability = async source => late && source === path.join(refRoot, second.relativePath) ? 'unknown' : undefined;
    expect(await run()).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    expect(pinHook.leafPaths).not.toContain(path.join(refRoot, second.relativePath));
    pinHook.availability = undefined; pinHook.recordLeaves = false; cloudFlush.mockRestore();
    // A changed reference after ranking may not be reported as current evidence.
    const change = vi.spyOn(index, 'flush').mockImplementation(async () => {
      await writeFile(path.join(refRoot, first.relativePath), 'changed');
      await realFlush();
    });
    expect(await run()).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    change.mockRestore();
  } finally { pinHook.availability = undefined; pinHook.recordLeaves = false; browser.close(); await visual.close(); index.close(); shelf.close(); await rm(root, { recursive: true, force: true }); }
});
