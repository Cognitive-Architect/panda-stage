import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  buildIncrementalVoiceCacheKey,
  resolveSpokenText,
  type IncrementalVoiceKeyInput,
} from '../../domain/services/incrementalVoicePolicy';
import { probeMp3Bytes } from './mp3-header';

export interface TtsSynthesisRequest extends IncrementalVoiceKeyInput {
  readonly lineId: string;
  /** Optional explicit task ID when reconciling an earlier unknown-outcome call. */
  readonly previousTaskId?: string;
}

export interface TtsProviderResult {
  readonly audioBytes: Uint8Array;
  readonly format: string;
  /** Optional provider-reported playable duration; verified via probe when available. */
  readonly durationMs?: number;
  readonly sampleRate?: number;
  readonly channels?: number;
  readonly externalTaskId?: string;
}

export interface TtsProviderAdapter {
  readonly providerId: string;
  readonly version: string;
  isAvailable(): Promise<boolean> | boolean;
  synthesize(
    request: {
      readonly spokenText: string;
      readonly voiceId: string;
      readonly style?: string;
      readonly rate?: number;
      readonly pitch?: string | number;
      readonly format: string;
      readonly authorizationScope: string;
      readonly cacheKey: string;
      readonly voiceContext?: 'thought';
    },
    signal?: AbortSignal,
  ): Promise<TtsProviderResult>;
  /**
   * Optional reconciliation hook for an external synthesis task whose prior
   * outcome was unknown (e.g. network drop mid-response). Called BEFORE firing
   * a fresh synthesis request for the same cache key (#2709).
   */
  reconcileTask?(
    taskId: string,
    signal?: AbortSignal,
  ): Promise<
    | { readonly state: 'completed'; readonly result: TtsProviderResult }
    | { readonly state: 'pending' }
    | { readonly state: 'failed'; readonly reason: string }
  >;
}

export interface TtsAudioProbeFn {
  (bytes: Uint8Array, format: string): Promise<{
    readonly durationMs: number;
    readonly sampleRate?: number;
    readonly channels?: number;
  }>;
}

export interface CachedVoiceEntry {
  readonly cacheKey: string;
  readonly audioPath: string;
  readonly sha256: string;
  readonly format: string;
  readonly durationMs: number;
  readonly sampleRate?: number;
  readonly channels?: number;
  readonly provider: string;
  readonly providerVersion: string;
  readonly authorizationScope: string;
  readonly createdAt: string;
}

export type IncrementalTtsLineResult =
  | {
      readonly lineId: string;
      readonly status: 'reused' | 'synthesized' | 'deduplicated' | 'reconciled';
      readonly cacheKey: string;
      readonly entry: CachedVoiceEntry;
    }
  | {
      readonly lineId: string;
      readonly status: 'unknown';
      readonly cacheKey: string;
      readonly taskId: string;
      readonly message: string;
    }
  | {
      readonly lineId: string;
      readonly status: 'failed';
      readonly cacheKey: string;
      readonly code:
        | 'UNAUTHORIZED_PROVIDER'
        | 'PROVIDER_UNAVAILABLE'
        | 'SYNTHESIS_FAILED'
        | 'INVALID_AUDIO';
      readonly message: string;
    };

export interface IncrementalTtsBatchReport {
  readonly results: readonly IncrementalTtsLineResult[];
  readonly totalLines: number;
  readonly reusedCount: number;
  readonly synthesizedCount: number;
  readonly deduplicatedCount: number;
  readonly reconciledCount: number;
  readonly unknownCount: number;
  readonly failedCount: number;
  readonly externalCallCount: number;
  readonly elapsedMs: number;
}

interface PendingUnknownTask {
  readonly taskId: string;
  readonly provider: string;
  readonly createdAtMs: number;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function defaultProbeAudio(
  bytes: Uint8Array,
  format: string,
): Promise<{ readonly durationMs: number; readonly sampleRate?: number; readonly channels?: number }> {
  const fmt = format.toLowerCase();
  if (fmt === 'mp3') {
    const info = probeMp3Bytes(bytes);
    if (info && Number.isFinite(info.durationSeconds) && info.durationSeconds > 0) {
      return {
        durationMs: Math.max(1, Math.round(info.durationSeconds * 1000)),
        sampleRate: info.sampleRate,
        channels: info.channels,
      };
    }
  }
  throw new Error(`Unable to determine playable audio duration for format "${format}".`);
}

function isPositiveFinite(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n > 0;
}

/**
 * Incremental content-addressed TTS synthesis & preprocessing service (#2709):
 * - Reuses verified cached recordings by (text, voice, style, params, provider, authorizationScope).
 * - Deduplicates identical concurrent requests (1 external call, N waiters).
 * - Strictly enforces provider authorization and availability (never silently switches providers).
 * - Reconciles unknown-outcome external tasks before issuing duplicate synthesis calls.
 * - Runs bounded concurrent synthesis & in-process MP3 probing with per-line failure isolation.
 */
export class IncrementalTtsService {
  private readonly cacheDir: string;
  private readonly providers = new Map<string, TtsProviderAdapter>();
  private readonly inFlight = new Map<string, Promise<CachedVoiceEntry>>();
  private readonly unknownTasks = new Map<string, PendingUnknownTask>();
  private readonly probeAudio: TtsAudioProbeFn;
  private readonly defaultConcurrency: number;

  constructor(options: {
    readonly cacheDir: string;
    readonly providers?: readonly TtsProviderAdapter[];
    readonly probeAudio?: TtsAudioProbeFn;
    readonly concurrency?: number;
  }) {
    this.cacheDir = path.resolve(options.cacheDir);
    this.probeAudio = options.probeAudio ?? defaultProbeAudio;
    this.defaultConcurrency = Math.max(1, Math.min(12, Math.floor(options.concurrency ?? 6)));
    for (const adapter of options.providers ?? []) {
      this.registerProvider(adapter);
    }
  }

  registerProvider(adapter: TtsProviderAdapter): void {
    this.providers.set(adapter.providerId.trim().toLowerCase(), adapter);
  }

  private entryPaths(cacheKey: string, format: string): { audioPath: string; metaPath: string } {
    const safeFormat = format.replace(/[^a-z0-9]/gi, '').toLowerCase() || 'mp3';
    const prefix = cacheKey.slice(0, 2);
    const dir = path.join(this.cacheDir, prefix);
    return {
      audioPath: path.join(dir, `${cacheKey}.${safeFormat}`),
      metaPath: path.join(dir, `${cacheKey}.meta.json`),
    };
  }

  async getCachedEntry(
    cacheKey: string,
    expectedAuthorizationScope: string,
    expectedProvider: string,
  ): Promise<CachedVoiceEntry | null> {
    const prefix = cacheKey.slice(0, 2);
    const metaPath = path.join(this.cacheDir, prefix, `${cacheKey}.meta.json`);
    try {
      const rawMeta = await readFile(metaPath, 'utf8');
      const parsed = JSON.parse(rawMeta) as Partial<CachedVoiceEntry>;
      if (
        parsed.cacheKey !== cacheKey ||
        parsed.authorizationScope !== expectedAuthorizationScope.trim() ||
        parsed.provider !== expectedProvider.trim().toLowerCase() ||
        typeof parsed.audioPath !== 'string' ||
        typeof parsed.sha256 !== 'string' ||
        !isPositiveFinite(parsed.durationMs)
      ) {
        return null;
      }
      const bytes = await readFile(parsed.audioPath);
      if (sha256Hex(bytes) !== parsed.sha256) {
        return null;
      }
      return parsed as CachedVoiceEntry;
    } catch {
      return null;
    }
  }

  private async persistEntry(
    cacheKey: string,
    request: TtsSynthesisRequest,
    provider: TtsProviderAdapter,
    result: TtsProviderResult,
  ): Promise<CachedVoiceEntry> {
    if (!result.audioBytes || result.audioBytes.byteLength === 0) {
      throw new Error('Synthesized audio payload is empty.');
    }
    const format = (result.format || request.format || 'mp3').trim().toLowerCase();
    let durationMs = result.durationMs;
    let sampleRate = result.sampleRate;
    let channels = result.channels;
    try {
      const probed = await this.probeAudio(result.audioBytes, format);
      durationMs = probed.durationMs;
      sampleRate = probed.sampleRate ?? sampleRate;
      channels = probed.channels ?? channels;
    } catch (error) {
      if (!isPositiveFinite(durationMs)) {
        throw error;
      }
    }
    if (!isPositiveFinite(durationMs)) {
      throw new Error('Synthesized audio lacks a valid playable duration.');
    }

    const { audioPath, metaPath } = this.entryPaths(cacheKey, format);
    await mkdir(path.dirname(audioPath), { recursive: true });
    const sha256 = sha256Hex(result.audioBytes);
    const entry: CachedVoiceEntry = {
      cacheKey,
      audioPath,
      sha256,
      format,
      durationMs: Math.round(durationMs),
      ...(sampleRate !== undefined ? { sampleRate } : {}),
      ...(channels !== undefined ? { channels } : {}),
      provider: provider.providerId.trim().toLowerCase(),
      providerVersion: provider.version,
      authorizationScope: request.authorizationScope.trim(),
      createdAt: new Date().toISOString(),
    };

    const tmpAudio = `${audioPath}.${randomUUID()}.tmp`;
    const tmpMeta = `${metaPath}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmpAudio, result.audioBytes);
      await rename(tmpAudio, audioPath);
      await writeFile(tmpMeta, JSON.stringify(entry), 'utf8');
      await rename(tmpMeta, metaPath);
    } catch (error) {
      await rm(tmpAudio, { force: true }).catch(() => undefined);
      await rm(tmpMeta, { force: true }).catch(() => undefined);
      throw error;
    }
    return entry;
  }

  /**
   * Mark a cacheKey as having an external task with unknown outcome (for crash / timeout recovery).
   */
  recordUnknownTask(cacheKey: string, provider: string, taskId: string): void {
    this.unknownTasks.set(cacheKey, {
      taskId,
      provider: provider.trim().toLowerCase(),
      createdAtMs: Date.now(),
    });
  }

  /**
   * Synthesize & preprocess a batch of dialogue lines concurrently:
   * - Reuses verified cache entries (0 external calls).
   * - Merges duplicate spoken lines within the same batch.
   * - Checks unknown prior tasks before issuing a new external call.
   * - Isolates failures per line so retries only synthesize missing/failed lines.
   */
  async synthesizeBatch(
    requests: readonly TtsSynthesisRequest[],
    options: {
      readonly authorizedProviders: readonly string[];
      readonly concurrency?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<IncrementalTtsBatchReport> {
    const startMs = performance.now();
    const authorized = new Set(
      options.authorizedProviders.map((id) => id.trim().toLowerCase()),
    );
    const concurrency = Math.max(
      1,
      Math.min(12, Math.floor(options.concurrency ?? this.defaultConcurrency)),
    );

    const results: IncrementalTtsLineResult[] = new Array(requests.length);
    let reusedCount = 0;
    let synthesizedCount = 0;
    let deduplicatedCount = 0;
    let reconciledCount = 0;
    let unknownCount = 0;
    let failedCount = 0;
    let externalCallCount = 0;

    // Cache availability check per provider once per batch.
    const providerAvailability = new Map<string, boolean>();

    const checkProvider = async (
      providerId: string,
    ): Promise<
      | { readonly ok: true; readonly adapter: TtsProviderAdapter }
      | {
          readonly ok: false;
          readonly code: 'UNAUTHORIZED_PROVIDER' | 'PROVIDER_UNAVAILABLE';
          readonly message: string;
        }
    > => {
      const normalized = providerId.trim().toLowerCase();
      if (!authorized.has(normalized)) {
        return {
          ok: false,
          code: 'UNAUTHORIZED_PROVIDER',
          message: `语音服务 "${providerId}" 未获当前授权，禁止静默切换服务。`,
        };
      }
      const adapter = this.providers.get(normalized);
      if (!adapter) {
        return {
          ok: false,
          code: 'PROVIDER_UNAVAILABLE',
          message: `语音服务 "${providerId}" 未注册或不可用，禁止静默切换服务。`,
        };
      }
      let available = providerAvailability.get(normalized);
      if (available === undefined) {
        available = Boolean(await adapter.isAvailable());
        providerAvailability.set(normalized, available);
      }
      if (!available) {
        return {
          ok: false,
          code: 'PROVIDER_UNAVAILABLE',
          message: `语音服务 "${providerId}" 当前不可用，禁止静默切换服务。`,
        };
      }
      return { ok: true, adapter };
    };

    // Tracks keys newly triggered inside this batch so duplicate lines report 'deduplicated'.
    const batchOwnerIndex = new Map<string, number>();

    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (cursor < requests.length) {
        options.signal?.throwIfAborted();
        const index = cursor;
        cursor += 1;
        const req = requests[index]!;
        const normalizedProvider = req.provider.trim().toLowerCase();
        const adapter = this.providers.get(normalizedProvider);
        const effectiveVersion = req.providerVersion ?? adapter?.version ?? 'default';

        let spokenText: string;
        let cacheKey: string;
        try {
          spokenText = resolveSpokenText(req);
          cacheKey = buildIncrementalVoiceCacheKey({
            ...req,
            providerVersion: effectiveVersion,
          });
        } catch (error) {
          failedCount += 1;
          results[index] = {
            lineId: req.lineId,
            status: 'failed',
            cacheKey: '',
            code: 'SYNTHESIS_FAILED',
            message: error instanceof Error ? error.message : String(error),
          };
          continue;
        }

        // 1. Persistent cache check (strictly scoped by authorizationScope + provider).
        const cached = await this.getCachedEntry(
          cacheKey,
          req.authorizationScope,
          normalizedProvider,
        );
        if (cached) {
          reusedCount += 1;
          results[index] = {
            lineId: req.lineId,
            status: 'reused',
            cacheKey,
            entry: cached,
          };
          continue;
        }

        // 2. Strict authorization & provider availability check (never silently switch provider).
        const gate = await checkProvider(normalizedProvider);
        if (!gate.ok) {
          failedCount += 1;
          results[index] = {
            lineId: req.lineId,
            status: 'failed',
            cacheKey,
            code: gate.code,
            message: gate.message,
          };
          continue;
        }

        // 3. Reconcile any prior unknown-outcome external task before firing a fresh call.
        const priorTaskId = req.previousTaskId ?? this.unknownTasks.get(cacheKey)?.taskId;
        if (priorTaskId && gate.adapter.reconcileTask) {
          try {
            const reconciliation = await gate.adapter.reconcileTask(priorTaskId, options.signal);
            if (reconciliation.state === 'completed') {
              const entry = await this.persistEntry(
                cacheKey,
                req,
                gate.adapter,
                reconciliation.result,
              );
              this.unknownTasks.delete(cacheKey);
              reconciledCount += 1;
              results[index] = {
                lineId: req.lineId,
                status: 'reconciled',
                cacheKey,
                entry,
              };
              continue;
            }
            if (reconciliation.state === 'pending') {
              unknownCount += 1;
              results[index] = {
                lineId: req.lineId,
                status: 'unknown',
                cacheKey,
                taskId: priorTaskId,
                message: `原合成任务 ${priorTaskId} 仍在进行中，未重复提交。`,
              };
              continue;
            }
            // Confirmed failed -> clear unknown marker and proceed to synthesize.
            this.unknownTasks.delete(cacheKey);
          } catch (error) {
            unknownCount += 1;
            results[index] = {
              lineId: req.lineId,
              status: 'unknown',
              cacheKey,
              taskId: priorTaskId,
              message: error instanceof Error ? error.message : String(error),
            };
            continue;
          }
        }

        // 4. Deduplicate identical concurrent synthesis requests.
        const existingPromise = this.inFlight.get(cacheKey);
        if (existingPromise) {
          try {
            const entry = await existingPromise;
            deduplicatedCount += 1;
            results[index] = {
              lineId: req.lineId,
              status: 'deduplicated',
              cacheKey,
              entry,
            };
          } catch (error) {
            failedCount += 1;
            results[index] = {
              lineId: req.lineId,
              status: 'failed',
              cacheKey,
              code: 'SYNTHESIS_FAILED',
              message: error instanceof Error ? error.message : String(error),
            };
          }
          continue;
        }

        // 5. Launch new external synthesis & register in-flight promise synchronously.
        const format = (req.format ?? 'mp3').trim().toLowerCase();
        batchOwnerIndex.set(cacheKey, index);
        externalCallCount += 1;

        const synthPromise = (async (): Promise<CachedVoiceEntry> => {
          const synthResult = await gate.adapter.synthesize(
            {
              spokenText,
              voiceId: req.voiceId,
              ...(req.style !== undefined ? { style: req.style } : {}),
              ...(req.rate !== undefined ? { rate: req.rate } : {}),
              ...(req.pitch !== undefined ? { pitch: req.pitch } : {}),
              format,
              authorizationScope: req.authorizationScope.trim(),
              cacheKey,
              ...(req.voiceContext !== undefined ? { voiceContext: req.voiceContext } : {}),
            },
            options.signal,
          );
          return this.persistEntry(cacheKey, req, gate.adapter, synthResult);
        })();

        this.inFlight.set(cacheKey, synthPromise);
        try {
          const entry = await synthPromise;
          synthesizedCount += 1;
          results[index] = {
            lineId: req.lineId,
            status: 'synthesized',
            cacheKey,
            entry,
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          // If the provider attached an external taskId on an ambiguous error, retain it for reconciliation.
          const unknownTaskId =
            error && typeof error === 'object' && 'unknownTaskId' in error
              ? String((error as { unknownTaskId?: unknown }).unknownTaskId ?? '')
              : '';
          if (unknownTaskId) {
            this.recordUnknownTask(cacheKey, normalizedProvider, unknownTaskId);
            unknownCount += 1;
            results[index] = {
              lineId: req.lineId,
              status: 'unknown',
              cacheKey,
              taskId: unknownTaskId,
              message,
            };
          } else {
            failedCount += 1;
            results[index] = {
              lineId: req.lineId,
              status: 'failed',
              cacheKey,
              code: message.includes('playable audio duration') ? 'INVALID_AUDIO' : 'SYNTHESIS_FAILED',
              message,
            };
          }
        } finally {
          if (this.inFlight.get(cacheKey) === synthPromise) {
            this.inFlight.delete(cacheKey);
          }
        }
      }
    };

    const workerCount = Math.min(concurrency, Math.max(1, requests.length));
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    // Ensure owner tracking didn't go unused (reserved for diagnostics).
    void batchOwnerIndex;

    return {
      results,
      totalLines: requests.length,
      reusedCount,
      synthesizedCount,
      deduplicatedCount,
      reconciledCount,
      unknownCount,
      failedCount,
      externalCallCount,
      elapsedMs: Math.round((performance.now() - startMs) * 100) / 100,
    };
  }

  /** Helper for cache disk accounting (#2710 integration). */
  async getCachedFileSizeBytes(entry: CachedVoiceEntry): Promise<number> {
    const info = await stat(entry.audioPath).catch(() => null);
    return info?.isFile() ? info.size : 0;
  }
}
