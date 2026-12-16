import { trimCompositionAudioOccurrence, type CompositionAudioOccurrence } from '../composition-audio-occurrences';
import type { AudioGainPoint, EditorialAudioBus, EditorialAudioMix } from '../models/editorialAudioMix';
import type { Project } from '../models/project';
import { editorialAudioForSpan } from './editorialAudio';
import { editorialClock, editorialSequence } from './editorialClock';

export type EditorialMixClip = CompositionAudioOccurrence & { gainEnvelope?: AudioGainPoint[] };

export function gainEnvelopeAt(points: readonly AudioGainPoint[] | undefined, time: number): number {
  if (!points?.length) return 1;
  let left = 0, right = points.length;
  while (left < right) {
    const mid = (left + right) >>> 1;
    if (points[mid]!.timeMs <= time) left = mid + 1;
    else right = mid;
  }
  const a = points[Math.max(0, left - 1)]!, b = points[left];
  if (!b || a === b) return a.gain;
  return a.gain + (b.gain - a.gain) * Math.max(0, (time - a.timeMs) / (b.timeMs - a.timeMs));
}

export function rangeGainEnvelope(points: AudioGainPoint[] | undefined, start: number, end: number, origin: number) {
  if (!points?.length) return undefined;
  return [{ timeMs: start - origin, gain: gainEnvelopeAt(points, start) },
    ...points.filter(point => point.timeMs > start && point.timeMs < end).map(point => ({ ...point, timeMs: point.timeMs - origin })),
    { timeMs: end - origin, gain: gainEnvelopeAt(points, end) }];
}

const cache = new WeakMap<Project, readonly EditorialMixClip[]>();
const buses: EditorialAudioBus[] = ['dialogue', 'music', 'effects', 'ambience'];

type Voice = { clip: EditorialMixClip; bus: EditorialAudioBus; fade?: { inMs: number; outMs: number } };
function mergeSpeech(voices: readonly Voice[]) {
  const intervals: { startMs: number; endMs: number }[] = [];
  for (const { clip } of voices.filter(item => item.bus === 'dialogue').sort((a, b) => a.clip.startMs - b.clip.startMs)) {
    const tail = intervals.at(-1);
    if (tail && clip.startMs <= tail.endMs) tail.endMs = Math.max(tail.endMs, clip.endMs);
    else intervals.push({ startMs: clip.startMs, endMs: clip.endMs });
  }
  return intervals;
}

function modelGains(mix: EditorialAudioMix, voice: Voice, speech: ReturnType<typeof mergeSpeech>) {
  const channel = mix.buses?.[voice.bus], master = mix.buses?.master, duck = mix.duck;
  const { startMs, endMs } = voice.clip, fade = voice.fade;
  const relevant = voice.bus === 'music' && duck?.enabled
    ? speech.filter(span => span.endMs + duck.releaseMs > startMs && span.startMs - duck.attackMs < endMs) : [];
  const shifted = relevant.flatMap(span => duck ? [span.startMs - Math.max(1, duck.attackMs), span.startMs, span.endMs - (duck.releaseMs === 0 ? 1 : 0), span.endMs, span.endMs + duck.releaseMs] : []);
  const boundaries = new Set([startMs, endMs, ...shifted, ...(channel?.keys ?? []).map(key => key.timeMs),
    ...(master?.keys ?? []).map(key => key.timeMs), ...(fade ? [startMs + fade.inMs, endMs - fade.outMs] : [])]);
  const points = [...boundaries].filter(time => time >= startMs && time <= endMs).sort((a, b) => a - b);
  const samples = new Set(points.length > 740 ? points.filter((_, index) => index === 0 || index === points.length - 1 || index % Math.ceil(points.length / 740) === 0) : points);
  const sparse = [...samples].sort((a, b) => a - b);
  const fine = [...new Set([...sparse, ...sparse.slice(1).flatMap((time, i) => time - sparse[i]! > 2 ? [Math.round((time + sparse[i]!) / 2)] : [])])]
    .sort((a, b) => a - b);
  return fine.map(time => {
    const dip = duck?.enabled && relevant.length ? Math.min(1, ...relevant.map(span => {
      if (time >= span.startMs && time < span.endMs || time === span.endMs && duck.releaseMs > 0) return duck.gain;
      if (time >= span.startMs - duck.attackMs && time < span.startMs && duck.attackMs)
        return 1 - (1 - duck.gain) * (time - (span.startMs - duck.attackMs)) / duck.attackMs;
      if (time > span.endMs && time < span.endMs + duck.releaseMs && duck.releaseMs)
        return duck.gain + (1 - duck.gain) * (time - span.endMs) / duck.releaseMs;
      return 1;
    })) : 1;
    const faded = fade ? Math.min(1, fade.inMs ? (time - startMs) / fade.inMs : 1, fade.outMs ? (endMs - time) / fade.outMs : 1) : 1;
    return { timeMs: time, gain: Math.max(0, Math.min(2, voice.clip.volume * (channel?.gain ?? 1) *
      (master?.gain ?? 1) * gainEnvelopeAt(channel?.keys, time) * gainEnvelopeAt(master?.keys, time) * faded * dip)) };
  });
}

/** All mix clips use absolute sequence time. Shared by preview and frozen out-of-process export. */
export function editorialMixClips(project: Project): readonly EditorialMixClip[] | undefined {
  const sequence = editorialSequence(project);
  if (!sequence) return undefined;
  const found = cache.get(project);
  if (found) return found;
  const clock = editorialClock(project), mix = sequence.audioMix;
  const voices: Voice[] = clock.spans.flatMap(span => editorialAudioForSpan(project, span).flatMap(clip => {
    const shift = span.startMs + (clip.role === 'dialogue' ? span.occurrence?.dialogueOffsetMs ?? 0 : 0);
    const absolute = { ...clip, startMs: clip.startMs + shift, endMs: clip.endMs + shift };
    const start = Math.max(0, absolute.startMs), end = Math.min(clock.durationMs, absolute.endMs);
    if (end <= start) return [];
    return [{ clip: trimCompositionAudioOccurrence(absolute, start, end),
      bus: clip.role === 'dialogue' ? 'dialogue' as const : clip.role === 'bgm' ? 'music' as const : 'effects' as const }];
  }));
  for (const row of mix?.clips ?? []) {
    const clip = { id: row.id, assetId: row.assetId, name: row.name, role: row.bus === 'music' ? 'bgm' as const : 'sfx' as const,
      startMs: row.startMs, endMs: row.endMs, offsetMs: row.offsetMs, volume: row.gain };
    voices.push({ clip, bus: row.bus, fade: { inMs: row.fadeInMs ?? 0, outMs: row.fadeOutMs ?? 0 } });
  }
  const solo = buses.some(bus => mix?.buses?.[bus]?.solo);
  const filtered = voices.filter(row => !mix?.buses?.master?.mute && !mix?.buses?.[row.bus]?.mute &&
    (!solo || !!mix?.buses?.[row.bus]?.solo) && row.clip.volume > 0);
  const speech = mergeSpeech(filtered);
  const result = filtered.flatMap(row => {
    if (!mix) return [row.clip];
    const gains = modelGains(mix, row, speech);
    if (gains.every(key => key.gain === 0)) return [];
    if (gains.every(key => key.gain === gains[0]?.gain)) return [{ ...row.clip, volume: gains[0]!.gain }];
    return [{ ...row.clip, volume: 1, gainEnvelope: gains }];
  }).sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  cache.set(project, result);
  return result;
}
