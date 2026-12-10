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
) {
  const clip = resolveDialogueVoiceClip(shot, dialogue);
  if (!clip) return undefined;
  const asset = getAsset(clip.assetId);
  if (asset?.kind !== 'audio') return undefined;
  const endMs = Math.min(clip.endMs, clip.startMs + (asset.durationMs ?? Infinity) - clip.offsetMs);
  return clip.startMs < endMs ? { clip, asset, startMs: clip.startMs, endMs } : undefined;
}
