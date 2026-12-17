import tracer from 'imagetracerjs';
import { NativeBitmapTraceOptionsSchema, type NativeBitmapTraceOptions } from './models/nativeBitmapTrace';
import { computeFlaShapeRegionBounds, type FlaVectorContour, type FlaVectorPathCommand } from './fla-shape-vector';
import type { NativeSvgPlan, NativeSvgWarning } from './native-graphic-svg';

type PixelColor = { r: number; g: number; b: number; a: number };
type TracePath = ReturnType<typeof tracer.imagedataToTracedata>['layers'][number][number];

function fitContour(path: TracePath): FlaVectorContour | undefined {
  const first = path.segments[0];
  if (!first || path.segments.length < 2) return undefined;
  const commands: FlaVectorPathCommand[] = [{ type: 'M', x: first.x1, y: first.y1 }];
  for (const segment of path.segments) commands.push(segment.type === 'Q'
    ? { type: 'Q', cx: segment.x2, cy: segment.y2, x: segment.x3, y: segment.y3 }
    : { type: 'L', x: segment.x2, y: segment.y2 });
  commands.push({ type: 'Z' });
  return { closed: true, commands };
}
const distance = (a: PixelColor, b: PixelColor) => Math.abs(a.r - b.r) + Math.abs(a.g - b.g) + Math.abs(a.b - b.b);
function seedPalette(bins: Map<number, { color: PixelColor; count: number }>, limit: number): PixelColor[] {
  const ranked = [...bins.values()].sort((a, b) => b.count - a.count);
  if (!ranked[0]) return [];
  const selected: PixelColor[] = [ranked.shift()!.color];
  while (selected.length < limit && ranked.length) {
    let index = 0, best = 0;
    for (const [i, entry] of ranked.entries()) {
      const score = Math.min(...selected.map(color => distance(color, entry.color))) * Math.sqrt(entry.count);
      if (score > best) { best = score; index = i; }
    }
    if (!best) break;
    selected.push(ranked.splice(index, 1)[0]!.color);
  }
  return selected;
}

export function traceBitmapToNativeGraphic(
  pixels: { width: number; height: number; data: Uint8ClampedArray },
  source: { width: number; height: number },
  rawOptions: NativeBitmapTraceOptions,
): NativeSvgPlan {
  const options = NativeBitmapTraceOptionsSchema.parse(rawOptions);
  const { width, height } = pixels;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > 512 || height > 512 || pixels.data.length !== width * height * 4)
    throw new Error('描摹需要有效的、最长边不超过 512 像素的预览采样。');
  if (!Number.isSafeInteger(source.width) || !Number.isSafeInteger(source.height) || source.width < 1 || source.height < 1)
    throw new Error('无法读取原图尺寸。');
  const scale = Math.min(1, 8192 / Math.max(source.width, source.height));
  const target = { width: Math.max(1, Math.round(source.width * scale)), height: Math.max(1, Math.round(source.height * scale)) };
  const warnings: NativeSvgWarning[] = [];
  if (source.width > width || source.height > height) warnings.push({ element: '原图', reason: `按 ${width} × ${height} 采样拟合轮廓；原图未修改。` });
  if (scale < 1) warnings.push({ element: '画幅', reason: '原图超出原生画幅限制，等比缩放了描摹画幅。' });
  const colors = new Map<number, { color: PixelColor; count: number }>();
  const reduced = new Uint8ClampedArray(pixels.data.length);
  let transparent = false, partial = false;
  for (let i = 0; i < reduced.length; i += 4) {
    const alpha = pixels.data[i + 3]!;
    if (alpha < 128) { transparent = true; partial ||= alpha > 0; continue; }
    partial ||= alpha < 255;
    // Compress RGB only for clustering so the alpha gap (255) always separates
    // transparent pixels from every pair of visible palette colors (max 189).
    const r = pixels.data[i]! >> 2, g = pixels.data[i + 1]! >> 2, b = pixels.data[i + 2]! >> 2;
    reduced.set([r, g, b, 255], i);
    const key = (r >> 2) * 256 + (g >> 2) * 16 + (b >> 2);
    const entry = colors.get(key);
    if (entry) entry.count++;
    else colors.set(key, { color: { r, g, b, a: 255 }, count: 1 });
  }
  if (partial) warnings.push({ element: '原图透明度', reason: '仅把半透明像素按 50% 门限归入实色或透明，完整柔边仍由原图保留。' });
  const palette = seedPalette(colors, options.colors);
  if (!palette.length) {
    warnings.push({ element: '原图', reason: '这张图没有达到可见门限的像素，未生成可编辑轮廓。' });
    return { ...target, shapes: [], warnings };
  }
  if (transparent) palette.push({ r: 0, g: 0, b: 0, a: 0 });
  const looseness = 0.1 + 2.5 * (1 - options.precision);
  const trace = tracer.imagedataToTracedata({ width, height, data: reduced }, { pal: palette,
    colorquantcycles: 3, mincolorratio: 0, layering: 0, ltres: looseness * (1 + 0.65 * options.smoothing),
    qtres: looseness * (1 + 2 * options.smoothing), pathomit: Math.max(2, Math.round(2 + 6 * (1 - options.precision))),
    rightangleenhance: options.smoothing < 0.55,
  });
  const shapes: NativeSvgPlan['shapes'] = [];
  const hex = (n: number) => ((n << 2) | (n >> 4)).toString(16).padStart(2, '0');
  for (const [index, layer] of trace.layers.entries()) {
    const paint = trace.palette[index];
    if (!paint || paint.a < 128) continue;
    const color = '#' + hex(paint.r) + hex(paint.g) + hex(paint.b);
    if (!layer.some(path => !path.isholepath)) warnings.push({ element: color, reason: '此色没有足够大的闭合轮廓，可提高精度后重试。' });
    for (const path of layer) {
      if (path.isholepath) continue;
      const label = `${color} @ ${path.boundingbox[0]}, ${path.boundingbox[1]}`;
      if (shapes.length >= 256) {
        warnings.push({ element: label, reason: '超过可编辑对象上限，剩余轮廓未导入。请降低精度或分块。' });
        return { ...target, shapes, warnings };
      }
      const contours = [path, ...path.holechildren.flatMap(i => layer[i] ? [layer[i]!] : [])]
        .map(fitContour).filter((row): row is FlaVectorContour => row !== undefined);
      if (!contours.length || contours.length > 32 || contours.reduce((sum, row) => sum + row.commands.length, 0) > 2048) {
        if (warnings.length < 128) warnings.push({ element: label, reason: '轮廓无法闭合或形状过于复杂，未导入此处。' });
        continue;
      }
      const strokes: [] = [];
      const bounds = computeFlaShapeRegionBounds({ contours, strokes });
      if (!bounds || bounds.width <= 0 || bounds.height <= 0) {
        if (warnings.length < 128) warnings.push({ element: label, reason: '轮廓没有有效面积。' });
        continue;
      }
      shapes.push({ label, matrix: { a: target.width / width, b: 0, c: 0, d: target.height / height, tx: 0, ty: 0 },
        region: { regionRef: 'bitmap-trace', fill: { kind: 'solid', color, fillRule: 'evenodd', opacity: 1 }, contours, strokes, bounds } });
    }
  }
  return { ...target, shapes, warnings };
}
