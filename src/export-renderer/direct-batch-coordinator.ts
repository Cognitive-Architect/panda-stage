import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import {
  selectH264LevelHex,
  applyPngOffsets, type PngBatchMessage, type PngOffsetRequest,
  type ExportEncodePngBatchRequest,
  type ExportEncodePngBatchResult,
  type ExportEncodeVideoBatchRequest,
  type ExportEncodeVideoBatchResult,
  type ExportEncodedVideoBatchSegment,
  type AcceptVideoSegment,
} from '../shared/export-types';
import { canExpandAvccWithPSkip, expandAvccGopWithPSkip } from '../shared/h264-pskip';
import type {
  DirectBatchWorkerEncoderConfig,
  DirectBatchWorkerInMessage,
  DirectBatchWorkerInitMessage,
  DirectBatchWorkerOutMessage,
} from './direct-batch.worker';
import { rasterizeSvg } from '../renderer/stage/direct-painter/rasterizeSvg';
import { encoderFailure, openVideoEncoder, EncoderTrackPolicy, type WebCodecsH264Candidate } from './encoder-track-policy';

type AvcVideoEncoderConfig = VideoEncoderConfig & {
  avc?: { format: 'avc' | 'annexb' };
};

const MAX_BATCH_WORKERS = 8;

let cachedGpuRendererToken: string | undefined;

function probeGpuRendererToken(): string {
  if (cachedGpuRendererToken !== undefined) return cachedGpuRendererToken;
  try {
    if (typeof OffscreenCanvas !== 'undefined') {
      const probe = new OffscreenCanvas(1, 1);
      const gl = probe.getContext('webgl') ?? probe.getContext('webgl2');
      if (gl) {
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        if (ext) {
          const vendor = String(gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) ?? '');
          const renderer = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) ?? '');
          cachedGpuRendererToken = `${vendor}/${renderer}`;
          return cachedGpuRendererToken;
        }
      }
    }
  } catch {
    // Headless / test environments without WebGL cleanly omit GPU token.
  }
  cachedGpuRendererToken = 'no-webgl';
  return cachedGpuRendererToken;
}

function currentEnvironmentFingerprint(): string {
  if (typeof navigator === 'undefined') return 'node-default';
  return `${navigator.userAgent}|cores:${navigator.hardwareConcurrency ?? 0}|gpu:${probeGpuRendererToken()}`;
}

async function selectWebCodecsH264Config(
  width: number,
  height: number,
  fps: number,
  bitrateKbps: number,
  candidates: readonly WebCodecsH264Candidate[],
): Promise<DirectBatchWorkerEncoderConfig | null> {
  if (typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') {
    return null;
  }

  for (const c of candidates) {
    const cfg: AvcVideoEncoderConfig = {
      codec: c.codec,
      width,
      height,
      framerate: fps,
      bitrate: bitrateKbps * 1_000,
      hardwareAcceleration: c.hardwareAcceleration,
      latencyMode: 'realtime',
      avc: { format: 'avc' },
    };
    try {
      const support = await VideoEncoder.isConfigSupported(cfg);
      if (support.supported) {
        return {
          codec: c.codec,
          hardwareAcceleration: c.hardwareAcceleration,
          hardwareAccelerated: c.hardwareAccelerated,
          width,
          height,
          fps,
          bitrateKbps,
        };
      }
    } catch {
      /* try next candidate */
    }
  }
  return null;
}

async function rasterizeSvgToPngBytes(bytes: Uint8Array): Promise<Uint8Array | null> {
  try {
    const canvas = await rasterizeSvg(new Blob([new Uint8Array(bytes)], { type: 'image/svg+xml' }));
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    return blob ? new Uint8Array(await blob.arrayBuffer()) : null;
  } catch {
    return null;
  }
}

function mediaSha256(bytes: Uint8Array): string {
  return bytesToHex(sha256(bytes));
}

function equalFrameBytes(a: Uint8Array, b: Uint8Array): boolean {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Resident multi-worker coordinator inside the single hidden Chromium window.
 * Fans out closed 2s GOP segments across up to 8 dedicated Web Workers running
 * DirectStagePainter + WebCodecs VideoEncoder with zero per-frame IPC or pixel readbacks.
 */
export class DirectBatchCoordinator {
  private readonly workers: Worker[] = [];
  // One bounded, immutable comparison set shared by all workers in the last
  // successful PNG pool. Never assume a project-local asset ID denotes bytes.
  private pngMedia?: {
    jobId: string; bounded: boolean; projectId: string; pool: Set<Worker>; request?: ExportEncodePngBatchRequest;
    entries: Map<string, { mimeType: string; byteLength: number; sha256: string }>;
  };
  private videoPool?: {
    jobId: string;
    requestId: string;
    pool: Set<Worker>;
    trackKey: string;
    encoderConfig: DirectBatchWorkerEncoderConfig;
    project: NonNullable<ExportEncodeVideoBatchRequest['project']>;
    workerMedia: Array<{ assetId: string; mimeType: string; bytes: Uint8Array }>;
    rawMediaByAsset: Map<string, { mimeType: string; byteLength: number; sha256: string }>;
    workerMediaByAsset: Map<string, { assetId: string; mimeType: string; bytes: Uint8Array }>;
  };
  private readonly configCache = new Map<string, DirectBatchWorkerEncoderConfig | null>();
  private readonly trackPolicy = new EncoderTrackPolicy();
  private activeJobId: string | null = null;
  private cancelledJobs = new Set<string>();
  private serialChain: Promise<void> = Promise.resolve();

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.serialChain.then(fn, fn);
    this.serialChain = next.then(() => undefined, () => undefined);
    return next;
  }

  private evictWorkersFromPools(targets: readonly Worker[], options: { video?: boolean; png?: boolean }): void {
    if (options.video && this.videoPool) {
      for (const worker of targets) this.videoPool.pool.delete(worker);
      if (this.videoPool.pool.size === 0) this.videoPool = undefined;
    }
    if (options.png && this.pngMedia) {
      for (const worker of targets) this.pngMedia.pool.delete(worker);
      if (this.pngMedia.pool.size === 0) {
        this.pngMedia = undefined;
      } else if (this.workers[0] && !this.pngMedia.pool.has(this.workers[0])) {
        delete this.pngMedia.request;
      }
    }
  }

  private terminateWorkers(targets: readonly Worker[]): void {
    this.evictWorkersFromPools(targets, { video: true, png: true });
    const targetSet = new Set(targets);
    for (const worker of targets) {
      worker.onmessage = null;
      worker.onerror = null;
      try {
        worker.terminate();
      } catch {
        /* ignore */
      }
    }
    for (let i = this.workers.length - 1; i >= 0; i--) {
      if (targetSet.has(this.workers[i]!)) {
        this.workers.splice(i, 1);
      }
    }
  }

  private ensureWorkers(count: number): Worker[] {
    while (this.workers.length < count) {
      const worker = new Worker(new URL('./direct-batch.worker.ts', import.meta.url), {
        type: 'module',
      });
      this.workers.push(worker);
    }
    return this.workers.slice(0, count);
  }

  cancel(jobId: string): void {
    this.cancelledJobs.add(jobId);
    if (this.activeJobId === jobId) {
      for (const worker of this.workers) {
        try {
          worker.postMessage({ type: 'cancel', jobId } satisfies DirectBatchWorkerInMessage);
        } catch {
          /* ignore */
        }
      }
    }
  }

  async encodeBatch(request: ExportEncodeVideoBatchRequest, accept?: AcceptVideoSegment): Promise<ExportEncodeVideoBatchResult> {
    return this.runSerialized(() => this.encodeBatchInternal(request, request.streamSegments ? accept : undefined));
  }

  private async encodeBatchInternal(request: ExportEncodeVideoBatchRequest, accept?: AcceptVideoSegment): Promise<ExportEncodeVideoBatchResult> {
    const { requestId, jobId, renderSettings, bitrateKbps, segments } = request;
    if (this.cancelledJobs.has(jobId)) {
      this.cancelledJobs.delete(jobId);
      return { requestId, jobId, ok: false, error: 'Job already cancelled.' };
    }

    const profileKey = `${renderSettings.width}x${renderSettings.height}@${renderSettings.fps}:${bitrateKbps}`;
    const envFingerprint = currentEnvironmentFingerprint();
    const level = selectH264LevelHex(renderSettings.width, renderSettings.height, renderSettings.fps);
    const previous = this.videoPool;
    const trackKey = `${envFingerprint}|${profileKey}`;
    const chooseTrack = async () => {
      // Performance evidence affects the next job. A frozen output must use the
      // same configuration on resident workers, new workers and serial repairs.
      const disabled = this.trackPolicy.isHardwareDisabledForJob(jobId);
      if (!disabled && previous?.jobId === jobId && previous.trackKey === trackKey) return previous.encoderConfig;
      const preference = disabled ? 'sw-only' : this.trackPolicy.shouldPreferSoftware(envFingerprint, profileKey) ? 'sw-first' : 'auto';
      const key = `${trackKey}|${preference}`;
      const cached = this.configCache.get(key);
      if (cached !== undefined) return cached;
      const config = await selectWebCodecsH264Config(
        renderSettings.width, renderSettings.height, renderSettings.fps, bitrateKbps,
        this.trackPolicy.getCandidates(level, envFingerprint, profileKey, jobId),
      );
      this.configCache.set(key, config);
      return config;
    };
    let encoderConfig = await chooseTrack();
    if (this.cancelledJobs.has(jobId)) {
      this.cancelledJobs.delete(jobId);
      return { requestId, jobId, ok: false, error: 'Job already cancelled.' };
    }
    if (!encoderConfig) {
      return {
        requestId,
        jobId,
        ok: false,
        fallbackReason: 'webcodecs-unavailable',
        error: 'WebCodecs H.264 VideoEncoder is not available for this output profile.',
      };
    }

    // Encode a single Konva-rendered fallback segment WITHOUT discarding the live worker videoPool.
    if (request.rawSegment) {
      try {
        const result = await this.encodeRawFallbackSegment(requestId, jobId, request.rawSegment, encoderConfig);
        if (!result.ok && result.fallbackReason &&
            ['encoder-failed', 'decoder-config-changed', 'b-frame-reordering'].includes(result.fallbackReason) && encoderConfig.hardwareAccelerated &&
            !this.cancelledJobs.has(jobId)) {
          this.trackPolicy.recordHardwareFailure(jobId, envFingerprint, profileKey, result.fallbackReason);
          const software = await chooseTrack();
          if (software && !this.cancelledJobs.has(jobId)) {
            return await this.encodeRawFallbackSegment(requestId, jobId, request.rawSegment, software);
          }
        }
        return result;
      } finally {
        this.cancelledJobs.delete(jobId);
      }
    }

    const canReusePrevious =
      previous?.jobId === jobId &&
      request.previousRequestId !== undefined &&
      request.previousRequestId === previous.requestId;
    const resolvedProject = request.project ?? (canReusePrevious ? previous.project : undefined);
    if (!resolvedProject) {
      return {
        requestId,
        jobId,
        ok: false,
        fallbackReason: 'continuation-expired',
        error: 'The prior video batch session is no longer resident.',
      };
    }

    // Prepare worker-safe media (rasterize SVG once on main thread if present,
    // reuse frozen workerMedia from continuation lineage, or diff sha256-verified
    // assets across jobIds so warm workers retain decoded ImageBitmaps via retainIds).
    let workerMedia: Array<{ assetId: string; mimeType: string; bytes: Uint8Array }>;
    const rawMediaByAsset = new Map<string, { mimeType: string; byteLength: number; sha256: string }>();
    const workerMediaByAsset = new Map<string, { assetId: string; mimeType: string; bytes: Uint8Array }>();
    const reusableAssetIds: string[] = [];
    const deltaMedia: Array<{ assetId: string; mimeType: string; bytes: Uint8Array }> = [];

    if (request.media === undefined && canReusePrevious) {
      workerMedia = previous.workerMedia;
      for (const [id, raw] of previous.rawMediaByAsset) rawMediaByAsset.set(id, raw);
      for (const [id, wm] of previous.workerMediaByAsset) workerMediaByAsset.set(id, wm);
    } else if (request.media === undefined) {
      return {
        requestId,
        jobId,
        ok: false,
        fallbackReason: 'continuation-expired',
        error: 'The prior video batch media is no longer resident.',
      };
    } else {
      workerMedia = [];
      for (const entry of request.media) {
        if (this.cancelledJobs.has(jobId)) {
          this.cancelledJobs.delete(jobId);
          return { requestId, jobId, ok: false, error: 'Job already cancelled.' };
        }
        const digest = mediaSha256(entry.bytes);
        rawMediaByAsset.set(entry.assetId, {
          mimeType: entry.mimeType,
          byteLength: entry.bytes.byteLength,
          sha256: digest,
        });
        const prevRaw = previous?.rawMediaByAsset.get(entry.assetId);
        const prevPrepared = previous?.workerMediaByAsset.get(entry.assetId);
        const isDigestIdentical = Boolean(
          prevRaw &&
          prevPrepared &&
          prevRaw.mimeType === entry.mimeType &&
          prevRaw.byteLength === entry.bytes.byteLength &&
          prevRaw.sha256 === digest,
        );
        if (isDigestIdentical && prevPrepared) {
          workerMedia.push(prevPrepared);
          workerMediaByAsset.set(entry.assetId, prevPrepared);
          reusableAssetIds.push(entry.assetId);
          continue;
        }
        if (entry.mimeType === 'image/svg+xml') {
          const pngBytes = await rasterizeSvgToPngBytes(entry.bytes);
          if (!pngBytes) {
            return {
              requestId,
              jobId,
              ok: false,
              fallbackReason: 'svg-raster-failed',
              error: `Cannot rasterize SVG asset ${entry.assetId} for worker batch.`,
            };
          }
          const prepared = { assetId: entry.assetId, mimeType: 'image/png', bytes: pngBytes };
          workerMedia.push(prepared);
          workerMediaByAsset.set(entry.assetId, prepared);
          deltaMedia.push(prepared);
        } else {
          const prepared = { assetId: entry.assetId, mimeType: entry.mimeType, bytes: entry.bytes };
          workerMedia.push(prepared);
          workerMediaByAsset.set(entry.assetId, prepared);
          deltaMedia.push(prepared);
        }
      }
    }
    if (this.cancelledJobs.has(jobId)) {
      this.cancelledJobs.delete(jobId);
      return { requestId, jobId, ok: false, error: 'Job already cancelled.' };
    }

    const hwCores = typeof navigator !== 'undefined' && navigator.hardwareConcurrency
      ? navigator.hardwareConcurrency
      : 4;
    // When using hardware ASIC, cap workers at 4 to avoid NVENC/QSV session limits;
    // on CPU OpenH264, scale up to 8 workers (1 per physical core on 8C/16T),
    // honoring caller cap (e.g., 2 workers during low-impact background idle pre-compilation).
    const defaultMaxWorkers = encoderConfig.hardwareAccelerated
      ? Math.min(4, hwCores)
      : Math.min(MAX_BATCH_WORKERS, Math.max(2, Math.floor(hwCores / 2) || hwCores));
    const maxWorkers = request.maxWorkers
      ? Math.min(defaultMaxWorkers, request.maxWorkers)
      : defaultMaxWorkers;
    // An explicit lower limit is a request to give memory back as well as CPU.
    // A short final batch alone does not retire the warm pool.
    if (request.maxWorkers && this.workers.length > maxWorkers) {
      this.terminateWorkers(this.workers.slice(maxWorkers));
    }
    const workerCount = Math.max(1, Math.min(maxWorkers, segments.length));
    let pool = this.ensureWorkers(workerCount);
    const previousPool = previous ? new Set(previous.pool) : undefined;
    this.evictWorkersFromPools(pool, { png: true, video: true });
    this.activeJobId = jobId;

    const results: ExportEncodedVideoBatchSegment[] = [];
    let streamedCount = 0;
    const issued = new Set<number>();
    const pending = new Set<Promise<void>>();
    let deliveryFailed = false;
    let yielding = false;
    const unsupportedSegments: Array<{ segmentIndex: number; reason: string }> = [];
    let totalPaintMs = 0;
    let totalEncodeMs = 0;
    let conversionMs = 0, backpressureMs = 0, flushMs = 0, encoderStarts = 0;
    type Failure = { fallbackReason?: string; error: string };
    const dispatchStartAt = performance.now();
    let firstWorkerDispatchedAt: number | null = null;
    let firstWorkerIdleAt: number | null = null;
    let lastWorkerIdleAt: number | null = null;

    const runPool = async (tasks: typeof segments, config: DirectBatchWorkerEncoderConfig): Promise<Failure | undefined> => {
      let nextQueueIndex = 0;
      let failure: Failure | undefined;
      await new Promise<void>((resolve) => {
        let activeCount = pool.length;
        let settled = false;

        const finishAll = () => {
          if (settled) return;
          settled = true;
          for (const w of pool) {
            w.onmessage = null;
            w.onerror = null;
          }
          resolve();
        };

        const abortPool = (err: Failure) => {
          if (!failure) failure = err;
          // Terminate active pool workers immediately on error/abort so no crashed worker
          // or in-flight WebCodecs encoder leaks stale work into a subsequent batch.
          this.terminateWorkers(pool);
          finishAll();
        };

        const dispatchNext = (worker: Worker) => {
          if (failure || this.cancelledJobs.has(jobId)) {
            if (this.cancelledJobs.has(jobId) && !failure) {
              failure = { error: 'Batch video encoding cancelled.' };
            }
            activeCount--;
            if (activeCount <= 0) finishAll();
            return;
          }
          if (settled) return;
          const idx = nextQueueIndex++;
          if (yielding || idx >= tasks.length) {
            const now = performance.now();
            if (firstWorkerIdleAt === null) firstWorkerIdleAt = now;
            lastWorkerIdleAt = now;
            activeCount--;
            if (activeCount <= 0) finishAll();
            return;
          }
          if (firstWorkerDispatchedAt === null) firstWorkerDispatchedAt = performance.now();
          worker.postMessage({
            type: 'encode-segment',
            jobId,
            segment: tasks[idx]!,
          } satisfies DirectBatchWorkerInMessage);
        };

        for (const worker of pool) {
          worker.onerror = (ev) => {
            abortPool({
              fallbackReason: 'worker-error',
              error: ev.message || 'Direct batch worker crashed.',
            });
          };
          worker.onmessage = (ev: MessageEvent<DirectBatchWorkerOutMessage>) => {
            const msg = ev.data;
            if (msg.jobId !== jobId) return;
            if (msg.type === 'ready') {
              dispatchNext(worker);
              return;
            }
            if (msg.type === 'segment-unsupported') {
              issued.add(msg.segmentIndex);
              unsupportedSegments.push({
                segmentIndex: msg.segmentIndex,
                reason: msg.fallbackReason,
              });
              // Finish just the in-flight prefix. Main yields before any serial repair.
              if (accept) yielding = true;
              dispatchNext(worker);
              return;
            }
            if (msg.type === 'segment-failed') {
              abortPool({
                ...(msg.fallbackReason ? { fallbackReason: msg.fallbackReason } : {}),
                error: msg.error,
              });
              return;
            }
            if (msg.type === 'segment-done') {
              totalPaintMs += msg.paintMs;
              totalEncodeMs += msg.encodeMs;
              conversionMs += msg.conversionMs ?? 0;
              backpressureMs += msg.backpressureMs ?? 0;
              flushMs += msg.flushMs ?? 0;
              encoderStarts += msg.encoderStarts ?? 0;
              const segment: ExportEncodedVideoBatchSegment = {
                segmentIndex: msg.segmentIndex,
                avcC: msg.avcC,
                hardwareAccelerated: msg.hardwareAccelerated,
                codec: msg.codec,
                totalFrames: msg.totalFrames,
                uniqueFrames: msg.uniqueFrames,
                paintedFrames: msg.paintedFrames,
                ...(msg.carried && { carried: msg.carried }),
                ...(msg.discardedPass && { discardedPass: msg.discardedPass }),
                chunks: msg.chunks,
                chunkSizes: msg.chunkSizes,
                chunkFlags: msg.chunkFlags,
                chunkRepeatCounts: msg.chunkRepeatCounts,
              };
              // WebCodecs exposes the requested hint, not physical device identity.
              if (config.hardwareAcceleration !== 'no-preference' && msg.chunkSizes?.length) {
                this.trackPolicy.recordSegmentPerformance({
                  env: envFingerprint, profileKey, hardwareAccelerated: msg.hardwareAccelerated,
                  // Only real accepted encoder outputs, not the later expanded
                  // hold duration. Include failed compression passes and stalls.
                  frames: msg.chunkSizes.length, encodeMs: msg.encodeMs + (msg.backpressureMs ?? 0),
                  pskipSupported: msg.pskipSupported,
                });
              }
              issued.add(segment.segmentIndex);
              if (!accept) {
                results.push(segment);
                dispatchNext(worker);
                return;
              }
              // A different worker can fail before Main acknowledges this
              // segment. Account for it before dispatch and drain on failure.
              const delivery = Promise.resolve().then(() => accept(segment)).then(more => {
                streamedCount++;
                if (!more) yielding = true;
                if (!settled) dispatchNext(worker);
              }, () => {
                deliveryFailed = true;
                if (!settled) abortPool({ error: 'Segment delivery failed.' });
              });
              pending.add(delivery);
              void delivery.then(() => pending.delete(delivery));
            }
          };

          // A serial continuation from the same frozen Main invocation may
          // skip loading media again. Warm workers from a prior job retain
          // digest-identical assets via retainIds; new workers load full media.
          if (canReusePrevious && previous.encoderConfig === config && previousPool?.has(worker)) {
            dispatchNext(worker);
            continue;
          }
          const canDeltaRetain = Boolean(previous && previousPool?.has(worker) && reusableAssetIds.length > 0);
          worker.postMessage({
            type: 'init',
            jobId,
            project: resolvedProject,
            cameraMode: request.cameraMode,
            renderSettings: request.renderSettings,
            dialogueSilence: request.dialogueSilence,
            solidClear: request.solidClear,
            ...(canDeltaRetain ? { retainIds: reusableAssetIds, media: deltaMedia } : { media: workerMedia }),
            encoderConfig: config,
          } satisfies DirectBatchWorkerInitMessage);
        }
      });

      await Promise.all(pending);
      if (deliveryFailed) return { error: 'Segment delivery failed.' };
      if (this.cancelledJobs.has(jobId)) return { error: 'Batch video encoding cancelled.' };
      return failure;
    };

    try {
      let fail = await runPool(segments, encoderConfig);
      if (fail && encoderConfig.hardwareAccelerated &&
          ['encoder-failed', 'decoder-config-changed', 'b-frame-reordering', 'worker-error'].includes(fail.fallbackReason ?? '')) {
        this.trackPolicy.recordHardwareFailure(jobId, envFingerprint, profileKey, fail.fallbackReason!);
        const remaining = segments.filter(s => !issued.has(s.segmentIndex));
        const software = yielding ? undefined : await chooseTrack();
        if (yielding && issued.size) {
          // Foreground work takes priority. Return the completed subset now.
          // Main will resume the missing indices on software with fresh workers.
          pool = [];
          fail = undefined;
        } else if (software && remaining.length && !this.cancelledJobs.has(jobId)) {
          // abortPool retired the failed workers. New ones receive full
          // prepared media even when Main sent a continuation without bytes.
          encoderConfig = software;
          pool = this.ensureWorkers(Math.min(workerCount, remaining.length));
          fail = await runPool(remaining, software);
        }
      }
      if (fail) {
        return {
          requestId,
          jobId,
          ok: false,
          ...(fail.fallbackReason ? { fallbackReason: fail.fallbackReason } : {}),
          error: fail.error,
        };
      }
      if (!yielding && streamedCount + results.length + unsupportedSegments.length !== segments.length) {
        return {
          requestId,
          jobId,
          ok: false,
          error: `Direct batch returned ${results.length + unsupportedSegments.length}/${segments.length} segments.`,
        };
      }

      results.sort((a, b) => a.segmentIndex - b.segmentIndex);
      unsupportedSegments.sort((a, b) => a.segmentIndex - b.segmentIndex);
      const queueWaitMs = firstWorkerDispatchedAt !== null ? Math.max(0, firstWorkerDispatchedAt - dispatchStartAt) : 0;
      const tailWaitMs =
        pool.length > 1 && firstWorkerIdleAt !== null && lastWorkerIdleAt !== null
          ? Math.max(0, lastWorkerIdleAt - firstWorkerIdleAt)
          : 0;
      this.videoPool = {
        trackKey, encoderConfig,
        jobId,
        requestId,
        pool: new Set(pool),
        project: resolvedProject,
        workerMedia,
        rawMediaByAsset,
        workerMediaByAsset,
      };
      return {
        requestId,
        jobId,
        ok: true,
        workerCount,
        hardwareAccelerated: encoderConfig.hardwareAccelerated,
        codec: encoderConfig.codec,
        paintMs: totalPaintMs,
        encodeMs: totalEncodeMs,
        queueWaitMs,
        tailWaitMs,
        conversionMs, backpressureMs, flushMs, encoderStarts,
        ...(streamedCount && { streamedCount }),
        segments: results,
        ...(unsupportedSegments.length > 0 ? { unsupportedSegments } : {}),
      };
    } finally {
      if (this.activeJobId === jobId) this.activeJobId = null;
      this.cancelledJobs.delete(jobId);
    }
  }

  private async encodeRawFallbackSegment(
    requestId: string,
    jobId: string,
    rawSegment: NonNullable<ExportEncodeVideoBatchRequest['rawSegment']>,
    encoderConfig: DirectBatchWorkerEncoderConfig,
  ): Promise<ExportEncodeVideoBatchResult> {
    const { segmentIndex, width, height, encoding, frames } = rawSegment;
    this.activeJobId = jobId;
    const runs: Array<{ bytes: Uint8Array; repeatCount: number }> = [];
    for (const frameBytes of frames) {
      const prev = runs[runs.length - 1];
      if (prev && prev.bytes.byteLength === frameBytes.byteLength && equalFrameBytes(prev.bytes, frameBytes)) {
        prev.repeatCount++;
      } else {
        runs.push({ bytes: frameBytes, repeatCount: 1 });
      }
    }

    const encodePass = async (usePSkip: boolean): Promise<{
      avcC: Uint8Array<ArrayBuffer>;
      chunks: Uint8Array[];
      chunkSizes: number[];
      chunkFlags: number[];
      chunkRepeatCounts: number[];
      encodeMs: number;
    }> => {
      const encodedChunks: Uint8Array[] = [];
      const chunkSizes: number[] = [];
      const chunkFlags: number[] = [];
      const chunkRepeatCounts: number[] = [];
      let avcC: Uint8Array<ArrayBuffer> | null = null;
      let encodeError: Error | null = null;
      let lastTs = Number.NEGATIVE_INFINITY;
      let reordered = false;

      const encoder = openVideoEncoder({
        output: (chunk, metadata) => {
          if (metadata?.decoderConfig?.description) {
            const desc = metadata.decoderConfig.description;
            const src = ArrayBuffer.isView(desc)
              ? new Uint8Array(desc.buffer, desc.byteOffset, desc.byteLength)
              : new Uint8Array(desc);
            if (!avcC) {
              avcC = new Uint8Array(src);
            } else if (src.byteLength !== avcC.byteLength || src.some((b, i) => b !== avcC![i])) {
              encodeError = new Error('WebCodecs decoder configuration changed within raw fallback segment.');
              return;
            }
          }
          if (chunk.timestamp <= lastTs) reordered = true;
          else lastTs = chunk.timestamp;
          const bytes = new Uint8Array(chunk.byteLength);
          chunk.copyTo(bytes);
          encodedChunks.push(bytes);
          chunkSizes.push(bytes.byteLength);
          chunkFlags.push(chunk.type === 'key' ? 1 : 0);
        },
        error: (err) => {
          encodeError = err instanceof Error ? err : new Error(String(err));
        },
      });
      const cfg: AvcVideoEncoderConfig = {
        codec: encoderConfig.codec,
        width: encoderConfig.width,
        height: encoderConfig.height,
        framerate: encoderConfig.fps,
        bitrate: encoderConfig.bitrateKbps * 1_000,
        hardwareAcceleration: encoderConfig.hardwareAcceleration,
        latencyMode: 'realtime',
        avc: { format: 'avc' },
      };
      const frameDurationUs = Math.round(1_000_000 / encoderConfig.fps);
      let encodedIndex = 0;
      const encStart = performance.now();
      try {
        try { encoder.configure(cfg); }
        catch (error) { throw encoderFailure(error); }
        for (const run of runs) {
          if (this.cancelledJobs.has(jobId) || encodeError) break;
          let bitmap: ImageBitmap | null = null;
          if (encoding === 'png') {
            bitmap = await createImageBitmap(new Blob([run.bytes.slice()], { type: 'image/png' }));
          }
          try {
            const copies = usePSkip ? 1 : run.repeatCount;
            for (let copy = 0; copy < copies; copy++) {
              if (this.cancelledJobs.has(jobId) || encodeError) break;
              if (encoder.encodeQueueSize >= 8) {
                await new Promise<void>((resolve) => {
                  encoder.addEventListener('dequeue', () => resolve(), { once: true });
                  setTimeout(resolve, 15);
                });
              }
              const timestamp = Math.round((encodedIndex * 1_000_000) / encoderConfig.fps);
              const vf = bitmap
                ? new VideoFrame(bitmap, { timestamp, duration: frameDurationUs })
                : new VideoFrame(run.bytes, {
                    format: 'RGBA',
                    codedWidth: width,
                    codedHeight: height,
                    timestamp,
                    duration: frameDurationUs,
                  });
              try {
                encoder.encode(vf, { keyFrame: encodedIndex === 0 });
              } catch (error) {
                throw encoderFailure(error);
              } finally {
                vf.close();
              }
              chunkRepeatCounts.push(usePSkip ? run.repeatCount : 1);
              encodedIndex++;
            }
          } finally {
            bitmap?.close();
          }
        }
        if (this.cancelledJobs.has(jobId)) throw new Error('Raw fallback encoding cancelled.');
        await encoder.flush().catch(error => { throw encoderFailure(error); });
        if (encodeError) throw encoderFailure(encodeError);
        if (reordered) throw encoderFailure('WebCodecs emitted out-of-order B-frame timestamps.');
        if (!avcC) throw encoderFailure('WebCodecs did not emit avcC for raw fallback segment.');
        if (encodedChunks.length !== chunkRepeatCounts.length) {
          throw encoderFailure(
            `WebCodecs raw fallback chunk count mismatch: emitted ${encodedChunks.length} vs expected ${chunkRepeatCounts.length}.`,
          );
        }
        return {
          avcC,
          chunks: encodedChunks,
          chunkSizes,
          chunkFlags,
          chunkRepeatCounts,
          encodeMs: performance.now() - encStart,
        };
      } finally {
        try {
          if (encoder.state !== 'closed') encoder.close();
        } catch {
          /* ignore */
        }
      }
    };

    try {
      const hasRepeats = runs.length < frames.length;
      let pass = await encodePass(hasRepeats);
      if (hasRepeats) {
        let ok = canExpandAvccWithPSkip(pass.avcC);
        if (ok) {
          try {
            ok = Boolean(expandAvccGopWithPSkip(pass.avcC, pass.chunks.map((data, idx) => ({
              data,
              isSync: pass.chunkFlags[idx] === 1,
              repeatCount: pass.chunkRepeatCounts[idx]!,
            }))));
          } catch {
            ok = false;
          }
        }
        if (!ok) pass = await encodePass(false);
      }
      let totalBytes = 0;
      for (const c of pass.chunks) totalBytes += c.byteLength;
      const packed = new Uint8Array(totalBytes);
      let off = 0;
      for (const c of pass.chunks) {
        packed.set(c, off);
        off += c.byteLength;
      }
      return {
        requestId,
        jobId,
        ok: true,
        workerCount: 1,
        hardwareAccelerated: encoderConfig.hardwareAccelerated,
        codec: encoderConfig.codec,
        paintMs: 0,
        encodeMs: pass.encodeMs,
        segments: [
          {
            segmentIndex,
            avcC: pass.avcC,
            hardwareAccelerated: encoderConfig.hardwareAccelerated,
            codec: encoderConfig.codec,
            totalFrames: frames.length,
            uniqueFrames: runs.length,
            paintedFrames: frames.length,
            chunks: packed,
            chunkSizes: pass.chunkSizes,
            chunkFlags: pass.chunkFlags,
            chunkRepeatCounts: pass.chunkRepeatCounts,
          },
        ],
      };
    } catch (error) {
      return {
        requestId,
        jobId,
        ok: false,
        fallbackReason: error instanceof Error && 'fallbackReason' in error ? 'encoder-failed' : 'raw-fallback-encode-failed',
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      if (this.activeJobId === jobId) this.activeJobId = null;
    }
  }

  async encodePngBatch(message: PngBatchMessage): Promise<ExportEncodePngBatchResult> {
    return this.runSerialized(async () => {
      const isContinuation = 'previousRequestId' in message;
      const request = isContinuation ? applyPngOffsets(this.pngMedia?.request, message) : message;
      if (!request) return { ok: false, requestId: message.requestId, jobId: message.jobId,
        error: 'The prior PNG batch is no longer resident.' };
      return this.encodePngBatchInternal(request, isContinuation ? message : undefined);
    });
  }

  private async encodePngBatchInternal(request: ExportEncodePngBatchRequest, continuation?: PngOffsetRequest): Promise<ExportEncodePngBatchResult> {
    const { requestId, jobId, renderSettings, frames } = request;
    if (this.cancelledJobs.has(jobId)) {
      this.cancelledJobs.delete(jobId);
      return { requestId, jobId, ok: false, error: 'Job already cancelled.' };
    }
    if (typeof OffscreenCanvas === 'undefined') {
      return {
        requestId,
        jobId,
        ok: false,
        fallbackReason: 'offscreen-canvas-unavailable',
        error: 'OffscreenCanvas unavailable for direct PNG batch.',
      };
    }

    const workerMedia: Array<{ assetId: string; mimeType: string; bytes: Uint8Array }> = [];
    for (const entry of request.media) {
      if (this.cancelledJobs.has(jobId)) {
        this.cancelledJobs.delete(jobId);
        return { requestId, jobId, ok: false, error: 'Job already cancelled.' };
      }
      if (entry.mimeType === 'image/svg+xml') {
        const pngBytes = await rasterizeSvgToPngBytes(entry.bytes);
        if (!pngBytes) {
          return {
            requestId,
            jobId,
            ok: false,
            fallbackReason: 'svg-raster-failed',
            error: `Cannot rasterize SVG asset ${entry.assetId} for worker PNG batch.`,
          };
        }
        workerMedia.push({ assetId: entry.assetId, mimeType: 'image/png', bytes: pngBytes });
      } else {
        workerMedia.push({ assetId: entry.assetId, mimeType: entry.mimeType, bytes: entry.bytes });
      }
    }
    if (this.cancelledJobs.has(jobId)) {
      this.cancelledJobs.delete(jobId);
      return { requestId, jobId, ok: false, error: 'Job already cancelled.' };
    }

    const hwCores = typeof navigator !== 'undefined' && navigator.hardwareConcurrency
      ? navigator.hardwareConcurrency
      : 4;
    const maxWorkers = Math.min(MAX_BATCH_WORKERS, Math.max(2, Math.floor(hwCores / 2) || hwCores));
    // Partition into balanced chunks (at least 4 frames per chunk so work-stealing stays tight).
    const chunkCount = Math.max(1, Math.min(maxWorkers * 2, Math.ceil(frames.length / 4)));
    const chunkSize = Math.ceil(frames.length / chunkCount);
    const chunks: Array<{ chunkId: number; frames: ExportEncodePngBatchRequest['frames'] }> = [];
    for (let i = 0; i < frames.length; i += chunkSize) {
      chunks.push({ chunkId: chunks.length, frames: frames.slice(i, i + chunkSize) });
    }
    const workerCount = Math.max(1, Math.min(maxWorkers, chunks.length));
    const pool = this.ensureWorkers(workerCount);
    const previous = this.pngMedia;
    const previousPool = previous ? new Set(previous.pool) : undefined;
    this.evictWorkersFromPools(pool, { video: true, png: true });
    const singleWarmContinuation =
      continuation &&
      chunks.length === 1 &&
      pool.length === 1 &&
      previous?.projectId === request.project.id && previousPool?.has(pool[0]!);
    const retainIds: string[] = [];
    const entries = new Map<string, { mimeType: string; byteLength: number; sha256: string }>();
    let changed: typeof workerMedia = workerMedia;
    let reusable = false;
    const bounded = workerMedia.reduce((n, m) => n + m.bytes.byteLength, 0) <= 8 * 1024 * 1024;
    if (singleWarmContinuation && previous) {
      for (const [assetId, entry] of previous.entries) {
        retainIds.push(assetId);
        entries.set(assetId, entry);
      }
      changed = [];
      reusable = true;
    } else {
      // Large sequences retain only identities, not another copy of the media.
      // Restrict that optimization to consecutive batches of this exact job.
      changed = workerMedia.filter(entry => {
        const digest = mediaSha256(entry.bytes);
        const old = previous?.projectId === request.project.id ? previous.entries.get(entry.assetId) : undefined;
        if (old && (previous?.jobId === jobId || (bounded && previous?.bounded)) && old.mimeType === entry.mimeType && old.byteLength === entry.bytes.length &&
            old.sha256 === digest) {
          retainIds.push(entry.assetId);
          entries.set(entry.assetId, old);
          return false;
        }
        entries.set(entry.assetId, { mimeType: entry.mimeType, byteLength: entry.bytes.length, sha256: digest });
        return true;
      });
      reusable = entries.size === workerMedia.length && retainIds.length > 0;
    }
    this.activeJobId = jobId;

    const doneChunks: Array<{
      chunkId: number;
      paintedFrames: number;
      frameIndices: number[];
      frameUniqueMap: number[];
      uniquePngs: Uint8Array;
      uniquePngSizes: number[];
    }> = [];
    let totalPaintMs = 0;
    let totalEncodeMs = 0;
    let failure: { fallbackReason?: string; error: string } | null = null;
    let nextQueueIndex = 0;

    try {
      await new Promise<void>((resolve) => {
        let activeCount = pool.length;
        let settled = false;

        const finishAll = () => {
          if (settled) return;
          settled = true;
          for (const w of pool) {
            w.onmessage = null;
            w.onerror = null;
          }
          resolve();
        };

        const abortPool = (err: { fallbackReason?: string; error: string }) => {
          if (!failure) failure = err;
          // Terminate active pool workers immediately on error/abort so no crashed worker
          // or in-flight WebCodecs encoder leaks stale work into a subsequent batch.
          this.terminateWorkers(pool);
          finishAll();
        };

        const dispatchNext = (worker: Worker) => {
          if (failure || this.cancelledJobs.has(jobId)) {
            if (this.cancelledJobs.has(jobId) && !failure) {
              failure = { error: 'Batch PNG encoding cancelled.' };
            }
            activeCount--;
            if (activeCount <= 0) finishAll();
            return;
          }
          const idx = nextQueueIndex++;
          if (idx >= chunks.length) {
            activeCount--;
            if (activeCount <= 0) finishAll();
            return;
          }
          const task = chunks[idx]!;
          worker.postMessage({
            type: 'encode-png-chunk',
            jobId,
            chunkId: task.chunkId,
            width: renderSettings.width,
            height: renderSettings.height,
            frames: task.frames,
          } satisfies DirectBatchWorkerInMessage);
        };

        for (const worker of pool) {
          worker.onerror = (ev) => {
            abortPool({
              fallbackReason: 'worker-error',
              error: ev.message || 'Direct PNG batch worker crashed.',
            });
          };
          worker.onmessage = (ev: MessageEvent<DirectBatchWorkerOutMessage>) => {
            const msg = ev.data;
            if (msg.jobId !== jobId) return;
            if (msg.type === 'ready') {
              dispatchNext(worker);
              return;
            }
            if (msg.type === 'segment-failed' || msg.type === 'segment-unsupported') {
              abortPool({
                ...(msg.fallbackReason ? { fallbackReason: msg.fallbackReason } : {}),
                error: msg.error,
              });
              return;
            }
            if (msg.type === 'png-chunk-done') {
              totalPaintMs += msg.paintMs;
              totalEncodeMs += msg.encodeMs;
              doneChunks.push({
                chunkId: msg.chunkId,
                paintedFrames: msg.paintedFrames,
                frameIndices: msg.frameIndices,
                frameUniqueMap: msg.frameUniqueMap,
                uniquePngs: msg.uniquePngs,
                uniquePngSizes: msg.uniquePngSizes,
              });
              dispatchNext(worker);
            }
          };

          if (singleWarmContinuation) {
            const task = chunks[nextQueueIndex++]!;
            worker.postMessage({
              type: 'encode-png-continuation',
              ...continuation,
              chunkId: task.chunkId,
              width: renderSettings.width,
              height: renderSettings.height,
              frames: task.frames,
            } satisfies DirectBatchWorkerInMessage);
          } else {
            worker.postMessage({
              type: 'init',
              jobId,
              requestId,
              project: request.project,
              cameraMode: request.cameraMode,
              renderSettings: request.renderSettings,
              dialogueSilence: request.dialogueSilence,
              solidClear: request.solidClear,
              ...(reusable && previousPool?.has(worker)
                ? { media: changed, retainIds } : { media: workerMedia }),
              encoderConfig: null,
            } satisfies DirectBatchWorkerInMessage);
          }
        }
      });

      if (failure) {
        const fail = failure as { fallbackReason?: string; error: string };
        return {
          requestId,
          jobId,
          ok: false,
          ...(fail.fallbackReason ? { fallbackReason: fail.fallbackReason } : {}),
          error: fail.error,
        };
      }
      if (doneChunks.length !== chunks.length) {
        return {
          requestId,
          jobId,
          ok: false,
          error: `Direct PNG batch returned ${doneChunks.length}/${chunks.length} chunks.`,
        };
      }

      if (entries.size === workerMedia.length && entries.size) {
        const keep = request.project.shots.length === 1 && bounded && request.media.every(m => m.mimeType !== 'image/svg+xml');
        this.pngMedia = { jobId, bounded, projectId: request.project.id, pool: new Set(pool), entries,
          ...(keep && { request: { ...request, media: request.media.map(m => ({ ...m, bytes: m.bytes.slice() })) } }) };
      }
      doneChunks.sort((a, b) => a.chunkId - b.chunkId);
      const frameIndices: number[] = [];
      const frameUniqueMap: number[] = [];
      const uniquePngSizes: number[] = [];
      let totalPngBytes = 0;
      let paintedFrames = 0;
      for (const c of doneChunks) {
        totalPngBytes += c.uniquePngs.byteLength;
        paintedFrames += c.paintedFrames;
      }
      const uniquePngs = new Uint8Array(totalPngBytes);
      let byteOffset = 0;
      let uniqueBase = 0;
      for (const c of doneChunks) {
        uniquePngs.set(c.uniquePngs, byteOffset);
        byteOffset += c.uniquePngs.byteLength;
        for (const sz of c.uniquePngSizes) uniquePngSizes.push(sz);
        for (let i = 0; i < c.frameIndices.length; i++) {
          frameIndices.push(c.frameIndices[i]!);
          frameUniqueMap.push(uniqueBase + c.frameUniqueMap[i]!);
        }
        uniqueBase += c.uniquePngSizes.length;
      }

      return {
        requestId,
        jobId,
        ok: true,
        workerCount,
        paintedFrames,
        paintMs: totalPaintMs,
        encodeMs: totalEncodeMs,
        frameIndices,
        frameUniqueMap,
        uniquePngs,
        uniquePngSizes,
      };
    } finally {
      if (this.activeJobId === jobId) this.activeJobId = null;
      this.cancelledJobs.delete(jobId);
    }
  }

  dispose(): void {
    this.videoPool = undefined;
    this.pngMedia = undefined;
    for (const worker of this.workers) {
      try {
        worker.terminate();
      } catch {
        /* ignore */
      }
    }
    this.workers.length = 0;
  }
}
