import type {
  Asset,
  AssetDropPayload,
  AudioAssetUsage,
  ImageAssetUsage,
  Project,
  ProjectAnimationDefinition,
} from '../../domain';
import {
  reconstructFlaGraphicStructure,
  resolveCharacterPartVisualSource,
} from '../../domain';

export type AssetLibraryCategory =
  | 'character'
  | 'background'
  | 'audio';

export type AssetLibraryFilter = 'all' | AssetLibraryCategory | 'animation';

export type AudioAssetUsageFilterValue = `audio:${AudioAssetUsage}`;
export type AssetLibraryUsageFilter =
  | 'all'
  | ImageAssetUsage
  | AudioAssetUsageFilterValue;

export interface AssetLibraryEntry {
  id: string;
  asset: Asset;
  category: AssetLibraryCategory;
  contextLabel: string;
  dropPayload: AssetDropPayload;
}

export type AssetLibraryItem =
  | { kind: 'asset'; id: string; entry: AssetLibraryEntry }
  | { kind: 'animation'; id: string; animation: ProjectAnimationDefinition };

export const ASSET_LIBRARY_CATEGORIES = [
  { id: 'all', label: '全部' },
  { id: 'character', label: '角色图片' },
  { id: 'background', label: '未绑定角色' },
  { id: 'audio', label: '音频' },
  { id: 'animation', label: '动画' },
] as const satisfies readonly {
  id: AssetLibraryFilter;
  label: string;
}[];

export const ASSET_LIBRARY_FILTERS = [
  { id: 'all', label: '全部' },
  { id: 'character', label: '角色' },
  { id: 'background', label: '未绑定' },
  { id: 'audio', label: '音频' },
  { id: 'animation', label: '动画' },
] as const satisfies readonly {
  id: AssetLibraryFilter;
  label: string;
}[];

const zhCollator = new Intl.Collator('zh-CN');

function buildCharacterAssetIds(characters: Project['characters']): Set<string> {
  const ids = new Set<string>();
  for (const character of characters) {
    if (character.mode === 'adaptive-parts') {
      for (const part of character.parts) {
        const visualSource = resolveCharacterPartVisualSource(part);
        if (visualSource.kind === 'image') ids.add(visualSource.assetId);
      }
      for (const expression of character.expressions ?? []) {
        if (expression.assetId) ids.add(expression.assetId);
      }
      if (character.mouthOpenAssetId) ids.add(character.mouthOpenAssetId);
    } else {
      if (character.baseAssetId) ids.add(character.baseAssetId);
      if (character.mode === 'composite') ids.add(character.bodyAssetId);
      for (const expression of character.expressions) {
        if (expression.assetId) ids.add(expression.assetId);
      }
      if (character.mouthOpenAssetId) ids.add(character.mouthOpenAssetId);
    }
  }
  return ids;
}

export function assetCategory(
  project: Project,
  asset: Asset,
): AssetLibraryCategory {
  if (asset.kind === 'audio') return 'audio';
  return buildCharacterAssetIds(project.characters).has(asset.id) ? 'character' : 'background';
}

interface AllEntriesCacheEntry {
  readonly assetsLen: number;
  readonly animations: Project['animations'];
  readonly animationsLen: number;
  readonly characters: Project['characters'];
  readonly charactersLen: number;
  readonly dependsOnShots: boolean;
  readonly shots: Project['shots'];
  readonly shotsLen: number;
  readonly entries: AssetLibraryEntry[];
  readonly itemsAll?: AssetLibraryItem[];
}

const allEntriesCache = new WeakMap<Project['assets'], AllEntriesCacheEntry>();

function computeAllAssetLibraryEntries(project: Project): AllEntriesCacheEntry {
  const cached = allEntriesCache.get(project.assets);
  if (
    cached &&
    cached.assetsLen === project.assets.length &&
    cached.animations === project.animations &&
    cached.animationsLen === project.animations.length &&
    cached.characters === project.characters &&
    cached.charactersLen === project.characters.length &&
    (!cached.dependsOnShots || (cached.shots === project.shots && cached.shotsLen === project.shots.length))
  ) {
    return cached;
  }

  const entries: AssetLibraryEntry[] = [];
  const isolatedFallbackIds = new Set(project.animations.flatMap((animation) =>
    'kind' in animation && animation.kind === 'fla-graphic' && animation.structure
      ? reconstructFlaGraphicStructure(animation.structure).flatMap(({ node }) =>
          node.type === 'opaque' && node.fallbackScope === 'subtree' && node.fallbackAssetId ? [node.fallbackAssetId] : [],
        )
      : [],
  ));
  const sequenceCreatedAssetIds = new Set(
    project.animations.flatMap((animation) =>
      animation.frames
        .filter((frame) => frame.createdBySequenceImport)
        .map((frame) => frame.assetId),
    ),
  );
  const dependsOnShots = isolatedFallbackIds.size > 0 || sequenceCreatedAssetIds.size > 0;
  const separatelyUsedAssetIds = new Set<string>();
  const characterAssetIds = buildCharacterAssetIds(project.characters);
  if (dependsOnShots) {
    for (const character of project.characters) {
      if (character.mode === 'adaptive-parts') {
        character.parts.forEach((part) => {
          const visualSource = resolveCharacterPartVisualSource(part);
          if (visualSource.kind === 'image') {
            separatelyUsedAssetIds.add(visualSource.assetId);
          }
        });
        for (const expression of character.expressions ?? []) {
          if (expression.assetId) separatelyUsedAssetIds.add(expression.assetId);
        }
        if (character.mouthOpenAssetId) {
          separatelyUsedAssetIds.add(character.mouthOpenAssetId);
        }
        continue;
      }
      if (character.baseAssetId) separatelyUsedAssetIds.add(character.baseAssetId);
      if (character.mode === 'composite') {
        separatelyUsedAssetIds.add(character.bodyAssetId);
        if (character.head) separatelyUsedAssetIds.add(character.head.assetId);
      }
      for (const expression of character.expressions) {
        if (expression.assetId) separatelyUsedAssetIds.add(expression.assetId);
      }
      if (character.mouthOpenAssetId) {
        separatelyUsedAssetIds.add(character.mouthOpenAssetId);
      }
    }
    for (const shot of project.shots) {
      for (const layer of shot.layers) {
        if (layer.source.kind === 'asset') {
          separatelyUsedAssetIds.add(layer.source.assetId);
        }
      }
    }
  }
  for (const asset of project.assets) {
    if (asset.kind === 'image' && asset.flaGraphicFrame) continue;
    if (dependsOnShots) {
      if (isolatedFallbackIds.has(asset.id) && !separatelyUsedAssetIds.has(asset.id)) continue;
      if (
        asset.kind === 'image' &&
        sequenceCreatedAssetIds.has(asset.id) &&
        !separatelyUsedAssetIds.has(asset.id)
      ) {
        continue;
      }
    }
    const resolvedCategory: AssetLibraryCategory =
      asset.kind === 'audio' ? 'audio' : characterAssetIds.has(asset.id) ? 'character' : 'background';
    if (resolvedCategory === 'audio') {
      entries.push({
        id: `audio:${asset.id}`,
        asset,
        category: resolvedCategory,
        contextLabel: '音频',
        dropPayload: {
          version: 2,
          type: 'audio',
          assetId: asset.id,
        },
      });
      continue;
    }
    if (resolvedCategory === 'background') {
      entries.push({
        id: `asset:${asset.id}`,
        asset,
        category: resolvedCategory,
        contextLabel: '图片',
        dropPayload: {
          version: 2,
          type: 'asset-image',
          assetId: asset.id,
        },
      });
      continue;
    }

    const expressionEntries = project.characters.flatMap(
      (character) =>
        (character.mode === 'adaptive-parts' ? [] : character.expressions)
          .filter((expression) => expression.assetId === asset.id)
          .map((expression) => ({
            id: `expression:${character.id}:${expression.id}`,
            asset,
            category: resolvedCategory,
            contextLabel: `${character.name} · ${expression.name}`,
            dropPayload: {
              version: 2 as const,
              type: 'character-expression' as const,
              assetId: asset.id,
              characterId: character.id,
              expressionId: expression.id,
            },
          })),
    );
    if (expressionEntries.length > 0) {
      entries.push(...expressionEntries);
      continue;
    }

    // Body/Mouth/base-only images have no expression identity. They remain
    // explicit raw-image actions instead of guessing a Character identity.
    const isBodyAsset = project.characters.some(
      (character) =>
        character.mode === 'composite' &&
        character.bodyAssetId === asset.id,
    );
    const isPartAsset = project.characters.some(
      (character) =>
        character.mode === 'adaptive-parts' &&
        character.parts.some((part) => {
          const visualSource = resolveCharacterPartVisualSource(part);
          return (
            visualSource.kind === 'image' && visualSource.assetId === asset.id
          );
        }),
    );
    const isMouthAsset = project.characters.some(
      (character) =>
        character.mode !== 'adaptive-parts' &&
        character.mouthOpenAssetId === asset.id,
    );
    entries.push({
      id: `character-direct:${asset.id}`,
      asset,
      category: resolvedCategory,
      contextLabel: isBodyAsset
        ? '身体素材 · 作为普通图片放置'
          : isPartAsset
            ? '部件图片 · 作为普通图片放置'
            : isMouthAsset
          ? '嘴型素材 · 作为普通图片放置'
          : '角色素材 · 作为普通图片放置',
      dropPayload: {
        version: 2,
        type: 'asset-image',
        assetId: asset.id,
      },
    });
  }
  entries.sort((left, right) => {
    const byAsset = zhCollator.compare(left.asset.name, right.asset.name);
    return byAsset || zhCollator.compare(left.contextLabel, right.contextLabel);
  });
  const record: AllEntriesCacheEntry = {
    assetsLen: project.assets.length,
    animations: project.animations,
    animationsLen: project.animations.length,
    characters: project.characters,
    charactersLen: project.characters.length,
    dependsOnShots,
    shots: project.shots,
    shotsLen: project.shots.length,
    entries,
  };
  allEntriesCache.set(project.assets, record);
  return record;
}

export function selectAssetLibraryEntries(
  project: Project,
  category: AssetLibraryFilter,
): AssetLibraryEntry[] {
  const all = computeAllAssetLibraryEntries(project).entries;
  if (category === 'all') return all;
  if (category === 'animation') return [];
  return all.filter((entry) => entry.category === category);
}

export function selectAssetLibraryItems(
  project: Project,
  category: AssetLibraryFilter,
): AssetLibraryItem[] {
  const cached = computeAllAssetLibraryEntries(project);
  if (category === 'all' && cached.itemsAll) return cached.itemsAll;
  const entries = category === 'all' ? cached.entries
    : category === 'animation' ? []
    : cached.entries.filter((entry) => entry.category === category);
  const items: AssetLibraryItem[] = entries
    .map((entry) => ({ kind: 'asset', id: entry.id, entry }));
  if (category === 'all' || category === 'animation') {
    items.push(...project.animations.map((animation) => ({
      kind: 'animation' as const,
      id: `animation:${animation.id}`,
      animation,
    })));
  }
  const itemName = (item: AssetLibraryItem): string =>
    item.kind === 'animation' ? item.animation.name : item.entry.asset.name;
  items.sort((left, right) =>
    zhCollator.compare(itemName(left), itemName(right)) || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
  );
  if (category === 'all') {
    (cached as { itemsAll?: AssetLibraryItem[] }).itemsAll = items;
  }
  return items;
}

export function assetCategoryCounts(
  project: Project,
): Record<AssetLibraryCategory, number> {
  return {
    character: selectAssetLibraryEntries(project, 'character').length,
    background: selectAssetLibraryEntries(project, 'background').length,
    audio: selectAssetLibraryEntries(project, 'audio').length,
  };
}

export function assetLibraryFilterCounts(
  project: Project,
): Record<AssetLibraryFilter, number> {
  const entries = selectAssetLibraryEntries(project, 'all');
  return {
    all: entries.length + project.animations.length,
    character: entries.filter((entry) => entry.category === 'character')
      .length,
    background: entries.filter((entry) => entry.category === 'background')
      .length,
    audio: entries.filter((entry) => entry.category === 'audio').length,
    animation: project.animations.length,
  };
}

export function matchesAssetLibraryUsage(
  item: AssetLibraryItem,
  usage: AssetLibraryUsageFilter,
): boolean {
  if (usage === 'all') return true;
  if (usage.startsWith('audio:')) {
    const audioUsage = usage.slice('audio:'.length) as AudioAssetUsage;
    return (
      item.kind === 'asset' &&
      item.entry.asset.kind === 'audio' &&
      (item.entry.asset.usage ?? 'uncategorized') === audioUsage
    );
  }
  if (item.kind === 'animation') {
    return (item.animation.usage ?? 'uncategorized') === usage;
  }
  return item.entry.asset.kind === 'image' && item.entry.asset.usage === usage;
}

export function filterAssetLibraryItems(
  items: readonly AssetLibraryItem[],
  query: string,
  usage: AssetLibraryUsageFilter = 'all',
): AssetLibraryItem[] {
  const normalizedQuery = query.trim().toLocaleLowerCase('zh-CN');
  return items.filter((item) => {
    if (!matchesAssetLibraryUsage(item, usage)) return false;
    if (!normalizedQuery) return true;
    const values = item.kind === 'animation'
      ? [
          item.animation.name,
          item.animation.source.basename ?? '',
          item.animation.source.targetName,
          ...(item.animation.keywords ?? []),
        ]
      : [
          item.entry.asset.name,
          item.entry.contextLabel,
          ...(item.entry.asset.kind === 'image'
            ? item.entry.asset.keywords
            : item.entry.asset.kind === 'audio'
              ? item.entry.asset.keywords ?? []
              : []),
        ];
    return values.some((value) => value.toLocaleLowerCase('zh-CN').includes(normalizedQuery));
  });
}

export function filterAssetLibraryEntries(
  entries: readonly AssetLibraryEntry[],
  query: string,
  usage: AssetLibraryUsageFilter = 'all',
): AssetLibraryEntry[] {
  const normalizedQuery = query.trim().toLocaleLowerCase('zh-CN');
  const usageFilteredEntries = usage === 'all'
    ? entries
    : usage.startsWith('audio:')
      ? entries.filter(
          (entry) =>
            entry.asset.kind === 'audio' &&
            (entry.asset.usage ?? 'uncategorized') === usage.slice('audio:'.length),
        )
      : entries.filter(
          (entry) =>
            entry.asset.kind === 'image' && entry.asset.usage === usage,
        );
  if (!normalizedQuery) return [...usageFilteredEntries];

  return usageFilteredEntries.filter((entry) =>
    [
      entry.asset.name,
      entry.contextLabel,
      ...(entry.asset.kind === 'image'
        ? entry.asset.keywords
        : entry.asset.kind === 'audio'
          ? entry.asset.keywords ?? []
          : []),
    ].some((value) =>
      value.toLocaleLowerCase('zh-CN').includes(normalizedQuery),
    ),
  );
}
