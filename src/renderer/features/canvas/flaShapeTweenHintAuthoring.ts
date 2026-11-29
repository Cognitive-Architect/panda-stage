import {
  listFlaShapeTweenHintAnchors,
  listShapeMorphContourAnchors,
  resolveFlaShapeTweenPoseEdit,
  sampleShapeMorphContourLocation,
  type FlaEditableShapeRegion,
  type FlaShapeTweenHintLocation,
  type FlaShapeTweenTrack,
} from '../../../domain';

/**
 * Pure canvas hit-testing / draft / marker helpers for direct Shape Tween hint
 * authoring (#1489).
 *
 * The screen interaction split is deliberate: the Konva overlay supplies the
 * pointer in *node-local SVG coordinates* (its inverse transform already
 * resolves zoom, rotation, mirror and nested group transforms), while this
 * module only turns a local point into a normalized hint location and back.
 * A screen-pixel hit radius is converted with the node's absolute scale so the
 * pick feels constant at any zoom / mirror.
 */

/** Screen-space pick radius for vertex snapping. */
export const FLA_SHAPE_TWEEN_HINT_PICK_RADIUS_PX = 10;
/** Coarse samples per cubic segment before the local t refinement. */
export const FLA_SHAPE_TWEEN_HINT_SEGMENT_SAMPLES = 8;
/** Upper bound on rendered anchor dots per pose (large shapes stay usable). */
export const FLA_SHAPE_TWEEN_HINT_MAX_RENDERED_ANCHORS = 256;

export type FlaShapeTweenHintSide = 'from' | 'to';

export interface FlaShapeTweenHintPoint {
  readonly x: number;
  readonly y: number;
}

export interface FlaShapeTweenHintAnchorPick extends FlaShapeTweenHintLocation {
  readonly x: number;
  readonly y: number;
}

/**
 * Converts a screen-pixel tolerance into node-local units. Mirror/rotation do
 * not matter: only the absolute axis scale is used, and a degenerate matrix
 * yields `null` (caller disables picking).
 */
export function resolveFlaShapeTweenHintTolerance(
  scaleX: number,
  scaleY: number,
  screenPx = FLA_SHAPE_TWEEN_HINT_PICK_RADIUS_PX,
): number | null {
  const maxScale = Math.max(Math.abs(scaleX), Math.abs(scaleY));
  if (!Number.isFinite(maxScale) || maxScale <= 1e-9) return null;
  return Math.max(1e-6, screenPx / maxScale);
}

function distanceSquared(
  left: FlaShapeTweenHintPoint,
  right: FlaShapeTweenHintPoint,
): number {
  const dx = left.x - right.x;
  const dy = left.y - right.y;
  return dx * dx + dy * dy;
}

/**
 * Snaps to the nearest real contour vertex when the pointer is inside the
 * tolerance. This is the primary authoring pick (Adobe-style vertex hints);
 * `snapFlaShapeTweenHintLocation` adds the segment-t fallback.
 */
export function pickFlaShapeTweenHintAnchor(
  region: FlaEditableShapeRegion,
  point: FlaShapeTweenHintPoint,
  tolerance: number,
): FlaShapeTweenHintAnchorPick | null {
  if (!Number.isFinite(tolerance) || tolerance <= 0) return null;
  let best: FlaShapeTweenHintAnchorPick | null = null;
  let bestDistance = tolerance * tolerance;
  for (const anchor of listFlaShapeTweenHintAnchors(region)) {
    const distance = distanceSquared(point, anchor);
    if (distance > bestDistance) continue;
    bestDistance = distance;
    best = {
      contourIndex: anchor.contourIndex,
      segmentIndex: anchor.segmentIndex,
      t: anchor.t,
      x: anchor.x,
      y: anchor.y,
    };
  }
  return best;
}

function refineContourSample(
  contour: FlaEditableShapeRegion['contours'][number],
  segmentIndex: number,
  coarseT: number,
  step: number,
  point: FlaShapeTweenHintPoint,
): { readonly t: number; readonly x: number; readonly y: number } | null {
  const sample = (t: number) =>
    sampleShapeMorphContourLocation(contour, { segmentIndex, t });
  let low = Math.max(0, coarseT - step);
  let high = Math.min(1, coarseT + step);
  for (let iteration = 0; iteration < 12; iteration += 1) {
    const third = (high - low) / 3;
    const leftPoint = sample(low + third);
    const rightPoint = sample(high - third);
    if (!leftPoint || !rightPoint) return null;
    if (distanceSquared(leftPoint, point) <= distanceSquared(rightPoint, point)) {
      high -= third;
    } else {
      low += third;
    }
  }
  const t = (low + high) / 2;
  const refined = sample(t);
  return refined ? { t, x: refined.x, y: refined.y } : null;
}

/**
 * Nearest vertex first, then a coarse sample along every contour segment with a
 * local ternary refinement of `t`. Returns `null` outside the tolerance so an
 * invalid drop can revert instead of writing an arbitrary location.
 */
export function snapFlaShapeTweenHintLocation(
  region: FlaEditableShapeRegion,
  point: FlaShapeTweenHintPoint,
  tolerance: number,
  samplesPerSegment = FLA_SHAPE_TWEEN_HINT_SEGMENT_SAMPLES,
): FlaShapeTweenHintAnchorPick | null {
  const anchor = pickFlaShapeTweenHintAnchor(region, point, tolerance);
  if (anchor) return anchor;
  if (!Number.isFinite(tolerance) || tolerance <= 0) return null;
  const bestDistance = tolerance * tolerance;
  const step = 1 / Math.max(1, samplesPerSegment);
  let best: FlaShapeTweenHintAnchorPick | null = null;
  let bestSquared = bestDistance;
  region.contours.forEach((contour, contourIndex) => {
    const segmentCount = listShapeMorphContourAnchors(contour).length;
    for (let segmentIndex = 0; segmentIndex < segmentCount; segmentIndex += 1) {
      // Pick this segment's best coarse sample first (no tolerance cut), then
      // refine t around it: a true nearest point can sit between two coarse
      // samples while both are just outside the tolerance.
      let bestCoarseT = 0;
      let bestCoarseSquared = Number.POSITIVE_INFINITY;
      for (let sampleIndex = 0; sampleIndex <= samplesPerSegment; sampleIndex += 1) {
        const coarseT = Math.min(1, Math.max(0, sampleIndex * step));
        const coarse = sampleShapeMorphContourLocation(contour, {
          segmentIndex,
          t: coarseT,
        });
        if (!coarse) continue;
        const coarseSquared = distanceSquared(coarse, point);
        if (coarseSquared >= bestCoarseSquared) continue;
        bestCoarseSquared = coarseSquared;
        bestCoarseT = coarseT;
      }
      if (!Number.isFinite(bestCoarseSquared)) continue;
      const refined = refineContourSample(
        contour,
        segmentIndex,
        bestCoarseT,
        step,
        point,
      );
      if (!refined) continue;
      const refinedSquared = distanceSquared(refined, point);
      if (refinedSquared > bestDistance + 1e-9 || refinedSquared >= bestSquared) continue;
      bestSquared = refinedSquared;
      best = {
        contourIndex,
        segmentIndex,
        t: refined.t,
        x: refined.x,
        y: refined.y,
      };
    }
  });
  return best;
}

/** Geometric point of one stored hint side, or null when it no longer samples. */
export function sampleFlaShapeTweenHintPoint(
  region: FlaEditableShapeRegion,
  location: FlaShapeTweenHintLocation,
): FlaShapeTweenHintPoint | null {
  const contour = region.contours[location.contourIndex];
  if (!contour) return null;
  return sampleShapeMorphContourLocation(contour, location);
}

/**
 * Which authored pose is directly editable at an internal Graphic time. A
 * mid-tween time is not editable so an intermediate frame can never rewrite an
 * endpoint.
 */
export function resolveFlaShapeTweenHintSide(
  track: FlaShapeTweenTrack,
  internalTimeMs: number,
): FlaShapeTweenHintSide | null {
  const pose = resolveFlaShapeTweenPoseEdit(track, internalTimeMs);
  return pose === 'interpolated' ? null : pose;
}

/** a, b, c, … z, then aa, ab, … — the same marker order Adobe-style hints use. */
export function flaShapeTweenHintLetter(index: number): string {
  const safeIndex = Math.max(0, Math.trunc(index));
  const letter = String.fromCharCode(97 + (safeIndex % 26));
  const cycle = Math.floor(safeIndex / 26);
  return letter.repeat(cycle + 1);
}

export interface FlaShapeTweenHintDraft {
  readonly from?: FlaShapeTweenHintLocation;
  readonly to?: FlaShapeTweenHintLocation;
}

export interface FlaShapeTweenHintDraftPair {
  readonly from: FlaShapeTweenHintLocation;
  readonly to: FlaShapeTweenHintLocation;
}

/** Records one side of a not-yet-complete hint pair; never persists anything. */
export function withFlaShapeTweenHintDraftPick(
  draft: FlaShapeTweenHintDraft | null,
  side: FlaShapeTweenHintSide,
  location: FlaShapeTweenHintLocation,
): FlaShapeTweenHintDraft {
  return {
    ...(draft ?? {}),
    [side]: {
      contourIndex: location.contourIndex,
      segmentIndex: location.segmentIndex,
      t: location.t,
    },
  };
}

/** The pair once both endpoints were picked, else null (still a draft). */
export function resolveFlaShapeTweenHintDraftPair(
  draft: FlaShapeTweenHintDraft | null,
): FlaShapeTweenHintDraftPair | null {
  if (!draft?.from || !draft.to) return null;
  return { from: draft.from, to: draft.to };
}

export interface FlaShapeTweenHintMarker {
  readonly hintId: string;
  readonly index: number;
  readonly letter: string;
  readonly location: FlaShapeTweenHintLocation;
  readonly x: number;
  readonly y: number;
}

/** Author-pickable anchors of one pose, capped evenly for huge contours. */
export function listRenderedFlaShapeTweenHintAnchors(
  region: FlaEditableShapeRegion,
  maxAnchors = FLA_SHAPE_TWEEN_HINT_MAX_RENDERED_ANCHORS,
): readonly (FlaShapeTweenHintLocation & FlaShapeTweenHintPoint)[] {
  const anchors = listFlaShapeTweenHintAnchors(region);
  const limit = Math.max(1, Math.trunc(maxAnchors));
  if (anchors.length <= limit) return anchors;
  const stride = anchors.length / limit;
  return Array.from({ length: limit }, (_, index) => anchors[Math.floor(index * stride)]!);
}

/** Screen-local marker positions for the active pose's stored hints. */
export function resolveFlaShapeTweenHintMarkers(
  region: FlaEditableShapeRegion,
  track: FlaShapeTweenTrack,
  side: FlaShapeTweenHintSide,
): readonly FlaShapeTweenHintMarker[] {
  const markers: FlaShapeTweenHintMarker[] = [];
  (track.hints ?? []).forEach((hint, index) => {
    const point = sampleFlaShapeTweenHintPoint(region, hint[side]);
    if (!point) return;
    markers.push({
      hintId: hint.hintId,
      index,
      letter: flaShapeTweenHintLetter(index),
      location: hint[side],
      x: point.x,
      y: point.y,
    });
  });
  return markers;
}
