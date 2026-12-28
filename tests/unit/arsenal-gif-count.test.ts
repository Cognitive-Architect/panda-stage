import { expect, it } from 'vitest';
import { gifPlayCount } from '../../src/main/services/animated-image-header';

const header = Buffer.concat([Buffer.from('GIF89a'), Buffer.from([8, 0, 8, 0, 0x80, 0, 0]), Buffer.alloc(6)]);
const app = (n: number, name = 'NETSCAPE2.0') => Buffer.concat([Buffer.from([0x21, 0xff, 11]),
  Buffer.from(name), Buffer.from([3, 1, n & 255, n >> 8, 0])]);
const pixels = Buffer.from([0x2c]);

it('reads extra GIF repetitions after the global palette and other extensions', () => {
  const comment = Buffer.concat([Buffer.from([0x21, 0xfe, app(2).length]), app(2), Buffer.from([0])]);
  expect(gifPlayCount(Buffer.concat([header, comment, app(0), pixels]))).toBe(0);
  expect(gifPlayCount(Buffer.concat([header, app(1), pixels]))).toBe(2);
  expect(gifPlayCount(Buffer.concat([header, app(513, 'ANIMEXTS1.0'), pixels]))).toBe(514);
  expect(gifPlayCount(Buffer.concat([header, comment, pixels, app(7)]))).toBe(1);
  expect(gifPlayCount(Buffer.concat([header, app(3, 'ANONYMOUS01'), pixels]))).toBe(1);
  expect(gifPlayCount(Buffer.concat([header, app(2).subarray(0, -2)]))).toBeUndefined();
  expect(gifPlayCount(Buffer.alloc(13))).toBeUndefined();
});
