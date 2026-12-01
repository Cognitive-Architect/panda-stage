import { describe, expect, it } from 'vitest';
import {
  CharacterBoneService,
  CharacterService,
  LayerService,
  ProjectSchema,
  characterBoneMotionMappingWarnings,
  evaluateShotAtTime,
  planMappedCharacterBoneMotion,
  suggestCharacterBoneMotionMapping,
  type AdaptivePartsCharacter,
  type CharacterBoneMotionMappingRule,
  type LayeredCharacterAction,
  type Project,
} from '../../src/domain';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { IDS, buildProject } from './domain/testProject';

const SOURCE_ROOT = '79000000-0000-4000-8000-000000000000';
const SOURCE_ARM = '79000000-0000-4000-8000-000000000001';
const TARGET_ROOT = '79000000-0000-4000-8000-000000000010';
const TARGET_ARM = '79000000-0000-4000-8000-000000000011';
const TARGET_MIRROR_ARM = '79000000-0000-4000-8000-000000000012';
const SOURCE_FORE = '79000000-0000-4000-8000-000000000002';
const TARGET_FORE = '79000000-0000-4000-8000-000000000013';
const ACTION = '79000000-0000-4000-8000-0000000000a1';

interface RetargetRig {
  project: Project;
  sourceId: string;
  targetId: string;
  targetLayerId: string;
  sourceAction: LayeredCharacterAction;
}

function partsSlice() {
  return adaptivePartsFixture(IDS.assetChar).slice(0, 2).map((part, index) => ({
    ...part,
    restTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
    sourceRestTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
  }));
}

function adaptive(project: Project, id: string): AdaptivePartsCharacter {
  const found = project.characters.find((candidate) => candidate.id === id);
  if (!found || found.mode !== 'adaptive-parts') throw new Error(`Missing adaptive character ${id}.`);
  return found;
}

/** Source arm rests at +90°; the target arm rests at 0° and is twice as long. */
function retargetRig(): RetargetRig {
  const parts = partsSlice();
  let project = new CharacterService({ createId: () => '79000000-0000-4000-8000-00000000c001' })
    .createAdaptiveParts(buildProject(), { name: '源角色', parts });
  const sourceId = project.characters.at(-1)!.id;
  // The source root rests at +90°, so its child's parent space is rotated: a
  // horizontal offset there travels along world +Y.
  let bones = new CharacterBoneService({ createId: () => SOURCE_ROOT }).createBone(project, sourceId, {
    parentBoneId: null, name: 'root', restLocal: { x: 0, y: 0, rotationDeg: 90 }, length: 5,
  });
  bones = new CharacterBoneService({ createId: () => SOURCE_ARM }).createBone(bones, sourceId, {
    parentBoneId: SOURCE_ROOT, partId: parts[0]!.partId, name: 'upperArm.L',
    restLocal: { x: 0, y: 0, rotationDeg: 0 }, length: 50,
  });
  project = new CharacterBoneService({ createId: () => SOURCE_FORE }).createBone(bones, sourceId, {
    parentBoneId: SOURCE_ARM, partId: parts[1]!.partId, name: 'forearm.L',
    restLocal: { x: 50, y: 0, rotationDeg: 0 }, length: 40,
  });
  const targetParts = parts.map((part, index) => ({
    ...part,
    partId: `79b00000-0000-4000-8000-00000000000${index}`,
    restTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 90, ty: 0 },
    sourceRestTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 90, ty: 0 },
  }));
  const targetCreated = new CharacterService({ createId: () => '79000000-0000-4000-8000-00000000c002' })
    .createAdaptiveParts(project, { name: '目标角色', parts: targetParts });
  project = targetCreated;
  const targetId = project.characters.at(-1)!.id;
  project = new CharacterBoneService({ createId: () => TARGET_ROOT }).createBone(project, targetId, {
    parentBoneId: null, name: 'root', restLocal: { x: 0, y: 0, rotationDeg: 0 }, length: 5,
  });
  project = new CharacterBoneService({ createId: () => TARGET_ARM }).createBone(project, targetId, {
    parentBoneId: TARGET_ROOT, partId: targetParts[0]!.partId, name: 'upperArm.L',
    restLocal: { x: 0, y: 0, rotationDeg: 0 }, length: 100,
  });
  project = new CharacterBoneService({ createId: () => TARGET_MIRROR_ARM }).createBone(project, targetId, {
    parentBoneId: TARGET_ROOT, partId: targetParts[1]!.partId, name: 'upperArm.R',
    restLocal: { x: 0, y: 0, rotationDeg: 0 }, length: 100,
  });
  project = new CharacterBoneService({ createId: () => TARGET_FORE }).createBone(project, targetId, {
    parentBoneId: TARGET_ARM, name: 'forearm.L',
    restLocal: { x: 100, y: 0, rotationDeg: 0 }, length: 80,
  });
  const sourceAction: LayeredCharacterAction = {
    id: ACTION, name: '挥手', kind: 'layered', tracks: [],
    boneTracks: [
      {
        boneId: SOURCE_ARM,
        property: 'transform.rotationDeg',
        keys: [0, 1000].map((timeMs) => ({
          timeMs, value: timeMs === 0 ? 0 : 60, interpolationToNext: 'linear' as const,
        })),
      },
      {
        boneId: SOURCE_ARM,
        property: 'transform.offsetX',
        keys: [0, 1000].map((timeMs) => ({
          timeMs, value: timeMs === 0 ? 0 : 10, interpolationToNext: 'linear' as const,
        })),
      },
      {
        boneId: SOURCE_ARM,
        property: 'transform.offsetY',
        keys: [0, 1000].map((timeMs) => ({
          timeMs, value: 0, interpolationToNext: 'linear' as const,
        })),
      },
      {
        boneId: SOURCE_FORE,
        property: 'transform.rotationDeg',
        keys: [0, 1000].map((timeMs) => ({
          timeMs, value: timeMs === 0 ? 0 : 30, interpolationToNext: 'linear' as const,
        })),
      },
    ],
  };
  project = ProjectSchema.parse({
    ...project,
    characters: project.characters.map((entry) => entry.id !== sourceId ? entry : {
      ...entry, actions: [sourceAction],
    }),
  });
  const layer = new LayerService().createFromAdaptiveCharacter(project, IDS.shot, targetId, { x: 800, y: 400 });
  return {
    project: layer.project, sourceId, targetId, targetLayerId: layer.layer.id, sourceAction,
  };
}

function targetBoneTrack(
  project: Project,
  targetId: string,
  actionId: string,
  boneId: string,
  property: string,
) {
  return adaptive(project, targetId).actions!
    .find((candidate): candidate is LayeredCharacterAction =>
      'kind' in candidate && candidate.id === actionId)!
    .boneTracks!.find((track) => track.boneId === boneId && track.property === property);
}

function targetBoneRotation(project: Project, layerId: string, boneId: string, timeMs: number): number {
  const evaluated = evaluateShotAtTime(project.shots[0]!, timeMs, project)
    .layers.find((layer) => layer.id === layerId)!;
  const pose = evaluated.characterBonePose?.find((entry) => entry.boneId === boneId);
  if (!pose) return Number.NaN;
  return Math.atan2(pose.delta.b, pose.delta.a) * 180 / Math.PI;
}

function rule(overrides: Partial<CharacterBoneMotionMappingRule> = {}): CharacterBoneMotionMappingRule {
  return {
    sourceBoneId: SOURCE_ARM,
    targetBoneId: TARGET_ARM,
    mirror: false,
    translationScale: 1,
    translationScaleMode: 'auto-proportion',
    properties: ['transform.offsetX', 'transform.offsetY', 'transform.rotationDeg', 'transform.scaleX', 'transform.scaleY'],
    ...overrides,
  };
}

describe('cross-skeleton Bone retarget (#1535)', () => {
  it('suggests the semantic Bone pairing and records why each pair exists', () => {
    const rig = retargetRig();
    const suggestion = suggestCharacterBoneMotionMapping(
      adaptive(rig.project, rig.sourceId), rig.sourceAction, adaptive(rig.project, rig.targetId),
    );
    expect(suggestion.rules).toHaveLength(2);
    expect(suggestion.rules[0]).toMatchObject({
      sourceBoneId: SOURCE_ARM,
      targetBoneId: TARGET_ARM,
      semanticRole: 'upperArm.L',
      translationScaleMode: 'auto-proportion',
    });
    expect(suggestion.rules[1]).toMatchObject({
      sourceBoneId: SOURCE_FORE,
      targetBoneId: TARGET_FORE,
      semanticRole: 'lowerArm.L',
    });
    expect(suggestion.ambiguousSlots).toEqual([]);
    // Mirroring pairs the opposite side without touching the source.
    const mirrored = suggestCharacterBoneMotionMapping(
      adaptive(rig.project, rig.sourceId), rig.sourceAction, adaptive(rig.project, rig.targetId),
      { mirror: true },
    );
    expect(mirrored.rules[0]).toMatchObject({ targetBoneId: TARGET_MIRROR_ARM, mirror: true });
    // The target has no right forearm, so that pair stays unselected.
    expect(mirrored.rules[1]?.targetBoneId).toBeUndefined();
  });

  it('transfers the relative rotation and converts the translation through both rest parents', () => {
    const rig = retargetRig();
    const planned = planMappedCharacterBoneMotion(
      rig.project, IDS.shot, rig.targetLayerId, 0, 1000,
      {
        sourceCharacterId: rig.sourceId, sourceActionId: ACTION,
        boneRules: [rule(), rule({ sourceBoneId: SOURCE_FORE, targetBoneId: TARGET_FORE })],
      },
      () => '79000000-0000-4000-8000-0000000000f1',
    );
    expect(planned.missingSourceBoneIds).toEqual([]);
    // The forearm pair keeps its own relative rotation on the longer target.
    expect(targetBoneTrack(planned.project, rig.targetId, planned.actionId, TARGET_FORE, 'transform.rotationDeg')!
      .keys.map((key) => key.value + 0)).toEqual([0, 30]);
    const rotation = targetBoneTrack(planned.project, rig.targetId, planned.actionId, TARGET_ARM, 'transform.rotationDeg')!;
    expect(rotation.keys.map((key) => key.value + 0)).toEqual([0, 60]);
    // Source parent rests at +90°, so a +10 X offset travels along world +Y; the
    // target parent rests at 0° and the target Bone is twice as long.
    const offsetX = targetBoneTrack(planned.project, rig.targetId, planned.actionId, TARGET_ARM, 'transform.offsetX')!;
    const offsetY = targetBoneTrack(planned.project, rig.targetId, planned.actionId, TARGET_ARM, 'transform.offsetY')!;
    expect(offsetX.keys.at(-1)!.value).toBeCloseTo(0, 6);
    expect(offsetY.keys.at(-1)!.value).toBeCloseTo(20, 6);
    // The retargeted action plays through the formal FK on the target Layer.
    expect(targetBoneRotation(planned.project, rig.targetLayerId, TARGET_ARM, 500)).toBeCloseTo(30, 3);
    // The source definition and its action are untouched.
    expect(adaptive(planned.project, rig.sourceId).actions![0]).toEqual(rig.sourceAction);
  });

  it('mirrors the rotation sign and keeps the mirrored side addressable', () => {
    const rig = retargetRig();
    const planned = planMappedCharacterBoneMotion(
      rig.project, IDS.shot, rig.targetLayerId, 0, 1000,
      {
        sourceCharacterId: rig.sourceId, sourceActionId: ACTION,
        boneRules: [rule({ targetBoneId: TARGET_MIRROR_ARM, mirror: true })],
      },
      () => '79000000-0000-4000-8000-0000000000f2',
    );
    const rotation = targetBoneTrack(
      planned.project, rig.targetId, planned.actionId, TARGET_MIRROR_ARM, 'transform.rotationDeg',
    )!;
    expect(rotation.keys.map((key) => key.value + 0)).toEqual([0, -60]);
    expect(targetBoneRotation(planned.project, rig.targetLayerId, TARGET_MIRROR_ARM, 500))
      .toBeCloseTo(-30, 3);
  });

  it('reports missing, duplicated and mistyped Bones without blocking the valid pairs', () => {
    const rig = retargetRig();
    const source = adaptive(rig.project, rig.sourceId);
    const target = adaptive(rig.project, rig.targetId);
    // An unmapped Bone is not a warning; it is reported as a skipped source.
    expect(characterBoneMotionMappingWarnings(source, target, [
      rule({ targetBoneId: undefined }),
    ])).toEqual([]);
    // A target Bone that no longer exists is reported.
    const missing = characterBoneMotionMappingWarnings(source, target, [
      rule({ targetBoneId: '79000000-0000-4000-8000-00000000dead' }),
    ]);
    expect(missing).toHaveLength(1);
    expect(missing[0]!.reason).toContain('目标角色已没有该骨骼');
    // Duplicate target and cross-semantic pairing are reported.
    const withDuplicate = characterBoneMotionMappingWarnings(source, target, [
      rule(),
      rule({ sourceBoneId: TARGET_ROOT, targetBoneId: TARGET_ARM }),
    ]);
    expect(withDuplicate.length).toBeGreaterThan(0);
    // An unmapped Bone keeps the target pose and is reported as missing while
    // the mapped pair still lands.
    const partial = planMappedCharacterBoneMotion(
      rig.project, IDS.shot, rig.targetLayerId, 0, 1000,
      {
        sourceCharacterId: rig.sourceId, sourceActionId: ACTION,
        boneRules: [rule(), rule({ sourceBoneId: SOURCE_FORE, targetBoneId: undefined })],
      },
      () => '79000000-0000-4000-8000-0000000000f3',
    );
    expect(partial.missingSourceBoneIds).toEqual([SOURCE_FORE]);
    expect(targetBoneTrack(partial.project, rig.targetId, partial.actionId, TARGET_ARM, 'transform.rotationDeg'))
      .toBeDefined();
    // A plan with no target at all is refused before writing anything.
    expect(() => planMappedCharacterBoneMotion(
      rig.project, IDS.shot, rig.targetLayerId, 0, 1000,
      {
        sourceCharacterId: rig.sourceId, sourceActionId: ACTION,
        boneRules: [rule({ targetBoneId: undefined })],
      },
    )).toThrow(/至少一根骨骼/);
  });

  it('reuses a saved mapping and keeps the target action editable afterwards', () => {
    const rig = retargetRig();
    const planned = planMappedCharacterBoneMotion(
      rig.project, IDS.shot, rig.targetLayerId, 0, 1000,
      { sourceCharacterId: rig.sourceId, sourceActionId: ACTION, boneRules: [rule()] },
      () => '79000000-0000-4000-8000-0000000000f4',
    );
    // The mapping is persisted on the target with its Bone rules.
    const saved = adaptive(planned.project, rig.targetId).motionMappings!;
    expect(saved).toHaveLength(1);
    expect(saved[0]!.boneRules?.[0]).toMatchObject({ sourceBoneId: SOURCE_ARM, targetBoneId: TARGET_ARM });
    // Re-planning with the saved rules produces another valid action.
    const again = planMappedCharacterBoneMotion(
      planned.project, IDS.shot, rig.targetLayerId, 0, 1000,
      {
        sourceCharacterId: saved[0]!.sourceCharacterId,
        sourceActionId: saved[0]!.sourceActionId,
        boneRules: saved[0]!.boneRules!,
      },
      () => '79000000-0000-4000-8000-0000000000f5',
    );
    expect(adaptive(again.project, rig.targetId).actions!.length)
      .toBe(adaptive(planned.project, rig.targetId).actions!.length + 1);
    // The generated action is an ordinary editable layered action.
    const generated = adaptive(again.project, rig.targetId).actions!
      .find((candidate): candidate is LayeredCharacterAction =>
        'kind' in candidate && candidate.id === again.actionId)!;
    expect(generated.boneTracks!.every((track) => track.keys[0]!.timeMs === 0)).toBe(true);
    // A JSON round trip keeps everything.
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(again.project)));
    expect(targetBoneRotation(reopened, rig.targetLayerId, TARGET_ARM, 500)).toBeCloseTo(30, 3);
  });

  it('keeps a part-only saved mapping valid without bone rules', () => {
    const rig = retargetRig();
    const partOnly = adaptive(rig.project, rig.targetId).motionMappings ?? [];
    expect(partOnly).toEqual([]);
    const parsed = ProjectSchema.parse({
      ...rig.project,
      characters: rig.project.characters.map((entry) => entry.id !== rig.targetId ? entry : {
        ...entry,
        motionMappings: [{
          sourceCharacterId: rig.sourceId,
          sourceActionId: ACTION,
          generatedActionId: '79000000-0000-4000-8000-0000000000f6',
          rules: [{
            sourcePartId: '79000000-0000-4000-8000-000000000021',
            mirror: false,
            translationScale: 1,
            pivotOffset: { x: 0, y: 0 },
            properties: ['transform.rotationDeg'],
          }],
        }],
      }),
    });
    const saved = adaptive(parsed, rig.targetId).motionMappings![0]!;
    expect(saved.boneRules).toBeUndefined();
    expect(saved.rules).toHaveLength(1);
  });
});
