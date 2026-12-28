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
  const cached = arrayIndexCache.get(items) as IndexedArray<T> | undefined;
  if (cached?.length === items.length) {
    const hit = cached.byId.get(id);
    if (hit && items[hit.index] === hit.item && hit.item.id === id) return hit.item;
    // A same-length replacement can introduce a new ID anywhere. Only verify misses.
    if (!hit && !items.some(item => item.id === id)) return undefined;
  }
  const byId: IndexedArray<T>['byId'] = new Map();
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    // Preserve Array.prototype.find first-match semantics if duplicate IDs exist.
    if (!byId.has(item.id)) byId.set(item.id, { index: i, item });
  }
  arrayIndexCache.set(items, { length: items.length, byId });
  return byId.get(id)?.item;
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
