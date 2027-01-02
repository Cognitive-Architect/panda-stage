import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { isFlaGraphicDefinition } from '../../src/domain';
import { ProjectService } from '../../src/main/services/ProjectService';
import { RecoveryFileSystemService } from '../../src/main/services/RecoveryFileSystemService';
import { RecoveryService } from '../../src/main/services/RecoveryService';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildSourceGraphicFixture } from '../helpers/nativeGraphicProject';

it('retains the nearest undo for a trial animation larger than the history budget after restart', async () => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'trial-undo-'));
  const root = path.join(parent, 'large.pandastage');
  try {
    const { project } = buildSourceGraphicFixture();
    const graphic = project.animations[0]!;
    if (!isFlaGraphicDefinition(graphic)) throw Error();
    const node = graphic.structure!.frames[0]!.layers[0]!.nodes[0]!;
    node.clipPaths = [{ shapes: [{ shapeId: 'large-mask', worldTransform: node.localTransform,
      pathData: Array<string>(16).fill('M0 0 L1 1 Z'.padEnd(512 * 1024)) }] }];
    expect(JSON.stringify(graphic).length).toBeGreaterThan(8 * 1024 * 1024);
    const initial = await new ProjectService().create(root, { name: 'Large' });
    await writeFile(initial.projectFilePath, JSON.stringify(project));
    async function open() {
      const files = new RecoveryFileSystemService({}, path.join(parent, 'trials'));
      const service = new ProjectService({ structureFiles: true, onTrialOpen: (source, version) => files.trackTrial(source, version) });
      const document = await service.open(root);
      const store = new EditorProjectStore();
      store.open(root, document.project);
      return { store, recovery: new RecoveryService({ fileSystem: files, nowMs: () => Date.now() + 5000 }) };
    }
    const { store, recovery } = await open();
    store.editProject(before => ({ ...before, animations: before.animations.map(item => ({ ...item, name: '试改' })) }));
    store.editProject(before => ({ ...before, animations: before.animations.map(item => ({ ...item, name: '再试改' })) }));
    const trial = store.getSnapshot()!.project;
    const saved = store.getSavedProjectSnapshot()!.project;
    const trialHistory = store.history.trialHistory(trial, saved);
    expect(trialHistory?.length).toBeLessThan(1024);
    const { candidate } = await recovery.writeSessionRecovery(root, trial, new Set(), undefined,
      { shotId: null, scopeKey: 'trial', timeMs: 0, selectedLayerIds: [], primaryLayerId: null, trialHistory }, saved);
    const restart = await open();
    const found = await restart.recovery.restore(root, candidate.recoveryFilePath, project.id);
    restart.store.restore(found.project, found.editingContext?.trialHistory);
    expect(restart.store.getSnapshot()?.dirty).toBe(true);
    expect(restart.store.getSnapshot()?.project.animations[0]?.name).toBe('再试改');
    expect(restart.store.undo()).toBe(true);
    expect(restart.store.getSnapshot()?.project.animations[0]?.name).toBe('试改');
    expect(restart.store.redo()).toBe(true);
    expect(restart.store.getSnapshot()?.project.animations[0]?.name).toBe('再试改');
    expect(restart.store.undo()).toBe(true);
    expect(restart.store.undo()).toBe(true);
    expect(restart.store.getSnapshot()?.project.animations[0]?.name).toBe(graphic.name);
    expect(restart.store.redo()).toBe(true);
    expect(restart.store.getSnapshot()?.project.animations[0]?.name).toBe('试改');
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});
