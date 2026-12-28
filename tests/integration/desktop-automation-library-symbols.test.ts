import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { expect, it } from 'vitest';
import { searchDesktopLibrary } from '../../src/main/ipc/desktop-automation-library';
import { DesktopLibraryCommandSchema } from '../../src/shared/desktop-automation-api';

async function search(root: string, params: Record<string, unknown>) {
  const command = DesktopLibraryCommandSchema.parse({ name: 'library.search', roots: [root], scope: 'fla-stage', ...params });
  if (command.name !== 'library.search') throw new Error('Wrong command');
  return searchDesktopLibrary(command, new AbortController().signal);
}

async function archive(timelines: string) {
  const zip = new JSZip();
  zip.file('DOMDocument.xml', '<DOMDocument xmlns="http://ns.adobe.com/xfl/2008/"><timelines>' + timelines +
    '</timelines></DOMDocument>');
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

it('finds the same FLA stage symbol by original name, reordered terms and a sentence without mixing poses', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-symbol-'));
  try {
    const name = '神机百炼新形态 受伤 背面';
    await writeFile(path.join(root, '516c27.fla'), await archive(
      '<DOMTimeline name="场景 1"><layers><DOMLayer name="图层_1"><frames><DOMFrame index="0"><elements>' +
      '<DOMSymbolInstance libraryItemName="神机百炼新形态 受伤"/><DOMSymbolInstance libraryItemName="神机百炼新形态 背面"/>' +
      '<DOMSymbolInstance libraryItemName="' + name + '"/></elements></DOMFrame></frames></DOMLayer></layers></DOMTimeline>'));
    const queries = [name, '背面 受伤 神机百炼', '找神机百炼新形态受伤的背面'].map((search, i) => ({ id: 'q' + i, search }));
    expect(await search(root, { queries })).toMatchObject({ ok: true, data: {
      groups: queries.map(({ id }) => ({ id, nextOffset: null, candidates: [{
        relativePath: '516c27.fla', sourceVersion: expect.any(String),
        symbol: { libraryItemName: name, scene: '场景 1', layer: '图层_1', frame: 1 },
      }] })),
    } });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('resumes a bounded stage scan without treating a failed file as an empty answer', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-resume-'));
  try {
    await writeFile(path.join(root, '01.fla'), 'incomplete download');
    await writeFile(path.join(root, '02.fla'), await archive(
      '<DOMTimeline name="初场"/><DOMTimeline name="夜"><layers><DOMLayer name="前景"><frames><DOMFrame index="29"><elements>' +
      '<DOMGroup><members><DOMSymbolInstance libraryItemName="角色/蝎子"/></members></DOMGroup>' +
      '</elements></DOMFrame></frames></DOMLayer></layers></DOMTimeline>'));
    expect(await search(root, { search: '蝎子', fileLimit: 1 })).toMatchObject({ ok: true, data: {
      scan: { filesScanned: 1, nextFileOffset: 1 }, candidates: [], diagnostics: [{ relativePath: '01.fla', code: 'FLA_STAGE_UNAVAILABLE' }],
    } });
    expect(await search(root, { search: '蝎子', fileOffset: 1 })).toMatchObject({ ok: true, data: {
      scan: { filesScanned: 1, nextFileOffset: null }, diagnosticCount: 0, candidates: [
        { symbol: { libraryItemName: '角色/蝎子', sceneIndex: 2, scene: '夜', frame: 30, layer: '前景' } },
      ],
    } });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('pages by full path, refreshes after replacement and separates unsupported size from unreadable files', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-pages-'));
  const source = path.join(root, 'actor.fla');
  const poses = (items: string[]) => archive('<DOMTimeline><layers><DOMLayer><frames><DOMFrame><elements>' +
    items.map(name => '<DOMSymbolInstance libraryItemName="' + name + '"/>').join('') +
    '</elements></DOMFrame></frames></DOMLayer></layers></DOMTimeline>');
  try {
    await writeFile(source, await poses(['甲/背面', '甲/背面', '乙/背面', '__Camera__']));
    expect(await search(root, { limit: 1 })).toMatchObject({ data: {
      candidates: [{ symbol: { libraryItemName: '甲/背面', occurrences: 2 } }], nextOffset: 1,
    } });
    expect(await search(root, { limit: 1, offset: 1 })).toMatchObject({ data: {
      candidates: [{ symbol: { libraryItemName: '乙/背面' } }], nextOffset: null,
    } });
    await writeFile(source, await poses(['丙/正面 手持碗']));
    expect(await search(root, { search: '背面' })).toMatchObject({ data: { candidates: [] } });
    const oversized = await poses(['大背景']);
    // Advertise a large document in the central directory without allocating a huge fixture.
    oversized.writeUInt32LE(40 * 1024 * 1024, oversized.lastIndexOf(Buffer.from([80, 75, 1, 2])) + 24);
    await writeFile(path.join(root, 'truncated.fla'), oversized);
    oversized.writeUInt32LE(257 * 1024 * 1024, oversized.lastIndexOf(Buffer.from([80, 75, 1, 2])) + 24);
    await writeFile(path.join(root, 'background.fla'), oversized);
    expect(await search(root, { search: '正面' })).toMatchObject({ data: {
      candidates: [{ symbol: { libraryItemName: '丙/正面 手持碗' } }],
      diagnostics: [{ relativePath: 'background.fla', code: 'FLA_STAGE_TOO_LARGE' },
        { relativePath: 'truncated.fla', code: 'FLA_STAGE_UNAVAILABLE' }],
    } });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('streams a large stage document to the last reference without expanding the import budget', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-large-scene-'));
  try {
    const zip = new JSZip();
    zip.file('DOMDocument.xml', Buffer.concat([Buffer.from('<DOMDocument>'), Buffer.alloc(32 * 1024 * 1024, 32),
      Buffer.from('<timelines><DOMTimeline><layers><DOMLayer><frames><DOMFrame><elements>' +
        '<DOMSymbolInstance libraryItemName="远山"/></elements></DOMFrame></frames></DOMLayer></layers>' +
        '</DOMTimeline></timelines></DOMDocument>')]));
    await writeFile(path.join(root, 'wide.fla'), await zip.generateAsync({ type: 'nodebuffer' }));
    expect(await search(root, { search: '远山' })).toMatchObject({ data: {
      candidates: [{ symbol: { libraryItemName: '远山' } }], diagnosticCount: 0,
    } });
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('finds nested and unplaced symbols by their titles without confusing display names with full storage paths', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-library-tree-'));
  try {
    const zip = await JSZip.loadAsync(await archive(
      '<DOMTimeline name="第一幕"><layers><DOMLayer name="演员"><frames><DOMFrame index="1"><elements>' +
      '<DOMSymbolInstance libraryItemName="大侠"/></elements></DOMFrame></frames></DOMLayer></layers></DOMTimeline>'));
    const symbol = (key: string, title: string, references: string[]) => {
      zip.file('LIBRARY/' + key + '.xml', '<DOMSymbolItem name="' + title + '" symbolType="graphic">' +
        '<timeline><DOMTimeline><layers><DOMLayer><frames><DOMFrame index="0"><elements>' +
        references.map(name => '<DOMSymbolInstance libraryItemName="' + name + '"/>').join('') +
        '</elements></DOMFrame></frames></DOMLayer></layers></DOMTimeline></timeline></DOMSymbolItem>');
    };
    symbol('角色/甲', '大侠', ['左臂']);
    symbol('甲/手臂', '左臂', ['甲/手', '大侠']);
    symbol('甲/手', '握拳', []);
    symbol('乙/手', '握拳', []);
    symbol('道具/孤岛', '道具', ['道具/孤岛']);
    const file = path.join(root, 'actors.fla');
    await writeFile(file, await zip.generateAsync({ type: 'nodebuffer' }));
    expect(await search(root, { search: '握拳' })).toMatchObject({ ok: true, data: { candidates: [] } });
    const scope = 'fla-library';
    expect(await search(root, { scope, search: '握拳' })).toMatchObject({ ok: true, data: { candidates: [
      { symbol: { libraryItemName: '甲/手', displayName: '握拳', location: 'nested', parents: ['甲/手臂'], stageOwner: '角色/甲' },
        nextCommand: { params: { libraryItemName: '甲/手' } } },
      { symbol: { libraryItemName: '乙/手', location: 'unplaced' }, nextCommand: { params: { libraryItemName: '乙/手' } } },
    ] } });
    expect(await search(root, { scope, search: '大侠' })).toMatchObject({ ok: true, data: { candidates: [{
      symbol: { libraryItemName: '角色/甲', location: 'stage', frame: 2, dependencies: ['甲/手臂'] },
    }] } });
    expect(await search(root, { scope, search: '孤岛' })).toMatchObject({ ok: true, data: { candidates: [{
      symbol: { location: 'unplaced' },
    }] } });
    symbol('角色/甲', '大侠', ['握拳']);
    await writeFile(file, await zip.generateAsync({ type: 'nodebuffer' }));
    expect(await search(root, { scope, search: '握拳' })).toMatchObject({ ok: true, data: { diagnosticCount: 1, candidates: [
      { symbol: { location: 'unknown' } }, { symbol: { location: 'unknown' } },
    ] } });
  } finally { await rm(root, { recursive: true, force: true }); }
});
