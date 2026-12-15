import { execFile } from 'node:child_process';
import { AudioClipService, ProjectSchema } from '../../src/domain';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { FileSystemService } from '../../src/main/services/FileSystemService';
import { ExportService, type FrameRenderer } from '../../src/main/services/ExportService';
import type { FrozenExportInput } from '../../src/main/services/ExportPreparationService';
import { configureFormalOutput, DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../src/shared/export-output-profile';
import { buildProject } from '../unit/domain/testProject';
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

it('reuses a published PNG raster in a new formal MP4 while delivering all CFR slots', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-formal-reuse-'));
  try {
    const width = 16, height = 16, fps = 24;
    const pngBytes = Uint8Array.from(encodeRgbaPng({ width, height, data: Uint8Array.from(
      { length: width * height * 4 }, (_, i) => [130, 70, 40, 255][i % 4]!,
    ) }));
    const project = buildProject();
    const original = project.shots[0]!;
    const shot = { ...original, durationMs: 125, dialogues: [], audioClips: [], timelineEvents: [],
      layers: original.layers.filter(layer => layer.source.kind === 'asset') };
    const images = shot.layers.flatMap(layer => layer.source.kind === 'asset' ? [{
      kind: 'image', assetId: layer.source.assetId, mimeType: 'image/png',
      bytes: pngBytes,
    }] : []);
    const mediaManifest = images.map(item => ({
      assetId: item.assetId, kind: item.kind, mimeType: item.mimeType,
      sha256: createHash('sha256').update(item.bytes).digest('hex'),
    }));
    let captures = 0;
    let projectLoads = 0;
    const renderer: FrameRenderer = {
      loadProbe: async () => { throw new Error('Expected formal export'); },
      loadFormal: async ({ jobId }) => { projectLoads++; return { jobId, acknowledged: true }; },
      renderFrame: async request => { captures++; return { ...request, width, height, pngBytes }; },
      cancelJob: () => true,
    };
    const adapter = new FFmpegAdapter({ ffmpegPath, ffprobePath });
    // The host supplies only the volume capability in this fixture; all
    // directory staging, atomic publication and FFmpeg I/O are real.
    const fileSystem = new FileSystemService(path.join(root, 'work'), {
      inspectWindowsVolume: async () => ({ driveType: 'Fixed', fileSystem: 'NTFS' }),
    });
    const service = new ExportService(renderer, fileSystem, adapter);
    const config = { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width, height, fps, audio: false } as const;
    const candidate = {
      project: { ...project, shots: [shot] }, projectRoot: root, cameraMode: 'static',
      projectId: project.id, openInstanceId: 1, mediaManifest, scope: { kind: 'shot', shotId: shot.id },
    };
    const sequence = path.join(root, 'sequence');
    await service.startPngSequenceExport({ media: images, candidate: {
      ...candidate, pngSequence: { shotId: shot.id, transparent: false },
      renderSettings: configureFormalOutput(config, 'images'),
      outputIntent: { targetPath: sequence, overwriteApproved: false },
    } } as unknown as FrozenExportInput, async () => undefined).completion;
    expect(captures).toBe(1);
    expect(projectLoads).toBe(1);
    expect(await readFile(path.join(sequence, 'frame_000002.png'))).toEqual(Buffer.from(pngBytes));
    const outputPath = path.join(root, 'export.mp4');
    const result = await service.startFormalExport({ media: images, candidate: {
      ...candidate, renderSettings: configureFormalOutput(config, 'mp4'),
      outputIntent: { targetPath: outputPath, overwriteApproved: false },
    } } as unknown as FrozenExportInput, async () => undefined).completion;
    expect(captures).toBe(1);
    expect(projectLoads).toBe(1);
    expect(result).toMatchObject({ completedFrames: 3, render: { reusedVisualFrames: 3 },
      probe: { codecName: 'h264', width, height, fps, frameCount: 3, hasAudio: false } });

    // An audio-only revision uses the same pixels, but must perform a fresh
    // mix and publish its own sound. Exercise real codec and container paths.
    const assetId = '10000000-0000-4000-8000-000000000777';
    const audioPath = path.join(root, 'tone.wav');
    const withAsset = ProjectSchema.parse({ ...candidate.project, shots: [{ ...shot, durationMs: 500 }],
      assets: [...project.assets, {
      id: assetId, name: 'Tone', kind: 'audio', relativePath: 'assets/tone.wav', mimeType: 'audio/wav',
      durationMs: 200, metadata: { status: 'ready', warnings: [] },
    }] });
    const withAudio = new AudioClipService().create(withAsset, { shotId: shot.id, assetId, role: 'sfx', startMs: 0 });
    const audioHashes: string[] = [];
    for (const frequency of [440, 880]) {
      await run(ffmpegPath, ['-v', 'error', '-y', '-f', 'lavfi', '-i',
        'sine=frequency=' + frequency + ':duration=0.2', audioPath], { timeout: 5000 });
      const bytes = Uint8Array.from(await readFile(audioPath));
      const media = { assetId, kind: 'audio', mimeType: 'audio/wav', bytes };
      const targetPath = path.join(root, 'audio-' + frequency + '.mp4');
      const audioResult = await service.startFormalExport({ media: [...images, media], candidate: {
        ...candidate, project: withAudio,
        mediaManifest: [...mediaManifest, { assetId, kind: 'audio', mimeType: 'audio/wav',
          sha256: createHash('sha256').update(bytes).digest('hex') }],
        renderSettings: configureFormalOutput({ ...config, audio: true }, 'mp4'),
        outputIntent: { targetPath, overwriteApproved: false },
      } } as unknown as FrozenExportInput, async () => undefined).completion;
      expect(audioResult).toMatchObject({ completedFrames: 12, render: { reusedVisualFrames: 12 },
        probe: { width, height, fps, frameCount: 12, hasAudio: true, audioCodecName: 'aac' } });
      const { stdout } = await run(ffmpegPath, ['-v', 'error', '-i', targetPath, '-map', '0:a:0', '-f', 'md5', '-'],
        { timeout: 5000 });
      expect(stdout).toMatch(/^MD5=[a-f0-9]{32}/u);
      audioHashes.push(stdout.trim());
    }
    expect(audioHashes[0]).not.toBe(audioHashes[1]);
    expect(captures).toBe(1);
    expect(projectLoads).toBe(1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);
