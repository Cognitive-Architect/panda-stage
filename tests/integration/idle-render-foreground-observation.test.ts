import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow, IpcMain } from 'electron';
import { expect, it, vi } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { createDesktopFrameObservationJobs } from '../../src/main/ipc/desktop-automation-frame-observation';
import { ExportPreparationService } from '../../src/main/services/ExportPreparationService';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { ExportService, type FrameRenderer } from '../../src/main/services/ExportService';
import { ExportVisualIntermediate } from '../../src/main/services/export-visual-intermediate';
import { FileSystemService } from '../../src/main/services/FileSystemService';
import { idleRenderer, IdleRenderService } from '../../src/main/services/IdleRenderService';
import { decodeRgbaPng, encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore, historyStore } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../src/shared/export-output-profile';
import type { ExportLoadFormalRequest } from '../../src/shared/export-types';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';
import { buildProject, IDS } from '../unit/domain/testProject';

it.each([1, 2])('observes a later edit without restarting idle work at pending capture %i', async heldCapture => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-idle-observe-'));
  const root = path.join(dir, 'story.pandastage');
  const asset = encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16).fill(255) });
  const base = buildProject();
  const layer = base.shots[0]!.layers[0]!;
  const laterId = randomUUID();
  const output = { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width: 2, height: 2, audio: false };
  const first = { ...base.shots[0]!, durationMs: 500, backgroundLayerId: null, dialogues: [], timelineEvents: [], audioClips: [],
    layers: [{ ...layer, x: 22, source: { kind: 'asset', assetId: IDS.assetBg }, shotMotion: {
      tracks: [{ target: { kind: 'layer', layerId: layer.id }, property: 'transform.offsetX',
        keys: [0, 458].map(timeMs => ({ timeMs, value: timeMs / 42, interpolationToNext: 'linear' })) }],
    } }] };
  const later = { ...first, id: laterId, layers: [{ ...first.layers[0]!, id: randomUUID(), x: 77, shotMotion: undefined }] };
  const project = ProjectSchema.parse({ ...base, characters: [], voiceProfiles: [],
    assets: [{ ...base.assets[0], relativePath: 'assets/prop.png', width: 2, height: 2,
      sha256: createHash('sha256').update(asset).digest('hex') }], shots: [first, later] });
  await mkdir(path.join(root, 'assets'), { recursive: true });
  await writeFile(path.join(root, 'assets', 'prop.png'), asset);
  editorProjectStore.open(root, project);
  const getSnapshot = (candidateRoot: string) => {
    const snapshot = editorProjectStore.getSnapshot();
    return candidateRoot === root && snapshot ? { ...snapshot, openInstanceId: editorProjectStore.getProjectInstanceId() } : null;
  };
  let loaded: ExportLoadFormalRequest;
  const loads: ExportLoadFormalRequest[] = [];
  const captured: { jobId: string; frame: number }[] = [];
  const cancelled: string[] = [];
  let entered!: () => void;
  let openGate!: () => void;
  const frameInFlight = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { openGate = resolve; });
  const renderer: FrameRenderer = {
    loadProbe: async () => { throw Error('expected formal renderer'); },
    loadFormal: async request => { loaded = request; loads.push(request); return { jobId: request.jobId, acknowledged: true }; },
    renderFrame: async request => {
      captured.push({ jobId: request.jobId, frame: request.frameIndex });
      if (captured.length === heldCapture) { entered(); await gate; }
      expect(loaded.jobId).toBe(request.jobId);
      const x = loaded.project.shots.find(shot => shot.id === request.shotId)?.layers[0]?.x;
      if (x === undefined) throw Error('missing frozen layer position');
      const png = encodeRgbaPng({ width: 2, height: 2,
        data: Uint8Array.from({ length: 16 }, (_, i) => [x, request.frameIndex, 0, 255][i % 4]!) });
      return { ...request, width: 2, height: 2, pngBytes: Uint8Array.from(png) };
    },
    cancelJob: id => { cancelled.push(id); return true; },
  };
  const fs = new FileSystemService(dir, { inspectWindowsVolume: async () => ({ driveType: 'Fixed', fileSystem: 'NTFS' }) });
  const background = new ExportService(renderer, fs, {
    encodePngSequence: async () => undefined,
    probeVideo: async () => { throw Error('idle must not publish'); },
  }, new ExportVisualIntermediate(path.join(dir, 'cache'), 'test-renderer'));
  const observer = new ExportService(renderer, fs);
  let requestingTurn!: () => void;
  const turnRequested = new Promise<void>(resolve => { requestingTurn = resolve; });
  // Main may still have the previous snapshot when an edit is followed immediately by observe.frames.
  let synchronized = getSnapshot(root);
  const observationSnapshot = (candidateRoot: string) => candidateRoot === root ? synchronized : null;
  const captureActivity = vi.fn();
  const observation = createDesktopFrameObservationJobs(observer, observationSnapshot, dir, () => !background.reservesFrameRenderer(), (signal, priority) => {
    requestingTurn();
    return background.acquireForegroundRenderer(signal, priority);
  }, undefined, undefined, undefined, undefined, captureActivity);
  const idle = new IdleRenderService(idleRenderer({ getCurrentProjectSnapshot: getSnapshot }, background), () => true, getSnapshot);
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const senderFrame = { routingId: 4 };
  const sender = { id: 11, mainFrame: senderFrame, isLoadingMainFrame: () => false, send: (_channel: string, raw: unknown) => {
    const request = DesktopAutomationRendererRequestSchema.parse(raw);
    if (request.captureProductionBaseline && request.command.name === 'query') synchronized = getSnapshot(root);
    const result = executeDesktopAutomation(request, () => false);
    if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
      hasProject: true, dirty: false, paused: false, busy: false, navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true,
    };
    ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
  } };
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, cliFile: 'panda-live.cjs', userData: dir, appVersion: 'test',
    frameObservation: observation, idleRenderer: idle, getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
  const jobId = randomUUID();
  try {
    const file = (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!;
    const run = await desktopAutomationSocket(path.join(dir, file));
    const { session, revision } = (await run('query', { target: { kind: 'project' } })).data;
    const dispatchIdle = (action: object, expectedRevision: number) => run('export.idle', { session, expectedRevision, action });
    expect((await dispatchIdle({ kind: 'schedule', scope: { kind: 'shot', shotId: first.id }, mode: 'full', output }, revision)).data)
      .toMatchObject({ phase: 'waiting' });
    await frameInFlight;
    const bgId = loads[0]!.jobId;
    // Drive the same provider and snapshot-change callback used by Main's autosave.
    editorProjectStore.updateProject({ ...project, shots: [project.shots[0]!, { ...project.shots[1]!,
      layers: [{ ...project.shots[1]!.layers[0]!, x: 143 }] }] });
    const edited = editorProjectStore.getSnapshot()!;
    idle.changed(root, project.id, editorProjectStore.getProjectInstanceId(), edited.revision);
    const accepted = await run('observe.frames', { session, expectedRevision: edited.revision, jobId, shotId: laterId,
      samples: { kind: 'times', timesMs: [0, 42] }, output: { width: 2, height: 2 } });
    expect(accepted.data).toMatchObject({ status: 'running' });
    await turnRequested;
    expect(captureActivity.mock.calls).toEqual([[true]]);
    openGate();
    await observation.whenSettled(jobId);
    await vi.waitFor(() => expect(captureActivity.mock.calls).toEqual([[true], [false]]));
    const observed = (await run('job.status', { jobId })).data;
    expect(observed).toMatchObject({ status: 'completed', revision: edited.revision });
    await expect(run('observe.frames', { session, expectedRevision: revision, jobId: randomUUID(), shotId: laterId,
      samples: { kind: 'times', timesMs: [0] } })).rejects.toMatchObject({ stdout: expect.stringContaining('REVISION_CONFLICT') });
    expect(decodeRgbaPng(await readFile(observed.frames[0].path)).data[0]).toBe(143);
    expect((await dispatchIdle({ kind: 'status' }, edited.revision)).data).toMatchObject({ revision: edited.revision, interruptions: 0 });
    const leaseOrder = loads.map(load => load.jobId);
    expect(leaseOrder[0]).toBe(bgId);
    expect(leaseOrder[1]).not.toBe(bgId);
    await vi.waitFor(() => expect(captured.filter(frame => frame.jobId === bgId)).toHaveLength(12));
    expect(loads.map(load => load.jobId)).toEqual([bgId, leaseOrder[1], bgId]);
    expect(loads[2]!.project.shots[1]!.layers[0]!.x).toBe(77);
    expect(captured.filter(frame => frame.jobId === bgId).map(row => row.frame)).toEqual(Array.from({ length: 12 }, (_, i) => i));
    expect(captured.findIndex(frame => frame.jobId === leaseOrder[1])).toBeLessThan(12);
    expect(cancelled).toEqual([]);
    await vi.waitFor(async () => expect((await dispatchIdle({ kind: 'status' }, edited.revision)).data.phase).toMatch(/^(ready|partial)$/u));
  } finally {
    openGate();
    idle.stop();
    observation.cancelActiveCapture();
    await background.interruptIdle();
    await observation.whenSettled(jobId);
    close();
    editorProjectStore.clear();
    await rm(dir, { recursive: true, force: true });
  }
}, 15_000);


it.each(['workbench-and-cli', 'immediate-second-lease', 'queued-still-sharing'] as const)(
  'gives a busy formal MP4 a safe resumed capture turn (%s)', async scenario => {
    const dir = await mkdtemp(path.join(tmpdir(), 'panda-formal-observe-'));
    const root = path.join(dir, 'story.pandastage');
    const width = 16, height = 16;
    const png = encodeRgbaPng({ width, height, data: new Uint8Array(width * height * 4).fill(255) });
    const base = buildProject();
    const original = base.shots[0]!;
    const layer = { ...original.layers[1]!, source: { kind: 'asset' as const, assetId: IDS.assetBg },
      shotMotion: { tracks: [{ target: { kind: 'layer' as const, layerId: original.layers[1]!.id },
        property: 'transform.offsetX' as const, keys: [0, 2958].map(timeMs => ({
          timeMs, value: timeMs / 42, interpolationToNext: 'linear' as const,
        })) }] } };
    const sharing = scenario === 'queued-still-sharing';
    const soundId = randomUUID();
    const wave = Buffer.alloc(44 + 24000 * 2);
    wave.write('RIFF'); wave.writeUInt32LE(wave.length - 8, 4); wave.write('WAVEfmt ', 8);
    wave.writeUInt32LE(16, 16); wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22);
    wave.writeUInt32LE(48000, 24); wave.writeUInt32LE(96000, 28); wave.writeUInt16LE(2, 32); wave.writeUInt16LE(16, 34);
    wave.write('data', 36); wave.writeUInt32LE(wave.length - 44, 40);
    for (let i = 0; i < 24000; i++) wave.writeInt16LE(Math.round(15000 * Math.sin(i * Math.PI / 4)), 44 + i * 2);
    const laterLayerId = randomUUID();
    const firstShot = { ...original, durationMs: 3000, backgroundLayerId: null, dialogues: [], timelineEvents: [], audioClips: [], layers: [layer] };
    const project = ProjectSchema.parse({ ...base, characters: [], voiceProfiles: [],
      assets: [{ ...base.assets[0]!, relativePath: 'assets/prop.png', width, height,
        sha256: createHash('sha256').update(png).digest('hex') }, ...(sharing ? [{
          id: soundId, kind: 'audio', name: 'synthetic test signal', relativePath: 'assets/signal.wav', mimeType: 'audio/wav',
          durationMs: 500, sha256: createHash('sha256').update(wave).digest('hex'), metadata: { status: 'ready', warnings: [] },
        }] : [])],
      shots: [firstShot, ...(sharing ? [{ ...firstShot, id: randomUUID(), durationMs: 500,
        layers: [{ ...layer, id: laterLayerId, shotMotion: { tracks: [{
          target: { kind: 'layer', layerId: laterLayerId }, property: 'transform.offsetX',
          keys: [0, 458].map(timeMs => ({ timeMs, value: timeMs / 42, interpolationToNext: 'linear' })),
        }] } }],
        audioClips: [{ id: randomUUID(), name: 'signal', role: 'sfx', assetId: soundId,
          startMs: 0, endMs: 500, offsetMs: 0, volume: 1 }],
      }] : [])] });
    await mkdir(path.join(root, 'assets'), { recursive: true });
    await writeFile(path.join(root, 'assets', 'prop.png'), png);
    if (sharing) await writeFile(path.join(root, 'assets', 'signal.wav'), wave);
    editorProjectStore.open(root, project);
    const getSnapshot = (candidateRoot: string) => {
      const snapshot = editorProjectStore.getSnapshot();
      return candidateRoot === root && snapshot ? { ...snapshot, openInstanceId: editorProjectStore.getProjectInstanceId() } : null;
    };
    const preparation = new ExportPreparationService({ getCurrentProjectSnapshot: getSnapshot });
    const ffmpegPath = process.env.PANDA_STAGE_FFMPEG_PATH ?? (process.platform === 'win32'
      ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe') : 'ffmpeg');
    const ffmpeg = new FFmpegAdapter({
      ffmpegPath,
      ffprobePath: process.env.PANDA_STAGE_FFPROBE_PATH ?? (process.platform === 'win32'
        ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe') : 'ffprobe'),
    });
    let loaded: ExportLoadFormalRequest | undefined;
    let inFlight = false;
    const loadedIds: string[] = [];
    const captures: { jobId: string; frame: number }[] = [];
    const captureTimes: { jobId: string; time: number }[] = [];
    let entered!: () => void, openGate!: () => void;
    const frameInFlight = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { openGate = resolve; });
    // Controlled image renderer, but the real ExportService lease, frozen
    // preparation, PNG delivery and FFmpeg movie are used by both clients.
    const renderer: FrameRenderer = {
      loadProbe: async () => { throw Error('expected formal renderer'); },
      loadFormal: async request => {
        expect(inFlight).toBe(false);
        loaded = request; loadedIds.push(request.jobId);
        return { jobId: request.jobId, acknowledged: true };
      },
      releaseJob: id => { expect(inFlight).toBe(false); if (loaded?.jobId === id) loaded = undefined; },
      renderFrame: async request => {
        expect(inFlight).toBe(false);
        inFlight = true;
        try {
          expect(loaded?.jobId).toBe(request.jobId);
          captures.push({ jobId: request.jobId, frame: request.frameIndex });
          captureTimes.push({ jobId: request.jobId, time: request.shotLocalTimeMs ?? request.timeMs });
          if (captures.length === 1) { entered(); await gate; }
          if (sharing) await new Promise(resolve => setTimeout(resolve, 4));
          const rgba = Uint8Array.from({ length: width * height * 4 }, (_, i) =>
            [request.frameIndex % 255, 40, 80, 255][i % 4]!);
          return { ...request, width, height, pngBytes: Uint8Array.from(encodeRgbaPng({ width, height, data: rgba })) };
        } finally { inFlight = false; }
      },
      cancelJob: () => true,
    };
    const fs = new FileSystemService(dir, { inspectWindowsVolume: async () => ({ driveType: 'Fixed', fileSystem: 'NTFS' }) });
    const background = new ExportService(renderer, fs, ffmpeg);
    const observer = new ExportService(renderer, fs);
    let requestedTurn!: () => void;
    const turnRequested = new Promise<void>(resolve => { requestedTurn = resolve; });
    const requestedPriorities: string[] = [];
    const observation = createDesktopFrameObservationJobs(observer, getSnapshot, dir, () => !background.reservesFrameRenderer(),
      (signal, priority) => {
        requestedPriorities.push(priority);
        requestedTurn();
        return background.acquireForegroundRenderer(signal, priority);
      }, undefined, undefined, () => sharing ? 'test-stable-epoch' : undefined);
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
    const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, cliFile: 'panda-live.cjs', userData: dir,
      appVersion: 'test', frameObservation: observation, getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
    let handle: ReturnType<ExportService['startFormalExport']> | undefined;
    let releaseTurn: (() => void) | undefined;
    const observationIds: string[] = [];
    try {
      const snap = getSnapshot(root)!;
      const context = { projectRoot: root, projectId: project.id, openInstanceId: snap.openInstanceId! };
      const chosen = await preparation.selectOutput({ ...context, projectName: project.name }, path.join(dir, 'formal.mp4'));
      if (chosen.status !== 'selected') throw Error(JSON.stringify(chosen));
      const prepared = await preparation.prepare({ ...context, selectionId: chosen.selectionId, attemptId: randomUUID(),
        project, revision: snap.revision, dirty: snap.dirty, cameraMode: 'static',
        output: { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width, height, audio: sharing },
      });
      if (prepared.status !== 'PREPARATION_READY') throw Error(JSON.stringify(prepared));
      const snapshotId = prepared.candidate.snapshotId;
      handle = background.startFormalExport(await preparation.acquireCandidateForExport(snapshotId),
        () => preparation.assertOutputTargetUnchanged(snapshotId));
      const nativeJobId = handle.jobId;
      await frameInFlight;
      expect(background.reservesFrameRenderer()).toBe(true);

      if (scenario === 'immediate-second-lease') {
        const first = background.acquireForegroundRenderer(new AbortController().signal);
        openGate();
        releaseTurn = await first;
        const firstShare = captures.length;
        releaseTurn(); releaseTurn = undefined;
        // Reacquire synchronously before the suspended export's continuation
        // executes. It must take at least one more real frame before granting.
        releaseTurn = await background.acquireForegroundRenderer(new AbortController().signal);
        expect(captures.length).toBeGreaterThan(firstShare);
        releaseTurn(); releaseTurn = undefined;
      } else {
        const descriptor = (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!;
        const run = await desktopAutomationSocket(path.join(dir, descriptor));
        const { session, revision } = (await run('query', { target: { kind: 'project' } })).data;
        const submit = ipc.handle.mock.calls.find(([channel]) => channel === IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL)![1];
        const control = ipc.handle.mock.calls.find(([channel]) => channel === IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_OBSERVATION_CONTROL)![1];
        const event = { sender, senderFrame };
        const trial = (await run('rehearsal', { session, action: { kind: 'start', goal: '四版正式导出时跟拍',
          expectedRevision: revision, shotIds: [original.id], variants: [15, 30, 45].map(value => ({
            label: String(value), operations: [{ name: 'layer.keyframe', shotId: original.id, layerId: layer.id,
              edit: { kind: 'upsert', timeMs: 0, values: { 'transform.offsetX': value } } }],
          })),
        } })).data;
        const candidates = [trial.setId, ...trial.candidates.map((row: { id: string }) => row.id)];
        const rehearsalId = randomUUID(), pixelsId = randomUUID(), geometryId = randomUUID(), stillId = randomUUID();
        const requestedId = randomUUID();
        observationIds.push(rehearsalId, pixelsId, geometryId, stillId, requestedId);
        const action = { kind: 'observe', setId: trial.setId, shotId: original.id, candidateIds: candidates, expectedRevision: revision,
          jobId: rehearsalId, continuous: { startFrame: 10, endFrame: 11, priorityFrames: [10] }, output: { width, height } };
        expect(await submit(event, { name: 'rehearsal', session, action })).toEqual({ ok: true, data: { admitted: true } });
        await turnRequested;
        const cliBatch = (await run('job.status', { jobId: rehearsalId })).data;
        const guiBatch = await control(event, { jobId: rehearsalId, session, expectedRevision: revision, operation: 'status' });
        expect(cliBatch).toMatchObject({ status: 'running', queued: true, waitingForRenderer: true,
          completedCandidates: 0, priorityFramesReady: false });
        expect(guiBatch).toMatchObject({ ok: true, data: { jobId: rehearsalId, status: 'running', queued: true, completedCandidates: 0 } });
        const ordinary = { session, expectedRevision: revision, shotId: original.id, samples: { kind: 'times', timesMs: [0, 42] } };
        expect((await run('observe.frames', { ...ordinary, jobId: pixelsId, output: { width, height } })).data)
          .toMatchObject({ jobId: pixelsId, status: 'running', phase: 'queued', waitingForRenderer: true });
        expect((await run('observe.frames', { ...ordinary, jobId: stillId, samples: { kind: 'times', timesMs: [125] }, output: { width, height } })).data)
          .toMatchObject({ jobId: stillId, status: 'running', phase: 'queued' });
        expect((await run('observe.frames', { ...ordinary, jobId: requestedId,
          samples: { kind: 'frames', frameIndexes: [6, 7, 8] }, output: { width, height } })).data)
          .toMatchObject({ jobId: requestedId, status: 'running', phase: 'queued' });
        const joiners = sharing ? [randomUUID(), randomUUID(), randomUUID()] : [];
        const abandoned = sharing ? [randomUUID(), randomUUID()] : [];
        if (sharing) {
          observationIds.push(...joiners, ...abandoned);
          for (const jobId of abandoned) {
            expect((await run('observe.frames', { ...ordinary, jobId,
              samples: { kind: 'times', timesMs: [208] }, output: { width, height } })).data)
              .toMatchObject({ jobId, status: 'running', phase: 'queued' });
          }
          for (const jobId of abandoned) expect((await run('job.cancel', { jobId })).data)
            .toMatchObject({ status: 'cancelled', accepted: true });
          await Promise.all(abandoned.map(id => observation.whenSettled(id)));

          for (const [index, jobId] of joiners.entries()) {
            expect((await run('observe.frames', { ...ordinary, jobId,
              samples: { kind: 'times', timesMs: [index === 2 ? 166 : 125] }, output: { width, height } })).data)
              .toMatchObject({ jobId, status: 'running', phase: 'queued' });
          }
          expect((await run('job.cancel', { jobId: stillId })).data).toMatchObject({ accepted: true, status: 'cancelled' });
        }
        expect((await run('observe.frames', { ...ordinary, jobId: geometryId, delivery: 'geometry' })).data)
          .toMatchObject({ jobId: geometryId, status: 'completed', delivery: 'geometry' });
        expect(captures).toEqual([{ jobId: nativeJobId, frame: 0 }]);
        await expect(run('observe.frames', { ...ordinary, jobId: randomUUID(), samples: { kind: 'times', timesMs: [3000] } }))
          .rejects.toMatchObject({ stdout: expect.stringContaining('INVALID_REQUEST') });
        await expect(run('observe.frames', { ...ordinary, session: { ...session, instanceId: session.instanceId + 1 }, jobId: randomUUID() }))
          .rejects.toMatchObject({ stdout: expect.stringMatching(/STALE_SESSION|REVISION_CONFLICT/) });
        openGate();
        await Promise.all([rehearsalId, pixelsId, stillId, requestedId, ...joiners].map(id => observation.whenSettled(id)));
        const done = (await run('job.status', { jobId: rehearsalId })).data;
        expect(done).toMatchObject({ status: 'completed', completedCandidates: 4, priorityFramesReady: true });
        expect(done).not.toHaveProperty('queued');
        expect(await control(event, { jobId: rehearsalId, session, expectedRevision: revision, operation: 'status' }))
          .toMatchObject({ ok: true, data: { completedCandidates: 4, status: 'completed', priorityFramesReady: true } });
        expect((await run('job.status', { jobId: pixelsId })).data).toMatchObject({ status: 'completed', completedFrames: 2 });
        if (sharing) {
          expect((await run('job.status', { jobId: stillId })).data).toMatchObject({ status: 'cancelled' });
          const receipts = await Promise.all(joiners.map(async jobId => (await run('job.status', { jobId })).data));
          for (const receipt of receipts) expect(receipt).toMatchObject({ status: 'completed', completedFrames: 1 });
          expect(captureTimes.filter(row => row.jobId !== nativeJobId && row.time === 125)).toHaveLength(1);
          expect(captureTimes.filter(row => row.jobId !== nativeJobId && row.time === 166)).toHaveLength(1);
          expect(captureTimes.filter(row => row.jobId !== nativeJobId && row.time === 208)).toHaveLength(0);
        } else {
          expect((await run('job.status', { jobId: stillId })).data).toMatchObject({ status: 'completed', completedFrames: 1 });
        }
        expect((await run('job.status', { jobId: requestedId })).data).toMatchObject({ status: 'completed', completedFrames: 3 });
        expect(captures.filter(row => row.jobId !== nativeJobId)).toHaveLength(sharing ? 15 : 14);
        const observationTimes = captureTimes.filter(row => row.jobId !== nativeJobId).map(row => row.time);
        // Four explicitly requested key frames first, then one urgent CLI
        // still before the remaining native lanes; old batch resumes intact.
        expect(observationTimes.indexOf(125)).toBe(4);
        expect(observationTimes.indexOf(250)).toBeLessThan(observationTimes.indexOf(0));
        expect(requestedPriorities.slice(0, 5)).toEqual(['key-frame', 'key-frame', 'key-frame', 'key-frame', 'agent-awaited']);
        const remainingTurns = requestedPriorities.slice(5);
        expect(remainingTurns.filter(priority => priority !== 'agent-awaited'))
          .toEqual(['continuous', 'continuous', 'continuous', 'continuous', 'batch-analysis']);
        expect(remainingTurns.filter(priority => priority === 'agent-awaited')).toHaveLength(sharing ? 2 : 1);
        if (sharing) {
          // The second urgent landing is served before all continuous work
          // completes, while the long export still receives actual frames.
          expect(remainingTurns.indexOf('agent-awaited')).toBeLessThan(4);
          const firstStill = captureTimes.findIndex(row => row.jobId !== nativeJobId && row.time === 125);
          const secondStill = captureTimes.findIndex(row => row.jobId !== nativeJobId && row.time === 166);
          expect(captureTimes.slice(firstStill + 1, secondStill).some(row => row.jobId === nativeJobId)).toBe(true);
        }
        expect(loadedIds[0]).toBe(nativeJobId);
        expect(loadedIds[1]).not.toBe(nativeJobId);
        expect(loadedIds.slice(2)).toContain(nativeJobId);
      }
      const result = await handle.completion;
      expect(result.probe).toMatchObject({ frameCount: sharing ? 84 : 72, width, height, hasAudio: sharing });
      expect(captures.filter(row => row.jobId === nativeJobId).map(row => row.frame))
        .toEqual(Array.from({ length: sharing ? 84 : 72 }, (_, i) => i));
      if (sharing) {
        // Check actual muxed audio, not merely that an audio stream exists.
        const audio = execFileSync(ffmpegPath, ['-v', 'error', '-i', path.join(dir, 'formal.mp4'),
          '-vn', '-ac', '1', '-ar', '48000', '-f', 's16le', '-']);
        const peak = (start: number, end: number) => {
          let value = 0;
          for (let i = start * 48; i < end * 48; i++) value = Math.max(value, Math.abs(audio.readInt16LE(i * 2)));
          return value;
        };
        expect(peak(100, 2800)).toBeLessThan(100);
        expect(peak(3100, 3400)).toBeGreaterThan(1000);
      }
      await preparation.finalizeCandidateExport(snapshotId);
    } finally {
      openGate(); releaseTurn?.();
      observation.cancelActiveCapture();
      if (handle) {
        background.cancelJob(handle.jobId);
        await handle.completion.catch(() => undefined);
      }
      await Promise.all(observationIds.map(id => observation.whenSettled(id)));
      close(); editorProjectStore.clear(); await preparation.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  }, 45_000);

it('prepares only the stable native shot on the original clock while another shot waits for recording', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-idle-waiting-voice-'));
  const root = path.join(dir, 'story.pandastage');
  const asset = encodeRgbaPng({ width: 2, height: 2, data: Uint8Array.from({ length: 16 }, (_, i) => i % 4 === 3 ? 255 : 23) });
  const base = buildProject(), first = base.shots[0]!;
  const stableId = randomUUID(), stableLayerId = randomUUID();
  const project = ProjectSchema.parse({ ...base, assets: base.assets.map(row => ({
    ...row, relativePath: 'assets/' + row.id + '.png', width: 2, height: 2,
    sha256: createHash('sha256').update(asset).digest('hex'),
  })), shots: [
    { ...first, durationMs: 550, dialogues: [{ id: randomUUID(), characterId: IDS.character, voiceProfileId: IDS.voiceProfile,
      subtitleStyleId: IDS.subtitle, speakerLayerId: IDS.layerChar, startMs: 0, endMs: 550, text: '等录音', subtitleHidden: true }] },
    { ...first, id: stableId, durationMs: 500, backgroundLayerId: null,
      layers: [{ ...first.layers[0]!, id: stableLayerId, source: { kind: 'asset', assetId: IDS.assetBg },
        shotMotion: { tracks: [{ target: { kind: 'layer', layerId: stableLayerId }, property: 'transform.offsetX',
          keys: [0, 458].map(timeMs => ({ timeMs, value: timeMs / 42, interpolationToNext: 'linear' })) }] } }] },
  ] });
  await mkdir(path.join(root, 'assets'), { recursive: true });
  for (const row of project.assets) await writeFile(path.join(root, row.relativePath), asset);
  editorProjectStore.open(root, project);
  shotStore.select(first.id);
  editorProjectStore.updateProject({ ...project, shots: [project.shots[0]!, { ...project.shots[1]!,
    layers: [{ ...project.shots[1]!.layers[0]!, x: 43 }] }] });
  const editorBefore = editorProjectStore.getSnapshot()!;
  const historyBefore = historyStore.getSnapshot();
  const getSnapshot = (candidateRoot: string) => {
    const snapshot = editorProjectStore.getSnapshot();
    return snapshot && candidateRoot === root ? { ...snapshot, openInstanceId: editorProjectStore.getProjectInstanceId() } : null;
  };
  expect(editorBefore.dirty).toBe(true);
  const target = { root, projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()!, revision: editorBefore.revision };
  const captured: { shotId: string; frameIndex: number; shotLocalTimeMs: number }[] = [];
  let loaded: ExportLoadFormalRequest;
  const renderer: FrameRenderer = {
    loadProbe: async () => { throw Error('expected formal renderer'); },
    loadFormal: async request => { loaded = request; return { jobId: request.jobId, acknowledged: true }; },
    renderFrame: async request => {
      expect(loaded.jobId).toBe(request.jobId);
      expect(loaded.project.shots.find(shot => shot.id === stableId)?.layers[0]?.x).toBe(43);
      if (!request.shotId || request.shotLocalTimeMs === undefined) throw Error('expected native shot frame');
      captured.push({ shotId: request.shotId, frameIndex: request.frameIndex, shotLocalTimeMs: request.shotLocalTimeMs });
      return { ...request, width: 2, height: 2, pngBytes: Uint8Array.from(asset) };
    },
    cancelJob: () => true,
  };
  const background = new ExportService(renderer,
    new FileSystemService(dir, { inspectWindowsVolume: async () => ({ driveType: 'Fixed', fileSystem: 'NTFS' }) }), {
      encodePngSequence: async () => undefined,
      probeVideo: async () => { throw Error('idle must not publish'); },
    }, new ExportVisualIntermediate(path.join(dir, 'cache'), 'test-renderer'));
  const idle = new IdleRenderService(idleRenderer({ getCurrentProjectSnapshot: getSnapshot }, background), () => true, getSnapshot);
  try {
    idle.command(target, { kind: 'schedule', mode: 'full', scope: { kind: 'project' },
      output: { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width: 2, height: 2, audio: true } });
    await vi.waitFor(() => expect(idle.command(target, { kind: 'status' })).toMatchObject({
      phase: 'partial', waitingRecordingShots: 1, preparingScope: { kind: 'range', startMs: 625, endMs: 1050 },
      scope: { kind: 'project' }, totalFrames: 11,
    }), { timeout: 5000 });
    // The stable shot starts off-grid at 550 ms. Preheat from full-film F15
    // (625 ms), not from a differently phased 550 ms range grid.
    expect(captured).toEqual(Array.from({ length: 11 }, (_, frameIndex) => ({
      shotId: stableId, frameIndex, shotLocalTimeMs: Math.floor((15 + frameIndex) * 1000 / 24) - 550,
    })));
    expect(editorProjectStore.getSnapshot()).toBe(editorBefore);
    expect(historyStore.getSnapshot()).toEqual(historyBefore);
    expect(shotStore.getCurrentShotId()).toBe(first.id);
  } finally {
    idle.stop();
    await background.interruptIdle();
    editorProjectStore.clear();
    await rm(dir, { recursive: true, force: true });
  }
}, 15_000);

it.each(['cancel-formal-during-observation', 'cancel-observation-during-formal'] as const)(
  'isolates concurrent formal export and observation cancellation without deadlock or version mix-up (%s)',
  async scenario => {
    const dir = await mkdtemp(path.join(tmpdir(), 'panda-concurrent-cancel-'));
    const root = path.join(dir, 'story.pandastage');
    const width = 16, height = 16;
    const png = encodeRgbaPng({ width, height, data: new Uint8Array(width * height * 4).fill(255) });
    const base = buildProject();
    const original = base.shots[0]!;
    const layer = {
      ...original.layers[1]!,
      x: 40,
      source: { kind: 'asset' as const, assetId: IDS.assetBg },
      shotMotion: {
        tracks: [{
          target: { kind: 'layer' as const, layerId: original.layers[1]!.id },
          property: 'transform.offsetX' as const,
          keys: [0, 1458].map(timeMs => ({ timeMs, value: timeMs / 42, interpolationToNext: 'linear' as const })),
        }],
      },
    };
    const project = ProjectSchema.parse({
      ...base,
      characters: [],
      voiceProfiles: [],
      assets: [{
        ...base.assets[0]!,
        relativePath: 'assets/prop.png',
        width,
        height,
        sha256: createHash('sha256').update(png).digest('hex'),
      }],
      shots: [{
        ...original,
        durationMs: 1500,
        backgroundLayerId: null,
        dialogues: [],
        timelineEvents: [],
        audioClips: [],
        layers: [layer],
      }],
    });
    await mkdir(path.join(root, 'assets'), { recursive: true });
    await writeFile(path.join(root, 'assets', 'prop.png'), png);
    editorProjectStore.open(root, project);
    const getSnapshot = (candidateRoot: string) => {
      const snapshot = editorProjectStore.getSnapshot();
      return candidateRoot === root && snapshot
        ? { ...snapshot, openInstanceId: editorProjectStore.getProjectInstanceId() }
        : null;
    };
    const preparation = new ExportPreparationService({ getCurrentProjectSnapshot: getSnapshot });
    const ffmpegPath = process.env.PANDA_STAGE_FFMPEG_PATH ?? (process.platform === 'win32'
      ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe') : 'ffmpeg');
    const ffmpeg = new FFmpegAdapter({
      ffmpegPath,
      ffprobePath: process.env.PANDA_STAGE_FFPROBE_PATH ?? (process.platform === 'win32'
        ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe') : 'ffprobe'),
    });

    let loaded: ExportLoadFormalRequest | undefined;
    let inFlight = false;
    let formalJobId = '';
    const cancelledRendererIds: string[] = [];
    const formalCapturedFrames: number[] = [];
    let formalFrame1Entered!: () => void;
    let openFormalGate!: () => void;
    const formalFrame1 = new Promise<void>(resolve => { formalFrame1Entered = resolve; });
    const formalGate = new Promise<void>(resolve => { openFormalGate = resolve; });
    let obsFrameEntered!: () => void;
    let openObsGate!: () => void;
    const obsFrameInFlight = new Promise<void>(resolve => { obsFrameEntered = resolve; });
    const obsGate = new Promise<void>(resolve => { openObsGate = resolve; });

    const renderer: FrameRenderer = {
      loadProbe: async () => { throw Error('expected formal renderer'); },
      loadFormal: async request => {
        expect(inFlight).toBe(false);
        loaded = request;
        return { jobId: request.jobId, acknowledged: true };
      },
      releaseJob: id => {
        expect(inFlight).toBe(false);
        if (loaded?.jobId === id) loaded = undefined;
      },
      renderFrame: async request => {
        expect(inFlight).toBe(false);
        inFlight = true;
        try {
          expect(loaded?.jobId).toBe(request.jobId);
          if (request.jobId === formalJobId) {
            formalCapturedFrames.push(request.frameIndex);
            if (formalCapturedFrames.length === 1) {
              formalFrame1Entered();
              await formalGate;
            }
            const x = loaded!.project.shots[0]!.layers[0]!.x;
            const rgba = Uint8Array.from({ length: width * height * 4 }, (_, i) => [x, request.frameIndex % 255, 0, 255][i % 4]!);
            return { ...request, width, height, pngBytes: Uint8Array.from(encodeRgbaPng({ width, height, data: rgba })) };
          }
          obsFrameEntered();
          await obsGate;
          if (cancelledRendererIds.includes(request.jobId)) {
            throw new Error(`Export Job ${request.jobId}: hidden rendering cancelled.`);
          }
          const x = loaded!.project.shots[0]!.layers[0]!.x;
          const rgba = Uint8Array.from({ length: width * height * 4 }, (_, i) => [x, 99, 0, 255][i % 4]!);
          return { ...request, width, height, pngBytes: Uint8Array.from(encodeRgbaPng({ width, height, data: rgba })) };
        } finally {
          inFlight = false;
        }
      },
      cancelJob: id => {
        cancelledRendererIds.push(id);
        return true;
      },
    };

    const fs = new FileSystemService(dir, { inspectWindowsVolume: async () => ({ driveType: 'Fixed', fileSystem: 'NTFS' }) });
    const formalService = new ExportService(renderer, fs, ffmpeg);
    const observerService = new ExportService(renderer, fs);
    const observation = createDesktopFrameObservationJobs(
      observerService,
      getSnapshot,
      dir,
      () => !formalService.reservesFrameRenderer(),
      (signal, priority) => formalService.acquireForegroundRenderer(signal, priority),
    );
    const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
    const senderFrame = { routingId: 4 };
    const sender = {
      id: 11,
      mainFrame: senderFrame,
      isLoadingMainFrame: () => false,
      send: (_channel: string, raw: unknown) => {
        const request = DesktopAutomationRendererRequestSchema.parse(raw);
        const result = executeDesktopAutomation(request, () => false);
        if (result.ok && request.command.name === 'query') {
          result.data.desktopAvailability = {
            hasProject: true,
            dirty: false,
            paused: false,
            busy: false,
            navigationBlocked: false,
            lifecycleAvailable: true,
            visualAvailable: true,
          };
        }
        ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
      },
    };
    const close = await startDesktopAutomation({
      ipcMain: ipc as unknown as IpcMain,
      cliFile: 'panda-live.cjs',
      userData: dir,
      appVersion: 'test',
      frameObservation: observation,
      getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow,
    });

    const obsJobId = randomUUID();
    let handle: ReturnType<ExportService['startFormalExport']> | undefined;
    try {
      const snap = getSnapshot(root)!;
      const context = { projectRoot: root, projectId: project.id, openInstanceId: snap.openInstanceId! };
      const chosen = await preparation.selectOutput({ ...context, projectName: project.name }, path.join(dir, 'formal.mp4'));
      if (chosen.status !== 'selected') throw Error(JSON.stringify(chosen));
      const prepared = await preparation.prepare({
        ...context,
        selectionId: chosen.selectionId,
        attemptId: randomUUID(),
        project,
        revision: snap.revision,
        dirty: snap.dirty,
        cameraMode: 'static',
        output: { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width, height, audio: false },
      });
      if (prepared.status !== 'PREPARATION_READY') throw Error(JSON.stringify(prepared));
      const snapshotId = prepared.candidate.snapshotId;
      handle = formalService.startFormalExport(
        await preparation.acquireCandidateForExport(snapshotId),
        () => preparation.assertOutputTargetUnchanged(snapshotId),
      );
      formalJobId = handle.jobId;
      await formalFrame1;

      // Edit the live project AFTER formal export froze x=40 -> live revision now has x=188!
      editorProjectStore.updateProject({
        ...project,
        shots: [{
          ...project.shots[0]!,
          layers: [{ ...project.shots[0]!.layers[0]!, x: 188 }],
        }],
      });
      const edited = editorProjectStore.getSnapshot()!;

      const descriptor = (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!;
      const run = await desktopAutomationSocket(path.join(dir, descriptor));
      const { session } = (await run('query', { target: { kind: 'project' } })).data;
      const admitted = await run('observe.frames', {
        session,
        expectedRevision: edited.revision,
        jobId: obsJobId,
        shotId: project.shots[0]!.id,
        samples: { kind: 'times', timesMs: [0] },
        output: { width, height },
      });
      expect(admitted.data).toMatchObject({ status: 'running' });

      // Release formal export frame 1 so it hands off the renderer to observation.
      openFormalGate();
      await obsFrameInFlight;

      if (scenario === 'cancel-formal-during-observation') {
        // Cancel formal export while observation owns the renderer!
        expect(formalService.cancelJob(formalJobId)).toBe(true);
        // Must NOT cancel observation's renderer job!
        expect(cancelledRendererIds).toEqual([]);
        await expect(handle.completion).rejects.toThrow();
        expect(formalService.getJob(formalJobId)?.status).toBe('cancelled');

        // Observation must complete cleanly with the edited revision (x=188)!
        openObsGate();
        await observation.whenSettled(obsJobId);
        const obsStatus = (await run('job.status', { jobId: obsJobId })).data;
        expect(obsStatus).toMatchObject({ status: 'completed', revision: edited.revision, completedFrames: 1 });
        expect(decodeRgbaPng(await readFile(obsStatus.frames[0].path)).data[0]).toBe(188);
      } else {
        // Cancel observation while it owns the yielded foreground turn!
        const cancelResp = await run('job.cancel', { jobId: obsJobId });
        expect(cancelResp.data).toMatchObject({ accepted: true });
        openObsGate();
        await observation.whenSettled(obsJobId);
        expect((await run('job.status', { jobId: obsJobId })).data).toMatchObject({ status: 'cancelled' });

        // Formal export must resume and complete all 36 frozen frames (x=40) without version mix-up!
        const result = await handle.completion;
        expect(result.probe).toMatchObject({ frameCount: 36, width, height, hasAudio: false });
        expect(formalCapturedFrames).toEqual(Array.from({ length: 36 }, (_, i) => i));
        expect(cancelledRendererIds).not.toContain(formalJobId);
      }
      await preparation.finalizeCandidateExport(snapshotId);
    } finally {
      openFormalGate();
      openObsGate();
      observation.cancelActiveCapture();
      if (handle) {
        formalService.cancelJob(handle.jobId);
        await handle.completion.catch(() => undefined);
      }
      await observation.whenSettled(obsJobId);
      close();
      editorProjectStore.clear();
      await preparation.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  },
  30_000,
);
