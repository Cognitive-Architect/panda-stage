import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { createShotFromSharedScene, extractSharedSceneFromShot, LayerMotionService } from '../../src/domain';
import { inspectSharedSceneViews } from '../../src/domain/services/SharedSceneContinuityService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { buildProject, IDS } from '../unit/domain/testProject';

it('#2000 previews the real agent command, confirms once, undoes, then persists the local door exception through Main save/reopen', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'panda-shared-continuity-'));
  const root = path.join(temp, 'room.pandastage');
  try {
    const service = new ProjectService({ createId: randomUUID });
    const created = await service.create(root, { name: '房间' });
    const base = { ...buildProject(), id: created.project.id };
    const markId = randomUUID();
    base.shots[0]!.layers.find(row => row.id === IDS.layerAsset)!.contactMarks = [{ id: markId, kind: 'hinge', name: '门轴', start: { x: -50, y: 0 } }];
    const extracted = extractSharedSceneFromShot(base, IDS.shot, { name: '房间', layerIds: [IDS.layerAsset], linkSourceShot: true });
    const linked = createShotFromSharedScene(extracted.project, extracted.sharedScene.id, { name: '反打' });
    const memberId = extracted.sharedScene.members[0]!.memberId;
    const input = { sourceShotId: IDS.shot, sourceFrame: 12, targetShotId: linked.shot.id, targetFrame: 0, memberId };
    const project = new LayerMotionService().applyTransform(linked.project, { shotId: IDS.shot, layerId: IDS.layerAsset, timeMs: 500, autoKey: true }, { rotationDeg: 35, x: 900 });
    await service.save(root, project);
    editorProjectStore.open(root, (await service.open(root)).project);
    const before = editorProjectStore.getSnapshot()!;
    const sessionId = randomUUID();
    const run = (command: unknown) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      sessionId, requestId: randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test', command,
    }), () => false);
    const read = run({ name: 'query', target: { kind: 'production-impact', operation: { kind: 'compare-views', ...input } } });
    expect(read).toMatchObject({ ok: true, data: { rows: [{ rotationDeg: 35 }, { rotationDeg: 0 }] } });
    const preview = run({ name: 'query', target: { kind: 'production-impact', operation: { kind: 'carry-door', ...input, hingeMarkId: markId } } });
    if (!preview.ok) throw new Error(preview.message);
    expect(preview.data).toMatchObject({ previewOnly: true, before: { rotationDeg: 0 }, after: { rotationDeg: 35 } });
    expect(editorProjectStore.getSnapshot()).toBe(before);
    const command = preview.data.apply;
    expect(run(command)).toMatchObject({ ok: true });
    const after = editorProjectStore.getSnapshot()!;
    expect(run(command)).toMatchObject({ ok: false });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project).toEqual(before.project);
    expect(editorProjectStore.redo()).toBe(true);
    const saved = await service.save(root, editorProjectStore.getSnapshot()!.project);
    const reopened = await service.open(root);
    expect(reopened.project.sharedScenes).toEqual(before.project.sharedScenes);
    expect(reopened.project.shots[0]).toEqual(before.project.shots[0]);
    expect(reopened.project.shots).toEqual(saved.project.shots);
    expect(inspectSharedSceneViews(reopened.project, input)[1]?.rotationDeg).toBe(35);
    expect(after.project.shots.find(row => row.id === linked.shot.id)?.sharedSceneLink?.memberOverrides[memberId]).toContain('transform');
  } finally {
    editorProjectStore.clear();
    await rm(temp, { recursive: true, force: true });
  }
});
