import { createHash } from 'node:crypto';
import { lstat, mkdir } from 'node:fs/promises';
import path from 'node:path';
import type { ExportAudioMixPlan } from '../../shared/audio-mix-types';
import type { FrozenExportInput } from './ExportPreparationService';
import { EncodedExportCheckpoint } from './export-encoded-checkpoint';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Paths are temporary. The ordered inputs to the actual mixer, the verified
 * media bytes and encoder decide whether its single output track can travel. */
export function soundtrackKey(plan: ExportAudioMixPlan,
  manifest: readonly Pick<FrozenExportInput['candidate']['mediaManifest'][number], 'assetId' | 'kind' | 'sha256'>[],
  encoder: string): string | undefined {
  const sources = new Map(manifest.filter(item => item.kind === 'audio').map(item => [item.assetId, item.sha256]));
  const clips = [];
  for (const clip of plan.clips) {
    const source = sources.get(clip.assetId);
    if (!source || !/^[0-9a-f]{64}$/u.test(source)) return;
    clips.push([source, clip.startMs, clip.endMs, clip.sourceOffsetMs, clip.volume, clip.role, clip.playbackRate, clip.reverse, clip.sourceEndMs, clip.gainEnvelope]);
  }
  if (!clips.length) return;
  return digest(['mp4-mix-2', encoder, plan.durationMs, plan.preserveSilentTail ?? false, clips]);
}

export function inspectEditionPictureMarker(cacheRoot: string) {
  return EncodedExportCheckpoint.inspect(path.join(cacheRoot, 'edition'));
}

export function matchesEditionPictureKey(markerKey: string | undefined, pictureKey: string) {
  return Boolean(markerKey && markerKey.startsWith('mp4-') && markerKey.endsWith('-' + pictureKey));
}

/** One private, expiring copy. Never open the user's previous delivery or
 * use its filename/overwrite permission. All restores still verify bytes. */
export async function openEditionCheckpoint(cacheRoot: string, pictureKey: string, mixKey: string, owner: string,
  writable: boolean, writeLimit?: number) {
  const directory = path.join(cacheRoot, 'edition');
  const existing = async (folder: string) => {
    const stat = await lstat(folder).catch(() => undefined);
    return stat?.isDirectory() && !stat.isSymbolicLink();
  };
  if (!await existing(cacheRoot)) return;
  if (writable) await mkdir(directory, { mode: 0o700 }).catch(() => {});
  if (!await existing(directory)) return;

  const prefix = 'mp4-' + mixKey + '-';
  const key = prefix + pictureKey;
  const entry = new EncodedExportCheckpoint(directory, key, undefined, owner);
  // Reuse the same bounded slot: before mux it holds only the verified audio;
  // after successful delivery the complete edition replaces it.
  const soundtrackEntry = new EncodedExportCheckpoint(directory, 'aac-' + mixKey, undefined, owner);
  return {
    get verifiedDigest() { return entry.verifiedDigest; },
    restore: (output: string, signal: AbortSignal) => entry.restore(output, signal, true),
    async restoreSoundtrack(file: string, signal: AbortSignal) {
      if (await soundtrackEntry.restore(file, signal, true)) return true;
      const prior = await EncodedExportCheckpoint.inspect(directory);
      if (!prior || prior.key === key || !prior.key.startsWith(prefix)) return false;
      return new EncodedExportCheckpoint(directory, prior.key).restore(file, signal);
    },
    async retainSoundtrack(file: string, signal: AbortSignal) {
      return writable && await soundtrackEntry.retain(file, signal, true, writeLimit);
    },
    async retain(file: string, signal: AbortSignal) {
      if (writable) await entry.retain(file, signal, true, writeLimit);
    },
  };
}
