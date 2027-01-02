import { DesktopAutomationSocketCommandSchema, DesktopRehearsalWorkbenchCommandSchema } from '../../src/shared/desktop-automation-api';
import { createHash, randomUUID } from 'node:crypto';
import { ProjectSchema, ShotService } from '../../src/domain';
import { buildProject } from './domain/testProject';
import { saveEditorialSequence } from '../../src/domain/services/EditorialSequenceService';
import { commitEditorialTransitionChoice, planEditorialTransitionChoice, discardEditorialTransitionReceipt } from '../../src/domain/services/EditorialTransitionChoiceService';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { mkdir, readFile, realpath, symlink, unlink, writeFile } from 'node:fs/promises';
import { planScriptPerformance } from '../../src/domain/scene/scriptPerformancePlanner';
import { captureGenesisScriptSource } from '../../src/domain/scene/genesisScriptUpdate';
import { capturePortableProductionProgress, createProductionRecoveryStore, productionRoot, type ProductionRecoveryJournal } from '../../src/main/ipc/desktop-automation-production-recovery';
import { ProductionScriptSchema } from '../../src/shared/structured-script-input';
import { createDesktopExportJobs } from '../../src/main/ipc/desktop-automation-export';
import { AutosaveService } from '../../src/main/services/AutosaveService';
import { RecoveryService } from '../../src/main/services/RecoveryService';
import { ExportPreparationService } from '../../src/main/services/ExportPreparationService';
import { sealPortableProject } from '../../src/main/services/portable-project-seal';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ProjectFileSystemService } from '../../src/main/services/ProjectFileSystemService';
import { ProjectService, type ProjectRevisionSnapshot } from '../../src/main/services/ProjectService';

const roots: string[] = [];

function workspace(): string {
  const parent = mkdtempSync(join(tmpdir(), 'panda-save-copy-'));
  roots.push(parent);
  return parent;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('ProjectService.saveAsCopy instance protection', () => {
  it('does not publish a copy when its optional actual asset verification fails', async () => {
    const parent = workspace(), root = join(parent, 'Episode.pandastage');
    const service = new ProjectService(), source = await service.create(root, { name: 'Episode' });
    await expect(service.saveAsCopy({ projectRoot: root, parentDirectory: parent, projectName: 'Checked Copy',
      project: source.project, revision: 0, openInstanceId: 1 }, () => undefined,
      async () => { throw Error('candidate media mismatch'); })).rejects.toThrow();
    expect(existsSync(join(parent, 'Checked Copy.pandastage'))).toBe(false);
    expect((await service.openReadOnly(root)).project).toEqual(source.project);
  });
  it('creates an independent copy for the matching open instance without changing the source', async () => {
    const parent = workspace();
    const source = join(parent, 'Episode.pandastage');
    let snapshot: ProjectRevisionSnapshot | null = null;
    const service = new ProjectService({ getCurrentProjectSnapshot: () => snapshot });
    const created = await service.create(source, { name: 'Episode' });
    snapshot = { project: created.project, revision: 1, openInstanceId: 5 };

    const copy = await service.saveAsCopy(
      {
        projectRoot: source,
        parentDirectory: parent,
        projectName: 'Episode Copy',
        project: created.project,
        revision: 1,
        openInstanceId: 5,
      },
      () => service.assertOpenInstance(source, {
        projectId: created.project.id,
        project: created.project,
        openInstanceId: 5,
        revision: 1,
      }),
    );

    expect(copy.project.id).not.toBe(created.project.id);
    expect(copy.project.name).toBe('Episode Copy');
    expect(copy.projectRoot).toBe(await realpath(join(parent, 'Episode Copy.pandastage')));
    expect(snapshot.revision).toBe(1);
    expect(snapshot.project.id).toBe(created.project.id);
  });

  it('copies ordinary transition edits without source-owned choice receipts', async () => {
    const parent = workspace(), sourceRoot = join(parent, 'Episode.pandastage');
    const service = new ProjectService(), created = await service.create(sourceRoot, { name: 'Episode' });
    const source = new ShotService().create(created.project, { name: '镜头', durationMs: 1000 });
    const id = randomUUID(), occurrences = [randomUUID(), randomUUID()].map(id => ({ id, shotId: source.shots[0]!.id,
      sourceInMs: 0, sourceOutMs: 1000 }));
    const sequence = saveEditorialSequence(source, { id, name: '正片', occurrences });
    const planned = planEditorialTransitionChoice(sequence, { sequenceId: id, outgoingId: occurrences[0]!.id, incomingId: occurrences[1]!.id,
      transition: { kind: 'dissolve', durationMs: 100 }, trigger: { kind: 'shape', note: '原选择' } });
    const adopted = commitEditorialTransitionChoice(sequence, planned.choice, false).project;
    await service.save(sourceRoot, adopted);
    const copy = await service.saveAsCopy({ projectRoot: sourceRoot, parentDirectory: parent, projectName: 'Episode Copy',
      project: adopted, revision: 1, openInstanceId: 5 }, () => undefined);
    expect(copy.project.editorialSequences![0]!.transitionChoices).toBeUndefined();
    expect(copy.project.editorialSequences![0]!.occurrences).toEqual(adopted.editorialSequences![0]!.occurrences);
    expect(() => discardEditorialTransitionReceipt(copy.project, { choice: planned.choice, applied: true })).toThrow(/不属于当前工程/u);
    const local = planEditorialTransitionChoice(copy.project, { sequenceId: id, outgoingId: occurrences[0]!.id, incomingId: occurrences[1]!.id,
      transition: { kind: 'fade', durationMs: 100 }, trigger: { kind: 'shape', note: '副本独立选择' } });
    const change = commitEditorialTransitionChoice(copy.project, local.choice, false).project;
    const cleared = discardEditorialTransitionReceipt(change, { choice: local.choice, applied: true });
    await service.save(copy.projectRoot, cleared);
    expect((await service.open(sourceRoot)).project.editorialSequences).toEqual(adopted.editorialSequences);
    expect((await service.open(copy.projectRoot)).project.editorialSequences![0]!.transitionChoices).toEqual([]);
  });

  it('rejects the same project reopened as a new instance before any copy is written', async () => {
    const parent = workspace();
    const source = join(parent, 'Episode.pandastage');
    let snapshot: ProjectRevisionSnapshot | null = null;
    const service = new ProjectService({ getCurrentProjectSnapshot: () => snapshot });
    const created = await service.create(source, { name: 'Episode' });
    snapshot = { project: created.project, revision: 1, openInstanceId: 9 };

    await expect(service.saveAsCopy(
      {
        projectRoot: source,
        parentDirectory: parent,
        projectName: 'Episode Copy',
        project: created.project,
        revision: 1,
        openInstanceId: 5,
      },
      () => service.assertOpenInstance(source, {
        projectId: created.project.id,
        project: created.project,
        openInstanceId: 5,
        revision: 1,
      }),
    )).rejects.toMatchObject({ code: 'PROJECT_SAVE_STALE_REVISION' });
    expect(existsSync(join(parent, 'Episode Copy.pandastage'))).toBe(false);
  });

  it('rejects a request with matching id, instance, and revision but different project content', async () => {
    const parent = workspace();
    const source = join(parent, 'Episode.pandastage');
    let snapshot: ProjectRevisionSnapshot | null = null;
    const service = new ProjectService({ getCurrentProjectSnapshot: () => snapshot });
    const created = await service.create(source, { name: 'Episode' });
    snapshot = { project: created.project, revision: 1, openInstanceId: 5 };
    const tampered = { ...created.project, name: 'Tampered Content' };

    await expect(service.saveAsCopy(
      {
        projectRoot: source,
        parentDirectory: parent,
        projectName: 'Episode Copy',
        project: tampered,
        revision: 1,
        openInstanceId: 5,
      },
      () => service.assertOpenInstance(source, {
        projectId: tampered.id,
        project: tampered,
        openInstanceId: 5,
        revision: 1,
      }),
    )).rejects.toMatchObject({ code: 'PROJECT_SAVE_STALE_REVISION' });
    expect(existsSync(join(parent, 'Episode Copy.pandastage'))).toBe(false);
    expect(snapshot.project.name).toBe('Episode');
  });

  it('rejects stale intent when the open instance changes before atomic commit and cleans up', async () => {
    const parent = workspace();
    const source = join(parent, 'Episode.pandastage');
    const created = await new ProjectService().create(source, { name: 'Episode' });
    let snapshot: ProjectRevisionSnapshot = { project: created.project, revision: 1, openInstanceId: 5 };
    let createdDestinationDuringWrite = false;
    let enteredCommitGuard = false;
    class MutatingFileSystem extends ProjectFileSystemService {
      override async copyProjectAssets(
        sourceRoot: string,
        targetRoot: string,
        relativeAssetPaths: readonly string[],
        requireAll?: boolean,
      ): Promise<void> {
        createdDestinationDuringWrite = existsSync(targetRoot);
        await super.copyProjectAssets(sourceRoot, targetRoot, relativeAssetPaths, requireAll);
        snapshot = { ...snapshot, openInstanceId: 6 };
      }

      override async writeProjectFileAtomically(
        projectRoot: string,
        contents: string,
        commitGuard?: () => void,
      ): Promise<void> {
        return super.writeProjectFileAtomically(projectRoot, contents, () => {
          enteredCommitGuard = true;
          commitGuard?.();
        });
      }
    }
    const service = new ProjectService({
      fileSystem: new MutatingFileSystem(),
      getCurrentProjectSnapshot: () => snapshot,
    });

    await expect(service.saveAsCopy(
      {
        projectRoot: source,
        parentDirectory: parent,
        projectName: 'Episode Copy',
        project: created.project,
        revision: 1,
        openInstanceId: 5,
      },
      () => service.assertOpenInstance(source, {
        projectId: created.project.id,
        project: created.project,
        openInstanceId: 5,
        revision: 1,
      }),
    )).rejects.toMatchObject({ code: 'PROJECT_SAVE_STALE_REVISION' });
    expect(createdDestinationDuringWrite).toBe(true);
    expect(enteredCommitGuard).toBe(true);
    expect(existsSync(join(parent, 'Episode Copy.pandastage'))).toBe(false);
  });

  it('rejects when authoritative project content changes before atomic commit and cleans up', async () => {
    const parent = workspace();
    const source = join(parent, 'Episode.pandastage');
    const created = await new ProjectService().create(source, { name: 'Episode' });
    let snapshot: ProjectRevisionSnapshot = { project: created.project, revision: 1, openInstanceId: 5 };
    let enteredCommitGuard = false;
    class ContentChangingFileSystem extends ProjectFileSystemService {
      override async copyProjectAssets(
        sourceRoot: string,
        targetRoot: string,
        relativeAssetPaths: readonly string[],
        requireAll?: boolean,
      ): Promise<void> {
        await super.copyProjectAssets(sourceRoot, targetRoot, relativeAssetPaths, requireAll);
        snapshot = { ...snapshot, project: { ...created.project, name: 'Authoritative Newer Name' } };
      }

      override async writeProjectFileAtomically(
        projectRoot: string,
        contents: string,
        commitGuard?: () => void,
      ): Promise<void> {
        return super.writeProjectFileAtomically(projectRoot, contents, () => {
          enteredCommitGuard = true;
          commitGuard?.();
        });
      }
    }
    const service = new ProjectService({
      fileSystem: new ContentChangingFileSystem(),
      getCurrentProjectSnapshot: () => snapshot,
    });

    await expect(service.saveAsCopy(
      {
        projectRoot: source,
        parentDirectory: parent,
        projectName: 'Episode Copy',
        project: created.project,
        revision: 1,
        openInstanceId: 5,
      },
      () => service.assertOpenInstance(source, {
        projectId: created.project.id,
        project: created.project,
        openInstanceId: 5,
        revision: 1,
      }),
    )).rejects.toMatchObject({ code: 'PROJECT_SAVE_STALE_REVISION' });
    expect(enteredCommitGuard).toBe(true);
    expect(existsSync(join(parent, 'Episode Copy.pandastage'))).toBe(false);
  });

  it('keeps existing overwrite and nested-target protection', async () => {
    const parent = workspace();
    const source = join(parent, 'Episode.pandastage');
    let snapshot: ProjectRevisionSnapshot | null = null;
    const service = new ProjectService({ getCurrentProjectSnapshot: () => snapshot });
    const created = await service.create(source, { name: 'Episode' });
    snapshot = { project: created.project, revision: 1, openInstanceId: 5 };
    const guard = () => service.assertOpenInstance(source, {
      projectId: created.project.id,
      project: created.project,
      openInstanceId: 5,
      revision: 1,
    });

    await expect(service.saveAsCopy(
      {
        projectRoot: source,
        parentDirectory: source,
        projectName: 'Nested',
        project: created.project,
        revision: 1,
        openInstanceId: 5,
      },
      guard,
    )).rejects.toMatchObject({ code: 'INVALID_PROJECT_ROOT' });

    await service.saveAsCopy(
      {
        projectRoot: source,
        parentDirectory: parent,
        projectName: 'Episode Copy',
        project: created.project,
        revision: 1,
        openInstanceId: 5,
      },
      guard,
    );
    await expect(service.saveAsCopy(
      {
        projectRoot: source,
        parentDirectory: parent,
        projectName: 'Episode Copy',
        project: created.project,
        revision: 1,
        openInstanceId: 5,
      },
      guard,
    )).rejects.toMatchObject({ code: 'PROJECT_ALREADY_EXISTS' });
  });
});


it('receives only exact sealed bytes as a new independent local project without replay', async () => {
  const sourceParent = await realpath(workspace()), recipient = await realpath(workspace());
  const service = new ProjectService();
  const created = await service.create(join(sourceParent, 'Origin.pandastage'), { name: 'Origin' });
  const base = buildProject();
  const fixture = ProjectSchema.parse({ ...base, id: created.project.id,
    assets: base.assets.map(asset => ({ ...asset, relativePath: 'assets/' + asset.relativePath, sha256: createHash('sha256').update(asset.id).digest('hex') })) });
  for (const asset of fixture.assets) {
    const name = join(created.projectRoot, asset.relativePath);
    await mkdir(dirname(name), { recursive: true });
    await writeFile(name, asset.id);
  }
  const origin = await service.save(created.projectRoot, fixture);
  const copy = await service.saveAsCopy({ projectRoot: origin.projectRoot, parentDirectory: sourceParent,
    projectName: 'Portable', project: origin.project, revision: 3, openInstanceId: 1 }, () => undefined);
  const seal = await sealPortableProject(copy.projectRoot, copy.project, origin.projectRoot, origin.project, 3);
  // A path alias to a genuinely redirected ancestor is not a Windows 8.3
  // spelling alias. Never seal or read a package through that directory.
  const redirectedSource = join(recipient, 'redirected-source');
  await symlink(sourceParent, redirectedSource, 'junction');
  await expect(sealPortableProject(copy.projectRoot, copy.project,
    join(redirectedSource, 'Origin.pandastage'), origin.project, 3)).rejects.toThrow();
  const file = join(recipient, 'package.json');
  await writeFile(file, seal.bytes);
  const redirectedRecipient = join(sourceParent, 'redirected-recipient');
  await symlink(recipient, redirectedRecipient, 'junction');
  await expect(service.inspectPortableCopy(join(redirectedRecipient, 'package.json'), seal.sha256)).rejects.toThrow();
  expect(await service.inspectPortableCopy(file, seal.sha256)).toMatchObject({
    originProjectId: origin.project.id, sealedProjectId: copy.project.id, revision: 3,
    purpose: 'editable-handoff', authorization: 'not-established', missingManagedFiles: 0, dependencyState: 'sealed-assets-present',
    productionState: 'not-transferred', operationState: 'unknown', resumeAvailable: false,
  });
  const request = { packagePath: file, sha256: seal.sha256, parentDirectory: recipient, projectName: 'Received' };
  const received = await service.receivePortableCopy(request);
  expect(received.projectId).not.toBe(copy.project.id);
  expect(received.projectId).not.toBe(origin.project.id);
  expect(received).toMatchObject({ sha256: seal.sha256, purpose: 'editable-handoff', authorization: 'not-established', sourceRevision: 3, operationState: 'unknown', resumeAvailable: false });
  expect((await service.openReadOnly(received.projectRoot)).project.id).toBe(received.projectId);
  for (const asset of fixture.assets) expect(await readFile(join(received.projectRoot, asset.relativePath), 'utf8')).toBe(asset.id);
  await expect(service.receivePortableCopy(request)).rejects.toThrow();
  expect((await service.openReadOnly(received.projectRoot)).project.id).toBe(received.projectId);
  expect((await service.openReadOnly(origin.projectRoot)).project).toEqual(origin.project);
  const operationId = randomUUID();
  const inspectReceived = { projectRoot: received.projectRoot, projectId: received.projectId, sha256: seal.sha256, operationIds: [operationId] };
  expect(await new ProjectService().inspectReceivedPortableCopy(inspectReceived)).toMatchObject({
    purpose: 'editable-handoff', receipt: { recipientProjectId: received.projectId, originProjectId: origin.project.id, sourceRevision: 3 },
    confirmed: ['local-package-and-receiver-id-match'], originalOperations: [{ operationId, status: 'unknown', next: 'query-original-owner-only' }],
    notStartedByReceipt: ['automatic-operation-replay', 'automatic-payment'], authorization: 'not-established', resumeAvailable: false,
  });
  await expect(service.inspectReceivedPortableCopy({ ...inspectReceived, projectId: copy.project.id })).rejects.toThrow();
  const target = (await service.openReadOnly(received.projectRoot)).project;
  const shotId = target.shots[0]!.id;
  await service.save(received.projectRoot, ProjectSchema.parse({ ...target, shots: target.shots.map(row =>
    row.id === shotId ? { ...row, name: '乙机独立编排' } : row) }));
  const updatedOrigin = await service.save(origin.projectRoot, ProjectSchema.parse({ ...origin.project, shots: origin.project.shots.map(row =>
    row.id === shotId ? { ...row, name: '甲机迟到结果' } : row) }));
  const lateCopy = await service.saveAsCopy({ projectRoot: updatedOrigin.projectRoot, parentDirectory: sourceParent,
    projectName: 'LatePortable', project: updatedOrigin.project, revision: 4, openInstanceId: 1 }, () => undefined);
  const lateSeal = await sealPortableProject(lateCopy.projectRoot, lateCopy.project, updatedOrigin.projectRoot, updatedOrigin.project, 4);
  const latePath = join(recipient, 'late.json');
  await writeFile(latePath, lateSeal.bytes);
  const beforeTarget = (await service.openReadOnly(received.projectRoot)).project;
  const compare = () => new ProjectService().inspectReceivedPortableCopy({ ...inspectReceived,
    latePackage: { packagePath: latePath, sha256: lateSeal.sha256 } });
  expect(await compare()).toMatchObject({ comparison: { shots: [expect.objectContaining({ shotId, status: 'conflict' })],
    assets: fixture.assets.map(asset => ({ assetId: asset.id, status: 'unchanged' })), applied: false, authorization: 'not-established' } });
  const changedAsset = fixture.assets[0]!;
  await writeFile(join(received.projectRoot, changedAsset.relativePath), 'changed bytes');
  expect(await compare()).toMatchObject({ comparison: { assets: expect.arrayContaining([{ assetId: changedAsset.id, status: 'unknown' }]) } });
  expect((await service.openReadOnly(received.projectRoot)).project).toEqual(beforeTarget);
  expect((await service.openReadOnly(origin.projectRoot)).project).toEqual(updatedOrigin.project);
  // Actual independent save creates 65 records in each comparison collection;
  // next offsets go through the same authenticated strict socket schema.
  const extraShots = Array.from({ length: 65 - beforeTarget.shots.length }, (_, index) => ({
    ...beforeTarget.shots[0]!, id: randomUUID(), name: '乙机新增镜头 ' + index, layers: [], backgroundLayerId: null,
    timelineEvents: [], dialogues: [], audioClips: [],
  }));
  const extraAssets = Array.from({ length: 65 - beforeTarget.assets.length }, () => {
    const id = randomUUID();
    return { ...beforeTarget.assets[0]!, id, relativePath: 'assets/' + id + '.png', sha256: createHash('sha256').update(id).digest('hex') };
  });
  for (const asset of extraAssets) await writeFile(join(received.projectRoot, asset.relativePath), asset.id);
  await service.save(received.projectRoot, ProjectSchema.parse({ ...beforeTarget, shots: [...beforeTarget.shots, ...extraShots],
    assets: [...beforeTarget.assets, ...extraAssets] }));
  const firstPage = await compare();
  expect(firstPage.comparison).toMatchObject({ shotTotal: 65, assetTotal: 65, nextShotOffset: 64, nextAssetOffset: 64 });
  expect(firstPage.comparison?.shots).toHaveLength(64);
  expect(firstPage.comparison?.assets).toHaveLength(64);
  const pageCommand = DesktopAutomationSocketCommandSchema.parse({ name: 'project.handoff', sessionId: randomUUID(), action: {
    kind: 'inspect-received', ...inspectReceived, latePackage: { packagePath: latePath, sha256: lateSeal.sha256,
      shotOffset: firstPage.comparison?.nextShotOffset, assetOffset: firstPage.comparison?.nextAssetOffset },
  } });
  if (pageCommand.name !== 'project.handoff' || pageCommand.action.kind !== 'inspect-received') throw Error('Expected parsed receipt command');
  expect(await service.inspectReceivedPortableCopy(pageCommand.action)).toMatchObject({ comparison: {
    shots: [{ shotId: extraShots.at(-1)!.id, status: 'local-only' }],
    assets: [{ assetId: extraAssets.at(-1)!.id, status: 'local-only' }], nextShotOffset: null, nextAssetOffset: null,
  } });
  const tamper = { ...JSON.parse(seal.bytes.toString()), entries: [] };
  const invalid = Buffer.from(JSON.stringify(tamper));
  await writeFile(file, invalid);
  await expect(service.inspectPortableCopy(file, seal.sha256)).rejects.toThrow();
  // Receiver independently retains the validated base after the inbox changes.
  expect(await new ProjectService().inspectReceivedPortableCopy(inspectReceived)).toMatchObject({
    confirmed: ['local-package-and-receiver-id-match'], resumeAvailable: false,
  });
  await expect(service.receivePortableCopy({ ...request, projectName: 'Invalid', sha256: createHash('sha256').update(invalid).digest('hex') })).rejects.toThrow();
  expect(existsSync(join(recipient, 'Invalid.pandastage'))).toBe(false);
  const traversal = Buffer.from(JSON.stringify({ ...JSON.parse(seal.bytes.toString()), entries: [
    ...JSON.parse(seal.bytes.toString()).entries,
    { relativePath: 'assets/../escaped', bytesBase64: '', sha256: createHash('sha256').update('').digest('hex') },
  ] }));
  await writeFile(file, traversal);
  await expect(service.receivePortableCopy({ ...request, projectName: 'Escape', sha256: createHash('sha256').update(traversal).digest('hex') })).rejects.toThrow();
  expect(existsSync(join(recipient, 'Escape.pandastage'))).toBe(false);
});

it('allows portable copy handoff only from the authenticated socket command schema', () => {
  const sessionId = randomUUID();
  const inspect = { name: 'project.handoff', sessionId, action: {
    kind: 'inspect', packagePath: '/local/portable.json', sha256: 'a'.repeat(64),
  } };
  const receive = { ...inspect, action: { ...inspect.action, kind: 'receive',
    parentDirectory: '/local/projects', projectName: 'Received' } };
  const read = { ...inspect, action: { ...inspect.action, kind: 'read', byteOffset: 3, byteLimit: 12 } };
  const inspectReceived = { ...inspect, action: { kind: 'inspect-received', projectRoot: '/local/received.pandastage', projectId: randomUUID(), sha256: 'a'.repeat(64) } };
  const late = { ...inspectReceived, action: { ...inspectReceived.action, latePackage: {
    packagePath: '/local/new.json', sha256: 'b'.repeat(64), shotOffset: 64, assetOffset: 128 } } };
  for (const field of ['shotOffset', 'assetOffset']) {
    for (const invalid of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(DesktopAutomationSocketCommandSchema.safeParse({ ...late, action: { ...late.action,
        latePackage: { ...late.action.latePackage, [field]: invalid } } }).success).toBe(false);
    }
  }
  for (const command of [inspect, receive, read, inspectReceived, late]) {
    expect(DesktopAutomationSocketCommandSchema.safeParse(command).success).toBe(true);
    expect(DesktopRehearsalWorkbenchCommandSchema.safeParse(command).success).toBe(false);
  }
});

it('seals only selected stopped native production evidence, independently rechecks target dependencies, and never imports execution authority', async () => {
  const sourceParent = await realpath(workspace()), recipient = await realpath(workspace());
  const service = new ProjectService();
  const created = await service.create(join(sourceParent, 'Origin.pandastage'), { name: 'Origin' });
  const fixture = buildProject();
  const original = ProjectSchema.parse({ ...fixture, id: created.project.id,
    assets: fixture.assets.map(asset => ({ ...asset, relativePath: 'assets/' + asset.relativePath, sha256: createHash('sha256').update(asset.id).digest('hex') })) });
  for (const asset of original.assets) {
    const name = join(created.projectRoot, asset.relativePath);
    await mkdir(dirname(name), { recursive: true });
    await writeFile(name, asset.id);
  }
  const image = original.assets.find(asset => asset.kind === 'image')!;
  const binding = { kind: 'image' as const, assetId: image.id };
  const script = '镜头：原杯\n道具：原杯';
  const formal = planScriptPerformance(original, script, { overrides: { scene: { '1': { props: { '0': binding } } } } });
  const saved = captureGenesisScriptSource(formal)!;
  const shotId = formal.createdShotIds[0]!;
  const layerId = saved.shots.find(row => row.id === shotId)!.layers.find(layer =>
    layer.source.kind === 'asset' && layer.source.assetId === image.id)!.id;
  const origin = await service.save(created.projectRoot, saved);
  const operationId = randomUUID(), unknownId = randomUUID();
  const slot = { blockIndex: 1, kind: 'prop' as const, index: 0 };
  const plan = ProductionScriptSchema.parse({ units: [
    { id: 'prior', script, slotAliases: { cup: slot } },
    { id: 'depend', dependsOn: ['prior'], script: '镜头：续作\n道具：原杯', slotReferences: [{ target: slot, unitId: 'prior', alias: 'cup' }] },
    { id: 'unknown', importMedia: { path: join(sourceParent, 'private-local.wav') } },
    { id: 'independent', script: '镜头：独立' },
  ] });
  if (typeof plan === 'string' || !('units' in plan)) throw Error('Expected native unit plan');
  const journal: ProductionRecoveryJournal = { version: 1, operationId, signature: 'never-transfer-this-signature',
    root: await productionRoot(origin.projectRoot), projectId: saved.id, baseRevision: 0, status: 'stopped', plan,
    units: [{ id: 'prior', state: 'settled', proof: { kind: 'shots', ids: [shotId] },
      step: { id: 'prior', status: 'succeeded', shotIds: [shotId], slotAliases: { cup: { shotId, layerId, binding } } } },
    { id: 'depend', state: 'pending' }, { id: 'unknown', state: 'unknown', original: { requestId: unknownId } },
    { id: 'independent', state: 'pending' }] };
  const store = createProductionRecoveryStore(sourceParent);
  const readDirector = async () => { throw Error('Unexpected director read'); };
  await store.write({ ...journal, status: 'active' });
  await expect(capturePortableProductionProgress(store, operationId, origin.projectRoot, origin.project, 3, readDirector)).rejects.toThrow('stopped');
  await store.write(journal);
  const progress = await capturePortableProductionProgress(store, operationId, origin.projectRoot, origin.project, 3, readDirector);
  expect(progress.units.map(row => [row.id, row.state])).toEqual([
    ['prior', 'verified'], ['depend', 'unstarted'], ['unknown', 'unknown'], ['independent', 'unstarted'],
  ]);
  const snapshot = { project: origin.project, revision: 3, dirty: false, openInstanceId: 1 };
  const preparation = new ExportPreparationService({ getCurrentProjectSnapshot: () => snapshot });
  const jobs = createDesktopExportJobs(preparation, {
    getActiveJobId: () => null, getJob: () => null, cancelJob: () => false, getCompletedOutputPath: () => null,
  }, async () => { throw Error('A seal must never start export.'); }, () => snapshot, service);
  const command = { name: 'project.save-as' as const, session: { sessionId: randomUUID(), projectId: saved.id, instanceId: 1 },
    expectedRevision: 3, jobId: randomUUID(), parentDirectory: sourceParent, projectName: 'PortableProgress',
    sourceOperationId: operationId, sealPackage: true as const };
  const capture = () => capturePortableProductionProgress(store, operationId, origin.projectRoot, origin.project, 3, readDirector);
  try {
    expect(jobs.request({ ...command, sealPackage: undefined }, origin.projectRoot, false, () => true, capture))
      .toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    expect(jobs.request(command, origin.projectRoot, false, () => true, capture)).toMatchObject({ ok: true, data: { phase: 'copying' } });
    await jobs.whenCopySettled(command.jobId);
    expect(jobs.inspect({ name: 'job.status', jobId: command.jobId })).toMatchObject({ ok: true, data: { status: 'completed' } });
  } finally { preparation.dispose(); }
  const bytes = await readFile(join(sourceParent, 'PortableProgress.pandastage', 'portable-project-seal.json'));
  expect(bytes.toString()).not.toContain('never-transfer-this-signature');
  expect(bytes.toString()).not.toContain('private-local.wav');
  const file = join(recipient, 'package.json'), sha256 = createHash('sha256').update(bytes).digest('hex');
  await writeFile(file, bytes);
  const received = await service.receivePortableCopy({ packagePath: file, sha256, parentDirectory: recipient, projectName: 'ReceivedProgress' });
  const inspect = () => new ProjectService().inspectReceivedPortableCopy({ projectRoot: received.projectRoot,
    projectId: received.projectId, sha256, operationIds: [operationId, randomUUID()] });
  expect(await inspect()).toMatchObject({ productionState: 'source-progress-only', resumeAvailable: false,
    authorization: 'not-established', sourceProgress: { checkpointDigest: progress.checkpointDigest,
      units: [expect.objectContaining({ id: 'prior', managedAssets: [{ assetId: image.id, state: 'verified' }] }),
        expect.objectContaining({ id: 'depend', next: 'explicit-target-authorization-required', blockedByManagedAssets: [] }),
        expect.objectContaining({ id: 'unknown', original: { requestId: unknownId }, next: 'query-original-owner-only' }),
        expect.objectContaining({ id: 'independent', blockedByManagedAssets: [] })] } });
  await writeFile(join(received.projectRoot, image.relativePath), 'wrong bytes');
  expect(await inspect()).toMatchObject({ sourceProgress: { units: [
    expect.objectContaining({ id: 'prior', blockedByManagedAssets: [image.id] }),
    expect.objectContaining({ id: 'depend', blockedByManagedAssets: [image.id] }),
    expect.objectContaining({ id: 'unknown' }),
    expect.objectContaining({ id: 'independent', blockedByManagedAssets: [] }),
  ] } });
  await writeFile(join(received.projectRoot, image.relativePath), image.id);
  expect((await inspect()).sourceProgress?.units[1]?.blockedByManagedAssets).toEqual([]);
  expect(await store.read(operationId)).toEqual(journal);
  expect(await createProductionRecoveryStore(recipient).read(operationId)).toBeNull();
  expect((await service.openReadOnly(origin.projectRoot)).project).toEqual(origin.project);
  // Late source evidence must never overwrite the independently retained base.
  await store.write({ ...journal, units: journal.units.map(unit => unit.id === 'unknown' ? { ...unit, state: 'failed' } : unit) });
  const lateOrigin = await service.save(origin.projectRoot, ProjectSchema.parse({ ...origin.project, name: '原端续作回执' }));
  const lateProgress = await capturePortableProductionProgress(store, operationId, origin.projectRoot, lateOrigin.project, 4, readDirector);
  const lateCopy = await service.saveAsCopy({ projectRoot: origin.projectRoot, parentDirectory: sourceParent, projectName: 'LateProgress',
    project: lateOrigin.project, revision: 4, openInstanceId: 1 }, () => undefined);
  const late = await sealPortableProject(lateCopy.projectRoot, lateCopy.project, origin.projectRoot, lateOrigin.project, 4, lateProgress);
  const latePath = join(recipient, 'late-progress.json');
  await writeFile(latePath, late.bytes);
  const beforeTarget = await service.openReadOnly(received.projectRoot);
  expect(await service.inspectReceivedPortableCopy({ projectRoot: received.projectRoot, projectId: received.projectId, sha256,
    latePackage: { packagePath: latePath, sha256: late.sha256 } })).toMatchObject({
    comparison: { sourceProgressComparison: { operationId, baseCheckpointDigest: progress.checkpointDigest,
      lateCheckpointDigest: lateProgress.checkpointDigest, applied: false, units: expect.arrayContaining([
        { id: 'unknown', baseState: 'unknown', lateState: 'failed' },
      ]) } },
  });
  expect((await inspect()).sourceProgress?.units[2]?.state).toBe('unknown');
  expect(await service.openReadOnly(received.projectRoot)).toEqual(beforeTarget);
});

it('rechecks three selected asset IDs referencing one retained file within the unique-file budget', async () => {
  const sourceParent = await realpath(workspace()), recipient = await realpath(workspace());
  const service = new ProjectService();
  const created = await service.create(join(sourceParent, 'Aliased.pandastage'), { name: 'Aliased' });
  const bytes = Buffer.alloc(3 * 1024 * 1024, 42);
  const relativePath = 'assets/shared.wav';
  const contentSha256 = createHash('sha256').update(bytes).digest('hex');
  await writeFile(join(created.projectRoot, relativePath), bytes);
  const assetIds = [randomUUID(), randomUUID(), randomUUID()];
  const source = await service.save(created.projectRoot, ProjectSchema.parse({ ...created.project,
    assets: assetIds.map((id, index) => ({ id, name: 'Shared ' + index, kind: 'audio', relativePath,
      mimeType: 'audio/wav', durationMs: 1000, sha256: contentSha256 })) }));
  const operationId = randomUUID();
  const store = createProductionRecoveryStore(sourceParent);
  const plan = ProductionScriptSchema.parse({ units: assetIds.map((assetId, index) => ({
    id: 'use' + index, script: '镜头：续作', audioByOrdinal: { '1': { audioAssetId: assetId } },
  })) });
  if (typeof plan === 'string' || !('units' in plan)) throw Error('Expected native unit plan');
  await store.write({ version: 1, operationId, signature: 'local-checkpoint', root: await productionRoot(source.projectRoot),
    projectId: source.project.id, baseRevision: 0, status: 'stopped', plan,
    units: assetIds.map((_id, index) => ({ id: 'use' + index, state: 'pending' })) });
  const progress = await capturePortableProductionProgress(store, operationId, source.projectRoot, source.project, 3,
    async () => { throw Error('Unexpected director read'); });
  const copy = await service.saveAsCopy({ projectRoot: source.projectRoot, parentDirectory: sourceParent,
    projectName: 'SharedCopy', project: source.project, revision: 3, openInstanceId: 1 }, () => undefined);
  const seal = await sealPortableProject(copy.projectRoot, copy.project, source.projectRoot, source.project, 3, progress);
  const file = join(recipient, 'package.json');
  await writeFile(file, seal.bytes);
  const received = await service.receivePortableCopy({ packagePath: file, sha256: seal.sha256, parentDirectory: recipient, projectName: 'SharedReceived' });
  const inspect = () => service.inspectReceivedPortableCopy({ projectRoot: received.projectRoot, projectId: received.projectId, sha256: seal.sha256 });
  expect((await inspect()).sourceProgress?.units.map(row => row.managedAssets)).toEqual(
    assetIds.map(assetId => [{ assetId, state: 'verified' }]));
  const originalTarget = (await service.openReadOnly(received.projectRoot)).project;
  await service.save(received.projectRoot, ProjectSchema.parse({ ...originalTarget, assets: originalTarget.assets.map(asset =>
    asset.id === assetIds[1] ? { ...asset, sha256: 'a'.repeat(64) } : asset) }));
  expect((await inspect()).sourceProgress?.units.map(row => row.blockedByManagedAssets)).toEqual([[], [assetIds[1]], []]);
  await service.save(received.projectRoot, originalTarget);
  await writeFile(join(received.projectRoot, relativePath), 'altered');
  expect((await inspect()).sourceProgress?.units.map(row => row.blockedByManagedAssets)).toEqual(assetIds.map(id => [id]));
});

it('receives the native split manifest without pretending missing dependencies are valid, then restores only exact missing files', async () => {
  const sourceParent = await realpath(workspace()), receiverParent = await realpath(workspace());
  const tracker = new AutosaveService({ recoveryService: new RecoveryService() });
  const projects = new ProjectService({ canRestorePortableDependency: () => tracker.trackedProjectCount() === 0 });
  const created = await projects.create(join(sourceParent, 'SplitOrigin.pandastage'), { name: 'SplitOrigin' });
  const large = Buffer.alloc(8 * 1024 * 1024 + 37);
  for (let i = 0; i < large.length; i++) large[i] = (i + Math.floor(i / 1000)) % 251;
  const small = Buffer.from('independent-managed-fixture');
  const assets = [large, small].map((bytes, index) => ({ id: randomUUID(), kind: 'audio' as const, name: 'Selected ' + index,
    relativePath: 'assets/sub/source-' + index + '.wav', mimeType: 'audio/wav', durationMs: 1000,
    sha256: createHash('sha256').update(bytes).digest('hex') }));
  await mkdir(join(created.projectRoot, 'assets', 'sub'), { recursive: true });
  await writeFile(join(created.projectRoot, assets[0]!.relativePath), large);
  await writeFile(join(created.projectRoot, assets[1]!.relativePath), small);
  const source = await projects.save(created.projectRoot, ProjectSchema.parse({ ...created.project, assets }));
  const operationId = randomUUID();
  const store = createProductionRecoveryStore(sourceParent);
  const plan = ProductionScriptSchema.parse({ units: [
    ...assets.map((asset, index) => ({ id: 'use' + index, script: '镜头：续作', audioByOrdinal: { '1': { audioAssetId: asset.id } } })),
    { id: 'independent', script: '镜头：独立' },
  ] });
  if (typeof plan === 'string' || !('units' in plan)) throw Error('Expected native unit plan');
  const journal: ProductionRecoveryJournal = { version: 1, operationId, signature: 'local-only', root: await productionRoot(source.projectRoot),
    projectId: source.project.id, baseRevision: 0, status: 'stopped', plan,
    units: ['use0', 'use1', 'independent'].map(id => ({ id, state: 'pending' })) };
  await store.write(journal);
  const snapshot = { project: source.project, revision: 3, dirty: false, openInstanceId: 1 };
  const preparation = new ExportPreparationService({ getCurrentProjectSnapshot: () => snapshot });
  const jobs = createDesktopExportJobs(preparation, {
    getActiveJobId: () => null, getJob: () => null, cancelJob: () => false, getCompletedOutputPath: () => null,
  }, async () => { throw Error('A seal must never start export.'); }, () => snapshot, projects);
  const command = { name: 'project.save-as' as const, session: { sessionId: randomUUID(), projectId: source.project.id, instanceId: 1 },
    expectedRevision: 3, jobId: randomUUID(), parentDirectory: sourceParent, projectName: 'SplitCopy',
    sourceOperationId: operationId, sealPackage: true as const, splitManifest: true as const };
  const capture = () => capturePortableProductionProgress(store, operationId, source.projectRoot, source.project, 3,
    async () => { throw Error('Unexpected director read'); });
  try {
    expect(jobs.request({ ...command, sealPackage: undefined }, source.projectRoot, false, () => true, capture))
      .toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    expect(jobs.request(command, source.projectRoot, false, () => true, capture)).toMatchObject({ ok: true, data: { phase: 'copying' } });
    await jobs.whenCopySettled(command.jobId);
    expect(jobs.inspect({ name: 'job.status', jobId: command.jobId })).toMatchObject({ ok: true, data: { status: 'completed' } });
  } finally { preparation.dispose(); }
  const copyRoot = join(sourceParent, 'SplitCopy.pandastage');
  const sourcePackage = join(copyRoot, 'portable-project-seal.json');
  const manifest = await readFile(sourcePackage), sha256 = createHash('sha256').update(manifest).digest('hex');
  expect(manifest.length).toBeLessThan(8 * 1024 * 1024);
  expect(JSON.parse(manifest.toString())).toMatchObject({ version: 2, entries: [{ relativePath: 'project.json' }],
    managed: assets.map((asset, index) => ({ relativePath: asset.relativePath, sha256: asset.sha256, byteCount: [large, small][index]!.length })) });
  expect(await projects.inspectPortableCopy(sourcePackage, sha256)).toMatchObject({ format: 'split-manifest', assetFiles: 2, purpose: 'editable-handoff', authorization: 'not-established', missingManagedFiles: 0,
    embeddedAssetFiles: 0, mediaEvidence: 'verified-managed-files' });
  const localPackage = join(receiverParent, 'incoming.json');
  await writeFile(localPackage, manifest);
  const request = { packagePath: localPackage, sha256, parentDirectory: receiverParent, projectName: 'SplitReceiver' };
  await expect(projects.receivePortableCopy(request)).rejects.toThrow('explicit');
  expect(existsSync(join(receiverParent, 'SplitReceiver.pandastage'))).toBe(false);
  const received = await projects.receivePortableCopy({ ...request, allowMissing: true });
  expect(received).toMatchObject({ format: 'split-manifest', missingManagedFiles: 2, resumeAvailable: false });
  const inspect = () => new ProjectService().inspectReceivedPortableCopy({ projectRoot: received.projectRoot, projectId: received.projectId, sha256 });
  expect((await inspect()).managedDependencies?.assets.map(asset => asset.state)).toEqual(['missing', 'missing']);
  expect((await inspect()).sourceProgress?.units.map(unit => unit.blockedByManagedAssets)).toEqual([[assets[0]!.id], [assets[1]!.id], []]);
  const incoming = join(receiverParent, 'large.payload');
  const first = await projects.readPortableAssetChunk({ packagePath: sourcePackage, sha256, assetId: assets[0]!.id });
  const middleOffset = 4 * 1024 * 1024 + 11;
  const middle = await projects.readPortableAssetChunk({ packagePath: sourcePackage, sha256, assetId: assets[0]!.id, byteOffset: middleOffset, byteLimit: 1024 });
  const tail = await projects.readPortableAssetChunk({ packagePath: sourcePackage, sha256, assetId: assets[0]!.id, byteOffset: large.length - 39 });
  expect(Buffer.from(first.chunkBase64, 'base64').equals(large.subarray(0, first.byteCount))).toBe(true);
  expect(Buffer.from(middle.chunkBase64, 'base64').equals(large.subarray(middleOffset, middleOffset + 1024))).toBe(true);
  expect(Buffer.from(tail.chunkBase64, 'base64').equals(large.subarray(large.length - 39))).toBe(true);
  expect(tail.nextOffset).toBeNull();
  await expect(projects.readPortableAssetChunk({ packagePath: localPackage, sha256, assetId: assets[0]!.id })).rejects.toThrow();
  const restore = { projectRoot: received.projectRoot, projectId: received.projectId, sha256, assetId: assets[0]!.id, assetFile: incoming };
  await writeFile(incoming, 'wrong');
  await expect(projects.restorePortableDependency(restore)).rejects.toThrow();
  expect(existsSync(join(received.projectRoot, assets[0]!.relativePath))).toBe(false);
  await writeFile(incoming, large);
  // A physical root can be tracked under a different lexical spelling.
  // Use the real native tracker, not a mocked path lookup.
  const trackedAlias = process.platform === 'win32' ? received.projectRoot.toUpperCase() : join(receiverParent, 'Alias.pandastage');
  if (process.platform !== 'win32') await symlink(received.projectRoot, trackedAlias, 'junction');
  expect((await realpath(trackedAlias)).toLowerCase()).toBe((await realpath(received.projectRoot)).toLowerCase());
  tracker.track({ projectRoot: trackedAlias, project: (await projects.openReadOnly(received.projectRoot)).project,
    dirty: false, revision: 0, openInstanceId: 1 });
  try {
    expect(tracker.getProjectSnapshot(received.projectRoot)).toBeNull();
    await expect(projects.restorePortableDependency(restore)).rejects.toThrow('Close all');
    expect(existsSync(join(received.projectRoot, assets[0]!.relativePath))).toBe(false);
  } finally { await tracker.stopAll(); }
  await expect(new ProjectService().restorePortableDependency(restore)).rejects.toThrow('Close all');
  await expect(projects.restorePortableDependency({ ...restore, projectId: source.project.id })).rejects.toThrow();
  const beforeTarget = (await projects.openReadOnly(received.projectRoot)).project;
  expect(await projects.restorePortableDependency(restore)).toMatchObject({ status: 'restored-missing', authorization: 'not-established' });
  expect((await readFile(join(received.projectRoot, assets[0]!.relativePath))).equals(large)).toBe(true);
  expect(await projects.restorePortableDependency(restore)).toMatchObject({ status: 'already-verified' });
  expect((await inspect()).sourceProgress?.units.map(unit => unit.blockedByManagedAssets)).toEqual([[], [assets[1]!.id], []]);
  const second = join(receiverParent, 'small.payload');
  const chunk = await projects.readPortableAssetChunk({ packagePath: sourcePackage, sha256, assetId: assets[1]!.id });
  await writeFile(second, Buffer.from(chunk.chunkBase64, 'base64'));
  // An independently present different file is not restored over.
  const targetSmall = join(received.projectRoot, assets[1]!.relativePath);
  await writeFile(targetSmall, 'independent local work');
  await expect(projects.restorePortableDependency({ ...restore, assetId: assets[1]!.id, assetFile: second })).rejects.toThrow();
  expect(await readFile(targetSmall, 'utf8')).toBe('independent local work');
  await unlink(targetSmall);
  await projects.restorePortableDependency({ ...restore, assetId: assets[1]!.id, assetFile: second });
  expect((await inspect()).managedDependencies?.assets.map(asset => asset.state)).toEqual(['verified', 'verified']);
  expect((await inspect()).sourceProgress?.units.map(unit => unit.blockedByManagedAssets)).toEqual([[], [], []]);
  expect((await projects.openReadOnly(received.projectRoot)).project).toEqual(beforeTarget);
  expect((await projects.openReadOnly(source.projectRoot)).project).toEqual(source.project);
  expect((await readFile(join(source.projectRoot, assets[0]!.relativePath))).equals(large)).toBe(true);
  expect(await store.read(operationId)).toEqual(journal);
  // A redirected managed directory never authorizes an outside write.
  const redirected = await projects.receivePortableCopy({ ...request, projectName: 'Redirected', allowMissing: true });
  const outside = join(receiverParent, 'outside');
  await mkdir(outside);
  await symlink(outside, join(redirected.projectRoot, 'assets', 'sub'), 'junction');
  await expect(projects.restorePortableDependency({ ...restore, projectRoot: redirected.projectRoot,
    projectId: redirected.projectId })).rejects.toThrow();
  expect(existsSync(join(outside, 'source-0.wav'))).toBe(false);
  // Detached media can be delivered beside the manifest, including a partial delivery.
  const [bigFile, smallFile] = assets.map(asset => join(receiverParent, asset.relativePath)) as [string, string];
  await mkdir(dirname(bigFile), { recursive: true });
  await writeFile(smallFile, small);
  expect(await projects.inspectPortableCopy(localPackage, sha256)).toMatchObject({ missingManagedFiles: 1 });
  const partial = await projects.receivePortableCopy({ ...request, projectName: 'Partial', allowMissing: true });
  expect(partial.missingManagedFiles).toBe(1);
  expect(await readFile(join(partial.projectRoot, assets[1]!.relativePath))).toEqual(small);
  await writeFile(bigFile, large);
  await writeFile(smallFile, Buffer.alloc(small.length));
  await expect(projects.receivePortableCopy({ ...request, projectName: 'Altered' })).rejects.toThrow();
  await writeFile(smallFile, small);
  const complete = await projects.receivePortableCopy({ ...request, projectName: 'Complete', allowMissing: false });
  expect(complete.missingManagedFiles).toBe(0);
  expect((await readFile(join(complete.projectRoot, assets[0]!.relativePath))).equals(large)).toBe(true);
  expect(await readFile(join(complete.projectRoot, assets[1]!.relativePath))).toEqual(small);
  class InterruptedDelivery extends ProjectFileSystemService {
    override async createProjectTree(...args: Parameters<ProjectFileSystemService['createProjectTree']>) {
      await super.createProjectTree(...args);
      const path = join(args[0], assets[0]!.relativePath);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, 'independent local file');
    }
  }
  const interrupted = new ProjectService({ fileSystem: new InterruptedDelivery() });
  await expect(interrupted.receivePortableCopy({ ...request, projectName: 'Interrupted' })).rejects.toThrow();
  expect(await readFile(join(receiverParent, 'Interrupted.pandastage', assets[0]!.relativePath), 'utf8'))
    .toBe('independent local file');
  // Authenticated strict command surface, no arbitrary destination parameter.
  const sessionId = randomUUID();
  expect(DesktopAutomationSocketCommandSchema.safeParse({ name: 'project.handoff', sessionId,
    action: { kind: 'restore-dependency', ...restore } }).success).toBe(true);
  expect(DesktopAutomationSocketCommandSchema.safeParse({ name: 'project.handoff', sessionId,
    action: { kind: 'restore-dependency', ...restore, targetPath: outside } }).success).toBe(false);
});
