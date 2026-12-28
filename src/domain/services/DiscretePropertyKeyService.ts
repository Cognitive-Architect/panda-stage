import { validateProjectEdit } from '../editor-project-edit';
import {
  assertLayerClipFinalScalesInBounds,
} from '../evaluate-shot-at-time';
import { insertAnimationTrackSample } from '../evaluate-animation-core';
import {
  AnimationKeySchema,
  AnimationTrackSchema,
  animationTargetIdentity,
  sameAnimationTarget,
  type AnimationCurve,
  type AnimationInterpolation,
  type AnimationKey,
  type AnimationProperty,
  type AnimationTargetRef,
  type AnimationTrack,
} from '../models/animationCore';
import { type Project } from '../models/project';
import {
  frameIndexForTimeMs,
  frameTimeMs,
  isValidFrameTime,
  lastValidFrameTime,
} from '../timeline/frame-grid';

export interface DiscretePropertyKeyRef {
  readonly layerId: string;
  readonly target: AnimationTargetRef;
  readonly property: AnimationProperty;
  readonly timeMs: number;
}

export type DiscreteKeyConflictPolicy = 'preserve' | 'replace';

export interface DiscreteKeyMoveEntry {
  readonly key: DiscretePropertyKeyRef;
  readonly toTimeMs: number;
}

export interface DiscretePropertyKeyMovePlan {
  readonly shotId: string;
  readonly changed: boolean;
  readonly deltaFrames: number;
  readonly moves: readonly DiscreteKeyMoveEntry[];
  readonly replacedKeys: readonly DiscretePropertyKeyRef[];
  readonly affectedLayerIds: readonly string[];
}

export interface DiscretePropertyKeyMutationResult {
  readonly project: Project;
  readonly remappedKeys: readonly DiscretePropertyKeyRef[];
}

export interface DiscretePropertyKeyClipboardEntry {
  readonly sourceLayerId: string;
  readonly target: AnimationTargetRef;
  readonly property: AnimationProperty;
  readonly relativeFrames: number;
  readonly value: number;
  readonly interpolationToNext: AnimationInterpolation;
  readonly curveToNext?: AnimationCurve;
  readonly hadOutgoingSegment: boolean;
}

export interface DiscretePropertyKeyClipboard {
  readonly anchorTimeMs: number;
  readonly entries: readonly DiscretePropertyKeyClipboardEntry[];
}

export function discretePropertyKeyId(ref: DiscretePropertyKeyRef): string {
  return `${ref.layerId}|${animationTargetIdentity(ref.target)}|${ref.property}|${ref.timeMs}`;
}

export function discretePropertyTrackId(
  layerId: string,
  target: AnimationTargetRef,
  property: AnimationProperty,
): string {
  return `${layerId}|${animationTargetIdentity(target)}|${property}`;
}

function deduplicateKeyRefs(keys: readonly DiscretePropertyKeyRef[]): DiscretePropertyKeyRef[] {
  const seen = new Set<string>();
  const unique: DiscretePropertyKeyRef[] = [];
  for (const key of keys) {
    const id = discretePropertyKeyId(key);
    if (seen.has(id)) continue;
    seen.add(id);
    unique.push(key);
  }
  return unique.sort(
    (a, b) =>
      a.layerId.localeCompare(b.layerId) ||
      animationTargetIdentity(a.target).localeCompare(animationTargetIdentity(b.target)) ||
      a.property.localeCompare(b.property) ||
      a.timeMs - b.timeMs,
  );
}

function findLayerTrack(
  layer: Project['shots'][number]['layers'][number],
  target: AnimationTargetRef,
  property: AnimationProperty,
): AnimationTrack | null {
  return (
    layer.shotMotion?.tracks.find(
      (candidate) =>
        candidate.property === property && sameAnimationTarget(candidate.target, target),
    ) ?? null
  );
}

function resolveTrackAndKey(
  project: Project,
  shotId: string,
  ref: DiscretePropertyKeyRef,
): {
  shot: Project['shots'][number];
  layer: Project['shots'][number]['layers'][number];
  track: AnimationTrack;
  keyIndex: number;
  key: AnimationKey;
} {
  const shot = project.shots.find((s) => s.id === shotId);
  if (!shot) throw new Error('找不到当前镜头。');
  const layer = shot.layers.find((l) => l.id === ref.layerId);
  if (!layer) throw new Error('找不到目标图层。');
  if (layer.locked) throw new Error(`图层「${layer.name}」已锁定，无法编辑关键帧。`);
  const track = findLayerTrack(layer, ref.target, ref.property);
  if (!track) throw new Error(`找不到图层「${layer.name}」的目标属性轨道。`);
  const keyIndex = track.keys.findIndex((k) => k.timeMs === ref.timeMs);
  if (keyIndex < 0) throw new Error(`找不到位于 ${ref.timeMs} ms 的关键帧。`);
  return {
    shot,
    layer,
    track,
    keyIndex,
    key: track.keys[keyIndex]!,
  };
}

interface LayerTrackPatch {
  readonly tracks?: readonly AnimationTrack[];
}

function commitMultiLayerTrackUpdates(
  project: Project,
  shotId: string,
  layerUpdates: ReadonlyMap<string, LayerTrackPatch>,
  checkTimesByLayer: ReadonlyMap<string, readonly number[]>,
): Project {
  if (layerUpdates.size === 0) return project;
  const nextProject = validateProjectEdit(project, {
    ...project,
    shots: project.shots.map((shot) => {
      if (shot.id !== shotId) return shot;
      return {
        ...shot,
        layers: shot.layers.map((layer) => {
          const patch = layerUpdates.get(layer.id);
          if (!patch?.tracks || !layer.shotMotion) return layer;
          return {
            ...layer,
            shotMotion: {
              ...layer.shotMotion,
              tracks: patch.tracks,
            },
          };
        }),
      };
    }),
  });
  const nextShot = nextProject.shots.find((s) => s.id === shotId)!;
  for (const [layerId, checkTimes] of checkTimesByLayer.entries()) {
    const nextLayer = nextShot.layers.find((l) => l.id === layerId);
    if (nextLayer?.shotMotion?.tracks.length && checkTimes.length > 0) {
      assertLayerClipFinalScalesInBounds(nextShot, nextLayer, nextProject, checkTimes);
    }
  }
  return nextProject;
}

function mapLayerTracksWithUpdater(
  layer: Project['shots'][number]['layers'][number],
  updater: (track: AnimationTrack) => AnimationTrack,
): LayerTrackPatch {
  let changed = false;
  const nextTracks = layer.shotMotion?.tracks.map((track) => {
    const next = updater(track);
    if (next !== track) changed = true;
    return next;
  });
  return changed && nextTracks ? { tracks: nextTracks } : {};
}

/**
 * Plan an atomic move for an arbitrary set of discrete property keyframes across
 * one or more layers, targets, and properties from a single Project snapshot.
 */
export function planDiscretePropertyKeyMove(
  project: Project,
  input: {
    readonly shotId: string;
    readonly keys: readonly DiscretePropertyKeyRef[];
    readonly deltaFrames: number;
    readonly conflictPolicy?: DiscreteKeyConflictPolicy;
  },
): DiscretePropertyKeyMovePlan {
  const conflictPolicy = input.conflictPolicy ?? 'preserve';
  const uniqueKeys = deduplicateKeyRefs(input.keys);
  if (uniqueKeys.length === 0) {
    throw new Error('请选择要移动的关键帧。');
  }
  if (!Number.isInteger(input.deltaFrames)) {
    throw new Error('帧偏移量必须是整数。');
  }
  const shot = project.shots.find((s) => s.id === input.shotId);
  if (!shot) throw new Error('找不到当前镜头。');

  // Verify every key exists and is editable even for net-zero move.
  for (const ref of uniqueKeys) {
    if (!isValidFrameTime(ref.timeMs)) {
      throw new Error('源关键帧时间必须在项目帧网格上。');
    }
    resolveTrackAndKey(project, input.shotId, ref);
  }

  if (input.deltaFrames === 0) {
    return {
      shotId: input.shotId,
      changed: false,
      deltaFrames: 0,
      moves: uniqueKeys.map((key) => ({ key, toTimeMs: key.timeMs })),
      replacedKeys: [],
      affectedLayerIds: [...new Set(uniqueKeys.map((k) => k.layerId))],
    };
  }

  const maxFrameTime = lastValidFrameTime(shot.durationMs);
  const selectedIds = new Set(uniqueKeys.map(discretePropertyKeyId));
  const targetSlotOccupancy = new Set<string>();
  const moves: DiscreteKeyMoveEntry[] = [];
  const replacedKeys: DiscretePropertyKeyRef[] = [];

  for (const ref of uniqueKeys) {
    if (ref.timeMs === 0) {
      throw new Error('0 ms 起始关键帧受保护，不能移动。');
    }
    const { track } = resolveTrackAndKey(project, input.shotId, ref);
    const targetFrameIndex = frameIndexForTimeMs(ref.timeMs) + input.deltaFrames;
    if (targetFrameIndex <= 0) {
      throw new Error('目标时间不能早于或覆盖受保护的零帧。');
    }
    const toTimeMs = frameTimeMs(targetFrameIndex);
    if (!isValidFrameTime(toTimeMs) || toTimeMs > maxFrameTime) {
      throw new Error('目标关键帧时间超出镜头有效帧范围。');
    }
    const targetRef: DiscretePropertyKeyRef = { ...ref, timeMs: toTimeMs };
    const targetId = discretePropertyKeyId(targetRef);
    if (targetSlotOccupancy.has(targetId)) {
      throw new Error('多个关键帧不能移动到同一属性轨道的同一帧。');
    }
    targetSlotOccupancy.add(targetId);

    const existingAtTarget = track.keys.some((k) => k.timeMs === toTimeMs);
    if (existingAtTarget && !selectedIds.has(targetId)) {
      if (conflictPolicy === 'preserve') {
        throw new Error(`目标时间 ${toTimeMs} ms 已存在未选中的关键帧。`);
      }
      replacedKeys.push(targetRef);
    }

    moves.push({ key: ref, toTimeMs });
  }

  return {
    shotId: input.shotId,
    changed: true,
    deltaFrames: input.deltaFrames,
    moves,
    replacedKeys,
    affectedLayerIds: [...new Set(uniqueKeys.map((k) => k.layerId))],
  };
}

/** Apply a validated `DiscretePropertyKeyMovePlan` atomically in one Project commit. */
export function applyDiscretePropertyKeyMove(
  project: Project,
  plan: DiscretePropertyKeyMovePlan,
): DiscretePropertyKeyMutationResult {
  if (!plan.changed) {
    return {
      project,
      remappedKeys: plan.moves.map((m) => m.key),
    };
  }
  const shot = project.shots.find((s) => s.id === plan.shotId);
  if (!shot) throw new Error('找不到当前镜头。');

  const movesByTrack = new Map<string, Map<number, number>>();
  const replacedByTrack = new Map<string, Set<number>>();
  const checkTimesByLayer = new Map<string, Set<number>>();

  for (const move of plan.moves) {
    const tid = discretePropertyTrackId(move.key.layerId, move.key.target, move.key.property);
    let trackMoves = movesByTrack.get(tid);
    if (!trackMoves) {
      trackMoves = new Map();
      movesByTrack.set(tid, trackMoves);
    }
    trackMoves.set(move.key.timeMs, move.toTimeMs);

    let layerChecks = checkTimesByLayer.get(move.key.layerId);
    if (!layerChecks) {
      layerChecks = new Set();
      checkTimesByLayer.set(move.key.layerId, layerChecks);
    }
    layerChecks.add(move.toTimeMs);
  }

  for (const replaced of plan.replacedKeys) {
    const tid = discretePropertyTrackId(replaced.layerId, replaced.target, replaced.property);
    let set = replacedByTrack.get(tid);
    if (!set) {
      set = new Set();
      replacedByTrack.set(tid, set);
    }
    set.add(replaced.timeMs);
  }

  const layerTrackUpdates = new Map<string, LayerTrackPatch>();
  for (const layerId of plan.affectedLayerIds) {
    const layer = shot.layers.find((l) => l.id === layerId);
    if (!layer?.shotMotion) {
      throw new Error('目标图层已失效。');
    }
    const patch = mapLayerTracksWithUpdater(layer, (track) => {
      const tid = discretePropertyTrackId(layerId, track.target, track.property);
      const trackMoves = movesByTrack.get(tid);
      if (!trackMoves) return track;
      const replacedTimes = replacedByTrack.get(tid);
      const retained: AnimationKey[] = [];
      const movedKeys: AnimationKey[] = [];
      for (const key of track.keys) {
        const toTimeMs = trackMoves.get(key.timeMs);
        if (toTimeMs !== undefined) {
          movedKeys.push({ ...key, timeMs: toTimeMs });
        } else if (!replacedTimes?.has(key.timeMs)) {
          retained.push(key);
        }
      }
      const sorted = [...retained, ...movedKeys].sort((a, b) => a.timeMs - b.timeMs);
      const normalized = sorted.map((k, idx) =>
        idx === sorted.length - 1 && k.curveToNext ? { ...k, curveToNext: undefined } : k,
      );
      return AnimationTrackSchema.parse({ ...track, keys: normalized });
    });
    layerTrackUpdates.set(layerId, patch);
  }

  const checkTimesList = new Map<string, readonly number[]>(
    [...checkTimesByLayer.entries()].map(([id, set]) => [id, [...set]]),
  );
  const nextProject = commitMultiLayerTrackUpdates(
    project,
    plan.shotId,
    layerTrackUpdates,
    checkTimesList,
  );
  return {
    project: nextProject,
    remappedKeys: plan.moves.map((m) => ({ ...m.key, timeMs: m.toTimeMs })),
  };
}

/**
 * Plan proportional retiming/scaling around an explicit anchor for ONLY the
 * explicitly selected discrete keys (unselected keys between min and max are untouched).
 */
export function planDiscretePropertyKeyScale(
  project: Project,
  input: {
    readonly shotId: string;
    readonly keys: readonly DiscretePropertyKeyRef[];
    readonly anchorTimeMs: number;
    readonly scaleFactor: number;
    readonly conflictPolicy?: DiscreteKeyConflictPolicy;
  },
): DiscretePropertyKeyMovePlan {
  const conflictPolicy = input.conflictPolicy ?? 'preserve';
  const uniqueKeys = deduplicateKeyRefs(input.keys);
  if (uniqueKeys.length === 0) {
    throw new Error('请选择要缩放改时的关键帧。');
  }
  if (!Number.isFinite(input.scaleFactor) || input.scaleFactor <= 0) {
    throw new Error('时间缩放倍率必须大于 0。');
  }
  const shot = project.shots.find((s) => s.id === input.shotId);
  if (!shot) throw new Error('找不到当前镜头。');

  const anchorFrame = frameIndexForTimeMs(input.anchorTimeMs);
  const maxFrameTime = lastValidFrameTime(shot.durationMs);
  const selectedIds = new Set(uniqueKeys.map(discretePropertyKeyId));
  const targetSlotOccupancy = new Set<string>();
  const moves: DiscreteKeyMoveEntry[] = [];
  const replacedKeys: DiscretePropertyKeyRef[] = [];
  let anyChanged = false;

  for (const ref of uniqueKeys) {
    const { track } = resolveTrackAndKey(project, input.shotId, ref);
    const sourceFrame = frameIndexForTimeMs(ref.timeMs);
    const targetFrame =
      ref.timeMs === 0
        ? 0
        : anchorFrame + Math.round((sourceFrame - anchorFrame) * input.scaleFactor);
    if (ref.timeMs !== 0 && targetFrame <= 0) {
      throw new Error('缩放后的关键帧不能覆盖或早于受保护的零帧。');
    }
    const toTimeMs = frameTimeMs(targetFrame);
    if (toTimeMs > maxFrameTime) {
      throw new Error('缩放后的关键帧超出镜头有效帧范围。');
    }
    if (toTimeMs !== ref.timeMs) anyChanged = true;

    const targetRef: DiscretePropertyKeyRef = { ...ref, timeMs: toTimeMs };
    const targetId = discretePropertyKeyId(targetRef);
    if (targetSlotOccupancy.has(targetId)) {
      throw new Error('缩放导致多个选中关键帧重叠在同一帧。');
    }
    targetSlotOccupancy.add(targetId);

    const existingAtTarget = track.keys.some((k) => k.timeMs === toTimeMs);
    if (existingAtTarget && !selectedIds.has(targetId)) {
      if (conflictPolicy === 'preserve') {
        throw new Error(`缩放目标时间 ${toTimeMs} ms 已存在未选中的关键帧。`);
      }
      replacedKeys.push(targetRef);
    }

    moves.push({ key: ref, toTimeMs });
  }

  return {
    shotId: input.shotId,
    changed: anyChanged,
    deltaFrames: 0,
    moves,
    replacedKeys,
    affectedLayerIds: [...new Set(uniqueKeys.map((k) => k.layerId))],
  };
}

/** Delete an arbitrary set of discrete property keys atomically (protects 0ms & locked layers). */
export function deleteDiscretePropertyKeys(
  project: Project,
  input: {
    readonly shotId: string;
    readonly keys: readonly DiscretePropertyKeyRef[];
  },
): Project {
  const uniqueKeys = deduplicateKeyRefs(input.keys);
  if (uniqueKeys.length === 0) return project;
  const shot = project.shots.find((s) => s.id === input.shotId);
  if (!shot) throw new Error('找不到当前镜头。');

  const deleteByTrack = new Map<string, Set<number>>();
  const affectedLayers = new Set<string>();

  for (const ref of uniqueKeys) {
    if (ref.timeMs === 0) {
      throw new Error('0 ms 起始关键帧受保护，不能删除。');
    }
    resolveTrackAndKey(project, input.shotId, ref);
    const tid = discretePropertyTrackId(ref.layerId, ref.target, ref.property);
    let set = deleteByTrack.get(tid);
    if (!set) {
      set = new Set();
      deleteByTrack.set(tid, set);
    }
    set.add(ref.timeMs);
    affectedLayers.add(ref.layerId);
  }

  const layerTrackUpdates = new Map<string, LayerTrackPatch>();
  const checkTimesByLayer = new Map<string, readonly number[]>();
  for (const layerId of affectedLayers) {
    const layer = shot.layers.find((l) => l.id === layerId)!;
    const patch = mapLayerTracksWithUpdater(layer, (track) => {
      const tid = discretePropertyTrackId(layerId, track.target, track.property);
      const removeTimes = deleteByTrack.get(tid);
      if (!removeTimes) return track;
      const remaining = track.keys.filter((k) => !removeTimes.has(k.timeMs));
      if (remaining.length === 0) {
        throw new Error('轨道必须保留起始关键帧。');
      }
      const normalized = remaining.map((k, idx) =>
        idx === remaining.length - 1 && k.curveToNext ? { ...k, curveToNext: undefined } : k,
      );
      return AnimationTrackSchema.parse({ ...track, keys: normalized });
    });
    layerTrackUpdates.set(layerId, patch);
    checkTimesByLayer.set(layerId, [0]);
  }

  return commitMultiLayerTrackUpdates(project, input.shotId, layerTrackUpdates, checkTimesByLayer);
}

/** Update easing/curve on all selected discrete keys that have a real outgoing segment. */
export function setDiscretePropertyKeysEasing(
  project: Project,
  input: {
    readonly shotId: string;
    readonly keys: readonly DiscretePropertyKeyRef[];
    readonly interpolation: AnimationInterpolation;
    readonly curveToNext?: AnimationCurve;
  },
): { readonly project: Project; readonly updatedCount: number; readonly skippedTailCount: number } {
  const uniqueKeys = deduplicateKeyRefs(input.keys);
  if (uniqueKeys.length === 0) {
    return { project, updatedCount: 0, skippedTailCount: 0 };
  }
  const shot = project.shots.find((s) => s.id === input.shotId);
  if (!shot) throw new Error('找不到当前镜头。');

  const updatesByTrack = new Map<string, Set<number>>();
  const affectedLayers = new Set<string>();
  let updatedCount = 0;
  let skippedTailCount = 0;

  for (const ref of uniqueKeys) {
    const { track, keyIndex } = resolveTrackAndKey(project, input.shotId, ref);
    if (track.property === 'appearance.visible') {
      if (input.interpolation !== 'step' || input.curveToNext) throw new Error('显隐关键帧始终使用保持插值。');
      continue;
    }
    if (keyIndex >= track.keys.length - 1) {
      skippedTailCount += 1;
      continue;
    }
    const tid = discretePropertyTrackId(ref.layerId, ref.target, ref.property);
    let set = updatesByTrack.get(tid);
    if (!set) {
      set = new Set();
      updatesByTrack.set(tid, set);
    }
    set.add(ref.timeMs);
    affectedLayers.add(ref.layerId);
    updatedCount += 1;
  }

  if (updatedCount === 0) {
    return { project, updatedCount: 0, skippedTailCount };
  }

  const layerTrackUpdates = new Map<string, LayerTrackPatch>();
  const checkTimesByLayer = new Map<string, readonly number[]>();

  for (const layerId of affectedLayers) {
    const layer = shot.layers.find((l) => l.id === layerId)!;
    const patch = mapLayerTracksWithUpdater(layer, (track) => {
      const tid = discretePropertyTrackId(layerId, track.target, track.property);
      const times = updatesByTrack.get(tid);
      if (!times) return track;
      const nextKeys = track.keys.map((key) => {
        if (!times.has(key.timeMs)) return key;
        return AnimationKeySchema.parse({
          ...key,
          interpolationToNext: input.interpolation,
          curveToNext: input.curveToNext,
        });
      });
      return AnimationTrackSchema.parse({ ...track, keys: nextKeys });
    });
    layerTrackUpdates.set(layerId, patch);
    checkTimesByLayer.set(layerId, []);
  }

  const nextProject = commitMultiLayerTrackUpdates(
    project,
    input.shotId,
    layerTrackUpdates,
    checkTimesByLayer,
  );
  return { project: nextProject, updatedCount, skippedTailCount };
}

/** Update authored numeric values on one or more discrete property keys (including 0ms). */
export function setDiscretePropertyKeysValue(
  project: Project,
  input: {
    readonly shotId: string;
    readonly keys: readonly DiscretePropertyKeyRef[];
    readonly mode: 'set' | 'delta';
    readonly value: number;
  },
): Project {
  const uniqueKeys = deduplicateKeyRefs(input.keys);
  if (uniqueKeys.length === 0) return project;
  if (!Number.isFinite(input.value)) throw new Error('关键帧数值必须是有效数字。');
  const shot = project.shots.find((s) => s.id === input.shotId);
  if (!shot) throw new Error('找不到当前镜头。');

  const updatesByTrack = new Map<string, Set<number>>();
  const checkTimesByLayer = new Map<string, Set<number>>();
  const affectedLayers = new Set<string>();

  for (const ref of uniqueKeys) {
    resolveTrackAndKey(project, input.shotId, ref);
    const tid = discretePropertyTrackId(ref.layerId, ref.target, ref.property);
    let set = updatesByTrack.get(tid);
    if (!set) {
      set = new Set();
      updatesByTrack.set(tid, set);
    }
    set.add(ref.timeMs);
    affectedLayers.add(ref.layerId);
    let checks = checkTimesByLayer.get(ref.layerId);
    if (!checks) {
      checks = new Set();
      checkTimesByLayer.set(ref.layerId, checks);
    }
    checks.add(ref.timeMs);
  }

  const layerTrackUpdates = new Map<string, LayerTrackPatch>();
  for (const layerId of affectedLayers) {
    const layer = shot.layers.find((l) => l.id === layerId)!;
    const patch = mapLayerTracksWithUpdater(layer, (track) => {
      const tid = discretePropertyTrackId(layerId, track.target, track.property);
      const times = updatesByTrack.get(tid);
      if (!times) return track;
      const nextKeys = track.keys.map((key) => {
        if (!times.has(key.timeMs)) return key;
        const nextVal = input.mode === 'set' ? input.value : key.value + input.value;
        return AnimationKeySchema.parse({ ...key, value: nextVal });
      });
      return AnimationTrackSchema.parse({ ...track, keys: nextKeys });
    });
    layerTrackUpdates.set(layerId, patch);
  }

  const checkTimesList = new Map<string, readonly number[]>(
    [...checkTimesByLayer.entries()].map(([id, set]) => [id, [...set]]),
  );
  return commitMultiLayerTrackUpdates(project, input.shotId, layerTrackUpdates, checkTimesList);
}

/** Copy selected discrete property keys relative to the earliest copied key. */
export function copyDiscretePropertyKeys(
  project: Project,
  input: {
    readonly shotId: string;
    readonly keys: readonly DiscretePropertyKeyRef[];
  },
): DiscretePropertyKeyClipboard {
  const uniqueKeys = deduplicateKeyRefs(input.keys);
  if (uniqueKeys.length === 0) {
    throw new Error('请先选择要复制的关键帧。');
  }
  const anchorTimeMs = Math.min(...uniqueKeys.map((k) => k.timeMs));
  const anchorFrame = frameIndexForTimeMs(anchorTimeMs);
  const entries: DiscretePropertyKeyClipboardEntry[] = uniqueKeys.map((ref) => {
    const { track, keyIndex, key } = resolveTrackAndKey(project, input.shotId, ref);
    const hadOutgoingSegment = keyIndex < track.keys.length - 1;
    return {
      sourceLayerId: ref.layerId,
      target: ref.target,
      property: ref.property,
      relativeFrames: frameIndexForTimeMs(ref.timeMs) - anchorFrame,
      value: key.value,
      interpolationToNext: key.interpolationToNext,
      ...(hadOutgoingSegment && key.curveToNext ? { curveToNext: key.curveToNext } : {}),
      hadOutgoingSegment,
    };
  });
  return { anchorTimeMs, entries };
}

/** Paste copied discrete property keys aligned to `targetTimeMs`, checking compatibility and collisions. */
export function pasteDiscretePropertyKeys(
  project: Project,
  input: {
    readonly shotId: string;
    readonly clipboard: DiscretePropertyKeyClipboard;
    readonly targetTimeMs: number;
    readonly targetLayerId?: string;
    readonly conflictPolicy?: DiscreteKeyConflictPolicy;
  },
): DiscretePropertyKeyMutationResult & { readonly replacedKeys: readonly DiscretePropertyKeyRef[] } {
  const replacedKeys: DiscretePropertyKeyRef[] = [];
  const conflictPolicy = input.conflictPolicy ?? 'preserve';
  if (input.clipboard.entries.length === 0) {
    throw new Error('剪贴板中没有可粘贴的关键帧。');
  }
  const shot = project.shots.find((s) => s.id === input.shotId);
  if (!shot) throw new Error('找不到当前镜头。');
  if (!isValidFrameTime(input.targetTimeMs) || input.targetTimeMs < 0) {
    throw new Error('粘贴起点必须在项目帧网格上。');
  }
  const baseFrame = frameIndexForTimeMs(input.targetTimeMs);
  const maxFrameTime = lastValidFrameTime(shot.durationMs);

  const additionsByTrack = new Map<string, AnimationKey[]>();
  const checkTimesByLayer = new Map<string, Set<number>>();
  const remappedKeys: DiscretePropertyKeyRef[] = [];
  const affectedLayers = new Set<string>();

  for (const entry of input.clipboard.entries) {
    const destLayerId = input.targetLayerId ?? entry.sourceLayerId;
    const destLayer = shot.layers.find((l) => l.id === destLayerId);
    if (!destLayer) throw new Error('找不到目标图层。');
    if (destLayer.locked) throw new Error(`图层「${destLayer.name}」已锁定，无法粘贴关键帧。`);
    const destTarget: AnimationTargetRef =
      input.targetLayerId && entry.target.kind === 'layer'
        ? { kind: 'layer', layerId: destLayerId }
        : entry.target;
    const track = findLayerTrack(destLayer, destTarget, entry.property);
    if (!track) {
      throw new Error(`目标图层「${destLayer.name}」缺少兼容的属性轨道。`);
    }
    const destTimeMs = frameTimeMs(baseFrame + entry.relativeFrames);
    if (destTimeMs === 0) {
      throw new Error('不能通过粘贴覆盖受保护的 0 ms 起始关键帧。');
    }
    if (destTimeMs > maxFrameTime) {
      throw new Error('粘贴后的关键帧超出镜头有效帧范围。');
    }
    if (track.keys.some((k) => k.timeMs === destTimeMs)) {
      if (conflictPolicy === 'preserve') {
        throw new Error(`目标时间 ${destTimeMs} ms 已存在关键帧，请调整位置或明确选择替换。`);
      }
      replacedKeys.push({ layerId: destLayerId, target: destTarget, property: entry.property, timeMs: destTimeMs });
    }

    const tid = discretePropertyTrackId(destLayerId, destTarget, entry.property);
    let list = additionsByTrack.get(tid);
    if (list?.some(key => key.timeMs === destTimeMs)) throw new Error('多个来源键不能粘贴到同一个目标键。');
    if (!list) {
      list = [];
      additionsByTrack.set(tid, list);
    }
    list.push(
      AnimationKeySchema.parse({
        timeMs: destTimeMs,
        value: entry.value,
        interpolationToNext: entry.interpolationToNext,
        ...(entry.hadOutgoingSegment && entry.curveToNext ? { curveToNext: entry.curveToNext } : {}),
      }),
    );
    affectedLayers.add(destLayerId);
    let checks = checkTimesByLayer.get(destLayerId);
    if (!checks) {
      checks = new Set();
      checkTimesByLayer.set(destLayerId, checks);
    }
    checks.add(destTimeMs);
    remappedKeys.push({
      layerId: destLayerId,
      target: destTarget,
      property: entry.property,
      timeMs: destTimeMs,
    });
  }

  const layerTrackUpdates = new Map<string, LayerTrackPatch>();
  for (const layerId of affectedLayers) {
    const layer = shot.layers.find((l) => l.id === layerId)!;
    const patch = mapLayerTracksWithUpdater(layer, (track) => {
      const tid = discretePropertyTrackId(layerId, track.target, track.property);
      const additions = additionsByTrack.get(tid);
      if (!additions) return track;
      const additionTimes = new Set(additions.map((k) => k.timeMs));
      const merged = [
        ...track.keys.filter((k) => !additionTimes.has(k.timeMs)),
        ...additions,
      ].sort((a, b) => a.timeMs - b.timeMs);
      const normalized = merged.map((k, idx) =>
        idx === merged.length - 1 && k.curveToNext ? { ...k, curveToNext: undefined } : k,
      );
      return AnimationTrackSchema.parse({ ...track, keys: normalized });
    });
    layerTrackUpdates.set(layerId, patch);
  }

  const checkTimesList = new Map<string, readonly number[]>(
    [...checkTimesByLayer.entries()].map(([id, set]) => [id, [...set]]),
  );
  const nextProject = commitMultiLayerTrackUpdates(
    project,
    input.shotId,
    layerTrackUpdates,
    checkTimesList,
  );
  return { project: nextProject, remappedKeys, replacedKeys };
}

/** Insert a sampled keyframe at `timeMs` on a single property track, preserving curves on both sides. */
export function insertDiscretePropertyKeyAtTime(
  project: Project,
  input: {
    readonly shotId: string;
    readonly layerId: string;
    readonly target: AnimationTargetRef;
    readonly property: AnimationProperty;
    readonly timeMs: number;
  },
): Project {
  const shot = project.shots.find((s) => s.id === input.shotId);
  if (!shot) throw new Error('找不到当前镜头。');
  const layer = shot.layers.find((l) => l.id === input.layerId);
  if (!layer || layer.locked || !layer.shotMotion) {
    throw new Error('目标属性轨道不可编辑。');
  }
  if (!isValidFrameTime(input.timeMs) || input.timeMs < 0 || input.timeMs > shot.durationMs) {
    throw new Error('插入关键帧的位置必须位于镜头内的有效帧。');
  }
  const track = findLayerTrack(layer, input.target, input.property);
  if (!track) throw new Error('找不到目标属性轨道。');
  if (track.keys.some((k) => k.timeMs === input.timeMs)) return project;
  const nextKeys = insertAnimationTrackSample(track.keys, input.timeMs);
  const patch = mapLayerTracksWithUpdater(layer, (candidate) =>
    candidate === track ? AnimationTrackSchema.parse({ ...track, keys: nextKeys }) : candidate,
  );
  return commitMultiLayerTrackUpdates(
    project,
    input.shotId,
    new Map([[layer.id, patch]]),
    new Map([[layer.id, [input.timeMs]]]),
  );
}
