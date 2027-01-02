import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../src/shared/export-output-profile';
import { claimQueueProfile, ExportQueue } from '../../src/main/services/ExportQueue';
import { controlQueueJob, liveJobReceipt } from '../../src/main/ipc/desktop-automation-jobs';
import { ProjectService } from '../../src/main/services/ProjectService';
import { SeriesDeliveryService } from '../../src/main/services/SeriesDeliveryService';
import { SeriesDeliveryActionSchema } from '../../src/shared/series-delivery-api';
import type { FrozenExportInput, TrackedProjectSnapshot } from '../../src/main/services/ExportPreparationService';
import type { ExportJobRecord, FullProbeExportResult, ExportService } from '../../src/main/services/ExportService';
import { QueueIndexSchema, QueuePageSchema, QueueReceiptSchema, type QueueIndex, type QueueSubmission } from '../../src/shared/export-queue';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });
const tick = (ms = 5) => vi.advanceTimersByTimeAsync(ms);
const order = (): QueueSubmission => ({ jobId: randomUUID(), outputPath: 'D:/shots/' + randomUUID() + '.mp4',
  target: { format: 'mp4', scope: { kind: 'project' } } });

function queueHarness() {
  let disk: QueueIndex = { version: 1, items: [], resumeOnStartup: false, paused: false };
  const snapshot = { project: { id: randomUUID(), name: '月宫快递', shots: [{id: randomUUID(), name: '开场'}, {id: randomUUID(), name: '中景'}, {id: randomUUID(), name: '片尾'}] }, revision: 3, openInstanceId: 4, dirty: true } as TrackedProjectSnapshot;
  const inputs = new Map<string, FrozenExportInput>();
  const errors = new Map<string, Error>();
  const preparation = new Map<string, Promise<void>>();
  const acquiring = new Map<string, Promise<void>>();
  const store = {
    batchReader: () => ({ read: vi.fn(), getByteLength: vi.fn() }),
    retain: vi.fn(async () => undefined),
    load: async () => QueueIndexSchema.parse(disk),
    save: async (index: QueueIndex) => { disk = QueueIndexSchema.parse(index); },
    freeze: vi.fn(async (_root: string, _snapshot: TrackedProjectSnapshot, request: QueueSubmission) => {
      await preparation.get(request.jobId);
      const stub = { attemptId: request.jobId, snapshotId: randomUUID(), outputIntent: { targetPath: request.outputPath },
        capturedAt: new Date().toISOString(), scope: 'scope' in request.target ? request.target.scope : { kind: 'shot', shotId: request.target.options.shotId }, renderSettings: request.target.output ?? DEFAULT_EXPORT_OUTPUT_CONFIGURATION, cameraMode: request.cameraMode ?? 'static' } as FrozenExportInput['candidate'];
      const candidate = { ...stub, project: structuredClone(_snapshot.project), mediaManifest: [] };
      inputs.set(request.jobId, { candidate, media: [] });
      return candidate;
    }),
    acquire: vi.fn(async (_id: string, job: string) => {
      await acquiring.get(job);
      if (errors.has(job)) throw errors.get(job);
      return inputs.get(job)!;
    }),
    release: vi.fn(async (_id: string, job: string) => { inputs.delete(job); }),
  };
  const started: string[] = [];
  let busy = false;
  let canCancel = true;
  let stats: ExportJobRecord['exportStats'];
  let phase: ExportJobRecord['phase'] | undefined;
  let beforeFrame: (() => Promise<void> | undefined) | undefined;
  let process: { done: () => void; cancel: () => void } | undefined;
  const startFormalExport = ({ candidate }: FrozenExportInput, _check?: () => Promise<void>, boundary?: () => Promise<void> | undefined) => {
    if (process) throw new Error('Concurrent renderer');
    started.push(candidate.attemptId);
    beforeFrame = boundary;
    return { jobId: randomUUID(), completion: new Promise<FullProbeExportResult>((resolve, reject) => {
      process = {
        done: () => { process = undefined; resolve({ outputPath: candidate.outputIntent.targetPath } as FullProbeExportResult); },
        cancel: () => { process = undefined; reject(new Error('Cancelled')); },
      };
    }) };
  };
  const renderSeriesAudio = vi.fn<ExportService['renderSeriesAudio']>();
  const exporter = { renderSeriesAudio, getJob: () => stats || phase ? { exportStats: stats, status: 'running', phase, totalFrames: 72, completedFrames: phase ? 24 : 72 } as ExportJobRecord : null, getActiveJobId: () => null, startFormalExport, startPngSequenceExport: (input: FrozenExportInput) => startFormalExport(input),
    interruptIdle: async () => undefined, cancelJob: () => { if (canCancel) process?.cancel(); return canCancel; } };
  const activity = vi.fn();
  const make = () => new ExportQueue(store, exporter, () => busy, undefined, undefined, undefined, undefined, undefined, activity);
  let queue = make();
  return { store, started, errors, snapshot, activity, setStats: (value: ExportJobRecord['exportStats']) => { stats = value; }, setBusy: (value: boolean) => { busy = value; },
    setPhase: (value: ExportJobRecord['phase']) => {
      phase = value;
      if (value === 'rendering') void beforeFrame?.();
    },
    holdAcquire: (id: string) => {
      let finish!: () => void;
      acquiring.set(id, new Promise(resolve => { finish = resolve; }));
      return () => { acquiring.delete(id); finish(); };
    },
    finishing: () => { canCancel = false; }, finish: () => process!.done(),
    holdPreparation: (id: string) => {
      let finish!: () => void;
      preparation.set(id, new Promise(resolve => { finish = resolve; }));
      return () => { preparation.delete(id); finish(); };
    },
    accept: (input: FrozenExportInput, profile: string) => queue.accept(input, undefined, undefined, profile),
    acceptProof: (input: FrozenExportInput) => queue.accept(input, undefined, ['proof']),
    submitMany: (r: QueueSubmission[]) => queue.submitMany('D:/episodes', snapshot, r),
    submit: (r: QueueSubmission) => queue.submit('D:/episodes', snapshot, r),
    renderSeriesAudio, action: (a: Parameters<ExportQueue['command']>[0]) => queue.command(a),
    control: async (jobId: string, name: 'job.status' | 'job.cancel' = 'job.status') => {
      const item = await queue.lookup(jobId);
      return item && controlQueueJob(queue, item, { name, jobId });
    },
    page: async () => QueuePageSchema.parse(await queue.command({ kind: 'list' })),
    reopen: async () => { queue.close(); await tick(); queue = make(); await queue.open(); },
  };
}

it('retains the submitted cut and asks only for jobs whose visual contract changed', async () => {
  const q = queueHarness(), old = order(), compatible = order();
  q.setBusy(true);
  await q.action({ kind: 'preferences', resumeOnStartup: true });
  vi.stubEnv('PANDA_STAGE_EXPORT_DIRECT_PAINTER', process.env.PANDA_STAGE_EXPORT_DIRECT_PAINTER === '0' ? '1' : '0');
  try {
    await q.submit(old);
    await tick();
  } finally {
    vi.unstubAllEnvs();
  }
  await q.submit(compatible);
  await tick();
  const disk = await q.store.load();
  const stale = disk.items[0]!;
  stale.state = 'running';
  expect(stale.visualContract).not.toBe(disk.items[1]!.visualContract);
  await q.store.save(disk);
  q.snapshot.project.name = 'changed after submission';
  await q.reopen();
  q.setBusy(false);
  await tick(600);
  expect(q.started).toEqual([compatible.jobId]);
  const held = (await q.page()).items.find(i => i.jobId === old.jobId)!;
  expect(held).toMatchObject({ state: 'attention', reason: 'VISUAL_ENGINE_CHANGED', snapshotId: stale.snapshotId });
  expect(held).not.toHaveProperty('visualContract');
  expect(await q.control(old.jobId)).toMatchObject({ data: { recovery: expect.stringContaining('acceptVisualChange') } });
  await expect(q.action({ kind: 'retry', jobId: old.jobId })).rejects.toThrow('VISUAL_ENGINE_CHANGED');
  await q.action({ kind: 'retry', jobId: old.jobId, acceptVisualChange: true });
  q.finish();
  await tick();
  expect(q.started).toEqual([compatible.jobId, old.jobId]);
  expect(q.store.freeze).toHaveBeenCalledTimes(2);
  expect((await q.store.load()).items[0]!.snapshotId).toBe(stale.snapshotId);
});

it('shows a publishing stem as committing before any pause or cancellation request', async () => {
  const q = queueHarness(), job = seriesOrder(randomUUID(), 0);
  const stem = { bus: 'dialogue' as const, durationMs: 1000, originMs: 0 };
  let finish!: () => void;
  const release = new Promise<void>(resolve => { finish = resolve; });
  q.renderSeriesAudio.mockImplementation(async (_, outputPath, _bus, _signal, publishing) => {
    publishing();
    await release;
    return { outputPath, media: { ...stem, sampleRate: 48000, channels: 2, codec: 'pcm_s16le', silence: false } };
  });
  await q.submit({ ...job, outputPath: job.outputPath.replace('.mp4', '.wav'), series: { ...job.series!, audioStem: stem } });
  await tick();
  expect(await q.control(job.jobId)).toMatchObject({ data: { phase: 'committing', queueActions: [], nextActions: ['job.status'] } });
  finish();
  await vi.waitFor(async () => expect(await q.control(job.jobId)).toMatchObject({ data: { status: 'completed' } }));
});

it.each(['PREPARATION_FAILED', 'OUTPUT_TARGET_CHANGED'])('directs %s during initial preparation to a fresh queue id', async reason => {
  const q = queueHarness(), job = order();
  q.store.freeze.mockRejectedValueOnce(Error(reason));
  await q.submit(job);
  await tick();
  expect(await q.control(job.jobId)).toMatchObject({ data: { reason, queueActions: [],
    nextActions: expect.arrayContaining(['export.enqueue']), recovery: expect.stringContaining('new jobId') } });
});

it('keeps failed redeliveries in their original batch', async () => {
  const batchId = randomUUID(), q = queueHarness(), job = seriesOrder(batchId, 0);
  q.store.freeze.mockRejectedValueOnce(Object.assign(Error('disk full'), { code: 'ENOSPC' }));
  await q.submit(job);
  await tick();
  const saved = await q.store.load();
  saved.items[0]!.series!.redeliveryOf = randomUUID();
  await q.store.save(saved);
  await q.reopen();
  const receipt = await q.control(job.jobId);
  expect(receipt).toMatchObject({ data: { batchId, jobId: job.jobId, reason: 'DISK_FULL',
    nextActions: expect.arrayContaining(['series.delivery']), recovery: expect.stringContaining('retry-item') } });
  expect(receipt).not.toMatchObject({ data: { nextActions: expect.arrayContaining(['export.enqueue']) } });
});

it('directs a production-owned ready job back to its production operation', () => {
  const operationId = randomUUID(), generation = randomUUID();
  expect(liveJobReceipt('export', { ok: true, data: { phase: 'prepared', status: 'pending' } }, { operationId, generation }))
    .toMatchObject({ data: { operationId, generation, nextActions: ['production.status'] } });
});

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
  expect(await q.action({ kind: 'status', jobId: b.jobId })).toMatchObject({ state: 'paused', hasStarted: true, attempts: 0 });
  await tick();
  expect(q.started).toEqual([b.jobId, a.jobId]);
  await q.action({ kind: 'resume', jobId: b.jobId });
  q.finish();
  await tick();
  expect(q.started).toEqual([b.jobId, a.jobId, b.jobId]);
  q.finishing();
  await expect(q.action({ kind: 'cancel', jobId: b.jobId })).rejects.toThrow('FINISHING');
  expect(await q.control(b.jobId, 'job.cancel')).toMatchObject({ data: { accepted: false, status: 'running', phase: 'committing' } });
  q.finish();
  await tick();
  expect(await q.control(b.jobId, 'job.cancel')).toMatchObject({ data: { accepted: false, status: 'completed', outputPath: b.outputPath } });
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
  expect(await q.control(a.jobId)).toMatchObject({ data: { status: 'queued', phase: 'paused', reason: 'INTERRUPTED' } });
  expect(await q.control(b.jobId)).toMatchObject({ data: { status: 'paused', queueActions: ['resume'] } });
  expect(await q.action({ kind: 'status', jobId: a.jobId }))
    .toMatchObject({ state: 'queued', hasStarted: true, reason: 'INTERRUPTED', attempts: 0 });
  expect(await q.action({ kind: 'status', jobId: b.jobId }))
    .toMatchObject({ state: 'paused', hasStarted: false, attempts: 0 });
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
  expect(await q.control(a.jobId)).toMatchObject({ data: { status: 'cancelled', queueActions: [] } });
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
  expect(await q.control(a.jobId)).toMatchObject({ data: { status: 'attention', reason: 'OUTPUT_TARGET_CHANGED', queueActions: ['retry'] } });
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
  const submitted = new Date().toISOString(), published = new Date(Date.now() + 5).toISOString();
  q.setStats({ elapsedMs: 812, publishedMs: 810, intervals: { muxMs: 155 }, renderedFrames: 0, discardedCaptures: 2,
    captureWork: { acceptedCaptures: 0, stages: {} }, deliveryTiming: {
      preparation: { submittedAt: submitted, preflightMs: 40, freezeMs: 50 }, publishedAt: published,
      completedAt: published, playback: 'unobserved',
    },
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
    captureWork: { acceptedCaptures: 0, stages: {} },
    deliveryTiming: { submittedAt: submitted, publishedAt: published, submittedToPublishedMs: 5, playback: 'unobserved',
      preparation: { preflightMs: 40, freezeMs: 50 }, submittedToCompletedMs: expect.any(Number) },
  } });
  expect((await q.page()).items[0]?.stats).not.toHaveProperty('frameWork');
  expect((await q.page()).items[0]?.stats).not.toHaveProperty('shotDrawCounts');
});

it('persists actual segment recovery reasons through the formal queue receipt after reopening', async () => {
  const q = queueHarness(), request = order();
  await q.reopen();
  const [opening, middle, ending] = q.snapshot.project.shots;
  const shotDrawCounts = [
    { shotId: opening!.id, shotName: '开场', paintedFrames: 12 },
    { shotId: middle!.id, shotName: '中景', paintedFrames: 0 },
    { shotId: ending!.id, shotName: '片尾', paintedFrames: 12 },
  ];
  const segmentRecoveryRanges = [
    { shotId: 'a', shotName: '开场', fromFrame: 0, endFrameExclusive: 12, outcome: 'encoded' as const, reason: 'checkpoint-unavailable' as const },
    { shotId: 'b', shotName: '中景', fromFrame: 12, endFrameExclusive: 60, outcome: 'reused' as const, source: 'retained' as const },
    { shotId: 'c', shotName: '结尾', fromFrame: 60, endFrameExclusive: 72, outcome: 'encoded' as const, reason: 'no-indexed-match' as const },
  ];
  const segmentEvidence = { targetVideoBitrateKbps: 6500, outputAverageVideoBitrateKbps: 6200, segmentByteLimit: 2097152,
    segments: [{ fromFrame: 0, endFrameExclusive: 12, estimated: 'retained' as const, outcome: 'encoded' as const,
      redrawReason: 'checkpoint-unavailable' as const, retention: 'retained-written' as const, cacheIdentity: 'key', bytes: 1530 }] };
  q.setStats({ elapsedMs: 410, intervals: {}, renderedFrames: 24, discardedCaptures: 0, visualReuseFrames: 0,
    checkpointFrames: 0, encodedReuseFrames: 48, encodedSegmentsReused: 2, repeatedSegmentFrames: 0,
    encoderInputFrames: 24, encoderInputBytes: 1024, route: 'segments', avMux: 'performed', checkpoint: 'track-only', fallbacks: [],
    renderedByShot: Object.fromEntries(shotDrawCounts.map(row => [row.shotId, row.paintedFrames])),
    segmentRedrawReasons: { 'checkpoint-unavailable': 12, 'no-indexed-match': 12 }, segmentRecoveryRanges, segmentEvidence });
  await q.submit(request);
  await tick();
  q.finish();
  await tick();
  q.snapshot.project.shots[0]!.name = '之后改名';
  await q.reopen();
  expect((await q.page()).items[0]).toMatchObject({ state: 'completed', stats: {
    shotDrawCounts, encodedReuseFrames: 48, encoderInputFrames: 24,
    segmentRedrawReasons: { 'checkpoint-unavailable': 12, 'no-indexed-match': 12 }, segmentRecoveryRanges, segmentEvidence,
  } });
});

it.each([0, 24])('retains a real zero drawing total but omits contradictory per-shot detail (%i draws)', async renderedFrames => {
  const q = queueHarness(), job = order();
  const shotDrawCounts = q.snapshot.project.shots.map(shot => ({ shotId: shot.id, shotName: shot.name, paintedFrames: 0 }));
  q.setStats({ elapsedMs: 410, intervals: {}, renderedFrames, discardedCaptures: 0, visualReuseFrames: 0,
    checkpointFrames: 0, encodedReuseFrames: 72 - renderedFrames, repeatedSegmentFrames: 0,
    encoderInputFrames: renderedFrames, encoderInputBytes: 0, route: 'segments', avMux: 'not-needed',
    checkpoint: 'track-only', fallbacks: [],
    renderedByShot: Object.fromEntries(shotDrawCounts.map(row => [row.shotId, row.paintedFrames])),
  });
  await q.submit(job);
  await tick();
  q.finish();
  await tick();
  await q.reopen();
  const stats = (await q.page()).items[0]?.stats;
  expect(stats).toMatchObject({ renderedFrames });
  if (renderedFrames === 0) expect(stats?.shotDrawCounts).toEqual(shotDrawCounts);
  else expect(stats).not.toHaveProperty('shotDrawCounts');
});

function seriesOrder(batchId: string, priority: number): QueueSubmission {
  const job = order();
  return { ...job, series: {
    batchId, requestFingerprint: 'f'.repeat(64), projectRoot: 'D:/episodes/source.pandastage',
    sourceUpdatedAt: new Date(0).toISOString(), sourceSignature: 'a'.repeat(64),
    sequenceName: '正片', presetId: job.jobId, presetName: '交付',
    productionOrder: priority + 1, priority, output: DEFAULT_EXPORT_OUTPUT_CONFIGURATION, libraryVersions: [],
  } };
}

it('honors one frozen urgent item at the next same-batch slot without interrupting or reordering the other jobs', async () => {
  const q = queueHarness();
  const batchId = randomUUID();
  const active = order(), other = order(), late = order();
  const waiting = seriesOrder(batchId, 0), normal = seriesOrder(batchId, 1), urgent = seriesOrder(batchId, 2);
  const completePreparation = q.holdPreparation(waiting.jobId);
  for (const job of [active, other, waiting, normal, late, urgent]) await q.submit(job);
  await tick();
  expect(q.started).toEqual([active.jobId]);
  q.finishing(); // This job cannot currently accept a cancel.
  const service = new SeriesDeliveryService(new ProjectService(), {
    command: q.action, submitMany: vi.fn(), retarget: vi.fn(),
  });
  const urgency = (jobId: string, urgent: boolean, id: string = batchId) =>
    service.command(SeriesDeliveryActionSchema.parse({ kind: 'urgent-item', jobId, batchId: id, urgent }));
  await expect(urgency(waiting.jobId, true)).rejects.toThrow('NOT_WAITING');
  await expect(urgency(urgent.jobId, true, randomUUID())).rejects.toThrow('SERIES_BATCH_MISMATCH');
  expect(await urgency(normal.jobId, true)).toMatchObject({ seriesUrgentNext: true });
  expect(await urgency(urgent.jobId, true)).toMatchObject({ seriesUrgentNext: true });
  expect(await q.action({ kind: 'status', jobId: normal.jobId })).not.toHaveProperty('seriesUrgentNext');
  const stillOriginal = [active, other, waiting, normal, late, urgent].map(job => job.jobId);
  expect((await q.page()).items.map(row => row.jobId)).toEqual(stillOriginal);
  expect(q.started).toEqual([active.jobId]);
  q.finish(); await tick();
  expect(q.started).toEqual([active.jobId, other.jobId]);
  q.finish(); await tick();
  expect(q.started).toEqual([active.jobId, other.jobId, urgent.jobId]);
  q.finish(); await tick();
  expect(q.started).toEqual([active.jobId, other.jobId, urgent.jobId, normal.jobId]); // ready same-batch work may bypass preparation
  q.finish(); await tick();
  expect(await q.action({ kind: 'status', jobId: urgent.jobId })).not.toHaveProperty('seriesUrgentNext');
  completePreparation(); await tick();
  for (const job of [waiting, late]) {
    expect(q.started.at(-1)).toBe(job.jobId);
    q.finish(); await tick();
  }
  expect(q.started).toEqual([active, other, urgent, normal, waiting, late].map(job => job.jobId));
  expect((await q.page()).counts).toEqual({ completed: 6 });
});

it('hands a running same-batch render to urgent work, then continues the original frozen job', async () => {
  const q = queueHarness(), batchId = randomUUID();
  const first = seriesOrder(batchId, 0), urgent = seriesOrder(batchId, 1), last = seriesOrder(batchId, 2);
  await q.submit(first); await q.submit(urgent); await q.submit(last); await tick();
  q.setPhase('rendering');
  await q.action({ kind: 'series-urgency', jobId: urgent.jobId, batchId, urgent: true });
  await tick();
  expect(q.started).toEqual([first.jobId, urgent.jobId]);
  expect(await q.action({ kind: 'status', jobId: first.jobId })).toMatchObject({ state: 'queued', attempts: 0, hasStarted: true });
  expect(q.store.release).not.toHaveBeenCalled();
  q.finish(); await tick();
  expect(q.started).toEqual([first.jobId, urgent.jobId, first.jobId]);
  q.finish(); await tick();
  expect(q.started).toEqual([first.jobId, urgent.jobId, first.jobId, last.jobId]);
  q.finish(); await tick();
  expect((await q.page()).counts).toEqual({ completed: 3 });
  expect(q.store.freeze).toHaveBeenCalledTimes(3);
});

it.each(['acquire', 'prepare'])('rechecks an urgency reserved during %s at the first drawing progress', async (stage) => {
  const q = queueHarness(), batchId = randomUUID();
  const first = seriesOrder(batchId, 0), urgent = seriesOrder(batchId, 1);
  q.setPhase('preparing');
  const release = stage === 'acquire' ? q.holdAcquire(first.jobId) : undefined;
  await q.submit(first); await q.submit(urgent); await tick();
  expect(q.started).toEqual(stage === 'acquire' ? [] : [first.jobId]);
  expect(await q.action({ kind: 'series-urgency', jobId: urgent.jobId, batchId, urgent: true })).toMatchObject({ seriesUrgentNext: true });
  expect(await q.action({ kind: 'status', jobId: first.jobId })).toMatchObject({ state: 'running' });
  release?.(); await tick();
  expect(q.started).toEqual([first.jobId]);
  q.setPhase('rendering'); await tick();
  expect(q.started).toEqual([first.jobId, urgent.jobId]);
  expect(await q.action({ kind: 'status', jobId: first.jobId })).toMatchObject({ state: 'queued', attempts: 0 });
  q.finish(); await tick(); expect(q.started).toEqual([first.jobId, urgent.jobId, first.jobId]);
  q.finish(); await tick(); expect((await q.page()).counts).toEqual({ completed: 2 });
});

it('lets a same-batch non-rendering tail finish before urgency', async () => {
  const q = queueHarness(), batchId = randomUUID();
  const first = seriesOrder(batchId, 0), urgent = seriesOrder(batchId, 1);
  await q.submit(first); await q.submit(urgent); await tick();
  q.setPhase('encoding');
  await q.action({ kind: 'series-urgency', jobId: urgent.jobId, batchId, urgent: true });
  await tick(); expect(q.started).toEqual([first.jobId]);
  q.finish(); await tick(); expect(q.started).toEqual([first.jobId, urgent.jobId]);
  q.finish(); await tick(); expect((await q.page()).counts).toEqual({ completed: 2 });
});

it('keeps a pending urgent reservation across restart behind the ordinary resume policy, and clears it on item pause or cancel', async () => {
  const q = queueHarness(), batchId = randomUUID();
  const normal = seriesOrder(batchId, 0), urgent = seriesOrder(batchId, 1), cancelled = seriesOrder(batchId, 2);
  const urgency = (jobId: string, urgent: boolean) => q.action({ kind: 'series-urgency', jobId, batchId, urgent });
  await q.action({ kind: 'pause' });
  await q.submit(normal); await q.submit(urgent); await q.submit(cancelled); await tick();
  await urgency(urgent.jobId, true);
  expect(await urgency(urgent.jobId, false)).not.toHaveProperty('seriesUrgentNext');
  await urgency(urgent.jobId, true);
  await q.action({ kind: 'pause', jobId: urgent.jobId });
  expect(await q.action({ kind: 'status', jobId: urgent.jobId })).toMatchObject({ state: 'paused' });
  expect(await q.action({ kind: 'status', jobId: urgent.jobId })).not.toHaveProperty('seriesUrgentNext');
  await q.action({ kind: 'resume', jobId: urgent.jobId });
  await urgency(cancelled.jobId, true);
  await q.action({ kind: 'cancel', jobId: cancelled.jobId });
  expect(await q.action({ kind: 'status', jobId: cancelled.jobId })).not.toHaveProperty('seriesUrgentNext');
  await urgency(urgent.jobId, true);
  await q.reopen(); await tick();
  expect(await q.page()).toMatchObject({ paused: true, resumeOnStartup: false });
  expect(await q.action({ kind: 'status', jobId: urgent.jobId })).toMatchObject({ state: 'queued', seriesUrgentNext: true });
  expect(q.started).toEqual([]);
  await q.action({ kind: 'resume' }); await tick();
  expect(q.started).toEqual([urgent.jobId]);
  await q.reopen(); await tick();
  expect(await q.action({ kind: 'status', jobId: urgent.jobId })).toMatchObject({ state: 'queued', attempts: 0, seriesUrgentNext: true });
  expect(q.started).toEqual([urgent.jobId]);
  await q.action({ kind: 'resume' }); await tick();
  expect(q.started).toEqual([urgent.jobId, urgent.jobId]);
  q.finish(); await tick();
  expect(q.started).toEqual([urgent.jobId, urgent.jobId, normal.jobId]);
  q.finish(); await tick();
  expect((await q.page()).counts).toEqual({ cancelled: 1, completed: 2 });
});


it('queues original horizontal and a separate portrait from the same frozen revision, and refuses a dressed or extra-media profile', async () => {
  const q = queueHarness(), sequenceId = randomUUID(), profileId = randomUUID(), jobId = randomUUID();
  const scope = { kind: 'sequence' as const, sequenceId, selectedRange: false };
  const portrait = { id: profileId, name: '竖版', width: 1080, height: 1920, fit: 'cover', cropPosition: .2, subtitleFit: 'viewport' };
  const project = { ...q.snapshot.project, activeEditorialSequenceId: sequenceId,
    editorialSequences: [{ id: sequenceId, name: '原剪辑', presentations: [portrait] }] };
  const input = { candidate: { ...q.snapshot, project, snapshotId: randomUUID(), attemptId: jobId, dirtyAtCapture: true,
    projectRoot: 'D:/episodes', scope, capturedAt: new Date().toISOString(),
    outputIntent: { targetPath: 'D:/episodes/new-horizontal.mp4' }, cameraMode: 'static', mediaManifest: [], renderSettings: { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, format: 'mp4', videoCodec: 'h264', audioCodec: 'aac' } },
    media: [] } as unknown as FrozenExportInput;
  await q.action({ kind: 'pause' });
  await expect(q.accept({ ...input, candidate: { ...input.candidate, presentationId: profileId } }, profileId)).rejects.toThrow('INVALID_FORMAT');
  await expect(q.accept({ ...input, candidate: { ...input.candidate, outputIntent: { ...input.candidate.outputIntent, overwriteApproved: true } } }, profileId)).rejects.toThrow('OUTPUT_TARGET_CHANGED');
  await q.accept(input, profileId);
  expect(q.store.retain).toHaveBeenCalledTimes(1);
  expect(q.store.freeze).toHaveBeenCalledTimes(1);
  const [root, snap, request] = q.store.freeze.mock.calls[0]!;
  expect(root).toBe('D:/episodes');
  expect(snap.project).toBe(project);
  expect(snap.revision).toBe(3);
  expect(request).toMatchObject({ outputPath: expect.stringContaining('new-horizontal-竖版.mp4'),
    target: { scope: { ...scope, profileId }, output: { width: 1080, height: 1920, fit: 'crop', cropPosition: .2, audio: true } } });
  expect(request.target).not.toHaveProperty('overwrite');
  expect((await q.page()).items).toHaveLength(2);
});

it('retains independent frozen review and delivery specifications across reopen, never reuses the other output path', async () => {
  const q = queueHarness();
  const review = { ...order(), purpose: 'review' as const,
    target: { format: 'mp4' as const, scope: { kind: 'project' as const }, output: {
      ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width: 960, height: 540, quality: 'compact' as const } } };
  const delivery = { ...order(), purpose: 'delivery' as const, target: {
    format: 'mp4' as const, scope: { kind: 'project' as const }, output: DEFAULT_EXPORT_OUTPUT_CONFIGURATION } };
  await q.action({ kind: 'pause' });
  const { deliveries } = await q.submitMany([review, delivery, { ...delivery, jobId: randomUUID(), outputPath: review.outputPath }]);
  expect(deliveries.map(row => row.ok)).toEqual([true, true, false]);
  await tick();
  const page = await q.page();
  expect(page.items).toHaveLength(2);
  expect(page.items.find(row => row.jobId === review.jobId)).toMatchObject({
    purpose: 'review', revision: 3, deliverySpec: { scope: { kind: 'project' }, renderSettings: { width: 960, height: 540, quality: 'compact' } } });
  expect(page.items.find(row => row.jobId === delivery.jobId)).toMatchObject({
    purpose: 'delivery', revision: 3, deliverySpec: { renderSettings: { width: 1920, height: 1080, quality: 'standard' } } });
  expect(page.items[0]!.snapshotId).not.toBe(page.items[1]!.snapshotId);
  await q.reopen();
  expect((await q.page()).items.map(({ purpose, deliverySpec, snapshotId }) => ({ purpose, deliverySpec, snapshotId }))).toEqual(
    page.items.map(({ purpose, deliverySpec, snapshotId }) => ({ purpose, deliverySpec, snapshotId })));
});

it('uses the existing proof copy preset as a separate review-only frozen edition', async () => {
  const q = queueHarness(), jobId = randomUUID(), snapshotId = randomUUID();
  const output = { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, quality: 'high' as const, videoBitrateKbps: 12000 };
  const input = { candidate: { ...q.snapshot, snapshotId, attemptId: jobId, dirtyAtCapture: true,
    projectRoot: 'D:/episodes', scope: { kind: 'project' }, capturedAt: new Date().toISOString(),
    outputIntent: { targetPath: 'D:/episodes/episode.mp4' }, cameraMode: 'static', mediaManifest: [],
    renderSettings: { ...output, format: 'mp4', videoCodec: 'h264', audioCodec: 'aac' } }, media: [] } as unknown as FrozenExportInput;
  await q.action({ kind: 'pause' }); await q.acceptProof(input); await tick();
  const page = await q.page();
  expect(page.items.find(row => row.jobId === jobId)).toMatchObject({
    purpose: 'delivery', deliverySpec: { renderSettings: { ...output } }, snapshotId });
  const proof = page.items.find(row => row.jobId !== jobId)!;
  expect(proof.outputPath?.replace(/\\/g, '/')).toBe('D:/episodes/episode-审片.mp4');
  expect(proof).toMatchObject({ purpose: 'review',
    deliverySpec: { renderSettings: { width: 960, height: 540, quality: 'compact', fps: 24, audio: true } } });
  expect(proof.snapshotId).not.toBe(snapshotId);
  expect(proof.deliverySpec?.renderSettings).not.toHaveProperty('videoBitrateKbps', 12000);
});

it('protects a labelled delivery against a distinct unlabelled job and vice versa, retaining legacy-only paths', async () => {
  const q = queueHarness();
  await q.action({ kind: 'pause' });
  const formal = { ...order(), purpose: 'delivery' as const }, legacy = order();
  const { deliveries } = await q.submitMany([formal, legacy,
    { ...order(), outputPath: formal.outputPath },
    { ...order(), purpose: 'review', outputPath: legacy.outputPath },
    { ...order(), outputPath: legacy.outputPath }]);
  expect(deliveries.map(row => row.ok)).toEqual([true, true, false, false, true]);
  await tick();
  expect((await q.page()).items).toHaveLength(3);
});

it('holds Arsenal dispatch while the actual delivery owner acquires and finishes a native job', async () => {
  const q = queueHarness();
  const request = order();
  const resume = q.holdAcquire(request.jobId);
  await q.submit(request);
  await tick();
  expect(q.started).toEqual([]);
  expect(q.activity.mock.calls).toEqual([[true]]);
  resume();
  await tick();
  expect(q.started).toEqual([request.jobId]);
  expect(q.activity.mock.calls).toEqual([[true]]);
  q.finish();
  await tick();
  expect(q.activity.mock.calls).toEqual([[true], [false]]);
});
