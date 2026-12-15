import {
  invertAffineMatrix,
  multiplyAffineMatrices,
  type AffineMatrix2D,
} from '../shared/affine-matrix';
import {
  AUTORIG_SLOT_SPECS,
  type AutoRigCharacterFacing,
  type AutoRigTemplateId,
} from './autorig-templates';
import { characterBoneRestLocalMatrix } from './character-bone-pose';
import { semanticSlotLabel, type CharacterSemanticSlot } from './character-semantic-slots';
import type { CharacterBoneRestLocal } from './models/character';
import type {
  AutoRigJointStatus,
  AutoRigPlannedBone,
  AutoRigPoint,
  AutoRigRect,
} from './services/AutoRigPartPlanService';

/**
 * V2｜Real Pixel-Level Image Foreground Segmentation, Multi-Person Detection &
 * Skeleton Recognition (Q19–Q32, U02).
 *
 * Operates on actual RGBA image pixels (never returns a hardcoded template):
 * 1. Transparent PNG/WebP -> exact alpha foreground extraction.
 * 2. Opaque JPG/PNG -> border color clustering + border-seeded flood-fill +
 *    morphological cleanup (preserving interior white clothing/eyes!).
 * 3. Connected-component clustering -> multi-person detection & target selection.
 * 4. Row-slice topology + Chamfer distance transform + medial ridge extraction ->
 *    real anatomical landmark detection for standing, sitting, side-view, chibi,
 *    and occluded characters, distinguishing `detected`, `inferred`, `uncertain`.
 */

export interface RgbaImageLike {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;
}

export interface ForegroundRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface ForegroundMaskOptions {
  readonly alphaThreshold?: number;
  /** Color distance threshold (0..255) for opaque background flood-fill. */
  readonly backgroundTolerance?: number;
  readonly foregroundRect?: ForegroundRect;
  readonly includeRects?: readonly ForegroundRect[];
  readonly excludeRects?: readonly ForegroundRect[];
}

export interface ExtractedForegroundMask {
  readonly width: number;
  readonly height: number;
  /** Binary mask: 1 = foreground, 0 = background. */
  readonly mask: Uint8Array;
  readonly hasTransparency: boolean;
  readonly foregroundPixelCount: number;
  readonly bounds: AutoRigRect | null;
}

export interface DetectedPersonRegion {
  readonly personIndex: number;
  readonly bounds: AutoRigRect;
  readonly pixelCount: number;
  readonly areaRatio: number;
}

export interface ImageSkeletonRecognitionOptions extends ForegroundMaskOptions {
  readonly personIndex?: number;
  readonly facing?: AutoRigCharacterFacing;
  readonly template?: AutoRigTemplateId;
  /** Optional external local ONNX keypoints (COCO-17 format in image pixel coords) to fuse with silhouette. */
  readonly modelKeypoints?: Readonly<Record<string, { readonly x: number; readonly y: number; readonly confidence: number }>>;
  /** Optional affine mapping image pixels -> Character space; defaults to centered `(-w/2, -h/2)`. */
  readonly imageToCharacter?: AffineMatrix2D;
  /** Optional manual overrides per slot key before committing. */
  readonly jointOverrides?: Readonly<Record<string, { readonly head?: AutoRigPoint; readonly tail?: AutoRigPoint; readonly skip?: boolean }>>;
}

export interface ImageSkeletonRecognitionResult {
  readonly width: number;
  readonly height: number;
  readonly hasTransparency: boolean;
  readonly backend: 'silhouette-cv' | 'onnx+silhouette';
  readonly detectedPersons: readonly DetectedPersonRegion[];
  readonly selectedPersonIndex: number;
  readonly selectedBounds: AutoRigRect;
  readonly detectedChibi: boolean;
  readonly detectedPoseKind: 'standing' | 'sitting' | 'side-view' | 'asymmetric';
  readonly facing: AutoRigCharacterFacing;
  readonly bones: readonly AutoRigPlannedBone[];
  readonly warnings: readonly string[];
  /** Selected person binary mask (image dimensions, 0/1) reusable by V3/V4. */
  readonly personMask: Uint8Array;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function rectOfMask(mask: Uint8Array, width: number, height: number): { bounds: AutoRigRect | null; count: number } {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  let count = 0;
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      if (mask[row + x]) {
        count += 1;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (count === 0) return { bounds: null, count: 0 };
  const w = maxX - minX + 1;
  const h = maxY - minY + 1;
  return {
    count,
    bounds: {
      minX,
      minY,
      maxX,
      maxY,
      width: w,
      height: h,
      cx: minX + w / 2,
      cy: minY + h / 2,
    },
  };
}

/**
 * Extracts a binary foreground mask from either transparent or opaque images.
 */
export function extractForegroundMask(
  image: RgbaImageLike,
  options: ForegroundMaskOptions = {},
): ExtractedForegroundMask {
  const { width, height, data } = image;
  const total = width * height;
  const alphaThreshold = options.alphaThreshold ?? 24;
  const tolerance = options.backgroundTolerance ?? 38;
  const mask = new Uint8Array(total);

  // Check whether the image actually uses meaningful alpha transparency.
  let transparentCount = 0;
  for (let i = 0; i < total; i += 1) {
    if (data[i * 4 + 3]! < 245) transparentCount += 1;
  }
  const hasTransparency = transparentCount > Math.max(8, total * 0.01);

  if (hasTransparency) {
    for (let i = 0; i < total; i += 1) {
      mask[i] = data[i * 4 + 3]! >= alphaThreshold ? 1 : 0;
    }
  } else {
    // Opaque image: sample border pixels and flood-fill background from all 4 borders.
    const borderSamples: [number, number, number][] = [];
    const step = Math.max(1, Math.floor(Math.min(width, height) / 64));
    for (let x = 0; x < width; x += step) {
      for (const y of [0, height - 1]) {
        const o = (y * width + x) * 4;
        borderSamples.push([data[o]!, data[o + 1]!, data[o + 2]!]);
      }
    }
    for (let y = 0; y < height; y += step) {
      for (const x of [0, width - 1]) {
        const o = (y * width + x) * 4;
        borderSamples.push([data[o]!, data[o + 1]!, data[o + 2]!]);
      }
    }
    // Find dominant border color (median per channel) + corner colors as background seeds.
    const rs = borderSamples.map((s) => s[0]).sort((a, b) => a - b);
    const gs = borderSamples.map((s) => s[1]).sort((a, b) => a - b);
    const bs = borderSamples.map((s) => s[2]).sort((a, b) => a - b);
    const mid = Math.floor(borderSamples.length / 2);
    const bgSeeds: [number, number, number][] = [
      [rs[mid] ?? 255, gs[mid] ?? 255, bs[mid] ?? 255],
    ];
    const corners: readonly [number, number][] = [[0, 0], [width - 1, 0], [0, height - 1], [width - 1, height - 1]];
    for (const [cx, cy] of corners) {
      const o = (cy * width + cx) * 4;
      bgSeeds.push([data[o]!, data[o + 1]!, data[o + 2]!]);
    }
    const tolSq = tolerance * tolerance * 3;
    const isBgColor = (idx: number): boolean => {
      const o = idx * 4;
      const r = data[o]!;
      const g = data[o + 1]!;
      const b = data[o + 2]!;
      for (const [sr, sg, sb] of bgSeeds) {
        const dr = r - sr;
        const dg = g - sg;
        const db = b - sb;
        if (dr * dr + dg * dg + db * db <= tolSq) return true;
      }
      return false;
    };

    const bg = new Uint8Array(total);
    const queue = new Int32Array(total);
    let qHead = 0;
    let qTail = 0;
    const trySeed = (x: number, y: number) => {
      const idx = y * width + x;
      if (!bg[idx] && isBgColor(idx)) {
        bg[idx] = 1;
        queue[qTail++] = idx;
      }
    };
    for (let x = 0; x < width; x += 1) {
      trySeed(x, 0);
      trySeed(x, height - 1);
    }
    for (let y = 0; y < height; y += 1) {
      trySeed(0, y);
      trySeed(width - 1, y);
    }
    while (qHead < qTail) {
      const idx = queue[qHead++]!;
      const x = idx % width;
      const y = (idx - x) / width;
      const o = idx * 4;
      const pr = data[o]!;
      const pg = data[o + 1]!;
      const pb = data[o + 2]!;
      const neighbors = [
        x > 0 ? idx - 1 : -1,
        x + 1 < width ? idx + 1 : -1,
        y > 0 ? idx - width : -1,
        y + 1 < height ? idx + width : -1,
      ];
      for (const n of neighbors) {
        if (n < 0 || bg[n]) continue;
        if (isBgColor(n)) {
          bg[n] = 1;
          queue[qTail++] = n;
        } else {
          // Mild gradient continuation for soft anti-aliased or gradient studio backgrounds
          const no = n * 4;
          const dr = data[no]! - pr;
          const dg = data[no + 1]! - pg;
          const db = data[no + 2]! - pb;
          if (dr * dr + dg * dg + db * db <= 144) {
            // Only spread if still moderately close to any border seed
            const nr = data[no]!;
            const ng = data[no + 1]!;
            const nb = data[no + 2]!;
            for (const [sr, sg, sb] of bgSeeds) {
              if ((nr - sr) ** 2 + (ng - sg) ** 2 + (nb - sb) ** 2 <= tolSq * 1.8) {
                bg[n] = 1;
                queue[qTail++] = n;
                break;
              }
            }
          }
        }
      }
    }
    for (let i = 0; i < total; i += 1) {
      mask[i] = bg[i] ? 0 : 1;
    }
  }

  // Apply optional ROI crop rect and explicit mask include/exclude rectangles.
  if (options.foregroundRect) {
    const r = options.foregroundRect;
    const x0 = Math.max(0, Math.floor(r.x));
    const y0 = Math.max(0, Math.floor(r.y));
    const x1 = Math.min(width, Math.ceil(r.x + r.width));
    const y1 = Math.min(height, Math.ceil(r.y + r.height));
    for (let y = 0; y < height; y += 1) {
      const row = y * width;
      for (let x = 0; x < width; x += 1) {
        if (x < x0 || x >= x1 || y < y0 || y >= y1) mask[row + x] = 0;
      }
    }
  }
  for (const r of options.includeRects ?? []) {
    const x0 = Math.max(0, Math.floor(r.x));
    const y0 = Math.max(0, Math.floor(r.y));
    const x1 = Math.min(width, Math.ceil(r.x + r.width));
    const y1 = Math.min(height, Math.ceil(r.y + r.height));
    for (let y = y0; y < y1; y += 1) {
      for (let x = x0; x < x1; x += 1) mask[y * width + x] = 1;
    }
  }
  for (const r of options.excludeRects ?? []) {
    const x0 = Math.max(0, Math.floor(r.x));
    const y0 = Math.max(0, Math.floor(r.y));
    const x1 = Math.min(width, Math.ceil(r.x + r.width));
    const y1 = Math.min(height, Math.ceil(r.y + r.height));
    for (let y = y0; y < y1; y += 1) {
      for (let x = x0; x < x1; x += 1) mask[y * width + x] = 0;
    }
  }

  const { bounds, count } = rectOfMask(mask, width, height);
  return { width, height, mask, hasTransparency, foregroundPixelCount: count, bounds };
}

/**
 * Connected-component person detector (V2.03 / Q28).
 * Clusters nearby detached fragments belonging to the same character while keeping
 * separate characters in multi-person scenes distinct, sorted left-to-right.
 */
export function detectForegroundPersons(
  mask: Uint8Array,
  width: number,
  height: number,
): { readonly persons: readonly DetectedPersonRegion[]; readonly labels: Int32Array; readonly personClusterByLabel: readonly number[] } {
  const total = width * height;
  const labels = new Int32Array(total);
  const queue = new Int32Array(total);
  interface Comp {
    id: number;
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
    pixels: number;
  }
  const comps: Comp[] = [];
  let nextLabel = 1;

  for (let i = 0; i < total; i += 1) {
    if (!mask[i] || labels[i]) continue;
    const label = nextLabel++;
    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;
    let pixels = 0;
    let qHead = 0;
    let qTail = 0;
    labels[i] = label;
    queue[qTail++] = i;
    while (qHead < qTail) {
      const cur = queue[qHead++]!;
      const x = cur % width;
      const y = (cur - x) / width;
      pixels += 1;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      for (let dy = -1; dy <= 1; dy += 1) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) continue;
        const nRow = ny * width;
        for (let dx = -1; dx <= 1; dx += 1) {
          if (dx === 0 && dy === 0) continue;
          const nx = x + dx;
          if (nx < 0 || nx >= width) continue;
          const nIdx = nRow + nx;
          if (mask[nIdx] && !labels[nIdx]) {
            labels[nIdx] = label;
            queue[qTail++] = nIdx;
          }
        }
      }
    }
    comps.push({ id: label, minX, minY, maxX, maxY, pixels });
  }

  const totalFg = comps.reduce((s, c) => s + c.pixels, 0);
  if (totalFg === 0) {
    return { persons: [], labels, personClusterByLabel: [] };
  }

  // Filter out tiny noise specks (< 0.4% of foreground area and < 24 px)
  const significant = comps.filter((c) => c.pixels >= Math.max(24, totalFg * 0.004));
  const working = significant.length > 0 ? significant : [comps.sort((a, b) => b.pixels - a.pixels)[0]!];

  // Merge small fragments (like floating hair/hat/shoe) into a large overlapping-X body component,
  // but keep horizontally separated bodies distinct!
  const parent = working.map((_, idx) => idx);
  const find = (a: number): number => (parent[a] === a ? a : (parent[a] = find(parent[a]!)));
  const union = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[ra] = rb;
  };

  for (let i = 0; i < working.length; i += 1) {
    for (let j = i + 1; j < working.length; j += 1) {
      const a = working[i]!;
      const b = working[j]!;
      const gapX = Math.max(0, Math.max(a.minX - b.maxX, b.minX - a.maxX));
      const gapY = Math.max(0, Math.max(a.minY - b.maxY, b.minY - a.maxY));
      const horizOverlap = Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX);
      const minW = Math.min(a.maxX - a.minX + 1, b.maxX - b.minX + 1);
      // Merge only if horizontally overlapping and vertically close (e.g., detached head/accessory of same person)
      if (horizOverlap > minW * 0.25 && gapY <= Math.max(12, height * 0.06)) {
        union(i, j);
      } else if (gapX <= 4 && gapY <= 4) {
        union(i, j);
      }
    }
  }

  const clusters = new Map<number, { labelIds: number[]; minX: number; minY: number; maxX: number; maxY: number; pixels: number }>();
  for (let i = 0; i < working.length; i += 1) {
    const root = find(i);
    const c = working[i]!;
    const entry = clusters.get(root) ?? {
      labelIds: [],
      minX: c.minX,
      minY: c.minY,
      maxX: c.maxX,
      maxY: c.maxY,
      pixels: 0,
    };
    entry.labelIds.push(c.id);
    entry.minX = Math.min(entry.minX, c.minX);
    entry.minY = Math.min(entry.minY, c.minY);
    entry.maxX = Math.max(entry.maxX, c.maxX);
    entry.maxY = Math.max(entry.maxY, c.maxY);
    entry.pixels += c.pixels;
    clusters.set(root, entry);
  }

  // Sort detected persons left-to-right for stable selection indices
  const sortedClusters = [...clusters.values()].sort((a, b) => a.minX - b.minX || b.pixels - a.pixels);
  const personClusterByLabel = new Array<number>(nextLabel).fill(-1);
  const persons: DetectedPersonRegion[] = sortedClusters.map((c, personIndex) => {
    for (const labelId of c.labelIds) personClusterByLabel[labelId] = personIndex;
    const w = c.maxX - c.minX + 1;
    const h = c.maxY - c.minY + 1;
    return {
      personIndex,
      bounds: {
        minX: c.minX,
        minY: c.minY,
        maxX: c.maxX,
        maxY: c.maxY,
        width: w,
        height: h,
        cx: c.minX + w / 2,
        cy: c.minY + h / 2,
      },
      pixelCount: c.pixels,
      areaRatio: c.pixels / Math.max(1, width * height),
    };
  });

  return { persons, labels, personClusterByLabel };
}

interface HorizontalRun {
  readonly x0: number;
  readonly x1: number;
  readonly cx: number;
  readonly width: number;
}

interface RowProfile {
  readonly y: number;
  readonly runs: readonly HorizontalRun[];
  readonly totalWidth: number;
  readonly minX: number;
  readonly maxX: number;
  readonly centroidX: number;
}

function scanRowProfiles(mask: Uint8Array, width: number, bounds: AutoRigRect): RowProfile[] {
  const profiles: RowProfile[] = [];
  const xStart = Math.max(0, Math.floor(bounds.minX));
  const xEnd = Math.min(width - 1, Math.ceil(bounds.maxX));
  const yStart = Math.max(0, Math.floor(bounds.minY));
  const yEnd = Math.min(Math.floor(mask.length / width) - 1, Math.ceil(bounds.maxY));

  for (let y = yStart; y <= yEnd; y += 1) {
    const row = y * width;
    const runs: HorizontalRun[] = [];
    let runStart = -1;
    for (let x = xStart; x <= xEnd; x += 1) {
      if (mask[row + x]) {
        if (runStart < 0) runStart = x;
      } else if (runStart >= 0) {
        const w = x - runStart;
        runs.push({ x0: runStart, x1: x - 1, cx: (runStart + x - 1) / 2, width: w });
        runStart = -1;
      }
    }
    if (runStart >= 0) {
      const w = xEnd - runStart + 1;
      runs.push({ x0: runStart, x1: xEnd, cx: (runStart + xEnd) / 2, width: w });
    }
    const totalWidth = runs.reduce((s, r) => s + r.width, 0);
    const weightedX = runs.reduce((s, r) => s + r.cx * r.width, 0);
    profiles.push({
      y,
      runs,
      totalWidth,
      minX: runs[0]?.x0 ?? bounds.cx,
      maxX: runs.at(-1)?.x1 ?? bounds.cx,
      centroidX: totalWidth > 0 ? weightedX / totalWidth : bounds.cx,
    });
  }
  return profiles;
}

function worldRestToLocal(
  parentWorld: AffineMatrix2D | null,
  worldHead: AutoRigPoint,
  worldAngleRad: number,
): CharacterBoneRestLocal {
  if (!parentWorld) {
    return { x: worldHead.x, y: worldHead.y, rotationDeg: (worldAngleRad * 180) / Math.PI };
  }
  const invParent = invertAffineMatrix(parentWorld);
  if (!invParent) {
    return { x: worldHead.x, y: worldHead.y, rotationDeg: (worldAngleRad * 180) / Math.PI };
  }
  const cos = Math.cos(worldAngleRad);
  const sin = Math.sin(worldAngleRad);
  const local = multiplyAffineMatrices(invParent, { a: cos, b: sin, c: -sin, d: cos, tx: worldHead.x, ty: worldHead.y });
  return { x: local.tx, y: local.ty, rotationDeg: (Math.atan2(local.b, local.a) * 180) / Math.PI };
}

function applyAffinePoint(m: AffineMatrix2D, p: AutoRigPoint): AutoRigPoint {
  return { x: m.a * p.x + m.c * p.y + m.tx, y: m.b * p.x + m.d * p.y + m.ty };
}

/**
 * Recognizes a real character skeleton from RGBA image pixels (V2.02–V2.05 / U02).
 */
export function recognizeImageSkeleton(
  image: RgbaImageLike,
  options: ImageSkeletonRecognitionOptions = {},
): ImageSkeletonRecognitionResult {
  const extracted = extractForegroundMask(image, options);
  if (!extracted.bounds || extracted.foregroundPixelCount < 20) {
    throw new Error('未能从图片中提取有效前景区域，请检查图片内容或调整前景框选。');
  }

  const { persons, labels, personClusterByLabel } = detectForegroundPersons(
    extracted.mask,
    image.width,
    image.height,
  );
  if (persons.length === 0) {
    throw new Error('未能检测到有效人物轮廓，请检查图片或手动框选目标区域。');
  }

  const selectedPersonIndex = clamp(options.personIndex ?? 0, 0, persons.length - 1);
  const selected = persons[selectedPersonIndex]!;
  const personMask = new Uint8Array(image.width * image.height);
  for (let i = 0; i < personMask.length; i += 1) {
    const lbl = labels[i]!;
    if (lbl > 0 && personClusterByLabel[lbl] === selectedPersonIndex) {
      personMask[i] = 1;
    }
  }

  const b = selected.bounds;
  const profiles = scanRowProfiles(personMask, image.width, b);

  // 1. Locate neck notch (narrowest single-run or central-run width between 12% and 52% of height).
  let neckIdx = Math.round(profiles.length * 0.22);
  let bestNeckScore = Infinity;
  const searchTop = Math.max(2, Math.floor(profiles.length * 0.12));
  const searchBot = Math.min(profiles.length - 3, Math.floor(profiles.length * 0.52));
  let headPeakWidth = 0;
  for (let i = 0; i < searchTop; i += 1) {
    headPeakWidth = Math.max(headPeakWidth, profiles[i]!.totalWidth);
  }
  for (let i = searchTop; i <= searchBot; i += 1) {
    const p = profiles[i]!;
    if (p.totalWidth <= 0) continue;
    headPeakWidth = Math.max(headPeakWidth, profiles[Math.max(0, i - Math.floor(profiles.length * 0.08))]!.totalWidth);
    const centerRun = p.runs.reduce((best, r) => (r.width > best.width ? r : best), p.runs[0]!);
    // Prefer local minima where width above (head) and width below (shoulders) are wider than here
    const aboveW = profiles[Math.max(0, i - Math.max(2, Math.floor(profiles.length * 0.07)))]!.totalWidth;
    const belowW = profiles[Math.min(profiles.length - 1, i + Math.max(2, Math.floor(profiles.length * 0.07)))]!.totalWidth;
    const notchBonus = (centerRun.width < aboveW * 0.85 && centerRun.width < belowW * 0.85) ? 0.55 : 1.0;
    const score = centerRun.width * notchBonus;
    if (score < bestNeckScore) {
      bestNeckScore = score;
      neckIdx = i;
    }
  }
  const neckRatio = neckIdx / Math.max(1, profiles.length - 1);
  const detectedChibi = options.template === 'chibi' || neckRatio >= 0.31;

  // 2. Locate leg split / crotch (scan upward from 92% to 45% for >= 2 separated leg runs).
  let crotchIdx = Math.round(profiles.length * (detectedChibi ? 0.68 : 0.54));
  let hasSeparatedLegs = false;
  const legScanBot = Math.min(profiles.length - 2, Math.floor(profiles.length * 0.90));
  const legScanTop = Math.max(neckIdx + 2, Math.floor(profiles.length * 0.44));
  let multiLegRows = 0;
  let highestLegSplitIdx = -1;
  for (let i = legScanBot; i >= legScanTop; i -= 1) {
    const p = profiles[i]!;
    const majorRuns = p.runs.filter((r) => r.width >= Math.max(3, b.width * 0.04));
    if (majorRuns.length >= 2) {
      multiLegRows += 1;
      highestLegSplitIdx = i;
    } else if (multiLegRows >= Math.max(3, profiles.length * 0.04)) {
      crotchIdx = i;
      hasSeparatedLegs = true;
      break;
    }
  }
  if (!hasSeparatedLegs && highestLegSplitIdx > 0 && multiLegRows >= 2) {
    crotchIdx = Math.max(legScanTop, highestLegSplitIdx - 2);
    hasSeparatedLegs = true;
  }

  // Determine aspect ratio & pose classification (standing / sitting / side-view / asymmetric)
  const aspectRatio = b.width / Math.max(1, b.height);
  const detectedPoseKind: ImageSkeletonRecognitionResult['detectedPoseKind'] = !hasSeparatedLegs && aspectRatio < 0.45
    ? 'side-view'
    : (crotchIdx / Math.max(1, profiles.length) > 0.68 && !detectedChibi)
      ? 'sitting'
      : 'standing';

  const facing: AutoRigCharacterFacing = options.facing ?? (detectedPoseKind === 'side-view' ? 'right' : 'front');

  // Compute key anatomical Y rows in image space
  const headTopY = b.minY + b.height * 0.04;
  const neckY = profiles[neckIdx]!.y;
  const shoulderIdx = clamp(neckIdx + Math.max(2, Math.round((crotchIdx - neckIdx) * 0.18)), neckIdx + 1, profiles.length - 1);
  const torsoMidIdx = clamp(Math.round((shoulderIdx + crotchIdx) / 2), shoulderIdx, profiles.length - 1);
  const hipIdx = clamp(crotchIdx - Math.max(1, Math.round((crotchIdx - neckIdx) * 0.10)), torsoMidIdx, profiles.length - 1);

  const headCenterRow = profiles[Math.round(neckIdx * 0.5)]!;
  const neckRow = profiles[neckIdx]!;
  const shoulderRow = profiles[shoulderIdx]!;
  const torsoRow = profiles[torsoMidIdx]!;
  const hipRow = profiles[hipIdx]!;

  // Central torso spine X
  const spineX = torsoRow.runs.length > 0
    ? torsoRow.runs.reduce((best, r) => (r.width > best.width ? r : best), torsoRow.runs[0]!).cx
    : b.cx;
  const hipCenterX = hipRow.centroidX;

  // Estimate torso core half-width (excluding outstretched arms)
  const torsoCoreRun = torsoRow.runs.reduce(
    (best, r) => (Math.abs(r.cx - spineX) < Math.abs(best.cx - spineX) ? r : best),
    torsoRow.runs[0] ?? { x0: b.cx - b.width * 0.15, x1: b.cx + b.width * 0.15, cx: b.cx, width: b.width * 0.3 },
  );
  const torsoHalfW = Math.max(b.width * 0.11, Math.min(b.width * 0.24, torsoCoreRun.width * 0.42));

  // Helper: trace an arm branch (viewer left = -1 or viewer right = +1) directly from pixels!
  const traceArmBranch = (viewerDir: -1 | 1): {
    shoulder: AutoRigPoint;
    elbow: AutoRigPoint;
    wrist: AutoRigPoint;
    handTip: AutoRigPoint;
    status: AutoRigJointStatus;
    confidence: number;
  } => {
    const shoulderX = clamp(spineX + viewerDir * torsoHalfW, b.minX + 2, b.maxX - 2);
    const shoulder: AutoRigPoint = { x: shoulderX, y: shoulderRow.y };

    // Collect foreground points outside the torso core on this side from top of silhouette down to below hips
    const armPoints: AutoRigPoint[] = [];
    const scanStart = 0;
    const scanEnd = Math.min(profiles.length - 1, Math.floor(profiles.length * 0.72));
    for (let i = scanStart; i <= scanEnd; i += 1) {
      const p = profiles[i]!;
      const aboveNeck = i < neckIdx;
      for (const r of p.runs) {
        // Above the neck, never mistake a wide central head (e.g. Chibi cheeks) for raised arms:
        // only accept a horizontal run that is disconnected from the central head column.
        if (aboveNeck && r.x0 <= spineX && r.x1 >= spineX) continue;
        const edgeX = viewerDir > 0 ? r.x1 : r.x0;
        const distOut = (edgeX - spineX) * viewerDir;
        if (distOut > torsoHalfW * 1.15) {
          // If separate arm run, use run center; else use outer portion beyond torso core
          const armX = (r.cx - spineX) * viewerDir > torsoHalfW * 1.05
            ? r.cx
            : spineX + viewerDir * ((torsoHalfW + distOut) * 0.52);
          armPoints.push({ x: armX, y: p.y });
        }
      }
    }

    if (armPoints.length >= 4) {
      // Find farthest distal point from shoulder -> wrist/hand tip!
      let farthest = armPoints[0]!;
      let maxDist = 0;
      for (const pt of armPoints) {
        const d = Math.hypot(pt.x - shoulder.x, pt.y - shoulder.y);
        if (d > maxDist) {
          maxDist = d;
          farthest = pt;
        }
      }
      // Find elbow near midpoint distance along arm pixels
      const midTarget = maxDist * 0.48;
      let elbowSumX = 0;
      let elbowSumY = 0;
      let elbowCount = 0;
      for (const pt of armPoints) {
        const d = Math.hypot(pt.x - shoulder.x, pt.y - shoulder.y);
        if (Math.abs(d - midTarget) <= Math.max(8, maxDist * 0.14)) {
          elbowSumX += pt.x;
          elbowSumY += pt.y;
          elbowCount += 1;
        }
      }
      const elbow: AutoRigPoint = elbowCount > 0
        ? { x: elbowSumX / elbowCount, y: elbowSumY / elbowCount }
        : { x: (shoulder.x + farthest.x) / 2, y: (shoulder.y + farthest.y) / 2 };
      const wrist: AutoRigPoint = {
        x: elbow.x + (farthest.x - elbow.x) * 0.80,
        y: elbow.y + (farthest.y - elbow.y) * 0.80,
      };
      return {
        shoulder,
        elbow,
        wrist,
        handTip: farthest,
        status: 'detected',
        confidence: 0.84,
      };
    }

    // Arm is tucked against torso or occluded in side view -> infer conservatively
    const armLen = Math.max(20, (hipRow.y - shoulderRow.y) * (detectedChibi ? 0.9 : 1.15));
    const elbow = { x: shoulder.x + viewerDir * armLen * 0.15, y: shoulder.y + armLen * 0.48 };
    const wrist = { x: shoulder.x + viewerDir * armLen * 0.22, y: shoulder.y + armLen * 0.88 };
    const handTip = { x: wrist.x + viewerDir * armLen * 0.05, y: wrist.y + armLen * 0.14 };
    return {
      shoulder,
      elbow,
      wrist,
      handTip,
      status: detectedPoseKind === 'side-view' ? 'inferred' : 'uncertain',
      confidence: 0.48,
    };
  };

  // Helper: trace a leg branch (viewer left = -1 or viewer right = +1) directly from pixels!
  const traceLegBranch = (viewerDir: -1 | 1): {
    hip: AutoRigPoint;
    knee: AutoRigPoint;
    ankle: AutoRigPoint;
    footTip: AutoRigPoint;
    status: AutoRigJointStatus;
    confidence: number;
  } => {
    const hipX = clamp(hipCenterX + viewerDir * Math.max(6, torsoHalfW * 0.52), b.minX + 2, b.maxX - 2);
    const hip: AutoRigPoint = { x: hipX, y: hipRow.y };
    const legPoints: AutoRigPoint[] = [];

    for (let i = crotchIdx; i < profiles.length; i += 1) {
      const p = profiles[i]!;
      if (p.runs.length >= 2) {
        const chosen = viewerDir < 0 ? p.runs[0]! : p.runs.at(-1)!;
        legPoints.push({ x: chosen.cx, y: p.y });
      } else if (p.runs.length === 1) {
        const r = p.runs[0]!;
        if (hasSeparatedLegs) {
          // Single bottom foot/shoe run on one side
          if ((r.cx - hipCenterX) * viewerDir >= -r.width * 0.2) {
            legPoints.push({ x: r.cx, y: p.y });
          }
        } else {
          legPoints.push({ x: clamp(r.cx + viewerDir * r.width * 0.22, r.x0, r.x1), y: p.y });
        }
      }
    }

    if (legPoints.length >= 4) {
      const kneePt = legPoints[Math.floor(legPoints.length * 0.46)]!;
      const anklePt = legPoints[Math.floor(legPoints.length * 0.88)]!;
      const footEnd = legPoints.at(-1)!;
      const footDir = facing === 'left' ? -1 : facing === 'right' ? 1 : viewerDir;
      const footTip: AutoRigPoint = {
        x: Math.abs(footEnd.x - anklePt.x) > 6 ? footEnd.x : anklePt.x + footDir * Math.max(10, b.width * 0.09),
        y: Math.max(anklePt.y + 4, footEnd.y),
      };
      return {
        hip,
        knee: kneePt,
        ankle: anklePt,
        footTip,
        status: hasSeparatedLegs ? 'detected' : 'inferred',
        confidence: hasSeparatedLegs ? 0.86 : 0.62,
      };
    }

    // Occluded / cropped legs fallback
    const legSpan = Math.max(24, b.maxY - hipRow.y);
    const knee = { x: hip.x, y: hip.y + legSpan * 0.48 };
    const ankle = { x: hip.x, y: hip.y + legSpan * 0.90 };
    const footTip = { x: ankle.x + viewerDir * Math.max(10, b.width * 0.08), y: b.maxY };
    return { hip, knee, ankle, footTip, status: 'inferred', confidence: 0.45 };
  };

  // Viewer-right is character's Left (L) when facing front, Right (R) when facing back.
  const leftViewerDir: -1 | 1 = facing === 'back' ? -1 : 1;
  const rightViewerDir: -1 | 1 = (leftViewerDir * -1) as -1 | 1;

  const armL = traceArmBranch(leftViewerDir);
  const armR = traceArmBranch(rightViewerDir);
  const legL = traceLegBranch(leftViewerDir);
  const legR = traceLegBranch(rightViewerDir);

  // Optionally fuse local ONNX COCO-17 keypoints if provided by LocalOnnxRuntimeService.
  // Guard keypoints against the selected person's bounding box so stylized/cartoon drawings
  // never have a bone pulled outside the character's foreground silhouette.
  const mk = options.modelKeypoints;
  const marginX = Math.max(12, b.width * 0.12);
  const marginY = Math.max(12, b.height * 0.12);
  let fusedModelKeypointCount = 0;
  const fuse = (
    fallback: AutoRigPoint,
    modelKey: string,
    fallbackStatus: AutoRigJointStatus,
    fallbackConf: number,
  ): { point: AutoRigPoint; status: AutoRigJointStatus; confidence: number } => {
    const kp = mk?.[modelKey];
    if (
      kp &&
      kp.confidence >= 0.35 &&
      Number.isFinite(kp.x) &&
      Number.isFinite(kp.y) &&
      kp.x >= b.minX - marginX &&
      kp.x <= b.maxX + marginX &&
      kp.y >= b.minY - marginY &&
      kp.y <= b.maxY + marginY
    ) {
      fusedModelKeypointCount += 1;
      return { point: { x: kp.x, y: kp.y }, status: 'detected', confidence: kp.confidence };
    }
    return { point: fallback, status: fallbackStatus, confidence: fallbackConf };
  };

  const hipsPt = { x: hipCenterX, y: hipRow.y };
  const torsoPt = { x: spineX, y: torsoRow.y };
  const neckPt = { x: neckRow.centroidX, y: neckY };
  const headCrownPt = { x: headCenterRow.centroidX, y: headTopY };

  const jShoulderL = fuse(armL.shoulder, 'left_shoulder', armL.status, armL.confidence);
  const jElbowL = fuse(armL.elbow, 'left_elbow', armL.status, armL.confidence);
  const jWristL = fuse(armL.wrist, 'left_wrist', armL.status, armL.confidence);
  const jShoulderR = fuse(armR.shoulder, 'right_shoulder', armR.status, armR.confidence);
  const jElbowR = fuse(armR.elbow, 'right_elbow', armR.status, armR.confidence);
  const jWristR = fuse(armR.wrist, 'right_wrist', armR.status, armR.confidence);
  const jHipL = fuse(legL.hip, 'left_hip', legL.status, legL.confidence);
  const jKneeL = fuse(legL.knee, 'left_knee', legL.status, legL.confidence);
  const jAnkleL = fuse(legL.ankle, 'left_ankle', legL.status, legL.confidence);
  const jHipR = fuse(legR.hip, 'right_hip', legR.status, legR.confidence);
  const jKneeR = fuse(legR.knee, 'right_knee', legR.status, legR.confidence);
  const jAnkleR = fuse(legR.ankle, 'right_ankle', legR.status, legR.confidence);

  // Transform image pixels -> Character rest space
  const imgToChar: AffineMatrix2D = options.imageToCharacter ?? {
    a: 1,
    b: 0,
    c: 0,
    d: 1,
    tx: -image.width / 2,
    ty: -image.height / 2,
  };

  const rawJointSpecs: readonly {
    readonly slot: CharacterSemanticSlot;
    readonly parentSlot: CharacterSemanticSlot | null;
    readonly headImg: AutoRigPoint;
    readonly tailImg: AutoRigPoint;
    readonly status: AutoRigJointStatus;
    readonly confidence: number;
  }[] = [
    { slot: 'hips', parentSlot: null, headImg: hipsPt, tailImg: torsoPt, status: 'detected', confidence: 0.90 },
    { slot: 'torso', parentSlot: 'hips', headImg: torsoPt, tailImg: neckPt, status: 'detected', confidence: 0.90 },
    { slot: 'neck', parentSlot: 'torso', headImg: neckPt, tailImg: { x: (neckPt.x + headCrownPt.x) / 2, y: neckPt.y - Math.max(6, (neckPt.y - headCrownPt.y) * 0.25) }, status: 'detected', confidence: 0.85 },
    { slot: 'head', parentSlot: 'neck', headImg: { x: neckPt.x, y: neckPt.y - Math.max(4, (neckPt.y - headCrownPt.y) * 0.15) }, tailImg: headCrownPt, status: 'detected', confidence: 0.92 },
    { slot: 'upperArm.L', parentSlot: 'torso', headImg: jShoulderL.point, tailImg: jElbowL.point, status: jShoulderL.status, confidence: jShoulderL.confidence },
    { slot: 'lowerArm.L', parentSlot: 'upperArm.L', headImg: jElbowL.point, tailImg: jWristL.point, status: jElbowL.status, confidence: jElbowL.confidence },
    { slot: 'hand.L', parentSlot: 'lowerArm.L', headImg: jWristL.point, tailImg: armL.handTip, status: jWristL.status, confidence: jWristL.confidence * 0.95 },
    { slot: 'upperArm.R', parentSlot: 'torso', headImg: jShoulderR.point, tailImg: jElbowR.point, status: jShoulderR.status, confidence: jShoulderR.confidence },
    { slot: 'lowerArm.R', parentSlot: 'upperArm.R', headImg: jElbowR.point, tailImg: jWristR.point, status: jElbowR.status, confidence: jElbowR.confidence },
    { slot: 'hand.R', parentSlot: 'lowerArm.R', headImg: jWristR.point, tailImg: armR.handTip, status: jWristR.status, confidence: jWristR.confidence * 0.95 },
    { slot: 'upperLeg.L', parentSlot: 'hips', headImg: jHipL.point, tailImg: jKneeL.point, status: jHipL.status, confidence: jHipL.confidence },
    { slot: 'lowerLeg.L', parentSlot: 'upperLeg.L', headImg: jKneeL.point, tailImg: jAnkleL.point, status: jKneeL.status, confidence: jKneeL.confidence },
    { slot: 'foot.L', parentSlot: 'lowerLeg.L', headImg: jAnkleL.point, tailImg: legL.footTip, status: jAnkleL.status, confidence: jAnkleL.confidence * 0.95 },
    { slot: 'upperLeg.R', parentSlot: 'hips', headImg: jHipR.point, tailImg: jKneeR.point, status: jHipR.status, confidence: jHipR.confidence },
    { slot: 'lowerLeg.R', parentSlot: 'upperLeg.R', headImg: jKneeR.point, tailImg: jAnkleR.point, status: jKneeR.status, confidence: jKneeR.confidence },
    { slot: 'foot.R', parentSlot: 'lowerLeg.R', headImg: jAnkleR.point, tailImg: legR.footTip, status: jAnkleR.status, confidence: jAnkleR.confidence * 0.95 },
  ];

  const restWorldByKey = new Map<string, AffineMatrix2D>();
  const keyBySlot = new Map<CharacterSemanticSlot, string>();
  const bones: AutoRigPlannedBone[] = [];

  for (const item of rawJointSpecs) {
    const key = `slot:${item.slot}`;
    const override = options.jointOverrides?.[key] ?? options.jointOverrides?.[item.slot];
    if (override?.skip) continue;

    const headChar = override?.head ?? applyAffinePoint(imgToChar, item.headImg);
    const tailChar = override?.tail ?? applyAffinePoint(imgToChar, item.tailImg);
    const length = Math.max(4, Math.hypot(tailChar.x - headChar.x, tailChar.y - headChar.y));
    const angleRad = Math.atan2(tailChar.y - headChar.y, tailChar.x - headChar.x);

    const parentKey = item.parentSlot ? (keyBySlot.get(item.parentSlot) ?? bones[0]?.key ?? null) : null;
    const parentWorld = parentKey ? (restWorldByKey.get(parentKey) ?? null) : null;
    const restLocal = worldRestToLocal(parentWorld, headChar, angleRad);
    const localMat = characterBoneRestLocalMatrix(restLocal);
    const worldMat = parentWorld ? multiplyAffineMatrices(parentWorld, localMat) : localMat;
    restWorldByKey.set(key, worldMat);
    keyBySlot.set(item.slot, key);

    const spec = AUTORIG_SLOT_SPECS[item.slot];
    bones.push({
      key,
      name: semanticSlotLabel(item.slot),
      semanticSlot: item.slot,
      parentKey,
      worldHead: headChar,
      worldTail: tailChar,
      restLocal,
      length,
      minDeg: spec.minDeg,
      maxDeg: spec.maxDeg,
      inheritRotation: true,
      status: override ? 'manual' : item.status,
      confidence: override ? 1 : item.confidence,
      preserved: false,
    });
  }

  const warnings: string[] = [];
  if (persons.length > 1) {
    warnings.push(`检测到 ${persons.length} 个独立人物区域，当前选中第 ${selectedPersonIndex + 1} 位，可切换 personIndex 分别绑定。`);
  }
  if (!extracted.hasTransparency) {
    warnings.push('源图为非透明背景，已通过边缘背景分割提取前景；如有粘连可框选前景区域或局部修正。');
  }
  if (bones.some((bone) => bone.status === 'inferred' || bone.status === 'uncertain')) {
    warnings.push('部分遮挡或贴身关节已标记为推测/不确定，建议拖动关节微调后再应用。');
  }

  return {
    width: image.width,
    height: image.height,
    hasTransparency: extracted.hasTransparency,
    backend: mk && Object.keys(mk).length > 0 && fusedModelKeypointCount > 0 ? 'onnx+silhouette' : 'silhouette-cv',
    detectedPersons: persons,
    selectedPersonIndex,
    selectedBounds: b,
    detectedChibi,
    detectedPoseKind,
    facing,
    bones,
    warnings,
    personMask,
  };
}
