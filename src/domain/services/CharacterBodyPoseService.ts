import { hasAdaptiveBasis } from '../models/animationCore';
import { invertAffineMatrix, multiplyAffineMatrices, type AffineMatrix2D } from '../../shared/affine-matrix';
import {
  characterFaceAndMouthPartIds, characterPartPivotInClip, composeAnimatedCharacterPartTransform,
  createCharacterPartAnimationClip, resolveCharacterActionPartBasis, resolveLayeredCharacterPartTransforms,
} from '../character-part-animation';
import { evaluateAnimationTrackAtTime, type EvaluatedAnimationValue } from '../evaluate-animation-core';
import { CHARACTER_PART_MAX_SCALE, CHARACTER_PART_MIN_SCALE } from '../constants';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { CharacterBodyPoseSchema, type CharacterBodyPose } from '../models/character';
import type { AdaptiveShotMotion, CharacterPartTargetBasis } from '../models/animationCore';
import { composeAffineMatrix, decomposeAffineMatrix, isAffineMatrixTrsSafe } from '../models/flaGraphicTimeline';
import { ProjectSchema, type Project } from '../models/project';
import { isValidFrameTime } from '../timeline/frame-grid';
import { CharacterMotionService, characterMotionValues } from './CharacterMotionService';
import { CharacterBoneService, characterBonePoseValues } from './CharacterBoneService';
import { characterBonePoseTrackValues, characterBoneProtectedPartIds, NEUTRAL_CHARACTER_BONE_POSE } from '../character-bone-pose';
import { characterPartSourcePoint, withCharacterPartInstanceBasisAdjustments } from '../character-part-instance';
import { CharacterPartInstanceAdjustmentSchema } from '../models/layer';

type PartPoseProperties = CharacterBodyPose['parts'][number]['properties'];
type PartPivot = ReturnType<typeof characterPartPivotInClip>;

function encodePartPose(delta: AffineMatrix2D, { x, y }: PartPivot): PartPoseProperties | undefined {
  if (!isAffineMatrixTrsSafe(delta)) return undefined;
  const { tx, ty, rotationDeg, scaleX, scaleY } = decomposeAffineMatrix(delta);
  if ([scaleX, scaleY].some(scale =>
    scale < CHARACTER_PART_MIN_SCALE - 1e-9 || scale > CHARACTER_PART_MAX_SCALE + 1e-9)) return undefined;
  return {
    'transform.offsetX': tx + (delta.a - 1) * x + delta.c * y,
    'transform.offsetY': ty + delta.b * x + (delta.d - 1) * y,
    'transform.rotationDeg': rotationDeg,
    'transform.scaleX': Math.min(CHARACTER_PART_MAX_SCALE, Math.max(CHARACTER_PART_MIN_SCALE, scaleX)),
    'transform.scaleY': Math.min(CHARACTER_PART_MAX_SCALE, Math.max(CHARACTER_PART_MIN_SCALE, scaleY)),
  };
}

function partPoseValues(basis: CharacterPartTargetBasis, values: PartPoseProperties): EvaluatedAnimationValue[] {
  return Object.entries(values).map(([property, value]) => ({
    target: basis.target, property: property as keyof PartPoseProperties, value,
  }));
}

function stabilizePartPose(values: PartPoseProperties, current: PartPoseProperties, keyed: boolean): PartPoseProperties {
  const snapped = { ...values };
  for (const property of Object.keys(snapped) as Array<keyof PartPoseProperties>) {
    let value = snapped[property]!;
    const before = current[property];
    if (keyed && property === 'transform.rotationDeg' && before !== undefined) {
      // Matrices can only store orientation; preserve the existing turn when
      // possible rather than creating a spurious full-spin key from decomposition.
      value += Math.round((before - value) / 360) * 360;
    }
    snapped[property] = before !== undefined && Math.abs(value - before) <= 1e-8 ? before : value;
  }
  return snapped;
}

interface BodyPoseAddress {
  shotId: string;
  layerId: string;
  timeMs: number;
  /** Defaults to animation keys for legacy callers; Stage may explicitly edit base. */
  autoKey?: boolean;
}

function resolveBodyPoseTarget(project: Project, address: BodyPoseAddress) {
  const shot = project.shots.find(({ id }) => id === address.shotId);
  const layer = shot?.layers.find(({ id }) => id === address.layerId);
  const characterId = layer?.source.kind === 'character' ? layer.source.characterId : undefined;
  const character = project.characters.find(({ id }) => id === characterId);
  if (!shot || !layer || layer.locked || character?.mode !== 'adaptive-parts') throw new Error('请选中可编辑的分件角色。');
  if (!isValidFrameTime(address.timeMs) || address.timeMs > shot.durationMs) throw new Error('请选择镜头内的有效帧。');
  const overlays = evaluateShotAtTime(shot, address.timeMs, project).layers.find(({ id }) => id === layer.id);
  const protectedIds = characterFaceAndMouthPartIds(character);
  const availableParts = new Set(character.parts.filter(({ partId, visible }) => visible && !protectedIds.has(partId) &&
    (!hasAdaptiveBasis(layer.shotMotion) || layer.shotMotion.adaptiveBasis.parts.some(basis => basis.visible && basis.target.partId === partId)))
    .map(({ partId }) => partId));
  return { character, layer, overlays, availableParts };
}

export function saveCharacterBodyPose(project: Project, address: BodyPoseAddress & { boneIds?: readonly string[] }, nameInput: string, partIds: readonly string[],
  createId: () => string = () => crypto.randomUUID()): Project {
  const { character, layer, overlays, availableParts } = resolveBodyPoseTarget(project, address);
  if (overlays?.characterAction) throw new Error('请在整人动作段外保存身体姿势。');
  const name = nameInput.trim();
  const saved = character.bodyPoses ?? [];
  if (saved.length >= 64) throw new Error('一个角色最多可保存 64 个身体姿势。');
  if (!name || name.length > 64 || saved.some(pose => pose.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
    throw new Error('请输入 1 到 64 个字符的未使用姿势名称。');
  }
  const layered = overlays?.layeredCharacterAction;
  const selected = [...new Set(partIds)].filter(id => availableParts.has(id));
  const selectedBoneIds = new Set(address.boneIds ?? []);
  const bones = (character.bones ?? []).flatMap(bone => {
    if (!selectedBoneIds.has(bone.id)) return [];
    const pose = overlays?.characterBonePose?.find(entry => entry.boneId === bone.id)?.values ?? NEUTRAL_CHARACTER_BONE_POSE;
    return [{ boneId: bone.id, pose }];
  });
  if (selectedBoneIds.size !== bones.length) throw new Error('部分骨骼已失效，请重新选择。');
  if (!selected.length && !bones.length) throw new Error('请至少选择一个可用部件或骨骼。');
  const clip = selected.length
    ? (hasAdaptiveBasis(layer.shotMotion) ? layer.shotMotion : createCharacterPartAnimationClip(project, address.shotId, layer.id))
    : undefined;
  const instanceClip = clip ? withCharacterPartInstanceBasisAdjustments(clip, layer, characterBoneProtectedPartIds(character)) : undefined;
  const transforms = layered && instanceClip
    ? resolveLayeredCharacterPartTransforms(instanceClip, character, overlays?.animationValues ?? [], layered) : undefined;
  const parts = !instanceClip || !clip ? [] : selected.flatMap(partId => {
    const partName = character.parts.find(part => part.partId === partId)?.displayName;
    const basis = clip.adaptiveBasis.parts.find(entry => entry.target.partId === partId)!;
    const fixedCenter = clip.adaptiveBasis.fixedCharacterCenter;
    const referencePivot = characterPartPivotInClip(basis, fixedCenter);
    const rest = composeAnimatedCharacterPartTransform(basis, fixedCenter, []);
    // Store the displayed TRS relative to the unadjusted geometry; the
    // destination can then solve its own base or its own relative key.
    const instanceBasis = instanceClip.adaptiveBasis.parts.find(entry => entry.target.partId === partId)!;
    const posed = transforms?.get(partId) ??
      composeAnimatedCharacterPartTransform(instanceBasis, fixedCenter, overlays?.animationValues ?? []);
    const inverse = invertAffineMatrix(rest);
    const properties = inverse ? encodePartPose(multiplyAffineMatrices(posed, inverse), referencePivot) : undefined;
    return properties ? [{ partId, partName, referencePivot, properties }] : [];
  });
  if (parts.length === 0 && bones.length === 0) {
    throw new Error('所选部件的姿态超出可保存的变换范围。请改选一帧，或缩小选区。');
  }
  const pose = CharacterBodyPoseSchema.parse({ id: createId(), name, parts, ...(bones.length ? { bones } : {}) });
  return ProjectSchema.parse({ ...project, characters: project.characters.map(entry => entry === character
    ? { ...character, bodyPoses: [...saved, pose] } : entry) });
}

export function planCharacterBodyPose(project: Project, address: BodyPoseAddress, poseId: string): {
  project: Project;
  missingPartIds: string[];
  missingBoneIds: string[];
  actionPartIds: string[];
  unrepresentablePartIds: string[];
} {
  const { character, layer, overlays, availableParts } = resolveBodyPoseTarget(project, address);
  const pose = character.bodyPoses?.find(({ id }) => id === poseId);
  if (!pose) throw new Error('该身体姿势不属于当前角色。');
  if (overlays?.characterAction) throw new Error('请在整人动作段外应用身体姿势。');
  const missingPartIds: string[] = [];
  const actionPartIds: string[] = [];
  const missingBoneIds: string[] = [];
  const unrepresentablePartIds: string[] = [];
  const service = new CharacterMotionService();
  const keyed = address.autoKey !== false;
  const protectedParts = characterBoneProtectedPartIds(character);
  const faceAndMouth = characterFaceAndMouthPartIds(character);
  const layered = overlays?.layeredCharacterAction;
  const clip = pose.parts.some(({ partId, referencePivot }) => referencePivot && availableParts.has(partId))
    ? createCharacterPartAnimationClip(project, address.shotId, address.layerId) : undefined;
  const instanceClip = keyed && clip ? withCharacterPartInstanceBasisAdjustments(clip, layer, protectedParts) : undefined;
  let next = project;
  for (const part of pose.parts) {
    const { partId } = part;
    if (!availableParts.has(partId)) {
      missingPartIds.push(partId);
      continue;
    }
    if (!keyed && protectedParts.has(partId)) {
      unrepresentablePartIds.push(partId);
      continue;
    }
    // A pose edit cannot pick an implicit owner among overlapping source tracks.
    if (layered?.mixedPartValues?.some(value =>
      value.target.kind === 'character-part' && value.target.partId === partId && value.property.startsWith('transform.'))) {
      actionPartIds.push(partId);
      continue;
    }
    const input = { ...address, partId, autoKey: keyed, editScope: 'instance' as const };
    const basis = clip?.adaptiveBasis.parts.find(entry => entry.target.partId === partId);
    const sampledValues = overlays?.animationValues ?? [];
    let writable: PartPoseProperties | undefined = { ...part.properties };
    if (part.referencePivot && clip && basis) {
      const properties = resolveBodyPosePartProperties(part, clip);
      const fixedCenter = clip.adaptiveBasis.fixedCharacterCenter;
      const desired = composeAnimatedCharacterPartTransform(basis, fixedCenter, partPoseValues(basis, properties));
      const instanceBasis = instanceClip?.adaptiveBasis.parts.find(entry => entry.target.partId === partId);
      const partAction = layered?.mixedPartValues ? layered.mixedPartActions?.get(partId) : layered?.action;
      const animatedBasis = resolveCharacterActionPartBasis(instanceBasis ?? basis, partAction, faceAndMouth);
      if (keyed) {
        const rest = composeAnimatedCharacterPartTransform(animatedBasis, fixedCenter, []);
        const inverse = invertAffineMatrix(rest);
        writable = inverse ? encodePartPose(
          multiplyAffineMatrices(desired, inverse), characterPartPivotInClip(animatedBasis, fixedCenter),
        ) : undefined;
      } else {
        const sampledAction: EvaluatedAnimationValue[] = (partAction?.tracks ?? []).flatMap(track =>
          track.partId === partId && track.property.startsWith('transform.') ? [{
            target: basis.target, property: track.property,
            value: evaluateAnimationTrackAtTime(track, layered!.localTimeMs),
          }] : []);
        writable = solveBaseBelowPartKeys(basis, animatedBasis, fixedCenter, desired, [...sampledValues, ...sampledAction]);
      }
      if (writable) writable = stabilizePartPose(writable, characterMotionValues(project, input), keyed);
    }
    if (!writable || (!keyed && !isLegalPartBase(writable, characterMotionValues(project, input)))) {
      unrepresentablePartIds.push(partId);
      continue;
    }
    const coveredProperties = keyed ? (layered?.action.tracks ?? []).filter(track =>
      track.partId === partId && track.property !== 'appearance.opacity' && track.property !== 'appearance.visible') : [];
    if (coveredProperties.some(({ property }) => Object.hasOwn(writable, property))) actionPartIds.push(partId);
    for (const { property } of coveredProperties) delete writable[property as keyof PartPoseProperties];
    next = service.apply(next, input, writable);
  }
  const boneService = new CharacterBoneService();
  for (const entry of pose.bones ?? []) {
    if (!character.bones?.some(bone => bone.id === entry.boneId)) {
      missingBoneIds.push(entry.boneId);
      continue;
    }
    const input = { ...address, boneId: entry.boneId };
    const complement = characterBonePoseValues(project, { ...input, autoKey: !keyed });
    const writable = {
      offsetX: entry.pose.offsetX - complement['transform.offsetX'],
      offsetY: entry.pose.offsetY - complement['transform.offsetY'],
      rotationDeg: entry.pose.rotationDeg - complement['transform.rotationDeg'],
      scaleX: entry.pose.scaleX / complement['transform.scaleX'],
      scaleY: entry.pose.scaleY / complement['transform.scaleY'],
    };
    next = boneService.applyBonePose(next, input,
      stabilizePartPose(characterBonePoseTrackValues(writable), characterBonePoseValues(project, input), false));
  }
  return { project: next, missingPartIds, missingBoneIds, actionPartIds, unrepresentablePartIds };
}

function solveBaseBelowPartKeys(
  basis: CharacterPartTargetBasis, animatedBasis: CharacterPartTargetBasis,
  fixedCenter: AdaptiveShotMotion['adaptiveBasis']['fixedCharacterCenter'], desired: AffineMatrix2D,
  sampledValues: readonly EvaluatedAnimationValue[],
): PartPoseProperties | undefined {
  const rest = composeAnimatedCharacterPartTransform(animatedBasis, fixedCenter, []);
  const keyed = composeAnimatedCharacterPartTransform(animatedBasis, fixedCenter, sampledValues);
  const inverseRest = invertAffineMatrix(rest);
  if (!inverseRest) return undefined;
  const keyDelta = multiplyAffineMatrices(keyed, inverseRest);
  const inverseLinear = invertAffineMatrix({ ...keyDelta, tx: 0, ty: 0 });
  if (!inverseLinear) return undefined;
  // A key rotates/scales about the *adjusted* basis pivot, then translates.
  // Remove its linear part and solve that same source point to undo its offset.
  const preKey = multiplyAffineMatrices(inverseLinear, desired);
  const pivot = animatedBasis.pivot;
  const p = characterPartSourcePoint(preKey, pivot);
  const want = characterPartSourcePoint(desired, pivot);
  const unposed = characterPartSourcePoint(rest, pivot);
  const posed = characterPartSourcePoint(keyed, pivot);
  const baseDelta = multiplyAffineMatrices({
    ...preKey, tx: preKey.tx + want.x - (posed.x - unposed.x) - p.x,
    ty: preKey.ty + want.y - (posed.y - unposed.y) - p.y,
  }, inverseRest);
  return encodePartPose(baseDelta, characterPartPivotInClip(basis, fixedCenter));
}

function isLegalPartBase(changes: PartPoseProperties, current: PartPoseProperties): boolean {
  const values = { ...current, ...changes };
  const rotationDeg = values['transform.rotationDeg'] ?? NaN;
  return CharacterPartInstanceAdjustmentSchema.safeParse({
    offsetX: values['transform.offsetX'], offsetY: values['transform.offsetY'],
    rotationDeg: ((rotationDeg + 180) % 360 + 360) % 360 - 180,
    scaleX: values['transform.scaleX'], scaleY: values['transform.scaleY'],
  }).success;
}

/** Express stored pose values around a destination part's pivot. */
export function resolveBodyPosePartProperties({ partId, properties, referencePivot }: CharacterBodyPose['parts'][number],
  clip: AdaptiveShotMotion | undefined,
): CharacterBodyPose['parts'][number]['properties'] {
  const writable = { ...properties };
  const basis = clip?.adaptiveBasis.parts.find((entry) => entry.target.partId === partId);
  if (!referencePivot || !clip || !basis) return writable;
  const pivot = characterPartPivotInClip(basis, clip.adaptiveBasis.fixedCharacterCenter);
  const dx = pivot.x - referencePivot.x;
  const dy = pivot.y - referencePivot.y;
  const { a, b, c, d } = composeAffineMatrix({ tx: 0, ty: 0, rotationDeg: properties['transform.rotationDeg'] ?? 0,
    scaleX: properties['transform.scaleX'] ?? 1, scaleY: properties['transform.scaleY'] ?? 1 });
  writable['transform.offsetX'] = (properties['transform.offsetX'] ?? 0) + (a - 1) * dx + c * dy;
  writable['transform.offsetY'] = (properties['transform.offsetY'] ?? 0) + b * dx + (d - 1) * dy;
  return writable;
}

export function deleteCharacterBodyPose(project: Project, address: BodyPoseAddress, poseId: string): Project {
  const { character } = resolveBodyPoseTarget(project, address);
  if (!character.bodyPoses?.some(({ id }) => id === poseId)) return project;
  return ProjectSchema.parse({ ...project, characters: project.characters.map(entry => entry === character
    ? { ...character, bodyPoses: character.bodyPoses!.filter(({ id }) => id !== poseId) } : entry) });
}
