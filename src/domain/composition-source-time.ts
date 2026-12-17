import type { CompositionPlayback } from './models/compositionPlayback';
import { exportFrameTimeMs, frameIndexForTimeMs, frameTimeMs } from './timeline/frame-grid';

const BOUNDARY_EPSILON_MS = 0.0000001;
export type CompositionClockDirection = 1 | -1;
export interface CompositionSample {
  readonly direction: CompositionClockDirection;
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
  if (continuous < 0) return undefined;
  const elapsed = continuous * (timing?.rate ?? 1);
  const plays = timing?.loop ? timing.passes ?? Infinity : 1;
  // Choose the half-open interval approached by the output clock without
  // shifting the underlying affine sample sent to the next nested instance.
  const approached = elapsed + parentDirection * BOUNDARY_EPSILON_MS * 0.25;
  if (approached < 0) return undefined;
  const held = approached >= range.span * plays;
  if (held && timing?.endBehavior === 'release') return undefined;
  const pass = held ? plays - 1 : Math.floor(approached / range.span);
  // A hold is the last interior sample, not the next half-open interval.
  // Keep a small inward margin even after rate changes further down the path.
  const heldInset = Math.min(range.span / 2, BOUNDARY_EPSILON_MS);
  const progress = held ? range.span - heldInset : Math.min(range.span, Math.max(0, elapsed - pass * range.span));
  const raw = timing?.reverse ? range.end - progress : range.start + progress;
  const sourceTimeMs = Math.max(range.start, Math.min(range.end - BOUNDARY_EPSILON_MS, raw));
  // Reverse [in, out) owns the frame just below each boundary. Keep the
  // continuous value for child clocks so a double reversal stays exact.
  const direction = timing?.reverse ? parentDirection === 1 ? -1 : 1 : parentDirection;
  const frameEvaluationMs = direction < 0 ? Math.max(range.start, raw - BOUNDARY_EPSILON_MS) : sourceTimeMs;
  const frameIndex = Math.max(range.first, Math.min(range.last - 1, Math.floor(frameEvaluationMs * fps / 1000 + 1e-10)));
  return { sourceTimeMs, frameIndex, frameStartMs: frameIndex * 1000 / fps, pass, holding: held, direction };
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
