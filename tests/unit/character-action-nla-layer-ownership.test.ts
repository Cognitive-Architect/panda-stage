import { describe, expect, it } from 'vitest';
import {
  CharacterMotionService,
  CharacterService,
  LayerService,
  ProjectSchema,
  composeAnimatedCharacterPartTransform,
  createCharacterPartAnimationClip,
  duplicateCharacterActionForInstance,
  evaluateShotAtTime,
  mixCharacterActionValues,
  planCharacterBodyPose,
  resolveCharacterActionPartBasis,
  resolveLayerVisualParts,
  resolveLayeredCharacterPartTransforms,
  saveCharacterBodyPose,
  setCharacterActionEventBlend,
  upsertCharacterActionEvent,
  type CharacterActionEvent,
  type LayeredCharacterAction,
  type Project,
} from '../../src/domain';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { IDS, buildProject } from './domain/testProject';

const ACTION_WALK = '76000000-0000-4000-8000-000000000001';
const ACTION_WAVE = '76000000-0000-4000-8000-000000000002';
const ACTION_LEG = '76000000-0000-4000-8000-000000000003';
const ACTION_HEAD = '76000000-0000-4000-8000-000000000004';
const EVENT_WALK = '76000000-0000-4000-8000-000000000011';
const EVENT_WAVE = '76000000-0000-4000-8000-000000000012';
const EVENT_LEG = '76000000-0000-4000-8000-000000000013';
const EVENT_HEAD = '76000000-0000-4000-8000-000000000014';
const POSE_ID = '76000000-0000-4000-8000-000000000099';
/** Private copy of ACTION_WALK used by the #1530 F04 pose write test. */
const COPY_WALK = '76000000-0000-4000-8000-000000000021';

interface OwnershipRig {
  project: Project;
  characterId: string;
  layerId: string;
  headPartId: string;
  facePartId: string;
  armPartId: string;
  legPartId: string;
}

function rotationTrack(partId: string, endValue: number) {
  return {
    partId,
    property: 'transform.rotationDeg' as const,
    keys: [0, 1000].map((timeMs) => ({
      timeMs,
      value: timeMs === 0 ? 0 : endValue,
      interpolationToNext: 'linear' as const,
    })),
  };
}

function offsetTrack(partId: string, endValue: number) {
  return {
    partId,
    property: 'transform.offsetX' as const,
    keys: [0, 1000].map((timeMs) => ({
      timeMs,
      value: timeMs === 0 ? 0 : endValue,
      interpolationToNext: 'linear' as const,
    })),
  };
}

/**
 * #1528: one Adaptive Parts Character whose head drives a bound face Part, with
 * a base "walk" action that owns the head anchor and an overlapping "wave"
 * action that carries no effective head contribution.
 */
function ownershipRig(): OwnershipRig {
  const parts = adaptivePartsFixture(IDS.assetChar).slice(0, 4).map((part, index) => ({
    ...part,
    restTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 70, ty: 0 },
    sourceRestTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 70, ty: 0 },
  }));
  const created = new CharacterService().createAdaptiveParts(buildProject(), {
    name: '分层所有权角色',
    parts,
  });
  const characterId = created.characters.at(-1)!.id;
  const [headPartId, facePartId, armPartId, legPartId] = parts.map((part) => part.partId) as
    [string, string, string, string];
  const placed = new LayerService().createFromAdaptiveCharacter(created, IDS.shot, characterId, { x: 650, y: 450 });
  const project = ProjectSchema.parse({
    ...placed.project,
    characters: placed.project.characters.map((character) => character.id !== characterId ? character : {
      ...character,
      faceBinding: {
        targetPartId: facePartId,
        replacePartIds: [],
        anchorRect: { x: 0, y: 0, width: 10, height: 10 },
        placement: { offsetX: 0, offsetY: 0, scale: 1, rotationDeg: 0, flipX: false },
      },
      headMotionBinding: { partIds: [headPartId] },
      actions: [{
        id: ACTION_WALK, name: '走路', kind: 'layered' as const,
        headAnchorPartId: headPartId,
        tracks: [rotationTrack(headPartId, 24), rotationTrack(armPartId, 12), offsetTrack(armPartId, 35)],
      }, {
        id: ACTION_WAVE, name: '挥手', kind: 'layered' as const,
        tracks: [rotationTrack(armPartId, 90)],
      }, {
        id: ACTION_LEG, name: '抬腿', kind: 'layered' as const,
        tracks: [rotationTrack(legPartId, 30)],
      }, {
        id: ACTION_HEAD, name: '点头', kind: 'layered' as const,
        headAnchorPartId: headPartId,
        tracks: [rotationTrack(headPartId, 8)],
      }],
    }),
  });
  return { project, characterId, layerId: placed.layer.id, headPartId, facePartId, armPartId, legPartId };
}

/** Rewrite one layered action definition and re-validate the whole project. */
function withAction(
  project: Project,
  characterId: string,
  actionId: string,
  update: (action: LayeredCharacterAction) => LayeredCharacterAction,
): Project {
  return ProjectSchema.parse({
    ...project,
    characters: project.characters.map((character) => character.id !== characterId ? character : {
      ...character,
      actions: (character.actions ?? []).map((action) =>
        'kind' in action && action.id === actionId ? update(action) : action),
    }),
  });
}

function withoutEvents(project: Project, eventIds: readonly string[]): Project {
  return ProjectSchema.parse({
    ...project,
    shots: project.shots.map((shot) => ({
      ...shot,
      timelineEvents: shot.timelineEvents.filter((event) => !eventIds.includes(event.id)),
    })),
  });
}

function eventOf(project: Project, eventId: string): CharacterActionEvent {
  const event = project.shots[0]!.timelineEvents.find(
    (candidate): candidate is CharacterActionEvent =>
      candidate.type === 'character-action' && candidate.id === eventId,
  );
  if (!event) throw new Error(`Missing character-action event ${eventId}.`);
  return event;
}

function layeredActionOf(project: Project, characterId: string, actionId: string): LayeredCharacterAction {
  const character = project.characters.find((candidate) => candidate.id === characterId);
  const action = character?.mode === 'adaptive-parts'
    ? character.actions?.find((candidate) => candidate.id === actionId)
    : undefined;
  if (!action || !('kind' in action)) throw new Error(`Missing layered action ${actionId}.`);
  return action;
}

/** Base walk (priority 0) + wave (priority 1) sharing the same arm channel. */
function mixedRig(rig: OwnershipRig = ownershipRig()): OwnershipRig {
  let project = upsertCharacterActionEvent(rig.project, IDS.shot, rig.layerId, {
    actionId: ACTION_WALK, startMs: 0, endMs: 1000,
  }, () => EVENT_WALK);
  project = upsertCharacterActionEvent(project, IDS.shot, rig.layerId, {
    actionId: ACTION_WAVE, startMs: 0, endMs: 1000, priority: 1,
  }, () => EVENT_WAVE);
  return { ...rig, project };
}

function partTransform(project: Project, layerId: string, partId: string, timeMs: number) {
  const shot = project.shots[0]!;
  const evaluated = evaluateShotAtTime(shot, timeMs, project).layers.find((layer) => layer.id === layerId)!;
  return resolveLayerVisualParts(project, shot, evaluated, timeMs)
    .parts.find((entry) => entry.partId === `${layerId}:${partId}`)!.imageTransform!;
}

function imageTx(project: Project, layerId: string, partId: string, timeMs: number): number {
  return partTransform(project, layerId, partId, timeMs).tx;
}

describe('layered action pivot ownership (#1528 R02)', () => {
  it('gives the pivot to the highest-priority contributing calibration, not the array-first one', () => {
    const rig = mixedRig();
    const calibrated = withAction(withAction(rig.project, rig.characterId, ACTION_WALK,
      (action) => ({ ...action, partPivotOffsets: [{ partId: rig.armPartId, offset: { x: 0, y: 0 } }] })),
    rig.characterId, ACTION_WAVE,
    (action) => ({ ...action, partPivotOffsets: [{ partId: rig.armPartId, offset: { x: 120, y: 40 } }] }));
    const shot = calibrated.shots[0]!;
    const evaluated = evaluateShotAtTime(shot, 500, calibrated).layers.find((layer) => layer.id === rig.layerId)!;
    const layered = evaluated.layeredCharacterAction!;
    expect(layered.contributions).toHaveLength(2);
    const character = calibrated.characters.find((candidate) => candidate.id === rig.characterId)!;
    const clip = createCharacterPartAnimationClip(calibrated, IDS.shot, rig.layerId);
    const transforms = resolveLayeredCharacterPartTransforms(
      clip, character as never, evaluated.animationValues ?? [], layered);
    const basis = clip.targetBases.find((entry) => entry.target.partId === rig.armPartId)!;
    const protectedIds = new Set([rig.facePartId]);
    const mixedValues = mixCharacterActionValues({
      layerId: rig.layerId,
      baseValues: evaluated.animationValues ?? [],
      segments: layered.contributions!,
      character: character as never,
      protectedPartIds: protectedIds,
    }).values;
    const expected = composeAnimatedCharacterPartTransform(
      resolveCharacterActionPartBasis(basis, {
        partPivotOffsets: [{ partId: rig.armPartId, offset: { x: 120, y: 40 } }],
      }, protectedIds),
      clip.fixedCharacterCenter,
      mixedValues,
    );
    expect(transforms.get(rig.armPartId)).toEqual(expected);
    // The timeline array order never decides the pivot.
    const reordered = ProjectSchema.parse({
      ...calibrated,
      shots: calibrated.shots.map((entry) => ({ ...entry, timelineEvents: [...entry.timelineEvents].reverse() })),
    });
    expect(partTransform(reordered, rig.layerId, rig.armPartId, 500)).toEqual(
      partTransform(calibrated, rig.layerId, rig.armPartId, 500));
  });

  it('breaks a same-priority tie by the deterministic NLA order', () => {
    let rig = mixedRig();
    // Same priority on disjoint rotation/scale channels, different start: the
    // later-starting segment is applied last and owns the shared Part pivot.
    rig = {
      ...rig,
      project: withAction(rig.project, rig.characterId, ACTION_WAVE, (action) => ({
        ...action,
        tracks: [{
          partId: rig.armPartId,
          property: 'transform.scaleX' as const,
          keys: [0, 1000].map((timeMs) => ({ timeMs, value: timeMs === 0 ? 1 : 1.5, interpolationToNext: 'linear' as const })),
        }],
      })),
    };
    rig = {
      ...rig,
      project: upsertCharacterActionEvent(rig.project, IDS.shot, rig.layerId, {
        actionId: ACTION_WAVE, startMs: 100, endMs: 1000, eventId: EVENT_WAVE, priority: 0,
      }, () => EVENT_WAVE),
    };
    const calibrated = withAction(withAction(rig.project, rig.characterId, ACTION_WALK,
      (action) => ({ ...action, partPivotOffsets: [{ partId: rig.armPartId, offset: { x: 0, y: 0 } }] })),
    rig.characterId, ACTION_WAVE,
    (action) => ({ ...action, partPivotOffsets: [{ partId: rig.armPartId, offset: { x: 120, y: 40 } }] }));
    const shot = calibrated.shots[0]!;
    const evaluated = evaluateShotAtTime(shot, 500, calibrated).layers.find((layer) => layer.id === rig.layerId)!;
    const layered = evaluated.layeredCharacterAction!;
    const character = calibrated.characters.find((candidate) => candidate.id === rig.characterId)!;
    const clip = createCharacterPartAnimationClip(calibrated, IDS.shot, rig.layerId);
    const transforms = resolveLayeredCharacterPartTransforms(
      clip, character as never, evaluated.animationValues ?? [], layered);
    const basis = clip.targetBases.find((entry) => entry.target.partId === rig.armPartId)!;
    const protectedIds = new Set([rig.facePartId]);
    const mixedValues = mixCharacterActionValues({
      layerId: rig.layerId,
      baseValues: evaluated.animationValues ?? [],
      segments: layered.contributions!,
      character: character as never,
      protectedPartIds: protectedIds,
    }).values;
    const expected = composeAnimatedCharacterPartTransform(
      resolveCharacterActionPartBasis(basis, {
        partPivotOffsets: [{ partId: rig.armPartId, offset: { x: 120, y: 40 } }],
      }, protectedIds),
      clip.fixedCharacterCenter,
      mixedValues,
    );
    expect(transforms.get(rig.armPartId)).toEqual(expected);
  });

  it('keeps zero-weight, masked-out or fade-zero calibrations from taking the pivot', () => {
    const rig = mixedRig();
    const calibrated = withAction(withAction(rig.project, rig.characterId, ACTION_WALK,
      (action) => ({ ...action, partPivotOffsets: [{ partId: rig.armPartId, offset: { x: 0, y: 0 } }] })),
    rig.characterId, ACTION_WAVE,
    (action) => ({ ...action, partPivotOffsets: [{ partId: rig.armPartId, offset: { x: 120, y: 40 } }] }));
    const walkOnly = withoutEvents(calibrated, [EVENT_WAVE]);
    // Zero weight: the wave writes nothing, so its calibration must not apply either.
    const zeroed = setCharacterActionEventBlend(calibrated, IDS.shot, rig.layerId, EVENT_WAVE, { weight: 0 });
    expect(partTransform(zeroed, rig.layerId, rig.armPartId, 500)).toEqual(
      partTransform(walkOnly, rig.layerId, rig.armPartId, 500));
    // Masked out: the wave keeps its authored rotation track but may not write it.
    const masked = setCharacterActionEventBlend(calibrated, IDS.shot, rig.layerId, EVENT_WAVE, {
      mask: { partIds: [rig.headPartId] },
    });
    expect(partTransform(masked, rig.layerId, rig.armPartId, 500)).toEqual(
      partTransform(walkOnly, rig.layerId, rig.armPartId, 500));
    // Fade to zero at the very start of a fade-in segment.
    const faded = setCharacterActionEventBlend(calibrated, IDS.shot, rig.layerId, EVENT_WAVE, {
      fadeInMs: 500,
    });
    expect(partTransform(faded, rig.layerId, rig.armPartId, 0)).toEqual(
      partTransform(walkOnly, rig.layerId, rig.armPartId, 0));
    expect(eventOf(faded, EVENT_WAVE).fadeInMs).toBe(500);
  });

  it('ignores a calibration whose segment does not really drive rotation or scale', () => {
    let rig = ownershipRig();
    // The low-priority offset-holding segment is masked down to translation only,
    // so its pivot calibration must not override the rotating high-priority one.
    rig = {
      ...rig,
      project: withAction(withAction(rig.project, rig.characterId, ACTION_WAVE,
        (action) => ({
          ...action,
          tracks: [offsetTrack(rig.armPartId, 40), rotationTrack(rig.armPartId, 90)],
          partPivotOffsets: [{ partId: rig.armPartId, offset: { x: 120, y: 40 } }],
        })),
      rig.characterId, ACTION_WALK,
      (action) => ({ ...action, partPivotOffsets: [{ partId: rig.armPartId, offset: { x: 0, y: 0 } }] })),
    };
    let project = upsertCharacterActionEvent(rig.project, IDS.shot, rig.layerId, {
      actionId: ACTION_WAVE, startMs: 0, endMs: 1000,
    }, () => EVENT_WAVE);
    project = upsertCharacterActionEvent(project, IDS.shot, rig.layerId, {
      actionId: ACTION_WALK, startMs: 0, endMs: 1000, priority: 1,
    }, () => EVENT_WALK);
    project = setCharacterActionEventBlend(project, IDS.shot, rig.layerId, EVENT_WAVE, {
      mask: { properties: ['transform.offsetX'] },
    });
    const shot = project.shots[0]!;
    const evaluated = evaluateShotAtTime(shot, 500, project).layers.find((layer) => layer.id === rig.layerId)!;
    const layered = evaluated.layeredCharacterAction!;
    expect(layered.contributions).toHaveLength(2);
    const character = project.characters.find((candidate) => candidate.id === rig.characterId)!;
    const clip = createCharacterPartAnimationClip(project, IDS.shot, rig.layerId);
    const transforms = resolveLayeredCharacterPartTransforms(
      clip, character as never, evaluated.animationValues ?? [], layered);
    const basis = clip.targetBases.find((entry) => entry.target.partId === rig.armPartId)!;
    const protectedIds = new Set([rig.facePartId]);
    const mixedValues = mixCharacterActionValues({
      layerId: rig.layerId,
      baseValues: evaluated.animationValues ?? [],
      segments: layered.contributions!,
      character: character as never,
      protectedPartIds: protectedIds,
    }).values;
    const expected = composeAnimatedCharacterPartTransform(
      resolveCharacterActionPartBasis(basis, {
        partPivotOffsets: [{ partId: rig.armPartId, offset: { x: 0, y: 0 } }],
      }, protectedIds),
      clip.fixedCharacterCenter,
      mixedValues,
    );
    expect(transforms.get(rig.armPartId)).toEqual(expected);
  });
});

describe('layered action head follow (#1528 R03)', () => {
  it('keeps the base head follow when the overlapping segment has no head anchor', () => {
    const rig = ownershipRig();
    const walkOnly = upsertCharacterActionEvent(rig.project, IDS.shot, rig.layerId, {
      actionId: ACTION_WALK, startMs: 0, endMs: 1000,
    }, () => EVENT_WALK);
    const idle = imageTx(rig.project, rig.layerId, rig.facePartId, 500);
    const solo = imageTx(walkOnly, rig.layerId, rig.facePartId, 500);
    expect(solo).not.toBeCloseTo(idle, 6);
    const overlapped = upsertCharacterActionEvent(walkOnly, IDS.shot, rig.layerId, {
      actionId: ACTION_WAVE, startMs: 0, endMs: 1000, priority: 1,
    }, () => EVENT_WAVE);
    expect(imageTx(overlapped, rig.layerId, rig.facePartId, 500)).toBeCloseTo(solo, 6);
  });

  it('keeps the base head follow when the overlapping anchor is weight zero or masked out', () => {
    const rig = ownershipRig();
    let project = upsertCharacterActionEvent(rig.project, IDS.shot, rig.layerId, {
      actionId: ACTION_WALK, startMs: 0, endMs: 1000,
    }, () => EVENT_WALK);
    const solo = imageTx(project, rig.layerId, rig.facePartId, 500);
    project = upsertCharacterActionEvent(project, IDS.shot, rig.layerId, {
      actionId: ACTION_WAVE, startMs: 0, endMs: 1000, priority: 1,
    }, () => EVENT_WAVE);
    // The wave claims its own (arm) head anchor while contributing no arm rotation now.
    const anchored = withAction(project, rig.characterId, ACTION_WAVE, (action) => ({
      ...action,
      headAnchorPartId: rig.armPartId,
    }));
    const zeroed = setCharacterActionEventBlend(anchored, IDS.shot, rig.layerId, EVENT_WAVE, { weight: 0 });
    expect(imageTx(zeroed, rig.layerId, rig.facePartId, 500)).toBeCloseTo(solo, 6);
    const masked = setCharacterActionEventBlend(anchored, IDS.shot, rig.layerId, EVENT_WAVE, {
      mask: { partIds: [rig.legPartId] },
    });
    expect(imageTx(masked, rig.layerId, rig.facePartId, 500)).toBeCloseTo(solo, 6);
    expect(layeredActionOf(masked, rig.characterId, ACTION_WAVE).headAnchorPartId).toBe(rig.armPartId);
  });

  it('lets an actually contributing overlapping head anchor own the follow', () => {
    const rig = ownershipRig();
    let project = upsertCharacterActionEvent(rig.project, IDS.shot, rig.layerId, {
      actionId: ACTION_WALK, startMs: 0, endMs: 1000,
    }, () => EVENT_WALK);
    const solo = imageTx(project, rig.layerId, rig.facePartId, 500);
    project = upsertCharacterActionEvent(project, IDS.shot, rig.layerId, {
      actionId: ACTION_HEAD, startMs: 0, endMs: 1000, priority: 1,
    }, () => EVENT_HEAD);
    // The wave really rotates the head at weight 1, so its head anchor owns the follow.
    expect(imageTx(project, rig.layerId, rig.facePartId, 500)).not.toBeCloseTo(solo, 6);
  });
});

describe('pose apply consumes the real mixed ownership (#1528 R08)', () => {
  function rigWithPose(): { project: Project; rig: OwnershipRig; poseId: string } {
    const rig = ownershipRig();
    const captureAddress = { shotId: IDS.shot, layerId: rig.layerId, timeMs: 500 };
    const motion = new CharacterMotionService();
    let posed = motion.apply(rig.project, { ...captureAddress, partId: rig.armPartId, autoKey: true },
      { 'transform.offsetX': 35 });
    posed = motion.apply(posed, { ...captureAddress, partId: rig.legPartId, autoKey: true },
      { 'transform.offsetX': 25 });
    // A second key keeps the captured pose distinct from the later apply time.
    posed = motion.apply(posed, { ...captureAddress, timeMs: 1000, partId: rig.armPartId, autoKey: true },
      { 'transform.offsetX': 0 });
    posed = motion.apply(posed, { ...captureAddress, timeMs: 1000, partId: rig.legPartId, autoKey: true },
      { 'transform.offsetX': 0 });
    const withPose = saveCharacterBodyPose(posed, captureAddress, '基础姿态',
      [rig.armPartId, rig.legPartId], () => POSE_ID);
    const character = withPose.characters.find((candidate) => candidate.id === rig.characterId);
    const poseId = character?.mode === 'adaptive-parts' ? character.bodyPoses?.at(-1)?.id : undefined;
    if (!poseId) throw new Error('Missing saved body pose.');
    return { project: withPose, rig, poseId };
  }

  function armRotationAt(project: Project, rig: OwnershipRig, timeMs: number): number {
    const transform = partTransform(project, rig.layerId, rig.armPartId, timeMs);
    return Math.atan2(transform.b, transform.a) * 180 / Math.PI;
  }

  it('writes a Part channel the highest-priority action masks out', () => {
    const { project, rig, poseId } = rigWithPose();
    // The leg action (priority 1) carries raw arm+leg offset tracks but masks
    // down to the arm; the walk keeps the arm. The pose may write the leg only.
    let layered = upsertCharacterActionEvent(project, IDS.shot, rig.layerId, {
      actionId: ACTION_WALK, startMs: 0, endMs: 1000,
    }, () => EVENT_WALK);
    layered = withAction(layered, rig.characterId, ACTION_LEG, (action) => ({
      ...action,
      tracks: [offsetTrack(rig.legPartId, 60), offsetTrack(rig.armPartId, 30)],
    }));
    layered = upsertCharacterActionEvent(layered, IDS.shot, rig.layerId, {
      actionId: ACTION_LEG, startMs: 0, endMs: 1000, priority: 1, mask: { partIds: [rig.armPartId] },
    }, () => EVENT_LEG);
    const address = { shotId: IDS.shot, layerId: rig.layerId, timeMs: 875 };
    const plan = planCharacterBodyPose(layered, address, poseId);
    const evaluated = evaluateShotAtTime(layered.shots[0]!, 875, layered)
      .layers.find((layer) => layer.id === rig.layerId)!;
    expect(evaluated.layeredCharacterAction?.contributions?.length).toBe(2);
    // The arm is still owned by the walk action; the leg never is.
    expect(plan.actionPartIds).toEqual([rig.armPartId]);
    expect(plan.project).not.toBe(layered);
  });

  it('skips a channel a lower-priority segment really occupies and writes the free one', () => {
    const { project, rig, poseId } = rigWithPose();
    const layered = upsertCharacterActionEvent(project, IDS.shot, rig.layerId, {
      actionId: ACTION_WALK, startMs: 0, endMs: 1000,
    }, () => EVENT_WALK);
    // Head-only primary segment: its raw tracks never mention the arm.
    const withHead = upsertCharacterActionEvent(layered, IDS.shot, rig.layerId, {
      actionId: ACTION_HEAD, startMs: 0, endMs: 1000, priority: 1,
    }, () => EVENT_HEAD);
    const address = { shotId: IDS.shot, layerId: rig.layerId, timeMs: 875 };
    const plan = planCharacterBodyPose(withHead, address, poseId);
    // The lower-priority walk occupies the arm, so the pose must not silently key it.
    expect(plan.actionPartIds).toEqual([rig.armPartId]);
    expect(plan.project).not.toBe(withHead);
    // Applying the plan leaves the walked arm channel untouched.
    const before = armRotationAt(withHead, rig, 875);
    const after = armRotationAt(plan.project, rig, 875);
    expect(after).toBeCloseTo(before, 6);
  });

  it('keeps the historical single-action ownership contract', () => {
    const { project, rig, poseId } = rigWithPose();
    const single = upsertCharacterActionEvent(project, IDS.shot, rig.layerId, {
      actionId: ACTION_WALK, startMs: 0, endMs: 1000,
    }, () => EVENT_WALK);
    const address = { shotId: IDS.shot, layerId: rig.layerId, timeMs: 875 };
    const plan = planCharacterBodyPose(single, address, poseId);
    expect(plan.actionPartIds).toEqual([rig.armPartId]);
  });
});

describe('pose apply writes free channels to the base Layer Clip (#1530 F04)', () => {
  function poseWithPrivateArmCopy() {
    const rig = ownershipRig();
    const captureAddress = { shotId: IDS.shot, layerId: rig.layerId, timeMs: 500 };
    const motion = new CharacterMotionService();
    let posed = motion.apply(rig.project, { ...captureAddress, partId: rig.legPartId, autoKey: true },
      { 'transform.offsetX': 25 });
    posed = motion.apply(posed, { ...captureAddress, timeMs: 1000, partId: rig.legPartId, autoKey: true },
      { 'transform.offsetX': 0 });
    const withPose = saveCharacterBodyPose(posed, captureAddress, '腿部姿态',
      [rig.legPartId], () => POSE_ID);
    // One private copy drives only the arm (walk's arm/head tracks) and is active
    // at the pose apply time; it is the "first active segment" the motion service
    // would otherwise auto-route the free leg write into.
    let layered = upsertCharacterActionEvent(withPose, IDS.shot, rig.layerId, {
      actionId: ACTION_WALK, startMs: 0, endMs: 1000,
    }, () => EVENT_WALK);
    layered = duplicateCharacterActionForInstance(layered, {
      shotId: IDS.shot,
      layerId: rig.layerId,
      eventId: EVENT_WALK,
    }, () => COPY_WALK).project;
    const posedCharacter = layered.characters.find((candidate) => candidate.id === rig.characterId);
    const poseId = posedCharacter?.mode === 'adaptive-parts'
      ? posedCharacter.bodyPoses?.at(-1)?.id
      : undefined;
    if (!poseId) throw new Error('Missing saved body pose.');
    return { project: layered, rig, poseId };
  }

  function copyAction(project: Project, rig: OwnershipRig): LayeredCharacterAction {
    const character = project.characters.find((candidate) => candidate.id === rig.characterId);
    const action = character && character.mode === 'adaptive-parts'
      ? (character.actions ?? []).find((candidate) => candidate.id === COPY_WALK)
      : undefined;
    if (!action || !('kind' in action)) throw new Error('Missing private copy.');
    return action;
  }

  function baseClip(project: Project, layerId: string) {
    const clip = project.shots[0]!.layers.find((layer) => layer.id === layerId)?.animationClip;
    return clip?.version === 1 ? clip : undefined;
  }

  function offsetAt(project: Project, rig: OwnershipRig, partId: string, timeMs: number): number {
    return partTransform(project, rig.layerId, partId, timeMs).tx;
  }

  it('keeps the private copy untouched and edits the base Layer Clip', () => {
    const { project, rig, poseId } = poseWithPrivateArmCopy();
    const copyBefore = copyAction(project, rig);
    const sharedBefore = layeredActionOf(project, rig.characterId, ACTION_WALK);
    const address = { shotId: IDS.shot, layerId: rig.layerId, timeMs: 875 };
    const plan = planCharacterBodyPose(project, address, poseId);
    // Only the free leg channel is written; the arm channel is not in this pose.
    expect(plan.actionPartIds).toEqual([]);
    expect(plan.project).not.toBe(project);
    // The write landed on the authoritative base Layer Clip...
    const clip = baseClip(plan.project, rig.layerId)!;
    expect(clip.tracks.some((track) => track.target.kind === 'character-part' &&
      track.target.partId === rig.legPartId && track.property === 'transform.offsetX')).toBe(true);
    expect(clip.tracks.flatMap((track) => track.keys.map((key) => key.timeMs))).toContain(875);
    // ...never inside the unrelated private copy or its shared origin.
    expect(copyAction(plan.project, rig)).toEqual(copyBefore);
    expect(layeredActionOf(plan.project, rig.characterId, ACTION_WALK)).toEqual(sharedBefore);
    // The formal evaluation now shows the pose on the free leg channel, and the
    // arm still comes from the private action.
    const legBefore = offsetAt(project, rig, rig.legPartId, 875);
    const armBefore = offsetAt(project, rig, rig.armPartId, 875);
    expect(offsetAt(plan.project, rig, rig.legPartId, 875)).not.toBeCloseTo(legBefore, 6);
    expect(offsetAt(plan.project, rig, rig.legPartId, 875) - legBefore).toBeCloseTo(25 - 6.25, 6);
    expect(offsetAt(plan.project, rig, rig.armPartId, 875)).toBeCloseTo(armBefore, 6);
    // Save/reopen keeps the base-clip write and the private copy byte-identical.
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(plan.project)));
    expect(baseClip(reopened, rig.layerId)).toEqual(baseClip(plan.project, rig.layerId));
    expect(copyAction(reopened, rig)).toEqual(copyBefore);
  });
});
