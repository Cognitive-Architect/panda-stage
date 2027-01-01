import { z } from 'zod';

const delta = z.strictObject({
  offsetX: z.number().finite(), offsetY: z.number().finite(), scaleMultiplier: z.number().positive(),
});

export const ActorFaceCalibrationProfileSchema = z.strictObject({
  version: z.literal(1),
  sourceFingerprint: z.string().min(1).max(128).optional(),
  base: delta.optional(),
  poseOverrides: z.record(z.string().min(1).max(128), delta).optional(),
});

export type ActorFaceCalibrationProfile = z.infer<typeof ActorFaceCalibrationProfileSchema>;
export type FaceCalibrationDelta = z.infer<typeof delta>;
