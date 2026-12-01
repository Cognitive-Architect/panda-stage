import { describe, expect, it } from 'vitest';
import {
  CharacterBoneService,
  CharacterService,
  LayerService,
  ProjectSchema,
  captureCharacterPartAnimationBasis,
  characterEndEffectorLayerStageMatrix,
  evaluateShotAtTime,
  mixCharacterActionValues,
  resolveLayerVisualParts,
  upsertCharacterActionEvent,
  type AdaptivePartsCharacter,
  type CharacterActionMixSegment,
  type LayeredCharacterAction,
  type Project,
} from '../../src/domain';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { IDS, buildProject } from './domain/testProject';

const ROOT = '77000000-0000-4000-8000-000000000000';
const UPPER = '77000000-0000-4000-8000-000000000001';
const FORE = '77000000-0000-4000-8000-000000000002';
const HAND = '77000000-0000-4000-8000-000000000003';
const ACTION_A = '77000000-0000-4000-8000-0000000000a1';
const ACTION_B = '77000000-0000-4000-8000-0000000000b1';
const EVENT_A = '77000000-0000-4000-8000-0000000000e1';
const EVENT_B = '77000000-0000-4000-8000-0000000000e2';

interface BoneMixedRig {
  project: Project;
  characterId: string;
  layerId: string;
  upperPartId: string;
  forePartId: string;
}

function rotationBoneTrack(boneId: string, endValue: number, middleValue?: number) {
  const stops = middleValue === undefined ? [0, 1000] : [0, 500, 1000];
  return {
    boneId,
    property: 'transform.rotationDeg' as const,
    keys: stops.map((timeMs) => ({
      timeMs,
      value: timeMs === 0 ? 0 : middleValue === undefined ? endValue : timeMs === 500 ? middleValue : endValue,
      interpolationToNext: 'linear' as const,
    })),
  };
}

/** Two-Bone arm chain over two body Parts, with no authored Clip keys. */
function boneMixedRig(): BoneMixedRig {
  const parts = adaptivePartsFixture(IDS.assetChar).slice(0, 3).map((part, index) => ({
    ...part,
    restTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
    sourceRestTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
  }));
  const created = new CharacterService().createAdaptiveParts(buildProject(), { name: '骨轨混合角色', parts });
  const characterId = created.characters.at(-1)!.id;
  const [upperPartId, forePartId] = parts.map((part) => part.partId) as [string, string, string];
  let project = new CharacterBoneService({ createId: () => ROOT }).createBone(created, characterId, {
    parentBoneId: null, name: 'root', restLocal: { x: 0, y: 0, rotationDeg: 0 }, length: 5,
  });
  project = new CharacterBoneService({ createId: () => UPPER }).createBone(project, characterId, {
    parentBoneId: ROOT, partId: upperPartId, name: 'upperArm.L',
    restLocal: { x: 0, y: 0, rotationDeg: 0 }, length: 60,
  });
  project = new CharacterBoneService({ createId: () => FORE }).createBone(project, characterId, {
    parentBoneId: UPPER, partId: forePartId, name: 'forearm.L',
    restLocal: { x: 60, y: 0, rotationDeg: 0 }, length: 50,
  });
  // A third Bone gives the end-effector lock a legal two-parent chain (root is
  // never solved), which is the v1 lock contract.
  project = new CharacterBoneService({ createId: () => HAND }).createBone(project, characterId, {
    parentBoneId: FORE, name: 'hand.L',
    restLocal: { x: 50, y: 0, rotationDeg: 0 }, length: 20,
  });
  const layer = new LayerService().createFromAdaptiveCharacter(project, IDS.shot, characterId, { x: 600, y: 400 });
  return { project: layer.project, characterId, layerId: layer.layer.id, upperPartId, forePartId };
}

function character(project: Project, characterId: string): AdaptivePartsCharacter {
  const found = project.characters.find((candidate) => candidate.id === characterId);
  if (!found || found.mode !== 'adaptive-parts') throw new Error('Missing adaptive character.');
  return found;
}

/** Install two layered actions, one per Bone, at the given priorities. */
function withActions(
  rig: BoneMixedRig,
  actions: { id: string; boneId: string; endValue: number; middleValue?: number }[],
): Project {
  return ProjectSchema.parse({
    ...rig.project,
    characters: rig.project.characters.map((entry) => entry.id !== rig.characterId ? entry : {
      ...entry,
      actions: actions.map(({ id, boneId, endValue, middleValue }): LayeredCharacterAction => ({
        id, name: id.slice(-4), kind: 'layered', tracks: [],
        boneTracks: [rotationBoneTrack(boneId, endValue, middleValue)],
      })),
    }),
  });
}

function segment(
  action: LayeredCharacterAction,
  overrides: Partial<CharacterActionMixSegment> = {},
): CharacterActionMixSegment {
  return {
    eventId: EVENT_A, eventStartMs: 0, priority: 0, weight: 1, blendMode: 'override',
    action, localTimeMs: 500, ...overrides,
  };
}

function mixedBoneValue(
  rig: BoneMixedRig,
  segments: CharacterActionMixSegment[],
  boneId = UPPER,
  timeMs = 1000,
): number {
  const resolved = segments.map((entry) => ({ ...entry, localTimeMs: timeMs }));
  const values = mixCharacterActionValues({
    layerId: rig.layerId,
    baseValues: [],
    segments: resolved,
    character: character(rig.project, rig.characterId),
    protectedPartIds: new Set<string>(),
  }).values;
  const found = values.find((value) =>
    value.target.kind === 'character-bone' && value.target.boneId === boneId &&
    value.property === 'transform.rotationDeg');
  return found?.value ?? Number.NaN;
}

/** Absolute rotation of one Part through the formal visual chain. */
function partRotation(project: Project, layerId: string, partId: string, timeMs: number): number {
  const shot = project.shots[0]!;
  const evaluated = evaluateShotAtTime(shot, timeMs, project).layers.find((layer) => layer.id === layerId)!;
  const part = resolveLayerVisualParts(project, shot, evaluated, timeMs)
    .parts.find((entry) => entry.partId === `${layerId}:${partId}`)!;
  const transform = part.imageTransform!;
  return Math.atan2(transform.b, transform.a) * 180 / Math.PI;
}

describe('bone-channel NLA mixing (#1533)', () => {
  it('keeps the lower stack when the same-level override weights sum below 1', () => {
    const rig = boneMixedRig();
    const project = withActions(rig, [
      { id: ACTION_A, boneId: UPPER, endValue: 40 },
      { id: ACTION_B, boneId: UPPER, endValue: 20 },
    ]);
    const [actionA, actionB] = character(project, rig.characterId).actions!.map(
      (entry) => entry as LayeredCharacterAction,
    );
    // No lower pose, so the neutral 0 is what keeps the remaining 0.2.
    expect(mixedBoneValue({ ...rig, project }, [segment(actionA!, { weight: 0.4 }), segment(actionB!, { weight: 0.4 })]))
      .toBeCloseTo(40 * 0.4 + 20 * 0.4, 6);
  });

  it('normalises the same-level weights once they exceed 1', () => {
    const rig = boneMixedRig();
    const project = withActions(rig, [
      { id: ACTION_A, boneId: UPPER, endValue: 40 },
      { id: ACTION_B, boneId: UPPER, endValue: 20 },
    ]);
    const [actionA, actionB] = character(project, rig.characterId).actions!.map(
      (entry) => entry as LayeredCharacterAction,
    );
    // 0.8 + 0.8 = 1.6 > 1: the level divides by the total instead of leaving a
    // negative lower share.
    expect(mixedBoneValue({ ...rig, project }, [segment(actionA!, { weight: 0.8 }), segment(actionB!, { weight: 0.8 })]))
      .toBeCloseTo((40 * 0.8 + 20 * 0.8) / 1.6, 6);
  });

  it('is independent of the array order and of the event id tie-break', () => {
    const rig = boneMixedRig();
    const project = withActions(rig, [
      { id: ACTION_A, boneId: UPPER, endValue: 40 },
      { id: ACTION_B, boneId: UPPER, endValue: 20 },
    ]);
    const [actionA, actionB] = character(project, rig.characterId).actions!.map(
      (entry) => entry as LayeredCharacterAction,
    );
    const forward = [segment(actionA!, { weight: 0.5 }), segment(actionB!, { weight: 0.5 })];
    const reversed = [...forward].reverse();
    expect(mixedBoneValue({ ...rig, project }, forward)).toBeCloseTo(30, 6);
    expect(mixedBoneValue({ ...rig, project }, reversed)).toBeCloseTo(30, 6);
  });

  it('lets a higher priority consume the lower result', () => {
    const rig = boneMixedRig();
    const project = withActions(rig, [
      { id: ACTION_A, boneId: UPPER, endValue: 40 },
      { id: ACTION_B, boneId: UPPER, endValue: 60 },
    ]);
    const [actionA, actionB] = character(project, rig.characterId).actions!.map(
      (entry) => entry as LayeredCharacterAction,
    );
    expect(mixedBoneValue({ ...rig, project }, [
      segment(actionA!, { weight: 0.5 }),
      segment(actionB!, { priority: 1 }),
    ])).toBeCloseTo(60, 6);
  });

  it('adds only the deviation from the source 0 ms reference', () => {
    const rig = boneMixedRig();
    const project = withActions(rig, [
      { id: ACTION_A, boneId: UPPER, endValue: 10 },
      { id: ACTION_B, boneId: UPPER, endValue: 30 },
    ]);
    const [actionA, actionB] = character(project, rig.characterId).actions!.map(
      (entry) => entry as LayeredCharacterAction,
    );
    // Lower 10, additive deviation at 500 is 30 - 0 = 30.
    expect(mixedBoneValue({ ...rig, project }, [
      segment(actionA!),
      segment(actionB!, { priority: 1, blendMode: 'additive', weight: 0.5 }),
    ])).toBeCloseTo(10 + 30 * 0.5, 6);
  });

  it('treats scale as a positive proportional channel under additive blending', () => {
    const rig = boneMixedRig();
    const scaleTrack = (boneId: string, endValue: number) => ({
      boneId, property: 'transform.scaleX' as const,
      keys: [0, 1000].map((timeMs) => ({
        timeMs, value: timeMs === 0 ? 1 : endValue, interpolationToNext: 'linear' as const,
      })),
    });
    const project = ProjectSchema.parse({
      ...rig.project,
      characters: rig.project.characters.map((entry) => entry.id !== rig.characterId ? entry : {
        ...entry,
        actions: [{ id: ACTION_A, name: 'A', kind: 'layered', tracks: [], boneTracks: [scaleTrack(UPPER, 2)] }],
      }),
    });
    const action = character(project, rig.characterId).actions![0] as LayeredCharacterAction;
    const values = mixCharacterActionValues({
      layerId: rig.layerId,
      baseValues: [{ target: { kind: 'character-bone', layerId: rig.layerId, boneId: UPPER }, property: 'transform.scaleX', value: 1.5 }],
      segments: [segment(action, { blendMode: 'additive', weight: 0.5, localTimeMs: 1000 })],
      character: character(project, rig.characterId),
      protectedPartIds: new Set<string>(),
    }).values;
    // ratio 2 -> 1, weight 0.5 -> sqrt(2).
    expect(values.find((entry) => entry.property === 'transform.scaleX')!.value).toBeCloseTo(1.5 * Math.sqrt(2), 6);
  });

  it('expands a Bone mask to its subtree and never infers Bones from a Part mask', () => {
    const rig = boneMixedRig();
    const twoBoneAction: LayeredCharacterAction = {
      id: ACTION_A, name: '双臂', kind: 'layered', tracks: [],
      boneTracks: [rotationBoneTrack(UPPER, 40), rotationBoneTrack(FORE, 20)],
    };
    const project = ProjectSchema.parse({
      ...rig.project,
      characters: rig.project.characters.map((entry) => entry.id !== rig.characterId ? entry : {
        ...entry, actions: [twoBoneAction],
      }),
    });
    const masked = { ...rig, project };
    // Masking the parent Bone keeps the child chave because the child moves with it.
    expect(mixedBoneValue(masked, [segment(twoBoneAction, { mask: { boneIds: [UPPER] } })], UPPER)).toBeCloseTo(40, 6);
    expect(mixedBoneValue(masked, [segment(twoBoneAction, { mask: { boneIds: [UPPER] } })], FORE)).toBeCloseTo(20, 6);
    // Masking only the child drops the parent channel.
    expect(Number.isNaN(mixedBoneValue(masked, [segment(twoBoneAction, { mask: { boneIds: [FORE] } })], UPPER)))
      .toBe(true);
    expect(mixedBoneValue(masked, [segment(twoBoneAction, { mask: { boneIds: [FORE] } })], FORE)).toBeCloseTo(20, 6);
    // A Part mask restricts Parts only and must not restrict the driving Bone.
    expect(mixedBoneValue(masked, [segment(twoBoneAction, { mask: { partIds: [rig.forePartId] } })], UPPER))
      .toBeCloseTo(40, 6);
    // A property mask hits exactly the named channel.
    expect(Number.isNaN(mixedBoneValue(masked, [segment(twoBoneAction, { mask: { properties: ['transform.scaleX'] } })], UPPER)))
      .toBe(true);
  });

  it('plays two overlapping Bone actions on one Layer through the formal evaluator', () => {
    const rig = boneMixedRig();
    let project = withActions(rig, [
      { id: ACTION_A, boneId: UPPER, endValue: 40 },
      { id: ACTION_B, boneId: FORE, endValue: 25 },
    ]);
    project = upsertCharacterActionEvent(project, IDS.shot, rig.layerId, {
      actionId: ACTION_A, startMs: 0, endMs: 1000,
    }, () => EVENT_A);
    project = upsertCharacterActionEvent(project, IDS.shot, rig.layerId, {
      actionId: ACTION_B, startMs: 0, endMs: 1000, priority: 1,
    }, () => EVENT_B);
    expect(partRotation(project, rig.layerId, rig.upperPartId, 500)).toBeCloseTo(20, 3);
    // The forearm Part follows the chain: 20 (upper) + 12.5 (forearm at 500).
    expect(partRotation(project, rig.layerId, rig.forePartId, 500)).toBeCloseTo(32.5, 3);
    const evaluated = evaluateShotAtTime(project.shots[0]!, 500, project)
      .layers.find((layer) => layer.id === rig.layerId)!;
    expect(evaluated.characterActionMix).toMatchObject({ segmentCount: 2 });
    // Ownership names both Bone channels and their winning segments.
    expect(evaluated.characterBoneActionChannels).toEqual(expect.arrayContaining([
      { boneId: UPPER, property: 'transform.rotationDeg', eventId: EVENT_A },
      { boneId: FORE, property: 'transform.rotationDeg', eventId: EVENT_B },
    ]));
    // A zero-weight segment owns nothing.
    const mutedProject = {
      ...project,
      shots: project.shots.map((shot) => ({
        ...shot,
        timelineEvents: shot.timelineEvents.map((event) =>
          event.id === EVENT_B ? { ...event, weight: 0 } : event),
      })),
    };
    const muted = evaluateShotAtTime(mutedProject.shots[0]!, 500, mutedProject)
      .layers.find((layer) => layer.id === rig.layerId)!;
    expect(muted.characterBoneActionChannels).toEqual([
      { boneId: UPPER, property: 'transform.rotationDeg', eventId: EVENT_A },
    ]);
  });

  it('solves an end-effector lock from the unconstrained mixed pose of a Clip-less Layer', () => {
    const rig = boneMixedRig();
    let project = withActions(rig, [{ id: ACTION_A, boneId: UPPER, endValue: 40 }]);
    project = upsertCharacterActionEvent(project, IDS.shot, rig.layerId, {
      actionId: ACTION_A, startMs: 0, endMs: 1000,
    }, () => EVENT_A);
    const shot = project.shots[0]!;
    const layer = shot.layers.find((entry) => entry.id === rig.layerId)!;
    expect(layer.animationClip).toBeUndefined();
    const center = captureCharacterPartAnimationBasis(
      project, character(project, rig.characterId), rig.layerId,
    ).fixedCharacterCenter;
    const evaluated = evaluateShotAtTime(shot, 500, project)
      .layers.find((entry) => entry.id === rig.layerId)!;
    // The lock's end effector is the leaf Bone's own pivot, not its far end.
    const pose = evaluated.characterBonePose!.find((entry) => entry.boneId === HAND)!;
    const tipX = pose.world.tx;
    const tipY = pose.world.ty;
    const stage = characterEndEffectorLayerStageMatrix(evaluated, center);
    const target = { x: stage.a * tipX + stage.c * tipY + stage.tx, y: stage.b * tipX + stage.d * tipY + stage.ty };

    const locked = (targetPoint: { x: number; y: number }) => ProjectSchema.parse({
      ...project,
      shots: project.shots.map((entry) => entry.id !== shot.id ? entry : {
        ...entry,
        layers: entry.layers.map((item) => item.id !== rig.layerId ? item : {
          ...item,
          endEffectorLocks: [{
            id: '77000000-0000-4000-8000-0000000000f1',
            boneId: HAND,
            space: 'stage' as const,
            target: targetPoint,
          }],
        }),
      }),
    });

    // A lock targeting the current tip is already satisfied: the solver really
    // ran on the action-driven pose, so nothing is left to report.
    const satisfied = locked(target);
    const satisfiedLayer = evaluateShotAtTime(satisfied.shots[0]!, 500, satisfied)
      .layers.find((entry) => entry.id === rig.layerId)!;
    expect(satisfiedLayer.endEffectorResiduals ?? []).toEqual([]);

    // An unreachable target reports a residual instead of silently keeping the
    // unconstrained pose.
    const far = locked({ x: target.x + 4000, y: target.y + 4000 });
    const farLayer = evaluateShotAtTime(far.shots[0]!, 500, far)
      .layers.find((entry) => entry.id === rig.layerId)!;
    expect(farLayer.endEffectorResiduals?.length).toBeGreaterThan(0);
    // The Layer still has no Clip, so the shared visual path stays valid.
    expect(farLayer.animationValues).toBeUndefined();
    expect(farLayer.characterBonePose?.length).toBeGreaterThan(0);
  });
});

/** Author a Bone pose key on the base Layer Clip (never inside the action). */
function baseClipBoneRotation(rig: BoneMixedRig, boneId: string, rotationDeg: number): Project {
  return new CharacterBoneService().applyBonePose(rig.project, {
    shotId: IDS.shot, layerId: rig.layerId, boneId, timeMs: 0, actionEdit: null,
  }, { 'transform.rotationDeg': rotationDeg });
}

function evaluatedBoneRotation(
  project: Project,
  layerId: string,
  boneId: string,
  timeMs: number,
): number {
  const evaluated = evaluateShotAtTime(project.shots[0]!, timeMs, project)
    .layers.find((layer) => layer.id === layerId)!;
  return evaluated.characterBonePose!.find((entry) => entry.boneId === boneId)!.values.rotationDeg;
}

describe('formal Bone mix base (#1539 R01/R02)', () => {
  it('blends an overlay against this frame Clip Bone pose instead of the neutral pose', () => {
    const rig = boneMixedRig();
    let project = baseClipBoneRotation(rig, UPPER, 40);
    project = withActions({ ...rig, project }, [{ id: ACTION_A, boneId: UPPER, endValue: 100 }]);
    project = upsertCharacterActionEvent(project, IDS.shot, rig.layerId, {
      actionId: ACTION_A, startMs: 0, endMs: 2000, weight: 0.5,
    }, () => EVENT_A);
    // The overlay samples 100° at 1000 ms, so 40° Clip * 0.5 + 100° * 0.5; an
    // empty base would yield 50°.
    expect(evaluatedBoneRotation(project, rig.layerId, UPPER, 1000)).toBeCloseTo(70, 3);
  });

  it('starts an additive overlay from the real lower result', () => {
    const rig = boneMixedRig();
    let project = baseClipBoneRotation(rig, UPPER, 40);
    project = withActions({ ...rig, project }, [{ id: ACTION_A, boneId: UPPER, endValue: 100 }]);
    project = upsertCharacterActionEvent(project, IDS.shot, rig.layerId, {
      actionId: ACTION_A, startMs: 0, endMs: 2000, weight: 0.5, blendMode: 'additive',
    }, () => EVENT_A);
    // Sampled 100° against the action's own 0 ms reference (0°) is +100°, so the
    // 40° Clip must carry it: 40 + (100 - 0) * 0.5. A neutral base would give 50.
    expect(evaluatedBoneRotation(project, rig.layerId, UPPER, 1000)).toBeCloseTo(90, 3);
  });

  it('solves an end-effector lock from the mixed pose of a Layer that also has a Clip', () => {
    const rig = boneMixedRig();
    let project = baseClipBoneRotation(rig, UPPER, 40);
    project = withActions({ ...rig, project }, [{ id: ACTION_A, boneId: UPPER, endValue: 100 }]);
    project = upsertCharacterActionEvent(project, IDS.shot, rig.layerId, {
      actionId: ACTION_A, startMs: 0, endMs: 2000, weight: 0.5,
    }, () => EVENT_A);
    const shot = project.shots[0]!;
    const center = captureCharacterPartAnimationBasis(
      project, character(project, rig.characterId), rig.layerId,
    ).fixedCharacterCenter;
    const withLock = (weight: number, target: { x: number; y: number }): Project => ProjectSchema.parse({
      ...project,
      shots: project.shots.map((entry) => entry.id !== shot.id ? entry : {
        ...entry,
        layers: entry.layers.map((item) => item.id !== rig.layerId ? item : {
          ...item,
          endEffectorLocks: [{
            id: '77000000-0000-4000-8000-0000000000f2',
            boneId: HAND,
            space: 'stage' as const,
            weight,
            target,
          }],
        }),
      }),
    });
    // The mixed frame pose is 70°; a half-weight lock aimed at the tip it
    // already reaches must change nothing. A Clip-only basis (40°) would first
    // rotate the chain 30° towards that tip and then keep half of it.
    const mixedLayer = evaluateShotAtTime(shot, 1000, project)
      .layers.find((entry) => entry.id === rig.layerId)!;
    const tip = mixedLayer.characterBonePose!.find((entry) => entry.boneId === HAND)!.world;
    const stage = characterEndEffectorLayerStageMatrix(mixedLayer, center);
    const target = {
      x: stage.a * tip.tx + stage.c * tip.ty + stage.tx,
      y: stage.b * tip.tx + stage.d * tip.ty + stage.ty,
    };
    const locked = withLock(0.5, target);
    expect(evaluatedBoneRotation(locked, rig.layerId, UPPER, 1000)).toBeCloseTo(70, 2);
    // The same lock on a Layer whose only lower stack is the 40° Clip must
    // move the chain: the two bases are genuinely different.
    const clipOnly = withLock(0.5, target);
    const clipOnlyProject = {
      ...clipOnly,
      shots: clipOnly.shots.map((entry) => ({
        ...entry,
        timelineEvents: entry.timelineEvents.filter((event) => event.id !== EVENT_A),
      })),
    };
    expect(Math.abs(evaluatedBoneRotation(clipOnlyProject, rig.layerId, UPPER, 1000) - 70))
      .toBeGreaterThan(1);
    // Non-Bone animation values survive the lock write-back.
    const lockedLayer = evaluateShotAtTime(locked.shots[0]!, 1000, locked)
      .layers.find((entry) => entry.id === rig.layerId)!;
    expect(lockedLayer.animationValues?.every((value) => value.target.kind === 'character-bone')).toBe(true);
  });
});
