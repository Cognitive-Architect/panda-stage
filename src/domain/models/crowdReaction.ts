import { z } from 'zod';

const Frame = z.int().min(0).max(86_400);
const words = z.string().trim().max(256);
const CastPlan = z.strictObject({
  brief: words,
  profiles: z.array(z.strictObject({
    characterId: z.uuid(), style: words, look: words, actionId: z.uuid().optional(), propAssetId: z.uuid().optional(),
    attachmentLayerIds: z.array(z.uuid()).max(32).optional(),
  })).min(1).max(128),
  seats: z.array(z.strictObject({ x: z.number(), y: z.number(), scale: z.number().min(.1).max(10),
    near: z.boolean(), role: words.optional(), characterId: z.uuid().optional() })).min(1).max(64),
});
export const CrowdPilotSchema = CastPlan.extend({
  members: z.array(z.strictObject({ id: z.uuid(), seat: z.int().nonnegative(), profile: z.int().nonnegative() })),
  pinned: z.array(z.uuid()),
});
const CastEdit = CastPlan.extend({ kind: z.literal('cast'), frame: Frame, controllerId: z.uuid().optional(),
  pinned: z.array(z.uuid()).optional(), shuffle: z.boolean().optional() });
export type CrowdCastEdit = z.infer<typeof CastEdit>;
export type CrowdPilot = z.infer<typeof CrowdPilotSchema>;
const Bounds = z.strictObject({ x: z.number().nonnegative(), y: z.number().nonnegative(),
  width: z.number().positive(), height: z.number().positive() });
const GuestEdit = z.strictObject({
  kind: z.literal('guest'), layerId: z.uuid(), frame: Frame, controllerId: z.uuid().optional(),
  parts: z.array(z.strictObject({ partId: z.uuid(), assetId: z.uuid(),
    fit: z.strictObject({ before: Bounds, after: Bounds }).optional() })).optional(),
  line: z.strictObject({ text: z.string().trim().min(1), startMs: z.int().nonnegative(), endMs: z.int().positive(),
    audioAssetId: z.uuid().optional() }).optional(),
  mouth: z.strictObject({ poseId: z.uuid(), startMs: z.int().nonnegative(), endMs: z.int().positive() }).optional(),
  expressionId: z.uuid().optional(), actionEventId: z.uuid().optional(), registerAs: z.string().trim().min(1).max(100).optional(),
});
export type CrowdGuestEdit = z.infer<typeof GuestEdit>;
export const CrowdLaneSchema = z.strictObject({ left: z.number().min(0.05).max(0.95), right: z.number().min(0.05).max(0.95), ground: z.number().min(0.05).max(0.95),
  protectedLayerIds: z.array(z.uuid()).max(32).default([]) }).refine(row => row.left <= row.right, '左侧站位不得超过右侧。');
export const CrowdReactionEditSchema = z.discriminatedUnion('kind', [
  CastEdit,
  GuestEdit,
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
