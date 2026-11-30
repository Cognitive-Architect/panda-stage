import { describe, expect, it } from 'vitest';
import {
  CharacterBoneService,
  CharacterEndEffectorLockService,
  LayerService,
  ProjectSchema,
  characterEndEffectorLayerStageMatrix,
  evaluateShotAtTime,
  type CharacterEndEffectorLock,
  type EvaluatedCharacterBonePose,
  type Project,
} from '../../src/domain';
import { CharacterBonePoseGesture } from '../../src/renderer/features/canvas/characterBonePoseGesture';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import {
  LEG_PAIR_BONE_IDS,
  buildLegPairFixture,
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

interface Sample {
  readonly poses: Map<string, EvaluatedCharacterBonePose>;
  readonly residuals: ReturnType<typeof evaluateShotAtTime>['layers'][number]['endEffectorResiduals'];
  readonly localToStage: ReturnType<typeof characterEndEffectorLayerStageMatrix>;
}

function sample(project: Project, fixture: LegPairFixture, timeMs: number): Sample {
  const shot = project.shots.find(({ id }) => id === fixture.shotId)!;
  const evaluated = evaluateShotAtTime(shot, timeMs, project)
    .layers.find(({ id }) => id === fixture.layerId)!;
  return {
    poses: new Map((evaluated.characterBonePose ?? []).map((pose) => [pose.boneId, pose])),
    residuals: evaluated.endEffectorResiduals,
    localToStage: characterEndEffectorLayerStageMatrix(evaluated, fixture.clipCenter),
  };
}

function footStage(project: Project, fixture: LegPairFixture, timeMs: number, boneId: string) {
  const current = sample(project, fixture, timeMs);
  const pose = current.poses.get(boneId)!;
  return applyPoint(current.localToStage, { x: pose.world.tx, y: pose.world.ty });
}

function layerOf(project: Project, fixture: LegPairFixture) {
  return project.shots.find(({ id }) => id === fixture.shotId)!
    .layers.find(({ id }) => id === fixture.layerId)!;
}

function footRotationKeyBones(project: Project, fixture: LegPairFixture, timeMs: number): Set<string> {
  const clip = layerOf(project, fixture).animationClip;
  if (clip?.version !== 1) return new Set();
  return new Set(clip.tracks.flatMap((track) =>
    track.target.kind === 'character-bone' &&
    track.property === 'transform.rotationDeg' &&
    track.keys.some(({ timeMs: keyTimeMs }) => keyTimeMs === timeMs)
      ? [track.target.boneId]
      : []));
}

function expectFinitePose(poses: ReadonlyMap<string, EvaluatedCharacterBonePose>): void {
  for (const pose of poses.values()) {
    for (const value of Object.values(pose.world)) expect(Number.isFinite(value)).toBe(true);
  }
}

interface LockedSetup {
  readonly fixture: LegPairFixture;
  readonly editor: EditorProjectStore;
  readonly targets: ReadonlyMap<string, { x: number; y: number }>;
}

function setup(
  options: {
    readonly space?: 'stage' | 'character';
    readonly extra?: Partial<Pick<CharacterEndEffectorLock, 'footRotationDeg' | 'weight' | 'activeRange'>>;
  } = {},
): LockedSetup {
  const fixture = buildLegPairFixture();
  const service = lockService();
  const targets = new Map<string, { x: number; y: number }>();
  let project = fixture.project;
  for (const boneId of [leftFoot, rightFoot]) {
    const pinned = service.pinFromCurrentPose(project, {
      shotId: fixture.shotId,
      layerId: fixture.layerId,
      timeMs: 0,
    }, {
      boneId,
      space: options.space ?? 'stage',
      ...options.extra,
    });
    project = pinned.project;
    targets.set(boneId, { x: pinned.lock.target.x, y: pinned.lock.target.y });
  }
  const editor = new EditorProjectStore();
  editor.open('D:/test-pelvis-locks', project);
  return { fixture, editor, targets };
}

function gesture(
  editor: EditorProjectStore,
  fixture: LegPairFixture,
  timeMs = 0,
  isCurrent: () => boolean = () => true,
) {
  return new CharacterBonePoseGesture(
    editor,
    { shotId: fixture.shotId, layerId: fixture.layerId, boneId: pelvis, timeMs },
    isCurrent,
  );
}

/**
 * Two half-weight locks whose target sits off the authored rest foot, so the
 * sample really reports an unreachable residual before any gesture starts.
 */
function setupResidual(weight = 0.5): LockedSetup {
  const fixture = buildLegPairFixture();
  const service = lockService();
  const targets = new Map<string, { x: number; y: number }>();
  let project = fixture.project;
  const rest = sample(project, fixture, 0);
  for (const boneId of [leftFoot, rightFoot]) {
    const pose = rest.poses.get(boneId)!;
    const stage = applyPoint(rest.localToStage, { x: pose.world.tx, y: pose.world.ty });
    const target = { x: stage.x + 36, y: stage.y - 24 };
    project = service.addLock(project, { shotId: fixture.shotId, layerId: fixture.layerId }, {
      boneId,
      space: 'stage',
      target,
      weight,
    });
    targets.set(boneId, target);
  }
  const editor = new EditorProjectStore();
  editor.open('D:/test-pelvis-net-zero', project);
  return { fixture, editor, targets };
}

describe('pelvis gesture under end-effector locks (#1491)', () => {
  it('previews the formal locked solve without writing Project, revision, dirty or History', () => {
    const { fixture, editor, targets } = setup();
    const before = editor.getSnapshot()!;
    const drag = gesture(editor, fixture);
    const candidate = drag.preview({ 'transform.offsetY': 60 });
    expect(candidate).not.toBeNull();
    expect(candidate).not.toBe(before.project);
    expect(editor.getSnapshot()!.revision).toBe(0);
    expect(editor.getSnapshot()!.dirty).toBe(false);
    expect(editor.history.getSnapshot().undoCount).toBe(0);
    // One gesture candidate already owns the pelvis offset and the real leg pose keys.
    expect(footRotationKeyBones(candidate!, fixture, 0))
      .toEqual(new Set([leftThigh, leftShin, rightThigh, rightShin]));
    const current = sample(candidate!, fixture, 0);
    expect(current.residuals ?? []).toEqual([]);
    for (const boneId of [leftFoot, rightFoot]) {
      const stage = footStage(candidate!, fixture, 0, boneId);
      expect(stage.x).toBeCloseTo(targets.get(boneId)!.x, 1);
      expect(stage.y).toBeCloseTo(targets.get(boneId)!.y, 1);
    }
    expectFinitePose(current.poses);
  });

  it('commits the pelvis and affected leg keys atomically as one Undo', () => {
    const { fixture, editor, targets } = setup();
    const drag = gesture(editor, fixture);
    drag.preview({ 'transform.offsetY': 60 });
    drag.preview({ 'transform.offsetY': 65 });
    expect(drag.commit()).toBe('committed');
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    // One atomic Project write already contains the pelvis offset and every solved leg key.
    const committed = editor.getSnapshot()!.project;
    const clip = layerOf(committed, fixture).animationClip!;
    if (clip.version !== 1) throw new Error('Expected Clip v1');
    const hasKey = (boneId: string, property: string) => clip.tracks.some((track) =>
      track.target.kind === 'character-bone' &&
      track.target.boneId === boneId &&
      track.property === property &&
      track.keys.some(({ timeMs }) => timeMs === 0));
    expect(hasKey(pelvis, 'transform.offsetY')).toBe(true);
    expect(hasKey(leftThigh, 'transform.rotationDeg')).toBe(true);
    expect(hasKey(rightThigh, 'transform.rotationDeg')).toBe(true);
    for (const boneId of [leftFoot, rightFoot]) {
      const stage = footStage(committed, fixture, 0, boneId);
      expect(stage.x).toBeCloseTo(targets.get(boneId)!.x, 1);
      expect(stage.y).toBeCloseTo(targets.get(boneId)!.y, 1);
    }
  });

  it('cancels and stale gestures never write keys', () => {
    const { fixture, editor, targets } = setup();
    const before = editor.getSnapshot()!;
    const drag = gesture(editor, fixture);
    drag.preview({ 'transform.offsetY': 60 });
    drag.cancel();
    expect(drag.commit()).toBe('stale');
    expect(editor.getSnapshot()!).toBe(before);

    let current = true;
    const stale = gesture(editor, fixture, 0, () => current);
    stale.preview({ 'transform.offsetY': 60 });
    current = false;
    expect(() => stale.preview({ 'transform.offsetY': 70 })).toThrow(/已变化/);
    expect(stale.commit()).toBe('stale');
    expect(editor.getSnapshot()!).toBe(before);
    expect(editor.history.getSnapshot().undoCount).toBe(0);
    for (const boneId of [leftFoot, rightFoot]) {
      const stage = footStage(editor.getSnapshot()!.project, fixture, 0, boneId);
      expect(stage.x).toBeCloseTo(targets.get(boneId)!.x, 1);
      expect(stage.y).toBeCloseTo(targets.get(boneId)!.y, 1);
    }
  });

  it('keeps both feet locked across start, middle, end and random formal frames after squat then stand', () => {
    const { fixture, editor, targets } = setup();
    // Squat at 0 ms.
    let drag = gesture(editor, fixture, 0);
    drag.preview({ 'transform.offsetY': 60 });
    expect(drag.commit()).toBe('committed');
    // Stand back up at 1000 ms.
    drag = gesture(editor, fixture, 1000);
    drag.preview({ 'transform.offsetY': 0 });
    expect(drag.commit()).toBe('committed');
    const project = editor.getSnapshot()!.project;
    expect(editor.history.getSnapshot().undoCount).toBe(2);
    for (const timeMs of [0, 250, 500, 750, 1000]) {
      const current = sample(project, fixture, timeMs);
      expect(current.residuals ?? []).toEqual([]);
      for (const boneId of [leftFoot, rightFoot]) {
        const stage = footStage(project, fixture, timeMs, boneId);
        expect(stage.x).toBeCloseTo(targets.get(boneId)!.x, 1);
        expect(stage.y).toBeCloseTo(targets.get(boneId)!.y, 1);
      }
      // Bone lengths never stretch: every joint keeps its authored 120px segment.
      const thigh = current.poses.get(leftThigh)!.world;
      const shin = current.poses.get(leftShin)!.world;
      const foot = current.poses.get(leftFoot)!.world;
      expect(Math.hypot(shin.tx - thigh.tx, shin.ty - thigh.ty)).toBeCloseTo(120, 6);
      expect(Math.hypot(foot.tx - shin.tx, foot.ty - shin.ty)).toBeCloseTo(120, 6);
      // Authored angle limits stay respected.
      for (const boneId of [leftThigh, leftShin, rightThigh, rightShin]) {
        const rotation = current.poses.get(boneId)!.values.rotationDeg;
        expect(rotation).toBeGreaterThanOrEqual(-150);
        expect(rotation).toBeLessThanOrEqual(150);
      }
      expectFinitePose(current.poses);
    }
    // Visiting frames out of order never changes the formal snapshot.
    const ordered = [0, 250, 500, 750, 1000].map((timeMs) => JSON.stringify(evaluateShotAtTime(
      project.shots[0]!, timeMs, project)));
    const shuffled = [750, 0, 1000, 250, 500].map((timeMs) => JSON.stringify(evaluateShotAtTime(
      project.shots[0]!, timeMs, project)));
    expect(shuffled).toEqual([ordered[3], ordered[0], ordered[4], ordered[1], ordered[2]]);
  });

  it('does not fabricate success when the locked feet are unreachable', () => {
    const { fixture, editor } = setup();
    const drag = gesture(editor, fixture);
    const candidate = drag.preview({ 'transform.offsetY': -240 })!;
    const current = sample(candidate, fixture, 0);
    const residuals = current.residuals ?? [];
    expect(residuals.length).toBeGreaterThan(0);
    for (const residual of residuals) expect(residual.reason).toBe('unreachable');
    // The solved pose stays finite and inside the authored limits instead of stretching.
    for (const boneId of [leftThigh, leftShin, rightThigh, rightShin]) {
      const rotation = current.poses.get(boneId)!.values.rotationDeg;
      expect(rotation).toBeGreaterThanOrEqual(-150);
      expect(rotation).toBeLessThanOrEqual(150);
    }
    expectFinitePose(current.poses);
    expect(drag.commit()).toBe('committed');
    expect(editor.history.getSnapshot().undoCount).toBe(1);
  });

  it('honors a (0,1] weight by leaving an honest residual instead of faking the target', () => {
    const { fixture, editor, targets } = setup({ extra: { weight: 0.5 } });
    const drag = gesture(editor, fixture);
    const candidate = drag.preview({ 'transform.offsetY': 80 })!;
    const current = sample(candidate, fixture, 0);
    const residuals = current.residuals ?? [];
    expect(residuals.length).toBe(2);
    for (const residual of residuals) {
      expect(residual.reason).toBe('unreachable');
      expect(residual.distance).toBeGreaterThan(0.75);
    }
    // Half authority never recovers the full target but still improves over no lock.
    const authored = new CharacterBoneService().applyBonePose(editor.getSnapshot()!.project, {
      shotId: fixture.shotId, layerId: fixture.layerId, boneId: pelvis, timeMs: 0,
    }, { 'transform.offsetY': 80 });
    const drift = Math.abs(footStage(authored, fixture, 0, leftFoot).y - targets.get(leftFoot)!.y);
    const remaining = Math.abs(residuals[0]!.distance);
    expect(remaining).toBeLessThan(drift);
    expect(remaining).toBeGreaterThan(0.75);
  });

  it('skips the solve outside the lock active range and solves inside it', () => {
    const { fixture, editor } = setup({ extra: { activeRange: { startMs: 0, endMs: 500 } } });
    // At 1000 ms the locks are inactive: only the pelvis offset key is written.
    let drag = gesture(editor, fixture, 1000);
    let candidate = drag.preview({ 'transform.offsetY': 60 })!;
    expect(footRotationKeyBones(candidate, fixture, 1000)).toEqual(new Set());
    expect(drag.commit()).toBe('committed');
    // At 250 ms the locks are active again and write the real leg pose keys.
    drag = gesture(editor, fixture, 250);
    candidate = drag.preview({ 'transform.offsetY': 60 })!;
    expect(footRotationKeyBones(candidate, fixture, 250))
      .toEqual(new Set([leftThigh, leftShin, rightThigh, rightShin]));
  });

  it('keeps a character-space foot lock on the Layer while a stage lock stays in the world', () => {
    const { fixture, editor, targets } = setup({ space: 'character' });
    const project = editor.getSnapshot()!.project;
    const moved = ProjectSchema.parse({
      ...project,
      shots: project.shots.map((shot) => ({
        ...shot,
        layers: shot.layers.map((layer) => layer.id === fixture.layerId
          ? { ...layer, x: layer.x + 200, rotationDeg: 25 }
          : layer),
      })),
    });
    editor.updateProject(moved, '移动实例');
    const drag = gesture(editor, fixture);
    const candidate = drag.preview({ 'transform.offsetY': 50 })!;
    const current = sample(candidate, fixture, 0);
    for (const boneId of [leftFoot, rightFoot]) {
      const pose = current.poses.get(boneId)!;
      expect(pose.world.tx).toBeCloseTo(targets.get(boneId)!.x, 1);
      expect(pose.world.ty).toBeCloseTo(targets.get(boneId)!.y, 1);
    }
    expect(current.residuals ?? []).toEqual([]);
    // The persisted character-space target is unchanged, and its Stage position
    // follows the moved Layer instance (unlike a fixed stage target).
    const lock = layerOf(candidate, fixture).endEffectorLocks!
      .find(({ space }) => space === 'character')!;
    expect(lock.space).toBe('character');
    expect(lock.target).toEqual(targets.get(lock.boneId));
    expect(sample(candidate, fixture, 0).localToStage.tx).not.toBe(0);
  });

  it('never lets the Camera change the authored pose keys or lock targets', () => {
    const { fixture, editor } = setup();
    const project = editor.getSnapshot()!.project;
    const withCamera = ProjectSchema.parse({
      ...project,
      shots: project.shots.map((shot) => ({
        ...shot,
        camera: {
          mode: 'manual',
          keys: [{
            timeMs: 0,
            centerX: 300,
            centerY: 200,
            zoom: 2,
            rotationDeg: 15,
            interpolationToNext: 'linear',
          }],
        },
      })),
    });
    editor.updateProject(withCamera, '设置相机');
    const before = layerOf(withCamera, fixture).endEffectorLocks;
    const candidate = gesture(editor, fixture).preview({ 'transform.offsetY': 60 })!;
    expect(layerOf(candidate, fixture).endEffectorLocks).toEqual(before);
    const withoutCamera = ProjectSchema.parse({
      ...withCamera,
      shots: withCamera.shots.map((shot) => ({ ...shot, camera: undefined })),
    });
    const plainEditor = new EditorProjectStore();
    plainEditor.open('D:/test-pelvis-locks-plain', withoutCamera);
    const plain = gesture(plainEditor, fixture).preview({ 'transform.offsetY': 60 })!;
    expect(layerOf(candidate, fixture).animationClip).toEqual(layerOf(plain, fixture).animationClip);
    // The camera is display-only: the formal pose is identical either way.
    for (const timeMs of [0, 250, 500]) {
      expect(evaluateShotAtTime(candidate.shots[0]!, timeMs, candidate))
        .toEqual(evaluateShotAtTime(plain.shots[0]!, timeMs, plain));
    }
  });

  it('isolates two instances of the same Character', () => {
    const { fixture, editor, targets } = setup();
    const project = editor.getSnapshot()!.project;
    const second = new LayerService().createFromAdaptiveCharacter(
      project,
      fixture.shotId,
      fixture.characterId,
      { x: 1400, y: 600 },
    );
    let next = withClip(second.project, fixture.shotId, second.layer.id);
    const secondLayer = next.shots[0]!.layers.find(({ id }) => id === second.layer.id)!;
    if (secondLayer.animationClip?.version !== 1) throw new Error('Expected Clip v1');
    const secondFixture: LegPairFixture = {
      ...fixture,
      project: next,
      layerId: second.layer.id,
      clipCenter: secondLayer.animationClip.fixedCharacterCenter,
    };
    const service = lockService();
    for (const boneId of [leftFoot, rightFoot]) {
      next = service.addLock(next, { shotId: fixture.shotId, layerId: second.layer.id }, {
        boneId,
        space: 'stage',
        target: footStage(next, secondFixture, 0, boneId),
      });
    }
    editor.updateProject(next, '新增实例');
    const beforeSecondClip = next.shots[0]!.layers
      .find(({ id }) => id === second.layer.id)!.animationClip;
    const drag = gesture(editor, fixture);
    drag.preview({ 'transform.offsetY': 50 });
    expect(drag.commit()).toBe('committed');
    const committed = editor.getSnapshot()!.project;
    expect(committed.shots[0]!.layers.find(({ id }) => id === second.layer.id)!.animationClip)
      .toEqual(beforeSecondClip);
    for (const boneId of [leftFoot, rightFoot]) {
      const stage = footStage(committed, fixture, 0, boneId);
      expect(stage.x).toBeCloseTo(targets.get(boneId)!.x, 1);
      expect(stage.y).toBeCloseTo(targets.get(boneId)!.y, 1);
    }
  });

  it('re-evaluates identically after save/reopen and keeps every lock target', () => {
    const { fixture, editor, targets } = setup();
    let drag = gesture(editor, fixture, 0);
    drag.preview({ 'transform.offsetY': 60 });
    drag.commit();
    drag = gesture(editor, fixture, 1000);
    drag.preview({ 'transform.offsetY': 0 });
    drag.commit();
    const project = editor.getSnapshot()!.project;
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(project)));
    expect(layerOf(reopened, fixture).endEffectorLocks).toEqual(layerOf(project, fixture).endEffectorLocks);
    for (const timeMs of [0, 250, 500, 750, 1000]) {
      expect(evaluateShotAtTime(reopened.shots[0]!, timeMs, reopened))
        .toEqual(evaluateShotAtTime(project.shots[0]!, timeMs, project));
      for (const boneId of [leftFoot, rightFoot]) {
        const stage = footStage(reopened, fixture, timeMs, boneId);
        expect(stage.x).toBeCloseTo(targets.get(boneId)!.x, 1);
        expect(stage.y).toBeCloseTo(targets.get(boneId)!.y, 1);
      }
    }
  });

  it('writes the leaf direction key only when the lock owns the foot direction', () => {
    const { fixture, editor } = setup({ extra: { footRotationDeg: 0 } });
    const candidate = gesture(editor, fixture).preview({ 'transform.offsetY': 40 })!;
    expect(footRotationKeyBones(candidate, fixture, 0)).toContain(leftFoot);
    expect(footRotationKeyBones(candidate, fixture, 0)).toContain(rightFoot);
  });

  it('poses the pelvis normally again after every lock is released', () => {
    const { fixture, editor } = setup();
    const project = editor.getSnapshot()!.project;
    const service = lockService();
    let released = project;
    for (const lock of layerOf(project, fixture).endEffectorLocks!) {
      released = service.removeLock(released, { shotId: fixture.shotId, layerId: fixture.layerId }, lock.id);
    }
    editor.updateProject(released, '解除末端锁定');
    const candidate = gesture(editor, fixture).preview({ 'transform.offsetY': 60 })!;
    expect(footRotationKeyBones(candidate, fixture, 0)).toEqual(new Set());
    const before = footStage(editor.getSnapshot()!.project, fixture, 0, leftFoot);
    const after = footStage(candidate, fixture, 0, leftFoot);
    expect(after.y - before.y).toBeCloseTo(60, 0);
  });

  it('restores the start Project when a pelvis drag returns to its start pose (#1491)', () => {
    const { fixture, editor, targets } = setupResidual();
    const before = editor.getSnapshot()!;
    // The sample is a half-weight lock that cannot reach its target: residual exists.
    const startSample = sample(before.project, fixture, 0);
    expect(startSample.residuals?.length).toBe(2);
    for (const residual of startSample.residuals!) {
      expect(residual.reason).toBe('unreachable');
      expect(residual.distance).toBeGreaterThan(0.75);
    }
    const drag = gesture(editor, fixture);
    expect(drag.preview({ 'transform.offsetY': 60 })).not.toBeNull();
    // Dragging back to the exact start pose is a real net-zero: no solved leg keys.
    expect(drag.preview({ 'transform.offsetX': 0, 'transform.offsetY': 0 })).toBeNull();
    expect(drag.commit()).toBe('noop');
    expect(editor.getSnapshot()!).toBe(before);
    expect(editor.getSnapshot()!.revision).toBe(0);
    expect(editor.getSnapshot()!.dirty).toBe(false);
    expect(editor.history.getSnapshot().undoCount).toBe(0);
    expect(footRotationKeyBones(before.project, fixture, 0)).toEqual(new Set());
    // The authored lock targets and half weight are untouched.
    expect(layerOf(before.project, fixture).endEffectorLocks!.map((lock) => lock.target))
      .toEqual([targets.get(leftFoot)!, targets.get(rightFoot)!]);
    expect(layerOf(before.project, fixture).endEffectorLocks!.map((lock) => lock.weight))
      .toEqual([0.5, 0.5]);
  });

  it('keeps repeated net-zero pelvis gestures from accumulating solve keys (#1491)', () => {
    const { fixture, editor } = setupResidual();
    const before = editor.getSnapshot()!;
    for (let index = 0; index < 3; index += 1) {
      const drag = gesture(editor, fixture);
      drag.preview({ 'transform.offsetY': 80 });
      expect(drag.preview({ 'transform.offsetX': 0, 'transform.offsetY': 0 })).toBeNull();
      expect(drag.commit()).toBe('noop');
    }
    expect(editor.getSnapshot()!).toBe(before);
    expect(editor.getSnapshot()!.revision).toBe(0);
    expect(editor.getSnapshot()!.dirty).toBe(false);
    expect(editor.history.getSnapshot().undoCount).toBe(0);
    expect(footRotationKeyBones(before.project, fixture, 0)).toEqual(new Set());
  });

  it('still commits a real half-weight pelvis drag with its solved leg keys once (#1491)', () => {
    const { fixture, editor, targets } = setupResidual();
    const drag = gesture(editor, fixture);
    const candidate = drag.preview({ 'transform.offsetY': 60 })!;
    expect(footRotationKeyBones(candidate, fixture, 0))
      .toEqual(new Set([leftThigh, leftShin, rightThigh, rightShin]));
    expect(drag.commit()).toBe('committed');
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    const committed = editor.getSnapshot()!.project;
    const clip = layerOf(committed, fixture).animationClip!;
    if (clip.version !== 1) throw new Error('Expected Clip v1');
    const hasKey = (boneId: string, property: string) => clip.tracks.some((track) =>
      track.target.kind === 'character-bone' &&
      track.target.boneId === boneId &&
      track.property === property &&
      track.keys.some(({ timeMs }) => timeMs === 0));
    expect(hasKey(pelvis, 'transform.offsetY')).toBe(true);
    for (const boneId of [leftThigh, leftShin, rightThigh, rightShin]) {
      expect(hasKey(boneId, 'transform.rotationDeg')).toBe(true);
    }
    // The authored lock targets, the half weight and the honest residual stay intact.
    expect(layerOf(committed, fixture).endEffectorLocks!.map((lock) => lock.target))
      .toEqual([targets.get(leftFoot)!, targets.get(rightFoot)!]);
    expect(layerOf(committed, fixture).endEffectorLocks!.map((lock) => lock.weight))
      .toEqual([0.5, 0.5]);
    expect((sample(committed, fixture, 0).residuals ?? []).length).toBeGreaterThan(0);
  });

  it('keeps the explicit solve command writing keys for an unchanged authored pose', () => {
    const { fixture, editor } = setupResidual();
    const project = editor.getSnapshot()!.project;
    const solved = lockService().solveAtFrame(project, {
      shotId: fixture.shotId,
      layerId: fixture.layerId,
      timeMs: 0,
    });
    expect(solved).not.toBe(project);
    expect(footRotationKeyBones(solved, fixture, 0))
      .toEqual(new Set([leftThigh, leftShin, rightThigh, rightShin]));
    expect(editor.getSnapshot()!.project).toBe(project);
    // The Inspector record command keeps that deliberate solve even when the
    // authored pose is unchanged; the Canvas gesture seam (no option) does not.
    const address = { shotId: fixture.shotId, layerId: fixture.layerId, boneId: pelvis, timeMs: 0 };
    const recorded = lockService().applyBonePoseWithLocks(
      project,
      address,
      { 'transform.offsetY': 0 },
      { solveUnchangedPose: true },
    );
    expect(recorded).not.toBe(project);
    expect(footRotationKeyBones(recorded, fixture, 0))
      .toEqual(new Set([leftThigh, leftShin, rightThigh, rightShin]));
    expect(lockService().applyBonePoseWithLocks(project, address, {
      'transform.offsetY': 0,
    })).toBe(project);
  });
});
