import { invertAffineMatrix, multiplyAffineMatrices } from '../../shared/affine-matrix';
import { characterActionEffectiveBoneChannels, characterActionEffectiveChannels } from '../character-action-mix';
import {
  characterBoneOffsetBasis, characterBoneParentRestFrame,
  characterBoneWorldRestTransforms, resolveCharacterBoneTree,
} from '../character-bone-pose';
import {
  characterSemanticBoneSlotAmbiguities, characterSemanticBoneSlotIndex,
  resolveCharacterSemanticBoneSlots,
} from '../character-semantic-slots';
import {
  characterFaceAndMouthPartIds, characterPartPivotInClip, composeAnimatedCharacterPartTransform,
  createCharacterPartAnimationClip, resolveLayeredCharacterPartTransforms,
} from '../character-part-animation';
import { CHARACTER_PART_MAX_SCALE, CHARACTER_PART_MIN_SCALE } from '../constants';
import {
  characterSemanticSlotAmbiguities, characterSemanticSlotIndex,
  mirrorSemanticSlot, resolveCharacterSemanticPartSlots,
  type CharacterSemanticSlot,
} from '../character-semantic-slots';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import {
  CharacterBodyPoseSchema, LayeredCharacterActionSchema,
  type AdaptivePartsCharacter, type CharacterBodyPose, type LayeredCharacterAction,
} from '../models/character';
import type { AnimationClipV0, AnimationProperty } from '../models/animationCore';
import { composeAffineMatrix, decomposeAffineMatrix, isAffineMatrixTrsSafe } from '../models/flaGraphicTimeline';
import { ProjectSchema, type Project } from '../models/project';
import { isValidFrameTime } from '../timeline/frame-grid';
import { CharacterBoneService } from './CharacterBoneService';
import { CharacterMotionService, characterMotionValues } from './CharacterMotionService';
import { frameTimeMs } from '../timeline/frame-grid';

interface BodyPoseAddress {
  shotId: string;
  layerId: string;
  timeMs: number;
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
    (layer.animationClip?.version !== 1 || layer.animationClip.targetBases.some(basis => basis.visible && basis.target.partId === partId)))
    .map(({ partId }) => partId));
  return { character, layer, overlays, availableParts, protectedIds };
}

/**
 * #1528 R08: the Part channels the active action segments really drive at this
 * instant. A pose apply must not read the raw `tracks` of the highest-priority
 * segment: that segment may be weight zero or mask a Part out while a lower
 * priority segment really writes it, and the reverse. The single-segment path
 * keeps its historical raw-track contract byte-identically.
 */
function occupiedActionChannels(
  overlays: ReturnType<typeof resolveBodyPoseTarget>['overlays'],
  character: AdaptivePartsCharacter,
  protectedPartIds: ReadonlySet<string>,
): readonly { partId: string; property: AnimationProperty }[] {
  const layered = overlays?.layeredCharacterAction;
  if (!layered) return [];
  if (!layered.contributions?.length) {
    return layered.action.tracks.map(({ partId, property }) => ({ partId, property }));
  }
  return characterActionEffectiveChannels({
    segments: layered.contributions,
    character,
    protectedPartIds,
  }).map(({ partId, property }) => ({ partId, property }));
}

/**
 * #1536 the Bone channels the active action segments really drive at this
 * instant, using the same ownership reader the mixer uses. A pose apply must not
 * overwrite a channel a private/overlapping action owns.
 */
function occupiedActionBoneChannels(
  overlays: ReturnType<typeof resolveBodyPoseTarget>['overlays'],
  character: AdaptivePartsCharacter,
): readonly { boneId: string; property: AnimationProperty }[] {
  const layered = overlays?.layeredCharacterAction;
  if (!layered) return [];
  if (!layered.contributions?.length) {
    return (layered.action.boneTracks ?? []).map(({ boneId, property }) => ({ boneId, property }));
  }
  return characterActionEffectiveBoneChannels(layered.contributions, character)
    .map(({ boneId, property }) => ({ boneId, property }));
}

export interface SaveBodyPoseOptions {
  readonly createId?: () => string;
  /** #1536 Bones captured into the same pose; empty/absent keeps parts only. */
  readonly boneIds?: readonly string[];
  /** Channels captured per Bone; absent means all five pose channels. */
  readonly properties?: readonly AnimationProperty[];
}

export function saveCharacterBodyPose(
  project: Project,
  address: BodyPoseAddress,
  nameInput: string,
  partIds: readonly string[],
  createOrOptions: (() => string) | SaveBodyPoseOptions = () => crypto.randomUUID(),
): Project {
  const options: SaveBodyPoseOptions = typeof createOrOptions === 'function'
    ? { createId: createOrOptions }
    : createOrOptions;
  const createId = options.createId ?? (() => crypto.randomUUID());
  const { character, layer, overlays, availableParts } = resolveBodyPoseTarget(project, address);
  if (overlays?.characterAction) throw new Error('请在整人动作段外保存身体姿势。');
  const name = nameInput.trim();
  const saved = character.bodyPoses ?? [];
  if (saved.length >= 64) throw new Error('一个角色最多可保存 64 个身体姿势。');
  if (!name || name.length > 64 || saved.some(pose => pose.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
    throw new Error('请输入 1 到 64 个字符的未使用姿势名称。');
  }
  const layered = overlays?.layeredCharacterAction;
  const clip = layered ? layer.animationClip ?? createCharacterPartAnimationClip(project, address.shotId, layer.id) : undefined;
  const transforms = layered && clip?.version === 1
    ? resolveLayeredCharacterPartTransforms(clip, character, overlays.animationValues ?? [], layered) : undefined;
  const selected = [...new Set(partIds)].filter(id => availableParts.has(id));
  // #1536 an explicitly empty selection is never widened to "the whole body";
  // a pure Bone capture is a first-class pose.
  const requestedBoneIds = [...new Set(options.boneIds ?? [])];
  if (!selected.length && requestedBoneIds.length === 0) {
    throw new Error('请至少选择一个可用身体部件或骨骼。');
  }
  const parts = selected.flatMap(partId => {
    const partName = character.parts.find(part => part.partId === partId)?.displayName;
    if (!transforms || clip?.version !== 1) {
      return [{ partId, partName, properties: characterMotionValues(project, { ...address, partId, autoKey: true }) }];
    }
    const basis = clip.targetBases.find(entry => entry.target.partId === partId)!;
    const referencePivot = characterPartPivotInClip(basis, clip.fixedCharacterCenter);
    const rest = composeAnimatedCharacterPartTransform(basis, clip.fixedCharacterCenter, []);
    const inverse = invertAffineMatrix(rest)!;
    // Remove source geometry so the pose can be written as motion on another instance.
    const delta = multiplyAffineMatrices(transforms.get(partId)!, inverse);
    const { tx, ty, rotationDeg, scaleX, scaleY } = decomposeAffineMatrix(delta);
    if (!isAffineMatrixTrsSafe(delta) || [scaleX, scaleY].some(scale =>
      scale < CHARACTER_PART_MIN_SCALE - 1e-9 || scale > CHARACTER_PART_MAX_SCALE + 1e-9)) {
      return [];
    }
    const { x, y } = referencePivot;
    return [{ partId, partName, referencePivot, properties: {
      'transform.offsetX': tx + (delta.a - 1) * x + delta.c * y,
      'transform.offsetY': ty + delta.b * x + (delta.d - 1) * y,
      'transform.rotationDeg': rotationDeg,
      'transform.scaleX': Math.min(CHARACTER_PART_MAX_SCALE, Math.max(CHARACTER_PART_MIN_SCALE, scaleX)),
      'transform.scaleY': Math.min(CHARACTER_PART_MAX_SCALE, Math.max(CHARACTER_PART_MIN_SCALE, scaleY)),
    } }];
  });
  const bones = requestedBoneIds.flatMap((boneId) => {
    const bone = (character.bones ?? []).find((candidate) => candidate.id === boneId);
    if (!bone) return [];
    // Capture reads the formal evaluated pose VALUES (parent-space offsets after
    // any authored constraint), never a world matrix, so applying the pose can
    // never stack a solved transform a second time.
    const evaluated = overlays?.characterBonePose?.find((entry) => entry.boneId === boneId);
    const values = evaluated?.values ?? { offsetX: 0, offsetY: 0, rotationDeg: 0, scaleX: 1, scaleY: 1 };
    const allowed = options.properties ? new Set(options.properties) : undefined;
    const properties: Partial<Record<AnimationProperty, number>> = {};
    for (const [property, value] of [
      ['transform.offsetX', values.offsetX],
      ['transform.offsetY', values.offsetY],
      ['transform.rotationDeg', values.rotationDeg],
      ['transform.scaleX', Math.min(CHARACTER_PART_MAX_SCALE, Math.max(CHARACTER_PART_MIN_SCALE, values.scaleX))],
      ['transform.scaleY', Math.min(CHARACTER_PART_MAX_SCALE, Math.max(CHARACTER_PART_MIN_SCALE, values.scaleY))],
    ] as [AnimationProperty, number][]) {
      if (allowed && !allowed.has(property)) continue;
      properties[property] = value;
    }
    if (Object.keys(properties).length === 0) return [];
    return [{ boneId, properties }];
  });
  if (!parts.length && !bones.length) {
    throw new Error('所选部位与骨骼的姿态超出可保存的变换范围。请改选一帧，或选择其他目标。');
  }
  const pose = CharacterBodyPoseSchema.parse({
    id: createId(), name, parts, ...(bones.length ? { bones } : {}),
  });
  return ProjectSchema.parse({ ...project, characters: project.characters.map(entry => entry === character
    ? { ...character, bodyPoses: [...saved, pose] } : entry) });
}

/**
 * #1525: mirror one stored pose. `swapSides` (the default) moves each Part to
 * its opposite-side counterpart when the rig exposes one through semantic
 * slots, so a raised right arm becomes a raised left arm; without a counterpart
 * the Part is mirrored in place. A counterpart slot inferred by two or more
 * Parts is ambiguous and never wins by Part array order, so those Parts are also
 * mirrored in place. Either way the horizontal offset and the
 * rotation flip sign, which is exactly what a mirror about the vertical axis
 * does to a pivot-relative Part pose.
 */
export function mirrorCharacterBodyPose(
  character: AdaptivePartsCharacter,
  pose: CharacterBodyPose,
  options?: { swapSides?: boolean },
): CharacterBodyPose {
  const swapSides = options?.swapSides !== false;
  const slots = resolveCharacterSemanticPartSlots(character);
  // A slot inferred by two Parts cannot name a unique counterpart, so the shared
  // index omits it and those Parts are mirrored in place instead of taking the
  // first Part in array order.
  const slotIndex = characterSemanticSlotIndex(character);
  const ambiguousSlots = new Set<CharacterSemanticSlot>(
    characterSemanticSlotAmbiguities(character).map(({ slot }) => slot));
  const claimed = new Set<string>();
  const parts = pose.parts.flatMap((part) => {
    const slot = slots.get(part.partId)?.slot;
    const counterpart = swapSides && slot && !ambiguousSlots.has(slot)
      ? slotIndex.get(mirrorSemanticSlot(slot))?.partId
      : undefined;
    const targetPartId = counterpart ?? part.partId;
    if (claimed.has(targetPartId)) return [];
    claimed.add(targetPartId);
    const properties = { ...part.properties };
    if (properties['transform.offsetX'] !== undefined) properties['transform.offsetX'] = -properties['transform.offsetX'];
    if (properties['transform.rotationDeg'] !== undefined) properties['transform.rotationDeg'] = -properties['transform.rotationDeg'];
    const swapped = targetPartId !== part.partId;
    const partName = swapped
      ? character.parts.find((entry) => entry.partId === targetPartId)?.displayName
      : part.partName;
    return [{
      partId: targetPartId,
      ...(partName ? { partName } : {}),
      properties,
      // A pivot is Part-local: a swapped Part must not inherit the source pivot.
      ...(!swapped && part.referencePivot ? { referencePivot: part.referencePivot } : {}),
    }];
  });
  const bones = mirrorBodyPoseBones(character, pose);
  return CharacterBodyPoseSchema.parse({
    id: pose.id,
    name: pose.name,
    parts,
    ...(bones.length ? { bones } : {}),
  });
}

/** Ambiguous source or opposite-side slots use an explicit in-place fallback. */
export function characterBodyPoseMirrorAmbiguousBoneIds(
  character: AdaptivePartsCharacter,
  pose: CharacterBodyPose,
): string[] {
  const slots = resolveCharacterSemanticBoneSlots(character);
  const ambiguous = new Set(characterSemanticBoneSlotAmbiguities(character).map(({ slot }) => slot));
  return (pose.bones ?? []).filter(({ boneId }) => {
    const slot = slots.get(boneId)?.slot;
    return slot && (ambiguous.has(slot) || ambiguous.has(mirrorSemanticSlot(slot)));
  }).map(({ boneId }) => boneId);
}

/** Mirror in Character space, using each Bone's effective FK parent frame. */
function mirrorBodyPoseBones(
  character: AdaptivePartsCharacter,
  pose: CharacterBodyPose,
): NonNullable<CharacterBodyPose['bones']> {
  const entries = pose.bones ?? [];
  if (entries.length === 0) return [];
  const slots = resolveCharacterSemanticBoneSlots(character);
  const slotIndex = characterSemanticBoneSlotIndex(character);
  const ambiguous = new Set(characterBodyPoseMirrorAmbiguousBoneIds(character, pose));
  const restWorlds = characterBoneWorldRestTransforms(character);
  const tree = resolveCharacterBoneTree(character);
  return entries.map((entry) => {
    const slot = slots.get(entry.boneId)?.slot;
    const counterpart = slot && !ambiguous.has(entry.boneId)
      ? slotIndex.get(mirrorSemanticSlot(slot))?.boneId
      : undefined;
    const targetBoneId = counterpart ?? entry.boneId;
    const properties = { ...entry.properties };
    const rotation = properties['transform.rotationDeg'];
    if (rotation !== undefined) properties['transform.rotationDeg'] = -rotation;
    const offsetX = properties['transform.offsetX'];
    const offsetY = properties['transform.offsetY'];
    if (offsetX !== undefined || offsetY !== undefined) {
      const identity = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
      const sourceBone = tree.ok ? tree.byId.get(entry.boneId) : undefined;
      const targetBone = tree.ok ? tree.byId.get(targetBoneId) : undefined;
      const sourceParent = sourceBone ? characterBoneParentRestFrame(restWorlds, sourceBone) : identity;
      const targetParent = targetBone ? characterBoneParentRestFrame(restWorlds, targetBone) : identity;
      // #1539 R06: mirror about the vertical axis in Character space, then
      // express the result in the destination Bone's parent space — the same
      // contract cross-skeleton retarget uses.
      const basis = characterBoneOffsetBasis(sourceParent, targetParent, true);
      // Missing axes contribute no property. An explicit zero still owns its
      // mapped axes, as does a zero produced by cancellation of selected axes.
      delete properties['transform.offsetX'];
      delete properties['transform.offsetY'];
      for (const [axis, property] of [['x', 'transform.offsetX'], ['y', 'transform.offsetY']] as const) {
        const fromX = offsetX !== undefined && basis.x[axis] !== 0;
        const fromY = offsetY !== undefined && basis.y[axis] !== 0;
        if (fromX || fromY) {
          properties[property] = basis.x[axis] * (offsetX ?? 0) + basis.y[axis] * (offsetY ?? 0);
        }
      }
    }
    return { boneId: targetBoneId, properties };
  });
}

/** Store a mirrored copy of one pose under its own name. */
export function duplicateCharacterBodyPoseMirrored(
  project: Project,
  address: BodyPoseAddress,
  poseId: string,
  nameInput: string,
  createId: () => string = () => crypto.randomUUID(),
): { project: Project; poseId: string } {
  const { character } = resolveBodyPoseTarget(project, address);
  const pose = character.bodyPoses?.find(({ id }) => id === poseId);
  if (!pose) throw new Error('该身体姿势不属于当前角色。');
  const saved = character.bodyPoses ?? [];
  if (saved.length >= 64) throw new Error('一个角色最多可保存 64 个身体姿势。');
  const name = nameInput.trim() || `${pose.name} 镜像`;
  if (!name || name.length > 64 || saved.some((entry) => entry.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
    throw new Error('请输入 1 到 64 个字符的未使用姿势名称。');
  }
  const mirrored = mirrorCharacterBodyPose(character, pose);
  const id = createId();
  const next = CharacterBodyPoseSchema.parse({ ...mirrored, id, name });
  return {
    poseId: id,
    project: ProjectSchema.parse({
      ...project,
      characters: project.characters.map((entry) => entry === character
        ? { ...character, bodyPoses: [...saved, next] }
        : entry),
    }),
  };
}

/** Rename one stored pose; the pose content and its identity stay untouched. */
export function renameCharacterBodyPose(
  project: Project,
  address: BodyPoseAddress,
  poseId: string,
  nameInput: string,
): Project {
  const { character } = resolveBodyPoseTarget(project, address);
  const saved = character.bodyPoses ?? [];
  const pose = saved.find(({ id }) => id === poseId);
  if (!pose) throw new Error('该身体姿势不属于当前角色。');
  const name = nameInput.trim();
  if (!name || name.length > 64 ||
      saved.some((entry) => entry.id !== poseId && entry.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
    throw new Error('请输入 1 到 64 个字符的未使用姿势名称。');
  }
  if (pose.name === name) return project;
  return ProjectSchema.parse({
    ...project,
    characters: project.characters.map((entry) => entry === character
      ? { ...character, bodyPoses: saved.map((candidate) => candidate.id === poseId ? { ...candidate, name } : candidate) }
      : entry),
  });
}

export function planCharacterBodyPose(
  project: Project,
  address: BodyPoseAddress,
  poseId: string,
  options?: { mirror?: boolean; partIds?: readonly string[]; boneIds?: readonly string[] },
): {
  project: Project;
  missingPartIds: string[];
  actionPartIds: string[];
  missingBoneIds: string[];
  actionBoneIds: string[];
  /** Bones whose channels an active action owns; they were left untouched. */
  blockedBoneIds: string[];
  ambiguousMirrorBoneIds: string[];
} {
  const { character, overlays, availableParts, protectedIds } = resolveBodyPoseTarget(project, address);
  const stored = character.bodyPoses?.find(({ id }) => id === poseId);
  if (!stored) throw new Error('该身体姿势不属于当前角色。');
  if (overlays?.characterAction) throw new Error('请在整人动作段外应用身体姿势。');
  // #1525: mirroring and a local Part scope are resolved before any write, so a
  // preview shows exactly what "应用" would commit.
  const pose = options?.mirror ? mirrorCharacterBodyPose(character, stored) : stored;
  // #1528 R07: an explicitly empty Part scope is not "all Parts". Silently
  // widening it would write a full-body pose the author never asked to apply.
  const partScopeGiven = options?.partIds !== undefined;
  const boneScopeGiven = options?.boneIds !== undefined;
  const emptyPartScope = partScopeGiven && (options?.partIds?.length ?? 0) === 0;
  const emptyBoneScope = boneScopeGiven && (options?.boneIds?.length ?? 0) === 0;
  // #1539 R08: a valid pure-Bone scope may be combined with an empty Part scope
  // — that is "apply only these Bones", not "apply the whole body". Only a scope
  // request with no target at all is refused.
  if (emptyPartScope && (emptyBoneScope || !boneScopeGiven)) {
    throw new Error(boneScopeGiven ? '请先选择要应用的部件或骨骼。' : '请先选择要应用的部件。');
  }
  if (emptyBoneScope && !partScopeGiven) {
    throw new Error('请先选择要应用的骨骼。');
  }
  const scope = partScopeGiven ? new Set(options!.partIds) : undefined;
  const boneScope = boneScopeGiven ? new Set(options!.boneIds) : undefined;
  const missingPartIds: string[] = [];
  const actionPartIds: string[] = [];
  const missingBoneIds: string[] = [];
  const actionBoneIds: string[] = [];
  const blockedBoneIds: string[] = [];
  const occupiedChannels = occupiedActionChannels(overlays, character, protectedIds);
  const service = new CharacterMotionService();
  const clip = pose.parts.some(({ referencePivot }) => referencePivot)
    ? createCharacterPartAnimationClip(project, address.shotId, address.layerId) : undefined;
  let next = project;
  for (const part of pose.parts) {
    const { partId, properties } = part;
    if (scope && !scope.has(partId)) continue;
    if (!availableParts.has(partId)) {
      missingPartIds.push(partId);
      continue;
    }
    const writable = resolveBodyPosePartProperties(part, clip);
    for (const channel of occupiedChannels) {
      if (channel.partId === partId) delete writable[channel.property];
    }
    if (Object.keys(writable).length !== Object.keys(properties).length) actionPartIds.push(partId);
    // #1530 F04: a free Part channel belongs to the base Layer Clip. `null`
    // forbids the motion service's automatic instance routing, so a pose apply
    // never creates keys inside an unrelated private action that happens to be
    // active at the playhead. Occupied channels were already removed above.
    next = service.apply(next, { ...address, partId, autoKey: true, actionEdit: null }, writable);
  }
  // #1536 Bones: a free channel belongs to the base Layer Clip (`actionEdit:
  // null`), while a channel an active action really owns is left alone and
  // reported, so a leg pose never lands inside an unrelated private arm action.
  const bones = pose.bones ?? [];
  if (bones.length > 0) {
    const occupied = occupiedActionBoneChannels(overlays, character);
    const addressable = new Set((character.bones ?? []).map((bone) => bone.id));
    const boneService = new CharacterBoneService();
    for (const entry of bones) {
      if (boneScope && !boneScope.has(entry.boneId)) continue;
      if (!addressable.has(entry.boneId)) {
        missingBoneIds.push(entry.boneId);
        continue;
      }
      const writable = { ...entry.properties };
      let blocked = false;
      for (const channel of occupied) {
        if (channel.boneId !== entry.boneId) continue;
        if (writable[channel.property] === undefined) continue;
        delete writable[channel.property];
        blocked = true;
      }
      if (blocked) blockedBoneIds.push(entry.boneId);
      if (Object.keys(writable).length !== Object.keys(entry.properties).length) {
        actionBoneIds.push(entry.boneId);
      }
      if (Object.keys(writable).length === 0) continue;
      next = boneService.applyBonePose(next, {
        ...address, boneId: entry.boneId, actionEdit: null,
      }, writable);
    }
  }
  const ambiguousMirrorBoneIds = options?.mirror
    ? characterBodyPoseMirrorAmbiguousBoneIds(character, stored).filter(id => !boneScope || boneScope.has(id)) : [];
  return { project: next, missingPartIds, actionPartIds, missingBoneIds, actionBoneIds, blockedBoneIds,
    ambiguousMirrorBoneIds };
}

/** Express stored pose values around a destination part's pivot. */
export function resolveBodyPosePartProperties({ partId, properties, referencePivot }: CharacterBodyPose['parts'][number],
  clip: AnimationClipV0 | undefined,
): CharacterBodyPose['parts'][number]['properties'] {
  const writable = { ...properties };
  const basis = clip?.targetBases.find((entry) => entry.target.partId === partId);
  if (!referencePivot || !clip || !basis) return writable;
  const pivot = characterPartPivotInClip(basis, clip.fixedCharacterCenter);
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

/**
 * #1536 convert one stored pose into a reusable layered action on the same
 * Character definition. The result uses the same 0 ms reference + terminal key
 * contract as a captured action, so the existing action clock (window, rate,
 * loop, reverse) plays it unchanged; shared/private identity is untouched.
 */
export function saveBodyPoseAsAction(
  project: Project,
  address: BodyPoseAddress,
  poseId: string,
  nameInput: string,
  createId: () => string = () => crypto.randomUUID(),
): { project: Project; actionId: string } {
  const { character } = resolveBodyPoseTarget(project, address);
  const pose = character.bodyPoses?.find(({ id }) => id === poseId);
  if (!pose) throw new Error('该身体姿势不属于当前角色。');
  const saved = character.actions ?? [];
  if (saved.length >= 64) throw new Error('一个角色最多可保存 64 个动作。');
  const name = nameInput.trim();
  if (!name || name.length > 64 ||
      saved.some((action) => action.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
    throw new Error('请输入 1 到 64 个字符的未使用动作名称。');
  }
  const addressableParts = new Set(character.parts.map((part) => part.partId));
  const addressableBones = new Set((character.bones ?? []).map((bone) => bone.id));
  // A pose entry becomes a constant hold: the 0 ms reference and the terminal
  // key share the posed value, so trimming/looping the segment stays meaningful.
  const terminalMs = Math.max(frameTimeMs(1), 1_000);
  // A pose entry becomes a constant hold: the 0 ms reference and the terminal
  // key share the posed value, so trimming/looping the segment stays meaningful.
  const constantKeys = (value: number) => [
    { timeMs: 0, value, interpolationToNext: 'linear' as const },
    { timeMs: terminalMs, value, interpolationToNext: 'linear' as const },
  ];
  const tracks: LayeredCharacterAction['tracks'] = [];
  for (const part of pose.parts) {
    if (!addressableParts.has(part.partId)) continue;
    for (const [property, value] of Object.entries(part.properties) as [AnimationProperty, number][]) {
      tracks.push({ partId: part.partId, property, keys: constantKeys(value) });
    }
  }
  const boneTracks: NonNullable<LayeredCharacterAction['boneTracks']> = [];
  for (const bone of pose.bones ?? []) {
    if (!addressableBones.has(bone.boneId)) continue;
    for (const [property, value] of Object.entries(bone.properties) as [AnimationProperty, number][]) {
      boneTracks.push({ boneId: bone.boneId, property, keys: constantKeys(value) });
    }
  }
  if (!tracks.length && !boneTracks.length) throw new Error('该姿势没有可转换为动作的目标。');
  const action = LayeredCharacterActionSchema.parse({
    id: createId(), name, kind: 'layered', tracks,
    ...(boneTracks.length ? { boneTracks } : {}),
  });
  return {
    actionId: action.id,
    project: ProjectSchema.parse({
      ...project,
      characters: project.characters.map((entry) => entry === character
        ? { ...character, actions: [...saved, action] }
        : entry),
    }),
  };
}
