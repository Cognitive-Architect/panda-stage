import { PassThrough } from 'node:stream';
import { getEventListeners } from 'node:events';
import { expect, it } from 'vitest';
import { writeEncoderFrame } from '../../src/main/services/export-encoder-write';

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
