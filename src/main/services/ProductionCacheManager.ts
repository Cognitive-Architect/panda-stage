import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { cacheDirectory, cacheDirectoryState } from './cache-owned-directory';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  DEFAULT_PRODUCTION_CACHE_BYTES,
  ProductionCacheBudgetPolicySchema,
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
  | 'image-proof'
  | 'structure-proof'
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
  /** Disposable preview artifacts are evicted ahead of formal production outputs (#2722 Q18). */
  readonly isPreview?: boolean;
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

const VALID_SHA256 = /^[0-9a-f]{64}$/u;
const CATEGORY_EVICTION_WEIGHT: Record<ProductionCacheCategory, number> = {
  'video-track': 6,
  'edition-mix': 5,
  'assembled-actor': 5,
  'video-segment': 4,
  'tts-audio': 3,
  'audio-pcm': 2,
  'image-proof': 1,
  'structure-proof': 1,
  'fla-raster': 1,
};

function objectPath(descriptor: ProductionCacheDescriptor): string | undefined {
  if (typeof descriptor.category !== 'string' || !/^[a-z]+(?:-[a-z]+)*$/u.test(descriptor.category) ||
      (descriptor.extension !== undefined && typeof descriptor.extension !== 'string')) return;
  const ext = (descriptor.extension ?? 'bin').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'bin';
  const keyHash = sha256Hex(Buffer.from(descriptor.key, 'utf8'));
  return path.join('objects', descriptor.category, keyHash.slice(0, 2), `${keyHash}.${ext}`);
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function isInsideDirectory(candidate: string, parent: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(candidate));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isStrictlyInsideDirectory(candidate: string, parent: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(candidate));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Machine-wide persistent production cache manager (#2710):
 * - Enforces a configurable global budget (default 5 GB, presets 2/5/10 GB or custom).
 * - Strictly isolated from OS/verification temp directories (never mixes temp verification junk).
 * - Persists its manifest atomically so app/project close + reopen preserves verified hits.
 * - Strictly confines all object reads and deletions inside `<cacheRoot>/objects/`.
 * - Serializes concurrent mutations and deduplicates `open()` to prevent index corruption races.
 * - Supports verified cross-episode reuse (actors, segments, audio) gated on exact
 *   authorizationScope, deliverySpecHash, dependencyHash, pipelineVersion, and SHA-256 bytes.
 * - Evicts with weighted LRU + recompute cost while preserving unknown user files.
 */
export class ProductionCacheManager {
  private readonly rootDir: string;
  private readonly objectsDir: string;
  private readonly explicitPolicy: boolean;
  private policy: ProductionCacheBudgetPolicy;
  private maxBytes: number;
  private allocation?: () => Promise<{ policy: ProductionCacheBudgetPolicy; reservedBytes: number }>;
  private entries = new Map<string, ProductionCacheRecord>();
  private loaded = false;
  private openPromise: Promise<void> | null = null;
  private readonly activeSegments = new Set<Set<string>>();
  private mutationQueue: Promise<void> = Promise.resolve();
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
    this.objectsDir = path.join(resolved, 'objects');
    this.explicitPolicy = options.policy !== undefined;
    this.policy = options.policy
      ? ProductionCacheBudgetPolicySchema.parse(options.policy)
      : { profile: 'balanced' };
    this.maxBytes = resolveProductionCacheBudgetBytes(this.policy);
  }

  /** Export slots and this cache share one persisted policy and disk ceiling. */
  shareExportBudget(allocation: NonNullable<ProductionCacheManager['allocation']>) {
    this.allocation = allocation;
  }

  private async applyAllocation() {
    if (!this.allocation) return;
    const { policy, reservedBytes } = await this.allocation();
    this.policy = policy;
    this.maxBytes = Math.max(0, resolveProductionCacheBudgetBytes(policy) - reservedBytes);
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

  private resolveSafeObjectPath(relativePath: string): string | null {
    if (
      typeof relativePath !== 'string' ||
      !relativePath ||
      path.isAbsolute(relativePath)
    ) {
      return null;
    }
    const resolved = path.resolve(this.rootDir, relativePath);
    if (!isStrictlyInsideDirectory(resolved, this.objectsDir)) {
      return null;
    }
    return resolved;
  }

  private serializeMutation<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.mutationQueue.then(fn);
    this.mutationQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async open(): Promise<void> {
    if (this.loaded) return;
    if (this.openPromise) return this.openPromise;

    this.openPromise = (async () => {
      if (!await cacheDirectory(this.rootDir, this.rootDir, true)) throw Error('Invalid production cache directory');
      try {
        const info = await lstat(this.indexPath());
        if (!info.isFile()) throw Error('Invalid production cache index');
        const raw = await readFile(this.indexPath(), 'utf8');
        const parsed = JSON.parse(raw) as Partial<IndexFile>;
        if (parsed.version === 1 && parsed.entries && typeof parsed.entries === 'object') {
          this.entries.clear();
          for (const [key, rec] of Object.entries(parsed.entries)) {
            if (
              rec &&
              typeof rec.key === 'string' &&
              rec.key === key &&
              typeof rec.relativePath === 'string' &&
              rec.relativePath === objectPath(rec) && this.resolveSafeObjectPath(rec.relativePath) !== null &&
              typeof rec.contentSha256 === 'string' &&
              VALID_SHA256.test(rec.contentSha256) &&
              typeof rec.sizeBytes === 'number' &&
              Number.isSafeInteger(rec.sizeBytes) &&
              rec.sizeBytes >= 0
            ) {
              this.entries.set(key, rec);
            }
          }
          if (!this.explicitPolicy && parsed.policy !== undefined) {
            const validPolicy = ProductionCacheBudgetPolicySchema.safeParse(parsed.policy);
            if (validPolicy.success) {
              this.policy = validPolicy.data;
              this.maxBytes = resolveProductionCacheBudgetBytes(this.policy);
            }
          }
        }
      } catch {
        // Fresh cache directory or unreadable index -> start clean without deleting unknown files.
      }
      await this.applyAllocation();
      if (this.allocation) await this.enforceBudget();
      this.loaded = true;
    })().finally(() => {
      this.openPromise = null;
    });

    return this.openPromise;
  }

  private async persistIndex(): Promise<void> {
    if (!await cacheDirectory(this.rootDir, this.rootDir)) throw Error('Invalid production cache directory');
    const payload: IndexFile = {
      version: 1,
      policy: this.policy,
      entries: Object.fromEntries(this.entries.entries()),
    };
    const file = this.indexPath();
    const tmp = `${file}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify(payload), 'utf8');
      await rename(tmp, file);
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async setPolicy(policy: ProductionCacheBudgetPolicy): Promise<ProductionCacheMetrics> {
    const validated = ProductionCacheBudgetPolicySchema.parse(policy);
    return this.serializeMutation(async () => {
      await this.open();
      this.policy = validated;
      this.maxBytes = resolveProductionCacheBudgetBytes(validated);
      await this.applyAllocation();
      await this.enforceBudget();
      await this.persistIndex();
      return this.getMetrics();
    });
  }

  private async writeEntryWithoutIndexPersist(
    descriptor: ProductionCacheDescriptor,
    payload: Uint8Array,
  ): Promise<ProductionCacheRecord> {
    if (payload.byteLength > this.maxBytes) {
      throw new Error(
        `Cache entry "${descriptor.key}" (${payload.byteLength} bytes) exceeds global production cache budget (${this.maxBytes} bytes).`,
      );
    }

    const relativePath = objectPath(descriptor);
    if (!relativePath) throw Error('Invalid production cache descriptor');
    const fullPath = this.resolveSafeObjectPath(relativePath);
    if (!fullPath) {
      throw new Error(`Resolved cache path is outside managed objects directory: ${relativePath}`);
    }
    if (!await cacheDirectory(this.rootDir, path.dirname(fullPath), true)) throw Error('Unsafe cache bucket');

    const previous = this.entries.get(descriptor.key);
    if (descriptor.isPreview && previous && !previous.isPreview) throw Error('Production cache space is occupied');
    const tmp = `${fullPath}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmp, payload);
      const growth = payload.byteLength - (previous?.sizeBytes ?? 0);
      if (!await this.enforceBudget(descriptor.key, growth, descriptor.isPreview)) throw Error('Production cache space is occupied');
      if (previous && previous.relativePath !== relativePath) await this.removeObject(previous);
      await rename(tmp, fullPath);
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => undefined);
      await this.persistIndex();
      throw error;
    }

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

    this.entries.set(descriptor.key, record);
    return record;
  }

  async put(descriptor: ProductionCacheDescriptor, payload: Uint8Array): Promise<ProductionCacheRecord> {
    return this.serializeMutation(async () => {
      await this.open();
      const record = await this.writeEntryWithoutIndexPersist(descriptor, payload);
      await this.persistIndex();
      return record;
    });
  }

  /** Keep only keys while a direct export streams payloads to disk. The
   * serialized commit snapshots the live index, never a task-local copy. */
  beginSegmentTask() {
    const keys = new Set<string>();
    this.activeSegments.add(keys);
    let dirty = false;
    const changed = () => { dirty = true; };
    const checkpoint = async () => {
      const count = this.entries.size;
      await this.enforceBudget();
      if (!dirty && count === this.entries.size) return;
      await this.persistIndex().catch(() => this.persistIndex());
      dirty = false;
    };
    return {
      // Only a sealed job receipt may nominate an exact object lost between
      // rename and the batched index checkpoint. Never enumerate orphan files.
      recover: (descriptor: ProductionCacheDescriptor, expected: string) => this.serializeMutation(async () => {
        await this.open();
        if (this.entries.has(descriptor.key) || descriptor.category !== 'video-segment' ||
            descriptor.projectId !== descriptor.authorizationScope || descriptor.allowCrossEpisodeReuse !== false ||
            !/^[0-9a-f]{64}$/.test(expected)) return false;
        const relativePath = objectPath(descriptor);
        if (!relativePath) return false;
        const file = this.resolveSafeObjectPath(relativePath);
        if (!file || !await cacheDirectory(this.rootDir, path.dirname(file))) return false;
        const info = await lstat(file).catch(() => undefined);
        if (!info?.isFile() || info.nlink !== 1 || !info.size || info.size > 128 * 1024 ** 2 ||
            this.getMetrics().totalBytes + info.size > this.maxBytes) return false;
        const bytes = await readFile(file);
        if (bytes.length !== info.size || sha256Hex(bytes) !== expected) return false;
        keys.add(descriptor.key);
        this.entries.set(descriptor.key, { ...descriptor, relativePath, contentSha256: expected, sizeBytes: info.size,
          createdAtMs: info.mtimeMs, lastAccessedAtMs: Date.now(), hitCount: 0 });
        changed();
        return true;
      }),
      get: async (query: Parameters<ProductionCacheManager['get']>[0]) => {
        await this.serializeMutation(async () => { keys.add(query.key); });
        return this.get(query, changed);
      },
      putMany: (items: Parameters<ProductionCacheManager['putMany']>[0]) => {
        for (const item of items) keys.add(item.descriptor.key);
        return this.writeMany(items, changed);
      },
      checkpoint: () => this.serializeMutation(checkpoint),
      finish: () => this.serializeMutation(async () => {
        if (this.activeSegments.delete(keys)) await checkpoint();
      }),
    };
  }

  /** Write a batch of cache entries and persist the index once (#2722). */
  async putMany(
    items: ReadonlyArray<{ readonly descriptor: ProductionCacheDescriptor; readonly payload: Uint8Array }>,
  ): Promise<ProductionCacheRecord[]> {
    return this.writeMany(items);
  }

  private async writeMany(items: Parameters<ProductionCacheManager['putMany']>[0], defer?: () => void) {
    if (items.length === 0) return [];
    return this.serializeMutation(async () => {
      await this.open();
      const records: ProductionCacheRecord[] = [];
      let dirty = false;
      try {
        for (const item of items) {
          records.push(await this.writeEntryWithoutIndexPersist(item.descriptor, item.payload));
          dirty = true;
        }
        return records;
      } finally {
        if (dirty && defer) defer();
        else if (dirty) await this.persistIndex();
      }
    });
  }

  /** Scheduling hint only. A usable hit still requires get() and the consumer's checks. */
  indexed(key: string, owner: string): boolean {
    const record = this.entries.get(key);
    return record?.projectId === owner && record.authorizationScope === owner;
  }

  async get(query: {
    readonly isPreview?: boolean;
    readonly key: string;
    readonly projectId: string;
    readonly authorizationScope: string;
    readonly deliverySpecHash: string;
    readonly dependencyHash: string;
    readonly pipelineVersion: string;
  }, deferPromotion?: () => void): Promise<ProductionCacheLookupResult> {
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

    const fullPath = this.resolveSafeObjectPath(record.relativePath);
    if (!fullPath) {
      this.misses += 1;
      return { hit: false, reason: 'corrupted' };
    }

    try {
      if (!await cacheDirectory(this.rootDir, path.dirname(fullPath))) throw Error('Unsafe cache bucket');
      const info = await lstat(fullPath);
      if (!info.isFile() || info.isSymbolicLink() || info.size !== record.sizeBytes) {
        this.misses += 1;
        return { hit: false, reason: 'corrupted' };
      }
      const bytes = await readFile(fullPath);
      if (sha256Hex(bytes) !== record.contentSha256) {
        this.misses += 1;
        return { hit: false, reason: 'corrupted' };
      }
      const current = this.entries.get(query.key);
      if (!current || current.contentSha256 !== record.contentSha256 ||
          current.authorizationScope !== record.authorizationScope || current.projectId !== record.projectId ||
          current.dependencyHash !== record.dependencyHash || current.deliverySpecHash !== record.deliverySpecHash ||
          current.pipelineVersion !== record.pipelineVersion || current.allowCrossEpisodeReuse !== record.allowCrossEpisodeReuse) {
        this.misses += 1;
        return { hit: false, reason: 'missing' };
      }
      const promote = current.isPreview && query.isPreview === false;
      const updated: ProductionCacheRecord = {
        ...current,
        ...(promote && { isPreview: false }),
        lastAccessedAtMs: Date.now(),
        hitCount: current.hitCount + 1,
      };
      this.entries.set(query.key, updated);
      if (promote && deferPromotion) deferPromotion();
      else if (promote) await this.serializeMutation(() => this.persistIndex()).catch(() => undefined);
      this.hits += 1;
      const crossEpisode = record.projectId !== query.projectId;
      if (crossEpisode) this.crossEpisodeHits += 1;
      return { hit: true, record: updated, bytes, crossEpisode };
    } catch {
      this.misses += 1;
      return { hit: false, reason: 'corrupted' };
    }
  }

  private async removeObject(rec: ProductionCacheRecord): Promise<number> {
    const file = this.resolveSafeObjectPath(rec.relativePath);
    if (!file) throw Error('Unsafe cache path');
    const state = await cacheDirectoryState(this.rootDir, path.dirname(file));
    if (state === 'unsafe') throw Error('Unsafe cache bucket');
    let removed = 0;
    if (state === 'directory') {
      try {
        await unlink(file);
        removed = rec.sizeBytes;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    // Already missing entries release their reservation but free no new bytes.
    this.entries.delete(rec.key);
    return removed;
  }

  private async enforceBudget(protectedKey?: string, growth = 0, previewOnly = false): Promise<boolean> {
    let total = growth;
    for (const rec of this.entries.values()) total += rec.sizeBytes;
    if (total <= this.maxBytes) return true;

    const now = Date.now();
    // Weighted LRU + category value + recompute-cost eviction (#2722 Q18):
    // Disposable short previews always evict before high-value formal production outputs.
    const active = [...this.activeSegments];
    const candidates = [...this.entries.values()]
      .filter((rec) => !active.some(keys => keys.has(rec.key)) && rec.key !== protectedKey && (!previewOnly || rec.isPreview))
      .sort((a, b) => {
        if (Boolean(a.isPreview) !== Boolean(b.isPreview)) {
          return a.isPreview ? -1 : 1;
        }
        const ageA = Math.max(1, now - a.lastAccessedAtMs);
        const ageB = Math.max(1, now - b.lastAccessedAtMs);
        const weightA = CATEGORY_EVICTION_WEIGHT[a.category] ?? 1;
        const weightB = CATEGORY_EVICTION_WEIGHT[b.category] ?? 1;
        const valueA = (weightA * (a.recomputeCostMs ?? 100) * (1 + a.hitCount * 0.5)) / ageA;
        const valueB = (weightB * (b.recomputeCostMs ?? 100) * (1 + b.hitCount * 0.5)) / ageB;
        return valueA - valueB || a.lastAccessedAtMs - b.lastAccessedAtMs;
      });

    if (previewOnly && total - candidates.reduce((sum, rec) => sum + rec.sizeBytes, 0) > this.maxBytes) return false;
    for (const victim of candidates) {
      if (total <= this.maxBytes) break;
      if ([...this.activeSegments].some(keys => keys.has(victim.key))) continue;
      try { this.evictedBytes += await this.removeObject(victim); } catch { continue; }
      total -= victim.sizeBytes;
      this.evictedCount += 1;
    }
    return total <= this.maxBytes;
  }

  async usage(projectId: string) {
    await this.open();
    let projectBytes = 0;
    let productionBytes = 0;
    for (const rec of this.entries.values()) {
      productionBytes += rec.sizeBytes;
      if (rec.projectId === projectId) projectBytes += rec.sizeBytes;
    }
    return { projectBytes, productionBytes };
  }

  async clear(projectId?: string) {
    return this.serializeMutation(async () => {
      await this.open();
      let removedBytes = 0, failed = 0;
      for (const rec of this.entries.values()) {
        if (projectId !== undefined && rec.projectId !== projectId) continue;
        try { removedBytes += await this.removeObject(rec); } catch { failed++; }
      }
      await this.persistIndex();
      return { removedBytes, failed };
    });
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
