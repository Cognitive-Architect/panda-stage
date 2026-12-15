import { z } from 'zod';
import { AnimationInterpolationSchema } from '../domain/models/animationKeys';
import { ExportObservationRegionSchema, MAX_OBSERVATION_SAMPLES } from './desktop-frame-observation';

const TimeMsSchema = z.number().int().nonnegative();
const ObservationPixels = z.number().int().min(2).max(8192);
const ObservationSamplesSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('milestones'), limit: z.number().int().min(2).max(MAX_OBSERVATION_SAMPLES).optional() }),
  z.strictObject({ kind: z.literal('times'), timesMs: z.array(TimeMsSchema).min(1).max(MAX_OBSERVATION_SAMPLES) }),
  z.strictObject({ kind: z.literal('frames'), frameIndexes: z.array(TimeMsSchema).min(1).max(MAX_OBSERVATION_SAMPLES) }),
  z.strictObject({ kind: z.literal('sequence'), startFrame: TimeMsSchema, count: z.number().int().min(1).max(MAX_OBSERVATION_SAMPLES),
    step: z.number().int().min(1).optional() }),
]);
const ObservationOutputSchema = z.strictObject({
  width: ObservationPixels, height: ObservationPixels,
  fit: z.enum(['fit', 'crop']).optional(), transparent: z.boolean().optional(),
}).refine(({ width, height }) => width * height <= 32 * 1024 * 1024, 'Observation output exceeds the pixel budget.');

export const RehearsalSelectorSchema = z.union([z.strictObject({ field: z.string().min(1).max(100)
  .refine(field => !['__proto__', 'constructor', 'prototype'].includes(field)) }),
  z.strictObject({ id: z.string().min(1).max(100) }), z.strictObject({ track: z.string().min(1).max(240) }), z.strictObject({ timeMs: z.number().nonnegative() })]);

const ALLOWED_ROOT_FIELDS = new Set(['shots', 'characters', 'sharedScenes', 'subtitleStyles']);

export const RehearsalChangeSchema = z.strictObject({
  path: z.array(RehearsalSelectorSchema).min(1).max(32),
  before: z.json().optional(),
  after: z.json().optional(),
  semantics: z.strictObject({ before: z.string().nullable(), after: z.string().nullable() }).optional(),
}).refine(change => {
  const [root, target] = change.path;
  if (!root || !('field' in root) || !ALLOWED_ROOT_FIELDS.has(root.field)) return false;
  if (change.path.length === 1) return root.field !== 'shots' &&
    (change.before === undefined || Array.isArray(change.before)) &&
    (change.after === undefined || Array.isArray(change.after)) &&
    (Array.isArray(change.before) || Array.isArray(change.after));
  if (root.field === 'shots' && (!target || !('id' in target) || change.path.length < 3)) return false;
  return change.path.every((part, index) => {
    if (!('track' in part)) return true;
    const owner = change.path[index - 1];
    return owner && 'field' in owner && owner.field === 'tracks';
  });
}, 'The receipt must target an existing Shot or authorized shared definition.');
export const MAX_REHEARSAL_DRAFT_BYTES = 256 * 1024;
const RehearsalDraftIdSchema = z.uuid().transform(value => value.toLowerCase());
export const RehearsalDraftSchema = z.strictObject({
  version: z.literal(1), id: RehearsalDraftIdSchema, projectId: z.uuid(), projectSchemaVersion: z.number().int().positive(),
  source: z.strictObject({ candidateId: z.uuid(), candidateVersion: z.number().int().positive() }),
  goal: z.string().trim().min(1).max(240), label: z.string().trim().min(1).max(120),
  shotIds: z.array(z.uuid()).min(1).max(32).refine(ids => new Set(ids).size === ids.length),
  allowSharedDefinitions: z.boolean().optional(),
  allowSharedScenes: z.boolean().optional(),
  changes: z.array(RehearsalChangeSchema).min(1).max(512),
}).refine(draft => draft.changes.every(change => {
  const [root, target] = change.path;
  if (!root || !('field' in root)) return false;
  if (root.field !== 'shots') return draft.allowSharedDefinitions === true;
  return Boolean(target && 'id' in target && draft.shotIds.includes(target.id));
}), 'Draft changes must match the declared Shot scope.');
export type RehearsalDraft = z.infer<typeof RehearsalDraftSchema>;

const RehearsalRetimeSchema = z.strictObject({
  offsetMs: z.number().int().min(-600_000).max(600_000).optional(),
  scale: z.number().finite().min(0.1).max(10).optional(),
  anchorMs: TimeMsSchema.optional(),
  transitionEasing: AnimationInterpolationSchema.optional(),
}).refine(v => v.offsetMs !== undefined || v.scale !== undefined || v.transitionEasing !== undefined, 'Provide a retime or transition setting.');

const RehearsalPickScopeSchema = z.strictObject({
  shotIds: z.array(z.uuid()).min(1).max(32).optional(),
  layerIds: z.array(z.uuid()).min(1).max(32).optional(),
  collections: z.array(z.enum(['layers', 'timelineEvents', 'camera', 'audioClips', 'dialogues', 'dialogueAnchors'])).min(1).max(6).optional(),
  timeRange: z.strictObject({ startMs: TimeMsSchema, endMs: TimeMsSchema }).refine(r => r.startMs <= r.endMs, 'timeRange startMs must be <= endMs.').optional(),
}).refine(s => Boolean(s.shotIds || s.layerIds || s.collections || s.timeRange), 'Provide at least one scope selector.');

const pick = z.strictObject({
  candidateId: z.uuid(),
  paths: z.array(z.array(RehearsalSelectorSchema).min(1).max(32)).min(1).max(256).optional(),
  scope: RehearsalPickScopeSchema.optional(),
  retime: RehearsalRetimeSchema.optional(),
}).refine(item => Boolean(item.paths?.length || item.scope), 'Each pick requires paths or a scope selector.');

const conflictResolution = z.strictObject({
  path: z.array(RehearsalSelectorSchema).min(2).max(32),
  winnerCandidateId: z.uuid(),
});

const perCandidateBeatSample = z.strictObject({
  candidateId: z.uuid(),
  samples: ObservationSamplesSchema,
  beatLabels: z.array(z.string().trim().min(1).max(64)).max(MAX_OBSERVATION_SAMPLES).optional(),
});

const scope = { session: z.strictObject({ sessionId: z.uuid(), projectId: z.uuid(), instanceId: z.number().int().nonnegative() }) };

export function makeDesktopRehearsalSchema<T extends z.ZodType>(operation: T) {
  const variant = z.strictObject({ label: z.string().trim().min(1).max(120), operations: z.array(operation).min(1).max(48) });
  return z.strictObject({ name: z.literal('rehearsal'), ...scope, action: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('start'), expectedRevision: z.number().int().nonnegative(),
      goal: z.string().trim().min(1).max(240), shotIds: z.array(z.uuid()).min(1).max(32), variants: z.array(variant).min(1).max(32),
      allowSharedDefinitions: z.boolean().optional(), allowSharedScenes: z.boolean().optional() }),
    z.strictObject({ kind: z.literal('derive'), setId: z.uuid(), candidateId: z.uuid(), variant }),
    z.strictObject({ kind: z.literal('compare'), setId: z.uuid(), candidateIds: z.array(z.uuid()).min(1).max(32), includeValues: z.boolean().optional() }),
    z.strictObject({ kind: z.literal('observe'), setId: z.uuid(), candidateIds: z.array(z.uuid()).min(1).max(8),
      shotId: z.uuid(), jobId: z.uuid(), expectedRevision: z.number().int().nonnegative(),
      samples: ObservationSamplesSchema.optional(),
      perCandidateSamples: z.array(perCandidateBeatSample).min(1).max(8).optional(),
      output: ObservationOutputSchema.optional(),
      region: ExportObservationRegionSchema.optional(),
      cameraMode: z.enum(['static', 'speaker-focus']).optional(),
      layerIds: z.array(z.uuid()).min(1).max(24).optional(),
      delivery: z.enum(['png', 'geometry']).optional(),
      includeTrajectory: z.boolean().optional(),
      includeContactSheet: z.boolean().optional() })
      .refine(item => Boolean(item.samples || item.perCandidateSamples), 'Provide shared samples or perCandidateSamples.'),
    z.strictObject({ kind: z.literal('combine'), setId: z.uuid(), label: z.string().trim().min(1).max(120),
      picks: z.array(pick).min(1).max(32),
      conflictPolicy: z.enum(['report', 'prefer-first', 'prefer-last', 'skip-conflicts']).optional(),
      resolutions: z.array(conflictResolution).max(256).optional() }),
    z.strictObject({ kind: z.literal('preview'), setId: z.uuid(), candidateId: z.uuid(), shotId: z.uuid() }),
    z.strictObject({ kind: z.literal('confirm'), setId: z.uuid(), candidateId: z.uuid(), expectedRevision: z.number().int().nonnegative(),
      directorNote: z.string().trim().min(1).max(160).optional(),
      authorizeSharedImpact: z.boolean().optional(),
      observeAfter: z.strictObject({
        shotId: z.uuid(), jobId: z.uuid(), samples: ObservationSamplesSchema,
        output: ObservationOutputSchema.optional(), region: ExportObservationRegionSchema.optional(),
        cameraMode: z.enum(['static', 'speaker-focus']).optional(),
        compareToJobId: z.uuid().optional(), delivery: z.enum(['png', 'geometry']).optional(),
        mode: z.enum(['lightweight', 'formal']).optional(),
      }).optional() }),
    z.strictObject({ kind: z.literal('extract-motion'), setId: z.uuid(), candidateId: z.uuid(),
      expectedRevision: z.number().int().nonnegative(), shotId: z.uuid(), layerId: z.uuid(),
      title: z.string().trim().min(1).max(120), startMs: z.number().int().nonnegative(), endMs: z.number().int().positive() }),
    z.strictObject({ kind: z.literal('retain'), setId: z.uuid(), candidateId: z.uuid(), draftId: RehearsalDraftIdSchema.optional(), expectedRevision: z.number().int().nonnegative() }),
    z.strictObject({ kind: z.literal('resume'), draftId: RehearsalDraftIdSchema, expectedRevision: z.number().int().nonnegative() }),
    z.strictObject({ kind: z.literal('discard-draft'), draftId: RehearsalDraftIdSchema, expectedRevision: z.number().int().nonnegative() }),
    z.strictObject({ kind: z.literal('release'), setId: z.uuid(), candidateId: z.uuid().optional() }),
  ]) });
}
