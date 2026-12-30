import { resolveCharacterPartVisualSource, type Character, type CharacterPart, type CharacterPartVisualSource } from '../models/character';
import { ResourceLibraryModeSchema, type ResourceLibraryMode } from '../models/importProvenance';
import { ProjectSchema, type Project } from '../models/project';
import { isFlaGraphicDefinition } from '../models/animation';
import { stableReceiptJson } from '../scene/stable-receipt-json';
import { collectProjectResourceClosure } from './ProjectResourceImportPlanner';

export function setResourceLibraryCharacterMode(project: Project, characterId: string, entryId: string,
  expectedVersionId: string, mode: ResourceLibraryMode): Project {
  const character = project.characters.find(item => item.id === characterId);
  const provenance = character?.importProvenance;
  const binding = provenance?.library;
  if (!character || !provenance || binding?.entryId !== entryId || binding.versionId !== expectedVersionId)
    throw new Error('角色的资源库关联已变化，请重新查看。');
  const state = ResourceLibraryModeSchema.parse(mode);
  if (binding.mode === state) return project;
  if (binding.mode === 'independent') throw new Error('独立角色不会再自动关联旧资源；请重新从资源库导入。');
  return ProjectSchema.parse({ ...project, characters: project.characters.map(item =>
    item.id === character.id ? { ...character, importProvenance: { ...provenance, library: { ...binding, mode: state } } } : item),
  });
}

export interface LibraryPartChange {
  sourcePartId: string;
  localPartId: string | null;
  skinId?: string;
  name: string;
  status: 'unchanged' | 'update' | 'local-override' | 'conflict';
  reason?: string;
  baselineVersionId: string;
}

type Bitmap = Extract<CharacterPartVisualSource, { kind: 'image' }>;

function bitmap(part: CharacterPart | undefined): Bitmap | undefined {
  const source = part && resolveCharacterPartVisualSource(part);
  return source?.kind === 'image' ? source : undefined;
}

function bitmapKey(project: Project, source: Bitmap) {
  const asset = project.assets.find(item => item.id === source.assetId);
  return asset?.kind === 'image' && asset.sha256 ? JSON.stringify([asset.sha256, source.imageMapping]) : null;
}

// A stable part reference does not prove that the approved Graphic content
// (including nested raster assets) is unchanged. Use the same dependency
// traversal as native resource import; metadata-only library edits need not
// invalidate the visual source.
function graphicContentKey(project: Project, animationId: string): string | null {
  const closure = collectProjectResourceClosure(project, [{ kind: 'animation', id: animationId }]);
  const definition = closure.animations.find(item => item.id === animationId);
  if (!definition || !isFlaGraphicDefinition(definition) || closure.issues.length ||
      closure.assets.some(asset => !asset.sha256)) return null;
  return stableReceiptJson({
    source: definition.source, durationMs: definition.durationMs, frames: definition.frames,
    structure: definition.structure, overrides: definition.flaGraphicSharedShapeOverrides,
    assets: closure.assets.map(asset => ({ id: asset.id, kind: asset.kind, sha256: asset.sha256,
      ...(asset.kind === 'image' ? { width: asset.width, height: asset.height, mimeType: asset.mimeType } : {}) }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  });
}

function inferThreeWayStatus(current: string | null, baseline: string | null, next: string | null,
  reset: boolean, keptOverride: boolean): LibraryPartChange['status'] {
  if (current === null || baseline === null || next === null) return 'conflict';
  const overridden = keptOverride || current !== baseline;
  if (overridden) return reset ? 'update' : 'local-override';
  return current === next ? 'unchanged' : 'update';
}

export interface ResourceLibrarySyncContext {
  earlierVersions?: ReadonlyMap<string, Project>;
  partMap?: Readonly<Record<string, string>>;
  resetSlots?: ReadonlySet<string>;
}

export const librarySlotKey = (sourcePartId: string, skinId?: string) => skinId ? `skin:${skinId}:${sourcePartId}` : sourcePartId;

function sourceBaseline(local: Character, previous: Project, context: ResourceLibrarySyncContext, slot: string) {
  const versionId = local.importProvenance?.library?.pendingSlots?.[slot] ?? previous.id;
  const project = versionId === previous.id ? previous : context.earlierVersions?.get(versionId);
  const actor = project?.characters.find(item => item.id === local.importProvenance?.sourceDefinitionId);
  return { versionId, project, actor: actor?.mode === 'adaptive-parts' ? actor : undefined };
}

function resolvePartCorrespondence(local: Extract<Character, { mode: 'adaptive-parts' }>,
  after: Extract<Character, { mode: 'adaptive-parts' }>, previousProject: Project, context: ResourceLibrarySyncContext) {
  const previous = local.importProvenance?.partIdMap ?? {};
  const mapping = { ...previous };
  const aliases = new Map<string, string>();
  for (const [sourceId, localId] of Object.entries(context.partMap ?? {})) {
    const incoming = after.parts.find(part => part.partId === sourceId);
    const existing = local.parts.find(part => part.partId === localId);
    if (!incoming || !existing) throw new Error('手工对应必须选用此版本和当前角色中的部件。');
    const displaced = Object.entries(previous).find(([id, target]) => id !== sourceId && target === localId);
    if (displaced && !after.parts.some(part => part.partId === displaced[0])) {
      const old = sourceBaseline(local, previousProject, context, displaced[0]).actor?.parts.find(part => part.partId === displaced[0]);
      if (!old || JSON.stringify(old.restTransform) !== JSON.stringify(incoming.restTransform)) {
        throw new Error('新部件和原部件的绑定位置不兼容；保持当前对应关系。');
      }
      aliases.set(sourceId, displaced[0]);
      delete mapping[displaced[0]];
    }
    mapping[sourceId] = localId;
  }
  if (new Set(Object.values(mapping)).size !== Object.keys(mapping).length) {
    throw new Error('一个本地部件不能对应多个来源。');
  }
  return { mapping, aliases };
}

export function previewResourceLibraryCharacterSync(target: Project, characterId: string, previous: Project, next: Project,
  context: ResourceLibrarySyncContext = {}) {
  const local = target.characters.find(item => item.id === characterId);
  const tracked = local?.importProvenance?.library;
  if (!local || !tracked || tracked.versionId !== previous.id) throw new Error('角色的来源版本已改变，请重新检查。');
  const sourceId = local.importProvenance?.sourceDefinitionId;
  const before = previous.characters.find(item => item.id === sourceId);
  const after = next.characters.find(item => item.id === sourceId);
  if (!before || !after) throw new Error('资源库中找不到该角色的版本。');
  const base = { characterId, entryId: tracked.entryId, installedVersionId: tracked.versionId, availableVersionId: next.id, mode: tracked.mode };
  if (local.mode !== 'adaptive-parts' || before.mode !== 'adaptive-parts' || after.mode !== 'adaptive-parts') {
    return { ...base, changes: [] as LibraryPartChange[], structuralChange: true, bonesBaselineId: previous.id };
  }
  const { mapping: sourceToLocal, aliases } = resolvePartCorrespondence(local, after, previous, context);
  const displaced = new Set(aliases.values());
  const localOverrides = new Set(tracked.localOverrideSlots);
  const oldSource = (slot: string) => sourceBaseline(local, previous, context, slot);
  const sourcePartIds = new Set([...before.parts, ...after.parts].map(part => part.partId));
  for (const key of Object.keys(tracked.pendingSlots ?? {})) if (!key.includes(':') && key !== 'rig') sourcePartIds.add(key);
  const localParts = new Map(local.parts.map(part => [part.partId, part]));
  const graphicKeys = new Map<Project, Map<string, string | null>>();
  const graphicKey = (project: Project | undefined, animationId: string) => {
    if (!project) return null;
    const cache = graphicKeys.get(project) ?? new Map<string, string | null>();
    graphicKeys.set(project, cache);
    if (!cache.has(animationId)) cache.set(animationId, graphicContentKey(project, animationId));
    return cache.get(animationId)!;
  };
  let structuralChange = false;
  const changes: LibraryPartChange[] = [];
  for (const sourcePartId of sourcePartIds) {
    if (displaced.has(sourcePartId)) continue;
    const previousPartId = aliases.get(sourcePartId) ?? sourcePartId;
    const origin = oldSource(previousPartId);
    const oldPart = origin.actor?.parts.find(part => part.partId === previousPartId);
    const newPart = after.parts.find(part => part.partId === sourcePartId);
    const localPartId = sourceToLocal[sourcePartId] ?? null;
    const localPart = localPartId ? localParts.get(localPartId) : undefined;
    const name = localPart?.displayName ?? newPart?.displayName ?? oldPart?.displayName ?? '未命名部件';
    const oldVisual = bitmap(oldPart), newVisual = bitmap(newPart), localVisual = bitmap(localPart);
    const beforeVisual = oldPart && resolveCharacterPartVisualSource(oldPart);
    const afterVisual = newPart && resolveCharacterPartVisualSource(newPart);
    if (!oldPart || !newPart || !localPart || JSON.stringify(oldPart.restTransform) !== JSON.stringify(newPart.restTransform)) {
      structuralChange = true;
      changes.push({ sourcePartId, localPartId, name, baselineVersionId: origin.versionId,
        status: 'conflict', reason: '部件结构或对应关系已变化；保留本地内容。' });
    } else if (oldVisual && newVisual && localVisual) {
      const status = inferThreeWayStatus(bitmapKey(target, localVisual), origin.project ? bitmapKey(origin.project, oldVisual) : null, bitmapKey(next, newVisual), context.resetSlots?.has(sourcePartId) ?? false,
        localOverrides.has(previousPartId));
      changes.push({ sourcePartId, localPartId, name, status, baselineVersionId: origin.versionId,
        ...(status === 'conflict' ? { reason: '贴图缺少可验证的版本；保留本地内容。' } : {}) });
    } else if (beforeVisual?.kind === 'fla-graphic' && afterVisual?.kind === 'fla-graphic') {
      const baseline = graphicKey(origin.project, beforeVisual.animationId);
      const available = graphicKey(next, afterVisual.animationId);
      if (baseline === null || available === null || baseline !== available ||
          stableReceiptJson(beforeVisual) !== stableReceiptJson(afterVisual)) {
        structuralChange = true;
        changes.push({ sourcePartId, localPartId, name, baselineVersionId: origin.versionId, status: 'conflict',
          reason: baseline === null || available === null
            ? 'Graphic 内容或依赖版本无法核实；保留本地矢量精修，需单独核对。'
            : 'Graphic 内容或依赖版本已变化；保留本地矢量精修，需单独核对。' });
      }
    } else if (JSON.stringify(beforeVisual) !== JSON.stringify(afterVisual)) {
      structuralChange = true;
      changes.push({ sourcePartId, localPartId, name, baselineVersionId: origin.versionId, status: 'conflict', reason: '非位图来源不同；保留本地内容。' });
    }
  }
  const pendingSkinKeys = Object.keys(tracked.pendingSlots ?? {}).filter(key => key.startsWith('skin:')).map(key => key.split(':'));
  const skinIds = new Set([...(before.skins ?? []).map(skin => skin.id), ...(after.skins ?? []).map(skin => skin.id),
    ...pendingSkinKeys.map(([, id]) => id!)]);
  for (const skinId of skinIds) {
    const priorSkin = before.skins?.find(skin => skin.id === skinId);
    const nextSkin = after.skins?.find(skin => skin.id === skinId);
    const localSkin = local.skins?.find(skin => skin.id === skinId);
    for (const sourcePartId of new Set([...Object.keys(priorSkin?.partImages ?? {}), ...Object.keys(nextSkin?.partImages ?? {}),
      ...pendingSkinKeys.filter(([, id]) => id === skinId).map(([, , partId]) => partId!)])) {
      if (displaced.has(sourcePartId)) continue;
      const previousPartId = aliases.get(sourcePartId) ?? sourcePartId;
      const origin = oldSource(librarySlotKey(previousPartId, skinId));
      const oldImage = origin.actor?.skins?.find(skin => skin.id === skinId)?.partImages?.[previousPartId];
      const newImage = nextSkin?.partImages?.[sourcePartId];
      const localPartId = sourceToLocal[sourcePartId] ?? null;
      const localImage = localPartId ? localSkin?.partImages?.[localPartId] : undefined;
      const name = `${nextSkin?.name ?? priorSkin?.name ?? '皮肤'} · ${(localPartId && localParts.get(localPartId)?.displayName) || '部件'}`;
      if (oldImage && newImage && localImage) {
        const status = inferThreeWayStatus(bitmapKey(target, localImage), origin.project ? bitmapKey(origin.project, oldImage) : null, bitmapKey(next, newImage), context.resetSlots?.has(librarySlotKey(sourcePartId, skinId)) ?? false,
          localOverrides.has(librarySlotKey(previousPartId, skinId)));
        changes.push({ sourcePartId, localPartId, skinId, name, status, baselineVersionId: origin.versionId,
          ...(status === 'conflict' ? { reason: '皮肤贴图缺少可验证版本，保留本地。' } : {}) });
      } else if (!origin.project || JSON.stringify(oldImage) !== JSON.stringify(newImage)) {
        changes.push({ sourcePartId, localPartId, skinId, name, baselineVersionId: origin.versionId, status: 'conflict', reason: '未找到兼容的本地皮肤覆盖。' });
      }
    }
  }
  // Native rig changes are not overwritten by a wardrobe synchronization.
  const bonesOrigin = oldSource('rig');
  const changedBones = !bonesOrigin.actor || JSON.stringify(bonesOrigin.actor.bones) !== JSON.stringify(after.bones);
  return { ...base, changes, structuralChange: structuralChange || changedBones,
    ...(changedBones ? { bonesBaselineId: bonesOrigin.versionId } : {}) };
}

/** Preserve stable Character/Part/Bone/event identities and every local Layer override. */
export function applyResourceLibraryCharacterSync(target: Project, previous: Project, next: Project, staged: Project,
  characterId: string, stagedCharacter: Character, context: ResourceLibrarySyncContext = {}) {
  const preview = previewResourceLibraryCharacterSync(target, characterId, previous, next, context);
  if (preview.mode !== 'follow') throw new Error('只有跟随来源的角色可以同步。');
  const existing = target.characters.find(item => item.id === characterId);
  const imported = stagedCharacter.importProvenance;
  const binding = existing?.importProvenance?.library;
  if (!binding || !existing?.importProvenance || existing.mode !== 'adaptive-parts' || !imported || stagedCharacter.mode !== 'adaptive-parts')
    throw new Error('只有兼容的分件角色可同步贴图。');
  const incoming = new Map(stagedCharacter.parts.map(part => [part.partId, part]));
  const changedParts = new Map<string, Bitmap>();
  const changedSkinParts = new Map<string, Map<string, Bitmap>>();
  for (const item of preview.changes) {
    if (item.status !== 'update' || !item.localPartId) continue;
    const stagedPartId = imported.partIdMap?.[item.sourcePartId];
    const asset = !stagedPartId ? undefined : item.skinId
      ? stagedCharacter.skins?.find(skin => skin.id === item.skinId)?.partImages?.[stagedPartId]
      : bitmap(incoming.get(stagedPartId));
    if (!asset) continue;
    if (!item.skinId) changedParts.set(item.localPartId, asset);
    else {
      const parts = changedSkinParts.get(item.skinId) ?? new Map<string, Bitmap>();
      parts.set(item.localPartId, asset);
      changedSkinParts.set(item.skinId, parts);
    }
  }
  const changed = changedParts.size > 0 || changedSkinParts.size > 0;
  const pendingSlots = Object.fromEntries(preview.changes.filter(item => item.status === 'conflict')
    .map(item => [librarySlotKey(item.sourcePartId, item.skinId), item.baselineVersionId]));
  if (preview.bonesBaselineId) pendingSlots.rig = preview.bonesBaselineId;
  const versionId = next.id;
  const newActor = next.characters.find(item => item.id === existing.importProvenance?.sourceDefinitionId);
  const correspondence = newActor?.mode === 'adaptive-parts' ? resolvePartCorrespondence(existing, newActor, previous, context) : undefined;
  const partIdMap = correspondence?.mapping ?? existing.importProvenance.partIdMap;
  const localOverrides = new Set(binding.localOverrideSlots);
  for (const [sourceId, previousId] of correspondence?.aliases ?? []) {
    for (const slot of localOverrides) {
      const [, skinId, partId] = slot.startsWith('skin:') ? slot.split(':') : [undefined, undefined, slot];
      if (partId === previousId) {
        localOverrides.delete(slot);
        localOverrides.add(librarySlotKey(sourceId, skinId));
      }
    }
  }
  for (const item of preview.changes) {
    const slot = librarySlotKey(item.sourcePartId, item.skinId);
    if (item.status === 'local-override') localOverrides.add(slot);
    else if (context.resetSlots?.has(slot) && item.localPartId && (item.skinId
      ? changedSkinParts.get(item.skinId)?.has(item.localPartId) : changedParts.has(item.localPartId))) localOverrides.delete(slot);
  }
  const nextBinding = { ...binding, versionId, localOverrideSlots: localOverrides.size ? [...localOverrides].sort() : undefined,
    pendingSlots: Object.keys(pendingSlots).length ? pendingSlots : undefined };
  const actor = { ...existing, parts: existing.parts.map(part => {
    const image = changedParts.get(part.partId);
    return image ? { ...part, assetId: image.assetId, imageMapping: image.imageMapping, visualSource: image } : part;
  }), ...(changedSkinParts.size ? { skins: existing.skins?.map(skin => {
    const parts = changedSkinParts.get(skin.id);
    return parts ? { ...skin, partImages: { ...skin.partImages, ...Object.fromEntries(parts) } } : skin;
  }) } : {}), importProvenance: { ...existing.importProvenance, partIdMap, library: nextBinding } };
  const added = new Set([...changedParts.values(), ...[...changedSkinParts.values()].flatMap(parts => [...parts.values()])].map(item => item.assetId));
  const assetIds = new Set(target.assets.map(asset => asset.id));
  const project = changed || JSON.stringify(actor.importProvenance) !== JSON.stringify(existing.importProvenance) ? ProjectSchema.parse({ ...target,
    assets: [...target.assets, ...staged.assets.filter(asset => added.has(asset.id) && !assetIds.has(asset.id))],
    characters: target.characters.map(item => item.id === characterId ? actor : item),
    updatedAt: staged.updatedAt,
  }) : target;
  return { project, actor, preview, changedPartIds: [...new Set([...changedParts.keys(), ...[...changedSkinParts.values()].flatMap(parts => [...parts.keys()])])] };
}
