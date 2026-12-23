import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import type { Project } from '../domain/models/project';
import { stableReceiptJson } from '../domain/scene/stable-receipt-json';
import { resolveComicCueTimes } from '../domain/services/ComicPerfCueService';
import type { ComicChoiceHistory } from './desktop-automation-rehearsal-api';

/** Same exact native source-shot clock; locating a history item never replays or adopts it. */
export const comicDialogueDigest = (line: { id: string; text: string; startMs: number; endMs: number }) =>
  bytesToHex(sha256(stableReceiptJson([line.id, line.text, line.startMs, line.endMs])));

export function locateComicChoiceHistory(project: Project, history: ComicChoiceHistory): number | undefined {
  const shot = project.shots.find(row => row.id === history.shotId);
  const layer = shot?.layers.find(row => row.id === history.layerId);
  if (!shot || layer?.source.kind !== 'asset' || project.fps !== history.fps) return;
  const assetId = layer.source.assetId;
  if (![history.artwork.before, history.artwork.after].some(version => version.id === assetId &&
    project.assets.some(asset => asset.id === version.id && asset.kind === 'image' && asset.sha256 === version.sha256))) return;
  try {
    const { line, startMs, endMs } = resolveComicCueTimes(shot, project.fps, history.choice.cue);
    return comicDialogueDigest(line) === history.dialogueDigest && startMs === history.triggerMs && endMs === history.restoreMs
      ? startMs : undefined;
  } catch { return undefined; }
}
