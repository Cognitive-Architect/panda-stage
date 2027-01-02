import { mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import * as source from '../../src/main/services/selected-source-version';
import { LayerService } from '../../src/domain';
import { cleanClosedStructures } from '../../src/main/services/project-structure-cleanup';
import { ProjectService } from '../../src/main/services/ProjectService';
import { buildSourceGraphicFixture, placeGraphicLayer, SOURCE_CIRCLE_PATH } from '../helpers/nativeGraphicProject';

it('collects only witnessed retired structures after closing and settling a project', async () => {
  // Win32 TEMP may use an 8.3 ancestor. Cleanup uses canonical paths;
  // make the simulated metadata collision target that exact identity.
  const parent = await realpath(await mkdtemp(path.join(os.tmpdir(), 'closed-structures-')));
  const root = path.join(parent, 'graphic.pandastage');
  try {
    const service = new ProjectService({ structureFiles: true });
    const { project: { id }, projectFilePath } = await service.create(root, { name: '画格' });
    const { project, shotId, definitionId } = buildSourceGraphicFixture();
    project.id = id;
    const a = placeGraphicLayer(project, shotId, definitionId);
    const moved = new LayerService().updateFlaGraphicInstanceTransform(a.project, shotId, a.layerId, 0,
      [...SOURCE_CIRCLE_PATH], { a: 1, b: 0, c: 0, d: 1, tx: 30, ty: 5 });
    const directory = path.join(root, 'structures');
    await service.save(root, a.project, 1);
    const live = await readdir(directory);
    await service.save(root, moved, 2);
    const orphan = (await readdir(directory)).filter(file => !live.includes(file));
    expect(orphan).toHaveLength(1);
    await service.save(root, a.project, 3);
    const original = await readFile(projectFilePath);
    const foreign = 'a'.repeat(64) + '.json';
    await writeFile(path.join(directory, foreign), 'unknown', { flag: 'wx' });
    let idle = false;
    const clean = (confirm: (count: number) => Promise<boolean>) =>
      cleanClosedStructures(service, root, id, () => idle, confirm);
    await expect(clean(async () => true)).rejects.toThrow();
    idle = true;
    const draft = path.join(root, 'recovery', 'named-version.json');
    await writeFile(draft, JSON.stringify(moved));
    await expect(clean(async () => true)).rejects.toThrow();
    await rename(draft, path.join(parent, 'archived'));
    await expect(clean(async () => { idle = false; return true; })).rejects.toThrow();
    idle = true;
    expect(await clean(async () => false)).toBe(0);
    await expect(clean(async () => { await writeFile(projectFilePath, '{}'); return true; })).rejects.toThrow();
    await writeFile(projectFilePath, original);
    expect(await readdir(directory)).toContain(orphan[0]);
    // Same-size writes can preserve the apparent Windows file version.
    const swapped = original.toString().replace(live[0]!.slice(0, 64), orphan[0]!.slice(0, 64));
    expect(Buffer.byteLength(swapped)).toBe(original.length);
    expect(swapped).not.toBe(original.toString());
    const matches = source.matchesSelectedSourceSync;
    const probe = vi.spyOn(source, 'matchesSelectedSourceSync').mockImplementation((file, ...args) =>
      file === projectFilePath || matches(file, ...args));
    try {
      await expect(clean(async () => { await writeFile(projectFilePath, swapped); return true; })).rejects.toThrow();
      expect(await readdir(directory)).toContain(orphan[0]);
    } finally { probe.mockRestore(); await writeFile(projectFilePath, original); }
    expect(await clean(async count => count === 1)).toBe(1);
    expect((await readdir(directory)).sort()).toEqual([...live, foreign].sort());
    expect((await service.openReadOnly(root)).project.shots).toEqual(a.project.shots);
    await service.save(root, moved, 4);
    const replacement = path.join(directory, orphan[0]!);
    await service.save(root, a.project, 5);
    expect(await clean(async () => {
      await rename(replacement, path.join(parent, 'replaced'));
      await writeFile(replacement, 'foreign');
      return true;
    })).toBe(0);
    expect(await readFile(replacement, 'utf8')).toBe('foreign');
    await rename(replacement, path.join(parent, 'foreign'));
    await service.save(root, moved, 6);
    await service.save(root, a.project, 7);
    const changed = Buffer.alloc((await readFile(replacement)).length, 32);
    const unchanged = vi.spyOn(source, 'matchesSelectedSourceSync').mockImplementation((file, ...args) =>
      file === replacement || matches(file, ...args));
    try {
      const mutateInConfirmation = vi.fn(async () => { await writeFile(replacement, changed); return true; });
      await expect(clean(mutateInConfirmation)).rejects.toThrow();
      expect(mutateInConfirmation).toHaveBeenCalledOnce();
      expect(unchanged.mock.calls.some(([file]) => file === replacement)).toBe(true);
      expect(await readFile(replacement)).toEqual(changed);
    } finally { unchanged.mockRestore(); }
  } finally { await rm(parent, { force: true, recursive: true }); }
});
