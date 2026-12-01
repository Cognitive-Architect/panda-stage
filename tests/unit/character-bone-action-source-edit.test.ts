import { describe, expect, it } from 'vitest';
import {
  CharacterBoneService,
  CharacterService,
  LayerService,
  ProjectSchema,
  characterActionInstanceBoneKeyRefs,
  characterActionInstanceBoneKeyTimes,
  deleteCharacterActionInstanceBoneKeyAtSourceFrame,
  duplicateCharacterActionForInstance,
  evaluateShotAtTime,
  resolveCharacterActionInstanceEditForInput,
  retimeCharacterActionInstanceSourceBoneKeys,
  revertCharacterActionForInstance,
  setCharacterActionInstanceBoneKeyEasingAtSourceFrame,
  upsertCharacterActionEvent,
  writeCharacterActionInstanceBoneValues,
  type CharacterActionEvent,
  type CharacterActionInstanceEdit,
  type LayeredCharacterAction,
  type Project,
} from '../../src/domain';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { IDS, buildProject } from './domain/testProject';

const ROOT = '78000000-0000-4000-8000-000000000000';
const UPPER = '78000000-0000-4000-8000-000000000001';
const ACTION = '78000000-0000-4000-8000-0000000000a1';
const EVENT_A = '78000000-0000-4000-8000-0000000000e1';
const EVENT_B = '78000000-0000-4000-8000-0000000000e2';

interface EditRig {
  project: Project;
  characterId: string;
  layerId: string;
  upperPartId: string;
  secondLayerId: string;
}

/** One Bone-driven layered action, played by two segments on the same Layer. */
function editRig(): EditRig {
  const parts = adaptivePartsFixture(IDS.assetChar).slice(0, 2).map((part, index) => ({
    ...part,
    restTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
    sourceRestTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
  }));
  const created = new CharacterService().createAdaptiveParts(buildProject(), { name: '骨源键角色', parts });
  const characterId = created.characters.at(-1)!.id;
  const [upperPartId] = parts.map((part) => part.partId) as [string, string];
  let project = new CharacterBoneService({ createId: () => ROOT }).createBone(created, characterId, {
    parentBoneId: null, name: 'root', restLocal: { x: 0, y: 0, rotationDeg: 0 }, length: 5,
  });
  project = new CharacterBoneService({ createId: () => UPPER }).createBone(project, characterId, {
    parentBoneId: ROOT, partId: upperPartId, name: 'upperArm.L',
    restLocal: { x: 0, y: 0, rotationDeg: 0 }, length: 60,
  });
  const action: LayeredCharacterAction = {
    id: ACTION, name: '挥手', kind: 'layered', tracks: [],
    boneTracks: [{
      boneId: UPPER,
      property: 'transform.rotationDeg',
      keys: [0, 500, 1000].map((timeMs) => ({
        timeMs,
        value: timeMs === 0 ? 0 : timeMs === 500 ? 10 : 20,
        interpolationToNext: 'linear' as const,
      })),
    }],
  };
  project = ProjectSchema.parse({
    ...project,
    characters: project.characters.map((entry) => entry.id !== characterId ? entry : {
      ...entry, actions: [action],
    }),
  });
  const layer = new LayerService().createFromAdaptiveCharacter(project, IDS.shot, characterId, { x: 500, y: 400 });
  const second = new LayerService().createFromAdaptiveCharacter(layer.project, IDS.shot, characterId, { x: 900, y: 400 });
  let withEvents = upsertCharacterActionEvent(second.project, IDS.shot, layer.layer.id, {
    actionId: ACTION, startMs: 0, endMs: 1000,
  }, () => EVENT_A);
  withEvents = upsertCharacterActionEvent(withEvents, IDS.shot, layer.layer.id, {
    actionId: ACTION, startMs: 0, endMs: 1000, priority: 5,
  }, () => EVENT_B);
  return {
    project: withEvents,
    characterId,
    layerId: layer.layer.id,
    upperPartId,
    secondLayerId: second.layer.id,
  };
}

function actionOf(project: Project, characterId: string, actionId: string): LayeredCharacterAction {
  const found = project.characters.find((entry) => entry.id === characterId)!
    .actions?.find((candidate): candidate is LayeredCharacterAction =>
      'kind' in candidate && candidate.id === actionId);
  if (!found) throw new Error(`Missing layered action ${actionId}.`);
  return found;
}

function eventOf(project: Project, eventId: string): CharacterActionEvent {
  const found = project.shots[0]!.timelineEvents.find(
    (candidate): candidate is CharacterActionEvent =>
      candidate.type === 'character-action' && candidate.id === eventId,
  );
  if (!found) throw new Error(`Missing event ${eventId}.`);
  return found;
}

function boneRotation(project: Project, layerId: string, timeMs: number): number {
  const evaluated = evaluateShotAtTime(project.shots[0]!, timeMs, project)
    .layers.find((layer) => layer.id === layerId)!;
  const pose = evaluated.characterBonePose?.find((entry) => entry.boneId === UPPER);
  if (!pose) return Number.NaN;
  return Math.atan2(pose.delta.b, pose.delta.a) * 180 / Math.PI;
}

/** Duplicate event B into its own private copy and resolve its source edit. */
function privateEdit(rig: EditRig, shotTimeMs = 500) {
  const duplicated = duplicateCharacterActionForInstance(rig.project, {
    shotId: IDS.shot, layerId: rig.layerId, eventId: EVENT_B,
  });
  const copyId = duplicated.actionId;
  const identity: CharacterActionInstanceEdit = { actionId: copyId, eventId: EVENT_B };
  const edit = resolveCharacterActionInstanceEditForInput(duplicated.project, {
    shotId: IDS.shot, layerId: rig.layerId, timeMs: shotTimeMs, actionEdit: identity,
  });
  if (!edit) throw new Error('Missing private edit.');
  return { project: duplicated.project, copyId, identity, edit };
}

describe('private Bone source-key editing (#1534)', () => {
  it.each(['single', 'batch'] as const)('retimes an explicitly selected overlapping B copy through the %s service (#1541 R01)', (mode) => {
    const rig = editRig();
    const a = duplicateCharacterActionForInstance(rig.project, {
      shotId: IDS.shot, layerId: rig.layerId, eventId: EVENT_A,
    });
    const b = privateEdit({ ...rig, project: a.project });
    const project = ProjectSchema.parse({ ...b.project, shots: b.project.shots.map(shot => ({
      ...shot, timelineEvents: shot.timelineEvents.map(event => event.id === EVENT_A ? { ...event, priority: 20 } : event),
    })) });
    const service = new CharacterBoneService();
    const address = { shotId: IDS.shot, layerId: rig.layerId, boneId: UPPER };
    const move = (inputProject: Project, actionEdit?: CharacterActionInstanceEdit | null) => mode === 'single'
      ? service.retimeBoneKey(inputProject, { ...address, fromTimeMs: 500, toTimeMs: 750, actionEdit })
      : service.retimeBoneKeys(inputProject, { ...address, fromTimesMs: [500], deltaFrames: 6, actionEdit });
    const next = move(project, b.identity);
    expect(actionOf(next, rig.characterId, b.copyId).boneTracks![0]!.keys.map(key => key.timeMs)).toEqual([0, 750, 1000]);
    expect(actionOf(next, rig.characterId, a.actionId)).toEqual(actionOf(project, rig.characterId, a.actionId));
    expect(actionOf(next, rig.characterId, ACTION)).toEqual(actionOf(project, rig.characterId, ACTION));
    expect(next.shots).toEqual(project.shots);
    expect(() => move(project, { ...b.identity, actionId: ACTION })).toThrow(/编辑目标已失效/);
    const base = service.applyBonePose(project, { ...address, timeMs: 500, actionEdit: null }, { 'transform.rotationDeg': 17 });
    const movedBase = move(base, null);
    expect(movedBase.characters).toEqual(base.characters);
    const clip = movedBase.shots[0]!.layers.find(layer => layer.id === rig.layerId)!.animationClip!;
    expect(clip.tracks.some(track => track.target.kind === 'character-bone' &&
      track.keys.some(key => key.timeMs === 750))).toBe(true);
    // With no explicit identity, the historical default still selects A.
    const compatible = move(project);
    expect(actionOf(compatible, rig.characterId, a.actionId).boneTracks![0]!.keys.map(key => key.timeMs)).toEqual([0, 750, 1000]);
    expect(actionOf(compatible, rig.characterId, b.copyId)).toEqual(actionOf(project, rig.characterId, b.copyId));
  });

  it('writes the selected copy only and leaves the shared origin, the sibling segment and the other instance intact', () => {
    const rig = editRig();
    const { project, copyId, edit } = privateEdit(rig);
    const sharedBefore = JSON.stringify(actionOf(project, rig.characterId, ACTION));
    const next = writeCharacterActionInstanceBoneValues(project, edit, UPPER, {
      'transform.rotationDeg': 40,
    });
    // The private copy owns the new source key at the resolved source frame.
    const copy = actionOf(next, rig.characterId, copyId);
    const track = copy.boneTracks!.find((entry) => entry.boneId === UPPER)!;
    expect(track.keys.map((key) => [key.timeMs, key.value])).toContainEqual([500, 40]);
    // The shared origin, the unselected sibling segment and the other Layer are
    // byte-identical.
    expect(JSON.stringify(actionOf(next, rig.characterId, ACTION))).toBe(sharedBefore);
    expect(eventOf(next, EVENT_A)).toEqual(eventOf(project, EVENT_A));
    expect(next.shots[0]!.layers.find((layer) => layer.id === rig.secondLayerId))
      .toEqual(project.shots[0]!.layers.find((layer) => layer.id === rig.secondLayerId));
    // The copy plays its own value; the base clip is never written.
    expect(boneRotation(next, rig.layerId, 500)).toBeCloseTo(40, 4);
    expect(next.shots[0]!.layers.find((layer) => layer.id === rig.layerId)?.animationClip).toBeUndefined();
  });

  it('keeps the base Layer Clip as the explicit null target and honours an explicit private identity', () => {
    const rig = editRig();
    const duplicated = duplicateCharacterActionForInstance(rig.project, {
      shotId: IDS.shot, layerId: rig.layerId, eventId: EVENT_B,
    });
    const sharedBefore = JSON.stringify(actionOf(duplicated.project, rig.characterId, ACTION));
    const bones = new CharacterBoneService();
    // Explicit null: the write goes to the base Layer Clip even inside a copy.
    const base = bones.applyBonePose(duplicated.project, {
      shotId: IDS.shot, layerId: rig.layerId, boneId: UPPER, timeMs: 500, actionEdit: null,
    }, { 'transform.rotationDeg': 15 });
    expect(base.shots[0]!.layers.find((layer) => layer.id === rig.layerId)?.animationClip).toBeDefined();
    expect(JSON.stringify(actionOf(base, rig.characterId, ACTION))).toBe(sharedBefore);
    expect(actionOf(base, rig.characterId, duplicated.actionId).boneTracks).toEqual(
      actionOf(duplicated.project, rig.characterId, duplicated.actionId).boneTracks,
    );
    // An explicit private identity writes the copy and never the Clip.
    const copyWrite = bones.applyBonePose(duplicated.project, {
      shotId: IDS.shot, layerId: rig.layerId, boneId: UPPER, timeMs: 500,
      actionEdit: { actionId: duplicated.actionId, eventId: EVENT_B },
    }, { 'transform.rotationDeg': 15 });
    expect(copyWrite.shots[0]!.layers.find((layer) => layer.id === rig.layerId)?.animationClip).toBeUndefined();
    expect(actionOf(copyWrite, rig.characterId, duplicated.actionId).boneTracks)
      .not.toEqual(actionOf(duplicated.project, rig.characterId, duplicated.actionId).boneTracks);
    // The shared origin still owns its own values.
    expect(JSON.stringify(actionOf(copyWrite, rig.characterId, ACTION))).toBe(sharedBefore);
  });

  it('refuses a stale explicit identity instead of writing another segment', () => {
    const rig = editRig();
    const { project, identity, edit } = privateEdit(rig);
    const before = JSON.stringify(project);
    expect(() => new CharacterBoneService().applyBonePose(project, {
      shotId: IDS.shot, layerId: rig.layerId, boneId: UPPER, timeMs: 500,
      actionEdit: { ...identity, eventId: EVENT_A },
    }, { 'transform.rotationDeg': 30 })).toThrow(/编辑目标已失效/);
    // A stale source snapshot is refused by the domain write itself.
    expect(() => writeCharacterActionInstanceBoneValues({
      ...project,
      characters: project.characters.map((entry) => entry.id !== rig.characterId ? entry : {
        ...entry,
        actions: entry.actions!.map((candidate) =>
          candidate.id === edit.actionId && 'kind' in candidate
            ? { ...candidate, boneTracks: [] }
            : candidate),
      }),
    }, edit, UPPER, { 'transform.rotationDeg': 30 })).toThrow(/关键帧已变化/);
    expect(JSON.stringify(project)).toBe(before);
  });

  it('reads, deletes, retimes and re-eases the copy source keys on the shared source grid', () => {
    const rig = editRig();
    const { project, edit } = privateEdit(rig);
    const refs = characterActionInstanceBoneKeyRefs(edit, UPPER);
    // The exclusive end is not projected into the segment, exactly like the
    // Part lane; the 0 ms reference is a real marker.
    expect(refs.map((ref) => ref.sourceFrameTimeMs)).toEqual([0, 500]);
    expect(characterActionInstanceBoneKeyTimes(edit, UPPER)).toEqual([500, 1000]);
    // Delete the 500 ms source key; the 0 ms reference is protected.
    const deleted = deleteCharacterActionInstanceBoneKeyAtSourceFrame(project, edit, UPPER, 500);
    expect(characterActionInstanceBoneKeyTimes(
      resolveCharacterActionInstanceEditForInput(deleted, {
        shotId: IDS.shot, layerId: rig.layerId, timeMs: 500, actionEdit: edit,
      })!, UPPER,
    )).toEqual([1000]);
    expect(() => deleteCharacterActionInstanceBoneKeyAtSourceFrame(project, edit, UPPER, 0))
      .toThrow(/0 秒基础姿势关键帧不可删除/);
    // Retime 500 -> 750 on the source grid.
    const retimed = retimeCharacterActionInstanceSourceBoneKeys(project, edit, UPPER, [500], 6);
    const retimedEdit = resolveCharacterActionInstanceEditForInput(retimed, {
      shotId: IDS.shot, layerId: rig.layerId, timeMs: 500, actionEdit: edit,
    })!;
    expect(characterActionInstanceBoneKeyTimes(retimedEdit, UPPER)).toEqual([750, 1000]);
    // Easing applies to the outgoing interval of the retimed key.
    const eased = setCharacterActionInstanceBoneKeyEasingAtSourceFrame(retimed, retimedEdit, UPPER, 750, 'step');
    const easedTrack = actionOf(eased, rig.characterId, edit.actionId)
      .boneTracks!.find((entry) => entry.boneId === UPPER)!;
    expect(easedTrack.keys.find((key) => key.timeMs === 750)?.interpolationToNext).toBe('step');
  });

  it('keeps Bone tracks and their 0 ms reference through revert and a save-reopen cycle', () => {
    const rig = editRig();
    const { project, copyId } = privateEdit(rig);
    const reverted = revertCharacterActionForInstance(project, {
      shotId: IDS.shot, layerId: rig.layerId, eventId: EVENT_B,
    });
    expect(reverted.characters.find((entry) => entry.id === rig.characterId)!
      .actions?.some((candidate) => candidate.id === copyId)).toBe(false);
    // The reopened (JSON round-trip) project still carries the Bone channels.
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(project)));
    expect(actionOf(reopened, rig.characterId, copyId).boneTracks?.[0]?.keys[0]).toMatchObject({ timeMs: 0 });
    expect(boneRotation(reopened, rig.layerId, 500)).toBeCloseTo(boneRotation(project, rig.layerId, 500), 6);
  });
});
