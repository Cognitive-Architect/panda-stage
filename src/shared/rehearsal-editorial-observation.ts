import { ANY_EVENT_TYPE_LABEL } from '../domain/services/TimelineEventBatchService';
import type { Project } from '../domain/models/project';
import { editorialClock, editorialSequence, editorialView } from '../domain/selectors/editorialClock';
import { editorialTimeForSource } from '../domain/selectors/editorialTiming';
import { animationTargetIdentity } from '../domain/models/animationCore';
import type { directorRootKeyLocator } from './desktop-automation-director-api';
import { exportFrameIndexAtOrAfter, exportFrameTimeMs } from '../domain/timeline/frame-grid';
import { mapProjectTime } from '../domain/selectors/projectTime';
import { auditSourceActiveAt, matchesAuditNoteSource } from '../domain/services/rehearsalObservationAudit';
import type { AuthoredReviewSource, EditorialReviewClue } from './rehearsal-observation-audit';
import { resolveExportScope } from './export-types';

export function rehearsalEditorialObservation(project: Project, sequenceId: string | undefined, startFrame: number, endFrame: number) {
  const audition = editorialView(project, sequenceId);
  const { durationMs } = editorialClock(audition);
  const startMs = exportFrameTimeMs(startFrame, audition.fps);
  const finalFrameMs = exportFrameTimeMs(endFrame, audition.fps);
  if (finalFrameMs >= durationMs) throw new Error(sequenceId ? '选段超出作品序列。' : '选段超出工程时长。');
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
function editorialReviewFrame(audition: Project, shotId: string, occurrenceId: string, frame: number) {
  const timeMs = exportFrameTimeMs(frame, audition.fps);
  const mapped = mapProjectTime(audition, timeMs);
  const shot = mapped.shot;
  const span = mapped.shotIndex === null ? undefined : editorialClock(audition).spans[mapped.shotIndex];
  if (timeMs >= mapped.totalDurationMs || !shot || shot.id !== shotId || mapped.occurrenceId !== occurrenceId ||
      span?.occurrence?.exchange?.gap) return;
  return { timeMs, sourceTimeMs: mapped.shotLocalTimeMs, shot, span, transition: mapped.transition };
}

/** Workbench options come from the current primary picture's actual take. */
export function editorialReviewTargets(audition: Project, shotId: string, occurrenceId: string, frame: number, takeId: string | null, layerId?: string) {
  const sample = editorialReviewFrame(audition, shotId, occurrenceId, frame);
  if (!sample || (sample.span?.occurrence?.takeId ?? null) !== takeId ||
      takeId && !audition.shotTakes?.some(set => set.shotId === shotId && set.takes.some(take => take.id === takeId))) return;
  const { shot, sourceTimeMs } = sample;
  const layers = shot.layers.map(layer => ({ id: layer.id, label: layer.name }));
  const byLayer = new Map(layers.map(row => [row.id, row.label]));
  const namedAudio = layerId ? new Set(shot.effectCues?.filter(cue => cue.sourceLayerId === layerId).flatMap(cue => cue.audioClipIds)) : undefined;
  const sources: (AuthoredReviewSource & { label: string })[] = [
    ...shot.dialogues.filter(row => (!layerId || row.speakerLayerId === layerId) && auditSourceActiveAt(row, sourceTimeMs))
      .map(row => ({ kind: 'dialogue' as const, id: row.id, label: '对白 · ' + row.text.slice(0, 45) })),
    ...shot.audioClips.filter(row => (!namedAudio || namedAudio.has(row.id)) && auditSourceActiveAt(row, sourceTimeMs))
      .map(row => ({ kind: 'audio-clip' as const, id: row.id, label: '音轨 · ' + row.name })),
    ...shot.timelineEvents.filter(row => (!layerId || row.layerId === layerId) && auditSourceActiveAt(row, sourceTimeMs))
      .map(row => ({ kind: 'timeline-event' as const, id: row.id,
        label: ANY_EVENT_TYPE_LABEL[row.type] + ' · ' + (byLayer.get(row.layerId) ?? '') + ' · ' + row.startMs + ' ms' })),
    ...(shot.timelineMarkers ?? []).filter(row => (!layerId || row.footContact?.layerId === layerId) && row.timeMs === sourceTimeMs)
      .map(row => ({ kind: 'marker' as const, id: row.id, label: '标记 · ' + row.name })),
  ];
  return { layers, sources, sourceTimeMs };
}

export function editorialReviewPosition(audition: Project, shotId: string, clue: EditorialReviewClue) {
  const sample = editorialReviewFrame(audition, shotId, clue.occurrenceId, clue.frame);
  if (!sample) return;
  const { timeMs, sourceTimeMs, shot, span, transition } = sample;
  const hasTarget = (!clue.layerId || shot.layers.some(layer => layer.id === clue.layerId)) &&
    (!clue.source || matchesAuditNoteSource(shot, sourceTimeMs, clue.source, clue.layerId));
  const declaration = clue.technique;
  const technique = declaration && (() => {
    const kind = declaration.kind;
    const unavailable = { kind, status: 'unavailable' as const };
    const actor = shot.layers.find(row => row.id === clue.layerId && row.source.kind === 'character');
    const event = clue.source?.kind === 'timeline-event' && shot.timelineEvents.find(row =>
      row.id === clue.source?.id && row.layerId === actor?.id && (row.type === 'character-action' || row.type === 'move'));
    if (!event || transition) return unavailable;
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

type DirectorRootKey = NonNullable<ReturnType<typeof directorRootKeyLocator>>;
export type LiveDirectorKeyOccurrence = {
  sequenceId: string; label: string; takeId: string | null; clue: EditorialReviewClue;
};

/** A current cut offers choices, not a reconstructed historical occurrence.
 * The exact root address must still exist on the live Shot, not a pinned
 * alternate take. Only offer a render sample with one primary picture. */
export function liveDirectorKeyOccurrences(project: Project, key: DirectorRootKey): LiveDirectorKeyOccurrence[] {
  const sequence = editorialSequence(project);
  const shot = project.shots.find(row => row.id === key.shotId);
  const layer = shot?.layers.find(row => row.id === key.layerId);
  if (!sequence || !shot || !layer?.shotMotion?.tracks.some(track =>
    track.target.kind === 'layer' && animationTargetIdentity(track.target) + '/' + track.property === key.track &&
    track.keys.some(sample => sample.timeMs === key.timeMs))) return [];
  const takeSet = project.shotTakes?.find(row => row.shotId === shot.id);
  const activeTakeId = takeSet?.activeId;
  if (takeSet && !takeSet.takes.some(take => take.id === activeTakeId)) return [];
  const clock = editorialClock(project);
  const spans = new Map(clock.spans.flatMap(span => span.occurrence ? [[span.occurrence.id, span] as const] : []));
  return editorialReviewOccurrences(project, shot.id).flatMap(occurrence => {
    const span = spans.get(occurrence.id);
    // An empty alternate can share the native object but does not own this
    // receipt address. Require the explicit pin to name the actual active take.
    if (!span || (occurrence.takeId && occurrence.takeId !== activeTakeId) || span.reverse ||
        key.timeMs < span.sourceInMs || key.timeMs >= span.sourceOutMs) return [];
    const at = exportFrameIndexAtOrAfter(editorialTimeForSource(span, key.timeMs), project.fps);
    const first = exportFrameIndexAtOrAfter(span.startMs + span.transitionMs, project.fps);
    const takeId = occurrence.takeId ?? null;
    // Check both sides of the inverse on the actual Player clock. Its
    // continuous root motion need not use the rounded export authoring clock.
    for (const frame of [at - 1, at]) {
      if (frame < first || frame > occurrence.last) continue;
      const clue: EditorialReviewClue = { occurrenceId: occurrence.id, frame, layerId: layer.id, category: 'timing',
        expectation: '定位当前剪辑的原生关键帧', note: '不推断原采纳发生在哪次出镜' };
      if (locateLiveEditorialReview(project, sequence.id, shot.id, clue, takeId)?.sourceTimeMs === key.timeMs) {
        return [{ sequenceId: sequence.id, label: occurrence.label, takeId, clue }];
      }
    }
    return [];
  });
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
