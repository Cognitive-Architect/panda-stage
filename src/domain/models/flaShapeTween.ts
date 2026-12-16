import { z } from 'zod';
import {
  FlaEditableShapeRegionSchema,
  computeFlaShapeRegionBounds,
  type FlaEditableFill,
  type FlaEditableShapeRegion,
  type FlaEditableStroke,
  type FlaVectorContour,
  type FlaVectorPathCommand,
} from '../fla-shape-vector';
import {
  interpolateShapeMorphPair,
  listShapeMorphContourAnchors,
  prepareShapeMorphPair,
  type ShapeMorphContourAnchor,
  type ShapeMorphFailureCode,
  type ShapeMorphPrepareResult,
} from '../geometry/shapeMorph';
import type { FlaGraphicStructure } from './flaGraphicStructure';

/**
 * Author-created native Shape Tween track (issue #1457 F02; hints and
 * multi-contour pairing added by #1458 F02).
 *
 * Stored on the FLA Graphic Structure as an additive optional collection, so a
 * tween survives Project save/reopen, is shared by every instance of the
 * Graphic Definition, and never rewrites the source-baked FLA morph data.
 *
 * A track owns one stable editable Shape region across the internal Graphic
 * clock: two authored closed-contour poses plus start/end internal time and an
 * easing. Evaluation lerps prepared geometry; the source structure's stored
 * region geometry is never mutated.
 *
 * Multi-contour / hole boundary (#1458): a region may have one outer contour
 * plus direct holes, or several disjoint outer contours each with direct holes.
 * Holes are paired by descending area inside the paired outer and are collapsed
 * into the paired outer centre when only one pose has that hole, so the exact
 * endpoints can never show a hole outside the outer. Nested holes (a contour
 * inside a hole), a hole not strictly inside its outer, and overlapping outer
 * containment are typed failures that stay inert (the authored region renders
 * unchanged). Area/containment ordering is a heuristic, not Adobe's private
 * Shape Hint matching.
 *
 * Style interpolation boundary (#1489): the two authored poses may use any
 * *compatible* style pair rather than byte-identical paint. Compatible means:
 * - both fills are solid with parseable hex colors (RGB and opacity are
 *   interpolated), or both fills reference the exact same gradient
 *   (`gradient-ref` with equal `svgPaint`/`color`/`fillRule`, opacity is
 *   interpolated);
 * - strokes have the same count, equal discrete parameters (cap/join/
 *   miter/closed), byte-identical path geometry, and parseable hex colors
 *   (stroke color, opacity and width are interpolated).
 * Anything else (preserved/bitmap paint, different gradient references,
 * different stroke counts or geometry) is *not* interpolated: persisted
 * tracks keep rendering the owning region's paint and the caller degrades
 * locally. Gradient or pattern sweeps are therefore still out of scope rather
 * than silently wrong.
 */

export const FLA_SHAPE_TWEEN_MAX_TRACKS = 512;
export const FLA_SHAPE_TWEEN_MAX_OWNER_PATH_DEPTH = 64;
/** Authored point-correspondence hints per track (#1458). */
export const FLA_SHAPE_TWEEN_MAX_HINTS = 32;

export const FlaShapeTweenEasingSchema = z.enum(['linear', 'ease', 'hold']);
export type FlaShapeTweenEasing = z.infer<typeof FlaShapeTweenEasingSchema>;

/** One normalized contour location used by an author shape hint (#1458). */
export const FlaShapeTweenHintLocationSchema = z
  .object({
    contourIndex: z.number().int().nonnegative().max(511),
    segmentIndex: z.number().int().nonnegative().max(4_095),
    t: z.number().finite().min(0).max(1),
  })
  .strict();

export type FlaShapeTweenHintLocation = z.infer<typeof FlaShapeTweenHintLocationSchema>;

/** A stable-id hint pair; ids let the UI edit or delete one hint (#1458). */
export const FlaShapeTweenHintSchema = z
  .object({
    hintId: z.string().trim().min(1).max(128),
    from: FlaShapeTweenHintLocationSchema,
    to: FlaShapeTweenHintLocationSchema,
  })
  .strict();

export type FlaShapeTweenHint = z.infer<typeof FlaShapeTweenHintSchema>;

const trajectoryOffset = z.strictObject({ x: z.number().finite().min(-8192).max(8192), y: z.number().finite().min(-8192).max(8192) });
export const FlaShapeTweenTrajectorySchema = z.strictObject({ first: trajectoryOffset, second: trajectoryOffset });
export type FlaShapeTweenTrajectory = z.infer<typeof FlaShapeTweenTrajectorySchema>;

const FlaShapeTweenOwnerPathSegmentSchema = z.string().trim().min(1).max(1_000);

/**
 * Stable target identity: the same internal-timeline node identity used by
 * transform tracks, plus the region identity inside that node's Shape override.
 * `sourceFrameOrdinal` / `sourceNodePath` are a resolution hint used to recover
 * the authored node override on source frames that do not carry one; the
 * stable identity remains authoritative.
 */
export const FlaShapeTweenTargetV1Schema = z
  .object({
    nodeTrackId: z.string().trim().min(1).max(1_024),
    ownerKind: z.enum(['frame', 'symbol']),
    ownerSymbolDefId: z.string().trim().min(1).max(1_000).optional(),
    regionRef: z.string().trim().min(1).max(128),
    sourceFrameOrdinal: z.number().int().nonnegative(),
    sourceNodePath: z
      .array(FlaShapeTweenOwnerPathSegmentSchema)
      .min(1)
      .max(FLA_SHAPE_TWEEN_MAX_OWNER_PATH_DEPTH),
  })
  .strict()
  .superRefine((target, context) => {
    if (target.ownerKind === 'symbol' && !target.ownerSymbolDefId) {
      context.addIssue({
        code: 'custom',
        path: ['ownerSymbolDefId'],
        message: 'Symbol-owned shape tweens require their symbol definition id.',
      });
    }
    if (target.ownerKind === 'frame' && target.ownerSymbolDefId) {
      context.addIssue({
        code: 'custom',
        path: ['ownerSymbolDefId'],
        message: 'Frame-owned shape tweens must not carry a symbol definition id.',
      });
    }
  });

export type FlaShapeTweenTarget = z.infer<typeof FlaShapeTweenTargetV1Schema>;

const FlaShapeTweenTrackV1Schema = z
  .object({
    tweenId: z.string().trim().min(1).max(1_024),
    target: FlaShapeTweenTargetV1Schema,
    /** Internal Graphic clock time where the authored `from` pose is exact. */
    startTimeMs: z.number().int().nonnegative(),
    /** Internal Graphic clock time where the authored `to` pose is exact. */
    endTimeMs: z.number().int().positive(),
    easing: FlaShapeTweenEasingSchema.default('linear'),
    from: FlaEditableShapeRegionSchema,
    to: FlaEditableShapeRegionSchema,
    /**
     * Additive #1458 field: absent on every #1457 tween and never written with
     * an empty array, so unhinted tweens stay byte-identical.
     */
    hints: z.array(FlaShapeTweenHintSchema).max(FLA_SHAPE_TWEEN_MAX_HINTS).optional(),
    trajectory: FlaShapeTweenTrajectorySchema.optional(),
    invalidatedHintIds: z.array(z.string().trim().min(1).max(128)).max(FLA_SHAPE_TWEEN_MAX_HINTS).optional(),
  })
  .strict()
  .superRefine((track, context) => {
    if (track.endTimeMs <= track.startTimeMs) {
      context.addIssue({
        code: 'custom',
        path: ['endTimeMs'],
        message: 'A shape tween must end after it starts.',
      });
    }
    const seenHintIds = new Set<string>();
    for (const [hintIndex, hint] of (track.hints ?? []).entries()) {
      if (seenHintIds.has(hint.hintId)) {
        context.addIssue({
          code: 'custom',
          path: ['hints', hintIndex, 'hintId'],
          message: 'Shape hint ids must be unique within one tween.',
        });
      }
      seenHintIds.add(hint.hintId);
      if (hint.from.contourIndex >= track.from.contours.length) {
        context.addIssue({
          code: 'custom',
          path: ['hints', hintIndex, 'from', 'contourIndex'],
          message: 'A shape hint references a missing from-pose contour.',
        });
      }
      if (hint.to.contourIndex >= track.to.contours.length) {
        context.addIssue({
          code: 'custom',
          path: ['hints', hintIndex, 'to', 'contourIndex'],
          message: 'A shape hint references a missing to-pose contour.',
        });
      }
    }
  });

export type FlaShapeTweenTrack = z.infer<typeof FlaShapeTweenTrackV1Schema>;

export const FlaShapeTweenTrackSchema = FlaShapeTweenTrackV1Schema;

/**
 * True when the region currently authored for a tween's source frame still
 * describes the content the tween was authored from (#1506 F3).
 *
 * A region replacement can legitimately keep the same `regionRef` (for example
 * a real region copied from an independent Definition copy whose geometry was
 * edited). Matching only the reference is not a compatibility proof: applying
 * that stale tween would paint its old authored contours over the replacement at
 * every internal time, including the start pose. The evaluator therefore skips
 * (`locally disables`) a track whose authored source geometry matches neither
 * authored pose.
 *
 * Paint is intentionally not part of this evaluator check: interpolated style is
 * authored on the two poses and a legal endpoint style edit keeps it valid for
 * the authored content, while `regionRef` already encodes the fill class. A
 * same-geometry *external content replacement* with different paint is therefore
 * reconciled where the intent is knowable, at the real replace command boundary
 * (`rebindFlaShapeTweenForReplacedRegion`, #1507 G3), not by guessing inside the
 * pure evaluator.
 */
export function flaShapeTweenAuthoredRegionMatches(
  authored: FlaEditableShapeRegion,
  track: Pick<FlaShapeTweenTrack, 'from' | 'to'>,
): boolean {
  if (authored.regionRef !== track.from.regionRef) return false;
  const contours = JSON.stringify(authored.contours);
  return (
    contours === JSON.stringify(track.from.contours) ||
    contours === JSON.stringify(track.to.contours)
  );
}

function flaShapeTweenRegionPaintEqual(
  left: FlaEditableShapeRegion,
  right: FlaEditableShapeRegion,
): boolean {
  return (
    JSON.stringify(left.fill) === JSON.stringify(right.fill) &&
    JSON.stringify(left.strokes) === JSON.stringify(right.strokes)
  );
}

/**
 * True when one authored region carries exactly the same authored content as
 * another: the same region reference, contours, fill and strokes (#1507 G3).
 *
 * Normal Shape Tween endpoint style/geometry authoring writes the authored
 * region and the owning tween pose *together*, so after a legal endpoint edit the
 * authored region stays byte-identical to that pose. An external content
 * replacement (`replaceNativeGraphicNode`) rewrites only the authored region, so
 * changed paint with unchanged geometry proves the authored track no longer
 * describes the new content even though `regionRef`/contours still match. The
 * replace command therefore compares the pre-replacement authored region with the
 * replacement content instead of matching one tween pose (#1508 H2).
 */
export function flaShapeTweenAuthoredRegionContentMatches(
  authored: FlaEditableShapeRegion,
  other: FlaEditableShapeRegion,
): boolean {
  return (
    authored.regionRef === other.regionRef &&
    JSON.stringify(authored.contours) === JSON.stringify(other.contours) &&
    flaShapeTweenRegionPaintEqual(authored, other)
  );
}

function withFlaShapeTweenPosePaint(
  pose: FlaEditableShapeRegion,
  paint: FlaEditableShapeRegion,
): FlaEditableShapeRegion {
  const strokes = paint.strokes.map((stroke) => ({
    ...stroke,
    commands: stroke.commands.map((command) => ({ ...command })),
  }));
  return {
    ...pose,
    fill: { ...paint.fill },
    strokes,
    bounds: computeFlaShapeRegionBounds({ contours: pose.contours, strokes }),
  };
}

/**
 * Reconciles one authored Shape Tween with content that replaced its source
 * region at the real replace-command boundary (#1507 G3, #1508 H2).
 *
 * `replacedContent` is the region that was authored for the track's source
 * region *before* the replacement. Identical pre/post content keeps the legal
 * tween byte-for-byte. Matching one authored tween pose is deliberately not a
 * preserve proof: a replacement can coincidentally equal the track's other
 * endpoint (`to`) while the author's content really changed, and then the old
 * from-pose paint would still cover the replacement at every internal time
 * (#1508 H2). Without a known pre-replacement region the content must be
 * treated as changed.
 *
 * Returns `null` when the replacement kept the authored content exactly, when it
 * does not own the track's region, or when it changed the geometry (the
 * evaluator's existing `flaShapeTweenAuthoredRegionMatches` guard already keeps
 * that track authored but inert, so there is nothing to rebind).
 *
 * When the replacement keeps the authored geometry but changes fill/opacity/
 * stroke, the old track would paint its authored style over the new content at
 * every internal time. The two poses keep their own contours (geometry
 * interpolation stays valid) but explicitly adopt the replacement paint, so the
 * replacement's real style is what formal evaluation shows. No track is deleted,
 * no target identity changes, and no new persistent field is introduced.
 */
export function rebindFlaShapeTweenForReplacedRegion(
  track: FlaShapeTweenTrack,
  authored: FlaEditableShapeRegion,
  replacedContent?: FlaEditableShapeRegion,
): FlaShapeTweenTrack | null {
  if (authored.regionRef !== track.target.regionRef) return null;
  if (
    replacedContent &&
    flaShapeTweenAuthoredRegionContentMatches(authored, replacedContent)
  ) {
    return null;
  }
  const contours = JSON.stringify(authored.contours);
  const sameGeometry =
    contours === JSON.stringify(track.from.contours) ||
    contours === JSON.stringify(track.to.contours);
  if (!sameGeometry) return null;
  return {
    ...track,
    from: withFlaShapeTweenPosePaint(track.from, authored),
    to: withFlaShapeTweenPosePaint(track.to, authored),
  };
}

/** Stable uniqueness key for a tween target (one tween per region). */
export function flaShapeTweenTargetKey(target: FlaShapeTweenTarget): string {
  return JSON.stringify([
    target.ownerKind,
    target.ownerSymbolDefId ?? '',
    target.nodeTrackId,
    target.regionRef,
  ]);
}

export function findFlaShapeTweenTrackForTarget(
  tracks: readonly FlaShapeTweenTrack[] | undefined,
  target: FlaShapeTweenTarget,
): FlaShapeTweenTrack | null {
  if (!tracks) return null;
  const key = flaShapeTweenTargetKey(target);
  return tracks.find((track) => flaShapeTweenTargetKey(track.target) === key) ?? null;
}

export function findFlaShapeTweenTrackById(
  tracks: readonly FlaShapeTweenTrack[] | undefined,
  tweenId: string,
): FlaShapeTweenTrack | null {
  return tracks?.find((track) => track.tweenId === tweenId) ?? null;
}

/** A consumable style sampled from one compatible track style pair. */
export interface FlaShapeTweenInterpolatedStyle {
  readonly fill: FlaEditableFill;
  readonly strokes: readonly FlaEditableStroke[];
}

/**
 * Why a style pair cannot be interpolated. Every code degrades to "keep the
 * owning region's authored paint" instead of fabricating a wrong style.
 */
export type FlaShapeTweenStyleFailureCode =
  | 'fill-rule-mismatch'
  | 'preserved-paint'
  | 'fill-kind-mismatch'
  | 'gradient-ref-mismatch'
  | 'fill-color-unsupported'
  | 'stroke-count-mismatch'
  | 'stroke-discrete-mismatch'
  | 'stroke-geometry-mismatch'
  | 'stroke-color-unsupported';

export type FlaShapeTweenStylePairCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: FlaShapeTweenStyleFailureCode };

function parseHexColorChannels(
  color: string | undefined,
): readonly [number, number, number] | null {
  if (!color) return null;
  const value = color.trim();
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/iu.exec(value);
  if (short) {
    return [
      Number.parseInt(`${short[1]}${short[1]}`, 16),
      Number.parseInt(`${short[2]}${short[2]}`, 16),
      Number.parseInt(`${short[3]}${short[3]}`, 16),
    ];
  }
  const full = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/iu.exec(value);
  if (!full) return null;
  return [
    Number.parseInt(full[1]!, 16),
    Number.parseInt(full[2]!, 16),
    Number.parseInt(full[3]!, 16),
  ];
}

function lerpStyleNumber(left: number, right: number, progress: number): number {
  return left + (right - left) * progress;
}

function mixHexColor(
  left: readonly [number, number, number],
  right: readonly [number, number, number],
  progress: number,
): string {
  const channels = left.map((value, index) =>
    Math.min(
      255,
      Math.max(0, Math.round(lerpStyleNumber(value, right[index]!, progress))),
    ),
  );
  return `#${channels.map((channel) => channel.toString(16).padStart(2, '0')).join('')}`;
}

function sameDiscreteStrokeAttributes(
  left: FlaEditableStroke,
  right: FlaEditableStroke,
): boolean {
  return (
    left.lineCap === right.lineCap &&
    left.lineJoin === right.lineJoin &&
    left.miterLimit === right.miterLimit &&
    left.closed === right.closed
  );
}

/**
 * Checks whether two authored poses may interpolate paint. Called when a pose is
 * edited so an unsupported pair is rejected before it is persisted; evaluation
 * still degrades gracefully for legacy or externally edited tracks.
 */
export function checkFlaShapeTweenStylePair(
  left: FlaEditableShapeRegion,
  right: FlaEditableShapeRegion,
): FlaShapeTweenStylePairCheck {
  const leftFill = left.fill;
  const rightFill = right.fill;
  if (leftFill.kind === 'preserved' || rightFill.kind === 'preserved') {
    return { ok: false, code: 'preserved-paint' };
  }
  if (leftFill.fillRule !== rightFill.fillRule) {
    return { ok: false, code: 'fill-rule-mismatch' };
  }
  if (leftFill.kind !== rightFill.kind) {
    return { ok: false, code: 'fill-kind-mismatch' };
  }
  if (leftFill.kind === 'solid') {
    if (!parseHexColorChannels(leftFill.color) || !parseHexColorChannels(rightFill.color)) {
      return { ok: false, code: 'fill-color-unsupported' };
    }
  } else if (
    leftFill.svgPaint !== rightFill.svgPaint ||
    leftFill.color !== rightFill.color
  ) {
    return { ok: false, code: 'gradient-ref-mismatch' };
  }
  if (left.strokes.length !== right.strokes.length) {
    return { ok: false, code: 'stroke-count-mismatch' };
  }
  for (let index = 0; index < left.strokes.length; index += 1) {
    const leftStroke = left.strokes[index]!;
    const rightStroke = right.strokes[index]!;
    if (!sameDiscreteStrokeAttributes(leftStroke, rightStroke)) {
      return { ok: false, code: 'stroke-discrete-mismatch' };
    }
    if (JSON.stringify(leftStroke.commands) !== JSON.stringify(rightStroke.commands)) {
      return { ok: false, code: 'stroke-geometry-mismatch' };
    }
    if (
      !parseHexColorChannels(leftStroke.color) ||
      !parseHexColorChannels(rightStroke.color)
    ) {
      return { ok: false, code: 'stroke-color-unsupported' };
    }
  }
  return { ok: true };
}

export function flaShapeTweenStylePairSupported(
  left: FlaEditableShapeRegion,
  right: FlaEditableShapeRegion,
): boolean {
  return checkFlaShapeTweenStylePair(left, right).ok;
}

function cloneFill(fill: FlaEditableFill): FlaEditableFill {
  return { ...fill };
}

function cloneStroke(stroke: FlaEditableStroke): FlaEditableStroke {
  return { ...stroke, commands: stroke.commands.map((command) => ({ ...command })) };
}

/**
 * Interpolates a compatible style pair at `progress` (already eased). The exact
 * endpoints return cloned authored styles so authored paint round-trips
 * byte-for-byte; incompatible paint returns null and the caller keeps the
 * owning region's style.
 */
export function interpolateFlaShapeTweenStyle(
  left: FlaEditableShapeRegion,
  right: FlaEditableShapeRegion,
  progress: number,
): FlaShapeTweenInterpolatedStyle | null {
  if (!Number.isFinite(progress)) return null;
  if (!checkFlaShapeTweenStylePair(left, right).ok) return null;
  if (progress <= 0) {
    return {
      fill: cloneFill(left.fill),
      strokes: left.strokes.map(cloneStroke),
    };
  }
  if (progress >= 1) {
    return {
      fill: cloneFill(right.fill),
      strokes: right.strokes.map(cloneStroke),
    };
  }
  const leftFill = left.fill;
  const rightFill = right.fill;
  const fill: FlaEditableFill =
    leftFill.kind === 'solid'
      ? {
          ...leftFill,
          // Identical authored strings stay byte-identical so legacy
          // identical-style tracks keep rendering exactly as before.
          color:
            leftFill.color === rightFill.color
              ? leftFill.color
              : mixHexColor(
                  parseHexColorChannels(leftFill.color)!,
                  parseHexColorChannels(rightFill.color)!,
                  progress,
                ),
          opacity: lerpStyleNumber(leftFill.opacity, rightFill.opacity, progress),
        }
      : {
          ...leftFill,
          opacity: lerpStyleNumber(leftFill.opacity, rightFill.opacity, progress),
        };
  const strokes = left.strokes.map((leftStroke, index): FlaEditableStroke => {
    const rightStroke = right.strokes[index]!;
    const leftChannels = parseHexColorChannels(leftStroke.color)!;
    const rightChannels = parseHexColorChannels(rightStroke.color)!;
    return {
      ...leftStroke,
      color:
        leftStroke.color === rightStroke.color
          ? leftStroke.color
          : mixHexColor(leftChannels, rightChannels, progress),
      opacity: lerpStyleNumber(leftStroke.opacity, rightStroke.opacity, progress),
      lineWidth: lerpStyleNumber(leftStroke.lineWidth, rightStroke.lineWidth, progress),
      commands: leftStroke.commands.map((command) => ({ ...command })),
    };
  });
  return { fill, strokes };
}

function easeShapeTweenProgress(
  rawProgress: number,
  easing: FlaShapeTweenEasing,
): number {
  if (easing === 'hold') return 0;
  if (easing === 'linear') return rawProgress;
  return rawProgress < 0.5
    ? 2 * rawProgress * rawProgress
    : 1 - Math.pow(-2 * rawProgress + 2, 2) / 2;
}

export type FlaShapeTweenPoseEdit = 'from' | 'to' | 'interpolated';

/**
 * Which authored pose a region edit at `internalTimeMs` belongs to. Direct
 * endpoint authoring is allowed exactly at / before the start (from pose) and
 * exactly at / after the end (to pose); edits inside the active range are
 * rejected by the caller so the tween cannot silently rewrite itself.
 */
export function resolveFlaShapeTweenPoseEdit(
  track: FlaShapeTweenTrack,
  internalTimeMs: number,
): FlaShapeTweenPoseEdit {
  if (!Number.isFinite(internalTimeMs)) return 'interpolated';
  if (internalTimeMs <= track.startTimeMs) return 'from';
  if (internalTimeMs >= track.endTimeMs) return 'to';
  return 'interpolated';
}

export interface FlaShapeTweenPreparedCacheEntry {
  readonly result: ShapeMorphPrepareResult;
  /** Hints array identity part of the cache key (#1458). */
  readonly hintsRef: readonly FlaShapeTweenHint[] | undefined;
}

const preparedPairCache = new WeakMap<object, FlaShapeTweenPreparedCacheEntry>();

/**
 * Cached normalization for one immutable track object. Project snapshots are
 * immutable, so the track instance is a stable cache key on every frame. The
 * authored hint array identity is part of the key, so editing a hint always
 * invalidates the prepared pair even if a caller reuses the track object.
 */
export function prepareFlaShapeTweenTrack(
  track: FlaShapeTweenTrack,
): ShapeMorphPrepareResult {
  const cached = preparedPairCache.get(track);
  if (cached && cached.hintsRef === track.hints) return cached.result;
  const result = prepareShapeMorphPair(
    { contours: track.from.contours },
    { contours: track.to.contours },
    {
      allowMultipleContours: true,
      ...(track.hints ? { hints: track.hints } : {}),
    },
  );
  preparedPairCache.set(track, { result, hintsRef: track.hints });
  return result;
}

/** Lists the author-pickable hint anchors of a tween pose, per contour. */
export function listFlaShapeTweenHintAnchors(
  region: FlaEditableShapeRegion,
): readonly (ShapeMorphContourAnchor & { readonly contourIndex: number })[] {
  const anchors: (ShapeMorphContourAnchor & { readonly contourIndex: number })[] = [];
  region.contours.forEach((contour, contourIndex) => {
    for (const anchor of listShapeMorphContourAnchors(contour)) {
      anchors.push({ ...anchor, contourIndex });
    }
  });
  return anchors;
}

/** Normalizes a hint location for storage / comparison (keeps schema shape). */
export function toFlaShapeTweenHintLocation(
  location: FlaShapeTweenHintLocation,
): FlaShapeTweenHintLocation {
  return {
    contourIndex: location.contourIndex,
    segmentIndex: location.segmentIndex,
    t: location.t,
  };
}

/** The same authored hint anchored at a different contour location. */
export function withFlaShapeTweenHintLocations(
  hint: FlaShapeTweenHint,
  update: {
    readonly from?: FlaShapeTweenHintLocation;
    readonly to?: FlaShapeTweenHintLocation;
  },
): FlaShapeTweenHint {
  return {
    hintId: hint.hintId,
    from: toFlaShapeTweenHintLocation(update.from ?? hint.from),
    to: toFlaShapeTweenHintLocation(update.to ?? hint.to),
  };
}

/** Replaces the hint set of one track (drops the field when it becomes empty). */
export function withFlaShapeTweenHints(
  track: FlaShapeTweenTrack,
  hints: readonly FlaShapeTweenHint[],
): FlaShapeTweenTrack {
  if (hints.length === 0) {
    const { hints: _removed, ...rest } = track;
    void _removed;
    return rest;
  }
  return { ...track, hints: hints.map((hint) => ({ ...hint })) };
}

/** Keep usable hint correspondences when an author changes a pose. Never flag unaffected hints. */
export function retainValidFlaShapeTweenHints(track: FlaShapeTweenTrack): FlaShapeTweenTrack {
  if (!track.hints?.length || prepareFlaShapeTweenTrack(track).ok) return track;
  const accepted: FlaShapeTweenHint[] = [], removed: string[] = [];
  if (!prepareFlaShapeTweenTrack(withFlaShapeTweenHints(track, [])).ok) return track;
  for (const hint of track.hints) {
    if (prepareFlaShapeTweenTrack(withFlaShapeTweenHints(track, [...accepted, hint])).ok) accepted.push(hint);
    else removed.push(hint.hintId);
  }
  return { ...withFlaShapeTweenHints(track, accepted), invalidatedHintIds: removed };
}

type TrajectoryPoint = { x: number; y: number };
const blendPoint = (a: TrajectoryPoint, b: TrajectoryPoint, t: number): TrajectoryPoint =>
  ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
const centre = (region: FlaEditableShapeRegion): TrajectoryPoint =>
  ({ x: region.bounds.x + region.bounds.width / 2, y: region.bounds.y + region.bounds.height / 2 });

export function resolveFlaShapeTweenTrajectoryGuide(track: FlaShapeTweenTrack) {
  const start = centre(track.from), end = centre(track.to);
  const baseFirst = blendPoint(start, end, 1 / 3), baseSecond = blendPoint(start, end, 2 / 3);
  const offset = (base: TrajectoryPoint, by?: TrajectoryPoint) => ({ x: base.x + (by?.x ?? 0), y: base.y + (by?.y ?? 0) });
  return { start, end, baseFirst, baseSecond, first: offset(baseFirst, track.trajectory?.first), second: offset(baseSecond, track.trajectory?.second) };
}

function moveTrajectoryCommand(command: FlaVectorPathCommand, dx: number, dy: number): FlaVectorPathCommand {
  if (command.type === 'Z') return command;
  const { x, y } = command;
  if (command.type === 'C') return { ...command, x: x + dx, y: y + dy,
    c1x: command.c1x + dx, c1y: command.c1y + dy, c2x: command.c2x + dx, c2y: command.c2y + dy };
  if (command.type === 'Q') return { ...command, x: x + dx, y: y + dy, cx: command.cx + dx, cy: command.cy + dy };
  return { ...command, x: x + dx, y: y + dy };
}

/** Stable, deterministic hint id derived from the authored correspondence. */
export function stableFlaShapeTweenHintId(
  hint: Pick<FlaShapeTweenHint, 'from' | 'to'>,
  isTaken: (hintId: string) => boolean,
): string {
  const text = JSON.stringify([
    hint.from.contourIndex,
    hint.from.segmentIndex,
    hint.from.t,
    hint.to.contourIndex,
    hint.to.segmentIndex,
    hint.to.t,
  ]);
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193);
  }
  const base = `shape-hint-${(hash >>> 0).toString(16).padStart(8, '0')}`;
  let candidate = base;
  for (let suffix = 2; isTaken(candidate); suffix += 1) {
    candidate = `${base}-${suffix}`;
  }
  return candidate;
}

export type FlaShapeTweenEvaluation =
  | {
      readonly ok: true;
      readonly progress: number;
      readonly contours: readonly FlaVectorContour[];
      /**
       * Interpolated paint for a compatible style pair, or null when the pair is
       * not interpolable (the caller keeps the owning region's paint).
       */
      readonly style: FlaShapeTweenInterpolatedStyle | null;
    }
  | {
      readonly ok: false;
      readonly code: ShapeMorphFailureCode | 'invalid-time';
      readonly message: string;
    };

/**
 * Evaluates a tween track at an internal Graphic time. Endpoints return the
 * authored pose contours exactly; intermediate frames interpolate the cached
 * normalized pair. A compatible style pair is sampled with the same eased
 * progress; an incompatible pair degrades to `style: null`. Incompatible
 * geometry degrades with a typed failure so the caller can keep the authored
 * region instead of rendering garbage.
 */
export function evaluateFlaShapeTweenTrack(
  track: FlaShapeTweenTrack,
  internalTimeMs: number,
): FlaShapeTweenEvaluation {
  if (!Number.isFinite(internalTimeMs)) {
    return { ok: false, code: 'invalid-time', message: 'Internal time is not finite.' };
  }
  if (internalTimeMs <= track.startTimeMs) {
    return {
      ok: true,
      progress: 0,
      contours: track.from.contours,
      style: interpolateFlaShapeTweenStyle(track.from, track.to, 0),
    };
  }
  if (internalTimeMs >= track.endTimeMs) {
    return {
      ok: true,
      progress: 1,
      contours: track.to.contours,
      style: interpolateFlaShapeTweenStyle(track.from, track.to, 1),
    };
  }
  const prepared = prepareFlaShapeTweenTrack(track);
  if (!prepared.ok) return prepared;
  const span = track.endTimeMs - track.startTimeMs;
  const rawProgress = span > 0 ? (internalTimeMs - track.startTimeMs) / span : 1;
  const progress = easeShapeTweenProgress(rawProgress, track.easing);
  const interpolated = interpolateShapeMorphPair(prepared.pair, progress);
  if (!interpolated) {
    return { ok: false, code: 'non-finite', message: 'Shape tween interpolation failed.' };
  }
  const style = interpolateFlaShapeTweenStyle(track.from, track.to, progress);
  if (!track.trajectory) return { ok: true, progress, contours: interpolated.contours, style };
  const t = progress, inverse = 1 - t;
  const first = 3 * inverse * inverse * t, second = 3 * inverse * t * t;
  const dx = first * track.trajectory.first.x + second * track.trajectory.second.x;
  const dy = first * track.trajectory.first.y + second * track.trajectory.second.y;
  const offset = (commands: FlaVectorPathCommand[]) => commands.map(command => moveTrajectoryCommand(command, dx, dy));
  return { ok: true, progress, contours: interpolated.contours.map(contour => ({ ...contour, commands: offset(contour.commands) })),
    style: style ? { ...style, strokes: style.strokes.map(stroke => ({ ...stroke, commands: offset(stroke.commands) })) } : null };
}

/** Rebuilds a tween region's geometry while keeping the rendered style/bounds owned by the caller. */
export function withFlaShapeTweenContours(
  region: FlaEditableShapeRegion,
  contours: readonly FlaVectorContour[],
): FlaEditableShapeRegion {
  const nextContours = contours.map((contour) => ({
    closed: contour.closed,
    commands: contour.commands.map((command) => ({ ...command })),
  }));
  return {
    ...region,
    contours: nextContours,
    bounds: computeFlaShapeRegionBounds({ contours: nextContours, strokes: region.strokes }),
  };
}

/**
 * Applies one evaluated tween to a region: geometry plus, when available, the
 * interpolated paint, and recomputes bounds from both. Callers that must
 * preserve an explicit instance paint pass `style: null`.
 */
export function withFlaShapeTweenEvaluation(
  region: FlaEditableShapeRegion,
  evaluation: Pick<FlaShapeTweenEvaluation & { readonly ok: true }, 'contours' | 'style'>,
): FlaEditableShapeRegion {
  const nextContours = evaluation.contours.map((contour) => ({
    closed: contour.closed,
    commands: contour.commands.map((command) => ({ ...command })),
  }));
  const nextStrokes = evaluation.style
    ? evaluation.style.strokes.map((stroke) => ({
        ...stroke,
        commands: stroke.commands.map((command) => ({ ...command })),
      }))
    : region.strokes;
  return {
    ...region,
    contours: nextContours,
    ...(evaluation.style ? { fill: { ...evaluation.style.fill } } : {}),
    strokes: nextStrokes,
    bounds: computeFlaShapeRegionBounds({ contours: nextContours, strokes: nextStrokes }),
  };
}

/** Adds / replaces one tween track on a Structure (additive optional field). */
export function withFlaShapeTweenTrack(
  structure: FlaGraphicStructure,
  nextTrack: FlaShapeTweenTrack,
): FlaGraphicStructure {
  const existing = structure.shapeTweenTracks ?? [];
  const targetKey = flaShapeTweenTargetKey(nextTrack.target);
  const index = existing.findIndex(
    (track) =>
      track.tweenId === nextTrack.tweenId ||
      flaShapeTweenTargetKey(track.target) === targetKey,
  );
  const tracks = [...existing];
  if (index >= 0) tracks[index] = nextTrack;
  else tracks.push(nextTrack);
  return { ...structure, shapeTweenTracks: tracks };
}

/** Removes one tween track by id, dropping the optional field when empty. */
export function withoutFlaShapeTweenTrack(
  structure: FlaGraphicStructure,
  tweenId: string,
): FlaGraphicStructure {
  const existing = structure.shapeTweenTracks ?? [];
  const tracks = existing.filter((track) => track.tweenId !== tweenId);
  if (tracks.length === existing.length) return structure;
  if (tracks.length === 0) {
    const { shapeTweenTracks: _removed, ...rest } = structure;
    void _removed;
    return rest;
  }
  return { ...structure, shapeTweenTracks: tracks };
}
