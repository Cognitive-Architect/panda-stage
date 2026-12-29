import { expect, it, vi } from 'vitest';
import { decodeAnimatedImage, serveAnimatedImage } from '../../src/preload/animated-image';
import { AnimatedImageRequest } from '../../src/shared/animated-image-api';

it('rejects malformed image requests in the sandbox before creating a decoder', async () => {
  const valid = { bytes: Uint8Array.of(1), mode: 'cover', format: 'gif' };
  for (const bad of [
    { format: 'unknown' }, { mode: 'other' }, { bytes: [1] }, { path: 'other' }, { range: null },
    { range: { startMs: 0, endMs: 60_001 } }, { range: { startMs: 20, endMs: 10 } },
    { range: { startMs: 0, endMs: 10, extra: true } }, { range: { startMs: 0.5, endMs: 30 } },
  ]) {
    const port = { postMessage: vi.fn(), close: vi.fn() };
    const raw = { ...valid, ...bad };
    expect(AnimatedImageRequest.safeParse(raw).success).toBe(false);
    await serveAnimatedImage(port as unknown as MessagePort, raw);
    expect(port.postMessage).toHaveBeenCalledWith({ kind: 'error', message: expect.stringMatching(/^Invalid animated image/) });
    expect(port.close).toHaveBeenCalledOnce();
  }
});

const frames = [200, 200, 200, 500];
const times = [0, 200, 400, 600];
const opened: number[] = [];
const closed: number[] = [];
class Fixture {
  tracks = { ready: Promise.resolve(), selectedTrack: { animated: true, frameCount: 4, repetitionCount: 2 } };
  async decode({ frameIndex }: { frameIndex: number }) {
    opened.push(frameIndex);
    return { image: { timestamp: times[frameIndex]! * 1000, duration: frames[frameIndex]! * 1000,
      displayWidth: 160, displayHeight: 100, close: () => closed.push(frameIndex) } };
  }
  close() {}
}

it('clips the frame already visible at the left edge, preserves the final hold and closes decoded pictures', async () => {
  const emitted: number[][] = [];
  const sample = await decodeAnimatedImage({ format: 'apng', bytes: Uint8Array.of(1), mode: 'frames',
    range: { startMs: 350, endMs: 910 } },
    async frame => { emitted.push([frame.index, frame.startMs, frame.durationMs]); },
    Fixture as unknown as typeof ImageDecoder, async () => Uint8Array.of(1));
  expect(sample).toMatchObject({ width: 160, height: 100, frameCount: 3, playCount: 3,
    startMs: 350, endMs: 910, durationMs: 560 });
  expect(emitted).toEqual([[1, 0, 50], [2, 50, 200], [3, 250, 310]]);
  expect(closed).toEqual(opened);
  const still: number[] = [];
  await decodeAnimatedImage({ format: 'webp', bytes: Uint8Array.of(1), mode: 'still',
    range: { startMs: 200, endMs: 600 } }, async frame => { still.push(frame.index); },
    Fixture as unknown as typeof ImageDecoder, async () => Uint8Array.of(1));
  expect(still).toEqual([1]);
  await expect(decodeAnimatedImage({ format: 'webp', bytes: Uint8Array.of(1), mode: 'cover',
    range: { startMs: 1200, endMs: 1800 } }, async () => undefined,
    Fixture as unknown as typeof ImageDecoder, async () => Uint8Array.of(1))).rejects.toThrow('选段');
  expect(closed).toEqual(opened);
});

it('reads a GIF cover through the image decoder, encoding only the first frame', async () => {
  const urls: string[] = [];
  class GifFixture extends Fixture {
    constructor(input: { type: string }) { super(); urls.push(input.type); }
  }
  const shown: number[] = [];
  const info = await decodeAnimatedImage({ format: 'gif', bytes: Uint8Array.of(1), mode: 'cover' },
    async frame => { shown.push(frame.index); }, GifFixture as unknown as typeof ImageDecoder, async () => Uint8Array.of(1));
  expect(urls).toEqual(['image/gif']);
  expect(shown).toEqual([0]);
  expect(info).toMatchObject({ durationMs: 1100, frameCount: 4, playCount: 3 });
});
