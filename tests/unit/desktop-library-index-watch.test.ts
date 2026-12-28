import { mkdtemp, mkdir, rm, rename, writeFile, realpath, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import JSZip from 'jszip';
import { createDesktopLibraryDirectoryIndex } from '../../src/main/ipc/desktop-automation-library-index';
import { searchDesktopLibrary } from '../../src/main/ipc/desktop-automation-library';

vi.mock('../../src/main/services/selected-source-version', async importOriginal => {
  const original = await importOriginal<typeof import('../../src/main/services/selected-source-version')>();
  return {
    ...original,
    // Emulate directories whose metadata resolution aliases rapid renames.
    // The source files and the watcher still use the real filesystem.
    selectedSourceVersion: (stats: Parameters<typeof original.selectedSourceVersion>[0]) =>
      stats.isDirectory() ? 'coarse-directory-metadata' : original.selectedSourceVersion(stats),
  };
});

it('invalidates the exact warm external listing on a real rename even with aliased metadata', async () => {
  const tempPath = await mkdtemp(path.join(tmpdir(), 'panda-library-watch-'));
  const temp = await realpath(tempPath);
  const root = path.join(temp, '素材');
  const outside = path.join(temp, '其他目录');
  const userData = path.join(temp, 'app data');
  const index = createDesktopLibraryDirectoryIndex(userData);
  try {
    await Promise.all([mkdir(root), mkdir(outside), mkdir(userData)]);
    await Promise.all([writeFile(path.join(root, '旧.FLA'), 'owned'), writeFile(path.join(outside, '外部.FLA'), 'outside')]);
    const first = await index.read(root, root);
    expect(first).toEqual([{ name: '旧.FLA', directory: false }]);
    expect(await index.read(root, root)).toBe(first);
    await expect(index.read(root, outside)).rejects.toThrow('escapes root');
    await rename(path.join(root, '旧.FLA'), path.join(root, '新.FLA'));
    await expect.poll(() => index.read(root, root)).toEqual([{ name: '新.FLA', directory: false }]);
  } finally {
    index.close();
    await rm(temp, { recursive: true, force: true });
  }
});


async function fla(name: string) {
  return new JSZip().file('DOMDocument.xml', '<DOMDocument><timelines><DOMTimeline><layers><DOMLayer><frames>' +
    '<DOMFrame index="0"><elements><DOMSymbolInstance libraryItemName="' + name + '"/></elements></DOMFrame>' +
    '</frames></DOMLayer></layers></DOMTimeline></timelines></DOMDocument>')
    .file('LIBRARY/item.xml', '<DOMSymbolItem name="' + name + '"/>')
    .generateAsync({ type: 'nodebuffer' });
}

it('reconciles offline sync changes on the first reached listing even when directory metadata aliases', async () => {
  const temp = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-offline-sync-')));
  const root = path.join(temp, '素材');
  const first = path.join(root, '第一集');
  const second = path.join(root, '第二集');
  const userData = path.join(temp, 'app data');
  const signal = new AbortController().signal;
  const query = { name: 'library.search', scope: 'fla-stage', roots: [root] } as const;
  let index = createDesktopLibraryDirectoryIndex(userData);
  const search = (extra = {}) => searchDesktopLibrary({ ...query, roots: [root], ...extra }, signal, index);
  try {
    await Promise.all([mkdir(first, { recursive: true }), mkdir(second, { recursive: true }), mkdir(userData)]);
    await Promise.all([
      writeFile(path.join(first, '01-保留.fla'), await fla('保留')),
      writeFile(path.join(first, '02-离线.fla'), await fla('离线')),
      writeFile(path.join(first, '03-换版.fla'), await fla('旧版')),
      writeFile(path.join(first, '04-旧名.fla'), await fla('改名')),
      writeFile(path.join(second, '另集.fla'), await fla('另集')),
    ]);
    const initial = await search();
    expect(initial).toMatchObject({ ok: true, data: { scan: { filesScanned: 5, reusedFiles: 0 } } });
    await index.flush();
    index.close();
    // Changes happen with no Main watcher alive. This test's directory metadata mock
    // models a sync provider whose timestamp/version did not change.
    await rename(path.join(first, '02-离线.fla'), path.join(temp, '离线.fla'));
    await rename(path.join(first, '04-旧名.fla'), path.join(first, '04-新名.fla'));
    await writeFile(path.join(first, '03-换版.fla'), await fla('新版'));
    await mkdir(path.join(first, '新文件夹'));
    await writeFile(path.join(first, '新文件夹', '05-新增.fla'), await fla('新增'));
    await writeFile(path.join(first, '01-保留.png'), 'new cover');
    index = createDesktopLibraryDirectoryIndex(userData);
    const resumed = await search();
    expect(resumed).toMatchObject({ ok: true, data: {
      scan: { filesScanned: 5, reusedFiles: 2, nextFileOffset: null },
      candidates: [
        { relativePath: '第一集/01-保留.fla', companions: [{ relativePath: '第一集/01-保留.png' }] },
        { relativePath: '第一集/03-换版.fla', symbol: { libraryItemName: '新版' } },
        { relativePath: '第一集/04-新名.fla', symbol: { libraryItemName: '改名' } },
        { relativePath: '第一集/新文件夹/05-新增.fla', symbol: { libraryItemName: '新增' } },
        { relativePath: '第二集/另集.fla' },
      ], diagnostics: [],
    } });
    const firstPage = { refreshSubtree: '第一集', fileLimit: 1 };
    const visited = vi.spyOn(index, 'read');
    expect(await search(firstPage)).toMatchObject({ data: { scan: { filesScanned: 1, nextFileOffset: 1 },
      candidates: [{ relativePath: '第一集/01-保留.fla' }] } });
    expect(visited.mock.calls.map(call => path.relative(root, call[1]))).toEqual(['', '第一集']);
    expect(await search({ ...firstPage, fileOffset: 1 })).toMatchObject({ data: { scan: { filesScanned: 1, nextFileOffset: 2 },
      candidates: [{ relativePath: '第一集/03-换版.fla' }] } });
    expect(visited.mock.calls.some(call => call[1].startsWith(second))).toBe(false);
    await index.flush();
    index.close();
    await rename(path.join(temp, '离线.fla'), path.join(first, '02-离线.fla'));
    index = createDesktopLibraryDirectoryIndex(userData);
    expect(await search({ search: '离线' })).toMatchObject({ data: { candidates: [{ relativePath: '第一集/02-离线.fla' }] } });
    const unchangedIndex = await readFile(path.join(userData, 'desktop-library-index-v1.json'), 'utf8');
    index.close();
    index = createDesktopLibraryDirectoryIndex(userData);
    expect(await search({ search: '离线' })).toMatchObject({ data: { candidates: [{ relativePath: '第一集/02-离线.fla' }] } });
    expect(await readFile(path.join(userData, 'desktop-library-index-v1.json'), 'utf8')).toBe(unchangedIndex);
  } finally {
    index.close();
    await rm(temp, { recursive: true, force: true });
  }
});
