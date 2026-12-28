import { Worker } from 'node:worker_threads';
import { expect, it, vi } from 'vitest';
import { awaitAutoRigWorker } from '../../src/main/services/autorig/AutoRigWorkerClient';

it('terminates a live worker that stops replying and accepts a fresh retry', async () => {
  const stalled = new Worker('setInterval(() => {}, 1000)', { eval: true });
  await new Promise(resolve => stalled.once('online', resolve));
  const exited = new Promise(resolve => stalled.once('exit', resolve));
  vi.useFakeTimers();
  try {
    const result = awaitAutoRigWorker(stalled);
    vi.advanceTimersByTime(120_000);
    await expect(Promise.race([result, Promise.resolve('still running')])).rejects.toThrow('超时');
    await exited;
  } finally {
    vi.useRealTimers();
    await stalled.terminate();
  }
  const retry = new Worker("require('node:worker_threads').parentPort.postMessage({ok:true,result:42})", { eval: true });
  await expect(awaitAutoRigWorker(retry)).resolves.toBe(42);
});

it('settles a worker that exits cleanly without a reply as a failed job', async () => {
  const worker = new Worker('process.exit(0)', { eval: true });
  await expect(awaitAutoRigWorker(worker)).rejects.toThrow('退出 (0)');
});

it('terminates the running worker on cancellation and ignores late results', async () => {
  const worker = new Worker("setTimeout(() => require('node:worker_threads').parentPort.postMessage({ok:true}), 500)", { eval: true });
  const exit = new Promise<number>(resolve => worker.once('exit', resolve));
  const controller = new AbortController();
  const result = awaitAutoRigWorker(worker, controller.signal);
  await new Promise(resolve => worker.once('online', resolve));
  controller.abort();
  await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  await expect(exit).resolves.toBe(1);
});
