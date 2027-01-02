/**
 * V2-R1 Static Snapshot — Main-side render session orchestrator.
 *
 * Issue #287 R1-B (productize the render path) + R1-D (read-only /
 * ephemeral preview) + R1-E (commit guard plumbing).
 *
 * This class owns the *lifecycle and correctness* of one-frame snapshot
 * preview. It does NOT own a BrowserWindow directly; rasterization is
 * delegated to an injected {@link FlaStaticSnapshotRasterizer} so the
 * orchestration logic (stale-preview tracking, latest-request-wins
 * cancellation, first/subsequent timing, wall-clock budget) is unit
 * testable without spawning Electron. The production rasterizer
 * (src/main/services/fla-static-snapshot-window-manager.ts) wraps a
 * sandboxed, isolated BrowserWindow and is the only place the SVG
 * reaches the renderer.
 *
 * Security boundary (per R1-B and inherited R0 invariants):
 *  - the FLA source bytes never leave this process;
 *  - the rasterizer only ever receives a Main-built, bounded SVG string;
 *  - the rasterizer only ever returns bounded PNG bytes;
 *  - ActionScript is never executed (the SVG builder rejects archives
 *    that carry <Script>/<DOMScript> and the window is sandboxed).
 *
 * The session also acts as the confirmed-preview store consumed by the R1
 * commit path (R1-E): a successful preview is recorded under its
 * requestId and later pinned by the commit via confirmedPreviewRequestId
 * (the STALE_PREVIEW guard).
 */

import crypto from 'node:crypto';
import { freemem } from 'node:os';
import type { FlaBitmapMedia, FlaInspectionIR } from '../../shared/fla-import-api';
import type {
  FlaStaticTextGraphicFraming,
  FlaStaticTextRenderItem,
} from '../../shared/fla-static-text';
import {
  buildRenderableTargetCatalog,
  buildRenderableTargetDirectory,
  queryRenderableTargetDirectory,
  type FlaRenderableTargetDirectory,
  buildSvgForRenderTarget,
  prepareFlaStaticSnapshotDisplaySource,
  type BuildCatalogResult,
  type FlaStaticSnapshotPreparedDisplaySourceResult,
} from './fla-static-snapshot-svg-builder';
import type {
  FlaStaticSnapshotDisplaySource,
  FlaStaticSnapshotDisplaySourceExecution,
} from './fla-static-snapshot-display-list-adapter';
import type { FlaArchiveEntry } from './fla-import-preflight-service';
import { createFlaSelectedBitmapMediaLoader, createFlaStaticSnapshotBitmapMediaLookup } from './fla-static-snapshot-media-resolver';
import {
  FLA_STATIC_SNAPSHOT_LIMITS,
  FlaStaticSnapshotCancelRequestSchema,
  FlaStaticSnapshotCancelResponseSchema,
  FlaStaticSnapshotPreviewRequestSchema,
  type FlaRenderableTargetCatalogOptions,
  FlaStaticSnapshotPreviewResponseSchema,
  type FlaRenderTarget,
  type FlaStaticSnapshotCancelRequest,
  type FlaStaticSnapshotCancelResponse,
  type FlaStaticSnapshotPreviewErrorCode,
  type FlaStaticSnapshotPreviewRequest,
  type FlaStaticSnapshotPreviewResponse,
} from '../../shared/fla-static-snapshot-api';
import {
  finishFlaProfile,
  startFlaProfile,
} from '../../shared/fla-performance-profile';

export interface FlaStaticSnapshotRasterizeInput {
  /** Internally composed, bounded fallback of a dense actor frame only. */
  actorFallback?: boolean;
  /** End-to-end request identity: RenderSession preview requestId. */
  requestId: string;
  svg: string;
  width: number;
  height: number;
  pixelCount: number;
  staticTexts?: readonly FlaStaticTextRenderItem[];
  graphicFraming?: FlaStaticTextGraphicFraming;
  returnResolvedSvg?: boolean;
}

export class FlaStaticSnapshotRasterizerError extends Error {
  constructor(
    readonly code: 'RENDER_CANCELLED' | 'RENDER_TIMEOUT' | 'RENDER_FAILED' | 'RENDERER_CRASH' | 'BUDGET_EXCEEDED',
    message: string,
  ) {
    super(message);
    this.name = 'FlaStaticSnapshotRasterizerError';
  }
}

export interface FlaStaticSnapshotRasterizeOutput {
  pngBytes: Uint8Array;
  width: number;
  height: number;
  pixelCount: number;
  sourceViewport?: { x: number; y: number; width: number; height: number };
  resolvedSvg?: string;
}

export interface FlaStaticSnapshotRasterizer {
  readonly snapshotWindowRequests?: number;
  readonly snapshotWindowsCreated?: number;
  rasterize(input: FlaStaticSnapshotRasterizeInput): Promise<FlaStaticSnapshotRasterizeOutput>;
  /** Bounded per-request cancellation: terminate/reject pending raster work. */
  cancel(requestId: string): boolean;
  close(): void;
}

export interface FlaStaticSnapshotSource {
  bytes: Uint8Array;
  basename: string;
  sha256: string;
  /** SHA-256 of the selected FLA file before any in-memory recovery. */
  originalSourceSha256?: string;
  /** Main-owned preflight-validated ZIP entries bound to `bytes` (R003). */
  archiveEntries?: readonly FlaArchiveEntry[];
  actorSource?: import('./fla-single-pass-structure').ActorDisplaySource;
  /** Main-owned bitmap metadata or legacy decoded inspection media. */
  media?: FlaInspectionIR['media'];
  loadMedia?: () => Promise<FlaInspectionIR['media']>;
  hydrateMedia?: (mediaId: string) => Promise<FlaBitmapMedia>;
}

export interface FlaStaticSnapshotSourceLookup {
  getSource(sessionId: string): FlaStaticSnapshotSource | null;
}

export interface FlaConfirmedSnapshotPreview {
  requestId: string;
  sessionId: string;
  pngBytes: Uint8Array;
  sha256: string;
  width: number;
  height: number;
  byteLength: number;
  target: FlaRenderTarget;
  source: {
    basename: string;
    sha256: string;
    originalSourceSha256?: string;
  };
}

export interface FlaStaticSnapshotRenderSessionOptions {
  rasterizer?: FlaStaticSnapshotRasterizer;
  sourceLookup?: FlaStaticSnapshotSourceLookup;
  now?: () => Date;
  wallTimeMs?: number;
}

interface ActivePreview {
  sessionId: string;
  requestId: string;
  targetRenderTargetId: string;
  targetSelectedFrameIndex: number;
  startedAt: string;
  wallTimer: NodeJS.Timeout;
  settled: boolean;
  resolve: (response: FlaStaticSnapshotPreviewResponse) => void;
  settledPromise: Promise<FlaStaticSnapshotPreviewResponse>;
}

interface AcceptedPreview {
  requestId: string;
  target: FlaRenderTarget;
  sha256: string;
  width: number;
  height: number;
  byteLength: number;
}

interface CachedPreparedDisplaySource {
  readonly sessionId: string;
  readonly sourceSha256: string;
  readonly sourceBytes: Uint8Array;
  readonly source: FlaStaticSnapshotDisplaySource;
  readonly xmlByteLength: number;
}

interface ActiveCatalogOperation {
  readonly sessionId: string;
  readonly sourceBytes: Uint8Array;
  readonly sourceSha256: string;
  cancelled: boolean;
}

// Keep up to 4 prepared display sources (e.g., 4 actor FLAs or actor + expression libraries)
// warm in memory so cross-FLA inspect/split avoids re-parsing ZIP/XML archives on every switch.
const MAX_CACHED_DISPLAY_SOURCES = 4;
const MAX_CACHED_DISPLAY_SOURCE_BYTES = 64 * 1024 * 1024;
const MAX_CACHED_DISPLAY_SOURCE_XML_BYTES = 128 * 1024 * 1024;
const MAX_CONFIRMED_PER_SESSION = 32;
const MAX_CONFIRMED_BYTES_PER_SESSION = 64 * 1024 * 1024;

export class FlaStaticSnapshotRenderSession {
  private readonly rasterizer: FlaStaticSnapshotRasterizer | null;
  private readonly sourceLookup: FlaStaticSnapshotSourceLookup | null;
  private readonly now: () => Date;
  private readonly wallTimeMs: number;

  private readonly active = new Map<string, ActivePreview>();
  private readonly activeCatalogs = new Map<string, Set<ActiveCatalogOperation>>();
  private readonly sessionsWithPreview = new Set<string>();
  // sessionId -> latest accepted preview identity (STALE_PREVIEW guard).
  private readonly latestAccepted = new Map<string, AcceptedPreview>();
  // requestId -> confirmed preview bytes (R1-E consumption).
  private readonly confirmed = new Map<string, FlaConfirmedSnapshotPreview>();
  // Multi-session LRU prepared display source cache (by sessionId + content SHA-256).
  // Frame-local resolution state, SVG composition and rasterization remain fresh for every request.
  private readonly preparedDisplaySources = new Map<string, CachedPreparedDisplaySource>();
  private readonly preparedBySha256 = new Map<string, { readonly sourceSha256: string; readonly source: FlaStaticSnapshotDisplaySource; readonly xmlByteLength: number }>();
  private directoryCache: {
    sessionId: string;
    sourceSha256: string;
    roots?: FlaRenderableTargetDirectory;
    states?: FlaRenderableTargetDirectory;
    omittedRoots?: FlaRenderableTargetDirectory;
    omittedStates?: FlaRenderableTargetDirectory;
  } | null = null;
  private preparedDisplaySourceEpoch = 0;
  private closed = false;

  constructor(options: FlaStaticSnapshotRenderSessionOptions = {}) {
    this.rasterizer = options.rasterizer ?? null;
    this.sourceLookup = options.sourceLookup ?? null;
    this.now = options.now ?? (() => new Date());
    this.wallTimeMs = options.wallTimeMs ?? FLA_STATIC_SNAPSHOT_LIMITS.previewWallTimeMs;
  }

  private clearPreparedDisplaySource(sessionId?: string, purgeSharedSha = false): void {
    if (sessionId) {
      if (purgeSharedSha) {
        const prior = this.preparedDisplaySources.get(sessionId);
        if (prior) this.preparedBySha256.delete(prior.sourceSha256);
      }
      this.preparedDisplaySources.delete(sessionId);
    } else {
      this.preparedDisplaySources.clear();
      this.preparedBySha256.clear();
    }
    this.preparedDisplaySourceEpoch += 1;
  }

  private storePreparedDisplaySource(sessionId: string, entry: CachedPreparedDisplaySource): void {
    this.preparedDisplaySources.delete(sessionId);
    while (this.preparedDisplaySources.size >= MAX_CACHED_DISPLAY_SOURCES) {
      const oldestKey = this.preparedDisplaySources.keys().next().value;
      if (oldestKey === undefined) break;
      this.preparedDisplaySources.delete(oldestKey);
    }
    this.preparedDisplaySources.set(sessionId, entry);
  }

  private isCatalogOperationCurrent(operation: ActiveCatalogOperation): boolean {
    if (this.closed || operation.cancelled) return false;
    const currentSource = this.sourceLookup?.getSource(operation.sessionId) ?? null;
    return currentSource?.bytes === operation.sourceBytes &&
      currentSource.sha256 === operation.sourceSha256;
  }

  private registerCatalogOperation(source: FlaStaticSnapshotSource, sessionId: string): ActiveCatalogOperation {
    const operation: ActiveCatalogOperation = {
      sessionId,
      sourceBytes: source.bytes,
      sourceSha256: source.sha256,
      cancelled: false,
    };
    const operations = this.activeCatalogs.get(sessionId) ?? new Set<ActiveCatalogOperation>();
    operations.add(operation);
    this.activeCatalogs.set(sessionId, operations);
    return operation;
  }

  private releaseCatalogOperation(operation: ActiveCatalogOperation): void {
    const operations = this.activeCatalogs.get(operation.sessionId);
    operations?.delete(operation);
    if (operations?.size === 0) this.activeCatalogs.delete(operation.sessionId);
  }

  private cancelCatalogOperations(sessionId?: string): void {
    const operations = sessionId
      ? [this.activeCatalogs.get(sessionId)]
      : [...this.activeCatalogs.values()];
    for (const sessionOperations of operations) {
      for (const operation of sessionOperations ?? []) operation.cancelled = true;
    }
  }

  private async getPreparedDisplaySource(
    sessionId: string,
    source: FlaStaticSnapshotSource,
    operation: 'catalog' | 'preview',
    allowCache: boolean,
    execution?: FlaStaticSnapshotDisplaySourceExecution,
  ): Promise<FlaStaticSnapshotPreparedDisplaySourceResult> {
    const cacheStartedAt = startFlaProfile();
    const cached = this.preparedDisplaySources.get(sessionId);
    if (allowCache && cached &&
        cached.sourceSha256 === source.sha256 && cached.sourceBytes === source.bytes) {
      // Promote to MRU
      this.preparedDisplaySources.delete(sessionId);
      this.preparedDisplaySources.set(sessionId, cached);
      finishFlaProfile('fla.snapshot.prepared-source.cache-hit', cacheStartedAt, {
        sourceSha256: source.sha256,
        sourceByteLength: source.bytes.byteLength,
        xmlByteLength: cached.xmlByteLength,
      });
      return { ok: true, source: cached.source, xmlByteLength: cached.xmlByteLength };
    }
    if (cached) this.preparedDisplaySources.delete(sessionId);
    const shaHit = allowCache && !source.actorSource ? this.preparedBySha256.get(source.sha256) : undefined;
    if (shaHit) {
      this.preparedBySha256.delete(source.sha256);
      this.preparedBySha256.set(source.sha256, shaHit);
      this.storePreparedDisplaySource(sessionId, {
        sessionId,
        sourceSha256: source.sha256,
        sourceBytes: source.bytes,
        source: shaHit.source,
        xmlByteLength: shaHit.xmlByteLength,
      });
      finishFlaProfile('fla.snapshot.prepared-source.cache-hit', cacheStartedAt, {
        sourceSha256: source.sha256,
        sourceByteLength: source.bytes.byteLength,
        xmlByteLength: shaHit.xmlByteLength,
      });
      return { ok: true, source: shaHit.source, xmlByteLength: shaHit.xmlByteLength };
    }
    const epochAtStart = this.preparedDisplaySourceEpoch;
    const prepared = await prepareFlaStaticSnapshotDisplaySource(
      source.bytes,
      operation,
      execution,
      source.archiveEntries,
      undefined,
      source.actorSource,
    );
    if (!prepared.ok) {
      finishFlaProfile('fla.snapshot.prepared-source.cache-miss', cacheStartedAt, {
        sourceSha256: source.sha256,
        outcome: prepared.code,
        cached: false,
      });
      return prepared;
    }
    const currentSource = this.sourceLookup?.getSource(sessionId) ?? null;
    const withinCacheBudget = source.bytes.byteLength <= MAX_CACHED_DISPLAY_SOURCE_BYTES &&
      prepared.xmlByteLength <= MAX_CACHED_DISPLAY_SOURCE_XML_BYTES &&
      (prepared.xmlByteLength <= 24 * 1024 * 1024 || freemem() > 512 * 1024 * 1024);
    const cacheStillCurrent = this.preparedDisplaySourceEpoch === epochAtStart &&
      currentSource?.bytes === source.bytes && currentSource.sha256 === source.sha256;
    const cachedResult = allowCache && withinCacheBudget && cacheStillCurrent;
    if (cachedResult) {
      this.storePreparedDisplaySource(sessionId, {
        sessionId,
        sourceSha256: source.sha256,
        sourceBytes: source.bytes,
        source: prepared.source,
        xmlByteLength: prepared.xmlByteLength,
      });
      // Pose-scoped XML must never stand in for a complete source or a different selection.
      if (source.actorSource) return prepared;
      while (this.preparedBySha256.size >= MAX_CACHED_DISPLAY_SOURCES) {
        const oldestSha = this.preparedBySha256.keys().next().value;
        if (oldestSha === undefined) break;
        this.preparedBySha256.delete(oldestSha);
      }
      this.preparedBySha256.set(source.sha256, {
        sourceSha256: source.sha256,
        source: prepared.source,
        xmlByteLength: prepared.xmlByteLength,
      });
    }
    finishFlaProfile('fla.snapshot.prepared-source.cache-miss', cacheStartedAt, {
      sourceSha256: source.sha256,
      sourceByteLength: source.bytes.byteLength,
      xmlByteLength: prepared.xmlByteLength,
      cached: cachedResult,
      ...(allowCache && !withinCacheBudget ? { outcome: 'cache-budget-exceeded' } : {}),
      ...(allowCache && !cacheStillCurrent ? { outcome: 'session-changed-during-prepare' } : {}),
      ...(!allowCache ? { outcome: 'cache-bypassed-for-authored-frame-scan' } : {}),
    });
    return prepared;
  }

  /**
   * F1-02 shares the exact prepared display source and bounded cache used by
   * the existing snapshot catalog/preview path. This returns only the
   * Main-owned adapter model; it never crosses IPC.
   */
  async prepareDisplaySourceForPartPreview(
    sessionId: string,
    execution: FlaStaticSnapshotDisplaySourceExecution,
    selectedSymbol?: string,
  ): Promise<FlaStaticSnapshotPreparedDisplaySourceResult & { readonly cacheHit?: boolean }> {
    const source = this.sourceLookup?.getSource(sessionId) ?? null;
    if (!source) {
      this.clearPreparedDisplaySource(sessionId);
      return {
        ok: false,
        code: 'SESSION_NOT_FOUND',
        message: 'The FLA inspection session has expired. Inspect the source again.',
      };
    }
    const cached = this.preparedDisplaySources.get(sessionId);
    const cacheHit = Boolean(
      (cached && cached.sourceSha256 === source.sha256 && cached.sourceBytes === source.bytes) ||
      (!source.actorSource && this.preparedBySha256.has(source.sha256)),
    );
    const prepared = await this.getPreparedDisplaySource(
      sessionId,
      source,
      'preview',
      true,
      execution,
    );
    if (!execution.shouldContinue()) {
      return {
        ok: false,
        code: 'SESSION_NOT_FOUND',
        message: 'The FLA inspection session changed during display-source preparation.',
      };
    }
    if (!prepared.ok) return prepared;
    // A hidden drawing requires its own shape table, including frame zero.
    // Do not put this inspection view into the shared scene cache.
    if (selectedSymbol) {
      const exact = prepared.source.graphicSymbols.filter(item => item.sourceLibraryItemName === selectedSymbol);
      if (exact.length === 1 && exact[0]?.isolatedHiddenLayer) {
        return prepareFlaStaticSnapshotDisplaySource(source.bytes, 'preview', execution, source.archiveEntries, selectedSymbol);
      }
    }
    return { ...prepared, cacheHit };
  }

  /** R1-A catalog: discover renderable targets for an inspection session. */
  async catalog(
    sessionId: string,
    options: FlaRenderableTargetCatalogOptions = {},
  ): Promise<BuildCatalogResult> {
    const source = this.sourceLookup?.getSource(sessionId) ?? null;
    if (!source) {
      this.clearPreparedDisplaySource(sessionId);
      return {
        ok: false,
        code: 'SESSION_NOT_FOUND',
        message: 'The FLA inspection session has expired. Inspect the source again.',
      };
    }
    const mode = options.includeAuthoredStates ? 'states' : 'roots';
    const matchingCache = this.directoryCache?.sessionId === sessionId &&
      this.directoryCache.sourceSha256 === source.sha256 ? this.directoryCache : null;
    const omittedMode = options.includeAuthoredStates ? 'omittedStates' : 'omittedRoots';
    const cachedDirectory = matchingCache?.[options.directoryFor?.onlyOmitted ? omittedMode : mode];
    if (!this.closed && options.directoryFor && cachedDirectory) {
      return { ok: true, entries: [], omittedCandidateCount: 0, summary: '候选目录',
        directory: queryRenderableTargetDirectory(cachedDirectory, options.directoryFor) };
    }
    if (options.directoryFor?.onlyOmitted) {
      return { ok: false, code: 'RENDER_FAILED', message: '候选检查目录已失效，请重新读取候选。' };
    }
    const catalogOperation = this.registerCatalogOperation(source, sessionId);
    const execution: FlaStaticSnapshotDisplaySourceExecution = {
      shouldContinue: () => this.isCatalogOperationCurrent(catalogOperation),
      yieldToEventLoop: () => new Promise<void>((resolve) => setImmediate(resolve)),
    };
    const catalogStartedAt = startFlaProfile();
    try {
      if (!execution.shouldContinue()) {
        return {
          ok: false,
          code: 'SESSION_NOT_FOUND',
          message: 'The FLA inspection session has expired. Inspect the source again.',
        };
      }
      const prepared = await this.getPreparedDisplaySource(
        sessionId,
        source,
        'catalog',
        true,
        execution,
      );
      if (!this.isCatalogOperationCurrent(catalogOperation)) {
        return {
          ok: false,
          code: 'SESSION_NOT_FOUND',
          message: 'The FLA inspection session has expired. Inspect the source again.',
        };
      }
      if (!prepared.ok) return prepared;
      if (options.directoryFor) {
        const directory = await buildRenderableTargetDirectory(source.bytes, prepared.source,
          Boolean(options.includeAuthoredStates), execution);
        if (!directory || !execution.shouldContinue()) {
          return { ok: false, code: 'SESSION_NOT_FOUND', message: 'The FLA inspection session changed during discovery.' };
        }
        const currentCache = this.directoryCache?.sessionId === sessionId &&
          this.directoryCache.sourceSha256 === source.sha256 ? this.directoryCache : null;
        this.directoryCache = { ...currentCache, sessionId, sourceSha256: source.sha256, [mode]: directory };
        return { ok: true, entries: [], omittedCandidateCount: 0, summary: '候选目录',
          directory: queryRenderableTargetDirectory(directory, options.directoryFor) };
      }
      const result = await buildRenderableTargetCatalog(
        source.bytes,
        createFlaStaticSnapshotBitmapMediaLookup(source.media ?? []),
        { ...options, metadataOnlyBitmaps: Boolean(source.loadMedia) },
        prepared.source,
        execution,
      );
      const current = this.isCatalogOperationCurrent(catalogOperation);
      if (current && result.ok && result.omittedDirectory) {
        const currentCache = this.directoryCache?.sessionId === sessionId &&
          this.directoryCache.sourceSha256 === source.sha256 ? this.directoryCache : null;
        this.directoryCache = { ...currentCache, sessionId, sourceSha256: source.sha256, [omittedMode]: result.omittedDirectory };
      }
      const finalResult = current
        ? result
        : {
            ok: false as const,
            code: 'SESSION_NOT_FOUND' as const,
            message: 'The FLA inspection session has expired. Inspect the source again.',
          };
      finishFlaProfile('fla.catalog.main-service', catalogStartedAt, {
        sessionId,
        outcome: finalResult.ok ? 'success' : finalResult.code,
        candidateCount: finalResult.ok ? finalResult.entries.length : 0,
      });
      return finalResult;
    } finally {
      this.releaseCatalogOperation(catalogOperation);
    }
  }

  async preview(
    rawRequest: unknown,
  ): Promise<FlaStaticSnapshotPreviewResponse> {
    let request: FlaStaticSnapshotPreviewRequest;
    try {
      request = FlaStaticSnapshotPreviewRequestSchema.parse(rawRequest);
    } catch (error) {
      return this.previewError(
        'INVALID_REQUEST',
        `Invalid R1 snapshot preview request: ${String(error)}`,
      );
    }
    const { sessionId, requestId, target } = request;
    const source = this.sourceLookup?.getSource(sessionId) ?? null;
    if (!source) {
      this.clearPreparedDisplaySource(sessionId);
      return this.previewError('SESSION_NOT_FOUND', 'Inspection session not found', requestId);
    }
    const bytes = source.bytes;

    // Latest-request-wins: cancel any in-flight preview for the same session.
    for (const other of [...this.active.values()]) {
      if (other.sessionId === sessionId && other.requestId !== requestId) {
        this.settleActive(
          other,
          this.previewError('RENDER_CANCELLED', 'Superseded by a newer preview request', other.requestId),
        );
      }
    }

    const isFirst = !this.sessionsWithPreview.has(sessionId);
    const startedAt = this.now().toISOString();
    let resolvePreview!: (response: FlaStaticSnapshotPreviewResponse) => void;
    const settledPromise = new Promise<FlaStaticSnapshotPreviewResponse>((resolve) => {
      resolvePreview = resolve;
    });
    const active: ActivePreview = {
      sessionId,
      requestId,
      targetRenderTargetId: target.renderTargetId,
      targetSelectedFrameIndex: target.selectedFrameIndex ?? 0,
      startedAt,
      settled: false,
      resolve: resolvePreview,
      settledPromise,
      wallTimer: undefined as unknown as NodeJS.Timeout,
    };
    active.wallTimer = setTimeout(() => {
      if (active.settled) return;
      // C: stop the underlying rasterizer work when the wall clock fires.
      this.rasterizer?.cancel(requestId);
      this.settleActive(
        active,
        this.previewError('RENDER_TIMEOUT', 'Snapshot preview exceeded the wall-clock budget', requestId),
      );
    }, this.wallTimeMs);
    // Register BEFORE any `await` so an explicit cancel / latest-request-wins
    // supersede can interrupt the SVG build or rasterization below.
    this.active.set(requestId, active);

    const previewExecution: FlaStaticSnapshotDisplaySourceExecution = {
      shouldContinue: () => !active.settled,
      yieldToEventLoop: () => new Promise<void>((resolve) => setImmediate(resolve)),
    };
    const prepared = await this.getPreparedDisplaySource(
      sessionId,
      source,
      'preview',
      true,
      previewExecution,
    );
    if (active.settled) return active.settledPromise;
    if (!prepared.ok) {
      this.settleActive(active, this.previewError(prepared.code, prepared.message, requestId));
      return active.settledPromise;
    }
    const mediaLoader = createFlaSelectedBitmapMediaLoader(source, previewExecution.shouldContinue);
    let svgResult: Awaited<ReturnType<typeof buildSvgForRenderTarget>>;
    try {
      svgResult = await buildSvgForRenderTarget(
        bytes,
        target,
        mediaLoader.lookup,
        prepared.source,
        { symbolVisibility: request.symbolVisibility, prepareBitmapMedia: mediaLoader.prepare },
      );
    } catch (error) {
      this.settleActive(active, this.previewError(
        'RENDER_FAILED',
        error instanceof Error ? error.message : 'The FLA bitmap data could not be decoded.',
        requestId,
      ));
      return active.settledPromise;
    }
    if (active.settled) return active.settledPromise;
    const sourceStillCurrent = () => {
      const current = this.sourceLookup?.getSource(sessionId);
      return !this.closed && current?.bytes === source.bytes && current.sha256 === source.sha256;
    };
    if (!sourceStillCurrent()) {
      this.settleActive(active, this.previewError('SESSION_NOT_FOUND', 'The FLA inspection source changed during preview.', requestId));
      return active.settledPromise;
    }
    if (!svgResult.ok) {
      this.settleActive(
        active,
        this.previewError(svgResult.code, svgResult.message, requestId),
      );
      return active.settledPromise;
    }

    if (svgResult.composition.shapeCount === 0 &&
        svgResult.composition.bitmapInstanceCount === 0 &&
        !svgResult.staticTexts?.length) {
      this.settleActive(active, this.previewError('TARGET_UNSUPPORTED', '此源帧没有可见内容，请选择其它帧。', requestId));
      return active.settledPromise;
    }

    if (!this.rasterizer) {
      this.settleActive(
        active,
        this.previewError('RENDER_FAILED', 'No rasterizer is available', requestId),
      );
      return active.settledPromise;
    }

    // Rasterization is delegated to the injected rasterizer and observed via
    // `settledPromise` (NOT a direct await). This way a wall-clock timeout or
    // an explicit cancel can settle the caller even while the rasterizer is
    // still pending (a stalling rasterizer must not hang the session).
    const rasterizeStartedAt = startFlaProfile();
    void this.rasterizer
      .rasterize({
        requestId,
        svg: svgResult.svg,
        width: svgResult.width,
        height: svgResult.height,
        pixelCount: svgResult.pixelCount,
        ...(svgResult.staticTexts?.length ? { staticTexts: svgResult.staticTexts } : {}),
        ...(svgResult.graphicFraming ? { graphicFraming: svgResult.graphicFraming } : {}),
      })
      .then(
        (raster) => {
          finishFlaProfile('fla.preview.rasterizer-roundtrip', rasterizeStartedAt, {
            requestId,
            targetId: target.renderTargetId,
            width: raster.width,
            height: raster.height,
            pngByteLength: raster.pngBytes.byteLength,
            outcome: 'success',
          });
          if (active.settled) return;
          if (!sourceStillCurrent()) {
            this.settleActive(active, this.previewError('SESSION_NOT_FOUND', 'The FLA inspection source changed during preview.', requestId));
            return;
          }
          const sha256 = crypto
            .createHash('sha256')
            .update(Buffer.from(raster.pngBytes))
            .digest('hex');
          const byteLength = raster.pngBytes.byteLength;
          if (byteLength <= 0 || byteLength > FLA_STATIC_SNAPSHOT_LIMITS.maxSnapshotBytes) {
            this.settleActive(
              active,
              this.previewError('BUDGET_EXCEEDED', 'Rasterized snapshot exceeds the byte budget', requestId),
            );
            return;
          }
          const response = FlaStaticSnapshotPreviewResponseSchema.parse({
            ok: true,
            requestId,
            targetRenderTargetId: target.renderTargetId,
            targetSelectedFrameIndex: target.selectedFrameIndex ?? 0,
            width: raster.width,
            height: raster.height,
            pixelCount: raster.pixelCount,
            bytes: raster.pngBytes,
            ...(svgResult.maskWarning ? { maskWarning: svgResult.maskWarning } : {}),
            ...(svgResult.symbolChoices ? { symbolChoices: svgResult.symbolChoices } : {}),
            ...(svgResult.ikPoseWarning ? { ikPoseWarning: svgResult.ikPoseWarning } : {}),
            ...(svgResult.projectionWarning ? { projectionWarning: svgResult.projectionWarning } : {}),
            sha256,
            wallClockMs: active.startedAt
              ? Math.max(0, Date.now() - new Date(active.startedAt).getTime())
              : 0,
            isFirstPreviewForSession: isFirst,
            startedAt,
          } satisfies FlaStaticSnapshotPreviewResponse);
          this.sessionsWithPreview.add(sessionId);
          // Retain up to 8 distinct poses (bounded by bytes) per session so
          // multi-pose selection keeps healthy poses ready while re-rendering
          // the same target/frame still replaces its previous buffer.
          this.retainConfirmedForSessionTarget(sessionId, requestId, target, byteLength);
          this.latestAccepted.set(sessionId, {
            requestId,
            target,
            sha256,
            width: raster.width,
            height: raster.height,
            byteLength,
          });
          this.confirmed.set(requestId, {
            requestId,
            sessionId,
            pngBytes: raster.pngBytes,
            sha256,
            width: raster.width,
            height: raster.height,
            byteLength,
            target,
            source: {
              basename: source.basename,
              sha256: source.sha256,
              ...(source.originalSourceSha256
                ? { originalSourceSha256: source.originalSourceSha256 }
                : {}),
            },
          });
          this.settleActive(active, response);
        },
        (error) => {
          finishFlaProfile('fla.preview.rasterizer-roundtrip', rasterizeStartedAt, {
            requestId,
            targetId: target.renderTargetId,
            outcome: 'error',
          });
          if (active.settled) return;
          this.settleActive(
            active,
            this.previewError(
              error instanceof FlaStaticSnapshotRasterizerError ? error.code : 'RENDERER_CRASH',
              `Snapshot rasterization failed: ${error instanceof Error ? error.message : String(error)}`,
              requestId,
            ),
          );
        },
      );

    return active.settledPromise;
  }

  cancel(rawRequest: unknown): FlaStaticSnapshotCancelResponse {
    let request: FlaStaticSnapshotCancelRequest;
    try {
      request = FlaStaticSnapshotCancelRequestSchema.parse(rawRequest);
    } catch {
      return FlaStaticSnapshotCancelResponseSchema.parse({ accepted: false });
    }
    let cancelledRequestId: string | undefined;
    let releasedPreview = false;
    for (const other of [...this.active.values()]) {
      if (
        (request.requestId && other.requestId === request.requestId) ||
        (request.sessionId && other.sessionId === request.sessionId)
      ) {
        cancelledRequestId = other.requestId;
        // C: actually terminate the underlying rasterizer work for this
        // request so a cancelled job does not keep cooking in the hidden
        // BrowserWindow until its own wall timer fires.
        this.rasterizer?.cancel(other.requestId);
        this.settleActive(
          other,
          this.previewError('RENDER_CANCELLED', 'Snapshot preview was cancelled', other.requestId),
        );
      }
    }
    // B/D: a selection change or review close must invalidate any already
    // completed preview in Main, not only clear React state. Without this,
    // a settled preview would remain commit-eligible until a newer one
    // replaced it.
    if (request.sessionId) {
      releasedPreview = [...this.confirmed.values()].some((preview) => preview.sessionId === request.sessionId);
      this.invalidateSession(request.sessionId, { purgeSharedSha: true });
    } else if (request.requestId) {
      const confirmed = this.confirmed.get(request.requestId);
      releasedPreview = Boolean(confirmed);
      this.confirmed.delete(request.requestId);
      if (confirmed) {
        const latest = this.latestAccepted.get(confirmed.sessionId);
        if (latest?.requestId === request.requestId) {
          this.latestAccepted.delete(confirmed.sessionId);
        }
      }
    }
    return FlaStaticSnapshotCancelResponseSchema.parse({
      accepted: cancelledRequestId !== undefined || releasedPreview || Boolean(request.sessionId),
      ...(cancelledRequestId ? { cancelledRequestId } : {}),
    });
  }

  /**
   * B/D: drop the latest-accepted identity and every retained confirmed
   * preview for a session. After this, no preview for the session is
   * commit-eligible until a new successful preview pins one. Safe to call
   * on selection change, explicit cancel, or review close.
   */
  invalidateSession(sessionId: string, options?: { readonly purgeSharedSha?: boolean }): void {
    this.cancelCatalogOperations(sessionId);
    this.clearPreparedDisplaySource(sessionId, options?.purgeSharedSha === true);
    if (this.directoryCache?.sessionId === sessionId) this.directoryCache = null;
    this.latestAccepted.delete(sessionId);
    for (const [requestId, preview] of [...this.confirmed.entries()]) {
      if (preview.sessionId === sessionId) {
        this.confirmed.delete(requestId);
      }
    }
  }

  /** R1-E store: returns the confirmed preview bytes for a commit requestId. */
  getConfirmedPreview(requestId: string): FlaConfirmedSnapshotPreview | null {
    return this.confirmed.get(requestId) ?? null;
  }

  /** Test/observability helper: count retained confirmed previews per session. */
  getConfirmedPreviewCount(sessionId: string): number {
    let count = 0;
    for (const preview of this.confirmed.values()) {
      if (preview.sessionId === sessionId) count += 1;
    }
    return count;
  }

  /** Test/observability helper: active (in-flight) request ids, optional session filter. */
  getActiveRequestIds(sessionId?: string): string[] {
    const ids: string[] = [];
    for (const active of this.active.values()) {
      if (!sessionId || active.sessionId === sessionId) ids.push(active.requestId);
    }
    return ids;
  }

  releasePreview(requestId: string): void {
    this.confirmed.delete(requestId);
  }

  /** True only when requestId is the latest accepted preview for its session. */
  isLatestAcceptedPreview(sessionId: string, requestId: string): boolean {
    const latest = this.latestAccepted.get(sessionId);
    return Boolean(latest && latest.requestId === requestId);
  }

  /** True when requestId is still retained as a valid confirmed preview for this session. */
  isConfirmedPreviewRetained(sessionId: string, requestId: string): boolean {
    return this.confirmed.get(requestId)?.sessionId === sessionId;
  }

  /** Retain distinct target/frame previews per session under count and byte bounds. */
  private retainConfirmedForSessionTarget(
    sessionId: string,
    exceptRequestId: string,
    target: FlaRenderTarget,
    incomingBytes: number,
  ): void {
    const selectedFrame = target.selectedFrameIndex ?? 0;
    const sameSession: Array<[string, FlaConfirmedSnapshotPreview]> = [];
    for (const [requestId, preview] of [...this.confirmed.entries()]) {
      if (preview.sessionId !== sessionId || requestId === exceptRequestId) continue;
      if (preview.target.renderTargetId === target.renderTargetId &&
          (preview.target.selectedFrameIndex ?? 0) === selectedFrame) {
        this.confirmed.delete(requestId);
        continue;
      }
      sameSession.push([requestId, preview]);
    }
    let totalBytes = incomingBytes + sameSession.reduce((sum, [, p]) => sum + p.byteLength, 0);
    while (sameSession.length >= MAX_CONFIRMED_PER_SESSION ||
        (sameSession.length > 0 && totalBytes > MAX_CONFIRMED_BYTES_PER_SESSION)) {
      const [evictedId, evicted] = sameSession.shift()!;
      this.confirmed.delete(evictedId);
      totalBytes -= evicted.byteLength;
    }
  }

  close(): void {
    this.closed = true;
    this.cancelCatalogOperations();
    this.clearPreparedDisplaySource();
    this.directoryCache = null;
    for (const other of [...this.active.values()]) {
      this.settleActive(
        other,
        this.previewError('RENDER_CANCELLED', 'Snapshot session closed', other.requestId),
      );
    }
    this.sessionsWithPreview.clear();
    this.latestAccepted.clear();
    this.confirmed.clear();
    this.rasterizer?.close();
  }

  private previewError(
    code: FlaStaticSnapshotPreviewErrorCode,
    message: string,
    requestId?: string,
  ): FlaStaticSnapshotPreviewResponse {
    return FlaStaticSnapshotPreviewResponseSchema.parse({
      ok: false,
      error: { code, message: message.slice(0, 1_000), ...(requestId ? { requestId } : {}) },
    });
  }

  private settleActive(
    active: ActivePreview,
    response: FlaStaticSnapshotPreviewResponse,
  ): void {
    if (active.settled) return;
    active.settled = true;
    clearTimeout(active.wallTimer);
    this.active.delete(active.requestId);
    // `preview()` always awaits `settledPromise`, so resolving (never
    // rejecting) keeps the caller's promise settled with a typed
    // response object rather than an uncaught rejection.
    active.resolve(response);
  }
}
