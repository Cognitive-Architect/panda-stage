import { describe, expect, it } from 'vitest';
import {
  CharacterBoneService,
  LayerMotionService,
  LayerService,
  ProjectSchema,
  characterBoneAllowsPoseTranslation,
  characterBoneCompositeKeyEasing,
  characterBoneCompositeKeyTimes,
  characterBonePoseValues,
  characterBoneRotationLimits,
  clampCharacterBonePoseRotation,
  evaluateShotAtTime,
  hasAuthoredCharacterBoneMotion,
  hasCharacterBoneCompositeKeyOutgoingInterval,
  migrateProject,
  readCharacterBoneAuthoredKeyValues,
  setLayerDepth,
  type CharacterBone,
  type Project,
} from '../../src/domain';
import { adaptiveCharacterOf, buildBoneFixture, withBones, withClip } from '../helpers/boneTreeFixtures';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';

const BONE_ROOT = '00000000-0000-4000-8000-000000000301';
const BONE_CHILD = '00000000-0000-4000-8000-000000000302';
const BONE_LEAF = '00000000-0000-4000-8000-000000000303';

function rootBone(partId?: string): CharacterBone {
  return {
    id: BONE_ROOT,
    name: '躯干',
    parentBoneId: null,
    ...(partId ? { partId } : {}),
    restLocal: { x: 320, y: 320, rotationDeg: 0 },
  };
}

function childBone(partId?: string): CharacterBone {
  return {
    id: BONE_CHILD,
    name: '上臂',
    parentBoneId: BONE_ROOT,
    ...(partId ? { partId } : {}),
    restLocal: { x: 120, y: 0, rotationDeg: 0 },
    length: 80,
    minDeg: -140,
    maxDeg: 140,
  };
}

function leafBone(): CharacterBone {
  return {
    id: BONE_LEAF,
    name: '前臂',
    parentBoneId: BONE_CHILD,
    restLocal: { x: 80, y: 0, rotationDeg: 0 },
  };
}

interface BoneFixture {
  project: Project;
  characterId: string;
  layerId: string;
  shotId: string;
  partIds: readonly string[];
}

function fixture(bones: (partIds: readonly string[]) => readonly CharacterBone[] = (partIds) => [
  rootBone(partIds[0]),
  childBone(partIds[1]),
  leafBone(),
]): BoneFixture {
  const base = buildBoneFixture(3);
  const withTree = withBones(base.project, base.characterId, bones(base.partIds));
  return {
    project: withClip(withTree, base.shotId, base.layerId),
    characterId: base.characterId,
    layerId: base.layerId,
    shotId: base.shotId,
    partIds: base.partIds,
  };
}

function layerOf(project: Project, layerId: string) {
  const layer = project.shots[0]!.layers.find((candidate) => candidate.id === layerId);
  if (!layer) throw new Error('Expected a fixture Layer.');
  return layer;
}

const service = new CharacterBoneService();

function key(
  fixtureInput: BoneFixture,
  boneId: string,
  timeMs: number,
  changes: Parameters<CharacterBoneService['applyBonePose']>[2],
): Project {
  return service.applyBonePose(fixtureInput.project, {
    shotId: fixtureInput.shotId,
    layerId: fixtureInput.layerId,
    boneId,
    timeMs,
  }, changes);
}

describe('character bone pose rotation limits (shared with Inspector)', () => {
  it('resolves limits only for Bones that author both min and max', () => {
    expect(characterBoneRotationLimits(rootBone())).toBeNull();
    expect(characterBoneRotationLimits(childBone())).toEqual({ minDeg: -140, maxDeg: 140 });
    expect(characterBoneRotationLimits({ ...childBone(), maxDeg: undefined })).toBeNull();
  });

  it('clamps authored rotation inside the Bone limits and leaves unlimited Bones untouched', () => {
    const child = childBone();
    expect(clampCharacterBonePoseRotation(child, 200)).toBe(140);
    expect(clampCharacterBonePoseRotation(child, -200)).toBe(-140);
    expect(clampCharacterBonePoseRotation(child, 45)).toBe(45);
    expect(clampCharacterBonePoseRotation(rootBone(), 900)).toBe(900);
  });

  it('clamps applyBonePose rotation through the same rule, and only for the limited Bone', () => {
    const input = fixture();
    const clamped = key(input, BONE_CHILD, 500, { 'transform.rotationDeg': 250 });
    expect(characterBonePoseValues(clamped, {
      shotId: input.shotId,
      layerId: input.layerId,
      boneId: BONE_CHILD,
      timeMs: 500,
    })['transform.rotationDeg']).toBe(140);
    const unlimited = key(input, BONE_ROOT, 500, { 'transform.rotationDeg': 250 });
    expect(characterBonePoseValues(unlimited, {
      shotId: input.shotId,
      layerId: input.layerId,
      boneId: BONE_ROOT,
      timeMs: 500,
    })['transform.rotationDeg']).toBe(250);
  });

  it('allows pose translation on the root Bone and on inheritRotation=false Bones only', () => {
    expect(characterBoneAllowsPoseTranslation(rootBone())).toBe(true);
    expect(characterBoneAllowsPoseTranslation(childBone())).toBe(false);
    expect(characterBoneAllowsPoseTranslation({ ...childBone(), inheritRotation: false })).toBe(true);
  });
});

describe('character bone composite key authoring', () => {
  it('aggregates composite key times, authored values, outgoing intervals and easing per Bone', () => {
    const input = fixture();
    let project = key(input, BONE_ROOT, 0, { 'transform.rotationDeg': 10 });
    project = service.applyBonePose(project, {
      shotId: input.shotId, layerId: input.layerId, boneId: BONE_ROOT, timeMs: 500,
    }, { 'transform.rotationDeg': 35 });
    project = service.applyBonePose(project, {
      shotId: input.shotId, layerId: input.layerId, boneId: BONE_ROOT, timeMs: 1000,
    }, { 'transform.rotationDeg': 0, 'transform.offsetX': 24 });
    const layer = layerOf(project, input.layerId);

    expect(characterBoneCompositeKeyTimes(layer, BONE_ROOT)).toEqual([0, 500, 1000]);
    expect(characterBoneCompositeKeyTimes(layer, BONE_CHILD)).toEqual([]);
    expect(readCharacterBoneAuthoredKeyValues(layer, BONE_ROOT, 1000)).toMatchObject({
      'transform.rotationDeg': 0,
      'transform.offsetX': 24,
    });
    expect(hasCharacterBoneCompositeKeyOutgoingInterval(layer, BONE_ROOT, 500)).toBe(true);
    expect(hasCharacterBoneCompositeKeyOutgoingInterval(layer, BONE_ROOT, 1000)).toBe(false);

    const eased = service.setBoneKeyEasing(project, {
      shotId: input.shotId,
      layerId: input.layerId,
      boneId: BONE_ROOT,
      timeMs: 500,
      interpolationToNext: 'ease-in-out',
    });
    expect(characterBoneCompositeKeyEasing(layerOf(eased, input.layerId), BONE_ROOT, 500))
      .toBe('ease-in-out');
    expect(() => service.setBoneKeyEasing(project, {
      shotId: input.shotId,
      layerId: input.layerId,
      boneId: BONE_ROOT,
      timeMs: 1000,
      interpolationToNext: 'ease-in-out',
    })).toThrow(/没有可设置插值|找不到/);
  });

  it('retimes a single Bone key atomically and rejects collisions with unselected keys', () => {
    const input = fixture();
    let project = key(input, BONE_ROOT, 0, { 'transform.rotationDeg': 10 });
    project = service.applyBonePose(project, {
      shotId: input.shotId, layerId: input.layerId, boneId: BONE_ROOT, timeMs: 500,
    }, { 'transform.rotationDeg': 35 });
    project = service.applyBonePose(project, {
      shotId: input.shotId, layerId: input.layerId, boneId: BONE_ROOT, timeMs: 1000,
    }, { 'transform.rotationDeg': 60 });

    const moved = service.retimeBoneKey(project, {
      shotId: input.shotId,
      layerId: input.layerId,
      boneId: BONE_ROOT,
      fromTimeMs: 500,
      toTimeMs: 750,
    });
    expect(characterBoneCompositeKeyTimes(layerOf(moved, input.layerId), BONE_ROOT))
      .toEqual([0, 750, 1000]);
    expect(() => service.retimeBoneKey(project, {
      shotId: input.shotId,
      layerId: input.layerId,
      boneId: BONE_ROOT,
      fromTimeMs: 500,
      toTimeMs: 1000,
    })).toThrow(/已存在/);
    expect(() => service.retimeBoneKey(project, {
      shotId: input.shotId,
      layerId: input.layerId,
      boneId: BONE_ROOT,
      fromTimeMs: 0,
      toTimeMs: 250,
    })).toThrow(/0/);
  });

  it('batch retimes selected Bone keys once and validates the whole set', () => {
    const input = fixture();
    let project = key(input, BONE_ROOT, 0, { 'transform.rotationDeg': 10 });
    project = service.applyBonePose(project, {
      shotId: input.shotId, layerId: input.layerId, boneId: BONE_ROOT, timeMs: 500,
    }, { 'transform.rotationDeg': 35 });
    project = service.applyBonePose(project, {
      shotId: input.shotId, layerId: input.layerId, boneId: BONE_ROOT, timeMs: 1000,
    }, { 'transform.rotationDeg': 60 });

    const moved = service.retimeBoneKeys(project, {
      shotId: input.shotId,
      layerId: input.layerId,
      boneId: BONE_ROOT,
      fromTimesMs: [500, 1000],
      deltaFrames: 6,
    });
    expect(characterBoneCompositeKeyTimes(layerOf(moved, input.layerId), BONE_ROOT))
      .toEqual([0, 750, 1250]);
    expect(() => service.retimeBoneKeys(project, {
      shotId: input.shotId,
      layerId: input.layerId,
      boneId: BONE_ROOT,
      fromTimesMs: [500, 1000],
      deltaFrames: -12,
    })).toThrow();
  });

  it('pastes an authored Bone pose snapshot onto the target frame as one Project update', () => {
    const input = fixture();
    // Use a frozen pivot different from the current part bounds.
    layerOf(input.project, input.layerId).shotMotion!.adaptiveBasis!.parts[0]!.pivot.x += 12;
    let project = key(input, BONE_ROOT, 0, { 'transform.rotationDeg': 10 });
    project = service.applyBonePose(project, {
      shotId: input.shotId, layerId: input.layerId, boneId: BONE_ROOT, timeMs: 500,
    }, {
      'transform.rotationDeg': 35,
      'transform.offsetX': 12,
      'transform.offsetY': -6,
      'transform.scaleX': 1.25,
      'transform.scaleY': 1.25,
    });
    const layer = layerOf(project, input.layerId);
    const source = readCharacterBoneAuthoredKeyValues(layer, BONE_ROOT, 500)!;
    const pasted = service.pasteBonePose(project, {
      shotId: input.shotId,
      layerId: input.layerId,
      boneId: BONE_ROOT,
      targetTimeMs: 1000,
      pose: {
        'transform.offsetX': source['transform.offsetX'] ?? 0,
        'transform.offsetY': source['transform.offsetY'] ?? 0,
        'transform.rotationDeg': source['transform.rotationDeg'] ?? 0,
        'transform.scaleX': source['transform.scaleX'] ?? 1,
        'transform.scaleY': source['transform.scaleY'] ?? 1,
      },
    });
    expect(characterBoneCompositeKeyTimes(layerOf(pasted, input.layerId), BONE_ROOT))
      .toEqual([0, 500, 1000]);
    expect(characterBonePoseValues(pasted, {
      shotId: input.shotId, layerId: input.layerId, boneId: BONE_ROOT, timeMs: 1000,
    })).toMatchObject({
      'transform.rotationDeg': 35,
      'transform.offsetX': 12,
      'transform.offsetY': -6,
      'transform.scaleX': 1.25,
      'transform.scaleY': 1.25,
    });
    expect(layerOf(pasted, input.layerId).shotMotion).not.toBe(
      layerOf(project, input.layerId).shotMotion,
    );
    expect(layerOf(pasted, input.layerId).shotMotion?.adaptiveBasis).toEqual(layer.shotMotion?.adaptiveBasis);
  });

  it('pastes a Bone pose on a root-only Character without changing its root motion', () => {
    const base = buildBoneFixture(3);
    const { characterId, layerId, shotId, partIds } = base;
    const address = { shotId, layerId };
    const motion = new LayerMotionService();
    const rig = withBones(base.project, characterId, [rootBone(partIds[0])]);
    const layered = setLayerDepth(rig, shotId, layerId, 25);
    const moved = motion.applyTransform(layered, { ...address, timeMs: 500, autoKey: true }, { x: 750 });
    const project = motion.setKeyEasing(moved, { ...address, timeMs: 0 }, 'ease-in-out');
    const rootOnly = layerOf(project, layerId).shotMotion!;
    expect(rootOnly.adaptiveBasis).toBeUndefined();
    expect(rootOnly.tracks).toHaveLength(1);
    expect(rootOnly.tracks[0]!.keys[0]!.interpolationToNext).toBe('ease-in-out');

    const pasted = service.pasteBonePose(project, {
      ...address, boneId: BONE_ROOT, targetTimeMs: 750,
      pose: {
        'transform.offsetX': 0,
        'transform.offsetY': 0,
        'transform.rotationDeg': 35,
        'transform.scaleX': 1,
        'transform.scaleY': 1,
      },
    });
    const pastedMotion = layerOf(pasted, layerId).shotMotion!;
    expect(pastedMotion.adaptiveBasis?.parts.map(({ target }) => target.partId)).toEqual(partIds);
    expect(pastedMotion.tracks.filter(({ target }) => target.kind === 'layer')).toEqual(rootOnly.tracks);
    expect(characterBoneCompositeKeyTimes(layerOf(pasted, layerId), BONE_ROOT)).toEqual([0, 750]);
    const before = evaluateShotAtTime(project.shots[0]!, 750, project).layers.find(({ id }) => id === layerId)!;
    const after = evaluateShotAtTime(pasted.shots[0]!, 750, pasted).layers.find(({ id }) => id === layerId)!;
    expect(after.x).toBe(before.x);
    expect(after.characterBonePose?.find(({ boneId }) => boneId === BONE_ROOT)?.values.rotationDeg).toBe(35);
  });

  it('clamps a pasted pose to the current authored FK limits without rewriting old keys', () => {
    const input = fixture();
    // The 90° pose was authored while the limit was still [-140, 140].
    let project = key(input, BONE_CHILD, 0, { 'transform.rotationDeg': 90 });
    // Tightening the authored limit afterwards must apply to the future paste.
    project = service.updateBone(project, input.characterId, BONE_CHILD, { maxDeg: 45 });
    const source = readCharacterBoneAuthoredKeyValues(layerOf(project, input.layerId), BONE_CHILD, 0)!;
    const copiedPose = {
      'transform.offsetX': source['transform.offsetX'] ?? 0,
      'transform.offsetY': source['transform.offsetY'] ?? 0,
      'transform.rotationDeg': source['transform.rotationDeg'] ?? 0,
      'transform.scaleX': source['transform.scaleX'] ?? 1,
      'transform.scaleY': source['transform.scaleY'] ?? 1,
    };
    expect(copiedPose['transform.rotationDeg']).toBe(90);
    const pasted = service.pasteBonePose(project, {
      shotId: input.shotId,
      layerId: input.layerId,
      boneId: BONE_CHILD,
      targetTimeMs: 500,
      pose: copiedPose,
    });
    expect(pasted).not.toBe(project);
    // The pasted frame follows the current Bone definition, not the copied 90°.
    expect(characterBonePoseValues(pasted, {
      shotId: input.shotId, layerId: input.layerId, boneId: BONE_CHILD, timeMs: 500,
    })['transform.rotationDeg']).toBe(45);
    // The old key is history: pasting never rewrites the 0 ms authored 90°.
    expect(readCharacterBoneAuthoredKeyValues(layerOf(pasted, input.layerId), BONE_CHILD, 0))
      .toMatchObject({ 'transform.rotationDeg': 90 });
    // Other Bones gain no copied track, and the Schema is untouched.
    expect(layerOf(pasted, input.layerId).shotMotion!.tracks.some((track) =>
      track.target.kind === 'character-bone' && track.target.boneId === BONE_ROOT)).toBe(false);
    expect(ProjectSchema.parse(JSON.parse(JSON.stringify(pasted)))).toEqual(pasted);
    // The shared formal evaluation and the Bone track agree at the pasted frame.
    const shot = pasted.shots.find(({ id }) => id === input.shotId)!;
    const evaluatedChild = evaluateShotAtTime(shot, 500, pasted).layers
      .find(({ id }) => id === input.layerId)!.characterBonePose!
      .find(({ boneId }) => boneId === BONE_CHILD)!;
    expect(evaluatedChild.values.rotationDeg).toBe(45);
    // An unlimited Bone still accepts the very same copied 90° pose.
    const rootPasted = service.pasteBonePose(project, {
      shotId: input.shotId,
      layerId: input.layerId,
      boneId: BONE_ROOT,
      targetTimeMs: 500,
      pose: { ...copiedPose, 'transform.rotationDeg': 90 },
    });
    expect(characterBonePoseValues(rootPasted, {
      shotId: input.shotId, layerId: input.layerId, boneId: BONE_ROOT, timeMs: 500,
    })['transform.rotationDeg']).toBe(90);
    // One paste is one Project update, so the caller records exactly one Undo.
    const editor = new EditorProjectStore();
    editor.open('D:/test-paste-bone-limit', project);
    editor.updateProject(pasted, '粘贴骨骼姿势');
    expect(editor.history.getSnapshot().undoCount).toBe(1);
  });

  it('marks a Bone as authored only after non-neutral keys exist', () => {
    const input = fixture();
    expect(hasAuthoredCharacterBoneMotion(layerOf(input.project, input.layerId), BONE_ROOT)).toBe(false);
    const keyed = key(input, BONE_ROOT, 0, { 'transform.rotationDeg': 0 });
    expect(hasAuthoredCharacterBoneMotion(layerOf(keyed, input.layerId), BONE_ROOT)).toBe(false);
    const posed = key(input, BONE_ROOT, 0, { 'transform.rotationDeg': 30 });
    expect(hasAuthoredCharacterBoneMotion(layerOf(posed, input.layerId), BONE_ROOT)).toBe(true);
  });
});

describe('character bone pose persistence and formal evaluation', () => {
  it('round-trips through migrateProject and evaluates the same parent-following FK after reopen and seek', () => {
    const input = fixture();
    let project = key(input, BONE_ROOT, 0, { 'transform.rotationDeg': 0 });
    project = service.applyBonePose(project, {
      shotId: input.shotId, layerId: input.layerId, boneId: BONE_ROOT, timeMs: 1000,
    }, { 'transform.rotationDeg': 90 });
    project = service.applyBonePose(project, {
      shotId: input.shotId, layerId: input.layerId, boneId: BONE_CHILD, timeMs: 1000,
    }, { 'transform.rotationDeg': 45 });

    const reopened = migrateProject(JSON.parse(JSON.stringify(project)));
    expect(ProjectSchema.parse(reopened)).toEqual(reopened);
    const layer = layerOf(reopened, input.layerId);
    expect(characterBoneCompositeKeyTimes(layer, BONE_ROOT)).toEqual([0, 1000]);

    const atZero = evaluateShotAtTime(reopened.shots[0]!, 0, reopened)
      .layers.find(({ id }) => id === input.layerId)!.characterBonePose!;
    const atEnd = evaluateShotAtTime(reopened.shots[0]!, 1000, reopened)
      .layers.find(({ id }) => id === input.layerId)!.characterBonePose!;
    const rootEnd = atEnd.find(({ boneId }) => boneId === BONE_ROOT)!;
    const childEnd = atEnd.find(({ boneId }) => boneId === BONE_CHILD)!;
    expect(rootEnd.values.rotationDeg).toBe(90);
    expect(childEnd.values.rotationDeg).toBe(45);
    // Parent rotation follows into the child's world matrix: 90° + 45° = 135°.
    expect(childEnd.world.a).toBeCloseTo(-Math.SQRT1_2, 6);
    expect(childEnd.world.b).toBeCloseTo(Math.SQRT1_2, 6);
    // At 0 ms every Bone stays exactly at rest.
    for (const pose of atZero) {
      expect(pose.delta).toEqual({ a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 });
    }
  });

  it('keeps two Layers of the same Character isolated by layerId', () => {
    const input = fixture();
    const second = new LayerService().createFromAdaptiveCharacter(
      input.project,
      input.shotId,
      input.characterId,
      { x: 960, y: 540 },
    );
    const withSecondLayer = ProjectSchema.parse(second.project);
    const secondLayerId = second.layer.id;
    const posed = service.applyBonePose(withSecondLayer, {
      shotId: input.shotId, layerId: input.layerId, boneId: BONE_ROOT, timeMs: 500,
    }, { 'transform.rotationDeg': 60 });

    const evaluated = evaluateShotAtTime(posed.shots[0]!, 500, posed);
    const poseOf = (layerId: string) =>
      evaluated.layers.find(({ id }) => id === layerId)!.characterBonePose!
        .find(({ boneId }) => boneId === BONE_ROOT)!;
    expect(poseOf(input.layerId).values.rotationDeg).toBe(60);
    // The second instance authors no Bone keys: FK is absent, so it stays at rest.
    expect(evaluated.layers.find(({ id }) => id === secondLayerId)!.characterBonePose)
      .toBeUndefined();
    expect(characterBoneCompositeKeyTimes(layerOf(posed, secondLayerId), BONE_ROOT)).toEqual([]);
  });

  it('degrades locally for a Character without Bones and for an invalid tree', () => {
    const { project, shotId, layerId } = buildBoneFixture(2);
    const evaluated = evaluateShotAtTime(project.shots[0]!, 0, project)
      .layers.find(({ id }) => id === layerId)!;
    expect(evaluated.characterBonePose).toBeUndefined();
    expect(() => characterBonePoseValues(project, { shotId, layerId, boneId: BONE_ROOT, timeMs: 0 }))
      .toThrow();
    const tree = adaptiveCharacterOf(project, project.characters.at(-1)!.id);
    expect(tree.bones).toBeUndefined();
  });
});
