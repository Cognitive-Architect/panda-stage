import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { buildProject, IDS } from '../unit/domain/testProject';
import { ProjectService } from '../../src/main/services/ProjectService';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { editShotTake } from '../../src/domain/services/ShotTakeService';
import { evaluateShotAtTime } from '../../src/domain/evaluate-shot-at-time';

it('keeps protected layers and the original take while weather, time and decor are saved and undone together', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'environment-'));
  const root = path.join(dir, 'night.pandastage');
  try {
    const files = new ProjectService();
    const original = buildProject();
    original.id = (await files.create(root, { name: original.name })).project.id;
    original.shots[0]!.layers[0]!.locked = true;
    original.shots[0]!.layers[2]!.locked = true;
    editor.open(root, original);
    const sessionId = crypto.randomUUID();
    const session = { sessionId, projectId: original.id, instanceId: editor.getProjectInstanceId()! };
    const before = editor.getSnapshot()!;
    const input = { cues: [
      { kind: 'time', layerId: IDS.layerBg, value: 'evening', from: 2 },
      { kind: 'weather', value: 'snow', from: 10, x: 120, y: 0, width: 170, height: 400 },
      { kind: 'decor', layerId: IDS.layerAsset, visible: false, from: 14, until: 30 },
      { kind: 'people', layerId: IDS.layerChar, visible: false, from: 30 },
    ] };
    const run = (name: string, fields = {}) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      requestId: crypto.randomUUID(), sessionId, appVersion: '0.1.0', deadlineMs: Date.now() + 10000,
      command: { name: 'shot.environment.' + name, session, shotId: IDS.shot, expectedRevision: before.revision, input, ...fields },
    }), () => true);
    const plan = run('plan', { previewInEditor: true });
    if (!plan.ok) throw Error(plan.message);
    expect(plan.data).toMatchObject({ previewed: true, applied: [0, 1, 2], held: [expect.objectContaining({ index: 3 })],
      layout: { drift: [] }, reviewOnly: false });
    const apply = { signature: plan.data.signature, takeName: '雪夜', activate: true };
    expect(run('apply', { ...apply, signature: '0'.repeat(64) }).ok).toBe(false);
    expect(editor.getSnapshot()).toBe(before);
    const result = run('apply', apply);
    if (!result.ok) throw Error(result.message);
    expect(run('apply', apply).ok).toBe(false);
    const after = editor.getSnapshot()!.project;
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots).toEqual(original.shots);
    expect(editor.redo()).toBe(true);
    await files.save(root, editor.getSnapshot()!.project);
    const reopened = (await files.openReadOnly(root)).project;
    expect(reopened.shots).toEqual(after.shots);
    const visible = (time: number) => evaluateShotAtTime(reopened.shots[0]!, time, reopened).layers.find(row => row.id === IDS.layerAsset)?.visible;
    expect([visible(500), visible(800), visible(1300)]).toEqual([true, false, true]);
    const day = reopened.shotTakes![0]!.takes[0]!.id;
    expect(editShotTake(reopened, IDS.shot, { kind: 'switch', takeId: day }).shots).toEqual(original.shots);
  } finally { editor.clear(); await rm(dir, { recursive: true, force: true }); }
});
