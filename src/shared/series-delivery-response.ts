import { z } from 'zod';
import { EditorialPresentationSchema } from '../domain/models/editorialPresentation';
import { EditorialRangeSchema } from '../domain/models/editorialSequence';
import { QueuePageSchema, QueueReceiptSchema } from './export-queue';
import { SeriesDeliveryTagSchema } from './series-delivery-api';

const Id = z.uuid();
const QueueFailure = z.strictObject({ ok: z.literal(false), jobId: Id, reason: z.string() });
const Source = z.strictObject({
  root: z.string(), projectId: Id, name: z.string(), updatedAt: z.string(),
  productionOrder: z.number().int().optional(),
  sequences: z.array(z.strictObject({
    id: Id, name: z.string(), selectedRange: EditorialRangeSchema.optional(),
    presentations: z.array(EditorialPresentationSchema).optional(),
  })),
});
const BatchRow = z.union([
  QueueReceiptSchema.extend({ existing: z.literal(true).optional() }),
  z.strictObject({ jobId: Id, projectRoot: z.string(), error: z.string(),
    projectName: z.string().optional(), sequenceName: z.string().optional(), sequenceId: Id.optional(),
    presetName: z.string().optional(), format: z.string().optional(),
    diagnosticCode: z.string().regex(/^[A-Z][A-Z0-9_]{1,39}$/u).optional() }),
  z.strictObject({ jobId: Id, projectId: Id, projectName: z.string(), durationMs: z.number().nonnegative(),
    outputPath: z.string(), conflict: z.boolean(), series: SeriesDeliveryTagSchema,
    queue: z.union([QueueReceiptSchema, QueueFailure]).optional(), error: z.string().optional() }),
]);
export type SeriesDeliveryResultRow = z.infer<typeof BatchRow>;
export type SeriesDeliverySourceInfo = z.infer<typeof Source>;
const Bake = z.strictObject({
  jobId: Id, originalOccurrenceId: Id,
  results: z.array(z.strictObject({ ok: z.literal(true), jobId: Id, data: QueueReceiptSchema })).length(1),
});
export const SeriesDeliveryResponseSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), value: z.union([Source, QueuePageSchema, QueueReceiptSchema,
    z.strictObject({ batchId: Id, results: z.array(BatchRow) }), Bake]) }),
  z.strictObject({ ok: z.literal(false), message: z.string() }),
]);
