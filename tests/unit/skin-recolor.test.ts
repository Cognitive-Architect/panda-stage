import { describe, expect, it } from 'vitest';
import { recolorSkinPixels } from '../../src/main/services/skin-recolor-raster';
import { decodePngBufferToRgba } from '../../src/main/services/autorig/RgbaImageCodec';

describe('local garment recolor', () => {
  it('changes hue in selected pixels only, preserving shade, saturation, transparency, and other colors', () => {
    const original = { width: 4, height: 2, data: Uint8ClampedArray.from([
      128,0,0,255, 255,128,128,128, 0,255,0,255, 128,0,0,255,
      0,0,0,255, 128,0,0,0, 255,220,180,255, 128,0,0,255,
    ]) };
    const out = decodePngBufferToRgba(recolorSkinPixels(original, { x:0,y:0,width:3,height:2 }, '#ff0000','#0000ff', 8));
    expect([...out.data]).toEqual([
      0,0,128,255, 128,128,255,128, 0,255,0,255, 128,0,0,255,
      0,0,0,255, 128,0,0,0, 255,220,180,255, 128,0,0,255,
    ]);
  });
  it('rejects out-of-bounds or no-op requests', () => {
    const original = { width:1, height:1, data: Uint8ClampedArray.from([255,0,0,255]) };
    expect(() => recolorSkinPixels(original,{x:0,y:0,width:2,height:1},'#ff0000','#0000ff',8)).toThrow();
    expect(() => recolorSkinPixels(original,{x:0,y:0,width:1,height:1},'#00ff00','#0000ff',8)).toThrow();
  });
});
