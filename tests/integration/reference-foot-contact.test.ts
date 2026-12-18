import { expect, it, vi } from 'vitest';
import { VideoAssetSchema } from '../../src/domain/models/asset';
import type { ReadVideoSampleFrameResult } from '../../src/main/services/FlaEmbeddedVideoService';
import { analyzeReferenceFootContacts } from '../../src/main/services/ReferenceFootContactService';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';

const assetId = '4635590a-31df-4ab6-8194-8bc7a13f2881';
const width = 144, height = 96;
const ticks = [0, 1, 2, 3, 4, 5, 6, 7, 8];
const asset = VideoAssetSchema.parse({ id: assetId, name: 'Synthetic texture fixture', kind: 'video',
  relativePath: 'assets/synthetic.mp4', mimeType: 'video/mp4', width, height, durationMs: 300,
  videoTiming: { codec: 'h264', timeBase: { numerator: 1, denominator: 30 },
    startTick: 0, endTick: 9, presentationTicks: ticks, hasAudio: false },
});
const decoded = (sampleIndex: number, bytes: Uint8Array): ReadVideoSampleFrameResult => ({
  ok: true, mimeType: 'image/png', fromCache: false, assetId, sampleIndex, bytes,
});
const texture = (x: number, y: number) => {
  let value = Math.imul(x + 67, 0x9e3779b1) ^ Math.imul(y + 13, 0x7f4a7c15);
  value = Math.imul(value ^ (value >>> 16), 0x45d9f3b);
  return (value ^ (value >>> 16)) & 255;
};
function sampleFrame(index: number, lowTexture: boolean) {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const pos = (y * width + x) * 4;
    data.fill(lowTexture ? 128 : texture(x + index * 2, y), pos, pos + 3);
    data[pos + 3] = 255;
  }
  return encodeRgbaPng({ width, height, data });
}

it('feeds decoded reference frames to pose analysis and measures camera-separated timing', async () => {
  const analyze = (heights: number[], lowTexture = false) => {
    const readSampleFrame = vi.fn(async ({ sampleIndex }: { sampleIndex: number }) =>
      decoded(sampleIndex, sampleFrame(sampleIndex, lowTexture)));
    let cursor = 0;
    const estimatePoseKeypoints = vi.fn(async () => {
      const frame = cursor++;
      return { left_ankle: { x: 80 - frame * 2, y: 88 - heights[frame]!, confidence: 0.92 },
        right_ankle: { x: 96 - frame * 2, y: 88, confidence: 0.92 } };
    });
    return analyzeReferenceFootContacts({ projectRoot: 'fixture', asset, firstFrame: 0, lastFrame: 8 },
      { readSampleFrame }, { estimatePoseKeypoints });
  };
  const walking = await analyze([0, 0, 3, 12, 12, 5, 0, 0, 0]);
  expect(walking).toMatchObject({ observation: 'ankles-observed', frameClock: { fps: 30 }, gaps: [] });
  expect(walking.proposals.map(p => [p.side, p.phase, p.source.frame])).toEqual([
    ['left', 'support', 0], ['left', 'lift-off', 2], ['left', 'landing', 6]]);
  expect((await analyze(Array(9).fill(0))).proposals).toEqual([]);
  const uncertain = await analyze([0, 0, 3, 12, 12, 5, 0, 0, 0], true);
  expect(uncertain.proposals).toEqual([]);
  expect(uncertain.gaps).toContainEqual({ firstFrame: 1, lastFrame: 8, reason: 'background' });
});

it('proposes an inferred heel lift from an unseeded visible shoe profile', async () => {
  const lifted = [0, 0, 4, 12, 13, 6, 0, 0, 0];
  const createShoe = (index: number) => {
    const data = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const pos = (y * width + x) * 4;
      const level = texture(x + index * 2, y);
      data.fill(level, pos, pos + 3);
      const local = x + index * 2 - 79;
      if (local < 0 || local > 12) continue;
      const bottom = 82 - Math.round(lifted[index]! * (1 - local / 12));
      if (y <= bottom && y >= bottom - 2) data[pos + 3] = 255;
    }
    return encodeRgbaPng({ width, height, data });
  };
  let cursor = 0;
  const result = await analyzeReferenceFootContacts({ projectRoot: 'fixture', asset, firstFrame: 0, lastFrame: 8 },
    { readSampleFrame: async ({ sampleIndex }) => decoded(sampleIndex, createShoe(sampleIndex)) },
    { estimatePoseKeypoints: async () => {
      const index = cursor++;
      return { left_ankle: { x: 80 - index * 2, y: 78 - lifted[index]!, confidence: 0.98 },
        left_knee: { x: 80 - index * 2, y: 40 - lifted[index]!, confidence: 0.9 } };
    } });
  expect(result.proposals.find(row => row.phase === 'heel-lift')).toMatchObject({ origin: 'inferred',
    source: { frame: 2 }, sourceShoe: { heel: { y: expect.any(Number) }, forefoot: { y: expect.any(Number) } } });
});

it('resets at an external hard cut and only decodes the requested local correction range', async () => {
  let cursor = 2;
  const readSampleFrame = vi.fn(async ({ sampleIndex }: { sampleIndex: number }) =>
    decoded(sampleIndex, sampleFrame(sampleIndex, sampleIndex >= 5)));
  const result = await analyzeReferenceFootContacts({ projectRoot: 'fixture', asset, firstFrame: 2, lastFrame: 7,
    anchors: [{ frame: 6, side: 'left', points: { ankle: { x: 70, y: 84 } } }] }, { readSampleFrame },
    { estimatePoseKeypoints: async () => {
      const frame = cursor++;
      return { left_ankle: { x: 80 - frame * 2, y: frame <= 3 ? 84 : 62, confidence: frame === 6 ? 0 : 0.92 } };
    } });
  expect(readSampleFrame.mock.calls.map(([request]) => request.sampleIndex)).toEqual([2, 3, 4, 5, 6, 7]);
  expect(result.proposals).toEqual([]);
  expect(result.gaps).toContainEqual({ firstFrame: 5, lastFrame: 5, reason: 'cut' });
  expect(result.gaps.some(gap => gap.reason === 'occluded' && gap.side === 'left' && gap.firstFrame <= 6 && gap.lastFrame >= 6)).toBe(false);
});
