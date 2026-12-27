import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { expect, it, vi } from 'vitest';
import { createArsenalShelf } from '../../src/main/ipc/arsenal-shelf';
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
