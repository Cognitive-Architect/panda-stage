import { createHash } from 'node:crypto';
import { mkdtemp, open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { buildFaststartAudioM4a, parseMp4AudioFile } from './mp4-muxer';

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
  const fine = count > groups ? planCuts(pcm, channels, count, 0.04, span) : undefined;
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
    else if (count <= groups) return;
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
  parallel: boolean;
  canStartEncoders?: () => boolean;
  intervals: Record<string, number>;
}

/** Preserve the canonical FFmpeg graph and bitrate. The bounded float file
 * is private to this invocation. No seam or sample clock is guessed. */
export async function trySegmentedSoundtrack(args: readonly string[], durationMs: number, channels: number,
  signal: AbortSignal, intervals: Record<string, number>, run: (args: string[]) => Promise<boolean>,
  canStartEncoders?: () => boolean, windows?: () => PcmWindow[] | undefined, preparedPcm?: Buffer,
  reuse?: {
    encoder: string;
    segments: { get(key: string): Buffer | undefined; set(key: string, bytes: Buffer, size: number): void };
    parallel: boolean;
  }) {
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
      const combined = await mixSeparateWindows(parts, root, expectedBytes, channels, signal, run);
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
    const cuts = reuse && preparedPcm ? planQuietAacCuts(samplesIn, channels) : planSilentAacCuts(samplesIn, channels);
    const ready = performance.now();
    intervals.audioPcmMixMs = Math.round(ready - started);
    if (!cuts || canStartEncoders?.() === false) return;

    // Feed the same surround to both encoders. Priming and context are
    // discarded as whole AUs, never cross-faded or encoded a second time.
    const overlap = (at: number) => at === 0 || at === frames ||
      samplesIn.subarray((at - 3 * packet) * channels, (at + 3 * packet) * channels).every(v => v === 0)
      ? 0 : 12 * packet;
    const encode = async (end: number, index: number) => {
      signal.throwIfAborted();
      const start = cuts[index]!;
      const from = start - overlap(start);
      const to = end + overlap(end);
      const length = to - from;
      const input = buffer.subarray(from * channels * 4, to * channels * 4);
      const key = reuse && createHash('sha256')
        .update(JSON.stringify([reuse.encoder, channels, args.slice(codec, -1)]))
        .update(input).digest('hex');
      let bytes = key && reuse ? reuse.segments.get(key) : undefined;
      if (!bytes) {
        const file = path.join(root, index + '.m4a');
        // A warm retake only writes the missing PCM including both handles.
        const source = preparedPcm ? file + '.f32' : pcm;
        if (preparedPcm) await writeFile(source, input, { flag: 'wx', signal });
        if (!await run(['-n', '-v', 'error', '-f', 'f32le', '-ar', '48000', '-ac', String(channels),
          '-skip_initial_bytes', String(preparedPcm ? 0 : from * channels * 4), '-i', source,
          // Keep the input's integer 48 kHz clock. N/SR/TB rounds the
          // 3,003rd boundary down a sample on long, continuous sections.
          '-af', 'atrim=end_sample=' + length + ',asetpts=PTS-STARTPTS', '-threads:a', '1',
          ...args.slice(codec, -1), file])) return;
        bytes = await readFile(file, { signal });
      }
      const track = parseMp4AudioFile(bytes);
      // MP4's sample entry may say 2 for mono. The AAC-LC config carries
      // the actual channel layout and 48 kHz frequency index (3).
      const config = track.audioSpecificConfig;
      if (config.length < 2) return;
      const objectType = config[0]! >>> 3;
      const rateIndex = ((config[0]! & 7) << 1) | (config[1]! >>> 7);
      const channelConfig = (config[1]! >>> 3) & 15;
      if (track.sampleRate !== 48000 || track.timescale !== 48000 || track.editMediaTime !== packet ||
          objectType !== 2 || rateIndex !== 3 || channelConfig !== channels ||
          track.durationTs !== length + packet || track.samples.length !== Math.ceil(length / packet) + 1 ||
          track.samples.some((sample, i) => sample.duration !== (i === track.samples.length - 1
            ? length % packet || packet : packet))) return;
      return { bytes, track, key, skip: index ? 1 + (start - from) / packet : 0, tail: (to - end) / packet };
    };
    // Cache hits should not make two misses on opposite sides of a
    // group boundary wait for each other. Keep the same process limit.
    const tracks: NonNullable<Awaited<ReturnType<typeof encode>>>[] = [];
    const lanes = reuse && !reuse.parallel ? 1 : groups;
    let next = 0;
    const runLane = async () => {
      while (next < cuts.length - 1) {
        const i = next++;
        signal.throwIfAborted();
        const track = i >= lanes && canStartEncoders?.() === false
          ? undefined : await encode(cuts[i + 1]!, i).catch(() => undefined);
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
    if (jobs.some(job => job.status !== 'fulfilled' || !job.value)) return;
    const encoded = performance.now();
    intervals.aacSegmentEncodeMs = Math.round(encoded - ready);
    const first = tracks[0]!.track;
    if (tracks.some(({ track }) => track.channels !== first.channels ||
        !Buffer.from(first.audioSpecificConfig).equals(track.audioSpecificConfig))) return;
    // Keep exactly one priming packet and the final partial access unit.
    const samples = tracks.flatMap(({ bytes, track, skip, tail }) =>
      track.samples.slice(skip, track.samples.length - tail).map(sample => ({
        data: bytes.subarray(sample.offset, sample.offset + sample.size), duration: sample.duration,
      })));
    const joined = buildFaststartAudioM4a({ ...first, samples });
    for (const { key, bytes } of tracks) if (key) reuse?.segments.set(key, bytes, bytes.length);
    intervals.aacSegmentJoinMs = Math.round(performance.now() - encoded);
    return joined;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
