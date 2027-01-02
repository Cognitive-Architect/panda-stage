import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { parseMp4AudioFile } from '../../src/main/services/mp4-muxer';
import { trySegmentedSoundtrack } from '../../src/main/services/export-aac-segments';

const run = promisify(execFile);
const binary = (name: string) => process.platform === 'win32'
  ? path.resolve('node_modules/@' + name + '-installer/win32-x64/' + name + '.exe') : name;
const ffmpegPath = binary('ffmpeg'), ffprobePath = binary('ffprobe');

it('decodes independent MP3 and PCM voices together without exchanging their samples or clocks', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-mp3-voices-'));
  try {
    const lines = [path.join(root, '低.mp3'), path.join(root, '高.mp3'), path.join(root, '中.wav')];
    await run(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=f=320:r=24000:d=0.6',
      '-f', 'lavfi', '-i', 'sine=f=810:r=44100:d=0.6',
      '-f', 'lavfi', '-i', 'sine=f=540:r=32000:d=0.6', '-map', '0:a', lines[0]!, '-map', '1:a', lines[1]!,
      '-map', '2:a', '-fflags', '+bitexact', lines[2]!]);
    expect((await readFile(lines[2]!)).toString('ascii', 36, 40)).toBe('data');
    const adapter = new FFmpegAdapter({ ffmpegPath, ffprobePath });
    const clips = lines.map((sourcePath, i) => ({
      clipId: randomUUID(), assetId: randomUUID(), sourcePath, volume: 1, role: 'dialogue' as const,
      sourceOffsetMs: 0, startMs: i * 500, endMs: (i + 1) * 500,
    }));
    const output = path.join(root, 'voices.wav');
    await adapter.renderAlignedSoundtrack({ durationMs: 1500, clips }, output, new AbortController().signal);
    const wave = await readFile(output);
    // Count rising edges in the middle 300 ms of each PCM16 stereo voice.
    for (const [i, frequency] of [320, 810, 540].entries()) {
      const start = 44 + (i * 500 + 100) * 48 * 4;
      let edges = 0;
      for (let at = start; at < start + 300 * 48 * 4; at += 4) {
        if (wave.readInt16LE(at - 4) < 0 && wave.readInt16LE(at) >= 0) edges++;
      }
      expect(Math.abs(edges - frequency * 0.3)).toBeLessThanOrEqual(1);
    }
    expect(adapter.getProcessDiagnostics().totalStarted).toBe(1);
  } finally { await rm(root, { recursive: true, force: true }); }
}, 30_000);

it('keeps a one-sided stereo effect separate when a mono voice is the first input', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-mixed-channels-'));
  try {
    const voice = path.join(root, 'voice.mp3'), effect = path.join(root, 'left.wav');
    await run(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=f=510:r=24000:d=0.4', voice]);
    await run(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=f=800:r=44100:d=0.4',
      '-af', 'pan=stereo|FL=c0|FR=0*c0', effect]);
    const adapter = new FFmpegAdapter({ ffmpegPath, ffprobePath });
    const mono = { clipId: randomUUID(), assetId: randomUUID(), role: 'dialogue' as const, sourcePath: voice,
      sourceOffsetMs: 0, startMs: 0, endMs: 400, volume: 1 };
    const stereo = { clipId: randomUUID(), assetId: randomUUID(), role: 'sfx' as const, sourcePath: effect,
      sourceOffsetMs: 0, startMs: 500, endMs: 900, volume: 1 };
    for (const { clips, channels } of [
      { clips: [mono, stereo], channels: 2 },
      { clips: [stereo, mono], channels: 2 },
      { clips: [mono], channels: 1 },
    ]) {
      const file = path.join(root, randomUUID() + '.m4a');
      await adapter.renderFormalMp4Soundtrack({ durationMs: 1000, clips, preserveSilentTail: true },
        file, new AbortController().signal);
      const { stdout: layout } = await run(ffprobePath, ['-v', 'error', '-select_streams', 'a:0',
        '-show_entries', 'stream=channels', '-of', 'csv=p=0', file]);
      expect(Number(layout.trim())).toBe(channels);
      const { stdout } = await run(ffmpegPath, ['-v', 'error', '-i', file, '-f', 's16le', '-'], { encoding: 'buffer' });
      const peak = (ms: number, channel: number) => {
        let value = 0;
        for (let i = ms * 48; i < (ms + 100) * 48; i++)
          value = Math.max(value, Math.abs(stdout.readInt16LE((i * channels + channel) * 2)));
        return value;
      };
      if (channels === 1) {
        expect(peak(150, 0)).toBeGreaterThan(3400);
      } else {
        expect(peak(150, 0)).toBeGreaterThan(2000);
        expect(peak(150, 1)).toBeGreaterThan(2000);
        expect(peak(600, 0)).toBeGreaterThan(3000);
        expect(peak(600, 1)).toBeLessThan(50);
      }
    }
  } finally { await rm(root, { recursive: true, force: true }); }
}, 30_000);

it.each([1, 2])('keeps one AAC delay, digital silence and sample clock with %s channel(s)', async channels => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-aac-'));
  try {
    const input = path.join(root, '短音.wav');
    await run(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=f=523:r=48000:d=0.8', '-ac', String(channels), input]);
    const adapter = new FFmpegAdapter({ ffmpegPath, ffprobePath });
    const signal = new AbortController().signal;
    const durationMs = 61_017, assetId = randomUUID();
    const plan = { durationMs, preserveSilentTail: true,
      clips: [1000, 17_000, 32_000, 52_000, 60_210].map(startMs => ({
        clipId: randomUUID(), role: 'dialogue' as const, sourcePath: input, sourceOffsetMs: 0, assetId,
        startMs, endMs: startMs + 800, volume: 0.8,
      })),
    };
    const segments = path.join(root, 'joined.m4a'), original = path.join(root, 'whole.m4a');
    const intervals: Record<string, number> = {};
    // Starting an export itself registers foreground input. Decide only
    // once the serial mix has finished, just before launching the encoders.
    let grants = 0;
    await adapter.renderFormalMp4Soundtrack(plan, segments, signal, {
      parallel: true, intervals,
      canStartEncoders: () => { grants++; return intervals.audioPcmMixMs !== undefined; },
    });
    expect(grants).toBe(1);
    if (channels === 2) expect(intervals.incrementalMixMs).toBeDefined();
    await adapter.renderFormalMp4Soundtrack(plan, original, signal);
    expect(intervals.aacSegmentEncodeMs).toBeGreaterThan(0);
    expect(intervals.aacSegmentJoinMs).toBeGreaterThanOrEqual(0);
    expect(intervals.wholeMixEncodeMs).toBeUndefined();
    const track = parseMp4AudioFile(await readFile(segments));
    const whole = parseMp4AudioFile(await readFile(original));
    expect(track.editMediaTime).toBe(1024);
    expect(track.durationTs - 1024).toBe(durationMs * 48);
    expect(track.audioSpecificConfig).toEqual(whole.audioSpecificConfig);
    expect(track.samples.map(s => s.duration)).toEqual(whole.samples.map(s => s.duration));
    const decode = async (file: string) => (await run(ffmpegPath, ['-v', 'error', '-xerror', '-i', file,
      '-f', 's16le', '-acodec', 'pcm_s16le', '-'], { encoding: 'buffer', maxBuffer: 14 * 1024 * 1024 })).stdout;
    const [mixed, reference] = await Promise.all([decode(segments), decode(original)]);
    expect(mixed.length).toBe(reference.length);
    const scale = channels * 2 * 48;
    for (const ms of [15_250, 30_500, 45_750]) {
      expect(mixed.subarray((ms - 25) * scale, (ms + 25) * scale).every(v => v === 0)).toBe(true);
    }
    // Unchanged sounds before and after every split, including the final partial AAC packet.
    for (const { startMs, endMs } of plan.clips) {
      const begin = startMs * scale, end = endMs * scale;
      expect(mixed.subarray(begin, end).some(v => v !== 0)).toBe(true);
      let signalPower = 0, error = 0;
      for (let i = begin; i < end; i += 2) {
        const value = reference.readInt16LE(i);
        signalPower += value ** 2;
        error += (mixed.readInt16LE(i) - value) ** 2;
      }
      expect(error / signalPower).toBeLessThan(0.001);
    }
    expect((await readdir(root)).sort()).toEqual(['joined.m4a', 'whole.m4a', '短音.wav']);
  } finally { await rm(root, { recursive: true, force: true }); }
}, 30_000);

it('preserves the exact mix with overlaps, fades, clear gaps and silent lanes across windows', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-pcm-windows-'));
  try {
    const input = path.join(root, 'voice.wav');
    await run(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=f=320:r=22050:d=1', input]);
    const adapter = new FFmpegAdapter({ ffmpegPath, ffprobePath });
    const signal = new AbortController().signal;
    const assetId = randomUUID();
    const clips = Array.from({ length: 48 }, (_, i) => {
      const startMs = i * 1300;
      return { clipId: randomUUID(), role: 'sfx' as const, sourcePath: input, sourceOffsetMs: 27, assetId,
        startMs, endMs: startMs + 741, volume: 0.61 };
    });
    const plan = { durationMs: 64_011, preserveSilentTail: true, clips: [...clips,
      { ...clips[31]!, clipId: randomUUID(), gainEnvelope: [{ timeMs: 0, gain: 1 }, { timeMs: 700, gain: 0 }] }] };
    const render = async (name: string, windows: boolean) => {
      const file = path.join(root, name + '.m4a');
      const intervals: Record<string, number> = {};
      await adapter.renderFormalMp4Soundtrack(plan, file, signal, {
        parallel: true, intervals, canStartEncoders: () => windows || intervals.audioPcmMixMs !== undefined,
      });
      expect(intervals.aacSegmentEncodeMs).toBeDefined();
      expect(intervals.audioPcmWindowsMs !== undefined).toBe(windows);
      return readFile(file);
    };
    expect((await render('windows', true)).equals(await render('serial', false))).toBe(true);
  } finally { await rm(root, { recursive: true, force: true }); }
}, 30_000);

it('keeps integer packet durations past the 3,003rd boundary on a long soundtrack', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-aac-clock-'));
  try {
    // A sparse mono silence fixture reaches the rounding boundary without decoding a movie.
    const duration = 260_000;
    const result = await trySegmentedSoundtrack(['-c:a', 'aac', '-b:a', '192k', path.join(root, 'long.m4a')],
      duration, 1, new AbortController().signal, {}, async cmd => {
        if (cmd.at(-1)!.endsWith('.f32')) {
          await writeFile(cmd.at(-1)!, '');
          await truncate(cmd.at(-1)!, duration * 48 * 4);
        } else await run(ffmpegPath, cmd);
        return true;
      });
    expect(result).toBeDefined();
    const track = parseMp4AudioFile(result!);
    expect(track.durationTs).toBe(duration * 48 + 1024);
    expect(track.samples.slice(0, -1).every(sample => sample.duration === 1024)).toBe(true);
  } finally { await rm(root, { recursive: true, force: true }); }
}, 30_000);

it('retains quiet continuous stereo across edits, including the overlap and final partial packet', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-continuous-'));
  try {
    const duration = 60_017, frames = duration * 48;
    const pcm = new Float32Array(frames * 2);
    for (let i = 0; i < frames; i++) {
      pcm[2 * i] = 0.03 * Math.sin(i * 0.055);
      pcm[2 * i + 1] = 0.02 * Math.cos(i * 0.071);
    }
    const file = path.join(root, 'joined.m4a');
    const args = ['-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', file];
    const segments = new Map<string, Buffer>();
    const encode = async (parallel: boolean, expected: number) => {
      let starts = 0, active = 0, peak = 0;
      const result = await trySegmentedSoundtrack(args, duration, 2, new AbortController().signal, {}, async cmd => {
        starts++;
        peak = Math.max(peak, ++active);
        try { await run(ffmpegPath, cmd); return true; } finally { active--; }
      }, undefined, undefined, Buffer.from(pcm.buffer), { encoder: ffmpegPath, segments, parallel });
      expect(starts).toBe(expected);
      if (!parallel) expect(peak).toBe(1);
      expect(result).toBeDefined();
      return result!;
    };
    await encode(false, 4);
    pcm.fill(0, 48_000 * 40, 48_000 * 42);
    const joined = await encode(true, 1);
    const track = parseMp4AudioFile(joined);
    expect(track.editMediaTime).toBe(1024);
    expect(track.durationTs).toBe(frames + 1024);
    await writeFile(file, joined);
    const { stdout } = await run(ffmpegPath, ['-v', 'error', '-i', file, '-f', 'f32le', '-'],
      { encoding: 'buffer', maxBuffer: pcm.byteLength + 16384 });
    for (const quarter of [1, 2, 3]) {
      const cut = Math.round(frames * quarter / 4096) * 1024;
      for (const ch of [0, 1]) {
        let err = 0, signal = 0;
        for (let i = cut - 1024; i < cut + 1024; i++) {
          const sample = 2 * i + ch;
          err += (stdout.readFloatLE(sample * 4) - pcm[sample]!) ** 2;
          signal += pcm[sample]! ** 2;
        }
        expect(err / signal).toBeLessThan(0.01);
      }
    }
    // A change outside the core but inside the encoder history must rebuild both neighbours.
    pcm[2 * (Math.round(frames / 4096) * 1024 - 5 * 1024)] = 0;
    await encode(true, 2);
    // Changing just one silent join to a quiet bed cannot evict distant sections.
    for (const quarter of [1, 2, 3]) {
      const cut = Math.round(frames * quarter / 4096) * 1024;
      pcm.fill(0, (cut - 3072) * 2, (cut + 3072) * 2);
    }
    segments.clear();
    await encode(false, 4);
    pcm[2 * Math.round(frames / 4096) * 1024] = 0.01;
    await encode(true, 2);
  } finally { await rm(root, { recursive: true, force: true }); }
}, 30_000);

it('keeps the full-track encoder when the foreground needs capacity', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-aac-busy-'));
  try {
    const input = path.join(root, 'voice.wav');
    await run(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=f=310:r=48000:d=1', input]);
    const adapter = new FFmpegAdapter({ ffmpegPath, ffprobePath });
    const signal = new AbortController().signal;
    const assetId = randomUUID();
    const plan = { durationMs: 60_075, preserveSilentTail: true,
      clips: [0, 200, 59_000].map((startMs, i) => ({
        clipId: randomUUID(), role: 'sfx' as const, sourcePath: input, sourceOffsetMs: 25 * i, assetId,
        startMs, endMs: startMs + 700, volume: 0.5,
      })),
    };
    const busy = path.join(root, 'busy.m4a'), whole = path.join(root, 'whole.m4a');
    const intervals: Record<string, number> = {};
    let canStart = 0;
    await adapter.renderFormalMp4Soundtrack(plan, busy, signal, {
      parallel: true, intervals, canStartEncoders: () => { canStart++; return false; },
    });
    expect(canStart).toBe(1);
    expect(intervals.aacSegmentEncodeMs).toBeUndefined();
    expect(intervals.wholeMixEncodeMs).toBeGreaterThan(0);
    await adapter.renderFormalMp4Soundtrack(plan, whole, signal);
    expect((await readFile(busy)).equals(await readFile(whole))).toBe(true);
    expect((await readdir(root)).sort()).toEqual(['busy.m4a', 'voice.wav', 'whole.m4a']);
  } finally { await rm(root, { recursive: true, force: true }); }
}, 30_000);

it('streams late mono PCM selections beyond the 256 MiB decoded budget without changing gain', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-long-pcm-'));
  try {
    const file = path.join(root, 'long.wav'), out = path.join(root, 'take.wav');
    const { open } = await import('node:fs/promises');
    const { readWaveMetadata } = await import('../../src/shared/wave-audio-metadata');
    const dataBytes = 720 * 48000 * 2;
    const header = Buffer.alloc(44);
    header.write('RIFF'); header.writeUInt32LE(36 + dataBytes, 4); header.write('WAVEfmt ', 8);
    header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
    header.writeUInt32LE(48000, 24); header.writeUInt32LE(96000, 28); header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34); header.write('data', 36); header.writeUInt32LE(dataBytes, 40);
    const offsets = [0, 360_000, 719_900];
    const handle = await open(file, 'wx');
    try {
      await handle.write(header);
      await handle.truncate(44 + dataBytes);
      for (const [index, ms] of offsets.entries()) {
        const click = Buffer.alloc(2);
        click.writeInt16LE(1024 * (index + 1));
        await handle.write(click, 0, 2, 44 + ms * 96);
      }
    } finally { await handle.close(); }
    const adapter = new FFmpegAdapter({ ffmpegPath, ffprobePath });
    const assetId = randomUUID();
    await adapter.renderObservationSoundtrack({ durationMs: 300, clips: offsets.map((sourceOffsetMs, i) => ({
      sourcePath: file, sourceOffsetMs, role: 'dialogue' as const, startMs: i * 100, endMs: i * 100 + 100,
      clipId: randomUUID(), assetId, volume: 1,
    })) }, out, new AbortController().signal);
    const wave = await readFile(out), info = readWaveMetadata(wave)!;
    expect(info.channels).toBe(1);
    expect(info.dataBytes).toBe(300 * 96);
    expect(offsets.map((_, i) => wave.readInt16LE(info.dataOffset! + i * 9600))).toEqual([1024, 2048, 3072]);
  } finally { await rm(root, { recursive: true, force: true }); }
});
