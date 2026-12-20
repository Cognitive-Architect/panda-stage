import type { Project } from '../domain/models/project';
import { editorialClock, editorialView } from '../domain/selectors/editorialClock';
import { exportFrameIndexAtOrAfter, exportFrameTimeMs } from '../domain/timeline/frame-grid';
import { mapProjectTime } from '../domain/selectors/projectTime';
import { matchesAuditNoteSource } from '../domain/services/rehearsalObservationAudit';
import type { EditorialReviewClue } from './rehearsal-observation-audit';
import { resolveExportScope } from './export-types';

export function rehearsalEditorialObservation(project: Project, sequenceId: string, startFrame: number, endFrame: number) {
  const audition = editorialView(project, sequenceId);
  const { durationMs } = editorialClock(audition);
  const startMs = exportFrameTimeMs(startFrame, audition.fps);
  const finalFrameMs = exportFrameTimeMs(endFrame, audition.fps);
  if (finalFrameMs >= durationMs) throw new Error('选段超出作品序列。');
  const endMs = Math.min(durationMs, exportFrameTimeMs(endFrame + 1, audition.fps));
  const scope = { kind: 'range' as const, startMs, endMs };
  return { audition, scope, range: resolveExportScope(audition, scope) };
}


export function editorialReviewOccurrences(audition: Project, shotId: string) {
  const { spans } = editorialClock(audition);
  return spans.flatMap((span, index) => {
    if (span.shot.id !== shotId || !span.occurrence || span.occurrence.exchange?.gap) return [];
    // In a transition the incoming occurrence is the primary picture source.
    // Do not advertise the outgoing tail as an authored primary target.
    const endMs = Math.min(span.endMs, spans[index + 1]?.startMs ?? span.endMs);
    const first = exportFrameIndexAtOrAfter(span.startMs, audition.fps);
    const last = exportFrameIndexAtOrAfter(endMs, audition.fps) - 1;
    return first <= last ? [{ id: span.occurrence.id, label: `出镜 ${index + 1} · ${span.startMs}–${endMs} ms`, first, last, takeId: span.occurrence.takeId }] : [];
  });
}

// Solve on the same integer export grid as the rendered picture. A repeat of
// the same Shot (or an outgoing transition contribution) is not this location.
export function editorialReviewPosition(audition: Project, shotId: string, clue: EditorialReviewClue) {
  const timeMs = exportFrameTimeMs(clue.frame, audition.fps);
  const mapped = mapProjectTime(audition, timeMs);
  const shot = mapped.shot;
  const span = mapped.shotIndex === null ? undefined : editorialClock(audition).spans[mapped.shotIndex];
  if (timeMs >= mapped.totalDurationMs || !shot || shot.id !== shotId || mapped.occurrenceId !== clue.occurrenceId ||
      span?.occurrence?.exchange?.gap) return;
  const sourceTimeMs = mapped.shotLocalTimeMs;
  const hasTarget = (!clue.layerId || shot.layers.some(layer => layer.id === clue.layerId)) &&
    (!clue.source || matchesAuditNoteSource(shot, sourceTimeMs, clue.source, clue.layerId));
  const declaration = clue.technique;
  const technique = declaration && (() => {
    const kind = declaration.kind;
    const unavailable = { kind, status: 'unavailable' as const };
    const actor = shot.layers.find(row => row.id === clue.layerId && row.source.kind === 'character');
    const event = clue.source?.kind === 'timeline-event' && shot.timelineEvents.find(row =>
      row.id === clue.source?.id && row.layerId === actor?.id && (row.type === 'character-action' || row.type === 'move'));
    if (!event || mapped.transition) return unavailable;
    const sourceStartMs = event.startMs + (declaration.startOffsetMs ?? 0);
    const sourceEndMs = declaration.endOffsetMs === undefined ? event.endMs : event.startMs + declaration.endOffsetMs;
    if (sourceEndMs <= sourceStartMs || sourceEndMs > event.endMs) return unavailable;
    return { kind, sourceStartMs, sourceEndMs,
      status: sourceTimeMs >= sourceStartMs && sourceTimeMs < sourceEndMs ? 'declared-in-window' as const : 'outside-window' as const };
  })();
  return { position: { occurrenceId: clue.occurrenceId, shotId, frame: clue.frame, timeMs, sourceTimeMs,
    ...(span?.occurrence?.takeId && { takeId: span.occurrence.takeId }) },
    ...(technique && { technique }), authored: clue.layerId || clue.source ? hasTarget ? 'matched' as const : 'unavailable' as const : 'not-requested' as const };
}

// The live Player is distinct from the frozen candidate comparison. Preserve
// the active sequence and reject missing saved takes rather than playing the
// editorial clock's ordinary fallback to the source shot.
export function locateLiveEditorialReview(project: Project, sequenceId: string, shotId: string, clue: EditorialReviewClue, expectedTakeId?: string | null) {
  if (project.activeEditorialSequenceId !== sequenceId) return;
  const located = editorialReviewPosition(project, shotId, clue);
  if (!located || located.authored === 'unavailable') return;
  const { takeId } = located.position;
  if (expectedTakeId !== undefined && (takeId ?? null) !== expectedTakeId) return;
  if (takeId && !project.shotTakes?.some(set => set.shotId === shotId && set.takes.some(take => take.id === takeId))) return;
  return located.position;
}

export type LiveEditorialPreviewSource = { projectRoot: string; projectId: string; instanceId: number; revision: number };

export function matchesLiveEditorialPreview(source: LiveEditorialPreviewSource, current: {
  projectRoot: string; project: { id: string }; revision: number;
} | null, instanceId: number | null) {
  return current !== null && source.projectRoot === current.projectRoot && source.projectId === current.project.id &&
    source.instanceId === instanceId && source.revision === current.revision;
}

export function assertEditorialReviewRange(audition: Project, shotId: string, clue: EditorialReviewClue, startFrame: number, endFrame: number) {
  const frameCount = exportFrameIndexAtOrAfter(editorialClock(audition).durationMs, audition.fps);
  if (startFrame !== Math.max(0, clue.frame - 1) || endFrame !== Math.min(frameCount - 1, clue.frame + 1) ||
      !editorialReviewPosition(audition, shotId, clue)) {
    throw new Error('疑点帧不是该镜头的指定出镜，或范围不是相邻三帧；未回退到同源镜头。');
  }
}
