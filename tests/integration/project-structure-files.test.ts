import { randomUUID } from 'node:crypto';
import { characterActionGraphicFixture } from '../helpers/characterActionGraphicFixture';
import { PortableProjectHandoffActionSchema } from '../../src/shared/desktop-automation-api';
import { resolveExportScope } from '../../src/shared/export-types';
import { separateProject } from '../../src/main/services/project-structure-files';
import { RecoveryService } from '../../src/main/services/RecoveryService';
import { sealPortableProject, publishPortableProjectSeal } from '../../src/main/services/portable-project-seal';
import { evaluateExportPreparationSupport } from '../../src/domain/export-preparation';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as portable from '../../src/main/services/portable-project-seal';
import * as volume from '../../src/main/services/windows-volume';
import { ProjectSnapshotEncoder } from '../../src/main/services/project-snapshot-encoder';
import { encodeProjectFile } from '../../src/main/services/project-structure-files';
import { expect, it, vi } from 'vitest';
import { LayerService, ProjectSchema, ShotService, isFlaGraphicDefinition } from '../../src/domain';
import { ProjectService } from '../../src/main/services/ProjectService';
import { buildSourceGraphicFixture, placeGraphicLayer, SOURCE_CIRCLE_PATH } from '../helpers/nativeGraphicProject';

it('only reuses structure bytes on a trusted reopen or tracked save while the volume confirms the file', async () => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'structure-proof-'));
  const root = path.join(parent, 'proof.pandastage');
  const journal = vi.spyOn(volume, 'localImageJournalVersion').mockResolvedValue('v1');
  const reads = vi.spyOn(portable, 'readPortableFile');
  try {
    const service = new ProjectService({ structureFiles: true });
    const created = await service.create(root, { name: 'Shape' });
    const { project } = buildSourceGraphicFixture();
    await service.save(root, { ...project, id: created.project.id }, 1);
    const saved = (await service.open(root)).project;
    reads.mockClear();
    expect((await service.open(root)).project).toEqual(saved);
    expect(reads).not.toHaveBeenCalled();
    const encoder = new ProjectSnapshotEncoder();
    await encodeProjectFile(root, saved, undefined, encoder);
    reads.mockClear();
    await encodeProjectFile(root, { ...saved, name: 'Next' }, undefined, encoder);
    expect(reads).not.toHaveBeenCalled();
    journal.mockResolvedValue('v2');
    await encodeProjectFile(root, saved, undefined, encoder);
    expect(reads).toHaveBeenCalled();
    journal.mockResolvedValue(undefined);
    reads.mockClear();
    await service.open(root);
    expect(reads).toHaveBeenCalled();
    const dir = path.join(root, 'structures');
    const file = path.join(dir, (await readdir(dir))[0]!);
    await writeFile(file, Buffer.alloc((await readFile(file)).length));
    await expect(encodeProjectFile(root, saved, undefined, encoder)).rejects.toThrow();
  } finally {
    journal.mockRestore();
    reads.mockRestore();
    await rm(parent, { force: true, recursive: true });
  }
});

it('round trips a media-free imported vector frame and changes only one placed instance', async () => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'structure-save-'));
  const root = path.join(parent, 'graphic.pandastage');
  try {
    const service = new ProjectService({ structureFiles: true });
    const { projectFilePath, project: created } = await service.create(root, { name: '画格' });
    const { project, shotId, definitionId } = buildSourceGraphicFixture();
    project.id = created.id;
    const graphic = project.animations[0]!;
    if (!isFlaGraphicDefinition(graphic)) throw Error();
    const frame = graphic.frames[0]!;
    delete frame.assetId;
    delete frame.sha256;
    expect(ProjectSchema.safeParse(project).success).toBe(false);
    frame.drawMode = 'structure';
    const nodes = graphic.structure!.frames[0]!.layers[0]!.nodes;
    nodes.splice(2);
    for (const node of nodes) if (node.type === 'opaque') {
      node.authored = 'native';
      delete node.fallbackAssetId;
    }
    expect(ProjectSchema.safeParse({ ...project, animations: [{ ...graphic, structure: undefined }] }).success).toBe(false);
    const a = placeGraphicLayer(ProjectSchema.parse(project), shotId, definitionId);
    const b = placeGraphicLayer(a.project, shotId, definitionId);
    await service.save(root, b.project, 1);
    const directory = path.join(root, 'structures');
    const first = await readdir(directory);
    expect(first).toHaveLength(2);
    const reopened = await new ProjectService().open(root);
    expect(reopened.project.animations).toEqual(project.animations);
    const moved = new LayerService().updateFlaGraphicInstanceTransform(reopened.project, shotId, a.layerId, 0,
      [...SOURCE_CIRCLE_PATH], { a: 1, b: 0, c: 0, d: 1, tx: 30, ty: 5 });
    await new ProjectService().save(root, moved, 2);
    expect((await readdir(directory)).filter(file => !first.includes(file))).toHaveLength(1);
    const manifest = JSON.parse(await readFile(projectFilePath, 'utf8'));
    expect(manifest.animations[0].structure.frames).toBeUndefined();
    expect(manifest.animations[0].frames[0]).not.toHaveProperty('assetId');
    const layers = (await service.open(root)).project.shots[0]!.layers;
    expect(layers.find(l => l.id === a.layerId)!.flaGraphicInstanceTransformOverrides).toBeDefined();
    expect(layers.find(l => l.id === b.layerId)!.flaGraphicInstanceTransformOverrides).toBeUndefined();
    const file = path.join(directory, first[0]!);
    await rename(file, file + '.old');
    await writeFile(file, 'malformed');
    await expect(service.open(root)).rejects.toThrow();
    await rename(file + '.old', file);
    manifest.structureFiles.dependencies[0].sha256 = '../outside';
    await writeFile(projectFilePath, JSON.stringify(manifest));
    await expect(service.open(root)).rejects.toThrow();
  } finally { await rm(parent, { force: true, recursive: true }); }
});

it('seals an independent graphic copy, isolates a missing dependency and finds a matching recovery before degrading', async () => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'structure-copy-'));
  const root = path.join(parent, 'source.pandastage');
  const projects = new ProjectService({ structureFiles: true });
  try {
    const { project } = await projects.create(root, { name: 'Source' });
    const graphic = buildSourceGraphicFixture().project.animations[0]!;
    if (!isFlaGraphicDefinition(graphic)) throw Error();
    const frame = graphic.frames[0]!;
    delete frame.assetId;
    delete frame.sha256;
    frame.drawMode = 'structure';
    const nodes = graphic.structure!.frames[0]!.layers[0]!.nodes;
    nodes.splice(2);
    for (const node of nodes) if (node.type === 'opaque') {
      node.authored = 'native';
      delete node.fallbackAssetId;
    }
    const shots = new ShotService();
    const first = shots.create({ ...project, animations: [graphic] }, { name: 'First', durationMs: 1000 });
    const prepared = shots.create(first, { name: 'Other', durationMs: 1000 });
    const placed = placeGraphicLayer(prepared, first.shots[0]!.id, graphic.id);
    const draft = new LayerService().updateFlaGraphicInstanceTransform(placed.project, first.shots[0]!.id, placed.layerId, 0,
      [...SOURCE_CIRCLE_PATH], { a: 1, b: 0, c: 0, d: 1, tx: 24, ty: -3 });
    const saved = (await projects.save(root, draft, 1)).project;
    const request = { projectRoot: root, parentDirectory: parent, projectName: 'Copy', project: saved, revision: 1, openInstanceId: 1 };
    const copy = await projects.saveAsCopy(request, () => undefined);
    expect(copy.project.id).not.toBe(project.id);
    const seal = await sealPortableProject(copy.projectRoot, copy.project, root, saved, 1, undefined, true);
    const packagePath = await publishPortableProjectSeal(copy.projectRoot, seal);
    const remote = path.join(parent, 'remote');
    await mkdir(remote);
    const chunks: Buffer[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const part: Awaited<ReturnType<ProjectService['readPortableCopyChunk']>> = await projects.readPortableCopyChunk({ packagePath, sha256: seal.sha256, byteOffset: offset, byteLimit: 2048 });
      chunks.push(Buffer.from(part.chunkBase64, 'base64'));
      offset = part.nextOffset;
    }
    const transferred = path.join(remote, 'seal.json');
    await writeFile(transferred, Buffer.concat(chunks));
    expect(await readdir(remote)).toEqual(['seal.json']);
    const requestCopy = { packagePath: transferred, sha256: seal.sha256,
      parentDirectory: parent, projectName: 'Arrived', allowMissing: false };
    expect(PortableProjectHandoffActionSchema.parse({ kind: 'receive', ...requestCopy })).toMatchObject({ allowMissing: false });
    await expect(projects.receivePortableCopy(requestCopy)).rejects.toThrow();
    const page = (await projects.inspectPortableCopy(packagePath, seal.sha256)).managedManifest!;
    expect(page.assets).toHaveLength(0);
    expect(page.structures).toHaveLength(3);
    await mkdir(path.join(remote, 'structures'));
    for (const member of page.structures!) {
      const ranges: Buffer[] = [];
      let start: number | null = 0;
      while (start !== null) {
        const part: Awaited<ReturnType<ProjectService['readPortableAssetChunk']>> = await projects.readPortableAssetChunk({ packagePath, sha256: seal.sha256,
          assetId: member.sha256, byteOffset: start, byteLimit: 2048 });
        ranges.push(Buffer.from(part.chunkBase64, 'base64'));
        start = part.nextOffset;
      }
      const memberPath = path.join(remote, 'structures', member.sha256 + '.json');
      await writeFile(memberPath, Buffer.concat(ranges));
    }
    await expect(projects.readPortableAssetChunk({ packagePath, sha256: seal.sha256, assetId: 'a'.repeat(64) })).rejects.toThrow();
    const firstMember = path.join(remote, 'structures', page.structures![0]!.sha256 + '.json');
    const original = await readFile(firstMember);
    await rm(firstMember);
    const recoveryRequest = { ...requestCopy, projectName: 'Recovered', allowMissing: true };
    await expect(projects.receivePortableCopy(requestCopy)).rejects.toThrow();
    const incomplete = { missingManagedFiles: 1, dependencyState: 'missing-until-explicitly-restored' };
    const inspection = await projects.inspectPortableCopy(transferred, seal.sha256);
    expect(inspection).toMatchObject(incomplete);
    expect(inspection.managedManifest!.structures![0]).toMatchObject({ missing: true });
    const recovery = await projects.receivePortableCopy(recoveryRequest);
    expect(recovery).toMatchObject(incomplete);
    const draftRoot = recovery.projectRoot;
    const targetRequest = { projectRoot: draftRoot, projectId: recovery.projectId, sha256: seal.sha256 };
    const lookup = await projects.inspectReceivedPortableCopy(targetRequest);
    expect(lookup.managedDependencies?.structures?.[0]).toMatchObject({ missing: true, location: expect.stringContaining('First') });
    const local = (await projects.open(draftRoot)).project;
    const issuesBefore = evaluateExportPreparationSupport(local, 'static', { imagesOnly: true });
    expect(issuesBefore.some(row => row.location.includes('First'))).toBe(true);
    expect(issuesBefore.some(row => row.location.includes('Other'))).toBe(false);
    const edited = (await projects.save(draftRoot, { ...local, name: 'Edited' }, 1)).project;
    const forwarded = await projects.saveAsCopy({ ...request, projectRoot: draftRoot, project: edited, projectName: 'Forward' }, () => undefined);
    const sealAgain = (recoveryCopy: boolean) => sealPortableProject(forwarded.projectRoot, forwarded.project,
      draftRoot, edited, 1, undefined, true, recoveryCopy);
    await expect(sealAgain(false)).rejects.toThrow();
    const partialSeal = await sealAgain(true);
    const partialPath = await publishPortableProjectSeal(forwarded.projectRoot, partialSeal);
    expect(await projects.inspectPortableCopy(partialPath, partialSeal.sha256)).toMatchObject(incomplete);
    const restoreService = new ProjectService({ structureFiles: true, canRestorePortableDependency: () => true });
    const restore = { ...targetRequest, assetId: page.structures![0]!.sha256, assetFile: path.join(root, 'structures', path.basename(firstMember)) };
    await expect(restoreService.restorePortableDependency({ ...restore, assetFile: transferred })).rejects.toThrow();
    await restoreService.restorePortableDependency(restore);
    const afterRestore = await projects.inspectReceivedPortableCopy(targetRequest);
    expect(afterRestore.managedDependencies?.structures?.[0]?.missing).toBeUndefined();
    const relinkedReceipt = (await projects.open(draftRoot)).project;
    expect(relinkedReceipt.animations).toEqual(saved.animations);
    expect(relinkedReceipt.shots).toEqual(saved.shots);
    await writeFile(firstMember, Buffer.alloc(original.length));
    await expect(projects.receivePortableCopy({ ...recoveryRequest, projectName: 'Bad' })).rejects.toThrow();
    await expect(projects.receivePortableCopy(requestCopy)).rejects.toThrow();
    await writeFile(firstMember, original);
    await expect(projects.receivePortableCopy({ ...requestCopy, sha256: '0'.repeat(64) })).rejects.toThrow();
    const complete = { missingManagedFiles: 0, dependencyState: 'sealed-assets-present' };
    expect(await projects.inspectPortableCopy(transferred, seal.sha256)).toMatchObject(complete);
    const received = await projects.receivePortableCopy(requestCopy);
    expect(received).toMatchObject(complete);
    const target = received.projectRoot;
    const arrived = (await new ProjectService().open(target)).project;
    expect(arrived.id).not.toBe(copy.project.id);
    expect(arrived.shots).toEqual(saved.shots);
    expect(arrived.animations).toEqual(saved.animations);
    const directory = path.join(target, 'structures');
    const copiedDirectory = path.join(directory, '..', 'original-structures');
    // A relocated or malformed dependency directory is not a known missing file.
    // It must fail closed, never enter the local-recovery or missing-file path.
    await new RecoveryService().writeRecovery(target, arrived);
    await rename(directory, copiedDirectory);
    // Prove the backup is complete: if a malformed directory were mistaken
    // for a missing directory, the reader would otherwise reopen this project.
    expect((await projects.open(target)).project).toEqual(arrived);
    await writeFile(directory, 'not a directory');
    await expect(projects.open(target)).rejects.toThrow();
    await rm(directory);
    await symlink(copiedDirectory, directory, 'junction');
    await expect(projects.open(target)).rejects.toThrow();
    await rm(directory);
    await rename(copiedDirectory, directory);
    expect((await projects.open(target)).project).toEqual(arrived);
    await rm(path.join(target, 'recovery'), { recursive: true, force: true });
    const manifest = JSON.parse(await readFile(path.join(target, 'project.json'), 'utf8'));
    const dep = manifest.structureFiles.dependencies.find((item: { type: string }) => item.type === 'structure');
    const file = path.join(target, 'structures', dep.sha256 + '.json');
    const override = manifest.structureFiles.dependencies.find((item: { type: string }) => item.type === 'flaGraphicInstanceTransformOverrides');
    const overrideFile = path.join(directory, override.sha256 + '.json');
    await rename(overrideFile, overrideFile + '.bak');
    // Unrecoverable per-instance overrides must not become silent default geometry.
    // Recovery from an exact retained snapshot preserves the original edit.
    const partial = (await projects.open(target)).project;
    const affected = partial.shots[0]!.layers.find(layer => layer.id === placed.layerId)!;
    expect(affected.missingOverrideFiles).toEqual([override]);
    expect(() => new LayerService().updateFlaGraphicInstanceTransform(partial, first.shots[0]!.id, placed.layerId, 0,
      [...SOURCE_CIRCLE_PATH], { a: 1, b: 0, c: 0, d: 1, tx: 17, ty: -3 })).toThrow(override.sha256);
    expect(evaluateExportPreparationSupport(partial, 'static', { imagesOnly: true })
      .some(row => row.location.includes('First') && row.nextStep.includes(override.sha256))).toBe(true);
    expect(evaluateExportPreparationSupport({ ...partial, shots: partial.shots.slice(1) }, 'static', { imagesOnly: true })
      .some(row => row.problem.includes('缺少元件覆写'))).toBe(false);
    const other = placeGraphicLayer(partial, partial.shots[1]!.id, graphic.id);
    const changed = new LayerService().updateFlaGraphicInstanceTransform(other.project, partial.shots[1]!.id, other.layerId, 0,
      [...SOURCE_CIRCLE_PATH], { a: 1, b: 0, c: 0, d: 1, tx: 19, ty: -3 });
    // An independently authored identical adjustment can supply the exact
    // missing bytes in either traversal order, without two manifest entries.
    const identical = new LayerService().updateFlaGraphicInstanceTransform(other.project, partial.shots[1]!.id, other.layerId, 0,
      [...SOURCE_CIRCLE_PATH], { a: 1, b: 0, c: 0, d: 1, tx: 24, ty: -3 });
    for (const order of [identical.shots, [...identical.shots].reverse()]) {
      const packed = separateProject({ ...identical, shots: order });
      expect(packed.manifest.structureFiles.dependencies.filter(dep => dep.sha256 === override.sha256)).toHaveLength(1);
      expect(packed.files.get(override.sha256)?.materialize()).toEqual(await readFile(overrideFile + '.bak'));
    }
    await projects.save(target, changed, 2);
    expect((await projects.open(target)).project.shots).toEqual(changed.shots);
    await rename(overrideFile + '.bak', overrideFile);
    const restored = (await projects.open(target)).project;
    expect(restored.shots[0]).toEqual(arrived.shots[0]);
    expect(restored.shots[1]).toEqual(changed.shots[1]);
    await projects.save(target, arrived, 3);
    await new RecoveryService().writeRecovery(target, arrived);
    await rename(overrideFile, overrideFile + '.bak');
    expect((await projects.open(target)).project).toEqual(arrived);
    const history = path.join(target, 'recovery');
    const snapshot = (await readdir(history)).find(name => name.endsWith('.recovery.json'))!;
    await rename(path.join(history, snapshot), path.join(history, '.' + snapshot + '.' + randomUUID() + '.checkpoint'));
    expect((await projects.open(target)).project).toEqual(arrived);
    await rename(overrideFile + '.bak', overrideFile);
    // Remove the recovery candidate so the subsequent missing-structure scenario is real.
    await rm(path.join(target, 'recovery'), { recursive: true, force: true });
    await rename(file, file + '.bak');
    const missing = (await projects.open(target)).project;
    expect(missing.animations[0]).toMatchObject({ missingStructureFile: dep });
    const issues = evaluateExportPreparationSupport(missing, 'static', { imagesOnly: true });
    expect(issues.some(row => row.problem.includes('缺少元件结构') && row.location.includes('First'))).toBe(true);
    const unrelated = { ...missing, shots: missing.shots.slice(1) };
    expect(evaluateExportPreparationSupport(unrelated, 'static', { imagesOnly: true })
      .some(row => row.problem.includes('缺少元件结构'))).toBe(false);
    await projects.save(target, { ...missing, name: 'Local' }, 2);
    expect((await projects.open(target)).project.animations[0]).toMatchObject({ missingStructureFile: dep });
    await rename(file + '.bak', file);
    const repaired = (await projects.open(target)).project;
    expect(repaired.name).toBe('Local');
    expect(repaired.animations).toEqual(saved.animations);
    await new RecoveryService().writeRecovery(target, repaired);
    await rename(file, file + '.bak');
    const recovered = (await projects.open(target)).project;
    expect(recovered.animations).toEqual(saved.animations);
    await projects.save(target, recovered, 3);
    expect(await readFile(file)).toEqual(await readFile(file + '.bak'));
    expect((await projects.open(root)).project).toEqual(saved);
  } finally { await rm(parent, { force: true, recursive: true }); }
});

it('does not block another action of the same character, or a selected range outside the missing action', async () => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'structure-action-'));
  const root = path.join(parent, 'actions.pandastage');
  try {
    const projects = new ProjectService({ structureFiles: true });
    const { project, projectFilePath } = await projects.create(root, { name: 'Actions' });
    const original = characterActionGraphicFixture();
    original.id = project.id;
    const a = original.animations[0]!;
    if (!isFlaGraphicDefinition(a) || !a.structure) throw Error();
    const b = structuredClone(a);
    b.name = 'Other graphic';
    b.id = randomUUID();
    b.frames[0]!.drawMode = 'structure';
    delete b.frames[0]!.assetId;
    delete b.frames[0]!.sha256;
    b.structure!.frames[0]!.layers[0]!.name = 'Other arm';
    original.animations.push(b);
    const actionId = randomUUID();
    original.characters[0]!.actions!.push({ id: actionId, name: 'Other action', animationId: b.id,
      placement: { offsetX: 0, offsetY: 0, scale: 1 } });
    const withB = new ShotService().duplicate(original, original.shots[0]!.id);
    for (const event of withB.shots[1]!.timelineEvents) if (event.type === 'character-action') event.actionId = actionId;
    await projects.save(root, withB, 1);
    const manifest = JSON.parse(await readFile(projectFilePath, 'utf8'));
    const dep = manifest.structureFiles.dependencies[manifest.animations[0].structure.structureFile];
    const file = path.join(root, 'structures', dep.sha256 + '.json');
    await rename(file, file + '.bak');
    const missing = (await projects.open(root)).project;
    const check = (shot: typeof missing.shots[number], startMs = 0, endMs = shot.durationMs) => {
      const selection = { ...missing, shots: [shot] };
      const scope = resolveExportScope(selection, { kind: 'range', startMs, endMs });
      return evaluateExportPreparationSupport(selection, 'static', { imagesOnly: true, scope })
        .some(row => row.problem.includes('缺少元件结构'));
    };
    expect(check(missing.shots[0]!)).toBe(true);
    expect(check(missing.shots[1]!)).toBe(false);
    expect(check(missing.shots[0]!, 0, 250)).toBe(false);
    expect(check(missing.shots[0]!, 300, 400)).toBe(true);
  } finally { await rm(parent, { force: true, recursive: true }); }
});

it('reuses immutable drawing identities across shot edits but rechecks disk and recreates a lost file', async () => {
  const { ProjectSnapshotEncoder } = await import('../../src/main/services/project-snapshot-encoder');
  const { encodeProjectFile, hydrateProjectFile } = await import('../../src/main/services/project-structure-files');
  const root = await mkdtemp(path.join(os.tmpdir(), 'structure-reuse-'));
  try {
    const encoder = new ProjectSnapshotEncoder();
    const { project } = buildSourceGraphicFixture();
    const first = JSON.parse(await encodeProjectFile(root, project, undefined, encoder));
    const file = path.join(root, 'structures', first.structureFiles.dependencies[0].sha256 + '.json');
    const original = await readFile(file);
    const next = { ...project, shots: project.shots.map(shot => ({ ...shot, name: '改名' })) };
    const save = () => encodeProjectFile(root, next, undefined, encoder);
    const second = JSON.parse(await save());
    expect(second.structureFiles).toEqual(first.structureFiles);
    expect(await hydrateProjectFile(root, second)).toEqual(next);
    await writeFile(file, Buffer.alloc(original.length));
    await expect(save()).rejects.toThrow();
    await rm(file);
    expect(JSON.parse(await save())).toEqual(second);
    expect(await readFile(file)).toEqual(original);
  } finally { await rm(root, { recursive: true, force: true }); }
});
