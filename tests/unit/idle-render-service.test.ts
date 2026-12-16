import { afterEach, expect, it, vi } from 'vitest';
import { IdleRenderService } from '../../src/main/services/IdleRenderService';
import type { IdleRenderResult } from '../../src/main/services/ExportService';
import { IdleRenderActionSchema } from '../../src/shared/export-idle';

const target = { root: 'D:/a', projectId: 'id', instanceId: 5, revision: 1 };
const schedule = { kind: 'schedule', scope: { kind: 'project' }, mode: 'full' } as const;
const ready: IdleRenderResult = { status: 'ready', elapsedMs: 200, totalFrames: 90,
  renderedFrames: 5, encoderInputFrames: 42, encodedReuseFrames: 48 };
const status = (service: IdleRenderService) => service.command(target, { kind: 'status' });

afterEach(() => { vi.useRealTimers(); });

it('updates focus only for a following plan, preserving a pause and manual shot priorities', () => {
  vi.useFakeTimers();
  const service = new IdleRenderService(async () => ready, () => true);
  const first = '10000000-0000-4000-8000-000000000001';
  const other = '10000000-0000-4000-8000-000000000002';
  const move = { kind: 'focus' as const, focus: { shotId: other, timeMs: 3000 } };
  service.command(target, schedule);
  expect(service.command(target, move)).not.toHaveProperty('hints');
  const hints = { first: [first], later: [other], followEditor: true };
  service.command(target, IdleRenderActionSchema.parse({ ...schedule, hints }));
  service.command(target, { kind: 'pause' });
  expect(service.command({ ...target, instanceId: 99 }, move)).toEqual({ phase: 'inactive' });
  expect(service.command(target, move)).toMatchObject({ phase: 'paused', hints: { ...hints, focus: move.focus } });
  expect(service.command(target, { kind: 'resume' })).toMatchObject({ phase: 'waiting', hints: { ...hints, focus: move.focus } });
  service.stop();
});

it('coalesces edits, drains the interrupted renderer and ignores late progress and completion', async () => {
  vi.useFakeTimers();
  let settle!: () => void;
  let signal!: AbortSignal;
  const revisions: number[] = [];
  const service = new IdleRenderService(async (work, current, report) => {
    revisions.push(work.revision);
    signal = current;
    report(7, 90);
    if (revisions.length === 1) await new Promise<void>(resolve => { settle = resolve; });
    report(90, 90);
    return ready;
  }, () => true);
  service.command(target, schedule);
  await vi.advanceTimersByTimeAsync(350);
  service.activity();
  await vi.advanceTimersByTimeAsync(200);
  expect(revisions).toEqual([]);
  await vi.advanceTimersByTimeAsync(200);
  expect(status(service)).toMatchObject({ phase: 'rendering', completedFrames: 7 });
  service.changed(target.root, target.projectId, target.instanceId, 2);
  service.changed(target.root, target.projectId, target.instanceId, 3);
  expect(signal.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(500);
  expect(revisions).toEqual([1]);
  settle();
  await vi.advanceTimersByTimeAsync(1);
  expect(status(service)).toMatchObject({ phase: 'waiting', revision: 3, completedFrames: 0, interruptions: 1 });
  await vi.advanceTimersByTimeAsync(400);
  expect(revisions).toEqual([1, 3]);
  expect(status(service)).toMatchObject({ phase: 'ready', result: ready });
  service.activity();
  await vi.advanceTimersByTimeAsync(5000);
  expect(revisions).toEqual([1, 3]);
});

it('leaves busy foreground work alone, keeps a pause over edits, and drops a stale project instance', async () => {
  vi.useFakeTimers();
  let available = false;
  const render = vi.fn(async () => ready);
  const service = new IdleRenderService(render, () => available);
  service.command(target, schedule);
  await vi.advanceTimersByTimeAsync(1200);
  expect(render).not.toHaveBeenCalled();
  service.command(target, { kind: 'pause' });
  service.changed(target.root, target.projectId, target.instanceId, 4);
  available = true;
  await vi.advanceTimersByTimeAsync(1000);
  expect(status(service)).toMatchObject({ phase: 'paused', revision: 4 });
  expect(render).not.toHaveBeenCalled();
  service.command({ ...target, revision: 4 }, { kind: 'resume' });
  await vi.advanceTimersByTimeAsync(401);
  expect(render).toHaveBeenCalledTimes(1);
  expect(service.command({ ...target, instanceId: 6 }, { kind: 'cancel' })).toEqual({ phase: 'inactive' });
  expect(status(service)).toMatchObject({ phase: 'ready' });
  service.changed(target.root, target.projectId, 6, 5);
  expect(status(service)).toEqual({ phase: 'inactive' });
  service.command(target, schedule);
  service.command(target, { kind: 'cancel' });
  await vi.advanceTimersByTimeAsync(401);
  expect(render).toHaveBeenCalledTimes(1);
});

it('accepts only an output configuration, never a user delivery path or approval', () => {
  expect(IdleRenderActionSchema.safeParse(schedule).success).toBe(true);
  expect(IdleRenderActionSchema.safeParse({ ...schedule, outputPath: 'C:/original.mp4' }).success).toBe(false);
  expect(IdleRenderActionSchema.safeParse({ ...schedule, overwrite: true }).success).toBe(false);
});
