import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { planRgbStripPartitions } from '../../src/shared/export-rgb-strips';
import {
  ExportLoadFormalRequestSchema,
  MAX_RAW_EXPORT_FRAME_BYTES,
  type ExportFrameReady,
  type ExportLoadFormalRequest,
  type ExportRenderFrameRequest,
} from '../../src/shared/export-types';
import { configureFormalOutput, DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../src/shared/export-output-profile';
import { planShotSegments, supportsIndependentMp4 } from '../../src/main/services/export-independent-mp4';
import { visualManifest } from '../../src/main/services/export-visual-inputs';
import { iterateFormalProjectFrameSchedule } from '../../src/shared/export-types';
import { FFmpegAdapter, type ProcessResult, type ProcessRunner } from '../../src/main/services/FFmpegAdapter';
import { ExportService, type FrameRenderer, type FullProbeMediaAdapter } from '../../src/main/services/ExportService';
import type { FrozenExportInput } from '../../src/main/services/ExportPreparationService';
import type { FrameFileSystem } from '../../src/main/services/FileSystemService';
import { buildProject } from './domain/testProject';

describe('Phase 0 export optimizations', () => {
  describe('0B: RGB strip partitioning & raw frame budget', () => {
    it('supports 4K raw frames and allows raw RGBA capture for isolated outputLayerId sprite sheets', () => {
      expect(MAX_RAW_EXPORT_FRAME_BYTES).toBeGreaterThanOrEqual(3840 * 2160 * 4);
      const id = randomUUID();
      const parsed = ExportLoadFormalRequestSchema.safeParse({
        jobId: id,
        project: {},
        cameraMode: 'static',
        rgbaAttemptId: id,
        outputLayerId: id,
        renderSettings: { width: 1920, height: 1080, fps: 24 },
        media: [],
      });
      expect(parsed.success).toBe(true);
    });

    it.each([
      [1280, 720, 3],
      [1920, 1080, 7],
      [2560, 1440, 12],
      [3840, 2160, 27],
    ])('splits %dx%d evenly into 4-pixel-aligned RGB strips covering every byte', (width, height, expectedMinStrips) => {
      const strips = planRgbStripPartitions(width, height);
      expect(strips.length).toBeGreaterThanOrEqual(expectedMinStrips);
      let rgbaCursor = 0;
      let rgbCursor = 0;
      for (const strip of strips) {
        expect(strip.rgbaOffset).toBe(rgbaCursor);
        expect(strip.rgbOffset).toBe(rgbCursor);
        expect(strip.rgbaByteLength % 16).toBe(0); // 4 pixels * 4 bytes/pixel
        expect(strip.rgbByteLength).toBe((strip.rgbaByteLength / 4) * 3);
        rgbaCursor += strip.rgbaByteLength;
        rgbCursor += strip.rgbByteLength;
      }
      expect(rgbaCursor).toBe(width * height * 4);
      expect(rgbCursor).toBe(width * height * 3);
    });

    it('returns empty strips for tiny frames that do not need splitting', () => {
      expect(planRgbStripPartitions(64, 64)).toEqual([]);
    });
  });

  describe('0C: Independent MP4 segment support for speaker-focus camera', () => {
    it('enables independent MP4 segments for speaker-focus and preserves cache soundness across shot edits', async () => {
      const project = buildProject();
      const shot = { ...project.shots[0]!, durationMs: 4_000 };
      const multiShotProject = { ...project, shots: [shot] };
      const imageAssets = multiShotProject.assets.filter((asset) => asset.kind === 'image');
      const mediaManifest = imageAssets.map((asset) => ({
        assetId: asset.id,
        kind: 'image' as const,
        mimeType: 'image/png' as const,
        sha256: createHash('sha256').update(asset.id).digest('hex'),
      }));
      const renderSettings = configureFormalOutput(
        { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width: 1920, height: 1080, fps: 24 },
        'mp4',
      );
      const candidate = {
        project: multiShotProject,
        projectId: multiShotProject.id,
        openInstanceId: 1,
        projectRoot: 'C:\\mock-project',
        dirtyAtCapture: false,
        cameraMode: 'speaker-focus' as const,
        mediaManifest,
        outputIntent: { targetPath: 'C:\\mock-project\\out.mp4', overwriteApproved: false },
        renderSettings,
      } as unknown as FrozenExportInput['candidate'];

      expect(supportsIndependentMp4(candidate, 96)).toBe(true);

      const visual = visualManifest(candidate, multiShotProject.shots);
      expect(visual.reason).toBeUndefined();
      const layoutA = await planShotSegments(
        candidate,
        visual,
        iterateFormalProjectFrameSchedule(multiShotProject, 24),
        96,
        'route-a',
        'enc-a',
        true,
      );
      expect(layoutA).toBeDefined();
      expect(layoutA!.length).toBeGreaterThanOrEqual(2);

      // Moving a layer in the shot must change the speaker-focus segment key.
      const movedProject = structuredClone(multiShotProject);
      movedProject.shots[0]!.layers[0]!.x += 120;
      const movedCandidate = { ...candidate, project: movedProject };
      const movedVisual = visualManifest(movedCandidate, movedProject.shots);
      const layoutB = await planShotSegments(
        movedCandidate,
        movedVisual,
        iterateFormalProjectFrameSchedule(movedProject, 24),
        96,
        'route-a',
        'enc-a',
        true,
      );
      expect(layoutB).toBeDefined();
      expect(layoutB![0]!.cacheKey).not.toBe(layoutA![0]!.cacheKey);
    });
  });

  describe('0D: Multi-threaded WebM VP9 alpha encoding arguments', () => {
    it('chooses only a proven alpha speed and refuses two inexact round trips', async () => {
      const dir = await mkdtemp(path.join(tmpdir(), 'panda-vp9-proof-'));
      try {
        const speeds: string[] = [];
        const expected = createHash('md5').update(Uint8Array.from({ length: 256 }, (_, n) => n % 16 < 8 ? 0 : 255)).digest('hex');
        let accept = false;
        const runner: ProcessRunner = { run: async (_, args) => {
          const ok = (stdout: string) => ({ code: 0, signal: null, stdout, stderr: '' });
          if (args.includes('-version')) return ok('ffmpeg version 7.1');
          if (args.includes('-encoders')) return ok(' V..... libvpx-vp9 VP9 encoder');
          if (args.includes('-muxers')) return ok(' E webm WebM');
          if (args.includes('alphaextract')) return ok('0, ' + (accept && speeds.at(-1) === '6' ? expected : '0'.repeat(32)));
          speeds.push(args[args.indexOf('-cpu-used') + 1]!);
          await writeFile(args.at(-1)!, new Uint8Array([1]), { flag: 'wx' });
          return ok('');
        } };
        const adapter = new FFmpegAdapter({ runner });
        await expect(adapter.ensureWebmAlpha(dir)).rejects.toThrow('透明通道');
        expect(await readdir(dir)).toEqual([]);
        accept = true;
        await adapter.ensureWebmAlpha(dir);
        await adapter.ensureWebmAlpha(dir);
        await writeFile(path.join(dir, 'frame_000000.png'), new Uint8Array([1]));
        await adapter.encodePngSequence({ framesDirectory: dir, outputPath: path.join(dir, 'final.webm'), fps: 24,
          webmAlpha: true, quality: 'standard', overwrite: false });
        expect(speeds).toEqual(['8', '6', '8', '6', '6']);
      } finally { await rm(dir, { recursive: true, force: true }); }
    });

    it('passes row-mt, tile-columns, threads, deadline, and cpu-used while preserving yuva420p alpha flags', async () => {
      const tempRoot = await mkdtemp(path.join(tmpdir(), 'panda-vp9-args-'));
      try {
        const framesDir = path.join(tempRoot, 'frames');
        const outputPath = path.join(tempRoot, 'alpha.webm');
        await writeFile(path.join(tempRoot, 'dummy'), new Uint8Array([1]));
        const { mkdir } = await import('node:fs/promises');
        await mkdir(framesDir, { recursive: true });
        await writeFile(path.join(framesDir, 'frame_000000.png'), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));

        const calls: string[][] = [];
        const runner: ProcessRunner = {
          run: async (_exe, args): Promise<ProcessResult> => {
            calls.push([...args]);
            if (args.includes('-version')) return { code: 0, signal: null, stdout: 'ffmpeg version 4.1', stderr: '' };
            if (args.includes('-encoders')) return { code: 0, signal: null, stdout: ' V..... libvpx-vp9 VP9 encoder', stderr: '' };
            if (args.includes('-muxers')) return { code: 0, signal: null, stdout: ' E webm WebM', stderr: '' };
            await writeFile(args.at(-1)!, new Uint8Array([1, 2, 3, 4]));
            return { code: 0, signal: null, stdout: '', stderr: '' };
          },
        };

        await new FFmpegAdapter({ runner }).encodePngSequence({
          framesDirectory: framesDir,
          outputPath,
          fps: 24,
          quality: 'standard',
          webmAlpha: true,
          overwrite: false,
        });

        const encodeArgs = calls.find((args) => args.includes('libvpx-vp9'))!;
        expect(encodeArgs).toBeDefined();
        expect(encodeArgs).toContain('-pix_fmt');
        expect(encodeArgs).toContain('yuva420p');
        expect(encodeArgs).toContain('-auto-alt-ref');
        expect(encodeArgs).toContain('-row-mt');
        expect(encodeArgs[encodeArgs.indexOf('-row-mt') + 1]).toBe('1');
        expect(encodeArgs).toContain('-tile-columns');
        expect(encodeArgs).toContain('-threads');
        expect(encodeArgs).toContain('-deadline');
        expect(encodeArgs).toContain('-cpu-used');
      } finally {
        await rm(tempRoot, { recursive: true, force: true });
      }
    });
  });

  describe('0E: Packed sprite sheet raw RGBA transport (zero per-frame PNG round-trip)', () => {
    it('negotiates rgbaAttemptId and consumes raw RGBA bytes directly when renderer supportsRawRgba', async () => {
      const parent = await mkdtemp(path.join(tmpdir(), 'panda-raw-sprite-'));
      try {
        const project = buildProject();
        const shot = { ...project.shots[0]!, durationMs: 250 };
        const scoped = { ...project, shots: [shot] };
        const width = 64;
        const height = 64;
        const formalLoads: ExportLoadFormalRequest[] = [];
        const renderRequests: ExportRenderFrameRequest[] = [];

        const renderer: FrameRenderer = {
          supportsRawRgba: true,
          loadProbe: async () => { throw new Error('unexpected probe'); },
          loadFormal: async (req) => {
            formalLoads.push(req);
            return { jobId: req.jobId, acknowledged: true };
          },
          renderFrame: async (req): Promise<ExportFrameReady> => {
            renderRequests.push(req);
            if (!req.rgbaAttemptId) {
              throw new Error('Expected raw RGBA attempt for packed sprite sheet!');
            }
            const rgbaBytes = new Uint8Array(width * height * 4);
            for (let y = 10; y < 30; y++) {
              for (let x = 10; x < 30; x++) {
                const idx = (y * width + x) * 4;
                rgbaBytes[idx] = 200;
                rgbaBytes[idx + 1] = 80;
                rgbaBytes[idx + 2] = 40;
                rgbaBytes[idx + 3] = 255;
              }
            }
            return {
              jobId: req.jobId,
              frameIndex: req.frameIndex,
              timeMs: req.timeMs,
              shotId: req.shotId,
              shotLocalTimeMs: req.shotLocalTimeMs,
              rgbaAttemptId: req.rgbaAttemptId,
              width,
              height,
              rgbaBytes,
            };
          },
          cancelJob: () => true,
        };

        const fs: FrameFileSystem = {
          createJobDirectory: async (jobId) => mkdtemp(path.join(parent, `stage-${jobId.slice(0, 8)}-`)),
          writeFrame: async (dir, name, bytes) => { await writeFile(path.join(dir, name), bytes); },
          writeFrozenAudio: async (dir, name, bytes) => { const p = path.join(dir, name); await writeFile(p, bytes); return p; },
          listFrameFiles: async (dir) => (await readdir(dir)).filter((n) => n.endsWith('.png')).sort(),
          cleanupJobDirectory: async (dir) => { await rm(dir, { recursive: true, force: true }); },
          assertReadableProjectDirectory: async (dir) => dir,
          prepareFinalOutput: async (p) => p,
          prepareFormalOutput: async (p) => p,
          assertFormalOutputLocation: async () => {},
          createFinalOutputStagingPath: (jobId, p) => `${p}.${jobId}.staging`,
          commitFinalOutput: async () => {},
          commitFormalOutputNoReplace: async () => {},
          cleanupFinalOutputStaging: async () => {},
        };

        const adapter = {} as FullProbeMediaAdapter;
        const service = new ExportService(renderer, fs, adapter);
        const output = path.join(parent, 'raw-atlas');
        const frozen = {
          candidate: {
            project: scoped,
            pngSequence: {
              shotId: shot.id,
              transparent: true,
              spriteSheet: true,
              spriteSheetOptions: { trim: true, scale: 1, padding: 2, extrusion: 0, format: 'pixi' },
            },
            renderSettings: { width, height, fps: 24 },
            outputIntent: { targetPath: output },
            cameraMode: 'static',
          },
          media: [],
        } as unknown as FrozenExportInput;

        const job = service.startPngSequenceExport(frozen, async () => {});
        await expect(job.completion).resolves.toEqual({ outputPath: output });

        expect(formalLoads[0]?.rgbaAttemptId).toBeTruthy();
        expect(renderRequests.length).toBeGreaterThan(0);
        expect(renderRequests.every((r) => r.readCanvas === true && Boolean(r.rgbaAttemptId))).toBe(true);
        const master = JSON.parse(await readFile(path.join(output, 'sprite-sheet.json'), 'utf8'));
        const frameCount = Array.isArray(master.frames)
          ? master.frames.length
          : Object.keys(master.frames ?? {}).length;
        expect(frameCount).toBe(renderRequests.length);
      } finally {
        await rm(parent, { recursive: true, force: true });
      }
    });
  });
});
