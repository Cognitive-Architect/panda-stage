import { readWaveMetadata, type WaveAudioMetadata } from '../../shared/wave-audio-metadata';
import { previewSpeechTempo } from './previewSpeechTempo';
import { editorialMixClips, gainEnvelopeAt, type EditorialMixClip } from '../../domain/selectors/editorialMix';
import { editorialTimeForSource } from '../../domain/selectors/editorialTiming';
import { editorialClock } from '../../domain/selectors/editorialClock';
import { mapProjectTime } from '../../domain/selectors/projectTime';
import { editorialAudioForSpan } from '../../domain/selectors/editorialAudio';
import type { CompositionAudioOccurrence } from '../../domain/composition-audio-occurrences';
import { resolveCompositionAudioClips } from '../../domain/composition-playback';
import { useCallback, useEffect, useRef, useState } from 'react';
import { inspectPreviewAudioAsset } from '../../domain/audio-contract';
import { audioClipGain, audioClipSourceTimeMs, isAudioClipActiveAtTime } from '../../domain';
import type { AudioAsset, AudioClip, Dialogue, Project, Shot } from '../../domain';
import {
  ASSET_PREVIEW_AUDIO_MAX_BYTES,
  type AssetPreviewAudioInfoResponse,
  type AssetPreviewAudioReadRequest,
  type AssetPreviewAudioReadResponse,
} from '../../shared/asset-preview-audio-api';

export interface ProductPreviewAudioSelection {
  clip: EditorialMixClip;
  asset: AudioAsset;
  dialogue?: Dialogue;
}

type ProjectAudioAssetContext = Pick<ProductPreviewAudioSyncInput, 'projectRoot' | 'project'>;

export interface EditorAudioClipSamples {
  buffer: AudioBuffer;
  sourceStartMs: number;
  audition(shotTimeMs: number, loopDurationMs?: number): Promise<void>;
  scheduleCandidate?(clip: AudioClip, window: EditorAuditionWindow, contextStart: number): boolean;
  stop(): void;
}

export interface EditorAuditionWindow { startMs: number; endMs: number; }

function selectionFor(project: Project, clip: EditorialMixClip): ProductPreviewAudioSelection | null {
  const result = inspectPreviewAudioAsset(project.assets.find(candidate => candidate.id === clip.assetId));
  return result.ok ? { clip, asset: result.asset } : null;
}

/** Dialogue-only lookup for the Mouth/Dialogue contract, never the mixer gate. */
export function resolveProductPreviewAudio(project: Project, shot: Shot, activeDialogueId: string | null): ProductPreviewAudioSelection | null {
  const dialogue = shot.dialogues.find((candidate) => candidate.id === activeDialogueId);
  const clip = shot.audioClips.find((candidate) => candidate.id === dialogue?.audioClipId);
  if (!dialogue || !clip || clip.role !== 'dialogue') return null;
  const selection = selectionFor(project, clip);
  return selection ? { ...selection, dialogue } : null;
}

/** All roles use the same half-open Shot-local window, independently of active speaker. */
export function resolveProductPreviewAudios(project: Project, shot: Shot, timeMs: number): ProductPreviewAudioSelection[] {
  return resolveCompositionAudioClips(project, shot).flatMap((clip) => {
    if (!isAudioClipActiveAtTime(clip, timeMs)) return [];
    const selection = selectionFor(project, clip);
    return selection ? [selection] : [];
  });
}

export function productPreviewSourceTimeMs(timeMs: number, clip: CompositionAudioOccurrence, asset: AudioAsset): number {
  const resolved = Number.isFinite(timeMs) ? timeMs : clip.startMs;
  const scaled = (resolved - clip.startMs) * (clip.playbackRate ?? 1);
  const source = clip.reverse ? (clip.sourceEndMs ?? clip.offsetMs) - scaled
    : audioClipSourceTimeMs(clip, resolved);
  return Math.min(asset.durationMs ?? 0, Math.max(0, source));
}

export function reversePreviewPcm(buffer: AudioBuffer, firstFrame: number, lastExclusiveFrame: number,
  create: (channels: number, length: number, sampleRate: number) => AudioBuffer) {
  const frames = lastExclusiveFrame - firstFrame;
  const result = create(buffer.numberOfChannels, frames, buffer.sampleRate);
  for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
    const input = buffer.getChannelData(channel), output = result.getChannelData(channel);
    for (let i = 0; i < frames; i++) output[i] = input[lastExclusiveFrame - 1 - i] ?? 0;
  }
  return result;
}

export type ProductPreviewAudioContext = Pick<AudioContext,
  'currentTime' | 'state' | 'sampleRate' | 'destination' | 'createBufferSource' | 'createGain' | 'decodeAudioData' | 'resume' | 'close'> &
  Partial<Pick<AudioContext, 'createBuffer'>>;

export interface ProductPreviewAudioTransportOptions {
  createContext?: () => ProductPreviewAudioContext;
  readAudio?: (request: AssetPreviewAudioReadRequest) => Promise<AssetPreviewAudioReadResponse>;
  getAudioInfo?: (request: AssetPreviewAudioReadRequest) => Promise<AssetPreviewAudioInfoResponse | null>;
  onWarning?: (message: string | null) => void;
}

export type ProductPreviewAudioSource = Required<Pick<ProductPreviewAudioTransportOptions, 'readAudio' | 'getAudioInfo'>>;

/** Unlisted audio must not silently borrow bytes from the live project. */
export function createRetainedProductPreviewAudioSource(options: {
  historicalAudioIds: ReadonlySet<string>;
  liveAudioIds: ReadonlySet<string>;
  readHistorical: ProductPreviewAudioSource['readAudio'];
  live: ProductPreviewAudioSource;
}): ProductPreviewAudioSource {
  const { historicalAudioIds, liveAudioIds, readHistorical, live } = options;
  const isLive = (id: string) => liveAudioIds.has(id) && !historicalAudioIds.has(id);
  return {
    getAudioInfo: request => isLive(request.assetId) ? live.getAudioInfo(request) : Promise.resolve(null),
    readAudio: request => {
      if (historicalAudioIds.has(request.assetId)) return readHistorical(request);
      if (isLive(request.assetId)) return live.readAudio(request);
      return Promise.resolve({ ok: false, error: { code: 'ASSET_PREVIEW_AUDIO_READ_FAILED',
        assetId: request.assetId, message: '该历史音频未留存。' } });
    },
  };
}

export interface ProductPreviewAudioSyncInput {
  projectRoot: string;
  project: Project;
  shot: Shot | null;
  range: 'project' | 'shot';
  playing: boolean;
  seekRevision: number;
  /** Quantized render-clock tick refreshes lookahead work; precise time comes from readMasterSnapshot. */
  syncTick?: number;
  /** Optional half-open interval on the same master clock; bounds native sample scheduling. */
  playbackWindow?: { startMs: number; endMs: number };
  readMasterSnapshot: (sampledAtMs: number) => ProductPreviewAudioMasterSnapshot;
}

/** A read-only sample from Product Preview's existing playback clock anchor. */
export interface ProductPreviewAudioMasterSnapshot {
  projectRoot: string;
  projectId: string;
  range: 'project' | 'shot';
  shotId: string | null;
  /** Shot-local time used by the current renderer frame and audio clip contract. */
  timeMs: number;
  /** Continuous project time; required by project-range future planning. */
  projectTimeMs?: number | null;
  sampledAtMs: number;
  playing: boolean;
  clockGeneration: number;
  playbackRate?: number;
  volume?: number;
}

export interface ProductPreviewAudioStartPreparationResult {
  ready: boolean;
  reason: 'ready' | 'no-audio' | 'timeout' | 'failed' | 'cancelled';
  waitedMs: number;
}

export const PRODUCT_PREVIEW_AUDIO_CACHE_ENTRIES = 8;
export const PRODUCT_PREVIEW_AUDIO_CACHE_BYTES = 64 * 1024 * 1024;
export const PRODUCT_PREVIEW_AUDIO_WORKING_SET_BYTES = 128 * 1024 * 1024;
export const PRODUCT_PREVIEW_AUDIO_RECENT_OVERSIZED_TTL_MS = 30_000;
const PRODUCT_PREVIEW_AUDIO_WAV_PROXY_MIN_SOURCE_MS = 30_000;
const PRODUCT_PREVIEW_AUDIO_WAV_PROXY_MAX_CLIP_MS = 10_000;
export const PRODUCT_PREVIEW_AUDIO_WAV_STREAM_CHUNK_MS = PRODUCT_PREVIEW_AUDIO_WAV_PROXY_MAX_CLIP_MS;
const PRODUCT_PREVIEW_AUDIO_WAV_SOURCE_CACHE_ENTRIES = 4;
const PRODUCT_PREVIEW_AUDIO_WAV_SOURCE_CACHE_BYTES = 96 * 1024 * 1024;
export const PRODUCT_PREVIEW_AUDIO_MAX_READS = 4;
const PRODUCT_PREVIEW_AUDIO_MAX_QUEUED_TASKS = 16;
const PRODUCT_PREVIEW_AUDIO_DRIFT_MS = 80;
const PRODUCT_PREVIEW_AUDIO_LOOKAHEAD_MS = 400;
export const PRODUCT_PREVIEW_AUDIO_SYNC_INTERVAL_MS = 100;
export const PRODUCT_PREVIEW_AUDIO_STARTUP_TIMEOUT_MS = 500;
const AUDIO_READ_WARNING = '部分音频无法预览，画面和字幕将继续播放。';
const PREFETCH_PRIORITY = 2;
const CURRENT_PLAYBACK_PRIORITY = 1;
const AUDIO_CAPACITY_WARNING = '预览容量不足，部分音轨未播放；请缩短或拆分音频后重试。';

interface PlannedVoice {
  selection: ProductPreviewAudioSelection;
  shot: Shot;
  shotStartMs: number;
  clipStartMasterMs: number;
  clipEndMasterMs: number;
  priority: number;
}

function prepareVoiceOrder(a: PlannedVoice, b: PlannedVoice): number {
  // Preserve the mix order of audible voices. Within the lookahead, load the
  // next cue first and prefer its dialogue when several sources start together.
  if (a.priority !== b.priority || a.priority !== PREFETCH_PRIORITY) return a.priority - b.priority;
  return a.clipStartMasterMs - b.clipStartMasterMs ||
    Number(b.selection.clip.role === 'dialogue') - Number(a.selection.clip.role === 'dialogue');
}

interface Voice extends PlannedVoice {
  reversePcmBytes?: number;
  key: string;
  consumerId: string;
  state: 'waiting' | 'loading' | 'scheduled' | 'started' | 'ended' | 'failed';
  projectRoot: string;
  projectId: string;
  range: 'project' | 'shot';
  clockGeneration: number;
  source?: AudioBufferSourceNode;
  gain?: GainNode;
  bufferRecord?: DecodedAudioBufferRecord;
  waveSourceLeaseKey?: string;
  capacityDeferred?: boolean;
  capacityFailed?: boolean;
  startedAt?: number;
  masterAtStart?: number;
  envelopeScale?: number;
}

/** Native AudioParam automation runs on the audio clock, even between
 * the 100 ms visual/mixer sync ticks. The same linear points feed export. */
function schedulePreviewEnvelope(voice: Voice, startAt: number, fromMs: number, rate: number, scale: number) {
  const param = voice.gain?.gain, clip = voice.selection.clip, points = clip.gainEnvelope;
  if (!param || !points?.length || !param.setValueAtTime || !param.linearRampToValueAtTime || !param.cancelScheduledValues) return false;
  const level = audioClipGain(clip.volume) * scale;
  param.cancelScheduledValues(startAt);
  param.setValueAtTime(level * gainEnvelopeAt(points, fromMs), startAt);
  for (const point of points) if (point.timeMs > fromMs)
    param.linearRampToValueAtTime(level * point.gain, startAt + (point.timeMs - fromMs) / (1000 * rate));
  voice.envelopeScale = scale;
  return true;
}

interface ProductPreviewAudioClockSample {
  snapshot: ProductPreviewAudioMasterSnapshot;
  audioContextTime: number | null;
}

interface AudioReadTask {
  key: string;
  assetKey: string;
  sourceAssetKey: string;
  selection: ProductPreviewAudioSelection;
  request: AssetPreviewAudioReadRequest;
  epoch: number;
  priority: number;
  sequence: number;
  status: 'queued' | 'reading' | 'decoding';
  consumers: Set<string>;
  promise: Promise<DecodedAudioBufferRecord>;
  resolve: (record: DecodedAudioBufferRecord) => void;
  reject: (reason: unknown) => void;
  readByteLength: number;
  readReservationBytes: number;
  additionalInFlightCompressedBytes: number;
  decodeReservationBytes: number;
  waveProxyRange: WaveProxyRange | null;
  cancelBeforeDecode?: boolean;
}

interface DecodedAudioBufferRecord {
  key: string;
  buffer: AudioBuffer;
  bytes: number;
  sourceStartMs: number;
  waveSourceKey?: string;
  epoch: number;
  voiceLeases: Set<string>;
  consumerLeases: Set<string>;
  idleExpiresAtMs: number | null;
}

interface WaveProxyRange {
  sourceStartMs: number;
  durationMs: number;
}

interface WaveAudioPreviewProxy {
  bytes: Uint8Array;
  sourceStartMs: number;
}

interface WaveSourceRecord {
  key: string;
  bytes: Uint8Array;
  metadata: WaveAudioMetadata;
  epoch: number;
  consumerLeases: Set<string>;
  idleExpiresAtMs: number | null;
  expiryTimer: ReturnType<typeof setTimeout> | null;
}

interface WaveSourceReadState {
  key: string;
  epoch: number;
  selection: ProductPreviewAudioSelection;
  request: AssetPreviewAudioReadRequest;
  consumers: Set<string>;
  status: 'inspecting' | 'reading';
  reservedBytes: number;
  readByteLength: number;
  promise: Promise<WaveSourceRecord>;
  resolve: (record: WaveSourceRecord) => void;
  reject: (reason: unknown) => void;
  cancelWhenComplete?: boolean;
}

export interface ProductPreviewAudioWorkingSetSnapshot {
  contextState: AudioContextState | 'unavailable';
  actualInFlightReadCount: number;
  inFlightDecodeCount: number;
  inFlightCompressedBytes: number;
  inFlightSourceReadBytes: number;
  decodeInputCopyBytes: number;
  retainedWaveSourceBytes: number;
  sourceReadReservationBytes: number;
  waveSourceCacheEntries: number;
  waveSourceCacheBytes: number;
  queuedTaskCount: number;
  deferredFutureVoiceCount: number;
  decodeReservationBytes: number;
  retainedUniquePcmBytes: number;
  activeUniquePcmBytes: number;
  activeSourceCount: number;
  idleLruEntries: number;
  idleLruBytes: number;
  recentOversizedEntries: number;
  recentOversizedPcmBytes: number;
  workingSetLimitBytes: number;
  estimatedWorkingSetBytes: number;
  peakEstimatedWorkingSetBytes: number;
}

export class AudioWorkingSetCapacityError extends Error {
  constructor() {
    super('Preview audio working-set capacity is exhausted.');
    this.name = 'AudioWorkingSetCapacityError';
  }
}

/** Native source-size refusal is distinct from transient decode memory pressure. */
export class AudioSourceCapacityError extends Error {
  constructor() {
    super('Audio source exceeds the bounded audition size.');
    this.name = 'AudioSourceCapacityError';
  }
}

function checkSourceCapacity(response: AssetPreviewAudioInfoResponse | AssetPreviewAudioReadResponse | null): void {
  if (response && !response.ok && response.error.code === 'ASSET_PREVIEW_AUDIO_CAPACITY_EXCEEDED') {
    throw new AudioSourceCapacityError();
  }
}

/**
 * The bounded working set is full: this is a local, recoverable degradation,
 * not a missing or corrupt source. Callers must not cache it as a permanent
 * read/decode failure or present it as if the file were damaged.
 */
export function isAudioWorkingSetCapacityError(error: unknown): boolean {
  return error instanceof AudioWorkingSetCapacityError;
}

/**
 * One session-owned graph, driven ONLY by the Product Preview master input.
 * AudioContext time schedules samples; it never advances Preview or picks a Shot.
 * Project-range clips may be prepared across one upcoming Shot boundary.
 */
export class ProductPreviewAudioTransport {
  private readonly createContext: () => ProductPreviewAudioContext;
  private readonly readAudio: NonNullable<ProductPreviewAudioTransportOptions['readAudio']>;
  private readonly getAudioInfo: NonNullable<ProductPreviewAudioTransportOptions['getAudioInfo']>;
  private readonly hasAudioInfoProvider: boolean;
  private readonly onWarning: NonNullable<ProductPreviewAudioTransportOptions['onWarning']>;
  private context: ProductPreviewAudioContext | null = null;
  private stopEditorWindow?: () => void;
  private readonly voices = new Map<string, Voice>();
  private readonly bufferCache = new Map<string, AudioBuffer>();
  /** Strong references cover only active/request leases, the idle LRU, and one expiring oversized record. */
  private readonly bufferRecords = new Map<string, DecodedAudioBufferRecord>();
  /** Only IPC/decode work that has actually started is counted in this Map. */
  private readonly reads = new Map<string, Promise<DecodedAudioBufferRecord>>();
  private readonly readTasks = new Map<string, AudioReadTask>();
  private readonly readQueue: AudioReadTask[] = [];
  private readonly waveSources = new Map<string, WaveSourceRecord>();
  private readonly waveSourceCache = new Map<string, WaveSourceRecord>();
  private readonly waveSourceReads = new Map<string, WaveSourceReadState>();
  private readonly sourceInfoCache = new Map<string, AssetPreviewAudioInfoResponse | null>();
  private readonly sourceInfoTasks = new Map<string, Promise<AssetPreviewAudioInfoResponse | null>>();
  private readonly waveStreamDecisions = new Map<string, boolean>();
  private readonly startConsumers = new Map<number, string[]>();
  private cancelStartupPreparation: (() => void) | null = null;
  private cacheBytes = 0;
  private waveSourceCacheBytes = 0;
  private cacheEpoch = 0;
  private recentOversized: DecodedAudioBufferRecord | null = null;
  private recentOversizedTimer: ReturnType<typeof setTimeout> | null = null;
  private peakEstimatedWorkingSetBytes = 0;
  private readTaskSequence = 0;
  private startupGeneration = 0;
  private sourceInfoRefreshPending = false;
  private latestInput: ProductPreviewAudioSyncInput | null = null;
  private latestMasterSnapshot: ProductPreviewAudioMasterSnapshot | null = null;
  private warning: string | null = null;
  private startupWarning = false;
  private disposed = false;

  constructor(options: ProductPreviewAudioTransportOptions = {}) {
    this.createContext = options.createContext ?? (() => new AudioContext({ latencyHint: 'interactive' }));
    this.readAudio = options.readAudio ?? ((request) => window.pandaStage.assets.readAudio(request));
    const getAudioInfo = options.getAudioInfo ?? (typeof window !== 'undefined' && window.pandaStage
      ? window.pandaStage.assets.getAudioInfo
      : undefined);
    this.hasAudioInfoProvider = typeof getAudioInfo === 'function';
    this.getAudioInfo = getAudioInfo ?? (() => Promise.resolve(null));
    this.onWarning = options.onWarning ?? (() => undefined);
  }

  /** Schedule a bounded candidate pass on one existing AudioContext clock.
   * The caller owns the gesture lifetime; abort stops even delayed sources. */
  async auditionEditorWindow(entries: readonly { samples: EditorAudioClipSamples; clip: AudioClip }[],
    window: EditorAuditionWindow, signal: AbortSignal): Promise<boolean> {
    this.stopEditorWindow?.();
    const context = this.context;
    if (!context || signal.aborted || this.disposed || window.endMs <= window.startMs) return false;
    const stop = () => {
      if (this.stopEditorWindow !== stop) return;
      this.stopEditorWindow = undefined;
      signal.removeEventListener('abort', stop);
      for (const { samples } of entries) samples.stop();
    };
    this.stopEditorWindow = stop;
    signal.addEventListener('abort', stop, { once: true });
    try {
      if (context.state === 'suspended') await context.resume();
      if (signal.aborted || this.disposed || this.stopEditorWindow !== stop || this.context !== context || context.state !== 'running') { stop(); return false; }
      const anchor = context.currentTime + .02;
      let scheduled = false;
      for (const { samples, clip } of entries) {
        if (samples.scheduleCandidate?.(clip, window, anchor)) scheduled = true;
      }
      if (!scheduled) stop();
      return scheduled;
    } catch (error) {
      stop();
      throw error;
    }
  }

  /** A scoped lease for the editor's selected clip, using the preview decoder and working set. */
  async readEditorClip(
    input: ProjectAudioAssetContext,
    clip: AudioClip,
    signal: AbortSignal,
    purpose: 'selected' | 'waveform' = 'selected',
  ): Promise<EditorAudioClipSamples | null> {
    const selection = selectionFor(input.project, clip);
    if (!selection || signal.aborted || this.disposed) return null;
    const consumer = `editor-clip:${this.readTaskSequence++}`;
    let generation = 0;
    let source: AudioBufferSourceNode | null = null;
    let gain: GainNode | null = null;
    const stop = (): void => {
      generation += 1;
      if (source) {
        source.onended = null;
        try { source.stop(); } catch { /* The short audition may have ended. */ }
        source.disconnect();
        source.buffer = null;
        source = null;
      }
      gain?.disconnect();
      gain = null;
    };
    const release = (): void => {
      stop();
      this.detachConsumer(consumer);
    };
    signal.addEventListener('abort', release, { once: true });
    let record: DecodedAudioBufferRecord;
    try {
      record = await this.requestBuffer(selection, input, consumer,
        purpose === 'waveform' ? PREFETCH_PRIORITY : CURRENT_PLAYBACK_PRIORITY);
    } catch (error) {
      signal.removeEventListener('abort', release);
      release();
      if (signal.aborted || this.disposed) return null;
      // An explicit long-clip audition can fail its estimated PCM reservation
      // before reading metadata. Consult the same bounded source-info owner
      // so a native file-size refusal isn't misreported as transient memory.
      if (purpose === 'selected' && error instanceof AudioWorkingSetCapacityError) {
        const info = await this.getAudioInfoCached({
          projectRoot: input.projectRoot, assetId: selection.asset.id, sha256: selection.asset.sha256!,
        });
        if (signal.aborted || this.disposed) return null;
        checkSourceCapacity(info);
      }
      throw error;
    }
    if (signal.aborted || this.disposed) return null;

    const play = (context: ProductPreviewAudioContext, when: number, offset: number, duration: number, volume: number, loop = false) => {
      source = context.createBufferSource();
      gain = context.createGain();
      gain.gain.value = audioClipGain(volume);
      source.buffer = record.buffer;
      source.connect(gain);
      gain.connect(context.destination);
      const activeSource = source;
      source.onended = () => { if (source === activeSource) stop(); };
      if (loop) {
        source.loop = true;
        source.loopStart = offset;
        source.loopEnd = offset + duration;
        source.start(when, offset);
      } else source.start(when, offset, duration);
    };
    return {
      buffer: record.buffer,
      sourceStartMs: record.sourceStartMs,
      stop,
      scheduleCandidate: (candidate, window, contextStart) => {
        stop();
        const context = this.context;
        if (!context || context.state !== 'running' || signal.aborted || this.disposed || candidate.muted ||
            candidate.id !== clip.id || candidate.assetId !== clip.assetId || candidate.offsetMs !== clip.offsetMs ||
            candidate.endMs - candidate.startMs !== clip.endMs - clip.startMs || audioClipGain(candidate.volume) === 0) return false;
        const from = Math.max(candidate.startMs, window.startMs), to = Math.min(candidate.endMs, window.endMs);
        const offset = (audioClipSourceTimeMs(candidate, from) - record.sourceStartMs) / 1_000;
        if (to <= from || offset < 0) return false;
        const duration = Math.min((to - from) / 1_000, record.buffer.duration - offset);
        if (duration <= 0) return false;
        play(context, contextStart + (from - window.startMs) / 1_000, offset, duration, candidate.volume);
        return true;
      },
      audition: async (shotTimeMs, loopDurationMs) => {
        stop();
        const context = this.context;
        if (!context || signal.aborted || this.disposed ||
          !isAudioClipActiveAtTime(clip, shotTimeMs) || clip.muted || audioClipGain(clip.volume) === 0) return;
        const intent = generation;
        if (context.state === 'suspended') await context.resume();
        if (signal.aborted || this.disposed || intent !== generation || context.state !== 'running') return;
        const offset = Math.max(0, (audioClipSourceTimeMs(clip, shotTimeMs) - record.sourceStartMs) / 1_000);
        const duration = Math.min(loopDurationMs === undefined ? 0.12 : loopDurationMs / 1000, record.buffer.duration - offset, (clip.endMs - shotTimeMs) / 1_000);
        if (duration <= 0) return;
        play(context, context.currentTime, offset, duration, clip.volume, loopDurationMs !== undefined);
      },
    };
  }

  /**
   * Boundedly reads/decodes the first playback window before Overlay creates its
   * playback anchor. A timeout lets picture continue with the existing warning.
   */
  async prepareForPlayback(
    input: ProductPreviewAudioSyncInput,
    startTimeMs: number,
  ): Promise<ProductPreviewAudioStartPreparationResult> {
    if (this.disposed) return { ready: false, reason: 'cancelled', waitedMs: 0 };
    this.cancelPendingStartPreparation();
    const generation = this.startupGeneration;
    const startedAt = performance.now();
    const clockSample = this.readMasterClockSample(input);
    if (!clockSample || !this.snapshotOwnerMatchesInput(clockSample.snapshot, input)) {
      this.startupWarning = true;
      this.publishWarning();
      return { ready: false, reason: 'failed', waitedMs: 0 };
    }

    const snapshot = this.snapshotAtStart(input, clockSample.snapshot, startTimeMs);
    let plan = this.planFor(input, snapshot, PRODUCT_PREVIEW_AUDIO_LOOKAHEAD_MS, false)
      .sort(prepareVoiceOrder);
    if (plan.length === 0) {
      this.startupWarning = false;
      this.publishWarning();
      return { ready: true, reason: 'no-audio', waitedMs: 0 };
    }

    this.latestInput = input;
    const sourceInfoPreparation = this.hasAudioInfoProvider
      ? this.preflightWaveSourceSizes(plan, input)
      : Promise.resolve();
    const infoBudgetMs = Math.max(0, PRODUCT_PREVIEW_AUDIO_STARTUP_TIMEOUT_MS - (performance.now() - startedAt));
    let infoTimeout: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      sourceInfoPreparation.then(() => true),
      new Promise<boolean>((resolve) => { infoTimeout = setTimeout(() => resolve(false), infoBudgetMs); }),
    ]);
    if (infoTimeout !== undefined) clearTimeout(infoTimeout);
    if (generation !== this.startupGeneration || this.disposed) {
      return { ready: false, reason: 'cancelled', waitedMs: Math.max(0, performance.now() - startedAt) };
    }
    plan = this.planFor(input, snapshot, PRODUCT_PREVIEW_AUDIO_LOOKAHEAD_MS, true)
      .sort(prepareVoiceOrder);
    let context: ProductPreviewAudioContext;
    try {
      context = this.context ??= this.createContext();
    } catch {
      this.startupWarning = true;
      this.publishWarning();
      return { ready: false, reason: 'failed', waitedMs: Math.max(0, performance.now() - startedAt) };
    }
    const assets = new Map<string, { selection: ProductPreviewAudioSelection; priority: number }>();
    for (const item of plan) {
      const assetKey = this.decodedBufferKey(item.selection, input);
      const current = assets.get(assetKey);
      if (!current || item.priority < current.priority) {
        assets.set(assetKey, { selection: item.selection, priority: item.priority });
      }
    }
    const readyCandidates = [...assets.entries()].filter(([, item]) =>
      item.priority < PREFETCH_PRIORITY ||
      this.canFitDecodedBuffer(this.estimatedDecodeBytes(item.selection, context, undefined,
        this.waveProxyRange(item.selection, input))));
    const consumers = readyCandidates.map(([assetKey]) => 'startup:' + generation + ':' + assetKey);
    this.startConsumers.set(generation, consumers);

    const preparations = readyCandidates.map(([, item], index) =>
      this.requestBuffer(item.selection, input, consumers[index]!, item.priority));
    let resume: Promise<void>;
    try {
      resume = context.state === 'suspended' ? context.resume() : Promise.resolve();
    } catch (error) {
      resume = Promise.reject(error);
    }
    const allReady = Promise.all([...preparations, resume]).then(() => 'ready' as const, () => 'failed' as const);
    let cancelPreparation!: () => void;
    const cancelled = new Promise<'cancelled'>((resolve) => {
      cancelPreparation = () => resolve('cancelled');
    });
    this.cancelStartupPreparation = cancelPreparation;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const preparationBudgetMs = Math.max(0,
      PRODUCT_PREVIEW_AUDIO_STARTUP_TIMEOUT_MS - (performance.now() - startedAt));
    const outcome = await Promise.race([
      allReady,
      cancelled,
      new Promise<'timeout'>((resolve) => {
        timeoutId = setTimeout(() => resolve('timeout'), preparationBudgetMs);
      }),
    ]);
    if (timeoutId !== undefined) clearTimeout(timeoutId);
    if (this.cancelStartupPreparation === cancelPreparation) this.cancelStartupPreparation = null;
    this.detachConsumers(consumers);
    this.startConsumers.delete(generation);

    const waitedMs = Math.max(0, performance.now() - startedAt);
    if (outcome === 'cancelled' || generation !== this.startupGeneration || this.disposed) {
      return { ready: false, reason: 'cancelled', waitedMs };
    }
    this.startupWarning = outcome !== 'ready';
    this.publishWarning();
    return { ready: outcome === 'ready', reason: outcome, waitedMs };
  }

  cancelPendingStartPreparation(): void {
    this.startupGeneration += 1;
    this.cancelStartupPreparation?.();
    this.cancelStartupPreparation = null;
    this.detachConsumers([...this.startConsumers.values()].flat());
    this.startConsumers.clear();
  }

  cancelPlaybackImmediately(): void {
    if (this.disposed) return;
    this.cancelPendingStartPreparation();
    this.clearVoices();
  }

  sync(input: ProductPreviewAudioSyncInput): void {
    if (this.disposed) return;
    const previous = this.latestInput;
    const previousSnapshot = this.latestMasterSnapshot;
    this.latestInput = input;
    const clockSample = this.readMasterClockSample(input);
    const snapshot = clockSample?.snapshot ?? null;
    this.latestMasterSnapshot = snapshot;
    const projectChanged = previous &&
      (previous.projectRoot !== input.projectRoot || previous.project.id !== input.project.id);
    const snapshotOwnerChanged = previousSnapshot !== null &&
      (!snapshot || !this.sameSnapshotOwner(previousSnapshot, snapshot));
    const selectedShotChanged = input.range === 'shot' && previous?.shot?.id !== input.shot?.id;

    if (projectChanged) {
      this.cacheEpoch += 1;
      this.sourceInfoCache.clear();
      this.sourceInfoTasks.clear();
      this.waveStreamDecisions.clear();
      this.discardObsoleteReadWork();
    }
    if (projectChanged || selectedShotChanged || previous?.range !== input.range ||
        previous?.seekRevision !== input.seekRevision || previous?.playing !== input.playing || snapshotOwnerChanged ||
        previous?.playbackWindow?.startMs !== input.playbackWindow?.startMs || previous?.playbackWindow?.endMs !== input.playbackWindow?.endMs) {
      this.clearVoices();
    }
    if (projectChanged) this.clearRetainedBuffers();
    if (!clockSample || !snapshot || !this.snapshotMatchesInput(snapshot, input) || !input.playing || !input.shot) {
      this.clearVoices();
      this.publishWarning();
      return;
    }

    const position = this.masterPosition(snapshot, input);
    const candidatePlan = this.planFor(input, snapshot, PRODUCT_PREVIEW_AUDIO_LOOKAHEAD_MS, false)
      .sort(prepareVoiceOrder);
    if (this.hasAudioInfoProvider) void this.preflightWaveSourceSizes(candidatePlan, input, true);
    const pendingSourceSize = this.hasAudioInfoProvider && candidatePlan.some((item) => this.needsWaveSourceSize(item.selection, input) &&
      !this.waveStreamDecisions.has(this.assetKey(item.selection, input)) &&
      this.sourceInfoTasks.has(this.sourceInfoKey({ projectRoot: input.projectRoot,
        assetId: item.selection.asset.id, sha256: item.selection.asset.sha256! })));
    const planned = this.planFor(input, snapshot, PRODUCT_PREVIEW_AUDIO_LOOKAHEAD_MS, !pendingSourceSize)
      .sort(prepareVoiceOrder);
    const desired = new Set(planned.map((item) => this.voiceKey(item, input.range)));
    for (const [key, voice] of this.voices) {
      if (!desired.has(key)) {
        this.releaseVoice(voice, false);
        this.voices.delete(key);
      }
    }

    for (const item of planned) {
      const key = this.voiceKey(item, input.range);
      let voice = this.voices.get(key);
      if (voice && (voice.state === 'started' || voice.state === 'scheduled') &&
          clockSample.audioContextTime !== null && clockSample.audioContextTime !== undefined &&
          voice.startedAt !== undefined && voice.masterAtStart !== undefined) {
        if (voice.state === 'scheduled' && clockSample.audioContextTime >= voice.startedAt) {
          voice.state = 'started';
        }
        const expectedMasterTime = voice.masterAtStart +
          (clockSample.audioContextTime - voice.startedAt) * 1_000 * (snapshot.playbackRate ?? 1);
        if (Math.abs(expectedMasterTime - position) > PRODUCT_PREVIEW_AUDIO_DRIFT_MS) {
          this.releaseVoice(voice, false);
          this.voices.delete(key);
          voice = undefined;
        }
      }
      if (voice?.gain) {
        const scale = snapshot.volume ?? 1, rate = snapshot.playbackRate ?? 1;
        if (voice.envelopeScale !== undefined && scale !== voice.envelopeScale &&
          voice.startedAt !== undefined && voice.masterAtStart !== undefined && clockSample.audioContextTime !== null) {
          const startAt = Math.max(clockSample.audioContextTime, voice.startedAt);
          schedulePreviewEnvelope(voice, startAt, voice.masterAtStart + (startAt - voice.startedAt) * 1000 * rate, rate, scale);
        }
        if (voice.envelopeScale === undefined)
          voice.gain.gain.value = audioClipGain(item.selection.clip.volume) * gainEnvelopeAt(item.selection.clip.gainEnvelope, position) * scale;
      }
      if (!voice) {
        voice = {
          ...item,
          key,
          consumerId: `voice:${key}`,
          state: 'waiting',
          projectRoot: snapshot.projectRoot,
          projectId: snapshot.projectId,
          range: snapshot.range,
          clockGeneration: snapshot.clockGeneration,
        };
        this.voices.set(key, voice);
      } else {
        voice.selection = item.selection;
        voice.shot = item.shot;
        voice.shotStartMs = item.shotStartMs;
        voice.clipStartMasterMs = item.clipStartMasterMs;
        voice.clipEndMasterMs = item.clipEndMasterMs;
        voice.priority = item.priority;
        this.updateConsumerPriority(voice.consumerId, voice.priority);
      }
    }
    this.retryCapacityDeferredVoices();
    this.pumpReadQueue();
    this.pump();
    this.publishWarning();
  }

  dispose(): void {
    this.stopEditorWindow?.();
    if (this.disposed) return;
    this.disposed = true;
    this.cancelPendingStartPreparation();
    this.cacheEpoch += 1;
    this.latestInput = null;
    this.latestMasterSnapshot = null;
    this.clearVoices();
    this.clearRetainedBuffers();
    this.sourceInfoCache.clear();
    this.sourceInfoTasks.clear();
    this.waveStreamDecisions.clear();
    for (const task of [...this.readQueue]) this.dropQueuedTask(task, new Error('Audio transport disposed.'));
    if (this.context) void this.context.close().catch(() => undefined);
    this.context = null;
  }

  getWorkingSetSnapshot(): ProductPreviewAudioWorkingSetSnapshot {
    const records = [...new Set(this.bufferRecords.values())];
    const activeRecords = records.filter((record) => record.voiceLeases.size > 0);
    const tasks = [...this.readTasks.values()];
    return {
      contextState: this.context?.state ?? 'unavailable',
      actualInFlightReadCount: tasks.filter((task) => task.status === 'reading' && !task.waveProxyRange).length +
        [...this.waveSourceReads.values()].filter((read) => read.status === 'reading').length,
      inFlightDecodeCount: tasks.filter((task) => task.status === 'decoding').length,
      inFlightCompressedBytes: this.inFlightCompressedBytes(),
      inFlightSourceReadBytes: this.inFlightSourceReadBytes(),
      decodeInputCopyBytes: this.decodeInputCopyBytes(),
      retainedWaveSourceBytes: this.waveSourceBytes(),
      sourceReadReservationBytes: this.sourceReadReservationsBytes(),
      waveSourceCacheEntries: this.waveSourceCache.size,
      waveSourceCacheBytes: this.waveSourceCacheBytes,
      queuedTaskCount: this.readQueue.length,
      deferredFutureVoiceCount: [...this.voices.values()].filter((voice) => voice.capacityDeferred).length,
      decodeReservationBytes: this.decodeReservationsBytes(),
      retainedUniquePcmBytes: records.reduce((sum, record) => sum + record.bytes, 0),
      activeUniquePcmBytes: activeRecords.reduce((sum, record) => sum + record.bytes, 0),
      activeSourceCount: [...this.voices.values()].filter((voice) => Boolean(voice.source && voice.bufferRecord)).length,
      idleLruEntries: this.bufferCache.size,
      idleLruBytes: this.cacheBytes,
      recentOversizedEntries: this.recentOversized ? 1 : 0,
      recentOversizedPcmBytes: this.recentOversized?.bytes ?? 0,
      workingSetLimitBytes: PRODUCT_PREVIEW_AUDIO_WORKING_SET_BYTES,
      estimatedWorkingSetBytes: this.estimatedWorkingSetBytes(),
      peakEstimatedWorkingSetBytes: this.peakEstimatedWorkingSetBytes,
    };
  }

  private pump(): void {
    if (this.disposed || !this.latestInput?.playing) return;
    const waiting = [...this.voices.entries()]
      .filter(([, voice]) => voice.state === 'waiting' && !voice.capacityDeferred)
      .sort((left, right) => left[1].priority - right[1].priority ||
        left[1].clipStartMasterMs - right[1].clipStartMasterMs);
    for (const [key, voice] of waiting) {
      const input = this.latestInput;
      const sourceAssetKey = input ? this.assetKey(voice.selection, input) : null;
      if (this.sourceInfoRefreshPending && sourceAssetKey && !this.waveStreamDecisions.has(sourceAssetKey) &&
          voice.selection.asset.mimeType === 'audio/wav' &&
          (voice.selection.asset.durationMs ?? 0) >= PRODUCT_PREVIEW_AUDIO_WAV_PROXY_MIN_SOURCE_MS) continue;
      voice.state = 'loading';
      const assetKey = input ? this.decodedBufferKey(voice.selection, input) : null;
      const preparedRecord = assetKey ? this.getRetainedRecord(assetKey) : undefined;
      const taskKey = assetKey ? this.cacheEpoch + '\u0000' + assetKey : null;
      const sharedInFlightTask = taskKey ? this.readTasks.has(taskKey) : false;
      if (preparedRecord && this.context?.state === 'running') {
        // Prepared startup buffers must reach Web Audio in the same Overlay
        // commit as the master anchor, before React can defer its passive sync.
        this.startVoiceWithBuffer(key, voice, preparedRecord);
      } else if (voice.priority >= PREFETCH_PRIORITY && !sharedInFlightTask &&
          !this.canFitDecodedBuffer(this.estimatedDecodeBytes(voice.selection, this.context, undefined,
            this.latestInput ? this.waveProxyRange(voice.selection, this.latestInput) : null))) {
        voice.state = 'waiting';
        voice.capacityDeferred = true;
      } else {
        void this.startVoice(key, voice);
      }
    }
    this.pumpReadQueue();
  }

  private async startVoice(key: string, voice: Voice): Promise<void> {
    try {
      const input = this.latestInput;
      if (!input) return;
      const record = await this.requestBuffer(
        voice.selection,
        input,
        voice.consumerId,
        voice.priority,
      );
      let clockSample = this.currentClockSampleForVoice(key, voice);
      if (!clockSample && this.isCurrentOwner(key, voice)) {
        voice.state = 'waiting';
        return;
      }
      if (!clockSample) return;

      const context = this.context!;
      if (context.state === 'suspended') await context.resume();
      clockSample = this.currentClockSampleForVoice(key, voice);
      if (!clockSample && this.isCurrentOwner(key, voice)) {
        voice.state = 'waiting';
        return;
      }
      if (!clockSample) return;
      if (context.state !== 'running') throw new Error('Audio context unavailable.');
      this.startVoiceWithBuffer(key, voice, record, clockSample);
    } catch (error) {
      if (!this.isCurrentOwner(key, voice)) return;
      if (error instanceof AudioWorkingSetCapacityError && voice.priority >= PREFETCH_PRIORITY) {
        voice.state = 'waiting';
        voice.capacityDeferred = true;
        this.publishWarning();
        return;
      }
      voice.capacityFailed = error instanceof AudioWorkingSetCapacityError;
      voice.state = 'failed';
      this.publishWarning();
    } finally {
      this.detachConsumer(voice.consumerId);
    }
  }

  private startVoiceWithBuffer(
    key: string,
    voice: Voice,
    record: DecodedAudioBufferRecord,
    sampledClock?: ProductPreviewAudioClockSample,
  ): void {
    const clockSample = sampledClock ?? this.currentClockSampleForVoice(key, voice);
    if (!clockSample && this.isCurrentOwner(key, voice)) {
      voice.state = 'waiting';
      return;
    }
    if (!clockSample) return;

    try {
      const input = this.latestInput;
      const context = this.context;
      if (!input || !context || context.state !== 'running') {
        voice.state = 'waiting';
        return;
      }
      const snapshot = clockSample.snapshot;
      const position = this.masterPosition(snapshot, input);
      if (!this.insidePlaybackWindow(position, input) || position >= voice.clipEndMasterMs ||
          position + PRODUCT_PREVIEW_AUDIO_LOOKAHEAD_MS < voice.clipStartMasterMs ||
          input.playbackWindow && voice.clipStartMasterMs >= input.playbackWindow.endMs) {
        voice.state = 'ended';
        return;
      }
      const shotLocalTime = this.shotLocalTime(snapshot, voice, input);
      if (shotLocalTime >= voice.selection.clip.endMs) {
        voice.state = 'ended';
        return;
      }

      const audioNow = clockSample.audioContextTime ?? context.currentTime;
      const deltaMs = voice.clipStartMasterMs - position;
      const playbackRate = snapshot.playbackRate ?? 1;
      const scheduledAt = audioNow + Math.max(0, deltaMs) / (1_000 * playbackRate);
      const clip = voice.selection.clip;
      let clipRate = clip.playbackRate ?? 1;
      const activeFromMs = Math.max(shotLocalTime, clip.startMs);
      let buffer = record.buffer;
      let offsetMs: number;
      if (clip.reverse) {
        if (!context.createBuffer || clip.sourceEndMs === undefined) throw new Error('Reverse audio is unavailable.');
        const first = Math.max(0, Math.round((clip.offsetMs - record.sourceStartMs) * buffer.sampleRate / 1000));
        const last = Math.min(buffer.length, Math.round((clip.sourceEndMs - record.sourceStartMs) * buffer.sampleRate / 1000));
        const reverseBytes = (last - first) * buffer.numberOfChannels * 4;
        if (last <= first || this.estimatedWorkingSetBytes() + reverseBytes > PRODUCT_PREVIEW_AUDIO_WORKING_SET_BYTES)
          throw new AudioWorkingSetCapacityError();
        buffer = reversePreviewPcm(buffer, first, last, (channels, frames, rate) => context.createBuffer!(channels, frames, rate));
        voice.reversePcmBytes = reverseBytes;
        offsetMs = (activeFromMs - clip.startMs) * clipRate;
      } else {
        const sourceTimeMs = deltaMs > 0 ? clip.offsetMs : productPreviewSourceTimeMs(shotLocalTime, clip, voice.selection.asset);
        offsetMs = Math.max(0, sourceTimeMs - record.sourceStartMs);
      }
      // WebAudio duration is in source samples, not master-clock time. Even
      // if the visual loop RAF is late, the native source must stop at the
      // half-open local range end (also for retimed and reversed clips).
      const remainingWindowMs = input.playbackWindow
        ? input.playbackWindow.endMs - Math.max(position, voice.clipStartMasterMs) : Infinity;
      let durationMs = Math.min(
        (clip.endMs - activeFromMs) * clipRate,
        remainingWindowMs * clipRate,
        buffer.duration * 1_000 - offsetMs,
      );
      if (durationMs <= 0) { voice.reversePcmBytes = undefined; voice.state = 'ended'; return; }
      if (clip.preservePitch && clipRate !== 1 && context.createBuffer) {
        const size = Math.max(1, Math.ceil(durationMs * buffer.sampleRate / (1000 * clipRate))) * buffer.numberOfChannels * 4;
        if (this.estimatedWorkingSetBytes() + size > PRODUCT_PREVIEW_AUDIO_WORKING_SET_BYTES) {
          throw new AudioWorkingSetCapacityError();
        }
        buffer = previewSpeechTempo(buffer, offsetMs, durationMs, clipRate,
          (channels, length, hz) => context.createBuffer!(channels, length, hz));
        voice.reversePcmBytes = size;
        offsetMs = 0;
        durationMs = buffer.duration * 1000;
        clipRate = 1;
      }

      const source = context.createBufferSource();
      voice.source = source;
      const gain = context.createGain();
      voice.gain = gain;
      record.voiceLeases.add(key);
      voice.bufferRecord = record;
      if (record.waveSourceKey && this.waveSources.has(record.waveSourceKey)) {
        this.acquireWaveSourceLease(this.waveSources.get(record.waveSourceKey)!, key);
        voice.waveSourceLeaseKey = record.waveSourceKey;
      }
      this.removeIdleRecord(record);
      source.buffer = buffer;
      if (playbackRate * clipRate !== 1) source.playbackRate.value = playbackRate * clipRate;
      gain.gain.value = audioClipGain(voice.selection.clip.volume) * gainEnvelopeAt(voice.selection.clip.gainEnvelope, deltaMs > 0 ? voice.clipStartMasterMs : position) * (snapshot.volume ?? 1);
      source.connect(gain);
      gain.connect(context.destination);
      voice.startedAt = scheduledAt;
      voice.masterAtStart = deltaMs > 0 ? voice.clipStartMasterMs : position;
      schedulePreviewEnvelope(voice, scheduledAt, voice.masterAtStart, playbackRate, snapshot.volume ?? 1);
      source.onended = () => {
        if (this.voices.get(key) !== voice) return;
        this.releaseVoice(voice);
        voice.state = 'ended';
        this.voices.delete(key);
      };
      source.start(scheduledAt, offsetMs / 1_000, durationMs / 1_000);
      voice.state = scheduledAt > audioNow ? 'scheduled' : 'started';
      this.startupWarning = false;
      this.publishWarning();
    } catch (error) {
      this.releaseVoice(voice, false);
      if (!this.isCurrentOwner(key, voice)) return;
      voice.capacityFailed = error instanceof AudioWorkingSetCapacityError;
      voice.state = 'failed';
      this.publishWarning();
    }
  }

  private readMasterClockSample(input: ProductPreviewAudioSyncInput): ProductPreviewAudioClockSample | null {
    const sampledAtMs = performance.now();
    if (!Number.isFinite(sampledAtMs)) return null;
    let snapshot: ProductPreviewAudioMasterSnapshot;
    try {
      snapshot = input.readMasterSnapshot(sampledAtMs);
    } catch {
      return null;
    }
    const audioContextTime = this.context?.currentTime ?? null;
    if (!Number.isFinite(snapshot.timeMs) || snapshot.sampledAtMs !== sampledAtMs ||
        !Number.isFinite(snapshot.clockGeneration) ||
        (snapshot.projectTimeMs !== undefined && snapshot.projectTimeMs !== null &&
          !Number.isFinite(snapshot.projectTimeMs))) return null;
    return { snapshot, audioContextTime };
  }

  private snapshotOwnerMatchesInput(snapshot: ProductPreviewAudioMasterSnapshot, input: ProductPreviewAudioSyncInput): boolean {
    return snapshot.projectRoot === input.projectRoot && snapshot.projectId === input.project.id &&
      snapshot.range === input.range;
  }

  private snapshotMatchesInput(snapshot: ProductPreviewAudioMasterSnapshot, input: ProductPreviewAudioSyncInput): boolean {
    if (!this.snapshotOwnerMatchesInput(snapshot, input) || snapshot.playing !== input.playing) return false;
    if (input.range === 'shot') return snapshot.shotId === (input.shot?.id ?? null);
    return snapshot.shotId === null
      ? input.project.shots.length === 0
      : input.project.shots.some((shot) => shot.id === snapshot.shotId);
  }

  private sameSnapshotOwner(left: ProductPreviewAudioMasterSnapshot, right: ProductPreviewAudioMasterSnapshot): boolean {
    return left.projectRoot === right.projectRoot && left.projectId === right.projectId &&
      left.range === right.range && left.playing === right.playing &&
      left.clockGeneration === right.clockGeneration &&
      (left.range === 'project' || left.shotId === right.shotId);
  }

  private isCurrentOwner(key: string, voice: Voice): boolean {
    return !this.disposed && this.voices.get(key) === voice && this.latestInput?.playing === true;
  }

  private currentClockSampleForVoice(key: string, voice: Voice): ProductPreviewAudioClockSample | null {
    const input = this.latestInput;
    if (!input || !this.isCurrentOwner(key, voice)) return null;
    const sample = this.readMasterClockSample(input);
    const snapshot = sample?.snapshot;
    if (!snapshot || !this.snapshotMatchesInput(snapshot, input) || !snapshot.playing ||
        snapshot.projectRoot !== voice.projectRoot || snapshot.projectId !== voice.projectId ||
        snapshot.range !== voice.range || snapshot.clockGeneration !== voice.clockGeneration) return null;
    const position = this.masterPosition(snapshot, input);
    if (!this.insidePlaybackWindow(position, input)) return null;
    if (input.range === 'shot') return snapshot.shotId === voice.shot.id ? sample : null;
    if (!input.project.shots.some((shot) => shot.id === voice.shot.id) ||
        position < voice.clipStartMasterMs - PRODUCT_PREVIEW_AUDIO_LOOKAHEAD_MS ||
        position >= voice.clipEndMasterMs) return null;
    return sample;
  }

  private requestBuffer(
    selection: ProductPreviewAudioSelection,
    input: ProjectAudioAssetContext,
    consumerId: string,
    priority: number,
  ): Promise<DecodedAudioBufferRecord> {
    const assetKey = this.decodedBufferKey(selection, input);
    const sourceAssetKey = this.assetKey(selection, input);
    const waveProxyRange = this.waveProxyRange(selection, input);
    const retained = this.getRetainedRecord(assetKey);
    if (retained) {
      this.acquireConsumerLease(retained, consumerId);
      return Promise.resolve(retained);
    }
    const taskKey = this.cacheEpoch + '\u0000' + assetKey;
    let task = this.readTasks.get(taskKey);
    if (task) {
      task.consumers.add(consumerId);
      this.waveSourceReads.get(task.sourceAssetKey)?.consumers.add(consumerId);
      task.priority = Math.min(task.priority, priority);
      this.sortReadQueue();
      this.pumpReadQueue();
      return task.promise;
    }

    if (this.readQueue.length >= PRODUCT_PREVIEW_AUDIO_MAX_QUEUED_TASKS) {
      return Promise.reject(new AudioWorkingSetCapacityError());
    }

    let resolve!: (record: DecodedAudioBufferRecord) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<DecodedAudioBufferRecord>((yes, no) => { resolve = yes; reject = no; });
    task = {
      key: taskKey,
      assetKey,
      sourceAssetKey,
      selection,
      request: {
        projectRoot: input.projectRoot,
        assetId: selection.asset.id,
        sha256: selection.asset.sha256!,
      },
      epoch: this.cacheEpoch,
      priority,
      sequence: this.readTaskSequence++,
      status: 'queued',
      consumers: new Set([consumerId]),
      promise,
      resolve,
      reject,
      readByteLength: 0,
      readReservationBytes: 0,
      additionalInFlightCompressedBytes: 0,
      decodeReservationBytes: 0,
      waveProxyRange,
    };
    this.readTasks.set(taskKey, task);
    this.readQueue.push(task);
    this.sortReadQueue();
    this.pumpReadQueue();
    return promise;
  }

  private pumpReadQueue(): void {
    if (this.disposed) return;
    while (this.reads.size < PRODUCT_PREVIEW_AUDIO_MAX_READS && this.readQueue.length > 0) {
      const eligibleIndex = this.readQueue.findIndex((task) =>
        task.priority < PREFETCH_PRIORITY || this.reads.size < PRODUCT_PREVIEW_AUDIO_MAX_READS - 1);
      if (eligibleIndex < 0) return;
      const [task] = this.readQueue.splice(eligibleIndex, 1);
      if (!task) continue;
      if (task.consumers.size === 0) {
        this.dropQueuedTask(task, new Error('Obsolete queued audio read.'));
        continue;
      }
      let context: ProductPreviewAudioContext;
      try {
        context = this.context ??= this.createContext();
      } catch (error) {
        this.dropQueuedTask(task, error instanceof Error ? error : new Error('Audio context unavailable.'));
        continue;
      }
      const reservation = this.estimatedDecodeBytes(task.selection, context, undefined, task.waveProxyRange);
      if (!this.reserveTaskBytes(task, reservation)) {
        if (task.priority < PREFETCH_PRIORITY) this.cancelPrewarmForCapacity(reservation);
        if (!this.reserveTaskBytes(task, reservation)) {
          this.dropQueuedTask(task, new AudioWorkingSetCapacityError());
          continue;
        }
      }
      task.status = 'reading';
      this.runReadTask(task, context);
    }
  }

  private runReadTask(task: AudioReadTask, context: ProductPreviewAudioContext): void {
    this.reads.set(task.key, task.promise);
    void this.decodeReadTask(task, context).then((record) => {
      this.finishReadTask(task);
      task.resolve(record);
    }, (error: unknown) => {
      this.finishReadTask(task);
      task.reject(error);
    });
  }

  private async decodeReadTask(
    task: AudioReadTask,
    context: ProductPreviewAudioContext,
  ): Promise<DecodedAudioBufferRecord> {
    let sourceBytes: Uint8Array;
    let waveProxy: WaveAudioPreviewProxy | null = null;
    let waveSource: WaveSourceRecord | null = null;
    if (task.waveProxyRange) {
      waveSource = await this.requestWaveSource(task);
      if (this.disposed || task.epoch !== this.cacheEpoch) throw new Error('Obsolete audio read.');
      if (task.cancelBeforeDecode) throw new AudioWorkingSetCapacityError();
      waveProxy = this.createWavePreviewProxy(waveSource.bytes, task.waveProxyRange, context.sampleRate);
      sourceBytes = waveSource.bytes;
    } else {
      const expectedByteLength = await this.readAudioInfoByteLength(task);
      if (this.disposed || task.epoch !== this.cacheEpoch) throw new Error('Obsolete audio read.');
      if (task.cancelBeforeDecode) throw new AudioWorkingSetCapacityError();
      if (task.consumers.size === 0) throw new Error('Obsolete audio read.');
      if (expectedByteLength !== null) this.reserveReadBytes(task, expectedByteLength);
      const response = await this.readAudio(task.request);
      if (this.disposed || task.epoch !== this.cacheEpoch) throw new Error('Obsolete audio read.');
      checkSourceCapacity(response);
      if (!response.ok || response.status !== 'ready') throw new Error('Audio read failed.');
      if (response.assetId !== task.request.assetId || response.mimeType !== task.selection.asset.mimeType) {
        throw new Error('Audio source metadata changed while reading.');
      }
      this.setReadResultByteLength(task, response.byteLength ?? response.bytes.byteLength);
      this.updatePeakWorkingSet();
      if (task.cancelBeforeDecode) throw new AudioWorkingSetCapacityError();
      // A current read may finish after Pause/Seek cancels its last consumer.
      // Decode it into the bounded idle LRU so an immediate Replay can reuse
      // the validated bytes; future prewarm work with no consumer is discarded.
      if (task.consumers.size === 0 && task.priority >= PREFETCH_PRIORITY) {
        throw new Error('Obsolete queued audio decode.');
      }
      sourceBytes = response.bytes;
    }

    const decodeBytes = waveProxy?.bytes ?? sourceBytes;
    task.additionalInFlightCompressedBytes = waveProxy?.bytes.byteLength ?? 0;
    const decodeInput = decodeBytes.byteOffset === 0 &&
      decodeBytes.buffer instanceof ArrayBuffer &&
      decodeBytes.byteLength === decodeBytes.buffer.byteLength
      ? decodeBytes.buffer
      : Uint8Array.from(decodeBytes).buffer;
    if (decodeInput !== decodeBytes.buffer) {
      task.additionalInFlightCompressedBytes += decodeBytes.byteLength;
    }
    this.updatePeakWorkingSet();
    const mediaEstimate = this.estimatedDecodeBytes(task.selection, context, decodeBytes);
    if (!this.reserveTaskBytes(task, mediaEstimate)) {
      if (task.priority < PREFETCH_PRIORITY) this.cancelPrewarmForCapacity(mediaEstimate);
      if (!this.reserveTaskBytes(task, mediaEstimate)) throw new AudioWorkingSetCapacityError();
    }
    task.status = 'decoding';
    const buffer = await context.decodeAudioData(decodeInput);
    if (this.disposed || task.epoch !== this.cacheEpoch) throw new Error('Obsolete decode.');
    const bytes = this.bufferBytes(buffer);
    if (!this.reserveTaskBytes(task, bytes)) {
      task.decodeReservationBytes = bytes;
      this.updatePeakWorkingSet();
      throw new AudioWorkingSetCapacityError();
    }
    const record: DecodedAudioBufferRecord = {
      key: task.assetKey,
      buffer,
      bytes,
      sourceStartMs: waveProxy?.sourceStartMs ?? 0,
      ...(waveProxy && waveSource ? { waveSourceKey: waveSource.key } : {}),
      epoch: task.epoch,
      voiceLeases: new Set(),
      consumerLeases: new Set(task.consumers),
      idleExpiresAtMs: null,
    };
    task.decodeReservationBytes = 0;
    this.bufferRecords.set(record.key, record);
    this.updatePeakWorkingSet();
    if (record.consumerLeases.size === 0) this.retainIdleRecord(record);
    return record;
  }

  private preflightWaveSourceSizes(
    plan: PlannedVoice[],
    input: ProductPreviewAudioSyncInput,
    refreshPlanWhenReady = false,
  ): Promise<void> {
    const candidates = new Map<string, ProductPreviewAudioSelection>();
    for (const item of plan) {
      if (!this.needsWaveSourceSize(item.selection, input)) continue;
      candidates.set(this.assetKey(item.selection, input), item.selection);
    }
    if (candidates.size === 0) return Promise.resolve();

    const requests = [...candidates.values()].map((selection) => ({
      projectRoot: input.projectRoot,
      assetId: selection.asset.id,
      sha256: selection.asset.sha256!,
    }));
    const hasUncachedSourceInfo = requests.some((request) => !this.sourceInfoCache.has(this.sourceInfoKey(request)));
    const tasks = requests.map((request) => this.getAudioInfoCached(request));
    const ready = Promise.all(tasks).then(() => undefined);
    if (refreshPlanWhenReady && hasUncachedSourceInfo && !this.sourceInfoRefreshPending) {
      this.sourceInfoRefreshPending = true;
      void ready.finally(() => {
        this.sourceInfoRefreshPending = false;
        if (this.disposed) return;
        const latestInput = this.latestInput;
        if (latestInput?.playing) this.sync(latestInput);
      });
    }
    return ready;
  }

  private needsWaveSourceSize(selection: ProductPreviewAudioSelection, input: ProductPreviewAudioSyncInput): boolean {
    const { asset, clip } = selection;
    return asset.mimeType === 'audio/wav' &&
      (asset.durationMs ?? 0) >= PRODUCT_PREVIEW_AUDIO_WAV_PROXY_MIN_SOURCE_MS &&
      clip.endMs - clip.startMs > PRODUCT_PREVIEW_AUDIO_WAV_PROXY_MAX_CLIP_MS &&
      this.waveProxyRange(selection, input) === null;
  }

  private sourceInfoKey(request: Pick<AssetPreviewAudioReadRequest, 'projectRoot' | 'assetId' | 'sha256'>): string {
    return [request.projectRoot, request.assetId, request.sha256].join('\u0000');
  }

  private getAudioInfoCached(request: AssetPreviewAudioReadRequest): Promise<AssetPreviewAudioInfoResponse | null> {
    const key = this.sourceInfoKey(request);
    if (this.sourceInfoCache.has(key)) return Promise.resolve(this.sourceInfoCache.get(key) ?? null);
    const pending = this.sourceInfoTasks.get(key);
    if (pending) return pending;

    const epoch = this.cacheEpoch;
    const task = Promise.resolve().then(() => this.getAudioInfo(request)).catch(() => null).then((info) => {
      if (!this.disposed && epoch === this.cacheEpoch) this.sourceInfoCache.set(key, info);
      return info;
    }).finally(() => {
      if (this.sourceInfoTasks.get(key) === task) this.sourceInfoTasks.delete(key);
    });
    this.sourceInfoTasks.set(key, task);
    return task;
  }

  private cachedSourceByteLength(selection: ProductPreviewAudioSelection, input: ProductPreviewAudioSyncInput): number | null {
    const key = this.sourceInfoKey({ projectRoot: input.projectRoot,
      assetId: selection.asset.id, sha256: selection.asset.sha256! });
    const info = this.sourceInfoCache.get(key);
    return info?.ok === true && info.assetId === selection.asset.id && info.mimeType === selection.asset.mimeType
      ? info.byteLength
      : null;
  }

  private async readAudioInfoByteLength(task: AudioReadTask): Promise<number | null> {
    const info = await this.getAudioInfoCached(task.request);
    if (!info) return null;
    checkSourceCapacity(info);
    if (!info.ok || info.assetId !== task.request.assetId || info.mimeType !== task.selection.asset.mimeType) {
      throw new Error('Audio source information is unavailable.');
    }
    task.request = { ...task.request, expectedByteLength: info.byteLength };
    return info.byteLength;
  }

  private reserveReadBytes(task: AudioReadTask, byteLength: number): void {
    const target = Math.max(0, Math.ceil(byteLength));
    const delta = target - task.readReservationBytes;
    if (delta > 0 && !this.makeWorkingSetRoom(delta)) throw new AudioWorkingSetCapacityError();
    task.readReservationBytes = target;
    this.updatePeakWorkingSet();
  }

  private setReadResultByteLength(task: AudioReadTask, byteLength: number): void {
    const actual = Math.max(0, Math.ceil(byteLength));
    const delta = actual - task.readReservationBytes;
    if (delta > 0 && !this.makeWorkingSetRoom(delta)) throw new AudioWorkingSetCapacityError();
    task.readByteLength = actual;
    task.readReservationBytes = 0;
    this.updatePeakWorkingSet();
  }

  private async requestWaveSource(task: AudioReadTask): Promise<WaveSourceRecord> {
    const cached = this.getWaveSource(task.sourceAssetKey);
    if (cached) {
      for (const consumerId of task.consumers) this.acquireWaveSourceLease(cached, consumerId);
      return cached;
    }
    let state = this.waveSourceReads.get(task.sourceAssetKey);
    if (!state) {
      let resolve!: (record: WaveSourceRecord) => void;
      let reject!: (reason: unknown) => void;
      const promise = new Promise<WaveSourceRecord>((yes, no) => { resolve = yes; reject = no; });
      state = {
        key: task.sourceAssetKey,
        epoch: task.epoch,
        selection: task.selection,
        request: task.request,
        consumers: new Set(task.consumers),
        status: 'inspecting',
        reservedBytes: 0,
        readByteLength: 0,
        promise,
        resolve,
        reject,
      };
      this.waveSourceReads.set(state.key, state);
      void this.loadWaveSource(state);
    } else {
      for (const consumerId of task.consumers) state.consumers.add(consumerId);
    }
    const record = await state.promise;
    if (task.epoch !== this.cacheEpoch || this.disposed) throw new Error('Obsolete audio read.');
    for (const consumerId of task.consumers) this.acquireWaveSourceLease(record, consumerId);
    return record;
  }

  private async loadWaveSource(state: WaveSourceReadState): Promise<void> {
    try {
      const info = await this.getAudioInfoCached(state.request);
      checkSourceCapacity(info);
      if (info && (!info.ok || info.assetId !== state.request.assetId || info.mimeType !== state.selection.asset.mimeType)) {
        throw new Error('Audio source information is unavailable.');
      }
      if (info) {
        const additionalBytes = Math.max(0, info.byteLength - state.reservedBytes);
        if (additionalBytes > 0 && !this.makeWorkingSetRoom(additionalBytes)) {
          throw new AudioWorkingSetCapacityError();
        }
        state.reservedBytes = info.byteLength;
        state.request = { ...state.request, expectedByteLength: info.byteLength };
        this.updatePeakWorkingSet();
      }
      if (state.cancelWhenComplete || state.epoch !== this.cacheEpoch || this.disposed) {
        throw new Error('Obsolete audio read.');
      }
      state.status = 'reading';
      let readResult: Promise<AssetPreviewAudioReadResponse>;
      try {
        readResult = Promise.resolve(this.readAudio(state.request));
      } catch (error) {
        readResult = Promise.reject(error);
      }
      const response = await readResult;
      checkSourceCapacity(response);
      if (!response.ok || response.status !== 'ready' || response.assetId !== state.request.assetId ||
          response.mimeType !== state.selection.asset.mimeType) {
        throw new Error('Audio read failed.');
      }
      const actualBytes = response.byteLength ?? response.bytes.byteLength;
      const additionalBytes = Math.max(0, actualBytes - state.reservedBytes);
      if (additionalBytes > 0 && !this.makeWorkingSetRoom(additionalBytes)) {
        throw new AudioWorkingSetCapacityError();
      }
      state.readByteLength = actualBytes;
      state.reservedBytes = 0;
      this.updatePeakWorkingSet();
      if (state.cancelWhenComplete || state.epoch !== this.cacheEpoch || this.disposed || state.consumers.size === 0) {
        throw new Error('Obsolete audio read.');
      }
      const metadata = readWaveMetadata(response.bytes);
      if (!metadata) throw new Error('WAV source metadata is invalid.');
      const record: WaveSourceRecord = {
        key: state.key,
        bytes: response.bytes,
        metadata,
        epoch: state.epoch,
        consumerLeases: new Set(state.consumers),
        idleExpiresAtMs: null,
        expiryTimer: null,
      };
      this.waveSources.set(record.key, record);
      state.readByteLength = 0;
      this.waveSourceReads.delete(state.key);
      this.updatePeakWorkingSet();
      state.resolve(record);
    } catch (error) {
      state.reservedBytes = 0;
      state.readByteLength = 0;
      if (this.waveSourceReads.get(state.key) === state) this.waveSourceReads.delete(state.key);
      this.updatePeakWorkingSet();
      state.reject(error);
    }
  }

  private finishReadTask(task: AudioReadTask): void {
    if (this.reads.get(task.key) === task.promise) this.reads.delete(task.key);
    if (this.readTasks.get(task.key) === task) this.readTasks.delete(task.key);
    task.readReservationBytes = 0;
    task.decodeReservationBytes = 0;
    task.additionalInFlightCompressedBytes = 0;
    this.pumpReadQueue();
  }

  private discardObsoleteReadWork(): void {
    for (const task of [...this.readTasks.values()]) {
      if (task.epoch === this.cacheEpoch) continue;
      if (task.status === 'queued') {
        this.dropQueuedTask(task, new Error('Obsolete project audio read.'));
      } else if (task.status === 'reading') {
        task.cancelBeforeDecode = true;
        task.decodeReservationBytes = 0;
      }
    }
    for (const state of this.waveSourceReads.values()) {
      if (state.epoch !== this.cacheEpoch) state.cancelWhenComplete = true;
    }
  }

  private reserveTaskBytes(task: AudioReadTask, targetBytes: number): boolean {
    const target = Math.max(0, Math.ceil(targetBytes));
    const delta = target - task.decodeReservationBytes;
    if (delta <= 0) {
      const previousReservation = task.decodeReservationBytes;
      task.decodeReservationBytes = target;
      if (this.estimatedWorkingSetBytes() > PRODUCT_PREVIEW_AUDIO_WORKING_SET_BYTES && !this.makeWorkingSetRoom(0)) {
        task.decodeReservationBytes = previousReservation;
        return false;
      }
      this.updatePeakWorkingSet();
      return true;
    }
    if (!this.makeWorkingSetRoom(delta)) return false;
    task.decodeReservationBytes = target;
    this.updatePeakWorkingSet();
    return true;
  }

  private makeWorkingSetRoom(additionalBytes: number): boolean {
    if (this.estimatedWorkingSetBytes() + additionalBytes <= PRODUCT_PREVIEW_AUDIO_WORKING_SET_BYTES) return true;
    while (this.estimatedWorkingSetBytes() + additionalBytes > PRODUCT_PREVIEW_AUDIO_WORKING_SET_BYTES) {
      if (!this.evictOldestIdleLruRecord() && !this.evictRecentOversizedRecord() &&
          !this.evictOldestWaveSource()) return false;
    }
    return true;
  }

  private cancelPrewarmForCapacity(additionalBytes: number): void {
    if (this.estimatedWorkingSetBytes() + additionalBytes <= PRODUCT_PREVIEW_AUDIO_WORKING_SET_BYTES) return;
    for (const candidate of [...this.readTasks.values()].sort((left, right) => right.sequence - left.sequence)) {
      if (candidate.priority < PREFETCH_PRIORITY) continue;
      if (candidate.status === 'queued') {
        this.dropQueuedTask(candidate, new AudioWorkingSetCapacityError());
      } else if (candidate.status === 'reading' && candidate.decodeReservationBytes > 0) {
        candidate.cancelBeforeDecode = true;
        candidate.decodeReservationBytes = 0;
      }
      if (this.estimatedWorkingSetBytes() + additionalBytes <= PRODUCT_PREVIEW_AUDIO_WORKING_SET_BYTES) return;
    }
  }

  private getRetainedRecord(key: string): DecodedAudioBufferRecord | undefined {
    const record = this.bufferRecords.get(key);
    if (!record) return undefined;
    if (record.epoch !== this.cacheEpoch ||
        (record === this.recentOversized && record.idleExpiresAtMs !== null && record.idleExpiresAtMs <= Date.now())) {
      this.removeRetainedRecord(record);
      return undefined;
    }
    return record;
  }

  private acquireConsumerLease(record: DecodedAudioBufferRecord, consumerId: string): void {
    this.removeIdleRecord(record);
    record.consumerLeases.add(consumerId);
  }

  private releaseConsumerLeases(consumerIds: readonly string[]): void {
    if (consumerIds.length === 0) return;
    const ids = new Set(consumerIds);
    for (const record of [...this.bufferRecords.values()]) {
      let changed = false;
      for (const id of ids) changed = record.consumerLeases.delete(id) || changed;
      if (changed) this.retainIdleRecord(record);
    }
    for (const state of this.waveSourceReads.values()) {
      for (const id of ids) state.consumers.delete(id);
    }
    for (const source of [...this.waveSources.values()]) {
      let changed = false;
      for (const id of ids) changed = source.consumerLeases.delete(id) || changed;
      if (changed && source.consumerLeases.size === 0) this.retainIdleWaveSource(source);
    }
  }

  private getWaveSource(key: string): WaveSourceRecord | undefined {
    const source = this.waveSources.get(key);
    if (!source) return undefined;
    if (source.epoch !== this.cacheEpoch ||
        (source.idleExpiresAtMs !== null && source.idleExpiresAtMs <= Date.now())) {
      this.removeWaveSource(source);
      return undefined;
    }
    if (this.waveSourceCache.has(key)) {
      this.waveSourceCache.delete(key);
      this.waveSourceCache.set(key, source);
    }
    return source;
  }

  private acquireWaveSourceLease(source: WaveSourceRecord, consumerId: string): void {
    this.removeIdleWaveSource(source);
    source.consumerLeases.add(consumerId);
  }

  private releaseWaveSourceLease(key: string, consumerId: string): void {
    const source = this.waveSources.get(key);
    if (!source || !source.consumerLeases.delete(consumerId)) return;
    if (source.consumerLeases.size === 0) this.retainIdleWaveSource(source);
  }

  private removeIdleWaveSource(source: WaveSourceRecord): void {
    if (this.waveSourceCache.has(source.key)) {
      this.waveSourceCache.delete(source.key);
      this.waveSourceCacheBytes = Math.max(0, this.waveSourceCacheBytes - source.bytes.byteLength);
    }
    if (source.expiryTimer !== null) clearTimeout(source.expiryTimer);
    source.expiryTimer = null;
    source.idleExpiresAtMs = null;
  }

  private retainIdleWaveSource(source: WaveSourceRecord): void {
    if (source.consumerLeases.size > 0) return;
    if (this.disposed || source.epoch !== this.cacheEpoch ||
        source.bytes.byteLength > PRODUCT_PREVIEW_AUDIO_WAV_SOURCE_CACHE_BYTES) {
      this.removeWaveSource(source);
      return;
    }
    this.removeIdleWaveSource(source);
    while (this.waveSourceCache.size >= PRODUCT_PREVIEW_AUDIO_WAV_SOURCE_CACHE_ENTRIES ||
        this.waveSourceCacheBytes + source.bytes.byteLength > PRODUCT_PREVIEW_AUDIO_WAV_SOURCE_CACHE_BYTES) {
      if (!this.evictOldestWaveSource()) break;
    }
    if (this.waveSourceCacheBytes + source.bytes.byteLength > PRODUCT_PREVIEW_AUDIO_WAV_SOURCE_CACHE_BYTES) {
      this.removeWaveSource(source);
      return;
    }
    this.waveSourceCache.set(source.key, source);
    this.waveSourceCacheBytes += source.bytes.byteLength;
    source.idleExpiresAtMs = Date.now() + PRODUCT_PREVIEW_AUDIO_RECENT_OVERSIZED_TTL_MS;
    source.expiryTimer = setTimeout(() => {
      if (this.waveSources.get(source.key) === source && source.consumerLeases.size === 0) {
        this.removeWaveSource(source);
      }
    }, PRODUCT_PREVIEW_AUDIO_RECENT_OVERSIZED_TTL_MS);
    const unref = (source.expiryTimer as unknown as { unref?: () => void }).unref;
    unref?.call(source.expiryTimer);
    this.updatePeakWorkingSet();
  }

  private evictOldestWaveSource(): boolean {
    const oldest = this.waveSourceCache.keys().next().value as string | undefined;
    if (oldest === undefined) return false;
    const source = this.waveSources.get(oldest);
    if (!source || source.consumerLeases.size > 0) {
      this.waveSourceCache.delete(oldest);
      return true;
    }
    this.removeWaveSource(source);
    return true;
  }

  private removeWaveSource(source: WaveSourceRecord): void {
    this.removeIdleWaveSource(source);
    if (this.waveSources.get(source.key) === source) this.waveSources.delete(source.key);
  }

  private removeIdleRecord(record: DecodedAudioBufferRecord): void {
    if (this.bufferCache.has(record.key)) {
      this.bufferCache.delete(record.key);
      this.cacheBytes = Math.max(0, this.cacheBytes - record.bytes);
    }
    if (this.recentOversized === record) {
      this.recentOversized = null;
      if (this.recentOversizedTimer !== null) clearTimeout(this.recentOversizedTimer);
      this.recentOversizedTimer = null;
    }
    record.idleExpiresAtMs = null;
  }

  private retainIdleRecord(record: DecodedAudioBufferRecord): void {
    if (record.voiceLeases.size > 0 || record.consumerLeases.size > 0) return;
    if (this.disposed || record.epoch !== this.cacheEpoch || record.bytes > PRODUCT_PREVIEW_AUDIO_WORKING_SET_BYTES) {
      this.removeRetainedRecord(record);
      return;
    }
    this.removeIdleRecord(record);
    if (record.bytes <= PRODUCT_PREVIEW_AUDIO_CACHE_BYTES) {
      while (this.bufferCache.size >= PRODUCT_PREVIEW_AUDIO_CACHE_ENTRIES ||
          this.cacheBytes + record.bytes > PRODUCT_PREVIEW_AUDIO_CACHE_BYTES) {
        if (!this.evictOldestIdleLruRecord()) break;
      }
      if (this.cacheBytes + record.bytes <= PRODUCT_PREVIEW_AUDIO_CACHE_BYTES) {
        this.bufferCache.delete(record.key);
        this.bufferCache.set(record.key, record.buffer);
        this.cacheBytes += record.bytes;
        record.idleExpiresAtMs = null;
        this.updatePeakWorkingSet();
        return;
      }
      this.removeRetainedRecord(record);
      return;
    }
    this.setRecentOversizedRecord(record);
  }

  private setRecentOversizedRecord(record: DecodedAudioBufferRecord): void {
    if (record === this.recentOversized) {
      record.idleExpiresAtMs = Date.now() + PRODUCT_PREVIEW_AUDIO_RECENT_OVERSIZED_TTL_MS;
      this.scheduleRecentOversizedExpiry(record);
      return;
    }
    if (this.recentOversized) this.removeRetainedRecord(this.recentOversized);
    this.recentOversized = record;
    record.idleExpiresAtMs = Date.now() + PRODUCT_PREVIEW_AUDIO_RECENT_OVERSIZED_TTL_MS;
    this.scheduleRecentOversizedExpiry(record);
    this.updatePeakWorkingSet();
  }

  private scheduleRecentOversizedExpiry(record: DecodedAudioBufferRecord): void {
    if (this.recentOversizedTimer !== null) clearTimeout(this.recentOversizedTimer);
    this.recentOversizedTimer = setTimeout(() => {
      if (this.recentOversized === record) this.removeRetainedRecord(record);
    }, PRODUCT_PREVIEW_AUDIO_RECENT_OVERSIZED_TTL_MS);
    const unref = (this.recentOversizedTimer as unknown as { unref?: () => void }).unref;
    unref?.call(this.recentOversizedTimer);
  }

  private evictOldestIdleLruRecord(): boolean {
    const oldest = this.bufferCache.keys().next().value as string | undefined;
    if (oldest === undefined) return false;
    const record = this.bufferRecords.get(oldest);
    if (record) this.removeRetainedRecord(record);
    else {
      const buffer = this.bufferCache.get(oldest)!;
      this.bufferCache.delete(oldest);
      this.cacheBytes = Math.max(0, this.cacheBytes - this.bufferBytes(buffer));
    }
    return true;
  }

  private evictRecentOversizedRecord(): boolean {
    if (!this.recentOversized || this.recentOversized.voiceLeases.size > 0 ||
        this.recentOversized.consumerLeases.size > 0) return false;
    this.removeRetainedRecord(this.recentOversized);
    return true;
  }

  private removeRetainedRecord(record: DecodedAudioBufferRecord): void {
    // A full-decode decision is reusable only while its PCM remains retained.
    // Idle LRU eviction is a safe boundary: no voice or preparation still owns
    // the record, so a later plan must budget the source against its new mix.
    if (record.voiceLeases.size === 0 && record.consumerLeases.size === 0 &&
        this.waveStreamDecisions.get(record.key) === false) {
      this.waveStreamDecisions.delete(record.key);
    }
    this.removeIdleRecord(record);
    if (this.bufferRecords.get(record.key) === record) this.bufferRecords.delete(record.key);
  }

  private clearRetainedBuffers(): void {
    if (this.recentOversizedTimer !== null) clearTimeout(this.recentOversizedTimer);
    this.recentOversizedTimer = null;
    this.recentOversized = null;
    this.bufferCache.clear();
    this.bufferRecords.clear();
    this.cacheBytes = 0;
    for (const source of this.waveSources.values()) {
      if (source.expiryTimer !== null) clearTimeout(source.expiryTimer);
    }
    this.waveSources.clear();
    this.waveSourceCache.clear();
    this.waveSourceCacheBytes = 0;
  }

  private estimatedDecodeBytes(
    selection: ProductPreviewAudioSelection,
    context: ProductPreviewAudioContext | null,
    sourceBytes?: Uint8Array,
    proxyRange: WaveProxyRange | null = null,
  ): number {
    const sampleRate = context?.sampleRate && Number.isFinite(context.sampleRate) && context.sampleRate > 0
      ? context.sampleRate
      : 48_000;
    const wave = sourceBytes ? readWaveMetadata(sourceBytes) : null;
    const channels = wave?.channels ?? 2;
    const durationSeconds = sourceBytes
      ? wave?.durationSeconds ?? Math.max(0, selection.asset.durationMs ?? 0) / 1_000
      : proxyRange ? proxyRange.durationMs / 1_000 : Math.max(0, selection.asset.durationMs ?? 0) / 1_000;
    const paddedFrames = Math.ceil((durationSeconds + 1) * sampleRate);
    return paddedFrames * channels * Float32Array.BYTES_PER_ELEMENT;
  }

  private waveProxyRange(
    selection: ProductPreviewAudioSelection,
    input: ProjectAudioAssetContext,
  ): WaveProxyRange | null {
    const { asset, clip } = selection;
    const durationMs = clip.sourceEndMs === undefined ? clip.endMs - clip.startMs : clip.sourceEndMs - clip.offsetMs;
    const sourceStartMs = clip.offsetMs;
    if (asset.mimeType !== 'audio/wav' ||
        (asset.durationMs ?? 0) < PRODUCT_PREVIEW_AUDIO_WAV_PROXY_MIN_SOURCE_MS ||
        durationMs <= 0 || durationMs > PRODUCT_PREVIEW_AUDIO_WAV_PROXY_MAX_CLIP_MS ||
        sourceStartMs < 0 || sourceStartMs + durationMs > (asset.durationMs ?? 0)) return null;
    void input;
    return { sourceStartMs, durationMs };
  }

  private createWavePreviewProxy(
    bytes: Uint8Array,
    range: WaveProxyRange,
    outputSampleRate: number,
  ): WaveAudioPreviewProxy | null {
    const metadata = readWaveMetadata(bytes);
    if (!metadata?.canonicalPcmChunks || !metadata.dataOffset || !metadata.formatChunkEnd ||
        (metadata.formatCode !== 1 && metadata.formatCode !== 3)) return null;
    const totalFrames = metadata.dataBytes / metadata.blockAlign;
    const resamplePaddingFrames = outputSampleRate === metadata.sampleRate
      ? 0
      : Math.ceil(metadata.sampleRate * 0.1);
    const firstFrame = Math.min(totalFrames, Math.max(0,
      Math.round(range.sourceStartMs * metadata.sampleRate / 1_000) - resamplePaddingFrames));
    const requestedEndMs = range.sourceStartMs + range.durationMs;
    const finalFrame = Math.min(totalFrames, Math.max(firstFrame,
      Math.round(requestedEndMs * metadata.sampleRate / 1_000) + resamplePaddingFrames));
    if (finalFrame <= firstFrame) return null;

    const dataLength = (finalFrame - firstFrame) * metadata.blockAlign;
    const dataPadding = dataLength % 2;
    const dataHeaderOffset = metadata.formatChunkEnd;
    const proxy = new Uint8Array(dataHeaderOffset + 8 + dataLength + dataPadding);
    proxy.set(bytes.subarray(0, dataHeaderOffset));
    proxy.set([0x64, 0x61, 0x74, 0x61], dataHeaderOffset);
    const view = new DataView(proxy.buffer);
    view.setUint32(4, proxy.byteLength - 8, true);
    view.setUint32(dataHeaderOffset + 4, dataLength, true);
    const sourceDataStart = metadata.dataOffset + firstFrame * metadata.blockAlign;
    proxy.set(bytes.subarray(sourceDataStart, sourceDataStart + dataLength), dataHeaderOffset + 8);
    return { bytes: proxy, sourceStartMs: firstFrame * 1_000 / metadata.sampleRate };
  }

  private retainedPcmBytes(): number {
    return [...new Set(this.bufferRecords.values())].reduce((sum, record) => sum + record.bytes, 0);
  }

  private waveSourceBytes(): number {
    return [...new Set(this.waveSources.values())].reduce((sum, source) => sum + source.bytes.byteLength, 0);
  }

  private decodeReservationsBytes(): number {
    return [...this.readTasks.values()].reduce((sum, task) => sum + task.decodeReservationBytes, 0);
  }

  private estimatedWorkingSetBytes(): number {
    return this.retainedPcmBytes() + this.decodeReservationsBytes() + this.inFlightSourceReadBytes() +
      this.decodeInputCopyBytes() + this.waveSourceBytes() + this.sourceReadReservationsBytes() +
      [...this.voices.values()].reduce((sum, voice) => sum + (voice.reversePcmBytes ?? 0), 0);
  }

  private reclaimableIdlePcmBytes(protectedKeys: ReadonlySet<string> = new Set()): number {
    return [...this.bufferRecords.entries()]
      .filter(([key, record]) => !protectedKeys.has(key) &&
        record.voiceLeases.size === 0 && record.consumerLeases.size === 0)
      .reduce((sum, [, record]) => sum + record.bytes, 0);
  }

  private canFitDecodedBuffer(bytes: number): boolean {
    if (bytes > PRODUCT_PREVIEW_AUDIO_WORKING_SET_BYTES) return false;
    const reclaimable = this.reclaimableIdlePcmBytes() + this.waveSourceCacheBytes;
    return this.estimatedWorkingSetBytes() - reclaimable + bytes <= PRODUCT_PREVIEW_AUDIO_WORKING_SET_BYTES;
  }

  private inFlightCompressedBytes(): number {
    return this.inFlightSourceReadBytes() + this.decodeInputCopyBytes();
  }

  private inFlightSourceReadBytes(): number {
    return [...this.readTasks.values()].reduce((sum, task) =>
      sum + (task.status === 'reading' || task.status === 'decoding' ? task.readByteLength : 0), 0) +
      [...this.waveSourceReads.values()].reduce((sum, read) => sum + read.readByteLength, 0);
  }

  private decodeInputCopyBytes(): number {
    return [...this.readTasks.values()].reduce((sum, task) =>
      sum + (task.status === 'reading' || task.status === 'decoding' ? task.additionalInFlightCompressedBytes : 0), 0);
  }

  private sourceReadReservationsBytes(): number {
    return [...this.readTasks.values()].reduce((sum, task) => sum + task.readReservationBytes, 0) +
      [...this.waveSourceReads.values()].reduce((sum, read) => sum + read.reservedBytes, 0);
  }

  private updatePeakWorkingSet(): void {
    this.peakEstimatedWorkingSetBytes = Math.max(this.peakEstimatedWorkingSetBytes, this.estimatedWorkingSetBytes());
  }

  private retryCapacityDeferredVoices(): void {
    const input = this.latestInput;
    for (const voice of this.voices.values()) {
      if (!voice.capacityDeferred) continue;
      const assetKey = input ? this.decodedBufferKey(voice.selection, input) : null;
      if ((assetKey && this.getRetainedRecord(assetKey)) ||
          this.canFitDecodedBuffer(this.estimatedDecodeBytes(voice.selection, this.context, undefined,
            input ? this.waveProxyRange(voice.selection, input) : null))) {
        voice.capacityDeferred = false;
      }
    }
  }

  private detachConsumer(consumerId: string): void {
    this.detachConsumers([consumerId]);
  }

  private detachConsumers(consumerIds: readonly string[]): void {
    if (consumerIds.length === 0) return;
    const consumers = new Set(consumerIds);
    for (const task of this.readTasks.values()) {
      for (const consumerId of consumers) task.consumers.delete(consumerId);
      if (task.status !== 'queued' || task.consumers.size > 0) continue;
      this.dropQueuedTask(task, new Error('Obsolete queued audio read.'));
    }
    this.releaseConsumerLeases(consumerIds);
    this.sortReadQueue();
    this.pumpReadQueue();
  }

  private dropQueuedTask(task: AudioReadTask, reason: Error): void {
    if (task.status !== 'queued') return;
    const index = this.readQueue.indexOf(task);
    if (index >= 0) this.readQueue.splice(index, 1);
    if (this.readTasks.get(task.key) === task) this.readTasks.delete(task.key);
    task.reject(reason);
  }

  private updateConsumerPriority(consumerId: string, priority: number): void {
    for (const task of this.readTasks.values()) {
      if (task.status === 'queued' && task.consumers.has(consumerId)) {
        task.priority = Math.min(task.priority, priority);
      }
    }
    this.sortReadQueue();
  }

  private sortReadQueue(): void {
    this.readQueue.sort((left, right) => left.priority - right.priority || left.sequence - right.sequence);
  }

  private planFor(
    input: ProductPreviewAudioSyncInput,
    snapshot: ProductPreviewAudioMasterSnapshot,
    lookaheadMs: number,
    freezeWaveStreamDecisions = true,
  ): PlannedVoice[] {
    const position = this.masterPosition(snapshot, input);
    const horizon = Math.min(position + lookaheadMs, input.playbackWindow?.endMs ?? Infinity);
    const plan: PlannedVoice[] = [];
    if (!this.insidePlaybackWindow(position, input)) return plan;
    if (input.range === 'shot') {
      const shot = input.shot;
      if (!shot) return plan;
      for (const clip of resolveCompositionAudioClips(input.project, shot)) {
        if (clip.endMs <= position || clip.startMs >= horizon) continue;
        const selection = selectionFor(input.project, clip);
        if (!selection) continue;
        plan.push({ selection, shot, shotStartMs: 0, clipStartMasterMs: clip.startMs,
          clipEndMasterMs: clip.endMs, priority: clip.startMs <= position
            ? CURRENT_PLAYBACK_PRIORITY
            : PREFETCH_PRIORITY });
      }
      return this.splitLongWaveVoices(plan, input, position, horizon, freezeWaveStreamDecisions);
    }

    const mix = editorialMixClips(input.project);
    const owner = input.project.shots[0];
    if (mix && owner) {
      for (const clip of mix) {
        if (clip.endMs <= position || clip.startMs >= horizon) continue;
        const selection = selectionFor(input.project, clip);
        if (selection) plan.push({ selection, shot: owner, shotStartMs: 0, clipStartMasterMs: clip.startMs,
          clipEndMasterMs: clip.endMs, priority: clip.startMs <= position ? CURRENT_PLAYBACK_PRIORITY : PREFETCH_PRIORITY });
      }
      return this.splitLongWaveVoices(plan, input, position, horizon, freezeWaveStreamDecisions);
    }
    for (const span of editorialClock(input.project).spans) {
      const shot = span.shot, shotStartMs = span.startMs;
      if (span.startMs >= horizon || span.endMs <= position) continue;
      for (const clip of editorialAudioForSpan(input.project, span)) {
        const clipStartMasterMs = shotStartMs + clip.startMs;
        const clipEndMasterMs = shotStartMs + clip.endMs;
        if (clipEndMasterMs <= position || clipStartMasterMs >= horizon) continue;
        const selection = selectionFor(input.project, clip);
        if (!selection) continue;
        plan.push({ selection, shot, shotStartMs, clipStartMasterMs, clipEndMasterMs,
          priority: clipStartMasterMs <= position ? CURRENT_PLAYBACK_PRIORITY : PREFETCH_PRIORITY });
      }
    }
    return this.splitLongWaveVoices(plan, input, position, horizon, freezeWaveStreamDecisions);
  }

  private splitLongWaveVoices(
    plan: PlannedVoice[],
    input: ProductPreviewAudioSyncInput,
    position: number,
    horizon: number,
    freezeWaveStreamDecisions: boolean,
  ): PlannedVoice[] {
    const splitAssets = new Set<string>();
    const currentAssets = new Map<string, ProductPreviewAudioSelection>();
    const streamCandidates = new Map<string, { selection: ProductPreviewAudioSelection; items: PlannedVoice[] }>();
    for (const item of plan) {
      const { asset, clip } = item.selection;
      const assetKey = this.assetKey(item.selection, input);
      if (item.priority === CURRENT_PLAYBACK_PRIORITY) currentAssets.set(assetKey, item.selection);
      if (!clip.playbackRate && (item.priority === CURRENT_PLAYBACK_PRIORITY || this.hasAudioInfoProvider) &&
          asset.mimeType === 'audio/wav' && (asset.durationMs ?? 0) >= PRODUCT_PREVIEW_AUDIO_WAV_PROXY_MIN_SOURCE_MS &&
          clip.endMs - clip.startMs > PRODUCT_PREVIEW_AUDIO_WAV_STREAM_CHUNK_MS) {
        const candidate = streamCandidates.get(assetKey) ?? { selection: item.selection, items: [] };
        candidate.items.push(item);
        streamCandidates.set(assetKey, candidate);
      }
    }
    const currentFullDecodeBytes = [...currentAssets.entries()].reduce((sum, [key, selection]) => {
      const item = plan.find((candidate) => this.assetKey(candidate.selection, input) === key &&
        candidate.priority === CURRENT_PLAYBACK_PRIORITY);
      const decodedKey = item ? this.decodedBufferKey(item.selection, input) : this.assetKey(selection, input);
      const taskKey = this.cacheEpoch + '\u0000' + decodedKey;
      if (this.getRetainedRecord(decodedKey) || this.readTasks.has(taskKey)) return sum;
      return sum + this.estimatedDecodeBytes(selection, this.context,
        undefined, item ? this.waveProxyRange(item.selection, input) : null);
    }, 0);
    if (currentFullDecodeBytes > PRODUCT_PREVIEW_AUDIO_WORKING_SET_BYTES) {
      for (const item of plan) {
        if (item.priority === CURRENT_PLAYBACK_PRIORITY && streamCandidates.has(this.assetKey(item.selection, input))) {
          splitAssets.add(this.assetKey(item.selection, input));
        }
      }
    }

    const routeCosts = new Map<string, { fullBytes: number; streamBytes: number; selection: ProductPreviewAudioSelection }>();
    const protectedPcmKeys = new Set(plan.map((item) => this.decodedBufferKey(item.selection, input)));
    const baselineWorkingSetBytes = Math.max(0,
      this.estimatedWorkingSetBytes() - this.reclaimableIdlePcmBytes(protectedPcmKeys));
    let projectedWorkingSetBytes = baselineWorkingSetBytes;
    for (const [assetKey, candidate] of streamCandidates) {
      const priorDecision = this.waveStreamDecisions.get(assetKey);
      if (priorDecision !== undefined) {
        if (priorDecision) splitAssets.add(assetKey);
        else splitAssets.delete(assetKey);
        continue;
      }
      const fullKey = this.decodedBufferKey(candidate.selection, input);
      const fullTaskKey = this.cacheEpoch + '\u0000' + fullKey;
      if (this.getRetainedRecord(fullKey) || this.readTasks.has(fullTaskKey)) {
        if (freezeWaveStreamDecisions) this.waveStreamDecisions.set(assetKey, false);
        splitAssets.delete(assetKey);
        continue;
      }

      const knownSourceBytes = this.cachedSourceByteLength(candidate.selection, input);
      if (knownSourceBytes === null && !freezeWaveStreamDecisions) continue;
      const sourceBytes = knownSourceBytes ??
        (this.hasAudioInfoProvider ? ASSET_PREVIEW_AUDIO_MAX_BYTES : 0);
      const fullBytes = this.estimatedDecodeBytes(candidate.selection, this.context) + sourceBytes;
      const streamBytes = this.estimatedWaveStreamCost(candidate.items, candidate.selection, sourceBytes,
        input, position, horizon);
      routeCosts.set(assetKey, { fullBytes, streamBytes, selection: candidate.selection });
      if ((candidate.selection.asset.durationMs ?? 0) > 180_000) splitAssets.add(assetKey);
      projectedWorkingSetBytes += splitAssets.has(assetKey) ? streamBytes : fullBytes;
    }

    const currentFullCandidates = [...routeCosts.entries()].filter(([assetKey]) =>
      currentAssets.has(assetKey) && !splitAssets.has(assetKey));
    const currentFullWorkingSetBytes = baselineWorkingSetBytes +
      currentFullCandidates.reduce((sum, [, cost]) => sum + cost.fullBytes, 0);
    if (currentFullWorkingSetBytes > PRODUCT_PREVIEW_AUDIO_WORKING_SET_BYTES) {
      for (const [assetKey, cost] of currentFullCandidates) {
        splitAssets.add(assetKey);
        projectedWorkingSetBytes -= cost.fullBytes - cost.streamBytes;
      }
    }

    if (projectedWorkingSetBytes > PRODUCT_PREVIEW_AUDIO_WORKING_SET_BYTES) {
      const candidates = [...routeCosts.entries()]
        .filter(([assetKey]) => !splitAssets.has(assetKey))
        .map(([assetKey, cost]) => ({ assetKey, ...cost, savedBytes: cost.fullBytes - cost.streamBytes }))
        .filter((candidate) => candidate.savedBytes > 0)
        .sort((left, right) => right.savedBytes - left.savedBytes);
      for (const candidate of candidates) {
        if (projectedWorkingSetBytes <= PRODUCT_PREVIEW_AUDIO_WORKING_SET_BYTES) break;
        splitAssets.add(candidate.assetKey);
        projectedWorkingSetBytes -= candidate.savedBytes;
      }
    }

    if (freezeWaveStreamDecisions) {
      for (const assetKey of streamCandidates.keys()) {
        if (!this.waveStreamDecisions.has(assetKey)) this.waveStreamDecisions.set(assetKey, splitAssets.has(assetKey));
      }
    }

    if (splitAssets.size === 0) return plan;
    const segmented: PlannedVoice[] = [];
    for (const item of plan) {
      const { asset, clip } = item.selection;
      const clipDurationMs = clip.endMs - clip.startMs;
      if (item.selection.clip.playbackRate || !splitAssets.has(this.assetKey(item.selection, input)) ||
          asset.mimeType !== 'audio/wav' || clipDurationMs <= PRODUCT_PREVIEW_AUDIO_WAV_STREAM_CHUNK_MS) {
        segmented.push(item);
        continue;
      }
      const chunkMs = PRODUCT_PREVIEW_AUDIO_WAV_STREAM_CHUNK_MS;
      const totalChunks = Math.ceil(clipDurationMs / chunkMs);
      const firstChunk = Math.max(0, Math.floor(Math.max(0, position - item.clipStartMasterMs) / chunkMs));
      const lastChunk = Math.min(totalChunks - 1,
        Math.ceil((horizon - item.clipStartMasterMs) / chunkMs) - 1);
      for (let chunkIndex = firstChunk; chunkIndex <= lastChunk; chunkIndex += 1) {
        const segmentStartMs = clip.startMs + chunkIndex * chunkMs;
        const segmentEndMs = Math.min(clip.endMs, segmentStartMs + chunkMs);
        const clipStartMasterMs = item.clipStartMasterMs + segmentStartMs - clip.startMs;
        const clipEndMasterMs = item.clipStartMasterMs + segmentEndMs - clip.startMs;
        if (clipEndMasterMs <= position || clipStartMasterMs >= horizon) continue;
        const segmentClip: AudioClip = {
          ...clip,
          startMs: segmentStartMs,
          endMs: segmentEndMs,
          offsetMs: clip.offsetMs + segmentStartMs - clip.startMs,
        };
        segmented.push({
          ...item,
          selection: { ...item.selection, clip: segmentClip },
          clipStartMasterMs,
          clipEndMasterMs,
          priority: clipStartMasterMs <= position ? CURRENT_PLAYBACK_PRIORITY : PREFETCH_PRIORITY,
        });
      }
    }
    return segmented;
  }

  private estimatedWaveStreamCost(
    items: PlannedVoice[],
    selection: ProductPreviewAudioSelection,
    sourceBytes: number,
    input: ProductPreviewAudioSyncInput,
    position: number,
    horizon: number,
  ): number {
    const assetKey = this.assetKey(selection, input);
    let cost = this.waveSources.has(assetKey) || this.waveSourceReads.has(assetKey) ? 0 : sourceBytes;
    const segments = new Map<string, ProductPreviewAudioSelection>();
    const chunkMs = PRODUCT_PREVIEW_AUDIO_WAV_STREAM_CHUNK_MS;
    for (const item of items) {
      const { clip } = item.selection;
      const durationMs = clip.endMs - clip.startMs;
      const totalChunks = Math.ceil(durationMs / chunkMs);
      const firstChunk = Math.max(0, Math.floor(Math.max(0, position - item.clipStartMasterMs) / chunkMs));
      const lastChunk = Math.min(totalChunks - 1,
        Math.ceil((horizon - item.clipStartMasterMs) / chunkMs) - 1);
      for (let chunkIndex = firstChunk; chunkIndex <= lastChunk; chunkIndex += 1) {
        const segmentStartMs = clip.startMs + chunkIndex * chunkMs;
        const segmentEndMs = Math.min(clip.endMs, segmentStartMs + chunkMs);
        const segmentClip: AudioClip = { ...clip, startMs: segmentStartMs, endMs: segmentEndMs,
          offsetMs: clip.offsetMs + segmentStartMs - clip.startMs };
        const segmentSelection = { ...item.selection, clip: segmentClip };
        const range = this.waveProxyRange(segmentSelection, input);
        if (!range) continue;
        const segmentKey = `${range.sourceStartMs}:${range.durationMs}`;
        if (segments.has(segmentKey)) continue;
        segments.set(segmentKey, segmentSelection);
        cost += this.estimatedDecodeBytes(segmentSelection, this.context, undefined, range);
        cost += Math.ceil(sourceBytes * range.durationMs / Math.max(1, selection.asset.durationMs ?? 1)) + 128;
      }
    }
    return cost;
  }

  private snapshotAtStart(
    input: ProductPreviewAudioSyncInput,
    current: ProductPreviewAudioMasterSnapshot,
    requestedTimeMs: number,
  ): ProductPreviewAudioMasterSnapshot {
    if (input.range === 'shot') {
      const shot = input.shot;
      const timeMs = shot
        ? Math.min(shot.durationMs, Math.max(0, requestedTimeMs))
        : 0;
      return { ...current, shotId: shot?.id ?? null, timeMs, projectTimeMs: null, playing: false };
    }
    const position = mapProjectTime(input.project, requestedTimeMs);
    return {
      ...current,
      shotId: position.shot?.id ?? null,
      timeMs: position.shotLocalTimeMs,
      projectTimeMs: position.projectTimeMs,
      playing: false,
    };
  }

  private insidePlaybackWindow(position: number, input: ProductPreviewAudioSyncInput): boolean {
    const window = input.playbackWindow;
    return !window || position >= window.startMs && position < window.endMs;
  }

  private masterPosition(snapshot: ProductPreviewAudioMasterSnapshot, input: ProductPreviewAudioSyncInput): number {
    if (input.range === 'shot') return snapshot.timeMs;
    if (typeof snapshot.projectTimeMs === 'number' && Number.isFinite(snapshot.projectTimeMs)) {
      return snapshot.projectTimeMs;
    }
    return projectPositionFromShot(input.project, snapshot.shotId, snapshot.timeMs);
  }

  private shotLocalTime(snapshot: ProductPreviewAudioMasterSnapshot, voice: Voice, input: ProductPreviewAudioSyncInput): number {
    return input.range === 'shot' ? snapshot.timeMs : this.masterPosition(snapshot, input) - voice.shotStartMs;
  }

  private voiceKey(item: PlannedVoice, range: 'project' | 'shot'): string {
    const { clip } = item.selection;
    return [range, item.shot.id, clip.id, item.selection.asset.id, item.selection.asset.sha256,
      clip.startMs, clip.endMs, clip.offsetMs, clip.volume, clip.playbackRate, clip.preservePitch, clip.reverse, clip.sourceEndMs, JSON.stringify(clip.gainEnvelope)].join('\u0000');
  }

  private assetKey(selection: ProductPreviewAudioSelection, input: ProjectAudioAssetContext): string {
    return [input.projectRoot, input.project.id, selection.asset.id, selection.asset.sha256].join('\u0000');
  }

  private decodedBufferKey(selection: ProductPreviewAudioSelection, input: ProjectAudioAssetContext): string {
    const assetKey = this.assetKey(selection, input);
    const range = this.waveProxyRange(selection, input);
    if (!range) return assetKey;
    return [assetKey, 'wav-pcm-preview-proxy-v1', selection.asset.mimeType,
      range.sourceStartMs, range.durationMs].join('\u0000');
  }

  private bufferBytes(buffer: AudioBuffer): number {
    return buffer.length * buffer.numberOfChannels * Float32Array.BYTES_PER_ELEMENT;
  }

  private releaseVoice(voice: Voice, pumpReads = true): void {
    voice.reversePcmBytes = undefined;
    if (pumpReads) this.detachConsumer(voice.consumerId);
    else this.detachConsumersWithoutPump([voice.consumerId]);
    if (voice.source) {
      voice.source.onended = null;
      try { voice.source.stop(); } catch { /* Source may already have ended. */ }
      voice.source.disconnect();
      voice.source.buffer = null;
      voice.source = undefined;
    }
    voice.gain?.disconnect();
    voice.gain = undefined;
    this.releaseVoiceBufferLease(voice);
    if (voice.waveSourceLeaseKey) {
      this.releaseWaveSourceLease(voice.waveSourceLeaseKey, voice.key);
      voice.waveSourceLeaseKey = undefined;
    }
  }

  private releaseVoiceBufferLease(voice: Voice): void {
    const record = voice.bufferRecord;
    if (!record) return;
    record.voiceLeases.delete(voice.key);
    voice.bufferRecord = undefined;
    this.retainIdleRecord(record);
  }

  private clearVoices(): void {
    const consumers = [...this.voices.values()].map((voice) => voice.consumerId);
    for (const voice of this.voices.values()) this.releaseVoice(voice, false);
    this.voices.clear();
    this.detachConsumersWithoutPump(consumers);
    this.pumpReadQueue();
  }

  private detachConsumersWithoutPump(consumerIds: readonly string[]): void {
    if (consumerIds.length === 0) return;
    const consumers = new Set(consumerIds);
    for (const task of this.readTasks.values()) {
      for (const consumerId of consumers) task.consumers.delete(consumerId);
      if (task.status === 'queued' && task.consumers.size === 0) {
        this.dropQueuedTask(task, new Error('Obsolete queued audio read.'));
      }
    }
    this.releaseConsumerLeases(consumerIds);
    this.sortReadQueue();
  }

  private publishWarning(): void {
    if (this.disposed) return;
    const failedVoices = [...this.voices.values()].filter((voice) => voice.state === 'failed');
    const warning = failedVoices.some((voice) => voice.capacityFailed)
      ? AUDIO_CAPACITY_WARNING
      : this.startupWarning || failedVoices.length > 0 ? AUDIO_READ_WARNING : null;
    if (warning !== this.warning) { this.warning = warning; this.onWarning(warning); }
  }
}

function projectPositionFromShot(project: Project, shotId: string | null, shotLocalTimeMs: number): number {
  const span = editorialClock(project).spans.find(row => row.shot.id === shotId && shotLocalTimeMs >= row.sourceInMs && shotLocalTimeMs <= row.sourceOutMs);
  return span ? editorialTimeForSource(span, shotLocalTimeMs) : shotLocalTimeMs;
}

export interface ProductPreviewAudioController {
  warning: string | null;
  prepareForPlayback: (startTimeMs: number) => Promise<ProductPreviewAudioStartPreparationResult>;
  cancelPendingStartPreparation: () => void;
  cancelPlaybackImmediately: () => void;
  syncImmediately: (input: ProductPreviewAudioSyncInput) => void;
}

export function useProductPreviewAudio(input: ProductPreviewAudioSyncInput | null, source?: ProductPreviewAudioSource,
  intentionallySilent = false): ProductPreviewAudioController {
  const [warning, setWarning] = useState<string | null>(null);
  const transportRef = useRef<ProductPreviewAudioTransport | null>(null);
  const silentRef = useRef(intentionallySilent);
  silentRef.current = intentionallySilent;
  useEffect(() => {
    if (intentionallySilent) { setWarning(null); return; }
    const transport = new ProductPreviewAudioTransport({ ...source, onWarning: setWarning });
    transportRef.current = transport;
    return () => { transport.dispose(); transportRef.current = null; };
  }, [source, intentionallySilent]);
  useEffect(() => {
    if (input && !intentionallySilent) transportRef.current?.sync(input);
    else transportRef.current?.cancelPlaybackImmediately();
  }, [input, source, intentionallySilent]);
  const prepareForPlayback = useCallback((startTimeMs: number) => {
    // An explicitly picture-only preview has no audio prerequisite.
    // Absent input in an ordinary editor remains a cancelled preparation.
    if (silentRef.current) return Promise.resolve({ ready: true, reason: 'no-audio' as const, waitedMs: 0 });
    if (!input) return Promise.resolve({ ready: false, reason: 'cancelled' as const, waitedMs: 0 });
    const preparation = transportRef.current?.prepareForPlayback(input, startTimeMs);
    return preparation?.catch(() => {
      setWarning(AUDIO_READ_WARNING);
      return { ready: false, reason: 'failed' as const, waitedMs: 0 };
    }) ?? Promise.resolve({ ready: true, reason: 'no-audio' as const, waitedMs: 0 });
  }, [input]);
  const cancelPendingStartPreparation = useCallback(() => {
    transportRef.current?.cancelPendingStartPreparation();
  }, []);
  const cancelPlaybackImmediately = useCallback(() => {
    transportRef.current?.cancelPlaybackImmediately();
  }, []);
  const syncImmediately = useCallback((nextInput: ProductPreviewAudioSyncInput) => {
    if (!silentRef.current) transportRef.current?.sync(nextInput);
  }, []);
  return { warning, prepareForPlayback, cancelPendingStartPreparation, cancelPlaybackImmediately, syncImmediately };
}
