import { resolveCharacterActionSourceSample } from '../character-action-source-time';
import { resolveImageSequenceReferenceFrame, resolveVideoReferenceFrame } from '../../shared/fla-video-clock';
import type { ActionReferenceSelection } from '../models/actionReference';
import { hasAdaptiveBasis } from '../models/animationCore';
import { invertAffineMatrix, multiplyAffineMatrices, type AffineMatrix2D } from '../../shared/affine-matrix';
import {
  characterFaceAndMouthPartIds, characterPartPivotInClip, composeAnimatedCharacterPartTransform,
  createCharacterPartAnimationClip, resolveCharacterActionPartBasis, resolveLayeredCharacterPartTransforms,
} from '../character-part-animation';
import { evaluateAnimationTrackAtTime, type EvaluatedAnimationValue } from '../evaluate-animation-core';
import { CHARACTER_PART_MAX_SCALE, CHARACTER_PART_MIN_SCALE } from '../constants';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { CharacterBodyPoseSchema, LayeredCharacterActionSchema, type CharacterBodyPose, type LayeredCharacterAction } from '../models/character';
import type { AdaptiveShotMotion, CharacterPartTargetBasis } from '../models/animationCore';
import { composeAffineMatrix, decomposeAffineMatrix, isAffineMatrixTrsSafe } from '../models/flaGraphicTimeline';
import { ProjectSchema, type Project } from '../models/project';
import { frameIndexForTimeMs, frameTimeMs, isValidFrameTime, TIMELINE_FPS } from '../timeline/frame-grid';
import { CharacterMotionService, characterMotionValues } from './CharacterMotionService';
import { simplifyLinearKeys } from './CharacterControllerService';
import { CharacterBoneService, characterBonePoseValues } from './CharacterBoneService';
import { characterBoneMirroredParentSpaceOffset, characterBoneParentRestFrame, characterBonePoseTrackValues, characterBoneProtectedPartIds, characterBoneWorldRestTransforms, NEUTRAL_CHARACTER_BONE_POSE } from '../character-bone-pose';
import { characterPartSourcePoint, withCharacterPartInstanceBasisAdjustments } from '../character-part-instance';
import { resolveCharacterActionInstanceEditForInput, writeCharacterActionInstanceValues } from './CharacterActionCopyService';
import { resolveCharacterSemanticBoneSlots, resolveCharacterSemanticPartSlots, mirrorSemanticSlot } from '../character-semantic-slots';
import { captureMotionTrackRange } from '../user-motion-presets';
import { TransformAnimationPropertySchema } from '../models/animationKeys';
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

export interface CharacterBodyPosePlacement {
  readonly mirrorX?: boolean;
  readonly properties?: readonly (keyof PartPoseProperties)[];
  readonly partIds?: readonly string[];
  readonly boneIds?: readonly string[];
  readonly partMap?: Readonly<Record<string, string>>;
  readonly boneMap?: Readonly<Record<string, string>>;
  readonly privateAction?: { readonly eventId: string; readonly expectedActionId: string };
}

function selectedPoseProperties(values: PartPoseProperties, placement: CharacterBodyPosePlacement): PartPoseProperties {
  if (!placement.properties) return values;
  const included = new Set<string>(placement.properties);
  return Object.fromEntries(Object.entries(values).filter(([key]) => included.has(key)));
}

function projectedBodyPose(character: ReturnType<typeof resolveBodyPoseTarget>['character'],
  original: CharacterBodyPose, placement: CharacterBodyPosePlacement) {
  const partSlots = resolveCharacterSemanticPartSlots(character);
  const boneSlots = resolveCharacterSemanticBoneSlots(character);
  const worlds = characterBoneWorldRestTransforms(character);
  const missingPartIds: string[] = [], missingBoneIds: string[] = [];
  const partTargets = new Set<string>(), boneTargets = new Set<string>();
  const mappedPart = (id: string) => {
    if (placement.partMap?.[id]) return placement.partMap[id];
    const slot = partSlots.get(id)?.slot;
    if (!placement.mirrorX || !slot || slot === mirrorSemanticSlot(slot)) return id;
    const candidates = [...partSlots.values()].filter(item => item.slot === mirrorSemanticSlot(slot));
    return candidates.length === 1 ? candidates[0]!.partId : undefined;
  };
  const mappedBone = (id: string) => {
    if (placement.boneMap?.[id]) return placement.boneMap[id];
    const slot = boneSlots.get(id)?.slot;
    if (!placement.mirrorX || !slot || slot === mirrorSemanticSlot(slot)) return id;
    const candidates = [...boneSlots.values()].filter(item => item.slot === mirrorSemanticSlot(slot));
    return candidates.length === 1 ? candidates[0]!.boneId : undefined;
  };
  const parts = original.parts.flatMap(part => {
    if (placement.partIds && !placement.partIds.includes(part.partId)) return [];
    const targetId = mappedPart(part.partId);
    const targetPart = targetId && character.parts.find(item => item.partId === targetId);
    if (!targetId || !targetPart) { missingPartIds.push(part.partId); return []; }
    if (partTargets.has(targetId)) throw new Error('同一个目标部件不能接收多个姿势。');
    partTargets.add(targetId);
    if (!placement.mirrorX && targetId === part.partId) return [part];
    const properties = { ...part.properties };
    if (placement.mirrorX) {
      if (properties['transform.offsetX'] !== undefined) properties['transform.offsetX'] *= -1;
      if (properties['transform.rotationDeg'] !== undefined) properties['transform.rotationDeg'] *= -1;
    }
    // A different Part has its own pivot; reflect the stored local values around that pivot.
    const { referencePivot, ...rest } = part;
    return [{ ...rest, partId: targetId, partName: targetId === part.partId ? part.partName : targetPart.displayName,
      properties, ...(targetId === part.partId && referencePivot ? { referencePivot } : {}) }];
  });
  const bones = (original.bones ?? []).flatMap(entry => {
    if (placement.boneIds && !placement.boneIds.includes(entry.boneId)) return [];
    const targetId = mappedBone(entry.boneId);
    const src = character.bones?.find(item => item.id === entry.boneId);
    const dst = character.bones?.find(item => item.id === targetId);
    if (!src || !dst) { missingBoneIds.push(entry.boneId); return []; }
    if (boneTargets.has(dst.id)) throw new Error('同一个目标骨骼不能接收多个姿势。');
    boneTargets.add(dst.id);
    if (!placement.mirrorX) return [{ ...entry, boneId: dst.id }];
    const offset = characterBoneMirroredParentSpaceOffset(
      characterBoneParentRestFrame(worlds, src), characterBoneParentRestFrame(worlds, dst),
      { x: entry.pose.offsetX, y: entry.pose.offsetY },
    );
    return [{ boneId: dst.id, pose: { ...entry.pose, offsetX: offset.x, offsetY: offset.y, rotationDeg: -entry.pose.rotationDeg } }];
  });
  return { pose: { ...original, parts, bones }, missingPartIds, missingBoneIds };
}

function resolveBodyPoseTarget(project: Project, address: BodyPoseAddress, readOnly = false) {
  const shot = project.shots.find(({ id }) => id === address.shotId);
  const layer = shot?.layers.find(({ id }) => id === address.layerId);
  const characterId = layer?.source.kind === 'character' ? layer.source.characterId : undefined;
  const character = project.characters.find(({ id }) => id === characterId);
  if (!shot || !layer || (!readOnly && layer.locked) || character?.mode !== 'adaptive-parts') throw new Error('请选中可编辑的分件角色。');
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
  const context = resolveBodyPoseTarget(project, address);
  const { character } = context;
  const saved = character.bodyPoses ?? [];
  if (saved.length >= 64) throw new Error('一个角色最多可保存 64 个身体姿势。');
  const name = uniqueBodyPoseName(saved, nameInput);
  const { parts, bones } = capturePoseContents(project, address, partIds, address.boneIds ?? [], context);
  const pose = CharacterBodyPoseSchema.parse({ id: createId(), name, parts, ...(bones.length ? { bones } : {}) });
  return ProjectSchema.parse({ ...project, characters: project.characters.map(entry => entry === character
    ? { ...character, bodyPoses: [...saved, pose] } : entry) });
}

function uniqueBodyPoseName(poses: readonly CharacterBodyPose[], input: string, exceptId?: string): string {
  const name = input.trim();
  if (!name || name.length > 64 ||
    poses.some(pose => pose.id !== exceptId && pose.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
    throw new Error('请输入 1 到 64 个字符的未使用姿势名称。');
  }
  return name;
}

export function renameCharacterBodyPose(project: Project, address: BodyPoseAddress, poseId: string, input: string): Project {
  const { character } = resolveBodyPoseTarget(project, address);
  const saved = character.bodyPoses ?? [];
  const pose = saved.find(entry => entry.id === poseId);
  if (!pose) throw new Error('该身体姿势不属于当前角色。');
  const name = uniqueBodyPoseName(saved, input, poseId);
  if (pose.name === name) return project;
  return ProjectSchema.parse({ ...project, characters: project.characters.map(entry => entry === character
    ? { ...character, bodyPoses: saved.map(item => item === pose ? { ...item, name } : item) } : entry) });
}

export function duplicateCharacterBodyPoseMirrored(project: Project, address: BodyPoseAddress, poseId: string, input: string,
  createId: () => string = () => crypto.randomUUID()): { project: Project; poseId: string; omittedCount: number } {
  const { character } = resolveBodyPoseTarget(project, address);
  const saved = character.bodyPoses ?? [];
  const pose = saved.find(entry => entry.id === poseId);
  if (!pose) throw new Error('该身体姿势不属于当前角色。');
  if (saved.length >= 64) throw new Error('一个角色最多可保存 64 个身体姿势。');
  const name = uniqueBodyPoseName(saved, input);
  const mirrored = projectedBodyPose(character, pose, { mirrorX: true });
  if (!mirrored.pose.parts.length && !mirrored.pose.bones.length) throw new Error('没有可安全镜像的部件或骨骼。');
  const copy = CharacterBodyPoseSchema.parse({ ...mirrored.pose, name, id: createId(),
    bones: mirrored.pose.bones.length ? mirrored.pose.bones : undefined });
  return {
    project: ProjectSchema.parse({ ...project, characters: project.characters.map(entry => entry === character
      ? { ...character, bodyPoses: [...saved, copy] } : entry) }),
    poseId: copy.id,
    omittedCount: mirrored.missingPartIds.length + mirrored.missingBoneIds.length,
  };
}

function capturePoseContents(project: Project, address: BodyPoseAddress, partIds: readonly string[], boneIds: readonly string[],
  context = resolveBodyPoseTarget(project, address)) {
  const { character, layer, overlays, availableParts } = context;
  if (overlays?.characterAction) throw new Error('请在整人动作段外保存身体姿势。');
  const layered = overlays?.layeredCharacterAction;
  const selected = [...new Set(partIds)].filter(id => availableParts.has(id));
  const selectedBoneIds = new Set(boneIds);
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
  return { parts, bones };
}

/** Read only the source body pose; no character library entry or artwork is copied. */
export function captureCharacterBodyPoseSnapshot(project: Project, address: BodyPoseAddress, id: string): CharacterBodyPose {
  const context = resolveBodyPoseTarget(project, address, true);
  const { parts, bones } = capturePoseContents(project, address, [...context.availableParts],
    (context.character.bones ?? []).map(bone => bone.id), context);
  if (parts.length !== context.availableParts.size) throw new Error('有身体部件姿势超出可表示范围。');
  return CharacterBodyPoseSchema.parse({ id, name: '提取身体姿势', parts, ...(bones.length ? { bones } : {}) });
}

export function planCharacterBodyPose(project: Project, address: BodyPoseAddress, poseId: string, placement: CharacterBodyPosePlacement = {}) {
  const context = resolveBodyPoseTarget(project, address);
  const original = context.character.bodyPoses?.find(({ id }) => id === poseId);
  if (!original) throw new Error('该身体姿势不属于当前角色。');
  return applyBodyPoseSnapshot(project, address, original, placement, context);
}

/** Reuse the exact native keyed pose planner for independently stored recipe poses. */
export function planCharacterBodyPoseSnapshot(project: Project, address: BodyPoseAddress, original: CharacterBodyPose, placement: CharacterBodyPosePlacement = {}) {
  return applyBodyPoseSnapshot(project, address, original, placement, resolveBodyPoseTarget(project, address));
}

function applyBodyPoseSnapshot(project: Project, address: BodyPoseAddress, original: CharacterBodyPose,
  placement: CharacterBodyPosePlacement, context: ReturnType<typeof resolveBodyPoseTarget>): {
  project: Project;
  missingPartIds: string[];
  missingBoneIds: string[];
  actionPartIds: string[];
  unrepresentablePartIds: string[];
  targetPartIds: string[];
  targetBoneIds: string[];
} {
  const { character, layer, overlays, availableParts } = context;
  const { pose, missingPartIds, missingBoneIds } = projectedBodyPose(character, original, placement);
  if (overlays?.characterAction) throw new Error('请在整人动作段外应用身体姿势。');
  const actionPartIds: string[] = [];
  const targetPartIds = pose.parts.map(entry => entry.partId);
  const targetBoneIds = (pose.bones ?? []).map(entry => entry.boneId);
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
  if (placement.privateAction) {
    const { eventId, expectedActionId } = placement.privateAction;
    const resolve = (candidate: Project) => {
      const edit = resolveCharacterActionInstanceEditForInput(candidate, { ...address, eventId });
      if (!edit || edit.actionId !== expectedActionId || edit.holding) {
        throw new Error('所选私有动作段已变化，或当前播放头位于保持区。请重新选择。');
      }
      return edit;
    };
    resolve(project);
    for (const part of pose.parts) {
      if (!availableParts.has(part.partId)) { missingPartIds.push(part.partId); continue; }
      const values = selectedPoseProperties(resolveBodyPosePartProperties(part, clip), placement);
      if (Object.keys(values).length) next = writeCharacterActionInstanceValues(next, resolve(next), part.partId, values);
    }
    for (const { boneId, pose: bone } of pose.bones ?? []) {
      const values = selectedPoseProperties(characterBonePoseTrackValues(bone), placement);
      if (Object.keys(values).length) next = writeCharacterActionInstanceValues(next, resolve(next), { boneId }, values);
    }
    return { project: next, missingPartIds, missingBoneIds, actionPartIds, unrepresentablePartIds, targetPartIds, targetBoneIds };
  }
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
      value.target.kind === 'character-part' && value.target.partId === partId && value.property.startsWith('transform.') &&
      (!placement.properties || placement.properties.some(key => key === value.property)))) {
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
    if (writable) writable = selectedPoseProperties(writable, placement);
    if (writable && !Object.keys(writable).length) continue;
    if (!writable || (!keyed && !isLegalPartBase(writable, characterMotionValues(project, input)))) {
      unrepresentablePartIds.push(partId);
      continue;
    }
    const coveredProperties = keyed ? (layered?.action.tracks ?? []).filter(track =>
      track.partId === partId && track.property !== 'appearance.opacity' && track.property !== 'appearance.visible') : [];
    if (coveredProperties.some(({ property }) => Object.hasOwn(writable, property))) actionPartIds.push(partId);
    for (const { property } of coveredProperties) delete writable[property as keyof PartPoseProperties];
    if (Object.keys(writable).length) next = service.apply(next, input, writable);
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
    const values = selectedPoseProperties(
      stabilizePartPose(characterBonePoseTrackValues(writable), characterBonePoseValues(project, input), false), placement);
    if (Object.keys(values).length) next = boneService.applyBonePose(next, input, values);
  }
  return { project: next, missingPartIds, missingBoneIds, actionPartIds, unrepresentablePartIds, targetPartIds, targetBoneIds };
}

export type CharacterBodyPoseActionInput =
  | { readonly kind: 'pose'; readonly poseId: string; readonly durationMs: number; readonly placement?: CharacterBodyPosePlacement }
  | { readonly kind: 'range' | 'bake'; readonly startMs: number; readonly endMs: number; readonly partIds: readonly string[]; readonly boneIds: readonly string[]; readonly compact?: boolean; readonly retainedSourceTimesMs?: readonly number[]; readonly reference?: ActionReferenceSelection };

function captureMediaSource(project: Project, selection: ActionReferenceSelection, durationFrames: number) {
  const pick = (position: Parameters<typeof resolveVideoReferenceFrame>[1]) => {
    if (selection.kind === 'stills') {
      return resolveImageSequenceReferenceFrame(selection.assetIds.length, selection.fps, position);
    }
    const asset = project.assets.find(item => item.id === selection.assetId);
    return asset?.kind === 'video' ? resolveVideoReferenceFrame(asset.videoTiming, position) : null;
  };
  const sourceHashes = (selection.kind === 'video' ? [selection.assetId] : selection.assetIds).map(id => {
    const asset = project.assets.find(item => item.id === id);
    if (!asset?.sha256 || asset.kind !== (selection.kind === 'video' ? 'video' : 'image')) {
      throw new Error('所用参考必须是当前工程中已核验的对应素材。');
    }
    return asset.sha256;
  });
  const first = pick(selection.sampleIndex === undefined ? { sourceTimeMs: selection.startMs } : { sampleIndex: selection.sampleIndex });
  if (selection.sampleIndex !== undefined && first?.sourceTimeMs !== selection.startMs) {
    throw new Error('参考原帧和时刻已不一致，请重新选择。');
  }
  // The authoring grid persists rounded milliseconds; advance via the exact frame span.
  const last = pick({ sourceTimeMs: selection.startMs, frameOffset: { frames: durationFrames, fps: TIMELINE_FPS } });
  if (!first || !last) throw new Error('动作区间超出参考末帧，请调整参考起点或选段。');
  return { selection, sourceHashes, firstFrame: first.sampleIndex, lastFrame: last.sampleIndex };
}

export function saveCharacterBodyPoseAsAction(project: Project, address: BodyPoseAddress, input: CharacterBodyPoseActionInput,
  title: string, createId: () => string = () => crypto.randomUUID()): Project {
  const { character, layer, availableParts } = resolveBodyPoseTarget(project, address);
  const shot = project.shots.find(shot => shot.id === address.shotId)!;
  const name = title.trim();
  const actions = character.actions ?? [];
  if (!name || name.length > 64 || actions.length >= 64 || actions.some(action => action.name.toLowerCase() === name.toLowerCase()))
    throw new Error('请使用未占用的动作名称，并保留一个动作槽位。');
  const tracks: LayeredCharacterAction['tracks'] = [];
  const boneTracks: NonNullable<LayeredCharacterAction['boneTracks']> = [];
  if (input.kind === 'pose') {
    const original = character.bodyPoses?.find(pose => pose.id === input.poseId);
    if (!original || !isValidFrameTime(input.durationMs) || input.durationMs <= 0 || input.durationMs > shot.durationMs)
      throw new Error('请选择当前角色的姿势以及有效动作时长。');
    const { pose } = projectedBodyPose(character, original, input.placement ?? {});
    const keys = (value: number) => [0, input.durationMs].map(timeMs => ({ timeMs, value, interpolationToNext: 'linear' as const }));
    const clip = pose.parts.length ? createCharacterPartAnimationClip(project, shot.id, layer.id) : undefined;
    for (const part of pose.parts) if (availableParts.has(part.partId)) {
      for (const [property, value] of Object.entries(selectedPoseProperties(resolveBodyPosePartProperties(part, clip), input.placement ?? {}))) {
        tracks.push({ partId: part.partId, property: TransformAnimationPropertySchema.parse(property), keys: keys(value) });
      }
    }
    for (const entry of pose.bones ?? []) {
      for (const [property, value] of Object.entries(selectedPoseProperties(characterBonePoseTrackValues(entry.pose), input.placement ?? {}))) {
        boneTracks.push({ boneId: entry.boneId, property: TransformAnimationPropertySchema.parse(property), keys: keys(value) });
      }
    }
  } else {
    const { startMs, endMs } = input;
    if (!isValidFrameTime(startMs) || !isValidFrameTime(endMs) || startMs >= endMs || endMs > shot.durationMs)
      throw new Error('请选择镜头内的有效起止帧。');
    if (input.kind === 'bake') {
      const startFrame = frameIndexForTimeMs(startMs);
      const endFrame = frameIndexForTimeMs(endMs);
      const partTracks = new Map<string, LayeredCharacterAction['tracks'][number]>();
      const bonesByChannel = new Map<string, NonNullable<LayeredCharacterAction['boneTracks']>[number]>();
      for (let frame = startFrame; frame <= endFrame; frame += 1) {
        const capture = capturePoseContents(project, { ...address, timeMs: frameTimeMs(frame) }, input.partIds, input.boneIds);
        const timeMs = frameTimeMs(frame - startFrame);
        for (const { partId, properties } of capture.parts) for (const [key, value] of Object.entries(properties)) {
          const property = TransformAnimationPropertySchema.parse(key);
          const address = `${partId}:${property}`;
          const track = partTracks.get(address) ?? { partId, property, keys: [] };
          track.keys.push({ timeMs, value, interpolationToNext: 'linear' });
          partTracks.set(address, track);
        }
        for (const { boneId, pose } of capture.bones) for (const [key, value] of Object.entries(characterBonePoseTrackValues(pose))) {
          const property = TransformAnimationPropertySchema.parse(key);
          const address = `${boneId}:${property}`;
          const track = bonesByChannel.get(address) ?? { boneId, property, keys: [] };
          track.keys.push({ timeMs, value, interpolationToNext: 'linear' });
          bonesByChannel.set(address, track);
        }
      }
      const complete = (track: { keys: readonly { timeMs: number }[] }) => track.keys.length === endFrame - startFrame + 1;
      if ([...partTracks.values(), ...bonesByChannel.values()].some(track => !complete(track)))
        throw new Error('所选范围存在无法稳定采样的部件。请缩小范围或改用原生轨道。');
      const retained = new Set((input.retainedSourceTimesMs ?? []).map(timeMs => {
        if (!isValidFrameTime(timeMs) || timeMs < startMs || timeMs > endMs) {
          throw new Error('保留帧须在捕获区间内。');
        }
        return frameTimeMs(frameIndexForTimeMs(timeMs) - startFrame);
      }));
      if (input.compact) {
        const keepShotFrame = (timeMs: number) => {
          const frame = frameIndexForTimeMs(timeMs);
          if (frame >= startFrame && frame <= endFrame) retained.add(frameTimeMs(frame - startFrame));
        };
        for (const marker of shot.timelineMarkers ?? []) keepShotFrame(marker.timeMs);
        for (const event of shot.timelineEvents) {
          if (event.type !== 'character-action' || event.layerId !== layer.id ||
            event.endMs <= startMs || event.startMs > endMs) continue;
          const action = character.actions?.find(candidate => candidate.id === event.actionId);
          if (!action || !('kind' in action)) continue;
          const times = new Set([
            ...action.tracks.filter(track => input.partIds.includes(track.partId)),
            ...(action.boneTracks ?? []).filter(track => input.boneIds.includes(track.boneId)),
          ].flatMap(track => track.keys.map(key => key.timeMs)));
          if (!times.size) continue;
          keepShotFrame(event.startMs);
          keepShotFrame(event.endMs);
          const seen = new Set<string>();
          for (let frame = Math.max(startFrame, frameIndexForTimeMs(event.startMs)); frame <= endFrame; frame += 1) {
            const time = frameTimeMs(frame);
            if (time >= event.endMs) break;
            const sample = resolveCharacterActionSourceSample(event, action, time);
            if (!sample || sample.released || !times.has(sample.sourceFrameTimeMs)) continue;
            const identity = `${sample.loopIndex}:${sample.sourceFrameTimeMs}`;
            if (seen.has(identity)) continue;
            seen.add(identity);
            keepShotFrame(time);
          }
        }
      }
      // Preserve authored keys (including manual corrections) on selected tracks.
      for (const track of layer.shotMotion?.tracks ?? []) {
        const selected = track.target.kind === 'character-part' ? input.partIds.includes(track.target.partId)
          : track.target.kind === 'character-bone' && input.boneIds.includes(track.target.boneId);
        if (selected) for (const key of track.keys) if (key.timeMs >= startMs && key.timeMs <= endMs) {
          retained.add(frameTimeMs(frameIndexForTimeMs(key.timeMs) - startFrame));
        }
      }
      const compact = <T extends { keys: LayeredCharacterAction['tracks'][number]['keys'] }>(track: T): T => {
        if (!input.compact) return track;
        const keep = new Set(retained);
        for (let i = 1; i + 1 < track.keys.length; i += 1) {
          const previous = track.keys[i - 1]!, current = track.keys[i]!, next = track.keys[i + 1]!;
          const rise = current.value - previous.value, run = next.value - current.value;
          // Retain extrema and the edges of plateaus.
          if (Math.sign(rise) !== Math.sign(run)) keep.add(current.timeMs);
        }
        const keys = simplifyLinearKeys(track.keys, keep);
        // Existing reduction uses local collinearity; verify against every original sample
        // so small errors cannot accumulate across a long segment.
        const finalTrack = { ...track, keys };
        return track.keys.every(key => Math.abs(evaluateAnimationTrackAtTime(finalTrack, key.timeMs) - key.value) <= 1e-4)
          ? finalTrack : track;
      };
      tracks.push(...[...partTracks.values()].map(compact));
      boneTracks.push(...[...bonesByChannel.values()].map(compact));
    } else {
      for (const track of layer.shotMotion?.tracks ?? []) {
        const target = track.target;
        const part = target.kind === 'character-part' && input.partIds.includes(target.partId) && availableParts.has(target.partId);
        const bone = target.kind === 'character-bone' && input.boneIds.includes(target.boneId);
        if (!part && !bone) continue;
        const captured = captureMotionTrackRange(track, startMs, endMs, false);
        const keys = captured.keys.map(({ frameOffset, ...key }) => ({ ...key, timeMs: frameTimeMs(frameOffset) }));
        if (part && target.kind === 'character-part') tracks.push({ partId: target.partId, property: captured.property, keys });
        if (bone && target.kind === 'character-bone') boneTracks.push({ boneId: target.boneId,
          property: TransformAnimationPropertySchema.parse(captured.property), keys });
      }
    }
  }
  if (!tracks.length && !boneTracks.length) throw new Error('选区中没有可另存的骨骼或部件动作。');
  const action = LayeredCharacterActionSchema.parse({ id: createId(), name, kind: 'layered', tracks,
    ...(boneTracks.length ? { boneTracks } : {}),
    ...(input.kind === 'pose' ? {} : { captureSource: { projectId: project.id, shotId: address.shotId,
      layerId: address.layerId, mode: input.kind, startFrame: frameIndexForTimeMs(input.startMs),
      endFrame: frameIndexForTimeMs(input.endMs),
      ...(input.reference ? { media: captureMediaSource(project, input.reference,
        frameIndexForTimeMs(input.endMs) - frameIndexForTimeMs(input.startMs)) } : {}) } }) });
  return ProjectSchema.parse({ ...project, characters: project.characters.map(row => row.id === character.id
    ? { ...row, actions: [...actions, action] } : row) });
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
