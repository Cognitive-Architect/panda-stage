import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { LayerService, ShotService } from '../../src/domain';
import { createDirectorReviewStore } from '../../src/main/ipc/desktop-automation-director';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { prepareDirectorReview } from '../../src/renderer/shell/desktopAutomationDirector';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { buildProject, IDS } from '../unit/domain/testProject';

it('previews and reverses only an explicit independent group from a persisted receipt on a reopened native Project', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-director-groups-'));
  const root = path.join(directory, '演出.pandastage');
  const sessionId = randomUUID();
  try {
    const projects = new ProjectService();
    const created = await projects.create(root, { name: '演出' });
    const shots = new ShotService();
    const layers = new LayerService();
    const initial = ['第二处', '第三处'].reduce((current, name) => shots.create(current, { name, durationMs: 1000 }), { ...buildProject(), id: created.project.id });
    const [first, second, third] = initial.shots;
    const renamed = shots.rename(initial, first!.id, '导演第一处改名');
    const move = layers.updateTransform(renamed, first!.id, IDS.layerChar, {
      x: 601, y: 600, scale: 0.5, rotationDeg: 0, opacity: 1, flipX: false,
    });
    const secondEdit = shots.rename(move, second!.id, '导演第二处');
    const thirdEdit = shots.rename(secondEdit, third!.id, '导演第三处');
    const reviews = createDirectorReviewStore(directory);
    const receipt = prepareDirectorReview(initial, move, [first!.id], '改名与移动');
    await reviews.save(initial.id, root, receipt);
    await reviews.save(initial.id, root, prepareDirectorReview(move, secondEdit, [second!.id], '保留第二处'));
    await reviews.save(initial.id, root, prepareDirectorReview(secondEdit, thirdEdit, [third!.id], '保留第三处'));
    const later = { ...layers.setParent(thirdEdit, first!.id, IDS.layerChar, IDS.layerAsset, 0), name: 'Owner 后续手修' };
    await projects.save(root, later);
    editor.open(root, (await projects.openReadOnly(root)).project);
    const reopenedReceipt = await createDirectorReviewStore(directory).get(initial.id, root, receipt.id);
    const run = (selection: Record<string, unknown> = {}, expectedRevision = editor.getSnapshot()!.revision) =>
      executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
        appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId,
        directorReceipt: reopenedReceipt, command: { name: 'director.review', session: {
          sessionId, projectId: initial.id, instanceId: editor.getProjectInstanceId(),
        }, expectedRevision, action: { kind: 'reverse', reviewId: receipt.id, ...selection } },
      }), () => false);
    const before = editor.getSnapshot()!;
    const title = { shotId: first!.id, kind: 'title' };
    const content = { shotId: first!.id, kind: 'content' };
    expect(run()).toMatchObject({ ok: true, data: { status: 'conflict', conflicts: [expect.any(Array)] } });
    expect(run({ preview: true })).toMatchObject({ ok: true, data: { status: 'preview', changed: false,
      groups: [{ ...title, status: 'available' }, { ...content, status: 'conflict', conflicts: [expect.any(Array)] }],
    } });
    expect(run({ groups: [{ ...title, shotId: second!.id }] })).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    expect(run({ groups: [title, content] })).toMatchObject({ ok: true, data: { status: 'conflict' } });
    expect(editor.getSnapshot()).toBe(before);
    expect(editor.history.getSnapshot().undoCount).toBe(0);
    expect(run({ groups: [title] })).toMatchObject({ ok: true, data: { status: 'reversed', changed: true, groups: [title] } });
    const result = editor.getSnapshot()!.project;
    expect(result.name).toBe(later.name);
    expect(result.shots.map(shot => shot.name)).toEqual([first!.name, '导演第二处', '导演第三处']);
    expect(result.shots[0]!.layers).toEqual(before.project.shots[0]!.layers);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(run({ groups: [title] }, before.revision)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(run({ groups: [title] })).toMatchObject({ ok: true, data: { status: 'reversed', changed: false } });
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots[0]!.name).toBe('导演第一处改名');
    expect(editor.redo()).toBe(true);
    await projects.save(root, editor.getSnapshot()!.project);
    expect((await projects.openReadOnly(root)).project.shots.map(shot => shot.name)).toEqual(result.shots.map(shot => shot.name));
  } finally {
    editor.clear();
    await rm(directory, { recursive: true, force: true });
  }
});
