import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  inspectIndependentMp4Bytes,
  parseMp4VideoFile,
} from '../../src/main/services/mp4-inspector';
import {
  buildFaststartMp4,
  concatIndependentMp4Files,
  parseMp4AudioFile,
} from '../../src/main/services/mp4-muxer';

const execFileAsync = promisify(execFile);
const FFMPEG = process.platform === 'win32'
  ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe')
  : 'ffmpeg';
const FFPROBE = process.platform === 'win32'
  ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe')
  : 'ffprobe';

async function generateTestSegment(
  outputPath: string,
  opts: { width: number; height: number; fps: number; frames: number; bf: number; freq?: number },
) {
  const durationSec = (opts.frames / opts.fps).toFixed(6);
  await execFileAsync(FFMPEG, [
    '-v', 'error', '-y',
    '-f', 'lavfi', '-i', `testsrc2=size=${opts.width}x${opts.height}:rate=${opts.fps}:duration=${durationSec}`,
    '-frames:v', String(opts.frames),
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23',
    '-pix_fmt', 'yuv420p',
    '-g', String(opts.fps * 2),
    '-bf', String(opts.bf),
    '-x264-params', 'open-gop=0:scenecut=0',
    '-video_track_timescale', String(opts.fps * 1000),
    outputPath,
  ], { timeout: 15_000 });
}

async function decodeFrameMd5(file: string): Promise<string[]> {
  const { stdout } = await execFileAsync(FFMPEG, [
    '-v', 'error', '-xerror', '-err_detect', 'explode',
    '-i', file, '-map', '0:v:0', '-f', 'framemd5', '-',
  ], { timeout: 15_000 });
  return stdout.split(/\r?\n/u).filter((line) => line.trim() && !line.startsWith('#'));
}

describe('Phase 1A/1B: In-process MP4 inspector & single-pass +faststart muxer', () => {
  it.each([0, 3])('inspects real H.264 MP4 segment in-process with exact IDR, clock, and yuv420p verification (bf=%d)', async (bf) => {
    const root = await mkdtemp(path.join(tmpdir(), `panda-mp4-inspect-bf${bf}-`));
    try {
      const seg = path.join(root, 'segment-000.mp4');
      await generateTestSegment(seg, { width: 128, height: 96, fps: 24, frames: 24, bf });
      const bytes = Uint8Array.from(await readFile(seg));

      const started = performance.now();
      const parsed = parseMp4VideoFile(bytes);
      const observedRates: number[] = [];
      const sig = inspectIndependentMp4Bytes(bytes, {
        fps: 24,
        width: 128,
        height: 96,
        frameCount: 24,
        keyFrames: [0],
        reordered: bf > 0,
        observeVideoBitrateKbps: (kbps) => observedRates.push(kbps),
      });
      const elapsedMs = performance.now() - started;

      expect(parsed.width).toBe(128);
      expect(parsed.height).toBe(96);
      expect(parsed.timescale).toBe(24_000);
      expect(parsed.chromaFormatIdc).toBe(1);
      expect(parsed.bitDepthLuma).toBe(8);
      expect(parsed.samples).toHaveLength(24);
      expect(sig).toContain(parsed.avcCSha256);
      const pack = (width: number, avcC: Uint8Array, prefix?: Uint8Array) => buildFaststartMp4({ video: {
        width, height: 96, fps: 24, timescale: parsed.timescale, avcC,
        samples: parsed.samples.map((s, index) => {
          const data = bytes.subarray(s.offset, s.offset + s.size);
          return { data: prefix && !index ? Buffer.concat([prefix, data]) : data,
            duration: s.duration, ctsOffset: s.pts - s.dts, isSync: s.isSync };
        }),
      } });
      const verify = (blob: Uint8Array, width = 128) => inspectIndependentMp4Bytes(blob, {
        fps: 24, width, height: 96, frameCount: 24, keyFrames: [0], reordered: bf > 0,
      });
      // The first parameter set need not describe the pictures in use.
      const spsBytes = new DataView(parsed.avcC.buffer, parsed.avcC.byteOffset).getUint16(6);
      const multiple = Buffer.concat([parsed.avcC.subarray(0, 8 + spsBytes), parsed.avcC.subarray(6)]);
      multiple[5] = (multiple[5]! & 0xe0) | 2;
      expect(() => verify(pack(128, multiple))).toThrow(/multiple SPS/u);
      const inline = Buffer.alloc(4 + spsBytes);
      inline.writeUInt32BE(spsBytes);
      inline.set(parsed.avcC.subarray(8, 8 + spsBytes), 4);
      expect(() => verify(pack(128, parsed.avcC, inline))).toThrow(/In-band SPS/u);
      expect(() => verify(pack(64, parsed.avcC), 64)).toThrow(/dimensions/u);
      expect(observedRates[0]).toBeGreaterThan(0);
      expect(elapsedMs).toBeLessThan(25);

      // Wrong frame count must fail.
      expect(() => inspectIndependentMp4Bytes(bytes, {
        fps: 24, width: 128, height: 96, frameCount: 25, keyFrames: [0], reordered: bf > 0,
      })).toThrow();

      // Tampering first VCL NAL unit from IDR (type 5) to non-IDR (type 1) must fail.
      const tampered = bytes.slice();
      const s0 = parsed.samples[0]!;
      let cursor = s0.offset;
      const end = s0.offset + s0.size;
      let flipped = false;
      while (cursor + parsed.nalLengthSize < end) {
        let len = 0;
        for (let i = 0; i < parsed.nalLengthSize; i++) len = len * 256 + tampered[cursor + i]!;
        cursor += parsed.nalLengthSize;
        const nalType = tampered[cursor]! & 0x1f;
        if (nalType === 5) {
          tampered[cursor] = (tampered[cursor]! & 0xe0) | 1;
          flipped = true;
          break;
        }
        cursor += len;
      }
      expect(flipped).toBe(true);
      expect(() => inspectIndependentMp4Bytes(tampered, {
        fps: 24, width: 128, height: 96, frameCount: 24, keyFrames: [0], reordered: bf > 0,
      })).toThrow(/IDR/u);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([0, 3])('concatenates independent H.264 segments in-process into bit-exact +faststart MP4 (bf=%d)', async (bf) => {
    const root = await mkdtemp(path.join(tmpdir(), `panda-mp4-concat-bf${bf}-`));
    try {
      const counts = [24, 13, 11];
      const names = counts.map((_, i) => `segment-${String(i).padStart(3, '0')}.mp4`);
      for (let i = 0; i < counts.length; i++) {
        await generateTestSegment(path.join(root, names[i]!), {
          width: 128, height: 96, fps: 24, frames: counts[i]!, bf,
        });
      }

      const inProcessOut = path.join(root, 'joined-inprocess.mp4');
      const started = performance.now();
      await concatIndependentMp4Files({
        directory: root,
        names,
        frameCounts: counts,
        fps: 24,
        outputPath: inProcessOut,
      });
      const concatMs = performance.now() - started;
      expect(concatMs).toBeLessThan(200);

      // Must be +faststart (moov before mdat) and pass our own strict inspector!
      const joinedBytes = Uint8Array.from(await readFile(inProcessOut));
      const parsedJoined = parseMp4VideoFile(joinedBytes);
      expect(parsedJoined.moovBeforeMdat).toBe(true);
      const sig0 = inspectIndependentMp4Bytes(Uint8Array.from(await readFile(path.join(root, names[0]!))), {
        fps: 24, width: 128, height: 96, frameCount: 24, keyFrames: [0], reordered: bf > 0,
      });
      const sigJoined = inspectIndependentMp4Bytes(joinedBytes, {
        fps: 24, width: 128, height: 96, frameCount: 48, keyFrames: [0, 24, 37], reordered: bf > 0,
      });
      expect(sigJoined).toBe(sig0);

      // Verify strict FFmpeg decode + bit-exact pixel parity against individual segments!
      const joinedMd5 = await decodeFrameMd5(inProcessOut);
      const expectedMd5: string[] = [];
      for (const name of names) {
        expectedMd5.push(...(await decodeFrameMd5(path.join(root, name))));
      }
      expect(joinedMd5).toHaveLength(48);
      // Compare MD5 column (field 5) of every decoded frame!
      const hashes = (rows: string[]) => rows.map((r) => r.split(',').at(-1)!.trim());
      expect(hashes(joinedMd5)).toEqual(hashes(expectedMd5));

      // Verify ffprobe stream metadata matches FFmpeg conventions.
      const { stdout } = await execFileAsync(FFPROBE, [
        '-v', 'error', '-show_streams', '-of', 'json', inProcessOut,
      ], { timeout: 10_000 });
      const streams = (JSON.parse(stdout) as { streams: Array<Record<string, unknown>> }).streams;
      expect(streams).toHaveLength(1);
      expect(streams[0]).toMatchObject({
        codec_name: 'h264',
        codec_tag_string: 'avc1',
        pix_fmt: 'yuv420p',
        width: 128,
        height: 96,
        time_base: '1/24000',
        start_pts: 0,
        duration_ts: 48_000,
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('muxes H.264 video and AAC audio in-process into a strict-decode +faststart MP4', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'panda-mp4-avmux-'));
    try {
      const videoPath = path.join(root, 'video.mp4');
      const audioPath = path.join(root, 'audio.m4a');
      await generateTestSegment(videoPath, { width: 128, height: 96, fps: 24, frames: 24, bf: 0 });
      await execFileAsync(FFMPEG, [
        '-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1',
        '-c:a', 'aac', '-b:a', '192k', '-ac', '2', audioPath,
      ], { timeout: 10_000 });

      const vBytes = Uint8Array.from(await readFile(videoPath));
      const aBytes = Uint8Array.from(await readFile(audioPath));
      const vTrack = parseMp4VideoFile(vBytes);
      const aTrack = parseMp4AudioFile(aBytes);

      const muxed = buildFaststartMp4({
        video: {
          width: vTrack.width,
          height: vTrack.height,
          fps: 24,
          timescale: vTrack.timescale,
          avcC: vTrack.avcC,
          samples: vTrack.samples.map((s) => ({
            data: vBytes.subarray(s.offset, s.offset + s.size),
            duration: s.duration,
            ctsOffset: s.pts - s.dts,
            isSync: s.isSync,
          })),
        },
        audio: {
          sampleRate: aTrack.sampleRate,
          channels: aTrack.channels,
          audioSpecificConfig: aTrack.audioSpecificConfig,
          samples: aTrack.samples.map((s) => ({
            data: aBytes.subarray(s.offset, s.offset + s.size),
            duration: s.duration,
          })),
        },
      });

      const outPath = path.join(root, 'muxed.mp4');
      const { writeFile } = await import('node:fs/promises');
      await writeFile(outPath, muxed);

      const parsedMuxed = parseMp4VideoFile(muxed);
      expect(parsedMuxed.moovBeforeMdat).toBe(true);
      expect(parsedMuxed.hasAudio).toBe(true);

      // Strict FFmpeg decode of BOTH video and audio streams must pass with zero errors.
      const { stderr } = await execFileAsync(FFMPEG, [
        '-v', 'error', '-xerror', '-err_detect', 'explode',
        '-i', outPath, '-f', 'null', '-',
      ], { timeout: 10_000 });
      expect(stderr.trim()).toBe('');

      const { stdout } = await execFileAsync(FFPROBE, [
        '-v', 'error', '-show_streams', '-of', 'json', outPath,
      ], { timeout: 10_000 });
      const streams = (JSON.parse(stdout) as { streams: Array<Record<string, unknown>> }).streams;
      expect(streams).toHaveLength(2);
      expect(streams.find((s) => s.codec_type === 'video')).toMatchObject({ codec_name: 'h264', width: 128, height: 96 });
      expect(streams.find((s) => s.codec_type === 'audio')).toMatchObject({ codec_name: 'aac', sample_rate: '48000', channels: 2 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
