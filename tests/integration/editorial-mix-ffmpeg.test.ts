import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { clipObservationPcmPrefix } from '../../src/shared/wave-audio-metadata';
import { buildFormalExportAudioMixPlan } from '../../src/domain/export-audio-mix-plan';
const run = promisify(execFile);

it.skipIf(process.env.PANDA_STAGE_REAL_MIX !== '1')('delays mono dialogue on both channels when mixed with stereo music', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-dialogue-mix-'));
  try {
    const ffmpegPath = process.env.PANDA_STAGE_FFMPEG_PATH ?? 'ffmpeg';
    const adapter = new FFmpegAdapter({ ffmpegPath, ffprobePath: process.env.PANDA_STAGE_FFPROBE_PATH ?? 'ffprobe' });
    const voice = path.join(directory, 'voice.wav'), bed = path.join(directory, 'bed.wav');
    const output = path.join(directory, 'mixed.m4a');
    await run(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=22050:duration=0.4', voice]);
    await run(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '1', bed]);
    const plan = buildFormalExportAudioMixPlan(1000, [
      { clipId: randomUUID(), assetId: randomUUID(), role: 'bgm', sourcePath: bed,
        startMs: 0, endMs: 1000, offsetMs: 0, volume: 1 },
      { clipId: randomUUID(), assetId: randomUUID(), role: 'dialogue', sourcePath: voice,
        startMs: 500, endMs: 900, offsetMs: 0, volume: 1 },
    ]);
    await adapter.renderFormalMp4Soundtrack(plan, output, new AbortController().signal);
    const { stdout } = await run(ffmpegPath, ['-v', 'error', '-i', output, '-ac', '2', '-ar', '48000', '-f', 's16le', '-'],
      { encoding: 'buffer' });
    for (const channel of [0, 1]) {
      const peak = (ms: number) => {
        let value = 0;
        for (let i = 0; i < 4800; i++) value = Math.max(value, Math.abs(stdout.readInt16LE((48 * ms + i) * 4 + channel * 2)));
        return value;
      };
      expect(peak(100)).toBeLessThan(16);
      expect(peak(600)).toBeGreaterThan(500);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it.skipIf(process.env.PANDA_STAGE_REAL_MIX !== '1')('places a late effect at the exact sample, preserves overlap and ends in silence', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-chapter-mix-'));
  try {
    const ffmpegPath = process.env.PANDA_STAGE_FFMPEG_PATH ?? 'ffmpeg';
    const adapter = new FFmpegAdapter({ ffmpegPath, ffprobePath: process.env.PANDA_STAGE_FFPROBE_PATH ?? 'ffprobe' });
    const sourcePath = path.join(directory, 'constant.wav'), output = path.join(directory, 'chapter.wav');
    await run(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'aevalsrc=0.125:s=48000:d=1', sourcePath]);
    const assetId = randomUUID();
    const clips = [0, 54207, 250, 1000, 2000, 3000, 4000, 5000, 6000].map(startMs => ({
      clipId: randomUUID(), assetId, role: 'sfx' as const, sourcePath,
      startMs, endMs: startMs + 500, offsetMs: 0, volume: 1,
    }));
    const plan = buildFormalExportAudioMixPlan(55000, clips);
    await adapter.renderObservationSoundtrack(plan, output, new AbortController().signal);
    const { stdout } = await run(ffmpegPath, ['-v', 'error', '-i', output, '-f', 's16le', '-'],
      { encoding: 'buffer', maxBuffer: 6_000_000 });
    const at = (ms: number, shift = 0) => stdout.readInt16LE((ms * 48 + shift) * 2);
    expect(stdout.byteLength).toBe(55000 * 48 * 2);
    expect([at(200), at(300), at(600), at(800)]).toEqual([4096, 8192, 4096, 0]);
    expect([at(54207, -1), at(54207), at(54707, -1), at(54707)]).toEqual([0, 4096, 4096, 0]);
    expect(at(55000, -1)).toBe(0);
  } finally { await rm(directory, { recursive: true, force: true }); }
}, 30_000);

it.skipIf(process.env.PANDA_STAGE_REAL_MIX !== '1')('renders ducking and recovery into the formal FFmpeg soundtrack', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-editorial-mix-'));
  try {
    const executable = process.env.PANDA_STAGE_FFMPEG_PATH ?? 'ffmpeg', probe = process.env.PANDA_STAGE_FFPROBE_PATH ?? 'ffprobe';
    const picture = path.join(directory, 'picture.mp4'), source = path.join(directory, 'bed.wav'), output = path.join(directory, 'mix.mp4');
    await run(executable, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=32x32:d=3:r=24', '-pix_fmt', 'yuv420p', picture]);
    await run(executable, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3:sample_rate=48000', source]);
    const audioMixPlan = buildFormalExportAudioMixPlan(3000, [{ clipId: randomUUID(), assetId: randomUUID(), role: 'bgm',
      sourcePath: source, startMs: 0, endMs: 3000, offsetMs: 0, volume: 1, gainEnvelope: [
        { timeMs: 0, gain: 1 }, { timeMs: 900, gain: 1 }, { timeMs: 1100, gain: 0.2 },
        { timeMs: 1800, gain: 0.2 }, { timeMs: 2100, gain: 1 }, { timeMs: 3000, gain: 1 },
      ],
    }]);
    const adapter = new FFmpegAdapter({ ffmpegPath: executable, ffprobePath: probe });
    await adapter.muxAudioMix({ videoPath: picture, outputPath: output, audioMixPlan });
    const audition = path.join(directory, 'rehearsal.wav');
    await adapter.renderObservationSoundtrack(audioMixPlan, audition, new AbortController().signal);
    async function decode(input: string) {
      return (await run(executable, ['-v', 'error', '-i', input, '-map', '0:a:0', '-f', 'f32le', '-ac', '1', '-ar', '48000', '-'],
        { encoding: 'buffer', maxBuffer: 800000 })).stdout as Buffer;
    }
    const rms = (pcm: Buffer, ms: number) => {
      let sum = 0;
      for (let n = 0; n < 4800; n++) { const v = pcm.readFloatLE((ms * 48 + n) * 4); sum += v * v; }
      return Math.sqrt(sum / 4800);
    };
    for (const pcm of await Promise.all([decode(output), decode(audition)])) {
      expect(rms(pcm, 1300)).toBeLessThan(rms(pcm, 350) * 0.32);
      expect(rms(pcm, 2400)).toBeGreaterThan(rms(pcm, 350) * 0.9);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
}, 30000);

it.skipIf(process.env.PANDA_STAGE_REAL_MIX !== '1')('renders one identical real soundtrack across three editable camera cuts without replaying the repeated source', async () => {
  const { sceneCameraCutFixture } = await import('../helpers/sceneCameraCutFixture');
  const { planSceneCuts } = await import('../../src/domain/services/EditorialCameraCutService');
  const { editorialView } = await import('../../src/domain/selectors/editorialClock');
  const { rangeGainEnvelope, selectExportAudioGroups } = await import('../../src/domain/selectors/editorialMix');
  const { resolveExportScope } = await import('../../src/shared/export-types');
  const { readFile } = await import('node:fs/promises');
  const { base, input } = sceneCameraCutFixture(), cut = planSceneCuts(base, input);
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-camera-cut-mix-'));
  try {
    const executable = process.env.PANDA_STAGE_FFMPEG_PATH ?? 'ffmpeg', probe = process.env.PANDA_STAGE_FFPROBE_PATH ?? 'ffprobe';
    const source = path.join(directory, 'sync.wav');
    // A chirp makes accidental restart at a camera switch distinguishable.
    await run(executable, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'aevalsrc=sin(2*PI*(180*t+90*t*t)):s=48000:d=4', source]);
    const adapter = new FFmpegAdapter({ ffmpegPath: executable, ffprobePath: probe });
    async function render(id: string) {
      const view = editorialView(cut.project, id);
      const scope = resolveExportScope(view, { kind: 'sequence', sequenceId: id });
      const clips = selectExportAudioGroups(view, scope).flatMap(group => group.clips.map(clip => ({
        clipId: clip.id, assetId: clip.assetId, role: clip.role, sourcePath: source,
        startMs: clip.startMs + group.startMs - scope.startMs, endMs: clip.endMs + group.startMs - scope.startMs,
        offsetMs: clip.offsetMs, volume: clip.volume,
        ...(clip.gainEnvelope ? { gainEnvelope: rangeGainEnvelope(clip.gainEnvelope,
          group.startMs + clip.startMs, group.startMs + clip.endMs, group.startMs + clip.startMs) } : {}),
        ...(clip.playbackRate ? { playbackRate: clip.playbackRate } : {}),
        ...(clip.reverse ? { reverse: clip.reverse } : {}),
        ...(clip.sourceEndMs !== undefined ? { sourceEndMs: clip.sourceEndMs } : {}),
      })));
      const file = path.join(directory, id + '.wav');
      await adapter.renderObservationSoundtrack(buildFormalExportAudioMixPlan(scope.durationMs, clips), file, new AbortController().signal);
      return readFile(file);
    }
    const original = await render(input.sourceSequenceId);
    expect(original.byteLength).toBeGreaterThan(80_000);
    for (const version of cut.sequenceIds) expect(await render(version)).toEqual(original);
  } finally { await rm(directory, { recursive: true, force: true }); }
}, 30_000);


it.skipIf(process.env.PANDA_STAGE_REAL_MIX !== '1')('cuts one actual mixed waveform at the exact common frame/sample boundaries', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-shared-wave-'));
  try {
    const executable = process.env.PANDA_STAGE_FFMPEG_PATH ?? 'ffmpeg';
    const adapter = new FFmpegAdapter({ ffmpegPath: executable, ffprobePath: process.env.PANDA_STAGE_FFPROBE_PATH ?? 'ffprobe' });
    const source = path.join(directory, 'source.wav'), full = path.join(directory, 'full.wav');
    await run(executable, ['-v', 'error', '-f', 'lavfi', '-i', 'aevalsrc=sin(2*PI*(180*t+90*t*t)):s=48000:d=2', source]);
    const assetId = randomUUID();
    await adapter.renderObservationSoundtrack(buildFormalExportAudioMixPlan(1000, [
      { clipId: randomUUID(), assetId, role: 'bgm', sourcePath: source, startMs: 550, endMs: 1000, offsetMs: 0, volume: .5 },
      { clipId: randomUUID(), assetId, role: 'sfx', sourcePath: source, startMs: 650, endMs: 800, offsetMs: 100, volume: .4 },
    ]), full, new AbortController().signal);
    const decode = async (file: string) => (await run(executable, ['-v', 'error', '-i', file, '-map', '0:a:0', '-f', 's16le', '-'],
      { encoding: 'buffer', maxBuffer: 1_000_000 })).stdout;
    const frozen = await readFile(full);
    const complete = await decode(full);
    expect(complete.length).toBe(48000 * 2);
    for (const count of [12,18]) {
      const candidate = path.join(directory, count + '.wav');
      await writeFile(candidate, clipObservationPcmPrefix(frozen, count, 24, 24));
      const prefix = await decode(candidate);
      expect(prefix.length).toBe(count * 2000 * 2);
      expect(prefix).toEqual(complete.subarray(0,prefix.length));
      expect(prefix.subarray(0,24000 * 2).every(value => value === 0)).toBe(true);
      if (count === 18) expect(prefix.subarray(26400 * 2).some(value => value !== 0)).toBe(true);
    }
    expect(() => clipObservationPcmPrefix(frozen, 12, 24, 25)).toThrow();
    expect(() => clipObservationPcmPrefix(frozen.subarray(0,-1), 12, 24, 24)).toThrow();
    expect(() => clipObservationPcmPrefix(frozen, 12, 29, 24)).toThrow();
  } finally { await rm(directory, { recursive: true, force: true }); }
}, 30_000);

it.skipIf(process.env.PANDA_STAGE_REAL_MIX !== '1')('preserves a short effect source while the local gain recovers inside a single low-rate decoder packet', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-local-effects-'));
  try {
    const source = path.resolve('tests/fixtures/assets/熊猫 声音.wav');
    const originalBytes = await readFile(source);
    const adapter = new FFmpegAdapter({ ffmpegPath: process.env.PANDA_STAGE_FFMPEG_PATH ?? 'ffmpeg',
      ffprobePath: process.env.PANDA_STAGE_FFPROBE_PATH ?? 'ffprobe' });
    const clip = { clipId: randomUUID(), assetId: randomUUID(), role: 'sfx' as const,
      sourcePath: source, startMs: 0, endMs: 250, offsetMs: 0, volume: 1 };
    const neighbor = { ...clip, clipId: randomUUID(), startMs: 250, endMs: 500 };
    const baseline = buildFormalExportAudioMixPlan(500, [clip, neighbor]);
    const changed = buildFormalExportAudioMixPlan(500, [{ ...clip, gainEnvelope: [
      { timeMs: 0, gain: 1 }, { timeMs: 50, gain: 1 }, { timeMs: 75, gain: .25 },
      { timeMs: 125, gain: .25 }, { timeMs: 150, gain: 1 }, { timeMs: 250, gain: 1 },
    ] }, neighbor]);
    async function render(plan: typeof baseline, label: string) {
      const file = path.join(directory, label + '.wav');
      await adapter.renderObservationSoundtrack(plan, file, new AbortController().signal);
      return (await run(process.env.PANDA_STAGE_FFMPEG_PATH ?? 'ffmpeg',
        ['-v', 'error', '-i', file, '-f', 's16le', '-'], { encoding: 'buffer' })).stdout;
    }
    const before = await render(baseline, 'before'), after = await render(changed, 'after');
    const rms = (bytes: Buffer, ms: number) => {
      let sum = 0;
      for (let n = 0; n < 480; n++) { const v = bytes.readInt16LE((ms * 48 + n) * 2); sum += v * v; }
      return Math.sqrt(sum / 480);
    };
    for (const ms of [10, 170, 280, 430]) expect(rms(after, ms)).toBeCloseTo(rms(before, ms), 0);
    expect(rms(after, 100) / rms(before, 100)).toBeCloseTo(.25, 2);
    expect(rms(after, 60) / rms(before, 60)).toBeGreaterThan(.3);
    expect(rms(after, 60) / rms(before, 60)).toBeLessThan(.8);
    expect(await readFile(source)).toEqual(originalBytes);
  } finally { await rm(directory, { recursive: true, force: true }); }
}, 30_000);

it.skipIf(process.env.PANDA_STAGE_REAL_MIX !== '1')('keeps exact 48 kHz sample counts and 125 ms onset spacing for non-48 kHz short beat soundtracks', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-beat-exact-samples-'));
  try {
    const executable = process.env.PANDA_STAGE_FFMPEG_PATH ?? 'ffmpeg';
    const adapter = new FFmpegAdapter({
      ffmpegPath: executable,
      ffprobePath: process.env.PANDA_STAGE_FFPROBE_PATH ?? 'ffprobe',
    });
    const bed44 = path.join(directory, 'bed44.wav');
    const bed22 = path.join(directory, 'bed22.wav');
    const impactRaw = path.join(directory, 'impact44.raw');
    const impact44 = path.join(directory, 'impact44.wav');
    await run(executable, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3:sample_rate=44100', bed44]);
    await run(executable, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=220:duration=3:sample_rate=22050', bed22]);
    // 44.1 kHz impact clip: 420 ms total, sharp pulse at 120 ms (sample 5292)
    const pulsePcm = Buffer.alloc(Math.round(0.42 * 44100) * 2);
    for (let i = 0; i < 44; i++) pulsePcm.writeInt16LE(20000, (5292 + i) * 2);
    await writeFile(impactRaw, pulsePcm);
    await run(executable, ['-v', 'error', '-y', '-f', 's16le', '-ar', '44100', '-ac', '1', '-i', impactRaw, impact44]);

    const renderWindow = async (label: string, durationMs: number, frameCount: number, offsetMs: number, impactDelayMs: number) => {
      const output = path.join(directory, `${label}.wav`);
      await adapter.renderObservationSoundtrack(buildFormalExportAudioMixPlan(durationMs, [
        { clipId: randomUUID(), assetId: randomUUID(), role: 'bgm', sourcePath: bed44, startMs: 0, endMs: durationMs, offsetMs, volume: 0.01 },
        { clipId: randomUUID(), assetId: randomUUID(), role: 'dialogue', sourcePath: bed22, startMs: 0, endMs: durationMs, offsetMs, volume: 0.01 },
        { clipId: randomUUID(), assetId: randomUUID(), role: 'sfx', sourcePath: impact44, startMs: impactDelayMs, endMs: Math.min(durationMs, impactDelayMs + 420), offsetMs: 0, volume: 1 },
      ]), output, new AbortController().signal);
      const bytes = await readFile(output);
      const checked = clipObservationPcmPrefix(bytes, frameCount, 24, frameCount);
      const decoded = (await run(executable, ['-v', 'error', '-i', output, '-map', '0:a:0', '-f', 's16le', '-'],
        { encoding: 'buffer', maxBuffer: 1_000_000 })).stdout as Buffer;
      let peakSample = -1, peakValue = 0;
      for (let i = 0; i < decoded.length / 2; i++) {
        const sample = Math.abs(decoded.readInt16LE(i * 2));
        if (sample > peakValue) { peakValue = sample; peakSample = i; }
      }
      return { bytes, checked, sampleCount: decoded.length / 2, peakSample };
    };

    // F88–102 (15 frames = 625 ms = 30000 samples): on-beat 3958 ms vs early-3f 3833 ms
    const f88OnBeat = await renderWindow('f88-onbeat', 625, 15, 667, 171);
    const f88Early = await renderWindow('f88-early', 625, 15, 667, 46);
    expect(f88OnBeat.sampleCount).toBe(30000);
    expect(f88Early.sampleCount).toBe(30000);
    expect(f88OnBeat.peakSample - f88Early.peakSample).toBe(6000); // exact 125 ms

    // F91–102 (12 frames = 500 ms = 24000 samples) and F89 with 120 ms tail (12 frames = 500 ms = 24000 samples)
    const f91OnBeat = await renderWindow('f91-onbeat', 500, 12, 792, 46);
    const f89ShortTail = await renderWindow('f89-short-tail', 500, 12, 667, 171);
    expect(f91OnBeat.sampleCount).toBe(24000);
    expect(f89ShortTail.sampleCount).toBe(24000);

    // Strict validation still rejects truncated or +1 extra sample corrupt WAVs.
    expect(() => clipObservationPcmPrefix(f88OnBeat.bytes.subarray(0, -2), 15, 24, 15)).toThrow('Incomplete observation PCM.');
    const withExtraSample = Buffer.alloc(f88OnBeat.bytes.length + 2);
    f88OnBeat.bytes.copy(withExtraSample);
    withExtraSample.writeUInt32LE(withExtraSample.length - 8, 4);
    const dataIdx = withExtraSample.indexOf('data');
    withExtraSample.writeUInt32LE(withExtraSample.readUInt32LE(dataIdx + 4) + 2, dataIdx + 4);
    expect(() => clipObservationPcmPrefix(withExtraSample, 15, 24, 15)).toThrow('Incomplete observation PCM.');
  } finally { await rm(directory, { recursive: true, force: true }); }
}, 30_000);
