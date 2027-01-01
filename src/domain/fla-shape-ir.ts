import type { AdaptivePartsCharacter } from './models';
import {
  type FlaEditableShapeRegion,
  type FlaEditableStroke,
  type FlaShapeBounds,
  type FlaVectorContour,
  type FlaVectorPathCommand,
} from './fla-shape-vector';
import { faceLabel, isFaceOccluder } from './selectors/nativeActionFace';

export interface FlaShapeIR {
  readonly version: 1;
  readonly viewBox: FlaShapeBounds;
  readonly regions: readonly FlaEditableShapeRegion[];
  readonly coveragePathData: readonly string[];
}

export interface ActorPosePartBuckets<TPart = AdaptivePartsCharacter['parts'][number]> {
  readonly backStatic: readonly TPart[];
  readonly dynamic: readonly TPart[];
  readonly frontOccluders: readonly TPart[];
}

const DYNAMIC_PART_NAME_RE = /(?:嘴|口|眼|眉|瞳|泪|汗|手|臂|掌|指|拳|表情|mouth|eye|brow|hand|arm|face|head)/iu;

function parseNumericTokens(raw: string): number[] {
  const matches = raw.match(/[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/giu);
  if (!matches) return [];
  const nums: number[] = [];
  for (const token of matches) {
    const value = Number(token);
    if (Number.isFinite(value)) nums.push(value);
  }
  return nums;
}

function parseSvgPathToContours(d: string): { contours: FlaVectorContour[]; bounds: FlaShapeBounds } | null {
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gu);
  if (!tokens || tokens.length === 0) return null;

  const contours: FlaVectorContour[] = [];
  let commands: FlaVectorPathCommand[] = [];
  let closed = false;
  let cx = 0;
  let cy = 0;
  let startX = 0;
  let startY = 0;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const includePoint = (x: number, y: number) => {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  };

  const flushContour = () => {
    if (commands.length > 0) {
      contours.push({ closed, commands });
      commands = [];
      closed = false;
    }
  };

  let i = 0;
  let cmd = '';
  const nextNum = (): number | null => {
    if (i >= tokens.length) return null;
    const val = Number(tokens[i]);
    if (!Number.isFinite(val)) return null;
    i += 1;
    return val;
  };

  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (/^[a-zA-Z]$/u.test(tok)) {
      cmd = tok;
      i += 1;
    }
    switch (cmd) {
      case 'M':
      case 'm': {
        const x0 = nextNum();
        const y0 = nextNum();
        if (x0 === null || y0 === null) return null;
        flushContour();
        cx = cmd === 'm' ? cx + x0 : x0;
        cy = cmd === 'm' ? cy + y0 : y0;
        startX = cx;
        startY = cy;
        includePoint(cx, cy);
        commands.push({ type: 'M', x: cx, y: cy });
        cmd = cmd === 'm' ? 'l' : 'L';
        break;
      }
      case 'L':
      case 'l': {
        const x0 = nextNum();
        const y0 = nextNum();
        if (x0 === null || y0 === null) return null;
        cx = cmd === 'l' ? cx + x0 : x0;
        cy = cmd === 'l' ? cy + y0 : y0;
        includePoint(cx, cy);
        commands.push({ type: 'L', x: cx, y: cy });
        break;
      }
      case 'H':
      case 'h': {
        const x0 = nextNum();
        if (x0 === null) return null;
        cx = cmd === 'h' ? cx + x0 : x0;
        includePoint(cx, cy);
        commands.push({ type: 'L', x: cx, y: cy });
        break;
      }
      case 'V':
      case 'v': {
        const y0 = nextNum();
        if (y0 === null) return null;
        cy = cmd === 'v' ? cy + y0 : y0;
        includePoint(cx, cy);
        commands.push({ type: 'L', x: cx, y: cy });
        break;
      }
      case 'Q':
      case 'q': {
        const qx = nextNum();
        const qy = nextNum();
        const x0 = nextNum();
        const y0 = nextNum();
        if (qx === null || qy === null || x0 === null || y0 === null) return null;
        const absQx = cmd === 'q' ? cx + qx : qx;
        const absQy = cmd === 'q' ? cy + qy : qy;
        cx = cmd === 'q' ? cx + x0 : x0;
        cy = cmd === 'q' ? cy + y0 : y0;
        includePoint(absQx, absQy);
        includePoint(cx, cy);
        commands.push({ type: 'Q', cx: absQx, cy: absQy, x: cx, y: cy });
        break;
      }
      case 'C':
      case 'c': {
        const c1x = nextNum();
        const c1y = nextNum();
        const c2x = nextNum();
        const c2y = nextNum();
        const x0 = nextNum();
        const y0 = nextNum();
        if (c1x === null || c1y === null || c2x === null || c2y === null || x0 === null || y0 === null) return null;
        const a1x = cmd === 'c' ? cx + c1x : c1x;
        const a1y = cmd === 'c' ? cy + c1y : c1y;
        const a2x = cmd === 'c' ? cx + c2x : c2x;
        const a2y = cmd === 'c' ? cy + c2y : c2y;
        cx = cmd === 'c' ? cx + x0 : x0;
        cy = cmd === 'c' ? cy + y0 : y0;
        includePoint(a1x, a1y);
        includePoint(a2x, a2y);
        includePoint(cx, cy);
        commands.push({ type: 'C', c1x: a1x, c1y: a1y, c2x: a2x, c2y: a2y, x: cx, y: cy });
        break;
      }
      case 'Z':
      case 'z': {
        closed = true;
        cx = startX;
        cy = startY;
        commands.push({ type: 'Z' });
        flushContour();
        break;
      }
      default:
        return null;
    }
  }
  flushContour();
  if (contours.length === 0 || !Number.isFinite(minX) || !Number.isFinite(minY)) return null;
  return {
    contours,
    bounds: {
      x: minX,
      y: minY,
      width: Math.max(0, maxX - minX),
      height: Math.max(0, maxY - minY),
    },
  };
}

function readAttr(tag: string, name: string): string | undefined {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'iu');
  const match = tag.match(re);
  return match ? (match[1] ?? match[2]) : undefined;
}

/**
 * Compile pure vector `<path>` geometry from an FLA SVG fragment into compact `FlaShapeIR`
 * (#2728). Returns undefined if unsupported elements (filters/text/images) are present so
 * callers cleanly retain legacy SVG fallback compatibility.
 */
export function compileFlaShapeIrFromSvg(svg: string): FlaShapeIR | undefined {
  // Reject SVGs with transforms, defs/clipPath/masks, or non-path primitives so
  // callers cleanly retain legacy SVG fallback without corrupting vector geometry.
  if (
    /<(?:text|image|filter|foreignObject|use|defs|clipPath|mask|rect|circle|ellipse|polygon|polyline|line)\b/iu.test(svg) ||
    /\btransform\s*=/iu.test(svg)
  ) {
    return undefined;
  }
  const svgTag = svg.match(/<svg\b[^>]*>/iu)?.[0];
  if (!svgTag) return undefined;

  const vbStr = readAttr(svgTag, 'viewBox');
  const vbNums = vbStr ? parseNumericTokens(vbStr) : [];
  const widthAttr = Number(readAttr(svgTag, 'width'));
  const heightAttr = Number(readAttr(svgTag, 'height'));
  const viewBox: FlaShapeBounds =
    vbNums.length >= 4
      ? { x: vbNums[0]!, y: vbNums[1]!, width: Math.max(0, vbNums[2]!), height: Math.max(0, vbNums[3]!) }
      : Number.isFinite(widthAttr) && Number.isFinite(heightAttr) && widthAttr > 0 && heightAttr > 0
        ? { x: 0, y: 0, width: widthAttr, height: heightAttr }
        : { x: 0, y: 0, width: 0, height: 0 };

  const pathTags = [...svg.matchAll(/<path\b[^>]*>/giu)].map((m) => m[0]);
  if (pathTags.length === 0) return undefined;

  const regions: FlaEditableShapeRegion[] = [];
  const coveragePathData: string[] = [];

  for (let idx = 0; idx < pathTags.length; idx += 1) {
    const tag = pathTags[idx]!;
    const d = readAttr(tag, 'd')?.trim();
    if (!d) continue;
    const parsed = parseSvgPathToContours(d);
    if (!parsed) return undefined;

    const fillRaw = readAttr(tag, 'fill')?.trim();
    const fillOpacityRaw = Number(readAttr(tag, 'fill-opacity') ?? readAttr(tag, 'opacity') ?? '1');
    const fillOpacity = Number.isFinite(fillOpacityRaw) ? Math.max(0, Math.min(1, fillOpacityRaw)) : 1;
    const fillRule: 'nonzero' | 'evenodd' = readAttr(tag, 'fill-rule') === 'evenodd' ? 'evenodd' : 'nonzero';
    const strokeRaw = readAttr(tag, 'stroke')?.trim();
    const strokeWidthRaw = Number(readAttr(tag, 'stroke-width') ?? '1');
    const strokeOpacityRaw = Number(readAttr(tag, 'stroke-opacity') ?? readAttr(tag, 'opacity') ?? '1');
    const strokeCapRaw = readAttr(tag, 'stroke-linecap');
    const strokeJoinRaw = readAttr(tag, 'stroke-linejoin');
    const miterRaw = Number(readAttr(tag, 'stroke-miterlimit') ?? '4');

    const strokes: FlaEditableStroke[] = [];
    if (strokeRaw && strokeRaw !== 'none' && Number.isFinite(strokeWidthRaw) && strokeWidthRaw > 0) {
      const lineCap = strokeCapRaw === 'butt' || strokeCapRaw === 'square' ? strokeCapRaw : 'round';
      const lineJoin = strokeJoinRaw === 'miter' || strokeJoinRaw === 'bevel' ? strokeJoinRaw : 'round';
      const strokeOpacity = Number.isFinite(strokeOpacityRaw) ? Math.max(0, Math.min(1, strokeOpacityRaw)) : 1;
      const miterLimit = Number.isFinite(miterRaw) && miterRaw > 0 ? miterRaw : 4;
      for (const contour of parsed.contours) {
        strokes.push({
          color: strokeRaw,
          opacity: strokeOpacity,
          lineWidth: strokeWidthRaw,
          lineCap,
          lineJoin,
          miterLimit,
          closed: contour.closed,
          commands: contour.commands,
        });
      }
    }

    const hasSolidFill = Boolean(fillRaw && fillRaw !== 'none' && !fillRaw.startsWith('url('));
    const isGradientRef = Boolean(fillRaw && fillRaw.startsWith('url('));
    const fill = hasSolidFill
      ? { kind: 'solid' as const, color: fillRaw!, opacity: fillOpacity, fillRule }
      : isGradientRef
        ? { kind: 'gradient-ref' as const, svgPaint: fillRaw!, opacity: fillOpacity, fillRule }
        : { kind: 'preserved' as const, opacity: fillRaw === 'none' ? 0 : fillOpacity, fillRule };

    regions.push({
      regionRef: `ir-region-${idx}`,
      fill,
      contours: parsed.contours,
      strokes,
      bounds: parsed.bounds,
    });
    coveragePathData.push(d);
  }

  if (regions.length === 0) return undefined;
  return { version: 1, viewBox, regions, coveragePathData };
}

/** Materialize editable `FlaEditableShapeRegion` entries from compact `FlaShapeIR`. */
export function flaShapeIrToEditableRegions(ir: FlaShapeIR): FlaEditableShapeRegion[] {
  return ir.regions.map((region) => ({
    ...region,
    fill: { ...region.fill },
    contours: region.contours.map((c) => ({ closed: c.closed, commands: [...c.commands] })),
    strokes: region.strokes.map((s) => ({ ...s, commands: [...s.commands] })),
    bounds: { ...region.bounds },
  }));
}

/**
 * Partition an actor pose's parts into back-static, dynamic (face/mouth/eyes/hands), and
 * front-occluder buckets in original drawOrder without sample-specific indices or coordinates (#2728 Q22).
 */
export function classifyActorPoseBuckets<
  TPart extends Pick<AdaptivePartsCharacter['parts'][number], 'partId' | 'displayName' | 'drawOrder' | 'visible'>,
>(
  parts: readonly TPart[],
  options?: {
    readonly facePartId?: string;
    readonly mouthPartId?: string;
    readonly dynamicPartIds?: ReadonlySet<string>;
  },
): ActorPosePartBuckets<TPart> {
  const ordered = [...parts].sort((a, b) => a.drawOrder - b.drawOrder);
  const backStatic: TPart[] = [];
  const dynamic: TPart[] = [];
  const frontOccluders: TPart[] = [];

  const faceIdx = ordered.findIndex(
    (p) =>
      (options?.facePartId && p.partId === options.facePartId) ||
      (!options?.facePartId && faceLabel(p.displayName ?? '') > 0),
  );

  for (let i = 0; i < ordered.length; i += 1) {
    const part = ordered[i]!;
    const label = part.displayName ?? '';
    const isExplicitDynamic =
      part.partId === options?.facePartId ||
      part.partId === options?.mouthPartId ||
      Boolean(options?.dynamicPartIds?.has(part.partId));

    if (isExplicitDynamic) {
      dynamic.push(part);
      continue;
    }

    const isAfterFace = faceIdx >= 0 && i > faceIdx;
    if (isAfterFace && isFaceOccluder(label)) {
      frontOccluders.push(part);
      continue;
    }

    if (DYNAMIC_PART_NAME_RE.test(label) && !isFaceOccluder(label)) {
      dynamic.push(part);
      continue;
    }

    if (isAfterFace) {
      frontOccluders.push(part);
    } else {
      backStatic.push(part);
    }
  }

  return { backStatic, dynamic, frontOccluders };
}
