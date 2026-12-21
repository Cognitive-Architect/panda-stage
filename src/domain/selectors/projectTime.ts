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
export function resolveDirectCutOutputSamples(project: Project, left: EditorialSpan, right: EditorialSpan) {
  if (left.endMs !== right.startMs || right.transitionMs) return;
  const incomingFrame = exportFrameIndexAtOrAfter(right.startMs, project.fps);
  if (incomingFrame === 0) return;
  const outgoingTime = exportFrameTimeMs(incomingFrame - 1, project.fps);
  const incomingTime = exportFrameTimeMs(incomingFrame, project.fps);
  if (outgoingTime < left.startMs || incomingTime >= right.endMs) return;
  const lastOutgoing = mapProjectTime(project, outgoingTime);
  const firstIncoming = mapProjectTime(project, incomingTime);
  if (lastOutgoing.shotIndex !== left.index || firstIncoming.shotIndex !== right.index ||
    lastOutgoing.shot?.id !== left.shot.id || firstIncoming.shot?.id !== right.shot.id ||
    lastOutgoing.occurrenceId !== left.occurrence?.id || firstIncoming.occurrenceId !== right.occurrence?.id ||
    lastOutgoing.transition || firstIncoming.transition) return;
  return { lastOutgoing, firstIncoming };
}
