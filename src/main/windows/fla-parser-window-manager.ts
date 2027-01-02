import { BrowserWindow, type BrowserWindowConstructorOptions } from 'electron';
import path from 'node:path';
import { preloadDir, rendererDir } from '../runtime-paths';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import {
  AnimationImportIRSchema,
  FlaStructureIRSchema,
  FLA_IMPORT_LIMITS,
  FlaWorkerErrorSchema,
  FlaWorkerProgressSchema,
  FlaWorkerResultSchema,
  FlaInspectionIRSchema,
  type FlaInspectionIR,
  type FlaBitmapMedia,
  type FlaWorkerResult,
  type FlaWorkerInspectionRequest,
  type FlaWorkerHydrateRequest,
  type FlaImportErrorCode,
  type FlaWorkerStartRequest,
} from '../../shared/fla-import-api';
import { IPC_CHANNELS } from '../../shared/ipc/channels';
import { FlaParserOperationError } from '../services/fla-parser-operation-error';
export { FlaParserOperationError } from '../services/fla-parser-operation-error';

export interface FlaParserWindowManagerTiming {
  readyTimeoutMs: number;
  parserWallTimeMs: number;
  noProgressWatchdogMs: number;
  idleTimeoutMs: number;
}

export interface FlaParserWindowFactory {
  create(options: BrowserWindowConstructorOptions): BrowserWindow;
}

const DEFAULT_TIMING: FlaParserWindowManagerTiming = {
  readyTimeoutMs: 10_000,
  parserWallTimeMs: FLA_IMPORT_LIMITS.parserWallTimeMs,
  noProgressWatchdogMs: FLA_IMPORT_LIMITS.noProgressWatchdogMs,
  idleTimeoutMs: 10_000,
};

const DEFAULT_WINDOW_FACTORY: FlaParserWindowFactory = {
  create: (options) => new BrowserWindow(options),
};

interface ActiveParse {
  sessionId: string;
  mode: FlaWorkerStartRequest['mode'];
  resolve: (result: FlaWorkerResult) => void;
  reject: (error: FlaParserOperationError) => void;
  wallTimer: NodeJS.Timeout;
  watchdogTimer: NodeJS.Timeout;
  settled: boolean;
}

function operationError(code: FlaImportErrorCode, message: string): FlaParserOperationError {
  return new FlaParserOperationError(code, message.slice(0, 1_000));
}

export class FlaParserWindowManager {
  private createdCount = 0;
  get parserWindowsCreated() { return this.createdCount; }
  private readonly timing: FlaParserWindowManagerTiming;
  private readonly windowFactory: FlaParserWindowFactory;
  private window: BrowserWindow | null = null;
  private ready = false;
  private readyResolve: (() => void) | null = null;
  private readyReject: ((error: Error) => void) | null = null;
  private readyTimer: NodeJS.Timeout | null = null;
  private active: ActiveParse | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private inspectionId: string | null = null;
  private starting: FlaWorkerStartRequest | null = null;

  constructor(
    timing: Partial<FlaParserWindowManagerTiming> = {},
    windowFactory: FlaParserWindowFactory = DEFAULT_WINDOW_FACTORY,
  ) {
    this.timing = { ...DEFAULT_TIMING, ...timing };
    this.windowFactory = windowFactory;
  }

  getWindow(): BrowserWindow | null {
    return this.window && !this.window.isDestroyed() ? this.window : null;
  }

  getDiagnostics(): {
    windowOpen: boolean;
    workerReady: boolean;
    sessionId: string | null;
  } {
    return {
      windowOpen: this.getWindow() !== null,
      workerReady: this.ready,
      sessionId: this.active?.sessionId ?? null,
    };
  }

  async inspect(request: FlaWorkerInspectionRequest, inspectionId = request.sessionId): Promise<FlaInspectionIR> {
    const result = await this.run(request, inspectionId);
    if ('ir' in result) return result.ir;
    throw operationError('PARSER_CRASH', 'Expected an FLA inspection result');
  }

  async hydrate(request: FlaWorkerHydrateRequest, inspectionId = request.sessionId): Promise<FlaBitmapMedia> {
    const result = await this.run(request, inspectionId);
    if ('media' in result) return result.media;
    throw operationError('PARSER_CRASH', 'Expected a hydrated FLA bitmap');
  }

  private async run(request: FlaWorkerStartRequest, inspectionId: string): Promise<FlaWorkerResult> {
    if (this.active || this.starting) {
      throw operationError('PARSER_CRASH', 'The FLA parser worker is busy');
    }
    // Only Main knows the inspection owner. Worker messages keep unique operation IDs.
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (this.inspectionId !== inspectionId) this.destroyWindow();
    this.inspectionId = inspectionId;
    this.starting = request;
    let window: BrowserWindow;
    try {
      window = await this.create();
      if (window !== this.getWindow()) throw operationError('PARSER_CRASH', 'FLA parser worker closed');
    } catch (error) {
      if (this.starting !== request) throw operationError('USER_CANCELLED', 'FLA inspection was cancelled');
      throw error;
    } finally {
      if (this.starting === request) this.starting = null;
    }
    const promise = new Promise<FlaWorkerResult>((resolve, reject) => {
      const active: ActiveParse = {
        sessionId: request.sessionId,
        mode: request.mode,
        resolve,
        reject,
        wallTimer: setTimeout(() => {
          this.requestTermination(
            active,
            'PARSER_TIMEOUT',
            'FLA parser wall time or no-progress watchdog expired',
          );
        }, this.timing.parserWallTimeMs),
        watchdogTimer: setTimeout(() => {
          this.requestTermination(
            active,
            'PARSER_TIMEOUT',
            'FLA parser made no progress within the watchdog window',
          );
        }, this.timing.noProgressWatchdogMs),
        settled: false,
      };
      this.active = active;
      try {
        window.webContents.send(IPC_CHANNELS.FLA_WORKER_START, request);
      } catch {
        this.rejectActive(active, operationError('PARSER_CRASH', 'FLA parser request failed'), true);
      }
    });
    return promise;
  }

  cancel(sessionId: string): boolean {
    const active = this.active;
    if (active?.sessionId === sessionId) {
      this.requestTermination(active, 'USER_CANCELLED', 'FLA inspection was cancelled');
      return true;
    }
    if (active || (this.starting?.sessionId ?? this.inspectionId) !== sessionId) return false;
    this.starting = null;
    this.destroyWindow();
    return true;
  }

  markReady(senderId: number): void {
    this.assertSender(senderId);
    this.ready = true;
    if (this.readyTimer) clearTimeout(this.readyTimer);
    this.readyTimer = null;
    this.readyResolve?.();
    this.readyResolve = null;
    this.readyReject = null;
  }

  markProgress(senderId: number, rawPayload: unknown): void {
    this.assertSender(senderId);
    const active = this.active;
    let payload;
    try {
      payload = FlaWorkerProgressSchema.parse(rawPayload);
    } catch {
      if (active && !active.settled) {
        this.rejectActive(
          active,
          operationError('PARSER_CRASH', 'FLA parser progress message failed validation'),
          true,
        );
      }
      return;
    }
    if (!active || active.sessionId !== payload.sessionId || active.settled) return;
    clearTimeout(active.watchdogTimer);
    active.watchdogTimer = setTimeout(() => {
      this.requestTermination(
        active,
        'PARSER_TIMEOUT',
        'FLA parser made no progress within the watchdog window',
      );
    }, this.timing.noProgressWatchdogMs);
  }

  markResult(senderId: number, rawPayload: unknown): void {
    this.assertSender(senderId);
    const active = this.active;
    let payload;
    try {
      payload = FlaWorkerResultSchema.parse(rawPayload);
    } catch {
      if (active && !active.settled) {
        this.rejectActive(
          active,
          operationError('PARSER_CRASH', 'FLA parser result failed validation'),
          true,
        );
      }
      return;
    }
    if (!active || active.sessionId !== payload.sessionId || active.settled) return;
    if ('media' in payload && active.mode === 'hydrate-raster') {
      this.resolveActive(active, payload);
      return;
    }
    if ('ir' in payload && active.mode !== 'hydrate-raster') {
      const schema = active.mode === 'structure' ? FlaStructureIRSchema
        : active.mode === 'raster-compatibility' ? FlaInspectionIRSchema
        : AnimationImportIRSchema;
      const validated = schema.safeParse(payload.ir);
      if (validated.success) {
        this.resolveActive(active, { ...payload, ir: validated.data });
        return;
      }
    }
    this.rejectActive(active, operationError('PARSER_CRASH', 'FLA parser result failed validation'), true);
  }

  markError(senderId: number, rawPayload: unknown): void {
    this.assertSender(senderId);
    const active = this.active;
    let payload;
    try {
      payload = FlaWorkerErrorSchema.parse(rawPayload);
    } catch {
      if (active && !active.settled) {
        this.rejectActive(
          active,
          operationError('PARSER_CRASH', 'FLA parser error message failed validation'),
          true,
        );
      }
      return;
    }
    if (!active || active.sessionId !== payload.sessionId || active.settled) return;
    this.rejectActive(
      active,
      operationError(payload.error.code, payload.error.message),
      true,
    );
  }

  close(): void {
    const active = this.active;
    if (active && !active.settled) {
      this.rejectActive(
        active,
        operationError('PARSER_CRASH', 'FLA parser worker was closed'),
        false,
      );
    }
    this.clearReady(new Error('FLA parser worker closed'));
    this.active = null;
    this.destroyWindow();
  }

  private async create(): Promise<BrowserWindow> {
    const existing = this.getWindow();
    if (existing && this.ready) return existing;
    if (existing) this.destroyWindow();

    const window = this.windowFactory.create({
      width: 2,
      height: 2,
      show: false,
      skipTaskbar: true,
      webPreferences: {
        preload: path.join(preloadDir, 'fla-parser.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webviewTag: false,
        partition: `fla-parser-${randomUUID()}`,
      },
    });
    this.createdCount++;
    this.window = window;
    this.ready = false;
    const developmentUrl = process.env.VITE_DEV_SERVER_URL;
    const allowedDevelopmentOrigin = developmentUrl
      ? new URL(developmentUrl).origin
      : null;
    const allowedFileRoot = pathToFileURL(
      rendererDir,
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
      const active = this.active;
      if (active && !active.settled) {
        this.rejectActive(
          active,
          operationError('PARSER_CRASH', 'FLA parser renderer crashed'),
          true,
        );
      } else {
        this.destroyWindow();
      }
    });
    window.once('closed', () => {
      if (this.window !== window) return;
      this.window = null;
      this.destroyWindow();
      const active = this.active;
      if (active && !active.settled) {
        this.rejectActive(
          active,
          operationError('PARSER_CRASH', 'FLA parser window closed unexpectedly'),
          false,
        );
      }
    });

    const readyPromise = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
      this.readyTimer = setTimeout(() => {
        reject(operationError('PARSER_CRASH', 'FLA parser worker ready handshake timed out'));
        this.readyTimer = null;
      }, this.timing.readyTimeoutMs);
    });

    try {
      const load = developmentUrl
        ? window.loadURL(new URL('fla-parser.html', developmentUrl).toString())
        : window.loadFile(path.join(rendererDir, 'fla-parser.html'));
      await Promise.all([load, readyPromise]);
      return window;
    } catch {
      if (this.window === window) this.destroyWindow();
      throw operationError('PARSER_CRASH', 'FLA parser worker could not be started');
    }
  }

  private requestTermination(
    active: ActiveParse,
    code: FlaImportErrorCode,
    message: string,
  ): void {
    if (this.active !== active) return;
    try {
      this.getWindow()?.webContents.send(IPC_CHANNELS.FLA_WORKER_CANCEL, active.sessionId);
    } catch { /* A renderer that already exited still needs cleanup. */ }
    this.rejectActive(active, operationError(code, message), true);
  }

  private resolveActive(active: ActiveParse, result: FlaWorkerResult): void {
    if (active.settled) return;
    active.settled = true;
    clearTimeout(active.wallTimer);
    clearTimeout(active.watchdogTimer);
    this.active = null;
    active.resolve(result);
    this.idleTimer = setTimeout(() => this.destroyWindow(), this.timing.idleTimeoutMs);
  }

  private rejectActive(active: ActiveParse, error: FlaParserOperationError, destroy: boolean): void {
    if (!active.settled) {
      active.settled = true;
      clearTimeout(active.wallTimer);
      clearTimeout(active.watchdogTimer);
      active.reject(error);
    }
    if (this.active === active) this.active = null;
    if (destroy) this.destroyWindow();
  }

  private assertSender(senderId: number): void {
    const window = this.getWindow();
    if (!window || window.webContents.id !== senderId) {
      throw new Error('FLA parser message came from an unknown sender');
    }
  }

  private clearReady(error?: Error): void {
    if (this.readyTimer) clearTimeout(this.readyTimer);
    this.readyTimer = null;
    if (error) this.readyReject?.(error);
    this.readyResolve = null;
    this.readyReject = null;
  }

  private destroyWindow(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.inspectionId = null;
    const window = this.getWindow();
    this.window = null;
    this.ready = false;
    this.clearReady(new Error('FLA parser worker closed'));
    if (window) window.destroy();
  }
}
