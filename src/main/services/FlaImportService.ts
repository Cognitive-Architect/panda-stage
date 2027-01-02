import { libraryItemKey, makeSymbolAliasIndex, resolveSymbolAlias } from '../../shared/fla-xfl-symbol-aliases';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  FlaStructureIRSchema,
  FLA_IMPORT_LIMITS,
  FlaBitmapMediaIRSchema,
  type FlaStructureIR,
  type FlaDiagnostic,
  type FlaImportErrorCode,
  type FlaCancelResponse,
  type FlaCancelRequest,
  type FlaInspectionResponse,
  type FlaInspectionTrace,
  type FlaWorkerStartRequest,
  type AnimationImportIR,
  type FlaBitmapMedia,
  type FlaInspectionIR,
  type FlaRasterPreviewResponse,
} from '../../shared/fla-import-api';
import {
  flaErrorDiagnostics,
  flaZeroRasterDiagnostic,
} from '../../shared/fla-import-diagnostics';
import {
  finishFlaProfile,
  startFlaProfile,
} from '../../shared/fla-performance-profile';
import type { FlaAssetCommitSession } from './FlaAssetCommitService';
import { readFlaEmbeddedVideo } from './fla-native-video';
import { matchesSelectedSource, SelectedSourceAccessDenied } from './selected-source-version';
import type { FFmpegAdapter } from './FFmpegAdapter';
import {
  FlaPreflightError,
  preflightFlaBytesAsync,
  readFlaSourceBytes,
  type FlaPreflightResult,
} from './fla-import-preflight-service';
import type { ActorDisplaySource } from './fla-single-pass-structure';
import { runAutoRigTask } from './autorig/AutoRigWorkerClient';
import { preflightFlaWithRecovery } from './fla-preflight-with-recovery';
import {
  FlaParserOperationError,
  FlaParserWindowManager,
} from '../windows/fla-parser-window-manager';

const MAX_SESSIONS = 4;

interface ActiveInspection {
  sessionId: string;
  requestId: string;
  abortController: AbortController;
  stage: 'preflight' | 'parser';
}

type InspectionSession = Extract<FlaInspectionResponse, { ok: true }> & {
  workerSource: FlaWorkerStartRequest['source'];
  archiveEntries: FlaPreflightResult['entries'];
  actorSource?: ActorDisplaySource;
  mediaLoad?: Promise<AnimationImportIR['media']>;
  hydratedMedia: Map<string, Promise<FlaBitmapMedia>>;
  hydratedBytes: number;
  hydratedPixels: number;
  activeOperationId?: string;
  bitmapWorker?: AbortController;
};

function bitmapSourceKey(media: FlaInspectionIR['media'][number]): string {
  return JSON.stringify([media.name, media.sourceReference, media.bitmapDataReference]);
}

function errorResponse(
  code: FlaImportErrorCode,
  message: string,
  options: {
    trace?: FlaInspectionTrace;
    diagnostics?: FlaDiagnostic[];
  } = {},
): FlaInspectionResponse {
  const trimmed = message.trim().slice(0, 1_000) || 'FLA inspection failed';
  const diagnostics = options.diagnostics;
  return {
    ok: false,
    error: { code, message: trimmed },
    diagnostics: diagnostics ?? flaErrorDiagnostics({ code, message: trimmed }),
    ...(options.trace ? { trace: options.trace } : {}),
  };
}

function operationErrorResponse(
  error: unknown,
  trace?: FlaInspectionTrace,
): FlaInspectionResponse {
  if (error instanceof FlaPreflightError || error instanceof FlaParserOperationError) {
    return errorResponse(error.code, error.message, { trace });
  }
  return errorResponse(
    'PARSER_CRASH',
    'FLA inspection failed inside the isolated parser boundary',
    { trace },
  );
}

export class FlaImportService {
  private createdCount = 0;
  get parserWindowsCreated() { return this.createdCount; }
  private browserRequests = 0;
  get parserWindowRequests() { return this.browserRequests; }

  private readonly parserWindowManager: FlaParserWindowManager;
  private readonly defaultSinglePassStructure: boolean;
  // Each episode actor owns one token across its private basis attempts.
  private readonly actorReads = new WeakMap<object, {
    file: string; version: string; checked: Awaited<ReturnType<typeof preflightFlaWithRecovery>>;
  }>();
  private readonly sessions = new Map<string, InspectionSession>();
  private readonly sessionReleasedListeners = new Set<(sessionId: string) => void>();
  private active: ActiveInspection | null = null;
  private parserTail = Promise.resolve();

  constructor(
    parserWindowManager = new FlaParserWindowManager(),
    options?: { readonly singlePassStructure?: boolean },
  ) {
    this.parserWindowManager = parserWindowManager;
    this.defaultSinglePassStructure = options?.singlePassStructure ?? false;
  }

  private parserOwner?: FlaImportService;

  /** Independent inspections, one Main IPC owner for the compatibility window. */
  forkActorSession(): FlaImportService {
    const child = new FlaImportService(this.parserWindowManager, { singlePassStructure: this.defaultSinglePassStructure });
    child.parserOwner = this.parserOwner ?? this;
    return child;
  }

  private async inspectActor(preflight: FlaPreflightResult, roots: readonly string[] | undefined, signal: AbortSignal) {
    const deadline = new AbortController();
    const expire = () => deadline.abort(new FlaParserOperationError('PARSER_TIMEOUT', 'FLA structure parser timed out'));
    const wall = setTimeout(expire, FLA_IMPORT_LIMITS.parserWallTimeMs);
    const stalled = setTimeout(expire, FLA_IMPORT_LIMITS.noProgressWatchdogMs);
    try {
      const combined = AbortSignal.any([signal, deadline.signal]);
      const result = await runAutoRigTask('fla-structure', [preflight, roots], {
        signal: combined, onProgress: () => stalled.refresh(),
      });
      combined.throwIfAborted();
      return result;
    } finally {
      clearTimeout(wall);
      clearTimeout(stalled);
    }
  }

  async inspectSource(sourcePath: string, requestId: string, expectedSourceVersion?: string,
    scope?: 'library', assertSourceAccess?: (source: string, lexicalOnly: boolean) => void,
    inspectOptions?: { readonly basisAttempts?: object; readonly singlePassStructure?: boolean; readonly actorSymbols?: readonly string[]; readonly optionalBasisOnly?: boolean;
      readonly onSample?: (stage: 'read' | 'preflight' | 'parse', rssBytes: number) => void }): Promise<FlaInspectionResponse> {
    if (this.active) {
      return errorResponse('PARSER_CRASH', 'Another FLA inspection is already in progress');
    }
    const sessionId = randomUUID();
    const abortController = new AbortController();
    const active: ActiveInspection = { sessionId, requestId, abortController, stage: 'preflight' };
    const inspectionStartedAt = startFlaProfile();
    let trace: FlaInspectionTrace | undefined;
    this.active = active;
    try {
      const batch = !scope && !expectedSourceVersion && inspectOptions?.actorSymbols?.length
        ? inspectOptions.basisAttempts : undefined;
      const prior = batch && this.actorReads.get(batch);
      let checked: Awaited<ReturnType<typeof preflightFlaWithRecovery>>;
      if (prior) {
        try { assertSourceAccess?.(sourcePath, true); } catch (error) { throw new SelectedSourceAccessDenied(error); }
        if (await realpath(sourcePath) !== prior.file || !await matchesSelectedSource(prior.file, prior.version))
          return errorResponse('SOURCE_CHANGED', 'The selected FLA changed.');
        try {
          assertSourceAccess?.(sourcePath, false);
          if (sourcePath !== prior.file) assertSourceAccess?.(prior.file, false);
        } catch (error) { throw new SelectedSourceAccessDenied(error); }
        checked = prior.checked;
      } else {
        const sourceReadStartedAt = startFlaProfile();
        const source = await readFlaSourceBytes(sourcePath, abortController.signal, expectedSourceVersion, assertSourceAccess);
        inspectOptions?.onSample?.('read', process.memoryUsage.rss());
        finishFlaProfile('fla.source.file-read', sourceReadStartedAt, { requestId, byteLength: source.bytes.byteLength });
        checked = await preflightFlaWithRecovery(source, abortController.signal, requestId, scope, Boolean(inspectOptions?.actorSymbols?.length));
        if (batch && checked.ok && source.fileVersion)
          this.actorReads.set(batch, { file: await realpath(source.sourcePath), version: source.fileVersion, checked });
      }
      trace = checked.trace;
      if (!checked.ok) return errorResponse(checked.error.code, checked.error.message, checked);
      const { preflight } = checked;
      inspectOptions?.onSample?.('preflight', process.memoryUsage.rss());
      if (abortController.signal.aborted) {
        return errorResponse('USER_CANCELLED', 'FLA inspection was cancelled', { trace });
      }
      const request: FlaWorkerStartRequest = {
        sessionId,
        mode: 'structure',
        source: {
          basename: preflight.basename,
          byteLength: preflight.byteLength,
          sha256: preflight.sha256,
          bytes: preflight.bytes,
          containsActionScript: preflight.containsActionScript,
        },
      };
      const parserStartedAt = startFlaProfile();
      const useSinglePass = inspectOptions?.singlePassStructure ?? this.defaultSinglePassStructure;
      let ir: FlaStructureIR | undefined;
      let actorSource: ActorDisplaySource | undefined;
      if (useSinglePass) {
        try {
          active.stage = 'parser';
          let symbols = inspectOptions?.actorSymbols;
          if (symbols && inspectOptions?.optionalBasisOnly && preflight.actorXml) {
            const aliases = makeSymbolAliasIndex(preflight.entries.filter(entry => entry.isXml && /^LIBRARY\//iu.test(entry.name))
              .map(({ name }) => ({ sourceLibraryItemName: libraryItemKey(name), userLabel: preflight.actorXml!.labels.get(name) ?? libraryItemKey(name) })));
            symbols = symbols.filter(symbol => resolveSymbolAlias(aliases, symbol)).slice(0, 4);
            if (!symbols.length) return errorResponse('UNSUPPORTED_FEATURE_PRESENT', '没有可用的装配姿势。', { trace });
          }
          const inspect = () => this.inspectActor(preflight, symbols, abortController.signal);
          const parsed = await (this.parserOwner ? inspect() : this.runParser(inspect));
          ir = parsed.ir;
          actorSource = parsed.actorSource;
          inspectOptions?.onSample?.('parse', parsed.rssBytes);
        } catch (singlePassError) {
          if (abortController.signal.aborted || singlePassError instanceof FlaParserOperationError) throw singlePassError;
          finishFlaProfile('fla.source.single-pass-fallback', parserStartedAt, {
            requestId,
            reason: singlePassError instanceof Error ? singlePassError.message : String(singlePassError),
          });
          ir = undefined;
        }
      }
      if (!ir) {
        ir = await this.runParser(() => {
          if (abortController.signal.aborted) {
            throw new FlaParserOperationError('USER_CANCELLED', 'FLA inspection was cancelled');
          }
          active.stage = 'parser';
          this.browserRequests++;
          return this.parserWindowManager.inspect(request);
        });
        inspectOptions?.onSample?.('parse', process.memoryUsage.rss());
      }
      finishFlaProfile('fla.source.parser-inspect', parserStartedAt, {
        requestId,
        byteLength: preflight.byteLength,
      });
      if (abortController.signal.aborted) {
        return errorResponse('USER_CANCELLED', 'FLA inspection was cancelled', { trace });
      }
      const validated = FlaStructureIRSchema.parse(ir);
      if (
        validated.source.sha256 !== preflight.sha256 ||
        validated.source.byteLength !== preflight.byteLength ||
        validated.source.basename !== preflight.basename
      ) {
        return errorResponse('PARSER_CRASH', 'FLA parser returned a source identity mismatch', {
          trace: trace ? { ...trace, parserResult: 'failure' } : undefined,
        });
      }
      const completedTrace = trace
        ? { ...trace, parserResult: 'success' as const }
        : undefined;
      const response = {
        ok: true as const,
        sessionId,
        ir: validated,
        diagnostics: flaZeroRasterDiagnostic(validated),
        ...(completedTrace ? { trace: completedTrace } : {}),
      };
      this.sessions.set(sessionId, {
        ...response,
        workerSource: request.source,
        archiveEntries: preflight.entries,
        actorSource,
        hydratedMedia: new Map(),
        hydratedBytes: 0,
        hydratedPixels: 0,
      });
      while (this.sessions.size > MAX_SESSIONS) {
        const oldest = this.sessions.keys().next().value;
        if (!oldest) break;
        this.releaseSession(oldest);
      }
      return response;
    } catch (error) {
      if (error instanceof SelectedSourceAccessDenied) throw error;
      if (abortController.signal.aborted) {
        return errorResponse('USER_CANCELLED', 'FLA inspection was cancelled', { trace });
      }
      return operationErrorResponse(
        error,
        trace ? { ...trace, parserResult: 'failure' } : undefined,
      );
    } finally {
      if (active.stage === 'parser' && !this.sessions.has(sessionId)) this.parserWindowManager.cancel(sessionId);
      finishFlaProfile('fla.source.inspect-total', inspectionStartedAt, {
        requestId,
        outcome: this.sessions.has(sessionId) ? 'accepted' : 'failed-or-cancelled',
      });
      if (this.active?.sessionId === sessionId) this.active = null;
    }
  }

  cancel(request: FlaCancelRequest): FlaCancelResponse {
    const active = this.active;
    const matchesActive = Boolean(
      active &&
        ((request.sessionId && active.sessionId === request.sessionId) ||
          (request.requestId && active.requestId === request.requestId)),
    );
    if (matchesActive && active) {
      active.abortController.abort();
      if (active.stage === 'parser') this.parserWindowManager.cancel(active.sessionId);
      this.releaseSession(active.sessionId);
      return { accepted: true };
    }
    const sessionId = request.sessionId;
    if (sessionId && this.sessions.has(sessionId)) {
      this.releaseSession(sessionId);
      return { accepted: true };
    }
    return { accepted: false };
  }

  /** Read the catalog and retained source without initiating media processing. */
  getSession(sessionId: string): FlaAssetCommitSession | null {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    return {
      sessionId,
      ir: session.ir,
      originalSourceSha256:
        session.trace?.originalSourceSha256 ?? session.ir.source.sha256,
      sourceBytes: session.workerSource.bytes,
      archiveEntries: session.archiveEntries,
      actorSource: session.actorSource,
      loadMedia: () => this.loadMedia(session),
      hydrateMedia: (mediaId) => this.hydrateMedia(session, mediaId),
    };
  }

  getSoundSource(sessionId: string, soundId: string) {
    const session = this.sessions.get(sessionId);
    const sound = session?.ir.sounds?.find(({ id }) => id === soundId);
    return session && sound ? { sound, bytes: session.workerSource.bytes, entries: session.archiveEntries } : null;
  }

  async prepareEmbeddedVideo(
    sessionId: string,
    videoName: string,
    adapter: Pick<FFmpegAdapter, 'probeFlaNativeVideo'>,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    const media = readFlaEmbeddedVideo(session.workerSource.bytes, session.archiveEntries, videoName);
    if (!media) return null;

    const controller = new AbortController();
    const unsubscribe = this.onSessionReleased((releasedId) => {
      if (releasedId === sessionId) controller.abort();
    });
    const preparationSignal = AbortSignal.any([signal, controller.signal]);
    let directory: string | undefined;
    try {
      directory = await mkdtemp(path.join(tmpdir(), 'panda-stage-fla-video-'));
      const target = path.join(directory, media.mimeType === 'video/mp4' ? 'source.mp4' : 'source.mov');
      await writeFile(target, media.bytes, { flag: 'wx', signal: preparationSignal });
      const metadata = await adapter.probeFlaNativeVideo(target, preparationSignal);
      preparationSignal.throwIfAborted();
      return {
        ...media,
        metadata,
        sourceSha256: session.trace?.originalSourceSha256 ?? session.ir.source.sha256,
      };
    } finally {
      unsubscribe();
      if (directory) await rm(directory, { recursive: true, force: true });
    }
  }

  getSoundTimelineSession(sessionId: string) {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    return {
      ir: session.ir,
      bytes: session.workerSource.bytes,
      entries: session.archiveEntries,
    };
  }

  async previewRaster(sessionId: string, mediaId: string): Promise<FlaRasterPreviewResponse> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return { ok: false, error: { code: 'MEDIA_DECODE_FAILED', message: 'The bitmap is unavailable in this FLA review.' } };
    }
    try {
      const media = await this.hydrateMedia(session, mediaId);
      return { ok: true, payload: media.payload };
    } catch (error) {
      if (error instanceof FlaParserOperationError) {
        return { ok: false, error: { code: error.code, message: error.message } };
      }
    }
    return { ok: false, error: { code: 'MEDIA_DECODE_FAILED', message: 'The selected FLA bitmap could not be decoded.' } };
  }

  // The existing parser window accepts one operation at a time.
  private runParser<T>(start: () => Promise<T>): Promise<T> {
    // Count actual creations inside the shared queue, excluding work by
    // concurrent actors. Ready-window requests do not count as cold boots.
    const owner = this.parserOwner ?? this;
    const result = owner.parserTail.then(async () => {
      const before = this.parserWindowManager.parserWindowsCreated;
      try { return await start(); }
      finally { if (before !== undefined) this.createdCount += this.parserWindowManager.parserWindowsCreated - before; }
    });
    owner.parserTail = result.then(() => undefined, () => undefined);
    return result;
  }

  private assertSessionCurrent(session: InspectionSession): void {
    if (this.sessions.get(session.sessionId) !== session) {
      throw new FlaParserOperationError('USER_CANCELLED', 'The FLA inspection session ended');
    }
  }

  private runSessionParser<T>(
    session: InspectionSession,
    start: (operationId: string) => Promise<T>,
  ): Promise<T> {
    return this.runParser(async () => {
      this.assertSessionCurrent(session);
      const operationId = randomUUID();
      session.activeOperationId = operationId;
      try {
        const result = await start(operationId);
        this.assertSessionCurrent(session);
        return result;
      } catch (error) {
        this.parserWindowManager.cancel(session.sessionId);
        throw error;
      } finally {
        delete session.activeOperationId;
      }
    });
  }

  private async hydrateMedia(session: InspectionSession, mediaId: string): Promise<FlaBitmapMedia> {
    this.assertSessionCurrent(session);
    const entry = session.ir.media.find((item) => item.id === mediaId);
    if (!entry) {
      throw new FlaParserOperationError('MEDIA_DECODE_FAILED', 'The bitmap is unavailable in this FLA review');
    }
    let result = session.hydratedMedia.get(mediaId);
    if (!result) {
      const { payload: existingPayload, ...bitmap } = entry;
      if (existingPayload) return FlaBitmapMediaIRSchema.parse(entry);
      const leaf = bitmap.sourceReference.split('/').at(-1);
      const allowHrefLeafFallback = !session.ir.media.some((other) =>
        other.id !== mediaId && other.sourceReference.split('/').at(-1) === leaf,
      );
      result = this.runSessionParser(session, async (operationId) => {
        let decoded: FlaBitmapMedia | undefined;
        const ref = bitmap.bitmapDataReference;
        if (session.actorSource && ref && [ref, bitmap.sourceReference, bitmap.name].every(value =>
          !value.includes('\0') && !value.startsWith('/') && !/^[a-z]:/iu.test(value) &&
          !value.includes('\\') && !value.split('/').some(segment => segment === '..' || segment === '.'))) {
          const member = session.archiveEntries.find(item => item.name === 'bin/' + ref);
          if (member && member.compressedSize <= FLA_IMPORT_LIMITS.maxSingleEntryBytes) {
            const bytes = Uint8Array.from(session.workerSource.bytes.subarray(member.dataOffset, member.dataOffset + member.compressedSize));
            session.bitmapWorker = new AbortController();
            try {
              decoded = await runAutoRigTask('fla-bitmap', [bytes, { ...member, dataOffset: 0 }, bitmap], {
                transferList: [bytes.buffer],
                signal: AbortSignal.any([session.bitmapWorker.signal, AbortSignal.timeout(FLA_IMPORT_LIMITS.parserWallTimeMs)]),
              });
            } finally {
              delete session.bitmapWorker;
            }
            this.assertSessionCurrent(session);
          }
        }
        if (!decoded) this.browserRequests++;
        const media = decoded ? FlaBitmapMediaIRSchema.parse(decoded) : await this.parserWindowManager.hydrate({
          sessionId: operationId,
          mode: 'hydrate-raster',
          source: session.workerSource,
          bitmap,
          allowHrefLeafFallback,
        }, session.sessionId);
        this.assertSessionCurrent(session);
        if (media.id !== mediaId || bitmapSourceKey(media) !== bitmapSourceKey(entry) ||
            media.width !== media.payload.width || media.height !== media.payload.height ||
            media.payload.bytes.byteLength === 0) {
          throw new FlaParserOperationError('PARSER_CRASH', 'FLA parser returned an invalid bitmap result');
        }
        const nextBytes = session.hydratedBytes + media.payload.bytes.byteLength;
        const nextPixels = session.hydratedPixels + media.width * media.height;
        // A tiny PNG may expand into a large RGBA surface. Apply the
        // full-compatibility decoder's cumulative pixel and RGBA bounds to
        // distinct successfully hydrated IDs. The shared pending promise
        // above ensures repeated requests never count the same bitmap twice.
        if (nextBytes > FLA_IMPORT_LIMITS.maxTotalDecodedRgbaBytes ||
            nextPixels > FLA_IMPORT_LIMITS.maxTotalDecodedPixels ||
            nextPixels * 4 > FLA_IMPORT_LIMITS.maxTotalDecodedRgbaBytes) {
          throw new FlaParserOperationError('MEDIA_LIMIT_EXCEEDED', 'The FLA session bitmap budget was exceeded');
        }
        session.hydratedBytes = nextBytes;
        session.hydratedPixels = nextPixels;
        return media;
      });
      session.hydratedMedia.set(mediaId, result);
    }
    try {
      const media = await result;
      this.assertSessionCurrent(session);
      return media;
    } catch (error) {
      if (session.hydratedMedia.get(mediaId) === result) session.hydratedMedia.delete(mediaId);
      throw error;
    }
  }

  private async decodeCompatibility(source: InspectionSession['workerSource'], sessionId: string, inspectionId = sessionId) {
    this.browserRequests++;
    const decoded = await this.parserWindowManager.inspect({ sessionId, mode: 'raster-compatibility', source }, inspectionId);
    if (decoded.source.sha256 !== source.sha256 || decoded.source.byteLength !== source.byteLength ||
        decoded.source.basename !== source.basename) {
      throw new FlaParserOperationError('PARSER_CRASH', 'FLA parser returned a source identity mismatch');
    }
    return decoded.media;
  }

  /** A hover may use the isolated decoder, but must never evict an inspection session. */
  async readPreviewMedia(input: Uint8Array, name: string, signal: AbortSignal): Promise<FlaInspectionIR['media']> {
    return this.runParser(async () => {
      signal.throwIfAborted();
      if (this.active) return [];
      const { bytes, byteLength, basename, sha256, containsActionScript } =
        await preflightFlaBytesAsync({ bytes: input, basename: name }, signal);
      signal.throwIfAborted();
      if (this.active) return [];
      const id = randomUUID();
      const cancel = () => this.parserWindowManager.cancel(id);
      signal.addEventListener('abort', cancel, { once: true });
      try {
        return await this.decodeCompatibility({ bytes, byteLength, basename, sha256, containsActionScript }, id);
      } finally {
        signal.removeEventListener('abort', cancel);
        cancel();
      }
    });
  }

  /** Compatibility for explicit Graphic, Snapshot and Sequence requests. */
  private async loadMedia(session: InspectionSession): Promise<AnimationImportIR['media']> {
    this.assertSessionCurrent(session);
    const { ir: catalog, workerSource } = session;
    if (catalog.media.length === 0) return [];
    const load = session.mediaLoad ??= this.runSessionParser(session, async (operationId) => {
      const decoded = await this.decodeCompatibility(workerSource, operationId, session.sessionId);
      const byReference = new Map(decoded.map((media) => [bitmapSourceKey(media), media]));
      return catalog.media.flatMap((entry) => {
        const item = byReference.get(bitmapSourceKey(entry));
        return item?.payload ? [FlaBitmapMediaIRSchema.parse({ ...item, id: entry.id })] : [];
      });
    });
    try {
      const media = await load;
      this.assertSessionCurrent(session);
      return media;
    } catch (error) {
      if (session.mediaLoad === load) delete session.mediaLoad;
      throw error;
    }
  }

  releaseSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || !this.sessions.delete(sessionId)) return;
    this.parserWindowManager.cancel(session.activeOperationId ?? sessionId);
    session.bitmapWorker?.abort();
    session.hydratedMedia.clear();
    delete session.mediaLoad;
    for (const listener of [...this.sessionReleasedListeners]) {
      try {
        listener(sessionId);
      } catch (error) {
        console.error('FLA session release listener failed.', error);
      }
    }
  }

  onSessionReleased(listener: (sessionId: string) => void): () => void {
    this.sessionReleasedListeners.add(listener);
    return () => this.sessionReleasedListeners.delete(listener);
  }

  markWorkerReady(senderId: number): void {
    this.parserWindowManager.markReady(senderId);
  }

  markWorkerProgress(senderId: number, payload: unknown): void {
    this.parserWindowManager.markProgress(senderId, payload);
  }

  markWorkerResult(senderId: number, payload: unknown): void {
    this.parserWindowManager.markResult(senderId, payload);
  }

  markWorkerError(senderId: number, payload: unknown): void {
    this.parserWindowManager.markError(senderId, payload);
  }

  close(): void {
    this.active?.abortController.abort();
    this.active = null;
    for (const sessionId of [...this.sessions.keys()]) this.releaseSession(sessionId);
    this.sessionReleasedListeners.clear();
    if (!this.parserOwner) this.parserWindowManager.close();
  }
}
