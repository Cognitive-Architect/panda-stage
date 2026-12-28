import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { ProjectSchema, type Project } from '../../src/domain';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { ExportService, type FrameRenderer } from '../../src/main/services/ExportService';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { FileSystemService } from '../../src/main/services/FileSystemService';
import { ExportVisualIntermediate } from '../../src/main/services/export-visual-intermediate';
import { readSegmentSlots } from '../../src/main/services/export-cache-budget';
import type { FrozenExportInput } from '../../src/main/services/ExportPreparationService';
import { encodeRgbaPng, decodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { configureFormalOutput, DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../src/shared/export-output-profile';
import type { ExportLoadFormalRequest } from '../../src/shared/export-types';
import { buildProject, IDS } from '../unit/domain/testProject';

const run = promisify(execFile);
const sha = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');

it.each(['shots', 'sequence', 'sequence-fixed-rate'])('reuses only proven hard-cut mixed-media segments and compares every decoded frame and audio timestamp to a cold reference (%s)', async scope => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-mixed-segments-'));
  try {
    const windows = process.platform === 'win32';
    const executable = process.env.PANDA_STAGE_FFMPEG_PATH ?? (windows
      ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe') : 'ffmpeg');
    const ffmpegPath = path.isAbsolute(executable) ? executable : (await run('which', [executable])).stdout.trim();
    const ffprobePath = process.env.PANDA_STAGE_FFPROBE_PATH ?? (windows
      ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe') : 'ffprobe');
    const adapter = new FFmpegAdapter({ ffmpegPath, ffprobePath });
    const width = 16, height = 16, fps = 24;
    async function video(name: string, source: string) {
      const target = path.join(root, name + '.mp4');
      await run(ffmpegPath, ['-v', 'error', '-n', '-f', 'lavfi', '-i', source, '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', target]);
      const probe = await adapter.probeFlaNativeVideo(target);
      const bytes = Uint8Array.from(await readFile(target));
      return { bytes, videoTiming: { codec: probe.codec, streamIndex: probe.streamIndex, timeBase: probe.timeBase,
        startTick: probe.startTick, endTick: probe.endTick, presentationTicks: probe.presentationTicks, hasAudio: false } };
    }
    const source = await video('original-video', 'testsrc2=s=16x16:r=30000/1001:d=2');
    const replacement = await video('replacement-video', 'color=c=purple:s=16x16:r=30000/1001:d=2');
    // The formal output profile is integer 24fps. The real embedded source
    // instead uses noninteger 30000/1001 display timing.
    const { numerator, denominator } = source.videoTiming.timeBase;
    const ticks = source.videoTiming.presentationTicks;
    expect((ticks[1]! - ticks[0]!) * numerator / denominator).toBeCloseTo(1001 / 30000, 10);
    const wav = path.join(root, 'continuous.wav');
    await run(ffmpegPath, ['-v', 'error', '-n', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=3', wav]);
    const sound = Uint8Array.from(await readFile(wav));
    const videoId = randomUUID(), soundId = randomUUID(), secondId = randomUUID(), thirdId = randomUUID();
    const base = buildProject(), original = base.shots[0]!;
    const layer = original.layers.find(item => item.id === IDS.layerAsset)!;
    const solid = (red: number) => Uint8Array.from(encodeRgbaPng({ width, height,
      data: Uint8Array.from({ length: width * height * 4 }, (_, i) => [red, 80, 100, 255][i % 4]!) }));
    const still = solid(35);
    const durations = [1041, 917, 660], starts = [0, 1041, 1958];
    const ids = [original.id, secondId, thirdId];
    const make = (changed = false) => {
      const media = changed ? replacement : source;
      return ProjectSchema.parse({ ...base, characters: [], voiceProfiles: [], assets: [
        { ...base.assets[0]!, width, height, sha256: sha(still) },
        { id: videoId, kind: 'video', name: '内嵌视频', relativePath: 'assets/movie.mp4',
          mimeType: 'video/mp4', width, height, sha256: sha(media.bytes), videoTiming: media.videoTiming },
        { id: soundId, kind: 'audio', name: '连续声', relativePath: 'assets/tone.wav', mimeType: 'audio/wav',
          durationMs: 3000, sha256: sha(sound) },
      ], shots: ids.map((id, i) => ({ ...original, id, name: '镜头' + i, durationMs: durations[i]!,
        backgroundLayerId: null, timelineEvents: [], dialogues: [], layers: [{ ...layer, x: i === 0 && changed ? 540 : 500,
          source: i === 1 ? { kind: 'video', assetId: videoId } : { kind: 'asset', assetId: IDS.assetBg } }],
        audioClips: [{ id: randomUUID(), name: '连续声', role: 'sfx', assetId: soundId,
          startMs: 0, endMs: durations[i]!, offsetMs: starts[i]!, volume: 1 }],
      })) });
    };
    const originalProject = make();
    // Preserve audio clip identities and unrelated source declarations in the edited project.
    const changedProject = ProjectSchema.parse({ ...originalProject,
      assets: originalProject.assets.map(item => item.id === videoId ? { ...item, sha256: sha(replacement.bytes), videoTiming: replacement.videoTiming } : item),
      shots: originalProject.shots.map((shot, i) => i === 0 ? { ...shot, layers: shot.layers.map(item => ({ ...item, x: 540 })) } : shot),
    });
    const cache = path.join(root, 'cache'), fs = new FileSystemService(path.join(root, 'work'), {
      inspectWindowsVolume: async () => ({ driveType: 'Fixed', fileSystem: 'NTFS' }),
    });
    const loadAndDeliver = async (name: string, project: Project, movie: Uint8Array, cacheDir: string) => {
      let loaded: ExportLoadFormalRequest;
      const samples = new Map<string, Uint8Array>();
      const captures: string[] = [];
      const sampleKeys: string[] = [];
      const samplePixels: Uint8Array[] = [];
      const renderer: FrameRenderer = {
        loadProbe: async () => { throw new Error('Expected formal render'); },
        loadFormal: async request => { loaded = request; samples.clear(); return { jobId: request.jobId, acknowledged: true }; },
        renderFrame: async request => {
          const shot = loaded.project.shots.find(row => row.id === request.shotId)!;
          captures.push(shot.id);
          for (const frame of request.videoFrames ?? []) samples.set(frame.assetId, frame.bytes);
          const pose = evaluateExportShotAtTime(loaded.project, shot, request.shotLocalTimeMs!);
          if (shot.id === secondId) {
            const key = pose.layers[0]!.assetId!;
            sampleKeys.push(key);
            const payload = samples.get(key);
            if (!payload) throw new Error('Expected exact decoded sample ' + key);
            const decoded = decodeRgbaPng(payload);
            samplePixels.push(decoded.data.filter((_, i) => i % 4 !== 3));
            expect(decoded).toMatchObject({ width, height });
            // The actual hidden renderer also composes samples into its own
            // RGBA canvas; do not hand source PNG color metadata to the sink.
            return { ...request, width, height, pngBytes: Uint8Array.from(encodeRgbaPng(decoded)) };
          }
          return { ...request, width, height, pngBytes: solid(Math.round(pose.layers[0]!.x * pose.layers[0]!.opacity) % 256) };
        },
        cancelJob: () => true,
      };
      const service = new ExportService(renderer, fs, adapter, new ExportVisualIntermediate(cacheDir, 'mixed-proof'));
      const media: FrozenExportInput['media'] = [
        { assetId: IDS.assetBg, kind: 'image', mimeType: 'image/png', bytes: still },
        { assetId: videoId, kind: 'video', mimeType: 'video/mp4', bytes: Uint8Array.from(movie) },
        { assetId: soundId, kind: 'audio', mimeType: 'audio/wav', bytes: sound },
      ];
      const outputPath = path.join(root, name + '.mp4');
      const input = { media, candidate: {
        ...(project.activeEditorialSequenceId && { scope: { kind: 'sequence', sequenceId: project.activeEditorialSequenceId } }),
        project, projectRoot: root, projectId: project.id, openInstanceId: 1, dirtyAtCapture: false,
        cameraMode: 'static', mediaManifest: media.map(({ assetId, kind, mimeType, bytes }) => ({ assetId, kind, mimeType, sha256: sha(bytes!) })),
        renderSettings: configureFormalOutput({ ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width, height, fps,
          ...(scope === 'sequence-fixed-rate' && { videoBitrateKbps: 6500, quality: 'high' as const }) }, 'mp4'),
        outputIntent: { targetPath: outputPath, overwriteApproved: false },
      } } as unknown as FrozenExportInput;
      const result = await service.startFormalExport(input, async () => undefined).completion;
      const decode = async (selector: 'v:0' | 'a:0') =>
        (await run(ffmpegPath, ['-v', 'error', '-i', outputPath, '-map', '0:' + selector, '-f', 'framemd5', '-'])).stdout;
      const pixels = (await run(ffmpegPath, ['-v', 'error', '-i', outputPath, '-map', '0:v:0', '-pix_fmt', 'rgb24',
        '-f', 'rawvideo', '-'], { encoding: 'buffer' })).stdout;
      return { result, captures, sampleKeys, samplePixels, picture: await decode('v:0'), audio: await decode('a:0'), pixels, bytes: await readFile(outputPath) };
    };
    vi.stubEnv('PANDA_STAGE_EXPORT_INDEPENDENT_MP4', '1');
    if (scope !== 'shots') {
      const sequenceId = randomUUID();
      const edit = ProjectSchema.parse({ ...originalProject, activeEditorialSequenceId: sequenceId,
        editorialSequences: [{ id: sequenceId, name: '两次出场', occurrences: [
          { id: randomUUID(), shotId: original.id, sourceInMs: 15, sourceOutMs: 1016 },
          { id: randomUUID(), shotId: secondId, sourceInMs: 37, sourceOutMs: 838 },
          { id: randomUUID(), shotId: secondId, sourceInMs: 113, sourceOutMs: 914, reverse: true, rate: 1.25 },
          { id: randomUUID(), shotId: thirdId, sourceInMs: 0, sourceOutMs: 660 },
        ] }] });
      const first = await loadAndDeliver('cut', edit, source.bytes, cache);
      const again = await loadAndDeliver('repeat-cut', edit, source.bytes, cache);
      const frames = first.result.probe.frameCount;
      expect(frames).toBe(75);
      expect(first.captures.filter(id => id === secondId)).toHaveLength(34);
      expect(first.result.exportStats).toMatchObject({ route: 'segments', encodedReuseFrames: 0, encoderInputFrames: frames });
      expect(again.result.exportStats).toMatchObject({ route: 'segments', encodedReuseFrames: frames, encoderInputFrames: 0 });
      expect(again.captures).toEqual([]);
      expect(again.picture).toBe(first.picture);
      expect(again.audio).toBe(first.audio);
      if (scope === 'sequence') {
        // Exercise normal CRF delivery as well as the explicit desktop
        // bitrate. Same-route cold and resumed decodes must match exactly.
        const cold = await loadAndDeliver('first-cold', edit, source.bytes, path.join(root, 'empty-cut'));
        expect(cold.captures).toHaveLength(75);
        expect(cold.picture).toBe(first.picture);
        expect(cold.audio).toBe(first.audio);
        const forward = ProjectSchema.parse({ ...edit, editorialSequences: edit.editorialSequences!.map(sequence =>
          ({ ...sequence, occurrences: sequence.occurrences.map((row, i) => i === 2 ? { ...row, reverse: undefined } : row) })) });
        const switched = await loadAndDeliver('forward', forward, source.bytes, cache);
        expect(switched.result.exportStats).toMatchObject({ encodedReuseFrames: 60, encoderInputFrames: 15 });
        expect(switched.sampleKeys).toHaveLength(15);
        expect(switched.sampleKeys).not.toEqual(first.sampleKeys.slice(-15));
        const scoped = ProjectSchema.parse({ ...edit, editorialSequences: edit.editorialSequences!.map(sequence =>
          ({ ...sequence, occurrences: sequence.occurrences.map((row, i) => i === 1
            ? { ...row, sourceInMs: 110, sourceOutMs: 911 } : row) })) });
        const shifted = await loadAndDeliver('shifted', scoped, source.bytes, cache);
        expect(shifted.result.exportStats).toMatchObject({ encodedReuseFrames: 56, encoderInputFrames: 19 });
        vi.stubEnv('PANDA_STAGE_EXPORT_INDEPENDENT_MP4', '0');
        const ordinary = await loadAndDeliver('ordinary-cut', edit, source.bytes, path.join(root, 'ordinary-cut'));
        expect(ordinary.sampleKeys).toEqual(first.sampleKeys);
        expect(ordinary.samplePixels).toEqual(first.samplePixels);
        expect(ordinary.audio).toBe(first.audio);
        expect(ordinary.pixels).toHaveLength(first.pixels.length);
        return;
      }
      // The two occurrences use different windows and clocks. Changing one
      // still or replacing the movie must not invalidate the other sources.
      const faded = ProjectSchema.parse({ ...edit, shots: edit.shots.map(shot => shot.id === thirdId
        ? { ...shot, layers: shot.layers.map(row => ({ ...row, opacity: 0.5 })) } : shot) });
      const local = await loadAndDeliver('fade', faded, source.bytes, cache);
      expect(local.result.exportStats).toMatchObject({ encodedReuseFrames: 59, encoderInputFrames: 16 });
      expect(new Set(local.captures)).toEqual(new Set([thirdId]));
      expect(local.picture).not.toBe(first.picture);
      expect(local.audio).toBe(first.audio);
      const replaced = ProjectSchema.parse({ ...faded, assets: changedProject.assets });
      const swap = await loadAndDeliver('swap', replaced, replacement.bytes, cache);
      expect(swap.result.exportStats).toMatchObject({ encodedReuseFrames: 41, encoderInputFrames: 34 });
      expect(new Set(swap.captures)).toEqual(new Set([secondId]));
      expect(swap.picture).not.toBe(local.picture);
      const cold = await loadAndDeliver('swap-cold', replaced, replacement.bytes, path.join(root, 'new-cut'));
      expect(swap.picture).toBe(cold.picture);
      expect(swap.audio).toBe(cold.audio);
      expect(swap.audio).toBe(first.audio);
      // Refuse a false source digest even if slots exist under that declaration.
      const stale = await loadAndDeliver('stale', edit, replacement.bytes, cache);
      expect(stale.result.exportStats).toMatchObject({ encodedReuseFrames: 0, encoderInputFrames: 75 });
      expect(stale.captures).toHaveLength(75);
      const refuse = vi.spyOn(adapter, 'joinIndependentMp4Segments').mockRejectedValueOnce(new Error('Controlled join failure'));
      const fallback = await loadAndDeliver('cut-fallback', edit, source.bytes, cache);
      refuse.mockRestore();
      expect(fallback.result.exportStats).toMatchObject({ encodedReuseFrames: 0, encoderInputFrames: 75, fallbacks: ['segments'] });
      vi.stubEnv('PANDA_STAGE_EXPORT_INDEPENDENT_MP4', '0');
      const ordinary = await loadAndDeliver('cut-cold', edit, source.bytes, path.join(root, 'ordinary-cut'));
      expect(fallback.picture).toBe(ordinary.picture);
      expect(ordinary.audio).toBe(first.audio);
      expect(first.sampleKeys).toEqual(ordinary.sampleKeys);
      expect(first.samplePixels).toEqual(ordinary.samplePixels);
      expect(first.sampleKeys).toHaveLength(34);
      const clocks = (track: string) => track.split(/\r?\n/u).filter(line => /^0,/u.test(line))
        .map(line => line.split(',').slice(1, 4).map(Number));
      expect(clocks(first.picture)).toEqual(clocks(ordinary.picture));
      expect(clocks(first.picture).at(-1)).toEqual([74, 74, 1]);
      expect(ordinary.pixels).toHaveLength(75 * width * height * 3);
      expect(first.pixels).toHaveLength(ordinary.pixels.length);
      const errors = first.pixels.map((value, i) => Math.abs(value - ordinary.pixels[i]!));
      expect(errors.reduce((a, b) => a + b, 0) / errors.length).toBeLessThanOrEqual(2);
      expect(Math.max(...errors)).toBeLessThanOrEqual(16);
      expect(await readFile(first.result.outputPath)).toEqual(first.bytes);
      return;
    }
    const first = await loadAndDeliver('first', originalProject, source.bytes, cache);
    expect(first.result.exportStats, JSON.stringify({ diagnostics: first.result.diagnostics, warnings: first.result.deliveryWarnings, stats: first.result.exportStats })).toMatchObject({ route: 'segments', encodedReuseFrames: 0, encoderInputFrames: 63,
      segmentRedrawReasons: { 'unverified-mixed-media': 22 } });
    expect(first.result.probe).toMatchObject({ frameCount: 63, hasAudio: true, fps });
    expect((await readSegmentSlots(cache)).filter(Boolean)).toHaveLength(2);
    const repeated = await loadAndDeliver('repeat', originalProject, source.bytes, cache);
    expect(repeated.result.exportStats).toMatchObject({ renderedByShot: { [ids[0]!]: 0, [secondId]: 22, [thirdId]: 0 },
      encodedReuseFrames: 41, encoderInputFrames: 22 });
    expect(repeated.picture).toEqual(first.picture); expect(repeated.audio).toEqual(first.audio);
    const changed = await loadAndDeliver('changed', changedProject, replacement.bytes, cache);
    expect(changed.result.exportStats).toMatchObject({ route: 'segments', encodedReuseFrames: 16, encoderInputFrames: 47,
      renderedByShot: { [thirdId]: 0, [secondId]: 22 } });
    expect(changed.captures).not.toContain(thirdId);
    const cold = await loadAndDeliver('cold', changedProject, replacement.bytes, path.join(root, 'empty'));
    expect(cold.result.exportStats).toMatchObject({ encodedReuseFrames: 0, encoderInputFrames: 63 });
    expect(changed.picture).toEqual(cold.picture); expect(changed.audio).toEqual(cold.audio);
    expect(changed.picture).not.toEqual(first.picture); expect(changed.audio).toEqual(first.audio);
    // A refused concatenation must restart the same frozen media and redraw
    // its video supply, not carry the consumed renderer cache into a retry.
    const refuse = vi.spyOn(adapter, 'joinIndependentMp4Segments').mockRejectedValueOnce(new Error('Controlled join failure'));
    const fallback = await loadAndDeliver('fallback', changedProject, replacement.bytes, cache);
    refuse.mockRestore();
    expect(fallback.result.exportStats).toMatchObject({ route: 'sequence', encodedReuseFrames: 0, encoderInputFrames: 63,
      fallbacks: ['segments'] });
    expect(fallback.result.probe).toMatchObject({ frameCount: 63, hasAudio: true, fps });
    vi.stubEnv('PANDA_STAGE_EXPORT_INDEPENDENT_MP4', '0');
    const complete = await loadAndDeliver('ordinary-reference', changedProject, replacement.bytes, path.join(root, 'ordinary'));
    expect(fallback.picture).toEqual(complete.picture);
    expect(fallback.audio).toEqual(complete.audio);
    // Successful stitched vs ordinary (not another cold segmented run):
    // packet layouts may differ, but decoded CFR timing and all picture
    // slots including the last must agree. H264 is lossy with distinct GOPs,
    // so measure actual RGB error rather than demand identical encoded bytes.
    const clockRows = (frames: string) => frames.split(/\r?\n/u).filter(line => /^0,/u.test(line))
      .map(line => line.split(',').slice(0, 5).join(','));
    const actualClock = clockRows(changed.picture);
    expect(actualClock).toHaveLength(63);
    expect(actualClock).toEqual(clockRows(complete.picture));
    expect(actualClock.at(-1)?.split(',').slice(1, 4).map(Number)).toEqual([62, 62, 1]);
    expect(changed.audio).toEqual(complete.audio);
    expect(changed.pixels).toHaveLength(63 * width * height * 3);
    expect(complete.pixels).toHaveLength(changed.pixels.length);
    let maximum = 0, sum = 0, tailMaximum = 0;
    for (let i = 0; i < changed.pixels.length; i++) {
      const error = Math.abs(changed.pixels[i]! - complete.pixels[i]!);
      maximum = Math.max(maximum, error);
      sum += error;
      if (i >= (63 - 1) * width * height * 3) tailMaximum = Math.max(tailMaximum, error);
    }
    const mean = sum / changed.pixels.length;
    expect(mean, JSON.stringify({ mean, maximum, tailMaximum })).toBeLessThanOrEqual(2);
    expect(maximum, JSON.stringify({ mean, maximum, tailMaximum })).toBeLessThanOrEqual(16);
    expect(tailMaximum, JSON.stringify({ mean, maximum, tailMaximum })).toBeLessThanOrEqual(4);

    expect(await readFile(first.result.outputPath)).toEqual(first.bytes);
  } finally { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); }
}, 60_000);
