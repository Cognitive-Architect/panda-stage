import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  DEFAULT_PRODUCTION_CACHE_BYTES,
  resolveProductionCacheBudgetBytes,
  type ProductionCacheBudgetPolicy,
} from '../../shared/export-cache';

export type ProductionCacheCategory =
  | 'video-segment'
  | 'video-track'
  | 'edition-mix'
  | 'audio-pcm'
  | 'tts-audio'
  | 'assembled-actor'
  | 'fla-raster';

export interface ProductionCacheDescriptor {
  readonly key: string;
  readonly category: ProductionCacheCategory;
  /** Logical project that wrote this entry (cross-episode reads may come from a different project). */
  readonly projectId: string;
  /** Authorization scope required to read this artifact. */
  readonly authorizationScope: string;
  /** Delivery output spec fingerprint (resolution/fps/codec/profile/pixelFormat). */
  readonly deliverySpecHash: string;
  /** Input/source/version dependency fingerprint. */
  readonly dependencyHash: string;
  /** Producer schema or pipeline version tag. */
  readonly pipelineVersion: string;
  /** Estimated recompute cost in ms (used to prefer retaining expensive artifacts during LRU eviction). */
  readonly recomputeCostMs?: number;
  /** Whether other projects/episodes in the same authorizationScope may reuse this artifact. */
  readonly allowCrossEpisodeReuse?: boolean;
  /** Optional file extension for readability on disk. */
  readonly extension?: string;
}

export interface ProductionCacheRecord extends ProductionCacheDescriptor {
  readonly contentSha256: string;
  readonly sizeBytes: number;
  readonly relativePath: string;
  readonly createdAtMs: number;
  readonly lastAccessedAtMs: number;
  readonly hitCount: number;
}

export type ProductionCacheLookupResult =
  | {
      readonly hit: true;
      readonly record: ProductionCacheRecord;
      readonly bytes: Buffer;
      readonly crossEpisode: boolean;
    }
  | {
      readonly hit: false;
      readonly reason:
        | 'missing'
        | 'authorization-changed'
        | 'delivery-spec-changed'
        | 'dependency-changed'
        | 'version-changed'
        | 'cross-episode-disallowed'
        | 'corrupted';
    };

export interface ProductionCacheMetrics {
  readonly totalBytes: number;
  readonly maxBytes: number;
  readonly entryCount: number;
  readonly bytesByCategory: Partial<Record<ProductionCacheCategory, number>>;
  readonly evictedCount: number;
  readonly evictedBytes: number;
  readonly hits: number;
  readonly misses: number;
  readonly crossEpisodeHits: number;
}

export interface PrewarmSavingsReport {
  readonly prewarmCostMs: number;
  readonly deliveryHitCount: number;
  readonly deliveryHitFrames: number;
  readonly baselineExportMs: number;
  readonly actualExportMs: number;
  /** Apparent wait reduction after user clicks Export (includes pre-shifted work). */
  readonly deliveryWaitSavedMs: number;
  /** Honest net compute savings = baseline - actual - prewarmCostMs. */
  readonly netSavingsMs: number;
  readonly deliverySavingsRatio: number;
}

interface IndexFile {
  readonly version: 1;
  readonly policy: ProductionCacheBudgetPolicy;
  readonly entries: Record<string, ProductionCacheRecord>;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function isInsideDirectory(candidate: string, parent: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(candidate));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Machine-wide persistent production cache manager (#2710):
 * - Enforces a configurable global budget (default 5 GB, presets 2/5/10 GB or custom).
 * - Strictly isolated from OS/verification temp directories (never mixes temp verification junk).
 * - Persists its manifest atomically so app/project close + reopen preserves verified hits.
 * - Supports verified cross-episode reuse (actors, segments, audio) gated on exact
 *   authorizationScope, deliverySpecHash, dependencyHash, pipelineVersion, and SHA-256 bytes.
 * - Evicts with weighted LRU + recompute cost while preserving unknown user files.
 */
export class ProductionCacheManager {
  private readonly rootDir: string;
  private policy: ProductionCacheBudgetPolicy;
  private maxBytes: number;
  private entries = new Map<string, ProductionCacheRecord>();
  private loaded = false;
  private evictedCount = 0;
  private evictedBytes = 0;
  private hits = 0;
  private misses = 0;
  private crossEpisodeHits = 0;

  constructor(options: {
    readonly rootDir: string;
    readonly policy?: ProductionCacheBudgetPolicy;
    /** Opt-in escape hatch for unit tests running inside os.tmpdir(). Production code leaves false. */
    readonly allowTempDirForTests?: boolean;
  }) {
    const resolved = path.resolve(options.rootDir);
    if (!options.allowTempDirForTests && isInsideDirectory(resolved, tmpdir())) {
      throw new Error(
        'ProductionCacheManager root must be independent of OS temporary/verification directories.',
      );
    }
    this.rootDir = resolved;
    this.policy = options.policy ?? { profile: 'balanced' };
    this.maxBytes = resolveProductionCacheBudgetBytes(this.policy);
  }

  get cacheRoot(): string {
    return this.rootDir;
  }

  get budgetBytes(): number {
    return this.maxBytes;
  }

  private indexPath(): string {
    return path.join(this.rootDir, 'production-cache-index.json');
  }

  async open(): Promise<void> {
    if (this.loaded) return;
    await mkdir(this.rootDir, { recursive: true });
    try {
      const raw = await readFile(this.indexPath(), 'utf8');
      const parsed = JSON.parse(raw) as Partial<IndexFile>;
      if (parsed.version === 1 && parsed.entries && typeof parsed.entries === 'object') {
        this.entries.clear();
        for (const [key, rec] of Object.entries(parsed.entries)) {
          if (
            rec &&
            typeof rec.key === 'string' &&
            typeof rec.relativePath === 'string' &&
            typeof rec.contentSha256 === 'string' &&
            typeof rec.sizeBytes === 'number' &&
            rec.sizeBytes >= 0
          ) {
            this.entries.set(key, rec);
          }
        }
        if (parsed.policy) {
          this.policy = parsed.policy;
          this.maxBytes = resolveProductionCacheBudgetBytes(this.policy);
        }
      }
    } catch {
      // Fresh cache directory or unreadable index -> start clean without deleting unknown files.
    }
    this.loaded = true;
  }

  private async persistIndex(): Promise<void> {
    await mkdir(this.rootDir, { recursive: true });
    const payload: IndexFile = {
      version: 1,
      policy: this.policy,
      entries: Object.fromEntries(this.entries.entries()),
    };
    const file = this.indexPath();
    const tmp = `${file}.${randomUUID()}.tmp`;
    await writeFile(tmp, JSON.stringify(payload), 'utf8');
    await rename(tmp, file);
  }

  async setPolicy(policy: ProductionCacheBudgetPolicy): Promise<ProductionCacheMetrics> {
    await this.open();
    this.policy = policy;
    this.maxBytes = resolveProductionCacheBudgetBytes(policy);
    await this.enforceBudget();
    await this.persistIndex();
    return this.getMetrics();
  }

  async put(descriptor: ProductionCacheDescriptor, payload: Uint8Array): Promise<ProductionCacheRecord> {
    await this.open();
    const ext = (descriptor.extension ?? 'bin').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'bin';
    const keyHash = sha256Hex(Buffer.from(descriptor.key, 'utf8'));
    const relativePath = path.join('objects', descriptor.category, keyHash.slice(0, 2), `${keyHash}.${ext}`);
    const fullPath = path.join(this.rootDir, relativePath);
    await mkdir(path.dirname(fullPath), { recursive: true });

    const tmp = `${fullPath}.${randomUUID()}.tmp`;
    await writeFile(tmp, payload);
    await rename(tmp, fullPath);

    const now = Date.now();
    const record: ProductionCacheRecord = {
      ...descriptor,
      recomputeCostMs: Math.max(1, Math.round(descriptor.recomputeCostMs ?? 100)),
      allowCrossEpisodeReuse: descriptor.allowCrossEpisodeReuse ?? true,
      contentSha256: sha256Hex(payload),
      sizeBytes: payload.byteLength,
      relativePath,
      createdAtMs: now,
      lastAccessedAtMs: now,
      hitCount: 0,
    };

    const previous = this.entries.get(descriptor.key);
    if (previous && previous.relativePath !== relativePath) {
      await rm(path.join(this.rootDir, previous.relativePath), { force: true }).catch(() => undefined);
    }
    this.entries.set(descriptor.key, record);
    await this.enforceBudget(descriptor.key);
    await this.persistIndex();
    return record;
  }

  async get(query: {
    readonly key: string;
    readonly projectId: string;
    readonly authorizationScope: string;
    readonly deliverySpecHash: string;
    readonly dependencyHash: string;
    readonly pipelineVersion: string;
  }): Promise<ProductionCacheLookupResult> {
    await this.open();
    const record = this.entries.get(query.key);
    if (!record) {
      this.misses += 1;
      return { hit: false, reason: 'missing' };
    }
    if (record.authorizationScope !== query.authorizationScope) {
      this.misses += 1;
      return { hit: false, reason: 'authorization-changed' };
    }
    if (record.projectId !== query.projectId && !record.allowCrossEpisodeReuse) {
      this.misses += 1;
      return { hit: false, reason: 'cross-episode-disallowed' };
    }
    if (record.pipelineVersion !== query.pipelineVersion) {
      this.misses += 1;
      return { hit: false, reason: 'version-changed' };
    }
    if (record.deliverySpecHash !== query.deliverySpecHash) {
      this.misses += 1;
      return { hit: false, reason: 'delivery-spec-changed' };
    }
    if (record.dependencyHash !== query.dependencyHash) {
      this.misses += 1;
      return { hit: false, reason: 'dependency-changed' };
    }

    const fullPath = path.join(this.rootDir, record.relativePath);
    try {
      const info = await stat(fullPath);
      if (!info.isFile() || info.size !== record.sizeBytes) {
        this.misses += 1;
        return { hit: false, reason: 'corrupted' };
      }
      const bytes = await readFile(fullPath);
      if (sha256Hex(bytes) !== record.contentSha256) {
        this.misses += 1;
        return { hit: false, reason: 'corrupted' };
      }
      const updated: ProductionCacheRecord = {
        ...record,
        lastAccessedAtMs: Date.now(),
        hitCount: record.hitCount + 1,
      };
      this.entries.set(query.key, updated);
      this.hits += 1;
      const crossEpisode = record.projectId !== query.projectId;
      if (crossEpisode) this.crossEpisodeHits += 1;
      return { hit: true, record: updated, bytes, crossEpisode };
    } catch {
      this.misses += 1;
      return { hit: false, reason: 'corrupted' };
    }
  }

  private async enforceBudget(protectedKey?: string): Promise<void> {
    let total = 0;
    for (const rec of this.entries.values()) total += rec.sizeBytes;
    if (total <= this.maxBytes) return;

    const now = Date.now();
    // Weighted LRU + recompute-cost eviction: lower retention score is evicted first.
    const candidates = [...this.entries.values()]
      .filter((rec) => rec.key !== protectedKey)
      .sort((a, b) => {
        const ageA = Math.max(1, now - a.lastAccessedAtMs);
        const ageB = Math.max(1, now - b.lastAccessedAtMs);
        const valueA = ((a.recomputeCostMs ?? 100) * (1 + a.hitCount * 0.5)) / ageA;
        const valueB = ((b.recomputeCostMs ?? 100) * (1 + b.hitCount * 0.5)) / ageB;
        return valueA - valueB || a.lastAccessedAtMs - b.lastAccessedAtMs;
      });

    for (const victim of candidates) {
      if (total <= this.maxBytes) break;
      this.entries.delete(victim.key);
      total -= victim.sizeBytes;
      this.evictedCount += 1;
      this.evictedBytes += victim.sizeBytes;
      await rm(path.join(this.rootDir, victim.relativePath), { force: true }).catch(() => undefined);
    }
  }

  getMetrics(): ProductionCacheMetrics {
    let totalBytes = 0;
    const bytesByCategory: Partial<Record<ProductionCacheCategory, number>> = {};
    for (const rec of this.entries.values()) {
      totalBytes += rec.sizeBytes;
      bytesByCategory[rec.category] = (bytesByCategory[rec.category] ?? 0) + rec.sizeBytes;
    }
    return {
      totalBytes,
      maxBytes: this.maxBytes,
      entryCount: this.entries.size,
      bytesByCategory,
      evictedCount: this.evictedCount,
      evictedBytes: this.evictedBytes,
      hits: this.hits,
      misses: this.misses,
      crossEpisodeHits: this.crossEpisodeHits,
    };
  }
}

/**
 * Computes honest prewarm vs delivery savings (#2710):
 * Separately reports prewarm investment, user-facing delivery wait reduction,
 * and true net compute savings so pre-shifted work is never misrepresented as free speedup.
 */
export function computePrewarmSavingsReport(input: {
  readonly prewarmCostMs: number;
  readonly deliveryHitCount: number;
  readonly deliveryHitFrames: number;
  readonly baselineExportMs: number;
  readonly actualExportMs: number;
}): PrewarmSavingsReport {
  const baselineExportMs = Math.max(1, input.baselineExportMs);
  const actualExportMs = Math.max(0, input.actualExportMs);
  const prewarmCostMs = Math.max(0, input.prewarmCostMs);
  const deliveryWaitSavedMs = baselineExportMs - actualExportMs;
  const netSavingsMs = baselineExportMs - actualExportMs - prewarmCostMs;
  return {
    prewarmCostMs,
    deliveryHitCount: input.deliveryHitCount,
    deliveryHitFrames: input.deliveryHitFrames,
    baselineExportMs,
    actualExportMs,
    deliveryWaitSavedMs,
    netSavingsMs,
    deliverySavingsRatio: Math.round((deliveryWaitSavedMs / baselineExportMs) * 10_000) / 10_000,
  };
}

export { DEFAULT_PRODUCTION_CACHE_BYTES };
