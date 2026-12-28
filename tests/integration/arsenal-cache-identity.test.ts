import { mkdir, mkdtemp, rm, rename, writeFile, readFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createArsenalStorage } from '../../src/main/services/arsenal-storage';
import { createVisualCache } from '../../src/main/services/library-visual-cache';
const race = vi.hoisted(() => ({ file: '', active: '', fired: false }));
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
it('does not write a moved open cache after its path is replaced', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'cache-review-db-')));
  const cache = createVisualCache(root);
  try {
    const file = path.join(root, 'desktop-library-visual-v1.sqlite');
    const entry = cache.entry('one', 'v1', 'color', 'full', null);
    entry.write(Float32Array.of(1,2));
    await rename(file, file + '.old');
    const oldBytes = await readFile(file + '.old');
    await writeFile(file, 'replacement');
    expect(entry.read(2)).toBeUndefined();
    entry.write(Float32Array.of(3,4));
    cache.entry('two', 'v2', 'color', 'full', null).write(Float32Array.of(2,3));
    expect(await readFile(file + '.old')).toEqual(oldBytes);
  } finally { cache.close(); await rm(root, { recursive: true, force: true }); }
});

it('does not read or mutate a moved symbol database using a retained entry', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'cache-review-symbols-')));
  const { createLibrarySymbolIndex } = await import('../../src/main/ipc/desktop-library-symbol-index');
  const index = createLibrarySymbolIndex(root);
  try {
    const file = path.join(root, 'desktop-library-symbols-v1.sqlite');
    const rows = [{ libraryItemName: 'actor', scene: 'main', sceneIndex: 1, layer: 'actor', frame: 1, occurrences: 1 }];
    const entry = index.entry('one', 'v1', false);
    entry.write(rows);
    expect(entry.read()).toEqual(rows);
    await rename(file, file + '.old');
    const oldBytes = await readFile(file + '.old');
    await writeFile(file, 'replacement');
    expect(entry.read()).toBeUndefined();
    entry.write([{ ...rows[0]!, libraryItemName: 'changed' }]);
    entry.saveCodes('different');
    expect(await readFile(file + '.old')).toEqual(oldBytes);
    expect(await readFile(file, 'utf8')).toBe('replacement');
  } finally { index.close(); await rm(root, { recursive: true, force: true }); }
});
