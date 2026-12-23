import { z } from 'zod';
import { ExportVideoOptionsSchema } from '../../shared/export-output-profile';
import { IdSchema } from './common';
import { PropFlightEditorialCutSchema } from './propHandoff';

const frame = z.int().nonnegative().max(100_000);
const contact = z.strictObject({ layerId: IdSchema, markId: IdSchema });
export const PropReboundInputSchema = z.strictObject({
  shotId: IdSchema,
  outputFps: ExportVideoOptionsSchema.shape.fps.optional(),
  layerId: IdSchema,
  startFrame: frame,
  releaseDelayFrames: z.int().min(0).max(288),
  landingFrame: frame,
  table: contact.optional(),
  plate: contact,
  reaction: z.enum(['graze', 'block', 'impact', 'rebound', 'pass-through']),
  weight: z.number().min(0).max(1),
  elasticity: z.number().min(0).max(1),
  friction: z.number().min(0).max(1),
  holdFrames: z.int().min(0).max(48),
  reactionDelayFrames: z.int().min(0).max(48).optional(),
  lockedContactFrame: frame.optional(),
  keepHold: z.boolean().optional(),
  replaceInside: z.boolean().optional(),
  intentionalMiss: z.strictObject({
    receiverLayerId: IdSchema, handId: IdSchema, gripMarkId: IdSchema, passFrame: frame,
    clearancePx: z.number().min(1).max(256), maxApproachPx: z.number().min(1).max(256),
    releaseFromActorId: IdSchema.optional(),
    liftPx: z.number().min(0).max(8192).optional(),
    speedMode: z.enum(['constant', 'ease-in-out']).optional(),
    editorialCut: PropFlightEditorialCutSchema.optional(),
  }).refine(row => row.clearancePx < row.maxApproachPx, '漏接最小间距必须小于接近上限。').optional(),
});

export type PropReboundInput = z.infer<typeof PropReboundInputSchema>;
