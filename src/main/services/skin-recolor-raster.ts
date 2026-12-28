import { hueOf, paletteReplacement, shiftedHue } from '../../domain/graphic-palette';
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
export function recolorSkinPixels(original: RgbaImageData, crop: CompositionCrop, source: string, target: string, tolerance: number,
  protectedCrops: readonly CompositionCrop[] = [], referenceTone = false) {
  if ([crop, ...protectedCrops].some(row => row.x + row.width > original.width || row.y + row.height > original.height))
    throw new Error('改色选区或保护区超出原图。');
  // Mapping a source shade to either lightness endpoint erases one side of
  // its original tonal range. Require a different reference rather than
  // silently changing the picked color or flattening the authored folds.
  if (referenceTone && (target.toLowerCase() === '#000000' || target.toLowerCase() === '#ffffff'))
    throw new Error('纯黑或纯白参考色会丢失明暗，请另选色块。');
  const from = parseHue(source), shift = referenceTone ? 0 : parseHue(target)-from;
  const replace = referenceTone ? paletteReplacement([{ from: source, to: target, tolerance }], 4_096) : undefined;
  const data = original.data.slice();
  let changed = false;
  for (let y=crop.y; y<crop.y+crop.height; y++) for (let x=crop.x; x<crop.x+crop.width; x++) {
    if (protectedCrops.some(row => x >= row.x && x < row.x + row.width && y >= row.y && y < row.y + row.height)) continue;
    const offset=(y*original.width+x)*4;
    const [r,g,b] = data.subarray(offset,offset+3) as unknown as [number,number,number];
    const hue = hueOf(r,g,b);
    if (!data[offset+3] || hue === undefined || Math.abs((hue-from+540)%360-180)>tolerance) continue;
    const min = Math.min(r, g, b);
    const color = replace?.('#' + [r,g,b].map(channel => channel.toString(16).padStart(2, '0')).join('').toUpperCase());
    const next = color ? [1, 3, 5].map(position => parseInt(color.slice(position, position + 2), 16))
      : shiftedHue(hue + shift, min, Math.max(r, g, b) - min);
    if (next[0]!==r || next[1]!==g || next[2]!==b) changed=true;
    data.set(next,offset);
  }
  if (!changed) throw new Error('选区没有符合条件的改色像素。');
  return encodeRgbaToPngBuffer({ ...original, data });
}
