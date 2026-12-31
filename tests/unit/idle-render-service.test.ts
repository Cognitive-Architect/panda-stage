import { afterEach, expect, it, vi } from 'vitest';
import { IdleRenderService } from '../../src/main/services/IdleRenderService';
import type { IdleProgress, IdleRenderResult } from '../../src/main/services/ExportService';
import { IdleRenderActionSchema } from '../../src/shared/export-idle';
import { ExportResourceResponseSchema } from '../../src/shared/export-resources';
import { buildProject, IDS } from './domain/testProject';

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

it('prepares changed speech, both sides of contact and the recent alternate shot from the current revision', async () => {
  vi.useFakeTimers();
  let project = buildProject();
  const shot = project.shots[0]!;
  const alternate = { ...structuredClone(shot), id: crypto.randomUUID() };
  project.shots.push(alternate);
  shot.dialogues = [{ id: crypto.randomUUID(), characterId: IDS.character, voiceProfileId: IDS.voiceProfile,
    subtitleStyleId: IDS.subtitle, startMs: 100, endMs: 300, text: '刚才' }];
  shot.layers[2]!.endEffectorLocks = [{ id: crypto.randomUUID(), boneId: crypto.randomUUID(), space: 'character',
    target: { x: 1, y: 1 }, activeRange: { startMs: 1000, endMs: 1700 } }];
  const here = { ...target, projectId: project.id };
  let revision = here.revision;
  const observed: unknown[] = [];
  const service = new IdleRenderService(async work => {
    observed.push([work.revision, work.nearby]);
    return ready;
  }, () => true, () => ({ project, revision, openInstanceId: here.instanceId, dirty: true }));
  const focus = { shotId: shot.id, timeMs: 990 };
  const other = { shotId: alternate.id, timeMs: 1750 };
  service.command(here, { ...schedule, hints: { focus, followEditor: true } });
  service.command(here, { kind: 'focus', focus: other });
  service.command(here, { kind: 'focus', focus });
  project = structuredClone(project);
  project.shots[0]!.dialogues[0]!.text = '此刻';
  service.changed(here.root, here.projectId, here.instanceId, ++revision);
  await vi.advanceTimersByTimeAsync(400);
  expect(observed).toEqual([[revision, [
    ...[100, 299, 958, 1042].map(timeMs => ({ shotId: shot.id, timeMs })), other,
  ]]]);
  service.stop();
});

it('warms the frames adjacent to a hand change inside a long shared grip', async () => {
  vi.useFakeTimers();
  const project = buildProject();
  const shot = project.shots[0]!;
  const prop = shot.layers[1]!;
  const hold = (graspFrame: number, releaseFrame: number) => ({ graspFrame, releaseFrame,
    actorId: crypto.randomUUID(), handId: crypto.randomUUID(), markId: crypto.randomUUID() });
  prop.contactPasses = [{ kind: 'handoff', shotId: shot.id, layerId: prop.id, startMs: 417, endMs: 3333,
    positions: [], parents: [], locks: [], createdMotion: false,
    handoffTiming: { first: hold(10, 55), second: hold(38, 72), leadSwitchFrame: 46,
      flightEndFrame: 80, releaseMode: 'place', depthMode: 'preserve' } }];
  const observed: number[] = [];
  const service = new IdleRenderService(async work => {
    observed.push(...(work.nearby ?? []).map(point => point.timeMs));
    return ready;
  }, () => true, () => ({ project, revision: target.revision, openInstanceId: target.instanceId, dirty: false }));
  service.command({ ...target, projectId: project.id }, { ...schedule,
    hints: { focus: { shotId: shot.id, timeMs: 1917 }, followEditor: true } });
  await vi.advanceTimersByTimeAsync(400);
  expect(observed).toEqual([1875, 1958]);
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

it('holds an opted-in task while foreground playback is active, even without audio or further input', async () => {
  vi.useFakeTimers();
  let finish!: () => void;
  let signal!: AbortSignal;
  const render = vi.fn(async (_work, current: AbortSignal) => {
    signal = current;
    if (render.mock.calls.length === 1) await new Promise<void>(resolve => { finish = resolve; });
    return ready;
  });
  const service = new IdleRenderService(render, () => true);
  service.setForeground(target, true);
  service.command(target, schedule);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(render).not.toHaveBeenCalled();
  service.setForeground(target, false);
  await vi.advanceTimersByTimeAsync(400);
  expect(render).toHaveBeenCalledTimes(1);
  service.setForeground(target, true);
  expect(signal.aborted).toBe(true);
  finish();
  await vi.advanceTimersByTimeAsync(2_000);
  service.setForeground({ ...target, instanceId: 6 }, false);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(render).toHaveBeenCalledTimes(1);
  expect(status(service)).toMatchObject({ phase: 'waiting', interruptions: 1 });
  service.setForeground(target, false);
  await vi.advanceTimersByTimeAsync(400);
  expect(render).toHaveBeenCalledTimes(2);
  expect(status(service)).toMatchObject({ phase: 'ready', result: ready });
  service.stop();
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
  const liveStatus = current();
  if (!('timing' in liveStatus)) throw new Error('The active idle task must report timing.');
  const workbench = ExportResourceResponseSchema.parse({ kind: 'idle', data: liveStatus });
  expect(workbench).toMatchObject({ kind: 'idle', data: {
    interruptions: 1, journaledPrefixFrames: 3, timing: liveStatus.timing,
  } });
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

it('disowns both ready and paused raster evidence without resetting the idle plan or taking a manual pause away', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const project = buildProject();
  const workTarget = { ...target, projectId: project.id };
  const snapshot = { project, revision: workTarget.revision, openInstanceId: workTarget.instanceId, dirty: false };
  let finish!: () => void;
  let active!: AbortSignal;
  const render = vi.fn(async (_: unknown, signal: AbortSignal, report: IdleProgress) => {
    active = signal;
    report(9, 90, 7, { identity: 'route-' + render.mock.calls.length, limit: 0 });
    await new Promise<void>(resolve => { finish = resolve; });
    report(90, 90, 90);
    return ready;
  });
  const service = new IdleRenderService(render, () => true, () => snapshot);
  const current = () => service.command(workTarget, { kind: 'status' });
  const scope = { kind: 'shot' as const, shotId: project.shots[0]!.id };
  service.command(workTarget, { ...schedule, scope });
  await vi.advanceTimersByTimeAsync(400);
  await vi.advanceTimersByTimeAsync(10);
  finish();
  await vi.advanceTimersByTimeAsync(0);
  expect(current()).toMatchObject({ phase: 'ready', result: ready, journaledPrefixFrames: 90, timing: { finishedAttemptMs: 10 } });

  service.rendererInvalidated();
  expect(current()).toMatchObject({ phase: 'waiting', mode: 'full', scope, completedFrames: 0, totalFrames: 0,
    interruptions: 0, timing: { finishedAttemptMs: 10 } });
  expect(current()).not.toHaveProperty('result');
  expect(current()).not.toHaveProperty('journaledPrefixFrames');
  await vi.advanceTimersByTimeAsync(400);
  expect(render).toHaveBeenCalledTimes(2);
  expect(current()).toMatchObject({ phase: 'rendering', journaledPrefixFrames: 7 });

  service.rendererInvalidated();
  expect(active.aborted).toBe(true);
  expect(current()).toMatchObject({ phase: 'waiting', completedFrames: 0, interruptions: 1 });
  finish();
  await vi.advanceTimersByTimeAsync(1);
  // Neither a late progress callback nor a completed old-route result comes back.
  expect(current()).not.toHaveProperty('result');
  expect(current()).not.toHaveProperty('journaledPrefixFrames');
  await vi.advanceTimersByTimeAsync(400);
  expect(render).toHaveBeenCalledTimes(3);
  expect(current()).toHaveProperty('journaledPrefixFrames', 7);

  service.command(workTarget, { kind: 'pause' });
  expect(current()).toMatchObject({ phase: 'paused', completedFrames: 7 });
  service.rendererInvalidated();
  expect(current()).toMatchObject({ phase: 'paused', completedFrames: 0, totalFrames: 0, interruptions: 2 });
  expect(current()).not.toHaveProperty('journaledPrefixFrames');
  finish();
  await vi.advanceTimersByTimeAsync(2000);
  expect(render).toHaveBeenCalledTimes(3);
  expect(current()).toMatchObject({ phase: 'paused', timing: { finishedAttemptMs: 10 } });
  service.command(workTarget, { kind: 'resume' });
  await vi.advanceTimersByTimeAsync(400);
  expect(render).toHaveBeenCalledTimes(4);
  service.stop();
  finish();
  await vi.advanceTimersByTimeAsync(1);
});

it('charges only sealed predicted slots, shrinks after unused windows, and resumes normal idle work after foreground release', async () => {
  vi.useFakeTimers();
  const project = buildProject();
  const anchor = project.shots[0]!.id;
  const next = '10000000-0000-4000-8000-000000000001';
  const previous = '10000000-0000-4000-8000-000000000002';
  const unrelated = '10000000-0000-4000-8000-000000000003';
  const limits: (number | undefined)[] = [];
  let end!: () => void;
  const service = new IdleRenderService(async (work, signal, report) => {
    limits.push(work.predictionLimit);
    report(1, 90);
    await new Promise<void>(resolve => { end = resolve; });
    signal.throwIfAborted();
    return ready;
  }, () => true);
  const event = (shotId: string, slot: number) => ({ kind: 'predicted-write' as const,
    projectRoot: target.root, projectId: target.projectId, openInstanceId: target.instanceId, revision: target.revision,
    anchorShotId: anchor, shotId, fromFrame: 0, slot, frames: 12, digest: 'bytes-' + slot, key: 'key-' + slot,
  });
  service.command(target, { ...schedule, hints: { followEditor: true, focus: { shotId: anchor, timeMs: 0 } } });
  await vi.advanceTimersByTimeAsync(400);
  service.predictionSlot(event(next, 1));
  service.predictionSlot(event(previous, 2));
  service.predictionSlot({ ...event(next, 1), kind: 'foreground-read', openInstanceId: 999 });
  service.predictionSlot({ ...event(next, 1), kind: 'foreground-read', digest: 'changed' });
  expect(status(service)).toMatchObject({ prediction: { pendingSlots: 2, hitSlots: 0, unusedSlots: 0 } });
  // Global cache allocation can overwrite a physical slot even from
  // an unrelated, shotless compatibility job; it is never a prediction hit.
  service.predictionSlot({ ...event(next, 1), kind: 'slot-write', shotId: undefined,
    projectRoot: 'D:/b', key: 'replacement', digest: 'replacement-bytes' });
  expect(status(service)).toMatchObject({ prediction: { pendingSlots: 1, unusedSlots: 1, limit: 1 } });
  service.setForeground(target, true);
  service.command(target, { kind: 'focus', focus: { shotId: unrelated, timeMs: 0 } });
  expect(status(service)).toMatchObject({ phase: 'waiting', prediction: { limit: 0, pendingSlots: 0, unusedSlots: 2, unusedFrames: 24 } });
  end();
  await vi.advanceTimersByTimeAsync(2000);
  expect(limits).toEqual([2]);
  service.setForeground(target, false);
  await vi.advanceTimersByTimeAsync(400);
  expect(limits).toEqual([2, 0]);
  end();
  await vi.advanceTimersByTimeAsync(0);
  expect(status(service)).toMatchObject({ phase: 'ready', prediction: { limit: 0, unusedSlots: 2 } });
  service.stop();
});

it('holds idle prediction on low or unknown resources, drains safely and resumes above recovery threshold', async () => {
  vi.useFakeTimers();
  const mib = 1024 * 1024;
  let diskBytes: number | null = null;
  let memoryBytes = 1024 * mib;
  let progress!: IdleProgress;
  let signal!: AbortSignal;
  let settle!: () => void;
  const render = vi.fn(async (_work, current: AbortSignal, report: IdleProgress) => {
    signal = current; progress = report;
    await new Promise<void>(resolve => { settle = resolve; });
    return ready;
  });
  const service = new IdleRenderService(render, () => true, undefined, async () => ({ diskBytes, memoryBytes }));
  service.command(target, schedule);
  await vi.advanceTimersByTimeAsync(400);
  expect(status(service)).toMatchObject({ phase: 'waiting', pressure: { state: 'unknown', diskBytes: null } });
  expect(render).not.toHaveBeenCalled();
  diskBytes = 400 * mib;
  await vi.advanceTimersByTimeAsync(400);
  expect(status(service)).toMatchObject({ pressure: { state: 'low-disk' } });
  diskBytes = 600 * mib;
  await vi.advanceTimersByTimeAsync(400);
  expect(status(service)).toMatchObject({ pressure: { state: 'recovering' } });
  diskBytes = 900 * mib;
  await vi.advanceTimersByTimeAsync(400);
  expect(render).toHaveBeenCalledTimes(1);
  memoryBytes = 400 * mib;
  progress(7, 90);
  await vi.advanceTimersByTimeAsync(0);
  expect(status(service)).toMatchObject({ phase: 'waiting', pressure: { state: 'low-memory' }, completedFrames: 0 });
  expect(signal.aborted).toBe(true);
  memoryBytes = 900 * mib;
  await vi.advanceTimersByTimeAsync(800);
  expect(render).toHaveBeenCalledTimes(1);
  settle();
  await vi.advanceTimersByTimeAsync(400);
  expect(render).toHaveBeenCalledTimes(2);
  service.stop();
  settle();
});

it.each([0, 65536])('reports only confirmed pixel cache bytes (%i) after low-disk cleanup and preserves the frozen schedule', async cacheBytes => {
  vi.useFakeTimers();
  let diskBytes = 300 * 1024 ** 2;
  const render = vi.fn(async () => ready);
  const reclaim = vi.fn(async () => ({ expiredCandidates: 2, cacheBytes }));
  const service = new IdleRenderService(render, () => true, undefined,
    async () => ({ diskBytes, memoryBytes: 1024 ** 3 }), reclaim);
  service.command(target, schedule);
  await vi.advanceTimersByTimeAsync(800);
  expect(render).not.toHaveBeenCalled();
  expect(reclaim).toHaveBeenCalledTimes(1);
  const result = ExportResourceResponseSchema.parse({ kind: 'idle', data: status(service) });
  expect(result).toMatchObject({ data: { reclaimed: { expiredCandidates: 2, cacheBytes,
    cacheStatus: cacheBytes ? 'removed-owned-pixels' : 'not-removed' } } });
  diskBytes = 1024 ** 3;
  await vi.advanceTimersByTimeAsync(1200);
  expect(render).toHaveBeenCalledTimes(1);
  expect(render).toHaveBeenCalledWith(expect.objectContaining({ plan: expect.objectContaining({ mode: 'full', scope: schedule.scope }) }),
    expect.anything(), expect.anything());
  service.command(target, { kind: 'cancel' });
});

it('reclaims actual low-disk pressure after the native attempt drains, once per episode, and never for unknown telemetry', async () => {
  vi.useFakeTimers();
  const mib = 1024 * 1024;
  let diskBytes: number | null = 900 * mib;
  let progress!: IdleProgress;
  let settle!: () => void;
  let reclaimFinished!: () => void;
  const render = vi.fn(async (_work, _signal: AbortSignal, report: IdleProgress) => {
    progress = report;
    await new Promise<void>(resolve => { settle = resolve; });
    return ready;
  });
  const reclaim = vi.fn(async () => {
    await new Promise<void>(resolve => { reclaimFinished = resolve; });
    return { expiredCandidates: 1 };
  });
  const service = new IdleRenderService(render, () => true, undefined, async () => ({ diskBytes, memoryBytes: 900 * mib }), reclaim);
  service.command(target, schedule);
  await vi.advanceTimersByTimeAsync(400);
  expect(render).toHaveBeenCalledTimes(1);
  diskBytes = 400 * mib;
  progress(7, 90);
  await vi.advanceTimersByTimeAsync(0);
  expect(reclaim).not.toHaveBeenCalled();
  settle();
  await vi.advanceTimersByTimeAsync(0);
  expect(reclaim).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(800);
  expect(render).toHaveBeenCalledTimes(1);
  reclaimFinished();
  await vi.advanceTimersByTimeAsync(400);
  expect(status(service)).toMatchObject({ reclaimed: { expiredCandidates: 1, cacheBytes: 0, cacheStatus: 'unsupported-no-exclusive-owner' } });
  expect(reclaim).toHaveBeenCalledTimes(1);
  diskBytes = null;
  await vi.advanceTimersByTimeAsync(400);
  expect(reclaim).toHaveBeenCalledTimes(1);
  diskBytes = 900 * mib;
  await vi.advanceTimersByTimeAsync(400);
  expect(render).toHaveBeenCalledTimes(2);
  service.stop();
  settle();
});

it('retries the interrupted low-disk step once the editor is idle again, without losing earlier cleanup', async () => {
  vi.useFakeTimers();
  let interrupt = true;
  const reclaim = vi.fn(async (_target: unknown, canContinue: () => boolean) => {
    if (interrupt) {
      service.activity();
      expect(canContinue()).toBe(false);
      interrupt = false;
      return { expiredCandidates: 1, cacheBytes: 0 };
    }
    return { expiredCandidates: 0, cacheBytes: 1234 };
  });
  const service: IdleRenderService = new IdleRenderService(async () => ready, () => true, undefined,
    async () => ({ memoryBytes: 1024 ** 3, diskBytes: 300 * 1024 ** 2 }), reclaim);
  service.command(target, schedule);
  await vi.advanceTimersByTimeAsync(2000);
  expect(reclaim).toHaveBeenCalledTimes(2);
  expect(status(service)).toMatchObject({ reclaimed: { expiredCandidates: 1, cacheBytes: 1234 } });
  service.stop();
});

it.each(['cancel', 'foreground', 'switch'] as const)('stops low-disk cleanup admission when %s changes during a delayed phase', async transition => {
  vi.useFakeTimers();
  let release!: () => void;
  const nextCleanup = vi.fn();
  const reclaim = vi.fn(async (_target: unknown, canContinue: () => boolean) => {
    expect(canContinue()).toBe(true);
    await new Promise<void>(resolve => { release = resolve; });
    if (canContinue()) nextCleanup();
    return { expiredCandidates: 0 };
  });
  const render = vi.fn(async () => ready);
  const mib = 1024 * 1024;
  const service = new IdleRenderService(render, () => true, undefined,
    async () => ({ memoryBytes: 900 * mib, diskBytes: 400 * mib }), reclaim);
  service.command(target, schedule);
  await vi.advanceTimersByTimeAsync(400);
  expect(reclaim).toHaveBeenCalledTimes(1);
  if (transition === 'cancel') service.command(target, { kind: 'cancel' });
  else if (transition === 'foreground') service.setForeground(target, true);
  else service.command({ ...target, instanceId: target.instanceId + 1 }, schedule);
  release();
  await vi.advanceTimersByTimeAsync(0);
  expect(nextCleanup).not.toHaveBeenCalled();
  service.stop();
});

it('prepares a contiguous stable scope while an on-stage line is waiting for recording, and resumes the project after a deliberate speech disable', async () => {
  vi.useFakeTimers();
  let project = buildProject();
  const waiting = project.shots[0]!;
  waiting.dialogues = [{ id: crypto.randomUUID(), characterId: IDS.character, voiceProfileId: IDS.voiceProfile,
    subtitleStyleId: IDS.subtitle, speakerLayerId: IDS.layerChar, startMs: 100, endMs: 400, text: '等待录音' }];
  const stable = { ...structuredClone(waiting), id: crypto.randomUUID(), name: '稳定镜头',
    dialogues: waiting.dialogues.map(line => ({ ...line, id: crypto.randomUUID(), voiceContext: 'thought' as const })) };
  project.shots.push(stable);
  let revision = 1;
  const here = { ...target, projectId: project.id, revision };
  const render = vi.fn(async () => ready);
  const service = new IdleRenderService(render, () => true, () => ({
    project, revision, openInstanceId: here.instanceId, dirty: true,
  }));
  try {
    service.command(here, { ...schedule, hints: { followEditor: true, focus: { shotId: waiting.id, timeMs: 0 } } });
    await vi.advanceTimersByTimeAsync(400);
    expect(render.mock.calls).toHaveLength(1);
    expect(render).toHaveBeenLastCalledWith(expect.objectContaining({ plan: expect.objectContaining({
      scope: { kind: 'range', startMs: 3000, endMs: 6000 },
    }) }), expect.any(AbortSignal), expect.any(Function));
    const first = service.command(here, { kind: 'status' });
    expect(ExportResourceResponseSchema.parse({ kind: 'idle', data: first })).toMatchObject({ data: {
      scope: { kind: 'project' }, preparingScope: { kind: 'range', startMs: 3000, endMs: 6000 },
      waitingRecordingShots: 1, phase: 'partial', completedFrames: 90, result: { reason: 'awaiting-recording' },
    } });
    expect(project.shots[0]!.dialogues[0]).not.toHaveProperty('audioClipId');

    project = structuredClone(project);
    project.shots[0]!.dialogues[0]!.autoSpeechDisabled = true;
    service.changed(here.root, here.projectId, here.instanceId, ++revision);
    await vi.advanceTimersByTimeAsync(400);
    expect(render).toHaveBeenLastCalledWith(expect.objectContaining({ revision, plan: expect.objectContaining({
      scope: { kind: 'project' },
    }) }), expect.any(AbortSignal), expect.any(Function));
    const resumed = service.command({ ...here, revision }, { kind: 'status' });
    expect(resumed).toMatchObject({ phase: 'ready' });
    expect(resumed).not.toHaveProperty('preparingScope');
    expect(resumed).not.toHaveProperty('waitingRecordingShots');
  } finally { service.stop(); }
});

it('does not dispatch an automatic project preparation when all native shots wait for recording, but keeps explicit shot preparation available', async () => {
  vi.useFakeTimers();
  const project = buildProject();
  project.shots[0]!.dialogues = [{ id: crypto.randomUUID(), characterId: IDS.character, voiceProfileId: IDS.voiceProfile,
    subtitleStyleId: IDS.subtitle, speakerLayerId: IDS.layerChar, startMs: 100, endMs: 400, text: '等待录音' }];
  const here = { ...target, projectId: project.id };
  const render = vi.fn(async () => ready);
  const service = new IdleRenderService(render, () => true, () => ({
    project, revision: here.revision, openInstanceId: here.instanceId, dirty: true,
  }));
  try {
    service.command(here, schedule);
    await vi.advanceTimersByTimeAsync(400);
    expect(render).not.toHaveBeenCalled();
    expect(service.command(here, { kind: 'status' })).toMatchObject({
      phase: 'skipped', waitingRecordingShots: 1, result: { reason: 'awaiting-recording' },
    });
    service.command(here, { ...schedule, scope: { kind: 'shot', shotId: IDS.shot } });
    await vi.advanceTimersByTimeAsync(400);
    expect(render).toHaveBeenCalledTimes(1);
    expect(service.command(here, { kind: 'status' })).toMatchObject({ phase: 'ready', scope: { kind: 'shot', shotId: IDS.shot } });
  } finally { service.stop(); }
});
