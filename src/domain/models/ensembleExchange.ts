import { z } from 'zod';
import { IdSchema } from './common';
import { PropHandoffSchema } from './propHandoff';

const Frame = z.int().min(0).max(100_000);
const PointRef = z.strictObject({ layerId: IdSchema, markId: IdSchema });
const GripTiming = z.strictObject({ graspFrame: Frame, releaseFrame: Frame });
export const EnsembleExchangeSchema = z.strictObject({
  first: GripTiming, second: GripTiming, leadSwitchFrame: Frame.optional(),
  sourceContactFrame: Frame, landingFrame: Frame, pauseFrame: Frame, pauseFrames: z.int().min(1).max(24),
  cutFrame: Frame.optional(),
  soundFrames: z.int().min(1).max(48), reactionFrames: z.int().min(1).max(48),
});
export type EnsembleExchange = z.infer<typeof EnsembleExchangeSchema>;

export const EnsembleExchangeCaptureSchema = z.strictObject({
  first: PropHandoffSchema.shape.first, second: PropHandoffSchema.shape.second, propId: IdSchema,
  table: PointRef, plate: PointRef, effectCueId: IdSchema,
  landingFrame: Frame, pauseFrame: Frame, pauseFrames: z.int().min(1).max(24), cutFrame: Frame.optional(),
});
export type EnsembleExchangeCapture = z.infer<typeof EnsembleExchangeCaptureSchema>;

const DestinationGrip = z.strictObject({ handId: IdSchema, markId: IdSchema });
export const EnsembleExchangeRunSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('full'), first: DestinationGrip, second: DestinationGrip,
    table: PointRef, plate: PointRef, soundId: IdSchema, reactionLayerId: IdSchema,
    delayFirstFrames: z.int().min(0).max(24).default(0), depthMode: PropHandoffSchema.shape.depthMode }),
  z.strictObject({ kind: z.literal('timing'), cut: z.boolean(), pause: z.boolean() }),
]);
export type EnsembleExchangeRun = z.input<typeof EnsembleExchangeRunSchema>;
