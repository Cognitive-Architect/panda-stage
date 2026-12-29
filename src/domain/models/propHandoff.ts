import { z } from 'zod';
import { ExportVideoOptionsSchema } from '../../shared/export-output-profile';
import { IdSchema } from './common';

const Frame = z.int().min(0).max(86_400);
export const PropFlightEditorialCutSchema = z.strictObject({ sequenceId: IdSchema, occurrenceId: IdSchema, frame: Frame });
const Grip = z.strictObject({ actorId: IdSchema, handId: IdSchema, markId: IdSchema, graspFrame: Frame, releaseFrame: Frame });
export const PropHandoffSchema = z.strictObject({
  propId: IdSchema,
  outputFps: ExportVideoOptionsSchema.shape.fps.optional(),
  first: Grip, second: Grip,
  leadSwitchFrame: Frame.optional(),
  flightEndFrame: Frame,
  releaseMode: z.literal('place').optional(),
  /** On release keep the prop at its authored contact on a receiver's Part. */
  supportPartId: IdSchema.optional(),
  releasePush: z.strictObject({ x: z.number().min(-100).max(100), y: z.number().min(-100).max(100) }).optional(),
  depthMode: z.enum(['preserve', 'inherit']).default('preserve'),
  editorialCut: PropFlightEditorialCutSchema.optional(),
  cut: z.strictObject({ shotId: IdSchema, propId: IdSchema, afterFrame: Frame, ownerId: IdSchema.nullable(), carry: z.literal(true).optional() }).optional(),
});
export type PropHandoff = z.input<typeof PropHandoffSchema>;

/** Explicit trial allowances. A seated actor never receives a root translation. */
export const HandoffReachSchema = z.strictObject({
  posture: z.enum(['seated', 'standing', 'unknown']),
  torsoPartId: IdSchema.optional(),
  maxLeanDeg: z.number().min(0).max(15).default(9),
  maxOfferPx: z.number().min(0).max(120).default(32),
});
export type HandoffReach = z.input<typeof HandoffReachSchema>;

export const PropHandoffTimingSchema = PropHandoffSchema.omit({ propId: true, outputFps: true, editorialCut: true, cut: true });

/** Confirm an existing native flight where a named hand and grip already meet. */
export const AuthoredPropCatchSchema = z.strictObject({
  propId: IdSchema, receiverId: IdSchema, handId: IdSchema, markId: IdSchema,
  frame: Frame.min(1), releaseFrame: Frame,
  /** Explicit authorisation for local X/Y repair, not a new physical solver. */
  holdRepair: z.strictObject({
    intent: z.literal('continuous-grip'),
    primarySwitch: z.strictObject({ receiverId: IdSchema, handId: IdSchema, markId: IdSchema, frame: Frame }).optional(),
    occludedFrames: z.array(Frame).max(24).optional(),
    intentionalSlipFrames: z.array(Frame).max(24).optional(),
    reviewedVisible: z.literal(true).optional(),
  }).optional(),
  flight: z.strictObject({
    startFrame: Frame, liftPx: z.number().min(0).max(8192),
    speedMode: z.enum(['constant', 'ease-in-out']).optional(),
    releaseFromActorId: IdSchema.optional(),
    editorialCut: PropFlightEditorialCutSchema.optional(),
    outputFps: ExportVideoOptionsSchema.shape.fps.optional(),
  }).optional(),
});
export type AuthoredPropCatch = z.infer<typeof AuthoredPropCatchSchema>;

/** Reversible evidence for a locally generated, not cross-cut catch. */
export const GeneratedPropCatchTimingSchema = AuthoredPropCatchSchema.omit({ propId: true, holdRepair: true }).extend({
  flight: AuthoredPropCatchSchema.shape.flight.unwrap().omit({ editorialCut: true }),
  launch: z.strictObject({ x: z.number().finite(), y: z.number().finite() }),
  propAssetId: IdSchema, gripPoint: z.strictObject({ x: z.number().finite(), y: z.number().finite() }),
});
