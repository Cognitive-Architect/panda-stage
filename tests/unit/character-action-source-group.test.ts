import { editShotTake } from '../../src/domain/services/ShotTakeService';
import { readShotTake, shotTakeOverrides } from '../../src/domain/services/RehearsalChanges';
// @vitest-environment happy-dom
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { CharacterEndEffectorLockService, LayerService, ProjectSchema, ShotService, evaluateShotAtTime, resizeShotDurationNonDestructive } from '../../src/domain';
import { duplicateCharacterActionForInstance, resolveCharacterActionInstanceEditForInput, retimeCharacterActionInstanceSourceGroup } from '../../src/domain/services/CharacterActionCopyService';
import { upsertCharacterActionEvent } from '../../src/domain/services/CharacterActionEventService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { CharacterActionSourceGroupControls } from '../../src/renderer/features/timeline/CharacterActionSourceGroupControls';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { buildBoneFixture, buildLegPairFixture, LEG_PAIR_BONE_IDS, withBones } from '../helpers/boneTreeFixtures';

function fixture() {
  const fixture = buildBoneFixture(3), boneId = randomUUID(), originalId = randomUUID();
  const [part, unaffectedPart] = [fixture.partIds[1]!, fixture.partIds[2]!];
  const rig = withBones(fixture.project, fixture.characterId, [{ id: boneId, name: '骨盆', parentBoneId: null,
    partId: fixture.partIds[0], restLocal: { x: 0, y: 0, rotationDeg: 0 } }]);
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
