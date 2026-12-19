import { z } from 'zod';
import { CompositionCropSchema } from './compositionCrop';
import { IdSchema } from './common';

export const SourceVersionSchema = z.string().regex(/^[a-f0-9]{64}$/u);
export const LocalPropProvenanceSchema = z.strictObject({
  backgroundLayerId: IdSchema, sourceAssetId: IdSchema, sourceVersion: SourceVersionSchema,
  sourceProjectId: IdSchema, originalAssetId: IdSchema, crop: CompositionCropSchema,
  repair: z.enum(['clean-plate', 'color-fill']),
});
export type LocalPropProvenance = z.infer<typeof LocalPropProvenanceSchema>;
