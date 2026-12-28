import { createHash, randomUUID } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { mkdir, mkdtemp, lstat, readdir, readFile, realpath, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { expect, it, vi } from 'vitest';
import { createArsenalShelf } from '../../src/main/ipc/arsenal-shelf';
import { libraryTargetCode } from '../../src/main/ipc/desktop-automation-library';
import { selectedSourceVersion } from '../../src/main/services/selected-source-version';
import { HashService } from '../../src/main/services/HashService';
import { expandedXflVersion, readFlaSourceBytes } from '../../src/main/services/fla-import-preflight-service';
import * as windowsVolume from '../../src/main/services/windows-volume';
import { DesktopLibraryCommandSchema } from '../../src/shared/desktop-automation-api';
import { FlaLibraryOperationSchema } from '../../src/shared/fla-library-api';

// Hold the real exclusive file open boundary, rather than replacing the
// transfer or writing a simulated package. Other filesystem calls are real.
const openGate = vi.hoisted(() => ({ afterOpen: undefined as ((file: unknown) => Promise<void>) | undefined }));
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, async open(...args: Parameters<typeof actual.open>) {
    const handle = await actual.open(...args);
    await openGate.afterOpen?.(args[0]);
    return handle;
  } };
});

// Windows' 8.3 path aliases can remain lexical in fs.realpathSync while
// fs/promises.realpath and fs.realpathSync.native resolve the same directory.
// Model that one path-spelling discrepancy; filesystem identities are real.
const shortPath = vi.hoisted(() => ({ alias: '' }));
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const wrapped = Object.assign((file: string) => shortPath.alias === file ? file : actual.realpathSync(file),
    { native: actual.realpathSync.native });
  return { ...actual, realpathSync: wrapped };
});

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
async function fixture() {
  const profile = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-transfer-')));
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
    async close() { shelf.close(); await rm(profile, { recursive: true, force: true }); } };
}

it('keeps a scene and an identically named symbol independent through a shelf move', async () => {
  const { root, destination, shelf, list, close } = await fixture();
  try {
    const relativePath = '灯光.fla', sourcePath = path.join(root, relativePath);
    const bytes = 'stage and symbol';
    await writeFile(sourcePath, bytes);
    await writeFile(path.join(destination, relativePath), bytes);
    const target = { sourcePath, sourceVersion: 'old', libraryItemName: '第 1 场', frameIndex: 0, frameCount: 3,
      code: 'ABCD1234', archiveEntry: undefined, sourceDigest: createHash('sha256').update(bytes).digest('hex'),
      pngBase64: png, originalSize: { width: 8, height: 16 } };
    const keep = { type: 'keep', previewId: randomUUID(), jobId: randomUUID() } as const;
    const symbol = await shelf.run(root, keep, 'agent', () => target);
    if (symbol.kind !== 'shelf') throw Error('Missing symbol');
    const id = symbol.items[0]!.id;
    await shelf.run(root, { type: 'edit', id, change: { actor: '小灯' } }, 'director');
    const scene = () => ({ ...target, sourceTimelineIndex: 0, code: '4321ABCD' });
    await shelf.run(root, keep, 'director', scene);
    await shelf.run(root, keep, 'director', scene);
    const cards = (await list(root)).items;
    expect(cards).toHaveLength(2);
    expect(cards[0]).toMatchObject({ candidate: { sourceTimelineIndex: 0, code: '4321ABCD' } });
    expect(cards[0]!.actor).toBeFalsy();
    await shelf.run(root, { type: 'edit', id, change: { actor: '新名' } }, 'director');
    expect((await list(root)).items[0]!.actor).toBeFalsy();
    expect(await shelf.transfer(root, { type: 'relocate', destination, apply: true })).toMatchObject({ added: 2, conflicts: 0 });
    const moved = (await list()).items;
    const saved = moved.find(c => c.candidate.sourceTimelineIndex === 0)!.candidate;
    expect(saved.code).toBe(libraryTargetCode(path.join(destination, relativePath), saved.sourceVersion, saved.libraryItemName, 0));
    expect(moved.find(c => c.actor === '新名')!.candidate.code).not.toBe(saved.code);
  } finally { await close(); }
});

it('previews an offline move, verifies only selected files once, and never clobbers the destination on retry', async () => {
  const { root, destination, shelf, keep, list, close } = await fixture();
  const hash = vi.spyOn(HashService.prototype, 'hashFile');
  try {
    const first = await keep('好.fla', 'version one');
    await keep('好.fla', 'version one', 1);
    await keep('换过.fla', 'version two');
    await keep('缺.fla', 'missing');
    await shelf.run(root, { type: 'save-filter', group: 'locked', query: '问路' }, 'director');
    await rename(root, root + '-offline');
    await writeFile(path.join(destination, '好.fla'), 'version one');
    await writeFile(path.join(destination, '换过.fla'), 'version one');
    await writeFile(path.join(destination, '无关.fla'), 'never read');
    const action = { type: 'relocate', destination } as const;
    expect(DesktopLibraryCommandSchema.safeParse({ name: 'library.shelf', root, action }).success).toBe(true);
    expect(FlaLibraryOperationSchema.safeParse({ kind: 'shelf', action }).success).toBe(false);
    const preview = await shelf.transfer(root, action);
    expect(preview).toMatchObject({ total: 4, matched: 2, added: 0, changed: 1, missing: 1, filters: 1 });
    expect(preview.issues.map(x => x.reason).sort()).toEqual(['changed', 'missing']);
    expect(hash).toHaveBeenCalledTimes(2);
    expect(await list()).toMatchObject({ items: [], filters: [] });
    expect(await shelf.transfer(root, { ...action, apply: true })).toMatchObject({ added: 2, changed: 1, missing: 1 });
    const restored = await list();
    expect(restored.filters).toMatchObject([{ group: 'locked', query: '问路' }]);
    expect(restored.items.map(c => c.frameIndex)).toEqual([1, 0]);
    const r = restored.items[1]!;
    expect(r).toMatchObject({ actor: '问路人', note: '第0帧', decision: 'locked', candidate: { relativePath: '好.fla' } });
    expect(r.id).not.toBe(first);
    expect(r.candidate.code).not.toBe('11112222');
    expect(await shelf.run(destination, { type: 'cover', id: r.id }, 'agent')).toMatchObject({ pngBase64: png });
    await shelf.run(destination, { type: 'edit', id: r.id, change: { note: '保留新版' } }, 'director');
    await writeFile(path.join(destination, '缺.fla'), 'missing');
    expect(await shelf.transfer(root, { ...action, apply: true })).toMatchObject({ added: 1, existing: 2, changed: 1 });
    expect((await list()).items.find(x => x.id === r.id)?.note).toBe('保留新版');
    expect((await list(root)).items.find(x => x.id === first)?.note).toBe('第0帧');
    expect((await readdir(destination)).length).toBe(4);
  } finally { hash.mockRestore(); await close(); }
});

it('locates an exact member after ZIP repacking and reports ambiguous names without selecting either one', async () => {
  const { root, destination, shelf, keep, list, close } = await fixture();
  try {
    await keep('pack.zip', 'first', 0, 'one.fla');
    await keep('pack.zip', 'second', 1, 'two.fla');
    const dest = path.join(destination, 'pack.zip');
    const zip = await new JSZip().file('one.fla', 'first').file('two.fla', 'second')
      .file('bad.fla', 'second').generateAsync({ type: 'nodebuffer' });
    await writeFile(dest, Buffer.from(zip.toString('latin1').replaceAll('bad.fla', 'two.fla'), 'latin1'));
    const report = await shelf.transfer(root, { type: 'relocate', destination, apply: true });
    expect(report).toMatchObject({ total: 2, added: 1, conflicts: 1 });
    const result = await list();
    expect(result.items).toMatchObject([{ candidate: { archiveEntry: 'one.fla', sourceVersion: expect.stringMatching(/^zip:/u) } }]);
    await expect(shelf.run(destination, { type: 'reconnect', id: result.items[0]!.id }, 'agent')).resolves.toMatchObject({ kind: 'shelf' });
  } finally { await close(); }
});

it('stops at interruption and can resume without duplicating an earlier frame', async () => {
  const { root, destination, shelf, keep, list, close } = await fixture();
  const control = new AbortController();
  const original = HashService.prototype.hashFile;
  const probe = vi.spyOn(HashService.prototype, 'hashFile').mockImplementation(async function (this: HashService, ...args) {
    const checked = await original.apply(this, args);
    if (args[0].endsWith('next.fla')) control.abort();
    return checked;
  });
  try {
    for (const file of ['first.fla', 'next.fla']) {
      await keep(file, file);
      await writeFile(path.join(destination, file), file);
    }
    const action = { type: 'relocate', destination, apply: true } as const;
    await expect(shelf.transfer(root, action, control.signal)).rejects.toThrow();
    expect((await list()).items.map(item => item.candidate.relativePath)).toEqual(['first.fla']);
    expect(await shelf.transfer(root, action)).toMatchObject({ existing: 1, added: 1 });
  } finally { probe.mockRestore(); await close(); }
});

it('previews a portable knowledge backup offline, then restores selected frames into an independent profile', async () => {
  const source = await fixture(), next = await fixture();
  try {
    const id = await source.keep('客.fla', 'secret-test-source-bytes', 1);
    await source.shelf.run(source.root, { type: 'edit', id, change: { approved: true } }, 'director');
    await source.keep('另.fla', 'other');
    await source.shelf.run(source.root, { type: 'save-filter', group: 'favorites', query: '雪山' }, 'agent');
    await rename(source.root, source.root + '-offline');
    const file = path.join(source.profile, '剧组.arsenal');
    const backup = { type: 'backup', file } as const;
    expect(DesktopLibraryCommandSchema.safeParse({ name: 'library.shelf', root: source.root, action: backup }).success).toBe(true);
    expect(FlaLibraryOperationSchema.safeParse({ kind: 'shelf', action: backup }).success).toBe(false);
    const preview = await source.shelf.transfer(source.root, backup);
    expect(preview).toMatchObject({ total: 2, filters: 1, added: 0, bytes: expect.any(Number) });
    expect(await readdir(source.profile)).not.toContain('剧组.arsenal');
    const done = await source.shelf.transfer(source.root, { ...backup, apply: true });
    expect(done).toMatchObject({ total: 2, filters: 1, added: 2 });
    const body = await readFile(file, 'utf8');
    expect(Buffer.byteLength(body)).toBe(preview.bytes);
    expect(body).not.toContain(source.profile);
    expect(body).not.toContain('secret-test-source-bytes');
    await expect(source.shelf.transfer(source.root, { ...backup, apply: true })).rejects.toThrow(/已存在/u);
    expect(await readFile(file, 'utf8')).toBe(body);
    const restore = { type: 'restore', file } as const;
    const root = next.destination;
    expect((await next.shelf.transfer(root, restore)).samples).toMatchObject([{ id, relativePath: '客.fla' }, { relativePath: '另.fla' }]);
    expect((await next.list()).items).toHaveLength(0);
    const subset = { ...restore, ids: [id], apply: true };
    expect(await next.shelf.transfer(root, subset)).toMatchObject({ total: 1, added: 1, missing: 1, detached: 1, filters: 0 });
    const candidate = (await next.list()).items[0]!;
    expect(candidate).toMatchObject({ approvedBy: 'director', actor: '问路人', frameIndex: 1, decision: 'locked', note: '第1帧',
      candidate: { sourceVersion: expect.stringMatching(/^shelf:/u) } });
    expect(candidate.candidate.sourceVersion).toHaveLength('shelf:11112222'.length);
    const item = { id: candidate.id };
    expect(await next.shelf.run(root, { type: 'cover', ...item }, 'agent')).toMatchObject({ pngBase64: png });
    await writeFile(path.join(root, '客.fla'), 'wrong');
    await expect(next.shelf.run(root, { type: 'reconnect', ...item }, 'agent')).rejects.toThrow(/内容/u);
    await writeFile(path.join(root, '客.fla'), 'secret-test-source-bytes');
    await expect(next.shelf.run(root, { type: 'reconnect', ...item }, 'agent')).resolves.toMatchObject({
      items: [{ ...item, candidate: { sourceVersion: expect.not.stringMatching(/^shelf:/u) } }] });
    await writeFile(path.join(root, '另.fla'), 'other');
    expect(await next.shelf.transfer(root, { ...restore, apply: true })).toMatchObject({ existing: 1, added: 1, filters: 1 });
    expect((await next.list()).filters).toMatchObject([{ group: 'favorites', query: '雪山' }]);
  } finally { await next.close(); await source.close(); }
});

it('requires both preview tokens for Agent confirmation and refuses a same-path substitute', async () => {
  const { root, destination, profile, shelf, keep, list, close } = await fixture();
  const alternate = path.join(profile, 'replacement'), moved = destination + '-original';
  try {
    await mkdir(alternate);
    await keep('A.fla', 'same A');
    for (const directory of [destination, alternate]) await writeFile(path.join(directory, 'A.fla'), 'same A');
    const action = { type: 'relocate', destination } as const;
    const selected = await shelf.transfer(root, action, undefined, 'agent');
    const backup = path.join(profile, 'original.arsenal');
    await shelf.transfer(root, { type: 'backup', file: backup, apply: true }, undefined, 'agent');
    const restore = { type: 'restore', file: backup } as const;
    const received = await shelf.transfer(destination, restore, undefined, 'agent');
    await rename(destination, moved);
    await symlink(alternate, destination, 'junction');
    for (const versions of [
      { expectedSourceVersion: selected.sourceVersion },
      { expectedDestinationVersion: selected.destinationVersion },
      { expectedSourceVersion: selected.sourceVersion, expectedDestinationVersion: selected.destinationVersion },
    ]) await expect(shelf.transfer(root, { ...action, apply: true, ...versions }, undefined, 'agent')).rejects.toThrow(/重新预览/u);
    for (const versions of [
      { expectedSourceVersion: received.sourceVersion },
      { expectedDestinationVersion: received.destinationVersion },
      { expectedSourceVersion: received.sourceVersion, expectedDestinationVersion: received.destinationVersion },
    ]) await expect(shelf.transfer(destination, { ...restore, apply: true, ...versions }, undefined, 'agent')).rejects.toThrow(/重新预览/u);
    expect((await list(alternate)).items).toHaveLength(0);
    await rm(destination, { force: true });
    await rename(moved, destination);
    expect(await shelf.transfer(root, { ...action, apply: true, expectedSourceVersion: selected.sourceVersion,
      expectedDestinationVersion: selected.destinationVersion }, undefined, 'agent')).toMatchObject({ added: 1 });
    expect(await shelf.transfer(destination, { ...restore, apply: true, expectedSourceVersion: received.sourceVersion,
      expectedDestinationVersion: received.destinationVersion }, undefined, 'agent')).toMatchObject({ existing: 1, added: 0 });
  } finally { await close(); }
});

it('rejects unpreviewed relocation source changes before writing and preserves destination corrections', async () => {
  const { root, destination, shelf, keep, list, close } = await fixture();
  try {
    const first = await keep('one.fla', 'one');
    await writeFile(path.join(destination, 'one.fla'), 'one');
    const relocation = { type: 'relocate' as const, destination };
    const all = await shelf.transfer(root, relocation);
    expect(all).toMatchObject({ total: 1, sourceVersion: expect.stringMatching(/^sha256:/u) });
    await keep('two.fla', 'two');
    await writeFile(path.join(destination, 'two.fla'), 'two');
    await expect(shelf.transfer(root, { ...relocation, apply: true, expectedSourceVersion: all.sourceVersion, expectedDestinationVersion: all.destinationVersion }))
      .rejects.toThrow(/重新预览/u);
    expect((await list()).items).toHaveLength(0);
    const selected = { ...relocation, ids: [first] };
    const initial = await shelf.transfer(root, selected);
    await shelf.run(root, { type: 'edit', id: first, change: { note: 'new source decision' } }, 'director');
    await expect(shelf.transfer(root, { ...selected, apply: true, expectedSourceVersion: initial.sourceVersion, expectedDestinationVersion: initial.destinationVersion }))
      .rejects.toThrow(/重新预览/u);
    expect((await list()).items).toHaveLength(0);
    const repinned = await shelf.transfer(root, selected);
    const apply = { ...selected, apply: true, expectedSourceVersion: repinned.sourceVersion, expectedDestinationVersion: repinned.destinationVersion };
    expect(await shelf.transfer(root, apply)).toMatchObject({ total: 1, added: 1, sourceVersion: repinned.sourceVersion });
    const [destinationCard] = (await list()).items;
    await shelf.run(destination, { type: 'edit', id: destinationCard!.id, change: { note: 'director after copy' } }, 'director');
    expect(await shelf.transfer(root, apply)).toMatchObject({ total: 1, existing: 1, added: 0 });
    expect((await list()).items).toMatchObject([{ id: destinationCard!.id, note: 'director after copy' }]);
    expect(await readdir(destination)).toEqual(['one.fla', 'two.fla']);
  } finally { await close(); }
});

it('pins exact selected package size and source bytes, preserving edited destination and refusing a changed preview', async () => {
  const source = await fixture(), next = await fixture();
  try {
    const id = await source.keep('selected.fla', 'private-original-bytes');
    await source.keep('omitted.fla', 'unselected-original');
    const file = path.join(source.profile, 'partial.arsenal');
    const selected = { type: 'backup' as const, file, ids: [id] };
    const preview = await source.shelf.transfer(source.root, selected);
    expect(preview).toMatchObject({ total: 1, matched: 1, filters: 0, sourceVersion: expect.stringMatching(/^sha256:/u) });
    await source.shelf.run(source.root, { type: 'edit', id, change: { note: 'changed after preview' } }, 'director');
    await expect(source.shelf.transfer(source.root, { ...selected, apply: true, expectedSourceVersion: preview.sourceVersion }))
      .rejects.toThrow(/重新预览/u);
    expect(await readdir(source.profile)).not.toContain('partial.arsenal');
    const updated = await source.shelf.transfer(source.root, selected);
    const done = await source.shelf.transfer(source.root, { ...selected, apply: true, expectedSourceVersion: updated.sourceVersion });
    const bytes = await readFile(file);
    expect(done).toMatchObject({ total: 1, added: 1, bytes: updated.bytes, sourceVersion: updated.sourceVersion });
    expect(bytes.byteLength).toBe(updated.bytes);
    expect(bytes.toString()).not.toContain('omitted.fla');
    expect(bytes.toString()).not.toContain('private-original-bytes');
    const restore = { type: 'restore' as const, file, ids: [id] };
    const received = await next.shelf.transfer(next.destination, restore);
    expect(received).toMatchObject({ total: 1, detached: 1, sourceVersion: expect.stringMatching(/:sha256:/u) });
    // Even identical physical metadata without the correct digest is not the
    // preview. A substituted backup is separately rejected.
    await expect(next.shelf.transfer(next.destination, { ...restore, apply: true,
      expectedSourceVersion: received.sourceVersion!.replace(/[0-9a-f]{64}$/u, '0'.repeat(64)), expectedDestinationVersion: received.destinationVersion }))
      .rejects.toThrow(/重新预览/u);
    expect((await next.list()).items).toHaveLength(0);
    await writeFile(file, Buffer.concat([bytes, Buffer.from('\n')]));
    await expect(next.shelf.transfer(next.destination, { ...restore, apply: true, expectedSourceVersion: received.sourceVersion, expectedDestinationVersion: received.destinationVersion }))
      .rejects.toThrow(/重新预览/u);
    expect((await next.list()).items).toHaveLength(0);
    await writeFile(file, bytes);
    const repinned = await next.shelf.transfer(next.destination, restore);
    const apply = { ...restore, apply: true, expectedSourceVersion: repinned.sourceVersion, expectedDestinationVersion: repinned.destinationVersion };
    expect(await next.shelf.transfer(next.destination, apply)).toMatchObject({ total: 1, added: 1, bytes: repinned.bytes });
    const card = (await next.list()).items[0]!;
    await next.shelf.run(next.destination, { type: 'edit', id: card.id, change: { note: 'today' } }, 'director');
    expect(await next.shelf.transfer(next.destination, apply)).toMatchObject({ total: 1, existing: 1, added: 0 });
    expect((await next.list()).items).toMatchObject([{ id: card.id, note: 'today' }]);
    expect(await readdir(next.destination)).toEqual([]);
  } finally { await next.close(); await source.close(); }
});

it('isolates damaged or interrupted rows and never follows a path from a changed backup', async () => {
  const { shelf, keep, list, root, profile, destination, close } = await fixture();
  try {
    const file = path.join(profile, '版本.arsenal');
    for (const name of ['a.fla', 'b.fla', 'c.fla']) await keep(name, name);
    await shelf.transfer(root, { type: 'backup', file, apply: true });
    const [header, a, b] = (await readFile(file, 'utf8')).trimEnd().split('\n');
    await writeFile(file, [header, a!.replace('a.fla', '../a.fla'), b].join('\n') + '\n');
    await writeFile(path.join(destination, 'b.fla'), 'b.fla');
    const restore = { type: 'restore', file, apply: true } as const;
    expect(await shelf.transfer(destination, restore)).toMatchObject({ total: 3, damaged: 2, added: 1, matched: 1 });
    expect((await list()).items).toMatchObject([{ candidate: { relativePath: 'b.fla' } }]);
    expect(await readdir(destination)).toEqual(['b.fla']);
    await writeFile(file, 'invalid\n' + 'z'.repeat(100000));
    await expect(shelf.transfer(destination, restore)).rejects.toThrow(/文件头/u);
    expect((await list()).items).toHaveLength(1);
  } finally { await close(); }
});

it('stops an agent backup when cover permission is withdrawn during exclusive file preparation', async () => {
  const { root, profile, shelf, keep, list, close } = await fixture();
  const backup = path.join(profile, 'revoked.arsenal');
  openGate.afterOpen = async file => { if (file === backup) await shelf.setAgentPreview(root, false); };
  try {
    await keep('A.fla', 'A bytes');
    await expect(shelf.transfer(root, { type: 'backup', file: backup, apply: true }, undefined, 'agent'))
      .rejects.toThrow('权限已变化');
    expect(await readFile(backup)).toHaveLength(0);
    expect((await list(root)).items).toHaveLength(1);
  } finally { openGate.afterOpen = undefined; await close(); }
});

it('rechecks agent target authorization after a deferred selected hash for relocation and restore', async () => {
  const { root, destination, profile, shelf, keep, list, close } = await fixture();
  const actualHash = HashService.prototype.hashFile;
  const target = path.join(destination, 'A.fla');
  const hash = vi.spyOn(HashService.prototype, 'hashFile').mockImplementation(async function (this: HashService, file, ...args) {
    const result = await actualHash.call(this, file, ...args);
    if (file === target) await shelf.setAgentAccess(destination, { level: 1 });
    return result;
  });
  try {
    await keep('A.fla', 'A bytes');
    await writeFile(target, 'A bytes');
    await expect(shelf.transfer(root, { type: 'relocate', destination, apply: true }, undefined, 'agent'))
      .rejects.toThrow('权限已变化');
    await shelf.setAgentAccess(destination, { level: 5 });
    expect((await list()).items).toHaveLength(0);
    const backup = path.join(profile, 'ordinary.arsenal');
    await shelf.transfer(root, { type: 'backup', file: backup, apply: true });
    await expect(shelf.transfer(destination, { type: 'restore', file: backup, apply: true }, undefined, 'agent'))
      .rejects.toThrow('权限已变化');
    await shelf.setAgentAccess(destination, { level: 5 });
    expect((await list()).items).toHaveLength(0);
    expect((await list(root)).items).toHaveLength(1);
  } finally { hash.mockRestore(); await close(); }
});

it('does not reuse an A digest after an intervening B hash replaces A during relocation', async () => {
  const { root, destination, shelf, keep, list, close } = await fixture();
  const actualHash = HashService.prototype.hashFile;
  const a = path.join(destination, 'A.fla'), b = path.join(destination, 'B.fla');
  const hash = vi.spyOn(HashService.prototype, 'hashFile').mockImplementation(async function (this: HashService, file, ...args) {
    const result = await actualHash.call(this, file, ...args);
    if (file === b) await writeFile(a, 'A replaced');
    return result;
  });
  try {
    await keep('A.fla', 'A original', 0);
    await keep('B.fla', 'B original', 0);
    await keep('A.fla', 'A original', 1);
    await writeFile(a, 'A original'); await writeFile(b, 'B original');
    const report = await shelf.transfer(root, { type: 'relocate', destination, apply: true });
    expect(report).toMatchObject({ total: 3, added: 2, matched: 2, changed: 1 });
    expect((await list()).items.map(item => [item.candidate.relativePath, item.frameIndex]).sort())
      .toEqual([['A.fla', 0], ['B.fla', 0]]);
    expect(await readFile(a, 'utf8')).toBe('A replaced');
    expect(hash.mock.calls.filter(([file]) => file === a)).toHaveLength(2);
    expect((await list(root)).items).toHaveLength(3);
  } finally { hash.mockRestore(); await close(); }
});

it('keeps expanded XFL records historical without probing target documents or companions', async () => {
  const { root, destination, profile, shelf, list, close } = await fixture();
  const relativePath = '展开/DOMDocument.xml';
  const document = path.join(root, relativePath);
  try {
    for (const base of [root, destination]) {
      await mkdir(path.join(base, '展开', 'LIBRARY'), { recursive: true });
      await writeFile(path.join(base, relativePath), '<DOMDocument><symbols><Include href="角色.xml"/></symbols></DOMDocument>');
      await writeFile(path.join(base, '展开', 'LIBRARY', '角色.xml'), '<DOMSymbolItem name="角色"><timeline/></DOMSymbolItem>');
    }
    const sourceVersion = await expandedXflVersion(document, undefined, true);
    const source = await readFlaSourceBytes(document, undefined, sourceVersion);
    const kept = await shelf.run(root, { type: 'keep', previewId: randomUUID(), jobId: randomUUID() }, 'director', () => ({
      sourcePath: document, sourceVersion, sourceDigest: source.sha256, archiveEntry: undefined, libraryItemName: '角色', frameIndex: 0, frameCount: 1,
      code: '11112222', pngBase64: png, originalSize: { width: 8, height: 16 },
    }));
    expect(kept.kind).toBe('shelf');
    const backup = path.join(profile, 'expanded.arsenal');
    await shelf.transfer(root, { type: 'backup', file: backup, apply: true });
    const probe = vi.spyOn(windowsVolume, 'queryWindowsFileAvailability');
    try {
      const moved = await shelf.transfer(root, { type: 'relocate', destination, apply: true }, undefined, 'agent');
      expect(moved).toMatchObject({ added: 0, matched: 0, unverified: 1 });
      expect((await list()).items).toHaveLength(0);
      const recovered = await shelf.transfer(destination, { type: 'restore', file: backup, apply: true }, undefined, 'agent');
      expect(recovered).toMatchObject({ added: 1, matched: 0, detached: 1, unverified: 1 });
      expect((await list()).items[0]?.candidate.sourceVersion).toMatch(/^shelf:/u);
      expect(probe.mock.calls.some(([file]) => file.startsWith(path.join(destination, '展开')))).toBe(false);
    } finally { probe.mockRestore(); }
    expect((await list(root)).items[0]?.candidate.sourceVersion).toBe(sourceVersion);
  } finally { await close(); }
});

it('stops on a destination directory replacement between selected hashes and preserves only completed records', async () => {
  const { root, destination, profile, shelf, keep, list, close } = await fixture();
  const alternate = path.join(profile, '另一库'), moved = destination + '-original';
  await mkdir(alternate);
  const actualHash = HashService.prototype.hashFile;
  const hash = vi.spyOn(HashService.prototype, 'hashFile').mockImplementation(async function (this: HashService, file, ...args) {
    const result = await actualHash.call(this, file, ...args);
    if (file === path.join(destination, 'B.fla')) {
      await rename(destination, moved);
      await symlink(alternate, destination, 'junction');
    }
    return result;
  });
  try {
    await keep('A.fla', 'same A', 0);
    await keep('B.fla', 'same B', 0);
    await keep('A.fla', 'same A', 1);
    for (const directory of [destination, alternate]) {
      await writeFile(path.join(directory, 'A.fla'), 'same A');
      await writeFile(path.join(directory, 'B.fla'), 'same B');
    }
    await expect(shelf.transfer(root, { type: 'relocate', destination, apply: true }, undefined, 'agent'))
      .rejects.toThrow('目标目录已变化');
    expect((await list(alternate)).items).toHaveLength(0);
    // Return the originally approved directory to its exact path to inspect
    // its own shelf, not the replacement's. The earlier independent row remains.
    await rm(destination, { force: true });
    await rename(moved, destination);
    expect((await list()).items.map(row => [row.candidate.relativePath, row.frameIndex])).toEqual([['A.fla', 0]]);
    expect((await list(root)).items).toHaveLength(3);
  } finally { hash.mockRestore(); await close(); }
});

it('refuses the original native relocation and restore preview after the chosen directory is replaced', async () => {
  const { root, destination, profile, shelf, keep, list, close } = await fixture();
  const alternate = path.join(profile, '另一库'), moved = destination + '-original';
  try {
    await mkdir(alternate);
    await keep('A.fla', 'same bytes');
    for (const directory of [destination, alternate]) await writeFile(path.join(directory, 'A.fla'), 'same bytes');
    const backup = path.join(profile, 'snapshot.arsenal');
    await shelf.transfer(root, { type: 'backup', file: backup, apply: true });
    const { createShelfPicker } = await import('../../src/main/ipc/arsenal-shelf-picker');
    const picker = createShelfPicker({ transfer: shelf.transfer, chooseFile: async () => backup });
    const libraryToken = randomUUID();
    const preview = { kind: 'shelf-transfer', libraryToken, mode: 'relocate' } as const;
    const choose = () => Promise.resolve(destination);
    const window = {} as Parameters<typeof picker.start>[0];
    const selected = await picker.start(window, root, choose, preview);
    expect(selected.status).toBe('shelf-transfer');
    if (selected.status !== 'shelf-transfer') throw Error('missing preview');
    await rename(destination, moved);
    await symlink(alternate, destination, 'junction');
    const apply = { ...preview, plan: selected.plan, apply: true };
    await expect(picker.start(window, root, choose, apply)).resolves.toMatchObject({ status: 'error', message: expect.stringContaining('重新预览') });
    expect((await list(alternate)).items).toHaveLength(0);
    await rm(destination, { force: true });
    await rename(moved, destination);
    const refreshed = await picker.start(window, root, choose, { ...preview, plan: selected.plan });
    expect(refreshed.status).toBe('shelf-transfer');
    await expect(picker.start(window, root, choose, apply)).resolves.toMatchObject({ status: 'shelf-transfer', report: { added: 1 } });
    const [copied] = (await list(destination)).items;
    await shelf.run(destination, { type: 'edit', id: copied!.id, change: { note: '本机决定' } }, 'director');
    const restore = { kind: 'shelf-transfer', libraryToken, mode: 'restore' } as const;
    const incoming = await picker.start(window, destination, choose, restore);
    if (incoming.status !== 'shelf-transfer') throw Error('missing restore preview');
    await rename(destination, moved);
    await symlink(alternate, destination, 'junction');
    await expect(picker.start(window, destination, choose, { ...restore, plan: incoming.plan, apply: true }))
      .resolves.toMatchObject({ status: 'error', message: expect.stringContaining('重新预览') });
    expect((await list(alternate)).items).toHaveLength(0);
    await rm(destination, { force: true });
    await rename(moved, destination);
    const again = await picker.start(window, destination, choose, { ...restore, plan: incoming.plan });
    expect(again.status).toBe('shelf-transfer');
    await expect(picker.start(window, destination, choose, { ...restore, plan: incoming.plan, apply: true }))
      .resolves.toMatchObject({ status: 'shelf-transfer', report: { added: 0, existing: 1 } });
    expect((await list(destination)).items).toMatchObject([{ id: copied!.id, note: '本机决定' }]);
  } finally { await close(); }
});

it('checks backup locality before either director or agent previews a restore without opening unknown files', async () => {
  const { root, destination, profile, shelf, keep, list, close } = await fixture();
  const backup = path.join(profile, 'original.arsenal');
  const seen: unknown[] = [];
  try {
    await keep('A.fla', 'local source');
    await shelf.transfer(root, { type: 'backup', file: backup, apply: true });
    // Both the selected name and its resolved backup must be local. A
    // metadata-only query is the existing native cloud-availability seam.
    openGate.afterOpen = async file => { seen.push(file); };
    const probe = vi.spyOn(windowsVolume, 'queryWindowsFileAvailability').mockResolvedValue('unknown');
    try {
      for (const source of ['director', 'agent'] as const) {
        for (const availability of ['unknown', 'cloud-only'] as const) {
          probe.mockClear().mockResolvedValue(availability);
          await expect(shelf.transfer(destination, { type: 'restore', file: backup }, undefined, source))
            .rejects.toThrow('尚未确认本地可用');
          expect(probe.mock.calls.map(([file]) => file)).toEqual([backup]);
          expect(seen).toHaveLength(0);
        }
      }
      probe.mockClear().mockResolvedValue('local');
      await expect(shelf.transfer(destination, { type: 'restore', file: backup }, undefined, 'director'))
        .resolves.toMatchObject({ total: 1, detached: 1, added: 0 });
      expect(probe.mock.calls.map(([file]) => file)).toEqual([backup, backup]);
      expect(seen).toEqual([backup]);
      expect((await list()).items).toHaveLength(0);
    } finally { probe.mockRestore(); }
  } finally { openGate.afterOpen = undefined; await close(); }
});

it('uses the exact source digest and symbol for actor conflicts even after file metadata refresh', async () => {
  const { root, destination, shelf, keep, list, close } = await fixture();
  const file = path.join(destination, 'same.fla');
  try {
    const first = await keep('same.fla', 'one actor', 0);
    await writeFile(file, 'one actor');
    await shelf.transfer(root, { type: 'relocate', destination, ids: [first], apply: true });
    const [card] = (await list()).items;
    await shelf.run(destination, { type: 'edit', id: card!.id, change: { actor: '甲' } }, 'director');
    const second = await keep('same.fla', 'one actor', 1);
    await shelf.run(root, { type: 'edit', id: second, change: { actor: '乙' } }, 'director');
    await utimes(file, new Date(0), new Date(0));
    const transfer = { type: 'relocate' as const, destination, ids: [second], apply: true };
    expect(await shelf.transfer(root, transfer)).toMatchObject({ added: 0, conflicts: 1 });
    expect((await list()).items).toMatchObject([{ actor: '甲', frameIndex: 0 }]);
    const other = await keep('same.fla', 'different actor', 1);
    await shelf.run(root, { type: 'edit', id: other, change: { actor: '另一个演员' } }, 'director');
    await writeFile(file, 'different actor');
    expect(await shelf.transfer(root, { ...transfer, ids: [other] })).toMatchObject({ added: 1, conflicts: 0 });
    expect((await list()).items).toMatchObject([{ actor: '另一个演员', frameIndex: 1 }, { actor: '甲', frameIndex: 0 }]);
  } finally { await close(); }
});

it('optionally migrates scoped actor corrections, taxonomy, comparisons and historical trials without overwriting local edits', async () => {
  const source = await fixture(), next = await fixture();
  const { root, profile, shelf } = source;
  const name = '演员.fla', image = '演员.png', bytes = 'real actor bytes', illustration = 'real reference bytes';
  const sha = (value: string) => createHash('sha256').update(value).digest('hex');
  const identity = async (directory: string, relativePath: string) => ({
    relativePath, sourceVersion: selectedSourceVersion(await lstat(path.join(directory, relativePath), { bigint: true })),
  });
  try {
    const id = await source.keep(name, bytes);
    await shelf.run(root, { type: 'edit', id, change: { actor: '导演演员' }, actorReason: '人工核对' }, 'director');
    await shelf.run(root, { type: 'taxonomy-add', mapping: { category: '演员', term: '角色', relation: 'synonym' } }, 'director');
    await writeFile(path.join(root, image), illustration);
    const actor = await identity(root, name), companion = await identity(root, image);
    const note = { type: 'material-note', source: actor, companion, jobId: randomUUID(), previewId: randomUUID(),
      companionDigest: sha(illustration), text: '实际配图差异' } as const;
    await shelf.run(root, note, 'director', () => ({ sourcePath: path.join(root, name), sourceVersion: actor.sourceVersion,
      sourceDigest: sha(bytes), archiveEntry: undefined, libraryItemName: '过客/问路', frameIndex: 0, frameCount: 3, code: '11112222', originalSize: { width: 1, height: 1 }, pngBase64: png }));
    await shelf.run(root, { type: 'material-detach', source: actor, companion }, 'director');
    await shelf.run(root, { type: 'material-related-add', anchor: actor, target: companion, origin: { kind: 'suggestion', reason: '试试配图' } }, 'director');
    const anchor = { ...actor, libraryItemName: '过客/问路' };
    expect(await shelf.recordActorTrial(root, {
      sourcePath: path.join(root, name), sourceVersion: actor.sourceVersion, sourceDigest: sha(bytes), libraryItemName: anchor.libraryItemName,
    }, { jobId: randomUUID(), previewId: randomUUID(), sequenceId: randomUUID(), range: { startFrameIndex: 0, endFrameIndex: 1 },
      outcome: 'rendered', fps: 24 }, new AbortController().signal)).toBe(true);
    const sourceTrials = await shelf.run(root, { type: 'actor-trials', anchor }, 'director');
    if (sourceTrials.kind !== 'actor-trials') throw Error('missing trial');
    await shelf.run(root, { type: 'actor-trial-feedback', anchor, id: sourceTrials.items[0]!.id, note: '导演试听历史' }, 'director');
    const file = path.join(profile, 'knowledge.arsenal');
    const backup = { type: 'backup', file } as const;
    const ordinary = await shelf.transfer(root, backup);
    expect(ordinary.knowledge).toBeUndefined();
    const selected = await shelf.transfer(root, { ...backup, includeKnowledge: true, ids: [id] });
    expect(selected.knowledge).toMatchObject({ actorHistory: 1, taxonomy: 0, links: 0, trials: 0, suggestions: 0 });
    const preview = await shelf.transfer(root, { ...backup, includeKnowledge: true });
    expect(preview.knowledge).toMatchObject({ actorHistory: 1, taxonomy: 1, links: 1, trials: 1, suggestions: 1, added: 0 });
    expect(preview.bytes).toBeGreaterThan(ordinary.bytes);
    await shelf.setAgentPreview(root, false);
    await expect(shelf.transfer(root, { ...backup, includeKnowledge: true }, undefined, 'agent')).rejects.toThrow(/权限/u);
    await shelf.setAgentPreview(root, true);
    await shelf.transfer(root, { ...backup, includeKnowledge: true, apply: true, expectedSourceVersion: preview.sourceVersion });
    const content = await readFile(file, 'utf8');
    expect(content).not.toContain(root);
    expect(content).not.toContain(bytes);
    expect(Buffer.byteLength(content)).toBe(preview.bytes);
    const restore = { type: 'restore', file, includeKnowledge: true } as const;
    // An earlier ordinary restore can be supplemented with missing history
    // without changing the destination's own note or actor correction.
    const plain = path.join(next.profile, 'plain'), corrected = path.join(next.profile, 'corrected');
    for (const directory of [plain, corrected]) {
      await mkdir(directory);
      await next.shelf.transfer(directory, { type: 'restore', file, apply: true });
    }
    const [plainCard] = (await next.list(plain)).items;
    const [correctedCard] = (await next.list(corrected)).items;
    await next.shelf.run(plain, { type: 'edit', id: plainCard!.id, change: { note: '本机先整理' } }, 'director');
    await next.shelf.run(corrected, { type: 'edit', id: correctedCard!.id, change: { actor: '新的演员' } }, 'director');
    expect(await next.shelf.transfer(plain, { ...restore, apply: true })).toMatchObject({ existing: 1, knowledge: { added: 3, conflicts: 0 } });
    expect(await next.shelf.run(plain, { type: 'actor-impact', ids: [plainCard!.id], includeHistory: true }, 'director'))
      .toMatchObject({ impact: [{ actorHistory: expect.arrayContaining([expect.objectContaining({ reason: '人工核对' })]) }] });
    expect((await next.list(plain)).items).toMatchObject([{ id: plainCard!.id, actor: '导演演员', note: '本机先整理' }]);
    expect(await next.shelf.transfer(corrected, { ...restore, apply: true })).toMatchObject({ existing: 1, knowledge: { added: 2, conflicts: 1 } });
    expect(await next.shelf.run(corrected, { type: 'actor-impact', ids: [correctedCard!.id], includeHistory: true }, 'director'))
      .toMatchObject({ impact: [{ actorHistory: [{ before: '导演演员', after: '新的演员' }] }] });
    const before = await next.shelf.transfer(next.destination, restore);
    expect(before.knowledge).toMatchObject({ actorHistory: 1, taxonomy: 1, trials: 1, pending: 2, added: 0 });
    expect((await next.list()).items).toHaveLength(0);
    const apply = { ...restore, apply: true, expectedSourceVersion: before.sourceVersion, expectedDestinationVersion: before.destinationVersion };
    expect(await next.shelf.transfer(next.destination, apply)).toMatchObject({ added: 1, detached: 1,
      knowledge: { added: 3, pending: 2 } });
    const [newCard] = (await next.list()).items;
    expect(newCard!.id).not.toBe(id);
    expect(await next.shelf.run(next.destination, { type: 'actor-impact', ids: [newCard!.id], includeHistory: true }, 'director'))
      .toMatchObject({ impact: [{ actorHistory: expect.arrayContaining([expect.objectContaining({ reason: '人工核对' })]) }] });
    expect(await next.list()).toMatchObject({ taxonomy: [{ category: '演员', term: '角色', relation: 'synonym' }] });
    expect(await next.shelf.run(next.destination, { type: 'actor-trials', anchor }, 'director')).toMatchObject({
      items: [{ version: 'needs-recheck', importedFrom: sourceTrials.items[0]!.id, feedback: [{ note: '导演试听历史' }] }],
    });
    await next.shelf.run(next.destination, { type: 'edit', id: newCard!.id, change: { note: '本机修订' } }, 'director');
    await writeFile(path.join(next.destination, name), bytes);
    await writeFile(path.join(next.destination, image), illustration);
    const newActor = await identity(next.destination, name), newCompanion = await identity(next.destination, image);
    // Explicit retry resolves the pending pair against actual destination bytes.
    expect(await next.shelf.transfer(next.destination, apply)).toMatchObject({ existing: 1, added: 0, knowledge: { added: 2, existing: 3, pending: 0 } });
    expect(await next.shelf.run(next.destination, { type: 'material-links', anchor: newActor }, 'director'))
      .toMatchObject({ materials: [expect.objectContaining({ detached: true, relativePath: image, comparisons: [{ text: '实际配图差异', target: { libraryItemName: '过客/问路', frameIndex: 0, frameCount: 3 } }] })] });
    expect(await next.shelf.run(next.destination, { type: 'material-related', anchor: newActor }, 'director'))
      .toMatchObject({ items: [expect.objectContaining({ origin: 'suggestion', reason: '试试配图', status: 'available' })] });
    await next.shelf.run(next.destination, { type: 'material-attach', source: newActor, companion: newCompanion }, 'director');
    await expect(next.shelf.transfer(next.destination, apply)).resolves.toMatchObject({ added: 0, knowledge: { added: 0, existing: 5 } });
    expect(await next.shelf.run(next.destination, { type: 'material-links', anchor: newActor }, 'director'))
      .toMatchObject({ materials: [expect.objectContaining({ detached: false, relativePath: image })] });
    expect((await next.list()).items).toMatchObject([{ id: newCard!.id, note: '本机修订' }]);
    const relations = await next.shelf.run(next.destination, { type: 'material-related', anchor: newActor }, 'director');
    if (relations.kind !== 'material-related') throw Error('missing suggestion');
    await next.shelf.run(next.destination, { type: 'material-related-reject', anchor: newActor, id: relations.items[0]!.id, rejected: true }, 'director');
    // A metadata-only refresh cannot recreate an active suggestion from the
    // old package after the director explicitly rejected that same pair.
    await utimes(path.join(next.destination, image), new Date(0), new Date(0));
    expect(await next.shelf.transfer(next.destination, apply)).toMatchObject({ added: 0, knowledge: { added: 0, conflicts: 2 } });
    expect(await next.shelf.run(next.destination, { type: 'material-related', anchor: newActor }, 'director'))
      .toMatchObject({ items: [{ id: relations.items[0]!.id, status: 'rejected' }] });
    // Imported trial cannot masquerade as a native current outcome even if
    // the package is restored into its originating directory/version.
    expect(await next.shelf.run(next.destination, { type: 'actor-trials', anchor: { ...newActor, libraryItemName: anchor.libraryItemName } }, 'director'))
      .toMatchObject({ items: [{ version: 'needs-recheck' }] });
    await next.shelf.transfer(root, { ...restore, apply: true });
    expect(await next.shelf.run(root, { type: 'actor-trials', anchor }, 'director')).toMatchObject({ items: [{ version: 'needs-recheck' }] });
    await shelf.transfer(root, { ...restore, apply: true });
    expect(await shelf.run(root, { type: 'actor-trials', anchor }, 'director'))
      .toMatchObject({ items: [{ id: sourceTrials.items[0]!.id, version: 'current' }] });
  } finally { await next.close(); await source.close(); }
});

it('bounds standalone auxiliary knowledge and preserves valid cards when optional records are malformed', async () => {
  const { root, destination, profile, shelf, keep, close, list } = await fixture();
  try {
    const cardId = await keep('A.fla', 'source A');
    const file = path.join(profile, 'bounded.arsenal');
    await shelf.transfer(root, { type: 'backup', file, includeKnowledge: true, apply: true });
    const [oldHeader, oldCard] = (await readFile(file, 'utf8')).trimEnd().split('\n');
    const line = (raw: object) => JSON.stringify({ ...raw, check: crc32(JSON.stringify(raw)) }) + '\n';
    const header = JSON.parse(oldHeader!);
    const { check: _ignored, ...card } = JSON.parse(oldCard!);
    void _ignored;
    const invalidHistory = { ...card, history: { entries: [{ invalid: true }], omitted: 0 } };
    // A bad optional history and a demonstrably bad knowledge row are distinct
    // from the usable card and valid cover. Ordinary restore ignores them.
    const damagedKnowledge = JSON.stringify({ knowledge: { kind: 'taxonomy', mapping: { category: '甲', term: '乙', relation: 'related' } }, check: 0 }) + '\n';
    await writeFile(file, JSON.stringify({ ...header, knowledgeCount: 1 }) + '\n' + line(invalidHistory) + damagedKnowledge);
    expect(await shelf.transfer(destination, { type: 'restore', file, includeKnowledge: true }))
      .toMatchObject({ total: 1, damaged: 0, detached: 1, knowledge: { damaged: 2 } });
    const ordinary = await shelf.transfer(destination, { type: 'restore', file, apply: true });
    expect(ordinary).toMatchObject({ total: 1, added: 1, damaged: 0 });
    expect((await list()).items).toHaveLength(1);
    expect((await list()).items[0]!.id).not.toBe(cardId);
    const empty = path.join(profile, 'empty'); await mkdir(empty);
    const knowledge = line({ knowledge: { kind: 'taxonomy', mapping: { category: '甲', term: '乙', relation: 'related' } } });
    await writeFile(file, JSON.stringify({ format: 'panda-arsenal-shelf-v2', count: 0, filters: [], knowledgeCount: 4_097 }) + '\n');
    await expect(shelf.transfer(empty, { type: 'restore', file, includeKnowledge: true, apply: true })).rejects.toThrow(/容量/u);
    // A forged header count within range cannot bypass the actual line budget.
    await writeFile(file, JSON.stringify({ format: 'panda-arsenal-shelf-v2', count: 0, filters: [], knowledgeCount: 4_096 }) + '\n' + knowledge.repeat(4_097));
    await expect(shelf.transfer(empty, { type: 'restore', file, includeKnowledge: true, apply: true })).rejects.toThrow(/容量/u);
    expect(await list(empty)).toMatchObject({ items: [], taxonomy: [] });

    // The export-side SQLite owner also bounds the result before opening an
    // output file. Seed a large existing trial history directly to model a
    // large prior library without running thousands of native rehearsals.
    const db = new (process.getBuiltinModule('node:sqlite')!.DatabaseSync)(path.join(profile, 'arsenal-choices-v1.sqlite'));
    const insert = db.prepare('INSERT INTO actor_trials(id,root,source_key,record) VALUES(?,?,?,?)');
    db.exec('BEGIN');
    try {
      for (let i = 0; i < 4_097; i++) {
        const id = randomUUID();
        const record = { id, source: { relativePath: 'A.fla', libraryItemName: '过客/问路', sourceVersion: 'old' },
          sourceDigest: 'a'.repeat(64), jobId: randomUUID(), previewId: randomUUID(), sequenceId: randomUUID(),
          range: { startFrameIndex: 0, endFrameIndex: 1 }, recordedAt: i, outcome: 'rendered', feedback: [] };
        insert.run(id, root, JSON.stringify(['A.fla', null, '过客/问路']), JSON.stringify(record));
      }
      db.exec('COMMIT');
    } finally { db.close(); }
    const enlarged = path.join(profile, 'too-many.arsenal');
    await expect(shelf.transfer(root, { type: 'backup', file: enlarged, includeKnowledge: true, apply: true })).rejects.toThrow(/容量/u);
    expect(await readdir(profile)).not.toContain('too-many.arsenal');
    expect(await shelf.transfer(root, { type: 'backup', file: enlarged })).toMatchObject({ total: 1, matched: 1 });
  } finally { await close(); }
});

it('revalidates the exact source correction history before supplementing an existing destination card', async () => {
  const { root, destination, shelf, keep, close, list } = await fixture();
  const target = path.join(destination, 'A.fla');
  try {
    const a = await keep('A.fla', 'actor A');
    await keep('B.fla', 'actor B');
    await writeFile(target, 'actor A');
    await writeFile(path.join(destination, 'B.fla'), 'actor B');
    await shelf.transfer(root, { type: 'relocate', destination, apply: true });
    const destinationCards = (await list()).items;
    const aDest = destinationCards.find(card => card.candidate.relativePath === 'A.fla')!;
    const bDest = destinationCards.find(card => card.candidate.relativePath === 'B.fla')!;
    await shelf.run(destination, { type: 'edit', id: aDest.id, change: { note: '本机保留批注' } }, 'director');

    const action = { type: 'relocate', destination, includeKnowledge: true } as const;
    const preview = await shelf.transfer(root, action);
    const hash = HashService.prototype.hashFile;
    let edited = false;
    const gate = vi.spyOn(HashService.prototype, 'hashFile').mockImplementation(async function (this: HashService, file, ...args) {
      const result = await hash.call(this, file, ...args);
      if (file === target && !edited) {
        edited = true;
        // Return to the same label while retaining new correction history.
        // A card/label comparison alone cannot detect this in-flight change.
        await shelf.run(root, { type: 'edit', id: a, change: { actor: '另一个演员' }, actorReason: '新核对' }, 'director');
        await shelf.run(root, { type: 'edit', id: a, change: { actor: aDest.actor ?? null }, actorReason: '重新确认原名' }, 'director');
      }
      return result;
    });
    try {
      const apply = { ...action, apply: true, expectedSourceVersion: preview.sourceVersion, expectedDestinationVersion: preview.destinationVersion };
      expect(await shelf.transfer(root, apply)).toMatchObject({ added: 0, existing: 2, knowledge: { added: 1, conflicts: 1 } });
      expect(edited).toBe(true);
      expect(await shelf.run(destination, { type: 'actor-impact', ids: [aDest.id], includeHistory: true }, 'director'))
        .toMatchObject({ impact: [expect.not.objectContaining({ actorHistory: expect.any(Array) })] });
      expect(await shelf.run(destination, { type: 'actor-impact', ids: [bDest.id], includeHistory: true }, 'director'))
        .toMatchObject({ impact: [{ actorHistory: expect.any(Array) }] });
      expect((await list()).items).toEqual(expect.arrayContaining([expect.objectContaining({ id: aDest.id, note: '本机保留批注', actor: aDest.actor })]));
    } finally { gate.mockRestore(); }
    const repinned = await shelf.transfer(root, action);
    expect(await shelf.transfer(root, { ...action, apply: true, expectedSourceVersion: repinned.sourceVersion, expectedDestinationVersion: repinned.destinationVersion }))
      .toMatchObject({ added: 0, existing: 2, knowledge: { added: 1, existing: 1, conflicts: 0 } });
    expect(await shelf.run(destination, { type: 'actor-impact', ids: [aDest.id], includeHistory: true }, 'director'))
      .toMatchObject({ impact: [{ actorHistory: expect.arrayContaining([expect.objectContaining({ reason: '重新确认原名' })]) }] });
  } finally { await close(); }
});

it('matches the native directory pin across a lexical Windows-style alias without accepting a replacement', async () => {
  const { root, destination, profile, shelf, keep, list, close } = await fixture();
  const alias = path.join(profile, 'SHORT~1'), replacement = path.join(profile, '另一新库');
  try {
    await mkdir(replacement);
    await symlink(destination, alias, 'junction');
    shortPath.alias = alias;
    await keep('A.fla', 'same A');
    for (const directory of [destination, replacement]) await writeFile(path.join(directory, 'A.fla'), 'same A');
    const action = { type: 'relocate', destination: alias } as const;
    const preview = await shelf.transfer(root, action, undefined, 'agent');
    expect(preview).toMatchObject({ matched: 1, destinationVersion: expect.any(String) });
    const apply = { ...action, apply: true, expectedDestinationVersion: preview.destinationVersion, expectedSourceVersion: preview.sourceVersion };
    expect(await shelf.transfer(root, apply, undefined, 'agent')).toMatchObject({ added: 1 });
    const { checkShelfDestination } = await import('../../src/main/ipc/arsenal-shelf-transfer');
    checkShelfDestination(alias, preview.destinationVersion!);
    // The next real CLI step backs up to the same aliased parent. It must use
    // the same native identity check before creating the exclusive output.
    expect(await shelf.transfer(root, { type: 'backup', file: path.join(alias, 'selected.arsenal'), apply: true }, undefined, 'agent'))
      .toMatchObject({ added: 1 });
    expect(await readdir(destination)).toContain('selected.arsenal');
    await rm(alias, { force: true });
    await symlink(replacement, alias, 'junction');
    expect(() => checkShelfDestination(alias, preview.destinationVersion!)).toThrow(/重新预览/u);
    await expect(shelf.transfer(root, apply, undefined, 'agent')).rejects.toThrow(/重新预览/u);
    expect((await list(replacement)).items).toHaveLength(0);
    expect((await list(destination)).items).toHaveLength(1);
  } finally { shortPath.alias = ''; await close(); }
});

it('deduplicates only a trial lineage with matching native evidence across repeat imports and round trips', async () => {
  const { root, destination, profile, shelf, close } = await fixture();
  try {
    const name = '演员.fla', bytes = 'actor evidence';
    await writeFile(path.join(root, name), bytes);
    await writeFile(path.join(destination, name), bytes);
    const digest = createHash('sha256').update(bytes).digest('hex');
    const anchor = { relativePath: name, libraryItemName: '过客/问路',
      sourceVersion: selectedSourceVersion(await lstat(path.join(root, name), { bigint: true })) };
    const trial = { jobId: randomUUID(), previewId: randomUUID(), sequenceId: randomUUID(),
      range: { startFrameIndex: 0, endFrameIndex: 1 }, outcome: 'rendered' as const, fps: 24 };
    // Two independent native receipts remain distinct even for the same
    // actor, source bytes, range, and other witness fields.
    for (let i = 0; i < 2; i++) {
      expect(await shelf.recordActorTrial(root, { sourcePath: path.join(root, name),
        libraryItemName: anchor.libraryItemName, sourceVersion: anchor.sourceVersion, sourceDigest: digest },
      trial, new AbortController().signal)).toBe(true);
    }
    const native = await shelf.run(root, { type: 'actor-trials', anchor }, 'director');
    if (native.kind !== 'actor-trials') throw Error('missing native trials');
    expect(native.items).toHaveLength(2);
    const ids = native.items.map(row => row.id);
    expect(new Set(ids).size).toBe(2);
    const file = path.join(profile, 'outward.arsenal');
    const back = path.join(profile, 'return.arsenal');
    const restore = async (dest: string, file: string) => {
      const action = { type: 'restore', file, includeKnowledge: true } as const;
      const preview = await shelf.transfer(dest, action);
      const applied = await shelf.transfer(dest, { ...action, apply: true,
        expectedSourceVersion: preview.sourceVersion, expectedDestinationVersion: preview.destinationVersion });
      return { preview, applied };
    };
    await shelf.transfer(root, { type: 'backup', file, includeKnowledge: true, apply: true });
    expect((await restore(destination, file)).applied.knowledge).toMatchObject({ trials: 2, added: 2, existing: 0, conflicts: 0 });
    expect(await restore(destination, file)).toMatchObject({
      preview: { knowledge: { trials: 2, existing: 2, conflicts: 0 } },
      applied: { knowledge: { added: 0, existing: 2, conflicts: 0 } },
    });
    const destAnchor = { ...anchor, sourceVersion: selectedSourceVersion(await lstat(path.join(destination, name), { bigint: true })) };
    const copies = await shelf.run(destination, { type: 'actor-trials', anchor: destAnchor }, 'director');
    if (copies.kind !== 'actor-trials') throw Error('missing imported trials');
    expect(copies.items.map(row => row.importedFrom).sort()).toEqual([...ids].sort());
    expect(copies.items.every(row => row.version === 'needs-recheck' && !ids.includes(row.id))).toBe(true);
    await shelf.run(root, { type: 'actor-trial-feedback', anchor, id: ids[0]!, note: '本机试演意见' }, 'director');
    await shelf.transfer(destination, { type: 'backup', file: back, includeKnowledge: true, apply: true });
    expect(await restore(root, back)).toMatchObject({
      preview: { knowledge: { trials: 2, existing: 2, conflicts: 0 } },
      applied: { knowledge: { added: 0, existing: 2, conflicts: 0 } },
    });
    const original = await shelf.run(root, { type: 'actor-trials', anchor }, 'director');
    if (original.kind !== 'actor-trials') throw Error('missing restored native trials');
    expect(original.items.map(row => row.id)).toEqual(ids);
    expect(original.items[0]).toMatchObject({ version: 'current', feedback: [{ note: '本机试演意见' }] });

    // A portable package may contain two copies of one recorded lineage.
    // Previews count the same repeat as execution, with two actual inserts.
    const rows = (await readFile(file, 'utf8')).trimEnd().split('\n');
    const portable = rows.filter(line => JSON.parse(line).knowledge?.kind === 'trials');
    expect(portable).toHaveLength(2);
    const repeat = path.join(profile, 'repeated.arsenal'), other = path.join(profile, 'another-root');
    await mkdir(other);
    await writeFile(repeat, [JSON.stringify({ ...JSON.parse(rows[0]!), knowledgeCount: 3 }),
      ...rows.slice(1), portable[0]!].join('\n') + '\n');
    expect(await restore(other, repeat)).toMatchObject({
      preview: { knowledge: { trials: 3, existing: 1, conflicts: 0 } },
      applied: { knowledge: { added: 2, existing: 1, conflicts: 0 } },
    });

    // A validly encoded historical row claiming an existing origin but
    // naming different source bytes cannot replace the local witness.
    const bad = path.join(profile, 'conflicting.arsenal');
    const altered = rows.slice(1).map(line => {
      const parsed = JSON.parse(line);
      if (parsed.knowledge?.kind !== 'trials' || parsed.knowledge.record.id !== ids[0]) return line;
      const knowledge = { ...parsed.knowledge, record: { ...parsed.knowledge.record, sourceDigest: '0'.repeat(64) } };
      return JSON.stringify({ knowledge, check: crc32(JSON.stringify({ knowledge })) });
    });
    await writeFile(bad, [rows[0], ...altered].join('\n') + '\n');
    expect(await restore(root, bad)).toMatchObject({
      preview: { knowledge: { trials: 2, existing: 1, conflicts: 1 } },
      applied: { knowledge: { added: 0, existing: 1, conflicts: 1 } },
    });
    expect(await shelf.run(root, { type: 'actor-trials', anchor }, 'director')).toEqual(original);
  } finally { await close(); }
});

it('reports contradictory companion histories independently of package order and preserves local decisions', async () => {
  const { root, destination, profile, shelf, keep, close } = await fixture();
  const name = '演员.fla', image = '演员.png', bytes = 'actor', illustration = 'reference';
  const sha = (value: string) => createHash('sha256').update(value).digest('hex');
  const identity = async (dir: string, relativePath: string) => ({
    relativePath, sourceVersion: selectedSourceVersion(await lstat(path.join(dir, relativePath), { bigint: true })),
  });
  async function note(dir: string, text: string) {
    const source = await identity(dir, name), companion = await identity(dir, image);
    await shelf.run(dir, { type: 'material-note', source, companion, jobId: randomUUID(), previewId: randomUUID(),
      companionDigest: sha(illustration), text }, 'director', () => ({
      sourcePath: path.join(dir, name), sourceVersion: source.sourceVersion, sourceDigest: sha(bytes),
      libraryItemName: '过客/问路', archiveEntry: undefined, frameIndex: 0, frameCount: 3,
      code: '11112222', originalSize: { width: 1, height: 1 }, pngBase64: png }));
  }
  try {
    await keep(name, bytes);
    await writeFile(path.join(root, image), illustration);
    await note(root, '旧备注');
    await utimes(path.join(root, image), new Date(0), new Date(0));
    const source = await identity(root, name), companion = await identity(root, image);
    await shelf.run(root, { type: 'material-detach', source, companion }, 'director');
    // A second pair has two identical explicit detach decisions. It can be
    // safely imported once, unlike the contradictory pair.
    await keep('同版.fla', bytes);
    await writeFile(path.join(root, '同版.png'), illustration);
    const detach = async () => shelf.run(root, { type: 'material-detach', source: await identity(root, '同版.fla'),
      companion: await identity(root, '同版.png') }, 'director');
    await detach();
    await utimes(path.join(root, '同版.png'), new Date(0), new Date(0));
    await detach();

    const reversed = path.join(profile, 'reversed');
    await mkdir(reversed);
    for (const directory of [destination, reversed]) {
      await writeFile(path.join(directory, name), bytes);
      await writeFile(path.join(directory, image), illustration);
      await writeFile(path.join(directory, '同版.fla'), bytes);
      await writeFile(path.join(directory, '同版.png'), illustration);
    }
    for (const [index, directory] of [destination, reversed].entries()) {
      const file = path.join(profile, 'history-' + index + '.arsenal');
      const backup = { type: 'backup', file, includeKnowledge: true } as const;
      const previewBackup = await shelf.transfer(root, backup);
      await shelf.transfer(root, { ...backup, apply: true, expectedSourceVersion: previewBackup.sourceVersion });
      const restore = { type: 'restore', file, includeKnowledge: true } as const;
      const hashFile = HashService.prototype.hashFile;
      let ambiguousReads = 0, equivalentReads = 0, equivalentUnavailable = true;
      const hash = vi.spyOn(HashService.prototype, 'hashFile').mockImplementation(async function (this: HashService, file, ...args) {
        if (file === path.join(directory, image)) {
          ambiguousReads++;
          // An unstable target pin must never hide one half of the
          // contradictory decision. Exercise both failure and metadata drift.
          if (index === 0) throw Error('temporary unavailable pin');
          const hashed = await hashFile.call(this, file, ...args);
          await utimes(file, new Date(0), new Date(0));
          return hashed;
        }
        if (file === path.join(directory, '同版.png')) {
          equivalentReads++;
          if (equivalentUnavailable) throw Error('temporary unavailable pin');
        }
        return hashFile.call(this, file, ...args);
      });
      try {
        const blocked = await shelf.transfer(directory, restore);
        expect(blocked.knowledge).toMatchObject({ links: 4, conflicts: 2, pending: 2, existing: 0 });
        const stillBlocked = await shelf.transfer(directory, { ...restore, apply: true,
          expectedSourceVersion: blocked.sourceVersion, expectedDestinationVersion: blocked.destinationVersion });
        expect(stillBlocked.knowledge).toMatchObject({ actorHistory: 2, links: 4, added: 2, conflicts: 2, pending: 2, existing: 0 });
        expect(ambiguousReads).toBe(0);
        expect(equivalentReads).toBe(2); // one attempt per whole group
        equivalentUnavailable = false;
        const preview = await shelf.transfer(directory, restore);
        expect(preview.knowledge).toMatchObject({ links: 4, conflicts: 2, pending: 0, existing: 3 });
        expect(preview.issues).toEqual([{ reason: 'conflicts', conflict: 'link-state',
          relativePath: name, companionPath: image, records: 2 }]);
        expect(preview.knowledge?.conflictingPairs).toBe(1);
        const applied = await shelf.transfer(directory, { ...restore, apply: true,
          expectedSourceVersion: preview.sourceVersion, expectedDestinationVersion: preview.destinationVersion });
        expect(applied.knowledge).toMatchObject({ links: 4, added: 1, conflicts: 2, pending: 0, existing: 3 });
        expect(applied.issues).toEqual(preview.issues);
        expect(ambiguousReads).toBe(0);
        expect(equivalentReads).toBe(4);
      } finally { hash.mockRestore(); }
      expect(await shelf.run(directory, { type: 'material-links', anchor: await identity(directory, name) }, 'director'))
        .toMatchObject({ materials: [{ comparisons: [] }] });
      expect(await shelf.run(directory, { type: 'material-links', anchor: await identity(directory, '同版.fla') }, 'director'))
        .toMatchObject({ materials: [{ detached: true }] });

      await note(directory, '本机新备注');
      await shelf.run(directory, { type: 'material-detach', source: await identity(directory, name),
        companion: await identity(directory, image) }, 'director');
      const repeat = await shelf.transfer(directory, restore);
      expect((await shelf.transfer(directory, { ...restore, apply: true, expectedSourceVersion: repeat.sourceVersion,
        expectedDestinationVersion: repeat.destinationVersion })).knowledge).toMatchObject({ added: 0, conflicts: 2 });
      expect(await shelf.run(directory, { type: 'material-links', anchor: await identity(directory, name) }, 'director'))
        .toMatchObject({ materials: [{ detached: true, comparisons: [{ text: '本机新备注' }] }] });
      if (index === 0) {
        // Reverse the two historical decisions in the exported records. The
        // order of the package is not evidence of a last manual decision.
        const db = new (process.getBuiltinModule('node:sqlite')!.DatabaseSync)(path.join(profile, 'arsenal-choices-v1.sqlite'));
        try {
          db.prepare("UPDATE material_links SET rowid=rowid+1000 WHERE root=? AND detached=0").run(root);
        } finally { db.close(); }
      }
    }
  } finally { await close(); }
});

it('applies one actor conflict plan in both mixed-frame relocation and streamed restore while retaining existing director assignments', async () => {
  const { profile, root, destination, shelf, keep, list, close } = await fixture();
  try {
    // Interleave an unrelated card between two conflicting legacy frames.
    const first = await keep('混合.fla', 'mixed', 0);
    await keep('独立.fla', 'separate', 0);
    const second = await keep('混合.fla', 'mixed', 1);
    const legacy = new (process.getBuiltinModule('node:sqlite')!.DatabaseSync)(path.join(profile, 'arsenal-choices-v1.sqlite'));
    try {
      const update = legacy.prepare("UPDATE choices SET card=json_set(card,'$.actor',?) WHERE id=?");
      update.run('甲', first); update.run('乙', second);
    } finally { legacy.close(); }
    const restored = path.join(profile, '恢复'); await mkdir(restored);
    for (const target of [destination, restored]) {
      await writeFile(path.join(target, '混合.fla'), 'mixed');
      await writeFile(path.join(target, '独立.fla'), 'separate');
    }
    const file = path.join(profile, 'mixed.arsenal');
    await shelf.transfer(root, { type: 'backup', file, includeKnowledge: true, apply: true });
    for (const action of [
      { type: 'relocate', destination, includeKnowledge: true },
      { type: 'restore', file, includeKnowledge: true },
    ] as const) {
      const target = action.type === 'relocate' ? root : restored;
      const listTarget = action.type === 'relocate' ? destination : restored;
      const preview = await shelf.transfer(target, action);
      expect(preview).toMatchObject({ total: 3, matched: 1, conflicts: 2, added: 0, issues: [
        { id: first, frameIndex: 0, reason: 'conflicts', conflict: 'incoming-actor' },
        { id: second, frameIndex: 1, reason: 'conflicts', conflict: 'incoming-actor' },
      ] });
      expect((await list(listTarget)).items).toHaveLength(0);
      const confirmed = await shelf.transfer(target, { ...action, apply: true,
        expectedSourceVersion: preview.sourceVersion, expectedDestinationVersion: preview.destinationVersion });
      expect(confirmed).toMatchObject({ matched: 1, added: 1, conflicts: 2, issues: preview.issues });
      expect((await list(listTarget)).items).toMatchObject([{ candidate: { relativePath: '独立.fla' } }]);

      // The director can choose one frame explicitly, then its consistent
      // local assignment protects the target from a later conflicting row.
      const chosen = { ...action, ids: [first] };
      const selected = await shelf.transfer(target, chosen);
      expect(selected).toMatchObject({ matched: 1, conflicts: 0 });
      await shelf.transfer(target, { ...chosen, apply: true,
        expectedSourceVersion: selected.sourceVersion, expectedDestinationVersion: selected.destinationVersion });
      const card = (await list(listTarget)).items.find(item => item.actor === '甲')!;
      await shelf.run(listTarget, { type: 'edit', id: card.id, change: { note: '导演本机修改' } }, 'director');
      const retry = await shelf.transfer(target, action);
      expect(retry).toMatchObject({ conflicts: 1, existing: 2, matched: 0, issues: [
        { id: second, frameIndex: 1, conflict: 'target-actor' },
      ] });
      const repeated = await shelf.transfer(target, { ...action, apply: true,
        expectedSourceVersion: retry.sourceVersion, expectedDestinationVersion: retry.destinationVersion });
      expect(repeated).toMatchObject({ conflicts: 1, existing: 2, added: 0, issues: retry.issues });
      expect((await list(listTarget)).items).toEqual(expect.arrayContaining([expect.objectContaining({
        id: card.id, actor: '甲', note: '导演本机修改',
      })]));
      // A director's correction to this exact frame remains visible even
      // when transferring only cards, without their correction histories.
      await shelf.run(listTarget, { type: 'edit', id: card.id, change: { actor: '乙' } }, 'director');
      const cardsOnly = { ...action, includeKnowledge: false };
      const corrected = await shelf.transfer(target, cardsOnly);
      expect(corrected).toMatchObject({ existing: 2, matched: 1, conflicts: 1, issues: [
        { id: first, frameIndex: 0, conflict: 'existing-actor', incomingActor: '甲', localActor: '乙' },
      ] });
      expect(await shelf.transfer(target, { ...cardsOnly, apply: true, expectedSourceVersion: corrected.sourceVersion,
        expectedDestinationVersion: corrected.destinationVersion })).toMatchObject({
        existing: 2, added: 1, conflicts: 1, issues: corrected.issues,
      });
      expect((await list(listTarget)).items).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: card.id, actor: '乙', note: '导演本机修改' }),
        expect.objectContaining({ frameIndex: 1, actor: '乙' }),
      ]));
    }
    expect((await list(root)).items).toHaveLength(3);
    expect((await list(root)).items).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: first, actor: '甲', note: '第0帧' }), expect.objectContaining({ id: second, actor: '乙', note: '第1帧' }),
    ]));
  } finally { await close(); }
});

it('does not select an arbitrary duplicate frame when a portable package has two competing records', async () => {
  const { profile, root, destination, shelf, keep, list, close } = await fixture();
  try {
    const first = await keep('A.fla', 'asset');
    await writeFile(path.join(destination, 'A.fla'), 'asset');
    const file = path.join(profile, 'duplicates.arsenal');
    await shelf.transfer(root, { type: 'backup', file, apply: true });
    const [header, firstLine] = (await readFile(file, 'utf8')).trimEnd().split('\n');
    const { check: _ignored, ...row } = JSON.parse(firstLine!);
    void _ignored;
    const another = randomUUID();
    const duplicate = { ...row, card: { ...row.card, id: another, note: '另一个批注' } };
    await writeFile(file, JSON.stringify({ ...JSON.parse(header!), count: 2 }) + '\n' +
      firstLine + '\n' + JSON.stringify({ ...duplicate, check: crc32(JSON.stringify(duplicate)) }) + '\n');
    const action = { type: 'restore', file } as const;
    const preview = await shelf.transfer(destination, action);
    expect(preview).toMatchObject({ matched: 0, conflicts: 2, issues: [
      { id: first, conflict: 'duplicate-frame' }, { id: another, conflict: 'duplicate-frame' },
    ] });
    const apply = await shelf.transfer(destination, { ...action, apply: true,
      expectedSourceVersion: preview.sourceVersion, expectedDestinationVersion: preview.destinationVersion });
    expect(apply).toMatchObject({ matched: 0, conflicts: 2, added: 0, issues: preview.issues });
    expect((await list()).items).toHaveLength(0);
    const one = { ...action, ids: [first] };
    const selected = await shelf.transfer(destination, one);
    expect(await shelf.transfer(destination, { ...one, apply: true,
      expectedSourceVersion: selected.sourceVersion, expectedDestinationVersion: selected.destinationVersion }))
      .toMatchObject({ added: 1, conflicts: 0 });
    const [kept] = (await list()).items;
    await shelf.run(destination, { type: 'edit', id: kept!.id, change: { note: '本机已有批注' } }, 'director');
    const retry = await shelf.transfer(destination, action);
    expect(retry).toMatchObject({ matched: 0, conflicts: 2, issues: preview.issues });
    expect(await shelf.transfer(destination, { ...action, apply: true,
      expectedSourceVersion: retry.sourceVersion, expectedDestinationVersion: retry.destinationVersion }))
      .toMatchObject({ added: 0, conflicts: 2, issues: retry.issues });
    expect((await list()).items).toMatchObject([{ id: kept!.id, note: '本机已有批注' }]);
    expect((await list(root)).items).toMatchObject([{ id: first, note: '第0帧' }]);
  } finally { await close(); }
});
