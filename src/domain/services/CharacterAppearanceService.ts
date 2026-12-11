import {
  CharacterPartImageMappingSchema, resolveCharacterPartVisualSource,
  type Character, type CharacterPart, type CharacterPartVisualSource,
} from '../models/character';
import type { ImageAsset } from '../models/asset';
import { ProjectSchema, type Project } from '../models/project';
import type { Layer } from '../models/layer';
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
}

export interface CharacterAppearanceInput {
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
  for (const entry of character.expressions ?? []) register(entry.assetId, `表情「${entry.name}」`);
  for (const pose of character.mouthPoseSet?.poses ?? []) {
    if (pose.target.kind === 'face' && pose.source.kind === 'image') register(pose.source.assetId, `口型「${pose.name}」`);
  }
  if (character.mouthOpenAssetId && !sources.has(character.mouthOpenAssetId)) {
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
  const expressions = character.expressions?.map(entry => entry.assetId && replace.has(entry.assetId)
    ? { ...entry, assetId: replace.get(entry.assetId)! } : entry);
  const mouth = character.mouthOpenAssetId && replace.get(character.mouthOpenAssetId);
  const mouthPoseSet = character.mouthPoseSet && {
    ...character.mouthPoseSet,
    poses: character.mouthPoseSet.poses.map(pose => pose.target.kind === 'face' &&
      pose.source.kind === 'image' && replace.has(pose.source.assetId)
      ? { ...pose, source: { ...pose.source, assetId: replace.get(pose.source.assetId)! } } : pose),
  };
  return { affected, character: { ...character, ...(expressions ? { expressions } : {}),
    ...(mouth ? { mouthOpenAssetId: mouth } : {}), ...(mouthPoseSet ? { mouthPoseSet } : {}) } };
}

export interface CharacterAppearancePlan {
  project: Project;
  shotIds: readonly string[];
  affectedLayers: number;
  overriddenLayers: number;
  retainedFrozenLayers: number;
  templateCount: number;
  legacyFaces: readonly LegacyFaceReplacement[];
}

export function planCharacterAppearance(
  project: Project, input: CharacterAppearanceInput, now = () => new Date(),
): CharacterAppearancePlan {
  const previous = project.characters.find(({ id }) => id === input.characterId);
  if (!previous || previous.mode === 'composite') throw new Error('找不到可兼容换源的角色。');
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
      const adjustment = input.wholeAdjustment ?? currentAdjustment;
      if (next.baseAssetId === assetId &&
        adjustment.scale === currentAdjustment.scale && adjustment.offsetX === currentAdjustment.offsetX &&
        adjustment.offsetY === currentAdjustment.offsetY) continue;
      if (next.baseAssetId !== assetId) newDefaultFaceAssetId = assetId;
      next = {
        ...replaceDefaultAndRest(next, next.baseAssetId, assetId),
        baseAssetId: assetId,
        singleImageFraming: {
          width: next.singleImageFraming?.width ?? prior.width,
          height: next.singleImageFraming?.height ?? prior.height,
          scale: adjustment.scale, offsetX: adjustment.offsetX, offsetY: adjustment.offsetY,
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
      if (next.faceBinding?.targetPartId === part.partId) newDefaultFaceAssetId = assetId;
      const faced = next.faceBinding?.targetPartId === part.partId
        ? replaceDefaultAndRest(next, old.assetId, assetId) : next;
      next = { ...faced, parts: next.parts.map(part => part.partId === updatedPart.partId ? updatedPart : part) };
    }
  }
  let legacyFaces: readonly LegacyFaceReplacement[] = [];
  if (newDefaultFaceAssetId) {
    const resolved = replaceBundledFaces(project, next, newDefaultFaceAssetId, input.legacyFaceChoices ?? {});
    next = resolved.character;
    legacyFaces = resolved.affected;
  }
  if (Object.keys(input.legacyFaceChoices ?? {}).some(key => !legacyFaces.some(row => row.sourceAssetId === key))) {
    throw new Error('旧表情或口型已变化，请重新预览换源。');
  }
  if (input.promote && next.appearanceStatus === 'placeholder') {
    next = { ...next };
    delete next.appearanceStatus;
  }

  const shotIds: string[] = [];
  let affectedLayers = 0, overriddenLayers = 0, retainedFrozenLayers = 0, templateCount = 0;
  const referencesTarget = (layer: Layer) =>
    layer.source.kind === 'character' && layer.source.characterId === previous.id;
  const replaceLayer = (layer: Layer, count: boolean, hasTimedOverride = false): Layer => {
    if (!referencesTarget(layer) || swappedParts.size === 0) return layer;
    const basis = layer.shotMotion?.adaptiveBasis;
    if (count && (hasTimedOverride || [...swappedParts.keys()].some((id) => layer.characterPartOverrides?.[id]?.visual))) {
      overriddenLayers++;
    }
    if (!basis) return layer;
    // A frozen basis owns its geometry. Substitute only when it used exactly
    // the same registered visual as the shared definition. Retain meaningful
    // private visuals and every rest, track, order, pose and binding property.
    let changed = false;
    let retained = false;
    const parts = basis.parts.map((part) => {
      const pair = swappedParts.get(part.target.partId);
      if (!pair) return part;
      const oldSource = part.visualSource;
      if (oldSource.kind !== 'image' || oldSource.assetId !== pair.old.assetId ||
        JSON.stringify(oldSource.imageMapping) !== JSON.stringify(pair.old.imageMapping)) {
        retained = true;
        return part;
      }
      changed = true;
      return { ...part, visualSource: pair.next };
    });
    if (count && (retained || [...swappedParts.keys()].some(id => !basis.parts.some(({ target }) => target.partId === id)))) {
      retainedFrozenLayers++;
    }
    if (!changed || !layer.shotMotion) return layer;
    return { ...layer, shotMotion: { ...layer.shotMotion, adaptiveBasis: { ...basis, parts } } };
  };

  const shots = project.shots.map((shot) => {
    const count = shot.layers.filter(referencesTarget).length;
    if (!count) return shot;
    shotIds.push(shot.id);
    affectedLayers += count;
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
  return { project: candidate, shotIds, affectedLayers, overriddenLayers, retainedFrozenLayers, templateCount, legacyFaces };
}


export function assertCharacterAppearanceConfirmed(plan: CharacterAppearancePlan): void {
  if (plan.legacyFaces.some(row => !row.selection)) {
    throw new Error('请为旧替身表情和口型选择对应图片，或确认临时使用新默认外观。');
  }
}
