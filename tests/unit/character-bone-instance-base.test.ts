import { describe, expect, it } from 'vitest';
import {
  CharacterBoneService, CharacterEndEffectorLockService, CharacterPartAttachmentEventService, LayerService, ProjectSchema, ShotService,
  characterBonePoseValues, characterBoneWorldRestTransforms, characterEndEffectorLayerStageMatrix, evaluateShotAtTime, planCharacterBodyPose, resolveLayerAttachmentTargets,
  resolveCharacterPartInstanceVisualSelection, resolveLayerVisualParts, saveCharacterBodyPose, upsertCharacterActionEvent, type Project,
} from '../../src/domain';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { evaluateExportShotAtTime, evaluateFormalExportFrame } from '../../src/export-renderer/evaluateExportShotAtTime';
import { adaptiveCharacterOf, buildBoneFixture, buildLegPairFixture, LEG_PAIR_BONE_IDS, withBones } from '../helpers/boneTreeFixtures';

import { CharacterPartInstanceService } from '../../src/domain/services/CharacterPartInstanceService';
import { buildVectorSkinFixture, withVectorSkin } from '../helpers/vectorSkinFixtures';
import { IDS } from './domain/testProject';

const ROOT = 'a6201642-0000-4000-8000-000000000001';
const CHILD = 'a6201642-0000-4000-8000-000000000002';
const SAVE_ID = 'a6201642-0000-4000-8000-000000000003';
const bones = new CharacterBoneService();

function instanceFixture() {
  const base = buildBoneFixture(3);
  const withRig = withBones(base.project, base.characterId, [{
    id: ROOT, parentBoneId: null, restLocal: { x: 320, y: 320, rotationDeg: 0 }, partId: base.partIds[0],
  }, {
    id: CHILD, parentBoneId: ROOT, restLocal: { x: 120, y: 0, rotationDeg: 0 }, partId: base.partIds[1],
    minDeg: -45, maxDeg: 45,
  }]);
  const b = new LayerService().createFromAdaptiveCharacter(withRig, base.shotId, base.characterId, { x: 820, y: 500 });
  return { ...base, project: b.project, layerB: b.layer.id };
}
function evaluated(project: Project, layerId: string, timeMs = 0) {
  return evaluateShotAtTime(project.shots[0]!, timeMs, project).layers.find(layer => layer.id === layerId)!;
}
function layerOf(project: Project, layerId: string) {
  return project.shots[0]!.layers.find(layer => layer.id === layerId)!;
}
function localMatrix(project: Project, layerId: string, partId: string, timeMs = 0) {
  const shot = project.shots[0]!;
  const layer = evaluated(project, layerId, timeMs);
  return resolveLayerVisualParts(project, shot, layer, timeMs).parts.find(part => part.partId.endsWith(partId))?.imageTransform;
}

describe('#1642 instance Bone base pose', () => {
  it('poses A with FK and attachments but never creates a frozen Clip or changes B/definition; undo/reopen preserve exact output', () => {
    const rig = instanceFixture();
    const address = { shotId: rig.shotId, layerId: rig.layerId, boneId: ROOT, timeMs: 0, autoKey: false };
    const editor = new EditorProjectStore();
    editor.open('/tmp/bone-instance-base', rig.project);
    const before = localMatrix(rig.project, rig.layerId, rig.partIds[1]!);
    const beforeB = localMatrix(rig.project, rig.layerB, rig.partIds[1]!);
    editor.editProject(project => bones.applyBonePose(project, address, {
      'transform.offsetX': 36, 'transform.rotationDeg': 90, 'transform.scaleX': 2,
    }), '摆角色实例骨骼');
    const after = editor.getSnapshot()!.project;
    const authored = layerOf(after, rig.layerId);
    expect(authored.shotMotion).toBeUndefined();
    expect(authored.characterBoneBasePose?.[ROOT]).toEqual({
      offsetX: 36, offsetY: 0, rotationDeg: 90, scaleX: 2, scaleY: 1,
    });
    const a = evaluated(after, rig.layerId);
    expect(a.characterBonePose?.find(pose => pose.boneId === CHILD)?.world).toMatchObject({ tx: 356, ty: 560 });
    expect(characterBonePoseValues(after, address)['transform.rotationDeg']).toBe(90);
    expect(characterBonePoseValues(after, { ...address, autoKey: true })['transform.rotationDeg']).toBe(0);
    const attachment = resolveLayerAttachmentTargets(after, authored, a).find(candidate =>
      candidate.target.kind === 'character-part' && candidate.target.partId === rig.partIds[1]);
    expect(attachment?.transform).toEqual(localMatrix(after, rig.layerId, rig.partIds[1]!));
    expect(attachment?.transform).not.toEqual(before);
    expect(localMatrix(after, rig.layerB, rig.partIds[1]!)).toEqual(beforeB);
    expect(after.characters).toEqual(rig.project.characters);
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(after)));
    const output = evaluateFormalExportFrame(reopened, reopened.shots[0]!, 0, []).evaluatedShot.layers.find(layer => layer.id === rig.layerId);
    expect(output?.characterBonePose).toEqual(a.characterBonePose);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    editor.undo();
    expect(localMatrix(editor.getSnapshot()!.project, rig.layerId, rig.partIds[1]!)).toEqual(before);
    editor.redo();
    expect(localMatrix(editor.getSnapshot()!.project, rig.layerId, rig.partIds[1]!)).toEqual(attachment?.transform);
    expect(bones.applyBonePose(after, address, { 'transform.rotationDeg': 90 })).toBe(after);
  });

  it('combines independent base and animated channels once while enforcing effective joint limits', () => {
    const rig = instanceFixture();
    const address = { shotId: rig.shotId, layerId: rig.layerId, boneId: CHILD, timeMs: 1000 };
    const staticPose = bones.applyBonePose(rig.project, { ...address, autoKey: false }, {
      'transform.rotationDeg': 30, 'transform.scaleX': 2, 'transform.offsetY': 12,
    });
    const mixed = bones.applyBonePose(staticPose, address, {
      'transform.rotationDeg': 40, 'transform.scaleX': 3, 'transform.offsetY': 20,
    });
    expect(characterBonePoseValues(mixed, address)).toMatchObject({
      'transform.rotationDeg': 15, 'transform.scaleX': 3, 'transform.offsetY': 20,
    });
    const visible = (ms: number) => evaluated(mixed, rig.layerId, ms).characterBonePose?.find(pose => pose.boneId === CHILD)?.values;
    expect(visible(1000)).toMatchObject({ rotationDeg: 45, scaleX: 6, offsetY: 32 });
    expect(visible(0)).toMatchObject({ rotationDeg: 30, scaleX: 2, offsetY: 12 });
    expect(visible(500)).toMatchObject({ rotationDeg: 37.5, scaleX: 4, offsetY: 22 });
    const reset = bones.resetBonePose(mixed, { ...address, autoKey: false });
    expect(layerOf(reset, rig.layerId).characterBoneBasePose).toBeUndefined();
    expect(layerOf(reset, rig.layerId).shotMotion).toEqual(layerOf(mixed, rig.layerId).shotMotion);
  });

  it('clamps pasted relative keys against the receiving instance without changing either base', () => {
    const rig = instanceFixture();
    const from = { shotId: rig.shotId, layerId: rig.layerId, boneId: CHILD, timeMs: 500 };
    const to = { ...from, layerId: rig.layerB };
    const property = 'transform.rotationDeg';
    const baseA = bones.applyBonePose(rig.project, { ...from, autoKey: false }, { [property]: 30 });
    const original = bones.applyBonePose(baseA, from, { [property]: -60 });
    const pose = characterBonePoseValues(original, from);
    const baseB = bones.applyBonePose(original, { ...to, autoKey: false }, { [property]: -30 });
    const pasted = bones.pasteBonePose(baseB, { ...to, targetTimeMs: 1000, pose });
    expect(characterBonePoseValues(pasted, { ...to, timeMs: 1000 })[property]).toBe(-15);
    const effective = evaluated(pasted, rig.layerB, 1000).characterBonePose?.find(bone => bone.boneId === CHILD)?.values;
    expect(effective?.rotationDeg).toBe(-45);
    expect(layerOf(pasted, rig.layerId)).toEqual(layerOf(baseB, rig.layerId));
    expect(layerOf(pasted, rig.layerB).characterBoneBasePose).toEqual(layerOf(baseB, rig.layerB).characterBoneBasePose);
    expect(pasted.characters).toEqual(baseB.characters);

    const zero = bones.pasteBonePose(original, { ...to, targetTimeMs: 1000, pose });
    expect(characterBonePoseValues(zero, { ...to, timeMs: 1000 })[property]).toBe(-45);
    expect(layerOf(zero, rig.layerB).characterBoneBasePose).toBeUndefined();
    const precise = 0.123456789;
    const exact = bones.pasteBonePose(original, { ...from, targetTimeMs: 1000, pose: { ...pose, [property]: precise } });
    expect(characterBonePoseValues(exact, { ...from, timeMs: 1000 })[property]).toBe(precise);
    expect(bones.applyBonePose(exact, { ...from, timeMs: 1000 }, { [property]: precise })).toBe(exact);

  });

  it('reuses formal end-effector solving from the composed base, without writes to keys for a static gesture', () => {
    const rig = buildLegPairFixture();
    const { pelvis, leftFoot, leftThigh } = LEG_PAIR_BONE_IDS;
    const address = { shotId: rig.shotId, layerId: rig.layerId, timeMs: 0 };
    const locks = new CharacterEndEffectorLockService();
    const baseThigh = bones.applyBonePose(rig.project, { ...address, boneId: leftThigh, autoKey: false }, { 'transform.rotationDeg': 14 });
    const relativeThigh = bones.applyBonePose(rig.project, { ...address, boneId: leftThigh }, { 'transform.rotationDeg': 14 });
    const firstFoot = evaluated(baseThigh, rig.layerId).characterBonePose?.find(pose => pose.boneId === leftFoot);
    if (!firstFoot) throw new Error('Expected the evaluated foot');
    const lockInput = { boneId: leftFoot, space: 'character' as const, target: { x: firstFoot.world.tx, y: firstFoot.world.ty }, weight: 0.5 };
    const staticLocked = locks.addLock(baseThigh, address, lockInput);
    const keyLocked = locks.addLock(relativeThigh, address, lockInput);
    const movedBase = locks.applyBonePoseWithLocks(staticLocked, { ...address, boneId: pelvis, autoKey: false }, { 'transform.offsetY': 18 });
    const movedKeys = bones.applyBonePose(keyLocked, { ...address, boneId: pelvis }, { 'transform.offsetY': 18 });
    expect(layerOf(movedBase, rig.layerId).shotMotion).toEqual(layerOf(staticLocked, rig.layerId).shotMotion);
    expect(evaluated(movedBase, rig.layerId).characterBonePose).toEqual(evaluated(movedKeys, rig.layerId).characterBonePose);
    expect(locks.applyBonePoseWithLocks(movedBase, { ...address, boneId: pelvis, autoKey: false }, { 'transform.offsetY': 18 })).toBe(movedBase);
    const solvedBase = locks.solveAtFrame(movedBase, address);
    const solvedKeys = locks.solveAtFrame(movedKeys, address);
    const read = (p: Project) => characterBonePoseValues(p, { ...address, boneId: leftThigh })['transform.rotationDeg'];
    expect(read(solvedBase) + 14).toBeCloseTo(read(solvedKeys), 8);
    const tip = (p: Project) => evaluated(p, rig.layerId).characterBonePose?.find(pose => pose.boneId === leftFoot)!.world;
    expect(tip(solvedBase)?.tx).toBeCloseTo(tip(solvedKeys)!.tx, 8);
    expect(tip(solvedBase)?.ty).toBeCloseTo(tip(solvedKeys)!.ty, 8);
  });

  it('applies the half-weight foot lock once to the mixed action pose, including after reopening and export', () => {
    const rig = buildLegPairFixture();
    const { pelvis, leftFoot, leftThigh } = LEG_PAIR_BONE_IDS;
    const address = { shotId: rig.shotId, layerId: rig.layerId, timeMs: 500 };
    const locks = new CharacterEndEffectorLockService();
    const bent = bones.applyBonePose(rig.project, { ...address, boneId: leftThigh, autoKey: false },
      { 'transform.rotationDeg': 18 });
    const target = evaluated(bent, rig.layerId, 500).characterBonePose!.find(pose => pose.boneId === leftFoot)!.world;
    const locked = locks.addLock(bent, address, { boneId: leftFoot, space: 'character',
      target: { x: target.tx, y: target.ty }, weight: 0.5 });
    const expected = bones.applyBonePose(locked, { ...address, boneId: pelvis, autoKey: true },
      { 'transform.offsetY': 18 });
    const actionId = 'a6201642-0000-4000-8000-000000000004';
    const authored = ProjectSchema.parse({ ...locked, characters: locked.characters.map(character => character.id !== rig.characterId
      ? character : { ...character, actions: [{ id: actionId, kind: 'layered', name: '根骨抬升',
        tracks: [], boneTracks: [{ boneId: pelvis, property: 'transform.offsetY', keys: [
          { timeMs: 0, value: 0, interpolationToNext: 'linear' },
          { timeMs: 500, value: 36, interpolationToNext: 'linear' },
        ] }] }] }) });
    const mixed = upsertCharacterActionEvent(authored, rig.shotId, rig.layerId,
      { actionId, startMs: 0, endMs: 1000, weight: 0.5, blend: { priority: 9 } });
    const expectedLayer = evaluated(expected, rig.layerId, 500);
    expect(evaluated(mixed, rig.layerId, 500).characterBonePose).toEqual(expectedLayer.characterBonePose);
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(mixed)));
    const exported = evaluateExportShotAtTime(reopened, reopened.shots[0]!, 500).layers.find(layer => layer.id === rig.layerId)!;
    expect(exported.characterBonePose).toEqual(expectedLayer.characterBonePose);
  });

  it('pins a base-only pose in one command and keeps the foot fixed when the static root moves', () => {
    const rig = buildLegPairFixture();
    const bare = structuredClone(rig.project);
    delete layerOf(bare, rig.layerId).shotMotion;
    const { pelvis, leftFoot, leftThigh, leftShin } = LEG_PAIR_BONE_IDS;
    const address = { shotId: rig.shotId, layerId: rig.layerId, timeMs: 0 };
    const posed = bones.applyBonePose(
      bones.applyBonePose(bare, { ...address, boneId: leftThigh, autoKey: false }, { 'transform.rotationDeg': 25 }),
      { ...address, boneId: leftShin, autoKey: false }, { 'transform.rotationDeg': -35 },
    );
    expect(layerOf(posed, rig.layerId).shotMotion).toBeUndefined();
    const locks = new CharacterEndEffectorLockService();
    const editor = new EditorProjectStore();
    editor.open('/tmp/lock-base-only', posed);
    const pin = locks.pinFromCurrentPose(posed, address, { boneId: leftFoot, space: 'stage' });
    const lockedLayer = layerOf(pin.project, rig.layerId);
    expect(lockedLayer.shotMotion?.adaptiveBasis).toBeDefined();
    expect(lockedLayer.shotMotion?.tracks).toEqual([]);
    expect(lockedLayer.characterBoneBasePose).toEqual(layerOf(posed, rig.layerId).characterBoneBasePose);
    editor.updateProject(pin.project, '固定基础姿势末端');
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    editor.undo();
    expect(layerOf(editor.getSnapshot()!.project, rig.layerId).shotMotion).toBeUndefined();
    expect(layerOf(editor.getSnapshot()!.project, rig.layerId).endEffectorLocks).toBeUndefined();
    editor.redo();
    const moved = locks.applyBonePoseWithLocks(editor.getSnapshot()!.project, {
      ...address, boneId: pelvis, autoKey: false,
    }, { 'transform.offsetY': 8 });
    expect(layerOf(moved, rig.layerId).shotMotion?.tracks).toEqual([]);
    const after = evaluated(moved, rig.layerId);
    const tip = after.characterBonePose?.find(pose => pose.boneId === leftFoot);
    if (!tip || !lockedLayer.shotMotion?.adaptiveBasis) throw new Error('Expected evaluated pinned tip');
    const matrix = characterEndEffectorLayerStageMatrix(after, lockedLayer.shotMotion.adaptiveBasis.fixedCharacterCenter);
    const x = matrix.a * tip.world.tx + matrix.c * tip.world.ty + matrix.tx;
    const y = matrix.b * tip.world.tx + matrix.d * tip.world.ty + matrix.ty;
    expect(Math.hypot(x - pin.lock.target.x, y - pin.lock.target.y)).toBeLessThan(0.75);
    const explicit = locks.addLock(posed, address, {
      boneId: leftFoot, space: 'stage', target: pin.lock.target,
    });
    expect(layerOf(explicit, rig.layerId).shotMotion).toEqual(lockedLayer.shotMotion);
    expect(evaluated(explicit, rig.layerId).characterBonePose).toEqual(evaluated(pin.project, rig.layerId).characterBonePose);
  });

  it('applies a posed replacement through exactly one deformation path and leaves shared skin weights intact', () => {
    const fixture = buildVectorSkinFixture();
    const skin = withVectorSkin(fixture).project;
    const bound = bones.bindBonePart(skin, fixture.characterId, fixture.boneIds[0], fixture.sleevePartId);
    const address = { shotId: fixture.shotId, layerId: fixture.layerId, boneId: fixture.boneIds[0], timeMs: 0 };
    const changes = { 'transform.rotationDeg': 34 };
    const fromBase = bones.applyBonePose(bound, { ...address, autoKey: false }, changes);
    const fromKeys = bones.applyBonePose(bound, address, changes);
    const part = (value: Project) => {
      const evaluatedLayer = evaluated(value, fixture.layerId);
      return resolveLayerVisualParts(value, value.shots[0]!, evaluatedLayer, 0).parts.find(item => item.partId.endsWith(fixture.sleevePartId));
    };
    expect(layerOf(fromBase, fixture.layerId).shotMotion).toBeUndefined();
    expect(part(fromBase)?.vectorSkin?.deformed).toBe(true);
    expect(part(fromBase)).toEqual(part(fromKeys));
    const replace = new CharacterPartInstanceService();
    const input = { ...address, partId: fixture.sleevePartId };
    const request = { ...input, allowRigidFallback: true, source: {
      kind: 'image' as const, assetId: IDS.assetChar2,
      imageMapping: { sourceWidth: 640, sourceHeight: 640, crop: { x: 0, y: 0, width: 640, height: 640 }, exportScale: 1 },
    } };
    const baseReplacement = replace.replace(fromBase, request);
    const keyReplacement = replace.replace(fromKeys, request);
    expect(part(baseReplacement)).toEqual(part(keyReplacement));
    expect(part(baseReplacement)?.vectorSkin).toBeUndefined();
    expect(baseReplacement.characters).toBe(fromBase.characters);
    expect(part(replace.restore(baseReplacement, input))).toEqual(part(fromBase));
  });

  it('suspends an approved rigid replacement when its binding is removed, without dropping its static or point data', () => {
    const fixture = buildVectorSkinFixture();
    const { project } = withVectorSkin(fixture);
    const boneId = fixture.boneIds[0];
    const bound = bones.bindBonePart(project, fixture.characterId, boneId, fixture.sleevePartId);
    const target = { shotId: fixture.shotId, layerId: fixture.layerId, partId: fixture.sleevePartId };
    const source = {
      kind: 'image' as const, assetId: IDS.assetChar2,
      imageMapping: { sourceWidth: 640, sourceHeight: 640, crop: { x: 0, y: 0, width: 640, height: 640 }, exportScale: 1 },
    };
    const swap = new CharacterPartInstanceService();
    const events = new CharacterPartAttachmentEventService();
    const staticSwap = swap.replace(bound, { ...target, source, allowRigidFallback: true });
    const authored = events.setSource(staticSwap, { ...target, timeMs: 42, source, allowRigidFallback: true });
    const getPart = (value: Project, ms: number) => resolveLayerVisualParts(value, value.shots[0]!, evaluated(value, fixture.layerId, ms), ms)
      .parts.find(item => item.partId.endsWith(fixture.sleevePartId));
    expect(getPart(authored, 42)?.assetId).toBe(IDS.assetChar2);
    const removed = bones.bindBonePart(authored, fixture.characterId, boneId, null);
    const evaluatedLayer = evaluated(removed, fixture.layerId, 42);
    const diagnostic = resolveCharacterPartInstanceVisualSelection(
      removed, layerOf(removed, fixture.layerId), adaptiveCharacterOf(removed, fixture.characterId),
      fixture.sleevePartId, evaluatedLayer.characterPartAttachments?.[0],
    );
    expect(diagnostic).toEqual({ origin: 'definition', deformationIssue: 'missing-rigid-binding' });
    expect(getPart(removed, 0)?.source.kind).toBe('adaptive-part-fla-graphic');
    expect(getPart(removed, 42)?.source.kind).toBe('adaptive-part-fla-graphic');
    expect(layerOf(removed, fixture.layerId).characterPartOverrides).toEqual(layerOf(authored, fixture.layerId).characterPartOverrides);
    expect(removed.shots[0]!.timelineEvents).toEqual(authored.shots[0]!.timelineEvents);
    const rebound = bones.bindBonePart(removed, fixture.characterId, boneId, fixture.sleevePartId);
    expect(getPart(rebound, 42)?.assetId).toBe(IDS.assetChar2);
    expect(adaptiveCharacterOf(rebound, fixture.characterId).vectorSkins).toEqual(adaptiveCharacterOf(project, fixture.characterId).vectorSkins);
  });

  it('does not silently downgrade an existing bitmap after a definition gains a new two-Bone skin', () => {
    const fixture = buildVectorSkinFixture();
    const boneId = fixture.boneIds[0];
    const target = { shotId: fixture.shotId, layerId: fixture.layerId, partId: fixture.sleevePartId };
    const source = {
      kind: 'image' as const, assetId: IDS.assetChar2,
      imageMapping: { sourceWidth: 640, sourceHeight: 640, crop: { x: 0, y: 0, width: 640, height: 640 }, exportScale: 1 },
    };
    const swap = new CharacterPartInstanceService();
    const authored = swap.replace(fixture.project, { ...target, source });
    const bound = bones.bindBonePart(authored, fixture.characterId, boneId, fixture.sleevePartId);
    const newlySkinned = withVectorSkin({ ...fixture, project: bound }).project;
    const selected = resolveCharacterPartInstanceVisualSelection(
      newlySkinned, layerOf(newlySkinned, fixture.layerId), adaptiveCharacterOf(newlySkinned, fixture.characterId), fixture.sleevePartId,
    );
    expect(selected).toEqual({ origin: 'definition', deformationIssue: 'incompatible-skin' });
    const getSource = (value: Project) => resolveLayerVisualParts(value, value.shots[0]!, evaluated(value, fixture.layerId), 0)
      .parts.find(item => item.partId.endsWith(fixture.sleevePartId))?.source.kind;
    expect(getSource(authored)).toBe('adaptive-part');
    expect(getSource(newlySkinned)).toBe('adaptive-part-fla-graphic');
    expect(() => swap.replace(newlySkinned, { ...target, source })).toThrow(/刚性骨骼绑定/u);
    expect(getSource(swap.replace(newlySkinned, { ...target, source, allowRigidFallback: true }))).toBe('adaptive-part');
    expect(getSource(swap.restore(newlySkinned, target))).toBe('adaptive-part-fla-graphic');
  });

  it('captures a partial Bone-only library pose and applies it to another instance base or relative frame', () => {
    const rig = instanceFixture();
    const input = { shotId: rig.shotId, layerId: rig.layerId, timeMs: 500 };
    const a = bones.applyBonePose(rig.project, { ...input, boneId: CHILD, autoKey: false }, { 'transform.rotationDeg': 26 });
    const saved = saveCharacterBodyPose(a, { ...input, boneIds: [CHILD] }, '仅手肘', [], () => SAVE_ID);
    const childA = evaluated(saved, rig.layerId, 500).characterBonePose?.find(pose => pose.boneId === CHILD);
    if (!childA) throw new Error('Expected the captured elbow');
    const stored = saved.characters.find(character => character.id === rig.characterId);
    expect(stored?.mode === 'adaptive-parts' && stored.bodyPoses?.[0]).toMatchObject({
      id: SAVE_ID, parts: [], bones: [{ boneId: CHILD, pose: { rotationDeg: 26 } }],
    });
    const toBaseB = planCharacterBodyPose(saved, { ...input, layerId: rig.layerB, autoKey: false }, SAVE_ID).project;
    expect(layerOf(toBaseB, rig.layerB).shotMotion).toBeUndefined();
    expect(evaluated(toBaseB, rig.layerB, 500).characterBonePose?.find(pose => pose.boneId === CHILD)).toEqual(childA);
    const b10 = bones.applyBonePose(saved, { ...input, layerId: rig.layerB, boneId: CHILD, autoKey: false }, { 'transform.rotationDeg': 10 });
    const toKeyB = planCharacterBodyPose(b10, { ...input, layerId: rig.layerB }, SAVE_ID).project;
    expect(characterBonePoseValues(toKeyB, { ...input, layerId: rig.layerB, boneId: CHILD })['transform.rotationDeg']).toBe(16);
    expect(evaluated(toKeyB, rig.layerB, 500).characterBonePose?.find(pose => pose.boneId === CHILD)).toEqual(childA);
    expect(evaluated(toKeyB, rig.layerB, 0).characterBonePose?.find(pose => pose.boneId === CHILD)?.values.rotationDeg).toBe(10);
    const templated = new ShotService().saveShotTemplate(toKeyB, rig.shotId, { name: '骨骼姿势模板' });
    expect(templated.shotTemplates?.at(-1)?.snapshot.layers.some(layer => layer.characterBoneBasePose?.[CHILD])).toBe(true);
    const deleted = bones.deleteBone(templated, rig.characterId, CHILD);
    expect(layerOf(deleted, rig.layerId).characterBoneBasePose).toBeUndefined();
    expect(layerOf(deleted, rig.layerB).shotMotion?.tracks).toEqual([]);
    expect(deleted.shotTemplates?.at(-1)?.snapshot.layers.some(layer => layer.characterBoneBasePose?.[CHILD])).toBe(false);
    const after = deleted.characters.find(character => character.id === rig.characterId);
    expect(after?.mode === 'adaptive-parts' && after.bodyPoses).toEqual([]);
  });
});


describe('#1642 safe professional reparent', () => {
  it.each([true, false])('keeps Bone and descendant rest pivots/angles (inherits rotation %s) and retains authored references', (inheritRotation) => {
    const rig = buildBoneFixture(3);
    const alternate = 'a6201642-0000-4000-8000-000000000004';
    const moved = 'a6201642-0000-4000-8000-000000000005';
    const grandchild = 'a6201642-0000-4000-8000-000000000006';
    const created = withBones(rig.project, rig.characterId, [
      { id: ROOT, parentBoneId: null, restLocal: { x: 50, y: 100, rotationDeg: 25 } },
      { id: CHILD, parentBoneId: ROOT, restLocal: { x: 10, y: 60, rotationDeg: 20 } },
      { id: alternate, parentBoneId: ROOT, restLocal: { x: 80, y: -10, rotationDeg: -40 } },
      { id: moved, parentBoneId: CHILD, restLocal: { x: 30, y: -10, rotationDeg: 10 }, partId: rig.partIds[0], inheritRotation },
      { id: grandchild, parentBoneId: moved, restLocal: { x: 21, y: 13, rotationDeg: -28 } },
    ]);
    const edit = { shotId: rig.shotId, layerId: rig.layerId, boneId: moved, timeMs: 500 };
    const posed = bones.applyBonePose(created, { ...edit, autoKey: false }, { 'transform.rotationDeg': 15 });
    const keyed = bones.applyBonePose(posed, edit, { 'transform.rotationDeg': 24 });
    const rest = (project: Project) => characterBoneWorldRestTransforms(adaptiveCharacterOf(project, rig.characterId))!;
    expect(bones.reparentBone(keyed, rig.characterId, moved, CHILD)).toBe(keyed);
    expect(() => bones.reparentBone(keyed, rig.characterId, moved, grandchild)).toThrow(/自身或下级/u);
    expect(() => bones.reparentBone(keyed, rig.characterId, moved, moved)).toThrow(/自身或下级/u);
    expect(() => bones.reparentBone(keyed, rig.characterId, moved, null)).toThrow(/第二个根/u);
    expect(() => bones.reparentBone(keyed, rig.characterId, ROOT, alternate)).toThrow(/根骨骼/u);
    expect(() => bones.reparentBone(keyed, rig.characterId, moved, SAVE_ID)).toThrow(/不属于此角色/u);
    const reparented = bones.reparentBone(keyed, rig.characterId, moved, alternate);
    const movedBone = adaptiveCharacterOf(reparented, rig.characterId).bones?.find(bone => bone.id === moved);
    expect(movedBone).toMatchObject({ id: moved, parentBoneId: alternate, partId: rig.partIds[0], inheritRotation });
    for (const id of [ROOT, CHILD, alternate, moved, grandchild]) {
      const old = rest(keyed).get(id)!;
      const next = rest(reparented).get(id)!;
      for (const key of ['a', 'b', 'c', 'd', 'tx', 'ty'] as const) expect(next[key]).toBeCloseTo(old[key], 9);
    }
    expect(layerOf(reparented, rig.layerId)).toEqual(layerOf(keyed, rig.layerId));
  });

  it('rejects changing an authored end-effector chain even when the lock only exists in a saved template', () => {
    const rig = buildLegPairFixture();
    const { leftFoot, leftShin, rightShin, rightThigh } = LEG_PAIR_BONE_IDS;
    const locks = new CharacterEndEffectorLockService();
    const address = { shotId: rig.shotId, layerId: rig.layerId };
    const locked = locks.addLock(rig.project, address, { boneId: leftFoot, space: 'character', target: { x: 420, y: 540 } });
    const lockId = layerOf(locked, rig.layerId).endEffectorLocks![0]!.id;
    expect(() => bones.reparentBone(locked, rig.characterId, leftShin, rightThigh)).toThrow(/末端锁定/u);
    expect(() => bones.reparentBone(locked, rig.characterId, rightShin, leftFoot)).toThrow(/末端锁定/u);
    const template = new ShotService().saveShotTemplate(locked, rig.shotId, {
      name: '已校准骨链',
    });
    const onlyTemplate = locks.removeLock(template, address, lockId);
    expect(layerOf(onlyTemplate, rig.layerId).endEffectorLocks).toBeUndefined();
    expect(() => bones.reparentBone(onlyTemplate, rig.characterId, leftShin, rightThigh)).toThrow(/末端锁定/u);
  });
});
