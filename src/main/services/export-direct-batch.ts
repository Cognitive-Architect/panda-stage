import { createHash } from 'node:crypto';
import { link, lstat, mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { availableParallelism, freemem } from 'node:os';
import { setImmediate } from 'node:timers/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { evaluateAnimationTrackAtTime } from '../../domain/evaluate-animation-core';
import { normalizeShotTimeMs } from '../../domain/evaluate-shot-at-time';
import type { Shot } from '../../domain/models';
import { approvedShotIds } from '../../domain/services/ShotFinalService';
import { frameIndexForTimeMs, resolveExportFrameAuthoringTime } from '../../domain/timeline/frame-grid';
import type { ExportSegmentEvidence, SegmentEvidenceRow, SegmentRecoveryRange, SegmentRedrawReasons } from '../../shared/export-production-check';
import type { ExportRenderSettings } from '../../shared/export-output-profile';
import type {
  ExportEncodePngBatchRequest,
  ExportEncodePngBatchResult,
  ExportEncodeVideoBatchRequest,
  ExportEncodeVideoBatchResult,
  ExportEncodedVideoBatchSegment,
  AcceptVideoSegment,
  ExportVideoBatchSegmentSpec,
  ProjectFrameScheduleEntry,
} from '../../shared/export-types';
import { expandAvccGopWithPSkip, type AvccUniqueFrameRun } from '../../shared/h264-pskip';
import type { ProductionCacheManager } from './ProductionCacheManager';
import type { FrozenExportInput } from './ExportPreparationService';
import type { FrameFileSystem } from './FileSystemService';
import { prepareRepeatFrame } from './export-repeat-frame';
import type { VerifiedSegmentSlot } from './export-independent-mp4';
import {
  existingCacheFolder,
  MAX_EXPORT_SEGMENTS,
  readSegmentSlots,
  segmentReadBatchSize,
  SEGMENT_CACHE_BYTES,
} from './export-cache-budget';
import { EncodedExportCheckpoint, stageTrack, stampDeliveryTime } from './export-encoded-checkpoint';
import { frozenVisualInputs, pictureSettings, shotVisualInputs } from './export-visual-inputs';
import { inspectIndependentMp4Bytes } from './mp4-inspector';
import { buildFaststartMp4, concatIndependentMp4Files } from './mp4-muxer';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export const directSegmentKey = (owner: string, key: string) => 'direct-segment:' + owner + ':' + key;

const DEFAULT_MAX_IN_MEMORY_SEGMENT_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_PENDING_SAVE_BYTES = 32 * 1024 * 1024;

function estimateSegmentWorkCost(plan: DirectBatchSegmentPlan, shotById: ReadonlyMap<string, Shot>): number {
  const shot = shotById.get(plan.shotId);
  let weight = 1;
  if (shot) {
    weight += Math.min(shot.layers.length, 16) * 0.12;
    if (shot.camera && shot.camera.mode !== 'static') weight += 0.45;
    for (const layer of shot.layers) {
      if (layer.shotMotion && (layer.shotMotion.tracks.length > 0 || layer.shotMotion.graphicBasis || layer.shotMotion.adaptiveBasis)) {
        weight += 0.15;
      }
      if (layer.source.kind === 'character') weight += 0.2;
    }
  } else if (plan.imageIds?.length) {
    weight += Math.min(plan.imageIds.length, 16) * 0.08;
  }
  return plan.count * weight;
}

async function ownedFolder(folder: string): Promise<boolean> {
  try {
    await mkdir(folder, { recursive: true });
    const info = await lstat(folder);
    return info.isDirectory() && !info.isSymbolicLink();
  } catch {
    return false;
  }
}

export interface DirectBatchSegmentPlan {
  readonly segmentIndex: number;
  readonly localStartMs?: number;
  readonly from: number;
  readonly count: number;
  readonly shotId: string;
  readonly name: string;
  readonly cacheKey: string;
  readonly cacheable: boolean;
  readonly priority: boolean;
  readonly spec: ExportVideoBatchSegmentSpec;
  readonly imageIds?: readonly string[];
}

export interface DirectBatchRunResult {
  readonly status: 'completed';
  readonly totalFrames: number;
  readonly paintedFrames: number;
  readonly discardedPaintedFrames: number;
  readonly uniqueFrames: number;
  readonly pskipFrames: number;
  readonly encodedSegmentsReused: number;
  readonly encodedFramesReused: number;
  readonly workerCount: number;
  readonly hardwareAccelerated: boolean;
  readonly codec: string;
  readonly closedStarts: number[];
  readonly segmentEvidence: ExportSegmentEvidence;
  readonly segmentRecoveryRanges: SegmentRecoveryRange[];
  readonly segmentRedrawReasons: SegmentRedrawReasons;
  readonly fallbackSegments?: ReadonlyArray<{
    readonly segmentIndex: number;
    readonly shotId: string;
    readonly fromFrame: number;
    readonly endFrameExclusive: number;
    readonly reason: string;
  }>;
  readonly renderedByShot: ReadonlyMap<string, number>;
  readonly intervals: Record<string, number>;
  readonly paintMs: number;
  readonly encodeMs: number;
}

export interface DirectBatchFallbackResult {
  readonly status: 'fallback';
  readonly reason: string;
}

function resolveAdaptiveDirectGopSize(totalFrames: number, fps: number): number {
  const maxGop = fps * 2;
  if (totalFrames <= fps * 8) {
    // Short clips (<= 8s): split finely (min 12 frames) so up to 8 workers stay saturated.
    return Math.max(12, Math.min(fps, Math.ceil(totalFrames / 8)));
  }
  if (totalFrames <= fps * 180) {
    // Medium clips (<= 3 min): 1-second closed GOPs for 8-worker work stealing + crisp seeking.
    return fps;
  }
  return maxGop;
}

function shotSegmentInputs(shot: Shot, cameraMode: FrozenExportInput['candidate']['cameraMode']) {
  const canSample =
    cameraMode === 'static' &&
    (!shot.camera || shot.camera.mode === 'static' || shot.camera.mode === 'manual') &&
    !shot.retainedBeyondDuration &&
    !shot.layers.some(
      (layer) => layer.endEffectorLocks?.length || layer.parentKeys?.length || layer.parentAttachment,
    );
  const samples: Array<{ track: Parameters<typeof evaluateAnimationTrackAtTime>[0]; image: boolean }> = [];
  const layers = shot.layers.map((layer) => {
    const motion = layer.shotMotion;
    if (!canSample || !motion || motion.graphicBasis || motion.adaptiveBasis || motion.nodeBases) return layer;
    const tracks = motion.tracks.map((track) => {
      if (track.target.kind !== 'layer' || !track.property.startsWith('transform.')) return track;
      samples.push({ track, image: layer.source.kind === 'asset' });
      return { ...track, keys: [] };
    });
    return { ...layer, shotMotion: { ...motion, tracks } };
  });
  const fixed = hash({ ...shot, layers });
  return (times: number[]) =>
    hash([
      fixed,
      times,
      samples.map(({ track, image }) => {
        const values = times.map((t) =>
          evaluateAnimationTrackAtTime(
            track,
            image
              ? resolveExportFrameAuthoringTime(t, shot.durationMs)
              : normalizeShotTimeMs(t, shot.durationMs),
          ),
        );
        return image ? ['image-frame', values] : values;
      }),
    ]);
}

/**
 * Partition the frozen export schedule into adaptive shot-aligned closed GOP segments
 * with deterministic per-segment cache identities for Track A (Direct WebCodecs).
 */
export async function planDirectBatchSegments(
  input: FrozenExportInput,
  shots: readonly Shot[],
  frames: Iterable<ProjectFrameScheduleEntry>,
  totalFrames: number,
  route: string,
  encoderIdentity: string,
  fontEnvironment?: string,
  signal?: AbortSignal,
  drawingKeys?: Map<string, string>,
): Promise<DirectBatchSegmentPlan[] | undefined> {
  return planDirectSegmentLayout(input.candidate, frozenVisualInputs(input, [...shots], fontEnvironment),
    frames, totalFrames, route, encoderIdentity, signal, drawingKeys);
}

/** Share the segment keys with preflight. Delivery still checks frozen media above and verifies every restored file. */
export async function planDirectSegmentLayout(
  candidate: FrozenExportInput['candidate'],
  visual: ReturnType<typeof frozenVisualInputs>,
  frames: Iterable<ProjectFrameScheduleEntry>,
  totalFrames: number,
  route: string,
  encoderIdentity: string,
  signal?: AbortSignal,
  drawingKeys?: Map<string, string>,
): Promise<DirectBatchSegmentPlan[] | undefined> {
  const settings = pictureSettings(candidate.renderSettings);
  const fps = settings.fps;
  const gopSize = resolveAdaptiveDirectGopSize(totalFrames, fps);
  const maxGop = fps * 2;
  const cacheableAll = !visual.reason;
  const images = cacheableAll ? Object.fromEntries([...visual.images].map(([id, value]) => [id, value.join(':')])) : undefined;
  const assets = drawingKeys && new Map(candidate.project.assets.map(asset => [asset.id, asset]));
  let shotFingerprint: string | undefined;
  let drawingAt: ReturnType<typeof prepareRepeatFrame>;
  const sources = new Map((visual.visualShots ?? []).map((s) => [s.id, s]));
  const originals = new Map(candidate.project.shots.map((s) => [s.id, s]));
  const approved = approvedShotIds(candidate.project);

  const layout: DirectBatchSegmentPlan[] = [];
  let index = 0;
  let currentShotId: string | undefined;
  let currentCommon = '';
  let scoped: ReturnType<typeof shotVisualInputs>;
  let keyFor: ((times: number[]) => string) | undefined;
  let shotGroups: ProjectFrameScheduleEntry[][] = [];

  const flushShot = async () => {
    if (!shotGroups.length || !currentShotId) return true;
    // Avoid 1-2 frame trailing stubs if they fit inside the 2s cap of their neighbor.
    if (shotGroups.length > 1 && shotGroups[shotGroups.length - 1]!.length < 3) {
      const tail = shotGroups[shotGroups.length - 1]!;
      const prev = shotGroups[shotGroups.length - 2]!;
      if (prev.length + tail.length <= maxGop) {
        prev.push(...shotGroups.pop()!);
      }
    }
    for (const group of shotGroups) {
      if (layout.length >= MAX_EXPORT_SEGMENTS) return false;
      const segmentIndex = layout.length;
      const times = group.map((f) => f.shotLocalTimeMs);
      const compositionTimes = group.some(f => f.compositionSampleTimeMs !== undefined)
        ? group.map(f => f.compositionSampleTimeMs ?? f.shotLocalTimeMs) : undefined;
      signal?.throwIfAborted();
      const memoKey = shotFingerprint && hash([shotFingerprint, times, compositionTimes]);
      let drawingKey = memoKey ? drawingKeys?.get(memoKey) : undefined;
      if (!drawingKey && drawingAt) {
        let drawings: (string | undefined)[] | undefined;
        try { drawings = times.map(drawingAt); }
        catch { drawingAt = undefined; }
        if (drawings?.every(Boolean)) {
          drawingKey = hash(['direct-webcodecs-drawings-v1', currentCommon, drawings, compositionTimes]);
          if (memoKey && drawingKeys) {
            if (drawingKeys.size >= MAX_EXPORT_SEGMENTS) drawingKeys.delete(drawingKeys.keys().next().value!);
            drawingKeys.set(memoKey, drawingKey);
          }
        }
        await setImmediate();
      }
      // Unsupported effects or incomplete samples retain the authored inputs.
      const cacheKey = cacheableAll && keyFor
        ? drawingKey ?? hash(['direct-webcodecs-seg-v2', currentCommon, keyFor(times), compositionTimes])
        : hash(['direct-webcodecs-ephemeral', currentShotId, segmentIndex, times]);
      layout.push({
        segmentIndex,
        from: group[0]!.frameIndex,
        localStartMs: times[0],
        count: group.length,
        shotId: currentShotId,
        name: `segment-${String(segmentIndex).padStart(3, '0')}.mp4`,
        cacheKey,
        cacheable: cacheableAll,
        priority: cacheableAll && approved.has(currentShotId),
        ...(scoped && { imageIds: scoped.imageIds }),
        spec: {
          segmentIndex,
          frames: group.map((f) => ({
            frameIndex: f.frameIndex,
            timeMs: f.sourceTimeMs ?? f.timeMs,
            shotId: f.shotId,
            shotLocalTimeMs: f.shotLocalTimeMs,
            ...(f.compositionSampleTimeMs !== undefined && { compositionSampleTimeMs: f.compositionSampleTimeMs }),
          })),
        },
      });
    }
    shotGroups = [];
    return true;
  };

  for (const frame of frames) {
    if (frame.frameIndex !== index) return undefined;
    if (frame.shotId !== currentShotId) {
      if (!await flushShot()) return undefined;
      currentShotId = frame.shotId;
      const sourceShot = sources.get(frame.shotId) ?? originals.get(frame.shotId);
      const originalShot = originals.get(frame.shotId);
      if (!sourceShot || !originalShot) return undefined;
      try { scoped = cacheableAll ? shotVisualInputs(candidate, visual, originalShot) : undefined; }
      catch { scoped = undefined; }
      currentCommon = hash([
        'direct-webcodecs-common-v2',
        scoped?.common ?? visual.common,
        route,
        encoderIdentity,
        settings,
      ]);
      keyFor = shotSegmentInputs(sourceShot, candidate.cameraMode);
      try { drawingAt = images ? prepareRepeatFrame(candidate, originalShot, images, visual.fontSession) : undefined; }
      catch { drawingAt = undefined; }
      // Reuse only successful drawing digests for self-contained bitmap shots.
      // Keep the original shot and its voice evidence, not the normalized mix.
      shotFingerprint = drawingAt && assets && scoped && originalShot.layers.every(l => l.source.kind === 'asset')
        ? hash([currentCommon, visual.common, originalShot, originalShot.audioClips.map(({ assetId }) =>
          [assets.get(assetId), candidate.dialogueSilence?.[assetId]])])
        : undefined;
    }
    const bucket = Math.floor(frameIndexForTimeMs(frame.shotLocalTimeMs, fps) / gopSize);
    const active = shotGroups[shotGroups.length - 1];
    const prevBucket = active
      ? Math.floor(frameIndexForTimeMs(active[0]!.shotLocalTimeMs, fps) / gopSize)
      : -1;
    if (!active || prevBucket !== bucket || active.length >= gopSize) {
      shotGroups.push([frame]);
    } else {
      active.push(frame);
    }
    index++;
  }
  if (!await flushShot()) return undefined;
  return index === totalFrames && layout.length >= 1 ? layout : undefined;
}

function unpackEncodedSegmentRuns(seg: ExportEncodedVideoBatchSegment): AvccUniqueFrameRun[] | null {
  const count = seg.chunkSizes.length;
  if (
    count === 0 ||
    seg.chunkFlags.length !== count ||
    seg.chunkRepeatCounts.length !== count
  ) {
    return null;
  }
  const runs: AvccUniqueFrameRun[] = [];
  let offset = 0;
  let totalExpanded = 0;
  for (let i = 0; i < count; i++) {
    const size = seg.chunkSizes[i]!;
    if (offset + size > seg.chunks.byteLength) return null;
    const repeatCount = seg.chunkRepeatCounts[i]!;
    totalExpanded += repeatCount;
    runs.push({
      data: seg.chunks.subarray(offset, offset + size),
      isSync: (seg.chunkFlags[i]! & 1) === 1,
      repeatCount,
    });
    offset += size;
  }
  if (offset !== seg.chunks.byteLength || totalExpanded !== seg.totalFrames) return null;
  return runs;
}

/**
 * Track A end-to-end execution in Main:
 * 1. Restores & verifies any matching cached segments from disk (`0.02 ms` each).
 * 2. Dispatches only missing closed GOPs in bounded zero-copy batches to the single
 *    hidden Chromium window's multi-worker WebCodecs pool.
 * 3. Expands held frames via spec-compliant 8-byte H.264 P-Skip slices, muxes each
 *    segment into `+faststart` MP4 in-process, verifies IDR/clock/avcC parity, retains
 *    durable cache slots, and joins into `outputPath` with 0 FFmpeg video processes.
 */
export async function runDirectWebCodecsBatch(options: {
  readonly jobId: string;
  readonly idle?: boolean;
  readonly maxWorkers?: number;
  readonly maxPendingSaveBytes?: number;
  readonly maxInMemorySegmentBytes?: number;
  readonly beforeBatch?: () => Promise<void> | undefined;
  readonly drawingMode?: () => 'quiet' | 'balanced' | 'full' | 'playback';
  readonly onRetainedIdleSegment?: (range: {
    readonly shotId: string;
    readonly fromFrame: number;
    readonly endFrameExclusive: number;
    readonly source: 'retained' | 'restored';
  }) => void;
  readonly input: FrozenExportInput;
  readonly layout: readonly DirectBatchSegmentPlan[];
  readonly idleOrder?: readonly DirectBatchSegmentPlan[];
  readonly verifiedSlot?: (slot: VerifiedSegmentSlot, kind: 'read' | 'written' | 'stale-write') => void;
  readonly directory: string;
  readonly outputPath: string;
  readonly cacheRoot?: string;
  readonly cacheOwner?: string;
  readonly productionCache?: ProductionCacheManager;
  readonly cachePlan?: { slotLimit: number; writes: number };
  readonly bitrateKbps: number;
  readonly solidClear: boolean;
  readonly media: ExportEncodeVideoBatchRequest['media'];
  readonly renderSettings: ExportRenderSettings;
  readonly streamSegments?: boolean;
  readonly shouldYield?: () => boolean;
  readonly encodeDirectVideoBatch: (
    request: Omit<ExportEncodeVideoBatchRequest, 'requestId'>,
    signal?: AbortSignal,
    accept?: AcceptVideoSegment,
  ) => Promise<ExportEncodeVideoBatchResult>;
  readonly renderFallbackSegment?: (
    spec: ExportVideoBatchSegmentSpec,
    reason: string,
    encoderProfile: { readonly codec: string; readonly hardwareAccelerated: boolean },
    signal?: AbortSignal,
  ) => Promise<ExportEncodedVideoBatchSegment | null>;
  readonly fs: Pick<FrameFileSystem, 'cleanupFinalOutputStaging'>;
  readonly signal: AbortSignal;
  readonly verifyRoute: () => boolean;
  readonly onProgress?: (completedFrames: number, painted?: number, workers?: number) => void;
}): Promise<DirectBatchRunResult | DirectBatchFallbackResult> {
  const task = options.productionCache?.beginSegmentTask();
  try {
    return await runSegmentTask(options, task);
  } finally {
    await task?.finish().catch(() => undefined);
  }
}

async function runSegmentTask(options: Parameters<typeof runDirectWebCodecsBatch>[0],
  task: ReturnType<ProductionCacheManager['beginSegmentTask']> | undefined): Promise<DirectBatchRunResult | DirectBatchFallbackResult> {
  const {
    jobId,
    idle = false,
    maxWorkers,
    maxPendingSaveBytes = DEFAULT_MAX_PENDING_SAVE_BYTES,
    maxInMemorySegmentBytes = DEFAULT_MAX_IN_MEMORY_SEGMENT_BYTES,
    beforeBatch,
    onRetainedIdleSegment,
    input,
    layout,
    directory,
    outputPath,
    cacheRoot,
    cacheOwner,
    cachePlan,
    bitrateKbps,
    solidClear,
    media,
    renderSettings,
    encodeDirectVideoBatch,
    fs,
    signal,
    verifyRoute,
    onProgress,
  } = options;

  const started = performance.now();
  const { width, height, fps } = renderSettings;
  const totalFrames = layout.reduce((sum, s) => sum + s.count, 0);
  const slotLimit = cachePlan?.slotLimit ?? MAX_EXPORT_SEGMENTS;
  let remainingWrites = cachePlan?.writes ?? MAX_EXPORT_SEGMENTS;
  const privateCache =
    cacheRoot && slotLimit > 0 && (await ownedFolder(cacheRoot)) && (await ownedFolder(path.join(cacheRoot, 'segments')))
      ? path.join(cacheRoot, 'segments')
      : undefined;

  // Match existing segment cache slots + detect same-job identical segments.
  const records = privateCache ? await readSegmentSlots(cacheRoot!) : [];
  const shared = cacheOwner && options.productionCache
    ? await options.productionCache.open().then(() => options.productionCache!.budgetBytes > 0 ? options.productionCache : undefined, () => undefined) : undefined;
  const descriptor = (plan: DirectBatchSegmentPlan) => ({
    key: directSegmentKey(cacheOwner!, plan.cacheKey), projectId: cacheOwner!, authorizationScope: cacheOwner!,
    category: 'video-segment' as const, dependencyHash: plan.cacheKey, pipelineVersion: 'direct-segment-v1',
    deliverySpecHash: [width, height, fps, bitrateKbps, solidClear].join('/'), extension: 'mp4',
    allowCrossEpisodeReuse: false, recomputeCostMs: plan.count * (plan.priority ? 50 : 15),
    isPreview: Boolean(input.candidate.scope && input.candidate.scope.kind !== 'project'),
  });
  const receipt = shared && task ? input.segmentReceipt : undefined;
  const completed = await receipt?.load().catch(() => undefined);
  const segmentLimit = shared ? Math.max(1, shared.budgetBytes) : SEGMENT_CACHE_BYTES;
  let sharedWriteBytes = cachePlan ? Math.max(0, cachePlan.writes * SEGMENT_CACHE_BYTES) : segmentLimit;
  // Prediction accounting uses a different namespace from legacy numbered slots.
  const sharedSlot = (key: string) => -2 - parseInt(hash(key).slice(0, 12), 16);
  const compareSlots = (a: number, b: number) => {
    const left = records[a];
    const right = records[b];
    if (!left || !right) return Number(Boolean(left)) - Number(Boolean(right));
    if (left.priority !== right.priority) return Number(left.priority) - Number(right.priority);
    return left.modified - right.modified;
  };
  const free = new Set(
    Array.from({ length: MAX_EXPORT_SEGMENTS }, (_, i) => i)
      .sort((a, b) => compareSlots(b, a))
      .slice(0, slotLimit),
  );
  const seenKeys = new Map<string, number>();
  const slotAssignments: Array<{
    readonly plan: DirectBatchSegmentPlan;
    hit: boolean;
    slot: number;
    repeatOf?: number;
    sharedHit?: boolean;
  }> = [];

  for (const plan of layout) {
    if (!plan.cacheable) {
      slotAssignments.push({ plan, hit: false, slot: -1 });
      continue;
    }
    const repeatOf = seenKeys.get(plan.cacheKey);
    if (repeatOf !== undefined) {
      slotAssignments.push({ plan, hit: true, slot: -1, repeatOf });
      continue;
    }
    seenKeys.set(plan.cacheKey, plan.segmentIndex);
    if (completed && shared && task && !shared.indexed(descriptor(plan).key, cacheOwner!)) {
      signal.throwIfAborted();
      const record = descriptor(plan);
      const digest = completed[hash(record)];
      if (digest) await task.recover(record, digest).catch(() => false);
    }
    if (shared?.indexed(descriptor(plan).key, cacheOwner!)) {
      slotAssignments.push({ plan, hit: true, slot: sharedSlot(plan.cacheKey), sharedHit: true });
      continue;
    }
    const slot = records.findIndex((rec, idx) => free.has(idx) && rec && rec.key === plan.cacheKey);
    if (slot >= 0) {
      free.delete(slot);
      slotAssignments.push({ plan, hit: true, slot });
    } else {
      slotAssignments.push({ plan, hit: false, slot: -1 });
    }
  }
  const unused = [...free].sort(compareSlots);
  for (const item of slotAssignments) {
    if (!item.hit && item.plan.cacheable) {
      item.slot = unused.shift() ?? -1;
    }
  }

  const renderedByShot = new Map<string, number>();
  const rows: SegmentEvidenceRow[] = slotAssignments.map(({ plan, slot, hit, repeatOf }) => {
    const estimated = repeatOf !== undefined ? 'same-job' : hit ? 'retained' : shared || slot >= 0 ? 'no-indexed-match' : 'slot-budget';
    return {
      shotId: plan.shotId, fromFrame: plan.from, endFrameExclusive: plan.from + plan.count,
      cacheIdentity: plan.cacheKey, estimated, outcome: 'encoded',
      redrawReason: estimated === 'same-job' ? 'repeat-link-unavailable' :
        estimated === 'retained' ? 'checkpoint-verification' : estimated,
      retention: !plan.cacheable ? 'not-eligible' : !privateCache && !shared ? 'cache-unavailable' :
        !shared && slot < 0 ? 'slot-budget' : 'write-budget',
    };
  });
  const reused = (plan: DirectBatchSegmentPlan, source: 'same-job' | 'retained', bytes?: number) => {
    const row = rows[plan.segmentIndex]!;
    row.outcome = source;
    row.retention = source === 'same-job' ? 'same-job-only' : 'retained-read';
    row.bytes = bytes;
    delete row.redrawReason;
  };
  let signature: string | undefined;
  let encodedSegmentsReused = 0;
  let encodedFramesReused = 0;
  let completedFrames = 0;
  const restoredSet = new Set<number>();
  const writtenSegmentPaths = new Set<string>();
  const inMemorySegments = new Map<string, Uint8Array>();
  let inMemorySegmentBytes = 0;
  const keepInMemory = (name: string, bytes: Uint8Array): boolean => {
    if (layout.length <= 1) return false;
    if (inMemorySegmentBytes + bytes.byteLength > maxInMemorySegmentBytes) return false;
    inMemorySegments.set(name, bytes);
    inMemorySegmentBytes += bytes.byteLength;
    return true;
  };
  const cleanupWrittenSegments = async () => {
    inMemorySegments.clear();
    inMemorySegmentBytes = 0;
    await Promise.all(
      Array.from(writtenSegmentPaths, (segPath) => unlink(segPath).catch(() => undefined)),
    );
    writtenSegmentPaths.clear();
    await fs.cleanupFinalOutputStaging(outputPath);
  };

  // 1. Verify staged bytes and decoder configuration before claiming a hit.
  const candidateRestores = slotAssignments.filter((item) => item.hit && (item.sharedHit || (item.slot >= 0 && privateCache)));
  const batchSize = segmentReadBatchSize();
  const missingSpecs: ExportVideoBatchSegmentSpec[] = [];
  // Continuations share one frozen media set. Use the union of every
  // missing segment, including late batches, or keep all if any scope is unknown.
  let neededImages: Set<string> | undefined = new Set();
  const sameJobPendingLinks: Array<{ plan: DirectBatchSegmentPlan; repeatOf: number }> = [];
  const enqueue = (plan: DirectBatchSegmentPlan) => {
    missingSpecs.push(plan.spec);
    if (!plan.imageIds) neededImages = undefined;
    else if (neededImages) for (const id of plan.imageIds) neededImages.add(id);
  };

  // During a quick edit, start the known misses without waiting for unrelated
  // cache reads. Verification can add repairs, never remove a queued segment.
  const overlap = !idle && candidateRestores.length > 0 && slotAssignments.some(item => !item.hit) &&
    options.drawingMode?.() === 'balanced' && freemem() > 4 * 1024 ** 3;
  const restore = async () => {
    while (candidateRestores.length) {
      signal.throwIfAborted();
      await Promise.all(candidateRestores.splice(0, batchSize).map(async (item) => {
        const segPath = path.join(directory, item.plan.name);
        let size = 0;
        let restoredBytes: Uint8Array | undefined;
        let digest: string | undefined;
        const inspect = (bytes: Uint8Array) => {
          const sig = inspectIndependentMp4Bytes(bytes, { fps, width, height, frameCount: item.plan.count, keyFrames: [0] });
          if (signature && sig !== signature) throw new Error('Segment decoder mismatch.');
          signature ??= sig;
          size = bytes.byteLength;
          restoredBytes = bytes;
        };
        if (item.sharedHit && shared) {
          const hit = await task!.get(descriptor(item.plan)).catch(() => undefined);
          if (!hit?.hit || signal.aborted) return;
          try { inspect(hit.bytes); } catch { return; }
          digest = hit.record.contentSha256;
        } else {
          const folder = path.join(privateCache!, String(item.slot));
          if (!(await existingCacheFolder(folder))) return;
          const checkpoint = new EncodedExportCheckpoint(folder, item.plan.cacheKey, SEGMENT_CACHE_BYTES, cacheOwner, item.plan.priority);
          if (!await checkpoint.restore(segPath, signal, false, inspect)) return;
          digest = checkpoint.verifiedDigest;
        }
        try {
          const inRam = restoredBytes && keepInMemory(item.plan.name, restoredBytes);
          if (item.sharedHit && restoredBytes && !inRam) await writeFile(segPath, restoredBytes, { signal, flag: 'wx' });
          if (!item.sharedHit || !inRam) writtenSegmentPaths.add(segPath);
          if (!idle && digest) options.verifiedSlot?.({
            shotId: item.plan.shotId, key: item.plan.cacheKey, digest,
            frames: item.plan.count, fromFrame: item.plan.from, slot: item.slot,
          }, 'read');
          reused(item.plan, 'retained', size);
          restoredSet.add(item.plan.segmentIndex);
          encodedSegmentsReused++;
          encodedFramesReused += item.plan.count;
          completedFrames += item.plan.count;
          if (idle && !signal.aborted && verifyRoute()) {
            onRetainedIdleSegment?.({
              shotId: item.plan.shotId,
              fromFrame: item.plan.from,
              endFrameExclusive: item.plan.from + item.plan.count,
              source: 'restored',
            });
          }
        } catch {
          await unlink(segPath).catch(() => undefined);
        }
      }));
    }
    signal.throwIfAborted();

    // Link repeats whose master was verified. A failed link still gets drawn.
    for (const item of slotAssignments) {
      if ((overlap && !item.hit) || restoredSet.has(item.plan.segmentIndex)) continue;
      if (item.repeatOf !== undefined) {
        if (restoredSet.has(item.repeatOf)) {
          try {
            const master = layout[item.repeatOf]!.name;
            const bytes = inMemorySegments.get(master);
            if (bytes) inMemorySegments.set(item.plan.name, bytes);
            else {
              const linkedPath = path.join(directory, item.plan.name);
              await link(path.join(directory, master), linkedPath);
              writtenSegmentPaths.add(linkedPath);
            }
            reused(item.plan, 'same-job', rows[item.repeatOf]!.bytes);
            restoredSet.add(item.plan.segmentIndex);
            encodedSegmentsReused++;
            encodedFramesReused += item.plan.count;
            completedFrames += item.plan.count;
            continue;
          } catch {
            /* fall through to encode */
          }
        } else {
          sameJobPendingLinks.push({ plan: item.plan, repeatOf: item.repeatOf });
          continue;
        }
      }
      enqueue(item.plan);
    }
    if (completedFrames > 0) onProgress?.(completedFrames);
  };
  if (overlap) {
    for (const item of slotAssignments) if (!item.hit) enqueue(item.plan);
  } else await restore();
  const shotById = new Map(input.candidate.project.shots.map((s) => [s.id, s]));
  const planByIndex = new Map(layout.map((p) => [p.segmentIndex, p]));
  const sortMissingSpecs = (startIndex: number) => {
    if (missingSpecs.length - startIndex <= 1) return;
    if (idle && options.idleOrder && options.idleOrder !== layout) {
      const rank = new Map(options.idleOrder.map((row, index) => [row.segmentIndex, index]));
      const tail = missingSpecs.slice(startIndex).sort((a, b) => rank.get(a.segmentIndex)! - rank.get(b.segmentIndex)!);
      missingSpecs.splice(startIndex, tail.length, ...tail);
      return;
    }
    if (!idle) {
      // Longest-first (LPT) scheduling reduces straggler tail wait across workers while
      // keeping segmentIndex, filenames, and final MP4 assembly order intact.
      const tail = missingSpecs.slice(startIndex).sort((a, b) => {
        const planA = planByIndex.get(a.segmentIndex);
        const planB = planByIndex.get(b.segmentIndex);
        const diff = (planB ? estimateSegmentWorkCost(planB, shotById) : b.frames.length) -
          (planA ? estimateSegmentWorkCost(planA, shotById) : a.frames.length);
        return Math.abs(diff) > 1e-6 ? diff : a.segmentIndex - b.segmentIndex;
      });
      missingSpecs.splice(startIndex, tail.length, ...tail);
    }
  };
  sortMissingSpecs(0);
  let verifiedAt = performance.now();
  let restoreOverlapMs = 0;
  let paintedFrames = 0;
  let discardedPaintedFrames = 0;
  let discardedPaintMs = 0;
  let discardedEncodeMs = 0;
  let uniqueFrames = 0;
  let pskipFrames = 0;
  let workerCount = 0;
  let hardwareAccelerated = false;
  let codec = 'avc1';
  let paintMs = 0;
  let encodeMs = 0;
  let fallbackMs = 0;
  let dispatchWaitMs = 0;
  let saveAndRetainMs = 0;
  let saveOverlapMs = 0;
  let queueWaitMs = 0;
  let conversionMs = 0, backpressureMs = 0, flushMs = 0, encoderStarts = 0;
  let batchTailWaitMs = 0;
  const fallbackSegments: Array<{
    readonly segmentIndex: number;
    readonly shotId: string;
    readonly fromFrame: number;
    readonly endFrameExclusive: number;
    readonly reason: string;
  }> = [];

  // 2. Encode only missing segments with overlapped background retention under memory budget.
  if (missingSpecs.length > 0) {
    const selectMedia = () => {
      const selected = neededImages;
      return selected && (overlap || completedFrames > 0) ? media?.filter(row => selected.has(row.assetId)) : media;
    };
    let batchMedia = selectMedia();
    let previousRequestId: string | undefined;
    let balancedLimit = 4;

    // Bounded FIFO persistence pipeline so batch N's async disk retention overlaps batch N+1's worker encode.
    let pendingSaveBytes = 0;
    let pendingSaveError: unknown;
    const pendingSaveTasks: Array<{ promise: Promise<void>; bytes: number }> = [];
    let saveChain: Promise<void> = Promise.resolve();
    const activeDispatchIntervals: Array<{ start: number; end: number }> = [];
    const activeSaveIntervals: Array<{ start: number; end: number }> = [];

    const complete = (plan: DirectBatchSegmentPlan, slotIndex: number, digest?: string) => {
      const row = rows[plan.segmentIndex]!;
      row.retention = digest ? 'retained-written' : 'write-failed';
      if (digest) options.verifiedSlot?.({
        shotId: plan.shotId, key: plan.cacheKey, digest,
        frames: plan.count, fromFrame: plan.from, slot: shared ? sharedSlot(plan.cacheKey) : slotIndex,
      }, !signal.aborted && verifyRoute() ? 'written' : 'stale-write');
      if (digest && idle && !signal.aborted && verifyRoute()) {
        onRetainedIdleSegment?.({
          shotId: plan.shotId, fromFrame: plan.from,
          endFrameExclusive: plan.from + plan.count, source: 'retained',
        });
      }
    };
    const pendingReceipts: Array<{ plan: DirectBatchSegmentPlan; digest?: string }> = [];
    const commitSegments = async () => {
      if (!shared || !task) return;
      const saved = await task.checkpoint().then(() => true, () => false);
      for (const item of pendingReceipts.splice(0)) complete(item.plan, -1, saved ? item.digest : undefined);
    };
    const buffered: Array<{
      descriptor: ReturnType<typeof descriptor>; payload: Uint8Array;
      stage: () => Promise<void>; plan: DirectBatchSegmentPlan;
    }> = [];
    let bufferedBytes = 0;
    const flushShared = () => {
      if (!shared || !buffered.length) return;
      const group = buffered.splice(0);
      enqueueSaveTask(bufferedBytes, async () => {
        // These independent MP4s already passed inspection. Cancellation
        // stops staging the movie but must not discard completed segments.
        // Record expected bytes before rename; missing or partial writes
        // cannot pass recovery and the normal MP4 checks still run on hits.
        if (receipt) await receipt.append(Object.fromEntries(group.map(item =>
          [hash(item.descriptor), createHash('sha256').update(item.payload).digest('hex')]))).catch(() => undefined);
        const written = await task!.putMany(group).catch(() => []);
        for (const [i, item] of group.entries()) pendingReceipts.push({ plan: item.plan, digest: written[i]?.contentSha256 });
        for (const item of group) {
          if (signal.aborted) break;
          await item.stage();
        }
      });
      bufferedBytes = 0;
    };
    const waitForSaveBudget = async (incomingBytes: number) => {
      flushShared();
      while (pendingSaveTasks.length > 0 && pendingSaveBytes + incomingBytes > maxPendingSaveBytes) {
        await pendingSaveTasks[0]!.promise;
      }
      if (pendingSaveError !== undefined) throw pendingSaveError;
    };
    const drainPendingSaves = async () => {
      flushShared();
      while (pendingSaveTasks.length > 0) {
        await pendingSaveTasks[0]!.promise;
      }
      await saveChain;
      if (pendingSaveError !== undefined) {
        const err = pendingSaveError;
        pendingSaveError = undefined;
        throw err;
      }
    };
    const enqueueSaveTask = (bytes: number, task: () => Promise<void>) => {
      pendingSaveBytes += bytes;
      const run = saveChain.then(async () => {
        const t0 = performance.now();
        try {
          // Even skipped writes own a queue entry and a byte reservation.
          if (pendingSaveError !== undefined) return;
          await task();
        } catch (error) {
          if (pendingSaveError === undefined) pendingSaveError = error;
        } finally {
          const t1 = performance.now();
          saveAndRetainMs += t1 - t0;
          activeSaveIntervals.push({ start: t0, end: t1 });
          pendingSaveBytes = Math.max(0, pendingSaveBytes - bytes);
          const idx = pendingSaveTasks.findIndex((entry) => entry.promise === run);
          if (idx >= 0) pendingSaveTasks.splice(idx, 1);
        }
      });
      saveChain = run;
      pendingSaveTasks.push({ promise: run, bytes });
    };

    // Never call a serial renderer from its own streaming callback. Defer
    // an incompatible GOP until the batch returns, then try one local repair.
    const incompatible = new Set<number>();
    const stageSegment = async (seg: ExportEncodedVideoBatchSegment, workers: number): Promise<string | undefined> => {
      const item = slotAssignments[seg.segmentIndex];
      if (!item || item.plan.count !== seg.totalFrames) return 'missing-batch-segment';
      const muxStarted = performance.now();
      const runs = unpackEncodedSegmentRuns(seg);
      if (!runs) {
        return 'invalid-batch-chunks';
      }
      const expandedSamples = expandAvccGopWithPSkip(seg.avcC, runs, 1000);
      if (!expandedSamples || expandedSamples.length !== item.plan.count) {
        return 'pskip-expansion-rejected';
      }
      const segMp4 = buildFaststartMp4({
        video: {
          width,
          height,
          fps,
          timescale: fps * 1000,
          avcC: seg.avcC,
          samples: expandedSamples,
        },
      });
      const segSig = inspectIndependentMp4Bytes(segMp4, {
        fps,
        width,
        height,
        frameCount: item.plan.count,
        keyFrames: [0],
      });
      if (signature && signature !== segSig) {
        discardedPaintedFrames += seg.paintedFrames + (seg.discardedPass?.paintedFrames ?? 0);
        return 'segment-avcc-mismatch';
      }
      signature ??= segSig;
      saveAndRetainMs += performance.now() - muxStarted;

      const keptInMem = keepInMemory(item.plan.name, segMp4);
      const segPath = path.join(directory, item.plan.name);
      paintedFrames += seg.paintedFrames;
      discardedPaintedFrames += seg.discardedPass?.paintedFrames ?? 0;
      discardedPaintMs += seg.discardedPass?.paintMs ?? 0;
      discardedEncodeMs += seg.discardedPass?.encodeMs ?? 0;
      uniqueFrames += seg.uniqueFrames;
      pskipFrames += seg.totalFrames - seg.chunkSizes.length;
      completedFrames += item.plan.count;
      renderedByShot.set(item.plan.shotId, (renderedByShot.get(item.plan.shotId) ?? 0) + seg.paintedFrames);
      const row = rows[item.plan.segmentIndex]!;
      row.bytes = segMp4.byteLength;
      if (row.bytes > segmentLimit) row.retention = 'size-limit';
      const shouldRetain = item.plan.cacheable && row.bytes <= segmentLimit && (shared
        ? sharedWriteBytes >= row.bytes : Boolean(privateCache && item.slot >= 0 && remainingWrites > 0));
      if (shouldRetain) {
        if (shared) sharedWriteBytes -= row.bytes;
        else remainingWrites--;
      }
      if (!keptInMem || shouldRetain) {
        if (pendingSaveBytes + bufferedBytes + segMp4.byteLength > maxPendingSaveBytes) {
          await waitForSaveBudget(segMp4.byteLength);
        }
        const needsDiskStaging = !keptInMem;
        const slotIndex = item.slot;
        const plan = item.plan;
        const stage = async () => {
          if (!needsDiskStaging || signal.aborted) return;
          await writeFile(segPath, segMp4);
          writtenSegmentPaths.add(segPath);
        };
        if (shouldRetain && shared) {
          buffered.push({ descriptor: descriptor(plan), payload: segMp4, stage, plan });
          bufferedBytes += segMp4.byteLength;
          if (idle || buffered.length >= 4 || pendingSaveBytes + bufferedBytes >= maxPendingSaveBytes) flushShared();
        } else {
          enqueueSaveTask(segMp4.byteLength, async () => {
            if (signal.aborted) return;
            await stage();
            if (!shouldRetain || !privateCache) return;
            const slotDir = path.join(privateCache, String(slotIndex));
            if (!await ownedFolder(slotDir)) return complete(plan, slotIndex);
            const checkpoint = new EncodedExportCheckpoint(slotDir, plan.cacheKey, SEGMENT_CACHE_BYTES, cacheOwner, plan.priority);
            complete(plan, slotIndex, await checkpoint.retainBytes(segMp4, signal).catch(() => false) ? checkpoint.verifiedDigest : undefined);
          });
        }
      }
      onProgress?.(completedFrames, paintedFrames, workers);
    };

    const checkpointBeforePause = async () => {
      if (shared && options.shouldYield?.()) {
        await drainPendingSaves();
        await commitSegments();
      }
    };

    const encodeNext = async (batchStart: number, end: number) => {
      signal.throwIfAborted();
      if (shared && beforeBatch) await checkpointBeforePause();
      const yieldPromise = beforeBatch?.();
      if (yieldPromise) await yieldPromise;
      signal.throwIfAborted();
      // Serve foreground requests only between complete, independently decodable
      // segments. Changing the share never changes the frozen inputs or output order.
      const mode = options.drawingMode?.();
      // Each worker holds decoded images and native symbol surfaces. Once under
      // pressure, stay at the playback share for the rest of this export so
      // releasing those copies doesn't immediately trigger another reload.
      if (mode === 'balanced' && freemem() < 4 * 1024 ** 3) balancedLimit = 2;
      const cap = mode === 'quiet' ? 1 : mode === 'playback' ? 2 : mode === 'balanced' ? balancedLimit : maxWorkers;
      const streaming = options.streamSegments && !idle && (mode === 'balanced' || mode === 'full');
      const stride = streaming ? 2048 : idle ? Math.min(2, maxWorkers ?? 2) : mode === 'quiet' ? 1 :
        mode === 'playback' ? 4 : mode ? Math.max(16, (cap ?? 4) * 4) : end;
      const sliceSpecs = missingSpecs.slice(batchStart, Math.min(end, batchStart + stride));
      const expected = new Set(sliceSpecs.map(s => s.segmentIndex));
      const streamed = new Set<number>();
      let accepting = true;
      let yielding = false;
      let failure: string | undefined;
      let deliveryError: unknown;
      let deliveries = Promise.resolve();
      const accept: AcceptVideoSegment = async segment => {
        if (!accepting || signal.aborted) return false;
        // Serialize admission so simultaneous workers share the same byte budget.
        deliveries = deliveries.then(async () => {
          if (failure || deliveryError || signal.aborted) return;
          if (!expected.delete(segment.segmentIndex)) { failure = 'unexpected-segment'; return; }
          if (!verifyRoute()) { failure = 'route-changed'; return; }
          if (pendingSaveError !== undefined) throw pendingSaveError;
          failure = await stageSegment(segment, cap ?? maxWorkers ?? 1);
          if (failure === 'segment-avcc-mismatch' && options.renderFallbackSegment) {
            incompatible.add(segment.segmentIndex);
            failure = undefined;
            yielding = true;
          }
          streamed.add(segment.segmentIndex);
          if (pendingSaveBytes >= maxPendingSaveBytes) await waitForSaveBudget(1);
          if (mode === 'balanced' && balancedLimit > 2 && freemem() < 4 * 1024 ** 3) {
            balancedLimit = 2;
            yielding = true;
          }
          yielding ||= Boolean(options.shouldYield?.()) || mode !== options.drawingMode?.();
        }).catch(error => { deliveryError = error; });
        await deliveries;
        return !failure && !deliveryError && !signal.aborted && !yielding;
      };
      const sendBatch = (continuationId?: string) => encodeDirectVideoBatch(
        {
          jobId,
          ...(continuationId && { previousRequestId: continuationId }),
          project: input.candidate.project,
          cameraMode: input.candidate.cameraMode,
          renderSettings,
          ...(input.candidate.dialogueSilence ? { dialogueSilence: input.candidate.dialogueSilence } : {}),
          ...(solidClear ? { solidClear: true } : {}),
          bitrateKbps,
          ...(cap !== undefined ? { maxWorkers: cap } : {}),
          media: batchMedia,
          segments: sliceSpecs,
          ...(streaming && { streamSegments: true as const }),
        },
        signal,
        streaming ? accept : undefined,
      );
      const sentAt = performance.now();
      let batchResult: ExportEncodeVideoBatchResult;
      try {
        batchResult = await sendBatch(previousRequestId);
        if (!batchResult.ok && !streamed.size && previousRequestId && batchResult.fallbackReason === 'continuation-expired') {
          batchResult = await sendBatch(undefined);
        }
      } finally {
        accepting = false;
        await deliveries;
      }
      signal.throwIfAborted();
      if (deliveryError) throw deliveryError;
      if (batchResult.ok) {
        const count = streamed.size + batchResult.segments.length + (batchResult.unsupportedSegments?.length ?? 0);
        if ((yielding || (streaming && batchResult.unsupportedSegments?.length)) && count > 0 && count < sliceSpecs.length) {
          // A failed worker can leave a hole before a later acknowledged
          // segment. Partition by actual delivery, keeping the remaining
          // scheduling order, rather than assuming a completed prefix.
          const returned = new Set([...streamed,
            ...batchResult.segments.map(s => s.segmentIndex),
            ...(batchResult.unsupportedSegments ?? []).map(s => s.segmentIndex)]);
          const complete = sliceSpecs.filter(s => returned.has(s.segmentIndex));
          if (complete.length !== count) failure ??= 'unexpected-segment';
          else {
            const deferred = sliceSpecs.filter(s => !returned.has(s.segmentIndex));
            missingSpecs.splice(batchStart, sliceSpecs.length, ...complete, ...deferred);
            sliceSpecs.splice(0, sliceSpecs.length, ...complete);
          }
        }
        if ((batchResult.streamedCount ?? 0) !== streamed.size || count !== sliceSpecs.length ||
            (streamed.size > 0 && sliceSpecs.filter(spec => streamed.has(spec.segmentIndex)).length !== streamed.size)) failure ??= 'missing-batch-segment';
      }
      if (failure) batchResult = { requestId: batchResult.requestId, jobId, ok: false, error: failure, fallbackReason: failure };
      const receivedAt = performance.now();
      dispatchWaitMs += receivedAt - sentAt;
      activeDispatchIntervals.push({ start: sentAt, end: receivedAt });
      return { batchResult, sliceSpecs, streamed, sentAt, receivedAt };
    };

    try {
      for (let batchStart = 0; batchStart < missingSpecs.length;) {
        if (pendingSaveError !== undefined) {
          await drainPendingSaves();
        }
        // Respect memory budget before dispatching the next batch.
        if (pendingSaveBytes >= maxPendingSaveBytes) {
          await waitForSaveBudget(1);
        }
        const queued = missingSpecs.length;
        const encoding = encodeNext(batchStart, queued);
        if (overlap && batchStart === 0) {
          // Drain both on error or cancellation before staging can be removed.
          const [, checked] = await Promise.allSettled([encoding, restore().then(() => {
            verifiedAt = performance.now();
          })]);
          if (checked.status === 'rejected') throw checked.reason;
        }
        const { batchResult, sliceSpecs, streamed, sentAt, receivedAt } = await encoding;
        if (overlap && batchStart === 0) {
          restoreOverlapMs = Math.max(0, Math.min(verifiedAt, receivedAt) - sentAt);
        }
        batchStart += sliceSpecs.length;
        signal.throwIfAborted();
        if (!verifyRoute()) {
          await drainPendingSaves();
          await cleanupWrittenSegments();
          return { status: 'fallback', reason: 'route-changed' };
        }
        if (!batchResult.ok) {
          await drainPendingSaves();
          await cleanupWrittenSegments();
          return {
            status: 'fallback',
            reason: batchResult.fallbackReason ?? batchResult.error,
          };
        }

        // Only this invocation shares one frozen input, including its exact media.
        // A failed checkpoint can require assets outside the original retake.
        if (missingSpecs.length !== queued) {
          sortMissingSpecs(batchStart);
          previousRequestId = undefined;
          batchMedia = selectMedia();
        } else previousRequestId = batchResult.requestId;
        workerCount = Math.max(workerCount, batchResult.workerCount);
        hardwareAccelerated = batchResult.hardwareAccelerated;
        codec = batchResult.codec;
        paintMs += batchResult.paintMs;
        encodeMs += batchResult.encodeMs;
        queueWaitMs += batchResult.queueWaitMs ?? 0;
        conversionMs += batchResult.conversionMs ?? 0;
        backpressureMs += batchResult.backpressureMs ?? 0;
        flushMs += batchResult.flushMs ?? 0;
        encoderStarts += batchResult.encoderStarts ?? 0;
        batchTailWaitMs += batchResult.tailWaitMs ?? 0;

        const byIndex = new Map(batchResult.segments.map((s) => [s.segmentIndex, s]));
        const unsupportedByIndex = new Map(
          (batchResult.unsupportedSegments ?? []).map((u) => [u.segmentIndex, u.reason]),
        );
        for (const spec of sliceSpecs) {
          if (streamed.has(spec.segmentIndex) && !incompatible.has(spec.segmentIndex)) continue;
          signal.throwIfAborted();
          let seg = byIndex.get(spec.segmentIndex);
          const item = slotAssignments[spec.segmentIndex];
          if (!item) {
            await drainPendingSaves();
            await cleanupWrittenSegments();
            return { status: 'fallback', reason: 'missing-batch-segment' };
          }
          if (seg) {
            const reason = await stageSegment(seg, batchResult.workerCount);
            if (!reason) continue;
            if (reason !== 'segment-avcc-mismatch' || !options.renderFallbackSegment) {
              await drainPendingSaves();
              await cleanupWrittenSegments();
              return { status: 'fallback', reason };
            }
            incompatible.add(spec.segmentIndex);
            seg = undefined;
          }
          const unsupportedReason = incompatible.has(spec.segmentIndex)
            ? 'segment-avcc-mismatch' : unsupportedByIndex.get(spec.segmentIndex);
          if (!seg && unsupportedReason) {
            if (!options.renderFallbackSegment) {
              await drainPendingSaves();
              await cleanupWrittenSegments();
              return { status: 'fallback', reason: unsupportedReason };
            }
            if (shared && beforeBatch) await checkpointBeforePause();
            await beforeBatch?.();
            signal.throwIfAborted();
            if (!verifyRoute()) {
              await drainPendingSaves();
              await cleanupWrittenSegments();
              return { status: 'fallback', reason: 'route-changed' };
            }
            const fallbackStarted = performance.now();
            const fallbackSeg = await options.renderFallbackSegment(
              spec,
              unsupportedReason,
              { codec: batchResult.codec, hardwareAccelerated: batchResult.hardwareAccelerated },
              signal,
            );
            fallbackMs += performance.now() - fallbackStarted;
            signal.throwIfAborted();
            if (!fallbackSeg || fallbackSeg.segmentIndex !== spec.segmentIndex || !verifyRoute()) {
              await drainPendingSaves();
              await cleanupWrittenSegments();
              return { status: 'fallback', reason: unsupportedReason };
            }
            fallbackSegments.push({
              segmentIndex: item.plan.segmentIndex,
              shotId: item.plan.shotId,
              fromFrame: item.plan.from,
              endFrameExclusive: item.plan.from + item.plan.count,
              reason: unsupportedReason,
            });
            seg = fallbackSeg;
          }
          if (!seg) {
            await drainPendingSaves();
            await cleanupWrittenSegments();
            return { status: 'fallback', reason: 'missing-batch-segment' };
          }
          const reason = await stageSegment(seg, batchResult.workerCount);
          if (reason) {
            await drainPendingSaves();
            await cleanupWrittenSegments();
            return { status: 'fallback', reason };
          }
        }
      }
      await drainPendingSaves();
      await commitSegments();
      // Compute how much background save/retain time overlapped with worker batch dispatches.
      for (const saveSpan of activeSaveIntervals) {
        let overlapForSpan = 0;
        for (const dispSpan of activeDispatchIntervals) {
          const ov = Math.min(saveSpan.end, dispSpan.end) - Math.max(saveSpan.start, dispSpan.start);
          if (ov > 0) overlapForSpan += ov;
        }
        saveOverlapMs += Math.min(saveSpan.end - saveSpan.start, overlapForSpan);
      }
    } catch (error) {
      await drainPendingSaves().catch(() => undefined);
      await cleanupWrittenSegments().catch(() => undefined);
      throw error;
    }

    // Materialize same-job repeated segments via zero-copy RAM alias or hard link.
    for (const pending of sameJobPendingLinks) {
      const masterName = layout[pending.repeatOf]!.name;
      const masterMem = inMemorySegments.get(masterName);
      if (masterMem) {
        inMemorySegments.set(pending.plan.name, masterMem);
      } else {
        const srcPath = path.join(directory, masterName);
        const dstPath = path.join(directory, pending.plan.name);
        await link(srcPath, dstPath);
        writtenSegmentPaths.add(dstPath);
      }
      reused(pending.plan, 'same-job', rows[pending.repeatOf]!.bytes);
      encodedSegmentsReused++;
      encodedFramesReused += pending.plan.count;
      completedFrames += pending.plan.count;
      onProgress?.(completedFrames);
    }
  }

  signal.throwIfAborted();
  if (!verifyRoute()) {
    await cleanupWrittenSegments();
    return { status: 'fallback', reason: 'route-changed' };
  }

  // 3. Stage a single segment or concatenate and verify the independent segments.
  const encodedAt = performance.now();
  let joinedAt = encodedAt;
  const closedStarts = layout.map((s) => s.from);
  if (layout.length === 1) {
    const singlePath = path.join(directory, layout[0]!.name);
    if (path.dirname(outputPath) === directory) {
      // The silent intermediate for a later mix stays inside the job.
      await rename(singlePath, outputPath);
      writtenSegmentPaths.delete(singlePath);
    } else {
      // Delivery staging may be on another volume. A retained segment can
      // also be a hard link to the cache and must never become the movie.
      await stageTrack(singlePath, outputPath, true);
      if (encodedFramesReused) await stampDeliveryTime(outputPath, await lstat(outputPath));
    }
  } else {
    const assembledBytes = await concatIndependentMp4Files({
      directory,
      names: layout.map((s) => s.name),
      frameCounts: layout.map((s) => s.count),
      fps,
      outputPath,
      inMemorySegments,
    }, signal);
    joinedAt = performance.now();
    const assembledSig = inspectIndependentMp4Bytes(assembledBytes, {
      fps,
      width,
      height,
      frameCount: totalFrames,
      keyFrames: closedStarts,
    });
    if (signature && assembledSig !== signature) {
      await cleanupWrittenSegments();
      return { status: 'fallback', reason: 'joined-track-signature-mismatch' };
    }
  }

  const segmentRedrawReasons: SegmentRedrawReasons = {};
  const segmentRecoveryRanges: SegmentRecoveryRange[] = [];
  for (const { shotId, fromFrame, endFrameExclusive, redrawReason: reason, outcome } of rows) {
    if (reason) segmentRedrawReasons[reason] = (segmentRedrawReasons[reason] ?? 0) + endFrameExclusive - fromFrame;
    const range = { shotId, fromFrame, endFrameExclusive };
    segmentRecoveryRanges.push(outcome === 'encoded'
      ? { ...range, outcome, reason: reason! }
      : { ...range, outcome: 'reused', source: outcome });
  }
  const segmentEvidence: ExportSegmentEvidence = {
    targetVideoBitrateKbps: bitrateKbps, segmentByteLimit: segmentLimit,
    profileKey: hash([renderSettings, bitrateKbps, solidClear]), segments: rows,
  };
  return {
    status: 'completed',
    renderedByShot, segmentEvidence, segmentRecoveryRanges, segmentRedrawReasons,
    ...(fallbackSegments.length > 0 ? { fallbackSegments } : {}),
    intervals: {
      // Read and encode times both include their intersection. The caller's
      // elapsed time includes it once, even when the first batch finishes first.
      directRestoreMs: Math.round(verifiedAt - started),
      ...(overlap && { directRestoreOverlapMs: Math.round(restoreOverlapMs) }),
      directEncodeAndRetainMs: Math.round(encodedAt - verifiedAt + restoreOverlapMs),
      directDispatchWaitMs: Math.round(dispatchWaitMs),
      directSaveAndRetainMs: Math.round(saveAndRetainMs),
      directSaveOverlapMs: Math.round(saveOverlapMs),
      directQueueWaitMs: Math.round(queueWaitMs),
      directBatchTailWaitMs: Math.round(batchTailWaitMs),
      directJoinMs: Math.round(joinedAt - encodedAt),
      directCheckMs: Math.round(performance.now() - joinedAt),
      // These sums measure parallel worker work, not additive wall-clock phases.
      // Discarded-pass time is already included in the total worker figures.
      ...(fallbackSegments.length && { directFallbackMs: Math.round(fallbackMs) }),
      directWorkerPaintSumMs: Math.round(paintMs),
      directWorkerConversionSumMs: Math.round(conversionMs),
      directWorkerBackpressureSumMs: Math.round(backpressureMs),
      directWorkerSubmitSumMs: Math.round(Math.max(0, encodeMs - flushMs)),
      directWorkerEncoderStarts: encoderStarts,
      directWorkerFlushSumMs: Math.round(flushMs),
      directWorkerEncodeSumMs: Math.round(encodeMs),
      directDiscardedPaintSumMs: Math.round(discardedPaintMs),
      directDiscardedEncodeSumMs: Math.round(discardedEncodeMs),
    },
    totalFrames,
    paintedFrames,
    discardedPaintedFrames,
    uniqueFrames,
    pskipFrames,
    encodedSegmentsReused,
    encodedFramesReused,
    workerCount,
    hardwareAccelerated,
    codec,
    closedStarts,
    paintMs,
    encodeMs,
  };
}

function gcd(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x || 1;
}

/**
 * Partition `totalFrames` into closed WebM GOP ranges whose cut points fall on
 * EXACT integer milliseconds (required by Matroska 1/1000 millisecond timebase
 * and `joinIndependentWebmSegments`), with every GOP strictly capped at `fps * 2`
 * frames so `joinIndependentWebmSegments` accepts videos of any length.
 */
export function planMillisecondAlignedWebmGops(
  totalFrames: number,
  fps: number,
  targetParallelism = 4,
): Array<{ readonly from: number; readonly count: number }> {
  if (totalFrames <= 0) return [];
  const msStep = fps / gcd(fps, 1_000);
  const maxGop = Math.max(msStep, Math.floor((fps * 2) / msStep) * msStep);
  const minGop = Math.min(maxGop, Math.max(12, Math.ceil(12 / msStep) * msStep));
  if (totalFrames <= maxGop && (totalFrames < minGop * 2 || targetParallelism <= 1)) {
    return [{ from: 0, count: totalFrames }];
  }
  const desiredGops = Math.max(
    Math.ceil(totalFrames / maxGop),
    Math.min(targetParallelism, Math.floor(totalFrames / minGop)),
  );
  let step = Math.floor(totalFrames / desiredGops / msStep) * msStep;
  step = Math.max(minGop, Math.min(maxGop, step));
  // Ensure the final GOP never exceeds maxGop either.
  while (step < maxGop && totalFrames - step * (desiredGops - 1) > maxGop) {
    step += msStep;
  }
  const ranges: Array<{ from: number; count: number }> = [];
  let cursor = 0;
  while (cursor < totalFrames) {
    const remaining = totalFrames - cursor;
    if (remaining <= maxGop && (ranges.length + 1 >= desiredGops || remaining < minGop * 2)) {
      ranges.push({ from: cursor, count: remaining });
      break;
    }
    const count = Math.min(step, remaining);
    ranges.push({ from: cursor, count });
    cursor += count;
  }
  return ranges;
}

export function unpackPngBatchResult(
  result: Extract<ExportEncodePngBatchResult, { ok: true }>,
): { readonly frameToPng: Map<number, Uint8Array>; readonly uniqueCount: number } | null {
  if (result.frameIndices.length !== result.frameUniqueMap.length) return null;
  const uniqueBuffers: Uint8Array[] = [];
  let offset = 0;
  for (const size of result.uniquePngSizes) {
    if (offset + size > result.uniquePngs.byteLength) return null;
    uniqueBuffers.push(result.uniquePngs.subarray(offset, offset + size));
    offset += size;
  }
  if (offset !== result.uniquePngs.byteLength) return null;
  const frameToPng = new Map<number, Uint8Array>();
  for (let i = 0; i < result.frameIndices.length; i++) {
    const png = uniqueBuffers[result.frameUniqueMap[i]!];
    if (!png) return null;
    frameToPng.set(result.frameIndices[i]!, png);
  }
  return { frameToPng, uniqueCount: uniqueBuffers.length };
}

/**
 * Multi-worker parallel deduplicated PNG sequence renderer (W6).
 * Evaluates, deduplicates, paints, and PNG-encodes frames in bounded chunks across
 * up to 8 Web Workers, then writes files concurrently reusing bytes for held frames.
 */
export async function runDirectPngSequenceBatch(options: {
  readonly jobId: string;
  readonly project: ExportEncodePngBatchRequest['project'];
  readonly cameraMode: ExportEncodePngBatchRequest['cameraMode'];
  readonly renderSettings: ExportRenderSettings;
  readonly dialogueSilence?: ExportEncodePngBatchRequest['dialogueSilence'];
  readonly solidClear: boolean;
  readonly media: ExportEncodePngBatchRequest['media'];
  readonly frames: readonly ProjectFrameScheduleEntry[];
  readonly encodeDirectPngBatch: (
    request: Omit<ExportEncodePngBatchRequest, 'requestId'>,
    signal?: AbortSignal,
  ) => Promise<ExportEncodePngBatchResult>;
  readonly writeFrame: (fileName: string, bytes: Uint8Array) => Promise<void>;
  readonly verifyFrame?: (fileName: string, digest: string) => Promise<boolean>;
  readonly cleanupFrame?: (fileName: string) => Promise<void>;
  readonly observationPngs?: ReadonlyMap<number, Uint8Array>;
  readonly onObservationPng?: (frameIndex: number, bytes: Uint8Array) => void;
  readonly signal: AbortSignal;
  readonly onProgress?: (completedFrames: number) => void;
}): Promise<
  | {
      readonly status: 'completed';
      readonly totalFrames: number;
      readonly paintedFrames: number;
      readonly workerCount: number;
      readonly elapsedMs: number;
    }
  | DirectBatchFallbackResult
> {
  const startedAt = performance.now();
  const { frames, signal, encodeDirectPngBatch, writeFrame, cleanupFrame, onProgress } = options;
  const rawBytes = options.renderSettings.width * options.renderSettings.height * 4;
  const CHUNK_SIZE = Math.max(1, Math.min(128, Math.floor(Math.min(512 * 1024 ** 2, freemem() / 4) / rawBytes)));
  const receipts = new Map<string, string>();
  const digests = new WeakMap<Uint8Array, string>();
  let retried = false;
  let pending = frames;
  const WRITE_CONCURRENCY = 16;
  let completed = 0;
  let paintedFrames = 0;
  let workerCount = 1;
  const writtenFiles: string[] = [];
  const rollbackWritten = async () => {
    if (!cleanupFrame || writtenFiles.length === 0) return;
    await Promise.all(writtenFiles.map((fileName) => cleanupFrame(fileName).catch(() => undefined)));
    writtenFiles.length = 0;
  };

  try {
    for (let start = 0; start < pending.length; start += CHUNK_SIZE) {
      signal.throwIfAborted();
      const slice = pending.slice(start, start + CHUNK_SIZE);
      // Full hits were already published by the observer. Only the missing
      // original indices go to the worker; rollback still covers every file.
      const cached = options.observationPngs;
      const missing = cached?.size ? slice.filter(f => !cached.has(f.frameIndex)) : slice;
      const res = await encodeDirectPngBatch(
        {
          jobId: options.jobId,
          project: options.project,
          cameraMode: options.cameraMode,
          renderSettings: options.renderSettings,
          ...(options.dialogueSilence ? { dialogueSilence: options.dialogueSilence } : {}),
          ...(options.solidClear ? { solidClear: true } : {}),
          media: options.media,
          frames: missing.map((f) => ({
            frameIndex: f.frameIndex,
            timeMs: f.sourceTimeMs ?? f.timeMs,
            shotId: f.shotId,
            shotLocalTimeMs: f.shotLocalTimeMs,
            ...(f.compositionSampleTimeMs !== undefined && { compositionSampleTimeMs: f.compositionSampleTimeMs }),
          })),
        },
        signal,
      );
      signal.throwIfAborted();
      if (!res.ok) {
        await rollbackWritten();
        return { status: 'fallback', reason: res.fallbackReason ?? res.error };
      }
      const unpacked = unpackPngBatchResult(res);
      if (!unpacked) {
        await rollbackWritten();
        return { status: 'fallback', reason: 'invalid-png-batch-payload' };
      }
      workerCount = Math.max(workerCount, res.workerCount);
      paintedFrames += res.paintedFrames;

      // Concurrent bounded file writes reusing deduplicated PNG buffers.
      let cursor = 0;
      let failed = false;
      const writers = Array.from({ length: Math.min(WRITE_CONCURRENCY, slice.length) }, async () => {
        while (!failed) {
          signal.throwIfAborted();
          const idx = cursor++;
          if (idx >= slice.length) break;
          const entry = slice[idx]!;
          const bytes = cached?.get(entry.frameIndex) ?? unpacked.frameToPng.get(entry.frameIndex);
          if (!bytes) throw new Error(`Missing PNG bytes for frame ${entry.frameIndex}.`);
          try { await writeFrame(entry.fileName, bytes); }
          catch (error) { failed = true; throw error; }
          if (options.verifyFrame) {
            const digest = digests.get(bytes) ?? createHash('sha256').update(bytes).digest('hex');
            digests.set(bytes, digest);
            receipts.set(entry.fileName, digest);
          }
          writtenFiles.push(entry.fileName);
          options.onObservationPng?.(entry.frameIndex, bytes);
          completed++;
        }
      });
      const results = await Promise.allSettled(writers);
      signal.throwIfAborted();
      const failure = results.find(item => item.status === 'rejected');
      if (failure) {
        if (!failed || retried || !options.verifyFrame || !cleanupFrame) throw failure.reason;
        retried = true;
        // Recovery stays inside this invocation and the private staging folder.
        // Drain first, then check only files we actually finished writing.
        const missingFrames = [];
        for (const frame of frames) {
          signal.throwIfAborted();
          const digest = receipts.get(frame.fileName);
          if (digest && await options.verifyFrame(frame.fileName, digest)) continue;
          if (digest) {
            await cleanupFrame(frame.fileName);
            completed--;
          }
          missingFrames.push(frame);
        }
        pending = missingFrames;
        start = -CHUNK_SIZE;
      }
      onProgress?.(completed);
    }
  } catch (error) {
    await rollbackWritten();
    throw error;
  }

  return {
    status: 'completed',
    totalFrames: frames.length,
    paintedFrames,
    workerCount,
    elapsedMs: Math.round(performance.now() - startedAt),
  };
}

/**
 * Parallel multi-GOP Transparent WebM VP9 Alpha exporter (W7).
 * Renders & encodes millisecond-aligned <=2s GOPs in bounded waves of up to 4
 * concurrent `libvpx-vp9` encoders (releasing PNG buffers after each wave so RAM
 * stays bounded for arbitrarily long timelines) and joins with `joinIndependentWebmSegments`.
 */
export async function runParallelWebmAlphaBatch(options: {
  readonly jobId: string;
  readonly input: FrozenExportInput;
  readonly frames: readonly ProjectFrameScheduleEntry[];
  readonly directory: string;
  readonly outputPath: string;
  readonly renderSettings: ExportRenderSettings;
  readonly quality?: 'standard' | 'high' | 'compact';
  readonly videoBitrateKbps?: number;
  readonly media: ExportEncodePngBatchRequest['media'];
  readonly encodeDirectPngBatch: (
    request: Omit<ExportEncodePngBatchRequest, 'requestId'>,
    signal?: AbortSignal,
  ) => Promise<ExportEncodePngBatchResult>;
  readonly encodePngStream: (
    request: {
      outputPath: string;
      fps: number;
      frameCount: number;
      quality?: 'standard' | 'high' | 'compact';
      webmAlpha?: true;
      videoBitrateKbps?: number;
      threads?: number;
    },
    input: Readable,
    signal?: AbortSignal,
  ) => Promise<void>;
  readonly joinIndependentWebmSegments: (
    request: {
      directory: string;
      outputPath: string;
      names: readonly string[];
      frameCounts: readonly number[];
      fps: number;
    },
    signal: AbortSignal,
  ) => Promise<void>;
  readonly fs: Pick<FrameFileSystem, 'cleanupFinalOutputStaging'>;
  readonly signal: AbortSignal;
  readonly onProgress?: (completedFrames: number) => void;
}): Promise<
  | {
      readonly status: 'completed';
      readonly totalFrames: number;
      readonly paintedFrames: number;
      readonly gopCount: number;
      readonly keyFrames: number[];
      readonly elapsedMs: number;
    }
  | DirectBatchFallbackResult
> {
  const startedAt = performance.now();
  const { frames, renderSettings, directory, outputPath, signal } = options;
  const fps = renderSettings.fps;
  const maxConcurrentGops = Math.min(4, Math.max(1, Math.floor(availableParallelism() / 4) || 2));
  const gops = planMillisecondAlignedWebmGops(frames.length, fps, maxConcurrentGops);
  if (gops.length === 0 || gops.length > MAX_EXPORT_SEGMENTS) {
    return { status: 'fallback', reason: 'webm-gop-budget-exceeded' };
  }
  const activeParallel = Math.min(maxConcurrentGops, gops.length);
  const threadsPerGop = Math.max(2, Math.min(4, Math.floor(availableParallelism() / Math.max(1, activeParallel))));

  const gopNames: string[] = [];
  const writtenGopPaths: string[] = [];
  let paintedFrames = 0;
  let encodedFrames = 0;
  const cleanupWrittenGops = async () => {
    await Promise.all(writtenGopPaths.map((p) => unlink(p).catch(() => undefined)));
    writtenGopPaths.length = 0;
    await options.fs.cleanupFinalOutputStaging(outputPath);
  };

  try {
    // Process GOPs in bounded waves of at most `activeParallel` GOPs so PNG buffers
    // are garbage-collected after each wave instead of accumulating across long timelines.
    const PNG_CHUNK_SIZE = 128;
    for (let waveStart = 0; waveStart < gops.length; waveStart += activeParallel) {
      signal.throwIfAborted();
      const waveGops = gops.slice(waveStart, waveStart + activeParallel);
      const waveFrom = waveGops[0]!.from;
      const lastWaveGop = waveGops[waveGops.length - 1]!;
      const waveEnd = lastWaveGop.from + lastWaveGop.count;
      const waveFrames = frames.slice(waveFrom, waveEnd);

      const wavePngs = new Map<number, Uint8Array>();
      for (let start = 0; start < waveFrames.length; start += PNG_CHUNK_SIZE) {
        signal.throwIfAborted();
        const slice = waveFrames.slice(start, start + PNG_CHUNK_SIZE);
        const res = await options.encodeDirectPngBatch(
          {
            jobId: options.jobId,
            project: options.input.candidate.project,
            cameraMode: options.input.candidate.cameraMode,
            renderSettings,
            ...(options.input.candidate.dialogueSilence
              ? { dialogueSilence: options.input.candidate.dialogueSilence }
              : {}),
            media: options.media,
            frames: slice.map((f) => ({
              frameIndex: f.frameIndex,
              timeMs: f.sourceTimeMs ?? f.timeMs,
              shotId: f.shotId,
              shotLocalTimeMs: f.shotLocalTimeMs,
              ...(f.compositionSampleTimeMs !== undefined && { compositionSampleTimeMs: f.compositionSampleTimeMs }),
            })),
          },
          signal,
        );
        signal.throwIfAborted();
        if (!res.ok) {
          await cleanupWrittenGops();
          return { status: 'fallback', reason: res.fallbackReason ?? res.error };
        }
        const unpacked = unpackPngBatchResult(res);
        if (!unpacked) {
          await cleanupWrittenGops();
          return { status: 'fallback', reason: 'invalid-webm-png-batch' };
        }
        paintedFrames += res.paintedFrames;
        for (const [k, v] of unpacked.frameToPng) wavePngs.set(k, v);
      }

      await Promise.all(
        waveGops.map(async (gop, localIdx) => {
          signal.throwIfAborted();
          const idx = waveStart + localIdx;
          const segName = `segment-${String(idx).padStart(3, '0')}.webm`;
          gopNames[idx] = segName;
          const target = gops.length === 1 ? outputPath : path.join(directory, segName);
          const pngSequence: Uint8Array[] = [];
          for (let k = 0; k < gop.count; k++) {
            const entry = frames[gop.from + k]!;
            const bytes = wavePngs.get(entry.frameIndex);
            if (!bytes) throw new Error(`Missing transparent PNG for WebM frame ${entry.frameIndex}.`);
            pngSequence.push(bytes);
          }
          const stream = Readable.from(pngSequence);
          await options.encodePngStream(
            {
              outputPath: target,
              fps,
              frameCount: gop.count,
              quality: options.quality,
              videoBitrateKbps: options.videoBitrateKbps,
              webmAlpha: true,
              threads: threadsPerGop,
            },
            stream,
            signal,
          );
          if (gops.length > 1) writtenGopPaths.push(target);
          encodedFrames += gop.count;
          options.onProgress?.(encodedFrames);
        }),
      );
    }

    // Join millisecond-aligned GOPs via lossless concat copy (~20 ms).
    if (gops.length > 1) {
      await options.joinIndependentWebmSegments(
        {
          directory,
          outputPath,
          names: gopNames,
          frameCounts: gops.map((g) => g.count),
          fps,
        },
        signal,
      );
    }
  } catch (error) {
    await cleanupWrittenGops();
    if (signal.aborted) throw error;
    return {
      status: 'fallback',
      reason: error instanceof Error ? error.message : 'parallel-webm-failed',
    };
  }

  return {
    status: 'completed',
    totalFrames: frames.length,
    paintedFrames,
    gopCount: gops.length,
    keyFrames: gops.map((g) => g.from),
    elapsedMs: Math.round(performance.now() - startedAt),
  };
}
