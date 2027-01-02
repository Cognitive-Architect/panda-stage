import { completeVerifiedMp3Levels } from '../../src/main/services/analyze-mouth-pose-pcm';
import { buildUnifiedRecordingSpeechSteps } from '../../src/domain/services/MouthPoseRuleService';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { FFmpegAdapter, type ProcessRunner } from '../../src/main/services/FFmpegAdapter';
import type { BatchDialogueAudioItem } from '../../src/main/services/FFmpegAdapter';

function buildToneWav(sampleRate: number, durationMs: number, freqHz: number, amplitude = 0.5): Buffer {
  const frameCount = Math.round((sampleRate * durationMs) / 1000);
  const dataBytes = frameCount * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < frameCount; i++) {
    const t = i / sampleRate;
    const ms = t * 1000;
    // Silent lead [0..80ms], strong voiced [80..durationMs]
    const v = ms < 80 ? 0 : amplitude * Math.sin(2 * Math.PI * freqHz * t);
    buf.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
  }
  return buf;
}

const ffmpegWinPath = path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe');
const ffprobeWinPath = path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe');

async function encodeRealMp3(adapter: FFmpegAdapter, wavPath: string, mp3Path: string): Promise<void> {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const execFileAsync = promisify(execFile);
  await execFileAsync(ffmpegWinPath, [
    '-y', '-v', 'error', '-i', wavPath, '-c:a', 'libmp3lame', '-b:a', '64k', mp3Path,
  ]);
  void adapter;
}

describe('#2747 batched MP3 decode with binary-split corrupt line isolation', () => {
  it.skipIf(process.platform !== 'win32')(
    'decodes 50 compatible real MP3s in 1 FFmpeg spawn with parity against single decode and isolates corrupt #18 via binary split',
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), 'panda-w03b-mp3-'));
      try {
        // Generate 3 distinct base MP3s and copy/vary into 50 distinct files (so every line has a unique sha256)
        const baseMp3s: Buffer[] = [];
        const durations = [400, 480, 560];
        for (let b = 0; b < 3; b++) {
          const wavPath = path.join(dir, `base-${b}.wav`);
          const mp3Path = path.join(dir, `base-${b}.mp3`);
          await writeFile(wavPath, buildToneWav(24_000, durations[b]!, 320 + b * 110));
          await encodeRealMp3(new FFmpegAdapter({ ffmpegPath: ffmpegWinPath }), wavPath, mp3Path);
          const { readFile } = await import('node:fs/promises');
          baseMp3s.push(await readFile(mp3Path));
        }

        const mp3Paths: string[] = [];
        const mp3Hashes: string[] = [];
        const mp3Durations: number[] = [];
        const probeAdapter = new FFmpegAdapter({ ffmpegPath: ffmpegWinPath, ffprobePath: ffprobeWinPath });

        for (let i = 0; i < 50; i++) {
          // Append a harmless ID3v1-style / unique comment tag or distinct padding? No: put unique ID3v2 header
          // so each of the 50 MP3s has a distinct SHA-256 and valid MP3 frames!
          const base = baseMp3s[i % baseMp3s.length]!;
          const tagPayload = Buffer.from(`LINE${String(i + 1).padStart(4, '0')}  `, 'ascii'); // 10 bytes
          const id3Header = Buffer.alloc(10);
          id3Header.write('ID3', 0, 'ascii');
          id3Header[3] = 3; // ID3v2.3
          id3Header[4] = 0;
          id3Header[5] = 0;
          id3Header[9] = tagPayload.length; // synchsafe size = 10
          const uniqueMp3 = Buffer.concat([id3Header, tagPayload, base]);
          const filePath = path.join(dir, `line-${i + 1}.mp3`);
          await writeFile(filePath, uniqueMp3);
          mp3Paths.push(filePath);
          mp3Hashes.push(createHash('sha256').update(uniqueMp3).digest('hex'));
          const probed = await probeAdapter.probeAudioFile(filePath);
          mp3Durations.push(Math.floor(probed.durationSeconds * 1000));
        }

        // 1. Clean 50-MP3 batch: MUST spawn FFmpeg EXACTLY ONCE!
        const batchAdapter = new FFmpegAdapter({ ffmpegPath: ffmpegWinPath, ffprobePath: ffprobeWinPath });
        const cleanItems: BatchDialogueAudioItem[] = mp3Paths.map((sourcePath, i) => ({
          id: `line-${i + 1}`,
          sourcePath,
          sha256: mp3Hashes[i]!,
          expectedDurationMs: mp3Durations[i]!,
          options: { durationMs: mp3Durations[i]! },
          assertCurrent: () => {},
        }));

        const cleanResult = await batchAdapter.prepareDialogueAudioBatch(cleanItems);
        expect(cleanResult.ffmpegSpawns).toBe(1);
        expect(cleanResult.failed.size).toBe(0);
        expect(cleanResult.results.size).toBe(50);
        expect(cleanResult.tempBytesWritten).toBeGreaterThan(0);

        // Verify parity against independent single-file decode on representative lines
        const singleAdapter = new FFmpegAdapter({ ffmpegPath: ffmpegWinPath, ffprobePath: ffprobeWinPath });
        for (const idx of [0, 17, 49]) {
          const single = await singleAdapter.prepareDialogueAudio(
            mp3Paths[idx]!,
            mp3Hashes[idx]!,
            () => {},
            undefined,
            { durationMs: mp3Durations[idx]! },
          );
          const batched = cleanResult.results.get(`line-${idx + 1}`)!;
          expect(batched.levels).toEqual(single!.levels);
          const durationMs = mp3Durations[idx]!;
          const energyLevels = completeVerifiedMp3Levels(batched.levels, batched.durationMs, durationMs);
          const steps = buildUnifiedRecordingSpeechSteps({ sha256: mp3Hashes[idx]!, durationMs, energyLevels });
          expect(steps?.steps).toHaveLength(Math.ceil(durationMs / 40));
          expect(energyLevels.slice(batched.levels.length).every(frame => frame.level === 0)).toBe(true);
          expect(batched.durationMs).toBe(single!.durationMs);
        }

        // 2. Duplicate recordings + distinct trim/rate/preservePitch options map back independently
        const paramAdapter = new FFmpegAdapter({ ffmpegPath: ffmpegWinPath, ffprobePath: ffprobeWinPath });
        const paramResult = await paramAdapter.prepareDialogueAudioBatch([
          {
            id: 'dup-a',
            sourcePath: mp3Paths[0]!,
            sha256: mp3Hashes[0]!,
            expectedDurationMs: mp3Durations[0]!,
            options: { durationMs: mp3Durations[0]! },
            assertCurrent: () => {},
          },
          {
            id: 'dup-b',
            sourcePath: mp3Paths[0]!,
            sha256: mp3Hashes[0]!,
            expectedDurationMs: mp3Durations[0]!,
            options: { durationMs: mp3Durations[0]! },
            assertCurrent: () => {},
          },
          {
            id: 'trimmed',
            sourcePath: mp3Paths[0]!,
            sha256: mp3Hashes[0]!,
            expectedDurationMs: 200,
            options: { sourceOffsetMs: 120, sourceDurationMs: 200, durationMs: 200 },
            assertCurrent: () => {},
          },
          {
            id: 'fast-pitch',
            sourcePath: mp3Paths[0]!,
            sha256: mp3Hashes[0]!,
            expectedDurationMs: Math.floor(mp3Durations[0]! / 1.2),
            options: { playbackRate: 1.2, preservePitch: true, durationMs: Math.floor(mp3Durations[0]! / 1.2) },
            assertCurrent: () => {},
          },
        ]);
        expect(paramResult.failed.size).toBe(0);
        expect(paramResult.results.get('dup-a')!.levels).toEqual(paramResult.results.get('dup-b')!.levels);
        expect(paramResult.results.get('trimmed')!.levels).toHaveLength(5); // 200ms / 40ms
        expect(paramResult.results.get('trimmed')!.levels[0]!.level).toBeGreaterThan(0); // skipped leading 80ms silence!
        expect(paramResult.results.get('fast-pitch')!.levels.length).toBeLessThan(
          paramResult.results.get('dup-a')!.levels.length,
        );

        // 3. Replace line #18 (index 17) with a corrupt file: MUST isolate #18 and preserve all other 49!
        const corruptPath = path.join(dir, 'corrupt-18.mp3');
        const corruptBytes = Buffer.from('NOT-A-VALID-MP3-CORRUPT-PAYLOAD-18', 'utf8');
        await writeFile(corruptPath, corruptBytes);
        const corruptHash = createHash('sha256').update(corruptBytes).digest('hex');

        const corruptAdapter = new FFmpegAdapter({ ffmpegPath: ffmpegWinPath, ffprobePath: ffprobeWinPath });
        const mixedItems = cleanItems.map((item, i) =>
          i === 17
            ? { ...item, sourcePath: corruptPath, sha256: corruptHash, expectedDurationMs: 400 }
            : item,
        );
        const isolated = await corruptAdapter.prepareDialogueAudioBatch(mixedItems);
        expect(isolated.results.size).toBe(49);
        expect(isolated.failed.size).toBe(1);
        expect(isolated.failed.has('line-18')).toBe(true);
        expect(isolated.results.has('line-18')).toBe(false);
        // Binary split uses far fewer than 50 spawns!
        expect(isolated.ffmpegSpawns).toBeLessThan(20);
        expect(isolated.results.get('line-1')!.levels).toEqual(cleanResult.results.get('line-1')!.levels);
        expect(isolated.results.get('line-50')!.levels).toEqual(cleanResult.results.get('line-50')!.levels);

        // After fixing line #18 and retrying the full 50-item batch, ONLY line #18 decodes (1 spawn, 49 cache hits)!
        const repairedResult = await corruptAdapter.prepareDialogueAudioBatch(cleanItems);
        expect(repairedResult.results.size).toBe(50);
        expect(repairedResult.failed.size).toBe(0);
        expect(repairedResult.ffmpegSpawns).toBe(1);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it.each([40, 900])('rejects a truncated %ims decode of a one-second recording', async (actualMs) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'panda-w03b-trunc-'));
    try {
      const dummyA = path.join(dir, 'a.mp3');
      await writeFile(dummyA, Buffer.from('fake-mp3-a'));
      const runner: ProcessRunner = {
        run: vi.fn(async (_cmd, args) => {
          const outFile = args.at(-1)!;
          const pcm = new Float32Array(actualMs * 48 * 2).fill(0.2);
          await writeFile(outFile, Buffer.from(pcm.buffer));
          return { code: 0, signal: null, stdout: '', stderr: '' };
        }),
      };
      const adapter = new FFmpegAdapter({ ffmpegPath: 'ffmpeg', runner });
      const res = await adapter.prepareDialogueAudioBatch([
        {
          id: 'truncated-line',
          sourcePath: dummyA,
          sha256: 't'.repeat(64),
          expectedDurationMs: 1_000,
          options: { durationMs: 1_000 },
          assertCurrent: () => {},
        },
      ]);
      expect(res.results.size).toBe(0);
      expect(res.failed.get('truncated-line')?.reason).toBe('truncated-output');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps successful siblings when one output is absent and retries just that file', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'panda-missing-output-'));
    try {
      const paths = [0, 1, 2].map(i => path.join(dir, i + '.mp3'));
      await Promise.all(paths.map(file => writeFile(file, 'fixture')));
      const batches: number[] = [];
      const runner: ProcessRunner = { run: async (_, args) => {
        const outputs = args.filter(arg => arg.endsWith('.f32'));
        batches.push(outputs.length);
        for (const [i, output] of outputs.entries()) {
          if (outputs.length > 1 && i !== 1) await writeFile(output, Buffer.alloc(38400));
        }
        return { code: 0, signal: null, stdout: '', stderr: '' };
      }};
      const result = await new FFmpegAdapter({ runner }).prepareDialogueAudioBatch(
        paths.map((sourcePath, i) => ({ id: String(i), sourcePath, sha256: String(i).repeat(64),
          expectedDurationMs: 100, assertCurrent: () => {} })));
      expect([...result.results.keys()]).toEqual(['0', '2']);
      expect([...result.failed.keys()]).toEqual(['1']);
      expect(batches).toEqual([3, 1]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('stops splitting immediately on missing ffmpeg tool or mid-batch AbortSignal and cleans temp directories', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'panda-w03b-stop-'));
    const tempBase = await mkdtemp(path.join(tmpdir(), 'panda-w03b-tmp-'));
    try {
      const files: BatchDialogueAudioItem[] = [];
      for (let i = 0; i < 8; i++) {
        const p = path.join(dir, `f-${i}.mp3`);
        await writeFile(p, Buffer.from(`mp3-${i}`));
        files.push({
          id: `f-${i}`,
          sourcePath: p,
          sha256: createHash('sha256').update(`mp3-${i}`).digest('hex'),
          expectedDurationMs: 500,
          options: { durationMs: 500 },
          assertCurrent: () => {},
        });
      }

      // 1. Tool missing (ENOENT): MUST stop after 1 attempt — ZERO binary splits!
      const missingRunner: ProcessRunner = {
        run: vi.fn(async () => {
          const err = Object.assign(new Error('spawn nonexistent ENOENT'), { code: 'ENOENT' });
          throw err;
        }),
      };
      const missingAdapter = new FFmpegAdapter({ ffmpegPath: 'nonexistent-ffmpeg', runner: missingRunner });
      const missingRes = await missingAdapter.prepareDialogueAudioBatch(files, undefined, tempBase);
      expect(missingRes.ffmpegSpawns).toBe(1);
      expect(missingRes.abortedReason).toBe('tool-missing');
      expect(missingRes.results.size).toBe(0);
      expect(missingRes.failed.size).toBe(8);
      expect(await readdir(tempBase)).toEqual([]);

      // 1b. Disk full error in FFmpeg stderr: MUST stop after 1 attempt — ZERO binary splits!
      const diskFullRunner: ProcessRunner = {
        run: vi.fn(async () => ({
          code: 1,
          signal: null,
          stdout: '',
          stderr: 'av_interleaved_write_frame(): No space left on device',
        })),
      };
      const diskFullAdapter = new FFmpegAdapter({ ffmpegPath: 'ffmpeg', runner: diskFullRunner });
      const diskFullRes = await diskFullAdapter.prepareDialogueAudioBatch(files, undefined, tempBase);
      expect(diskFullRes.ffmpegSpawns).toBe(1);
      expect(diskFullRes.abortedReason).toBe('disk-error');
      expect(diskFullRes.failed.size).toBe(8);
      expect(await readdir(tempBase)).toEqual([]);

      // 2. AbortSignal mid-batch: MUST stop immediately, clean temp dir, and reject with AbortError!
      const controller = new AbortController();
      const cancelRunner: ProcessRunner = {
        run: vi.fn(async () => {
          controller.abort(new DOMException('cancelled by user', 'AbortError'));
          return { code: 1, signal: 'SIGTERM' as const, stdout: '', stderr: 'aborted' };
        }),
      };
      const cancelAdapter = new FFmpegAdapter({ ffmpegPath: 'ffmpeg', runner: cancelRunner });
      await expect(
        cancelAdapter.prepareDialogueAudioBatch(files, controller.signal, tempBase),
      ).rejects.toThrow();
      expect(cancelRunner.run).toHaveBeenCalledTimes(1);
      expect(await readdir(tempBase)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await rm(tempBase, { recursive: true, force: true });
    }
  });
});
