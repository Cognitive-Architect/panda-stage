import { isAutomaticSpeechDisabled } from '../models/speechPerformance';
import { occurrenceId } from '../composition-audio-occurrences';
import type { Project, Shot } from '../models';
import { isNarratorDialogue } from '../models/dialogue';
import { editorialAudioForSpan } from './editorialAudio';
import { editorialClock } from './editorialClock';
import { resolveEditorialAudioMix, type EditorialMixClip } from './editorialMix';

type Window = { startMs: number; endMs: number };
type Timing = Window & { silent: readonly Window[]; assetId: string; sourceStartMs: number; sourceEndMs: number };
type Shift = Window & Pick<Timing, 'silent' | 'sourceStartMs'> & { clipId: string; dialogueId: string };
const voiceClock = new WeakMap<Project, ReadonlyMap<string, Timing>>();
const cache = new WeakMap<Project, ReadonlyMap<string, readonly Shift[]>>();
const speechShots = new WeakMap<readonly Shift[], WeakMap<Shot, Shot>>();

/** A single clock for automatic subtitles and speech visuals on an exact
 * native crosscut recording. Decisions belong to that occurrence and mix
 * interval; a different shot's speed never moves it back to the source clock. */
export function editorialCrosscutVoice(project: Project) {
  const known = voiceClock.get(project);
  if (known) return known;
  const tracked = new Set(editorialClock(project).spans.flatMap(({ occurrence }) => occurrence?.dialogueOffsetMs ? [occurrence.id] : []));
  const timings = resolveEditorialVoices(project, tracked);
  voiceClock.set(project, timings);
  return timings;
}

/** Re-evaluate the same occurrences after a recut, even if their offsets were reset. */
export function resolveEditorialVoices(project: Project, tracked: ReadonlySet<string>) {
  const timings = new Map<string, Timing>();
  if (!tracked.size) return timings;
  const { spans, durationMs } = editorialClock(project);

  const mix = resolveEditorialAudioMix(project);
  const mixed = new Map<string, EditorialMixClip[]>();
  for (const clip of mix?.clips ?? []) {
    if (clip.role !== 'dialogue' || clip.bus !== 'dialogue') continue;
    const id = clip.mixSourceClipId ?? clip.id;
    const pieces = mixed.get(id);
    if (pieces) pieces.push(clip);
    else mixed.set(id, [clip]);
  }
  const muted = new Set(mix?.mutedNativeClipIds);
  for (const span of spans) {
    const occurrence = span.occurrence;
    if (!occurrence || !tracked.has(occurrence.id) || span.rate !== 1 || span.reverse || occurrence.exchange?.gap) continue;
    const local = new Map(editorialAudioForSpan(project, span).map(clip => [clip.id, clip]));
    const rawClips = new Map(span.shot.audioClips.map(clip => [clip.id, clip]));
    const shift = span.startMs + (occurrence.dialogueOffsetMs ?? 0);
    for (const line of span.shot.dialogues) {
      if (!line.audioClipId || line.voiceSplice || span.shot.dialogues.some(other => other !== line &&
          (other.audioClipId === line.audioClipId || other.voiceSplice?.clips.some(clip => clip.id === line.audioClipId)))) continue;
      const raw = rawClips.get(line.audioClipId);
      const id = occurrenceId(occurrence.id, [], line.audioClipId);
      const projected = local.get(id);
      if (!raw || raw.role !== 'dialogue') continue;
      const sourceIn = Math.max(raw.startMs, span.sourceInMs);
      const sourceOut = Math.min(raw.endMs, span.sourceOutMs);
      if (sourceOut > sourceIn && (!projected || projected.assetId !== raw.assetId ||
          projected.offsetMs !== raw.offsetMs + sourceIn - raw.startMs ||
          projected.endMs - projected.startMs !== sourceOut - sourceIn)) continue;
      // The official mix may clip either side at the sequence bounds, even
      // when the protected occurrence still contains the full recording.
      const localStart = Math.max(0, Math.min(span.sourceOutMs, sourceIn) - span.sourceInMs);
      const localEnd = Math.max(localStart, sourceOut - span.sourceInMs);
      const unclippedStart = localStart + shift, unclippedEnd = localEnd + shift;
      const startMs = Math.min(durationMs, Math.max(0, unclippedStart));
      const endMs = Math.min(durationMs, Math.max(startMs, unclippedEnd));
      // A picture dissolve changes sequence placement, not the verified audio clock.
      const sourceStartMs = raw.offsetMs + Math.min(raw.endMs, Math.max(raw.startMs,
        span.sourceInMs + localStart + Math.min(localEnd - localStart, Math.max(0, -unclippedStart)))) - raw.startMs;
      const sourceEndMs = sourceStartMs + endMs - startMs;
      if (endMs === startMs) {
        timings.set(id, { startMs, endMs, assetId: raw.assetId, sourceStartMs, sourceEndMs, silent: [] });
        continue;
      }

      // Gain automation can split the mixer output without changing source
      // timing. Verify that all pieces are still the same contiguous source.
      const pieces = mixed.get(id);
      const silent: Window[] = [];
      if (!pieces) {
        if (!muted.has(id) && !raw.muted && raw.volume > 0) continue;
        silent.push({ startMs, endMs });
      } else {
        let cursor = startMs;
        for (const clip of pieces) {
          if (clip.startMs !== cursor || clip.assetId !== raw.assetId || clip.offsetMs !== sourceStartMs + cursor - startMs)
            break;
          const gains = clip.gainEnvelope ?? [];
          for (let i = 1; i < gains.length; i++) {
            const left = gains[i - 1]!, right = gains[i]!;
            if (left.gain === 0 && right.gain === 0) silent.push({ startMs: left.timeMs, endMs: right.timeMs });
          }
          cursor = clip.endMs;
        }
        if (cursor !== endMs) continue;
      }
      timings.set(id, { startMs, endMs, assetId: raw.assetId, sourceStartMs, sourceEndMs, silent });
    }
  }
  return timings;
}

export function editorialSpeechTimings(project: Project) {
  const known = cache.get(project);
  if (known) return known;
  const timings = new Map<string, readonly Shift[]>();
  cache.set(project, timings);
  const voices = editorialCrosscutVoice(project);
  for (const span of editorialClock(project).spans) {
    const occurrence = span.occurrence;
    if (!occurrence?.dialogueOffsetMs) continue;
    const { shot } = span;
    const shifts = shot.dialogues.flatMap(line => {
      if (isNarratorDialogue(line) || !line.audioClipId || isAutomaticSpeechDisabled(line) ||
          shot.timelineEvents.some(event => event.type === 'mouth-pose' && event.dialogueId === line.id)) return [];
      const actual = voices.get(occurrenceId(occurrence.id, [], line.audioClipId));
      if (!actual) return [];
      const base = span.sourceInMs - span.startMs;
      return [{ clipId: line.audioClipId, dialogueId: line.id, startMs: base + actual.startMs, endMs: base + actual.endMs,
        sourceStartMs: actual.sourceStartMs,
        silent: actual.silent.map(row => ({ startMs: base + row.startMs, endMs: base + row.endMs })) }];
    });
    if (shifts.length) timings.set(occurrence.id, shifts);
  }
  return timings;
}

export function editorialSpeechShot(project: Project, shot: Shot, timeMs: number, occurrence?: string): Shot {
  const shifts = occurrence && editorialSpeechTimings(project).get(occurrence);
  if (!shifts) return shot;
  let byShot = speechShots.get(shifts);
  if (!byShot) { byShot = new WeakMap(); speechShots.set(shifts, byShot); }
  let speech = byShot.get(shot);
  if (!speech) {
    const ids = new Map(shifts.map(shift => [shift.clipId, shift]));
    speech = { ...shot, audioClips: shot.audioClips.map(clip => {
      const timing = ids.get(clip.id);
      return timing ? { ...clip, startMs: timing.startMs, endMs: timing.endMs, offsetMs: timing.sourceStartMs } : clip;
    }) };
    byShot.set(shot, speech);
  }
  const silent = shifts.filter(row => row.silent.some(range => range.startMs <= timeMs && timeMs < range.endMs));
  return silent.length ? { ...speech, dialogues: speech.dialogues.filter(line => !silent.some(row => row.dialogueId === line.id)) } : speech;
}
