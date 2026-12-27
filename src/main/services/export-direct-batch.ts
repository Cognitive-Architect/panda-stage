import { createHash } from 'node:crypto';
import { link, lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { evaluateAnimationTrackAtTime } from '../../domain/evaluate-animation-core';
import { normalizeShotTimeMs } from '../../domain/evaluate-shot-at-time';
import type { Shot } from '../../domain/models';
import { approvedShotIds } from '../../domain/services/ShotFinalService';
import { frameIndexForTimeMs, resolveExportFrameAuthoringTime } from '../../domain/timeline/frame-grid';
import type { ExportRenderSettings } from '../../shared/export-output-profile';
import type {
  ExportEncodeVideoBatchRequest,
  ExportEncodeVideoBatchResult,
  ExportEncodedVideoBatchSegment,
  ExportVideoBatchSegmentSpec,
  ProjectFrameScheduleEntry,
} from '../../shared/export-types';
import { expandAvccGopWithPSkip, type AvccUniqueFrameRun } from '../../shared/h264-pskip';
import type { FrozenExportInput } from './ExportPreparationService';
import type { FrameFileSystem } from './FileSystemService';
import {
  existingCacheFolder,
  MAX_EXPORT_SEGMENTS,
  readSegmentSlots,
  SEGMENT_CACHE_BYTES,
} from './export-cache-budget';
import { EncodedExportCheckpoint } from './export-encoded-checkpoint';
import { frozenVisualInputs, pictureSettings, shotVisualCommon } from './export-visual-inputs';
import { inspectIndependentMp4Bytes } from './mp4-inspector';
import { buildFaststartMp4, concatIndependentMp4Files } from './mp4-muxer';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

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
  readonly from: number;
  readonly count: number;
  readonly shotId: string;
  readonly name: string;
  readonly cacheKey: string;
  readonly cacheable: boolean;
  readonly priority: boolean;
  readonly spec: ExportVideoBatchSegmentSpec;
}

export interface DirectBatchRunResult {
  readonly status: 'completed';
  readonly totalFrames: number;
  readonly paintedFrames: number;
  readonly uniqueFrames: number;
  readonly pskipFrames: number;
  readonly encodedSegmentsReused: number;
  readonly encodedFramesReused: number;
  readonly workerCount: number;
  readonly hardwareAccelerated: boolean;
  readonly codec: string;
  readonly closedStarts: number[];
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
export function planDirectBatchSegments(
  input: FrozenExportInput,
  shots: readonly Shot[],
  frames: Iterable<ProjectFrameScheduleEntry>,
  totalFrames: number,
  route: string,
  encoderIdentity: string,
  fontEnvironment?: string,
): DirectBatchSegmentPlan[] | undefined {
  const { candidate } = input;
  const settings = pictureSettings(candidate.renderSettings);
  const fps = settings.fps;
  const gopSize = resolveAdaptiveDirectGopSize(totalFrames, fps);
  const maxGop = fps * 2;
  const visual = frozenVisualInputs(input, [...shots], fontEnvironment);
  const cacheableAll = !visual.reason;
  const sources = new Map((visual.visualShots ?? []).map((s) => [s.id, s]));
  const originals = new Map(candidate.project.shots.map((s) => [s.id, s]));
  const approved = approvedShotIds(candidate.project);

  const layout: DirectBatchSegmentPlan[] = [];
  let index = 0;
  let currentShotId: string | undefined;
  let currentCommon = '';
  let keyFor: ((times: number[]) => string) | undefined;
  let shotGroups: ProjectFrameScheduleEntry[][] = [];

  const flushShot = () => {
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
      const cacheKey = cacheableAll && keyFor
        ? hash(['direct-webcodecs-seg-v2', currentCommon, keyFor(times), compositionTimes])
        : hash(['direct-webcodecs-ephemeral', currentShotId, segmentIndex, times]);
      layout.push({
        segmentIndex,
        from: group[0]!.frameIndex,
        count: group.length,
        shotId: currentShotId,
        name: `segment-${String(segmentIndex).padStart(3, '0')}.mp4`,
        cacheKey,
        cacheable: cacheableAll,
        priority: cacheableAll && approved.has(currentShotId),
        spec: {
          segmentIndex,
          frames: group.map((f) => ({
            frameIndex: f.frameIndex,
            timeMs: f.timeMs,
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
      if (!flushShot()) return undefined;
      currentShotId = frame.shotId;
      const sourceShot = sources.get(frame.shotId) ?? originals.get(frame.shotId);
      const originalShot = originals.get(frame.shotId);
      if (!sourceShot || !originalShot) return undefined;
      let scopedCommon: string | undefined;
      if (cacheableAll) {
        try {
          scopedCommon = shotVisualCommon(candidate, visual, originalShot);
        } catch {
          scopedCommon = undefined;
        }
      }
      currentCommon = hash([
        'direct-webcodecs-common-v1',
        scopedCommon ?? visual.common,
        route,
        encoderIdentity,
        settings,
      ]);
      keyFor = shotSegmentInputs(sourceShot, candidate.cameraMode);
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
  if (!flushShot()) return undefined;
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
 * 2. Dispatches ONLY missing closed GOP segments in ONE zero-copy batch to the single
 *    hidden Chromium window's multi-worker WebCodecs pool.
 * 3. Expands held frames via spec-compliant 8-byte H.264 P-Skip slices, muxes each
 *    segment into `+faststart` MP4 in-process, verifies IDR/clock/avcC parity, retains
 *    durable cache slots, and joins into `outputPath` with 0 FFmpeg video processes.
 */
export async function runDirectWebCodecsBatch(options: {
  readonly jobId: string;
  readonly input: FrozenExportInput;
  readonly layout: readonly DirectBatchSegmentPlan[];
  readonly directory: string;
  readonly outputPath: string;
  readonly cacheRoot?: string;
  readonly cacheOwner?: string;
  readonly cachePlan?: { slotLimit: number; writes: number };
  readonly bitrateKbps: number;
  readonly solidClear: boolean;
  readonly media: ExportEncodeVideoBatchRequest['media'];
  readonly renderSettings: ExportRenderSettings;
  readonly encodeDirectVideoBatch: (
    request: Omit<ExportEncodeVideoBatchRequest, 'requestId'>,
    signal?: AbortSignal,
  ) => Promise<ExportEncodeVideoBatchResult>;
  readonly fs: Pick<FrameFileSystem, 'cleanupFinalOutputStaging'>;
  readonly signal: AbortSignal;
  readonly verifyRoute: () => boolean;
  readonly onProgress?: (completedFrames: number) => void;
}): Promise<DirectBatchRunResult | DirectBatchFallbackResult> {
  const {
    jobId,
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

  let signature: string | undefined;
  let encodedSegmentsReused = 0;
  let encodedFramesReused = 0;
  let completedFrames = 0;
  const restoredSet = new Set<number>();

  // 1. Restore & verify durable cached segments in parallel (~0.05 ms each!).
  const candidateRestores = slotAssignments.filter((item) => item.hit && item.slot >= 0 && privateCache);
  await Promise.all(
    candidateRestores.map(async (item) => {
      signal.throwIfAborted();
      const folder = path.join(privateCache!, String(item.slot));
      if (!(await existingCacheFolder(folder))) return;
      const segPath = path.join(directory, item.plan.name);
      const checkpoint = new EncodedExportCheckpoint(
        folder,
        item.plan.cacheKey,
        SEGMENT_CACHE_BYTES,
        cacheOwner,
        item.plan.priority,
      );
      if (!(await checkpoint.restore(segPath, signal))) return;
      try {
        const bytes = Uint8Array.from(await readFile(segPath));
        const sig = inspectIndependentMp4Bytes(bytes, {
          fps,
          width,
          height,
          frameCount: item.plan.count,
          keyFrames: [0],
        });
        if (!signature) signature = sig;
        if (sig !== signature) {
          await unlink(segPath).catch(() => undefined);
          return;
        }
        restoredSet.add(item.plan.segmentIndex);
        encodedSegmentsReused++;
        encodedFramesReused += item.plan.count;
        completedFrames += item.plan.count;
      } catch {
        await unlink(segPath).catch(() => undefined);
      }
    }),
  );

  // Also link any same-job repeated segments whose master was restored from cache.
  const missingSpecs: ExportVideoBatchSegmentSpec[] = [];
  const sameJobPendingLinks: Array<{ plan: DirectBatchSegmentPlan; repeatOf: number }> = [];
  for (const item of slotAssignments) {
    if (restoredSet.has(item.plan.segmentIndex)) continue;
    if (item.repeatOf !== undefined) {
      if (restoredSet.has(item.repeatOf)) {
        try {
          await link(
            path.join(directory, layout[item.repeatOf]!.name),
            path.join(directory, item.plan.name),
          );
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
    missingSpecs.push(item.plan.spec);
  }
  if (completedFrames > 0) onProgress?.(completedFrames);

  let paintedFrames = 0;
  let uniqueFrames = 0;
  let pskipFrames = 0;
  let workerCount = 0;
  let hardwareAccelerated = false;
  let codec = 'avc1';
  let paintMs = 0;
  let encodeMs = 0;

  // 2. Encode all missing segments in ONE zero-copy multi-worker WebCodecs batch!
  if (missingSpecs.length > 0) {
    signal.throwIfAborted();
    const batchResult = await encodeDirectVideoBatch(
      {
        jobId,
        project: input.candidate.project,
        cameraMode: input.candidate.cameraMode,
        renderSettings,
        ...(input.candidate.dialogueSilence ? { dialogueSilence: input.candidate.dialogueSilence } : {}),
        ...(solidClear ? { solidClear: true } : {}),
        bitrateKbps,
        media,
        segments: missingSpecs,
      },
      signal,
    );
    signal.throwIfAborted();
    if (!verifyRoute()) {
      await fs.cleanupFinalOutputStaging(outputPath);
      return { status: 'fallback', reason: 'route-changed' };
    }
    if (!batchResult.ok) {
      return {
        status: 'fallback',
        reason: batchResult.fallbackReason ?? batchResult.error,
      };
    }

    workerCount = batchResult.workerCount;
    hardwareAccelerated = batchResult.hardwareAccelerated;
    codec = batchResult.codec;
    paintMs = batchResult.paintMs;
    encodeMs = batchResult.encodeMs;

    const byIndex = new Map(batchResult.segments.map((s) => [s.segmentIndex, s]));
    for (const spec of missingSpecs) {
      signal.throwIfAborted();
      const seg = byIndex.get(spec.segmentIndex);
      const item = slotAssignments[spec.segmentIndex];
      if (!seg || !item) {
        await fs.cleanupFinalOutputStaging(outputPath);
        return { status: 'fallback', reason: 'missing-batch-segment' };
      }
      const runs = unpackEncodedSegmentRuns(seg);
      if (!runs) {
        await fs.cleanupFinalOutputStaging(outputPath);
        return { status: 'fallback', reason: 'invalid-batch-chunks' };
      }
      const expandedSamples = expandAvccGopWithPSkip(seg.avcC, runs, 1000);
      if (!expandedSamples || expandedSamples.length !== item.plan.count) {
        await fs.cleanupFinalOutputStaging(outputPath);
        return { status: 'fallback', reason: 'pskip-expansion-rejected' };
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
        await fs.cleanupFinalOutputStaging(outputPath);
        return { status: 'fallback', reason: 'segment-avcc-mismatch' };
      }
      signature ??= segSig;

      const segPath = path.join(directory, item.plan.name);
      await writeFile(segPath, segMp4);
      paintedFrames += seg.paintedFrames;
      uniqueFrames += seg.uniqueFrames;
      pskipFrames += seg.totalFrames - seg.chunkSizes.length;
      completedFrames += item.plan.count;
      onProgress?.(completedFrames);

      // Retain into durable segment cache slot if eligible.
      if (privateCache && item.plan.cacheable && item.slot >= 0 && remainingWrites > 0 && segMp4.byteLength <= SEGMENT_CACHE_BYTES) {
        const slotDir = path.join(privateCache, String(item.slot));
        if (await ownedFolder(slotDir)) {
          remainingWrites--;
          const checkpoint = new EncodedExportCheckpoint(
            slotDir,
            item.plan.cacheKey,
            SEGMENT_CACHE_BYTES,
            cacheOwner,
            item.plan.priority,
          );
          await checkpoint.retain(segPath, signal).catch(() => undefined);
        }
      }
    }

    // Materialize same-job repeated segments via zero-copy hard link.
    for (const pending of sameJobPendingLinks) {
      const srcPath = path.join(directory, layout[pending.repeatOf]!.name);
      const dstPath = path.join(directory, pending.plan.name);
      await link(srcPath, dstPath);
      encodedSegmentsReused++;
      encodedFramesReused += pending.plan.count;
      completedFrames += pending.plan.count;
      onProgress?.(completedFrames);
    }
  }

  signal.throwIfAborted();
  if (!verifyRoute()) {
    await fs.cleanupFinalOutputStaging(outputPath);
    return { status: 'fallback', reason: 'route-changed' };
  }

  // 3. Single-pass in-process +faststart concat (or direct move for 1 segment) + strict verify.
  const closedStarts = layout.map((s) => s.from);
  if (layout.length === 1) {
    const singlePath = path.join(directory, layout[0]!.name);
    await rename(singlePath, outputPath);
  } else {
    await concatIndependentMp4Files({
      directory,
      names: layout.map((s) => s.name),
      frameCounts: layout.map((s) => s.count),
      fps,
      outputPath,
    });
    const assembledBytes = Uint8Array.from(await readFile(outputPath));
    const assembledSig = inspectIndependentMp4Bytes(assembledBytes, {
      fps,
      width,
      height,
      frameCount: totalFrames,
      keyFrames: closedStarts,
    });
    if (signature && assembledSig !== signature) {
      await fs.cleanupFinalOutputStaging(outputPath);
      return { status: 'fallback', reason: 'joined-track-signature-mismatch' };
    }
  }

  return {
    status: 'completed',
    totalFrames,
    paintedFrames,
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
