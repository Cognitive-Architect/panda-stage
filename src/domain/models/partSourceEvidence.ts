import { z } from 'zod';
import { IdSchema, IsoDateTimeSchema } from './common';
import type { ImageAsset } from './asset';

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const text = (max: number) => z.string().trim().min(1).max(max);

/** Technical identity only; never confers permission. */
export const ImportedImageOriginSchema = z.strictObject({ projectId: IdSchema, assetId: IdSchema, version: digest });
export function imageSourceIdentity(projectId: string, asset: ImageAsset, version = asset.sha256) {
  return version ? (asset.importedImageOrigin?.version === version ? asset.importedImageOrigin
    : { projectId, assetId: asset.id, version }) : undefined;
}

export const PartSourceUseSchema = z.enum(['project-use', 'adaptation', 'external-distribution']);
export type PartSourceUse = z.infer<typeof PartSourceUseSchema>;

export const PartSourceEvidenceInputSchema = z.strictObject({
  use: PartSourceUseSchema,
  decision: z.enum(['allowed', 'restricted', 'unknown']),
  author: text(200).optional(),
  basis: text(1000).optional(),
  conditions: text(500).optional(),
  attribution: text(500).optional(),
}).refine(row => row.decision === 'unknown' || !!row.basis, {
  path: ['basis'], message: '允许或受限都需要填写已核对的许可依据。',
});
export type PartSourceEvidenceInput = z.infer<typeof PartSourceEvidenceInputSchema>;

export const PartSourceEvidenceSchema = z.strictObject({
  projectId: IdSchema, assetId: IdSchema, version: digest, recordedAt: IsoDateTimeSchema,
  declaration: PartSourceEvidenceInputSchema,
});
