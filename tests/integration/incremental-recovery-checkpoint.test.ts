import { appendFile, cp, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AutosaveService } from '../../src/main/services/AutosaveService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { RecoveryService } from '../../src/main/services/RecoveryService';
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
      });
    };

    edit(0, 0, 'First unsaved change');
    await main.tick(root);
    const baseline = (await recovery.detectLatest(root, formal))!;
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
    const delta = JSON.parse(await readFile(latest.recoveryFilePath, 'utf8'));
    expect(delta).toMatchObject({ schemaVersion: 2, replacements: [{ index: 17, shot: { name: 'Recovered delta only' } }] });
    expect(delta).not.toHaveProperty('project');
    const receiptStat = await stat(latest.recoveryFilePath);
    const companionPath = recoveryCheckpointPath(latest.recoveryFilePath, delta.checkpointNonce);
    const companionStat = await stat(companionPath);
    expect(receiptStat.size).toBeLessThan(baseStat.size / 4);
    expect(companionStat.ino).toBe(baseStat.ino);
    await expect(stat(baselinePath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(path.join(root, 'project.json'), 'utf8')).toBe(originalFormal);

    // The bytes required to recover travel with the checkout even when copy
    // breaks hardlink sharing and project.json subsequently changes elsewhere.
    const copy = path.join(parent, 'copied.pandastage');
    await cp(root, copy, { recursive: true });
    await projects.save(copy, { ...formal, name: 'Later independent formal edit' }, 0);
    const copiedPath = path.join(copy, 'recovery', path.basename(latest.recoveryFilePath));
    expect((await new RecoveryService().restore(copy, copiedPath, formal.id)).project).toEqual(latest.project);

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
    await copiedRecovery.discardCandidate(copy, copiedPath, formal.id);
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
    expect(await readdir(path.join(root, 'recovery'))).toEqual([path.basename(repaired.recoveryFilePath)]);
    await main.discard(root, formal.id);
    expect(await readdir(path.join(root, 'recovery'))).toEqual([]);
    expect(await readFile(path.join(root, 'project.json'), 'utf8')).toBe(originalFormal);
  });
});
