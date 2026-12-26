import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { expect, it } from 'vitest';
import { createDesktopLibraryDirectoryIndex } from '../../src/main/ipc/desktop-automation-library-index';
import { searchDesktopLibrary } from '../../src/main/ipc/desktop-automation-library';

async function actor(label: string) {
  const zip = new JSZip();
  zip.file('DOMDocument.xml', '<DOMDocument><timelines><DOMTimeline><layers><DOMLayer><frames>' +
    '<DOMFrame index="0"><elements><DOMSymbolInstance libraryItemName="' + label + '"/></elements></DOMFrame>' +
    '</frames></DOMLayer></layers></DOMTimeline></timelines></DOMDocument>');
  zip.file('LIBRARY/' + label + '.xml', '<DOMSymbolItem name="' + label + '"/>');
  zip.file('LIBRARY/hidden.xml', '<DOMSymbolItem name="暗格"/>');
  zip.file('bin/private.dat', 'PRIVATE-MEDIA-BYTES');
  return zip.generateAsync({ type: 'nodebuffer' });
}

it('reuses only fully read, current symbol lists across sessions, and rebuilds after a cache fault', async () => {
  const profile = await mkdtemp(path.join(tmpdir(), 'panda-symbol-cache-'));
  const root = path.join(profile, '素材');
  const file = path.join(root, 'one.fla');
  const db = path.join(profile, 'desktop-library-symbols-v1.sqlite');
  const index = () => createDesktopLibraryDirectoryIndex(profile);
  let current = index();
  const run = (scope: 'fla-stage' | 'fla-library' = 'fla-stage') =>
    searchDesktopLibrary({ name: 'library.search', scope, roots: [root] }, new AbortController().signal, current);
  try {
    await mkdir(root);
    await writeFile(file, await actor('甲'));
    await writeFile(path.join(root, 'two.fla'), await actor('乙'));
    await writeFile(path.join(root, 'broken.fla'), 'partial');
    const first = await run();
    expect(first).toMatchObject({ ok: true, data: { scan: { filesScanned: 3, reusedFiles: 0 }, diagnosticCount: 1 } });
    expect(await run('fla-library')).toMatchObject({ data: { scan: { reusedFiles: 0 }, candidates: [
      { symbol: { displayName: '甲' } }, { symbol: { displayName: '暗格', location: 'unplaced' } },
      { symbol: { displayName: '乙' } }, { symbol: { displayName: '暗格' } },
    ] } });
    current.close();
    const stored = await readFile(db);
    expect(stored.includes(Buffer.from(root))).toBe(false);
    expect(stored.includes(Buffer.from('PRIVATE-MEDIA-BYTES'))).toBe(false);
    current = index();
    const warm = await run();
    expect(warm).toMatchObject({ data: { scan: { reusedFiles: 2 }, diagnosticCount: 1 } });
    if (first.ok && warm.ok) expect(warm.data.candidates).toEqual(first.data.candidates);
    expect(await run('fla-library')).toMatchObject({ data: { scan: { reusedFiles: 2 }, candidates: [
      { symbol: { sceneIndex: 1, parents: [], dependencyCount: 0 } }, {}, {}, {},
    ] } });
    await writeFile(file, await actor('更新后的丙'));
    await writeFile(path.join(root, 'broken.fla'), await actor('修复'));
    expect(await run()).toMatchObject({ data: { scan: { reusedFiles: 1 }, diagnosticCount: 0, candidates: [
      { symbol: { libraryItemName: '修复' } }, { symbol: { libraryItemName: '更新后的丙' } }, { symbol: { libraryItemName: '乙' } },
    ] } });
    await rename(file, path.join(root, 'gone.txt'));
    expect(await run()).toMatchObject({ data: { scan: { filesScanned: 2 }, candidates: [
      { symbol: { libraryItemName: '修复' } }, { symbol: { libraryItemName: '乙' } },
    ] } });
    current.close();
    await writeFile(db, 'interrupted disk cache');
    current = index();
    expect(await run()).toMatchObject({ ok: true, data: { scan: { filesScanned: 2 }, diagnosticCount: 0 } });
  } finally { current.close(); await rm(profile, { recursive: true, force: true }); }
});
