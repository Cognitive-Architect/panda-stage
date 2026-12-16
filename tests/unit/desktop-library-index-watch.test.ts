import { mkdtemp, mkdir, rm, rename, writeFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createDesktopLibraryDirectoryIndex } from '../../src/main/ipc/desktop-automation-library-index';

vi.mock('../../src/main/services/selected-source-version', async importOriginal => {
  const original = await importOriginal<typeof import('../../src/main/services/selected-source-version')>();
  return {
    ...original,
    // Emulate directories whose metadata resolution aliases rapid renames.
    // The source files and the watcher still use the real filesystem.
    selectedSourceVersion: (stats: Parameters<typeof original.selectedSourceVersion>[0]) =>
      stats.isDirectory() ? 'coarse-directory-metadata' : original.selectedSourceVersion(stats),
  };
});

it('invalidates the exact warm external listing on a real rename even with aliased metadata', async () => {
  const tempPath = await mkdtemp(path.join(tmpdir(), 'panda-library-watch-'));
  const temp = await realpath(tempPath);
  const root = path.join(temp, '素材');
  const outside = path.join(temp, '其他目录');
  const userData = path.join(temp, 'app data');
  const index = createDesktopLibraryDirectoryIndex(userData);
  try {
    await Promise.all([mkdir(root), mkdir(outside), mkdir(userData)]);
    await Promise.all([writeFile(path.join(root, '旧.FLA'), 'owned'), writeFile(path.join(outside, '外部.FLA'), 'outside')]);
    const first = await index.read(root, root);
    expect(first).toEqual([{ name: '旧.FLA', directory: false }]);
    expect(await index.read(root, root)).toBe(first);
    await expect(index.read(root, outside)).rejects.toThrow('escapes root');
    await rename(path.join(root, '旧.FLA'), path.join(root, '新.FLA'));
    await expect.poll(() => index.read(root, root)).toEqual([{ name: '新.FLA', directory: false }]);
  } finally {
    index.close();
    await rm(temp, { recursive: true, force: true });
  }
});
