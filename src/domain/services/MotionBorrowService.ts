import { assertShotEditable } from '../models/shotFinal';
import { ProjectSchema, type Project } from '../models/project';
import type { AnimationTrack, NumericKeyframe } from '../models/animationCore';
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
  const keys = track.keys as readonly NumericKeyframe[];
  const first = keys[0]!;
  if (timeMs <= first.timeMs) return first.value;
  const last = keys[keys.length - 1]!;
  if (timeMs >= last.timeMs) return last.value;
  for (let i = 0; i < keys.length - 1; i++) {
    const a = keys[i]!;
    const b = keys[i + 1]!;
    if (timeMs >= a.timeMs && timeMs <= b.timeMs) {
      if (a.interpolationToNext === 'step' || b.timeMs === a.timeMs) return a.value;
      const ratio = (timeMs - a.timeMs) / (b.timeMs - a.timeMs);
      return a.value + (b.value - a.value) * ratio;
    }
  }
  return last.value;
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
  const xKeys = (xTrack?.keys as readonly NumericKeyframe[] | undefined) ?? [];
  const yKeys = (yTrack?.keys as readonly NumericKeyframe[] | undefined) ?? [];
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
        if (key.timeMs === 0 && key.value === 0) continue;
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
    nextLayer = { ...nextLayer, shotMotion: { tracks: upsertPositionTrack(nextLayer, 'transform.offsetY', nextYKeys, baseOffsetY) } };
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
