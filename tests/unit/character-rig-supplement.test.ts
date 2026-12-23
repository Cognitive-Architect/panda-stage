import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { CharacterService, LayerService, ShotService, ProjectSchema, evaluateShotAtTime, resolveLayerVisualParts, type CharacterPart } from '../../src/domain';
import { planCharacterAppearance } from '../../src/domain/services/CharacterAppearanceService';
import { resolveEffectiveRig } from '../../src/domain/selectors/layerCharacterAppearance';
import { CharacterEndEffectorLockService } from '../../src/domain/services/CharacterEndEffectorLockService';
import { upsertCharacterActionEvent } from '../../src/domain/services/CharacterActionEventService';
import { CharacterBoneService } from '../../src/domain/services/CharacterBoneService';
import { adaptiveCharacterOf, withBones } from '../helpers/boneTreeFixtures';
import { saveAndReopenProject } from '../helpers/saveAndReopenProject';
import { IDS, buildProject } from './domain/testProject';

function fixture() {
  const initial = buildProject();
  const project = ProjectSchema.parse({ ...initial, assets: initial.assets.map(asset => ({ ...asset, sha256: 'a'.repeat(64) })) });
  const part = (id: string, order: number, x: number): CharacterPart => ({
    partId: randomUUID(), source: { kind: 'manual', sourceId: id }, displayName: id, assetId: IDS.assetChar,
    imageMapping: { sourceWidth: 640, sourceHeight: 640, crop: { x: 0, y: 0, width: 640, height: 640 }, exportScale: 1 },
    restTransform: { a: 1, b: 0, c: 0, d: 1, tx: x, ty: 0 }, drawOrder: order, visible: true,
  });
  const body = part('body', 0, 0), folded = part('folded-arm', 1, 10);
  const arm = part('right-front-arm', 1, 300), sleeve = part('sleeve', 2, 320), palm = part('right-palm', 3, 420);
  const character = new CharacterService();
  let next = character.createAdaptiveParts(project, { name: '抱臂', parts: [body, folded] });
  const original = next.characters.at(-1)!;
  const baseBone = { id: randomUUID(), parentBoneId: null, partId: body.partId, restLocal: { x: 0, y: 0, rotationDeg: 0 } };
  next = withBones(next, original.id, [baseBone]);
  const donorBody = { ...body, partId: randomUUID() };
  next = character.createAdaptiveParts(next, { name: '拆件来源', parts: [donorBody, arm, sleeve, palm] });
  const donor = next.characters.at(-1)!;
  const donorRoot = { ...baseBone, id: randomUUID(), partId: donorBody.partId };
  const upper = { id: randomUUID(), parentBoneId: donorRoot.id, partId: arm.partId, restLocal: { x: 300, y: 0, rotationDeg: 0 } };
  const cuff = { id: randomUUID(), parentBoneId: upper.id, partId: sleeve.partId, restLocal: { x: 20, y: 0, rotationDeg: 0 } };
  const wrist = { id: randomUUID(), parentBoneId: cuff.id, partId: palm.partId, semanticSlot: 'hand.R' as const, restLocal: { x: 100, y: 0, rotationDeg: 0 } };
  next = withBones(next, donor.id, [donorRoot, upper, cuff, wrist]);
  const layers = new LayerService();
  const first = layers.createFromAdaptiveCharacter(next, IDS.shot, original.id, { x: 800, y: 500 });
  const second = layers.createFromAdaptiveCharacter(first.project, IDS.shot, original.id, { x: 1100, y: 500 });
  return { project: second.project, layerId: first.layer.id, otherId: second.layer.id, originalId: original.id, donorId: donor.id, body, folded, arm, sleeve, palm, baseBone, wrist };
}
const layer = (project: ReturnType<typeof fixture>['project'], id: string) => project.shots[0]!.layers.find(item => item.id === id)!;

it('supplements only the selected occurrence, retaining original motion and recovering the folded artwork after reload', async () => {
  const f = fixture();
  const before = new CharacterBoneService().applyBonePose(f.project, { shotId: IDS.shot, layerId: f.layerId, boneId: f.baseBone.id, timeMs: 500 }, { 'transform.rotationDeg': 12 });
  const scope = { kind: 'instance' as const, shotId: IDS.shot, layerId: f.layerId };
  const input = { characterId: f.originalId, rigDonorId: f.donorId, choices: [], scope,
    rigSupplement: { partIds: [f.arm.partId, f.sleeve.partId, f.palm.partId], hidePartIds: [f.folded.partId] } };
  const planned = planCharacterAppearance(before, input).project;
  expect(planned.characters).toEqual(before.characters);
  expect(layer(planned, f.otherId)).toEqual(layer(before, f.otherId));
  const current = layer(planned, f.layerId);
  const { resolveCharacterBoneList } = await import('../../src/renderer/features/characters/characterView');
  expect(resolveCharacterBoneList(planned, current).some(bone => bone.id === f.wrist.id)).toBe(true);
  expect(resolveCharacterBoneList(planned, layer(planned, f.otherId)).some(bone => bone.id === f.wrist.id)).toBe(false);
  expect(current.shotMotion?.tracks).toEqual(layer(before, f.layerId).shotMotion?.tracks);
  expect(resolveEffectiveRig(adaptiveCharacterOf(planned, f.originalId), current).parts.map(p => [p.partId, p.visible])).toEqual([
    [f.body.partId, true], [f.folded.partId, false], [f.arm.partId, true], [f.sleeve.partId, true], [f.palm.partId, true],
  ]);
  const reopened = await saveAndReopenProject(planned);
  const shot = reopened.shots[0]!;
  const evaluated = evaluateShotAtTime(shot, 500, reopened).layers.find(item => item.id === f.layerId)!;
  const parts = resolveLayerVisualParts(reopened, shot, evaluated, 500).parts;
  expect(parts.map(p => p.source.kind === 'adaptive-part' ? p.source.characterPartId : null)).toContain(f.palm.partId);
  const restored = planCharacterAppearance(reopened, { characterId: f.originalId, rigAppearance: 'restore', choices: [], scope }).project;
  expect(layer(restored, f.layerId).shotMotion?.tracks).toEqual(layer(before, f.layerId).shotMotion?.tracks);
  expect(layer(restored, f.layerId).shotMotion?.adaptiveBasis?.parts.find(p => p.target.partId === f.folded.partId)?.visible).toBe(true);
  expect(layer(restored, f.layerId).characterAppearance?.rig).toBeUndefined();
});

it('uses native attachment keys for three hand gestures and native parenting for hold/release', async () => {
  const f = fixture();
  // Three independently identified images (fixture dimensions identical).
  const third = { ...f.project.assets.find(asset => asset.id === IDS.assetChar2)!, id: randomUUID(), relativePath: 'third.png', name: '指人' };
  const baseline = ProjectSchema.parse({ ...f.project, assets: [...f.project.assets, third] });
  const scope = { kind: 'instance' as const, shotId: IDS.shot, layerId: f.layerId };
  let project = planCharacterAppearance(baseline, { characterId: f.originalId, rigDonorId: f.donorId, choices: [], scope,
    rigSupplement: { partIds: [f.arm.partId, f.sleeve.partId, f.palm.partId], hidePartIds: [f.folded.partId] } }).project;
  const { applyDesktopCharacterEdit } = await import('../../src/renderer/shell/desktopAutomationCharacter');
  for (const [timeMs, assetId] of [[250, IDS.assetChar2], [750, third.id]] as const) {
    project = applyDesktopCharacterEdit(project, { name: 'character.part.instance.edit', shotId: IDS.shot, layerId: f.layerId, partId: f.palm.partId,
      edit: { kind: 'attachment-key', mode: 'source', timeMs, source: { kind: 'image', assetId, imageMapping: f.palm.imageMapping! } } }, () => {}).project;
  }
  const boneService = new CharacterBoneService();
  project = boneService.applyBonePose(project, { shotId: IDS.shot, layerId: f.layerId, boneId: f.wrist.id, timeMs: 750 }, { 'transform.offsetX': 160 });
  project = boneService.applyBonePose(project, { shotId: IDS.shot, layerId: f.layerId, boneId: f.wrist.id, timeMs: 1250 }, { 'transform.offsetX': 250 });
  const parent = new LayerService();
  project = parent.setParentKey(project, IDS.shot, IDS.layerAsset, 500, f.layerId, { target: { kind: 'character-part', partId: f.palm.partId } });
  project = parent.setParentKey(project, IDS.shot, IDS.layerAsset, 1000, null);
  const reopened = await saveAndReopenProject(project);
  const handAsset = (timeMs: number) => {
    const shot = reopened.shots[0]!;
    const actor = evaluateShotAtTime(shot, timeMs, reopened).layers.find(item => item.id === f.layerId)!;
    return resolveLayerVisualParts(reopened, shot, actor, timeMs).parts.find(part => part.source.kind === 'adaptive-part' &&
      part.source.characterPartId === f.palm.partId)?.source;
  };
  expect(handAsset(0)).toMatchObject({ assetId: IDS.assetChar });
  expect(handAsset(500)).toMatchObject({ assetId: IDS.assetChar2 });
  expect(handAsset(750)).toMatchObject({ assetId: third.id });
  const { evaluatedLayerWorldMatrix, resolveLayerParentBindingAtTime } = await import('../../src/domain/layer-parent-space');
  const position = (timeMs: number) => evaluatedLayerWorldMatrix(evaluateShotAtTime(reopened.shots[0]!, timeMs, reopened).layers.find(row => row.id === IDS.layerAsset)!);
  expect(position(750).tx).not.toBeCloseTo(position(500).tx);
  expect(position(1250).tx).toBeCloseTo(position(1000).tx);
  expect(resolveLayerParentBindingAtTime(layer(reopened, IDS.layerAsset), 750).parentLayerId).toBe(f.layerId);
  expect(resolveLayerParentBindingAtTime(layer(reopened, IDS.layerAsset), 1250).parentLayerId).toBeUndefined();
  expect(layer(reopened, f.otherId)).toEqual(layer(baseline, f.otherId));
  expect(reopened.characters).toEqual(baseline.characters);
  const orderKeys = [f.body.partId, f.palm.partId].map(partId => ({ id: randomUUID(), type: 'character-part-order' as const,
    layerId: f.layerId, partId, drawOrder: 6, startMs: 250, endMs: 250 }));
  const withOrder = ProjectSchema.parse({ ...reopened, shots: reopened.shots.map(shot => shot.id === IDS.shot
    ? { ...shot, timelineEvents: [...shot.timelineEvents, ...orderKeys] } : shot) });
  const later = parent.updatePosition(withOrder, IDS.shot, f.otherId, { x: 1200, y: 510 });
  const restored = planCharacterAppearance(later, { characterId: f.originalId, rigAppearance: 'restore', choices: [], scope }).project;
  const restoredLayer = layer(restored, f.layerId);
  expect(restoredLayer.characterAppearance?.rig).toBeUndefined();
  expect(restoredLayer.shotMotion?.tracks.some(track => track.target.kind === 'character-bone' && track.target.boneId === f.wrist.id) ?? false).toBe(false);
  expect(restored.shots[0]!.timelineEvents.filter(event => event.type === 'character-part-attachment' && event.layerId === f.layerId)).toEqual([]);
  expect(restored.shots[0]!.timelineEvents.filter(event => event.type === 'character-part-order' && event.layerId === f.layerId)).toEqual([orderKeys[0]]);
  expect(layer(restored, f.otherId)).toEqual(layer(later, f.otherId));
  expect(restored.characters).toEqual(later.characters);
  const restoredShot = restored.shots[0]!;
  const actor = evaluateShotAtTime(restoredShot, 500, restored).layers.find(row => row.id === f.layerId)!;
  expect(resolveLayerVisualParts(restored, restoredShot, actor, 500).parts.find(part =>
    part.source.kind === 'adaptive-part' && part.source.characterPartId === f.folded.partId)?.visible).toBe(true);
});

it('rejects an incomplete selected arm chain without touching the project', () => {
  const f = fixture();
  const old = structuredClone(f.project);
  expect(() => planCharacterAppearance(f.project, { characterId: f.originalId, rigDonorId: f.donorId, choices: [],
    scope: { kind: 'instance', shotId: IDS.shot, layerId: f.layerId }, rigSupplement: { partIds: [f.palm.partId] },
  })).toThrow(/关节|映射/);
  expect(f.project).toEqual(old);
});

it('gives a part-only occurrence its first root through an exact registered body part', () => {
  const f = fixture();
  const noBones = withBones(f.project, f.originalId, []);
  const candidate = planCharacterAppearance(noBones, { characterId: f.originalId, rigDonorId: f.donorId, choices: [],
    scope: { kind: 'instance', shotId: IDS.shot, layerId: f.layerId },
    rigSupplement: { partIds: [f.arm.partId, f.sleeve.partId, f.palm.partId] },
  }).project;
  const rig = resolveEffectiveRig(adaptiveCharacterOf(candidate, f.originalId), layer(candidate, f.layerId));
  expect(rig.bones?.find(bone => bone.parentBoneId === null)?.partId).toBe(f.body.partId);
  expect(rig.bones?.some(bone => bone.id === f.wrist.id && bone.semanticSlot === 'hand.R')).toBe(true);
  expect(candidate.characters).toEqual(noBones.characters);
});

it('retains the original limb lock when withdrawing supplemental wrist bones', () => {
  const f = fixture();
  const upper = { id: randomUUID(), parentBoneId: f.baseBone.id, restLocal: { x: 0, y: 100, rotationDeg: 0 } };
  const lower = { id: randomUUID(), parentBoneId: upper.id, restLocal: { x: 0, y: 100, rotationDeg: 0 } };
  const foot = { id: randomUUID(), parentBoneId: lower.id, restLocal: { x: 0, y: 100, rotationDeg: 0 } };
  const original = withBones(f.project, f.originalId, [f.baseBone, upper, lower, foot]);
  const locks = new CharacterEndEffectorLockService();
  const before = locks.addLock(original, { shotId: IDS.shot, layerId: f.layerId },
    { boneId: foot.id, space: 'character', target: { x: 0, y: 290 } });
  const scope = { kind: 'instance' as const, shotId: IDS.shot, layerId: f.layerId };
  const planned = planCharacterAppearance(before, { characterId: f.originalId, rigDonorId: f.donorId, choices: [], scope,
    rigSupplement: { partIds: [f.arm.partId, f.sleeve.partId, f.palm.partId] }}).project;
  const originalLocks = layer(before, f.layerId).endEffectorLocks!;
  const trialLock = { id: randomUUID(), boneId: f.wrist.id, space: 'character' as const, target: { x: 420, y: 10 } };
  const trial = ProjectSchema.parse({ ...planned, shots: planned.shots.map(shot => ({ ...shot, layers: shot.layers.map(item =>
    item.id === f.layerId ? { ...item, endEffectorLocks: [...originalLocks, trialLock] } : item) })) });
  const restored = planCharacterAppearance(trial, { characterId: f.originalId, rigAppearance: 'restore', choices: [], scope }).project;
  expect(layer(restored, f.layerId).endEffectorLocks).toEqual(originalLocks);
  expect(layer(restored, f.layerId).parkedRigPerformance?.locks).toEqual([trialLock]);
});

it('refuses withdrawal while shortened timeline stores supplemental part references', () => {
  const f = fixture();
  const scope = { kind: 'instance' as const, shotId: IDS.shot, layerId: f.layerId };
  const planned = planCharacterAppearance(f.project, { characterId: f.originalId, rigDonorId: f.donorId, choices: [], scope,
    rigSupplement: { partIds: [f.arm.partId, f.sleeve.partId, f.palm.partId] }}).project;
  const order = { id: randomUUID(), type: 'character-part-order' as const,
    layerId: f.layerId, partId: f.palm.partId, drawOrder: 6, startMs: 2500, endMs: 2500 };
  const authored = ProjectSchema.parse({ ...planned, shots: planned.shots.map(shot => ({ ...shot, timelineEvents: [...shot.timelineEvents, order] })) });
  const shortened = new ShotService().setDuration(authored, IDS.shot, 1500, { nonDestructive: true });
  expect(shortened.shots[0]!.retainedBeyondDuration?.timelineEvents).toContainEqual(order);
  expect(() => planCharacterAppearance(shortened, { characterId: f.originalId, rigAppearance: 'restore', choices: [], scope })).toThrow(/恢复镜头原时长/);
  const extended = new ShotService().setDuration(shortened, IDS.shot, 3000, { nonDestructive: true });
  expect(() => planCharacterAppearance(extended, { characterId: f.originalId, rigAppearance: 'restore', choices: [], scope })).not.toThrow();
});

it('inserts only the chosen empty joint, keeps unrelated original locks and guards hidden tail withdrawal', async () => {
  const { handoffFixture } = await import('../helpers/propHandoffFixture');
  const f = handoffFixture({ withSupportPart: true });
  const donorLayer = f.project.shots.find(shot => shot.id === f.shotId)!.layers.find(row => row.id === f.input.first.actorId)!;
  if (donorLayer.source.kind !== 'character') throw Error('Expected actor');
  const donor = adaptiveCharacterOf(f.project, donorLayer.source.characterId);
  const hand = donor.bones!.find(bone => bone.id === f.input.first.handId)!;
  const elbow = donor.bones!.find(bone => bone.id === hand.parentBoneId)!;
  const foot = donor.bones!.find(bone => bone.id === f.supportBone)!;
  const spare = { id: randomUUID(), name: '未选择的独立空关节', parentBoneId: donor.bones![0]!.id, restLocal: { x: 0, y: 35, rotationDeg: 0 } };
  const ownerId = randomUUID(), voiceId = randomUUID();
  const handAction = randomUUID(), legAction = randomUUID();
  const action = (id: string, boneId: string) => ({ id, name: boneId === hand.id ? '原手动作' : '独立脚动作', kind: 'layered' as const, tracks: [],
    boneTracks: [{ boneId, property: 'transform.rotationDeg' as const, keys: [
      { timeMs: 0, value: 0, interpolationToNext: 'linear' as const }, { timeMs: 250, value: 20, interpolationToNext: 'linear' as const },
    ] }] });
  const owner = { ...donor, id: ownerId, name: '缺肘演员', defaultVoiceProfileId: voiceId, actions: [action(handAction, hand.id), action(legAction, foot.id)], bones: donor.bones!.filter(bone => bone !== elbow)
    .map(bone => bone === hand ? { ...bone, parentBoneId: elbow.parentBoneId, restLocal: { x: hand.restLocal.x + elbow.restLocal.x, y: hand.restLocal.y + elbow.restLocal.y, rotationDeg: 0 } } : bone) };
  const project = ProjectSchema.parse({ ...f.project, characters: [...f.project.characters.map(row => row.id === donor.id ? { ...donor, bones: [...donor.bones!, spare] } : row), owner],
    voiceProfiles: [...f.project.voiceProfiles, { ...f.project.voiceProfiles.find(row => row.id === donor.defaultVoiceProfileId)!, id: voiceId, characterId: ownerId }] });
  const placed = new LayerService().createFromAdaptiveCharacter(project, f.shotId, ownerId, { x: 1100, y: 500 });
  const layerId = placed.layer.id, scope = { kind: 'instance' as const, shotId: f.shotId, layerId };
  const locks = new CharacterEndEffectorLockService();
  const originalEvent = randomUUID(), independentEvent = randomUUID(), trialEvent = randomUUID();
  let before = locks.addLock(placed.project, scope, { boneId: foot.id, space: 'character', target: { x: 540, y: 440 } });
  before = upsertCharacterActionEvent(before, f.shotId, layerId, { actionId: handAction, startMs: 0, endMs: 300 }, () => originalEvent);
  before = upsertCharacterActionEvent(before, f.shotId, layerId, { actionId: legAction, startMs: 400, endMs: 700 }, () => independentEvent);
  const originalLock = layer(before, layerId).endEffectorLocks;
  const supplemented = planCharacterAppearance(before, { characterId: ownerId, rigDonorId: donor.id, choices: [], scope,
    rigSupplement: { partIds: [], jointIds: [elbow.id] } }).project;
  const effective = resolveEffectiveRig(adaptiveCharacterOf(supplemented, ownerId), layer(supplemented, layerId));
  expect(effective.bones?.some(bone => bone.id === elbow.id)).toBe(true);
  expect(effective.bones?.some(bone => bone.id === spare.id)).toBe(false);
  expect(layer(supplemented, layerId).endEffectorLocks).toEqual(originalLock);
  const currentEvents = (p: typeof before) => p.shots.find(shot => shot.id === f.shotId)!.timelineEvents.map(event => event.id);
  expect(currentEvents(supplemented)).not.toContain(originalEvent);
  expect(currentEvents(supplemented)).toContain(independentEvent);
  expect(layer(supplemented, layerId).parkedRigPerformance?.events.map(event => event.id)).toContain(originalEvent);
  const trial = upsertCharacterActionEvent(supplemented, f.shotId, layerId, { actionId: handAction, startMs: 900, endMs: 1200 }, () => trialEvent);
  const authored = new CharacterBoneService().applyBonePose(trial, { ...scope, boneId: elbow.id, timeMs: 2500, autoKey: true }, { 'transform.rotationDeg': 10 });
  const shortened = new ShotService().setDuration(authored, f.shotId, 1500, { nonDestructive: true });
  expect(shortened.shots.find(shot => shot.id === f.shotId)!.retainedBeyondDuration?.motionKeys.some(key => key.layerId === layerId && key.target.kind === 'character-bone' && key.target.boneId === elbow.id)).toBe(true);
  const restore = (p: typeof shortened) => planCharacterAppearance(p, { characterId: ownerId, choices: [], scope, rigAppearance: 'restore' }).project;
  expect(() => restore(shortened)).toThrow(/恢复镜头原时长/);
  const extended = new ShotService().setDuration(shortened, f.shotId, 3000, { nonDestructive: true });
  const restored = restore(extended);
  expect(layer(restored, layerId).endEffectorLocks).toEqual(originalLock);
  expect(currentEvents(restored)).toContain(originalEvent);
  expect(currentEvents(restored)).toContain(independentEvent);
  expect(currentEvents(restored)).not.toContain(trialEvent);
  expect(layer(restored, layerId).parkedRigPerformance?.events.map(event => event.id)).toContain(trialEvent);
  expect(layer(restored, layerId).parkedRigPerformance?.motion?.tracks.some(track => track.target.kind === 'character-bone' && track.target.boneId === elbow.id)).toBe(true);
  expect(restored.characters).toEqual(before.characters);
});
