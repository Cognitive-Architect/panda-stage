import { randomUUID } from 'node:crypto';
import { lstat, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { createDesktopExportJobs } from '../../src/main/ipc/desktop-automation-export';
import { createDesktopExportRecovery } from '../../src/main/ipc/desktop-automation-production-recovery';
import { ExportPreparationService } from '../../src/main/services/ExportPreparationService';
import type { ExportService } from '../../src/main/services/ExportService';
import { DesktopExportCommandSchema, DesktopVideoResultReadCommandSchema } from '../../src/shared/desktop-automation-api';
import { buildProject } from './domain/testProject';

const roots: string[] = [];
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  for (const root of roots.splice(0)) await rm(root, { force: true, recursive: true });
});
async function harness(estimateReuse?: ExportService['estimateReuse']) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'panda-cli-export-'));
  roots.push(root);
  const fixture = buildProject();
  const project = ProjectSchema.parse({ ...fixture, assets: [], characters: [], animations: [], voiceProfiles: [],
    shots: fixture.shots.map(shot => ({ ...shot, backgroundLayerId: null, layers: [], dialogues: [], audioClips: [] })) });
  let revision = 3;
  const snapshot = () => ({ project, revision, dirty: true, openInstanceId: 4 });
  const preparation = new ExportPreparationService({ getCurrentProjectSnapshot: snapshot, estimateReuse });
  cleanups.push(() => preparation.dispose());
  const start = vi.fn<Parameters<typeof createDesktopExportJobs>[2]>(async ({ snapshotId }) => {
    const input = await preparation.acquireCandidateForExport(snapshotId);
    await preparation.finalizeCandidateExport(snapshotId);
    expect(input.candidate.revision).toBe(3);
    return { jobId: randomUUID(), status: 'running' as const };
  });
  const getActiveJobId = vi.fn<() => string | null>(() => null);
  const getJob = vi.fn<ExportService['getJob']>(() => null);
  const setDrawingMode = vi.fn(() => true);
  const getSnapshot = vi.fn(snapshot);
  const jobs = createDesktopExportJobs(preparation,
    { getActiveJobId, setDrawingMode, estimateReuse, getJob, cancelJob: () => false, getCompletedOutputPath: () => null }, start, getSnapshot);
  const session = { sessionId: randomUUID(), projectId: project.id, instanceId: 4 };
  const parameters = { session, expectedRevision: 3 };
  const request = (raw: unknown) => {
    const command = DesktopExportCommandSchema.parse(raw);
    if (command.name === 'job.status' || command.name === 'job.cancel') return jobs.inspect(command);
    return jobs.request(command, root);
  };
  const status = (jobId: string) => request({ name: 'job.status', jobId });
  return { root, project, request, status, parameters, session, preparation, start, getSnapshot, getActiveJobId, setDrawingMode, jobs, getJob,
    changeRevision: () => { revision += 1; } };
}

describe('CLI over formal export preparation (native renderer start observed at its seam)', () => {
  it('recovers a published movie from its original job after restart, never by output name alone', async () => {
    const h = await harness();
    const jobId = randomUUID(), nativeJobId = randomUUID(), outputPath = path.join(h.root, 'movie.mp4');
    const command = { name: 'export.prepare' as const, ...h.parameters, jobId, outputPath,
      target: { format: 'mp4' as const, scope: { kind: 'project' as const } } };
    h.start.mockImplementationOnce(async () => {
      await writeFile(outputPath, 'published');
      const stat = await lstat(outputPath, { bigint: true });
      h.getJob.mockReturnValue({ jobId: nativeJobId, status: 'completed', phase: 'finished',
        completedFrames: 24, totalFrames: 24, durationMs: 1000, outputDirectory: null, outputPath, error: null,
        publishedFileIdentity: [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':') });
      return { jobId: nativeJobId, status: 'running' };
    });
    const store = createDesktopExportRecovery(h.root);
    expect(await h.jobs.requestTracked(command, h.root, store)).toMatchObject({ ok: true, data: { jobId } });
    expect(await store.lookup(jobId)).toMatchObject({ data: { status: 'unknown', jobId } });
    h.request({ name: 'export.start', session: h.session, jobId });
    await h.jobs.whenExportSettled(jobId);
    const reopened = createDesktopExportRecovery(h.root);
    expect(await reopened.lookup(jobId)).toMatchObject({ ok: true, data: { status: 'completed', outputPath, nativeJobId } });
    const next = await harness();
    expect(await next.jobs.requestTracked(command, h.root, reopened)).toMatchObject({ data: { status: 'completed' } });
    expect(await next.jobs.requestTracked({ ...command, outputPath: outputPath + '2' }, h.root, reopened))
      .toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    await writeFile(outputPath, 'replaced!');
    expect(await reopened.lookup(jobId)).toMatchObject({ data: { status: 'unknown', jobId, nativeJobId } });
    expect(await reopened.lookup(jobId)).not.toHaveProperty('data.outputPath');
    expect(h.start).toHaveBeenCalledOnce();
    expect(next.start).not.toHaveBeenCalled();
  });

  it('acknowledges early start and dispatches once across ready, running and completed requests', async () => {
    const h = await harness();
    const jobId = randomUUID();
    h.request({ name: 'export.prepare', ...h.parameters, jobId, outputPath: path.join(h.root, 'early.mp4'),
      target: { format: 'mp4', scope: { kind: 'project' } } });
    const start = { name: 'export.start', jobId, session: h.session };
    expect(h.request({ ...start, session: { ...h.session, sessionId: randomUUID() } })).toMatchObject({ ok: false });
    expect(h.status(jobId)).toMatchObject({ data: { startRequested: false } });
    for (let i = 0; i < 2; i++) {
      expect(h.request(start)).toMatchObject({ ok: true, data: { jobId, phase: 'preparing', startRequested: true } });
    }
    expect(h.start).not.toHaveBeenCalled();
    await h.jobs.whenPrepared(jobId);
    expect(h.start).toHaveBeenCalledOnce();
    expect(h.request(start)).toMatchObject({ data: { phase: 'starting' } });
    await h.jobs.whenExportSettled(jobId);
    const native = await h.start.mock.results[0]!.value;
    expect(h.request(start)).toMatchObject({ data: { nativeJobId: native.jobId } });
    h.getJob.mockReturnValue({ jobId: native.jobId, status: 'completed', phase: 'finished',
      completedFrames: 240, totalFrames: 240, durationMs: 10000, outputDirectory: null, error: null });
    expect(h.request(start)).toMatchObject({ data: { status: 'completed', nativeJobId: native.jobId } });
    expect(h.start).toHaveBeenCalledOnce();
  });

  it('checks once without starting, then launches the prepared snapshot', async () => {
    const reuse = { status: 'estimated', route: 'track', totalFrames: 240, encodedReuseFrames: 240,
      encoderInputFrames: 0, ranges: [] } as const;
    const estimate = vi.fn<ExportService['estimateReuse']>().mockResolvedValue({ ...reuse, ranges: [] });
    const h = await harness(estimate);
    const jobId = randomUUID();
    h.request({ name: 'export.prepare', ...h.parameters, jobId, outputPath: path.join(h.root, 'check.mp4'),
      checkProduction: true, estimateReuse: true, target: { format: 'mp4', scope: { kind: 'project' } } });
    await vi.waitFor(() => expect(h.status(jobId)).toMatchObject({ ok: true, data: { phase: 'prepared',
      reuseEstimate: reuse, preflight: { fonts: 'not-needed', captions: 0, assets: 0, notes: [] } } }));
    expect(h.getSnapshot).toHaveBeenCalledWith(h.root, 'compare');
    expect(estimate.mock.calls[0]![0].project).not.toBe(h.project);
    expect(estimate).toHaveBeenCalledTimes(1);
    expect(h.start).not.toHaveBeenCalled();
    h.request({ name: 'export.start', jobId, session: h.session });
    await vi.waitFor(() => expect(h.start).toHaveBeenCalledTimes(1));
    const native = await h.start.mock.results[0]!.value;
    const speed = { name: 'export.mode', jobId, session: h.session, mode: 'quiet' };
    await vi.waitFor(() => expect(h.request(speed)).toMatchObject({ ok: true, data: { accepted: true } }));
    expect(h.setDrawingMode).toHaveBeenCalledWith(native.jobId, 'quiet');
    expect(h.request({ ...speed, session: { ...h.session, instanceId: 8 } })).toMatchObject({ ok: false });
  });

  it('keeps the ready snapshot recoverable when another export starts during preparation', async () => {
    const h = await harness();
    const jobId = randomUUID();
    const start = { name: 'export.start', jobId, session: h.session };
    h.request({ name: 'export.prepare', ...h.parameters, jobId, outputPath: path.join(h.root, 'busy.mp4'),
      target: { format: 'mp4', scope: { kind: 'project' } } });
    h.request(start);
    h.getActiveJobId.mockReturnValue(randomUUID());
    await h.jobs.whenPrepared(jobId);
    expect(h.status(jobId)).toMatchObject({ data: { phase: 'prepared', startRequested: false, snapshotAvailable: true,
      error: expect.stringContaining('active'), recovery: expect.stringContaining('export.start') } });
    expect(h.request(start)).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
    expect(h.start).not.toHaveBeenCalled();
    h.getActiveJobId.mockReturnValue(null);
    h.request(start);
    await h.jobs.whenExportSettled(jobId);
    expect(h.start).toHaveBeenCalledOnce();
    expect(h.status(jobId)).not.toHaveProperty('data.recovery');
  });

  it('cancels a pending launch during an immediate frame request and releases the snapshot', async () => {
    const h = await harness();
    const jobId = randomUUID();
    h.start.mockImplementationOnce(async ({ snapshotId }, _onMedia, signal) => {
      await h.preparation.acquireCandidateForExport(snapshotId);
      try {
        if (!signal) throw Error('No cancellation signal');
        signal.throwIfAborted();
        return await new Promise<never>((_, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      } finally { await h.preparation.retainCandidateForRetry(snapshotId); }
    });
    h.request({ name: 'export.prepare', ...h.parameters, jobId, outputPath: path.join(h.root, 'pending-start.mp4'),
      target: { format: 'mp4', scope: { kind: 'project' } } });
    await h.jobs.whenPrepared(jobId);
    h.request({ name: 'export.start', jobId, session: h.session });
    expect(h.status(jobId)).toMatchObject({ ok: true, data: { phase: 'starting' } });
    const discard = vi.spyOn(h.preparation, 'discard');
    expect(h.request({ name: 'job.cancel', jobId })).toMatchObject({ ok: true, data: { accepted: true } });
    await h.jobs.whenExportSettled(jobId);
    expect(h.status(jobId)).toMatchObject({ ok: true, data: { status: 'cancelled', cancelling: false } });
    expect(discard).toHaveBeenCalledOnce();
    expect(h.start).toHaveBeenCalledOnce();
  });

  it('waits for cancelled snapshot cleanup before sealing immutable diagnostics', async () => {
    const h = await harness();
    const jobId = randomUUID();
    h.request({ name: 'export.prepare', ...h.parameters, jobId, outputPath: path.join(h.root, 'pending.mp4'),
      target: { format: 'mp4', scope: { kind: 'project' } } });
    await vi.waitFor(() => expect(h.status(jobId)).toMatchObject({ ok: true, data: { phase: 'prepared' } }));
    let rejectCleanup!: (error: Error) => void;
    const discard = vi.spyOn(h.preparation, 'discard').mockImplementationOnce(() =>
      new Promise<boolean>((_, reject) => { rejectCleanup = reject; }));
    expect(h.request({ name: 'job.cancel', jobId })).toMatchObject({ ok: true, data: { status: 'cancelled' } });
    expect(h.status(jobId)).not.toHaveProperty('data.diagnosticRef');
    rejectCleanup(Error('Private output directory could not be removed'));
    await vi.waitFor(() => expect(h.status(jobId)).toMatchObject({ ok: true, data: {
      status: 'cancelled', error: expect.any(String), diagnosticRef: { sha256: expect.any(String) },
    } }));
    expect(discard).toHaveBeenCalledTimes(1);
    const state = h.status(jobId);
    if (!state.ok) throw Error(state.message);
    // This frozen reference now includes settled cleanup evidence, not a
    // premature success receipt. A terminal status query is idempotent.
    expect(h.status(jobId)).toEqual(state);
    const read = await h.jobs.readPublishedVideo(DesktopVideoResultReadCommandSchema.parse({
      name: 'job.result.read', jobId, ...h.parameters, kind: 'diagnostic',
      sha256: (state.data.diagnosticRef as { sha256: string }).sha256,
    }), h.root);
    if (!read.ok) throw Error(read.message);
    const diagnostic = Buffer.from(read.data.chunkBase64 as string, 'base64').toString('utf8');
    expect(JSON.parse(diagnostic)).toMatchObject({ status: 'cancelled', evidence: { errorRecorded: true } });
    expect(diagnostic).not.toContain('Private output directory');
    discard.mockRestore();
  });

  it('keeps optional estimates separate from actual receipts and leaves failures exportable', async () => {
    const estimate = vi.fn<ExportService['estimateReuse']>().mockRejectedValue(new Error('missing index'));
    const h = await harness(estimate);
    const jobId = randomUUID();
    const prepare = { name: 'export.prepare', ...h.parameters, jobId, outputPath: path.join(h.root, 'estimate.mp4'),
      target: { format: 'mp4', scope: { kind: 'project' } }, estimateReuse: true };
    h.request(prepare);
    await vi.waitFor(() => expect(h.status(jobId)).toMatchObject({ ok: true, data: {
      status: 'pending', reuseEstimate: { status: 'unavailable', reason: 'estimate-failed' } } }));
    expect(h.status(jobId)).not.toHaveProperty('data.exportStats');
    expect(estimate).toHaveBeenCalledTimes(1);
    h.request({ name: 'export.start', jobId, session: h.session });
    await vi.waitFor(() => expect(h.start).toHaveBeenCalledTimes(1));
  });

  it('cancels planning without starting the renderer or leaving the queue busy', async () => {
    const estimate = vi.fn<ExportService['estimateReuse']>((_, signal) =>
      new Promise((_, reject) => signal!.addEventListener('abort', () => reject(new Error('cancelled')))));
    const h = await harness(estimate);
    const jobId = randomUUID();
    const prepare = { name: 'export.prepare', ...h.parameters, jobId, outputPath: path.join(h.root, 'cancel-plan.mp4'),
      target: { format: 'mp4', scope: { kind: 'project' } } };
    h.request({ ...prepare, estimateReuse: true });
    await vi.waitFor(() => expect(estimate).toHaveBeenCalledTimes(1));
    const start = { name: 'export.start', jobId, session: h.session };
    expect(h.request(start)).toMatchObject({ data: { startRequested: true } });
    expect(h.request({ name: 'job.cancel', jobId })).toMatchObject({ data: { accepted: true, startRequested: false } });
    expect(h.request(start)).toMatchObject({ data: { startRequested: false } });
    await h.jobs.whenPrepared(jobId);
    expect(h.status(jobId)).toMatchObject({ ok: true, data: { status: 'cancelled', cancelling: false } });
    expect(h.start).not.toHaveBeenCalled();
    const next = randomUUID();
    h.request({ ...prepare, jobId: next });
    await vi.waitFor(() => expect(h.status(next)).toMatchObject({ ok: true, data: { phase: 'prepared' } }));
    expect(estimate).toHaveBeenCalledTimes(1);
  });

  it.each(['mp4', 'webm', 'gif', 'png-sequence', 'sprite-sheet'] as const)('freezes the actual Project and options for %s without publishing at preflight', async format => {
    const h = await harness();
    const jobId = randomUUID();
    const outputPath = path.join(h.root, format === 'png-sequence' || format === 'sprite-sheet' ? format : '成片 预览.' + format);
    const target = format === 'png-sequence' || format === 'sprite-sheet'
      ? { format, scope: { kind: 'project' }, options: { shotId: h.project.shots[0]!.id, transparent: format === 'sprite-sheet',
        ...(format === 'sprite-sheet' && { spriteSheetOptions: { format: 'panda' } }) } }
      : { format, scope: { kind: 'range', startMs: 0, endMs: 700 } };
    const prepare = { name: 'export.prepare', ...h.parameters, jobId, outputPath, target };
    expect(h.request(prepare)).toMatchObject({ ok: true, data: { jobId, phase: 'preparing' } });
    expect(h.request(prepare)).toMatchObject({ ok: true, data: { jobId } });
    expect(h.request({ ...prepare, outputPath: outputPath + '-other' })).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    await vi.waitFor(() => expect(h.status(jobId)).toMatchObject({ ok: true, data: { jobId, status: 'pending', snapshotId: expect.any(String), revision: 3 } }));
    expect(h.start).not.toHaveBeenCalled();
    await expect(readFile(outputPath)).rejects.toMatchObject({ code: 'ENOENT' });
    const start = { name: 'export.start', jobId, session: h.session };
    h.request(start);
    h.request(start);
    await vi.waitFor(() => expect(h.status(jobId)).toMatchObject({ ok: true, data: { phase: 'running', nativeJobId: expect.any(String) } }));
    expect(h.start).toHaveBeenCalledTimes(1);
  });

  it('reports an evicted snapshot consistently without starting or retrying it', async () => {
    const h = await harness();
    const jobId = randomUUID();
    h.request({ name: 'export.prepare', ...h.parameters, jobId, outputPath: path.join(h.root, 'expired.mp4'),
      target: { format: 'mp4', scope: { kind: 'project' } } });
    await vi.waitFor(() => expect(h.status(jobId)).toMatchObject({ ok: true,
      data: { status: 'pending', snapshotAvailable: true, expiresAt: expect.any(Number) } }));
    const ready = h.status(jobId);
    if (!ready.ok) throw new Error(ready.message);
    expect(await h.preparation.discard(undefined, String(ready.data.snapshotId))).toBe(true);
    const expired = { ok: true, data: { status: 'failed', phase: 'expired', snapshotAvailable: false,
      recovery: expect.stringContaining('export.prepare') } };
    expect(h.status(jobId)).toMatchObject(expired);
    expect(h.status(jobId)).toMatchObject(expired);
    expect(h.request({ name: 'export.start', jobId, session: h.session, retry: true })).toMatchObject(expired);
    expect(h.status(jobId)).not.toHaveProperty('data.diagnosticRef');
    expect(h.start).not.toHaveBeenCalled();
    expect(h.request({ name: 'job.cancel', jobId })).toMatchObject({ ok: true, data: { status: 'cancelled' } });
    await vi.waitFor(() => expect(h.status(jobId)).toMatchObject({ ok: true, data: {
      status: 'cancelled', diagnosticRef: { sha256: expect.any(String) },
    } }));
    const settled = h.status(jobId);
    if (!settled.ok) throw Error(settled.message);
    const read = await h.jobs.readPublishedVideo(DesktopVideoResultReadCommandSchema.parse({
      name: 'job.result.read', jobId, ...h.parameters, kind: 'diagnostic',
      sha256: (settled.data.diagnosticRef as { sha256: string }).sha256,
    }), h.root);
    if (!read.ok) throw Error(read.message);
    expect(JSON.parse(Buffer.from(read.data.chunkBase64 as string, 'base64').toString('utf8')))
      .toMatchObject({ status: 'cancelled' });
  });

  it('blocks default overwrite, respects GUI selection/jobs, and cancels a pending native snapshot', async () => {
    const h = await harness();
    const outputPath = path.join(h.root, '已有成片.mp4');
    await writeFile(outputPath, 'keep me');
    const prepare = { name: 'export.prepare', ...h.parameters, jobId: randomUUID(), outputPath,
      target: { format: 'mp4', scope: { kind: 'project' } } };
    h.request(prepare);
    const early = { name: 'export.start', jobId: prepare.jobId, session: h.session };
    expect(h.request(early)).toMatchObject({ data: { startRequested: true } });
    await vi.waitFor(() => expect(h.status(prepare.jobId)).toMatchObject({ ok: true,
      data: { status: 'failed', startRequested: false, issues: [{ code: 'OUTPUT_TARGET_EXISTS' }] } }));
    expect(h.request(early)).toMatchObject({ data: { status: 'failed', recovery: expect.stringContaining('export.prepare') } });
    expect(h.start).not.toHaveBeenCalled();
    expect(await readFile(outputPath, 'utf8')).toBe('keep me');
    const anotherPath = path.join(h.root, 'gui.mp4');
    const gui = await h.preparation.selectOutput({ projectRoot: h.root, projectId: h.project.id,
      projectName: h.project.name, openInstanceId: 4 }, anotherPath);
    expect(gui.status).toBe('selected');
    const next = { ...prepare, jobId: randomUUID(), outputPath: path.join(h.root, 'cli.mp4') };
    h.request(next);
    await vi.waitFor(() => expect(h.status(next.jobId)).toMatchObject({ ok: true,
      data: { status: 'failed', issues: [{ code: 'PREPARATION_BUSY' }] } }));
    if (gui.status === 'selected') expect(await h.preparation.discard(gui.selectionId)).toBe(true);
    h.getActiveJobId.mockReturnValue('gui');
    expect(h.request({ ...next, jobId: randomUUID() })).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
    h.getActiveJobId.mockReturnValue(null);
    const ready = { ...next, jobId: randomUUID() };
    h.request(ready);
    await vi.waitFor(() => expect(h.status(ready.jobId)).toMatchObject({ ok: true, data: { status: 'pending' } }));
    expect(h.request({ name: 'job.cancel', jobId: ready.jobId })).toMatchObject({ ok: true, data: { accepted: true, status: 'cancelled' } });
    expect(h.request({ name: 'export.start', jobId: ready.jobId, session: h.session })).toMatchObject({ ok: true, data: { status: 'cancelled' } });
    expect(h.start).not.toHaveBeenCalled();
  });

  it('rejects a stale revision and does not launch a prepared export after the Project changed', async () => {
    const h = await harness();
    const outputPath = path.join(h.root, 'out.mp4');
    const prepare = { name: 'export.prepare', ...h.parameters, jobId: randomUUID(), outputPath,
      target: { format: 'mp4', scope: { kind: 'project' } } };
    expect(h.request({ ...prepare, expectedRevision: 1 })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    h.request(prepare);
    await vi.waitFor(() => expect(h.status(prepare.jobId)).toMatchObject({ ok: true, data: { status: 'pending' } }));
    h.changeRevision();
    h.request({ name: 'export.start', jobId: prepare.jobId, session: h.session });
    await vi.waitFor(() => expect(h.status(prepare.jobId)).toMatchObject({ ok: true,
      data: { status: 'failed', error: 'PROJECT_SNAPSHOT_CHANGED' } }));
    await expect(readFile(outputPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

it('copies a native Project through Main with the full source media closure and no overwrite', async () => {
  const { ProjectService } = await import('../../src/main/services/ProjectService');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'panda-native-copy-'));
  roots.push(dir);
  const source = path.join(dir, '原始 工程.pandastage');
  const base = buildProject();
  const fixture = ProjectSchema.parse({ ...base, assets: base.assets.map(asset => ({ ...asset, relativePath: 'assets/' + asset.relativePath })) });
  const snapshot = { project: fixture, revision: 5, dirty: true, openInstanceId: 4 };
  const projects = new ProjectService({ getCurrentProjectSnapshot: () => snapshot });
  await projects.create(source, { name: 'Persisted source' });
  const before = await readFile(path.join(source, 'project.json'));
  const { mkdir } = await import('node:fs/promises');
  const bytesByPath = new Map<string, Buffer>();
  for (const asset of fixture.assets) {
    const filename = path.join(source, asset.relativePath);
    const bytes = Buffer.from(asset.id);
    bytesByPath.set(asset.relativePath, bytes);
    await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, bytes);
  }
  const preparation = new ExportPreparationService({ getCurrentProjectSnapshot: () => snapshot });
  cleanups.push(() => preparation.dispose());
  const jobs = createDesktopExportJobs(preparation, {
    getActiveJobId: () => null, getJob: () => null, cancelJob: () => false,
    getCompletedOutputPath: () => null,
  }, async () => { throw new Error('Save As must not start the exporter'); }, () => snapshot, projects);
  const command = {
    name: 'project.save-as' as const, session: { sessionId: randomUUID(), projectId: fixture.id, instanceId: 4 },
    expectedRevision: 5, parentDirectory: dir, projectName: '成品 副本', jobId: randomUUID(),
  };
  expect(jobs.request(command, source)).toMatchObject({ ok: true, data: { status: 'running', phase: 'copying' } });
  const settledStatus = async (jobId: string) => {
    await jobs.whenCopySettled(jobId);
    return jobs.inspect({ name: 'job.status', jobId });
  };
  const output = path.join(dir, '成品 副本.pandastage');
  const canonicalOutput = path.join(await realpath(dir), path.basename(output));
  expect(await settledStatus(command.jobId)).toMatchObject({ ok: true, data: {
    status: 'completed', copy: { projectRoot: canonicalOutput, assetCount: fixture.assets.length },
  } });
  const reopened = await projects.openReadOnly(output);
  expect(reopened.project.shots).toEqual(fixture.shots);
  expect(reopened.project.id).not.toBe(fixture.id);
  expect(reopened.project.name).toBe('成品 副本');
  for (const [filename, bytes] of bytesByPath) {
    expect(await readFile(path.join(output, filename))).toEqual(bytes);
  }
  expect(await readFile(path.join(source, 'project.json'))).toEqual(before);
  const conflict = { ...command, jobId: randomUUID() };
  jobs.request(conflict, source);
  expect(await settledStatus(conflict.jobId)).toMatchObject({ ok: true, data: { status: 'failed' } });
  const failed = await settledStatus(conflict.jobId);
  if (!failed.ok) throw Error(failed.message);
  const ref = failed.data.diagnosticRef;
  expect(ref).toMatchObject({ kind: 'diagnostic', jobId: conflict.jobId, expectedRevision: 5 });
  const request = DesktopVideoResultReadCommandSchema.parse({
    name: 'job.result.read', session: command.session, kind: 'diagnostic', jobId: conflict.jobId,
    expectedRevision: 5, sha256: (ref as { sha256: string }).sha256,
  });
  const received = await jobs.readPublishedVideo(request, source);
  if (!received.ok) throw Error(received.message);
  const diagnostic = Buffer.from(received.data.chunkBase64 as string, 'base64').toString('utf8');
  expect(JSON.parse(diagnostic)).toMatchObject({ status: 'failed', evidence: { errorRecorded: true } });
  expect(diagnostic).not.toContain(dir);
  expect(diagnostic).not.toContain('成品 副本');
  expect(await jobs.readPublishedVideo(request, output)).toMatchObject({ ok: false, code: 'STALE_SESSION' });
  expect(await jobs.readPublishedVideo({ ...request, sha256: '0'.repeat(64) }, source)).toMatchObject({ ok: false, code: 'NOT_FOUND' });

  expect((await projects.openReadOnly(output)).project.id).toBe(reopened.project.id);

  // Only an explicitly authorized, saved idle copy is eligible for a package.
  const packaged = { ...command, jobId: randomUUID(), projectName: '交接 封存', sealPackage: true as const };
  expect(jobs.request(packaged, source, false, () => true)).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
  await writeFile(path.join(source, 'project.json'), JSON.stringify(fixture));
  snapshot.dirty = false;
  expect(jobs.request(packaged, source, false, () => false)).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
  expect(jobs.request(packaged, source, false, () => true)).toMatchObject({ ok: true });
  const sealed = await settledStatus(packaged.jobId);
  expect(sealed).toMatchObject({ ok: true, data: { status: 'completed', packageRef: { kind: 'project-package', sha256: expect.any(String) } } });
  if (!sealed.ok) throw Error(sealed.message);
  const packageRef = sealed.data.packageRef as { sha256: string; totalBytes: number };
  const packageRequest = DesktopVideoResultReadCommandSchema.parse({ name: 'job.result.read', session: command.session,
    expectedRevision: 5, kind: 'project-package', jobId: packaged.jobId, sha256: packageRef.sha256, byteLimit: 1024 });
  const chunks: Buffer[] = [];
  for (let offset: number | null = 0; offset !== null;) {
    const result = await jobs.readPublishedVideo({ ...packageRequest, byteOffset: offset }, source);
    if (!result.ok) throw Error(result.message);
    chunks.push(Buffer.from(result.data.chunkBase64 as string, 'base64'));
    offset = result.data.nextOffset as number | null;
  }
  const bytes = Buffer.concat(chunks);
  expect(bytes.length).toBe(packageRef.totalBytes);
  const { createHash } = await import('node:crypto');
  expect(createHash('sha256').update(bytes).digest('hex')).toBe(packageRef.sha256);
  const envelope = JSON.parse(bytes.toString('utf8'));
  const copy = await projects.openReadOnly(path.join(dir, '交接 封存.pandastage'));
  expect(envelope).toMatchObject({ originProjectId: fixture.id, projectId: copy.project.id, revision: 5 });
  expect(envelope.entries.map((entry: { relativePath: string }) => entry.relativePath)).toEqual(['project.json', ...fixture.assets.map(asset => asset.relativePath)]);
  expect(JSON.parse(Buffer.from(envelope.entries[0].bytesBase64, 'base64').toString())).toEqual(copy.project);
  expect(bytes.toString('utf8')).not.toContain(dir);
  const packagePath = sealed.data.packagePath as string;
  expect(packagePath).toBe(path.join(await realpath(dir), '交接 封存.pandastage', 'portable-project-seal.json'));
  expect(await readFile(packagePath)).toEqual(bytes);
  // A fresh owner (no job map) can re-read exact original bytes in three ranges.
  const reopenedProjects = new ProjectService();
  const step = Math.ceil(bytes.length / 3);
  const durableChunks = [];
  for (let offset = 0; offset < bytes.length; offset += step) {
    const chunk = await reopenedProjects.readPortableCopyChunk({ packagePath, sha256: packageRef.sha256, byteOffset: offset, byteLimit: step });
    expect(chunk).toMatchObject({ originProjectId: fixture.id, sealedProjectId: copy.project.id, revision: 5 });
    durableChunks.push(Buffer.from(chunk.chunkBase64, 'base64'));
  }
  expect(durableChunks).toHaveLength(3);
  expect(Buffer.concat(durableChunks)).toEqual(bytes);
  await writeFile(packagePath, Buffer.concat([bytes, Buffer.from(' ')]));
  await expect(reopenedProjects.readPortableCopyChunk({ packagePath, sha256: packageRef.sha256 })).rejects.toThrow();
  expect(await jobs.readPublishedVideo(packageRequest, source)).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  await rm(packagePath);
  await expect(reopenedProjects.readPortableCopyChunk({ packagePath, sha256: packageRef.sha256 })).rejects.toThrow();
  expect(await jobs.readPublishedVideo(packageRequest, source)).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  expect((await reopenedProjects.openReadOnly(copy.projectRoot)).project.id).toBe(copy.project.id);

  expect(await jobs.readPublishedVideo(packageRequest, output)).toMatchObject({ ok: false, code: 'STALE_SESSION' });
  expect(await jobs.readPublishedVideo({ ...packageRequest, sha256: '0'.repeat(64) }, source)).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  const changed = { ...packaged, jobId: randomUUID(), projectName: '旧清单' };
  await writeFile(path.join(source, 'project.json'), JSON.stringify({ ...fixture, name: '命名变化' }));
  jobs.request(changed, source, false, () => true);
  expect(await settledStatus(changed.jobId)).toMatchObject({ ok: true, data: { status: 'failed' } });
  snapshot.dirty = true;
  await writeFile(path.join(source, 'project.json'), before);

  await rm(path.join(source, fixture.assets[0]!.relativePath));
  const missing = { ...command, jobId: randomUUID(), projectName: '缺素材' };
  jobs.request(missing, source);
  expect(await settledStatus(missing.jobId)).toMatchObject({ ok: true, data: { status: 'failed' } });
  await expect(projects.openReadOnly(path.join(dir, '缺素材.pandastage'))).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND' });
});
