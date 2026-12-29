import { shotTakeOverrides } from '../../src/domain/services/RehearsalChanges';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { buildProject } from '../unit/domain/testProject';
import { ProjectService } from '../../src/main/services/ProjectService';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';

it.each([false, true])('previews, cancels and adopts a take in one history step, all = %s', async all => {
  const dir = await mkdtemp(path.join(tmpdir(), 'shot-mix-'));
  try {
    const root = path.join(dir, 'shot.pandastage');
    const project = buildProject();
    const shot = project.shots[0]!;
    const b = structuredClone(shot);
    b.layers[1]!.x += 80;
    b.layers[2]!.y -= 18;
    const id = crypto.randomUUID(), activeId = crypto.randomUUID();
    project.shotTakes = [{ shotId: shot.id, activeId, takes: [
      { id: activeId, name: '甲', overrides: [] }, { id, name: '乙', overrides: shotTakeOverrides(shot, b) },
    ] }];
    let fresh = true;
    const service = new ProjectService({ createId: () => {
      if (!fresh) return crypto.randomUUID();
      fresh = false;
      return project.id;
    } });
    await service.create(root, { name: project.name });
    editor.open(root, project);
    const sessionId = crypto.randomUUID();
    const session = { sessionId, projectId: project.id, instanceId: editor.getProjectInstanceId()! };
    const before = editor.getSnapshot()!;
    const input = { source: { kind: 'take', id }, all,
      picks: all ? [] : [{ layerId: shot.layers[1]!.id, fields: ['place'] }] };
    const run = (name: string, options = {}) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      requestId: crypto.randomUUID(), sessionId, appVersion: '0.1.0', deadlineMs: Date.now() + 10000,
      command: { name: 'shot.mix.' + name, session, shotId: shot.id, expectedRevision: before.revision, input, ...options },
    }), () => true);
    const trial = run('plan', { previewInEditor: true });
    if (!trial.ok) throw Error(trial.message);
    const { signature } = trial.data;
    expect(trial.data.previewed).toBe(true);
    const apply = { signature, takeName: '门口试演', activate: true };
    expect(run('apply', { ...apply, signature: '0'.repeat(64) }).ok).toBe(false);
    expect(editor.getSnapshot()).toBe(before);
    expect(run('apply', apply).ok).toBe(true);
    expect(run('apply', apply).ok).toBe(false);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots).toEqual(project.shots);
    expect(editor.redo()).toBe(true);
    await service.save(root, editor.getSnapshot()!.project);
    const reopened = (await service.openReadOnly(root)).project;
    expect(reopened.shots[0]!.layers[1]).toEqual(b.layers[1]);
    expect(reopened.shots[0]!.layers[2]).toEqual((all ? b : shot).layers[2]);
    expect(reopened.shotTakes![0]!.takes.at(-1)?.mix?.source.id).toBe(id);
  } finally {
    editor.clear();
    await rm(dir, { recursive: true, force: true });
  }
});
