import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { convertRgbaToI420, createMotionRaster } from '../../src/export-renderer/motion-raster';
import { EncoderTrackPolicy } from '../../src/export-renderer/encoder-track-policy';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { buildFaststartMp4, concatIndependentMp4Files } from '../../src/main/services/mp4-muxer';
import { matchSegmentSlots, runIndependentMp4, softwareSegmentEncoding } from '../../src/main/services/export-independent-mp4';
import { parseMp4VideoFile } from '../../src/main/services/mp4-inspector';
import { expandAvccGopWithPSkip } from '../../src/shared/h264-pskip';

const execFileAsync = promisify(execFile);
const FFMPEG = process.platform === 'win32'
  ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe')
  : 'ffmpeg';
const FFPROBE = process.platform === 'win32'
  ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe')
  : 'ffprobe';

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function computeSsim(a: Uint8Array, b: Uint8Array): number {
  const n = a.length;
  let meanA = 0;
  let meanB = 0;
  for (let i = 0; i < n; i++) {
    meanA += a[i]!;
    meanB += b[i]!;
  }
  meanA /= n;
  meanB /= n;
  let varA = 0;
  let varB = 0;
  let cov = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i]! - meanA;
    const db = b[i]! - meanB;
    varA += da * da;
    varB += db * db;
    cov += da * db;
  }
  varA /= n;
  varB /= n;
  cov /= n;
  const c1 = (0.01 * 255) ** 2;
  const c2 = (0.03 * 255) ** 2;
  return ((2 * meanA * meanB + c1) * (2 * cov + c2)) / ((meanA * meanA + meanB * meanB + c1) * (varA + varB + c2));
}

describe('#2729: direct I420 camera synthesis, adaptive HW/SW dual-track policy & libx264 superfast CAVLC pipe', () => {
  it('converts motion-raster RGBA directly to BT.601 studio-range planar I420 with SSIM >= 0.9999 and rejects odd dimensions cleanly', () => {
    const width = 64;
    const height = 48;
    const rgba = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const off = (y * width + x) * 4;
        rgba[off] = (x * 4) & 0xff;
        rgba[off + 1] = (y * 5) & 0xff;
        rgba[off + 2] = ((x + y) * 2) & 0xff;
        rgba[off + 3] = 255;
      }
    }

    const i420 = convertRgbaToI420(rgba, width, height);
    expect(i420.byteLength).toBe((width * height * 3) / 2);

    // Reference floating-point BT.601 studio range Y plane
    const refY = new Uint8Array(width * height);
    for (let i = 0; i < width * height; i++) {
      const r = rgba[i * 4]!;
      const g = rgba[i * 4 + 1]!;
      const b = rgba[i * 4 + 2]!;
      refY[i] = Math.round(16 + 0.257 * r + 0.504 * g + 0.098 * b);
    }
    const yPlane = i420.subarray(0, width * height);
    expect(computeSsim(yPlane, refY)).toBeGreaterThanOrEqual(0.9999);

    // MotionRaster exposes reusable in-place I420 buffer on even sizes and returns undefined on odd sizes
    const evenRaster = createMotionRaster(16, 16)!;
    const firstI420 = evenRaster.toI420();
    const secondI420 = evenRaster.toI420();
    expect(firstI420).toBeDefined();
    expect(firstI420!.byteLength).toBe(16 * 16 * 1.5);
    expect(secondI420).toBe(firstI420); // zero per-frame allocation!

    const oddRaster = createMotionRaster(15, 16)!;
    expect(oddRaster.toI420()).toBeUndefined();
  });

  it('selects CAVLC Baseline first on HW, demotes HW mid-job on failure without startup speedtests, and resets on environment change', () => {
    const policy = new EncoderTrackPolicy();
    const envA = 'gpu-vendor-a:driver-1';
    const profileKey = '1920x1080@24:6000';

    // 1. Candidate ordering prefers CAVLC Baseline first on HW so P-Skip succeeds on GOP 0
    const initial = policy.getCandidates('28', envA, profileKey, 'job-1');
    expect(initial[0]).toMatchObject({ codec: 'avc1.420028', hardwareAccelerated: true });
    expect(initial.some((c) => !c.hardwareAccelerated && c.codec === 'avc1.420028')).toBe(true);

    // 2. Runtime HW failure mid-job immediately demotes HW for that job
    policy.recordHardwareFailure('job-1', envA, profileKey, 'encoder-crash');
    const afterFailSameJob = policy.getCandidates('28', envA, profileKey, 'job-1');
    expect(afterFailSameJob.every((c) => !c.hardwareAccelerated)).toBe(true);

    // 3. Sustained slower HW throughput demotes HW for subsequent jobs on same device
    policy.recordSegmentPerformance({ env: envA, profileKey, hardwareAccelerated: true, frames: 48, encodeMs: 800, pskipSupported: false });
    policy.recordSegmentPerformance({ env: envA, profileKey, hardwareAccelerated: false, frames: 48, encodeMs: 120, pskipSupported: true });
    const nextJobSameEnv = policy.getCandidates('28', envA, profileKey, 'job-2');
    expect(nextJobSameEnv[0]!.hardwareAccelerated).toBe(false);

    // 4. Environment/driver change cleanly re-enables HW evaluation for the new device
    const envB = 'gpu-vendor-a:driver-2';
    const newEnvCandidates = policy.getCandidates('28', envB, profileKey, 'job-3');
    expect(newEnvCandidates[0]!.hardwareAccelerated).toBe(true);
  });

  it('keeps default B-frame and no-reorder cache entries separate from CAVLC', async () => {
    const layout = [{ from: 0, count: 3, cacheKey: 'same', name: 'segment-000.mp4' }];
    const mode = softwareSegmentEncoding(true, true, 'cavlc');
    const variants = await Promise.all([true, false, mode, { ...mode, yuv420p: false },
      { ...mode, preset: 'faster' as const }].map(value => matchSegmentSlots('.', layout, value, 0)));
    expect(variants.map(v => v.reordered)).toEqual([true, false, false, false, false]);
    expect(new Set(variants.map(v => v.matches[0]!.key)).size).toBe(variants.length);
  });

  it('encodes bounded-memory yuv420p I420 stream via libx264 superfast CAVLC compatible with P-Skip expansion and strict FFmpeg decode', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'panda-x264-i420-'));
    tempDirs.push(dir);

    const adapter = new FFmpegAdapter({ ffmpegPath: FFMPEG, ffprobePath: FFPROBE });
    const width = 160;
    const height = 96;
    const uniqueFrames = 3;
    const outPath = path.join(dir, 'segment-000.mp4');

    const frames: Uint8Array[] = [];
    for (let f = 0; f < uniqueFrames; f++) {
      const rgba = new Uint8Array(width * height * 4);
      for (let i = 0; i < width * height; i++) {
        rgba[i * 4] = (40 + f * 60) & 0xff;
        rgba[i * 4 + 1] = 120;
        rgba[i * 4 + 2] = (200 - f * 40) & 0xff;
        rgba[i * 4 + 3] = 255;
      }
      frames.push(convertRgbaToI420(rgba, width, height));
    }

    // Use the production planner, encoder and packet-clock validator together.
    const signal = new AbortController().signal;
    await runIndependentMp4({
      layout: [0, 1].map(n => ({ name: 'segment-00' + n + '.mp4', cacheKey: 'sample' + n,
        from: n * uniqueFrames, count: uniqueFrames })),
      directory: dir, outputPath: path.join(dir, 'original.mp4'), cacheRoot: dir, cachePlan: { slotLimit: 0, writes: 0 },
      profile: { width, height, fps: 24, quality: 'standard', videoBitrateKbps: 1200,
        ...softwareSegmentEncoding(true, true, 'cavlc') },
      adapter, signal, verifyRoute: () => true, fs: { cleanupFinalOutputStaging: async () => {} },
      async render(io) {
        for (const [index, frame] of [...frames, ...frames].entries()) {
          if (!await io.skip(index)) await io.write(index, frame);
        }
      },
    });

    const bytes = Uint8Array.from(await readFile(outPath));
    const parsed = parseMp4VideoFile(bytes);
    expect(parsed.samples.length).toBe(uniqueFrames);
    // Must be CAVLC-compatible for zero-encode P-Skip expansion!
    const runs = parsed.samples.map((s) => ({
      data: bytes.subarray(s.offset, s.offset + s.size),
      isSync: s.isSync,
      repeatCount: 8,
    }));
    const expanded = expandAvccGopWithPSkip(parsed.avcC, runs, 1000);
    expect(expanded).not.toBeNull();
    expect(expanded!.length).toBe(24);

    const packed = buildFaststartMp4({ video: {
      width, height, fps: 24, timescale: 24000, avcC: parsed.avcC, samples: expanded!,
    } });
    const joined = path.join(dir, 'expanded.mp4');
    const names = ['a.mp4', 'b.mp4'];
    await concatIndependentMp4Files({
      directory: dir, outputPath: joined, fps: 24, names, frameCounts: [24, 24],
      inMemorySegments: new Map(names.map(name => [name, packed])),
    }, signal);
    await adapter.inspectIndependentMp4(joined, { width, height, fps: 24, frameCount: 48,
      keyFrames: [0, 24], reordered: false }, signal);
    // Decode the expanded holds across the actual join, not the three original frames.
    const { stdout, stderr } = await execFileAsync(FFMPEG, [
      '-v', 'error', '-xerror', '-err_detect', 'explode',
      '-i', joined, '-f', 'framemd5', '-',
    ], { timeout: 15_000 });
    expect(stderr.trim()).toBe('');
    const hashes = stdout.split(/\r?\n/).filter(line => /^0,/.test(line)).map(line => line.split(',').at(-1));
    expect(hashes).toHaveLength(48);
    expect(new Set(hashes.slice(0, 24)).size).toBe(3);
    expect(hashes.slice(0, 24)).toEqual(hashes.slice(24));
    for (let i = 0; i < 48; i += 8) expect(new Set(hashes.slice(i, i + 8)).size).toBe(1);
  });

  it('produces exact studio-range BT.709 Y/U/V endpoints for HD frames and never emits conflicting -bf 3 with cavlc=true', async () => {
    const whiteRgba = new Uint8Array(4 * 4 * 4).fill(255);
    const white709 = convertRgbaToI420(whiteRgba, 4, 4, undefined, 'bt709');
    expect(white709[0]).toBe(235);
    expect(white709[16]).toBe(128);
    expect(white709[20]).toBe(128);

    const blackRgba = new Uint8Array(4 * 4 * 4);
    for (let i = 3; i < blackRgba.length; i += 4) blackRgba[i] = 255;
    const black709 = convertRgbaToI420(blackRgba, 4, 4, undefined, 'bt709');
    expect(black709[0]).toBe(16);
    expect(black709[16]).toBe(128);
    expect(black709[20]).toBe(128);

    const dir = await mkdtemp(path.join(tmpdir(), 'panda-cavlc-reordered-'));
    tempDirs.push(dir);
    const adapter = new FFmpegAdapter({ ffmpegPath: FFMPEG, ffprobePath: FFPROBE });
    const outPath = path.join(dir, 'segment-001.mp4');
    // Passing cavlc: true alongside reordered: true must force -bf 0 (Baseline forbids B-frames).
    const frame = convertRgbaToI420(new Uint8Array(64 * 64 * 4).fill(180), 64, 64, undefined, 'bt601');
    await adapter.encodeIndependentMp4Segment(
      {
        outputPath: outPath,
        fps: 24,
        frameCount: 2,
        quality: 'standard',
        videoBitrateKbps: 800,
        preset: 'superfast',
        cavlc: true,
        reordered: true,
        rawVideo: { width: 64, height: 64, pixelFormat: 'yuv420p' },
      },
      Readable.from([frame, frame]),
      new AbortController().signal,
    );
    const bytes = Uint8Array.from(await readFile(outPath));
    expect(parseMp4VideoFile(bytes).samples.length).toBe(2);
  });
});
