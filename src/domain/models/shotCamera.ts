import { z } from 'zod';
import { AnimationCurveSchema, AnimationInterpolationSchema, AnimationKeySchema } from './animationKeys';
import { FiniteNumberSchema, IdSchema } from './common';

export const ManualCameraPoseSchema = z.object({
  centerX: FiniteNumberSchema,
  centerY: FiniteNumberSchema,
  zoom: FiniteNumberSchema.positive(),
  rotationDeg: FiniteNumberSchema,
}).strict();

export const ShotCameraKeySchema = ManualCameraPoseSchema.extend({
  timeMs: AnimationKeySchema.shape.timeMs,
  dialogueAnchorId: IdSchema.optional(),
  interpolationToNext: AnimationInterpolationSchema,
  curveToNext: AnimationCurveSchema.optional(),
});

export const ShotCameraOverrideSchema = z.object({
  id: IdSchema,
  startMs: AnimationKeySchema.shape.timeMs,
  endMs: FiniteNumberSchema.int().positive(),
  blendInMs: FiniteNumberSchema.int().nonnegative().default(250),
  blendOutMs: FiniteNumberSchema.int().nonnegative().default(250),
  easingIn: AnimationInterpolationSchema.optional(),
  easingOut: AnimationInterpolationSchema.optional(),
  curveIn: AnimationCurveSchema.optional(),
  curveOut: AnimationCurveSchema.optional(),
}).strict().superRefine((override, context) => {
  if (override.endMs <= override.startMs) {
    context.addIssue({
      code: 'custom',
      path: ['endMs'],
      message: 'Camera override endMs must be greater than startMs.',
    });
  }
});

export const ShotCameraAutoFramingSchema = z.object({
  zoom: FiniteNumberSchema.min(1).optional(),
  targetU: FiniteNumberSchema.min(0).max(1).optional(),
  targetV: FiniteNumberSchema.min(0).max(1).optional(),
}).strict();

export const ShotCameraModeSchema = z.enum(['static', 'speaker-focus', 'manual', 'hybrid']);
export const ShotCameraSchema = z.object({
  mode: ShotCameraModeSchema,
  keys: z.array(ShotCameraKeySchema),
  overrides: z.array(ShotCameraOverrideSchema).optional(),
  autoFraming: ShotCameraAutoFramingSchema.optional(),
  // Native hybrid take derived from a legacy Shot with no explicit camera.
  // Outside override windows, honour the caller's original auto-camera choice.
  inheritLegacyMode: z.literal(true).optional(),
}).strict();

export type ManualCameraPose = z.infer<typeof ManualCameraPoseSchema>;
export type ShotCameraMode = z.infer<typeof ShotCameraModeSchema>;
export type ShotCameraKey = z.infer<typeof ShotCameraKeySchema>;
export type ShotCameraOverride = z.infer<typeof ShotCameraOverrideSchema>;
export type ShotCameraAutoFraming = z.infer<typeof ShotCameraAutoFramingSchema>;
