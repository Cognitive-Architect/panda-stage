import { occurrenceId, trimCompositionAudioOccurrence } from '../composition-audio-occurrences';
import { resolveCompositionAudioClips } from '../composition-playback';
import type { Project } from '../models/project';
import type { EditorialSpan } from './editorialClock';

/** Return exact source slices on the local editorial occurrence clock, not the source Shot clock. */
export function editorialAudioForSpan(project: Project, span: EditorialSpan) {
  const all = resolveCompositionAudioClips(project, span.shot);
  if (!span.occurrence) return all;
  const editorialId = span.occurrence.id;
  return all.flatMap(source => {
    const start = Math.max(source.startMs, span.sourceInMs), end = Math.min(source.endMs, span.sourceOutMs);
    if (end <= start) return [];
    const clip = trimCompositionAudioOccurrence(source, start, end);
    return [{ ...clip, id: occurrenceId(editorialId, [], clip.id), startMs: clip.startMs - span.sourceInMs, endMs: clip.endMs - span.sourceInMs }];
  });
}
