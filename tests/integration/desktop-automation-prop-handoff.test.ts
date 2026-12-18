import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { resolveLayerParentBindingAtTime } from '../../src/domain/layer-parent-space';
import { editorialClock } from '../../src/domain/selectors/editorialClock';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { handoffFixture } from '../helpers/propHandoffFixture';

it('previews both release orders, applies only the accepted cut, and preserves editable hand paths on native reopen', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-prop-handoff-'));
  const root = path.join(dir, '争抢.pandastage');
  try {
    const projects = new ProjectService();
    const created = await projects.create(root, { name: '鸡腿' });
    const { project, shotId, input } = handoffFixture();
    const sequenceId = randomUUID(), occurrenceId = randomUUID();
    const duration = project.shots.find(row => row.id === shotId)!.durationMs;
    await projects.save(root, { ...project, id: created.project.id, activeEditorialSequenceId: sequenceId,
      editorialSequences: [{ id: sequenceId, name: '交接剪辑', occurrences: [
        { id: occurrenceId, shotId, sourceInMs: 0, sourceOutMs: duration },
      ] }] });
    const editorialCut = { sequenceId, occurrenceId, frame: 8 };
    editor.open(root, (await projects.openReadOnly(root)).project);
    const before = editor.getSnapshot()!;
    const sessionId = randomUUID(), preview = vi.fn(() => true);
    const run = (name: 'prop.handoff.plan' | 'prop.handoff.apply', reversed = false) =>
      executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
        appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId,
        command: { name, session: { sessionId, projectId: before.project.id, instanceId: editor.getProjectInstanceId() },
          expectedRevision: before.revision, shotId, input: reversed ? { ...input, editorialCut,
            first: { ...input.first, releaseFrame: 10 }, second: { ...input.second, releaseFrame: 7 } } : { ...input, editorialCut },
          ...(name === 'prop.handoff.plan' && { previewInEditor: true }) },
      }), preview);
    expect(run('prop.handoff.plan')).toMatchObject({ ok: true, data: { status: 'planned', previewed: true } });
    expect(run('prop.handoff.plan', true)).toMatchObject({ ok: true, data: { status: 'planned', previewed: true } });
    expect(preview).toHaveBeenCalledTimes(2);
    expect(editor.getSnapshot()).toBe(before);
    expect(run('prop.handoff.apply', true)).toMatchObject({ ok: true, data: { status: 'applied' } });
    expect(run('prop.handoff.apply')).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots).toEqual(before.project.shots);
    expect(editor.redo()).toBe(true);
    await projects.save(root, editor.getSnapshot()!.project);
    editor.clear();
    const reopened = (await projects.openReadOnly(root)).project;
    const shot = reopened.shots.find(row => row.id === shotId)!;
    const prop = shot.layers.find(row => row.id === input.propId)!;
    expect(resolveLayerParentBindingAtTime(prop, frameTimeMs(8)).parentLayerId).toBe(input.first.actorId);
    expect(resolveLayerParentBindingAtTime(prop, frameTimeMs(10)).parentLayerId).toBeUndefined();
    expect(shot.layers.find(row => row.id === input.second.actorId)?.endEffectorLocks?.[0]?.targetSamples?.length).toBe(6);
    expect(reopened.characters).toEqual(before.project.characters);
    const clock = editorialClock(reopened);
    expect(clock.spans).toHaveLength(2);
    expect(clock.spans[0]?.endMs).toBe(frameTimeMs(8));
    expect(clock.spans[1]?.sourceInMs).toBe(frameTimeMs(8));
    expect(clock.spans[1]?.shot.id).not.toBe(shotId);
    expect(clock.durationMs).toBe(duration);
    expect(clock.spans[1]?.shot.layers.some(row => row.endEffectorLocks?.some(lock => lock.targetSamples?.length))).toBe(true);
  } finally {
    editor.clear();
    await rm(dir, { recursive: true, force: true });
  }
});
