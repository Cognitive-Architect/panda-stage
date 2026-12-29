import { expect, it } from 'vitest';
import { findAudioWindow, referenceWindow } from '../../src/shared/audio-recording-window';

const sound = (duration: number, hit: number, period = 18) => {
  const pcm = new Float32Array(duration * 24);
  for (let i = 0; i < 24000 && i + hit * 24 < pcm.length; i++) {
    pcm[i + hit * 24] = 0.65 * (i % period > period / 2 ? 1 : -1) * Math.exp(-i / 6500);
  }
  return pcm;
};

it('matches a middle impact against an exact reference and keeps the lead and tail', () => {
  const reference = referenceWindow(sound(2000, 500));
  const clip = sound(46000, 24635);
  const match = findAudioWindow(clip, 0, 'impact', reference);
  expect(match).toMatchObject({ sourceMs: 24635, range: { startMs: 24135, endMs: 26135 } });
  expect(match!.distance).toBeCloseTo(0, 3);
  expect(findAudioWindow(sound(2000, 500, 6), 0, 'impact', reference)!.distance).toBeGreaterThan(match!.distance);
  expect(findAudioWindow(new Float32Array(24000), 0, 'any')).toBeUndefined();
});

it('keeps absolute file time in later decoder windows, including a very short sound at the edge', () => {
  const row = findAudioWindow(sound(720, 600), 18500, 'impact');
  expect(row).toMatchObject({ sourceMs: 19100, range: { startMs: 18600, endMs: 19220 } });
});
