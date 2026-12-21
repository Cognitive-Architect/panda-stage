import { setImmediate } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import type { ExportRenderFrameRequest } from '../../src/shared/export-types';
import { ExportFrameLookahead, scheduleFrameHelper, startFrameHelpers } from '../../src/main/services/export-frame-lookahead';
import type { FrameRenderer } from '../../src/main/services/ExportService';

const frame = (frameIndex: number) => ({ jobId: 'movie', frameIndex, timeMs: frameIndex * 40 });
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { resolve, promise };
}
function fixture() {
  const controller = new AbortController();
  const renderFrame = vi.fn(async (request: ExportRenderFrameRequest) => ({
    ...request, width: 2, height: 2, rgbaAttemptId: 'test', rgbaBytes: new Uint8Array(16),
  }));
  const releaseJob = vi.fn();
  const worker: FrameRenderer = { loadProbe: vi.fn(), cancelJob: vi.fn(), releaseJob, renderFrame };
  const load = vi.fn(async () => {});
  const pair = new ExportFrameLookahead(worker, 'movie', controller.signal, load);
  return { pair, worker, renderFrame, load, releaseJob, controller };
}

it('starts eligible windows together before drawing and retires them if cancelled during planning', async () => {
  const controller = new AbortController(), init = deferred();
  const primary: FrameRenderer = { loadFormal: vi.fn(), loadProbe: vi.fn(), renderFrame: vi.fn(),
    cancelJob: vi.fn(), visualCacheIdentity: 'stable', supportsRawRgba: true };
  const workers = [1, 2].map(() => ({ ...primary, prepareJob: vi.fn(() => init.promise), releaseJob: vi.fn() }));
  const acquire = vi.fn((index: 1 | 2) => workers[index - 1]);
  const load = vi.fn(async () => {});
  const options = { primary, signal: controller.signal, jobId: 'movie', fps: 24, acquire, load };
  expect(startFrameHelpers({ ...options, remaining: 21 })).toBeUndefined();
  expect(acquire).not.toHaveBeenCalled();
  const group = startFrameHelpers({ ...options, remaining: 120 });
  for (const worker of workers) expect(worker.prepareJob).toHaveBeenCalledTimes(1);
  controller.abort();
  init.resolve();
  await setImmediate();
  group?.close();
  for (const worker of workers) expect(worker.releaseJob).toHaveBeenCalledExactlyOnceWith('movie');
  expect(load).not.toHaveBeenCalled();
});

it('reconsiders a busy machine after two seconds of footage, without starting another renderer for the tail', () => {
  const helper: FrameRenderer = { loadFormal: vi.fn(), loadProbe: vi.fn(), renderFrame: vi.fn(),
    cancelJob: vi.fn(), supportsRawRgba: true, visualCacheIdentity: 'same' };
  const acquire = vi.fn<() => FrameRenderer | undefined>().mockReturnValueOnce(undefined).mockReturnValue(helper);
  const check = scheduleFrameHelper(acquire, { ...helper }, 24);
  expect(check(150)).toBeUndefined();
  expect(check(103)).toBeUndefined();
  expect(acquire).toHaveBeenCalledTimes(1);
  expect(check(102)).toBe(helper);
  expect(scheduleFrameHelper(acquire, helper, 24)(16)).toBeUndefined();
  expect(acquire).toHaveBeenCalledTimes(2);
  expect(scheduleFrameHelper(acquire, { ...helper, visualCacheIdentity: 'changed' }, 24)(150)).toBeUndefined();
});

it('starts the third frame on the free renderer while the second frame is still being drawn', async () => {
  const { pair, worker, renderFrame } = fixture();
  const primary = { ...worker, renderFrame: vi.fn(renderFrame.getMockImplementation()!) };
  const wait = deferred();
  const original = renderFrame.getMockImplementation()!;
  renderFrame.mockImplementationOnce(async request => { await wait.promise; return original(request); });
  await setImmediate();
  expect((await pair.capture(frame(0), primary, frame(1))).frameIndex).toBe(0);
  const second = pair.capture(frame(1), primary, frame(2));
  await setImmediate();
  expect(primary.renderFrame.mock.calls.map(([row]) => row.frameIndex)).toEqual([0, 2]);
  expect(pair.holdsPrimary).toBe(true);
  wait.resolve();
  expect((await second).frameIndex).toBe(1);
  expect((await pair.capture(frame(2), primary, frame(3))).frameIndex).toBe(2);
  expect(pair.holdsPrimary).toBe(false);
  expect((await pair.capture(frame(3), primary)).frameIndex).toBe(3);
  expect(renderFrame.mock.calls.map(([row]) => row.frameIndex)).toEqual([1, 3]);
  pair.close();
});

it('drains a predicted primary frame before retrying a failed helper on that renderer', async () => {
  const { pair, worker, renderFrame } = fixture();
  const wait = deferred();
  const primaryReady = deferred();
  const original = renderFrame.getMockImplementation()!;
  const primary = { ...worker, renderFrame: vi.fn(async (request: ExportRenderFrameRequest) => {
    if (request.frameIndex === 2) await primaryReady.promise;
    return original(request);
  }) };
  await setImmediate();
  renderFrame.mockImplementationOnce(async () => { await wait.promise; throw new Error('lost window'); });
  await pair.capture(frame(0), primary, frame(1));
  const next = pair.capture(frame(1), primary, frame(2));
  wait.resolve();
  await setImmediate();
  expect(primary.renderFrame.mock.calls.map(([row]) => row.frameIndex)).toEqual([0, 2]);
  primaryReady.resolve();
  expect((await next).frameIndex).toBe(1);
  expect(primary.renderFrame.mock.calls.map(([row]) => row.frameIndex)).toEqual([0, 2, 1]);
  pair.close();
});

it('accepts a single future frame and falls back on a failed secondary draw without taking another slot', async () => {
  const { pair, renderFrame, releaseJob } = fixture();
  await setImmediate();
  renderFrame.mockRejectedValueOnce(new Error('worker lost'));
  pair.offer(frame(1));
  pair.offer(frame(2));
  expect(await pair.take(frame(1))).toBeUndefined();
  pair.offer(frame(3));
  pair.close();
  expect(renderFrame).toHaveBeenCalledTimes(1);
  expect(releaseJob).toHaveBeenCalledExactlyOnceWith('movie');
});

it('discards a cancelled or skipped prediction without returning it for another job', async () => {
  const { pair, controller, releaseJob } = fixture();
  await setImmediate();
  pair.offer(frame(1));
  expect(pair.take({ ...frame(1), jobId: 'retry' })).toBeUndefined();
  controller.abort();
  expect(pair.take(frame(1))).toBeUndefined();
  expect(releaseJob).toHaveBeenCalledTimes(1);
  const second = fixture();
  await setImmediate();
  second.pair.offer(frame(5));
  expect(second.pair.take(frame(6))).toBeUndefined();
  expect(second.releaseJob).toHaveBeenCalledTimes(1);
});

it('does not reload a snapshot when an export stops during window preparation', async () => {
  const { controller, load, releaseJob } = fixture();
  controller.abort();
  await setImmediate();
  expect(load).not.toHaveBeenCalled();
  expect(releaseJob).toHaveBeenCalledExactlyOnceWith('movie');
});

it('keeps three windows busy, consumes in order and releases both helpers even on a slow middle draw', async () => {
  const { worker, pair, load } = fixture();
  pair.close();
  const middle = deferred();
  const trace: string[] = [];
  const window = (name: string) => ({ ...worker, releaseJob: vi.fn(), renderFrame: async (r: ExportRenderFrameRequest) => {
    trace.push(name + r.frameIndex);
    if (r.frameIndex === 1) await middle.promise;
    return worker.renderFrame(r);
  } });
  const a = window('A'), b = window('B'), c = window('C');
  const ahead = new ExportFrameLookahead(b, 'movie', new AbortController().signal, load, c);
  await setImmediate();
  expect((await ahead.capture(frame(0), a, frame(1), frame(2))).frameIndex).toBe(0);
  const second = ahead.capture(frame(1), a, frame(2), frame(3));
  await setImmediate();
  expect(trace).toEqual(['A0', 'B1', 'C2', 'A3']);
  middle.resolve();
  expect((await second).frameIndex).toBe(1);
  for (let i = 2; i < 7; i++) {
    const row = await ahead.capture(frame(i), a, i < 6 ? frame(i + 1) : undefined, i < 5 ? frame(i + 2) : undefined);
    expect(row.frameIndex).toBe(i);
  }
  expect(trace).toEqual(['A0', 'B1', 'C2', 'A3', 'B4', 'C5', 'A6']);
  ahead.close();
  for (const helper of [b, c]) expect(helper.releaseJob).toHaveBeenCalledExactlyOnceWith('movie');
  expect(a.releaseJob).not.toHaveBeenCalled();
});
