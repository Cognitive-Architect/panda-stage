import { Worker } from 'node:worker_threads';
import { expect, it } from 'vitest';
import { awaitAutoRigWorker } from '../../src/main/services/autorig/AutoRigWorkerClient';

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
