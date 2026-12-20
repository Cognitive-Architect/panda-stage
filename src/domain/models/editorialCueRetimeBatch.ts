import { z } from 'zod';
import { EffectRetimeAudioPolicySchema } from './effectCue';

const frame = z.number().int().nonnegative().safe();
export const EditorialCueRetimeBatchSchema = z.strictObject({
  sequenceId: z.uuid(),
  steps: z.array(z.strictObject({ occurrenceId: z.uuid(), cueId: z.uuid(),
    deltaFrames: z.number().int().min(-240).max(240).refine(value => value !== 0),
    audioPolicy: EffectRetimeAudioPolicySchema.optional(),
  })).min(2).max(4).refine(steps =>
    new Set(steps.map(row => row.occurrenceId + ':' + row.cueId)).size === steps.length, '同一出镜的接点只能指定一次。'),
  protectedFrames: z.array(z.strictObject({ startFrame: frame, endFrame: frame,
    reason: z.enum(['approved-cut', 'original-voice', 'support', 'manual-edit']),
  }).refine(range => range.endFrame > range.startFrame)).max(24).optional(),
});
export type EditorialCueRetimeBatch = z.infer<typeof EditorialCueRetimeBatchSchema>;
