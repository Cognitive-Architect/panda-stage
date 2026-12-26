import { PassThrough, type Writable } from 'node:stream';
import { releaseExportBuffer } from '../../shared/release-export-buffer';

/** Ordered IPC buffers. Materialize only when a consumer needs a reusable raster. */
export class RgbParts {
  readonly byteLength: number;

  constructor(readonly chunks: Uint8Array<ArrayBuffer>[]) {
    this.byteLength = chunks.reduce((size, part) => size + part.byteLength, 0);
  }

  join(): Uint8Array<ArrayBuffer> {
    if (this.chunks.length === 1) return this.chunks[0]!;
    const bytes = new Uint8Array(this.byteLength);
    let offset = 0;
    for (const part of this.chunks) {
      bytes.set(part, offset);
      offset += part.byteLength;
      releaseExportBuffer(part);
    }
    this.chunks.splice(0, this.chunks.length, bytes);
    return bytes;
  }
}

export class SegmentInput extends PassThrough {
  readonly disposable = new WeakSet<ArrayBufferLike>();

  /** Install after pipeline connects the only reader. A PassThrough write
   * callback alone can fire before the OS finishes with the previous strip. */
  releaseAfterDrain(sink: Writable) {
    this.on('data', (chunk: Uint8Array) => {
      if (sink.writableNeedDrain && this.disposable.has(chunk.buffer)) {
        sink.once('drain', () => releaseExportBuffer(chunk));
      }
    });
  }
}

export type EncoderFrame = Uint8Array | RgbParts;

/** A backpressured PassThrough can close without calling its pending write
 * callback. Release the producer too so a cancelled job can yield the renderer. */
export function writeEncoderFrame(stream: PassThrough, bytes: EncoderFrame, signal: AbortSignal): Promise<void> {
  if (bytes instanceof RgbParts) return writeParts(stream, bytes, signal);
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

async function writeParts(stream: PassThrough, parts: RgbParts, signal: AbortSignal) {
  for (const part of parts.chunks) {
    if (stream instanceof SegmentInput) stream.disposable.add(part.buffer);
    await writeEncoderFrame(stream, part, signal);
  }
}
