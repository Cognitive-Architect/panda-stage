import { registerPreviewOriginal, releasePreviewOriginal } from '../stage/liveOriginals';
import { useEffect, useLayoutEffect, useState } from 'react';
import type { Project } from '../../domain';
import type { AssetCanvasImageReadResponse, AssetCanvasImageSourceChanges } from '../../shared/asset-canvas-image-api';
import { parseFlaVideoFrameAssetKey } from '../../shared/fla-video-clock';
import type { StageAssetUrlMap } from '../../shared/stage/render-model';

export type ProductPreviewAssetLoadStatus =
  | 'loading'
  | 'ready'
  | 'degraded'
  | 'error';

export interface ProductPreviewImageFallbackRule {
  sourceAssetId: string;
  fallbackAssetId: string;
  fallbackAssetIds?: readonly string[];
}

export interface ProductPreviewImageScope {
  /** Resources required by the exact current visual. */
  requiredAssetIds: readonly string[];
  /** Resources that can replace a failed face image. */
  fallbackAssetIds?: readonly string[];
  /** Upcoming animation frames; these outrank other optional candidates. */
  recentAnimationAssetIds?: readonly string[];
  /** Bounded warmup resources for other times/states. */
  candidateAssetIds?: readonly string[];
  /** Already visited or upcoming frames in active loops, retained without eager reads. */
  retainedAnimationAssetIds?: readonly string[];
  mouthFallbacks?: readonly ProductPreviewImageFallbackRule[];
  expressionFallbacks?: readonly {
    sourceAssetId: string;
    fallbackAssetIds: readonly string[];
  }[];
}

export type ProductPreviewImageScopeInput =
  | readonly string[]
  | ProductPreviewImageScope;

export interface ProductPreviewAssetLoadState {
  status: ProductPreviewAssetLoadStatus;
  urls: StageAssetUrlMap;
  missingCount: number;
  /** Failed active face sources with a usable fallback. */
  degradedAssetIds?: readonly string[];
  /** Required current resources that have no contract-valid fallback. */
  fatalAssetIds?: readonly string[];
  /** Candidate failures retained as advisory state, never current-fatal alone. */
  optionalFailedAssetIds?: readonly string[];
}

export const INITIAL_PRODUCT_PREVIEW_ASSET_STATE: ProductPreviewAssetLoadState = {
  status: 'loading',
  urls: {},
  missingCount: 0,
};

/** Current requirements can use all three reads; optional work is limited to two. */
export const MAX_CONCURRENT_PREVIEW_IMAGE_READS = 3;
export const MAX_OPTIONAL_PREVIEW_IMAGE_READS = 2;
/** Keep a second next-shot byte read from occupying a current-frame read slot. */
export const MAX_NEXT_SHOT_PREVIEW_IMAGE_READS = 1;
/** Caps queued speculative work; exact current requirements are never dropped. */
export const MAX_QUEUED_OPTIONAL_PREVIEW_IMAGES = 64;
export const MAX_ACTIVE_PREVIEW_CANDIDATE_CACHE = 16;
export const MAX_NEXT_PREVIEW_IMAGE_CACHE = 8;
/** Idle optional originals are bounded by unique content entries and source bytes. */
const MAX_RETAINED_PREVIEW_CANDIDATE_ENTRIES = 64;
export const MAX_RETAINED_PREVIEW_CANDIDATE_BYTES = 64 * 1024 * 1024;

export interface ProductPreviewImageSessionDiagnostics {
  readRequests: number;
  cacheHits: number;
  queuePeak: number;
  inFlightPeak: number;
  droppedOptionalQueueEntries: number;
  queuedOptionalCount: number;
  inFlightCount: number;
  optionalInFlightCount: number;
  readyCacheEntries: number;
  readyCacheBytes: number;
}

export interface ProductPreviewImageSessionOptions {
  readCanvasImage?: (request: {
    projectRoot: string;
    assetId: string;
    sha256: string;
  }) => Promise<AssetCanvasImageReadResponse>;
  createObjectUrl?: (blob: Blob) => string;
  revokeObjectUrl?: (url: string) => void;
}

interface PreviewImageDescriptor {
  projectId: string;
  assetId: string;
  key: string;
  sha256: string;
}

interface PreviewImageEntry {
  descriptor: PreviewImageDescriptor;
  projectRoot: string;
  promise: Promise<void>;
  resolve: () => void;
  status: 'queued' | 'loading' | 'ready' | 'error';
  failureKind: 'optional' | 'required' | null;
  requiredRetryAttempted: boolean;
  priority: PreviewImagePriority;
  sequence: number;
  lastUsed: number;
  startedAsOptional: boolean;
  discardResult: boolean;
  sourceInvalidated?: true;
  byteLength: number;
  url?: string;
}

type PreviewImagePriority = 0 | 1 | 2 | 3;

interface NormalizedImageScope {
  requiredAssetIds: string[];
  fallbackAssetIds: string[];
  recentAnimationAssetIds: string[];
  candidateAssetIds: string[];
  retainedAnimationAssetIds: string[];
  fallbackRules: { sourceAssetId: string; fallbackAssetIds: readonly string[] }[];
  structured: boolean;
}

function unique(ids: readonly string[]): string[] {
  return [...new Set(ids)];
}

function normalizeScope(
  scope: ProductPreviewImageScopeInput,
): NormalizedImageScope {
  if (Array.isArray(scope)) {
    return {
      requiredAssetIds: unique(scope),
      fallbackAssetIds: [],
      recentAnimationAssetIds: [],
      candidateAssetIds: [],
      retainedAnimationAssetIds: [],
      fallbackRules: [],
      structured: false,
    };
  }
  const structuredScope = scope as ProductPreviewImageScope;
  const requiredAssetIds = unique(structuredScope.requiredAssetIds);
  const fallbackAssetIds = unique(structuredScope.fallbackAssetIds ?? []).filter(
    (assetId) => !requiredAssetIds.includes(assetId),
  );
  const candidateAssetIds = unique(structuredScope.candidateAssetIds ?? []).filter(
    (assetId) =>
      !requiredAssetIds.includes(assetId) && !fallbackAssetIds.includes(assetId),
  );
  const recentAnimationAssetIds = unique(
    structuredScope.recentAnimationAssetIds ?? [],
  ).filter(
    (assetId) =>
      candidateAssetIds.includes(assetId) &&
      !requiredAssetIds.includes(assetId) &&
      !fallbackAssetIds.includes(assetId),
  );
  return {
    requiredAssetIds,
    fallbackAssetIds,
    recentAnimationAssetIds,
    candidateAssetIds,
    retainedAnimationAssetIds: unique(
      structuredScope.retainedAnimationAssetIds ?? [],
    ),
    fallbackRules: [
      ...(structuredScope.mouthFallbacks ?? []).map((rule) => ({
        sourceAssetId: rule.sourceAssetId,
        fallbackAssetIds: rule.fallbackAssetIds ?? [rule.fallbackAssetId],
      })),
      ...(structuredScope.expressionFallbacks ?? []),
    ],
    structured: true,
  };
}

function allScopeAssetIds(scope: NormalizedImageScope): string[] {
  return unique([
    ...scope.requiredAssetIds,
    ...scope.fallbackAssetIds,
    ...scope.candidateAssetIds,
  ]);
}

function defaultReadCanvasImage(request: {
  projectRoot: string;
  assetId: string;
  sha256: string;
}): Promise<AssetCanvasImageReadResponse> {
  return window.pandaStage.assets.readCanvasImage(request);
}

function previewImageSourceKey(projectRoot: string, assetId: string, sha256: string): string {
  return `${projectRoot}\u0000${assetId}\u0000${sha256}`;
}

function describeImages(
  projectRoot: string,
  project: Project,
  assetIds: readonly string[],
): { descriptors: PreviewImageDescriptor[]; invalidCount: number } {
  const descriptors: PreviewImageDescriptor[] = [];
  const seen = new Set<string>();
  let invalidCount = 0;

  for (const assetId of assetIds) {
    if (seen.has(assetId)) continue;
    seen.add(assetId);
    const videoFrame = parseFlaVideoFrameAssetKey(assetId);
    if (videoFrame) {
      const videoAsset = project.assets.find(
        (candidate) => candidate.id === videoFrame.assetId && candidate.kind === 'video',
      );
      if (!videoAsset || !videoAsset.sha256) {
        invalidCount += 1;
        continue;
      }
      descriptors.push({
        projectId: project.id,
        assetId,
        key: previewImageSourceKey(projectRoot, assetId, videoAsset.sha256),
        sha256: videoAsset.sha256,
      });
      continue;
    }
    const asset = project.assets.find((candidate) => candidate.id === assetId);
    if (!asset || asset.kind !== 'image' || !asset.sha256) {
      invalidCount += 1;
      continue;
    }
    descriptors.push({
      projectId: project.id,
      assetId,
      key: previewImageSourceKey(projectRoot, assetId, asset.sha256),
      sha256: asset.sha256,
    });
  }

  return { descriptors, invalidCount };
}

/**
 * Owns the bounded-original URLs used by one mounted Preview.
 *
 * The retained scope is deliberately local: exact current resources, active
 * loop frames within the existing byte/entry budgets, a small recent candidate
 * window, a few next-shot resources, and the previous exact resources while a
 * new frame is still loading.
 */
export class ProductPreviewImageSession {
  private readonly readCanvasImage: NonNullable<
    ProductPreviewImageSessionOptions['readCanvasImage']
  >;
  private readonly createObjectUrl: (blob: Blob) => string;
  private readonly revokeObjectUrl: (url: string) => void;
  private readonly entries = new Map<string, PreviewImageEntry>();
  private readonly inFlight = new Map<string, PreviewImageEntry>();
  private currentKeepKeys = new Set<string>();
  private committedKeepKeys = new Set<string>();
  private nextSequence = 0;
  private readRequests = 0;
  private cacheHits = 0;
  private queuePeak = 0;
  private inFlightPeak = 0;
  private droppedOptionalQueueEntries = 0;
  private disposed = false;

  constructor(options: ProductPreviewImageSessionOptions = {}) {
    this.readCanvasImage = options.readCanvasImage ?? defaultReadCanvasImage;
    this.createObjectUrl =
      options.createObjectUrl ?? ((blob) => URL.createObjectURL(blob));
    this.revokeObjectUrl =
      options.revokeObjectUrl ?? ((url) => URL.revokeObjectURL(url));
  }

  getDiagnostics(): ProductPreviewImageSessionDiagnostics {
    const optionalQueued = [...this.entries.values()].filter(
      (entry) => entry.status === 'queued' && entry.priority > 0,
    ).length;
    const readyEntries = [...this.entries.values()].filter(
      (entry) => entry.status === 'ready' && entry.url,
    );
    return {
      readRequests: this.readRequests,
      cacheHits: this.cacheHits,
      queuePeak: this.queuePeak,
      inFlightPeak: this.inFlightPeak,
      droppedOptionalQueueEntries: this.droppedOptionalQueueEntries,
      queuedOptionalCount: optionalQueued,
      inFlightCount: this.inFlight.size,
      optionalInFlightCount: [...this.inFlight.values()].filter(
        (entry) => entry.startedAsOptional,
      ).length,
      readyCacheEntries: readyEntries.length,
      readyCacheBytes: readyEntries.reduce(
        (total, entry) => total + entry.byteLength,
        0,
      ),
    };
  }

  private ensureEntry(
    projectRoot: string,
    descriptor: PreviewImageDescriptor,
    priority: PreviewImagePriority,
  ): PreviewImageEntry | null {
    const inFlight = this.inFlight.get(descriptor.key);
    const existing = this.entries.get(descriptor.key) ?? (inFlight?.sourceInvalidated ? undefined : inFlight);
    if (existing) {
      const retryOptionalFailureAsRequired =
        priority === 0 &&
        existing.status === 'error' &&
        existing.failureKind === 'optional' &&
        !existing.requiredRetryAttempted;
      this.entries.set(descriptor.key, existing);
      existing.descriptor = descriptor;
      existing.projectRoot = projectRoot;
      existing.priority = priority;
      existing.lastUsed = ++this.nextSequence;
      existing.discardResult = false;
      if (retryOptionalFailureAsRequired) {
        existing.requiredRetryAttempted = true;
        existing.failureKind = null;
        existing.status = 'queued';
        existing.startedAsOptional = false;
        existing.sequence = this.nextSequence;
        let resolve!: () => void;
        existing.promise = new Promise<void>((onResolve) => {
          resolve = onResolve;
        });
        existing.resolve = resolve;
      } else {
        this.cacheHits += 1;
      }
      this.enforceOptionalQueueLimit();
      this.updateQueuePeak();
      return existing;
    }

    if (priority > 0) {
      const optionalQueued = [...this.entries.values()].filter(
        (entry) => entry.status === 'queued' && entry.priority > 0,
      );
      if (optionalQueued.length >= MAX_QUEUED_OPTIONAL_PREVIEW_IMAGES) {
        const worst = optionalQueued.sort(
          (left, right) =>
            right.priority - left.priority || right.sequence - left.sequence,
        )[0];
        if (!worst || worst.priority <= priority) {
          this.droppedOptionalQueueEntries += 1;
          return null;
        }
        this.cancelQueuedEntry(worst, true);
      }
    }

    let resolve!: () => void;
    const promise = new Promise<void>((onResolve) => {
      resolve = onResolve;
    });
    const entry: PreviewImageEntry = {
      descriptor,
      projectRoot,
      promise,
      resolve,
      status: 'queued',
      failureKind: null,
      requiredRetryAttempted: false,
      priority,
      sequence: ++this.nextSequence,
      lastUsed: this.nextSequence,
      startedAsOptional: false,
      discardResult: false,
      byteLength: 0,
    };
    this.entries.set(descriptor.key, entry);
    this.updateQueuePeak();
    return entry;
  }

  private prune(retainedKeys: ReadonlySet<string>): void {
    for (const [key, entry] of this.entries) {
      if (retainedKeys.has(key)) {
        entry.discardResult = false;
        continue;
      }
      if (entry.status === 'loading' && !this.disposed) {
        entry.discardResult = true;
        continue;
      }
      this.entries.delete(key);
      if (entry.status === 'queued') entry.status = 'error';
      if (entry.url) releasePreviewOriginal(entry.url, this.revokeObjectUrl);
      entry.url = undefined;
      entry.resolve();
    }
  }

  private cancelQueuedEntry(
    entry: PreviewImageEntry,
    countAsDropped: boolean,
  ): void {
    if (entry.status !== 'queued') return;
    for (const [key, candidate] of this.entries) {
      if (candidate !== entry) continue;
      this.entries.delete(key);
      break;
    }
    entry.status = 'error';
    entry.resolve();
    if (countAsDropped) this.droppedOptionalQueueEntries += 1;
  }

  private updateQueuePeak(): void {
    const queued = [...this.entries.values()].filter(
      (entry) => entry.status === 'queued' && entry.priority > 0,
    ).length;
    this.queuePeak = Math.max(this.queuePeak, queued);
  }

  private enforceOptionalQueueLimit(): void {
    const optionalQueued = [...this.entries.values()].filter(
      (entry) => entry.status === 'queued' && entry.priority > 0,
    );
    while (optionalQueued.length > MAX_QUEUED_OPTIONAL_PREVIEW_IMAGES) {
      const worst = optionalQueued.sort(
        (left, right) =>
          right.priority - left.priority || right.sequence - left.sequence,
      )[0];
      if (!worst) return;
      this.cancelQueuedEntry(worst, true);
      optionalQueued.splice(optionalQueued.indexOf(worst), 1);
    }
  }

  private isProtected(key: string): boolean {
    return this.currentKeepKeys.has(key) || this.committedKeepKeys.has(key);
  }

  private cancelStaleQueuedEntries(allowedKeys: ReadonlySet<string>): void {
    for (const [key, entry] of this.entries) {
      if (allowedKeys.has(key)) {
        entry.discardResult = false;
        continue;
      }
      if (entry.status === 'queued') {
        this.cancelQueuedEntry(entry, false);
      } else if (entry.status === 'loading' && !this.isProtected(key)) {
        entry.discardResult = true;
      } else if (entry.status === 'error' && !this.isProtected(key)) {
        this.entries.delete(key);
      }
    }
  }

  private pump(): void {
    if (this.disposed) return;
    while (this.inFlight.size < MAX_CONCURRENT_PREVIEW_IMAGE_READS) {
      const next = [...this.entries.values()]
        .filter((entry) => entry.status === 'queued' && !this.inFlight.has(entry.descriptor.key))
        .sort(
          (left, right) =>
            left.priority - right.priority || left.sequence - right.sequence,
        )[0];
      if (!next) return;
      const optionalInFlight = [...this.inFlight.values()].filter(
        (entry) => entry.startedAsOptional,
      ).length;
      const nextShotInFlight = [...this.inFlight.values()].filter(
        (entry) => entry.startedAsOptional && entry.priority === 3,
      ).length;
      if (
        next.priority > 0 &&
        optionalInFlight >= MAX_OPTIONAL_PREVIEW_IMAGE_READS
      ) {
        return;
      }
      if (
        next.priority === 3 &&
        nextShotInFlight >= MAX_NEXT_SHOT_PREVIEW_IMAGE_READS
      ) {
        return;
      }
      this.startEntry(next.projectRoot, next.descriptor, next);
    }
  }

  private startEntry(
    projectRoot: string,
    descriptor: PreviewImageDescriptor,
    entry: PreviewImageEntry,
  ): void {
    entry.status = 'loading';
    entry.failureKind = null;
    const attemptStartedAsOptional = entry.priority > 0;
    entry.startedAsOptional = attemptStartedAsOptional;
    entry.discardResult = false;
    this.inFlight.set(descriptor.key, entry);
    this.inFlightPeak = Math.max(this.inFlightPeak, this.inFlight.size);

    const canApplyResult = (): boolean =>
      !this.disposed &&
      this.entries.get(descriptor.key) === entry &&
      (!entry.discardResult || this.isProtected(descriptor.key));
    const readImage = (): Promise<AssetCanvasImageReadResponse> => {
      this.readRequests += 1;
      return Promise.resolve().then(() =>
        this.readCanvasImage({
          projectRoot,
          assetId: descriptor.assetId,
          sha256: descriptor.sha256,
        }),
      );
    };
    const failEntry = (): void => {
      if (this.disposed || this.entries.get(descriptor.key) !== entry) return;
      entry.status = 'error';
      entry.failureKind =
        entry.requiredRetryAttempted || !attemptStartedAsOptional
          ? 'required'
          : 'optional';
    };
    const isReadyResponse = (
      response: AssetCanvasImageReadResponse | null,
    ): response is Extract<AssetCanvasImageReadResponse, { status: 'ready' }> =>
      Boolean(response?.ok && response.status === 'ready');

    void (async () => {
      let response = await readImage().catch(() => null);
      if (!canApplyResult()) {
        failEntry();
        return;
      }

      const shouldRetryAsRequired = (): boolean =>
        attemptStartedAsOptional &&
        entry.priority === 0 &&
        this.currentKeepKeys.has(descriptor.key) &&
        !entry.requiredRetryAttempted;

      if (!isReadyResponse(response) && shouldRetryAsRequired()) {
        entry.requiredRetryAttempted = true;
        entry.startedAsOptional = false;
        entry.failureKind = null;
        response = await readImage().catch(() => null);
        if (!canApplyResult()) {
          failEntry();
          return;
        }
      }

      if (!isReadyResponse(response)) {
        failEntry();
        return;
      }

      const objectUrl = this.createObjectUrl(
        new Blob([response.bytes], { type: response.mimeType }),
      );
      if (!canApplyResult()) {
        this.revokeObjectUrl(objectUrl);
        failEntry();
        return;
      }
      entry.status = 'ready';
      entry.failureKind = null;
      if (this.readCanvasImage === defaultReadCanvasImage && response.assetId === descriptor.assetId) {
        registerPreviewOriginal(objectUrl, projectRoot, descriptor.projectId, descriptor.assetId, descriptor.sha256);
      }
      entry.url = objectUrl;
      entry.byteLength = Number.isFinite(response.byteLength)
        ? Math.max(0, response.byteLength)
        : response.bytes.byteLength;
      entry.lastUsed = ++this.nextSequence;
      this.enforceReadyCacheBudget();
    })()
      .catch(() => {
        failEntry();
      })
      .finally(() => {
        if (this.inFlight.get(descriptor.key) === entry) {
          this.inFlight.delete(descriptor.key);
        }
        if (entry.status === 'loading') {
          failEntry();
        }
        entry.resolve();
        if (
          entry.discardResult &&
          !this.isProtected(descriptor.key) &&
          this.entries.get(descriptor.key) === entry
        ) {
          this.entries.delete(descriptor.key);
          if (entry.url) releasePreviewOriginal(entry.url, this.revokeObjectUrl);
          entry.url = undefined;
        }
        this.enforceReadyCacheBudget();
        this.pump();
      });
  }

  private enforceReadyCacheBudget(): void {
    const optionalEntries = [...this.entries.entries()]
      .filter(
        ([key, entry]) =>
          entry.status === 'ready' && entry.url && !this.isProtected(key),
      )
      .sort(([, left], [, right]) => left.lastUsed - right.lastUsed);
    let count = optionalEntries.length;
    let bytes = optionalEntries.reduce(
      (total, [, entry]) => total + entry.byteLength,
      0,
    );
    while (
      count > MAX_RETAINED_PREVIEW_CANDIDATE_ENTRIES ||
      bytes > MAX_RETAINED_PREVIEW_CANDIDATE_BYTES
    ) {
      const oldest = optionalEntries.shift();
      if (!oldest) return;
      const [key, entry] = oldest;
      if (this.entries.get(key) !== entry) continue;
      this.entries.delete(key);
      if (entry.url) releasePreviewOriginal(entry.url, this.revokeObjectUrl);
      entry.url = undefined;
      entry.status = 'error';
      count -= 1;
      bytes -= entry.byteLength;
    }
  }

  commitScope(
    projectRoot: string,
    project: Project,
    activeScope: ProductPreviewImageScopeInput,
    nextScope: ProductPreviewImageScopeInput = [],
  ): void {
    if (this.disposed) return;
    const active = normalizeScope(activeScope);
    const next = normalizeScope(nextScope);
    const retainedAssetIds = unique([
      ...active.requiredAssetIds,
      ...active.fallbackAssetIds,
      ...active.candidateAssetIds.slice(0, MAX_ACTIVE_PREVIEW_CANDIDATE_CACHE),
      ...active.retainedAnimationAssetIds,
      ...allScopeAssetIds(next).slice(0, MAX_NEXT_PREVIEW_IMAGE_CACHE),
    ]);
    const retainedKeys = new Set(
      describeImages(projectRoot, project, retainedAssetIds).descriptors.map(
        (descriptor) => descriptor.key,
      ),
    );
    const currentProtectedKeys = new Set(
      describeImages(
        projectRoot,
        project,
        unique([...active.requiredAssetIds, ...active.fallbackAssetIds]),
      ).descriptors.map((descriptor) => descriptor.key),
    );
    this.committedKeepKeys = currentProtectedKeys;
    this.currentKeepKeys = new Set(currentProtectedKeys);
    this.prune(retainedKeys);
    this.enforceReadyCacheBudget();
  }

  snapshot(
    projectRoot: string,
    project: Project,
    scopeInput: ProductPreviewImageScopeInput,
  ): ProductPreviewAssetLoadState {
    if (this.disposed) return INITIAL_PRODUCT_PREVIEW_ASSET_STATE;
    const scope = normalizeScope(scopeInput);
    const required = describeImages(projectRoot, project, scope.requiredAssetIds);
    const fallback = describeImages(projectRoot, project, scope.fallbackAssetIds);
    const candidates = describeImages(
      projectRoot,
      project,
      scope.candidateAssetIds,
    );
    const urls: Record<string, string | undefined> = {};
    const fatalAssetIds: string[] = [];
    const degradedAssetIds: string[] = [];
    const optionalFailedAssetIds: string[] = [];
    let loading = false;

    const readEntry = (descriptor: PreviewImageDescriptor | undefined) => {
      if (!descriptor) return 'missing' as const;
      const entry = this.entries.get(descriptor.key);
      if (!entry || entry.status === 'queued' || entry.status === 'loading') {
        return 'loading' as const;
      }
      if (entry.status === 'ready' && entry.url) {
        urls[descriptor.assetId] = entry.url;
        return 'ready' as const;
      }
      return 'error' as const;
    };

    const fallbackBySource = new Map<string, string[]>();
    for (const rule of scope.fallbackRules) {
      fallbackBySource.set(rule.sourceAssetId, unique([
        ...(fallbackBySource.get(rule.sourceAssetId) ?? []),
        ...rule.fallbackAssetIds,
      ]));
    }
    const requiredDescriptors = new Map(
      required.descriptors.map((descriptor) => [descriptor.assetId, descriptor]),
    );
    const fallbackDescriptors = new Map(
      fallback.descriptors.map((descriptor) => [descriptor.assetId, descriptor]),
    );
    for (const assetId of scope.requiredAssetIds) {
      const status = readEntry(requiredDescriptors.get(assetId));
      if (status === 'ready') continue;
      if (status === 'loading') {
        loading = true;
        continue;
      }

      const fallbackIds = fallbackBySource.get(assetId);
      if (!fallbackIds) {
        fatalAssetIds.push(assetId);
        continue;
      }
      let fallbackLoading = false;
      let fallbackFailed = false;
      for (const fallbackId of fallbackIds) {
        const fallbackStatus = readEntry(fallbackDescriptors.get(fallbackId) ?? requiredDescriptors.get(fallbackId));
        if (fallbackStatus === 'loading') fallbackLoading = true;
        if (fallbackStatus === 'error' || fallbackStatus === 'missing') {
          fallbackFailed = true;
        }
      }
      if (fallbackLoading) {
        loading = true;
      } else if (fallbackFailed) {
        fatalAssetIds.push(assetId);
      } else {
        degradedAssetIds.push(assetId);
      }
    }

    for (const descriptor of [...fallback.descriptors, ...candidates.descriptors]) {
      const status = readEntry(descriptor);
      if (
        status === 'error' &&
        (scope.candidateAssetIds.includes(descriptor.assetId) ||
          !scope.fallbackAssetIds.includes(descriptor.assetId))
      ) {
        optionalFailedAssetIds.push(descriptor.assetId);
      }
    }

    const state: ProductPreviewAssetLoadState = {
      status:
        loading
          ? 'loading'
          : fatalAssetIds.length > 0
            ? 'error'
            : degradedAssetIds.length > 0
              ? 'degraded'
              : 'ready',
      urls,
      missingCount: fatalAssetIds.length + required.invalidCount,
    };
    if (scope.structured || degradedAssetIds.length > 0) {
      state.degradedAssetIds = degradedAssetIds;
      state.fatalAssetIds = fatalAssetIds;
      state.optionalFailedAssetIds = unique(optionalFailedAssetIds);
    }
    return state;
  }

  async prepare(
    projectRoot: string,
    project: Project,
    activeScope: ProductPreviewImageScopeInput,
    nextScope: ProductPreviewImageScopeInput = [],
  ): Promise<ProductPreviewAssetLoadState | null> {
    if (this.disposed) return null;
    const active = normalizeScope(activeScope);
    const next = normalizeScope(nextScope);

    const required = describeImages(projectRoot, project, active.requiredAssetIds);
    const fallback = describeImages(projectRoot, project, active.fallbackAssetIds);
    const recent = describeImages(
      projectRoot,
      project,
      active.recentAnimationAssetIds,
    );
    const candidates = describeImages(
      projectRoot,
      project,
      active.candidateAssetIds,
    );
    const retainedAnimation = describeImages(
      projectRoot,
      project,
      active.retainedAnimationAssetIds,
    );
    const nextDescriptors = describeImages(
      projectRoot,
      project,
      allScopeAssetIds(next).slice(0, MAX_NEXT_PREVIEW_IMAGE_CACHE),
    );
    const allowedKeys = new Set(
      [
        ...required.descriptors,
        ...fallback.descriptors,
        ...recent.descriptors,
        ...candidates.descriptors,
        ...retainedAnimation.descriptors,
        ...nextDescriptors.descriptors,
      ].map((descriptor) => descriptor.key),
    );
    this.currentKeepKeys = new Set(
      describeImages(
        projectRoot,
        project,
        unique([...active.requiredAssetIds, ...active.fallbackAssetIds]),
      ).descriptors.map((descriptor) => descriptor.key),
    );
    this.cancelStaleQueuedEntries(allowedKeys);

    const tasks = new Map<
      string,
      { descriptor: PreviewImageDescriptor; priority: PreviewImagePriority }
    >();
    const addTasks = (
      descriptors: readonly PreviewImageDescriptor[],
      priority: PreviewImagePriority,
    ): void => {
      for (const descriptor of descriptors) {
        const existing = tasks.get(descriptor.key);
        if (!existing || priority < existing.priority) {
          tasks.set(descriptor.key, { descriptor, priority });
        }
      }
    };
    addTasks(required.descriptors, 0);
    addTasks(recent.descriptors, 1);
    const recentIds = new Set(active.recentAnimationAssetIds);
    addTasks(
      candidates.descriptors.filter(
        (descriptor) => !recentIds.has(descriptor.assetId),
      ),
      2,
    );
    addTasks(nextDescriptors.descriptors, 3);
    const entriesByKey = new Map<string, PreviewImageEntry>();
    for (const { descriptor, priority } of tasks.values()) {
      const entry = this.ensureEntry(projectRoot, descriptor, priority);
      if (entry) entriesByKey.set(descriptor.key, entry);
    }
    const requiredEntries = required.descriptors
      .map((descriptor) => entriesByKey.get(descriptor.key))
      .filter((entry): entry is PreviewImageEntry => Boolean(entry));
    this.pump();

    // Keep the prior shot's ready URLs alive while the new active shot loads.
    // Candidate/fallback warmup is bounded, but only required current resources
    // block the exact current target. A failed candidate is retained as advisory
    // state rather than promoted to a current-frame failure.
    await Promise.all(requiredEntries.map((entry) => entry.promise));
    if (this.disposed) return null;
    let state = this.snapshot(projectRoot, project, activeScope);
    if (state.status === 'loading') {
      // A failed face resource may need its fallback to finish loading.
      // Wait for that bounded fallback before classifying the
      // frame as degraded or fatal. Candidates never block exact readiness.
      const fallbackEntries = active.fallbackAssetIds
        .map((assetId) =>
          describeImages(projectRoot, project, [assetId]).descriptors[0],
        )
        .filter(
          (descriptor): descriptor is PreviewImageDescriptor => Boolean(descriptor),
        )
        .map((descriptor) => this.ensureEntry(projectRoot, descriptor, 0))
        .filter((entry): entry is PreviewImageEntry => Boolean(entry));
      this.pump();
      await Promise.all(fallbackEntries.map((entry) => entry.promise));
    }
    if (this.disposed) return null;
    state = this.snapshot(projectRoot, project, activeScope);
    return state;
  }

  async load(
    projectRoot: string,
    project: Project,
    scope: ProductPreviewImageScopeInput,
  ): Promise<ProductPreviewAssetLoadState | null> {
    return this.prepare(projectRoot, project, scope);
  }

  invalidateSourceChanges(changes: AssetCanvasImageSourceChanges): boolean {
    if (this.disposed) return false;
    let invalidated = false;
    for (const { projectRoot, assetId, sha256 } of changes) {
      const key = previewImageSourceKey(projectRoot, assetId, sha256);
      const entry = this.entries.get(key);
      if (!entry) continue;
      entry.sourceInvalidated = true;
      this.entries.delete(key);
      if (entry.url) releasePreviewOriginal(entry.url, this.revokeObjectUrl);
      entry.url = undefined;
      entry.resolve();
      invalidated = true;
      // An old read still occupies its slot until it actually settles. Its
      // result cannot rejoin the cache or displace a fresh read of this key.
    }
    return invalidated;
  }

  clearFailedExpressions(
    projectRoot: string,
    project: Project,
    scope: ProductPreviewImageScopeInput,
  ): boolean {
    if (this.disposed || Array.isArray(scope)) return false;
    const assetIds = (scope as ProductPreviewImageScope).expressionFallbacks?.map(
      (rule) => rule.sourceAssetId,
    ) ?? [];
    let cleared = false;
    for (const { key } of describeImages(projectRoot, project, assetIds).descriptors) {
      if (this.entries.get(key)?.status === 'error') {
        this.entries.delete(key);
        cleared = true;
      }
    }
    return cleared;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.currentKeepKeys.clear();
    this.committedKeepKeys.clear();
    this.prune(new Set());
  }
}

/** Loads current images and boundedly prepares the next shot's full originals. */
export function useProductPreviewImages(
  projectRoot: string,
  project: Project,
  scope: ProductPreviewImageScopeInput,
  nextAssetIds: ProductPreviewImageScopeInput = [],
  readCanvasImage?: ProductPreviewImageSessionOptions['readCanvasImage'],
): ProductPreviewAssetLoadState {
  const [session, setSession] = useState<ProductPreviewImageSession | null>(null);
  const [, setRevision] = useState(0);
  const normalizedScope = normalizeScope(scope);
  const normalizedNextScope = normalizeScope(nextAssetIds);
  const scopeKey = (current: NormalizedImageScope): string =>
    JSON.stringify({
      required: current.requiredAssetIds
        .map((assetId) => {
          const asset = project.assets.find(
            (candidate) => candidate.id === assetId,
          );
          return `${assetId}:${asset?.sha256 ?? 'missing'}`;
        })
        .sort(),
      fallback: current.fallbackAssetIds
        .map((assetId) => {
          const asset = project.assets.find(
            (candidate) => candidate.id === assetId,
          );
          return `${assetId}:${asset?.sha256 ?? 'missing'}`;
        })
        .sort(),
      candidates: current.candidateAssetIds
        .map((assetId) => {
          const asset = project.assets.find(
            (candidate) => candidate.id === assetId,
          );
          return `${assetId}:${asset?.sha256 ?? 'missing'}`;
        })
        .sort(),
      recentAnimation: current.recentAnimationAssetIds.map((assetId) => {
        const asset = project.assets.find(
          (candidate) => candidate.id === assetId,
        );
        return `${assetId}:${asset?.sha256 ?? 'missing'}`;
      }),
      retainedAnimation: current.retainedAnimationAssetIds
        .map((assetId) => {
          const asset = project.assets.find(
            (candidate) => candidate.id === assetId,
          );
          return `${assetId}:${asset?.sha256 ?? 'missing'}`;
        })
        .sort(),
      fallbackRules: current.fallbackRules
        .map((rule) => JSON.stringify([rule.sourceAssetId, rule.fallbackAssetIds]))
        .sort(),
    });
  const assetKey = scopeKey(normalizedScope);
  const nextAssetKey = scopeKey(normalizedNextScope);

  useEffect(() => {
    const nextSession = new ProductPreviewImageSession({ readCanvasImage });
    setSession(nextSession);
    return () => nextSession.dispose();
  }, [projectRoot, readCanvasImage]);

  useEffect(() => {
    if (!session) return;
    let active = true;
    const prepare = () => {
      void session.prepare(projectRoot, project, scope, nextAssetIds).then((nextState) => {
        if (active && nextState) setRevision((current) => current + 1);
      });
    };
    const retryExpressions = () => {
      if (session.clearFailedExpressions(projectRoot, project, scope)) prepare();
    };
    const unsubscribe = readCanvasImage === undefined
      ? window.pandaStage?.assets?.onCanvasImageSourceChanges?.(changes => {
        if (!session.invalidateSourceChanges(changes)) return;
        setRevision(current => current + 1);
        prepare();
      }) : undefined;
    prepare();
    window.addEventListener('focus', retryExpressions);
    return () => {
      active = false;
      unsubscribe?.();
      window.removeEventListener('focus', retryExpressions);
    };
  }, [assetKey, nextAssetKey, project, projectRoot, readCanvasImage, session]);

  const state =
    session?.snapshot(projectRoot, project, scope) ??
    INITIAL_PRODUCT_PREVIEW_ASSET_STATE;

  useLayoutEffect(() => {
    if (!session || state.status === 'loading') return;
    session.commitScope(projectRoot, project, scope, nextAssetIds);
  }, [assetKey, nextAssetKey, project, projectRoot, session, state.status]);

  return state;
}
