import type { ReferenceMediaRange } from '../../shared/asset-import-api';
import { ExportAudioMixPlanSchema } from '../../shared/audio-mix-types';
import { readCanonicalPcm16 } from '../../shared/wave-audio-metadata';
import { detectedSilences } from './ffmpeg-silence';
import type { ReviewWork } from '../../shared/export-review';
import { inspectDeliveryAudioWindow, processDelivery } from './delivery-review';
import type { DeliveryAudioWindow } from '../../shared/series-delivery-api';
import { availableParallelism, freemem, tmpdir } from 'node:os';
import { configureFormalOutput, type ExportOutputConfiguration, type ExportVideoFormat } from '../../shared/export-output-profile';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { SegmentInput } from './export-encoder-write';
import { stageTrack } from './export-encoded-checkpoint';
import { planMixWindows, trySegmentedSoundtrack, type SoundtrackTiming } from './export-aac-segments';
import { MAX_RAW_EXPORT_FRAME_BYTES } from '../../shared/export-types';
import { encodeRgbaPng } from './sprite-sheet-atlas';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { access, lstat, mkdtemp, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { buildInProcessMp4PictureTable, inspectIndependentMp4Bytes, NeedsAvcStreamProbe } from './mp4-inspector';
import {
  buildFaststartAudioM4a,
  concatIndependentMp4Files,
  muxMp4VideoAndAudioTrack,
  muxMp4VideoAndM4aFiles,
  parseMp4AudioFile,
  type Mp4AudioTrackInput,
} from './mp4-muxer';
import {
  encodeStereoPcm16Wav,
  type MixedStereoPcm,
} from './audio-inprocess-mixer';
import {
  ByteBoundedLru,
  IncrementalAudioMixCache,
  type AudioDecodeOptions,
  type DecodedStereoClip,
  type DialogueVoiceAnalysis,
  type DialogueVoiceAnalysisOptions,
} from './audio-incremental-mix';
import { HashService } from './HashService';
import { probeMp3Bytes } from './mp3-header';
import {
  decodeWavMouthPosePcm,
  detectWavSilences,
} from './wav-audio-analysis';
import {
  dialogueAnalysisCacheKey,
  dialogueEnergy,
} from './analyze-mouth-pose-pcm';
import { constants } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  EncodePngSequenceRequestSchema,
  MuxAudioMixRequestSchema,
  MuxProbeExpectationSchema,
  MuxSingleAudioRequestSchema,
  VideoProbeExpectationSchema,
  type AudioProbeResult,
  type AudioTimingResult,
  type EncodePngSequenceRequest,
  type MuxAudioMixRequest,
  type MuxProbeExpectation,
  type MuxSingleAudioRequest,
  type VideoProbeExpectation,
  type VideoProbeResult,
} from '../../shared/ffmpeg-types';
import { formatFrameFileName } from '../../shared/export-types';
import {
  FLA_NATIVE_VIDEO_MAX_FRAMES,
  FLA_NATIVE_VIDEO_MAX_PIXELS,
  readFlaNativeVideoFrames,
  readFlaNativeVideoStream,
  type FlaNativeVideoProbe,
} from './fla-native-video-probe';

import { MAX_MOUTH_POSE_ANALYSIS_MS, MOUTH_POSE_SAMPLE_RATE } from '../../shared/mouth-pose-analysis-api';
import { MAX_EXPORT_SEGMENTS } from './export-cache-budget';
import { MAX_VERIFIED_WEBM_SEGMENT_FRAMES } from '../../shared/export-production-check';

interface SegmentJoin {
  directory: string;
  outputPath: string;
  names: readonly string[];
  frameCounts: readonly number[];
  fps: number;
  joinGroups?: number;
}

/** Main-only preflight evidence for the current export's exclusively created
 * private audio staging files. Never keyed by a mutable original asset path. */
export interface PreparedMixProbe {
  stamp: string;
  probe: AudioProbeResult;
  /** Verified by the frozen input reader and pinned to this private file stamp. */
  sha256?: string;
}
export async function frozenMixFileStamp(file: string): Promise<string | undefined> {
  const info = await lstat(file, { bigint: true }).catch(() => undefined);
  if (!info?.isFile() || info.nlink !== 1n || info.ino === 0n) return;
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
}

const FRAME_FILE_PATTERN = /^frame_(\d{6,})\.png$/;
const MAX_CAPTURED_OUTPUT_CHARS = 256_000;

/** Kept only by the exporting session, after successful delivery. */
export interface DecodedMp4Segments {
  starts: number[];
  rows: string[];
}

const HARDWARE_H264_ENCODERS = ['h264_nvenc', 'h264_qsv', 'h264_amf'] as const;
type HardwareH264Encoder = typeof HARDWARE_H264_ENCODERS[number];

export type FFmpegErrorCode =
  | 'EXECUTABLE_NOT_FOUND'
  | 'ENCODER_UNAVAILABLE'
  | 'FRAME_SEQUENCE_INVALID'
  | 'VIDEO_INPUT_INVALID'
  | 'AUDIO_INPUT_INVALID'
  | 'OUTPUT_ALREADY_EXISTS'
  | 'OUTPUT_NOT_WRITABLE'
  | 'PROCESS_FAILED'
  | 'PROCESS_CANCELLED'
  | 'PROBE_FAILED'
  | 'PROBE_MISMATCH';

export interface ProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

export interface ProcessRunOptions {
  cwd?: string;
  signal?: AbortSignal;
  input?: Readable;
  packetTable?: boolean;
}

export interface ProcessRunner {
  run(
    executable: string,
    args: readonly string[],
    options?: ProcessRunOptions,
  ): Promise<ProcessResult>;
  getActiveProcesses?(): readonly ActiveProcessDiagnostic[];
  getTotalProcessesStarted?(): number;
}

export interface ActiveProcessDiagnostic {
  executable: string;
  args: readonly string[];
  pid: number | null;
}

export interface FFmpegDiagnostics {
  executable: string;
  args: readonly string[];
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  stderr?: string;
  cause?: unknown;
  cleanupError?: unknown;
}

/** Restrict decoding to the selected local file and an explicit demuxer. */
function referenceVideoDemuxer(inputPath: string, allowGif: boolean): string[] {
  const extension = path.extname(inputPath).toLowerCase();
  if (allowGif && extension === '.gif') return ['-protocol_whitelist', 'file', '-f', 'gif', '-ignore_loop', '1', '-min_delay', '0'];
  if (extension === '.webm') return ['-protocol_whitelist', 'file', '-f', 'matroska'];
  return ['-protocol_whitelist', 'file', '-enable_drefs', '0', '-f', 'mov'];
}

function videoAudioFilters(startSeconds: number, durationMs: number) {
  // Prime the resampler with 100 ms of pre-roll. Anchor it to the picture,
  // then discard those 4800 samples. A completely empty interval stays empty.
  const warmStart = startSeconds - 0.1;
  return [
    'atrim=start=' + warmStart + ':end=' + (startSeconds + durationMs / 1000),
    'asetpts=PTS-(' + warmStart + ')/TB', 'aresample=48000:first_pts=0',
    'atrim=start_sample=4800:end_sample=' + (4800 + Math.round(durationMs * 48)), 'asetpts=PTS-STARTPTS',
  ];
}

export class FFmpegAdapterError extends Error {
  constructor(
    readonly code: FFmpegErrorCode,
    message: string,
    readonly diagnostics: FFmpegDiagnostics,
  ) {
    super(message, { cause: diagnostics.cause });
    this.name = 'FFmpegAdapterError';
  }
}

export interface FFmpegValidationResult {
  executable: string;
  versionLine: string;
  hasLibx264: true;
}

export interface FFmpegAudioValidationResult {
  executable: string;
  versionLine: string;
  hasAac: true;
}

export interface EncodePngSequenceResult {
  outputPath: string;
  frameCount: number;
  elapsedMs: number;
  args: readonly string[];
  versionLine: string;
  stderr: string;
}

export interface MuxSingleAudioResult {
  outputPath: string;
  videoPath: string;
  audioPath: string;
  startMs: number;
  elapsedMs: number;
  args: readonly string[];
  versionLine: string;
  stderr: string;
}

export interface MuxAudioMixResult {
  outputPath: string;
  videoPath: string;
  audioMixPlan: MuxAudioMixRequest['audioMixPlan'];
  elapsedMs: number;
  args: readonly string[];
  versionLine: string | null;
  stderr: string;
}

export interface FFmpegAdapterOptions {
  packaged?: boolean;
  ffmpegPath?: string;
  ffprobePath?: string;
  runner?: ProcessRunner;
}

function appendBounded(current: string, chunk: Buffer | string, limit = MAX_CAPTURED_OUTPUT_CHARS): string {
  const combined = `${current}${chunk.toString()}`;
  return combined.length <= limit
    ? combined
    : combined.slice(-limit);
}

export class NodeProcessRunner implements ProcessRunner {
  private readonly activeProcesses = new Map<
    object,
    ActiveProcessDiagnostic
  >();
  private totalProcessesStarted = 0;

  getActiveProcesses(): readonly ActiveProcessDiagnostic[] {
    return [...this.activeProcesses.values()].map((process) => ({
      ...process,
      args: [...process.args],
    }));
  }

  getTotalProcessesStarted(): number {
    return this.totalProcessesStarted;
  }

  run(
    executable: string,
    args: readonly string[],
    options: ProcessRunOptions = {},
  ): Promise<ProcessResult> {
    return new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      let forceKillTimer: ReturnType<typeof setTimeout> | undefined;

      const child = spawn(executable, [...args], {
        cwd: options.cwd,
        shell: false,
        stdio: [options.input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      this.totalProcessesStarted += 1;
      this.activeProcesses.set(child, {
        executable,
        args: [...args],
        pid: child.pid ?? null,
      });
      const finishReject = (error: Error) => {
        if (settled) return;
        settled = true;
        if (forceKillTimer) clearTimeout(forceKillTimer);
        this.activeProcesses.delete(child);
        options.signal?.removeEventListener('abort', abort);
        reject(error);
      };
      const abort = () => {
        if (settled) return;
        child.kill('SIGTERM');
        forceKillTimer = setTimeout(() => {
          if (!settled) child.kill('SIGKILL');
        }, 100);
      };

      if (options.signal?.aborted) {
        abort();
      } else {
        options.signal?.addEventListener('abort', abort, { once: true });
      }
      if (options.input && child.stdin) {
        void pipeline(options.input, child.stdin, { signal: options.signal }).catch(() => {
          if (!settled && child.exitCode === null && child.signalCode === null) abort();
        });
        if (options.input instanceof SegmentInput) options.input.releaseAfterDrain(child.stdin);
      }
      child.stdout!.on('data', (chunk: Buffer) => {
        // Joined tracks and remux comparisons report one short row per packet.
        stdout = appendBounded(stdout, chunk, options.packetTable ? 2 * 1024 * 1024 : MAX_CAPTURED_OUTPUT_CHARS);
      });
      child.stderr!.on('data', (chunk: Buffer) => {
        stderr = appendBounded(stderr, chunk);
      });
      child.once('error', finishReject);
      child.once('close', (code, signal) => {
        if (settled) return;
        settled = true;
        if (forceKillTimer) clearTimeout(forceKillTimer);
        this.activeProcesses.delete(child);
        options.signal?.removeEventListener('abort', abort);
        resolve({ code, signal, stdout, stderr });
      });
    });
  }
}

function executableFromEnvironment(
  explicitPath: string | undefined,
  environmentName: string,
  fallback: string,
): string {
  return explicitPath?.trim() || process.env[environmentName]?.trim() || fallback;
}

function parseVersionLine(output: string): string | null {
  const line = output
    .split(/\r?\n/u)
    .map((candidate) => candidate.trim())
    .find((candidate) => candidate.startsWith('ffmpeg version '));
  return line || null;
}

function parseRational(rawValue: unknown): number {
  if (typeof rawValue !== 'string') return Number.NaN;
  const [numeratorRaw, denominatorRaw] = rawValue.split('/');
  const numerator = Number(numeratorRaw);
  const denominator = Number(denominatorRaw);
  return denominator ? numerator / denominator : Number.NaN;
}

function technicalTail(stderr: string): string {
  return stderr.trim().slice(-8_000);
}

function createTemporaryOutputPath(outputPath: string): string {
  return path.join(
    path.dirname(outputPath),
    `.panda-stage-${randomUUID()}${path.extname(outputPath).toLowerCase()}`,
  );
}

/** Pack separated takes into a few full-length inputs for amix. Keep a
 * small gap for fractional samples produced by a resampler at a cut. */
function planMixLanes(inputs: readonly { clip: { startMs: number; endMs: number }; channels: number }[], durationMs: number) {
  if (inputs.length < 8 || inputs.some(input => input.channels !== inputs[0]!.channels || input.channels > 2)) return;
  const order = inputs.map((_, i) => i).sort((a, b) => inputs[a]!.clip.startMs - inputs[b]!.clip.startMs);
  const lanes: number[][] = [];
  for (const index of order) {
    const start = inputs[index]!.clip.startMs;
    const available = lanes.find(lane => inputs[lane.at(-1)!]!.clip.endMs + 2 <= start);
    if (available) available.push(index);
    else if (lanes.length >= inputs.length / 2) return;
    else lanes.push([index]);
  }
  const spans = new Map<number, { delay: number; samples: number }>();
  for (const lane of lanes) lane.forEach((index, i) => {
    const start = i === 0 ? 0 : inputs[index]!.clip.startMs;
    const next = lane[i + 1];
    const end = next === undefined ? durationMs : inputs[next]!.clip.startMs;
    spans.set(index, { delay: inputs[index]!.clip.startMs - start, samples: (end - start) * 48 });
  });
  return { lanes, spans };
}

/** Merge contiguous changed closed-GOP segments into minimal ffprobe verification ranges. */
export function coalesceChangedSegmentRanges(
  changed: ReadonlyArray<{ readonly from: number; readonly count: number }>,
): Array<{ readonly from: number; readonly count: number }> {
  if (changed.length <= 1) return changed.map((c) => ({ from: c.from, count: c.count }));
  const sorted = [...changed].sort((a, b) => a.from - b.from);
  const merged: Array<{ from: number; count: number }> = [];
  for (const item of sorted) {
    const prev = merged[merged.length - 1];
    if (prev && prev.from + prev.count === item.from) {
      prev.count += item.count;
    } else {
      merged.push({ from: item.from, count: item.count });
    }
  }
  return merged;
}

export interface BatchDialogueAudioItem {
  readonly id: string;
  readonly sourcePath: string;
  readonly sha256: string;
  readonly expectedDurationMs?: number;
  readonly options?: DialogueVoiceAnalysisOptions;
  readonly assertCurrent: () => void;
}

export type BatchDialogueAudioFailureReason =
  | 'decode-failed'
  | 'truncated-output'
  | 'tool-missing'
  | 'disk-error';

export interface BatchDialogueAudioFailure {
  readonly id: string;
  readonly reason: BatchDialogueAudioFailureReason;
  readonly message: string;
}

export interface BatchDialogueAudioResult {
  readonly results: ReadonlyMap<string, DialogueVoiceAnalysis>;
  readonly failed: ReadonlyMap<string, BatchDialogueAudioFailure>;
  readonly ffmpegSpawns: number;
  readonly tempBytesWritten: number;
  readonly abortedReason?: 'tool-missing' | 'disk-error';
}

const MAX_BATCH_AUDIO_INPUTS = 64;
const MAX_BATCH_AUDIO_CMD_CHARS = 24_000;
const DISK_ERROR_CODES = new Set(['ENOSPC', 'EIO', 'EROFS', 'EDQUOT']);
const TOOL_MISSING_CODES = new Set(['ENOENT', 'EACCES', 'EPERM']);
const DISK_STDERR_PATTERN = /no space left on device|disk full|i\/o error|read-only file system|input\/output error/iu;

function classifyBatchDecodeFatalError(error: unknown, stderr = ''): 'tool-missing' | 'disk-error' | null {
  if (error instanceof FFmpegAdapterError) {
    if (error.code === 'EXECUTABLE_NOT_FOUND') return 'tool-missing';
    if (error.cause) {
      const causeFatal = classifyBatchDecodeFatalError(error.cause);
      if (causeFatal) return causeFatal;
    }
  }
  const code = error && typeof error === 'object' && 'code' in error
    ? String((error as { code?: unknown }).code ?? '')
    : '';
  if (TOOL_MISSING_CODES.has(code)) return 'tool-missing';
  if (DISK_ERROR_CODES.has(code)) return 'disk-error';
  if (stderr && DISK_STDERR_PATTERN.test(stderr)) return 'disk-error';
  return null;
}

async function isDecodedClipTruncated(decodedMs: number, work: {
  sourcePath: string; expectedDurationMs?: number; options: DialogueVoiceAnalysisOptions;
}, signal?: AbortSignal): Promise<boolean> {
  const expected = work.expectedDurationMs;
  if (!expected || !Number.isFinite(expected) || decodedMs + 1 >= expected) return false;
  if (path.extname(work.sourcePath).toLowerCase() !== '.mp3') return true;
  // A container can include encoder padding. Only discount padding verified in this file.
  const info = probeMp3Bytes(await readFile(work.sourcePath, { signal }));
  if (!info?.gaplessSamples) return true;
  const rate = work.options.playbackRate ?? 1;
  const offset = work.options.sourceOffsetMs ?? 0;
  const containerMs = (info.durationSeconds * 1000 - offset) / rate;
  if (expected > containerMs + 1) return true;
  const audibleMs = (info.gaplessSamples * 1000 / info.sampleRate - offset) / rate;
  // atempo works in short overlapping windows and may end partway through one.
  const tolerance = work.options.preservePitch && rate !== 1 ? 20 : 1;
  return decodedMs + tolerance < Math.min(expected, audibleMs);
}

export function validPictureRows(rows: string[], frames: number) {
  if (rows.length !== frames + 1 || !/^stream\|h264\|avc1\|1\/\d+\|SHA256:[\da-f]{64}$/iu.test(rows[frames]!) ||
    !rows.slice(0, frames).every(row => /^packet\|-?\d+\|-?\d+\|\d+\|\d+\|[^|]+\|SHA256:[\da-f]{64}$/iu.test(row))) return;
  return rows;
}

/** Only closed, independently inspected GOPs qualify. Verify the global
 * clock before removing absolute positions from the proof of each GOP. */
export function segmentDecodeKeys({ starts, rows }: DecodedMp4Segments): string[] | undefined {
  const frames = rows.length - 1;
  if (frames < 1 || !validPictureRows(rows, frames) || starts[0] !== 0 ||
      starts.some((start, i) => !Number.isSafeInteger(start) || start >= frames || start <= (starts[i - 1] ?? -1))) return;
  const delay = Number(rows[0]!.split('|')[2]);
  if (!Number.isSafeInteger(delay) || delay > 0 || delay < -16_000) return;
  const keys: string[] = [];
  for (const [index, from] of starts.entries()) {
    const end = starts[index + 1] ?? frames;
    const hash = createHash('sha256').update(JSON.stringify([rows[frames], end - from, delay]));
    // B-frames may be decoded before earlier presentation slots. Require
    // a bijection over this closed GOP's slots and bind each relative PTS
    // to the corresponding decode-order payload; never sort the rows.
    const presentations = new Uint8Array(end - from);
    for (let i = from; i < end; i++) {
      const [, pts, dts, duration, size, flags, digest] = rows[i]!.split('|');
      const presentation = Number(pts) / 1000 - from;
      if (!Number.isSafeInteger(presentation) || presentation < 0 || presentation >= presentations.length ||
          presentations[presentation] || Number(dts) !== i * 1000 + delay || duration !== '1000' ||
          !(Number(size) > 0) || (i === from && (presentation !== 0 || !flags?.startsWith('K')))) return;
      presentations[presentation] = 1;
      hash.update(JSON.stringify([i - from, presentation, size, flags, digest]));
    }
    keys.push(hash.digest('hex'));
  }
  return keys;
}

export class FFmpegAdapter {
  processDelivery(work: ReviewWork, output: string, signal: AbortSignal) {
    return processDelivery(args => this.runProcess(this.ffmpegPath, args, { signal }), work, output);
  }

  readonly ffmpegPath: string;
  readonly ffprobePath: string;
  private readonly runner: ProcessRunner;
  private readonly customRunner: boolean;
  private readonly incrementalAudioCache: IncrementalAudioMixCache;
  private readonly encodedAudio = new ByteBoundedLru<Buffer>(16 * 1024 * 1024);
  private aacEncoder?: (
    pcm: MixedStereoPcm,
    bitrateBps: number,
    signal?: AbortSignal,
  ) => Promise<Mp4AudioTrackInput | null>;
  private validatedMp4Capabilities?: {
    identity: string;
    versionLine: string;
    hasLibx264: boolean;
    hasAac: boolean;
  };

  private readonly packaged: boolean;

  constructor(options: FFmpegAdapterOptions = {}) {
    this.packaged = Boolean(options.packaged);
    this.ffmpegPath = executableFromEnvironment(
      options.ffmpegPath,
      'PANDA_STAGE_FFMPEG_PATH',
      process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg',
    );
    this.ffprobePath = executableFromEnvironment(
      options.ffprobePath,
      'PANDA_STAGE_FFPROBE_PATH',
      process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe',
    );
    this.customRunner = Boolean(options.runner);
    this.runner = options.runner ?? new NodeProcessRunner();
    this.incrementalAudioCache = new IncrementalAudioMixCache({
      allowInProcessWav: !this.customRunner,
      decodeNonWavToStereo48k: async (sourcePath, opts, signal) =>
        (await this.decodeAudioClipsToStereo48k([sourcePath], opts, signal))?.[0] ?? null,
    });
  }

  private persistentAacSegments?: import('./export-aac-segments').PersistentAacSegmentStore;

  setPersistentAudioStores(stores: {
    readonly clips?: import('./audio-incremental-mix').PersistentAudioClipStore;
    readonly aacSegments?: import('./export-aac-segments').PersistentAacSegmentStore;
  }): void {
    this.incrementalAudioCache.setPersistentClipStore(stores.clips);
    this.persistentAacSegments = stores.aacSegments;
  }

  clearAudioMixCache(): void {
    this.incrementalAudioCache.clear();
    this.encodedAudio.clear();
  }

  prepareDialogueAudio(
    source: string,
    sha256: string,
    assertCurrent: () => void,
    signal?: AbortSignal,
    options?: DialogueVoiceAnalysisOptions,
  ) {
    return this.incrementalAudioCache.analyzeDialogueVoice(source, sha256, assertCurrent, options, signal);
  }

  /**
   * Batched dialogue audio decode & energy analysis (#2747):
   * - Serves cached hits & supported PCM WAVs with 0 FFmpeg spawns.
   * - Deduplicates identical (sha256, trim, rate, preservePitch) lines.
   * - Groups compatible non-WAV clips into a single batched FFmpeg decode (1 spawn for 50 clean MP3s).
   * - Verifies output identity, order, and non-truncation; isolates corrupt inputs via binary split.
   * - Stops splitting immediately on tool-missing, disk error, or AbortSignal and cleans all temp files.
   */
  async prepareDialogueAudioBatch(
    items: readonly BatchDialogueAudioItem[],
    signal?: AbortSignal,
    tempRootDir?: string,
  ): Promise<BatchDialogueAudioResult> {
    signal?.throwIfAborted();
    const results = new Map<string, DialogueVoiceAnalysis>();
    const failed = new Map<string, BatchDialogueAudioFailure>();
    let ffmpegSpawns = 0;
    let tempBytesWritten = 0;
    let abortedReason: 'tool-missing' | 'disk-error' | undefined;

    if (items.length === 0) {
      return { results, failed, ffmpegSpawns, tempBytesWritten };
    }

    type UniqueWorkItem = {
      readonly cacheKey: string;
      readonly sourcePath: string;
      readonly sha256: string;
      readonly expectedDurationMs?: number;
      readonly options: DialogueVoiceAnalysisOptions;
      readonly decodeOptions: AudioDecodeOptions;
      readonly isNormalFull: boolean;
      readonly members: BatchDialogueAudioItem[];
    };

    const uniqueByKey = new Map<string, UniqueWorkItem>();
    for (const item of items) {
      const opts = item.options ?? {};
      const rate = opts.playbackRate ?? 1;
      const hasTrim = (opts.sourceOffsetMs ?? 0) > 0 || opts.sourceDurationMs !== undefined;
      const cacheKey = dialogueAnalysisCacheKey({
        sha256: item.sha256,
        sourceOffsetMs: opts.sourceOffsetMs,
        sourceDurationMs: opts.sourceDurationMs,
        durationMs: opts.durationMs,
        playbackRate: opts.playbackRate,
        preservePitch: opts.preservePitch,
      });
      const groupKey = JSON.stringify([cacheKey, item.expectedDurationMs ?? opts.durationMs]);
      const existing = uniqueByKey.get(groupKey);
      if (existing) {
        existing.members.push(item);
        continue;
      }
      uniqueByKey.set(groupKey, {
        cacheKey,
        sourcePath: item.sourcePath,
        sha256: item.sha256,
        expectedDurationMs: item.expectedDurationMs ?? opts.durationMs,
        options: opts,
        decodeOptions: {
          playbackRate: rate,
          preservePitch: Boolean(opts.preservePitch),
          ...(opts.sourceOffsetMs !== undefined ? { sourceOffsetMs: opts.sourceOffsetMs } : {}),
          ...(opts.sourceDurationMs !== undefined ? { sourceDurationMs: opts.sourceDurationMs } : {}),
        },
        isNormalFull: rate === 1 && !hasTrim && !opts.preservePitch,
        members: [item],
      });
    }

    const assertAllCurrent = (work: UniqueWorkItem) => {
      for (const member of work.members) member.assertCurrent();
    };
    const recordFailure = (work: UniqueWorkItem, reason: BatchDialogueAudioFailureReason, message: string) => {
      for (const member of work.members) {
        failed.set(member.id, { id: member.id, reason, message });
      }
    };
    const recordSuccess = (work: UniqueWorkItem, analysis: DialogueVoiceAnalysis) => {
      for (const member of work.members) {
        results.set(member.id, {
          ...analysis,
          levels: analysis.levels.map((sample) => ({ ...sample })),
        });
      }
    };

    const pendingDecode: UniqueWorkItem[] = [];
    for (const work of uniqueByKey.values()) {
      signal?.throwIfAborted();
      assertAllCurrent(work);
      // 1. Reuse existing analysis cache hit
      const cached = this.incrementalAudioCache.getCachedDialogueAnalysis(work.cacheKey);
      if (cached && !await isDecodedClipTruncated(cached.durationMs, work, signal)) {
        recordSuccess(work, { ...cached, source: 'cache' });
        continue;
      }
      // 2. Reuse existing decoded 48kHz stereo clip for normal-speed full clips
      if (work.isNormalFull) {
        const cachedClip = await this.incrementalAudioCache.getCachedNormalVoiceClip(work.sha256);
        signal?.throwIfAborted();
        assertAllCurrent(work);
        if (cachedClip && !await isDecodedClipTruncated(cachedClip.frameCount * 1000 / cachedClip.sampleRate, work, signal)) {
          const clipDurationMs = (cachedClip.frameCount / cachedClip.sampleRate) * 1000;
          const targetDurationMs = work.options.durationMs !== undefined && work.options.durationMs > 0
            ? Math.min(clipDurationMs, work.options.durationMs)
            : clipDurationMs;
          const levels = dialogueEnergy(cachedClip, targetDurationMs);
          if (levels.length > 0) {
            const entry = { sampleRate: cachedClip.sampleRate, durationMs: targetDurationMs, levels };
            await this.incrementalAudioCache.storeDialogueAnalysis(work.cacheKey, entry);
            recordSuccess(work, { ...entry, source: 'cache' });
            continue;
          }
        }
      }
      // 3. In-process native WAV analysis (0 FFmpeg spawns)
      const nativeWav = await this.incrementalAudioCache.tryAnalyzeNativeWav(
        work.sourcePath,
        work.sha256,
        () => assertAllCurrent(work),
        work.options,
        signal,
      );
      if (nativeWav) {
        recordSuccess(work, nativeWav);
        continue;
      }
      // 4. Preflight readability so known-missing / empty files are isolated before batching
      try {
        const statInfo = await lstat(work.sourcePath);
        if (!statInfo.isFile() || statInfo.size <= 0 || statInfo.size > 128 * 1024 ** 2) {
          recordFailure(work, 'decode-failed', 'Audio input is missing, empty, or exceeds decode limit.');
          continue;
        }
      } catch (error) {
        if (signal?.aborted) throw error;
        recordFailure(work, 'decode-failed', 'Audio input could not be read.');
        continue;
      }
      if (!Number.isFinite(work.decodeOptions.playbackRate) || work.decodeOptions.playbackRate <= 0) {
        recordFailure(work, 'decode-failed', 'Invalid audio playback rate.');
        continue;
      }
      pendingDecode.push(work);
    }

    // Group remaining misses by compatible FFmpeg decode filter parameters
    const groups = new Map<string, { opts: AudioDecodeOptions; items: UniqueWorkItem[] }>();
    for (const work of pendingDecode) {
      const o = work.decodeOptions;
      const gKey = JSON.stringify([
        o.sourceOffsetMs ?? null,
        o.sourceDurationMs ?? null,
        o.playbackRate,
        o.preservePitch,
        Boolean(o.reverse),
      ]);
      const bucket = groups.get(gKey);
      if (bucket) bucket.items.push(work);
      else groups.set(gKey, { opts: o, items: [work] });
    }

    const decodeFilterArgs = (opts: AudioDecodeOptions): string => {
      const filters: string[] = [];
      if (opts.sourceOffsetMs !== undefined || opts.sourceDurationMs !== undefined) {
        const startSec = this.seconds(opts.sourceOffsetMs ?? 0);
        const durPart = opts.sourceDurationMs !== undefined
          ? `:duration=${this.seconds(Math.max(0, opts.sourceDurationMs))}`
          : '';
        filters.push(`atrim=start=${startSec}${durPart}`, 'asetpts=PTS-STARTPTS');
      }
      if (opts.reverse) {
        filters.push('areverse', 'asetpts=PTS-STARTPTS');
      }
      if (opts.playbackRate !== 1) {
        if (opts.preservePitch) {
          filters.push('aresample=48000');
          let remaining = opts.playbackRate;
          while (remaining > 2.0) {
            filters.push('atempo=2.0');
            remaining /= 2.0;
          }
          while (remaining < 0.5) {
            filters.push('atempo=0.5');
            remaining /= 0.5;
          }
          if (Math.abs(remaining - 1) > 1e-6) {
            filters.push(`atempo=${remaining.toFixed(6)}`);
          }
        } else {
          filters.push('aresample=48000', `asetrate=${Math.round(48_000 * opts.playbackRate)}`);
        }
      }
      filters.push('aresample=48000');
      return filters.join(',');
    };

    const runChunkWithIsolation = async (
      chunk: UniqueWorkItem[],
      opts: AudioDecodeOptions,
      filterChain: string,
    ): Promise<void> => {
      signal?.throwIfAborted();
      if (abortedReason || chunk.length === 0) return;
      for (const work of chunk) assertAllCurrent(work);

      let dir: string | undefined;
      try {
        dir = await mkdtemp(path.join(tempRootDir ?? tmpdir(), 'panda-adec-'));
      } catch (error) {
        if (signal?.aborted) throw error;
        const fatal = classifyBatchDecodeFatalError(error) ?? 'disk-error';
        abortedReason = fatal;
        for (const work of chunk) recordFailure(work, fatal, 'Temporary directory unavailable for batch audio decode.');
        return;
      }

      const outFiles = chunk.map((_, i) => path.join(dir!, `${i}.f32`));
      const args = [
        '-y', '-v', 'error',
        ...chunk.flatMap((work) => ['-i', work.sourcePath]),
        ...outFiles.flatMap((outFile, i) => [
          ...(outFiles.length > 1 ? ['-map', `${i}:a:0`] : []),
          '-af', filterChain, '-ar', '48000', '-ac', '2', '-c:a', 'pcm_f32le', '-f', 'f32le', outFile,
        ]),
      ];

      let res: ProcessResult;
      try {
        ffmpegSpawns += 1;
        res = await this.runProcess(this.ffmpegPath, args, { signal });
      } catch (error) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        dir = undefined;
        if (signal?.aborted) throw error;
        const fatal = classifyBatchDecodeFatalError(error);
        if (fatal) {
          abortedReason = fatal;
          for (const work of chunk) recordFailure(work, fatal, 'FFmpeg executable or disk error stopped batch decode.');
          return;
        }
        if (chunk.length === 1) {
          recordFailure(chunk[0]!, 'decode-failed', 'Audio decode process failed.');
          return;
        }
        const mid = Math.floor(chunk.length / 2);
        await runChunkWithIsolation(chunk.slice(0, mid), opts, filterChain);
        if (!abortedReason && !signal?.aborted) {
          await runChunkWithIsolation(chunk.slice(mid), opts, filterChain);
        }
        return;
      }

      try {
        signal?.throwIfAborted();
        const stderrFatal = classifyBatchDecodeFatalError(null, res.stderr);
        if (stderrFatal) {
          abortedReason = stderrFatal;
          for (const work of chunk) recordFailure(work, stderrFatal, res.stderr.trim() || 'Disk error during batch decode.');
          return;
        }
        if (res.code !== 0 || (chunk.length > 1 && res.stderr.trim())) {
          // Clean temp dir BEFORE recursing so temp disk usage stays bounded.
          await rm(dir, { recursive: true, force: true }).catch(() => undefined);
          dir = undefined;
          if (chunk.length === 1) {
            recordFailure(chunk[0]!, 'decode-failed', res.stderr.trim() || 'FFmpeg audio decode failed.');
            return;
          }
          const mid = Math.floor(chunk.length / 2);
          await runChunkWithIsolation(chunk.slice(0, mid), opts, filterChain);
          if (!abortedReason && !signal?.aborted) {
            await runChunkWithIsolation(chunk.slice(mid), opts, filterChain);
          }
          return;
        }

        // Verify each output strictly in order: existence, non-empty alignment, and non-truncation.
        const retryItems: UniqueWorkItem[] = [];
        const rejectOutput = ({ work, reason, message }: { work: UniqueWorkItem; reason: BatchDialogueAudioFailureReason; message: string }) => {
          if (chunk.length > 1) retryItems.push(work);
          else recordFailure(work, reason, message);
        };
        for (let i = 0; i < chunk.length; i++) {
          signal?.throwIfAborted();
          const work = chunk[i]!;
          const outFile = outFiles[i]!;
          let clip: DecodedStereoClip;
          try {
            const info = await lstat(outFile);
            if (!info.isFile() || info.size < 8 || info.size > 128 * 1024 ** 2 || info.size % 8 !== 0) {
              rejectOutput({ work, reason: 'decode-failed', message: 'Decoded audio output is missing or invalid.' });
              continue;
            }
            tempBytesWritten += info.size;
            const raw = await readFile(outFile, { signal });
            if (raw.byteLength !== info.size || raw.byteLength < 8 || raw.byteLength % 8 !== 0) {
              rejectOutput({ work, reason: 'decode-failed', message: 'Decoded audio output is misaligned.' });
              continue;
            }
            const stereo = raw.byteOffset % 4 === 0
              ? new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4)
              : new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
            const frameCount = stereo.length / 2;
            const decodedDurationMs = (frameCount / 48_000) * 1000;
            if (await isDecodedClipTruncated(decodedDurationMs, work, signal)) {
              rejectOutput({
                work,
                reason: 'truncated-output',
                message: `Decoded audio output truncated (${Math.round(decodedDurationMs)}ms vs expected ${work.expectedDurationMs}ms).`,
              });
              continue;
            }
            clip = { sampleRate: 48_000, frameCount, stereo };
          } catch (error) {
            if (signal?.aborted) throw error;
            const fatal = classifyBatchDecodeFatalError(error);
            if (fatal === 'disk-error') {
              abortedReason = fatal;
              for (let j = i; j < chunk.length; j++) {
                recordFailure(chunk[j]!, fatal, 'Disk read error during batch decode.');
              }
              return;
            }
            rejectOutput({ work, reason: 'decode-failed', message: 'Failed to read decoded audio output.' });
            continue;
          }
          assertAllCurrent(work);
          const clipDurationMs = (clip.frameCount / clip.sampleRate) * 1000;
          const targetDurationMs = work.options.durationMs !== undefined && work.options.durationMs > 0
            ? Math.min(clipDurationMs, work.options.durationMs)
            : clipDurationMs;
          const levels = dialogueEnergy(clip, targetDurationMs);
          if (levels.length === 0) {
            recordFailure(work, 'decode-failed', 'Decoded audio energy could not be computed.');
            continue;
          }
          const entry = { sampleRate: clip.sampleRate, durationMs: targetDurationMs, levels };
          await this.incrementalAudioCache.storeDialogueAnalysis(
            work.cacheKey,
            entry,
            work.isNormalFull ? { sha256: work.sha256, clip: clip } : undefined,
          );
          recordSuccess(work, { ...entry, source: 'decoded-48k' });
        }
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        dir = undefined;
        // Re-verify any individually truncated/missing items from a multi-file batch in isolation
        for (const retry of retryItems) {
          if (abortedReason || signal?.aborted) break;
          await runChunkWithIsolation([retry], opts, filterChain);
        }
      } finally {
        if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    };

    for (const { opts, items: groupItems } of groups.values()) {
      if (abortedReason || signal?.aborted) {
        if (abortedReason) {
          for (const work of groupItems) {
            recordFailure(work, abortedReason, 'Batch decode halted due to prior tool or disk error.');
          }
        }
        continue;
      }
      const filterChain = decodeFilterArgs(opts);
      // Split only if needed to respect Windows CreateProcess command-line length (~32k)
      let currentChunk: UniqueWorkItem[] = [];
      let currentChars = 64;
      const chunks: UniqueWorkItem[][] = [];
      for (const work of groupItems) {
        const estChars = work.sourcePath.length + filterChain.length + 140;
        if (
          currentChunk.length > 0 &&
          (currentChunk.length >= MAX_BATCH_AUDIO_INPUTS || currentChars + estChars > MAX_BATCH_AUDIO_CMD_CHARS)
        ) {
          chunks.push(currentChunk);
          currentChunk = [];
          currentChars = 64;
        }
        currentChunk.push(work);
        currentChars += estChars;
      }
      if (currentChunk.length > 0) chunks.push(currentChunk);

      for (const chunk of chunks) {
        if (abortedReason) {
          for (const work of chunk) {
            recordFailure(work, abortedReason, 'Batch decode halted due to prior tool or disk error.');
          }
          continue;
        }
        await runChunkWithIsolation(chunk, opts, filterChain);
      }
    }

    signal?.throwIfAborted();
    if (abortedReason) for (const { id } of items) {
      if (!results.has(id) && !failed.has(id)) failed.set(id, { id, reason: abortedReason, message: 'Batch halted.' });
    }
    return {
      results,
      failed,
      ffmpegSpawns,
      tempBytesWritten,
      ...(abortedReason ? { abortedReason } : {}),
    };
  }

  private async decodeAudioClipsToStereo48k(
    sourcePaths: string[],
    opts: import('./audio-incremental-mix').AudioDecodeOptions,
    signal?: AbortSignal,
  ): Promise<DecodedStereoClip[] | null> {
    if (this.customRunner) return null;
    const rate = opts.playbackRate;
    if (!Number.isFinite(rate) || rate <= 0) return null;
    const dir = await mkdtemp(path.join(tmpdir(), 'panda-adec-'));
    const files = sourcePaths.map((_, i) => path.join(dir, i + '.f32'));
    try {
      const filters: string[] = [];
      if (opts.sourceOffsetMs !== undefined || opts.sourceDurationMs !== undefined) {
        const startSec = this.seconds(opts.sourceOffsetMs ?? 0);
        const durPart = opts.sourceDurationMs !== undefined
          ? `:duration=${this.seconds(Math.max(0, opts.sourceDurationMs))}`
          : '';
        filters.push(`atrim=start=${startSec}${durPart}`, 'asetpts=PTS-STARTPTS');
      }
      if (opts.reverse) {
        filters.push('areverse', 'asetpts=PTS-STARTPTS');
      }
      if (rate !== 1) {
        if (opts.preservePitch) {
          filters.push('aresample=48000');
          let remaining = rate;
          while (remaining > 2.0) {
            filters.push('atempo=2.0');
            remaining /= 2.0;
          }
          while (remaining < 0.5) {
            filters.push('atempo=0.5');
            remaining /= 0.5;
          }
          if (Math.abs(remaining - 1) > 1e-6) {
            filters.push(`atempo=${remaining.toFixed(6)}`);
          }
        } else {
          // Match canonical buildMuxAudioMixArguments: normalize to 48 kHz BEFORE asetrate
          // so non-48 kHz sources (24 kHz / 44.1 kHz) never compound sample-rate drift.
          filters.push('aresample=48000', `asetrate=${Math.round(48_000 * rate)}`);
        }
      }
      filters.push('aresample=48000');
      const args = [
        '-y', '-v', 'error',
        ...sourcePaths.flatMap(file => ['-i', file]),
        ...files.flatMap((outFile, i) => [
          ...(files.length > 1 ? ['-map', i + ':a:0'] : []),
          '-af', filters.join(','), '-ar', '48000', '-ac', '2', '-c:a', 'pcm_f32le', '-f', 'f32le', outFile,
        ]),
      ];
      const res = await this.runProcess(this.ffmpegPath, args, { signal });
      signal?.throwIfAborted();
      // A successful sibling can mask a damaged stream in FFmpeg's
      // aggregate error rate. Fall back to the original individual reads.
      if (res.code !== 0 || (files.length > 1 && res.stderr.trim())) return null;
      const decoded: DecodedStereoClip[] = [];
      for (const file of files) {
        const info = await lstat(file);
        if (!info.isFile() || info.size > 128 * 1024 ** 2) return null;
        const raw = await readFile(file, { signal });
        if (raw.byteLength < 8 || raw.byteLength % 8 !== 0) return null;
        const stereo = raw.byteOffset % 4 === 0
          ? new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4)
          : new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
        decoded.push({ sampleRate: 48_000, frameCount: stereo.length / 2, stereo });
      }
      return decoded;
    } catch {
      if (signal?.aborted) throw signal.reason;
      return null;
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  setAacEncoder(
    encoder: ((pcm: MixedStereoPcm, bitrateBps: number, signal?: AbortSignal) => Promise<Mp4AudioTrackInput | null>) | undefined,
  ): void {
    this.aacEncoder = encoder;
  }

  getActiveProcessCount(): number {
    return this.runner.getActiveProcesses?.().length ?? 0;
  }

  getProcessDiagnostics(): {
    active: readonly ActiveProcessDiagnostic[];
    totalStarted: number;
  } {
    return {
      active: this.runner.getActiveProcesses?.() ?? [],
      totalStarted: this.runner.getTotalProcessesStarted?.() ?? 0,
    };
  }

  async getResumeEncoderIdentity(): Promise<string | undefined> {
    // Limit disk reuse to a concrete installed executable, never an
    // ambiguous PATH lookup. File replacement selects a fresh checkpoint.
    return this.installedIdentity(this.ffmpegPath, process.env.PANDA_STAGE_EXPORT_INDEPENDENT_MP4 === 'cavlc'
      ? 'software-encoder-i420-cavlc-v1' : 'software-encoder-v2');
  }

  private readonly sessionEncoderId = randomUUID();

  async getFastAacIdentity() {
    if (!this.aacEncoder) return 'disabled';
    const root = process.env.SystemRoot;
    const mft = process.platform === 'win32' && root && process.versions.electron && process.versions.chrome
      ? await this.installedIdentity(path.join(root, 'System32', 'mfAACEnc.dll'), 'aac-mft-v1') : undefined;
    // Unknown backends can still encode and reuse within this process.
    return JSON.stringify(['webcodecs-aac', 192000, 2, 48000, process.versions.electron,
      process.versions.chrome, mft ?? this.sessionEncoderId]);
  }

  getProbeIdentity() {
    return this.installedIdentity(this.ffprobePath, 'mp4-probe-v1');
  }

  private async installedIdentity(file: string, kind: string): Promise<string | undefined> {
    if (!path.isAbsolute(file)) return undefined;
    const executable = await stat(file, { bigint: true }).catch(() => undefined);
    if (!executable?.isFile()) return undefined;
    return JSON.stringify([kind, file, executable.dev.toString(),
      executable.ino.toString(), executable.size.toString(), executable.mtimeNs.toString(), executable.ctimeNs.toString()]);
  }

  async getVersion(signal?: AbortSignal): Promise<string> {
    const args = ['-version'];
    const result = await this.runProcess(this.ffmpegPath, args, { signal });
    if (signal?.aborted) {
      throw this.cancelledError(
        this.ffmpegPath,
        args,
        result.code,
        result.signal,
        result.stderr,
      );
    }
    const versionLine = parseVersionLine(`${result.stdout}\n${result.stderr}`);
    if (result.code !== 0 || !versionLine) {
      throw new FFmpegAdapterError(
        'PROCESS_FAILED',
        'FFmpeg 版本检查失败，请确认开发环境中的可执行文件有效。',
        {
          executable: this.ffmpegPath,
          args,
          exitCode: result.code,
          signal: result.signal,
          stderr: technicalTail(result.stderr),
        },
      );
    }
    return versionLine;
  }

  private async readExecutableCapabilities(signal?: AbortSignal) {
    if (signal?.aborted) {
      throw this.cancelledError(this.ffmpegPath, [], null, 'SIGTERM');
    }
    const identity = await this.getResumeEncoderIdentity();
    if (signal?.aborted) {
      throw this.cancelledError(this.ffmpegPath, [], null, 'SIGTERM');
    }
    if (identity && this.validatedMp4Capabilities?.identity === identity) {
      return {
        versionLine: this.validatedMp4Capabilities.versionLine,
        hasLibx264: true as const,
        hasAac: true as const,
      };
    }
    // The normal encoder listing already prints the build version on stderr.
    const args = ['-encoders'];
    const result = await this.runProcess(this.ffmpegPath, args, { signal });
    if (signal?.aborted) {
      throw this.cancelledError(
        this.ffmpegPath,
        args,
        result.code,
        result.signal,
        result.stderr,
      );
    }
    const encoderOutput = `${result.stdout}\n${result.stderr}`;
    if (result.code !== 0) {
      throw new FFmpegAdapterError(
        'ENCODER_UNAVAILABLE',
        '当前 FFmpeg 无法列出可用编码器，请确认可执行文件有效。',
        {
          executable: this.ffmpegPath,
          args,
          exitCode: result.code,
          signal: result.signal,
          stderr: technicalTail(result.stderr),
        },
      );
    }
    const versionLine = parseVersionLine(encoderOutput) ?? await this.getVersion(signal);
    // A build flag such as --enable-libx264 does not prove this encoder exists.
    const hasLibx264 = /^\s*V\S*\s+libx264(?:\s|$)/imu.test(encoderOutput);
    const hasAac = /^\s*A\S*\s+aac\s/imu.test(encoderOutput);
    if (identity && hasLibx264 && hasAac) {
      const postIdentity = await this.getResumeEncoderIdentity();
      if (postIdentity === identity) {
        this.validatedMp4Capabilities = {
          identity,
          versionLine,
          hasLibx264: true,
          hasAac: true,
        };
      }
    }
    return {
      versionLine,
      args,
      result,
      hasLibx264,
      hasAac,
    };
  }

  async validateExecutable(signal?: AbortSignal): Promise<FFmpegValidationResult> {
    const capabilities = await this.readExecutableCapabilities(signal);
    if (!capabilities.hasLibx264) {
      throw new FFmpegAdapterError(
        'ENCODER_UNAVAILABLE',
        '当前 FFmpeg 不包含 libx264，无法生成符合要求的 H.264 视频。',
        {
          executable: this.ffmpegPath,
          args: capabilities.args,
          exitCode: capabilities.result.code,
          signal: capabilities.result.signal,
          stderr: technicalTail(capabilities.result.stderr),
        },
      );
    }
    return { executable: this.ffmpegPath, versionLine: capabilities.versionLine, hasLibx264: true };
  }

  private readonly verifiedWebmEncoders = new Map<string, Promise<{ versionLine: string }>>();

  private async validateWebmExecutable(encoder: 'libvpx-vp9' | 'libopus', signal?: AbortSignal) {
    if (!this.customRunner) {
      if (signal?.aborted) {
        throw this.cancelledError(this.ffmpegPath, ['-hide_banner', '-encoders'], null, 'SIGTERM');
      }
      let pending = this.verifiedWebmEncoders.get(encoder);
      if (!pending) {
        // Keep the shared capability probe unbound from any single caller's AbortSignal
        // so cancelling one job never fails concurrent WebM workers sharing the cache.
        pending = (async () => {
          const versionLine = await this.getVersion();
          for (const [flag, capability] of [['-encoders', encoder], ['-muxers', 'webm']] as const) {
            const args = ['-hide_banner', flag];
            const result = await this.runProcess(this.ffmpegPath, args);
            if (result.code !== 0 || !`${result.stdout}\n${result.stderr}`.split(/\s+/u).includes(capability)) {
              throw new FFmpegAdapterError('ENCODER_UNAVAILABLE', `FFmpeg 缺少 WebM 所需的 ${capability}。`, {
                executable: this.ffmpegPath, args, exitCode: result.code, signal: result.signal, stderr: technicalTail(result.stderr),
              });
            }
          }
          return { versionLine };
        })();
        this.verifiedWebmEncoders.set(encoder, pending);
        void pending.catch(() => { this.verifiedWebmEncoders.delete(encoder); });
      }
      const verified = await pending;
      if (signal?.aborted) {
        throw this.cancelledError(this.ffmpegPath, ['-hide_banner', '-encoders'], null, 'SIGTERM');
      }
      return verified;
    }
    const versionLine = await this.getVersion(signal);
    for (const [flag, capability] of [['-encoders', encoder], ['-muxers', 'webm']] as const) {
      const args = ['-hide_banner', flag];
      const result = await this.runProcess(this.ffmpegPath, args, { signal });
      if (signal?.aborted) throw this.cancelledError(this.ffmpegPath, args, result.code, result.signal, result.stderr);
      if (result.code !== 0 || !`${result.stdout}\n${result.stderr}`.split(/\s+/u).includes(capability)) {
        throw new FFmpegAdapterError('ENCODER_UNAVAILABLE', `FFmpeg 缺少 WebM 所需的 ${capability}。`, {
          executable: this.ffmpegPath, args, exitCode: result.code, signal: result.signal, stderr: technicalTail(result.stderr),
        });
      }
    }
    return { versionLine };
  }

  async validateAudioMuxExecutable(
    signal?: AbortSignal,
  ): Promise<FFmpegAudioValidationResult> {
    const capabilities = await this.readExecutableCapabilities(signal);
    if (!capabilities.hasAac) {
      throw new FFmpegAdapterError(
        'ENCODER_UNAVAILABLE',
        '当前 FFmpeg 不包含 AAC 编码器，无法合成带声音的视频。',
        {
          executable: this.ffmpegPath,
          args: capabilities.args,
          exitCode: capabilities.result.code,
          signal: capabilities.result.signal,
          stderr: technicalTail(capabilities.result.stderr),
        },
      );
    }
    return { executable: this.ffmpegPath, versionLine: capabilities.versionLine, hasAac: true };
  }

  private async validateGifExecutable(signal?: AbortSignal): Promise<{ versionLine: string }> {
    const versionLine = await this.getVersion(signal);
    const listings = [
      { flag: '-encoders', names: ['gif'] },
      { flag: '-muxers', names: ['gif'] },
      { flag: '-filters', names: ['palettegen', 'paletteuse'] },
    ];
    for (const { flag, names } of listings) {
      if (signal?.aborted) throw this.cancelledError(this.ffmpegPath, [], null, 'SIGTERM');
      const args = ['-hide_banner', flag];
      const result = await this.runProcess(this.ffmpegPath, args, { signal });
      if (signal?.aborted) {
        throw this.cancelledError(this.ffmpegPath, args, result.code, result.signal, result.stderr);
      }
      const capabilities = `${result.stdout}\n${result.stderr}`.split(/\s+/u);
      const missing = names.filter((name) => !capabilities.includes(name));
      if (result.code !== 0 || missing.length > 0) {
        throw new FFmpegAdapterError('ENCODER_UNAVAILABLE', `FFmpeg 缺少 GIF 导出能力（${missing.join('、') || flag}）。`, {
          executable: this.ffmpegPath,
          args,
          exitCode: result.code,
          signal: result.signal,
          stderr: technicalTail(result.stderr),
        });
      }
    }
    return { versionLine };
  }

  async encodeSpriteSheet(request: {
    framesDirectory: string;
    outputPath: string;
    frameCount: number;
    columns: number;
    rows: number;
    fps: number;
  }, signal?: AbortSignal): Promise<void> {
    const frameCount = await this.inspectFrameSequence(request.framesDirectory);
    if (frameCount !== request.frameCount) {
      throw new Error('The sprite sheet input did not contain the scheduled frame count.');
    }
    const filter = `format=rgba,tile=layout=${request.columns}x${request.rows}:nb_frames=${frameCount}:color=black@0`;
    const args = [
      '-n', '-hide_banner', '-loglevel', 'error', '-framerate', String(request.fps),
      '-start_number', '0', '-i', path.join(request.framesDirectory, 'frame_%06d.png'),
      '-vf', filter, '-frames:v', '1', '-c:v', 'png', '-pix_fmt', 'rgba', '-threads', '1',
      '-f', 'image2', '-update', '1', request.outputPath,
    ];
    const result = await this.runProcess(this.ffmpegPath, args, { signal });
    if (signal?.aborted) throw this.cancelledError(this.ffmpegPath, args, result.code, result.signal, result.stderr);
    if (result.code !== 0) throw this.mapEncodeFailure(args, result);
  }

  async encodePngSequence(
    rawRequest: EncodePngSequenceRequest,
    signal?: AbortSignal,
    actorGifPixels?: number,
  ): Promise<EncodePngSequenceResult> {
    const request = EncodePngSequenceRequestSchema.parse(rawRequest);
    const framesDirectory = path.resolve(request.framesDirectory);
    const outputPath = path.resolve(request.outputPath);
    const frameCount = await this.inspectFrameSequence(framesDirectory);
    await this.assertOutputWritable(outputPath);
    await this.assertOverwriteAllowed(outputPath, request.overwrite);
    if (signal?.aborted) {
      throw this.cancelledError(this.ffmpegPath, [], null, 'SIGTERM');
    }
    const extension = path.extname(outputPath).toLowerCase();
    const webm = extension === '.webm';
    const gif = extension === '.gif';
    const validation = webm
      ? await this.validateWebmExecutable('libvpx-vp9', signal)
      : gif
        ? await this.validateGifExecutable(signal)
        : await this.validateExecutable(signal);
    if (signal?.aborted) {
      throw this.cancelledError(this.ffmpegPath, [], null, 'SIGTERM');
    }
    const temporaryOutputPath = createTemporaryOutputPath(outputPath);
    const palettePath = gif ? path.join(path.dirname(outputPath), `.panda-stage-palette-${randomUUID()}.png`) : undefined;
    const encode = { ...request, framesDirectory, outputPath: temporaryOutputPath, frameCount };
    const palette = 'palettegen=reserve_transparent=1' +
      (request.quality === 'compact' ? ':max_colors=96' : request.quality === 'standard' ? ':max_colors=192' : '');
    let args = this.buildEncodeArguments(encode, palettePath);
    const startedAt = performance.now();
    let result: ProcessResult | undefined;
    try {
      // A global palette buffers the split frames until its last input.
      // Only the formal actor capture supplies a trusted size. Keep the
      // disk-backed path for longer clips, low memory or incompatible builds.
      if (palettePath && actorGifPixels && actorGifPixels > 0 && frameCount <= 256 &&
          actorGifPixels * frameCount * 4 <= Math.min(64 * 1024 ** 2, freemem() / 16)) {
        const fused = this.buildEncodeArguments(encode, undefined, palette);
        const attempt = await this.runProcess(this.ffmpegPath, fused, { signal });
        if (signal?.aborted) throw this.cancelledError(this.ffmpegPath, fused, attempt.code, attempt.signal, attempt.stderr);
        if (attempt.code === 0 && (await stat(temporaryOutputPath).catch(() => undefined))?.size) {
          args = fused;
          result = attempt;
        } else {
          await rm(temporaryOutputPath, { force: true });
        }
      }
      if (palettePath && !result) {
        const paletteArgs = [
          '-n', '-hide_banner', '-loglevel', 'error',
          '-framerate', String(request.fps), '-start_number', '0',
          '-i', path.join(framesDirectory, 'frame_%06d.png'),
          '-filter_threads', '1', '-vf', palette,
          '-frames:v', '1', palettePath,
        ];
        const paletteResult = await this.runProcess(this.ffmpegPath, paletteArgs, { signal });
        if (signal?.aborted) {
          throw this.cancelledError(this.ffmpegPath, paletteArgs, paletteResult.code, paletteResult.signal, paletteResult.stderr);
        }
        if (paletteResult.code !== 0) throw this.mapEncodeFailure(paletteArgs, paletteResult);
      }
      result ??= await this.runProcess(this.ffmpegPath, args, { signal });
      if (signal?.aborted) {
        throw this.cancelledError(
          this.ffmpegPath,
          args,
          result.code,
          result.signal,
          result.stderr,
        );
      }
      if (result.code !== 0) {
        throw this.mapEncodeFailure(args, result);
      }
      const outputStats = await stat(temporaryOutputPath).catch(() => null);
      if (!outputStats?.isFile() || outputStats.size === 0) {
        throw new FFmpegAdapterError(
          'PROCESS_FAILED',
          'FFmpeg 已退出，但没有生成可用的视频文件。',
          {
            executable: this.ffmpegPath,
            args,
            exitCode: result.code,
            signal: result.signal,
            stderr: technicalTail(result.stderr),
          },
        );
      }
      if (signal?.aborted) {
        throw this.cancelledError(
          this.ffmpegPath,
          args,
          result.code,
          result.signal,
          result.stderr,
        );
      }
      if (palettePath) await rm(palettePath, { force: true });
      await this.commitTemporaryOutput(
        temporaryOutputPath,
        outputPath,
        request.overwrite,
        args,
        result,
      );
    } catch (error) {
      if (palettePath) await this.cleanupTemporaryOutput(palettePath, error);
      await this.cleanupTemporaryOutput(temporaryOutputPath, error);
      throw error;
    }
    return {
      outputPath,
      frameCount,
      elapsedMs: Math.round(performance.now() - startedAt),
      args,
      versionLine: validation.versionLine,
      stderr: technicalTail(result.stderr),
    };
  }

  async muxSingleAudio(
    rawRequest: MuxSingleAudioRequest,
    signal?: AbortSignal,
  ): Promise<MuxSingleAudioResult> {
    const request = MuxSingleAudioRequestSchema.parse(rawRequest);
    const videoPath = path.resolve(request.videoPath);
    const audioPath = path.resolve(request.audioPath);
    const outputPath = path.resolve(request.outputPath);
    await this.assertReadableInput(videoPath, 'video');
    await this.assertReadableInput(audioPath, 'audio');
    await this.assertOutputWritable(outputPath);
    await this.assertOverwriteAllowed(outputPath, request.overwrite);
    if (signal?.aborted) {
      throw this.cancelledError(this.ffmpegPath, [], null, 'SIGTERM');
    }
    const audioProbe = await this.probeAudioFile(audioPath, signal);
    if (signal?.aborted) {
      throw this.cancelledError(this.ffmpegPath, [], null, 'SIGTERM');
    }
    const validation = await this.validateAudioMuxExecutable(signal);
    if (signal?.aborted) {
      throw this.cancelledError(this.ffmpegPath, [], null, 'SIGTERM');
    }
    const temporaryOutputPath = createTemporaryOutputPath(outputPath);
    const args = this.buildMuxAudioArguments({
      videoPath,
      audioPath,
      startMs: request.startMs,
      channels: audioProbe.channels,
      outputPath: temporaryOutputPath,
      overwrite: request.overwrite,
    });
    const startedAt = performance.now();
    let result: ProcessResult;
    try {
      result = await this.runProcess(this.ffmpegPath, args, { signal });
      if (signal?.aborted) {
        throw this.cancelledError(
          this.ffmpegPath,
          args,
          result.code,
          result.signal,
          result.stderr,
        );
      }
      if (result.code !== 0) {
        throw this.mapMuxFailure(args, result, audioPath);
      }
      const outputStats = await stat(temporaryOutputPath).catch(() => null);
      if (!outputStats?.isFile() || outputStats.size === 0) {
        throw new FFmpegAdapterError(
          'PROCESS_FAILED',
          'FFmpeg 已退出，但没有生成可用的含声视频文件。',
          {
            executable: this.ffmpegPath,
            args,
            exitCode: result.code,
            signal: result.signal,
            stderr: technicalTail(result.stderr),
          },
        );
      }
      if (signal?.aborted) {
        throw this.cancelledError(
          this.ffmpegPath,
          args,
          result.code,
          result.signal,
          result.stderr,
        );
      }
      await this.commitTemporaryOutput(
        temporaryOutputPath,
        outputPath,
        request.overwrite,
        args,
        result,
      );
    } catch (error) {
      await this.cleanupTemporaryOutput(temporaryOutputPath, error);
      throw error;
    }
    return {
      outputPath,
      videoPath,
      audioPath,
      startMs: request.startMs,
      elapsedMs: Math.round(performance.now() - startedAt),
      args,
      versionLine: validation.versionLine,
      stderr: technicalTail(result.stderr),
    };
  }

  /** Both inputs have been verified and belong to the current private job. */
  async attachVerifiedSoundtrack(video: string, source: string, output: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    await this.assertOverwriteAllowed(output, false);
    if (!this.customRunner) {
      try {
        await muxMp4VideoAndM4aFiles({ videoPath: video, audioPath: source, outputPath: output, overwrite: false }, signal);
        return;
      } catch (error) {
        signal.throwIfAborted();
        if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') throw error;
        // Fall back cleanly to FFmpeg stream copy if the audio container is non-AAC/non-MP4.
      }
    }
    const args = ['-v', 'error', '-xerror', '-n', '-protocol_whitelist', 'file', '-i', video,
      '-protocol_whitelist', 'file', '-i', source, '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy',
      '-movflags', '+faststart', output];
    const result = await this.runProcess(this.ffmpegPath, args, { signal });
    signal.throwIfAborted();
    if (result.code !== 0 || result.stderr.trim()) throw new Error('Could not attach the retained MP4 soundtrack.');
  }

  async muxAudioMix(
    rawRequest: MuxAudioMixRequest,
    signal?: AbortSignal,
    preparedProbes?: ReadonlyMap<string, PreparedMixProbe>,
    timing?: SoundtrackTiming,
  ): Promise<MuxAudioMixResult> {
    const request = MuxAudioMixRequestSchema.parse(rawRequest);
    const videoPath = path.resolve(request.videoPath);
    return { ...await this.renderAudioMix(request, videoPath, signal, false, timing, preparedProbes), videoPath };
  }

  async renderFormalMp4Soundtrack(audioMixPlan: MuxAudioMixRequest['audioMixPlan'], outputPath: string, signal: AbortSignal,
    timing?: SoundtrackTiming, preparedProbes?: ReadonlyMap<string, PreparedMixProbe>): Promise<void> {
    const plan = ExportAudioMixPlanSchema.parse(audioMixPlan);
    if (!plan.clips.length || path.extname(outputPath).toLowerCase() !== '.m4a') {
      throw new Error('Formal MP4 soundtrack needs a non-empty mix and an M4A output.');
    }
    await this.renderAudioMix({ audioMixPlan: plan, outputPath, overwrite: false }, undefined, signal, false, timing, preparedProbes);
    const started = performance.now();
    const probe = await this.probeAudioFile(outputPath, signal);
    if (timing) timing.intervals.soundtrackProbeMs = Math.round(performance.now() - started);
    if (probe.codecName !== 'aac' || probe.sampleRate !== 48000 || !Number.isFinite(probe.durationSeconds) ||
        Math.abs(probe.durationSeconds - plan.durationMs / 1000) > 0.08) {
      throw new Error('The independent soundtrack does not match the formal audio clock.');
    }
  }

  async renderObservationSoundtrack(audioMixPlan: MuxAudioMixRequest['audioMixPlan'], outputPath: string, signal: AbortSignal,
    preparedProbes?: ReadonlyMap<string, PreparedMixProbe>): Promise<void> {
    const plan = ExportAudioMixPlanSchema.parse(audioMixPlan);
    if (!plan.clips.length || path.extname(outputPath).toLowerCase() !== '.wav') {
      throw new Error('Observation soundtrack requires a non-empty plan and a WAV output.');
    }
    await this.renderAudioMix({ audioMixPlan: plan, outputPath, overwrite: false }, undefined, signal, false,
      { isPreview: true, parallel: false, intervals: {} }, preparedProbes);
  }

  /** Isolated editorial buses and full mix share a fixed PCM clock, including empty buses. */
  async renderAlignedSoundtrack(rawPlan: MuxAudioMixRequest['audioMixPlan'], outputPath: string, signal: AbortSignal,
    preparedProbes?: ReadonlyMap<string, PreparedMixProbe>): Promise<void> {
    const plan = ExportAudioMixPlanSchema.parse(rawPlan);
    if (path.extname(outputPath).toLowerCase() !== '.wav') throw new Error('Aligned audio requires a WAV output.');
    await this.renderAudioMix({ audioMixPlan: { ...plan, preserveSilentTail: true }, outputPath, overwrite: false }, undefined, signal, true, undefined, preparedProbes);
  }

  private async renderAudioMix(request: Omit<MuxAudioMixRequest, 'videoPath' | 'overwrite'> & { overwrite: boolean }, videoPath: string | undefined,
    signal?: AbortSignal, exactStereo = false, timing?: SoundtrackTiming,
    preparedProbes?: ReadonlyMap<string, PreparedMixProbe>,
  ): Promise<Omit<MuxAudioMixResult, 'videoPath'>> {
    const waitForFallback = async () => {
      if (signal && timing?.waitForTurn && timing.canStartEncoders?.() === false) await timing.waitForTurn(signal);
      signal?.throwIfAborted();
    };
    const inputsStarted = performance.now();
    const outputPath = path.resolve(request.outputPath);
    if (videoPath) await this.assertReadableInput(videoPath, 'video');
    await this.assertOutputWritable(outputPath);
    await this.assertOverwriteAllowed(outputPath, request.overwrite);
    if (signal?.aborted) {
      throw this.cancelledError(this.ffmpegPath, [], null, 'SIGTERM');
    }

    const audioInputs: Array<{
      clip: MuxAudioMixRequest['audioMixPlan']['clips'][number];
      sourcePath: string;
      channels: number;
      pcmSkipBytes?: number;
    }> = [];
    const audioProbes = new Map<string, AudioProbeResult>();
    // A frozen mix can repeat a WAV many times. Probe each private file once
    // in bounded groups of 44-byte headers. Unknown formats keep the normal
    // serial probe rather than fanning out a batch of ffprobe processes.
    if (timing?.parallel && !this.customRunner) {
      const waves = [...new Set(request.audioMixPlan.clips.map(clip => path.resolve(clip.sourcePath)))]
        .filter(file => path.extname(file).toLowerCase() === '.wav' && !preparedProbes?.has(file));
      while (waves.length) {
        signal?.throwIfAborted();
        const checked = await Promise.allSettled(waves.splice(0, 16).map(async file => {
          await this.assertReadableInput(file, 'audio');
          const wave = await this.readPcmMixSource(file).catch(() => undefined);
          if (wave) audioProbes.set(file, wave);
        }));
        for (const item of checked) if (item.status === 'rejected') throw item.reason;
      }
    }
    for (const clip of request.audioMixPlan.clips) {
      const sourcePath = path.resolve(clip.sourcePath);
      if (!timing?.parallel || this.customRunner) await this.assertReadableInput(sourcePath, 'audio');
      let probe = audioProbes.get(sourcePath);
      if (!probe) {
        const prepared = preparedProbes?.get(sourcePath);
        if (prepared) {
          // A changed staging file is not the frozen source previously
          // preflighted. Do not mix it or silently accept stale metadata.
          if (await frozenMixFileStamp(sourcePath) !== prepared.stamp) {
            throw new FFmpegAdapterError('AUDIO_INPUT_INVALID', 'Frozen audio staging changed after preflight.',
              { executable: this.ffprobePath, args: [] });
          }
          probe = prepared.probe;
        } else {
          probe = await this.probeAudioFile(sourcePath, signal, 'mix');
        }
        audioProbes.set(sourcePath, probe);
      }
      if (signal?.aborted) {
        throw this.cancelledError(this.ffmpegPath, [], null, 'SIGTERM');
      }
      const requestedSourceEndMs =
        clip.sourceEndMs ?? clip.sourceOffsetMs + (clip.endMs - clip.startMs);
      if (
        !Number.isFinite(probe.durationSeconds) ||
        probe.durationSeconds <= 0 ||
        !Number.isSafeInteger(requestedSourceEndMs) ||
        requestedSourceEndMs / 1_000 > probe.durationSeconds
      ) {
        throw new FFmpegAdapterError(
          'AUDIO_INPUT_INVALID',
          `Audio clip ${clip.clipId} exceeds the readable source range.`,
          { executable: this.ffprobePath, args: [] },
        );
      }
      // The stream fallback must not decode the entire prefix of a long
      // recording just to play a short late selection. Only skip bytes for
      // a proven 44-byte, uncompressed PCM16 header on the exact mix clock.
      const seek = !this.customRunner && request.audioMixPlan.clips.length <= 32 &&
        probe.durationSeconds * 48000 * 8 > 256 * 1024 ** 2 && probe.sampleRate === 48000 &&
        clip.sourceOffsetMs > 0 && clip.sourceEndMs === undefined && !clip.reverse && !clip.playbackRate &&
        probe.codecName === 'pcm_s16le' && probe.raw && typeof probe.raw === 'object' &&
        'canonicalPcmChunks' in probe.raw && probe.raw.canonicalPcmChunks === true &&
        'dataOffset' in probe.raw && probe.raw.dataOffset === 44;
      audioInputs.push({ clip, sourcePath, channels: probe.channels,
        ...(seek ? { pcmSkipBytes: 44 + clip.sourceOffsetMs * 48 * probe.channels * 2 } : {}) });
    }

    if (timing) timing.intervals.soundtrackInputsMs = Math.round(performance.now() - inputsStarted);
    const outputExt = path.extname(outputPath).toLowerCase();
    if (!this.customRunner && process.env.PANDA_STAGE_EXPORT_INPROCESS_AUDIO !== '0') {
      const startedInProcess = performance.now();
      // The in-process mixer is stereo-only. Preserve all-mono layouts & unity gain
      // whenever exactStereo is false and every input clip is mono.
      const isStereoTarget = exactStereo || audioInputs.some(input => input.channels !== 1);
      const canMixWav = !videoPath && outputExt === '.wav' && isStereoTarget;
      const canMixAac = isStereoTarget && audioInputs.length > 0 && (
        outputExt === '.m4a' ||
        (Boolean(this.aacEncoder) && outputExt === '.mp4' && Boolean(videoPath?.toLowerCase().endsWith('.mp4')))
      );
      const segmentedRequested = timing && outputExt === '.m4a' && !videoPath &&
        request.audioMixPlan.preserveSilentTail && request.audioMixPlan.durationMs >= 60_000;
      // For oversized inputs use FFmpeg's streaming graph before allocating decoded PCM.
      const decodedBytes = [...audioProbes.values()].reduce((sum, probe) => sum + Math.ceil(probe.durationSeconds * 48_000) * 8, 0);
      if ((canMixWav || canMixAac) && decodedBytes <= 256 * 1024 ** 2) {
        const plan = {
          ...request.audioMixPlan,
          preserveSilentTail: request.audioMixPlan.preserveSilentTail === true || exactStereo,
        };
        const contentKeys = new Map<string, string>();
        const uniquePaths = [...new Set(plan.clips.map((c) => c.sourcePath))];
        let hashComplete = true;
        try {
          const hasher = new HashService();
          for (const srcPath of uniquePaths) {
            const prepared = preparedProbes?.get(path.resolve(srcPath));
            const key = prepared?.sha256 ?? (await hasher.hashFile(srcPath, signal)).hex;
            contentKeys.set(srcPath, key);
          }
        } catch {
          if (signal?.aborted) throw this.cancelledError(this.ffmpegPath, [], null, 'SIGTERM');
          hashComplete = false;
        }
        const mixed = hashComplete
          ? await this.incrementalAudioCache
              .mixPlan(plan, {
                contentKeys, preservePitchDefault: false, signal, isPreview: timing?.isPreview, localWindows: true,
                batch: {
                  accepts: file => {
                    const probe = audioProbes.get(path.resolve(file));
                    // Six 48-second stereo float outputs fit below the existing
                    // 128 MiB single-decode limit. Keep long beds independent.
                    if (!probe || !(probe.durationSeconds > 0 && probe.durationSeconds <= 48)) return false;
                    const raw = probe.raw;
                    if (!raw || typeof raw !== 'object') return false;
                    return ('inProcessMp3' in raw && raw.inProcessMp3 === true) ||
                      (probe.codecName === 'pcm_s16le' && probe.sampleRate !== 48000 &&
                        (('inProcessWavHeader' in raw && raw.inProcessWavHeader === true) ||
                          ('canonicalPcmChunks' in raw && raw.canonicalPcmChunks === true)));
                  },
                  decode: (files, childSignal) => this.decodeAudioClipsToStereo48k(
                    files, { playbackRate: 1, preservePitch: false }, childSignal),
                },
              })
              .catch(() => null)
          : null;
        if (signal?.aborted) throw this.cancelledError(this.ffmpegPath, [], null, 'SIGTERM');
        if (mixed) {
          if (timing) {
            timing.intervals.audioReusedWindows = mixed.stats.reusedWindows;
            timing.intervals.audioRecomputedWindows = mixed.stats.recomputedWindows;
            timing.intervals.audioDecodedHits = mixed.stats.decodedCacheHits;
            timing.intervals.audioDecodedMisses = mixed.stats.decodedCacheMisses;
          }
          const tempPath = createTemporaryOutputPath(outputPath);
          const syntheticResult: ProcessResult = { code: 0, signal: null, stdout: '', stderr: '' };
          try {
            let handled = false;
            if (canMixWav) {
              await writeFile(tempPath, encodeStereoPcm16Wav(mixed.interleaved, mixed.sampleRate));
              handled = true;
            } else if (segmentedRequested && signal && timing) {
              const pcm = Buffer.from(mixed.interleaved.buffer, mixed.interleaved.byteOffset, mixed.interleaved.byteLength);
              timing.intervals.incrementalMixMs = Math.round(performance.now() - startedInProcess);
              const encoder = await this.getResumeEncoderIdentity();
              const fastAac = this.aacEncoder
                ? {
                    encoderId: await this.getFastAacIdentity(),
                    encode: async (segmentPcm: Float32Array, _ch: 2, segSignal: AbortSignal) =>
                      this.aacEncoder!(
                        {
                          sampleRate: 48_000,
                          channels: 2,
                          frameCount: segmentPcm.length / 2,
                          interleaved: segmentPcm,
                        },
                        192_000,
                        segSignal,
                      ),
                  }
                : undefined;
              const segments = (encoder || timing.parallel || fastAac) && await trySegmentedSoundtrack(
                ['-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', tempPath],
                plan.durationMs,
                2,
                signal,
                timing.intervals,
                async (cmdArgs, stdin) => {
                  const result = await this.runProcess(this.ffmpegPath, cmdArgs, {
                    signal,
                    ...(stdin ? { input: Readable.from([stdin]) } : {}),
                  });
                  return result.code === 0 && !result.stderr.trim();
                },
                timing.canStartEncoders,
                undefined,
                pcm,
                encoder || fastAac
                  ? {
                      encoder,
                      segments: this.encodedAudio,
                      persistent: this.persistentAacSegments,
                      isPreview: timing.isPreview,
                      parallel: timing.parallel,
                    }
                  : undefined,
                fastAac,
                timing.waitForTurn,
              );
              if (segments) {
                await writeFile(tempPath, segments, { flag: 'wx', signal });
                handled = true;
              }
            }
            if (!handled && canMixAac && this.aacEncoder) {
              await waitForFallback();
              const encoded = await this.aacEncoder(mixed, 192_000, signal);
              if (signal?.aborted) throw this.cancelledError(this.ffmpegPath, [], null, 'SIGTERM');
              if (encoded) {
                if (outputExt === '.m4a') {
                  await writeFile(tempPath, buildFaststartAudioM4a(encoded));
                } else if (videoPath) {
                  await muxMp4VideoAndAudioTrack({ videoPath, audio: encoded, outputPath: tempPath, overwrite: true }, signal);
                }
                handled = true;
              }
            }
            if (!handled && canMixAac && outputExt === '.m4a' && mixed.interleaved.byteLength <= 256 * 1024 * 1024) {
              await waitForFallback();
              // Fast single-stream FFmpeg AAC encode directly from incrementally mixed stereo PCM
              // (bypasses opening N source files and constructing a multi-input filter_complex graph).
              const pcm = Buffer.from(mixed.interleaved.buffer, mixed.interleaved.byteOffset, mixed.interleaved.byteLength);
              const encRes = await this.runProcess(this.ffmpegPath, [
                '-y', '-v', 'error',
                '-f', 'f32le', '-ar', '48000', '-ac', '2', '-i', 'pipe:0',
                '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', tempPath,
              ], { signal, input: Readable.from([pcm]) });
              if (signal?.aborted) throw this.cancelledError(this.ffmpegPath, [], null, 'SIGTERM');
              if (encRes.code === 0 && !encRes.stderr.trim()) handled = true;
            }
            if (handled) {
              await this.commitTemporaryOutput(tempPath, outputPath, request.overwrite, [], syntheticResult);
              return {
                outputPath,
                audioMixPlan: request.audioMixPlan,
                elapsedMs: Math.round(performance.now() - startedInProcess),
                args: [],
                versionLine: 'in-process-audio',
                stderr: '',
              };
            }
            await rm(tempPath, { force: true }).catch(() => undefined);
          } catch (error) {
            await this.cleanupTemporaryOutput(tempPath, error);
            if (signal?.aborted) throw this.cancelledError(this.ffmpegPath, [], null, 'SIGTERM');
            // Non-fatal in-process audio fallback: proceed with FFmpeg below.
          }
        }
      }
    }

    let versionLine: string | null = null;
    if ((videoPath || path.extname(outputPath).toLowerCase() === '.m4a') && audioInputs.length > 0) {
      const validation = path.extname(outputPath).toLowerCase() === '.webm'
        ? await this.validateWebmExecutable('libopus', signal) : await this.validateAudioMuxExecutable(signal);
      versionLine = validation.versionLine;
      if (signal?.aborted) {
        throw this.cancelledError(this.ffmpegPath, [], null, 'SIGTERM');
      }
    }
    if (signal?.aborted) {
      throw this.cancelledError(this.ffmpegPath, [], null, 'SIGTERM');
    }

    const temporaryOutputPath = createTemporaryOutputPath(outputPath);
    const args = [...this.buildMuxAudioMixArguments({
      videoPath,
      audioInputs,
      durationMs: request.audioMixPlan.durationMs,
      preserveSilentTail: request.audioMixPlan.preserveSilentTail === true, exactStereo,
      reuseWaveInputs: timing?.parallel && !this.customRunner && audioInputs.every(input =>
        path.extname(input.sourcePath).toLowerCase() === '.wav'),
      outputPath: temporaryOutputPath,
      overwrite: request.overwrite,
    })];
    const filterIndex = args.indexOf('-filter_complex');
    const expandedFilters = args[filterIndex + 1];
    const filterScript = filterIndex >= 0 && expandedFilters && expandedFilters.length > 12_000
      ? `${temporaryOutputPath}.filters` : undefined;
    const startedAt = performance.now();
    let result: ProcessResult;
    try {
      if (filterScript) {
        await writeFile(filterScript, expandedFilters!, { flag: 'wx', mode: 0o600 });
        args.splice(filterIndex, 2, '-filter_complex_script', filterScript);
      }
      let segmented: Uint8Array | undefined;
      const channels = exactStereo ? 2 : audioInputs[0]?.channels;
      if (timing?.parallel && signal && !this.customRunner && outputExt === '.m4a' && !videoPath &&
          request.audioMixPlan.preserveSilentTail && channels &&
          (exactStereo || audioInputs.every(input => input.channels === channels))) {
        const pcmArgs = [...args];
        pcmArgs[pcmArgs.indexOf('-loglevel') + 1] = 'error';
        segmented = await trySegmentedSoundtrack(pcmArgs, request.audioMixPlan.durationMs, channels, signal,
          timing.intervals, async cmd => {
            const part = await this.runProcess(this.ffmpegPath, cmd, { signal });
            return part.code === 0 && !part.stderr.trim();
          }, timing.canStartEncoders, () => {
            const { durationMs } = request.audioMixPlan;
            const cuts = planMixWindows(audioInputs, durationMs);
            if (!cuts || timing.canStartEncoders?.() === false || audioInputs.some(({ clip, sourcePath }) =>
              clip.reverse || clip.playbackRate || clip.sourceEndMs !== undefined ||
              audioProbes.get(sourcePath)?.codecName !== 'pcm_s16le' || path.extname(sourcePath).toLowerCase() !== '.wav')) return;
            const lanes = planMixLanes(audioInputs, durationMs)?.lanes.length;
            if (!lanes) return;
            const parts = [];
            for (const [i, endMs] of cuts.slice(1).entries()) {
              const startMs = cuts[i]!;
              const inputs = audioInputs.filter(({ clip }) => clip.startMs >= startMs && clip.startMs < endMs)
                .map(input => ({ ...input, clip: { ...input.clip,
                  startMs: input.clip.startMs - startMs, endMs: input.clip.endMs - startMs } }));
              if (!planMixLanes(inputs, endMs - startMs)) return;
              parts.push({ startMs, endMs, args: this.buildMuxAudioMixArguments({
                audioInputs: inputs, reuseWaveInputs: true, durationMs: endMs - startMs, preserveSilentTail: true,
                exactStereo, lanes, outputPath: temporaryOutputPath, overwrite: false,
              }) });
            }
            return parts;
          }, undefined, undefined, undefined, timing.waitForTurn).catch(() => undefined);
        signal.throwIfAborted();
      }
      if (segmented) {
        await writeFile(temporaryOutputPath, segmented, { flag: 'wx', signal });
        result = { code: 0, signal: null, stdout: '', stderr: '' };
      } else {
        await waitForFallback();
        const fullStart = performance.now();
        result = await this.runProcess(this.ffmpegPath, args, { signal });
        if (timing) timing.intervals.wholeMixEncodeMs = Math.round(performance.now() - fullStart);
      }
      if (signal?.aborted) {
        throw this.cancelledError(
          this.ffmpegPath,
          args,
          result.code,
          result.signal,
          result.stderr,
        );
      }
      if (result.code !== 0) {
        throw this.mapAudioMixFailure(args, result, audioInputs);
      }
      const outputStats = await stat(temporaryOutputPath).catch(() => null);
      if (!outputStats?.isFile() || outputStats.size === 0) {
        throw new FFmpegAdapterError(
          'PROCESS_FAILED',
          'FFmpeg 已退出，但没有生成可用的音视频文件。',
          {
            executable: this.ffmpegPath,
            args,
            exitCode: result.code,
            signal: result.signal,
            stderr: technicalTail(result.stderr),
          },
        );
      }
      if (signal?.aborted) {
        throw this.cancelledError(
          this.ffmpegPath,
          args,
          result.code,
          result.signal,
          result.stderr,
        );
      }
      await this.commitTemporaryOutput(
        temporaryOutputPath,
        outputPath,
        request.overwrite,
        args,
        result,
      );
    } catch (error) {
      await this.cleanupTemporaryOutput(temporaryOutputPath, error);
      throw error;
    } finally {
      if (filterScript) await rm(filterScript, { force: true }).catch(() => undefined);
    }

    return {
      outputPath,
      audioMixPlan: request.audioMixPlan,
      elapsedMs: Math.round(performance.now() - startedAt),
      args,
      versionLine,
      stderr: technicalTail(result.stderr),
    };
  }

  /** Analyze a locally staged, already validated ISO media payload. */
  async probeFlaNativeVideo(videoPath: string, signal?: AbortSignal): Promise<FlaNativeVideoProbe> {
    return this.probeDisplayFrames(videoPath, false, signal);
  }

  async probeReferenceVideo(videoPath: string, range?: ReferenceMediaRange, signal?: AbortSignal): Promise<FlaNativeVideoProbe> {
    return this.probeDisplayFrames(videoPath, true, signal, range);
  }

  private async probeDisplayFrames(videoPath: string, allowGif: boolean, signal?: AbortSignal, range?: ReferenceMediaRange): Promise<FlaNativeVideoProbe> {
    const inputPath = path.resolve(videoPath);
    const probeSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000);
    await this.assertReadableInput(inputPath, 'video');
    const demuxer = ['-v', 'error', ...referenceVideoDemuxer(inputPath, allowGif)];
    const probe = async <T>(options: readonly string[], parse: (result: unknown) => T): Promise<T> => {
      const args = [...demuxer, ...options, '-of', 'json', inputPath];
      if (probeSignal.aborted) throw this.cancelledError(this.ffprobePath, args, null, 'SIGTERM');
      const result = await this.runProcess(this.ffprobePath, args, { signal: probeSignal });
      if (probeSignal.aborted) {
        throw this.cancelledError(this.ffprobePath, args, result.code, result.signal, result.stderr);
      }
      try {
        if (result.code !== 0 || result.stderr.trim()) throw new Error('FFprobe reported a media error.');
        return parse(JSON.parse(result.stdout));
      } catch (cause) {
        throw new FFmpegAdapterError('PROBE_FAILED', '无法读取内嵌视频的播放时间戳。', {
          executable: this.ffprobePath, args, cause, exitCode: result.code,
          signal: result.signal, stderr: technicalTail(result.stderr),
        });
      }
    };

    const stream = await probe([
      '-show_entries',
      'stream=index,codec_type,codec_name,width,height,time_base,start_pts,duration_ts,nb_frames:stream_disposition=attached_pic:stream_side_data=rotation:stream_tags=alpha_mode,ALPHA_MODE',
    ], value => readFlaNativeVideoStream(value, allowGif, range));
    const originSeconds = stream.startTick * stream.timeBase.numerator / stream.timeBase.denominator;
    // ffprobe starts at an earlier keyframe when necessary. Validate and select
    // the exact half-open display range afterwards, never expose preroll frames.
    // Read a bounded decoder tail for reorder delay (B frames). The parser
    // drops it from the authorised display interval, as it drops seek preroll.
    const seekSeconds = originSeconds + (range?.startMs ?? 0) / 1000;
    const intervals = range ? `${seekSeconds > 0 ? seekSeconds : ''}%${originSeconds + range.endMs / 1000 + 1}`
      : '%+#' + (FLA_NATIVE_VIDEO_MAX_FRAMES + 1);
    return probe([
      '-select_streams', String(stream.streamIndex),
      '-max_pixels', String(FLA_NATIVE_VIDEO_MAX_PIXELS),
      '-read_intervals', intervals,
      '-show_entries', allowGif ? 'frame=best_effort_timestamp,pkt_duration,duration' : 'frame=best_effort_timestamp,pkt_duration',
    ], (value) => readFlaNativeVideoFrames(value, stream));
  }

  /**
   * Sequentially decodes display-order video frames in ONE FFmpeg invocation
   * (-vsync 0 passthrough) so frame_000000.png..frame_NNNNNN.png match
   * probeFlaNativeVideo().presentationTicks 1-to-1 for both CFR and VFR.
   */
  async decodeFlaVideoFramesSequential(
    rawInput: {
      readonly videoPath: string;
      readonly outputDirectory: string;
      readonly maxFrames?: number;
      readonly streamIndex?: number;
      readonly expectedFrameCount?: number;
      readonly previewWebp?: { width: number; height: number };
      readonly analysisPng?: { width: number; height: number };
      readonly alphaDecoder?: 'vp8' | 'vp9';
      readonly referenceWindow?: { readonly seekSeconds: number; readonly firstTick: number; readonly endTick: number };
    },
    signal?: AbortSignal,
  ): Promise<{ readonly framePaths: readonly string[] }> {
    const inputPath = path.resolve(rawInput.videoPath);
    const outputDirectory = path.resolve(rawInput.outputDirectory);
    const maxFrames = Math.min(
      FLA_NATIVE_VIDEO_MAX_FRAMES,
      Math.max(1, rawInput.maxFrames ?? FLA_NATIVE_VIDEO_MAX_FRAMES),
    );
    await this.assertReadableInput(inputPath, 'video');
    if (signal?.aborted) {
      throw this.cancelledError(this.ffmpegPath, [], null, 'SIGTERM');
    }
    const mapSpec =
      rawInput.streamIndex !== undefined &&
      Number.isInteger(rawInput.streamIndex) &&
      rawInput.streamIndex >= 0
        ? `0:${rawInput.streamIndex}`
        : '0:v:0';
    const window = rawInput.referenceWindow;
    const size = rawInput.previewWebp ?? rawInput.analysisPng;
    const webp = !!rawInput.previewWebp;
    const filters = [
      ...(window ? [`select=gte(pts\\,${window.firstTick})*lt(pts\\,${window.endTick})`] : []),
      ...(size ? [`scale=${size.width}:${size.height}:flags=area`] : []),
    ];
    const seek = window && window.seekSeconds > 0 && path.extname(inputPath).toLowerCase() !== '.gif'
      ? ['-seek_timestamp', '1', '-ss', String(window.seekSeconds), '-noaccurate_seek'] : [];
    const args = [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      ...referenceVideoDemuxer(inputPath, true),
      ...(rawInput.alphaDecoder ? ['-c:v', rawInput.alphaDecoder === 'vp9' ? 'libvpx-vp9' : 'libvpx'] : []),
      ...(window ? ['-copyts', ...seek] : []),
      '-i',
      inputPath,
      '-map',
      mapSpec,
      ...(filters.length ? ['-vf', filters.join(',')] : []),
      '-vsync',
      '0',
      '-frames:v',
      String(maxFrames),
      '-start_number',
      '0',
      ...(webp ? ['-c:v', 'libwebp', '-quality', '85', '-compression_level', '3', '-f', 'image2'] : []),
      path.join(outputDirectory, webp ? 'frame_%06d.webp' : 'frame_%06d.png'),
    ];
    const result = await this.runProcess(this.ffmpegPath, args, { signal });
    if (signal?.aborted) {
      throw this.cancelledError(this.ffmpegPath, args, result.code, result.signal, result.stderr);
    }
    if (result.code !== 0) {
      throw new FFmpegAdapterError('PROCESS_FAILED', '无法解码内嵌视频帧序列。', {
        executable: this.ffmpegPath,
        args,
        exitCode: result.code,
        signal: result.signal,
        stderr: technicalTail(result.stderr),
      });
    }
    const entries = (await readdir(outputDirectory))
      .filter((name) => (webp ? /^frame_\d{6}\.webp$/u : /^frame_\d{6}\.png$/u).test(name))
      .sort((a, b) => a.localeCompare(b));
    if (entries.length === 0) {
      throw new FFmpegAdapterError('PROCESS_FAILED', '内嵌视频解码未产出任何可用画面帧。', {
        executable: this.ffmpegPath,
        args,
        exitCode: result.code,
        signal: result.signal,
        stderr: technicalTail(result.stderr),
      });
    }
    if (
      rawInput.expectedFrameCount !== undefined &&
      entries.length !== rawInput.expectedFrameCount
    ) {
      throw new FFmpegAdapterError(
        'PROCESS_FAILED',
        `内嵌视频解码帧数（${entries.length}）与探测 PTS 帧数（${rawInput.expectedFrameCount}）不一致。`,
        {
          executable: this.ffmpegPath,
          args,
          exitCode: result.code,
          signal: result.signal,
          stderr: technicalTail(result.stderr),
        },
      );
    }
    return { framePaths: entries.map((name) => path.join(outputDirectory, name)) };
  }

  /** Extracts an embedded video's audio stream into a formal 48kHz stereo PCM WAV asset. */
  async extractFlaVideoAudioTrack(
    rawInput: {
      readonly videoPath: string;
      readonly outputWavPath: string;
      readonly audioStreamIndex?: number;
      /** Absolute video presentation time. Preserve any leading gap on the audio stream. */
      readonly window?: { startSeconds: number; durationMs: number };
    },
    signal?: AbortSignal,
  ): Promise<{ readonly outputPath: string; readonly bytes: number }> {
    const inputPath = path.resolve(rawInput.videoPath);
    const outputPath = path.resolve(rawInput.outputWavPath);
    await this.assertReadableInput(inputPath, 'video');
    await this.assertOutputWritable(outputPath);
    if (signal?.aborted) {
      throw this.cancelledError(this.ffmpegPath, [], null, 'SIGTERM');
    }
    const temporaryOutputPath = createTemporaryOutputPath(outputPath);
    const cut = rawInput.window;
    const seek = cut && cut.startSeconds > 1
      ? ['-seek_timestamp', '1', '-ss', String(cut.startSeconds - 1), '-noaccurate_seek'] : [];
    const filters = cut ? videoAudioFilters(cut.startSeconds, cut.durationMs) : [];
    const audioMapSpec =
      rawInput.audioStreamIndex !== undefined &&
      Number.isInteger(rawInput.audioStreamIndex) &&
      rawInput.audioStreamIndex >= 0
        ? `0:${rawInput.audioStreamIndex}`
        : '0:a:0';
    const args = [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      ...referenceVideoDemuxer(inputPath, false),
      ...(cut ? ['-copyts', ...seek] : []),
      '-i',
      inputPath,
      '-vn',
      '-map',
      audioMapSpec,
      ...(cut ? ['-af', filters.join(','), '-map_metadata', '-1', '-bitexact'] : []),
      '-c:a',
      'pcm_s16le',
      '-ar',
      '48000',
      '-ac',
      '2',
      temporaryOutputPath,
    ];
    try {
      const result = await this.runProcess(this.ffmpegPath, args, { signal });
      if (signal?.aborted) {
        throw this.cancelledError(this.ffmpegPath, args, result.code, result.signal, result.stderr);
      }
      if (result.code !== 0) {
        throw new FFmpegAdapterError('PROCESS_FAILED', '无法提取内嵌视频音轨。', {
          executable: this.ffmpegPath,
          args,
          exitCode: result.code,
          signal: result.signal,
          stderr: technicalTail(result.stderr),
        });
      }
      const stats = await stat(temporaryOutputPath).catch(() => null);
      if (!stats?.isFile() || stats.size <= (cut ? 44 : 0)) {
        throw new FFmpegAdapterError('PROCESS_FAILED', cut ? '这段画面内没有声音。' : '提取的内嵌视频音轨为空。', {
          executable: this.ffmpegPath,
          args,
          exitCode: result.code,
          signal: result.signal,
          stderr: technicalTail(result.stderr),
        });
      }
      await this.commitTemporaryOutput(temporaryOutputPath, outputPath, true, args, result);
      return { outputPath, bytes: stats.size };
    } catch (error) {
      await rm(temporaryOutputPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  /** Compressed samples, their clocks and decoder configuration. A truncated
   * response or unfamiliar stream cannot qualify for a shortened check. */
  async mp4PictureTable(file: string, frames: number, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!this.customRunner && frames >= 1) {
      try {
        const info = await lstat(file);
        if (info.isFile() && !info.isSymbolicLink() && info.size > 0 && info.size <= 256 * 1024 * 1024) {
          const bytes = await readFile(file, { signal });
          signal.throwIfAborted();
          const inProcess = buildInProcessMp4PictureTable(bytes, frames);
          if (inProcess) {
            const valid = validPictureRows(inProcess, frames);
            if (valid) return valid;
          }
        }
      } catch {
        signal.throwIfAborted();
      }
    }
    const result = await this.runProcess(this.ffprobePath, ['-v', 'error', '-protocol_whitelist', 'file',
      '-enable_drefs', '0', '-f', 'mov', '-select_streams', 'v:0', '-show_entries',
      'stream=codec_name,codec_tag_string,time_base,extradata_hash:packet=pts,dts,duration,size,flags,data_hash',
      '-show_data_hash', 'sha256', '-of', 'compact=p=1:nk=1', file], { signal, packetTable: true });
    signal.throwIfAborted();
    if (result.code !== 0 || result.stderr.trim() || frames < 1) return;
    return validPictureRows(result.stdout.trim().split(/\r?\n/u), frames);
  }

  /** Only complete, contradictory tables prove a mismatch. Missing data
   * still permits a full decode of the staged movie. */
  async matchesMp4Picture(source: string | string[], delivery: string, frames: number, signal: AbortSignal): Promise<boolean | undefined> {
    try {
      const [original, copy] = await Promise.allSettled([
        typeof source === 'string' ? this.mp4PictureTable(source, frames, signal) : validPictureRows(source, frames),
        this.mp4PictureTable(delivery, frames, signal),
      ]);
      signal.throwIfAborted();
      if (original.status !== 'fulfilled' || copy.status !== 'fulfilled' || !original.value || !copy.value) return;
      const rows = copy.value;
      return original.value.every((row, i) => row === rows[i]);
    } catch {
      signal.throwIfAborted();
      return;
    }
  }

  /** Only called after the private, closed-IDR segments and joined packet
   * clock passed inspection. Decode every changed group from the actual
   * delivery. Require the exact seek position and all presentation slots. */
  async checkMp4Revision(file: string, frames: number, fps: number, starts: number[],
    previous: DecodedMp4Segments | string[] | undefined, signal: AbortSignal, parallelColdDecode = false):
    Promise<{ decoded: boolean; checkedFrames?: number; candidate?: DecodedMp4Segments; probe?: VideoProbeResult }> {
    try {
      // With no prior table we must decode anyway. Keep JSON packet output
      // bounded to short deliveries. Long clips and edits use compact rows.
      const proven = Array.isArray(previous) ? previous : previous && segmentDecodeKeys(previous);
      const comparable = !!proven?.length;
      let probe: VideoProbeResult | undefined;
      let rows: string[] | undefined;
      if (!comparable && frames > 0 && frames <= Math.min(150, fps * 5)) {
        probe = await this.probeVideo(file, signal, undefined, true);
        rows = this.firstPictureRows(probe, frames);
      } else if (parallelColdDecode && !comparable && frames >= fps * 30) {
        // This long, cold delivery needs both checks. Read the same staged
        // movie concurrently and drain both readers before cleanup or retry.
        let decoded: number | undefined;
        const [packets, full] = await Promise.allSettled([
          this.mp4PictureTable(file, frames, signal),
          this.probeVideo(file, signal, undefined, false, count => { decoded = count; }, true),
        ]);
        signal.throwIfAborted();
        if (packets.status === 'rejected' || full.status === 'rejected' || decoded !== frames) return { decoded: false };
        rows = packets.value;
        probe = full.value;
      } else rows = await this.mp4PictureTable(file, frames, signal);
      if (!rows || !rows[frames]!.includes('|1/' + fps * 1000 + '|') || starts[0] !== 0 ||
          starts.some((s, i) => !Number.isInteger(s) || s >= frames || s <= (starts[i - 1] ?? -1) ||
            !rows[s]!.startsWith('packet|' + s * 1000 + '|') || !rows[s]!.split('|')[5]?.startsWith('K'))) {
        return { decoded: false };
      }
      const candidate = { starts, rows };
      if (probe) return { decoded: true, candidate, probe, checkedFrames: frames };
      const keys = comparable && segmentDecodeKeys(candidate);
      if (!keys) return { decoded: false, candidate };
      // Preserve multiplicity and relative order even when a cut moves.
      // An inserted duplicate or swapped GOP cannot spend a receipt twice.
      const positions = new Map<string, number[]>();
      for (let i = proven.length - 1; i >= 0; i--) {
        const key = proven[i]!;
        const indices = positions.get(key) ?? [];
        indices.push(i);
        positions.set(key, indices);
      }
      let cursor = -1;
      const changed = starts.flatMap((from, i) => {
        const indices = positions.get(keys[i]!);
        while (indices?.length && indices.at(-1)! <= cursor) indices.pop();
        const match = indices?.pop();
        if (match === undefined) return [{ from, count: (starts[i + 1] ?? frames) - from }];
        cursor = match;
        return [];
      });
      const ranges = coalesceChangedSegmentRanges(changed);
      // For broad edits a single sequential pass is cheaper than many seeks.
      if (ranges.length > 16 || changed.reduce((sum, edit) => sum + edit.count, 0) * 2 >= frames) {
        return { decoded: false, candidate };
      }
      const rangeConcurrency = Math.min(4, Math.max(1, ranges.length));
      const localAbort = new AbortController();
      const onParentAbort = () => localAbort.abort(signal.reason);
      signal.addEventListener('abort', onParentAbort, { once: true });
      let rangeCursor = 0;
      let rangeValid = true;
      try {
        await Promise.all(
          Array.from({ length: rangeConcurrency }, async () => {
            while (rangeCursor < ranges.length && rangeValid && !localAbort.signal.aborted) {
              const idx = rangeCursor++;
              const { from, count } = ranges[idx]!;
              const result = await this.runProcess(this.ffprobePath, ['-v', 'error', '-protocol_whitelist', 'file',
                '-enable_drefs', '0', '-f', 'mov', '-select_streams', 'v:0', '-threads:v', String(Math.min(4, availableParallelism())),
                '-read_intervals', ((from + 0.25) / fps).toFixed(6) + '%+#' + count, '-show_entries',
                'frame=key_frame,best_effort_timestamp', '-of', 'json', file], { signal: localAbort.signal });
              if (localAbort.signal.aborted) return;
              if (result.code !== 0 || result.stderr.trim()) {
                rangeValid = false;
                localAbort.abort();
                return;
              }
              const decoded = JSON.parse(result.stdout).frames as { key_frame: number; best_effort_timestamp: number }[];
              // Verify EVERY closed-GOP start inside this coalesced range decoded as key_frame === 1.
              const interiorStarts = starts.filter((s) => s >= from && s < from + count);
              if (decoded?.length !== count ||
                  interiorStarts.some((s) => decoded[s - from]?.key_frame !== 1) ||
                  decoded.some((frame, j) => frame.best_effort_timestamp !== (from + j) * 1000)) {
                rangeValid = false;
                localAbort.abort();
                return;
              }
            }
          }),
        );
      } finally {
        signal.removeEventListener('abort', onParentAbort);
      }
      signal.throwIfAborted();
      if (!rangeValid) return { decoded: false, candidate };
      return { decoded: true, candidate, checkedFrames: ranges.reduce((n, range) => n + range.count, 0) };
    } catch {
      signal.throwIfAborted();
      return { decoded: false };
    }
  }

  private firstPictureRows(probe: VideoProbeResult, frames: number) {
    const raw = probe.raw as { packets?: Record<string, unknown>[]; streams: Record<string, unknown>[] };
    const video = raw.streams.find(stream => stream.codec_type === 'video');
    if (!video || !Number.isInteger(video.index) || !Array.isArray(raw.packets) ||
        Number(video.nb_frames) !== frames || Number(video.nb_read_frames) !== frames ||
        Number(video.nb_read_packets) !== frames) return;
    const rows = raw.packets.filter(packet => packet.stream_index === video.index)
      .map(p => ['packet', p.pts, p.dts, p.duration, p.size, p.flags, p.data_hash].join('|'));
    rows.push(['stream', video.codec_name, video.codec_tag_string, video.time_base, video.extradata_hash].join('|'));
    delete raw.packets;
    return validPictureRows(rows, frames);
  }

  async probeVideo(
    videoPath: string,
    signal?: AbortSignal,
    previouslyDecodedFrames?: number,
    includeMp4Packets = false,
    onCleanDecode?: (frames: number) => void,
    longColdDelivery = false,
  ): Promise<VideoProbeResult> {
    const resolvedVideoPath = path.resolve(videoPath);
    const args = [
      '-v',
      'error',
      ...(includeMp4Packets ? ['-protocol_whitelist', 'file', '-enable_drefs', '0', '-f', 'mov',
        '-count_packets', '-show_entries', 'packet=stream_index,pts,dts,duration,size,flags,data_hash:stream:format',
        '-show_data_hash', 'sha256'] : []),
      // Only a verified restore or a checked video stream copy can supply a previous count.
      // Still read this file's streams, packet clock and container metadata.
      '-threads:v',
      String(longColdDelivery ? Math.max(1, Math.min(7, availableParallelism() - 1)) : Math.min(4, availableParallelism())),
      previouslyDecodedFrames === undefined ? '-count_frames' : '-count_packets',
      '-show_streams',
      '-show_format',
      '-of',
      includeMp4Packets ? 'json=compact=1' : 'json',
      resolvedVideoPath,
    ];
    if (signal?.aborted) {
      throw this.cancelledError(this.ffprobePath, args, null, 'SIGTERM');
    }
    const result = await this.runProcess(this.ffprobePath, args, { signal });
    if (signal?.aborted) {
      throw this.cancelledError(
        this.ffprobePath,
        args,
        result.code,
        result.signal,
        result.stderr,
      );
    }
    if (result.code !== 0 || (includeMp4Packets && result.stderr.trim())) {
      throw new FFmpegAdapterError(
        'PROBE_FAILED',
        '无法读取导出视频的媒体信息。',
        {
          executable: this.ffprobePath,
          args,
          exitCode: result.code,
          signal: result.signal,
          stderr: technicalTail(result.stderr),
        },
      );
    }

    let raw: unknown;
    try {
      raw = JSON.parse(result.stdout);
    } catch (error) {
      throw new FFmpegAdapterError(
        'PROBE_FAILED',
        'ffprobe 返回了无法解析的媒体信息。',
        { executable: this.ffprobePath, args, cause: error },
      );
    }
    const container = raw as {
      streams?: Array<Record<string, unknown>>;
      format?: Record<string, unknown>;
    };
    const streams = Array.isArray(container.streams) ? container.streams : [];
    const video = streams.find((stream) => stream.codec_type === 'video');
    if (!video) {
      throw new FFmpegAdapterError(
        'PROBE_FAILED',
        '导出文件中没有视频流。',
        { executable: this.ffprobePath, args },
      );
    }
    const audio = streams.find((stream) => stream.codec_type === 'audio');
    if (previouslyDecodedFrames !== undefined && (video.codec_name !== 'h264' ||
        Number(video.nb_read_packets) !== previouslyDecodedFrames || Number(video.nb_frames) !== previouslyDecodedFrames ||
        result.stderr.trim())) return this.probeVideo(videoPath, signal);
    const durationSeconds = Number(
      video.duration ?? container.format?.duration ?? Number.NaN,
    );
    const frameCountRaw = video.nb_read_frames ?? video.nb_frames;
    const frameCount = Number(frameCountRaw);
    // Metadata and packet counts remain useful for inspection, but neither
    // proves that this invocation decoded every frame without errors.
    if (onCleanDecode && previouslyDecodedFrames === undefined && !result.stderr.trim() &&
        video.nb_read_frames != null && Number.isSafeInteger(frameCount) && frameCount > 0) {
      onCleanDecode(frameCount);
    }
    return {
      codecName: String(video.codec_name ?? ''),
      pixelFormat: String(video.pix_fmt ?? ''),
      width: Number(video.width),
      height: Number(video.height),
      fps: parseRational(video.avg_frame_rate) || parseRational(video.r_frame_rate),
      frameCount: Number.isInteger(frameCount) ? frameCount : null,
      durationSeconds,
      ...(Number.isFinite(Number(video.start_time)) ? { videoStartSeconds: Number(video.start_time) } : {}),
      hasAudio: Boolean(audio),
      audioStreamCount: streams.filter((stream) => stream.codec_type === 'audio')
        .length,
      audioCodecName: audio ? String(audio.codec_name ?? '') : null,
      audioSampleRate: audio ? Number(audio.sample_rate) : null,
      audioChannels: audio ? Number(audio.channels) : null,
      audioStartSeconds: audio ? Number(audio.start_time ?? Number.NaN) : null,
      audioDurationSeconds: audio
        ? Number(audio.duration ?? container.format?.duration ?? Number.NaN)
        : null,
      formatDurationSeconds: Number(container.format?.duration ?? Number.NaN),
      raw,
    };
  }

  async validateAudioDecode(filePath: string, signal: AbortSignal): Promise<void> {
    const args = ['-hide_banner', '-loglevel', 'error', '-xerror', '-err_detect', 'explode',
      '-i', filePath, '-map', '0:a:0', '-f', 'null', '-'];
    const result = await this.runProcess(this.ffmpegPath, args, { signal });
    if (signal.aborted) throw this.cancelledError(this.ffmpegPath, args, result.code, result.signal, result.stderr);
    if (result.code !== 0) throw new Error('The embedded MP3 stream could not be fully decoded.');
  }

  private async readPcmMixSource(file: string): Promise<AudioProbeResult | undefined> {
    // The chapter's voice takes are ordinary, two-chunk PCM files. Only
    // need the exact sample clock and channel count, never the audio body.
    const handle = await open(file, 'r');
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) return;
      const header = Buffer.alloc(44);
      if ((await handle.read(header, 0, header.length, 0)).bytesRead !== header.length) return;
      const wave = readCanonicalPcm16(header, stat.size);
      if (!wave) return;
      return { codecName: 'pcm_s16le', channels: wave.channels, sampleRate: wave.sampleRate,
        durationSeconds: wave.durationSeconds, raw: wave };
    } finally { await handle.close(); }
  }

  private async readWavHeaderProbe(file: string): Promise<AudioProbeResult | undefined> {
    const handle = await open(file, 'r');
    try {
      const fileStat = await handle.stat();
      if (!fileStat.isFile() || fileStat.size < 44) return;
      const riff = Buffer.alloc(12);
      if ((await handle.read(riff, 0, 12, 0)).bytesRead !== 12) return;
      if (riff.toString('ascii', 0, 4) !== 'RIFF' || riff.toString('ascii', 8, 12) !== 'WAVE') return;
      let offset = 12;
      let formatCode = 0;
      let channels = 0;
      let sampleRate = 0;
      let blockAlign = 0;
      let bitsPerSample = 0;
      let dataBytes = 0;
      const chunkHeader = Buffer.alloc(8);
      let chunkSteps = 0;
      while (offset + 8 <= fileStat.size && chunkSteps < 64) {
        chunkSteps += 1;
        if ((await handle.read(chunkHeader, 0, 8, offset)).bytesRead !== 8) break;
        const id = chunkHeader.toString('ascii', 0, 4);
        const chunkSize = chunkHeader.readUInt32LE(4);
        const contentOffset = offset + 8;
        if (id === 'fmt ' && chunkSize >= 16 && contentOffset + 16 <= fileStat.size) {
          const readLen = chunkSize >= 40 && contentOffset + 40 <= fileStat.size ? 40 : 16;
          const fmt = Buffer.alloc(readLen);
          if ((await handle.read(fmt, 0, readLen, contentOffset)).bytesRead === readLen) {
            formatCode = fmt.readUInt16LE(0);
            channels = fmt.readUInt16LE(2);
            sampleRate = fmt.readUInt32LE(4);
            blockAlign = fmt.readUInt16LE(12);
            bitsPerSample = fmt.readUInt16LE(14);
            if (formatCode === 0xfffe && readLen >= 40) {
              // WAVE_FORMAT_EXTENSIBLE: SubFormat GUID first 2 bytes carry PCM(1) or IEEE Float(3)
              formatCode = fmt.readUInt16LE(24);
            }
          }
        } else if (id === 'data') {
          dataBytes += Math.min(chunkSize, Math.max(0, fileStat.size - contentOffset));
        }
        const next = contentOffset + chunkSize + (chunkSize % 2);
        if (next <= offset || next > fileStat.size) break;
        offset = next;
      }
      if (channels <= 0 || sampleRate <= 0 || blockAlign <= 0 || dataBytes <= 0) return;
      let codecName: string | undefined;
      if (formatCode === 1) {
        if (bitsPerSample === 8) codecName = 'pcm_u8';
        else if (bitsPerSample === 16) codecName = 'pcm_s16le';
        else if (bitsPerSample === 24) codecName = 'pcm_s24le';
        else if (bitsPerSample === 32) codecName = 'pcm_s32le';
      } else if (formatCode === 3) {
        if (bitsPerSample === 32) codecName = 'pcm_f32le';
        else if (bitsPerSample === 64) codecName = 'pcm_f64le';
      }
      if (!codecName) return;
      return {
        codecName,
        sampleRate,
        channels,
        durationSeconds: dataBytes / blockAlign / sampleRate,
        raw: { inProcessWavHeader: true },
      };
    } finally {
      await handle.close();
    }
  }

  async probeAudioFile(
    audioPath: string,
    signal?: AbortSignal,
    purpose?: 'mix',
  ): Promise<AudioProbeResult> {
    const resolvedAudioPath = path.resolve(audioPath);
    await this.assertReadableInput(resolvedAudioPath, 'audio');
    const args = [
      '-v',
      'error',
      '-show_streams',
      '-show_format',
      '-of',
      'json',
      resolvedAudioPath,
    ];
    if (signal?.aborted) {
      throw this.cancelledError(this.ffprobePath, args, null, 'SIGTERM');
    }
    const ext = path.extname(resolvedAudioPath).toLowerCase();
    if (purpose === 'mix' && ext === '.wav') {
      const pcm = await this.readPcmMixSource(resolvedAudioPath).catch(() => undefined);
      if (signal?.aborted) throw this.cancelledError(this.ffprobePath, args, null, 'SIGTERM');
      if (pcm) return pcm;
    }
    if (!this.customRunner) {
      if (ext === '.wav') {
        try {
          const fastPcm = await this.readPcmMixSource(resolvedAudioPath);
          if (signal?.aborted) throw this.cancelledError(this.ffprobePath, args, null, 'SIGTERM');
          if (fastPcm) return fastPcm;
          const headerInfo = await this.readWavHeaderProbe(resolvedAudioPath);
          if (signal?.aborted) throw this.cancelledError(this.ffprobePath, args, null, 'SIGTERM');
          if (headerInfo) return headerInfo;
        } catch {
          if (signal?.aborted) throw this.cancelledError(this.ffprobePath, args, null, 'SIGTERM');
        }
      } else if (ext === '.m4a') {
        try {
          const info = parseMp4AudioFile(Uint8Array.from(await readFile(resolvedAudioPath)));
          if (signal?.aborted) throw this.cancelledError(this.ffprobePath, args, null, 'SIGTERM');
          const effectiveTs = Math.max(0, info.durationTs - info.editMediaTime);
          return {
            codecName: 'aac',
            sampleRate: info.sampleRate,
            channels: info.channels,
            durationSeconds: info.timescale > 0 ? effectiveTs / info.timescale : Number.NaN,
            raw: { inProcessM4a: true },
          };
        } catch {
          if (signal?.aborted) throw this.cancelledError(this.ffprobePath, args, null, 'SIGTERM');
        }
      } else if (ext === '.mp3') {
        try {
          const rawBytes = await readFile(resolvedAudioPath);
          if (signal?.aborted) throw this.cancelledError(this.ffprobePath, args, null, 'SIGTERM');
          const info = probeMp3Bytes(new Uint8Array(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength));
          if (info && Number.isFinite(info.durationSeconds) && info.durationSeconds > 0) {
            return {
              codecName: 'mp3',
              sampleRate: info.sampleRate,
              channels: info.channels,
              durationSeconds: info.durationSeconds,
              raw: { inProcessMp3: true, frameCount: info.frameCount, isVbr: info.isVbr },
            };
          }
        } catch {
          if (signal?.aborted) throw this.cancelledError(this.ffprobePath, args, null, 'SIGTERM');
        }
      }
    }
    const result = await this.runProcess(this.ffprobePath, args, { signal });
    if (signal?.aborted) {
      throw this.cancelledError(
        this.ffprobePath,
        args,
        result.code,
        result.signal,
        result.stderr,
      );
    }
    if (result.code !== 0) {
      throw new FFmpegAdapterError(
        'AUDIO_INPUT_INVALID',
        `无法读取音频文件：${path.basename(resolvedAudioPath)}。`,
        {
          executable: this.ffprobePath,
          args,
          exitCode: result.code,
          signal: result.signal,
          stderr: technicalTail(result.stderr),
        },
      );
    }
    let raw: unknown;
    try {
      raw = JSON.parse(result.stdout);
    } catch (error) {
      throw new FFmpegAdapterError(
        'AUDIO_INPUT_INVALID',
        `音频文件信息无法解析：${path.basename(resolvedAudioPath)}。`,
        { executable: this.ffprobePath, args, cause: error },
      );
    }
    const container = raw as {
      streams?: Array<Record<string, unknown>>;
      format?: Record<string, unknown>;
    };
    const streams = Array.isArray(container.streams) ? container.streams : [];
    const audio = streams.find((stream) => stream.codec_type === 'audio');
    if (!audio) {
      throw new FFmpegAdapterError(
        'AUDIO_INPUT_INVALID',
        `文件中没有可解码的音频流：${path.basename(resolvedAudioPath)}。`,
        { executable: this.ffprobePath, args },
      );
    }
    const channels = Number(audio.channels);
    if (!Number.isInteger(channels) || channels <= 0) {
      throw new FFmpegAdapterError(
        'AUDIO_INPUT_INVALID',
        `音频文件的声道信息无效：${path.basename(resolvedAudioPath)}。`,
        { executable: this.ffprobePath, args },
      );
    }
    return {
      codecName: String(audio.codec_name ?? ''),
      sampleRate: Number(audio.sample_rate),
      channels,
      durationSeconds: Number(
        audio.duration ?? container.format?.duration ?? Number.NaN,
      ),
      raw,
    };
  }

  /** Explicit review-only proof for short ordinary MP4 masters. Decode the actual
   * video and audio clocks; reject unsupported streams, display transforms and
   * truncated proof tables instead of treating authored data as media evidence. */
  async readDeliveryReviewMedia(file: string, expected: import('../../shared/export-review').DeliveryMedia) {
    if (!expected.frames || expected.frames > 6000 || expected.video !== 'h264' ||
        expected.frames / expected.fps > 250) throw Error('Unsupported review media.');
    const signal = AbortSignal.timeout(90_000);
    const input = ['-protocol_whitelist', 'file', '-enable_drefs', '0', '-f', 'mov'];
    const probe = await this.runProcess(this.ffprobePath, ['-v', 'error', ...input, '-show_streams', '-of', 'json', file], { signal });
    const { streams } = JSON.parse(probe.stdout) as { streams: Array<Record<string, unknown>> };
    const v = streams?.find(row => row.codec_type === 'video'), a = streams?.find(row => row.codec_type === 'audio');
    const vtb = typeof v?.time_base === 'string' && /^1\/([1-9][0-9]*)$/u.exec(v.time_base);
    const rate = vtb ? Number(vtb[1]) : 0, step = rate / expected.fps;
    if (probe.code !== 0 || probe.stderr.trim() || !v || streams.length !== (a ? 2 : 1) ||
        v.codec_name !== 'h264' || v.pix_fmt !== 'yuv420p' || v.width !== expected.width || v.height !== expected.height ||
        v.start_pts !== 0 || v.side_data_list || (v.tags as Record<string, unknown> | undefined)?.rotate ||
        v.sample_aspect_ratio !== '1:1' || !Number.isSafeInteger(step) || step <= 0) throw Error('Unverified MP4 review clock or streams.');
    // Verify native presentation timestamps separately. Older FFmpeg's raw
    // video encoder may choose a different packet time base; forcing an
    // arbitrary container time base on that encoder is unnecessary and can
    // change its duration reporting. No rate conversion or synthesized frames.
    const native = await this.runProcess(this.ffprobePath, ['-v', 'error', ...input, '-select_streams', 'v:0',
      '-show_frames', '-show_entries', 'frame=best_effort_timestamp,pkt_duration,duration', '-of', 'json=compact=1', file],
    { signal, packetTable: true });
    const nativeFrames = (JSON.parse(native.stdout) as { frames?: Array<Record<string, unknown>> }).frames;
    if (native.code !== 0 || native.stderr.trim() || nativeFrames?.length !== expected.frames ||
        nativeFrames.some((row, index) => Number(row.best_effort_timestamp) !== index * step ||
          Number(row.duration ?? row.pkt_duration) !== step)) throw Error('Unverified native video presentation clock.');
    const decode = async (args: string[], kind: 'picture' | 'sound') => {
      const result = await this.runProcess(this.ffmpegPath, ['-nostdin', '-v', 'error', '-xerror', ...input,
        '-threads', '1', '-copyts', '-i', file, ...args, '-threads', '1', '-f', 'framehash', '-hash', 'sha256', 'pipe:1'],
      { signal, packetTable: true });
      const proof = result.stdout.replace(/\r\n/g, '\n');
      if (result.code !== 0 || result.stderr.trim() || !proof.startsWith('#format: frame checksums') ||
          !proof.includes('#hash: SHA256') || !proof.endsWith('\n'))
        throw Error('Unverified decoded review ' + kind + ' (exit ' + result.code + ', framehash header/trailer or decoder error).');
      return proof;
    };
    const rows = (proof: string) => proof.split('\n').filter(line => line.trim() && !line.startsWith('#')).map(line => {
      const [stream, dts, pts, duration, size, hash, ...extra] = line.split(',').map(value => value.trim());
      if (stream !== '0' || dts !== pts || extra.length || !/^[a-f0-9]{64}$/u.test(hash ?? '') ||
          ![pts, duration, size].every(value => /^\d+$/u.test(value ?? '') && Number.isSafeInteger(Number(value)))) throw Error('Invalid review frame hash.');
      return { pts: Number(pts), duration: Number(duration), size: Number(size), hash: hash! };
    });
    const picture = await decode(['-map', '0:v:0', '-an', '-vsync', '0', '-c:v', 'rawvideo'], 'picture');
    const frames = rows(picture);
    const clock = /^#tb 0: ([1-9][0-9]*)\/([1-9][0-9]*)$/mu.exec(picture);
    const outputStep = clock ? Number(clock[2]) / Number(clock[1]) / expected.fps : NaN;
    if (!Number.isSafeInteger(outputStep) || outputStep <= 0 || frames.length !== expected.frames ||
        frames.some((row, index) => row.pts !== index * outputStep || (row.duration !== 0 && row.duration !== outputStep) || row.size !== expected.width * expected.height * 3 / 2))
      throw Error('Unverified video frame hash clock (decoded frames ' + frames.length + ', expected ' + expected.frames + ', output step ' + outputStep + ').');
    let sound: string | null = null;
    let pcm: { sampleRate: number; packets: { pts: number; count: number; hash: string }[] } | null = null;
    if (a && a.codec_name === 'aac' && expected.audio === 'aac' && a.start_pts === 0 && !a.side_data_list &&
        expected.audioOffsetMs === 0 && (expected.audioLengthDeltaMs ?? -1) >= 0 && !expected.warnings.length &&
        (a.channel_layout === 'mono' || a.channel_layout === 'stereo')) try {
      const sampleRate = Number(a.sample_rate), channels = Number(a.channels);
      const proof = await decode(['-map', '0:a:0', '-vn', '-c:a', 'pcm_f32le'], 'sound');
      const samples = rows(proof);
      let end = 0;
      if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0 || !Number.isSafeInteger(channels) || channels <= 0 ||
          !proof.includes('#tb 0: 1/' + sampleRate + '\n') || !samples.length ||
          samples.some(row => {
            // PCM byte count gives the exact number of decoded samples even
            // when the old muxer leaves the packet duration field at zero.
            const count = row.size / (channels * 4);
            const invalid = row.pts !== end || !Number.isSafeInteger(count) || count <= 0 || (row.duration !== 0 && row.duration !== count);
            end += count; return invalid;
          }) ||
          end < Math.ceil(expected.frames / expected.fps * sampleRate)) throw Error('Unverified audio extent or clock (decoded samples ' + end + ', expected at least ' + Math.ceil(expected.frames / expected.fps * sampleRate) + ').');
      sound = createHash('sha256').update(proof).digest('hex');
      pcm = { sampleRate, packets: samples.map(row => ({ pts: row.pts, count: row.size / (channels * 4), hash: row.hash })) };
    } catch { /* A separate uncertain audio stream cannot erase verified picture. */ }
    const display = JSON.stringify([v.pix_fmt, v.color_range, v.color_space, v.color_transfer, v.color_primaries, v.chroma_location,
      v.field_order, v.sample_aspect_ratio]);
    const soundLayout = pcm && JSON.stringify([a?.sample_rate, a?.channels, a?.channel_layout]);
    return { frames: frames.map(row => row.hash), sound, display, pcm, soundLayout, hasAudio: Boolean(a) };
  }

  async inspectDeliveryAudioWindow(input: string, window: DeliveryAudioWindow) {
    const signal = AbortSignal.timeout(20_000);
    return inspectDeliveryAudioWindow(args => this.runProcess(this.ffmpegPath, args, { signal }), input, window);
  }

  // A twenty-second mono PCM16 audition at 24 kHz fits the library's
  // existing 1 MiB response budget. The import path keeps the source file.
  /** Optional sound is for audition only. Imports always read the original. */
  async writeMotionPreview(input: string, output: string, clip: FlaNativeVideoProbe, signal: AbortSignal, sound = false) {
    signal.throwIfAborted();
    const file = path.resolve(input);
    const first = clip.presentationTicks[0]!;
    const begin = clip.referenceRange ? clip.startTick : first;
    const duration = Math.min(10, clip.durationSeconds);
    const factor = Math.min(1, 480 / Math.max(clip.width, clip.height));
    const scale = (size: number) => Math.max(2, 2 * Math.round(size * factor / 2));
    const timeBase = clip.timeBase.numerator / clip.timeBase.denominator;
    const startSeconds = Math.max(first * timeBase, clip.streamStartTick * timeBase + (clip.referenceRange?.startMs ?? 0) / 1000);
    const audioArgs = sound && clip.hasAudio
      ? ['-map', clip.audioStreamIndex == null ? '0:a:0' : '0:' + clip.audioStreamIndex,
        '-af', videoAudioFilters(startSeconds, duration * 1000).join(','), '-ac', '2', '-c:a', 'libopus', '-b:a', '64k']
      : ['-an'];
    const seek = (clip.referenceRange?.seekSeconds ?? 0) - (sound ? 1 : 0);
    const filters = [
      'trim=start_pts=' + first + ':end_pts=' + clip.endTick,
      // A frame held across the left edge belongs at time zero, without its preroll.
      'setpts=max(PTS-(' + begin + ')\\,0)', 'fps=fps=12:round=up',
      'scale=' + scale(clip.width) + ':' + scale(clip.height), 'setsar=1',
    ];
    const args = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-n', ...referenceVideoDemuxer(file, true),
      ...(clip.alphaMode && (clip.codec === 'vp8' || clip.codec === 'vp9') ? ['-c:v', clip.codec === 'vp9' ? 'libvpx-vp9' : 'libvpx'] : []),
      '-max_pixels', String(FLA_NATIVE_VIDEO_MAX_PIXELS), '-copyts',
      ...(seek > 0 && clip.codec !== 'gif' ? ['-seek_timestamp', '1', '-ss', String(seek), '-noaccurate_seek'] : []),
      '-i', file, '-map', '0:' + clip.streamIndex, ...audioArgs, '-sn', '-dn', '-map_metadata', '-1', '-map_chapters', '-1',
      '-vf', filters.join(','), '-t', String(duration), '-frames:v', '120', '-c:v', 'libvpx-vp9',
      // The bundled encoder can drop the delayed tail of the second (alpha) stream.
      '-deadline', 'realtime', '-lag-in-frames', '0', '-cpu-used', '6', '-threads', '2', '-b:v', '420k', '-pix_fmt',
      clip.codec === 'gif' || clip.alphaMode ? 'yuva420p' : 'yuv420p', '-auto-alt-ref', '0', '-f', 'webm', output];
    const result = await this.runProcess(this.ffmpegPath, args, { signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
    signal.throwIfAborted();
    if (result.code !== 0) throw Error('Motion preview failed.');
    return Math.ceil(duration * 1000 - 1e-8);
  }

  async writeAudioAudition(input: string, output: string, startMs: number, durationMs: number, signal: AbortSignal) {
    if (!Number.isSafeInteger(startMs) || startMs < 0 || !Number.isSafeInteger(durationMs) ||
        durationMs <= 0 || durationMs > 20_000) throw Error('Invalid audition interval.');
    signal.throwIfAborted();
    const format = path.extname(input).toLowerCase() === '.mp3' ? 'mp3' : 'wav';
    const args = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-n',
      '-ss', String(startMs / 1000), '-protocol_whitelist', 'file', '-f', format, '-i', path.resolve(input),
      '-t', String(durationMs / 1000), '-map', '0:a:0', '-map_metadata', '-1', '-vn',
      '-ac', '1', '-ar', '24000', '-c:a', 'pcm_s16le', '-f', 'wav', output];
    const result = await this.runProcess(this.ffmpegPath, args, { signal });
    signal.throwIfAborted();
    if (result.code !== 0) throw Error('Audio audition failed.');
  }

  get supportsInMemoryWav(): boolean {
    return !this.customRunner;
  }

  async decodeMouthPosePcmFromWavBytes(
    bytes: Uint8Array,
    startMs: number,
    durationMs: number,
    signal: AbortSignal,
  ): Promise<Buffer | null> {
    if (!Number.isSafeInteger(startMs) || startMs < 0 || !Number.isSafeInteger(durationMs) ||
        durationMs <= 0 || durationMs > MAX_MOUTH_POSE_ANALYSIS_MS) throw new Error('Invalid mouth-pose audio range.');
    signal.throwIfAborted();
    if (this.customRunner) return null;
    try {
      return await decodeWavMouthPosePcm(bytes, startMs, durationMs, signal);
    } catch {
      signal.throwIfAborted();
      return null;
    }
  }

  async decodeMouthPosePcm(input: string, output: string, startMs: number, durationMs: number, signal: AbortSignal): Promise<void> {
    if (!Number.isSafeInteger(startMs) || startMs < 0 || !Number.isSafeInteger(durationMs) ||
        durationMs <= 0 || durationMs > MAX_MOUTH_POSE_ANALYSIS_MS) throw new Error('Invalid mouth-pose audio range.');
    signal.throwIfAborted();
    if (!this.customRunner && path.extname(input).toLowerCase() === '.wav') {
      try {
        const bytes = await readFile(path.resolve(input));
        signal.throwIfAborted();
        const pcm = await decodeWavMouthPosePcm(bytes, startMs, durationMs, signal);
        signal.throwIfAborted();
        await writeFile(output, pcm, { flag: 'wx' });
        return;
      } catch (error) {
        if (signal.aborted) throw error;
        // Fall through to FFmpeg if the file is non-standard or mislabeled.
      }
    }
    const args = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-n',
      '-ss', String(startMs / 1000), '-i', input, '-t', String(durationMs / 1000),
      '-map', '0:a:0', '-ac', '1', '-ar', String(MOUTH_POSE_SAMPLE_RATE),
      '-c:a', 'pcm_s16le', '-f', 's16le', output];
    const result = await this.runProcess(this.ffmpegPath, args, { signal });
    signal.throwIfAborted();
    if (result.code !== 0) throw new Error('Could not decode the selected voice audio.');
  }

  async analyzeAudioTiming(
    mediaPath: string,
    signal?: AbortSignal,
    preloadedWavBytes?: Uint8Array,
  ): Promise<AudioTimingResult> {
    const resolvedMediaPath = path.resolve(mediaPath);
    const args = [
      '-hide_banner',
      '-nostats',
      '-i',
      resolvedMediaPath,
      '-map',
      '0:a:0',
      '-af',
      'silencedetect=noise=-50dB:d=0.05',
      '-f',
      'null',
      '-',
    ];
    if (signal?.aborted) {
      throw this.cancelledError(this.ffmpegPath, args, null, 'SIGTERM');
    }
    if (!this.customRunner && (preloadedWavBytes || path.extname(resolvedMediaPath).toLowerCase() === '.wav')) {
      try {
        const bytes = preloadedWavBytes ?? (await readFile(resolvedMediaPath));
        if (signal?.aborted) {
          throw this.cancelledError(this.ffmpegPath, args, null, 'SIGTERM');
        }
        const analyzed = await detectWavSilences(bytes, undefined, undefined, signal);
        return {
          leadingSilenceEndSeconds: analyzed.leadingSilenceEndSeconds,
          silenceStartsSeconds: analyzed.silenceStartsSeconds,
          silenceEndsSeconds: analyzed.silenceEndsSeconds,
          stderr: '',
        };
      } catch (error) {
        if (signal?.aborted) throw this.cancelledError(this.ffmpegPath, args, null, 'SIGTERM');
        if (error instanceof FFmpegAdapterError) throw error;
        if (preloadedWavBytes) throw error;
        // Fall through to FFmpeg if the .wav file is non-standard or mislabeled.
      }
    }
    const result = await this.runProcess(this.ffmpegPath, args, { signal });
    if (signal?.aborted) {
      throw this.cancelledError(
        this.ffmpegPath,
        args,
        result.code,
        result.signal,
        result.stderr,
      );
    }
    if (result.code !== 0) {
      throw new FFmpegAdapterError(
        'PROBE_FAILED',
        '无法分析输出视频中的音频起点。',
        {
          executable: this.ffmpegPath,
          args,
          exitCode: result.code,
          signal: result.signal,
          stderr: technicalTail(result.stderr),
        },
      );
    }
    const stderr = technicalTail(result.stderr);
    const { silenceStartsSeconds, silenceEndsSeconds } = detectedSilences(result.stderr);
    const hasLeadingSilence =
      (silenceStartsSeconds[0] ?? Number.POSITIVE_INFINITY) <= 0.001 &&
      Number.isFinite(silenceEndsSeconds[0]);
    return {
      leadingSilenceEndSeconds: hasLeadingSilence
        ? (silenceEndsSeconds[0] ?? 0)
        : 0,
      silenceStartsSeconds,
      silenceEndsSeconds,
      stderr,
    };
  }

  assertProbeMatches(
    probe: VideoProbeResult,
    rawExpectation: VideoProbeExpectation,
  ): void {
    const expected = VideoProbeExpectationSchema.parse(rawExpectation);
    const failures: string[] = [];
    if (probe.codecName !== expected.codecName)
      failures.push(`codec=${probe.codecName}`);
    if (probe.pixelFormat !== expected.pixelFormat)
      failures.push(`pix_fmt=${probe.pixelFormat}`);
    if (probe.width !== expected.width || probe.height !== expected.height)
      failures.push(`size=${probe.width}x${probe.height}`);
    if (!Number.isFinite(probe.fps) || Math.abs(probe.fps - expected.fps) > 0.001)
      failures.push(`fps=${probe.fps}`);
    if (probe.frameCount !== expected.frameCount)
      failures.push(`frames=${probe.frameCount}`);
    if (
      !Number.isFinite(probe.durationSeconds) ||
      Math.abs(probe.durationSeconds - expected.durationSeconds) >
        expected.durationToleranceSeconds
    )
      failures.push(`duration=${probe.durationSeconds}`);
    if (expected.requireSilent && probe.hasAudio) failures.push('audio=present');
    if (failures.length > 0) {
      throw new FFmpegAdapterError(
        'PROBE_MISMATCH',
        `导出视频参数不符合要求：${failures.join('，')}。`,
        { executable: this.ffprobePath, args: [] },
      );
    }
  }

  assertMuxProbeMatches(
    probe: VideoProbeResult,
    rawExpectation: MuxProbeExpectation,
  ): void {
    const expected = MuxProbeExpectationSchema.parse(rawExpectation);
    const failures: string[] = [];
    if (probe.codecName !== expected.videoCodecName)
      failures.push(`video_codec=${probe.codecName}`);
    if (probe.pixelFormat !== expected.pixelFormat)
      failures.push(`pix_fmt=${probe.pixelFormat}`);
    if (probe.width !== expected.width || probe.height !== expected.height)
      failures.push(`size=${probe.width}x${probe.height}`);
    if (!Number.isFinite(probe.fps) || Math.abs(probe.fps - expected.fps) > 0.001)
      failures.push(`fps=${probe.fps}`);
    if (probe.frameCount !== expected.frameCount)
      failures.push(`frames=${probe.frameCount}`);
    if (probe.audioCodecName !== expected.audioCodecName)
      failures.push(`audio_codec=${probe.audioCodecName}`);
    if (probe.audioSampleRate !== expected.audioSampleRate)
      failures.push(`sample_rate=${probe.audioSampleRate}`);
    if (probe.audioChannels !== expected.audioChannels)
      failures.push(`channels=${probe.audioChannels}`);
    if (
      !Number.isFinite(probe.durationSeconds) ||
      Math.abs(probe.durationSeconds - expected.videoDurationSeconds) >
        expected.durationToleranceSeconds
    )
      failures.push(`video_duration=${probe.durationSeconds}`);
    if (
      !Number.isFinite(probe.audioDurationSeconds) ||
      Math.abs(
        (probe.audioDurationSeconds ?? Number.NaN) -
          expected.audioDurationSeconds,
      ) > expected.durationToleranceSeconds
    )
      failures.push(`audio_duration=${probe.audioDurationSeconds}`);
    if (
      !Number.isFinite(probe.formatDurationSeconds) ||
      Math.abs(
        probe.formatDurationSeconds - expected.formatDurationSeconds,
      ) > expected.durationToleranceSeconds
    )
      failures.push(`format_duration=${probe.formatDurationSeconds}`);
    if (failures.length > 0) {
      throw new FFmpegAdapterError(
        'PROBE_MISMATCH',
        `含声视频参数不符合要求：${failures.join('，')}。`,
        { executable: this.ffprobePath, args: [] },
      );
    }
  }

  private readonly verifiedWorkbenchCodecs = new Map<string, Promise<void>>();

  async validateWorkbenchOutput(format: ExportVideoFormat, output: ExportOutputConfiguration): Promise<void> {
    configureFormalOutput(output, format);
    const cacheKey = JSON.stringify([format, output.audio, output.transparent]);
    let validation = this.verifiedWorkbenchCodecs.get(cacheKey);
    if (!validation) {
      validation = (async () => {
        if (format === 'gif') { await this.validateGifExecutable(); return; }
        if (format === 'mp4') {
          await this.validateExecutable();
          if (output.audio) await this.validateAudioMuxExecutable();
          return;
        }
        await this.validateWebmExecutable('libvpx-vp9');
        if (output.audio) await this.validateWebmExecutable('libopus');
        if (output.transparent) {
          const staging = await mkdtemp(path.join(tmpdir(), 'panda-webm-check-'));
          try { await this.ensureWebmAlpha(staging); }
          finally { await rm(staging, { recursive: true, force: true }); }
        }
      })();
      this.verifiedWorkbenchCodecs.set(cacheKey, validation);
      void validation.catch(() => { this.verifiedWorkbenchCodecs.delete(cacheKey); });
    }
    await validation;
  }

  private webmAlphaSpeed?: '8' | '6';

  /** Verify a real mixed-alpha encode/decode with this FFmpeg executable, not just a container tag. */
  async ensureWebmAlpha(workDirectory: string, signal?: AbortSignal): Promise<void> {
    if (this.webmAlphaSpeed) return;
    const outputPath = path.join(workDirectory, `alpha-check-${randomUUID()}.webm`);
    try {
      const size = 16;
      const alpha = new Uint8Array(size * size);
      const data = new Uint8Array(alpha.length * 4);
      for (let pixel = 0; pixel < alpha.length; pixel += 1) {
        alpha[pixel] = pixel % size < size / 2 ? 0 : 255;
        data[pixel * 4] = 220;
        data[pixel * 4 + 3] = alpha[pixel]!;
      }
      const expected = createHash('md5').update(alpha).digest('hex');
      const png = encodeRgbaPng({ width: size, height: size, data });
      // Some newer libvpx realtime speed-8 builds smear a hard alpha edge
      // by 1–2 levels. Never accept a tolerance: recheck the exact same
      // pixels at speed 6 and use that setting on subsequent alpha exports.
      for (const alphaSpeed of ['8', '6'] as const) {
        await this.encodeVideoStream({ outputPath, fps: 24, frameCount: 1, webmAlpha: true, alphaSpeed },
          Readable.from([png]), signal);
        const decoded = await this.verifyWebmAlphaDecode(outputPath, signal);
        if (decoded === expected) {
          this.webmAlphaSpeed = alphaSpeed;
          return;
        }
        if (alphaSpeed === '8') await rm(outputPath);
      }
      throw new Error('alpha round trip changed pixel values');
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new Error('当前媒体工具无法保留 WebM 的透明通道；可关闭透明输出或改用 PNG 序列。', { cause: error });
    } finally {
      await this.cleanupTemporaryOutput(outputPath, undefined);
    }
  }

  async verifyWebmAlphaDecode(file: string, signal?: AbortSignal): Promise<string> {
    const args = ['-nostdin', '-v', 'error', '-c:v', 'libvpx-vp9', '-i', file, '-map', '0:v:0',
      '-vf', 'alphaextract', '-frames:v', '1', '-f', 'framemd5', 'pipe:1'];
    const result = await this.runProcess(this.ffmpegPath, args, { signal });
    const digest = result.stdout.match(/,\s*([a-f0-9]{32})\s*$/mu)?.[1];
    if (result.code !== 0 || !digest || signal?.aborted) throw new Error('未能解码 WebM 文件中的透明通道。');
    return digest;
  }

  /** Try a real encode and decode at the requested dimensions, not an encoder-list guess. */
  async probeRawH264Encoder(
    preference: string,
    jobDirectory: string,
    request: { width: number; height: number; fps: number; videoBitrateKbps: number },
    signal: AbortSignal,
  ): Promise<HardwareH264Encoder | undefined> {
    const choices = preference === 'auto' ? HARDWARE_H264_ENCODERS : HARDWARE_H264_ENCODERS.filter(item => item === preference);
    for (const encoder of choices) {
      signal.throwIfAborted();
      const temporaryPath = path.join(jobDirectory, 'hardware-check-' + randomUUID() + '.mp4');
      const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(2_500)]);
      try {
        const { width, height, fps, videoBitrateKbps } = request;
        const result = await this.runProcess(this.ffmpegPath, [
          '-nostdin', '-n', '-loglevel', 'error', '-f', 'lavfi',
          '-i', `testsrc2=size=${width}x${height}:rate=${fps}`, '-frames:v', '1', '-an',
          '-c:v', encoder, '-b:v', videoBitrateKbps + 'k', '-pix_fmt', 'yuv420p', temporaryPath,
        ], { signal: probeSignal });
        if (result.code !== 0 || probeSignal.aborted) continue;
        const info = await this.probeVideo(temporaryPath, probeSignal);
        if (probeSignal.aborted || info.codecName !== 'h264' || info.pixelFormat !== 'yuv420p' ||
            info.width !== width || info.height !== height || info.fps !== fps || info.frameCount !== 1 ||
            info.hasAudio) continue;
        // Use FFmpeg's real decoder and hash its raw output, not the compressed
        // packet or ffprobe metadata. One frame keeps probe output bounded.
        const decoded = await this.runProcess(this.ffmpegPath, [
          '-nostdin', '-v', 'error', '-xerror', '-i', temporaryPath, '-map', '0:v:0',
          '-frames:v', '1', '-c:v', 'rawvideo', '-threads:v', '1', '-pix_fmt', 'yuv420p',
          '-f', 'framemd5', 'pipe:1',
        ], { signal: probeSignal });
        const lines = decoded.stdout.trim().split(/\r?\n/u);
        const frames = lines.filter(line => line !== '' && !line.startsWith('#'));
        const expectedBytes = width * height * 3 / 2;
        const fields = frames[0]?.split(',').map(field => field.trim());
        if (!probeSignal.aborted && decoded.code === 0 && lines.includes('#dimensions 0: ' + width + 'x' + height) &&
            frames.length === 1 && fields?.length === 6 && fields[0] === '0' &&
            fields[4] === String(expectedBytes) && /^[a-f0-9]{32}$/u.test(fields[5] ?? '')) return encoder;
      } catch {
        signal.throwIfAborted();
      } finally {
        await rm(temporaryPath, { force: true }).catch(() => undefined);
      }
    }
    signal.throwIfAborted();
    return undefined;
  }

  async encodeRawVideoStream(request: {
    rgb24?: boolean;
    pixelFormat?: 'rgba' | 'rgb24' | 'yuv420p';
    preset?: 'faster' | 'superfast';
    cavlc?: boolean;
    outputPath: string; fps: number; frameCount: number; width: number; height: number;
    quality?: 'standard' | 'high' | 'compact'; videoBitrateKbps?: number; h264Encoder?: HardwareH264Encoder;
  }, input: Readable, signal?: AbortSignal): Promise<void> {
    const { width, height, rgb24, pixelFormat, ...encoding } = request;
    if (![width, height].every(size => Number.isInteger(size) && size >= 2 && size % 2 === 0) ||
        width * height * 4 > MAX_RAW_EXPORT_FRAME_BYTES) throw new Error('Unsupported RGBA video frame dimensions.');
    return this.encodeVideoStream(encoding, input, signal, { width, height, rgb24, pixelFormat });
  }

  /** Encode an already ordered, backpressured PNG stream into a task-owned staging file. */
  async encodePngStream(request: {
    outputPath: string; fps: number; frameCount: number; quality?: 'standard' | 'high' | 'compact'; webmAlpha?: true; videoBitrateKbps?: number; threads?: number;
  }, input: Readable, signal?: AbortSignal): Promise<void> {
    return this.encodeVideoStream(request, input, signal);
  }

  async encodeIndependentMp4Segment(request: {
    outputPath: string; fps: number; frameCount: number; quality?: 'standard' | 'high' | 'compact';
    rawVideo?: { width: number; height: number; rgb24?: boolean; pixelFormat?: 'rgba' | 'rgb24' | 'yuv420p' };
    videoBitrateKbps?: number;
    preset?: 'faster' | 'superfast';
    cavlc?: boolean;
    reordered?: boolean;
  }, input: Readable, signal: AbortSignal): Promise<void> {
    if (![8, 12, 15, 24, 25, 30, 48, 50, 60].includes(request.fps) || request.frameCount < 1 || request.frameCount > request.fps * 2 ||
        !/^segment-[0-9]{3}\.mp4$/u.test(path.basename(request.outputPath))) {
      throw new Error('Invalid independent video segment.');
    }
    const { rawVideo, ...encoding } = request;
    const segment = { ...encoding, independent: true as const };
    return rawVideo
      ? this.encodeRawVideoStream({ ...segment, ...rawVideo }, input, signal)
      : this.encodeVideoStream(segment, input, signal);
  }

  async inspectIndependentMp4(file: string, expected: {
    fps: number; width: number; height: number; frameCount: number; keyFrames: readonly number[];
    reordered?: boolean;
    observeVideoBitrateKbps?: (kbps: number) => void;
  }, signal: AbortSignal): Promise<string> {
    if (!this.customRunner) {
      signal.throwIfAborted();
      const bytes = Uint8Array.from(await readFile(file));
      signal.throwIfAborted();
      try {
        return inspectIndependentMp4Bytes(bytes, expected);
      } catch (error) {
        if (!(error instanceof NeedsAvcStreamProbe)) throw error;
      }
    }
    const input = ['-v', 'error', '-protocol_whitelist', 'file', '-enable_drefs', '0', '-f', 'mov'];
    const single = expected.keyFrames.length === 1;
    // A short review fits comfortably in the same 256k response as its
    // stream header. Keep long tracks on the bounded compact CSV path.
    const inlinePackets = single || expected.frameCount <= 512;
    const stream = await this.runProcess(this.ffprobePath, [...input, '-show_data_hash', 'sha256',
      '-show_entries', 'stream=codec_type,codec_name,codec_tag_string,profile,level,pix_fmt,width,height,time_base,start_pts,duration_ts,extradata_hash,field_order,color_space,color_transfer,color_primaries,color_range,bit_rate' +
        (inlinePackets ? ':packet=pts,dts,duration,flags' : ''),
      '-of', 'json', file], { signal });
    signal.throwIfAborted();
    if (stream.code !== 0 || stream.stderr.trim()) throw new Error('Cannot inspect independent MP4 track.');
    const parsed = JSON.parse(stream.stdout) as { streams?: Array<Record<string, string | number>>;
      packets?: Array<{ pts: number; dts: number; duration: number; flags: string }> };
    const row = parsed.streams?.[0];
    if (parsed.streams?.length !== 1 || !row || row.codec_type !== 'video' || row.codec_name !== 'h264' ||
        row.codec_tag_string !== 'avc1' || row.pix_fmt !== 'yuv420p' || row.width !== expected.width ||
        row.height !== expected.height || row.time_base !== '1/' + expected.fps * 1000 || row.start_pts !== 0 ||
        row.duration_ts !== expected.frameCount * 1000 || typeof row.extradata_hash !== 'string' ||
        !/^SHA256:[\da-f]{64}$/iu.test(row.extradata_hash)) {
      throw new Error('Independent MP4 stream configuration or duration did not match.');
    }
    let packets = parsed.packets;
    if (!inlinePackets) {
      const packetProbe = await this.runProcess(this.ffprobePath, [...input, '-select_streams', 'v:0',
        '-show_entries', 'packet=pts,dts,duration,flags', '-of', 'csv=p=0', file], { signal, packetTable: true });
      signal.throwIfAborted();
      if (packetProbe.code !== 0 || packetProbe.stderr.trim()) throw new Error('Cannot inspect joined MP4 packets.');
      packets = packetProbe.stdout.trim().split(/\r?\n/u).map(line => {
        const [pts, dts, duration, flags] = line.split(',');
        return { pts: Number(pts || NaN), dts: Number(dts || NaN), duration: Number(duration), flags: flags ?? '' };
      });
    }
    const seen = new Set<number>();
    let cut = 0;
    if (!packets || packets.length !== expected.frameCount || packets.some(({ pts, dts, duration, flags }, index) => {
      if (index === expected.keyFrames[cut + 1]) cut++;
      const start = expected.keyFrames[cut]!;
      const end = expected.keyFrames[cut + 1] ?? expected.frameCount;
      const slot = pts / 1000;
      // B frames may permute presentation order *inside* a closed GOP.
      // Require every slot exactly once, a continuous decode clock and
      // a key packet at the exact first presentation time of each cut.
      if (!Number.isInteger(slot) || slot < start || slot >= end || seen.has(slot) ||
          dts !== (index - (expected.reordered ? 2 : 0)) * 1000 || duration !== 1000 ||
          (!expected.reordered && slot !== index) || (index === start && (slot !== start || !flags.startsWith('K')))) return true;
      seen.add(slot);
      return false;
    })) throw new Error('Independent MP4 packet clock or key boundaries did not match.');
    if (single) {
      const first = await this.runProcess(this.ffmpegPath, ['-hide_banner', '-loglevel', 'info', '-xerror',
        '-protocol_whitelist', 'file', '-enable_drefs', '0', '-f', 'mov', '-i', file,
        '-map', '0:v:0', '-frames:v', '1', '-an', '-c:v', 'copy', '-bsf:v', 'trace_headers', '-f', 'null', '-'], { signal });
      signal.throwIfAborted();
      // A generic key flag is not evidence of an H.264 IDR. Check the
      // bitstream parser's reports for the first VCL packet (NAL type 5).
      const packet = first.stderr.slice(first.stderr.indexOf('Packet:'));
      const vcl = [...packet.matchAll(/\bnal_unit_type\s+[01]+\s*=\s*([1-5])\s*$/gmu)];
      if (first.code !== 0 || !packet.startsWith('Packet:') || !vcl.length || vcl.some(match => match[1] !== '5')) {
        throw new Error('Independent video segment did not begin with a verified H.264 IDR.');
      }
    }
    const rate = Number(row.bit_rate) / 1000;
    if (Number.isFinite(rate) && rate > 0) expected.observeVideoBitrateKbps?.(rate);
    const signature = { ...row };
    delete signature.duration_ts;
    delete signature.bit_rate;
    return JSON.stringify(Object.entries(signature).sort(([left], [right]) => left.localeCompare(right)));
  }

  /** Decode both actual VP9 YUVA and the original alpha plane in one process.
   * alphaextract rejects a missing alpha plane rather than synthesizing opacity. */
  async readIndependentWebmFrames(file: string, expected: { width: number; height: number; frameCount: number }, signal: AbortSignal): Promise<string[]> {
    if (expected.frameCount < 1 || expected.frameCount > MAX_VERIFIED_WEBM_SEGMENT_FRAMES) throw Error('WebM proof exceeds bounded frame count.');
    const result = await this.runProcess(this.ffmpegPath, ['-nostdin', '-v', 'error', '-xerror',
      '-protocol_whitelist', 'file', '-f', 'matroska', '-c:v', 'libvpx-vp9', '-i', file,
      '-filter_complex', '[0:v:0]split[p][a];[a]alphaextract[alpha]', '-map', '[p]', '-map', '[alpha]',
      '-vsync', '0', '-c:v', 'rawvideo', '-f', 'framemd5', 'pipe:1'], { signal, packetTable: true });
    signal.throwIfAborted();
    if (result.code !== 0 || result.stderr.trim()) throw Error('Independent WebM picture/alpha decode failed.');
    const rows: [string[], string[]] = [[], []];
    const starts: [number | undefined, number | undefined] = [undefined, undefined];
    const pixels = expected.width * expected.height;
    for (const line of result.stdout.split(/\r?\n/u)) {
      if (!line.trim() || line.startsWith('#')) continue;
      const fields = line.split(',').map(value => value.trim());
      const stream = Number(fields[0]), dts = Number(fields[1]), pts = Number(fields[2]);
      if (fields.length !== 6 || !/^[01]$/u.test(fields[0]!) || (stream !== 0 && stream !== 1) ||
          !/^-?\d+$/u.test(fields[1]!) || !/^-?\d+$/u.test(fields[2]!) || !Number.isSafeInteger(pts) || dts !== pts || Number(fields[3]) !== 1 ||
          Number(fields[4]) !== (stream === 0 ? pixels * 5 / 2 : pixels) || !/^[a-f0-9]{32}$/u.test(fields[5]!))
        throw Error('Independent WebM decoded frame/alpha shape did not match.');
      starts[stream] ??= pts;
      if (pts !== starts[stream]! + rows[stream].length) throw Error('Independent WebM decoded frame clock did not match.');
      rows[stream].push(fields[5]!);
    }
    if (starts[0] !== starts[1] || rows.some(row => row.length !== expected.frameCount))
      throw Error('Independent WebM decoded picture/alpha frame count did not match.');
    return rows[0].map((row, index) => row + ':' + rows[1][index]);
  }

  async inspectIndependentWebm(file: string, expected: {
    fps: number; width: number; height: number; frameCount: number; keyFrames: readonly number[]; mixed?: true;
  }, signal: AbortSignal): Promise<{ signature: string; frames: string[] }> {
    if (expected.frameCount < 1 || expected.frameCount > MAX_VERIFIED_WEBM_SEGMENT_FRAMES ||
        expected.keyFrames[0] !== 0 || expected.keyFrames.some((frame, i) => !Number.isSafeInteger(frame) || frame < 0 || frame >= expected.frameCount ||
          (i > 0 && frame <= expected.keyFrames[i - 1]!))) throw Error('WebM proof exceeds bounded frame count or has invalid boundaries.');
    const input = ['-v', 'error', '-protocol_whitelist', 'file', '-f', 'matroska'];
    const stream = await this.runProcess(this.ffprobePath, [...input, '-show_data_hash', 'sha256',
      ...(expected.mixed ? ['-show_data'] : []),
      '-show_entries', 'stream=codec_type,codec_name,profile,pix_fmt,width,height,time_base,start_pts,extradata_hash,color_space,color_transfer,color_primaries,color_range' +
        (expected.mixed ? ',sample_rate,extradata' : '') + ':stream_tags=ALPHA_MODE',
      '-of', 'json', file], { signal });
    signal.throwIfAborted();
    if (stream.code !== 0 || stream.stderr.trim()) throw Error('Cannot inspect independent WebM stream.');
    const parsed = JSON.parse(stream.stdout) as { streams?: Array<Record<string, unknown>> };
    const streams = parsed.streams ?? [];
    const row = streams.find(stream => stream.codec_type === 'video');
    const tags = row?.tags as Record<string, unknown> | undefined;
    const start = row?.start_pts;
    const streamsMatch = expected.mixed ? streams.length === 2 && streams.some(stream => stream.codec_type === 'audio') : streams.length === 1;
    if (!streamsMatch || !row || row.codec_name !== 'vp9' ||
        row.profile !== 'Profile 0' || row.pix_fmt !== 'yuv420p' || row.width !== expected.width || row.height !== expected.height ||
        row.time_base !== '1/1000' || typeof start !== 'number' || !Number.isSafeInteger(start) ||
        (!expected.mixed && start !== 0) || !tags ||
        String(tags.alpha_mode ?? tags.ALPHA_MODE) !== '1') throw Error('Independent alpha WebM stream configuration did not match.');
    // FFprobe 5.1's CSV writer emits an extra empty physical row for
    // Matroska BlockAdditional (VP9 alpha) side data. Read the actual packet
    // objects instead; nested side data is not a presentation slot. Compact
    // JSON keeps the complete bounded table within the packet capture limit.
    const packet = await this.runProcess(this.ffprobePath, [...input, '-select_streams', 'v:0',
      '-show_entries', 'packet=pts,dts,duration,flags', '-of', 'json=compact=1', file], { signal, packetTable: true });
    signal.throwIfAborted();
    if (packet.code !== 0 || packet.stderr.trim()) throw Error('Independent WebM packet clock or key boundaries did not match.');
    let packets: unknown;
    try { packets = (JSON.parse(packet.stdout) as { packets?: unknown }).packets; }
    catch { throw Error('Independent WebM packet table was not complete JSON.'); }
    if (expected.mixed) {
      const audio = streams.find(stream => stream.codec_type === 'audio');
      // The native mixer uses libopus at 48 kHz with its default 312-sample
      // pre-skip (6.5ms). Matroska rounds to its millisecond clock; depending
      // on the muxer it may preserve negative audio start or shift both tracks
      // to zero. Neither permits an arbitrary common timestamp offset.
      const headHex = typeof audio?.extradata === 'string'
        ? /^00000000:\s*([a-f0-9]{4}(?:\s+[a-f0-9]{4}){5})\b/imu.exec(audio.extradata)?.[1] : undefined;
      const head = headHex ? Buffer.from(headHex.replace(/\s+/gu, ''), 'hex') : undefined;
      if (audio?.codec_name !== 'opus' || Number(audio.sample_rate) !== 48000 || audio.time_base !== '1/1000' ||
          !head || head.subarray(0, 8).toString('ascii') !== 'OpusHead' || head[8] !== 1 || head.readUInt16LE(10) !== 312) {
        throw Error('Independent WebM mixed absolute clock or Opus pre-skip did not match.');
      }
      const canonical = [Math.floor(312 / 48), Math.ceil(312 / 48)].some(delay =>
        (start === 0 && audio.start_pts === -delay) || (start === delay && audio.start_pts === 0));
      if (!canonical) {
        // The native legacy muxer (the bundled FFmpeg 4.1 release) shifts
        // video by +7 ms while its Matroska Opus demuxer exposes -7 ms
        // preroll. This is NOT an arbitrary shared offset. Establish the
        // precise first packet and decoded, pre-skip-trimmed first sample
        // frame before accepting this one additional, observed convention.
        const delay = Math.ceil(312 / 48);
        if (start !== delay || audio.start_pts !== -delay)
          throw Error('Independent WebM mixed absolute clock or Opus pre-skip did not match.');
        const first = await this.runProcess(this.ffprobePath, [...input, '-select_streams', 'a:0',
          '-read_intervals', '%+#1', '-show_entries', 'packet=pts,dts,duration:frame=pts,best_effort_timestamp,nb_samples',
          '-of', 'json', file], { signal });
        signal.throwIfAborted();
        let rows: unknown;
        try { rows = (JSON.parse(first.stdout) as { packets_and_frames?: unknown }).packets_and_frames; }
        catch { throw Error('Independent WebM legacy Opus preroll proof did not match.'); }
        if (first.code !== 0 || first.stderr.trim() || !Array.isArray(rows) || rows.length !== 2 ||
            rows[0]?.type !== 'packet' || rows[0].pts !== -delay || rows[0].dts !== -delay || rows[0].duration !== 20 ||
            rows[1]?.type !== 'frame' || rows[1].pts !== 0 || rows[1].best_effort_timestamp !== 0 || rows[1].nb_samples !== 960 - 312)
          throw Error('Independent WebM legacy Opus preroll proof did not match.');
      }
    }
    const starts = new Set(expected.keyFrames);
    if (!Array.isArray(packets) || packets.length !== expected.frameCount ||
        packets.some((entry: unknown, index) => {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return true;
          const { pts, dts, duration, flags } = entry as Record<string, unknown>;
          const time = start + Math.round(index * 1000 / expected.fps);
          return typeof pts !== 'number' || !Number.isSafeInteger(pts) || typeof dts !== 'number' || !Number.isSafeInteger(dts) ||
            pts !== time || dts !== time || typeof duration !== 'number' || !Number.isSafeInteger(duration) ||
            ![Math.floor(1000 / expected.fps), Math.ceil(1000 / expected.fps)].includes(duration) ||
            typeof flags !== 'string' || !flags || starts.has(index) && !flags.startsWith('K');
        })) throw Error('Independent WebM packet clock or key boundaries did not match.');
    const frames = await this.readIndependentWebmFrames(file, expected, signal);
    // Matroska stream-copy normalizes tag spelling to uppercase on some FFmpeg builds.
    // The checked alpha-mode value is the same decoder contract.
    return { signature: JSON.stringify(Object.entries({ ...row, tags: { alpha_mode: '1' } }).sort(([a], [b]) => a.localeCompare(b))), frames };
  }

  async joinIndependentWebmSegments(request: SegmentJoin, signal: AbortSignal): Promise<void> {
    return this.joinIndependentVideoSegments(request, signal, 'webm');
  }

  async joinIndependentMp4Segments(request: SegmentJoin, signal: AbortSignal): Promise<void> {
    return this.joinIndependentVideoSegments(request, signal, 'mp4');
  }

  private async joinIndependentVideoSegments(request: SegmentJoin, signal: AbortSignal, format: 'mp4' | 'webm'): Promise<void> {
    if (request.names.length < 2 || request.names.length > MAX_EXPORT_SEGMENTS ||
        request.frameCounts.length !== request.names.length ||
        request.frameCounts.some(n => !Number.isSafeInteger(n) || n <= 0 || n > request.fps * 2) ||
        request.names.some((name, index) => name !== 'segment-' + String(index).padStart(3, '0') + '.' + format)) {
      throw new Error('Invalid closed segment order.');
    }
    const directory = path.resolve(request.directory);
    const outputPath = path.resolve(request.outputPath);
    signal.throwIfAborted();
    await this.assertOverwriteAllowed(outputPath, false);
    if (format === 'mp4' && !this.customRunner) {
      await concatIndependentMp4Files(
        {
          directory,
          names: request.names,
          frameCounts: request.frameCounts,
          fps: request.fps,
          outputPath,
        },
        signal,
      );
      return;
    }
    const groups = format === 'mp4' ? Math.min(4, Math.floor(request.names.length / 2), request.joinGroups ?? 1) : 1;
    if (Number.isInteger(groups) && groups > 1) {
      // FFmpeg analyses each source serially, even with stream copy. Split only
      // contiguous ranges and keep the final, verified track on the same clock.
      const staging = await mkdtemp(path.join(directory, 'join-')).catch(() => undefined);
      if (staging) {
        try {
          const parts = Array.from({ length: groups }, (_, i) => {
            const from = Math.floor(i * request.names.length / groups);
            const to = Math.floor((i + 1) * request.names.length / groups);
            const counts = request.frameCounts.slice(from, to);
            return { name: 'part-' + i + '.mp4', names: request.names.slice(from, to),
              counts, frames: counts.reduce((sum, n) => sum + n, 0) };
          });
          const results = await Promise.allSettled(parts.map(part => this.concatVideo({
            directory, outputPath: path.join(staging, part.name), fps: request.fps, names: part.names, frameCounts: part.counts,
          }, signal, 'mp4', path.basename(staging) + '-' + part.name + '.ffconcat')));
          signal.throwIfAborted();
          if (results.every(result => result.status === 'fulfilled')) {
            // A partial final pass stays private. The ordinary join can retry
            // without ever removing or overwriting an occupied destination.
            const joined = path.join(staging, 'joined.mp4');
            const complete = await this.concatVideo({ directory: staging, outputPath: joined, fps: request.fps,
              names: parts.map(part => part.name), frameCounts: parts.map(part => part.frames) }, signal, 'mp4')
              .then(() => true, () => false);
            signal.throwIfAborted();
            if (complete) {
              await stageTrack(joined, outputPath, false);
              return;
            }
          }
          // Drain every child and free the extra space before trying the original list.
        } finally {
          await rm(staging, { recursive: true, force: true }).catch(() => {});
        }
      }
    }
    await this.concatVideo({ ...request, directory, outputPath }, signal, format);
  }

  private async concatVideo(request: SegmentJoin, signal: AbortSignal, format: 'mp4' | 'webm', temporaryList?: string) {
    signal.throwIfAborted();
    const { directory, outputPath } = request;
    const listName = temporaryList ?? 'segments.ffconcat';
    const list = path.join(directory, listName);
    // Round the cumulative CFR clock, not each shot independently. The
    // concat demuxer uses microseconds, including at fractional shot cuts.
    let frames = 0;
    let previousUs = 0;
    const lines = ['ffconcat version 1.0'];
    request.names.forEach((name, index) => {
      lines.push(`file '${name}'`);
      frames += request.frameCounts[index]!;
      const endUs = Math.round(frames * 1_000_000 / request.fps);
      if (index + 1 < request.names.length) {
        if (format === 'webm' && (frames * 1000) % request.fps !== 0) throw Error('WebM cut cannot preserve millisecond packet clock.');
        lines.push('duration ' + ((endUs - previousUs) / 1_000_000).toFixed(6));
      }
      previousUs = endUs;
    });
    await writeFile(list, lines.join('\n') + '\n', { flag: 'wx' });
    // The bundled legacy concat demuxer resolves entries using only '/', so
    // a backslash-form absolute list silently resolves them in the app's cwd.
    const args = ['-v', 'error', '-xerror', '-n', '-protocol_whitelist', 'file', '-f', 'concat', '-safe', '1',
      '-auto_convert', '0', '-i', listName, '-map', '0:v:0', '-an', '-c:v', 'copy',
      ...(format === 'mp4' ? ['-video_track_timescale', String(request.fps * 1000)] : []),
      ...(format === 'mp4' && !temporaryList ? ['-movflags', '+faststart'] : []), outputPath];
    try {
      signal.throwIfAborted();
      const result = await this.runProcess(this.ffmpegPath, args, { signal, cwd: directory });
      signal.throwIfAborted();
      if (result.code !== 0 || result.stderr.trim()) throw new Error('Could not join independent ' + format.toUpperCase() + ' segments.');
    } finally {
      if (temporaryList) await rm(list, { force: true }).catch(() => {});
    }
  }

  private async encodeVideoStream(request: {
    alphaSpeed?: '8' | '6';
    outputPath: string; fps: number; frameCount: number; quality?: 'standard' | 'high' | 'compact'; webmAlpha?: true; h264Encoder?: HardwareH264Encoder; videoBitrateKbps?: number; independent?: true; preset?: 'faster' | 'superfast'; cavlc?: boolean; threads?: number;
  }, input: Readable, signal?: AbortSignal, rawVideo?: { width: number; height: number; rgb24?: boolean; pixelFormat?: 'rgba' | 'rgb24' | 'yuv420p' }): Promise<void> {
    const outputPath = path.resolve(request.outputPath);
    const extension = path.extname(outputPath).toLowerCase();
    if (request.h264Encoder && (extension !== '.mp4' || !rawVideo ||
        !HARDWARE_H264_ENCODERS.includes(request.h264Encoder) || request.videoBitrateKbps === undefined)) {
      throw new Error('Hardware H.264 requires an explicit bitrate and MP4 RGBA input.');
    }
    if (extension !== '.mp4' && extension !== '.webm') throw new Error('视频流式编码仅支持 MP4 和 WebM。');
    await this.assertOutputWritable(outputPath);
    await this.assertOverwriteAllowed(outputPath, false);
    if (extension === '.webm') await this.validateWebmExecutable('libvpx-vp9', signal);
    else if (request.independent || !request.h264Encoder) await this.validateExecutable(signal);
    if (signal?.aborted) throw this.cancelledError(this.ffmpegPath, [], null, 'SIGTERM');
    const args = this.buildEncodeArguments({
      ...request, outputPath, overwrite: false, framesDirectory: '', inputPipe: true, rawVideo,
    });
    const result = await this.runProcess(this.ffmpegPath, args, { input, signal });
    if (signal?.aborted) throw this.cancelledError(this.ffmpegPath, args, result.code, result.signal, result.stderr);
    if (result.code !== 0) throw this.mapEncodeFailure(args, result);
    const file = await stat(outputPath);
    if (!file.isFile() || file.size === 0) throw new Error('流式编码未生成有效文件。');
  }

  private buildEncodeArguments(request: {
    alphaSpeed?: '8' | '6';
    framesDirectory: string;
    outputPath: string;
    fps: number;
    overwrite: boolean;
    frameCount: number;
    gifLoop?: boolean;
    inputPipe?: boolean;
    rawVideo?: { width: number; height: number; rgb24?: boolean; pixelFormat?: 'rgba' | 'rgb24' | 'yuv420p' };
    videoBitrateKbps?: number;
    webmAlpha?: true;
    h264Encoder?: HardwareH264Encoder;
    quality?: 'standard' | 'high' | 'compact';
    independent?: true;
    preset?: 'faster' | 'superfast';
    cavlc?: boolean;
    reordered?: boolean;
    threads?: number;
  }, palettePath?: string, fusedPalette?: string): readonly string[] {
    const webm = path.extname(request.outputPath).toLowerCase() === '.webm';
    const rawPixelFormat = request.rawVideo?.pixelFormat ?? (request.rawVideo?.rgb24 ? 'rgb24' : 'rgba');
    const input = [
      request.overwrite ? '-y' : '-n',
      '-hide_banner',
      '-loglevel',
      'info',
      '-framerate',
      String(request.fps),
      ...(request.rawVideo
        ? ['-f', 'rawvideo', '-pixel_format', rawPixelFormat, '-video_size', `${request.rawVideo.width}x${request.rawVideo.height}`, '-i', 'pipe:0']
        : request.inputPipe
        ? ['-f', 'image2pipe', '-c:v', 'png', '-i', 'pipe:0']
        : ['-start_number', '0', '-i', path.join(request.framesDirectory, 'frame_%06d.png')]),
    ];
    const output = ['-frames:v', String(request.frameCount), '-an'];
    if (palettePath || fusedPalette) {
      const end = Math.round(request.frameCount * 100 / request.fps);
      const lastFrame = Math.round((request.frameCount - 1) * 100 / request.fps);
      return [
        ...input,
        ...(palettePath ? ['-i', palettePath] : []),
        '-filter_complex_threads', '1',
        '-filter_complex',
        (fusedPalette ? '[0:v]split=2[frames][colors];[colors]' + fusedPalette + '[palette];[frames][palette]' : '[0:v][1:v]') +
        'paletteuse=dither=' + (request.quality === 'compact' ? 'bayer' : 'sierra2_4a') + ':alpha_threshold=128',
        ...output,
        '-c:v', 'gif',
        '-loop', request.gifLoop === false ? '-1' : '0',
        '-final_delay', String(end - lastFrame),
        request.outputPath,
      ];
    }
    const fixedPreset = request.independent && request.quality === 'standard' && request.videoBitrateKbps !== undefined;
    const x264Preset = request.preset ?? (fixedPreset ? 'faster' : undefined);
    const effectiveReordered = request.cavlc ? false : Boolean(request.reordered);
    // A short raw segment already has a bounded producer. Avoid a second
    // asynchronous queue at its tail. Keep rate-control lookahead unchanged.
    const x264Parts = ['open-gop=0', 'scenecut=0'];
    if (request.cavlc) x264Parts.push('cabac=0', 'bframes=0');
    if ((fixedPreset || request.cavlc) && request.rawVideo) x264Parts.push('sync-lookahead=0');
    const x264Params = x264Parts.join(':');
    return [
      ...input,
      ...output,
      '-c:v',
      webm ? 'libvpx-vp9' : request.h264Encoder ?? 'libx264',
      ...(webm ? [
        '-deadline', request.quality === 'high' ? 'good' : 'realtime',
        '-cpu-used', request.quality === 'high' ? '3' : request.webmAlpha ? request.alphaSpeed ?? this.webmAlphaSpeed ?? '8' : '8',
        '-row-mt', '1',
        '-tile-columns', '2',
        '-threads', String(request.threads ?? Math.min(8, Math.max(2, availableParallelism()))),
      ] : []),
      ...(!webm && !request.h264Encoder && request.cavlc ? ['-profile:v', 'baseline'] : []),
      ...(!webm && !request.h264Encoder && x264Preset ? ['-preset', x264Preset] : []),
      ...(request.videoBitrateKbps !== undefined ? ['-b:v', String(request.videoBitrateKbps) + 'k'] : request.quality ? ['-crf', String(webm
        ? { high: 22, standard: 31, compact: 39 }[request.quality]
        : { high: 17, standard: 23, compact: 30 }[request.quality]),
        ...(webm ? ['-b:v', '0'] : [])] : []),
      '-pix_fmt',
      request.webmAlpha ? 'yuva420p' : 'yuv420p',
      ...(request.webmAlpha ? ['-auto-alt-ref', '0'] : []),
      '-r',
      String(request.fps),
      ...(request.independent ? ['-g', String(request.fps * 2), '-bf', effectiveReordered ? '3' : '0',
        '-x264-params', x264Params, '-video_track_timescale', String(request.fps * 1000)]
        : !webm && !request.h264Encoder && request.cavlc ? ['-bf', '0', '-x264-params', x264Params] : []),
      // Only the joined movie needs its index at the front. Avoid a second
      // pass over every private segment while the next input is waiting.
      ...(webm || request.independent ? [] : ['-movflags', '+faststart']),
      request.outputPath,
    ];
  }

  private buildMuxAudioArguments(request: {
    videoPath: string;
    audioPath: string;
    startMs: number;
    channels: number;
    outputPath: string;
    overwrite: boolean;
  }): readonly string[] {
    const channelDelays = Array.from(
      { length: request.channels },
      () => request.startMs,
    ).join('|');
    return [
      request.overwrite ? '-y' : '-n',
      '-hide_banner',
      '-loglevel',
      'info',
      '-i',
      request.videoPath,
      '-i',
      request.audioPath,
      '-filter_complex',
      `[1:a:0]adelay=${channelDelays}[delayed_audio]`,
      '-map',
      '0:v:0',
      '-map',
      '[delayed_audio]',
      '-c:v',
      'copy',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-movflags',
      '+faststart',
      request.outputPath,
    ];
  }

  private buildMuxAudioMixArguments(request: {
    videoPath?: string;
    audioInputs: Array<{
      clip: MuxAudioMixRequest['audioMixPlan']['clips'][number];
      sourcePath: string;
      channels: number;
      pcmSkipBytes?: number;
    }>;
    durationMs: number;
    preserveSilentTail: boolean;
    exactStereo?: boolean;
    reuseWaveInputs?: boolean;
    lanes?: number;
    outputPath: string;
    overwrite: boolean;
  }): readonly string[] {
    const extension = path.extname(request.outputPath).toLowerCase();
    const webm = extension === '.webm';
    const aacOnly = !request.videoPath && extension === '.m4a';
    const args = [
      request.overwrite ? '-y' : '-n',
      '-hide_banner',
      '-loglevel',
      'info',
      ...(request.videoPath ? ['-i', request.videoPath] : []),
    ];
    // The filter graph still has one branch per clip, in authoring order.
    // Only the reader of the same frozen recording is shared.
    const readers = new Map<string, number>();
    const shareReaders = request.reuseWaveInputs && !request.audioInputs.some(input => input.pcmSkipBytes);
    for (const { sourcePath, pcmSkipBytes, channels } of request.audioInputs) {
      if (shareReaders && readers.has(sourcePath)) continue;
      if (pcmSkipBytes) args.push('-f', 's16le', '-ar', '48000', '-ac', String(channels),
        '-skip_initial_bytes', String(pcmSkipBytes));
      readers.set(sourcePath, readers.size);
      args.push('-i', sourcePath);
    }

    if (request.audioInputs.length === 0 && request.exactStereo && !request.videoPath) {
      return [...args, '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
        '-af', `atrim=end_sample=${request.durationMs * 48}`, '-c:a', 'pcm_s16le', request.outputPath];
    }
    if (request.audioInputs.length === 0) {
      args.push(
        '-map',
        '0:v:0',
        '-c:v',
        'copy',
        '-an',
        ...(webm ? [] : ['-movflags', '+faststart']),
        request.outputPath,
      );
      return args;
    }

    // Formal Project export keeps AAC through the complete timeline. Legacy
    // full-probe mixes stop at the last clip unless that full tail is requested.
    const mixDurationMs = request.preserveSilentTail
      ? request.durationMs
      : request.audioInputs.reduce(
          (latestEndMs, { clip }) => Math.max(latestEndMs, clip.endMs),
          0,
        );
    const durationSamples = mixDurationMs * 48;
    const packed = planMixLanes(request.audioInputs, mixDurationMs);
    // amix can negotiate mono inputs up to stereo before adelay. The bundled
    // FFmpeg needs an explicit delay per negotiated channel (no all= option).
    const mixChannels = request.exactStereo ? 2 : request.audioInputs.reduce(
      (max, input) => Math.max(max, input.channels), 1);
    // A mono first input can make amix fold later stereo sources down to mono.
    // Resolve mixed mono/stereo layouts before delay and lane concatenation.
    const stereo = request.exactStereo || (mixChannels === 2 && request.audioInputs.some(input => input.channels === 1))
      ? ',aformat=sample_rates=48000:channel_layouts=stereo' : '';
    const filters = request.audioInputs.map(({ clip }, index) => {
      const inputIndex = (shareReaders ? readers.get(request.audioInputs[index]!.sourcePath)! : index) + (request.videoPath ? 1 : 0);
      const clipDurationMs = clip.endMs - clip.startMs;
      const span = packed?.spans.get(index);
      const delay = span?.delay ?? clip.startMs;
      // For long delays ffmpeg's millisecond conversion can round down by
      // one sample. The S suffix puts the clip on the exact 48 kHz clock.
      const channelDelays = Array.from(
        { length: mixChannels },
        () => delay >= 10000 ? String(delay * 48) + 'S' : delay,
      ).join('|');
      const padding = span
        ? `apad=whole_len=${span.samples},atrim=end_sample=${span.samples},asetpts=N/SR/TB`
        : `apad=whole_len=${durationSamples}`;
      const place = `adelay=${channelDelays},${padding}[clip_${index}]`;
      const points = clip.gainEnvelope;
      const gainExpression = points && points.length > 1 ? (() => {
        const decimal = (value: number) => Number(value.toFixed(6)).toString();
        const build = (from: number, to: number): string => {
          if (from + 1 >= to) {
            const a = points[from]!, b = points[to]!;
            const start = a.timeMs / 1000, width = (b.timeMs - a.timeMs) / 1000;
            return a.gain === b.gain || width <= 0 ? decimal(a.gain)
              : `(${decimal(a.gain)}+(${decimal(b.gain - a.gain)})*clip((t-${decimal(start)})/${decimal(width)},0,1))`;
          }
          const split = (from + to) >>> 1;
          return `if(lt(t,${decimal(points[split]!.timeMs / 1000)}),${build(from, split)},${build(split, to)})`;
        };
        // Source packet sizes vary (an 8 kHz clip can arrive as one entire
        // short sound). Resolve the same millisecond-clock envelope as preview,
        // not just one gain at the beginning of the decoder packet.
        return `aresample=48000,asetnsamples=n=48:p=0,volume='${clip.volume}*(${build(0, points.length - 1)})':eval=frame`;
      })() : `volume=${clip.volume * (points?.[0]?.gain ?? 1)}`;
      if (clip.sourceEndMs !== undefined || clip.reverse || clip.playbackRate) {
        const rate = clip.playbackRate ?? 1;
        const sampleRate = Math.round(rate * 48000);
        if (sampleRate < 1 || sampleRate > 2_147_483_647) throw new Error('Composition audio rate exceeds the device range.');
        let rateFilter = '';
        if (rate !== 1) {
          if (clip.preservePitch) {
            const chain: string[] = [];
            let remaining = rate;
            while (remaining > 2.0) {
              chain.push('atempo=2.0');
              remaining /= 2.0;
            }
            while (remaining < 0.5) {
              chain.push('atempo=0.5');
              remaining /= 0.5;
            }
            if (Math.abs(remaining - 1) > 1e-6) {
              chain.push(`atempo=${remaining.toFixed(6)}`);
            }
            rateFilter = chain.length > 0 ? `,aresample=48000,${chain.join(',')}` : '';
          } else {
            rateFilter = `,aresample=48000,asetrate=${sampleRate},aresample=48000`;
          }
        }
        const duration = clip.sourceEndMs === undefined ? clipDurationMs * (clip.playbackRate ?? 1)
          : clip.sourceEndMs - clip.sourceOffsetMs;
        return `[${inputIndex}:a:0]atrim=start=${this.seconds(clip.sourceOffsetMs)}:duration=${this.seconds(duration)},asetpts=PTS-STARTPTS`
          + (clip.reverse ? ',areverse,asetpts=PTS-STARTPTS' : '') + rateFilter
          + `,atrim=duration=${this.seconds(clipDurationMs)},${gainExpression},aresample=48000${stereo},${place}`;
      }
      return `[${inputIndex}:a:0]atrim=start=${this.seconds(request.audioInputs[index]!.pcmSkipBytes ? 0 : clip.sourceOffsetMs)}:duration=${this.seconds(clipDurationMs)},asetpts=PTS-STARTPTS,${gainExpression},aresample=48000${stereo},${place}`;
    });
    const mixedInputs = packed ? packed.lanes.map((lane, i) => {
      const sources = lane.map(index => `[clip_${index}]`).join('');
      if (lane.length === 1) return sources;
      filters.push(`${sources}concat=n=${lane.length}:v=0:a=1[lane_${i}]`);
      return `[lane_${i}]`;
    }) : request.audioInputs.map((_, index) => `[clip_${index}]`);
    // At a clear gap all prior lanes are available again. Repacking
    // assigns the same lane order. Keep empty lanes for the exact same
    // floating-point amix normalization and post-mix gain.
    while (request.lanes && mixedInputs.length < request.lanes) {
      const label = '[empty_' + mixedInputs.length + ']';
      const layout = request.audioInputs[0]!.channels === 1 ? 'mono' : 'stereo';
      filters.push(`anullsrc=r=48000:cl=${layout},atrim=end_sample=${durationSamples},asetpts=N/SR/TB${label}`);
      mixedInputs.push(label);
    }
    // The bundled FFmpeg predates amix's normalize option. Keep every input
    // alive through the selected mix end, then restore the linear sum after
    // amix's default N-way average.
    // adelay already supplies exact silence as samples. A short final
    // packet can leave amix timestamps invalid for AAC/MP4 despite correct
    // PCM. Rebase timed outputs on the contiguous mixed sample clock.
    const sampleClock = request.videoPath || aacOnly ? ',asetpts=N/SR/TB' : '';
    // Non-48 kHz inputs resampled after millisecond atrim can overshoot by 1-2
    // trailing samples; apad only pads short streams, so bound WAV mixes on
    // the exact 48 kHz sample clock shared with frame observation verification.
    const exactWavSamples = !request.videoPath && !aacOnly;
    filters.push(
      `${mixedInputs.join('')}amix=inputs=${mixedInputs.length}:duration=longest:dropout_transition=0,volume=${mixedInputs.length}${exactWavSamples ? `,atrim=end_sample=${durationSamples}` : ''}${sampleClock}[mixed]`,
    );
    args.push(
      '-filter_complex',
      filters.join(';'),
      ...(request.videoPath ? ['-map', '0:v:0', '-c:v', 'copy'] : []),
      '-map',
      '[mixed]',
      '-c:a',
      aacOnly ? 'aac' : request.videoPath ? (webm ? 'libopus' : 'aac') : 'pcm_s16le',
      ...(request.exactStereo ? ['-ar', '48000', '-ac', '2'] : []),
      ...(request.videoPath || aacOnly ? ['-b:a', '192k', ...(webm ? [] : ['-movflags', '+faststart'])] : []),
      request.outputPath,
    );
    return args;
  }

  private seconds(milliseconds: number): string {
    return (milliseconds / 1_000).toFixed(3).replace(/\.?0+$/u, '');
  }

  private async inspectFrameSequence(framesDirectory: string): Promise<number> {
    let entries;
    try {
      entries = await readdir(framesDirectory, { withFileTypes: true });
    } catch (error) {
      throw new FFmpegAdapterError(
        'FRAME_SEQUENCE_INVALID',
        '找不到待编码的 PNG 帧目录。',
        { executable: this.ffmpegPath, args: [], cause: error },
      );
    }
    const indices = entries
      .filter((entry) => entry.isFile() && FRAME_FILE_PATTERN.test(entry.name))
      .map((entry) => Number(FRAME_FILE_PATTERN.exec(entry.name)?.[1]))
      .sort((left, right) => left - right);
    if (indices.length === 0) {
      throw new FFmpegAdapterError(
        'FRAME_SEQUENCE_INVALID',
        '帧目录中没有可编码的 PNG 文件。',
        { executable: this.ffmpegPath, args: [] },
      );
    }
    for (let index = 0; index < indices.length; index += 1) {
      if (indices[index] !== index) {
        throw new FFmpegAdapterError(
          'FRAME_SEQUENCE_INVALID',
          `PNG 帧序列不连续，缺少 ${formatFrameFileName(index)}。`,
          { executable: this.ffmpegPath, args: [] },
        );
      }
    }
    return indices.length;
  }

  private async assertReadableInput(
    inputPath: string,
    inputKind: 'video' | 'audio',
  ): Promise<void> {
    try {
      const inputStats = await stat(inputPath);
      if (!inputStats.isFile()) throw new Error('not a file');
      await access(inputPath, constants.R_OK);
    } catch (error) {
      const isAudio = inputKind === 'audio';
      throw new FFmpegAdapterError(
        isAudio ? 'AUDIO_INPUT_INVALID' : 'VIDEO_INPUT_INVALID',
        `${isAudio ? '音频' : '视频'}文件不存在或无法读取：${path.basename(inputPath)}。`,
        { executable: this.ffmpegPath, args: [], cause: error },
      );
    }
  }

  private async assertOutputWritable(outputPath: string): Promise<void> {
    const outputDirectory = path.dirname(outputPath);
    try {
      const directoryStats = await stat(outputDirectory);
      if (!directoryStats.isDirectory()) throw new Error('not a directory');
      await access(outputDirectory, constants.W_OK);
    } catch (error) {
      throw new FFmpegAdapterError(
        'OUTPUT_NOT_WRITABLE',
        '视频输出目录不存在或不可写。',
        { executable: this.ffmpegPath, args: [], cause: error },
      );
    }
  }

  private async assertOverwriteAllowed(
    outputPath: string,
    overwrite: boolean,
  ): Promise<void> {
    if (overwrite) return;
    if (await this.pathExists(outputPath)) {
      throw new FFmpegAdapterError(
        'OUTPUT_ALREADY_EXISTS',
        '视频输出文件已存在，请选择其他路径或允许覆盖。',
        { executable: this.ffmpegPath, args: [] },
      );
    }
  }

  private async commitTemporaryOutput(
    temporaryOutputPath: string,
    outputPath: string,
    overwrite: boolean,
    args: readonly string[],
    result: ProcessResult,
  ): Promise<void> {
    await this.assertOverwriteAllowed(outputPath, overwrite);
    try {
      await rename(temporaryOutputPath, outputPath);
    } catch (error) {
      throw new FFmpegAdapterError(
        'OUTPUT_NOT_WRITABLE',
        '视频已编码，但无法提交到目标输出文件。',
        {
          executable: this.ffmpegPath,
          args,
          exitCode: result.code,
          signal: result.signal,
          stderr: technicalTail(result.stderr),
          cause: error,
        },
      );
    }
  }

  private async pathExists(filePath: string): Promise<boolean> {
    try {
      await stat(filePath);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw new FFmpegAdapterError(
        'OUTPUT_NOT_WRITABLE',
        '无法检查视频输出文件状态。',
        { executable: this.ffmpegPath, args: [], cause: error },
      );
    }
  }

  private async cleanupTemporaryOutput(
    temporaryOutputPath: string,
    originalError: unknown,
  ): Promise<void> {
    try {
      await rm(temporaryOutputPath, { force: true });
    } catch (cleanupError) {
      if (originalError instanceof FFmpegAdapterError) {
        originalError.diagnostics.cleanupError = cleanupError;
        originalError.message = `${originalError.message} 同时无法清理本 Job 的临时媒体文件，请关闭占用该文件的程序后重试。`;
      }
    }
  }

  private async runProcess(
    executable: string,
    args: readonly string[],
    options?: ProcessRunOptions,
  ): Promise<ProcessResult> {
    try {
      return await this.runner.run(executable, args, options);
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (this.packaged) {
        throw new FFmpegAdapterError(
          nodeError.code === 'ENOENT' ? 'EXECUTABLE_NOT_FOUND' : 'PROCESS_FAILED',
          `无法启动随包工具 ${path.basename(executable)}，请使用完整安装包修复 Panda Stage 后重试。`,
          { executable, args, cause: error },
        );
      }
      if (nodeError.code === 'ENOENT') {
        throw new FFmpegAdapterError(
          'EXECUTABLE_NOT_FOUND',
          `找不到媒体工具：${path.basename(executable)}。请运行 pnpm install，或检查 PANDA_STAGE_FFMPEG_PATH / PANDA_STAGE_FFPROBE_PATH。`,
          { executable, args, cause: error },
        );
      }
      throw new FFmpegAdapterError(
        'PROCESS_FAILED',
        '无法启动媒体工具进程，请检查可执行文件是否存在且可运行。',
        { executable, args, cause: error },
      );
    }
  }

  private mapMuxFailure(
    args: readonly string[],
    result: ProcessResult,
    audioPath: string,
  ): FFmpegAdapterError {
    const stderr = technicalTail(result.stderr);
    if (/unknown encoder ['"]?aac/iu.test(stderr)) {
      return new FFmpegAdapterError(
        'ENCODER_UNAVAILABLE',
        '当前 FFmpeg 不包含 AAC 编码器，无法合成带声音的视频。',
        {
          executable: this.ffmpegPath,
          args,
          exitCode: result.code,
          signal: result.signal,
          stderr,
        },
      );
    }
    if (
      /invalid data found|error while decoding|could not find codec parameters|invalid.*audio|failed to open codec/iu.test(
        stderr,
      )
    ) {
      return new FFmpegAdapterError(
        'AUDIO_INPUT_INVALID',
        `无法解码音频文件：${path.basename(audioPath)}。`,
        {
          executable: this.ffmpegPath,
          args,
          exitCode: result.code,
          signal: result.signal,
          stderr,
        },
      );
    }
    if (/permission denied|access is denied/iu.test(stderr)) {
      return new FFmpegAdapterError(
        'OUTPUT_NOT_WRITABLE',
        'FFmpeg 无法写入含声视频输出文件。',
        {
          executable: this.ffmpegPath,
          args,
          exitCode: result.code,
          signal: result.signal,
          stderr,
        },
      );
    }
    return new FFmpegAdapterError(
      'PROCESS_FAILED',
      `音视频合成失败（FFmpeg 退出码 ${result.code ?? 'unknown'}）。`,
      {
        executable: this.ffmpegPath,
        args,
        exitCode: result.code,
        signal: result.signal,
        stderr,
      },
    );
  }

  private mapAudioMixFailure(
    args: readonly string[],
    result: ProcessResult,
    audioInputs: Array<{
      clip: MuxAudioMixRequest['audioMixPlan']['clips'][number];
      sourcePath: string;
      channels: number;
    }>,
  ): FFmpegAdapterError {
    const stderr = technicalTail(result.stderr);
    if (/unknown encoder ['"]?aac/iu.test(stderr)) {
      return new FFmpegAdapterError(
        'ENCODER_UNAVAILABLE',
        '当前 FFmpeg 不包含 AAC 编码器，无法合成带声音的视频。',
        {
          executable: this.ffmpegPath,
          args,
          exitCode: result.code,
          signal: result.signal,
          stderr,
        },
      );
    }
    if (
      /invalid data found|error while decoding|could not find codec parameters|invalid.*audio|failed to open codec/iu.test(
        stderr,
      )
    ) {
      const failingInput = audioInputs.find(({ sourcePath }) =>
        stderr.includes(sourcePath),
      );
      const clipIdentity = failingInput
        ? `音频片段 ${failingInput.clip.clipId}`
        : `${audioInputs.length} 条参与混合的音频`;
      return new FFmpegAdapterError(
        'AUDIO_INPUT_INVALID',
        `无法解码${clipIdentity}，请检查来源素材后重试。`,
        {
          executable: this.ffmpegPath,
          args,
          exitCode: result.code,
          signal: result.signal,
          stderr,
        },
      );
    }
    if (/permission denied|access is denied/iu.test(stderr)) {
      return new FFmpegAdapterError(
        'OUTPUT_NOT_WRITABLE',
        'FFmpeg 无法写入含声视频输出文件。',
        {
          executable: this.ffmpegPath,
          args,
          exitCode: result.code,
          signal: result.signal,
          stderr,
        },
      );
    }
    return new FFmpegAdapterError(
      'PROCESS_FAILED',
      `多轨音频混合失败（FFmpeg 退出码 ${result.code ?? 'unknown'}）。`,
      {
        executable: this.ffmpegPath,
        args,
        exitCode: result.code,
        signal: result.signal,
        stderr,
      },
    );
  }

  private mapEncodeFailure(
    args: readonly string[],
    result: ProcessResult,
  ): FFmpegAdapterError {
    const stderr = technicalTail(result.stderr);
    if (/unknown encoder ['"]?libx264/iu.test(stderr)) {
      return new FFmpegAdapterError(
        'ENCODER_UNAVAILABLE',
        '当前 FFmpeg 不包含 libx264，无法生成符合要求的 H.264 视频。',
        {
          executable: this.ffmpegPath,
          args,
          exitCode: result.code,
          signal: result.signal,
          stderr,
        },
      );
    }
    if (/no such file|could find no file/iu.test(stderr)) {
      return new FFmpegAdapterError(
        'FRAME_SEQUENCE_INVALID',
        'FFmpeg 读取帧序列时发现文件缺失。',
        {
          executable: this.ffmpegPath,
          args,
          exitCode: result.code,
          signal: result.signal,
          stderr,
        },
      );
    }
    if (/permission denied|access is denied/iu.test(stderr)) {
      return new FFmpegAdapterError(
        'OUTPUT_NOT_WRITABLE',
        'FFmpeg 无法写入视频输出文件。',
        {
          executable: this.ffmpegPath,
          args,
          exitCode: result.code,
          signal: result.signal,
          stderr,
        },
      );
    }
    return new FFmpegAdapterError(
      'PROCESS_FAILED',
      `视频编码失败（FFmpeg 退出码 ${result.code ?? 'unknown'}）。`,
      {
        executable: this.ffmpegPath,
        args,
        exitCode: result.code,
        signal: result.signal,
        stderr,
      },
    );
  }

  private cancelledError(
    executable: string,
    args: readonly string[],
    exitCode: number | null,
    signal: NodeJS.Signals | null,
    stderr = '',
  ): FFmpegAdapterError {
    return new FFmpegAdapterError(
      'PROCESS_CANCELLED',
      '视频编码已取消。',
      {
        executable,
        args,
        exitCode,
        signal,
        stderr: technicalTail(stderr),
      },
    );
  }
}
