import { mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import * as source from '../../src/main/services/selected-source-version';
import { LayerService } from '../../src/domain';
import { ProductionCacheManager } from '../../src/main/services/ProductionCacheManager';
import { cleanClosedStructures, configureStructureProofs } from '../../src/main/services/project-structure-cleanup';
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

it('recognizes upgrade and episode receipts and reclaims only witnessed orphans across a cache restart', async () => {
  const parent = await realpath(await mkdtemp(path.join(os.tmpdir(), 'restart-clean-')));
  const protection = {
    isEncryptionAvailable: () => true,
    encryptStringAsync: async (value: string) => Buffer.from(value),
    decryptStringAsync: async (value: Buffer) => ({ result: value.toString(), shouldReEncrypt: false }),
  };
  const restart = () => configureStructureProofs(new ProductionCacheManager({
    rootDir: path.join(parent, 'cache'), allowTempDirForTests: true,
  }), protection);
  try {
    restart();
    const legacy = path.join(parent, 'old.pandastage');
    const { project, shotId, definitionId } = buildSourceGraphicFixture();
    const service = new ProjectService({ structureFiles: true });
    const created = await new ProjectService().create(legacy, { name: '旧稿' });
    project.id = created.project.id;
    for (const asset of project.assets) asset.relativePath = 'assets/' + path.basename(asset.relativePath);
    const a = placeGraphicLayer(project, shotId, definitionId);
    await writeFile(created.projectFilePath, JSON.stringify(a.project));
    const trial = await service.openReadOnly(legacy, undefined, true);
    const upgrade = new ProjectService({ getCurrentProjectSnapshot: () => ({ project: trial.project, revision: 1, openInstanceId: 1 }) });
    const { document: { projectRoot: root } } = await upgrade.upgradeProject({ editor: { revision: 1, openInstanceId: 1 },
      projectRoot: legacy, upgradeSourceVersion: trial.upgradeSourceVersion!, project: trial.project,
    });
    const moved = new LayerService().updateFlaGraphicInstanceTransform(trial.project, shotId, a.layerId, 0,
      [...SOURCE_CIRCLE_PATH], { a: 1, b: 0, c: 0, d: 1, tx: 30, ty: 5 });
    await service.save(root, moved, 1);
    await service.save(root, trial.project, 2);
    restart();
    const receipt = path.join(root, 'episode-receipt.json');
    const run = (yes: boolean) => cleanClosedStructures(service, root, project.id, () => true, async count => count === 1 && yes);
    await writeFile(receipt, '{}');
    await expect(run(true)).rejects.toThrow('回执');
    await writeFile(receipt, JSON.stringify({ projectId: project.id, hash: 'd'.repeat(64), shots: [], actors: [] }));
    // Even two upgrades of the same source have distinct destination proofs.
    const other = await upgrade.upgradeProject({ editor: { revision: 1, openInstanceId: 1 },
      projectRoot: legacy, projectName: '另一个新版', upgradeSourceVersion: trial.upgradeSourceVersion!, project: trial.project,
    });
    const marker = path.join(root, '.upgrade-source');
    const own = await readFile(marker);
    const foreign = await readFile(path.join(other.document.projectRoot, '.upgrade-source'));
    expect(foreign).not.toEqual(own);
    await writeFile(marker, foreign);
    await expect(run(true)).rejects.toThrow('升级回执');
    await writeFile(marker, own);
    await expect(cleanClosedStructures(service, root, project.id, () => true, async () => {
      await writeFile(marker, foreign); return true;
    })).rejects.toThrow('升级回执');
    await writeFile(marker, own);
    const snapshots: string[] = [];
    await cleanClosedStructures(service, root, project.id, () => true, async (_, snapshot) => {
      snapshots.push(snapshot); return false;
    });
    await writeFile(receipt, JSON.stringify({ projectId: project.id, hash: 'e'.repeat(64), shots: [], actors: [] }));
    await expect(cleanClosedStructures(service, root, project.id, () => true, async (_, snapshot) =>
      snapshots.includes(snapshot))).resolves.toBe(0);
    expect(snapshots).toHaveLength(1);
    await expect(run(true)).resolves.toBe(1);
    expect((await service.openReadOnly(root)).project.shots).toEqual(trial.project.shots);
  } finally {
    configureStructureProofs(undefined, protection);
    await rm(parent, { force: true, recursive: true });
  }
});
