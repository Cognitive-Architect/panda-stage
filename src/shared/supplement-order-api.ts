import { z } from 'zod';
import { SupplementBriefSchema } from './part-supplement-api';

const Id = z.uuid().toLowerCase();
const Units = z.int().nonnegative().max(1_000_000_000);
const Label = z.string().regex(/^[\w.:-]{1,100}$/u);
export const SupplementLimits = z.strictObject({ requests: Units, images: Units, minor: Units });
export type SupplementLimits = z.infer<typeof SupplementLimits>;

// Public service identity and quote only. Runtime addresses and credentials
// are deliberately absent from both the request and the persisted approval.
export const SupplementOffer = z.strictObject({
  provider: z.enum(['simulation', 'images']), tool: z.enum(['edit', 'generate']), model: Label,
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
export const SupplementGrant = z.strictObject({ ...Scope, ...Revision, revoked: z.boolean() });
export type SupplementGrant = z.infer<typeof SupplementGrant>;

export const SupplementOrderCommand = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('history') }),
  z.strictObject({ kind: z.literal('authorize'), ...Scope, confirmed: z.literal(true) }),
  z.strictObject({ kind: z.literal('revise'), ...Revision, ...Allowance, confirmed: z.literal(true) }),
  z.strictObject({ kind: z.literal('revoke'), ...Revision }),
  z.strictObject({ kind: z.literal('produce'), ...Revision, operationId: Id, reviewId: z.hash('sha256'),
    previousId: Id.optional(), images: z.int().min(1).max(3) }),
]);
export type SupplementOrderCommand = z.infer<typeof SupplementOrderCommand>;
export const SupplementJob = z.strictObject({
  operationId: Id, clientId: Id, createdAt: z.iso.datetime(), grant: SupplementGrant,
  images: z.int().min(1).max(3), estimateMicros: z.int().positive(),
  state: z.enum(['reserved', 'unknown', 'released', 'settled']),
  sent: z.boolean(), requestId: Label.optional(), reason: z.string().max(140).optional(),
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
