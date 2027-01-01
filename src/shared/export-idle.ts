import { z } from 'zod';
import { DeliveryOptionsSchema } from './export-delivery';
import { DialogueSilenceSchema } from './dialogue-silence';
import { ExportOutputConfigurationSchema } from './export-output-profile';
import { ExportPreparationCameraModeSchema, ExportScopeSchema } from './export-preparation-types';

export const IdleModeSchema = z.enum(['quiet', 'balanced', 'full']);
const Focus = z.strictObject({ shotId: z.uuid(), timeMs: z.number().int().nonnegative().safe() });
const Hints = z.strictObject({
  first: z.array(z.uuid()).max(128).optional(),
  later: z.array(z.uuid()).max(128).optional(),
  focus: Focus.optional(),
  followEditor: z.boolean().optional(),
});
// Nearby frames are computed from the active editor, never persisted or accepted from clients.
export type IdleShotHints = z.infer<typeof Hints> & { nearby?: ReadonlyArray<z.infer<typeof Focus>> };

export const IdleRenderActionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('schedule'), mode: IdleModeSchema.optional(),
    dialogueSilence: DialogueSilenceSchema.optional(), edition: DeliveryOptionsSchema.optional(),
    hints: Hints.optional(), scope: ExportScopeSchema, output: ExportOutputConfigurationSchema.optional(), cameraMode: ExportPreparationCameraModeSchema.optional() }),
  z.strictObject({ kind: z.literal('focus'), focus: Focus }),
  z.strictObject({ kind: z.literal('status'), comparison: z.strictObject({
    baselineExportMs: z.number().positive(), actualExportMs: z.number().nonnegative(),
  }).optional() }),
  z.strictObject({ kind: z.literal('set-enabled'), enabled: z.boolean() }),
  z.strictObject({ kind: z.literal('pause') }),
  z.strictObject({ kind: z.literal('resume') }),
  z.strictObject({ kind: z.literal('cancel') }),
]);
export type IdleRenderAction = z.infer<typeof IdleRenderActionSchema>;
export type IdleRenderPlan = Extract<IdleRenderAction, { kind: 'schedule' }>;
