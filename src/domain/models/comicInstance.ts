import { z } from 'zod';
import { IdSchema, NameSchema } from './common';

const ids = z.array(IdSchema).max(128);
const ms = z.int().nonnegative();
export const ComicInstanceMemberSchema = z.strictObject({
  stepId: IdSchema, label: NameSchema, kind: NameSchema, timeMs: ms,
  eventIds: ids, audioClipIds: ids, dialogueIds: ids, layerIds: ids,
  boundDialogueId: IdSchema.optional(), cueId: IdSchema.optional(),
  controllerRefs: z.array(z.strictObject({ layerId: IdSchema, id: IdSchema })).max(12),
  gazeRefs: z.array(z.strictObject({ layerId: IdSchema, id: IdSchema })).max(8),
  parentKeys: z.array(z.strictObject({ layerId: IdSchema, timeMs: ms })).max(128),
  cueOffsetMs: z.int().optional(), instanceOffsetMs: z.int().optional(),
  proof: z.hash('sha256').optional(), unverified: z.string().min(1).max(200).optional(),
}).refine(row => Boolean(row.proof) !== Boolean(row.unverified));
export type ComicInstanceMember = z.infer<typeof ComicInstanceMemberSchema>;
export const ComicInstanceSchema = z.strictObject({
  shotId: IdSchema, sourceShotId: IdSchema, recipeId: IdSchema,
  members: z.array(ComicInstanceMemberSchema).min(1).max(48),
}).refine(row => new Set(row.members.map(member => member.stepId)).size === row.members.length);
export type ComicInstance = z.infer<typeof ComicInstanceSchema>;

export const ComicInstanceEditSchema = z.strictObject({
  shotId: IdSchema, instanceId: IdSchema, stepId: IdSchema,
  operation: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('pause'), deltaFrames: z.int().min(-1440).max(1440) }),
    z.strictObject({ kind: z.literal('strength'), value: z.number().finite().min(0).max(2) }),
    z.strictObject({ kind: z.literal('duration'), frames: z.int().min(1).max(1440) }),
  ]),
});
export type ComicInstanceEdit = z.infer<typeof ComicInstanceEditSchema>;
