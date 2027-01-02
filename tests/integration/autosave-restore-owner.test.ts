import { mkdtemp, realpath, rm, symlink, rename } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { AutosaveService } from '../../src/main/services/AutosaveService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { RecoveryService } from '../../src/main/services/RecoveryService';

it('adopts ordinary recovery at the opened directory alias, rejecting unrelated paths and retargeted aliases', async () => {
  const parent = await realpath(await mkdtemp(path.join(os.tmpdir(), 'restore-owner-')));
  const root = path.join(parent, 'original.pandastage');
  const alias = path.join(parent, 'alias.pandastage');
  const outside = path.join(parent, 'outside');
  const recovery = new RecoveryService({ nowMs: () => Date.now() + 5000 });
  const autosave = new AutosaveService({ recoveryService: recovery });
  try {
    const { project } = await new ProjectService().create(root, { name: '原稿' });
    await symlink(root, alias, 'junction');
    await symlink(path.join(root, 'recovery'), outside, 'junction');
    const saved = await recovery.writeRecovery(alias, { ...project, name: '恢复稿' });
    const restored = await recovery.restore(alias, saved.recoveryFilePath, project.id);
    autosave.track({ projectRoot: alias, project, revision: 0, dirty: false });
    // An unrelated shortcut to the same recovery directory is not the
    // candidate address of this open; refuse even though it resolves there.
    expect(autosave.issueRestoreAdoptionToken(alias, {
      ...restored, recoveryFilePath: path.join(outside, path.basename(saved.recoveryFilePath)),
    })).toBeNull();

    const valid = autosave.issueRestoreAdoptionToken(alias, restored);
    expect(valid).toMatch(/^[0-9a-f-]{36}$/u);
    await autosave.updateAndCheckpoint({ projectRoot: alias, project: restored.project, revision: 1, dirty: true,
      adoptedRecoveryFilePath: restored.recoveryFilePath, adoptedRecoveryToken: valid! });
    expect(autosave.getSettledRecoveryFileNames(alias, 'explicit-save')).toContain(path.basename(restored.recoveryFilePath));
    // The physical project still exists; simply retargeting its editor alias
    // must not authorize a new restore or settle its historical receipt.
    const historicalName = path.basename(restored.recoveryFilePath);
    autosave.markRecoverySettled(alias, new Set([historicalName]));
    const stale = autosave.issueRestoreAdoptionToken(alias, restored);
    expect(stale).toMatch(/^[0-9a-f-]{36}$/u);
    const originalAlias = path.join(parent, 'old-alias');
    await rename(alias, originalAlias);
    const foreign = path.join(parent, 'foreign.pandastage');
    await new ProjectService().create(foreign, { name: '外部工程' });
    await symlink(foreign, alias, 'junction');
    expect(autosave.issueRestoreAdoptionToken(alias, restored)).toBeNull();
    autosave.update({ projectRoot: alias, project: restored.project, revision: 2, dirty: true,
      adoptedRecoveryFilePath: restored.recoveryFilePath, adoptedRecoveryToken: stale! });
    expect(autosave.getSettledRecoveryFileNames(alias, 'explicit-save')).not.toContain(historicalName);
  } finally {
    await autosave.stopAll();
    await rm(parent, { recursive: true, force: true });
  }
});
