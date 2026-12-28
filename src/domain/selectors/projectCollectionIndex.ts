import type {
  Asset,
  Character,
  Layer,
  ProjectAnimationDefinition,
  Shot,
} from '../models';

interface IndexedArray<T extends { readonly id: string }> {
  readonly length: number;
  readonly byId: Map<string, { readonly index: number; readonly item: T }>;
}

const arrayIndexCache = new WeakMap<readonly { readonly id: string }[], IndexedArray<{ readonly id: string }>>();

function findIndexedById<T extends { readonly id: string }>(
  items: readonly T[] | undefined,
  id: string | undefined,
): T | undefined {
  if (!items || !id || items.length === 0) return undefined;
  let cached = arrayIndexCache.get(items) as IndexedArray<T> | undefined;
  if (!cached || cached.length !== items.length) {
    const byId = new Map<string, { readonly index: number; readonly item: T }>();
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      // Preserve Array.prototype.find first-match semantics if duplicate IDs exist.
      if (!byId.has(item.id)) byId.set(item.id, { index: i, item });
    }
    cached = { length: items.length, byId };
    arrayIndexCache.set(items, cached);
  }
  const hit = cached.byId.get(id);
  if (hit) {
    // Guard against in-place array element replacement in unit tests.
    if (items[hit.index] === hit.item && hit.item.id === id) return hit.item;
  } else if (items.length <= 16) {
    // Small arrays: verify no in-place replacement introduced the missing ID.
    for (let i = 0; i < items.length; i++) {
      if (items[i]!.id === id) {
        arrayIndexCache.delete(items);
        return findIndexedById(items, id);
      }
    }
    return undefined;
  } else {
    // For larger arrays, if an element was mutated in-place, spot-check boundaries;
    // formal Project snapshots are immutable so misses are genuine.
    const first = cached.byId.get(items[0]!.id);
    const last = cached.byId.get(items[items.length - 1]!.id);
    if (
      (first && items[first.index] === first.item) &&
      (last && items[last.index] === last.item)
    ) {
      return undefined;
    }
  }
  arrayIndexCache.delete(items);
  for (let i = 0; i < items.length; i++) {
    if (items[i]!.id === id) return items[i];
  }
  return undefined;
}

export function findAssetById<T extends { readonly id: string } = Asset>(
  assets: readonly T[] | undefined,
  id: string | undefined,
): T | undefined {
  return findIndexedById(assets, id);
}

export function findCharacterById(
  characters: readonly Character[] | undefined,
  id: string | undefined,
): Character | undefined {
  return findIndexedById(characters, id);
}

export function findAnimationById(
  animations: readonly ProjectAnimationDefinition[] | undefined,
  id: string | undefined,
): ProjectAnimationDefinition | undefined {
  return findIndexedById(animations, id);
}

export function findShotById(
  shots: readonly Shot[] | undefined,
  id: string | undefined,
): Shot | undefined {
  return findIndexedById(shots, id);
}

export function findLayerById(
  layers: readonly Layer[] | undefined,
  id: string | undefined,
): Layer | undefined {
  return findIndexedById(layers, id);
}
