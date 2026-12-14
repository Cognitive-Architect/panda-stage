import { z } from 'zod';

// Kept independent of Graphic structure and evaluation to make either module safe to import first.
const FiniteNumberSchema = z.number().finite();

const FlaGraphicTransformEasingV1Schema = z.enum([
  'linear',
  'ease',
  'hold',
]);

export type FlaGraphicTransformEasing = z.infer<
  typeof FlaGraphicTransformEasingSchema
>;

const FlaGraphicDecomposedTransformV1Schema = z
  .object({
    tx: FiniteNumberSchema,
    ty: FiniteNumberSchema,
    rotationDeg: FiniteNumberSchema,
    scaleX: FiniteNumberSchema,
    scaleY: FiniteNumberSchema,
    /**
     * Additive E6 field: exact X-axis shear, in degrees. Absent means 0, which
     * keeps every pre-existing TRS key serialized byte-identically.
     *
     * Convention (see `composeAffineMatrix`):
     *   M = R(rotationDeg) * K(skewXDeg) * S(scaleX, scaleY)
     *   K = [[1, tan(skewXDeg)], [0, 1]]
     * so the off-diagonal shear entry of K * S is
     * `scaleY * tan(skewXDeg)`. `scaleY` carries the mirror sign and
     * `skewXDeg` is always in (-90, 90).
     */
    skewXDeg: FiniteNumberSchema.optional(),
  })
  .strict();

export type FlaGraphicDecomposedTransform = z.infer<
  typeof FlaGraphicDecomposedTransformSchema
>;

const FlaGraphicTransformKeyframeV1Schema = z
  .object({
    timeMs: z.number().int().nonnegative(),
    transform: FlaGraphicDecomposedTransformV1Schema,
    easing: FlaGraphicTransformEasingV1Schema.default('linear'),
  })
  .strict();

export type FlaGraphicTransformKeyframe = z.infer<
  typeof FlaGraphicTransformKeyframeSchema
>;

const FlaGraphicTransformTrackV1Schema = z
  .object({
    trackId: z.string().trim().min(1).max(1_024),
    keyframes: z.array(FlaGraphicTransformKeyframeV1Schema).min(1).max(2_000),
  })
  .strict()
  .superRefine((track, context) => {
    for (let index = 1; index < track.keyframes.length; index += 1) {
      const prev = track.keyframes[index - 1]!;
      const curr = track.keyframes[index]!;
      if (curr.timeMs <= prev.timeMs) {
        context.addIssue({
          code: 'custom',
          path: ['keyframes', index, 'timeMs'],
          message:
            curr.timeMs === prev.timeMs
              ? 'Keyframe times on a track must be unique.'
              : 'Keyframes on a track must be strictly sorted by timeMs.',
        });
      }
    }
  });

export type FlaGraphicTransformTrack = z.infer<
  typeof FlaGraphicTransformTrackSchema
>;

export const FlaGraphicInternalTimelineV1Schema = z
  .object({
    tracks: z.array(FlaGraphicTransformTrackV1Schema).max(1_000),
  })
  .strict()
  .superRefine((timeline, context) => {
    const seen = new Set<string>();
    timeline.tracks.forEach((track, index) => {
      if (seen.has(track.trackId)) {
        context.addIssue({
          code: 'custom',
          path: ['tracks', index, 'trackId'],
          message: 'Timeline trackIds must be unique.',
        });
      }
      seen.add(track.trackId);
    });
  });

export type FlaGraphicInternalTimeline = z.infer<
  typeof FlaGraphicInternalTimelineSchema
>;

export const FlaGraphicTransformEasingSchema = FlaGraphicTransformEasingV1Schema;
export const FlaGraphicDecomposedTransformSchema = FlaGraphicDecomposedTransformV1Schema;
export const FlaGraphicTransformKeyframeSchema = FlaGraphicTransformKeyframeV1Schema;
export const FlaGraphicTransformTrackSchema = FlaGraphicTransformTrackV1Schema;
export const FlaGraphicInternalTimelineSchema = FlaGraphicInternalTimelineV1Schema;
