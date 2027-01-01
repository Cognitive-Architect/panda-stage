import { autoRigWorkerScript } from '../../runtime-paths';
import { compute } from './AutoRigCompute';
import { Worker } from 'node:worker_threads';

export class AutoRigWorkerFailure extends Error {}

/** One outstanding request per worker. Exit without a reply is always a failure. */
export function awaitAutoRigWorker<T>(worker: Worker, signal?: AbortSignal, onProgress?: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timeout);
      worker.off('message', reply).off('error', fail).off('messageerror', fail).off('exit', exit);
      signal?.removeEventListener('abort', cancel);
    };
    const cancel = () => {
      cleanup();
      reject(signal!.reason);
      void worker.terminate();
    };
    const reply = (message: { ok: boolean; result: T; error?: string; progress?: true }) => {
      if (message.progress) return onProgress?.();
      cleanup();
      if (message.ok) resolve(message.result);
      else reject(new Error(message.error ?? '自动绑定后台计算失败。'));
    };
    const fail = (error: Error) => {
      cleanup();
      reject(new AutoRigWorkerFailure(error.message));
    };
    const exit = (code: number) => fail(new Error(`自动绑定后台进程异常退出 (${code})。`));
    const timeout = setTimeout(() => {
      fail(new Error('自动绑定后台计算超时，请重试。'));
      void worker.terminate();
    }, 120_000);
    worker.on('message', reply).once('error', fail).once('messageerror', fail).once('exit', exit);
    if (signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancel, { once: true });
  });
}

// Reuse loaded codecs across consecutive steps. No project, job or image is cached here.
let idle: { worker: Worker; timer: NodeJS.Timeout } | undefined;
function acquireWorker() {
  if (idle) {
    const { worker, timer } = idle;
    idle = undefined;
    clearTimeout(timer);
    return worker;
  }
  const worker = new Worker(autoRigWorkerScript);
  const discard = () => {
    if (idle?.worker === worker) {
      clearTimeout(idle.timer);
      idle = undefined;
    }
  };
  worker.once('error', discard).once('exit', discard);
  return worker;
}

type Tasks = typeof compute;

export async function runAutoRigTask<K extends keyof Tasks>(
  kind: K,
  args: Parameters<Tasks[K]>,
  options: { signal?: AbortSignal; disabled?: boolean; onProgress?: () => void; transferList?: ArrayBuffer[] } = {},
): Promise<Awaited<ReturnType<Tasks[K]>>> {
  options.signal?.throwIfAborted();
  // Vitest runs TS sources. Both compiled layouts emit a standalone worker.
  if (options.disabled || !__filename.endsWith('.js')) return Reflect.apply(compute[kind], undefined, args);
  let worker: Worker | undefined;
  try {
    worker = acquireWorker();
    worker.postMessage({ kind, args }, options.transferList);
  } catch (error) {
    void worker?.terminate();
    throw new AutoRigWorkerFailure(error instanceof Error ? error.message : String(error));
  }
  try {
    const result = await awaitAutoRigWorker<Awaited<ReturnType<Tasks[K]>>>(worker, options.signal, options.onProgress);
    if (idle) void worker.terminate();
    else {
      const timer = setTimeout(() => {
        idle = undefined;
        void worker.terminate();
      }, 2500).unref();
      idle = { worker, timer };
    }
    return result;
  } catch (error) {
    void worker.terminate();
    throw error;
  }
}
