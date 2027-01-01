import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readdir, rename, statfs, unlink } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import {
  exportCacheLimits, ExportCachePolicySchema, type ExportCacheAction, type ExportCachePolicy,
  type ProductionCacheBudgetPolicy, PRODUCTION_CACHE_PRESETS_MIB,
} from '../../shared/export-cache';
import { ENCODED_TRACK_BYTES, EncodedExportCheckpoint } from './export-encoded-checkpoint';
import { checkpointFileName } from './export-frame-checkpoint';
import { MAX_EXPORT_SEGMENT_COUNT } from '../../shared/export-production-check';
import { MAX_RAW_EXPORT_FRAME_BYTES } from '../../shared/export-types';

/** Two-second closed segments, with room for a ten-minute film and cuts
 * that fall between regular boundaries. Only derived files use these slots. */
export const MAX_EXPORT_SEGMENTS = MAX_EXPORT_SEGMENT_COUNT;
export const SEGMENT_CACHE_BYTES = 2 * 1024 * 1024;

// Each reader may hold one complete GOP through digest and decoder checks.
export const segmentReadBatchSize = () => Math.max(1, Math.min(4, Math.floor(availableParallelism() / 2)));

const MiB = 1024 * 1024;
const reserve = 256 * MiB;
// Frame checkpoints and visuals.bin (one raw image) coexist. Headers and indexes share 8 MiB.
const framesAndMetadata = (64 + Math.ceil(MAX_RAW_EXPORT_FRAME_BYTES / MiB) + 8) * MiB;
const defaultPolicy: ExportCachePolicy = { profile: 'balanced' };

export function cacheOwner(root: string, projectId: string) {
  return createHash('sha256').update(JSON.stringify([root, projectId])).digest('hex');
}

// On the bundled FFmpeg a new process plus the final pass costs about
// 16 single-file opens. Keep short joins serial and bound temporary space.
export function segmentJoinGroups(sizes: readonly (number | undefined)[], concurrency: number, freeBytes?: number) {
  const groups = Math.min(4, concurrency, Math.floor(sizes.length / 16));
  if (groups < 2 || freeBytes === undefined) return 1;
  let bytes = 0;
  for (const size of sizes) {
    if (!size) return 1;
    bytes += size;
  }
  return freeBytes >= reserve + 2 * bytes ? groups : 1;
}

export function planCacheWrites(policy: ExportCachePolicy, freeBytes: number) {
  const { segmentMiB, memoryMiB } = exportCacheLimits(policy);
  // Let the two single-file slots grow together only when space permits.
  // A small volume can still retain a shorter episode and read older files.
  const ceiling = policy.profile === 'custom' && policy.budgetMiB ? policy.budgetMiB * MiB : Infinity;
  const available = Math.max(0, Math.min(freeBytes - reserve, ceiling) - framesAndMetadata);
  const trackWriteBytes = Math.min(ENCODED_TRACK_BYTES, Math.floor(available / 2));
  const remaining = available - 2 * trackWriteBytes;
  const slotLimit = Math.min(segmentMiB / 2, Math.floor((ceiling - framesAndMetadata - 2 * trackWriteBytes) / SEGMENT_CACHE_BYTES));
  return { memoryBytes: memoryMiB * MiB, slotLimit,
    writable: trackWriteBytes >= 64 * MiB, trackWriteBytes, writes: Math.floor(remaining / SEGMENT_CACHE_BYTES) };
}

export async function existingCacheFolder(directory: string) {
  const info = await lstat(directory).catch(() => undefined);
  return Boolean(info?.isDirectory() && !info.isSymbolicLink());
}

async function safePolicyFile(filename: string) {
  const stat = await lstat(filename).catch(() => undefined);
  if (!stat) return;
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 512) throw new Error('Unavailable cache preferences.');
  const file = await open(filename, 'r');
  try {
    const current = await file.stat();
    if (current.dev !== stat.dev || current.ino !== stat.ino || current.size !== stat.size) throw new Error('Preferences changed.');
    const bytes = Buffer.alloc(current.size);
    await file.read(bytes, 0, bytes.length, 0);
    return ExportCachePolicySchema.parse(JSON.parse(bytes.toString()));
  } finally { await file.close(); }
}

export async function readSegmentSlots(root: string, includeExpired = false) {
  const directory = path.join(root, 'segments');
  const readable = await existingCacheFolder(root) && await existingCacheFolder(directory);
  const names = new Set(readable ? await readdir(directory).catch(() => []) : []);
  return Promise.all(Array.from({ length: MAX_EXPORT_SEGMENTS }, (_, slot) =>
    names.has(String(slot)) ? EncodedExportCheckpoint.inspect(path.join(directory, String(slot)),
      SEGMENT_CACHE_BYTES, includeExpired) : undefined));
}

/** Private derived files only. A content key alone cannot establish project ownership. */
export class ExportCacheBudget {
  private policy?: ExportCachePolicy;

  constructor(private readonly root: string, private readonly production?: import('./ProductionCacheManager').ProductionCacheManager) {
    production?.shareExportBudget(() => this.productionAllocation());
  }

  private async productionAllocation() {
    const settings = await this.load();
    const policy: ProductionCacheBudgetPolicy = settings.profile === 'custom'
      ? { profile: 'custom', budgetMiB: settings.budgetMiB ?? PRODUCTION_CACHE_PRESETS_MIB.balanced } : settings;
    const { slotLimit, trackWriteBytes } = planCacheWrites(settings, Infinity);
    return { policy, reservedBytes: framesAndMetadata + 2 * trackWriteBytes + slotLimit * SEGMENT_CACHE_BYTES };
  }

  private async load() {
    if (!this.policy && await existingCacheFolder(this.root)) {
      const stored = await safePolicyFile(path.join(this.root, 'policy.json')).catch(() => undefined);
      this.policy ??= stored ?? defaultPolicy;
    }
    return this.policy ?? defaultPolicy;
  }

  async plan() {
    const volume = await statfs(path.dirname(this.root)).catch(() => undefined);
    const available = volume ? volume.bavail * volume.bsize : 0;
    return { ...planCacheWrites(await this.load(), available), available };
  }

  private async configure(policy: ExportCachePolicy) {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    if (!await existingCacheFolder(this.root)) throw new Error('Unavailable cache directory.');
    const filename = path.join(this.root, 'policy.json');
    await safePolicyFile(filename);
    const tmp = path.join(this.root, randomUUID() + '.policy');
    const file = await open(tmp, 'wx', 0o600);
    try {
      try { await file.writeFile(JSON.stringify(policy)); } finally { await file.close(); }
      await rename(tmp, filename);
      this.policy = policy;
    } catch (error) {
      await unlink(tmp).catch(() => undefined);
      throw error;
    }
  }

  async manage(action: ExportCacheAction, owner: string) {
    if (action.kind === 'configure') await this.configure(action.policy);
    const policy = await this.load();
    const plan = await this.plan();
    const frames = path.join(this.root, 'frames');
    const hasFrames = await existingCacheFolder(this.root) && await existingCacheFolder(frames);
    const track = hasFrames && await EncodedExportCheckpoint.inspect(frames, undefined, true);
    const slots = await readSegmentSlots(this.root, true);
    const entries = slots.flatMap((record, slot) => record ?
      [{ record, dir: path.join(this.root, 'segments', String(slot)), segment: true }] : []);
    entries.sort((a, b) => Number(b.record.priority) - Number(a.record.priority) ||
      b.record.modified - a.record.modified);
    if (track) entries.push({ dir: frames, record: track, segment: false });
    const edition = path.join(this.root, 'edition');
    const mixed = await existingCacheFolder(this.root) && await EncodedExportCheckpoint.inspect(edition, undefined, true);
    if (mixed) entries.push({ dir: edition, record: mixed, segment: false });
    let encodedBytes = 0, projectBytes = 0, segments = 0, projectSegments = 0, removedBytes = 0, failed = 0;
    for (const [index, { record, dir, segment }] of entries.entries()) {
      const own = record.owner === owner;
      const discard = action.kind === 'configure' ? (segment ? index >= plan.slotLimit
        : record.size > planCacheWrites(policy, Infinity).trackWriteBytes) :
        action.kind === 'clear' && (action.scope === 'all' || own);
      if (discard) {
        try {
          await unlink(path.join(dir, 'silent.track'));
          removedBytes += record.size;
          await unlink(path.join(dir, 'silent.json')).catch(() => { failed++; });
          continue;
        } catch { failed++; }
      }
      encodedBytes += record.size;
      if (segment) segments++;
      if (own) {
        projectBytes += record.size;
        if (segment) projectSegments++;
      }
    }
    let frameBytes = 0;
    if (hasFrames) {
      for (const name of await readdir(frames)) {
        if (!checkpointFileName.test(name) || name.endsWith('.pending')) continue;
        const filename = path.join(frames, name);
        const file = await lstat(filename).catch(() => undefined);
        if (!file?.isFile() || file.isSymbolicLink()) continue;
        if (action.kind === 'clear' && action.scope === 'all') {
          try { await unlink(filename); removedBytes += file.size; continue; } catch { failed++; }
        }
        frameBytes += file.size;
      }
    }
    let productionBytes = 0;
    if (this.production) {
      try {
        if (action.kind === 'configure') {
          const before = this.production.getMetrics().evictedBytes;
          const metrics = await this.production.setPolicy((await this.productionAllocation()).policy);
          removedBytes += metrics.evictedBytes - before;
          if (metrics.totalBytes > metrics.maxBytes) failed++;
        } else if (action.kind === 'clear') {
          const result = await this.production.clear(action.scope === 'all' ? undefined : owner);
          removedBytes += result.removedBytes;
          failed += result.failed;
        }
      } catch { failed++; }
      try {
        const usage = await this.production.usage(owner);
        projectBytes += usage.projectBytes;
        productionBytes = usage.productionBytes;
      } catch { failed++; }
    }
    return { policy, ...(this.production && { productionBytes }), limits: exportCacheLimits(policy), availableBytes: plan.available, reserveBytes: reserve,
      writable: plan.writable, segments, encodedBytes, projectSegments, projectBytes, frameBytes, removedBytes, failed };
  }
}
