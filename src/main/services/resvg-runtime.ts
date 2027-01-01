import { readFile } from 'node:fs/promises';
import { initWasm } from '@resvg/resvg-wasm';

// FLA and ordinary SVG imports use the same module. initWasm may succeed only once.
let ready: Promise<void> | undefined;

export function ensureResvgInitialized(): Promise<void> {
  ready ??= readFile(require.resolve('@resvg/resvg-wasm/index_bg.wasm'))
    .then(bytes => initWasm(new Uint8Array(bytes)))
    .catch(error => {
      ready = undefined;
      throw error;
    });
  return ready;
}
