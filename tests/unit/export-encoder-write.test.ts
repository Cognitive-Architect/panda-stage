import { PassThrough, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setImmediate } from 'node:timers/promises';
import { getEventListeners } from 'node:events';
import { expect, it } from 'vitest';
import { RgbParts, SegmentInput, writeEncoderFrame } from '../../src/main/services/export-encoder-write';

it('settles an interrupted frame even when the encoder stopped reading before the write callback', async () => {
  const controller = new AbortController();
  const stream = new PassThrough({ highWaterMark: 1 });
  const write = writeEncoderFrame(stream, Buffer.alloc(1024), controller.signal);
  controller.abort();
  await expect(write).rejects.toBe(controller.signal.reason);
  expect(stream.listenerCount('close')).toBe(0);
  stream.destroy();
});

it('propagates an encoder disappearing under backpressure and releases listeners after successful writes', async () => {
  const { signal } = new AbortController();
  const stream = new PassThrough({ highWaterMark: 1 });
  const failure = new Error('encoder disconnected');
  const write = writeEncoderFrame(stream, Buffer.alloc(1024), signal);
  stream.destroy(failure);
  await expect(write).rejects.toBe(failure);
  expect(getEventListeners(signal, 'abort')).toHaveLength(0);
  const live = new PassThrough({ highWaterMark: 1 });
  live.resume();
  await writeEncoderFrame(live, Buffer.alloc(1024), signal);
  expect(getEventListeners(signal, 'abort')).toHaveLength(0);
  expect(live.listenerCount('close')).toBe(0);
  live.destroy();
});

it('delivers RGB parts in order and releases only consumed, single-use strips', async () => {
  const stream = new SegmentInput({ highWaterMark: 1 });
  const seen: Uint8Array[] = [];
  const callbacks: (() => void)[] = [];
  const sink = new Writable({ highWaterMark: 1, write(chunk, _encoding, done) {
    seen.push(chunk);
    callbacks.push(done);
  } });
  const end = pipeline(stream, sink);
  stream.releaseAfterDrain(sink);
  const first = new Uint8Array([1, 2, 3]);
  const second = new Uint8Array([4, 5, 6]);
  const keep = new Uint8Array([7, 8, 9]);
  const signal = new AbortController().signal;
  const writing = writeEncoderFrame(stream, new RgbParts([first, second]), signal);
  await setImmediate();
  expect(seen).toHaveLength(1);
  expect(seen[0]!.buffer).toBe(first.buffer);
  expect([...first]).toEqual([1, 2, 3]);
  callbacks[0]!();
  await writing;
  expect(first.byteLength).toBe(0);
  expect(seen[1]!.buffer).toBe(second.buffer);
  expect([...second]).toEqual([4, 5, 6]);
  callbacks[1]!();
  await writeEncoderFrame(stream, keep, signal);
  expect(second.byteLength).toBe(0);
  callbacks[2]!();
  stream.end();
  await end;
  expect([...keep]).toEqual([7, 8, 9]);
});
