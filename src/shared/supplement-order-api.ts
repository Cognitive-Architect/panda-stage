import { z } from 'zod';
import { SupplementBriefSchema } from './part-supplement-api';

const Id = z.uuid().toLowerCase();
const Units = z.int().nonnegative().max(1_000_000_000);
const Label = z.string().regex(/^(?!sk-)[\w.:-]{1,100}$/iu);
export const SupplementLimits = z.strictObject({ requests: Units, images: Units, minor: Units });
export type SupplementLimits = z.infer<typeof SupplementLimits>;

// Public service identity and quote only. Runtime addresses and credentials
// are deliberately absent from both the request and the persisted approval.
export const SupplementOffer = z.strictObject({
  provider: z.enum(['simulation', 'images']), tool: z.enum(['edit', 'generate']), model: Label,
  brokerId: z.hash('sha256').optional(),
  organization: Label, project: Label, benefit: Label,
  currency: z.enum(['USD', 'CNY']), rateDate: z.iso.date(), perImageMicros: z.int().positive().max(10_000_000_000),
});
export type SupplementOffer = z.infer<typeof SupplementOffer>;
const Allowance = { expiresAt: z.iso.datetime(), limits: SupplementLimits, episodeLimits: SupplementLimits.optional() };
const Scope = {
  grantId: Id, batchId: Id, episodeId: Id.optional(), offer: SupplementOffer,
  reviewId: z.hash('sha256'), brief: SupplementBriefSchema, ...Allowance,
};
const Revision = { grantId: Id, version: z.int().positive() };
export const SupplementGrant = z.strictObject({ ...Scope, ...Revision, revoked: z.boolean(),
  desktopApproved: z.literal(true).optional() });
export type SupplementGrant = z.infer<typeof SupplementGrant>;

export const simulationCases = {
  ok: '正常返回', before: '发送前中止', disconnect: '断线', timeout: '超时', partial: '部分返回', late: '迟到回执',
  'rate-limit': '限速', exhausted: '额度耗尽', rejected: '服务拒绝', broken: '含坏图', over: '超出预留', aggregate: '项目日账单',
} as const;
export type SimulationCase = keyof typeof simulationCases;
const Scenario = z.enum(Object.keys(simulationCases) as SimulationCase[]);
const Money = z.int().nonnegative();
export const SupplementBill = z.strictObject({ scope: z.enum(['request','project-day','organization']),
  micros: Money, currency: z.enum(['USD','CNY']), date: z.iso.date() });
export const SupplementUsage = z.record(z.string().regex(/^[a-z_]{1,60}$/u),
  z.union([Money, z.record(z.string().regex(/^[a-z_]{1,60}$/u), Money)]));
export const SupplementOrderCommand = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('history') }),
  z.strictObject({ kind: z.literal('authorize'), ...Scope, confirmed: z.literal(true) }),
  z.strictObject({ kind: z.literal('revise'), ...Revision, ...Allowance, confirmed: z.literal(true) }),
  z.strictObject({ kind: z.literal('revoke'), ...Revision }),
  z.strictObject({ kind: z.literal('produce'), ...Revision, operationId: Id, reviewId: z.hash('sha256'),
    previousId: Id.optional(), images: z.int().min(1).max(3), scenario: Scenario.optional() }),
  z.strictObject({ kind: z.literal('cancel'), operationId: Id }),
  z.strictObject({ kind: z.literal('reconcile'), operationId: Id, simulation: z.enum(['executed','not-executed']).optional() }),
]);
export type SupplementOrderCommand = z.infer<typeof SupplementOrderCommand>;
export const SupplementJob = z.strictObject({
  operationId: Id, clientId: Id, createdAt: z.iso.datetime(), grant: SupplementGrant,
  images: z.int().min(1).max(3), estimateMicros: z.int().positive(),
  state: z.enum(['reserved', 'unknown', 'released', 'settled']),
  candidateIds: z.array(Id).max(3), scenario: Scenario.optional(), cancelled: z.boolean().optional(),
  received: z.int().min(0).max(3), invalid: z.int().min(0).max(3), billedImages: z.int().min(0).max(3).optional(),
  usage: SupplementUsage.optional(), usageMicros: Money.optional(), bill: SupplementBill.optional(),
  receiptId: Label.optional(), sent: z.boolean(), requestId: Label.optional(), reason: z.string().max(140).optional(),
});
export type SupplementJob = z.infer<typeof SupplementJob>;

export const SupplementOrders = z.strictObject({
  offers: z.array(SupplementOffer), grants: z.array(SupplementGrant), jobs: z.array(SupplementJob),
  episodeLimits: SupplementLimits.optional(),
  balances: z.array(z.strictObject({ grantId: Id, available: SupplementLimits })),
  account: z.strictObject({ expiresAt: z.iso.datetime(), availableMicros: z.int().nonnegative(),
    concurrentMicros: z.int().nonnegative(), pendingMicros: z.int().nonnegative(), giftOnly: z.boolean() }),
});
export type SupplementOrders = z.infer<typeof SupplementOrders>;
export const minorUnits = (micros: number) => Math.ceil(micros / 10_000);

export const settledMicros = (job: SupplementJob) => job.bill?.scope === 'request' ? job.bill.micros : undefined;
export const provisionMicros = (job: SupplementJob) => job.state === 'released' ? 0
  : job.state === 'settled' ? settledMicros(job) ?? job.estimateMicros : Math.max(job.estimateMicros, job.usageMicros ?? 0);
