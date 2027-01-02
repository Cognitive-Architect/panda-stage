import { appendFile, cp, link, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { randomUUID, createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stagePickEditingScope } from '../../src/domain';
import { captureShotInputs } from '../../src/domain/services/ShotFinalService';
import { editShotTake } from '../../src/domain/services/ShotTakeService';
import { AutosaveService } from '../../src/main/services/AutosaveService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { RecoveryService, hasUnsettledImportantVersion } from '../../src/main/services/RecoveryService';
import {
  RecoveryFileSystemService, recoveryCheckpointPath,
} from '../../src/main/services/RecoveryFileSystemService';
import { buildProject } from '../unit/domain/testProject';

const roots: string[] = [];
const clock = {
  setInterval: () => 1 as unknown as ReturnType<typeof setInterval>,
  clearInterval: () => undefined,
};
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

describe('incremental session recovery', () => {
  it('rejects a same-length replacement between syncing and installing a checkpoint', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'panda-sync-swap-'));
    roots.push(root);
    await writeFile(path.join(root, 'project.json'), '{}');
    let replaced = '';
    const files = new RecoveryFileSystemService({ afterTemporarySync: async ({temporaryPath}) => {
      const swap = path.join(root, 'swap');
      await writeFile(swap, 'other');
      await rename(swap, temporaryPath);
      replaced = temporaryPath;
    } });
    const digest = createHash('sha256').update('first').digest('hex');
    await expect(files.writeRecoveryAtomically(root, 'candidate.json', 'first', false,
      { checkpointSha256: digest })).rejects.toThrow('changed before publication');
    expect(await readFile(replaced, 'utf8')).toBe('other');
  });
  it('publishes only a small Shot receipt, reopens independently, and never overwrites formal work', async () => {
    const parent = await mkdtemp(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'panda-recovery-checkpoint-'));
    roots.push(parent);
    const root = path.join(parent, 'scope.pandastage');
    const projects = new ProjectService();
    const { project: created } = await projects.create(root, { name: 'Formal checkpoint root' });
    const seed = buildProject();
    const { project: formal } = await projects.save(root, {
      ...seed,
      id: created.id,
      shots: Array.from({ length: 40 }, (_, index) => ({
        ...seed.shots[0]!,
        id: `50000000-0000-4000-8000-${(index + 1).toString().padStart(12, '0')}`,
        name: `Shot ${index + 1}`,
      })),
    }, 0);
    const originalFormal = await readFile(path.join(root, 'project.json'), 'utf8');
    let now = 4_102_444_800_025;
    let rejectPublish = false;
    const files = new RecoveryFileSystemService({
      beforeAtomicReplace() {
        if (rejectPublish) throw new Error('fixture interrupted before the manifest was published');
      },
    });
    const recovery = new RecoveryService({ nowMs: () => now, fileSystem: files });
    const main = new AutosaveService({ recoveryService: recovery, clock });
    main.track({ projectRoot: root, project: formal, revision: 0, openInstanceId: 1, dirty: false });
    let token = main.update({ projectRoot: root, project: formal, revision: 0, openInstanceId: 1, dirty: false });
    const edit = (baseRevision: number, index: number, name: string) => {
      const shot = main.getProjectSnapshot(root)!.project.shots[index]!;
      token = main.updateShots({
        projectRoot: root, projectId: formal.id, openInstanceId: 1, baseToken: token,
        baseRevision, revision: baseRevision + 1, dirty: true, updatedAt: formal.updatedAt,
        replacements: [{ index, shot: { ...shot, name } }],
        editingContext: { shotId: shot.id, scopeKey: stagePickEditingScope(formal, shot.id).key,
          timeMs: index, selectedLayerIds: [], primaryLayerId: null },
      });
    };

    edit(0, 0, 'First unsaved change');
    await main.tick(root);
    const baseline = (await recovery.detectLatest(root, formal))!;
    expect(baseline.editingContext).toMatchObject({ shotId: formal.shots[0]!.id, timeMs: 0 });
    const baselinePath = baseline.recoveryFilePath;
    const baseStat = await stat(baselinePath);
    expect(JSON.parse(await readFile(baselinePath, 'utf8')).schemaVersion).toBe(1);

    edit(1, 17, 'Recovered delta only');
    now += 100;
    rejectPublish = true;
    await expect(main.tick(root)).rejects.toThrow('fixture interrupted');
    expect(await new RecoveryService().detectLatest(root, formal)).toEqual(baseline);
    expect(await readdir(path.join(root, 'recovery'))).toEqual([path.basename(baselinePath)]);

    now += 100;
    rejectPublish = false;
    await main.tick(root);
    const fresh = new RecoveryService();
    const latest = (await fresh.detectLatest(root, formal))!;
    expect(latest.project).toEqual(main.getProjectSnapshot(root)!.project);
    expect(latest.editingContext).toMatchObject({ shotId: formal.shots[17]!.id, timeMs: 17 });
    const delta = JSON.parse(await readFile(latest.recoveryFilePath, 'utf8'));
    expect(delta).toMatchObject({ schemaVersion: 2, replacements: [{ index: 17, shot: { name: 'Recovered delta only' } }] });
    expect(delta).not.toHaveProperty('project');
    const receiptStat = await stat(latest.recoveryFilePath);
    const companionPath = recoveryCheckpointPath(latest.recoveryFilePath, delta.checkpointNonce);
    const companionStat = await stat(companionPath);
    expect(receiptStat.size).toBeLessThan(baseStat.size / 4);
    expect(companionStat.ino).toBe(baseStat.ino);
    expect(latest.artifactBytes).toBe(receiptStat.size + companionStat.size);
    await expect(stat(baselinePath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(path.join(root, 'project.json'), 'utf8')).toBe(originalFormal);

    // The bytes required to recover travel with the checkout even when copy
    // breaks hardlink sharing and project.json subsequently changes elsewhere.
    const copy = path.join(parent, 'copied.pandastage');
    await cp(root, copy, { recursive: true });
    const copiedPath = path.join(copy, 'recovery', path.basename(latest.recoveryFilePath));
    const copiedRecoveryReader = new RecoveryService();
    const copied = await copiedRecoveryReader.restore(copy, copiedPath, formal.id);
    expect(copied.project).toEqual(latest.project);
    expect(copied.editingContext).toEqual(latest.editingContext);
    const { project: changed } = await projects.save(copy, { ...formal, name: 'Later independent formal edit' }, 0);
    const historical = (await copiedRecoveryReader.detectLatest(copy, changed))!;
    expect(historical).toMatchObject({ staleAgainstFormal: true, protectedVersion: true, editingContext: latest.editingContext });
    const preserved = await copiedRecoveryReader.readProtectedCopy({
      ...historical.protectedVersions![0]!, snapshotSha256: historical.protectedVersions![0]!.snapshotSha256!,
      projectRoot: copy, projectId: formal.id, parentDirectory: parent, projectName: 'Conflict',
      operationId: '60000000-0000-4000-8000-000000000088', action: 'copy',
    }, changed);
    expect(preserved).toEqual(latest.project);
    await expect(copiedRecoveryReader.restore(copy, copiedPath, formal.id)).rejects.toMatchObject({ code: 'RECOVERY_STALE' });

    // A different process' unpublished companion is not owned by a cleanup
    // for this receipt, and a partial cleanup retries only this exact nonce.
    const copiedCompanion = recoveryCheckpointPath(copiedPath, delta.checkpointNonce);
    const unpublished = recoveryCheckpointPath(copiedPath, '60000000-0000-4000-8000-000000000088');
    await writeFile(unpublished, 'another process owns this staging artifact');
    let failCompanionCleanup = true;
    const copiedRecovery = new RecoveryService({
      fileSystem: new RecoveryFileSystemService({
        beforeRemoveFile(file) {
          if (file === copiedCompanion && failCompanionCleanup) {
            failCompanionCleanup = false;
            throw new Error('companion cleanup interrupted');
          }
        },
      }),
    });
    await expect(copiedRecovery.discardCandidate(copy, copiedPath, formal.id)).rejects.toThrow('companion cleanup interrupted');
    expect(await new RecoveryService().detectLatest(copy, formal)).toBeNull();
    await expect(copiedRecovery.discardCandidateWithReceipt(copy, copiedPath, formal.id))
      .resolves.toEqual({ storageStatus: 'unknown', removedArtifactBytes: undefined });
    await expect(stat(copiedCompanion)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(unpublished, 'utf8')).toBe('another process owns this staging artifact');

    // A second delta still refers directly to the one original foundation.
    edit(2, 19, 'Newer localized change');
    now += 100;
    await main.tick(root);
    const second = (await fresh.detectLatest(root, formal))!;
    const secondDelta = JSON.parse(await readFile(second.recoveryFilePath, 'utf8'));
    expect(secondDelta.checkpointSha256).toBe(delta.checkpointSha256);
    expect(secondDelta.replacements.map(({ index }: { index: number }) => index)).toEqual([17, 19]);
    expect(second.project).toEqual(main.getProjectSnapshot(root)!.project);
    await expect(stat(companionPath)).rejects.toMatchObject({ code: 'ENOENT' });

    // Missing integrity never creates a false restore; the next save recovers
    // by publishing a complete snapshot and removes only its owned files.
    await appendFile(recoveryCheckpointPath(second.recoveryFilePath, secondDelta.checkpointNonce), 'changed bytes');
    await expect(fresh.restore(root, second.recoveryFilePath, formal.id)).rejects.toMatchObject({ code: 'RECOVERY_SCHEMA_INVALID' });
    edit(3, 20, 'Checkpoint repair');
    now += 100;
    await main.tick(root);
    const repaired = (await fresh.detectLatest(root, formal))!;
    expect(repaired.project).toEqual(main.getProjectSnapshot(root)!.project);
    expect(JSON.parse(await readFile(repaired.recoveryFilePath, 'utf8')).schemaVersion).toBe(1);
    // A suspect checkpoint is no longer eligible for automatic cleanup.
    const suspect = [path.basename(second.recoveryFilePath), path.basename(recoveryCheckpointPath(second.recoveryFilePath, secondDelta.checkpointNonce))];
    expect((await readdir(path.join(root, 'recovery'))).sort()).toEqual([...suspect, path.basename(repaired.recoveryFilePath)].sort());
    expect(await fresh.discardCandidate(root, repaired.recoveryFilePath, formal.id)).toBe(repaired.artifactBytes);
    await main.discard(root, formal.id);
    expect((await readdir(path.join(root, 'recovery'))).sort()).toEqual(suspect.sort());
    expect(await readFile(path.join(root, 'project.json'), 'utf8')).toBe(originalFormal);
  });
});

it('checkpoints a newly named Take without waiting for the periodic timer, and keeps formal bytes', async () => {
  const parent = await mkdtemp(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'panda-important-recovery-'));
  roots.push(parent);
  const root = path.join(parent, 'scope.pandastage');
  const projects = new ProjectService();
  const { project: created } = await projects.create(root, { name: 'Formal' });
  const { project: formal } = await projects.save(root, { ...buildProject(), id: created.id }, 0);
  const original = await readFile(path.join(root, 'project.json'), 'utf8');
  let published!: () => void;
  const checkpoint = new Promise<void>(resolve => { published = resolve; });
  const recovery = new RecoveryService({
    nowMs: () => 4_102_444_800_025,
    fileSystem: new RecoveryFileSystemService({ beforeAtomicReplace: () => published() }),
  });
  const autosave = new AutosaveService({ recoveryService: recovery, clock });
  autosave.track({ projectRoot: root, project: formal, revision: 0, dirty: false });
  const named = editShotTake(formal, formal.shots[0]!.id, { kind: 'fork', name: '导演保留版' });
  autosave.update({ projectRoot: root, project: named, revision: 1, dirty: true });
  // No timer or manual tick initiated the first write.
  await checkpoint;
  await autosave.stop(root);
  const latest = await recovery.detectLatest(root, formal);
  expect(latest?.project.shotTakes).toEqual(named.shotTakes);
  expect(latest?.protectedVersion).toBe(true);
  expect(await readFile(path.join(root, 'project.json'), 'utf8')).toBe(original);
  await expect(recovery.discardCandidate(root, latest!.recoveryFilePath, formal.id)).rejects.toThrow('named or finalized version');
  expect(await stat(latest!.recoveryFilePath)).toBeTruthy();
  // Preserve the named versions via the normal formal save; only then can the
  // now redundant historical artifact be removed. The approved/important shot
  // material and original/unrelated files are not touched by this cleanup.
  const originalSource = path.join(root, 'original.keep');
  await writeFile(originalSource, 'authorized synthetic source');
  await projects.save(root, named, 0);
  const formalNamed = (await projects.open(root)).project;
  const namedBytes = await readFile(path.join(root, 'project.json'), 'utf8');
  expect(await recovery.discardCandidate(root, latest!.recoveryFilePath, formal.id)).toBe(latest?.artifactBytes);
  expect((await projects.open(root)).project.shotTakes).toEqual(formalNamed.shotTakes);
  expect(await readFile(path.join(root, 'project.json'), 'utf8')).toBe(namedBytes);
  expect(await readFile(originalSource, 'utf8')).toBe('authorized synthetic source');
});

it('acknowledges only a durable exact named checkpoint and retains it across rapid undo, rotation and formal cleanup', async () => {
  const parent = await mkdtemp(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'panda-important-race-'));
  roots.push(parent);
  const root = path.join(parent, 'scope.pandastage');
  const projects = new ProjectService();
  const { project: created } = await projects.create(root, { name: 'Formal' });
  const { project: formal } = await projects.save(root, { ...buildProject(), id: created.id }, 0);
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const released = new Promise<void>(resolve => { release = resolve; });
  let first = true;
  const recovery = new RecoveryService({
    nowMs: () => 4_102_444_800_025,
    fileSystem: new RecoveryFileSystemService({ async beforeAtomicReplace() {
      if (!first) return;
      first = false;
      enter();
      await released;
    } }),
  });
  const autosave = new AutosaveService({ recoveryService: recovery, clock });
  autosave.track({ projectRoot: root, project: formal, revision: 0, dirty: false });
  const named = editShotTake(formal, formal.shots[0]!.id, { kind: 'fork', name: '不可丢失的安排' });
  let acknowledged = false;
  const ack = autosave.updateAndCheckpoint({ projectRoot: root, project: named, revision: 1, dirty: true }).then(() => { acknowledged = true; });
  await entered;
  expect(acknowledged).toBe(false);
  // Change the live snapshot while the important revision is in-flight.
  autosave.update({ projectRoot: root, project: formal, revision: 2, dirty: false });
  release();
  await ack;
  const retained = await recovery.detectLatest(root, formal, { excludeFileNames: autosave.getSessionWrittenRecoveryFileNames(root) });
  expect(retained?.project.shotTakes).toEqual(named.shotTakes);
  expect(retained?.protectedVersion).toBe(true);

  const later = { ...formal, name: 'Later ordinary edit' };
  autosave.update({ projectRoot: root, project: later, revision: 3, dirty: true });
  await autosave.tick(root);
  await projects.save(root, later, 0);
  const retainedNames = await recovery.cleanupAfterFormalSave(root, formal.id);
  expect(retainedNames.has(path.basename(retained!.recoveryFilePath))).toBe(true);
  expect(await stat(retained!.recoveryFilePath)).toBeTruthy();
  expect((await readdir(path.join(root, 'recovery'))).filter(name => name.endsWith('.json'))).toEqual([path.basename(retained!.recoveryFilePath)]);
  await autosave.stop(root);

  // Both legacy writer rotation and scoped formal cleanup must protect the
  // same named version, including a new manifest timestamp collision.
  const legacy = await recovery.writeRecovery(root, later);
  expect(legacy.recoveryFilePath).not.toBe(retained!.recoveryFilePath);
  expect(await stat(retained!.recoveryFilePath)).toBeTruthy();
  const scoped = await recovery.cleanupAfterFormalSave(root, formal.id, { onlyFileNames: new Set([
    path.basename(retained!.recoveryFilePath), path.basename(legacy.recoveryFilePath),
  ]) });
  expect(scoped.has(path.basename(retained!.recoveryFilePath))).toBe(true);
  await expect(stat(legacy.recoveryFilePath)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('rotates only replaceable session snapshots after a named Take is deleted from the live draft', async () => {
  const parent = await mkdtemp(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'panda-important-rotation-'));
  roots.push(parent);
  const root = path.join(parent, 'scope.pandastage');
  const projects = new ProjectService();
  const { project: created } = await projects.create(root, { name: 'Formal' });
  const { project: formal } = await projects.save(root, { ...buildProject(), id: created.id }, 0);
  const recovery = new RecoveryService({ nowMs: () => 4_102_444_800_025 });
  const autosave = new AutosaveService({ recoveryService: recovery, clock });
  autosave.track({ projectRoot: root, project: formal, revision: 0, dirty: false });
  const named = editShotTake(formal, formal.shots[0]!.id, { kind: 'fork', name: '保留的版本' });
  await autosave.updateAndCheckpoint({ projectRoot: root, project: named, revision: 1, dirty: true });
  const namedFile = [...autosave.getSessionWrittenRecoveryFileNames(root)][0]!;
  expect(namedFile).toBeTruthy();
  const originalName = named.shotTakes![0]!.takes.find(row => row.name !== '保留的版本')!;
  const selected = editShotTake(named, formal.shots[0]!.id, { kind: 'switch', takeId: originalName.id });
  const deleted = editShotTake(selected, formal.shots[0]!.id, {
    kind: 'delete', takeId: named.shotTakes![0]!.activeId, confirm: true,
  });
  await autosave.updateAndCheckpoint({ projectRoot: root, project: deleted, revision: 2, dirty: true });
  expect(autosave.getSessionWrittenRecoveryFileNames(root).has(namedFile)).toBe(false);
  const historical = await recovery.detectLatest(root, formal, { excludeFileNames: autosave.getSessionWrittenRecoveryFileNames(root) });
  expect(historical?.project.shotTakes).toEqual(named.shotTakes);
  const current = [...autosave.getSessionWrittenRecoveryFileNames(root)][0]!;
  // Replace the ordinary recent snapshot by a substantive edit of the same
  // remaining version and preserve the named archive (not a second active Take).
  await autosave.updateAndCheckpoint({ projectRoot: root, project: { ...deleted, name: 'Current' }, revision: 3, dirty: true });
  await autosave.tick(root);
  expect(await stat(path.join(root, 'recovery', namedFile))).toBeTruthy();
  await expect(stat(path.join(root, 'recovery', current))).rejects.toMatchObject({ code: 'ENOENT' });
  await autosave.stop(root);
});

it('does not acknowledge a failed important checkpoint, and retries the same accepted immutable revision', async () => {
  const parent = await mkdtemp(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'panda-important-failure-'));
  roots.push(parent);
  const root = path.join(parent, 'scope.pandastage');
  const projects = new ProjectService();
  const { project: created } = await projects.create(root, { name: 'Formal' });
  const { project: formal } = await projects.save(root, { ...buildProject(), id: created.id }, 0);
  let fail = true;
  const recovery = new RecoveryService({
    nowMs: () => 4_102_444_800_025,
    fileSystem: new RecoveryFileSystemService({ beforeAtomicReplace() {
      if (fail) throw new Error('important checkpoint interrupted before publish');
    } }),
  });
  const autosave = new AutosaveService({ recoveryService: recovery, clock });
  autosave.track({ projectRoot: root, project: formal, revision: 0, dirty: false });
  const named = editShotTake(formal, formal.shots[0]!.id, { kind: 'fork', name: '重试必须一致' });
  const request = { projectRoot: root, project: named, revision: 1, dirty: true };
  await expect(autosave.updateAndCheckpoint(request)).rejects.toThrow('important checkpoint interrupted');
  expect(await recovery.detectLatest(root, formal)).toBeNull();
  fail = false;
  await expect(autosave.updateAndCheckpoint(request)).resolves.toEqual(expect.any(String));
  expect((await recovery.detectLatest(root, formal))?.project.shotTakes).toEqual(named.shotTakes);
  await autosave.stop(root);
});

it('rediscovers unique important versions after restart at the formal timestamp and after clock rollback, without permitting stale overwrite', async () => {
  const parent = await mkdtemp(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'panda-important-clock-'));
  roots.push(parent);
  const root = path.join(parent, 'scope.pandastage');
  const projects = new ProjectService();
  const { project: created } = await projects.create(root, { name: 'Formal' });
  const { project: formal } = await projects.save(root, { ...buildProject(), id: created.id }, 0);
  const filesystem = new RecoveryFileSystemService();
  const mtime = await filesystem.projectModifiedAtMs(root);
  const a = editShotTake(formal, formal.shots[0]!.id, { kind: 'fork', name: '与正式同毫秒' });
  const b = editShotTake(formal, formal.shots[0]!.id, { kind: 'fork', name: '系统时钟回拨' });
  const sameMillisecond = await new RecoveryService({ nowMs: () => mtime }).writeRecovery(root, a);
  const clockRollback = await new RecoveryService({ nowMs: () => mtime - 10_000 }).writeRecovery(root, b);
  // No live AutosaveService or knownPending list after restart.
  const reopened = new RecoveryService();
  const result = await reopened.detectLatest(root, (await projects.open(root)).project);
  expect(result?.recoveryFilePath).toBe(sameMillisecond.recoveryFilePath);
  expect(result?.staleAgainstFormal).toBe(true);
  expect(result?.protectedVersion).toBe(true);
  expect(result?.protectedVersions).toEqual([
    { recoveryFilePath: sameMillisecond.recoveryFilePath, savedAtMs: mtime, staleAgainstFormal: true, snapshotSha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
    { recoveryFilePath: clockRollback.recoveryFilePath, savedAtMs: mtime - 10_000, staleAgainstFormal: true, snapshotSha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
  ]);
  for (const snapshot of [sameMillisecond, clockRollback]) {
    await expect(reopened.restore(root, snapshot.recoveryFilePath, formal.id)).rejects.toMatchObject({ code: 'RECOVERY_STALE' });
    await expect(reopened.discardCandidate(root, snapshot.recoveryFilePath, formal.id)).rejects.toThrow('named or finalized version');
  }
  // Neither a same-ms ordinary snapshot nor a rollback ordinary snapshot
  // receives this exception to the existing freshness rule.
  await new RecoveryService({ nowMs: () => mtime - 20_000 }).writeRecovery(root, { ...formal, name: 'Ordinary stale' });
  const ordinaryOnly = await reopened.detectLatest(root, formal, {
    excludeFileNames: new Set([path.basename(sameMillisecond.recoveryFilePath), path.basename(clockRollback.recoveryFilePath)]),
  });
  expect(ordinaryOnly).toBeNull();
  expect((await projects.open(root)).project).toEqual(formal);
});

it('copies only a pinned historical named version into an independently reopenable root', async () => {
  const parent = await mkdtemp(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'panda-historic-copy-'));
  roots.push(parent);
  const root = path.join(parent, 'scope.pandastage');
  const projects = new ProjectService();
  const { project: created } = await projects.create(root, { name: 'Formal' });
  const seed = buildProject();
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const assets = seed.assets.map(asset => ({ ...asset, relativePath: 'assets/' + asset.relativePath, sha256 }));
  await Promise.all(assets.map(asset => writeFile(path.join(root, asset.relativePath), bytes)));
  const { project: formal } = await projects.save(root, { ...seed, id: created.id, assets }, 0);
  const original = await readFile(path.join(root, 'project.json'));
  const mtime = await new RecoveryFileSystemService().projectModifiedAtMs(root);
  const historical = editShotTake(formal, formal.shots[0]!.id, { kind: 'fork', name: '独立历史' });
  const recovery = new RecoveryService({ nowMs: () => mtime - 1000 });
  const snapshot = await recovery.writeRecovery(root, historical);
  const detected = (await recovery.detectLatest(root, formal))!.protectedVersions![0]!;
  const request = { projectRoot: root, projectId: formal.id, recoveryFilePath: snapshot.recoveryFilePath,
    savedAtMs: detected.savedAtMs, snapshotSha256: detected.snapshotSha256!, parentDirectory: parent, projectName: 'Recovered',
    operationId: randomUUID(), action: 'copy' as const };
  const copy = (input: typeof request | (Omit<typeof request, 'action'> & { action: 'inspect' })) =>
    projects.copyProtectedRecovery(input, formalProject => recovery.readProtectedCopy(input, formalProject));
  const output = await copy(request);
  expect(output.project.id).toBe(request.operationId);
  expect(output.project.shotTakes).toEqual(historical.shotTakes);
  expect((await new ProjectService().openReadOnly(output.projectRoot)).project).toEqual(output.project);
  for (const asset of assets) expect(await readFile(path.join(output.projectRoot, asset.relativePath))).toEqual(bytes);
  expect(await copy({ ...request, action: 'inspect' })).toEqual(output);
  await expect(copy(request)).rejects.toThrow();
  expect(await readFile(path.join(root, 'project.json'))).toEqual(original);
  await expect(recovery.restore(root, snapshot.recoveryFilePath, formal.id)).rejects.toMatchObject({ code: 'RECOVERY_STALE' });
  await expect(copy({ ...request, projectName: 'Bad hash', snapshotSha256: '0'.repeat(64) })).rejects.toThrow('identity');
  await writeFile(path.join(root, assets[0]!.relativePath), 'different current bytes');
  await expect(copy({ ...request, projectName: 'Mutated', operationId: randomUUID() })).rejects.toMatchObject({
    message: expect.stringContaining('bytes changed'), reason: 'changed', relativePath: assets[0]!.relativePath,
  });
  await rm(path.join(root, assets[0]!.relativePath));
  await expect(copy({ ...request, projectName: 'Missing', operationId: randomUUID() })).rejects.toMatchObject({
    message: expect.stringContaining('bytes missing'), reason: 'missing', relativePath: assets[0]!.relativePath,
  });
  await writeFile(path.join(root, assets[0]!.relativePath), bytes);
  const unpinned = { ...historical, assets: historical.assets.map((asset, index) => index ? asset : { ...asset, sha256: undefined }) };
  const other = new RecoveryService({ nowMs: () => mtime - 500 });
  const unpinnedSnapshot = await other.writeRecovery(root, unpinned);
  const unpinnedHeader = (await other.detectLatest(root, formal))!.protectedVersions!
    .find(item => item.recoveryFilePath === unpinnedSnapshot.recoveryFilePath)!;
  await expect(copy({ ...request, projectName: 'Unpinned', operationId: randomUUID(), recoveryFilePath: unpinnedHeader.recoveryFilePath,
    savedAtMs: unpinnedHeader.savedAtMs, snapshotSha256: unpinnedHeader.snapshotSha256! })).rejects.toMatchObject({
    message: expect.stringContaining('no recorded SHA'), reason: 'unverified', relativePath: assets[0]!.relativePath,
  });
  expect(await readdir(parent)).toEqual(expect.arrayContaining(['scope.pandastage', 'Recovered.pandastage']));
  expect(await readdir(parent)).not.toEqual(expect.arrayContaining(['Mutated.pandastage']));
  expect(await readdir(parent)).not.toEqual(expect.arrayContaining(['Missing.pandastage']));
  expect(await readdir(parent)).not.toEqual(expect.arrayContaining(['Unpinned.pandastage']));
  // The previous source can now be formally settled or even removed, yet the
  // exact committed copy can be checked without replaying the write.
  await rm(root, { recursive: true });
  const inspect = { ...request, action: 'inspect' as const };
  await expect(projects.copyProtectedRecovery(inspect, async () => { throw new Error('Must not read source for inspect'); })).resolves.toEqual(output);
  await expect(copy({ ...inspect, snapshotSha256: 'b'.repeat(64) })).rejects.toThrow('unknown or changed');
  await expect(copy({ ...inspect, projectName: 'Never published' })).rejects.toThrow();
  await writeFile(path.join(output.projectRoot, assets[0]!.relativePath), 'mutated result bytes');
  await expect(copy(inspect)).rejects.toThrow('bytes changed');
});

describe('verified checkpoint proof reuse (#2749)', () => {
  it('reuses process-owned checkpoint proof across consecutive delta ticks with zero disk re-hash and zero delta re-read', async () => {
    const parent = await mkdtemp(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'panda-checkpoint-proof-'));
    roots.push(parent);
    const root = path.join(parent, 'continuous.pandastage');
    const projects = new ProjectService();
    const { project: created } = await projects.create(root, { name: 'Continuous edits' });
    const seed = buildProject();
    const { project: formal } = await projects.save(root, {
      ...seed,
      id: created.id,
      shots: Array.from({ length: 30 }, (_, index) => ({
        ...seed.shots[0]!,
        id: `51000000-0000-4000-8000-${(index + 1).toString().padStart(12, '0')}`,
        name: `Shot ${index + 1}`,
      })),
    }, 0);

    let now = 4_102_444_900_000;
    const files = new RecoveryFileSystemService();
    const readTextSpy = vi.spyOn(files, 'readText');
    const recovery = new RecoveryService({ nowMs: () => now, fileSystem: files });
    const autosave = new AutosaveService({ recoveryService: recovery, clock });
    autosave.track({ projectRoot: root, project: formal, revision: 0, openInstanceId: 1, dirty: false });
    let token = autosave.update({ projectRoot: root, project: formal, revision: 0, openInstanceId: 1, dirty: false });

    const editShot = (baseRevision: number, index: number, name: string) => {
      const current = autosave.getProjectSnapshot(root)!.project;
      const shot = current.shots[index]!;
      token = autosave.updateShots({
        projectRoot: root,
        projectId: formal.id,
        openInstanceId: 1,
        baseToken: token,
        baseRevision,
        revision: baseRevision + 1,
        dirty: true,
        updatedAt: formal.updatedAt,
        replacements: [{ index, shot: { ...shot, name } }],
      });
    };

    // Cycle 1: writes full v1 checkpoint.
    editShot(0, 0, 'Shot 1 initial edit');
    await autosave.tick(root);
    const afterFull = files.getMetrics();
    expect(afterFull.checkpointHashCount).toBe(0);
    expect(afterFull.checkpointHashedBytes).toBe(0);
    expect(afterFull.writtenBytes).toBeGreaterThan(0);

    // Cycle 2 (30s later): edits Shot 4 -> delta links checkpoint with 0 disk hash and 0 manifest re-read.
    now += 30_000;
    editShot(1, 3, 'Shot 4 cycle 2');
    await autosave.tick(root);
    const afterDelta1 = files.getMetrics();
    expect(afterDelta1.checkpointProofReuseCount).toBe(1);
    expect(afterDelta1.checkpointHashCount).toBe(0);
    expect(afterDelta1.checkpointHashedBytes).toBe(0);
    expect(afterDelta1.manifestReadCount).toBe(0);
    expect(readTextSpy).not.toHaveBeenCalled();

    // Idle cycle with no edits: must not write anything.
    now += 30_000;
    const writtenBeforeIdle = afterDelta1.writtenBytes;
    await autosave.tick(root);
    expect(files.getMetrics().writtenBytes).toBe(writtenBeforeIdle);

    // Cycle 3 (30s later): edits Shot 9 -> still reuses proof with 0 disk hash and 0 manifest re-read.
    now += 30_000;
    editShot(2, 8, 'Shot 9 cycle 3');
    await autosave.tick(root);
    const afterDelta2 = files.getMetrics();
    expect(afterDelta2.checkpointProofReuseCount).toBe(2);
    expect(afterDelta2.checkpointHashCount).toBe(0);
    expect(afterDelta2.checkpointHashedBytes).toBe(0);
    expect(afterDelta2.manifestReadCount).toBe(0);
    expect(readTextSpy).not.toHaveBeenCalled();

    // Close & reopen recovers both edited shots from the single foundation.
    await autosave.stop(root);
    const reopened = await new RecoveryService().detectLatest(root, formal);
    expect(reopened).not.toBeNull();
    expect(reopened!.project.shots[0]?.name).toBe('Shot 1 initial edit');
    expect(reopened!.project.shots[3]?.name).toBe('Shot 4 cycle 2');
    expect(reopened!.project.shots[8]?.name).toBe('Shot 9 cycle 3');

    // cleanupAfterFormalSave with already-validated formalProject does not re-read project.json.
    const cleanupFiles = new RecoveryFileSystemService();
    const cleanupReads = vi.spyOn(cleanupFiles, 'readText');
    const cleanupRecovery = new RecoveryService({ fileSystem: cleanupFiles });
    await projects.save(root, reopened!.project, 0);
    const retained = await cleanupRecovery.cleanupAfterFormalSave(root, formal.id, {
      onlyFileNames: new Set([path.basename(reopened!.recoveryFilePath)]),
      formalProject: reopened!.project,
    });
    expect(retained.size).toBe(0);
    expect(
      cleanupReads.mock.calls.some(([filePath]) => path.basename(filePath) === 'project.json'),
    ).toBe(false);
  });

  it('re-verifies on writable alias, same-size swap, and post-restart missing proof without trusting modified files', async () => {
    const parent = await mkdtemp(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'panda-checkpoint-tamper-'));
    roots.push(parent);
    const root = path.join(parent, 'tamper.pandastage');
    const projects = new ProjectService();
    const { project: created } = await projects.create(root, { name: 'Tamper checks' });
    const seed = buildProject();
    const { project: formal } = await projects.save(root, {
      ...seed,
      id: created.id,
      shots: Array.from({ length: 24 }, (_, index) => ({
        ...seed.shots[0]!,
        id: `52000000-0000-4000-8000-${(index + 1).toString().padStart(12, '0')}`,
        name: `Shot ${index + 1}`,
      })),
    }, 0);

    let now = 4_102_444_950_000;
    const files = new RecoveryFileSystemService();
    const recovery = new RecoveryService({ nowMs: () => now, fileSystem: files });
    const autosave = new AutosaveService({ recoveryService: recovery, clock });
    autosave.track({ projectRoot: root, project: formal, revision: 0, openInstanceId: 1, dirty: false });
    let token = autosave.update({ projectRoot: root, project: formal, revision: 0, openInstanceId: 1, dirty: false });

    const editShot = (baseRevision: number, index: number, name: string) => {
      const current = autosave.getProjectSnapshot(root)!.project;
      const shot = current.shots[index]!;
      token = autosave.updateShots({
        projectRoot: root,
        projectId: formal.id,
        openInstanceId: 1,
        baseToken: token,
        baseRevision,
        revision: baseRevision + 1,
        dirty: true,
        updatedAt: formal.updatedAt,
        replacements: [{ index, shot: { ...shot, name } }],
      });
    };

    // Establish full checkpoint + first delta.
    editShot(0, 0, 'Base edit');
    await autosave.tick(root);
    now += 30_000;
    editShot(1, 1, 'Delta 1');
    await autosave.tick(root);
    expect(files.getMetrics().checkpointHashCount).toBe(0);
    expect(files.getMetrics().checkpointProofReuseCount).toBe(1);

    const delta1File = [...autosave.getSessionWrittenRecoveryFileNames(root)][0]!;
    const delta1Path = path.join(root, 'recovery', delta1File);
    const delta1Json = JSON.parse(await readFile(delta1Path, 'utf8'));
    const companion1Path = recoveryCheckpointPath(delta1Path, delta1Json.checkpointNonce);

    // 1) Writable hard-link alias (nlink > 1): forces re-verification of that checkpoint.
    const aliasPath = path.join(parent, 'writable-alias.checkpoint');
    await link(companion1Path, aliasPath);
    now += 30_000;
    editShot(2, 2, 'Delta after alias');
    await autosave.tick(root);
    expect(files.getMetrics().checkpointHashCount).toBe(1);
    expect(files.getMetrics().checkpointProofReuseCount).toBe(1);

    // Mutate bytes through the writable alias (same byte size!) -> next tick MUST NOT trust it.
    const originalBytes = await readFile(aliasPath);
    const tamperedSameSize = Buffer.from(originalBytes);
    tamperedSameSize[tamperedSameSize.length - 2] = tamperedSameSize[tamperedSameSize.length - 2] === 0x20 ? 0x09 : 0x20;
    await writeFile(aliasPath, tamperedSameSize);
    expect((await stat(aliasPath)).size).toBe(originalBytes.length);

    // Cleanup of a tampered historical candidate must retain the questionable record.
    const tamperedDeltaFile = [...autosave.getSessionWrittenRecoveryFileNames(root)][0]!;
    const retainedTampered = await new RecoveryService().cleanupAfterFormalSave(root, formal.id, {
      onlyFileNames: new Set([tamperedDeltaFile]),
      formalProject: formal,
    });
    expect(retainedTampered.has(tamperedDeltaFile)).toBe(true);
    expect(await stat(path.join(root, 'recovery', tamperedDeltaFile))).toBeTruthy();

    // Next autosave tick detects tampered checkpoint and falls back to fresh full v1 snapshot.
    now += 30_000;
    editShot(3, 3, 'Repair after alias tamper');
    await autosave.tick(root);
    expect(await stat(path.join(root, 'recovery', tamperedDeltaFile))).toBeTruthy();
    const repairedAfterAlias = [...autosave.getSessionWrittenRecoveryFileNames(root)][0]!;
    expect(JSON.parse(await readFile(path.join(root, 'recovery', repairedAfterAlias), 'utf8')).schemaVersion).toBe(1);
    expect(files.getMetrics().checkpointHashCount).toBe(2);

    // 2) Same-size in-place overwrite immediately after write -> proof invalidated, falls back to full v1.
    const fullPath = path.join(root, 'recovery', repairedAfterAlias);
    const fullBytes = await readFile(fullPath);
    const inPlaceTampered = Buffer.from(fullBytes);
    inPlaceTampered[0] = 0x58; // 'X', exact same byte length
    await writeFile(fullPath, inPlaceTampered);
    expect((await stat(fullPath)).size).toBe(fullBytes.length);

    now += 30_000;
    editShot(4, 4, 'Repair after same-size in-place');
    await autosave.tick(root);
    const repairedAfterInPlace = [...autosave.getSessionWrittenRecoveryFileNames(root)][0]!;
    expect(JSON.parse(await readFile(path.join(root, 'recovery', repairedAfterInPlace), 'utf8')).schemaVersion).toBe(1);
    expect(files.getMetrics().checkpointHashCount).toBe(3);

    // 3) Same-size atomic file swap (different inode) -> proof invalidated, falls back to full v1.
    const full2Path = path.join(root, 'recovery', repairedAfterInPlace);
    const full2Bytes = await readFile(full2Path);
    const swapTmp = path.join(parent, 'same-size-swap.tmp');
    const swapped = Buffer.from(full2Bytes);
    swapped[0] = 0x59; // 'Y', exact same byte length
    await writeFile(swapTmp, swapped);
    await rename(swapTmp, full2Path);
    expect((await stat(full2Path)).size).toBe(full2Bytes.length);

    now += 30_000;
    editShot(5, 5, 'Repair after same-size swap');
    await autosave.tick(root);
    const repairedAfterSwap = [...autosave.getSessionWrittenRecoveryFileNames(root)][0]!;
    expect(JSON.parse(await readFile(path.join(root, 'recovery', repairedAfterSwap), 'utf8')).schemaVersion).toBe(1);
    expect(files.getMetrics().checkpointHashCount).toBe(4);

    // 4) Post-restart missing proof (fresh RecoveryFileSystemService instance) -> re-verifies via SHA-256.
    const restartedFiles = new RecoveryFileSystemService();
    const full3Path = path.join(root, 'recovery', repairedAfterSwap);
    const full3Bytes = await readFile(full3Path);
    const full3Sha = createHash('sha256').update(full3Bytes).digest('hex');
    const syntheticTarget = path.join(root, 'recovery', `${formal.id}.${now + 30_000}.recovery.json`);
    const nonce = randomUUID();
    expect(await restartedFiles.linkRecoveryCheckpoint(root, full3Path, syntheticTarget, nonce, full3Sha)).toBe(true);
    expect(restartedFiles.getMetrics().checkpointHashCount).toBe(1);
    expect(restartedFiles.getMetrics().checkpointProofReuseCount).toBe(0);
    await restartedFiles.removeFile(recoveryCheckpointPath(syntheticTarget, nonce));

    await autosave.stop(root);
  });

  it('fast-paths identical immutable objects in hasUnsettledImportantVersion while detecting real Take, Final, and catalog changes', () => {
    const base = buildProject();
    const withTake = editShotTake(base, base.shots[0]!.id, { kind: 'fork', name: 'Take A' });
    const withFinal = {
      ...withTake,
      shotFinals: [{ shotId: withTake.shots[0]!.id, ...captureShotInputs(withTake, withTake.shots[0]!) }],
    };

    const stringifySpy = vi.spyOn(JSON, 'stringify');
    try {
      // Exact same immutable project skips all serialization.
      expect(hasUnsettledImportantVersion(withFinal, withFinal)).toBe(false);
      expect(stringifySpy).not.toHaveBeenCalled();

      // Edited unrelated shot keeping shared immutable catalogs & unaffected Take shot skips catalog serialization.
      const clonedWithSameRefs = {
        ...withFinal,
        name: 'Renamed only',
      };
      expect(hasUnsettledImportantVersion(withFinal, clonedWithSameRefs)).toBe(false);
      expect(stringifySpy.mock.calls.some(([arg]) => arg === withFinal.assets)).toBe(false);
      expect(stringifySpy.mock.calls.some(([arg]) => arg === withFinal.characters)).toBe(false);
    } finally {
      stringifySpy.mockRestore();
    }

    // Real changes to Take, Final, or shared catalogs MUST still be detected.
    const changedAssetCatalog = {
      ...withFinal,
      assets: withFinal.assets.map((asset, idx) => idx === 0 ? { ...asset, name: `${asset.name} changed` } : asset),
    };
    expect(hasUnsettledImportantVersion(withFinal, changedAssetCatalog)).toBe(true);

    const droppedFinal = { ...withFinal, shotFinals: [] };
    expect(hasUnsettledImportantVersion(withFinal, droppedFinal)).toBe(true);

    const renamedTake = {
      ...withFinal,
      shotTakes: withFinal.shotTakes!.map(set => ({
        ...set,
        takes: set.takes.map(t => ({ ...t, name: `${t.name} renamed` })),
      })),
    };
    expect(hasUnsettledImportantVersion(withFinal, renamedTake)).toBe(true);
  });
});
