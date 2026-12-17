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
import { FileSystemService } from '../../src/main/services/FileSystemService';
import { decodeRgbaPng, encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import type { ExportLoadFormalRequest } from '../../src/shared/export-types';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';
import { buildProject, IDS } from '../unit/domain/testProject';

it('takes aligned formal PNG samples for five candidates, reuses frozen source bytes and leaves the editor untouched', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-rehearsal-observe-'));
  const root = path.join(dir, 'story.pandastage');
  const assetFile = path.join(root, 'assets/prop.png');
  const png = encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16).fill(255) });
  const source = buildProject();
  const project = ProjectSchema.parse({
    ...source,
    characters: [{ ...source.characters[0], baseAssetId: IDS.assetBg,
      expressions: [{ ...source.characters[0]!.expressions?.[0], assetId: IDS.assetBg }] }],
    assets: [{ ...source.assets[0], relativePath: 'assets/prop.png',
      width: 2, height: 2, sha256: createHash('sha256').update(png).digest('hex') }],
    shots: [{ ...source.shots[0], backgroundLayerId: null, layers: [{ ...source.shots[0]!.layers[2], depth: 0 }] }],
  });
  await mkdir(path.dirname(assetFile), { recursive: true });
  await writeFile(assetFile, png);
  editorProjectStore.open(root, project);
  const before = editorProjectStore.getSnapshot()!;
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const senderFrame = { routingId: 4 };
  const sender = { id: 11, mainFrame: senderFrame, isLoadingMainFrame: () => false, send: (_channel: string, raw: unknown) => {
    const request = DesktopAutomationRendererRequestSchema.parse(raw);
    const result = executeDesktopAutomation(request, () => false);
    if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
      hasProject: true, dirty: false, paused: false, busy: false,
      navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true,
    };
    ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
  } };
  let loaded: ExportLoadFormalRequest;
  const loads: ExportLoadFormalRequest[] = [];
  const renderer: FrameRenderer = {
    loadProbe: async () => { throw new Error('The observation must use the formal renderer.'); },
    loadFormal: async request => {
      loaded = request;
      loads.push(request);
      expect(request.media).toHaveLength(1);
      expect(Buffer.from(request.media[0]!.bytes)).toEqual(Buffer.from(png));
      if (loads.length === 1) await unlink(assetFile);
      return { jobId: request.jobId, acknowledged: true };
    },
    renderFrame: async request => {
      // The adapter projects the formal evaluated candidate into a visible
      // pixel. The rest of the dispatch, freeze, staging and publish is real.
      const draft = ProjectSchema.parse(loaded.project);
      const row = evaluateExportShotAtTime(draft, draft.shots[0]!, request.shotLocalTimeMs!);
      const x = row.layers[0]!.x;
      const frame = new Uint8Array([x % 255, request.frameIndex, 0, 255, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
      return { ...request, width: 2, height: 2, pngBytes: Uint8Array.from(encodeRgbaPng({ width: 2, height: 2, data: frame })) };
    },
    cancelJob: () => true,
  };
  const observation = createDesktopFrameObservationJobs(new ExportService(renderer, new FileSystemService(dir)), candidateRoot => {
    const current = editorProjectStore.getSnapshot();
    return current && candidateRoot === root ? { ...current, openInstanceId: editorProjectStore.getProjectInstanceId() } : null;
  }, dir);
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, cliFile: 'panda-live.cjs', userData: dir, appVersion: 'test',
    frameObservation: observation, getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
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
    const accepted = (await run('rehearsal', { session, action })).data;
    expect(accepted).toMatchObject({ jobId, status: 'running', kind: 'rehearsal-observation' });
    expect(accepted.candidates.map((candidate: { id: string }) => candidate.id)).toEqual(candidateIds);
    expect(accepted).not.toHaveProperty('variants');
    await observation.whenSettled(jobId);
    const completed = (await run('job.status', { jobId })).data;
    expect(completed).toMatchObject({ status: 'completed', completedCandidates: 5, reusedFrozenImageReads: 4 });
    expect(loads).toHaveLength(5);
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
    const afterId = randomUUID();
    const confirmation = (await run('rehearsal', { session, action: { kind: 'confirm', setId: started.setId,
      candidateId: candidateIds[1], expectedRevision: revision, directorNote: '落地',
      observeAfter: { jobId: afterId, shotId: IDS.shot, samples: { kind: 'frames', frameIndexes: [18] }, delivery: 'geometry' },
    } })).data;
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
});
