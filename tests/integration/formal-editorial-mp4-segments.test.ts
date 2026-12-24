import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { ExportService, type FrameRenderer } from '../../src/main/services/ExportService';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { FileSystemService } from '../../src/main/services/FileSystemService';
import { ExportVisualIntermediate } from '../../src/main/services/export-visual-intermediate';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { readSegmentSlots } from '../../src/main/services/export-cache-budget';
import type { FrozenExportInput } from '../../src/main/services/ExportPreparationService';
import { configureFormalOutput, DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../src/shared/export-output-profile';
import { buildProject } from '../unit/domain/testProject';

const run = promisify(execFile);
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

it('seals saved editorial still groups, reuses only verified cut slots and remixes the global audio', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-editorial-segments-'));
  vi.stubEnv('PANDA_STAGE_EXPORT_INDEPENDENT_MP4', '1');
  try {
    const windows = process.platform === 'win32';
    const executable = process.env.PANDA_STAGE_FFMPEG_PATH ?? (windows ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe') : 'ffmpeg');
    const ffmpegPath = path.isAbsolute(executable) ? executable : (await run('which', [executable])).stdout.trim();
    const ffprobePath = process.env.PANDA_STAGE_FFPROBE_PATH ?? (windows ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe') : 'ffprobe');
    const adapter = new FFmpegAdapter({ ffmpegPath, ffprobePath });
    const fs = new FileSystemService(path.join(root, 'work'), {
      inspectWindowsVolume: async () => ({ driveType: 'Fixed', fileSystem: 'NTFS' }),
    });
    const base = buildProject(), sequenceId = randomUUID(), soundId = randomUUID();
    const wav = path.join(root, 'signal.wav');
    await run(ffmpegPath, ['-v', 'error', '-n', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', wav]);
    const image = Uint8Array.from(encodeRgbaPng({ width: 16, height: 16, data: new Uint8Array(1024).fill(255) }));
    const sound = Uint8Array.from(await readFile(wav));
    const shot = { ...base.shots[0]!, durationMs: 4000, dialogues: [], timelineEvents: [],
      layers: base.shots[0]!.layers.filter(layer => layer.source.kind === 'asset'),
      audioClips: [{ id: randomUUID(), name: 'signal', role: 'sfx', assetId: soundId,
        startMs: 0, endMs: 2000, offsetMs: 0, volume: 1 }] };
    const project = ProjectSchema.parse({ ...base, shots: [shot], assets: [...base.assets,
      { id: soundId, kind: 'audio', name: 'signal', relativePath: 'assets/signal.wav', mimeType: 'audio/wav',
        sha256: sha(sound), durationMs: 2000 }], activeEditorialSequenceId: sequenceId,
      editorialSequences: [{ id: sequenceId, name: 'Cut', occurrences: [
        { id: randomUUID(), shotId: shot.id, sourceInMs: 17, sourceOutMs: 1111 },
        { id: randomUUID(), shotId: shot.id, sourceInMs: 31, sourceOutMs: 1511, reverse: true, rate: 1.25,
          transitionIn: { kind: 'dissolve', durationMs: 301 } },
        { id: randomUUID(), shotId: shot.id, sourceInMs: 17, sourceOutMs: 1111 },
      ] }] });
    const imageIds = [...new Set(shot.layers.flatMap(layer => layer.source.kind === 'asset' ? [layer.source.assetId] : []))];
    const media: FrozenExportInput['media'] = [...imageIds.map(assetId => ({
      assetId, kind: 'image' as const, mimeType: 'image/png' as const, bytes: image,
    })), { assetId: soundId, kind: 'audio', mimeType: 'audio/wav', bytes: sound }];
    const manifest = media.map(row => ({ assetId: row.assetId, kind: row.kind, mimeType: row.mimeType, sha256: sha(row.bytes!) }));
    const captures: number[] = [];
    const renderer: FrameRenderer = {
      loadProbe: async () => { throw Error('formal only'); },
      loadFormal: async request => ({ jobId: request.jobId, acknowledged: true }),
      renderFrame: async request => {
        captures.push(request.frameIndex);
        // Controlled formal renderer, deterministic global frame payload.
        const data = Uint8Array.from({ length: 1024 }, (_, i) => i % 4 === 3 ? 255 : (i + request.frameIndex * 7) % 255);
        return { ...request, width: 16, height: 16, pngBytes: Uint8Array.from(encodeRgbaPng({ width: 16, height: 16, data })) };
      },
      cancelJob: () => true,
    };
    const deliver = async (name: string, cache: string) => {
      captures.length = 0;
      const outputPath = path.join(root, name + '.mp4');
      const service = new ExportService(renderer, fs, adapter, new ExportVisualIntermediate(cache, 'editorial-test'));
      const frozen = { media, candidate: {
        project, projectRoot: root, projectId: project.id, openInstanceId: 1, dirtyAtCapture: false, cameraMode: 'static',
        scope: { kind: 'sequence', sequenceId }, mediaManifest: manifest,
        renderSettings: configureFormalOutput({ ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width: 16, height: 16, fps: 24 }, 'mp4'),
        outputIntent: { targetPath: outputPath, overwriteApproved: false },
      } } as unknown as FrozenExportInput;
      const result = await service.startFormalExport(frozen, async () => {}).completion;
      return { result, outputPath, captures: [...captures] };
    };
    const cached = path.join(root, 'cache'), retry = path.join(root, 'retry');
    const first = await deliver('first', cached);
    expect(first.result.deliveryWarnings ?? [], first.result.diagnostics?.join('；')).toEqual([]);
    expect((await readSegmentSlots(cached)).filter(Boolean)).toHaveLength(3);
    // Carry only genuinely sealed segment slots, not a complete video or
    // soundtrack checkpoint, into the second isolated cache.
    await cp(path.join(cached, 'segments'), path.join(retry, 'segments'), { recursive: true });
    const second = await deliver('second', retry);
    expect(second.result.deliveryWarnings ?? []).toEqual([]);
    expect(second.result.render.encodedSegmentsReused).toBe(3);
    expect(second.result.render.segmentRedrawReasons).toMatchObject({ 'unverified-editorial-transition': 7 });
    expect(second.captures.length).toBeGreaterThan(0);
    expect(second.captures.length).toBeLessThan(first.captures.length);
    const decoded = async (file: string) => (await run(ffmpegPath,
      ['-v', 'error', '-i', file, '-map', '0:v:0', '-map', '0:a:0', '-f', 'framemd5', '-'])).stdout;
    const initialBytes = await readFile(first.outputPath);
    const expected = await decoded(first.outputPath);
    expect(await decoded(second.outputPath)).toBe(expected);
    // Isolate only sealed slots again, then damage one same-sized payload.
    const damaged = path.join(root, 'damaged');
    await cp(path.join(cached, 'segments'), path.join(damaged, 'segments'), { recursive: true });
    const slot = (await readSegmentSlots(damaged)).findIndex(Boolean);
    const file = path.join(damaged, 'segments', String(slot), 'silent.track');
    const bytes = await readFile(file);
    bytes[bytes.length >> 1] = bytes[bytes.length >> 1]! ^ 0xff;
    await writeFile(file, bytes);
    const repaired = await deliver('repaired', damaged);
    expect(repaired.result.render.encodedSegmentsReused).toBe(2);
    expect(repaired.captures.length).toBeGreaterThan(second.captures.length);
    expect(await decoded(repaired.outputPath)).toBe(expected);
    expect(await readFile(first.outputPath)).toEqual(initialBytes);
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
