import { LocalSfxGainRequestSchema, type LocalSfxGainRequest } from '../models/editorialAudioMix';
import type { Project } from '../models/project';
import { editorialSequence, editorialView } from '../selectors/editorialClock';
import { editorialMixClips, editorialMixVoices, localSfxGainMatches, localSfxGainTarget } from '../selectors/editorialMix';
import { saveEditorialSequence } from './EditorialSequenceService';

/** Select an individual scheduled effects occurrence, independent of bus mute/solo. */
export function localSfxGainClips(project: Project, sequenceId: string) {
  return editorialMixVoices(editorialView(project, sequenceId)).filter(row => row.bus === 'effects').map(row => row.clip);
}

export function saveLocalSfxGain(project: Project, sequenceId: string, input: LocalSfxGainRequest) {
  const request = LocalSfxGainRequestSchema.parse(input);
  const sequence = editorialSequence(project, sequenceId);
  const matches = localSfxGainClips(project, sequenceId).filter(row => row.id === request.clipId);
  if (!sequence || matches.length !== 1) throw new Error('找不到唯一的音效出场。');
  const clip = matches[0]!;
  const target = localSfxGainTarget(project, clip);
  if (!target) throw new Error('音效素材缺少可核对的文件标识或不支持正式试听，请先恢复素材。');
  if (request.endMs > target.durationMs) throw new Error('局部范围超出此音效。');
  const middleStart = request.startMs + request.rampMs;
  const middleEnd = request.endMs - request.rampMs;
  const keys = [{ timeMs: request.startMs, gain: 1 }, { timeMs: middleStart, gain: request.gain },
    ...(middleEnd > middleStart ? [{ timeMs: middleEnd, gain: request.gain }] : []), { timeMs: request.endMs, gain: 1 }];
  const mix = sequence.audioMix ?? {};
  const replacement = { ...target, keys };
  const old = mix.localSfxGains?.find(row => row.clipId === clip.id);
  if (old && JSON.stringify(old) === JSON.stringify(replacement)) return project;
  return saveEditorialSequence(project, { ...sequence, audioMix: { ...mix,
    localSfxGains: [...(mix.localSfxGains ?? []).filter(row => row.clipId !== clip.id), replacement] } });
}

/** Report retained registrations even after the corresponding occurrence disappears.
 * Stale registrations are inert; the creator may expressly replace one with a new selection. */
export function inspectLocalSfxGains(project: Project, sequenceId: string) {
  const sequence = editorialSequence(project, sequenceId);
  const clips = localSfxGainClips(project, sequenceId);
  return (sequence?.audioMix?.localSfxGains ?? []).map(row => {
    const matches = clips.filter(clip => clip.id === row.clipId);
    const clip = matches.length === 1 ? matches[0] : undefined;
    const reason = !clip ? '出场已移除、重复或不再是音效。'
      : !localSfxGainTarget(project, clip) ? '素材信息无法核对或不支持正式试听。'
      : !localSfxGainMatches(project, clip, row) ? '素材文件、裁切或速度已变化。' : undefined;
    return { clipId: row.clipId, status: reason ? 'stale' as const : 'bound' as const, reason };
  });
}
/** Preview one occurrence using the same formal mix. This transient model is never saved. */
export function isolateLocalSfxGain(project: Project, sequenceId: string, clipId: string) {
  const sequence = editorialSequence(project, sequenceId);
  if (!sequence || localSfxGainClips(project, sequenceId).filter(row => row.id === clipId).length !== 1)
    throw new Error('找不到唯一的音效出场。');
  const source = editorialView(project, sequenceId);
  const mix = sequence.audioMix ?? {};
  const selected = editorialMixVoices(source).find(row => row.clip.id === clipId && row.bus === 'effects')!;
  if (!localSfxGainTarget(project, selected.clip)) throw new Error('音效素材缺少可核对的文件标识或不支持正式试听。');
  if (selected.clip.volume <= 0 || selected.native && mix.mutedNativeClipIds?.includes(clipId))
    throw new Error('此音效已经静音，请先解除该音效静音。');
  if (mix.buses?.master?.mute) throw new Error('主输出已静音，请先解除静音。');
  if (mix.buses?.effects?.mute) throw new Error('音效总线已静音，请先解除静音。');
  if (!mix.buses?.effects?.solo && (mix.buses?.dialogue?.solo || mix.buses?.music?.solo || mix.buses?.ambience?.solo))
    throw new Error('其他总线正在独听，请先退出总线独听。');
  if (!editorialMixClips(source)?.some(row => row.id === clipId || row.mixSourceClipId === clipId))
    throw new Error('此音效在当前混音中的音量为零，请先恢复其音量。');
  const others = editorialMixVoices(source).filter(row => row.native && row.clip.id !== clipId);
  return editorialView(saveEditorialSequence(project, { ...sequence, audioMix: { ...mix,
    mutedNativeClipIds: [...new Set([...(mix.mutedNativeClipIds ?? []), ...others.map(row => row.clip.id)])],
    clips: mix.clips?.filter(row => row.id === clipId) } }), sequenceId);
}
