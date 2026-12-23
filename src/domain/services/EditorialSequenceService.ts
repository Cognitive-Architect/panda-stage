import { editorialSourceTime, editorialTimeForSource } from '../selectors/editorialTiming';
import { localTransitionReceipts, type EditorialOccurrence, type EditorialSequence } from '../models/editorialSequence';
import { ProjectSchema, type Project } from '../models/project';
import { assertShotEditable } from '../models/shotFinal';
import { editorialClock, editorialSequence, editorialView } from '../selectors/editorialClock';

export function sequencesReferencingShot(project: Project, shotId: string) {
  return (project.editorialSequences ?? []).flatMap(sequence => {
    const occurrences = sequence.occurrences.filter(row => row.shotId === shotId);
    return occurrences.length ? [{ sequenceId: sequence.id, name: sequence.name, occurrenceIds: occurrences.map(row => row.id) }] : [];
  });
}

export function saveEditorialSequence(project: Project, value: EditorialSequence): Project {
  value = localTransitionReceipts(value, project.id);
  // Ordinary take switches/copies cannot retain another occurrence's pickup receipt.
  value = { ...value, occurrences: value.occurrences.map(row => row.pickupSelection &&
    (row.takeId !== row.pickupSelection.takeId || row.id !== row.pickupSelection.input.outgoingOccurrenceId || value.id !== row.pickupSelection.input.sequenceId)
    ? { ...row, pickupSelection: undefined } : row).map(row => row.cueRetimeSelection &&
      (row.takeId !== row.cueRetimeSelection.takeId || row.id !== row.cueRetimeSelection.occurrenceId ||
        value.id !== row.cueRetimeSelection.sequenceId) ? { ...row, cueRetimeSelection: undefined } : row) };
  const old = editorialSequence(project, value.id);
  for (const row of value.occurrences) {
    const before = old?.occurrences.find(item => item.id === row.id);
    if (row.takeId !== before?.takeId || row.shotId !== before?.shotId && row.takeId) {
      const current = project.shotTakes?.find(set => set.shotId === row.shotId);
      if (row.takeId && row.takeId !== current?.activeId || before?.takeId && before.shotId === row.shotId) assertShotEditable(project, row.shotId);
    }
  }
  return ProjectSchema.parse({ ...project, updatedAt: new Date().toISOString(), editorialSequences: old
    ? project.editorialSequences!.map(row => row.id === value.id ? value : row)
    : [...(project.editorialSequences ?? []), value] });
}

export function switchEditorialSequence(project: Project, sequenceId?: string): Project {
  return ProjectSchema.parse(editorialView(project, sequenceId));
}

/** Anchor markers to their own occurrence when a different occurrence is trimmed or moved. */
export function replaceEditorialOccurrences(project: Project, sequenceId: string, occurrences: readonly EditorialOccurrence[]) {
  const sequence = editorialSequence(project, sequenceId);
  if (!sequence) throw new Error('找不到这个作品序列。');
  const old = editorialClock(editorialView(project, sequenceId));
  const nextSequence = { ...sequence, occurrences: [...occurrences] };
  const view = editorialView({ ...project, editorialSequences: project.editorialSequences!.map(row => row.id === sequenceId ? nextSequence : row) }, sequenceId);
  const next = editorialClock(view);
  const markers = sequence.markers?.flatMap(marker => {
    if (!marker.occurrenceId) return [{ ...marker, timeMs: Math.min(marker.timeMs, next.durationMs) }];
    const before = old.spans.find(span => span.occurrence?.id === marker.occurrenceId);
    const after = next.spans.find(span => span.occurrence?.id === marker.occurrenceId);
    if (!before || !after) return [];
    const sourceTime = editorialSourceTime(before, marker.timeMs);
    return [{ ...marker, timeMs: Math.max(after.startMs, Math.min(after.endMs - 1, editorialTimeForSource(after, sourceTime))) }];
  });
  const range = sequence.range && sequence.range.startMs < next.durationMs ? { ...sequence.range,
    endMs: Math.min(sequence.range.endMs, next.durationMs) } : undefined;
  return saveEditorialSequence(project, { ...nextSequence, markers, range });
}

export function rebindEditorialOccurrence(project: Project, sequenceId: string, occurrenceId: string, shotId: string) {
  const sequence = editorialSequence(project, sequenceId);
  const occurrence = sequence?.occurrences.find(row => row.id === occurrenceId);
  const shot = project.shots.find(row => row.id === shotId);
  if (!sequence || !occurrence || !shot) throw new Error('找不到此引用或新的源镜头。');
  const start = Math.min(occurrence.sourceInMs, shot.durationMs - 1);
  return replaceEditorialOccurrences(project, sequenceId, sequence.occurrences.map(row => row !== occurrence ? row :
    { ...row, shotId, takeId: undefined, selectionReason: undefined, selectionReasonTakeId: undefined, pickupSelection: undefined, cueRetimeSelection: undefined, rehearsalDraft: undefined, sourceInMs: start, sourceOutMs: Math.max(start + 1, Math.min(shot.durationMs, row.sourceOutMs)) }));
}
