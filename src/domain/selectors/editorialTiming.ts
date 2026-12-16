import type { EditorialOccurrence, EditorialTransition } from '../models/editorialSequence';

export interface EditorialPlacement {
  occurrence: EditorialOccurrence;
  startMs: number;
  endMs: number;
  durationMs: number;
  transitionMs: number;
  rate: number;
  reverse: boolean;
}

export function placeEditorialOccurrences(occurrences: readonly EditorialOccurrence[]): EditorialPlacement[] {
  const placed: EditorialPlacement[] = [];
  for (const occurrence of occurrences) {
    const rate = occurrence.rate ?? 1;
    const durationMs = Math.max(1, Math.round((occurrence.sourceOutMs - occurrence.sourceInMs) / rate));
    const previous = placed.at(-1);
    const requested = occurrence.transitionIn?.kind === 'cut' && !occurrence.transitionIn.preserveTiming ? 0 : occurrence.transitionIn?.durationMs ?? 0;
    // Never allow simultaneous triple overlaps or eliminate either occurrence.
    const transitionMs = previous ? Math.max(0, Math.min(requested, durationMs - 1,
      previous.durationMs - previous.transitionMs - 1)) : 0;
    const startMs = (previous?.endMs ?? 0) - transitionMs;
    placed.push({ occurrence, startMs, endMs: startMs + durationMs, durationMs, transitionMs, rate, reverse: !!occurrence.reverse });
  }
  return placed;
}

export interface EditorialTimeSpan {
  startMs: number; endMs: number; sourceInMs: number; sourceOutMs: number; rate: number; reverse: boolean;
}

/** Take a continuous editorial sample back to the inside of a half-open source span. */
export function editorialSourceTime(span: EditorialTimeSpan, timeMs: number): number {
  const elapsed = Math.max(0, Math.min(span.endMs - span.startMs, timeMs - span.startMs));
  if (span.reverse) return Math.max(span.sourceInMs, Math.min(span.sourceOutMs - 1, span.sourceOutMs - 1 - Math.round(elapsed * span.rate)));
  return Math.max(span.sourceInMs, Math.min(span.sourceOutMs - 1, span.sourceInMs + Math.round(elapsed * span.rate)));
}

export function editorialTimeForSource(span: EditorialTimeSpan, sourceMs: number): number {
  const distance = span.reverse ? span.sourceOutMs - 1 - sourceMs : sourceMs - span.sourceInMs;
  return Math.max(span.startMs, Math.min(span.endMs, span.startMs + Math.round(distance / span.rate)));
}

export function editorialSourceLimits(span: EditorialTimeSpan, startMs: number, endMs: number) {
  const a = Math.max(0, startMs - span.startMs) * span.rate, b = Math.min(span.endMs - span.startMs, endMs - span.startMs) * span.rate;
  return span.reverse ? { sourceInMs: Math.max(span.sourceInMs, span.sourceOutMs - Math.ceil(b)),
    sourceOutMs: Math.min(span.sourceOutMs, span.sourceOutMs - Math.floor(a)) }
    : { sourceInMs: Math.max(span.sourceInMs, span.sourceInMs + Math.floor(a)),
      sourceOutMs: Math.min(span.sourceOutMs, span.sourceInMs + Math.ceil(b)) };
}

export function editorialTransitionWeights(kind: EditorialTransition['kind'], progress: number) {
  const p = Math.max(0, Math.min(1, progress));
  if (kind === 'fade' || kind === 'flash') return { from: Math.max(0, 1 - 2 * p), to: Math.max(0, 2 * p - 1),
    fill: kind === 'flash' ? '#fff' : '#000', wipe: null };
  if (kind === 'wipe') return { from: 1, to: 1, fill: null, wipe: p };
  if (kind === 'dissolve') return { from: 1, to: p, fill: null, wipe: null };
  return { from: 0, to: 1, fill: null, wipe: null };
}
