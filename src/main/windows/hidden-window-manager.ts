import { BrowserWindow } from 'electron';
import { releaseExportBuffer } from '../../shared/release-export-buffer';
import { RgbParts } from '../services/export-encoder-write';
import { randomUUID } from 'node:crypto';
import { endianness } from 'node:os';
import path from 'node:path';
import { preloadDir, rendererDir } from '../runtime-paths';
import {
  ExportEncodeAacRequestSchema,
  ExportEncodeAacResultSchema,
  ExportEncodeVideoBatchRequestSchema,
  ExportEncodeVideoBatchResultSchema,
  ExportEncodePngBatchRequestSchema,
  extractPngOffsetContinuation, type PngOffsetRequest,
  ExportEncodePngBatchResultSchema,
  ExportFrameFailedSchema,
  ExportFrameTransportReadySchema,
  ExportLoadProbeRequestSchema,
  ExportLoadFormalRequestSchema,
  ExportFormalLoadedSchema,
  ExportProbeLoadedSchema,
  ExportRenderFrameRequestSchema,
  type ExportEncodeAacResult,
  type ExportEncodeVideoBatchRequest,
  type ExportVideoSegmentDelivery,
  type AcceptVideoSegment,
  type ExportEncodeVideoBatchResult,
  type ExportEncodePngBatchRequest,
  type ExportEncodePngBatchResult,
  type ExportFrameFailed,
  type ExportFrameReady,
  type ExportFrameTransportReady,
  type ExportLoadProbeRequest,
  type ExportLoadFormalRequest,
  type HiddenExportLoadFormalRequest,
  type ExportFormalLoaded,
  type ExportProbeLoaded,
  type ExportRenderFrameRequest,
} from '../../shared/export-types';
import {
  EXPORT_DRAW_MODE_QUERY_PARAM,
  EXPORT_DIRTY_RECTS_QUERY_PARAM,
  EXPORT_DIRECT_TARGET_QUERY_PARAM,
  EXPORT_FRAME_TIMING_QUERY_PARAM,
  resolveFormalExportDrawMode,
  type ExportDrawMode,
} from '../../shared/export-draw-mode';
import {
  EXPORT_PNG_MODE_QUERY_PARAM,
  resolveFormalExportPngMode,
  type ExportPngMode,
} from '../../shared/export-png-mode';
import { IPC_CHANNELS } from '../../shared/ipc/channels';
import { planFormalMediaTransport, type FormalMediaLineage } from './formal-media-transport';

const READY_TIMEOUT_MS = 10_000;
const LOAD_TIMEOUT_MS = 10_000;
const FRAME_TIMEOUT_MS = 15_000;
const FORMAL_REUSE_IDLE_MS = 2_000;
// A quick retake includes the prior file's verification and publication.
const DIRECT_RETAKE_IDLE_MS = 15_000;
const DIRECT_RETAKE_MAX_IDLE_MS = 60_000;

interface PendingRequest<TRequest, TResponse> {
  request: TRequest;
  resolve: (response: TResponse) => void;
  reject: (error: Error) => void;
  timeout: NodeJS.Timeout;
}

type RawBaseProof = { generation: string; width: number; height: number };

type FormalLoadAck = Extract<ExportFormalLoaded, { acknowledged: true }>;
type PendingFormalLoad = PendingRequest<HiddenExportLoadFormalRequest, ExportFormalLoaded> & {
  nextMediaLineage?: FormalMediaLineage;
};

export class HiddenWindowManager {
  readonly supportsRawRgba = true;
  get supportsRgb24() { return !this.dirtyRects && endianness() === 'LE'; }
  private readonly targetPreference = process.env.PANDA_STAGE_EXPORT_DIRECT_TARGET;
  readonly directTargetOutput = this.targetPreference === '1';
  private rawFrameBase: Extract<ExportFrameReady, { rgbaBytes: Uint8Array }> | undefined;
  private visualCacheGeneration = '0';
  private readonly dirtyRects = process.env.PANDA_STAGE_EXPORT_DIRTY_RECTS === '1';
  private readonly frameTiming: boolean;
  private nextFormalDrawMode: ExportDrawMode;
  private nextFormalPngMode: ExportPngMode;
  private jobModeLock: {
    drawMode: ExportDrawMode;
    pngMode: ExportPngMode;
    kind: 'probe' | 'formal';
    borrowedRetake: boolean;
    retakeSourceProjectId: string | null;
  } | null = null;
  private windowDrawMode: ExportDrawMode | null = null;
  private windowPngMode: ExportPngMode | null = null;
  private window: BrowserWindow | null = null;
  private readyResolve: (() => void) | null = null;
  private readyReject: ((error: Error) => void) | null = null;
  private readyTimeout: NodeJS.Timeout | null = null;
  private loadedJobId: string | null = null;
  private pendingLoad: PendingRequest<
    ExportLoadProbeRequest,
    ExportProbeLoaded
  > | null = null;
  private pendingFormalLoad: PendingFormalLoad | null = null;
  private previousFormalMedia: FormalMediaLineage | undefined;
  private pendingFrame: PendingRequest<
    ExportRenderFrameRequest,
    ExportFrameReady
  > & {
    offeredBase?: RawBaseProof;
    retryBase?: RawBaseProof;
    acceptRgbParts?: boolean;
    rgbParts?: { buffer: Uint8Array<ArrayBuffer> | Uint8Array<ArrayBuffer>[]; width: number; size: number; next: number };
  } | null = null;
  private formalReuseScopes = 0;
  private readonly formalReuseIdleMs: number;
  private readonly directRetakeIdleMs: number;
  private readonly directRetakeMaxIdleMs: number;
  private formalReuseIdle: NodeJS.Timeout | null = null;
  private readonly canKeepRetake?: () => boolean;
  private retakePressure?: NodeJS.Timeout;
  private retakeWindowProjectId: string | null = null;
  private consecutiveRetakeCount = 0;
  private canRetainLoadedWindow = false;
  private canRetainDirectBatchWindow = false;
  private formalLoadVisualGeneration = '0';
  private retiredWindowJobId: string | null = null;
  private readonly cancelledJobIds = new Set<string>();
  private creatingWindow: Promise<BrowserWindow> | null = null;
  private readonly pendingAacEncodes = new Map<string, {
    resolve: (value: ExportEncodeAacResult) => void;
    reject: (error: Error) => void;
    timeout: ReturnType<typeof setTimeout>;
  }>();
  private readonly pendingVideoBatches = new Map<string, {
    jobId: string;
    acceptSegment?: AcceptVideoSegment;
    resolve: (value: ExportEncodeVideoBatchResult) => void;
    reject: (error: Error) => void;
    timeout: ReturnType<typeof setTimeout>;
  }>();
  private readonly pendingPngBatches = new Map<string, {
    jobId: string;
    resolve: (value: ExportEncodePngBatchResult) => void;
    reject: (error: Error) => void;
    timeout: ReturnType<typeof setTimeout>;
  }>();
  private lastVideoBatchLineage?: {
    window: BrowserWindow;
    jobId: string;
    requestId: string;
    projectId: string | null;
    project: unknown;
    media: ExportEncodeVideoBatchRequest['media'];
  };
  private closeAfterPendingWork = false;

  constructor(
    options: {
      formalDrawMode?: ExportDrawMode;
      formalPngMode?: ExportPngMode;
      frameTiming?: boolean;
      formalReuseIdleMs?: number;
      directRetakeIdleMs?: number;
      directRetakeMaxIdleMs?: number;
      canKeepRetake?: () => boolean;
    } = {},
  ) {
    this.canKeepRetake = options.canKeepRetake;
    this.frameTiming = options.frameTiming ?? (process.env.PANDA_STAGE_EXPORT_FRAME_TIMING === '1');
    this.formalReuseIdleMs = Math.max(0, Math.floor(options.formalReuseIdleMs ?? FORMAL_REUSE_IDLE_MS));
    this.directRetakeIdleMs = Math.max(0, Math.floor(options.directRetakeIdleMs ?? DIRECT_RETAKE_IDLE_MS));
    const maxRetake = options.directRetakeMaxIdleMs ?? Math.max(this.directRetakeIdleMs, DIRECT_RETAKE_MAX_IDLE_MS);
    this.directRetakeMaxIdleMs = Math.max(this.directRetakeIdleMs, Math.floor(maxRetake));
    this.nextFormalDrawMode =
      options.formalDrawMode ??
      resolveFormalExportDrawMode(process.env.PANDA_STAGE_EXPORT_DRAW_MODE);
    this.nextFormalPngMode =
      options.formalPngMode ??
      resolveFormalExportPngMode(process.env.PANDA_STAGE_EXPORT_PNG_MODE);
  }

  getDiagnostics(): {
    windowOpen: boolean;
    loadedJobId: string | null;
    pendingLoadJobId: string | null;
    pendingFrameJobId: string | null;
    drawMode: ExportDrawMode | null;
    pngMode: ExportPngMode | null;
  } {
    return {
      windowOpen: this.getWindow() !== null,
      loadedJobId: this.loadedJobId,
      pendingLoadJobId: this.pendingLoad?.request.jobId ?? null,
      pendingFrameJobId: this.pendingFrame?.request.jobId ?? null,
      drawMode: this.windowDrawMode,
      pngMode: this.windowPngMode,
    };
  }

  get visualCacheIdentity(): string {
    const draw = this.jobModeLock?.drawMode ?? this.nextFormalDrawMode;
    const png = this.jobModeLock?.pngMode ?? this.nextFormalPngMode;
    return draw + ':' + png + (this.dirtyRects ? ':dirty-rects' : '') +
      (this.targetPreference === '0' ? ':author' : '') + ':' + this.visualCacheGeneration;
  }

  invalidateVisualCache(): void {
    this.rawFrameBase = undefined;
    // A runtime font or GPU change invalidates the startup fingerprint.
    // Different processes must not collide after the same number of events.
    this.visualCacheGeneration = randomUUID();
    this.canRetainLoadedWindow = false;
    this.canRetainDirectBatchWindow = false;
    this.previousFormalMedia = undefined;
    this.retakeWindowProjectId = null;
    this.consecutiveRetakeCount = 0;
    if (!this.jobModeLock && this.formalReuseIdle) this.close();
  }

  /** Use the existing startup window for the first real capture. No project
   * is loaded and no renderer lease is taken here. */
  async prewarmFormal(): Promise<BrowserWindow | undefined> {
    if (this.jobModeLock || this.getWindow()) return;
    return this.create(this.nextFormalDrawMode, this.nextFormalPngMode);
  }

  /** One existing renderer, no extra reservation. Each formal job still owns
   * its normal lease; releaseJob starts the short idle timer for a replay. */
  beginBoundedFormalReuse(): (() => void) & { touch(): void } {
    // A fully borrowed comparison loads no new job, but is still review
    // activity. Refresh only an already retired window, never its frame lease.
    this.formalReuseScopes++;
    let released = false;
    const touch = () => {
      if (!released && !this.retakePressure) this.formalReuseIdle?.refresh();
    };
    touch();
    return Object.assign(() => {
      if (released) return;
      touch();
      released = true;
      this.formalReuseScopes--;
    }, { touch });
  }

  private retakeFits(): boolean {
    if (this.directRetakeIdleMs <= 0 || process.env.PANDA_STAGE_EXPORT_RETAKE_REUSE === '0') {
      return false;
    }
    try { return this.canKeepRetake?.() === true; } catch { return false; }
  }

  private clearFormalReuseIdle(): void {
    if (this.retakePressure) clearInterval(this.retakePressure);
    this.retakePressure = undefined;
    if (this.formalReuseIdle) clearTimeout(this.formalReuseIdle);
    this.formalReuseIdle = null;
  }

  async prepareJob(kind: 'probe' | 'formal' = 'probe'): Promise<void> {
    const drawMode = kind === 'formal' ? this.nextFormalDrawMode : 'legacy-raf';
    const pngMode = kind === 'formal' ? this.nextFormalPngMode : 'legacy-blob';
    if (this.jobModeLock) {
      throw new Error('Hidden window is already prepared for another Job.');
    }
    // Do not change the legacy probe's window/handshake lifecycle.
    if ((kind === 'probe' && this.formalReuseIdle) || this.getWindow()?.webContents.isCrashed?.()) this.close();
    const borrowedRetake = !!this.retakePressure || this.closeAfterPendingWork;
    const retakeSourceProjectId = this.retakePressure ? this.retakeWindowProjectId : null;
    this.clearFormalReuseIdle();
    this.closeAfterPendingWork = false;
    this.canRetainDirectBatchWindow = false;
    const jobModeLock = { drawMode, pngMode, kind, borrowedRetake, retakeSourceProjectId };
    this.jobModeLock = jobModeLock;
    try {
      await this.create(drawMode, pngMode);
    } catch (error) {
      if (this.jobModeLock === jobModeLock) this.jobModeLock = null;
      throw error;
    }
  }

  releaseJob(jobId?: string, allowRetake = false): void {
    const ownedJobId =
      this.loadedJobId ??
      this.pendingFormalLoad?.request.jobId ??
      this.pendingLoad?.request.jobId ??
      this.pendingVideoBatches.values().next().value?.jobId ??
      this.pendingPngBatches.values().next().value?.jobId;
    if (jobId && ownedJobId && jobId !== ownedJobId) return;
    this.rawFrameBase = undefined;
    const lock = this.jobModeLock;
    this.jobModeLock = null;
    const window = this.getWindow();
    const retakeProjectId = jobId && this.lastVideoBatchLineage?.jobId === jobId ? this.lastVideoBatchLineage.projectId : null;
    const retake = allowRetake && !!jobId && this.canRetainDirectBatchWindow &&
      this.lastVideoBatchLineage?.jobId === jobId && this.retakeFits();
    // A queued observation may borrow the workers, but cannot extend their
    // lifetime to the much longer observation timeout. However, a warm retake
    // formal export temporarily yielding to an observation keeps the window warm.
    const formalHandoff = !allowRetake && this.formalReuseScopes > 0 &&
      (!lock?.borrowedRetake || this.canRetainDirectBatchWindow);
    const mayStay = allowRetake ? retake : formalHandoff;
    const retain = mayStay && lock?.kind === 'formal' && window &&
      !window.webContents.isCrashed?.() &&
      ((this.canRetainLoadedWindow && Boolean(this.loadedJobId)) || this.canRetainDirectBatchWindow) &&
      !this.pendingLoad && !this.pendingFormalLoad && !this.pendingFrame && !this.hasPendingAsyncWork();
    this.canRetainDirectBatchWindow = false;
    if (!retain) {
      this.retakeWindowProjectId = null;
      this.consecutiveRetakeCount = 0;
      this.retireWhenQuiet();
      return;
    }
    this.retiredWindowJobId = this.loadedJobId;
    this.loadedJobId = null; // released identity cannot request another frame
    this.canRetainLoadedWindow = false; // a fresh formal load must acknowledge
    this.cancelledJobIds.clear();
    this.clearFormalReuseIdle();
    const expire = () => {
      if (!this.jobModeLock && this.getWindow() === window) this.retireWhenQuiet();
    };
    let delay: number;
    if (retake) {
      // Keep the window and workers only. A different export must provide
      // its own frozen inputs, even if the same job id is submitted again.
      this.lastVideoBatchLineage = undefined;
      this.previousFormalMedia = undefined;
      if (lock.retakeSourceProjectId !== null && retakeProjectId !== null && lock.retakeSourceProjectId === retakeProjectId) {
        this.consecutiveRetakeCount++;
      } else {
        this.consecutiveRetakeCount = 0;
      }
      this.retakeWindowProjectId = retakeProjectId;
      delay = Math.min(
        this.directRetakeMaxIdleMs,
        this.directRetakeIdleMs * (2 ** Math.min(this.consecutiveRetakeCount, 4)),
      );
      this.retakePressure = setInterval(() => {
        if (!this.retakeFits()) expire();
      }, 1_000).unref();
    } else {
      delay = lock.borrowedRetake ? Math.min(this.formalReuseIdleMs, this.directRetakeIdleMs) : this.formalReuseIdleMs;
      if (!lock.borrowedRetake) {
        this.retakeWindowProjectId = null;
        this.consecutiveRetakeCount = 0;
      }
    }
    this.formalReuseIdle = setTimeout(expire, delay);
    this.formalReuseIdle.unref();
  }

  getWindow(): BrowserWindow | null {
    return this.window && !this.window.isDestroyed() ? this.window : null;
  }

  async create(
    drawMode: ExportDrawMode = 'legacy-raf',
    pngMode: ExportPngMode = 'legacy-blob',
  ): Promise<BrowserWindow> {
    const existingWindow = this.getWindow();
    if (existingWindow) {
      if (this.windowDrawMode !== drawMode || this.windowPngMode !== pngMode) {
        if (
          this.jobModeLock &&
          (this.jobModeLock.drawMode !== drawMode ||
            this.jobModeLock.pngMode !== pngMode)
        ) {
          throw new Error(
            'Hidden window export modes cannot change during a Job.',
          );
        }
        // Supersede an incompatible warmup before installing a new ready handshake.
        this.close();
      } else {
        return this.creatingWindow ?? existingWindow;
      }
    }
    if (this.creatingWindow && this.windowDrawMode === drawMode && this.windowPngMode === pngMode) {
      return this.creatingWindow;
    }

    let resolveCreating!: (win: BrowserWindow) => void;
    let rejectCreating!: (err: unknown) => void;
    const creating = new Promise<BrowserWindow>((resolve, reject) => {
      resolveCreating = resolve;
      rejectCreating = reject;
    });
    void creating.catch(() => undefined);
    this.creatingWindow = creating;

    const readyPromise = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
      this.readyTimeout = setTimeout(() => {
        reject(new Error('Hidden window ready handshake timed out.'));
      }, READY_TIMEOUT_MS);
    });

    // Closing during navigation can reject the handshake before loadFile settles.
    void readyPromise.catch(() => undefined);
    const window = new BrowserWindow({
      width: 640,
      height: 360,
      show: false,
      skipTaskbar: true,
      webPreferences: {
        preload: path.join(preloadDir, 'hidden.js'),
        // This window exists to produce frames while hidden. Chromium's
        // background clock can otherwise delay every canvas blob by a second.
        backgroundThrottling: false,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    this.window = window;
    this.windowDrawMode = drawMode;
    this.windowPngMode = pngMode;

    window.once('closed', () => {
      if (this.window !== window) return;
      this.lastStill = undefined;
    this.lastVideoBatchLineage = undefined;
      this.window = null;
      this.windowDrawMode = null;
      this.windowPngMode = null;
      this.loadedJobId = null;
      this.retiredWindowJobId = null;
      this.canRetainLoadedWindow = false;
      this.canRetainDirectBatchWindow = false;
      this.previousFormalMedia = undefined;
      this.lastVideoBatchLineage = undefined;
      this.retakeWindowProjectId = null;
      this.consecutiveRetakeCount = 0;
      this.clearFormalReuseIdle();
      this.rejectReady(new Error('Hidden window closed before ready.'));
      this.rejectPendingRequests(
        new Error('Hidden window closed during frame export.'),
      );
    });

    try {
      const developmentUrl = process.env.VITE_DEV_SERVER_URL;
      if (developmentUrl) {
        const hiddenUrl = new URL('hidden.html', developmentUrl);
        hiddenUrl.searchParams.set(EXPORT_DRAW_MODE_QUERY_PARAM, drawMode);
        hiddenUrl.searchParams.set(EXPORT_PNG_MODE_QUERY_PARAM, pngMode);
        if (this.targetPreference) hiddenUrl.searchParams.set(EXPORT_DIRECT_TARGET_QUERY_PARAM, this.targetPreference);
        if (this.dirtyRects) hiddenUrl.searchParams.set(EXPORT_DIRTY_RECTS_QUERY_PARAM, 'true');
        if (this.frameTiming) {
          hiddenUrl.searchParams.set(EXPORT_FRAME_TIMING_QUERY_PARAM, 'true');
        }
        if (process.env.PANDA_STAGE_EXPORT_DIRECT_PAINTER === '0') {
          hiddenUrl.searchParams.set('directPainter', '0');
        }
        await window.loadURL(hiddenUrl.toString());
      } else {
        const query = {
          [EXPORT_DRAW_MODE_QUERY_PARAM]: drawMode,
          [EXPORT_PNG_MODE_QUERY_PARAM]: pngMode,
          ...(this.targetPreference ? { [EXPORT_DIRECT_TARGET_QUERY_PARAM]: this.targetPreference } : {}),
          ...(this.dirtyRects ? { [EXPORT_DIRTY_RECTS_QUERY_PARAM]: 'true' } : {}),
          ...(this.frameTiming
            ? { [EXPORT_FRAME_TIMING_QUERY_PARAM]: 'true' }
            : {}),
          ...(process.env.PANDA_STAGE_EXPORT_DIRECT_PAINTER === '0'
            ? { directPainter: '0' }
            : {}),
        };
        await window.loadFile(
          path.join(rendererDir, 'hidden.html'),
          { query },
        );
      }

      await readyPromise;
      console.info(
        `Hidden window ready (webContents=${window.webContents.id}).`,
      );
      if (this.creatingWindow === creating) this.creatingWindow = null;
      resolveCreating(window);
      return window;
    } catch (error) {
      if (this.creatingWindow === creating) this.creatingWindow = null;
      rejectCreating(error);
      if (this.window === window) this.close();
      throw error;
    }
  }

  async loadProbe(
    rawRequest: ExportLoadProbeRequest,
  ): Promise<ExportProbeLoaded> {
    const request = ExportLoadProbeRequestSchema.parse(rawRequest);
    this.cancelledJobIds.delete(request.jobId);
    const window = this.requireWindow();
    if (this.pendingLoad || this.pendingFormalLoad || this.pendingFrame) {
      throw new Error('Hidden window is busy with another export request.');
    }

    this.canRetainLoadedWindow = false;
    this.previousFormalMedia = undefined;
    this.loadedJobId = null;

    const promise = new Promise<ExportProbeLoaded>((resolve, reject) => {
      this.pendingLoad = {
        request,
        resolve,
        reject,
        timeout: setTimeout(() => {
          this.pendingLoad = null;
          reject(
            new Error(`Job ${request.jobId} probe-load handshake timed out.`),
          );
        }, LOAD_TIMEOUT_MS),
      };
    });
    window.webContents.send(IPC_CHANNELS.EXPORT_LOAD_PROBE, request);
    return promise;
  }

  async loadFormal(
    rawRequest: ExportLoadFormalRequest,
  ): Promise<FormalLoadAck> {
    const request = ExportLoadFormalRequestSchema.parse(rawRequest) as ExportLoadFormalRequest;
    console.info('Hidden formal export draw mode selected.', {
      jobId: request.jobId,
      drawMode: this.windowDrawMode,
      pngMode: this.windowPngMode,
    });
    console.info(
      'PANDA_STAGE_O2_JOB_MODE ' +
        JSON.stringify({
          jobId: request.jobId,
          drawMode: this.windowDrawMode,
          pngMode: this.windowPngMode,
        }),
    );
    this.cancelledJobIds.delete(request.jobId);
    if (this.pendingLoad || this.pendingFormalLoad || this.pendingFrame) {
      throw new Error('Hidden window is busy with another export request.');
    }

    // Fallback encoders can retry the same Job and frame numbers. A fresh
    // webContents is the generation fence for a same-ID retry, not just the
    // on-wire job or attempt fields. G handoffs to a different ID stay warm.
    if (this.retiredWindowJobId === request.jobId) await this.reopenForFormalLoad(request.jobId);

    const initialWindow = this.requireWindow();
    const lock = this.jobModeLock;
    const plan: ReturnType<typeof planFormalMediaTransport> = this.formalReuseScopes > 0 && lock?.kind === 'formal'
      ? planFormalMediaTransport(request, this.previousFormalMedia) : { request, next: undefined };
    const wire = !plan.next && request.rgbaAttemptId ? { ...plan.request, releaseSources: true as const } : plan.request;
    const ack = await this.sendFormalLoad(initialWindow, wire, plan.next);
    if (ack.acknowledged) return ack;

    // A previous generation may have been dropped (e.g. reload). Main still
    // owns the complete frozen payload. Repair once with a fresh sender and
    // full bytes before any frame is accepted; never discard asset identities.
    if (!plan.request.retainedMedia || !lock || this.jobModeLock !== lock ||
      this.getWindow() !== initialWindow || this.cancelledJobIds.has(request.jobId)) {
      throw new Error('The inherited formal media load lost its render lease.');
    }
    await this.reopenForFormalLoad(request.jobId);
    const fallbackPlan = this.formalReuseScopes > 0 ? planFormalMediaTransport(request, undefined) : { request, next: undefined };
    const fallback = await this.sendFormalLoad(this.requireWindow(), fallbackPlan.request, fallbackPlan.next);
    if (!fallback.acknowledged) throw new Error('The renderer rejected a full formal media load.');
    return fallback;
  }

  private async reopenForFormalLoad(jobId: string): Promise<void> {
    const lock = this.jobModeLock;
    if (!lock) throw new Error('A formal retry requires an active render lease.');
    this.close();
    await this.create(lock.drawMode, lock.pngMode);
    if (this.jobModeLock !== lock || this.cancelledJobIds.has(jobId)) {
      throw new Error('The formal retry lost its render lease.');
    }
  }

  private sendFormalLoad(window: BrowserWindow, request: HiddenExportLoadFormalRequest, nextMediaLineage?: FormalMediaLineage): Promise<ExportFormalLoaded> {
    this.retiredWindowJobId = null;
    this.canRetainLoadedWindow = false;
    this.previousFormalMedia = undefined;
    this.loadedJobId = null;
    this.formalLoadVisualGeneration = this.visualCacheGeneration;
    const promise = new Promise<ExportFormalLoaded>((resolve, reject) => {
      this.pendingFormalLoad = {
        request,
        nextMediaLineage,
        resolve,
        reject,
        timeout: setTimeout(() => {
          if (this.pendingFormalLoad?.request !== request) return;
          this.pendingFormalLoad = null;
          reject(
            new Error(`Job ${request.jobId} formal-load handshake timed out.`),
          );
        }, LOAD_TIMEOUT_MS),
      };
    });
    try { window.webContents.send(IPC_CHANNELS.EXPORT_LOAD_FORMAL, request); }
    catch (error) {
      const pending = this.pendingFormalLoad;
      if (pending?.request === request) {
        clearTimeout(pending.timeout);
        this.pendingFormalLoad = null;
        pending.reject(error instanceof Error ? error : new Error('The formal media load could not be sent.'));
      }
    }
    return promise;
  }

  async renderFrame(
    rawRequest: ExportRenderFrameRequest & { acceptRgbParts?: boolean },
    retryBase?: RawBaseProof,
  ): Promise<ExportFrameReady> {
    // Main-process storage preference only. Never forward it over IPC.
    const { acceptRgbParts, ...wireRequest } = rawRequest;
    const request = ExportRenderFrameRequestSchema.parse(wireRequest);
    const window = this.requireWindow();
    if (this.loadedJobId !== request.jobId) {
      throw new Error(`Hidden window has not loaded Job ${request.jobId}.`);
    }
    if (this.pendingLoad || this.pendingFormalLoad || this.pendingFrame) {
      throw new Error('Hidden window is busy with another export request.');
    }
    const base = this.rawFrameBase;
    const offerBase = !retryBase && this.dirtyRects && this.windowDrawMode === 'explicit-sync' && !this.directTargetOutput &&
      request.rgbaAttemptId && base?.rgbaAttemptId === request.rgbaAttemptId &&
      base.jobId === request.jobId && base.frameIndex < request.frameIndex;
    if (offerBase) request.rgbaBaseFrameIndex = base.frameIndex;
    else {
      delete request.rgbaBaseFrameIndex;
      this.rawFrameBase = undefined;
    }

    const promise = new Promise<ExportFrameReady>((resolve, reject) => {
      this.pendingFrame = {
        request, acceptRgbParts,
        retryBase,
        ...(offerBase && { offeredBase: { generation: this.visualCacheGeneration, width: base.width, height: base.height } }),
        resolve,
        reject,
        timeout: setTimeout(() => {
          if (this.pendingFrame?.request !== request) return;
          this.pendingFrame = null;
          this.selectFallbacksForNextFormalJob();
          reject(
            new Error(
              `Job ${request.jobId} frame ${request.frameIndex} render timed out.`,
            ),
          );
        }, FRAME_TIMEOUT_MS),
      };
    });
    window.webContents.send(IPC_CHANNELS.EXPORT_RENDER_FRAME, request);
    return promise;
  }

  markReady(senderId: number): void {
    this.assertSender(senderId);
    this.clearReadyTimeout();
    this.readyResolve?.();
    this.clearReadyCallbacks();
  }

  markProbeLoaded(senderId: number, rawPayload: ExportProbeLoaded): void {
    this.assertSender(senderId);
    const payload = ExportProbeLoadedSchema.parse(rawPayload);
    if (this.cancelledJobIds.has(payload.jobId)) return;
    const pending = this.pendingLoad;
    if (!pending || pending.request.jobId !== payload.jobId) {
      throw new Error(`Unexpected probe-loaded response for Job ${payload.jobId}.`);
    }

    clearTimeout(pending.timeout);
    this.pendingLoad = null;
    this.loadedJobId = payload.jobId;
    pending.resolve(payload);
  }

  markFormalLoaded(senderId: number, rawPayload: ExportFormalLoaded): void {
    this.assertSender(senderId);
    const payload = ExportFormalLoadedSchema.parse(rawPayload);
    if (this.cancelledJobIds.has(payload.jobId)) return;
    const pending = this.pendingFormalLoad;
    if (!pending || pending.request.jobId !== payload.jobId) {
      throw new Error(`Unexpected formal-loaded response for Job ${payload.jobId}.`);
    }
    clearTimeout(pending.timeout);
    this.pendingFormalLoad = null;
    if (!payload.acknowledged) {
      if (!pending.request.retainedMedia) pending.reject(new Error('The renderer rejected a full formal media load.'));
      else pending.resolve(payload);
      return;
    }
    this.loadedJobId = payload.jobId;
    this.canRetainLoadedWindow = this.formalLoadVisualGeneration === this.visualCacheGeneration;
    if (this.canRetainLoadedWindow && this.formalReuseScopes > 0) this.previousFormalMedia = pending.nextMediaLineage;
    pending.resolve(payload);
  }

  markFrameReady(senderId: number, rawPayload: ExportFrameTransportReady): void {
    this.assertSender(senderId);
    let payload = ExportFrameTransportReadySchema.parse(rawPayload);
    if (this.cancelledJobIds.has(payload.jobId)) return;
    const pending = this.pendingFrame;
    if (
      !pending ||
      pending.request.jobId !== payload.jobId ||
      pending.request.frameIndex !== payload.frameIndex ||
      pending.request.timeMs !== payload.timeMs ||
      pending.request.shotId !== payload.shotId ||
      pending.request.shotLocalTimeMs !== payload.shotLocalTimeMs
    ) {
      throw new Error(
        `Unexpected frame-ready response for Job ${payload.jobId}, frame ${payload.frameIndex}.`,
      );
    }

    if ('rgbOffset' in payload) {
      const { rgbBytes, rgbOffset, ...meta } = payload;
      const size = meta.width * meta.height * 3;
      const parts = pending.rgbParts;
      if (pending.request.readCanvas !== 'rgb24' || pending.request.rgbaAttemptId !== meta.rgbaAttemptId ||
          rgbOffset !== (parts?.next ?? 0) || (parts && (parts.width !== meta.width || parts.size !== size))) {
        clearTimeout(pending.timeout);
        this.pendingFrame = null;
        this.canRetainLoadedWindow = false;
        pending.reject(new Error('Unexpected RGB part for the active frame.'));
        return;
      }
      const next = rgbOffset + rgbBytes.byteLength; // Releasing a part detaches its storage.
      const buffer = parts?.buffer ?? (pending.acceptRgbParts ? [] : new Uint8Array(size));
      if (Array.isArray(buffer)) {
        buffer.push(rgbBytes);
      } else {
        buffer.set(rgbBytes, rgbOffset);
        releaseExportBuffer(rgbBytes);
      }
      if (next < size) {
        pending.rgbParts = { buffer, next, size, width: meta.width };
        return;
      }
      // Only expose complete, ordered frames. Readers of rgbBytes still get
      // one contiguous raster, including the cache and recovery paths.
      if (Array.isArray(buffer)) {
        const rgbParts = new RgbParts(buffer);
        const complete = { ...meta, rgbParts, get rgbBytes() { return rgbParts.join(); } };
        payload = complete;
      } else {
        payload = { ...meta, rgbBytes: buffer };
      }
    }

    clearTimeout(pending.timeout);
    this.pendingFrame = null;
    if (pending.retryBase && pending.retryBase.generation !== this.visualCacheGeneration) {
      this.canRetainLoadedWindow = false;
      pending.reject(new Error('The visual environment changed during the full RGBA fallback.'));
      return;
    }
    const responseAttempt = 'rgbaAttemptId' in payload ? payload.rgbaAttemptId : undefined;
    if (pending.request.rgbaAttemptId !== responseAttempt ||
        (pending.request.readCanvas === 'rgb24') !== ('rgbBytes' in payload)) {
      this.canRetainLoadedWindow = false;
      pending.reject(new Error('Frame payload did not match the active export transport.'));
      return;
    }
    if (pending.retryBase && !('rgbaPatch' in payload) && (!('rgbaBytes' in payload) || payload.width !== pending.retryBase.width ||
        payload.height !== pending.retryBase.height)) {
      this.rawFrameBase = undefined;
      this.canRetainLoadedWindow = false;
      pending.reject(new Error('Full RGBA fallback did not return a full frame matching the accepted base size.'));
      return;
    }
    if ('rgbaPatch' in payload) {
      const base = this.rawFrameBase;
      if (!base || !pending.offeredBase || pending.offeredBase.generation !== this.visualCacheGeneration || payload.rgbaBaseFrameIndex !== pending.request.rgbaBaseFrameIndex || payload.rgbaBaseFrameIndex !== base.frameIndex ||
          payload.jobId !== base.jobId || payload.rgbaAttemptId !== base.rgbaAttemptId ||
          payload.width !== base.width || payload.height !== base.height ||
          payload.width !== pending.offeredBase.width || payload.height !== pending.offeredBase.height) {
        this.rawFrameBase = undefined;
        this.canRetainLoadedWindow = false;
        // Retry precisely this slot once with no offered base. The original
        // request retains only the base's size/generation, not its pixels.
        // A missing base in the same generation can be refetched; a visual
        // environment change invalidates that renderer's capture instead.
        const proof = pending.offeredBase;
        if (!proof || proof.generation !== this.visualCacheGeneration || pending.request.rgbaBaseFrameIndex === undefined) {
          pending.reject(new Error('Hidden RGBA patch does not match the accepted base frame.'));
          return;
        }
        const retry = { ...pending.request };
        delete retry.rgbaBaseFrameIndex;
        const discardedBytes = payload.rgbaPatch?.bytes.byteLength ?? 0;
        void this.renderFrame(retry, proof).then(frame => {
          if (proof.generation !== this.visualCacheGeneration)
            throw Error('The visual environment changed during the full RGBA fallback.');
          if (!('rgbaBytes' in frame)) throw Error('Full RGBA fallback did not return a full frame.');
          const raster = frame.rasterCapture;
          pending.resolve({ ...frame, rasterCapture: {
            paint: raster?.paint ?? 'unknown', composition: raster?.composition ?? 'unknown',
            readback: 'full-raw', rejectedPatchBytes: discardedBytes,
          } });
        }).catch(pending.reject);
        return;
      }
      const { rgbaPatch, ...identity } = payload;
      const { jobId, frameIndex, timeMs, shotId, shotLocalTimeMs, width, height, rgbaAttemptId } = identity;
      // The encoder or a frame checkpoint can still hold the old immutable
      // bytes. Only allocate a new full buffer if pixels actually changed.
      const rgbaBytes = rgbaPatch ? Uint8Array.from(base.rgbaBytes) : base.rgbaBytes;
      if (rgbaPatch) for (let row = 0; row < rgbaPatch.height; row++) {
        const rowBytes = rgbaPatch.width * 4;
        rgbaBytes.set(rgbaPatch.bytes.subarray(row * rowBytes, (row + 1) * rowBytes),
          ((rgbaPatch.y + row) * identity.width + rgbaPatch.x) * 4);
      }
      const complete = { jobId, frameIndex, timeMs, shotId, shotLocalTimeMs, width, height, rgbaAttemptId, rgbaBytes,
        ...(identity.captureTiming && { captureTiming: identity.captureTiming }),
        ...(identity.rasterCapture && { rasterCapture: identity.rasterCapture }) };
      this.rawFrameBase = complete;
      pending.resolve(complete);
      return;
    }
    if (pending.offeredBase && pending.offeredBase.generation !== this.visualCacheGeneration) {
      this.rawFrameBase = undefined;
      this.canRetainLoadedWindow = false;
      pending.reject(new Error('The visual environment changed after the RGBA base offer.'));
      return;
    }
    this.rawFrameBase = this.dirtyRects && !this.directTargetOutput && this.windowDrawMode === 'explicit-sync' &&
      'rgbaBytes' in payload ? payload : undefined;
    pending.resolve(payload);
  }

  markFrameFailed(senderId: number, rawPayload: ExportFrameFailed): void {
    this.assertSender(senderId);
    const payload = ExportFrameFailedSchema.parse(rawPayload);
    if (this.cancelledJobIds.has(payload.jobId)) return;
    const pending = this.pendingFrame;
    if (
      !pending ||
      pending.request.jobId !== payload.jobId ||
      pending.request.frameIndex !== payload.frameIndex ||
      pending.request.timeMs !== payload.timeMs ||
      pending.request.shotId !== payload.shotId ||
      pending.request.shotLocalTimeMs !== payload.shotLocalTimeMs
    ) {
      throw new Error(
        `Unexpected frame-failed response for Job ${payload.jobId}, frame ${payload.frameIndex}.`,
      );
    }

    this.selectFallbacksForNextFormalJob();

    clearTimeout(pending.timeout);
    this.pendingFrame = null;
    pending.reject(
      new Error(
        `Job ${payload.jobId} frame ${payload.frameIndex} failed: ${payload.error}`,
      ),
    );
  }

  cancelJob(jobId: string): boolean {
    let hasPendingBatch = false;
    for (const pending of this.pendingVideoBatches.values()) {
      if (pending.jobId === jobId) { hasPendingBatch = true; break; }
    }
    if (!hasPendingBatch) {
      for (const pending of this.pendingPngBatches.values()) {
        if (pending.jobId === jobId) { hasPendingBatch = true; break; }
      }
    }
    const ownsJob =
      this.loadedJobId === jobId ||
      this.pendingLoad?.request.jobId === jobId ||
      this.pendingFormalLoad?.request.jobId === jobId ||
      this.pendingFrame?.request.jobId === jobId ||
      hasPendingBatch;
    if (ownsJob) {
      this.canRetainLoadedWindow = false;
      this.canRetainDirectBatchWindow = false;
      this.previousFormalMedia = undefined;
      this.lastVideoBatchLineage = undefined;
    }
    this.cancelledJobIds.add(jobId);

    const window = this.getWindow();
    if (window) {
      try {
        window.webContents.send(IPC_CHANNELS.EXPORT_CANCEL_RENDER, { jobId });
      } catch {
        /* ignore */
      }
    }

    const cancellation = new Error(
      `Export Job ${jobId}: hidden rendering cancelled.`,
    );
    if (this.pendingLoad?.request.jobId === jobId) {
      clearTimeout(this.pendingLoad.timeout);
      this.pendingLoad.reject(cancellation);
      this.pendingLoad = null;
    }
    if (this.pendingFormalLoad?.request.jobId === jobId) {
      clearTimeout(this.pendingFormalLoad.timeout);
      this.pendingFormalLoad.reject(cancellation);
      this.pendingFormalLoad = null;
    }
    if (this.pendingFrame?.request.jobId === jobId) {
      clearTimeout(this.pendingFrame.timeout);
      this.pendingFrame.reject(cancellation);
      this.pendingFrame = null;
    }
    for (const [requestId, pending] of this.pendingVideoBatches) {
      if (pending.jobId === jobId) {
        clearTimeout(pending.timeout);
        this.pendingVideoBatches.delete(requestId);
        pending.reject(cancellation);
      }
    }
    for (const [requestId, pending] of this.pendingPngBatches) {
      if (pending.jobId === jobId) {
        clearTimeout(pending.timeout);
        this.pendingPngBatches.delete(requestId);
        pending.reject(cancellation);
      }
    }
    if (this.loadedJobId === jobId) {
      this.loadedJobId = null;
    }
    this.maybeCloseAfterPendingWork();
    return ownsJob;
  }

  close(): void {
    this.rawFrameBase = undefined;
    this.clearFormalReuseIdle();
    this.canRetainLoadedWindow = false;
    this.previousFormalMedia = undefined;
    const cleanupError = new Error('Hidden window closed during cleanup.');
    this.rejectReady(cleanupError);
    this.rejectPendingRequests(cleanupError);
    this.loadedJobId = null;
    this.windowDrawMode = null;
    this.windowPngMode = null;
    this.retiredWindowJobId = null;
    this.cancelledJobIds.clear();
    const window = this.getWindow();
    this.lastStill = undefined;
    this.lastVideoBatchLineage = undefined;
    this.retakeWindowProjectId = null;
    this.consecutiveRetakeCount = 0;
    this.window = null;
    if (window) {
      window.destroy();
    }
  }

  private requireWindow(): BrowserWindow {
    const window = this.getWindow();
    if (!window) {
      throw new Error('Hidden window is unavailable.');
    }
    return window;
  }

  private selectFallbacksForNextFormalJob(): void {
    this.canRetainLoadedWindow = false;
    if (this.windowDrawMode === 'explicit-sync') {
      // The current Job still fails and is cleaned up. Only the next formal
      // Job may use the retained rAF mode.
      this.nextFormalDrawMode = 'legacy-raf';
    }
    if (this.windowPngMode === 'worker-png') {
      // PNG mode rolls back independently and only for a later formal Job.
      this.nextFormalPngMode = 'legacy-blob';
    }
  }

  private assertSender(senderId: number): void {
    const window = this.requireWindow();
    if (window.webContents.id !== senderId) {
      throw new Error('Hidden export response came from an unknown sender.');
    }
  }

  async encodeAacAudio(
    pcmBytes: Uint8Array,
    sampleRate: 48_000,
    channels: 2,
    bitrate: number,
    signal?: AbortSignal,
  ): Promise<Extract<ExportEncodeAacResult, { ok: true }> | null> {
    signal?.throwIfAborted();
    let window = this.creatingWindow ? await this.creatingWindow.catch(() => null) : this.getWindow();
    if (!window) {
      try {
        window = await this.create(this.nextFormalDrawMode, this.nextFormalPngMode);
      } catch {
        return null;
      }
    }
    if (signal?.aborted || window.isDestroyed()) return null;
    const requestId = randomUUID();
    const request = ExportEncodeAacRequestSchema.parse({
      requestId,
      sampleRate,
      channels,
      bitrate,
      pcmBytes,
    });
    const response = await new Promise<ExportEncodeAacResult>((resolve, reject) => {
      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        const entry = this.pendingAacEncodes.get(requestId);
        if (entry) {
          clearTimeout(entry.timeout);
          this.pendingAacEncodes.delete(requestId);
        }
        reject(signal?.reason instanceof Error ? signal.reason : new Error('AAC encode aborted.'));
      };
      const timeout = setTimeout(() => {
        cleanup();
        this.pendingAacEncodes.delete(requestId);
        reject(new Error('Hidden AAC encode timed out.'));
      }, 20_000);
      timeout.unref();
      this.pendingAacEncodes.set(requestId, {
        resolve: (value) => { cleanup(); resolve(value); },
        reject: (err) => { cleanup(); reject(err); },
        timeout,
      });
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        window.webContents.send(IPC_CHANNELS.EXPORT_ENCODE_AAC, request);
      } catch (error) {
        const entry = this.pendingAacEncodes.get(requestId);
        if (entry) {
          clearTimeout(entry.timeout);
          this.pendingAacEncodes.delete(requestId);
          entry.reject(error instanceof Error ? error : new Error('Failed to send AAC encode request.'));
        }
      }
    }).catch(() => null);
    if (!response || !response.ok) {
      this.maybeCloseAfterPendingWork();
      return null;
    }
    return response;
  }

  markAacEncoded(senderId: number, rawPayload: ExportEncodeAacResult): void {
    this.assertSender(senderId);
    const payload = ExportEncodeAacResultSchema.parse(rawPayload);
    const pending = this.pendingAacEncodes.get(payload.requestId);
    if (!pending) return;
    clearTimeout(pending.timeout);
    this.pendingAacEncodes.delete(payload.requestId);
    pending.resolve(payload);
    this.maybeCloseAfterPendingWork();
  }

  readonly supportsSegmentStreaming = true;

  async acceptVideoSegment(senderId: number, delivery: ExportVideoSegmentDelivery): Promise<boolean> {
    this.assertSender(senderId);
    const pending = this.pendingVideoBatches.get(delivery.requestId);
    if (!pending?.acceptSegment || pending.jobId !== delivery.jobId || this.cancelledJobIds.has(delivery.jobId)) return false;
    return pending.acceptSegment(delivery.segment);
  }

  async encodeDirectVideoBatch(
    rawRequest: Omit<ExportEncodeVideoBatchRequest, 'requestId'>,
    signal?: AbortSignal,
    acceptSegment?: AcceptVideoSegment,
  ): Promise<ExportEncodeVideoBatchResult> {
    signal?.throwIfAborted();
    if (this.cancelledJobIds.has(rawRequest.jobId)) {
      throw new Error(`Export Job ${rawRequest.jobId}: hidden rendering cancelled.`);
    }
    let window = this.creatingWindow ? await this.creatingWindow.catch(() => null) : this.getWindow();
    if (!window) {
      window = await this.create(this.nextFormalDrawMode, this.nextFormalPngMode);
    }
    if (signal?.aborted || this.cancelledJobIds.has(rawRequest.jobId) || window.isDestroyed()) {
      return {
        requestId: randomUUID(),
        jobId: rawRequest.jobId,
        ok: false,
        error: 'Hidden window unavailable for direct video batch.',
      };
    }
    const requestId = randomUUID();
    const lineage = this.lastVideoBatchLineage;
    const canElideWirePayload =
      !rawRequest.rawSegment &&
      rawRequest.previousRequestId !== undefined &&
      lineage !== undefined &&
      lineage.window === window &&
      lineage.jobId === rawRequest.jobId &&
      lineage.requestId === rawRequest.previousRequestId &&
      lineage.project === rawRequest.project &&
      lineage.media === rawRequest.media;
    const wireRequest = canElideWirePayload
      ? {
          ...rawRequest,
          project: undefined,
          media: undefined,
          requestId,
        }
      : {
          ...rawRequest,
          requestId,
        };
    const request = ExportEncodeVideoBatchRequestSchema.parse(wireRequest);
    const timeoutMs = Math.max(60_000, rawRequest.segments.length * 15_000);
    return new Promise<ExportEncodeVideoBatchResult>((resolve, reject) => {
      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort);
      };
      const sendCancel = () => {
        this.lastVideoBatchLineage = undefined;
        try {
          if (!window.isDestroyed()) {
            window.webContents.send(IPC_CHANNELS.EXPORT_CANCEL_RENDER, { jobId: rawRequest.jobId });
          }
        } catch {
          /* ignore */
        }
      };
      const onAbort = () => {
        const entry = this.pendingVideoBatches.get(requestId);
        if (entry) {
          clearTimeout(entry.timeout);
          this.pendingVideoBatches.delete(requestId);
        }
        sendCancel();
        this.maybeCloseAfterPendingWork();
        reject(signal?.reason instanceof Error ? signal.reason : new Error('Direct video batch aborted.'));
      };
      const timeout = setTimeout(() => {
        cleanup();
        this.pendingVideoBatches.delete(requestId);
        sendCancel();
        this.maybeCloseAfterPendingWork();
        reject(new Error('Hidden direct video batch timed out.'));
      }, timeoutMs);
      timeout.unref();
      this.pendingVideoBatches.set(requestId, {
        acceptSegment,
        jobId: rawRequest.jobId,
        resolve: (value) => {
          cleanup();
          if (value.ok && !rawRequest.rawSegment && rawRequest.project !== undefined && rawRequest.media !== undefined) {
            const rawProjectId = (rawRequest.project as { id?: unknown }).id;
            const projectId = typeof rawProjectId === 'string'
              ? rawProjectId
              : lineage?.jobId === rawRequest.jobId ? lineage.projectId : null;
            this.lastVideoBatchLineage = {
              window,
              jobId: rawRequest.jobId,
              requestId: value.requestId,
              projectId,
              project: rawRequest.project,
              media: rawRequest.media,
            };
          } else if (!value.ok) {
            this.lastVideoBatchLineage = undefined;
          }
          resolve(value);
        },
        reject: (err) => {
          cleanup();
          this.lastVideoBatchLineage = undefined;
          reject(err);
        },
        timeout,
      });
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        // Direct video takes over the PNG workers even when the encoder
        // subsequently declines. The next observation needs a full input.
        this.lastStill = undefined;
    this.lastVideoBatchLineage = undefined;
        window.webContents.send(IPC_CHANNELS.EXPORT_ENCODE_VIDEO_BATCH, request);
      } catch (error) {
        const entry = this.pendingVideoBatches.get(requestId);
        if (entry) {
          clearTimeout(entry.timeout);
          this.pendingVideoBatches.delete(requestId);
          this.maybeCloseAfterPendingWork();
          entry.reject(error instanceof Error ? error : new Error('Failed to send direct video batch request.'));
        }
      }
    });
  }

  markVideoBatchEncoded(senderId: number, rawPayload: ExportEncodeVideoBatchResult): void {
    this.assertSender(senderId);
    const payload = ExportEncodeVideoBatchResultSchema.parse(rawPayload);
    if (this.cancelledJobIds.has(payload.jobId)) {
      this.maybeCloseAfterPendingWork();
      return;
    }
    const pending = this.pendingVideoBatches.get(payload.requestId);
    if (!pending) return;
    if (pending.jobId !== payload.jobId) {
      throw new Error(`Unexpected video-batch response jobId ${payload.jobId} for request ${payload.requestId}.`);
    }
    clearTimeout(pending.timeout);
    this.pendingVideoBatches.delete(payload.requestId);
    if (payload.ok && this.jobModeLock?.kind === 'formal') {
      this.canRetainDirectBatchWindow = true;
    }
    pending.resolve(payload);
    this.maybeCloseAfterPendingWork();
  }

  private lastStill?: ExportEncodePngBatchRequest;

  async encodeDirectPngBatch(
    rawRequest: Omit<ExportEncodePngBatchRequest, 'requestId'>,
    signal?: AbortSignal,
    observationRepair = false,
  ): Promise<ExportEncodePngBatchResult> {
    signal?.throwIfAborted();
    if (this.cancelledJobIds.has(rawRequest.jobId)) {
      throw new Error(`Export Job ${rawRequest.jobId}: hidden rendering cancelled.`);
    }
    let window = this.creatingWindow ? await this.creatingWindow.catch(() => null) : this.getWindow();
    if (!window) {
      window = await this.create(this.nextFormalDrawMode, this.nextFormalPngMode);
    }
    if (signal?.aborted || this.cancelledJobIds.has(rawRequest.jobId) || window.isDestroyed()) {
      return {
        requestId: randomUUID(),
        jobId: rawRequest.jobId,
        ok: false,
        error: 'Hidden window unavailable for direct PNG batch.',
      };
    }
    const requestId = randomUUID();
    const previous = this.lastStill;
    this.lastStill = undefined;
    this.lastVideoBatchLineage = undefined;
    const continuation: PngOffsetRequest | undefined =
      observationRepair && previous && rawRequest.frames.length === 1
        ? extractPngOffsetContinuation(previous, rawRequest, requestId, Buffer.compare)
        : undefined;
    const request: ExportEncodePngBatchRequest = continuation
      ? { ...rawRequest, requestId }
      : (ExportEncodePngBatchRequestSchema.parse({ ...rawRequest, requestId }) as ExportEncodePngBatchRequest);
    const timeoutMs = Math.max(60_000, rawRequest.frames.length * 1_000);
    return new Promise<ExportEncodePngBatchResult>((resolve, reject) => {
      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort);
      };
      const sendCancel = () => {
        try {
          if (!window.isDestroyed()) {
            window.webContents.send(IPC_CHANNELS.EXPORT_CANCEL_RENDER, { jobId: rawRequest.jobId });
          }
        } catch {
          /* ignore */
        }
      };
      const onAbort = () => {
        const entry = this.pendingPngBatches.get(requestId);
        if (entry) {
          clearTimeout(entry.timeout);
          this.pendingPngBatches.delete(requestId);
        }
        sendCancel();
        this.maybeCloseAfterPendingWork();
        reject(signal?.reason instanceof Error ? signal.reason : new Error('Direct PNG batch aborted.'));
      };
      const timeout = setTimeout(() => {
        cleanup();
        this.pendingPngBatches.delete(requestId);
        sendCancel();
        this.maybeCloseAfterPendingWork();
        reject(new Error('Hidden direct PNG batch timed out.'));
      }, timeoutMs);
      timeout.unref();
      this.pendingPngBatches.set(requestId, {
        jobId: rawRequest.jobId,
        resolve: value => {
          cleanup();
          if (value.ok && observationRepair && request.project.shots.length === 1 &&
              request.media.reduce((n, m) => n + m.bytes.byteLength, 0) <= 8 * 1024 * 1024) {
            this.lastStill = continuation ? { ...request, media: previous!.media }
              : { ...request, media: request.media.map(m => ({ ...m, bytes: new Uint8Array(m.bytes) })) };
          }
          resolve(value);
        },
        reject: (err) => { cleanup(); reject(err); },
        timeout,
      });
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        window.webContents.send(IPC_CHANNELS.EXPORT_ENCODE_PNG_BATCH, continuation ?? request);
      } catch (error) {
        const entry = this.pendingPngBatches.get(requestId);
        if (entry) {
          clearTimeout(entry.timeout);
          this.pendingPngBatches.delete(requestId);
          this.maybeCloseAfterPendingWork();
          entry.reject(error instanceof Error ? error : new Error('Failed to send direct PNG batch request.'));
        }
      }
    });
  }

  markPngBatchEncoded(senderId: number, rawPayload: ExportEncodePngBatchResult): void {
    this.assertSender(senderId);
    const payload = ExportEncodePngBatchResultSchema.parse(rawPayload);
    if (this.cancelledJobIds.has(payload.jobId)) {
      this.maybeCloseAfterPendingWork();
      return;
    }
    const pending = this.pendingPngBatches.get(payload.requestId);
    if (!pending) return;
    if (pending.jobId !== payload.jobId) {
      throw new Error(`Unexpected png-batch response jobId ${payload.jobId} for request ${payload.requestId}.`);
    }
    clearTimeout(pending.timeout);
    this.pendingPngBatches.delete(payload.requestId);
    if (payload.ok && this.jobModeLock?.kind === 'formal') {
      this.canRetainDirectBatchWindow = true;
    }
    pending.resolve(payload);
    this.maybeCloseAfterPendingWork();
  }

  private hasPendingAsyncWork(): boolean {
    return (
      this.pendingAacEncodes.size > 0 ||
      this.pendingVideoBatches.size > 0 ||
      this.pendingPngBatches.size > 0
    );
  }

  private retireWhenQuiet(): void {
    this.clearFormalReuseIdle();
    this.closeAfterPendingWork = true;
    this.maybeCloseAfterPendingWork();
  }

  private maybeCloseAfterPendingWork(): void {
    if (this.closeAfterPendingWork && !this.hasPendingAsyncWork() && !this.jobModeLock) {
      this.closeAfterPendingWork = false;
      this.close();
    }
  }

  private rejectPendingRequests(error: Error): void {
    for (const [requestId, pending] of this.pendingAacEncodes) {
      clearTimeout(pending.timeout);
      pending.reject(error);
      this.pendingAacEncodes.delete(requestId);
    }
    for (const [requestId, pending] of this.pendingVideoBatches) {
      clearTimeout(pending.timeout);
      pending.reject(error);
      this.pendingVideoBatches.delete(requestId);
    }
    for (const [requestId, pending] of this.pendingPngBatches) {
      clearTimeout(pending.timeout);
      pending.reject(error);
      this.pendingPngBatches.delete(requestId);
    }
    if (this.pendingLoad) {
      clearTimeout(this.pendingLoad.timeout);
      this.pendingLoad.reject(error);
      this.pendingLoad = null;
    }
    if (this.pendingFrame) {
      clearTimeout(this.pendingFrame.timeout);
      this.pendingFrame.reject(error);
      this.pendingFrame = null;
    }
    if (this.pendingFormalLoad) {
      clearTimeout(this.pendingFormalLoad.timeout);
      this.pendingFormalLoad.reject(error);
      this.pendingFormalLoad = null;
    }
  }

  private rejectReady(error: Error): void {
    this.clearReadyTimeout();
    this.readyReject?.(error);
    this.clearReadyCallbacks();
  }

  private clearReadyTimeout(): void {
    if (this.readyTimeout) {
      clearTimeout(this.readyTimeout);
      this.readyTimeout = null;
    }
  }

  private clearReadyCallbacks(): void {
    this.readyResolve = null;
    this.readyReject = null;
  }
}
