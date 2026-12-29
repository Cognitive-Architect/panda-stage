import { z } from 'zod';
import { SupplementBriefSchema, SupplementCandidateSchema } from '../../shared/part-supplement-api';
import { CharacterSkinEventSchema } from './characterSkin';

// Local receipt for an adopted selection. No temporary file paths or PNGs.
export const SupplementPlacementSchema = z.strictObject({
  id: z.uuid(), shotId: z.uuid(), layerId: z.uuid(), characterId: z.uuid(),
  sources: z.array(z.strictObject({
    candidate: SupplementCandidateSchema, applied: SupplementBriefSchema,
    dx: z.int(), dy: z.int(), feather: z.int().nonnegative(),
  })).min(1).max(12),
  slots: z.array(z.strictObject({
    skinId: z.uuid(), partId: z.uuid(), assetId: z.uuid(), sha256: z.hash('sha256'),
  })),
  switches: z.array(z.strictObject({ before: CharacterSkinEventSchema.optional(), after: CharacterSkinEventSchema })),
  withdrawn: z.boolean().optional(),
});
export type SupplementPlacement = z.infer<typeof SupplementPlacementSchema>;
