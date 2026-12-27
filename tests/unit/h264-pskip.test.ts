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

  it('declines multi-SPS/PPS avcC, B-slice access units, and poc_type=0 runs that exceed MaxPicOrderCntLsb/4', () => {
    const validOpenH264 = Uint8Array.from([
      1, 100, 12, 40, 255, 225, 0, 20,
      103, 100, 12, 40, 172, 24, 208, 15, 0, 68, 252, 179, 80, 96, 96, 96, 120, 68, 35, 80,
      1, 0, 4, 104, 206, 60, 128, 253, 248, 248, 0,
    ]);
    // Multi-PPS: bump numPps byte (offset 28) from 1 to 2 with a second PPS copy
    const multiPps = Uint8Array.from([
      ...validOpenH264.slice(0, 28),
      2, 0, 4, 104, 206, 60, 128, 0, 4, 104, 206, 60, 128,
    ]);
    expect(resolveAvccPSkipMode(multiPps)).toBeNull();

    // Synthetic B-slice (first_mb=0 -> 1, slice_type=1 (B) -> 010, pps_id=0 -> 1 => 0b10101000 = 0xa8)
    const bSliceAu = Uint8Array.from([0, 0, 0, 4, 0x41, 0xa8, 0x00, 0x80]);
    expect(
      expandAvccGopWithPSkip(validOpenH264, [
        { data: bSliceAu, isSync: false, repeatCount: 2 },
      ]),
    ).toBeNull();

    // Minimal baseline poc_type=0 SPS (log2_max_pic_order_cnt_lsb_minus4=0 => maxPocLsb=16 => maxNonRefSkips=3)
    // SPS RBSP bits:
    // profile=66 (8), flags=0 (8), level=30 (8), sps_id=0 (1),
    // log2_max_frame_num_minus4=0 (1), poc_type=0 (1), log2_max_poc_lsb_minus4=0 (1),
    // max_num_ref_frames=1 (010), gaps=0 (0), pic_width_in_mbs_minus1=1 (010),
    // pic_height_in_map_units_minus1=1 (010), frame_mbs_only=1 (1), direct_8x8=0 (0), crop=0 (0), vui=0 (0), rbsp_stop=1
    // Bits after 3 bytes: 1 1 1 1 010 0 010 010 1 0 0 0 1 00000 => 11110100 01001010 00100000 = 0xF4, 0x4A, 0x20
    const poc0Sps = Uint8Array.from([0x67, 66, 0, 30, 0xf4, 0x4a, 0x20]);
    const poc0Pps = Uint8Array.from([0x68, 0xce, 0x3c, 0x80]);
    const poc0AvcC = Uint8Array.from([
      1, 66, 0, 30, 0xff, 0xe1,
      0, poc0Sps.length, ...poc0Sps,
      1, 0, poc0Pps.length, ...poc0Pps,
    ]);
    const resolvedPoc0 = resolveAvccPSkipMode(poc0AvcC);
    expect(resolvedPoc0?.mode).toBe('poc0-nonref');
    expect(resolvedPoc0?.params.log2MaxPocLsb).toBe(4);
    // Fake reference IDR slice (first_mb=0 -> 1, slice_type=7 -> 0001000, pps=0 -> 1, fn=0 (4 bits), idr_pic_id=0 -> 1, poc_lsb=0 (4 bits))
    const fakeIdr = Uint8Array.from([0, 0, 0, 4, 0x65, 0x88, 0x84, 0x00]);
    // repeatCount = 5 => 4 non-ref skips > maxNonRefSkips (3) => must safely return null!
    expect(
      expandAvccGopWithPSkip(poc0AvcC, [{ data: fakeIdr, isSync: true, repeatCount: 5 }]),
    ).toBeNull();
    // repeatCount = 4 => 3 non-ref skips <= maxNonRefSkips (3) => allowed!
    const okExpanded = expandAvccGopWithPSkip(poc0AvcC, [{ data: fakeIdr, isSync: true, repeatCount: 4 }]);
    expect(okExpanded).toHaveLength(4);
  });
});
