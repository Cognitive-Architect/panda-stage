import { separateArtworkOccurrence } from '../../../src/domain/services/EditorialArtworkOccurrenceService';
import { saveEditorialSequence } from '../../../src/domain/services/EditorialSequenceService';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { characterEndEffectorLayerStageMatrix } from '../../../src/domain/character-end-effector-lock';
import { evaluatedLayerWorldMatrix } from '../../../src/domain/layer-parent-space';
import { ProjectSchema, type Project } from '../../../src/domain/models/project';
import { evaluateExportShotAtTime } from '../../../src/export-renderer/evaluateExportShotAtTime';
import { upsertCharacterActionEvent } from '../../../src/domain/services/CharacterActionEventService';
import { doorGripHands, planDoorGrip } from '../../../src/domain/services/DoorGripService';
import { bindEffectCue, followEffectCues } from '../../../src/domain/services/EffectCueService';
import { editShotTake } from '../../../src/domain/services/ShotTakeService';
import { readShotTake } from '../../../src/domain/services/RehearsalChanges';
import { CharacterBoneService } from '../../../src/domain/services/CharacterBoneService';
import { editLayerContactMark, pointThroughContactMatrix as point } from '../../../src/domain/services/LayerContactMarkService';
import { frameTimeMs } from '../../../src/domain/timeline/frame-grid';
import { DesktopAutomationRendererRequestSchema } from '../../../src/shared/desktop-automation-api';
import { executeDesktopAutomation } from '../../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../../src/renderer/stores/EditorProjectStore';
import { adaptiveCharacterOf, buildLegPairFixture, LEG_PAIR_BONE_IDS } from '../../helpers/boneTreeFixtures';
import { saveAndReopenProject } from '../../helpers/saveAndReopenProject';

const time = (frame: number) => frameTimeMs(frame);
const delta = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);
function fixture() {
  const rig = buildLegPairFixture();
  const { leftFoot: handBoneId, leftShin, rightShin } = LEG_PAIR_BONE_IDS;
  const ids = { doorLayerId: randomUUID(), parentId: randomUUID(), actionId: randomUUID(), hingeMarkId: randomUUID(), gripMarkId: randomUUID() };
  const actor = adaptiveCharacterOf(rig.project, rig.characterId);
  const shotOf = (project: Project) => project.shots.find(row => row.id === rig.shotId)!;
  const pose = (project: Project, frame: number, id: string) =>
    evaluateExportShotAtTime(project, shotOf(project), time(frame)).layers.find(row => row.id === id)!;
  const hand = (project: Project, frame: number, boneId: string = handBoneId) => {
    const layer = pose(project, frame, rig.layerId), bone = layer.characterBonePose!.find(row => row.boneId === boneId)!.world;
    return point(characterEndEffectorLayerStageMatrix(layer, rig.clipCenter), { x: bone.tx, y: bone.ty });
  };
  const key = (frame: number, value: number) => ({ timeMs: time(frame), value, interpolationToNext: 'linear' as const });
  const shot = shotOf(rig.project);
  const prop = shot.layers.find(row => row.source.kind === 'asset' && row.id !== shot.backgroundLayerId) ?? shot.layers[0]!;
  const project = ProjectSchema.parse({
    ...rig.project, characters: rig.project.characters.map(row => row.id === actor.id ? { ...actor,
      bones: actor.bones!.map(bone => bone.id === handBoneId ? { ...bone, name: '自定义握持末端', semanticSlot: 'hand.L' }
        : bone.id === leftShin ? { ...bone, name: '左前臂', semanticSlot: 'lowerArm.L' }
        : bone.id === LEG_PAIR_BONE_IDS.leftThigh ? { ...bone, name: '左上臂', semanticSlot: 'upperArm.L' }
        : bone.id === LEG_PAIR_BONE_IDS.rightFoot ? { ...bone, semanticSlot: 'foot.R' } : bone),
      actions: [{ id: ids.actionId, kind: 'layered', name: '原动作', tracks: [],
        boneTracks: [{ boneId: leftShin, property: 'transform.rotationDeg', keys: [key(0, -65), key(30, -65)] },
          { boneId: rightShin, property: 'transform.rotationDeg', keys: [key(0, 4), key(30, 25)] }] }] } : row),
    shots: rig.project.shots.map(row => row.id !== shot.id ? row : { ...shot, layers: [
      ...shot.layers.map(layer => layer.id !== rig.layerId ? layer : { ...layer, flipX: true, rotationDeg: -4,
        shotMotion: { ...layer.shotMotion, tracks: [{ target: { kind: 'layer', layerId: layer.id },
          property: 'transform.offsetX', keys: [key(0, 0), key(8, 14), key(19, 25)] }] } }),
      { ...prop, id: ids.parentId, name: '移动父级', x: 0, y: 0, rotationDeg: 4, scaleX: 1.15, scaleY: .93,
        zIndex: 20, shotMotion: { tracks: [{ target: { kind: 'layer', layerId: ids.parentId },
          property: 'transform.offsetX', keys: [key(0, 0), key(20, 10)] }] } },
      { ...prop, id: ids.doorLayerId, name: '门', x: 95, y: 210, zIndex: 21, flipX: true, rotationDeg: -2,
        parentLayerId: ids.parentId, shotMotion: { tracks: [{ target: { kind: 'layer', layerId: ids.doorLayerId },
          property: 'transform.rotationDeg', keys: [key(0, 0), key(8, 0), key(13, 2), key(21, 3)] }] } },
    ] }),
  });
  let base = upsertCharacterActionEvent(project, shot.id, rig.layerId, { actionId: ids.actionId, startMs: 0, endMs: time(30) });
  const sourceEventId = shotOf(base).timelineEvents.find(row => row.type === 'character-action' && row.actionId === ids.actionId)!.id;
  const asAuthored = hand(base, 3);
  base = editLayerContactMark(base, shot.id, ids.doorLayerId, { kind: 'contact.mark', timeMs: time(3),
    mark: { kind: 'hinge', name: '门轴', start: { x: asAuthored.x, y: asAuthored.y - 160 } } }, () => ids.hingeMarkId);
  base = editLayerContactMark(base, shot.id, ids.doorLayerId, { kind: 'contact.mark', timeMs: time(3),
    mark: { kind: 'grip', name: '把手握线', start: { ...asAuthored, y: asAuthored.y - 12 }, end: { ...asAuthored, y: asAuthored.y + 12 } } },
  () => ids.gripMarkId);
  const input = { shotId: shot.id, doorLayerId: ids.doorLayerId, actorLayerId: rig.layerId, sourceEventId,
    hingeMarkId: ids.hingeMarkId, gripMarkId: ids.gripMarkId, handBoneId, gripFrame: 3, handoffFrame: 8, releaseFrame: 13, recoveryFrame: 19 };
  const door = (project: Project) => shotOf(project).layers.find(row => row.id === input.doorLayerId)!;
  const matrix = (project: Project, frame: number) => evaluatedLayerWorldMatrix(pose(project, frame, ids.doorLayerId));
  const mark = (project: Project, frame: number, kind: 'hinge' | 'grip') => {
    const { start, end } = door(project).contactMarks!.find(row => row.kind === kind)!;
    return point(matrix(project, frame), end ? { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 } : start);
  };
  const apply = (project = base, edit = input) => {
    const result = planDoorGrip(project, edit);
    if (result.status !== 'planned') throw new Error('frame ' + result.frame + ': ' + result.message);
    return result;
  };
  return { base, input, shotOf, hand, door, matrix, mark, apply, rightShin };
}

it('keeps one door on its moving, rotated, flipped ancestry, with continuous handoff and undisturbed outside poses', () => {
  const { base, input, hand, door, matrix, mark, apply, rightShin } = fixture();
  const result = apply();
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(result.project)));
  expect(door(reopened).parentLayerId).toBe(door(base).parentLayerId);
  expect(door(reopened).shotMotion).toEqual(door(base).shotMotion);
  expect(door(reopened).parentKeys).toHaveLength(input.recoveryFrame - input.gripFrame + 1);
  expect(matrix(reopened, 6)).not.toEqual(matrix(base, 6));
  for (const frame of [3, 4, 7, 8, 9, 12, 13]) {
    expect(delta(mark(reopened, frame, 'hinge'), mark(base, frame, 'hinge'))).toBeLessThan(.001);
    expect(delta(hand(reopened, frame), mark(reopened, frame, 'grip'))).toBeLessThan(.75);
    expect(delta(hand(reopened, frame), hand(reopened, frame - 1))).toBeLessThan(6);
    expect(hand(reopened, frame, rightShin)).toEqual(hand(base, frame, rightShin));
  }
  expect(delta(hand(reopened, 16), mark(reopened, 16, 'grip'))).toBeGreaterThan(.2);
  for (const frame of [0, 2, 19, 20, 22]) {
    expect(matrix(reopened, frame)).toEqual(matrix(base, frame));
    expect(hand(reopened, frame)).toEqual(hand(base, frame));
  }
});

it('moves the release from the original authored motion after reopen without compounding offsets or overwriting hand edits', async () => {
  const { base, input, apply, hand, matrix, door } = fixture();
  const first = apply();
  const reopened = await saveAndReopenProject(first.project);
  const newInput = { ...input, releaseFrame: 15 };
  const updated = apply(reopened, newInput);
  const fresh = apply(base, newInput);
  expect(updated.eventId).toBe(first.eventId);
  for (const frame of [3, 8, 12, 13, 14, 15, 17, 19, 20]) {
    expect(matrix(updated.project, frame)).toEqual(matrix(fresh.project, frame));
    expect(hand(updated.project, frame)).toEqual(hand(fresh.project, frame));
  }
  expect(hand(updated.project, 14)).not.toEqual(hand(reopened, 14));
  const edited = structuredClone(reopened);
  door(edited).parentKeys![2]!.parentSpaceOffset!.tx += 4;
  expect(() => apply(edited, newInput)).toThrow('保留现有键');
  expect(door(edited).parentKeys![2]!.parentSpaceOffset!.tx).not.toBe(door(reopened).parentKeys![2]!.parentSpaceOffset!.tx);
});

it('limits an unreachable stage to the selected candidate and exposes the native Agent command contract', () => {
  const { base, input, door } = fixture();
  const broken = structuredClone(base);
  const item = door(broken);
  item.shotMotion!.tracks[0]!.keys.push({ timeMs: time(11), value: 130, interpolationToNext: 'linear' });
  item.shotMotion!.tracks[0]!.keys.sort((a, b) => a.timeMs - b.timeMs);
  const before = structuredClone(broken);
  const constrained = planDoorGrip(broken, input);
  expect(constrained).toMatchObject({ status: 'constraint' });
  expect(broken).toEqual(before);
  expect(door(broken).parentKeys).toBeUndefined();
  const { shotId, ...args } = input;
  editorProjectStore.open('door-grip.pandastage', base);
  try {
    const before = editorProjectStore.getSnapshot()!;
    const sessionId = randomUUID(), session = { sessionId, projectId: base.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    const run = (name: 'prop.door-grip.plan' | 'prop.door-grip.apply', expectedRevision: number, previewInEditor?: boolean) =>
      executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({ requestId: randomUUID(), sessionId, appVersion: 'test',
        deadlineMs: Date.now() + 5000, command: { name, session, shotId, expectedRevision, input: args,
          ...(previewInEditor && { previewInEditor }) } }), next => Boolean(door(next).doorGrip));
    expect(run('prop.door-grip.plan', before.revision, true)).toMatchObject({ ok: true, data: { status: 'planned', previewed: true } });
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(run('prop.door-grip.apply', before.revision)).toMatchObject({ ok: true, data: { status: 'applied' } });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(door(editorProjectStore.getSnapshot()!.project).doorGrip).toMatchObject({ releaseFrame: input.releaseFrame });
    expect(run('prop.door-grip.apply', before.revision)).toMatchObject({ ok: false });
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project).toEqual(before.project);
  } finally { editorProjectStore.clear(); }
});

it('keeps the native release marker identity and follows a linked reaction once without detaching existing event references', () => {
  const { base, input, apply, shotOf } = fixture();
  const first = apply();
  const reactionId = randomUUID(), linkedLayerId = shotOf(base).layers.find(row => row.id !== input.doorLayerId &&
    row.id !== input.actorLayerId && row.id !== shotOf(base).backgroundLayerId)!.id;
  const withReaction = ProjectSchema.parse({ ...first.project, shots: first.project.shots.map(shot => shot.id === input.shotId
    ? { ...shot, timelineEvents: [...shot.timelineEvents, { id: reactionId, type: 'visibility', layerId: linkedLayerId,
      startMs: time(16), endMs: time(18), visible: true }] } : shot) });
  const marker = { kind: 'marker' as const, id: first.releaseMarkerId };
  const linked = bindEffectCue(withReaction, input.shotId, { name: '松手反应', driver: marker,
    layerIds: [], eventIds: [reactionId], audioClipIds: [] }).project;
  const prior = bindEffectCue(linked, input.shotId, { name: '与原交接段绑定', driver: { kind: 'event', id: first.eventId, edge: 'start' },
    layerIds: [linkedLayerId], eventIds: [], audioClipIds: [] }).project;
  const revised = apply(prior, { ...input, releaseFrame: 15 });
  expect(revised.releaseMarkerId).toBe(first.releaseMarkerId);
  expect(shotOf(revised.project).timelineMarkers?.find(row => row.id === first.releaseMarkerId)?.timeMs).toBe(time(15));
  expect(shotOf(revised.project).effectCues).toHaveLength(2);
  const linkedReaction = (project: Project) => shotOf(project).timelineEvents.find(row => row.id === reactionId)!;
  expect(linkedReaction(revised.project)).toMatchObject({ startMs: time(18), endMs: time(20) });
  expect(linkedReaction(followEffectCues(prior, revised.project))).toEqual(linkedReaction(revised.project));
});

it('requires one formally mapped hand per side and refuses a known foot or a hand-named prop', () => {
  const { base, input, shotOf } = fixture();
  const actorLayer = shotOf(base).layers.find(layer => layer.id === input.actorLayerId)!;
  if (actorLayer.source.kind !== 'character') throw new Error('missing rig');
  const id = actorLayer.source.characterId;
  const actor = adaptiveCharacterOf(base, id);
  expect(doorGripHands(actor).map(row => row.id)).toEqual([input.handBoneId]);
  expect(() => planDoorGrip(base, { ...input, handBoneId: LEG_PAIR_BONE_IDS.rightFoot })).toThrow('脚和道具');
  const bones = new CharacterBoneService();
  const unmapped = bones.updateBone(base, id, input.handBoneId, { name: '左手道具', semanticSlot: 'accessory.L' });
  expect(doorGripHands(adaptiveCharacterOf(unmapped, id))).toEqual([]);
  expect(() => planDoorGrip(unmapped, input)).toThrow('脚和道具');
  const mapped = bones.updateBone(unmapped, id, input.handBoneId, { name: '腕点 37', semanticSlot: 'hand.L' });
  expect(planDoorGrip(mapped, input).status).toBe('planned');
  const ambiguous = bones.updateBone(mapped, id, LEG_PAIR_BONE_IDS.rightFoot, { semanticSlot: 'hand.L' });
  expect(doorGripHands(adaptiveCharacterOf(ambiguous, id))).toEqual([]);
});

it.each([false, true])('keeps a retained alternate (has overrides: %s) and its old private action when live release changes', hasOverrides => {
  const { input, apply, shotOf, door, hand } = fixture();
  const first = apply();
  const forked = editShotTake(first.project, input.shotId, { kind: 'fork', name: '调整版' });
  const set = forked.shotTakes!.find(row => row.shotId === input.shotId)!;
  const other = set.takes.find(row => row.id !== set.activeId)!;
  const retained = !hasOverrides ? forked : ProjectSchema.parse({ ...forked, shotTakes: [{ ...set,
    takes: set.takes.map(take => take.id === other.id
      ? { ...take, overrides: [{ path: [{ field: 'timelineMarkers' }, { id: first.releaseMarkerId }, { field: 'name' }], value: '保留版松手' }] }
      : take),
  }] });
  const previousActionId = door(retained).doorGrip!.actionId;
  const actorId = shotOf(retained).layers.find(row => row.id === input.actorLayerId)?.source;
  if (actorId?.kind !== 'character') throw new Error('missing rig');
  const previousAction = adaptiveCharacterOf(retained, actorId.characterId).actions!.find(row => row.id === previousActionId);
  editorProjectStore.open('door-grip-takes.pandastage', retained);
  try {
    const revised = apply(retained, { ...input, releaseFrame: 15 });
    editorProjectStore.updateProject(revised.project, '更新当前门手交接');
    const saved = editorProjectStore.getSnapshot()!.project;
    expect(door(saved).doorGrip!.actionId).not.toBe(previousActionId);
    expect(adaptiveCharacterOf(saved, actorId.characterId).actions!.find(row => row.id === previousActionId)).toEqual(previousAction);
    const takeSet = saved.shotTakes!.find(row => row.shotId === input.shotId)!;
    const alt = readShotTake(shotOf(saved), takeSet.takes.find(row => row.id === other.id)!.overrides);
    expect(alt.timelineEvents.find(row => row.id === first.eventId)).toMatchObject({ actionId: previousActionId });
    const viewed = editShotTake(saved, input.shotId, { kind: 'switch', takeId: other.id });
    expect(hand(viewed, 14)).toEqual(hand(first.project, 14));
    expect(hand(viewed, 14)).not.toEqual(hand(saved, 14));
    expect(door(viewed).doorGrip?.releaseFrame).toBe(input.releaseFrame);
    if (hasOverrides) expect(shotOf(viewed).timelineMarkers?.find(row => row.id === first.releaseMarkerId)?.name).toBe('保留版松手');
  } finally { editorProjectStore.clear(); }
});

it('does not interpret an unrelated source event as the generated pass owner', () => {
  const { input, apply, door } = fixture();
  const altered = structuredClone(apply().project);
  door(altered).doorGrip!.sourceEventId = door(altered).doorGrip!.eventId;
  const before = structuredClone(altered);
  expect(() => apply(altered, { ...input, releaseFrame: 15 })).toThrow('保留现有键');
  expect(altered).toEqual(before);
});

it('refuses to separate a repeated door-grip occurrence even without an active generated timeline event', () => {
  const { base, apply, input, door } = fixture();
  const planned = apply(base).project;
  const source = planned.shots.find(shot => shot.id === input.shotId)!;
  const receipt = door(planned).doorGrip!;
  const sequenceId = randomUUID(), occurrenceId = randomUUID();
  const before = saveEditorialSequence(ProjectSchema.parse({ ...planned, shots: planned.shots.map(shot =>
    shot.id !== input.shotId ? shot : { ...shot, timelineEvents: shot.timelineEvents.filter(event => event.id !== receipt.eventId) }) }),
  { id: sequenceId, name: '开门出场重用', occurrences: [
    { id: randomUUID(), shotId: source.id, sourceInMs: 0, sourceOutMs: source.durationMs },
    { id: occurrenceId, shotId: source.id, sourceInMs: 0, sourceOutMs: source.durationMs },
  ] });
  expect(door(before).doorGrip).toEqual(receipt);
  const snapshot = JSON.stringify(before);
  expect(() => separateArtworkOccurrence(before, sequenceId, occurrenceId)).toThrow(/门把手/);
  expect(JSON.stringify(before)).toBe(snapshot);
});
