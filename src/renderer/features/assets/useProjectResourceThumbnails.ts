import { useEffect, useMemo, useState, type RefObject } from 'react';
import type { ProjectResourceImportOption } from '../../../shared/project-resource-import-api';

const CACHE_LIMIT = 48;
type SourceThumbnail = { url: string; dependency: boolean };

export function thumbnailCanvas(bitmap: ImageBitmap, maxEdge: number) {
  const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const context = canvas.getContext('2d');
  if (!context) return null;
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return canvas;
}

async function shrinkPreview(bytes: Uint8Array, mimeType: string): Promise<Blob | null> {
  const source = new Blob([new Uint8Array(bytes)], { type: mimeType });
  try {
    const bitmap = await createImageBitmap(source);
    try {
      if (Math.max(bitmap.width, bitmap.height) <= 160 && source.size <= 160 * 160 * 4) return source;
      const canvas = thumbnailCanvas(bitmap, 160);
      if (!canvas) return null;
      return await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'));
    } finally {
      bitmap.close();
    }
  } catch {
    // Some browser-native SVGs have no intrinsic bitmap size. Keep only a
    // small source image fallback; don't cache full-size originals.
    return source.size <= 160 * 160 * 4 ? source : null;
  }
}

export function useProjectResourceThumbnails(input: {
  grid: RefObject<HTMLUListElement | null>;
  items: readonly ProjectResourceImportOption[];
  projectRoot: string;
  scope: string;
  sourceToken: string;
  enabled: boolean;
}): ReadonlyMap<string, SourceThumbnail> {
  const { grid, items, projectRoot, scope, sourceToken, enabled } = input;
  const [cache] = useState(() => new Map<string, SourceThumbnail | null>());
  const [thumbnails, setThumbnails] = useState<{ scope: string; items: ReadonlyMap<string, SourceThumbnail> }>();
  const byKey = useMemo(() => new Map(items.map(item => [`${item.kind}:${item.id}`, item])), [items]);

  useEffect(() => () => {
    for (const item of cache.values()) if (item) URL.revokeObjectURL(item.url);
    cache.clear();
  }, [cache, scope]);

  useEffect(() => {
    const root = grid.current;
    const api = window.pandaStage.projectResourceImport;
    if (!root || !enabled || !api?.readVisual || typeof IntersectionObserver === 'undefined') return;
    let disposed = false;
    let loading = false;
    const visible = new Set<string>();

    async function loadVisible(): Promise<void> {
      if (loading || disposed) return;
      loading = true;
      try {
        while (!disposed) {
          // Constrain the working set below the cache size, even if unusually
          // many cards intersect. No offscreen request is queued for later.
          const key = [...visible].slice(0, 32).find(id => !cache.has(id));
          const item = key ? byKey.get(key) : undefined;
          if (!key || !item) break;
          const response = await api.readVisual({ projectRoot, sourceToken, resource: { id: item.id, kind: item.kind } })
            .catch(() => null);
          if (disposed) break;
          if (!visible.has(key)) continue;
          const image = response?.ok ? await shrinkPreview(response.bytes, response.mimeType) : null;
          if (disposed) break;
          if (!visible.has(key)) continue;
          const thumbnail = image ? {
            url: URL.createObjectURL(image),
            dependency: response?.ok === true && response.visual === 'dependency',
          } : null;
          if (cache.size >= CACHE_LIMIT) {
            const evicted = [...cache.keys()].find(id => !visible.has(id)) ?? cache.keys().next().value;
            if (evicted) {
              const previous = cache.get(evicted);
              if (previous) URL.revokeObjectURL(previous.url);
              cache.delete(evicted);
            }
          }
          cache.set(key, thumbnail);
          setThumbnails({ scope, items: new Map([...cache].filter(
            (entry): entry is [string, SourceThumbnail] => entry[1] !== null,
          )) });
        }
      } finally {
        loading = false;
      }
    }

    const observer = new IntersectionObserver(observations => {
      for (const observation of observations) {
        const key = observation.target.getAttribute('data-resource-thumbnail');
        if (!key || !byKey.has(key)) continue;
        if (observation.isIntersecting) visible.add(key);
        else visible.delete(key);
      }
      void loadVisible();
    }, { root, rootMargin: '72px 0px' });
    root.querySelectorAll('[data-resource-thumbnail]').forEach(card => observer.observe(card));
    return () => { disposed = true; observer.disconnect(); };
  }, [byKey, cache, enabled, grid, projectRoot, scope, sourceToken]);

  return enabled && thumbnails?.scope === scope ? thumbnails.items : EMPTY_THUMBNAILS;
}

const EMPTY_THUMBNAILS = new Map<string, SourceThumbnail>();
