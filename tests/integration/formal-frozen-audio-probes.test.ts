import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { ExportService, type FrameRenderer } from '../../src/main/services/ExportService';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { FileSystemService } from '../../src/main/services/FileSystemService';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import type { FrozenExportInput } from '../../src/main/services/ExportPreparationService';
import { configureFormalOutput, DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../src/shared/export-output-profile';
import { buildProject, IDS } from '../unit/domain/testProject';

const run = promisify(execFile);
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

it.each([['mp3', 1], ['wav', 2]] as const)('probes a frozen %s (%i channel) recording once while preserving the complete mix', async (extension, channels) => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-frozen-audio-probes-'));
  vi.stubEnv('PANDA_STAGE_EXPORT_INDEPENDENT_MP4', '0');
  vi.stubEnv('PANDA_STAGE_EXPORT_INPROCESS_AUDIO', '0');
  try {
    const windows = process.platform === 'win32';
    const ffmpegPath = process.env.PANDA_STAGE_FFMPEG_PATH ?? (windows
      ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe') : 'ffmpeg');
    const ffprobePath = process.env.PANDA_STAGE_FFPROBE_PATH ?? (windows
      ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe') : 'ffprobe');
    const adapter = new FFmpegAdapter({ ffmpegPath, ffprobePath });
    const source = path.join(root, 'same-name.' + extension);
    const generate = async (frequency: number) => {
      await run(ffmpegPath, ['-v', 'error', '-y', '-f', 'lavfi', '-i',
        'sine=frequency=' + frequency + ':sample_rate=22050:duration=0.5', '-ac', String(channels), source]);
      return Uint8Array.from(await readFile(source));
    };
    const original = await generate(430);
    const base = buildProject(), shot = base.shots[0]!;
    const assetId = randomUUID(), sequenceId = randomUUID();
    const mimeType = extension === 'mp3' ? 'audio/mpeg' : 'audio/wav';
    const image = Uint8Array.from(encodeRgbaPng({ width: 16, height: 16,
      data: Uint8Array.from({ length: 1024 }, (_, i) => i % 4 === 3 ? 255 : 23) }));
    const renderer: FrameRenderer = {
      loadProbe: async () => { throw new Error('formal only'); },
      loadFormal: async request => ({ jobId: request.jobId, acknowledged: true }),
      renderFrame: async request => ({ ...request, width: 16, height: 16, pngBytes: image }),
      cancelJob: () => false,
    };
    const service = new ExportService(renderer, new FileSystemService(path.join(root, 'work'), {
      inspectWindowsVolume: async () => ({ driveType: 'Fixed', fileSystem: 'NTFS' }),
    }), adapter);
    const probe = adapter.probeAudioFile.bind(adapter);
    const waits: number[] = [];
    const observed = vi.spyOn(adapter, 'probeAudioFile').mockImplementation(async (...args) => {
      const start = performance.now();
      const result = await probe(...args);
      if (args[2] === 'mix') waits.push(performance.now() - start);
      return result;
    });
    const mux = adapter.muxAudioMix.bind(adapter);
    const tracedMux = vi.spyOn(adapter, 'muxAudioMix');
    const deliver = async (name: string, bytes: Uint8Array<ArrayBuffer>, ordinary: boolean, damage = false) => {
      waits.length = 0;
      observed.mockClear();
      tracedMux.mockImplementation(async (request, signal, evidence) => {
        if (damage) await writeFile(request.audioMixPlan.clips[0]!.sourcePath, Buffer.from('unexpected new data'));
        return mux(request, signal, ordinary ? undefined : evidence);
      });
      const project = ProjectSchema.parse({ ...base,
        shots: [{ ...shot, durationMs: 1000, layers: shot.layers.filter(layer => layer.id === IDS.layerBg),
          timelineEvents: [], audioClips: [], dialogues: [] }],
        assets: [...base.assets, { id: assetId, name: '原录音', kind: 'audio', mimeType,
          durationMs: 500, relativePath: 'assets/same-name.' + extension, sha256: sha(bytes) }],
        activeEditorialSequenceId: sequenceId, editorialSequences: [{ id: sequenceId, name: '全片',
          occurrences: [{ id: randomUUID(), shotId: shot.id, sourceInMs: 0, sourceOutMs: 1000 }],
          audioMix: { clips: [
            { id: randomUUID(), name: '首', assetId, bus: 'effects', startMs: 0, endMs: 400, offsetMs: 25,
              gain: 1, fadeInMs: 50, fadeOutMs: 100 },
            { id: randomUUID(), name: '尾', assetId, bus: 'effects', startMs: 600, endMs: 1000, offsetMs: 70,
              gain: 0.5, fadeInMs: 30, fadeOutMs: 60 },
          ] } }],
      });
      const media: FrozenExportInput['media'] = [
        { assetId, kind: 'audio', mimeType, bytes },
        { assetId: IDS.assetBg, kind: 'image', mimeType: 'image/png', bytes: image },
      ];
      const outputPath = path.join(root, name + '.mp4');
      const result = await service.startFormalExport({ media, candidate: {
        project, projectRoot: root, projectId: project.id, openInstanceId: 1, dirtyAtCapture: false,
        cameraMode: 'static', scope: { kind: 'sequence', sequenceId },
        mediaManifest: media.map(asset => ({ assetId: asset.assetId, kind: asset.kind, mimeType: asset.mimeType, sha256: sha(asset.bytes!) })),
        renderSettings: configureFormalOutput({ ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width: 16, height: 16, fps: 24, audio: true }, 'mp4'),
        outputIntent: { targetPath: outputPath, overwriteApproved: false },
      } } as unknown as FrozenExportInput, async () => {}).completion;
      expect(result.probe).toMatchObject({ hasAudio: true, audioCodecName: 'aac', audioSampleRate: 48000 });
      const { stdout: pcm } = await run(ffmpegPath, ['-v', 'error', '-i', outputPath, '-map', '0:a:0',
        '-ac', '2', '-ar', '48000', '-f', 's16le', '-'], { encoding: 'buffer' });
      return { pcm, probeCount: waits.length, probeMs: waits.reduce((sum, ms) => sum + ms, 0) };
    };
    const baseline = await deliver('ordinary', original, true);
    const reused = await deliver('reused', original, false);
    expect(baseline.probeCount).toBe(2);
    expect(reused.probeCount).toBe(1);
    expect(reused.pcm).toEqual(baseline.pcm);
    const rms = (ms: number, length = 40) => {
      let sum = 0;
      for (let i = ms * 48; i < (ms + length) * 48; i++) sum += reused.pcm.readInt16LE(i * 4) ** 2;
      return Math.sqrt(sum / (length * 48));
    };
    expect(rms(100)).toBeGreaterThan(500);
    expect(rms(700)).toBeGreaterThan(200);
    expect(rms(450)).toBeLessThan(20);
    expect(rms(950)).toBeLessThan(rms(700));
    const replacement = await generate(980);
    const changed = await deliver('replacement', replacement, false);
    expect(changed.probeCount).toBe(1);
    expect(changed.pcm).not.toEqual(reused.pcm);
    expect(await readFile(source)).toEqual(Buffer.from(replacement));
    await expect(deliver('damage', original, false, true)).rejects.toThrow('Frozen audio staging changed after preflight');
    console.info('Frozen recording source probes (real local wait in ms)', extension, {
      ordinary: baseline.probeMs, prepared: reused.probeMs, replacement: changed.probeMs,
    });
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
