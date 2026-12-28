import { execFile } from 'node:child_process';
import { AudioClipService, ProjectSchema } from '../../src/domain';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import * as compositionPlayback from '../../src/domain/composition-playback';
import { sealComposition } from '../../src/domain/services/CompositionService';
import { FileSystemService } from '../../src/main/services/FileSystemService';
import { ExportService, type FrameRenderer } from '../../src/main/services/ExportService';
import { ExportVisualIntermediate } from '../../src/main/services/export-visual-intermediate';
import type { FrozenExportInput } from '../../src/main/services/ExportPreparationService';
import { configureFormalOutput, DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../src/shared/export-output-profile';
import { formalFrameCount, frameTimeMs } from '../../src/shared/export-types';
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
      visualCacheIdentity: 'fixture-formal-video-png',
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

it('resumes accepted pixels after a failed formal video, redraws a damaged entry and remuxes audio on the normal clock', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-export-checkpoint-'));
  try {
    const width = 16, height = 16, fps = 24;
    const pixels = (frame: number) => Uint8Array.from({ length: width * height * 4 },
      (_, i) => [(frame * 19 + (i >> 2)) % 256, 108, 16, 255][i % 4]!);
    const audioPath = path.join(root, 'checkpoint-tone.wav');
    await run(ffmpegPath, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=740:duration=0.15', audioPath], { timeout: 5000 });
    const assetId = '10000000-0000-4000-8000-000000000778';
    const base = buildProject();
    const shot = base.shots[0]!;
    const project = new AudioClipService().create(ProjectSchema.parse({
      ...base,
      assets: [...base.assets, { id: assetId, name: 'Tone', kind: 'audio', relativePath: 'assets/tone.wav', mimeType: 'audio/wav',
        durationMs: 150, metadata: { status: 'ready', warnings: [] } }],
      shots: [{ ...shot, durationMs: 500, dialogues: [], audioClips: [], timelineEvents: [],
        layers: shot.layers.filter(layer => layer.source.kind === 'asset') }],
    }), { shotId: shot.id, assetId, role: 'sfx', startMs: 42 });
    const pngBytes = Uint8Array.from(encodeRgbaPng({ width, height, data: pixels(0) }));
    const media: FrozenExportInput['media'] = [
      ...shot.layers.flatMap(layer => layer.source.kind === 'asset' ? [{
        assetId: layer.source.assetId, kind: 'image' as const, mimeType: 'image/png' as const, bytes: pngBytes,
      }] : []),
      { assetId, kind: 'audio', mimeType: 'audio/wav', bytes: Uint8Array.from(await readFile(audioPath)) },
    ];
    const mediaManifest = media.map(item => ({
      assetId: item.assetId, kind: item.kind, mimeType: item.mimeType,
      sha256: createHash('sha256').update(item.bytes!).digest('hex'),
    }));
    const cache = path.join(root, 'private');
    const adapter = new FFmpegAdapter({
      ffmpegPath: path.isAbsolute(ffmpegPath) ? ffmpegPath :
        (await run('which', [ffmpegPath], { timeout: 5000 })).stdout.trim(),
      ffprobePath,
    });
    const fs = new FileSystemService(path.join(root, 'work'), {
      inspectWindowsVolume: async () => ({ driveType: 'Fixed', fileSystem: 'NTFS' }),
    });
    const input = (targetPath: string, instance: number) => ({ media, candidate: {
      project, projectId: project.id, projectRoot: root, dirtyAtCapture: false, openInstanceId: instance, cameraMode: 'speaker-focus',
      mediaManifest, scope: { kind: 'shot', shotId: shot.id },
      renderSettings: configureFormalOutput({ ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width, height, fps, audio: true }, 'mp4'),
      outputIntent: { targetPath, overwriteApproved: false },
    } } as unknown as FrozenExportInput);
    let captures: number[] = [];
    let windowStarts = 0;
    const makeService = (abortAt?: number, driver = 'driver-a', checkpoint = true) => {
      const renderer: FrameRenderer = {
        prepareJob: async () => { windowStarts++; },
        loadProbe: async () => { throw new Error('Expected formal render'); },
        loadFormal: async ({ jobId }) => ({ jobId, acknowledged: true }),
        renderFrame: async request => {
          captures.push(request.frameIndex);
          if (request.frameIndex === abortAt) throw new Error('Simulated renderer loss');
          return { ...request, width, height,
            pngBytes: Uint8Array.from(encodeRgbaPng({ width, height, data: pixels(request.frameIndex) })),
          };
        },
        cancelJob: () => true,
      };
      return new ExportService(renderer, fs, adapter, checkpoint ? new ExportVisualIntermediate(cache, driver) : undefined);
    };
    const failed = path.join(root, 'failed.mp4');
    await expect(makeService(3).startFormalExport(input(failed, 1), async () => {}).completion).rejects.toThrow('Simulated renderer loss');
    await expect(readFile(failed)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(captures).toEqual([0, 1, 2, 3]);
    const checkpointDirectory = path.join(cache, 'frames');
    const damaged = (await readdir(checkpointDirectory)).find(name => name.endsWith('-1.frame'))!;
    await writeFile(path.join(checkpointDirectory, damaged), Buffer.alloc(512));

    captures = [];
    const resumed = path.join(root, 'resumed.mp4');
    const result = await makeService().startFormalExport(input(resumed, 2), async () => {}).completion;
    expect(captures).toEqual([1, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(result).toMatchObject({ completedFrames: 12, render: { resumedFrames: 2 },
      probe: { frameCount: 12, hasAudio: true, audioCodecName: 'aac', fps } });

    captures = [];
    const otherDriver = path.join(root, 'other-driver.mp4');
    await makeService(undefined, 'driver-b').startFormalExport(input(otherDriver, 3), async () => {}).completion;
    expect(captures).toEqual(Array.from({ length: 12 }, (_, i) => i));

    const baseline = path.join(root, 'baseline.mp4');
    await makeService(undefined, 'driver-a', false).startFormalExport(input(baseline, 4), async () => {}).completion;
    const decoded = async (file: string) => (
      await run(ffmpegPath, ['-v', 'error', '-i', file, '-map', '0:v:0', '-map', '0:a:0', '-f', 'framemd5', '-'], { timeout: 5000 })
    ).stdout;
    expect(await decoded(resumed)).toEqual(await decoded(baseline));

    // Both independently verified streams survive an interruption after
    // mixing but before publishing. A new service only needs to attach them.
    // Invalidate the previous edition so driver-c must produce an audio mix.
    const edition = path.join(cache, 'edition', 'silent.track');
    await writeFile(edition, 'unusable mix');
    const attach = vi.spyOn(adapter, 'attachVerifiedSoundtrack')
      .mockRejectedValueOnce(new Error('Simulated mux interruption'));
    const muxFailed = path.join(root, 'mux-failed.mp4');
    await expect(makeService(undefined, 'driver-c').startFormalExport(input(muxFailed, 5), async () => {}).completion)
      .rejects.toThrow('Simulated mux interruption');
    await expect(readFile(muxFailed)).rejects.toMatchObject({ code: 'ENOENT' });
    const remix = vi.spyOn(adapter, 'muxAudioMix')
      .mockRejectedValue(new Error('Retained soundtrack must not be mixed again'));
    captures = [];
    windowStarts = 0;
    const trackResume = path.join(root, 'track-resumed.mp4');
    const withTrack = await makeService(undefined, 'driver-c').startFormalExport(input(trackResume, 6), async () => {}).completion;
    expect(withTrack).toMatchObject({ render: { reusedEncodedVideo: true, totalBytes: 0 } });
    expect(withTrack.exportStats).toMatchObject({ renderedFrames: 0, encodedReuseFrames: 12,
      encoderInputFrames: 0, encoderInputBytes: 0, route: 'track', soundtrack: 'reused', renderedByShot: { [shot.id]: 0 } });
    expect(attach).toHaveBeenCalledTimes(2);
    expect(remix).not.toHaveBeenCalled();
    remix.mockRestore();
    attach.mockRestore();
    expect(captures).toEqual([]);
    expect(windowStarts).toBe(0);
    expect(await decoded(trackResume)).toEqual(await decoded(baseline));

    const track = path.join(checkpointDirectory, 'silent.track');
    const trackBytes = await readFile(track);
    trackBytes[trackBytes.length >> 1] = trackBytes[trackBytes.length >> 1]! ^ 0xff;
    await writeFile(track, trackBytes);
    const exact = path.join(root, 'intact-edition.mp4');
    const delivered = await makeService(undefined, 'driver-c').startFormalExport(input(exact, 7), async () => {}).completion;
    expect(delivered.exportStats).toMatchObject({ route: 'edition', renderedFrames: 0, encodedReuseFrames: 12 });
    expect(await decoded(exact)).toEqual(await decoded(baseline));
    await writeFile(edition, 'damaged as well');
    const afterDamage = path.join(root, 'after-damage.mp4');
    const recovered = await makeService(undefined, 'driver-c').startFormalExport(input(afterDamage, 8), async () => {}).completion;
    expect(recovered.render).not.toHaveProperty('reusedEncodedVideo');
    expect(await decoded(afterDamage)).toEqual(await decoded(baseline));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);


it('estimates reuse and exports silent MP4 without expanding nested audio occurrences', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-silent-composition-'));
  const occurrences = vi.spyOn(compositionPlayback, 'resolveCompositionAudioClips');
  try {
    const base = buildProject();
    const clean = ProjectSchema.parse({ ...base, shots: base.shots.map(shot => ({
      ...shot, durationMs: 500, dialogues: [], audioClips: [], timelineEvents: [],
      layers: shot.layers.filter(layer => layer.source.kind === 'asset'),
    })) });
    const plain = clean.shots[0]!;
    const nestedId = crypto.randomUUID(), sequenceId = crypto.randomUUID();
    const both = ProjectSchema.parse({ ...clean, shots: [plain, { ...plain, id: nestedId, name: '循环素材',
      layers: plain.layers.map(layer => ({ ...layer, id: crypto.randomUUID() })), backgroundLayerId: null,
    }] });
    const inner = sealComposition(both, nestedId, { name: '循环内层', layerIds: [both.shots[1]!.layers[0]!.id] });
    const outer = sealComposition(inner.project, nestedId, { name: '循环外层', layerIds: [inner.instance.id] });
    const project = ProjectSchema.parse({ ...outer.project, activeEditorialSequenceId: sequenceId,
      editorialSequences: [{ id: sequenceId, name: '无声出片', occurrences: [plain.id, nestedId].map(shotId => ({
        id: crypto.randomUUID(), shotId, sourceInMs: 0, sourceOutMs: 125,
      })) }],
    });
    const width = 16, height = 16, fps = 24;
    const pngBytes = Uint8Array.from(encodeRgbaPng({ width, height, data: new Uint8Array(width * height * 4) }));
    const sha256 = createHash('sha256').update(pngBytes).digest('hex');
    const media = project.assets.filter(asset => asset.kind === 'image').map(asset => ({
      assetId: asset.id, kind: 'image', mimeType: 'image/png', bytes: pngBytes,
    }));
    const renderer: FrameRenderer = {
      loadProbe: async () => { throw new Error('Expected formal export'); },
      loadFormal: async ({ jobId }) => ({ jobId, acknowledged: true }),
      renderFrame: async request => ({ ...request, width, height, pngBytes }),
      cancelJob: () => true,
    };
    const fileSystem = new FileSystemService(path.join(root, 'work'), {
      inspectWindowsVolume: async () => ({ driveType: 'Fixed', fileSystem: 'NTFS' }),
    });
    const adapter = new FFmpegAdapter({ ffmpegPath, ffprobePath });
    // PATH ffmpeg is sufficient for real encoding but normally disables disk reuse.
    adapter.getResumeEncoderIdentity = async () => 'installed-test-encoder';
    const service = new ExportService(renderer, fileSystem, adapter, new ExportVisualIntermediate(path.join(root, 'cache'), 'gpu'));
    const input = { media, candidate: { project, projectId: project.id, projectRoot: root, dirtyAtCapture: false,
      openInstanceId: 1, cameraMode: 'static', mediaManifest: media.map(({ assetId, kind, mimeType }) => ({ assetId, kind, mimeType, sha256 })),
      outputIntent: { targetPath: path.join(root, 'silent.mp4'), overwriteApproved: false },
      renderSettings: configureFormalOutput({ ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width, height, fps, audio: false }, 'mp4'),
    } } as unknown as FrozenExportInput;
    // The scoped pictures are eligible for estimation, but the active
    // sequence still has a nested shot outside that visual range.
    expect(await service.estimateReuse({ ...input.candidate, scope: { kind: 'range', startMs: 0, endMs: 125 } }))
      .toEqual({ status: 'unavailable', reason: 'no-segment-plan',
        // #2309 qualifies metadata only for the actual scoped visual
        // samples. An out-of-scope composition cannot deny that metadata,
        // but the single short group still has no encoded-segment plan.
        editorialPlan: { status: 'planned', sequenceId, totalFrames: 3, fps,
          rows: [{ fromFrame: 0, endFrameExclusive: 3, occurrenceId: project.editorialSequences![0]!.occurrences[0]!.id,
            shotId: plain.id, takeId: null, sourceInMs: 0, sourceOutMs: 125,
            rate: 1, reverse: false, firstSourceMs: 0, lastSourceMs: 83,
            eligibility: 'metadata-candidate', reason: 'editorial-route-unverified',
            dependencyKey: expect.stringMatching(/^[a-f0-9]{64}$/u) }],
        },
      });
    // The unscoped visual plan still includes the nested composition and
    // remains explicitly unsupported. No advisory key licenses a cache hit.
    const fullEstimate = await service.estimateReuse({ ...input.candidate, scope: { kind: 'sequence', sequenceId } });
    expect(fullEstimate).toMatchObject({ status: 'unavailable', reason: 'unsupported-layer',
      editorialPlan: { status: 'planned', totalFrames: 6,
        rows: [expect.objectContaining({ eligibility: 'not-eligible', reason: 'unsupported-layer' }),
          expect.objectContaining({ eligibility: 'not-eligible', reason: 'unsupported-layer' })] } });
    if (fullEstimate.editorialPlan?.status === 'planned') {
      expect(fullEstimate.editorialPlan.rows.every(row => row.dependencyKey === undefined)).toBe(true);
    }
    const estimatedAudioCalls = occurrences.mock.calls.length;
    occurrences.mockClear();
    const result = await service.startFormalExport(input, async () => {}).completion;
    expect(result.probe).toMatchObject({ frameCount: 6, hasAudio: false });
    expect({ estimate: estimatedAudioCalls, export: occurrences.mock.calls.length }).toEqual({ estimate: 0, export: 0 });
  } finally {
    occurrences.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

it.each([500, 2600])('resumes a %ims scoped idle render from accepted pixels after abort and an unrelated later shot edit', async durationMs => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-scoped-idle-resume-'));
  vi.stubEnv('PANDA_STAGE_EXPORT_INDEPENDENT_MP4', '0');
  try {
    const width = 16, height = 16, fps = 24;
    const frameCount = formalFrameCount(durationMs, fps);
    const base = buildProject();
    const first = base.shots[0]!;
    const shot = ProjectSchema.parse({ ...base, shots: [{
      ...first, durationMs, dialogues: [], audioClips: [], timelineEvents: [],
      layers: first.layers.map(layer => layer.zIndex !== 1 ? layer : {
        ...layer, shotMotion: { tracks: [{
          target: { kind: 'layer', layerId: layer.id }, property: 'transform.offsetX',
          keys: [{ timeMs: 0, value: 0 }, { timeMs: frameTimeMs(frameCount - 1, fps), value: 48 }]
            .map(key => ({ ...key, interpolationToNext: 'linear' })),
        }] },
      }),
    }] }).shots[0]!;
    const later = { ...shot, id: crypto.randomUUID(), backgroundLayerId: null, layers: [] };
    const project = ProjectSchema.parse({ ...base, shots: [shot, later] });
    const pngBytes = encodeRgbaPng({ width, height, data: new Uint8Array(width * height * 4) });
    const media = project.assets.filter(asset => asset.kind === 'image').map(asset => ({
      assetId: asset.id, kind: 'image' as const, mimeType: 'image/png', bytes: pngBytes,
    }));
    const mediaManifest = media.map(({ bytes, ...item }) => ({
      ...item, sha256: createHash('sha256').update(bytes).digest('hex'),
    }));
    const captures: number[] = [];
    const interrupt = new AbortController();
    let stopAfterPrefix = true;
    let firstLayerX = 0;
    const renderer: FrameRenderer = {
      supportsRawRgba: true,
      loadProbe: async () => { throw new Error('Expected formal renderer'); },
      loadFormal: async ({ jobId, project: frozen }) => {
        firstLayerX = frozen.shots.find(row => row.id === shot.id)!.layers[0]!.x;
        return { jobId, acknowledged: true };
      },
      renderFrame: async request => {
        if (stopAfterPrefix && request.frameIndex >= 3) {
          // At most one additional capture can be in flight before its predecessor commits.
          await new Promise<never>((_, reject) => {
            const rejectIfAborted = () => reject(interrupt.signal.reason);
            if (interrupt.signal.aborted) rejectIfAborted();
            else interrupt.signal.addEventListener('abort', rejectIfAborted, { once: true });
          });
        }
        captures.push(request.frameIndex);
        return { ...request, rgbaAttemptId: request.rgbaAttemptId!, width, height,
          rgbaBytes: Uint8Array.from({ length: width * height * 4 }, (_, i) =>
            i % 4 === 3 ? 255 : (request.frameIndex + firstLayerX) % 256) };
      },
      cancelJob: () => true,
    };
    const fs = new FileSystemService(path.join(root, 'work'), {
      inspectWindowsVolume: async () => ({ driveType: 'Fixed', fileSystem: 'NTFS' }),
    });
    const adapter = new FFmpegAdapter({ ffmpegPath, ffprobePath });
    adapter.getResumeEncoderIdentity = async () => 'scoped-idle-fixture';
    const cacheRoot = path.join(root, 'cache');
    const service = (cache = cacheRoot) => new ExportService(renderer, fs, adapter, new ExportVisualIntermediate(cache, 'gpu'));
    const targetPath = path.join(root, 'never-published.mp4');
    const input = (model: typeof project) => ({ media, candidate: {
      project: model, projectId: model.id, projectRoot: root, openInstanceId: 1, dirtyAtCapture: true,
      cameraMode: 'static', mediaManifest, scope: { kind: 'shot', shotId: shot.id },
      outputIntent: { targetPath, overwriteApproved: false },
      renderSettings: configureFormalOutput({ ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width, height, fps, audio: false }, 'mp4'),
    } }) as unknown as FrozenExportInput;

    let identity: string | undefined;
    const pending = service().renderIdle(input(project), interrupt.signal, (_completed, _total, retained, resume) => {
      if (retained === 3) {
        identity = resume?.identity;
        interrupt.abort();
      }
    });
    await expect(pending).rejects.toThrow();
    expect(interrupt.signal.aborted).toBe(true);
    expect(captures).toEqual([0, 1, 2]);
    const journal = async () => (await readdir(path.join(cacheRoot, 'frames'))).filter(name => name.endsWith('.frame'));
    expect(await journal()).toHaveLength(3);
    stopAfterPrefix = false;

    captures.length = 0;
    const unrelated = ProjectSchema.parse({ ...project, shots: [shot, { ...later, name: '后镜另改' }] });
    expect(identity).toBeTruthy();
    const second = new AbortController();
    let reloaded: { identity: string; limit: number } | undefined;
    await expect(service().renderIdle(input(unrelated), second.signal, (completed, _total, _retained, resume) => {
      if (completed === 1) {
        reloaded = resume;
        second.abort();
      }
    })).rejects.toThrow();
    expect(second.signal.aborted).toBe(true);
    expect(reloaded).toEqual({ identity, limit: 3 });
    expect(captures).toEqual([]);
    const resumed = await service().renderIdle(input(unrelated), new AbortController().signal, () => {});
    expect(resumed).toMatchObject({ status: 'ready', totalFrames: frameCount, renderedFrames: frameCount - 3,
      encoderInputFrames: frameCount });
    expect(captures).toEqual(Array.from({ length: frameCount - 3 }, (_, index) => index + 3));
    expect(await journal()).toHaveLength(Math.min(frameCount, 2 * fps));

    if (durationMs > 2000) {
      const finish = async (name: string, cache?: string) => {
        const frozen = input(unrelated);
        const targetPath = path.join(root, name + '.mp4');
        const result = await service(cache).startFormalExport({ ...frozen, candidate: { ...frozen.candidate,
          dirtyAtCapture: false, outputIntent: { targetPath, selectionId: crypto.randomUUID(), fileName: path.basename(targetPath),
            overwriteApproved: false, targetIdentity: null },
        } }, async () => {}).completion;
        const decoded = (await run(ffmpegPath, ['-v', 'error', '-i', targetPath, '-map', '0:v:0', '-f', 'framemd5', '-'],
          { timeout: 5000 })).stdout;
        return { result, decoded };
      };
      const warmed = await finish('warmed');
      expect(warmed.result.exportStats).toMatchObject({ renderedFrames: 0, encodedReuseFrames: frameCount });
      const clean = await finish('cold', path.join(root, 'cold-cache'));
      expect(clean.result.exportStats).toMatchObject({ renderedFrames: frameCount });
      expect(warmed.decoded).toBe(clean.decoded);
    }

    captures.length = 0;
    const changedShot = { ...shot, layers: shot.layers.map((layer, index) => index === 0 ? { ...layer, x: layer.x + 1 } : layer) };
    const changed = ProjectSchema.parse({ ...project, shots: [changedShot, later] });
    await expect(service().renderIdle(input(changed), new AbortController().signal, () => {}))
      .resolves.toMatchObject({ status: 'ready', totalFrames: frameCount, renderedFrames: frameCount });
    expect(captures).toEqual(Array.from({ length: frameCount }, (_, i) => i));
    await expect(readFile(targetPath)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);
