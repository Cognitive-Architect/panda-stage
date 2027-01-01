import { z } from 'zod';

export const ExportCachePolicySchema = z.discriminatedUnion('profile', [
  z.strictObject({ profile: z.literal('compact') }),
  z.strictObject({ profile: z.literal('balanced') }),
  z.strictObject({ profile: z.literal('frequent') }),
  z.strictObject({ profile: z.literal('custom'), segmentMiB: z.number().int().min(0).max(768).multipleOf(2),
    memoryMiB: z.number().int().min(0).max(64),
    budgetMiB: z.number().int().min(256).max(102_400).optional() }),
]);
export type ExportCachePolicy = z.infer<typeof ExportCachePolicySchema>;

export const ExportCacheActionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('inspect') }),
  z.strictObject({ kind: z.literal('configure'), policy: ExportCachePolicySchema }),
  z.strictObject({ kind: z.literal('clear'), scope: z.enum(['project', 'all']), confirm: z.literal(true) }),
]);
export type ExportCacheAction = z.infer<typeof ExportCacheActionSchema>;

const presets = {
  compact: { segmentMiB: 64, memoryMiB: 8 },
  balanced: { segmentMiB: 384, memoryMiB: 16 },
  frequent: { segmentMiB: 768, memoryMiB: 32 },
};

export function exportCacheLimits(policy: ExportCachePolicy) {
  return policy.profile === 'custom' ? policy : { ...policy, ...presets[policy.profile] };
}

/** Machine-wide production cache presets (#2710): 2 GB / 5 GB (default) / 10 GB / custom. */
export const PRODUCTION_CACHE_PRESETS_MIB = {
  compact: 2048,
  balanced: 5120,
  frequent: 10240,
} as const;

export const DEFAULT_PRODUCTION_CACHE_BYTES =
  PRODUCTION_CACHE_PRESETS_MIB.balanced * 1024 * 1024;

export const ProductionCacheBudgetPolicySchema = z.discriminatedUnion('profile', [
  z.strictObject({ profile: z.literal('compact') }),
  z.strictObject({ profile: z.literal('balanced') }),
  z.strictObject({ profile: z.literal('frequent') }),
  z.strictObject({
    profile: z.literal('custom'),
    budgetMiB: z.number().int().min(256).max(102_400),
  }),
]);
export type ProductionCacheBudgetPolicy = z.infer<typeof ProductionCacheBudgetPolicySchema>;

export function resolveProductionCacheBudgetBytes(
  policy: ProductionCacheBudgetPolicy = { profile: 'balanced' },
): number {
  const mib =
    policy.profile === 'custom'
      ? policy.budgetMiB
      : PRODUCTION_CACHE_PRESETS_MIB[policy.profile];
  return mib * 1024 * 1024;
}
