import { invertAffineMatrix, multiplyAffineMatrices as multiply, projectAffinePoint, type AffineMatrix2D } from '../../shared/affine-matrix';
import type { EvaluatedFlaGraphicNode as Node, EvaluatedFlaGraphicVisual as Graphic } from '../evaluate-fla-graphic';
import { sameNodePath } from '../fla-graphic-subtree';
import { flattenSvgPathContours } from '../fla-shape-vector';
import { FACE_GRID_SIZE as size, visibleFaceArea } from '../geometry/visibleFaceArea';
import { isFaceOccluder, type LocatedFace } from './nativeActionFace';
import type { FlaGraphicStructure, FlaGraphicStructureNode } from '../models/flaGraphicStructure';

type Drawing = Extract<FlaGraphicStructureNode, { type: 'opaque' }>;
const sharedContours = new WeakMap<FlaGraphicStructure, Map<string, Drawing>>();

// Opaque held drawings store their optional fitting paths only once per asset.
function contourFor(source: Drawing, structure?: FlaGraphicStructure): Drawing | undefined {
  if (source.coveragePathData || !structure || !source.fallbackAssetId) return source;
  let cached = sharedContours.get(structure);
  if (!cached) {
    const drawings = new Map<string, Drawing>();
    function visit(node: FlaGraphicStructureNode) {
      if (node.type === 'symbol' || node.type === 'group') node.children?.forEach(visit);
      else if (node.type === 'opaque' && node.fallbackScope === 'subtree' && node.coveragePathData && node.fallbackAssetId) {
        drawings.set(node.fallbackAssetId, node);
      }
    }
    structure.frames.forEach(frame => frame.layers.forEach(layer => layer.nodes.forEach(visit)));
    Object.values(structure.symbolDefinitions ?? {}).forEach(symbol => symbol.children.forEach(visit));
    sharedContours.set(structure, drawings);
    cached = drawings;
  }
  return cached.get(source.fallbackAssetId);
}

const regions = new WeakMap<Graphic, Map<string, AffineMatrix2D | undefined>>();

// Scan each edge only across the rows it intersects. The signed crossings
// preserve holes within a single SVG fill, including under mirrored transforms.
function paintFill(grid: Uint8Array, path: string, matrix: AffineMatrix2D, value: number): void {
  const crossings = new Int32Array(size * size);
  for (const contour of flattenSvgPathContours(path)) {
    if (contour.length < 3) continue;
    let a = projectAffinePoint(matrix, contour.at(-1)!);
    for (const point of contour) {
      const b = projectAffinePoint(matrix, point);
      const start = Math.max(0, Math.ceil(Math.min(a.y, b.y) * size - 0.5));
      const end = Math.min(size, Math.ceil(Math.max(a.y, b.y) * size - 0.5));
      for (let y = start; y < end; y++) {
        const x = a.x + ((y + 0.5) / size - a.y) * (b.x - a.x) / (b.y - a.y);
        const column = Math.max(0, Math.ceil(x * size - 0.5));
        if (column < size) crossings[y * size + column]! += b.y > a.y ? 1 : -1;
      }
      a = b;
    }
  }
  let winding = 0;
  for (let i = 0; i < crossings.length; i++) {
    if (!(i % size)) winding = 0;
    winding += crossings[i]!;
    if (winding) grid[i] = value;
  }
}

/** The usable rectangle is relative to the uncropped, unmirrored skin.
 * Never infer coverage from colour, opaque fallback rectangles or back hair. */
export function nativeFaceRegion(visual: Graphic, face: LocatedFace, structure?: FlaGraphicStructure): AffineMatrix2D | undefined {
  const inverse = invertAffineMatrix(face.matrix);
  if (!inverse) return;
  const key = JSON.stringify(face.path);
  const cached = regions.get(visual);
  if (cached?.has(key)) return cached.get(key);
  const grid = new Uint8Array(size * size);
  let foreground = false;
  const visit = (node: Node): void => {
    if (!node.renderable || node.clipPaths.length) return;
    const source = node.source;
    if (source.type === 'group' || source.type === 'symbol') {
      if (source.opacity === 0 || (source.type === 'symbol' && /侧面眼|侧脸眼|五官|表情/iu.test(source.symbolRef))) return;
      node.children.forEach(visit);
      return;
    }
    const base = sameNodePath(node.path, face.path);
    if (base) foreground = true;
    if (!foreground || source.type !== 'opaque' || source.fallbackScope !== 'subtree' ||
        !source.fallbackViewBox || node.vectorVisual) return;
    const drawing = contourFor(source, structure);
    if (!drawing?.coveragePathData?.length) return;
    const { x, y } = source.fallbackViewBox;
    const matrix = multiply(inverse, multiply(node.worldTransform, { a: 1, b: 0, c: 0, d: 1, tx: -x, ty: -y }));
    drawing.coveragePathData.forEach((path, i) => {
      if (!drawing.coverageZeroAlphaColors?.[i]) paintFill(grid, path, matrix, base ? 1 : 0);
    });
  };
  for (const layer of visual.layers ?? []) {
    if (!foreground || isFaceOccluder(layer.name)) {
      layer.nodes.forEach(visit);
    }
  }
  const { best, dx, dy } = visibleFaceArea((x, y) => !!grid[y * size + x]);
  const scale = best / size;
  const region = scale < 0.1 ? undefined : {
    a: scale, b: 0, c: 0, d: scale, tx: (1 - scale) / 2 + dx / size, ty: (1 - scale) / 2 + dy / size,
  };
  if (cached) cached.set(key, region);
  else regions.set(visual, new Map([[key, region]]));
  return region;
}
