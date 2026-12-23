import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { LayerService, ProjectSchema, ShotService } from '../../src/domain';
import { followEffectCues } from '../../src/domain/services/EffectCueService';
import { createDirectorReviewStore, directorReviewLocators } from '../../src/main/ipc/desktop-automation-director';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { directorSelections, prepareDirectorReview, recordDirectorSourceSelections, reverseDirectorReview } from '../../src/renderer/shell/desktopAutomationDirector';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { directorReviewOccurrences } from '../../src/shared/rehearsal-editorial-observation';
import { buildProject, IDS } from '../unit/domain/testProject';
import { buildBoneFixture, withBones } from '../helpers/boneTreeFixtures';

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

it.each(['unchanged-camera', 'edited-camera', 'edited-motion', 'shared-camera-rebind'] as const)(
  'reopens and reverses native overdub selections with %s', async variant => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-director-two-selections-'));
  const root = path.join(directory, '两段配音.pandastage');
  const sessionId = randomUUID();
  const source = { candidateId: randomUUID(), candidateVersion: 1, label: '配音 B' };
  try {
    const projects = new ProjectService();
    const { project: opened } = await projects.create(root, { name: '两段配音' });
    const fixture = { ...buildProject(), id: opened.id };
    const audioId = randomUUID();
    fixture.assets.push({ id: audioId, kind: 'audio', name: '配音', relativePath: 'assets/voice.wav',
      sha256: 'a'.repeat(64), mimeType: 'audio/wav', durationMs: 1000, usage: 'uncategorized', keywords: [] });
    const first = fixture.shots[0]!;
    const motion = variant === 'edited-motion';
    const shared = variant === 'shared-camera-rebind';
    const [introAnchor, outroAnchor] = [randomUUID(), randomUUID()];
    const cameraKey = (timeMs: number, dialogueAnchorId?: string) => ({
      timeMs, dialogueAnchorId, centerX: 960, centerY: 540, zoom: 1, rotationDeg: 0, interpolationToNext: 'linear' as const,
    });
    for (const [index, name] of ['片头', '片尾'].entries()) {
      const clipId = randomUUID();
      const startMs = 500 * index;
      first.audioClips.push({ id: clipId, assetId: audioId, name, role: 'dialogue',
        startMs, endMs: startMs + 400, offsetMs: 0, volume: 1 });
      first.dialogues.push({ id: randomUUID(), speakerType: 'narrator', audioClipId: clipId,
        subtitleStyleId: IDS.subtitle, startMs, endMs: startMs + 400, text: name });
    }
    first.dialogueAnchors = first.dialogues.map((line, index) => ({
      id: index === 0 ? introAnchor : outroAnchor, dialogueId: line.id, edge: 'start', offsetMs: 500,
      target: motion ? { kind: 'motion', layerId: IDS.layerAsset, keyCount: 1 }
        : { kind: 'camera', keyCount: shared && index === 0 ? 2 : 1 },
    }));
    if (motion) {
      first.layers.find(layer => layer.id === IDS.layerAsset)!.shotMotion = { tracks: [{
        target: { kind: 'layer', layerId: IDS.layerAsset }, property: 'transform.offsetX', keys: [
          { timeMs: 0, value: 0, interpolationToNext: 'linear' },
          { timeMs: 500, value: 5, interpolationToNext: 'linear', dialogueAnchorId: introAnchor },
          { timeMs: 1000, value: 10, interpolationToNext: 'linear', dialogueAnchorId: outroAnchor },
        ],
      }] };
    } else first.camera = { mode: 'manual', keys: [cameraKey(0), cameraKey(500, introAnchor),
      ...(shared ? [cameraKey(750, introAnchor)] : []), cameraKey(1000, outroAnchor)] };
    const initial = ProjectSchema.parse(fixture);
    expect(initial.shots[0]!.dialogueAnchors).toHaveLength(2);
    const adopted = ProjectSchema.parse({ ...initial, shots: initial.shots.map(shot => ({
      ...shot,
      audioClips: shot.audioClips.map(clip => ({ ...clip, volume: clip.name === '片头' ? 0.8 : 0.6 })),
      dialogues: shot.dialogues.map(line => ({ ...line, text: line.text + '采用' })),
      ...(shot.camera && { camera: { ...shot.camera, keys: shot.camera.keys.map(key => {
        if (shared && key.timeMs === 750) return { ...key, dialogueAnchorId: outroAnchor };
        if (variant === 'edited-camera' && key.dialogueAnchorId) return { ...key, zoom: key.timeMs === 500 ? 1.25 : 1.5 };
        return key;
      }) } }),
      ...(shared && { dialogueAnchors: shot.dialogueAnchors!.map(anchor => ({
        ...anchor, target: { kind: 'camera', keyCount: anchor.id === introAnchor ? 1 : 2 },
      })) }),
      ...(motion && { layers: shot.layers.map(layer => layer.id !== IDS.layerAsset ? layer : {
        ...layer, shotMotion: { tracks: layer.shotMotion!.tracks.map(track => ({ ...track, keys: track.keys.map(key =>
          key.dialogueAnchorId ? { ...key, value: key.timeMs === 500 ? 15 : 20 } : key) })) },
      }) }),
    })) });
    expect(adopted.shots[0]!.dialogueAnchors).toHaveLength(2);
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
    expect(selections).toHaveLength(shared ? 1 : 2);
    expect(selections.every(item => item.candidateId === source.candidateId && item.candidateVersion === 1)).toBe(true);
    if (variant === 'unchanged-camera') {
      // A legacy coalesced receipt has no recoverable split decision. Keep
      // its actual archived ID and label the combined scope honestly.
      const oldId = randomUUID(), oldSelectionId = randomUUID();
      await store.save(initial.id, root, { ...recorded, id: oldId, sourceSelectionIds: recorded.changes.map(() => oldSelectionId) });
      const oldPreview = run(await reopenedReader.get(initial.id, root, oldId), { kind: 'reverse', preview: true });
      expect(oldPreview).toMatchObject({ ok: true, data: { selections: [{
        label: '配音 B · 合并范围（2 项声音/对白）', selectionId: oldSelectionId,
      }] } });
    }
    if (shared) expect(selections[0]!.label).toContain('合并范围');
    const outro = (shared ? selections[0] : selections.find(item => item.label.includes('片尾')))!;
    const selection = { candidateId: source.candidateId, candidateVersion: source.candidateVersion, selectionId: outro.selectionId };
    expect(run(reopened, { kind: 'reverse', preview: true, selection: { ...selection, selectionId: randomUUID() } }))
      .toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    expect(run(reopened, { kind: 'reverse', preview: true, selection }))
      .toMatchObject({ ok: true, data: { status: 'preview', wouldChange: true, changed: false, conflicts: [] } });
    const operationId = randomUUID();
    const reverted = run(reopened, { kind: 'reverse', selection, operationId });
    if (!reverted.ok) throw Error(reverted.message);
    expect(reverted.data).toMatchObject({ status: 'reversed', changed: true });
    const reversal = DesktopAutomationRendererRequestSchema.shape.directorReceipt.parse(reverted.data.directorRevisionReceipt)!;
    await store.save(initial.id, root, reversal);
    const assertShot = (restored: boolean) => {
      const shot = editor.getSnapshot()!.project.shots[0]!;
      expect(shot.audioClips.map(clip => clip.volume)).toEqual(restored ? [0.8, 0.6] : [shared ? 1 : 0.8, 1]);
      expect(shot.dialogues.map(line => line.text)).toEqual(restored ? ['片头采用', '片尾采用'] : [shared ? '片头' : '片头采用', '片尾']);
      if (motion) {
        const keys = shot.layers.find(layer => layer.id === IDS.layerAsset)!.shotMotion!.tracks[0]!.keys;
        expect(keys.map(key => key.value)).toEqual([0, 15, restored ? 20 : 10]);
        expect(keys.map(key => key.dialogueAnchorId)).toEqual([undefined, introAnchor, outroAnchor]);
      } else {
        const keys = shot.camera!.keys;
        if (variant === 'edited-camera') expect(keys.map(key => key.zoom)).toEqual([1, 1.25, restored ? 1.5 : 1]);
        else expect(keys).toEqual((!shared || restored ? adopted : initial).shots[0]!.camera!.keys);
        expect(shot.dialogueAnchors).toEqual((!shared || restored ? adopted : initial).shots[0]!.dialogueAnchors);
      }
    };
    assertShot(false);
    await projects.save(root, editor.getSnapshot()!.project);
    editor.open(root, (await projects.openReadOnly(root)).project);
    expect(run(await reopenedReader.get(initial.id, root, operationId), { kind: 'restore', operationId: randomUUID() }))
      .toMatchObject({ ok: true, data: { status: 'restored', changed: true } });
    assertShot(true);
  } finally {
    editor.clear();
    await rm(directory, { recursive: true, force: true });
  }
});

it.each(['direct-lock', 'dialogue-lock', 'unlocked-mix'] as const)(
  'keeps independent clip gain out of effect-cue timing scope (%s)', variant => {
    const fixture = buildProject();
    const shot = fixture.shots[0]!;
    const assetId = randomUUID(), cueId = randomUUID(), markerId = randomUUID();
    const following = randomUUID(), independent = randomUUID(), dialogueId = randomUUID();
    const renameOnly = variant === 'unlocked-mix';
    fixture.assets.push({ id: assetId, kind: 'audio', name: '配音', relativePath: 'assets/voice.wav',
      sha256: 'a'.repeat(64), mimeType: 'audio/wav', durationMs: 1000, usage: 'uncategorized', keywords: [] });
    shot.audioClips = [{ id: following, assetId, role: 'sfx', name: '跟随声', startMs: 500, endMs: 900, offsetMs: 0, volume: 1 },
      { id: independent, assetId, role: 'dialogue', name: '配音混音', startMs: 1000, endMs: 1500, offsetMs: 0, volume: 1 }];
    shot.timelineMarkers = [{ id: markerId, timeMs: 500, name: '原拍点' }];
    if (variant === 'dialogue-lock') shot.dialogues.push({
      id: dialogueId, speakerType: 'narrator', audioClipId: independent, subtitleStyleId: IDS.subtitle,
      startMs: 1000, endMs: 1500, text: '锁住配音时钟',
    });
    shot.effectCues = [{
      id: cueId, name: '效果关联', driver: { kind: 'marker', id: markerId }, lastDriverMs: 500,
      layerIds: [], eventIds: [], audioClipIds: [following, independent],
      ...(variant === 'dialogue-lock' && { dialogueIds: [dialogueId] }),
      ...(!renameOnly && { lockedAudioClipIds: [independent] }),
    }];
    const initial = ProjectSchema.parse(fixture);
    const raw = ProjectSchema.parse({ ...initial, shots: initial.shots.map(row => ({ ...row,
      audioClips: row.audioClips.map(clip => clip.id === independent ? { ...clip, volume: 0.6 } : clip),
      timelineMarkers: row.timelineMarkers!.map(marker => ({ ...marker, timeMs: renameOnly ? 500 : 625 })),
      effectCues: row.effectCues!.map(cue => ({ ...cue, name: renameOnly ? '改名的关联' : cue.name })),
    })) });
    const adopted = followEffectCues(initial, raw);
    const adoptedShot = adopted.shots[0]!;
    expect(adoptedShot.audioClips.map(clip => clip.startMs)).toEqual([renameOnly ? 500 : 625, 1000]);
    if (variant === 'dialogue-lock') expect(adoptedShot.dialogues[0]!.startMs).toBe(1125);
    const review = prepareDirectorReview(initial, adopted, [IDS.shot], '两个来源');
    const cueSource = { candidateId: randomUUID(), candidateVersion: 1, label: '特效' };
    const mixSource = { candidateId: randomUUID(), candidateVersion: 1, label: '混音' };
    const recorded = recordDirectorSourceSelections({ ...review, changes: review.changes.map(change => {
      const clip = change.path[3];
      return { ...change, sources: [{
        ...(clip && 'id' in clip && clip.id === independent ? mixSource : cueSource), path: change.path,
      }] };
    }) }, initial, adopted);
    const selections = directorSelections(recorded, adopted);
    expect(selections).toHaveLength(2);
    const mix = selections.find(selection => selection.candidateId === mixSource.candidateId)!;
    const timing = selections.find(selection => selection.candidateId === cueSource.candidateId)!;
    const unmixed = reverseDirectorReview(adopted, recorded, undefined, mix);
    expect(unmixed.conflicts).toEqual([]);
    const reverted = unmixed.project.shots[0]!;
    expect(reverted.timelineMarkers).toEqual(adoptedShot.timelineMarkers);
    expect(reverted.effectCues).toEqual(adoptedShot.effectCues);
    expect(reverted.dialogues).toEqual(adoptedShot.dialogues);
    expect(reverted.audioClips).toEqual([adoptedShot.audioClips[0], { ...adoptedShot.audioClips[1], volume: 1 }]);

    const untimed = reverseDirectorReview(adopted, recorded, undefined, timing);
    expect(untimed.conflicts).toEqual([]);
    const timingUndone = untimed.project.shots[0]!;
    expect(timingUndone.timelineMarkers).toEqual(initial.shots[0]!.timelineMarkers);
    expect(timingUndone.effectCues).toEqual(initial.shots[0]!.effectCues);
    expect(timingUndone.dialogues).toEqual(initial.shots[0]!.dialogues);
    expect(timingUndone.audioClips).toEqual([initial.shots[0]!.audioClips[0], adoptedShot.audioClips[1]]);
  });

it.each(['ordinary', 'long', 'chain', 'overwrite-then-restore', 'derived', 'derived-overwrite', 'combined', 'combined-overwrite'] as const)(
  'withdraws exact native keys after reopening, preserving only proven move history (%s)', async mode => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-director-native-key-'));
  const root = path.join(directory, '同名演出.pandastage');
  const sessionId = randomUUID();
  try {
    const projects = new ProjectService();
    const { project: created } = await projects.create(root, { name: '原生选键' });
    const project = { ...buildProject(), id: created.id };
    const initialDuplicate = new ShotService().duplicate(project, IDS.shot);
    const sequenceId = randomUUID(), firstOccurrence = randomUUID(), repeatedOccurrence = randomUUID();
    const eventId = randomUUID(), otherEvent = randomUUID();
    const event = (id: string, startMs: number) => ({ id, type: 'opacity' as const, layerId: IDS.layerAsset,
      startMs, endMs: startMs + 250, from: 1, to: 0.8, easing: 'linear' as const });
    const duplicate = mode !== 'ordinary' ? initialDuplicate : ProjectSchema.parse({ ...initialDuplicate,
      activeEditorialSequenceId: sequenceId, editorialSequences: [{ id: sequenceId, name: '回放两次', occurrences:
        [firstOccurrence, repeatedOccurrence].map(id => ({ id, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 2000 })) }],
      shots: initialDuplicate.shots.map(shot => shot.id !== IDS.shot ? shot : { ...shot, timelineEvents: [event(eventId, 500), event(otherEvent, 1000)] }) });
    const second = duplicate.shots[1]!;
    const secondLayer = second.layers.find(l => l.source.kind === 'asset' && l.id !== second.backgroundLayerId)!;
    editor.open(root, duplicate);
    const run = (command: object, directorReceipt?: unknown) =>
      executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
        appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId, directorReceipt,
        command: { ...command, session: { sessionId, projectId: project.id, instanceId: editor.getProjectInstanceId()! } },
      }), () => false);
    const ok = (answer: ReturnType<typeof run>) => {
      if (!answer.ok) throw new Error(answer.message);
      return answer.data;
    };
    const key = (shotId: string, layerId: string, value: number) => ({ name: 'layer.keyframe', shotId, layerId,
      edit: { kind: 'upsert', timeMs: 500, values: { 'transform.offsetX': value } } });
    const reviseKey = (value: number) => ok(run({ ...key(IDS.shot, IDS.layerAsset, value),
      expectedRevision: editor.getSnapshot()!.revision }));
    const rehearsal = (action: object) => ok(run({ name: 'rehearsal', action }));
    reviseKey(10);
    ok(run({ ...key(second.id, secondLayer.id, 20), expectedRevision: editor.getSnapshot()!.revision }));
    const original = editor.getSnapshot()!;
    const started = rehearsal({ kind: 'start', goal: '两镜采用同名演法', expectedRevision: original.revision,
      shotIds: [IDS.shot, second.id], variants: [{ label: '收腿', operations: [key(IDS.shot, IDS.layerAsset, 40),
        key(second.id, secondLayer.id, 60), { name: 'camera.edit', shotId: IDS.shot,
          edit: { kind: 'key.set', timeMs: 500, changes: { zoom: 1.2 } } }] }] });
    const candidateId = (started.candidates as Array<{ id: string }>)[0]!.id;
    if (mode === 'ordinary') {
      expect(rehearsal({ kind: 'confirm', setId: started.setId, candidateId, expectedRevision: original.revision,
        reviewOccurrence: { shotId: IDS.shot, sequenceId, occurrenceId: randomUUID() } })).toMatchObject({ status: 'adoption-blocked' });
      expect(editor.getSnapshot()).toBe(original);
    }
    const adoption = rehearsal({ kind: 'confirm', setId: started.setId, candidateId,
      expectedRevision: original.revision, directorNote: '缩脖子与收腿',
      ...(mode === 'ordinary' && { reviewOccurrence: { shotId: IDS.shot, sequenceId, occurrenceId: repeatedOccurrence } }) });
    const receipt = DesktopAutomationRendererRequestSchema.shape.directorReceipt.parse(adoption.directorReceipt)!;
    const reviewStore = createDirectorReviewStore(directory);
    await reviewStore.save(project.id, root, receipt);
    const adopted = editor.getSnapshot()!.project;
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(original.project);
    expect(editor.redo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(adopted);
    editor.editProject(current => ProjectSchema.parse({ ...current, shots: current.shots.map(shot => shot.id !== IDS.shot ? shot :
      { ...shot, layers: shot.layers.map(layer => layer.id !== IDS.layerChar || layer.source.kind !== 'character' ? layer :
        { ...layer, source: { ...layer.source, expressionId: IDS.expressionAngry } }) }) }), '五湖表情手修');
    await projects.save(root, editor.getSnapshot()!.project);
    editor.clear();
    editor.open(root, (await projects.openReadOnly(root)).project);
    const reopened = await createDirectorReviewStore(directory).get(project.id, root, receipt.id);
    const reopenSnapshot = editor.getSnapshot()!;
    const review = (action: object) => ok(run({ name: 'director.review', expectedRevision: editor.getSnapshot()!.revision,
      action: { kind: 'reverse', reviewId: reopened.id, ...action } }, reopened));
    const inspect = review({ preview: true });
    const selections = inspect.selections as ReturnType<typeof directorSelections>;
    expect(selections).toHaveLength(2);
    const locate = (shotId: string) => selections.find(row => row.rootKeys?.some(loc => loc.shotId === shotId))!;
    expect(locate(IDS.shot).rootKeys).toMatchObject([{ shotId: IDS.shot, layerId: IDS.layerAsset, timeMs: 500 }]);
    expect(locate(second.id).rootKeys).toMatchObject([{ shotId: second.id, layerId: secondLayer.id, timeMs: 500 }]);
    if (mode === 'ordinary') {
      expect(reopened.reviewLocations).toMatchObject([{ shotId: IDS.shot, occurrenceId: repeatedOccurrence,
        sequenceId, frame: 60, contextEventIds: [eventId] }]);
      const selectedRoot = locate(IDS.shot);
      expect(selectedRoot.reviewLocations).toEqual(reopened.reviewLocations);
      expect(locate(second.id).reviewLocations).toBeUndefined();
      expect(directorReviewOccurrences(reopenSnapshot.project, selectedRoot.rootKeys![0]!, selectedRoot.reviewLocations![0]))
        .toMatchObject([{ clue: { occurrenceId: repeatedOccurrence, frame: 60 },
          entries: [{ kind: 'plot' }, { kind: 'event', source: { id: eventId } }, { kind: 'frame' }] }]);
    }
    const { candidateId: sourceId, candidateVersion, selectionId } = locate(IDS.shot);
    const selection = { candidateId: sourceId, candidateVersion, selectionId };
    expect(directorReviewLocators(reopened)).toContainEqual(expect.objectContaining({
      shotId: IDS.shot, layerId: IDS.layerAsset, timeMs: 500, selections: [selection],
    }));

    reviseKey(70);
    expect(review({ preview: true, selection })).toMatchObject({ status: 'preview', wouldChange: false,
      keyConflicts: [{ current: 70, previouslyAdopted: 40, proposed: 10, location: { shotId: IDS.shot, timeMs: 500 } }] });
    const conflicted = editor.getSnapshot();
    expect(review({ selection, operationId: randomUUID() })).toMatchObject({ status: 'conflict' });
    expect(editor.getSnapshot()).toBe(conflicted);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(reopenSnapshot.project);
    expect(review({ selection, operationId: randomUUID() })).toMatchObject({ status: 'reversed', changed: true });
    const final = editor.getSnapshot()!.project;
    expect(final.shots[1]).toEqual(reopenSnapshot.project.shots[1]);
    expect(final.shots[0]!.camera).toEqual(reopenSnapshot.project.shots[0]!.camera);
    expect(final.shots[0]!.layers.find(layer => layer.id === IDS.layerChar))
      .toMatchObject({ source: { expressionId: IDS.expressionAngry } });
    expect(final.shots[0]!.layers.find(layer => layer.id === IDS.layerAsset)?.shotMotion)
      .toEqual(original.project.shots[0]!.layers.find(layer => layer.id === IDS.layerAsset)?.shotMotion);
    expect(review({ selection, operationId: randomUUID() })).toMatchObject({ status: 'reversed', changed: false });
    expect(editor.history.getSnapshot().undoCount).toBe(1);

    const beforeMove = editor.getSnapshot()!;
    const plan = { goal: '收腿延后', expectedRevision: beforeMove.revision, shotIds: [IDS.shot] };
    const move = { name: 'layer.keyframe', shotId: IDS.shot, layerId: IDS.layerAsset,
      edit: { kind: 'move', fromTimeMs: 500, toTimeMs: 750 } };
    let movingSetId: unknown, movingCandidateId: string;
    const combined = mode === 'combined' || mode === 'combined-overwrite';
    const overwrite = mode === 'derived-overwrite' || mode === 'combined-overwrite';
    if (mode === 'derived' || mode === 'derived-overwrite' || combined) {
      const parent = rehearsal({ kind: 'start', ...plan, variants: [{ label: '先挪一次', operations: [
        { name: 'camera.edit', shotId: IDS.shot, edit: { kind: 'key.set', timeMs: 500, changes: { zoom: 1.77 } } },
        { ...move, edit: { ...move.edit, toTimeMs: 625 } },
      ] }] });
      movingSetId = parent.setId;
      const picked = (parent.candidates as Array<{ id: string; paths: unknown }>)[0]!;
      const parentId = combined ? (rehearsal({ kind: 'combine', setId: movingSetId, label: '完整合版',
        picks: [{ candidateId: picked.id, paths: picked.paths }] }).candidate as { id: string }).id : picked.id;
      const derived = rehearsal({ kind: 'derive', setId: movingSetId, candidateId: parentId, variant: { label: '挪动旧键', operations: [
        ...overwrite ? [99, 10].map(value => ({ ...key(IDS.shot, IDS.layerAsset, value),
          edit: { kind: 'upsert', timeMs: 625, values: { 'transform.offsetX': value } } })) : [],
        { ...move, edit: { ...move.edit, fromTimeMs: 625 } },
      ] } });
      movingCandidateId = (derived.candidate as { id: string }).id;
    } else if (mode !== 'ordinary') {
      const chained = mode === 'chain' || mode === 'overwrite-then-restore';
      const staging = Array.from({ length: chained ? 47 : 48 }, (_, index) => ({ name: 'camera.edit', shotId: IDS.shot,
        edit: { kind: 'key.set', timeMs: 500, changes: { zoom: 1.3 + index / 100 } } }));
      const operations = [...staging, ...chained ? [
        { ...move, edit: { ...move.edit, toTimeMs: 625 } },
        ...mode === 'overwrite-then-restore' ? [99, 10].map(value => ({ ...key(IDS.shot, IDS.layerAsset, value),
          edit: { kind: 'upsert', timeMs: 625, values: { 'transform.offsetX': value } } })) : [],
        { ...move, edit: { ...move.edit, fromTimeMs: 625 } },
      ] : [move]];
      movingSetId = randomUUID();
      rehearsal({ kind: 'start-sequence', ...plan, planId: movingSetId, variant: { label: '挪动旧键', operations } });
      movingCandidateId = await vi.waitFor(() => {
        const status = rehearsal({ kind: 'sequence-status', setId: movingSetId });
        expect(status).toMatchObject({ status: 'ready', completed: operations.length });
        return (status.candidate as { id: string }).id;
      });
    } else {
      const started = rehearsal({ kind: 'start', ...plan, variants: [{ label: '挪动旧键', operations: [move] }] });
      movingSetId = started.setId;
      movingCandidateId = (started.candidates as Array<{ id: string }>)[0]!.id;
    }
    const moved = rehearsal({ kind: 'confirm', setId: movingSetId, candidateId: movingCandidateId, expectedRevision: beforeMove.revision });
    const movedCamera = editor.getSnapshot()!.project.shots[0]!.camera;
    if (mode !== 'ordinary') expect(movedCamera).not.toEqual(beforeMove.project.shots[0]!.camera);
    const movedReceipt = DesktopAutomationRendererRequestSchema.shape.directorReceipt.parse(moved.directorReceipt)!;
    expect(movedReceipt.title).toBe(combined ? '挪动旧键' : '排练采纳 · 挪动旧键');
    await reviewStore.save(project.id, root, movedReceipt);
    await projects.save(root, editor.getSnapshot()!.project);
    editor.clear();
    editor.open(root, (await projects.openReadOnly(root)).project);
    const persistedMove = await createDirectorReviewStore(directory).get(project.id, root, movedReceipt.id);
    expect(directorReviewLocators(persistedMove).filter(locator => locator.layerId === IDS.layerAsset)
      .map(locator => locator.timeMs).sort()).toEqual([500, 750]);
    const selectionsAfterMove = directorSelections(persistedMove);
    if (combined) expect(selectionsAfterMove.filter(item => !item.rootKeys)).toHaveLength(1); // 推镜仍可独立撤回
    const picks = combined ? selectionsAfterMove.filter(item => item.rootKeys) : selectionsAfterMove;
    if (mode === 'overwrite-then-restore' || overwrite) {
      expect(picks).toEqual([]);
      return;
    }
    expect(picks).toHaveLength(1);
    expect(picks[0]?.rootKeys?.map(key => key.timeMs).sort()).toEqual([500, 750]);
    const { candidateId: movedId, candidateVersion: movedVersion, selectionId: movedSelection } = picks[0]!;
    const localSelection = { candidateId: movedId, candidateVersion: movedVersion, selectionId: movedSelection };
    const applyMoveInverse = (action: object) => ok(run({ name: 'director.review', expectedRevision: editor.getSnapshot()!.revision,
      action: { kind: 'reverse', reviewId: persistedMove.id, selection: localSelection, ...action } }, persistedMove));
    const authorAt = (timeMs: number, value: number) => ok(run({ ...key(IDS.shot, IDS.layerAsset, value),
      edit: { kind: 'upsert', timeMs, values: { 'transform.offsetX': value } }, expectedRevision: editor.getSnapshot()!.revision }));
    authorAt(500, 73);
    expect(applyMoveInverse({ preview: true })).toMatchObject({ status: 'preview', wouldChange: false,
      keyConflicts: [{ location: { shotId: IDS.shot, timeMs: 500 } }] });
    expect(applyMoveInverse({ operationId: randomUUID() })).toMatchObject({ status: 'conflict' });
    expect(editor.undo()).toBe(true);
    authorAt(750, 77);
    expect(applyMoveInverse({ operationId: randomUUID() })).toMatchObject({ status: 'conflict' });
    expect(editor.undo()).toBe(true);
    authorAt(875, 82);
    expect(applyMoveInverse({ operationId: randomUUID() })).toMatchObject({ status: 'reversed', changed: true });
    const locallyReverted = editor.getSnapshot()!.project;
    expect(locallyReverted.shots[1]).toEqual(beforeMove.project.shots[1]);
    expect(locallyReverted.shots[0]!.camera).toEqual(movedCamera);
    expect(locallyReverted.shots[0]!.layers.find(layer => layer.id === IDS.layerChar))
      .toMatchObject({ source: { expressionId: IDS.expressionAngry } });
    const nativeKeys = locallyReverted.shots[0]!.layers.find(layer => layer.id === IDS.layerAsset)?.shotMotion?.tracks
      .find(track => track.property === 'transform.offsetX')?.keys;
    expect(nativeKeys).toEqual(expect.arrayContaining([expect.objectContaining({ timeMs: 500, value: 10 }),
      expect.objectContaining({ timeMs: 875, value: 82 })]));
    expect(nativeKeys?.some(key => key.timeMs === 750)).toBe(false);
    expect(applyMoveInverse({ operationId: randomUUID() })).toMatchObject({ status: 'reversed', changed: false });
    expect(editor.history.getSnapshot().undoCount).toBe(2);
  } finally {
    editor.clear();
    await rm(directory, { recursive: true, force: true });
  }
});

it.each(['bone', 'part'] as const)('persists and withdraws one actual %s motion key, keeping later face edits and the exact repeated occurrence', async kind => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-director-articulation-'));
  const root = path.join(dir, '五湖.pandastage'), sessionId = randomUUID();
  const projects = new ProjectService();
  try {
    const created = await projects.create(root, { name: '五湖' });
    const fixture = buildBoneFixture();
    const boneId = randomUUID(), sequenceId = randomUUID(), first = randomUUID(), repeated = randomUUID();
    const rigged = withBones(fixture.project, fixture.characterId, [{ id: boneId, name: '小腿', parentBoneId: null,
      restLocal: { x: 0, y: 0, rotationDeg: 0 } }]);
    const project = ProjectSchema.parse({ ...rigged, id: created.project.id, activeEditorialSequenceId: sequenceId,
      editorialSequences: [{ id: sequenceId, name: '收腿两次', occurrences: [first, repeated].map(id =>
        ({ id, shotId: fixture.shotId, sourceInMs: 0, sourceOutMs: 2000 })) }] });
    editor.open(root, project);
    const run = (command: object, directorReceipt?: unknown) => {
      const result = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
        appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId, directorReceipt,
        command: { ...command, session: { sessionId, projectId: project.id, instanceId: editor.getProjectInstanceId()! } },
      }), () => false);
      if (!result.ok) throw Error(result.message);
      return result.data;
    };
    const key = (value: number) => ({ ...(kind === 'bone' ? { name: 'character.bone.keyframe', boneId } :
      { name: 'character.part.keyframe', partId: fixture.partIds[0] }), shotId: fixture.shotId, layerId: fixture.layerId,
      edit: { kind: 'upsert', timeMs: 500, values: { 'transform.rotationDeg': value } } });
    const edit = (value: number) => run({ ...key(value), expectedRevision: editor.getSnapshot()!.revision });
    const rehearsal = (action: object) => run({ name: 'rehearsal', action });
    edit(10);
    const initial = editor.getSnapshot()!;
    const start = rehearsal({ kind: 'start', goal: '收腿', shotIds: [fixture.shotId], expectedRevision: initial.revision,
      variants: [{ label: '收腿', operations: [key(40)] }] });
    const adopted = rehearsal({ kind: 'confirm', setId: start.setId, candidateId: (start.candidates as { id: string }[])[0]!.id,
      expectedRevision: initial.revision, reviewOccurrence: { shotId: fixture.shotId, sequenceId, occurrenceId: repeated } });
    expect(adopted).toMatchObject({ status: 'confirmed', changed: true });
    const receipt = DesktopAutomationRendererRequestSchema.shape.directorReceipt.parse(adopted.directorReceipt)!;
    await createDirectorReviewStore(dir).save(project.id, root, receipt);
    const adoptedProject = editor.getSnapshot()!.project;
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(initial.project);
    expect(editor.redo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(adoptedProject);
    editor.editProject(current => ProjectSchema.parse({ ...current, shots: current.shots.map(shot => ({ ...shot,
      layers: shot.layers.map(layer => layer.id !== IDS.layerChar || layer.source.kind !== 'character' ? layer :
        { ...layer, source: { ...layer.source, expressionId: IDS.expressionAngry } }),
    })) }), '后改表情');
    await projects.save(root, editor.getSnapshot()!.project);
    editor.clear(); editor.open(root, (await projects.openReadOnly(root)).project);
    const reopened = await createDirectorReviewStore(dir).get(project.id, root, receipt.id);
    const review = (action: object) => run({ name: 'director.review', expectedRevision: editor.getSnapshot()!.revision,
      action: { kind: 'reverse', reviewId: reopened.id, ...action } }, reopened);
    const options = review({ preview: true }).selections as ReturnType<typeof directorSelections>;
    expect(options).toHaveLength(1);
    const selection = options[0]!;
    expect(selection.rootKeys).toBeUndefined();
    expect(selection.motionKeys).toMatchObject([{ shotId: fixture.shotId, layerId: fixture.layerId, timeMs: 500,
      track: expect.stringContaining(kind === 'bone' ? boneId : fixture.partIds[0]!) }]);
    expect(selection.reviewLocations).toMatchObject([{ occurrenceId: repeated, frame: 60 }]);
    expect(directorReviewOccurrences(editor.getSnapshot()!.project, selection.motionKeys![0]!, selection.reviewLocations![0]))
      .toMatchObject([{ clue: { occurrenceId: repeated, frame: 60 }, entries: [{ kind: 'plot' }, { kind: 'character' }, { kind: 'frame' }] }]);
    const { candidateId, candidateVersion, selectionId } = selection;
    const pick = { candidateId, candidateVersion, selectionId };
    edit(70);
    expect(review({ preview: true, selection: pick })).toMatchObject({ keyConflicts: [
      { current: 70, previouslyAdopted: 40, proposed: 10 },
    ], wouldChange: false });
    expect(editor.undo()).toBe(true);
    expect(review({ selection: pick, operationId: randomUUID() })).toMatchObject({ changed: true });
    expect(editor.getSnapshot()!.project.shots[0]!.layers.find(layer => layer.id === IDS.layerChar))
      .toMatchObject({ source: { expressionId: IDS.expressionAngry } });
    expect(editor.getSnapshot()!.project.shots[0]!.layers.find(layer => layer.id === fixture.layerId)?.shotMotion)
      .toEqual(initial.project.shots[0]!.layers.find(layer => layer.id === fixture.layerId)?.shotMotion);
    expect(review({ selection: pick, operationId: randomUUID() })).toMatchObject({ changed: false });
    expect(editor.history.getSnapshot().undoCount).toBe(1);
  } finally { editor.clear(); await rm(dir, { recursive: true, force: true }); }
});
