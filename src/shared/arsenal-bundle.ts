import { z } from 'zod';

import { SeriesPerformanceHandoffPacketSchema } from './desktop-automation-series-api';

const sha = z.hash('sha256');
const file = z.string().min(1).max(32767);
const seal = z.strictObject({ packagePath: file, sha256: sha });
export const BundleLinks = z.array(z.strictObject({ choice: sha, project: sha, actor: z.uuid(),
  packet: SeriesPerformanceHandoffPacketSchema.optional() })).max(4096);
const write = z.strictObject({ preview: sha, authorize: z.literal('local-copy') });
export const BundleAction = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('list'), library: file }),
  z.strictObject({ op: z.literal('pack'), library: file, projects: z.array(seal).max(16), links: BundleLinks.optional(),
    selections: z.array(sha).min(1).max(4096), destination: file, confirm: write.optional() }),
  z.strictObject({ op: z.literal('open'), directory: file, digest: sha, confirm: write.optional() }),
]);
export type BundleAction = z.infer<typeof BundleAction>;
export const BundleLinkSummary = z.object({ name: z.string(), details: z.array(z.string()), packet: SeriesPerformanceHandoffPacketSchema.optional() });
export const BundleSummary = z.object({
  choices: z.array(z.object({ id: sha, source: file, label: z.string(), actorItem: z.string().optional() })),
  projects: z.array(seal.extend({ name: z.string(), actors: z.array(z.object({ id: z.uuid(), name: z.string() })), contents: z.array(z.string()) })),
  links: z.array(BundleLinkSummary).optional(),
  missing: z.array(file), bytes: z.int().nonnegative(), preview: sha.optional(),
  digest: sha.optional(), directory: file.optional(), library: file.optional(),
  restoration: z.object({ added: z.number(), existing: z.number(), conflicts: z.number(), pending: z.number() }).optional(),
});
export type BundleSummary = z.infer<typeof BundleSummary>;
