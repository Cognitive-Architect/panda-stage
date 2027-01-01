import { parentPort } from 'node:worker_threads';
import { compute } from './AutoRigCompute';

// Only transfer worker-owned results. Main keeps its source and existing drafts editable.
function ownedBuffers(result: unknown): ArrayBuffer[] {
  const buffers = new Set<ArrayBuffer>();
  function visit(value: unknown) {
    if (!value || typeof value !== 'object') return;
    if (ArrayBuffer.isView(value)) {
      if (value.buffer instanceof ArrayBuffer && value.byteLength === value.buffer.byteLength) buffers.add(value.buffer);
      return;
    }
    for (const child of Object.values(value)) visit(child);
  }
  visit(result);
  return [...buffers];
}

parentPort?.on('message', async ({ kind, args }: { kind: keyof typeof compute; args: unknown[] }) => {
  try {
    if (kind === 'fla-structure') {
      args[2] = () => parentPort!.postMessage({ progress: true });
    }
    const result = await Reflect.apply(compute[kind], undefined, args);
    parentPort!.postMessage({ ok: true, result }, ownedBuffers(result));
  } catch (error) {
    parentPort!.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) });
  }
});
