import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { parseMp4AudioFile } from '../../src/main/services/mp4-muxer';

const run = promisify(execFile);
const binary = (name: string) => process.platform === 'win32'
  ? path.resolve('node_modules/@' + name + '-installer/win32-x64/' + name + '.exe') : name;
const ffmpegPath = binary('ffmpeg'), ffprobePath = binary('ffprobe');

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
