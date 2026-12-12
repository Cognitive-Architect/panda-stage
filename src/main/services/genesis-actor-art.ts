import {
  GENESIS_ACTOR_PARTS, GENESIS_ACTOR_SWATCHES, genesisActorImageKeys,
  type GenesisActorInput,
} from '../../domain/services/GenesisActorService';
import { encodeRgbaPng } from './sprite-sheet-atlas';

type RGB = readonly [number, number, number];
type Raster = { width: number; height: number; data: Uint8Array };
type Shape = { x: number; y: number; w: number; h: number; rgb: RGB; radius: number };
const ink: RGB = [30, 39, 59];
const skin: RGB = [249, 193, 151];
const shade: RGB = [197, 126, 98];
const pants: RGB = [65, 77, 104];
const cream: RGB = [245, 235, 205];
const pink: RGB = [222, 119, 117];
const colorOf = (hex: string): RGB => [
  Number.parseInt(hex.slice(1, 3), 16), Number.parseInt(hex.slice(3, 5), 16), Number.parseInt(hex.slice(5, 7), 16),
];

const box = (x: number, y: number, w: number, h: number, radius: number, rgb: RGB): Shape => ({ x, y, w, h, radius, rgb });

function covers(s: Shape, x: number, y: number): boolean {
  const dx = Math.abs(x - s.x - s.w / 2) - s.w / 2 + s.radius;
  const dy = Math.abs(y - s.y - s.h / 2) - s.h / 2 + s.radius;
  return Math.hypot(Math.max(0, dx), Math.max(0, dy)) <= s.radius;
}

function rasterize(width: number, height: number, shapes: readonly Shape[]): Raster {
  const data = new Uint8Array(width * height * 4);
  const layers = [...shapes].reverse();
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let r = 0, g = 0, b = 0, samples = 0;
      for (const dy of [0.25, 0.75]) for (const dx of [0.25, 0.75]) {
        const shape = layers.find(s => covers(s, x + dx, y + dy));
        if (!shape) continue;
        r += shape.rgb[0]; g += shape.rgb[1]; b += shape.rgb[2]; samples += 1;
      }
      if (samples) data.set([r / samples, g / samples, b / samples, 255 * samples / 4], (y * width + x) * 4);
    }
  }
  return { width, height, data };
}

function art(key: string, width: number, height: number, color: RGB): readonly Shape[] {
  const uniform = (fill: RGB, radius: number): Shape[] => [
    box(1, 1, width - 2, height - 2, radius, ink),
    box(3, 3, width - 6, height - 6, radius - 2, fill),
  ];
  switch (key) {
    case 'neutral':
    case 'happy':
    case 'open':
      return [
        box(2, 2, 80, 79, 31, ink), box(5, 7, 74, 71, 28, skin),
        box(5, 4, 74, 26, 12, ink), box(8, 15, 22, 22, 9, ink),
        box(25, 39, 7, 9, 3, ink), box(53, 39, 7, 9, 3, ink),
        box(16, 51, 10, 5, 2, pink), box(59, 51, 10, 5, 2, pink),
        ...(key === 'open' ? [box(35, 54, 14, 17, 7, ink), box(38, 63, 8, 5, 2, pink)] :
          key === 'happy' ? [box(31, 54, 22, 14, 6, ink), box(35, 55, 14, 4, 2, cream)] :
            [box(35, 58, 14, 3, 1, shade)]),
      ];
    case 'torso':
      return [...uniform(color, 16), box(31, 10, 10, 10, 5, cream), box(11, 50, 50, 5, 2, ink)];
    case 'sleeve':
      return [...uniform(color, 9), box(4, 25, width - 8, 5, 2, cream)];
    case 'neck':
    case 'forearm':
    case 'hand':
      return uniform(skin, 9);
    case 'thigh':
    case 'shin':
    case 'pelvis':
      return uniform(pants, 10);
    case 'foot':
      return [...uniform(ink, 8), box(5, 14, width - 10, 3, 1, cream)];
    default:
      throw new Error('未知的内置替身图片。');
  }
}

/** Small original, deterministic sprites. No downloads, packaged absolute
 * paths, canvas dependencies or network services. Only the requested variant
 * is generated; non-colour-bearing pieces deduplicate by content. */
export function renderGenesisActorImages(input: GenesisActorInput): ReadonlyMap<string, Uint8Array> {
  const color = colorOf(GENESIS_ACTOR_SWATCHES[input.color]);
  return new Map(genesisActorImageKeys(input.template).map(key => {
    if (input.template === 'image') {
      const shapes = GENESIS_ACTOR_PARTS.flatMap(p =>
        art(p.key === 'head' ? key : p.image, p.width, p.height, color)
          .map(s => ({ ...s, x: s.x + p.x + 57, y: s.y + p.y + 157 })));
      return [key, encodeRgbaPng(rasterize(114, 254, shapes))];
    }
    const p = GENESIS_ACTOR_PARTS.find(p => p.image === key) ?? GENESIS_ACTOR_PARTS.find(p => p.key === 'head')!;
    return [key, encodeRgbaPng(rasterize(p.width, p.height, art(key, p.width, p.height, color)))];
  }));
}

/** Compact original blocking art. The formal background/prop Layers keep
 * editable transforms and names; no external image or embedded label. */
export function renderGenesisScenery(name: import('../../domain/scene/genesisSceneNeeds').GenesisSceneryName): Uint8Array {
  if (name === '圆凳' || name === '方箱') {
    const shapes = name === '圆凳'
      ? [box(30, 45, 12, 46, 4, ink), box(76, 45, 12, 46, 4, ink), box(15, 26, 90, 28, 14, [198, 137, 84])]
      : [box(11, 12, 98, 76, 6, ink), box(15, 16, 90, 68, 3, [171, 117, 75]),
        box(24, 25, 72, 7, 2, [217, 158, 103]), box(24, 67, 72, 7, 2, [217, 158, 103])];
    return encodeRgbaPng(rasterize(120, 96, shapes));
  }
  const width = 480, height = 270;
  const data = new Uint8Array(width * height * 4);
  const sky: RGB = name === '草地' ? [156, 207, 220] : name === '夜色' ? [35, 43, 74] : [217, 204, 183];
  const ground: RGB = name === '草地' ? [92, 150, 101] : name === '夜色' ? [53, 68, 87] : [174, 145, 122];
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const horizon = name === '排练室' ? 177 : 175 + Math.round(Math.sin(x / 49) * 10);
      const color: RGB = name === '夜色' && Math.hypot(x - 377, y - 64) < 24 ? [235, 226, 184]
        : y > horizon ? ground : sky;
      const shade = Math.round((y - 120) / 20);
      const offset = (y * width + x) * 4;
      data[offset] = color[0] + shade;
      data[offset + 1] = color[1] + shade;
      data[offset + 2] = color[2] + shade;
      data[offset + 3] = 255;
    }
  }
  return encodeRgbaPng({ width, height, data });
}

/** G3 shares the existing artwork for named scenery; generated variants use
 * the same bounded PNG pipeline and are ordinary editable image layers. */
export function renderGenesisVisual(art: import('../../shared/genesis-visual-api').GenesisVisualArt): Uint8Array {
  const { style } = art;
  if (style !== 'solid' && style !== 'rectangle' && style !== 'circle' && style !== 'glow') {
    return renderGenesisScenery(style);
  }
  const size = art.size ?? 128;
  const rgb = colorOf(art.color ?? (style === 'glow' ? '#ffdb79' : '#609ca5'));
  if (style === 'solid') {
    // Match G1-C background coordinates and keep PNGs small.
    return encodeRgbaPng(rasterize(480, 270, [box(0, 0, 480, 270, 0, rgb)]));
  }
  const padding = style === 'glow' ? Math.round(size / 4) : 1;
  const side = size - padding * 2;
  return encodeRgbaPng(rasterize(size, size, [
    box(padding, padding, side, side, style === 'rectangle' ? 0 : side / 2, rgb),
  ]));
}
