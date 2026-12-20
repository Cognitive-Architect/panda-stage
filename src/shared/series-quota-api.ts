import { z } from 'zod';

const units = z.int().min(0).max(1_000_000_000);
const ref = z.string().trim().min(1).max(128);
const quotaMetric = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('model-call') }),
  z.strictObject({ kind: z.literal('image-generation') }),
  z.strictObject({ kind: z.literal('money'), currency: z.string().regex(/^[A-Z]{3}$/u) }),
]);
const amount = z.strictObject({ metric: quotaMetric, units });
export const quotaMetricKey = (metric: z.infer<typeof quotaMetric>) =>
  metric.kind === 'money' ? 'money:' + metric.currency : metric.kind;
const amounts = z.array(amount).min(1).max(8).refine(rows =>
  new Set(rows.map(row => quotaMetricKey(row.metric))).size === rows.length, 'Each quota unit and currency must be unique.');
const positiveAmounts = amounts.refine(rows => rows.every(row => row.units > 0), 'Reservations must be positive.');
const episodeLimits = z.strictObject({ episodeId: z.uuid(), authorizationRef: ref, limits: amounts });
const quotaHold = z.strictObject({ episodeId: z.uuid(), operationId: z.uuid(), amounts: positiveAmounts });
export const SeriesQuotaPolicySchema = z.strictObject({
  limits: amounts,
  episodes: z.array(episodeLimits).min(1).max(12).refine(rows =>
    new Set(rows.map(row => row.episodeId)).size === rows.length, 'Episodes must be unique.'),
  protectedHolds: z.array(quotaHold).max(12).optional(),
});

const allocation = { episodeId: z.uuid(), operationId: z.uuid(), executorId: ref, amounts: positiveAmounts };
const operation = { episodeId: allocation.episodeId, operationId: allocation.operationId, executorId: allocation.executorId, authorizationRef: ref };
const quotaAction = z.discriminatedUnion('action', [
  z.strictObject({ ...operation, action: z.literal('reserve'), amounts: positiveAmounts }),
  z.strictObject({ ...operation, action: z.literal('release') }),
  z.strictObject({ ...operation, action: z.literal('record-unknown'), evidenceRef: ref }),
  z.strictObject({ ...operation, action: z.literal('settle'), evidenceRef: ref, charged: amounts }),
]);
export const SeriesQuotaBatchActionSchema = z.strictObject({
  kind: z.literal('quota'), batchId: z.uuid(), operation: quotaAction,
});
export type SeriesQuotaAction = z.infer<typeof quotaAction>;
export type SeriesQuotaPolicy = z.infer<typeof SeriesQuotaPolicySchema>;
export type SeriesQuotaAmount = z.infer<typeof amount>;

const inFlight = { ...allocation, uncertainEvidence: ref };
const ledgerEntry = z.discriminatedUnion('state', [
  z.strictObject({ ...allocation, state: z.literal('reserved') }),
  z.strictObject({ ...allocation, state: z.literal('released') }),
  z.strictObject({ ...inFlight, state: z.literal('unknown') }),
  z.strictObject({ ...inFlight, state: z.literal('settled'), evidenceRef: ref, charged: amounts }),
]);
export const SeriesQuotaJournalSchema = z.strictObject({
  policy: SeriesQuotaPolicySchema, entries: z.array(ledgerEntry).max(256).refine(rows =>
    new Set(rows.map(row => row.operationId.toLowerCase())).size === rows.length, 'Each operation can appear only once.'),
});
export type SeriesQuotaJournal = z.infer<typeof SeriesQuotaJournalSchema>;

const totals = z.strictObject({ metric: quotaMetric, limit: units, used: units, reserved: units, unknown: units, available: units });
const publicEntry = z.strictObject({ ...allocation, state: z.enum(['reserved', 'released', 'unknown', 'settled']),
  charged: amounts.optional() });
export const SeriesQuotaReceiptSchema = z.strictObject({
  authority: z.literal('local-single-main'), external: z.literal('paused'), providerInvocations: z.literal(0),
  batch: z.array(totals).max(8),
  episodes: z.array(z.strictObject({ episodeId: z.uuid(),
    authorizedForLocalAllocation: z.literal(true), totals: z.array(totals.extend({ episodeHeadroom: units })).max(8) })).max(12),
  operations: z.array(publicEntry).max(256),
});
