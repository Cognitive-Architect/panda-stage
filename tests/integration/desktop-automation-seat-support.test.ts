import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { LayerService } from '../../src/domain/services/LayerService';
import { evaluateShotAtTime } from '../../src/domain/evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix, resolveLayerParentBindingAtTime } from '../../src/domain/layer-parent-space';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { FLOOR, FOOT, FOOT_REST, SEAT, seatSupportFixture } from '../helpers/seatSupportFixture';

it('plays a read-only seat candidate, applies one Undo entry, saves/reopens and edits a native stage boundary', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-seat-support-'));
  const root = path.join(dir, '抽椅.pandastage');
  try {
    const projects = new ProjectService();
    const created = await projects.create(root, { name: '抽椅' });
    const fixture = seatSupportFixture();
    await projects.save(root, { ...fixture.project, id: created.project.id });
    editor.open(root, (await projects.openReadOnly(root)).project);
    const before = editor.getSnapshot()!;
    const { shotId, ...base } = fixture.input;
    const input = { ...base, limbs: [{ boneId: FOOT, layerId: FLOOR, markId: FOOT_REST, phase: 'seated' as const }] };
    const preview = vi.fn(() => true), sessionId = randomUUID();
    const run = (name: 'character.seat-support.plan' | 'character.seat-support.apply') =>
      executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
        appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId,
        command: { name, session: { sessionId, projectId: before.project.id, instanceId: editor.getProjectInstanceId() },
          expectedRevision: before.revision, shotId, input, ...(name.endsWith('.plan') ? { previewInEditor: true } : {}) },
      }), preview);
    expect(run('character.seat-support.plan')).toMatchObject({ ok: true, data: { status: 'planned', previewed: true, limbCount: 1 } });
    expect(preview).toHaveBeenCalledWith(expect.objectContaining({ id: before.project.id }), shotId);
    expect(editor.getSnapshot()).toBe(before);
    expect(run('character.seat-support.apply')).toMatchObject({ ok: true, data: { status: 'applied', changed: true } });
    expect(run('character.seat-support.apply')).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots).toEqual(before.project.shots);
    expect(editor.redo()).toBe(true);
    const after = editor.getSnapshot()!.project;
    await projects.save(root, after);
    editor.clear();
    const reopened = (await projects.openReadOnly(root)).project;
    expect(reopened.shots).toEqual(after.shots);
    const shot = reopened.shots.find(row => row.id === shotId)!;
    const performer = shot.layers.find(row => row.id === input.layerId)!;
    expect(resolveLayerParentBindingAtTime(performer, frameTimeMs(12)).parentLayerId).toBe(SEAT);
    const stage = (frame: number) => evaluatedLayerWorldMatrix(evaluateShotAtTime(shot, frameTimeMs(frame), reopened)
      .layers.find(row => row.id === input.layerId)!);
    expect(stage(5)).toMatchObject({ tx: 401, ty: 500 });
    expect(stage(12)).toMatchObject({ tx: 415, ty: 500 });
    expect(stage(13)).toEqual(stage(12));
    const revised = new LayerService().setParentKey(reopened, shotId, input.layerId, frameTimeMs(12), null);
    const revisedPerformer = revised.shots.find(row => row.id === shotId)!.layers.find(row => row.id === input.layerId)!;
    expect(resolveLayerParentBindingAtTime(revisedPerformer, frameTimeMs(12)).parentLayerId).toBeUndefined();
    expect(revisedPerformer.endEffectorLocks).toEqual(performer.endEffectorLocks);
  } finally {
    editor.clear();
    await rm(dir, { recursive: true, force: true });
  }
});
