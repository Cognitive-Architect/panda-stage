import { z } from 'zod';

export const ShotStoryboardSchema = z.strictObject({
  phase: z.enum(['rough', 'formal']).default('rough'),
  brief: z.string().max(6000).optional(),
  intent: z.string().max(1000).optional(),
  sketchAssetId: z.uuid().optional(),
  referenceAssetIds: z.array(z.uuid()).max(12).refine(ids => new Set(ids).size === ids.length).optional(),
  castPlan: z.string().max(2000).optional(),
  actionPlan: z.string().max(4000).optional(),
});
export type ShotStoryboard = z.infer<typeof ShotStoryboardSchema>;

// The director signs one decision against one or more reviewed compositions.
// A broad scope never implicitly includes newly created or unseen shots.
export const StoryboardExceptionSchema = z.strictObject({
  id: z.uuid(), issueCode: z.string().min(1).max(64), directorApproved: z.literal(true),
  reason: z.string().trim().min(1).max(256),
  scope: z.enum(['shot', 'character', 'series']).optional(), characterId: z.uuid().optional(), seriesId: z.uuid().optional(),
  targets: z.array(z.strictObject({ shotId: z.uuid(), inputFingerprint: z.hash('sha256') })).min(1).max(128)
    .refine(rows => new Set(rows.map(row => row.shotId)).size === rows.length),
}).refine(value => value.scope === 'character' ? !!value.characterId && !value.seriesId :
  value.scope === 'series' ? !!value.seriesId && !value.characterId :
    value.targets.length === 1 && !value.characterId && !value.seriesId);
export type StoryboardException = z.infer<typeof StoryboardExceptionSchema>;
