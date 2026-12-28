import { randomUUID, createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { createVisualCache } from '../../src/main/services/library-visual-cache';
import { createLibrarySymbolIndex } from '../../src/main/ipc/desktop-library-symbol-index';
import { createDesktopLibraryDirectoryIndex } from '../../src/main/ipc/desktop-automation-library-index';
import { createArsenalShelf } from '../../src/main/ipc/arsenal-shelf';
import { createArsenalStorage } from '../../src/main/services/arsenal-storage';
import { createLibraryVisualSearch } from '../../src/main/ipc/desktop-library-visual';
import { searchDesktopLibrary } from '../../src/main/ipc/desktop-automation-library';
import { ProjectService } from '../../src/main/services/ProjectService';
import { createFlaSymbolBrowser } from '../../src/main/ipc/fla-symbol-browser';
import { FlaLibraryResultSchema } from '../../src/shared/fla-library-api';

it('moves and clears only disposable Arsenal indexes at restart, preserving offline knowledge and formal outputs', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'arsenal-storage-')));
  const profile = path.join(root, '资料'), other = path.join(root, '盘二'), sources = path.join(root, '原件');
  try {
    await Promise.all([profile, other, sources].map(dir => mkdir(dir)));
    const knowledge = path.join(profile, 'arsenal-choices-v1.sqlite');
    const output = path.join(root, '输出.mp4');
    const original = path.join(sources, '原件.fla');
    await Promise.all([[knowledge, 'manual'], [output, 'result'], [original, 'source']].map(([file, bytes]) => writeFile(file!, bytes!)));
    let storage = await createArsenalStorage(profile);
    const legacy = path.join(storage.active.directory, 'desktop-library-index-v1.json');
    await writeFile(legacy, 'index');
    await storage.change({ directory: other, cacheMiB: 32 });
    expect(storage.status()).toMatchObject({ restartRequired: true, budgetMiB: 32 });
    expect(await readFile(legacy, 'utf8')).toBe('index');
    storage = await createArsenalStorage(profile);
    expect(path.dirname(storage.active.directory)).toBe(other);
    expect(storage.active.cacheMiB).toBe(32);
    const cache = path.join(storage.active.directory, 'desktop-library-visual-v1.sqlite');
    await writeFile(cache, 'disposable');
    const unknown = path.join(storage.active.directory, 'manual.txt');
    await writeFile(unknown, 'not-cache');
    await rename(sources, sources + '-offline');
    await storage.change({ clear: true });
    expect(await readFile(cache, 'utf8')).toBe('disposable');
    storage = await createArsenalStorage(profile);
    expect(storage.status()).toMatchObject({ restartRequired: false });
    await expect(readFile(cache)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(unknown, 'utf8')).toBe('not-cache');
    expect(await readFile(knowledge, 'utf8')).toBe('manual');
    expect(await readFile(output, 'utf8')).toBe('result');
    expect(await readFile(path.join(sources + '-offline', '原件.fla'), 'utf8')).toBe('source');
    await expect(storage.change({ directory: path.join(root, 'missing') })).rejects.toThrow();
    expect(storage.status().cacheDirectory).toBe(storage.active.directory);
    await rename(storage.active.directory, storage.active.directory + '-offline');
    const recovered = await createArsenalStorage(profile);
    expect(recovered.active.directory).toBe(profile);
    expect(recovered.status().unavailable).toBe(true);
    expect(await readFile(knowledge, 'utf8')).toBe('manual');
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('retains actual approved choices and covers while sources are disconnected and the cache is rebuilt', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'arsenal-storage-real-')));
  const profile = path.join(root, 'profile'), source = path.join(root, 'source'), destination = path.join(root, 'cache');
  await Promise.all([profile, source, destination].map(dir => mkdir(dir)));
  const original = path.join(source, '原件.fla');
  const pixels = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
  let shelf = createArsenalShelf(profile, async data => Buffer.from(data, 'base64'));
  try {
    await writeFile(original, 'actual-source');
    const preview = { sourcePath: original, libraryItemName: '角色', sourceVersion: 'old', code: 'ABCDEF12',
      sourceDigest: createHash('sha256').update('actual-source').digest('hex'), frameIndex: 0, frameCount: 1, pngBase64: pixels, originalSize: { width: 1, height: 1 }, archiveEntry: undefined };
    const kept = await shelf.run(source, { type: 'keep', previewId: randomUUID(), jobId: randomUUID() }, 'director', () => preview);
    if (kept.kind !== 'shelf') throw Error('Missing shelf');
    const id = kept.items[0]!.id;
    await shelf.run(source, { type: 'edit', id, change: { actor: '手工演员', note: '重要理由', approved: true, decision: 'locked' } }, 'director');
    await shelf.run(source, { type: 'save-filter', group: 'locked', query: '角色' }, 'director');
    const backup = path.join(root, '知识.arsenal');
    expect(await shelf.transfer(source, { type: 'backup', file: backup, apply: true })).toMatchObject({ added: 1, filters: 1 });
    shelf.close();
    await rename(source, source + '-offline');
    let storage = await createArsenalStorage(profile);
    await storage.change({ directory: destination, cacheMiB: 32, clear: true });
    storage = await createArsenalStorage(profile);
    expect(storage.status().restartRequired).toBe(false);
    shelf = createArsenalShelf(profile, async data => Buffer.from(data, 'base64'));
    expect(await shelf.run(source, { type: 'list' }, 'director')).toMatchObject({
      kind: 'shelf', offline: true, items: [{ id, actor: '手工演员', note: '重要理由', approved: true, decision: 'locked' }],
      filters: [{ group: 'locked', query: '角色' }],
    });
    const cover = await shelf.run(source, { type: 'cover', id }, 'director');
    expect(cover.kind).toBe('thumbnail');
    await rename(source + '-offline', source);
    expect(await shelf.run(source, { type: 'list' }, 'director')).toMatchObject({
      kind: 'shelf', items: [{ id, actor: '手工演员', note: '重要理由' }],
    });
    expect(await readFile(original, 'utf8')).toBe('actual-source');
    expect((await readFile(backup, 'utf8')).length).toBeGreaterThan(0);
  } finally { shelf.close(); await rm(root, { recursive: true, force: true }); }
});

it('refuses hardlinked knowledge files and a replaced cache root before lazy open and persistence', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'arsenal-cache-identity-')));
  const profile = path.join(root, 'profile'), source = path.join(root, 'source'), destination = path.join(root, 'cache');
  await Promise.all([profile, source, destination].map(dir => mkdir(dir)));
  let storage = await createArsenalStorage(profile);
  await storage.change({ directory: destination });
  storage = await createArsenalStorage(profile);
  const active = storage.active.directory;
  const protectedDatabase = path.join(profile, 'knowledge.sqlite');
  const sqlite = process.getBuiltinModule('node:sqlite')!;
  const db = new sqlite.DatabaseSync(protectedDatabase);
  db.exec("CREATE TABLE knowledge (note TEXT); INSERT INTO knowledge VALUES ('chosen');");
  db.close();
  const bytes = await readFile(protectedDatabase);
  const visualFile = path.join(active, 'desktop-library-visual-v1.sqlite');
  const symbolFile = path.join(active, 'desktop-library-symbols-v1.sqlite');
  await link(protectedDatabase, visualFile);
  await link(protectedDatabase, symbolFile);
  const standalone = createVisualCache(active);
  const symbols = createLibrarySymbolIndex(active);
  try {
    standalone.entry('source', 'version', 'method', 'full', null).write(new Float32Array(768));
    symbols.entry('source', 'version', false).write([{ libraryItemName: 'item', scene: 'scene', sceneIndex: 1, layer: 'layer', frame: 1, occurrences: 1 }]);
    expect(await readFile(protectedDatabase)).toEqual(bytes);
    await rm(visualFile);
    await rm(symbolFile);
    const guard = storage.allowFile;
    const visual = createVisualCache(active, 32, guard);
    const index = createDesktopLibraryDirectoryIndex(active, 32, guard);
    try {
      await writeFile(path.join(source, '角色.fla'), 'file');
      await index.read(source, source);
      await rename(active, active + '-old');
      await mkdir(active);
      await writeFile(path.join(active, '.panda-arsenal-cache.json'), await readFile(path.join(active + '-old', '.panda-arsenal-cache.json')));
      // Even an identical marker is not a valid replacement of the live directory.
      visual.entry('source', 'version', 'method', 'full', null).write(new Float32Array(768));
      await index.flush();
      await expect(stat(visualFile)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(stat(path.join(active, 'desktop-library-index-v1.json'))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(storage.status().unavailable).toBe(true);
      expect((await createArsenalStorage(profile)).active.directory).toBe(profile);
      expect(await readFile(protectedDatabase)).toEqual(bytes);
    } finally { visual.close(); index.close(); }
  } finally { standalone.close(); symbols.close(); await rm(root, { recursive: true, force: true }); }
});

it('reports an existing oversized index without claiming it shrank and can cancel a blocked cleanup', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'arsenal-cache-budget-')));
  try {
    let storage = await createArsenalStorage(root);
    const visualFile = path.join(root, 'desktop-library-visual-v1.sqlite');
    const sqlite = process.getBuiltinModule('node:sqlite')!;
    const db = new sqlite.DatabaseSync(visualFile);
    db.exec('CREATE TABLE features(id INTEGER PRIMARY KEY, source TEXT NOT NULL UNIQUE, version TEXT NOT NULL, vector BLOB NOT NULL) STRICT;');
    db.prepare('INSERT INTO features(source,version,vector) VALUES(?,?,?)').run('existing', 'v', Buffer.alloc(12 * 1024 * 1024));
    db.close();
    const before = (await stat(visualFile)).size;
    await storage.change({ cacheMiB: 16 });
    storage = await createArsenalStorage(root);
    expect(storage.status()).toMatchObject({ existingBytes: before, overBudget: true, activeBudgetMiB: 16 });
    const visual = createVisualCache(root, 5, storage.allowFile);
    try { visual.entry('new', 'v', 'method', 'full', null).write(new Float32Array(768)); }
    finally { visual.close(); }
    expect((await stat(visualFile)).size).toBeLessThanOrEqual(before);
    const alias = path.join(root, 'valuable.sqlite');
    await link(visualFile, alias);
    await storage.change({ clear: true });
    storage = await createArsenalStorage(root);
    expect(storage.status()).toMatchObject({ clearPending: true, unavailable: true });
    expect((await stat(alias)).size).toBe((await stat(visualFile)).size);
    await storage.change({ cancelClear: true });
    expect(storage.status()).toMatchObject({ clearPending: false, restartRequired: false });
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('suspends heavy visual work and persistent cache growth on simulated low disk, retaining live names and resuming', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'arsenal-workload-')));
  const profile = path.join(root, 'profile'), sources = path.join(root, 'materials');
  await mkdir(profile); await mkdir(sources);
  const original = path.join(sources, 'actor.png');
  const knowledge = path.join(profile, 'arsenal-choices-v1.sqlite'), output = path.join(root, 'formal.mp4');
  const png = await readFile('tests/fixtures/fla-object-motion/animate-5.png');
  await Promise.all([writeFile(original, png), writeFile(knowledge, 'manual'), writeFile(output, 'formal')]);
  let available = 8 * 1024 * 1024;
  const storage = await createArsenalStorage(profile, async () => available);
  const index = createDesktopLibraryDirectoryIndex(profile, 128, storage.allowFile, storage.resources);
  let decoded = 0;
  const visual = createLibraryVisualSearch(profile, index, async (_file, side) => {
    decoded++;
    return Buffer.alloc(side * side * 4, 255);
  }, undefined, undefined, profile, 64, storage.allowFile, storage.resources);
  const signal = new AbortController().signal;
  const listing = () => searchDesktopLibrary({ name: 'library.search', roots: [sources], search: 'actor' }, signal, index);
  try {
    expect(storage.status()).toMatchObject({ diskPressure: 'low', visualDevice: 'cpu', visualFileLimit: 0 });
    expect(await listing()).toMatchObject({ ok: true, data: { candidates: [{ relativePath: 'actor.png' }] } });
    await expect(stat(path.join(profile, 'desktop-library-index-v1.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    const ref = { root: sources, relativePath: 'actor.png' };
    expect(await visual.search({ name: 'library.visual', roots: [sources], text: 'actor' }, signal))
      .toMatchObject({ ok: true, data: { method: 'filename', limitations: ['LOW_DISK_VISUAL_PAUSED'] } });
    const browser = createFlaSymbolBrowser(() => undefined, undefined, index, { visual });
    try {
      expect(FlaLibraryResultSchema.parse(await browser.read(sources, { kind: 'visual', text: 'actor' })))
        .toMatchObject({ kind: 'pictures', method: 'filename', limitations: ['LOW_DISK_VISUAL_PAUSED'],
          items: [{ relativePath: 'actor.png' }] });
      const found = await listing();
      if (!found.ok) throw Error(found.message);
      const sourceVersion = (found.data.candidates as { sourceVersion: string }[])[0]!.sourceVersion;
      await expect(browser.read(sources, { kind: 'visual', reference: { relativePath: 'actor.png', sourceVersion } }))
        .rejects.toThrow('可用空间不足');
    } finally { browser.close(); }
    expect(await visual.search({ name: 'library.visual', roots: [sources], references: [ref], method: 'color-layout' }, signal))
      .toMatchObject({ ok: false, code: 'UNAVAILABLE' });
    expect(decoded).toBe(0);
    expect(await readFile(knowledge, 'utf8')).toBe('manual');
    expect(await readFile(output, 'utf8')).toBe('formal');
    expect(await readFile(original)).toEqual(png);
    const projects = new ProjectService();
    const project = await projects.createAt(root, '低空间模拟作品', { name: '低空间模拟作品' });
    await projects.save(project.projectRoot, { ...project.project, name: '继续创作' }, 1);
    expect((await projects.open(project.projectRoot)).project.name).toBe('继续创作');
    available = 2 * 1024 ** 3;
    await storage.resources.refresh(true);
    await storage.change({ visualWorkload: 'light', visualDevicePreference: 'gpu-preferred' });
    expect(storage.status()).toMatchObject({ diskPressure: 'normal', visualWorkload: 'light', visualFileLimit: 100, visualDevicePreference: 'gpu-preferred', visualDevice: 'unknown' });
    expect(await listing()).toMatchObject({ ok: true });
    expect((await stat(path.join(profile, 'desktop-library-index-v1.json'))).size).toBeGreaterThan(0);
    expect(await visual.search({ name: 'library.visual', roots: [sources], references: [ref],
      method: 'color-layout', fileLimit: 1000 }, signal)).toMatchObject({ ok: true, data: {
      method: 'color-layout', budget: { fileLimit: 100 }, candidates: [{ relativePath: 'actor.png' }],
    } });
    expect(decoded).toBeGreaterThan(0);
    await storage.change({ visualWorkload: 'paused' });
    expect(await visual.search({ name: 'library.visual', roots: [sources], references: [ref] }, signal))
      .toMatchObject({ ok: false, code: 'UNAVAILABLE' });
    const reopened = await createArsenalStorage(profile, async () => available);
    expect(reopened.status()).toMatchObject({ visualWorkload: 'paused', visualFileLimit: 0, visualDevicePreference: 'gpu-preferred' });
  } finally {
    await visual.close(); index.close(); await rm(root, { recursive: true, force: true });
  }
});

it('releases the current visual scratch before pausing further admissions and retains unknown files', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'arsenal-pressure-transition-')));
  const profile = path.join(root, 'profile'), source = path.join(root, 'source');
  await mkdir(profile); await mkdir(source);
  const png = await readFile('tests/fixtures/fla-object-motion/animate-5.png');
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16"/></svg>';
  await writeFile(path.join(source, 'a.svg'), svg); await writeFile(path.join(source, 'b.svg'), svg);
  await writeFile(path.join(source, 'reference.png'), png);
  const unknown = path.join(profile, 'unknown.tmp'); await writeFile(unknown, 'unowned');
  let free = 2 * 1024 ** 3;
  const storage = await createArsenalStorage(profile, async () => free);
  const index = createDesktopLibraryDirectoryIndex(profile, 128, storage.allowFile, storage.resources);
  const scratch: string[] = [];
  const visual = createLibraryVisualSearch(profile, index, async (file, side) => {
    if (file !== path.join(source, 'reference.png')) {
      scratch.push(path.dirname(file));
      free = 1; await storage.resources.refresh(true);
    }
    return Buffer.alloc(side * side * 4, 255);
  }, { generate: async (_file, output) => { await writeFile(output, png); } }, undefined,
  profile, 64, storage.allowFile, storage.resources);
  try {
    const result = await visual.search({ name: 'library.visual', roots: [source], search: '.svg', method: 'color-layout',
      references: [{ root: source, relativePath: 'reference.png' }] }, new AbortController().signal);
    expect(result).toMatchObject({ ok: true, data: { limitations: ['LOW_DISK_VISUAL_PAUSED'],
      scan: { filesScanned: 1, nextFileOffset: 1 }, budget: { stopReason: 'resource-paused' }, candidates: [{ relativePath: 'a.svg' }] } });
    expect(scratch).toHaveLength(1);
    await expect(stat(scratch[0]!)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(unknown, 'utf8')).toBe('unowned');
  } finally { await visual.close(); index.close(); await rm(root, { recursive: true, force: true }); }
});

it('moves durable knowledge separately from disposable caches and refuses stale fallback after a successful switch', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'arsenal-knowledge-location-')));
  const profile = path.join(root, 'profile'), source = path.join(root, 'source'), target = path.join(root, 'knowledge'), cache = path.join(root, 'cache');
  await Promise.all([profile, source, target, cache].map(directory => mkdir(directory)));
  const original = path.join(source, '角色.fla');
  const bytes = 'real version';
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAO+jRZkAAAAASUVORK5CYII=';
  let storage = await createArsenalStorage(profile);
  let shelf = createArsenalShelf(storage.knowledgeDirectory, async data => Buffer.from(data, 'base64'), undefined, undefined, storage.assertKnowledgeDirectory);
  try {
    await writeFile(original, bytes);
    const kept = await shelf.run(source, { type: 'keep', previewId: randomUUID(), jobId: randomUUID() }, 'director', () => ({
      sourcePath: original, libraryItemName: '角色', sourceVersion: 'old', code: 'ABCDEF12',
      sourceDigest: createHash('sha256').update(bytes).digest('hex'), frameIndex: 0, frameCount: 1, pngBase64: png, originalSize: { width: 1, height: 1 }, archiveEntry: undefined,
    }));
    if (kept.kind !== 'shelf') throw Error('Missing shelf');
    const id = kept.items[0]!.id;
    await shelf.run(source, { type: 'edit', id, change: { actor: '原始批注', note: '保留', approved: true } }, 'director');
    await writeFile(path.join(profile, 'arsenal-inspection-queue-v1.json'), '{"version":1,"batches":[]}');
    expect(storage.status(source)).toMatchObject({ knowledgeDirectory: profile, resultDirectory: source });
    await storage.changeDurable('knowledge', source, target);
    await storage.change({ directory: cache, clear: true });
    expect(storage.status(source)).toMatchObject({ knowledgeDirectory: profile, knowledgePending: target, restartRequired: true });
    // A replaced destination is not a valid selection. Source remains usable.
    await rename(target, target + '-offline');
    await mkdir(target);
    shelf.close();
    storage = await createArsenalStorage(profile);
    expect(storage.status(source)).toMatchObject({ knowledgeDirectory: profile, knowledgePending: target, knowledgeUnavailable: true });
    shelf = createArsenalShelf(storage.knowledgeDirectory, async data => Buffer.from(data, 'base64'), undefined, undefined, storage.assertKnowledgeDirectory);
    expect(await shelf.run(source, { type: 'list' }, 'director')).toMatchObject({ kind: 'shelf', items: [{ id, actor: '原始批注', note: '保留' }] });
    await storage.changeDurable('knowledge', source, target);
    shelf.close();
    storage = await createArsenalStorage(profile);
    const moved = storage.knowledgeDirectory;
    expect(path.dirname(moved)).toBe(target);
    expect(storage.status(source)).toMatchObject({ knowledgeUnavailable: false, restartRequired: false });
    expect(await readFile(path.join(moved, 'arsenal-inspection-queue-v1.json'), 'utf8')).toBe('{"version":1,"batches":[]}');
    shelf = createArsenalShelf(moved, async data => Buffer.from(data, 'base64'), undefined, undefined, storage.assertKnowledgeDirectory);
    expect(await shelf.run(source, { type: 'list' }, 'director')).toMatchObject({ kind: 'shelf', items: [{ id, actor: '原始批注', note: '保留' }] });
    await shelf.run(source, { type: 'edit', id, change: { note: '新位置手调' } }, 'director');
    shelf.close();
    await storage.change({ clear: true });
    storage = await createArsenalStorage(profile);
    shelf = createArsenalShelf(storage.knowledgeDirectory, async data => Buffer.from(data, 'base64'), undefined, undefined, storage.assertKnowledgeDirectory);
    expect(await shelf.run(source, { type: 'list' }, 'director')).toMatchObject({ kind: 'shelf', items: [{ id, actor: '原始批注', note: '新位置手调' }] });
    expect(await readFile(original, 'utf8')).toBe(bytes);
    shelf.close();
    await rename(moved, moved + '-offline');
    storage = await createArsenalStorage(profile);
    expect(storage.status(source)).toMatchObject({ knowledgeDirectory: moved, knowledgeUnavailable: true });
    expect(() => storage.assertKnowledgeDirectory()).toThrow('不可用');
    expect(await readFile(path.join(profile, 'arsenal-choices-v1.sqlite'))).not.toHaveLength(0);
  } finally { shelf.close(); await rm(root, { recursive: true, force: true }); }
});

it('does not resume a partial durable copy as authoritative after an interrupted startup', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'arsenal-interrupted-location-')));
  const profile = path.join(root, 'profile'), target = path.join(root, 'target');
  const staged = path.join(target, '.panda-arsenal-data-interrupted');
  await mkdir(profile); await mkdir(staged, { recursive: true });
  try {
    const original = path.join(profile, 'arsenal-choices-v1.sqlite');
    await writeFile(original, 'original');
    await writeFile(path.join(staged, 'arsenal-choices-v1.sqlite'), 'partial');
    const owner = randomUUID();
    await writeFile(path.join(staged, '.panda-arsenal-data.json'), owner);
    const storage = await createArsenalStorage(profile);
    await storage.changeDurable('knowledge', undefined, target);
    const config = path.join(profile, 'arsenal-cache-settings-v1.json');
    const saved = JSON.parse(await readFile(config, 'utf8'));
    const info = await stat(staged, { bigint: true });
    saved.durable.knowledge.attempt = { directory: staged, identity: info.dev + ':' + info.ino, owner };
    await writeFile(config, JSON.stringify(saved));
    const reopened = await createArsenalStorage(profile);
    expect(reopened.status()).toMatchObject({ knowledgeDirectory: profile, knowledgePending: target,
      knowledgeUnavailable: true, knowledgeFailure: expect.stringContaining('中断'), knowledgeResidual: staged });
    expect(await readFile(original, 'utf8')).toBe('original');
    expect(await readFile(path.join(staged, 'arsenal-choices-v1.sqlite'), 'utf8')).toBe('partial');
    await reopened.changeDurable('knowledge', undefined);
    expect((await createArsenalStorage(profile)).status()).toMatchObject({ knowledgeDirectory: profile, knowledgeUnavailable: false, restartRequired: false });
  } finally { await rm(root, { recursive: true, force: true }); }
});
