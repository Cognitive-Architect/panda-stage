import { characterBoneProtectedPartIds } from '../character-bone-pose';
import { resolveCharacterPartVisualSource, type AdaptivePartsCharacter, type CharacterSkin } from '../models/character';
import type { ImageAsset } from '../models/asset';
import type { Project } from '../models/project';
import { assertShotEditable } from '../models/shotFinal';
import { activeRiglessAppearance, effectiveRigGeometry, resolveActiveSkinIdAtTime } from '../selectors/layerCharacterAppearance';
import { stableReceiptJson } from '../scene/stable-receipt-json';
import type { GenesisVisualEdit } from '../../shared/genesis-visual-api';
import { assertRecolorSource, inheritRecoloredImageEvidence } from './PartSourceEvidenceService';
import { assignCharacterSkinToTargets, upsertCharacterSkin } from './CharacterSkinAndMigrationService';

export type SkinRecolorEdit = Extract<GenesisVisualEdit, { kind: 'skin-recolor' }>;

// Keep persisted UI choices and Main's exact attempt identity in agreement.
export function canonicalSkinTrialEdit(edit: SkinRecolorEdit) {
  return { ...edit, parts: [...edit.parts].sort((a,b)=>a.partId.localeCompare(b.partId)),
    applyTo: edit.applyTo && [...edit.applyTo].sort((a,b)=>(a.shotId+a.layerId).localeCompare(b.shotId+b.layerId)) };
}

export const skinTrialEditKey = (edit: SkinRecolorEdit) => stableReceiptJson(canonicalSkinTrialEdit(edit));

export function skinRecolorScope(project: Project, shotId: string, layerId: string, sourceSkinId: string | null) {
  const shot = project.shots.find(row => row.id === shotId);
  const layer = shot?.layers.find(row => row.id === layerId);
  const source = layer?.source;
  const character = project.characters.find((row): row is AdaptivePartsCharacter =>
    row.mode === 'adaptive-parts' && source?.kind === 'character' && source.characterId === row.id);
  if (!shot || !layer || !character || activeRiglessAppearance(character, layer) || effectiveRigGeometry(character, layer))
    throw new Error('请选择原生分件角色；借骨或无骨造型请使用原有外观编辑。');
  const skin = character.skins?.find(row => row.id === sourceSkinId);
  if (sourceSkinId && !skin) throw new Error('原造型已不存在。');
  return { shot, layer, character, skin };
}

export function skinRecolorParts(project: Project, shotId: string, layerId: string, sourceSkinId: string | null) {
  const { character, skin } = skinRecolorScope(project, shotId, layerId, sourceSkinId);
  const protectedIds = characterBoneProtectedPartIds(character);
  return character.parts.flatMap(part => {
    if (protectedIds.has(part.partId)) return [];
    const visual = skin?.partImages?.[part.partId] ?? resolveCharacterPartVisualSource(part);
    if (visual.kind !== 'image') return [];
    const asset = project.assets.find((row): row is ImageAsset => row.kind === 'image' && row.id === visual.assetId);
    return asset?.sha256 && asset.mimeType === 'image/png' ? [{ part, visual, asset }] : [];
  });
}

/** This is an explicit whole-occurrence adoption. Existing timed skin cues
 * and different source skins are separate authored choices, not overwritten. */
export function canApplyRecoloredSkin(project: Project, shotId: string, layerId: string, characterId: string, sourceSkinId: string | null) {
  try {
    assertShotEditable(project, shotId);
    const scope = skinRecolorScope(project, shotId, layerId, sourceSkinId);
    // Retained Takes are stored as differences from the current Shot. Even a
    // camera-only alternative inherits unoverridden layer art from this base.
    const retained = project.shotTakes?.some(set => set.shotId === shotId && set.takes.some(take => take.id !== set.activeId));
    return scope.character.id === characterId && !scope.layer.locked && !retained &&
      !scope.shot.timelineEvents.some(event => event.type === 'character-skin' && event.layerId === layerId) &&
      resolveActiveSkinIdAtTime(scope.character, scope.layer, scope.shot.timelineEvents, 0) === sourceSkinId;
  } catch { return false; }
}

export function resolveSkinColorReference(project: Project, reference: NonNullable<Extract<SkinRecolorEdit['parts'][number]['operation'], { kind: 'recolor' }>['reference']>) {
  const asset = project.assets.find((row): row is ImageAsset => row.kind === 'image' && row.id === reference.assetId);
  if (!asset || asset.mimeType !== 'image/png' || asset.sha256 !== reference.sha256 || reference.x >= asset.width || reference.y >= asset.height)
    throw new Error('配色参考图或取色位置已变化，请重新选择有效 PNG。');
  return asset;
}

export function resolveSkinRecolorSources(project: Project, edit: SkinRecolorEdit) {
  const scope = skinRecolorScope(project, edit.shotId, edit.layerId, edit.sourceSkinId);
  if (scope.layer.locked) throw new Error('请先解锁角色。');
  if (edit.applyTo && (new Set(edit.applyTo.map(row => `${row.shotId}:${row.layerId}`)).size !== edit.applyTo.length ||
      edit.applyTo.some(row => !canApplyRecoloredSkin(project, row.shotId, row.layerId, scope.character.id, edit.sourceSkinId))))
    throw new Error('所选镜头已定稿、含留存方案，或实例已锁定、换肤或不再使用同一演员与原造型；请改选或仅保存造型。');
  const options = skinRecolorParts(project, edit.shotId, edit.layerId, edit.sourceSkinId);
  if (new Set(edit.parts.map(row => row.partId)).size !== edit.parts.length) throw new Error('每个部件只能选择一次。');
  const rows = edit.parts.map(row => {
    const source = options.find(item => item.part.partId === row.partId);
    if (!source || source.asset.id !== row.sourceAssetId || source.asset.sha256 !== row.sourceSha256)
      throw new Error('部件原图已变化，或不是可改色的 PNG 服饰部件。');
    if (row.operation.kind === 'recolor') {
      assertRecolorSource(project, source.asset);
      if (row.operation.reference) resolveSkinColorReference(project, row.operation.reference);
    }
    return { ...source, operation: row.operation };
  });
  if (rows.reduce((sum, row) => sum+row.asset.width*row.asset.height,0)>16_777_216) throw new Error('选定部件总像素超出本次改色范围。');
  return { ...scope, rows };
}

export function saveRecoloredSkin(project: Project, edit: SkinRecolorEdit, id: string, images: readonly ImageAsset[]) {
  const { character, skin, rows, layer } = resolveSkinRecolorSources(project, edit);
  if (character.skins?.some(existing => existing.id === id) || images.length !== rows.length) throw new Error('造型候选不完整。');
  const partImages = { ...skin?.partImages };
  rows.forEach(({part, visual, asset}, index) => {
    const image = images[index];
    if (!image || image.width !== asset.width || image.height !== asset.height || image.id === asset.id)
      throw new Error('补件须使用不同的同像素尺寸 PNG，避免改变绑定与坐标。');
    partImages[part.partId] = { ...visual, assetId: image.id };
  });
  // Derivation never frees an explicitly restricted source from its own
  // conditions. Unknown legacy rights remain unknown; do not grant new rights.
  let withEvidence = project;
  rows.forEach(({asset, operation}, index) => {
    const image = images[index]!;
    if (operation.kind !== 'recolor' || !image.sha256) return;
    withEvidence = inheritRecoloredImageEvidence(withEvidence, asset, image);
  });
  const next: CharacterSkin = { ...skin, id, name: edit.skinName, partImages };
  const saved = upsertCharacterSkin(withEvidence, character.id, next);
  const applied = edit.applyTo ? assignCharacterSkinToTargets(saved, edit.applyTo, next.id) : undefined;
  if (applied?.skipped.length) throw new Error('所选实例不再支持本次换色，请重新选择。');
  return { layer, project: applied?.project ?? saved, skin: next, characterId: character.id };
}

/** Temporary audition only, never used by commit. Local overrides and authored
 * pose keys stay exactly as they were; a different baseline isn't silently replaced. */
export function previewRecoloredSkin(project: Project, shotId: string, layerId: string, timeMs: number,
  sourceSkinId: string | null, candidateSkinId: string) {
  const { shot, layer, character } = skinRecolorScope(project, shotId, layerId, sourceSkinId);
  const active = resolveActiveSkinIdAtTime(character, layer, shot.timelineEvents, timeMs);
  if (timeMs<0 || timeMs>=shot.durationMs || (active !== sourceSkinId && active !== candidateSkinId))
    throw new Error('此时点未使用同一原造型，请另选时点。');
  if (!character.skins?.some(row => row.id===candidateSkinId)) throw new Error('造型候选不存在。');
  if (layer.locked) throw new Error('请选未锁定的试装角色。');
  if (active === candidateSkinId) return project;
  const assigned = assignCharacterSkinToTargets(project,[{shotId,layerId}],candidateSkinId);
  // Preview only: timeline skin cues otherwise override the instance selection.
  return { ...assigned.project, shots: assigned.project.shots.map(row => row.id===shotId
    ? { ...row, timelineEvents: row.timelineEvents.map(event => event.type==='character-skin' && event.layerId===layerId && event.startMs<=timeMs
      ? { ...event, skinId: candidateSkinId } : event) } : row) };
}
