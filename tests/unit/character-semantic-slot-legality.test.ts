import { describe, expect, it } from 'vitest';
import {
  CHARACTER_MOTION_AMBIGUITY_REASON,
  CHARACTER_MOTION_SOURCE_AMBIGUITY_REASON,
  CHARACTER_SEMANTIC_SLOTS,
  CharacterMotionMappingSchema,
  characterMotionMappingWarnings,
  characterSemanticSlotAmbiguities,
  characterSemanticSlotIndex,
  migrateProject,
  mirrorCharacterBodyPose,
  planMappedCharacterMotion,
  resolveCharacterSemanticPartSlots,
  suggestCharacterMotionMapping,
  type AdaptivePartsCharacter,
  type CharacterBodyPose,
} from '../../src/domain';
import { IDS, buildProject } from './domain/testProject';
import {
  SEMANTIC_ACTION_ID,
  adaptiveCharacter,
  buildSemanticRig,
  createSemanticCharacter,
} from '../helpers/characterSemanticSlotFixtures';

function suggestionFor(
  rules: ReturnType<typeof suggestCharacterMotionMapping>,
  sourcePartId: string,
) {
  return rules.find((rule) => rule.sourcePartId === sourcePartId);
}

describe('semantic slot legality and duplicate inference (#1528 R06/A03)', () => {
  it('never invents a paired slot for a limb name without a left/right marker', () => {
    const sideLess = createSemanticCharacter(buildProject(), '无侧角色', [
      { displayName: 'upper arm' },
      { displayName: '大臂' },
      { displayName: 'hand' },
      { displayName: '手' },
      { displayName: 'foot' },
      { displayName: '脚' },
    ], 700);
    const sideLessSlots = resolveCharacterSemanticPartSlots(
      adaptiveCharacter(sideLess.project, sideLess.characterId));
    expect(sideLessSlots.size).toBe(0);

    const sided = createSemanticCharacter(buildProject(), '有侧角色', [
      { displayName: 'upper arm L' },
      { displayName: '大臂左' },
      { displayName: 'hand R' },
      { displayName: '右手' },
      { displayName: 'foot L' },
      { displayName: '左脚' },
    ], 800);
    const sidedSlots = [...resolveCharacterSemanticPartSlots(
      adaptiveCharacter(sided.project, sided.characterId)).values()].map(({ slot }) => slot);
    expect(sidedSlots).toEqual([
      'upperArm.L', 'upperArm.L', 'hand.R', 'hand.R', 'foot.L', 'foot.L',
    ]);
    for (const slot of sidedSlots) expect(CHARACTER_SEMANTIC_SLOTS).toContain(slot);

    // `accessory` is the one slot family with a legal side-less variant.
    const accessory = createSemanticCharacter(buildProject(), '配件角色', [
      { displayName: '配件' },
      { displayName: 'prop' },
      { displayName: '配件 left' },
    ], 850);
    expect([...resolveCharacterSemanticPartSlots(
      adaptiveCharacter(accessory.project, accessory.characterId)).values()].map(({ slot }) => slot))
      .toEqual(['accessory', 'accessory', 'accessory.L']);
  });

  it('falls back locally for a side-less limb while the side-qualified sibling still maps', () => {
    const rig = buildSemanticRig({
      source: [
        { displayName: 'Arm_A', boneName: 'upper arm' },
        { displayName: 'Hand_A', boneName: 'hand' },
        { displayName: 'Foot_A', boneName: 'foot L' },
      ],
      target: [
        // No slot and no unique name: the author must choose this pair manually.
        { displayName: '目标臂' },
        // No slot, but the unique display name still pairs this Part.
        { displayName: 'Hand_A', boneName: 'hand' },
        { displayName: '目标脚', boneName: 'foot L' },
      ],
    });
    const [armId, handId, footId] = rig.sourcePartIds as [string, string, string];
    const [, targetHandId, targetFootId] = rig.targetPartIds as [string, string, string];
    const source = adaptiveCharacter(rig.project, rig.sourceId);
    const target = adaptiveCharacter(rig.project, rig.targetId);

    const slots = resolveCharacterSemanticPartSlots(source);
    expect(slots.has(armId)).toBe(false);
    expect(slots.has(handId)).toBe(false);
    expect(slots.get(footId)).toMatchObject({ slot: 'foot.L' });
    for (const entry of slots.values()) expect(CHARACTER_SEMANTIC_SLOTS).toContain(entry.slot);

    const suggested = suggestCharacterMotionMapping(source, rig.action, target);
    expect(suggestionFor(suggested, armId)).toMatchObject({ targetPartId: undefined });
    expect(suggestionFor(suggested, armId)?.semanticRole).toBeUndefined();
    expect(suggestionFor(suggested, handId)).toMatchObject({
      targetPartId: targetHandId,
    });
    expect(suggestionFor(suggested, handId)?.semanticRole).toBeUndefined();
    expect(suggestionFor(suggested, footId)).toMatchObject({
      targetPartId: targetFootId,
      semanticRole: 'foot.L',
    });
    for (const rule of suggested) {
      if (rule.semanticRole) expect(CHARACTER_SEMANTIC_SLOTS).toContain(rule.semanticRole);
    }

    const planned = planMappedCharacterMotion(rig.project, IDS.shot, rig.layerId, 0, {
      sourceCharacterId: rig.sourceId,
      sourceActionId: SEMANTIC_ACTION_ID,
      rules: suggested,
    });
    expect(planned.missingSourcePartIds).toEqual([armId]);
    // The side-less arm is skipped and the name-matched hand keeps a
    // calibration note; both notes stay local to their own mapping.
    expect(planned.warnings).toEqual([
      { sourcePartId: armId, reason: expect.stringContaining('局部跳过') },
      { sourcePartId: handId, reason: expect.stringContaining('按名称映射') },
    ]);
    const saved = adaptiveCharacter(planned.project, rig.targetId).motionMappings![0]!;
    expect(() => CharacterMotionMappingSchema.parse(saved)).not.toThrow();
    expect(saved.rules.find((rule) => rule.sourcePartId === armId)?.targetPartId).toBeUndefined();
    for (const rule of saved.rules) {
      if (rule.semanticRole) expect(CHARACTER_SEMANTIC_SLOTS).toContain(rule.semanticRole);
    }
    const reopened = migrateProject(JSON.parse(JSON.stringify(planned.project)));
    expect(reopened).toEqual(planned.project);
    expect(adaptiveCharacter(reopened, rig.targetId).motionMappings![0]).toEqual(saved);
  });

  it('reports duplicate target slots and never pairs them by Part array order', () => {
    const rig = buildSemanticRig({
      source: [
        { displayName: 'Source arm', boneName: 'upper arm L', boneLength: 100 },
        { displayName: 'Source hand', boneName: 'hand L', boneLength: 40 },
      ],
      target: [
        { displayName: 'First arm', boneName: 'upper arm L', boneLength: 200 },
        { displayName: 'Second arm', boneName: 'upper arm L', boneLength: 210 },
        { displayName: 'Only hand', boneName: 'hand L', boneLength: 80 },
      ],
    });
    const [armId, handId] = rig.sourcePartIds as [string, string];
    const [firstArm, secondArm, onlyHand] = rig.targetPartIds as [string, string, string];
    const source = adaptiveCharacter(rig.project, rig.sourceId);
    const target = adaptiveCharacter(rig.project, rig.targetId);

    expect(characterSemanticSlotAmbiguities(target)).toEqual([
      { slot: 'upperArm.L', partIds: [firstArm, secondArm].sort() },
    ]);
    expect(characterSemanticSlotIndex(target).has('upperArm.L')).toBe(false);
    expect(characterSemanticSlotIndex(target).get('hand.L')?.partId).toBe(onlyHand);

    const suggested = suggestCharacterMotionMapping(source, rig.action, target);
    expect(suggestionFor(suggested, armId)).toMatchObject({ targetPartId: undefined });
    expect(suggestionFor(suggested, handId)).toMatchObject({ targetPartId: onlyHand });
    expect(characterMotionMappingWarnings(source, target, suggested)).toEqual([
      { sourcePartId: armId, reason: expect.stringContaining('手动选择目标部件') },
    ]);

    // Reordering the duplicate Parts changes neither the ambiguity report nor
    // the unambiguous pairing, and it never creates a silent first-Part pairing.
    const swapped: AdaptivePartsCharacter = {
      ...target,
      parts: [target.parts[1]!, target.parts[0]!, target.parts[2]!],
    };
    expect(characterSemanticSlotAmbiguities(swapped)).toEqual(
      characterSemanticSlotAmbiguities(target));
    const swappedSuggested = suggestCharacterMotionMapping(source, rig.action, swapped);
    expect(suggestionFor(swappedSuggested, armId)).toMatchObject({ targetPartId: undefined });
    expect(suggestionFor(swappedSuggested, handId)).toMatchObject({ targetPartId: onlyHand });
  });

  it('reports duplicate source slots and never pairs them by track order', () => {
    const rig = buildSemanticRig({
      source: [
        { displayName: 'First source arm', boneName: 'upper arm L', boneLength: 100 },
        { displayName: 'Second source arm', boneName: 'upper arm L', boneLength: 110 },
        { displayName: 'Source hand', boneName: 'hand L', boneLength: 40 },
      ],
      target: [
        { displayName: 'Target arm', boneName: 'upper arm L', boneLength: 200 },
        { displayName: 'Target hand', boneName: 'hand L', boneLength: 80 },
      ],
    });
    const [firstArm, secondArm, handId] = rig.sourcePartIds as [string, string, string];
    const [targetArm, targetHand] = rig.targetPartIds as [string, string];
    const source = adaptiveCharacter(rig.project, rig.sourceId);
    const target = adaptiveCharacter(rig.project, rig.targetId);
    expect(characterSemanticSlotAmbiguities(source)).toEqual([
      { slot: 'upperArm.L', partIds: [firstArm, secondArm].sort() },
    ]);

    const suggested = suggestCharacterMotionMapping(source, rig.action, target);
    // Neither duplicate source Part may take the only target arm by track order.
    expect(suggestionFor(suggested, firstArm)).toMatchObject({ targetPartId: undefined });
    expect(suggestionFor(suggested, secondArm)).toMatchObject({ targetPartId: undefined });
    expect(suggestionFor(suggested, handId)).toMatchObject({ targetPartId: targetHand });
    expect(characterMotionMappingWarnings(source, target, suggested)).toEqual([
      { sourcePartId: firstArm, reason: expect.stringContaining('源角色有多个部件') },
      { sourcePartId: secondArm, reason: expect.stringContaining('源角色有多个部件') },
    ]);

    // The author's explicit choice still plans, and only the confirmed pair maps.
    const rules = suggested.map((rule) =>
      rule.sourcePartId === secondArm ? { ...rule, targetPartId: targetArm } : rule);
    const planned = planMappedCharacterMotion(rig.project, IDS.shot, rig.layerId, 0, {
      sourceCharacterId: rig.sourceId,
      sourceActionId: SEMANTIC_ACTION_ID,
      rules,
    });
    expect(planned.missingSourcePartIds).toEqual([firstArm]);
    const plannedAction = adaptiveCharacter(planned.project, rig.targetId).actions!.find(
      (entry) => 'kind' in entry && entry.id !== SEMANTIC_ACTION_ID)!;
    expect(plannedAction && 'kind' in plannedAction
      && plannedAction.tracks.map(({ partId }) => partId)).toEqual([targetArm, targetHand]);
    expect(adaptiveCharacter(planned.project, rig.targetId).motionMappings![0]?.rules
      .find((rule) => rule.sourcePartId === firstArm)?.targetPartId).toBeUndefined();
    const reopened = migrateProject(JSON.parse(JSON.stringify(planned.project)));
    expect(reopened).toEqual(planned.project);

    // Part array order never decides the pairing either way.
    const swapped: AdaptivePartsCharacter = {
      ...source,
      parts: [source.parts[1]!, source.parts[0]!, source.parts[2]!],
    };
    const swappedSuggested = suggestCharacterMotionMapping(swapped, rig.action, target);
    expect(suggestionFor(swappedSuggested, firstArm)).toMatchObject({ targetPartId: undefined });
    expect(suggestionFor(swappedSuggested, secondArm)).toMatchObject({ targetPartId: undefined });
  });

  it('honours an explicit target for an ambiguous slot without disturbing other rules', () => {
    const rig = buildSemanticRig({
      source: [
        { displayName: 'Source arm', boneName: 'upper arm L', boneLength: 100 },
        { displayName: 'Source hand', boneName: 'hand L', boneLength: 40 },
      ],
      target: [
        { displayName: 'First arm', boneName: 'upper arm L', boneLength: 200 },
        { displayName: 'Second arm', boneName: 'upper arm L', boneLength: 210 },
        { displayName: 'Only hand', boneName: 'hand L', boneLength: 80 },
      ],
    });
    const [armId, handId] = rig.sourcePartIds as [string, string];
    const [, secondArm, onlyHand] = rig.targetPartIds as [string, string, string];
    const source = adaptiveCharacter(rig.project, rig.sourceId);
    const target = adaptiveCharacter(rig.project, rig.targetId);
    expect(characterSemanticSlotAmbiguities(target)).toHaveLength(1);

    const rules = suggestCharacterMotionMapping(source, rig.action, target).map((rule) =>
      rule.sourcePartId === armId ? { ...rule, targetPartId: secondArm } : rule);
    const planned = planMappedCharacterMotion(rig.project, IDS.shot, rig.layerId, 0, {
      sourceCharacterId: rig.sourceId,
      sourceActionId: SEMANTIC_ACTION_ID,
      rules,
    });
    expect(planned.missingSourcePartIds).toEqual([]);
    // Confirming the ambiguous pair is enough: no ambiguity note remains, and
    // the unambiguous hand rule keeps its own pairing.
    expect(planned.warnings).toEqual([]);
    const saved = CharacterMotionMappingSchema.parse(
      adaptiveCharacter(planned.project, rig.targetId).motionMappings![0]!);
    expect(saved.rules.find((rule) => rule.sourcePartId === armId)?.targetPartId).toBe(secondArm);
    expect(saved.rules.find((rule) => rule.sourcePartId === handId)?.targetPartId).toBe(onlyHand);
    const plannedAction = adaptiveCharacter(planned.project, rig.targetId).actions!.find(
      (entry) => 'kind' in entry && entry.id !== SEMANTIC_ACTION_ID)!;
    expect(plannedAction && 'kind' in plannedAction
      && plannedAction.tracks.map(({ partId }) => partId)).toEqual([secondArm, onlyHand]);
    const reopened = migrateProject(JSON.parse(JSON.stringify(planned.project)));
    expect(reopened).toEqual(planned.project);
    expect(adaptiveCharacter(reopened, rig.targetId).motionMappings![0]).toEqual(saved);
  });

  it('refuses the mirrored counterpart when that target slot is ambiguous', () => {
    const rig = buildSemanticRig({
      source: [
        { displayName: 'Source arm', boneName: 'upper arm L' },
        { displayName: 'Source hand', boneName: 'hand L' },
      ],
      target: [
        { displayName: 'First right arm', boneName: 'upper arm R' },
        { displayName: 'Second right arm', boneName: 'upper arm R' },
        { displayName: 'Only right hand', boneName: 'hand R' },
      ],
    });
    const [armId, handId] = rig.sourcePartIds as [string, string];
    const [, , onlyRightHand] = rig.targetPartIds as [string, string, string];
    const target = adaptiveCharacter(rig.project, rig.targetId);
    expect(characterSemanticSlotAmbiguities(target)).toEqual([
      { slot: 'upperArm.R', partIds: [rig.targetPartIds[0]!, rig.targetPartIds[1]!].sort() },
    ]);
    const mirrored = suggestCharacterMotionMapping(
      adaptiveCharacter(rig.project, rig.sourceId), rig.action, target, { mirror: true });
    expect(suggestionFor(mirrored, armId)).toMatchObject({ targetPartId: undefined });
    expect(suggestionFor(mirrored, armId)?.semanticRole).toBe('upperArm.R');
    expect(suggestionFor(mirrored, handId)).toMatchObject({ targetPartId: onlyRightHand });
  });

  it('keeps protected and invisible target Parts out of slot pairing', () => {
    const rig = buildSemanticRig({
      source: [
        { displayName: 'Source hand', boneName: 'hand L' },
        { displayName: 'Source arm', boneName: 'upper arm L' },
      ],
      target: [
        // A protected face Part that happens to carry a hand Bone name.
        { displayName: 'Protected face', boneName: 'hand L', facePart: true },
        { displayName: 'Real hand', boneName: 'hand L' },
        { displayName: 'Hidden arm', boneName: 'upper arm L', visible: false },
        { displayName: 'Real arm', boneName: 'upper arm L' },
      ],
      actionPartIndexes: [0, 1],
    });
    const [handId, armId] = rig.sourcePartIds as [string, string];
    const [, realHand, , realArm] = rig.targetPartIds as [string, string, string, string];
    const source = adaptiveCharacter(rig.project, rig.sourceId);
    const target = adaptiveCharacter(rig.project, rig.targetId);
    // The rig itself is ambiguous over all Parts, but only usable Parts decide
    // the pairing, so the visible counterpart is still offered.
    expect(characterSemanticSlotAmbiguities(target).map(({ slot }) => slot))
      .toEqual(['upperArm.L', 'hand.L']);
    expect(characterSemanticSlotAmbiguities(target, {
      partIds: new Set([realHand, realArm]),
    })).toEqual([]);
    const suggested = suggestCharacterMotionMapping(source, rig.action, target);
    expect(suggestionFor(suggested, handId)).toMatchObject({ targetPartId: realHand });
    expect(suggestionFor(suggested, armId)).toMatchObject({ targetPartId: realArm });
    expect(characterMotionMappingWarnings(source, target, suggested)).toEqual([]);
  });

  it('mirrors unambiguous paired slots but keeps an ambiguous counterpart in place', () => {
    const created = createSemanticCharacter(buildProject(), '镜像角色', [
      { displayName: 'Left arm', boneName: 'upper arm L' },
      { displayName: 'First right arm', boneName: 'upper arm R' },
      { displayName: 'Second right arm', boneName: 'upper arm R' },
      { displayName: 'Left foot', boneName: 'foot L' },
      { displayName: 'Right foot', boneName: 'foot R' },
      { displayName: 'Body' },
    ], 900);
    const [leftArm, , , leftFoot, rightFoot] = created.partIds as [string, string, string, string, string];
    const character = adaptiveCharacter(created.project, created.characterId);
    const pose: CharacterBodyPose = {
      id: '76000000-0000-4000-8000-000000000950',
      name: '站立',
      parts: [
        { partId: leftArm!, properties: { 'transform.offsetX': 10, 'transform.rotationDeg': 30 } },
        { partId: leftFoot!, properties: { 'transform.rotationDeg': -15 } },
      ],
    };
    const mirrored = mirrorCharacterBodyPose(character, pose);
    expect(mirrored.parts).toEqual([
      { partId: leftArm!, properties: { 'transform.offsetX': -10, 'transform.rotationDeg': -30 } },
      { partId: rightFoot!, partName: 'Right foot', properties: { 'transform.rotationDeg': 15 } },
    ]);
  });

  // #1530 F03: "no semantic match" and "ambiguous semantic slot" are different
  // facts. Only the former keeps the historical unique-display-name fallback.
  it('never pairs a same-named target Part out of an ambiguous target slot (#1530 F03)', () => {
    const rig = buildSemanticRig({
      source: [
        { displayName: 'Left arm', boneName: 'upper arm L', boneLength: 100 },
        { displayName: 'Left hand', boneName: 'hand L', boneLength: 40 },
      ],
      target: [
        // The target exposes `upperArm.L` twice, and one of those Parts happens
        // to carry the source display name: a name match must not break the tie.
        { displayName: 'Left arm', boneName: 'upper arm L', boneLength: 200 },
        { displayName: 'Spare arm', boneName: 'upper arm L', boneLength: 210 },
        { displayName: 'Left hand', boneName: 'hand L', boneLength: 80 },
      ],
    });
    const [armId, handId] = rig.sourcePartIds as [string, string];
    const [sameNamedArm, spareArm, targetHand] = rig.targetPartIds as [string, string, string];
    const source = adaptiveCharacter(rig.project, rig.sourceId);
    const target = adaptiveCharacter(rig.project, rig.targetId);
    expect(characterSemanticSlotAmbiguities(target)).toEqual([
      { slot: 'upperArm.L', partIds: [sameNamedArm, spareArm].sort() },
    ]);

    const suggested = suggestCharacterMotionMapping(source, rig.action, target);
    expect(suggestionFor(suggested, armId)).toMatchObject({ targetPartId: undefined });
    expect(suggestionFor(suggested, armId)?.targetPartId).not.toBe(sameNamedArm);
    expect(suggestionFor(suggested, handId)).toMatchObject({ targetPartId: targetHand });
    // The permanent per-rule ambiguity note owns the fact that pairing is pending.
    expect(characterMotionMappingWarnings(source, target, suggested)).toEqual([
      { sourcePartId: armId, reason: CHARACTER_MOTION_AMBIGUITY_REASON },
    ]);

    // The author's explicit choice is still allowed and plans/applies.
    const rules = suggested.map((rule) =>
      rule.sourcePartId === armId ? { ...rule, targetPartId: spareArm } : rule);
    const planned = planMappedCharacterMotion(rig.project, IDS.shot, rig.layerId, 0, {
      sourceCharacterId: rig.sourceId,
      sourceActionId: SEMANTIC_ACTION_ID,
      rules,
    });
    expect(planned.missingSourcePartIds).toEqual([]);
    expect(planned.warnings).toEqual([]);
    const plannedAction = adaptiveCharacter(planned.project, rig.targetId).actions!.find(
      (entry) => 'kind' in entry && entry.id !== SEMANTIC_ACTION_ID)!;
    expect(plannedAction && 'kind' in plannedAction
      && plannedAction.tracks.map(({ partId }) => partId)).toEqual([spareArm, targetHand]);
    const reopened = migrateProject(JSON.parse(JSON.stringify(planned.project)));
    expect(reopened).toEqual(planned.project);
    expect(adaptiveCharacter(reopened, rig.targetId).motionMappings![0]?.rules
      .find((rule) => rule.sourcePartId === armId)?.targetPartId).toBe(spareArm);
  });

  it('keeps the unique display-name fallback for a genuine semantic miss (#1530 F03)', () => {
    const rig = buildSemanticRig({
      source: [
        { displayName: 'Cape' },
        { displayName: 'Foot_A', boneName: 'foot L', boneLength: 100 },
      ],
      target: [
        { displayName: 'Cape' },
        { displayName: 'Foot_A' },
      ],
    });
    const [capeId, footId] = rig.sourcePartIds as [string, string];
    const [targetCape, targetFoot] = rig.targetPartIds as [string, string];
    const source = adaptiveCharacter(rig.project, rig.sourceId);
    const target = adaptiveCharacter(rig.project, rig.targetId);
    // Neither side is ambiguous: the source Part has no slot and the target rig
    // simply exposes no `foot.L` Part.
    expect(resolveCharacterSemanticPartSlots(source).has(capeId)).toBe(false);
    expect(resolveCharacterSemanticPartSlots(source).get(footId)?.slot).toBe('foot.L');
    expect(characterSemanticSlotIndex(target).has('foot.L')).toBe(false);
    expect(characterSemanticSlotAmbiguities(target)).toEqual([]);

    const suggested = suggestCharacterMotionMapping(source, rig.action, target);
    expect(suggestionFor(suggested, capeId)).toMatchObject({ targetPartId: targetCape });
    expect(suggestionFor(suggested, footId)).toMatchObject({ targetPartId: targetFoot });

    // A mirrored request whose mirrored slot is equally absent falls back too.
    const mirrored = suggestCharacterMotionMapping(source, rig.action, target, { mirror: true });
    expect(suggestionFor(mirrored, capeId)).toMatchObject({ targetPartId: targetCape });
    expect(suggestionFor(mirrored, footId)).toMatchObject({ targetPartId: targetFoot });

    const planned = planMappedCharacterMotion(rig.project, IDS.shot, rig.layerId, 0, {
      sourceCharacterId: rig.sourceId,
      sourceActionId: SEMANTIC_ACTION_ID,
      rules: suggested,
    });
    expect(planned.missingSourcePartIds).toEqual([]);
    expect(planned.warnings).toEqual([
      { sourcePartId: capeId, reason: expect.stringContaining('按名称映射') },
    ]);
    const plannedAction = adaptiveCharacter(planned.project, rig.targetId).actions!.find(
      (entry) => 'kind' in entry && entry.id !== SEMANTIC_ACTION_ID)!;
    expect(plannedAction && 'kind' in plannedAction
      && plannedAction.tracks.map(({ partId }) => partId)).toEqual([targetCape, targetFoot]);
  });

  it('never pairs a same-named target when the source slot itself is ambiguous (#1530 F03)', () => {
    const rig = buildSemanticRig({
      source: [
        { displayName: 'Left arm', boneName: 'upper arm L' },
        { displayName: 'Spare arm', boneName: 'upper arm L' },
        { displayName: 'Left hand', boneName: 'hand L' },
      ],
      target: [
        // One usable `upperArm.L` Part, named exactly like the first source Part.
        { displayName: 'Left arm', boneName: 'upper arm L' },
        { displayName: 'Left hand', boneName: 'hand L' },
      ],
    });
    const [firstArm, secondArm, handId] = rig.sourcePartIds as [string, string, string];
    const [targetArm, targetHand] = rig.targetPartIds as [string, string];
    const source = adaptiveCharacter(rig.project, rig.sourceId);
    const target = adaptiveCharacter(rig.project, rig.targetId);
    expect(characterSemanticSlotAmbiguities(source)).toEqual([
      { slot: 'upperArm.L', partIds: [firstArm, secondArm].sort() },
    ]);
    expect(characterSemanticSlotAmbiguities(target)).toEqual([]);

    const suggested = suggestCharacterMotionMapping(source, rig.action, target);
    expect(suggestionFor(suggested, firstArm)).toMatchObject({ targetPartId: undefined });
    expect(suggestionFor(suggested, firstArm)?.targetPartId).not.toBe(targetArm);
    expect(suggestionFor(suggested, secondArm)).toMatchObject({ targetPartId: undefined });
    expect(suggestionFor(suggested, handId)).toMatchObject({ targetPartId: targetHand });
    expect(characterMotionMappingWarnings(source, target, suggested)).toEqual([
      { sourcePartId: firstArm, reason: CHARACTER_MOTION_SOURCE_AMBIGUITY_REASON },
      { sourcePartId: secondArm, reason: CHARACTER_MOTION_SOURCE_AMBIGUITY_REASON },
    ]);
  });

  it('refuses a same-named mirror target and still applies the author confirmation (#1530 F03)', () => {
    const rig = buildSemanticRig({
      source: [
        { displayName: 'Left arm', boneName: 'upper arm L' },
        { displayName: 'Left hand', boneName: 'hand L' },
      ],
      target: [
        // Same display name as the source arm, but the mirrored slot is doubled.
        { displayName: 'Left arm', boneName: 'upper arm R' },
        { displayName: 'Spare right arm', boneName: 'upper arm R' },
        { displayName: 'Right hand', boneName: 'hand R' },
      ],
    });
    const [armId, handId] = rig.sourcePartIds as [string, string];
    const [sameNamedRightArm, spareRightArm, rightHand] =
      rig.targetPartIds as [string, string, string];
    const source = adaptiveCharacter(rig.project, rig.sourceId);
    const target = adaptiveCharacter(rig.project, rig.targetId);
    expect(characterSemanticSlotAmbiguities(target)).toEqual([
      { slot: 'upperArm.R', partIds: [sameNamedRightArm, spareRightArm].sort() },
    ]);

    const mirrored = suggestCharacterMotionMapping(source, rig.action, target, { mirror: true });
    expect(suggestionFor(mirrored, armId)).toMatchObject({ targetPartId: undefined });
    expect(suggestionFor(mirrored, armId)?.semanticRole).toBe('upperArm.R');
    expect(suggestionFor(mirrored, armId)?.targetPartId).not.toBe(sameNamedRightArm);
    // The unambiguous mirrored hand keeps its own automatic pairing.
    expect(suggestionFor(mirrored, handId)).toMatchObject({ targetPartId: rightHand, mirror: true });
    expect(characterMotionMappingWarnings(source, target, mirrored)).toEqual([
      { sourcePartId: armId, reason: CHARACTER_MOTION_AMBIGUITY_REASON },
    ]);

    const rules = mirrored.map((rule) =>
      rule.sourcePartId === armId ? { ...rule, targetPartId: spareRightArm } : rule);
    const planned = planMappedCharacterMotion(rig.project, IDS.shot, rig.layerId, 0, {
      sourceCharacterId: rig.sourceId,
      sourceActionId: SEMANTIC_ACTION_ID,
      rules,
    });
    expect(planned.missingSourcePartIds).toEqual([]);
    const plannedAction = adaptiveCharacter(planned.project, rig.targetId).actions!.find(
      (entry) => 'kind' in entry && entry.id !== SEMANTIC_ACTION_ID)!;
    expect(plannedAction && 'kind' in plannedAction
      && plannedAction.tracks.map(({ partId }) => partId)).toEqual([spareRightArm, rightHand]);
    // Mirroring turns a transferred `0` into `-0`; persist the serialized form so
    // the save/reopen assertion compares against what actually reaches disk.
    const serialized = JSON.parse(JSON.stringify(planned.project));
    const reopened = migrateProject(serialized);
    expect(reopened).toEqual(serialized);
    expect(adaptiveCharacter(reopened, rig.targetId).motionMappings![0]?.rules
      .find((rule) => rule.sourcePartId === armId)?.targetPartId).toBe(spareRightArm);
  });

  it('keeps the ambiguity refusal stable across Part/track order and usable filtering (#1530 F03)', () => {
    const rig = buildSemanticRig({
      source: [
        { displayName: 'Left arm', boneName: 'upper arm L' },
        { displayName: 'Hair' },
        { displayName: 'Left hand', boneName: 'hand L' },
      ],
      target: [
        { displayName: 'Left arm', boneName: 'upper arm L' },
        { displayName: 'Spare arm', boneName: 'upper arm L' },
        // The only same-named Hair Part is hidden, so it must stay filtered out.
        { displayName: 'Hair', visible: false },
        { displayName: 'Left hand', boneName: 'hand L' },
      ],
    });
    const [armId, hairId, handId] = rig.sourcePartIds as [string, string, string];
    const [, spareArm, , targetHand] = rig.targetPartIds as [string, string, string, string];
    const source = adaptiveCharacter(rig.project, rig.sourceId);
    const target = adaptiveCharacter(rig.project, rig.targetId);

    const suggested = suggestCharacterMotionMapping(source, rig.action, target);
    expect(suggestionFor(suggested, armId)).toMatchObject({ targetPartId: undefined });
    expect(suggestionFor(suggested, hairId)).toMatchObject({ targetPartId: undefined });
    expect(suggestionFor(suggested, handId)).toMatchObject({ targetPartId: targetHand });

    // Reversing the target Part array and the action track order changes neither
    // the ambiguity refusal nor any unambiguous pairing.
    const reorderedTarget: AdaptivePartsCharacter = {
      ...target,
      parts: [...target.parts].reverse().map((part, index) => ({ ...part, drawOrder: index })),
    };
    const reorderedProject = {
      ...rig.project,
      characters: rig.project.characters.map((character) =>
        character.id === rig.targetId ? reorderedTarget : character),
    };
    const reorderedSuggested = suggestCharacterMotionMapping(source, {
      ...rig.action,
      tracks: [...rig.action.tracks].reverse(),
    }, reorderedTarget);
    expect(suggestionFor(reorderedSuggested, armId)).toMatchObject({ targetPartId: undefined });
    expect(suggestionFor(reorderedSuggested, hairId)).toMatchObject({ targetPartId: undefined });
    expect(suggestionFor(reorderedSuggested, handId)).toMatchObject({ targetPartId: targetHand });

    const explicit = reorderedSuggested.map((rule) =>
      rule.sourcePartId === armId ? { ...rule, targetPartId: spareArm } : rule);
    const planned = planMappedCharacterMotion(reorderedProject, IDS.shot, rig.layerId, 0, {
      sourceCharacterId: rig.sourceId,
      sourceActionId: SEMANTIC_ACTION_ID,
      rules: explicit,
    });
    expect(planned.missingSourcePartIds).toEqual([hairId]);
    const plannedAction = adaptiveCharacter(planned.project, rig.targetId).actions!.find(
      (entry) => 'kind' in entry && entry.id !== SEMANTIC_ACTION_ID)!;
    expect(plannedAction && 'kind' in plannedAction
      && plannedAction.tracks.map(({ partId }) => partId)).toEqual([spareArm, targetHand]);
    const reopened = migrateProject(JSON.parse(JSON.stringify(planned.project)));
    expect(reopened).toEqual(planned.project);
  });
});
