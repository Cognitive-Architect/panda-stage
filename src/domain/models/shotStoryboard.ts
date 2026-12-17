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
