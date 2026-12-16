import type { Project, Shot } from '../models';
import { editorialClock } from './editorialClock';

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
  const span = spans.find(row => projectTimeMs < row.endMs) ?? spans.at(-1);
  if (!span) return { projectTimeMs, shot: null, shotIndex: null, shotStartMs: 0, shotLocalTimeMs: 0, totalDurationMs };
  return { projectTimeMs, shot: span.shot, shotIndex: span.index, shotStartMs: span.startMs,
    ...(span.occurrence ? { occurrenceId: span.occurrence.id } : {}),
    shotLocalTimeMs: Math.max(span.sourceInMs, Math.min(span.sourceOutMs, span.sourceInMs + projectTimeMs - span.startMs)), totalDurationMs };
}
