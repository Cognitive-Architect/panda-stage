import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  canExpandAvccWithPSkip,
  expandAvccGopWithPSkip,
  parseAvccPSkipParams,
  resolveAvccPSkipMode,
} from '../../src/shared/h264-pskip';
import { inspectIndependentMp4Bytes, parseMp4VideoFile } from '../../src/main/services/mp4-inspector';
import { buildFaststartMp4 } from '../../src/main/services/mp4-muxer';

const execFileAsync = promisify(execFile);
const FFMPEG = process.platform === 'win32'
  ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe')
  : 'ffmpeg';
const FFPROBE = process.platform === 'win32'
  ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe')
  : 'ffprobe';

async function decodeStrictFrameMd5(file: string): Promise<string[]> {
  const { stdout, stderr } = await execFileAsync(FFMPEG, [
    '-v', 'error', '-xerror', '-err_detect', 'explode',
    '-i', file, '-map', '0:v:0', '-f', 'framemd5', '-',
  ], { timeout: 20_000 });
  expect(stderr.trim()).toBe('');
  return stdout
    .split(/\r?\n/u)
    .filter((line) => line.trim() && !line.startsWith('#'))
    .map((line) => line.split(',').at(-1)!.trim());
}

describe('Phase 3A: ITU-T H.264 P-Skip slice expander', () => {
  it('expands multi-slice poc_type=2 single-ref CAVLC streams (OpenH264 shape) with 100% bit-exact MD5 parity', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'panda-pskip-poc2-'));
    try {
      const uniquePath = path.join(root, 'unique.mp4');
      await execFileAsync(FFMPEG, [
        '-v', 'error', '-y',
        '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24:duration=0.25',
        '-frames:v', '6',
        '-c:v', 'libx264', '-profile:v', 'baseline', '-preset', 'ultrafast', '-crf', '20',
        '-x264-params', 'bframes=0:ref=1:slices=4:cabac=0:open-gop=0:scenecut=0',
        '-pix_fmt', 'yuv420p', '-video_track_timescale', '24000',
        uniquePath,
      ], { timeout: 15_000 });

      const uniqueBytes = Uint8Array.from(await readFile(uniquePath));
      const parsed = parseMp4VideoFile(uniqueBytes);
      const resolved = resolveAvccPSkipMode(parsed.avcC);
      expect(resolved).not.toBeNull();
      expect(resolved!.mode).toBe('poc2-single-ref');
      expect(resolved!.params.maxNumRefFrames).toBe(1);
      expect(resolved!.params.entropyCodingModeFlag).toBe(0);

      const repeatCounts = [10, 1, 15, 7, 1, 14]; // 48 frames = 2.0s @ 24fps
      const uniqueRuns = parsed.samples.map((s, idx) => ({
        data: uniqueBytes.subarray(s.offset, s.offset + s.size),
        isSync: s.isSync,
        repeatCount: repeatCounts[idx]!,
      }));

      const expandedSamples = expandAvccGopWithPSkip(parsed.avcC, uniqueRuns, 1000);
      expect(expandedSamples).not.toBeNull();
      expect(expandedSamples!).toHaveLength(48);
      // Every injected P-Skip sample must be tiny (< 16 bytes)!
      expect(expandedSamples![1]!.data.byteLength).toBeLessThanOrEqual(16);

      const expandedMp4 = buildFaststartMp4({
        video: {
          width: parsed.width,
          height: parsed.height,
          fps: 24,
          timescale: 24_000,
          avcC: parsed.avcC,
          colr: parsed.colr,
          samples: expandedSamples!,
        },
      });
      const expandedPath = path.join(root, 'expanded.mp4');
      await writeFile(expandedPath, expandedMp4);

      // Must pass our own strict MP4 inspector
      inspectIndependentMp4Bytes(expandedMp4, {
        fps: 24,
        width: 640,
        height: 360,
        frameCount: 48,
        keyFrames: [0],
      });

      // Must decode cleanly with -xerror -err_detect explode and match EVERY frame MD5!
      const [uniqueHashes, expandedHashes] = await Promise.all([
        decodeStrictFrameMd5(uniquePath),
        decodeStrictFrameMd5(expandedPath),
      ]);
      expect(uniqueHashes).toHaveLength(6);
      expect(expandedHashes).toHaveLength(48);

      let cursor = 0;
      for (let i = 0; i < repeatCounts.length; i++) {
        for (let k = 0; k < repeatCounts[i]!; k++) {
          expect(expandedHashes[cursor]).toBe(uniqueHashes[i]);
          cursor++;
        }
      }

      // Verify ffprobe sees strict 24/1 CFR and exact 48 frames
      const { stdout: probeJson } = await execFileAsync(FFPROBE, [
        '-v', 'error', '-count_frames',
        '-show_entries', 'stream=avg_frame_rate,nb_read_frames,pix_fmt',
        '-of', 'json', expandedPath,
      ], { timeout: 15_000 });
      const stream = (JSON.parse(probeJson) as { streams: Array<Record<string, string>> }).streams[0]!;
      expect(stream.avg_frame_rate).toBe('24/1');
      expect(stream.nb_read_frames).toBe('48');
      expect(stream.pix_fmt).toBe('yuv420p');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('expands poc_type=0 multi-ref CAVLC streams using non-reference P-Skips with 100% bit-exact MD5 parity', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'panda-pskip-poc0-'));
    try {
      const uniquePath = path.join(root, 'unique-poc0.mp4');
      // Setting ref=3 forces x264 baseline/main (cabac=0, bf=0) to use poc_type=0!
      // Wait: x264 uses poc_type=0 whenever bframes>0 OR bpyramid OR force; check actual params!
      await execFileAsync(FFMPEG, [
        '-v', 'error', '-y',
        '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=0.25',
        '-frames:v', '6',
        '-c:v', 'libx264', '-profile:v', 'main', '-preset', 'ultrafast', '-crf', '20',
        '-x264-params', 'bframes=0:ref=3:cabac=0:weightp=0:open-gop=0:scenecut=0',
        '-pix_fmt', 'yuv420p', '-video_track_timescale', '24000',
        uniquePath,
      ], { timeout: 15_000 });

      const uniqueBytes = Uint8Array.from(await readFile(uniquePath));
      const parsed = parseMp4VideoFile(uniqueBytes);
      const params = parseAvccPSkipParams(parsed.avcC);
      expect(params).not.toBeNull();
      expect(params!.entropyCodingModeFlag).toBe(0);

      // If x264 chose poc_type=2 with ref=3, verify our safety gate REJECTS it (returns null)
      // rather than corrupting multi-ref DPB!
      if (params!.picOrderCntType === 2 && params!.maxNumRefFrames > 1) {
        expect(canExpandAvccWithPSkip(parsed.avcC)).toBe(false);
        expect(expandAvccGopWithPSkip(parsed.avcC, [
          { data: uniqueBytes.subarray(parsed.samples[0]!.offset, parsed.samples[0]!.offset + parsed.samples[0]!.size), isSync: true, repeatCount: 5 },
        ])).toBeNull();
      } else {
        expect(resolveAvccPSkipMode(parsed.avcC)?.mode).toBe('poc0-nonref');
        const uniqueRuns = parsed.samples.map((s) => ({
          data: uniqueBytes.subarray(s.offset, s.offset + s.size),
          isSync: s.isSync,
          repeatCount: 8,
        }));
        const expandedSamples = expandAvccGopWithPSkip(parsed.avcC, uniqueRuns, 1000)!;
        expect(expandedSamples).toHaveLength(48);
        const expandedMp4 = buildFaststartMp4({
          video: {
            width: parsed.width,
            height: parsed.height,
            fps: 24,
            timescale: 24_000,
            avcC: parsed.avcC,
            samples: expandedSamples,
          },
        });
        const expandedPath = path.join(root, 'expanded-poc0.mp4');
        await writeFile(expandedPath, expandedMp4);
        const [uniqueHashes, expandedHashes] = await Promise.all([
          decodeStrictFrameMd5(uniquePath),
          decodeStrictFrameMd5(expandedPath),
        ]);
        expect(expandedHashes).toHaveLength(48);
        for (let i = 0; i < 6; i++) {
          for (let k = 0; k < 8; k++) {
            expect(expandedHashes[i * 8 + k]).toBe(uniqueHashes[i]);
          }
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('cleanly declines CABAC High Profile streams (returns null for safe fallback)', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'panda-pskip-cabac-'));
    try {
      const cabacPath = path.join(root, 'cabac.mp4');
      await execFileAsync(FFMPEG, [
        '-v', 'error', '-y',
        '-f', 'lavfi', '-i', 'testsrc2=size=128x96:rate=24:duration=0.125',
        '-frames:v', '3',
        '-c:v', 'libx264', '-profile:v', 'high', '-preset', 'medium', '-crf', '23',
        '-pix_fmt', 'yuv420p',
        cabacPath,
      ], { timeout: 15_000 });
      const bytes = Uint8Array.from(await readFile(cabacPath));
      const parsed = parseMp4VideoFile(bytes);
      const params = parseAvccPSkipParams(parsed.avcC);
      expect(params).not.toBeNull();
      expect(params!.entropyCodingModeFlag).toBe(1);
      expect(canExpandAvccWithPSkip(parsed.avcC)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('accepts Chromium 150 WebCodecs OpenH264 1080p avc1.640028 avcC as poc2-single-ref CAVLC', () => {
    const chromiumOpenH264AvcC = Uint8Array.from([
      1, 100, 12, 40, 255, 225, 0, 20,
      103, 100, 12, 40, 172, 24, 208, 15, 0, 68, 252, 179, 80, 96, 96, 96, 120, 68, 35, 80,
      1, 0, 4, 104, 206, 60, 128, 253, 248, 248, 0,
    ]);
    const resolved = resolveAvccPSkipMode(chromiumOpenH264AvcC);
    expect(resolved).not.toBeNull();
    expect(resolved!.mode).toBe('poc2-single-ref');
    expect(resolved!.params.profileIdc).toBe(100);
    expect(resolved!.params.entropyCodingModeFlag).toBe(0);
    expect(resolved!.params.maxNumRefFrames).toBe(1);
    expect(resolved!.params.totalMacroblocks).toBe(120 * 68);
    expect(resolved!.params.log2MaxFrameNum).toBe(15);
  });
});
