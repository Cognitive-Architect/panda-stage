import { z } from 'zod';

const Id = z.string().min(1).max(128);
const Label = z.string().trim().min(1).max(256);
const Clock = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const Hash = z.string().regex(/^[0-9a-f]{64}$/u);
const base = { name: z.literal('series.continuity'), seriesId: Id, episodeId: Id };
export const SeriesAssemblySelection = z.strictObject({
  shotId: Id, actorLayerId: Id, propLayerId: Id, eventId: Id, dialogueId: Id,
  startMs: Clock, endMs: Clock, contactMs: Clock,
  occurrence: z.strictObject({ sequenceId: Id, occurrenceId: Id }).optional(),
  standIn: z.enum(['repair-part', 'borrow-hand', 'close-up', 'offscreen-handoff', 'occlusion', 'cut']).optional(),
  calibration: z.strictObject({ kind: z.enum(['table-slam', 'kneel', 'grip']), markId: Id, partId: Id,
    humanConfirmed: z.literal(true) }).optional(),
}).refine(row => row.startMs < row.contactMs && row.contactMs < row.endMs);
export const SeriesAssemblyInspect = z.strictObject({ ...base, action: z.literal('inspect-assembly'), selection: SeriesAssemblySelection, recordId: Id.optional(), confirmedConditionsHash: Hash.optional() });
export const SeriesAssemblySave = z.strictObject({
  ...base, action: z.literal('save-assembly'), selection: SeriesAssemblySelection, recordId: Id,
  reviewHash: Hash, director: Label, reason: Label, conditions: Label, approve: z.boolean(),
  alternatives: z.array(z.strictObject({ selection: SeriesAssemblySelection, reason: Label })).max(6),
});
export const SeriesAssemblyList = z.strictObject({ ...base, action: z.literal('list-assemblies') });
export const SeriesAssemblyWithdraw = z.strictObject({ ...base, action: z.literal('withdraw-assembly'), recordId: Id });
export const SeriesAssemblyObserve = z.strictObject({
  ...base, action: z.literal('observe-assembly'), recordId: Id, alternativeIndex: Clock.max(5).optional(), timeMs: Clock, jobId: z.uuid(),
});
export const AssemblyHandRepairGuardSchema = z.strictObject({
  selection: SeriesAssemblySelection, attachmentEventId: z.uuid(), originalAssetId: z.uuid(), originalSha256: Hash,
  replacementAssetId: z.uuid(), replacementSha256: Hash,
});
export const AssemblyHandRepairProofSchema = z.strictObject({
  seriesId: Id, episodeId: Id, recordId: Id, digest: Hash, expectedRevision: Clock,
  attachmentEventId: z.uuid(), replacementAssetId: z.uuid(),
});
export const AssemblyHandRepairOperationGuardSchema = AssemblyHandRepairGuardSchema.extend({ proof: AssemblyHandRepairProofSchema });
export type AssemblyHandRepairGuard = z.infer<typeof AssemblyHandRepairGuardSchema>;
export const SeriesAssemblyHandRepair = z.strictObject({ ...base, action: z.literal('prepare-assembly-hand-repair'),
  recordId: Id, attachmentEventId: z.uuid(), replacementAssetId: z.uuid(), expectedRevision: Clock,
  expectedDigest: Hash.optional(),
});
export const SeriesAssemblyLocate = z.strictObject({
  ...base, action: z.literal('locate-assembly'), recordId: Id, alternativeIndex: Clock.max(5).optional(), timeMs: Clock.optional(),
});
export const AssemblyPartSchema = z.strictObject({
  kind: z.enum(['actor', 'scene', 'prop', 'action', 'voice']), label: z.string(), id: Id,
  version: Hash, medium: z.array(z.strictObject({ id: Id, version: Hash, source: z.string().optional(),
    bytes: z.boolean(), use: z.enum(['allowed', 'restricted', 'unknown']), conditions: z.string().optional() })).max(128),
});
const AssemblyProjection = z.strictObject({
  parts: z.array(AssemblyPartSchema).length(5), evidenceHash: Hash, fitHash: Hash,
  stageBounds: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(), projectId: Id,
});
const Trial = z.strictObject({ status: z.enum(['supported', 'needs-alternative', 'missing', 'not-tried']), reason: z.string(),
  samples: z.array(z.strictObject({ timeMs: Clock, gapPx: z.number(), limb: z.strictObject({ x: z.number(), y: z.number() }),
    goal: z.strictObject({ x: z.number(), y: z.number() }) })).max(2).optional(),
  withoutTrialActionGapPx: z.number().optional(),
});
const Captured = z.strictObject({ selection: SeriesAssemblySelection, projection: AssemblyProjection, trial: Trial.optional() });
export const SeriesAssemblyRecordSchema = Captured.extend({
  id: Id, episodeId: Id, director: Label, reason: Label, conditions: Label,
  originalHand: z.strictObject({ attachmentEventId: z.uuid(), assetId: z.uuid(), sha256: Hash, keyDigest: Hash }).optional(),
  status: z.enum(['recorded', 'approved', 'withdrawn']),
  alternatives: z.array(Captured.extend({ reason: Label })).max(6),
});
export type AssemblySelection = z.infer<typeof SeriesAssemblySelection>;
export type AssemblyProjection = z.infer<typeof AssemblyProjection>;
export type AssemblyPart = z.infer<typeof AssemblyPartSchema>;
export type AssemblyRecord = z.infer<typeof SeriesAssemblyRecordSchema>;
export type AssemblyComparison = { kind: AssemblyPart['kind']; status: 'retain' | 'retest' | 'replace' | 'check-rights' | 'confirm-conditions'; reason: string }[];
export type AssemblyActionTrial = z.infer<typeof Trial>;
