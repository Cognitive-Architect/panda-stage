import { describe, expect, it } from 'vitest';
import {
  CharacterBoneService,
  CharacterEndEffectorLockService,
  ProjectSchema,
  characterBoneProtectedPartIds,
  characterEndEffectorLayerStageMatrix,
  evaluateShotAtTime,
  resolveCharacterEndEffectorBoneCoverage,
  resolveCharacterEndEffectorLockDiagnostics,
  type CharacterBone,
  type CharacterEndEffectorLock,
  type EvaluatedCharacterBonePose,
  type Project,
} from '../../src/domain';
import {
  LEG_PAIR_BONE_IDS,
  adaptiveCharacterOf,
  buildBoneFixture,
  buildLegPairFixture,
  withBones,
  withClip,
  type LegPairFixture,
} from '../helpers/boneTreeFixtures';

const { pelvis, leftThigh, leftShin, leftFoot, rightThigh, rightShin, rightFoot } = LEG_PAIR_BONE_IDS;

function lockService(): CharacterEndEffectorLockService {
  let seed = 0;
  return new CharacterEndEffectorLockService({
    createId: () => `90000000-0000-4000-8000-${String(++seed).padStart(12, '0')}`,
  });
}

function applyPoint(
  matrix: { a: number; b: number; c: number; d: number; tx: number; ty: number },
  point: { x: number; y: number },
): { x: number; y: number } {
  return {
    x: matrix.a * point.x + matrix.c * point.y + matrix.tx,
    y: matrix.b * point.x + matrix.d * point.y + matrix.ty,
  };
}

interface FootSample {
  readonly character: { x: number; y: number };
  readonly stage: { x: number; y: number };
  readonly localToStage: ReturnType<typeof characterEndEffectorLayerStageMatrix>;
  readonly residuals: ReturnType<typeof evaluateShotAtTime>['layers'][number]['endEffectorResiduals'];
  readonly poses: Map<string, EvaluatedCharacterBonePose>;
}

function footSample(
  project: Project,
  fixture: LegPairFixture,
  timeMs: number,
  boneId: string = leftFoot,
): FootSample {
  const shot = project.shots.find(({ id }) => id === fixture.shotId)!;
  const evaluated = evaluateShotAtTime(shot, timeMs, project)
    .layers.find(({ id }) => id === fixture.layerId)!;
  const poses = new Map((evaluated.characterBonePose ?? []).map((pose) => [pose.boneId, pose]));
  const pose = poses.get(boneId);
  if (!pose) throw new Error('Missing evaluated Bone pose.');
  const localToStage = characterEndEffectorLayerStageMatrix(evaluated, fixture.clipCenter);
  const character = { x: pose.world.tx, y: pose.world.ty };
  return {
    character,
    stage: applyPoint(localToStage, character),
    localToStage,
    residuals: evaluated.endEffectorResiduals,
    poses,
  };
}

function layerLocks(project: Project, fixture: LegPairFixture): readonly CharacterEndEffectorLock[] {
  return project.shots.find(({ id }) => id === fixture.shotId)!
    .layers.find(({ id }) => id === fixture.layerId)!.endEffectorLocks ?? [];
}

function lockTargetsBothFeet(
  project: Project,
  fixture: LegPairFixture,
  timeMs: number,
  extra: Partial<Pick<CharacterEndEffectorLock, 'footRotationDeg' | 'weight' | 'activeRange'>> = {},
): { project: Project; targets: Map<string, { x: number; y: number }> } {
  const service = lockService();
  const targets = new Map<string, { x: number; y: number }>();
  let next = project;
  for (const boneId of [leftFoot, rightFoot]) {
    const target = footSample(next, fixture, timeMs, boneId).stage;
    targets.set(boneId, target);
    next = service.addLock(next, { shotId: fixture.shotId, layerId: fixture.layerId }, {
      boneId,
      space: 'stage',
      target,
      ...extra,
    });
  }
  return { project: next, targets };
}

function trackedBonesWithKeyAt(project: Project, fixture: LegPairFixture, timeMs: number): Set<string> {
  const layer = project.shots.find(({ id }) => id === fixture.shotId)!
    .layers.find(({ id }) => id === fixture.layerId)!;
  if (layer.animationClip?.version !== 1) throw new Error('Expected Clip v1');
  return new Set(layer.animationClip.tracks.flatMap((track) =>
    track.target.kind === 'character-bone' &&
    track.property === 'transform.rotationDeg' &&
    track.keys.some(({ timeMs: keyTimeMs }) => keyTimeMs === timeMs)
      ? [track.target.boneId]
      : []));
}

describe('end-effector Bone coverage describes exactly what the formal solver writes', () => {
  it('covers the two independent leg chains and never the unsolved root pelvis', () => {
    const fixture = buildLegPairFixture();
    const locks = lockService();
    let project = fixture.project;
    for (const boneId of [leftFoot, rightFoot]) {
      project = locks.addLock(project, { shotId: fixture.shotId, layerId: fixture.layerId }, {
        boneId,
        space: 'stage',
        target: footSample(project, fixture, 0, boneId).stage,
      });
    }
    const coverage = resolveCharacterEndEffectorBoneCoverage({
      character: adaptiveCharacterOf(project, fixture.characterId),
      locks: layerLocks(project, fixture),
      durationMs: project.shots[0]!.durationMs,
    });
    const bones = new Set(coverage.map(({ boneId }) => boneId));
    expect(bones).toEqual(new Set([leftThigh, leftShin, rightThigh, rightShin]));
    // A position-only lock never rotates the leaf, so its own key is not marked.
    expect(bones.has(leftFoot)).toBe(false);
    expect(bones.has(rightFoot)).toBe(false);
    expect(bones.has(pelvis)).toBe(false);
    for (const segment of coverage) {
      expect(segment).toMatchObject({ startMs: 0, endMs: project.shots[0]!.durationMs });
    }
    // Formal editing-time solve writes exactly those rotation keys at the frame.
    let solved = new CharacterBoneService().applyBonePose(project, {
      shotId: fixture.shotId, layerId: fixture.layerId, boneId: pelvis, timeMs: 0,
    }, { 'transform.offsetY': 40 });
    solved = locks.solveAtFrame(solved, {
      shotId: fixture.shotId, layerId: fixture.layerId, timeMs: 0,
    });
    expect(trackedBonesWithKeyAt(solved, fixture, 0)).toEqual(bones);
  });

  it('adds the leaf Bone only when the lock also owns the foot direction', () => {
    const fixture = buildLegPairFixture();
    const { project } = lockTargetsBothFeet(fixture.project, fixture, 0, { footRotationDeg: 0 });
    const coverage = resolveCharacterEndEffectorBoneCoverage({
      character: adaptiveCharacterOf(project, fixture.characterId),
      locks: layerLocks(project, fixture),
      durationMs: project.shots[0]!.durationMs,
    });
    const bones = new Set(coverage.map(({ boneId }) => boneId));
    expect(bones).toEqual(new Set([
      leftThigh, leftShin, leftFoot, rightThigh, rightShin, rightFoot,
    ]));
    expect(coverage.filter(({ leaf }) => leaf).map(({ boneId }) => boneId).sort())
      .toEqual([leftFoot, rightFoot].sort());
  });

  it('limits every covered Bone to the authored active range', () => {
    const fixture = buildLegPairFixture();
    const { project } = lockTargetsBothFeet(fixture.project, fixture, 0, {
      activeRange: { startMs: 500, endMs: 1500 },
    });
    const coverage = resolveCharacterEndEffectorBoneCoverage({
      character: adaptiveCharacterOf(project, fixture.characterId),
      locks: layerLocks(project, fixture),
      durationMs: project.shots[0]!.durationMs,
    });
    expect(coverage.length).toBeGreaterThan(0);
    for (const segment of coverage) {
      expect(segment).toMatchObject({ startMs: 500, endMs: 1500 });
    }
  });

  it('reports shared-ancestor degradation and replans after a shorter higher lock stops', () => {
    const SPINE = '00000000-0000-4000-8000-000000000711';
    const CHEST = '00000000-0000-4000-8000-000000000712';
    const LEFT_SHOULDER = '00000000-0000-4000-8000-000000000713';
    const LEFT_HAND = '00000000-0000-4000-8000-000000000714';
    const RIGHT_SHOULDER = '00000000-0000-4000-8000-000000000715';
    const RIGHT_HAND = '00000000-0000-4000-8000-000000000716';
    const base = buildBoneFixture(2);
    const bones: CharacterBone[] = [
      { id: pelvis, parentBoneId: null, restLocal: { x: 500, y: 200, rotationDeg: 0 } },
      { id: SPINE, parentBoneId: pelvis, restLocal: { x: 0, y: 60, rotationDeg: 0 } },
      { id: CHEST, parentBoneId: SPINE, restLocal: { x: 0, y: 60, rotationDeg: 0 } },
      { id: LEFT_SHOULDER, parentBoneId: CHEST, restLocal: { x: -80, y: 0, rotationDeg: 0 } },
      { id: LEFT_HAND, parentBoneId: LEFT_SHOULDER, restLocal: { x: 0, y: 100, rotationDeg: 0 } },
      { id: RIGHT_SHOULDER, parentBoneId: CHEST, restLocal: { x: 80, y: 0, rotationDeg: 0 } },
      { id: RIGHT_HAND, parentBoneId: RIGHT_SHOULDER, restLocal: { x: 0, y: 100, rotationDeg: 0 } },
    ];
    const project = withClip(withBones(base.project, base.characterId, bones), base.shotId, base.layerId);
    const character = adaptiveCharacterOf(project, base.characterId);
    const evaluated = evaluateShotAtTime(project.shots[0]!, 0, project)
      .layers.find(({ id }) => id === base.layerId)!;
    const poseOf = (boneId: string) => evaluated.characterBonePose!.find(({ boneId: id }) => id === boneId)!;
    const locks: CharacterEndEffectorLock[] = [
      {
        id: '00000000-0000-4000-8000-0000000007a1',
        boneId: LEFT_HAND,
        space: 'character',
        target: { x: poseOf(LEFT_HAND).world.tx - 40, y: poseOf(LEFT_HAND).world.ty },
      },
      {
        id: '00000000-0000-4000-8000-0000000007b1',
        boneId: RIGHT_HAND,
        space: 'character',
        target: { x: poseOf(RIGHT_HAND).world.tx, y: poseOf(RIGHT_HAND).world.ty },
      },
    ];
    const durationMs = project.shots[0]!.durationMs;
    const coverage = resolveCharacterEndEffectorBoneCoverage({
      character,
      locks,
      durationMs,
      protectedPartIds: characterBoneProtectedPartIds(character),
    });
    // Deeper leaves tie on depth, so the lower lock id owns the shared ancestors
    // and the other endpoint degrades instead of moving another endpoint's owner.
    const firstLockBones = new Set(
      coverage.filter(({ lockId }) => lockId === locks[0]!.id).map(({ boneId }) => boneId),
    );
    expect(firstLockBones).toEqual(new Set([SPINE, CHEST, LEFT_SHOULDER]));
    expect(coverage.some(({ lockId }) => lockId === locks[1]!.id)).toBe(false);
    // When the higher-priority lock is shortened away, the other lock owns the chain.
    const rangedLocks: CharacterEndEffectorLock[] = [
      { ...locks[0]!, activeRange: { startMs: 0, endMs: 500 } },
      locks[1]!,
    ];
    const rangedCoverage = resolveCharacterEndEffectorBoneCoverage({
      character,
      locks: rangedLocks,
      durationMs,
    });
    const leftSegments = rangedCoverage.filter(({ lockId }) => lockId === locks[0]!.id);
    const rightSegments = rangedCoverage.filter(({ lockId }) => lockId === locks[1]!.id);
    expect(leftSegments.length).toBeGreaterThan(0);
    for (const segment of leftSegments) expect(segment).toMatchObject({ startMs: 0, endMs: 500 });
    for (const segment of rightSegments) expect(segment).toMatchObject({ startMs: 500, endMs: durationMs });
    expect(new Set(rightSegments.map(({ boneId }) => boneId)))
      .toEqual(new Set([SPINE, CHEST, RIGHT_SHOULDER]));
  });

  it('never covers an invalid or protected target', () => {
    const fixture = buildLegPairFixture();
    const character = adaptiveCharacterOf(fixture.project, fixture.characterId);
    const nonLeaf: CharacterEndEffectorLock = {
      id: '00000000-0000-4000-8000-0000000008a1',
      boneId: leftShin,
      space: 'stage',
      target: { x: 0, y: 0 },
    };
    const protectedLeaf: CharacterEndEffectorLock = {
      id: '00000000-0000-4000-8000-0000000008b1',
      boneId: leftFoot,
      space: 'stage',
      target: { x: 0, y: 0 },
    };
    expect(resolveCharacterEndEffectorBoneCoverage({
      character,
      locks: [nonLeaf, protectedLeaf],
      durationMs: 3000,
      protectedPartIds: new Set([fixture.partIds[2]!]),
    })).toEqual([]);
    expect(resolveCharacterEndEffectorBoneCoverage({
      character,
      locks: [{ ...protectedLeaf, target: { x: Number.NaN, y: 0 } }],
      durationMs: 3000,
    })).toEqual([]);
  });
});

describe('end-effector lock diagnostics stay in the authored target space', () => {
  it('reports target/actual position and no residual after a pelvis squat', () => {
    const fixture = buildLegPairFixture();
    const { project, targets } = lockTargetsBothFeet(fixture.project, fixture, 0);
    const locks = lockService();
    let posed = new CharacterBoneService().applyBonePose(project, {
      shotId: fixture.shotId, layerId: fixture.layerId, boneId: pelvis, timeMs: 0,
    }, { 'transform.offsetY': 50 });
    posed = locks.solveAtFrame(posed, {
      shotId: fixture.shotId, layerId: fixture.layerId, timeMs: 0,
    });
    const sample = footSample(posed, fixture, 0);
    const diagnostics = resolveCharacterEndEffectorLockDiagnostics({
      locks: layerLocks(posed, fixture),
      poses: sample.poses,
      localToStage: sample.localToStage,
      ...(sample.residuals ? { residuals: sample.residuals } : {}),
      timeMs: 0,
    });
    expect(diagnostics).toHaveLength(2);
    for (const diagnostic of diagnostics) {
      expect(diagnostic.active).toBe(true);
      expect(diagnostic.space).toBe('stage');
      expect(diagnostic.target).toEqual(targets.get(diagnostic.boneId));
      expect(diagnostic.actual).not.toBeNull();
      expect(diagnostic.distance!).toBeLessThanOrEqual(0.75);
      expect(diagnostic.residual).toBeUndefined();
      // Stage-space actual position equals the projected leaf pivot.
      const leafPose = sample.poses.get(diagnostic.boneId)!;
      const expected = applyPoint(sample.localToStage, {
        x: leafPose.world.tx,
        y: leafPose.world.ty,
      });
      expect(diagnostic.actual!.x).toBeCloseTo(expected.x, 6);
      expect(diagnostic.actual!.y).toBeCloseTo(expected.y, 6);
    }
  });

  it('reports an unreachable residual instead of a fabricated success', () => {
    const fixture = buildLegPairFixture();
    const target = footSample(fixture.project, fixture, 0).stage;
    const project = lockService().addLock(
      fixture.project,
      { shotId: fixture.shotId, layerId: fixture.layerId },
      { boneId: leftFoot, space: 'stage', target: { x: target.x + 900, y: target.y } },
    );
    const sample = footSample(project, fixture, 0);
    const diagnostic = resolveCharacterEndEffectorLockDiagnostics({
      locks: layerLocks(project, fixture),
      poses: sample.poses,
      localToStage: sample.localToStage,
      ...(sample.residuals ? { residuals: sample.residuals } : {}),
      timeMs: 0,
    })[0]!;
    expect(diagnostic.active).toBe(true);
    expect(diagnostic.distance!).toBeGreaterThan(0.75);
    expect(diagnostic.residual).toMatchObject({ reason: 'unreachable' });
    expect(diagnostic.residual!.distance).toBeCloseTo(diagnostic.distance!, 4);
  });

  it('honors the active range and keeps character-space targets on the Layer', () => {
    const fixture = buildLegPairFixture();
    const initialStage = footSample(fixture.project, fixture, 0).stage;
    const characterPoint = footSample(fixture.project, fixture, 0).character;
    const project = lockService().addLock(
      fixture.project,
      { shotId: fixture.shotId, layerId: fixture.layerId },
      {
        boneId: leftFoot,
        space: 'character',
        target: characterPoint,
        activeRange: { startMs: 500, endMs: 1500 },
      },
    );
    const moved = ProjectSchema.parse({
      ...project,
      shots: project.shots.map((shot) => ({
        ...shot,
        layers: shot.layers.map((layer) => layer.id === fixture.layerId
          ? { ...layer, x: layer.x + 200 }
          : layer),
      })),
    });
    const outside = footSample(moved, fixture, 0);
    const inactive = resolveCharacterEndEffectorLockDiagnostics({
      locks: layerLocks(moved, fixture),
      poses: outside.poses,
      localToStage: outside.localToStage,
      timeMs: 0,
    })[0]!;
    expect(inactive.active).toBe(false);
    expect(inactive.space).toBe('character');
    // Moving the Layer instance never rewrites the persisted target.
    expect(inactive.target).toEqual(characterPoint);

    const inside = footSample(moved, fixture, 600);
    const active = resolveCharacterEndEffectorLockDiagnostics({
      locks: layerLocks(moved, fixture),
      poses: inside.poses,
      localToStage: inside.localToStage,
      timeMs: 600,
    })[0]!;
    expect(active.active).toBe(true);
    expect(active.actual!.x).toBeCloseTo(characterPoint.x, 1);
    expect(active.actual!.y).toBeCloseTo(characterPoint.y, 1);
    // The same Character point sits 200px further right on the final Stage.
    expect(inside.stage.x - initialStage.x).toBeCloseTo(200, 0);
  });
});
