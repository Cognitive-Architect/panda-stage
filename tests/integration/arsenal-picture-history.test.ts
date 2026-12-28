import { copyFile, mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { createDesktopLibraryDirectoryIndex } from '../../src/main/ipc/desktop-automation-library-index';
import { createLibraryVisualSearch } from '../../src/main/ipc/desktop-library-visual';
import { createFlaSymbolBrowser } from '../../src/main/ipc/fla-symbol-browser';
import { createArsenalShelf } from '../../src/main/ipc/arsenal-shelf';
import { selectedSourceVersion } from '../../src/main/services/selected-source-version';
import { FlaLibraryOperationSchema, FlaLibraryResultSchema, LIBRARY_FRAME_SIDE } from '../../src/shared/fla-library-api';

const cloud = vi.hoisted(() => ({ filename: '' }));
vi.mock('../../src/main/services/windows-volume', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/main/services/windows-volume')>();
  return { ...actual, queryWindowsFileAvailability: (file: string, signal?: AbortSignal) =>
    file === cloud.filename ? Promise.resolve('cloud-only') : actual.queryWindowsFileAvailability(file, signal) };
});

it('revalidates old metadata without decoding or reviving denied pixels; guarded fresh searches reject stale references', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-history-')));
  const index = createDesktopLibraryDirectoryIndex(root), shelf = createArsenalShelf(root);
  const decode = vi.fn(async (_source: string, side: number) => Buffer.alloc(side * side * 4, 255));
  const visual = createLibraryVisualSearch(root, index, decode), browser = createFlaSymbolBrowser(() => undefined, undefined, index, { visual, shelf });
  try {
    await mkdir(path.join(root, 'private'));
    const fixture = 'tests/fixtures/fla-object-motion/animate-5.png';
    const sources = await Promise.all(['good.png', 'changed.png', 'private/denied.png', 'cloud.png'].map(async relativePath => {
      const file = path.join(root, relativePath);
      await copyFile(fixture, file);
      return { relativePath, sourceVersion: selectedSourceVersion(await stat(file, { bigint: true })) };
    }));
    await writeFile(path.join(root, 'changed.png'), 'changed');
    await shelf.setAgentPreview(path.join(root, 'private'), false);
    cloud.filename = path.join(root, 'cloud.png');
    const request = FlaLibraryOperationSchema.parse({ kind: 'history-check', sources });
    expect(FlaLibraryResultSchema.parse(await browser.read(root, request))).toMatchObject({ kind: 'history-check', sources: [
      { ...sources[0], status: 'current' }, { ...sources[1], status: 'changed' },
      { ...sources[2], status: 'restricted' }, { ...sources[3], status: 'cloud-only' },
    ] });
    expect(decode).not.toHaveBeenCalled();
    await expect(browser.read(root, { kind: 'thumbnail', ...sources[2]!, historyGuard: true })).rejects.toThrow();
    await expect(browser.read(root, { kind: 'visual', historyGuard: true, references: [
      { ...sources[1]!, aspect: 'appearance' },
    ] })).rejects.toThrow('历史参考');
    await expect(browser.read(root, { kind: 'visual', historyGuard: true, references: [
      { ...sources[2]!, aspect: 'appearance' },
    ] })).rejects.toThrow('历史参考');
    const searched = await browser.read(root, { kind: 'visual', historyGuard: true, references: [
      { ...sources[0]!, aspect: 'appearance' },
    ] });
    expect(searched).toMatchObject({ kind: 'pictures', items: [{ relativePath: 'good.png' }] });
    expect(decode.mock.calls.every(([file]) => file.endsWith('good.png'))).toBe(true);
    const guardedSample = FlaLibraryOperationSchema.parse({ kind: 'visual', historyGuard: true,
      pixels: new Uint8Array(LIBRARY_FRAME_SIDE ** 2 * 4).fill(255), aspect: 'appearance' });
    decode.mockClear();
    const pixelSearch = await browser.read(root, guardedSample);
    expect(pixelSearch).toMatchObject({ kind: 'pictures', items: expect.arrayContaining([expect.objectContaining({ relativePath: 'good.png' })]) });
    expect(decode.mock.calls.every(([file]) => !file.includes('denied.png') && !file.includes('cloud.png'))).toBe(true);
    // Guarded browse has no reference and needs asynchronous related-source
    // decoration on each image. Revocation during that await must be seen by
    // the final publication check, not after its supposedly current row escapes.
    const late = path.join(root, 'late');
    await mkdir(late);
    await copyFile(fixture, path.join(late, 'late.png'));
    const realRelated = visual.related;
    let decorated = false;
    const relatedSpy = vi.spyOn(visual, 'related').mockImplementation(async row => {
      const related = await realRelated(row);
      if (row.relativePath === 'late/late.png') {
        decorated = true;
        await shelf.setAgentPreview(late, false);
      }
      return related;
    });
    const browsed = await browser.read(root, { kind: 'visual', historyGuard: true });
    expect(decorated).toBe(true);
    expect(browsed).toMatchObject({ kind: 'pictures', method: 'browse', items: [{ relativePath: 'changed.png' }, { relativePath: 'good.png' }] });
    relatedSpy.mockRestore();
    expect(FlaLibraryOperationSchema.safeParse({ kind: 'visual', references: [
      { ...sources[0], aspect: 'appearance' }, { ...sources[1], aspect: 'appearance', avoid: true },
    ] }).success).toBe(true);
    expect(FlaLibraryOperationSchema.safeParse({ kind: 'visual', references: [
      { ...sources[0], aspect: 'appearance', avoid: true },
    ] }).success).toBe(false);
  } finally { cloud.filename = ''; browser.close(); await visual.close(); index.close(); shelf.close(); await rm(root, { recursive: true, force: true }); }
});
