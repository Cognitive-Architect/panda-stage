import { characterActionMaskBoneIds, characterActionMaskPartIds } from '../character-action-mix';
import { characterBoneOffsetBasis, characterBoneParentRestFrame, characterBoneTrackParentFrame, characterBoneWorldRestTransforms } from '../character-bone-pose';
import { resolveCharacterSemanticBoneSlots, resolveCharacterSemanticPartSlots } from '../character-semantic-slots';
import { characterActionSourceExtentMs } from '../character-action-source-time';
import { findUniversalMotion } from '../universal-motion-library';
import { planUniversalMotionRetarget, universalMotionTranslationScale } from './UniversalMotionService';
import { CharacterUniversalMotionMappingSchema, type CharacterUniversalMotionMapping } from '../models/universalMotion';
import { LayeredCharacterActionSchema } from '../models/character';
import type { CharacterReplacementMappingOverrides } from '../models/characterSkin';
import { evaluateAnimationTrackAtTime } from '../evaluate-animation-core';
import { sameAnimationTarget } from '../models/animationCore';
import {
  CharacterSkinEventSchema,
  CharacterSkinSchema,
  CharacterStructureMappingSchema,
  ProjectSchema,
  type AdaptivePartsCharacter,
  type AnimationTrack,
  type Character,
  type CharacterActionEvent,
  type CharacterSemanticSlotRole,
  type CharacterSkin,
  type CharacterSkinEvent,
  resolveCharacterPartVisualSource,
  type CharacterStructureMapping,
  type Layer,
  type LayerParentAttachment,
  type LayeredCharacterAction,
  type Project,
  type Shot,
} from '../models';
import { matchingNames } from './ProjectActorResourceTransfer';
import { createCharacterPartAnimationClip, recalibrateCharacterPartAnimationPivot } from '../character-part-animation';
import { frameIndexForTimeMs, frameTimeMs } from '../timeline/frame-grid';
import type { ScopedLayerAddress } from './SemanticSelectionService';

function quantizeFrame(timeMs: number): number {
  return frameTimeMs(frameIndexForTimeMs(timeMs));
}

/**
 * Q76: Computes a lightweight local structural signature of a Character's parts,
 * semantic slots, bones, and controllers so structure changes flag ONLY affected
 * mappings (no full-project hash scan).
 */
export function computeCharacterStructureSignature(character: AdaptivePartsCharacter): string {
  const parts = [...character.parts].map((p) => p.partId).sort().join(',');
  const bones = [...(character.bones ?? [])]
    .map((b) => `${b.id}:${b.parentBoneId ?? 'root'}`)
    .sort()
    .join(',');
  const slots = Object.entries(character.semanticSlotRoles ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join(',');
  return `p[${parts}]|b[${bones}]|s[${slots}]`;
}

/**
 * Q68: Sets semantic slot roles on existing stable partIds of an AdaptiveParts Character
 * without creating parallel meaningless part IDs.
 */
export function setCharacterSemanticSlotRoles(
  rawProject: Project,
  characterId: string,
  roles: Readonly<Record<string, CharacterSemanticSlotRole | null>>,
  now: () => Date = () => new Date(),
): Project {
  const project = ProjectSchema.parse(rawProject);
  const character = project.characters.find((c) => c.id === characterId);
  if (!character || character.mode !== 'adaptive-parts') {
    throw new Error('只有分件/骨骼角色支持语义部件槽标记。');
  }
  const partIds = new Set(character.parts.map((p) => p.partId));
  for (const partId of Object.keys(roles)) {
    if (!partIds.has(partId)) {
      throw new Error(`角色不存在部件 ${partId}，无法设置语义槽角色。`);
    }
  }
  const nextRoles = { ...character.semanticSlotRoles };
  let changed = false;
  for (const [partId, role] of Object.entries(roles)) {
    if (role === null) { if (nextRoles[partId] !== undefined) { delete nextRoles[partId]; changed = true; } }
    else if (nextRoles[partId] !== role) { nextRoles[partId] = role; changed = true; }
  }
  if (!changed) return rawProject;
  return ProjectSchema.parse({
    ...project,
    characters: project.characters.map(candidate => candidate.id === characterId && candidate.mode === 'adaptive-parts'
      ? { ...candidate, semanticSlotRoles: Object.keys(nextRoles).length ? nextRoles : undefined } : candidate),
    updatedAt: now().toISOString(),
  });
}

/** Carry an explicit correction only onto one newly created occurrence of
 * the same raw authored source and span. Conflicting prior roles stay unknown. */
export function inheritAuthoredPartRoles(project: Project, characterId: string, now: () => Date = () => new Date()): Project {
  const character = project.characters.find(row => row.id === characterId);
  if (character?.mode !== 'adaptive-parts') return project;
  const key = (part: AdaptivePartsCharacter['parts'][number]) => part.source.kind === 'source-instance'
    ? part.source.semanticReuseKey ?? part.source.sourceId : undefined;
  const roles: Record<string, CharacterSemanticSlotRole> = {};
  for (const part of character.parts) {
    const identity = key(part);
    if (!identity || character.parts.filter(row => key(row) === identity).length !== 1) continue;
    const matches = new Set<CharacterSemanticSlotRole>();
    let ambiguous = false;
    const imageHash = (row: AdaptivePartsCharacter['parts'][number]) => {
      const visual = resolveCharacterPartVisualSource(row);
      return visual.kind === 'image' ? project.assets.find(asset => asset.id === visual.assetId)?.sha256 : undefined;
    };
    for (const donor of project.characters) {
      if (donor.id === characterId || donor.mode !== 'adaptive-parts') continue;
      const candidates = donor.parts.filter(row => key(row) === identity || (row.source.kind === 'source-instance' &&
        part.source.kind === 'source-instance' && row.source.sourceId === part.source.sourceId));
      if (candidates.length > 1) { ambiguous = true; break; }
      if (!candidates.length) continue;
      const candidate = candidates[0]!;
      if (candidate.source.kind !== 'source-instance') continue;
      // An appearance replacement is not proof of the original authored role.
      const digest = imageHash(candidate);
      if (!digest || (candidate.source.semanticBounds ? candidate.source.semanticBounds.imageSha256 !== digest : digest !== imageHash(part))) continue;
      const role = donor.semanticSlotRoles?.[candidate.partId];
      if (role) matches.add(role);
    }
    if (!ambiguous && matches.size === 1) roles[part.partId] = [...matches][0]!;
  }
  return Object.keys(roles).length ? setCharacterSemanticSlotRoles(project, characterId, roles, now) : project;
}

/**
 * Q70/U16: Creates or updates a named Skin on a Character definition (mapping stable
 * partId / expression / whole slots to existing image assets without duplicating rigs or files).
 */
export function upsertCharacterSkin(
  rawProject: Project,
  characterId: string,
  rawSkin: CharacterSkin,
  options: { readonly setAsDefault?: boolean } = {},
  now: () => Date = () => new Date(),
): Project {
  const project = ProjectSchema.parse(rawProject);
  const character = project.characters.find((c) => c.id === characterId);
  if (!character || character.mode === 'composite') {
    throw new Error('目标角色不支持具名皮肤。');
  }
  const skin = CharacterSkinSchema.parse(rawSkin);

  // Verify every referenced asset exists and is an image
  const imageAssetIds = new Set(
    project.assets.filter((asset) => asset.kind === 'image').map((asset) => asset.id),
  );
  if (skin.whole && !imageAssetIds.has(skin.whole.assetId)) {
    throw new Error('皮肤整图引用的图片素材不存在。');
  }
  if (skin.mouthOpenAssetId && !imageAssetIds.has(skin.mouthOpenAssetId)) {
    throw new Error('皮肤张嘴图引用的图片素材不存在。');
  }
  for (const img of Object.values(skin.partImages ?? {})) {
    if (!imageAssetIds.has(img.assetId)) {
      throw new Error(`皮肤部件引用的图片素材 ${img.assetId} 不存在。`);
    }
  }
  for (const assetId of Object.values(skin.expressionImages ?? {})) {
    if (!imageAssetIds.has(assetId)) {
      throw new Error(`皮肤表情引用的图片素材 ${assetId} 不存在。`);
    }
  }
  for (const assetId of Object.values(skin.poseImages ?? {})) {
    if (!imageAssetIds.has(assetId)) {
      throw new Error(`皮肤口型引用的图片素材 ${assetId} 不存在。`);
    }
  }

  const existing = character.skins ?? [];
  const idx = existing.findIndex((s) => s.id === skin.id);
  const nextSkins =
    idx >= 0 ? existing.map((s, i) => (i === idx ? skin : s)) : [...existing, skin];

  return ProjectSchema.parse({
    ...project,
    characters: project.characters.map((candidate) => {
      if (candidate.id !== characterId || candidate.mode === 'composite') return candidate;
      return {
        ...candidate,
        skins: nextSkins,
        ...(options.setAsDefault ? { defaultSkinId: skin.id } : {}),
      };
    }),
    updatedAt: now().toISOString(),
  });
}

/**
 * Q70/Q77: Updates a Character's default skin without overwriting instances that already
 * have explicit local `skinId` selections or private part overrides.
 */
export function setCharacterDefaultSkin(
  rawProject: Project,
  characterId: string,
  skinId: string | null,
  now: () => Date = () => new Date(),
): Project {
  const project = ProjectSchema.parse(rawProject);
  const character = project.characters.find((c) => c.id === characterId);
  if (!character || character.mode === 'composite') {
    throw new Error('目标角色不支持默认皮肤。');
  }
  if (skinId !== null && !character.skins?.some((s) => s.id === skinId)) {
    throw new Error('指定的皮肤不存在于该角色定义中。');
  }
  return ProjectSchema.parse({
    ...project,
    characters: project.characters.map((candidate) => {
      if (candidate.id !== characterId || candidate.mode === 'composite') return candidate;
      if (skinId === null) {
        const copy = { ...candidate };
        delete copy.defaultSkinId;
        return copy;
      }
      return { ...candidate, defaultSkinId: skinId };
    }),
    updatedAt: now().toISOString(),
  });
}

/**
 * Q77/U16: Assigns a named skin (`skinId`, `null` for base art, or `undefined` to restore
 * inheriting defaultSkin) across explicit single or multi-shot `{ shotId, layerId }[]` targets
 * in ONE Project commit while preserving private part overrides and animations!
 */
export function assignCharacterSkinToTargets(
  rawProject: Project,
  targets: readonly ScopedLayerAddress[],
  skinId: string | null | undefined,
  now: () => Date = () => new Date(),
): {
  readonly project: Project;
  readonly applied: readonly ScopedLayerAddress[];
  readonly skipped: readonly { readonly shotId: string; readonly layerId: string; readonly reason: string }[];
} {
  const project = ProjectSchema.parse(rawProject);
  const applied: ScopedLayerAddress[] = [];
  const skipped: Array<{ shotId: string; layerId: string; reason: string }> = [];
  const byShot = new Map<string, string[]>();
  const seen = new Set<string>();

  for (const addr of targets) {
    const key = `${addr.shotId}::${addr.layerId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const list = byShot.get(addr.shotId) ?? [];
    list.push(addr.layerId);
    byShot.set(addr.shotId, list);
  }

  let changed = false;
  const nextShots = project.shots.map((shot) => {
    const ids = byShot.get(shot.id);
    if (!ids?.length) return shot;
    const requested = new Set(ids);

    let shotChanged = false;
    const nextLayers = shot.layers.map((layer) => {
      if (!requested.has(layer.id)) return layer;
      if (layer.locked) {
        skipped.push({ shotId: shot.id, layerId: layer.id, reason: '图层已锁定。' });
        return layer;
      }
      if (layer.source.kind !== 'character') {
        skipped.push({ shotId: shot.id, layerId: layer.id, reason: '非角色图层不支持皮肤切换。' });
        return layer;
      }
      const charId = layer.source.characterId;
      const character = project.characters.find((c) => c.id === charId);
      if (!character || character.mode === 'composite') {
        skipped.push({ shotId: shot.id, layerId: layer.id, reason: '该角色类型不支持具名皮肤。' });
        return layer;
      }
      if (typeof skinId === 'string' && !character.skins?.some((s) => s.id === skinId)) {
        skipped.push({
          shotId: shot.id,
          layerId: layer.id,
          reason: `角色“${character.name}”不包含指定皮肤。`,
        });
        return layer;
      }

      const prevApp = layer.characterAppearance ?? {};
      const nextApp = { ...prevApp };
      if (skinId === undefined) {
        delete nextApp.skinId;
      } else {
        nextApp.skinId = skinId;
      }
      shotChanged = true;
      applied.push({ shotId: shot.id, layerId: layer.id });
      if (Object.keys(nextApp).length === 0) {
        const copy = { ...layer };
        delete copy.characterAppearance;
        return copy;
      }
      return { ...layer, characterAppearance: nextApp };
    });

    if (!shotChanged) return shot;
    changed = true;
    return { ...shot, layers: nextLayers };
  });

  if (!changed) return { project: rawProject, applied: [], skipped };
  return {
    project: ProjectSchema.parse({
      ...project,
      shots: nextShots,
      updatedAt: now().toISOString(),
    }),
    applied,
    skipped,
  };
}

/**
 * Q75/U16: Schedules a discrete `character-skin` switch point event on the timeline at `timeMs`
 * without altering character identity or resetting continuous bone/part motion.
 */
export function upsertCharacterSkinEvent(
  rawProject: Project,
  shotId: string,
  layerId: string,
  rawTimeMs: number,
  skinId: string | null,
  now: () => Date = () => new Date(),
): { readonly project: Project; readonly eventId: string } {
  const project = ProjectSchema.parse(rawProject);
  const shot = project.shots.find((candidate) => candidate.id === shotId);
  const layer = shot?.layers.find((candidate) => candidate.id === layerId);
  if (!shot || !layer) throw new Error('指定镜头或图层不存在。');
  if (layer.locked) throw new Error('图层已锁定，无法添加皮肤切换事件。');
  if (layer.source.kind !== 'character') throw new Error('只有角色图层支持皮肤时间切换。');
  const charId = layer.source.characterId;
  const character = project.characters.find((c) => c.id === charId);
  if (!character || character.mode === 'composite') {
    throw new Error('该角色不支持具名皮肤切换。');
  }
  if (skinId !== null && !character.skins?.some((s) => s.id === skinId)) {
    throw new Error('角色未定义指定的皮肤。');
  }

  const timeMs = Math.min(shot.durationMs, Math.max(0, quantizeFrame(rawTimeMs)));
  const existing = shot.timelineEvents.find(
    (e): e is CharacterSkinEvent =>
      e.type === 'character-skin' && e.layerId === layerId && e.startMs === timeMs,
  );
  const event = CharacterSkinEventSchema.parse({
    id: existing?.id ?? crypto.randomUUID(),
    type: 'character-skin',
    layerId,
    startMs: timeMs,
    endMs: timeMs,
    skinId,
  });

  const nextEvents = [
    ...shot.timelineEvents.filter((e) => e.id !== event.id),
    event,
  ];
  return {
    project: ProjectSchema.parse({
      ...project,
      shots: project.shots.map((candidate) =>
        candidate.id === shot.id ? { ...candidate, timelineEvents: nextEvents } : candidate,
      ),
      updatedAt: now().toISOString(),
    }),
    eventId: event.id,
  };
}

export type CompatibilityGrade = 'direct' | 'needs-adaptation' | 'incompatible';

export interface CharacterCompatibilityReport {
  readonly grade: CompatibilityGrade;
  readonly matchedPartIds: Readonly<Record<string, string>>;
  readonly matchedBoneIds: Readonly<Record<string, string>>;
  readonly unmatchedPartIds: readonly string[];
  readonly unmatchedBoneIds: readonly string[];
  readonly reasons: readonly string[];
}

/**
 * Q68/Q72/Q73: Suggests structural mapping between two AdaptiveParts Characters strictly
 * by formal IDs, semantic slot roles (`semanticSlotRoles`), bone names/topology, and
 * controller `builtinKind` — never blindly collapsing incompatible structures.
 */
export function suggestStructuralMapping(
  source: AdaptivePartsCharacter,
  target: AdaptivePartsCharacter,
): CharacterStructureMapping {
  const partMap: Record<string, string> = {};
  const usedTargetParts = new Set<string>();

  const targetByRole = new Map<CharacterSemanticSlotRole, string[]>();
  for (const [partId, role] of Object.entries(target.semanticSlotRoles ?? {})) {
    const list = targetByRole.get(role) ?? [];
    list.push(partId);
    targetByRole.set(role, list);
  }

  // Pass 1: exact same partId
  const targetPartIdSet = new Set(target.parts.map((p) => p.partId));
  for (const srcPart of source.parts) {
    if (targetPartIdSet.has(srcPart.partId) && !usedTargetParts.has(srcPart.partId)) {
      partMap[srcPart.partId] = srcPart.partId;
      usedTargetParts.add(srcPart.partId);
    }
  }
  // Pass 2: semantic slot role match
  for (const srcPart of source.parts) {
    if (partMap[srcPart.partId]) continue;
    const role = source.semanticSlotRoles?.[srcPart.partId];
    if (!role) continue;
    const candidates = (targetByRole.get(role) ?? []).filter((id) => !usedTargetParts.has(id));
    if (candidates.length === 1) {
      partMap[srcPart.partId] = candidates[0]!;
      usedTargetParts.add(candidates[0]!);
    }
  }

  const sourcePartSlots = resolveCharacterSemanticPartSlots(source);
  const targetPartSlots = [...resolveCharacterSemanticPartSlots(target).values()];
  for (const { partId, slot } of sourcePartSlots.values()) {
    if (partMap[partId] || [...sourcePartSlots.values()].filter(entry => entry.slot === slot).length !== 1) continue;
    const choices = targetPartSlots.filter(entry => entry.slot === slot);
    if (choices.length !== 1 || usedTargetParts.has(choices[0]!.partId)) continue;
    partMap[partId] = choices[0]!.partId;
    usedTargetParts.add(choices[0]!.partId);
  }

  // Bone mapping: exact boneId first, then unique normalized bone name
  const boneMap: Record<string, string> = {};
  const usedTargetBones = new Set<string>();
  const targetBones = target.bones ?? [];
  const targetBoneIdSet = new Set(targetBones.map((b) => b.id));
  for (const srcBone of source.bones ?? []) {
    if (targetBoneIdSet.has(srcBone.id) && !usedTargetBones.has(srcBone.id)) {
      boneMap[srcBone.id] = srcBone.id;
      usedTargetBones.add(srcBone.id);
    }
  }
  const sourceBoneSlots = resolveCharacterSemanticBoneSlots(source);
  const targetBoneSlots = [...resolveCharacterSemanticBoneSlots(target).values()];
  for (const { boneId, slot } of sourceBoneSlots.values()) {
    if (boneMap[boneId] || [...sourceBoneSlots.values()].filter(entry => entry.slot === slot).length !== 1) continue;
    const choices = targetBoneSlots.filter(entry => entry.slot === slot);
    if (choices.length !== 1 || usedTargetBones.has(choices[0]!.boneId)) continue;
    boneMap[boneId] = choices[0]!.boneId;
    usedTargetBones.add(choices[0]!.boneId);
  }
  const norm = (s: string | undefined) => (s ?? '').trim().normalize('NFKC').toLowerCase();
  for (const srcBone of source.bones ?? []) {
    if (boneMap[srcBone.id]) continue;
    const srcName = norm(srcBone.name);
    if (!srcName || (source.bones ?? []).filter(bone => norm(bone.name) === srcName).length > 1) continue;
    const slot = sourceBoneSlots.get(srcBone.id)?.slot;
    if (slot && targetBoneSlots.filter(entry => entry.slot === slot).length > 1) continue;
    const matches = targetBones.filter(bone => norm(bone.name) === srcName);
    if (matches.length === 1 && !usedTargetBones.has(matches[0]!.id)) {
      boneMap[srcBone.id] = matches[0]!.id;
      usedTargetBones.add(matches[0]!.id);
    }
  }

  // Controller mapping by matching builtinKind
  const controllerMap: Record<string, string> = {};
  for (const srcCtrl of source.controllers ?? []) {
    if (!srcCtrl.builtinKind) continue;
    const match = (target.controllers ?? []).find(
      (dstCtrl) => dstCtrl.builtinKind === srcCtrl.builtinKind,
    );
    if (match) controllerMap[srcCtrl.id] = match.id;
  }

  // Rest rotation offsets for mapped bones
  const restRotationOffsets: Record<string, number> = {};
  for (const [srcBoneId, dstBoneId] of Object.entries(boneMap)) {
    const srcBone = source.bones?.find((b) => b.id === srcBoneId);
    const dstBone = targetBones.find((b) => b.id === dstBoneId);
    if (srcBone && dstBone) {
      const diff = dstBone.restLocal.rotationDeg - srcBone.restLocal.rotationDeg;
      if (Math.abs(diff) > 1e-6) restRotationOffsets[dstBoneId] = diff;
    }
  }

  return CharacterStructureMappingSchema.parse({
    sourceCharacterId: source.id,
    partMap,
    boneMap,
    controllerMap,
    scaleRatio: 1,
    restRotationOffsets,
    sourceStructureSignature: computeCharacterStructureSignature(source),
    targetStructureSignature: computeCharacterStructureSignature(target),
  });
}

/**
 * Q72: Grades compatibility between two Characters cleanly as `direct`, `needs-adaptation`,
 * or `incompatible`.
 */
export function classifyCharacterCompatibility(
  source: Character,
  target: Character,
  mappingUsed?: CharacterStructureMapping,
): CharacterCompatibilityReport {
  if (source.mode !== target.mode) {
    return {
      grade: 'incompatible',
      matchedPartIds: {},
      matchedBoneIds: {},
      unmatchedPartIds: source.mode === 'adaptive-parts' ? source.parts.map((p) => p.partId) : [],
      unmatchedBoneIds: source.mode === 'adaptive-parts' ? (source.bones ?? []).map((b) => b.id) : [],
      reasons: [`角色结构模式不同（${source.mode} → ${target.mode}）。`],
    };
  }
  if (source.mode !== 'adaptive-parts' || target.mode !== 'adaptive-parts') {
    return {
      grade: 'direct',
      matchedPartIds: {},
      matchedBoneIds: {},
      unmatchedPartIds: [],
      unmatchedBoneIds: [],
      reasons: [],
    };
  }

  const mapping = mappingUsed ?? replacementStructureMapping(source, target);
  const unmatchedPartIds = source.parts
    .map((p) => p.partId)
    .filter((id) => !mapping.partMap[id]);
  const unmatchedBoneIds = (source.bones ?? [])
    .map((b) => b.id)
    .filter((id) => !mapping.boneMap[id]);

  const reasons: string[] = [];
  if (unmatchedPartIds.length > 0) {
    reasons.push(`${unmatchedPartIds.length} 个源部件未找到直接对应槽位。`);
  }
  if (unmatchedBoneIds.length > 0) {
    reasons.push(`${unmatchedBoneIds.length} 根源骨骼未找到直接对应骨骼。`);
  }

  const hasAnyMatch =
    Object.keys(mapping.partMap).length > 0 || Object.keys(mapping.boneMap).length > 0;
  const hasRestOffset = Object.keys(mapping.restRotationOffsets).length > 0;

  let grade: CompatibilityGrade;
  if (unmatchedPartIds.length === 0 && unmatchedBoneIds.length === 0 && !hasRestOffset && mapping.scaleRatio === 1) {
    grade = 'direct';
  } else if (hasAnyMatch) {
    grade = 'needs-adaptation';
  } else {
    grade = 'incompatible';
  }

  return {
    grade,
    matchedPartIds: mapping.partMap,
    matchedBoneIds: mapping.boneMap,
    unmatchedPartIds,
    unmatchedBoneIds,
    reasons,
  };
}

/**
 * Q76: Checks whether a saved structural mapping is still valid or partially stale after
 * edits to source or target character structure (revalidating only affected entries).
 */
export function validateStructureMapping(
  source: AdaptivePartsCharacter,
  target: AdaptivePartsCharacter,
  mapping: CharacterStructureMapping,
): {
  readonly valid: boolean;
  readonly staleSourcePartIds: readonly string[];
  readonly staleTargetPartIds: readonly string[];
  readonly staleSourceBoneIds: readonly string[];
  readonly staleTargetBoneIds: readonly string[];
} {
  const srcParts = new Set(source.parts.map((p) => p.partId));
  const dstParts = new Set(target.parts.map((p) => p.partId));
  const srcBones = new Set((source.bones ?? []).map((b) => b.id));
  const dstBones = new Set((target.bones ?? []).map((b) => b.id));

  const staleSourcePartIds: string[] = [];
  const staleTargetPartIds: string[] = [];
  for (const [s, t] of Object.entries(mapping.partMap)) {
    if (!srcParts.has(s)) staleSourcePartIds.push(s);
    if (!dstParts.has(t)) staleTargetPartIds.push(t);
  }

  const staleSourceBoneIds: string[] = [];
  const staleTargetBoneIds: string[] = [];
  for (const [s, t] of Object.entries(mapping.boneMap)) {
    if (!srcBones.has(s)) staleSourceBoneIds.push(s);
    if (!dstBones.has(t)) staleTargetBoneIds.push(t);
  }

  const valid =
    staleSourcePartIds.length === 0 &&
    staleTargetPartIds.length === 0 &&
    staleSourceBoneIds.length === 0 &&
    staleTargetBoneIds.length === 0;

  return {
    valid,
    staleSourcePartIds,
    staleTargetPartIds,
    staleSourceBoneIds,
    staleTargetBoneIds,
  };
}

function replacementStructureMapping(
  source: AdaptivePartsCharacter, target: AdaptivePartsCharacter, overrides?: CharacterReplacementMappingOverrides,
): CharacterStructureMapping {
  const suggested = suggestStructuralMapping(source, target);
  const saved = target.structureMappings?.find(item => item.sourceCharacterId === source.id);
  function merge(automatic: Record<string, string>, previous: Readonly<Record<string, string>> | undefined,
    manual: Readonly<Record<string, string | null>> | undefined, skipped: readonly string[] | undefined,
    sourceIds: Set<string>, targetIds: Set<string>) {
    const available = new Set(targetIds);
    const assigned: Record<string, string> = {};
    const muted = new Set((skipped ?? []).filter(id => sourceIds.has(id)));
    for (const [sourceId, targetId] of Object.entries(manual ?? {})) {
      if (!sourceIds.has(sourceId) || (targetId !== null && !available.has(targetId))) {
        throw new Error('对应关系已失效或同一个目标被重复选择。请更新预览后重试。');
      }
      if (targetId === null) muted.add(sourceId);
      else { muted.delete(sourceId); assigned[sourceId] = targetId; available.delete(targetId); }
    }
    for (const layer of [previous ?? {}, automatic]) {
      for (const [sourceId, targetId] of Object.entries(layer)) {
        if (!sourceIds.has(sourceId) || !available.has(targetId) || muted.has(sourceId) || assigned[sourceId]) continue;
        assigned[sourceId] = targetId;
        available.delete(targetId);
      }
    }
    return { matched: assigned, skipped: [...muted] };
  }
  const partResult = merge(suggested.partMap, saved?.partMap, overrides?.partMap, saved?.skippedPartIds,
    new Set(source.parts.map(row => row.partId)), new Set(target.parts.map(row => row.partId)));
  const boneResult = merge(suggested.boneMap, saved?.boneMap, overrides?.boneMap, saved?.skippedBoneIds,
    new Set(source.bones?.map(row => row.id)), new Set(target.bones?.map(row => row.id)));
  const partMap = partResult.matched, boneMap = boneResult.matched;
  const restRotationOffsets: Record<string, number> = {};
  for (const [a, b] of Object.entries(boneMap)) {
    const src = source.bones?.find(bone => bone.id === a);
    const dst = target.bones?.find(bone => bone.id === b);
    if (src && dst && src.restLocal.rotationDeg !== dst.restLocal.rotationDeg) restRotationOffsets[b] = dst.restLocal.rotationDeg - src.restLocal.rotationDeg;
  }
  return CharacterStructureMappingSchema.parse({ ...suggested, partMap, boneMap, restRotationOffsets,
    ...(partResult.skipped.length ? { skippedPartIds: partResult.skipped } : {}),
    ...(boneResult.skipped.length ? { skippedBoneIds: boneResult.skipped } : {}),
    scaleRatio: saved?.scaleRatio ?? suggested.scaleRatio });
}

export function previewCharacterDefinitionReplacement(source: Character, target: Character,
  overrides?: CharacterReplacementMappingOverrides) {
  const mapping = source.mode === 'adaptive-parts' && target.mode === 'adaptive-parts'
    ? replacementStructureMapping(source, target, overrides) : undefined;
  const report = classifyCharacterCompatibility(source, target, mapping);
  const rows = <T extends { id: string; name: string; slot?: string }>(from: T[], to: T[], matched: Readonly<Record<string, string>>) =>
    from.map(row => {
      const chosen = matched[row.id];
      const semanticCandidates = to.filter(item => row.slot && item.slot === row.slot);
      const candidates = semanticCandidates.length ? semanticCandidates : to.filter(item => item.name.trim().toLowerCase() === row.name.trim().toLowerCase());
      return { sourceId: row.id, sourceName: row.name, targetId: chosen ?? null,
        status: chosen ? 'matched' as const : candidates.length > 1 ? 'ambiguous' as const : 'missing' as const, candidates };
    });
  const parts = (character: Character) => {
    if (character.mode !== 'adaptive-parts') return [];
    const slots = resolveCharacterSemanticPartSlots(character);
    return character.parts.map((item, index) => ({ id: item.partId, name: item.displayName ?? `部件 ${index + 1}`, slot: slots.get(item.partId)?.slot }));
  };
  const bones = (character: Character) => {
    if (character.mode !== 'adaptive-parts') return [];
    const slots = resolveCharacterSemanticBoneSlots(character);
    return (character.bones ?? []).map(item => ({ id: item.id, name: item.name ?? '未命名骨骼', slot: slots.get(item.id)?.slot }));
  };
  const targetParts = parts(target), targetBones = bones(target);
  return { ...report, mapping, targetParts, targetBones,
    parts: rows(parts(source), targetParts, report.matchedPartIds),
    bones: rows(bones(source), targetBones, report.matchedBoneIds) };
}

function retargetTrackKeys(track: AnimationTrack, mapping: CharacterStructureMapping, targetBoneId?: string, endMs = Infinity) {
  const isOffset = track.property === 'transform.offsetX' || track.property === 'transform.offsetY';
  const rotationOffset = targetBoneId && track.property === 'transform.rotationDeg'
    ? (mapping.restRotationOffsets[targetBoneId] ?? 0) : 0;
  return track.keys.filter(key => key.timeMs <= endMs).map(key => ({
    ...key, value: isOffset ? key.value * mapping.scaleRatio : key.value + rotationOffset,
  }));
}

export interface RetargetMotionInput {
  readonly sourceShotId: string;
  readonly sourceLayerId: string;
  readonly targetShotId: string;
  readonly targetLayerId: string;
  readonly mappingOverride?: Partial<CharacterStructureMapping>;
  readonly saveMapping?: boolean;
}

export interface RetargetMotionResult {
  readonly project: Project;
  readonly migratedTrackCount: number;
  readonly unmappedTrackTargets: readonly string[];
  readonly reusedSavedMapping: boolean;
  readonly mapping: CharacterStructureMapping;
}

/**
 * Q73/Q76/U18: Retargets part AND bone motion tracks from a source Character Layer
 * onto a compatible target Character Layer, applying `scaleRatio` to translation
 * offsets and `restRotationOffsets` to bone rotations, and persisting the reusable
 * `CharacterStructureMapping` on the target Character so repeated migrations reuse it!
 */
export function retargetCharacterMotion(
  rawProject: Project,
  input: RetargetMotionInput,
  now: () => Date = () => new Date(),
): RetargetMotionResult {
  const project = ProjectSchema.parse(rawProject);
  const srcShot = project.shots.find((s) => s.id === input.sourceShotId);
  const dstShot = project.shots.find((s) => s.id === input.targetShotId);
  const srcLayer = srcShot?.layers.find((l) => l.id === input.sourceLayerId);
  const dstLayer = dstShot?.layers.find((l) => l.id === input.targetLayerId);
  if (!srcShot || !dstShot || !srcLayer || !dstLayer) {
    throw new Error('源或目标镜头图层不存在。');
  }
  if (dstLayer.locked) throw new Error('目标图层已锁定，无法迁移表演。');
  if (srcLayer.source.kind !== 'character' || dstLayer.source.kind !== 'character') {
    throw new Error('动作重映射仅支持角色图层。');
  }

  const srcChar = project.characters.find(
    (c): c is AdaptivePartsCharacter =>
      c.id === (srcLayer.source as { characterId: string }).characterId &&
      c.mode === 'adaptive-parts',
  );
  const dstChar = project.characters.find(
    (c): c is AdaptivePartsCharacter =>
      c.id === (dstLayer.source as { characterId: string }).characterId &&
      c.mode === 'adaptive-parts',
  );
  if (!srcChar || !dstChar) {
    throw new Error('动作重映射需要源与目标均为分件/骨骼角色。');
  }

  const saved = dstChar.structureMappings?.find((m) => m.sourceCharacterId === srcChar.id);
  const savedValid = saved ? validateStructureMapping(srcChar, dstChar, saved).valid : false;
  const baseMapping =
    saved && savedValid ? saved : suggestStructuralMapping(srcChar, dstChar);

  const mapping = CharacterStructureMappingSchema.parse({
    ...baseMapping,
    ...(input.mappingOverride ?? {}),
    sourceCharacterId: srcChar.id,
    sourceStructureSignature: computeCharacterStructureSignature(srcChar),
    targetStructureSignature: computeCharacterStructureSignature(dstChar),
  });

  const srcTracks = srcLayer.shotMotion?.tracks ?? [];
  const dstBaseMotion = createCharacterPartAnimationClip(project, dstShot.id, dstLayer.id);
  const dstTracks = [...dstBaseMotion.tracks];
  const unmappedTrackTargets: string[] = [];
  let migratedTrackCount = 0;

  for (const track of srcTracks) {
    if (track.target.kind === 'character-part') {
      const dstPartId = mapping.partMap[track.target.partId];
      if (!dstPartId) {
        unmappedTrackTargets.push(`part:${track.target.partId}`);
        continue;
      }
      const mappedKeys = retargetTrackKeys(track, mapping, undefined, dstShot.durationMs);
      if (mappedKeys.length === 0) continue;
      const dstTarget = { kind: 'character-part' as const, layerId: dstLayer.id, partId: dstPartId };
      const existingIdx = dstTracks.findIndex(
        (t) =>
          t.target.kind === 'character-part' &&
          t.target.partId === dstPartId &&
          t.property === track.property,
      );
      const nextTrack = { target: dstTarget, property: track.property, keys: mappedKeys };
      if (existingIdx >= 0) dstTracks[existingIdx] = nextTrack;
      else dstTracks.push(nextTrack);
      migratedTrackCount += 1;
    } else if (track.target.kind === 'character-bone') {
      const dstBoneId = mapping.boneMap[track.target.boneId];
      if (!dstBoneId) {
        unmappedTrackTargets.push(`bone:${track.target.boneId}`);
        continue;
      }
      const mappedKeys = retargetTrackKeys(track, mapping, dstBoneId, dstShot.durationMs);
      if (mappedKeys.length === 0) continue;
      const dstTarget = { kind: 'character-bone' as const, layerId: dstLayer.id, boneId: dstBoneId };
      const existingIdx = dstTracks.findIndex(
        (t) =>
          t.target.kind === 'character-bone' &&
          t.target.boneId === dstBoneId &&
          t.property === track.property,
      );
      const nextTrack = { target: dstTarget, property: track.property, keys: mappedKeys };
      if (existingIdx >= 0) dstTracks[existingIdx] = nextTrack;
      else dstTracks.push(nextTrack);
      migratedTrackCount += 1;
    }
  }

  // Save reusable structure mapping on target character if requested (default true)
  const shouldSave = input.saveMapping ?? true;
  const nextCharacters = shouldSave
    ? project.characters.map((candidate) => {
        if (candidate.id !== dstChar.id || candidate.mode !== 'adaptive-parts') return candidate;
        const others = (candidate.structureMappings ?? []).filter(
          (m) => m.sourceCharacterId !== srcChar.id,
        );
        return { ...candidate, structureMappings: [...others, mapping] };
      })
    : project.characters;

  const nextShots = project.shots.map((shot) => {
    if (shot.id !== dstShot.id) return shot;
    return {
      ...shot,
      layers: shot.layers.map((layer) =>
        layer.id !== dstLayer.id
          ? layer
          : {
              ...layer,
              shotMotion: { ...dstBaseMotion, tracks: dstTracks },
            },
      ),
    };
  });

  return {
    project: ProjectSchema.parse({
      ...project,
      characters: nextCharacters,
      shots: nextShots,
      updatedAt: now().toISOString(),
    }),
    migratedTrackCount,
    unmappedTrackTargets: [...new Set(unmappedTrackTargets)],
    reusedSavedMapping: Boolean(saved && savedValid && !input.mappingOverride),
    mapping,
  };
}

export interface ImportedFaceIds {
  expressions?: ReadonlyMap<string, string>;
  poses?: ReadonlyMap<string, string>;
}

export interface ReplaceCharacterDefinitionInput {
  readonly importedFaceIds?: ImportedFaceIds;
  readonly shotId: string;
  readonly layerId: string;
  readonly targetCharacterId: string;
  /** Explicit opt-in: migrate shot dialogues whose speakerLayerId === layerId to targetCharacterId (never silent!). */
  readonly migrateDialogues?: boolean;
  readonly mappingOverride?: Partial<CharacterStructureMapping>;
  readonly targetOverrides?: CharacterReplacementMappingOverrides;
}

export interface ReplaceCharacterDefinitionResult {
  readonly project: Project;
  readonly compatibility: CharacterCompatibilityReport;
  readonly migratedTrackCount: number;
  readonly parkedTrackCount: number;
  readonly migratedDialogueIds: readonly string[];
  readonly mixedAxisSegments: readonly {
    kind: 'action' | 'native'; actionId?: string; boneId?: string; slots: readonly string[];
    startMs: number; endMs: number; canBake: boolean; baked: boolean;
  }[];
}

/** Same analysis as apply, without opting in to a bake or returning any mutation. */
export function previewCharacterReplacementMotion(project: Project, input: ReplaceCharacterDefinitionInput) {
  return replaceCharacterDefinitionInPlace(project, {
    // Evaluate on a coherent temporary cast. Applying a speaker change still requires explicit opt-in.
    ...input, migrateDialogues: true, targetOverrides: { ...input.targetOverrides, bakeMixedAxes: false },
  }).mixedAxisSegments;
}

/** Imported definitions can have new IDs for the same facial artwork. Refuse ambiguous name matches. */
export function characterFaceBindings(source: Character, target: Character, shot: Shot, layer: Layer, imported?: ImportedFaceIds) {
  const expressionImages = Object.keys(layer.characterAppearance?.expressionImages ?? {});
  const poseImages = Object.keys(layer.characterAppearance?.poseImages ?? {});
  const expressions = matchingNames(source.expressions ?? [], target.expressions ?? [], expressionImages, imported?.expressions);
  const poses = matchingNames(source.mouthPoseSet?.poses ?? [], target.mouthPoseSet?.poses ?? [],
    [...new Set([...poseImages, ...shot.timelineEvents.flatMap(e =>
      e.layerId === layer.id && e.type === 'mouth-pose' ? [e.poseId] : [])])], imported?.poses);
  if (!expressions || !poses) return undefined;
  // A matching name alone does not make a hand-painted override visible (projectCharacterAppearance).
  if (target.mode === 'composite') {
    if (expressionImages.length || poseImages.length || layer.characterAppearance?.mouthOpenAssetId) return undefined;
  } else if (expressionImages.some(id => target.expressions?.find(e => e.id === expressions[id])?.visualSource) ||
      poseImages.some(id => !target.mouthPoseSet?.poses.some(p => p.id === poses[id] &&
        p.target.kind === 'face' && p.source.kind === 'image')) ||
      (layer.characterAppearance?.mouthOpenAssetId && target.mouthOpenVisualSource)) return undefined;
  return { expressions, poses };
}

/**
 * Q71/Q72/Q74/U17: Explicit in-place replacement of a Layer's logical Character definition
 * with another Character definition.
 * - Preserves layerId, coordinates, parent bindings, timeline placement, and dialogues.
 * - Migrates compatible part/bone tracks via structural mapping.
 * - Preserves any incompatible tracks inside `parkedRigPerformance` (NEVER silently deletes!).
 * - Updates dialogue speaker identity and canonical VoiceProfile ONLY when `migrateDialogues: true` is explicitly set.
 */
export function replaceCharacterDefinitionInPlace(
  rawProject: Project,
  input: ReplaceCharacterDefinitionInput,
  now: () => Date = () => new Date(),
): ReplaceCharacterDefinitionResult {
  const project = ProjectSchema.parse(rawProject);
  const shot = project.shots.find((s) => s.id === input.shotId);
  const layer = shot?.layers.find((l) => l.id === input.layerId);
  if (!shot || !layer) throw new Error('指定镜头或图层不存在。');
  if (layer.locked) throw new Error('图层已锁定，无法替换角色定义。');
  if (layer.source.kind !== 'character') throw new Error('目标图层不是角色图层。');

  const sourceChar = project.characters.find((c) => c.id === (layer.source as { characterId: string }).characterId);
  const targetChar = project.characters.find((c) => c.id === input.targetCharacterId);
  if (!sourceChar || !targetChar) throw new Error('源角色或目标角色定义不存在。');

  if (!input.migrateDialogues && sourceChar.id !== targetChar.id &&
      shot.dialogues.some(dialogue => dialogue.speakerLayerId === layer.id)) {
    throw new Error('这个角色有绑定的台词。保留原录音并转交给新演员时，请指定 migrateDialogues: true。');
  }

  const replacement = previewCharacterDefinitionReplacement(sourceChar, targetChar, input.targetOverrides);
  const compatibility = replacement;
  const migratedTracks: AnimationTrack[] = [];
  const incompatibleTracks: AnimationTrack[] = [];
  const mixedAxisSegments: ReplaceCharacterDefinitionResult['mixedAxisSegments'][number][] = [];

  const partMap: Record<string, string> = {};
  const boneMap: Record<string, string> = {};
  const ctrlMap = new Map<string, string>();
  let replacementMapping = replacement.mapping;

  if (sourceChar.mode === 'adaptive-parts' && targetChar.mode === 'adaptive-parts') {
    const mapping = CharacterStructureMappingSchema.parse({
      ...replacement.mapping,
      ...(input.mappingOverride ?? {}),
      sourceCharacterId: sourceChar.id,
      sourceStructureSignature: computeCharacterStructureSignature(sourceChar),
      targetStructureSignature: computeCharacterStructureSignature(targetChar),
    });
    replacementMapping = mapping;
    const validity = validateStructureMapping(sourceChar, targetChar, mapping);
    if (!validity.valid) throw new Error('角色对应关系已发生变化，请刷新预览。');
    Object.assign(partMap, mapping.partMap);
    Object.assign(boneMap, mapping.boneMap);

    const validTargets = new Set(targetChar.parts.map(part => part.partId));
    const validBones = new Set((targetChar.bones ?? []).map(bone => bone.id));
    const targetControllers = targetChar.controllers ?? [];
    type Controller = (typeof targetControllers)[number];
    function channels(control: Controller, remap: boolean): string {
      return [...new Set(control.samples.flatMap(sample => [
        ...Object.keys(sample.parts ?? {}).map(id => `part:${remap ? partMap[id] ?? 'unmapped' : id}`),
        ...Object.keys(sample.bones ?? {}).map(id => `bone:${remap ? boneMap[id] ?? 'unmapped' : id}`),
        ...(sample.expressionId ? ['expression'] : []),
      ]))].sort().join('|');
    }
    const assignedControllers = new Set<string>();
    for (const sourceCtrl of sourceChar.controllers ?? []) {
      const candidates = targetControllers.filter(targetCtrl => !assignedControllers.has(targetCtrl.id) &&
        sourceCtrl.dimension === targetCtrl.dimension &&
        JSON.stringify(sourceCtrl.xRange) === JSON.stringify(targetCtrl.xRange) &&
        JSON.stringify(sourceCtrl.yRange) === JSON.stringify(targetCtrl.yRange) &&
        channels(sourceCtrl, true) === channels(targetCtrl, false) &&
        (targetCtrl.id === sourceCtrl.id ||
          (sourceCtrl.builtinKind !== undefined && sourceCtrl.builtinKind === targetCtrl.builtinKind) ||
          sourceCtrl.name.trim().toLowerCase() === targetCtrl.name.trim().toLowerCase()));
      const matched = candidates.find(ctrl => ctrl.id === sourceCtrl.id) ?? (candidates.length === 1 ? candidates[0] : undefined);
      if (matched) { ctrlMap.set(sourceCtrl.id, matched.id); assignedControllers.add(matched.id); }
    }
    const boneOffsetTracks = new Map<string, AnimationTrack[]>();
    for (const track of layer.shotMotion?.tracks ?? []) {
      if (track.target.kind !== 'character-bone' ||
          (track.property !== 'transform.offsetX' && track.property !== 'transform.offsetY')) continue;
      const tracks = boneOffsetTracks.get(track.target.boneId) ?? [];
      tracks.push(track);
      boneOffsetTracks.set(track.target.boneId, tracks);
    }
    const sourceRest = characterBoneWorldRestTransforms(sourceChar);
    const targetRest = characterBoneWorldRestTransforms(targetChar);
    const migratedOffsets = new Set<AnimationTrack>();
    const sourceBones = new Map(sourceChar.bones?.map(bone => [bone.id, bone]));
    const targetBones = new Map(targetChar.bones?.map(bone => [bone.id, bone]));
    for (const [sourceBoneId, tracks] of boneOffsetTracks) {
      const src = sourceBones.get(sourceBoneId), targetId = boneMap[sourceBoneId], dst = targetBones.get(targetId ?? '');
      if (!src || !dst || !targetId || tracks.some(track => track.localControllerBakeId && !ctrlMap.has(track.localControllerBakeId))) continue;
      const basis = characterBoneOffsetBasis(characterBoneParentRestFrame(sourceRest, src), characterBoneParentRestFrame(targetRest, dst), false);
      const proportion = src.length && dst.length ? dst.length / src.length : 1;
      const parked = new Set<AnimationTrack>();
      const endMs = Math.max(...tracks.flatMap(track => track.keys.map(key => key.timeMs)));
      const intervals = Math.ceil(endMs * project.fps / 1000);
      const ownerCompatible = tracks.every(track => track.localControllerBakeId === tracks[0]?.localControllerBakeId);
      const authoredTimes = tracks.flatMap(track => track.keys.map(key => key.timeMs));
      const bakeTimes = intervals < 1200 && ownerCompatible
        ? [...new Set([0, endMs, ...authoredTimes, ...Array.from({ length: intervals }, (_, frame) =>
          frameTimeMs(frame, project.fps)).filter(time => time < endMs)])].sort((a, b) => a - b) : [];
      let requiresBake = false;
      const bake = !!input.targetOverrides?.bakeMixedAxes && bakeTimes.length > 0 && bakeTimes.length <= 1200;
      for (const axis of ['x', 'y'] as const) {
        const terms = tracks.map(track => ({ track, factor: (track.property === 'transform.offsetX' ? basis.x : basis.y)[axis] }))
          .filter(({ factor }) => Math.abs(factor) > 1e-9);
        const first = terms[0]?.track;
        if (!first) continue;
        const jointTiming = terms.every(({ track }) => track.localControllerBakeId === first.localControllerBakeId &&
          track.keys.length === first.keys.length && track.keys.every((key, index) => {
            return JSON.stringify({ ...key, value: 0 }) === JSON.stringify({ ...first.keys[index]!, value: 0 });
          }));
        if (!jointTiming) {
          requiresBake = true;
          if (!bake) { for (const { track } of terms) parked.add(track); continue; }
        }
        const property = axis === 'x' ? 'transform.offsetX' : 'transform.offsetY';
        const bakeOwner = first.localControllerBakeId ? ctrlMap.get(first.localControllerBakeId) : undefined;
        migratedTracks.push({ ...first, target: { kind: 'character-bone', layerId: layer.id, boneId: targetId }, property,
          ...(bakeOwner ? { localControllerBakeId: bakeOwner } : {}),
          keys: jointTiming ? first.keys.map((key, index) => ({ ...key, value: terms.reduce((sum, { track, factor }) =>
            sum + factor * track.keys[index]!.value, 0) * proportion * mapping.scaleRatio })) :
            bakeTimes.map(timeMs => ({ timeMs, interpolationToNext: 'linear', value: terms.reduce((sum, { track, factor }) =>
              sum + factor * evaluateAnimationTrackAtTime(track, timeMs), 0) * proportion * mapping.scaleRatio })) });
      }
      if (requiresBake) mixedAxisSegments.push({ kind: 'native', boneId: targetId, slots: [dst.name ?? targetId],
        startMs: 0, endMs, canBake: bakeTimes.length > 0 && bakeTimes.length <= 1200, baked: bake });
      for (const track of tracks) {
        migratedOffsets.add(track);
        if (parked.has(track)) incompatibleTracks.push(track);
      }
    }
    for (const oldTrack of layer.shotMotion?.tracks ?? []) {
      if (migratedOffsets.has(oldTrack)) continue;
      const bakeOwner = oldTrack.localControllerBakeId ? ctrlMap.get(oldTrack.localControllerBakeId) : undefined;
      if (oldTrack.localControllerBakeId && !bakeOwner) {
        incompatibleTracks.push(oldTrack);
        continue;
      }
      const track = bakeOwner ? { ...oldTrack, localControllerBakeId: bakeOwner } : oldTrack;
      if (track.target.kind === 'layer') {
        migratedTracks.push(track);
      } else if (track.target.kind === 'character-part') {
        const dstPartId = partMap[track.target.partId];
        if (dstPartId && validTargets.has(dstPartId)) {
          migratedTracks.push({
            ...track,
            target: { kind: 'character-part' as const, layerId: layer.id, partId: dstPartId },
            keys: retargetTrackKeys(track, mapping),
          });
        } else {
          incompatibleTracks.push(oldTrack);
        }
      } else if (track.target.kind === 'character-bone') {
        const dstBoneId = boneMap[track.target.boneId];
        if (dstBoneId && validBones.has(dstBoneId)) {
          migratedTracks.push({
            ...track,
            target: { kind: 'character-bone' as const, layerId: layer.id, boneId: dstBoneId },
            keys: retargetTrackKeys(track, mapping, dstBoneId),
          });
        } else {
          incompatibleTracks.push(oldTrack);
        }
      } else {
        incompatibleTracks.push(oldTrack);
      }
    }
  } else {
    for (const track of layer.shotMotion?.tracks ?? []) {
      if (track.target.kind === 'layer') migratedTracks.push(track);
      else incompatibleTracks.push(track);
    }
  }

  // R007 (Q74/Q75): Losslessly migrate compatible partOverrides, boneBasePose, appearancePartImages,
  // controllers, skins, and timeline events — and park EVERY incompatible item into a new parked record
  // WITHOUT overwriting any pre-existing `parkedRigPerformance` or `parkedRigBacklog`!
  const migratedPartOverrides: NonNullable<Layer['characterPartOverrides']> = {};
  const parkedPartOverrides: NonNullable<Layer['characterPartOverrides']> = {};
  for (const [srcPartId, overrideVal] of Object.entries(layer.characterPartOverrides ?? {})) {
    const dstPartId = partMap[srcPartId];
    if (dstPartId) migratedPartOverrides[dstPartId] = structuredClone(overrideVal);
    else parkedPartOverrides[srcPartId] = structuredClone(overrideVal);
  }

  const migratedBonePose: NonNullable<Layer['characterBoneBasePose']> = {};
  const parkedBonePose: NonNullable<Layer['characterBoneBasePose']> = {};
  for (const [srcBoneId, poseVal] of Object.entries(layer.characterBoneBasePose ?? {})) {
    const dstBoneId = boneMap[srcBoneId];
    if (dstBoneId) migratedBonePose[dstBoneId] = structuredClone(poseVal);
    else parkedBonePose[srcBoneId] = structuredClone(poseVal);
  }

  const face = characterFaceBindings(sourceChar, targetChar, shot, layer, input.importedFaceIds);
  let migratedAppearance = layer.characterAppearance ? structuredClone(layer.characterAppearance) : undefined;
  const parkedAppearancePartImages: NonNullable<NonNullable<Layer['parkedRigPerformance']>['appearancePartImages']> = {};
  if (migratedAppearance?.partImages) {
    const nextPartImages: typeof migratedAppearance.partImages = {};
    for (const [srcPartId, imgVal] of Object.entries(migratedAppearance.partImages)) {
      const dstPartId = partMap[srcPartId];
      if (dstPartId) nextPartImages[dstPartId] = imgVal;
      else parkedAppearancePartImages[srcPartId] = imgVal;
    }
    if (Object.keys(nextPartImages).length > 0) {
      migratedAppearance.partImages = nextPartImages;
    } else {
      delete migratedAppearance.partImages;
    }
  }
  const sourceSkinId =
    typeof layer.characterAppearance?.skinId === 'string'
      ? layer.characterAppearance.skinId
      : undefined;
  if (migratedAppearance) {
    if (migratedAppearance.skinId !== null) delete migratedAppearance.skinId;
    if (face && migratedAppearance.expressionImages) migratedAppearance.expressionImages = Object.fromEntries(
      Object.entries(migratedAppearance.expressionImages).map(([id, image]) => [face.expressions[id]!, image]));
    if (face && migratedAppearance.poseImages) migratedAppearance.poseImages = Object.fromEntries(
      Object.entries(migratedAppearance.poseImages).map(([id, image]) => [face.poses[id]!, image]));
    if (Object.keys(migratedAppearance).length === 0) migratedAppearance = undefined;
  }

  const migratedCtrlValues: NonNullable<Layer['controllerValues']> = {};
  const parkedCtrlValues: NonNullable<Layer['controllerValues']> = {};
  for (const [srcCtrlId, val] of Object.entries(layer.controllerValues ?? {})) {
    const dstCtrlId = ctrlMap.get(srcCtrlId);
    if (dstCtrlId) migratedCtrlValues[dstCtrlId] = { ...val };
    else parkedCtrlValues[srcCtrlId] = { ...val };
  }

  const migratedCtrlTracks: NonNullable<Layer['controllerTracks']> = [];
  const parkedCtrlTracks: NonNullable<Layer['controllerTracks']> = [];
  for (const track of layer.controllerTracks ?? []) {
    const dstCtrlId = ctrlMap.get(track.controllerId);
    if (dstCtrlId) migratedCtrlTracks.push({ ...track, controllerId: dstCtrlId });
    else parkedCtrlTracks.push(track);
  }

  const migratedCtrlUnbound: NonNullable<Layer['controllerUnboundRanges']> = [];
  const parkedCtrlUnbound: NonNullable<Layer['controllerUnboundRanges']> = [];
  for (const range of layer.controllerUnboundRanges ?? []) {
    const dstCtrlId = ctrlMap.get(range.controllerId);
    if (dstCtrlId) migratedCtrlUnbound.push({ ...range, controllerId: dstCtrlId });
    else parkedCtrlUnbound.push(range);
  }

  // Migrate compatible expressions, actions, attachments & skins by ID or normalized name; park unmatched!
  const srcExprById = new Map((sourceChar.expressions ?? []).map((e) => [e.id, e]));
  const dstExprs = targetChar.expressions ?? [];
  const resolveExprId = (srcExprId: string): string | null => {
    const byId = dstExprs.find((e) => e.id === (input.importedFaceIds?.expressions?.get(srcExprId) ?? srcExprId));
    if (byId) return byId.id;
    const srcName = srcExprById.get(srcExprId)?.name.trim().toLowerCase();
    if (!srcName) return null;
    return dstExprs.find((e) => e.name.trim().toLowerCase() === srcName)?.id ?? null;
  };

  const srcActions = sourceChar.mode === 'adaptive-parts' ? (sourceChar.actions ?? []) : [];
  const dstActions = targetChar.mode === 'adaptive-parts' ? (targetChar.actions ?? []) : [];
  const srcActionById = new Map(srcActions.map((a) => [a.id, a]));
  const generatedActions: LayeredCharacterAction[] = [];
  const generatedMappings: CharacterUniversalMotionMapping[] = [];
  const generatedByAction = new Map<string, string>();
  const boneMasksByAction = new Map<string, Map<string, string[]>>();
  const occupiedTargetBonesByAction = new Map<string, Set<string>>();
  const nextPreferredMappings = new Map<string, CharacterUniversalMotionMapping>();
  const mixedActions = new Map<string, { slots: readonly string[]; canBake: boolean; baked: boolean }>();
  const offsets = (property: string) => property === 'transform.offsetX' || property === 'transform.offsetY';
  const actionPlacementKey = (event: CharacterActionEvent) =>
    JSON.stringify([event.actionId, event.mask?.properties && [...event.mask.properties].sort(), event.directionSign === -1]);
  const resolveActionId = (event: CharacterActionEvent): string | null => {
    const srcActionId = event.actionId;
    const source = srcActionById.get(srcActionId);
    const sourceMotion = source && 'kind' in source && !source.instanceScope && sourceChar.mode === 'adaptive-parts'
      ? (sourceChar.universalMotionActionSources?.find(item => item.generatedActionId === source.id) ??
        sourceChar.universalMotionMappings?.find(item => item.generatedActionId === source.id)) : undefined;
    const properties = event.mask?.properties;
    const singleTranslationAxis = properties && properties.includes('transform.offsetX') !== properties.includes('transform.offsetY');
    const nativeSubset = !!sourceMotion && (!!sourceMotion.nativeChannelSubset || !!singleTranslationAxis);
    const sourceTracks = source && 'kind' in source ? source.boneTracks ?? [] : [];
    let retainSourceBasis = nativeSubset;
    const byId = !sourceMotion && dstActions.find(a => a.id === srcActionId && (!('kind' in a) || !a.instanceScope));
    if (byId) return byId.id;
    if (sourceMotion && source && 'kind' in source && sourceChar.mode === 'adaptive-parts' &&
        targetChar.mode === 'adaptive-parts' && targetChar.bones?.length) {
      const placementKey = actionPlacementKey(event);
      const generated = generatedByAction.get(placementKey);
      if (generated) return generated;
      const targetPreference = targetChar.universalMotionMappings?.find(row => row.universalMotionId === sourceMotion.universalMotionId);
      const targetRules = new Map(targetPreference?.rules.map(rule => [rule.sourceSlot, rule]));
      const chosen = input.targetOverrides?.boneMap ?? {};
      let plan: ReturnType<typeof planUniversalMotionRetarget>;
      try {
        const rules = sourceMotion.rules.map(rule => {
          if (!rule.targetBoneId) return rule;
          const saved = targetRules.get(rule.sourceSlot);
          const targetBoneId = Object.hasOwn(chosen, rule.targetBoneId) ? boneMap[rule.targetBoneId]
            : saved ? saved.targetBoneId : boneMap[rule.targetBoneId];
          return { ...rule, targetBoneId };
        });
        const options = { rules, rootMotionMode: sourceMotion.rootMotionMode, allowExaggeration: sourceMotion.allowExaggeration };
        plan = planUniversalMotionRetarget(project, sourceMotion.universalMotionId, targetChar.id, options);
        // The mixer mirrors in character space. Reuse the full catalog tracks
        // when they can express the motion directly, including quarter turns.
        if (event.directionSign === -1 && plan.translationBakeSlots.length) retainSourceBasis = true;
        if (!retainSourceBasis && plan.translationBakeSlots.length) {
          const samples = Math.ceil(plan.durationMs * project.fps / 1000);
          const canBake = samples < 1200;
          const baked = !!input.targetOverrides?.bakeMixedAxes && canBake;
          mixedActions.set(placementKey, { slots: plan.translationBakeSlots, canBake, baked });
          if (baked) plan = planUniversalMotionRetarget(project, sourceMotion.universalMotionId, targetChar.id, options,
            Array.from({ length: samples + 1 }, (_, index) => Math.min(plan.durationMs, frameTimeMs(index, project.fps))));
        }
      } catch { return null; }
      let tracks: Readonly<NonNullable<LayeredCharacterAction['boneTracks']>>;
      const selected = (property: string) => !nativeSubset || !properties || properties.some(value => value === property);
      const plannedTracks = mixedActions.get(placementKey)?.baked ? plan.boneTracks : plan.boneTracks.filter(track =>
        !plan.translationBakeChannels.some(channel => channel.boneId === track.boneId && channel.property === track.property));
      // A one-axis motion owns one direction even without an explicit mask.
      // Preserve it if the catalog would split it into two independent writers.
      const splitBones = new Set<string>();
      if (!retainSourceBasis) {
        for (const rule of sourceMotion.rules) {
          const targetId = plan.rules.find(row => row.sourceSlot === rule.sourceSlot)?.targetBoneId;
          if (targetId && sourceTracks.filter(t => t.boneId === rule.targetBoneId && offsets(t.property)).length === 1 &&
              plannedTracks.filter(t => t.boneId === targetId && offsets(t.property)).length === 2) {
            splitBones.add(targetId);
          }
        }
      }
      if (retainSourceBasis || splitBones.size) {
        const sourceWorld = characterBoneWorldRestTransforms(sourceChar);
        const targetWorld = characterBoneWorldRestTransforms(targetChar);
        const reference = findUniversalMotion(project.universalMotions, sourceMotion.universalMotionId)?.referenceSkeleton;
        tracks = sourceMotion.rules.flatMap(rule => {
          const targetRule = plan.rules.find(row => row.sourceSlot === rule.sourceSlot);
          const sourceBone = sourceChar.bones?.find(bone => bone.id === rule.targetBoneId);
          const targetBone = targetChar.bones?.find(bone => bone.id === targetRule?.targetBoneId);
          if (!sourceBone || !targetBone || !targetRule) return [];
          if (!retainSourceBasis && !splitBones.has(targetBone.id)) return [];
          const refLength = reference?.find(bone => bone.slot === rule.sourceSlot)?.length;
          const proportion = universalMotionTranslationScale(targetRule, refLength, targetBone.length) /
            universalMotionTranslationScale(rule, refLength, sourceBone.length);
          const from = characterBoneParentRestFrame(sourceWorld, sourceBone);
          const to = characterBoneParentRestFrame(targetWorld, targetBone);
          const selectedTracks = sourceTracks.filter(track => track.boneId === sourceBone.id && selected(track.property));
          const translations = selectedTracks.filter(track => offsets(track.property)).map(track => {
            // Retain source-axis ownership and curves; only the mixer projects
            // their combined displacement. Compose the original basis on later swaps.
            const sourceBasis = characterBoneTrackParentFrame(from, track.offsetBasis);
            const basis = characterBoneOffsetBasis(sourceBasis, to, false);
            const identity = Math.abs(basis.x.x - 1) < 1e-12 && Math.abs(basis.y.y - 1) < 1e-12 &&
              basis.x.y === 0 && basis.y.x === 0;
            return { boneId: targetBone.id, property: track.property,
              keys: track.keys.map(key => ({ ...key, value: key.value * proportion })),
              ...(identity ? {} : { offsetBasis: basis }) };
          });
          // Use the catalog plan for rotation/scale, not an intermediate rig's
          // already-clamped values. Only carry channels present in this take.
          return [...translations, ...plan.boneTracks.filter(track => track.boneId === targetBone.id &&
            !offsets(track.property) && selectedTracks.some(authored => authored.property === track.property))];
        });
        if (!retainSourceBasis) tracks = [...tracks, ...plannedTracks.filter(track => !splitBones.has(track.boneId))];
        const end = characterActionSourceExtentMs(source);
        // Keep an extent anchor only if filtering actually removed the end.
        if (tracks.length && tracks.every(track => track.keys.at(-1)!.timeMs < end)) {
          const [first, ...rest] = tracks;
          const last = first!.keys.at(-1)!;
          tracks = [{ ...first!, keys: [...first!.keys, { ...last, timeMs: end }] }, ...rest];
        }
      } else {
        tracks = plannedTracks;
      }
      if (!tracks.length) return null;
      const sorted = (rows: typeof tracks) => [...rows].sort((a, b) =>
        a.boneId.localeCompare(b.boneId) || a.property.localeCompare(b.property));
      const expected = sorted(tracks);
      const matchesTracks = (rows: typeof tracks) => rows.length === expected.length && sorted(rows).every((row, i) => {
        const original = expected[i]!;
        if (row.boneId !== original.boneId || row.property !== original.property ||
            JSON.stringify(row.offsetBasis) !== JSON.stringify(original.offsetBasis) || row.keys.length !== original.keys.length) return false;
        // Only the derived translation value can pick up roundoff on a scale round trip.
        // Never quantize persisted keys or relax comparison of timing and easing.
        return row.keys.every(({ value, ...key }, j) => {
          const { value: other, ...otherKey } = original.keys[j]!;
          return (value === other || (offsets(row.property) &&
            Math.abs(value - other) <= 8 * Number.EPSILON * Math.max(Math.abs(value), Math.abs(other)))) &&
            JSON.stringify(key) === JSON.stringify(otherKey);
        });
      });
      // Selecting an action's only authored axis is not a partial action when
      // the resulting tracks are identical to the complete catalog plan.
      const equivalentToFull = !plan.translationBakeSlots.length && matchesTracks(plan.boneTracks);
      const storesSubset = !equivalentToFull && (!!sourceMotion.nativeChannelSubset ||
        sourceTracks.some(track => !selected(track.property)));
      // Masks are authored against this source action's output bones. Resolve
      // each through the same slot mapping as its regenerated destination.
      const maskBones = new Map<string, string[]>();
      for (const rule of sourceMotion.rules) {
        if (!rule.targetBoneId) continue;
        const targets = maskBones.get(rule.targetBoneId) ?? [];
        const bone = plan.rules.find(item => item.sourceSlot === rule.sourceSlot)?.targetBoneId;
        if (bone && !targets.includes(bone)) targets.push(bone);
        maskBones.set(rule.targetBoneId, targets);
      }
      boneMasksByAction.set(placementKey, maskBones);
      occupiedTargetBonesByAction.set(placementKey, new Set(tracks.map(track => track.boneId)));
      const matchingMapping = [...targetChar.universalMotionActionSources ?? [], ...targetChar.universalMotionMappings ?? [],
        ...generatedMappings].find(item => item.universalMotionId === sourceMotion.universalMotionId &&
          (!!item.nativeChannelSubset === storesSubset || equivalentToFull) &&
          item.rootMotionMode === plan.rootMotionMode && item.allowExaggeration === sourceMotion.allowExaggeration &&
          JSON.stringify(item.rules) === JSON.stringify(plan.rules) &&
          [...dstActions, ...generatedActions].some(action => action.id === item.generatedActionId &&
            'kind' in action && !action.instanceScope && !action.tracks.length && matchesTracks(action.boneTracks ?? [])));
      if (matchingMapping) {
        generatedByAction.set(placementKey, matchingMapping.generatedActionId);
        return matchingMapping.generatedActionId;
      }
      if (dstActions.length + generatedActions.length >= 64) return null;
      const names = new Set([...dstActions, ...generatedActions].map(item => item.name.toLowerCase()));
      const baseName = plan.universalMotionName.slice(0, storesSubset ? 48 : 52) + (storesSubset ? ' · 选轴' : '');
      let name = baseName;
      for (let i = 2; names.has(name.toLowerCase()); i += 1) name = `${baseName} (${i})`;
      const action = LayeredCharacterActionSchema.parse({
        id: crypto.randomUUID(), name, kind: 'layered', tracks: [], boneTracks: tracks,
      });
      generatedActions.push(action);
      const mapping = CharacterUniversalMotionMappingSchema.parse({ ...sourceMotion, generatedActionId: action.id, rules: plan.rules,
        nativeChannelSubset: storesSubset ? true : undefined });
      generatedMappings.push(mapping);
      if (!storesSubset && !targetPreference &&
        sourceChar.universalMotionMappings?.some(item => item.generatedActionId === srcActionId))
        nextPreferredMappings.set(sourceMotion.universalMotionId, mapping);
      generatedByAction.set(placementKey, action.id);
      return action.id;
    }
    const srcName = source?.name.trim().toLowerCase();
    if (!srcName || source && 'kind' in source && source.instanceScope) return null;
    const named = dstActions.filter(a => a.name.trim().toLowerCase() === srcName &&
      ('kind' in a) === Boolean(source && 'kind' in source) && (!('kind' in a) || !a.instanceScope));
    return named.length === 1 ? named[0]!.id : null;
  };

  const srcSkins = sourceChar.mode !== 'composite' ? (sourceChar.skins ?? []) : [];
  const dstSkins = targetChar.mode !== 'composite' ? (targetChar.skins ?? []) : [];
  const srcSkinById = new Map(srcSkins.map((s) => [s.id, s]));
  const resolveSkinId = (srcSkinId: string): string | null => {
    const byId = dstSkins.find((s) => s.id === srcSkinId);
    if (byId) return byId.id;
    const srcName = srcSkinById.get(srcSkinId)?.name.trim().toLowerCase();
    if (!srcName) return null;
    return dstSkins.find((s) => s.name.trim().toLowerCase() === srcName)?.id ?? null;
  };

  const nextEvents: Shot['timelineEvents'] = [];
  const parkedActionAndAttachEvents: NonNullable<Layer['parkedRigPerformance']>['events'] = [];
  const parkedExpressionEvents: NonNullable<NonNullable<Layer['parkedRigPerformance']>['expressionEvents']> = [];
  const parkedSkinEvents: NonNullable<NonNullable<Layer['parkedRigPerformance']>['skinEvents']> = [];

  for (const ev of shot.timelineEvents) {
    if (ev.layerId !== layer.id) {
      nextEvents.push(ev);
      continue;
    }
    if (ev.type === 'expression') {
      const mapped = resolveExprId(ev.expressionId);
      const bakeOwner = ev.localControllerBakeId && ctrlMap.get(ev.localControllerBakeId);
      if (mapped && (!ev.localControllerBakeId || bakeOwner))
        nextEvents.push({ ...ev, expressionId: mapped, ...(bakeOwner ? { localControllerBakeId: bakeOwner } : {}) });
      else parkedExpressionEvents.push(ev);
    } else if (ev.type === 'mouth-pose' && face?.poses[ev.poseId]) {
      nextEvents.push({ ...ev, poseId: face.poses[ev.poseId]! });
    } else if (ev.type === 'character-action') {
      const placementKey = actionPlacementKey(ev);
      const mapped = resolveActionId(ev);
      const mixed = mixedActions.get(placementKey);
      if (mixed) mixedAxisSegments.push({ kind: 'action', actionId: ev.actionId, startMs: ev.startMs, endMs: ev.endMs, ...mixed });
      const maskBones = boneMasksByAction.get(placementKey);
      const occupiedTargets = occupiedTargetBonesByAction.get(placementKey);
      const mask = ev.mask;
      // Descendants belong to the original rig. A user-paired destination
      // bone may live in another branch, and target-only descendants must not
      // silently join this occurrence's mask.
      const expandSource = !!maskBones && !!mask?.boneIds?.length && mask.includeBoneDescendants !== false && sourceChar.mode === 'adaptive-parts';
      const selectedBones = expandSource ? [...characterActionMaskBoneIds(mask, sourceChar) ?? []] : mask?.boneIds;
      const selectedParts = expandSource ? [...characterActionMaskPartIds(mask, sourceChar) ?? []] : mask?.partIds;
      if (mapped) nextEvents.push({ ...ev, actionId: mapped, ...(mask ? { mask: { ...mask,
        ...(selectedBones ? { boneIds: [...new Set(selectedBones.flatMap(id => {
          const destination = boneMap[id];
          // A structural-only alias must not enable a track regenerated from
          // another source bone (for instance a sibling's manual pairing).
          return maskBones?.get(id) ?? (destination && !occupiedTargets?.has(destination) ? [destination] : []);
        }))] } : {}),
        ...(selectedParts ? { partIds: [...new Set(selectedParts.flatMap(id => partMap[id] ? [partMap[id]!] : []))] } : {}),
        ...(expandSource ? { includeBoneDescendants: false } : {}),
      } } : {}) });
      else parkedActionAndAttachEvents.push(ev);
    } else if (ev.type === 'character-part-attachment') {
      const mappedPart = partMap[ev.partId];
      if (mappedPart) nextEvents.push({ ...ev, partId: mappedPart });
      else parkedActionAndAttachEvents.push(ev);
    } else if (ev.type === 'character-skin') {
      if (ev.skinId === null) {
        nextEvents.push(ev);
      } else {
        const mappedSkin = resolveSkinId(ev.skinId);
        if (mappedSkin) nextEvents.push({ ...ev, skinId: mappedSkin });
        else parkedSkinEvents.push(ev);
      }
    } else {
      nextEvents.push(ev);
    }
  }

  let migratedSkinId: string | undefined;
  let parkedSkinId: string | undefined;
  if (sourceSkinId) {
    const mapped = resolveSkinId(sourceSkinId);
    if (mapped) migratedSkinId = mapped;
    else parkedSkinId = sourceSkinId;
  }

  const hasAnyParkedData =
    incompatibleTracks.length > 0 ||
    Object.keys(parkedPartOverrides).length > 0 ||
    Object.keys(parkedBonePose).length > 0 ||
    Object.keys(parkedAppearancePartImages).length > 0 ||
    Object.keys(parkedCtrlValues).length > 0 ||
    parkedCtrlTracks.length > 0 ||
    parkedCtrlUnbound.length > 0 ||
    parkedActionAndAttachEvents.length > 0 ||
    parkedExpressionEvents.length > 0 ||
    parkedSkinEvents.length > 0 ||
    parkedSkinId !== undefined;

  const newParkedRecord: NonNullable<Layer['parkedRigPerformance']> | undefined = hasAnyParkedData
    ? {
        sourceCharacterId: sourceChar.id,
        ...(incompatibleTracks.length > 0
          ? {
              motion: {
                ...(layer.shotMotion ?? {}),
                tracks: incompatibleTracks,
              },
            }
          : {}),
        ...(Object.keys(parkedPartOverrides).length > 0 ? { overrides: parkedPartOverrides } : {}),
        ...(Object.keys(parkedAppearancePartImages).length > 0
          ? { appearancePartImages: parkedAppearancePartImages }
          : {}),
        ...(Object.keys(parkedBonePose).length > 0 ? { bonePose: parkedBonePose } : {}),
        events: parkedActionAndAttachEvents,
        partSemantics:
          sourceChar.mode === 'adaptive-parts' ? { ...(sourceChar.semanticSlotRoles ?? {}) } : {},
        partRest:
          sourceChar.mode === 'adaptive-parts'
            ? Object.fromEntries(
                sourceChar.parts.map((p) => [p.partId, JSON.stringify(p.restTransform ?? p.imageMapping ?? {})]),
              )
            : {},
        boneRest:
          sourceChar.mode === 'adaptive-parts'
            ? Object.fromEntries((sourceChar.bones ?? []).map((b) => [b.id, JSON.stringify(b.restLocal)]))
            : {},
        boneParts:
          sourceChar.mode === 'adaptive-parts'
            ? Object.fromEntries((sourceChar.bones ?? []).filter((b) => b.partId).map((b) => [b.id, b.partId!]))
            : {},
        boneParents:
          sourceChar.mode === 'adaptive-parts'
            ? Object.fromEntries((sourceChar.bones ?? []).map((b) => [b.id, b.parentBoneId]))
            : {},
        ...(Object.keys(parkedCtrlValues).length > 0 ? { controllerValues: parkedCtrlValues } : {}),
        ...(parkedCtrlTracks.length > 0 ? { controllerTracks: parkedCtrlTracks } : {}),
        ...(parkedCtrlUnbound.length > 0 ? { controllerUnboundRanges: parkedCtrlUnbound } : {}),
        ...(parkedExpressionEvents.length > 0 ? { expressionEvents: parkedExpressionEvents } : {}),
        ...(parkedSkinEvents.length > 0 ? { skinEvents: parkedSkinEvents } : {}),
        ...(parkedSkinId ? { skinId: parkedSkinId } : {}),
      }
    : undefined;

  // R007: NEVER overwrite pre-existing parkedRigPerformance — push it into parkedRigBacklog!
  let nextParkedRigPerformance = layer.parkedRigPerformance;
  let nextParkedRigBacklog = layer.parkedRigBacklog ? [...layer.parkedRigBacklog] : undefined;
  if (newParkedRecord) {
    if (layer.parkedRigPerformance) {
      nextParkedRigBacklog = [...(nextParkedRigBacklog ?? []), layer.parkedRigPerformance];
    }
    nextParkedRigPerformance = newParkedRecord;
  }

  const migratedBaseExprId =
    layer.source.expressionId ? resolveExprId(layer.source.expressionId) : null;
  const targetDefaultExprId =
    migratedBaseExprId ??
    (targetChar.mode === 'adaptive-parts'
      ? targetChar.defaultExpressionId ?? targetChar.expressions?.[0]?.id
      : targetChar.defaultExpressionId);

  const nextSource: Layer['source'] = {
    kind: 'character',
    characterId: targetChar.id,
    ...(targetDefaultExprId ? { expressionId: targetDefaultExprId } : {}),
  };

  // Build updated layer preserving layerId, transform, parenting, effects, migrated data & full parked backlog!
  const replacedLayerBase: Layer = {
    ...layer,
    source: nextSource,
  };
  if (nextParkedRigPerformance) replacedLayerBase.parkedRigPerformance = nextParkedRigPerformance;
  else delete replacedLayerBase.parkedRigPerformance;
  if (nextParkedRigBacklog && nextParkedRigBacklog.length > 0) {
    replacedLayerBase.parkedRigBacklog = nextParkedRigBacklog;
  } else {
    delete replacedLayerBase.parkedRigBacklog;
  }

  if (migratedSkinId) {
    migratedAppearance = { ...(migratedAppearance ?? {}), skinId: migratedSkinId };
  }
  if (migratedAppearance) replacedLayerBase.characterAppearance = migratedAppearance;
  else delete replacedLayerBase.characterAppearance;

  if (Object.keys(migratedPartOverrides).length > 0) {
    replacedLayerBase.characterPartOverrides = migratedPartOverrides;
  } else {
    delete replacedLayerBase.characterPartOverrides;
  }

  if (Object.keys(migratedBonePose).length > 0) {
    replacedLayerBase.characterBoneBasePose = migratedBonePose;
  } else {
    delete replacedLayerBase.characterBoneBasePose;
  }

  if (Object.keys(migratedCtrlValues).length > 0) {
    replacedLayerBase.controllerValues = migratedCtrlValues;
  } else {
    delete replacedLayerBase.controllerValues;
  }

  if (migratedCtrlTracks.length > 0) {
    replacedLayerBase.controllerTracks = migratedCtrlTracks;
  } else {
    delete replacedLayerBase.controllerTracks;
  }

  if (migratedCtrlUnbound.length > 0) {
    replacedLayerBase.controllerUnboundRanges = migratedCtrlUnbound;
  } else {
    delete replacedLayerBase.controllerUnboundRanges;
  }

  // A static actor also needs its calibrated basis before the first key is authored.
  const targetPivots = Object.entries(input.targetOverrides?.targetPartPivots ?? {});
  const hasPartOrBoneTracks = migratedTracks.some(
    (t) => t.target.kind === 'character-part' || t.target.kind === 'character-bone',
  );
  if (targetChar.mode === 'adaptive-parts' && (hasPartOrBoneTracks || targetPivots.length > 0)) {
    const tempProject: Project = {
      ...project,
      shots: project.shots.map((s) =>
        s.id !== shot.id
          ? s
          : {
              ...s,
              layers: s.layers.map((l) => (l.id === layer.id ? { ...replacedLayerBase, shotMotion: undefined } : l)),
            },
      ),
    };
    let newBasis = createCharacterPartAnimationClip(tempProject, shot.id, layer.id);
    // A different silhouette can put the joint far from the common PNG canvas center.
    // Calibrate before animation is installed, without editing the donor or its other appearances.
    for (const [partId, point] of targetPivots) {
      newBasis = recalibrateCharacterPartAnimationPivot(newBasis,
        { kind: 'character-part', layerId: layer.id, partId }, { space: 'target-local', ...point });
    }
    replacedLayerBase.shotMotion = { ...newBasis, tracks: migratedTracks };
  } else if (migratedTracks.length > 0) {
    replacedLayerBase.shotMotion = { tracks: migratedTracks };
  } else {
    delete replacedLayerBase.shotMotion;
  }

  const migratedDialogueIds: string[] = [];
  const nextDialogues = shot.dialogues.map((dialogue) => {
    if (input.migrateDialogues && dialogue.speakerLayerId === layer.id) {
      migratedDialogueIds.push(dialogue.id);
      // Preserve any selected profile that already belongs to this Character.
      // Use the default only when the opt-in speaker migration would otherwise
      // make the previous profile invalid. The existing audio stays bound.
      const compatibleProfile = project.voiceProfiles.some(profile => profile.id === dialogue.voiceProfileId && profile.characterId === targetChar.id);
      return { ...dialogue, characterId: targetChar.id,
        voiceProfileId: compatibleProfile ? dialogue.voiceProfileId : targetChar.defaultVoiceProfileId };
    }
    return dialogue;
  });

  // A prop or expression follows the same logical part, even though the new actor has different IDs.
  function rebind<T extends { parentLayerId?: string | null; parentAttachment?: LayerParentAttachment }>(binding: T): T {
    const attachment = binding.parentAttachment;
    if (binding.parentLayerId !== input.layerId || attachment?.target.kind !== 'character-part') return binding;
    const partId = partMap[attachment.target.partId];
    if (!partId || partId === attachment.target.partId) return binding;
    return { ...binding, parentAttachment: { ...attachment, target: { ...attachment.target, partId } } };
  }
  const nextShot: Shot = {
    ...shot,
    layers: shot.layers.map(child => {
      if (child.id === layer.id) return replacedLayerBase;
      const bound = rebind(child);
      return child.parentKeys ? { ...bound, parentKeys: child.parentKeys.map(rebind) } : bound;
    }),
    timelineEvents: nextEvents,
    dialogues: nextDialogues,
  };

  const nextCharacters = project.characters.map(character => {
    if (character.id !== targetChar.id || character.mode !== 'adaptive-parts') return character;
    const mappings = character.structureMappings?.filter(item => item.sourceCharacterId !== sourceChar.id) ?? [];
    return { ...character,
      ...(generatedActions.length ? { actions: [...(character.actions ?? []), ...generatedActions] } : {}),
      ...(generatedMappings.length ? { universalMotionActionSources: [...(character.universalMotionActionSources ?? [])
        .filter(item => character.actions?.some(action => action.id === item.generatedActionId)), ...generatedMappings] } : {}),
      ...(nextPreferredMappings.size ? { universalMotionMappings: [
        ...(character.universalMotionMappings ?? []).filter(item => !nextPreferredMappings.has(item.universalMotionId)),
        ...nextPreferredMappings.values(),
      ] } : {}),
      ...(replacementMapping && (input.targetOverrides?.partMap || input.targetOverrides?.boneMap)
        ? { structureMappings: [...mappings, replacementMapping] } : {}),
    };
  });
  return {
    project: ProjectSchema.parse({
      ...project,
      characters: nextCharacters,
      shots: project.shots.map((s) => (s.id === shot.id ? nextShot : s)),
      updatedAt: now().toISOString(),
    }),
    compatibility,
    migratedTrackCount: migratedTracks.length,
    parkedTrackCount: incompatibleTracks.length,
    migratedDialogueIds,
    mixedAxisSegments,
  };
}

/**
 * R007 (Q74/U17): Restores compatible parked rig performance, controllers, appearance
 * overrides, bone base pose, skins, and timeline events from `parkedRigPerformance`
 * (and `parkedRigBacklog`) back onto the live character layer when compatible again!
 */
export function restoreParkedRigDataOnCharacter(
  rawProject: Project,
  shotId: string,
  layerId: string,
  now: () => Date = () => new Date(),
): {
  readonly project: Project;
  readonly restoredCount: number;
  readonly remainingBacklogCount: number;
} {
  const project = ProjectSchema.parse(rawProject);
  const shot = project.shots.find((s) => s.id === shotId);
  const layer = shot?.layers.find((l) => l.id === layerId);
  if (!shot || !layer || layer.source.kind !== 'character') {
    throw new Error('目标角色图层不存在。');
  }
  const targetChar = project.characters.find((c) => c.id === (layer.source as { characterId: string }).characterId);
  if (!targetChar) throw new Error('角色定义不存在。');

  const allRecords = [
    ...(layer.parkedRigPerformance ? [layer.parkedRigPerformance] : []),
    ...(layer.parkedRigBacklog ?? []),
  ];
  if (allRecords.length === 0) {
    return { project: rawProject, restoredCount: 0, remainingBacklogCount: 0 };
  }

  const validPartIds = new Set(targetChar.mode === 'adaptive-parts' ? targetChar.parts.map((p) => p.partId) : []);
  const validBoneIds = new Set(targetChar.mode === 'adaptive-parts' ? (targetChar.bones ?? []).map((b) => b.id) : []);
  const validCtrlIds = new Set(targetChar.mode === 'adaptive-parts' ? (targetChar.controllers ?? []).map((c) => c.id) : []);
  const validExprIds = new Set((targetChar.expressions ?? []).map((e) => e.id));
  const validActionIds = new Set(targetChar.mode === 'adaptive-parts' ? (targetChar.actions ?? []).map((a) => a.id) : []);
  const validSkinIds = new Set(targetChar.mode !== 'composite' ? (targetChar.skins ?? []).map((s) => s.id) : []);

  let restoredCount = 0;
  const nextLayer: Layer = structuredClone(layer);
  const nextEvents: Shot['timelineEvents'] = [...shot.timelineEvents];
  const existingEventIds = new Set(nextEvents.map((e) => e.id));
  const canRestoreEvent = (event: Shot['timelineEvents'][number]): boolean => {
    if (event.endMs > shot.durationMs || existingEventIds.has(event.id)) return false;
    return !nextEvents.some(current => {
      if (current.layerId !== event.layerId || current.type !== event.type) return false;
      if (current.type === 'character-part-attachment' && event.type === 'character-part-attachment' &&
          current.partId !== event.partId) return false;
      if (current.startMs === current.endMs && event.startMs === event.endMs) return current.startMs === event.startMs;
      const currentEnd = Math.max(current.endMs, current.startMs + 1);
      const eventEnd = Math.max(event.endMs, event.startMs + 1);
      return current.startMs < eventEnd && event.startMs < currentEnd;
    });
  };
  const remainingRecords: NonNullable<Layer['parkedRigPerformance']>[] = [];

  for (const record of allRecords) {
    let recordRestored = false;
    const rem = structuredClone(record);

    // Restore controllerValues
    if (rem.controllerValues) {
      const stillParked: NonNullable<Layer['controllerValues']> = {};
      for (const [ctrlId, val] of Object.entries(rem.controllerValues)) {
        if (validCtrlIds.has(ctrlId) && nextLayer.controllerValues?.[ctrlId] === undefined) {
          nextLayer.controllerValues = { ...(nextLayer.controllerValues ?? {}), [ctrlId]: val };
          restoredCount += 1;
          recordRestored = true;
        } else {
          stillParked[ctrlId] = val;
        }
      }
      if (Object.keys(stillParked).length > 0) rem.controllerValues = stillParked;
      else delete rem.controllerValues;
    }

    // Restore controllerTracks
    if (rem.controllerTracks) {
      const stillParked: NonNullable<Layer['controllerTracks']> = [];
      for (const track of rem.controllerTracks) {
        if (validCtrlIds.has(track.controllerId) && !(nextLayer.controllerTracks ?? []).some(
          existing => existing.controllerId === track.controllerId && existing.axis === track.axis,
        )) {
          nextLayer.controllerTracks = [...(nextLayer.controllerTracks ?? []), track];
          restoredCount += 1;
          recordRestored = true;
        } else {
          stillParked.push(track);
        }
      }
      if (stillParked.length > 0) rem.controllerTracks = stillParked;
      else delete rem.controllerTracks;
    }

    // Restore controllerUnboundRanges
    if (rem.controllerUnboundRanges) {
      const stillParked: NonNullable<Layer['controllerUnboundRanges']> = [];
      for (const range of rem.controllerUnboundRanges) {
        if (validCtrlIds.has(range.controllerId) && !(nextLayer.controllerUnboundRanges ?? []).some(existing =>
          existing.controllerId === range.controllerId && existing.startMs <= range.endMs && existing.endMs >= range.startMs)) {
          nextLayer.controllerUnboundRanges = [...(nextLayer.controllerUnboundRanges ?? []), range];
          restoredCount += 1;
          recordRestored = true;
        } else {
          stillParked.push(range);
        }
      }
      if (stillParked.length > 0) rem.controllerUnboundRanges = stillParked;
      else delete rem.controllerUnboundRanges;
    }

    // Restore partOverrides & bonePose & appearancePartImages
    if (rem.overrides) {
      const stillParked: NonNullable<Layer['characterPartOverrides']> = {};
      for (const [partId, ov] of Object.entries(rem.overrides)) {
        if (validPartIds.has(partId) && nextLayer.characterPartOverrides?.[partId] === undefined) {
          nextLayer.characterPartOverrides = { ...(nextLayer.characterPartOverrides ?? {}), [partId]: ov };
          restoredCount += 1;
          recordRestored = true;
        } else {
          stillParked[partId] = ov;
        }
      }
      if (Object.keys(stillParked).length > 0) rem.overrides = stillParked;
      else delete rem.overrides;
    }

    if (rem.bonePose) {
      const stillParked: NonNullable<Layer['characterBoneBasePose']> = {};
      for (const [boneId, bp] of Object.entries(rem.bonePose)) {
        if (validBoneIds.has(boneId) && nextLayer.characterBoneBasePose?.[boneId] === undefined) {
          nextLayer.characterBoneBasePose = { ...(nextLayer.characterBoneBasePose ?? {}), [boneId]: bp };
          restoredCount += 1;
          recordRestored = true;
        } else {
          stillParked[boneId] = bp;
        }
      }
      if (Object.keys(stillParked).length > 0) rem.bonePose = stillParked;
      else delete rem.bonePose;
    }

    if (rem.appearancePartImages) {
      const stillParked: typeof rem.appearancePartImages = {};
      for (const [partId, image] of Object.entries(rem.appearancePartImages)) {
        if (validPartIds.has(partId) && !nextLayer.characterAppearance?.partImages?.[partId] &&
            project.assets.some(asset => asset.kind === 'image' && asset.id === image.assetId)) {
          nextLayer.characterAppearance = {
            ...nextLayer.characterAppearance,
            partImages: { ...nextLayer.characterAppearance?.partImages, [partId]: image },
          };
          restoredCount += 1;
          recordRestored = true;
        } else stillParked[partId] = image;
      }
      if (Object.keys(stillParked).length) rem.appearancePartImages = stillParked;
      else delete rem.appearancePartImages;
    }

    // Restore compatible motion tracks
    if (rem.motion?.tracks.length) {
      const stillParkedTracks = [];
      const toRestoreTracks = [];
      for (const track of rem.motion.tracks) {
        const compatible =
          track.target.kind === 'layer' ||
          (track.target.kind === 'character-part' && validPartIds.has(track.target.partId)) ||
          (track.target.kind === 'character-bone' && validBoneIds.has(track.target.boneId));
        if (compatible &&
            (!track.localControllerBakeId || validCtrlIds.has(track.localControllerBakeId)) &&
            ![...(nextLayer.shotMotion?.tracks ?? []), ...toRestoreTracks].some(
              active => active.property === track.property && sameAnimationTarget(active.target, track.target),
            )) {
          toRestoreTracks.push(track);
          restoredCount += 1;
          recordRestored = true;
        } else {
          stillParkedTracks.push(track);
        }
      }
      if (toRestoreTracks.length > 0) {
        const merged = [...(nextLayer.shotMotion?.tracks ?? []), ...toRestoreTracks];
        if (targetChar.mode === 'adaptive-parts') {
          const baseClip = createCharacterPartAnimationClip(project, shot.id, layer.id);
          nextLayer.shotMotion = { ...baseClip, tracks: merged };
        } else {
          nextLayer.shotMotion = { tracks: merged };
        }
      }
      if (stillParkedTracks.length > 0) rem.motion = { ...rem.motion, tracks: stillParkedTracks };
      else delete rem.motion;
    }

    // Restore compatible events
    const stillParkedEvents: typeof rem.events = [];
    for (const ev of rem.events) {
      const compatible =
        (ev.type === 'character-action' && validActionIds.has(ev.actionId)) ||
        (ev.type === 'character-part-attachment' && validPartIds.has(ev.partId));
      if (compatible && canRestoreEvent(ev)) {
        nextEvents.push(ev);
        existingEventIds.add(ev.id);
        restoredCount += 1;
        recordRestored = true;
      } else {
        stillParkedEvents.push(ev);
      }
    }
    rem.events = stillParkedEvents;

    if (rem.expressionEvents) {
      const stillExpr = [];
      for (const ev of rem.expressionEvents) {
        if (validExprIds.has(ev.expressionId) && (!ev.localControllerBakeId || validCtrlIds.has(ev.localControllerBakeId)) && canRestoreEvent(ev)) {
          nextEvents.push(ev);
          existingEventIds.add(ev.id);
          restoredCount += 1;
          recordRestored = true;
        } else {
          stillExpr.push(ev);
        }
      }
      if (stillExpr.length > 0) rem.expressionEvents = stillExpr;
      else delete rem.expressionEvents;
    }

    if (rem.skinEvents) {
      const stillSkinEv = [];
      for (const ev of rem.skinEvents) {
        if ((ev.skinId === null || validSkinIds.has(ev.skinId)) && canRestoreEvent(ev)) {
          nextEvents.push(ev);
          existingEventIds.add(ev.id);
          restoredCount += 1;
          recordRestored = true;
        } else {
          stillSkinEv.push(ev);
        }
      }
      if (stillSkinEv.length > 0) rem.skinEvents = stillSkinEv;
      else delete rem.skinEvents;
    }

    if (rem.skinId && validSkinIds.has(rem.skinId) && nextLayer.characterAppearance?.skinId === undefined) {
      nextLayer.characterAppearance = {
        ...(nextLayer.characterAppearance ?? {}),
        skinId: rem.skinId,
      };
      delete rem.skinId;
      restoredCount += 1;
      recordRestored = true;
    }

    const stillHasAnything =
      Boolean(rem.motion?.tracks.length) ||
      Boolean(rem.overrides && Object.keys(rem.overrides).length > 0) ||
      Boolean(rem.appearancePartImages && Object.keys(rem.appearancePartImages).length > 0) ||
      Boolean(rem.bonePose && Object.keys(rem.bonePose).length > 0) ||
      rem.events.length > 0 ||
      Boolean(rem.controllerValues && Object.keys(rem.controllerValues).length > 0) ||
      Boolean(rem.controllerTracks?.length) ||
      Boolean(rem.controllerUnboundRanges?.length) ||
      Boolean(rem.expressionEvents?.length) ||
      Boolean(rem.skinEvents?.length) ||
      Boolean(rem.skinId);

    if (stillHasAnything || !recordRestored) {
      if (stillHasAnything) remainingRecords.push(rem);
    }
  }

  if (restoredCount === 0) {
    return {
      project: rawProject,
      restoredCount: 0,
      remainingBacklogCount: allRecords.length,
    };
  }

  if (remainingRecords.length > 0) {
    nextLayer.parkedRigPerformance = remainingRecords[0];
    if (remainingRecords.length > 1) {
      nextLayer.parkedRigBacklog = remainingRecords.slice(1);
    } else {
      delete nextLayer.parkedRigBacklog;
    }
  } else {
    delete nextLayer.parkedRigPerformance;
    delete nextLayer.parkedRigBacklog;
  }

  const nextShot: Shot = {
    ...shot,
    layers: shot.layers.map((l) => (l.id === layer.id ? nextLayer : l)),
    timelineEvents: nextEvents,
  };

  return {
    project: ProjectSchema.parse({
      ...project,
      shots: project.shots.map((s) => (s.id === shot.id ? nextShot : s)),
      updatedAt: now().toISOString(),
    }),
    restoredCount,
    remainingBacklogCount: remainingRecords.length,
  };
}
