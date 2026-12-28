import { z } from 'zod';

const Hex = z.string().regex(/^#[0-9A-Fa-f]{6}$/u);
const Extraction = z.strictObject({
  definitionId: z.uuid(), frameOrdinal: z.int().min(0).max(255),
  nodePath: z.tuple([z.string().min(1).max(1000)]),
  regionRef: z.string().min(1).max(128),
  basisSha256: z.hash('sha256'),
  displayName: z.string().trim().min(1).max(120),
  offsetX: z.number().finite().min(-10000).max(10000),
  offsetY: z.number().finite().min(-10000).max(10000),
});
export type GraphicExtractionStep = z.infer<typeof Extraction>;
const Pair = z.strictObject({ from: Hex, to: Hex, tolerance: z.number().min(0).max(45).optional() });
export const GraphicPaletteRecipeSchema = z.strictObject({
  recipeName: z.string().trim().min(1).max(80).optional(),
  layerNames: z.array(z.string()).min(1).optional(),
  colors: z.array(Pair),
  visibility: z.array(z.strictObject({ name: z.string(), visible: z.boolean() })).min(1).optional(),
  extraction: Extraction.optional(),
}).refine(step => step.extraction
  ? !step.colors.length && !step.visibility && !step.layerNames
  : step.colors.length > 0 || Boolean(step.visibility?.length));
export type PalettePair = z.infer<typeof Pair>;
export type GraphicPaletteRecipe = z.infer<typeof GraphicPaletteRecipeSchema>;
export const GraphicPaletteChainSchema = z.array(GraphicPaletteRecipeSchema).min(1).max(16);


export function hueOf(r: number, g: number, b: number) {
  const max = Math.max(r, g, b), min = Math.min(r, g, b), delta = max - min;
  if (!delta) return undefined;
  const sector = max === r ? (g - b) / delta : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4;
  return (sector * 60 + 360) % 360;
}

export function shiftedHue(hue: number, min: number, chroma: number) {
  const h = ((hue + 360) % 360) / 60;
  const second = chroma * (1 - Math.abs(h % 2 - 1));
  const channels = h < 1 ? [chroma, second, 0] : h < 2 ? [second, chroma, 0] : h < 3 ? [0, chroma, second] :
    h < 4 ? [0, second, chroma] : h < 5 ? [second, 0, chroma] : [chroma, 0, second];
  return channels.map(channel => Math.round(channel + min));
}

function tone(hex: string) {
  const rgb = [1, 3, 5].map(pos => parseInt(hex.slice(pos, pos + 2), 16)) as [number, number, number];
  const high = Math.max(...rgb), low = Math.min(...rgb);
  const light = (high + low) / 510;
  const chroma = (high - low) / 255;
  return { hue: hueOf(...rgb), light, chroma, saturation: chroma ? chroma / (1 - Math.abs(2 * light - 1)) : 0 };
}

// Map the picked shade to the destination while retaining relative distance
// to black in the folds and to white on the highlights.
function remap(value: number, from: number, to: number) {
  if (value === from) return to;
  return value < from ? value / from * to : 1 - (1 - value) / (1 - from) * (1 - to);
}

/** Resolve once with the existing exact-first and closest-range policy.
 * Ownership is the winning original pair, including explicit identity protection. */
export function paletteReplacementMatch(rows: readonly PalettePair[], memoLimit = Infinity) {
  type Match = { color: string; pairIndex?: number };
  const exact = new Map<string, Match>();
  const ranges: { source: ReturnType<typeof tone>; target: ReturnType<typeof tone>; tolerance: number; pairIndex: number }[] = [];
  for (const [pairIndex, pair] of rows.entries()) {
    const from = pair.from.toUpperCase(), to = pair.to.toUpperCase();
    if (!/^#[\dA-F]{6}$/u.test(from) || !/^#[\dA-F]{6}$/u.test(to)) throw Error('请选择有效的原色和新色。');
    if (exact.has(from)) throw Error('同一种原色只能指定一个新色。');
    exact.set(from, { color: to, pairIndex });
    if (pair.tolerance && from !== to) {
      const source = tone(from), target = tone(to);
      if (source.hue !== undefined) ranges.push({ source, target, tolerance: pair.tolerance, pairIndex });
    }
  }
  return (color: string): Match => {
    const direct = exact.get(color);
    if (direct || !ranges.length) return direct ?? { color };
    const sample = tone(color);
    if (sample.hue === undefined || sample.chroma < .04) return { color };
    let best = Infinity, result: Match = { color };
    for (const { source, target, tolerance, pairIndex } of ranges) {
      // A washed-out brown trim can share red cloth's hue. Include saturation
      // in the radius but keep lightness free so deep folds still follow.
      const angle = (sample.hue - source.hue! + 540) % 360 - 180;
      const distance = Math.hypot(angle, 30 * (sample.saturation - source.saturation));
      const score = distance + Math.abs(sample.light - source.light);
      if (distance > tolerance || score >= best) continue;
      best = score;
      const light = remap(sample.light, source.light, target.light);
      const saturation = target.saturation ? Math.min(1, sample.saturation * target.saturation / source.saturation) : 0;
      const chroma = (1 - Math.abs(2 * light - 1)) * saturation;
      const channels = shiftedHue(sample.hue + (target.hue ?? 0) - source.hue!, (light - chroma / 2) * 255, chroma * 255);
      result = { color: '#' + channels.map(n => n.toString(16).padStart(2, '0')).join('').toUpperCase(), pairIndex };
    }
    if (exact.size < memoLimit) exact.set(color, result);
    return result;
  };
}

/** Existing callers need only the actual replacement color. */
export function paletteReplacement(rows: readonly PalettePair[], memoLimit = Infinity) {
  const match = paletteReplacementMatch(rows, memoLimit);
  return (color: string) => match(color).color;
}
