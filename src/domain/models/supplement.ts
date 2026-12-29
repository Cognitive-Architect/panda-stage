import { z } from 'zod';
import { SupplementBriefSchema, SupplementCandidateSchema, SupplementPropPose } from '../../shared/part-supplement-api';
import { CharacterSkinEventSchema } from './characterSkin';
import { CharacterPartAttachmentEventSchema } from './character-performance-event';

const Switch = z.union([CharacterSkinEventSchema, CharacterPartAttachmentEventSchema]);

// Local receipt for an adopted selection. No temporary file paths or PNGs.
export const SupplementPlacementSchema = z.strictObject({
  id: z.uuid(), shotId: z.uuid(), layerId: z.uuid(), characterId: z.uuid(),
  sources: z.array(z.strictObject({
    candidate: SupplementCandidateSchema, applied: SupplementBriefSchema,
    dx: z.int(), dy: z.int(), feather: z.int().nonnegative(),
  })).min(1).max(12),
  slots: z.array(z.strictObject({
    // A calibrated occurrence is patched with a Part switch, without creating a skin.
    skinId: z.uuid().nullable(), partId: z.uuid(), assetId: z.uuid(), sha256: z.hash('sha256'),
  })),
  switches: z.array(z.strictObject({ before: Switch.optional(), after: Switch })),
  withdrawn: z.boolean().optional(),
});
export const SupplementArtworkSchema = z.strictObject({
  id:z.uuid(), shotId:z.uuid(), layerId:z.uuid(), assetId:z.uuid(), sha256:z.hash('sha256'),
  candidate:SupplementCandidateSchema, applied:SupplementBriefSchema, pose:SupplementPropPose.optional(),
  dx:z.int(), dy:z.int(), feather:z.int().nonnegative(), visibilityEvents:z.array(z.uuid()),
  withdrawn:z.boolean().optional(),
});
export type SupplementArtwork = z.infer<typeof SupplementArtworkSchema>;
export type SupplementPlacement = z.infer<typeof SupplementPlacementSchema>;
