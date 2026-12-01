import { describe, expect, it } from 'vitest';
import {
  CharacterService,
  LayerService,
  ProjectSchema,
  calibrateCharacterActionInstancePivot,
  characterArmTipOnStage,
  duplicateCharacterActionForInstance,
  evaluateShotAtTime,
  layerPivotStageVector,
  planCharacterArmIk,
  resolveLayerVisualParts,
  saveCharacterArmChain,
  setCharacterActionEventBlend,
  upsertCharacterActionEvent,
  type CharacterAction,
  type CharacterArmChain,
  type EvaluatedLayer,
  type LayeredCharacterAction,
  type Project,
} from '../../src/domain';
import { invertAffineMatrix, type AffineMatrix2D } from '../../src/shared/affine-matrix';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { withBones } from '../helpers/boneTreeFixtures';
import { IDS, buildProject } from './domain/testProject';

/**
 * #1530 F02: the arm IK must read the pose the formal evaluator really produced
 * for this Character Layer instance, and write back to the action that really
 * owns the chain - never to the playhead-first segment by accident.
 *
 * Repro rig: one arm chain (upper arm + forearm). Two overlapping private action
 * copies calibrate the forearm pivot differently:
 *
 * - `COPY_ARM` (priority 0) really writes the forearm rotation (90 deg) and has
 *   no pivot calibration, so the formal display rotates about the Clip pivot.
 * - `COPY_UNRELATED` (priority 1) also carries a forearm rotation track plus a
 *   forearm pivot calibration of (120, 40), but its mask (or a zero weight)
 *   makes that channel write nothing. Its real contribution is the unrelated
 *   leg Part.
 *
 * The legacy IK read whichever copy happened to be first in `timelineEvents`
 * and resolved the pivot from that copy's definition: it reported a different
 * wrist than the rendered one and planned the write into the masked-out copy.
 */

const ACTION_ARM = '73000000-0000-4000-8000-000000000001';
const ACTION_UNRELATED = '73000000-0000-4000-8000-000000000002';
const ACTION_LEG = '73000000-0000-4000-8000-000000000003';
const ACTION_UPPER = '73000000-0000-4000-8000-000000000004';
const COPY_ARM = '73000000-0000-4000-8000-000000000011';
const COPY_UNRELATED = '73000000-0000-4000-8000-000000000012';
const COPY_LEG = '73000000-0000-4000-8000-000000000013';
const COPY_UPPER = '73000000-0000-4000-8000-000000000014';
const EVENT_ARM = '73000000-0000-4000-8000-000000000021';
const EVENT_UNRELATED = '73000000-0000-4000-8000-000000000022';
const EVENT_LEG = '73000000-0000-4000-8000-000000000023';
const EVENT_UPPER = '73000000-0000-4000-8000-000000000024';
const EVENT_ARM_B = '73000000-0000-4000-8000-000000000025';

const PIVOT = { x: 320, y: 320 };
const DIFFERENT_PIVOT = { x: 120, y: 40 };

interface MixedIkRig {
  readonly project: Project;
  readonly characterId: string;
  readonly layerA: string;
  readonly layerB: string;
  readonly upperPartId: string;
  readonly forePartId: string;
  readonly legPartId: string;
  readonly chain: CharacterArmChain;
  readonly address: { shotId: string; layerId: string; timeMs: number };
}

interface RigOptions {
  /**
   * `masked`: the higher-priority copy carries the different forearm pivot and
   * rotation but masks the forearm out. `zero-weight`: the same calibration
   * with the whole segment at weight 0. `none`: no overlapping copy at all.
   */
  readonly overlap?: 'masked' | 'zero-weight' | 'none';
  /** The chain event points at the shared origin action instead of a copy. */
  readonly sharedArm?: boolean;
  /** Only an unrelated (leg) private copy is active, so the chain stays free. */
  readonly legOnly?: boolean;
  /** A second private copy really writes the upper-arm chain Part. */
  readonly upperWriter?: boolean;
}

function rotationTrack(partId: string, value: number) {
  return {
    partId,
    property: 'transform.rotationDeg' as const,
    keys: [0, 1000].map((timeMs) => ({ timeMs, value, interpolationToNext: 'linear' as const })),
  };
}

function layeredAction(id: string, name: string, tracks: LayeredCharacterAction['tracks']): CharacterAction {
  return { id, name, kind: 'layered', tracks };
}

function rig(options: RigOptions = {}): MixedIkRig {
  const parts = adaptivePartsFixture(IDS.assetChar).slice(0, 3).map((part, index) => ({
    ...part,
    restTransform: index === 0
      ? { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 }
      : index === 1
        ? { a: 1, b: 0, c: 0, d: 1, tx: 100, ty: 0 }
        : { a: 1, b: 0, c: 0, d: 1, tx: 640, ty: -640 },
  }));
  const created = new CharacterService().createAdaptiveParts(buildProject(), {
    name: '混合动作骨链角色',
    parts,
  });
  const characterId = created.characters.at(-1)!.id;
  const [upperPartId, forePartId, legPartId] = parts.map((part) => part.partId) as
    [string, string, string];
  const first = new LayerService().createFromAdaptiveCharacter(
    created, IDS.shot, characterId, { x: 650, y: 450 },
  );
  const second = new LayerService().createFromAdaptiveCharacter(
    first.project, IDS.shot, characterId, { x: 1_400, y: 450 },
  );
  let project = ProjectSchema.parse({
    ...second.project,
    characters: second.project.characters.map((character) => character.id !== characterId
      ? character
      : {
        ...character,
        actions: [
          layeredAction(ACTION_ARM, '手臂基础', [rotationTrack(forePartId, 90)]),
          layeredAction(ACTION_UNRELATED, '无关动作', [
            rotationTrack(forePartId, 30),
            rotationTrack(legPartId, 40),
          ]),
          layeredAction(ACTION_LEG, '抬腿', [rotationTrack(legPartId, 40)]),
          layeredAction(ACTION_UPPER, '抬上臂', [rotationTrack(upperPartId, 20)]),
        ],
      }),
  });
  // The second Layer instance keeps referencing the shared definitions, so a
  // private write on the first instance must never change it.
  project = upsertCharacterActionEvent(project, IDS.shot, second.layer.id, {
    actionId: ACTION_ARM, startMs: 0, endMs: 1_000,
  }, () => EVENT_ARM_B);

  const overlap = options.overlap ?? 'masked';
  // Created first on purpose: the playhead-first resolution returns THIS event.
  if (overlap !== 'none') {
    project = upsertCharacterActionEvent(project, IDS.shot, first.layer.id, {
      actionId: ACTION_UNRELATED,
      startMs: 0,
      endMs: 1_000,
      priority: 1,
      ...(overlap === 'masked' ? { mask: { partIds: [legPartId] } } : { weight: 0 }),
    }, () => EVENT_UNRELATED);
  } else if (options.legOnly) {
    project = upsertCharacterActionEvent(project, IDS.shot, first.layer.id, {
      actionId: ACTION_LEG, startMs: 0, endMs: 1_000,
    }, () => EVENT_LEG);
  }
  if (!options.legOnly) {
    project = upsertCharacterActionEvent(project, IDS.shot, first.layer.id, {
      actionId: ACTION_ARM, startMs: 0, endMs: 1_000, priority: 0,
    }, () => EVENT_ARM);
  }
  if (options.upperWriter) {
    project = upsertCharacterActionEvent(project, IDS.shot, first.layer.id, {
      actionId: ACTION_UPPER, startMs: 0, endMs: 1_000, priority: 2,
    }, () => EVENT_UPPER);
  }

  // Private copies: each event keeps editing its own source keys.
  if (overlap !== 'none') {
    project = duplicateCharacterActionForInstance(project, {
      shotId: IDS.shot, layerId: first.layer.id, eventId: EVENT_UNRELATED,
    }, () => COPY_UNRELATED).project;
    project = calibrateCharacterActionInstancePivot(project, {
      shotId: IDS.shot, layerId: first.layer.id, eventId: EVENT_UNRELATED,
    }, forePartId, DIFFERENT_PIVOT);
  }
  if (options.legOnly) {
    project = duplicateCharacterActionForInstance(project, {
      shotId: IDS.shot, layerId: first.layer.id, eventId: EVENT_LEG,
    }, () => COPY_LEG).project;
  }
  if (!options.sharedArm && !options.legOnly) {
    project = duplicateCharacterActionForInstance(project, {
      shotId: IDS.shot, layerId: first.layer.id, eventId: EVENT_ARM,
    }, () => COPY_ARM).project;
  }
  if (options.upperWriter) {
    project = duplicateCharacterActionForInstance(project, {
      shotId: IDS.shot, layerId: first.layer.id, eventId: EVENT_UPPER,
    }, () => COPY_UPPER).project;
  }

  const address = { shotId: IDS.shot, layerId: first.layer.id, timeMs: 500 };
  const chain: CharacterArmChain = {
    segments: [
      { partId: upperPartId, joint: { ...PIVOT }, minDeg: -180, maxDeg: 180 },
      { partId: forePartId, joint: { ...PIVOT }, minDeg: -180, maxDeg: 180 },
    ],
    tip: { x: PIVOT.x + 100, y: PIVOT.y },
  };
  project = saveCharacterArmChain(project, address, chain);
  return {
    project,
    characterId,
    layerA: first.layer.id,
    layerB: second.layer.id,
    upperPartId,
    forePartId,
    legPartId,
    chain,
    address,
  };
}

function shotOf(project: Project) {
  return project.shots.find(({ id }) => id === IDS.shot)!;
}

function evaluatedLayerOf(project: Project, layerId: string, timeMs: number): EvaluatedLayer {
  return evaluateShotAtTime(shotOf(project), timeMs, project).layers.find(({ id }) => id === layerId)!;
}

function layerStageMatrix(layer: EvaluatedLayer): AffineMatrix2D {
  const horizontal = layerPivotStageVector({ x: 1, y: 0 }, layer.rotationDeg, layer.scaleX, layer.scaleY, layer.flipX);
  const vertical = layerPivotStageVector({ x: 0, y: 1 }, layer.rotationDeg, layer.scaleX, layer.scaleY, layer.flipX);
  return { a: horizontal.x, b: horizontal.y, c: vertical.x, d: vertical.y, tx: layer.x, ty: layer.y };
}

function applyPoint(matrix: AffineMatrix2D, point: { x: number; y: number }) {
  return {
    x: matrix.a * point.x + matrix.c * point.y + matrix.tx,
    y: matrix.b * point.x + matrix.d * point.y + matrix.ty,
  };
}

/** Formal display tip in the same Clip/local space the IK solve works in. */
function displayTip(project: Project, fixtures: MixedIkRig): { x: number; y: number } {
  const layer = evaluatedLayerOf(project, fixtures.layerA, fixtures.address.timeMs);
  const part = resolveLayerVisualParts(project, shotOf(project), layer, fixtures.address.timeMs)
    .parts.find(({ partId }) => partId === `${fixtures.layerA}:${fixtures.forePartId}`);
  if (!part?.imageTransform) throw new Error('Expected a rendered forearm matrix.');
  return applyPoint(part.imageTransform, fixtures.chain.tip);
}

function layerBParts(project: Project, fixtures: MixedIkRig): unknown {
  return resolveLayerVisualParts(
    project,
    shotOf(project),
    evaluatedLayerOf(project, fixtures.layerB, fixtures.address.timeMs),
    fixtures.address.timeMs,
  ).parts;
}

function toClip(fixtures: MixedIkRig, project: Project, stage: { x: number; y: number }) {
  const inverse = invertAffineMatrix(
    layerStageMatrix(evaluatedLayerOf(project, fixtures.layerA, fixtures.address.timeMs)),
  );
  if (!inverse) throw new Error('Expected an invertible Layer transform.');
  return applyPoint(inverse, stage);
}

function actionOf(project: Project, fixtures: MixedIkRig, actionId: string): LayeredCharacterAction {
  const character = project.characters.find(({ id }) => id === fixtures.characterId);
  const action = character?.mode === 'adaptive-parts'
    ? character.actions?.find((candidate) => candidate.id === actionId)
    : undefined;
  if (!action || !('kind' in action)) throw new Error(`Missing layered action ${actionId}.`);
  return action;
}

function layerClip(project: Project, layerId: string) {
  return shotOf(project).layers.find(({ id }) => id === layerId)?.animationClip;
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

function goalFor(
  fixtures: MixedIkRig,
  project = fixtures.project,
  delta = { x: 30, y: -20 },
) {
  const display = displayTip(project, fixtures);
  const goalClip = { x: display.x + delta.x, y: display.y + delta.y };
  return {
    display,
    goalClip,
    goalStage: applyPoint(
      layerStageMatrix(evaluatedLayerOf(project, fixtures.layerA, fixtures.address.timeMs)),
      goalClip,
    ),
  };
}

describe('arm IK consumes the formal mixed pose (#1530 F02)', () => {
  it('reports the displayed wrist when a masked higher-priority copy calibrates another pivot', () => {
    const fixtures = rig({ overlap: 'masked' });
    const display = displayTip(fixtures.project, fixtures);
    // Removing the fully masked segment must not move the rendered chain.
    const solo = withoutEvents(fixtures.project, [EVENT_UNRELATED]);
    expect(displayTip(solo, fixtures).x).toBeCloseTo(display.x, 9);
    expect(displayTip(solo, fixtures).y).toBeCloseTo(display.y, 9);
    // The copies really disagree on the pivot, so the pivot choice is observable.
    const wrongPivot = calibrateCharacterActionInstancePivot(fixtures.project, {
      shotId: IDS.shot, layerId: fixtures.layerA, eventId: EVENT_ARM,
    }, fixtures.forePartId, DIFFERENT_PIVOT);
    expect(Math.hypot(
      displayTip(wrongPivot, fixtures).x - display.x,
      displayTip(wrongPivot, fixtures).y - display.y,
    )).toBeGreaterThan(1);

    const ik = toClip(fixtures, fixtures.project,
      characterArmTipOnStage(fixtures.project, fixtures.address));
    expect(ik.x, 'IK solve start X').toBeCloseTo(display.x, 9);
    expect(ik.y, 'IK solve start Y').toBeCloseTo(display.y, 9);
  });

  it('reports the displayed wrist when a zero-weight copy calibrates another pivot', () => {
    const fixtures = rig({ overlap: 'zero-weight' });
    const display = displayTip(fixtures.project, fixtures);
    const ik = toClip(fixtures, fixtures.project,
      characterArmTipOnStage(fixtures.project, fixtures.address));
    expect(ik.x, 'IK solve start X').toBeCloseTo(display.x, 9);
    expect(ik.y, 'IK solve start Y').toBeCloseTo(display.y, 9);
  });

  it('writes the effective chain owner and lands the displayed wrist on the drag target', () => {
    const fixtures = rig({ overlap: 'masked' });
    const before = {
      arm: actionOf(fixtures.project, fixtures, COPY_ARM),
      unrelated: actionOf(fixtures.project, fixtures, COPY_UNRELATED),
      sharedArm: actionOf(fixtures.project, fixtures, ACTION_ARM),
      sharedUnrelated: actionOf(fixtures.project, fixtures, ACTION_UNRELATED),
      layerB: layerBParts(fixtures.project, fixtures),
    };
    const { goalClip, goalStage } = goalFor(fixtures);
    const plan = planCharacterArmIk(fixtures.project, fixtures.address, goalStage);
    expect(plan.project).not.toBe(fixtures.project);
    // Only the really-effective private copy received source keys.
    expect(actionOf(plan.project, fixtures, COPY_ARM)).not.toEqual(before.arm);
    expect(actionOf(plan.project, fixtures, COPY_UNRELATED)).toEqual(before.unrelated);
    expect(actionOf(plan.project, fixtures, ACTION_ARM)).toEqual(before.sharedArm);
    expect(actionOf(plan.project, fixtures, ACTION_UNRELATED)).toEqual(before.sharedUnrelated);
    // #1530 F02: ownership is per Part. The forearm is really written by the
    // private copy, while the upper arm is a genuinely free channel and belongs
    // to the ordinary Layer Clip; the free Part is never routed into the copy.
    expect(actionOf(plan.project, fixtures, COPY_ARM).tracks
      .some((track) => track.partId === fixtures.forePartId)).toBe(true);
    expect(actionOf(plan.project, fixtures, COPY_ARM).tracks
      .some((track) => track.partId === fixtures.upperPartId)).toBe(false);
    const clip = layerClip(plan.project, fixtures.layerA);
    expect(clip?.version).toBe(1);
    if (clip?.version !== 1) throw new Error('Expected a Layer Clip write for the free chain Part.');
    expect(clip.tracks.some((track) => track.target.kind === 'character-part' &&
      track.target.partId === fixtures.upperPartId)).toBe(true);
    expect(clip.tracks.some((track) => track.target.kind === 'character-part' &&
      track.target.partId === fixtures.forePartId)).toBe(false);
    expect(layerBParts(plan.project, fixtures)).toEqual(before.layerB);
    // The formal display now lands on the drag target.
    const planned = displayTip(plan.project, fixtures);
    expect(Math.hypot(planned.x - goalClip.x, planned.y - goalClip.y),
      'display distance to the drag target').toBeLessThan(0.5);
    const plannedTip = toClip(fixtures, plan.project, plan.tip);
    expect(Math.hypot(plannedTip.x - goalClip.x, plannedTip.y - goalClip.y),
      'planned tip distance to the drag target').toBeLessThan(0.5);
  });

  it('writes a rotation-only private action and its free IK offsets to different owners', () => {
    const fixtures = rig({ overlap: 'masked' });
    const project = setCharacterActionEventBlend(fixtures.project, IDS.shot, fixtures.layerA, EVENT_ARM, {
      mask: { partIds: [fixtures.forePartId], properties: ['transform.rotationDeg'] },
    });
    const unrelatedBefore = actionOf(project, fixtures, COPY_UNRELATED);
    const sharedBefore = actionOf(project, fixtures, ACTION_ARM);
    const otherInstanceBefore = layerBParts(project, fixtures);
    const { goalClip, goalStage } = goalFor(fixtures, project);
    const plan = planCharacterArmIk(project, fixtures.address, goalStage);

    const privateCopy = actionOf(plan.project, fixtures, COPY_ARM);
    expect(privateCopy).not.toEqual(actionOf(project, fixtures, COPY_ARM));
    expect(privateCopy.tracks.every(track =>
      track.partId === fixtures.forePartId && track.property === 'transform.rotationDeg')).toBe(true);
    const clip = layerClip(plan.project, fixtures.layerA);
    if (clip?.version !== 1) throw new Error('Expected a Layer Clip for the free IK offsets.');
    const foreTracks = clip.tracks.filter(track =>
      track.target.kind === 'character-part' && track.target.partId === fixtures.forePartId);
    expect(foreTracks.some(track =>
      track.property === 'transform.offsetX' || track.property === 'transform.offsetY')).toBe(true);
    expect(foreTracks.some(track => track.property === 'transform.rotationDeg')).toBe(false);
    expect(actionOf(plan.project, fixtures, COPY_UNRELATED)).toEqual(unrelatedBefore);
    expect(actionOf(plan.project, fixtures, ACTION_ARM)).toEqual(sharedBefore);
    expect(layerBParts(plan.project, fixtures)).toEqual(otherInstanceBefore);
    const actual = displayTip(plan.project, fixtures);
    expect(Math.hypot(actual.x - goalClip.x, actual.y - goalClip.y)).toBeLessThan(0.5);
  });

  it('writes the base Layer Clip when no active action segment really owns the chain', () => {
    const fixtures = rig({ overlap: 'none', legOnly: true });
    const copyBefore = actionOf(fixtures.project, fixtures, COPY_LEG);
    // The base chain is fully extended, so pull the wrist back in toward the
    // shoulder to stay inside the solver's reach.
    const { goalClip, goalStage } = goalFor(fixtures, fixtures.project, { x: -30, y: 15 });
    const plan = planCharacterArmIk(fixtures.project, fixtures.address, goalStage);
    const clip = layerClip(plan.project, fixtures.layerA);
    expect(clip?.version).toBe(1);
    if (clip?.version !== 1) throw new Error('Expected a Layer Clip write.');
    const tracks = clip.tracks.filter((track) => track.target.kind === 'character-part');
    expect(tracks.map((track) => track.target.kind === 'character-part' ? track.target.partId : ''))
      .toContain(fixtures.upperPartId);
    expect(tracks.some((track) => track.target.kind === 'character-part' &&
      track.target.partId === fixtures.forePartId &&
      track.property === 'transform.rotationDeg')).toBe(true);
    // The unrelated private copy is untouched.
    expect(actionOf(plan.project, fixtures, COPY_LEG)).toEqual(copyBefore);
    const planned = displayTip(plan.project, fixtures);
    expect(Math.hypot(planned.x - goalClip.x, planned.y - goalClip.y),
      'display distance to the drag target').toBeLessThan(0.5);
  });

  it('writes each chain Part to its own owner instead of routing a free Part into another action', () => {
    // One chain Part is really owned by a private copy; the other is free.
    const fixtures = rig({ overlap: 'none', legOnly: true, upperWriter: true });
    const upperCopyBefore = actionOf(fixtures.project, fixtures, COPY_UPPER);
    const legCopyBefore = actionOf(fixtures.project, fixtures, COPY_LEG);
    const { goalClip, goalStage } = goalFor(fixtures, fixtures.project, { x: -30, y: 15 });
    const plan = planCharacterArmIk(fixtures.project, fixtures.address, goalStage);
    // The owned upper Part writes into its own private copy...
    expect(actionOf(plan.project, fixtures, COPY_UPPER)).not.toEqual(upperCopyBefore);
    // ...while the free forearm writes the ordinary Layer Clip.
    const clip = layerClip(plan.project, fixtures.layerA);
    expect(clip?.version).toBe(1);
    if (clip?.version !== 1) throw new Error('Expected a Layer Clip write.');
    expect(clip.tracks.some((track) => track.target.kind === 'character-part' &&
      track.target.partId === fixtures.forePartId)).toBe(true);
    expect(clip.tracks.some((track) => track.target.kind === 'character-part' &&
      track.target.partId === fixtures.upperPartId)).toBe(false);
    // The free forearm keys never leak into the unrelated private copy.
    expect(actionOf(plan.project, fixtures, COPY_UPPER).tracks
      .some((track) => track.partId === fixtures.forePartId)).toBe(false);
    expect(actionOf(plan.project, fixtures, COPY_LEG)).toEqual(legCopyBefore);
    const planned = displayTip(plan.project, fixtures);
    expect(Math.hypot(planned.x - goalClip.x, planned.y - goalClip.y),
      'display distance to the drag target').toBeLessThan(0.5);
  });

  it('keeps a chain a shared action really writes blocked with the historical message', () => {
    const fixtures = rig({ overlap: 'masked', sharedArm: true });
    expect(() => planCharacterArmIk(fixtures.project, fixtures.address, { x: 0, y: 0 }))
      .toThrow('当前动作段控制该骨链，请在段外摆姿势。');
  });

  it('keeps a bone-bound chain Part rejected with its existing message', () => {
    const fixtures = rig({ overlap: 'masked' });
    const bound = withBones(fixtures.project, fixtures.characterId, [{
      id: '73000000-0000-4000-8000-000000000031',
      name: '上臂',
      parentBoneId: null,
      restLocal: { x: PIVOT.x, y: PIVOT.y, rotationDeg: 0 },
      partId: fixtures.upperPartId,
    }]);
    expect(() => planCharacterArmIk(bound, fixtures.address, { x: 0, y: 0 }))
      .toThrow('骨链部件已绑定骨骼');
  });

  it('refuses a chain whose effective write cannot guarantee the planned pose', () => {
    const fixtures = rig({ overlap: 'masked' });
    // A blended owner: the display keeps interpolating the lower pose, so a
    // source-key write cannot land on the solved rotation.
    const blended = setCharacterActionEventBlend(fixtures.project, IDS.shot, fixtures.layerA, EVENT_ARM,
      { weight: 0.5 });
    expect(() => planCharacterArmIk(blended, fixtures.address, { x: 0, y: 0 }))
      .toThrow(/骨链.*混合|混合.*骨链/);
    // Two effective writers on the SAME chain Part cannot be addressed by one
    // source-key edit either.
    const unmasked = setCharacterActionEventBlend(fixtures.project, IDS.shot, fixtures.layerA, EVENT_UNRELATED,
      { mask: null });
    expect(() => planCharacterArmIk(unmasked, fixtures.address, { x: 0, y: 0 }))
      .toThrow(/混合动作|多个动作段/);
    // The read path stays available: a mixed chain is displayable, so the IK
    // handle is not disabled globally; only the write-back is refused.
    const tip = toClip(fixtures, blended, characterArmTipOnStage(blended, fixtures.address));
    const displayed = displayTip(blended, fixtures);
    expect(Math.hypot(tip.x - displayed.x, tip.y - displayed.y),
      'readable IK tip vs displayed tip').toBeLessThan(0.5);
    expect(Number.isFinite(characterArmTipOnStage(unmasked, fixtures.address).x)).toBe(true);
  });
});
