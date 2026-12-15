import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';

const run = promisify(execFile);
const onWindows = process.platform === 'win32';
const ffmpegPath = process.env.PANDA_STAGE_FFMPEG_PATH ?? (onWindows
  ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe') : 'ffmpeg');
const ffprobePath = process.env.PANDA_STAGE_FFPROBE_PATH ?? (onWindows
  ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe') : 'ffprobe');

it.each([['mp4', 'h264'], ['webm', 'vp9']] as const)(
  'delivers the same decoded %s pixels and CFR frame count through RGBA and PNG',
  async (extension, codecName) => {
    const root = await mkdtemp(path.join(tmpdir(), 'panda-frame-stream-'));
    try {
      const width = 16;
      const height = 16;
      const fps = 24;
      const frame = (shift: number) => Uint8Array.from({ length: width * height * 4 }, (_, i) => {
        const x = (i >> 2) % width;
        const y = (i >> 2) / width | 0;
        return [x * 12 + shift, y * 13, (x + y) * 6, 255][i % 4]!;
      });
      const frames = [frame(0), frame(0), frame(20), frame(40)];
      const adapter = new FFmpegAdapter({ ffmpegPath, ffprobePath });
      const raw = path.join(root, 'rgba.' + extension);
      const png = path.join(root, 'png.' + extension);
      const settings = { fps, frameCount: frames.length, quality: 'standard' as const };
      await adapter.encodeRawVideoStream({ ...settings, outputPath: raw, width, height }, Readable.from(frames));
      await adapter.encodePngStream({ ...settings, outputPath: png },
        Readable.from(frames.map(data => encodeRgbaPng({ width, height, data }))));
      const probe = await adapter.probeVideo(raw);
      expect(probe).toMatchObject({ codecName, width, height, fps, frameCount: 4, hasAudio: false });
      const pixels = async (file: string) => {
        const { stdout } = await run(ffmpegPath, ['-v', 'error', '-i', file, '-an', '-f', 'framemd5', '-'], { timeout: 5000 });
        return stdout.trim().split(/\r?\n/u).filter(line => !line.startsWith('#'));
      };
      const decoded = await pixels(raw);
      expect(decoded).toHaveLength(4);
      expect(decoded).toEqual(await pixels(png));
      expect(decoded[0]?.split(',').at(-1)).toBe(decoded[1]?.split(',').at(-1));
      expect(decoded[1]?.split(',').at(-1)).not.toBe(decoded[3]?.split(',').at(-1));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  15_000,
);
