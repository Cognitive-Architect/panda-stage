import { z } from 'zod';

const Frame = z.int().nonnegative().max(100_000);
export const RepairFrameRangeSchema = z.strictObject({ startFrame: Frame, endFrame: Frame })
  .refine(value => value.startFrame <= value.endFrame, 'Repair frame range must be ordered.');
export const REPAIR_TIERS = ['observe', 'suggest', 'trial', 'local', 'continuous'] as const;
const Support = z.strictObject({ layerId: z.uuid(), markId: z.uuid() });
export const RepairScopeSchema = z.strictObject({
  shotId: z.uuid(), layerId: z.uuid(), markerId: z.uuid(), sourceEventId: z.uuid(), footBoneId: z.uuid(),
  range: RepairFrameRangeSchema,
  protectedRanges: z.array(RepairFrameRangeSchema).max(24).optional(),
  ground: Support.extend({ markId: z.uuid().optional() }).optional(), alternate: Support.optional(),
  tier: z.enum(REPAIR_TIERS),
  maxAttempts: z.int().min(1).max(8), maxElapsedMs: z.int().min(1).max(3_600_000),
  // This capability cannot authorize any paid or remote call.
  maxCostMinor: z.literal(0),
  durableLocalBudget: z.literal(true).optional(),
}).refine(scope => !scope.durableLocalBudget || scope.tier === 'continuous',
  'Durable attempt accounting applies only to explicitly authorized continuous repair.');
export const RepairDirectorStopSchema = z.enum(['no-gain', 'worse', 'uncertain']);
export type RepairDirectorStop = z.infer<typeof RepairDirectorStopSchema>;
export const DurableRepairStopSchema = z.enum([...RepairDirectorStopSchema.options, 'oscillation']);
export type DurableRepairStop = z.infer<typeof DurableRepairStopSchema>;
export const RepairCurveFingerprintSchema = z.string().regex(/^v1:[0-9a-f]{64}$/u);
const BudgetCounts = { stopped: DurableRepairStopSchema.optional(), consumed: z.int().min(0).max(3), known: z.int().min(0).max(3), limit: z.int().min(1).max(3) };
export const MainRepairBudgetSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('start'), ...BudgetCounts }),
  z.strictObject({ kind: z.literal('reserved'), setId: z.uuid(), ...BudgetCounts,
    curveFingerprints: z.array(RepairCurveFingerprintSchema).max(3) }),
  z.strictObject({ kind: z.literal('checked'), action: z.enum(['review', 'confirm']), setId: z.uuid(), ...BudgetCounts,
    verifiedFace: z.strictObject({ jobId: z.uuid(), candidateId: z.uuid(), version: z.int().positive() }).optional() }),
]);
export type MainRepairBudget = z.infer<typeof MainRepairBudgetSchema>;
export type RepairScope = z.infer<typeof RepairScopeSchema>;
export const RepairVerdictSchema = z.enum(['improved', 'no-gain', 'worse', 'uncertain']);
export const RepairAttemptSchema = z.strictObject({
  cause: z.enum(['ground', 'alternate-support']),
  groundLocalYOffset: z.number().min(-32).max(32).optional(),
  heelLiftDeg: z.number().gt(0).max(45), delayFrames: z.int().min(0).max(92),
});
export type RepairAttempt = z.infer<typeof RepairAttemptSchema>;

/** Face repair is limited to an exact native expression key and approved original
 * source. This does not authorize visual inference or source-wide edits. */
export const FaceRepairScopeSchema = z.strictObject({
  shotId: z.uuid(), layerId: z.uuid(), facePartId: z.uuid(), expressionEventId: z.uuid(),
  allowVerifiedRestore: z.literal(true).optional(),
  occurrence: z.strictObject({ sequenceId: z.uuid(), occurrenceId: z.uuid() }).optional(),
  range: RepairFrameRangeSchema, protectedRanges: z.array(RepairFrameRangeSchema).max(24).optional(),
  originalAssetId: z.uuid(), originalSha256: z.string().regex(/^[0-9a-f]{64}$/u),
  tier: z.literal('continuous'), maxAttempts: z.int().min(1).max(3),
  maxElapsedMs: z.int().min(1).max(3_600_000), maxCostMinor: z.literal(0),
  durableLocalBudget: z.literal(true),
});
export type FaceRepairScope = z.infer<typeof FaceRepairScopeSchema>;
export const RehearsalRepairScopeSchema = z.union([RepairScopeSchema, FaceRepairScopeSchema]);
export type RehearsalRepairScope = z.infer<typeof RehearsalRepairScopeSchema>;
export const RehearsalRepairAttemptSchema = z.union([RepairAttemptSchema, z.strictObject({ cause: z.literal('restore-original-face') })]);
