import { afterEach, expect, it, vi } from 'vitest';
import { IdleRenderService } from '../../src/main/services/IdleRenderService';
import type { IdleProgress, IdleRenderResult } from '../../src/main/services/ExportService';
import { IdleRenderActionSchema } from '../../src/shared/export-idle';
import { buildProject } from './domain/testProject';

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

it('separates interrupted preparation and drain from completed work and counts an owned whole-track hit as ready', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  let settle!: () => void;
  const render = vi.fn(async () => {
    await new Promise<void>(resolve => { settle = resolve; });
    return { ...ready, renderedFrames: 0, encoderInputFrames: 0, encodedReuseFrames: ready.totalFrames };
  });
  const service = new IdleRenderService(render, () => true);
  service.command(target, schedule);
  await vi.advanceTimersByTimeAsync(435);
  expect(render).toHaveBeenCalledTimes(1);
  service.activity();
  expect(status(service)).toMatchObject({ timing: { finishedAttemptMs: 0, interruptedAttemptMs: 0 } });
  await vi.advanceTimersByTimeAsync(12);
  settle();
  await vi.advanceTimersByTimeAsync(400);
  expect(render).toHaveBeenCalledTimes(2);
  expect(status(service)).toMatchObject({ completedFrames: 0, interruptions: 1,
    timing: { finishedAttemptMs: 0, interruptedAttemptMs: 47, lastInterruptDrainMs: 12 } });
  await vi.advanceTimersByTimeAsync(50);
  settle();
  await vi.advanceTimersByTimeAsync(0);
  expect(status(service)).toMatchObject({ phase: 'ready', completedFrames: 90, totalFrames: 90,
    result: { renderedFrames: 0, encodedReuseFrames: 90 },
    timing: { finishedAttemptMs: 50, interruptedAttemptMs: 47, skippedOrFailedMs: 0, lastInterruptDrainMs: 12 } });
  service.command(target, schedule);
  expect(status(service)).toMatchObject({ timing: { finishedAttemptMs: 0, interruptedAttemptMs: 0 } });
  expect(status(service)).not.toHaveProperty('timing.lastInterruptDrainMs');
  service.stop();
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

it('keeps an already rendering shot across a later content edit, but invalidates on a scoped change', async () => {
  vi.useFakeTimers();
  const project = buildProject();
  const first = project.shots[0]!;
  const later = { ...first, id: '30000000-0000-4000-8000-000000000099', name: 'Later',
    layers: [], backgroundLayerId: null };
  let snapshot = { project: { ...project, shots: [first, later] }, openInstanceId: target.instanceId,
    revision: target.revision, dirty: false };
  const workTarget = { ...target, projectId: project.id };
  let finish!: () => void;
  let running!: AbortSignal;
  const render = vi.fn(async (_work: unknown, signal: AbortSignal, report: (completed: number, total: number) => void) => {
    running = signal;
    report(7, 90);
    await new Promise<void>(resolve => { finish = resolve; });
    return ready;
  });
  const service = new IdleRenderService(render, () => true, () => snapshot);
  const edit = (nextProject: typeof project) => {
    snapshot = { ...snapshot, project: nextProject, revision: snapshot.revision + 1, dirty: true };
    service.changed(workTarget.root, project.id, workTarget.instanceId, snapshot.revision);
  };
  const current = () => service.command(workTarget, { kind: 'status' });
  service.command(workTarget, { ...schedule, scope: { kind: 'shot', shotId: first.id } });
  await vi.advanceTimersByTimeAsync(400);

  const editedLater = { ...later, layers: [{ ...first.layers[0]!, id: '40000000-0000-4000-8000-000000000099', x: 420 }] };
  edit({ ...project, shots: [first, editedLater], updatedAt: '2026-01-02T00:00:00.000Z' });
  expect(running.aborted).toBe(false);
  expect(current()).toMatchObject({ phase: 'rendering', revision: 2, completedFrames: 7, interruptions: 0 });
  finish();
  await vi.advanceTimersByTimeAsync(400);
  expect(render).toHaveBeenCalledTimes(1);
  expect(current()).toMatchObject({ phase: 'ready', revision: 2, result: ready });

  edit({ ...project, shots: [{ ...first, layers: first.layers.slice(1), backgroundLayerId: null }, editedLater] });
  expect(current()).toMatchObject({ phase: 'waiting', revision: 3, completedFrames: 0 });
  expect(current()).not.toHaveProperty('result');
  service.stop();
});

it('starts over for the same cross-shot edit during preflight and for a changed project clock during rendering', async () => {
  vi.useFakeTimers();
  const project = buildProject();
  const first = project.shots[0]!;
  const later = { ...first, id: '30000000-0000-4000-8000-000000000099',
    name: 'Later', layers: [], backgroundLayerId: null };
  const workTarget = { ...target, projectId: project.id };
  let snapshot = { project: { ...project, shots: [first, later] }, openInstanceId: target.instanceId,
    revision: target.revision, dirty: false };
  let finish!: () => void;
  let running!: AbortSignal;
  const render = vi.fn(async (_work: unknown, signal: AbortSignal, report: (completed: number, total: number) => void) => {
    running = signal;
    if (snapshot.revision > 1) report(7, 90);
    await new Promise<void>(resolve => { finish = resolve; });
    return ready;
  });
  const service = new IdleRenderService(render, () => true, () => snapshot);
  const editLater = (edited: typeof later) => {
    snapshot = { ...snapshot, project: { ...project, shots: [first, edited] },
      revision: snapshot.revision + 1, dirty: true };
    service.changed(workTarget.root, project.id, workTarget.instanceId, snapshot.revision);
  };
  service.command(workTarget, { ...schedule, scope: { kind: 'shot', shotId: first.id } });
  await vi.advanceTimersByTimeAsync(400);
  editLater({ ...later, name: 'Edited later' });
  expect(running.aborted).toBe(true);
  finish();
  await vi.advanceTimersByTimeAsync(400);
  expect(render).toHaveBeenCalledTimes(2);

  editLater({ ...later, durationMs: later.durationMs + 100 });
  expect(running.aborted).toBe(true);
  expect(service.command(workTarget, { kind: 'status' })).toMatchObject({ phase: 'waiting', revision: 3 });
  finish();
  service.stop();
});

it('keeps only the journalled prefix after input and a later-shot edit, yields to foreground, and invalidates shared edits', async () => {
  vi.useFakeTimers();
  const project = buildProject();
  const first = project.shots[0]!;
  const later = { ...first, id: '30000000-0000-4000-8000-000000000099', name: 'Later',
    layers: [], backgroundLayerId: null };
  const workTarget = { ...target, projectId: project.id };
  let snapshot = { project: { ...project, shots: [first, later] }, openInstanceId: target.instanceId,
    revision: target.revision, dirty: false };
  let available = true;
  let settle!: () => void;
  let active!: AbortSignal;
  let progress!: IdleProgress;
  const render = vi.fn(async (work: { revision: number }, signal: AbortSignal, report: typeof progress) => {
    active = signal;
    progress = report;
    if (work.revision === 1) report(4, 12, 3, { identity: 'same', limit: 0 });
    await new Promise<void>(resolve => { settle = resolve; });
    report(9, 12, 9);
    return ready;
  });
  const service = new IdleRenderService(render, () => available, () => snapshot);
  const current = () => service.command(workTarget, { kind: 'status' });
  const edit = (next: typeof project) => {
    snapshot = { ...snapshot, project: next, revision: snapshot.revision + 1, dirty: true };
    service.changed(workTarget.root, project.id, workTarget.instanceId, snapshot.revision);
  };
  service.command(workTarget, { ...schedule, scope: { kind: 'shot', shotId: first.id } });
  await vi.advanceTimersByTimeAsync(400);
  expect(current()).toMatchObject({ phase: 'rendering', completedFrames: 4, totalFrames: 12 });

  available = false;
  service.activity();
  expect(active.aborted).toBe(true);
  const editedLater = { ...later, layers: [{ ...first.layers[0]!, id: '40000000-0000-4000-8000-000000000099', x: 420 }] };
  edit({ ...project, shots: [first, editedLater] });
  settle();
  await vi.advanceTimersByTimeAsync(1000);
  expect(render).toHaveBeenCalledTimes(1);
  expect(current()).toMatchObject({ phase: 'waiting', revision: 2, completedFrames: 3, totalFrames: 12, interruptions: 1, journaledPrefixFrames: 3 });
  available = true;
  await vi.advanceTimersByTimeAsync(400);
  expect(render).toHaveBeenCalledTimes(2);
  expect(render.mock.calls[1]?.[0]).toMatchObject({ revision: 2 });

  expect(current()).toMatchObject({ phase: 'preparing', completedFrames: 3 });
  progress(1, 12, 1, { identity: 'same', limit: 3 });
  expect(current()).toMatchObject({ phase: 'rendering', completedFrames: 3 });
  service.activity();
  edit({ ...project, shots: [first, { ...editedLater, name: '再改后镜' }] });
  expect(current()).toMatchObject({ phase: 'waiting', revision: 3, completedFrames: 3, interruptions: 2 });
  settle();
  await vi.advanceTimersByTimeAsync(400);
  progress(1, 12, 1, { identity: 'same', limit: 3 });
  expect(current()).toMatchObject({ completedFrames: 3 });
  // A failed read shortens the prefix, even before a replacement frame is captured.
  progress(1, 12, 1, { identity: 'same', limit: 1 });
  expect(current()).toMatchObject({ completedFrames: 1 });
  progress(0, 12, 0, { identity: 'different-renderer', limit: 3 });
  expect(current()).toMatchObject({ completedFrames: 0 });
  progress(3, 12, 3, { identity: 'different-renderer', limit: 3 });

  edit({ ...project, assets: project.assets.map(asset => ({ ...asset, name: asset.name + ' 更新' })), shots: [first, editedLater] });
  expect(current()).toMatchObject({ phase: 'waiting', revision: 4, completedFrames: 0 });
  expect(current()).not.toHaveProperty('journaledPrefixFrames');
  settle();
  service.stop();
});
