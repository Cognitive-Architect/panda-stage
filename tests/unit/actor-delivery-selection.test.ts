import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { expect, it, vi } from 'vitest';
import { ExportPreparationService } from '../../src/main/services/ExportPreparationService';
import { buildProject } from './domain/testProject';

const hooks = vi.hoisted(() => ({
  gate: undefined as { root: string; entered: () => void; release: Promise<void> } | undefined,
}));
vi.mock('node:fs/promises', async importOriginal => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return { ...original, realpath: async (file: Parameters<typeof original.realpath>[0]) => {
    const gate = hooks.gate;
    if (gate && String(file) === gate.root) {
      hooks.gate = undefined; gate.entered(); await gate.release;
    }
    return original.realpath(file);
  } };
});

it.each(['replace', 'cancel'] as const)('does not consume an old native actor output choice if the pending selection is %s during final async conflict check', async mode => {
  // The production selection canonicalizes the destination directory.
  // Windows temp roots can contain an 8.3 user-directory alias.
  const sandbox = await realpath(await mkdtemp(path.join(os.tmpdir(), 'panda-actor-choice-')));
  const root = path.join(sandbox, 'project');
  await mkdir(root);
  const project = buildProject();
  const service = new ExportPreparationService({ getCurrentProjectSnapshot: () => ({
    project, revision: 3, dirty: false, openInstanceId: 2,
  }) });
  const choose = (name: string) => service.selectOutput({
    projectRoot: root, projectId: project.id, projectName: project.name, openInstanceId: 2, videoFormat: 'webm',
  }, path.join(sandbox, name + '.webm'));
  let release!: () => void;
  try {
    const selected = await choose('old');
    if (selected.status !== 'selected') throw new Error('expected native output choice');
    let entered!: () => void;
    const waitForConflict = new Promise<void>(resolve => { entered = resolve; });
    hooks.gate = { root, entered, release: new Promise<void>(resolve => { release = resolve; }) };
    const pending = service.consumeActorBatchSelection(selected.selectionId, 3);
    // The barrier is inside outputConflictsWithProject, after its earlier
    // selection-token check and before synchronous final consumption.
    const rejection = expect(pending).rejects.toThrow('OUTPUT_TARGET_CHANGED');
    await waitForConflict;
    if (mode === 'replace') {
      const fresh = await choose('new');
      if (fresh.status !== 'selected') throw new Error('expected replacement choice');
      release(); await rejection;
      const consumed = await service.consumeActorBatchSelection(fresh.selectionId, 3);
      expect(consumed.outputPath).toBe(path.join(sandbox, 'new.webm'));
    } else {
      expect(await service.discard(selected.selectionId)).toBe(true);
      release(); await rejection;
      const fresh = await choose('after-cancel');
      if (fresh.status !== 'selected') throw new Error('expected independent choice');
      expect((await service.consumeActorBatchSelection(fresh.selectionId, 3)).outputPath).toBe(path.join(sandbox, 'after-cancel.webm'));
    }
  } finally {
    hooks.gate = undefined; release?.(); await service.dispose(); await rm(sandbox, { recursive: true, force: true });
  }
});
