import { z } from 'zod';
import { NameSchema } from './common';

const point = z.strictObject({ x: z.number().finite(), y: z.number().finite() });
const shoe = z.strictObject({ ankle: point.optional(), heel: point.optional(), forefoot: point.optional() });
export const ReferenceShoeAnchorsSchema = z.strictObject({ left: shoe.optional(), right: shoe.optional() });
export const MAX_REFERENCE_FOOT_ANCHORS = 24;
export const ReferenceFootAnchorSchema = z.strictObject({ frame: z.number().int().nonnegative().safe(),
  side: z.enum(['left', 'right']), points: shoe.refine(value => Boolean(value.ankle || value.heel || value.forefoot)) });
export type ReferenceFootAnchor = z.infer<typeof ReferenceFootAnchorSchema>;
export type ReferenceShoeAnchors = z.infer<typeof ReferenceShoeAnchorsSchema>;
const trackedFoot = z.strictObject({
  shoeEvidence: z.enum(['manual-track', 'silhouette']).optional(),
  ankle: point, confidence: z.number().min(0).max(1), heel: point.optional(), forefoot: point.optional(),
});
const frame = z.strictObject({
  frame: z.number().int().nonnegative().safe(),
  cut: z.boolean().optional(),
  // Pairs straddle the previous and current frame, and must exclude the actor.
  background: z.array(z.strictObject({ before: point, after: point })).max(32).optional(),
  feet: z.strictObject({ left: trackedFoot.optional(), right: trackedFoot.optional() }),
});
export const FootContactObservationSchema = z.strictObject({
  version: NameSchema, fps: z.number().positive().finite(),
  width: z.number().positive().finite(), height: z.number().positive().finite(),
  frames: z.array(frame).min(1).max(300),
});
export type FootContactObservation = z.infer<typeof FootContactObservationSchema>;
