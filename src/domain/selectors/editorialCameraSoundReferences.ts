import type { Project } from '../models/project';
import { frameIndexForTimeMs, frameTimeMs, resolveTimelineFrameTime } from '../timeline/frame-grid';
import { editorialClock, editorialView } from './editorialClock';
import { selectExportAudioGroups } from './editorialMix';

/** Scheduled clip starts, not detected beats or proof that an asset is audible. */
export function editorialCameraSoundReferences(project: Project, sequenceId: string, occurrenceId: string) {
  const view = editorialView(project, sequenceId);
  const span = editorialClock(view).spans.find(item => item.occurrence?.id === occurrenceId);
  if (!span || span.reverse || span.occurrence?.exchange?.gap) return [];
  const byTime = new Map<number, { id: string; label: string; atMs: number; sourceTimeMs: number }>();
  for (const group of selectExportAudioGroups(view)) for (const clip of group.clips) {
    const atMs = group.startMs + clip.startMs;
    if (atMs <= span.startMs || atMs >= span.endMs || clip.volume <= 0 ||
      clip.gainEnvelope?.every(point => point.gain === 0)) continue;
    const sourceTimeMs = span.sourceInMs + (atMs - span.startMs) * span.rate;
    if (sourceTimeMs >= span.sourceOutMs || byTime.has(atMs)) continue;
    byTime.set(atMs, { id: clip.id, label: clip.name, atMs, sourceTimeMs });
  }
  return [...byTime.values()].sort((a, b) => a.atMs - b.atMs).slice(0, 48);
}

export function cameraCutRelativeToSound(sourceTimeMs: number, fps: number, durationMs: number,
  sourceInMs: number, sourceOutMs: number, intent: 'hold' | 'sound-first' | 'picture-first') {
  const anchorFrame = frameIndexForTimeMs(sourceTimeMs, fps);
  const offset = intent === 'sound-first' ? 2 : intent === 'picture-first' ? -2 : 0;
  const frame = anchorFrame + offset;
  if (frame < 0) return;
  const candidate = resolveTimelineFrameTime(frameTimeMs(frame, fps), durationMs, fps);
  if (candidate <= sourceInMs || candidate >= sourceOutMs ||
    (intent === 'sound-first' && candidate <= sourceTimeMs) ||
    (intent === 'picture-first' && candidate >= sourceTimeMs)) return;
  return candidate;
}
