import type { SeriesAudioBus } from '../../shared/series-audio-delivery';
import { occurrenceId, trimCompositionAudioOccurrence, type CompositionAudioOccurrence } from '../composition-audio-occurrences';
import { MAX_AUDIO_GAIN_POINTS, type AudioGainPoint, type EditorialAudioBus, type EditorialAudioMix, type LocalSfxGain } from '../models/editorialAudioMix';
import type { Project } from '../models/project';
import { editorialAudioForSpan } from './editorialAudio';
import { editorialClock, editorialSequence, type EditorialSpan } from './editorialClock';

export type EditorialMixClip = CompositionAudioOccurrence & { gainEnvelope?: AudioGainPoint[]; bus?: Exclude<EditorialAudioBus, 'master'>;
  /** The original frozen mix ID when gain automation divides a single voice. */
  mixSourceClipId?: string };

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

const cache = new WeakMap<Project, { clips: readonly EditorialMixClip[]; mutedNativeClipIds: readonly string[] }>();
const buses: EditorialAudioBus[] = ['dialogue', 'music', 'effects', 'ambience'];

type Voice = { clip: EditorialMixClip; bus: Exclude<EditorialAudioBus, 'master'>; native?: true; fade?: { inMs: number; outMs: number } };
function mergeSpeech(voices: readonly Voice[]) {
  const intervals: { startMs: number; endMs: number }[] = [];
  for (const { clip } of voices.filter(item => item.bus === 'dialogue').sort((a, b) => a.clip.startMs - b.clip.startMs)) {
    const tail = intervals.at(-1);
    if (tail && clip.startMs <= tail.endMs) tail.endMs = Math.max(tail.endMs, clip.endMs);
    else intervals.push({ startMs: clip.startMs, endMs: clip.endMs });
  }
  return intervals;
}

function compactLinearPoints(points: readonly AudioGainPoint[] = []): AudioGainPoint[] {
  const output: AudioGainPoint[] = [];
  for (const point of points) {
    const a = output.at(-2), b = output.at(-1);
    if (a && b && Math.abs((b.gain - a.gain) * (point.timeMs - a.timeMs) -
      (point.gain - a.gain) * (b.timeMs - a.timeMs)) <= Number.EPSILON * (point.timeMs - a.timeMs)) output.pop();
    output.push(point);
  }
  return output;
}

export function localSfxGainTarget(project: Project, clip: CompositionAudioOccurrence): Omit<LocalSfxGain, 'keys'> | undefined {
  const asset = project.assets.find(row => row.id === clip.assetId && row.kind === 'audio');
  if (asset?.kind !== 'audio' || !asset.sha256 || asset.durationMs === undefined ||
      (asset.mimeType !== 'audio/wav' && asset.mimeType !== 'audio/mpeg')) return undefined;
  return { clipId: clip.id, assetId: clip.assetId, assetPath: asset.relativePath, assetSha256: asset.sha256,
    durationMs: clip.endMs - clip.startMs, offsetMs: clip.offsetMs,
    playbackRate: clip.playbackRate ?? 1, reverse: !!clip.reverse, sourceEndMs: clip.sourceEndMs };
}
export function localSfxGainMatches(project: Project, clip: CompositionAudioOccurrence, row: LocalSfxGain) {
  if (row.clipId !== clip.id) return false;
  const target = localSfxGainTarget(project, clip);
  return !!target && row.clipId === target.clipId && row.assetId === target.assetId &&
    row.assetPath === target.assetPath && row.assetSha256 === target.assetSha256 &&
    row.durationMs === target.durationMs && row.offsetMs === target.offsetMs && row.playbackRate === target.playbackRate &&
    row.reverse === target.reverse && row.sourceEndMs === target.sourceEndMs;
}
function matchingLocalSfxGain(project: Project, mix: EditorialAudioMix, voice: Voice) {
  if (voice.bus !== 'effects') return undefined;
  return mix.localSfxGains?.find(row => localSfxGainMatches(project, voice.clip, row));
}
function modelGains(project: Project, mix: EditorialAudioMix, voice: Voice, speech: ReturnType<typeof mergeSpeech>) {
  const channel = mix.buses?.[voice.bus], master = mix.buses?.master, duck = mix.duck;
  const { startMs, endMs } = voice.clip, fade = voice.fade;
  const relevant = voice.bus === 'music' && duck?.enabled
    ? speech.filter(span => span.endMs + duck.releaseMs > startMs && span.startMs - duck.attackMs < endMs) : [];
  const shifted = relevant.flatMap(span => duck ? [span.startMs - Math.max(1, duck.attackMs), span.startMs, span.endMs - (duck.releaseMs === 0 ? 1 : 0), span.endMs, span.endMs + duck.releaseMs] : []);
  const channelKeys = compactLinearPoints(channel?.keys), masterKeys = compactLinearPoints(master?.keys);
  const boundaries = new Set([startMs, endMs, ...shifted, ...channelKeys.map(key => key.timeMs),
    ...masterKeys.map(key => key.timeMs), ...(fade ? [startMs + fade.inMs, endMs - fade.outMs] : [])]);
  const points = [...boundaries].filter(time => time >= startMs && time <= endMs).sort((a, b) => a - b);
  const fine = [...new Set([...points, ...points.slice(1).flatMap((time, i) => time - points[i]! > 2 ? [Math.round((time + points[i]!) / 2)] : [])])]
    .sort((a, b) => a - b);
  const baseline = compactLinearPoints(fine.map(time => {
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
      (master?.gain ?? 1) * gainEnvelopeAt(channelKeys, time) * gainEnvelopeAt(masterKeys, time) * faded * dip)) };
  }));
  const local = matchingLocalSfxGain(project, mix, voice);
  if (!local) return baseline;
  const keys = local.keys.map(key => ({ ...key, timeMs: key.timeMs + startMs }));
  // Retain the existing formal mix interpolation outside the selected range.
  // Inserting boundaries into the original bus/master multiplication would
  // change its midpoint approximation even before/after the local dip.
  const knots = [...new Set([...baseline.map(point => point.timeMs), ...keys.map(point => point.timeMs)])].sort((a, b) => a - b);
  const combined: AudioGainPoint[] = [];
  for (const [index, time] of knots.entries()) {
    const previous = knots[index - 1];
    if (previous !== undefined && time - previous > 2 &&
        gainEnvelopeAt(baseline, previous) !== gainEnvelopeAt(baseline, time) &&
        gainEnvelopeAt(keys, previous) !== gainEnvelopeAt(keys, time)) {
      const middle = Math.round((previous + time) / 2);
      combined.push({ timeMs: middle, gain: gainEnvelopeAt(baseline, middle) * gainEnvelopeAt(keys, middle) });
    }
    combined.push({ timeMs: time, gain: gainEnvelopeAt(baseline, time) * gainEnvelopeAt(keys, time) });
  }
  return compactLinearPoints(combined);
}

/** Pre-mute exact occurrence identities; selecting these never substitutes a bus or asset name. */
export function editorialMixVoices(project: Project): Voice[] {
  const clock = editorialClock(project), mix = editorialSequence(project)?.audioMix;
  const voices: Voice[] = clock.spans.flatMap(span => editorialAudioForSpan(project, span).flatMap(clip => {
    const shift = span.startMs + (clip.role === 'dialogue' ? span.occurrence?.dialogueOffsetMs ?? 0 : 0);
    const absolute = { ...clip, startMs: clip.startMs + shift, endMs: clip.endMs + shift };
    const start = Math.max(0, absolute.startMs), end = Math.min(clock.durationMs, absolute.endMs);
    if (end <= start) return [];
    return [{ native: true as const, clip: trimCompositionAudioOccurrence(absolute, start, end),
      bus: clip.role === 'dialogue' ? 'dialogue' as const : clip.role === 'bgm' ? 'music' as const : 'effects' as const }];
  }));
  for (const row of mix?.clips ?? []) {
    const clip = { id: row.id, assetId: row.assetId, name: row.name, role: row.bus === 'music' ? 'bgm' as const : 'sfx' as const,
      startMs: row.startMs, endMs: row.endMs, offsetMs: row.offsetMs, volume: row.gain };
    voices.push({ clip, bus: row.bus, fade: { inMs: row.fadeInMs ?? 0, outMs: row.fadeOutMs ?? 0 } });
  }
  return voices;
}
/** All mix clips use absolute sequence time. Shared by preview and frozen out-of-process export. */
export function resolveEditorialAudioMix(project: Project) {
  const sequence = editorialSequence(project);
  if (!sequence) return undefined;
  const found = cache.get(project);
  if (found) return found;
  const clock = editorialClock(project), mix = sequence.audioMix;
  const requestedMute = new Set(mix?.mutedNativeClipIds);
  if (requestedMute.size) for (const span of clock.spans) {
    const occurrence = span.occurrence;
    if (!occurrence) continue;
    for (const { voiceSplice } of span.shot.dialogues) {
      if (!voiceSplice || !requestedMute.has(occurrenceId(occurrence.id, [], voiceSplice.original.id))) continue;
      // The pre-splice silence belongs to this appearance, not the source
      // Shot or other appearances sharing the recording. Derive all owned
      // segment IDs on the resolved take; undo naturally removes the aliases.
      for (const clip of voiceSplice.clips) requestedMute.add(occurrenceId(occurrence.id, [], clip.id));
    }
  }
  const voices = editorialMixVoices(project);
  const solo = buses.some(bus => mix?.buses?.[bus]?.solo);
  const mutedNativeClipIds = new Set<string>();
  const filtered = voices.filter(row => {
    const included = !mix?.buses?.master?.mute && !mix?.buses?.[row.bus]?.mute &&
      (!solo || !!mix?.buses?.[row.bus]?.solo) && row.clip.volume > 0 && !(row.native && requestedMute.has(row.clip.id));
    if (!included && row.native && row.clip.volume > 0) mutedNativeClipIds.add(row.clip.id);
    return included;
  });
  const speech = mergeSpeech(filtered);
  const result = filtered.flatMap(row => {
    if (!mix) return [{ ...row.clip, bus: row.bus }];
    const gains = modelGains(project, mix, row, speech);
    if (gains.every(key => key.gain === 0)) {
      if (row.native) mutedNativeClipIds.add(row.clip.id);
      return [];
    }
    if (gains.every(key => key.gain === gains[0]?.gain)) return [{ ...row.clip, bus: row.bus, volume: gains[0]!.gain }];
    if (gains.length <= MAX_AUDIO_GAIN_POINTS) return [{ ...row.clip, bus: row.bus, volume: 1, gainEnvelope: gains }];
    // Adjacent half-open segments share a boundary for interpolation, not
    // an audible sample. No authored mute or duck boundary is discarded.
    const portions: EditorialMixClip[] = [];
    for (let index = 0; index < gains.length - 1; index += MAX_AUDIO_GAIN_POINTS - 1) {
      const keys = gains.slice(index, index + MAX_AUDIO_GAIN_POINTS);
      const start = keys[0]!.timeMs, end = keys.at(-1)!.timeMs;
      portions.push({ ...trimCompositionAudioOccurrence(row.clip, start, end),
        id: occurrenceId(row.clip.id, [], `gain-envelope:${start}`), mixSourceClipId: row.clip.id, bus: row.bus, volume: 1, gainEnvelope: keys });
    }
    return portions;
  }).sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const resolved = { clips: result, mutedNativeClipIds: [...mutedNativeClipIds] };
  cache.set(project, resolved);
  return resolved;
}

export function editorialMixClips(project: Project): readonly EditorialMixClip[] | undefined {
  return resolveEditorialAudioMix(project)?.clips;
}

export interface ExportAudioGroup {
  label: string;
  startMs: number;
  endMs: number;
  clips: readonly EditorialMixClip[];
}

/** Freeze precisely the clips the formal mix will read, including the selected work range. */
export function selectExportAudioGroups(project: Project,
  range?: { startMs: number; endMs: number; spans: readonly EditorialSpan[] }): ExportAudioGroup[] {
  const clock = editorialClock(project);
  const start = range?.startMs ?? 0, end = range?.endMs ?? clock.durationMs;
  const mix = editorialMixClips(project);
  const groups: ExportAudioGroup[] = mix
    ? [{ label: '作品混音', startMs: 0, endMs: clock.durationMs, clips: mix }]
    : (range?.spans ?? clock.spans).map(span => ({ label: '镜头“' + span.shot.name + '”',
      startMs: span.startMs, endMs: span.endMs, clips: editorialAudioForSpan(project, span) }));
  return groups.map(group => ({ ...group, clips: group.clips.flatMap(input => {
    const from = Math.max(input.startMs, start - group.startMs), to = Math.min(input.endMs, end - group.startMs);
    if (to <= from) return [];
    return [from === input.startMs && to === input.endMs ? input : {
      ...trimCompositionAudioOccurrence(input, from, to),
      ...(input.gainEnvelope ? { gainEnvelope: input.gainEnvelope } : {}),
    }];
  }) }));
}

/** Select after resolving the entire mix so the music stem keeps the same dialogue-driven ducking. */
export function selectEditorialAudioBus(groups: ExportAudioGroup[], bus?: SeriesAudioBus,
  mutedRoles?: readonly EditorialMixClip['role'][]): ExportAudioGroup[] {
  const fullMix = bus === undefined || bus === 'mix';
  if (fullMix && !mutedRoles?.length) return groups;
  const excluded = new Set(mutedRoles);
  return groups.map(group => ({ ...group, clips: group.clips.filter(clip => {
    const routedBus = clip.bus ?? (clip.role === 'dialogue' ? 'dialogue' : clip.role === 'bgm' ? 'music' : 'effects');
    const deliveryRole = clip.bus === undefined ? clip.role
      : routedBus === 'dialogue' ? 'dialogue' : routedBus === 'music' ? 'bgm' : 'sfx';
    return !excluded.has(deliveryRole) && (fullMix || routedBus === bus);
  }) }));
}
