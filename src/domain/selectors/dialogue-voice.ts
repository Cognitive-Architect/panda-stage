import type { Asset, Dialogue, Shot } from '../models';

export function resolveDialogueVoiceClip(
  shot: Pick<Shot, 'audioClips'>,
  dialogue: Pick<Dialogue, 'audioClipId'>,
) {
  if (dialogue.audioClipId === undefined) return undefined;
  return shot.audioClips.find(({ id, role }) => id === dialogue.audioClipId && role === 'dialogue');
}

/** Shot time during which the bound recording actually supplies source audio. */
export function resolveDialogueVoice(
  shot: Pick<Shot, 'audioClips'>,
  dialogue: Pick<Dialogue, 'audioClipId'>,
  getAsset: (id: string) => Asset | undefined,
  indexed?: ReadonlyMap<string, Shot['audioClips'][number]>,
) {
  const clip = indexed && dialogue.audioClipId !== undefined
    ? indexed.get(dialogue.audioClipId) : resolveDialogueVoiceClip(shot, dialogue);
  if (clip?.role !== 'dialogue') return undefined;
  const asset = getAsset(clip.assetId);
  if (asset?.kind !== 'audio') return undefined;
  const endMs = Math.min(clip.endMs, clip.startMs + (asset.durationMs ?? Infinity) - clip.offsetMs);
  return clip.startMs < endMs ? { clip, asset, startMs: clip.startMs, endMs } : undefined;
}

/** Return true native source-time spans, not an envelope covering intentional gaps. */
export function resolveDialogueVoiceParts(
  shot: Pick<Shot, 'audioClips'>, dialogue: Pick<Dialogue, 'audioClipId' | 'voiceSplice'>,
  getAsset: (id: string) => Asset | undefined,
  indexed?: ReadonlyMap<string, Shot['audioClips'][number]>,
) {
  const ids = dialogue.voiceSplice ? dialogue.voiceSplice.clips.map(clip => clip.id) : [dialogue.audioClipId];
  return ids.flatMap(audioClipId => {
    const voice = resolveDialogueVoice(shot, { audioClipId }, getAsset, indexed);
    return voice ? [voice] : [];
  });
}
