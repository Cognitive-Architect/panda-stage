import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { ProjectSchema, type Project } from '../../src/domain';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { buildProject, IDS } from '../unit/domain/testProject';

it.each([false, true])('rechecks stale same-shot framing in either order (camera first: %s) and keeps independent edits', async cameraFirst => {
  const folder = await mkdtemp(path.join(tmpdir(), 'series-rehearsal-handoff-'));
  try {
    const files = new ProjectService();
    const root = path.join(folder, 'current.pandastage');
    const created = await files.create(root, { name: '五湖排练样例' });
    const source = buildProject();
    source.shots[0]!.layers.find(layer => layer.id === IDS.layerChar)!.depth = 0;
    await files.save(root, ProjectSchema.parse({ ...source, id: created.project.id, characters: source.characters.map(actor => ({
      ...actor, mode: 'composite', bodyAssetId: IDS.assetChar2,
      facePlacement: { offsetX: 10, offsetY: -10, scale: 1, rotationDeg: 0, flipX: false },
    })) }));
    editor.open(root, (await files.openReadOnly(root)).project);
    const session = { sessionId: randomUUID(), projectId: created.project.id, instanceId: editor.getProjectInstanceId()! };
    let preview: Project | undefined;
    const live = () => editor.getSnapshot()!;
    const send = (command: object, extras: object = {}) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      sessionId: session.sessionId, requestId: randomUUID(), appVersion: 'test', deadlineMs: Date.now() + 10000,
      command: { ...command, session }, ...extras,
    }), draft => { preview = draft; return true; });
    const data = (command: object) => {
      const output = send(command);
      if (!output.ok) throw Error(output.message);
      return output.data;
    };
    const rehearsal = (action: object) => data({ name: 'rehearsal', action });
    const plan = (label: string, operations: object[]) => {
      const result = rehearsal({ kind: 'start', expectedRevision: live().revision, goal: label, shotIds: [IDS.shot],
        variants: [{ label, operations }] });
      return { setId: result.setId, candidateId: (result.candidates as { id: string }[])[0]!.id };
    };
    const camera = [{ name: 'camera.edit', shotId: IDS.shot, edit: { kind: 'mode', mode: 'manual' } },
      { name: 'camera.edit', shotId: IDS.shot, edit: { kind: 'key.set', timeMs: 500,
        changes: { zoom: 3, centerX: 1510 } } }];
    const expression = (expressionId: string) => ({ name: 'layer.temporal.edit', shotId: IDS.shot, layerId: IDS.layerChar,
      edit: { kind: 'expression.set', timeMs: 500, expressionId } });
    const faceKey = { name: 'character.face.keyframe', shotId: IDS.shot, layerId: IDS.layerChar,
      edit: { kind: 'upsert', timeMs: 500, values: { 'transform.offsetX': 15 } } };
    const rootKey = { name: 'layer.keyframe', shotId: IDS.shot, layerId: IDS.layerChar,
      edit: { kind: 'upsert', timeMs: 500, values: { 'transform.offsetX': 400 } } };
    // Start with both established native tracks; creation of a previously
    // empty motion collection is a separate contested write.
    data({ ...rootKey, expectedRevision: live().revision, edit: { ...rootKey.edit,
      timeMs: 0, values: { 'transform.offsetX': 50 } } });
    data({ ...faceKey, expectedRevision: live().revision, edit: { ...faceKey.edit,
      timeMs: 0, values: { 'transform.offsetX': 5 } } });
    const action = plan('执行者甲独立动作', [rootKey]);
    const old = cameraFirst ? plan('执行者乙旧脸部关键帧', [faceKey]) : plan('执行者乙旧运镜', camera);
    const retained = rehearsal({ kind: 'retain', ...old, expectedRevision: live().revision });
    expect(retained).toMatchObject({ status: 'draft-ready', retainedDraft: { framingBaseline: [{ shotId: IDS.shot }] } });
    const draft = retained.retainedDraft as Record<string, unknown>;
    const confirm = (candidate: { setId: unknown; candidateId: string }) =>
      rehearsal({ kind: 'confirm', ...candidate, expectedRevision: live().revision });
    if (cameraFirst) expect(confirm(plan('导演先定镜头', camera))).toMatchObject({ status: 'confirmed', changed: true });
    else data({ ...faceKey, expectedRevision: live().revision });
    const beforeAction = live().project;
    const beforeCount = editor.history.getSnapshot().undoCount;
    expect(confirm(action)).toMatchObject({ status: 'confirmed', changed: true });
    expect(editor.history.getSnapshot().undoCount).toBe(beforeCount + 1);
    expect(editor.undo()).toBe(true);
    expect(live().project).toEqual(beforeAction);
    expect(editor.redo()).toBe(true);
    expect(confirm(action)).toMatchObject({ status: 'confirmed', changed: false });

    const protectedLive = live();
    const count = editor.history.getSnapshot().undoCount;
    expect(confirm(old)).toMatchObject({ status: 'conflict', reason: 'framing-context-changed', shotIds: [IDS.shot] });
    const retainedConflict = rehearsal({ kind: 'retain', ...old, expectedRevision: live().revision });
    expect(retainedConflict).toMatchObject({ status: 'draft-ready',
      retainedDraft: { historicalConflict: true, source: { candidateId: old.candidateId }, baselineShots: [{ id: IDS.shot }] } });
    expect((retainedConflict.retainedDraft as { baselineShots: Project['shots'] }).baselineShots[0]?.camera?.mode).not.toBe('manual');
    expect(live()).toBe(protectedLive);
    expect(editor.history.getSnapshot().undoCount).toBe(count);
    expect(rehearsal({ kind: 'preview', ...old, shotId: IDS.shot })).toMatchObject({ status: 'previewed' });
    expect(preview).toBeDefined();
    expect(live()).toBe(protectedLive);
    if (!cameraFirst) expect(preview!.shots[0]!.camera?.keys.some(key => key.zoom === 3)).toBe(true);
    for (const kept of [{ ...draft, baselineShots: undefined }, { ...draft, baselineShots: undefined, framingBaseline: undefined }]) {
      const resume = send({ name: 'rehearsal', action: { kind: 'resume', draftId: draft.id, expectedRevision: live().revision } },
        { rehearsalDraft: kept });
      expect(resume).toMatchObject({ ok: true, data: { status: 'resumed' } });
      if (!resume.ok) throw Error(resume.message);
      const resumed = { setId: resume.data.setId, candidateId: (resume.data.candidate as { id: string }).id };
      expect(confirm(resumed)).toMatchObject({ status: 'conflict', reason: 'framing-context-changed' });
    }
    expect(live()).toBe(protectedLive);
    expect(editor.history.getSnapshot().undoCount).toBe(count);

    const deliberate = cameraFirst ? plan('依据当前镜头重新看表情', [faceKey]) :
      plan('依据当前脸部重新看镜头', camera);
    expect(confirm(deliberate)).toMatchObject({ status: 'confirmed', changed: true });
    data({ ...expression(IDS.expressionAngry), expectedRevision: live().revision });
    const saved = await files.save(root, live().project);
    const reopened = (await files.openReadOnly(root)).project;
    expect(reopened.shots).toEqual(saved.project.shots);
    expect(reopened.shots[0]?.camera?.keys.some(key => key.zoom === 3)).toBe(true);
    expect(reopened.shots[0]?.timelineEvents.some(event => event.type === 'expression' && event.expressionId === IDS.expressionAngry)).toBe(true);
    expect(reopened.shots[0]?.layers.find(layer => layer.id === IDS.layerChar)?.shotMotion?.tracks).toEqual(expect.arrayContaining([
      expect.objectContaining({ target: expect.objectContaining({ kind: 'character-node', nodeId: 'face' }) }),
      expect.objectContaining({ target: expect.objectContaining({ kind: 'layer' }) }),
    ]));
    const copyRoot = path.join(folder, 'same-identity-copy.pandastage');
    await cp(root, copyRoot, { recursive: true });
    editor.open(copyRoot, (await files.openReadOnly(copyRoot)).project);
    expect(send({ name: 'rehearsal', action: { kind: 'confirm', ...old, expectedRevision: live().revision } }))
      .toMatchObject({ ok: false, code: 'STALE_SESSION' });
  } finally {
    editor.clear();
    await rm(folder, { recursive: true, force: true });
  }
});
