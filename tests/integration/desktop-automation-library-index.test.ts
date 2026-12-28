import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { expect, it, vi } from 'vitest';
import * as zipReader from '../../src/main/services/fla-library-zip';
import { stageSymbolMatcher } from '../../src/main/services/fla-stage-symbols';
import { createDesktopLibraryDirectoryIndex } from '../../src/main/ipc/desktop-automation-library-index';
import { librarySymbolCode, searchDesktopLibrary } from '../../src/main/ipc/desktop-automation-library';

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

it('keeps a short label through a metadata-only change or rename without accepting a different object', () => {
  const before = librarySymbolCode('old.fla', 'vol:id:123:456:111', '背面');
  expect(librarySymbolCode('new.fla', 'vol:id:123:456:222', '背面')).toBe(before);
  expect(librarySymbolCode('old.fla', 'vol:id:123:999:111', '背面')).not.toBe(before);
  expect(librarySymbolCode('old.fla', 'vol:other:123:456:111', '背面')).not.toBe(before);
  expect(librarySymbolCode('a.fla', 'vol:0:123:456:111', '背面')).not.toBe(
    librarySymbolCode('b.fla', 'vol:0:123:456:111', '背面'));
  expect(librarySymbolCode('folder/a.zip', 'zip:member1:vol:id:123:456:111', '背面')).not.toBe(
    librarySymbolCode('folder/a.zip', 'zip:member2:vol:id:123:456:111', '背面'));
});

it('looks up a moved file by its label and upgrades old cached labels without reusing stale versions', async () => {
  const profile = await mkdtemp(path.join(tmpdir(), 'panda-label-'));
  const root = path.join(profile, '素材');
  const source = path.join(root, 'one.fla');
  let index = createDesktopLibraryDirectoryIndex(profile);
  async function find(search?: string) {
    const result = await searchDesktopLibrary({ name: 'library.search', scope: 'fla-stage', search, roots: [root] },
      new AbortController().signal, index);
    if (!result.ok) throw Error(result.message);
    return result.data.candidates as Array<{ sourceVersion: string; sourcePath: string; code: string }>;
  }
  try {
    await mkdir(root);
    await writeFile(source, await actor('背面'));
    const [first] = await find();
    index.close();
    const oldVersion = first!.sourceVersion.replace(/:[^:]+$/u, ':prior');
    const oldLabel = createHash('sha256').update(JSON.stringify([first!.sourcePath, oldVersion, '背面']))
      .digest('hex').slice(0, 8);
    const sqlite = process.getBuiltinModule('node:sqlite')!;
    const db = new sqlite.DatabaseSync(path.join(profile, 'desktop-library-symbols-v1.sqlite'));
    db.exec('DROP TABLE legacy_labels');
    db.prepare('UPDATE symbols SET version=?').run(oldVersion);
    db.close();
    index = createDesktopLibraryDirectoryIndex(profile);
    expect(await find('#' + oldLabel)).toMatchObject([{ code: first!.code, nextCommand: {
      params: { expectedSource: first!.sourceVersion },
    } }]);
    await rename(source, path.join(root, 'two.fla'));
    expect(await find('#' + first!.code)).toMatchObject([{ relativePath: 'two.fla', code: first!.code }]);
    await writeFile(source, await actor('背面'));
    expect(await find('#' + oldLabel)).toHaveLength(0);
  } finally { index.close(); await rm(profile, { recursive: true, force: true }); }
});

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
    const single = await searchDesktopLibrary({ name: 'library.search', scope: 'fla-stage',
      roots: [root], file: 'two.fla' }, new AbortController().signal);
    expect(single).toMatchObject({ data: { scan: { filesScanned: 1 },
      candidates: [{ relativePath: 'two.fla', symbol: { libraryItemName: '乙' } }] } });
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

it('skips nonmatching cached payloads after restart, retaining normalized aliases, versions and exact row boundaries', async () => {
  const profile = await mkdtemp(path.join(tmpdir(), 'panda-name-index-'));
  const items = Array.from({ length: 240 }, (_, i) => ({
    libraryItemName: '山路/' + i, displayName: i === 239 ? 'ＡＢＣ－背　影' : '雪地' + i,
    location: 'stage' as const, parents: [], dependencies: [], parentCount: 0, dependencyCount: 0,
  }));
  const source = path.join(profile, 'actor.fla');
  let index = createDesktopLibraryDirectoryIndex(profile);
  try {
    index.symbols.entry(source, 'v1', true).write(items);
    index.close();
    index = createDesktopLibraryDirectoryIndex(profile);
    const entry = index.symbols.entry(source, 'v1', true);
    const skip = vi.fn(() => false);
    expect(entry.read(skip)?.length).toBe(0);
    expect(skip).toHaveBeenCalledTimes(1);
    for (const query of ['帮我找一下背影的abc', 'ＢＣ', '影', '山路／239']) {
      const match = stageSymbolMatcher(query);
      expect(entry.read(match.maybeIn)?.filter(match)).toContainEqual(items.at(-1));
    }
    const separate = stageSymbolMatcher('雪地 背影');
    expect(entry.read(separate.maybeIn)?.filter(separate)).toEqual([]);
    expect(index.symbols.entry(source, 'v2', true).read(skip)).toBeUndefined();
    expect(index.symbols.entry(source, 'v1', false).read(skip)).toBeUndefined();
    expect(entry.read()).toEqual(items);
    const changed = index.symbols.entry(source, 'v2', true);
    changed.write([{ ...items[0]!, displayName: '新下雪' }]);
    expect(changed.read(stageSymbolMatcher('背影').maybeIn)).toEqual([]);
    expect(changed.read(stageSymbolMatcher('新下雪').maybeIn)).toHaveLength(1);
  } finally { index.close(); await rm(profile, { recursive: true, force: true }); }
});

it('keeps metadata batches in file order across media, nested folders, diagnostics and resume boundaries', async () => {
  const profile = await mkdtemp(path.join(tmpdir(), 'panda-batch-'));
  const root = path.join(profile, '景'), sub = path.join(root, '08');
  const index = createDesktopLibraryDirectoryIndex(profile);
  try {
    await mkdir(sub, { recursive: true });
    const payload = await actor('夜市');
    const paths = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0') + '.fla');
    paths.splice(8, 0, '08/巷口.fla');
    for (const relative of paths) await writeFile(path.join(root, relative), relative === '17.fla' ? 'partial' : payload);
    await writeFile(path.join(root, '03.png'), 'cover');
    const query = { name: 'library.search', scope: 'fla-stage', roots: [root], search: '夜市' } as const;
    const run = async (fileOffset: number, fileLimit: number) => {
      const r = await searchDesktopLibrary({ ...query, roots: [root], fileOffset, fileLimit }, new AbortController().signal, index);
      if (!r.ok) throw Error(r.message);
      return r.data;
    };
    expect(await run(2, 16)).toMatchObject({ scan: { filesScanned: 16, nextFileOffset: 18 }, diagnosticCount: 0,
      candidates: paths.slice(2, 18).map(relativePath => ({ relativePath })) });
    expect(await run(18, 10)).toMatchObject({ scan: { filesScanned: 7, nextFileOffset: null },
      diagnostics: [{ relativePath: '17.fla' }], candidates: paths.slice(19).map(relativePath => ({ relativePath })) });
    expect(await run(3, 1)).toMatchObject({ scan: { filesScanned: 1, reusedFiles: 1 }, candidates: [{ relativePath: '03.fla' }] });
  } finally { index.close(); await rm(profile, { recursive: true, force: true }); }
});

it('reuses short-label hints across restarts without reading unrelated detail or treating a hint as a placement', async () => {
  const profile = await mkdtemp(path.join(tmpdir(), 'panda-label-hint-'));
  const root = path.join(profile, '人物');
  let index = createDesktopLibraryDirectoryIndex(profile);
  async function find(search?: string) {
    const r = await searchDesktopLibrary({ name: 'library.search', scope: 'fla-stage', search, roots: [root] },
      new AbortController().signal, index);
    if (!r.ok) throw Error(r.message);
    return r.data.candidates as Array<{ code: string; relativePath: string; sourceVersion: string }>;
  }
  try {
    await mkdir(root);
    await writeFile(path.join(root, 'a.fla'), await actor('甲'));
    await writeFile(path.join(root, 'b.fla'), await actor('乙'));
    const initial = await find();
    const code = '#' + initial[1]!.code;
    expect(await find(code)).toEqual([initial[1]]);
    index.close();
    index = createDesktopLibraryDirectoryIndex(profile);
    const opened: string[] = [];
    const original = index.symbols.entry;
    vi.spyOn(index.symbols, 'entry').mockImplementation((source, ...args) => {
      const entry = original(source, ...args);
      const read = entry.read.bind(entry);
      entry.read = (...params) => { opened.push(path.basename(source)); return read(...params); };
      return entry;
    });
    expect(await find(code)).toEqual([initial[1]]);
    expect(opened).toEqual(['b.fla']);
    await writeFile(path.join(root, 'b.fla'), await actor('替换过的乙'));
    expect(await find(code)).toEqual([]);
    expect(await find('替换过的乙')).toHaveLength(1);
  } finally { index.close(); await rm(profile, { recursive: true, force: true }); }
});

it('keeps only same-version short labels and folded name hints hot without querying SQLite on every miss', async () => {
  const profile = await mkdtemp(path.join(tmpdir(), 'panda-hot-hints-'));
  const index = createDesktopLibraryDirectoryIndex(profile);
  try {
    const entry = index.symbols.entry('sample.fla', 'first', false);
    const one = { libraryItemName: '小摊', scene: '甲', layer: '街', sceneIndex: 1, frame: 1, occurrences: 1 };
    entry.write([one]);
    entry.saveCodes('ABCDEF01');
    const read = vi.spyOn(process.getBuiltinModule('node:sqlite')!.StatementSync.prototype, 'get');
    try {
      const repeat = index.symbols.entry('sample.fla', 'first', false);
      expect(repeat.read(stageSymbolMatcher('另一件').maybeIn)).toEqual([]);
      expect(repeat.codes()).toBe('ABCDEF01');
      expect(read).not.toHaveBeenCalled();
    } finally { read.mockRestore(); }
    const newer = index.symbols.entry('sample.fla', 'second', false);
    expect(newer.codes()).toBeUndefined();
    expect(newer.read(stageSymbolMatcher('另一件').maybeIn)).toBeUndefined();
    newer.write([{ ...one, libraryItemName: '另一件' }]);
    expect(newer.read(stageSymbolMatcher('另一件').maybeIn)).toHaveLength(1);
    expect(entry.codes()).toBeUndefined();
    expect(entry.read(stageSymbolMatcher('小摊').maybeIn)).toBeUndefined();
  } finally { index.close(); await rm(profile, { recursive: true, force: true }); }
});

it('reuses versioned ZIP listings, preserving skipped entries, and reopens replaced archives', async () => {
  const profile = await mkdtemp(path.join(tmpdir(), 'panda-zip-names-'));
  const index = createDesktopLibraryDirectoryIndex(profile);
  const root = path.join(profile, '素材');
  const file = path.join(root, '动画.zip');
  const listing = vi.spyOn(zipReader, 'listZipFlas');
  const find = async () => {
    const r = await searchDesktopLibrary({ name: 'library.search', scope: 'fla-stage', roots: [root] },
      new AbortController().signal, index);
    if (!r.ok) throw Error(r.message);
    return r.data;
  };
  try {
    await mkdir(root);
    const first = new JSZip().file('雨.fla', await actor('落雨')).file('../outside.fla', 'outside');
    await writeFile(file, await first.generateAsync({ type: 'nodebuffer' }));
    for (let i = 0; i < 2; i++) {
      expect(await find()).toMatchObject({ candidates: [{ archiveEntry: '雨.fla', symbol: { libraryItemName: '落雨' } }],
        diagnostics: [{ code: 'ZIP_INCOMPLETE' }] });
    }
    expect(listing).toHaveBeenCalledTimes(1);
    await writeFile(file, 'partial download');
    expect(await find()).toMatchObject({ candidates: [], diagnostics: [{ code: 'ZIP_UNAVAILABLE' }] });
    await writeFile(file, await new JSZip().file('雪景.fla', await actor('晴雪')).generateAsync({ type: 'nodebuffer' }));
    expect(await find()).toMatchObject({ candidates: [{ archiveEntry: '雪景.fla', symbol: { libraryItemName: '晴雪' } }], diagnosticCount: 0 });
  } finally { listing.mockRestore(); index.close(); await rm(profile, { recursive: true, force: true }); }
});

it('keeps fresh folder names when a large library cycles the active directory watches', async () => {
  const profile = await mkdtemp(path.join(tmpdir(), 'panda-folder-names-'));
  const index = createDesktopLibraryDirectoryIndex(profile);
  try {
    const root = await realpath(profile);
    const first = path.join(root, '0');
    await mkdir(first);
    const names = await index.read(root, first);
    for (let i = 1; i <= 34; i++) {
      const directory = path.join(root, String(i));
      await mkdir(directory);
      await index.read(root, directory);
    }
    expect(await index.read(root, first)).toBe(names);
    await writeFile(path.join(first, 'new.fla'), 'new');
    expect(await index.read(root, first)).toEqual([{ name: 'new.fla', directory: false }]);
  } finally { index.close(); await rm(profile, { recursive: true, force: true }); }
});
