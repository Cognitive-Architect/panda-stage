import { z } from 'zod';
import { IdSchema } from './common';

const frame = z.int().min(0).max(1_000_000);
const track = { layerId: IdSchema, trackIndex: z.int().min(0) };
const range = { fromFrame: frame, untilFrame: frame };
export const MotionJoinSchema = z.strictObject({
  ...track, atFrame: frame, frames: z.int().min(2).max(96),
  /** Choose the incoming segment's Part tracks followed by its Bone tracks. */
  actionEventId: IdSchema.optional(),
  style: z.enum(['natural', 'original', 'exaggerated', 'cut']),
  advance: z.int().min(1).max(96).optional(),
  intent: z.enum(['cut', 'freeze', 'air', 'distort', 'skip', 'story']).optional(),
  /** Explicitly offered time only. No time is inferred from missing sound. */
  space: z.array(z.strictObject({ ...range, kind: z.enum(['pause', 'free', 'adjacent', 'trim']) })).max(64),
  protectedFrames: z.array(frame).max(256).optional(),
  donor: z.strictObject({ ...track, ...range, shotId: IdSchema }).optional(),
});
export type MotionJoinInput = z.infer<typeof MotionJoinSchema>;
