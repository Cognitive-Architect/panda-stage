import { setImmediate } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import type { ExportRenderFrameRequest } from '../../src/shared/export-types';
import { ExportFrameLookahead } from '../../src/main/services/export-frame-lookahead';
import type { FrameRenderer } from '../../src/main/services/ExportService';

const frame = (frameIndex: number) => ({ jobId: 'movie', frameIndex, timeMs: frameIndex * 40 });
function fixture() {
  const controller = new AbortController();
  const renderFrame = vi.fn(async (request: ExportRenderFrameRequest) => ({
    ...request, width: 2, height: 2, rgbaAttemptId: 'test', rgbaBytes: new Uint8Array(16),
  }));
  const releaseJob = vi.fn();
  const worker: FrameRenderer = { loadProbe: vi.fn(), cancelJob: vi.fn(), releaseJob, renderFrame };
  const load = vi.fn(async () => {});
  const pair = new ExportFrameLookahead(worker, 'movie', controller.signal, load);
  return { pair, renderFrame, load, releaseJob, controller };
}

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
