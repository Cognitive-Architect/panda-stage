import { z } from 'zod';

const Id = z.uuid();
const Time = z.int().nonnegative().safe();
const BakedRange = z.strictObject({ assetId: Id, sourceInMs: Time, sourceOutMs: Time }).refine(row => row.sourceOutMs > row.sourceInMs);
export const OtioExportOptionsSchema = z.strictObject({
  bakes: z.record(Id, BakedRange).optional(), includeAudio: z.boolean().optional(), simplifyTransitions: z.boolean().optional(),
});
export const OtioImportOptionsSchema = z.strictObject({
  relink: z.record(z.string().min(1).max(128), Id).optional(), simplify: z.boolean().optional(), operationId: Id.optional(),
});
export const OtioActionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('export'), sequenceId: Id, options: OtioExportOptionsSchema.optional() }),
  z.strictObject({ kind: z.literal('inspect'), text: z.string().max(5_000_000), options: OtioImportOptionsSchema.optional() }),
  z.strictObject({ kind: z.literal('import'), text: z.string().max(5_000_000), expectedRevision: Time, options: OtioImportOptionsSchema.optional() }),
]);
