import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { ProjectSchema } from '../../src/domain/models/project';
import { editShotTake } from '../../src/domain/services/ShotTakeService';
import { workshopReceipt } from '../../src/domain/services/GraphicWorkshopService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { createGraphicPaletteSession, runDesktopGraphicPalette } from '../../src/renderer/shell/graphicPaletteSource';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { buildSourceGraphicFixture, placeGraphicLayer } from '../helpers/nativeGraphicProject';

it('saves a private take from the assistant, reopens and edits just that take from the inspector in one undo step', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'graphic-workshop-'));
  try {
    const fixture = buildSourceGraphicFixture();
    const { shotId, definitionId: animationId } = fixture;
    const first = placeGraphicLayer(fixture.project, shotId, animationId);
    const second = { ...first.project.shots[0]!, id: crypto.randomUUID(), name: '回身', layers: [], backgroundLayerId: null };
    const b = placeGraphicLayer(ProjectSchema.parse({ ...first.project, shots: [...first.project.shots, second] }), second.id, animationId);
    const project = b.project;
    const target = { shotId: second.id, layerId: b.layerId, animationId };
    const recipe = { name: '新袖口', steps: [{ id: '袖口', look: { colors: [{ from: '#CC5533', to: '#3355DD' }] } }] };
    const root = path.join(dir, 'saved.pandastage');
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
    const readCanvasImage = vi.fn().mockResolvedValue({ ok: false });
    const run = (name: string, args: object) => {
      const req = DesktopAutomationRendererRequestSchema.parse({ requestId: crypto.randomUUID(), sessionId,
        appVersion: '0.1.0', deadlineMs: Date.now() + 5000,
        command: { name, session, expectedRevision: before.revision, ...target, ...args } });
      if (req.command.name !== 'graphic.palette.plan' && req.command.name !== 'graphic.palette.apply') throw Error('Bad command');
      return runDesktopGraphicPalette(req, req.command, { readCanvasImage }, () => true);
    };
    const workshop = { ...recipe, saveAsTake: '回身备用' };
    expect(await run('graphic.palette.plan', { captureWorkshopAtMs: 0 })).toMatchObject({ ok: true, data: { changed: false } });
    expect(await run('graphic.palette.plan', { workshop })).toMatchObject({ ok: true, data: { changed: false, workshop: { canApply: true } } });
    expect(editor.getSnapshot()).toBe(before);
    expect(await run('graphic.palette.apply', { workshop })).toMatchObject({ ok: true, data: { changed: true } });
    expect(await run('graphic.palette.apply', { workshop })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    const applied = editor.getSnapshot()!.project;
    expect(workshopReceipt(applied, target)).toMatchObject({ author: 'assistant', request: recipe });
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots).toEqual(project.shots);
    expect(editor.redo()).toBe(true);
    await service.save(root, editor.getSnapshot()!.project);
    const opened = (await service.openReadOnly(root)).project;
    editor.clear();
    editor.open(root, opened);
    const inspector = createGraphicPaletteSession(editor.getSnapshot()!, { readCanvasImage });
    recipe.steps[0]!.look.colors[0]!.to = '#554433';
    const change = await inspector.workshop(target, recipe, 'workbench');
    const adopt = await inspector.verifyWorkshop(change);
    expect(adopt()).toBe(true);
    const edited = editor.getSnapshot()!.project;
    expect(workshopReceipt(edited, target)).toMatchObject({ author: 'workbench', request: recipe });
    expect(edited.shots[0]).toEqual(project.shots[0]);
    const original = editShotTake(edited, target.shotId, { kind: 'switch', takeId: edited.shotTakes![0]!.takes[0]!.id });
    expect(original.shots).toEqual(project.shots);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.graphicWorkshops).toEqual(opened.graphicWorkshops);
    expect(() => adopt()).toThrow(/工程已变化/);
  } finally {
    editor.clear();
    await rm(dir, { recursive: true, force: true });
  }
});
