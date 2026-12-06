import {
  frameTimeMs,
  lastValidFrameTime,
  resolveTimelineFrameTime,
  type Shot,
} from '../../../domain';
import { clampTime, snapToFrame, TIMELINE_FPS, type RulerTick } from './timeGeometry';

export type TimelineSnapKind = 'playhead' | 'keyframe' | 'clip-edge' | 'tick';

export interface TimelineSnapCandidate {
  readonly timeMs: number;
  readonly kind: TimelineSnapKind;
  readonly id: string;
}

export interface TimelineSnapResult {
  readonly snappedTimeMs: number;
  readonly guideTimeMs: number;
  readonly distancePx: number;
  readonly candidate: TimelineSnapCandidate;
}

export interface ResolveTimelineSnapOptions {
  readonly targetTimeMs: number;
  readonly pixelsPerMs: number;
  readonly durationMs: number;
  readonly candidates: readonly TimelineSnapCandidate[];
  readonly thresholdPx?: number;
  readonly excludeIds?: ReadonlySet<string>;
  readonly isLegal?: (candidate: TimelineSnapCandidate) => boolean;
}

export const DEFAULT_TIMELINE_SNAP_THRESHOLD_PX = 8;

function snapKindPriority(kind: TimelineSnapKind): number {
  switch (kind) {
    case 'playhead':
      return 0;
    case 'keyframe':
    case 'clip-edge':
      return 1;
    case 'tick':
      return 2;
  }
}

/**
 * Resolve the best legal auxiliary snap candidate within a screen-pixel threshold.
 *
 * Adapted from OpenCut Classic's pixel-threshold nearest-candidate snap resolver
 * (cf5e79e, MIT) with Panda Stage's deterministic tie-break contract (Q186):
 * 1. Nearest legal candidate in screen pixels
 * 2. Playhead > Keyframe / Clip Edge > Auxiliary Tick
 * 3. Stable candidate id order, then ascending timeMs
 */
export function resolveTimelineSnap({
  targetTimeMs,
  pixelsPerMs,
  durationMs,
  candidates,
  thresholdPx = DEFAULT_TIMELINE_SNAP_THRESHOLD_PX,
  excludeIds,
  isLegal,
}: ResolveTimelineSnapOptions): TimelineSnapResult | null {
  if (
    !Number.isFinite(targetTimeMs) ||
    !Number.isFinite(pixelsPerMs) ||
    pixelsPerMs <= 0 ||
    !Number.isFinite(durationMs) ||
    durationMs <= 0 ||
    !Number.isFinite(thresholdPx) ||
    thresholdPx <= 0
  ) {
    return null;
  }

  const maxDeltaMs = thresholdPx / pixelsPerMs;
  const EPSILON_PX = 1e-6;
  let best: TimelineSnapResult | null = null;

  for (const candidate of candidates) {
    if (!Number.isFinite(candidate.timeMs)) continue;
    if (candidate.timeMs < 0 || candidate.timeMs > durationMs) continue;
    if (excludeIds?.has(candidate.id)) continue;
    if (isLegal && !isLegal(candidate)) continue;

    const deltaMs = Math.abs(candidate.timeMs - targetTimeMs);
    if (deltaMs > maxDeltaMs + 1e-9) continue;

    const distancePx = deltaMs * pixelsPerMs;
    if (distancePx > thresholdPx + EPSILON_PX) continue;

    if (!best) {
      best = {
        snappedTimeMs: candidate.timeMs,
        guideTimeMs: candidate.timeMs,
        distancePx,
        candidate,
      };
      continue;
    }

    const diffPx = distancePx - best.distancePx;
    if (diffPx < -EPSILON_PX) {
      best = {
        snappedTimeMs: candidate.timeMs,
        guideTimeMs: candidate.timeMs,
        distancePx,
        candidate,
      };
      continue;
    }

    if (Math.abs(diffPx) <= EPSILON_PX) {
      const candidatePriority = snapKindPriority(candidate.kind);
      const bestPriority = snapKindPriority(best.candidate.kind);
      if (
        candidatePriority < bestPriority ||
        (candidatePriority === bestPriority &&
          (candidate.id.localeCompare(best.candidate.id) < 0 ||
            (candidate.id === best.candidate.id && candidate.timeMs < best.candidate.timeMs)))
      ) {
        best = {
          snappedTimeMs: candidate.timeMs,
          guideTimeMs: candidate.timeMs,
          distancePx,
          candidate,
        };
      }
    }
  }

  return best;
}

export interface SnapTimeWithFrameGridOptions {
  readonly rawTimeMs: number;
  readonly durationMs: number;
  readonly pixelsPerMs: number;
  readonly snapEnabled: boolean;
  readonly bypassAuxiliarySnap?: boolean;
  readonly alignToFrameGrid?: boolean;
  readonly fps?: number;
  readonly candidates: readonly TimelineSnapCandidate[];
  readonly thresholdPx?: number;
  readonly excludeIds?: ReadonlySet<string>;
  readonly isLegal?: (candidate: TimelineSnapCandidate) => boolean;
}

export interface SnapTimeWithFrameGridResult {
  readonly timeMs: number;
  readonly guideTimeMs: number | null;
  readonly snappedCandidate: TimelineSnapCandidate | null;
}

/**
 * Combine auxiliary magnetic snapping with the formal project frame grid.
 * Auxiliary snapping is controlled by `snapEnabled` and temporary bypass (Alt),
 * whereas the formal project frame grid (using exact `frameTimeMs`) is never
 * disabled by the magnet toggle.
 */
export function snapTimeWithFrameGrid({
  rawTimeMs,
  durationMs,
  pixelsPerMs,
  snapEnabled,
  bypassAuxiliarySnap = false,
  alignToFrameGrid = true,
  fps = TIMELINE_FPS,
  candidates,
  thresholdPx = DEFAULT_TIMELINE_SNAP_THRESHOLD_PX,
  excludeIds,
  isLegal,
}: SnapTimeWithFrameGridOptions): SnapTimeWithFrameGridResult {
  const clamped = clampTime(rawTimeMs, durationMs);
  const auxiliary =
    snapEnabled && !bypassAuxiliarySnap
      ? resolveTimelineSnap({
          targetTimeMs: clamped,
          pixelsPerMs,
          durationMs,
          candidates,
          thresholdPx,
          excludeIds,
          isLegal: (candidate) => {
            if (isLegal && !isLegal(candidate)) return false;
            if (!alignToFrameGrid) return true;
            const snappedCandidateTime = snapToFrame(candidate.timeMs, fps);
            return snappedCandidateTime <= durationMs;
          },
        })
      : null;

  if (auxiliary) {
    const snapped = alignToFrameGrid
      ? clampTime(
          auxiliary.snappedTimeMs === durationMs
            ? durationMs
            : snapToFrame(auxiliary.snappedTimeMs, fps),
          durationMs,
        )
      : clampTime(Math.round(auxiliary.snappedTimeMs), durationMs);
    return {
      timeMs: snapped,
      guideTimeMs: snapped,
      snappedCandidate: auxiliary.candidate,
    };
  }

  if (!alignToFrameGrid) {
    return {
      timeMs: clampTime(Math.round(clamped), durationMs),
      guideTimeMs: null,
      snappedCandidate: null,
    };
  }

  const maxLegal = lastValidFrameTime(durationMs);
  const frameIndex = Math.round((clamped * fps) / 1_000);
  const gridTime = Math.min(maxLegal, frameTimeMs(Math.max(0, frameIndex)));
  const finalTime =
    clamped === durationMs ? durationMs : resolveTimelineFrameTime(gridTime, durationMs);
  return {
    timeMs: finalTime,
    guideTimeMs: null,
    snappedCandidate: null,
  };
}

export interface CollectShotSnapCandidatesOptions {
  readonly shot: Shot;
  readonly playheadMs: number;
  readonly ticks?: readonly RulerTick[];
  readonly includePlayhead?: boolean;
  readonly includeKeys?: boolean;
  readonly includeClipEdges?: boolean;
  readonly includeTicks?: boolean;
  readonly excludeIds?: ReadonlySet<string>;
}

/** Collect legal snap candidates from the active shot, playhead, and ruler ticks. */
export function collectShotSnapCandidates({
  shot,
  playheadMs,
  ticks = [],
  includePlayhead = true,
  includeKeys = true,
  includeClipEdges = true,
  includeTicks = true,
  excludeIds,
}: CollectShotSnapCandidatesOptions): TimelineSnapCandidate[] {
  const result: TimelineSnapCandidate[] = [];
  const push = (candidate: TimelineSnapCandidate): void => {
    if (excludeIds?.has(candidate.id)) return;
    if (candidate.timeMs < 0 || candidate.timeMs > shot.durationMs) return;
    result.push(candidate);
  };

  if (includePlayhead) {
    push({ timeMs: playheadMs, kind: 'playhead', id: 'playhead' });
  }

  if (includeKeys) {
    for (const key of shot.camera?.keys ?? []) {
      push({ timeMs: key.timeMs, kind: 'keyframe', id: `camera:${key.timeMs}` });
    }
    for (const layer of shot.layers) {
      for (const track of layer.shotMotion?.tracks ?? []) {
        for (const key of track.keys) {
          push({
            timeMs: key.timeMs,
            kind: 'keyframe',
            id: `key:${layer.id}:${track.property}:${key.timeMs}`,
          });
        }
      }
      for (const key of layer.parentKeys ?? []) {
        push({ timeMs: key.timeMs, kind: 'keyframe', id: `parent:${layer.id}:${key.timeMs}` });
      }
      for (const key of layer.depthKeys ?? []) {
        push({ timeMs: key.timeMs, kind: 'keyframe', id: `depth:${layer.id}:${key.timeMs}` });
      }
    }
  }

  if (includeClipEdges) {
    for (const event of shot.timelineEvents) {
      push({ timeMs: event.startMs, kind: 'clip-edge', id: `event:${event.id}:start` });
      if ('endMs' in event && typeof event.endMs === 'number') {
        push({ timeMs: event.endMs, kind: 'clip-edge', id: `event:${event.id}:end` });
      }
    }
    for (const dialogue of shot.dialogues) {
      push({ timeMs: dialogue.startMs, kind: 'clip-edge', id: `dialogue:${dialogue.id}:start` });
      push({ timeMs: dialogue.endMs, kind: 'clip-edge', id: `dialogue:${dialogue.id}:end` });
    }
    for (const clip of shot.audioClips) {
      push({ timeMs: clip.startMs, kind: 'clip-edge', id: `audio:${clip.id}:start` });
      push({ timeMs: clip.endMs, kind: 'clip-edge', id: `audio:${clip.id}:end` });
    }
  }

  if (includeTicks) {
    for (const tick of ticks) {
      push({ timeMs: tick.timeMs, kind: 'tick', id: `tick:${tick.timeMs}` });
    }
  }

  return result;
}
