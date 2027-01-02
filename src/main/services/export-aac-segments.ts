import { createHash } from 'node:crypto';
import { mkdtemp, open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { buildFaststartAudioM4a, parseMp4AudioFile, type Mp4AudioTrackInput } from './mp4-muxer';

const packet = 1024;
const groups = 4;

/** Only split the final 48 kHz mix, never individual clips. Leave three
 * silent AAC blocks on either side of every transform/priming boundary. */
export function planSilentAacCuts(pcm: Float32Array, channels: number, count = groups) {
  return planCuts(pcm, channels, count, 0);
}

// For an already mixed continuous bed, use only low-level sections on
// *both* channels. The encoder also receives real samples beyond each cut.
export function planQuietAacCuts(pcm: Float32Array, channels: number) {
  // 24 seconds is exactly 1,125 AAC packets. Anchor long mixes to the
  // start so extending the tail doesn't move unrelated voice boundaries.
  const span = 1125 * packet;
  const count = Math.round(pcm.length / channels / span);
  // Anchor shorter formal episodes too. Four equal fractions move every
  // boundary on a one-frame extension and waste all three unaffected inputs.
  const smallSpan = 15 * 48_000;
  const fine = count > groups ? planCuts(pcm, channels, count, 0.04, span)
    : pcm.length / channels >= 60 * 48_000
      ? planCuts(pcm, channels, Math.round(pcm.length / channels / smallSpan), 0.04, smallSpan)
      : undefined;
  return fine ?? planCuts(pcm, channels, groups, 0.04);
}

function planCuts(pcm: Float32Array, channels: number, count: number, peak: number, span = pcm.length / channels / count) {
  const frames = pcm.length / channels;
  if (![1, 2].includes(channels) || !Number.isSafeInteger(frames) || count < 2 || (!peak && count > groups)) return;
  const cuts = [0];
  for (let i = 1; i < count; i++) {
    const center = Math.round(i * span / packet) * packet;
    let cut: number | undefined;
    // Prefer silence independently at each seam so a new sound near one
    // boundary cannot change the encoder input at the other boundaries.
    for (const limit of peak ? [0, peak] : [0]) {
      for (let offset = 0; cut === undefined && offset < span / 4; offset += packet) {
        for (const at of [center - offset, center + offset]) {
          if (at < 3 * packet || at + 3 * packet > frames) continue;
          const around = pcm.subarray((at - 3 * packet) * channels, (at + 3 * packet) * channels);
          if (around.every(value => Math.abs(value) <= limit)) { cut = at; break; }
        }
      }
      if (cut !== undefined) break;
    }
    // Merge only the neighbours of a newly loud section on the fixed
    // grid. The original four-way split still needs all three seams.
    if (cut !== undefined) cuts.push(cut);
    else if (!peak || frames < 60 * 48_000) return;
  }
  if (cuts.length > 1) return [...cuts, frames];
}

/** Divide the *mix* only between complete clips. No recording, fade or
 * overlapping sound may cross the cut. Leave room for resampling tails,
 * as in planMixLanes. Keep the usual graph if jobs cannot be balanced. */
export function planMixWindows(inputs: readonly { clip: { startMs: number; endMs: number } }[], durationMs: number) {
  if (inputs.length < groups * 8) return;
  const clips = inputs.map(input => input.clip).sort((a, b) => a.startMs - b.startMs);
  const boundaries: number[] = [];
  let latest = 0;
  for (const [i, clip] of clips.entries()) {
    if (i && latest + 2 <= clip.startMs) boundaries.push(i);
    latest = Math.max(latest, clip.endMs);
  }
  const span = clips.length / groups;
  const times = [0];
  for (let i = 1; i < groups; i++) {
    const target = i * span;
    const next = boundaries.reduce((best, n) => Math.abs(n - target) < Math.abs(best - target) ? n : best, 0);
    if (Math.abs(next - target) > span / 4) return;
    times.push(clips[next]!.startMs);
  }
  return [...times, durationMs];
}

type PcmWindow = { startMs: number; endMs: number; args: readonly string[] };

async function mixSeparateWindows(windows: PcmWindow[], root: string, total: number, channels: number,
  signal: AbortSignal, run: (args: string[]) => Promise<boolean>) {
  const buffer = Buffer.alloc(total);
  const jobs = await Promise.allSettled(windows.map(async ({ startMs, endMs, args }, i) => {
    const file = path.join(root, i + '.f32');
    const script = file + '.filters';
    const filters = args.indexOf('-filter_complex');
    if (filters < 0 || args.indexOf('-c:a') <= filters) return false;
    await writeFile(script, args[filters + 1]!, { flag: 'wx', signal });
    if (!await run([...args.slice(0, filters), '-loglevel', 'error', '-filter_complex_threads', '1',
      '-filter_complex_script', script, '-map', '[mixed]', '-c:a', 'pcm_f32le', '-f', 'f32le', file])) return false;
    signal.throwIfAborted();
    const offset = startMs * 48 * channels * 4;
    const length = (endMs - startMs) * 48 * channels * 4;
    const handle = await open(file, 'r');
    try {
      return (await handle.stat()).size === length && (await handle.read(buffer, offset, length, 0)).bytesRead === length;
    } finally {
      await handle.close();
      // Keep the temporary PCM budget at one soundtrack. The closed
      // windows must be gone before writing their combined sample buffer.
      await rm(file, { force: true });
    }
  }));
  signal.throwIfAborted();
  if (jobs.every(job => job.status === 'fulfilled' && job.value)) return buffer;
}

export interface SoundtrackTiming {
  isPreview?: boolean;
  parallel: boolean;
  canStartEncoders?: () => boolean;
  waitForTurn?: (signal: AbortSignal) => Promise<void>;
  intervals: Record<string, number>;
}

export interface FastAacSegmentEncoder {
  readonly encoderId: string;
  encode(pcm: Float32Array, channels: 2, signal: AbortSignal): Promise<Mp4AudioTrackInput | null>;
}

export interface PersistentAacSegmentStore {
  get(key: string, isPreview?: boolean): Promise<Buffer | undefined>;
  set(key: string, bytes: Buffer): Promise<void>;
  setMany?(entries: readonly { key: string; bytes: Buffer }[], isPreview?: boolean): Promise<void>;
}

function stripFaststartFlags(codecArgs: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < codecArgs.length; i++) {
    if (codecArgs[i] === '-movflags' && i + 1 < codecArgs.length) {
      i++;
      continue;
    }
    out.push(codecArgs[i]!);
  }
  return out;
}

function validateSegmentTrack(
  bytes: Buffer,
  channels: number,
  length: number,
  allowedEditMediaTimes: readonly number[],
) {
  const track = parseMp4AudioFile(bytes);
  const config = track.audioSpecificConfig;
  if (config.length < 2) return;
  const objectType = config[0]! >>> 3;
  const rateIndex = ((config[0]! & 7) << 1) | (config[1]! >>> 7);
  const channelConfig = (config[1]! >>> 3) & 15;
  if (
    track.sampleRate !== 48000 ||
    track.timescale !== 48000 ||
    !allowedEditMediaTimes.includes(track.editMediaTime) ||
    objectType !== 2 ||
    rateIndex !== 3 ||
    channelConfig !== channels
  ) {
    return;
  }
  const primingPackets = Math.round(track.editMediaTime / packet);
  if (
    track.durationTs !== length + track.editMediaTime ||
    track.samples.length !== Math.ceil(length / packet) + primingPackets ||
    track.samples.some((sample, i) =>
      sample.duration !== (i === track.samples.length - 1 ? length % packet || packet : packet),
    )
  ) {
    return;
  }
  return { track, primingPackets };
}

/** Preserve the canonical FFmpeg graph and bitrate. The bounded float file
 * is private to this invocation. No seam or sample clock is guessed. */
export async function trySegmentedSoundtrack(args: readonly string[], durationMs: number, channels: number,
  signal: AbortSignal, intervals: Record<string, number>, run: (args: string[], stdin?: Buffer) => Promise<boolean>,
  canStartEncoders?: () => boolean, windows?: () => PcmWindow[] | undefined, preparedPcm?: Buffer,
  reuse?: {
    encoder?: string;
    segments: { get(key: string): Buffer | undefined; set(key: string, bytes: Buffer, size: number): void };
    persistent?: PersistentAacSegmentStore;
    isPreview?: boolean;
    parallel: boolean;
  },
  fastEncode?: FastAacSegmentEncoder,
  waitForTurn?: SoundtrackTiming['waitForTurn']) {
  const frames = durationMs * 48;
  const expectedBytes = frames * channels * 4;
  const codec = args.indexOf('-c:a');
  if (durationMs < 60_000 || expectedBytes > 256 * 1024 * 1024 || ![1, 2].includes(channels) ||
      codec < 0 || args[codec + 1] !== 'aac') return;
  const output = args.at(-1)!;
  const root = await mkdtemp(path.join(path.dirname(output), 'aac-'));
  try {
    const pcm = path.join(root, 'mix.f32');
    const started = performance.now();
    const parts = windows?.();
    let buffer: Buffer;
    if (preparedPcm) {
      if (preparedPcm.length !== expectedBytes) return;
      buffer = preparedPcm;
    } else if (parts) {
      const combined = await mixSeparateWindows(parts, root, expectedBytes, channels, signal, (cmd) => run(cmd));
      if (!combined) return;
      buffer = combined;
      await writeFile(pcm, buffer, { flag: 'wx', signal });
      intervals.audioPcmWindowsMs = Math.round(performance.now() - started);
    } else {
      if (!await run([...args.slice(0, codec), '-c:a', 'pcm_f32le', '-f', 'f32le', pcm])) return;
      if ((await stat(pcm)).size !== expectedBytes) return;
      buffer = await readFile(pcm, { signal });
    }
    if (buffer.length !== expectedBytes) return;
    const samplesIn = new Float32Array(buffer.buffer, buffer.byteOffset, frames * channels);
    const cuts = (reuse || fastEncode) && preparedPcm
      ? planQuietAacCuts(samplesIn, channels)
      : planSilentAacCuts(samplesIn, channels);
    const ready = performance.now();
    intervals.audioPcmMixMs = Math.round(ready - started);
    if (!cuts) return;
    const takeTurn = async () => {
      if (canStartEncoders?.() !== false) return true;
      if (!waitForTurn) return false;
      await waitForTurn(signal);
      signal.throwIfAborted();
      return true;
    };
    if (!await takeTurn()) return;

    // Feed the same surround to both encoders. Priming and context are
    // discarded as whole AUs, never cross-faded or encoded a second time.
    const overlap = (at: number) => at === 0 || at === frames ||
      samplesIn.subarray((at - 3 * packet) * channels, (at + 3 * packet) * channels).every(v => v === 0)
      ? 0 : 12 * packet;

    const rawCodecArgs = args.slice(codec, -1);
    const segmentCodecArgs = stripFaststartFlags(rawCodecArgs);
    const canPipeStdin = Boolean(preparedPcm) && run.length >= 2;

    const runEncodingPass = async (useFast: boolean) => {
      let reusedCount = 0;
      let encodedCount = 0;
      const encoderKey = useFast && fastEncode ? fastEncode.encoderId : reuse?.encoder;
      const allowedEditMedia = useFast ? [0, packet] : [packet];

      const encode = async (end: number, index: number) => {
        signal.throwIfAborted();
        const start = cuts[index]!;
        const from = start - overlap(start);
        const to = end + overlap(end);
        const length = to - from;
        const input = buffer.subarray(from * channels * 4, to * channels * 4);
        const key = encoderKey
          ? createHash('sha256')
              .update(JSON.stringify([encoderKey, channels, 48000, segmentCodecArgs]))
              .update(input)
              .digest('hex')
          : undefined;
        let bytes: Buffer | undefined;
        let validated: ReturnType<typeof validateSegmentTrack> | undefined;
        let fromCache = false;
        if (key && reuse) {
          const ramHit = reuse.segments.get(key);
          if (ramHit) {
            const check = validateSegmentTrack(ramHit, channels, length, allowedEditMedia);
            if (check) {
              bytes = ramHit;
              validated = check;
              fromCache = true;
            }
          }
          if (!bytes && reuse.persistent) {
            const diskHit = await reuse.persistent.get(key, reuse.isPreview).catch(() => undefined);
            if (diskHit) {
              const check = validateSegmentTrack(diskHit, channels, length, allowedEditMedia);
              if (check) {
                bytes = diskHit;
                validated = check;
                fromCache = true;
              }
            }
          }
        }
        if (!bytes) {
          if (useFast && fastEncode && channels === 2) {
            const aligned = input.byteOffset % 4 === 0
              ? new Float32Array(input.buffer, input.byteOffset, length * 2)
              : new Float32Array(
                  input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength),
                );
            const encodedTrack = await fastEncode.encode(aligned, 2, signal);
            if (!encodedTrack || encodedTrack.samples.length === 0) return;
            const priming = Math.round((encodedTrack.editMediaTime ?? 0) / packet);
            const expectedCount = Math.ceil(length / packet) + priming;
            const rem = length % packet;
            const normalizedSamples = encodedTrack.samples.length === expectedCount && rem > 0
              ? encodedTrack.samples.map((s, idx) =>
                  idx === encodedTrack.samples.length - 1 ? { ...s, duration: rem } : s,
                )
              : encodedTrack.samples;
            bytes = Buffer.from(buildFaststartAudioM4a({ ...encodedTrack, samples: normalizedSamples }));
          } else {
            const file = path.join(root, index + '.m4a');
            if (canPipeStdin) {
              if (!await run(
                [
                  '-n', '-v', 'error', '-f', 'f32le', '-ar', '48000', '-ac', String(channels),
                  '-i', 'pipe:0',
                  '-af', 'atrim=end_sample=' + length + ',asetpts=PTS-STARTPTS', '-threads:a', '1',
                  ...segmentCodecArgs, file,
                ],
                input,
              )) return;
            } else {
              const source = preparedPcm ? file + '.f32' : pcm;
              if (preparedPcm) await writeFile(source, input, { flag: 'wx', signal });
              if (!await run([
                '-n', '-v', 'error', '-f', 'f32le', '-ar', '48000', '-ac', String(channels),
                '-skip_initial_bytes', String(preparedPcm ? 0 : from * channels * 4), '-i', source,
                // Keep the input's integer 48 kHz clock. N/SR/TB rounds the
                // 3,003rd boundary down a sample on long, continuous sections.
                '-af', 'atrim=end_sample=' + length + ',asetpts=PTS-STARTPTS', '-threads:a', '1',
                ...segmentCodecArgs, file,
              ])) return;
            }
            bytes = await readFile(file, { signal });
          }
          validated = validateSegmentTrack(bytes, channels, length, allowedEditMedia);
          if (!validated) return;
          encodedCount++;
        } else {
          reusedCount++;
        }
        if (!validated) return;
        const { track, primingPackets } = validated;
        return {
          bytes,
          track,
          key,
          fromCache,
          skip: index ? primingPackets + (start - from) / packet : 0,
          tail: (to - end) / packet,
        };
      };

      const tracks: NonNullable<Awaited<ReturnType<typeof encode>>>[] = [];
      const lanes = useFast || (reuse && !reuse.parallel) ? 1 : groups;
      let next = 0;
      let stoppedByForeground = false;
      const runLane = async () => {
        while (next < cuts.length - 1) {
          const i = next++;
          signal.throwIfAborted();
          if (i >= lanes && !await takeTurn()) {
            stoppedByForeground = true;
            next = cuts.length;
            return false;
          }
          const track = await encode(cuts[i + 1]!, i).catch((error) => {
            if (signal.aborted) throw error;
            return undefined;
          });
          if (!track) {
            next = cuts.length;
            return false;
          }
          tracks[i] = track;
        }
        return true;
      };
      const jobs = await Promise.allSettled(Array.from({ length: lanes }, runLane));
      signal.throwIfAborted();
      if (stoppedByForeground) return { abortedByForeground: true as const };
      if (jobs.some(job => job.status !== 'fulfilled' || !job.value)) return;
      const first = tracks[0]!.track;
      if (tracks.some(({ track }) => track.channels !== first.channels ||
          track.editMediaTime !== first.editMediaTime ||
          !Buffer.from(first.audioSpecificConfig).equals(track.audioSpecificConfig))) return;
      return { abortedByForeground: false as const, tracks, first, reusedCount, encodedCount };
    };

    const fastResult = fastEncode && channels === 2 ? await runEncodingPass(true) : undefined;
    if (fastResult?.abortedByForeground) return;
    if (!fastResult && fastEncode && channels === 2 && !await takeTurn()) return;
    const result = fastResult ?? await runEncodingPass(false);
    if (!result || result.abortedByForeground) return;

    const { tracks, first, reusedCount, encodedCount } = result;
    const encoded = performance.now();
    intervals.aacSegmentEncodeMs = Math.round(encoded - ready);
    intervals.audioReusedSegments = reusedCount;
    intervals.audioEncodedSegments = encodedCount;
    // Timeline ranges exclude priming/context. Record the actual accepted pass.
    for (const [index, track] of tracks.entries()) {
      if (track.fromCache) continue;
      intervals['aacRebuiltStartSample' + index] = cuts[index]!;
      intervals['aacRebuiltEndSample' + index] = cuts[index + 1]!;
    }

    // Keep exact priming header (0 for MediaFoundation WebCodecs, 1 for FFmpeg) and final partial AU.
    const samples = tracks.flatMap(({ bytes, track, skip, tail }) =>
      track.samples.slice(skip, track.samples.length - tail).map(sample => ({
        data: bytes.subarray(sample.offset, sample.offset + sample.size), duration: sample.duration,
      })));
    const joined = buildFaststartAudioM4a({ ...first, samples });
    const pending: Array<{ key: string; bytes: Buffer }> = [];
    for (const { key, bytes, fromCache } of tracks) {
      if (!key) continue;
      reuse?.segments.set(key, bytes, bytes.length);
      if (!fromCache && reuse?.persistent) {
        pending.push({ key, bytes });
      }
    }
    if (pending.length && reuse?.persistent) {
      const store = reuse.persistent;
      if (store.setMany) await store.setMany(pending, reuse.isPreview).catch(() => undefined);
      else for (const { key, bytes } of pending) await store.set(key, bytes).catch(() => undefined);
    }
    intervals.aacSegmentJoinMs = Math.round(performance.now() - encoded);
    return joined;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
