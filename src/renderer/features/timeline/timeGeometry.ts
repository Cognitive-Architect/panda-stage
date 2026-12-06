import { PROJECT_FPS } from '../../../domain/constants';
import {
  frameDurationMs as domainFrameDurationMs,
  frameIndexForTimeMs,
  frameTimeMs,
  lastValidFrameTime,
  integerFrameSpanMs as domainIntegerFrameSpanMs,
  snapToFrame as domainSnapToFrame,
} from '../../../domain/timeline/frame-grid';
import { layerCompositeKeyTimes, type Shot } from '../../../domain';

export type TimelineTimeDisplayMode = 'timecode' | 'frames';

/** Timeline time base. Panda Stage renders at 24 FPS. */
export const TIMELINE_FPS = PROJECT_FPS;

export const MIN_TIMELINE_ZOOM = 1;
export const MAX_TIMELINE_ZOOM = 8;

/** Milliseconds spanned by a single frame at the timeline FPS. */
export function frameDurationMs(fps: number = TIMELINE_FPS): number {
  return domainFrameDurationMs(fps);
}

/**
 * Clamp a time value into the inclusive `[0, durationMs]` window.
 * Negative or non-finite durations collapse to `0`, so an empty timeline
 * never produces a playhead offset.
 */
export function clampTime(timeMs: number, durationMs: number): number {
  if (!Number.isFinite(timeMs)) return 0;
  const dur = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0;
  return Math.min(Math.max(0, timeMs), dur);
}

/**
 * Snap a time value to the nearest frame boundary at the timeline FPS.
 * Pure geometry only — never clamps to shot duration (callers clamp after).
 */
export function snapToFrame(timeMs: number, fps: number = TIMELINE_FPS): number {
  return domainSnapToFrame(timeMs, fps);
}

/** Integer persisted span for one Timeline frame at the active FPS. */
export function integerFrameSpanMs(fps: number = TIMELINE_FPS): number {
  return domainIntegerFrameSpanMs(fps);
}

/** Pixels per millisecond for a given viewport width, duration and zoom. */
export function computePixelsPerMs(
  viewportWidthPx: number,
  durationMs: number,
  zoom: number = 1,
): number {
  if (!Number.isFinite(viewportWidthPx) || viewportWidthPx <= 0) return 0;
  const dur = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0;
  if (dur <= 0) return 0;
  const safeZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  return (viewportWidthPx / dur) * safeZoom;
}

/** Map a real time (ms) to an x offset (px) inside the timeline track. */
export function timeToPx(timeMs: number, pixelsPerMs: number): number {
  if (!Number.isFinite(pixelsPerMs) || pixelsPerMs <= 0) return 0;
  return Math.max(0, timeMs) * pixelsPerMs;
}

/** Map an x offset (px) back to a real time (ms). Inverse of `timeToPx`. */
export function pxToTime(px: number, pixelsPerMs: number): number {
  if (!Number.isFinite(pixelsPerMs) || pixelsPerMs <= 0) return 0;
  return Math.max(0, px) / pixelsPerMs;
}

/** Keep zoom inside the supported `[1, 8]` band. */
export function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom) || zoom <= 0) return 1;
  return Math.min(MAX_TIMELINE_ZOOM, Math.max(MIN_TIMELINE_ZOOM, zoom));
}

export function stepTimelineTime(currentMs: number, durationMs: number, direction: -1 | 1): number {
  if (currentMs >= durationMs) {
    if (direction === 1) return durationMs;
    const lastFrame = lastValidFrameTime(durationMs);
    if (lastFrame < durationMs) return lastFrame;
  }
  const frame = Math.round(currentMs / frameDurationMs());
  return clampTime(frameTimeMs(frame + direction), durationMs);
}

/** Keep the time under a viewport-relative pixel fixed as the view changes scale. */
export function anchoredTimelineScroll(scrollPx: number, anchorPx: number, beforeScale: number, afterScale: number,
  durationMs: number, viewportWidth: number): number {
  const time = pxToTime(scrollPx + anchorPx, beforeScale);
  const maximum = Math.max(0, timeToPx(durationMs, afterScale) - viewportWidth);
  return Math.min(maximum, Math.max(0, timeToPx(time, afterScale) - anchorPx));
}

/** Format a time value as `mm:ss.mmm` for the timeline readout. */
export function formatTimecode(timeMs: number): string {
  const safe = Number.isFinite(timeMs) && timeMs > 0 ? timeMs : 0;
  const totalMs = Math.round(safe);
  const ms = totalMs % 1000;
  const totalSec = Math.floor(totalMs / 1000);
  const sec = totalSec % 60;
  const min = Math.floor(totalSec / 60);
  const pad = (n: number, width: number): string => String(n).padStart(width, '0');
  return `${pad(min, 2)}:${pad(sec, 2)}.${pad(ms, 3)}`;
}

/** Format a time value as a zero-based frame label (`F0`, `F24`) on the formal FPS grid. */
export function formatFrameNumber(timeMs: number, fps: number = TIMELINE_FPS): string {
  const safe = Number.isFinite(timeMs) && timeMs > 0 ? timeMs : 0;
  const frameIndex = fps === TIMELINE_FPS
    ? frameIndexForTimeMs(safe)
    : Math.max(0, Math.round((safe * fps) / 1_000));
  return `F${frameIndex}`;
}

/** Format a timeline time readout according to the active display mode. */
export function formatTimelineReadout(
  timeMs: number,
  mode: TimelineTimeDisplayMode = 'timecode',
  fps: number = TIMELINE_FPS,
): string {
  return mode === 'frames' ? formatFrameNumber(timeMs, fps) : formatTimecode(timeMs);
}

/**
 * Collect sorted unique navigable keyframe times for a shot or a specific focused layer.
 * When `focusedLayerId` is provided and has keys, those keys take precedence;
 * otherwise falls back to all legal keyframe times in the shot.
 */
export function collectNavigableKeyTimes(
  shot: Shot | null | undefined,
  focusedLayerId?: string | null,
): number[] {
  if (!shot) return [];
  const collectLayerTimes = (layer: Shot['layers'][number]): number[] => {
    const times = new Set<number>(layerCompositeKeyTimes(layer));
    for (const track of layer.shotMotion?.tracks ?? []) {
      for (const key of track.keys) times.add(key.timeMs);
    }
    for (const key of layer.parentKeys ?? []) times.add(key.timeMs);
    for (const key of layer.depthKeys ?? []) times.add(key.timeMs);
    for (const event of shot.timelineEvents) {
      if ('layerId' in event && event.layerId === layer.id) {
        times.add(event.startMs);
        if ('endMs' in event && typeof event.endMs === 'number') {
          times.add(event.endMs);
        }
      }
    }
    return [...times]
      .filter((t) => Number.isFinite(t) && t >= 0 && t <= shot.durationMs)
      .sort((a, b) => a - b);
  };

  if (focusedLayerId) {
    const focusedLayer = shot.layers.find((layer) => layer.id === focusedLayerId);
    if (focusedLayer) {
      const focusedTimes = collectLayerTimes(focusedLayer);
      if (focusedTimes.length > 0) return focusedTimes;
    }
  }

  const allTimes = new Set<number>();
  for (const key of shot.camera?.keys ?? []) allTimes.add(key.timeMs);
  for (const layer of shot.layers) {
    for (const t of collectLayerTimes(layer)) allTimes.add(t);
  }
  return [...allTimes]
    .filter((t) => Number.isFinite(t) && t >= 0 && t <= shot.durationMs)
    .sort((a, b) => a - b);
}

/** Find the previous or next keyframe time strictly before/after `currentTimeMs`. */
export function resolveAdjacentKeyTime(
  currentTimeMs: number,
  direction: -1 | 1,
  keyTimes: readonly number[],
): number | null {
  if (keyTimes.length === 0) return null;
  if (direction === -1) {
    for (let i = keyTimes.length - 1; i >= 0; i -= 1) {
      if (keyTimes[i]! < currentTimeMs) return keyTimes[i]!;
    }
    return null;
  }
  for (let i = 0; i < keyTimes.length; i += 1) {
    if (keyTimes[i]! > currentTimeMs) return keyTimes[i]!;
  }
  return null;
}

export interface RulerTick {
  timeMs: number;
  px: number;
  label: string;
}

/**
 * Produce evenly spaced, frame-aligned ruler ticks for a given duration and
 * pixel scale. Pure: the same inputs always yield the same ticks, and the
 * label/time invariant holds regardless of zoom.
 */
export function generateRulerTicks(
  durationMs: number,
  pixelsPerMs: number,
  maxTicks: number = 10,
  displayMode: TimelineTimeDisplayMode = 'timecode',
): RulerTick[] {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return [];
  if (!Number.isFinite(pixelsPerMs) || pixelsPerMs <= 0) return [];
  const frameMs = frameDurationMs();
  const totalPx = durationMs * pixelsPerMs;
  const targetStepPx = totalPx / Math.max(1, maxTicks);
  const niceFrameSteps = [
    1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000,
  ];
  let frameStep = niceFrameSteps[niceFrameSteps.length - 1]!;
  for (const candidate of niceFrameSteps) {
    if (candidate * frameMs * pixelsPerMs >= targetStepPx) {
      frameStep = candidate;
      break;
    }
  }
  const ticks: RulerTick[] = [];
  const roundedDuration = Math.round(durationMs);
  for (let t = 0; t <= roundedDuration + 0.5; t += frameStep * frameMs) {
    const timeMs = Math.min(Math.round(t), roundedDuration);
    ticks.push({
      timeMs,
      px: timeMs * pixelsPerMs,
      label: formatTimelineReadout(timeMs, displayMode),
    });
    if (timeMs >= roundedDuration) break;
  }
  return ticks;
}
