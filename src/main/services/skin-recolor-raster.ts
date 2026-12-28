import { hueOf, shiftedHue } from '../../domain/graphic-palette';
import { applyFlaRgbaTransform, type FlaRgbaTransform } from '../../shared/fla-instance-color';
import type { CompositionCrop } from '../../domain/models/compositionCrop';
import { encodeRgbaToPngBuffer, type RgbaImageData } from './autorig/RgbaImageCodec';

/** White paper becomes the selected shade; black ink and opacity stay intact. */
export function shadeExpressionPixels(original: RgbaImageData, color: string): Buffer {
  const factor = (start: number) => Number.parseInt(color.slice(start, start + 2), 16) / 255;
  const transform: FlaRgbaTransform = { multipliers: [factor(1), factor(3), factor(5), 1], offsets: [0, 0, 0, 0] };
  const data = original.data.slice();
  for (let i = 0; i < data.length; i += 4) {
    if (!data[i + 3]) continue;
    const result = applyFlaRgbaTransform([data[i]!, data[i + 1]!, data[i + 2]!, data[i + 3]!], transform);
    for (let k = 0; k < 3; k++) data[i + k] = Math.round(result[k]!);
  }
  return encodeRgbaToPngBuffer({ ...original, data });
}

function parseHue(color: string) {
  const hue = hueOf(...([1,3,5].map(position => parseInt(color.slice(position, position+2), 16)) as [number,number,number]));
  if (hue === undefined) throw new Error('请选择有色相的原色与新色；灰色改色不受支持。');
  return hue;
}

/** Hue rotation keeps original pixel minimum and maximum (HSL lightness and
 * saturation), alpha, and all pixels outside the exact selection untouched. */
export function recolorSkinPixels(original: RgbaImageData, crop: CompositionCrop, source: string, target: string, tolerance: number) {
  if (crop.x + crop.width > original.width || crop.y + crop.height > original.height)
    throw new Error('改色选区超出原图。');
  const from = parseHue(source), shift = parseHue(target)-from;
  const data = original.data.slice();
  let changed = false;
  for (let y=crop.y; y<crop.y+crop.height; y++) for (let x=crop.x; x<crop.x+crop.width; x++) {
    const offset=(y*original.width+x)*4;
    const [r,g,b] = data.subarray(offset,offset+3) as unknown as [number,number,number];
    const hue = hueOf(r,g,b);
    if (!data[offset+3] || hue === undefined || Math.abs((hue-from+540)%360-180)>tolerance) continue;
    const min = Math.min(r, g, b);
    const next = shiftedHue(hue + shift, min, Math.max(r, g, b) - min);
    if (next[0]!==r || next[1]!==g || next[2]!==b) changed=true;
    data.set(next,offset);
  }
  if (!changed) throw new Error('选区没有符合条件的改色像素。');
  return encodeRgbaToPngBuffer({ ...original, data });
}
