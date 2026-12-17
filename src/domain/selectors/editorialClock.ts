import { placeEditorialOccurrences, type EditorialPlacement } from './editorialTiming';
import type { EditorialOccurrence, EditorialSequence } from '../models/editorialSequence';
import type { Project } from '../models/project';
import type { Shot } from '../models/shot';
import { readShotTake } from '../services/RehearsalChanges';

export interface EditorialSpan {
  readonly occurrence?: EditorialOccurrence;
  readonly shot: Shot;
  readonly index: number;
  readonly startMs: number;
  readonly endMs: number;
  readonly sourceInMs: number;
  readonly sourceOutMs: number;
  readonly rate: number;
  readonly reverse: boolean;
  readonly transitionMs: number;
}
const cache = new WeakMap<Project, { spans: readonly EditorialSpan[]; durationMs: number }>();

export function editorialSequence(project: Project, id = project.activeEditorialSequenceId): EditorialSequence | undefined {
  return id ? project.editorialSequences?.find(row => row.id === id) : undefined;
}

export function editorialClock(project: Project) {
  const previous = cache.get(project);
  if (previous) return previous;
  let durationMs = 0;
  const sequence = editorialSequence(project);
  const source = new Map(project.shots.map(shot => [shot.id, shot]));
  const spans: EditorialSpan[] = [];
  function push(shot: Shot, placement?: EditorialPlacement) {
    const occurrence = placement?.occurrence;
    const sourceInMs = occurrence?.sourceInMs ?? 0;
    const sourceOutMs = occurrence?.sourceOutMs ?? shot.durationMs;
    const startMs = placement?.startMs ?? durationMs;
    const endMs = placement?.endMs ?? startMs + sourceOutMs - sourceInMs;
    spans.push({ shot, ...(occurrence ? { occurrence } : {}), index: spans.length,
      startMs, endMs, sourceInMs, sourceOutMs, rate: placement?.rate ?? 1, reverse: placement?.reverse ?? false,
      transitionMs: placement?.transitionMs ?? 0 });
    durationMs = endMs;
  }
  if (!sequence) project.shots.forEach(shot => push(shot));
  else for (const placement of placeEditorialOccurrences(sequence.occurrences)) {
    const { occurrence } = placement;
    const shot = source.get(occurrence.shotId);
    if (!shot) continue;
    const set = occurrence.takeId ? project.shotTakes?.find(row => row.shotId === shot.id) : undefined;
    const take = set?.takes.find(row => row.id === occurrence.takeId && row.id !== set.activeId);
    push(take ? readShotTake(shot, take.overrides) : shot, placement);
  }
  const clock = { spans, durationMs };
  cache.set(project, clock);
  return clock;
}

export function editorialView(project: Project, sequenceId?: string): Project {
  if (sequenceId && !editorialSequence(project, sequenceId)) throw new Error('找不到要播放的作品序列。');
  return project.activeEditorialSequenceId === sequenceId ? project : { ...project, activeEditorialSequenceId: sequenceId };
}
