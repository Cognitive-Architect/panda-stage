import { z } from 'zod';
import { CompositionExportSelectionSchema } from './composition-export';
import { ExportOutputConfigurationSchema, ExportVideoFormatSchema } from './export-output-profile';
import { ExportScopeSchema, PngSequenceOptionsSchema } from './export-preparation-types';

const composition = CompositionExportSelectionSchema.optional();

export const ExportTargetSchema = z.discriminatedUnion('format', [
  z.strictObject({ format: ExportVideoFormatSchema, scope: ExportScopeSchema, composition, output: ExportOutputConfigurationSchema.optional(),
    overwrite: z.boolean().optional(), gifLoop: z.boolean().optional() }),
  z.strictObject({ format: z.literal('png-sequence'), options: PngSequenceOptionsSchema, scope: ExportScopeSchema.optional(), composition, output: ExportOutputConfigurationSchema.optional() }),
  z.strictObject({ format: z.literal('sprite-sheet'), options: PngSequenceOptionsSchema.safeExtend({ spriteSheet: z.literal(true).default(true) }), scope: ExportScopeSchema.optional(), composition, output: ExportOutputConfigurationSchema.optional() }),
]);
