import { z } from 'zod';
import { ExportOutputConfigurationSchema } from './export-output-profile';
import { ExportPreparationCameraModeSchema, ExportScopeSchema } from './export-preparation-types';

export const IdleRenderActionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('schedule'), mode: z.enum(['quiet', 'balanced', 'full']).optional(),
    scope: ExportScopeSchema, output: ExportOutputConfigurationSchema.optional(), cameraMode: ExportPreparationCameraModeSchema.optional() }),
  z.strictObject({ kind: z.literal('status') }),
  z.strictObject({ kind: z.literal('pause') }),
  z.strictObject({ kind: z.literal('resume') }),
  z.strictObject({ kind: z.literal('cancel') }),
]);
export type IdleRenderAction = z.infer<typeof IdleRenderActionSchema>;
export type IdleRenderPlan = Extract<IdleRenderAction, { kind: 'schedule' }>;
