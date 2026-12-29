import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow, IpcMain } from 'electron';
import { expect, it, vi } from 'vitest';
import { ProjectSchema, frameTimeMs } from '../../src/domain';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { createDesktopFrameObservationJobs } from '../../src/main/ipc/desktop-automation-frame-observation';
import { ExportService, type FrameRenderer } from '../../src/main/services/ExportService';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { FileSystemService } from '../../src/main/services/FileSystemService';
import { decodeRgbaPng, encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { readWaveMetadata } from '../../src/shared/wave-audio-metadata';
import type { RehearsalPlaybackSource, RehearsalPlaybackTail } from '../../src/shared/rehearsal-playback';
import type { ExportLoadFormalRequest } from '../../src/shared/export-types';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';
import { buildProject, IDS } from '../unit/domain/testProject';

// Five candidates share the real editor with the next socket case. Allow the
// full sequence to finish and release it on busy Windows runners.
it('takes aligned formal PNG samples for five candidates, reuses frozen source bytes and leaves the editor untouched', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-rehearsal-observe-'));
  const root = path.join(dir, 'story.pandastage');
  const assetFile = path.join(root, 'assets/prop.png');
  const png = encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16).fill(255) });
  const source = buildProject();
  const testAudio = process.env.PANDA_STAGE_REAL_MIX === '1';
  const sound = new FFmpegAdapter({ ffmpegPath: process.env.PANDA_STAGE_FFMPEG_PATH ?? 'ffmpeg',
    ffprobePath: process.env.PANDA_STAGE_FFPROBE_PATH ?? 'ffprobe' });
  const sample = Buffer.alloc(44 + 48_000 * 2 * 3);
  sample.write('RIFF', 0); sample.writeUInt32LE(sample.length - 8, 4); sample.write('WAVEfmt ', 8);
  sample.writeUInt32LE(16, 16); sample.writeUInt16LE(1, 20); sample.writeUInt16LE(1, 22);
  sample.writeUInt32LE(48_000, 24); sample.writeUInt32LE(96_000, 28); sample.writeUInt16LE(2, 32);
  sample.writeUInt16LE(16, 34); sample.write('data', 36); sample.writeUInt32LE(sample.length - 44, 40);
  for (let i = 44; i < sample.length; i += 2) sample.writeInt16LE(Math.round(2000 * Math.sin((i - 44) * Math.PI * 440 / 48_000)), i);
  const audioId = randomUUID(), cueId = randomUUID(), audioClipId = randomUUID();
  const lateAudioId = randomUUID(), missingNoteClipId = randomUUID();
  const seamMarkerId = randomUUID(), landingId = randomUUID(), referenceId = randomUUID(), referenceHash = 'a'.repeat(64);
  const timelineMarkers = [{ id: landingId, name: '左脚 1', timeMs: frameTimeMs(20), footContact: {
    layerId: IDS.layerChar, side: 'left', occurrence: 1, phase: 'landing', origin: 'observed',
    source: { version: referenceHash, frame: 25, fps: 30 },
  } }, { id: seamMarkerId, name: '单帧原位', timeMs: frameTimeMs(32) }];
  const project = ProjectSchema.parse({
    ...source,
    characters: [{ ...source.characters[0], baseAssetId: IDS.assetBg,
      expressions: [{ ...source.characters[0]!.expressions?.[0], assetId: IDS.assetBg }] }],
    assets: [{ ...source.assets[0], relativePath: 'assets/prop.png',
      width: 2, height: 2, sha256: createHash('sha256').update(png).digest('hex') },
      { id: referenceId, kind: 'video', name: 'Reference test clip', relativePath: 'assets/reference.mp4',
        mimeType: 'video/mp4', width: 2, height: 2, sha256: referenceHash,
        videoTiming: { codec: 'h264', timeBase: { numerator: 1, denominator: 30 }, startTick: 0, endTick: 90,
          presentationTicks: Array.from({ length: 90 }, (_, i) => i), hasAudio: false } },
      ...(testAudio ? [{ id: audioId, kind: 'audio', name: 'SFX', relativePath: 'assets/sfx.wav',
        mimeType: 'audio/wav', durationMs: 3000, sha256: createHash('sha256').update(sample).digest('hex') },
      { id: lateAudioId, kind: 'audio', name: 'Later SFX', relativePath: 'assets/late.wav',
        mimeType: 'audio/wav', durationMs: 3000, sha256: createHash('sha256').update(sample).digest('hex') }] : [])],
    shots: [{ ...source.shots[0], durationMs: 6000, backgroundLayerId: null, timelineMarkers, ...(testAudio && { audioClips: [
      { id: audioClipId, name: 'SFX', assetId: audioId, role: 'sfx', startMs: 0, endMs: 3000, offsetMs: 0, volume: 1 },
      { id: randomUUID(), name: 'Later SFX', assetId: lateAudioId, role: 'sfx',
        startMs: frameTimeMs(35, source.fps), endMs: 3000, offsetMs: 0, volume: 0.5 },
    ], effectCues: [{ id: cueId, name: '落脚声', driver: { kind: 'marker', id: landingId },
      lastDriverMs: frameTimeMs(20), layerIds: [], eventIds: [], audioClipIds: [audioClipId] }] }),
    layers: [{ ...source.shots[0]!.layers[2], depth: 0,
      shotMotion: { tracks: [{ target: { kind: 'layer', layerId: IDS.layerChar }, property: 'transform.offsetY',
        keys: [{ timeMs: 0, value: 0 }, { timeMs: frameTimeMs(31), value: 0 }, { timeMs: frameTimeMs(32), value: 4000 },
          { timeMs: frameTimeMs(33), value: 0 }, { timeMs: frameTimeMs(110), value: 0 },
          { timeMs: frameTimeMs(132), value: -220 }].map(key => ({ ...key, interpolationToNext: 'linear' })) }] },
    }] }],
  });
  await mkdir(path.dirname(assetFile), { recursive: true });
  await writeFile(assetFile, png);
  if (testAudio) {
    await writeFile(path.join(root, 'assets/sfx.wav'), sample);
    await writeFile(path.join(root, 'assets/late.wav'), sample);
  }
  editorProjectStore.open(root, project);
  const before = editorProjectStore.getSnapshot()!;
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const senderFrame = { routingId: 4 };
  let reserveExportOnObserve: string | undefined;
  let reservedExportId: string | undefined;
  const sender = { id: 11, mainFrame: senderFrame, isLoadingMainFrame: () => false, send: (_channel: string, raw: unknown) => {
    const request = DesktopAutomationRendererRequestSchema.parse(raw);
    const result = executeDesktopAutomation(request, () => false);
    if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
      hasProject: true, dirty: false, paused: false, busy: false,
      navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true,
    };
    if (request.command.name === 'rehearsal' && request.command.action.kind === 'observe' &&
        request.command.action.jobId === reserveExportOnObserve) reservedExportId = reserveExportOnObserve;
    ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
  } };
  let loaded: ExportLoadFormalRequest;
  let stopAfterNextLoad: (() => void) | undefined;
  const loads: ExportLoadFormalRequest[] = [];
  const renderedTimes: number[] = [];
  let onRenderedTime: (() => void | Promise<void>) | undefined;
  const renderer: FrameRenderer = {
    loadProbe: async () => { throw new Error('The observation must use the formal renderer.'); },
    loadFormal: async request => {
      loaded = request;
      loads.push(request);
      expect(request.media).toHaveLength(1);
      expect(Buffer.from(request.media[0]!.bytes)).toEqual(Buffer.from(png));
      if (loads.length === 1) await unlink(assetFile);
      stopAfterNextLoad?.();
      return { jobId: request.jobId, acknowledged: true };
    },
    renderFrame: async request => {
      renderedTimes.push(request.shotLocalTimeMs!);
      await onRenderedTime?.();
      // The adapter projects the formal evaluated candidate into a visible
      // pixel. The rest of the dispatch, freeze, staging and publish is real.
      const draft = ProjectSchema.parse(loaded.project);
      const row = evaluateExportShotAtTime(draft, draft.shots[0]!, request.shotLocalTimeMs!);
      const x = row.layers[0]!.x;
      const baselineX = evaluateExportShotAtTime(project, project.shots[0]!, frameTimeMs(32)).layers[0]!.x;
      const oneFrame = request.shotLocalTimeMs === frameTimeMs(32) && x !== baselineX;
      const frame = new Uint8Array([x % 255, request.frameIndex, 0, 255, 0, 0, 0, 0, 0, 0, 0, 0, oneFrame ? 240 : 0, 0, 0, 255]);
      return { ...request, width: 2, height: 2, pngBytes: Uint8Array.from(encodeRgbaPng({ width: 2, height: 2, data: frame })) };
    },
    cancelJob: () => true,
  };
  const service = new ExportService(renderer, new FileSystemService(dir), testAudio ? sound : undefined);
  let dropFirstChunkFrame = false;
  let collidePlayback = false;
  let dropPriorityFrame: number | undefined;
  let dropDefaultLaneOpeningAudio = false;
  let soundtrackRenders = 0;
  let defaultOpeningAudioPath: string | undefined;
  const observation = createDesktopFrameObservationJobs({
    getActiveJobId: service.getActiveJobId.bind(service), getJob: service.getJob.bind(service), cancelJob: service.cancelJob.bind(service),
    renderObservationSoundtrack: async (...args) => {
      soundtrackRenders++;
      const outPath = args[1];
      const result = await service.renderObservationSoundtrack(...args);
      if (dropDefaultLaneOpeningAudio) {
        if (!defaultOpeningAudioPath) {
          defaultOpeningAudioPath = outPath;
        } else {
          dropDefaultLaneOpeningAudio = false;
          const victim = defaultOpeningAudioPath;
          defaultOpeningAudioPath = undefined;
          await unlink(victim);
        }
      }
      return result;
    },
    startPngSequenceExport: (...args) => {
      const job = service.startPngSequenceExport(...args);
      if (dropPriorityFrame !== undefined) {
        const missingPriority = dropPriorityFrame;
        dropPriorityFrame = undefined;
        return { ...job, completion: job.completion.then(async result => {
          await unlink(path.join(result.outputPath, 'frame_' + String(missingPriority).padStart(6, '0') + '.png'));
          return result;
        }) };
      }
      if (!dropFirstChunkFrame && !collidePlayback) return job;
      const missing = dropFirstChunkFrame;
      dropFirstChunkFrame = false;
      collidePlayback = false;
      return { ...job, completion: job.completion.then(async result => {
        if (missing) await unlink(path.join(result.outputPath, 'frame_000003.png'));
        else await writeFile(path.join(result.outputPath, 'continuous-comparison.html'), 'test file outside the player receipt');
        return result;
      }) };
    },
  }, candidateRoot => {
    const current = editorProjectStore.getSnapshot();
    return current && candidateRoot === root ? { ...current, openInstanceId: editorProjectStore.getProjectInstanceId() } : null;
  }, dir, undefined, undefined, undefined, async (_snapshot, request) => {
    const image = request as { assetId: string; sha256: string };
    expect(image.assetId).toMatch(new RegExp('^' + referenceId + '#frame:[0-9]+$'));
    expect(image.sha256).toBe(referenceHash);
    return { ok: true, status: 'ready', assetId: image.assetId, mimeType: 'image/png', width: 2, height: 2,
      byteLength: png.length, bytes: Uint8Array.from(png) };
  });
  let openedTail: Promise<RehearsalPlaybackTail | null> | undefined;
  let openedSource: RehearsalPlaybackSource | undefined;
  const intermediateTails: RehearsalPlaybackTail[] = [];
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, cliFile: 'panda-live.cjs', userData: dir, appVersion: 'test',
    openRehearsalObservation: async (_file, tail) => {
      openedSource = tail;
      openedTail = tail?.(update => intermediateTails.push(update));
      return '';
    },
    frameObservation: observation, exportJobs: { has: id => id === reservedExportId, request: vi.fn(), inspect: vi.fn(),
      cache: vi.fn(), whenCopySettled: vi.fn(), whenPrepared: vi.fn(), whenExportSettled: vi.fn() }, getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
  const jobId = randomUUID();
  const retryId = randomUUID();
  try {
    const file = (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!;
    const run = await desktopAutomationSocket(path.join(dir, file));
    const { session, revision } = (await run('query', { target: { kind: 'project' } })).data;
    const move = (offsetX: number) => ({ name: 'layer.keyframe', shotId: IDS.shot, layerId: IDS.layerChar,
      edit: { kind: 'upsert', timeMs: 0, values: { 'transform.offsetX': offsetX } } });
    const offsets = [10, 20, 30, 40, 50];
    const started = (await run('rehearsal', { session, action: { kind: 'start', goal: 'Compare five staged motions',
      expectedRevision: revision, shotIds: [IDS.shot], variants: offsets.map((offset, i) => ({ label: 'Variant ' + i, operations: [move(offset)] })) } })).data;
    const candidateIds = started.candidates.map((candidate: { id: string }) => candidate.id);
    const action = { kind: 'observe', setId: started.setId, shotId: IDS.shot, candidateIds, expectedRevision: revision,
      jobId, samples: { kind: 'sequence', startFrame: 0, count: 12 }, output: { width: 2, height: 2, transparent: true } };
    const candidateVersions = started.candidates.map(({ id, version }: { id: string; version: number }) => ({ id, version }));
    const pinned = { ...action, candidateVersions };
    await expect(run('rehearsal', { session, action: { ...pinned, candidateVersions: candidateVersions.map((row: { id: string; version: number }, index: number) =>
      index === 0 ? { ...row, version: row.version + 1 } : row) } })).rejects.toMatchObject({ stdout: expect.stringContaining('REVISION_CONFLICT') });
    expect(loads).toHaveLength(0);
    const accepted = (await run('rehearsal', { session, action: pinned })).data;
    expect(accepted).toMatchObject({ jobId, status: 'running', kind: 'rehearsal-observation' });
    expect(accepted.candidates.map((candidate: { id: string }) => candidate.id)).toEqual(candidateIds);
    expect(accepted).not.toHaveProperty('variants');
    await observation.whenSettled(jobId);
    const completed = (await run('job.status', { jobId })).data;
    expect(completed).toMatchObject({ status: 'completed', jobId, setId: started.setId, shotId: IDS.shot, revision, completedCandidates: 5, reusedFrozenImageReads: 4,
      candidates: candidateVersions.map((row: { id: string; version: number }) => ({ ...row, retainedFrameCount: 12 })) });
    expect(loads).toHaveLength(5);
    const drawsBeforeReceipt = renderedTimes.length;
    const batchStatus = { name: 'job.status' as const, jobId };
    const batchBrief = observation.inspect({ ...batchStatus, receiptMode: 'brief' });
    expect(batchBrief).toMatchObject({ ok: true, data: {
      receiptMode: 'brief', jobId, status: 'completed', completedCandidates: 5,
      candidates: candidateVersions.map((row: { id: string; version: number }) => ({ ...row, status: 'completed', retainedFrameCount: 12,
        frames: Array.from({ length: 12 }, (_, i) => ({ shotTimeMs: frameTimeMs(i, project.fps), available: true })) })),
      nextAction: { ...batchStatus, receiptMode: 'standard' },
    } });
    expect(await observation.inspectAuthorized({ ...batchStatus, receiptMode: 'brief' })).toEqual(batchBrief);
    expect(JSON.stringify(batchBrief)).not.toContain('"path"');
    expect((await run('job.status', { jobId, receiptMode: 'standard' })).data).toEqual(completed);
    expect(renderedTimes).toHaveLength(drawsBeforeReceipt);
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    const reds: number[] = [];
    for (const candidate of completed.candidates) {
      expect(candidate.status).toBe('completed');
      expect(candidate.frames.map((frame: { shotTimeMs: number }) => frame.shotTimeMs)).toEqual(Array.from({ length: 12 }, (_, i) => frameTimeMs(i, project.fps)));
      const pixel = decodeRgbaPng(await readFile(candidate.frames[0].path)).data;
      reds.push(pixel[0]!);
    }
    expect(new Set(reds).size).toBe(5);
    // The second batch must not use retained source data from a previous
    // batch. Original asset is gone, so no candidate may claim success.
    await run('rehearsal', { session, action: { ...action, jobId: retryId, candidateIds: candidateIds.slice(0, 1) } });
    await observation.whenSettled(retryId);
    expect((await run('job.status', { jobId: retryId })).data).toMatchObject({ status: 'failed', completedCandidates: 0, reusedFrozenImageReads: 0,
      candidates: [{ anomalies: [{ code: 'missing-asset' }] }] });
    const failedDiagnostic = (await run('job.status', { jobId: retryId, receiptMode: 'diagnostic' })).data;
    expect(failedDiagnostic).toMatchObject({ receiptMode: 'diagnostic', jobId: retryId, status: 'failed', completedCandidates: 0,
      evidenceChecks: { failureDetails: 'recorded-in-standard', ownerQuality: 'not-certified' },
      candidates: [{ anomalies: [{ code: 'missing-asset', severity: 'warning' }] }] });
    expect(failedDiagnostic.candidates[0]).not.toHaveProperty('issues');
    expect(failedDiagnostic.candidates[0].anomalies[0]).not.toHaveProperty('message');
    expect(failedDiagnostic.candidates[0].anomalies[0]).not.toHaveProperty('location');
    expect(failedDiagnostic.candidates[0]).not.toHaveProperty('error');
    expect(loads).toHaveLength(5);
    await writeFile(assetFile, png);
    const beats = { ...action, jobId: randomUUID(), samples: undefined, includeContactSheet: true, includeTrajectory: true,
      perCandidateSamples: candidateIds.map((candidateId: string, i: number) => ({
        candidateId, samples: { kind: 'frames', frameIndexes: [[10, 18, 25, 12, 99999][i]] },
        beatLabels: [i === 3 ? '起跳' : '落地'],
      })) };
    expect((await run('rehearsal', { session, action: beats })).ok).toBe(true);
    await observation.whenSettled(beats.jobId);
    const sheet = (await run('job.status', { jobId: beats.jobId })).data;
    expect(sheet).toMatchObject({ status: 'partial', mode: 'independent-beats', completedCandidates: 4 });
    expect(sheet.candidates[2].diffFromFirst).toMatchObject({ pairs: [{
      firstTimeMs: frameTimeMs(10, project.fps), candidateTimeMs: frameTimeMs(25, project.fps), beatLabel: '落地',
    }], differingFiles: 1 });
    expect(sheet.candidates[3].diffFromFirst).toMatchObject({
      pairs: [], unmatchedFirst: [{ beatLabel: '落地' }], unmatchedCandidate: [{ beatLabel: '起跳' }],
    });
    expect(sheet.candidates[4].status).toBe('failed');
    const mixedCaptureCount = renderedTimes.length;
    const mixedStatus = { name: 'job.status' as const, jobId: beats.jobId };
    const mixedDiagnostic = (await run('job.status', { jobId: beats.jobId, receiptMode: 'diagnostic' })).data;
    expect(mixedDiagnostic).toMatchObject({ jobId: beats.jobId, status: 'partial', completedCandidates: 4,
      candidates: [...candidateIds.slice(0, 4).map((id: string) => ({ id, status: 'completed',
        totalFrames: 1, frames: [{ available: true }] })), { id: candidateIds[4], status: 'failed' }],
      evidenceSummary: { candidateCount: 5, requestedFrames: null, knownRequestedFrames: 4, unknownRequestedCandidates: 1,
        frameReceipts: 4, readableFrames: 4, unreadableFrameReceipts: 0, knownUnverifiedFrames: 0 },
      evidenceChecks: { picture: 'partially-readable' },
    });
    const mixedBrief = (await run('job.status', { jobId: beats.jobId, receiptMode: 'brief' })).data;
    expect(mixedBrief.candidates).toEqual(mixedDiagnostic.candidates);
    expect((await run('job.status', { jobId: beats.jobId, receiptMode: 'standard' })).data).toEqual(sheet);
    expect(observation.inspect({ ...mixedStatus, receiptMode: 'diagnostic' })).toEqual({ ok: true, data: mixedDiagnostic });
    expect(renderedTimes).toHaveLength(mixedCaptureCount);
    expect(await readFile(sheet.contactSheetPath, 'utf8')).toContain('落地');
    expect(JSON.parse(await readFile(sheet.manifestPath, 'utf8')).candidates[2].id).toBe(candidateIds[2]);
    const count = loads.length;
    const geo = { ...beats, jobId: randomUUID(), delivery: 'geometry', output: undefined, includeContactSheet: false };
    await run('rehearsal', { session, action: geo });
    await observation.whenSettled(geo.jobId);
    const comparison = (await run('job.status', { jobId: geo.jobId })).data;
    expect(comparison.candidates[1].geometry).toMatchObject({ pixelCapture: false });
    expect(comparison.candidates[1].diffFromFirst).not.toHaveProperty('differingFiles');
    expect(loads).toHaveLength(count);
    expect(editorProjectStore.getSnapshot()).toBe(before);

    const probe = {
      tip: { layerId: IDS.layerChar, x: 120, y: 10 },
      torsoBox: { layerId: IDS.layerChar, x: 0, y: 0, width: 100, height: 100 },
    };
    const geometryInput = { shotId: IDS.shot, delivery: 'geometry', expectedRevision: revision,
      samples: { kind: 'frames', frameIndexes: [0, 1, 3] }, reachProbe: probe };
    const reachId = randomUUID();
    const reachResult = (await run('observe.frames', { ...geometryInput, session, jobId: reachId })).data;
    expect(reachResult.geometry).toMatchObject({ pixelCapture: false, reach: {
      basis: 'authored-torso-box', visibility: 'unknown-not-measured', coordinateSpace: 'project-screen-pixels',
      coverage: { requestedSamples: 3, measuredSamples: 3 }, completeConsecutiveFrames: false,
      outsideSampleRuns: [{ startFrame: 0, endFrame: 1 }, { startFrame: 3, endFrame: 3 }],
      peakOutsideSample: { frameIndex: 0 },
    } });
    for (const row of reachResult.geometry.reach.observations) expect(row.protrusionPx).toBeCloseTo(10, 5);
    const window = { ...geometryInput, samples: { kind: 'reach-window', startFrame: 114, endFrame: 128, omitFrames: [120] } };
    const gap = (await run('observe.frames', { ...window, session, jobId: randomUUID() })).data;
    expect(gap.geometry.reach).toMatchObject({ coverageWindow: {
      startFrame: 114, endFrame: 128, expectedFrames: 15, measuredFrames: 14, missingFrames: [{ startFrame: 120, endFrame: 120 }],
    }, outsideSampleRuns: [{ startFrame: 114, endFrame: 119 }, { startFrame: 121, endFrame: 128 }] });
    const complete = (await run('observe.frames', { ...window, samples: { ...window.samples, omitFrames: [] }, session, jobId: randomUUID() })).data;
    expect(complete.geometry.reach).toMatchObject({ coverageWindow: { measuredFrames: 15, missingFrames: [] },
      completeConsecutiveFrames: true, outsideSampleRuns: [{ startFrame: 114, endFrame: 128 }] });
    const candidateWindow = randomUUID();
    await run('rehearsal', { session, action: { kind: 'observe', ...window, setId: started.setId, candidateIds: candidateIds.slice(0, 2), jobId: candidateWindow } });
    await observation.whenSettled(candidateWindow);
    const candidateReceipt = (await run('job.status', { jobId: candidateWindow })).data;
    expect(candidateReceipt.candidates).toHaveLength(2);
    const observed = candidateReceipt.candidates[0];
    await expect(run('rehearsal', { session, action: { kind: 'preview', setId: started.setId, candidateId: observed.id,
      shotId: IDS.shot, auditLocation: { timeMs: frameTimeMs(121, project.fps), layerIds: [IDS.layerChar], revision },
      currentCandidate: { revision, version: observed.version + 1 } } })).rejects.toMatchObject({ stdout: expect.stringContaining('REVISION_CONFLICT') });

    for (const row of candidateReceipt.candidates) expect(row.geometry.reach.coverageWindow).toMatchObject({
      expectedFrames: 15, measuredFrames: 14, missingFrames: [{ startFrame: 120, endFrame: 120 }],
    });
    expect(loads).toHaveLength(count);


    const unknownId = randomUUID();
    await run('rehearsal', { session, action: { kind: 'observe', ...geometryInput, jobId: unknownId,
      setId: started.setId, candidateIds: candidateIds.slice(0, 2),
      reachProbe: { ...probe, tip: { ...probe.tip, boneId: randomUUID() } },
    } });
    await observation.whenSettled(unknownId);
    const unknownReach = (await run('job.status', { jobId: unknownId })).data;
    expect(unknownReach.candidates).toHaveLength(2);
    for (const row of unknownReach.candidates) expect(row.geometry.reach).toMatchObject({
      visibility: 'unknown-not-measured', coverage: { requestedSamples: 3, measuredSamples: 0 },
      outsideSampleRuns: [], peakOutsideSample: null,
    });
    expect(loads).toHaveLength(count);
    expect(editorProjectStore.getSnapshot()).toBe(before);
    const continuousId = randomUUID();
    const continuousCandidates = [started.setId, ...candidateIds.slice(0, 4)];
    const continuousAction = {
      ...action, jobId: continuousId, candidateIds: continuousCandidates, samples: undefined,
      continuous: { startFrame: 20, endFrame: 38, alignFootContactLayerId: IDS.layerChar, audit: {
        ...(testAudio && { contactSound: { cueId, clipId: audioClipId, expectedOffsetMs: 0 } }),
        notes: [{ category: 'seam', frame: 32, candidateId: candidateIds[0], text: '人工检查标注',
          source: { kind: 'marker', id: seamMarkerId }, possibleCause: '人工怀疑接缝',
          region: { x: 0, y: 0, width: 2, height: 2 } },
          { category: 'sound', frame: 23, candidateId: candidateIds[0], text: '人工核对错拍',
            ...(testAudio && { source: { kind: 'audio-clip', id: audioClipId } }) },
          ...(testAudio ? [{ category: 'sound', frame: 24, candidateId: candidateIds[0], text: '另一个不存在的声音',
            source: { kind: 'audio-clip', id: missingNoteClipId } }] : [])],
        pictureComparison: { referenceId: started.setId, candidateId: candidateIds[0], region: { x: 1, y: 1, width: 1, height: 1 },
          locationLayerId: IDS.layerChar },
      }, follow: { width: 2, height: 2,
        tracks: [{ candidateId: started.setId, frames: [{ frameIndex: 20, points: [{ x: 1, y: 1 }] }] }],
      } },
    };
    expect((await run('rehearsal', { session, action: continuousAction })).ok).toBe(true);
    await observation.whenSettled(continuousId);
    const continuous = (await run('job.status', { jobId: continuousId })).data;
    expect(continuous).toMatchObject({ status: 'completed', mode: 'continuous', completedCandidates: 5,
      reusedFrozenImageReads: testAudio ? 14 : 9 });
    expect(loads).toHaveLength(count + 10);
    expect(continuous.candidates[0].label).toBe('原版');
    const first = continuous.candidates[0].audit;
    expect(first).toMatchObject({ requested: { startFrame: 20, endFrame: 38 }, retainedFrames: [{ startFrame: 20, endFrame: 38 }],
      pictureReview: 'not-inspected', soundReview: testAudio ? 'available-not-listened' : 'not-captured',
      findings: expect.arrayContaining([expect.objectContaining({
        code: 'off-canvas', evidence: 'geometry', frame: 32, layerIds: [IDS.layerChar], firstCertainInRange: true,
        observedRuns: expect.arrayContaining([expect.objectContaining({ startFrame: 32, timeMs: frameTimeMs(32) })]),
      })]) });
    expect(first.authoredNotes).toEqual([]);
    expect(continuous.candidates[1].audit.authoredNotes).toMatchObject([{
      category: 'seam', frame: 32, retainedFrame: true, timeMs: frameTimeMs(32), sourceStatus: 'resolved',
      source: { kind: 'marker', id: seamMarkerId }, possibleCause: '人工怀疑接缝',
      evidence: { candidateVersion: continuous.candidates[1].version, picture: 'retained-not-inspected',
        sound: testAudio ? 'lane-retained-not-listened' : 'unavailable', reference: { candidateId: started.setId,
          candidateVersion: continuous.candidates[0].version, picture: 'retained-not-inspected' } },
    }, {
      category: 'sound', frame: 23, retainedFrame: true,
      evidence: { picture: 'retained-not-inspected', sound: testAudio ? 'lane-retained-not-listened' : 'unavailable',
        reference: { candidateId: started.setId, picture: 'retained-not-inspected', timeMs: frameTimeMs(23) },
        ...(testAudio && { sourceSound: 'unverified' }) },
    }, ...(testAudio ? [{
      category: 'sound', frame: 24, sourceStatus: 'unavailable', source: { kind: 'audio-clip', id: missingNoteClipId },
      evidence: { picture: 'retained-not-inspected', sound: 'lane-retained-not-listened', sourceSound: 'unverified' },
    }] : [])]);
    const changedFrame = { frame: 32, timeMs: frameTimeMs(32), changedPixels: 1, bounds: { x: 1, y: 1, width: 1, height: 1 } };
    expect(continuous.candidates[1].audit.pictureEvidence).toMatchObject({
      referenceId: started.setId, candidateId: candidateIds[0], compared: [{ startFrame: 20, endFrame: 38 }], unexamined: [],
      changes: [changedFrame], firstChangeCertainInRange: true,
    });
    if (testAudio) expect(first.findings).toContainEqual(expect.objectContaining({
      code: 'contact-sound-clock', evidence: 'authored-clock', frame: 20, actualOffsetMs: -frameTimeMs(20), clipId: audioClipId,
    }));

    const summaryOf = (jobId: string) => run('rehearsal.frame.summary', { session, expectedRevision: revision,
      shotId: IDS.shot, jobId, budget: { level: 'custom', maxImages: 1 } });
    const renderingBeforeSummary = renderedTimes.length;
    const auditedSummary = (await summaryOf(continuousId)).data;
    expect(auditedSummary).toMatchObject({ imageReferences: 1, imageBytesReturned: 0, renderedFrames: 0, auditEvidence: {
      candidates: expect.arrayContaining([expect.objectContaining({ candidateId: started.setId, geometryIncomplete: false,
        soundReview: testAudio ? 'available-not-listened' : 'not-captured', findings: expect.arrayContaining([
          expect.objectContaining({ code: 'off-canvas', evidence: 'geometry', frame: 32, layerIds: [IDS.layerChar], firstCertainInRange: true,
            retainedFrame: true }),
        ]) })]),
      picture: { referenceId: started.setId, candidateId: candidateIds[0], compared: [{ startFrame: 20, endFrame: 38 }],
        unexamined: [], changes: [changedFrame], firstChangeCertainInRange: true },
    } });
    expect(auditedSummary.auditEvidence.candidates[1].authoredNotes).toEqual(continuous.candidates[1].audit.authoredNotes);
    if (testAudio) expect(auditedSummary.auditEvidence.candidates[0]).toMatchObject({ soundClock: 'checked', findings: expect.arrayContaining([
      expect.objectContaining({ code: 'contact-sound-clock', evidence: 'authored-clock', frame: 20,
        layerIds: [IDS.layerChar], clipId: audioClipId, retainedFrame: true }),
    ]) });
    const focusedNote = (await run('rehearsal.frame.summary', { session, expectedRevision: revision,
      shotId: IDS.shot, jobId: continuousId, focusFrames: [23], budget: { level: 'custom', maxImages: 1 } })).data;
    expect(focusedNote).toMatchObject({ renderedFrames: 0, imageBytesReturned: 0,
      groups: [{ frameIndex: 23, reason: 'focus', completeGroup: false, references: [{
        candidateId: candidateIds[0], candidateVersion: continuous.candidates[1].version,
        read: { name: 'rehearsal.frame.read', candidateId: candidateIds[0], frameIndex: 23, jobId: continuousId },
      }] }], auditEvidence: { referencesOmitted: expect.arrayContaining([{ candidateId: candidateIds[0], candidateVersion: continuous.candidates[1].version, frame: 32 }]) } });
    expect(renderedTimes).toHaveLength(renderingBeforeSummary);
    expect(JSON.stringify(auditedSummary)).not.toContain('.png');

    expect(continuous.candidates[1].alignment).toMatchObject({
      contacts: [{ markerId: landingId, shotId: IDS.shot, layerId: IDS.layerChar, source: { frame: 25, fps: 30 } }],
      alignedFrames: [{ frameIndex: 20, timeMs: frameTimeMs(20), deltaMs: 0 }, ...Array(18).fill(null)],
      unmatchedReference: [], unmatchedCandidate: [],
    });
    for (const [index, candidate] of continuous.candidates.entries()) {
      expect(candidate.id).toBe(continuousCandidates[index]);
      expect(candidate.frames.map((frame: { frameIndex: number }) => frame.frameIndex)).toEqual(Array.from({ length: 19 }, (_, i) => 20 + i));
      expect(candidate.frames.map((frame: { shotTimeMs: number }) => frame.shotTimeMs)).toEqual(Array.from({ length: 19 }, (_, i) => frameTimeMs(20 + i, project.fps)));
      expect(candidate.missing).toEqual([]);
      if (testAudio) {
        const result = await sound.probeAudioFile(candidate.audioPath);
        expect(result.durationSeconds).toBeCloseTo(19 / project.fps, 2);
      }
    }
    expect(continuous.candidates[0].frames[0].region).toEqual({ x: 0, y: 0, width: 2, height: 2 });
    expect(continuous.candidates[0].frames[1].region).toBeNull();
    const playback = await readFile(continuous.playbackPath, 'utf8');
    expect(playback).toContain('连续排练对照');
    expect([...playback.matchAll(/"follow":(true|false)/gu)].map(match => match[1]))
      .toEqual(['true', 'false', 'false', 'false', 'false']);
    expect(playback).toContain('审片疑点 · 成像与听感仍需人工核对');
    expect(playback).toContain('<option value="aligned">落脚对齐</option>');
    expect(playback).toContain('参考原片');
    expect(playback).toMatch(/comparison-reference-[a-f0-9-]+\.png/u);
    expect(continuous.reference.aligned[0]).toMatchObject({ frame: 25, sourceTimeMs: 1000 * 25 / 30, deltaMs: 0 });
    expect(playback).toContain('对齐不拉伸同期声');
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(observation.controls(continuousId, root, { ...session, instanceId: session.instanceId + 1 }, revision, 'open')).toMatchObject({ ok: false });
    expect(observation.controls(continuousId, root, session, revision, 'open')).toMatchObject({ ok: true, data: { playbackPath: continuous.playbackPath } });
    const cancelledId = randomUUID();
    stopAfterNextLoad = () => {
      stopAfterNextLoad = undefined;
      observation.inspect({ name: 'job.cancel', jobId: cancelledId });
    };
    expect((await run('rehearsal', { session, action: { ...continuousAction, jobId: cancelledId } })).ok).toBe(true);
    await observation.whenSettled(cancelledId);
    expect((await run('job.status', { jobId: cancelledId })).data).toMatchObject({ status: 'cancelled' });
    const restartedId = randomUUID();
    expect((await run('rehearsal', { session, action: { ...continuousAction, jobId: restartedId } })).ok).toBe(true);
    await observation.whenSettled(restartedId);
    expect((await run('job.status', { jobId: restartedId })).data).toMatchObject({ status: 'completed', completedCandidates: 5 });
    if (!testAudio) {
      const partialId = randomUUID();
      dropFirstChunkFrame = true;
      expect((await run('rehearsal', { session, action: { ...continuousAction, jobId: partialId } })).ok).toBe(true);
      await observation.whenSettled(partialId);
      const partial = (await run('job.status', { jobId: partialId })).data;
      expect(partial).toMatchObject({ status: 'partial', completedCandidates: 4, playbackAvailable: true });
      expect(partial.candidates[0]).toMatchObject({ completedFrames: 18, missing: [{ startFrame: 23, endFrame: 23 }] });
      expect(partial.candidates[0].audit).toMatchObject({ geometryIncomplete: true, geometryUnchecked: [{ startFrame: 23, endFrame: 23 }],
        missingFrames: [{ startFrame: 23, endFrame: 23 }], findings: expect.arrayContaining([
          expect.objectContaining({ code: 'off-canvas', frame: 32, firstCertainInRange: false }),
        ]) });
      expect(partial.candidates[1].audit.pictureEvidence).toMatchObject({
        unexamined: [{ startFrame: 23, endFrame: 23 }], changes: [changedFrame], firstChangeCertainInRange: false,
      });
      expect(partial.candidates[1].audit.authoredNotes[1]).toMatchObject({ frame: 23, evidence: {
        picture: 'retained-not-inspected', sound: 'unavailable', reference: { picture: 'missing' } } });
      expect(partial.candidates[1].audit.authoredNotes[1].evidence.reference.timeMs).toBeUndefined();
      const partialSummary = (await summaryOf(partialId)).data;
      expect(partialSummary.auditEvidence).toMatchObject({
        candidates: expect.arrayContaining([expect.objectContaining({ candidateId: started.setId, geometryIncomplete: true,
          findings: expect.arrayContaining([expect.objectContaining({ code: 'off-canvas', frame: 32, firstCertainInRange: false })]),
        })]),
        picture: { unexamined: [{ startFrame: 23, endFrame: 23 }], changes: [changedFrame], firstChangeCertainInRange: false },
      });
      expect(partial.candidates[0].frames[3].path).toBeNull();
      expect(partial.candidates[0].frames[4].path).toEqual(expect.any(String));
      const scoped = observation.controls(partialId, root, session, revision, 'status');
      expect(scoped).toMatchObject({ ok: true, data: { playbackAvailable: true } });
      expect(scoped).not.toHaveProperty('data.playbackPath');
      expect(scoped).not.toHaveProperty('data.candidates.0.frames');
      expect(observation.controls(partialId, root, session, revision, 'open')).toMatchObject({ ok: true, data: { playbackPath: partial.playbackPath } });
      const partialViewer = observation.playbackTail(partialId, root, session, revision, partial.playbackPath)!;
      expect(partialViewer.isCurrent?.()).toBe(true);
      expect(partialViewer.isLive?.()).toBe(true);
      const retry = { ...continuousAction, jobId: randomUUID(), continuous: { ...continuousAction.continuous, retryOf: partialId } };
      const different = { ...retry, jobId: randomUUID(), continuous: { ...retry.continuous, startFrame: 21, follow: undefined } };
      await expect(run('rehearsal', { session, action: different })).rejects.toThrow('原观察已不可重取');
      const mismatchedMedia = { ...retry, jobId: randomUUID() };
      await writeFile(assetFile, encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16).fill(128) }));
      expect((await run('rehearsal', { session, action: mismatchedMedia })).ok).toBe(true);
      await observation.whenSettled(mismatchedMedia.jobId);
      const staleMedia = (await run('job.status', { jobId: mismatchedMedia.jobId })).data;
      expect(staleMedia).toMatchObject({ status: 'partial', completedCandidates: 4 });
      expect(staleMedia.candidates[0].frames[3].path).toBeNull();
      expect(staleMedia.candidates[0].frames[4].path).toBe(partial.candidates[0].frames[4].path);
      await writeFile(assetFile, png);
      const loadsBeforeRepair = loads.length;
      const framesBeforeRepair = renderedTimes.length;
      expect((await run('rehearsal', { session, action: retry })).ok).toBe(true);
      await observation.whenSettled(retry.jobId);
      const repaired = (await run('job.status', { jobId: retry.jobId })).data;
      expect(repaired).toMatchObject({ status: 'completed', completedCandidates: 5 });
      expect(loads).toHaveLength(loadsBeforeRepair + 1);
      expect(renderedTimes.slice(framesBeforeRepair)).toEqual([frameTimeMs(23, project.fps)]);
      expect(repaired.playbackPath).not.toBe(partial.playbackPath);
      expect(repaired.candidates[1].audit.pictureEvidence).toMatchObject({
        unexamined: [], changes: [changedFrame], firstChangeCertainInRange: true,
      });
      for (const [candidate, row] of repaired.candidates.entries()) {
        for (const [frame, value] of row.frames.entries()) {
          if (candidate === 0 && frame === 3) expect(value.path).toEqual(expect.any(String));
          else expect(value.path).toBe(partial.candidates[candidate].frames[frame].path);
        }
      }
      expect((await run('job.status', { jobId: partialId })).data.candidates[0].frames[3].path).toBeNull();
      const blockedPlayback = { ...continuousAction, jobId: randomUUID(), candidateIds: [started.setId],
        continuous: { startFrame: 20, endFrame: 20 } };
      collidePlayback = true;
      expect((await run('rehearsal', { session, action: blockedPlayback })).ok).toBe(true);
      await observation.whenSettled(blockedPlayback.jobId);
      expect(observation.controls(blockedPlayback.jobId, root, session, revision, 'status')).toMatchObject({ ok: true, data: {
        status: 'partial', completedCandidates: 1, playbackAvailable: false, sheetError: '暂时无法生成同步播放，可以重新生成。',
      } });
    }
    const collidedJobId = randomUUID();
    reserveExportOnObserve = collidedJobId;
    await expect(run('rehearsal', { session, action: { ...continuousAction, jobId: collidedJobId,
      continuous: { startFrame: 20, endFrame: 22, replaceQueuedJobId: continuousId },
    } })).rejects.toThrow('This jobId belongs to another command.');
    expect(observation.has(collidedJobId)).toBe(false);
    reserveExportOnObserve = reservedExportId = undefined;
    if (testAudio) {
      // An actual frozen FFmpeg mix feeds all cumulative playable WAVs. Each
      // comparison round waits for the three-lane intersection, not just A.
      const progressive = { ...continuousAction, jobId: randomUUID(), candidateIds: continuousCandidates.slice(0, 3),
        continuous: { startFrame: 20, endFrame: 43, previewInitialPlayback: true } };
      const start = renderedTimes.length;
      const mixStart = soundtrackRenders;
      let page: string | undefined;
      let finalTail: Promise<RehearsalPlaybackTail | null> | undefined;
      const middles: RehearsalPlaybackTail[] = [];
      onRenderedTime = async () => {
        if (renderedTimes.length === start + 37) {
          const result = observation.controls(progressive.jobId, root, session, revision, 'open');
          if (!result.ok) throw new Error(result.message);
          page = result.data.playbackPath as string;
          finalTail = observation.playbackTail(progressive.jobId, root, session, revision, page)?.(middle => middles.push(middle));
        }
        if (renderedTimes.length === start + 55) {
          expect(middles[0]).toMatchObject({ afterFrame: 31, more: true, progressiveAudio: true });
          expect(middles[0]!.lanes.every(lane => lane.audioSrc && lane.frames.length === 6)).toBe(true);
          const status = observation.inspect({ name: 'job.status', jobId: progressive.jobId });
          expect(status).toMatchObject({ ok: true, data: { status: 'running', playbackAvailable: false } });
        }
      };
      await run('rehearsal', { session, action: progressive });
      await observation.whenSettled(progressive.jobId);
      onRenderedTime = undefined;
      expect(renderedTimes.length - start).toBe(72);
      expect(soundtrackRenders - mixStart).toBe(3);
      expect(middles).toHaveLength(1);
      const final = await finalTail;
      expect(final).toMatchObject({ afterFrame: 37, progressiveAudio: true });
      expect(final!.lanes.map(lane => lane.frames.map(frame => frame.frameIndex))).toEqual(
        Array.from({ length: 3 }, () => [38, 39, 40, 41, 42, 43]));
      const html = await readFile(page!, 'utf8');
      const initialSources = [...html.matchAll(/"audioSrc":"([^"]+\.wav)"/gu)].map(match => match[1]!);
      expect(initialSources).toHaveLength(3);
      const readPcm = async (relative: string, count: number) => {
        const bytes = await readFile(path.resolve(path.dirname(page!), decodeURIComponent(relative)));
        const wave = readWaveMetadata(bytes)!;
        expect(wave.sampleRate).toBe(48000);
        expect(wave.dataBytes / wave.blockAlign).toBe(count * 2000);
        return bytes.subarray(wave.dataOffset!, wave.dataOffset! + wave.dataBytes);
      };
      for (let i = 0; i < 3; i++) {
        const opening = await readPcm(initialSources[i]!, 12);
        const middle = await readPcm(middles[0]!.lanes[i]!.audioSrc!, 18);
        const full = await readPcm(final!.lanes[i]!.audioSrc!, 24);
        expect(opening).toEqual(middle.subarray(0, opening.length));
        expect(middle).toEqual(full.subarray(0, middle.length));
      }
      expect(editorProjectStore.getSnapshot()).toBe(before);
    }
    const workBeforePriority = renderedTimes.length;
    const prioritized = { ...continuousAction, jobId: randomUUID(), candidateIds: continuousCandidates.slice(0, 4),
      continuous: { startFrame: 20, endFrame: 34, priorityFrames: [27], previewInitialPlayback: true } };
    let firstRound: ReturnType<typeof observation.inspect> | undefined;
    let firstDigest: ReturnType<typeof observation.summarizeRehearsalFrames> | undefined;
    let prefix: ReturnType<typeof observation.inspect> | undefined;
    let openedPrefix: ReturnType<typeof observation.controls> | undefined;
    let prefixAfterAudioLoss: ReturnType<typeof observation.inspect> | undefined;
    let openedPartialPrefix: ReturnType<typeof observation.controls> | undefined;
    let openedMutedPrefix: ReturnType<typeof observation.controls> | undefined;
    let partialTail: Promise<RehearsalPlaybackTail | null> | undefined;
    let mutedTail: Promise<RehearsalPlaybackTail | null> | undefined;
    let firstPrefixAudioDuration: number | undefined;
    onRenderedTime = async () => {
      if (renderedTimes.length === workBeforePriority + 5) {
        firstRound = observation.inspect({ name: 'job.status', jobId: prioritized.jobId });
        firstDigest = observation.summarizeRehearsalFrames({
          name: 'rehearsal.frame.summary', session, expectedRevision: revision, shotId: IDS.shot, jobId: prioritized.jobId,
        }, root);
      }
      if (!testAudio && renderedTimes.length === workBeforePriority + 57) {
        const during = observation.inspect({ name: 'job.status', jobId: prioritized.jobId });
        expect(during).toMatchObject({ ok: true, data: { status: 'running', playbackAvailable: false } });
        const intermediate = intermediateTails[0];
        expect(intermediate).toMatchObject({ afterFrame: 31, more: true });
        const directory = path.dirname(String(openedPrefix?.ok && openedPrefix.data.playbackPath));
        for (const lane of intermediate!.lanes) {
          expect(lane.audioSrc).toBeNull();
          expect(lane.frames.map(row => row.frameIndex)).toEqual([32, 33]);
          for (const row of lane.frames) {
            const captured = await readFile(path.resolve(directory, decodeURIComponent(row.src)));
            expect(decodeRgbaPng(captured)).toMatchObject({ width: 2, height: 2 });
          }
        }
      }
      if (renderedTimes.length === workBeforePriority + 49) {
        prefix = observation.inspect({ name: 'job.status', jobId: prioritized.jobId });
        openedPrefix = observation.controls(prioritized.jobId, root, session, revision, 'open');
        const control = ipc.handle.mock.calls.find(([channel]) => channel === IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_OBSERVATION_CONTROL)![1];
        expect(await control({ sender, senderFrame }, { session, expectedRevision: revision, jobId: prioritized.jobId, operation: 'open' }))
          .toMatchObject({ ok: true, data: { opened: true } });
        expect(openedTail).toBeDefined();
        if (testAudio && openedPrefix.ok) {
          const file = openedPrefix.data.playbackPath as string;
          const html = await readFile(file, 'utf8');
          // Delete a selectable non-default lane. Checking only the first
          // WAV would still advertise the original player as healthy.
          const audioSources = [...html.matchAll(/"audioSrc":"([^"]+\.wav)"/gu)];
          expect(audioSources).toHaveLength(prioritized.candidateIds.length);
          const first = path.resolve(path.dirname(file), decodeURIComponent(audioSources[0]![1]!));
          firstPrefixAudioDuration = (await sound.probeAudioFile(first)).durationSeconds;
          await unlink(path.resolve(path.dirname(file), decodeURIComponent(audioSources.at(-1)![1]!)));
          // Compact receipt queries must not materialize a new HTML fallback.
          // Only the explicit open or original standard path may do so.
          const directoryBefore = await readdir(path.dirname(file));
          const compactPrefix = observation.inspect({ name: 'job.status', jobId: prioritized.jobId, receiptMode: 'diagnostic' });
          expect(compactPrefix).toMatchObject({ ok: true, data: { receiptMode: 'diagnostic', status: 'running',
            prefixAudioUnavailable: true, prefixPlaybackFrames: Array.from({ length: 12 }, (_, i) => 20 + i) } });
          expect(await readdir(path.dirname(file))).toEqual(directoryBefore);
          openedPartialPrefix = observation.controls(prioritized.jobId, root, session, revision, 'open');
          if (!openedPartialPrefix.ok) throw new Error('Expected a partial player.');
          await unlink(openedPartialPrefix.data.playbackPath as string);
          openedPartialPrefix = observation.controls(prioritized.jobId, root, session, revision, 'open');
          if (!openedPartialPrefix.ok) throw new Error('Expected a regenerated partial player.');
          partialTail = observation.playbackTail(prioritized.jobId, root, session, revision, openedPartialPrefix.data.playbackPath as string)?.();
          for (const source of audioSources.slice(0, -1)) {
            await unlink(path.resolve(path.dirname(file), decodeURIComponent(source[1]!)));
          }
          prefixAfterAudioLoss = observation.inspect({ name: 'job.status', jobId: prioritized.jobId });
          openedMutedPrefix = observation.controls(prioritized.jobId, root, session, revision, 'open');
          if (!openedMutedPrefix.ok) throw new Error('Expected a silent player.');
          mutedTail = observation.playbackTail(prioritized.jobId, root, session, revision, openedMutedPrefix.data.playbackPath as string)?.();
        }
      }
    };
    expect((await run('rehearsal', { session, action: prioritized })).ok).toBe(true);
    await observation.whenSettled(prioritized.jobId);
    onRenderedTime = undefined;
    expect(firstRound).toMatchObject({ ok: true, data: { status: 'running', priorityFramesReady: true,
      progress: { basis: 'main-admission-to-verified-artifacts', firstReadableFrameMs: expect.any(Number),
        targetReadableMs: expect.any(Number), prioritiesReadableMs: expect.any(Number) },
      candidates: Array.from({ length: 4 }, () => expect.objectContaining({ completedFrames: 1,
        frames: expect.arrayContaining([expect.objectContaining({ frameIndex: 27, path: expect.any(String) })]) })) } });
    expect(firstDigest).toMatchObject({ ok: true, data: { status: 'running', imageReferences: 4,
      imageBytesReturned: 0, groups: [{ frameIndex: 27, reason: 'priority', completeGroup: true }],
      candidates: Array.from({ length: 4 }, () => expect.objectContaining({ available: [{ startFrame: 27, endFrame: 27 }],
        missing: [{ startFrame: 20, endFrame: 26 }, { startFrame: 28, endFrame: 34 }] })) } });
    expect(prefix).toMatchObject({ ok: true, data: { status: 'running', playbackAvailable: false,
      progress: testAudio ? { firstPlayableMs: expect.any(Number), firstAudiblePlayableMs: expect.any(Number) }
        : { firstPlayableMs: expect.any(Number) },
      prefixPlaybackFrames: Array.from({ length: 12 }, (_, i) => 20 + i), prefixPlaybackPath: expect.any(String) } });
    if (!testAudio) {
      if (!prefix?.ok) throw new Error('Expected prefix status.');
      expect((prefix.data as { progress: Record<string, unknown> }).progress).not.toHaveProperty('firstAudiblePlayableMs');
    }
    expect(openedPrefix).toMatchObject({ ok: true, data: { playbackPath: expect.any(String) } });
    if (!openedPrefix?.ok) throw new Error('The playable prefix was not available during capture.');
    const initialPlayer = await readFile(openedPrefix.data.playbackPath as string, 'utf8');
    expect(initialPlayer).toContain('可先看 F20–F31；完整范围至 F34');
    const tail = await openedTail;
    expect(intermediateTails).toHaveLength(testAudio ? 0 : 1);
    expect(tail?.afterFrame).toBe(testAudio ? 31 : 33);
    expect(tail?.lanes.map(row => row.frames.map(frame => frame.frameIndex)))
      .toEqual(Array.from({ length: 4 }, () => testAudio ? [32, 33, 34] : [34]));
    const openingDirectory = path.dirname(String(openedPrefix.data.playbackPath));
    const fromOpening = (relative: string) => path.resolve(openingDirectory, decodeURIComponent(relative));
    for (const row of tail!.lanes) {
      for (const frame of row.frames) expect(decodeRgbaPng(await readFile(fromOpening(frame.src)))).toMatchObject({ width: 2, height: 2 });
      if (testAudio) expect((await sound.probeAudioFile(fromOpening(row.audioSrc!))).durationSeconds).toBeCloseTo(15 / project.fps, 2);
      else expect(row.audioSrc).toBeNull();
    }
    if (testAudio) {
      const partial = await partialTail, muted = await mutedTail;
      expect(partial?.lanes.map(lane => lane.audioSrc)).toEqual([expect.any(String), expect.any(String), expect.any(String), null]);
      expect(muted?.lanes.map(lane => lane.audioSrc)).toEqual(prioritized.candidateIds.map(() => null));
      for (const receipt of [partial, muted]) {
        expect(receipt?.lanes.map(lane => lane.frames.at(-1)?.frameIndex)).toEqual(prioritized.candidateIds.map(() => 34));
      }
      expect(firstPrefixAudioDuration).toBeCloseTo(12 / project.fps, 2);
      if (!openedPartialPrefix?.ok) throw new Error('Healthy tracks must remain playable.');
      expect(openedPartialPrefix.data).not.toHaveProperty('prefixAudioUnavailable');
      const partialPlayer = await readFile(openedPartialPrefix.data.playbackPath as string, 'utf8');
      const tracks = (html: string) => [...html.matchAll(/"audioSrc":"([^"]+\.wav)"/gu)].map(match => match[1]);
      expect(tracks(partialPlayer)).toEqual(tracks(initialPlayer).slice(0, -1));
      expect(partialPlayer).toContain('开头同期声失效，当前为静音预览。');
      expect(prefixAfterAudioLoss).toMatchObject({ ok: true, data: { status: 'running', prefixAudioUnavailable: true,
        prefixPlaybackFrames: Array.from({ length: 12 }, (_, i) => 20 + i) } });
      expect(openedMutedPrefix).toMatchObject({ ok: true, data: { prefixAudioUnavailable: true, playbackPath: expect.any(String) } });
      if (!openedMutedPrefix?.ok) throw new Error('The silent prefix should remain available.');
      expect(openedMutedPrefix.data.playbackPath).not.toBe(openedPrefix.data.playbackPath);
      const mutedPlayer = await readFile(openedMutedPrefix.data.playbackPath as string, 'utf8');
      expect(mutedPlayer).toContain('开头同期声已失效，当前为静音预览。');
      expect(mutedPlayer).not.toMatch(/"audioSrc":"[^"]+\.wav"/u);
    } else {
      expect(initialPlayer).not.toContain('开头同期声已失效');
      expect(openedPrefix.data).not.toHaveProperty('prefixAudioUnavailable');
    }
    const priorityResult = (await run('job.status', { jobId: prioritized.jobId })).data;
    expect(priorityResult).toMatchObject({ status: 'completed', completedCandidates: 4,
      priorityFrames: [27], priorityFramesReady: true,
      progress: { projectionBuilds: 4, projectionReuses: testAudio ? 8 : 12,
        firstReadableFrameMs: expect.any(Number), targetReadableMs: expect.any(Number), prioritiesReadableMs: expect.any(Number),
        firstPlayableMs: expect.any(Number), fullReadyMs: expect.any(Number), settledMs: expect.any(Number),
        ...(testAudio && { firstAudiblePlayableMs: expect.any(Number) }) },
    });
    if (!testAudio) expect(priorityResult.progress).not.toHaveProperty('firstAudiblePlayableMs');
    expect(observation.controls(prioritized.jobId, root, session, revision, 'open')).toMatchObject({ ok: true });
    expect(observation.controls(prioritized.jobId, root, session, revision, 'open')).toMatchObject({ ok: true });
    const onlyPathFetched = (await run('job.status', { jobId: prioritized.jobId })).data;
    expect(onlyPathFetched.progress).not.toHaveProperty('reopenedAtMs');
    observation.recordPlaybackOpened(prioritized.jobId, root, session, revision, path.join(dir, 'wrong-page.html'));
    observation.recordPlaybackOpened(prioritized.jobId, root, session, revision, path.join(dir, 'wrong-page.html'));
    expect((await run('job.status', { jobId: prioritized.jobId })).data.progress).not.toHaveProperty('reopenedAtMs');
    observation.recordPlaybackOpened(prioritized.jobId, root, session, revision, priorityResult.playbackPath);
    observation.recordPlaybackOpened(prioritized.jobId, root, session, revision, priorityResult.playbackPath);
    const reopened = (await run('job.status', { jobId: prioritized.jobId })).data;
    expect(reopened.progress.reopenedAtMs).toEqual(expect.any(Number));
    expect(reopened.progress.reopenedAtMs).toBeGreaterThanOrEqual(reopened.progress.fullReadyMs);
    const readiness = priorityResult.progress;
    expect([readiness.firstReadableFrameMs, readiness.targetReadableMs, readiness.prioritiesReadableMs, readiness.firstPlayableMs,
      readiness.fullReadyMs, readiness.settledMs]).toEqual([
      readiness.firstReadableFrameMs, readiness.targetReadableMs, readiness.prioritiesReadableMs, readiness.firstPlayableMs,
      readiness.fullReadyMs, readiness.settledMs,
    ].sort((a, b) => a - b));
    const priorityWork = renderedTimes.slice(workBeforePriority);
    expect(priorityWork).toHaveLength(60);
    expect(priorityWork.slice(0, 4)).toEqual(Array(4).fill(frameTimeMs(27, project.fps)));
    expect(priorityResult.candidates.every((row: { completedFrames: number }) => row.completedFrames === 15)).toBe(true);
    const stills = await observation.readPriorityFrame(prioritized.jobId, root, session, revision, 27);
    if (!stills.ok) throw new Error(stills.message);
    const pngs = stills.data.rows as { id: string; version: number; width: number; height: number; pngBase64: string }[];
    expect(pngs.map(row => row.id)).toEqual(prioritized.candidateIds);
    expect(pngs.every(row => row.version > 0 && row.width === 2 && row.height === 2)).toBe(true);
    expect(readiness.clientPresentation).toBe('not-observed-by-main');
    for (const row of pngs) expect(decodeRgbaPng(Buffer.from(row.pngBase64, 'base64')))
      .toMatchObject({ width: 2, height: 2 });
    expect(stills.data).not.toHaveProperty('playbackPath');
    const summaryRequest = { session, expectedRevision: revision, shotId: IDS.shot, jobId: prioritized.jobId };
    const beforeDigest = renderedTimes.length;
    const digest = (await run('rehearsal.frame.summary', { ...summaryRequest, focusFrames: [33] })).data;
    expect(digest).toMatchObject({ level: 'balanced', imageBudget: 8, imageReferences: 8, imageBytesReturned: 0,
      renderedFrames: 0, scope: 'representative-references-not-full-review', requestedFrameCount: 15, focusIncomplete: [],
      groups: [{ frameIndex: 33, reason: 'focus', completeGroup: true }, { frameIndex: 27, reason: 'priority', completeGroup: true }],
    });
    expect(digest.groups[0].references.map((row: { candidateId: string }) => row.candidateId)).toEqual(prioritized.candidateIds);
    expect(digest.groups[0].references[0].read).toEqual({ name: 'rehearsal.frame.read', jobId: prioritized.jobId,
      shotId: IDS.shot, candidateId: prioritized.candidateIds[0], frameIndex: 33 });
    expect(digest.candidates[0]).toMatchObject({ missing: [], available: [{ startFrame: 20, endFrame: 34 }],
      availableNotSelected: [{ startFrame: 20, endFrame: 26 }, { startFrame: 28, endFrame: 32 }, { startFrame: 34, endFrame: 34 }],
    });
    const one = (await run('rehearsal.frame.summary', { ...summaryRequest, focusFrames: [33],
      budget: { level: 'custom', maxImages: 1 } })).data;
    expect(one).toMatchObject({ imageReferences: 1, focusIncomplete: [33], groups: [{ frameIndex: 33, completeGroup: false }] });
    await expect(run('rehearsal.frame.summary', { ...summaryRequest, focusFrames: [40] })).rejects.toThrow(/连续观察范围/);
    expect(JSON.stringify(digest)).not.toContain('.png');
    expect(digest).not.toHaveProperty('auditEvidence');
    const receiptMode = (mode: 'brief' | 'standard' | 'detailed' | 'diagnostic') =>
      run('rehearsal.frame.summary', { ...summaryRequest, focusFrames: [33], receiptMode: mode }).then(reply => reply.data);
    expect(await receiptMode('standard')).toEqual(digest);
    const briefDigest = await receiptMode('brief');
    expect(briefDigest).toMatchObject({ receiptMode: 'brief', status: digest.status, jobId: prioritized.jobId,
      candidates: digest.candidates, imageReferences: 8, renderedFrames: 0,
      groups: expect.arrayContaining([expect.objectContaining({ references: expect.arrayContaining([expect.objectContaining({ read: digest.groups[0].references[0].read })]) })]) });
    expect(briefDigest.groups[0].references[0]).not.toHaveProperty('width');
    expect(await receiptMode('detailed')).toMatchObject({ ...digest, receiptMode: 'detailed',
      evidenceSummary: { candidateCount: 4, fullGroupCount: 2, selectedReferenceCount: 8 } });
    expect(await receiptMode('diagnostic')).toMatchObject({ ...digest, receiptMode: 'diagnostic',
      evidenceChecks: { audit: 'not-requested', renderedFrames: 0, fullReview: 'not-claimed' } });

    expect(renderedTimes).toHaveLength(beforeDigest);

    const frameRead = { session, expectedRevision: revision, shotId: IDS.shot, jobId: prioritized.jobId,
      candidateId: prioritized.candidateIds[0], frameIndex: 27, byteLimit: 17 };
    const chunks: Buffer[] = [];
    let offset: number | null = 0;
    for (let i = 0; offset !== null && i < 16; i++) {
      const read: { chunkBase64: string; byteCount: number; nextOffset: number | null } =
        (await run('rehearsal.frame.read', { ...frameRead, byteOffset: offset })).data;
      expect(read).toMatchObject({ candidateId: frameRead.candidateId, frameIndex: 27,
        byteOffset: offset, width: 2, height: 2, mimeType: 'image/png' });
      expect(read).not.toHaveProperty('path');
      const bytes = Buffer.from(read.chunkBase64, 'base64');
      expect(bytes.length).toBe(read.byteCount);
      expect(bytes.length).toBeLessThanOrEqual(17);
      chunks.push(bytes);
      offset = read.nextOffset;
    }
    expect(offset).toBeNull();
    expect(Buffer.concat(chunks)).toEqual(Buffer.from(pngs[0]!.pngBase64, 'base64'));
    await expect(run('rehearsal.frame.read', { ...frameRead, byteOffset: 10000 })).rejects.toThrow(/读取范围/);
    await expect(run('rehearsal.frame.read', { ...frameRead, candidateId: randomUUID() })).rejects.toThrow(/尚未留档/);
    await expect(run('rehearsal.frame.read', { ...frameRead, frameIndex: 35 })).rejects.toThrow(/不包含/);
    await expect(run('rehearsal.frame.read', { ...frameRead, session: { ...session, instanceId: session.instanceId + 1 } }))
      .rejects.toMatchObject({ stdout: expect.stringMatching(/STALE_SESSION|REVISION_CONFLICT/) });

    expect(await observation.readPriorityFrame(prioritized.jobId, root, session, revision, 28)).toMatchObject({ ok: false });
    expect(await observation.readPriorityFrame(prioritized.jobId, root, { ...session, instanceId: session.instanceId + 1 }, revision, 27))
      .toMatchObject({ ok: false });


    const replaced = { ...prioritized, jobId: randomUUID(),
      candidateIds: [...prioritized.candidateIds.slice(0, 3), continuousCandidates[4]!],
      continuous: { ...prioritized.continuous, reuseOf: prioritized.jobId } };
    const startReplacement = renderedTimes.length;
    await expect(run('rehearsal', { session, action: {
      ...replaced, jobId: randomUUID(), output: { ...replaced.output, width: 640 },
    } })).rejects.toThrow(/不匹配/);
    expect((await run('rehearsal', { session, action: replaced })).ok).toBe(true);
    await observation.whenSettled(replaced.jobId);
    const reusedResult = (await run('job.status', { jobId: replaced.jobId })).data;
    expect(reusedResult).toMatchObject({ status: 'completed', completedCandidates: 4, priorityFramesReady: true });
    expect(renderedTimes.slice(startReplacement)).toHaveLength(15);
    for (let i = 0; i < 3; i++) expect(reusedResult.candidates[i].frames.map((f: { path: string }) => f.path))
      .toEqual(priorityResult.candidates[i].frames.map((f: { path: string }) => f.path));
    expect(reusedResult.candidates[3].id).toBe(continuousCandidates[4]);

    const equivalent = (await run('rehearsal', { session, action: { kind: 'derive', setId: started.setId,
      variant: { label: '同一演法 · 新名字', operations: [move(offsets[0]!)] } } })).data.candidate;
    const newName = { ...prioritized, jobId: randomUUID(),
      candidateIds: [equivalent.id, ...prioritized.candidateIds.slice(2)],
      continuous: { ...prioritized.continuous, previewInitialPlayback: undefined, reuseOf: prioritized.jobId } };
    const aliasStart = renderedTimes.length;
    expect((await run('rehearsal', { session, action: newName })).ok).toBe(true);
    await observation.whenSettled(newName.jobId);
    const aliasReceipt = (await run('job.status', { jobId: newName.jobId })).data;
    expect(aliasReceipt).toMatchObject({ status: 'completed', completedCandidates: 3 });
    expect(renderedTimes).toHaveLength(aliasStart);
    expect(aliasReceipt.candidates[0]).toMatchObject({ id: equivalent.id, label: '同一演法 · 新名字', reusedFrames: 15 });
    expect(aliasReceipt.candidates[0].frames.map((frame: { path: string }) => frame.path))
      .toEqual(priorityResult.candidates[1].frames.map((frame: { path: string }) => frame.path));
    if (testAudio) expect(aliasReceipt.candidates[0].audioPath).toBe(priorityResult.candidates[1].audioPath);
    const aliasFrame = await run('rehearsal.frame.read', { ...frameRead, jobId: newName.jobId, candidateId: equivalent.id });
    expect(aliasFrame.data).toMatchObject({ jobId: newName.jobId, candidateId: equivalent.id, frameIndex: 27 });
    await expect(run('rehearsal.frame.read', { ...frameRead, jobId: newName.jobId, candidateId: continuousCandidates[1] }))
      .rejects.toThrow(/尚未留档/);
    // If the old lane is also requested, do not double-assign its owned files.
    const both = { ...newName, jobId: randomUUID(), candidateIds: [equivalent.id, continuousCandidates[1]!] };
    const beforeBoth = renderedTimes.length;
    expect((await run('rehearsal', { session, action: both })).ok).toBe(true);
    await observation.whenSettled(both.jobId);
    expect(renderedTimes.slice(beforeBoth)).toHaveLength(15);
    const bothReceipt = (await run('job.status', { jobId: both.jobId })).data;
    expect(bothReceipt.candidates[0]).toMatchObject({ id: equivalent.id });
    expect(bothReceipt.candidates[0]).not.toHaveProperty('reusedFrames');
    expect(bothReceipt.candidates[1]).toMatchObject({ id: continuousCandidates[1], reusedFrames: 15 });

    const shifted = { ...prioritized, jobId: randomUUID(),
      continuous: { startFrame: 31, endFrame: 38, priorityFrames: [32], reuseOf: prioritized.jobId } };
    await expect(run('rehearsal', { session, action: { ...shifted, jobId: randomUUID(),
      continuous: { startFrame: 35, endFrame: 38, reuseOf: prioritized.jobId } } })).rejects.toThrow(/不匹配/);
    const startShift = renderedTimes.length;
    expect((await run('rehearsal', { session, action: shifted })).ok).toBe(true);
    await observation.whenSettled(shifted.jobId);
    const shiftedResult = (await run('job.status', { jobId: shifted.jobId })).data;
    expect(shiftedResult).toMatchObject({ status: 'completed', completedCandidates: 4, priorityFramesReady: true,
      frameIndexes: [31, 32, 33, 34, 35, 36, 37, 38] });
    expect(renderedTimes.slice(startShift)).toEqual(Array.from({ length: 4 }, () =>
      [35, 36, 37, 38].map(frame => frameTimeMs(frame, project.fps))).flat());
    for (const [i, previous] of priorityResult.candidates.entries()) {
      const next = shiftedResult.candidates[i];
      expect(next).toMatchObject({ completedFrames: 8, totalFrames: 8, reusedFrames: 4, missing: [] });
      expect(next.frames.slice(0, 4).map((frame: { path: string }) => frame.path))
        .toEqual(previous.frames.slice(-4).map((frame: { path: string }) => frame.path));
      if (testAudio) {
        expect(next.audioPath).not.toBe(previous.audioPath);
        expect(next.audioPath).toEqual(expect.any(String));
        expect((await sound.probeAudioFile(next.audioPath)).durationSeconds).toBeCloseTo(8 / project.fps, 2);
      }
    }

    if (!testAudio) {
      // The original streaming page really received its final tail. Damage
      // one of those appended frames, not merely its initial prefix.
      expect(openedSource?.isCurrent?.()).toBe(true);
      expect(openedSource?.isLive?.()).toBe(true);
      await unlink(fromOpening(tail!.lanes[0]!.frames.at(-1)!.src));
      expect(Array.from({ length: 3 }, () => openedSource?.isLive?.()).some(valid => valid === false)).toBe(true);
      expect(openedSource?.isCurrent?.()).toBe(false);
    }

    const trackedId = randomUUID();
    const trackedCandidateId = started.setId;
    const tracked = { ...prioritized, jobId: trackedId, candidateIds: [trackedCandidateId],
      continuous: { startFrame: 20, endFrame: 34, follow: { width: 2, height: 2,
        tracks: [{ candidateId: trackedCandidateId, frames: [
          { frameIndex: 20, points: [{ x: 1, y: 1 }] }, { frameIndex: 22, points: [{ x: 1, y: 1 }] },
        ] }] } } };
    expect((await run('rehearsal', { session, action: tracked })).ok).toBe(true);
    await observation.whenSettled(trackedId);
    expect(loads.at(-1)).not.toHaveProperty('followObservation'); // manual crop track only
    const beforeTracked = (await run('job.status', { jobId: trackedId })).data.candidates[0];
    const trackedShift = { ...tracked, jobId: randomUUID(), continuous: {
      startFrame: 21, endFrame: 35, reuseOf: trackedId, follow: { ...tracked.continuous.follow,
        tracks: [{ candidateId: trackedCandidateId, frames: [
          { frameIndex: 35, points: [{ x: 1, y: 1 }] },
        ] }],
      },
    } };
    // Inferred tracking samples are captured with each PNG and must not be
    // taken from a request that captured different targets.
    await expect(run('rehearsal', { session, action: { ...trackedShift, jobId: randomUUID(), continuous: {
      ...trackedShift.continuous, follow: { ...trackedShift.continuous.follow, targets: [{ layerId: IDS.layerChar }] },
    } } })).rejects.toThrow(/不匹配/);
    await expect(run('rehearsal', { session, action: { ...tracked, jobId: randomUUID(), continuous: {
      ...tracked.continuous, retryOf: trackedId, follow: { ...tracked.continuous.follow, tracks: [] },
    } } })).rejects.toThrow(/不可重取/);
    const startTrackedShift = renderedTimes.length;
    expect((await run('rehearsal', { session, action: trackedShift })).ok).toBe(true);
    await observation.whenSettled(trackedShift.jobId);
    const afterTracked = (await run('job.status', { jobId: trackedShift.jobId })).data.candidates[0];
    expect(afterTracked).toMatchObject({ reusedFrames: 14, completedFrames: 15, missing: [] });
    expect(renderedTimes.slice(startTrackedShift)).toEqual([frameTimeMs(35, project.fps)]);
    expect(afterTracked.frames.slice(0, 14).map((f: { path: string }) => f.path))
      .toEqual(beforeTracked.frames.slice(1).map((f: { path: string }) => f.path));
    expect(beforeTracked.frames[2].region).toEqual({ x: 0, y: 0, width: 2, height: 2 });
    expect(afterTracked.frames[1].region).toBeNull();
    expect(afterTracked.frames[14].region).toEqual({ x: 0, y: 0, width: 2, height: 2 });
    if (testAudio) {
      expect(afterTracked.audioPath).toEqual(expect.any(String));
      expect(afterTracked.audioPath).not.toBe(beforeTracked.audioPath);
      expect((await sound.probeAudioFile(afterTracked.audioPath)).durationSeconds).toBeCloseTo(15 / project.fps, 2);
    }

    // The 2x2 fixture cannot fit this crop. Keep all originals, recompute the fallback.
    const resized = { ...tracked, jobId: randomUUID(), continuous: { ...tracked.continuous,
      reuseOf: trackedId, follow: { ...tracked.continuous.follow, width: 3 } } };
    const beforeResize = renderedTimes.length;
    expect((await run('rehearsal', { session, action: resized })).ok).toBe(true);
    await observation.whenSettled(resized.jobId);
    const resizedRow = (await run('job.status', { jobId: resized.jobId })).data.candidates[0];
    expect(resizedRow).toMatchObject({ reusedFrames: 15, completedFrames: 15, missing: [] });
    expect(resizedRow.frames[2].region).toBeNull();
    expect(renderedTimes).toHaveLength(beforeResize);

    if (!testAudio) {
      const beforeFollow = loads.length;
      const methodSource = { ...tracked, jobId: randomUUID(), candidateIds: continuousCandidates.slice(0, 3), continuous: {
        startFrame: 20, endFrame: 22, alignFootContactLayerId: IDS.layerChar,
        follow: { width: 2, height: 2, targets: [{ layerId: IDS.layerChar }] },
      } };
      expect((await run('rehearsal', { session, action: methodSource })).ok).toBe(true);
      await observation.whenSettled(methodSource.jobId);
      const followLoads = loads.slice(beforeFollow);
      expect(followLoads.length).toBeGreaterThan(0);
      for (const request of followLoads) {
        expect(request).toHaveProperty('followObservation', true);
        expect(request.observationRegion).toBeUndefined(); // keep the original full view available
      }
      const method = (await run('job.status', { jobId: methodSource.jobId })).data.reusableFollowMethod;
      expect(method).toEqual({ version: 1, kind: 'three-view-foot-follow', widthRatio: 1, heightRatio: 1 });

      // A manual track can provide crops for every frame without proving
      // the automatic follow is bound to the actor used for alignment.
      const unmatchedActor = { ...methodSource, jobId: randomUUID(), continuous: { ...methodSource.continuous,
        follow: { width: 2, height: 2, targets: [{ layerId: randomUUID() }],
          tracks: methodSource.candidateIds.map((candidateId: string) => ({ candidateId, frames: [20, 21, 22].map(frameIndex =>
            ({ frameIndex, points: [{ x: 1, y: 1 }] })) })) } } };
      expect((await run('rehearsal', { session, action: unmatchedActor })).ok).toBe(true);
      await observation.whenSettled(unmatchedActor.jobId);
      expect((await run('job.status', { jobId: unmatchedActor.jobId })).data).not.toHaveProperty('reusableFollowMethod');
      const noLanding = { ...methodSource, jobId: randomUUID(), continuous: { ...methodSource.continuous, startFrame: 21 } };
      expect((await run('rehearsal', { session, action: noLanding })).ok).toBe(true);
      await observation.whenSettled(noLanding.jobId);
      expect((await run('job.status', { jobId: noLanding.jobId })).data).not.toHaveProperty('reusableFollowMethod');

      await expect(run('rehearsal', { session, action: { ...methodSource, jobId: randomUUID(), continuous: {
        startFrame: 20, endFrame: 22, methodTrial: { method: { ...method, oldActor: IDS.layerChar } },
      } } })).rejects.toThrow();
      await expect(run('rehearsal', { session, action: { ...methodSource, jobId: randomUUID(), continuous: {
        startFrame: 20, endFrame: 22, methodTrial: { method, occludedFrames: [23] },
      } } })).rejects.toThrow();

      const trial = { ...methodSource, jobId: randomUUID(), continuous: { startFrame: 20, endFrame: 22,
        methodTrial: { method, target: { layerId: IDS.layerChar }, occludedFrames: [21],
          tracks: [{ candidateId: started.setId, frames: [{ frameIndex: 21, points: [{ x: 1, y: 1 }] }] }] } } };
      expect((await run('rehearsal', { session, action: trial })).ok).toBe(true);
      await observation.whenSettled(trial.jobId);
      const trialResult = (await run('job.status', { jobId: trial.jobId })).data;
      expect(trialResult).toMatchObject({ methodTrial: 'preview-only', benefit: 'not-measured', completedCandidates: 3 });
      expect(trialResult.candidates[0].followFallbackFrames).toEqual([]);
      expect(trialResult.candidates[0].frames[1].region).toMatchObject({ width: 2, height: 2 });
      for (const lane of trialResult.candidates.slice(1)) {
        expect(lane.followFallbackFrames).toEqual([21]);
        expect(lane.frames[1].region).toBeNull();
        expect(lane.frames[1].path).toEqual(expect.any(String));
      }
      expect(editorProjectStore.getSnapshot()).toBe(before);
      const noActor = { ...trial, jobId: randomUUID(), continuous: { ...trial.continuous,
        methodTrial: { method } } };
      expect((await run('rehearsal', { session, action: noActor })).ok).toBe(true);
      await observation.whenSettled(noActor.jobId);
      const raw = (await run('job.status', { jobId: noActor.jobId })).data;
      expect(raw).toMatchObject({ status: 'completed', completedCandidates: 3 });
      for (const lane of raw.candidates) expect(lane.followFallbackFrames).toEqual([20, 21, 22]);
    }

    const damaged = { ...prioritized, jobId: randomUUID() };
    const beforeDamaged = renderedTimes.length;
    dropPriorityFrame = 0;
    expect((await run('rehearsal', { session, action: damaged })).ok).toBe(true);
    await observation.whenSettled(damaged.jobId);
    const damagedResult = (await run('job.status', { jobId: damaged.jobId })).data;
    expect(damagedResult).toMatchObject({ status: 'partial', priorityFramesReady: false });
    expect(damagedResult.progress).not.toHaveProperty('targetReadableMs');
    expect(damagedResult.progress).not.toHaveProperty('prioritiesReadableMs');
    expect(damagedResult.progress).not.toHaveProperty('firstPlayableMs');
    expect(damagedResult.progress).not.toHaveProperty('fullReadyMs');
    expect(damagedResult.candidates[0].missing).toEqual([{ startFrame: 27, endFrame: 27 }]);
    const damagedDigest = (await run('rehearsal.frame.summary', { ...summaryRequest, jobId: damaged.jobId, focusFrames: [27] })).data;
    expect(damagedDigest).toMatchObject({ status: 'partial', focusIncomplete: [27],
      candidates: [expect.objectContaining({ missing: [{ startFrame: 27, endFrame: 27 }] }), ...Array(3).fill(expect.any(Object))] });
    await expect(run('rehearsal.frame.read', { ...frameRead, jobId: damaged.jobId })).rejects.toThrow(/尚未留档/);
    expect(renderedTimes.slice(beforeDamaged)).toHaveLength(60);
    const repairedPriority = { ...damaged, jobId: randomUUID(), continuous: { ...damaged.continuous, retryOf: damaged.jobId } };
    const beforeRepair = renderedTimes.length;
    expect((await run('rehearsal', { session, action: repairedPriority })).ok).toBe(true);
    await observation.whenSettled(repairedPriority.jobId);
    expect((await run('job.status', { jobId: repairedPriority.jobId })).data)
      .toMatchObject({ status: 'completed', priorityFramesReady: true });
    expect(renderedTimes.slice(beforeRepair)).toEqual([frameTimeMs(27, project.fps)]);

    // A missing neighbor does not erase a verified target milestone. This
    // is measured at the priority stage boundary, not individual PNG capture
    // or physical window presentation.
    const damagedNeighbor = { ...prioritized, jobId: randomUUID(),
      continuous: { ...prioritized.continuous, priorityFrames: [27, 28] } };
    dropPriorityFrame = 1;
    expect((await run('rehearsal', { session, action: damagedNeighbor })).ok).toBe(true);
    await observation.whenSettled(damagedNeighbor.jobId);
    const neighborResult = (await run('job.status', { jobId: damagedNeighbor.jobId })).data;
    expect(neighborResult).toMatchObject({ status: 'partial', priorityFramesReady: false,
      priorityFrames: [27, 28], progress: { targetReadableMs: expect.any(Number), clientPresentation: 'not-observed-by-main' } });
    expect(neighborResult.progress).not.toHaveProperty('prioritiesReadableMs');
    expect(neighborResult.candidates[0].missing).toEqual([{ startFrame: 28, endFrame: 28 }]);

    // Flash F01.1 frame order: yield a readable four-version F121
    // before any of the other 56 final window captures.
    const flash = { ...prioritized, jobId: randomUUID(),
      continuous: { startFrame: 114, endFrame: 128, priorityFrames: [121], previewInitialPlayback: true } };
    const beforeFlash = renderedTimes.length;
    let handoff: ReturnType<typeof observation.readPriorityFrame> | undefined;
    onRenderedTime = () => {
      if (renderedTimes.length === beforeFlash + 5) {
        handoff = observation.readPriorityFrame(flash.jobId, root, session, revision, 121);
        // Hold the fifth request until the four priority PNGs have actually
        // traversed Main's public read path, not just been acknowledged.
        return handoff.then(read => {
          expect(read).toMatchObject({ ok: true, data: { frameIndex: 121,
            rows: flash.candidateIds.map(id => ({ id, pngBase64: expect.any(String) })) } });
        });
      }
    };
    expect((await run('rehearsal', { session, action: flash })).ok).toBe(true);
    await observation.whenSettled(flash.jobId);
    onRenderedTime = undefined;
    expect(handoff).toBeDefined();
    const flashWork = renderedTimes.slice(beforeFlash);
    expect(flashWork).toHaveLength(60);
    expect(flashWork.slice(0, 4)).toEqual(Array(4).fill(frameTimeMs(121, project.fps)));
    expect(flashWork.slice(4)).not.toContain(frameTimeMs(121, project.fps));
    expect((await run('job.status', { jobId: flash.jobId })).data).toMatchObject({
      status: 'completed', completedCandidates: 4, priorityFramesReady: true,
      progress: { projectionBuilds: 4, projectionReuses: 12 },
    });

    const afterId = randomUUID();
    const confirmAction = { kind: 'confirm' as const, setId: started.setId,
      candidateId: candidateIds[1], expectedRevision: revision, directorNote: '落地',
      observeAfter: { jobId: afterId, shotId: IDS.shot, samples: { kind: 'frames' as const, frameIndexes: [18] }, delivery: 'geometry' as const },
    };
    if (testAudio) {
      // A hole must not publish unbounded audio for a partial lane. An
      // independent lane with all its pictures still offers its real WAV.
      const gap = { ...continuousAction, jobId: randomUUID(), candidateIds: continuousCandidates.slice(0, 2),
        continuous: { startFrame: 20, endFrame: 25 } };
      dropFirstChunkFrame = true;
      expect((await run('rehearsal', { session, action: gap })).ok).toBe(true);
      await observation.whenSettled(gap.jobId);
      const result = (await run('job.status', { jobId: gap.jobId })).data;
      expect(result).toMatchObject({ status: 'partial', playbackAvailable: true });
      expect(result.candidates[0]).toMatchObject({ missing: [{ startFrame: 23, endFrame: 23 }],
        audioError: '本版画格不齐，完整同期声不可试听。' });
      expect(result.candidates[0]).not.toHaveProperty('audioPath');
      expect((await sound.probeAudioFile(result.candidates[1].audioPath)).durationSeconds).toBeCloseTo(6 / project.fps, 2);
      const page = await readFile(result.playbackPath, 'utf8');
      expect(page.match(/"audioSrc":"[^"]+\.wav"/gu)).toHaveLength(1);
      expect(page).toContain('"audioSrc":null');
      // A previously emitted page is immutable. Reopening it must fail when
      // its audible lane no longer owns one of the pictures it depends on.
      await unlink(result.candidates[1].frames[4].path);
      const invalidated = (await run('job.status', { jobId: gap.jobId })).data;
      expect(invalidated.playbackAvailable).toBe(false);
      expect(invalidated).not.toHaveProperty('playbackPath');
      expect(invalidated.candidates[1]).not.toHaveProperty('audioPath');
      expect(observation.controls(gap.jobId, root, session, revision, 'open')).toMatchObject({ ok: false });
      // When the default lane's opening soundtrack is gone while another lane remains
      // healthy, firstPlayableMs may still record but firstAudiblePlayableMs must not.
      const defaultLost = { ...continuousAction, jobId: randomUUID(), candidateIds: continuousCandidates.slice(0, 2),
        continuous: { startFrame: 20, endFrame: 32, previewInitialPlayback: true } };
      let defaultLostPrefix: ReturnType<typeof observation.inspect> | undefined;
      const beforeDefaultLost = renderedTimes.length;
      dropDefaultLaneOpeningAudio = true;
      onRenderedTime = () => {
        if (renderedTimes.length === beforeDefaultLost + 25) {
          defaultLostPrefix = observation.inspect({ name: 'job.status', jobId: defaultLost.jobId });
        }
      };
      expect((await run('rehearsal', { session, action: defaultLost })).ok).toBe(true);
      await observation.whenSettled(defaultLost.jobId);
      onRenderedTime = undefined;
      expect(defaultLostPrefix).toMatchObject({ ok: true, data: { status: 'running', progress: { firstPlayableMs: expect.any(Number) } } });
      if (!defaultLostPrefix?.ok) throw new Error('Expected prefix status for lost default soundtrack.');
      expect((defaultLostPrefix.data as { progress: Record<string, unknown> }).progress).not.toHaveProperty('firstAudiblePlayableMs');
    }
    let confirmation = (await run('rehearsal', { session, action: confirmAction })).data;
    if (confirmation.status === 'retention-incomplete') {
      // This observation fixture may simulate source reads instead of
      // supplying all native retained media. The explicit choice is required.
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
      confirmation = (await run('rehearsal', { session, action: { ...confirmAction, acceptPartialMedia: true } })).data;
    }
    expect(confirmation).toMatchObject({ status: 'confirmed', changed: true, directorReviewStatus: 'recorded',
      observation: { jobId: afterId, status: 'completed', revision: revision + 1 } });
    const other = (await run('rehearsal', { session, action: { kind: 'confirm', setId: started.setId,
      candidateId: candidateIds[1], expectedRevision: confirmation.revision,
      observeAfter: { jobId: randomUUID(), shotId: IDS.shot, samples: { kind: 'frames', frameIndexes: [99999] } },
    } })).data;
    expect(other).toMatchObject({ changed: false, observation: { status: 'unavailable' } });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  } finally {
    await observation.whenSettled(jobId);
    await observation.whenSettled(retryId);
    close();
    editorProjectStore.clear();
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

it('shares one busy rehearsal capture between the workbench and socket while each handle cancels and reads independently', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-share-observation-'));
  const root = path.join(dir, 'story.pandastage');
  const assetFile = path.join(root, 'assets/prop.png');
  const png = encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16).fill(255) });
  const source = buildProject();
  const shot = source.shots[0]!;
  const project = ProjectSchema.parse({ ...source, shots: [{ ...shot, layers: shot.layers.filter(layer => layer.source.kind === 'asset')
    .map(layer => layer.id !== IDS.layerAsset ? layer : {
      ...layer, shotMotion: { tracks: [{
        target: { kind: 'layer', layerId: layer.id }, property: 'transform.offsetY',
        keys: [{ timeMs: 0, value: 0 }, { timeMs: frameTimeMs(20, source.fps), value: 20 }]
          .map(key => ({ ...key, interpolationToNext: 'linear' })),
      }] },
    }) }],
    assets: source.assets.map(asset => asset.id === IDS.assetBg ? { ...asset, relativePath: 'assets/prop.png',
      width: 2, height: 2, sha256: createHash('sha256').update(png).digest('hex') } : asset),
  });
  await mkdir(path.dirname(assetFile), { recursive: true });
  await writeFile(assetFile, png);
  editorProjectStore.open(root, project);
  const before = editorProjectStore.getSnapshot();
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const senderFrame = { routingId: 4 };
  const sender = { id: 11, mainFrame: senderFrame, isLoadingMainFrame: () => false, send: (_channel: string, raw: unknown) => {
    const request = DesktopAutomationRendererRequestSchema.parse(raw);
    const result = executeDesktopAutomation(request, () => false);
    if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
      hasProject: true, dirty: false, paused: false, busy: false, navigationBlocked: false,
      lifecycleAvailable: true, visualAvailable: true,
    };
    ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
  } };
  const captures: number[] = [];
  const renderer: FrameRenderer = {
    loadProbe: async () => { throw new Error('The observation must use the formal renderer.'); },
    loadFormal: async ({ jobId }) => ({ jobId, acknowledged: true }),
    renderFrame: async request => {
      captures.push(request.shotLocalTimeMs!);
      return { ...request, width: 2, height: 2, pngBytes: Uint8Array.from(png) };
    },
    cancelJob: () => true,
  };
  const service = new ExportService(renderer, new FileSystemService(dir));
  let unblock!: () => void;
  let onWait!: (signal: AbortSignal) => void;
  let waiting = new Promise<AbortSignal>(resolve => { onWait = resolve; });
  let held = true;
  const observation = createDesktopFrameObservationJobs(service, candidateRoot => {
    const current = editorProjectStore.getSnapshot();
    return current && candidateRoot === root ? { ...current, openInstanceId: editorProjectStore.getProjectInstanceId() } : null;
  }, dir, () => true, signal => {
    if (!held) return Promise.resolve();
    onWait(signal);
    return new Promise<void>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      unblock = () => { signal.removeEventListener('abort', abort); held = false; resolve(); };
    });
  });
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, cliFile: 'panda-live.cjs', userData: dir,
    appVersion: 'test', frameObservation: observation, getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
  const firstId = randomUUID(), secondId = randomUUID();
  try {
    const sessionFile = (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!;
    const run = await desktopAutomationSocket(path.join(dir, sessionFile));
    const { session, revision } = (await run('query', { target: { kind: 'project' } })).data;
    const submit = ipc.handle.mock.calls.find(([channel]) => channel === IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL)![1];
    const control = ipc.handle.mock.calls.find(([channel]) => channel === IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_OBSERVATION_CONTROL)![1];
    const event = { sender, senderFrame };
    const started = (await run('rehearsal', { session, action: { kind: 'start', goal: '两端同看一组画面',
      expectedRevision: revision, shotIds: [IDS.shot], variants: [{ label: 'Move', operations: [{
        name: 'layer.keyframe', shotId: IDS.shot, layerId: IDS.layerAsset,
        edit: { kind: 'upsert', timeMs: 0, values: { 'transform.offsetX': 20 } },
      }] }] } })).data;
    const candidateIds = [started.setId, started.candidates[0].id];
    const action = { kind: 'observe', setId: started.setId, shotId: IDS.shot, candidateIds, expectedRevision: revision,
      jobId: firstId, continuous: { startFrame: 10, endFrame: 11, priorityFrames: [10] },
      output: { width: 2, height: 2 } };
    expect(await submit(event, { name: 'rehearsal', session, action })).toEqual({ ok: true, data: { admitted: true } });
    const busy = await waiting;
    expect(captures).toEqual([]);
    const attached = { ...action, jobId: secondId };
    expect((await run('rehearsal', { session, action: attached })).data)
      .toMatchObject({ jobId: secondId, status: 'running' });
    expect((await run('rehearsal', { session, action: attached })).data.jobId).toBe(secondId);
    await expect(run('rehearsal', { session, action: { ...attached, continuous: { ...attached.continuous, endFrame: 12 } } }))
      .rejects.toThrow(/different rehearsal observation/);
    await expect(run('rehearsal', { session: { ...session, instanceId: session.instanceId + 1 }, action: { ...attached, jobId: randomUUID() } }))
      .rejects.toMatchObject({ stdout: expect.stringMatching(/STALE_SESSION|REVISION_CONFLICT/) });
    const aside = { ...action, jobId: randomUUID(), continuous: { ...action.continuous, endFrame: 12 } };
    expect((await run('rehearsal', { session, action: aside })).data).toMatchObject({ jobId: aside.jobId, queued: true });
    expect((await run('job.cancel', { jobId: aside.jobId })).data).toMatchObject({ status: 'cancelled', accepted: true });
    const controls = { jobId: firstId, session, expectedRevision: revision };
    expect(await control(event, { ...controls, operation: 'cancel' })).toMatchObject({ ok: true, data: { status: 'cancelled', candidates: [] } });
    expect(await control(event, { ...controls, operation: 'open' })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(busy.aborted).toBe(false);
    unblock();
    await observation.whenSettled(secondId);
    const standard = (await run('job.status', { jobId: secondId })).data;
    expect(standard).toMatchObject({ jobId: secondId, status: 'completed', completedCandidates: 2, priorityFramesReady: true });
    const captureCount = captures.length;
    const status = { name: 'job.status' as const, jobId: secondId };
    expect((await run('job.status', { jobId: secondId, receiptMode: 'standard' })).data).toEqual(standard);
    const diagnostic = (await run('job.status', { jobId: secondId, receiptMode: 'diagnostic' })).data;
    expect(diagnostic).toMatchObject({ jobId: secondId, status: 'completed', mode: 'continuous', receiptMode: 'diagnostic',
      completedCandidates: 2, priorityFramesReady: true, playbackAvailable: true,
      candidates: candidateIds.map((id: string) => ({ id, status: 'completed', completedFrames: 2, totalFrames: 2, missing: [],
        frames: [10, 11].map(frameIndex => ({ frameIndex, shotTimeMs: frameTimeMs(frameIndex, project.fps),
          width: 2, height: 2, available: true })) })),
      evidenceSummary: { candidateCount: 2, frameReceipts: 4, readableFrames: 4 },
      evidenceChecks: { picture: 'verified-readable', ownerQuality: 'not-certified' },
      nextAction: { ...status, receiptMode: 'standard' },
    });
    expect(observation.inspect({ ...status, receiptMode: 'diagnostic' })).toEqual({ ok: true, data: diagnostic });
    const brief = (await run('job.status', { jobId: secondId, receiptMode: 'brief' })).data;
    const { evidenceSummary: _summary, evidenceChecks: _checks, ...compact } = diagnostic;
    void _summary; void _checks;
    expect(brief).toEqual({ ...compact, receiptMode: 'brief' });
    expect(brief).not.toHaveProperty('evidenceChecks');
    for (const view of [brief, diagnostic]) {
      expect(view).not.toHaveProperty('playbackPath');
      expect(view.candidates[0].frames[0]).not.toHaveProperty('path');
      expect(JSON.stringify(view)).not.toContain('panda-observe-');
    }
    const detailed = (await run('job.status', { jobId: secondId, receiptMode: 'detailed' })).data;
    expect(detailed).toMatchObject({ ...standard, receiptMode: 'detailed', evidenceSummary: diagnostic.evidenceSummary,
      nextAction: { ...status, receiptMode: 'standard' } });
    expect(captures).toHaveLength(captureCount);
    expect(captures).toEqual([10, 10, 11, 11].map(frame => frameTimeMs(frame, project.fps)));
    expect((await run('job.status', { jobId: firstId })).data).toMatchObject({ jobId: firstId, status: 'cancelled', candidates: [] });
    expect((await run('job.status', { jobId: firstId, receiptMode: 'diagnostic' })).data).toMatchObject({
      jobId: firstId, status: 'cancelled', candidates: [], evidenceSummary: { candidateCount: 0, readableFrames: null },
      evidenceChecks: { picture: 'not-reported' },
    });
    const read = { session, expectedRevision: revision, shotId: IDS.shot, jobId: secondId, candidateId: candidateIds[0], frameIndex: 10 };
    expect((await run('rehearsal.frame.read', read)).data).toMatchObject({ jobId: secondId, chunkBase64: Buffer.from(png).toString('base64') });
    await expect(run('rehearsal.frame.read', { ...read, jobId: firstId })).rejects.toThrow(/不包含/);
    expect(await observation.readPriorityFrame(secondId, root, { ...session, instanceId: session.instanceId + 1 }, revision, 10))
      .toMatchObject({ ok: false, code: 'NOT_FOUND' });

    // A second group loses the native lease only when its last subscriber cancels.
    held = true;
    waiting = new Promise(resolve => { onWait = resolve; });
    const newer = { ...action, jobId: randomUUID() }, lastId = randomUUID();
    await run('rehearsal', { session, action: newer });
    const nextLease = await waiting;
    await run('rehearsal', { session, action: { ...newer, jobId: lastId } });
    // The same revision can reference different bytes after an external edit.
    await writeFile(assetFile, encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16).fill(36) }));
    const changedId = randomUUID();
    await run('rehearsal', { session, action: { ...newer, jobId: changedId } });
    const end = observation.whenSettled(newer.jobId);
    expect((await run('job.cancel', { jobId: lastId })).data).toMatchObject({ status: 'cancelled', accepted: true });
    expect(nextLease.aborted).toBe(false);
    expect((await run('job.cancel', { jobId: newer.jobId })).data).toMatchObject({ status: 'cancelled', accepted: true });
    expect(nextLease.aborted).toBe(true);
    await run('job.cancel', { jobId: changedId });
    await writeFile(assetFile, png);
    await end;
    expect(nextLease.aborted).toBe(true);
    expect(captures).toHaveLength(4);

    // With a real admitted observation holding the next renderer turn, no
    // queued priority can interrupt it. At the boundary, FIFO ties and the
    // older replacement still win when the promotion allowance is spent.
    waiting = new Promise(resolve => { onWait = resolve; });
    const at = (frame: number, priority = false) => ({
      ...action, jobId: randomUUID(), candidateIds: [started.setId],
      continuous: { startFrame: frame, endFrame: frame, ...(priority && { priorityFrames: [frame] }) },
    });
    const blocker = at(1), oldest = at(2), next = at(3), replacement = at(4);
    await run('rehearsal', { session, action: blocker });
    const thirdLease = await waiting;
    // More than a full receipt budget can join and leave the same live take.
    for (let i = 0; i < 13; i++) {
      const jobId = randomUUID();
      expect((await run('rehearsal', { session, action: { ...blocker, jobId } })).data)
        .toMatchObject({ jobId, status: 'running' });
      expect((await run('job.cancel', { jobId })).data).toMatchObject({ status: 'cancelled', accepted: true });
      expect((await run('job.status', { jobId })).data).toMatchObject({ status: 'cancelled' });
    }
    expect(thirdLease.aborted).toBe(false);
    for (const request of [oldest, next]) {
      expect((await run('rehearsal', { session, action: request })).data).toMatchObject({ queued: true });
    }
    const observer = randomUUID();
    await run('rehearsal', { session, action: { ...oldest, jobId: observer } });
    const replace = { ...replacement, continuous: { ...replacement.continuous, replaceQueuedJobId: oldest.jobId } };
    await expect(run('rehearsal', { session, action: replace })).rejects.toThrow(/只能替代/);
    await run('job.cancel', { jobId: observer });
    expect((await run('rehearsal', { session, action: replace })).data)
      .toMatchObject({ replacesJobId: oldest.jobId, queued: true });
    expect((await run('job.status', { jobId: oldest.jobId })).data)
      .toMatchObject({ status: 'cancelled', replacedByJobId: replacement.jobId });
    const urgent = [5, 6, 7, 8].map(frame => at(frame, true));
    for (const request of urgent) {
      expect((await run('rehearsal', { session, action: request })).data).toMatchObject({ queued: true });
    }
    const cancelled = at(9, true);
    await run('rehearsal', { session, action: cancelled });
    expect((await run('job.cancel', { jobId: cancelled.jobId })).data).toMatchObject({ status: 'cancelled', accepted: true });
    expect(thirdLease.aborted).toBe(false);
    expect(captures).toHaveLength(4);

    const done = Promise.all([blocker, replacement, next, ...urgent].map(({ jobId }) => observation.whenSettled(jobId)));
    unblock();
    await done;
    expect(captures.slice(4)).toEqual([1, 5, 6, 7, 4, 8, 3].map(frame => frameTimeMs(frame, project.fps)));
    // A background context already owns its first native turn. Admit target
    // intents via the GUI and Agent while it is blocked; only the newest
    // exclusive queued target should capture, before the old full tail.
    held = true;
    waiting = new Promise(resolve => { onWait = resolve; });
    const context = { ...action, jobId: randomUUID(), candidateIds: [started.setId],
      continuous: { startFrame: 20, endFrame: 24, priorityFrames: [20] } };
    const target = (frame: number) => ({ ...action, jobId: randomUUID(), candidateIds: [started.setId],
      continuous: { startFrame: 21, endFrame: 24, priorityFrames: [frame], previewInitialPlayback: 'target' as const } });
    await run('rehearsal', { session, action: context });
    const backgroundLease = await waiting;
    const oldTarget = target(21), latestTarget = target(23);
    expect(await submit(event, { name: 'rehearsal', session, action: oldTarget }))
      .toEqual({ ok: true, data: { admitted: true, queued: true } });
    expect(await submit(event, { name: 'rehearsal', session, action: { ...latestTarget,
      continuous: { ...latestTarget.continuous, replaceQueuedJobId: oldTarget.jobId } } }))
      .toEqual({ ok: true, data: { admitted: true, queued: true } });
    expect(backgroundLease.aborted).toBe(false);
    const beforeLatest = captures.length;
    unblock();
    await Promise.all([observation.whenSettled(context.jobId), observation.whenSettled(latestTarget.jobId)]);
    expect(captures.slice(beforeLatest, beforeLatest + 2)).toEqual([20, 23].map(frame => frameTimeMs(frame, project.fps)));
    expect((await run('job.status', { jobId: oldTarget.jobId })).data.status).toBe('cancelled');
    expect((await run('job.status', { jobId: context.jobId })).data.status).toBe('completed');
    expect((await run('job.status', { jobId: latestTarget.jobId })).data.status).toBe('completed');

    // A second consumer retains the original queued target while this
    // editor replaces only its handle. Agent and GUI use the same ownership.
    held = true;
    waiting = new Promise(resolve => { onWait = resolve; });
    const sharedBlock = at(25), sharedOld = target(21), sharedOther = randomUUID(), sharedNew = target(24);
    await run('rehearsal', { session, action: sharedBlock });
    const sharedLease = await waiting;
    await run('rehearsal', { session, action: sharedOld });
    await run('rehearsal', { session, action: { ...sharedOld, jobId: sharedOther } });
    expect(await submit(event, { name: 'rehearsal', session, action: { ...sharedNew,
      continuous: { ...sharedNew.continuous, replaceQueuedJobId: sharedOld.jobId } } }))
      .toEqual({ ok: true, data: { admitted: true, queued: true } });
    expect((await run('job.status', { jobId: sharedOld.jobId })).data.status).toBe('cancelled');
    expect((await run('job.status', { jobId: sharedOther })).data).toMatchObject({ status: 'running', queued: true });
    expect(sharedLease.aborted).toBe(false);
    unblock();
    await Promise.all([observation.whenSettled(sharedBlock.jobId), observation.whenSettled(sharedOther), observation.whenSettled(sharedNew.jobId)]);
    expect((await run('job.status', { jobId: sharedOther })).data.status).toBe('completed');
    expect((await run('job.status', { jobId: sharedNew.jobId })).data.status).toBe('completed');

    // Both existing review services are returned through the same native
    // observation receipt and bounded Agent summary, with no new command.
    const review = { ...action, jobId: randomUUID(), continuous: { startFrame: 10, endFrame: 11, audit: {
      eyeOcclusion: { occluderLayerId: IDS.layerAsset, subjectLayerId: IDS.layerBg,
        eyeRegion: { x: 499, y: 609, width: 2, height: 2 }, ignoredFrames: [10] },
      gripSlip: { referenceId: started.setId, handPoint: { layerId: IDS.layerBg, partId: IDS.layerBg + ':whole-image', x: 0.5, y: 0.5 },
        propPoint: { layerId: IDS.layerAsset, partId: IDS.layerAsset + ':whole-image', x: 0.5, y: 0.5 },
        gripStartFrame: 10, releaseFrame: 11, intentionalOffsetFrames: [10] },
    } } };
    await run('rehearsal', { session, action: review });
    await observation.whenSettled(review.jobId);
    const reviewed = (await run('job.status', { jobId: review.jobId })).data;
    expect(reviewed.candidates[0].audit.performanceReview.eye).toMatchObject({
      evidence: 'geometric-suspicion', firstFrame: 10, lastFrame: 11, checkedRanges: [{ firstFrame: 10, lastFrame: 11 }], unverifiedRanges: [],
      peakPictureFrames: [{ frame: 11, timeMs: frameTimeMs(11, project.fps) }, { frame: 10, timeMs: frameTimeMs(10, project.fps) }],
    });
    expect(reviewed.candidates[1].audit.performanceReview.grip).toMatchObject({
      evidence: 'stage-world-grip-offset', status: 'slip-detected', peak: { frame: 10, addedSlipPx: 20 },
      verifiableRanges: [{ firstFrame: 10, lastFrame: 10 }], input: { intentionalOffsetFrames: [10], releaseFrame: 11 },
    });
    const summarized = (await run('rehearsal.frame.summary', { session, expectedRevision: revision, shotId: IDS.shot,
      jobId: review.jobId, budget: { level: 'custom', maxImages: 1 } })).data;
    expect(summarized.auditEvidence.candidates[1].performanceReview).toEqual(reviewed.candidates[1].audit.performanceReview);
    const visualSummary = (await run('rehearsal.frame.summary', { session, expectedRevision: revision, shotId: IDS.shot,
      jobId: review.jobId, budget: { level: 'custom', maxImages: 4 } })).data;
    expect(visualSummary.groups).toEqual(expect.arrayContaining([10, 11].map(frameIndex => expect.objectContaining({
      frameIndex, completeGroup: true, references: expect.arrayContaining(reviewed.candidates.map((candidate: { id: string; version: number }) =>
        expect.objectContaining({ candidateId: candidate.id, candidateVersion: candidate.version,
          read: expect.objectContaining({ jobId: review.jobId, shotId: IDS.shot, frameIndex, candidateId: candidate.id }) }))) }))));
    // Existing GUI verified dual-image read is allowed only at the nominated
    // audited peak and neighbors, even if no explicit priority was requested.
    expect(await observation.readPriorityFrame(review.jobId, root, session, revision, 10)).toMatchObject({
      ok: true, data: { jobId: review.jobId, frameIndex: 10, rows: expect.arrayContaining(reviewed.candidates.map((candidate: { id: string; version: number }) =>
        expect.objectContaining({ id: candidate.id, version: candidate.version, pngBase64: Buffer.from(png).toString('base64') }))) },
    });
    expect(await observation.readPriorityFrame(review.jobId, root, session, revision, 9)).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    for (const group of visualSummary.groups) for (const reference of group.references) {
      const args = { jobId: reference.read.jobId, shotId: reference.read.shotId, candidateId: reference.read.candidateId, frameIndex: reference.read.frameIndex };
      const read = (await run('rehearsal.frame.read', { ...args, session, expectedRevision: revision })).data;
      expect(read).toMatchObject({ jobId: review.jobId, candidateId: reference.candidateId, frameIndex: group.frameIndex,
        shotTimeMs: frameTimeMs(group.frameIndex, project.fps), mimeType: 'image/png' });
      expect(Buffer.from(read.chunkBase64, 'base64')).toEqual(Buffer.from(png));
    }

    const noMark = { ...review, jobId: randomUUID(), continuous: { startFrame: 10, endFrame: 12,
      audit: { gripSlip: { ...review.continuous.audit.gripSlip,
        propPoint: { layerId: IDS.layerAsset, markId: randomUUID() }, gripStartFrame: 11, releaseFrame: 13,
        intentionalOffsetFrames: [] } } } };
    await run('rehearsal', { session, action: noMark });
    await observation.whenSettled(noMark.jobId);
    const unknown = (await run('job.status', { jobId: noMark.jobId })).data;
    expect(unknown.candidates[1].audit.performanceReview.grip).toMatchObject({
      status: 'unverifiable', unverifiableRanges: [{ firstFrame: 11, lastFrame: 12 }],
    });
    expect(await observation.readPriorityFrame(noMark.jobId, root, session, revision, 11)).toMatchObject({
      ok: true, data: { frameIndex: 11, rows: unknown.candidates.map(({ id, version }: { id: string; version: number }) =>
        ({ id, version, pngBase64: Buffer.from(png).toString('base64') })) },
    });
    expect(await observation.readPriorityFrame(noMark.jobId, root, session, revision, 12)).toMatchObject({ ok: false, code: 'NOT_FOUND' });

    await expect(run('rehearsal', { session, action: { ...review, jobId: randomUUID(),
      continuous: { ...review.continuous, endFrame: 9 } } })).rejects.toThrow();
    expect(editorProjectStore.getSnapshot()).toBe(before);
  } finally {
    observation.cancelActiveCapture();
    close();
    editorProjectStore.clear();
    await rm(dir, { recursive: true, force: true });
  }
}, 15000);
