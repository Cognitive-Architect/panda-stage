import { z } from 'zod';
import { ExportOutputConfigurationSchema, ExportVideoFormatSchema } from './export-output-profile';
import { ExportScopeSchema, PngSequenceOptionsSchema } from './export-preparation-types';

export const ExportTargetSchema = z.discriminatedUnion('format', [
  z.strictObject({ format: ExportVideoFormatSchema, scope: ExportScopeSchema, output: ExportOutputConfigurationSchema.optional(),
    overwrite: z.boolean().optional(), gifLoop: z.boolean().optional() }),
  z.strictObject({ format: z.literal('png-sequence'), options: PngSequenceOptionsSchema, output: ExportOutputConfigurationSchema.optional() }),
  z.strictObject({ format: z.literal('sprite-sheet'), options: PngSequenceOptionsSchema.safeExtend({ spriteSheet: z.literal(true).default(true) }), output: ExportOutputConfigurationSchema.optional() }),
]);
