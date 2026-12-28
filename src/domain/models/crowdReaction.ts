import { z } from 'zod';

const Frame = z.int().min(0).max(86_400);
export const CrowdLaneSchema = z.strictObject({ left: z.number().min(0.05).max(0.95), right: z.number().min(0.05).max(0.95), ground: z.number().min(0.05).max(0.95),
  protectedLayerIds: z.array(z.uuid()).max(32).default([]) }).refine(row => row.left <= row.right, '左侧站位不得超过右侧。');
export const CrowdReactionEditSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('arrange'), members: z.array(z.strictObject({ layerId: z.uuid(), actionId: z.uuid().nullable(),
    excluded: z.boolean().optional(), directionSign: z.union([z.literal(1), z.literal(-1)]).optional(), delayFrames: Frame.optional(), amplitudeScale: z.number().min(0).max(5).optional() })).min(2).max(64),
    firstFrame: Frame, gapFrames: z.int().min(1).max(240), durationFrames: z.int().min(1).max(240), direction: z.enum(['left-right', 'right-left']),
    lane: CrowdLaneSchema.optional() }),
  z.strictObject({ kind: z.literal('reform'), controllerId: z.uuid(), frame: Frame, reverse: z.boolean(), lane: CrowdLaneSchema }),
  z.strictObject({ kind: z.literal('extract'), controllerId: z.uuid(), layerId: z.uuid(), frame: Frame }),
  z.strictObject({ kind: z.literal('sound'), clipId: z.uuid(), muted: z.boolean() }),
]);
export type CrowdReactionEdit = z.input<typeof CrowdReactionEditSchema>;
export type CrowdLane = z.output<typeof CrowdLaneSchema>;
