// #2480 regression cases. Place this file in tests/integration/.
// pnpm exec vitest run --config vitest.integration.config.ts tests/integration/arsenal-2480-regressions.test.ts
// All files and databases belong to disposable test profiles.
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { crc32 } from 'node:zlib';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as windowsVolume from '../../src/main/services/windows-volume';
import { createArsenalStorage } from '../../src/main/services/arsenal-storage';
import { createArsenalShelf } from '../../src/main/ipc/arsenal-shelf';
import { selectedSourceVersion } from '../../src/main/services/selected-source-version';

// Each fixture creates ordinary local files under a disposable realpath.
// These business regressions verify actual file bytes, versions and writes;
// the separate native Windows volume tests own placeholder-probe behavior.
// Avoid spawning the Windows attribute helper for every known local fixture
// source, which made many otherwise passing business checks timeout under
// concurrent Windows CI. Anything outside these exact real directories, or a
// missing/symlink/aliased leaf, still takes the real helper path.
const fixtureRoots = new Set<string>();
const originalAvailability = windowsVolume.queryWindowsFileAvailability;
const lexicalKey = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value;
beforeEach(() => {
  vi.spyOn(windowsVolume, 'queryWindowsFileAvailability').mockImplementation(async (file, signal) => {
    signal?.throwIfAborted();
    const absolute = path.resolve(file);
    const within = [...fixtureRoots].some(root => {
      const relative = path.relative(root, absolute);
      return !relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative);
    });
    if (within) try {
      const stat = await lstat(absolute);
      if (!stat.isSymbolicLink() && (stat.isFile() || stat.isDirectory()) &&
          lexicalKey(await realpath(absolute)) === lexicalKey(absolute)) return 'local';
    } catch { /* An absent or changed leaf is not a verified fixture. */ }
    return originalAvailability(file, signal);
  });
});
afterEach(() => { vi.restoreAllMocks(); fixtureRoots.clear(); });

// Reuse the PR's tests/integration/arsenal-shelf-transfer.test.ts fixture.
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
async function fixture() {
  const profile = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-transfer-')));
  fixtureRoots.add(profile);
  const root = path.join(profile, '旧库'), destination = path.join(profile, '新库');
  await mkdir(root);
  await mkdir(destination);
  const shelf = createArsenalShelf(profile, async s => Buffer.from(s, 'base64'));
  async function keep(name: string, bytes: string, frameIndex = 0, archiveEntry?: string) {
    const sourcePath = path.join(root, name);
    const sourceDigest = createHash('sha256').update(bytes).digest('hex');
    if (!archiveEntry) await writeFile(sourcePath, bytes);
    const preview = { sourcePath, libraryItemName: '过客/问路', frameIndex, frameCount: 3, archiveEntry,
      sourceVersion: 'old', code: '11112222', sourceDigest, pngBase64: png, originalSize: { width: 8, height: 16 } };
    const r = await shelf.run(root, { type: 'keep', previewId: randomUUID(), jobId: randomUUID() }, 'agent', () => preview);
    if (r.kind !== 'shelf') throw Error();
    const id = r.items[0]!.id;
    await shelf.run(root, { type: 'edit', id, change: { decision: 'locked', actor: '问路人', note: '第' + frameIndex + '帧' } }, 'director');
    return id;
  }
  const list = async (directory = destination) => {
    const result = await shelf.run(directory, { type: 'list' }, 'agent');
    if (result.kind !== 'shelf') throw Error();
    return result;
  };
  return { root, destination, shelf, keep, list, profile,
    async close() { shelf.close(); fixtureRoots.delete(profile); await rm(profile, { recursive: true, force: true }); } };
}

type Shelf = ReturnType<typeof createArsenalShelf>;
async function identity(root: string, relativePath: string) {
  return { relativePath, sourceVersion: selectedSourceVersion(await lstat(path.join(root, relativePath), { bigint: true })) };
}
async function transferKnowledge(sender: Shelf, root: string, receiver: Shelf, dest: string, file: string) {
  const backup = { type: 'backup', file, includeKnowledge: true } as const;
  const source = await sender.transfer(root, backup);
  await sender.transfer(root, { ...backup, apply: true, expectedSourceVersion: source.sourceVersion });
  const restore = { type: 'restore', file, includeKnowledge: true } as const;
  const preview = await receiver.transfer(dest, restore);
  const applied = await receiver.transfer(dest, { ...restore, apply: true,
    expectedSourceVersion: preview.sourceVersion, expectedDestinationVersion: preview.destinationVersion });
  return { preview, applied };
}

it('S3 reflects conflicts within one mixed legacy group before applying the preview', async () => {
  const { profile, root, destination, shelf, keep, list, close } = await fixture();
  try {
    const first = await keep('演员.fla', 'asset', 0), second = await keep('演员.fla', 'asset', 1);
    // Reproduce the legacy state already covered by arsenal-shelf.test.ts.
    const legacy = new (process.getBuiltinModule('node:sqlite')!.DatabaseSync)(path.join(profile, 'arsenal-choices-v1.sqlite'));
    try {
      const update = legacy.prepare("UPDATE choices SET card=json_set(card,'$.actor',?) WHERE id=?");
      update.run('甲', first);
      update.run('乙', second);
    } finally { legacy.close(); }
    await writeFile(path.join(destination, '演员.fla'), 'asset');
    const action = { type: 'relocate', destination, includeKnowledge: true } as const;
    const preview = await shelf.transfer(root, action);
    expect((await list()).items).toHaveLength(0);
    const applied = await shelf.transfer(root, { ...action, apply: true,
      expectedSourceVersion: preview.sourceVersion, expectedDestinationVersion: preview.destinationVersion });
    expect((await list(root)).items).toHaveLength(2);
    expect({ conflicts: preview.conflicts, matched: preview.matched })
      .toEqual({ conflicts: applied.conflicts, matched: applied.matched });
  } finally { await close(); }
});

it('V5 keeps a detached companion detached or flags conflicting historical decisions before import', async () => {
  const a = await fixture(), b = await fixture();
  try {
    const name = '演员.fla', image = '演员.png', bytes = 'real actor bytes', illustration = 'real reference bytes';
    const sha = (value: string) => createHash('sha256').update(value).digest('hex');
    await a.keep(name, bytes);
    await writeFile(path.join(a.root, image), illustration);
    const source = await identity(a.root, name), companion = await identity(a.root, image);
    await a.shelf.run(a.root, { type: 'material-note', source, companion, jobId: randomUUID(),
      previewId: randomUUID(), companionDigest: sha(illustration), text: '旧备注' }, 'director', () => ({
      sourcePath: path.join(a.root, name), sourceVersion: source.sourceVersion, sourceDigest: sha(bytes),
      libraryItemName: '过客/问路', archiveEntry: undefined, frameIndex: 0, frameCount: 3, code: '11112222',
      originalSize: { width: 1, height: 1 }, pngBase64: png }));
    await utimes(path.join(a.root, image), new Date(0), new Date(0));
    const changed = await identity(a.root, image);
    expect(changed.sourceVersion).not.toBe(companion.sourceVersion);
    await a.shelf.run(a.root, { type: 'material-detach', source, companion: changed }, 'director');
    expect(await a.shelf.run(a.root, { type: 'material-links', anchor: source }, 'director'))
      .toMatchObject({ materials: [{ detached: true }] });
    await writeFile(path.join(b.destination, name), bytes);
    await writeFile(path.join(b.destination, image), illustration);
    const { preview, applied } = await transferKnowledge(a.shelf, a.root, b.shelf, b.destination, path.join(a.profile, 'pair.arsenal'));
    const result = await b.shelf.run(b.destination, { type: 'material-links', anchor: await identity(b.destination, name) }, 'director');
    if (preview.knowledge?.conflicts) expect(applied.knowledge?.conflicts).toBeGreaterThan(0);
    else expect(result).toMatchObject({ materials: [{ detached: true }] });
  } finally { await b.close(); await a.close(); }
});

it('V5 keeps one native trial when its exported copy returns to the originating library', async () => {
  const a = await fixture(), b = await fixture();
  try {
    const name = '演员.fla', bytes = 'real actor bytes';
    await a.keep(name, bytes);
    await writeFile(path.join(b.destination, name), bytes);
    const anchor = { ...await identity(a.root, name), libraryItemName: '过客/问路' };
    expect(await a.shelf.recordActorTrial(a.root, {
      sourcePath: path.join(a.root, name), sourceVersion: anchor.sourceVersion,
      sourceDigest: createHash('sha256').update(bytes).digest('hex'), libraryItemName: anchor.libraryItemName,
    }, { jobId: randomUUID(), previewId: randomUUID(), sequenceId: randomUUID(),
      range: { startFrameIndex: 0, endFrameIndex: 1 }, outcome: 'rendered', fps: 24 }, new AbortController().signal)).toBe(true);
    const original = await a.shelf.run(a.root, { type: 'actor-trials', anchor }, 'director');
    if (original.kind !== 'actor-trials') throw Error('missing original');
    const id = original.items[0]!.id;
    await transferKnowledge(a.shelf, a.root, b.shelf, b.destination, path.join(a.profile, 'to-b.arsenal'));
    await a.shelf.run(a.root, { type: 'actor-trial-feedback', anchor, id, note: '本机新意见' }, 'director');
    await transferKnowledge(b.shelf, b.destination, a.shelf, a.root, path.join(b.profile, 'back-to-a.arsenal'));
    const restored = await a.shelf.run(a.root, { type: 'actor-trials', anchor }, 'director');
    if (restored.kind !== 'actor-trials') throw Error('missing restored trials');
    expect(restored.items).toHaveLength(1);
    expect(restored.items[0]).toMatchObject({ id, version: 'current', feedback: [{ note: '本机新意见' }] });
  } finally { await b.close(); await a.close(); }
});

it('B05 restores all seven exact dossier categories and literal author notes without overwriting later corrections', async () => {
  const a = await fixture(), b = await fixture();
  try {
    const name = '素材.png', doc = '素材.md', bytes = 'original artwork', original = '许可：仅允许阅读';
    for (const root of [a.root, b.destination]) {
      await writeFile(path.join(root, name), bytes);
      await writeFile(path.join(root, doc), original);
    }
    const anchor = await identity(a.root, name);
    for (const category of ['scene','building','prop','mount','effect','audio','action'] as const) {
      const action = { type: 'material-dossier-record', anchor, category, entry: { field: 'usage', value: '原用途' },
        note: '原始观察', basis: 'observed' } as const;
      await a.shelf.run(a.root, action, 'director');
      const result = await a.shelf.run(a.root, { type: 'material-dossier', anchor, category }, 'director');
      if (result.kind !== 'material-dossier') throw Error('missing dossier');
      const initial = result.fields.find(row => row.field === 'usage')!.current!;
      await a.shelf.run(a.root, { ...action, priorId: initial.id, entry: { field: 'usage', value: '新用途' } }, 'director');
    }
    const document = await identity(a.root, doc);
    await a.shelf.run(a.root, { type: 'material-author-record', anchor, document, documentDigest: createHash('sha256').update(original).digest('hex'),
      field: 'rights', value: '仅允许阅读' }, 'director');
    const file = path.join(a.profile, 'knowledge.arsenal');
    const { preview, applied } = await transferKnowledge(a.shelf, a.root, b.shelf, b.destination, file);
    expect(preview.knowledge).toMatchObject({ dossiers: 14, authorNotes: 1, conflicts: 0 });
    expect(applied.knowledge).toMatchObject({ added: 15 });
    const dest = await identity(b.destination, name);
    for (const category of ['scene','building','prop','mount','effect','audio','action'] as const) {
      const result = await b.shelf.run(b.destination, { type: 'material-dossier', anchor: dest, category }, 'director');
      if (result.kind !== 'material-dossier') throw Error('missing dossier');
      const usage = result.fields.find(row => row.field === 'usage')!;
      expect(usage.current).toMatchObject({ entry: { value: '新用途' }, priorId: usage.history[0]!.id });
      if (category === 'prop') await b.shelf.run(b.destination, { type: 'material-dossier-record', anchor: dest, category,
        entry: { field: 'usage', value: '本地导演修正' }, basis: 'observed', note: '新观察', priorId: usage.current!.id }, 'director');
    }
    expect(await b.shelf.run(b.destination, { type: 'material-author', anchor: dest }, 'director'))
      .toMatchObject({ documents: expect.arrayContaining([expect.objectContaining({ claims: expect.arrayContaining([
        { field: 'rights', value: '仅允许阅读', manual: true },
      ]) })]) });
    // The CRC validates a line, not the authority of a manual claim.
    const corrupt = (await readFile(file, 'utf8')).split('\n').map(line => {
      if (!line) return line;
      const item = JSON.parse(line);
      if (item.knowledge?.kind !== 'authorNotes') return line;
      const raw = { knowledge: { ...item.knowledge, value: '可自由商用' } };
      return JSON.stringify({ ...raw, check: crc32(JSON.stringify(raw)) });
    }).join('\n');
    const bad = path.join(a.profile, 'bad.arsenal');
    await writeFile(bad, corrupt);
    const invalid = await b.shelf.transfer(b.destination, { type: 'restore', file: bad, includeKnowledge: true, apply: true });
    expect(invalid.knowledge).toMatchObject({ added: 0, conflicts: 3 });
    const retry = await b.shelf.transfer(b.destination, { type: 'restore', file, includeKnowledge: true, apply: true });
    expect(retry.knowledge).toMatchObject({ conflicts: 2, existing: 13, added: 0 });
    expect(await b.shelf.run(b.destination, { type: 'material-dossier', anchor: dest, category: 'prop' }, 'director'))
      .toMatchObject({ fields: expect.arrayContaining([expect.objectContaining({ current: expect.objectContaining({ entry: { field: 'usage', value: '本地导演修正' } }) })]) });
  } finally { await b.close(); await a.close(); }
});

it('B06 previews and transfers just portable knowledge through the native picker without exporting card histories or granting usage', async () => {
  const a = await fixture(), b = await fixture();
  try {
    const name = '素材.png', doc = '素材.md', bytes = 'original artwork', original = '许可：仅允许阅读';
    const cardId = await a.keep(name, bytes);
    await a.shelf.run(a.root, { type: 'edit', id: cardId, change: { actor: '新演员' }, actorReason: '不应传出的选集修正理由' }, 'director');
    await writeFile(path.join(a.root, doc), original);
    const anchor = await identity(a.root, name), document = await identity(a.root, doc);
    await a.shelf.run(a.root, { type: 'material-dossier-record', anchor, category: 'prop',
      entry: { field: 'usage', value: '原用途' }, basis: 'observed', note: '原观察' }, 'director');
    await a.shelf.run(a.root, { type: 'material-author-record', anchor, document,
      documentDigest: createHash('sha256').update(original).digest('hex'), field: 'rights', value: '仅允许阅读' }, 'director');
    const file = path.join(a.profile, 'knowledge-only.arsenal');
    const full = path.join(a.profile, 'full.arsenal');
    const { createShelfPicker } = await import('../../src/main/ipc/arsenal-shelf-picker');
    const picker = createShelfPicker({ transfer: a.shelf.transfer, chooseFile: async () => file });
    const libraryToken = randomUUID(), window = {} as Parameters<typeof picker.start>[0];
    const request = { kind: 'shelf-transfer', libraryToken, mode: 'backup', includeKnowledge: true } as const;
    const choose = async () => null;
    const regular = await picker.start(window, a.root, choose, request);
    if (regular.status !== 'shelf-transfer') throw Error('missing preview');
    expect(regular.report.total).toBe(1);
    const only = { ...request, plan: regular.plan, knowledgeOnly: true };
    await expect(picker.start(window, a.root, choose, { ...only, apply: true }))
      .resolves.toMatchObject({ status: 'error' });
    const preview = await picker.start(window, a.root, choose, only);
    if (preview.status !== 'shelf-transfer') throw Error('missing knowledge preview');
    expect(preview.report).toMatchObject({ total: 0, filters: 0, added: 0, samples: [], knowledge: {
      actorHistory: 0, dossiers: 1, authorNotes: 1 }, knowledgeSources: { total: 2,
      samples: expect.arrayContaining([expect.objectContaining({ relativePath: name, availability: 'not-checked', rights: 'separate-authorization' }), expect.objectContaining({ relativePath: doc })]) } });
    expect(preview.report.bytes).toBeLessThan(regular.report.bytes);
    const saved = await picker.start(window, a.root, choose, { ...only, apply: true });
    expect(saved).toMatchObject({ status: 'shelf-transfer', report: { bytes: preview.report.bytes, knowledge: { added: 2 } } });
    const packaged = await readFile(file, 'utf8');
    expect(Buffer.byteLength(packaged)).toBe(preview.report.bytes);
    expect(packaged).not.toContain('不应传出的选集修正理由');
    expect(packaged).not.toContain(a.root);
    expect(JSON.parse(packaged.split('\n')[0]!)).toMatchObject({ count: 0, filters: [], knowledgeCount: 2 });
    await a.shelf.transfer(a.root, { type: 'backup', file: full, includeKnowledge: true, apply: true });
    const restore = { type: 'restore', file: full, includeKnowledge: true, knowledgeOnly: true } as const;
    const missing = await b.shelf.transfer(b.destination, restore);
    expect(missing).toMatchObject({ total: 0, knowledge: { pending: 2, added: 0 } });
    await writeFile(path.join(b.destination, name), bytes);
    await writeFile(path.join(b.destination, doc), original);
    const ready = await b.shelf.transfer(b.destination, restore);
    expect(ready.knowledge).toMatchObject({ pending: 0, conflicts: 0 });
    const applied = await b.shelf.transfer(b.destination, { ...restore, apply: true,
      expectedSourceVersion: ready.sourceVersion, expectedDestinationVersion: ready.destinationVersion });
    expect(applied.knowledge).toMatchObject({ added: 2 });
    expect((await b.list()).items).toHaveLength(0);
    const dest = await identity(b.destination, name);
    expect(await b.shelf.run(b.destination, { type: 'material-author', anchor: dest }, 'director'))
      .toMatchObject({ documents: expect.arrayContaining([expect.objectContaining({ claims: expect.arrayContaining([{ field: 'rights', value: '仅允许阅读', manual: true }]) })]) });
    expect(await b.shelf.run(b.destination, { type: 'material-dossier', anchor: dest, category: 'prop' }, 'director'))
      .toMatchObject({ fields: expect.arrayContaining([expect.objectContaining({ current: expect.objectContaining({ entry: { field: 'usage', value: '原用途' } }) })]) });
    const retry = await b.shelf.transfer(b.destination, { type: 'restore', file, includeKnowledge: true, knowledgeOnly: true, apply: true });
    expect(retry.knowledge).toMatchObject({ added: 0, existing: 2 });
    await expect(a.shelf.transfer(a.root, { type: 'backup', file: full, includeKnowledge: true, knowledgeOnly: true, ids: [cardId] }))
      .rejects.toThrow('仅辅助知识');
  } finally { await b.close(); await a.close(); }
});

it('B05 selects a complete dossier correction chain from independent backups and preserves other local knowledge', async () => {
  const a = await fixture(), b = await fixture();
  try {
    const name = '素材.png', bytes = 'original artwork';
    for (const root of [a.root, b.destination]) await writeFile(path.join(root, name), bytes);
    const anchor = await identity(a.root, name), dest = await identity(b.destination, name);
    const record = { type: 'material-dossier-record', entry: { field: 'usage', value: '原用途' }, basis: 'observed', note: '原观察' } as const;
    await a.shelf.run(a.root, { ...record, anchor, category: 'prop' }, 'director');
    const first = await a.shelf.run(a.root, { type: 'material-dossier', anchor, category: 'prop' }, 'director');
    if (first.kind !== 'material-dossier') throw Error('missing dossier');
    await a.shelf.run(a.root, { ...record, anchor, category: 'prop', priorId: first.fields.find(row => row.field === 'usage')!.current!.id,
      entry: { field: 'usage', value: '第二用途' } }, 'director');
    await a.shelf.run(a.root, { ...record, anchor, category: 'scene' }, 'director');
    const file1 = path.join(a.profile, 'first.arsenal'), file2 = path.join(a.profile, 'second.arsenal');
    await a.shelf.transfer(a.root, { type: 'backup', file: file1, includeKnowledge: true, knowledgeOnly: true, apply: true });
    await a.shelf.run(a.root, { ...record, anchor, category: 'action' }, 'director');
    await a.shelf.transfer(a.root, { type: 'backup', file: file2, includeKnowledge: true, knowledgeOnly: true, apply: true });
    const restore = { type: 'restore', file: file1, includeKnowledge: true, knowledgeOnly: true } as const;
    const inventory = await b.shelf.transfer(b.destination, restore);
    expect(inventory.knowledgeDossiers?.total).toBe(2);
    const prop = inventory.knowledgeDossiers!.samples.find(row => row.category === 'prop')!;
    expect(prop.records).toBe(2);
    const selected = { ...restore, knowledgeDossierIds: [prop.id] };
    const preview = await b.shelf.transfer(b.destination, selected);
    expect(preview.knowledgeDossiers).toMatchObject({ total: 1, samples: [prop] });
    expect(preview.knowledge).toMatchObject({ dossiers: 2, added: 0 });
    await expect(b.shelf.transfer(b.destination, { ...selected, apply: true })).rejects.toThrow('定向知识恢复');
    const { createShelfPicker } = await import('../../src/main/ipc/arsenal-shelf-picker');
    const picker = createShelfPicker({ transfer: b.shelf.transfer, chooseFile: async () => file1 });
    const pickerRequest = { kind: 'shelf-transfer', libraryToken: randomUUID(), mode: 'restore',
      includeKnowledge: true, knowledgeOnly: true } as const;
    const window = {} as Parameters<typeof picker.start>[0], choose = async () => null;
    const initial = await picker.start(window, b.destination, choose, pickerRequest);
    if (initial.status !== 'shelf-transfer') throw Error('missing picker preview');
    const picked = { ...pickerRequest, plan: initial.plan, knowledgeDossierIds: [prop.id] };
    await expect(picker.start(window, b.destination, choose, { ...picked, apply: true })).resolves.toMatchObject({ status: 'error' });
    const exact = await picker.start(window, b.destination, choose, picked);
    expect(exact).toMatchObject({ status: 'shelf-transfer', report: { knowledgeDossiers: { total: 1, samples: [prop] } } });
    await expect(picker.start(window, b.destination, choose, { ...pickerRequest, plan: initial.plan, apply: true })).resolves.toMatchObject({ status: 'error' });
    await expect(picker.start(window, b.destination, choose, { ...picked, apply: true })).resolves.toMatchObject({ status: 'shelf-transfer', report: { knowledge: { added: 2 } } });
    const local = await b.shelf.run(b.destination, { type: 'material-dossier', anchor: dest, category: 'prop' }, 'director');
    if (local.kind !== 'material-dossier') throw Error('missing dossier');
    const usage = local.fields.find(row => row.field === 'usage')!;
    expect(usage.current?.entry.value).toBe('第二用途');
    expect(usage.current?.priorId).toBe(usage.history[0]?.id);
    expect(await b.shelf.run(b.destination, { type: 'material-dossier', anchor: dest, category: 'scene' }, 'director'))
      .toMatchObject({ fields: expect.arrayContaining([expect.objectContaining({ field: 'usage', history: [] })]) });
    await b.shelf.run(b.destination, { ...record, anchor: dest, category: 'prop', priorId: usage.current!.id,
      entry: { field: 'usage', value: '本地修正' } }, 'director');
    const second = await b.shelf.transfer(b.destination, { ...restore, file: file2 });
    const action = second.knowledgeDossiers!.samples.find(row => row.category === 'action')!;
    const next = { ...restore, file: file2, knowledgeDossierIds: [action.id] };
    const nextPreview = await b.shelf.transfer(b.destination, next);
    expect(await b.shelf.transfer(b.destination, { ...next, apply: true,
      expectedSourceVersion: nextPreview.sourceVersion, expectedDestinationVersion: nextPreview.destinationVersion }))
      .toMatchObject({ knowledge: { added: 1, dossiers: 1 } });
    expect(await b.shelf.run(b.destination, { type: 'material-dossier', anchor: dest, category: 'prop' }, 'director'))
      .toMatchObject({ fields: expect.arrayContaining([expect.objectContaining({ current: expect.objectContaining({ entry: { field: 'usage', value: '本地修正' } }) })]) });
    expect(await b.shelf.run(b.destination, { type: 'material-dossier', anchor: dest, category: 'scene' }, 'director'))
      .toMatchObject({ fields: expect.arrayContaining([expect.objectContaining({ field: 'usage', history: [] })]) });
    await expect(b.shelf.transfer(b.destination, { ...next, knowledgeDossierIds: ['0'.repeat(64)] }))
      .rejects.toThrow('所选知识已变化');
  } finally { await b.close(); await a.close(); }
});

it.each(['checksum', 'wrong-category', 'wrong-prior', 'legacy-wrong-category', 'legacy-wrong-prior', 'legacy-standalone', 'legacy-repeat', 'legacy-anonymous', 'legacy-clean'] as const)('P6 restores an intact correction chain beside %s damage, without importing an incomplete chain or replacing newer local feedback', async damage => {
  const a = await fixture(), b = await fixture();
  try {
    const name = '素材.png';
    for (const root of [a.root, b.destination]) await writeFile(path.join(root, name), 'original artwork');
    const anchor = await identity(a.root, name), dest = await identity(b.destination, name);
    const record = { type: 'material-dossier-record', entry: { field: 'usage', value: '原用途' }, basis: 'observed', note: '原观察' } as const;
    for (const category of ['prop', 'scene'] as const) {
      await a.shelf.run(a.root, { ...record, anchor, category }, 'director');
      const first = await a.shelf.run(a.root, { type: 'material-dossier', anchor, category }, 'director');
      if (first.kind !== 'material-dossier') throw Error('missing dossier');
      if (damage !== 'legacy-standalone' || category !== 'scene')
        await a.shelf.run(a.root, { ...record, anchor, category, priorId: first.fields.find(row => row.field === 'usage')!.current!.id,
          entry: { field: 'usage', value: '第二用途' } }, 'director');
    }
    const file = path.join(a.profile, 'damaged.arsenal');
    await a.shelf.transfer(a.root, { type: 'backup', file, includeKnowledge: true, knowledgeOnly: true, apply: true });
    const original = await readFile(file, 'utf8');
    const restore = { type: 'restore', file, includeKnowledge: true, knowledgeOnly: true } as const;
    const clean = await b.shelf.transfer(b.destination, restore);
    const sceneId = clean.knowledgeDossiers!.samples.find(row => row.category === 'scene')!.id;
    const propId = clean.knowledgeDossiers!.samples.find(row => row.category === 'prop')!.id;
    const actualPropRecordId = original.split('\n').filter(Boolean).map(line => JSON.parse(line))
      .find(row => row.knowledge?.category === 'prop' && !row.knowledge.record.priorId).knowledge.record.id;
    const damagedCount = damage === 'legacy-repeat' ? 1024 : damage === 'legacy-clean' ? 0 : 1;
    await writeFile(file, original.split('\n').flatMap(line => {
      if (!line) return line;
      const item = JSON.parse(line);
      if (item.format && damage.startsWith('legacy')) {
        delete item.dossierChains;
        if (damagedCount) item.knowledgeCount += damagedCount - 1;
        return JSON.stringify(item);
      }
      if (!damagedCount || item.knowledge?.category !== 'scene' || !(item.knowledge.record.priorId || damage === 'legacy-standalone')) return line;
      return Array.from({ length: damagedCount }, () => JSON.stringify({ ...item, check: item.check === 1 ? 2 : 1,
        ...(damage.endsWith('wrong-category') ? { knowledge: { ...item.knowledge, category: 'prop' } } : {}),
        ...(damage.endsWith('wrong-prior') ? { knowledge: { ...item.knowledge, record: { ...item.knowledge.record, priorId: actualPropRecordId } } } : {}),
        ...(damage === 'legacy-anonymous' ? { knowledge: { ...item.knowledge, source: { ...item.knowledge.source, relativePath: '匿名.png' },
          category: 'action', record: { ...item.knowledge.record, priorId: undefined } } } : {}) }));
    }).join('\n'));
    const inventory = await b.shelf.transfer(b.destination, restore);
    expect(inventory.knowledge?.damaged).toBe(damagedCount);
    if (damage === 'legacy-wrong-category' || damage === 'legacy-wrong-prior' || damage === 'legacy-anonymous' || damage === 'legacy-standalone') {
      // In a legacy backup neither the corrupted priorId nor its category
      // can establish the intended chain. Both conflicting chains stay pending.
      expect(inventory.knowledgeDossiers?.total).toBe(0);
      expect(inventory.knowledge?.pending).toBe(damage === 'legacy-standalone' ? 2 : 3);
      for (const id of [sceneId, propId])
        await expect(b.shelf.transfer(b.destination, { ...restore, knowledgeDossierIds: [id] })).rejects.toThrow('所选知识');
      expect((await b.shelf.transfer(b.destination, { ...restore, apply: true })).knowledge?.added).toBe(0);
      for (const category of ['prop', 'scene'] as const)
        expect(await b.shelf.run(b.destination, { type: 'material-dossier', anchor: dest, category }, 'director'))
          .toMatchObject({ fields: expect.arrayContaining([expect.objectContaining({ field: 'usage', history: [] })]) });
      return;
    }
    const prop = inventory.knowledgeDossiers!.samples.find(row => row.category === 'prop')!;
    expect(prop.records).toBe(2);
    const selected = { ...restore, knowledgeDossierIds: [prop.id] };
    const preview = await b.shelf.transfer(b.destination, selected);
    expect(preview.knowledgeDossiers).toMatchObject({ total: 1, samples: [prop] });
    expect(preview.knowledge?.damaged).toBe(damagedCount);
    const apply = async () => {
      const fresh = await b.shelf.transfer(b.destination, selected);
      return b.shelf.transfer(b.destination, { ...selected, apply: true, expectedSourceVersion: fresh.sourceVersion, expectedDestinationVersion: fresh.destinationVersion });
    };
    expect((await apply()).knowledge).toMatchObject({ added: 2, damaged: damagedCount });
    expect((await apply()).knowledge).toMatchObject({ added: 0, existing: 2 });
    if (damage === 'legacy-clean') return;
    const local = await b.shelf.run(b.destination, { type: 'material-dossier', anchor: dest, category: 'prop' }, 'director');
    if (local.kind !== 'material-dossier') throw Error('missing dossier');
    const usage = local.fields.find(row => row.field === 'usage')!;
    expect(usage.current?.entry.value).toBe('第二用途');
    expect(usage.current?.priorId).toBe(usage.history[0]?.id);
    await b.shelf.run(b.destination, { ...record, anchor: dest, category: 'prop', priorId: usage.current!.id,
      entry: { field: 'usage', value: '本地修正' } }, 'director');
    expect((await apply()).knowledge).toMatchObject({ added: 0, conflicts: 2 });
    expect(await b.shelf.run(b.destination, { type: 'material-dossier', anchor: dest, category: 'prop' }, 'director'))
      .toMatchObject({ fields: expect.arrayContaining([expect.objectContaining({ current: expect.objectContaining({ entry: { field: 'usage', value: '本地修正' } }) })]) });
    const partial = inventory.knowledgeDossiers!.samples.find(row => row.category === 'scene');
    expect(partial).toBeUndefined();
    await expect(b.shelf.transfer(b.destination, { ...restore, knowledgeDossierIds: [sceneId] })).rejects.toThrow('所选知识');
    expect((await b.shelf.transfer(b.destination, { ...restore, apply: true })).knowledge).toMatchObject({ added: 0, damaged: damagedCount });
    expect(await b.shelf.run(b.destination, { type: 'material-dossier', anchor: dest, category: 'scene' }, 'director'))
      .toMatchObject({ fields: expect.arrayContaining([expect.objectContaining({ field: 'usage', history: [] })]) });
  } finally { await b.close(); await a.close(); }
});

it('P7 previews each paged knowledge source with explicit separate rights and no private text in the inventory', async () => {
  const a = await fixture(), b = await fixture();
  try {
    for (let i = 0; i < 49; i++) {
      const name = '来源' + i + '.png';
      await writeFile(path.join(a.root, name), 'source ' + i);
      if (i !== 48) await writeFile(path.join(b.destination, name), 'source ' + i);
      await a.shelf.run(a.root, { type: 'material-dossier-record', anchor: await identity(a.root, name), category: 'prop',
        entry: { field: 'usage', value: '私人创作依据' }, basis: 'observed', note: '私人备注不可出现在预览清单' }, 'director');
    }
    const file = path.join(a.profile, 'private-backup.arsenal');
    const backup = { type: 'backup', file, includeKnowledge: true, knowledgeOnly: true } as const;
    const page1 = await a.shelf.transfer(a.root, backup);
    const page2 = await a.shelf.transfer(a.root, { ...backup, knowledgeSourceOffset: 48 });
    expect(page1.knowledgeSources).toMatchObject({ total: 49, samples: Array.from({ length: 48 }, (_, i) => ({
      relativePath: '来源' + i + '.png', availability: 'not-checked', rights: 'separate-authorization',
    })) });
    expect(page2.knowledgeSources).toMatchObject({ total: 49, samples: [{
      relativePath: '来源48.png', availability: 'not-checked', rights: 'separate-authorization',
    }] });
    expect(page2.sourceVersion).toBe(page1.sourceVersion);
    expect(JSON.stringify(page2)).not.toContain('私人备注');
    expect(JSON.stringify(page2)).not.toContain('私人创作依据');
    await a.shelf.transfer(a.root, { ...backup, apply: true, expectedSourceVersion: page1.sourceVersion });
    const restore = { type: 'restore', file, includeKnowledge: true, knowledgeOnly: true } as const;
    const present = await b.shelf.transfer(b.destination, restore);
    const missing = await b.shelf.transfer(b.destination, { ...restore, knowledgeSourceOffset: 48 });
    expect(present.knowledgeSources?.samples.every(row => row.availability === 'verified' && row.rights === 'separate-authorization')).toBe(true);
    expect(missing.knowledgeSources).toMatchObject({ total: 49, samples: [{
      relativePath: '来源48.png', availability: 'pending', rights: 'separate-authorization',
    }] });
    expect(missing.knowledge?.pending).toBe(1);
    expect(missing.sourceVersion).toBe(present.sourceVersion);
  } finally { await b.close(); await a.close(); }
});

it.each(['marker', 'settings', 'database-truncate', ...(process.platform === 'win32' ? [] : ['database-replace'])])(
  'does not restore a selected Director dossier through a migrated store after %s changes during the native source probe', async invalidation => {
  const a = await fixture(), b = await fixture();
  const probe = vi.mocked(windowsVolume.queryWindowsFileAvailability);
  const normalProbe = probe.getMockImplementation()!;
  let movedShelf: ReturnType<typeof createArsenalShelf> | undefined;
  try {
    const name = '道具.png', source = path.join(a.root, name), target = path.join(b.destination, name);
    await writeFile(source, 'same prop bytes'); await writeFile(target, 'same prop bytes');
    const anchor = await identity(a.root, name), destinationAnchor = await identity(b.destination, name);
    const record = { type: 'material-dossier-record', entry: { field: 'usage', value: '第一用途' }, basis: 'observed', note: '原观察' } as const;
    await a.shelf.run(a.root, { ...record, anchor, category: 'prop' }, 'director');
    const first = await a.shelf.run(a.root, { type: 'material-dossier', anchor, category: 'prop' }, 'director');
    if (first.kind !== 'material-dossier') throw Error('missing source dossier');
    await a.shelf.run(a.root, { ...record, anchor, category: 'prop', priorId: first.fields.find(row => row.field === 'usage')!.current!.id,
      entry: { field: 'usage', value: '第二用途' } }, 'director');
    const backup = path.join(a.profile, 'selected.arsenal');
    await a.shelf.transfer(a.root, { type: 'backup', file: backup, includeKnowledge: true, knowledgeOnly: true, apply: true });
    await b.shelf.setAgentAccess(b.destination, { level: 1 });
    b.shelf.close();
    const newStorage = path.join(b.profile, 'moved'); await mkdir(newStorage);
    const initial = await createArsenalStorage(b.profile);
    await initial.changeDurable('knowledge', b.root, newStorage);
    const moved = await createArsenalStorage(b.profile);
    movedShelf = createArsenalShelf(moved.knowledgeDirectory, async s => Buffer.from(s, 'base64'), undefined, undefined, moved.assertKnowledgeDirectory);
    await moved.bindKnowledgeDatabase(movedShelf.openDatabase);
    const restore = { type: 'restore', file: backup, includeKnowledge: true, knowledgeOnly: true } as const;
    const discovered = await movedShelf.transfer(b.destination, restore);
    const selected = { ...restore, knowledgeDossierIds: [discovered.knowledgeDossiers!.samples[0]!.id] };
    const preview = await movedShelf.transfer(b.destination, selected);
    const apply = { ...selected, apply: true, expectedSourceVersion: preview.sourceVersion, expectedDestinationVersion: preview.destinationVersion };
    const databasePath = path.join(moved.knowledgeDirectory, 'arsenal-choices-v1.sqlite');
    const victim = invalidation === 'marker' ? path.join(moved.knowledgeDirectory, '.panda-arsenal-data.json')
      : invalidation === 'settings' ? path.join(b.profile, 'arsenal-cache-settings-v1.json') : databasePath;
    const held = victim + '.held';
    const oldBytes = await readFile(victim);
    let triggered = false;
    probe.mockImplementation(async (file, signal) => {
      if (!triggered && path.resolve(file) === target) {
        triggered = true;
        if (invalidation === 'database-truncate') await writeFile(victim, '');
        else {
          await rename(victim, held);
          // Same real path and exact bytes, but different native SQLite
          // identity. POSIX permits renaming an already-open database.
          if (invalidation === 'database-replace') await writeFile(victim, oldBytes);
        }
      }
      return normalProbe(file, signal);
    });
    try {
      await expect(movedShelf.transfer(b.destination, apply, undefined, 'director')).rejects.toThrow('本机知识资料位置或文件已变化');
      expect(triggered).toBe(true);
      if (invalidation === 'database-truncate') expect((await lstat(victim)).size).toBe(0);
      else expect(await readFile(held)).toEqual(oldBytes);
    } finally {
      probe.mockImplementation(normalProbe);
      if (triggered) {
        if (invalidation === 'database-truncate') {
          // Reconstitute the original disposable fixture, then close the
          // native handle. No recovery mutates the user's actual library.
          await writeFile(victim, oldBytes);
        } else {
          if (invalidation === 'database-replace') await rm(victim);
          await rename(held, victim);
        }
      }
      movedShelf.close(); movedShelf = undefined;
    }
    const reopened = await createArsenalStorage(b.profile);
    movedShelf = createArsenalShelf(reopened.knowledgeDirectory, async s => Buffer.from(s, 'base64'), undefined, undefined, reopened.assertKnowledgeDirectory);
    await reopened.bindKnowledgeDatabase(movedShelf.openDatabase);
    const unchanged = await movedShelf.run(b.destination, { type: 'material-dossier', anchor: destinationAnchor, category: 'prop' }, 'director');
    expect(unchanged).toMatchObject({ fields: expect.arrayContaining([expect.objectContaining({ field: 'usage', history: [] })]) });
    const next = await movedShelf.transfer(b.destination, selected);
    expect((await movedShelf.transfer(b.destination, { ...selected, apply: true, expectedSourceVersion: next.sourceVersion,
      expectedDestinationVersion: next.destinationVersion })).knowledge).toMatchObject({ added: 2 });
  } finally { probe.mockImplementation(normalProbe); movedShelf?.close(); await b.close(); await a.close(); }
});
