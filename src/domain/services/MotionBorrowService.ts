import { assertShotEditable } from '../models/shotFinal';
import { ProjectSchema, type Project } from '../models/project';
import type { AnimationTrack, AnimationKey as NumericKeyframe } from '../models/animationCore';
import { evaluateAnimationTrackAtTime, insertAnimationTrackSample } from '../evaluate-animation-core';
import type { Layer } from '../models';
import { frameIndexForTimeMs, frameTimeMs, lastValidFrameTime } from '../timeline/frame-grid';

export interface MotionBorrowTargetSpec {
  layerId: string;
  directionX?: 1 | -1;
  heightScale?: number;
  delayFrames?: number;
}

export interface MotionBorrowInput {
  shotId: string;
  sourceLayerId: string;
  targets: readonly MotionBorrowTargetSpec[];
  sourceRangeMs?: { startMs: number; endMs: number };
}

export interface MotionBorrowAppliedTarget {
  layerId: string;
  layerName: string;
  directionX: 1 | -1;
  heightScale: number;
  delayFrames: number;
  delayMs: number;
  keyframeTimesMs: number[];
}

export interface MotionBorrowSkippedTarget {
  layerId: string;
  layerName: string;
  code: 'not-found' | 'same-as-source' | 'locked' | 'missing-start' | 'exceeds-shot-duration' | 'existing-manual-keys';
  reason: string;
  conflictingTimesMs?: number[];
}

export interface MotionBorrowPlan {
  shotId: string;
  sourceLayerId: string;
  sourceKeyframeCount: number;
  appliedTargets: MotionBorrowAppliedTarget[];
  skippedTargets: MotionBorrowSkippedTarget[];
  canApply: boolean;
  candidateProject: Project | null;
}

type PositionProperty = 'transform.offsetX' | 'transform.offsetY';

function findLayerTrack(layer: Layer, property: PositionProperty): AnimationTrack | undefined {
  return layer.shotMotion?.tracks.find(
    track => track.target.kind === 'layer' && track.target.layerId === layer.id && track.property === property,
  );
}

function sampleNumericTrack(track: AnimationTrack | undefined, timeMs: number): number {
  if (!track || track.property === 'appearance.visible' || track.keys.length === 0) return 0;
  return evaluateAnimationTrackAtTime(track, timeMs);
}

// Only the untouched rest key inserted below is safe to replace without consent.
function isDefaultRestKey(key: NumericKeyframe): boolean {
  return key.timeMs === 0 && key.value === 0 && key.interpolationToNext === 'step' && !key.curveToNext;
}

function upsertPositionTrack(
  layer: Layer,
  property: PositionProperty,
  newKeys: readonly NumericKeyframe[],
  restValueAtZero: number,
): AnimationTrack[] {
  const existingTracks = layer.shotMotion?.tracks ?? [];
  const existing = findLayerTrack(layer, property);
  const mergedKeys = [
    ...((existing?.keys as readonly NumericKeyframe[] | undefined) ?? []).filter(
      key => !newKeys.some(added => added.timeMs === key.timeMs),
    ),
    ...newKeys,
  ].sort((a, b) => a.timeMs - b.timeMs);
  if (!mergedKeys.some(k => k.timeMs === 0)) {
    mergedKeys.unshift({ timeMs: 0, value: restValueAtZero, interpolationToNext: 'step' });
  }
  const nextTrack: AnimationTrack = {
    target: { kind: 'layer', layerId: layer.id },
    property,
    keys: mergedKeys,
  };
  if (existing) {
    return existingTracks.map(track => track === existing ? nextTrack : track);
  }
  return [...existingTracks, nextTrack];
}

function extractSourceMotionSamples(sourceLayer: Layer, range?: { startMs: number; endMs: number }) {
  const xTrack = findLayerTrack(sourceLayer, 'transform.offsetX');
  const yTrack = findLayerTrack(sourceLayer, 'transform.offsetY');
  const rawTimes = new Set<number>();
  for (const track of [xTrack, yTrack]) {
    if (!track || track.property === 'appearance.visible') continue;
    for (const key of track.keys) {
      if (range && (key.timeMs < range.startMs || key.timeMs > range.endMs)) continue;
      rawTimes.add(key.timeMs);
    }
  }
  const times = [...rawTimes].sort((a, b) => a - b);
  if (times.length === 0) return [];
  const originTimeMs = times[0]!;
  const originX = sampleNumericTrack(xTrack, originTimeMs);
  const originY = sampleNumericTrack(yTrack, originTimeMs);
  const align = (track?: AnimationTrack) => {
    let keys = [...(track?.keys ?? [])];
    if (!keys.length) return keys;
    for (const time of times) {
      if (time >= keys[0]!.timeMs) keys = insertAnimationTrackSample(keys, time);
    }
    return keys;
  };
  const xKeys = align(xTrack);
  const yKeys = align(yTrack);
  return times.map(timeMs => {
    const xk = xKeys.find(k => k.timeMs === timeMs);
    const yk = yKeys.find(k => k.timeMs === timeMs);
    return {
      timeMs,
      relX: sampleNumericTrack(xTrack, timeMs) - originX,
      relY: sampleNumericTrack(yTrack, timeMs) - originY,
      interpX: xk?.interpolationToNext ?? 'linear',
      interpY: yk?.interpolationToNext ?? 'linear',
      curveX: xk?.curveToNext,
      curveY: yk?.curveToNext,
    };
  });
}

/** Plan a one-time relative position & rhythm borrow from an explicitly selected source layer
 * onto explicitly selected target layers. Never matches by layer name; preserves source layer
 * and all target assets, scale, facing, and unrelated tracks. Read-only until adopted. */
export function planMotionBorrow(project: Project, input: MotionBorrowInput): MotionBorrowPlan {
  assertShotEditable(project, input.shotId);
  const shot = project.shots.find(row => row.id === input.shotId);
  if (!shot) throw new Error('找不到目标镜头。');
  const sourceLayer = shot.layers.find(row => row.id === input.sourceLayerId);
  if (!sourceLayer) throw new Error('找不到指定的源物件图层。');
  const samples = extractSourceMotionSamples(sourceLayer, input.sourceRangeMs);
  if (samples.length < 2) {
    throw new Error('源物件缺少可借用的位置关键帧（至少需要 2 个位置点）。');
  }
  const maxValidTimeMs = lastValidFrameTime(shot.durationMs, project.fps);

  const appliedTargets: MotionBorrowAppliedTarget[] = [];
  const skippedTargets: MotionBorrowSkippedTarget[] = [];
  const updatedByLayerId = new Map<string, Layer>();
  const seenTargets = new Set<string>();

  for (const spec of input.targets) {
    if (seenTargets.has(spec.layerId)) continue;
    seenTargets.add(spec.layerId);
    const target = shot.layers.find(row => row.id === spec.layerId);
    if (!target) {
      skippedTargets.push({ layerId: spec.layerId, layerName: spec.layerId, code: 'not-found', reason: '找不到指定的目标物件。' });
      continue;
    }
    if (target.id === sourceLayer.id) {
      skippedTargets.push({ layerId: target.id, layerName: target.name, code: 'same-as-source', reason: '源物件本身不作为借用目标。' });
      continue;
    }
    if (target.locked || target.id === shot.backgroundLayerId) {
      skippedTargets.push({ layerId: target.id, layerName: target.name, code: 'locked', reason: `目标物件“${target.name}”已锁定或为背景层，已跳过。` });
      continue;
    }

    const directionX: 1 | -1 = spec.directionX === -1 ? -1 : 1;
    const heightScale = spec.heightScale ?? 1;
    const delayFrames = spec.delayFrames ?? 0;
    if (!Number.isFinite(heightScale) || heightScale <= 0 || !Number.isSafeInteger(delayFrames) || delayFrames < 0) {
      throw new Error(`目标物件“${target.name}”的弹高或延迟参数无效。`);
    }
    const delayMs = frameTimeMs(delayFrames, project.fps);
    const targetTimes = samples.map(sample =>
      frameTimeMs(frameIndexForTimeMs(sample.timeMs, project.fps) + delayFrames, project.fps));
    const firstTargetTimeMs = targetTimes[0]!;
    const lastTargetTimeMs = targetTimes[targetTimes.length - 1]!;

    if (!target.visible || (target.startTimeMs !== undefined && firstTargetTimeMs < target.startTimeMs)) {
      skippedTargets.push({
        layerId: target.id,
        layerName: target.name,
        code: 'missing-start',
        reason: `目标物件“${target.name}”在起始时点 ${firstTargetTimeMs}ms 不可见或尚未出场，已跳过。`,
      });
      continue;
    }
    if (lastTargetTimeMs > maxValidTimeMs) {
      skippedTargets.push({
        layerId: target.id,
        layerName: target.name,
        code: 'exceeds-shot-duration',
        reason: `目标物件“${target.name}”延迟 ${delayFrames} 帧后末点 ${lastTargetTimeMs}ms 超出镜长 ${shot.durationMs}ms，已跳过。`,
      });
      continue;
    }

    const existingX = findLayerTrack(target, 'transform.offsetX');
    const existingY = findLayerTrack(target, 'transform.offsetY');
    const conflictingTimes = new Set<number>();
    for (const track of [existingX, existingY]) {
      if (!track || track.property === 'appearance.visible') continue;
      for (const key of track.keys as readonly NumericKeyframe[]) {
        if (isDefaultRestKey(key)) continue;
        if (key.timeMs >= firstTargetTimeMs && key.timeMs <= lastTargetTimeMs) {
          conflictingTimes.add(key.timeMs);
        }
      }
    }
    for (const event of shot.timelineEvents) {
      if (event.layerId === target.id && (event.type === 'move' || event.type === 'shake') &&
          event.endMs >= firstTargetTimeMs && event.startMs <= lastTargetTimeMs) {
        conflictingTimes.add(event.startMs);
      }
    }
    if (conflictingTimes.size > 0) {
      const sorted = [...conflictingTimes].sort((a, b) => a - b);
      skippedTargets.push({
        layerId: target.id,
        layerName: target.name,
        code: 'existing-manual-keys',
        reason: `目标物件“${target.name}”在 [${firstTargetTimeMs}ms, ${lastTargetTimeMs}ms] 内已有手调关键帧或位移动作，已跳过。`,
        conflictingTimesMs: sorted,
      });
      continue;
    }

    const baseOffsetX = sampleNumericTrack(existingX, firstTargetTimeMs);
    const baseOffsetY = sampleNumericTrack(existingY, firstTargetTimeMs);
    const nextXKeys: NumericKeyframe[] = samples.map((sample, idx) => ({
      timeMs: targetTimes[idx]!,
      value: baseOffsetX + sample.relX * directionX,
      interpolationToNext: sample.interpX,
      ...(sample.curveX ? { curveToNext: sample.curveX } : {}),
    }));
    const nextYKeys: NumericKeyframe[] = samples.map((sample, idx) => ({
      timeMs: targetTimes[idx]!,
      value: baseOffsetY + sample.relY * heightScale,
      interpolationToNext: sample.interpY,
      ...(sample.curveY ? { curveToNext: sample.curveY } : {}),
    }));

    let nextLayer: Layer = { ...target, shotMotion: { tracks: upsertPositionTrack(target, 'transform.offsetX', nextXKeys, baseOffsetX) } };
    nextLayer = {
      ...nextLayer,
      shotMotion: { tracks: upsertPositionTrack(nextLayer, 'transform.offsetY', nextYKeys, baseOffsetY) },
      motionBorrowReceipt: {
        sourceLayerId: sourceLayer.id,
        directionX,
        heightScale,
        delayFrames,
        baseOffsetX,
        baseOffsetY,
        points: samples.map(({ interpX, interpY, curveX, curveY }, idx) => ({
          interpX, interpY, curveX, curveY,
          timeMs: targetTimes[idx]!,
          offsetX: nextXKeys[idx]!.value,
          offsetY: nextYKeys[idx]!.value,
        })),
      },
    };
    updatedByLayerId.set(target.id, nextLayer);
    appliedTargets.push({
      layerId: target.id,
      layerName: target.name,
      directionX,
      heightScale,
      delayFrames,
      delayMs,
      keyframeTimesMs: targetTimes,
    });
  }

  if (appliedTargets.length === 0) {
    return {
      shotId: input.shotId,
      sourceLayerId: input.sourceLayerId,
      sourceKeyframeCount: samples.length,
      appliedTargets,
      skippedTargets,
      canApply: false,
      candidateProject: null,
    };
  }

  const candidateProject = ProjectSchema.parse({
    ...project,
    shots: project.shots.map(row => row.id !== input.shotId ? row : {
      ...row,
      layers: row.layers.map(layer => updatedByLayerId.get(layer.id) ?? layer),
    }),
  });

  return {
    shotId: input.shotId,
    sourceLayerId: input.sourceLayerId,
    sourceKeyframeCount: samples.length,
    appliedTargets,
    skippedTargets,
    canApply: true,
    candidateProject,
  };
}

export function applyMotionBorrow(project: Project, input: MotionBorrowInput): { project: Project; plan: MotionBorrowPlan } {
  const plan = planMotionBorrow(project, input);
  if (!plan.canApply || !plan.candidateProject) {
    throw new Error(plan.skippedTargets[0]?.reason ?? '没有可应用动作借用的目标物件。');
  }
  return { project: plan.candidateProject, plan };
}

export interface BorrowedMotionDiff {
  hasReceipt: boolean;
  sourceLayerId: string | null;
  borrowedTimesMs: number[];
  manuallyModifiedTimesMs: number[];
  manuallyAddedTimesMs: number[];
}

/** Compare a layer's live position keyframes against its persisted motionBorrowReceipt
 * so preview and reopen can clearly distinguish borrowed vs manually edited points. */
export function inspectBorrowedMotionManualEdits(layer: Layer, incoming: readonly number[] = []): BorrowedMotionDiff {
  const receipt = layer.motionBorrowReceipt;
  if (!receipt) {
    return { hasReceipt: false, sourceLayerId: null, borrowedTimesMs: [], manuallyModifiedTimesMs: [], manuallyAddedTimesMs: [] };
  }
  const xTrack = findLayerTrack(layer, 'transform.offsetX');
  const yTrack = findLayerTrack(layer, 'transform.offsetY');
  const xKeys = (xTrack?.keys as readonly NumericKeyframe[] | undefined) ?? [];
  const yKeys = (yTrack?.keys as readonly NumericKeyframe[] | undefined) ?? [];
  const borrowedTimesMs = receipt.points.map(pt => pt.timeMs);
  const receiptTimeSet = new Set(borrowedTimesMs);
  const manuallyModifiedTimesMs: number[] = [];

  for (const pt of receipt.points) {
    const kx = xKeys.find(k => k.timeMs === pt.timeMs);
    const ky = yKeys.find(k => k.timeMs === pt.timeMs);
    if (!kx || !ky || pt.manual ||
        kx.interpolationToNext !== (pt.interpX ?? 'linear') || ky.interpolationToNext !== (pt.interpY ?? 'linear') ||
        JSON.stringify(kx.curveToNext) !== JSON.stringify(pt.curveX) || JSON.stringify(ky.curveToNext) !== JSON.stringify(pt.curveY) ||
        Math.abs(kx.value - pt.offsetX) > 1e-4 || Math.abs(ky.value - pt.offsetY) > 1e-4) {
      manuallyModifiedTimesMs.push(pt.timeMs);
    }
  }
  const minTime = Math.min(...borrowedTimesMs, ...incoming);
  const maxTime = Math.max(...borrowedTimesMs, ...incoming);
  const addedSet = new Set<number>();
  for (const key of [...xKeys, ...yKeys]) {
    if (key.timeMs >= minTime && key.timeMs <= maxTime && !receiptTimeSet.has(key.timeMs)) {
      if (isDefaultRestKey(key)) continue;
      addedSet.add(key.timeMs);
    }
  }
  return {
    hasReceipt: true,
    sourceLayerId: receipt.sourceLayerId,
    borrowedTimesMs,
    manuallyModifiedTimesMs: manuallyModifiedTimesMs.sort((a, b) => a - b),
    manuallyAddedTimesMs: [...addedSet].sort((a, b) => a - b),
  };
}

export interface MotionBorrowReapplyTargetSpec {
  layerId: string;
  directionX?: 1 | -1;
  heightScale?: number;
  delayFrames?: number;
  /** Manually modified timestamps explicitly approved to be overwritten; all other manual edits are preserved. */
  overwriteManualTimesMs?: readonly number[];
}

export interface MotionBorrowReapplyInput {
  shotId: string;
  sourceLayerId: string;
  targets: readonly MotionBorrowReapplyTargetSpec[];
  sourceRangeMs?: { startMs: number; endMs: number };
}

export interface MotionBorrowReapplyAppliedTarget extends MotionBorrowAppliedTarget {
  preservedManualTimesMs: number[];
  overwrittenManualTimesMs: number[];
}

export interface MotionBorrowReapplySkippedTarget {
  layerId: string;
  layerName: string;
  code: 'not-found' | 'same-as-source' | 'locked' | 'unreliable-provenance' | 'missing-start' | 'exceeds-shot-duration';
  reason: string;
}

export interface MotionBorrowReapplyPlan {
  shotId: string;
  sourceLayerId: string;
  sourceKeyframeCount: number;
  appliedTargets: MotionBorrowReapplyAppliedTarget[];
  skippedTargets: MotionBorrowReapplySkippedTarget[];
  canApply: boolean;
  candidateProject: Project | null;
}

/** Re-apply updated source motion ONLY to explicitly selected targets that carry a matching borrow receipt.
 * Never stacks delay, never duplicates keys, and preserves manual edits unless explicitly listed in overwriteManualTimesMs. */
export function planMotionBorrowReapply(project: Project, input: MotionBorrowReapplyInput): MotionBorrowReapplyPlan {
  assertShotEditable(project, input.shotId);
  const shot = project.shots.find(row => row.id === input.shotId);
  if (!shot) throw new Error('找不到目标镜头。');
  const sourceLayer = shot.layers.find(row => row.id === input.sourceLayerId);
  if (!sourceLayer) throw new Error('找不到指定的源物件图层。');
  const samples = extractSourceMotionSamples(sourceLayer, input.sourceRangeMs);
  if (samples.length < 2) {
    throw new Error('源物件缺少可借用的位置关键帧（至少需要 2 个位置点）。');
  }
  const maxValidTimeMs = lastValidFrameTime(shot.durationMs, project.fps);

  const appliedTargets: MotionBorrowReapplyAppliedTarget[] = [];
  const skippedTargets: MotionBorrowReapplySkippedTarget[] = [];
  const updatedByLayerId = new Map<string, Layer>();
  const seenTargets = new Set<string>();

  for (const spec of input.targets) {
    if (seenTargets.has(spec.layerId)) continue;
    seenTargets.add(spec.layerId);
    const target = shot.layers.find(row => row.id === spec.layerId);
    if (!target) {
      skippedTargets.push({ layerId: spec.layerId, layerName: spec.layerId, code: 'not-found', reason: '找不到指定的目标物件。' });
      continue;
    }
    if (target.id === sourceLayer.id) {
      skippedTargets.push({ layerId: target.id, layerName: target.name, code: 'same-as-source', reason: '源物件本身不作为重套目标。' });
      continue;
    }
    if (target.locked || target.id === shot.backgroundLayerId) {
      skippedTargets.push({ layerId: target.id, layerName: target.name, code: 'locked', reason: `目标物件“${target.name}”已锁定或为背景层，已跳过。` });
      continue;
    }
    const receipt = target.motionBorrowReceipt;
    if (!receipt || receipt.sourceLayerId !== sourceLayer.id) {
      skippedTargets.push({
        layerId: target.id,
        layerName: target.name,
        code: 'unreliable-provenance',
        reason: `目标物件“${target.name}”无法可靠判定借用来源，已跳过。`,
      });
      continue;
    }

    const directionX: 1 | -1 = spec.directionX ?? receipt.directionX;
    const heightScale = spec.heightScale ?? receipt.heightScale;
    const delayFrames = spec.delayFrames ?? receipt.delayFrames;
    if (!Number.isFinite(heightScale) || heightScale <= 0 || !Number.isSafeInteger(delayFrames) || delayFrames < 0) {
      throw new Error(`目标物件“${target.name}”的弹高或延迟参数无效。`);
    }
    const delayMs = frameTimeMs(delayFrames, project.fps);
    const targetTimes = samples.map(sample =>
      frameTimeMs(frameIndexForTimeMs(sample.timeMs, project.fps) + delayFrames, project.fps));
    const firstTargetTimeMs = targetTimes[0]!;
    const lastTargetTimeMs = targetTimes[targetTimes.length - 1]!;

    if (!target.visible || (target.startTimeMs !== undefined && firstTargetTimeMs < target.startTimeMs)) {
      skippedTargets.push({
        layerId: target.id, layerName: target.name, code: 'missing-start',
        reason: `目标物件“${target.name}”在起始时点 ${firstTargetTimeMs}ms 不可见或尚未出场，已跳过。`,
      });
      continue;
    }
    if (lastTargetTimeMs > maxValidTimeMs) {
      skippedTargets.push({
        layerId: target.id, layerName: target.name, code: 'exceeds-shot-duration',
        reason: `目标物件“${target.name}”延迟 ${delayFrames} 帧后末点 ${lastTargetTimeMs}ms 超出镜长 ${shot.durationMs}ms，已跳过。`,
      });
      continue;
    }

    const diff = inspectBorrowedMotionManualEdits(target, targetTimes);
    const allManualTimes = [...new Set([...diff.manuallyModifiedTimesMs, ...diff.manuallyAddedTimesMs])].sort((a, b) => a - b);
    const manualSet = new Set(allManualTimes);
    const overwriteSet = new Set(spec.overwriteManualTimesMs ?? []);
    const preservedManualTimesMs = allManualTimes.filter(t => !overwriteSet.has(t));
    const preservedSet = new Set(preservedManualTimesMs);
    const overwrittenManualTimesMs = allManualTimes.filter(t => overwriteSet.has(t));

    // Remove old non-preserved borrowed points so timing changes never leave duplicate keys
    const removableOldTimes = new Set(receipt.points.map(pt => pt.timeMs).filter(t => !preservedSet.has(t)));
    const existingXTrack = findLayerTrack(target, 'transform.offsetX');
    const existingYTrack = findLayerTrack(target, 'transform.offsetY');
    const keptX = ((existingXTrack?.keys as readonly NumericKeyframe[] | undefined) ?? []).filter(k => !removableOldTimes.has(k.timeMs));
    const keptY = ((existingYTrack?.keys as readonly NumericKeyframe[] | undefined) ?? []).filter(k => !removableOldTimes.has(k.timeMs));

    const newXKeys: NumericKeyframe[] = [];
    const newYKeys: NumericKeyframe[] = [];
    const nextReceiptPoints: NonNullable<Layer['motionBorrowReceipt']>['points'] = [];

    for (let idx = 0; idx < samples.length; idx++) {
      const sample = samples[idx]!;
      const timeMs = targetTimes[idx]!;
      const computedX = receipt.baseOffsetX + sample.relX * directionX;
      const computedY = receipt.baseOffsetY + sample.relY * heightScale;
      if (preservedSet.has(timeMs)) {
        // Keep the user's manually edited keyframe untouched; record original receipt value so it remains detectable as manual!
        const oldPt = receipt.points.find(p => p.timeMs === timeMs);
        nextReceiptPoints.push(oldPt ?? { manual: true, timeMs, offsetX: computedX, offsetY: computedY });
        continue;
      }
      newXKeys.push({
        timeMs, value: computedX, interpolationToNext: sample.interpX,
        ...(sample.curveX ? { curveToNext: sample.curveX } : {}),
      });
      newYKeys.push({
        timeMs, value: computedY, interpolationToNext: sample.interpY,
        ...(sample.curveY ? { curveToNext: sample.curveY } : {}),
      });
      nextReceiptPoints.push({ timeMs, offsetX: computedX, offsetY: computedY,
        interpX: sample.interpX, interpY: sample.interpY, curveX: sample.curveX, curveY: sample.curveY });
    }
    const nextReceiptTimes = new Set(nextReceiptPoints.map(p => p.timeMs));
    for (const oldPt of receipt.points) {
      if (preservedSet.has(oldPt.timeMs) && !nextReceiptTimes.has(oldPt.timeMs)) {
        nextReceiptPoints.push(oldPt);
      }
    }
    nextReceiptPoints.sort((a, b) => a.timeMs - b.timeMs);

    const strippedTarget: Layer = {
      ...target,
      shotMotion: {
        tracks: (target.shotMotion?.tracks ?? []).map(track => {
          if (track === existingXTrack) return { ...track, keys: keptX };
          if (track === existingYTrack) return { ...track, keys: keptY };
          return track;
        }),
      },
    };

    let nextLayer: Layer = {
      ...strippedTarget,
      shotMotion: { tracks: upsertPositionTrack(strippedTarget, 'transform.offsetX', newXKeys, receipt.baseOffsetX) },
    };
    nextLayer = {
      ...nextLayer,
      shotMotion: { tracks: upsertPositionTrack(nextLayer, 'transform.offsetY', newYKeys, receipt.baseOffsetY) },
      motionBorrowReceipt: {
        sourceLayerId: sourceLayer.id,
        directionX,
        heightScale,
        delayFrames,
        baseOffsetX: receipt.baseOffsetX,
        baseOffsetY: receipt.baseOffsetY,
        points: nextReceiptPoints,
      },
    };

    updatedByLayerId.set(target.id, nextLayer);
    appliedTargets.push({
      layerId: target.id,
      layerName: target.name,
      directionX,
      heightScale,
      delayFrames,
      delayMs,
      keyframeTimesMs: targetTimes,
      preservedManualTimesMs,
      overwrittenManualTimesMs: overwrittenManualTimesMs.filter(t => manualSet.has(t)),
    });
  }

  if (appliedTargets.length === 0) {
    return {
      shotId: input.shotId,
      sourceLayerId: input.sourceLayerId,
      sourceKeyframeCount: samples.length,
      appliedTargets,
      skippedTargets,
      canApply: false,
      candidateProject: null,
    };
  }

  const candidateProject = ProjectSchema.parse({
    ...project,
    shots: project.shots.map(row => row.id !== input.shotId ? row : {
      ...row,
      layers: row.layers.map(layer => updatedByLayerId.get(layer.id) ?? layer),
    }),
  });

  return {
    shotId: input.shotId,
    sourceLayerId: input.sourceLayerId,
    sourceKeyframeCount: samples.length,
    appliedTargets,
    skippedTargets,
    canApply: true,
    candidateProject,
  };
}

export function applyMotionBorrowReapply(
  project: Project,
  input: MotionBorrowReapplyInput,
): { project: Project; plan: MotionBorrowReapplyPlan } {
  const plan = planMotionBorrowReapply(project, input);
  if (!plan.canApply || !plan.candidateProject) {
    throw new Error(plan.skippedTargets[0]?.reason ?? '没有可重套动作的目标物件。');
  }
  return { project: plan.candidateProject, plan };
}
