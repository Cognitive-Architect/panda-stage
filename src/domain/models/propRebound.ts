import { z } from 'zod';
import { IdSchema } from './common';

const frame = z.int().nonnegative().max(100_000);
const contact = z.strictObject({ layerId: IdSchema, markId: IdSchema });
export const PropReboundInputSchema = z.strictObject({
  shotId: IdSchema,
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
});

export type PropReboundInput = z.infer<typeof PropReboundInputSchema>;
