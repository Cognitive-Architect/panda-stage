import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ExportAudioMixPlan } from '../../shared/audio-mix-types';
import type { FrozenExportInput } from './ExportPreparationService';
import { ENCODED_TRACK_BYTES, EncodedExportCheckpoint, type PictureProtection } from './export-encoded-checkpoint';

const VALID_SHA256 = /^[0-9a-f]{64}$/u;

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
    clips.push([source, clip.startMs, clip.endMs, clip.sourceOffsetMs, clip.volume, clip.role, clip.playbackRate, Boolean(clip.preservePitch), clip.reverse, clip.sourceEndMs, clip.gainEnvelope]);
  }
  if (!clips.length) return;
  return digest(['mp4-mix-3', encoder, plan.durationMs, plan.preserveSilentTail ?? false, clips]);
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
  writable: boolean, writeLimit?: number, productionCache?: import('./ProductionCacheManager').ProductionCacheManager,
  isPreview = false) {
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
  const mix = { key: 'mix:' + owner + ':' + mixKey, category: 'edition-mix' as const, projectId: owner,
    authorizationScope: owner, dependencyHash: mixKey, deliverySpecHash: 'm4a', pipelineVersion: 'mix-v1',
    recomputeCostMs: isPreview ? 500 : 6_000, isPreview, allowCrossEpisodeReuse: false, extension: 'm4a' };
  const editionObj = { key: 'edition:' + owner + ':' + key, category: 'video-track' as const, projectId: owner,
    authorizationScope: owner, dependencyHash: key, deliverySpecHash: 'mp4', pipelineVersion: 'edition-v1',
    recomputeCostMs: isPreview ? 500 : 15_000, isPreview, allowCrossEpisodeReuse: false, extension: 'mp4' };
  const editionProofObj = { key: 'edition-proof:' + owner + ':' + key, category: 'video-track' as const, projectId: owner,
    authorizationScope: owner, dependencyHash: key, deliverySpecHash: 'proof', pipelineVersion: 'edition-proof-v1',
    recomputeCostMs: isPreview ? 500 : 15_000, isPreview, allowCrossEpisodeReuse: false, extension: 'json' };

  return {
    key,
    // Read only the private slot about to be replaced. Its receipt came
    // from a successful delivery in this session, not from the marker.
    async displaced(expected: string, limit: number) {
      try {
        const prior = await EncodedExportCheckpoint.inspect(directory, limit);
        if (!prior || prior.owner !== owner || prior.digest !== expected || prior.key === key) return;
        const file = await open(path.join(directory, 'silent.track'), 'r');
        try {
          const stat = await file.stat();
          if (stat.dev !== prior.original.dev || stat.ino !== prior.original.ino || stat.size !== prior.size) return;
          const bytes = Buffer.alloc(prior.size);
          if ((await file.read(bytes)).bytesRead === prior.size) return { bytes, expiresAt: prior.expiresAt };
        } finally { await file.close(); }
      } catch { /* The existing segment path remains available. */ }
    },
    restoreBytes: (output: string, bytes: Uint8Array, expected: string, signal: AbortSignal) =>
      entry.restoreBytes(output, bytes, expected, signal),
    get verifiedDigest() { return entry.verifiedDigest; },
    async restore(output: string, signal: AbortSignal) {
      if (await entry.restore(output, signal, true)) return true;
      if (!productionCache) return false;
      const cached = await productionCache.get(editionObj).catch(() => undefined);
      if (!cached?.hit || signal.aborted) return false;
      return entry.restoreBytes(output, cached.bytes, cached.record.contentSha256, signal);
    },
    async rememberPublishedPicture(protection: PictureProtection, tool: string, rows: string[]) {
      const markerProof = await entry.rememberPublishedPicture(protection, tool, rows);
      const verifiedDigest = entry.verifiedDigest;
      if (!verifiedDigest || !productionCache || !protection.isEncryptionAvailable()) return;
      try {
        const proof = markerProof ?? (await protection.encryptStringAsync(entry.publication(tool, rows))).toString('base64');
        const body = Buffer.from(JSON.stringify({ digest: verifiedDigest, proof }), 'utf8');
        await productionCache.put(editionProofObj, body).catch(() => undefined);
      } catch { /* A published movie never depends on retaining a cache proof. */ }
    },
    async matchesPublishedPicture(protection: PictureProtection, tool: string, packets: () => Promise<string[] | undefined>) {
      const verifiedDigest = entry.verifiedDigest;
      if (!verifiedDigest || !protection.isEncryptionAvailable()) return false;
      let cachedPackets: string[] | undefined | null = null;
      const readPacketsOnce = async () => {
        if (cachedPackets === null) cachedPackets = await packets();
        return cachedPackets;
      };
      if (await entry.matchesPublishedPicture(protection, tool, readPacketsOnce)) return true;
      if (!productionCache) return false;
      try {
        const proofLookup = await productionCache.get(editionProofObj).catch(() => undefined);
        if (!proofLookup?.hit) return false;
        const parsed = JSON.parse(proofLookup.bytes.toString('utf8')) as { digest?: unknown; proof?: unknown };
        if (parsed.digest !== verifiedDigest || typeof parsed.proof !== 'string') return false;
        const { result, shouldReEncrypt } = await protection.decryptStringAsync(Buffer.from(parsed.proof, 'base64'));
        if (shouldReEncrypt || !VALID_SHA256.test(result)) return false;
        const rows = await readPacketsOnce();
        return !!rows && entry.publication(tool, rows) === result;
      } catch {
        return false;
      }
    },
    async restoreSoundtrack(file: string, signal: AbortSignal) {
      if (await soundtrackEntry.restore(file, signal, true)) return true;
      const cached = await productionCache?.get(mix).catch(() => undefined);
      if (cached?.hit && !signal.aborted) {
        await writeFile(file, cached.bytes, { flag: 'wx', signal });
        return true;
      }
      const prior = await EncodedExportCheckpoint.inspect(directory);
      if (!prior || prior.key === key || !prior.key.startsWith(prefix)) return false;
      return new EncodedExportCheckpoint(directory, prior.key).restore(file, signal);
    },
    async retainSoundtrack(file: string, signal: AbortSignal) {
      if (!writable) return false;
      if (productionCache && !signal.aborted) {
        const info = await lstat(file).catch(() => undefined);
        if (info?.isFile() && info.size <= Math.min(writeLimit ?? Infinity, 32 * 1024 ** 2)) {
          const bytes = await readFile(file, { signal }).catch(() => undefined);
          if (bytes && await productionCache.put(mix, bytes).catch(() => undefined)) return true;
        }
      }
      return soundtrackEntry.retain(file, signal, true, writeLimit);
    },
    async retain(file: string, signal: AbortSignal, approved?: Promise<boolean>) {
      if (!writable) return;
      const retained = await entry.retain(file, signal, true, writeLimit, approved);
      if (!retained || !entry.verifiedDigest || !productionCache || signal.aborted) return;
      const info = await lstat(file).catch(() => undefined);
      // Keep fast switching for small cuts. A large verified movie already
      // has a private slot; avoid another whole read, hash and cache write.
      // Other editions retain their independent GOP and soundtrack entries.
      const limit = Math.min(writeLimit ?? ENCODED_TRACK_BYTES, 32 * 1024 ** 2, productionCache.budgetBytes);
      if (info?.isFile() && !info.isSymbolicLink() && info.size > 0 && info.size <= limit) {
        const bytes = await readFile(file, { signal }).catch(() => undefined);
        if (bytes && !signal.aborted &&
            createHash('sha256').update(bytes).digest('hex') === entry.verifiedDigest) {
          await productionCache.put(editionObj, bytes).catch(() => undefined);
        }
      }
    },
  };
}

/** One small, bounded receipt per project in the existing production cache.
 * Only the protected digest conveys authority, not the mutable index. */
export function segmentReceipt(owner: string, tool: string, protection: PictureProtection,
  cache: import('./ProductionCacheManager').ProductionCacheManager) {
  const descriptor = {
    key: 'decoded-gops:' + owner, category: 'video-segment' as const, projectId: owner,
    authorizationScope: owner, dependencyHash: digest(tool), deliverySpecHash: 'avc1-closed',
    pipelineVersion: 'decoded-gops-v1', allowCrossEpisodeReuse: false, extension: 'json',
  };
  const seal = (keys: string[]) => digest([descriptor, keys]);
  return {
    async save(keys: string[]) {
      if (!keys.length || keys.length > 4096 || !protection.isEncryptionAvailable()) return;
      const proof = (await protection.encryptStringAsync(seal(keys))).toString('base64');
      await cache.put(descriptor, Buffer.from(JSON.stringify({ keys, proof })));
    },
    async load() {
      if (!protection.isEncryptionAvailable()) return;
      const entry = await cache.get(descriptor);
      if (!entry.hit || entry.bytes.length > 300_000) return;
      const { keys, proof } = JSON.parse(entry.bytes.toString()) as { keys: string[]; proof: string };
      if (!Array.isArray(keys) || keys.length > 4096 || typeof proof !== 'string' ||
          !keys.every(key => typeof key === 'string' && VALID_SHA256.test(key))) return;
      const verified = await protection.decryptStringAsync(Buffer.from(proof, 'base64'));
      if (!verified.shouldReEncrypt && verified.result === seal(keys)) return keys;
    },
  };
}
