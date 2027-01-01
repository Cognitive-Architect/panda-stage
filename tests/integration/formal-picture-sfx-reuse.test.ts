import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { ProjectSchema, type Project } from '../../src/domain';
import { ExportService, type FrameRenderer } from '../../src/main/services/ExportService';
import { ExportVisualIntermediate } from '../../src/main/services/export-visual-intermediate';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { FileSystemService } from '../../src/main/services/FileSystemService';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import type { FrozenExportInput } from '../../src/main/services/ExportPreparationService';
import { configureFormalOutput, DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../src/shared/export-output-profile';
import type { ExportScope } from '../../src/shared/export-preparation-types';
import { resolveExportScope } from '../../src/shared/export-types';
import { planImpactRework } from '../../src/domain/services/ImpactReworkService';
import type { DialogueSilence } from '../../src/shared/dialogue-silence';
import { buildProject, IDS } from '../unit/domain/testProject';

const run = promisify(execFile);
const onWindows = process.platform === 'win32';
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

it.each(['shot', 'sequence', 'voice', 'reopened', 'protected'] as const)('reuses exactly the encoded picture after a mix-only change in a formal %s', async kind => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-verified-foley-picture-'));
  // This suite pins the legacy whole-track/pipe contract, including actual
  // streaming and encoder-tail timing, transition and first/last sound.
  // The default independent editorial route has its own formal segment suite.
  vi.stubEnv('PANDA_STAGE_EXPORT_INDEPENDENT_MP4', '0');
  try {
    const executable = process.env.PANDA_STAGE_FFMPEG_PATH ?? (onWindows
      ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe') : 'ffmpeg');
    const ffmpegPath = path.isAbsolute(executable) ? executable : (await run('which', [executable], { timeout: 5000 })).stdout.trim();
    const ffprobePath = process.env.PANDA_STAGE_FFPROBE_PATH ?? (onWindows
      ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe') : 'ffprobe');
    const adapter = new FFmpegAdapter({ ffmpegPath, ffprobePath });
    const fs = new FileSystemService(path.join(root, 'work'), {
      inspectWindowsVolume: async () => ({ driveType: 'Fixed', fileSystem: 'NTFS' }),
    });
    const generateTone = async (frequency: number) => {
      const target = path.join(root, frequency + '.wav');
      await run(ffmpegPath, ['-v', 'error', '-n', '-f', 'lavfi', '-i', 'sine=frequency=' + frequency + ':duration=0.25', target]);
      return Uint8Array.from(await readFile(target));
    };
    const [impact1, impact2, portraitImpact, adoptedImpact] = await Promise.all([generateTone(430), generateTone(980), generateTone(710), generateTone(580)]);
    const [audioId, shotA, shotB, sequenceId, alternateSoundId] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const isVoice = kind === 'voice';
    const long = kind === 'reopened' || kind === 'protected';
    const inputAsset = { id: audioId, kind: 'audio' as const, name: '碰撞', relativePath: 'assets/impact.wav',
      mimeType: 'audio/wav', durationMs: 250, ...(isVoice && { sha256: sha(impact1) }) };
    const alternateAsset = { ...inputAsset, id: alternateSoundId, relativePath: 'assets/alternate.wav', sha256: sha(adoptedImpact) };
    const clipId = randomUUID();
    const base = buildProject();
    const original = base.shots[0]!;
    const shots = [shotA, shotB].map((id, i) => ({
      ...original, id, name: 'Cut ' + i, durationMs: long ? 30_000 : 1250, timelineEvents: [],
      dialogues: i === 0 && isVoice ? [{ id: randomUUID(), characterId: IDS.character, voiceProfileId: IDS.voiceProfile,
        text: '你好', startMs: 250, endMs: 500, subtitleStyleId: IDS.subtitle, audioClipId: clipId }] : [],
      layers: original.layers.filter(layer => layer.source.kind === 'asset'),
      audioClips: i === 0 ? [{ id: clipId, name: '碰撞', assetId: audioId, role: isVoice ? 'dialogue' as const : 'sfx' as const,
        startMs: 250, endMs: 500, offsetMs: 0, volume: 1 }] : [],
    }));
    const scope: ExportScope = kind === 'sequence' ? { kind, sequenceId } : { kind: 'shot', shotId: shotA };
    const project = ProjectSchema.parse({ ...base, shots, assets: [...base.assets, inputAsset, alternateAsset], activeEditorialSequenceId: kind === 'sequence' ? sequenceId : undefined,
      editorialSequences: kind === 'sequence' ? [{ id: sequenceId, name: '全片', occurrences: shots.map(shot => ({
        id: randomUUID(), shotId: shot.id, sourceInMs: 0, sourceOutMs: shot.durationMs,
      })) }] : [] });
    const image = encodeRgbaPng({ width: 16, height: 16, data: Uint8Array.from({ length: 1024 }, (_, i) => i % 4 === 3 ? 255 : 18) });
    const pictures: FrozenExportInput['media'] = [...new Set(shots[0]!.layers.flatMap(layer =>
      layer.source.kind === 'asset' ? [layer.source.assetId] : []))].map(assetId => ({
      assetId, kind: 'image', mimeType: 'image/png', bytes: Uint8Array.from(image),
    }));
    const capture = vi.fn();
    const startRenderer = vi.fn(async () => {});
    let dimensions = { width: 24, height: 16 };
    const renderer: FrameRenderer = {
      prepareJob: startRenderer, loadProbe: async () => { throw new Error('formal only'); },
      loadFormal: async request => { dimensions = request.renderSettings!; return { jobId: request.jobId, acknowledged: true }; },
      renderFrame: async request => {
        capture(request.frameIndex, request.shotId);
        const { width, height } = dimensions;
        const data = Uint8Array.from({ length: width * height * 4 }, (_, i) => i % 4 === 3 ? 255 : (i + 7 * request.frameIndex) % 256);
        return { ...request, width, height, pngBytes: Uint8Array.from(encodeRgbaPng({ width, height, data })),
          // Synthetic duration seam only; FFmpeg below is real. Deliberately
          // omit readback and some draw observations instead of inventing zero.
          captureTiming: { evaluationMs: 1, pngCaptureEncodeMs: 2, ...(capture.mock.calls.length > 1 && { primaryDrawMs: 3 }) } };
      },
      cancelJob: () => false,
    };
    const proofs = new Map<string, string>();
    const protection = {
      isEncryptionAvailable: () => true,
      encryptStringAsync: vi.fn(async (value: string) => {
        const token = randomUUID();
        proofs.set(token, value);
        return Buffer.from(token);
      }),
      decryptStringAsync: vi.fn(async (bytes: Buffer) => {
        const result = proofs.get(bytes.toString());
        if (!result) throw new Error('Unknown verification record');
        return { result, shouldReEncrypt: false };
      }),
    };
    const createService = () => new ExportService(renderer, fs, adapter,
      new ExportVisualIntermediate(path.join(root, 'cache'), 'muse-50-pixels'),
      undefined, undefined, undefined, undefined, undefined, kind === 'protected' ? protection : undefined);
    let sameSession = createService();
    const deliver = async (name: string, edit: Project, sound: Uint8Array<ArrayBuffer> | undefined, vertical = false, dialogueSilence?: DialogueSilence, mutedRoles?: FrozenExportInput['candidate']['mutedRoles']) => {
      capture.mockClear(); startRenderer.mockClear();
      const outputPath = path.join(root, name + '.mp4');
      const selectedSound = resolveExportScope(edit, scope).shots.flatMap(shot => shot.audioClips)[0]?.assetId ?? audioId;
      const media: FrozenExportInput['media'] = sound ? [...pictures, { assetId: selectedSound, kind: 'audio', mimeType: 'audio/wav', bytes: sound }] : pictures;
      const service = (kind === 'shot' || long) && !vertical ? sameSession : createService();
      const result = await service.startFormalExport({ media, candidate: {
        project: edit, projectRoot: root, projectId: edit.id, openInstanceId: 1, dirtyAtCapture: false,
        preparationTiming: { submittedAt: new Date().toISOString(), preflightMs: 5, freezeMs: 7 }, cameraMode: 'static', scope, dialogueSilence, mutedRoles,
        mediaManifest: media.map(asset => ({ assetId: asset.assetId, kind: asset.kind, mimeType: asset.mimeType, sha256: sha(asset.bytes!) })),
        renderSettings: configureFormalOutput({ ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION,
          width: vertical ? 16 : 24, height: vertical ? 24 : 16, fps: 24, audio: true }, 'mp4'),
        outputIntent: { targetPath: outputPath, overwriteApproved: false },
      } } as unknown as FrozenExportInput, async () => {}).completion;
      return { outputPath, result, captures: capture.mock.calls.length, launches: startRenderer.mock.calls.length };
    };
    const checkTrack = async (file: string, selector: 'v:0' | 'a:0') => {
      const { stdout } = await run(ffprobePath, ['-v', 'error', '-select_streams', selector, '-show_packets',
        '-show_entries', 'packet=pts,dts,duration,data_hash', '-show_data_hash', 'sha256', '-of', 'json', file]);
      return JSON.parse(stdout).packets as unknown[];
    };

    // Insert a deterministic duration into the real final-media probe's
    // clock without sleeping or touching FFmpeg's subprocess timeout.
    const probeDelayMs = 50_000;
    let probeCount = 0;
    let attached = false;
    const mix = vi.spyOn(adapter, 'renderFormalMp4Soundtrack');
    const first = await (async () => {
      vi.stubEnv('PANDA_STAGE_EXPORT_FRAME_TIMING', '1');
      if (kind !== 'shot') {
        try { return await deliver('first', project, impact1); }
        finally { vi.unstubAllEnvs(); }
      }
      let probeElapsedMs = 0;
      const now = performance.now.bind(performance);
      const probeVideo = adapter.probeVideo.bind(adapter);
      const attachSoundtrack = adapter.attachVerifiedSoundtrack.bind(adapter);
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => now() + probeElapsedMs);
      const attach = vi.spyOn(adapter, 'attachVerifiedSoundtrack').mockImplementation(async (...args) => {
        await attachSoundtrack(...args);
        attached = true;
      });
      const probe = vi.spyOn(adapter, 'probeVideo').mockImplementation(async (...args) => {
        const result = await probeVideo(...args);
        if (attached) { probeCount += 1; probeElapsedMs += probeDelayMs; }
        return result;
      });
      try { return await deliver('first', project, impact1); }
      finally { probe.mockRestore(); attach.mockRestore(); clock.mockRestore(); vi.unstubAllEnvs(); }
    })();
    // The frame-timing probe above restores its env stubs after the first
    // export. Keep this whole-track contract selected for subsequent exports.
    vi.stubEnv('PANDA_STAGE_EXPORT_INDEPENDENT_MP4', '0');
    const coldStats = first.result.exportStats!;
    expect(mix.mock.invocationCallOrder[0]).toBeLessThan(capture.mock.invocationCallOrder[0]!);
    mix.mockClear();
    expect(first.result.probe).toMatchObject({ hasAudio: true, audioCodecName: 'aac' });
    expect(coldStats).toMatchObject({ route: 'pipe', encodedReuseFrames: 0, soundtrack: 'mixed', avMux: 'performed',
      intervals: { prepareMs: expect.any(Number), mediaPreparationMs: expect.any(Number),
        renderAndStreamMs: expect.any(Number), encoderTailMs: expect.any(Number),
        muxMs: expect.any(Number), probeMs: expect.any(Number), cleanupAndPublishMs: expect.any(Number) },
      frameWork: { loadMs: expect.any(Number), mediaSupplyMs: expect.any(Number), renderRoundTripMs: expect.any(Number),
        sinkBackpressureMs: expect.any(Number), finalDrainMs: expect.any(Number), renderedPayloadBytes: expect.any(Number) } });
    if (kind === 'shot') {
      expect(attached).toBe(true);
      expect(probeCount).toBe(1);
      expect(coldStats.intervals.mixSoundtrackMs).toBeGreaterThanOrEqual(0);
      expect(coldStats.intervals.probeMs).toBeGreaterThanOrEqual(probeDelayMs);
      expect(coldStats.intervals.muxMs).toBeLessThan(probeDelayMs);
    }
    expect(coldStats.renderedFrames).toBeGreaterThan(0);
    expect(coldStats.captureWork).toMatchObject({ acceptedCaptures: coldStats.renderedFrames, stages: {
      evaluationMs: { measured: coldStats.renderedFrames, elapsedMs: coldStats.renderedFrames },
      pngCaptureEncodeMs: { measured: coldStats.renderedFrames, elapsedMs: 2 * coldStats.renderedFrames },
    } });
    if (coldStats.renderedFrames > 1) expect(coldStats.captureWork!.stages.primaryDrawMs).toEqual({
      measured: coldStats.renderedFrames - 1, elapsedMs: 3 * (coldStats.renderedFrames - 1),
    });
    else expect(coldStats.captureWork!.stages).not.toHaveProperty('primaryDrawMs');
    expect(coldStats.captureWork!.stages).not.toHaveProperty('pixelReadbackMs');
    expect(coldStats.deliveryTiming).toMatchObject({ preparation: { preflightMs: 5, freezeMs: 7 },
      submittedToPublishedMs: expect.any(Number), submittedToCompletedMs: expect.any(Number), playback: 'unobserved' });
    expect(coldStats.deliveryTiming!.submittedToCompletedMs).toBeGreaterThanOrEqual(coldStats.deliveryTiming!.submittedToPublishedMs!);
    expect(coldStats.frameWork!.renderedPayloadBytes).toBeGreaterThan(0);
    // Backing up the silent picture can overlap the mux, but the job must
    // drain it before returning. The next delivery reads that checkpoint.
    expect(coldStats.intervals.retainPictureMs).toBeGreaterThanOrEqual(0);
    expect(coldStats.intervals.encoderTailMs).toBeGreaterThanOrEqual(0);
    expect(coldStats.publishedMs).toBeGreaterThanOrEqual(0);
    expect(coldStats.elapsedMs).toBeGreaterThanOrEqual(coldStats.publishedMs!);
    if (kind === 'protected') {
      const probes = vi.spyOn(adapter, 'probeVideo');
      const cold = async (name: string, sound: Uint8Array<ArrayBuffer>, count?: number) => {
        probes.mockClear();
        sameSession = createService();
        const changed = await deliver(name, project, sound);
        expect(changed.result.exportStats).toMatchObject({
          route: 'track', renderedFrames: 0, encoderInputFrames: 0, encodedReuseFrames: 720,
        });
        expect(probes.mock.calls.map(args => args[2])).toEqual([count, 720]);
        return changed;
      };
      const reads = vi.spyOn(adapter, 'mp4PictureTable');
      const changed = await cold('reopened-directly', impact2, 720);
      // The protected receipt and the final comparison must refer to the
      // same checked picture. Inspect the silent source and delivery once each.
      expect(reads).toHaveBeenCalledTimes(2);
      expect(reads.mock.calls[1]![0]).not.toEqual(reads.mock.calls[0]![0]);
      reads.mockRestore();
      // One source receipt plus a distinct receipt for each of the two published editions.
      expect(protection.encryptStringAsync).toHaveBeenCalledTimes(3);
      expect(new Set(protection.encryptStringAsync.mock.calls.map(([digest]) => digest)).size).toBe(3);
      expect(await checkTrack(changed.outputPath, 'v:0')).toEqual(await checkTrack(first.outputPath, 'v:0'));
      expect(await checkTrack(changed.outputPath, 'a:0')).not.toEqual(await checkTrack(first.outputPath, 'a:0'));
      const swap = vi.spyOn(adapter, 'getProbeIdentity').mockResolvedValue('new binary');
      await cold('tool-changed', impact1);
      swap.mockRestore();
      protection.decryptStringAsync.mockRejectedValueOnce(new Error('Storage unavailable'));
      await cold('storage-error', impact2);
      const table = vi.spyOn(adapter, 'mp4PictureTable').mockResolvedValueOnce(undefined);
      await cold('packet-mismatch', impact1);
      table.mockRestore();
      await cold('intact-again', impact2, 720);
      // Even with a valid protected source, missing packet evidence on the
      // actual delivery still requires a full decode.
      const scan = adapter.mp4PictureTable.bind(adapter);
      const noDelivery = vi.spyOn(adapter, 'mp4PictureTable').mockImplementationOnce(scan)
        .mockResolvedValueOnce(undefined);
      probes.mockClear();
      sameSession = createService();
      await deliver('delivery-unchecked', project, impact1);
      expect(probes.mock.calls.map(args => args[2])).toEqual([720, undefined]);
      noDelivery.mockRestore();
      // Even a fully decodable, same-size, same-duration movie is the wrong
      // delivery when its picture differs from the one checked before mux.
      const other = path.join(root, 'red.mp4');
      await run(ffmpegPath, ['-v', 'error', '-n', '-f', 'lavfi', '-i', 'color=red:s=24x16:r=24:d=30',
        '-threads', '1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-an', other]);
      const attach = adapter.attachVerifiedSoundtrack.bind(adapter);
      const original = await checkTrack(first.outputPath, 'v:0');
      for (const mode of ['wrong-mux', 'replaced-warm-source', 'replaced-source'] as const) {
        if (mode === 'replaced-source') sameSession = createService();
        const mux = vi.spyOn(adapter, 'attachVerifiedSoundtrack').mockImplementationOnce(async (video, sound, out, signal) => {
          // Swap the staged path without changing the linked cache file so
          // the next test can also inject an in-place change after restart.
          if (mode === 'replaced-warm-source') await unlink(video);
          if (mode !== 'wrong-mux') await copyFile(other, video);
          await attach(mode === 'wrong-mux' ? other : video, sound, out, signal);
        });
        await expect(deliver(mode, project, impact2)).rejects.toThrow(/画面不一致/u);
        expect(mux).toHaveBeenCalledOnce();
        mux.mockRestore();
        await expect(readFile(path.join(root, mode + '.mp4'))).rejects.toMatchObject({ code: 'ENOENT' });
        expect(await checkTrack(first.outputPath, 'v:0')).toEqual(original);
      }
      // Neither a failed commit nor a cancelled probe can grant the next
      // process a shortened check, even if it left a valid private track.
      const dropCache = async () => {
        await rm(path.join(root, 'cache'), { recursive: true, force: true });
        sameSession = createService();
      };
      await dropCache();
      protection.encryptStringAsync.mockClear();
      const commit = vi.spyOn(fs, 'commitFormalOutputNoReplace').mockRejectedValueOnce(new Error('Cannot publish'));
      await expect(deliver('rejected', project, impact1)).rejects.toThrow();
      commit.mockRestore();
      expect(protection.encryptStringAsync).not.toHaveBeenCalled();
      await cold('after-failure', impact2);
      await dropCache();
      protection.encryptStringAsync.mockClear();
      const originalProbe = FFmpegAdapter.prototype.probeVideo.bind(adapter);
      probes.mockImplementationOnce(async (...args) => {
        const checked = await originalProbe(...args);
        expect(sameSession.cancelActiveJob()).toBe(true);
        return checked;
      });
      await expect(deliver('cancelled', project, impact1)).rejects.toThrow();
      expect(protection.encryptStringAsync).not.toHaveBeenCalled();
      await cold('after-cancel', impact2);
      return;
    }
    if (kind === 'reopened') {
      sameSession = createService();
      const probes = vi.spyOn(adapter, 'probeVideo');
      const restored = await deliver('reopened-original', project, impact1);
      expect(restored.result.exportStats?.route).toBe('edition');
      expect(probes.mock.calls.map(args => args[2])).toEqual([undefined]);
      probes.mockClear();
      const reads = vi.spyOn(adapter, 'mp4PictureTable');
      const changed = await deliver('reopened-new-sound', project, impact2);
      expect(reads).toHaveBeenCalledTimes(2);
      reads.mockRestore();
      expect(changed.result.exportStats).toMatchObject({
        route: 'track', renderedFrames: 0, encoderInputFrames: 0, encodedReuseFrames: 720,
      });
      expect(probes.mock.calls.map(args => args[2])).toEqual([720, 720]);
      expect(await checkTrack(changed.outputPath, 'v:0')).toEqual(await checkTrack(first.outputPath, 'v:0'));
      expect(await checkTrack(changed.outputPath, 'a:0')).not.toEqual(await checkTrack(first.outputPath, 'a:0'));
      return;
    }
    if (isVoice) {
      const dubbed = ProjectSchema.parse({ ...project, shots: project.shots.map(shot => ({ ...shot,
        audioClips: shot.audioClips.map(clip => ({ ...clip, assetId: alternateSoundId })),
      })) });
      const changed = await deliver('new-voice', dubbed, adoptedImpact);
      expect(changed).toMatchObject({ captures: 0, launches: 0, result: { exportStats: {
        route: 'track', renderedFrames: 0, encoderInputFrames: 0, encodedReuseFrames: 30, soundtrack: 'mixed',
      } } });
      expect(await checkTrack(changed.outputPath, 'v:0')).toEqual(await checkTrack(first.outputPath, 'v:0'));
      expect(await checkTrack(changed.outputPath, 'a:0')).not.toEqual(await checkTrack(first.outputPath, 'a:0'));
      const unvoiced = await deliver('unvoiced-edition', dubbed, undefined, false, undefined, ['dialogue']);
      expect(unvoiced).toMatchObject({ captures: 0, launches: 0, result: {
        probe: { hasAudio: false }, exportStats: { encodedReuseFrames: 30, avMux: 'not-needed' },
      } });
      expect(await checkTrack(unvoiced.outputPath, 'v:0')).toEqual(await checkTrack(changed.outputPath, 'v:0'));
      const differentSilence = await deliver('voice-silence', dubbed, adoptedImpact, false, {
        [alternateSoundId]: { sha256: alternateAsset.sha256, intervals: [[0, 125]] },
      });
      expect(differentSilence.captures).toBeGreaterThan(0);
      return;
    }
    const checks = vi.spyOn(adapter, 'probeVideo');
    if (kind === 'shot') {
      const duplicate = await deliver('same-edition', project, impact1);
      expect(duplicate.result.exportStats?.route).toBe('edition');
      expect(checks.mock.calls.map(args => args[2])).toEqual([30]);
      checks.mockClear();
    }
    expect(mix).not.toHaveBeenCalled();
    const replacement = await deliver('changed-sfx', project, impact2);
    expect(mix).toHaveBeenCalledTimes(1);
    expect(mix.mock.invocationCallOrder[0]).toBeLessThan(checks.mock.invocationCallOrder[0]!);
    mix.mockRestore();
    expect(replacement.result.exportStats!.intervals.probeAndRetainEditionMs).toBeGreaterThanOrEqual(0);
    const total = kind === 'shot' ? 30 : 60;
    // New sessions still decode the source. A fresh mux can reuse this
    // count only after the actual timed video packets match the source.
    expect(checks.mock.calls.map(args => args[2])).toEqual([kind === 'shot' ? 30 : undefined, total]);
    checks.mockRestore();
    expect(first.result.probe).toMatchObject({ frameCount: total, hasAudio: true });
    expect(replacement).toMatchObject({ captures: 0, launches: 0, result: { exportStats: {
      route: 'track', renderedFrames: 0, encoderInputFrames: 0, encodedReuseFrames: total, soundtrack: 'mixed', avMux: 'performed',
    } } });
    const firstTrack = await checkTrack(first.outputPath, 'v:0');
    expect(firstTrack).toHaveLength(total);
    expect(await checkTrack(replacement.outputPath, 'v:0')).toEqual(firstTrack);
    expect(await checkTrack(replacement.outputPath, 'a:0')).not.toEqual(await checkTrack(first.outputPath, 'a:0'));

    if (kind === 'sequence') {
      const occurrence = project.editorialSequences![0]!.occurrences[0]!;
      const edited = planImpactRework(project, { projectId: project.id, sequenceId, occurrenceId: occurrence.id, shotId: shotA,
        sourceInMs: 0, sourceOutMs: 1250, startMs: 0, endMs: 1250, rate: 1, reverse: false, sequenceTimeMs: 250, sourceTimeMs: 250 },
      { kind: 'sound', clipId: project.shots[0]!.audioClips[0]!.id, expectedAssetId: audioId, assetId: alternateSoundId });
      expect(edited.project.editorialSequences![0]!.occurrences[0]!.takeId).toBe(edited.takeId);
      const edition = await deliver('adopted-impact', edited.project, adoptedImpact);
      expect(edition).toMatchObject({ captures: 0, launches: 0, result: { exportStats: {
        route: 'track', renderedFrames: 0, encoderInputFrames: 0, encodedReuseFrames: total, soundtrack: 'mixed',
      } } });
      expect(await checkTrack(edition.outputPath, 'v:0')).toEqual(firstTrack);
      expect(await checkTrack(edition.outputPath, 'a:0')).not.toEqual(await checkTrack(first.outputPath, 'a:0'));
    }
    const withoutSound = ProjectSchema.parse({ ...project, shots: project.shots.map(shot => ({ ...shot, audioClips: [] })) });
    const removed = await deliver('removed-last-sfx', withoutSound, undefined);
    expect(removed).toMatchObject({ captures: 0, launches: 0, result: { probe: { hasAudio: false, frameCount: total },
      exportStats: { route: 'track', renderedFrames: 0, encodedReuseFrames: total, avMux: 'not-needed' } } });
    expect(await checkTrack(removed.outputPath, 'v:0')).toEqual(firstTrack);
    const vertical = await deliver('portrait-first-silent', withoutSound, undefined, true);
    expect(vertical.captures).toBeGreaterThan(0);
    expect(vertical.result.probe).toMatchObject({ width: 16, height: 24, frameCount: total, hasAudio: false });
    const verticalAdded = await deliver('portrait-add-first-sfx', project, portraitImpact, true);
    expect(verticalAdded).toMatchObject({ captures: 0, launches: 0, result: { probe: { hasAudio: true },
      exportStats: { route: 'track', encodedReuseFrames: total, soundtrack: 'mixed', avMux: 'performed' } } });
    expect(await checkTrack(verticalAdded.outputPath, 'v:0')).toEqual(await checkTrack(vertical.outputPath, 'v:0'));
    if (kind === 'shot') {
      let drained = false;
      const inFlight = vi.spyOn(adapter, 'renderFormalMp4Soundtrack').mockImplementation(async (_plan, _file, signal) => {
        await new Promise<void>(resolve => {
          if (signal.aborted) resolve();
          else signal.addEventListener('abort', () => resolve(), { once: true });
        });
        await new Promise<void>(resolve => setImmediate(resolve));
        drained = true;
        signal.throwIfAborted();
      });
      const changed = structuredClone(project);
      changed.shots[0]!.layers[1]!.x += 42;
      const failed = vi.spyOn(renderer, 'renderFrame').mockRejectedValue(new Error('lost picture renderer'));
      try {
        await expect(deliver('lost-picture', changed, impact1)).rejects.toThrow();
        expect(failed).toHaveBeenCalled();
        expect(inFlight).toHaveBeenCalledTimes(1);
        expect(drained).toBe(true);
      } finally { inFlight.mockRestore(); failed.mockRestore(); }

      const independent = vi.spyOn(adapter, 'renderFormalMp4Soundtrack').mockRejectedValueOnce(new Error('mix unavailable'));
      const combined = vi.spyOn(adapter, 'muxAudioMix');
      try {
        const fallback = await deliver('combined-preview', changed, impact1);
        expect(fallback.result.probe.hasAudio).toBe(true);
        expect(combined.mock.calls.at(-1)?.[3]).toMatchObject({
          isPreview: true, parallel: false, waitForTurn: expect.any(Function),
        });
      } finally { independent.mockRestore(); combined.mockRestore(); }
    }
    if (kind === 'sequence') {
      const recut = ProjectSchema.parse({ ...project, editorialSequences: project.editorialSequences?.map(item => ({
        ...item, occurrences: item.occurrences.map((occurrence, index) => index
          ? { ...occurrence, transitionIn: { kind: 'dissolve', durationMs: 125 } } : { ...occurrence, rate: 2 }),
      })) });
      const changed = await deliver('recut', recut, impact2);
      expect(changed.captures).toBeGreaterThan(0);
      expect(changed.result).toMatchObject({ probe: { frameCount: 42, hasAudio: true }, exportStats: { encodedReuseFrames: 0 } });
      const stable = await deliver('same-recut', recut, impact1);
      expect(stable).toMatchObject({ captures: 0, result: { exportStats: { route: 'track', encodedReuseFrames: 42, avMux: 'performed' } } });
      expect(await checkTrack(stable.outputPath, 'v:0')).toEqual(await checkTrack(changed.outputPath, 'v:0'));
    }
  } finally { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); }
}, 45000);
