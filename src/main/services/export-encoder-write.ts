import type { PassThrough } from 'node:stream';

/** A backpressured PassThrough can close without calling its pending write
 * callback. Release the producer too so a cancelled job can yield the renderer. */
export function writeEncoderFrame(stream: PassThrough, bytes: Uint8Array, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    if (stream.destroyed) throw stream.errored ?? new Error('Encoder input closed.');
    function finish(error?: unknown) {
      signal.removeEventListener('abort', abort);
      stream.off('error', finish);
      stream.off('close', close);
      if (error) reject(error);
      else resolve();
    }
    function abort() { finish(signal.reason); }
    function close() { finish(stream.errored ?? new Error('Encoder input closed.')); }
    signal.addEventListener('abort', abort, { once: true });
    stream.once('error', finish);
    stream.once('close', close);
    try { stream.write(bytes, finish); }
    catch (error) { finish(error); }
  });
}
