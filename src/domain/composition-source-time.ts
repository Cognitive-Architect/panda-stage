import type { CompositionPlayback } from './models/compositionPlayback';
import { exportFrameTimeMs, frameIndexForTimeMs, frameTimeMs } from './timeline/frame-grid';

const BOUNDARY_EPSILON_MS = 0.0000001;
export interface CompositionSample {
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
  return { start, end, first, last, span: end - start };
}

/** Convert one occurrence clock without quantizing any intermediate source time. */
export function sampleCompositionSource(durationMs: number, fps: number, parentTimeMs: number, timing?: CompositionPlayback): CompositionSample | undefined {
  const range = compositionClockBounds(durationMs, fps, timing);
  const startMs = timing?.startMs ?? 0;
  if (!range || !Number.isFinite(parentTimeMs) || parentTimeMs < startMs) return undefined;
  const delta = parentTimeMs - startMs;
  const gridIndex = timing?.frameWindow && Number.isInteger(delta) ? frameIndexForTimeMs(delta, fps) : undefined;
  const continuous = gridIndex !== undefined && (delta === exportFrameTimeMs(gridIndex, fps) || delta === frameTimeMs(gridIndex, fps))
    ? gridIndex * 1000 / fps : delta;
  const elapsed = continuous * (timing?.rate ?? 1);
  const plays = timing?.loop ? timing.passes ?? Infinity : 1;
  const held = elapsed >= range.span * plays;
  if (held && timing?.endBehavior === 'release') return undefined;
  const pass = held ? plays - 1 : Math.floor(elapsed / range.span);
  const progress = held ? range.span : elapsed - pass * range.span;
  const raw = timing?.reverse ? range.end - progress : range.start + progress;
  const sourceTimeMs = Math.max(range.start, Math.min(range.end - BOUNDARY_EPSILON_MS, raw));
  // Reverse [in, out) owns the frame just below each boundary. Keep the
  // continuous value for child clocks so a double reversal stays exact.
  const frameEvaluationMs = timing?.reverse ? Math.max(range.start, raw - BOUNDARY_EPSILON_MS) : sourceTimeMs;
  const frameIndex = Math.max(range.first, Math.min(range.last - 1, Math.floor(frameEvaluationMs * fps / 1000 + 1e-10)));
  return { sourceTimeMs, frameIndex, frameStartMs: frameIndex * 1000 / fps, pass, holding: held };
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
