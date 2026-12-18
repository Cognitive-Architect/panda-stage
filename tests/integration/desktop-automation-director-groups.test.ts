import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { LayerService, ShotService } from '../../src/domain';
import { createDirectorReviewStore } from '../../src/main/ipc/desktop-automation-director';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { prepareDirectorReview, recordDirectorSourceSelections } from '../../src/renderer/shell/desktopAutomationDirector';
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

it('restores just the actual selected reversal, never a later manual correction', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-director-selection-'));
  const root = path.join(directory, '选版.pandastage');
  const sessionId = randomUUID();
  const source = { candidateId: randomUUID(), candidateVersion: 2 };
  const other = { candidateId: randomUUID(), candidateVersion: 1 };
  const audioId = randomUUID(), clipId = randomUUID(), dialogueId = randomUUID();
  const edit = (project: ReturnType<typeof buildProject>, volume: number, text: string, title: string) => ({
    ...project, shots: project.shots.map(shot => ({ ...shot, name: title,
      audioClips: shot.audioClips.map(clip => ({ ...clip, volume })),
      dialogues: shot.dialogues.map(dialogue => ({ ...dialogue, text })),
    })),
  });
  try {
    const projects = new ProjectService();
    const { project: opened } = await projects.create(root, { name: '选版' });
    const initial: ReturnType<typeof buildProject> = { ...buildProject(), id: opened.id };
    initial.assets.push({ id: audioId, kind: 'audio', name: '配音', relativePath: 'assets/voice.wav',
      sha256: 'f'.repeat(64), mimeType: 'audio/wav', durationMs: 1000, usage: 'uncategorized', keywords: [] });
    initial.shots[0]!.audioClips.push({ id: clipId, assetId: audioId, name: '配音', role: 'dialogue',
      startMs: 0, endMs: 500, offsetMs: 0, volume: 1 });
    initial.shots[0]!.dialogues.push({ id: dialogueId, speakerType: 'narrator', audioClipId: clipId,
      subtitleStyleId: IDS.subtitle, startMs: 0, endMs: 500, text: '原版' });
    const adopted = edit(initial, 0.6, '选中的配音', '另一版改的镜头标题');
    const original = prepareDirectorReview(initial, adopted, [IDS.shot], '合成版');
    const receipt = { ...original, changes: original.changes.map(change => ({
      ...change, sources: [{ ...(change.path[2] && 'field' in change.path[2] && change.path[2].field === 'name' ? other : source), path: change.path }],
    })) };
    const later = edit(adopted, 0.6, '后来手改的字幕', adopted.shots[0]!.name);
    const store = createDirectorReviewStore(directory);
    await store.save(initial.id, root, receipt);
    await projects.save(root, later);
    const run = (action: Record<string, unknown>, directorReceipt: typeof original, revision = editor.getSnapshot()!.revision) =>
      executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
        appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId, directorReceipt,
        command: { name: 'director.review', session: { sessionId, projectId: initial.id, instanceId: editor.getProjectInstanceId() },
          expectedRevision: revision, action: { reviewId: directorReceipt.id, ...action } },
      }), () => false);
    editor.open(root, (await projects.openReadOnly(root)).project);
    const archived = await store.get(initial.id, root, original.id);
    const before = editor.getSnapshot();
    expect(run({ kind: 'reverse', preview: true, selection: source }, archived)).toMatchObject({
      ok: true, data: { status: 'preview', changed: false, wouldChange: false, conflicts: [expect.any(Array)] },
    });
    expect(editor.getSnapshot()).toBe(before);
    const operationId = randomUUID();
    const reversed = run({ kind: 'reverse', selection: source, operationId, preserveConflicts: true }, archived);
    expect(reversed).toMatchObject({ ok: true, data: { status: 'reversed', changed: true, keptConflicts: [expect.any(Array)] } });
    if (!reversed.ok) throw Error(reversed.message);
    const actualReceipt = DesktopAutomationRendererRequestSchema.shape.directorReceipt.parse(reversed.data.directorRevisionReceipt)!;
    expect(actualReceipt).toMatchObject({ id: operationId, revisionOf: { kind: 'reverse', reviewId: original.id }, changes: [expect.any(Object)] });
    expect(editor.getSnapshot()!.project.shots[0]).toMatchObject({
      name: adopted.shots[0]!.name, audioClips: [{ volume: 1 }], dialogues: [{ text: later.shots[0]!.dialogues[0]!.text }],
    });
    await store.save(initial.id, root, actualReceipt);
    await projects.save(root, editor.getSnapshot()!.project);
    editor.open(root, (await projects.openReadOnly(root)).project);
    const reversedReceipt = await store.get(initial.id, root, operationId);
    const restoreId = randomUUID();
    expect(run({ kind: 'restore', operationId: restoreId }, reversedReceipt)).toMatchObject({
      ok: true, data: { status: 'restored', changed: true },
    });
    expect(run({ kind: 'restore', operationId: restoreId }, reversedReceipt)).toMatchObject({
      ok: true, data: { status: 'restored', changed: false },
    });
    expect(run({ kind: 'restore', operationId: restoreId }, reversedReceipt, 0)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(editor.getSnapshot()!.project.shots[0]).toMatchObject({
      name: adopted.shots[0]!.name, audioClips: [{ volume: 0.6 }], dialogues: [{ text: later.shots[0]!.dialogues[0]!.text }],
    });
  } finally {
    editor.clear();
    await rm(directory, { recursive: true, force: true });
  }
});

it('lists and reverses two independently adopted overdubs from the same version by durable selection ID', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-director-two-selections-'));
  const root = path.join(directory, '两段配音.pandastage');
  const sessionId = randomUUID();
  const source = { candidateId: randomUUID(), candidateVersion: 1, label: '配音 B' };
  try {
    const projects = new ProjectService();
    const { project: opened } = await projects.create(root, { name: '两段配音' });
    const initial = { ...buildProject(), id: opened.id };
    const audioId = randomUUID();
    initial.assets.push({ id: audioId, kind: 'audio', name: '配音', relativePath: 'assets/voice.wav',
      sha256: 'a'.repeat(64), mimeType: 'audio/wav', durationMs: 1000, usage: 'uncategorized', keywords: [] });
    const first = initial.shots[0]!;
    for (const [index, name] of ['片头', '片尾'].entries()) {
      const clipId = randomUUID();
      const startMs = 500 * index;
      first.audioClips.push({ id: clipId, assetId: audioId, name, role: 'dialogue',
        startMs, endMs: startMs + 400, offsetMs: 0, volume: 1 });
      first.dialogues.push({ id: randomUUID(), speakerType: 'narrator', audioClipId: clipId,
        subtitleStyleId: IDS.subtitle, startMs, endMs: startMs + 400, text: name });
    }
    const adopted = { ...initial, shots: initial.shots.map(shot => ({ ...shot,
      audioClips: shot.audioClips.map(clip => ({ ...clip, volume: clip.name === '片头' ? 0.8 : 0.6 })),
      dialogues: shot.dialogues.map(line => ({ ...line, text: line.text + '采用' })),
    })) };
    const review = prepareDirectorReview(initial, adopted, [IDS.shot], '两处同版本采纳');
    const recorded = recordDirectorSourceSelections({ ...review, changes: review.changes.map(change => ({
      ...change, sources: [{ ...source, path: change.path }],
    })) }, initial, adopted);
    const store = createDirectorReviewStore(directory);
    await store.save(initial.id, root, recorded);
    await projects.save(root, adopted);
    editor.open(root, (await projects.openReadOnly(root)).project);
    const reopenedReader = createDirectorReviewStore(directory);
    const reopened = await reopenedReader.get(initial.id, root, review.id);
    expect(reopened.sourceSelectionIds).toEqual(recorded.sourceSelectionIds);
    const run = (receipt: typeof review, action: Record<string, unknown>) =>
      executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
        appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId, directorReceipt: receipt,
        command: { name: 'director.review', session: {
          sessionId, projectId: initial.id, instanceId: editor.getProjectInstanceId(),
        }, expectedRevision: editor.getSnapshot()!.revision, action: { reviewId: receipt.id, ...action } },
      }), () => false);
    const preview = run(reopened, { kind: 'reverse', preview: true });
    if (!preview.ok) throw Error(preview.message);
    const selections = preview.data.selections as Array<typeof source & { selectionId: string }>;
    expect(selections).toHaveLength(2);
    expect(selections.every(item => item.candidateId === source.candidateId && item.candidateVersion === 1)).toBe(true);
    const outro = selections.find(item => item.label.includes('片尾'))!;
    const selection = { candidateId: source.candidateId, candidateVersion: source.candidateVersion, selectionId: outro.selectionId };
    expect(run(reopened, { kind: 'reverse', preview: true, selection: { ...selection, selectionId: randomUUID() } }))
      .toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    const operationId = randomUUID();
    const reverted = run(reopened, { kind: 'reverse', selection, operationId });
    if (!reverted.ok) throw Error(reverted.message);
    expect(reverted.data).toMatchObject({ status: 'reversed', changed: true });
    const reversal = DesktopAutomationRendererRequestSchema.shape.directorReceipt.parse(reverted.data.directorRevisionReceipt)!;
    await store.save(initial.id, root, reversal);
    const assertShot = (outroVolume: number, outroText: string) => {
      const shot = editor.getSnapshot()!.project.shots[0]!;
      expect(shot.audioClips.map(clip => clip.volume)).toEqual([0.8, outroVolume]);
      expect(shot.dialogues.map(line => line.text)).toEqual(['片头采用', outroText]);
    };
    assertShot(1, '片尾');
    await projects.save(root, editor.getSnapshot()!.project);
    editor.open(root, (await projects.openReadOnly(root)).project);
    expect(run(await reopenedReader.get(initial.id, root, operationId), { kind: 'restore', operationId: randomUUID() }))
      .toMatchObject({ ok: true, data: { status: 'restored', changed: true } });
    assertShot(0.6, '片尾采用');
  } finally {
    editor.clear();
    await rm(directory, { recursive: true, force: true });
  }
});
