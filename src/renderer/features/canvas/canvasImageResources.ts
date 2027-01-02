import { offerCanvasOriginal } from '../../stage/liveOriginals';
import type { AssetCanvasImageReadResponse, AssetCanvasImageSourceChanges } from '../../../shared/asset-canvas-image-api';

export interface CanvasImageAssetSource {
  id: string;
  sha256?: string;
}

/** Runtime identity for one decoded version of one Canvas asset. */
export function canvasImageResourceKey(
  assetId: string,
  sourceKey: string,
): string {
  return `${assetId}\u0000${sourceKey}`;
}

/** A retained layer pins the exact decoded version, even after a same-id replacement. */
export function canvasImageForSource(
  assetId: string,
  sourceKey: string | undefined,
  current: ReadonlyMap<string, HTMLImageElement> | undefined,
  versions: ReadonlyMap<string, HTMLImageElement> | undefined,
): HTMLImageElement | undefined {
  return sourceKey
    ? versions?.get(canvasImageResourceKey(assetId, sourceKey))
    : current?.get(assetId);
}

const cachedSvgTextByResourceKey = new Map<string, string>();
const cachedSvgTextByAssetId = new Map<string, string>();

/** Returns decoded SVG markup cached for a loaded `image/svg+xml` Canvas asset. */
export function getCachedFlaSvgAssetText(
  assetId: string,
  sha256?: string,
): string | undefined {
  if (sha256) {
    const exact = cachedSvgTextByResourceKey.get(
      canvasImageResourceKey(assetId, sha256),
    );
    if (exact !== undefined) return exact;
  }
  return cachedSvgTextByAssetId.get(assetId);
}

export interface CanvasImageState {
  images: ReadonlyMap<string, HTMLImageElement>;
  sourceKeys: ReadonlyMap<string, string>;
  /** Decoded SVG markup for loaded `image/svg+xml` assets, keyed by assetId. */
  svgTexts?: ReadonlyMap<string, string>;
  /** All decoded current and explicitly retained continuity resources. */
  imagesByResourceKey: ReadonlyMap<string, HTMLImageElement>;
  readyResourceKeys: ReadonlySet<string>;
  missing: ReadonlySet<string>;
}

export const EMPTY_CANVAS_IMAGE_STATE: CanvasImageState = {
  images: new Map(),
  sourceKeys: new Map(),
  svgTexts: new Map(),
  imagesByResourceKey: new Map(),
  readyResourceKeys: new Set(),
  missing: new Set(),
};

interface CanvasImageResource {
  releaseOriginal?: () => void;
  assetId: string;
  image: HTMLImageElement;
  svgText?: string;
  objectUrl: string;
  sourceKey: string;
  loaded: boolean;
  disposed: boolean;
}

const svgTextDecoder = new TextDecoder('utf-8');

interface PendingCanvasImageResource {
  token: number;
  assetId: string;
  sourceKey: string;
  resource?: CanvasImageResource;
}

export interface CanvasImageResourceSessionOptions {
  readCanvasImage?: (request: {
    projectRoot: string;
    assetId: string;
    sha256: string;
  }) => Promise<AssetCanvasImageReadResponse>;
  createImage?: () => HTMLImageElement;
  createObjectUrl?: (blob: Blob) => string;
  revokeObjectUrl?: (url: string) => void;
}

export interface CanvasImageReconcileInput {
  projectId?: string;
  contextKey: string | null;
  projectRoot: string | null;
  assets: readonly CanvasImageAssetSource[];
  /**
   * Runtime-only resources used by a previous complete visual. They remain
   * desired until the replacement visual commits; they are never Project data.
   */
  retainedAssets?: readonly CanvasImageAssetSource[];
}

type DisplayImage = { ok: true; status: 'ready'; url: string };

async function defaultReadCanvasImage(request: {
  projectRoot: string;
  assetId: string;
  sha256: string;
}): Promise<AssetCanvasImageReadResponse | DisplayImage> {
  const assets = window.pandaStage.assets;
  // A sampled video frame has a composite id, not a still-image UUID.
  if (!assets.displayImage || request.assetId.includes('#frame:')) return assets.readCanvasImage(request);
  const display = await assets.displayImage({ ...request, purpose: 'canvas' });
  if (display.status === 'stale') throw Error('Canvas image source changed.');
  if (display.status === 'ready') return { ok: true, status: 'ready', url: display.url };
  return assets.readCanvasImage(request);
}

/**
 * Owns decoded editor Canvas images across Project revisions. Reconciliation is
 * keyed by project context plus asset id/hash, so transform-only snapshots do
 * not restart image reads or decodes. A retained source is a second, explicit
 * runtime version in the same session rather than a second global image cache.
 */
export class CanvasImageResourceSession {
  private readonly readCanvasImage: typeof defaultReadCanvasImage;
  private readonly createImage: () => HTMLImageElement;
  private readonly createObjectUrl: (blob: Blob) => string;
  private readonly revokeObjectUrl: (url: string) => void;
  private readonly resources = new Map<string, CanvasImageResource>();
  private readonly pending = new Map<string, PendingCanvasImageResource>();
  private readonly missing = new Set<string>();
  private desiredSources = new Map<string, CanvasImageAssetSource>();
  private currentSources = new Map<string, string | null>();
  private contextKey: string | null = null;
  private projectId?: string;
  private projectRoot: string | null = null;
  private listener: ((state: CanvasImageState) => void) | null = null;
  private nextToken = 0;
  private disposed = false;

  constructor(options: CanvasImageResourceSessionOptions = {}) {
    this.readCanvasImage = options.readCanvasImage ?? defaultReadCanvasImage;
    this.createImage = options.createImage ?? (() => new window.Image());
    this.createObjectUrl =
      options.createObjectUrl ?? ((blob) => URL.createObjectURL(blob));
    this.revokeObjectUrl =
      options.revokeObjectUrl ?? ((url) => URL.revokeObjectURL(url));
  }

  reconcile(
    input: CanvasImageReconcileInput,
    listener: (state: CanvasImageState) => void,
  ): void {
    if (this.disposed) return;
    this.listener = listener;
    this.projectRoot = input.projectRoot;
    this.projectId = input.projectId;

    let stateChanged = false;
    if (input.contextKey !== this.contextKey) {
      this.releaseAll();
      this.contextKey = input.contextKey;
      stateChanged = true;
    }

    const previousSources = this.currentSources;
    const currentSources = new Map<string, string | null>();
    for (const asset of input.assets) {
      currentSources.set(asset.id, asset.sha256 ?? null);
    }
    const desiredSources = new Map<string, CanvasImageAssetSource>();
    for (const asset of [
      ...input.assets,
      ...(input.retainedAssets ?? []),
    ]) {
      if (!asset.sha256) continue;
      desiredSources.set(
        canvasImageResourceKey(asset.id, asset.sha256),
        asset,
      );
    }
    const currentSourceChanged =
      previousSources.size !== currentSources.size ||
      [...currentSources].some(
        ([assetId, sourceKey]) =>
          previousSources.get(assetId) !== sourceKey,
      );
    this.currentSources = currentSources;
    this.desiredSources = desiredSources;

    for (const resourceKey of [
      ...new Set([
        ...this.resources.keys(),
        ...this.pending.keys(),
      ]),
    ]) {
      if (desiredSources.has(resourceKey)) continue;
      const resource = this.resources.get(resourceKey);
      // Preserve a loaded previous source while its replacement is pending;
      // the current image snapshot has historically exposed this safe visual.
      // Explicit continuity sources are already in desiredSources and remain
      // available even after a hard failure.
      const currentSourceKey = resource
        ? this.currentSources.get(resource.assetId)
        : undefined;
      const currentResource =
        resource && currentSourceKey
          ? this.resources.get(
              canvasImageResourceKey(resource.assetId, currentSourceKey),
            )
          : undefined;
      const replacementPending = Boolean(
        resource?.loaded &&
          currentSourceKey &&
          currentSourceKey !== resource.sourceKey &&
          !this.missing.has(resource.assetId) &&
          !currentResource?.loaded,
      );
      if (
        resource?.loaded &&
        replacementPending
      ) {
        continue;
      }
      stateChanged = this.cancelPending(resourceKey) || stateChanged;
      stateChanged = this.releaseActive(resourceKey) || stateChanged;
    }
    for (const assetId of [...this.missing]) {
      if (currentSources.has(assetId)) continue;
      this.missing.delete(assetId);
      stateChanged = true;
    }

    for (const asset of input.assets) {
      const sourceKey = asset.sha256;
      if (!sourceKey || !input.contextKey || !input.projectRoot) {
        if (!this.missing.has(asset.id)) {
          this.missing.add(asset.id);
          stateChanged = true;
        }
        continue;
      }

      // A definitive failure belongs to this exact source version. A new
      // hash/context is a fresh pending read; the same failed source must not
      // be silently downgraded to pending by a continuity-only reconcile.
      if (previousSources.get(asset.id) !== sourceKey) {
        stateChanged = this.missing.delete(asset.id) || stateChanged;
      }
      if (this.missing.has(asset.id)) continue;

      stateChanged =
        this.ensureResource(input.projectRoot, asset.id, sourceKey) ||
        stateChanged;
    }

    if (input.contextKey && input.projectRoot) {
      for (const asset of input.retainedAssets ?? []) {
        if (!asset.sha256) continue;
        stateChanged =
          this.ensureResource(input.projectRoot, asset.id, asset.sha256) ||
          stateChanged;
      }
    }

    stateChanged = currentSourceChanged || stateChanged;
    if (stateChanged) this.emit();
  }

  /** Discard only exact stale decoded keys; the retry still checks the Project hash. */
  invalidateSourceChanges(changes: AssetCanvasImageSourceChanges): void {
    if (this.disposed || !this.contextKey || !this.projectRoot) return;
    let stateChanged = false;
    for (const { projectRoot, assetId, sha256 } of changes) {
      if (this.projectRoot !== projectRoot) continue;
      const key = canvasImageResourceKey(assetId, sha256);
      if (!this.desiredSources.has(key)) continue;
      const discardedSvg = cachedSvgTextByResourceKey.get(key);
      cachedSvgTextByResourceKey.delete(key);
      if (discardedSvg !== undefined && cachedSvgTextByAssetId.get(assetId) === discardedSvg) {
        cachedSvgTextByAssetId.delete(assetId);
      }
      stateChanged = this.cancelPending(key) || stateChanged;
      stateChanged = this.releaseActive(key) || stateChanged;
      if (this.currentSources.get(assetId) === sha256) {
        stateChanged = this.missing.delete(assetId) || stateChanged;
      }
      stateChanged = this.ensureResource(projectRoot, assetId, sha256) || stateChanged;
    }
    if (stateChanged) this.emit();
  }

  retryMissing(
    contextKey: string,
    projectRoot: string,
    assetIds: ReadonlySet<string>,
  ): void {
    if (this.disposed || this.contextKey !== contextKey) return;
    for (const assetId of this.missing) {
      const hash = this.currentSources.get(assetId);
      if (hash && assetIds.has(assetId)) {
        this.ensureResource(projectRoot, assetId, hash);
      }
    }
  }

  getSnapshot(): CanvasImageState {
    const images = new Map<string, HTMLImageElement>();
    const sourceKeys = new Map<string, string>();
    const svgTexts = new Map<string, string>();
    const imagesByResourceKey = new Map<string, HTMLImageElement>();
    const readyResourceKeys = new Set<string>();
    for (const [resourceKey, resource] of this.resources) {
      if (!resource.loaded || resource.disposed) continue;
      imagesByResourceKey.set(resourceKey, resource.image);
      readyResourceKeys.add(resourceKey);
      if (
        this.currentSources.get(resource.assetId) === resource.sourceKey ||
        !images.has(resource.assetId)
      ) {
        images.set(resource.assetId, resource.image);
        sourceKeys.set(resource.assetId, resource.sourceKey);
        if (resource.svgText !== undefined) {
          svgTexts.set(resource.assetId, resource.svgText);
        } else {
          svgTexts.delete(resource.assetId);
        }
      }
    }
    return {
      images,
      sourceKeys,
      svgTexts,
      imagesByResourceKey,
      readyResourceKeys,
      missing: new Set(
        [...this.missing].filter((assetId) =>
          this.currentSources.has(assetId),
        ),
      ),
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.listener = null;
    this.desiredSources.clear();
    this.releaseAll();
  }

  private ensureResource(
    projectRoot: string,
    assetId: string,
    sourceKey: string,
  ): boolean {
    const resourceKey = canvasImageResourceKey(assetId, sourceKey);
    const active = this.resources.get(resourceKey);
    if (active && !active.disposed) return false;
    const pending = this.pending.get(resourceKey);
    if (pending?.sourceKey === sourceKey) return false;
    this.cancelPending(resourceKey);
    const token = ++this.nextToken;
    this.pending.set(resourceKey, { token, assetId, sourceKey });

    void Promise.resolve()
      .then(() =>
        this.readCanvasImage({
          projectRoot,
          assetId,
          sha256: sourceKey,
        }),
      )
      .then((response) => {
        if (!this.isCurrent(resourceKey, assetId, sourceKey, token)) return;
        if (!response.ok || response.status !== 'ready') {
          this.failCurrentLoad(resourceKey, assetId, sourceKey, token);
          return;
        }

        let objectUrl: string;
        try {
          objectUrl = 'url' in response ? response.url : this.createObjectUrl(
            new Blob([response.bytes], { type: response.mimeType }),
          );
        } catch {
          this.failCurrentLoad(resourceKey, assetId, sourceKey, token);
          return;
        }
        if (!this.isCurrent(resourceKey, assetId, sourceKey, token)) {
          if (!('url' in response)) this.revokeObjectUrl(objectUrl);
          return;
        }

        let image: HTMLImageElement;
        try {
          image = this.createImage();
        } catch {
          if (!('url' in response)) this.revokeObjectUrl(objectUrl);
          this.failCurrentLoad(resourceKey, assetId, sourceKey, token);
          return;
        }
        const decodedSvgText =
          !('url' in response) && response.mimeType === 'image/svg+xml'
            ? svgTextDecoder.decode(response.bytes)
            : undefined;
        if (decodedSvgText !== undefined) {
          cachedSvgTextByResourceKey.set(resourceKey, decodedSvgText);
          cachedSvgTextByAssetId.set(assetId, decodedSvgText);
        }
        const resource: CanvasImageResource = {
          assetId,
          image,
          ...(decodedSvgText !== undefined ? { svgText: decodedSvgText } : {}),
          objectUrl,
          sourceKey,
          loaded: false,
          disposed: false,
        };
        const pending = this.pending.get(resourceKey);
        if (!pending || pending.token !== token) {
          this.disposeResource(resource);
          return;
        }
        pending.resource = resource;

        image.onload = () => {
          resource.loaded = true;
          if (!this.isCurrent(resourceKey, assetId, sourceKey, token)) {
            this.disposeResource(resource);
            return;
          }
          image.onload = null;
          image.onerror = null;
          this.pending.delete(resourceKey);
          if (this.projectId && this.readCanvasImage === defaultReadCanvasImage) {
            resource.releaseOriginal = offerCanvasOriginal(projectRoot, this.projectId, assetId, sourceKey, image);
          }
          this.resources.set(resourceKey, resource);
          this.releaseSupersededResources(assetId, sourceKey);
          if (this.currentSources.get(assetId) === sourceKey) {
            this.missing.delete(assetId);
          }
          this.emit();
        };
        image.onerror = () => {
          if (!this.isCurrent(resourceKey, assetId, sourceKey, token)) {
            this.disposeResource(resource);
            return;
          }
          this.pending.delete(resourceKey);
          this.disposeResource(resource);
          this.releaseActive(resourceKey);
          if (this.currentSources.get(assetId) === sourceKey) {
            this.releaseSupersededResources(assetId, sourceKey);
            this.missing.add(assetId);
          }
          this.emit();
        };
        if ('url' in response) image.crossOrigin = 'anonymous';
        image.src = objectUrl;
      })
      .catch(() => {
        this.failCurrentLoad(resourceKey, assetId, sourceKey, token);
      });
    return true;
  }

  private failCurrentLoad(
    resourceKey: string,
    assetId: string,
    sourceKey: string,
    token: number,
  ): void {
    if (!this.isCurrent(resourceKey, assetId, sourceKey, token)) return;
    const pending = this.pending.get(resourceKey);
    this.pending.delete(resourceKey);
    if (pending?.resource) this.disposeResource(pending.resource);
    this.releaseActive(resourceKey);
    if (this.currentSources.get(assetId) === sourceKey) {
      this.releaseSupersededResources(assetId, sourceKey);
      this.missing.add(assetId);
    }
    this.emit();
  }

  private isCurrent(
    resourceKey: string,
    assetId: string,
    sourceKey: string,
    token: number,
  ): boolean {
    if (
      this.disposed ||
      this.desiredSources.get(resourceKey)?.id !== assetId ||
      this.desiredSources.get(resourceKey)?.sha256 !== sourceKey
    ) {
      return false;
    }
    const pending = this.pending.get(resourceKey);
    return pending?.token === token && pending.sourceKey === sourceKey;
  }

  private cancelPending(resourceKey: string): boolean {
    const pending = this.pending.get(resourceKey);
    if (!pending) return false;
    this.pending.delete(resourceKey);
    if (pending.resource) this.disposeResource(pending.resource);
    return true;
  }

  private releaseActive(resourceKey: string): boolean {
    const resource = this.resources.get(resourceKey);
    if (!resource) return false;
    this.resources.delete(resourceKey);
    this.disposeResource(resource);
    return true;
  }

  private releaseSupersededResources(
    assetId: string,
    currentSourceKey: string,
  ): void {
    for (const [resourceKey, resource] of this.resources) {
      if (
        resource.assetId !== assetId ||
        resource.sourceKey === currentSourceKey ||
        this.desiredSources.has(resourceKey)
      ) {
        continue;
      }
      this.releaseActive(resourceKey);
    }
  }

  private releaseAll(): void {
    for (const resourceKey of [...this.pending.keys()]) {
      this.cancelPending(resourceKey);
    }
    for (const resourceKey of [...this.resources.keys()]) {
      this.releaseActive(resourceKey);
    }
    this.missing.clear();
  }

  private disposeResource(resource: CanvasImageResource): void {
    if (resource.disposed) return;
    resource.disposed = true;
    resource.releaseOriginal?.();
    resource.image.onload = null;
    resource.image.onerror = null;
    if (!resource.loaded) resource.image.src = '';
    if (!resource.objectUrl.startsWith('panda-asset:')) this.revokeObjectUrl(resource.objectUrl);
  }

  private emit(): void {
    this.listener?.(this.getSnapshot());
  }
}
