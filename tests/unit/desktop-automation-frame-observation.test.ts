import { mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { DialogueService, ProjectSchema } from '../../src/domain';
import { createDesktopFrameObservationJobs } from '../../src/main/ipc/desktop-automation-frame-observation';
import { ExportPreparationService } from '../../src/main/services/ExportPreparationService';
import { ExportService, type FrameRenderer } from '../../src/main/services/ExportService';
import { FileSystemService } from '../../src/main/services/FileSystemService';
import {
  DesktopAutomationCommandSchema, DesktopAutomationSocketCommandSchema,
  type DesktopAutomationResult, type DesktopFrameObservationCommand,
} from '../../src/shared/desktop-automation-api';
import type { ExportLoadFormalRequest, ExportRenderFrameRequest } from '../../src/shared/export-types';
import { buildProject, IDS } from './domain/testProject';

const jobId = '10000000-0000-4000-8000-000000000100';
const secondJobId = '10000000-0000-4000-8000-000000000101';
const secondShotId = '50000000-0000-4000-8000-000000000002';
const controlId = '60000000-0000-4000-8000-000000000004';

function data(result: DesktopAutomationResult) {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.message);
  return result.data;
}

async function fixture(run: (setup: {
  request: DesktopFrameObservationCommand;
  root: string;
  observation: ReturnType<typeof createDesktopFrameObservationJobs>;
  renders: ExportRenderFrameRequest[];
  loads: ExportLoadFormalRequest[];
  releaseJob: ReturnType<typeof vi.fn<(id: string) => void>>;
  result(): Promise<Record<string, unknown>>;
}) => Promise<void>, authored = false) {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-observe-test-'));
  const base = buildProject();
  const original = { ...base.shots[0]!, backgroundLayerId: null, layers: [] };
  const control = {
    ...base.shots[0]!.layers[1]!, id: controlId, source: { kind: 'control' as const }, x: 120, y: 90, zIndex: 0,
  };
  const second = { ...original, id: secondShotId, layers: [control] };
  let project = ProjectSchema.parse({ ...base, assets: [], characters: [], voiceProfiles: [], shots: [original, second] });
  if (authored) project = new DialogueService().createManyTimed(project, { shotId: secondShotId, lines: [{
    text: '开始。', speakerType: 'narrator', startMs: 500, endMs: 1000, durationMode: 'manual',
  }] }).project;
  const loads: ExportLoadFormalRequest[] = [];
  const renders: ExportRenderFrameRequest[] = [];
  const releaseJob = vi.fn<(id: string) => void>();
  const renderer: FrameRenderer = {
    loadProbe: async () => { throw new Error('Observation may not use probe rendering.'); },
    loadFormal: async request => { loads.push(request); return { jobId: request.jobId, acknowledged: true }; },
    renderFrame: async request => {
      renders.push(request);
      const { width, height } = loads[0]!.renderSettings!;
      // The adapter simulates capture; dimensions, staging, and publication are checked by real ExportService.
      const pngBytes = Buffer.alloc(26);
      Buffer.from('89504e470d0a1a0a', 'hex').copy(pngBytes);
      pngBytes.writeUInt32BE(width, 16);
      pngBytes.writeUInt32BE(height, 20);
      return { ...request, width, height, pngBytes };
    },
    releaseJob,
    cancelJob: () => true,
  };
  const exporter = new ExportService(renderer, new FileSystemService(path.join(root, 'native')));
  const observation = createDesktopFrameObservationJobs(exporter, candidateRoot => candidateRoot !== root ? null
    : { project, revision: 8, dirty: true, openInstanceId: 1 }, root);
  const request: DesktopFrameObservationCommand = {
    name: 'observe.frames', jobId, shotId: secondShotId, expectedRevision: 8,
    session: { sessionId: IDS.project, projectId: project.id, instanceId: 1 },
    samples: { kind: 'times', timesMs: [42, 1251] }, output: { width: 96, height: 54, transparent: true, fit: 'crop' },
    layerIds: [controlId],
  };
  const result = async () => {
    const completion = observation.whenSettled(jobId);
    expect(completion).toBeDefined();
    await completion;
    const current = data(observation.inspect({ name: 'job.status', jobId }));
    expect(current.status).not.toBe('running');
    return current;
  };
  try {
    await run({ request, root, observation, renders, loads, releaseJob, result });
  } finally {
    // Never compete with a renderer that still owns the fixture directory,
    // including when an assertion fails before polling the terminal receipt.
    try {
      await observation.whenSettled(jobId);
      await observation.whenSettled(secondJobId);
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 75 });
    }
  }
}

describe('formal desktop frame observation', () => {
  it('loads one frozen formal renderer and publishes exact shot-local samples alongside projected state', async () => {
    await fixture(async ({ request, root, observation, renders, loads, releaseJob, result }) => {
      expect(DesktopAutomationSocketCommandSchema.safeParse(request).success).toBe(true);
      expect(DesktopAutomationCommandSchema.safeParse(request).success).toBe(false);
      expect(DesktopAutomationSocketCommandSchema.safeParse({ ...request, outputPath: '/arbitrary' }).success).toBe(false);
      expect(data(observation.request(request, root))).toMatchObject({ kind: 'frame-observation', status: 'running', totalFrames: 2 });
      expect(data(observation.request(request, root))).toMatchObject({ jobId });
      expect(observation.request({ ...request, jobId: secondJobId }, root)).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
      const final = await result();
      expect(final).toMatchObject({
        status: 'completed', revision: 8, snapshotId: expect.any(String), completedFrames: 2, temporary: true,
        retentionMs: 900000, maxReceipts: 12,
        frames: [
          { width: 96, height: 54, frameIndex: 1, shotTimeMs: 42, state: { layers: [{ layerId: controlId, world: expect.anything() }] } },
          { width: 96, height: 54, frameIndex: null, shotTimeMs: 1251, state: { layers: [{ layerId: controlId, x: 120, y: 90 }] } },
        ],
      });
      expect(loads).toHaveLength(1);
      expect(loads[0]).toMatchObject({ renderSettings: { fit: 'crop', transparent: true } });
      expect(renders.map(({ shotId, shotLocalTimeMs, timeMs }) => [shotId, shotLocalTimeMs, timeMs]))
        .toEqual([[secondShotId, 42, 3042], [secondShotId, 1251, 4251]]);
      expect(releaseJob).toHaveBeenCalledOnce();
      const directory = String(final.outputPath);
      const canonical = await realpath(directory);
      expect(path.relative(await realpath(root), canonical).split(path.sep)).toEqual([
        expect.stringMatching(/^panda-observe-.+/), 'frames',
      ]);
      const list = await readdir(directory);
      expect(list).toHaveLength(2);
      expect((await readFile(path.join(directory, list[0]!))).readUInt32BE(16)).toBe(96);
    });
  });

  it('turns authored milestones into bounded actual render requests and reasons', async () => {
    await fixture(async ({ request, root, observation, renders, result }) => {
      const { layerIds: selected, ...unfiltered } = request;
      expect(selected).toEqual([controlId]);
      expect(data(observation.request({ ...unfiltered, samples: { kind: 'milestones', limit: 4 } }, root)))
        .toMatchObject({ totalFrames: 4, milestones: [
          { timeMs: 0, reasons: ['opening'] }, { timeMs: 500, reasons: ['dialogue-start'] },
          { timeMs: 1000, reasons: ['dialogue-end'] }, { timeMs: 2958, reasons: ['closing'] },
        ] });
      expect(await result()).toMatchObject({ status: 'completed', frames: [
        { shotTimeMs: 0 }, { shotTimeMs: 500 }, { shotTimeMs: 1000 }, { shotTimeMs: 2958 },
      ] });
      expect(renders.map(frame => frame.shotLocalTimeMs)).toEqual([0, 500, 1000, 2958]);
    }, true);
  });

  it('keeps the observation active until frozen output cleanup finishes', async () => {
    const original = ExportPreparationService.prototype.finalizeCandidateExport;
    let reachedCleanup!: () => void;
    let allowCleanup!: () => void;
    const reached = new Promise<void>(resolve => { reachedCleanup = resolve; });
    const allowed = new Promise<void>(resolve => { allowCleanup = resolve; });
    const cleanup = vi.spyOn(ExportPreparationService.prototype, 'finalizeCandidateExport')
      .mockImplementation(async function (this: ExportPreparationService, snapshotId) {
        reachedCleanup();
        await allowed;
        return original.call(this, snapshotId);
      });
    try {
      await fixture(async ({ request, root, observation, result }) => {
        try {
          expect(observation.request(request, root).ok).toBe(true);
          await Promise.race([reached, observation.whenSettled(jobId)]);
          expect(cleanup).toHaveBeenCalledOnce();
          expect(data(observation.inspect({ name: 'job.status', jobId }))).toMatchObject({ status: 'running', phase: 'committing' });
          expect(observation.request({ ...request, jobId: secondJobId }, root)).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
        } finally {
          allowCleanup();
        }
        expect(await result()).toMatchObject({ status: 'completed' });
      });
    } finally {
      allowCleanup();
      cleanup.mockRestore();
    }
  });

  it('rejects out-of-domain frames and stale revisions before creating output, and supports cancellation during preparation', async () => {
    await fixture(async ({ request, root, observation, loads, result }) => {
      expect(observation.request({ ...request, expectedRevision: 7 }, root)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
      expect(observation.request({ ...request, samples: { kind: 'sequence', startFrame: 70, count: 3 } }, root))
        .toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
      expect(await readdir(root)).toEqual([]);
      expect(observation.request(request, root).ok).toBe(true);
      expect(data(observation.inspect({ name: 'job.cancel', jobId }))).toMatchObject({ accepted: true });
      expect(await result()).toMatchObject({ status: 'cancelled' });
      expect(loads).toEqual([]);
      expect(await readdir(root)).toEqual([]);
    });
  });
});
