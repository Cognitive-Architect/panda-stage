import { invertAffineMatrix, multiplyAffineMatrices } from '../../shared/affine-matrix';
import { characterActionEffectiveChannels } from '../character-action-mix';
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
import { CharacterBodyPoseSchema, type AdaptivePartsCharacter, type CharacterBodyPose } from '../models/character';
import type { AnimationClipV0, AnimationProperty } from '../models/animationCore';
import { composeAffineMatrix, decomposeAffineMatrix, isAffineMatrixTrsSafe } from '../models/flaGraphicTimeline';
import { ProjectSchema, type Project } from '../models/project';
import { isValidFrameTime } from '../timeline/frame-grid';
import { CharacterMotionService, characterMotionValues } from './CharacterMotionService';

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

export function saveCharacterBodyPose(project: Project, address: BodyPoseAddress, nameInput: string, partIds: readonly string[],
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
  const clip = layered ? layer.animationClip ?? createCharacterPartAnimationClip(project, address.shotId, layer.id) : undefined;
  const transforms = layered && clip?.version === 1
    ? resolveLayeredCharacterPartTransforms(clip, character, overlays.animationValues ?? [], layered) : undefined;
  const selected = [...new Set(partIds)].filter(id => availableParts.has(id));
  if (!selected.length) throw new Error('请至少选择一个可用身体部件。');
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
  if (!parts.length) throw new Error('所选部件的姿态超出可保存的变换范围。请改选一帧，或选择其他部件。');
  const pose = CharacterBodyPoseSchema.parse({ id: createId(), name, parts });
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
  return CharacterBodyPoseSchema.parse({ id: pose.id, name: pose.name, parts });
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
  options?: { mirror?: boolean; partIds?: readonly string[] },
): {
  project: Project;
  missingPartIds: string[];
  actionPartIds: string[];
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
  if (options?.partIds && options.partIds.length === 0) {
    throw new Error('请先选择要应用的部件。');
  }
  const scope = options?.partIds ? new Set(options.partIds) : undefined;
  const missingPartIds: string[] = [];
  const actionPartIds: string[] = [];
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
  return { project: next, missingPartIds, actionPartIds };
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
