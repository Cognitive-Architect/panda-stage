import { z } from 'zod';
import {
  FiniteNumberSchema,
  IdSchema,
  MillisecondsSchema,
  NameSchema,
} from './common';

export const AudioClipRoleSchema = z.enum(['dialogue', 'bgm', 'sfx']);

export const AudioClipSchema = z
  .object({
    id: IdSchema,
    name: NameSchema,
    assetId: IdSchema,
    startMs: MillisecondsSchema,
    endMs: MillisecondsSchema,
    offsetMs: MillisecondsSchema.default(0),
    volume: FiniteNumberSchema.min(0).max(2).default(1),
    muted: z.literal(true).optional(),
    role: AudioClipRoleSchema,
    /** Non-destructive post-playback speed factor preserving the original recording asset (#2709). */
    playbackRate: FiniteNumberSchema.min(0.25).max(4).optional(),
    /** Use pitch-preserving time-stretch (atempo) when playbackRate !== 1 (#2709). */
    preservePitch: z.boolean().optional(),
    /** Opt-out of automatic <=5% speedup on this clip (#2709). */
    autoSpeedupDisabled: z.boolean().optional(),
    syncPointSourceMs: MillisecondsSchema.optional(),
    missingSoundEvent: z.strictObject({
      driverId: IdSchema, lastDriverMs: MillisecondsSchema,
      offsetMs: z.int(), fixed: z.boolean(),
    }).optional(),
  })
  .strict()
  .superRefine((clip, context) => {
    if (clip.endMs < clip.startMs) {
      context.addIssue({
        code: 'custom',
        message: 'Audio clip endMs must be greater than or equal to startMs.',
        path: ['endMs'],
      });
    }
  });

export type AudioClip = z.infer<typeof AudioClipSchema>;
