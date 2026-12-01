import { describe, expect, it } from 'vitest';
import {
  CharacterService,
  CharacterMotionMappingSchema,
  LayerService,
  ProjectSchema,
  characterMotionMappingWarnings,
  characterPartProportionRatio,
  characterSemanticSlotIndex,
  mirrorSemanticSlot,
  planMappedCharacterMotion,
  resolveCharacterSemanticPartSlots,
  suggestCharacterMotionMapping,
  type AdaptivePartsCharacter,
  type CharacterBone,
  type LayeredCharacterAction,
  type Project,
} from '../../src/domain';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { IDS, buildProject } from './domain/testProject';

const ACTION_ID = '74000000-0000-4000-8000-000000000001';

interface Rig {
  project: Project;
  sourceId: string;
  targetId: string;
  layerId: string;
  sourceArmId: string;
  sourceHandId: string;
  targetArmId: string;
  targetHandId: string;
  targetMirrorArmId: string;
  targetMirrorHandId: string;
  action: LayeredCharacterAction;
}

function bone(
  id: string,
  parentBoneId: string | null,
  restLocal: { x: number; y: number; rotationDeg: number },
  partId: string,
  name: string,
  length: number,
): CharacterBone {
  return { id, parentBoneId, restLocal, partId, name, length };
}

function track(partId: string, property: 'transform.offsetX' | 'transform.rotationDeg',
  values: readonly [number, number]) {
  return {
    partId,
    property,
    keys: [0, 1000].map((timeMs, index) => ({
      timeMs,
      value: index === 0 ? 0 : values[1],
      interpolationToNext: 'linear' as const,
    })),
  };
}

/**
 * Two Adaptive Parts Characters that share body semantics but not names, array
 * order or proportions: the source has a 100-unit upper arm and 40-unit hand,
 * the target 200/80 (plus a right side at 150/60).
 */
function retargetRig(): Rig {
  const fixture = adaptivePartsFixture(IDS.assetChar);
  const sourceParts = fixture.slice(0, 2).map((part, index) => ({
    ...part,
    partId: `74000000-0000-4000-8000-00000000010${index}`,
    displayName: index === 0 ? 'Arm_A' : 'Hand_A',
    drawOrder: index,
    restTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 80, ty: 0 },
    sourceRestTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 80, ty: 0 },
  }));
  const created = new CharacterService().createAdaptiveParts(buildProject(), {
    name: '源角色',
    parts: sourceParts,
  });
  const sourceId = created.characters.at(-1)!.id;
  const [sourceArmId, sourceHandId] = sourceParts.map((part) => part.partId) as [string, string];
  let project = ProjectSchema.parse({
    ...created,
    characters: created.characters.map((character) => character.id !== sourceId ? character : {
      ...character,
      bones: [
        bone('74000000-0000-4000-8000-000000000201', null, { x: 0, y: 0, rotationDeg: 0 }, sourceArmId,
          'upper arm L', 100),
        bone('74000000-0000-4000-8000-000000000202', '74000000-0000-4000-8000-000000000201',
          { x: 100, y: 0, rotationDeg: 0 }, sourceHandId, 'hand L', 40),
      ],
    }),
  });
  const targetParts = fixture.slice(2, 4).map((part, index) => ({
    ...part,
    partId: `74000000-0000-4000-8000-00000000030${index}`,
    displayName: `目标部件 ${index + 1}`,
    drawOrder: index,
    restTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 120, ty: 0 },
    sourceRestTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 120, ty: 0 },
  }));
  const mirrorParts = fixture.slice(4, 6).map((part, index) => ({
    ...part,
    partId: `74000000-0000-4000-8000-00000000040${index}`,
    displayName: `镜像部件 ${index + 1}`,
    drawOrder: index + 2,
    restTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 120, ty: 100 },
    sourceRestTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 120, ty: 100 },
  }));
  const targetCreated = new CharacterService().createAdaptiveParts(project, {
    name: '目标角色',
    parts: [...targetParts, ...mirrorParts],
  });
  const targetId = targetCreated.characters.at(-1)!.id;
  const [targetArmId, targetHandId] = targetParts.map((part) => part.partId) as [string, string];
  const [targetMirrorArmId, targetMirrorHandId] = mirrorParts.map((part) => part.partId) as [string, string];
  project = ProjectSchema.parse({
    ...targetCreated,
    characters: targetCreated.characters.map((character) => {
      if (character.id === sourceId) {
        return {
          ...character,
          actions: [{
            id: ACTION_ID,
            name: '挥手',
            kind: 'layered' as const,
            tracks: [track(sourceArmId, 'transform.offsetX', [0, 10]),
              track(sourceHandId, 'transform.rotationDeg', [0, 30])],
          }],
        };
      }
      if (character.id !== targetId) return character;
      return {
        ...character,
        // One skeleton root keeps the tree contract; both arms hang off it.
        bones: [
          {
            id: '74000000-0000-4000-8000-000000000500',
            parentBoneId: null,
            restLocal: { x: 0, y: 0, rotationDeg: 0 },
            name: 'root',
            length: 1,
          } as CharacterBone,
          bone('74000000-0000-4000-8000-000000000501', '74000000-0000-4000-8000-000000000500',
            { x: 0, y: 0, rotationDeg: 0 }, targetArmId, 'upperarm_left', 200),
          bone('74000000-0000-4000-8000-000000000502', '74000000-0000-4000-8000-000000000501',
            { x: 200, y: 0, rotationDeg: 0 }, targetHandId, 'Hand_L', 80),
          bone('74000000-0000-4000-8000-000000000503', '74000000-0000-4000-8000-000000000500',
            { x: 0, y: 0, rotationDeg: 0 }, targetMirrorArmId, 'upperarm_right', 150),
          bone('74000000-0000-4000-8000-000000000504', '74000000-0000-4000-8000-000000000503',
            { x: 150, y: 0, rotationDeg: 0 }, targetMirrorHandId, 'hand right', 60),
        ],
      };
    }),
  });
  const placed = new LayerService().createFromAdaptiveCharacter(project, IDS.shot, targetId, { x: 900, y: 400 });
  const action = (placed.project.characters.find((character) => character.id === sourceId)!
    .actions as LayeredCharacterAction[])[0]!;
  return {
    project: placed.project,
    sourceId,
    targetId,
    layerId: placed.layer.id,
    sourceArmId,
    sourceHandId,
    targetArmId,
    targetHandId,
    targetMirrorArmId,
    targetMirrorHandId,
    action,
  };
}

function adaptive(project: Project, id: string): AdaptivePartsCharacter {
  const character = project.characters.find((candidate) => candidate.id === id);
  if (character?.mode !== 'adaptive-parts') throw new Error('Expected an Adaptive Parts Character.');
  return character;
}

describe('semantic bone mapping and cross-character retarget (#1524)', () => {
  it('derives body slots from Bone names before Part display names', () => {
    const rig = retargetRig();
    const source = resolveCharacterSemanticPartSlots(adaptive(rig.project, rig.sourceId));
    expect(source.get(rig.sourceArmId)).toMatchObject({ slot: 'upperArm.L', boneLength: 100 });
    expect(source.get(rig.sourceHandId)).toMatchObject({ slot: 'hand.L', boneLength: 40 });
    const target = characterSemanticSlotIndex(adaptive(rig.project, rig.targetId));
    expect(target.get('upperArm.L')?.partId).toBe(rig.targetArmId);
    expect(target.get('hand.L')?.partId).toBe(rig.targetHandId);
    expect(target.get('upperArm.R')?.partId).toBe(rig.targetMirrorArmId);
  });

  it('mirrors a paired slot onto the opposite side and keeps side-less slots stable', () => {
    expect(mirrorSemanticSlot('upperArm.L')).toBe('upperArm.R');
    expect(mirrorSemanticSlot('foot.R')).toBe('foot.L');
    expect(mirrorSemanticSlot('torso')).toBe('torso');
    expect(characterPartProportionRatio(
      { partId: 'a', slot: 'upperArm.L', boneLength: 100 },
      { partId: 'b', slot: 'upperArm.L', boneLength: 200 },
    )).toBe(2);
    expect(characterPartProportionRatio(
      { partId: 'a', slot: 'upperArm.L' },
      { partId: 'b', slot: 'upperArm.L', boneLength: 200 },
    )).toBeNull();
  });

  it('pairs differently named Parts by semantic slot and marks the proportion basis', () => {
    const rig = retargetRig();
    const suggested = suggestCharacterMotionMapping(
      adaptive(rig.project, rig.sourceId), rig.action, adaptive(rig.project, rig.targetId));
    expect(suggested[0]).toMatchObject({
      sourcePartId: rig.sourceArmId,
      targetPartId: rig.targetArmId,
      semanticRole: 'upperArm.L',
      translationScaleMode: 'auto-proportion',
      translationScale: 1,
    });
    expect(suggested[1]).toMatchObject({
      sourcePartId: rig.sourceHandId,
      targetPartId: rig.targetHandId,
      semanticRole: 'hand.L',
    });
  });

  it('suggests the mirrored side when the author asks for a left/right flip', () => {
    const rig = retargetRig();
    const mirrored = suggestCharacterMotionMapping(
      adaptive(rig.project, rig.sourceId), rig.action, adaptive(rig.project, rig.targetId), { mirror: true });
    expect(mirrored[0]).toMatchObject({
      sourcePartId: rig.sourceArmId,
      targetPartId: rig.targetMirrorArmId,
      semanticRole: 'upperArm.R',
      mirror: true,
    });
    expect(mirrored[1]).toMatchObject({ targetPartId: rig.targetMirrorHandId, semanticRole: 'hand.R' });
  });

  it('applies proportional translation and mirrored rotation onto the target action', () => {
    const rig = retargetRig();
    const rules = suggestCharacterMotionMapping(
      adaptive(rig.project, rig.sourceId), rig.action, adaptive(rig.project, rig.targetId));
    const planned = planMappedCharacterMotion(rig.project, IDS.shot, rig.layerId, 0, {
      sourceCharacterId: rig.sourceId,
      sourceActionId: ACTION_ID,
      rules,
    });
    const action = adaptive(planned.project, rig.targetId).actions!.find(
      (entry) => 'kind' in entry && entry.id !== ACTION_ID)!;
    expect(action && 'kind' in action && action.tracks.map(
      (entry) => [entry.partId, entry.property, entry.keys.at(-1)!.value])).toEqual([
      [rig.targetArmId, 'transform.offsetX', 20],
      [rig.targetHandId, 'transform.rotationDeg', 30],
    ]);
    // The source Character and its action are untouched.
    expect(adaptive(planned.project, rig.sourceId).actions).toEqual(
      adaptive(rig.project, rig.sourceId).actions);
    expect(planned.missingSourcePartIds).toEqual([]);
    expect(planned.warnings).toEqual([]);
  });

  it('mirrors the transferred channels when the mapping is authored as a flip', () => {
    const rig = retargetRig();
    const rules = suggestCharacterMotionMapping(
      adaptive(rig.project, rig.sourceId), rig.action, adaptive(rig.project, rig.targetId), { mirror: true });
    const planned = planMappedCharacterMotion(rig.project, IDS.shot, rig.layerId, 0, {
      sourceCharacterId: rig.sourceId,
      sourceActionId: ACTION_ID,
      rules,
    });
    const action = adaptive(planned.project, rig.targetId).actions!.find(
      (entry) => 'kind' in entry && entry.id !== ACTION_ID)!;
    expect(action && 'kind' in action && action.tracks.map(
      (entry) => [entry.partId, entry.property, entry.keys.at(-1)!.value])).toEqual([
      [rig.targetMirrorArmId, 'transform.offsetX', -15],
      [rig.targetMirrorHandId, 'transform.rotationDeg', -30],
    ]);
  });

  it('degrades a missing Part locally instead of failing the whole mapping', () => {
    const rig = retargetRig();
    const suggestions = suggestCharacterMotionMapping(
      adaptive(rig.project, rig.sourceId), rig.action, adaptive(rig.project, rig.targetId));
    const rules = suggestions.map((rule) => rule.sourcePartId === rig.sourceHandId
      ? { ...rule, targetPartId: undefined }
      : rule);
    const planned = planMappedCharacterMotion(rig.project, IDS.shot, rig.layerId, 0, {
      sourceCharacterId: rig.sourceId,
      sourceActionId: ACTION_ID,
      rules,
    });
    expect(planned.missingSourcePartIds).toEqual([rig.sourceHandId]);
    expect(planned.warnings).toEqual([
      { sourcePartId: rig.sourceHandId, reason: expect.stringContaining('局部跳过') },
    ]);
    const action = adaptive(planned.project, rig.targetId).actions!.find(
      (entry) => 'kind' in entry && entry.id !== ACTION_ID)!;
    // The arm still receives its motion.
    expect(action && 'kind' in action && action.tracks.map((entry) => entry.partId)).toEqual([rig.targetArmId]);
  });

  it('reports a parent-chain mismatch without blocking the local pose transfer', () => {
    const rig = retargetRig();
    const source = adaptive(rig.project, rig.sourceId);
    const target = adaptive(rig.project, rig.targetId);
    const rules = suggestCharacterMotionMapping(source, rig.action, target);
    expect(characterMotionMappingWarnings(source, target, rules)).toEqual([]);
    // Re-parent the target hand under the RIGHT arm so the two chains disagree.
    const reparented: AdaptivePartsCharacter = {
      ...target,
      bones: (target.bones ?? []).map((entry) => entry.partId === rig.targetHandId
        ? { ...entry, parentBoneId: '74000000-0000-4000-8000-000000000503' }
        : entry),
    };
    const warnings = characterMotionMappingWarnings(source, reparented, rules);
    expect(warnings).toEqual([
      { sourcePartId: rig.sourceHandId, reason: expect.stringContaining('父链') },
    ]);
    // The mapping still plans: the local pose transfers, the hierarchy does not.
    const planned = planMappedCharacterMotion(
      { ...rig.project, characters: rig.project.characters.map((character) =>
        character.id === rig.targetId ? reparented : character) },
      IDS.shot, rig.layerId, 0,
      { sourceCharacterId: rig.sourceId, sourceActionId: ACTION_ID, rules },
    );
    expect(planned.warnings).toEqual(warnings);
    expect(planned.missingSourcePartIds).toEqual([]);
  });

  it('keeps the saved mapping schema valid and reusable', () => {
    const rig = retargetRig();
    const rules = suggestCharacterMotionMapping(
      adaptive(rig.project, rig.sourceId), rig.action, adaptive(rig.project, rig.targetId));
    const parsed = CharacterMotionMappingSchema.parse({
      sourceCharacterId: rig.sourceId,
      sourceActionId: ACTION_ID,
      generatedActionId: '74000000-0000-4000-8000-000000000601',
      rules,
    });
    expect(parsed.rules[0]?.translationScaleMode).toBe('auto-proportion');
    expect(() => CharacterMotionMappingSchema.parse({ ...parsed,
      rules: [{ ...parsed.rules[0]!, semanticRole: 'not-a-slot' }] })).toThrow();
  });
});
