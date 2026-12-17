import type { CompositionPlayback } from './models/compositionPlayback';
import { exportFrameTimeMs, frameIndexForTimeMs, frameTimeMs } from './timeline/frame-grid';

const BOUNDARY_EPSILON_MS = 0.0000001;
export type CompositionClockDirection = 1 | -1;
export interface CompositionSample {
  /** Which side owns an exact boundary: +1 is above, -1 is below. */
  readonly direction: CompositionClockDirection;
  /** Unclamped affine clock for child compositions; use with direction. */
  readonly clockTimeMs: number;
  readonly sourceTimeMs: number;
  readonly frameIndex: number;
  readonly frameStartMs: number;
  readonly pass: number;
  readonly holding: boolean;
}

export function compositionClockBounds(durationMs: number, fps: number, timing?: CompositionPlayback) {
  const total = Math.ceil(durationMs * fps / 1000);
  const first = timing?.firstFrame ?? 0;
  const last = timing?.endFrameExclusive ?? total;
  if (first < 0 || last > total || first >= last) return undefined;
  const start = first * 1000 / fps, end = Math.min(durationMs, last * 1000 / fps);
  if (end <= start) return undefined;
  // An exact run of whole frames is independent of its source in-point.
  const span = end === durationMs && durationMs < last * 1000 / fps ? end - start : (last - first) * 1000 / fps;
  return { start, end, first, last, span };
}

function exactGridTime(timeMs: number, fps: number): number | undefined {
  if (!Number.isInteger(timeMs)) return undefined;
  const index = frameIndexForTimeMs(timeMs, fps);
  return timeMs === exportFrameTimeMs(index, fps) || timeMs === frameTimeMs(index, fps) ? index * 1000 / fps : undefined;
}

function halfOpenIndex(position: number, direction: CompositionClockDirection): number {
  const nearest = Math.round(position);
  return Math.abs(position - nearest) <= 1e-10
    ? nearest - (direction < 0 ? 1 : 0) : Math.floor(position);
}

/** Convert one occurrence clock without quantizing any intermediate source time. */
export function sampleCompositionSource(durationMs: number, fps: number, parentTimeMs: number, timing?: CompositionPlayback,
  parentClock?: 'frame-sample' | 'continuous', parentDirection: CompositionClockDirection = 1): CompositionSample | undefined {
  const range = compositionClockBounds(durationMs, fps, timing);
  const startMs = timing?.startMs ?? 0;
  if (!range || !Number.isFinite(parentTimeMs)) return undefined;
  const delta = parentTimeMs - startMs;
  // Authoring and export encode a frame boundary as rounded integer milliseconds.
  // Normalizing the outer clock prevents an integer such as 333 ms from
  // repeating the previous source frame. Nested clocks are already continuous.
  const exactParent = parentClock === 'frame-sample' ? exactGridTime(parentTimeMs, fps) : undefined;
  const continuous = exactParent !== undefined
    ? exactParent - (exactGridTime(startMs, fps) ?? startMs)
    : parentClock === undefined && timing?.frameWindow ? exactGridTime(delta, fps) ?? delta : delta;
  const elapsed = continuous * (timing?.rate ?? 1);
  const plays = timing?.loop ? timing.passes ?? Infinity : 1;
  const currentPass = halfOpenIndex(elapsed / range.span, parentDirection);
  if (currentPass < 0) return undefined;
  const held = currentPass >= plays;
  if (held && timing?.endBehavior === 'release') return undefined;
  const pass = held ? plays - 1 : currentPass;
  const progress = held ? range.span : Math.min(range.span, Math.max(0, elapsed - pass * range.span));
  const raw = timing?.reverse ? range.end - progress : range.start + progress;
  const clockTimeMs = Math.max(range.start, Math.min(range.end, raw));
  const sourceTimeMs = Math.max(range.start, Math.min(range.end - BOUNDARY_EPSILON_MS, clockTimeMs));
  // Hold approaches the final endpoint from *inside* the source span even
  // after a reversal. Pass this side of the boundary, not a time offset that
  // could evaporate or change sign after another composition's rate transform.
  const direction = held ? (timing?.reverse ? 1 : -1)
    : timing?.reverse ? (parentDirection === 1 ? -1 : 1) : parentDirection;
  const frameIndex = Math.max(range.first, Math.min(range.last - 1, halfOpenIndex(clockTimeMs * fps / 1000, direction)));
  return { sourceTimeMs, clockTimeMs, frameIndex, frameStartMs: frameIndex * 1000 / fps, pass, holding: held, direction };
}

/** Source edits target a specific pass. Held frames have no unique parent position. */
export function parentTimeForCompositionSample(durationMs: number, fps: number,
  sourceTimeMs: number, pass: number, timing?: CompositionPlayback) {
  const range = compositionClockBounds(durationMs, fps, timing);
  if (!range || !Number.isInteger(pass) || pass < 0 || (!timing?.loop && pass !== 0) ||
    (timing?.passes !== undefined && pass >= timing.passes) || sourceTimeMs < range.start || sourceTimeMs >= range.end) return undefined;
  const offset = timing?.reverse ? Math.min(range.span - BOUNDARY_EPSILON_MS, range.end - sourceTimeMs) : sourceTimeMs - range.start;
  const elapsed = offset + pass * range.span;
  return (timing?.startMs ?? 0) + elapsed / (timing?.rate ?? 1);
}
