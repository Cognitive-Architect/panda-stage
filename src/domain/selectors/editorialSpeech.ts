import { occurrenceId } from '../composition-audio-occurrences';
import type { Project, Shot } from '../models';
import { isNarratorDialogue } from '../models/dialogue';
import { editorialClock } from './editorialClock';
import { editorialMixClips } from './editorialMix';

type Shift = { clipId: string; startMs: number; endMs: number };
const cache = new WeakMap<Project, ReadonlyMap<string, readonly Shift[]>>();
const speechShots = new WeakMap<readonly Shift[], WeakMap<Shot, Shot>>();

/** Only prove the complete, ordinary recording participating in a forward
 * hard cut. Delay is a visual speech clock, not a Shot/animation rewrite. */
export function editorialSpeechTimings(project: Project) {
  const known = cache.get(project);
  if (known) return known;
  const timings = new Map<string, readonly Shift[]>();
  cache.set(project, timings);
  const { spans } = editorialClock(project);
  if (!spans.some(span => span.occurrence?.dialogueOffsetMs) ||
      spans.some(span => span.transitionMs || span.rate !== 1 || span.reverse || span.occurrence?.exchange?.gap)) return timings;
  const mix = new Map(editorialMixClips(project)?.filter(row => !row.mixSourceClipId && row.role === 'dialogue')
    .map(row => [row.id, row]));
  for (const span of spans) {
    const occurrence = span.occurrence;
    if (!occurrence?.dialogueOffsetMs) continue;
    const { shot } = span;
    const shifts = shot.dialogues.flatMap(line => {
      if (isNarratorDialogue(line) || !line.audioClipId || line.voiceSplice || line.autoSpeechDisabled ||
          shot.timelineEvents.some(event => event.type === 'mouth-pose' && event.dialogueId === line.id) ||
          shot.dialogues.some(other => other.id !== line.id && (other.audioClipId === line.audioClipId ||
            other.voiceSplice?.clips.some(clip => clip.id === line.audioClipId)))) return [];
      const raw = shot.audioClips.find(clip => clip.id === line.audioClipId && clip.role === 'dialogue');
      const actual = raw && mix.get(occurrenceId(occurrence.id, [], raw.id));
      if (!raw || !actual || actual.assetId !== raw.assetId || actual.offsetMs !== raw.offsetMs ||
          actual.endMs - actual.startMs !== raw.endMs - raw.startMs ||
          (actual.gainEnvelope?.some((point, index, points) => point.gain === 0 && points[index + 1]?.gain === 0))) return [];
      const base = span.sourceInMs - span.startMs;
      return [{ clipId: raw.id, startMs: base + actual.startMs, endMs: base + actual.endMs }];
    });
    if (shifts.length) timings.set(occurrence.id, shifts);
  }
  return timings;
}

export function editorialSpeechShot(project: Project, shot: Shot, occurrence?: string): Shot {
  const shifts = occurrence && editorialSpeechTimings(project).get(occurrence);
  if (!shifts) return shot;
  let byShot = speechShots.get(shifts);
  if (!byShot) { byShot = new WeakMap(); speechShots.set(shifts, byShot); }
  const known = byShot.get(shot);
  if (known) return known;
  const ids = new Map(shifts.map(shift => [shift.clipId, shift]));
  const speech = { ...shot, audioClips: shot.audioClips.map(clip => {
    const timing = ids.get(clip.id);
    return timing ? { ...clip, startMs: timing.startMs, endMs: timing.endMs } : clip;
  }) };
  byShot.set(shot, speech);
  return speech;
}
