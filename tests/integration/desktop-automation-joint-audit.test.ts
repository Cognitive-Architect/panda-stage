import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow, IpcMain } from 'electron';
import { expect, it, vi } from 'vitest';
import { ProjectSchema, frameTimeMs } from '../../src/domain';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { createDesktopFrameObservationJobs } from '../../src/main/ipc/desktop-automation-frame-observation';
import { ExportService, type FrameRenderer } from '../../src/main/services/ExportService';
import { FileSystemService } from '../../src/main/services/FileSystemService';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';
import { buildLegPairFixture, LEG_PAIR_BONE_IDS } from '../helpers/boneTreeFixtures';

it.each([
  { hold: false, from: 2, to: 3, distance: 18 },
  { hold: true, from: 1, to: 2, distance: 20 },
])('reports consecutive bone motion and retains the peak endpoints with an explicit first-frame hold: $hold', async ({ hold, from, to, distance }) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-joint-audit-'));
  const root = path.join(dir, 'joint.pandastage');
  const fixture = buildLegPairFixture();
  const { layerId, shotId } = fixture;
  const png = encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16).fill(255) });
  const assets = await Promise.all(fixture.project.assets.map(async asset => {
    if (asset.kind !== 'image') return asset;
    const relativePath = 'assets/' + path.basename(asset.relativePath);
    const file = path.join(root, relativePath);
    await mkdir(path.dirname(file), { recursive: true });
    const bytes = encodeRgbaPng({ width: asset.width, height: asset.height, data: new Uint8Array(asset.width * asset.height * 4).fill(255) });
    await writeFile(file, bytes);
    return { ...asset, relativePath, sha256: createHash('sha256').update(bytes).digest('hex') };
  }));
  const project = ProjectSchema.parse({ ...fixture.project, assets });
  await writeFile(path.join(root, 'project.json'), JSON.stringify(project));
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
  const renderer: FrameRenderer = {
    loadProbe: async () => { throw Error('Use formal export renderer'); },
    loadFormal: async request => ({ jobId: request.jobId, acknowledged: true }),
    renderFrame: async request => ({ ...request, width: 2, height: 2, pngBytes: Uint8Array.from(png) }),
    cancelJob: () => true,
  };
  const service = new ExportService(renderer, new FileSystemService(dir));
  const observation = createDesktopFrameObservationJobs(service, candidateRoot => {
    const current = editorProjectStore.getSnapshot();
    return current && candidateRoot === root ? { ...current, openInstanceId: editorProjectStore.getProjectInstanceId() } : null;
  }, dir);
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, cliFile: 'panda-live.cjs', userData: dir, appVersion: 'test',
    frameObservation: observation, getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
  try {
    const file = (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!;
    const run = await desktopAutomationSocket(path.join(dir, file));
    const { session, revision } = (await run('query', { target: { kind: 'project' } })).data;
    const move = (frame: number, offsetX: number) => ({ name: 'character.bone.keyframe', shotId, layerId, boneId: LEG_PAIR_BONE_IDS.pelvis,
      edit: { kind: 'upsert', timeMs: frameTimeMs(frame, project.fps), values: { 'transform.offsetX': offsetX } } });
    // Without an explicit hold, frame 1 is interpolated between zero and 20.
    const operations = [...(hold ? [move(1, 0)] : []), move(2, 20), move(3, 2)];
    const started = (await run('rehearsal', { session, action: { kind: 'start', goal: 'Compare the actual authored adjacent bone motion',
      expectedRevision: revision, shotIds: [shotId], variants: [{ label: 'Candidate', operations }] } })).data;
    const candidateId = started.candidates[0].id;
    const jointContinuity = [LEG_PAIR_BONE_IDS.leftFoot, LEG_PAIR_BONE_IDS.rightFoot].map(boneId => ({
      layerId, boneId, startFrame: 0, endFrame: 5, maxStepPx: 8,
    }));
    const jobId = randomUUID();
    await run('rehearsal', { session, action: { kind: 'observe', setId: started.setId, shotId, jobId,
      expectedRevision: revision, candidateIds: [started.setId, candidateId], output: { width: 2, height: 2, transparent: true },
      continuous: { startFrame: 0, endFrame: 5, audit: { jointContinuity } },
    } });
    await observation.whenSettled(jobId);
    const status = (await run('job.status', { jobId })).data;
    expect(status.status, JSON.stringify(status)).toBe('completed');
    const original = status.candidates.find((row: { id: string }) => row.id === started.setId);
    const candidate = status.candidates.find((row: { id: string }) => row.id === candidateId);
    expect(original.audit.findings.filter((row: { code: string }) => row.code === 'joint-step')).toHaveLength(0);
    const findings = candidate.audit.findings.filter((row: { code: string }) => row.code === 'joint-step');
    expect(findings.map((row: { boneId: string }) => row.boneId)).toEqual(jointContinuity.map(row => row.boneId));
    for (const row of candidate.audit.jointContinuityEvidence) {
      expect(row.peak).toMatchObject({ before: { frame: from }, after: { frame: to }, distance: expect.closeTo(distance, 4) });
      expect(row.unchecked).toEqual([]);
    }
    const summary = (await run('rehearsal.frame.summary', { session, expectedRevision: revision, shotId, jobId,
      budget: { level: 'custom', maxImages: 16 } })).data;
    expect(summary.auditEvidence.candidates.find((row: { candidateId: string }) => row.candidateId === candidateId).jointContinuityEvidence)
      .toEqual(candidate.audit.jointContinuityEvidence);
    expect(summary.groups).toEqual(expect.arrayContaining([from, to].map(frameIndex =>
      expect.objectContaining({ frameIndex, reason: 'audit-evidence', references: expect.arrayContaining([
        expect.objectContaining({ candidateId, candidateVersion: candidate.version }),
      ]) }))));
    // Retained PNG loss must withdraw both edges touching that exact sample.
    const lost = candidate.frames.find((row: { frameIndex: number }) => row.frameIndex === 2);
    await unlink(lost.path);
    const partial = (await run('job.status', { jobId })).data.candidates.find((row: { id: string }) => row.id === candidateId);
    expect(partial.audit.jointContinuityEvidence).toHaveLength(2);
    for (const row of partial.audit.jointContinuityEvidence) {
      expect(row.unchecked).toEqual([{ startFrame: 2, endFrame: 3 }]);
      expect(row.checked.every((pair: { before: { frame: number }; after: { frame: number } }) =>
        pair.before.frame !== 2 && pair.after.frame !== 2)).toBe(true);
    }
    const remainingFindings = partial.audit.findings.filter((row: { code: string }) => row.code === 'joint-step');
    // Independent valid edges elsewhere remain; none may bridge either lost edge.
    for (const finding of remainingFindings) for (const run of finding.observedRuns) {
      expect(run.endFrame < 2 || run.startFrame > 3).toBe(true);
    }
    expect(editorProjectStore.getSnapshot()).toBe(before);
  } finally {
    close();
    observation.cancelActiveCapture();
    editorProjectStore.clear();
    await rm(dir, { recursive: true, force: true });
  }
});
