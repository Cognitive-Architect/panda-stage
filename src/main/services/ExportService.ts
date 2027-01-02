import { HashService } from './HashService';
import { convertRgbaToI420 } from '../../shared/rgba-to-i420';
import { frameIndexForTimeMs } from '../../domain/timeline/frame-grid';
import { availableParallelism } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { mapProjectTime } from '../../domain/selectors/projectTime';
import { editorialSequence } from '../../domain/selectors/editorialClock';
import { ExportFrameLookahead, scheduleFrameHelper, startFrameHelpers } from './export-frame-lookahead';
import { trackDrawingProgress } from './drawing-progress';
import { hasSimpleEditorialCuts, resolveDirectExportViewport, supportsBitmapProjection } from '../../shared/stage/direct-export-viewport';
import type { SeriesAudioBus, SeriesAudioFile } from '../../shared/series-audio-delivery';
import { rangeGainEnvelope, selectEditorialAudioBus, selectExportAudioGroups, type EditorialMixClip } from '../../domain/selectors/editorialMix';
import { resolveCompositionAudioClips } from '../../domain/composition-playback';
import type { IdleShotHints } from '../../shared/export-idle';
import { countExportCapture, summarizeExportDeliveryTiming, type ExportExecutionWork, type ExportProcessStage, type ExportCaptureWork, type ExportDeliveryTiming, type ExportReuseEstimate, type RasterDecision, type RasterDecisions, type ExportSegmentEvidence, type SegmentRecoveryRange, type SegmentRedrawReasons } from '../../shared/export-production-check';
import { ExportReplacementRecoveryError } from './FileSystemService';
import { readFrozenMediaBytes } from './ExportPreparationService';
import { readCanonicalPcm16 } from '../../shared/wave-audio-metadata';
import type { ExportVisualIntermediate } from './export-visual-intermediate';
import type { ExportCacheAction } from '../../shared/export-cache';
import { segmentReceipt, inspectEditionPictureMarker, matchesEditionPictureKey, openEditionCheckpoint, soundtrackKey } from './export-edition-checkpoint';
import { cacheOwner, ExportCacheBudget } from './export-cache-budget';
import {
  IndependentMp4Error, matchSegmentSlots, planIndependentMp4Segments, planEditorialMp4Segments, planIndependentWebmSegments, planMixedMp4Segments, planShotSegments,
  runIndependentMp4, segmentSchedule, softwareSegmentEncoding, supportsIndependentMp4, type SegmentDecoderProof, type RetainedIdleSegment, type VerifiedSegmentSlot,
} from './export-independent-mp4';
import {
  directSegmentKey,
  planDirectBatchSegments,
  planDirectSegmentLayout,
  runDirectPngSequenceBatch,
  unpackPngBatchResult,
  runDirectWebCodecsBatch,
  runParallelWebmAlphaBatch,
} from './export-direct-batch';
import { planEditorialSegmentQualification } from './export-editorial-segment-plan';
import { independentWebmAdapter, sameWebmFrames } from './export-independent-webm';
import { frozenVisualInputs, visualManifest } from './export-visual-inputs';
import { ExportVisualCache, prepareFrozenVisualReuse } from './export-still-shot';
import { EncodedExportCheckpoint, type PictureProtection } from './export-encoded-checkpoint';
import { encodedTrack, encodedTrackKey, frameCheckpointIdentity, openExportFrameCheckpoint, type ExportFrameCheckpoint } from './export-frame-checkpoint';
import { PassThrough, type Readable } from 'node:stream';
import { RgbParts, writeEncoderFrame, type EncoderFrame } from './export-encoder-write';
import { randomUUID } from 'node:crypto';
import { copyFile, link, lstat, mkdir, mkdtemp, open, opendir, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { projectDurationMs } from '../../domain/selectors/projectDuration';
import { segmentDecodeKeys, validPictureRows, frozenMixFileStamp, type DecodedMp4Segments, type FFmpegAdapter, type PreparedMixProbe } from './FFmpegAdapter';
import {
  prepareExportVideoFrameSupply,
  type ExportVideoFrameSupply,
} from './FlaEmbeddedVideoService';
import {
  ProjectSchema,
  buildExportAudioMixPlan,
  buildFormalExportAudioMixPlan,
} from '../../domain';
import type { ExportAudioMixPlan } from '../../shared/audio-mix-types';
import {
  ExportProbeConfigSchema,
  FullProbeExportRequestSchema,
  MAX_PENDING_FRAMES,
  MAX_RAW_EXPORT_FRAME_BYTES,
  computeLayerExportAnchor,
  formalFrameCount,
  formatFrameFileName,
  formatSpriteSheetFrameName,
  formatSpriteSheetPageImageName,
  frameTimeMs,
  iterateFormalProjectFrameSchedule,
  iterateFormalFrameSchedule,
  planPngSequenceFrames,
  iterateScopedExportFrames,
  resolveExportScope,
  planSpriteSheetPages,
  resolveDirectBatchBitrateKbps,
  type ExportEncodePngBatchRequest,
  type ExportEncodePngBatchResult,
  type ExportEncodeVideoBatchRequest,
  type AcceptVideoSegment,
  type ExportEncodeVideoBatchResult,
  type ExportFrameReady,
  type ExportJobPhase,
  type ExportJobStatus,
  type ExportJobUpdate,
  type ExportLoadProbeRequest,
  type ExportLoadFormalRequest,
  type ExportProbeConfig,
  type ExportProbeLoaded,
  type ExportRenderFrameRequest,
  type FullProbeExportRequest,
  type ProjectFrameScheduleEntry,
  type SpriteSheetPlan,
} from '../../shared/export-types';
import {
  SpriteSheetAtlasOptionsSchema,
  type SpriteSheetAtlasOptions,
} from '../../shared/export-preparation-types';
import {
  StreamingSpriteSheetPacker,
  buildPixiPageManifest,
  decodeRgbaPng,
  formatPixiPageJsonName,
  scaleRgbaImage,
  trimRgbaImage,
  type FlushedAtlasPage,
  type PackedSpriteFrame,
} from './sprite-sheet-atlas';
import type {
  AudioProbeResult,
  MuxAudioMixRequest,
  VideoProbeResult,
} from '../../shared/ffmpeg-types';
import type { FrozenExportInput } from './ExportPreparationService';
import { freezeMp4OutputProfile, type ExportOutputFps, type ExportRenderSettings } from '../../shared/export-output-profile';
import type { FrameFileSystem } from './FileSystemService';
import { ExportObservationRegionSchema, MAX_OBSERVATION_SAMPLES, MAX_SILHOUETTE_WINDOW_FRAMES, observationRegionFits, type ExportObservationRegion } from '../../shared/desktop-frame-observation';

export interface FrameRenderer {
  readonly supportsRawRgba?: boolean;
  readonly supportsRgb24?: boolean;
  readonly directTargetOutput?: boolean;
  readonly supportsSegmentStreaming?: boolean;
  readonly visualCacheIdentity?: string;
  loadProbe(request: ExportLoadProbeRequest): Promise<ExportProbeLoaded>;
  loadFormal?(request: ExportLoadFormalRequest): Promise<{ jobId: string; acknowledged: true }>;
  renderFrame(request: ExportRenderFrameRequest): Promise<ExportFrameReady>;
  cancelJob(jobId: string): boolean;
  prepareJob?(kind?: 'probe' | 'formal'): Promise<void>;
  releaseJob?(jobId: string, allowRetake?: boolean): void;
  beginBoundedFormalReuse?(): () => void;
  encodeAacAudio?(
    pcmBytes: Uint8Array,
    sampleRate: 48_000,
    channels: 2,
    bitrate: number,
    signal?: AbortSignal,
  ): Promise<{
    sampleRate: 48_000;
    channels: 2;
    audioSpecificConfig: Uint8Array;
    sampleDurations: number[];
    sampleSizes: number[];
    payload: Uint8Array;
  } | null>;
  encodeDirectVideoBatch?(
    request: Omit<ExportEncodeVideoBatchRequest, 'requestId'>,
    signal?: AbortSignal,
    acceptSegment?: AcceptVideoSegment,
  ): Promise<ExportEncodeVideoBatchResult>;
  encodeDirectPngBatch?(
    request: Omit<ExportEncodePngBatchRequest, 'requestId'>,
    signal?: AbortSignal,
    observationRepair?: boolean,
  ): Promise<ExportEncodePngBatchResult>;
}

export type { ExportReuseEstimate } from '../../shared/export-production-check';

export interface FullProbeMediaAdapter {
  encodePngSequence(
    request: {
      framesDirectory: string;
      outputPath: string;
      fps: ExportOutputFps;
      quality?: 'standard' | 'high' | 'compact';
      webmAlpha?: true;
      videoBitrateKbps?: number;
      overwrite: boolean;
    },
    signal?: AbortSignal,
    actorGifPixels?: number,
  ): Promise<unknown>;
  renderObservationSoundtrack?: FFmpegAdapter['renderObservationSoundtrack'];
  clearAudioMixCache?: FFmpegAdapter['clearAudioMixCache'];
  renderAlignedSoundtrack?: FFmpegAdapter['renderAlignedSoundtrack'];
  encodePngStream?(request: {
    outputPath: string; fps: number; frameCount: number; quality?: 'standard' | 'high' | 'compact'; webmAlpha?: true; videoBitrateKbps?: number; threads?: number;
  }, input: Readable, signal?: AbortSignal): Promise<void>;
  encodeRawVideoStream?: FFmpegAdapter['encodeRawVideoStream'];
  getResumeEncoderIdentity?: FFmpegAdapter['getResumeEncoderIdentity'];
  getFastAacIdentity?: FFmpegAdapter['getFastAacIdentity'];
  getProbeIdentity?: FFmpegAdapter['getProbeIdentity'];
  encodeIndependentMp4Segment?: FFmpegAdapter['encodeIndependentMp4Segment'];
  joinIndependentMp4Segments?: FFmpegAdapter['joinIndependentMp4Segments'];
  inspectIndependentMp4?: FFmpegAdapter['inspectIndependentMp4'];
  inspectIndependentWebm?: FFmpegAdapter['inspectIndependentWebm'];
  joinIndependentWebmSegments?: FFmpegAdapter['joinIndependentWebmSegments'];
  checkMp4Revision?: FFmpegAdapter['checkMp4Revision'];
  probeRawH264Encoder?: FFmpegAdapter['probeRawH264Encoder'];
  ensureWebmAlpha?(workDirectory: string, signal?: AbortSignal): Promise<void>;
  verifyWebmAlphaDecode?(filePath: string, signal?: AbortSignal): Promise<string>;
  encodeSpriteSheet?(request: {
    framesDirectory: string;
    outputPath: string;
    frameCount: number;
    columns: number;
    rows: number;
    fps: number;
  }, signal?: AbortSignal): Promise<void>;
  probeAudioFile?(
    audioPath: string,
    signal?: AbortSignal,
    purpose?: 'mix',
  ): Promise<AudioProbeResult>;
  attachVerifiedSoundtrack?(video: string, source: string, output: string, signal: AbortSignal): Promise<void>;
  matchesMp4Picture?: FFmpegAdapter['matchesMp4Picture'];
  mp4PictureTable?: FFmpegAdapter['mp4PictureTable'];
  renderFormalMp4Soundtrack?: FFmpegAdapter['renderFormalMp4Soundtrack'];
  muxAudioMix?(
    request: MuxAudioMixRequest,
    signal?: AbortSignal,
    preparedProbes?: ReadonlyMap<string, PreparedMixProbe>,
    timing?: import('./export-aac-segments').SoundtrackTiming,
  ): Promise<unknown>;
  probeVideo: FFmpegAdapter['probeVideo'];
  setAacEncoder?: FFmpegAdapter['setAacEncoder'];
  getActiveProcessCount?(): number;
}

export interface ExportJobRecord {
  jobId: string;
  drawing?: ExportJobUpdate['drawing'];
  attemptId?: string;
  snapshotId?: string;
  status: ExportJobStatus;
  phase: ExportJobPhase;
  durationMs: number;
  totalFrames: number;
  completedFrames: number;
  outputDirectory: string | null;
  error: string | null;
  originalError?: string | null;
  cleanupError?: string | null;
  outputPath?: string;
  /** Internal identity captured at native publication, never a later path lookup. */
  publishedFileIdentity?: string;
  incomplete?: boolean;
  diagnostics?: string[];
  deliveryWarnings?: string[];
  recoveryPath?: string;
  exportStats?: {
    elapsedMs: number;
    intervals: Record<string, number>;
    publishedMs?: number;
    frameWork?: FrameExportMetrics['timing'];
    executionWork?: ExportExecutionWork;
    captureWork?: ExportCaptureWork;
    deliveryTiming?: ExportDeliveryTiming;
    renderedFrames: number;
    renderedByShot?: Record<string, number>;
    discardedCaptures: number;
    visualReuseFrames: number;
    rasterDecisions?: RasterDecisions;
    checkpointFrames: number;
    encodedReuseFrames: number;
    encodedSegmentsReused?: number;
    segmentRedrawReasons?: SegmentRedrawReasons;
    segmentRecoveryRanges?: SegmentRecoveryRange[];
    segmentEvidence?: ExportSegmentEvidence;
    repeatedSegmentFrames: number;
    encoderInputFrames: number;
    encoderInputBytes: number;
    route: 'edition' | 'track' | 'segments' | 'pipe' | 'sequence';
    soundtrack?: 'reused' | 'mixed';
    avMux: 'performed' | 'unchanged-edition' | 'not-needed';
    checkpoint: string;
    fallbacks: string[];
  };
}

interface FrameExportMetrics {
  peakPendingWrites: number;
  captureWork?: ExportCaptureWork;
  reusedVisualFrames?: number;
  rasterDecisions?: RasterDecisions;
  resumedFrames?: number;
  reusedEncodedVideo?: boolean;
  encodedSegmentsReused?: number;
  segmentRedrawReasons?: SegmentRedrawReasons;
  segmentRecoveryRanges?: SegmentRecoveryRange[];
  segmentEvidence?: ExportSegmentEvidence;
  encodedFramesReused?: number;
  repeatedSegmentFrames?: number;
  timing?: {
    loadMs: number; mediaSupplyMs: number; renderRoundTripMs: number;
    sinkBackpressureMs: number; finalDrainMs: number;
    renderedPayloadBytes: number;
  };
  totalBytes: number;
  elapsedMs: number;
  memory: {
    heapUsedStart: number;
    heapUsedPeak: number;
    heapUsedEnd: number;
    rssStart: number;
    rssPeak: number;
    rssEnd: number;
  };
}

export interface ExportProbeResult extends ExportJobRecord, FrameExportMetrics {
  status: 'completed';
  phase: 'finished';
  outputDirectory: string;
}

export interface FullProbeExportResult extends ExportJobRecord {
  status: 'completed';
  phase: 'finished';
  outputDirectory: null;
  projectDirectory: string;
  outputPath: string;
  probe: VideoProbeResult;
  elapsedMs: number;
  render: FrameExportMetrics;
}

export interface FullProbeExportHandle {
  jobId: string;
  completion: Promise<FullProbeExportResult>;
}

export type IdlePredictionEvent = VerifiedSegmentSlot & {
  projectRoot: string; projectId: string; openInstanceId: number; revision: number;
  kind: 'predicted-write' | 'foreground-read' | 'slot-write';
  anchorShotId?: string;
};
export interface IdleRenderResult {
  firstSegment?: { shotId: string; timeMs: number };
  status: 'ready' | 'partial' | 'skipped';
  reason?: string;
  totalFrames: number;
  renderedFrames: number;
  encoderInputFrames: number;
  encodedReuseFrames: number;
  elapsedMs: number;
}

type IdleResume = { identity: string; limit: number };
export type IdleProgress = (completed: number, total: number, retained?: number, resume?: IdleResume,
  sealedSegments?: readonly RetainedIdleSegment[]) => void;

interface ActiveJob {
  idleHints?: IdleShotHints;
  idlePredictionLimit?: number;
  idleProgress?: IdleProgress;
  idleRetainedFrames?: number;
  idleResume?: IdleResume;
  jobId: string;
  controller: AbortController;
  acceptsCancellation: boolean;
  frameRendererReleased?: true;
  /** A paused export still owns the next turn after its current foreground borrower. */
  foregroundHandoff?: true;
  beforeFormalFrame?: () => Promise<void> | undefined;
  /** Main's monotonic time at the submit action. Queued work has no click to ignore. */
  submittedAt?: number;
  completion?: Promise<unknown>;
}

class ExportCancelledError extends Error {}
class ExportCleanupError extends Error {
  constructor(
    readonly resource: 'job-directory' | 'final-output-staging',
    message: string,
    readonly originalError?: unknown,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export class ExportJobError extends Error {
  constructor(
    readonly jobId: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(`Export Job ${jobId}: ${message}`, options);
    this.name = 'ExportJobError';
  }
}

type JobListener = (update: ExportJobUpdate) => void;

/** Reuse only the revision reader's table for this exact staged movie.
 * Wait for both readers before the export owner can remove the staging file. */
export async function probeLongDelivery(signal: AbortSignal, frames: number, full: () => Promise<VideoProbeResult>,
  readTable: () => Promise<string[] | undefined>, candidate: string[] | undefined, current: () => Promise<boolean>) {
  const rows = candidate && validPictureRows(candidate, frames);
  const reuse = rows && await current();
  const [checked, table] = await Promise.allSettled([full(), reuse ? rows : readTable()]);
  signal.throwIfAborted();
  if (checked.status === 'rejected') throw checked.reason;
  if (reuse && !await current()) throw Error('发布检查期间成片或检查工具发生变化，请重新导出。');
  const packets = table.status === 'fulfilled' ? table.value : undefined;
  if (rows && !reuse && (!packets || rows.some((row, index) => row !== packets[index])))
    throw Error('发布检查期间画面样本发生变化，未发布。');
  return { result: checked.value, packets };
}

async function deliveryIdentity(file: string) {
  const entry = await lstat(file, { bigint: true }).catch(() => undefined);
  return entry?.isFile() && entry.nlink === 1n
    ? [entry.dev, entry.ino, entry.size, entry.mtimeNs, entry.ctimeNs].join(':') : undefined;
}

type PublishedMp4 = { frames: number; edition?: string; picture?: string; shortKey?: string;
  verified?: { tool: string; probe: VideoProbeResult; packets?: string[] } };

// Existing formal export and idle owners lend the same renderer only at
// drained frame boundaries. Distinguish actual observation work so background
// analyses do not contend on the same terms as a director awaiting a frame.
export type ForegroundRenderPriority = 'key-frame' | 'agent-awaited' | 'continuous' | 'batch-analysis';
const foregroundExportShares: Record<ForegroundRenderPriority, { frames: number; ms: number }> = {
  'key-frame': { frames: 4, ms: 100 },
  'agent-awaited': { frames: 8, ms: 200 },
  continuous: { frames: 12, ms: 300 },
  'batch-analysis': { frames: 32, ms: 800 },
};

export class ExportService {
  private readonly jobs = new Map<string, ExportJobRecord>();
  private readonly completedOutputPaths = new Map<string, string>();
  private readonly listeners = new Set<JobListener>();
  private foregroundRequest?: { priority: ForegroundRenderPriority; requestedAt: number; grant: () => Promise<void> | undefined };
  private foregroundTurn?: Promise<void>;
  private activatingExport = false;
  private get foregroundOwnsRenderer(): boolean { return !!this.foregroundTurn; }
  private activeJob: ActiveJob | null = null;
  private readonly cacheBudget?: ExportCacheBudget;
  private lastMp4?: PublishedMp4;
  private rangeFrames?: ExportVisualCache;
  private rangeIdle?: NodeJS.Timeout;
  private previousMp4?: PublishedMp4 & { expiresAt: number };
  private readonly verifiedSegments = new Map<string, SegmentDecoderProof>();
  private readonly directDrawingKeysByOwner = new Map<string, Map<string, string>>();
  private readonly loadedDrawingKeyOwners = new Set<string>();
  private previousSegmentReceipt?: { owner: string; evidence: ExportSegmentEvidence };
  // A checked segmented delivery can guide lazy renderer startup even
  // if it does not qualify for reusable, content-bound decode keys.
  private lastDecodedSegments?: { owner: string; tool: string; keys?: string[] };
  private cacheChange?: Promise<unknown>;


  constructor(
    private readonly renderer: FrameRenderer,
    private readonly fileSystem: FrameFileSystem,
    private readonly mediaAdapter?: FullProbeMediaAdapter,
    private readonly visualIntermediate?: ExportVisualIntermediate,
    private readonly onCacheClear?: (root: string, projectId: string, all: boolean) => void,
    private readonly publishedVisuals = new ExportVisualCache(),
    private readonly drawingHelper?: (project: FrozenExportInput['candidate']['project'], slot: 1 | 2) => FrameRenderer | undefined,
    private readonly onIdlePrediction?: (event: IdlePredictionEvent) => void,
    private readonly foregroundWork?: (since?: number) => 'editing' | 'playback' | undefined,
    private readonly pictureProtection?: PictureProtection,
    private readonly productionCache?: import('./ProductionCacheManager').ProductionCacheManager,
  ) {
    if (visualIntermediate) this.cacheBudget = new ExportCacheBudget(path.dirname(visualIntermediate.checkpointDirectory), productionCache);
    if (renderer.encodeAacAudio && mediaAdapter?.setAacEncoder) {
      const encodeAac = renderer.encodeAacAudio.bind(renderer);
      mediaAdapter.setAacEncoder(async (mixed, bitrateBps, signal) => {
        const pcmBytes = new Uint8Array(
          mixed.interleaved.buffer,
          mixed.interleaved.byteOffset,
          mixed.interleaved.byteLength,
        );
        const result = await encodeAac(pcmBytes, mixed.sampleRate, mixed.channels, bitrateBps, signal);
        if (!result) return null;
        const samples: Array<{ data: Uint8Array; duration: number }> = [];
        let cursor = 0;
        for (let i = 0; i < result.sampleSizes.length; i++) {
          const size = result.sampleSizes[i]!;
          const duration = result.sampleDurations[i] ?? 1024;
          samples.push({ data: result.payload.subarray(cursor, cursor + size), duration });
          cursor += size;
        }
        return {
          sampleRate: result.sampleRate,
          channels: result.channels,
          audioSpecificConfig: result.audioSpecificConfig,
          samples,
        };
      });
    }
  }

  // Only the next nearby cut may borrow the job's existing raster budget.
  // Release it even if the editor stays open without another export.
  private rememberRange(frames?: ExportVisualCache) {
    clearTimeout(this.rangeIdle);
    this.rangeFrames = frames;
    if (frames) this.rangeIdle = setTimeout(() => { this.rangeFrames = undefined; }, 60_000).unref();
  }

  async manageExportCache(action: ExportCacheAction, root: string, projectId: string) {
    const budget = this.cacheBudget;
    const storage = this.visualIntermediate;
    if (!budget || !storage || this.cacheChange || (action.kind !== 'inspect' && (this.activeJob || this.foregroundOwnsRenderer))) return;
    const clear = action.kind === 'clear' && action.scope === 'all';
    if (action.kind === 'clear') this.onCacheClear?.(root, projectId, clear);
    const run = async () => {
      const owner = cacheOwner(root, projectId);
      const result = await budget.manage(action, owner);
      if (clear) {
        this.publishedVisuals.clear();
        this.directDrawingKeysByOwner.clear();
        this.loadedDrawingKeyOwners.clear();
      } else if (action.kind === 'clear') {
        this.directDrawingKeysByOwner.delete(owner);
        this.loadedDrawingKeyOwners.delete(owner);
      }
      if (action.kind === 'clear') this.mediaAdapter?.clearAudioMixCache?.();
      if (action.kind !== 'inspect') {
        this.rememberRange();
        this.previousMp4 = undefined;
        this.publishedVisuals.rememberEdition();
      }
      const pixels = await storage.inspectPixels(clear).catch(() => { result.failed++; return 0; });
      return { ...result, rendererReady: storage.active, pixelBytes: clear ? 0 : pixels,
        removedBytes: result.removedBytes + (clear ? pixels : 0) };
    };
    if (action.kind === 'inspect') return run();
    return this.changeCache(run());
  }

  async reclaimIdlePixels(canContinue: () => boolean) {
    const idle = () => !this.activeJob && !this.foregroundOwnsRenderer && !this.foregroundRequest && canContinue();
    if (this.cacheChange || !this.visualIntermediate || !idle()) return 0;
    return this.changeCache(this.visualIntermediate.reclaimPublishedPixels(idle));
  }

  private async changeCache<T>(pending: Promise<T>) {
    this.cacheChange = pending;
    try { return await pending; }
    finally {
      this.cacheChange = undefined;
      this.notifyRendererAvailable();
    }
  }

  getActiveJobId(): string | null {
    return this.activeJob?.idleProgress ? null : this.activeJob?.jobId ?? null;
  }

  /** Private work never claims an output or presents a formal export progress dialog. */
  async renderIdle(input: FrozenExportInput, signal: AbortSignal, progress: IdleProgress,
    hints?: IdleShotHints, predictionLimit = 0): Promise<IdleRenderResult> {
    const { candidate } = input;
    const { project, scope, renderSettings: settings } = candidate;
    const { shots, durationMs, sampleDurationMs } = scope ? resolveExportScope(project, scope) :
      { shots: project.shots, durationMs: projectDurationMs(project), sampleDurationMs: undefined };
    const totalFrames = formalFrameCount(durationMs, settings.fps, sampleDurationMs);
    const skip = (reason: string): IdleRenderResult => ({ status: 'skipped', reason, totalFrames, elapsedMs: 0,
      renderedFrames: 0, encoderInputFrames: 0, encodedReuseFrames: 0 });
    if (project.activeEditorialSequenceId || candidate.stageSize || !this.visualIntermediate?.active || !this.mediaAdapter || !this.renderer.loadFormal ||
        this.renderer.directTargetOutput || !('format' in settings) || settings.format !== 'mp4' ||
        process.env.PANDA_STAGE_O1_MEASURE_TRANSPORT === '1') return skip('unsupported-route');
    const frozen = { ...input, allowFrozenDraftReuse: true as const };
    const visual = frozenVisualInputs(frozen, shots, this.visualIntermediate.subtitleEnvironment);
    if (visual.reason) return skip(visual.reason);
    if (!(await this.cacheBudget?.plan())?.writable) return skip('low-space');
    signal.throwIfAborted();
    if (this.activeJob || this.foregroundOwnsRenderer || this.foregroundRequest || this.cacheChange) return skip('busy');
    const active = this.createJob({ durationMs, fps: settings.fps, totalFrames, idleProgress: progress });
    active.idleHints = hints;
    active.idlePredictionLimit = predictionLimit;
    const abort = () => this.cancelJob(active.jobId);
    signal.addEventListener('abort', abort, { once: true });
    try {
      const completion = this.executeFormalExport(active, frozen, async () => signal.throwIfAborted(), this.mediaAdapter, true);
      active.completion = completion;
      return await completion;
    } finally {
      signal.removeEventListener('abort', abort);
      this.jobs.delete(active.jobId);
    }
  }

  async interruptIdle() {
    const active = this.activeJob;
    if (!active?.idleProgress) return;
    this.cancelJob(active.jobId);
    await this.waitForJob(active.jobId);
  }

  private supportsRawFrames(settings: { width: number; height: number }) {
    return process.env.PANDA_STAGE_EXPORT_FRAME_TRANSPORT !== 'png' &&
      Boolean(this.renderer.supportsRawRgba && this.mediaAdapter?.encodeRawVideoStream) &&
      settings.width % 2 === 0 && settings.height % 2 === 0 &&
      settings.width * settings.height * 4 <= MAX_RAW_EXPORT_FRAME_BYTES;
  }

  private directBatchProfile(candidate: FrozenExportInput['candidate']) {
    const settings = candidate.renderSettings;
    const preference = process.env.PANDA_STAGE_EXPORT_DIRECT_BATCH;
    if (preference === '0' || process.env.PANDA_STAGE_EXPORT_INDEPENDENT_MP4 === '0' ||
        process.env.PANDA_STAGE_EXPORT_INDEPENDENT_MP4 === 'cavlc' ||
        process.env.PANDA_STAGE_O1_MEASURE_TRANSPORT === '1' || candidate.stageSize || candidate.actorDelivery ||
        this.renderer.directTargetOutput || typeof this.renderer.encodeDirectVideoBatch !== 'function' ||
        !('format' in settings) || settings.format !== 'mp4' || settings.width % 2 || settings.height % 2) return;
    if ('quality' in settings && settings.quality === 'high' &&
        !('videoBitrateKbps' in settings && settings.videoBitrateKbps !== undefined) && preference !== 'force') return;
    const bitrateKbps = resolveDirectBatchBitrateKbps(settings);
    return { bitrateKbps, identity: `direct-webcodecs-h264-v2:${bitrateKbps}` };
  }

  /** Optional, read-only preflight. Count encoder slots, not renderer calls:
   * identical drawings may still reduce captures on a segment miss. */
  async estimateReuse(candidate: FrozenExportInput['candidate'], signal?: AbortSignal): Promise<ExportReuseEstimate> {
    const { project, renderSettings: settings } = candidate;
    const storage = this.visualIntermediate;
    const editorial = candidate.scope?.kind !== 'shot' && (project.activeEditorialSequenceId || candidate.scope?.kind === 'sequence');
    const adapter = this.mediaAdapter;
    const routeIdentity = storage?.active && !this.renderer.directTargetOutput && process.env.PANDA_STAGE_O1_MEASURE_TRANSPORT !== '1'
      ? JSON.stringify([storage.rendererIdentity, this.renderer.visualCacheIdentity, this.supportsRawFrames(settings)]) : undefined;
    const editorialEncoder = editorial && routeIdentity ? await adapter?.getResumeEncoderIdentity?.() : undefined;
    const editorialPlan = editorial ? await planEditorialSegmentQualification(candidate, routeIdentity, editorialEncoder, storage?.subtitleEnvironment, signal) : undefined;
    const unavailable = (reason: string): ExportReuseEstimate => ({ status: 'unavailable', reason, ...(editorialPlan && { editorialPlan }) });
    if (candidate.stageSize || !storage?.active || !adapter || this.renderer.directTargetOutput ||
        process.env.PANDA_STAGE_O1_MEASURE_TRANSPORT === '1' || !('format' in settings) ||
        settings.format !== 'mp4' || ('videoBitrateKbps' in settings && settings.videoBitrateKbps !== undefined && process.platform === 'win32' &&
          process.env.PANDA_STAGE_EXPORT_H264_ENCODER && this.supportsRawFrames(settings))) {
      return unavailable('unsupported-profile');
    }
    const scope = candidate.scope ?? { kind: 'project' as const };
    const { shots, durationMs, sampleDurationMs } = resolveExportScope(project, scope);
    const visual = visualManifest(candidate, shots, storage.subtitleEnvironment);
    if (visual.reason) return unavailable(visual.reason);
    // The manifest check above has already excluded video media and hardware probing.
    const direct = editorial ? undefined : this.directBatchProfile(candidate);
    const encoder = direct?.identity ?? (editorial ? editorialEncoder : await adapter.getResumeEncoderIdentity?.());
    if (!encoder) return unavailable('encoder-identity');
    const renderer = JSON.stringify([storage.rendererIdentity, this.renderer.visualCacheIdentity]);
    const totalFrames = formalFrameCount(durationMs, settings.fps, sampleDurationMs);
    const raw = this.supportsRawFrames(settings);
    const directory = storage.checkpointDirectory;
    const root = path.dirname(directory);
    const parent = await lstat(root).catch(() => undefined);
    if (parent && (!parent.isDirectory() || parent.isSymbolicLink())) return unavailable('checkpoint-storage');
    {
      const solidClear = 'transparent' in settings && !settings.transparent && !settings.background;
      const key = frameCheckpointIdentity(candidate, visual, renderer, raw ? 'rgba' : 'png', solidClear);
      if (await encodedTrack(directory, key, encoder).available()) {
        return { status: 'estimated', route: 'track', totalFrames, encodedReuseFrames: totalFrames, encoderInputFrames: 0, ranges: [], ...(editorialPlan && { editorialPlan }) };
      }
    }
    const preference = process.env.PANDA_STAGE_EXPORT_INDEPENDENT_MP4;
    if (!direct && (project.activeEditorialSequenceId || !visual.complex || preference === '0' || (!raw && preference !== '1') ||
        !adapter.encodeIndependentMp4Segment || !adapter.inspectIndependentMp4 || !adapter.joinIndependentMp4Segments ||
        !supportsIndependentMp4(candidate, totalFrames))) return unavailable('no-segment-plan');
    const frames = iterateScopedExportFrames(project, scope, settings.fps);
    const layout = direct
      ? await planDirectSegmentLayout(candidate, visual, frames, totalFrames, renderer, encoder, signal)
      : await planShotSegments(candidate, visual, frames, totalFrames, renderer, encoder, raw, signal);
    if (!layout) return unavailable('no-segment-plan');
    const encoding = softwareSegmentEncoding(!direct && raw, !!this.renderer.supportsRgb24, preference);
    const { matches } = await matchSegmentSlots(root, layout, encoding, (await this.cacheBudget?.plan())?.slotLimit);
    const shared = direct && this.productionCache
      ? await this.productionCache.open().then(() => this.productionCache, () => undefined) : undefined;
    const segmentOwner = cacheOwner(candidate.projectRoot, project.id);
    const ranges: Extract<ExportReuseEstimate, { status: 'estimated' }>['ranges'] = [];
    const shotNames = new Map(shots.map(shot => [shot.id, shot.name]));
    let encoderInputFrames = 0;
    layout.forEach(({ from, count, shotId }, i) => {
      const { hit, miss } = matches[i]!;
      if (hit || shared?.indexed(directSegmentKey(segmentOwner, layout[i]!.cacheKey), segmentOwner)) return;
      encoderInputFrames += count;
      const last = ranges.at(-1);
      if (last && last.shotId === shotId && last.endFrameExclusive === from && last.reason === miss) last.endFrameExclusive += count;
      else ranges.push({ shotId: shotId!, shotName: shotNames.get(shotId!), fromFrame: from,
        endFrameExclusive: from + count, ...(miss && { reason: miss }) });
    });
    return { status: 'estimated', route: 'segments', totalFrames, encodedReuseFrames: totalFrames - encoderInputFrames,
      encoderInputFrames, ranges };
  }

  canCancelJob(jobId: string): boolean {
    return (
      this.activeJob?.jobId === jobId &&
      this.activeJob.acceptsCancellation &&
      !this.activeJob.controller.signal.aborted
    );
  }

  /** The job may still be muxing, verifying or publishing after rendering ends. */
  reservesFrameRenderer(): boolean {
    return Boolean(this.activeJob && !this.activeJob.frameRendererReleased);
  }

  /**
   * Hand one short foreground batch the existing renderer. Acquiring a turn
   * does not start rendering; its owner must release after its native job
   * settles, including cancellation or publication failure.
   */
  async acquireForegroundRenderer(signal: AbortSignal, priority: ForegroundRenderPriority = 'agent-awaited'): Promise<() => void> {
    signal.throwIfAborted();
    if (this.foregroundRequest || this.foregroundOwnsRenderer) {
      throw new Error('A foreground renderer turn is already requested.');
    }
    return new Promise((resolve, reject) => {
      const abort = () => {
        this.foregroundRequest = undefined;
        reject(signal.reason);
      };
      this.foregroundRequest = { priority, requestedAt: performance.now(), grant: () => {
        signal.removeEventListener('abort', abort);
        this.foregroundRequest = undefined;
        if (signal.aborted) {
          reject(signal.reason);
          return undefined;
        }
        this.foregroundTurn = new Promise<void>(finished => {
          let released = false;
          resolve(() => {
            if (released) return;
            released = true;
            this.foregroundTurn = undefined;
            finished();
            this.notifyRendererAvailable();
          });
        });
        return this.foregroundTurn;
      } };
      signal.addEventListener('abort', abort, { once: true });
      this.notifyRendererAvailable();
    });
  }

  /** One accepted snapshot may be overtaken by a short observation while
   * its media are being verified. Reserve the next safe boundary, without
   * waiting for the entire observation queue to drain. */
  async startAfterForeground<T>(start: () => T, signal: AbortSignal): Promise<T> {
    if (this.activatingExport) throw new Error('Another formal export is starting.');
    this.activatingExport = true;
    try {
      if (this.foregroundTurn) await this.waitOutForeground(this.foregroundTurn, signal);
      signal.throwIfAborted();
      return start();
    } finally {
      this.activatingExport = false;
      this.notifyRendererAvailable();
    }
  }

  private notifyRendererAvailable(): void {
    if (!this.activatingExport && !this.cacheChange && !this.activeJob?.foregroundHandoff && !this.foregroundOwnsRenderer &&
        !this.reservesFrameRenderer()) void this.foregroundRequest?.grant();
  }

  private waitOutForeground(turn: Promise<void>, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      void turn.then(() => {
        signal.removeEventListener('abort', abort);
        resolve();
      });
    });
  }

  async waitForJob(jobId: string): Promise<void> {
    const active = this.activeJob;
    if (!active || active.jobId !== jobId) return;
    await active.completion?.then(
      () => undefined,
      () => undefined,
    );
  }

  getActiveProcessCount(): number {
    return this.mediaAdapter?.getActiveProcessCount?.() ?? 0;
  }

  getJob(jobId: string): ExportJobRecord | null {
    const job = this.jobs.get(jobId);
    return job ? { ...job } : null;
  }

  getReplacementRecoveryPath(jobId: string): string | null {
    const job = this.jobs.get(jobId);
    return job?.status === 'failed' ? job.recoveryPath ?? null : null;
  }

  getCompletedOutputPath(jobId: string): string | null {
    return this.completedOutputPaths.get(jobId) ?? null;
  }

  subscribe(listener: JobListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  setDrawingMode(jobId: string, mode: NonNullable<ExportJobUpdate['drawing']>['mode']): boolean {
    const record = this.jobs.get(jobId);
    if (this.activeJob?.jobId !== jobId || !record?.drawing || record.status !== 'running' ||
        record.completedFrames >= record.totalFrames) return false;
    if (mode !== record.drawing.mode) {
      record.drawing = { mode, workers: record.drawing.workers, drawn: record.drawing.drawn };
      this.emit(record);
    }
    return true;
  }

  cancelJob(jobId: string): boolean {
    const active = this.activeJob;
    if (!active || active.jobId !== jobId) {
      return false;
    }
    if (!active.acceptsCancellation) {
      return false;
    }
    const record = this.requireJob(jobId);
    if (active.controller.signal.aborted) {
      return true;
    }
    record.status = 'cancelling';
    this.emit(record);
    active.controller.abort();
    if (!active.frameRendererReleased) this.renderer.cancelJob(jobId);
    return true;
  }

  cancelActiveJob(): boolean {
    const jobId = this.activeJob?.jobId;
    return jobId ? this.cancelJob(jobId) : false;
  }

  async cleanupJob(jobId: string): Promise<void> {
    const job = this.jobs.get(jobId);
    if (!job?.outputDirectory) {
      return;
    }
    const directory = job.outputDirectory;
    job.phase = 'cleaning';
    this.emit(job);
    try {
      await this.fileSystem.cleanupJobDirectory(directory);
      job.outputDirectory = null;
      this.emit(job);
    } catch (error) {
      const reason = this.errorMessage(error);
      job.status = 'failed';
      job.originalError = null;
      job.cleanupError = reason;
      job.error = `临时目录清理失败：${reason}`;
      this.emit(job);
      throw new ExportJobError(jobId, job.error, { cause: error });
    }
  }

  async runProbe(rawConfig: ExportProbeConfig): Promise<ExportProbeResult> {
    const config = ExportProbeConfigSchema.parse(rawConfig);
    const active = this.createJob(config);
    const record = this.requireJob(active.jobId);
    let jobDirectory: string | null = null;

    try {
      jobDirectory = await this.fileSystem.createJobDirectory(active.jobId);
      record.outputDirectory = jobDirectory;
      const metrics = await this.renderFrames(
        active,
        record,
        config,
        jobDirectory,
        () => this.renderer.loadProbe({ jobId: active.jobId, ...config }),
      );
      this.throwIfCancelled(active);
      record.status = 'completed';
      record.phase = 'finished';
      this.emit(record);
      return {
        ...record,
        status: 'completed',
        phase: 'finished',
        outputDirectory: jobDirectory,
        ...metrics,
      };
    } catch (error) {
      throw await this.finishFailedJob(active, record, jobDirectory, error);
    } finally {
      this.clearActiveJob(active);
    }
  }

  startFullProbe(rawRequest: FullProbeExportRequest): FullProbeExportHandle {
    const request = FullProbeExportRequestSchema.parse(rawRequest);
    if (!this.mediaAdapter) {
      throw new Error('Full probe export requires an FFmpeg adapter.');
    }
    const audioMixPlan = buildExportAudioMixPlan(
      request.durationMs,
      request.audioClips,
    );
    const active = this.createJob(request);
    const completion = this.executeFullProbe(
      active,
      request,
      audioMixPlan,
      this.mediaAdapter,
    );
    active.completion = completion;
    return {
      jobId: active.jobId,
      completion,
    };
  }

  startFormalExport(
    input: FrozenExportInput,
    assertOutputTargetUnchanged: () => Promise<void>,
    beforeFormalFrame?: () => Promise<void> | undefined,
    submittedAt?: number,
  ): FullProbeExportHandle {
    if (input.candidate.mediaScope === 'audio-only') throw new Error('仅音频的冻结稿不能被用作正式画面导出。');
    if (!this.mediaAdapter) {
      throw new Error('Formal export requires an FFmpeg adapter.');
    }
    if (!this.renderer.loadFormal) {
      throw new Error('Formal export requires the formal hidden renderer.');
    }
    const project = input.candidate.project;
    if (project.shots.length === 0) {
      throw new Error('Formal export candidate has no Shot.');
    }
    const range = input.candidate.scope ? resolveExportScope(project, input.candidate.scope) : undefined;
    const durationMs = range?.durationMs ?? projectDurationMs(project);
    const settings = input.candidate.renderSettings;
    if (
      (!('format' in settings) || settings.format !== 'gif') &&
      (!('audio' in settings) || settings.audio) &&
      (!this.mediaAdapter.probeAudioFile || !this.mediaAdapter.muxAudioMix) &&
      project.shots.some((shot) => resolveCompositionAudioClips(project, shot).length > 0)
    ) {
      throw new Error('Formal export requires audio preflight and mixing.');
    }
    const active = this.createJob({
      durationMs,
      fps: settings.fps,
      totalFrames: formalFrameCount(durationMs, settings.fps, range?.sampleDurationMs),
      attemptId: input.candidate.attemptId,
      snapshotId: input.candidate.snapshotId,
    });
    active.beforeFormalFrame = beforeFormalFrame;
    active.submittedAt = submittedAt;
    const completion = this.executeFormalExport(
      active,
      input,
      assertOutputTargetUnchanged,
      this.mediaAdapter,
    );
    active.completion = completion;
    return {
      jobId: active.jobId,
      completion,
    };
  }

  startPngSequenceExport(input: FrozenExportInput, assertOutputTargetUnchanged: () => Promise<void>,
    observationTimesMs?: readonly number[], observationRegion?: ExportObservationRegion, silhouetteWindow?: true): {
    jobId: string;
    completion: Promise<{ outputPath: string }>;
  } {
    if (input.candidate.mediaScope === 'audio-only') throw new Error('仅音频的冻结稿不能被用作图像序列。');
    const settings = input.candidate.pngSequence;
    if (!settings || !this.renderer.loadFormal) throw new Error('PNG export requires a frozen Shot and the formal renderer.');
    const normal = planPngSequenceFrames(input.candidate.project, settings, input.candidate.scope, input.candidate.renderSettings.fps);
    let schedule = normal;
    if (observationTimesMs) {
      const { scope, project } = input.candidate;
      const times = [...observationTimesMs];
      const singleShot = scope?.kind === 'shot' && scope.shotId === settings.shotId;
      // A range uses absolute frame times on the native cut or the
      // selected editorial sequence. Single-shot requests stay local.
      const editorial = scope?.kind === 'range';
      if ((!singleShot && !editorial) || !scope || settings.spriteSheet || settings.layerId ||
          times.length < 1 || times.length > (silhouetteWindow ? MAX_SILHOUETTE_WINDOW_FRAMES : MAX_OBSERVATION_SAMPLES) ||
          (silhouetteWindow && (!singleShot || observationRegion || !settings.transparent ||
            input.candidate.renderSettings.width * input.candidate.renderSettings.height > 1920 * 1080))) {
        throw new Error('Frame observation requires a valid scope and bounded samples.');
      }
      const { startMs, endMs } = resolveExportScope(project, scope);
      if (times.some(time => !Number.isSafeInteger(time) ||
          (editorial ? time < startMs || time >= endMs : time < 0 || time >= endMs - startMs))) {
        throw new Error('Frame observation samples fall outside the frozen scope.');
      }
      const shotIndex = project.shots.findIndex(shot => shot.id === settings.shotId);
      schedule = {
        ...normal, totalFrames: times.length,
        *frames(): Generator<ProjectFrameScheduleEntry> {
          for (const [frameIndex, timeMs] of times.entries()) {
            if (editorial) {
              const { shot, shotIndex, shotStartMs, shotLocalTimeMs } = mapProjectTime(project, timeMs);
              if (!shot || shotIndex === null) throw new Error('Editorial frame has no owning occurrence.');
              yield { frameIndex, timeMs: timeMs - startMs, sourceTimeMs: timeMs, shotId: shot.id,
                shotIndex, shotStartMs, shotLocalTimeMs, fileName: formatFrameFileName(frameIndex) };
            } else {
              yield { frameIndex, timeMs, sourceTimeMs: startMs + timeMs, shotId: settings.shotId,
                shotIndex, shotStartMs: startMs, shotLocalTimeMs: timeMs, fileName: formatFrameFileName(frameIndex) };
            }
          }
        },
      };
    }
    const { width, height } = input.candidate.renderSettings;
    if (observationRegion && (!observationTimesMs || !ExportObservationRegionSchema.safeParse(observationRegion).success ||
      !observationRegionFits(observationRegion, width, height))) {
      throw new Error('Observation region must fit the composed output and requires sample times.');
    }
    const atlasOptions = settings.spriteSheet && settings.spriteSheetOptions
      ? SpriteSheetAtlasOptionsSchema.parse(settings.spriteSheetOptions)
      : undefined;
    const spriteSheetPlan = settings.spriteSheet && !atlasOptions
      ? planSpriteSheetPages(schedule.totalFrames, width, height)
      : undefined;
    const active = this.createJob({ durationMs: schedule.durationMs, fps: input.candidate.renderSettings.fps,
      totalFrames: schedule.totalFrames, attemptId: input.candidate.attemptId, snapshotId: input.candidate.snapshotId });
    const completion = atlasOptions && !spriteSheetPlan
      ? this.executePackedSpriteSheet(active, input, schedule, atlasOptions, assertOutputTargetUnchanged)
      : spriteSheetPlan
        ? this.executeSpriteSheet(active, input, schedule, spriteSheetPlan, assertOutputTargetUnchanged)
        : this.executePngSequence(active, input, schedule, assertOutputTargetUnchanged, observationRegion, Boolean(observationTimesMs));
    active.completion = completion;
    return { jobId: active.jobId, completion };
  }

  /** A resident, static observation already owns its media. Return just the
   * missing raster to its private publisher, never a prior output path. */
  async tryObservationFrame(input: FrozenExportInput, project: FrozenExportInput['candidate']['project'],
    timeMs: number, signal: AbortSignal): Promise<Uint8Array | undefined> {
    const { scope, pngSequence, renderSettings, cameraMode } = input.candidate;
    if (!this.renderer.encodeDirectPngBatch || process.env.PANDA_STAGE_EXPORT_DIRECT_BATCH === '0' ||
        this.renderer.directTargetOutput || this.activeJob || this.cacheChange || this.foregroundOwnsRenderer ||
        this.foregroundRequest || cameraMode !== 'static' || scope?.kind !== 'shot' ||
        !pngSequence || pngSequence.shotId !== scope.shotId || pngSequence.spriteSheet || pngSequence.layerId ||
        project.activeEditorialSequenceId || input.candidate.stageSize || input.candidate.dialogueSilence ||
        input.media.some(m => m.kind !== 'image')) return;
    const shot = project.shots.find(s => s.id === scope.shotId);
    if (!shot || !Number.isSafeInteger(timeMs) || timeMs < 0 || timeMs >= shot.durationMs) return;
    const local = { ...project, shots: [shot] };
    // The original batch validated this one-shot projection. Its owner
    // verified all references and only numeric offset edits may differ.
    const release = await this.acquireForegroundRenderer(signal);
    const jobId = randomUUID();
    try {
      await this.renderer.prepareJob?.('formal');
      signal.throwIfAborted();
      const solidClear = !(pngSequence.transparent || ('background' in renderSettings && renderSettings.background));
      const result = await this.renderer.encodeDirectPngBatch({
        jobId, project: local, cameraMode, renderSettings, media: ExportService.formalImageMedia(input.media),
        ...(solidClear && { solidClear: true }),
        frames: [{ frameIndex: 0, timeMs, shotId: shot.id, shotLocalTimeMs: timeMs }],
      }, signal, true);
      signal.throwIfAborted();
      if (!result.ok || result.jobId !== jobId || result.frameIndices.length !== 1) return;
      const png = unpackPngBatchResult(result)?.frameToPng.get(0);
      if (png) assertExportPngSize(png, renderSettings.width, renderSettings.height);
      return png;
    } catch {
      signal.throwIfAborted();
      return; // Unsupported jobs use the normal full export and its fallback.
    } finally {
      try { this.renderer.releaseJob?.(jobId); } finally { release(); }
    }
  }

  private async executePngSequence(active: ActiveJob, input: FrozenExportInput, schedule: ReturnType<typeof planPngSequenceFrames>,
    assertOutputTargetUnchanged: () => Promise<void>, observationRegion: ExportObservationRegion | undefined,
    observation: boolean): Promise<{ outputPath: string }> {
    const record = this.requireJob(active.jobId);
    const outputPath = input.candidate.outputIntent.targetPath;
    let staging: string | null = null;
    let rendererPrepared = false;
    try {
      await assertOutputTargetUnchanged();
      this.throwIfCancelled(active);
      staging = await mkdtemp(path.join(path.dirname(outputPath), '.panda-png-'));
      await this.renderer.prepareJob?.('formal');
      rendererPrepared = true;
      const prefix = input.candidate.pngSequence?.filePrefix ?? 'frame';
      const directory = staging;
      const writePng = (fileName: string, bytes: Uint8Array) =>
        writeNewPngFrame(path.join(directory, prefix + fileName.slice('frame'.length)), bytes);
      const hasVideoMedia = input.media.some((entry) => entry.kind === 'video');
      const solidClear = !(input.candidate.pngSequence?.transparent ||
        ('background' in input.candidate.renderSettings && input.candidate.renderSettings.background));
      const pngEditorialScope =
        input.candidate.scope?.kind === 'sequence' ||
        Boolean(input.candidate.project.activeEditorialSequenceId);
      // The worker maps each absolute sample to its occurrence and local
      // authoring time. Sequence text (including explicit suppression),
      // custom placement and blends still require formal composition.
      const { project, renderSettings, cameraMode } = input.candidate;
      const sequence = editorialSequence(project);
      const simpleCuts = observation && input.candidate.scope?.kind === 'range' && sequence &&
        process.env.PANDA_STAGE_EXPORT_DIRECT_PAINTER !== '0' && hasSimpleEditorialCuts(project) &&
        sequence.subtitleCues === undefined && !sequence.subtitleViewport &&
        schedule.shots.every(shot => renderSettings.width === project.width && renderSettings.height === project.height
          ? supportsBitmapProjection(project, shot)
          : Boolean(resolveDirectExportViewport({ jobId: active.jobId, project, cameraMode, renderSettings,
            initialSourceTimeMs: this.firstPngSourceTime(schedule), media: ExportService.formalImageMedia(input.media) },
          shot, 'explicit-sync')));
      const canUseDirectPngBatch = Boolean(
        process.env.PANDA_STAGE_EXPORT_DIRECT_BATCH !== '0' &&
        typeof this.renderer.encodeDirectPngBatch === 'function' &&
        !hasVideoMedia &&
        !observationRegion &&
        !schedule.selectedLayer &&
        !input.candidate.stageSize &&
        (!pngEditorialScope || simpleCuts) &&
        !this.renderer.directTargetOutput,
      );

      let directPngResult: Awaited<ReturnType<typeof runDirectPngSequenceBatch>> | undefined;
      let localShot = false;
      if (canUseDirectPngBatch && this.renderer.encodeDirectPngBatch) {
        const localProject = { ...input.candidate.project, shots: schedule.shots };
        // Scoped export normally uses absolute project time. For a self-contained
        // ordinary observation, send only its validated shot and local clock.
        const local = input.observationBatch && input.candidate.scope?.kind === 'shot' &&
          !input.candidate.project.activeEditorialSequenceId && localProject.shots.length === 1 &&
          input.candidate.project.shots.length > 1 && ProjectSchema.safeParse(localProject).success;
        localShot = Boolean(local || project.shots.length === 1);
        const sourceProject = local ? localProject : this.pngSourceProject(input, localProject);
        const hasher = new HashService();
        const cleanupPng = (fileName: string) =>
          rm(path.join(directory, prefix + fileName.slice('frame'.length)), { force: true });
        const encodeBatch = this.renderer.encodeDirectPngBatch.bind(this.renderer);
        directPngResult = await runDirectPngSequenceBatch({
          jobId: active.jobId,
          project: sourceProject,
          cameraMode: input.candidate.cameraMode,
          renderSettings: input.candidate.renderSettings,
          ...(input.candidate.dialogueSilence ? { dialogueSilence: input.candidate.dialogueSilence } : {}),
          solidClear,
          media: ExportService.formalImageMedia(input.media),
          frames: local ? [...schedule.frames()].map(frame => ({ ...frame, sourceTimeMs: frame.shotLocalTimeMs }))
            : [...schedule.frames()],
          observationPngs: input.observationBatch?.pngs,
          onObservationPng: localShot ? input.observationBatch?.onPng : undefined,
          // Seed the bounded continuation from the initial observation too.
          // Always validate that batch in full before any offset-only repair.
          encodeDirectPngBatch: (request, signal) => encodeBatch(request, signal,
            Boolean(input.observationBatch && localShot && request.frames.length > 1)),
          writeFrame: writePng,
          cleanupFrame: cleanupPng,
          verifyFrame: async (fileName, digest) => {
            const file = path.join(directory, prefix + fileName.slice('frame'.length));
            const info = await lstat(file).catch(error => {
              if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            });
            if (!info) return false;
            if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw Error('PNG 暂存目标已变化。');
            return (await hasher.hashFile(file, active.controller.signal)).hex === digest;
          },
          signal: active.controller.signal,
          onProgress: (completed) => {
            record.completedFrames = Math.min(record.totalFrames, completed);
            this.emit(record);
          },
        }).catch((err) => {
          if (active.controller.signal.aborted) throw err;
          return { status: 'fallback' as const, reason: 'direct-png-batch-error' };
        });
      }

      let visualReuse: Awaited<ReturnType<typeof this.renderPngExportFrames>>['visualReuse'];
      let render: Awaited<ReturnType<typeof this.renderPngExportFrames>>['render'] | undefined;
      if (directPngResult?.status === 'completed') {
        input.observationBatch?.onDirectComplete(localShot);
        record.completedFrames = record.totalFrames;
      } else {
        record.completedFrames = 0;
        const fallbackResult = await this.renderPngExportFrames(
          active,
          record,
          input,
          schedule,
          directory,
          writePng,
          observationRegion,
        );
        visualReuse = fallbackResult.visualReuse;
        render = fallbackResult.render;
      }
      await assertOutputTargetUnchanged();
      this.throwIfCancelled(active);
      active.acceptsCancellation = false;
      record.phase = 'committing';
      this.emit(record);
      await publishPreparedPngDirectory(directory, outputPath);
      await visualReuse?.publish();
      await rm(directory, { recursive: true, force: true }).catch(error => {
        record.deliveryWarnings = [...(record.deliveryWarnings ?? []), `导出已完成；可清理暂存目录 ${directory}：${this.errorMessage(error)}`];
      });
      staging = null;
      record.exportStats = directPngResult?.status === 'completed'
        ? {
            elapsedMs: directPngResult.elapsedMs,
            intervals: {},
            route: 'sequence',
            checkpoint: 'inactive',
            fallbacks: [],
            renderedFrames: directPngResult.paintedFrames,
            discardedCaptures: 0,
            visualReuseFrames: Math.max(0, directPngResult.totalFrames - directPngResult.paintedFrames),
            checkpointFrames: 0,
            encodedReuseFrames: 0,
            repeatedSegmentFrames: 0,
            encoderInputFrames: 0,
            encoderInputBytes: 0,
            avMux: 'not-needed',
          }
        : {
            elapsedMs: render!.elapsedMs, intervals: {}, route: 'sequence', checkpoint: 'inactive', fallbacks: [],
            renderedFrames: record.totalFrames - (render!.reusedVisualFrames ?? 0) - (render!.resumedFrames ?? 0),
            discardedCaptures: 0, visualReuseFrames: render!.reusedVisualFrames ?? 0, checkpointFrames: render!.resumedFrames ?? 0,
            encodedReuseFrames: 0, repeatedSegmentFrames: 0, encoderInputFrames: 0, encoderInputBytes: 0, avMux: 'not-needed',
            rasterDecisions: render!.rasterDecisions, captureWork: render!.captureWork,
          };
      record.outputPath = outputPath;
      record.incomplete = false;
      record.status = 'completed';
      record.phase = 'finished';
      this.completedOutputPaths.set(active.jobId, outputPath);
      this.emit(record);
      return { outputPath };
    } catch (error) {
      let residue: string | null = null;
      if (staging) await rm(staging, { recursive: true, force: true }).catch(() => { residue = staging; });
      const cancelled = active.controller.signal.aborted;
      record.status = cancelled ? 'cancelled' : 'failed';
      record.phase = 'finished';
      record.error = cancelled ? 'PNG 序列导出已取消。' : `PNG 序列导出失败：${this.errorMessage(error)}`;
      if (residue) record.error += `无法清理暂存目录：${residue}。`;
      this.emit(record);
      throw new ExportJobError(active.jobId, record.error, { cause: error });
    } finally {
      try { if (rendererPrepared) this.renderer.releaseJob?.(active.jobId); }
      finally { this.clearActiveJob(active); }
    }
  }

  private static formalImageMedia(media: FrozenExportInput['media']): ExportLoadFormalRequest['media'] {
    return media
      .filter((entry) => entry.kind === 'image')
      .map(({ assetId, mimeType, bytes }) => ({ assetId, mimeType, bytes }));
  }

  private async prepareVideoFrameSupply(
    project: FrozenExportInput['candidate']['project'],
    media: FrozenExportInput['media'],
    jobDirectory: string,
    adapter: FullProbeMediaAdapter | undefined,
    signal: AbortSignal,
    record: ExportJobRecord,
  ): Promise<ExportVideoFrameSupply | undefined> {
    if (!media.some((entry) => entry.kind === 'video')) return undefined;
    if (
      !adapter ||
      !('decodeFlaVideoFramesSequential' in adapter) ||
      typeof adapter.decodeFlaVideoFramesSequential !== 'function'
    ) {
      record.diagnostics = [
        ...(record.diagnostics ?? []),
        '当前导出环境缺少视频帧顺序解码器，已跳过内嵌视频画面。',
      ];
      return undefined;
    }
    const supply = await prepareExportVideoFrameSupply({
      project,
      media,
      jobDirectory,
      adapter: adapter as Pick<FFmpegAdapter, 'decodeFlaVideoFramesSequential'>,
      signal,
    });
    const initialDiagnostics = supply.getDiagnostics();
    if (initialDiagnostics.length > 0) {
      record.diagnostics = initialDiagnostics;
    }
    return supply;
  }

  private pngSourceProject(input: FrozenExportInput, local: FrozenExportInput['candidate']['project']) {
    // Scoped frames carry project time. A local PNG or atlas instead starts at
    // the selected shot, so editor-only references to other shots cannot travel
    // to the hidden renderer. Keep the frozen source intact for later exports.
    if (input.candidate.scope) return input.candidate.project;
    return { ...local, editorialSequences: undefined, activeEditorialSequenceId: undefined,
      shotFinals: undefined, shotTakes: undefined, shotSplitReceipts: undefined,
      libraryInstallations: undefined, genesisScriptSources: undefined };
  }

  private firstPngSourceTime(schedule: ReturnType<typeof planPngSequenceFrames>): number {
    const first = schedule.frames().next().value;
    return first?.sourceTimeMs ?? first?.timeMs ?? 0;
  }

  private pngVisualReuse(input: FrozenExportInput, schedule: ReturnType<typeof planPngSequenceFrames>, solidClear: boolean,
    payload: 'png' | 'rgba' = 'png') {
    // Editorial dissolves and repeated takes depend on both appearances and
    // sequence time. A Shot/local-frame key cannot certify the output pixels.
    if (input.candidate.project.activeEditorialSequenceId || input.candidate.stageSize ||
        this.renderer.directTargetOutput || schedule.selectedLayer) return;
    return prepareFrozenVisualReuse(input, schedule.shots, payload, solidClear, this.publishedVisuals,
      this.visualIntermediate, () => this.renderer.visualCacheIdentity);
  }

  private async renderPngExportFrames(
    active: ActiveJob,
    record: ExportJobRecord,
    input: FrozenExportInput,
    schedule: ReturnType<typeof planPngSequenceFrames>,
    directory: string,
    write: (fileName: string, bytes: Uint8Array) => Promise<void>,
    observationRegion?: ExportObservationRegion,
  ) {
    const project = { ...input.candidate.project, shots: schedule.shots };
    const videoSupply = await this.prepareVideoFrameSupply(
      project,
      input.media,
      directory,
      this.mediaAdapter,
      active.controller.signal,
      record,
    );
    const solidClear = !(input.candidate.pngSequence?.transparent ||
      ('background' in input.candidate.renderSettings && input.candidate.renderSettings.background));
    // The formal renderer still composes and crops the original stage. An
    // unchanged hold on this grid may repeat within the job only. Never
    // read or publish it as an ordinary full-size raster.
    const privateStage = observationRegion || input.candidate.stageSize;
    const visualReuse = !privateStage ? this.pngVisualReuse(input, schedule, solidClear)
      : !input.candidate.project.activeEditorialSequenceId && !schedule.selectedLayer &&
        !this.renderer.directTargetOutput && !videoSupply
        ? prepareFrozenVisualReuse(input, schedule.shots, 'png', solidClear, new ExportVisualCache(0))
        : undefined;
    const sourceProject = this.pngSourceProject(input, project);
    const render = await this.renderFrames(active, record, { durationMs: schedule.durationMs, ...input.candidate.renderSettings,
      ...(observationRegion ? { width: observationRegion.width, height: observationRegion.height } : {}) },
      directory, () => this.renderer.loadFormal!({
        jobId: active.jobId, project: sourceProject, initialSourceTimeMs: this.firstPngSourceTime(schedule), cameraMode: schedule.selectedLayer ? 'static' : input.candidate.cameraMode,
        renderSettings: input.candidate.renderSettings,
        ...(input.candidate.stageSize ? { stageSize: input.candidate.stageSize } : {}),
        ...(observationRegion ? { observationRegion } : {}),
        ...(input.followObservation && { followObservation: true as const }),
        ...(schedule.selectedLayer ? { outputLayerId: schedule.selectedLayer.id } : {}),
        ...(solidClear ? { solidClear: true } : {}),
        ...(input.candidate.dialogueSilence ? { dialogueSilence: input.candidate.dialogueSilence } : {}),
        media: ExportService.formalImageMedia(input.media),
      }), project, {
        frames: schedule.frames(), totalFrames: schedule.totalFrames, maxPendingWrites: 1, write,
        // Only a crop made by this same formal path may fill a cropped slot.
        skipFrame: observationRegion && input.observationBatch?.pngs.size ? async index => {
          const bytes = input.observationBatch?.pngs.get(index);
          if (!bytes) return false;
          assertExportPngSize(bytes, observationRegion.width, observationRegion.height);
          await write(formatFrameFileName(index), bytes);
          return true;
        } : undefined,
        videoSupply,
        visualReuse,
        outputLayerId: schedule.selectedLayer?.id,
      });
    return { visualReuse, render };
  }

  private async executeSpriteSheet(
    active: ActiveJob,
    input: FrozenExportInput,
    schedule: ReturnType<typeof planPngSequenceFrames>,
    plan: SpriteSheetPlan,
    assertOutputTargetUnchanged: () => Promise<void>,
  ): Promise<{ outputPath: string }> {
    const record = this.requireJob(active.jobId);
    const outputPath = input.candidate.outputIntent.targetPath;
    const { width, height, fps } = input.candidate.renderSettings;
    let jobDirectory: string | null = null;
    let rendererPrepared = false;
    try {
      if (!this.mediaAdapter?.encodeSpriteSheet) throw new Error('精灵图编码器当前不可用。');
      await assertOutputTargetUnchanged();
      this.throwIfCancelled(active);
      jobDirectory = await this.fileSystem.createJobDirectory(active.jobId);
      record.outputDirectory = jobDirectory;
      await this.renderer.prepareJob?.('formal');
      rendererPrepared = true;
      const directory = jobDirectory;
      const scopedProject = { ...input.candidate.project, shots: schedule.shots };
      const solidClear = !(input.candidate.pngSequence?.transparent ||
        ('background' in input.candidate.renderSettings && input.candidate.renderSettings.background));
      const visualReuse = this.pngVisualReuse(input, schedule, solidClear);
      const sourceProject = this.pngSourceProject(input, scopedProject);
      record.phase = 'preparing';
      this.emit(record);
      const videoSupply = await this.prepareVideoFrameSupply(
        scopedProject,
        input.media,
        directory,
        this.mediaAdapter,
        active.controller.signal,
        record,
      );
      await this.renderer.loadFormal!({
        jobId: active.jobId,
        project: sourceProject,
        initialSourceTimeMs: this.firstPngSourceTime(schedule),
        cameraMode: schedule.selectedLayer ? 'static' : input.candidate.cameraMode,
        renderSettings: input.candidate.renderSettings,
        ...(input.candidate.stageSize ? { stageSize: input.candidate.stageSize } : {}),
        ...(schedule.selectedLayer ? { outputLayerId: schedule.selectedLayer.id } : {}),
        ...(solidClear ? { solidClear: true } : {}),
        ...(input.candidate.dialogueSilence ? { dialogueSilence: input.candidate.dialogueSilence } : {}),
        media: ExportService.formalImageMedia(input.media),
      });
      this.throwIfCancelled(active);

      const allScheduledFrames = Array.from(schedule.frames());
      const stagedPages: Array<{ stagedPng: string; imageName: string }> = [];
      const manifestFrames: Array<{
        index: number;
        name: string;
        timeMs: number;
        durationMs: number;
        page: number;
        frame: { x: number; y: number; w: number; h: number };
        rotated: false;
        trimmed: false;
        sourceSize: { w: number; h: number };
      }> = [];

      for (const page of plan.pages) {
        this.throwIfCancelled(active);
        const pageSlice = allScheduledFrames.slice(page.frameStart, page.frameStart + page.frameCount);
        const pageFrames: ProjectFrameScheduleEntry[] = pageSlice.map((entry, localIndex) => ({
          ...entry,
          fileName: formatFrameFileName(localIndex),
        }));

        await this.renderFrames(
          active,
          record,
          { durationMs: schedule.durationMs, fps, width, height },
          directory,
          async () => undefined,
          scopedProject,
          {
            frames: pageFrames,
            totalFrames: page.frameCount,
            skipLoad: true,
            maxPendingWrites: 1,
            videoSupply,
            visualReuse,
            outputLayerId: schedule.selectedLayer?.id,
            write: (fileName, bytes) => {
              assertExportPngSize(bytes, width, height);
              return this.fileSystem.writeFrame(directory, fileName, bytes);
            },
          },
        );
        this.throwIfCancelled(active);

        record.phase = 'encoding';
        this.emit(record);
        const stagedPng = path.join(directory, page.imageName);
        await this.mediaAdapter.encodeSpriteSheet(
          {
            framesDirectory: directory,
            outputPath: stagedPng,
            frameCount: page.frameCount,
            columns: page.columns,
            rows: page.rows,
            fps,
          },
          active.controller.signal,
        );
        this.throwIfCancelled(active);
        await assertSpriteSheetPng(stagedPng, page.width, page.height);
        stagedPages.push({ stagedPng, imageName: page.imageName });

        // Remove this page's raw frames immediately so we never retain multiple pages' frames on disk.
        for (let localIndex = 0; localIndex < page.frameCount; localIndex += 1) {
          await unlink(path.join(directory, formatFrameFileName(localIndex))).catch(() => undefined);
        }

        for (let localIndex = 0; localIndex < pageSlice.length; localIndex += 1) {
          const entry = pageSlice[localIndex]!;
          const nextTimeMs = frameTimeMs(schedule.firstFrameIndex + entry.frameIndex + 1, fps);
          manifestFrames.push({
            index: entry.frameIndex,
            name: formatSpriteSheetFrameName(entry.frameIndex),
            timeMs: entry.timeMs,
            durationMs: Math.max(1, nextTimeMs - entry.timeMs),
            page: page.pageIndex,
            frame: {
              x: (localIndex % page.columns) * width,
              y: Math.floor(localIndex / page.columns) * height,
              w: width,
              h: height,
            },
            rotated: false,
            trimmed: false,
            sourceSize: { w: width, h: height },
          });
        }
      }

      const isMultiPage = plan.pages.length > 1;
      const firstPage = plan.pages[0]!;
      const manifest = isMultiPage
        ? {
            frames: manifestFrames,
            pages: plan.pages.map((page) => ({
              index: page.pageIndex,
              image: page.imageName,
              size: { w: page.width, h: page.height },
              columns: page.columns,
              rows: page.rows,
              frameStart: page.frameStart,
              frameCount: page.frameCount,
            })),
            meta: {
              image: firstPage.imageName,
              images: plan.pages.map((page) => page.imageName),
              pageCount: plan.pages.length,
              fps,
              size: { w: firstPage.width, h: firstPage.height },
              origin: 'top-left',
              units: 'px',
            },
          }
        : {
            frames: manifestFrames,
            meta: {
              image: firstPage.imageName,
              fps,
              size: { w: firstPage.width, h: firstPage.height },
              origin: 'top-left',
              units: 'px',
            },
          };

      await assertOutputTargetUnchanged();
      this.throwIfCancelled(active);
      active.acceptsCancellation = false;
      record.phase = 'committing';
      this.emit(record);
      const stagingWarning = await publishSpriteSheetArtifacts(outputPath, stagedPages, [
        { fileName: 'sprite-sheet.json', content: JSON.stringify(manifest, null, 2) + '\n' },
      ]);
      await visualReuse?.publish();
      if (stagingWarning) record.deliveryWarnings = [...(record.deliveryWarnings ?? []), stagingWarning];
      record.outputPath = outputPath;
      this.completedOutputPaths.set(active.jobId, outputPath);
      await this.cleanupDirectory(record, jobDirectory);
      jobDirectory = null;
      record.status = 'completed';
      record.phase = 'finished';
      this.emit(record);
      return { outputPath };
    } catch (error) {
      throw await this.finishFailedJob(active, record, jobDirectory, error);
    } finally {
      try { if (rendererPrepared) this.renderer.releaseJob?.(active.jobId); }
      finally { this.clearActiveJob(active); }
    }
  }

  private async executePackedSpriteSheet(
    active: ActiveJob,
    input: FrozenExportInput,
    schedule: ReturnType<typeof planPngSequenceFrames>,
    atlasOptions: SpriteSheetAtlasOptions,
    assertOutputTargetUnchanged: () => Promise<void>,
  ): Promise<{ outputPath: string }> {
    const record = this.requireJob(active.jobId);
    const outputPath = input.candidate.outputIntent.targetPath;
    const { width, height, fps } = input.candidate.renderSettings;
    let jobDirectory: string | null = null;
    let rendererPrepared = false;
    try {
      await assertOutputTargetUnchanged();
      this.throwIfCancelled(active);
      jobDirectory = await this.fileSystem.createJobDirectory(active.jobId);
      record.outputDirectory = jobDirectory;
      await this.renderer.prepareJob?.('formal');
      rendererPrepared = true;
      const directory = jobDirectory;
      const scopedProject = { ...input.candidate.project, shots: schedule.shots };
      const rawRgbaAttemptId = Boolean(this.renderer.supportsRawRgba) &&
        process.env.PANDA_STAGE_EXPORT_FRAME_TRANSPORT !== 'png' &&
        width * height * 4 <= MAX_RAW_EXPORT_FRAME_BYTES
        ? randomUUID()
        : undefined;
      // Packed atlas composition has no explicit solidClear (unlike the
      // legacy grid). Share the decoded-frame input only for matching pixels.
      const visualReuse = this.pngVisualReuse(input, schedule, false, rawRgbaAttemptId ? 'rgba' : 'png');
      const sourceProject = this.pngSourceProject(input, scopedProject);
      const anchor =
        atlasOptions.anchor ??
        (schedule.selectedLayer
          ? computeLayerExportAnchor(schedule.selectedLayer, input.candidate.project.width, input.candidate.project.height)
          : { x: 0.5, y: 0.5 });
      const packer = new StreamingSpriteSheetPacker({
        trim: atlasOptions.trim,
        scale: atlasOptions.scale,
        padding: atlasOptions.padding,
        extrusion: atlasOptions.extrusion,
        columns: atlasOptions.columns,
        anchor,
      });

      const stagedPages: Array<{
        pageIndex: number;
        stagedPng: string;
        width: number;
        height: number;
        frames: PackedSpriteFrame[];
      }> = [];

      const stageFlushedPage = async (page: FlushedAtlasPage): Promise<void> => {
        const stagedPng = path.join(directory, `staged-page-${String(page.pageIndex).padStart(3, '0')}.png`);
        await writeFile(stagedPng, page.pngBytes);
        await assertSpriteSheetPng(stagedPng, page.width, page.height);
        stagedPages.push({
          pageIndex: page.pageIndex,
          stagedPng,
          width: page.width,
          height: page.height,
          frames: page.frames,
        });
      };

      const manifestFrames = schedule.frames();

      const packedVideoSupply = await this.prepareVideoFrameSupply(
        scopedProject,
        input.media,
        directory,
        this.mediaAdapter,
        active.controller.signal,
        record,
      );
      await this.renderFrames(
        active,
        record,
        { durationMs: schedule.durationMs, fps, width, height },
        directory,
        () =>
          this.renderer.loadFormal!({
            jobId: active.jobId,
            project: sourceProject,
            initialSourceTimeMs: this.firstPngSourceTime(schedule),
            cameraMode: schedule.selectedLayer ? 'static' : input.candidate.cameraMode,
            renderSettings: input.candidate.renderSettings,
            ...(rawRgbaAttemptId ? { rgbaAttemptId: rawRgbaAttemptId } : {}),
            ...(input.candidate.stageSize ? { stageSize: input.candidate.stageSize } : {}),
            ...(schedule.selectedLayer ? { outputLayerId: schedule.selectedLayer.id } : {}),
            ...(input.candidate.dialogueSilence ? { dialogueSilence: input.candidate.dialogueSilence } : {}),
            media: ExportService.formalImageMedia(input.media),
          }),
        scopedProject,
        {
          frames: schedule.frames(),
          totalFrames: schedule.totalFrames,
          maxPendingWrites: 1,
          ...(rawRgbaAttemptId ? { rgbaAttemptId: rawRgbaAttemptId, readCanvas: true as const } : {}),
          videoSupply: packedVideoSupply,
          visualReuse,
          outputLayerId: schedule.selectedLayer?.id,
          write: async (_fileName, bytes) => {
            const entry = manifestFrames.next().value;
            if (!entry) throw new Error('图集清单帧超出预定范围。');
            let decoded: { width: number; height: number; data: Uint8Array };
            if (rawRgbaAttemptId) {
              if (bytes.byteLength !== width * height * 4) {
                throw new Error('图集原始 RGBA 帧尺寸不匹配。');
              }
              decoded = { width, height, data: bytes };
            } else {
              assertExportPngSize(bytes, width, height);
              decoded = decodeRgbaPng(bytes);
            }
            const scaled = scaleRgbaImage(decoded, atlasOptions.scale);
            const trimmed = trimRgbaImage(scaled, atlasOptions.trim);
            const nextTimeMs = frameTimeMs(schedule.firstFrameIndex + entry.frameIndex + 1, fps);
            const flushed = packer.addFrame(
              {
                index: entry.frameIndex,
                name: formatSpriteSheetFrameName(entry.frameIndex),
                timeMs: entry.timeMs,
                durationMs: Math.max(1, nextTimeMs - entry.timeMs),
              },
              trimmed,
            );
            if (flushed) {
              await stageFlushedPage(flushed);
            }
          },
        },
      );
      this.throwIfCancelled(active);

      record.phase = 'encoding';
      this.emit(record);
      const finalPage = packer.flushCurrentPage();
      if (finalPage) {
        await stageFlushedPage(finalPage);
      }
      if (stagedPages.length === 0) {
        throw new Error('没有可排入精灵图的有效帧。');
      }
      this.throwIfCancelled(active);

      const pageCount = stagedPages.length;
      const allFrames = stagedPages.flatMap((page) => page.frames);
      const allFrameNames = allFrames.map((frame) => frame.name);
      const animationName =
        atlasOptions.animationName?.trim() ||
        schedule.selectedLayer?.name.trim() ||
        (schedule.shots.length > 1 ? input.candidate.project.name : schedule.shot.name).trim() ||
        'clip';
      const targetMeta = schedule.selectedLayer
        ? {
            kind: 'layer' as const,
            layerId: schedule.selectedLayer.id,
            layerName: schedule.selectedLayer.name,
            sourceKind: schedule.selectedLayer.source.kind,
            isolated: true as const,
          }
        : undefined;

      const pngOutputs = stagedPages.map((page) => ({
        stagedPng: page.stagedPng,
        imageName: formatSpriteSheetPageImageName(page.pageIndex, pageCount),
      }));

      const jsonOutputs: Array<{ fileName: string; content: string }> = [];
      if (atlasOptions.format === 'pixi') {
        const pixiSheetNames: string[] = [];
        for (const page of stagedPages) {
          const imageName = formatSpriteSheetPageImageName(page.pageIndex, pageCount);
          const jsonName = formatPixiPageJsonName(page.pageIndex, pageCount);
          pixiSheetNames.push(jsonName);
          const pixiManifest = buildPixiPageManifest({
            pageIndex: page.pageIndex,
            pageCount,
            imageName,
            width: page.width,
            height: page.height,
            pageFrames: page.frames,
            allFrameNames,
            animationName,
          });
          jsonOutputs.push({
            fileName: jsonName,
            content: JSON.stringify(pixiManifest, null, 2) + '\n',
          });
        }
        if (pageCount > 1) {
          const masterManifest = {
            format: 'panda-sprite-sheet-master',
            pixiTargetVersion: '8.0.5',
            ...(targetMeta ? { target: targetMeta } : {}),
            pixiEntry: pixiSheetNames[0]!,
            pixiSheets: pixiSheetNames,
            animationName,
            animations: {
              [animationName]: allFrameNames,
            },
            frames: allFrames,
            pages: stagedPages.map((page, idx) => ({
              index: page.pageIndex,
              image: pngOutputs[idx]!.imageName,
              pixiManifest: pixiSheetNames[idx]!,
              size: { w: page.width, h: page.height },
              frameCount: page.frames.length,
            })),
            meta: {
              image: pngOutputs[0]!.imageName,
              images: pngOutputs.map((entry) => entry.imageName),
              pageCount,
              fps,
              scale: atlasOptions.scale,
              padding: atlasOptions.padding,
              extrusion: atlasOptions.extrusion,
              anchor,
              trimmed: atlasOptions.trim,
              origin: 'top-left',
              units: 'px',
            },
          };
          jsonOutputs.push({
            fileName: 'sprite-sheet.json',
            content: JSON.stringify(masterManifest, null, 2) + '\n',
          });
        }
      } else {
        const pandaManifest = {
          frames: allFrames,
          ...(pageCount > 1
            ? {
                pages: stagedPages.map((page, idx) => ({
                  index: page.pageIndex,
                  image: pngOutputs[idx]!.imageName,
                  size: { w: page.width, h: page.height },
                  frameCount: page.frames.length,
                })),
              }
            : {}),
          meta: {
            image: pngOutputs[0]!.imageName,
            ...(pageCount > 1
              ? { images: pngOutputs.map((entry) => entry.imageName), pageCount }
              : {}),
            fps,
            size: { w: stagedPages[0]!.width, h: stagedPages[0]!.height },
            scale: atlasOptions.scale,
            padding: atlasOptions.padding,
            extrusion: atlasOptions.extrusion,
            anchor,
            trimmed: atlasOptions.trim,
            origin: 'top-left',
            units: 'px',
          },
        };
        jsonOutputs.push({
          fileName: 'sprite-sheet.json',
          content: JSON.stringify(pandaManifest, null, 2) + '\n',
        });
      }

      await assertOutputTargetUnchanged();
      this.throwIfCancelled(active);
      active.acceptsCancellation = false;
      record.phase = 'committing';
      this.emit(record);
      const stagingWarning = await publishSpriteSheetArtifacts(outputPath, pngOutputs, jsonOutputs);
      await visualReuse?.publish();
      if (stagingWarning) record.deliveryWarnings = [...(record.deliveryWarnings ?? []), stagingWarning];
      record.outputPath = outputPath;
      this.completedOutputPaths.set(active.jobId, outputPath);
      await this.cleanupDirectory(record, jobDirectory);
      jobDirectory = null;
      record.status = 'completed';
      record.phase = 'finished';
      this.emit(record);
      return { outputPath };
    } catch (error) {
      throw await this.finishFailedJob(active, record, jobDirectory, error);
    } finally {
      try { if (rendererPrepared) this.renderer.releaseJob?.(active.jobId); }
      finally { this.clearActiveJob(active); }
    }
  }

  async runFullProbe(
    rawRequest: FullProbeExportRequest,
  ): Promise<FullProbeExportResult> {
    return this.startFullProbe(rawRequest).completion;
  }

  private async executeFullProbe(
    active: ActiveJob,
    request: FullProbeExportRequest,
    audioMixPlan: ReturnType<typeof buildExportAudioMixPlan>,
    adapter: FullProbeMediaAdapter,
  ): Promise<FullProbeExportResult> {
    const record = this.requireJob(active.jobId);
    const startedAt = performance.now();
    let jobDirectory: string | null = null;
    let finalOutputStagingPath: string | null = null;
    let rendererPrepared = false;

    try {
      const outputPath = await this.fileSystem.prepareFinalOutput(
        request.outputPath,
        request.overwrite,
      );
      finalOutputStagingPath =
        this.fileSystem.createFinalOutputStagingPath(active.jobId, outputPath);
      const projectDirectory =
        await this.fileSystem.assertReadableProjectDirectory(
          request.projectDirectory,
        );
      this.throwIfCancelled(active);
      await this.renderer.prepareJob?.('probe');
      rendererPrepared = true;
      this.throwIfCancelled(active);
      jobDirectory = await this.fileSystem.createJobDirectory(active.jobId);
      record.outputDirectory = jobDirectory;

      const render = await this.renderFrames(
        active,
        record,
        request,
        jobDirectory,
        () =>
          this.renderer.loadProbe({
            jobId: active.jobId,
            durationMs: request.durationMs,
            fps: request.fps,
          }),
      );
      this.throwIfCancelled(active);

      record.phase = 'encoding';
      this.emit(record);
      const silentVideoPath = path.join(jobDirectory, 'probe-silent.mp4');
      await adapter.encodePngSequence(
        {
          framesDirectory: jobDirectory,
          outputPath: silentVideoPath,
          fps: request.fps,
          overwrite: true,
        },
        active.controller.signal,
      );
      this.throwIfCancelled(active);

      record.phase = 'muxing';
      this.emit(record);
      if (!adapter.muxAudioMix) {
        throw new Error('Full probe export requires audio mixing support.');
      }
      await adapter.muxAudioMix(
        {
          videoPath: silentVideoPath,
          audioMixPlan,
          outputPath: finalOutputStagingPath,
          overwrite: false,
        },
        active.controller.signal,
      );
      this.throwIfCancelled(active);
      const probe = await adapter.probeVideo(
        finalOutputStagingPath,
        active.controller.signal,
      );
      this.throwIfCancelled(active);

      await this.cleanupDirectory(record, jobDirectory);
      jobDirectory = null;
      this.throwIfCancelled(active);
      record.phase = 'committing';
      active.acceptsCancellation = false;
      this.emit(record);
      await this.fileSystem.commitFinalOutput(
        finalOutputStagingPath,
        outputPath,
        request.overwrite,
      );
      finalOutputStagingPath = null;
      this.completedOutputPaths.set(active.jobId, outputPath);
      record.status = 'completed';
      record.phase = 'finished';
      this.emit(record);
      return {
        ...record,
        status: 'completed',
        phase: 'finished',
        outputDirectory: null,
        projectDirectory,
        outputPath,
        probe,
        elapsedMs: Math.round(performance.now() - startedAt),
        render,
      };
    } catch (error) {
      let failure = error;
      if (finalOutputStagingPath) {
        try {
          await this.fileSystem.cleanupFinalOutputStaging(
            finalOutputStagingPath,
          );
        } catch (cleanupError) {
          failure = new ExportCleanupError(
            'final-output-staging',
            `最终输出暂存清理失败：${this.errorMessage(cleanupError)}`,
            error,
            { cause: new AggregateError([error, cleanupError]) },
          );
        }
      }
      throw await this.finishFailedJob(
        active,
        record,
        jobDirectory,
        failure,
      );
    } finally {
      try {
        if (rendererPrepared) {
          this.renderer.releaseJob?.(active.jobId);
        }
      } finally {
        this.clearActiveJob(active);
      }
    }
  }

  private executeFormalExport(active: ActiveJob, input: FrozenExportInput, check: () => Promise<void>,
    adapter: FullProbeMediaAdapter): Promise<FullProbeExportResult>;
  private executeFormalExport(active: ActiveJob, input: FrozenExportInput, check: () => Promise<void>,
    adapter: FullProbeMediaAdapter, idle: true): Promise<IdleRenderResult>;
  private async executeFormalExport(
    active: ActiveJob,
    input: FrozenExportInput,
    assertOutputTargetUnchanged: () => Promise<void>,
    adapter: FullProbeMediaAdapter,
    idle = false,
  ): Promise<FullProbeExportResult | IdleRenderResult> {
    const record = this.requireJob(active.jobId);
    const startedAt = performance.now();
    const project = input.candidate.project;
    const settings = input.candidate.renderSettings;
    const webmAlpha = 'format' in settings && settings.format === 'webm' && 'transparent' in settings && settings.transparent;
    const gif = 'format' in settings && settings.format === 'gif' ? settings : null;
    const exportScope = input.candidate.scope;
    const range = exportScope ? resolveExportScope(project, exportScope) : null;
    const durationMs = range?.durationMs ?? projectDurationMs(project);
    const { targetPath: outputPath, overwriteApproved, targetIdentity } = input.candidate.outputIntent;
    let finalOutputStagingPath: string | null = null;
    let rendererPrepared = false;
    let startingHelpers: ExportFrameLookahead | undefined;
    let pipe: PassThrough | undefined;
    let pipeCompletion: Promise<void> | undefined;
    let pipeError: unknown;
    let rgbaAttemptId: string | undefined;
    let mixing: Promise<string | undefined> | undefined;
    let retainingPicture: Promise<boolean> | undefined;
    const stopMixing = new AbortController();
    const trace = process.env.PANDA_STAGE_EXPORT_FRAME_TIMING === '1';
    let lastMark = startedAt;
    const intervals: Record<string, number> = {};
    let ffmpegProcessSamples: ExportExecutionWork['ffmpegProcessSamples'];
    const stageByInterval: Record<string, ExportProcessStage> = {
      prepareMs: 'preparation', mediaPreparationMs: 'preparation', hardwarePreflightMs: 'preparation',
      restoreEditionMs: 'preparation', restoreEncodedVideoMs: 'preparation',
      independentSegmentsMs: 'drawing-encoding', rejectedSegmentsMs: 'drawing-encoding',
      renderAndStreamMs: 'drawing-encoding', encoderTailMs: 'drawing-encoding', encodeMs: 'drawing-encoding',
      rejectedAttemptAndCleanupMs: 'drawing-encoding',
      mixSoundtrackMs: 'audio-mix', muxMs: 'composition',
      hardwareVerificationMs: 'verification', probeMs: 'verification',
      retainEditionMs: 'publication', cleanupAndPublishMs: 'publication',
    };
    const sampleProcesses = (stage: ExportProcessStage | undefined) => {
      if (!stage) return;
      const count = adapter.getActiveProcessCount?.();
      if (count === undefined || !Number.isInteger(count) || count < 0) return;
      ffmpegProcessSamples ??= { count: 0, sampledPeak: 0, stages: {} };
      ffmpegProcessSamples.count++;
      ffmpegProcessSamples.sampledPeak = Math.max(ffmpegProcessSamples.sampledPeak, count);
      const row = ffmpegProcessSamples.stages![stage] ??= { count: 0, sampledPeak: 0 };
      row.count++;
      row.sampledPeak = Math.max(row.sampledPeak, count);
    };
    // Native commands may spawn after the first await and exit before their
    // promise settles. Sample while work is live, not only at promise edges.
    // A fixed aggregate per stage bounds memory regardless of episode length.
    const beginProcessSampling = (stage: ExportProcessStage | undefined, signal = active.controller.signal) => {
      if (!stage || !adapter.getActiveProcessCount || signal.aborted) return () => {};
      sampleProcesses(stage);
      const timer = setInterval(() => sampleProcesses(stage), 25);
      timer.unref();
      let stopped = false;
      const stop = () => {
        if (stopped) return;
        stopped = true;
        clearInterval(timer);
        signal.removeEventListener('abort', stop);
        sampleProcesses(stage);
      };
      signal.addEventListener('abort', stop, { once: true });
      return stop;
    };
    const mark = (name: string) => {
      const now = performance.now();
      intervals[name] = Math.round(now - lastMark);
      lastMark = now;
      sampleProcesses(stageByInterval[name]);
    };
    const measure = async <T>(name: string, work: () => Promise<T>,
      stage = stageByInterval[name]): Promise<T> => {
      const start = performance.now();
      const stopSampling = beginProcessSampling(stage);
      try {
        return await work();
      } finally {
        stopSampling();
        const end = performance.now();
        const elapsed = Math.round(end - start);
        intervals[name] = (intervals[name] ?? 0) + elapsed;
        if (name === 'muxMs') {
          const detail = stage === 'audio-composition' ? 'audioCompositionMs' : 'composeSoundtrackMs';
          intervals[detail] = (intervals[detail] ?? 0) + elapsed;
        }
        lastMark = end;
      }
    };

    try {
      await assertOutputTargetUnchanged();
      const canReplace = Boolean(overwriteApproved && targetIdentity && this.fileSystem.commitFormalOutputReplacement);
      if (overwriteApproved && !canReplace) throw new Error('当前输出位置不支持安全覆盖，请另存。');
      const resolvedOutputPath = await this.fileSystem.prepareFormalOutput(
        outputPath, ...(canReplace ? [true] as const : []),
      );
      finalOutputStagingPath = this.fileSystem.createFinalOutputStagingPath(
        active.jobId,
        resolvedOutputPath,
      );
      this.throwIfCancelled(active);
      if (this.cacheChange) await this.cacheChange.catch(() => undefined);
      const cachePlan = await this.cacheBudget?.plan();
      const owner = cacheOwner(input.candidate.projectRoot, project.id);
      const hardwarePreference = process.platform === 'win32' ? process.env.PANDA_STAGE_EXPORT_H264_ENCODER : undefined;
      const rgbaFrameBytes = settings.width * settings.height * 4;
      const hasVideoMedia = input.media.some(entry => entry.kind === 'video');
      const solidClear = 'transparent' in settings && !settings.transparent && !settings.background;
      const mayProbeHardware = Boolean(hardwarePreference && !hasVideoMedia &&
        this.supportsRawFrames(settings) && 'format' in settings && settings.format === 'mp4' &&
        'videoBitrateKbps' in settings && settings.videoBitrateKbps !== undefined && adapter.probeRawH264Encoder);
      const wantsEdition = !idle && !('audio' in settings && !settings.audio);
      const segmentPreference = process.env.PANDA_STAGE_EXPORT_INDEPENDENT_MP4;
      const editorialScope = exportScope?.kind === 'sequence' ||
        (Boolean(project.activeEditorialSequenceId) && (!exportScope || exportScope.kind === 'project' ||
          exportScope.kind === 'range' && exportScope.sampleDurationMs === undefined));
      const directBatchPreference = process.env.PANDA_STAGE_EXPORT_DIRECT_BATCH;
      const direct = hasVideoMedia || mayProbeHardware || editorialScope ? undefined : this.directBatchProfile(input.candidate);
      const mayUseDirectBatch = Boolean(direct);
      // Make the existing share control available before loading images and
      // dispatching the first batch. A mode change cannot recall issued work.
      if (mayUseDirectBatch && !idle) {
        record.drawing = { mode: 'balanced', workers: 1, drawn: 0 };
        this.emit(record);
      }
      const directBitrateKbps = direct?.bitrateKbps ?? 0;
      const directEncoderIdentity = direct?.identity;
      // Session evidence is only a scheduling hint. Each staged segment must
      // still pass the usual byte, timing and renderer checks before reuse.
      const mayReuseSegments = !idle && !!this.lastDecodedSegments && segmentPreference !== '0' &&
        (this.supportsRawFrames(settings) || segmentPreference === '1' || editorialScope);
      const canDefer = this.visualIntermediate?.active && !this.renderer.directTargetOutput && !input.candidate.stageSize &&
          !hasVideoMedia && !mayProbeHardware && process.env.PANDA_STAGE_O1_MEASURE_TRANSPORT !== '1' &&
          (input.candidate.dirtyAtCapture === false || input.allowFrozenDraftReuse) && 'format' in settings && settings.format === 'mp4';
      const lazySegments = canDefer && mayReuseSegments;
      let deferRenderer = lazySegments;
      let priorSoundtrack = false;
      // Without prior segment checks, a matching track or edition marker
      // can still avoid starting Chromium. The mix key is not available yet.
      if (canDefer && !lazySegments && this.visualIntermediate) {
        const checkpointDir = this.visualIntermediate.checkpointDirectory;
        const [frameMarker, editionMarker] = await Promise.all([
          EncodedExportCheckpoint.inspect(checkpointDir),
          wantsEdition ? inspectEditionPictureMarker(path.dirname(checkpointDir)) : Promise.resolve(undefined),
        ]);
        // After restart the picture may have changed while its soundtrack
        // remains reusable. This hint can delay staging, never prove a hit.
        priorSoundtrack = !!editionMarker && !!adapter.attachVerifiedSoundtrack;
        if (frameMarker || editionMarker) {
          const visual = frozenVisualInputs(input, range?.shots ?? project.shots, this.visualIntermediate.subtitleEnvironment);
          const encoder = !visual.reason
            ? (directEncoderIdentity ?? await adapter.getResumeEncoderIdentity?.().catch(() => undefined))
            : undefined;
          if (!visual.reason && encoder) {
            const attemptId = frameCheckpointIdentity(
              input.candidate, visual,
              JSON.stringify([this.visualIntermediate.rendererIdentity, this.renderer.visualCacheIdentity]),
              this.supportsRawFrames(settings) ? 'rgba' : 'png', solidClear,
            );
            deferRenderer = Boolean(
              frameMarker?.key === encodedTrackKey(attemptId, encoder) ||
              (wantsEdition && matchesEditionPictureKey(editionMarker?.key, attemptId)),
            );
          }
        }
      }
      // A verified edition needs no frame or mixer files. Plan their paths
      // first. Only a successful exclusive creation grants cleanup ownership.
      const planned = deferRenderer && wantsEdition ? this.fileSystem.resolveJobDirectory?.(active.jobId) : undefined;
      const ensureDirectory = async () => {
        if (!record.outputDirectory) record.outputDirectory = await this.fileSystem.createJobDirectory(active.jobId);
        if (planned && record.outputDirectory !== planned) throw new Error('Export staging directory changed.');
        return record.outputDirectory;
      };
      const deferred = planned || priorSoundtrack
        ? { ensureDirectory, sources: new Map<string, FrozenExportInput['media'][number]>() } : undefined;
      // Drain both startup operations before cleanup on failure or cancellation.
      const [hidden, staging] = await Promise.allSettled([
        (async () => { if (!deferRenderer) await this.renderer.prepareJob?.('formal'); })(),
        planned ?? ensureDirectory(),
      ]);
      rendererPrepared = !deferRenderer && hidden.status === 'fulfilled';
      this.throwIfCancelled(active);
      if (hidden.status === 'rejected') throw hidden.reason;
      if (staging.status === 'rejected') throw staging.reason;
      const jobDirectory = staging.value;
      mark('prepareMs');
      if (webmAlpha) {
        if (!adapter.ensureWebmAlpha || !adapter.verifyWebmAlphaDecode) throw new Error('当前媒体工具未提供透明 WebM；请改用 PNG 序列。');
        await adapter.ensureWebmAlpha(jobDirectory, active.controller.signal);
      }
      // Audio probes and embedded-video decode use disjoint job-owned
      // staging. Run one of each, but drain both before touching the staging
      // on failure, and never begin capture against a partially prepared plan.
      const preparationController = new AbortController();
      const preparationSignal = AbortSignal.any([active.controller.signal, preparationController.signal]);
      let preparationFailure: { error: unknown } | undefined;
      const prepareMedium = async <T>(prepare: () => Promise<T>): Promise<T> => {
        try { return await prepare(); }
        catch (error) {
          preparationFailure ??= { error };
          preparationController.abort();
          throw error;
        }
      };
      const mediaDirectory = jobDirectory;
      const preparedProbes = new Map<string, PreparedMixProbe>();
      const [audioPreparation, videoPreparation] = await Promise.allSettled([
        prepareMedium(() => idle || gif || ('audio' in settings && !settings.audio) ? Promise.resolve(null) :
          this.prepareFormalAudioMixPlan(input, mediaDirectory, adapter, preparationSignal, undefined, deferred, preparedProbes)),
        prepareMedium(() => this.prepareVideoFrameSupply(
          range ? { ...project, shots: range.shots } : project,
          input.media, mediaDirectory, adapter, preparationSignal, record,
        )),
      ]);
      this.throwIfCancelled(active);
      if (audioPreparation.status === 'rejected') throw preparationFailure?.error ?? audioPreparation.reason;
      if (videoPreparation.status === 'rejected') throw preparationFailure?.error ?? videoPreparation.reason;
      const audioMixPlan = audioPreparation.value;
      const videoSupply = videoPreparation.value;

      mark('mediaPreparationMs');
      const silentVideoPath = idle || audioMixPlan
        ? path.join(jobDirectory, 'formal-silent.' + ('format' in settings ? settings.format : 'mp4'))
        : finalOutputStagingPath;
      const quality = 'quality' in settings ? settings.quality : undefined;
      const videoBitrateKbps = 'videoBitrateKbps' in settings ? settings.videoBitrateKbps : undefined;
      const useRawVideo = this.supportsRawFrames(settings) && !gif && !webmAlpha && !videoSupply;
      // Opt-in with an explicit bitrate; software quality presets and all
      // other formats keep their existing codec. A later device failure takes
      // the ordinary fresh PNG attempt against the same frozen inputs.
      const h264Encoder = useRawVideo && hardwarePreference && 'format' in settings && settings.format === 'mp4' &&
        videoBitrateKbps !== undefined && adapter.probeRawH264Encoder
        ? await adapter.probeRawH264Encoder(hardwarePreference, jobDirectory,
          { width: settings.width, height: settings.height, fps: settings.fps, videoBitrateKbps }, active.controller.signal)
        : undefined;
      if (h264Encoder) record.diagnostics = [...(record.diagnostics ?? []), '本次已通过设备试编码：' + h264Encoder];
      if (hardwarePreference && useRawVideo && 'format' in settings && settings.format === 'mp4') mark('hardwarePreflightMs');
      this.throwIfCancelled(active);
      if (useRawVideo) rgbaAttemptId = randomUUID();

      const renderDirectory = jobDirectory;
      // A direct-target rollout changes the sampling path; don't reuse author-raster output.
      const shortDelivery = record.totalFrames <= 5 * settings.fps;
      const shortRange = !idle && shortDelivery && exportScope?.kind === 'range' && exportScope.sampleDurationMs === undefined;
      let rgb24 = false;
      const createVisualReuse = (packed = rgb24) => project.activeEditorialSequenceId || input.candidate.stageSize || this.renderer.directTargetOutput || process.env.PANDA_STAGE_O1_MEASURE_TRANSPORT === '1' ? undefined : prepareFrozenVisualReuse(
        input, range?.shots ?? project.shots, packed ? 'rgb24' : rgbaAttemptId ? 'rgba' : 'png', solidClear, this.publishedVisuals, this.visualIntermediate,
        () => this.renderer.visualCacheIdentity, cachePlan,
      );
      let visualReuse: ReturnType<typeof createVisualReuse>;
      // Once selected, use the same author-space raster on every retry.
      let preserveAuthorRaster = false;
      let checkpointPath = this.renderer.visualCacheIdentity;
      let checkpointStatus = 'inactive';
      // Keep the existing short-shot policy. For longer explicit shots, let
      // the independent encoder try first; only its compatible fallback may
      // journal the same bounded two-second prefix.
      const idleShotPrefix = idle && exportScope?.kind === 'shot' ? settings.fps * 2 : 0;
      let idleFrameResume = record.totalFrames <= idleShotPrefix ? record.totalFrames : 0;
      const openCheckpoint = () => {
        checkpointPath = this.renderer.visualCacheIdentity;
        // A retry must not borrow ordinary direct-projection frames.
        if (preserveAuthorRaster) {
          checkpointStatus = 'editorial-segment-retry';
          return undefined;
        }
        if (input.candidate.stageSize || !this.visualIntermediate?.active || videoSupply || this.renderer.directTargetOutput ||
            process.env.PANDA_STAGE_O1_MEASURE_TRANSPORT === '1') {
          checkpointStatus = input.candidate.stageSize ? 'native-composition-stage' : !this.visualIntermediate?.active ? 'inactive' : videoSupply ? 'video-supply' :
            this.renderer.directTargetOutput ? 'direct-target' : 'transport-measurement';
          return undefined;
        }
        checkpointStatus = 'available';
        return openExportFrameCheckpoint(this.visualIntermediate.checkpointDirectory,
          JSON.stringify([this.visualIntermediate.rendererIdentity, checkpointPath]),
          input, range?.shots ?? project.shots, rgbaAttemptId ? 'rgba' : 'png', solidClear,
          reason => { checkpointStatus = reason; }, this.visualIntermediate.subtitleEnvironment, idleFrameResume > 0);
      };
      let checkpoint = await openCheckpoint();
      let renderPathStable = true;
      const publishesPicture = silentVideoPath === finalOutputStagingPath;
      // The independently verified MP4 track is picture-only. Removing
      // the last sound or adding the first one must not evict that picture.
      let encoderIdentity = checkpoint && !h264Encoder && 'format' in settings && settings.format === 'mp4'
        ? (directEncoderIdentity ?? await adapter.getResumeEncoderIdentity?.().catch(() => undefined))
        : undefined;
      const getEncodedCheckpoint = () => encoderIdentity && renderPathStable && this.visualIntermediate?.active &&
        checkpointPath === this.renderer.visualCacheIdentity
        ? checkpoint?.encodedVideo(encoderIdentity, owner) : undefined;
      const signal = active.controller.signal;
      const protection = audioMixPlan && record.totalFrames >= settings.fps * 30 ? this.pictureProtection : undefined;
      let publishedTool: string | undefined;
      let sourcePackets: string[] | undefined;
      const probeMp4 = async (file: string, digest?: string, onCleanDecode?: (frames: number) => void) => {
        const old = this.previousMp4;
        const known = digest && digest === old?.edition && Date.now() < old.expiresAt ? old : this.lastMp4;
        // Only a published, fully decoded edition can supply metadata.
        // restore() has already hashed this independent output, not just its marker.
        if (digest && known?.edition === digest && known.verified) {
          const tool = await probeIdentity();
          signal.throwIfAborted();
          if (tool !== known.verified.tool) return adapter.probeVideo(file, signal);
          const saved = structuredClone(known.verified.probe);
          const raw = saved.raw as { format?: { filename?: string } };
          if (raw.format) raw.format.filename = path.resolve(file);
          return saved;
        }
        // After a cold edition restore the silent file has a different
        // digest. Require every compressed packet, clock and decoder field
        // to agree with the movie actually decoded and published here.
        if (digest && file === silentVideoPath && known?.verified?.packets && known.frames === record.totalFrames &&
            await probeIdentity() === known.verified.tool && await adapter.matchesMp4Picture?.(
              known.verified.packets, file, known.frames, signal)) {
          publishedTool = known.verified.tool;
          sourcePackets = known.verified.packets;
          return adapter.probeVideo(file, signal, known.frames);
        }
        if (digest && known && (known.picture === digest || known.edition === digest)) {
          return adapter.probeVideo(file, signal, known.frames);
        }
        // A restart discards all in-memory receipts. Recheck the restored
        // silent or edition bytes and packet clocks against the last protected decode.
        const persistedTarget = digest && protection && adapter.mp4PictureTable
          ? file === silentVideoPath && retainedTrack?.verifiedDigest === digest
            ? retainedTrack
            : file === finalOutputStagingPath && edition?.verifiedDigest === digest
              ? edition
              : undefined
          : undefined;
        if (persistedTarget && protection && adapter.mp4PictureTable) {
          const tool = await probeIdentity();
          let packets: string[] | undefined;
          if (tool && await persistedTarget.matchesPublishedPicture(protection, tool, async () => {
            packets = await adapter.mp4PictureTable!(file, record.totalFrames, signal);
            return packets;
          }) && tool === await probeIdentity()) {
            signal.throwIfAborted();
            const probe = await adapter.probeVideo(file, signal, record.totalFrames);
            if (tool === await probeIdentity()) {
              publishedTool = tool;
              sourcePackets = packets;
              return probe;
            }
          }
        }
        signal.throwIfAborted();
        return adapter.probeVideo(file, signal, undefined, false, onCleanDecode);
      };
      let checkedSilentPicture = false;
      const pictureMismatch = new Error('混音封装前后画面不一致，未发布。请重新导出。');
      let closedStarts: number[] | undefined;
      let checkedDeliveryVersion: string | undefined;
      let inspectedSegments: DecodedMp4Segments | undefined;
      let inspectedEdition: { tool: string; file: string; packets?: string[] } | undefined;
      const probeIdentity = () => adapter.getProbeIdentity?.().catch(() => undefined);
      const probeDelivery = (file: string, digest?: string) => measure('probeMs', async () => {
        // Compare the staged delivery with the rows actually checked against
        // the published movie. Reopening the source could see a replacement.
        checkedDeliveryVersion = undefined;
        const copied = checkedSilentPicture && sourcePackets ? await adapter.matchesMp4Picture?.(
          sourcePackets, file, record.totalFrames, signal) : undefined;
        if (copied === false) throw pictureMismatch;
        const uncached = digest && digest !== this.lastMp4?.edition && digest !== this.previousMp4?.edition;
        const preparingProof = Boolean(protection && (retainingPicture || currentEdition()));
        const before = (closedStarts || ((uncached || preparingProof) && currentEdition())) && adapter.getProbeIdentity
          ? await Promise.all([probeIdentity(), deliveryIdentity(file)]) : undefined;
        const tool = before?.[0];
        const prior = closedStarts && tool && before?.[1]
          ? this.lastDecodedSegments?.owner === owner && this.lastDecodedSegments.tool === tool && this.lastDecodedSegments.keys
            ? this.lastDecodedSegments.keys
            : this.productionCache && this.pictureProtection && this.visualIntermediate?.active
              ? await segmentReceipt(owner, tool, this.pictureProtection, this.productionCache).load().catch(() => undefined)
              : undefined
          : undefined;
        const revision = closedStarts && await adapter.checkMp4Revision?.(file, record.totalFrames, settings.fps,
          closedStarts, prior, signal,
          !idle && record.drawing?.mode !== 'quiet' && !this.foregroundRequest && !this.foregroundOwnsRenderer &&
          !this.foregroundWork?.() && availableParallelism() >= 6);
        const usesPersistedProof = Boolean(
          digest &&
          protection &&
          adapter.mp4PictureTable &&
          ((file === silentVideoPath && retainedTrack?.verifiedDigest === digest) ||
            (file === finalOutputStagingPath && edition?.verifiedDigest === digest)),
        );
        let decodedFrames: number | undefined;
        const full = () => probeMp4(file, digest, frames => { decodedFrames = frames; });
        let packets: string[] | undefined;
        let result: VideoProbeResult;
        if (!usesPersistedProof && !copied && !revision?.decoded && !revision?.probe &&
            (uncached || preparingProof) && audioMixPlan && before && adapter.mp4PictureTable && record.totalFrames >= settings.fps * 30) {
          if (file === finalOutputStagingPath) checkedDeliveryVersion = before[1];
          ({ result, packets } = await probeLongDelivery(signal, record.totalFrames, full,
            () => adapter.mp4PictureTable!(file, record.totalFrames, signal), revision?.candidate?.rows,
            async () => Boolean(before[0] && before[1] && before[0] === await probeIdentity() && before[1] === await deliveryIdentity(file))));
        } else {
          result = revision?.probe ?? (copied || revision?.decoded
            ? await adapter.probeVideo(file, signal, record.totalFrames) : await full());
          packets = sourcePackets ?? revision?.candidate?.rows;
        }
        if (copied && publishedTool && publishedTool !== await probeIdentity()) result = await full();
        if (revision?.candidate && before?.[1]) {
          if (file === finalOutputStagingPath) checkedDeliveryVersion = before[1];
          if (tool !== await probeIdentity() || before[1] !== await deliveryIdentity(file)) throw pictureMismatch;
          const checked = revision.checkedFrames ?? decodedFrames;
          if (checked !== undefined) {
            intervals.segmentDecodedFrames = checked;
            intervals.segmentVerifiedReuseFrames = record.totalFrames - checked;
          }
        }
        if (webmAlpha) await adapter.verifyWebmAlphaDecode!(file, signal);
        this.assertFormalProbeMatches(result, settings, record.totalFrames, audioMixPlan);
        inspectedSegments = revision?.candidate?.rows === packets ? revision?.candidate : undefined;
        const proofEligible = Boolean(
          revision?.probe ||
          revision?.decoded ||
          copied ||
          decodedFrames === record.totalFrames ||
          (usesPersistedProof && sourcePackets),
        );
        inspectedEdition = proofEligible && before?.[0] && before[1]
          ? { tool: before[0], file: before[1], packets } : undefined;
        return result;
      });
      const fallbacks: string[] = [];
      let restoredVideo = false;
      let restoredProbe: VideoProbeResult | undefined;
      const picture = checkpoint;
      const mix = picture && audioMixPlan && encoderIdentity && 'format' in settings && settings.format === 'mp4'
        ? soundtrackKey(audioMixPlan, input.candidate.mediaManifest,
          JSON.stringify([encoderIdentity, await adapter.getFastAacIdentity?.(), await adapter.getResumeEncoderIdentity?.()])) : undefined;
      let edition = mix && this.visualIntermediate && picture
        ? await openEditionCheckpoint(path.dirname(this.visualIntermediate.checkpointDirectory),
          picture.attemptIdentity, mix, owner, cachePlan?.writable === true, cachePlan?.trackWriteBytes,
          this.productionCache, Boolean(input.candidate.scope && input.candidate.scope.kind !== 'project')) : undefined;
      const currentEdition = () => picture === checkpoint && getEncodedCheckpoint() ? edition : undefined;
      const rangeOwner = shortRange ? owner + ':' + input.candidate.openInstanceId : undefined;
      const rangeFrames = rangeOwner && this.rangeFrames?.owner === rangeOwner ? this.rangeFrames : undefined;
      this.rememberRange();
      const shortBudget = cachePlan?.writable ? Math.min(MAX_RAW_EXPORT_FRAME_BYTES, cachePlan.memoryBytes) : 0;
      const shortKey = shortDelivery && edition && shortBudget
        ? owner + ':' + edition.key : undefined;
      const restoreEdition = async () => {
        const slot = currentEdition();
        if (!slot) return false;
        if (await slot.restore(finalOutputStagingPath!, signal)) return true;
        const old = this.previousMp4;
        const bytes = this.publishedVisuals.previousEdition;
        return !!(shortKey && old?.shortKey === shortKey && old.edition && Date.now() < old.expiresAt && bytes &&
          await slot.restoreBytes(finalOutputStagingPath!, bytes, old.edition, signal));
      };
      let restoredEdition = false;
      let reusedSoundtrack = false;
      if (audioMixPlan && await restoreEdition()) {
        try {
          mark('restoreEditionMs');
          const probe = await probeDelivery(finalOutputStagingPath, edition?.verifiedDigest);
          if (!currentEdition()) throw new Error('Picture environment changed during restore.');
          restoredProbe = probe;
          restoredVideo = restoredEdition = reusedSoundtrack = true;
          record.completedFrames = record.totalFrames;
          record.diagnostics = [...(record.diagnostics ?? []), '已验证并复用同版成片。'];
        } catch {
          await this.fileSystem.cleanupFinalOutputStaging(finalOutputStagingPath);
          this.throwIfCancelled(active);
          fallbacks.push('edition-verification');
        }
      }
      if (deferred && !restoredEdition) await ensureDirectory();
      // Keep verified PCM readers until we actually need to mix. A picture
      // edit may use the existing soundtrack without staging the sources.
      const stageDeferredAudio = async () => {
        if (!deferred) return;
        const started = performance.now();
        for (const [name, media] of deferred.sources) {
          this.throwIfCancelled(active);
          const bytes = await readFrozenMediaBytes(media);
          this.throwIfCancelled(active);
          const file = await this.fileSystem.writeFrozenAudio(jobDirectory, name, bytes);
          const pcm = readCanonicalPcm16(bytes, bytes.byteLength);
          const stamp = pcm && await frozenMixFileStamp(file);
          const sha256 = input.candidate.mediaManifest.find(entry => entry.assetId === media.assetId)?.sha256;
          if (pcm && stamp) preparedProbes.set(path.resolve(file), { stamp, sha256, probe: {
            codecName: 'pcm_s16le', channels: pcm.channels, sampleRate: pcm.sampleRate, durationSeconds: pcm.durationSeconds, raw: pcm,
          } });
        }
        intervals.stageFrozenAudioMs = Math.round(performance.now() - started);
      };
      // The mix reads only frozen audio, independent of picture restore,
      // rendering and fallback. Do not overwrite a reusable edition here.
      const soundTiming: import('./export-aac-segments').SoundtrackTiming = {
        isPreview: Boolean(input.candidate.scope && input.candidate.scope.kind !== 'project'),
        parallel: false, intervals,
        canStartEncoders: () => !this.foregroundOwnsRenderer && !this.foregroundWork?.(active.submittedAt),
        // Only wait on actual foreground activity, never a request awaiting this job.
        waitForTurn: async signal => {
          while (this.foregroundOwnsRenderer || this.foregroundWork?.(active.submittedAt)) {
            await delay(100, undefined, { signal });
          }
        },
      };
      const soundtrackSource = path.join(mediaDirectory, 'verified-soundtrack.mp4');
      const hasSoundtrack = !!(audioMixPlan && !restoredEdition && adapter.attachVerifiedSoundtrack &&
        await currentEdition()?.restoreSoundtrack(soundtrackSource, signal));
      if (!restoredEdition && !hasSoundtrack) await stageDeferredAudio();
      if (!restoredEdition && !hasSoundtrack && audioMixPlan && currentEdition() && cachePlan?.writable &&
          adapter.renderFormalMp4Soundtrack && adapter.attachVerifiedSoundtrack) {
        const mixed = path.join(mediaDirectory, 'independent-soundtrack.m4a');
        const mixSignal = AbortSignal.any([signal, stopMixing.signal]);
        const mixStarted = performance.now();
        const stopSampling = beginProcessSampling('audio-mix', mixSignal);
        mixing = (async () => {
          try {
            await adapter.renderFormalMp4Soundtrack!(audioMixPlan, mixed, mixSignal, {
              ...soundTiming,
              parallel: deferRenderer === true && availableParallelism() >= 6 && record.drawing?.mode !== 'quiet',
            }, preparedProbes);
            return mixed;
          } catch {
            return undefined;
          } finally {
            stopSampling();
            intervals.mixSoundtrackMs = Math.round(performance.now() - mixStarted);
          }
        })();
      }
      const retainedTrack = restoredVideo ? undefined : getEncodedCheckpoint();
      if (retainedTrack && await retainedTrack.restore(silentVideoPath, signal, publishesPicture)) {
        try {
          let silentProbe: VideoProbeResult;
          if (publishesPicture) {
            mark('restoreEncodedVideoMs');
            silentProbe = await probeDelivery(silentVideoPath, retainedTrack.verifiedDigest);
          } else {
            silentProbe = await probeMp4(silentVideoPath, retainedTrack.verifiedDigest);
            this.assertFormalProbeMatches(silentProbe, settings, record.totalFrames, null);
            // Pin the checked picture before attaching audio, including
            // warm restores without a previously published packet table.
            if (!sourcePackets && adapter.matchesMp4Picture) {
              sourcePackets = await adapter.mp4PictureTable?.(silentVideoPath, record.totalFrames, signal).catch(() => undefined);
              signal.throwIfAborted();
            }
            mark('restoreEncodedVideoMs');
          }
          if (!this.visualIntermediate?.active || checkpointPath !== this.renderer.visualCacheIdentity) {
            throw new Error('The raster environment changed while checking the retained track.');
          }
          restoredVideo = true;
          if (publishesPicture) restoredProbe = silentProbe;
          else checkedSilentPicture = true;
          record.completedFrames = record.totalFrames;
          record.diagnostics = [...(record.diagnostics ?? []), audioMixPlan ? '已复用画轨，按本次音频重新混音。' : '已复用画轨。'];
        } catch {
          await this.fileSystem.cleanupFinalOutputStaging(silentVideoPath);
          fallbacks.push('picture-track-verification');
        }
      }
      this.throwIfCancelled(active);
      // Leave capacity for encoding ranges and longer deliveries. Full
      // speed remains selectable and explicit worker settings take priority.
      const startBalanced = (!shortDelivery || exportScope?.kind === 'range') && availableParallelism() <= 8 &&
        !(Number(process.env.PANDA_STAGE_EXPORT_FRAME_WORKERS) >= 3);
      // Fallback batches retain their frames together. Use PNG for large segments
      // so ordinary 1080p shots do not exceed the raw transport budget.
      let fallbackTransport: 'rgba' | 'png' | undefined;
      const loadDrawing = (renderer = this.renderer, useRaw = Boolean(rgbaAttemptId)) =>
        renderer.loadFormal!({
          jobId: active.jobId, project,
          ...(range ? { initialSourceTimeMs: range.startMs } : {}),
          ...(useRaw && rgbaAttemptId ? { rgbaAttemptId } : {}),
          ...(preserveAuthorRaster && { preserveAuthorRaster: true as const }),
          cameraMode: input.candidate.cameraMode,
          renderSettings: input.candidate.renderSettings,
          ...(input.candidate.stageSize ? { stageSize: input.candidate.stageSize } : {}),
          ...(input.candidate.actorDelivery?.crop ? { actorCrop: input.candidate.actorDelivery.crop } : {}),
          ...(solidClear ? { solidClear: true } : {}),
          ...(input.candidate.dialogueSilence ? { dialogueSilence: input.candidate.dialogueSilence } : {}),
          media: ExportService.formalImageMedia(input.media),
        });
      if (!mayUseDirectBatch && !lazySegments && !restoredVideo && !editorialScope && !idle &&
          !videoSupply && !h264Encoder && checkpoint?.trackOnly &&
          this.drawingHelper && rgbaAttemptId && rgbaFrameBytes <= MAX_RAW_EXPORT_FRAME_BYTES &&
          segmentPreference !== '0' && adapter.encodeIndependentMp4Segment) {
        startingHelpers = startFrameHelpers({
          primary: this.renderer, signal, jobId: active.jobId, fps: settings.fps, remaining: record.totalFrames,
          acquire: slot => startBalanced && slot === 2 ? undefined : this.drawingHelper?.(project, slot),
          load: loadDrawing,
        });
      }
      const prepareDrawing = async () => {
        await this.renderer.prepareJob?.('formal');
        rendererPrepared = true;
        this.throwIfCancelled(active);
        if (checkpointPath !== this.renderer.visualCacheIdentity) {
          checkpoint = await openCheckpoint();
          visualReuse = createVisualReuse();
        }
      };
      if (!lazySegments && !restoredVideo && !rendererPrepared) await prepareDrawing();

      // Only yield between completed frame requests, never while Chromium
      // owns an in-flight readback. Give the resumed export a bounded share of
      // real capture before granting another observation. A tiny/final batch
      // can fall through to the normal post-render handoff.
      let framesInTurn = 0;
      let lastTurnStarted = performance.now();
      let idleHasYielded = false;
      const foregroundYield: ExportExecutionWork['foregroundYield'] = {
        resumedTurns: 0, requestWaitMs: 0, foregroundHoldMs: 0, resumePreparationMs: 0,
      };
      const canYieldToObservation = (mayYieldEarly = false) => {
        if (!this.foregroundRequest || !rendererPrepared) return false;
        const firstTurn = idle ? !idleHasYielded : mayYieldEarly && this.foregroundRequest.priority !== 'batch-analysis';
        if (!firstTurn && !idle && framesInTurn === 0) return false;
        const share = foregroundExportShares[this.foregroundRequest.priority];
        return firstTurn || framesInTurn >= share.frames || performance.now() - lastTurnStarted >= share.ms;
      };
      const yieldToObservation = (mayYieldEarly = false) => {
        if (!canYieldToObservation(mayYieldEarly)) return;
        this.throwIfCancelled(active);
        return (async () => {
          // Reuse the existing one-window lease across the actual transfer,
          // not across independent jobs. Each job still reloads its own
          // frozen snapshot and independently acknowledges its identity.
          const finishWarmTurn = this.renderer.beginBoundedFormalReuse?.();
          try {
            active.foregroundHandoff = true;
            this.renderer.releaseJob?.(active.jobId);
          fallbackTransport = undefined;
            rendererPrepared = false;
            active.frameRendererReleased = true;
            const request = this.foregroundRequest;
            const grantedAt = performance.now();
            const turn = request?.grant();
            if (idle && turn) idleHasYielded = true;
            if (turn) await this.waitOutForeground(turn, active.controller.signal);
            this.throwIfCancelled(active);
            const releasedAt = performance.now();
            delete active.frameRendererReleased;
            await this.renderer.prepareJob?.('formal');
            rendererPrepared = true;
            renderPathStable &&= checkpointPath === this.renderer.visualCacheIdentity;
            this.throwIfCancelled(active);
            if (request && turn) {
              foregroundYield.resumedTurns++;
              foregroundYield.requestWaitMs += grantedAt - request.requestedAt;
              foregroundYield.foregroundHoldMs += releasedAt - grantedAt;
              foregroundYield.resumePreparationMs += performance.now() - releasedAt;
            }
            framesInTurn = 0;
            lastTurnStarted = performance.now();
          } finally {
            delete active.foregroundHandoff;
            // Cancellation while the foreground has taken ownership may
            // end the warm scope, never close that active foreground Job.
            finishWarmTurn?.();
          }
        })();
      };
      const frameSchedule = () => exportScope ? iterateScopedExportFrames(project, exportScope, settings.fps,
        input.candidate.actorDelivery ? frameIndexForTimeMs(input.candidate.actorDelivery.range.startMs, settings.fps) : undefined)
        : iterateFormalProjectFrameSchedule(project, settings.fps);
      const shots = range?.shots ?? project.shots;
      // Keep receipts bounded even for long productions. Missing detail is
      // distinct from a measured zero (including a completely reused track).
      const renderedByShot = shots.length <= 64 ? new Map(shots.map(shot => [shot.id, 0])) : undefined;
      let renderedFrames = 0;
      let discardedCaptures = 0;
      let encoderInputFrames = 0;
      const discardAttempt = (reason: string) => {
        fallbacks.push(reason);
        discardedCaptures += renderedFrames;
        renderedFrames = encoderInputFrames = 0;
        renderedByShot?.forEach((_, id) => renderedByShot.set(id, 0));
      };
      const countInput = () => {
        encoderInputFrames++;
        sampleProcesses('drawing-encoding');
      };
      const renderAttempt = (segments?: {
        skip: (index: number) => Promise<boolean>;
        needsFrame: (index: number) => boolean;
        write: (index: number, bytes: EncoderFrame) => Promise<void>;
      }, frames: () => Iterable<ProjectFrameScheduleEntry> = frameSchedule) => this.renderFrames(
        active,
        record,
        {
          durationMs,
          ...input.candidate.renderSettings,
        },
        renderDirectory,
        loadDrawing,
        project,
        {
          frames: frames(),
          startingHelpers: segments ? startingHelpers : undefined,
          readCanvas: segments && rgb24 ? 'rgb24' : segments && !idle ? true : undefined,
          startBalanced: !!segments && startBalanced,
          skipFrame: segments?.skip,
          // Straight cuts have no per-frame reuse. The helper loads the same
          // frozen sequence and resolves the occurrence at the new source time.
          needsFrame: !idle && rgbaAttemptId && !videoSupply && rgbaFrameBytes <= MAX_RAW_EXPORT_FRAME_BYTES
            ? segments?.needsFrame ?? (pipe && (!checkpoint || checkpoint.trackOnly) && hasSimpleEditorialCuts(project)
              ? () => true : undefined)
            : undefined,
          totalFrames: record.totalFrames,
          // A small second frame can render while the sink consumes the
          // first. Never queue more raw payload than the single-HD-frame budget.
          maxPendingWrites: segments ? 1 : pipe ? (rgbaAttemptId && rgbaFrameBytes * 2 <= MAX_RAW_EXPORT_FRAME_BYTES ? 2 : 1) : MAX_PENDING_FRAMES,
          rgbaAttemptId,
          coalesceFrameUpdates: true,
          overlapRangeStartup: shortRange && lazySegments && !!segments,
          beforeCapture: () => rendererPrepared ? yieldToObservation() : prepareDrawing(),
          captureCompleted: shotId => {
            framesInTurn++;
            renderedFrames++;
            if (shotId && renderedByShot) renderedByShot.set(shotId, (renderedByShot.get(shotId) ?? 0) + 1);
          },
          // The legacy opt-in bitmap route can force PNG on an RGBA attempt.
          // Shot-local segments always use the negotiated representation.
          visualReuse: segments && !shotPayload ? undefined : visualReuse,
          checkpoint: () => !segments && cachePlan?.writable !== false && !checkpoint?.trackOnly && this.visualIntermediate?.active &&
            checkpointPath === this.renderer.visualCacheIdentity ? checkpoint : undefined,
          idleFrameResume,
          trace: true,
          writeParts: segments && rgb24 && !shortDelivery ? (index, parts) => {
            countInput();
            return segments.write(index, parts);
          } : undefined,
          write: (fileName, bytes, frameIndex) => {
            countInput();
            return segments ? segments.write(frameIndex, bytes) : pipe
              ? writeEncoderFrame(pipe, bytes, signal)
              : this.fileSystem.writeFrame(renderDirectory, fileName, bytes);
          },
        },
        videoSupply,
      );
      let segmented: FrameExportMetrics | undefined;
      let usedDirectBatch = false;
      const foregroundPredictionReads: IdlePredictionEvent[] = [];
      const recordSlots = (predictions: { shotId?: string; from: number }[], webm = false) =>
        this.onIdlePrediction && ((slot: VerifiedSegmentSlot, kind: 'read' | 'written' | 'stale-write') => {
          if ((idle || webm) && kind === 'read') return;
          const predicted = idle && kind === 'written' && predictions.some(chunk =>
            chunk.shotId === slot.shotId && chunk.from === slot.fromFrame);
          const event: IdlePredictionEvent = { ...slot, projectRoot: input.candidate.projectRoot, projectId: project.id,
            openInstanceId: input.candidate.openInstanceId, revision: input.candidate.revision,
            kind: predicted ? 'predicted-write' : kind === 'read' ? 'foreground-read' : 'slot-write',
            ...(predicted && { anchorShotId: active.idleHints?.focus?.shotId }) };
          // A verified read can still be followed by a failed concat,
          // fallback or rejected publication. Credit only delivered work.
          if (kind === 'read') foregroundPredictionReads.push(event);
          else this.onIdlePrediction?.(event);
        });
      let firstSegment: IdleRenderResult['firstSegment'];
      if (mayUseDirectBatch && !restoredVideo && !videoSupply && !h264Encoder && this.renderer.encodeDirectVideoBatch) {
        const plannedPath = this.renderer.visualCacheIdentity;
        const directRoute = JSON.stringify([
          this.visualIntermediate?.rendererIdentity ?? 'direct-batch',
          plannedPath,
        ]);
        const planStarted = performance.now();
        let ownerDrawingKeys = this.directDrawingKeysByOwner.get(owner);
        if (!ownerDrawingKeys) {
          ownerDrawingKeys = new Map<string, string>();
          this.directDrawingKeysByOwner.set(owner, ownerDrawingKeys);
        }
        if (this.productionCache && !this.loadedDrawingKeyOwners.has(owner)) {
          this.loadedDrawingKeyOwners.add(owner);
          const storedPlan = await this.productionCache.get({
            key: 'direct-plan:' + owner,
            projectId: owner,
            authorizationScope: owner,
            deliverySpecHash: 'direct-plan-v1',
            dependencyHash: 'drawing-keys',
            pipelineVersion: 'v1',
          }).catch(() => undefined);
          if (storedPlan?.hit) {
            try {
              const entries = JSON.parse(storedPlan.bytes.toString('utf8')) as unknown;
              if (Array.isArray(entries)) {
                for (const item of entries) {
                  if (Array.isArray(item) && typeof item[0] === 'string' && typeof item[1] === 'string') {
                    ownerDrawingKeys.set(item[0], item[1]);
                  }
                }
              }
            } catch { /* ignore corrupted plan cache */ }
          }
        }
        const beforeDrawingKeysSnapshot = this.productionCache ? JSON.stringify([...ownerDrawingKeys.entries()]) : '';
        const directPlan = await planDirectBatchSegments(
          input,
          shots,
          frameSchedule(),
          record.totalFrames,
          directRoute,
          directEncoderIdentity!,
          this.visualIntermediate?.subtitleEnvironment,
          signal,
          ownerDrawingKeys,
        );
        if (this.productionCache) {
          const afterDrawingKeysSnapshot = JSON.stringify([...ownerDrawingKeys.entries()]);
          if (afterDrawingKeysSnapshot !== beforeDrawingKeysSnapshot) {
            const serialized = Buffer.from(afterDrawingKeysSnapshot, 'utf8');
            void this.productionCache.put({
              key: 'direct-plan:' + owner,
              category: 'video-segment',
              projectId: owner,
              authorizationScope: owner,
              deliverySpecHash: 'direct-plan-v1',
              dependencyHash: 'drawing-keys',
              pipelineVersion: 'v1',
              recomputeCostMs: 1_200,
              allowCrossEpisodeReuse: false,
              extension: 'json',
            }, serialized).catch(() => undefined);
          }
        }
        intervals.directPlanMs = Math.round(performance.now() - planStarted);
        if (directPlan && plannedPath === this.renderer.visualCacheIdentity) {
          const batchStartedAt = performance.now();
          const memStart = process.memoryUsage();
          const order = segmentSchedule(directPlan, frameSchedule, idle, active.idleHints, active.idlePredictionLimit);
          const sealedIdleSegments: RetainedIdleSegment[] = [];
          let lastDirectCompleted = 0;
          if (!idle) {
            record.phase = 'rendering';
            this.emit(record);
          }
          if (idle) active.idleProgress?.(record.completedFrames, record.totalFrames, undefined, undefined, []);

          try {
            // A retake can verify old segments while the hidden window opens.
            // Wait for both on cancellation and before using a fully restored track.
            const opening = rendererPrepared ? undefined : prepareDrawing().finally(() => {
              intervals.directOpenMs = Math.round(performance.now() - batchStartedAt);
            });
            const [ready, attempt] = await Promise.allSettled([opening, runDirectWebCodecsBatch({
              jobId: active.jobId,
              idle,
              beforeBatch: async () => {
                await opening;
                await yieldToObservation(lastDirectCompleted === 0);
              },
              idleOrder: order.layout,
              verifiedSlot: recordSlots(order.predictions),
              ...(idle ? { maxWorkers: 1 } : {
                drawingMode: () => {
                  const mode = record.drawing!.mode;
                  const foreground = this.foregroundWork?.(active.submittedAt);
                  if (mode === 'quiet' || foreground === 'editing') return 'quiet';
                  if (foreground === 'playback') return 'playback';
                  return mode;
                },
              }),
              ...(idle
                ? {
                    onRetainedIdleSegment: (range) => {
                      sealedIdleSegments.push(range);
                      active.idleProgress?.(
                        record.completedFrames,
                        record.totalFrames,
                        undefined,
                        undefined,
                        [...sealedIdleSegments],
                      );
                    },
                  }
                : {}),
              input,
              layout: directPlan,
              directory: jobDirectory,
              outputPath: silentVideoPath,
              cacheRoot: this.visualIntermediate?.active
                ? path.dirname(this.visualIntermediate.checkpointDirectory)
                : undefined,
              cacheOwner: owner,
              productionCache: this.visualIntermediate?.active ? this.productionCache : undefined,
              cachePlan,
              bitrateKbps: directBitrateKbps,
              solidClear,
              media: ExportService.formalImageMedia(input.media),
              renderSettings: settings,
              streamSegments: this.renderer.supportsSegmentStreaming,
              shouldYield: () => canYieldToObservation(lastDirectCompleted === 0),
              encodeDirectVideoBatch: this.renderer.encodeDirectVideoBatch.bind(this.renderer),
              ...(!idle && this.renderer.loadFormal && this.renderer.renderFrame ? {
                renderFallbackSegment: async (spec, _reason, _profile, segSignal) => {
                  try {
                    segSignal?.throwIfAborted();
                    if (spec.frames.length > 300) return null;
                    const transport = rgbaAttemptId && rgbaFrameBytes * spec.frames.length <= 256 * 1024 ** 2 ? 'rgba' : 'png';
                    if (fallbackTransport !== transport) {
                      await loadDrawing(this.renderer, transport === 'rgba');
                      fallbackTransport = transport;
                    }
                    const capturedFrames: Uint8Array<ArrayBuffer>[] = [];
                    let encoding: 'rgba' | 'png' | undefined;
                    let totalBytes = 0;
                    for (const frame of spec.frames) {
                      segSignal?.throwIfAborted();
                      const rendered = await this.renderer.renderFrame({
                        jobId: active.jobId,
                        ...(transport === 'rgba' && rgbaAttemptId ? { rgbaAttemptId } : {}),
                        frameIndex: frame.frameIndex,
                        timeMs: frame.timeMs,
                        shotId: frame.shotId,
                        shotLocalTimeMs: frame.shotLocalTimeMs,
                        ...(frame.compositionSampleTimeMs !== undefined && {
                          compositionSampleTimeMs: frame.compositionSampleTimeMs,
                        }),
                      });
                      if (rendered.width !== settings.width || rendered.height !== settings.height) {
                        return null;
                      }
                      const frameKind = 'rgbaBytes' in rendered ? 'rgba' : 'pngBytes' in rendered ? 'png' : undefined;
                      if (!frameKind || (encoding !== undefined && encoding !== frameKind)) {
                        return null;
                      }
                      encoding = frameKind;
                      const bytes = 'rgbaBytes' in rendered
                        ? new Uint8Array(rendered.rgbaBytes)
                        : new Uint8Array((rendered as { pngBytes: Uint8Array }).pngBytes);
                      totalBytes += bytes.byteLength;
                      if (totalBytes > 256 * 1024 * 1024) return null;
                      capturedFrames.push(bytes);
                    }
                    if (!encoding || capturedFrames.length !== spec.frames.length) return null;
                    const encoded = await this.renderer.encodeDirectVideoBatch!({
                      jobId: active.jobId,
                      cameraMode: input.candidate.cameraMode,
                      renderSettings: settings,
                      ...(solidClear ? { solidClear: true } : {}),
                      bitrateKbps: directBitrateKbps,
                      segments: [spec],
                      rawSegment: {
                        segmentIndex: spec.segmentIndex,
                        width: settings.width,
                        height: settings.height,
                        encoding,
                        frames: capturedFrames,
                      },
                    }, segSignal);
                    if (!encoded.ok || encoded.segments.length !== 1) return null;
                    return encoded.segments[0]!;
                  } catch {
                    if (segSignal?.aborted) throw segSignal.reason;
                    return null;
                  }
                },
              } : {}),
              fs: this.fileSystem,
              signal,
              verifyRoute: () =>
                !this.visualIntermediate?.active || plannedPath === this.renderer.visualCacheIdentity,
              onProgress: (completed, drawn, workers) => {
                if (record.drawing && drawn !== undefined && workers !== undefined)
                  record.drawing = { mode: record.drawing.mode, drawn, workers };
                const delta = Math.max(0, completed - lastDirectCompleted);
                lastDirectCompleted = completed;
                framesInTurn += delta;
                record.completedFrames = Math.min(record.totalFrames, completed);
                this.emit(record);
              },
            })]);
            if (ready.status === 'rejected') throw ready.reason;
            if (attempt.status === 'rejected') throw attempt.reason;
            const directResult = attempt.value;
            if (plannedPath !== this.renderer.visualCacheIdentity) throw new Error('The renderer changed during restore.');
            if (directResult.status === 'completed') {
              usedDirectBatch = true;
              Object.assign(intervals, directResult.intervals);
              closedStarts = directResult.closedStarts;
              renderedFrames = directResult.paintedFrames;
              discardedCaptures += directResult.discardedPaintedFrames;
              if (renderedByShot) for (const [id, drawn] of directResult.renderedByShot) renderedByShot.set(id, drawn);
              // The run count alone is not an encoder submission count: a
              // failed P-Skip capability check uses the normal CFR input.
              encoderInputFrames = directResult.totalFrames - directResult.encodedFramesReused - directResult.pskipFrames;
              record.completedFrames = record.totalFrames;
              if (idle && order.layout[0]?.shotId) {
                firstSegment = {
                  shotId: order.layout[0].shotId,
                  timeMs: order.layout[0].localStartMs ?? 0,
                };
              }
              const memEnd = process.memoryUsage();
              segmented = {
                peakPendingWrites: 0,
                totalBytes: 0,
                elapsedMs: Math.round(performance.now() - batchStartedAt),
                encodedSegmentsReused: directResult.encodedSegmentsReused,
                encodedFramesReused: directResult.encodedFramesReused,
                // Pixel reuse includes skipped adjacent runs and cached
                // non-adjacent pictures; P-Skip is a subset, not additional output.
                reusedVisualFrames: directResult.totalFrames - directResult.encodedFramesReused - directResult.paintedFrames,
                repeatedSegmentFrames: directResult.pskipFrames,
                segmentEvidence: directResult.segmentEvidence,
                segmentRecoveryRanges: directResult.segmentRecoveryRanges,
                segmentRedrawReasons: directResult.segmentRedrawReasons,
                memory: {
                  heapUsedStart: memStart.heapUsed,
                  heapUsedPeak: Math.max(memStart.heapUsed, memEnd.heapUsed),
                  heapUsedEnd: memEnd.heapUsed,
                  rssStart: memStart.rss,
                  rssPeak: Math.max(memStart.rss, memEnd.rss),
                  rssEnd: memEnd.rss,
                },
              };
              if (directResult.fallbackSegments?.length) {
                for (const fb of directResult.fallbackSegments) {
                  fallbacks.push(`direct-batch-segment:${fb.shotId}#${fb.segmentIndex}[${fb.fromFrame}-${fb.endFrameExclusive}]:${fb.reason}`);
                }
              }

              mark('independentSegmentsMs');
            } else {
              record.completedFrames = 0;
              fallbacks.push('direct-batch:' + directResult.reason);
            }
          } catch (error) {
            this.throwIfCancelled(active);
            if (!rendererPrepared) throw error;
            await this.fileSystem.cleanupFinalOutputStaging(silentVideoPath);
            record.completedFrames = 0;
            fallbacks.push('direct-batch-error');
          }
        }
        if (!usedDirectBatch) {
          // Even an absent or stale plan switches to FFmpeg. Never publish its
          // track or completed movie under the WebCodecs checkpoint keys.
          edition = undefined;
          encoderIdentity = checkpoint
            ? await adapter.getResumeEncoderIdentity?.().catch(() => undefined)
            : undefined;
          if (record.drawing?.mode !== 'quiet') delete record.drawing;
          foregroundPredictionReads.length = 0;
        }
      }
      let verifiedWebmPicture: { frames: string[]; keyFrames: number[] } | undefined;
      let attemptedWebmSegments = false;
      if (
        !segmented &&
        !restoredVideo &&
        webmAlpha &&
        !idle &&
        !videoSupply &&
        !input.candidate.stageSize &&
        !input.candidate.actorDelivery &&
        !editorialScope &&
        !this.renderer.directTargetOutput &&
        directBatchPreference !== '0' &&
        typeof this.renderer.encodeDirectPngBatch === 'function' &&
        adapter.encodePngStream &&
        adapter.joinIndependentWebmSegments
      ) {
        if (!rendererPrepared) await prepareDrawing();
        const memStart = process.memoryUsage();
        const webmRes = await runParallelWebmAlphaBatch({
          jobId: active.jobId,
          input,
          frames: [...frameSchedule()],
          directory: jobDirectory,
          outputPath: silentVideoPath,
          renderSettings: settings,
          quality,
          videoBitrateKbps,
          media: ExportService.formalImageMedia(input.media),
          encodeDirectPngBatch: this.renderer.encodeDirectPngBatch.bind(this.renderer),
          encodePngStream: adapter.encodePngStream.bind(adapter),
          joinIndependentWebmSegments: adapter.joinIndependentWebmSegments.bind(adapter),
          fs: this.fileSystem,
          signal,
          onProgress: (completed) => {
            record.completedFrames = Math.min(record.totalFrames, completed);
            this.emit(record);
          },
        }).catch((err) => {
          if (signal.aborted) throw err;
          return { status: 'fallback' as const, reason: 'parallel-webm-error' };
        });
        if (webmRes.status === 'completed') {
          attemptedWebmSegments = true;
          renderedFrames = webmRes.paintedFrames;
          encoderInputFrames = webmRes.totalFrames;
          record.completedFrames = record.totalFrames;
          if (audioMixPlan && adapter.inspectIndependentWebm) {
            const inspected = await adapter.inspectIndependentWebm(silentVideoPath, {
              width: settings.width,
              height: settings.height,
              frameCount: record.totalFrames,
              fps: settings.fps,
              keyFrames: webmRes.keyFrames,
            }, signal);
            verifiedWebmPicture = { frames: inspected.frames, keyFrames: webmRes.keyFrames };
          }
          const memEnd = process.memoryUsage();
          segmented = {
            peakPendingWrites: 0,
            totalBytes: 0,
            elapsedMs: webmRes.elapsedMs,
            memory: {
              heapUsedStart: memStart.heapUsed,
              heapUsedPeak: Math.max(memStart.heapUsed, memEnd.heapUsed),
              heapUsedEnd: memEnd.heapUsed,
              rssStart: memStart.rss,
              rssPeak: Math.max(memStart.rss, memEnd.rss),
              rssEnd: memEnd.rss,
            },
          };
          record.diagnostics = [
            ...(record.diagnostics ?? []),
            `已启用多 Worker 透明 WebM 并行 GOP 编码（${webmRes.gopCount} 路并行 GOP，绘制 ${webmRes.paintedFrames}/${webmRes.totalFrames} 帧）。`,
          ];
          mark('independentSegmentsMs');
        } else {
          record.completedFrames = 0;
          fallbacks.push('parallel-webm:' + webmRes.reason);
        }
      }
      const webmSegments = Boolean(webmAlpha && !idle && !videoSupply && record.totalFrames > settings.fps * 2 &&
        adapter.encodePngStream && adapter.inspectIndependentWebm && adapter.joinIndependentWebmSegments && cachePlan?.slotLimit !== 0);
      const mixedSegments = Boolean(videoSupply && !idle && !project.activeEditorialSequenceId &&
        'format' in settings && settings.format === 'mp4' && segmentPreference !== '0');
      const editorialSegments = !idle && segmentPreference !== '0' && editorialScope &&
        'format' in settings && settings.format === 'mp4';
      // Straight editorial cuts can pass the same resolved canvas as ordinary
      // MP4 shots. Blends and editorial text retain the composed PNG path.
      // Empty explicit subtitles still suppress dialogue captions. Keep their
      // composition route stable when the last cue is removed.
      const editorialRaw = editorialSegments && !!rgbaAttemptId && hasSimpleEditorialCuts(project) &&
        editorialSequence(project)?.subtitleCues === undefined &&
        (exportScope?.kind !== 'sequence' || exportScope.sequenceId === project.activeEditorialSequenceId);
      const shotPayload = editorialSegments ? undefined : webmSegments ? 'png' : checkpoint?.trackOnly && segmentPreference !== '0'
        ? rgbaAttemptId ? 'rgba' : segmentPreference === '1' ? 'png' : undefined
        : undefined;
      if (!segmented && !idleFrameResume && !input.candidate.stageSize && !restoredVideo && (!videoSupply || mixedSegments || editorialSegments) && !h264Encoder && !this.renderer.directTargetOutput &&
          this.visualIntermediate?.active && (shotPayload || mixedSegments || editorialSegments || segmentPreference === '1') &&
          process.env.PANDA_STAGE_O1_MEASURE_TRANSPORT !== '1' &&
          adapter.getResumeEncoderIdentity && (webmSegments || (adapter.encodeIndependentMp4Segment &&
          adapter.inspectIndependentMp4 && adapter.joinIndependentMp4Segments))) {
        const encoder = encoderIdentity ?? await adapter.getResumeEncoderIdentity().catch(() => undefined);
        const rendererPath = this.renderer.visualCacheIdentity;
        // An editorial frame can use raw transport without granting the source
        // shot's whole-track cache authority over the resolved occurrence.
        const raw = editorialRaw || shotPayload === 'rgba';
        const encoding = softwareSegmentEncoding(raw, raw && !!this.renderer.supportsRgb24,
          shotPayload === 'rgba' && !editorialSegments ? segmentPreference : undefined);
        const packed = !!encoding.rgb24;
        const reuse = createVisualReuse(packed);
        const route = JSON.stringify([this.visualIntermediate.rendererIdentity, rendererPath, ...(editorialRaw ? [packed ? 'rgb24' : 'rgba'] : [])]);
        const plan = encoder ? editorialSegments
          ? await planEditorialMp4Segments(input, record.totalFrames, route, encoder, signal,
            this.visualIntermediate.subtitleEnvironment, audioMixPlan, videoSupply)
          : webmSegments
          ? await planIndependentWebmSegments(input, frameSchedule(), record.totalFrames, route, encoder, shots, signal,
            this.visualIntermediate.subtitleEnvironment) : mixedSegments
          ? await planMixedMp4Segments(input, frameSchedule(), record.totalFrames, route, encoder, shots, signal,
            this.visualIntermediate.subtitleEnvironment)
          : await planIndependentMp4Segments(input, frameSchedule(), record.totalFrames, route, encoder, shotPayload, shots, signal,
            this.visualIntermediate.subtitleEnvironment, !idle && shotPayload === 'rgba' && reuse
              ? (id, time, rangeKey, drawingKey) => reuse.planPose(id, time, shortRange ? rangeKey : drawingKey)
              : undefined)
          : undefined;
        if (plan) {
          attemptedWebmSegments = webmSegments;
          preserveAuthorRaster = editorialRaw;
          const ordinaryAttempt = rgbaAttemptId;
          if (!raw) rgbaAttemptId = undefined;
          rgb24 = packed;
          visualReuse = reuse;
          try {
            if (!idle && shotPayload === 'rgba') visualReuse?.applyPlan(rangeOwner, rangeFrames);
            const schedule = segmentSchedule(plan, frameSchedule, idle, active.idleHints, active.idlePredictionLimit);
            const webm = webmSegments ? independentWebmAdapter({
              encodePngStream: adapter.encodePngStream!.bind(adapter),
              inspectIndependentWebm: adapter.inspectIndependentWebm!.bind(adapter),
              joinIndependentWebmSegments: adapter.joinIndependentWebmSegments!.bind(adapter),
            }, schedule.layout, silentVideoPath) : undefined;
            const sealedSegments: RetainedIdleSegment[] = [];
            if (idle) active.idleProgress?.(record.completedFrames, record.totalFrames, undefined, undefined, []);
            const result = await runIndependentMp4({
              ...(idle && { retainedIdleSegment: (range: RetainedIdleSegment) => {
                sealedSegments.push(range);
                active.idleProgress?.(record.completedFrames, record.totalFrames, undefined, undefined, [...sealedSegments]);
              } }),
              verifiedSlot: recordSlots(schedule.predictions, Boolean(webm)),
              drawingWorkers: shortDelivery ? undefined : () => record.drawing?.workers ?? 1,
              ...(webm ? { container: 'webm' as const } : { verifiedSegments: this.verifiedSegments }),
              ...(this.previousSegmentReceipt?.owner === owner && { previousEvidence: this.previousSegmentReceipt.evidence }),
              layout: schedule.layout, directory: jobDirectory, outputPath: silentVideoPath, idle,
              cacheRoot: path.dirname(this.visualIntermediate.checkpointDirectory), cacheOwner: owner, cachePlan,
              profile: { width: settings.width, height: settings.height, fps: settings.fps, quality, videoBitrateKbps, ...encoding },
              adapter: webm?.adapter ?? {
                encodeIndependentMp4Segment: adapter.encodeIndependentMp4Segment!.bind(adapter),
                inspectIndependentMp4: adapter.inspectIndependentMp4!.bind(adapter),
                joinIndependentMp4Segments: adapter.joinIndependentMp4Segments!.bind(adapter),
              },
              fs: this.fileSystem, signal, render: io => renderAttempt(encoding.yuv420p ? {
                ...io,
                // Keep visual reuse in RGBA and convert only on a cache miss.
                // The backpressured writer owns the output until drained.
                write: (index, bytes) => {
                  if (bytes instanceof RgbParts || bytes.byteLength !== rgbaFrameBytes) throw new Error('Expected RGBA frame.');
                  return io.write(index, convertRgbaToI420(bytes, settings.width, settings.height));
                },
              } : io, schedule.frames),
              verifyRoute: () => Boolean(this.visualIntermediate?.active) && rendererPath === this.renderer.visualCacheIdentity &&
                (!editorialSegments || !videoSupply?.getDiagnostics().length),
            });
            const first = schedule.layout[0];
            if (webm) {
              const frames = webm.joinedFrames();
              if (!frames) throw new Error('Independent WebM assembled picture proof missing.');
              verifiedWebmPicture = { frames, keyFrames: schedule.layout.map(chunk => chunk.from).sort((a, b) => a - b) };
            } else closedStarts = schedule.layout.map(chunk => chunk.from).sort((a, b) => a - b);
            if (idle && first?.shotId) firstSegment = { shotId: first.shotId, timeMs: first.localStartMs ?? 0 };
            const names = new Map(shots.map(shot => [shot.id, shot.name]));
            segmented = { ...result.renderResult, encodedSegmentsReused: result.encodedSegmentsReused,
              encodedFramesReused: result.encodedFramesReused, repeatedSegmentFrames: result.repeatedSegmentFrames,
              segmentEvidence: { ...result.segmentEvidence, segments: result.segmentEvidence.segments.map(row => {
                const shotName = row.shotId && names.get(row.shotId);
                return shotName ? { ...row, shotName } : row;
              }) },
              segmentRedrawReasons: result.segmentRedrawReasons, segmentRecoveryRanges: result.segmentRecoveryRanges.map(range => {
                const shotName = range.shotId && names.get(range.shotId);
                return shotName ? { ...range, shotName } : range;
              }) };
            mark('independentSegmentsMs');
          } catch (error) {
            this.throwIfCancelled(active);
            await assertOutputTargetUnchanged();
            this.throwIfCancelled(active);
            if (idle) active.idleProgress?.(0, record.totalFrames, undefined, undefined, []);
            record.completedFrames = 0;
            discardAttempt('segments');
            mark('rejectedSegmentsMs');
            rgb24 = false;
            rgbaAttemptId = ordinaryAttempt ? randomUUID() : undefined;
            visualReuse = createVisualReuse();
            checkpoint = await openCheckpoint();
            renderPathStable = true;
            if (!webmSegments && error instanceof IndependentMp4Error) {
              record.diagnostics = [...(record.diagnostics ?? []), error.message];
            }
            verifiedWebmPicture = undefined;
            record.deliveryWarnings = [...(record.deliveryWarnings ?? []), webmSegments && error instanceof IndependentMp4Error
              ? error.message + '已用同一冻结工程按原方式导出。' : '独立片段输出不可用，已用同一冻结工程按原方式导出。'];
          }
        }
      }
      if (webmAlpha && record.totalFrames > settings.fps * 2 && !attemptedWebmSegments) {
        record.deliveryWarnings = [...(record.deliveryWarnings ?? []), '透明 WebM 独立片段未通过适用范围核验，按正式整段编码。'];
      }
      startingHelpers?.close();
      startingHelpers = undefined;
      if (!restoredVideo && !segmented && !rendererPrepared) await prepareDrawing();
      if (!restoredVideo && !segmented) visualReuse ??= createVisualReuse();
      if (!restoredVideo && !segmented && !idleFrameResume && idleShotPrefix && checkpoint?.trackOnly && !h264Encoder) {
        idleFrameResume = idleShotPrefix;
        checkpoint = await openCheckpoint();
      }
      if (!restoredVideo && !segmented && (useRawVideo || (exportScope && !gif && adapter.encodePngStream))) {
        const inlet = new PassThrough({ highWaterMark: 64 * 1024 });
        pipe = inlet;
        inlet.on('error', () => {});
        const encodeRequest = {
          outputPath: silentVideoPath, fps: settings.fps, frameCount: record.totalFrames,
          quality, videoBitrateKbps,
        };
        const encoding = useRawVideo
          ? adapter.encodeRawVideoStream!({ ...encodeRequest, width: settings.width, height: settings.height,
              ...(h264Encoder ? { h264Encoder } : {}) }, inlet, active.controller.signal)
          : adapter.encodePngStream!({ ...encodeRequest, ...(webmAlpha ? { webmAlpha: true } : {}) }, inlet, active.controller.signal);
        pipeCompletion = encoding.catch(error => {
          pipeError = error;
          inlet.destroy(error instanceof Error ? error : new Error(String(error)));
        });
      }


      let render: FrameExportMetrics;
      let silentHardwareProbe: VideoProbeResult | undefined;
      if (segmented) {
        render = segmented;
      } else if (restoredVideo) {
        const memory = process.memoryUsage();
        render = { reusedEncodedVideo: true, peakPendingWrites: 0, totalBytes: 0, elapsedMs: 0, memory: {
          heapUsedStart: memory.heapUsed, heapUsedPeak: memory.heapUsed, heapUsedEnd: memory.heapUsed,
          rssStart: memory.rss, rssPeak: memory.rss, rssEnd: memory.rss,
        } };
      } else {
        try {
          render = await renderAttempt();
          mark('renderAndStreamMs');
          this.throwIfCancelled(active);
          record.phase = 'encoding';
          this.emit(record);
          if (pipe) {
            pipe.end();
            await pipeCompletion;
            if (pipeError) throw pipeError;
            mark('encoderTailMs');
            if (h264Encoder) {
              if (publishesPicture) {
                silentHardwareProbe = await probeDelivery(silentVideoPath);
              } else {
                const hardwareProbe = await adapter.probeVideo(silentVideoPath, signal);
                this.assertFormalProbeMatches(hardwareProbe, settings, record.totalFrames, null);
                mark('hardwareVerificationMs');
              }
            }
          }
        } catch (error) {
          if ((!rgbaAttemptId && !pipeError) || videoSupply || active.controller.signal.aborted) throw error;
          // Never mix frame representations. No formal output has been committed.
          // Stop the encoder and discard its staging before retrying frozen content.
          pipe?.destroy(error instanceof Error ? error : new Error(String(error)));
          await pipeCompletion;
          await this.fileSystem.cleanupFinalOutputStaging(silentVideoPath);
          await assertOutputTargetUnchanged();
          this.throwIfCancelled(active);
          const rawFailed = rgbaAttemptId !== undefined;
          if (rawFailed) {
            // Old renderer replies cannot be accepted under the next attempt.
            this.renderer.releaseJob?.(active.jobId);
            rendererPrepared = false;
            await this.renderer.prepareJob?.('formal');
            rendererPrepared = true;
            this.throwIfCancelled(active);
          }
          rgbaAttemptId = undefined;
          visualReuse = createVisualReuse();
          checkpoint = await openCheckpoint();
          renderPathStable = true;
          pipe = undefined;
          pipeCompletion = undefined;
          record.completedFrames = 0;
          discardAttempt(h264Encoder ? 'hardware' : rawFailed ? 'rgba' : 'png-stream');
          mark('rejectedAttemptAndCleanupMs');
          record.deliveryWarnings = [...(record.deliveryWarnings ?? []), h264Encoder
            ? '硬件 H.264 尝试失败，已按同一冻结输入重新用软件编码。' : rawFailed
            ? 'RGBA 视频流不可用，已重新用兼容 PNG 帧序列输出。'
            : '流式编码不可用，已重新用兼容帧序列输出。'];
          render = await renderAttempt();
          mark('renderAndStreamMs');
          record.phase = 'encoding';
          this.emit(record);
        }
      }
      // No remaining branch can restart capture. A short observation can
      // now lease the same renderer while the independent media work settles.
      const encodedToRetain = segmented && !shotPayload && !usedDirectBatch ? undefined : getEncodedCheckpoint();
      if (rendererPrepared) this.renderer.releaseJob?.(active.jobId, usedDirectBatch && !idle);
      rendererPrepared = false;
      active.frameRendererReleased = true;
      this.notifyRendererAvailable();
      if (!restoredVideo && !segmented && !pipe) {
        await adapter.encodePngSequence(
          { framesDirectory: jobDirectory, outputPath: silentVideoPath, fps: settings.fps,
            ...(gif ? { gifLoop: gif.loop } : {}),
            ...(quality ? { quality } : {}), ...(videoBitrateKbps ? { videoBitrateKbps } : {}),
            ...(webmAlpha ? { webmAlpha: true } : {}), overwrite: false },
          active.controller.signal,
          ...(gif && input.candidate.actorDelivery ? [gif.width * gif.height] : []),
        );
      }
      this.throwIfCancelled(active);

      if (!restoredVideo) {
        if (!segmented && !pipe) mark('encodeMs');
        if (!publishesPicture && encodedToRetain && this.visualIntermediate?.active && cachePlan?.writable !== false) {
          // The closed silent track is read-only. Keep its private backup
          // alongside mux/probe, and drain it before removing staging files.
          const start = performance.now();
          retainingPicture = encodedToRetain.retain(silentVideoPath, signal, false, cachePlan?.trackWriteBytes)
            .finally(() => { intervals.retainPictureMs = Math.round(performance.now() - start); });
          if (idle) await retainingPicture;
        }
        this.throwIfCancelled(active);
      }
      if (idle) {
        // Only derived files under Main's cache survive. No audio mux, publish,
        // approval token consumption, or claim that a deliverable was created.
        const ready = restoredVideo || await encodedToRetain?.available();
        await this.cleanupDirectory(record, jobDirectory);
        this.throwIfCancelled(active);
        await visualReuse?.publish();
        return { status: ready ? 'ready' : 'partial', ...(firstSegment && { firstSegment }),
          totalFrames: record.totalFrames, renderedFrames, encoderInputFrames,
          encodedReuseFrames: restoredVideo ? record.totalFrames : render.encodedFramesReused ?? 0,
          elapsedMs: Math.round(performance.now() - startedAt) };
      }
      // Both the soundtrack and the final mux use the same private slot.
      // Preserve the last short cut once, just before either can replace it.
      const last = this.lastMp4;
      if (!restoredEdition && shortKey && last?.shortKey && last.edition && last.shortKey !== shortKey) {
        const prior = await currentEdition()?.displaced(last.edition, shortBudget);
        if (prior && this.publishedVisuals.rememberEdition(prior.bytes)) {
          this.previousMp4 = { ...last, expiresAt: prior.expiresAt };
        }
      }
      const deliveryPath = finalOutputStagingPath;
      let retainedDuringProbe = false;
      const verifyRemix = async () => {
        // Independently closed direct segments use the same private copy.
        // Commit its marker only once this delivery's probe approves it.
        const slot = (checkedSilentPicture || (usedDirectBatch && closedStarts)) && currentEdition();
        const start = performance.now();
        const check = probeDelivery(deliveryPath);
        if (!slot) return check;
        const [verified] = await Promise.allSettled([
          check, slot.retain(deliveryPath, signal, check.then(() => true, () => false)),
        ]);
        if (verified.status === 'rejected') throw verified.reason;
        mark('retainEditionWaitMs');
        retainedDuringProbe = true;
        intervals.probeAndRetainEditionMs = Math.round(performance.now() - start);
        return verified.value;
      };
      if (audioMixPlan && !restoredEdition) {
        record.phase = 'muxing';
        this.emit(record);
        if (hasSoundtrack && adapter.attachVerifiedSoundtrack && currentEdition()) {
          try {
            await measure('muxMs', () => adapter.attachVerifiedSoundtrack!(silentVideoPath, soundtrackSource, deliveryPath, signal));
            intervals.attachSoundtrackMs = intervals.muxMs!;
            restoredProbe = await verifyRemix();
            reusedSoundtrack = true;
          } catch (error) {
            this.throwIfCancelled(active);
            if (error === pictureMismatch) throw error;
            await this.fileSystem.cleanupFinalOutputStaging(finalOutputStagingPath);
            fallbacks.push('soundtrack');
          }
        }
        if (!reusedSoundtrack) {
          if (hasSoundtrack) await stageDeferredAudio();
          const waitStarted = performance.now();
          let preparedSoundtrack = await mixing;
          if (mixing) intervals.waitForSoundtrackMs = Math.round(performance.now() - waitStarted);
          this.throwIfCancelled(active);
          if (mixing && !preparedSoundtrack) fallbacks.push('independent-soundtrack');
          if (preparedSoundtrack && adapter.attachVerifiedSoundtrack) {
            // A packaging failure leaves the verified mix and picture in their
            // private cache locations. No user output is touched before final probe.
            const soundtrack = preparedSoundtrack;
            await currentEdition()?.retainSoundtrack(soundtrack, signal);
            this.throwIfCancelled(active);
            await measure('muxMs', () => adapter.attachVerifiedSoundtrack!(silentVideoPath, soundtrack, deliveryPath, signal));
            try {
              restoredProbe = await verifyRemix();
            } catch (error) {
              this.throwIfCancelled(active);
              if (error === pictureMismatch) throw error;
              await this.fileSystem.cleanupFinalOutputStaging(finalOutputStagingPath);
              preparedSoundtrack = undefined;
              fallbacks.push('independent-soundtrack');
            }
          }
          if (!preparedSoundtrack) {
            await measure('muxMs', () => adapter.muxAudioMix!({
              videoPath: silentVideoPath, audioMixPlan, outputPath: deliveryPath, overwrite: false,
            }, signal, preparedProbes, soundTiming), 'audio-composition');
          }
        }
        this.throwIfCancelled(active);
      }
      record.phase = 'probing';
      this.emit(record);
      const probe = restoredProbe ?? (!audioMixPlan ? silentHardwareProbe : undefined) ?? await probeDelivery(deliveryPath);
      if (verifiedWebmPicture && audioMixPlan) {
        const afterMux = await adapter.inspectIndependentWebm!(deliveryPath, {
          width: settings.width, height: settings.height, frameCount: record.totalFrames, fps: settings.fps,
          keyFrames: verifiedWebmPicture.keyFrames, mixed: true,
        }, signal);
        if (!sameWebmFrames(verifiedWebmPicture.frames, afterMux.frames)) throw Error('透明 WebM 混音封装后画面或透明序列不一致，未发布。');
      }
      this.throwIfCancelled(active);
      if (!restoredEdition && !retainedDuringProbe && currentEdition()) {
        await edition?.retain(finalOutputStagingPath, signal);
        mark('retainEditionMs');
      }
      const decoded = inspectedEdition && edition?.verifiedDigest && await probeIdentity() === inspectedEdition.tool
        ? { tool: inspectedEdition.tool, probe: structuredClone(probe), packets: inspectedEdition.packets } : undefined;
      if (publishesPicture && !restoredVideo && this.visualIntermediate?.active && cachePlan?.writable !== false) {
        await encodedToRetain?.retain(silentVideoPath, signal, true, cachePlan?.trackWriteBytes);
      }

      if (retainingPicture) await retainingPicture;
      if (record.outputDirectory) await this.cleanupDirectory(record, record.outputDirectory);
      this.throwIfCancelled(active);
      record.phase = 'committing';
      active.acceptsCancellation = false;
      this.emit(record);
      await assertOutputTargetUnchanged();
      const stagedIdentity = await deliveryIdentity(finalOutputStagingPath);
      if (checkedDeliveryVersion && stagedIdentity !== checkedDeliveryVersion) throw pictureMismatch;
      if (canReplace && targetIdentity) {
        const warning = await this.fileSystem.commitFormalOutputReplacement!(
          finalOutputStagingPath, resolvedOutputPath, targetIdentity,
        );
        if (warning) record.deliveryWarnings = [...(record.deliveryWarnings ?? []), warning];
      } else {
        await this.fileSystem.commitFormalOutputNoReplace(finalOutputStagingPath, resolvedOutputPath);
      }
      finalOutputStagingPath = null;
      const publishedIdentity = await deliveryIdentity(resolvedOutputPath);
      // Linking/unlinking changes ctime. All other pinned metadata must match
      // the actual staged movie before we can identify the published bytes.
      if (stagedIdentity && publishedIdentity &&
          stagedIdentity.split(':').slice(0, 4).join(':') === publishedIdentity.split(':').slice(0, 4).join(':')) {
        record.publishedFileIdentity = publishedIdentity;
      }
      // A cold restore can be our first real decode in this session. Learn
      // only from the same file after publication. A cache hit alone must
      // never displace the current cut when switching back to a prior one.
      const verified = record.publishedFileIdentity && stagedIdentity === inspectedEdition?.file ? decoded : undefined;
      if ((!restoredEdition || verified) && probe.codecName === 'h264' && probe.frameCount === record.totalFrames) {
        if (inspectedSegments) {
          const keys = segmentDecodeKeys(inspectedSegments);
          if (record.publishedFileIdentity && inspectedEdition && stagedIdentity === inspectedEdition.file &&
              (verified || await probeIdentity() === inspectedEdition.tool)) {
            const tool = inspectedEdition.tool;
            this.lastDecodedSegments = { owner, tool, keys };
            if (keys && cachePlan?.writable && this.productionCache && this.pictureProtection && this.visualIntermediate?.active) {
              await segmentReceipt(owner, tool, this.pictureProtection, this.productionCache).save(keys).catch(() => undefined);
            }
          }
        }
        this.lastMp4 = { frames: probe.frameCount, edition: edition?.verifiedDigest, verified, shortKey: edition ? shortKey : undefined,
          picture: (restoredVideo ? retainedTrack : encodedToRetain)?.verifiedDigest };
        const rows = inspectedSegments?.rows ?? verified?.packets;
        if (verified && protection && rows && currentEdition()) {
          if (!restoredVideo && encodedToRetain?.verifiedDigest) {
            await encodedToRetain.rememberPublishedPicture(protection, verified.tool, rows);
          }
          if (edition?.verifiedDigest) {
            await edition.rememberPublishedPicture(protection, verified.tool, rows);
          }
        }
      }
      mark('cleanupAndPublishMs');
      const publishedMs = Math.round(performance.now() - startedAt);
      const publishedAt = new Date().toISOString();
      await visualReuse?.publish();
      this.rememberRange(restoredVideo ? rangeFrames : segmented ? visualReuse?.rangeFrames() : undefined);
      const elapsedMs = Math.round(performance.now() - startedAt);
      const route = restoredEdition ? 'edition' : restoredVideo ? 'track' : segmented ? 'segments' : pipe ? 'pipe' : 'sequence';
      const rawProbe = probe.raw as { streams?: Array<{ codec_type?: unknown; bit_rate?: unknown }> } | null | undefined;
      const outputRate = Number(Array.isArray(rawProbe?.streams) ? rawProbe.streams.find(stream => stream?.codec_type === 'video')?.bit_rate : undefined) / 1000;
      const newHardware = Boolean(!restoredVideo && !segmented && pipe && rgbaAttemptId && h264Encoder);
      const encodedReuseFrames = restoredVideo ? record.totalFrames : render.encodedFramesReused ?? 0;
      const executionWork: ExportExecutionWork = {
        encoder: restoredVideo || (encoderInputFrames === 0 && encodedReuseFrames > 0)
          ? 'reused' : newHardware ? 'hardware' : encodedReuseFrames > 0 ? 'software-and-reuse' : 'software',
        ...(newHardware && h264Encoder && { deviceEncoder: h264Encoder }),
        ...(Number.isFinite(outputRate) && outputRate > 0 && { outputAverageVideoBitrateKbps: outputRate }),
        hardwareEvaluation: process.platform !== 'win32' ? 'platform-unavailable'
          : !hardwarePreference ? 'not-requested'
          : newHardware ? 'decoded-device-output'
          : fallbacks.includes('hardware') ? 'attempt-failed'
          : !mayProbeHardware || restoredVideo || segmented ? 'not-applicable'
          : !h264Encoder ? 'probe-rejected' : 'not-applicable',
        ...(ffmpegProcessSamples && { ffmpegProcessSamples }),
        ...(!restoredVideo && { renderPressure: {
          peakPendingWrites: render.peakPendingWrites,
          mainMemory: { ...render.memory,
            heapUsedPeak: Math.max(render.memory.heapUsedStart, render.memory.heapUsedPeak, render.memory.heapUsedEnd),
            rssPeak: Math.max(render.memory.rssStart, render.memory.rssPeak, render.memory.rssEnd),
          },
        } }),
        foregroundYield,
      };
      record.exportStats = {
        executionWork,
        ...(audioMixPlan && { soundtrack: reusedSoundtrack ? 'reused' as const : 'mixed' as const }),
        avMux: restoredEdition ? 'unchanged-edition' : audioMixPlan ? 'performed' : 'not-needed',
        ...(render.encodedSegmentsReused !== undefined && { encodedSegmentsReused: render.encodedSegmentsReused }),
        ...(render.segmentRedrawReasons && { segmentRedrawReasons: render.segmentRedrawReasons }),
        ...(render.segmentRecoveryRanges && { segmentRecoveryRanges: render.segmentRecoveryRanges }),
        ...(render.segmentEvidence && { segmentEvidence: { ...render.segmentEvidence,
          ...(Number.isFinite(outputRate) && outputRate > 0 && { outputAverageVideoBitrateKbps: outputRate }) } }),
        elapsedMs, intervals, publishedMs,
        deliveryTiming: summarizeExportDeliveryTiming(input.candidate.preparationTiming, publishedAt, new Date().toISOString()),
        ...(render.captureWork ? { captureWork: render.captureWork } : renderedFrames === 0 ? { captureWork: { acceptedCaptures: 0, stages: {} } } : {}), route, checkpoint: checkpoint?.trackOnly ? 'track-only' : checkpointStatus, fallbacks,
        ...(render.timing && { frameWork: render.timing }),
        renderedFrames, discardedCaptures, encoderInputFrames, encoderInputBytes: render.totalBytes,
        // Parallel WebM supplies only an aggregate paint count. Do not
        // publish the initialized zero map (or any partially attributed draw).
        ...(renderedByShot && [...renderedByShot.values()].reduce((sum, count) => sum + count, 0) === renderedFrames &&
          { renderedByShot: Object.fromEntries(renderedByShot) }),
        visualReuseFrames: render.reusedVisualFrames ?? 0, checkpointFrames: render.resumedFrames ?? 0,
        ...(render.rasterDecisions && { rasterDecisions: render.rasterDecisions }),
        encodedReuseFrames,
        repeatedSegmentFrames: render.repeatedSegmentFrames ?? 0,
      };
      if (route === 'segments') {
        for (const event of foregroundPredictionReads) this.onIdlePrediction?.(event);
      }
      if (record.exportStats.segmentEvidence && route === 'segments') {
        this.previousSegmentReceipt = { owner, evidence: structuredClone(record.exportStats.segmentEvidence) };
      }
      if (trace) console.info('PANDA_STAGE_O1_EXPORT ' + JSON.stringify({
        jobId: active.jobId, attemptId: record.attemptId, snapshotId: record.snapshotId,
        framePayload: rgbaAttemptId ? 'rgba8' : 'png', hardwareEncoder: rgbaAttemptId ? h264Encoder : undefined,
        sink: route, width: settings.width, height: settings.height, fps: settings.fps,
        frameCount: record.totalFrames, payloadBytes: render.totalBytes,
        elapsedMs, intervals, render, exportStats: record.exportStats,
      }));
      this.completedOutputPaths.set(active.jobId, resolvedOutputPath);
      record.status = 'completed';
      record.phase = 'finished';
      this.emit(record);
      return {
        ...record,
        status: 'completed',
        phase: 'finished',
        outputDirectory: null,
        projectDirectory: input.candidate.projectRoot,
        outputPath: resolvedOutputPath,
        probe,
        elapsedMs: Math.round(performance.now() - startedAt),
        render,
      };
    } catch (error) {
      stopMixing.abort();
      pipe?.destroy(error instanceof Error ? error : new Error(String(error)));
      await Promise.all([pipeCompletion, mixing, retainingPicture]);
      if (error instanceof ExportReplacementRecoveryError) record.recoveryPath = error.recoveryPath;
      let failure = error;
      if (finalOutputStagingPath) {
        try {
          await this.fileSystem.cleanupFinalOutputStaging(
            finalOutputStagingPath,
          );
        } catch (cleanupError) {
          failure = new ExportCleanupError(
            'final-output-staging',
            `Final output staging cleanup failed: ${this.errorMessage(cleanupError)}`,
            error,
            { cause: new AggregateError([error, cleanupError]) },
          );
        }
      }
      throw await this.finishFailedJob(
        active,
        record,
        record.outputDirectory,
        failure,
      );
    } finally {
      try {
        startingHelpers?.close();
        if (rendererPrepared) this.renderer.releaseJob?.(active.jobId);
      } finally {
        this.clearActiveJob(active);
      }
    }
  }

  private assertFormalProbeMatches(
    probe: VideoProbeResult,
    settings: ExportRenderSettings,
    frameCount: number,
    audioMixPlan: ExportAudioMixPlan | null,
  ): void {
    const failures: string[] = [];
    const { fps, width, height } = settings;
    const profile = 'videoCodec' in settings ? settings : freezeMp4OutputProfile();
    const isGif = profile.format === 'gif';
    if (probe.codecName !== profile.videoCodec) failures.push('codec');
    const alpha = 'transparent' in profile && profile.format === 'webm' && profile.transparent;
    if (probe.pixelFormat !== (isGif ? 'bgra' : 'yuv420p') && !(alpha && probe.pixelFormat === 'yuva420p')) failures.push('pixel format');
    if (probe.width !== width || probe.height !== height) {
      failures.push('frame size');
    }
    // GIF's centisecond timestamps produce alternating frame delays and an approximate average rate.
    if (!isGif && (!Number.isFinite(probe.fps) || Math.abs(probe.fps - fps) > 0.001)) {
      failures.push('frame rate');
    }
    if (probe.frameCount !== frameCount) failures.push('frame count');
    if (audioMixPlan) {
      if (!probe.hasAudio) failures.push('audio stream missing');
      if (probe.audioStreamCount !== 1) failures.push('audio stream count');
      if (probe.audioCodecName !== profile.audioCodec) failures.push('audio codec');
      if (probe.audioSampleRate !== 48_000) failures.push('audio sample rate');
      if (!probe.audioChannels || probe.audioChannels <= 0) {
        failures.push('audio channels');
      }
      if (profile.format === 'webm') {
        // Opus decoder preroll can place the first audio timestamp just before the video.
        const startDifference = (probe.videoStartSeconds ?? Number.NaN) - (probe.audioStartSeconds ?? Number.NaN);
        if (!Number.isFinite(startDifference) || Math.abs(startDifference) > 0.025) {
          failures.push('audio/video start alignment');
        }
      }
      const expectedAudioDurationSeconds = audioMixPlan.durationMs / 1_000;
      if (
        !Number.isFinite(probe.audioDurationSeconds) ||
        Math.abs(
          (probe.audioDurationSeconds ?? Number.NaN) -
            expectedAudioDurationSeconds,
        ) > 0.08
      ) {
        failures.push('audio duration');
      }
    } else if (probe.hasAudio || probe.audioStreamCount !== 0) {
      failures.push('unexpected audio stream');
    }
    const expectedDurationSeconds = frameCount / fps;
    if (
      !Number.isFinite(probe.durationSeconds) ||
      Math.abs(probe.durationSeconds - expectedDurationSeconds) > (isGif ? 0.011 : 0.08)
    ) {
      failures.push('duration');
    }
    if (failures.length > 0) {
      throw new Error('Formal ' + profile.format.toUpperCase() + ' verification failed: ' + failures.join(', '));
    }
  }

  /** Make a temporary audition soundtrack using the exact formal mix plan. */
  async renderObservationSoundtrack(input: FrozenExportInput, outputPath: string, signal: AbortSignal,
    onStage?: (stage: 'sourcePreparationMs' | 'mixMs', elapsedMs: number) => void): Promise<boolean> {
    if (!this.mediaAdapter?.renderObservationSoundtrack) throw new Error('当前媒体工具无法输出排练同期声。');
    const directory = await this.fileSystem.createJobDirectory(randomUUID());
    try {
      const preparedAt = performance.now();
      const preparedProbes = new Map<string, PreparedMixProbe>();
      const plan = await this.prepareFormalAudioMixPlan(input, directory, this.mediaAdapter, signal, undefined, undefined, preparedProbes);
      onStage?.('sourcePreparationMs', Math.round(performance.now() - preparedAt));
      if (!plan) return false;
      const mixingAt = performance.now();
      await this.mediaAdapter.renderObservationSoundtrack(plan, outputPath, signal, preparedProbes);
      onStage?.('mixMs', Math.round(performance.now() - mixingAt));
      return true;
    } finally {
      await this.fileSystem.cleanupJobDirectory(directory);
    }
  }

  async renderSeriesAudio(input: FrozenExportInput, outputPath: string, bus: SeriesAudioBus, signal: AbortSignal,
    publishing: () => void): Promise<{ outputPath: string; media: SeriesAudioFile }> {
    const adapter = this.mediaAdapter;
    if (input.candidate.mediaScope !== 'audio-only' || input.candidate.audioBus !== bus) throw new Error('缺少正式的音频冻结稿。');
    if (!adapter?.renderAlignedSoundtrack || !adapter.probeAudioFile || path.extname(outputPath).toLowerCase() !== '.wav')
      throw new Error('当前媒体工具不支持可核对的本机 WAV 分轨。');
    const destination = await this.fileSystem.prepareFinalOutput(outputPath, false);
    const nonce = randomUUID();
    const staging = this.fileSystem.createFinalOutputStagingPath(nonce, destination).replace(/\.mp4$/iu, '.wav');
    const directory = await this.fileSystem.createJobDirectory(nonce);
    try {
      const project = input.candidate.project;
      const selection = input.candidate.scope ? resolveExportScope(project, input.candidate.scope) : undefined;
      const durationMs = selection?.durationMs ?? projectDurationMs(project);
      const preparedProbes = new Map<string, PreparedMixProbe>();
      const plan = await this.prepareFormalAudioMixPlan(input, directory, adapter, signal, bus, undefined, preparedProbes) ??
        { durationMs, clips: [], preserveSilentTail: true };
      signal.throwIfAborted();
      await adapter.renderAlignedSoundtrack(plan, staging, signal, preparedProbes);
      const probe = await adapter.probeAudioFile(staging, signal);
      if (probe.codecName !== 'pcm_s16le' || probe.sampleRate !== 48000 || probe.channels !== 2 ||
        !Number.isFinite(probe.durationSeconds) || Math.round(probe.durationSeconds * 48000) !== durationMs * 48)
        throw new Error('分轨的实际采样规格或时长不符合保存版。');
      signal.throwIfAborted();
      publishing();
      await this.fileSystem.commitFormalOutputNoReplace(staging, destination);
      return { outputPath: destination, media: { bus, originMs: selection?.startMs ?? 0, durationMs, sampleRate: 48000, channels: 2,
        codec: 'pcm_s16le', silence: !plan.clips.length } };
    } finally {
      await this.fileSystem.cleanupFinalOutputStaging(staging);
      await this.fileSystem.cleanupJobDirectory(directory);
    }
  }

  private async prepareFormalAudioMixPlan(
    input: FrozenExportInput,
    jobDirectory: string,
    adapter: FullProbeMediaAdapter,
    signal: AbortSignal,
    stem?: SeriesAudioBus,
    deferred?: { ensureDirectory(): Promise<string>; sources: Map<string, FrozenExportInput['media'][number]> },
    preparedProbes?: Map<string, PreparedMixProbe>,
  ): Promise<ExportAudioMixPlan | null> {
    const project = input.candidate.project;
    const range = input.candidate.scope ? resolveExportScope(project, input.candidate.scope) : null;
    const durationMs = range?.durationMs ?? projectDurationMs(project);
    const selectionStart = range?.startMs ?? 0;
    const voices = selectEditorialAudioBus(selectExportAudioGroups(project, range ?? undefined), stem, input.candidate.mutedRoles);
    if (!voices.some(group => group.clips.length > 0)) return null;
    if (!adapter.probeAudioFile || !adapter.muxAudioMix) {
      throw new Error('Formal export requires audio preflight and mixing.');
    }

    const frozenAudio = new Map(
      input.media
        .filter((entry) => entry.kind === 'audio')
        .map((entry) => [entry.assetId, entry]),
    );
    const sourcePaths = new Map<string, string>();
    const sourceDurationSeconds = new Map<string, number>();
    const mappedClips: Array<{
      shotStartMs: number;
      clip: EditorialMixClip;
    }> = [];
    for (const span of voices) {
      const shotStartMs = span.startMs;
      if (!Number.isSafeInteger(span.endMs)) {
        throw new Error('Formal export Project duration exceeds the safe range.');
      }
      for (const clip of span.clips) {
        signal.throwIfAborted();
        if (
          !Number.isSafeInteger(clip.startMs) ||
          !Number.isSafeInteger(clip.endMs) ||
          !Number.isSafeInteger(clip.offsetMs) ||
          clip.startMs < 0 ||
          clip.offsetMs < 0 ||
          clip.startMs >= clip.endMs ||
          clip.endMs > span.endMs - span.startMs
        ) {
          throw new Error(`Audio clip ${clip.id} has an invalid Shot range.`);
        }
        const asset = project.assets.find(
          (candidate) => candidate.id === clip.assetId,
        );
        const media = frozenAudio.get(clip.assetId);
        if (!asset || asset.kind !== 'audio' || !media) {
          throw new Error(`Audio clip ${clip.id} has no frozen audio asset.`);
        }
        if (!sourcePaths.has(clip.assetId)) {
          const extension =
            media.mimeType === 'audio/mpeg'
              ? '.mp3'
              : media.mimeType === 'audio/wav'
                ? '.wav'
                : null;
          if (!extension) {
            throw new Error(`Audio asset ${asset.id} has an unsupported format.`);
          }
          const name = `audio-${asset.id}${extension}`;
          const bytes = await readFrozenMediaBytes(media);
          signal.throwIfAborted();
          // Same two-chunk PCM rule as probeAudioFile('mix'). Keep the
          // verified reader, not the audio body, until a cache miss.
          const pcm = deferred && !media.bytes && extension === '.wav' ? readCanonicalPcm16(bytes, bytes.byteLength) : undefined;
          if (pcm && deferred) deferred.sources.set(name, media);
          else await deferred?.ensureDirectory();
          const sourcePath = pcm ? path.join(jobDirectory, name) :
            await this.fileSystem.writeFrozenAudio(jobDirectory, name, bytes);
          signal.throwIfAborted();
          const stamp = !pcm && preparedProbes ? await frozenMixFileStamp(sourcePath) : undefined;
          const fileProbe = pcm ? undefined : await adapter.probeAudioFile(sourcePath, signal, 'mix');
          const probe = pcm ?? fileProbe;
          if (!probe) throw new Error('Frozen audio has no media metadata.');
          if (fileProbe && stamp && preparedProbes) {
            if (await frozenMixFileStamp(sourcePath) !== stamp) {
              throw new Error('Frozen audio staging changed during preflight.');
            }
            const sha256 = input.candidate.mediaManifest.find(entry => entry.assetId === media.assetId)?.sha256;
            preparedProbes.set(path.resolve(sourcePath), { stamp, probe: fileProbe, sha256 });
          }
          signal.throwIfAborted();
          if (
            !Number.isFinite(probe.durationSeconds) ||
            probe.durationSeconds <= 0 ||
            !Number.isInteger(probe.channels) ||
            probe.channels <= 0
          ) {
            throw new Error(`Audio asset ${asset.id} has invalid media metadata.`);
          }
          sourcePaths.set(clip.assetId, sourcePath);
          // Compare in probe units. 1.009 * 1000 is slightly less than 1009.
          sourceDurationSeconds.set(clip.assetId, probe.durationSeconds);
        }
        const requestedSourceEndMs =
          clip.sourceEndMs ?? clip.offsetMs + (clip.endMs - clip.startMs);
        if (
          !Number.isSafeInteger(requestedSourceEndMs) ||
          requestedSourceEndMs / 1_000 > (sourceDurationSeconds.get(clip.assetId) ?? 0)
        ) {
          throw new Error(
            `Audio clip ${clip.id} exceeds the frozen source duration.`,
          );
        }
        mappedClips.push({ shotStartMs, clip });
      }
    }

    if (mappedClips.length === 0) return null;
    return buildFormalExportAudioMixPlan(
      durationMs,
      mappedClips.map(({ shotStartMs: prefixMs, clip }) => {
        const sourcePath = sourcePaths.get(clip.assetId);
        const startMs = prefixMs + clip.startMs - selectionStart;
        const endMs = prefixMs + clip.endMs - selectionStart;
        if (!sourcePath || !Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs)) {
          throw new Error(`Audio clip ${clip.id} has no safe Project time mapping.`);
        }
        return {
          clipId: clip.id,
          assetId: clip.assetId,
          role: clip.role,
          sourcePath,
          startMs,
          endMs,
          offsetMs: clip.offsetMs,
          volume: clip.volume,
          ...(clip.gainEnvelope ? { gainEnvelope: rangeGainEnvelope(clip.gainEnvelope,
            prefixMs + clip.startMs, prefixMs + clip.endMs, prefixMs + clip.startMs) } : {}),
          ...(clip.playbackRate ? { playbackRate: clip.playbackRate } : {}),
          ...(clip.preservePitch ? { preservePitch: clip.preservePitch } : {}),
          ...(clip.reverse ? { reverse: clip.reverse } : {}),
          ...(clip.sourceEndMs !== undefined ? { sourceEndMs: clip.sourceEndMs } : {}),
        };
      }),
    );
  }

  private async renderFrames(
    active: ActiveJob,
    record: ExportJobRecord,
    config: { durationMs: number; fps: ExportOutputFps; width?: number; height?: number },
    jobDirectory: string,
    loadProject: (renderer?: FrameRenderer) => Promise<unknown>,
    project?: FrozenExportInput['candidate']['project'],
    schedule?: { frames: Iterable<ProjectFrameScheduleEntry>; totalFrames: number; maxPendingWrites: number;
      skipLoad?: boolean;
      videoSupply?: ExportVideoFrameSupply;
      outputLayerId?: string;
      rgbaAttemptId?: string;
      coalesceFrameUpdates?: boolean;
      beforeCapture?: () => Promise<void> | undefined;
      captureCompleted?: (shotId?: string) => void;
      visualReuse?: ReturnType<typeof prepareFrozenVisualReuse>;
      checkpoint?: () => ExportFrameCheckpoint | undefined;
      trace?: boolean;
      idleFrameResume?: number;
      skipFrame?: (frameIndex: number) => Promise<boolean>;
      needsFrame?: (frameIndex: number) => boolean;
      startingHelpers?: ExportFrameLookahead;
      overlapRangeStartup?: boolean;
      readCanvas?: ExportRenderFrameRequest['readCanvas'];
      startBalanced?: boolean;
      writeParts?: (index: number, bytes: RgbParts) => Promise<void>;
      write: (fileName: string, bytes: Uint8Array, frameIndex: number) => Promise<void> },
    formalVideoSupply?: ExportVideoFrameSupply,
  ): Promise<FrameExportMetrics> {
    const activeVideoSupply = schedule?.videoSupply ?? formalVideoSupply;
    const totalFrames = schedule?.totalFrames ?? formalFrameCount(config.durationMs, config.fps);
    if (schedule?.skipLoad) {
      if (record.completedFrames + totalFrames > record.totalFrames) {
        throw new Error('Export frame schedule exceeded the task record.');
      }
    } else if (totalFrames !== record.totalFrames) {
      throw new Error('Export frame schedule did not match the task record.');
    }
    const startedAt = performance.now();
    const startMemory = process.memoryUsage();
    let heapUsedPeak = startMemory.heapUsed;
    let rssPeak = startMemory.rss;
    let peakPendingWrites = 0;
    let totalBytes = 0;
    let reusedVisualFrames = 0;
    const rasterDecisions: RasterDecisions = {};
    const captureWork: ExportCaptureWork = { acceptedCaptures: 0, stages: {} };
    const decide = (reason: RasterDecision) => { rasterDecisions[reason] = (rasterDecisions[reason] ?? 0) + 1; };
    let resumedFrames = 0;
    const idleJournalFrames = schedule?.idleFrameResume ?? 0;
    const retained = idleJournalFrames ? new Set<number>() : undefined;
    active.idleRetainedFrames = retained ? 0 : undefined;
    const prior = retained && schedule?.checkpoint?.();
    active.idleResume = prior ? { identity: prior.attemptIdentity, limit: prior.storedPrefix(idleJournalFrames) } : undefined;
    let previousStill: { key: string; bytes: Uint8Array } | undefined;
    let writeFailure: Error | null = null;
    const timing = schedule?.trace ? {
      loadMs: 0, mediaSupplyMs: 0, renderRoundTripMs: 0, sinkBackpressureMs: 0, finalDrainMs: 0,
      renderedPayloadBytes: 0,
    } : undefined;
    const pendingWrites = new Set<Promise<void>>();
    let lastFrameUpdate = -Infinity;
    let announcedBackpressure = false;
    const pace = trackDrawingProgress(record.totalFrames);
    let drawn = 0;
    const frameUpdate = (force = false) => {
      if (!schedule?.coalesceFrameUpdates) { this.emit(record); return; }
      const now = performance.now();
      if (!force && now - lastFrameUpdate < 100) return;
      lastFrameUpdate = now;
      if (record.drawing) {
        const { workers, mode } = record.drawing;
        record.drawing = { workers, mode, drawn, ...pace(now, record.completedFrames, drawn, workers) };
      }
      this.emit(record);
    };


    const waitForWriteSlot = async (): Promise<void> => {
      this.throwIfCancelled(active);
      if (writeFailure) throw writeFailure;
      while (pendingWrites.size >= (schedule?.maxPendingWrites ?? MAX_PENDING_FRAMES)) {
        record.phase = 'writing';
        frameUpdate(!announcedBackpressure);
        announcedBackpressure = true;
        const before = timing ? performance.now() : 0;
        await Promise.race(pendingWrites);
        if (timing) timing.sinkBackpressureMs += performance.now() - before;
        this.throwIfCancelled(active);
        if (writeFailure) throw writeFailure;
      }
      if (writeFailure) throw writeFailure;
    };

    const videoShots = activeVideoSupply && project ? new Map(project.shots.map(shot => [shot.id, shot])) : undefined;
    const helperFor = (slot: 1 | 2) => project && schedule?.needsFrame && this.drawingHelper
      ? scheduleFrameHelper(() => this.drawingHelper?.(project, slot), this.renderer, config.fps) : undefined;
    let mode: NonNullable<ExportJobUpdate['drawing']>['mode'] =
      record.drawing?.mode === 'quiet' ? 'quiet' : schedule?.startBalanced ? 'balanced' : 'full';
    // Keep the next-frame iterator available for a switch out of quiet.
    // Scheduling a check does not acquire a window.
    let checkHelper = helperFor(1);
    let checkExtra = mode === 'full' ? helperFor(2) : undefined;
    if (checkHelper && totalFrames >= 2 * config.fps) record.drawing = { mode, workers: 1, drawn: 0 };
    let lookahead = schedule?.startingHelpers;
    const prepareHelpers = () => {
      if (mode === 'quiet') return;
      const remaining = record.totalFrames - record.completedFrames;
      if (!lookahead && checkHelper) {
        const helper = checkHelper(remaining);
        if (helper) lookahead = new ExportFrameLookahead(helper, active.jobId, active.controller.signal, loadProject);
      }
      if (lookahead && checkExtra && mode === record.drawing?.mode) {
        const extra = checkExtra(remaining);
        if (extra) {
          lookahead.addHelper(extra);
          checkExtra = undefined;
        }
      }
    };
    let rendererLoaded = schedule?.skipLoad === true;
    const ensureRendererLoaded = async () => {
      record.phase = 'preparing';
      this.emit(record);
      const before = timing ? performance.now() : 0;
      await loadProject();
      if (timing) timing.loadMs += performance.now() - before;
      activeVideoSupply?.resetRendererCacheMirror();
      this.throwIfCancelled(active);
      rendererLoaded = true;
    };

    try {
      // A cache-only job must still write every frame and publish normally,
      // but it does not need to send the frozen snapshot and media to Chromium.
      if (!rendererLoaded && ((!schedule?.skipFrame && !schedule?.visualReuse && !schedule?.checkpoint?.()) || activeVideoSupply)) await ensureRendererLoaded();

      const frames = schedule?.frames ?? (project
        ? iterateFormalProjectFrameSchedule(project, config.fps)
        : iterateFormalFrameSchedule(config.durationMs, config.fps));
      for (const [frame, nextFrame, following] of activeVideoSupply || checkHelper
        ? pairNextFrame(frames, !!checkHelper) : plainExportFrames(frames)) {
        // Only a frame inside the current fresh segment may overlap the
        // preceding write. A boundary, cache hit or handoff still drains first.
        const drawWhileWriting = !writeFailure && !this.foregroundRequest && pendingWrites.size === 1 &&
          schedule?.needsFrame?.(frame.frameIndex);
        if (drawWhileWriting) this.throwIfCancelled(active);
        else await waitForWriteSlot();
        // Cached and skipped frames still consume time. An idle job must
        // yield even if the rest of its range needs no more real captures.
        const idleTurn = active.idleProgress ? schedule?.beforeCapture?.() : undefined;
        if (idleTurn) { await idleTurn; rendererLoaded = false; }
        if (retained && !schedule?.checkpoint?.()) {
          // A foreground handoff can change the raster environment.
          retained.clear();
          active.idleRetainedFrames = 0;
          active.idleResume = undefined;
        }
        record.phase = 'rendering';
        frameUpdate();
        // The queue may request a safe turn after preparation. Await only a
        // real reservation at this ordered frame boundary, before new capture.
        const handoff = active.beforeFormalFrame?.();
        if (handoff) { await handoff; this.throwIfCancelled(active); }
        if (schedule?.skipFrame && await schedule.skipFrame(frame.frameIndex)) {
          record.completedFrames++;
          frameUpdate(record.completedFrames === 1 || record.completedFrames === record.totalFrames);
          continue;
        }
        const videoUpdate: Pick<ExportRenderFrameRequest, 'videoFrames' | 'videoFrameCacheTouches'> = {};
        if (project && activeVideoSupply) {
          const turn = schedule?.beforeCapture?.();
          if (turn) { await turn; await ensureRendererLoaded(); }
          record.phase = 'rendering';
          const entry = frame as ProjectFrameScheduleEntry;
          const shot = videoShots?.get(entry.shotId);
          if (shot) {
            const before = timing ? performance.now() : 0;
            const supplied = await activeVideoSupply.collectVideoFramesForShotTime(
              project,
              shot,
              entry.shotLocalTimeMs,
              active.controller.signal,
              schedule?.outputLayerId,
            );
            if (timing) timing.mediaSupplyMs += performance.now() - before;
            if (supplied.videoFrames.length > 0) videoUpdate.videoFrames = supplied.videoFrames;
            if (supplied.videoFrameCacheTouches.length > 0) videoUpdate.videoFrameCacheTouches = supplied.videoFrameCacheTouches;
            const diagnostics = activeVideoSupply.getDiagnostics();
            if (diagnostics.length > 0) record.diagnostics = diagnostics;
          }
        }
        const request: ExportRenderFrameRequest & { acceptRgbParts?: boolean } = {
          ...(schedule?.writeParts && { acceptRgbParts: true }),
          jobId: active.jobId,
          frameIndex: frame.frameIndex,
          timeMs: (frame as ProjectFrameScheduleEntry).sourceTimeMs ?? frame.timeMs,
          ...(project
            ? {
                shotId: (frame as ProjectFrameScheduleEntry).shotId,
                shotLocalTimeMs: (frame as ProjectFrameScheduleEntry).shotLocalTimeMs,
                ...((frame as ProjectFrameScheduleEntry).compositionSampleTimeMs !== undefined
                  ? { compositionSampleTimeMs: (frame as ProjectFrameScheduleEntry).compositionSampleTimeMs } : {}),
              }
            : {}),
          ...(schedule?.rgbaAttemptId ? { rgbaAttemptId: schedule.rgbaAttemptId } : {}),
          ...videoUpdate,
        };
        let frameBytes: EncoderFrame;
        let checkpointWrite: Promise<boolean> | undefined;
        const heldKey = request.shotId && request.shotLocalTimeMs !== undefined
          ? schedule?.visualReuse?.keyFor(request.shotId, request.shotLocalTimeMs)
          : undefined;
        let heldBytes = heldKey
          ? (heldKey === previousStill?.key ? previousStill.bytes : schedule?.visualReuse?.read(heldKey))
          : undefined;
        const cached = heldKey && !heldBytes ? schedule?.visualReuse?.readIntermediate(heldKey) : undefined;
        if (cached) {
          heldBytes = await cached;
          this.throwIfCancelled(active);
          if (heldKey !== schedule?.visualReuse?.keyFor(request.shotId!, request.shotLocalTimeMs!)) heldBytes = undefined;
        }
        const canJournal = !retained || frame.frameIndex < idleJournalFrames;
        const frameCheckpoint = canJournal && (!heldBytes || retained) ? schedule?.checkpoint?.() : undefined;
        let checkpointBytes = frameCheckpoint ? await frameCheckpoint.read(frame.frameIndex) : undefined;
        if (checkpointBytes && frameCheckpoint !== schedule?.checkpoint?.()) checkpointBytes = undefined;
        if (checkpointBytes && !schedule?.rgbaAttemptId && config.width !== undefined && config.height !== undefined) {
          try { assertExportPngSize(checkpointBytes, config.width, config.height); }
          catch { checkpointBytes = undefined; }
        }
        if (!checkpointBytes && active.idleResume && frame.frameIndex < active.idleResume.limit) {
          // A missing or corrupt entry ends the old prefix before redrawing it.
          active.idleResume.limit = frame.frameIndex;
          frameUpdate(true);
        }
        if (checkpointBytes) {
          this.throwIfCancelled(active);
          frameBytes = checkpointBytes;
          if (heldKey) previousStill = { key: heldKey, bytes: frameBytes };
          resumedFrames += 1;
          decide('checkpoint-raster');
        } else if (heldKey && heldBytes) {
          // Reuse only bytes: the scheduled frame and CFR slot remain unique.
          frameBytes = heldBytes;
          decide(heldKey === previousStill?.key ? 'same-job-held' : 'matching-raster');
          previousStill = { key: heldKey, bytes: heldBytes };
          reusedVisualFrames += 1;
        } else {
          decide(request.shotId && schedule?.visualReuse ? schedule.visualReuse.redrawReason(request.shotId, heldKey) : 'scope-unverified');
          previousStill = undefined;
          // Finish queued frames before changing the window count. The
          // current segment, writer, progress and frozen input stay intact.
          if (record.drawing && record.drawing.mode !== mode && !lookahead?.hasPending) {
            lookahead?.close();
            await lookahead?.drainPrimary();
            lookahead = undefined;
            mode = record.drawing.mode;
            checkHelper = mode === 'quiet' ? undefined : helperFor(1);
            checkExtra = mode === 'full' ? helperFor(2) : undefined;
          }
          const turn = activeVideoSupply || active.idleProgress || lookahead?.holdsPrimary ? undefined : schedule?.beforeCapture?.();
          // Only a real miss starts the windows. Keep foreground handoffs and
          // longer exports staggered, and drain primary startup even on failure.
          if (turn && !rendererLoaded && schedule?.overlapRangeStartup) {
            try { prepareHelpers(); } finally { await turn; }
          } else {
            if (turn) { await turn; rendererLoaded = false; }
            prepareHelpers();
          }
          const workers = lookahead?.workers ?? 1;
          if (record.drawing && record.drawing.workers !== workers) record.drawing = { ...record.drawing, workers };
          if (!rendererLoaded) {
            await ensureRendererLoaded();
            record.phase = 'rendering';
            frameUpdate();
          }
          const before = timing ? performance.now() : 0;
          if (request.rgbaAttemptId && schedule?.readCanvas) request.readCanvas = schedule.readCanvas;
          // Two adjacent future frames can share a pose that isn't cached
          // yet. The ordered writer will reuse it, so don't queue it twice.
          let predictedKey: string | undefined;
          const predict = (future: typeof nextFrame): ExportRenderFrameRequest | undefined => {
            if (!future || !('shotId' in future) || future.shotId !== request.shotId ||
                !schedule?.needsFrame?.(future.frameIndex) || this.foregroundRequest) return;
            const next = future as ProjectFrameScheduleEntry;
            const key = schedule.visualReuse?.keyFor(next.shotId, next.shotLocalTimeMs);
            // Durable images, holds and warm poses use their usual cache lookup.
            if (!key || (key.startsWith('local:') && key !== heldKey && key !== predictedKey &&
                !schedule.visualReuse?.read(key))) {
              predictedKey = key;
              return { ...request, frameIndex: next.frameIndex, timeMs: next.sourceTimeMs ?? next.timeMs,
                shotLocalTimeMs: next.shotLocalTimeMs, compositionSampleTimeMs: next.compositionSampleTimeMs };
            }
          };
          const prediction = lookahead && (!record.drawing || mode === record.drawing.mode) ? predict(nextFrame) : undefined;
          const capturing = lookahead ? lookahead.capture(request, this.renderer, prediction,
            prediction && lookahead.canDrawTwoAhead ? predict(following) : undefined) : this.renderer.renderFrame(request);
          if (project && activeVideoSupply && nextFrame && 'shotId' in nextFrame && typeof nextFrame.shotId === 'string' &&
              'shotLocalTimeMs' in nextFrame && typeof nextFrame.shotLocalTimeMs === 'number') {
            const nextShot = videoShots?.get(nextFrame.shotId);
            if (nextShot) activeVideoSupply.primeVideoFrame(
              project, nextShot, nextFrame.shotLocalTimeMs, active.controller.signal, schedule?.outputLayerId,
            );
          }
          const rendered = await capturing;
          drawn++;
          schedule?.captureCompleted?.(request.shotId);
          if (timing) timing.renderRoundTripMs += performance.now() - before;
          this.throwIfCancelled(active);
          if (
            rendered.jobId !== active.jobId ||
            rendered.frameIndex !== frame.frameIndex ||
            rendered.timeMs !== request.timeMs ||
            rendered.shotId !== request.shotId ||
            rendered.shotLocalTimeMs !== request.shotLocalTimeMs ||
            rendered.width !== (config.width ?? 1920) ||
            rendered.height !== (config.height ?? 1080)
          ) {
            throw new Error(
              `Renderer returned mismatched frame ${rendered.frameIndex}.`,
            );
          }
          if (schedule?.readCanvas === 'rgb24' || 'rgbBytes' in rendered) {
            if (!('rgbBytes' in rendered) || schedule?.readCanvas !== 'rgb24' ||
                !schedule.rgbaAttemptId || rendered.rgbaAttemptId !== schedule.rgbaAttemptId ||
                rendered.width * rendered.height * 4 > MAX_RAW_EXPORT_FRAME_BYTES) {
              throw new Error('Renderer returned an invalid RGB export payload.');
            }
            // Unkeyed and single-use frames have no later reader unless journaled.
            frameBytes = schedule.writeParts && !frameCheckpoint && (!heldKey || heldKey.startsWith('local:once:')) &&
              'rgbParts' in rendered && rendered.rgbParts instanceof RgbParts ? rendered.rgbParts : rendered.rgbBytes;
            if (frameBytes.byteLength !== rendered.width * rendered.height * 3) {
              throw new Error('Renderer returned an invalid RGB export payload.');
            }
          } else if ('rgbaBytes' in rendered) {
            if (!schedule?.rgbaAttemptId || rendered.rgbaAttemptId !== schedule.rgbaAttemptId ||
                rendered.rgbaBytes.byteLength !== rendered.width * rendered.height * 4 ||
                rendered.rgbaBytes.byteLength > MAX_RAW_EXPORT_FRAME_BYTES) {
              throw new Error('Renderer returned an invalid RGBA export payload.');
            }
            frameBytes = rendered.rgbaBytes;
          } else {
            if (schedule?.rgbaAttemptId) throw new Error('Renderer did not return the negotiated RGBA payload.');
            if (config.width !== undefined && config.height !== undefined) {
              assertExportPngSize(rendered.pngBytes, config.width, config.height);
            }
            frameBytes = rendered.pngBytes;
          }
          countExportCapture(captureWork, rendered.captureTiming, rendered.rasterCapture);
          if (timing) timing.renderedPayloadBytes += frameBytes.byteLength;
          if (heldKey && heldKey === schedule?.visualReuse?.keyFor(request.shotId!, request.shotLocalTimeMs!)) {
            if (!(frameBytes instanceof RgbParts)) previousStill = { key: heldKey, bytes: frameBytes };
            schedule?.visualReuse?.retain(heldKey, frameBytes);
          }
        }
        if (!(frameBytes instanceof RgbParts) && !checkpointBytes && (retained || (!heldBytes && (!heldKey || heldKey.startsWith('local:')))) &&
            frameCheckpoint && frameCheckpoint === schedule?.checkpoint?.()) {
          // Journal and encode the same accepted bytes concurrently within
          // the existing pending-frame limit. Neither owns the other's state.
          checkpointWrite = frameCheckpoint.retain(frame.frameIndex, frameBytes);
        }

        if (drawWhileWriting) await waitForWriteSlot();
        totalBytes += frameBytes.byteLength;
        const sinkWrite = frameBytes instanceof RgbParts ? schedule!.writeParts!(frame.frameIndex, frameBytes)
          : schedule ? schedule.write(frame.fileName, frameBytes, frame.frameIndex)
          : this.fileSystem.writeFrame(jobDirectory, frame.fileName, frameBytes);
        // Wait for both even on encoder failure so the accepted journal
        // finishes before any software fallback or subsequent export opens it.
        const settled = checkpointWrite ? Promise.allSettled([sinkWrite, checkpointWrite]).then(([sink, journal]) => {
          if (sink.status === 'rejected') throw sink.reason;
          return journal.status === 'fulfilled' && journal.value;
        }) : retained ? sinkWrite.then(() => Boolean(checkpointBytes)) : sinkWrite;
        const writeTask = settled.then(
            inJournal => {
              record.completedFrames += 1;
              if (retained && inJournal && frameCheckpoint === schedule?.checkpoint?.()) {
                retained.add(frame.frameIndex);
                let prefix = active.idleRetainedFrames ?? 0;
                while (retained.delete(prefix)) prefix++;
                active.idleRetainedFrames = prefix;
              }
              frameUpdate(Boolean(retained) || record.completedFrames === 1 || record.completedFrames === record.totalFrames);
            },
            (error: unknown) => {
              writeFailure =
                error instanceof Error
                  ? error
                  : new Error('Frame write failed.');
            },
          )
          .finally(() => pendingWrites.delete(writeTask));
        pendingWrites.add(writeTask);
        peakPendingWrites = Math.max(peakPendingWrites, pendingWrites.size);

        const memory = process.memoryUsage();
        heapUsedPeak = Math.max(heapUsedPeak, memory.heapUsed);
        rssPeak = Math.max(rssPeak, memory.rss);
      }

      if (pendingWrites.size > 0) {
        record.phase = 'writing';
        frameUpdate(!announcedBackpressure);
      }
      const before = timing ? performance.now() : 0;
      await Promise.all(pendingWrites);
      if (timing) timing.finalDrainMs = performance.now() - before;
      if (writeFailure) throw writeFailure;
      this.throwIfCancelled(active);
    } catch (error) {
      await Promise.all(pendingWrites);
      if (active.controller.signal.aborted) {
        throw new ExportCancelledError('cancel requested');
      }
      throw error;
    } finally {
      delete record.drawing;
      lookahead?.close();
      await lookahead?.drainPrimary();
      await activeVideoSupply?.stopReadAhead();
    }

    const endMemory = process.memoryUsage();
    return {
      peakPendingWrites,
      captureWork,
      totalBytes,
      ...(timing ? { timing } : {}),
      ...(reusedVisualFrames ? { reusedVisualFrames } : {}),
      ...(resumedFrames ? { resumedFrames } : {}),
      ...(Object.keys(rasterDecisions).length ? { rasterDecisions } : {}),
      elapsedMs: Math.round(performance.now() - startedAt),
      memory: {
        heapUsedStart: startMemory.heapUsed,
        heapUsedPeak,
        heapUsedEnd: endMemory.heapUsed,
        rssStart: startMemory.rss,
        rssPeak,
        rssEnd: endMemory.rss,
      },
    };
  }

  private createJob(config: {
    idleProgress?: IdleProgress;
    durationMs: number;
    fps: ExportOutputFps;
    attemptId?: string;
    snapshotId?: string;
    totalFrames?: number;
  }): ActiveJob {
    if (this.foregroundOwnsRenderer) throw new Error('The foreground observation still owns the renderer.');
    if (this.activeJob) {
      throw new ExportJobError(
        this.activeJob.jobId,
        'another invocation attempted to start while this Job is running.',
      );
    }
    const jobId = randomUUID();
    const record: ExportJobRecord = {
      jobId,
      ...(config.attemptId ? { attemptId: config.attemptId } : {}),
      ...(config.snapshotId ? { snapshotId: config.snapshotId } : {}),
      status: 'running',
      phase: 'preparing',
      durationMs: config.durationMs,
      totalFrames: config.totalFrames ?? formalFrameCount(config.durationMs, config.fps),
      completedFrames: 0,
      outputDirectory: null,
      error: null,
      originalError: null,
      cleanupError: null,
    };
    const active = {
      jobId,
      controller: new AbortController(),
      acceptsCancellation: true,
      idleProgress: config.idleProgress,
    };
    this.jobs.set(jobId, record);
    this.activeJob = active;
    this.emit(record);
    return active;
  }

  private async cleanupDirectory(
    record: ExportJobRecord,
    directory: string,
  ): Promise<void> {
    record.phase = 'cleaning';
    this.emit(record);
    try {
      await this.fileSystem.cleanupJobDirectory(directory);
    } catch (error) {
      throw new ExportCleanupError(
        'job-directory',
        `临时目录清理失败：${this.errorMessage(error)}`,
        undefined,
        { cause: error },
      );
    }
    record.outputDirectory = null;
    this.emit(record);
  }

  private async finishFailedJob(
    active: ActiveJob,
    record: ExportJobRecord,
    jobDirectory: string | null,
    error: unknown,
  ): Promise<ExportJobError> {
    const cancelled = active.controller.signal.aborted;
    const cleanupErrors: unknown[] = [];
    if (error instanceof ExportCleanupError) {
      cleanupErrors.push(error);
    }
    if (
      jobDirectory &&
      !(
        error instanceof ExportCleanupError &&
        error.resource === 'job-directory'
      )
    ) {
      try {
        await this.cleanupDirectory(record, jobDirectory);
      } catch (caughtCleanupError) {
        cleanupErrors.push(caughtCleanupError);
      }
    }

    if (cleanupErrors.length > 0) {
      const originalError =
        error instanceof ExportCleanupError && error.originalError
          ? error.originalError
          : error;
      record.originalError =
        error instanceof ExportCleanupError && !error.originalError
          ? null
          : this.errorMessage(originalError);
      record.cleanupError = cleanupErrors
        .map((cleanupError) => this.errorMessage(cleanupError))
        .join('；');
      record.status = 'failed';
      record.phase = 'finished';
      record.error = `原始错误：${this.errorMessage(originalError)}；清理错误：${cleanupErrors.map((cleanupError) => this.errorMessage(cleanupError)).join('；')} 下一步：关闭占用文件或目录的程序后重试。`;
      this.emit(record);
      return new ExportJobError(active.jobId, record.error, {
        cause: new AggregateError([error, ...cleanupErrors]),
      });
    }

    record.status = cancelled ? 'cancelled' : 'failed';
    record.phase = 'finished';
    record.originalError = cancelled ? null : this.errorMessage(error);
    record.cleanupError = null;
    record.error = cancelled
      ? '导出已取消并完成资源清理；可以立即重新导出。'
      : `${this.errorMessage(error)} 下一步：检查输入路径和媒体工具后重试。`;
    this.emit(record);
    return new ExportJobError(active.jobId, record.error, { cause: error });
  }

  private throwIfCancelled(active: ActiveJob): void {
    if (active.controller.signal.aborted) {
      throw new ExportCancelledError('cancel requested');
    }
  }

  private clearActiveJob(active: ActiveJob): void {
    if (this.activeJob === active) {
      this.activeJob = null;
      this.notifyRendererAvailable();
    }
  }

  private requireJob(jobId: string): ExportJobRecord {
    const record = this.jobs.get(jobId);
    if (!record) throw new Error(`Unknown Export Job ${jobId}.`);
    return record;
  }

  private emit(record: ExportJobRecord): void {
    if (this.activeJob?.idleProgress && this.activeJob.jobId === record.jobId) {
      const progress = this.activeJob.idleProgress;
      const retained = this.activeJob.idleRetainedFrames;
      if (retained === undefined) progress(record.completedFrames, record.totalFrames);
      else progress(record.completedFrames, record.totalFrames, retained, this.activeJob.idleResume);
      return;
    }
    const update: ExportJobUpdate = {
      jobId: record.jobId,
      ...(record.drawing && { drawing: record.drawing }),
      ...(record.attemptId ? { attemptId: record.attemptId } : {}),
      ...(record.snapshotId ? { snapshotId: record.snapshotId } : {}),
      status: record.status,
      phase: record.phase,
      completedFrames: record.completedFrames,
      totalFrames: record.totalFrames,
      error: record.error,
      ...(record.outputPath ? { outputPath: record.outputPath, incomplete: record.incomplete } : {}),
      ...(record.originalError !== undefined
        ? { originalError: record.originalError }
        : {}),
      ...(record.cleanupError !== undefined
        ? { cleanupError: record.cleanupError }
        : {}),
      ...(record.status === 'failed' && record.recoveryPath ? { recoveryPath: record.recoveryPath } : {}),
      ...(record.status === 'completed' && record.exportStats?.rasterDecisions ? { rasterDecisions: record.exportStats.rasterDecisions } : {}),
      ...(record.status === 'completed' && record.exportStats && {
        ...(record.exportStats.captureWork && { captureWork: record.exportStats.captureWork }),
        ...(record.exportStats.deliveryTiming && { deliveryTiming: record.exportStats.deliveryTiming }),
        ...(record.exportStats.frameWork && { frameWork: record.exportStats.frameWork }),
        stageIntervals: record.exportStats.intervals,
      }),
      ...(record.status === 'completed' && record.exportStats?.segmentEvidence
        ? { segmentEvidence: record.exportStats.segmentEvidence } : {}),
      ...(record.status === 'completed' && record.exportStats?.segmentRecoveryRanges
        ? { segmentRecoveryRanges: record.exportStats.segmentRecoveryRanges } : {}),
      ...(record.status === 'completed' && record.deliveryWarnings?.length
        ? { deliveryWarnings: record.deliveryWarnings.map(warning => warning.slice(0, 500)) } : {}),
      ...(record.status !== 'cancelled' && record.diagnostics && record.diagnostics.length > 0
        ? { diagnostics: [...record.diagnostics] }
        : {}),
    };
    for (const listener of this.listeners) listener(update);
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}

function assertExportPngSize(bytes: Uint8Array, width: number, height: number): void {
  const header = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(26, bytes.byteLength));
  if (header.length !== 26 || header.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
      header.readUInt32BE(16) !== width || header.readUInt32BE(20) !== height) {
    throw new Error('A PNG did not match the scheduled export dimensions.');
  }
}

function* plainExportFrames<T>(frames: Iterable<T>): Iterable<[T, undefined, undefined?]> {
  for (const frame of frames) yield [frame, undefined];
}

function* pairNextFrame<T>(frames: Iterable<T>, twoAhead = false): Iterable<[T, T | undefined, T | undefined]> {
  const iterator = frames[Symbol.iterator]();
  let current = iterator.next();
  try {
    let next = current.done ? current : iterator.next();
    while (!current.done) {
      const following = twoAhead && !next.done ? iterator.next() : undefined;
      yield [current.value, next.done ? undefined : next.value, following?.done ? undefined : following?.value];
      current = next;
      if (!current.done) next = following ?? iterator.next();
    }
  } finally {
    if (!current.done) iterator.return?.();
  }
}

async function assertSpriteSheetPng(filePath: string, width: number, height: number): Promise<void> {
  const handle = await open(filePath, 'r');
  try {
    const { bytesRead, buffer } = await handle.read(Buffer.alloc(26), 0, 26, 0);
    assertExportPngSize(buffer.subarray(0, bytesRead), width, height);
    if (buffer[24] !== 8 || buffer[25] !== 6) {
      throw new Error('The sprite sheet encoder did not produce the expected RGBA PNG.');
    }
  } finally {
    await handle.close();
  }
}

/** Reserve a new directory without replacing an existing path, and publish only completed frames. */
async function publishPreparedPngDirectory(staging: string, output: string): Promise<void> {
  if (process.platform === 'win32') {
    // A same-volume Windows rename publishes the directory at once and cannot replace an existing directory.
    await rename(staging, output);
    return;
  }
  await mkdir(output);
  const published: string[] = [];
  try {
    for await (const entry of await opendir(staging)) {
      if (!entry.isFile() || !/\.(?:png|json)$/iu.test(entry.name)) continue;
      await link(path.join(staging, entry.name), path.join(output, entry.name));
      published.push(entry.name);
    }
  } catch (error) {
    const failures: unknown[] = [];
    for (const name of published) {
      try {
        const staged = await lstat(path.join(staging, name));
        const target = await lstat(path.join(output, name));
        if (staged.dev === target.dev && staged.ino === target.ino) await unlink(path.join(output, name));
      } catch (failure) { failures.push(failure); }
    }
    await rmdir(output).catch(failure => failures.push(failure));
    if (failures.length > 0) throw new AggregateError([error, ...failures], `无法完整发布或清理输出目录：${output}`, { cause: error });
    throw error;
  }
}

async function publishSpriteSheetArtifacts(
  outputPath: string,
  stagedPages: ReadonlyArray<{ stagedPng: string; imageName: string }>,
  jsonFiles: ReadonlyArray<{ fileName: string; content: string }>,
): Promise<string | undefined> {
  const staging = await mkdtemp(path.join(path.dirname(outputPath), '.panda-atlas-'));
  try {
    for (const artifact of stagedPages) await copyFile(artifact.stagedPng, path.join(staging, artifact.imageName), constants.COPYFILE_EXCL);
    for (const { fileName, content } of jsonFiles) await writeNewPngFrame(path.join(staging, fileName), Buffer.from(content));
    await publishPreparedPngDirectory(staging, outputPath);
  } catch (error) {
    try { await rm(staging, { recursive: true, force: true }); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], `无法清理精灵图暂存目录：${staging}。`, { cause: cleanupError }); }
    throw error;
  }
  // Once all artifacts are published, failure to clean temporary links cannot
  // invalidate the delivered directory or invite a retry over a valid output.
  if (process.platform !== 'win32') {
    try { await rm(staging, { recursive: true, force: true }); }
    catch { return `图集已交付；请检查残留的暂存目录：${staging}。`; }
  }
  return undefined;
}

async function writeNewPngFrame(filePath: string, bytes: Uint8Array): Promise<void> {
  const file = await open(filePath, 'wx');
  try {
    await file.writeFile(bytes);
    await file.close();
  } catch (error) {
    await file.close().catch(() => undefined);
    await unlink(filePath).catch(() => undefined);
    throw error;
  }
}
