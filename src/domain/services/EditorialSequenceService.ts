import { editorialSourceTime, editorialTimeForSource } from '../selectors/editorialTiming';
import { localTransitionReceipts, type EditorialOccurrence, type EditorialSequence } from '../models/editorialSequence';
import { ProjectSchema, type Project } from '../models/project';
import { assertShotEditable } from '../models/shotFinal';
import { readShotTake } from './RehearsalChanges';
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
  const adjacentPairs = new Set(
    occurrences.slice(1).map((right, index) => `${occurrences[index]!.id}/${right.id}`),
  );
  const cutContinuityApprovals = sequence.cutContinuityApprovals?.filter(
    row => adjacentPairs.has(`${row.leftOccurrenceId}/${row.rightOccurrenceId}`),
  );
  const range = sequence.range && sequence.range.startMs < next.durationMs ? { ...sequence.range,
    endMs: Math.min(sequence.range.endMs, next.durationMs) } : undefined;
  return saveEditorialSequence(project, {
    ...nextSequence,
    markers,
    range,
    cutContinuityApprovals: cutContinuityApprovals?.length ? cutContinuityApprovals : undefined,
  });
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

/** Shared unresolved appearance projection for temporary delivery and live
 * audition. Neither path may replace an already chosen/final appearance. */
export function preventsTemporaryTake(project: Project, occurrence: EditorialOccurrence) {
  return Boolean(occurrence.takeId || occurrence.selectionReasonTakeId || occurrence.rehearsalDraft ||
    project.shotFinals?.some(row => row.shotId === occurrence.shotId));
}
export function availableTemporaryTakes(project: Project, occurrence: EditorialOccurrence) {
  if (occurrence.exchange?.gap || preventsTemporaryTake(project, occurrence)) return [];
  const set = project.shotTakes?.find(row => row.shotId === occurrence.shotId);
  return set?.takes.filter(take => take.id !== set.activeId) ?? [];
}

export function prepareTemporaryTake(project: Project, sequenceId: string | undefined,
  selection: { occurrenceId: string; takeId: string; reason: string; }) {
  const sequence = sequenceId && editorialSequence(project, sequenceId);
  const occurrence = sequence && sequence.occurrences.find(row => row.id === selection.occurrenceId);
  if (!sequence || !occurrence || occurrence.exchange?.gap)
    throw new Error('试映需要此保存剪法中的确切有效出镜。');
  if (preventsTemporaryTake(project, occurrence))
    throw new Error('该出镜已有选版或定稿，不用未决试映替换。');
  const take = availableTemporaryTakes(project, occurrence).find(row => row.id === selection.takeId);
  if (!take) throw new Error('找不到该镜头已保存的非现用候选。');
  const shot = project.shots.find(row => row.id === occurrence.shotId);
  if (!shot || readShotTake(shot, take.overrides).durationMs < occurrence.sourceOutMs)
    throw new Error('候选不能完整覆盖当前出镜取段。');
  const copy = ProjectSchema.parse({ ...project, editorialSequences: project.editorialSequences!.map(row => row !== sequence ? row : {
    ...row, occurrences: row.occurrences.map(item => item !== occurrence ? item : {
      ...item, takeId: take.id, selectionReason: undefined, selectionReasonTakeId: undefined, rehearsalDraft: undefined,
    }),
  }) });
  return { project: copy, tag: { ...selection, shotId: occurrence.shotId, takeName: take.name, status: 'unresolved' as const } };
}

export type EditorialTakeAudition = { sequenceId: string; occurrenceId: string; takeIds: [string, string, string]; atMs: number; reason: string };
export function planEditorialTakeAudition(project: Project, request: EditorialTakeAudition) {
  const { sequenceId, occurrenceId, takeIds, atMs, reason } = request;
  const sequence = editorialSequence(project, sequenceId);
  if (!sequence || sequence.cameraCut || takeIds.length !== 3 || new Set(takeIds).size !== 3 || !reason.trim() || reason.length > 180)
    throw new Error('请选择一个普通作品序列、三个不同候选及明确待定原因。');
  const base = editorialView(project, sequenceId);
  const clock = editorialClock(base);
  const span = clock.spans.find(row => row.occurrence?.id === occurrenceId);
  if (!span || !Number.isSafeInteger(atMs) || atMs < span.startMs || atMs >= span.endMs)
    throw new Error('试映起点须落在所选出镜的作品时钟。');
  const variants = [{ id: 'original', label: '保存原版', project: base }, ...takeIds.map(takeId => {
    const selected = prepareTemporaryTake(project, sequenceId, { occurrenceId, takeId, reason });
    return { id: takeId, label: selected.tag.takeName, project: editorialView(selected.project, sequenceId) };
  })];
  return { shotId: span.shot.id, atMs, reason, variants };
}
