import { DEFAULT_CHARACTER_PART_STATIC_ADJUSTMENT, resolveCharacterPartVisualSource, type AdaptivePartsCharacter, type Character } from '../models/character';
import type { Project } from '../models/project';
import { resolveLayerCharacter } from '../selectors/layerCharacterAppearance';
import { stableReceiptJson } from '../scene/stable-receipt-json';
import type { LibraryPartChange } from './ResourceLibraryCharacterSync';
import { readImageSourceEvidence } from './PartSourceEvidenceService';
import { scanAssetReferences } from '../validators/referenceScanner';
import { artworkReturnShotBlock, inspectShotCharacterArtworkSlot, shotArtworkComparisonProblem } from './ShotArtworkReturnService';

export type LibraryCharacterShotScope = { kind: 'episode' } | { kind: 'shot'; shotId: string }
  | { kind: 'instance'; shotId: string; layerId: string }
  | { kind: 'selected-shots'; shotIds: readonly string[] };

type ArtworkPair = { originalAssetId: string; replacementAssetId: string };
type ImpactPart = {
  sourcePartId: string; localPartId: string | null; name: string; skinId?: string;
  status: 'available' | 'missing-local-image' | 'blocked'; reason?: string;
  artwork?: ArtworkPair;
  sharedOriginalReferences?: number;
};
export const OLD_SHOT_IMPACT_SCOPE_LIMIT = '旧镜影响范围过大；请选择一个镜头或单个实例，复杂部件可在「新画稿回旧镜」中单独检查。';
const MAX_OCCURRENCES = 32;
const MAX_SLOT_CHECKS = 64;
const MAX_ARTWORK_PAIRS = 8;

const equal = (a: unknown, b: unknown) => stableReceiptJson(a ?? null) === stableReceiptJson(b ?? null);
const bitmap = (project: Project, part: Extract<Character, { mode: 'adaptive-parts' }>['parts'][number]) => {
  const source = resolveCharacterPartVisualSource(part);
  const image = source.kind === 'image' ? project.assets.find(asset => asset.id === source.assetId && asset.kind === 'image') : undefined;
  return source.kind === 'image' && image?.kind === 'image' && image.sha256 ? { source, image, sha: image.sha256 } : undefined;
};

/** Compare only the nominated Part's joint ancestry and native controller
 * grip geometry. Imported Bone IDs are Character-local and stable, whereas
 * their owning Part IDs are explicitly mapped. Unrelated branches may differ. */
function partJointBasis(character: AdaptivePartsCharacter, partId: string, localPartId: (id: string) => string | undefined) {
  const bones: Array<Omit<NonNullable<AdaptivePartsCharacter['bones']>[number], 'partId' | 'name'> & { partId?: string }> = [];
  let bone = character.bones?.find(row => row.partId === partId);
  while (bone && !bones.some(row => row.id === bone!.id)) {
    const { partId: owner, name, ...joint } = bone;
    void name;
    const mapped = owner && localPartId(owner);
    if (owner && !mapped) return null;
    bones.push({ ...joint, ...(mapped && { partId: mapped }) });
    bone = character.bones?.find(row => row.id === bone!.parentBoneId);
  }
  const chains = [...(character.armChain ? [character.armChain] : []), ...character.armChains?.map(row => row.chain) ?? []]
    .filter(chain => chain.segments.some(segment => segment.partId === partId));
  if (chains.some(chain => chain.segments.some(segment => !localPartId(segment.partId)))) return null;
  return { bones, chains: chains.map(chain => ({ ...chain, segments: chain.segments.map(segment => ({ ...segment, partId: localPartId(segment.partId) })) })) };
}

/** Scope is report-only. Available artwork uses the existing per-instance
 * candidate/reverse workflow; never update the shared Character definition. */
export function previewLibraryCharacterShotImpact(project: Project, previous: Project, next: Project,
  characterId: string, scope: LibraryCharacterShotScope, changes: readonly LibraryPartChange[],
  restrictedArtworkUses: readonly { assetId: string; sha256: string; use: 'project-use' | 'adaptation' }[] = []) {
  const installed = project.characters.find(character => character.id === characterId);
  const sourceId = installed?.importProvenance?.sourceDefinitionId;
  const prior = previous.characters.find(character => character.id === sourceId);
  const incoming = next.characters.find(character => character.id === sourceId);
  const wanted = scope.kind === 'episode' ? undefined : new Set(scope.kind === 'selected-shots' ? scope.shotIds : [scope.shotId]);
  const shots = project.shots.filter(shot => !wanted || wanted.has(shot.id));
  if (wanted && shots.length !== wanted.size) throw new Error('部分指定旧镜已不存在，请重新选择。');
  if (scope.kind === 'instance' && !shots[0]?.layers.some(layer =>
    layer.id === scope.layerId && layer.source.kind === 'character' && layer.source.characterId === characterId)) {
    throw new Error('此实例不是选定角色在该镜头中的实例。');
  }
  const slotChanges = changes.filter(row => row.status !== 'unchanged');
  const occurrences: { shot: Project['shots'][number]; layer: Project['shots'][number]['layers'][number] }[] = [];
  for (const shot of shots) for (const layer of shot.layers) {
    if (layer.source.kind !== 'character' || layer.source.characterId !== characterId ||
      (scope.kind === 'instance' && scope.layerId !== layer.id)) continue;
    occurrences.push({ shot, layer });
    if (occurrences.length > MAX_OCCURRENCES || occurrences.length * slotChanges.length > MAX_SLOT_CHECKS) {
      throw new Error(OLD_SHOT_IMPACT_SCOPE_LIMIT);
    }
  }
  const artworkPairs = new Set<string>();
  const originalReferences = new Map<string, number>();
  const imagesByContent = new Map<string, { id: string; duplicate: boolean }>();
  const imageKey = (sha: string, width: number, height: number) => sha + ':' + width + ':' + height;
  for (const image of project.assets) {
    if (!occurrences.length) break;
    if (image.kind !== 'image' || !image.sha256) continue;
    const key = imageKey(image.sha256, image.width, image.height);
    const found = imagesByContent.get(key);
    if (found) found.duplicate = true;
    else imagesByContent.set(key, { id: image.id, duplicate: false });
  }
  const baselineUsable = installed?.mode === 'adaptive-parts' && prior?.mode === 'adaptive-parts' && incoming?.mode === 'adaptive-parts';
  const rootChanged = !baselineUsable || !equal(prior.sourceRootTransform, incoming.sourceRootTransform);
  const rows = occurrences.map(({ shot, layer }) => {
    const effective = resolveLayerCharacter(project, layer);
    const block = artworkReturnShotBlock(project, shot) ?? (layer.locked ? '实例已锁定' : undefined)
      ?? (rootChanged ? '新版本的注册空间已变化；旧动作与握点原样保留' : undefined);
    const parts = slotChanges.map((row): ImpactPart => {
      const entry = { sourcePartId: row.sourcePartId, localPartId: row.localPartId, name: row.name,
        ...(row.skinId && { skinId: row.skinId }) };
      const deny = (reason: string): ImpactPart => ({ ...entry, status: 'blocked', reason });
      if (block) return deny(block);
      if (row.status !== 'update') return deny(row.reason ?? '保留本地手工覆盖');
      if (row.skinId) return deny('这是换肤槽；此入口只处理镜头里的普通位图部件');
      if (!baselineUsable || effective?.mode !== 'adaptive-parts' || row.baselineVersionId !== previous.id) {
        return deny('实例或部件不使用本次可比较的原版基线');
      }
      if (row.localPartId && (layer.characterAppearance?.partImages?.[row.localPartId] ||
        layer.characterPartOverrides?.[row.localPartId]?.visual)) return deny('保留此镜后来手修的画稿');
      const oldPart = prior.parts.find(part => part.partId === row.sourcePartId);
      const newPart = incoming.parts.find(part => part.partId === row.sourcePartId);
      const effectivePart = effective.parts.find(part => part.partId === row.localPartId);
      if (!oldPart || !newPart || !effectivePart || !equal(oldPart.source, newPart.source) ||
        !equal(oldPart.restTransform, effectivePart.restTransform) ||
        !equal(oldPart.restTransform, newPart.restTransform)) {
        return deny('缺少同源部件或原有挂接注册不一致；不按名字对号入座');
      }
      const sourceRegistration = (part: typeof oldPart) => [part.sourceRestTransform ?? part.restTransform,
        part.staticAdjustment ?? DEFAULT_CHARACTER_PART_STATIC_ADJUSTMENT];
      if (!equal(sourceRegistration(oldPart), sourceRegistration(newPart)) || !equal(sourceRegistration(oldPart), sourceRegistration(effectivePart)))
        return deny('部件的原始注册或静态调整已变化；保留原握点。');
      const mapped = installed.importProvenance?.partIdMap ?? {};
      const oldBasis = partJointBasis(prior, oldPart.partId, id => mapped[id]);
      const newBasis = partJointBasis(incoming, newPart.partId, id => mapped[id]);
      const localBasis = partJointBasis(effective, effectivePart.partId, id => id);
      if (oldBasis === null || newBasis === null || !equal(oldBasis, newBasis) || !equal(oldBasis, localBasis) ||
          !equal(prior.sourceRootTransform, effective.sourceRootTransform))
        return deny('此部件的握点或骨骼连接已变化；不按同名手势替代');
      const original = bitmap(previous, oldPart), replacement = bitmap(next, newPart), live = bitmap(project, effectivePart);
      if (!original || !replacement || !live || live.image.sha256 !== original.image.sha256 ||
        !equal(original.source.imageMapping, replacement.source.imageMapping) ||
        !equal(original.source.imageMapping, live.source.imageMapping) ||
        original.image.width !== replacement.image.width || original.image.height !== replacement.image.height) {
        return deny('图像注册、画幅或本地来源不同；旧坐标与原画保留');
      }
      const copy = imagesByContent.get(imageKey(replacement.sha, replacement.image.width, replacement.image.height));
      if (!copy) return { ...entry, status: 'missing-local-image', reason: '需先将认可版画稿导入当前工程' };
      if (copy.duplicate) return deny('项目有多个相同画稿，请先在新画稿回旧镜中选定实际素材');
      if (restrictedArtworkUses.some(row => row.assetId === replacement.image.id && row.sha256 === replacement.sha) ||
          readImageSourceEvidence(next, replacement.image.id, 'project-use').status === 'restricted' ||
          readImageSourceEvidence(next, replacement.image.id, 'adaptation').status === 'restricted' ||
          readImageSourceEvidence(project, copy.id, 'project-use').status === 'restricted' ||
          readImageSourceEvidence(project, copy.id, 'adaptation').status === 'restricted')
        return deny('此版画稿在本工程的使用或改编受到限制。');
      const artwork = { originalAssetId: live.image.id, replacementAssetId: copy.id };
      artworkPairs.add(artwork.originalAssetId + ':' + artwork.replacementAssetId);
      if (artworkPairs.size > MAX_ARTWORK_PAIRS) throw new Error(OLD_SHOT_IMPACT_SCOPE_LIMIT);
      const { blocked, effect } = inspectShotCharacterArtworkSlot(project, shot, layer, effective, effectivePart, copy.id);
      if (!effect) return deny(blocked);
      const comparisonProblem = shotArtworkComparisonProblem(project, effect.project, shot.id,
        { layerId: layer.id, partId: effectivePart.partId }, artwork);
      if (comparisonProblem) return deny(comparisonProblem);
      let sharedOriginalReferences = originalReferences.get(artwork.originalAssetId);
      if (sharedOriginalReferences === undefined) {
        sharedOriginalReferences = scanAssetReferences(project, artwork.originalAssetId).length;
        originalReferences.set(artwork.originalAssetId, sharedOriginalReferences);
      }
      return { ...entry, status: 'available', artwork, sharedOriginalReferences };
    });
    return { shotId: shot.id, shotName: shot.name, layerId: layer.id, layerName: layer.name, ...(block && { block }),
      motionEventCount: shot.timelineEvents.filter(event => event.layerId === layer.id && event.type === 'character-action').length, parts };
  });
  return { scope, rows };
}
