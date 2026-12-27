import { mkdtemp, mkdir, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { createArsenalShelf } from '../../src/main/ipc/arsenal-shelf';
import { DesktopLibraryCommandSchema } from '../../src/shared/desktop-automation-api';

it('passes the inspected frame between agent and director, preserves separate feedback and keeps the library untouched', async () => {
  const profile = await mkdtemp(path.join(tmpdir(), 'panda-shelf-'));
  const root = path.join(profile, 'originals'), other = path.join(profile, 'other');
  await mkdir(root);
  await mkdir(other);
  const file = path.join(root, 'one.fla');
  await writeFile(file, 'first');
  // An inspection returns a canonical source even when Windows TEMP was a short path.
  const current = { sourcePath: await realpath(file), archiveEntry: undefined, sourceVersion: 'v1', code: '0000ABCD', libraryItemName: '侠客/背面',
    frameIndex: 23, frameCount: 60, pngBase64: 'AAAA' };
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
    expect(saved.items).toMatchObject([{ source: 'agent', frameIndex: 23, frameCount: 60, decision: 'keep',
      candidate: { relativePath: 'one.fla', libraryItemName: current.libraryItemName, sourceVersion: 'v1' } }]);
    const id = saved.items[0]!.id;
    expect(JSON.stringify(saved)).not.toContain('pngBase64');
    await db.run(root, { type: 'edit', id, change: { decision: 'locked', note: '第二场', favorite: true } }, 'director');
    await db.run(root, keep, 'agent', selection);
    await expect(db.run(other, { type: 'edit', id, change: { decision: 'exclude' } }, 'director')).rejects.toThrow();
    expect(await db.run(other, list, 'director')).toMatchObject({ items: [] });
    db.close();
    db = createArsenalShelf(profile, thumbnail);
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
  } finally {
    db.close();
    await rm(profile, { recursive: true, force: true });
  }
});
