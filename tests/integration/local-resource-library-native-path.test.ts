import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { LocalResourceLibraryService } from '../../src/main/services/LocalResourceLibraryService';
import { ProjectService } from '../../src/main/services/ProjectService';
import * as windowsVolume from '../../src/main/services/windows-volume';
import { ProjectFileSystemService } from '../../src/main/services/ProjectFileSystemService';

const hooks = vi.hoisted(() => ({ alias: '', nativeCalls: [] as string[] }));
// The synchronous JS resolver can preserve a short-name component which
// the native (and async native) resolver expands on Windows. Keep a real
// directory alias and real stat/read behavior, and reproduce only that
// spelling disagreement independent of the test host's 8.3-name settings.
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const portable = ((file: Parameters<typeof actual.realpathSync>[0], options?: unknown) => {
    if (String(file) === hooks.alias) return hooks.alias;
    return actual.realpathSync(file, options as never);
  }) as typeof actual.realpathSync;
  portable.native = ((...args: Parameters<typeof actual.realpathSync.native>) => {
    hooks.nativeCalls.push(String(args[0]));
    return actual.realpathSync.native(...args);
  }) as typeof actual.realpathSync.native;
  return { ...actual, realpathSync: portable };
});

it('accepts a native canonical alias of a library but rejects redirecting it during the catalog read', async () => {
  const folder = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-library-native-path-')));
  try {
    const source = path.join(folder, 'canonical library'), replacement = path.join(folder, 'other library');
    const alias = hooks.alias = path.join(folder, 'short-alias');
    const entry = { id: randomUUID(), kind: 'image', name: '手势', category: '', tags: [], favorite: false,
      sourceProjectId: randomUUID(), definitionId: randomUUID(), versions: [{ id: randomUUID(), publishedAt: new Date().toISOString() }] };
    for (const directory of [source, replacement]) {
      await mkdir(path.join(directory, '.panda-resources'), { recursive: true });
      await writeFile(path.join(directory, '.panda-resources', 'project.json'), JSON.stringify({
        format: 'panda-resource-library-v1', entries: directory === source ? [entry] : [{ ...entry, retired: true }],
      }));
    }
    await symlink(source, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const files = new ProjectFileSystemService();
    const library = new LocalResourceLibraryService(new ProjectService(), files);
    expect(await library.list(alias)).toEqual([entry]);
    expect(hooks.nativeCalls).not.toContain(path.join(source, '.panda-resources', 'project.json'));
    const original = files.readProjectFile.bind(files);
    const probe = vi.spyOn(files, 'readProjectFile').mockImplementationOnce(async root => {
      const bytes = await original(root);
      await unlink(alias);
      await symlink(replacement, alias, process.platform === 'win32' ? 'junction' : 'dir');
      return bytes;
    });
    await expect(library.list(alias)).rejects.toThrow('制作成果位置不可用');
    expect(probe).toHaveBeenCalled();
    expect(await library.list(alias, { includeRetired: true })).toEqual([{ ...entry, retired: true }]);
    // A moved catalog must be confirmed local before its leaf is read.
    // The synchronous guard may inspect metadata / canonical parent, but
    // must not resolve the cloud leaf itself in order to determine identity.
    const availability = vi.spyOn(windowsVolume, 'queryWindowsFileAvailability').mockResolvedValue('cloud-only');
    const movedFiles = new ProjectFileSystemService();
    const readMoved = vi.spyOn(movedFiles, 'readProjectFile');
    const moved = new LocalResourceLibraryService(new ProjectService(), movedFiles, undefined, undefined, undefined,
      directory => directory === source ? replacement : directory);
    hooks.nativeCalls.length = 0;
    try {
      await expect(moved.list(source, { includeRetired: true })).rejects.toThrow('制作成果位置不可用');
      expect(availability).toHaveBeenCalledWith(path.join(replacement, '.panda-resources', 'project.json'));
      expect(readMoved).not.toHaveBeenCalled();
      expect(hooks.nativeCalls).not.toContain(path.join(replacement, '.panda-resources', 'project.json'));
      availability.mockResolvedValue('local');
      expect(await moved.list(source, { includeRetired: true })).toEqual([{ ...entry, retired: true }]);
      expect(hooks.nativeCalls).not.toContain(path.join(replacement, '.panda-resources', 'project.json'));
    } finally { availability.mockRestore(); }
  } finally {
    hooks.alias = ''; hooks.nativeCalls.length = 0;
    await rm(folder, { recursive: true, force: true });
  }
});
