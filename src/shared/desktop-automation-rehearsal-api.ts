import { z } from 'zod';
import { ExportObservationRegionSchema, ObservationOutputSchema, ObservationSamplesSchema } from './desktop-frame-observation';

export const RehearsalSelectorSchema = z.union([z.strictObject({ field: z.string().min(1).max(100)
  .refine(field => !['__proto__', 'constructor', 'prototype'].includes(field)) }),
  z.strictObject({ id: z.string().min(1).max(100) }), z.strictObject({ track: z.string().min(1).max(240) }), z.strictObject({ timeMs: z.number().nonnegative() })]);
export const RehearsalChangeSchema = z.strictObject({
  path: z.array(RehearsalSelectorSchema).min(3).max(32),
  before: z.json().optional(),
  after: z.json().optional(),
  semantics: z.strictObject({ before: z.string().nullable(), after: z.string().nullable() }).optional(),
}).refine(change => {
  const [root, shot] = change.path;
  return root && 'field' in root && root.field === 'shots' && shot && 'id' in shot &&
    change.path.every((part, index) => {
      if (!('track' in part)) return true;
      const owner = change.path[index - 1];
      return owner && 'field' in owner && owner.field === 'tracks';
    });
}, 'The receipt must target an existing Shot.');
export const MAX_REHEARSAL_DRAFT_BYTES = 256 * 1024;
const RehearsalDraftIdSchema = z.uuid().transform(value => value.toLowerCase());
export const RehearsalDraftSchema = z.strictObject({
  version: z.literal(1), id: RehearsalDraftIdSchema, projectId: z.uuid(), projectSchemaVersion: z.number().int().positive(),
  source: z.strictObject({ candidateId: z.uuid(), candidateVersion: z.number().int().positive() }),
  goal: z.string().trim().min(1).max(240), label: z.string().trim().min(1).max(120),
  shotIds: z.array(z.uuid()).min(1).max(32).refine(ids => new Set(ids).size === ids.length),
  changes: z.array(RehearsalChangeSchema).min(1).max(512),
}).refine(draft => draft.changes.every(change => {
  const shot = change.path[1];
  return shot && 'id' in shot && draft.shotIds.includes(shot.id);
}), 'Draft changes must match the declared Shot scope.');
export type RehearsalDraft = z.infer<typeof RehearsalDraftSchema>;
const pick = z.strictObject({ candidateId: z.uuid(), paths: z.array(z.array(RehearsalSelectorSchema).min(1).max(32)).min(1).max(256) });
const scope = { session: z.strictObject({ sessionId: z.uuid(), projectId: z.uuid(), instanceId: z.number().int().nonnegative() }) };

const ObserveRehearsalActionSchema = z.strictObject({
  kind: z.literal('observe'), setId: z.uuid(), shotId: z.uuid(), jobId: z.uuid(), expectedRevision: z.int().nonnegative(),
  candidateIds: z.array(z.uuid()).min(1).max(5).refine(ids => new Set(ids).size === ids.length),
  samples: ObservationSamplesSchema, output: ObservationOutputSchema.optional(), region: ExportObservationRegionSchema.optional(),
  cameraMode: z.enum(['static', 'speaker-focus']).optional(),
});
export type ObserveRehearsalAction = z.infer<typeof ObserveRehearsalActionSchema>;

/** Renderer-to-Main only; never included in a socket job receipt. */
export const RehearsalObservationSourceSchema = z.strictObject({
  status: z.literal('observation-ready'), setId: z.uuid(), shotId: z.uuid(), revision: z.int().nonnegative(),
  variants: z.array(z.strictObject({
    id: z.uuid(), version: z.int().positive(), label: z.string().min(1).max(120), changes: z.array(RehearsalChangeSchema),
  })).min(1).max(5),
});
export type RehearsalObservationVariant = z.infer<typeof RehearsalObservationSourceSchema>['variants'][number];

export function makeDesktopRehearsalSchema<T extends z.ZodType>(operation: T) {
  const variant = z.strictObject({ label: z.string().trim().min(1).max(120), operations: z.array(operation).min(1).max(32) });
  return z.strictObject({ name: z.literal('rehearsal'), ...scope, action: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('start'), expectedRevision: z.number().int().nonnegative(),
      goal: z.string().trim().min(1).max(240), shotIds: z.array(z.uuid()).min(1).max(32), variants: z.array(variant).min(1).max(32) }),
    z.strictObject({ kind: z.literal('derive'), setId: z.uuid(), candidateId: z.uuid(), variant }),
    z.strictObject({ kind: z.literal('compare'), setId: z.uuid(), candidateIds: z.array(z.uuid()).min(1).max(32), includeValues: z.boolean().optional() }),
    ObserveRehearsalActionSchema,
    z.strictObject({ kind: z.literal('combine'), setId: z.uuid(), label: z.string().trim().min(1).max(120),
      picks: z.array(pick).min(1).max(32) }),
    z.strictObject({ kind: z.literal('preview'), setId: z.uuid(), candidateId: z.uuid(), shotId: z.uuid() }),
    z.strictObject({ kind: z.literal('confirm'), setId: z.uuid(), candidateId: z.uuid(), expectedRevision: z.number().int().nonnegative(), directorNote: z.string().trim().min(1).max(160).optional() }),
    z.strictObject({ kind: z.literal('extract-motion'), setId: z.uuid(), candidateId: z.uuid(),
      expectedRevision: z.number().int().nonnegative(), shotId: z.uuid(), layerId: z.uuid(),
      title: z.string().trim().min(1).max(120), startMs: z.number().int().nonnegative(), endMs: z.number().int().positive() }),
    z.strictObject({ kind: z.literal('retain'), setId: z.uuid(), candidateId: z.uuid(), draftId: RehearsalDraftIdSchema.optional(), expectedRevision: z.number().int().nonnegative() }),
    z.strictObject({ kind: z.literal('resume'), draftId: RehearsalDraftIdSchema, expectedRevision: z.number().int().nonnegative() }),
    z.strictObject({ kind: z.literal('discard-draft'), draftId: RehearsalDraftIdSchema, expectedRevision: z.number().int().nonnegative() }),
    z.strictObject({ kind: z.literal('release'), setId: z.uuid(), candidateId: z.uuid().optional() }),
  ]) });
}
