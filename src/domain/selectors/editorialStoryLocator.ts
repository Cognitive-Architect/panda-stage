import type { StoryLocation } from '../models/editorialStoryLocation';
export type { StoryLocation } from '../models/editorialStoryLocation';
import type { Project } from '../models/project';
import { editorialClock, editorialSequence } from './editorialClock';
import { editorialTimeForSource } from './editorialTiming';
import { mapProjectTime } from './projectTime';

/** Search the actual selected editorial version, not the source-shot list. Each
 * repeated occurrence is a separate hit and remains bound to its own Take. */
export function searchEditorialStory(project: Project, query: string): StoryLocation[] {
  const term = query.trim().normalize('NFC').toLocaleLowerCase();
  if (!term) return [];
  const sequence = editorialSequence(project);
  const hits: StoryLocation[] = [];
  for (const span of editorialClock(project).spans) {
    if (span.occurrence?.exchange?.gap) continue;
    const set = project.shotTakes?.find(row => row.shotId === span.shot.id);
    const takeId = span.occurrence?.takeId ?? set?.activeId ?? null;
    const take = set?.takes.find(row => row.id === takeId);
    // An absent pinned take is never silently accepted as the live source.
    if (span.occurrence?.takeId && !take) continue;
    function append(kind: StoryLocation['kind'], eventId: string, content: string, eventStart: number, eventEnd: number) {
      if (!content.normalize('NFC').toLocaleLowerCase().includes(term)) return;
      const start = Math.max(span.sourceInMs, eventStart), end = Math.min(span.sourceOutMs, Math.max(eventStart + 1, eventEnd));
      if (start >= end) return;
      const sourceTimeMs = span.reverse ? end - 1 : start;
      const outputTimeMs = editorialTimeForSource(span, sourceTimeMs);
      const mapped = mapProjectTime(project, outputTimeMs);
      // Overlapping or non-representable samples are shown, but never jumped to
      // by pretending the winning incoming shot is this occurrence.
      const available = outputTimeMs < span.endMs && !mapped.transition && mapped.shotIndex === span.index &&
        mapped.shotLocalTimeMs >= start && mapped.shotLocalTimeMs < end;
      hits.push({ kind, eventId, content, shotId: span.shot.id, shotName: span.shot.name,
        sequenceId: sequence?.id ?? null, occurrenceId: span.occurrence?.id ?? null,
        takeId, takeName: take?.name ?? null, sourceTimeMs: available ? mapped.shotLocalTimeMs : sourceTimeMs,
        outputTimeMs, available });
    }
    for (const line of span.shot.dialogues) append('dialogue', line.id, line.text, line.startMs, line.endMs);
    for (const event of span.shot.timelineEvents) {
      if (event.type !== 'character-action') continue;
      const layer = span.shot.layers.find(row => row.id === event.layerId);
      const source = layer?.source;
      const character = source?.kind === 'character' ? project.characters.find(row => row.id === source.characterId) : undefined;
      const content = event.name ?? (character && 'actions' in character ? character.actions?.find(row => row.id === event.actionId)?.name : undefined);
      if (content) append('action', event.id, content, event.startMs, event.endMs);
    }
  }
  return hits.sort((left, right) => left.outputTimeMs - right.outputTimeMs);
}

/** Re-resolve the entire identity against the current formal version. */
export function resolveEditorialStory(project: Project, target: StoryLocation): StoryLocation | undefined {
  if (!target.available) return;
  return searchEditorialStory(project, target.content).find(row => row.available &&
    Object.keys(target).every(key => row[key as keyof StoryLocation] === target[key as keyof StoryLocation]));
}
