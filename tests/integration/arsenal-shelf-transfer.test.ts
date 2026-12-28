import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { expect, it, vi } from 'vitest';
import { createArsenalShelf } from '../../src/main/ipc/arsenal-shelf';
import { libraryTargetCode } from '../../src/main/ipc/desktop-automation-library';
import { HashService } from '../../src/main/services/HashService';
import { DesktopLibraryCommandSchema } from '../../src/shared/desktop-automation-api';
import { FlaLibraryOperationSchema } from '../../src/shared/fla-library-api';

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
    await expect(shelf.transfer(root, { ...relocation, apply: true, expectedSourceVersion: all.sourceVersion }))
      .rejects.toThrow(/重新预览/u);
    expect((await list()).items).toHaveLength(0);
    const selected = { ...relocation, ids: [first] };
    const initial = await shelf.transfer(root, selected);
    await shelf.run(root, { type: 'edit', id: first, change: { note: 'new source decision' } }, 'director');
    await expect(shelf.transfer(root, { ...selected, apply: true, expectedSourceVersion: initial.sourceVersion }))
      .rejects.toThrow(/重新预览/u);
    expect((await list()).items).toHaveLength(0);
    const repinned = await shelf.transfer(root, selected);
    const apply = { ...selected, apply: true, expectedSourceVersion: repinned.sourceVersion };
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
      expectedSourceVersion: received.sourceVersion!.replace(/[0-9a-f]{64}$/u, '0'.repeat(64)) }))
      .rejects.toThrow(/重新预览/u);
    expect((await next.list()).items).toHaveLength(0);
    await writeFile(file, Buffer.concat([bytes, Buffer.from('\n')]));
    await expect(next.shelf.transfer(next.destination, { ...restore, apply: true, expectedSourceVersion: received.sourceVersion }))
      .rejects.toThrow(/重新预览/u);
    expect((await next.list()).items).toHaveLength(0);
    await writeFile(file, bytes);
    const repinned = await next.shelf.transfer(next.destination, restore);
    const apply = { ...restore, apply: true, expectedSourceVersion: repinned.sourceVersion };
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
