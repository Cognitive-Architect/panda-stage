import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { claimQueueProfile, ExportQueue } from '../../src/main/services/ExportQueue';
import type { FrozenExportInput, TrackedProjectSnapshot } from '../../src/main/services/ExportPreparationService';
import type { ExportJobRecord, FullProbeExportResult } from '../../src/main/services/ExportService';
import { QueueIndexSchema, QueuePageSchema, QueueReceiptSchema, type QueueIndex, type QueueSubmission } from '../../src/shared/export-queue';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });
const tick = (ms = 5) => vi.advanceTimersByTimeAsync(ms);
const order = (): QueueSubmission => ({ jobId: randomUUID(), outputPath: 'D:/shots/' + randomUUID() + '.mp4',
  target: { format: 'mp4', scope: { kind: 'project' } } });

function queueHarness() {
  let disk: QueueIndex = { version: 1, items: [], resumeOnStartup: false, paused: false };
  const snapshot = { project: { id: randomUUID(), name: '月宫快递' }, revision: 3, openInstanceId: 4, dirty: true } as TrackedProjectSnapshot;
  const inputs = new Map<string, FrozenExportInput>();
  const errors = new Map<string, Error>();
  const store = {
    batchReader: () => ({ read: vi.fn(), getByteLength: vi.fn() }),
    retain: vi.fn(async () => undefined),
    load: async () => QueueIndexSchema.parse(disk),
    save: async (index: QueueIndex) => { disk = QueueIndexSchema.parse(index); },
    freeze: vi.fn(async (_root: string, _snapshot: TrackedProjectSnapshot, request: QueueSubmission) => {
      const candidate = { attemptId: request.jobId, snapshotId: randomUUID(), outputIntent: { targetPath: request.outputPath },
        capturedAt: new Date().toISOString() } as FrozenExportInput['candidate'];
      inputs.set(request.jobId, { candidate, media: [] });
      return candidate;
    }),
    acquire: vi.fn(async (_id: string, job: string) => {
      if (errors.has(job)) throw errors.get(job);
      return inputs.get(job)!;
    }),
    release: vi.fn(async (_id: string, job: string) => { inputs.delete(job); }),
  };
  const started: string[] = [];
  let busy = false;
  let canCancel = true;
  let stats: ExportJobRecord['exportStats'];
  let process: { done: () => void; cancel: () => void } | undefined;
  const startFormalExport = ({ candidate }: FrozenExportInput) => {
    if (process) throw new Error('Concurrent renderer');
    started.push(candidate.attemptId);
    return { jobId: randomUUID(), completion: new Promise<FullProbeExportResult>((resolve, reject) => {
      process = {
        done: () => { process = undefined; resolve({ outputPath: candidate.outputIntent.targetPath } as FullProbeExportResult); },
        cancel: () => { process = undefined; reject(new Error('Cancelled')); },
      };
    }) };
  };
  const exporter = { getJob: () => stats ? { exportStats: stats, totalFrames: 72, completedFrames: 72 } as ExportJobRecord : null, getActiveJobId: () => null, startFormalExport, startPngSequenceExport: startFormalExport,
    interruptIdle: async () => undefined, cancelJob: () => { if (canCancel) process?.cancel(); return canCancel; } };
  const make = () => new ExportQueue(store, exporter, () => busy);
  let queue = make();
  return { store, started, errors, snapshot, setStats: (value: ExportJobRecord['exportStats']) => { stats = value; }, setBusy: (value: boolean) => { busy = value; },
    finishing: () => { canCancel = false; }, finish: () => process!.done(),
    submitMany: (r: QueueSubmission[]) => queue.submitMany('D:/episodes', snapshot, r),
    submit: (r: QueueSubmission) => queue.submit('D:/episodes', snapshot, r),
    action: (a: Parameters<ExportQueue['command']>[0]) => queue.command(a),
    page: async () => QueuePageSchema.parse(await queue.command({ kind: 'list' })),
    reopen: async () => { queue.close(); await tick(); queue = make(); await queue.open(); },
  };
}

it('reserves only one production worker for the Windows profile', async () => {
  vi.useRealTimers();
  const profile = randomUUID();
  const release = await claimQueueProfile(profile);
  try { await expect(claimQueueProfile(profile.toUpperCase())).rejects.toThrow(); }
  finally { release(); }
  const next = await claimQueueProfile(profile);
  next();
});

it('submits independent deliveries of one revision, sharing one reader and reporting conflicts individually', async () => {
  const q = queueHarness();
  const a = order(), b = order();
  const { deliveries } = await q.submitMany([a, { ...a, outputPath: b.outputPath }, { ...b, edition: { hideSubtitles: true } }]);
  expect(deliveries.map(i => i.ok)).toEqual([true, false, true]);
  expect(deliveries[1]).toMatchObject({ reason: 'JOB_ID_CONFLICT' });
  await tick();
  expect(q.store.freeze).toHaveBeenCalledTimes(2);
  const reader = q.store.freeze.mock.calls[0]!.at(4);
  expect(reader).toBeDefined();
  expect(q.store.freeze.mock.calls[1]!.at(4)).toBe(reader);
  q.finish();
  await tick();
  q.finish();
  await tick();
  expect((await q.page()).counts).toEqual({ completed: 2 });
});

it('deduplicates an exact submission, guards the ticket and gives one worker the new order', async () => {
  const q = queueHarness();
  const a = order(), b = order();
  await q.action({ kind: 'pause' });
  expect(QueueReceiptSchema.parse(await q.submit(a)).state).toBe('preparing');
  expect(await q.submit(a)).not.toHaveProperty('signature');
  await expect(q.submit({ ...a, outputPath: b.outputPath })).rejects.toThrow('JOB_ID_CONFLICT');
  await q.submit(b);
  await tick();
  expect(q.store.freeze).toHaveBeenCalledTimes(2);
  await q.action({ kind: 'move', jobId: b.jobId, before: a.jobId });
  q.setBusy(true);
  await q.action({ kind: 'resume' });
  await tick();
  expect(q.started).toEqual([]);
  q.setBusy(false);
  await tick(500);
  expect(q.started).toEqual([b.jobId]);
  await q.action({ kind: 'pause', jobId: b.jobId });
  await tick();
  expect(q.started).toEqual([b.jobId, a.jobId]);
  await q.action({ kind: 'resume', jobId: b.jobId });
  q.finish();
  await tick();
  expect(q.started).toEqual([b.jobId, a.jobId, b.jobId]);
  q.finishing();
  await expect(q.action({ kind: 'cancel', jobId: b.jobId })).rejects.toThrow('FINISHING');
  q.finish();
  await tick();
  expect((await q.page()).counts).toEqual({ completed: 2 });
  expect(await q.submit(a)).toMatchObject({ state: 'completed', attempts: 1, released: true });
  expect(q.store.release).toHaveBeenCalledTimes(2);
  await q.action({ kind: 'dismiss', jobId: b.jobId });
  expect((await q.page()).items.map(i => i.jobId)).toEqual([a.jobId]);
});

it('restores interrupted work only with consent and never revives a cancelled job', async () => {
  const q = queueHarness();
  const a = order(), b = order();
  await q.submit(a);
  await q.submit({ ...b, startPaused: true });
  await tick();
  await q.reopen();
  await tick();
  expect(await q.page()).toMatchObject({ paused: true, counts: { queued: 1, paused: 1 } });
  expect(q.started).toEqual([a.jobId]);
  await q.action({ kind: 'resume' });
  await tick();
  await q.action({ kind: 'preferences', resumeOnStartup: true });
  await q.reopen();
  await tick();
  expect(q.started).toEqual([a.jobId, a.jobId, a.jobId]);
  await q.action({ kind: 'cancel', jobId: a.jobId });
  await tick();
  await q.reopen();
  await tick();
  expect((await q.page()).counts).toEqual({ cancelled: 1, paused: 1 });
  expect(q.store.release).toHaveBeenCalledTimes(1);
});

it('keeps a changed target for review, bounds temporary failures and delivers the next episode', async () => {
  const q = queueHarness();
  const a = order(), b = order(), c = order();
  q.errors.set(a.jobId, new Error('OUTPUT_TARGET_CHANGED'));
  q.errors.set(b.jobId, Object.assign(new Error('busy'), { code: 'EBUSY' }));
  for (const request of [a, b, c]) await q.submit(request);
  await tick(800);
  expect(q.started).toEqual([c.jobId]);
  q.finish();
  await tick(5000);
  expect((await q.page()).counts).toEqual({ attention: 1, failed: 1, completed: 1 });
  expect(await q.action({ kind: 'status', jobId: b.jobId })).toMatchObject({ attempts: 3, reason: 'EBUSY' });
  expect(await q.action({ kind: 'status', jobId: a.jobId })).toMatchObject({ reason: 'OUTPUT_TARGET_CHANGED', attempts: 1 });
  q.errors.clear();
  await q.action({ kind: 'retry', jobId: a.jobId });
  await tick();
  q.finish();
  await tick();
  expect((await q.page()).counts).toEqual({ completed: 2, failed: 1 });
});

it('keeps distinct picture reuse, mux and fallback measurements in the reopened formal queue', async () => {
  const q = queueHarness(), request = order();
  await q.reopen();
  q.setStats({ elapsedMs: 812, publishedMs: 810, intervals: { muxMs: 155 }, renderedFrames: 0, discardedCaptures: 2,
    visualReuseFrames: 0, checkpointFrames: 0, encodedReuseFrames: 72, repeatedSegmentFrames: 0, encoderInputFrames: 0,
    encoderInputBytes: 0, route: 'track', soundtrack: 'mixed', avMux: 'performed', checkpoint: 'available', fallbacks: ['edition-verification'] });
  await q.submit(request);
  await tick();
  expect(q.started).toEqual([request.jobId]);
  q.finish();
  await tick();
  await q.reopen();
  expect((await q.page()).items[0]).toMatchObject({ state: 'completed', stats: {
    renderedFrames: 0, visualReuseFrames: 0, checkpointFrames: 0, encoderInputFrames: 0,
    encodedReuseFrames: 72, soundtrack: 'mixed', avMux: 'performed', fallbacks: ['edition-verification'],
    elapsedMs: 812, publishedMs: 810, intervals: { muxMs: 155 },
  } });
  expect((await q.page()).items[0]?.stats).not.toHaveProperty('frameWork');
});
