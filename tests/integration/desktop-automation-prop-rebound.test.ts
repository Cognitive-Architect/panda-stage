import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { evaluateShotAtTime } from '../../src/domain/evaluate-shot-at-time';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { propReboundDraft, propReboundFixture } from '../helpers/propReboundFixture';

it('plans read-only, commits one reversible prop edit, and reopens its editable locked beat', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-prop-rebound-'));
  const root = path.join(directory, '最后一根鸡腿.pandastage');
  try {
    const projects = new ProjectService();
    const created = await projects.create(root, { name: '最后一根鸡腿' });
    const project = { ...propReboundFixture(), id: created.project.id };
    await projects.save(root, project);
    editor.open(root, (await projects.openReadOnly(root)).project);
    const before = editor.getSnapshot()!;
    const sessionId = randomUUID();
    const { shotId, ...base } = propReboundDraft;
    const input = { ...base, lockedContactFrame: 14, reactionDelayFrames: 1, keepHold: true };
    const run = (name: 'prop.rebound.plan' | 'prop.rebound.apply', expectedRevision = before.revision) =>
      executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
        appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId,
        command: { name, session: { sessionId, projectId: project.id, instanceId: editor.getProjectInstanceId() },
          expectedRevision, shotId, input },
      }), () => false);
    expect(run('prop.rebound.plan')).toMatchObject({ ok: true, data: { status: 'planned', releaseFrame: 5,
      contactFrame: 14, landingFrame: 24, landingPoint: { x: 650, y: 520 } } });
    expect(editor.getSnapshot()).toBe(before);
    expect(run('prop.rebound.apply')).toMatchObject({ ok: true, data: { status: 'applied', changed: true } });
    expect(run('prop.rebound.apply')).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    const applied = editor.getSnapshot()!.project;
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots).toEqual(before.project.shots);
    expect(editor.redo()).toBe(true);
    await projects.save(root, editor.getSnapshot()!.project);
    editor.clear();
    const reopened = (await projects.openReadOnly(root)).project;
    expect(reopened.shots).toEqual(applied.shots);
    const sample = (frame: number) => evaluateShotAtTime(reopened.shots[0]!, frameTimeMs(frame), reopened)
      .layers.find(layer => layer.id === input.layerId)!;
    expect(sample(14)).toMatchObject({ y: 600 });
    expect(sample(15)).toMatchObject({ x: sample(14).x, y: sample(14).y });
    expect(sample(24)).toMatchObject({ x: 650, y: 520 });
  } finally {
    editor.clear();
    await rm(directory, { recursive: true, force: true });
  }
});
