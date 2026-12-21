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
