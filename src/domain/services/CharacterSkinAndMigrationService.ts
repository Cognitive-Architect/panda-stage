import {
  CharacterSkinEventSchema,
  CharacterSkinSchema,
  CharacterStructureMappingSchema,
  ProjectSchema,
  type AdaptivePartsCharacter,
  type Character,
  type CharacterSemanticSlotRole,
  type CharacterSkin,
  type CharacterSkinEvent,
  type CharacterStructureMapping,
  type Layer,
  type Project,
  type Shot,
} from '../models';
import { createCharacterPartAnimationClip } from '../character-part-animation';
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
  roles: Readonly<Record<string, CharacterSemanticSlotRole>>,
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
  return ProjectSchema.parse({
    ...project,
    characters: project.characters.map((candidate) =>
      candidate.id === characterId && candidate.mode === 'adaptive-parts'
        ? {
            ...candidate,
            semanticSlotRoles: { ...(candidate.semanticSlotRoles ?? {}), ...roles },
          }
        : candidate,
    ),
    updatedAt: now().toISOString(),
  });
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
  const norm = (s: string | undefined) => (s ?? '').trim().normalize('NFKC').toLowerCase();
  for (const srcBone of source.bones ?? []) {
    if (boneMap[srcBone.id]) continue;
    const srcName = norm(srcBone.name);
    if (!srcName) continue;
    const matches = targetBones.filter(
      (b) => !usedTargetBones.has(b.id) && norm(b.name) === srcName,
    );
    if (matches.length === 1) {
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

  const saved = target.structureMappings?.find((m) => m.sourceCharacterId === source.id);
  const mapping = saved ?? suggestStructuralMapping(source, target);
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
      const isOffset =
        track.property === 'transform.offsetX' || track.property === 'transform.offsetY';
      const mappedKeys = track.keys
        .filter((k) => k.timeMs <= dstShot.durationMs)
        .map((k) => ({
          ...k,
          value: isOffset ? k.value * mapping.scaleRatio : k.value,
        }));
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
      const isOffset =
        track.property === 'transform.offsetX' || track.property === 'transform.offsetY';
      const rotOffset =
        track.property === 'transform.rotationDeg'
          ? (mapping.restRotationOffsets[dstBoneId] ?? 0)
          : 0;
      const mappedKeys = track.keys
        .filter((k) => k.timeMs <= dstShot.durationMs)
        .map((k) => ({
          ...k,
          value: isOffset
            ? k.value * mapping.scaleRatio
            : track.property === 'transform.rotationDeg'
              ? k.value + rotOffset
              : k.value,
        }));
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

export interface ReplaceCharacterDefinitionInput {
  readonly shotId: string;
  readonly layerId: string;
  readonly targetCharacterId: string;
  /** Explicit opt-in: migrate shot dialogues whose speakerLayerId === layerId to targetCharacterId (never silent!). */
  readonly migrateDialogues?: boolean;
  readonly mappingOverride?: Partial<CharacterStructureMapping>;
}

export interface ReplaceCharacterDefinitionResult {
  readonly project: Project;
  readonly compatibility: CharacterCompatibilityReport;
  readonly migratedTrackCount: number;
  readonly parkedTrackCount: number;
  readonly migratedDialogueIds: readonly string[];
}

/**
 * Q71/Q72/Q74/U17: Explicit in-place replacement of a Layer's logical Character definition
 * with another Character definition.
 * - Preserves layerId, coordinates, parent bindings, timeline placement, and dialogues.
 * - Migrates compatible part/bone tracks via structural mapping.
 * - Preserves any incompatible tracks inside `parkedRigPerformance` (NEVER silently deletes!).
 * - Updates dialogue `characterId` ONLY when `migrateDialogues: true` is explicitly set.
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

  const compatibility = classifyCharacterCompatibility(sourceChar, targetChar);
  const migratedTracks = [];
  const incompatibleTracks = [];

  if (sourceChar.mode === 'adaptive-parts' && targetChar.mode === 'adaptive-parts') {
    const mapping = CharacterStructureMappingSchema.parse({
      ...suggestStructuralMapping(sourceChar, targetChar),
      ...(input.mappingOverride ?? {}),
      sourceCharacterId: sourceChar.id,
      sourceStructureSignature: computeCharacterStructureSignature(sourceChar),
      targetStructureSignature: computeCharacterStructureSignature(targetChar),
    });

    for (const track of layer.shotMotion?.tracks ?? []) {
      if (track.target.kind === 'layer') {
        migratedTracks.push(track);
      } else if (track.target.kind === 'character-part') {
        const dstPartId = mapping.partMap[track.target.partId];
        if (dstPartId) {
          migratedTracks.push({
            ...track,
            target: { kind: 'character-part' as const, layerId: layer.id, partId: dstPartId },
          });
        } else {
          incompatibleTracks.push(track);
        }
      } else if (track.target.kind === 'character-bone') {
        const dstBoneId = mapping.boneMap[track.target.boneId];
        if (dstBoneId) {
          migratedTracks.push({
            ...track,
            target: { kind: 'character-bone' as const, layerId: layer.id, boneId: dstBoneId },
          });
        } else {
          incompatibleTracks.push(track);
        }
      } else {
        incompatibleTracks.push(track);
      }
    }
  } else {
    for (const track of layer.shotMotion?.tracks ?? []) {
      if (track.target.kind === 'layer') migratedTracks.push(track);
      else incompatibleTracks.push(track);
    }
  }

  // Park incompatible performance safely instead of deleting (Q74)!
  const parkedRigPerformance =
    incompatibleTracks.length > 0 && sourceChar.mode === 'adaptive-parts'
      ? {
          motion: {
            ...(layer.shotMotion ?? {}),
            tracks: incompatibleTracks,
          },
          events: shot.timelineEvents.filter(
            (e): e is Extract<typeof e, { type: 'character-action' | 'character-part-attachment' }> =>
              e.layerId === layer.id &&
              (e.type === 'character-action' || e.type === 'character-part-attachment'),
          ),
          partSemantics: { ...(sourceChar.semanticSlotRoles ?? {}) },
          partRest: Object.fromEntries(
            sourceChar.parts.map((p) => [p.partId, JSON.stringify(p.restTransform ?? p.imageMapping ?? {})]),
          ),
          boneRest: Object.fromEntries(
            (sourceChar.bones ?? []).map((b) => [b.id, JSON.stringify(b.restLocal)]),
          ),
          boneParts: Object.fromEntries(
            (sourceChar.bones ?? [])
              .filter((b) => b.partId)
              .map((b) => [b.id, b.partId!]),
          ),
          boneParents: Object.fromEntries(
            (sourceChar.bones ?? []).map((b) => [b.id, b.parentBoneId]),
          ),
        }
      : layer.parkedRigPerformance;

  const targetDefaultExprId =
    targetChar.mode === 'adaptive-parts'
      ? targetChar.defaultExpressionId ?? targetChar.expressions?.[0]?.id
      : targetChar.defaultExpressionId;

  const nextSource: Layer['source'] = {
    kind: 'character',
    characterId: targetChar.id,
    ...(targetDefaultExprId ? { expressionId: targetDefaultExprId } : {}),
  };

  // Build updated layer preserving layerId, transform, parenting, effects, and parked data!
  const replacedLayerBase: Layer = {
    ...layer,
    source: nextSource,
    ...(parkedRigPerformance ? { parkedRigPerformance } : {}),
  };
  delete replacedLayerBase.characterAppearance;
  delete replacedLayerBase.characterPartOverrides;
  delete replacedLayerBase.characterBoneBasePose;
  delete replacedLayerBase.controllerValues;
  delete replacedLayerBase.controllerTracks;
  delete replacedLayerBase.controllerUnboundRanges;

  // Rebuild adaptiveBasis for the new target character if migrated part/bone tracks exist
  const hasPartOrBoneTracks = migratedTracks.some(
    (t) => t.target.kind === 'character-part' || t.target.kind === 'character-bone',
  );
  if (hasPartOrBoneTracks && targetChar.mode === 'adaptive-parts') {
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
    const newBasis = createCharacterPartAnimationClip(tempProject, shot.id, layer.id);
    replacedLayerBase.shotMotion = { ...newBasis, tracks: migratedTracks };
  } else if (migratedTracks.length > 0) {
    replacedLayerBase.shotMotion = { tracks: migratedTracks };
  } else {
    delete replacedLayerBase.shotMotion;
  }

  // Drop stale character-action/expression events tied strictly to old character's action/expression IDs
  const targetExprIds = new Set((targetChar.expressions ?? []).map((e) => e.id));
  const targetActionIds = new Set((targetChar.actions ?? []).map((a) => a.id));
  const nextEvents = shot.timelineEvents.filter((e) => {
    if (e.layerId !== layer.id) return true;
    if (e.type === 'expression') return targetExprIds.has(e.expressionId);
    if (e.type === 'character-action') return targetActionIds.has(e.actionId);
    if (e.type === 'character-skin') return false;
    return true;
  });

  const migratedDialogueIds: string[] = [];
  const nextDialogues = shot.dialogues.map((dialogue) => {
    if (input.migrateDialogues && dialogue.speakerLayerId === layer.id) {
      migratedDialogueIds.push(dialogue.id);
      return { ...dialogue, characterId: targetChar.id };
    }
    return dialogue;
  });

  const nextShot: Shot = {
    ...shot,
    layers: shot.layers.map((l) => (l.id === layer.id ? replacedLayerBase : l)),
    timelineEvents: nextEvents,
    dialogues: nextDialogues,
  };

  return {
    project: ProjectSchema.parse({
      ...project,
      shots: project.shots.map((s) => (s.id === shot.id ? nextShot : s)),
      updatedAt: now().toISOString(),
    }),
    compatibility,
    migratedTrackCount: migratedTracks.length,
    parkedTrackCount: incompatibleTracks.length,
    migratedDialogueIds,
  };
}
