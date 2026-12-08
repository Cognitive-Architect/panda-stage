import { describe, expect, it } from 'vitest';
import {
  CharacterEndEffectorLockService,
  LayerService,
  ProjectSchema,
  characterBonePartDeltas,
  characterBonePoseMap,
  characterBoneProtectedPartIds,
  composeAnimatedCharacterPartTransform,
  evaluateShotAtTime,
  evaluatedLayerWorldMatrix,
  layerPivotStageVector,
  type CharacterBone,
  type EvaluatedLayer,
  type Project,
} from '../../src/domain';
import { multiplyAffineMatrices, type AffineMatrix2D } from '../../src/shared/affine-matrix';
import { buildBoneFixture, withBones, withClip } from '../helpers/boneTreeFixtures';

/**
 * #1510 U3: the end-effector lock post-pass may run a second time so an
 * attachment target sees the final solved Part matrix. That second pass used to
 * read the first pass's already-constrained pose, so `weight` was applied twice
 * and the final Bone pose depended on whether an attached prop existed.
 *
 * Straight two-segment chain (each segment 100 long) whose target is 100/100
 * from the chain root, with `weight = 0.5`:
 * - first (unconstrained) pass: upper arm +45°, relative tip (170.71, 70.71);
 * - a second pass fed the already-solved pose: upper arm 67.5°, tip
 *   (138.27, 92.39) — the doubled half-weight this test forbids.
 */

const ROOT = '00000000-0000-4000-8000-000000001a01';
const UPPER = '00000000-0000-4000-8000-000000001a02';
const FOREARM = '00000000-0000-4000-8000-000000001a03';
const HAND = '00000000-0000-4000-8000-000000001a04';
/** Character-space lock target, exactly (100, 100) away from UPPER at (500, 200). */
const CHARACTER_TARGET = { x: 600, y: 300 };
const IDENTITY: AffineMatrix2D = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };

interface StraightChainFixture {
  readonly project: Project;
  readonly shotId: string;
  readonly layerId: string;
  readonly characterId: string;
  readonly handPartId: string;
}

/** ROOT(500,200) -> UPPER(500,200) -> FOREARM(600,200) -> HAND(700,200). */
function straightChainFixture(): StraightChainFixture {
  const base = buildBoneFixture(4);
  const handPartId = base.partIds[3]!;
  const bones: CharacterBone[] = [
    { id: ROOT, parentBoneId: null, restLocal: { x: 500, y: 200, rotationDeg: 0 } },
    { id: UPPER, parentBoneId: ROOT, restLocal: { x: 0, y: 0, rotationDeg: 0 } },
    { id: FOREARM, parentBoneId: UPPER, restLocal: { x: 100, y: 0, rotationDeg: 0 } },
    {
      id: HAND,
      parentBoneId: FOREARM,
      restLocal: { x: 100, y: 0, rotationDeg: 0 },
      partId: handPartId,
      length: 100,
    },
  ];
  const project = withClip(
    withBones(base.project, base.characterId, bones),
    base.shotId,
    base.layerId,
  );
  return {
    project,
    shotId: base.shotId,
    layerId: base.layerId,
    characterId: base.characterId,
    handPartId,
  };
}

function lockService(): CharacterEndEffectorLockService {
  let seed = 0;
  return new CharacterEndEffectorLockService({
    createId: () => `90000000-0000-4000-8000-${String(++seed).padStart(12, '0')}`,
  });
}

function withHalfWeightLock(fixture: StraightChainFixture, weight: number): Project {
  return lockService().addLock(fixture.project, {
    shotId: fixture.shotId,
    layerId: fixture.layerId,
  }, {
    boneId: HAND,
    space: 'character',
    target: CHARACTER_TARGET,
    weight,
  });
}

/**
 * A plain prop Layer parented to the solved Character's hand Part. The
 * attachment target reads the evaluated `characterBonePose`, so its parent
 * space changes after the lock solve and forces the evaluator's second pass.
 */
function withAttachedProp(
  project: Project,
  fixture: StraightChainFixture,
): { readonly project: Project; readonly propLayerId: string } {
  const control = new LayerService().createControl(project, fixture.shotId);
  const propLayerId = control.layer.id;
  const next = ProjectSchema.parse({
    ...control.project,
    shots: control.project.shots.map((shot) => shot.id !== fixture.shotId ? shot : {
      ...shot,
      layers: shot.layers.map((layer) => layer.id !== propLayerId ? layer : {
        ...layer,
        x: 0,
        y: 0,
        parentLayerId: fixture.layerId,
        parentAttachment: {
          target: { kind: 'character-part' as const, partId: fixture.handPartId },
          ownerLocalFallback: IDENTITY,
        },
      }),
    }),
  });
  return { project: next, propLayerId };
}

function withoutLocks(project: Project, fixture: StraightChainFixture): Project {
  return ProjectSchema.parse({
    ...project,
    shots: project.shots.map((shot) => shot.id !== fixture.shotId ? shot : {
      ...shot,
      layers: shot.layers.map((layer) => layer.id !== fixture.layerId
        ? layer
        : { ...layer, endEffectorLocks: undefined }),
    }),
  });
}

function evaluatedLayer(
  project: Project,
  fixture: StraightChainFixture,
  timeMs = 0,
  layerId = fixture.layerId,
): EvaluatedLayer {
  const shot = project.shots.find(({ id }) => id === fixture.shotId)!;
  return evaluateShotAtTime(shot, timeMs, project).layers.find(({ id }) => id === layerId)!;
}

function boneWorld(layer: EvaluatedLayer, boneId: string): { x: number; y: number } {
  const pose = layer.characterBonePose?.find((entry) => entry.boneId === boneId);
  if (!pose) throw new Error(`Missing evaluated Bone pose ${boneId}`);
  return { x: pose.world.tx, y: pose.world.ty };
}

function boneRotation(layer: EvaluatedLayer, boneId: string): number {
  const pose = layer.characterBonePose?.find((entry) => entry.boneId === boneId);
  if (!pose) throw new Error(`Missing evaluated Bone pose ${boneId}`);
  return pose.values.rotationDeg;
}

function endEffectorOffsetFromUpper(layer: EvaluatedLayer): { x: number; y: number } {
  const upper = boneWorld(layer, UPPER);
  const hand = boneWorld(layer, HAND);
  return { x: hand.x - upper.x, y: hand.y - upper.y };
}

function applyPoint(matrix: AffineMatrix2D, point: { x: number; y: number }): { x: number; y: number } {
  return {
    x: matrix.a * point.x + matrix.c * point.y + matrix.tx,
    y: matrix.b * point.x + matrix.d * point.y + matrix.ty,
  };
}

/** Layer pose matrix: Character Clip space -> Stage (no Clip fixed-center offset). */
function layerStageMatrix(layer: EvaluatedLayer): AffineMatrix2D {
  const horizontal = layerPivotStageVector(
    { x: 1, y: 0 }, layer.rotationDeg, layer.scaleX, layer.scaleY, layer.flipX,
  );
  const vertical = layerPivotStageVector(
    { x: 0, y: 1 }, layer.rotationDeg, layer.scaleX, layer.scaleY, layer.flipX,
  );
  return {
    a: horizontal.x,
    b: horizontal.y,
    c: vertical.x,
    d: vertical.y,
    tx: layer.x,
    ty: layer.y,
  };
}

/** Stage position of the hand Part's local origin, derived from the final Bone pose. */
function handPartStagePoint(
  project: Project,
  fixture: StraightChainFixture,
  layer: EvaluatedLayer,
): { x: number; y: number } {
  const shot = project.shots.find(({ id }) => id === fixture.shotId)!;
  const source = shot.layers.find(({ id }) => id === fixture.layerId)!;
  if (!source.shotMotion?.adaptiveBasis) throw new Error('Expected a Character Clip v1');
  const clip = source.shotMotion;
  const character = project.characters.find(({ id }) => id === fixture.characterId)!;
  if (character.mode !== 'adaptive-parts') throw new Error('Expected an adaptive-parts character');
  const basis = clip.adaptiveBasis!.parts.find(({ target }) => target.partId === fixture.handPartId)!;
  const values = layer.animationValues ?? [];
  const posed = composeAnimatedCharacterPartTransform(basis, clip.adaptiveBasis!.fixedCharacterCenter, values);
  const deltas = characterBonePartDeltas({
    character,
    values,
    layerId: fixture.layerId,
    fixedCharacterCenter: clip.adaptiveBasis!.fixedCharacterCenter,
    protectedPartIds: characterBoneProtectedPartIds(character),
    ...(layer.characterBonePose ? { poses: characterBonePoseMap(layer.characterBonePose) } : {}),
  });
  const delta = deltas.get(fixture.handPartId);
  const partMatrix = delta ? multiplyAffineMatrices(delta, posed) : posed;
  return applyPoint(layerStageMatrix(layer), applyPoint(partMatrix, { x: 0, y: 0 }));
}

describe('end-effector lock second evaluation pass (#1510 U3)', () => {
  it('applies a half-weight lock exactly once when an attachment forces the parent-space second pass', () => {
    const fixture = straightChainFixture();
    const locked = withHalfWeightLock(fixture, 0.5);
    const attached = withAttachedProp(locked, fixture).project;

    const plain = evaluatedLayer(locked, fixture);
    const withProp = evaluatedLayer(attached, fixture);

    // First (unconstrained) pass: the distal segment takes +45° and the tip
    // lands on the documented (170.71, 70.71) relative position.
    expect(boneRotation(plain, UPPER), 'unattached upper-arm rotation').toBeCloseTo(0, 6);
    expect(boneRotation(plain, FOREARM), 'unattached forearm rotation').toBeCloseTo(45, 6);
    const plainTip = endEffectorOffsetFromUpper(plain);
    expect(plainTip.x, 'unattached tip X').toBeCloseTo(170.710678, 4);
    expect(plainTip.y, 'unattached tip Y').toBeCloseTo(70.710678, 4);

    // The attached prop must not re-apply the weight: same pose, same numbers.
    expect(boneRotation(withProp, UPPER), 'attached upper-arm rotation').toBeCloseTo(0, 6);
    expect(boneRotation(withProp, FOREARM), 'attached forearm rotation').toBeCloseTo(45, 6);
    const attachedTip = endEffectorOffsetFromUpper(withProp);
    expect(attachedTip.x, 'attached tip X').toBeCloseTo(170.710678, 4);
    expect(attachedTip.y, 'attached tip Y').toBeCloseTo(70.710678, 4);
    // The doubled-half-weight pose (67.5° / (138.27, 92.39)) must never appear.
    expect(boneRotation(withProp, FOREARM), 'doubled half-weight sentinel').not.toBeCloseTo(67.5, 6);
    expect(attachedTip.x, 'stale second-pass tip X sentinel').not.toBeCloseTo(138.268286, 3);
    expect(attachedTip.y, 'stale second-pass tip Y sentinel').not.toBeCloseTo(92.388197, 3);

    // Same Character, same frame, same weight: identical final Bone pose.
    expect(withProp.characterBonePose, 'final Bone pose with/without attachment')
      .toEqual(plain.characterBonePose);
    expect(withProp.endEffectorResiduals, 'half weight still reports its honest residual')
      .toEqual(plain.endEffectorResiduals);
  });

  it('keeps the attached prop on the final solved Part pose, not the pre-solve pose', () => {
    const fixture = straightChainFixture();
    const locked = withHalfWeightLock(fixture, 0.5);
    const { project: attached, propLayerId } = withAttachedProp(locked, fixture);

    const solvedLayer = evaluatedLayer(attached, fixture);
    const propLayer = evaluatedLayer(attached, fixture, 0, propLayerId);
    const propWorld = evaluatedLayerWorldMatrix(propLayer);
    const solvedPoint = handPartStagePoint(attached, fixture, solvedLayer);
    // The prop Layer is at (0, 0) with an identity pose, so its world translation
    // is exactly the attachment target's real, final world position.
    expect(propWorld.tx, 'prop world X').toBeCloseTo(solvedPoint.x, 6);
    expect(propWorld.ty, 'prop world Y').toBeCloseTo(solvedPoint.y, 6);

    // It is NOT the unconstrained pose the first pass started from.
    const authoredProject = withoutLocks(attached, fixture);
    const authoredPoint = handPartStagePoint(authoredProject, fixture, evaluatedLayer(authoredProject, fixture));
    expect(Math.hypot(solvedPoint.x - authoredPoint.x, solvedPoint.y - authoredPoint.y))
      .toBeGreaterThan(1);
    expect(Math.hypot(propWorld.tx - authoredPoint.x, propWorld.ty - authoredPoint.y))
      .toBeGreaterThan(1);
  });

  it('keeps a weight-1 lock on target with and without an attachment', () => {
    const fixture = straightChainFixture();
    const locked = withHalfWeightLock(fixture, 1);
    const attached = withAttachedProp(locked, fixture).project;

    const plain = evaluatedLayer(locked, fixture);
    const withProp = evaluatedLayer(attached, fixture);
    for (const layer of [plain, withProp]) {
      const tip = endEffectorOffsetFromUpper(layer);
      expect(tip.x, 'full-weight tip X').toBeCloseTo(100, 6);
      expect(tip.y, 'full-weight tip Y').toBeCloseTo(100, 6);
      expect(layer.endEffectorResiduals, 'full weight reaches the target').toBeUndefined();
    }
    expect(withProp.characterBonePose, 'full-weight pose with/without attachment')
      .toEqual(plain.characterBonePose);
  });

  it('keeps the no-lock path identical with and without an attachment', () => {
    const fixture = straightChainFixture();
    const attached = withAttachedProp(fixture.project, fixture).project;
    const plain = evaluatedLayer(fixture.project, fixture);
    const withProp = evaluatedLayer(attached, fixture);
    expect(withProp.characterBonePose, 'no-lock pose with/without attachment')
      .toEqual(plain.characterBonePose);
    expect(withProp.endEffectorResiduals).toBeUndefined();
    expect(withProp.endEffectorResiduals).toEqual(plain.endEffectorResiduals);
  });
});
