import { describe, expect, it } from 'vitest';
import { artworkGripSamples, artworkPixel, visibleArtworkFits } from '../../src/domain/scene/artworkGripReview';
import { planPropHandoff } from '../../src/domain/services/PropHandoffService';
import { registerArtwork } from '../../src/domain/services/ShotArtworkReturnService';
import { handoffFixture } from '../helpers/propHandoffFixture';

function raster(width: number, height: number, pad = 0) {
  const data = new Uint8ClampedArray(4 * width * height);
  for (let y = pad; y < height - pad; y++) for (let x = pad; x < width - pad; x++) data[4 * (y * width + x) + 3] = 255;
  return { data, width, height };
}

describe('grip evidence on the selected artwork', () => {
  it('fits the visible width or preserves a large replacement at its visible base', () => {
    const old = raster(32, 24), large = raster(128, 112, 32);
    const { fitWidth, keepSize } = visibleArtworkFits(old, large)!;
    const fit = registerArtwork(old, large, fitWidth), kept = registerArtwork(old, large, keepSize);
    expect(fit.scale).toBe(0.5);
    expect(kept.scale).toBe(1);
    for (const registration of [fit, kept]) {
      expect(artworkPixel({ x: 0, y: 12 }, large, registration)).toEqual({ x: 64, y: 80 });
    }
    expect(artworkPixel({ x: 6, y: 8 }, old, { rotationDeg: 90, x: 10, y: 2, scale: 2 }).x).toBeCloseTo(3);
    expect(visibleArtworkFits(old, raster(32, 32, 16))).toBeUndefined();
  });

  it('anchors transparency inside a silhouette to the actual grip frame and distinguishes missing images', () => {
    const { project, shotId, input } = handoffFixture();
    const prop = planPropHandoff(project, shotId, input).project.shots.find(s => s.id === shotId)!
      .layers.find(layer => layer.id === input.propId)!;
    const image = raster(40, 24);
    image.data[4 * (15 * 40 + 30) + 3] = 0;
    const checked = artworkGripSamples(prop, image, undefined, image);
    expect(checked[0]).toMatchObject({ frame: 1, status: '有像素', axisEdgePx: 6.5 });
    expect(checked[1]).toMatchObject({ frame: 2, status: '透明', point: { x: 30, y: 15 } });
    expect(artworkGripSamples(prop, image)[1]?.status).toBe('未查');
    expect(artworkGripSamples(prop, image, { x: 20, y: 0, scale: 1, rotationDeg: 0 })[1]?.status).toBe('图外');
  });
});
