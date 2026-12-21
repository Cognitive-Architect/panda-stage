import type { Project, Shot } from '../models';
import { editorialSourceTime } from './editorialTiming';
import type { EditorialTransition } from '../models/editorialSequence';
import { editorialClock, type EditorialSpan } from './editorialClock';
import { exportFrameIndexAtOrAfter, exportFrameTimeMs } from '../timeline/frame-grid';

/**
 * A read-only position in the formal project's continuous time line.
 *
 * Shot intervals are half-open: a boundary belongs to the shot that starts at
 * that boundary. The project terminal time is kept as a useful final sample
 * on the last shot, but it is never also assigned to a following shot.
 */
export interface ProjectTimePosition {
  projectTimeMs: number;
  shot: Shot | null;
  shotIndex: number | null;
  occurrenceId?: string;
  transition?: { kind: EditorialTransition['kind']; direction?: EditorialTransition['direction']; progress: number;
    outgoingShot: Shot; outgoingTimeMs: number; outgoingOccurrenceId?: string };
  shotStartMs: number;
  shotLocalTimeMs: number;
  totalDurationMs: number;
}

function clampProjectTime(requestedTimeMs: number, totalDurationMs: number): number {
  if (!Number.isFinite(requestedTimeMs)) return 0;
  return Math.min(
    totalDurationMs,
    Math.max(0, Math.round(requestedTimeMs)),
  );
}

/**
 * Maps one continuous project-time sample to the formal shot order.
 *
 * This is deliberately store-free so Preview and later Export can share the
 * same time meaning without importing a realtime renderer or playback loop.
 */
export function mapProjectTime(
  project: Project,
  requestedTimeMs: number,
): ProjectTimePosition {
  const { spans, durationMs: totalDurationMs } = editorialClock(project);
  const projectTimeMs = clampProjectTime(requestedTimeMs, totalDurationMs);
  let lower = 0, higher = spans.length;
  while (lower < higher) {
    const middle = (lower + higher) >>> 1;
    if (spans[middle]!.startMs <= projectTimeMs) lower = middle + 1;
    else higher = middle;
  }
  const span = spans[Math.max(0, lower - 1)];
  if (!span) return { projectTimeMs, shot: null, shotIndex: null, shotStartMs: 0, shotLocalTimeMs: 0, totalDurationMs };
  const outgoing = spans[span.index - 1];
  const authored = span.occurrence?.transitionIn;
  const transition = authored && outgoing && span.transitionMs > 0 && projectTimeMs < span.startMs + span.transitionMs
    ? { kind: authored.kind, direction: authored.direction, progress: (projectTimeMs - span.startMs) / span.transitionMs,
      outgoingShot: outgoing.shot, outgoingTimeMs: editorialSourceTime(outgoing, projectTimeMs),
      outgoingOccurrenceId: outgoing.occurrence?.id } : undefined;
  return { projectTimeMs, shot: span.shot, shotIndex: span.index, shotStartMs: span.startMs,
    ...(span.occurrence ? { occurrenceId: span.occurrence.id } : {}),
    // Ordinary Shots retain their terminal sample; edited occurrences stay
    // half-open even at the last project sample.
    shotLocalTimeMs: span.occurrence ? editorialSourceTime(span, projectTimeMs) : projectTimeMs - span.startMs,
    ...(transition ? { transition } : {}), totalDurationMs };
}

/** The two delivered project-frame samples around an unblended cut. */
export function resolveDirectCutOutputSamples(project: Project, left: EditorialSpan, right: EditorialSpan, fps: number = project.fps) {
  if (left.endMs !== right.startMs || right.transitionMs) return;
  const incomingFrame = exportFrameIndexAtOrAfter(right.startMs, fps);
  if (incomingFrame === 0) return;
  const outgoingTime = exportFrameTimeMs(incomingFrame - 1, fps);
  const incomingTime = exportFrameTimeMs(incomingFrame, fps);
  if (outgoingTime < left.startMs || incomingTime >= right.endMs) return;
  const lastOutgoing = mapProjectTime(project, outgoingTime);
  const firstIncoming = mapProjectTime(project, incomingTime);
  if (lastOutgoing.shotIndex !== left.index || firstIncoming.shotIndex !== right.index ||
    lastOutgoing.shot?.id !== left.shot.id || firstIncoming.shot?.id !== right.shot.id ||
    lastOutgoing.occurrenceId !== left.occurrence?.id || firstIncoming.occurrenceId !== right.occurrence?.id ||
    lastOutgoing.transition || firstIncoming.transition) return;
  return { lastOutgoing, firstIncoming };
}

/** Exact output-grid samples of the edited Shot, including one delivered
 * frame on each side of authored contact edges. A prior Shot/trim shifts the
 * grid; never approximate these with local editing frames or midpoints. */
export function* shotOutputSamples(project: Project, shotId: string,
  range: { startMs: number; endMs: number }, contactEdges: readonly number[], fps: number = project.fps) {
  const { spans } = editorialClock(project);
  const activeTakeId = project.shotTakes?.find(set => set.shotId === shotId)?.activeId;
  const timeAt = (frame: number) => exportFrameTimeMs(frame, fps);
  const runs: EditorialSpan[][] = [];
  for (const span of spans) {
    if (span.shot.id !== shotId || span.occurrence?.exchange?.gap ||
      (span.occurrence?.takeId && span.occurrence.takeId !== activeTakeId)) continue;
    const run = runs.at(-1), previous = run?.at(-1);
    // Splitting a single edited native take does not break contact coverage.
    // Do not borrow across another shot/take, a source jump or a blend.
    if (run && previous && previous.index + 1 === span.index && previous.endMs === span.startMs &&
        !span.transitionMs && previous.reverse === span.reverse &&
        (span.reverse ? previous.sourceInMs === span.sourceOutMs : previous.sourceOutMs === span.sourceInMs)) {
      run.push(span);
    } else runs.push([span]);
  }
  for (const run of runs) {
    const head = run[0]!, tail = run.at(-1)!;
    const first = exportFrameIndexAtOrAfter(head.startMs, fps);
    const last = exportFrameIndexAtOrAfter(tail.endMs, fps) - 1;
    if (first > last) continue;
    const sample = (frame: number) => {
      const time = timeAt(frame);
      let low = 0, high = run.length - 1;
      while (low < high) {
        const middle = Math.floor((low + high + 1) / 2);
        if (run[middle]!.startMs <= time) low = middle;
        else high = middle - 1;
      }
      const span = run[low]!;
      return { frame, shot: span.shot, timeMs: span.occurrence ? editorialSourceTime(span, time) : time - span.startMs };
    };
    const order = head.reverse ? -1 : 1;
    const atOrAfter = (clock: number) => {
      let low = first, high = last + 1;
      while (low < high) {
        const middle = low + Math.floor((high - low) / 2);
        if (order * sample(middle).timeMs < clock) low = middle + 1;
        else high = middle;
      }
      return low;
    };
    const frames = new Set<number>();
    const a = atOrAfter(head.reverse ? -range.endMs + 1 : range.startMs);
    const b = atOrAfter(head.reverse ? -range.startMs + 1 : range.endMs);
    for (let frame = a; frame < b; frame++) frames.add(frame);
    for (const timeMs of contactEdges) {
      const low = head.reverse ? tail.sourceInMs : head.sourceInMs;
      const high = head.reverse ? head.sourceOutMs : tail.sourceOutMs;
      if (timeMs < low || timeMs >= high) continue;
      const after = atOrAfter(order * timeMs);
      // Keep the delivered frame closest to the authored edge, including
      // floor-vs-round 1 ms differences and samples beside a native split.
      const previous = after - 1;
      const at = after > last || (previous >= first &&
        Math.abs(sample(previous).timeMs - timeMs) < Math.abs(sample(after).timeMs - timeMs)) ? previous : after;
      for (let frame = Math.max(first, at - 1); frame <= Math.min(last, at + 1); frame++) frames.add(frame);
    }
    for (const frame of [...frames].sort((a, b) => a - b)) yield sample(frame);
  }
}
