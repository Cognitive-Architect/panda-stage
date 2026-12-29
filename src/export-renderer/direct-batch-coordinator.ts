import {
  selectH264LevelHex,
  applyPngOffsets, type PngBatchMessage, type PngOffsetRequest,
  type ExportEncodePngBatchRequest,
  type ExportEncodePngBatchResult,
  type ExportEncodeVideoBatchRequest,
  type ExportEncodeVideoBatchResult,
  type ExportEncodedVideoBatchSegment,
} from '../shared/export-types';
import type {
  DirectBatchWorkerEncoderConfig,
  DirectBatchWorkerInMessage,
  DirectBatchWorkerInitMessage,
  DirectBatchWorkerOutMessage,
} from './direct-batch.worker';

type AvcVideoEncoderConfig = VideoEncoderConfig & {
  avc?: { format: 'avc' | 'annexb' };
};

const MAX_BATCH_WORKERS = 8;

async function selectWebCodecsH264Config(
  width: number,
  height: number,
  fps: number,
  bitrateKbps: number,
): Promise<DirectBatchWorkerEncoderConfig | null> {
  if (typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') {
    return null;
  }
  const level = selectH264LevelHex(width, height, fps);
  const candidates: Array<{
    codec: string;
    hardwareAcceleration: 'prefer-hardware' | 'no-preference';
    hardwareAccelerated: boolean;
  }> = [
    { codec: `avc1.6400${level}`, hardwareAcceleration: 'prefer-hardware', hardwareAccelerated: true },
    { codec: `avc1.4D00${level}`, hardwareAcceleration: 'prefer-hardware', hardwareAccelerated: true },
    { codec: `avc1.4200${level}`, hardwareAcceleration: 'prefer-hardware', hardwareAccelerated: true },
    { codec: `avc1.6400${level}`, hardwareAcceleration: 'no-preference', hardwareAccelerated: false },
    { codec: `avc1.4200${level}`, hardwareAcceleration: 'no-preference', hardwareAccelerated: false },
  ];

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
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const url = URL.createObjectURL(new Blob([copy], { type: 'image/svg+xml' }));
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('SVG decode failed.'));
        el.src = url;
      });
      const w = Math.max(1, img.naturalWidth || img.width || 1);
      const h = Math.max(1, img.naturalHeight || img.height || 1);
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.drawImage(img, 0, 0, w, h);
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (!blob) return null;
      return new Uint8Array(await blob.arrayBuffer());
    } finally {
      URL.revokeObjectURL(url);
    }
  } catch {
    return null;
  }
}

function equalMediaBytes(a: Uint8Array, b: Uint8Array): boolean {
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
    projectId: string; pool: Set<Worker>; request?: ExportEncodePngBatchRequest;
    entries: Map<string, DirectBatchWorkerInitMessage['media'][number] & { bytes: Uint8Array<ArrayBuffer> }>;
  };
  private videoPool?: { jobId: string; requestId: string; pool: Set<Worker> };
  private readonly configCache = new Map<string, DirectBatchWorkerEncoderConfig | null>();
  private activeJobId: string | null = null;
  private cancelledJobs = new Set<string>();
  private serialChain: Promise<void> = Promise.resolve();

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.serialChain.then(fn, fn);
    this.serialChain = next.then(() => undefined, () => undefined);
    return next;
  }

  private terminateWorkers(targets: readonly Worker[]): void {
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

  async encodeBatch(request: ExportEncodeVideoBatchRequest): Promise<ExportEncodeVideoBatchResult> {
    return this.runSerialized(() => this.encodeBatchInternal(request));
  }

  private async encodeBatchInternal(request: ExportEncodeVideoBatchRequest): Promise<ExportEncodeVideoBatchResult> {
    this.pngMedia = undefined;
    const previous = this.videoPool;
    this.videoPool = undefined;
    const { requestId, jobId, renderSettings, bitrateKbps, segments } = request;
    if (this.cancelledJobs.has(jobId)) {
      this.cancelledJobs.delete(jobId);
      return { requestId, jobId, ok: false, error: 'Job already cancelled.' };
    }

    const cacheKey = `${renderSettings.width}x${renderSettings.height}@${renderSettings.fps}:${bitrateKbps}`;
    let encoderConfig = this.configCache.get(cacheKey);
    if (encoderConfig === undefined) {
      encoderConfig = await selectWebCodecsH264Config(
        renderSettings.width,
        renderSettings.height,
        renderSettings.fps,
        bitrateKbps,
      );
      this.configCache.set(cacheKey, encoderConfig);
    }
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

    // Prepare worker-safe media (rasterize SVG once on main thread if present).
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
            error: `Cannot rasterize SVG asset ${entry.assetId} for worker batch.`,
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
    // When using hardware ASIC, cap workers at 4 to avoid NVENC/QSV session limits;
    // on CPU OpenH264, scale up to 8 workers (1 per physical core on 8C/16T),
    // honoring caller cap (e.g., 2 workers during low-impact background idle pre-compilation).
    const defaultMaxWorkers = encoderConfig.hardwareAccelerated
      ? Math.min(4, hwCores)
      : Math.min(MAX_BATCH_WORKERS, Math.max(2, Math.floor(hwCores / 2) || hwCores));
    const maxWorkers = request.maxWorkers
      ? Math.min(defaultMaxWorkers, request.maxWorkers)
      : defaultMaxWorkers;
    const workerCount = Math.max(1, Math.min(maxWorkers, segments.length));
    const pool = this.ensureWorkers(workerCount);
    this.activeJobId = jobId;

    const results: ExportEncodedVideoBatchSegment[] = [];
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
              failure = { error: 'Batch video encoding cancelled.' };
            }
            activeCount--;
            if (activeCount <= 0) finishAll();
            return;
          }
          const idx = nextQueueIndex++;
          if (idx >= segments.length) {
            activeCount--;
            if (activeCount <= 0) finishAll();
            return;
          }
          worker.postMessage({
            type: 'encode-segment',
            jobId,
            segment: segments[idx]!,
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
              results.push({
                segmentIndex: msg.segmentIndex,
                avcC: msg.avcC,
                hardwareAccelerated: msg.hardwareAccelerated,
                codec: msg.codec,
                totalFrames: msg.totalFrames,
                uniqueFrames: msg.uniqueFrames,
                paintedFrames: msg.paintedFrames,
                chunks: msg.chunks,
                chunkSizes: msg.chunkSizes,
                chunkFlags: msg.chunkFlags,
                chunkRepeatCounts: msg.chunkRepeatCounts,
              });
              dispatchNext(worker);
            }
          };

          // A serial continuation from the same frozen Main invocation may
          // skip loading media again. New workers and interrupted turns reload.
          if (previous?.jobId === jobId && request.previousRequestId === previous.requestId && previous.pool.has(worker)) {
            dispatchNext(worker);
            continue;
          }
          worker.postMessage({
            type: 'init',
            jobId,
            project: request.project,
            cameraMode: request.cameraMode,
            renderSettings: request.renderSettings,
            dialogueSilence: request.dialogueSilence,
            solidClear: request.solidClear,
            media: workerMedia,
            encoderConfig,
          } satisfies DirectBatchWorkerInitMessage);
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
      if (results.length !== segments.length) {
        return {
          requestId,
          jobId,
          ok: false,
          error: `Direct batch returned ${results.length}/${segments.length} segments.`,
        };
      }

      results.sort((a, b) => a.segmentIndex - b.segmentIndex);
      this.videoPool = { jobId, requestId, pool: new Set(pool) };
      return {
        requestId,
        jobId,
        ok: true,
        workerCount,
        hardwareAccelerated: encoderConfig.hardwareAccelerated,
        codec: encoderConfig.codec,
        paintMs: totalPaintMs,
        encodeMs: totalEncodeMs,
        segments: results,
      };
    } finally {
      if (this.activeJobId === jobId) this.activeJobId = null;
      this.cancelledJobs.delete(jobId);
    }
  }

  async encodePngBatch(message: PngBatchMessage): Promise<ExportEncodePngBatchResult> {
    return this.runSerialized(async () => {
      this.videoPool = undefined;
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
    this.pngMedia = undefined;
    const singleWarmContinuation =
      continuation &&
      chunks.length === 1 &&
      pool.length === 1 &&
      previous?.projectId === request.project.id && previous.pool.has(pool[0]!);
    const retainIds: string[] = [];
    const entries = new Map<string, DirectBatchWorkerInitMessage['media'][number] & { bytes: Uint8Array<ArrayBuffer> }>();
    let changed: typeof workerMedia = workerMedia;
    let reusable = false;
    if (singleWarmContinuation && previous) {
      for (const [assetId, entry] of previous.entries) {
        retainIds.push(assetId);
        entries.set(assetId, entry);
      }
      changed = [];
      reusable = true;
    } else {
      const bounded = workerMedia.reduce((n, m) => n + m.bytes.byteLength, 0) <= 8 * 1024 * 1024;
      changed = bounded ? workerMedia.filter(entry => {
        const old = previous?.projectId === request.project.id ? previous.entries.get(entry.assetId) : undefined;
        if (old && old.mimeType === entry.mimeType && old.bytes.length === entry.bytes.length &&
            equalMediaBytes(old.bytes, entry.bytes)) {
          retainIds.push(entry.assetId);
          entries.set(entry.assetId, old);
          return false;
        }
        entries.set(entry.assetId, { ...entry, bytes: entry.bytes.slice() });
        return true;
      }) : workerMedia;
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
            if (msg.type === 'segment-failed') {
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
              ...(reusable && previous?.pool.has(worker)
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
        const keep = request.project.shots.length === 1 && request.media.every(m => m.mimeType !== 'image/svg+xml');
        this.pngMedia = { projectId: request.project.id, pool: new Set(pool), entries,
          ...(keep && { request: { ...request, media: request.media.map(m => ({ ...m, bytes: entries.get(m.assetId)!.bytes })) } }) };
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
