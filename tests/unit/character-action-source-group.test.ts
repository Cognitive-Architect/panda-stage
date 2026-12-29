import { editShotTake } from '../../src/domain/services/ShotTakeService';
import { readShotTake, shotTakeOverrides } from '../../src/domain/services/RehearsalChanges';
// @vitest-environment happy-dom
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { act, createElement, Fragment, useCallback } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { CharacterEndEffectorLockService, LayerService, ProjectSchema, ShotService, evaluateShotAtTime, resolveLayerVisualParts, resizeShotDurationNonDestructive } from '../../src/domain';
import { duplicateCharacterActionForInstance, resolveCharacterActionInstanceEditForInput, retimeCharacterActionInstanceSourceGroup, refineCharacterActionInstanceSourceAmplitude } from '../../src/domain/services/CharacterActionCopyService';
import { upsertCharacterActionEvent } from '../../src/domain/services/CharacterActionEventService';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { CharacterActionSourceGroupControls } from '../../src/renderer/features/timeline/CharacterActionSourceGroupControls';
import { CharacterMotionLane } from '../../src/renderer/features/timeline/CharacterMotionLane';
import { CharacterMotionTemplateControl } from '../../src/renderer/features/properties/CharacterMotionTemplateControl';
import { DockedAnimationCurve } from '../../src/renderer/features/timeline/DockedAnimationCurve';
import { CharacterActionSourceAmplitudeControls } from '../../src/renderer/features/timeline/CharacterActionSourceAmplitudeControls';
import { AnimationCurveDraftDispatch, AnimationCurveDraftOwnership, useExclusiveAnimationCurveDrafts, type AnimationCurveDraft } from '../../src/renderer/features/timeline/AnimationCurveDraft';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { IDS } from './domain/testProject';
import { buildBoneFixture, buildLegPairFixture, LEG_PAIR_BONE_IDS, withBones } from '../helpers/boneTreeFixtures';

function fixture(otherBoneId?: string) {
  const fixture = buildBoneFixture(3), boneId = randomUUID(), originalId = randomUUID();
  const [part, unaffectedPart] = [fixture.partIds[1]!, fixture.partIds[2]!];
  const rig = withBones(fixture.project, fixture.characterId, [{ id: boneId, name: '骨盆', parentBoneId: null,
    partId: fixture.partIds[0], restLocal: { x: 0, y: 0, rotationDeg: 0 } },
    ...(otherBoneId ? [{ id: otherBoneId, name: '右臂', parentBoneId: boneId, restLocal: { x: 1, y: 1, rotationDeg: 0 } }] : [])]);
  const keys = [{ timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
    { timeMs: 500, value: 25, interpolationToNext: 'ease-in' as const },
    { timeMs: 1000, value: 60, interpolationToNext: 'linear' as const }];
  const original = { id: originalId, name: '跨镜原动作', kind: 'layered' as const,
    tracks: [{ partId: part, property: 'transform.offsetX' as const, keys }, { partId: unaffectedPart, property: 'transform.offsetY' as const, keys }],
    boneTracks: [{ boneId, property: 'transform.rotationDeg' as const, keys }] };
  const base = ProjectSchema.parse({ ...rig, characters: rig.characters.map(row => row.id === fixture.characterId ? { ...row, actions: [original] } : row) });
  const source = upsertCharacterActionEvent(base, fixture.shotId, fixture.layerId, { actionId: originalId, startMs: 0, endMs: 1000 });
  const other = new ShotService().create(source, { name: '下一镜', durationMs: 1500 });
  const shotId = other.shots.at(-1)!.id;
  const placement = new LayerService().createFromAdaptiveCharacter(other, shotId, fixture.characterId, { x: 400, y: 300 });
  const used = upsertCharacterActionEvent(placement.project, shotId, placement.layer.id, { actionId: originalId, startMs: 250, endMs: 1250 });
  const eventId = used.shots.at(-1)!.timelineEvents[0]!.id;
  const copied = duplicateCharacterActionForInstance(used, { shotId, layerId: placement.layer.id, eventId });
  return { ...fixture, project: copied.project, sourceShot: source.shots[0]!, shotId, layerId: placement.layer.id, eventId,
    privateId: copied.actionId, original, boneId, part, unaffectedPart };
}
it('atomically retimes multiple exact source rows through Agent, preserving other occurrences, interpolation, audio and undo', async () => {
  const f = fixture(), directory = await mkdtemp(path.join(tmpdir(), 'panda-group-'));
  try {
    const disk = new ProjectService(), root = path.join(directory, 'group.pandastage'), native = await disk.create(root, { name: '集团' });
    const aid = randomUUID(), clip = randomUUID();
    const project = ProjectSchema.parse({ ...f.project, id: native.project.id, assets: [...f.project.assets, {
      id: aid, kind: 'audio', name: '落地声音', relativePath: 'assets/sound.wav', mimeType: 'audio/wav', durationMs: 1000 }],
      shots: f.project.shots.map(row => row.id === f.shotId ? { ...row, audioClips: [{ id: clip, assetId: aid, name: '落地声', role: 'sfx',
        startMs: 750, endMs: 850, offsetMs: 0, volume: 1 }] } : row) });
    editor.open(root, project);
    const before = editor.getSnapshot()!, sessionId = randomUUID();
    const session = { sessionId, projectId: project.id, instanceId: editor.getProjectInstanceId()! };
    const run = (targets: object[], deltaFrames: number) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      requestId: randomUUID(), sessionId, appVersion: 'test', deadlineMs: Date.now() + 5000, command: { name: 'action.source.edit', session,
        expectedRevision: editor.getSnapshot()!.revision, shotId: f.shotId, layerId: f.layerId, eventId: f.eventId, expectedActionId: f.privateId,
        edit: { kind: 'keys.group-move', targets, deltaFrames } } }), () => false);
    expect(run([{ partId: f.part, sourceTimesMs: [500] }, { boneId: f.boneId, sourceTimesMs: [0] }], 1)).toMatchObject({ ok: false });
    expect(editor.getSnapshot()).toBe(before);
    expect(run([{ partId: f.part, sourceTimesMs: [500] }, { boneId: f.boneId, sourceTimesMs: [500] }], 1)).toMatchObject({ ok: true });
    const edited = editor.getSnapshot()!.project;
    expect(edited.shots).toEqual(project.shots);
    const actions = edited.characters.find(row => row.id === f.characterId)?.actions ?? [];
    expect(actions.find(row => row.id === f.original.id)).toEqual(f.original);
    expect(actions.find(row => row.id === f.privateId)).toMatchObject({
      tracks: expect.arrayContaining([{ partId: f.part, property: 'transform.offsetX', keys: expect.arrayContaining([
        { timeMs: 542, value: 25, interpolationToNext: 'ease-in' }]) }, f.original.tracks[1]]),
      boneTracks: [{ boneId: f.boneId, property: 'transform.rotationDeg', keys: expect.arrayContaining([
        { timeMs: 542, value: 25, interpolationToNext: 'ease-in' }]) }],
    });
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    await disk.save(root, edited);
    expect((await disk.open(root)).project.characters).toEqual(edited.characters);
    expect(editor.undo()).toBe(true); expect(editor.getSnapshot()!.project.characters).toEqual(project.characters);
  } finally { editor.clear(); await rm(directory, { recursive: true, force: true }); }
});
it('retimes one chosen hand property on the shot clock without moving co-timed keys or the shared original', () => {
  const f = fixture(), sessionId = randomUUID();
  const character = f.project.characters.find(row => row.id === f.characterId)!;
  const copy = character.actions!.find(row => row.id === f.privateId)!;
  if (!('kind' in copy)) throw Error('Expected a layered action.');
  const keys = copy.tracks[0]!.keys;
  const sibling = { partId: f.part, property: 'transform.offsetY' as const, keys: [
    keys[0]!, { ...keys[1]!, timeMs: 458 }, keys[1]!, keys[2]!,
  ] };
  copy.tracks.push(sibling);
  copy.boneTracks!.push({ boneId: f.boneId, property: 'transform.offsetX', keys });
  try {
    editor.open('hand.pandastage', f.project);
    const session = { sessionId, projectId: f.project.id, instanceId: editor.getProjectInstanceId()! };
    const run = (targets: object[], preview = false) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      requestId: randomUUID(), sessionId, appVersion: 'test', deadlineMs: Date.now() + 5000, command: { name: 'action.source.edit', session,
        expectedRevision: editor.getSnapshot()!.revision, shotId: f.shotId, layerId: f.layerId, eventId: f.eventId, expectedActionId: f.privateId,
        edit: { kind: 'keys.group-move-shot', targets, nodes: [], deltaFrames: -1, preview } } }), () => false);
    const before = editor.getSnapshot()!;
    const x = { partId: f.part, property: 'transform.offsetX', sourceTimesMs: [500] };
    const turn = { boneId: f.boneId, property: 'transform.rotationDeg', sourceTimesMs: [500] };
    expect(run([x], true)).toMatchObject({ ok: true });
    expect(run([{ ...x, property: 'transform.offsetY' }, turn])).toMatchObject({ ok: false });
    expect(run([{ ...x, sourceTimesMs: [458] }])).toMatchObject({ ok: false });
    expect(run([{ ...x, property: 'transform.scaleX' }])).toMatchObject({ ok: false });
    expect(editor.getSnapshot()).toBe(before);
    for (const group of [[x], [turn], [x, turn]]) {
      expect(run(group)).toMatchObject({ ok: true });
      const next = editor.getSnapshot()!.project;
      const expected = structuredClone(f.project);
      const moved = expected.characters.find(row => row.id === f.characterId)!.actions!.find(row => row.id === f.privateId)!;
      if (!('kind' in moved)) throw Error('Expected an action copy.');
      const earlier = keys.map(key => key.timeMs === 500 ? { ...key, timeMs: 458 } : key);
      if (group.includes(x)) moved.tracks[0]!.keys = earlier;
      if (group.includes(turn)) moved.boneTracks![0]!.keys = earlier;
      expect(next.characters).toEqual(expected.characters);
      expect(next.shots).toEqual(expected.shots);
      expect(editor.undo()).toBe(true);
      expect(editor.getSnapshot()!.project.characters).toEqual(f.project.characters);
    }
  } finally { editor.clear(); }
});
it('the native timeline group controls use the same atomic source edit and a single Undo', async () => {
  const f = fixture(), host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    editor.open('source-group.pandastage', f.project);
    shotStore.select(f.shotId); selectionStore.select(f.layerId);
    const snapshot = editor.getSnapshot()!;
    const edit = resolveCharacterActionInstanceEditForInput(snapshot.project, { shotId: f.shotId, layerId: f.layerId, timeMs: 750,
      actionEdit: { actionId: f.privateId, eventId: f.eventId, sourceTimeMs: 500, localTimeMs: 500 } })!;
    expect(edit).toBeTruthy();
    await act(() => root.render(createElement(CharacterActionSourceGroupControls, { snapshot, instanceId: editor.getProjectInstanceId(),
      shotId: f.shotId, edit, disabled: false })));
    const labels = [...host.querySelectorAll('fieldset fieldset')];
    const part = labels.find(node => node.textContent?.includes('分件'))!, bone = labels.find(node => node.textContent?.includes('骨骼'))!;
    const mark = (node: Element) => [...node.querySelectorAll('label')].find(label => label.textContent === '500ms')!.querySelector('input')!;
    await act(() => { mark(part).click(); mark(bone).click(); });
    const apply = [...host.querySelectorAll('button')].find(row => row.textContent === '成组移动并保留声音')!;
    expect(apply.disabled).toBe(false);
    await act(() => apply.click());
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.getSnapshot()!.project.shots).toEqual(snapshot.project.shots);
    expect(editor.undo()).toBe(true); expect(editor.getSnapshot()!.project.characters).toEqual(snapshot.project.characters);
  } finally { await act(() => root.unmount()); editor.clear(); host.remove(); vi.unstubAllGlobals(); }
});


it('previews, cancels and adopts one shot-mapped property when only one part has keys', async () => {
  const f = fixture(), host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const action = f.project.characters.find(row => row.id === f.characterId)!.actions!.find(row => row.id === f.privateId)!;
  if (!('kind' in action)) throw Error('Expected a layered action.');
  action.tracks = [action.tracks[0]!, { ...action.tracks[0]!, property: 'transform.offsetY' }];
  delete action.boneTracks;
  try {
    editor.open('one-source.pandastage', f.project);
    shotStore.select(f.shotId); selectionStore.select(f.layerId);
    const snapshot = editor.getSnapshot()!;
    const visible = vi.fn();
    function View() {
      const { source, publishSource, clearIfCurrent } = useExclusiveAnimationCurveDrafts();
      const project = editor.getSnapshot()!.project;
      visible(source);
      return createElement(AnimationCurveDraftDispatch.Provider, { value: publishSource },
        createElement(AnimationCurveDraftOwnership.Provider, { value: { current: source, clearIfCurrent } },
          createElement(CharacterMotionLane, { project, shot: project.shots.find(shot => shot.id === f.shotId)!,
            layerId: f.layerId, pixelsPerMs: 1, currentTimeMs: 750 })));
    }
    await act(() => root.render(createElement(View)));
    const select = host.querySelector<HTMLSelectElement>('[data-testid="source-retime-controls"] select')!;
    const button = (name: string) => [...host.querySelectorAll('button')].find(row => row.textContent === name)!;
    const check = (text: string) => [...host.querySelectorAll('label')].find(label => label.textContent?.startsWith(text))!.querySelector('input')!;
    await act(() => { select.value = 'transform.offsetX'; select.dispatchEvent(new Event('change', { bubbles: true })); });
    await act(() => { check('500ms').click(); check('按镜头帧').click(); });
    await act(() => button('试演改时').click());
    const draft = visible.mock.lastCall![0] as AnimationCurveDraft;
    expect(draft.timeMs).toEqual(750);
    const expected = structuredClone(action);
    expected.tracks[0]!.keys = action.tracks[0]!.keys.map(key => key.timeMs === 500 ? { ...key, timeMs: 542 } : key);
    expect(draft.project.characters.find(row => row.id === f.characterId)!.actions!.find(a => a.id === f.privateId)).toEqual(expected);
    expect(editor.getSnapshot()).toBe(snapshot);
    await act(() => button('取消试演').click());
    expect(visible.mock.lastCall![0]).toBeNull();
    expect(editor.getSnapshot()).toBe(snapshot);
    await act(() => button('试演改时').click());
    await act(() => button('采用改时').click());
    expect(editor.getSnapshot()!.project.characters).toEqual(draft.project.characters);
    expect(host.querySelectorAll('[data-testid="source-retime-controls"]')).toHaveLength(1);
    expect(button('采用改时')).toBeUndefined();
    await act(() => { expect(editor.undo()).toBe(true); });
    expect(editor.getSnapshot()!.project.characters).toEqual(snapshot.project.characters);
    expect(host.querySelectorAll('[data-testid="source-retime-controls"]')).toHaveLength(1);
  } finally { await act(() => root.unmount()); editor.clear(); host.remove(); vi.unstubAllGlobals(); }
});
it('rejects the whole group when an authored bone lock protects any selected row', () => {
  const f = buildLegPairFixture(), actionId = randomUUID();
  const keys = [{ timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
    { timeMs: 500, value: 25, interpolationToNext: 'linear' as const },
    { timeMs: 1000, value: 60, interpolationToNext: 'linear' as const }];
  const action = { id: actionId, name: '锁定腿', kind: 'layered' as const,
    tracks: [{ partId: f.partIds[0]!, property: 'transform.offsetX' as const, keys }],
    boneTracks: [{ boneId: LEG_PAIR_BONE_IDS.leftShin, property: 'transform.rotationDeg' as const, keys }] };
  const base = ProjectSchema.parse({ ...f.project, characters: f.project.characters.map(row => row.id === f.characterId ? { ...row, actions: [action] } : row) });
  const placed = upsertCharacterActionEvent(base, f.shotId, f.layerId, { actionId, startMs: 0, endMs: 1000 });
  const eventId = placed.shots[0]!.timelineEvents.find(row => row.type === 'character-action')!.id;
  const copied = duplicateCharacterActionForInstance(placed, { shotId: f.shotId, layerId: f.layerId, eventId });
  const locked = new CharacterEndEffectorLockService().addLock(copied.project, { shotId: f.shotId, layerId: f.layerId },
    { boneId: LEG_PAIR_BONE_IDS.leftFoot, space: 'character', target: { x: 420, y: 540 } });
  const edit = resolveCharacterActionInstanceEditForInput(locked, { shotId: f.shotId, layerId: f.layerId, timeMs: 500,
    actionEdit: { actionId: copied.actionId, eventId, sourceTimeMs: 500, localTimeMs: 500 } })!;
  const before = JSON.stringify(locked);
  expect(() => retimeCharacterActionInstanceSourceGroup(locked, edit, [
    { target: f.partIds[0]!, sourceTimesMs: [500] }, { target: { boneId: LEG_PAIR_BONE_IDS.leftShin }, sourceTimesMs: [500] }], 1))
    .toThrow(/末端锁定/u);
  expect(() => retimeCharacterActionInstanceSourceGroup(locked, edit, [
    { target: { boneId: LEG_PAIR_BONE_IDS.leftShin }, property: 'transform.rotationDeg', sourceTimesMs: [500] }], -1))
    .toThrow(/末端锁定/u);
  expect(JSON.stringify(locked)).toBe(before);
});


it('refuses grouping when another event on the same layer refers to the private copy, preserving its evaluated pose', () => {
  const f = fixture();
  const shared = upsertCharacterActionEvent(f.project, f.shotId, f.layerId, { actionId: f.privateId, startMs: 0, endMs: 250 });
  const shot = shared.shots.find(row => row.id === f.shotId)!;
  const events = shot.timelineEvents.filter(row => row.type === 'character-action' && row.actionId === f.privateId);
  expect(events).toHaveLength(2);
  const before = JSON.stringify(shared), sample = evaluateShotAtTime(shot, 125, shared);
  const edit = resolveCharacterActionInstanceEditForInput(shared, { shotId: f.shotId, layerId: f.layerId, timeMs: 750,
    actionEdit: { actionId: f.privateId, eventId: f.eventId, sourceTimeMs: 500, localTimeMs: 500 } })!;
  const group = [{ target: f.part, sourceTimesMs: [500] }, { target: { boneId: f.boneId }, sourceTimesMs: [500] }];
  expect(() => retimeCharacterActionInstanceSourceGroup(shared, edit, group, 1)).toThrow(/其他动作段引用/u);
  expect(() => retimeCharacterActionInstanceSourceGroup(shared, edit, [
    { target: f.part, property: 'transform.offsetX', sourceTimesMs: [500] }], -1)).toThrow(/其他动作段引用/u);
  expect(JSON.stringify(shared)).toBe(before);
  expect(evaluateShotAtTime(shot, 125, shared)).toEqual(sample);
  const separate = duplicateCharacterActionForInstance(shared, { shotId: f.shotId, layerId: f.layerId, eventId: f.eventId });
  const fresh = resolveCharacterActionInstanceEditForInput(separate.project, { shotId: f.shotId, layerId: f.layerId, timeMs: 750,
    actionEdit: { actionId: separate.actionId, eventId: f.eventId, sourceTimeMs: 500, localTimeMs: 500 } })!;
  const edited = retimeCharacterActionInstanceSourceGroup(separate.project, fresh, group, 1);
  expect(evaluateShotAtTime(edited.shots.find(row => row.id === f.shotId)!, 125, edited)).toEqual(sample);
  const originalPrivate = edited.characters.find(row => row.id === f.characterId)?.actions?.find(row => row.id === f.privateId);
  expect(originalPrivate).toEqual(shared.characters.find(row => row.id === f.characterId)?.actions?.find(row => row.id === f.privateId));
});


it('protects an inactive saved take that references the same private source and event identifier', () => {
  const f = fixture();
  const fork = editShotTake(f.project, f.shotId, { kind: 'fork', name: '独立候选 B' });
  const takeSet = fork.shotTakes!.find(row => row.shotId === f.shotId)!;
  const alternate = takeSet.takes.find(row => row.id !== takeSet.activeId)!;
  const shot = fork.shots.find(row => row.id === f.shotId)!;
  const pinned = readShotTake(shot, alternate.overrides);
  expect(pinned.timelineEvents).toEqual(shot.timelineEvents);
  const edit = resolveCharacterActionInstanceEditForInput(fork, { shotId: f.shotId, layerId: f.layerId, timeMs: 750,
    actionEdit: { actionId: f.privateId, eventId: f.eventId, sourceTimeMs: 500, localTimeMs: 500 } })!;
  const before = JSON.stringify(fork), state = evaluateShotAtTime(pinned, 750, fork);
  expect(() => retimeCharacterActionInstanceSourceGroup(fork, edit, [
    { target: f.part, sourceTimesMs: [500] }, { target: { boneId: f.boneId }, sourceTimesMs: [500] }], 1)).toThrow(/演法引用/u);
  expect(JSON.stringify(fork)).toBe(before);
  expect(evaluateShotAtTime(readShotTake(shot, alternate.overrides), 750, fork)).toEqual(state);
});


it('refuses edits to an independently parked later action but permits the selected event’s own retained continuation', () => {
  const f = fixture();
  const second = upsertCharacterActionEvent(f.project, f.shotId, f.layerId, { actionId: f.privateId, startMs: 1292, endMs: 1500 });
  const longShot = second.shots.find(row => row.id === f.shotId)!;
  const shortened = resizeShotDurationNonDestructive(second, f.shotId, 1250).project;
  const shortShot = shortened.shots.find(row => row.id === f.shotId)!;
  expect(shortShot.retainedBeyondDuration?.timelineEvents).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: 'character-action', actionId: f.privateId, startMs: 1292 }),
  ]));
  const edit = resolveCharacterActionInstanceEditForInput(shortened, { shotId: f.shotId, layerId: f.layerId, timeMs: 750,
    actionEdit: { actionId: f.privateId, eventId: f.eventId, sourceTimeMs: 500, localTimeMs: 500 } })!;
  const group = [{ target: f.part, sourceTimesMs: [500] }, { target: { boneId: f.boneId }, sourceTimesMs: [500] }];
  expect(() => retimeCharacterActionInstanceSourceGroup(shortened, edit, group, 1)).toThrow(/暂存的其他动作段/u);
  const extended = resizeShotDurationNonDestructive(shortened, f.shotId, 1500).project;
  expect(extended.shots.find(row => row.id === f.shotId)!.timelineEvents).toEqual(longShot.timelineEvents);
  expect(evaluateShotAtTime(extended.shots.find(row => row.id === f.shotId)!, 1400, extended))
    .toEqual(evaluateShotAtTime(longShot, 1400, second));
  const own = resizeShotDurationNonDestructive(f.project, f.shotId, 1000).project;
  expect(own.shots.find(row => row.id === f.shotId)!.retainedBeyondDuration?.timelineEvents).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: f.eventId, type: 'character-action' }),
  ]));
  const current = resolveCharacterActionInstanceEditForInput(own, { shotId: f.shotId, layerId: f.layerId, timeMs: 750,
    actionEdit: { actionId: f.privateId, eventId: f.eventId, sourceTimeMs: 500, localTimeMs: 500 } })!;
  expect(retimeCharacterActionInstanceSourceGroup(own, current, group, 1).shots).toEqual(own.shots);
});

it('protects a parked private action reference in an inactive saved take even when the live version only has one active event', () => {
  const f = fixture();
  const fork = editShotTake(f.project, f.shotId, { kind: 'fork', name: '另一个方案' });
  const set = fork.shotTakes!.find(row => row.shotId === f.shotId)!;
  const live = fork.shots.find(row => row.id === f.shotId)!;
  const withParked = resizeShotDurationNonDestructive(upsertCharacterActionEvent(fork, f.shotId, f.layerId,
    { actionId: f.privateId, startMs: 1292, endMs: 1500 }), f.shotId, 1250).project;
  const alternate = withParked.shots.find(row => row.id === f.shotId)!;
  const withoutSelected = { ...alternate, timelineEvents: alternate.timelineEvents.filter(row => row.id !== f.eventId) };
  const project = ProjectSchema.parse({ ...fork, shotTakes: [{ ...set, takes: set.takes.map(row => row.id === set.activeId ? row :
    { ...row, overrides: shotTakeOverrides(live, withoutSelected) }) }] });
  const edit = resolveCharacterActionInstanceEditForInput(project, { shotId: f.shotId, layerId: f.layerId, timeMs: 750,
    actionEdit: { actionId: f.privateId, eventId: f.eventId, sourceTimeMs: 500, localTimeMs: 500 } })!;
  const before = JSON.stringify(project);
  expect(() => retimeCharacterActionInstanceSourceGroup(project, edit, [
    { target: f.part, sourceTimesMs: [500] }, { target: { boneId: f.boneId }, sourceTimesMs: [500] }], 1)).toThrow(/演法引用/u);
  expect(JSON.stringify(project)).toBe(before);
});

it('maps exact Shot-clock source and independent node keys in one edit and rejects ambiguous clocks', async () => {
  const { retimeCharacterActionShotGroup } = await import('../../src/domain/services/CharacterActionShotGroupService');
  const { CharacterMotionService, characterCompositeKeyTimes } = await import('../../src/domain/services/CharacterMotionService');
  const { applyCharacterActionEventSourceMapping } = await import('../../src/domain/services/CharacterActionCopyService');
  const f = fixture(), address = { shotId: f.shotId, layerId: f.layerId, eventId: f.eventId };
  const project = new CharacterMotionService().apply(f.project,
    { shotId: f.shotId, layerId: f.layerId, partId: f.unaffectedPart, timeMs: 750, autoKey: true, actionEdit: null },
    { 'transform.offsetX': 30 });
  const editFor = (p: typeof project) => resolveCharacterActionInstanceEditForInput(p, { ...address, timeMs: 750,
    actionEdit: { actionId: f.privateId, eventId: f.eventId, sourceTimeMs: 500, localTimeMs: 500 } })!;
  const group = [{ target: f.part, sourceTimesMs: [500] }, { target: { boneId: f.boneId }, sourceTimesMs: [500] }];
  const nodes = [{ nodeId: 'part:' + f.unaffectedPart, shotTimesMs: [750] }];
  const next = retimeCharacterActionShotGroup(project, f.shotId, editFor(project), group, nodes, 1);
  const node = next.shots.find(row => row.id === f.shotId)!.layers.find(row => row.id === f.layerId)!;
  expect(characterCompositeKeyTimes(node, f.unaffectedPart)).toContain(792);
  expect(characterCompositeKeyTimes(node, f.unaffectedPart)).not.toContain(750);
  expect(next.shots[0]).toEqual(project.shots[0]);
  expect(next.characters.find(row => row.id === f.characterId)?.actions?.find(row => row.id === f.privateId))
    .toMatchObject({ tracks: expect.arrayContaining([{ partId: f.part, property: 'transform.offsetX', keys: expect.arrayContaining([
      expect.objectContaining({ timeMs: 542, value: 25 })]) }]) });
  const half = applyCharacterActionEventSourceMapping(project, { ...address, expectedActionId: f.privateId }, { playbackRate: 0.5 });
  const halfEdit = editFor(half);
  expect(() => retimeCharacterActionShotGroup(half, f.shotId, halfEdit, group, nodes, 1)).toThrow(/整数源帧/u);
  const loop = applyCharacterActionEventSourceMapping(project, { ...address, expectedActionId: f.privateId }, { loop: true });
  expect(() => retimeCharacterActionShotGroup(loop, f.shotId, editFor(loop), group, nodes, 1)).toThrow(/循环/u);
  expect(() => retimeCharacterActionShotGroup(project, f.shotId, editFor(project), group,
    [{ nodeId: 'face', shotTimesMs: [750] }], 1)).toThrow(/节点未映射/u);
  // At half speed the saved 542ms source marker projects to 1334ms
  // while the exact persisted native Shot frame is 1333ms. The formal
  // evaluator returns the exact key there, so it is not ambiguous.
  const extendedHalf = ProjectSchema.parse({ ...half, shots: half.shots.map(row => row.id === f.shotId ? {
    ...row, timelineEvents: row.timelineEvents.map(event => event.id === f.eventId ? { ...event, endMs: 1500 } : event),
  } : row) });
  const withHalfNode = new CharacterMotionService().apply(extendedHalf,
    { shotId: f.shotId, layerId: f.layerId, partId: f.unaffectedPart, timeMs: 1250, autoKey: true, actionEdit: null },
    { 'transform.offsetX': 40 });
  const halfNext = retimeCharacterActionShotGroup(withHalfNode, f.shotId, editFor(withHalfNode), group,
    [{ nodeId: 'part:' + f.unaffectedPart, shotTimesMs: [1250] }], 2);
  const halfLayer = halfNext.shots.find(row => row.id === f.shotId)!.layers.find(row => row.id === f.layerId)!;
  expect(characterCompositeKeyTimes(halfLayer, f.unaffectedPart)).toContain(1333);
  expect(halfNext.characters.find(row => row.id === f.characterId)?.actions?.find(row => row.id === f.privateId))
    .toMatchObject({ tracks: expect.arrayContaining([{ partId: f.part, property: 'transform.offsetX', keys: expect.arrayContaining([
      expect.objectContaining({ timeMs: 542, value: 25 })]) }]) });
  const reverse = applyCharacterActionEventSourceMapping(f.project, { ...address, expectedActionId: f.privateId }, { reverse: true });
  const withReverseNode = new CharacterMotionService().apply(reverse,
    { shotId: f.shotId, layerId: f.layerId, partId: f.unaffectedPart, timeMs: 708, autoKey: true, actionEdit: null },
    { 'transform.offsetX': 40 });
  // Reverse moves source earlier while the selected independent Shot key moves later.
  const reverseNext = retimeCharacterActionShotGroup(withReverseNode, f.shotId, editFor(withReverseNode), group,
    [{ nodeId: 'part:' + f.unaffectedPart, shotTimesMs: [708] }], 1);
  expect(reverseNext.characters.find(row => row.id === f.characterId)?.actions?.find(row => row.id === f.privateId))
    .toMatchObject({ tracks: expect.arrayContaining([{ partId: f.part, property: 'transform.offsetX', keys: expect.arrayContaining([
      expect.objectContaining({ timeMs: 458, value: 25 })]) }]) });

  const sequenceId = randomUUID(), occurrenceId = randomUUID();
  const scope = { sequenceId, occurrenceId, expectedTakeId: null };
  const one = ProjectSchema.parse({ ...project, editorialSequences: [{ id: sequenceId, name: '明确出镜', occurrences: [
    { id: occurrenceId, shotId: f.shotId, sourceInMs: 0, sourceOutMs: 1000 },
  ] }] });
  expect(retimeCharacterActionShotGroup(one, f.shotId, editFor(one), group, nodes, 1, scope).editorialSequences).toEqual(one.editorialSequences);
  const repeated = ProjectSchema.parse({ ...one, editorialSequences: one.editorialSequences!.map(row => ({
    ...row, occurrences: [...row.occurrences, { ...row.occurrences[0]!, id: randomUUID() }],
  })) });
  expect(() => retimeCharacterActionShotGroup(repeated, f.shotId, editFor(repeated), group, nodes, 1, scope)).toThrow(/其他出镜/);
  const trimmed = ProjectSchema.parse({ ...one, editorialSequences: one.editorialSequences!.map(row => ({
    ...row, occurrences: row.occurrences.map(item => ({ ...item, sourceOutMs: 780 })),
  })) });
  expect(() => retimeCharacterActionShotGroup(trimmed, f.shotId, editFor(trimmed), group, nodes, 1, scope)).toThrow(/可见源区间/);
  const rootDir = await mkdtemp(path.join(tmpdir(), 'panda-shot-group-half-'));
  try {
    const disk = new ProjectService(), root = path.join(rootDir, 'half.pandastage');
    const created = await disk.create(root, { name: '半速组改' });
    const audioId = randomUUID(), clipId = randomUUID(), lineId = randomUUID(), anchorId = randomUUID();
    const halfScopeProject = ProjectSchema.parse({ ...withHalfNode, id: created.project.id,
      assets: [...withHalfNode.assets, { id: audioId, kind: 'audio', name: '锚定对白', relativePath: 'assets/voice.wav', mimeType: 'audio/wav', durationMs: 1000 }],
      shots: withHalfNode.shots.map(shot => shot.id === f.shotId ? { ...shot,
        audioClips: [{ id: clipId, assetId: audioId, name: '对白', role: 'dialogue', startMs: 250, endMs: 500, offsetMs: 0, volume: 1 }],
        dialogues: [{ id: lineId, characterId: f.characterId, speakerLayerId: f.layerId,
          voiceProfileId: withHalfNode.characters.find(row => row.id === f.characterId)!.defaultVoiceProfileId,
          subtitleStyleId: shot.defaultSubtitleStyleId, audioClipId: clipId, startMs: 250, endMs: 500, text: '这一步。' }],
        dialogueAnchors: [{ id: anchorId, dialogueId: lineId, edge: 'start', offsetMs: 0, target: { kind: 'event', eventId: f.eventId } }],
      } : shot),
      editorialSequences: [{
      id: sequenceId, name: '半速出镜', occurrences: [{ id: occurrenceId, shotId: f.shotId, sourceInMs: 0, sourceOutMs: 1500, rate: .5 }],
    }] });
    editor.open(root, halfScopeProject);
    const before = editor.getSnapshot()!, sessionId = randomUUID(), session = {
      sessionId, projectId: halfScopeProject.id, instanceId: editor.getProjectInstanceId()!,
    };
    const result = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      requestId: randomUUID(), sessionId, appVersion: 'test', deadlineMs: Date.now() + 5000,
      command: { name: 'action.source.edit', session, expectedRevision: before.revision, ...address, expectedActionId: f.privateId,
        edit: { kind: 'keys.group-move-shot', targets: [{ partId: f.part, sourceTimesMs: [500] },
          { boneId: f.boneId, sourceTimesMs: [500] }], nodes: [{ nodeId: 'part:' + f.unaffectedPart, shotTimesMs: [1250] }], deltaFrames: 2, occurrence: scope } },
    }), () => false);
    expect(result).toMatchObject({ ok: true, data: { clock: 'shot-local', occurrence: scope } });
    const edited = editor.getSnapshot()!.project;
    expect(edited.shots[0]).toEqual(before.project.shots[0]);
    expect(edited.characters.find(row => row.id === f.characterId)?.actions?.find(row => row.id === f.original.id)).toEqual(f.original);
    expect(edited.editorialSequences).toEqual(before.project.editorialSequences);
    const afterShot = edited.shots.find(row => row.id === f.shotId)!;
    const beforeShot = before.project.shots.find(row => row.id === f.shotId)!;
    expect(afterShot.dialogues).toEqual(beforeShot.dialogues);
    expect(afterShot.audioClips).toEqual(beforeShot.audioClips);
    expect(afterShot.dialogueAnchors).toEqual(beforeShot.dialogueAnchors);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    await disk.save(root, edited);
    const reopened = (await disk.open(root)).project;
    const restoredShot = reopened.shots.find(row => row.id === f.shotId)!;
    const exportFrame = evaluateExportShotAtTime(reopened, restoredShot, 1333, undefined, undefined, undefined, undefined, occurrenceId);
    const nativeFrame = evaluateShotAtTime(restoredShot, 1333, reopened);
    expect(exportFrame.layers.find(row => row.id === f.layerId)?.characterBonePose?.find(row => row.boneId === f.boneId)?.values.rotationDeg).toBeCloseTo(25);
    expect(exportFrame.layers.find(row => row.id === f.layerId)?.characterBonePose).toEqual(nativeFrame.layers.find(row => row.id === f.layerId)?.characterBonePose);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.characters).toEqual(before.project.characters);
    expect(editor.getSnapshot()!.project.shots).toEqual(before.project.shots);
    expect(editor.redo()).toBe(true);
    expect(editor.getSnapshot()!.project.characters).toEqual(reopened.characters);
    expect(editor.getSnapshot()!.project.shots).toEqual(reopened.shots);
  } finally { editor.clear(); await rm(rootDir, { recursive: true, force: true }); }
  editor.open('shot-group.pandastage', project);
  try {
    const sessionId = randomUUID(), session = { sessionId, projectId: project.id, instanceId: editor.getProjectInstanceId()! };
    const snapshot = editor.getSnapshot()!;
    const result = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      requestId: randomUUID(), sessionId, appVersion: 'test', deadlineMs: Date.now() + 5000,
      command: { name: 'action.source.edit', session, expectedRevision: snapshot.revision, ...address, expectedActionId: f.privateId,
        edit: { kind: 'keys.group-move-shot', targets: [{ partId: f.part, sourceTimesMs: [500] },
          { boneId: f.boneId, sourceTimesMs: [500] }], nodes, deltaFrames: 1 } },
    }), () => false);
    expect(result).toMatchObject({ ok: true });
    expect(editor.getSnapshot()!.project.shots).toEqual(next.shots);
    expect(editor.getSnapshot()!.project.characters).toEqual(next.characters);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots).toEqual(project.shots);
  } finally { editor.clear(); }
});

// #2278
it('keeps hidden source keys intact until the instance returns from a single image to its rig', () => {
  const f = fixture();
  const whole = ProjectSchema.parse({ ...f.project, shots: f.project.shots.map(shot => shot.id !== f.shotId ? shot : {
    ...shot, layers: shot.layers.map(layer => layer.id !== f.layerId ? layer : {
      ...layer, characterAppearance: { rigless: { assetId: IDS.assetChar,
        framing: { width: 640, height: 640, scale: 1, offsetX: 0, offsetY: 0 } } },
    }),
  }) });
  const edit = resolveCharacterActionInstanceEditForInput(whole, {
    shotId: f.shotId, layerId: f.layerId, timeMs: 750,
    actionEdit: { actionId: f.privateId, eventId: f.eventId, sourceTimeMs: 500, localTimeMs: 500 },
  })!;
  const entry = {
    target: { kind: 'character-part' as const, layerId: f.layerId, partId: f.part },
    property: 'transform.offsetX' as const, expectedKeys: f.original.tracks[0]!.keys, factor: 2,
  };
  const before = structuredClone(whole);
  expect(() => refineCharacterActionInstanceSourceAmplitude(whole, edit, [entry])).toThrow(/整图/);
  expect(whole).toEqual(before);
  expect(refineCharacterActionInstanceSourceAmplitude(f.project, edit, [entry])).not.toBe(f.project);
});

it.each(['linear', 'ease-in-out'] as const)('private part and bone %s amplitude preserves endpoints, shared definition and one Undo', interpolationToNext => {
  const otherBoneId = randomUUID(), f = fixture(otherBoneId);
  const untouched = { boneId: otherBoneId, property: 'transform.rotationDeg' as const, keys: f.original.boneTracks[0]!.keys };
  const keys = [0,250,500,750,1000].map((timeMs,i) => ({timeMs,value:[0,10,30,20,40][i]!,interpolationToNext}));
  const project = ProjectSchema.parse({...f.project,characters:f.project.characters.map(character => character.id !== f.characterId ? character : {
    ...character,actions:character.actions?.map(action => action.id !== f.privateId || !('kind' in action) || action.kind !== 'layered' ? action : {
      ...action,tracks:action.tracks.map(track=>track.partId === f.part ? {...track,keys}:track),
      boneTracks: [...action.boneTracks!.map(track => ({ ...track, keys })), untouched],
    }),
  })});
  editor.open('private-source.pandastage',project);
  try {
    const sessionId=randomUUID();
    const session={sessionId,projectId:project.id,instanceId:editor.getProjectInstanceId()!};
    const run=(preview:boolean)=>executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      requestId:randomUUID(),sessionId,appVersion:'test',deadlineMs:Date.now()+5000,
      command:{name:'action.source.edit',session,expectedRevision:editor.getSnapshot()!.revision,shotId:f.shotId,layerId:f.layerId,eventId:f.eventId,expectedActionId:f.privateId,
        edit:{kind:'keys.refine-amplitude',preview,entries:[
          {target:{kind:'character-part',layerId:f.layerId,partId:f.part},property:'transform.offsetX',expectedKeys:keys.slice(1,4),factor:2},
          {target:{kind:'character-bone',layerId:f.layerId,boneId:f.boneId},property:'transform.rotationDeg',expectedKeys:keys.slice(1,4),factor:0.5},
        ]}
      }
    }),()=>false);
    const before=editor.getSnapshot();
    const preview=run(true); expect(preview).toMatchObject({ok:true}); expect(editor.getSnapshot()).toBe(before);
    expect(run(false)).toMatchObject({ok:true});
    const edited=editor.getSnapshot()!.project;
    expect(edited.shots).toEqual(project.shots);
    const actions=edited.characters.find(row=>row.id===f.characterId)!.actions!;
    expect(actions.find(row=>row.id===f.original.id)).toEqual(f.original);
    expect(actions.find(row=>row.id===f.privateId)).toMatchObject({
      tracks:[{partId:f.part,property:'transform.offsetX',keys:keys.map((key,i)=>i===2?{...key,value:45}:key)},f.original.tracks[1]],
      boneTracks:[{boneId:f.boneId,property:'transform.rotationDeg',keys:keys.map((key,i)=>i===2?{...key,value:22.5}:key)},untouched],
    });
    expect(editor.history.getSnapshot().undoCount).toBe(1); expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(project);
  } finally {editor.clear();}
});

it('private source GUI previews actual selected part and bone ranges, then adopts one Undo', async () => {
  const f=fixture(),host=document.body.appendChild(document.createElement('div')),root=createRoot(host),dispatch=vi.fn();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
  const keys=[0,250,500,750,1000].map((timeMs,i)=>({timeMs,value:[0,10,30,20,40][i]!,interpolationToNext:'linear' as const}));
  const project=ProjectSchema.parse({...f.project,shots:f.project.shots.map(shot=>shot.id!==f.shotId?shot:{...shot,layers:shot.layers.map(layer=>layer.id!==f.layerId?layer:{
    ...layer,shotMotion:{tracks:[{target:{kind:'layer',layerId:f.layerId},property:'transform.offsetX',keys}]}
  })}),characters:f.project.characters.map(character=>character.id!==f.characterId?character:{
    ...character,actions:character.actions?.map(action=>action.id!==f.privateId||!('kind' in action)||action.kind!=='layered'?action:{
      ...action,tracks:action.tracks.map(track=>track.partId===f.part?{...track,keys}:track),boneTracks:action.boneTracks?.map(track=>({...track,keys})),
    }),
  })});
  try {
    editor.open('source-amplitude.pandastage',project);shotStore.select(f.shotId);selectionStore.select(f.layerId);
    const snapshot=editor.getSnapshot()!;
    const edit=resolveCharacterActionInstanceEditForInput(project,{shotId:f.shotId,layerId:f.layerId,timeMs:750,
      actionEdit:{actionId:f.privateId,eventId:f.eventId,sourceTimeMs:500,localTimeMs:500}})!;
    let currentDraft: AnimationCurveDraft|null = null;
    const Harness=()=>{
      const {source,docked,publishSource,publishDocked,clearIfCurrent}=useExclusiveAnimationCurveDrafts();
      const current=source??docked;currentDraft=current;
      const publish=useCallback((draft:AnimationCurveDraft|null)=>{dispatch(draft);publishSource(draft);},[publishSource]);
      const shot=snapshot.project.shots.find(row=>row.id===f.shotId)!;
      const layer=shot.layers.find(row=>row.id===f.layerId)!;
      return createElement(AnimationCurveDraftDispatch.Provider,{value:publish},
        createElement(AnimationCurveDraftOwnership.Provider,{value:{current,clearIfCurrent}},
          createElement(Fragment,null,
            createElement(CharacterActionSourceAmplitudeControls,{snapshot,instanceId:editor.getProjectInstanceId(),shotId:f.shotId,edit,disabled:false}),
            createElement(DockedAnimationCurve,{onDraft:publishDocked}),
            createElement('div',{id:'existing-template'},createElement(CharacterMotionTemplateControl,{snapshot,shot,layer,embedded:true})))));
    };
    await act(()=>root.render(createElement(Harness)));
    const details=host.querySelector<HTMLDetailsElement>('[data-testid="source-amplitude-controls"]')!;
    const rows=[...details.querySelectorAll('div.animation-curve-fields')].filter(row=>row.textContent?.includes('位置 X')||row.textContent?.includes('旋转'));
    expect(rows).toHaveLength(2);
    await act(()=>{details.open=true;rows.forEach(row=>row.querySelector<HTMLInputElement>('input[type=checkbox]')!.click());});
    for (const row of rows){
      const [start,end]=row.querySelectorAll<HTMLSelectElement>('select');
      await act(()=>{start!.value='250';start!.dispatchEvent(new Event('change',{bubbles:true}));end!.value='750';end!.dispatchEvent(new Event('change',{bubbles:true}));});
    }
    const field=details.querySelector<HTMLInputElement>('input:not([type=checkbox])')!;
    await act(()=>{field.focus();Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(field,'2');field.dispatchEvent(new Event('input',{bubbles:true}));field.dispatchEvent(new Event('change',{bubbles:true}));field.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));});
    const btn=(name:string)=>[...details.querySelectorAll('button')].find(row=>row.textContent===name)!;
    expect(btn('预览动作源幅度').disabled).toBe(false);await act(()=>btn('预览动作源幅度').click());
    const preview=dispatch.mock.lastCall?.[0]?.project;
    expect(preview.characters.find((row: {id:string})=>row.id===f.characterId).actions.find((row:{id:string})=>row.id===f.privateId)).toMatchObject({
      tracks:[{partId:f.part,property:'transform.offsetX',keys:keys.map((key,i)=>i===2?{...key,value:45}:key)},f.original.tracks[1]],
      boneTracks:[{boneId:f.boneId,property:'transform.rotationDeg',keys:keys.map((key,i)=>i===2?{...key,value:45}:key)}],
    });
    expect(editor.getSnapshot()).toBe(snapshot);
    // Actual docked native curve route replaces the private source preview.
    const native=host.querySelector<HTMLDetailsElement>('[data-testid="character-amplitude-controls"]')!;
    expect(native).toBeTruthy();
    await act(()=>{native.open=true;native.parentElement!.closest('details')!.open=true;});
    const nativeRange=async (id:string,value:string)=>act(()=>{
      const el=host.querySelector<HTMLSelectElement>('[data-testid="'+id+'"]')!;
      el.value=value;el.dispatchEvent(new Event('change',{bubbles:true}));
    });
    await nativeRange('retime-range-start','250');await nativeRange('retime-range-end','750');
    const nativeField=native.querySelector<HTMLInputElement>('input:not([type=checkbox])')!;
    await act(()=>{nativeField.focus();Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(nativeField,'2');nativeField.dispatchEvent(new Event('input',{bubbles:true}));nativeField.dispatchEvent(new Event('change',{bubbles:true}));nativeField.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));});
    const nativeBtn=(name:string)=>[...native.querySelectorAll('button')].find(row=>row.textContent===name)!;
    await act(()=>nativeBtn('预览幅度').click());
    expect(btn('采纳动作源幅度')).toBeUndefined();
    expect(nativeBtn('采纳幅度')).toBeTruthy();
    expect((currentDraft as AnimationCurveDraft|null)?.project.shots).not.toEqual(project.shots);
    expect(editor.getSnapshot()).toBe(snapshot);
    // Reverse direction: replacement of docked preview by a fresh source
    // candidate must leave the old native candidate impossible to adopt.
    await act(()=>btn('预览动作源幅度').click());
    expect(nativeBtn('采纳幅度')).toBeUndefined();
    expect((currentDraft as AnimationCurveDraft|null)?.project).toEqual(preview);
    expect(editor.getSnapshot()).toBe(snapshot);
    // Established template preview keeps source precedence even when a docked
    // native amplitude requests preview. Its existing Apply remains visible.
    const template=host.querySelector('#existing-template')!;
    const templateBtn=(name:string)=>[...template.querySelectorAll('button')].find(row=>row.textContent===name)!;
    await act(()=>templateBtn('预览').click());
    const templateDraft=currentDraft as AnimationCurveDraft|null;
    expect(templateDraft).toBeTruthy();expect(templateDraft?.owner).toBeUndefined();
    expect(templateBtn('应用')).toBeTruthy();expect(btn('采纳动作源幅度')).toBeUndefined();
    await act(()=>nativeBtn('预览幅度').click());
    expect(currentDraft).toBe(templateDraft);
    expect(templateBtn('应用')).toBeTruthy();expect(nativeBtn('采纳幅度')).toBeUndefined();
    await act(()=>btn('预览动作源幅度').click());
    expect(currentDraft).toBe(templateDraft);expect(btn('采纳动作源幅度')).toBeUndefined();
    await act(()=>templateBtn('取消预览').click());
    expect(currentDraft).toBeNull();expect(nativeBtn('采纳幅度')).toBeUndefined();
    await act(()=>btn('预览动作源幅度').click());
    await act(()=>btn('采纳动作源幅度').click());
    expect(editor.getSnapshot()!.project).toEqual(preview);
    expect(editor.history.getSnapshot().undoCount).toBe(1);expect(editor.undo()).toBe(true);expect(editor.getSnapshot()!.project).toEqual(project);
  } finally {await act(()=>root.unmount());host.remove();editor.clear();vi.unstubAllGlobals();}
});

it('additive source reference inside changed interval is rejected atomically, outside reference preserves evaluated boundary poses', () => {
  const f=fixture();
  const keys=[0,250,500,750,1000].map((timeMs,i)=>({timeMs,value:[0,10,30,20,40][i]!,interpolationToNext:'linear' as const}));
  const make=(referenceTimeMs:number)=>ProjectSchema.parse({...f.project,
    characters:f.project.characters.map(character=>character.id!==f.characterId?character:{
      ...character,actions:character.actions?.map(action=>action.id!==f.privateId||!('kind' in action)||action.kind!=='layered'?action:{
        ...action,tracks:action.tracks.map(track=>track.partId===f.part?{...track,keys}:track),
      }),
    }),
    shots:f.project.shots.map(shot=>shot.id!==f.shotId?shot:{...shot,timelineEvents:shot.timelineEvents.map(event=>event.id!==f.eventId?event:{...event,blendMode:'additive',referenceTimeMs})}),
  });
  const resolve=(project:ReturnType<typeof make>)=>resolveCharacterActionInstanceEditForInput(project,{shotId:f.shotId,layerId:f.layerId,timeMs:750,
    actionEdit:{actionId:f.privateId,eventId:f.eventId,sourceTimeMs:500,localTimeMs:500}})!;
  const entries=[{target:{kind:'character-part' as const,layerId:f.layerId,partId:f.part},property:'transform.offsetX' as const,expectedKeys:keys.slice(1,4),factor:2}];
  const pose=(project:ReturnType<typeof make>,timeMs:number)=>{
    const shot=project.shots.find(shot=>shot.id===f.shotId)!;
    const layer=evaluateShotAtTime(shot,timeMs,project).layers.find(row=>row.id===f.layerId)!;
    return resolveLayerVisualParts(project,shot,layer,timeMs).parts;
  };
  const unsafe=make(500), before=JSON.stringify(unsafe);
  expect(()=>refineCharacterActionInstanceSourceAmplitude(unsafe,resolve(unsafe),entries)).toThrow(/参考姿势/u);
  expect(JSON.stringify(unsafe)).toBe(before);
  const safe=make(0), edited=refineCharacterActionInstanceSourceAmplitude(safe,resolve(safe),entries);
  expect(pose(edited,750)).not.toEqual(pose(safe,750));
  for(const time of [250,375,500,1000,1125,1200])expect(pose(edited,time)).toEqual(pose(safe,time));
});
