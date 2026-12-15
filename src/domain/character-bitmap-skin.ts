import earcut from 'earcut';
import {
  invertAffineMatrix,
  multiplyAffineMatrices,
  type AffineMatrix2D,
} from '../shared/affine-matrix';
import {
  characterBoneWorldRestTransforms,
  type EvaluatedCharacterBonePose,
} from './character-bone-pose';
import type {
  CharacterBitmapSkin,
  CharacterBitmapSkinBindBone,
  CharacterBitmapSkinInfluence,
  CharacterBitmapSkinVertex,
  CharacterBitmapSkinVertexWeights,
} from './models/characterBitmapSkin';
import type { CharacterBone } from './models/character';
import type { EvaluatedPinWarpMesh } from './pin-warp';
import { vectorSkinSegmentDistanceSquared } from './character-vector-skin';

/**
 * V3｜Multi-Bone Bitmap Mesh Skinning (Q33–Q50, U03).
 *
 * - Contour tracing + RDP simplification + adaptive joint-dense interior sampling
 *   + Earcut triangulation + mask-filtered triangle subdivision.
 * - Geodesic mesh-graph connectivity weight computation with inverse-distance^4
 *   falloff (AniCraft math) so adjacent limbs do not pull each other.
 * - Exact Linear Blend Skinning contract:
 *   `p' = Σ w_i * M_pose_i * inverse(M_bind_i) * p_bind`
 * - Rest exactness: identity bone deltas yield `deformed: false` with zero drift.
 * - Outputs `EvaluatedPinWarpMesh` consumed by the existing Stage / Preview / Export
 *   `drawPinWarpImage` triangle renderer without creating a second renderer.
 */

export interface Point2D {
  readonly x: number;
  readonly y: number;
}

export interface BitmapSkinMeshGenerateOptions {
  readonly skinId?: string;
  readonly partId: string;
  readonly mode?: 'flexible' | 'rigid-hybrid';
  /** Base interior grid spacing in pixels (smaller = denser). Default auto-scaled to image size. */
  readonly gridSpacingPx?: number;
  /** Extra joint-proximity refinement radius in pixels. */
  readonly jointRefineRadiusPx?: number;
  /** Contour RDP simplification epsilon in pixels. */
  readonly contourSimplifyPx?: number;
  /** Max bone influences per vertex (1..8, default 4). */
  readonly maxInfluences?: number;
  /** Optional bone IDs whose nearest vertices stay 100% rigid (face/glasses/props). */
  readonly rigidBoneIds?: readonly string[];
  /** Affine mapping Part source image pixels (u, v) -> Character rest space (x, y). */
  readonly imageToCharacter: AffineMatrix2D;
}

export interface EvaluatedBitmapSkinResult {
  readonly ok: true;
  readonly deformed: boolean;
  readonly mesh: EvaluatedPinWarpMesh;
  readonly vertexCount: number;
  readonly triangleCount: number;
}

export type BitmapSkinEvaluationOutcome =
  | EvaluatedBitmapSkinResult
  | { readonly ok: false; readonly reason: string };

const REST_EPSILON = 1e-5;
const NEAR_DISTANCE = 0.5;
const FAINT_WEIGHT = 0.01;

function applyAffine(m: AffineMatrix2D, p: Point2D): Point2D {
  return { x: m.a * p.x + m.c * p.y + m.tx, y: m.b * p.x + m.d * p.y + m.ty };
}

function isNearIdentity(m: AffineMatrix2D): boolean {
  return (
    Math.abs(m.a - 1) <= REST_EPSILON &&
    Math.abs(m.b) <= REST_EPSILON &&
    Math.abs(m.c) <= REST_EPSILON &&
    Math.abs(m.d - 1) <= REST_EPSILON &&
    Math.abs(m.tx) <= REST_EPSILON &&
    Math.abs(m.ty) <= REST_EPSILON
  );
}

function signedTriangleArea(a: Point2D, b: Point2D, c: Point2D): number {
  return ((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)) * 0.5;
}

/** Ramer-Douglas-Peucker polyline simplification. */
function simplifyClosedLoop(points: readonly Point2D[], epsilon: number): Point2D[] {
  if (points.length <= 4) return [...points];
  const rdp = (pts: readonly Point2D[], start: number, end: number): Point2D[] => {
    const a = pts[start]!;
    const b = pts[end]!;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lenSq = dx * dx + dy * dy;
    let maxDistSq = -1;
    let maxIdx = start;
    for (let i = start + 1; i < end; i += 1) {
      const p = pts[i]!;
      let dSq: number;
      if (lenSq <= 1e-9) {
        dSq = (p.x - a.x) ** 2 + (p.y - a.y) ** 2;
      } else {
        const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
        const px = a.x + t * dx;
        const py = a.y + t * dy;
        dSq = (p.x - px) ** 2 + (p.y - py) ** 2;
      }
      if (dSq > maxDistSq) {
        maxDistSq = dSq;
        maxIdx = i;
      }
    }
    if (maxDistSq > epsilon * epsilon && maxIdx > start && maxIdx < end) {
      const left = rdp(pts, start, maxIdx);
      const right = rdp(pts, maxIdx, end);
      return [...left.slice(0, -1), ...right];
    }
    return [a, b];
  };
  const mid = Math.floor(points.length / 2);
  const firstHalf = rdp(points, 0, mid);
  const secondHalf = rdp([...points.slice(mid), points[0]!], 0, points.length - mid);
  const combined = [...firstHalf.slice(0, -1), ...secondHalf.slice(0, -1)];
  return combined.length >= 3 ? combined : [...points.slice(0, 3)];
}

/**
 * Moore-Neighbor contour tracer extracting outer contours for every significant
 * connected foreground component (supports disconnected islands cleanly!).
 */
interface ComponentContourWithHoles {
  readonly outer: Point2D[];
  readonly holes: Point2D[][];
}

function traceMaskLoop(
  binaryGrid: Uint8Array,
  gridW: number,
  gridH: number,
  startX: number,
  startY: number,
  matchValue: number,
  maxSteps: number,
): Point2D[] {
  const dirs: readonly [number, number][] = [
    [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1],
  ];
  const trace: Point2D[] = [{ x: startX, y: startY }];
  let cx = startX;
  let cy = startY;
  let backtrackDir = 4; // came from left
  for (let step = 0; step < maxSteps; step += 1) {
    let found = false;
    for (let k = 1; k <= 8; k += 1) {
      const d = (backtrackDir + k) % 8;
      const nx = cx + dirs[d]![0];
      const ny = cy + dirs[d]![1];
      if (nx >= 0 && nx < gridW && ny >= 0 && ny < gridH && binaryGrid[ny * gridW + nx] === matchValue) {
        if (nx === startX && ny === startY && trace.length > 2) {
          return trace;
        }
        trace.push({ x: nx, y: ny });
        cx = nx;
        cy = ny;
        backtrackDir = (d + 4) % 8;
        found = true;
        break;
      }
    }
    if (!found) break;
  }
  return trace;
}

/**
 * R009: Traces outer boundary AND true interior holes for every disconnected foreground
 * component so `earcut(flat, holeIndices)` triangulates hollow shapes (e.g. arms on hips,
 * rings, openings) cleanly without bridging across empty transparent holes!
 */
function extractComponentContoursWithHoles(
  mask: Uint8Array,
  width: number,
  height: number,
  simplifyPx: number,
): ComponentContourWithHoles[] {
  const total = width * height;
  const labels = new Int32Array(total);
  const queue = new Int32Array(total);
  const contours: ComponentContourWithHoles[] = [];
  let nextLabel = 1;

  // Dilate mask by 1px into a padded copy so silhouette edges aren't clipped tightly.
  const padded = new Uint8Array(total);
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      if (!mask[row + x]) continue;
      padded[row + x] = 1;
      if (x > 0) padded[row + x - 1] = 1;
      if (x + 1 < width) padded[row + x + 1] = 1;
      if (y > 0) padded[row - width + x] = 1;
      if (y + 1 < height) padded[row + width + x] = 1;
    }
  }

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = y * width + x;
      if (!padded[idx] || labels[idx]) continue;

      const label = nextLabel++;
      let qHead = 0;
      let qTail = 0;
      let compMinX = x;
      let compMinY = y;
      let compMaxX = x;
      let compMaxY = y;
      let count = 0;
      labels[idx] = label;
      queue[qTail++] = idx;
      while (qHead < qTail) {
        const cur = queue[qHead++]!;
        const cx = cur % width;
        const cy = (cur - cx) / width;
        count += 1;
        if (cx < compMinX) compMinX = cx;
        if (cy < compMinY) compMinY = cy;
        if (cx > compMaxX) compMaxX = cx;
        if (cy > compMaxY) compMaxY = cy;
        const nbs = [
          cx > 0 ? cur - 1 : -1,
          cx + 1 < width ? cur + 1 : -1,
          cy > 0 ? cur - width : -1,
          cy + 1 < height ? cur + width : -1,
        ];
        for (const n of nbs) {
          if (n >= 0 && padded[n] && !labels[n]) {
            labels[n] = label;
            queue[qTail++] = n;
          }
        }
      }

      if (count < 16) continue;

      // Build tight binary grid for this component (padded by 1px border for hole detection)
      const bx0 = Math.max(0, compMinX - 1);
      const by0 = Math.max(0, compMinY - 1);
      const bx1 = Math.min(width - 1, compMaxX + 1);
      const by1 = Math.min(height - 1, compMaxY + 1);
      const bw = bx1 - bx0 + 3; // +1 outer air ring on all 4 sides
      const bh = by1 - by0 + 3;
      const compGrid = new Uint8Array(bw * bh);
      for (let py = by0; py <= by1; py += 1) {
        for (let px = bx0; px <= bx1; px += 1) {
          if (labels[py * width + px] === label) {
            compGrid[(py - by0 + 1) * bw + (px - bx0 + 1)] = 1;
          }
        }
      }

      // Trace outer boundary starting from top-left pixel
      const rawOuter = traceMaskLoop(
        compGrid,
        bw,
        bh,
        x - bx0 + 1,
        y - by0 + 1,
        1,
        Math.min(20_000, count * 4 + 32),
      ).map((p) => ({ x: p.x - 1 + bx0, y: p.y - 1 + by0 }));

      let outer: Point2D[] = [];
      if (rawOuter.length >= 3) {
        outer = simplifyClosedLoop(rawOuter, simplifyPx);
      }
      if (outer.length < 3) {
        outer = [
          { x: compMinX, y: compMinY },
          { x: compMaxX, y: compMinY },
          { x: compMaxX, y: compMaxY },
          { x: compMinX, y: compMaxY },
        ];
      }

      // Detect true interior holes using exact un-padded `mask` inside this component's bbox:
      // flood-fill exterior air from (0,0) in `compGrid`, then any remaining 0-connected component
      // with >= 16 pixels is a genuine interior hole!
      const rawHoleGrid = new Uint8Array(bw * bh);
      for (let py = by0; py <= by1; py += 1) {
        for (let px = bx0; px <= bx1; px += 1) {
          if (labels[py * width + px] === label && mask[py * width + px]) {
            rawHoleGrid[(py - by0 + 1) * bw + (px - bx0 + 1)] = 1;
          }
        }
      }
      const airVisited = new Uint8Array(bw * bh);
      const airQueue = new Int32Array(bw * bh);
      let ah = 0;
      let at = 0;
      airVisited[0] = 1;
      airQueue[at++] = 0;
      while (ah < at) {
        const cur = airQueue[ah++]!;
        const ax = cur % bw;
        const ay = (cur - ax) / bw;
        const nbs = [
          ax > 0 ? cur - 1 : -1,
          ax + 1 < bw ? cur + 1 : -1,
          ay > 0 ? cur - bw : -1,
          ay + 1 < bh ? cur + bw : -1,
        ];
        for (const n of nbs) {
          if (n >= 0 && !airVisited[n] && rawHoleGrid[n] === 0) {
            airVisited[n] = 1;
            airQueue[at++] = n;
          }
        }
      }

      const holes: Point2D[][] = [];
      const holeLabels = new Int32Array(bw * bh);
      let nextHole = 1;
      for (let hy = 1; hy < bh - 1; hy += 1) {
        for (let hx = 1; hx < bw - 1; hx += 1) {
          const hIdx = hy * bw + hx;
          if (rawHoleGrid[hIdx] !== 0 || airVisited[hIdx] || holeLabels[hIdx]) continue;
          const hLabel = nextHole++;
          let hHead = 0;
          let hTail = 0;
          let hPixels = 0;
          holeLabels[hIdx] = hLabel;
          airQueue[hTail++] = hIdx;
          while (hHead < hTail) {
            const cur = airQueue[hHead++]!;
            const cx = cur % bw;
            const cy = (cur - cx) / bw;
            hPixels += 1;
            const nbs = [
              cx > 0 ? cur - 1 : -1,
              cx + 1 < bw ? cur + 1 : -1,
              cy > 0 ? cur - bw : -1,
              cy + 1 < bh ? cur + bw : -1,
            ];
            for (const n of nbs) {
              if (n >= 0 && rawHoleGrid[n] === 0 && !airVisited[n] && !holeLabels[n]) {
                holeLabels[n] = hLabel;
                airQueue[hTail++] = n;
              }
            }
          }
          if (hPixels < 20) continue;
          // Trace hole boundary on a single-hole mask
          const singleHole = new Uint8Array(bw * bh);
          for (let k = 0; k < bw * bh; k += 1) {
            if (holeLabels[k] === hLabel) singleHole[k] = 1;
          }
          const rawHoleTrace = traceMaskLoop(
            singleHole,
            bw,
            bh,
            hx,
            hy,
            1,
            Math.min(10_000, hPixels * 4 + 32),
          ).map((p) => ({ x: p.x - 1 + bx0, y: p.y - 1 + by0 }));
          const simpHole = simplifyClosedLoop(rawHoleTrace, Math.max(2, simplifyPx * 0.8));
          if (simpHole.length >= 3) {
            holes.push(simpHole);
          }
        }
      }

      contours.push({ outer, holes });
    }
  }
  return contours;
}

export function pointInTriangleBarycentric(
  p: Point2D,
  a: Point2D,
  b: Point2D,
  c: Point2D,
): [number, number, number] | null {
  const v0x = b.x - a.x;
  const v0y = b.y - a.y;
  const v1x = c.x - a.x;
  const v1y = c.y - a.y;
  const v2x = p.x - a.x;
  const v2y = p.y - a.y;
  const denom = v0x * v1y - v1x * v0y;
  if (Math.abs(denom) < 1e-9) return null;
  const v = (v2x * v1y - v1x * v2y) / denom;
  const w = (v0x * v2y - v2x * v0y) / denom;
  const u = 1 - v - w;
  if (u >= -1e-4 && v >= -1e-4 && w >= -1e-4) {
    return [Math.max(0, u), Math.max(0, v), Math.max(0, w)];
  }
  return null;
}

/**
 * Generates an adaptive triangulated mesh from a foreground mask (V3.01 / Q33–Q37):
 * - Earcut contour triangulation for exact silhouette coverage without transparent waste
 * - Adaptive interior Steiner point insertion (denser near bone joints, sparser on stable regions)
 * - Geodesic connectivity-aware inverse-distance^4 multi-bone weights
 */
export function generateBitmapSkinMesh(
  mask: Uint8Array,
  width: number,
  height: number,
  bones: readonly CharacterBone[],
  options: BitmapSkinMeshGenerateOptions,
): CharacterBitmapSkin {
  if (bones.length === 0) {
    throw new Error('生成位图蒙皮网格需要先存在至少一根骨骼。');
  }
  const restWorlds = characterBoneWorldRestTransforms({ bones });
  if (!restWorlds) {
    throw new Error('角色骨骼树无效，无法生成位图蒙皮。');
  }

  const charToImage = invertAffineMatrix(options.imageToCharacter);
  if (!charToImage) {
    throw new Error('部件到角色空间的变换矩阵不可逆。');
  }

  // Compute bone joint positions & segments in both image pixel space and character rest space.
  const boneJointsImg: Point2D[] = [];
  const boneSegmentsChar: { boneId: string; head: Point2D; tail: Point2D }[] = [];
  const bindBones: CharacterBitmapSkinBindBone[] = [];

  for (const bone of bones) {
    const rw = restWorlds.get(bone.id);
    if (!rw) continue;
    const len = bone.length ?? 20;
    const headChar = { x: rw.tx, y: rw.ty };
    const tailChar = { x: rw.tx + rw.a * len, y: rw.ty + rw.b * len };
    boneSegmentsChar.push({ boneId: bone.id, head: headChar, tail: tailChar });
    bindBones.push({ boneId: bone.id, restWorld: { ...rw } });
    boneJointsImg.push(applyAffine(charToImage, headChar));
    boneJointsImg.push(applyAffine(charToImage, tailChar));
  }

  const diag = Math.hypot(width, height);
  const baseSpacing = options.gridSpacingPx ?? Math.max(14, Math.min(48, Math.round(diag / 18)));
  const fineSpacing = Math.max(8, Math.round(baseSpacing * 0.55));
  const jointRadius = options.jointRefineRadiusPx ?? Math.max(24, baseSpacing * 2.2);
  const simplifyPx = options.contourSimplifyPx ?? Math.max(3, Math.round(baseSpacing * 0.25));

  const contours = extractComponentContoursWithHoles(mask, width, height, simplifyPx);
  if (contours.length === 0) {
    throw new Error('未找到可用于构建蒙皮网格的前景轮廓。');
  }

  // 1. Start with Earcut triangulation of each component contour + true interior holeIndices (R009)!
  const uvPoints: Point2D[] = [];
  let triangles: [number, number, number][] = [];

  for (const component of contours) {
    const baseIndex = uvPoints.length;
    const flat: number[] = [];
    for (const pt of component.outer) {
      uvPoints.push({ x: pt.x, y: pt.y });
      flat.push(pt.x, pt.y);
    }
    const holeIndices: number[] = [];
    for (const hole of component.holes) {
      holeIndices.push(flat.length / 2);
      for (const pt of hole) {
        uvPoints.push({ x: pt.x, y: pt.y });
        flat.push(pt.x, pt.y);
      }
    }
    const indices = earcut(flat, holeIndices.length > 0 ? holeIndices : undefined);
    for (let i = 0; i + 2 < indices.length; i += 3) {
      const a = baseIndex + indices[i]!;
      const b = baseIndex + indices[i + 1]!;
      const c = baseIndex + indices[i + 2]!;
      if (Math.abs(signedTriangleArea(uvPoints[a]!, uvPoints[b]!, uvPoints[c]!)) > 0.5) {
        triangles.push([a, b, c]);
      }
    }
  }

  if (triangles.length === 0) {
    throw new Error('轮廓三角化未产生有效三角形。');
  }

  // 2. Collect adaptive interior Steiner points: fine spacing near joints, base spacing elsewhere.
  const steinerCandidates: Point2D[] = [];
  const isNearJoint = (x: number, y: number): boolean => {
    for (const j of boneJointsImg) {
      if ((x - j.x) ** 2 + (y - j.y) ** 2 <= jointRadius * jointRadius) return true;
    }
    return false;
  };
  const isInsideMaskWithMargin = (x: number, y: number, margin: number): boolean => {
    const ix = Math.round(x);
    const iy = Math.round(y);
    if (ix < margin || iy < margin || ix >= width - margin || iy >= height - margin) return false;
    return (
      mask[iy * width + ix] === 1 &&
      mask[iy * width + (ix - margin)] === 1 &&
      mask[iy * width + (ix + margin)] === 1 &&
      mask[(iy - margin) * width + ix] === 1 &&
      mask[(iy + margin) * width + ix] === 1
    );
  };

  for (let y = fineSpacing; y < height - fineSpacing; y += fineSpacing) {
    for (let x = fineSpacing; x < width - fineSpacing; x += fineSpacing) {
      const near = isNearJoint(x, y);
      if (!near && ((x % baseSpacing) >= fineSpacing || (y % baseSpacing) >= fineSpacing)) continue;
      if (isInsideMaskWithMargin(x, y, 2)) {
        steinerCandidates.push({ x, y });
      }
    }
  }

  // Insert each Steiner point by splitting its containing triangle (and capping vertex budget).
  const maxVertices = 1200;
  for (const pt of steinerCandidates) {
    if (uvPoints.length >= maxVertices) break;
    // Skip if too close to an existing vertex
    let tooClose = false;
    const minDistSq = (fineSpacing * 0.45) ** 2;
    for (let i = 0; i < uvPoints.length; i += 1) {
      const v = uvPoints[i]!;
      if ((v.x - pt.x) ** 2 + (v.y - pt.y) ** 2 < minDistSq) {
        tooClose = true;
        break;
      }
    }
    if (tooClose) continue;

    // Find containing triangle
    let splitIdx = -1;
    for (let t = 0; t < triangles.length; t += 1) {
      const [a, b, c] = triangles[t]!;
      if (pointInTriangleBarycentric(pt, uvPoints[a]!, uvPoints[b]!, uvPoints[c]!)) {
        splitIdx = t;
        break;
      }
    }
    if (splitIdx < 0) continue;
    const [a, b, c] = triangles[splitIdx]!;
    const newIdx = uvPoints.length;
    uvPoints.push(pt);
    const sub: [number, number, number][] = [];
    for (const tri of [[a, b, newIdx], [b, c, newIdx], [c, a, newIdx]] as [number, number, number][]) {
      if (Math.abs(signedTriangleArea(uvPoints[tri[0]]!, uvPoints[tri[1]]!, uvPoints[tri[2]]!)) > 0.25) {
        sub.push(tri);
      }
    }
    if (sub.length > 0) {
      triangles.splice(splitIdx, 1, ...sub);
    }
  }

  // 3. Conforming longest-edge refinement (ZERO T-junctions!)
  const maxEdgeSq = (baseSpacing * 1.8) ** 2;
  for (let pass = 0; pass < 2 && uvPoints.length < maxVertices; pass += 1) {
    const edgeMidCache = new Map<string, number>();
    const edgeKey = (i: number, j: number): string => (i < j ? `${i}:${j}` : `${j}:${i}`);
    const markEdgeMidpoint = (i: number, j: number): number => {
      const key = edgeKey(i, j);
      const existing = edgeMidCache.get(key);
      if (existing !== undefined) return existing;
      const vi = uvPoints[i]!;
      const vj = uvPoints[j]!;
      const idx = uvPoints.length;
      uvPoints.push({ x: (vi.x + vj.x) * 0.5, y: (vi.y + vj.y) * 0.5 });
      edgeMidCache.set(key, idx);
      return idx;
    };

    // Pass A: mark all edges that exceed local spacing threshold
    for (const [a, b, c] of triangles) {
      if (uvPoints.length >= maxVertices) break;
      const pa = uvPoints[a]!;
      const pb = uvPoints[b]!;
      const pc = uvPoints[c]!;
      const ab = (pb.x - pa.x) ** 2 + (pb.y - pa.y) ** 2;
      const bc = (pc.x - pb.x) ** 2 + (pc.y - pb.y) ** 2;
      const ca = (pa.x - pc.x) ** 2 + (pa.y - pc.y) ** 2;
      const cx = (pa.x + pb.x + pc.x) / 3;
      const cy = (pa.y + pb.y + pc.y) / 3;
      const thresholdSq = isNearJoint(cx, cy) ? (fineSpacing * 1.6) ** 2 : maxEdgeSq;
      if (ab > thresholdSq) markEdgeMidpoint(a, b);
      if (bc > thresholdSq) markEdgeMidpoint(b, c);
      if (ca > thresholdSq) markEdgeMidpoint(c, a);
    }
    if (edgeMidCache.size === 0) break;

    // Pass B: conforming green-closure so every shared split edge is split on BOTH sides (0 T-junctions)
    const nextTriangles: [number, number, number][] = [];
    for (const [a, b, c] of triangles) {
      const mab = edgeMidCache.get(edgeKey(a, b));
      const mbc = edgeMidCache.get(edgeKey(b, c));
      const mca = edgeMidCache.get(edgeKey(c, a));
      const splitCount = (mab !== undefined ? 1 : 0) + (mbc !== undefined ? 1 : 0) + (mca !== undefined ? 1 : 0);
      if (splitCount === 0) {
        nextTriangles.push([a, b, c]);
      } else if (splitCount === 3) {
        nextTriangles.push([a, mab!, mca!], [mab!, b, mbc!], [mca!, mbc!, c], [mab!, mbc!, mca!]);
      } else if (splitCount === 1) {
        if (mab !== undefined) nextTriangles.push([a, mab, c], [mab, b, c]);
        else if (mbc !== undefined) nextTriangles.push([a, b, mbc], [a, mbc, c]);
        else nextTriangles.push([a, b, mca!], [mca!, b, c]);
      } else {
        // 2 split edges -> 3 conforming triangles
        if (mab !== undefined && mbc !== undefined) {
          nextTriangles.push([a, mab, c], [mab, b, mbc], [mab, mbc, c]);
        } else if (mbc !== undefined && mca !== undefined) {
          nextTriangles.push([a, b, mbc], [a, mbc, mca], [mca, mbc, c]);
        } else {
          nextTriangles.push([a, mab!, mca!], [mab!, b, c], [mab!, c, mca!]);
        }
      }
    }
    triangles = nextTriangles;
  }

  // 3b. Enforce uniform positive winding + Lawson Delaunay edge-flipping to remove skinny slivers
  for (let i = 0; i < triangles.length; i += 1) {
    const [a, b, c] = triangles[i]!;
    if (signedTriangleArea(uvPoints[a]!, uvPoints[b]!, uvPoints[c]!) < 0) {
      triangles[i] = [a, c, b];
    }
  }
  const minTriangleAngle = (p0: Point2D, p1: Point2D, p2: Point2D): number => {
    const l01 = Math.hypot(p1.x - p0.x, p1.y - p0.y);
    const l12 = Math.hypot(p2.x - p1.x, p2.y - p1.y);
    const l20 = Math.hypot(p0.x - p2.x, p0.y - p2.y);
    if (l01 < 1e-6 || l12 < 1e-6 || l20 < 1e-6) return 0;
    const c0 = Math.max(-1, Math.min(1, (l01 * l01 + l20 * l20 - l12 * l12) / (2 * l01 * l20)));
    const c1 = Math.max(-1, Math.min(1, (l01 * l01 + l12 * l12 - l20 * l20) / (2 * l01 * l12)));
    const c2 = Math.max(-1, Math.min(1, (l12 * l12 + l20 * l20 - l01 * l01) / (2 * l12 * l20)));
    return Math.min(Math.acos(c0), Math.acos(c1), Math.acos(c2));
  };
  for (let flipPass = 0; flipPass < 3; flipPass += 1) {
    const halfEdgeOwner = new Map<string, { tri: number; opp: number }>();
    for (let t = 0; t < triangles.length; t += 1) {
      const [a, b, c] = triangles[t]!;
      halfEdgeOwner.set(`${a}->${b}`, { tri: t, opp: c });
      halfEdgeOwner.set(`${b}->${c}`, { tri: t, opp: a });
      halfEdgeOwner.set(`${c}->${a}`, { tri: t, opp: b });
    }
    const touched = new Uint8Array(triangles.length);
    let flippedCount = 0;
    for (let t = 0; t < triangles.length; t += 1) {
      if (touched[t]) continue;
      const tri = triangles[t]!;
      const edges: [number, number, number][] = [
        [tri[0], tri[1], tri[2]],
        [tri[1], tri[2], tri[0]],
        [tri[2], tri[0], tri[1]],
      ];
      for (const [u, v, c] of edges) {
        const twin = halfEdgeOwner.get(`${v}->${u}`);
        if (!twin || twin.tri <= t || touched[twin.tri]) continue;
        const d = twin.opp;
        if (d === c) continue;
        const pu = uvPoints[u]!;
        const pv = uvPoints[v]!;
        const pc = uvPoints[c]!;
        const pd = uvPoints[d]!;
        // Strictly convex quad test: both new triangles (c, u, d) and (d, v, c) must have positive area
        const area1 = signedTriangleArea(pc, pu, pd);
        const area2 = signedTriangleArea(pd, pv, pc);
        if (area1 <= 0.5 || area2 <= 0.5) continue;
        const curMin = Math.min(minTriangleAngle(pu, pv, pc), minTriangleAngle(pv, pu, pd));
        const newMin = Math.min(minTriangleAngle(pc, pu, pd), minTriangleAngle(pd, pv, pc));
        if (newMin > curMin + 0.03) {
          triangles[t] = [c, u, d];
          triangles[twin.tri] = [d, v, c];
          touched[t] = 1;
          touched[twin.tri] = 1;
          flippedCount += 1;
          break;
        }
      }
    }
    if (flippedCount === 0) break;
  }

  // Convert UV pixels to Character rest-space vertices
  const rigidBoneSet = new Set(options.rigidBoneIds ?? []);
  const vertices: CharacterBitmapSkinVertex[] = uvPoints.map((uv) => {
    const ch = applyAffine(options.imageToCharacter, uv);
    return { x: ch.x, y: ch.y, u: uv.x, v: uv.y };
  });

  // 4. Compute geodesic connectivity-aware multi-bone weights!
  const weights = computeBitmapSkinWeights(vertices, triangles, boneSegmentsChar, {
    maxInfluences: options.maxInfluences ?? 4,
    rigidBoneIds: rigidBoneSet,
  });

  // Mark rigid vertices when rigid-hybrid mode or rigidBoneIds applied
  const finalVertices = vertices.map((v, idx) => {
    const inf = weights[idx]?.influences ?? [];
    const isRigid = options.mode === 'rigid-hybrid' && inf.length === 1 && rigidBoneSet.has(inf[0]!.boneId);
    return isRigid ? { ...v, rigid: true } : v;
  });

  return {
    id: options.skinId ?? crypto.randomUUID(),
    partId: options.partId,
    mode: options.mode ?? 'flexible',
    vertices: finalVertices,
    triangles,
    weights,
    bindBones,
    seamOverlap: 0.75,
  };
}

/**
 * Computes normalized multi-bone vertex weights combining geodesic mesh-graph
 * shortest paths (preventing cross-limb bleeding!) with inverse-distance^4 falloff.
 */
export function computeBitmapSkinWeights(
  vertices: readonly CharacterBitmapSkinVertex[],
  triangles: readonly (readonly [number, number, number])[],
  boneSegments: readonly { readonly boneId: string; readonly head: Point2D; readonly tail: Point2D }[],
  options: {
    readonly maxInfluences?: number;
    readonly rigidBoneIds?: ReadonlySet<string>;
    readonly vertexSubset?: ReadonlySet<number>;
    readonly existingWeights?: readonly CharacterBitmapSkinVertexWeights[];
  } = {},
): CharacterBitmapSkinVertexWeights[] {
  const n = vertices.length;
  const maxInf = Math.max(1, Math.min(8, options.maxInfluences ?? 4));

  // Build undirected weighted mesh adjacency graph
  const adj: { to: number; dist: number }[][] = Array.from({ length: n }, () => []);
  const addEdge = (u: number, v: number) => {
    const pu = vertices[u]!;
    const pv = vertices[v]!;
    const dist = Math.hypot(pv.x - pu.x, pv.y - pu.y);
    adj[u]!.push({ to: v, dist });
    adj[v]!.push({ to: u, dist });
  };
  for (const [a, b, c] of triangles) {
    addEdge(a, b);
    addEdge(b, c);
    addEdge(c, a);
  }

  // For each bone, run Dijkstra over the mesh starting from vertices closest to the bone segment.
  const geodesicByBone: Float64Array[] = [];
  const directByBone: Float64Array[] = [];

  for (const seg of boneSegments) {
    const direct = new Float64Array(n);
    const geo = new Float64Array(n).fill(Number.POSITIVE_INFINITY);
    let minD = Number.POSITIVE_INFINITY;
    for (let i = 0; i < n; i += 1) {
      const d = Math.sqrt(vectorSkinSegmentDistanceSquared(vertices[i]!, seg.head, seg.tail));
      direct[i] = d;
      if (d < minD) minD = d;
    }

    // Seed Dijkstra with vertices near the bone segment (within max(minD + 14, 1.35 * minD))
    const seedThreshold = Math.max(minD + 14, minD * 1.35);
    const heap: { node: number; dist: number }[] = [];
    const pushHeap = (node: number, dist: number) => {
      heap.push({ node, dist });
      let i = heap.length - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (heap[p]!.dist <= heap[i]!.dist) break;
        const tmp = heap[p]!;
        heap[p] = heap[i]!;
        heap[i] = tmp;
        i = p;
      }
    };
    const popHeap = (): { node: number; dist: number } => {
      const top = heap[0]!;
      const last = heap.pop()!;
      if (heap.length > 0) {
        heap[0] = last;
        let i = 0;
        while (true) {
          let smallest = i;
          const l = 2 * i + 1;
          const r = 2 * i + 2;
          if (l < heap.length && heap[l]!.dist < heap[smallest]!.dist) smallest = l;
          if (r < heap.length && heap[r]!.dist < heap[smallest]!.dist) smallest = r;
          if (smallest === i) break;
          const tmp = heap[i]!;
          heap[i] = heap[smallest]!;
          heap[smallest] = tmp;
          i = smallest;
        }
      }
      return top;
    };

    for (let i = 0; i < n; i += 1) {
      if (direct[i]! <= seedThreshold) {
        geo[i] = direct[i]!;
        pushHeap(i, direct[i]!);
      }
    }

    while (heap.length > 0) {
      const { node, dist } = popHeap();
      if (dist > geo[node]!) continue;
      for (const edge of adj[node]!) {
        const nd = dist + edge.dist;
        if (nd < geo[edge.to]!) {
          geo[edge.to] = nd;
          pushHeap(edge.to, nd);
        }
      }
    }
    directByBone.push(direct);
    geodesicByBone.push(geo);
  }

  const existingByVertex = new Map<number, CharacterBitmapSkinVertexWeights>(
    (options.existingWeights ?? []).map((entry) => [entry.vertexIndex, entry] as const),
  );

  const result: CharacterBitmapSkinVertexWeights[] = [];
  for (let i = 0; i < n; i += 1) {
    if (options.vertexSubset && !options.vertexSubset.has(i)) {
      const preserved = existingByVertex.get(i);
      if (preserved) {
        result.push(preserved);
        continue;
      }
    }
    const raw: { boneId: string; weight: number; effDist: number }[] = [];
    for (let bIdx = 0; bIdx < boneSegments.length; bIdx += 1) {
      const seg = boneSegments[bIdx]!;
      const dDirect = directByBone[bIdx]![i]!;
      const dGeo = geodesicByBone[bIdx]![i]!;
      const effDist = Number.isFinite(dGeo) ? dGeo * 0.75 + dDirect * 0.25 : dDirect * 3.0;
      const safe = Math.max(NEAR_DISTANCE, effDist);
      const w = 1 / (safe * safe * safe * safe);
      if (Number.isFinite(w) && w > 0) {
        raw.push({ boneId: seg.boneId, weight: w, effDist });
      }
    }

    raw.sort((a, b) => b.weight - a.weight);
    const primary = raw[0];
    if (!primary) {
      result.push({ vertexIndex: i, influences: [{ boneId: boneSegments[0]!.boneId, weight: 1 }] });
      continue;
    }

    // Rigid vertex or rigid-designated bone -> 100% single-bone binding
    if (vertices[i]!.rigid || options.rigidBoneIds?.has(primary.boneId)) {
      result.push({ vertexIndex: i, influences: [{ boneId: primary.boneId, weight: 1 }] });
      continue;
    }

    const top = raw
      .slice(0, maxInf)
      .map((entry) => ({ boneId: entry.boneId, weight: entry.weight / primary.weight }));
    const kept = top.filter((entry) => entry.weight >= FAINT_WEIGHT);
    const chosen = kept.length > 0 ? kept : top.slice(0, 1);
    const total = chosen.reduce((sum, entry) => sum + entry.weight, 0);
    result.push({
      vertexIndex: i,
      influences: chosen.map((entry) => ({ boneId: entry.boneId, weight: entry.weight / total })),
    });
  }

  // 2 passes of 1-ring Laplacian weight smoothing over non-rigid mesh edges
  // so joint transitions bend smoothly without sudden weight cliffs that invert triangles.
  let currentWeights = result;
  for (let smoothPass = 0; smoothPass < 2; smoothPass += 1) {
    const nextWeights: CharacterBitmapSkinVertexWeights[] = new Array(n);
    for (let i = 0; i < n; i += 1) {
      const cur = currentWeights[i]!;
      const neighbors = adj[i]!;
      if (
        vertices[i]!.rigid ||
        neighbors.length === 0 ||
        (options.vertexSubset && !options.vertexSubset.has(i)) ||
        (cur.influences.length === 1 && options.rigidBoneIds?.has(cur.influences[0]!.boneId))
      ) {
        nextWeights[i] = cur;
        continue;
      }
      const blended = new Map<string, number>();
      for (const inf of cur.influences) {
        blended.set(inf.boneId, (blended.get(inf.boneId) ?? 0) + inf.weight * 0.65);
      }
      const nbWeight = 0.35 / neighbors.length;
      for (const edge of neighbors) {
        const nb = currentWeights[edge.to]!;
        for (const inf of nb.influences) {
          blended.set(inf.boneId, (blended.get(inf.boneId) ?? 0) + inf.weight * nbWeight);
        }
      }
      const sorted = [...blended.entries()]
        .filter(([, w]) => w >= FAINT_WEIGHT)
        .sort((a, b) => b[1] - a[1])
        .slice(0, maxInf);
      const sum = sorted.reduce((acc, [, w]) => acc + w, 0);
      nextWeights[i] = sum > 0
        ? { vertexIndex: i, influences: sorted.map(([boneId, w]) => ({ boneId, weight: w / sum })) }
        : cur;
    }
    currentWeights = nextWeights;
  }

  return currentWeights;
}

/**
 * Normalizes a vertex's influence weights so they are strictly positive, unique per Bone, and sum to 1.
 */
export function normalizeBitmapSkinInfluences(
  influences: readonly CharacterBitmapSkinInfluence[],
  maxInfluences = 8,
): CharacterBitmapSkinInfluence[] {
  const map = new Map<string, number>();
  for (const inf of influences) {
    if (!Number.isFinite(inf.weight) || inf.weight <= 0) continue;
    map.set(inf.boneId, (map.get(inf.boneId) ?? 0) + inf.weight);
  }
  const sorted = [...map.entries()]
    .map(([boneId, weight]) => ({ boneId, weight }))
    .sort((a, b) => b.weight - a.weight)
    .slice(0, maxInfluences);
  const total = sorted.reduce((sum, e) => sum + e.weight, 0);
  if (!(total > 0) || !Number.isFinite(total)) return [];
  return sorted.map((e) => ({ boneId: e.boneId, weight: e.weight / total }));
}

/**
 * Transfers weights from an old mesh onto new vertices via barycentric triangle
 * interpolation (nearest-vertex fallback), preserving authored edits across topology rebuilds.
 */
export function transferBitmapSkinWeights(
  oldSkin: CharacterBitmapSkin,
  newVertices: readonly CharacterBitmapSkinVertex[],
): CharacterBitmapSkinVertexWeights[] {
  const oldWeightsByVertex = new Map(oldSkin.weights.map((w) => [w.vertexIndex, w.influences] as const));
  return newVertices.map((nv, vIdx) => {
    for (const [a, b, c] of oldSkin.triangles) {
      const bary = pointInTriangleBarycentric(nv, oldSkin.vertices[a]!, oldSkin.vertices[b]!, oldSkin.vertices[c]!);
      if (!bary) continue;
      const blended = new Map<string, number>();
      const corners = [
        { idx: a, coeff: bary[0] },
        { idx: b, coeff: bary[1] },
        { idx: c, coeff: bary[2] },
      ];
      for (const { idx, coeff } of corners) {
        if (coeff <= 1e-6) continue;
        for (const inf of oldWeightsByVertex.get(idx) ?? []) {
          blended.set(inf.boneId, (blended.get(inf.boneId) ?? 0) + inf.weight * coeff);
        }
      }
      const norm = normalizeBitmapSkinInfluences(
        [...blended.entries()].map(([boneId, weight]) => ({ boneId, weight })),
      );
      if (norm.length > 0) return { vertexIndex: vIdx, influences: norm };
    }
    // Nearest old vertex fallback
    let bestIdx = 0;
    let bestDistSq = Number.POSITIVE_INFINITY;
    for (let i = 0; i < oldSkin.vertices.length; i += 1) {
      const ov = oldSkin.vertices[i]!;
      const dSq = (ov.x - nv.x) ** 2 + (ov.y - nv.y) ** 2;
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        bestIdx = i;
      }
    }
    const fallback = oldWeightsByVertex.get(bestIdx) ?? [{ boneId: oldSkin.bindBones[0]!.boneId, weight: 1 }];
    return { vertexIndex: vIdx, influences: [...fallback] };
  });
}

/**
 * Formal per-frame Linear Blend Skinning evaluator (V3.05 / Q48–Q49).
 *
 * Math contract: `p' = Σ w_i * M_pose_i * inverse(M_bind_i) * p_bind`
 *
 * Pre-inverts `bindBones` per call in O(B) (at most 64 bones) and evaluates every
 * vertex in O(V * k) where k <= 4 — zero mesh rebuild, zero inference per frame!
 * Output coordinates live in Layer-local (Character Clip center-local) space,
 * matching `StagePartImages` and `PinWarpImage` directly!
 */
export function evaluateBitmapSkinMesh(input: {
  readonly skin: CharacterBitmapSkin;
  readonly poses: ReadonlyMap<string, EvaluatedCharacterBonePose>;
  readonly fixedCharacterCenter: Point2D;
  readonly imageWidth: number;
  readonly imageHeight: number;
}): BitmapSkinEvaluationOutcome {
  const { skin, poses, fixedCharacterCenter, imageWidth, imageHeight } = input;
  if (skin.vertices.length < 3 || skin.triangles.length === 0) {
    return { ok: false, reason: 'invalid-mesh' };
  }

  // Compute per-bone skinning delta matrix `D_i = M_pose_i * inverse(M_bind_i)` in Character space.
  const skinDeltas = new Map<string, AffineMatrix2D>();
  let anyMoved = false;
  for (const bindBone of skin.bindBones) {
    const pose = poses.get(bindBone.boneId);
    if (!pose) continue;
    const invBind = invertAffineMatrix(bindBone.restWorld);
    if (!invBind) return { ok: false, reason: 'degenerate-bind-matrix' };
    const delta = multiplyAffineMatrices(pose.world, invBind);
    if (!isNearIdentity(delta)) anyMoved = true;
    skinDeltas.set(bindBone.boneId, delta);
  }

  const cx = fixedCharacterCenter.x;
  const cy = fixedCharacterCenter.y;
  const weightsByVertex = new Map<number, readonly CharacterBitmapSkinInfluence[]>(
    skin.weights.map((w) => [w.vertexIndex, w.influences] as const),
  );

  const restVertices: Point2D[] = new Array(skin.vertices.length);
  const posedVertices: Point2D[] = new Array(skin.vertices.length);
  const uvPerVertex: Point2D[] = new Array(skin.vertices.length);

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  for (let i = 0; i < skin.vertices.length; i += 1) {
    const v = skin.vertices[i]!;
    const rx = v.x - cx;
    const ry = v.y - cy;
    restVertices[i] = { x: rx, y: ry };
    uvPerVertex[i] = { x: v.u, y: v.v };

    let px = rx;
    let py = ry;
    if (anyMoved) {
      const influences = weightsByVertex.get(i);
      if (influences && influences.length > 0) {
        let sx = 0;
        let sy = 0;
        let wSum = 0;
        for (const { boneId, weight } of influences) {
          const delta = skinDeltas.get(boneId);
          if (!delta || !(weight > 0)) continue;
          const tx = delta.a * v.x + delta.c * v.y + delta.tx;
          const ty = delta.b * v.x + delta.d * v.y + delta.ty;
          sx += weight * (tx - cx);
          sy += weight * (ty - cy);
          wSum += weight;
        }
        if (wSum > 0 && Number.isFinite(sx) && Number.isFinite(sy)) {
          px = sx / wSum;
          py = sy / wSum;
        }
      }
    }
    if (!Number.isFinite(px) || !Number.isFinite(py)) {
      return { ok: false, reason: 'non-finite-vertex' };
    }
    posedVertices[i] = { x: px, y: py };
    if (px < minX) minX = px;
    if (py < minY) minY = py;
    if (px > maxX) maxX = px;
    if (py > maxY) maxY = py;
  }

  let significantFlippedCount = 0;
  for (const [a, b, c] of skin.triangles) {
    const restArea = signedTriangleArea(restVertices[a]!, restVertices[b]!, restVertices[c]!);
    const posedArea = signedTriangleArea(posedVertices[a]!, posedVertices[b]!, posedVertices[c]!);
    if (Math.abs(restArea) > 4 && Math.abs(posedArea) > 4 && Math.sign(posedArea) !== Math.sign(restArea)) {
      significantFlippedCount += 1;
    }
  }
  // Only engage folded-mesh fallback when genuine multi-triangle overlap occurs (avoid 1 tiny
  // crotch/joint boundary sliver degrading the whole mesh out of exact-coverage 'lighter' mode).
  const flippedTriangleCount = significantFlippedCount >= 3 ? significantFlippedCount : 0;

  const mesh: EvaluatedPinWarpMesh = {
    rect: {
      x: minX,
      y: minY,
      width: Math.max(1, maxX - minX, imageWidth > 0 ? 1 : 1),
      height: Math.max(1, maxY - minY, imageHeight > 0 ? 1 : 1),
    },
    columns: 0,
    rows: 0,
    restVertices,
    vertices: posedVertices,
    uvPerVertex,
    triangles: skin.triangles,
    flippedTriangleCount,
    seamOverlap: skin.seamOverlap ?? 0.75,
  };

  return {
    ok: true,
    deformed: anyMoved,
    mesh,
    vertexCount: skin.vertices.length,
    triangleCount: skin.triangles.length,
  };
}
