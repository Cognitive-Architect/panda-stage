import { AudioGainEnvelopeSchema } from '../domain/models/editorialAudioMix';
import { z } from 'zod';

const AudioClipIdSchema = z.uuid();
const AudioAssetIdSchema = z.uuid();
const AudioRoleSchema = z.enum(['dialogue', 'bgm', 'sfx']);
const AudioPathSchema = z.string().trim().min(1).max(32_767);
const MillisecondsSchema = z.number().int().nonnegative().safe();
const GainSchema = z.number().finite().min(0).max(2);

export const ExportAudioClipInputSchema = z
  .object({
    clipId: AudioClipIdSchema,
    assetId: AudioAssetIdSchema,
    role: AudioRoleSchema,
    sourcePath: AudioPathSchema,
    startMs: MillisecondsSchema,
    endMs: MillisecondsSchema,
    offsetMs: MillisecondsSchema,
    volume: GainSchema,
    gainEnvelope: AudioGainEnvelopeSchema.optional(),
    playbackRate: z.number().finite().positive().optional(),
    preservePitch: z.boolean().optional(),
    reverse: z.literal(true).optional(),
    sourceEndMs: MillisecondsSchema.optional(),
  })
  .strict()
  .superRefine((clip, context) => {
    if (clip.sourceEndMs !== undefined && clip.sourceEndMs <= clip.offsetMs) context.addIssue({
      code: 'custom', message: 'Audio source range must be positive.', path: ['sourceEndMs'],
    });
    if (clip.endMs < clip.startMs) {
      context.addIssue({
        code: 'custom',
        message: 'Audio clip endMs must not be before startMs.',
        path: ['endMs'],
      });
    }
  });

export const ExportAudioMixPlanClipSchema = z
  .object({
    clipId: AudioClipIdSchema,
    assetId: AudioAssetIdSchema,
    role: AudioRoleSchema,
    sourcePath: AudioPathSchema,
    startMs: MillisecondsSchema,
    endMs: MillisecondsSchema,
    sourceOffsetMs: MillisecondsSchema,
    volume: GainSchema,
    gainEnvelope: AudioGainEnvelopeSchema.optional(),
    playbackRate: z.number().finite().positive().optional(),
    preservePitch: z.boolean().optional(),
    reverse: z.literal(true).optional(),
    sourceEndMs: MillisecondsSchema.optional(),
  })
  .strict()
  .superRefine((clip, context) => {
    if (clip.sourceEndMs !== undefined && clip.sourceEndMs <= clip.sourceOffsetMs) context.addIssue({
      code: 'custom', message: 'Audio source range must be positive.', path: ['sourceEndMs'],
    });
    if (clip.endMs <= clip.startMs) {
      context.addIssue({
        code: 'custom',
        message: 'Audio mix plan clips must have a positive duration.',
        path: ['endMs'],
      });
    }
  });

export const ExportAudioMixPlanSchema = z
  .object({
    durationMs: MillisecondsSchema.positive(),
    clips: z.array(ExportAudioMixPlanClipSchema),
    preserveSilentTail: z.boolean().optional(),
  })
  .strict()
  .superRefine((plan, context) => {
    plan.clips.forEach((clip, index) => {
      if (clip.endMs > plan.durationMs) {
        context.addIssue({
          code: 'custom',
          message: 'Audio mix plan clips must end within the export range.',
          path: ['clips', index, 'endMs'],
        });
      }
    });
  });

export type ExportAudioClipInput = z.infer<typeof ExportAudioClipInputSchema>;
export type ExportAudioMixPlan = z.infer<typeof ExportAudioMixPlanSchema>;
