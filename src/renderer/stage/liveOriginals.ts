/** Only live renderer owners participate. A preview must first obtain its
 * own verified bytes; historical readers, scaled URLs, thumbnails and
 * one-use protocol tickets can never look up a decode by a guessed digest. */
interface LiveImage {
  image: HTMLImageElement;
  source: string;
  loaded: boolean;
  owners: number;
  listeners: Set<(ok: boolean) => void>;
  revoke?: () => void;
}
const active = new Map<string, LiveImage>();
const verified = new Map<string, string>();

function identity(root: string, projectId: string, assetId: string, sha256: string) {
  return JSON.stringify([root, projectId, assetId, sha256]);
}

export function registerPreviewOriginal(url: string, root: string, projectId: string, assetId: string, sha256: string) {
  if (url.startsWith('blob:') && !assetId.includes('#frame:')) verified.set(url, identity(root, projectId, assetId, sha256));
}

export function releasePreviewOriginal(url: string, revoke: (url: string) => void) {
  const key = verified.get(url);
  verified.delete(url);
  const entry = key && active.get(key);
  if (entry && entry.source === url && !entry.loaded) entry.revoke = () => revoke(url);
  else revoke(url);
}

function release(key: string, entry: LiveImage) {
  if (--entry.owners !== 0) return;
  if (active.get(key) === entry) active.delete(key);
  if (!entry.loaded) {
    entry.image.onload = entry.image.onerror = null;
    entry.image.src = '';
    entry.revoke?.();
  }
}

/** Canvas protocol authorization includes consuming the ticket. Only
 * publish the resulting image after successful completion, never the ticket. */
export function offerCanvasOriginal(root: string, projectId: string, assetId: string, sha256: string, image: HTMLImageElement) {
  const key = identity(root, projectId, assetId, sha256);
  if (active.has(key) || assetId.includes('#frame:')) return;
  const entry: LiveImage = { image, source: '', loaded: true, owners: 1, listeners: new Set() };
  active.set(key, entry);
  return () => release(key, entry);
}

export function acquirePreviewOriginal(url: string, create: () => HTMLImageElement) {
  const key = verified.get(url);
  if (!key) return;
  const previous = active.get(key);
  const entry: LiveImage = previous ?? { image: create(), source: url, loaded: false, owners: 0, listeners: new Set() };
  const image = entry.image;
  entry.owners++;
  active.set(key, entry);
  let listener: ((ok: boolean) => void) | undefined;
  return {
    image, reused: !!previous,
    start(notify: (ok: boolean) => void) {
      if (entry.loaded) return notify(true);
      listener = notify;
      entry.listeners.add(listener);
      if (previous) return;
      const finish = (ok: boolean) => {
        image.onload = image.onerror = null;
        entry.loaded = ok;
        if (!ok && active.get(key) === entry) active.delete(key);
        const revoke = entry.revoke;
        entry.revoke = undefined;
        revoke?.();
        for (const callback of [...entry.listeners]) callback(ok);
        entry.listeners.clear();
      };
      image.onload = () => finish(true);
      image.onerror = () => finish(false);
      image.src = url;
    },
    release() {
      if (listener) entry.listeners.delete(listener);
      release(key, entry);
    },
  };
}
