import { ProjectSchema, type Project } from '../models/project';
import type { Shot } from '../models/shot';
import { resolveOccurrenceExclusiveBounds } from './EditorialCueRetimeService';
import { shotTakeOverrides } from './RehearsalChanges';

export type OccurrenceTakeTarget = { sequenceId: string; occurrenceId: string; takeId: string | null };

/** Use the chosen performance as a temporary input to native single-Shot
 * planners. Only a Take and the selected occurrence are written back. */
export function occurrenceTakeSource(project: Project, shotId: string, target: OccurrenceTakeTarget,
  range?: { startMs: number; endMs: number }) {
  const bounds = resolveOccurrenceExclusiveBounds(project, target.sequenceId, target.occurrenceId);
  const { original, span, picked, existing, sequence, sourceMin, sourceMax } = bounds;
  if (sequence.id !== target.sequenceId || original.id !== shotId || (picked.takeId ?? existing?.activeId ?? null) !== target.takeId ||
      span.rate !== 1 || picked.dialogueOffsetMs || picked.cueRetimeSelection ||
      picked.intentionalAirborne?.length || picked.intentionalMisses?.length)
    throw Error('出场演法、变速或保护收据不适用；保留原版。');
  if (range && (range.startMs < sourceMin || range.startMs >= sourceMax || range.endMs > sourceMax))
    throw Error('请选择完整落在本次出场内的戏段。');
  const source: Project = { ...project, shots: project.shots.map(row => row.id === shotId ? span.shot : row),
    editorialSequences: undefined, activeEditorialSequenceId: undefined, shotTakes: undefined };
  return { ...bounds, source };
}

/** A later beat may reuse this Take only while no other appearance uses it. */
export function exclusiveOccurrenceTake(project: Project, view: ReturnType<typeof occurrenceTakeSource>) {
  const id = view.picked.takeId;
  if (!id || id === view.existing?.activeId) return;
  const uses = project.editorialSequences?.flatMap(sequence => sequence.occurrences.filter(row =>
    row.shotId === view.original.id && row.takeId === id));
  return uses?.length === 1 ? id : undefined;
}

export function writeOccurrenceTake(project: Project, view: ReturnType<typeof occurrenceTakeSource>, alternate: Shot,
  target: { activeTakeId: string; takeId: string; name?: string }) {
  const { original, existing, sequence, picked } = view;
  const shotId = original.id, { takeId } = target;
  const activeId = existing?.activeId ?? target.activeTakeId;
  const takes = existing?.takes ?? [{ id: activeId, name: '原版', overrides: [] }];
  const reuse = takes.some(row => row.id === takeId);
  if (alternate.id !== shotId || activeId !== target.activeTakeId || (reuse && exclusiveOccurrenceTake(project, view) !== takeId))
    throw Error('出场演法已改变，未修改原镜或其他出场。');
  const overrides = shotTakeOverrides(original, alternate);
  const base = target.name ?? '出镜 ' + (view.span.index + 1) + ' · 风格';
  let name = base;
  for (let i = 2; takes.some(row => row.name === name); i++) name = base + ' ' + i;
  const updated = { shotId, activeId, takes: reuse ? takes.map(row => row.id === takeId ? { ...row, overrides } : row)
    : [...takes, { id: takeId, name, overrides }] };
  return ProjectSchema.parse({ ...project,
    shotTakes: existing ? project.shotTakes!.map(row => row.shotId === shotId ? updated : row) : [...(project.shotTakes ?? []), updated],
    editorialSequences: project.editorialSequences!.map(row => row.id !== sequence.id ? row : { ...row,
      occurrences: row.occurrences.map(occ => occ.id !== picked.id ? occ : { ...occ, takeId }) }),
  });
}
