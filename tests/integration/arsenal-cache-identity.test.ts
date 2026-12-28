import { mkdir, mkdtemp, rm, writeFile, readFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createArsenalStorage } from '../../src/main/services/arsenal-storage';
import { createVisualCache } from '../../src/main/services/library-visual-cache';
const race = vi.hoisted(() => ({ file: '', active: '', fired: false }));
const identitySwap = vi.hoisted(() => ({ file: '', replacement: '' }));
// Windows cannot rename an open SQLite file. Let the real filesystem supply
// metadata for a different inode at the cache path instead, while retaining
// the real open SQLite handle so a stale read or write remains observable.
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, lstatSync: (file: Parameters<typeof fs.lstatSync>[0], options?: Parameters<typeof fs.lstatSync>[1]) =>
    fs.lstatSync(identitySwap.file && file === identitySwap.file ? identitySwap.replacement : file, options) };
});
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, lstat: async (file: string, options?: { bigint?: boolean }) => {
    const old = options?.bigint ? await fs.lstat(file, { bigint: true }) : await fs.lstat(file);
    if (race.file && file === race.file && !race.fired) {
      race.fired = true;
      await fs.rename(race.active, race.active + '-detached');
      await fs.mkdir(race.active);
      await fs.writeFile(path.join(race.active, '.panda-arsenal-cache.json'),
        await fs.readFile(path.join(race.active + '-detached', '.panda-arsenal-cache.json')));
      await fs.writeFile(file, 'UNRELATED DATA ON NEW ROOT');
    }
    return old;
  } };
});
it('does not remove a replacement cache root when detached after lstat', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'cache-review-')));
  try {
    const profile = path.join(root, 'profile');
    const drive = path.join(root, 'drive');
    await mkdir(profile); await mkdir(drive);
    let storage = await createArsenalStorage(profile);
    await storage.change({ directory: drive });
    storage = await createArsenalStorage(profile);
    const active = storage.active.directory;
    const file = path.join(active, 'desktop-library-index-v1.json');
    await writeFile(file, 'old cache');
    await storage.change({ clear: true });
    race.active = active; race.file = file;
    const reopened = await createArsenalStorage(profile);
    expect(race.fired).toBe(true);
    expect(await readFile(file, 'utf8')).toBe('UNRELATED DATA ON NEW ROOT');
    expect(reopened.status().clearPending).toBe(true);
  } finally { race.file = ''; await rm(root, { recursive: true, force: true }); }
});
it('does not write an open cache after its path resolves to a replacement identity', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'cache-review-db-')));
  const cache = createVisualCache(root);
  try {
    const file = path.join(root, 'desktop-library-visual-v1.sqlite');
    const entry = cache.entry('one', 'v1', 'color', 'full', null);
    entry.write(Float32Array.of(1,2));
    expect(entry.read(2)).toEqual(Float32Array.of(1,2));
    const oldBytes = await readFile(file);
    const replacement = file + '.replacement';
    await writeFile(replacement, 'replacement');
    identitySwap.file = file; identitySwap.replacement = replacement;
    expect(entry.read(2)).toBeUndefined();
    entry.write(Float32Array.of(3,4));
    cache.entry('two', 'v2', 'color', 'full', null).write(Float32Array.of(2,3));
    expect(await readFile(file)).toEqual(oldBytes);
    expect(await readFile(replacement, 'utf8')).toBe('replacement');
  } finally { identitySwap.file = ''; cache.close(); await rm(root, { recursive: true, force: true }); }
});

it('does not read or mutate a retained symbol database after its path identity changes', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'cache-review-symbols-')));
  const { createLibrarySymbolIndex } = await import('../../src/main/ipc/desktop-library-symbol-index');
  const index = createLibrarySymbolIndex(root);
  try {
    const file = path.join(root, 'desktop-library-symbols-v1.sqlite');
    const rows = [{ libraryItemName: 'actor', scene: 'main', sceneIndex: 1, layer: 'actor', frame: 1, occurrences: 1 }];
    const entry = index.entry('one', 'v1', false);
    entry.write(rows);
    expect(entry.read()).toEqual(rows);
    const oldBytes = await readFile(file);
    const replacement = file + '.replacement';
    await writeFile(replacement, 'replacement');
    identitySwap.file = file; identitySwap.replacement = replacement;
    expect(entry.read()).toBeUndefined();
    entry.write([{ ...rows[0]!, libraryItemName: 'changed' }]);
    entry.saveCodes('different');
    expect(await readFile(file)).toEqual(oldBytes);
    expect(await readFile(replacement, 'utf8')).toBe('replacement');
  } finally { identitySwap.file = ''; index.close(); await rm(root, { recursive: true, force: true }); }
});
