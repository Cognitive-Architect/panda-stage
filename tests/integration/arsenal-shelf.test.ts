import { mkdtemp, mkdir, lstat, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { HashService } from '../../src/main/services/HashService';
import { resolveLibrarySource } from '../../src/main/ipc/desktop-automation-library';
import { selectedSourceVersion } from '../../src/main/services/selected-source-version';
import { keyFor } from '../../src/main/ipc/arsenal-shelf-records';
import { createArsenalShelf } from '../../src/main/ipc/arsenal-shelf';
import { DesktopLibraryCommandSchema } from '../../src/shared/desktop-automation-api';
import { FlaLibraryResultSchema } from '../../src/shared/fla-library-api';

it('leaves oversized or deadline-exhausted retained source evidence explicitly unknown without another scan', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-coverage-budget-')));
  const file = path.join(root, 'actor.fla'), bytes = Buffer.from('source');
  let shelf = createArsenalShelf(root, async png => Buffer.from(png, 'base64'));
  try {
    await writeFile(file, bytes);
    const sourceVersion = selectedSourceVersion(await lstat(file, { bigint: true }));
    const digest = createHash('sha256').update(bytes).digest('hex');
    const source = { root, relativePath: 'actor.fla', sourcePath: file, sourceVersion };
    const kept = await shelf.run(root, { type: 'keep', jobId: randomUUID(), previewId: randomUUID() }, 'director', () =>
      ({ sourcePath: file, sourceVersion, archiveEntry: undefined, sourceDigest: digest, libraryItemName: '演员', code: '12345678',
        frameCount: 300, frameIndex: 0, originalSize: { width: 1, height: 1 }, pngBase64: 'AAAA' }));
    if (kept.kind !== 'shelf') throw Error('Missing retained record');
    expect(shelf.sourceEvidence(source, 'director', performance.now() + 1000)).toMatchObject({ visualObserved: true });
    expect(shelf.sourceEvidence(source, 'director', performance.now() - 1)).toBeUndefined();
    shelf.close();
    // Simulate a long existing local observation history, not 257 new
    // expensive parser runs. The count query must remain bounded.
    const db = new (process.getBuiltinModule('node:sqlite')!.DatabaseSync)(path.join(root, 'arsenal-choices-v1.sqlite'));
    try {
      const insert = db.prepare('INSERT INTO choices(id,root,identity,card,image) VALUES(?,?,?,?,?)');
      // Populate the fixture in one transaction. Separate disk flushes per
      // row test the runner's storage, outside the evidence lookup budget.
      db.exec('BEGIN');
      for (let frameIndex = 1; frameIndex <= 256; frameIndex++) {
        const card = { ...kept.items[0]!, id: randomUUID(), frameIndex };
        insert.run(card.id, root, keyFor(card.candidate, frameIndex, digest), JSON.stringify(card), Buffer.from([1]));
      }
      db.exec('COMMIT');
    } finally { db.close(); }
    shelf = createArsenalShelf(root);
    expect(shelf.sourceEvidence(source, 'director', performance.now() + 1000)).toBeUndefined();
  } finally { shelf.close(); await rm(root, { recursive: true, force: true }); }
});

it('passes the inspected frame between agent and director, preserves separate feedback and keeps the library untouched', async () => {
  const profile = await mkdtemp(path.join(tmpdir(), 'panda-shelf-'));
  const root = path.join(profile, 'originals'), other = path.join(profile, 'other');
  await mkdir(root);
  await mkdir(other);
  const file = path.join(root, 'one.fla');
  await writeFile(file, 'first');
  // An inspection returns a canonical source even when Windows TEMP was a short path.
  const current = { sourcePath: await realpath(file), archiveEntry: undefined, sourceVersion: 'v1', code: '0000ABCD', libraryItemName: '侠客/背面',
    frameIndex: 23, frameCount: 60, originalSize: { width: 1600, height: 2110 }, pngBase64: 'AAAA' };
  const keep = { type: 'keep', jobId: randomUUID(), previewId: randomUUID() } as const;
  const selection = vi.fn((jobId: string, previewId: string) =>
    jobId === keep.jobId && previewId === keep.previewId ? current : undefined);
  const thumbnail = vi.fn(async (value: string) => Buffer.from(value, 'base64'));
  let db = createArsenalShelf(profile, thumbnail);
  const list = { type: 'list' } as const;
  try {
    expect(DesktopLibraryCommandSchema.safeParse({ name: 'library.shelf', root, action: keep }).success).toBe(true);
    expect(DesktopLibraryCommandSchema.safeParse({ name: 'library.shelf', root,
      action: { ...keep, pngBase64: 'AAAA' } }).success).toBe(false);
    await expect(db.run(other, keep, 'agent', selection)).rejects.toThrow();
    await expect(db.run(root, { ...keep, previewId: randomUUID() }, 'agent', selection)).rejects.toThrow();
    const saved = await db.run(root, keep, 'agent', selection);
    if (saved.kind !== 'shelf') throw Error('Missing selection');
    expect(saved.items).toMatchObject([{ source: 'agent', frameIndex: 23, frameCount: 60, decision: 'keep', originalSize: current.originalSize,
      candidate: { relativePath: 'one.fla', libraryItemName: current.libraryItemName, sourceVersion: 'v1' } }]);
    const id = saved.items[0]!.id;
    expect(JSON.stringify(saved)).not.toContain('pngBase64');
    await db.run(root, { type: 'edit', id, change: { decision: 'locked', note: '第二场', favorite: true } }, 'director');
    await db.run(root, keep, 'agent', selection);
    await expect(db.run(other, { type: 'edit', id, change: { decision: 'exclude' } }, 'director')).rejects.toThrow();
    expect(await db.run(other, list, 'director')).toMatchObject({ items: [] });
    await db.setAgentAccess(root, { level: 1, visualRemaining: 2 });
    expect(db.takeVisual(current.sourcePath)).toBe(true);
    expect(db.takeVisual(current.sourcePath)).toBe(true);
    expect(db.takeVisual(current.sourcePath)).toBe(false);
    await expect(db.run(root, { type: 'edit', id, change: { note: '改写' } }, 'agent')).rejects.toThrow('L2');
    await db.setAgentPreview(root, false);
    db.close();
    db = createArsenalShelf(profile, thumbnail);
    expect(await db.run(root, list, 'agent')).toMatchObject({ agentPreview: 'blocked', agentAccess: { level: 1, visualRemaining: 0 } });
    const policy = await db.run(root, { type: 'access' }, 'agent');
    expect(policy).toEqual({ kind: 'shelf', items: [], next: null, agentPreview: 'blocked',
      agentAccess: { level: 1, inherited: false, visualRemaining: 0 } });
    const projectId = randomUUID();
    await db.setAgentAccess(root, { level: 2 });
    expect(db.agentAccess(path.dirname(current.sourcePath)).visualRemaining).toBe(0);
    await db.run(root, { type: 'edit', id, change: { tags: ['背面'] } }, 'agent');
    await expect(db.run(root, { type: 'batch', edits: [{ id, change: { note: '批量' } }] }, 'agent')).rejects.toThrow('L5');
    await db.setAgentAccess(root, { level: 4, projectId });
    expect(db.canOperate(file, 4, projectId)).toBe(true);
    expect(db.canOperate(file, 4, randomUUID())).toBe(false);
    expect(db.canOperate(file, 5)).toBe(false);
    expect(db.canOperate(other, 4, randomUUID())).toBe(true);
    await db.setAgentAccess(root, { level: 5 });
    await expect(db.run(root, { type: 'cover', id }, 'agent')).rejects.toThrow('AGENT_PREVIEW_DISABLED');
    expect(await db.run(root, { type: 'cover', id }, 'director')).toMatchObject({ kind: 'thumbnail' });
    await db.setAgentPreview(root, true);
    expect(await db.run(root, { type: 'cover', id }, 'agent')).toMatchObject({ kind: 'thumbnail' });
    expect(await db.run(root, list, 'agent')).toMatchObject({ items: [{ id, decision: 'locked', note: '第二场',
      favorite: true, approved: false }] });
    expect(await db.run(root, { type: 'cover', id }, 'director')).toEqual({ kind: 'thumbnail', pngBase64: 'AAAA' });
    await db.run(root, { type: 'edit', id, change: { decision: 'exclude', approved: true, tags: ['背面'] } }, 'director');
    expect(await db.run(root, list, 'agent')).toMatchObject({ items: [{ decision: 'exclude', approved: true,
      favorite: true, tags: ['背面'] }] });
    await db.run(root, { type: 'edit', id, change: { decision: 'none' } }, 'director');
    expect(await db.run(root, keep, 'agent', selection)).toMatchObject({ items: [{ decision: 'none' }] });
    expect(await db.run(root, keep, 'director', selection)).toMatchObject({ items: [{ decision: 'keep', favorite: true }] });
    await db.run(root, { type: 'edit', id, change: { decision: 'exclude' } }, 'director');
    current.sourceVersion = 'v2';
    await db.run(root, keep, 'agent', selection);
    expect(await db.run(root, list, 'director')).toMatchObject({ items: [
      { decision: 'keep', favorite: false, approved: false }, { id, decision: 'exclude', favorite: true },
    ] });
    expect(await readdir(root)).toEqual(['one.fla']);
    await expect(db.run(root, { type: 'reconnect', id }, 'director')).rejects.toThrow(/重新精查/u);
  } finally {
    db.close();
    await rm(profile, { recursive: true, force: true });
  }
});

it('persists independent external analysis scopes and priorities without broadening an ancestor denial', async () => {
  const profile = await mkdtemp(path.join(tmpdir(), 'panda-source-policy-'));
  const a = path.join(profile, 'work'), b = path.join(profile, 'reference'), child = path.join(b, 'nested');
  await Promise.all([mkdir(a), mkdir(child, { recursive: true })]);
  const canonical = await realpath(profile), sourceA = path.join(canonical, 'work', 'a.png');
  const sourceB = path.join(canonical, 'reference', 'b.png'), sourceChild = path.join(canonical, 'reference', 'nested', 'c.png');
  let shelf = createArsenalShelf(profile);
  try {
    expect(shelf.mayExternalAnalyze(sourceA)).toBe(false);
    await shelf.setAgentAccess(a, { level: 4, projectId: randomUUID(), sourcePriority: -10 });
    const targetProject = randomUUID();
    await shelf.setAgentAccess(b, { level: 4, projectId: targetProject, visualRemaining: 7, sourcePriority: 20, externalAnalysis: true });
    expect(await shelf.orderRoots([a, b, child])).toEqual([b, child, a]);
    expect(shelf.mayExternalAnalyze(sourceB)).toBe(true);
    expect(shelf.mayExternalAnalyze(sourceChild)).toBe(true);
    await expect(shelf.setAgentAccess(child, { level: 5, externalAnalysis: false })).rejects.toThrow('上级');
    expect(await shelf.setSourcePreferences(child, { sourcePriority: 30, externalAnalysis: false })).toMatchObject({
      inherited: true, level: 4, projectId: targetProject, visualRemaining: 7, sourcePriority: 30, externalAnalysis: false,
    });
    expect(shelf.canOperate(sourceChild, 4, targetProject)).toBe(true);
    expect(shelf.canOperate(sourceChild, 4, randomUUID())).toBe(false);
    expect(shelf.canOperate(sourceChild, 5)).toBe(false);
    expect(await shelf.orderRoots([a, b, child])).toEqual([child, b, a]);
    expect(shelf.mayExternalAnalyze(sourceChild)).toBe(false);
    expect(shelf.mayExternalAnalyze(sourceB)).toBe(true);
    await shelf.setSourcePreferences(b, { externalAnalysis: false });
    await expect(shelf.setSourcePreferences(child, { externalAnalysis: true })).rejects.toThrow('上级');
    expect(shelf.agentAccess(await realpath(child))).toMatchObject({ level: 4, visualRemaining: 7 });
    shelf.close();
    shelf = createArsenalShelf(profile);
    expect(await shelf.run(b, { type: 'access' }, 'agent')).toMatchObject({
      agentAccess: { level: 4, projectId: targetProject, visualRemaining: 7, sourcePriority: 20, externalAnalysis: false },
    });
    expect(shelf.mayExternalAnalyze(sourceB)).toBe(false);
    expect(shelf.mayExternalAnalyze(sourceChild)).toBe(false);
    expect(shelf.mayPreview(sourceB)).toBe(true);
    expect(await shelf.orderRoots([a, b])).toEqual([b, a]);
    // The source directory and mappings remain independent of lookup requests.
    expect(await readdir(b)).toEqual(['nested']);
  } finally { shelf.close(); await rm(profile, { recursive: true, force: true }); }
});

it('reconnects only the same inspected contents after a change of timestamp or file name', async () => {
  const profile = await mkdtemp(path.join(tmpdir(), 'panda-relink-'));
  const root = await realpath(profile);
  const file = path.join(root, 'old.fla');
  await writeFile(file, 'sample');
  const db = createArsenalShelf(profile, async () => Buffer.from([1, 2, 3]));
  const version = async (relativePath: string) => {
    const row = await resolveLibrarySource({ root, relativePath }, false, new HashService(), new AbortController().signal);
    if (row.reason || !row.sourceVersion) throw Error('missing fixture');
    return row.sourceVersion;
  };
  const current = { sourcePath: file, archiveEntry: undefined, sourceVersion: 'prior-metadata',
    sourceDigest: createHash('sha256').update('sample').digest('hex'), code: '0123ABCD',
    libraryItemName: '演员/站立', frameIndex: 1, frameCount: 30, originalSize: { width: 124, height: 240 }, pngBase64: 'AAAA' };
  const keep = { type: 'keep', jobId: randomUUID(), previewId: randomUUID() } as const;
  try {
    const saved = await db.run(root, keep, 'agent', () => ({ ...current, sourceDigest: undefined }));
    if (saved.kind !== 'shelf') throw Error('Missing selection');
    const id = saved.items[0]!.id;
    const action = { type: 'reconnect', id } as const;
    expect(DesktopLibraryCommandSchema.safeParse({ name: 'library.shelf', root, action }).success).toBe(true);
    expect(JSON.stringify(saved)).not.toContain(current.sourceDigest);
    await db.run(root, { type: 'edit', id, change: { decision: 'locked', note: '不要替换', tags: ['老版'] } }, 'director');
    // The same frame was kept before the shelf recorded inspected digests.
    expect(await db.run(root, keep, 'director', () => current)).toMatchObject({ items: [{ id, decision: 'locked', note: '不要替换' }] });
    expect(await db.run(root, { type: 'list' }, 'agent')).toMatchObject({ items: [{ id }] });
    const old = await version('old.fla');
    expect(await db.run(root, action, 'agent')).toMatchObject({ items: [{ id, candidate: { sourceVersion: old },
      decision: 'locked', frameIndex: 1, note: '不要替换' }] });
    expect(await db.run(root, { type: 'actor-impact', ids: [id] }, 'director')).toMatchObject({
      impact: [{ id, cards: 1, confirmed: 1, sourceSha256: current.sourceDigest }],
    });
    await expect(db.run(root, { ...action, relativePath: '../another.fla' }, 'agent')).rejects.toThrow();
    const renamed = path.join(root, 'new.fla');
    await rename(file, renamed);
    const updated = await version('new.fla');
    await writeFile(path.join(root, 'different.fla'), 'other drawing');
    await expect(db.run(root, { ...action, relativePath: 'different.fla',
      sourceVersion: await version('different.fla') }, 'director')).rejects.toThrow(/内容/u);
    expect(await db.run(root, { type: 'list' }, 'director')).toMatchObject({
      items: [{ id, candidate: { relativePath: 'old.fla' }, note: '不要替换' }],
    });
    expect(await db.run(root, { ...action, relativePath: 'new.fla' }, 'agent')).toMatchObject({ items: [{
      id, candidate: { relativePath: 'new.fla', sourceVersion: updated }, tags: ['老版'],
    }] });
    current.sourcePath = renamed;
    current.sourceVersion = updated;
    expect(await db.run(root, keep, 'agent', () => current)).toMatchObject({ items: [{ id, decision: 'locked' }] });
    await writeFile(renamed, 'edited');
    await expect(db.run(root, action, 'agent')).rejects.toThrow(/内容/u);
    expect(await db.run(root, { type: 'list' }, 'director')).toMatchObject({ items: [{ id, decision: 'locked',
      candidate: { sourceVersion: updated } }] });
    expect(await db.run(root, { type: 'cover', id }, 'director')).toMatchObject({ pngBase64: 'AQID' });
  } finally { db.close(); await rm(profile, { recursive: true, force: true }); }
});

it('filters before pagination and keeps later edits intact when an earlier batch is undone', async () => {
  const profile = await mkdtemp(path.join(tmpdir(), 'panda-collections-'));
  const root = path.join(await realpath(profile), 'library'), other = path.join(await realpath(profile), 'other');
  await mkdir(root);
  await mkdir(other);
  const sourcePath = path.join(root, 'star.fla');
  await writeFile(sourcePath, 'test');
  const open = () => createArsenalShelf(profile, async () => Buffer.from([1, 2, 3]));
  let db = open();
  try {
    const ids: string[] = [];
    for (let frameIndex = 0; frameIndex < 50; frameIndex++) {
      const kept = await db.run(root, { type: 'keep', jobId: randomUUID(), previewId: randomUUID() }, 'agent',
        () => ({ sourcePath, sourceVersion: 'v1', code: '0000CAFE', libraryItemName: '侠客/打坐', frameIndex,
          frameCount: 60, originalSize: { width: 118, height: 154 }, pngBase64: 'AAAA', archiveEntry: undefined }));
      if (kept.kind !== 'shelf') throw Error('Missing card');
      ids.push(kept.items[0]!.id);
    }
    const selected = ids.slice(0, 2);
    const impact = { type: 'actor-impact' as const, ids: selected };
    await db.run(root, { type: 'edit', id: ids[49]!, change: { decision: 'locked', approved: true } }, 'director');
    await db.run(root, { type: 'edit', id: ids[47]!, change: { approved: true } }, 'agent');
    expect(DesktopLibraryCommandSchema.safeParse({ name: 'library.shelf', root, action: impact }).success).toBe(true);
    expect(await db.run(root, impact, 'agent')).toMatchObject({ impact: [{ id: selected[0], cards: 50, confirmed: 1 }] });
    expect(await db.run(other, impact, 'director')).toMatchObject({ impact: [], skipped: selected });
    const edits = selected.map(id => ({ id, change: { tags: ['灯下'], favorite: true }, expected: { tags: [], favorite: false } }));
    expect(DesktopLibraryCommandSchema.safeParse({ name: 'library.shelf', root, action: { type: 'batch', edits } }).success).toBe(true);
    expect(await db.run(root, { type: 'batch', edits }, 'agent')).toMatchObject({ items: [{ tags: ['灯下'] }, { tags: ['灯下'] }] });
    expect(await db.run(other, { type: 'batch', edits }, 'agent')).toMatchObject({ items: [], skipped: selected });
    const criteria = { group: 'active', query: '侠客 灯下' } as const;
    const list = { type: 'list', ...criteria } as const;
    expect(await db.run(root, list, 'director')).toMatchObject({ items: [{ frameIndex: 1 }, { frameIndex: 0 }], next: null });
    await db.run(root, { type: 'save-filter', ...criteria }, 'director');
    await db.run(root, { type: 'save-filter', ...criteria }, 'director');
    db.close(); db = open();
    const visible = await db.run(root, list, 'agent');
    if (visible.kind !== 'shelf') throw Error('Missing cards');
    expect(visible.filters).toMatchObject([criteria]);
    const filterId = visible.filters![0]!.id;
    await db.run(root, { type: 'edit', id: selected[0]!, change: { note: '后加的批注' } }, 'agent');
    await db.run(root, { type: 'edit', id: selected[1]!, change: { tags: ['灯下', '明天'] } }, 'agent');
    const undo = edits.map(({ id, change, expected }) => ({ id, change: expected, expected: change }));
    expect(await db.run(root, { type: 'batch', edits: undo }, 'director')).toMatchObject({
      items: [{ note: '后加的批注', tags: [], favorite: false }], skipped: [selected[1]],
    });
    expect(await db.run(root, list, 'agent')).toMatchObject({ items: [{ tags: ['灯下', '明天'] }] });
    await db.run(root, { type: 'remove-filter', id: filterId }, 'director');
    expect(await db.run(root, list, 'agent')).toMatchObject({ filters: [], items: [{ id: selected[1] }] });
    expect(await readdir(root)).toEqual(['star.fla']);
  } finally { db.close(); await rm(profile, { recursive: true, force: true }); }
});


it('keeps saved choices and covers usable during an offline restart without inventing a replacement root', async () => {
  const profile = await mkdtemp(path.join(tmpdir(), 'arsenal-offline-'));
  const mount = path.join(profile, 'library'), away = path.join(profile, 'away');
  await mkdir(mount);
  const root = await realpath(mount);
  const image = 'AQID', thumbnail = async (value: string) => Buffer.from(value, 'base64');
  let shelf = createArsenalShelf(profile, thumbnail);
  const keep = { type: 'keep', jobId: randomUUID(), previewId: randomUUID() } as const;
  try {
    const picked = await shelf.run(root, keep, 'director', () => ({ sourcePath: path.join(root, '雪.fla'),
      archiveEntry: undefined, sourceVersion: 'old', sourceDigest: 'b'.repeat(64), code: '1234ABCD', libraryItemName: '松林', originalSize: { width: 1, height: 1 },
      frameIndex: 0, frameCount: 1, pngBase64: image }));
    if (picked.kind !== 'shelf') throw Error('Expected a saved card');
    const id = picked.items[0]!.id;
    await shelf.run(root, { type: 'save-filter', group: 'active', query: '松林' }, 'director');
    shelf.close();
    await rename(mount, away);
    shelf = createArsenalShelf(profile, thumbnail);
    await expect(shelf.run(root, { type: 'list', query: '松林' }, 'agent')).resolves.toMatchObject({
      offline: true, items: [{ id }], filters: [{ query: '松林' }],
    });
    await expect(shelf.run(root, { type: 'cover', id }, 'director')).resolves.toMatchObject({ pngBase64: image });
    expect(await shelf.run(root, { type: 'actor-impact', ids: [id] }, 'director')).toMatchObject({
      impact: [{ id, sourceSha256: 'b'.repeat(64) }],
    });
    await shelf.run(root, { type: 'edit', id, change: { favorite: true, note: '离线留给下场' } }, 'director');
    await expect(shelf.run(root, { type: 'reconnect', id }, 'agent')).rejects.toThrow(/离线/u);
    await expect(shelf.run(root, keep, 'agent')).rejects.toThrow(/离线/u);
    await expect(shelf.run(path.join(profile, 'unknown'), { type: 'list' }, 'agent')).rejects.toThrow();
    expect(await readdir(profile)).not.toContain('library');
    await rename(away, mount);
    const result = await shelf.run(root, { type: 'list', group: 'favorites' }, 'agent');
    expect(result).toMatchObject({ items: [{ id, note: '离线留给下场' }] });
    expect(result).not.toHaveProperty('offline', true);
  } finally {
    shelf.close();
    await rm(profile, { recursive: true, force: true });
  }
});

it('keeps the original picker distinct from both voters, including reopen and undo after a later recommendation', async () => {
  const profile = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-shelf-vote-')));
  const root = path.join(profile, 'art');
  await mkdir(root);
  const sourcePath = path.join(root, 'one.fla');
  await writeFile(sourcePath, 'one');
  const open = () => createArsenalShelf(profile, async () => Buffer.from('test'));
  let db = open();
  try {
    const result = await db.run(root, { type: 'keep', jobId: randomUUID(), previewId: randomUUID() }, 'director',
      () => ({ sourcePath, sourceVersion: 'v1', code: '0000ABCD', libraryItemName: '侠客', frameIndex: 0,
        frameCount: 1, originalSize: { width: 80, height: 80 }, pngBase64: 'AAAA', archiveEntry: undefined }));
    if (result.kind !== 'shelf') throw Error('Missing card');
    const id = result.items[0]!.id;
    const edit = { type: 'edit', id, change: { approved: true } } as const;
    expect(DesktopLibraryCommandSchema.safeParse({ name: 'library.shelf', root,
      action: { ...edit, change: { approvedBy: 'director' } } }).success).toBe(false);
    await db.run(root, edit, 'agent');
    db.close();
    db = open();
    expect(await db.run(root, { type: 'list', group: 'approved' }, 'director')).toMatchObject({
      items: [{ id, source: 'director', approved: true, approvedBy: 'agent' }],
    });
    expect(await db.run(root, { type: 'list', group: 'director-approved' }, 'agent')).toMatchObject({ items: [] });
    const vote = (approved: boolean) => ({ type: 'batch' as const, edits: [
      { id, expected: { approved: !approved }, change: { approved } },
    ] });
    expect(await db.run(root, vote(true), 'director')).toMatchObject({ items: [{ approvedBy: 'both' }] });
    await db.run(root, { type: 'edit', id, change: { note: '武器要换' } }, 'director');
    expect(await db.run(root, vote(false), 'agent')).toMatchObject({ items: [{ approvedBy: 'director' }] });
    await db.run(root, edit, 'agent');
    expect(await db.run(root, vote(false), 'director')).toMatchObject({
      items: [{ approved: true, approvedBy: 'agent', note: '武器要换' }],
    });
    expect(await db.run(root, { type: 'list', group: 'recommended' }, 'director')).toMatchObject({ items: [{ id }] });
    expect(await db.run(root, vote(false), 'agent')).toMatchObject({ items: [{ approved: false }] });
    const prefer = { type: 'edit', id, expected: { preference: null }, change: { preference: 'prefer' } } as const;
    await db.run(root, prefer, 'director');
    await db.run(root, { type: 'edit', id, change: { decision: 'exclude' } }, 'agent');
    db.close(); db = open();
    expect(await db.run(root, { type: 'list', group: 'preferred' }, 'agent')).toMatchObject({
      items: [{ id, preference: 'prefer', decision: 'exclude', approved: false, favorite: false }],
    });
    await expect(db.run(root, { type: 'edit', id, change: { preference: null } }, 'agent')).rejects.toThrow('导演');
    await db.run(root, { type: 'edit', id, change: { preference: 'avoid' } }, 'director');
    expect(await db.run(root, { type: 'list', group: 'avoided' }, 'agent')).toMatchObject({ items: [{ id }] });
    await expect(db.run(root, prefer, 'director')).rejects.toThrow('变化');
    await db.run(root, { type: 'edit', id, change: { preference: null } }, 'director');
    expect(await db.run(root, { type: 'list', group: 'avoided' }, 'agent')).toMatchObject({ items: [] });
  } finally { db.close(); await rm(profile, { recursive: true, force: true }); }
});

it('keeps explicit same-word and near-word classification lookups separate and reversible after reopen', async () => {
  const profile = await mkdtemp(path.join(tmpdir(), 'panda-taxonomy-'));
  const root = await realpath(profile);
  const other = path.join(root, 'other');
  await mkdir(other);
  let shelf = createArsenalShelf(profile, async s => Buffer.from(s, 'base64'));
  const labels = ['机甲', '机器人', '星舰', '机动装甲'];
  const list = async (query: string, lookup: 'literal' | 'synonym' | 'related' = 'literal', directory = root) => {
    const action = { type: 'list', query, lookup } as const;
    expect(DesktopLibraryCommandSchema.safeParse({ name: 'library.shelf', root: directory, action }).success).toBe(true);
    const result = await shelf.run(directory, action, 'agent');
    if (result.kind !== 'shelf') throw Error('Missing shelf result');
    return { labels: result.items.map(c => c.tags[0]), expansions: result.expansions, taxonomy: result.taxonomy };
  };
  try {
    for (const [index, label] of labels.entries()) {
      const file = path.join(root, `sample-${index}.fla`);
      await writeFile(file, `original-${index}`);
      const selection = () => ({ sourcePath: file, sourceVersion: 'v1', archiveEntry: undefined, code: `0000000${index}`,
        libraryItemName: label, frameIndex: 0, frameCount: 1, originalSize: { width: 1, height: 1 }, pngBase64: 'AAAA' });
      const saved = await shelf.run(root, { type: 'keep', jobId: randomUUID(), previewId: randomUUID() }, 'director', selection);
      if (saved.kind !== 'shelf') throw Error('Missing kept card');
      await shelf.run(root, { type: 'edit', id: saved.items[0]!.id, change: { tags: [label] } }, 'director');
    }
    const add = async (category: string, term: string, relation: 'synonym' | 'related') => {
      const action = { type: 'taxonomy-add', mapping: { category, term, relation } } as const;
      expect(DesktopLibraryCommandSchema.safeParse({ name: 'library.shelf', root, action }).success).toBe(true);
      return shelf.run(root, action, 'agent');
    };
    await shelf.setAgentAccess(root, { level: 2 });
    await expect(add('机甲', '机器人', 'related')).rejects.toThrow('L5');
    await shelf.setAgentAccess(root, { level: 5 });
    await add('机甲', '机器人', 'related');
    await add('机甲', '机动装甲', 'synonym');
    await add('机器人', '星舰', 'related');
    await expect(add('机器人', '机甲', 'synonym')).rejects.toThrow('词义');
    shelf.close();
    shelf = createArsenalShelf(profile, async s => Buffer.from(s, 'base64'));
    expect(await list('机甲')).toMatchObject({ labels: ['机甲'] });
    expect(await list('机甲', 'synonym')).toMatchObject({ labels: ['机动装甲'], expansions: ['机动装甲'] });
    const near = await list('机甲', 'related');
    expect(near).toMatchObject({ labels: ['机器人'], expansions: ['机器人'] });
    expect(await list('机甲', 'related', other)).toMatchObject({ labels: [], expansions: [] });
    expect(await list('机动装甲', 'synonym')).toMatchObject({ labels: ['机甲'] });
    expect(await list('机动装甲', 'related')).toMatchObject({ labels: [], expansions: [] });
    const mapping = near.taxonomy!.find(row => row.category === '机甲' && row.relation === 'related')!;
    await shelf.run(root, { type: 'taxonomy-remove', id: mapping.id }, 'director');
    expect(await list('机甲', 'related')).toMatchObject({ labels: [], expansions: [] });
    expect(await list('机器人')).toMatchObject({ labels: ['机器人'] });
    expect(await list('星舰')).toMatchObject({ labels: ['星舰'] });
    expect(await list('机甲')).toMatchObject({ labels: ['机甲'] });
  } finally { shelf.close(); await rm(profile, { recursive: true, force: true }); }
});

it('groups only recorded equal-source bytes and exact target frames without merging independent saved originals', async () => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-exact-variants-')));
  const root = path.join(dir, 'source');
  const shelf = createArsenalShelf(dir, async () => Buffer.from([1, 2, 3]));
  try {
    await mkdir(path.join(root, 'private'), { recursive: true });
    const names = ['one.fla', 'copy.fla', 'same-name-other.fla', 'other-frame.fla', 'legacy.fla', 'private/hidden.fla'];
    const ids: string[] = [];
    const exactBytes = Buffer.from('fixture exact drawing');
    for (let index = 0; index < names.length; index++) {
      const relativePath = names[index]!;
      const bytes = index === 2 ? Buffer.from('fixture changed drawing') : exactBytes;
      const sourcePath = path.join(root, relativePath);
      await writeFile(sourcePath, bytes);
      const kept = await shelf.run(root, { type: 'keep', jobId: randomUUID(), previewId: randomUUID() }, 'director', () => ({
        sourcePath, sourceVersion: 'v' + index, code: 'ABCDEF0' + index, libraryItemName: '同名/演员', archiveEntry: undefined,
        sourceDigest: index === 4 ? undefined : createHash('sha256').update(bytes).digest('hex'), frameIndex: index === 3 ? 1 : 0,
        frameCount: 10, originalSize: { width: index === 1 ? 200 : 100, height: index === 1 ? 300 : 150 }, pngBase64: 'AAAA',
      }));
      if (kept.kind !== 'shelf') throw Error('Expected shelf');
      ids.push(kept.items[0]!.id);
    }
    const command = DesktopLibraryCommandSchema.parse({ name: 'library.shelf', root,
      action: { type: 'variant-groups', ids, purpose: 'cover' } });
    if (command.name !== 'library.shelf' || command.action.type !== 'variant-groups') throw Error('Expected grouping');
    const results = await shelf.run(root, command.action, 'director');
    expect(results).toMatchObject({ kind: 'shelf', variants: { purpose: 'cover', groups: [
      { basis: 'same-recorded-frame', members: [{ id: ids[0] }, { id: ids[1] }, { id: ids[5] }],
        reason: 'recorded-size', preferredIds: [ids[1]] },
      { basis: 'recorded-frame', members: [{ id: ids[2] }] },
      { basis: 'recorded-frame', members: [{ id: ids[3] }] },
      { basis: 'unverified', members: [{ id: ids[4] }], reason: 'source-identity-unverified' },
    ] } });
    const editing = await shelf.run(root, { ...command.action, purpose: 'edit' }, 'director');
    expect(editing).toMatchObject({ variants: { purpose: 'edit', groups: expect.arrayContaining([expect.objectContaining({ reason: 'editable-parts-unverified', preferredIds: [] })]) } });
    await shelf.setAgentPreview(path.join(root, 'private'), false);
    const denied = await shelf.run(root, command.action, 'agent');
    expect(denied).toMatchObject({ variants: { groups: expect.arrayContaining([expect.objectContaining({ basis: 'same-recorded-frame', members: [expect.objectContaining({ id: ids[0] }), expect.objectContaining({ id: ids[1] })] })]) }, skipped: [ids[5]] });
    expect(JSON.stringify(denied)).not.toContain('hidden.fla');
    const kept = await shelf.run(root, { type: 'list', group: 'all' }, 'director');
    expect(kept).toMatchObject({ items: expect.arrayContaining(ids.map(id => expect.objectContaining({ id }))) });
    expect(await readdir(root)).toEqual(expect.arrayContaining(names.filter(n => !n.includes('/'))));
  } finally { shelf.close(); await rm(dir, { recursive: true, force: true }); }
});

it('keeps visual hypotheses separate from exact duplicates and persists a director pair correction', async () => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-similar-variants-')));
  const root = path.join(dir, 'source'); await mkdir(path.join(root,'private'),{recursive:true});
  const file = (i: number) => path.join(root,i === 1 ? 'private' : '', 'version-' + i + '.fla');
  let shelf = createArsenalShelf(dir, async png => Buffer.from(png, 'base64'));
  const colors = [[0, 0, 0], [0, 0, 0], [8, 20, 90], [0, 0, 0]];
  const ids: string[] = [];
  function cover(index: number) {
    const data = new Uint8Array(32 * 32 * 4);
    for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) {
      const visible = index === 3 ? x > 20 && y < 10 : (x >= 4 && x < 26 && y >= 6 && y < 27);
      data.set([...(visible ? colors[index]! : [255,255,255]), 255], (y * 32 + x) * 4);
    }
    return Buffer.from(encodeRgbaPng({ width: 32, height: 32, data })).toString('base64');
  }
  try {
    for (let i = 0; i < 4; i++) {
      const sourcePath = file(i);
      const bytes = Buffer.from('different source ' + i); await writeFile(sourcePath, bytes);
      const result = await shelf.run(root, { type: 'keep', jobId: randomUUID(), previewId: randomUUID() }, 'director', () => ({
        sourcePath, sourceVersion: 'v' + i, sourceDigest: createHash('sha256').update(bytes).digest('hex'),
        libraryItemName: i === 2 ? '异名/另装' : '同名/演员', archiveEntry: undefined, code: 'ABCDEF0' + i, frameCount: 1, frameIndex: 0,
        originalSize: { width: i === 1 ? 400 : i === 0 ? 200 : 100, height: i === 1 ? 400 : i === 0 ? 200 : 100 },
        partEvidence: i === 1 ? 'editable-parts-observed' : 'whole-image-observed', pngBase64: cover(i),
      }));
      if (result.kind !== 'shelf') throw Error('Expected retained card');
      ids.push(result.items[0]!.id);
    }
    const first = ids[0]!, second = ids[1]!;
    const groups = (purpose: 'cover' | 'edit') => shelf.run(root, {type: 'variant-groups', ids, purpose}, 'director');
    expect(await groups('cover')).toMatchObject({ variants: { groups: ids.map(id => ({
      basis: 'recorded-frame', members: [{id}],
    })), similarGroups: [{ basis: 'retained-cover-hypothesis', members: [0,1,2].map(i => ({id: ids[i]})),
      reasons: expect.arrayContaining(['appearance','recolor-possible','parts-variant-possible']), reason: 'whole-image-observed-size', preferredIds: [first] }] } });
    const links = FlaLibraryResultSchema.parse(await groups('cover'));
    if (links.kind !== 'shelf') throw Error('Expected actor comparison');
    expect(links.variants?.actorLinks).toMatchObject({basis:'selected-historical-records',comparedPairs:6,rows:expect.arrayContaining([
      expect.objectContaining({status:'hypothesis', name:'same-authored-name', structure:'different-recorded-class',
        visual:'similar-retained-cover',members:[expect.objectContaining({id:first,sourceSha256:createHash('sha256').update('different source 0').digest('hex')}),
          expect.objectContaining({id:second})]}),
      expect.objectContaining({status:'hypothesis', name:'different-name', visual:'similar-retained-cover',
        members:[expect.objectContaining({id:first}),expect.objectContaining({id:ids[2]})]}),
      expect.objectContaining({status:'name-visual-conflict', name:'same-authored-name', visual:'different-retained-cover',
        members:[expect.objectContaining({id:first}),expect.objectContaining({id:ids[3]})]}),
    ])});
    expect(await groups('edit')).toMatchObject({ variants: { similarGroups: [{
      reason: 'editable-parts-observed', preferredIds: [second],
    }] } });
    await shelf.run(root, {type: 'variant-separate', ids: [first, second], separated: true}, 'director');
    shelf.close(); shelf = createArsenalShelf(dir, async png => Buffer.from(png, 'base64'));
    const split = await groups('cover');
    if (split.kind !== 'shelf' || !split.variants) throw Error('Expected comparison');
    expect(split.variants.separated).toContainEqual([first, second].sort());
    expect(split.variants.similarGroups!.every(group => ![first,second].every(id => group.members.some(member => member.id === id)))).toBe(true);
    await shelf.run(root, {type: 'variant-separate', ids: [first, second], separated: false}, 'director');
    expect(await groups('edit')).toMatchObject({ variants: { separated: [], similarGroups: [{preferredIds: [second]}] } });
    const editActor = (id: string, before: string | null, after: string, actorReason: string) =>
      shelf.run(root,{type:'edit',id,change:{actor:after},expected:{actor:before},actorReason},'director');
    await editActor(first,null,'甲','不公开的个人确认');
    await editActor(second,null,'乙','不公开的分组原因');
    await editActor(ids[2]!,null,'甲','不公开的异名演员关联');
    shelf.close(); shelf = createArsenalShelf(dir, async png => Buffer.from(png, 'base64'));
    const corrected = await groups('cover');
    if (corrected.kind !== 'shelf') throw Error('Expected corrected links');
    expect(corrected.variants?.actorLinks?.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({status:'recorded-conflict',members:[expect.objectContaining({id:first,actor:'甲'}),expect.objectContaining({id:second,actor:'乙'})]}),
      expect.objectContaining({status:'recorded-same-assignment',name:'different-name',members:[expect.objectContaining({id:first,actor:'甲'}),expect.objectContaining({id:ids[2],actor:'甲'})]}),
    ]));
    expect(JSON.stringify(corrected)).not.toContain('不公开');
    await shelf.setAgentPreview(path.join(root,'private'),false);
    const restricted = await shelf.run(root,{type:'variant-groups',ids,purpose:'cover'},'agent');
    expect(JSON.stringify(restricted)).not.toContain('version-1.fla');
    expect(JSON.stringify(restricted)).not.toContain('不公开');
    for (let i = 0; i < 4; i++) expect(await readFile(file(i), 'utf8')).toBe('different source ' + i);
    const replacementBytes = Buffer.from('replacement bytes');
    await writeFile(file(0),replacementBytes);
    const replacement = await shelf.run(root,{type:'keep',jobId:randomUUID(),previewId:randomUUID()},'director',() => ({
      sourcePath:file(0),sourceVersion:'v-replaced',sourceDigest:createHash('sha256').update(replacementBytes).digest('hex'),
      libraryItemName:'同名/演员',archiveEntry:undefined,code:'ABCDEF00',frameCount:1,frameIndex:0,
      originalSize:{width:200,height:200},partEvidence:'whole-image-observed',pngBase64:cover(0),
    }));
    if (replacement.kind !== 'shelf') throw Error('Expected replacement card');
    expect(replacement.items[0]!.actor).toBeUndefined();
    const changed = await shelf.run(root,{type:'variant-groups',ids:[replacement.items[0]!.id,ids[2]!],purpose:'cover'},'director');
    if (changed.kind !== 'shelf') throw Error('Expected changed comparison');
    expect(changed.variants?.actorLinks?.rows).toMatchObject([{status:'hypothesis',members:[
      {candidate:{sourceVersion:'v-replaced'},sourceSha256:createHash('sha256').update(replacementBytes).digest('hex')},{actor:'甲'}
    ]}]);
  } finally { shelf.close(); await rm(dir, {recursive: true, force: true}); }
});

it('retains manual actor corrections across reopen and keeps colliding source metadata independent', async () => {
  const profile = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-actor-history-')));
  const root = path.join(profile, 'library'); await mkdir(root);
  // Simulate the pre-history database schema before opening the real owner.
  const old = new (process.getBuiltinModule('node:sqlite')!.DatabaseSync)(path.join(profile, 'arsenal-choices-v1.sqlite'));
  old.exec('CREATE TABLE choices (id TEXT PRIMARY KEY, root TEXT NOT NULL, identity TEXT NOT NULL, card TEXT NOT NULL, image BLOB NOT NULL, UNIQUE(root,identity)) STRICT');
  old.close();
  const front = path.join(root, 'front.fla'), back = path.join(root, 'back.fla');
  const a = Buffer.from('old front drawing'), b = Buffer.from('back view drawing'), c = Buffer.from('new different actor');
  const sha = (value: Buffer) => createHash('sha256').update(value).digest('hex');
  let shelf = createArsenalShelf(profile, async () => Buffer.from([1, 2, 3]));
  try {
    const keep = async (file: string, bytes: Buffer, frameIndex: number, sourceVersion = 'metadata-collision') => {
      await writeFile(file, bytes);
      const kept = await shelf.run(root, { type: 'keep', jobId: randomUUID(), previewId: randomUUID() }, 'director', () => ({
        sourcePath: file, sourceVersion, sourceDigest: sha(bytes), code: 'ABCDEF01',
        libraryItemName: '同名/演员', archiveEntry: undefined, frameIndex, frameCount: 6, originalSize: { width: 1, height: 1 }, pngBase64: 'AAAA' }));
      if (kept.kind !== 'shelf') throw Error('Missing actor card');
      return kept.items[0]!;
    };
    const first = await keep(front, a, 0), second = await keep(back, b, 0);
    const edit = (id: string, before: string | null, after: string | null, actorReason: string) =>
      DesktopLibraryCommandSchema.parse({ name: 'library.shelf', root,
        action: { type: 'edit', id, expected: { actor: before }, change: { actor: after }, actorReason } });
    const correct = async (id: string, before: string | null, after: string | null, reason: string) => {
      const cmd = edit(id, before, after, reason); if (cmd.name !== 'library.shelf' || cmd.action.type !== 'edit') throw Error('Invalid shelf');
      return shelf.run(root, cmd.action, 'director');
    };
    await correct(first.id, null, '小陆', '正面手工确认');
    await correct(second.id, null, '小陆', '背面相似，暂归入');
    const repeat = await keep(front, a, 1);
    expect(repeat.actor).toBe('小陆');
    const replacement = await keep(front, c, 0);
    expect(replacement.actor).toBeUndefined();
    expect(shelf.actors(root).size).toBe(1); // ambiguous metadata front excluded from lookups
    await correct(second.id, '小陆', '另一演员', '导演核对后确认并非同一人');
    await correct(replacement.id, null, '新演员', '同名新原件单独归组');
    shelf.close(); shelf = createArsenalShelf(profile, async () => Buffer.from([1, 2, 3]));
    const itemList = await shelf.run(root, { type: 'list', group: 'all' }, 'director');
    expect(itemList).toMatchObject({ items: expect.arrayContaining([
      expect.objectContaining({ id: first.id, actor: '小陆' }), expect.objectContaining({ id: repeat.id, actor: '小陆' }),
      expect.objectContaining({ id: second.id, actor: '另一演员' }), expect.objectContaining({ id: replacement.id, actor: '新演员' }),
    ]) });
    expect(JSON.stringify(itemList)).not.toContain(sha(a));
    const impact = { type: 'actor-impact' as const, ids: [first.id, second.id, replacement.id], includeHistory: true };
    const history = await shelf.run(root, impact, 'director');
    expect(history).toMatchObject({ impact: [
      { id: first.id, cards: 2, sourceSha256: sha(a), identityConflict: true, actorHistory: [
        { before: null, after: '小陆', source: 'director', reason: '正面手工确认', sourceSha256: sha(a) }] },
      { id: second.id, cards: 1, actorHistory: [
        { before: null, after: '小陆', reason: '背面相似，暂归入' },
        { before: '小陆', after: '另一演员', reason: '导演核对后确认并非同一人', sourceSha256: sha(b) }] },
      { id: replacement.id, cards: 1, sourceSha256: sha(c), identityConflict: true, actorHistory: [
        { before: null, after: '新演员', sourceSha256: sha(c), candidate: { relativePath: 'front.fla', sourceVersion: 'metadata-collision' } }] },
    ] });
    expect(itemList).toMatchObject({ actors: expect.arrayContaining([
      { label: '小陆', count: 1 }, { label: '另一演员', count: 1 }, { label: '新演员', count: 1 },
    ]) });
    const refreshed = await keep(front, a, 0, 'metadata-refreshed');
    const addedFrame = await keep(front, a, 2, 'metadata-refreshed');
    expect(refreshed).toMatchObject({ id: first.id, actor: '小陆' });
    expect(addedFrame.actor).toBe('小陆');
    expect(await shelf.run(root, { type: 'actor-impact', ids: [refreshed.id, repeat.id, addedFrame.id], includeHistory: true }, 'director'))
      .toMatchObject({ impact: [{ cards: 3, sourceSha256: sha(a), actorHistory: [{ reason: '正面手工确认' }] }] });
    await writeFile(front, c);
    await shelf.setAgentAccess(root, { level: 1 });
    const denied = await shelf.run(root, impact, 'agent');
    expect(JSON.stringify(denied)).not.toContain(sha(a));
    expect(JSON.stringify(denied)).not.toContain('正面手工确认');
    expect(await readFile(front)).toEqual(c);
    expect(await readFile(back)).toEqual(b);
  } finally { shelf.close(); await rm(profile, { recursive: true, force: true }); }
});

it('undoes exact mixed-frame actor corrections without overwriting later notes or assignments', async () => {
  const profile = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-actor-undo-')));
  const root = path.join(profile, 'library'), file = path.join(root, 'same.fla');
  const digest = createHash('sha256').update('same actor').digest('hex');
  await mkdir(root); await writeFile(file, 'same actor');
  let shelf = createArsenalShelf(profile, async () => Buffer.from([1, 2, 3]));
  try {
    const ids: string[] = [];
    for (const frameIndex of [0, 1]) {
      const result = await shelf.run(root, { type: 'keep', jobId: randomUUID(), previewId: randomUUID() }, 'director', () => ({
        sourcePath: file, sourceVersion: 'v1', sourceDigest: digest, code: 'ABCD1234', libraryItemName: '同一个演员', archiveEntry: undefined,
        pngBase64: 'AQID', frameIndex, frameCount: 2, originalSize: { width: 1, height: 1 },
      }));
      if (result.kind !== 'shelf') throw Error('missing frame');
      ids.push(result.items[0]!.id);
    }
    shelf.close();
    // A legacy migration could retain contradictory labels for frames with
    // the same digest. Seed that pre-existing data, not the new edit path.
    const legacy = new (process.getBuiltinModule('node:sqlite')!.DatabaseSync)(path.join(profile, 'arsenal-choices-v1.sqlite'));
    const update = legacy.prepare("UPDATE choices SET card=json_set(card,'$.actor',?) WHERE id=?");
    update.run('甲', ids[0]!); update.run('乙', ids[1]!); legacy.close();
    shelf = createArsenalShelf(profile, async () => Buffer.from([1, 2, 3]));
    const edited = await shelf.run(root, { type: 'batch', edits: [{ id: ids[0]!, change: { actor: '丙' }, expected: { actor: '甲' } }] }, 'director');
    expect(edited).toMatchObject({ actorUndo: expect.any(String) });
    if (edited.kind !== 'shelf' || !edited.actorUndo) throw Error('missing undo receipt');
    const undo = { type: 'actor-undo', receipt: edited.actorUndo } as const;
    await expect(shelf.run(root, undo, 'agent')).rejects.toThrow();
    await shelf.run(root, { type: 'edit', id: ids[1]!, change: { note: '导演后来批注' } }, 'director');
    await shelf.run(root, undo, 'director');
    const list = { type: 'list', group: 'all' } as const;
    expect(await shelf.run(root, list, 'director')).toMatchObject({ items: [
      { id: ids[1], actor: '乙', note: '导演后来批注' }, { id: ids[0], actor: '甲' },
    ] });
    await expect(shelf.run(root, undo, 'director')).rejects.toThrow();
    const later = await shelf.run(root, { type: 'edit', id: ids[0]!, change: { actor: '丁' } }, 'director');
    if (later.kind !== 'shelf' || !later.actorUndo) throw Error('missing later receipt');
    await shelf.run(root, { type: 'edit', id: ids[1]!, change: { actor: '戊' } }, 'director');
    await expect(shelf.run(root, { type: 'actor-undo', receipt: later.actorUndo }, 'director')).rejects.toThrow(/变化/u);
    expect(await shelf.run(root, list, 'director')).toMatchObject({ items: [{ actor: '戊' }, { actor: '戊' }] });
    expect(await readFile(file, 'utf8')).toBe('same actor');
  } finally { shelf.close(); await rm(profile, { recursive: true, force: true }); }
});
