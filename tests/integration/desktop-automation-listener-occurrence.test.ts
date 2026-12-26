import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow, IpcMain } from 'electron';
import { expect, it, vi } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { editorialClock } from '../../src/domain/selectors/editorialClock';
import { mapProjectTime } from '../../src/domain/selectors/projectTime';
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
import type { ExportLoadFormalRequest } from '../../src/shared/export-types';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';
import { buildProject, IDS } from '../unit/domain/testProject';

it.each([3000, 2000])('observes private whole-face reactions through Main and real audio mixing with source out at %i ms', async sourceOutMs => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-private-listener-'));
  const root = path.join(directory, 'story.pandastage');
  const source = buildProject(), original = source.shots[0]!;
  const sequenceId = randomUUID(), first = randomUUID(), second = randomUUID(), late = randomUUID(), clipId = randomUUID(), assetId = randomUUID();
  const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
  await mkdir(path.join(root, 'assets'), { recursive: true });
  const images = await Promise.all(source.assets.filter(asset => asset.kind === 'image').map(async (asset, i) => {
    const png = encodeRgbaPng({ width: 2, height: 2, data: Buffer.from([40 + i, 0, 0, 255, 40 + i, 0, 0, 255,
      40 + i, 0, 0, 255, 40 + i, 0, 0, 255]) });
    const relativePath = 'assets/' + asset.id + '.png';
    await writeFile(path.join(root, relativePath), png);
    return { ...asset, width: 2, height: 2, relativePath, sha256: hash(png) };
  }));
  const wave = Buffer.alloc(44 + 96_000);
  wave.write('RIFF'); wave.writeUInt32LE(wave.length - 8, 4); wave.write('WAVEfmt ', 8);
  wave.writeUInt32LE(16, 16); wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(48_000, 24); wave.writeUInt32LE(96_000, 28);
  wave.writeUInt16LE(2, 32); wave.writeUInt16LE(16, 34); wave.write('data', 36);
  wave.writeUInt32LE(wave.length - 44, 40);
  for (let i = 44; i < wave.length; i += 2) wave.writeInt16LE((i % 4 ? 1 : -1) * 6000, i);
  await writeFile(path.join(root, 'assets/hit.wav'), wave);
  const project = ProjectSchema.parse({ ...source, assets: [...images, { id: assetId, kind: 'audio', name: '撞门',
    relativePath: 'assets/hit.wav', mimeType: 'audio/wav', durationMs: 1000, sha256: hash(wave) }],
    shots: [{ ...original, layers: [...original.layers, { ...original.layers.find(row => row.id === IDS.layerChar)!, id: late, name: '狗蛋' }],
      audioClips: [{ id: clipId, role: 'sfx', assetId, name: '撞门', startMs: 400, endMs: 800, syncPointSourceMs: 100, offsetMs: 0, volume: 1 }],
      timelineEvents: [], dialogues: [] }],
    activeEditorialSequenceId: sequenceId, editorialSequences: [{ id: sequenceId, name: '重复出场', occurrences: [
      { id: first, shotId: original.id, sourceInMs: 0, sourceOutMs: 3000 },
      { id: second, shotId: original.id, sourceInMs: 0, sourceOutMs },
    ] }],
  });
  await writeFile(path.join(root, "project.json"), JSON.stringify(project));
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const senderFrame = { routingId: 4 };
  const sender = { id: 12, mainFrame: senderFrame, isLoadingMainFrame: () => false, send: (_channel: string, raw: unknown) => {
    const request = DesktopAutomationRendererRequestSchema.parse(raw);
    const result = executeDesktopAutomation(request, () => true);
    if (result.ok && request.command.name === 'query') result.data.desktopAvailability = { hasProject: true, dirty: false, paused: false, busy: false,
      navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true };
    ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
  } };
  let frozen: ExportLoadFormalRequest;
  const renderer: FrameRenderer = {
    loadProbe: async () => { throw Error('Expected formal capture'); },
    loadFormal: async request => { frozen = request; return { jobId: request.jobId, acknowledged: true }; },
    renderFrame: async request => {
      const mapped = mapProjectTime(frozen.project, request.timeMs);
      const evaluated = evaluateExportShotAtTime(frozen.project, mapped.shot!, mapped.shotLocalTimeMs);
      const face = (layerId: string) => evaluated.layers.find(layer => layer.id === layerId)?.currentExpressionId === IDS.expressionAngry ? 200 : 40;
      const data = new Uint8Array([face(IDS.layerChar), face(late), 0, 255, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
      return { ...request, width: 2, height: 2, pngBytes: Uint8Array.from(encodeRgbaPng({ width: 2, height: 2, data })) };
    },
    cancelJob: () => true,
  };
  const ff = new FFmpegAdapter({ ffmpegPath: process.env.PANDA_STAGE_FFMPEG_PATH ?? (process.platform === 'win32'
      ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe') : 'ffmpeg'),
    ffprobePath: process.env.PANDA_STAGE_FFPROBE_PATH ?? (process.platform === 'win32'
      ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe') : 'ffprobe') });
  const service = new ExportService(renderer, new FileSystemService(directory), ff);
  editorProjectStore.open(root, project);
  const before = editorProjectStore.getSnapshot()!;
  const observation = createDesktopFrameObservationJobs(service, candidateRoot => {
    const current = editorProjectStore.getSnapshot();
    return current && candidateRoot === root ? { ...current, openInstanceId: editorProjectStore.getProjectInstanceId() } : null;
  }, directory);
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, cliFile: 'panda-live.cjs',
    userData: directory, appVersion: 'test', frameObservation: observation,
    getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
  try {
    const sessionFile = (await readdir(directory)).find(name => name.startsWith('desktop-automation-'))!;
    const run = await desktopAutomationSocket(path.join(directory, sessionFile));
    const { session, revision } = (await run('query', { target: { kind: 'project' } })).data;
    const actor = { channel: 'expression', expressionId: IDS.expressionAngry, knowledge: 'heard', holdFrames: 4 };
    const declaration = { scope: { sequenceId, occurrenceId: second, takeId: null, sourceFps: 24, privateOccurrence: true },
      eventTrigger: { kind: 'sfx', clipId, anchor: 'sync-point' },
      members: [{ ...actor, listenerLayerId: IDS.layerChar, offsetFrames: 0 }, { ...actor, listenerLayerId: late, offsetFrames: 3 }] };
    const set = (await run('rehearsal', { session, action: { kind: 'start', goal: '第二出场换脸', expectedRevision: revision,
      shotIds: [original.id], variants: [{ label: '第二出场', operations: [{ name: 'shot.comic-cue', shotId: original.id, input: { listenerEnsemble: declaration } }] }] } })).data;
    const parent = set.candidates[1], base = set.candidates[0];
    const local = (await run('rehearsal', { session, action: { kind: 'comic-listener-local', setId: set.setId, expectedRevision: revision,
      candidateId: parent.id, candidateVersion: parent.version, listenerLayerId: late, channel: 'expression' } })).data.candidate;
    const jobId = randomUUID();
    const action = { kind: 'observe', setId: set.setId, shotId: original.id, expectedRevision: revision, jobId,
      candidateIds: [base.id, local.id], output: { width: 2, height: 2 },
      continuous: { editorialSequenceId: sequenceId, editorialOccurrenceId: second, startFrame: 80, endFrame: 92, priorityFrames: [87] } };
    await expect(run('rehearsal', { session, action: { ...action, jobId: randomUUID(), continuous: { ...action.continuous, editorialOccurrenceId: first } } })).rejects.toThrow();
    expect((await run('rehearsal', { session, action })).ok).toBe(true);
    await observation.whenSettled(jobId);
    const status = (await run('job.status', { jobId })).data;
    expect(status, status.candidates?.[1]?.error).toMatchObject({ status: 'completed', playbackAvailable: true, candidates: [{ completedFrames: 13 }, { completedFrames: 13 }] });
    const pixel = async (lane: { frames: { frameIndex: number; path: string }[] }) =>
      [...decodeRgbaPng(await readFile(lane.frames.find(frame => frame.frameIndex === 87)!.path)).data.slice(0, 2)];
    expect(await pixel(status.candidates[0])).toEqual([40, 40]);
    expect(await pixel(status.candidates[1])).toEqual([40, 200]);
    const wav0 = await readFile(status.candidates[0].audioPath);
    expect(wav0).toEqual(await readFile(status.candidates[1].audioPath));
    expect((await ff.probeAudioFile(status.candidates[0].audioPath)).durationSeconds).toBeCloseTo(13 / 24, 2);
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect((await run('rehearsal', { session, action: { kind: 'preview', setId: set.setId, candidateId: local.id,
      shotId: original.id, currentCandidate: { revision, version: local.version } } })).data.status).toBe('previewed');
    const confirm = { kind: 'confirm', setId: set.setId, candidateId: local.id, expectedRevision: revision };
    const receipt = (await run('rehearsal', { session, action: confirm })).data;
    expect(receipt).toMatchObject({ status: 'confirmed', changed: true, candidateId: local.id,
      comicListenerOccurrence: { scope: { occurrenceId: second }, takeId: local.comicListenerOccurrence.takeId } });
    const accepted = editorProjectStore.getSnapshot()!.project;
    expect(accepted.shots).toEqual(project.shots);
    expect(accepted.editorialSequences![0]!.occurrences[0]).toEqual(project.editorialSequences![0]!.occurrences[0]);
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(accepted)));
    expect(editorialClock(reopened).spans[1]!.shot.timelineEvents.filter(row => row.layerId === late)).toHaveLength(2);
    expect((await run('rehearsal', { session, action: { kind: 'compare', setId: set.setId, candidateIds: [local.id] } })).data)
      .toMatchObject({ status: 'occurrence-listener-accepted', currentPinMatches: true });
    await expect(run('rehearsal', { session, action: confirm })).rejects.toThrow();
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.editorialSequences).toEqual(project.editorialSequences);
  } finally { observation.cancelActiveCapture(); close(); editorProjectStore.clear(); await rm(directory, { recursive: true, force: true }); }
}, 30_000);
