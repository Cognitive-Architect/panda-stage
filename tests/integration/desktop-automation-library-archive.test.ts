import { mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { expect, it } from 'vitest';
import { inspectDesktopLibrary, searchDesktopLibrary } from '../../src/main/ipc/desktop-automation-library';
import { readFlaSourceBytes } from '../../src/main/services/fla-import-preflight-service';
import { DesktopLibraryCommandSchema } from '../../src/shared/desktop-automation-api';

async function actor(name: string) {
  const zip = new JSZip();
  zip.file('DOMDocument.xml', '<DOMDocument><timelines><DOMTimeline><layers><DOMLayer><frames>' +
    '<DOMFrame index="0"><elements><DOMSymbolInstance libraryItemName="背面"/></elements></DOMFrame>' +
    '</frames></DOMLayer></layers></DOMTimeline></timelines></DOMDocument>');
  zip.file('LIBRARY/背面.xml', '<DOMSymbolItem name="' + name + '"/>');
  return zip.generateAsync({ type: 'nodebuffer' });
}

it('keeps the ZIP and inner paths separate, pins the exact member, and never extracts files into the library', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-archive-'));
  const signal = new AbortController().signal;
  try {
    const file = path.join(root, '来稿.zip');
    const actors = [await actor('甲'), await actor('乙')];
    const source = new JSZip();
    source.file('甲/角色.fla', actors[0]!);
    source.file('乙/角色.fla', actors[1]!);
    source.file('坏/角色.fla', 'partial download');
    source.file('other.exe', 'not media');
    const nested = new JSZip();
    nested.file('隐藏/角色.fla', actors[0]!);
    source.file('额外/嵌套.zip', await nested.generateAsync({ type: 'nodebuffer' }));
    source.file('额外/未支持.7z', 'unverified archive bytes');

    source.file('../outside.fla', actors[0]!);
    await writeFile(file, await source.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
    const search = async (params: object) => {
      const command = DesktopLibraryCommandSchema.parse({ name: 'library.search', roots: [root], scope: 'fla-stage', ...params });
      if (command.name !== 'library.search') throw Error('Wrong command.');
      const result = await searchDesktopLibrary(command, signal);
      if (!result.ok) throw Error(result.message);
      return result.data;
    };
    expect(await search({ fileLimit: 1 })).toMatchObject({ scan: { nextFileOffset: 1 },
      candidates: [{ relativePath: '来稿.zip', archiveEntry: '甲/角色.fla' }] });
    await writeFile(path.join(root, 'unrelated.fla'), actors[0]!);
    const hits = await search({ scope: 'fla-library', extensions: ['zip'], search: '背面' });
    expect(hits).toMatchObject({ scan: { filesScanned: 3 }, diagnosticCount: 3,
      diagnostics: expect.arrayContaining([{ root: await realpath(root), relativePath: '来稿.zip', code: 'ZIP_NESTED_UNSUPPORTED', count: 2 }]),
      candidates: [
      { relativePath: '来稿.zip', archiveEntry: '甲/角色.fla', symbol: { displayName: '甲' } },
      { relativePath: '来稿.zip', archiveEntry: '乙/角色.fla', symbol: { displayName: '乙' } },
    ] });
    const list = hits.candidates as Array<{ code: string; nextCommand: { params: object } }>;
    expect(list[0]!.code).not.toBe(list[1]!.code);
    const inspect = async (overrides: object = {}) => {
      const command = DesktopLibraryCommandSchema.parse({ name: 'library.inspect', ...list[1]!.nextCommand.params, ...overrides });
      if (command.name !== 'library.inspect') throw Error('Wrong command.');
      return inspectDesktopLibrary(command, signal, (selected, version) => ({ ok: true, data: { selected, version } }));
    };
    const picked = await inspect();
    if (!picked.ok) throw Error(picked.message);
    const version = String(picked.data.version);
    const selectedPath = picked.data.selected;
    expect(selectedPath).toBe(await realpath(file));
    if (typeof selectedPath !== 'string') throw Error('Expected the selected canonical path.');
    const selected = await readFlaSourceBytes(selectedPath, signal, version);
    expect(selected.basename).toBe('角色.fla');
    expect(Buffer.from(selected.bytes).equals(actors[1]!)).toBe(true);
    expect(await inspect({ archiveEntry: '甲/角色.fla' })).toMatchObject({ ok: false });
    expect(await inspect({ archiveEntry: '../角色.fla' })).toMatchObject({ ok: false });
    expect((await readdir(root)).sort()).toEqual(['unrelated.fla', '来稿.zip']);
    await writeFile(file, 'replaced');
    await expect(readFlaSourceBytes(selectedPath, signal, version)).rejects.toThrow();
    expect(await inspect()).toMatchObject({ ok: false });
  } finally { await rm(root, { recursive: true, force: true }); }
});
