import type { ImageAsset } from '../../../domain';
import type { ThumbnailState } from '../assets/AssetCard';

export interface CharacterThumbnailEntry {
  resourceKey: string;
  state: ThumbnailState;
}

export function characterThumbnailResourceKey(
  projectId: string,
  projectRoot: string,
  asset: ImageAsset,
): string {
  return `${projectId}\u0000${projectRoot}\u0000${asset.id}\u0000${asset.sha256}\u0000${asset.relativePath}`;
}

export function reconcileCharacterThumbnailEntries(
  current: Readonly<Record<string, CharacterThumbnailEntry>>,
  projectId: string,
  projectRoot: string,
  assets: readonly ImageAsset[],
): Record<string, CharacterThumbnailEntry> {
  const next: Record<string, CharacterThumbnailEntry> = {};
  for (const asset of assets) {
    const resourceKey = characterThumbnailResourceKey(projectId, projectRoot, asset);
    const previous = current[asset.id];
    next[asset.id] = previous?.resourceKey === resourceKey
      ? previous
      : { resourceKey, state: { status: 'loading' } };
  }
  return Object.keys(next).length === Object.keys(current).length &&
    assets.every((asset) => next[asset.id] === current[asset.id])
    ? current
    : next;
}

export function visibleCharacterThumbnails(
  entries: Readonly<Record<string, CharacterThumbnailEntry>>,
  projectId: string,
  projectRoot: string,
  assets: readonly ImageAsset[],
): Record<string, ThumbnailState> {
  return Object.fromEntries(assets.map((asset) => {
    const resourceKey = characterThumbnailResourceKey(projectId, projectRoot, asset);
    const entry = entries[asset.id];
    return [asset.id, entry?.resourceKey === resourceKey
      ? entry.state
      : { status: 'loading' as const }];
  }));
}
