import { z } from 'zod';

export const ExportCachePolicySchema = z.discriminatedUnion('profile', [
  z.strictObject({ profile: z.literal('compact') }),
  z.strictObject({ profile: z.literal('balanced') }),
  z.strictObject({ profile: z.literal('frequent') }),
  z.strictObject({ profile: z.literal('custom'), segmentMiB: z.number().int().min(0).max(768).multipleOf(2),
    memoryMiB: z.number().int().min(0).max(64) }),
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
