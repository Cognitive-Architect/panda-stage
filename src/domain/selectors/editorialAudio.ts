import { occurrenceId, trimCompositionAudioOccurrence } from '../composition-audio-occurrences';
import { resolveCompositionAudioClips } from '../composition-playback';
import type { Project } from '../models/project';
import type { EditorialSpan } from './editorialClock';

export function editorialAudioInterval(span: EditorialSpan, start: number, end: number) {
  const localStart = Math.round((span.reverse ? span.sourceOutMs - end : start - span.sourceInMs) / span.rate);
  const localEnd = Math.min(span.endMs - span.startMs,
    Math.round((span.reverse ? span.sourceOutMs - start : end - span.sourceInMs) / span.rate));
  return { localStart, localEnd };
}

/** Return exact source slices on the local editorial occurrence clock, not the source Shot clock. */
export function editorialAudioForSpan(project: Project, span: EditorialSpan) {
  const all = resolveCompositionAudioClips(project, span.shot);
  if (!span.occurrence) return all;
  const editorialId = span.occurrence.id;
  return all.flatMap(source => {
    const start = Math.max(source.startMs, span.sourceInMs), end = Math.min(source.endMs, span.sourceOutMs);
    if (end <= start) return [];
    const clip = trimCompositionAudioOccurrence(source, start, end);
    const { localStart, localEnd } = editorialAudioInterval(span, start, end);
    if (localEnd <= localStart) return [];
    const rate = (clip.playbackRate ?? 1) * span.rate;
    const reverse = !!clip.reverse !== span.reverse;
    const { sourceEndMs } = clip;
    const direct = { ...clip };
    delete direct.playbackRate;
    delete direct.reverse;
    delete direct.sourceEndMs;
    return [{ ...direct, id: occurrenceId(editorialId, [], clip.id), startMs: localStart, endMs: localEnd,
      ...(rate !== 1 || reverse ? { playbackRate: rate } : {}), ...(reverse ? { reverse: true as const } : {}),
      ...(rate !== 1 || reverse || sourceEndMs !== undefined ? { sourceEndMs: sourceEndMs ??
        clip.offsetMs + Math.round((end - start) * (clip.playbackRate ?? 1)) } : {}) }];
  });
}
