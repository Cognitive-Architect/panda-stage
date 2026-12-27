import { expect, it } from 'vitest';
import { createLibraryEncoder, encodeClipWords, imageChannels, rankVisualMatch } from '../../src/main/services/library-visual-encoder';

it('preserves Chinese, WordPiece continuations, accents, unknown words and the end token in a 52-slot clip prompt', () => {
  const vocab = new Map(['[PAD]', '[UNK]', '[CLS]', '[SEP]', '背', '面', 'ang', '##el', '！'].map((s, i) => [s, i]));
  const short = encodeClipWords('背面 ÁNGEL！zz', vocab);
  expect([...short.ids.slice(0, 9)]).toEqual([2n, 4n, 5n, 6n, 7n, 8n, 1n, 3n, 0n]);
  expect(short.mask.length).toBe(52);
  expect([...short.mask.slice(6, 10)]).toEqual([1n, 1n, 0n, 0n]);
  const long = encodeClipWords('背面'.repeat(100), vocab);
  expect([...long.ids.slice(-3)]).toEqual([4n, 5n, 3n]);
});

it('converts premultiplied BGRA to planar RGB on white without tinting transparent areas', () => {
  const pixels = Uint8Array.from([0, 0, 255, 255, 128, 0, 0, 128, 0, 0, 0, 0]);
  const plain = imageChannels(pixels, false);
  expect([...plain].map(n => Math.round(n * 255))).toEqual([255, 127, 255, 0, 127, 255, 0, 255, 255]);
  const clip = imageChannels(pixels, true);
  expect(clip[0]).toBeCloseTo((1 - 0.48145466) / 0.26862954);
  expect(clip[3]).toBeCloseTo(-0.4578275 / 0.26130258);
});

it('keeps negative examples separate and explains the contribution of each query', () => {
  const red = Float32Array.of(1, 0);
  const blue = Float32Array.of(0, 1);
  const terms = [{ feature: red, weight: 1 }, { feature: blue, weight: 1, avoid: true }];
  const compare = (vector: Float32Array) => rankVisualMatch('chinese-clip-vit-b-16', vector, terms);
  expect(compare(red).similarities).toEqual([1, 0]);
  expect(compare(red).score).toBeGreaterThan(compare(blue).score);
  expect(rankVisualMatch('color-layout', red, terms).score).toBeGreaterThan(rankVisualMatch('color-layout', blue, terms).score);
});

it('works locally without the optional model and needs no network to encode an image', async () => {
  const encoder = createLibraryEncoder();
  const basic = await encoder.acquire(true);
  expect(basic.method).toBe('color-layout');
  expect(basic.text).toBeUndefined();
  expect(basic.side).toBe(16);
  expect((await basic.image(new Uint8Array(16 * 16 * 4))).length).toBe(768);
  await encoder.close();
});
