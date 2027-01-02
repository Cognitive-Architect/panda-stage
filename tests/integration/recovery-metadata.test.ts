import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { buildProject } from '../unit/domain/testProject';
import { AutosaveService } from '../../src/main/services/AutosaveService';
import { RecoveryService } from '../../src/main/services/RecoveryService';
import { AutosaveShotUpdateRequestSchema } from '../../src/shared/recovery-api';
import { buildAutosaveShotUpdate } from '../../src/renderer/features/recovery/buildAutosaveShotUpdate';

it('coalesces ordinary project metadata and shot edits into one restartable delta', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'metadata-recovery-'));
  const seed = buildProject();
  const formal = { ...seed, shots: Array.from({ length: 8 }, (_, i) => ({
    ...seed.shots[0]!, id: i ? crypto.randomUUID() : seed.shots[0]!.id,
  })) };
  const file = path.join(root, 'project.json');
  const recovery = new RecoveryService({ nowMs: () => 4102444800000 });
  const service = new AutosaveService({ recoveryService: recovery });
  try {
    await writeFile(file, JSON.stringify(formal));
    const base = { projectRoot: root, project: formal, dirty: false, openInstanceId: 1, revision: 0 };
    service.track(base);
    let previous = { ...base, dirty: true, revision: 1, project: { ...formal, name: 'checkpoint' } };
    let token = service.update(previous);
    await service.tick(root);
    for (const name of ['intermediate', 'final']) {
      const next = { ...previous, revision: previous.revision + 1, project: { ...previous.project, name,
        shots: previous.project.shots.map((shot, i) => i ? shot : { ...shot, name }) } };
      const patch = AutosaveShotUpdateRequestSchema.parse(buildAutosaveShotUpdate({ snapshot: previous, token, instanceId: 1 }, next, 1));
      expect(patch).toMatchObject({ metadata: { name } });
      expect(AutosaveShotUpdateRequestSchema.safeParse({ ...patch, metadata: { shotFinals: [] } }).success).toBe(false);
      token = service.updateShots(patch);
      expect(() => service.updateShots(patch)).toThrow();
      previous = next;
    }
    await service.tick(root);
    await service.tick(root);
    const found = await new RecoveryService().detectLatest(root, formal);
    expect(found?.project).toEqual(previous.project);
    const receipt = JSON.parse(await readFile(found!.recoveryFilePath, 'utf8'));
    expect(receipt).toMatchObject({ schemaVersion: 3, metadata: { name: 'final' }, replacements: [{ index: 0 }] });
    expect(receipt).not.toHaveProperty('project');
    expect(await readFile(file, 'utf8')).toBe(JSON.stringify(formal));
  } finally {
    service.stopAll();
    await rm(root, { recursive: true, force: true });
  }
});
