import type { AudioAsset, AudioClip } from '../../../domain/models';
import type { PandaStageBridge } from '../../../shared/ipc/panda-stage-bridge';

export type SilenceReader = Pick<PandaStageBridge['assets'], 'analyzeDialogueSilence'>;

/** First audible point within the trimmed clip, in both source and shot time. */
export async function readClipOnset(projectRoot: string, asset: AudioAsset, clip: AudioClip, api: SilenceReader) {
  if (!asset.sha256 || asset.id !== clip.assetId || clip.muted || clip.volume === 0) return;
  const silence = await api.analyzeDialogueSilence({
    projectRoot, assetId: asset.id, sha256: asset.sha256, purpose: 'onset',
  });
  if (!silence) return;
  let sourceTimeMs = clip.offsetMs;
  for (const [start, end] of silence) {
    if (start > sourceTimeMs + 1) break;
    sourceTimeMs = Math.max(sourceTimeMs, end);
  }
  const leadingSilenceMs = sourceTimeMs - clip.offsetMs;
  const shotTimeMs = clip.startMs + leadingSilenceMs;
  if (shotTimeMs >= clip.endMs || (asset.durationMs !== undefined && sourceTimeMs >= asset.durationMs)) return;
  return { sourceTimeMs, shotTimeMs, leadingSilenceMs };
}

/** Conservative source-only crop: never remove a pause inside the selected
 * recording. Keep a little room at detected edges; no speech classifier. */
export async function readClipEdgeTrim(projectRoot: string, asset: AudioAsset, clip: AudioClip, api: SilenceReader) {
  const start = clip.offsetMs, end = start + clip.endMs - clip.startMs;
  if (!asset.sha256 || asset.id !== clip.assetId || asset.durationMs === undefined ||
      start < 0 || end <= start || end > asset.durationMs) return;
  const silence = await api.analyzeDialogueSilence({
    projectRoot, assetId: asset.id, sha256: asset.sha256, purpose: 'trim',
  });
  if (!silence) return;
  const leading = silence.find(([a, b]) => a <= start && b > start);
  const trailing = silence.find(([a, b]) => a < end && b >= end);
  // Do not suggest cutting a wholly silent clip (or turn a short click into a
  // purported dialogue). Never advance into the acoustic event itself.
  const marginMs = 25;
  const sourceStartMs = leading ? Math.max(start, leading[1] - marginMs) : start;
  const sourceEndMs = trailing ? Math.min(end, trailing[0] + marginMs) : end;
  if ((leading && trailing && leading[1] >= trailing[0]) || sourceEndMs <= sourceStartMs ||
      (sourceStartMs === start && sourceEndMs === end)) return;
  return { sourceStartMs, sourceEndMs };
}
