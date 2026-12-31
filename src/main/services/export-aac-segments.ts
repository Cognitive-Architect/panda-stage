import { mkdtemp, open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { buildFaststartAudioM4a, parseMp4AudioFile } from './mp4-muxer';

const packet = 1024;
const groups = 4;

/** Only split the final 48 kHz mix, never individual clips. Leave three
 * silent AAC blocks on either side of every transform/priming boundary. */
export function planSilentAacCuts(pcm: Float32Array, channels: number, count = groups) {
  const frames = pcm.length / channels;
  if (![1, 2].includes(channels) || !Number.isSafeInteger(frames) || count < 2 || count > groups) return;
  const cuts = [0];
  const span = frames / count;
  for (let i = 1; i < count; i++) {
    const center = Math.round(i * span / packet) * packet;
    let cut: number | undefined;
    // Bound work per encoder. With no balanced silent split the normal
    // full-track encode is preferable to splicing through a sound.
    for (let offset = 0; cut === undefined && offset < span / 4; offset += packet) {
      for (const at of [center - offset, center + offset]) {
        if (at < 3 * packet || at + 3 * packet > frames) continue;
        const around = pcm.subarray((at - 3 * packet) * channels, (at + 3 * packet) * channels);
        if (around.every(value => value === 0)) { cut = at; break; }
      }
    }
    if (cut === undefined) return;
    cuts.push(cut);
  }
  return [...cuts, frames];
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
  canStartEncoders?: () => boolean, windows?: () => PcmWindow[] | undefined, preparedPcm?: Buffer) {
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
      await writeFile(pcm, buffer, { flag: 'wx', signal });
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
    const cuts = planSilentAacCuts(new Float32Array(buffer.buffer, buffer.byteOffset, frames * channels), channels);
    const ready = performance.now();
    intervals.audioPcmMixMs = Math.round(ready - started);
    if (!cuts || canStartEncoders?.() === false) return;
    const results = await Promise.allSettled(cuts.slice(1).map(async (end, index) => {
      signal.throwIfAborted();
      const start = cuts[index]!;
      const length = end - start;
      const file = path.join(root, index + '.m4a');
      if (!await run(['-n', '-v', 'error', '-f', 'f32le', '-ar', '48000', '-ac', String(channels),
        '-skip_initial_bytes', String(start * channels * 4), '-i', pcm,
        '-af', 'atrim=end_sample=' + length + ',asetpts=N/SR/TB', '-threads:a', '1',
        ...args.slice(codec, -1), file])) return;
      const bytes = await readFile(file, { signal });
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
      return { bytes, track };
    }));
    signal.throwIfAborted();
    const encoded = performance.now();
    intervals.aacSegmentEncodeMs = Math.round(encoded - ready);
    const tracks = results.flatMap(result => result.status === 'fulfilled' && result.value ? [result.value] : []);
    if (tracks.length !== groups) return;
    const first = tracks[0]!.track;
    if (tracks.some(({ track }) => track.channels !== first.channels ||
        !Buffer.from(first.audioSpecificConfig).equals(track.audioSpecificConfig))) return;
    // Keep the first encoder delay in the edit list, drop each subsequent
    // priming packet and preserve the final partial access unit.
    const samples = tracks.flatMap(({ bytes, track }, index) => track.samples.slice(index ? 1 : 0).map(sample => ({
      data: bytes.subarray(sample.offset, sample.offset + sample.size), duration: sample.duration,
    })));
    const joined = buildFaststartAudioM4a({ ...first, samples });
    intervals.aacSegmentJoinMs = Math.round(performance.now() - encoded);
    return joined;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
