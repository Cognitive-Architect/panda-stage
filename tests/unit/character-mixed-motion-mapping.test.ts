import { expect, it } from 'vitest';
import {
  CharacterService, LayerService, ProjectSchema, evaluateShotAtTime, planMappedCharacterMotion,
  suggestCharacterBoneMotionMapping, suggestCharacterMotionMapping, type LayeredCharacterAction,
} from '../../src/domain';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { adaptiveCharacterOf, buildBoneFixture, withBones } from '../helpers/boneTreeFixtures';
import { IDS } from './domain/testProject';
import { DesktopAutomationCommandSchema } from '../../src/shared/desktop-automation-api';
import { prepareMotionMapping } from '../../src/renderer/shell/desktopAutomationPartMotion';

it('retargets the hand and hat in one editable action, skipping an unmatched bone and reusing the saved pairing', () => {
  const f = buildBoneFixture(1);
  const sourceRoot = crypto.randomUUID(), sourceHand = crypto.randomUUID(), sourceFoot = crypto.randomUUID();
  const targetRoot = crypto.randomUUID(), targetHand = crypto.randomUUID(), targetPartId = crypto.randomUUID();
  const sourceAction: LayeredCharacterAction = {
    id: crypto.randomUUID(), kind: 'layered', name: 'Wave & hat',
    tracks: [{ partId: f.partIds[0]!, property: 'transform.offsetY', keys: [
      { timeMs: 0, value: 0, interpolationToNext: 'linear' },
      { timeMs: 500, value: 20, interpolationToNext: 'linear' },
    ] }],
    boneTracks: [
      { boneId: sourceHand, property: 'transform.offsetX', keys: [
        { timeMs: 0, value: 0, interpolationToNext: 'ease-in' },
        { timeMs: 500, value: 10, interpolationToNext: 'linear' },
      ] },
      { boneId: sourceFoot, property: 'transform.rotationDeg', keys: [
        { timeMs: 0, value: 0, interpolationToNext: 'linear' },
        { timeMs: 1500, value: 90, interpolationToNext: 'linear' },
      ] },
    ],
  };
  const rigged = withBones(f.project, f.characterId, [
    { id: sourceRoot, parentBoneId: null, semanticSlot: 'root', restLocal: { x: 0, y: 0, rotationDeg: 90 } },
    { id: sourceHand, parentBoneId: sourceRoot, semanticSlot: 'hand.L', length: 20, restLocal: { x: 20, y: 0, rotationDeg: 0 } },
    { id: sourceFoot, parentBoneId: sourceRoot, semanticSlot: 'foot.L', length: 20, restLocal: { x: 0, y: 20, rotationDeg: 0 } },
  ]);
  const sourceProject = ProjectSchema.parse({ ...rigged, characters: rigged.characters.map(character =>
    character.id === f.characterId ? { ...character, actions: [sourceAction] } : character) });
  const source = adaptiveCharacterOf(sourceProject, f.characterId);
  const targetProject = new CharacterService().createAdaptiveParts(sourceProject, {
    name: 'Recipient', parts: [{ ...adaptivePartsFixture(IDS.assetChar)[0]!, partId: targetPartId, displayName: source.parts[0]!.displayName }],
  });
  const targetId = targetProject.characters.at(-1)!.id;
  const targetRig = withBones(targetProject, targetId, [
    { id: targetRoot, parentBoneId: null, semanticSlot: 'root', restLocal: { x: 0, y: 0, rotationDeg: 0 } },
    { id: targetHand, parentBoneId: targetRoot, semanticSlot: 'hand.L', length: 40, restLocal: { x: 40, y: 0, rotationDeg: 0 } },
  ]);
  const { project, layer } = new LayerService().createFromAdaptiveCharacter(targetRig, f.shotId, targetId, { x: 100, y: 200 });
  const target = adaptiveCharacterOf(project, targetId);
  const rules = suggestCharacterMotionMapping(source, sourceAction, target);
  const boneRules = suggestCharacterBoneMotionMapping(source, sourceAction, target);
  const secondHand = { ...target.bones![1]!, id: crypto.randomUUID() };
  const ambiguous = suggestCharacterBoneMotionMapping(source, sourceAction, { ...target, bones: [...target.bones!, secondHand] });
  expect(ambiguous.map(rule => rule.targetBoneId)).toEqual([undefined, undefined]);
  expect(boneRules.map(rule => rule.targetBoneId)).toEqual([targetHand, undefined]);
  const input = { sourceCharacterId: f.characterId, sourceActionId: sourceAction.id, rules };
  const command = {
    name: 'motion.mapping.apply', session: { sessionId: crypto.randomUUID(), projectId: project.id, instanceId: 1 },
    expectedRevision: 0, shotId: f.shotId, layerId: layer.id, startMs: 0,
    sourceCharacterId: f.characterId, sourceActionId: sourceAction.id,
  } as const;
  expect(DesktopAutomationCommandSchema.safeParse({ ...command, rules: [] }).success).toBe(false);
  const parsed = DesktopAutomationCommandSchema.parse({ ...command, rules: [], boneRules, allowPartial: true });
  if (parsed.name !== 'motion.mapping.apply') throw new Error('Unexpected motion command');
  expect(prepareMotionMapping(project, parsed).receipt.missingSourceBoneIds).toEqual([sourceFoot]);
  const plan = planMappedCharacterMotion(project, f.shotId, layer.id, 0, { ...input, boneRules });
  expect(plan.missingSourceBoneIds).toEqual([sourceFoot]);
  expect(plan.endMs).toBe(500);
  expect(adaptiveCharacterOf(plan.project, f.characterId)).toEqual(source);
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(plan.project)));
  const loaded = adaptiveCharacterOf(reopened, targetId);
  const mapped = loaded.actions![0]!;
  expect(mapped).toMatchObject({
    tracks: [{ partId: targetPartId, property: 'transform.offsetY' }],
    boneTracks: [{ boneId: targetHand, property: 'transform.offsetY', keys: [
      expect.objectContaining({ timeMs: 0, interpolationToNext: 'ease-in' }),
      expect.objectContaining({ timeMs: 500, value: 20 }),
    ] }],
  });
  expect(loaded.motionMappings?.[0]?.boneRules).toEqual(boneRules);
  const shot = reopened.shots.find(item => item.id === f.shotId)!;
  const evaluated = evaluateShotAtTime(shot, 250, reopened).layers.find(item => item.id === layer.id)!;
  expect(evaluated.layeredCharacterAction?.action.id).toBe(mapped.id);
  expect(evaluated.characterBonePose?.find(entry => entry.boneId === targetHand)?.values.offsetY).toBeGreaterThan(0);
  const repeat = planMappedCharacterMotion(reopened, f.shotId, layer.id, 750, input);
  expect(adaptiveCharacterOf(repeat.project, targetId).actions).toHaveLength(1);
  const partsOnly = planMappedCharacterMotion(project, f.shotId, layer.id, 0,
    { ...input, boneRules: boneRules.map(rule => ({ ...rule, targetBoneId: undefined })) });
  expect(adaptiveCharacterOf(partsOnly.project, targetId).actions![0]).not.toHaveProperty('boneTracks');
  const boneOnly = planMappedCharacterMotion(project, f.shotId, layer.id, 0, { ...input, rules: [], boneRules });
  expect(adaptiveCharacterOf(boneOnly.project, targetId).actions![0]).toMatchObject({ tracks: [], boneTracks: [{ boneId: targetHand }] });
});
