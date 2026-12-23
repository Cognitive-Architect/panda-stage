import { z } from 'zod';

/** Portable method deliberately excludes actor IDs, actions, source poses and media. */
export const RehearsalFollowMethodSchema = z.strictObject({
  version: z.literal(1), kind: z.literal('three-view-foot-follow'),
  widthRatio: z.number().positive().max(1), heightRatio: z.number().positive().max(1),
});
export type RehearsalFollowMethod = z.infer<typeof RehearsalFollowMethodSchema>;

const entry = z.strictObject({
  id: z.uuid(), method: RehearsalFollowMethodSchema,
  condition: z.string().trim().min(1).max(200),
  occludedAdvice: z.string().trim().min(1).max(200).optional(),
});
export const FollowMethodLibrarySchema = z.strictObject({
  ownerProjectId: z.uuid(),
  proposal: entry.extend({ trialApproved: z.boolean() }).optional(),
  active: entry.optional(), previous: entry.optional(), paused: entry.optional(),
});
export const FollowMethodActionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('list') }),
  z.strictObject({ kind: z.literal('propose'), method: RehearsalFollowMethodSchema,
    condition: entry.shape.condition, occludedAdvice: entry.shape.occludedAdvice }),
  z.strictObject({ kind: z.literal('approve-trial'), proposalId: z.uuid() }),
  z.strictObject({ kind: z.literal('activate'), proposalId: z.uuid() }),
  z.strictObject({ kind: z.literal('discard'), proposalId: z.uuid() }),
  z.strictObject({ kind: z.literal('disable'), activeId: z.uuid() }),
  z.strictObject({ kind: z.literal('restore'), previousId: z.uuid() }),
  z.strictObject({ kind: z.literal('resume'), pausedId: z.uuid() }),
]);
export type FollowMethodAction = z.infer<typeof FollowMethodActionSchema>;
