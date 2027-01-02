import { createHash, randomUUID } from 'node:crypto';
import { probeWavBytes } from './audio-inprocess-mixer';
import { lstat, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  buildIncrementalVoiceCacheKey,
  resolveSpokenText,
  type IncrementalVoiceKeyInput,
} from '../../domain/services/incrementalVoicePolicy';
import { probeMp3Bytes } from './mp3-header';
import { cacheDirectory } from './cache-owned-directory';
import type { ProductionCacheManager } from './ProductionCacheManager';
import type { EpisodeSheet } from '../../shared/episode-production';
import { release } from 'node:os';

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
      readonly analysisStatus?: 'failed' | 'analyzed';
      readonly analysis?: unknown;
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
        | 'UNAUTHORIZED_SCOPE'
        | 'UNAUTHORIZED_PROVIDER'
        | 'PROVIDER_UNAVAILABLE'
        | 'SYNTHESIS_FAILED'
        | 'INVALID_AUDIO';
      readonly message: string;
    };

export interface IncrementalTtsBatchReport {
  readonly analysisFailedCount: number;
  readonly timing: { synthesisWaitMs: number; analysisMs: number; auditionReadyMs: number };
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

class InvalidVoiceAudio extends Error {}

function completeWave(bytes: Buffer) {
  try { return bytes.readUInt32LE(4) + 8 === bytes.length && probeWavBytes(bytes).frameCount > 0; }
  catch { return false; }
}

type KeyExecutionOutcome =
  | { readonly kind: 'ok'; readonly origin: 'reused' | 'synthesized' | 'reconciled'; readonly entry: CachedVoiceEntry }
  | { readonly kind: 'unknown'; readonly taskId: string; readonly message: string }
  | {
      readonly kind: 'failed';
      readonly code: 'UNAUTHORIZED_PROVIDER' | 'PROVIDER_UNAVAILABLE' | 'SYNTHESIS_FAILED' | 'INVALID_AUDIO';
      readonly message: string;
    };

const VALID_CACHE_KEY = /^[0-9a-f]{64}$/u;

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function isStrictlyInside(candidate: string, parent: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(candidate));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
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
 * - Enforces provider authorization BEFORE any cache lookup or external synthesis.
 * - Reuses verified cached recordings by (text, voice, style, params, provider, authorizationScope)
 *   with strict cache-directory containment and SHA-256 verification.
 * - Synchronously coalesces identical concurrent requests (1 external call, N waiters with parity).
 * - Never fires duplicate external synthesis when a prior task's outcome is unknown.
 * - Runs bounded concurrent synthesis & in-process MP3 probing with per-line failure isolation.
 */
const isDevelopmentProvider = (name: string) =>
  /(?:^|[\\/])edge-tts-single-line(?:\.cjs)?$/iu.test(name.trim());

export class IncrementalTtsService {
  /** Keep the batch-only local adapter in a single process; cache only its scoped WAV results. */
  static async renderWindowsBatch(sheet: Pick<EpisodeSheet, 'name' | 'voice'> & {
    shots: Pick<EpisodeSheet['shots'][number], 'speaker' | 'text' | 'spokenText' | 'voice' | 'thought'>[];
  }, directory: string, cache: ProductionCacheManager | undefined,
    scope: string, assertAccess: () => void,
    render: (lines: Array<{ text: string; rate: number; pitch: number }>,
      accept: (index: number, wave: Buffer) => Promise<void>) => Promise<void>, owner = sheet.name,
    publish?: (file: string, wave: Buffer, inputIndices: number[]) => Promise<void>) {
    const version = 'sapi-zh-v1-' + release();
    const ordinals = new Map<string, number>();
    const lines: Array<{ text: string; rate: number; pitch: number }> = [];
    const requestOrdinals = sheet.shots.map(row => {
      const text = row.spokenText ?? row.text;
      const key = buildIncrementalVoiceCacheKey({ roleKey: row.speaker, spokenText: text,
        voiceId: sheet.voice, provider: 'windows-sapi', providerVersion: version, authorizationScope: scope,
        format: 'wav', ...row.voice, ...(row.thought && { voiceContext: 'thought' as const }) });
      let ordinal = ordinals.get(key);
      if (ordinal === undefined) {
        ordinal = lines.length;
        ordinals.set(key, ordinal);
        lines.push({ text, ...row.voice });
      }
      return ordinal;
    });
    const inputIndices = lines.map(() => [] as number[]);
    requestOrdinals.forEach((ordinal, input) => inputIndices[ordinal]!.push(input));
    const files: string[] = [];
    const missing: number[] = [];
    const completed = new Set<number>();
    const descriptor = (key: string) => ({ key: 'sapi:' + key, category: 'tts-audio' as const,
      dependencyHash: key, authorizationScope: scope, pipelineVersion: version, deliverySpecHash: 'zh-CN/wav',
      projectId: owner, extension: 'wav' });
    for (const [key, index] of ordinals) {
      assertAccess();
      const cached = await cache?.get(descriptor(key)).catch(() => undefined);
      if (cached?.hit && completeWave(cached.bytes)) {
        assertAccess();
        files[index] = path.join(directory, 'reused-' + index + '.wav');
        if (publish) await publish(files[index]!, cached.bytes, inputIndices[index]!);
        else await writeFile(files[index]!, cached.bytes, { flag: 'wx' });
        completed.add(index);
      } else {
        files[index] = path.join(directory, missing.length + '.wav');
        missing.push(index);
      }
    }
    assertAccess();
    // The adapter publishes a .wav only after it closed the complete recording.
    // Keep those successes even if a later line in the same process failed.
    let failed: { error: unknown } | undefined;
    if (missing.length) {
      const keys = [...ordinals.keys()];
      try {
        await render(missing.map(i => lines[i]!), async (position, wave) => {
          assertAccess();
          const index = missing[position];
          if (!publish || index === undefined || completed.has(index) || wave.length > 32 * 1024 * 1024 || !completeWave(wave)) return;
          await publish(files[index]!, wave, inputIndices[index]!);
          completed.add(index);
          assertAccess();
          await cache?.put(descriptor(keys[index]!), wave).catch(() => undefined);
        });
      }
      catch (error) { failed = { error }; }
    }
    if (cache && !publish) {
      for (const [key, index] of ordinals) {
        if (!missing.includes(index)) continue;
        assertAccess();
        const file = files[index]!;
        const info = await lstat(file).catch(() => undefined);
        if (!info?.isFile() || info.size > 32 * 1024 * 1024) continue;
        const audio = await readFile(file).catch(() => undefined);
        if (audio && completeWave(audio)) {
          await cache.put(descriptor(key), audio).catch(() => undefined);
        }
      }
    }
    if (failed) throw failed.error;
    return { requestOrdinals, requestCount: missing.length, completed, recordings: requestOrdinals.map(i => files[i]!) };
  }

  private readonly analyses = new Map<string, unknown>();
  private readonly cacheDir: string;
  private readonly providers = new Map<string, TtsProviderAdapter>();
  private readonly inFlight = new Map<string, Promise<KeyExecutionOutcome>>();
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
    if (isDevelopmentProvider(adapter.providerId)) throw new Error('Dev-only script cannot be a packaged speech provider.');
    this.providers.set(adapter.providerId.trim().toLowerCase(), adapter);
  }

  private entryPaths(cacheKey: string, format: string): { audioPath: string; metaPath: string } {
    if (!VALID_CACHE_KEY.test(cacheKey)) {
      throw new Error('Invalid incremental TTS cache key.');
    }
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
    if (!VALID_CACHE_KEY.test(cacheKey)) {
      return null;
    }
    const prefix = cacheKey.slice(0, 2);
    const metaPath = path.join(this.cacheDir, prefix, `${cacheKey}.meta.json`);
    if (!isStrictlyInside(metaPath, this.cacheDir)) {
      return null;
    }
    try {
      if (!await cacheDirectory(this.cacheDir, path.dirname(metaPath))) return null;
      const metaStat = await lstat(metaPath);
      if (!metaStat.isFile() || metaStat.isSymbolicLink() || metaStat.size > 8192) {
        return null;
      }
      const rawMeta = await readFile(metaPath, 'utf8');
      const parsed = JSON.parse(rawMeta) as Partial<CachedVoiceEntry>;
      if (
        parsed.cacheKey !== cacheKey ||
        parsed.authorizationScope !== expectedAuthorizationScope.trim() ||
        parsed.provider !== expectedProvider.trim().toLowerCase() ||
        typeof parsed.format !== 'string' ||
        typeof parsed.sha256 !== 'string' ||
        !VALID_CACHE_KEY.test(parsed.sha256) ||
        !isPositiveFinite(parsed.durationMs)
      ) {
        return null;
      }
      // Never trust arbitrary absolute audioPath from disk metadata; derive strictly inside cacheDir.
      const expectedPaths = this.entryPaths(cacheKey, parsed.format);
      if (!isStrictlyInside(expectedPaths.audioPath, this.cacheDir)) {
        return null;
      }
      const audioStat = await lstat(expectedPaths.audioPath);
      if (!audioStat.isFile() || audioStat.isSymbolicLink()) {
        return null;
      }
      const bytes = await readFile(expectedPaths.audioPath);
      if (sha256Hex(bytes) !== parsed.sha256) {
        return null;
      }
      return {
        ...(parsed as CachedVoiceEntry),
        audioPath: expectedPaths.audioPath,
      };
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
      throw new InvalidVoiceAudio('Synthesized audio payload is empty.');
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
        if ((error as Error)?.name === 'AbortError') throw error;
        throw new InvalidVoiceAudio('Synthesized audio could not be decoded.', { cause: error });
      }
    }
    if (!isPositiveFinite(durationMs)) {
      throw new InvalidVoiceAudio('Synthesized audio lacks a valid playable duration.');
    }

    const { audioPath, metaPath } = this.entryPaths(cacheKey, format);
    if (!await cacheDirectory(this.cacheDir, path.dirname(audioPath), true)) throw Error('Invalid voice cache directory');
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
  async recordUnknownTask(cacheKey: string, provider: string, taskId: string): Promise<void> {
    const file = this.pendingPath(cacheKey);
    const marker = { taskId, provider: provider.trim().toLowerCase(), createdAtMs: Date.now() };
    this.unknownTasks.set(cacheKey, marker);
    if (!await cacheDirectory(this.cacheDir, path.dirname(file), true)) throw Error('Invalid voice receipt directory');
    const tmp = file + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(tmp, JSON.stringify(marker), { flag: 'wx' });
      await rename(tmp, file);
    } finally {
      await rm(tmp, { force: true }).catch(() => undefined);
    }
  }

  private pendingPath(key: string) {
    return this.entryPaths(key, 'mp3').metaPath + '.pending';
  }

  private async priorTask(key: string, provider: string): Promise<string | undefined> {
    const known = this.unknownTasks.get(key);
    if (known) return known.taskId;
    const file = this.pendingPath(key);
    if (!await cacheDirectory(this.cacheDir, path.dirname(file), true)) throw Error('Invalid voice receipt directory');
    const info = await lstat(file).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!info) return;
    if (!info.isFile() || info.size > 8192) throw Error('Invalid voice receipt');
    const receipt: Partial<PendingUnknownTask> = JSON.parse(await readFile(file, 'utf8'));
    if (receipt.provider !== provider || typeof receipt.taskId !== 'string' || !receipt.taskId) {
      throw Error('Invalid voice receipt');
    }
    return receipt.taskId;
  }

  private async clearTask(key: string) {
    const file = this.pendingPath(key);
    if (!await cacheDirectory(this.cacheDir, path.dirname(file))) throw Error('Invalid voice receipt directory');
    await rm(file, { force: true });
    this.unknownTasks.delete(key);
  }

  /**
   * Synthesize & preprocess a batch of dialogue lines concurrently:
   * - Enforces authorization BEFORE reading cache or calling external providers.
   * - Synchronously coalesces identical concurrent synthesis requests (0 dedup races).
   * - Never fires duplicate synthesis when a prior external task has unknown outcome.
   * - Isolates failures per line so retries only synthesize missing/failed lines.
   */
  async synthesizeBatch(
    requests: readonly TtsSynthesisRequest[],
    options: {
      readonly authorizedProviders: readonly string[];
      readonly authorizedScopes?: readonly string[];
      readonly analysisVersion?: string;
      readonly analyzeEntry?: (entry: CachedVoiceEntry, request: TtsSynthesisRequest) => Promise<unknown>;
      readonly concurrency?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<IncrementalTtsBatchReport> {
    const startMs = performance.now();
    const scopes = options.authorizedScopes && new Set(options.authorizedScopes.map(scope => scope.trim()));
    let synthesisWaitMs = 0, activeSynthesis = 0, firstStart = 0;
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

    // Cache availability check per provider once per batch (deduped across workers).
    const providerAvailability = new Map<string, Promise<boolean>>();

    const resolveAuthorizedProvider = async (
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
      let availPromise = providerAvailability.get(normalized);
      if (!availPromise) {
        availPromise = Promise.resolve(adapter.isAvailable()).then(Boolean);
        providerAvailability.set(normalized, availPromise);
      }
      const available = await availPromise;
      if (!available) {
        return {
          ok: false,
          code: 'PROVIDER_UNAVAILABLE',
          message: `语音服务 "${providerId}" 当前不可用，禁止静默切换服务。`,
        };
      }
      return { ok: true, adapter };
    };

    // A duplicate appearing later in this batch can own the only recovery token.
    const previousTasks = new Map<string, string>();
    for (const req of requests) {
      if (!req.previousTaskId) continue;
      const provider = req.provider.trim().toLowerCase();
      if (!authorized.has(provider)) continue;
      try {
        const key = buildIncrementalVoiceCacheKey({ ...req,
          providerVersion: req.providerVersion ?? this.providers.get(provider)?.version ?? 'default' });
        previousTasks.set(key, req.previousTaskId);
      } catch { /* The per-line worker reports invalid inputs. */ }
    }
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

        // Strict authorization check BEFORE any cache lookup or in-flight join!
        if (scopes && !scopes.has(req.authorizationScope.trim())) {
          failedCount++;
          results[index] = { lineId: req.lineId, status: 'failed', cacheKey, code: 'UNAUTHORIZED_SCOPE',
            message: '该录音未获当前用途授权。' };
          continue;
        }
        if (!authorized.has(normalizedProvider) || isDevelopmentProvider(normalizedProvider)) {
          failedCount += 1;
          results[index] = {
            lineId: req.lineId,
            status: 'failed',
            cacheKey,
            code: 'UNAUTHORIZED_PROVIDER',
            message: `语音服务 "${req.provider}" 未获当前授权，禁止静默切换服务。`,
          };
          continue;
        }

        // Synchronously join or register the per-key in-flight execution BEFORE any await!
        const existingPromise = this.inFlight.get(cacheKey);
        if (existingPromise) {
          const outcome = await existingPromise;
          options.signal?.throwIfAborted();
          if (outcome.kind === 'ok') {
            if (outcome.origin === 'reused') {
              reusedCount += 1;
              results[index] = { lineId: req.lineId, status: 'reused', cacheKey, entry: outcome.entry };
            } else {
              deduplicatedCount += 1;
              results[index] = { lineId: req.lineId, status: 'deduplicated', cacheKey, entry: outcome.entry };
            }
          } else if (outcome.kind === 'unknown') {
            unknownCount += 1;
            results[index] = {
              lineId: req.lineId,
              status: 'unknown',
              cacheKey,
              taskId: outcome.taskId,
              message: outcome.message,
            };
          } else {
            failedCount += 1;
            results[index] = {
              lineId: req.lineId,
              status: 'failed',
              cacheKey,
              code: outcome.code,
              message: outcome.message,
            };
          }
          continue;
        }

        // Leader execution for this cacheKey (registered synchronously before awaiting anything).
        const leaderPromise: Promise<KeyExecutionOutcome> = (async (): Promise<KeyExecutionOutcome> => {
          // 1. Verified persistent cache check (strictly scoped by authorizationScope + provider).
          const cached = await this.getCachedEntry(
            cacheKey,
            req.authorizationScope,
            normalizedProvider,
          );
          options.signal?.throwIfAborted();
          if (cached) {
            return { kind: 'ok', origin: 'reused', entry: cached };
          }

          // 2. Provider availability gate.
          const gate = await resolveAuthorizedProvider(normalizedProvider);
          options.signal?.throwIfAborted();
          if (!gate.ok) {
            return { kind: 'failed', code: gate.code, message: gate.message };
          }

          // 3. Reconcile any prior unknown-outcome external task BEFORE firing a fresh synthesis call.
          const priorTaskId = (await this.priorTask(cacheKey, normalizedProvider)) ?? previousTasks.get(cacheKey);
          options.signal?.throwIfAborted();
          if (priorTaskId) {
            if (previousTasks.has(cacheKey)) await this.recordUnknownTask(cacheKey, normalizedProvider, priorTaskId);
            if (!gate.adapter.reconcileTask) {
              // Never duplicate an unknown external call when reconciliation is unsupported!

              return {
                kind: 'unknown',
                taskId: priorTaskId,
                message: `原合成任务 ${priorTaskId} 状态未知且当前服务不支持查询核对，未重复提交。`,
              };
            }
            try {
              const reconciliation = await gate.adapter.reconcileTask(priorTaskId, options.signal);
              options.signal?.throwIfAborted();
              if (reconciliation.state === 'completed') {
                const entry = await this.persistEntry(
                  cacheKey,
                  req,
                  gate.adapter,
                  reconciliation.result,
                );
                await this.clearTask(cacheKey);
                return { kind: 'ok', origin: 'reconciled', entry };
              }
              if (reconciliation.state === 'pending') {
                return {
                  kind: 'unknown',
                  taskId: priorTaskId,
                  message: `原合成任务 ${priorTaskId} 仍在进行中，未重复提交。`,
                };
              }
              // Confirmed failed -> clear unknown marker and proceed to synthesize.
              await this.clearTask(cacheKey);
            } catch (error) {
              if (options.signal?.aborted || (error as Error)?.name === 'AbortError') throw error;
              return {
                kind: 'unknown',
                taskId: priorTaskId,
                message: error instanceof Error ? error.message : String(error),
              };
            }
          }

          // 4. Execute external synthesis and persist verified cache entry.
          const format = (req.format ?? 'mp3').trim().toLowerCase();
          externalCallCount += 1;
          try {
            if (activeSynthesis++ === 0) firstStart = performance.now();
            const synthResult = await Promise.resolve().then(() => gate.adapter.synthesize(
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
            )).finally(() => { if (--activeSynthesis === 0) synthesisWaitMs += performance.now() - firstStart; });
            if (synthResult.externalTaskId) {
              await this.recordUnknownTask(cacheKey, normalizedProvider, synthResult.externalTaskId);
            }
            options.signal?.throwIfAborted();
            const entry = await this.persistEntry(cacheKey, req, gate.adapter, synthResult);
            if (synthResult.externalTaskId) await this.clearTask(cacheKey);
            return { kind: 'ok', origin: 'synthesized', entry };
          } catch (error) {

            const message = error instanceof Error ? error.message : String(error);
            const unknownTaskId =
              error && typeof error === 'object' && 'unknownTaskId' in error
                ? String((error as { unknownTaskId?: unknown }).unknownTaskId ?? '')
                : '';
            if (unknownTaskId) {
              await this.recordUnknownTask(cacheKey, normalizedProvider, unknownTaskId);
              if (options.signal?.aborted || (error as Error)?.name === 'AbortError') throw error;
              return { kind: 'unknown', taskId: unknownTaskId, message };
            }
            if (options.signal?.aborted || (error as Error)?.name === 'AbortError') throw error;
            return {
              kind: 'failed',
              code: error instanceof InvalidVoiceAudio ? 'INVALID_AUDIO' : 'SYNTHESIS_FAILED',
              message,
            };
          }
        })().catch((error: unknown): KeyExecutionOutcome => {
          if (options.signal?.aborted || (error as Error)?.name === 'AbortError') throw error;
          return { kind: 'failed', code: 'SYNTHESIS_FAILED', message: '配音回执不可用，未重复提交。' };
        });
        this.inFlight.set(cacheKey, leaderPromise);
        try {
          const outcome = await leaderPromise;
          options.signal?.throwIfAborted();
          if (outcome.kind === 'ok') {
            if (outcome.origin === 'reused') {
              reusedCount += 1;
              results[index] = { lineId: req.lineId, status: 'reused', cacheKey, entry: outcome.entry };
            } else if (outcome.origin === 'reconciled') {
              reconciledCount += 1;
              results[index] = { lineId: req.lineId, status: 'reconciled', cacheKey, entry: outcome.entry };
            } else {
              synthesizedCount += 1;
              results[index] = { lineId: req.lineId, status: 'synthesized', cacheKey, entry: outcome.entry };
            }
          } else if (outcome.kind === 'unknown') {
            unknownCount += 1;
            results[index] = {
              lineId: req.lineId,
              status: 'unknown',
              cacheKey,
              taskId: outcome.taskId,
              message: outcome.message,
            };
          } else {
            failedCount += 1;
            results[index] = {
              lineId: req.lineId,
              status: 'failed',
              cacheKey,
              code: outcome.code,
              message: outcome.message,
            };
          }
        } finally {
          if (this.inFlight.get(cacheKey) === leaderPromise) {
            this.inFlight.delete(cacheKey);
          }
        }
      }
    };

    const workerCount = Math.min(concurrency, Math.max(1, requests.length));
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    const ready = performance.now();
    let analysisFailedCount = 0;
    if (options.analyzeEntry) {
      for (const [index, row] of results.entries()) {
        options.signal?.throwIfAborted();
        if (!('entry' in row)) continue;
        try {
          const key = options.analysisVersion && JSON.stringify([options.analysisVersion, row.cacheKey, row.entry.sha256, row.lineId]);
          const analysis = key && this.analyses.has(key) ? this.analyses.get(key)
            : await options.analyzeEntry(row.entry, requests[index]!);
          if (key && analysis !== undefined && analysis !== null) {
            this.analyses.set(key, analysis);
            if (this.analyses.size > 512) this.analyses.delete(this.analyses.keys().next().value!);
          }
          results[index] = { ...row, analysis, analysisStatus: 'analyzed' };
        } catch (error) {
          if (options.signal?.aborted || (error as Error)?.name === 'AbortError') throw error;
          analysisFailedCount++;
          results[index] = { ...row, analysisStatus: 'failed' };
        }
      }
    }
    return {
      analysisFailedCount,
      timing: { synthesisWaitMs, analysisMs: performance.now() - ready, auditionReadyMs: ready - startMs },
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
    if (!VALID_CACHE_KEY.test(entry.cacheKey)) return 0;
    const { audioPath } = this.entryPaths(entry.cacheKey, entry.format);
    if (entry.audioPath !== audioPath || !await cacheDirectory(this.cacheDir, path.dirname(audioPath))) return 0;
    const info = await lstat(audioPath).catch(() => null);
    return info?.isFile() ? info.size : 0;
  }
}
