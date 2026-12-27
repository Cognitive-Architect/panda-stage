/**
 * V2-R1 Static Snapshot — production rasterizer (sandboxed BrowserWindow).
 *
 * Issue #287 R1-B. This is the only place the Main-built SVG reaches a
 * renderer. The window is created with the same isolation posture proven
 * by the R0 research renderer and the production FLA parser window:
 *
 *   sandbox = true
 *   contextIsolation = true
 *   nodeIntegration = false
 *   no arbitrary renderer FS / network / ActionScript
 *
 * The renderer-side script (src/renderer/fla-import/fla-static-snapshot-renderer.ts)
 * draws the SVG onto a transparent canvas and returns PNG bytes. It never
 * sees the FLA source, only the SVG string we send it.
 */

import { BrowserWindow, type BrowserWindowConstructorOptions } from 'electron';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { IPC_CHANNELS } from '../../shared/ipc/channels';
import { FLA_STATIC_SNAPSHOT_LIMITS } from '../../shared/fla-static-snapshot-api';
import {
  finishFlaProfile,
  recordFlaProfileDuration,
  startFlaProfile,
} from '../../shared/fla-performance-profile';
import {
  FlaStaticSnapshotRasterizerError,
  type FlaStaticSnapshotRasterizeInput,
  type FlaStaticSnapshotRasterizeOutput,
  type FlaStaticSnapshotRasterizer,
} from './fla-static-snapshot-render-session';

export interface FlaStaticSnapshotWindowTiming {
  readyTimeoutMs: number;
  rasterizeWallTimeMs: number;
}

export interface FlaStaticSnapshotWindowFactory {
  create(options: BrowserWindowConstructorOptions): BrowserWindow;
}

const DEFAULT_TIMING: FlaStaticSnapshotWindowTiming = {
  readyTimeoutMs: 10_000,
  rasterizeWallTimeMs: FLA_STATIC_SNAPSHOT_LIMITS.previewWallTimeMs,
};

const DEFAULT_WINDOW_FACTORY: FlaStaticSnapshotWindowFactory = {
  create: (options) => new BrowserWindow(options),
};

interface PendingRasterize {
  resolve: (output: FlaStaticSnapshotRasterizeOutput) => void;
  reject: (error: Error) => void;
  wallTimer: NodeJS.Timeout;
  sentAt: number | null;
}

export class FlaStaticSnapshotWindowManager implements FlaStaticSnapshotRasterizer {
  private readonly timing: FlaStaticSnapshotWindowTiming;
  private readonly windowFactory: FlaStaticSnapshotWindowFactory;
  private window: BrowserWindow | null = null;
  private ready = false;
  private readyResolve: (() => void) | null = null;
  private readyTimer: NodeJS.Timeout | null = null;
  private readonly pending = new Map<string, PendingRasterize>();
  // E: the single in-flight raster job identity. Must equal the pending
  // map key; a different request id replaces it via forced window teardown.
  private activeRequestId: string | null = null;
  // Owner of the current hidden window across its full startup lifecycle
  // (spawning/loading/READY-wait), before the raster `pending` entry is
  // registered. Lets cancel/supersede/close settle the request even before
  // READY, and reject the outstanding ensureWindow()/READY wait.
  private owner: { requestId: string; rejectStartup: (error: Error) => void } | null = null;
  // Set once close() is called; forces any in-flight ensureWindow() to
  // reject immediately instead of hanging on the ready handshake.
  private disposed = false;

  constructor(
    timing: Partial<FlaStaticSnapshotWindowTiming> = {},
    windowFactory: FlaStaticSnapshotWindowFactory = DEFAULT_WINDOW_FACTORY,
  ) {
    this.timing = { ...DEFAULT_TIMING, ...timing };
    this.windowFactory = windowFactory;
  }

  isBusy() { return !!this.owner || !!this.activeRequestId || this.disposed; }

  async rasterize(input: FlaStaticSnapshotRasterizeInput): Promise<FlaStaticSnapshotRasterizeOutput> {
    if (this.disposed) {
      throw new FlaStaticSnapshotRasterizerError('RENDER_CANCELLED', 'Snapshot rasterizer closed');
    }
    const requestId = input.requestId;
    const wasWarm = Boolean(this.getWindow() && this.ready);
    const windowReadyStartedAt = startFlaProfile();
    let window: BrowserWindow;
    try {
      window = await this.ensureWindow(requestId);
    } catch (error) {
      finishFlaProfile('fla.preview.sandbox-window-ready', windowReadyStartedAt, {
        requestId,
        coldStart: !wasWarm,
        outcome: 'error',
      });
      throw error;
    }
    finishFlaProfile('fla.preview.sandbox-window-ready', windowReadyStartedAt, {
      requestId,
      coldStart: !wasWarm,
      outcome: 'ready',
    });
    if (this.window !== window || window.isDestroyed() || this.activeRequestId !== requestId) {
      throw new FlaStaticSnapshotRasterizerError('RENDER_CANCELLED', 'Snapshot rasterization superseded');
    }
    const payload = {
      requestId,
      svg: input.svg,
      ...(input.staticTexts?.length ? { staticTexts: input.staticTexts } : {}),
      ...(input.graphicFraming ? { graphicFraming: input.graphicFraming } : {}),
      ...(input.returnResolvedSvg ? { returnResolvedSvg: true } : {}),
    };
    const sentAt = startFlaProfile();
    const promise = new Promise<FlaStaticSnapshotRasterizeOutput>((resolve, reject) => {
      this.pending.set(requestId, {
        resolve,
        reject,
        sentAt,
        wallTimer: setTimeout(() => {
          finishFlaProfile('fla.preview.sandbox-render-timeout', sentAt, { requestId });
          this.pending.delete(requestId);
          reject(new FlaStaticSnapshotRasterizerError('RENDER_TIMEOUT', 'Snapshot rasterization timed out'));
        }, this.timing.rasterizeWallTimeMs),
      });
    });
    if (!window.isDestroyed()) {
      window.webContents.send(IPC_CHANNELS.FLA_SNAPSHOT_RENDER, payload);
    }
    return promise;
  }

  markReady(senderId: number): void {
    if (this.disposed) return;
    const window = this.window;
    if (!window || window.webContents.id !== senderId) return;
    this.ready = true;
    if (this.readyTimer) clearTimeout(this.readyTimer);
    this.readyTimer = null;
    this.readyResolve?.();
    this.readyResolve = null;
    // Hand off the startup owner to the post-READY raster `pending` state
    // here (not in the ensureWindow() microtask continuation). Otherwise a
    // close() arriving after READY but before that continuation runs would
    // reject a startup promise the caller no longer observes, leaking it.
    this.owner = null;
  }

  markResult(senderId: number, rawPayload: unknown): void {
    if (this.disposed) return;
    const window = this.window;
    if (!window || window.webContents.id !== senderId) return;
    if (typeof rawPayload !== 'object' || rawPayload === null) return;
    const payload = rawPayload as {
      requestId?: string;
      png?: Uint8Array;
      width?: number;
      height?: number;
      pixelCount?: number;
      sourceViewport?: { x: number; y: number; width: number; height: number };
      resolvedSvg?: string;
      profile?: {
        imageLoadMs?: number;
        canvasDrawMs?: number;
        pngEncodeMs?: number;
        pngArrayBufferMs?: number;
        pngArraySerializeMs?: number;
        totalMs?: number;
      };
    };
    const requestId = payload.requestId;
    if (!requestId) return;
    const pending = this.pending.get(requestId);
    if (!pending) return;
    this.pending.delete(requestId);
    if (this.activeRequestId === requestId) this.activeRequestId = null;
    if (this.owner && this.owner.requestId === requestId) this.owner = null;
    clearTimeout(pending.wallTimer);
    if (
      !(payload.png instanceof Uint8Array) || payload.png.byteLength === 0 ||
      payload.png.byteLength > FLA_STATIC_SNAPSHOT_LIMITS.maxSnapshotBytes ||
      typeof payload.width !== 'number' ||
      typeof payload.height !== 'number'
    ) {
      pending.reject(new FlaStaticSnapshotRasterizerError('RENDER_FAILED', 'Snapshot rasterizer returned an invalid result'));
      return;
    }
    const sandboxProfile = payload.profile &&
      Object.values(payload.profile).every((value) => typeof value === 'number' && Number.isFinite(value))
      ? payload.profile
      : undefined;
    const deliveredAt = performance.now();
    finishFlaProfile('fla.preview.png-ipc-return', pending.sentAt, {
      requestId,
      pngByteLength: payload.png.length,
      sandboxRasterizeMs: sandboxProfile?.totalMs ?? null,
      estimatedIpcAndSerializationMs: pending.sentAt === null
        ? null
        : Math.max(0, deliveredAt - pending.sentAt - (sandboxProfile?.totalMs ?? 0)),
    });
    const pngCopyStartedAt = startFlaProfile();
    const pngBytes = payload.png;
    finishFlaProfile('fla.preview.png-main-buffer-copy', pngCopyStartedAt, {
      requestId,
      pngByteLength: pngBytes.byteLength,
    });
    if (sandboxProfile) {
      recordFlaProfileDuration('fla.preview.sandbox-svg-image-load', sandboxProfile.imageLoadMs ?? 0, {
        requestId,
      });
      recordFlaProfileDuration('fla.preview.sandbox-canvas-draw', sandboxProfile.canvasDrawMs ?? 0, {
        requestId,
      });
      recordFlaProfileDuration('fla.preview.sandbox-png-encode', sandboxProfile.pngEncodeMs ?? 0, {
        requestId,
      });
      recordFlaProfileDuration('fla.preview.sandbox-png-array-buffer', sandboxProfile.pngArrayBufferMs ?? 0, {
        requestId,
      });
      recordFlaProfileDuration('fla.preview.sandbox-png-array-serialize', sandboxProfile.pngArraySerializeMs ?? 0, {
        requestId,
      });
      recordFlaProfileDuration('fla.preview.sandbox-rasterize-total', sandboxProfile.totalMs ?? 0, {
        requestId,
      });
    }
    const validViewport =
      payload.sourceViewport &&
      typeof payload.sourceViewport.x === 'number' && Number.isFinite(payload.sourceViewport.x) &&
      typeof payload.sourceViewport.y === 'number' && Number.isFinite(payload.sourceViewport.y) &&
      typeof payload.sourceViewport.width === 'number' && Number.isFinite(payload.sourceViewport.width) && payload.sourceViewport.width > 0 &&
      typeof payload.sourceViewport.height === 'number' && Number.isFinite(payload.sourceViewport.height) && payload.sourceViewport.height > 0
        ? payload.sourceViewport
        : undefined;
    const validResolvedSvg =
      typeof payload.resolvedSvg === 'string' &&
      Buffer.byteLength(payload.resolvedSvg, 'utf8') <= FLA_STATIC_SNAPSHOT_LIMITS.maxSnapshotBytes
        ? payload.resolvedSvg
        : undefined;
    pending.resolve({
      pngBytes,
      width: payload.width,
      height: payload.height,
      pixelCount: payload.pixelCount ?? payload.width * payload.height,
      ...(validViewport ? { sourceViewport: validViewport } : {}),
      ...(validResolvedSvg ? { resolvedSvg: validResolvedSvg } : {}),
    });
  }

  markError(senderId: number, rawPayload: unknown): void {
    if (this.disposed) return;
    const window = this.window;
    if (!window || window.webContents.id !== senderId) return;
    if (typeof rawPayload !== 'object' || rawPayload === null) return;
    const payload = rawPayload as { requestId?: string; message?: string };
    const requestId = payload.requestId;
    if (!requestId) return;
    const pending = this.pending.get(requestId);
    if (!pending) return;
    this.pending.delete(requestId);
    if (this.activeRequestId === requestId) this.activeRequestId = null;
    if (this.owner && this.owner.requestId === requestId) this.owner = null;
    clearTimeout(pending.wallTimer);
    finishFlaProfile('fla.preview.sandbox-renderer-error', pending.sentAt, {
      requestId,
      outcome: 'error',
    });
    const message = payload.message ?? 'Snapshot rasterization failed';
    const errorCode = message.startsWith('BUDGET_EXCEEDED:') ? 'BUDGET_EXCEEDED' : 'RENDER_FAILED';
    pending.reject(new FlaStaticSnapshotRasterizerError(errorCode, message));
  }

  /**
   * Bounded per-request cancellation (Corrective C).
   *
   * This is real cancellation: it rejects the caller's promise AND
   * forcibly destroys the dedicated hidden BrowserWindow that is executing
   * the raster job, so the canvas stops cooking. The next preview rebuilds
   * a fresh, sandboxed window via ensureWindow(). The security boundary is
   * unchanged (sandbox/contextIsolation/nodeIntegration are window
   * properties, not relaxed).
   */
  cancel(requestId: string): boolean {
    // Startup-phase cancellation: the request owns the window but has not
    // yet registered a raster `pending` entry (still spawning / READY-wait).
    if (this.owner && this.owner.requestId === requestId) {
      const { rejectStartup } = this.owner;
      this.owner = null;
      this.destroyWindow();
      rejectStartup(new FlaStaticSnapshotRasterizerError('RENDER_CANCELLED', 'Snapshot rasterization cancelled'));
      return true;
    }
    const pending = this.pending.get(requestId);
    if (!pending) return false;
    this.pending.delete(requestId);
    clearTimeout(pending.wallTimer);
    if (this.activeRequestId === requestId) this.activeRequestId = null;
    // Physical stop: terminate the hidden renderer rather than leaving the
    // canvas to finish a result we will discard.
    this.destroyWindow();
    pending.reject(new FlaStaticSnapshotRasterizerError('RENDER_CANCELLED', 'Snapshot rasterization cancelled'));
    return true;
  }

  close(): void {
    this.disposed = true;
    // Settle the startup owner and every pending raster request BEFORE
    // tearing down the window. destroyWindow() clears owner/readyResolve,
    // so a deferred reject would never reach the awaiting ensureWindow()
    // / READY handshake (a startup promise leak). close() means the work
    // is closed now; correctness must not depend on when a caller attaches
    // its rejection listener.
    if (this.owner) {
      const { rejectStartup } = this.owner;
      this.owner = null;
      rejectStartup(new FlaStaticSnapshotRasterizerError('RENDER_CANCELLED', 'Snapshot rasterizer closed'));
    }
    this.settlePendingError(new FlaStaticSnapshotRasterizerError('RENDER_CANCELLED', 'Snapshot rasterizer closed'));
    this.destroyWindow();
  }

  private async ensureWindow(requestId: string): Promise<BrowserWindow> {
    // E: a real rasterizer can only run one job at a time. If a different
    // request is already owned (startup or raster), tear it down first so
    // the new request owns a fresh sandboxed renderer. The old request is
    // settled as superseded via its owner/pending entry.
    if (this.activeRequestId && this.activeRequestId !== requestId) {
      this.teardownActive(new FlaStaticSnapshotRasterizerError('RENDER_CANCELLED', 'Snapshot rasterization superseded'));
    } else if (this.owner && this.owner.requestId !== requestId) {
      this.teardownActive(new FlaStaticSnapshotRasterizerError('RENDER_CANCELLED', 'Snapshot rasterization superseded'));
    }

    const existing = this.getWindow();
    if (existing && this.ready) {
      this.owner = { requestId, rejectStartup: () => {} };
      this.activeRequestId = requestId;
      return existing;
    }
    if (existing) this.destroyWindow();

    const window = this.windowFactory.create({
      width: 2,
      height: 2,
      show: false,
      skipTaskbar: true,
      webPreferences: {
        preload: path.join(__dirname, '../../preload/fla-static-snapshot.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webviewTag: false,
        partition: `fla-snapshot-${randomUUID()}`,
      },
    });
    this.window = window;
    this.ready = false;
    const developmentUrl = process.env.VITE_DEV_SERVER_URL;
    const allowedDevelopmentOrigin = developmentUrl
      ? new URL(developmentUrl).origin
      : null;
    const allowedFileRoot = pathToFileURL(
      path.join(__dirname, '../../../dist/renderer'),
    ).toString();
    window.webContents.session.webRequest.onBeforeRequest(
      { urls: ['*://*/*', 'file://*/*'] },
      (details, callback) => {
        const allowed = allowedDevelopmentOrigin
          ? details.url.startsWith(`${allowedDevelopmentOrigin}/`)
          : details.url.startsWith(allowedFileRoot);
        callback({ cancel: !allowed });
      },
    );
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', (event) => event.preventDefault());
    window.webContents.on('render-process-gone', () => {
      if (this.window !== window) return;
      // C: when the snapshot renderer process/window dies, settle all
      // affected pending raster requests immediately instead of making
      // callers wait for the full wall-clock timeout.
      this.settlePendingError(new Error('Snapshot renderer process gone'));
      this.destroyWindow();
    });
    window.once('closed', () => {
      if (this.window === window) {
        this.window = null;
        this.ready = false;
      }
    });

    // The request owns the window from the start of startup. cancel() /
    // supersede / close can settle it before READY via this resolver, which
    // rejects the await below. Clearing the owner after READY handoff is
    // done by markReady/ed/Error or the post-READY cancel path.
    let startupError: Error | null = null;
    const readyPromise = new Promise<void>((resolve, reject) => {
      this.owner = { requestId, rejectStartup: (error) => { startupError = error; reject(error); } };
      this.readyResolve = resolve;
      this.readyTimer = setTimeout(() => {
        this.owner = null;
        this.readyTimer = null;
        reject(new FlaStaticSnapshotRasterizerError('RENDER_TIMEOUT', 'Snapshot renderer ready handshake timed out'));
      }, this.timing.readyTimeoutMs);
    });
    // Hard sink: close()/cancel() may settle this promise synchronously.
    // The `await` below observes it, but a same-tick synchronous rejection
    // can be flagged unhandled before that continuation runs; the sink
    // guarantees the startup promise is always observed.
    readyPromise.catch(() => {});

    try {
      if (developmentUrl) {
        await window.loadURL(new URL('fla-static-snapshot.html', developmentUrl).toString());
      } else {
        await window.loadFile(path.join(__dirname, '../../../dist/renderer/fla-static-snapshot.html'));
      }
      // A close() during spawn must reject the caller instead of hanging on
      // the handshake forever.
      if (this.disposed) throw new Error('Snapshot rasterizer closed');
      await readyPromise;
      if (this.window !== window || window.isDestroyed() ||
          (this.owner && this.owner.requestId !== requestId) ||
          (this.activeRequestId && this.activeRequestId !== requestId)) {
        throw new FlaStaticSnapshotRasterizerError('RENDER_CANCELLED', 'Snapshot rasterization superseded');
      }
      // Handoff complete: the post-READY cancel path uses `pending`.
      if (this.owner?.requestId === requestId) this.owner = null;
      this.activeRequestId = requestId;
      return window;
    } catch (error) {
      if (this.owner?.requestId === requestId) this.owner = null;
      // Only reclaim the window this ensureWindow() actually created, so a
      // competing request that has since taken over `this.window` is not
      // torn down by this failure path (cold-start supersede race).
      if (this.window === window) this.destroyWindow();
      throw startupError ?? (error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** Settle and tear down the current owner request (startup or raster). */
  private teardownActive(error: Error): void {
    if (this.owner && this.owner.requestId) {
      const { rejectStartup } = this.owner;
      this.owner = null;
      rejectStartup(error);
    }
    const oldPendingId = this.activeRequestId;
    if (oldPendingId) {
      const oldPending = this.pending.get(oldPendingId);
      if (oldPending) {
        this.pending.delete(oldPendingId);
        clearTimeout(oldPending.wallTimer);
        oldPending.reject(error);
      }
    }
    this.activeRequestId = null;
    this.destroyWindow();
  }

  private getWindow(): BrowserWindow | null {
    return this.window && !this.window.isDestroyed() ? this.window : null;
  }

  /** Reject every pending raster request with the given error (crash path). */
  private settlePendingError(error: Error): void {
    if (this.owner) {
      const { rejectStartup } = this.owner;
      this.owner = null;
      rejectStartup(error);
    }
    for (const pending of this.pending.values()) {
      clearTimeout(pending.wallTimer);
      pending.reject(error);
    }
    this.pending.clear();
    this.activeRequestId = null;
  }

  private destroyWindow(): void {
    const window = this.getWindow();
    this.window = null;
    this.ready = false;
    this.activeRequestId = null;
    this.owner = null;
    if (this.readyTimer) clearTimeout(this.readyTimer);
    this.readyTimer = null;
    this.readyResolve = null;
    if (window) window.destroy();
  }
}
