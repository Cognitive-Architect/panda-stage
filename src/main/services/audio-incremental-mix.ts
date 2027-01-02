import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { ExportAudioMixPlan } from '../../shared/audio-mix-types';
import {
  decodeWavToStereoFloat32,
  evaluateEnvelopeGain,
  probeWavBytes,
  type MixedStereoPcm,
} from './audio-inprocess-mixer';
import {
  dialogueAnalysisCacheKey,
  dialogueEnergy,
  type DialogueEnergySample,
  type DialogueEnergySliceOptions,
} from './analyze-mouth-pose-pcm';
import { analyzeWavDialogueEnergy } from './wav-audio-analysis';

type ExportAudioMixPlanClip = ExportAudioMixPlan['clips'][number];

const normalClipKey = (base: string, pitch: boolean) => `${base}@r=1@p=${pitch ? 1 : 0}`;
const TARGET_SAMPLE_RATE = 48_000 as const;
const DEFAULT_WINDOW_MS = 10_000;
const DEFAULT_MAX_CLIP_CACHE_BYTES = 128 * 1024 * 1024;
const DEFAULT_MAX_WINDOW_CACHE_BYTES = 128 * 1024 * 1024;

export interface DecodedStereoClip {
  readonly sampleRate: 48_000;
  readonly frameCount: number;
  readonly stereo: Float32Array;
}

export interface IncrementalAudioMixStats {
  readonly totalWindows: number;
  readonly reusedWindows: number;
  readonly recomputedWindows: number;
  readonly decodedCacheHits: number;
  readonly decodedCacheMisses: number;
}

export interface IncrementalAudioMixResult extends MixedStereoPcm {
  readonly stats: IncrementalAudioMixStats;
}

export interface AudioMixImpact {
  readonly kind: 'unchanged' | 'volume-only' | 'equal-duration-replace' | 'duration-extended' | 'duration-shortened';
  readonly totalWindows: number;
  readonly unchangedWindowCount: number;
  readonly affectedWindowIndices: readonly number[];
  readonly affectedStartMs: number | null;
  readonly affectedEndMs: number | null;
  readonly hasBgmOverlap: boolean;
}

export interface AudioDecodeOptions {
  readonly playbackRate: number;
  readonly preservePitch: boolean;
  readonly sourceOffsetMs?: number;
  readonly sourceDurationMs?: number;
  readonly reverse?: boolean;
}

export type NonWavAudioDecoder = (
  sourcePath: string,
  options: AudioDecodeOptions,
  signal?: AbortSignal,
) => Promise<DecodedStereoClip | null>;

export interface PersistentAudioClipStore {
  get(key: string, isPreview?: boolean): Promise<DecodedStereoClip | null>;
  set(key: string, clip: DecodedStereoClip, isPreview?: boolean): Promise<void>;
}

export interface IncrementalAudioMixCacheOptions {
  readonly windowMs?: number;
  readonly maxClipCacheBytes?: number;
  readonly maxWindowCacheBytes?: number;
  readonly allowInProcessWav?: boolean;
  readonly decodeNonWavToStereo48k?: NonWavAudioDecoder;
  readonly persistentClips?: PersistentAudioClipStore;
}

export interface DialogueVoiceAnalysisOptions extends DialogueEnergySliceOptions {
  readonly durationMs?: number;
}

export interface DialogueVoiceAnalysis {
  readonly sampleRate: number;
  readonly durationMs: number;
  readonly levels: DialogueEnergySample[];
  readonly source: 'wav-native' | 'decoded-48k' | 'cache';
  /** Present only when a 48 kHz stereo clip was decoded on the compatible path. */
  readonly clip?: DecodedStereoClip;
}

export interface MixPlanIncrementallyOptions {
  readonly localWindows?: boolean;
  readonly isPreview?: boolean;
  /** Optional content-hash map keyed by `clip.sourcePath` (e.g., frozen SHA-256). */
  readonly contentKeys?: ReadonlyMap<string, string>;
  readonly batch?: {
    accepts(sourcePath: string): boolean;
    decode(sourcePaths: string[], signal: AbortSignal): Promise<DecodedStereoClip[] | null>;
  };
  readonly preservePitchDefault?: boolean;
  readonly signal?: AbortSignal;
}

function sha256Json(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function mixDurationOf(plan: ExportAudioMixPlan): number {
  return plan.preserveSilentTail
    ? plan.durationMs
    : plan.clips.reduce((latest, clip) => Math.max(latest, clip.endMs), 0);
}

function clipGainEnvelopeToWindow(
  points: ReadonlyArray<{ readonly timeMs: number; readonly gain: number }> | undefined,
  clipStartMs: number,
  windowStartMs: number,
  windowEndMs: number,
): ReadonlyArray<readonly [number, number]> | null {
  if (!points || points.length === 0) return null;
  if (points.length === 1) return [[0, points[0]!.gain]];
  const localStart = Math.max(0, windowStartMs - clipStartMs);
  const localEnd = Math.max(localStart, windowEndMs - clipStartMs);
  const out: Array<readonly [number, number]> = [
    [localStart, evaluateEnvelopeGain(points, localStart)],
  ];
  for (const pt of points) {
    if (pt.timeMs > localStart && pt.timeMs < localEnd) {
      out.push([pt.timeMs, pt.gain]);
    }
  }
  out.push([localEnd, evaluateEnvelopeGain(points, localEnd)]);
  return out;
}

function windowClipDescriptor(
  clip: ExportAudioMixPlanClip,
  contentKey: string,
  windowStartMs: number,
  windowEndMs: number,
  preservePitchDefault: boolean,
) {
  const rate = clip.playbackRate ?? 1;
  const clampedEndMs = Math.min(clip.endMs, windowEndMs);
  const reverse = Boolean(clip.reverse);
  // For non-reversed clips, extending endMs or sourceEndMs strictly past windowEndMs
  // does not alter any sample inside [windowStartMs, windowEndMs].
  const windowSrcNeededMs = clip.sourceOffsetMs + (clampedEndMs - clip.startMs) * rate;
  const effectiveSourceEndMs = reverse
    ? (clip.sourceEndMs ?? clip.sourceOffsetMs + (clip.endMs - clip.startMs) * rate)
    : clip.sourceEndMs !== undefined && clip.sourceEndMs < windowSrcNeededMs
      ? clip.sourceEndMs
      : null;
  return [
    contentKey,
    clip.startMs - windowStartMs,
    clampedEndMs - windowStartMs,
    clip.sourceOffsetMs,
    effectiveSourceEndMs,
    ...(rate !== 1 ? [clip.sourceEndMs ?? (clip.endMs - clip.startMs) * rate + clip.sourceOffsetMs] : []),
    clip.volume,
    clipGainEnvelopeToWindow(clip.gainEnvelope, clip.startMs, windowStartMs, clampedEndMs),
    rate,
    clip.preservePitch ?? preservePitchDefault,
    reverse,
  ];
}

function buildWindowHash(
  plan: ExportAudioMixPlan,
  windowStartMs: number,
  windowEndMs: number,
  contentKeys?: ReadonlyMap<string, string>,
  preservePitchDefault = false,
): string {
  const overlapping = plan.clips
    .filter((c) => c.endMs > windowStartMs && c.startMs < windowEndMs)
    .map((c) =>
      windowClipDescriptor(
        c,
        contentKeys?.get(c.sourcePath) ?? c.sourcePath,
        windowStartMs,
        windowEndMs,
        preservePitchDefault,
      ),
    );
  return sha256Json(['audio-win-v1', windowEndMs - windowStartMs, overlapping]);
}

/**
 * Analyze which fixed audio mix windows are affected between two ExportAudioMixPlans,
 * distinguishing unchanged, volume-only, equal-duration replacement, and duration shifts.
 */
export function analyzeAudioMixImpact(
  previousPlan: ExportAudioMixPlan,
  nextPlan: ExportAudioMixPlan,
  windowMs = DEFAULT_WINDOW_MS,
  previousContentKeys?: ReadonlyMap<string, string>,
  nextContentKeys?: ReadonlyMap<string, string>,
): AudioMixImpact {
  const resolvedNextKeys = nextContentKeys ?? previousContentKeys;
  const prevDur = mixDurationOf(previousPlan);
  const nextDur = mixDurationOf(nextPlan);
  const totalWindows = Math.max(1, Math.ceil(nextDur / windowMs));
  const affectedWindowIndices: number[] = [];
  for (let w = 0; w < totalWindows; w++) {
    const startMs = w * windowMs;
    const prevEndMs = Math.min(prevDur, startMs + windowMs);
    const nextEndMs = Math.min(nextDur, startMs + windowMs);
    if (prevEndMs !== nextEndMs) {
      affectedWindowIndices.push(w);
      continue;
    }
    const prevKey = buildWindowHash(previousPlan, startMs, prevEndMs, previousContentKeys);
    const nextKey = buildWindowHash(nextPlan, startMs, nextEndMs, resolvedNextKeys);
    if (prevKey !== nextKey) affectedWindowIndices.push(w);
  }
  const unchangedWindowCount = totalWindows - affectedWindowIndices.length;
  const affectedStartMs = affectedWindowIndices.length > 0 ? affectedWindowIndices[0]! * windowMs : null;
  const affectedEndMs = affectedWindowIndices.length > 0
    ? Math.min(nextDur, (affectedWindowIndices[affectedWindowIndices.length - 1]! + 1) * windowMs)
    : null;
  const hasBgmOverlap = affectedStartMs !== null && affectedEndMs !== null && nextPlan.clips.some(
    (c) => c.role === 'bgm' && c.endMs > affectedStartMs && c.startMs < affectedEndMs,
  );

  let kind: AudioMixImpact['kind'];
  if (affectedWindowIndices.length === 0 && prevDur === nextDur) {
    kind = 'unchanged';
  } else if (nextDur > prevDur) {
    kind = 'duration-extended';
  } else if (nextDur < prevDur) {
    kind = 'duration-shortened';
  } else {
    const sameSourcesAndTiming =
      previousPlan.clips.length === nextPlan.clips.length &&
      previousPlan.clips.every((p, i) => {
        const n = nextPlan.clips[i]!;
        return (
          (previousContentKeys?.get(p.sourcePath) ?? p.sourcePath) ===
            (resolvedNextKeys?.get(n.sourcePath) ?? n.sourcePath) &&
          p.startMs === n.startMs &&
          p.endMs === n.endMs &&
          p.sourceOffsetMs === n.sourceOffsetMs &&
          p.sourceEndMs === n.sourceEndMs &&
          (p.playbackRate ?? 1) === (n.playbackRate ?? 1) &&
          Boolean(p.preservePitch) === Boolean(n.preservePitch) &&
          Boolean(p.reverse) === Boolean(n.reverse)
        );
      });
    kind = sameSourcesAndTiming ? 'volume-only' : 'equal-duration-replace';
  }

  return {
    kind,
    totalWindows,
    unchangedWindowCount,
    affectedWindowIndices,
    affectedStartMs,
    affectedEndMs,
    hasBgmOverlap,
  };
}

// A connected group must keep all overlaps in the original authoring order.
// A gap needs no samples: the destination is already silent. Keep fixed windows
// on very dense mixes to bound the number of clip-list scans.
function planMixRanges(plan: ExportAudioMixPlan, duration: number, width: number, local: boolean) {
  const ranges: { startMs: number; endMs: number }[] = [];
  if (local) {
    for (const { startMs, endMs } of [...plan.clips].sort((a, b) => a.startMs - b.startMs)) {
      const last = ranges.at(-1);
      if (last && startMs < last.endMs) last.endMs = Math.max(last.endMs, endMs);
      else ranges.push({ startMs, endMs });
      if (ranges.length > 256) {
        ranges.length = 0;
        break;
      }
    }
  }
  if (!ranges.length) ranges.push({ startMs: 0, endMs: duration });
  return ranges.flatMap(({ startMs, endMs }) => Array.from({ length: Math.ceil((endMs - startMs) / width) },
    (_, i) => ({ startMs: startMs + i * width, endMs: Math.min(endMs, startMs + (i + 1) * width) })));
}

export class ByteBoundedLru<V> {
  private readonly map = new Map<string, { value: V; bytes: number }>();
  private totalBytes = 0;

  constructor(private readonly maxBytes: number) {}

  get(key: string): V | undefined {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  set(key: string, value: V, bytes: number): void {
    const existing = this.map.get(key);
    if (existing) {
      this.totalBytes -= existing.bytes;
      this.map.delete(key);
    }
    if (bytes > this.maxBytes) return;
    while (this.totalBytes + bytes > this.maxBytes && this.map.size > 0) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.map.get(oldestKey)!;
      this.totalBytes -= oldest.bytes;
      this.map.delete(oldestKey);
    }
    this.map.set(key, { value, bytes });
    this.totalBytes += bytes;
  }

  clear(): void {
    this.map.clear();
    this.totalBytes = 0;
  }

  get bytesUsed(): number {
    return this.totalBytes;
  }
}

/**
 * Bounded two-tier incremental audio mix cache:
 * 1. Per-clip decoded 48 kHz stereo Float32 PCM (in-process WAV or pluggable FFmpeg decoder for MP3/non-48kHz/atempo).
 * 2. Per-window (default 10s) mixed 48 kHz stereo Float32 PCM keyed by exact overlapping clip descriptors.
 *
 * Mixing per window guarantees sample-exact continuity across continuous BGM, fades, and trailing SFX
 * while recomputing only windows touched by an edit (e.g., 1-2 windows for 3-line replacement).
 */
const NON_WAV_AUDIO_EXTS = new Set(['.mp3', '.m4a', '.aac', '.ogg', '.opus', '.flac']);
const MAX_DIALOGUE_ANALYSIS_CACHE_ENTRIES = 512;

export class IncrementalAudioMixCache {
  private readonly windowMs: number;
  private readonly clipCache: ByteBoundedLru<DecodedStereoClip>;
  private readonly windowCache: ByteBoundedLru<Float32Array>;
  private readonly analysisCache = new Map<string, Omit<DialogueVoiceAnalysis, 'source' | 'clip'>>();
  private readonly allowInProcessWav: boolean;
  private readonly decodeNonWav?: NonWavAudioDecoder;
  private persistentClips?: PersistentAudioClipStore;

  constructor(options: IncrementalAudioMixCacheOptions = {}) {
    this.windowMs = Math.max(1_000, Math.round(options.windowMs ?? DEFAULT_WINDOW_MS));
    this.clipCache = new ByteBoundedLru(options.maxClipCacheBytes ?? DEFAULT_MAX_CLIP_CACHE_BYTES);
    this.windowCache = new ByteBoundedLru(options.maxWindowCacheBytes ?? DEFAULT_MAX_WINDOW_CACHE_BYTES);
    this.allowInProcessWav = options.allowInProcessWav ?? true;
    this.decodeNonWav = options.decodeNonWavToStereo48k;
    this.persistentClips = options.persistentClips;
  }

  setPersistentClipStore(store: PersistentAudioClipStore | undefined): void {
    this.persistentClips = store;
  }

  clear(): void {
    this.clipCache.clear();
    this.windowCache.clear();
    this.analysisCache.clear();
  }

  private setAnalysisCache(key: string, entry: Omit<DialogueVoiceAnalysis, 'source' | 'clip'>): void {
    this.analysisCache.delete(key);
    this.analysisCache.set(key, entry);
    while (this.analysisCache.size > MAX_DIALOGUE_ANALYSIS_CACHE_ENTRIES) {
      const oldest = this.analysisCache.keys().next().value;
      if (oldest === undefined) break;
      this.analysisCache.delete(oldest);
    }
  }

  getCachedDialogueAnalysis(key: string): Omit<DialogueVoiceAnalysis, 'source' | 'clip'> | undefined {
    const cached = this.analysisCache.get(key);
    if (!cached) return undefined;
    this.analysisCache.delete(key);
    this.analysisCache.set(key, cached);
    return {
      ...cached,
      levels: cached.levels.map((item) => ({ ...item })),
    };
  }

  async getCachedNormalVoiceClip(sha256: string): Promise<DecodedStereoClip | null> {
    const key = normalClipKey(sha256, false);
    const ram = this.clipCache.get(key);
    if (ram) return ram;
    const persisted = await this.persistentClips?.get(key).catch(() => null);
    if (persisted) {
      this.clipCache.set(key, persisted, persisted.stereo.byteLength);
      return persisted;
    }
    return null;
  }

  async storeDialogueAnalysis(
    key: string,
    entry: Omit<DialogueVoiceAnalysis, 'source' | 'clip'>,
    normalClip?: { readonly sha256: string; readonly clip: DecodedStereoClip },
  ): Promise<void> {
    this.setAnalysisCache(key, {
      ...entry,
      levels: entry.levels.map((item) => ({ ...item })),
    });
    if (normalClip) {
      const clipKey = normalClipKey(normalClip.sha256, false);
      this.clipCache.set(clipKey, normalClip.clip, normalClip.clip.stereo.byteLength);
      await this.persistentClips?.set(clipKey, normalClip.clip).catch(() => undefined);
    }
  }

  async tryAnalyzeNativeWav(
    source: string,
    sha256: string,
    assertCurrent: () => void,
    options: DialogueVoiceAnalysisOptions = {},
    signal?: AbortSignal,
  ): Promise<DialogueVoiceAnalysis | null> {
    if (!this.allowInProcessWav || NON_WAV_AUDIO_EXTS.has(path.extname(source).toLowerCase())) {
      return null;
    }
    signal?.throwIfAborted();
    let raw: Buffer | null = null;
    try {
      const input = await lstat(source);
      if (input.isFile() && input.size <= DEFAULT_MAX_CLIP_CACHE_BYTES) {
        raw = await readFile(source, { signal });
      }
    } catch (error) {
      if (signal?.aborted) throw error;
    }
    assertCurrent();
    if (!raw) return null;
    let analyzed: Awaited<ReturnType<typeof analyzeWavDialogueEnergy>> | null = null;
    try {
      analyzed = await analyzeWavDialogueEnergy(raw, { ...options, signal });
    } catch (error) {
      if (signal?.aborted) throw error;
    }
    assertCurrent();
    if (!analyzed || analyzed.levels.length === 0) return null;
    const key = dialogueAnalysisCacheKey({
      sha256,
      sourceOffsetMs: options.sourceOffsetMs,
      sourceDurationMs: options.sourceDurationMs,
      durationMs: options.durationMs,
      playbackRate: options.playbackRate,
      preservePitch: options.preservePitch,
    });
    const entry = {
      sampleRate: analyzed.sampleRate,
      durationMs: analyzed.analyzedDurationMs,
      levels: analyzed.levels,
    };
    this.setAnalysisCache(key, entry);
    return {
      ...entry,
      levels: entry.levels.map((item) => ({ ...item })),
      source: 'wav-native',
    };
  }

  get bytesUsed(): number {
    return this.clipCache.bytesUsed + this.windowCache.bytesUsed;
  }

  private async decodeClip(
    sourcePath: string,
    opts: AudioDecodeOptions,
    signal?: AbortSignal,
  ): Promise<DecodedStereoClip | null> {
    signal?.throwIfAborted();
    const hasTrim = (opts.sourceOffsetMs ?? 0) > 0 || opts.sourceDurationMs !== undefined || Boolean(opts.reverse);
    if (this.allowInProcessWav && opts.playbackRate === 1 && !hasTrim) {
      try {
        const input = await lstat(sourcePath);
        if (!input.isFile() || input.size > DEFAULT_MAX_CLIP_CACHE_BYTES) return null;
        const raw = await readFile(sourcePath, { signal });
        const info = probeWavBytes(raw);
        if (info.channels <= 2 && info.sampleRate === TARGET_SAMPLE_RATE) {
          const stereo = decodeWavToStereoFloat32(raw, info);
          return { sampleRate: TARGET_SAMPLE_RATE, frameCount: info.frameCount, stereo };
        }
      } catch (error) {
        if (signal?.aborted) throw error;
        // Non-WAV or non-48kHz WAV — delegate to non-WAV decoder if available.
      }
    }

    if (!this.decodeNonWav) return null;
    return this.decodeNonWav(sourcePath, opts, signal);
  }

  /**
   * Analyze dialogue energy/silence/duration directly at native sample rate for supported PCM WAVs
   * without spawning FFmpeg or polluting the 48 kHz formal mix cache.
   * Non-WAV or unsupported WAV encodings fall back to the compatible 48 kHz decode path.
   * Cached analysis is shared strictly by (content sha256, trim offset/duration, playback rate, pitch).
   */
  async analyzeDialogueVoice(
    source: string,
    sha256: string,
    assertCurrent: () => void,
    options: DialogueVoiceAnalysisOptions = {},
    signal?: AbortSignal,
  ): Promise<DialogueVoiceAnalysis | null> {
    signal?.throwIfAborted();
    const key = dialogueAnalysisCacheKey({
      sha256,
      sourceOffsetMs: options.sourceOffsetMs,
      sourceDurationMs: options.sourceDurationMs,
      durationMs: options.durationMs,
      playbackRate: options.playbackRate,
      preservePitch: options.preservePitch,
    });
    const cached = this.analysisCache.get(key);
    assertCurrent();
    if (cached) {
      this.analysisCache.delete(key);
      this.analysisCache.set(key, cached);
      return {
        ...cached,
        levels: cached.levels.map((item) => ({ ...item })),
        source: 'cache',
      };
    }

    if (this.allowInProcessWav && !NON_WAV_AUDIO_EXTS.has(path.extname(source).toLowerCase())) {
      let raw: Buffer | null = null;
      try {
        const input = await lstat(source);
        if (input.isFile() && input.size <= DEFAULT_MAX_CLIP_CACHE_BYTES) {
          raw = await readFile(source, { signal });
        }
      } catch (error) {
        if (signal?.aborted) throw error;
      }
      assertCurrent();
      if (raw) {
        let analyzed: Awaited<ReturnType<typeof analyzeWavDialogueEnergy>> | null = null;
        try {
          analyzed = await analyzeWavDialogueEnergy(raw, { ...options, signal });
        } catch (error) {
          if (signal?.aborted) throw error;
          // Unsupported WAV encoding or non-WAV payload — fall back to compatible path.
        }
        assertCurrent();
        if (analyzed && analyzed.levels.length > 0) {
          const entry = {
            sampleRate: analyzed.sampleRate,
            durationMs: analyzed.analyzedDurationMs,
            levels: analyzed.levels,
          };
          this.setAnalysisCache(key, entry);
          return {
            ...entry,
            levels: entry.levels.map((item) => ({ ...item })),
            source: 'wav-native',
          };
        }
      }
    }

    const rate = options.playbackRate ?? 1;
    const hasTrim = (options.sourceOffsetMs ?? 0) > 0 || options.sourceDurationMs !== undefined;
    const clip = rate === 1 && !hasTrim && !options.preservePitch
      ? await this.prepareVoice(source, sha256, assertCurrent, signal)
      : await this.decodeClip(
          source,
          {
            playbackRate: rate,
            preservePitch: Boolean(options.preservePitch),
            sourceOffsetMs: options.sourceOffsetMs,
            sourceDurationMs: options.sourceDurationMs,
          },
          signal,
        );
    assertCurrent();
    if (!clip) return null;
    const clipDurationMs = (clip.frameCount / clip.sampleRate) * 1000;
    const targetDurationMs = options.durationMs !== undefined && options.durationMs > 0
      ? Math.min(clipDurationMs, options.durationMs)
      : clipDurationMs;
    const levels = dialogueEnergy(clip, targetDurationMs);
    if (levels.length === 0) return null;
    const entry = {
      sampleRate: clip.sampleRate,
      durationMs: targetDurationMs,
      levels,
    };
    this.setAnalysisCache(key, entry);
    return {
      ...entry,
      levels: entry.levels.map((item) => ({ ...item })),
      source: 'decoded-48k',
      clip,
    };
  }

  /** Prime the normal-speed production mix entry after rechecking
   * the private recording that supplied these samples. Never cache a trim. */
  async prepareVoice(source: string, sha256: string, assertCurrent: () => void, signal?: AbortSignal) {
    const key = normalClipKey(sha256, false);
    const cached = this.clipCache.get(key) ?? await this.persistentClips?.get(key).catch(() => null);
    assertCurrent();
    if (cached) return cached;
    const clip = await this.decodeClip(source, { playbackRate: 1, preservePitch: false }, signal);
    assertCurrent();
    if (clip) {
      this.clipCache.set(key, clip, clip.stereo.byteLength);
      await this.persistentClips?.set(key, clip).catch(() => undefined);
    }
    return clip;
  }

  async mixPlan(
    plan: ExportAudioMixPlan,
    options: MixPlanIncrementallyOptions = {},
  ): Promise<IncrementalAudioMixResult | null> {
    const { contentKeys, preservePitchDefault = false, signal } = options;
    signal?.throwIfAborted();
    // Preserve canonical FFmpeg varispeed parity for rate-shifted editorial clips
    // unless caller explicitly opts into rate-shifted decoding.
    if (plan.clips.some((clip) => (clip.playbackRate ?? 1) !== 1 && !this.decodeNonWav)) {
      return null;
    }
    const mixDurationMs = mixDurationOf(plan);
    const totalFrames = Math.max(0, Math.round(mixDurationMs * (TARGET_SAMPLE_RATE / 1000)));
    // Cap full-track in-memory stereo Float32 allocation at 256 MiB (~11.6 minutes @ 48kHz).
    if (totalFrames * 8 > 256 * 1024 * 1024) return null;
    const out = new Float32Array(totalFrames * 2);

    if (totalFrames === 0 || plan.clips.length === 0) {
      return {
        sampleRate: TARGET_SAMPLE_RATE,
        channels: 2,
        frameCount: totalFrames,
        interleaved: out,
        stats: {
          totalWindows: totalFrames > 0 ? Math.ceil(mixDurationMs / this.windowMs) : 0,
          reusedWindows: 0,
          recomputedWindows: 0,
          decodedCacheHits: 0,
          decodedCacheMisses: 0,
        },
      };
    }

    const ranges = planMixRanges(plan, mixDurationMs, this.windowMs, !!options.localWindows);
    const totalWindows = ranges.length;
    const windowKeys: string[] = [];
    const missedWindows: number[] = [];
    let reusedWindows = 0;

    for (let w = 0; w < totalWindows; w++) {
      const { startMs, endMs } = ranges[w]!;
      const startFrame = Math.round(startMs * (TARGET_SAMPLE_RATE / 1000));
      const endFrame = Math.min(totalFrames, Math.round(endMs * (TARGET_SAMPLE_RATE / 1000)));
      const expectedSamples = (endFrame - startFrame) * 2;
      const key = buildWindowHash(plan, startMs, endMs, contentKeys, preservePitchDefault);
      windowKeys.push(key);
      const cached = this.windowCache.get(key);
      if (cached && cached.length === expectedSamples) {
        out.set(cached, startFrame * 2);
        reusedWindows++;
      } else {
        missedWindows.push(w);
      }
    }

    let decodedCacheHits = 0;
    let decodedCacheMisses = 0;

    if (missedWindows.length > 0) {
      // Collect only unique clips that overlap at least one missed window!
      const neededClips = new Map<string, {
        sourcePath: string;
        decodeOptions: AudioDecodeOptions;
        uses: number;
      }>();
      const clipDecodeSpecFor = (clip: ExportAudioMixPlanClip): { key: string; decodeOptions: AudioDecodeOptions } => {
        const base = contentKeys?.get(clip.sourcePath) ?? clip.sourcePath;
        const rate = clip.playbackRate ?? 1;
        const pitch = clip.preservePitch ?? preservePitchDefault;
        if (rate !== 1) {
          const clipDurationMs = Math.max(0, clip.endMs - clip.startMs);
          const sourceDurationMs = clip.sourceEndMs === undefined
            ? clipDurationMs * rate
            : Math.max(0, clip.sourceEndMs - clip.sourceOffsetMs);
          const reverse = Boolean(clip.reverse);
          return {
            key: `${base}@r=${rate}@p=${pitch ? 1 : 0}@o=${clip.sourceOffsetMs}@d=${sourceDurationMs}@rev=${reverse ? 1 : 0}`,
            decodeOptions: {
              playbackRate: rate,
              preservePitch: pitch,
              sourceOffsetMs: clip.sourceOffsetMs,
              sourceDurationMs,
              reverse,
            },
          };
        }
        return {
          key: normalClipKey(base, pitch),
          decodeOptions: { playbackRate: 1, preservePitch: pitch },
        };
      };

      for (const w of missedWindows) {
        const { startMs, endMs } = ranges[w]!;
        for (const clip of plan.clips) {
          if (clip.endMs <= startMs || clip.startMs >= endMs) continue;
          const { key, decodeOptions } = clipDecodeSpecFor(clip);
          const known = neededClips.get(key);
          if (known) known.uses++;
          else {
            neededClips.set(key, {
              uses: 1,
              sourcePath: clip.sourcePath,
              decodeOptions,
            });
          }
        }
      }

      const decodedByKey = new Map<string, DecodedStereoClip>();
      // Look up RAM hits, then persistent PCM cache hits before admitting misses.
      const missingAfterRam: Array<[string, { sourcePath: string; decodeOptions: AudioDecodeOptions; uses: number }]> = [];
      for (const entry of neededClips) {
        const hit = this.clipCache.get(entry[0]);
        if (hit) decodedByKey.set(entry[0], hit);
        else missingAfterRam.push(entry);
      }
      const missing: typeof missingAfterRam = [];
      for (const entry of missingAfterRam) {
        signal?.throwIfAborted();
        const persisted = this.persistentClips
          ? await this.persistentClips.get(entry[0], options.isPreview).catch(() => null)
          : null;
        if (persisted) decodedByKey.set(entry[0], persisted);
        else missing.push(entry);
      }
      decodedCacheHits = decodedByKey.size;
      decodedCacheMisses = missing.length;
      const entries: (typeof missing)[] = [];
      let batch: typeof missing = [];
      for (const entry of missing) {
        const spec = entry[1];
        if (spec.decodeOptions.playbackRate === 1 && options.batch?.accepts(spec.sourcePath)) {
          if (!batch.length || batch.length === 6) {
            batch = [];
            entries.push(batch);
          }
          batch.push(entry);
        } else {
          entries.push([entry]);
        }
      }
      const concurrency = Math.min(2, entries.length);
      const localAbort = new AbortController();
      const onParentAbort = () => localAbort.abort(signal?.reason);
      signal?.addEventListener('abort', onParentAbort, { once: true });
      let cursor = 0;
      let decodeFailed = false;
      const newlyDecoded: Array<[string, DecodedStereoClip]> = [];
      try {
        await Promise.all(
          Array.from({ length: concurrency }, async () => {
            while (cursor < entries.length && !decodeFailed && !localAbort.signal.aborted) {
              const group = entries[cursor++]!;
              const clips = group.length > 1 && options.batch
                ? await options.batch.decode(group.map(([, spec]) => spec.sourcePath), localAbort.signal).catch(() => null)
                : null;
              for (const [i, [key, spec]] of group.entries()) {
                if (localAbort.signal.aborted) return;
                const clip = clips?.length === group.length ? clips[i] :
                  await this.decodeClip(spec.sourcePath, spec.decodeOptions, localAbort.signal);
                if (!clip) {
                  decodeFailed = true;
                  localAbort.abort();
                  return;
                }
                decodedByKey.set(key, clip);
                newlyDecoded.push([key, clip]);
              }
            }
          }),
        );
      } finally {
        signal?.removeEventListener('abort', onParentAbort);
      }
      signal?.throwIfAborted();
      if (decodeFailed) return null;

      if (this.persistentClips && newlyDecoded.length > 0) {
        for (const [key, clip] of newlyDecoded) {
          if (signal?.aborted) break;
          await this.persistentClips.set(key, clip, options.isPreview).catch(() => undefined);
        }
      }

      // Admit recurring beds and effects last so short one-off recordings
      // cannot evict them just because their decoder finished later.
      for (const [key, clip] of [...decodedByKey].sort(([a], [b]) => neededClips.get(a)!.uses - neededClips.get(b)!.uses)) {
        this.clipCache.set(key, clip, clip.stereo.byteLength);
      }

      for (const w of missedWindows) {
        signal?.throwIfAborted();
        const { startMs: winStartMs, endMs: winEndMs } = ranges[w]!;
        const winStartFrame = Math.round(winStartMs * (TARGET_SAMPLE_RATE / 1000));
        const winEndFrame = Math.min(totalFrames, Math.round(winEndMs * (TARGET_SAMPLE_RATE / 1000)));
        const winFrames = winEndFrame - winStartFrame;
        const winBuf = new Float32Array(winFrames * 2);

        for (const clip of plan.clips) {
          if (clip.endMs <= winStartMs || clip.startMs >= winEndMs) continue;
          const clipDurationMs = clip.endMs - clip.startMs;
          if (clipDurationMs <= 0) continue;
          const src = decodedByKey.get(clipDecodeSpecFor(clip).key);
          if (!src) return null;

          const rate = clip.playbackRate ?? 1;
          const dstStartFrame = Math.round(clip.startMs * (TARGET_SAMPLE_RATE / 1000));
          const dstFrameCount = Math.round(clipDurationMs * (TARGET_SAMPLE_RATE / 1000));
          const preTrimmedRateShift = rate !== 1;
          const srcOffsetFrames = preTrimmedRateShift
            ? 0
            : Math.round(clip.sourceOffsetMs * (TARGET_SAMPLE_RATE / 1000));
          const srcSpanMs = clip.sourceEndMs !== undefined
            ? (clip.sourceEndMs - clip.sourceOffsetMs) / rate
            : clipDurationMs;
          const srcSpanFrames = preTrimmedRateShift
            ? Math.min(dstFrameCount, src.frameCount)
            : Math.max(0, Math.round(srcSpanMs * (TARGET_SAMPLE_RATE / 1000)));
          const points = clip.gainEnvelope;
          const hasEnvelope = Boolean(points && points.length > 1);
          const staticGain = clip.volume * (points?.[0]?.gain ?? 1);
          const reverse = !preTrimmedRateShift && Boolean(clip.reverse);
          const maxSrcFrame = src.frameCount - 1;
          const srcStereo = src.stereo;

          const iStart = Math.max(0, winStartFrame - dstStartFrame);
          const iEnd = Math.min(dstFrameCount, srcSpanFrames, winEndFrame - dstStartFrame);
          for (let i = iStart; i < iEnd; i++) {
            const srcIdx = reverse
              ? srcOffsetFrames + srcSpanFrames - 1 - i
              : srcOffsetFrames + i;
            if (srcIdx < 0 || srcIdx > maxSrcFrame) continue;
            const s0 = srcIdx * 2;
            const gain = hasEnvelope
              ? clip.volume * evaluateEnvelopeGain(points, (i * 1000) / TARGET_SAMPLE_RATE)
              : staticGain;
            const localFrame = dstStartFrame + i - winStartFrame;
            const d = localFrame * 2;
            winBuf[d] = winBuf[d]! + srcStereo[s0]! * gain;
            winBuf[d + 1] = winBuf[d + 1]! + srcStereo[s0 + 1]! * gain;
          }
        }

        out.set(winBuf, winStartFrame * 2);
        this.windowCache.set(windowKeys[w]!, winBuf, winBuf.byteLength);
      }
    }

    return {
      sampleRate: TARGET_SAMPLE_RATE,
      channels: 2,
      frameCount: totalFrames,
      interleaved: out,
      stats: {
        totalWindows,
        reusedWindows,
        recomputedWindows: missedWindows.length,
        decodedCacheHits,
        decodedCacheMisses,
      },
    };
  }
}
