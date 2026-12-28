import type { BorrowedRig } from '../models/character';
import {
  CharacterPartImageMappingSchema, resolveCharacterPartVisualSource,
  type Character, type CharacterPart, type CharacterPartVisualSource,
} from '../models/character';
import type { ImageAsset } from '../models/asset';
import { ProjectSchema, type Project } from '../models/project';
import type { Layer, LayerCharacterAppearance } from '../models/layer';
import { activeRiglessAppearance, effectiveRigGeometry, resolveLayerCharacter } from '../selectors/layerCharacterAppearance';
import { planRigAppearance } from './CharacterPerformanceSwapService';
import { assertShotEditable } from '../models/shotFinal';
import { isBundledGenesisFace } from './genesis-face-art';

export type CharacterAppearanceSlot = { kind: 'whole' } | { kind: 'part'; partId: string };

export interface CharacterAppearanceChoice {
  slot: CharacterAppearanceSlot;
  assetId: string;
}

export interface CharacterAppearanceAdjustment {
  scale: number;
  offsetX: number;
  offsetY: number;
  fit?: 'contain' | 'native' | 'height' | 'width';
}

export type CharacterAppearanceScope =
  | { kind: 'project' }
  | { kind: 'shot'; shotId: string }
  | { kind: 'instance'; shotId: string; layerId: string };

export interface CharacterAppearanceInput {
  scope?: CharacterAppearanceScope;
  rigAppearance?: 'whole' | 'restore';
  rigDonorId?: string;
  /** Explicit all-or-nothing transfer of one live rig performance. */
  requireCompletePerformance?: boolean;
  /** Select missing donor parts for one occurrence, not replacement of the shared rig. */
  rigSupplement?: { partIds: string[]; hidePartIds?: string[]; jointIds?: string[] };
  recoveryMapping?: { parts?: Readonly<Record<string, string>>; bones?: Readonly<Record<string, string>> };
  characterId: string;
  choices: readonly CharacterAppearanceChoice[];
  wholeAdjustment?: CharacterAppearanceAdjustment;
  promote?: boolean;
  /** Explicit resolution per bundled source; absent choices are preview-only. */
  legacyFaceChoices?: Readonly<Record<string, string>>;
}

type BitmapSource = Extract<CharacterPartVisualSource, { kind: 'image' }>;

export const DEFAULT_CHARACTER_APPEARANCE_ADJUSTMENT: CharacterAppearanceAdjustment = {
  scale: 1, offsetX: 0, offsetY: 0,
};

function image(project: Project, id: string): ImageAsset | undefined {
  const asset = project.assets.find(asset => asset.id === id);
  return asset?.kind === 'image' ? asset : undefined;
}

function partReplacementSource(old: BitmapSource, asset: ImageAsset): BitmapSource | undefined {
  // The logical crop must stay exactly in the authored Part coordinate system.
  // Only the bitmap resolution changes, never knots, mount pivots or matrices.
  const { crop } = old.imageMapping;
  const exportScale = asset.width / crop.width;
  const next = CharacterPartImageMappingSchema.safeParse({ ...old.imageMapping, exportScale });
  if (!next.success || asset.height !== Math.round(crop.height * exportScale)) return undefined;
  return { kind: 'image', assetId: asset.id, imageMapping: next.data };
}

export function characterAppearanceSlots(character: Character): readonly {
  slot: CharacterAppearanceSlot;
  assetId: string;
  label: string;
}[] {
  if (character.mode === 'single-image') {
    return character.baseAssetId ? [{ slot: { kind: 'whole' }, assetId: character.baseAssetId, label: '整体图像' }] : [];
  }
  if (character.mode !== 'adaptive-parts') return [];
  return character.parts.flatMap((part) => {
    const source = resolveCharacterPartVisualSource(part);
    return source.kind === 'image' &&
      !character.faceBinding?.replacePartIds.includes(part.partId) &&
      !character.vectorSkins?.some(skin => skin.partId === part.partId)
      ? [{ slot: { kind: 'part' as const, partId: part.partId }, assetId: source.assetId,
        label: part.displayName ?? `部件 ${part.drawOrder + 1}` }]
      : [];
  });
}

export function characterAppearanceCandidateProblem(
  project: Project, character: Character, slot: CharacterAppearanceSlot, assetId: string,
): string | undefined {
  const asset = image(project, assetId);
  if (!asset) return '图片不在当前项目中。';
  if (!asset.sha256) return '此旧素材没有可验证的原图，请重新导入图片。';
  if (slot.kind === 'whole') {
    const registered = character.mode === 'single-image' && character.baseAssetId && image(project, character.baseAssetId);
    return registered ? undefined : '此角色没有可兼容替换的整图。';
  }
  const part = character.mode === 'adaptive-parts' && character.parts.find(part => part.partId === slot.partId);
  if (!part || character.mode !== 'adaptive-parts') return '原部件已不存在。';
  if (character.faceBinding?.replacePartIds.includes(part.partId) ||
    character.vectorSkins?.some(skin => skin.partId === part.partId)) {
    return '此部件由表情或蒙皮控制，请使用对应的专业编辑入口。';
  }
  const source = resolveCharacterPartVisualSource(part);
  if (source.kind !== 'image') return '元件或矢量轮廓需要专业换源，原部件已保留。';
  if (!partReplacementSource(source, asset)) {
    const { width, height } = source.imageMapping.crop;
    return `保持原骨架和接点需要 ${width}∶${height} 的图片。可在导入前留边或裁切，再重试。`;
  }
  return undefined;
}

function replaceDefaultAndRest<T extends Exclude<Character, { mode: 'composite' }>>(
  character: T, previousId: string, nextId: string,
): T {
  const expressions = character.expressions?.map((expression) =>
    expression.id === character.defaultExpressionId && expression.assetId === previousId
      ? { ...expression, assetId: nextId }
      : expression);
  const mouthPoseSet = character.mouthPoseSet && {
    ...character.mouthPoseSet,
    poses: character.mouthPoseSet.poses.map((pose) =>
      pose.id === character.mouthPoseSet?.restPoseId && pose.target.kind === 'face' &&
      pose.source.kind === 'image' && pose.source.assetId === previousId
        ? { ...pose, source: { kind: 'image' as const, assetId: nextId } }
        : pose),
  };
  return { ...character, ...(expressions ? { expressions } : {}), ...(mouthPoseSet ? { mouthPoseSet } : {}) };
}

export interface LegacyFaceReplacement {
  sourceAssetId: string;
  labels: readonly string[];
  selection: string | null;
}

function replaceBundledFaces<T extends Exclude<Character, { mode: 'composite' }>>(
  project: Project, character: T, defaultAssetId: string, choices: Readonly<Record<string, string>>,
): { character: T; affected: LegacyFaceReplacement[] } {
  const template = character.mode === 'adaptive-parts' ? 'rig' : 'image';
  const sources = new Map<string, Set<string>>();
  const register = (assetId: string | undefined, label: string) => {
    if (!assetId || assetId === defaultAssetId || !isBundledGenesisFace(image(project, assetId), template)) return;
    const labels = sources.get(assetId) ?? new Set<string>();
    labels.add(label);
    sources.set(assetId, labels);
  };
  for (const entry of character.expressions ?? []) if (!entry.visualSource) register(entry.assetId, `表情「${entry.name}」`);
  for (const pose of character.mouthPoseSet?.poses ?? []) {
    if (pose.target.kind === 'face' && pose.source.kind === 'image') register(pose.source.assetId, `口型「${pose.name}」`);
  }
  if (!character.mouthOpenVisualSource && character.mouthOpenAssetId && !sources.has(character.mouthOpenAssetId)) {
    register(character.mouthOpenAssetId, '张嘴口型');
  }
  const affected = [...sources].map(([sourceAssetId, labels]): LegacyFaceReplacement => {
    const selection = choices[sourceAssetId] ?? null;
    if (selection && selection !== 'default') {
      const asset = image(project, selection);
      if (!asset?.sha256 || isBundledGenesisFace(asset, template)) {
        throw new Error('请选择项目内可核验的新表情图片，或临时使用新默认外观。');
      }
    }
    return { sourceAssetId, labels: [...labels], selection };
  });
  const replace = new Map(affected.map(({ sourceAssetId, selection }) =>
    [sourceAssetId, !selection || selection === 'default' ? defaultAssetId : selection] as const));
  const expressions = character.expressions?.map(entry => !entry.visualSource && entry.assetId && replace.has(entry.assetId)
    ? { ...entry, assetId: replace.get(entry.assetId)! } : entry);
  const mouth = !character.mouthOpenVisualSource && character.mouthOpenAssetId && replace.get(character.mouthOpenAssetId);
  const mouthPoseSet = character.mouthPoseSet && {
    ...character.mouthPoseSet,
    poses: character.mouthPoseSet.poses.map(pose => pose.target.kind === 'face' &&
      pose.source.kind === 'image' && replace.has(pose.source.assetId)
      ? { ...pose, source: { ...pose.source, assetId: replace.get(pose.source.assetId)! } } : pose),
  };
  return { affected, character: { ...character, ...(expressions ? { expressions } : {}),
    ...(mouth ? { mouthOpenAssetId: mouth } : {}), ...(mouthPoseSet ? { mouthPoseSet } : {}) } };
}

function genesisFaceDefault(character: CompatibleCharacter): string | undefined {
  if (character.mode === 'single-image') return character.baseAssetId;
  const head = character.parts.find(item => item.partId === character.faceBinding?.targetPartId);
  const source = head && resolveCharacterPartVisualSource(head);
  return source?.kind === 'image' ? source.assetId : undefined;
}

export function listGenesisFaceResources(project: Project, character: Character): readonly LegacyFaceReplacement[] {
  if (character.mode === 'composite') return [];
  const base = genesisFaceDefault(character);
  return base ? replaceBundledFaces(project, character, base, {}).affected : [];
}

/** The renderer takes projected face slots from the effective Character but its
 * placement target from the frozen basis, when present. A frozen geometry is
 * not itself a private face or a reason to forbid a compatible image override. */
export function listLayerGenesisFaceResources(project: Project, layer: Layer): readonly LegacyFaceReplacement[] {
  const character = resolveLayerCharacter(project, layer);
  if (!character || character.mode === 'composite') return [];
  if (character.mode === 'adaptive-parts') {
    const partId = character.faceBinding?.targetPartId;
    if (!partId) return [];
    const basis = layer.shotMotion?.adaptiveBasis;
    const hasTarget = basis ? basis.parts.some(part => part.visible && part.target.partId === partId)
      : character.parts.some(part => part.partId === partId && part.visible);
    if (!hasTarget) return [];
  }
  return listGenesisFaceResources(project, character);
}

export function planGenesisFaceResource(project: Project, characterId: string, sourceAssetId: string, assetId: string) {
  const role = project.characters.find(entry => entry.id === characterId);
  if (!role || role.mode === 'composite') throw new Error('角色不存在或不支持此表情换源。');
  const replacement = image(project, assetId);
  const old = image(project, sourceAssetId);
  if (!replacement?.sha256 || !isBundledGenesisFace(old, role.mode === 'adaptive-parts' ? 'rig' : 'image') ||
    isBundledGenesisFace(replacement, role.mode === 'adaptive-parts' ? 'rig' : 'image')) {
    throw new Error('请选择项目内可核验的新表情图片，原内置外观不变。');
  }
  const affected: { shotId: string; layerId: string }[] = [];
  const retained: { layerId: string; name: string; reason: string }[] = [];
  const originalHasResource = listGenesisFaceResources(project, role).some(item => item.sourceAssetId === sourceAssetId);
  const accounted = (layer: Layer) => layer.source.kind === 'character' && layer.source.characterId === role.id;
  const update = (layer: Layer, shotId: string): Layer => {
    if (!accounted(layer)) return layer;
    const face = listLayerGenesisFaceResources(project, layer).find(item => item.sourceAssetId === sourceAssetId);
    if (!face) {
      // The original definition is intentionally kept for restoration and editing.
      if (originalHasResource) {
        retained.push({ layerId: layer.id, name: layer.name, reason: '不是当前有效的表情／口型来源' });
      }
      return layer;
    }
    const effective = resolveLayerCharacter(project, layer);
    if (!effective || effective.mode === 'composite') return layer;
    const appearance = layer.characterAppearance;
    const head = effective.mode === 'adaptive-parts' ? effective.faceBinding?.targetPartId : undefined;
    const privateHead = head && (appearance?.partImages?.[head] || layer.characterPartOverrides?.[head]?.visual);
    if (layer.locked || privateHead || appearance?.whole || appearance?.rig !== undefined || appearance?.rigless !== undefined) {
      retained.push({ layerId: layer.id, name: layer.name, reason: layer.locked ? '已锁定' : '保留私有外观' });
      return layer;
    }
    const expressionImages = { ...appearance?.expressionImages };
    const poseImages = { ...appearance?.poseImages };
    const privateSlot = (effective.expressions ?? []).some(entry => !entry.visualSource &&
      entry.assetId === sourceAssetId && !!expressionImages[entry.id])
      || (effective.mouthPoseSet?.poses ?? []).some(pose => pose.target.kind === 'face' &&
        pose.source.kind === 'image' && pose.source.assetId === sourceAssetId && !!poseImages[pose.id])
      || (!effective.mouthOpenVisualSource && effective.mouthOpenAssetId === sourceAssetId && !!appearance?.mouthOpenAssetId);
    if (privateSlot) {
      retained.push({ layerId: layer.id, name: layer.name, reason: '保留已单独设置的表情／口型' });
      return layer;
    }
    let changed = false;
    for (const expression of effective.expressions ?? []) {
      if (expression.visualSource || expression.assetId !== sourceAssetId) continue;
      expressionImages[expression.id] = assetId; changed = true;
    }
    for (const pose of effective.mouthPoseSet?.poses ?? []) {
      if (pose.target.kind !== 'face' || pose.source.kind !== 'image' || pose.source.assetId !== sourceAssetId) continue;
      poseImages[pose.id] = assetId; changed = true;
    }
    let mouthOpenAssetId = appearance?.mouthOpenAssetId;
    if (!effective.mouthOpenVisualSource && effective.mouthOpenAssetId === sourceAssetId) {
      mouthOpenAssetId = assetId; changed = true;
    }
    if (!changed) return layer;
    affected.push({ shotId, layerId: layer.id });
    return { ...layer, characterAppearance: {
      ...appearance,
      ...(Object.keys(expressionImages).length ? { expressionImages } : {}),
      ...(Object.keys(poseImages).length ? { poseImages } : {}),
      ...(mouthOpenAssetId ? { mouthOpenAssetId } : {}),
    } };
  };
  const shots = project.shots.map(shot => {
    const layers = shot.layers.map(layer => update(layer, shot.id));
    return layers.some((layer, i) => layer !== shot.layers[i]) ? { ...shot, layers } : shot;
  });
  for (const template of project.shotTemplates ?? []) {
    if (template.snapshot.layers.some(layer => accounted(layer) &&
      listLayerGenesisFaceResources(project, layer).some(item => item.sourceAssetId === sourceAssetId))) {
      retained.push({ layerId: template.id, name: template.name, reason: '保留镜头模板的原有外观' });
    }
  }
  if (affected.length === 0) throw new Error(retained.length
    ? '没有可更换的出场：' + retained.map(item => `${item.name}（${item.reason}）`).join('、')
    : '没有使用该来源的有效出场，请到角色外观中检查。');
  return { project: ProjectSchema.parse({ ...project, shots }), affected, retained };
}

export interface CharacterAppearancePlan {
  project: Project;
  shotIds: readonly string[];
  affectedLayers: number;
  layerIds: readonly string[];
  skippedLayers?: readonly { layerId: string; name: string; reason: string }[];
  overriddenLayers: number;
  retainedFrozenLayers: number;
  templateCount: number;
  legacyFaces: readonly LegacyFaceReplacement[];
  completePerformanceProblems?: string[];
  performance?: { pausedTracks: number; pausedActions: number; restoredTracks: number;
    restoredActions: number; pausedAttachments: number; retainedAttachments: number;
    mappedParts: number; mappedBones: number; conflicts: string[] };
}

type CompatibleCharacter = Exclude<Character, { mode: 'composite' }>;

function planAppearanceDefinition(project: Project, previous: CompatibleCharacter, input: CharacterAppearanceInput,
  borrowedSharedArt = false) {
  const slots = new Set<string>();
  let next = previous;
  let newDefaultFaceAssetId: string | undefined;
  const swappedParts = new Map<string, { old: BitmapSource; next: BitmapSource }>();

  if (input.wholeAdjustment && previous.mode !== 'single-image') throw new Error('此调整只适用于整图角色。');
  if (input.choices.length === 0) throw new Error('请先选择至少一张替换图片。');
  for (const { slot, assetId } of input.choices) {
    const key = slot.kind === 'whole' ? 'whole' : slot.partId;
    if (slots.has(key)) throw new Error('同一个外观部件不能重复替换。');
    slots.add(key);
    const problem = characterAppearanceCandidateProblem(project, previous, slot, assetId);
    if (problem) {
      const part = slot.kind === 'part' && previous.mode === 'adaptive-parts'
        ? previous.parts.find(({ partId }) => partId === slot.partId) : undefined;
      throw new Error(part?.displayName ? `${part.displayName}：${problem}` : problem);
    }
    if (slot.kind === 'whole' && next.mode === 'single-image' && next.baseAssetId) {
      const prior = image(project, next.baseAssetId)!;
      const currentAdjustment = next.singleImageFraming ?? DEFAULT_CHARACTER_APPEARANCE_ADJUSTMENT;
      const adjustment = { ...currentAdjustment, ...input.wholeAdjustment };
      if (next.baseAssetId === assetId &&
        adjustment.scale === currentAdjustment.scale && adjustment.offsetX === currentAdjustment.offsetX &&
        adjustment.offsetY === currentAdjustment.offsetY &&
        (adjustment.fit ?? 'contain') === (currentAdjustment.fit ?? 'contain')) continue;
      if (next.baseAssetId !== assetId) newDefaultFaceAssetId = assetId;
      next = {
        ...replaceDefaultAndRest(next, next.baseAssetId, assetId),
        baseAssetId: assetId,
        singleImageFraming: {
          width: next.singleImageFraming?.width ?? prior.width,
          height: next.singleImageFraming?.height ?? prior.height,
          scale: adjustment.scale, offsetX: adjustment.offsetX, offsetY: adjustment.offsetY,
          ...(adjustment.fit ? { fit: adjustment.fit } : {}),
        },
      };
    } else if (slot.kind === 'part' && next.mode === 'adaptive-parts') {
      const part = next.parts.find(({ partId }) => partId === slot.partId)!;
      const old = resolveCharacterPartVisualSource(part) as BitmapSource;
      if (old.assetId === assetId) continue;
      const swapped = partReplacementSource(old, image(project, assetId)!)!;
      swappedParts.set(part.partId, { old, next: swapped });
      const updatedPart: CharacterPart = {
        ...part, assetId: swapped.assetId, imageMapping: swapped.imageMapping,
        ...(part.visualSource ? { visualSource: swapped } : {}),
      };
      // The Genesis head's rest Pose/default Expression deliberately shares its
      // registered Art. Preserve those logical slots while replacing that Art.
      // Shared borrowed art cannot rewrite the canonical Expression/Pose
      // library. Its effective shipped-face fallback follows the visible head.
      const remapFace = !borrowedSharedArt && next.faceBinding?.targetPartId === part.partId;
      if (remapFace) newDefaultFaceAssetId = assetId;
      const faced = remapFace ? replaceDefaultAndRest(next, old.assetId, assetId) : next;
      next = { ...faced, parts: next.parts.map(part => part.partId === updatedPart.partId ? updatedPart : part) };
    }
  }
  let legacyFaces: readonly LegacyFaceReplacement[] = [];
  if (newDefaultFaceAssetId) {
    const resolved = replaceBundledFaces(project, next, newDefaultFaceAssetId, input.legacyFaceChoices ?? {});
    next = resolved.character;
    legacyFaces = resolved.affected;
  }
  if (input.promote && next.appearanceStatus === 'placeholder') {
    next = { ...next };
    delete next.appearanceStatus;
  }

  return { next, swappedParts, legacyFaces };
}

function replaceFrozenArt(layer: Layer, swappedParts: ReturnType<typeof planAppearanceDefinition>['swappedParts']) {
  const motion = layer.shotMotion;
  const basis = motion?.adaptiveBasis;
  if (!motion || !basis || !swappedParts.size) return { layer, retained: false };
  let changed = false;
  let retained = [...swappedParts.keys()].some(id => !basis.parts.some(({ target }) => target.partId === id));
  const parts = basis.parts.map(part => {
    const pair = swappedParts.get(part.target.partId);
    if (!pair) return part;
    const old = part.visualSource;
    if (old.kind !== 'image' || old.assetId !== pair.old.assetId ||
        JSON.stringify(old.imageMapping) !== JSON.stringify(pair.old.imageMapping)) {
      retained = true;
      return part;
    }
    changed = true;
    return { ...part, visualSource: pair.next };
  });
  return { layer: changed ? { ...layer, shotMotion: { ...motion, adaptiveBasis: { ...basis, parts } } } : layer, retained };
}

function verifyLegacyChoices(input: CharacterAppearanceInput, faces: readonly LegacyFaceReplacement[]) {
  if (Object.keys(input.legacyFaceChoices ?? {}).some(key => !faces.some(row => row.sourceAssetId === key))) {
    throw new Error('旧表情或口型已变化，请重新预览换源。');
  }
}

function layerAppearancePatch(
  layer: Layer, previous: CompatibleCharacter, effect: ReturnType<typeof planAppearanceDefinition>,
): LayerCharacterAppearance {
  const next = effect.next;
  const p = layer.characterAppearance ?? {};
  const expressionImages = { ...p.expressionImages };
  for (const expression of next.expressions ?? []) {
    if (expression.assetId && !expression.visualSource &&
      expression.assetId !== previous.expressions?.find(entry => entry.id === expression.id)?.assetId) {
      expressionImages[expression.id] = expression.assetId;
    }
  }
  const poseImages = { ...p.poseImages };
  for (const pose of next.mouthPoseSet?.poses ?? []) {
    if (pose.target.kind !== 'face' || pose.source.kind !== 'image') continue;
    const old = previous.mouthPoseSet?.poses.find(entry => entry.id === pose.id)?.source;
    if (old?.kind === 'image' && old.assetId !== pose.source.assetId) poseImages[pose.id] = pose.source.assetId;
  }
  const partImages = { ...p.partImages, ...Object.fromEntries([...effect.swappedParts].map(([id, pair]) => [id, pair.next])) };
  return {
    ...p,
    ...(next.mode === 'single-image' && next.baseAssetId && next.singleImageFraming
      ? { whole: { assetId: next.baseAssetId, framing: next.singleImageFraming } } : {}),
    ...(Object.keys(expressionImages).length ? { expressionImages } : {}),
    ...(Object.keys(poseImages).length ? { poseImages } : {}),
    ...(Object.keys(partImages).length ? { partImages } : {}),
    ...(next.mouthOpenAssetId && previous.mouthOpenAssetId !== next.mouthOpenAssetId
      ? { mouthOpenAssetId: next.mouthOpenAssetId } : {}),
  };
}

function planScopedAppearance(project: Project, input: CharacterAppearanceInput,
  scope: Exclude<CharacterAppearanceScope, { kind: 'project' }>, now: () => Date,
): CharacterAppearancePlan {
  if (input.promote) throw new Error('角色转正仅适用于整个工程。');
  const shot = project.shots.find(entry => entry.id === scope.shotId);
  const owners = shot?.layers.filter(layer => layer.source.kind === 'character' &&
    layer.source.characterId === input.characterId &&
    (scope.kind !== 'instance' || layer.id === scope.layerId));
  if (!shot || !owners?.length) throw new Error('找不到所选镜头中的角色出场。');
  const faces = new Map<string, LegacyFaceReplacement>();
  const layerIds: string[] = [];
  const skippedLayers: NonNullable<CharacterAppearancePlan['skippedLayers']>[number][] = [];
  const keys = input.choices.map(choice => choice.slot.kind === 'whole' ? 'whole' : choice.slot.partId);
  if (new Set(keys).size !== keys.length) throw new Error('同一个外观部件不能重复替换。');
  let overriddenLayers = 0, retainedFrozenLayers = 0;
  const layers = shot.layers.map(layer => {
    if (!owners.includes(layer)) return layer;
    const previous = resolveLayerCharacter(project, layer);
    if (!previous || previous.mode === 'composite') throw new Error('找不到可兼容换源的角色。');
    const definition = project.characters.find(item => item.id === input.characterId);
    const currentWhole = activeRiglessAppearance(definition, layer);
    const choices = layer.locked ? [] : input.choices.filter(({ slot, assetId }) => {
      if (slot.kind === 'whole' ? previous.mode !== 'single-image' :
        previous.mode !== 'adaptive-parts' || layer.characterPartOverrides?.[slot.partId]?.visual) return false;
      return !characterAppearanceCandidateProblem(project, previous, slot, assetId);
    });
    if (choices.length !== input.choices.length) {
      overriddenLayers++;
      skippedLayers.push({ layerId: layer.id, name: layer.name, reason: layer.locked ? '已锁定' :
        currentWhole ? '当前为整图，不能替换骨骼部件' : '保留私有或不兼容部件' });
    }
    if (!choices.length) return layer;
    if (currentWhole && choices.some(choice => choice.slot.kind === 'whole')) {
      const rigless = { ...currentWhole, assetId: choices[0]!.assetId,
        framing: { ...currentWhole.framing, ...input.wholeAdjustment } };
      if (JSON.stringify(rigless) === JSON.stringify(currentWhole)) return layer;
      layerIds.push(layer.id);
      return { ...layer, characterAppearance: { ...layer.characterAppearance, rigless } };
    }
    const effect = planAppearanceDefinition(project, previous, { ...input, choices,
      wholeAdjustment: previous.mode === 'single-image' ? input.wholeAdjustment : undefined });
    for (const face of effect.legacyFaces) {
      const existing = faces.get(face.sourceAssetId);
      faces.set(face.sourceAssetId, existing ? { ...face, labels: [...new Set([...existing.labels, ...face.labels])] } : face);
    }
    if (effect.next === previous) return layer;
    const frozen = replaceFrozenArt(layer, effect.swappedParts);
    if (frozen.retained) retainedFrozenLayers++;
    layerIds.push(layer.id);
    return { ...frozen.layer, characterAppearance: layerAppearancePatch(layer, previous, effect) };
  });
  const legacyFaces = [...faces.values()];
  verifyLegacyChoices(input, legacyFaces);
  const candidate = layerIds.length ? ProjectSchema.parse({
    ...project, shots: project.shots.map(entry => entry === shot ? { ...shot, layers } : entry), updatedAt: now().toISOString(),
  }) : project;
  return { project: candidate, shotIds: layerIds.length ? [shot.id] : [], layerIds, affectedLayers: layerIds.length,
    overriddenLayers, retainedFrozenLayers, templateCount: 0, legacyFaces, skippedLayers };
}

/** Keep the ordinary partial-migration workflow intact. For the explicit
 * single-occurrence all-or-nothing workflow, prove the active performance was
 * not parked or silently downgraded, in the same formal candidate planner. */
function planCompletePerformanceSwap(project: Project, input: CharacterAppearanceInput, now: () => Date,
  donorGeometry?: BorrowedRig): CharacterAppearancePlan {
  const scope = input.scope;
  if (scope?.kind !== 'instance' || !input.rigDonorId || input.rigAppearance || input.rigSupplement ||
      input.choices.length || input.promote) {
    throw new Error('完整表演换角仅支持明确选择的单个骨骼出场和另一骨骼来源。');
  }
  const shot = project.shots.find(row => row.id === scope.shotId);
  const old = shot?.layers.find(row => row.id === scope.layerId);
  const owner = project.characters.find(row => row.id === input.characterId);
  if (!shot || !old || old.locked || owner?.mode !== 'adaptive-parts' ||
      old.source.kind !== 'character' || old.source.characterId !== owner.id || activeRiglessAppearance(owner, old)) {
    throw new Error('请选择未锁定、正在使用骨骼表演的准确出场。');
  }
  assertShotEditable(project, shot.id);
  if (effectiveRigGeometry(owner, old)?.supplementVisibility !== undefined) {
    throw new Error('该出场仍有临时补装，请先完整核对并正式恢复装配，再使用完整换角。');
  }
  if (shot.sharedSceneLink || project.shotTakes?.some(set => set.shotId === shot.id)) {
    throw new Error('完整表演换角暂不支持共享场景或含候选版本的镜头。');
  }
  const tail = shot.retainedBeyondDuration;
  if (tail?.timelineEvents.some(row => row.layerId === old.id) ||
      tail?.motionKeys.some(row => row.layerId === old.id) ||
      tail?.controllerKeys?.some(row => row.layerId === old.id) ||
      tail?.parentKeys?.some(row => row.layerId === old.id || row.key.parentLayerId === old.id)) {
    throw new Error('请先恢复镜头保留时长，再核对完整表演。');
  }
  const plan = planRigAppearance(project, input, now, donorGeometry);
  const problems = [...(plan.performance?.conflicts ?? [])];
  // The ordinary rig-borrow planner handles native Part/Bone migration, but
  // does not retarget arbitrary higher-level controllers or contact receipts.
  if (owner.controllers?.length || owner.skins?.length || old.controllerValues && Object.keys(old.controllerValues).length ||
      old.controllerTracks?.length || old.controllerUnboundRanges?.length || old.proceduralMotion?.length ||
      old.contactMarks || old.doorGrip || old.contactPasses?.length || old.pinWarp) {
    problems.push('该出场包含尚未核验完整迁移的高级控制、动作接触或蒙皮编辑。');
  }
  const changedShot = plan.project.shots.find(row => row.id === shot.id);
  const next = changedShot?.layers.find(row => row.id === old.id);
  const parked = (layers: readonly Layer[], occurrence: Layer) =>
    Boolean(occurrence.parkedRigPerformance || occurrence.parkedRigBacklog?.length ||
      layers.some(layer => layer.parkedRigParents?.some(row => row.parentId === occurrence.id) ||
        layer.parkedRigActionLink?.sourceLayerId === occurrence.id));
  if (!next || !changedShot || !plan.layerIds.includes(old.id) || !plan.performance || plan.skippedLayers?.length) {
    problems.push('所选出场没有可核验的完整迁移结果。');
  } else {
    const report = plan.performance;
    const orderedParts = (events: typeof shot.timelineEvents) => events.filter(row =>
      row.layerId === old.id && row.type === 'character-part-order');
    if (JSON.stringify(orderedParts(shot.timelineEvents)) !== JSON.stringify(orderedParts(changedShot.timelineEvents))) {
      problems.push('原部件层级时间键不能完整保留。');
    }
    if (parked(shot.layers, old) || parked(changedShot.layers, next) || report.pausedTracks !== report.restoredTracks ||
        report.pausedActions !== report.restoredActions || report.retainedAttachments) {
      problems.push('仍有未适配或待恢复的原表演、动作或挂接。');
    }
    const before = resolveLayerCharacter(project, old), after = resolveLayerCharacter(plan.project, next);
    if (before?.mode !== 'adaptive-parts' || after?.mode !== 'adaptive-parts') {
      problems.push('无法确认原骨骼控制仍然有效。');
    } else {
      const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
      if (!equal(before.faceBinding, after.faceBinding) || !equal(before.expressions, after.expressions) ||
          !equal(before.mouthPoseSet, after.mouthPoseSet) || !equal(before.mouthOpenAssetId, after.mouthOpenAssetId) ||
          !equal(before.mouthOpenVisualSource, after.mouthOpenVisualSource)) {
        problems.push('新演员无法完整继承原表情及口型资源，请先适配后再换角。');
      }
      if (!equal(before.armChain, after.armChain) || !equal(before.armChains, after.armChains) ||
          !equal(before.headMotionBinding, after.headMotionBinding) || !equal(before.bitmapSkins, after.bitmapSkins) ||
          !equal(before.vectorSkins, after.vectorSkins)) {
        problems.push('新演员不能确证保留原专业控制或蒙皮。');
      }
    }
  }
  return { ...plan, completePerformanceProblems: [...new Set(problems)] };
}

export function planCharacterAppearance(
  project: Project, input: CharacterAppearanceInput, now = () => new Date(), donorGeometry?: BorrowedRig,
): CharacterAppearancePlan {
  if (input.requireCompletePerformance) return planCompletePerformanceSwap(project, input, now, donorGeometry);
  if (input.rigAppearance === 'restore' && input.choices.length) {
    const restored = planRigAppearance(project, { ...input, choices: [], legacyFaceChoices: undefined }, now);
    const art = planCharacterAppearance(restored.project, { ...input, rigAppearance: undefined }, now);
    return { ...art, performance: restored.performance,
      shotIds: [...new Set([...restored.shotIds, ...art.shotIds])],
      layerIds: [...new Set([...restored.layerIds, ...art.layerIds])],
      affectedLayers: new Set([...restored.layerIds, ...art.layerIds]).size };
  }
  if (input.rigSupplement && !input.rigDonorId) throw new Error('请先选择补装来源。');
  if (input.rigAppearance || input.rigDonorId) return planRigAppearance(project, input, now, donorGeometry);
  if (input.scope && input.scope.kind !== 'project') return planScopedAppearance(project, input, input.scope, now);
  const previous = project.characters.find(({ id }) => id === input.characterId);
  if (!previous || previous.mode === 'composite') throw new Error('找不到可兼容换源的角色。');
  if (previous.mode === 'adaptive-parts' && previous.riglessAppearance && input.choices.some(choice => choice.slot.kind === 'whole')) {
    return planRigAppearance(project, { ...input, rigAppearance: 'whole' }, now);
  }
  const borrowed = previous.mode === 'adaptive-parts' && previous.borrowedRig;
  const visible = borrowed ? resolveLayerCharacter(project, {
    source: { kind: 'character', characterId: previous.id }, characterAppearance: undefined,
  }) : previous;
  if (!visible || visible.mode === 'composite') throw new Error('找不到可用外观。');
  const { next: edited, swappedParts, legacyFaces } = planAppearanceDefinition(project, visible, input, Boolean(borrowed));
  const next = borrowed && edited.mode === 'adaptive-parts' ? edited === visible ? previous : {
    ...previous, borrowedRig: { ...borrowed, parts: edited.parts },
    appearanceStatus: edited.appearanceStatus,
  } : edited;
  verifyLegacyChoices(input, legacyFaces);
  const shotIds: string[] = [], layerIds: string[] = [];
  let affectedLayers = 0, overriddenLayers = 0, retainedFrozenLayers = 0, templateCount = 0;
  const referencesTarget = (layer: Layer) =>
    layer.source.kind === 'character' && layer.source.characterId === previous.id;
  const inheritsArt = (layer: Layer) =>
    !(borrowed ? layer.characterAppearance?.rig !== undefined : layer.characterAppearance?.rig);
  const receivesBorrowedChange = (layer: Layer) => !borrowed || !swappedParts.size ||
    [...swappedParts].some(([id, pair]) => {
      if (layer.characterAppearance?.partImages?.[id] || layer.characterPartOverrides?.[id]?.visual) return false;
      const basis = layer.shotMotion?.adaptiveBasis;
      if (!basis) return true;
      const source = basis.parts.find(part => part.target.partId === id)?.visualSource;
      return source?.kind === 'image' && source.assetId === pair.old.assetId &&
        JSON.stringify(source.imageMapping) === JSON.stringify(pair.old.imageMapping);
    });
  const replaceLayer = (layer: Layer, count: boolean, hasTimedOverride = false): Layer => {
    if (!referencesTarget(layer) || next === previous) return layer;
    const privateAppearance = layer.characterAppearance;
    if (activeRiglessAppearance(previous, layer) || !inheritsArt(layer)) {
      if (count) overriddenLayers++;
      return layer;
    }
    if (layer.locked) {
      if (count) overriddenLayers++;
      const base = previous.mode === 'single-image' && previous.baseAssetId ? image(project, previous.baseAssetId) : undefined;
      const pinned = visible.mode === 'single-image' && !visible.singleImageFraming && base ? {
        ...visible, singleImageFraming: { width: base.width, height: base.height, ...DEFAULT_CHARACTER_APPEARANCE_ADJUSTMENT },
      } : visible;
      const appearance = layerAppearancePatch(layer, edited, { next: pinned, legacyFaces: [],
        swappedParts: new Map([...swappedParts].map(([id, pair]) => [id, { old: pair.next, next: pair.old }])) });
      return { ...layer, characterAppearance: { ...appearance, ...privateAppearance,
        partImages: privateAppearance?.partImages ? { ...appearance.partImages, ...privateAppearance.partImages } : appearance.partImages,
        expressionImages: privateAppearance?.expressionImages ? { ...appearance.expressionImages, ...privateAppearance.expressionImages } : appearance.expressionImages,
        poseImages: privateAppearance?.poseImages ? { ...appearance.poseImages, ...privateAppearance.poseImages } : appearance.poseImages,
      } };
    }
    const hasPrivatePart = [...swappedParts.keys()].some(id =>
      layer.characterPartOverrides?.[id]?.visual || privateAppearance?.partImages?.[id]);
    if (count && (hasTimedOverride || hasPrivatePart || privateAppearance?.whole ||
                  privateAppearance?.expressionImages || privateAppearance?.poseImages || privateAppearance?.mouthOpenAssetId)) {
      overriddenLayers++;
    }
    const applicable = new Map([...swappedParts].filter(([id]) => !privateAppearance?.partImages?.[id]));
    const result = replaceFrozenArt(layer, applicable);
    if (count && result.retained) retainedFrozenLayers++;
    return result.layer;
  };

  const shots = project.shots.map((shot) => {
    const count = shot.layers.filter(referencesTarget).length;
    if (!count) return shot;
    const applied = next === previous ? [] : shot.layers.filter(layer =>
      referencesTarget(layer) && !layer.locked && !activeRiglessAppearance(previous, layer) && inheritsArt(layer) && receivesBorrowedChange(layer));
    if (applied.length) shotIds.push(shot.id);
    affectedLayers += applied.length;
    layerIds.push(...applied.map(layer => layer.id));
    const timed = new Set(shot.timelineEvents.flatMap(event =>
      event.type === 'character-part-attachment' && swappedParts.has(event.partId) ? [event.layerId] : []));
    const layers = shot.layers.map((layer) => replaceLayer(layer, true, timed.has(layer.id)));
    return layers.some((layer, index) => layer !== shot.layers[index]) ? { ...shot, layers } : shot;
  });
  const shotTemplates = project.shotTemplates?.map((template) => {
    if (!template.snapshot.layers.some(referencesTarget)) return template;
    templateCount++;
    const layers = template.snapshot.layers.map((layer) => replaceLayer(layer, false));
    return layers.some((layer, index) => layer !== template.snapshot.layers[index])
      ? { ...template, snapshot: { ...template.snapshot, layers } } : template;
  });
  const candidate = next === previous ? project : ProjectSchema.parse({
    ...project, characters: project.characters.map(c => c === previous ? next : c),
    shots, ...(shotTemplates ? { shotTemplates } : {}), updatedAt: now().toISOString(),
  });
  return { project: candidate, shotIds, layerIds, affectedLayers, overriddenLayers, retainedFrozenLayers, templateCount, legacyFaces };
}


export function assertCharacterAppearanceConfirmed(plan: CharacterAppearancePlan): void {
  if (plan.completePerformanceProblems?.length) {
    throw new Error('完整换角未采用，原演法已保留：' + plan.completePerformanceProblems.join('；'));
  }
  if (plan.legacyFaces.some(row => !row.selection)) {
    throw new Error('请为旧替身表情和口型选择对应图片，或确认临时使用新默认外观。');
  }
}
