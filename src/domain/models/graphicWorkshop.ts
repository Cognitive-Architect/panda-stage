import { z } from 'zod';
import { GraphicPaletteRecipeSchema } from '../graphic-palette';
import { LayerSchema, LayerSpaceMatrixSchema } from './layer';
import { VisibilityEventSchema } from './timeline-event';

const id = z.string().trim().min(1).max(100);
const version = z.hash('sha256');
const origin = z.strictObject({ shotId: z.uuid(), layerId: z.uuid(), version: version.optional() });
const piece = origin.extend({
  kind: z.enum(['assembly', 'patch']),
  /** Explicit map key, or owner root when empty. */
  attachment: z.string().max(2000).optional(),
  offsetX: z.number().finite().optional(), offsetY: z.number().finite().optional(),
  scaleX: z.number().positive().optional(), scaleY: z.number().positive().optional(),
  rotationDeg: z.number().finite().optional(),
});
const step = z.strictObject({
  id, enabled: z.boolean().optional(), dependsOn: z.array(id).optional(),
  look: GraphicPaletteRecipeSchema.optional(), piece: piece.optional(),
}).refine(row => !!row.look !== !!row.piece, '一个步骤只处理一项加工。');
export const GraphicWorkshopRequestSchema = z.strictObject({
  name: id, source: origin.optional(), timeMs: z.int().nonnegative().optional(),
  steps: z.array(step).min(1).refine(rows => new Set(rows.map(item => item.id)).size === rows.length, '步骤编号重复。'),
  acceptPartial: z.literal(true).optional(), saveAsTake: id.optional(),
  conflicts: z.record(z.string(), z.enum(['keep', 'replace'])).optional(),
  reason: z.string().trim().min(1).max(500).optional(),
});
const drawing = z.strictObject({
  missingOverrideFiles: LayerSchema.shape.missingOverrideFiles,
  flaGraphicHiddenLayers: LayerSchema.shape.flaGraphicHiddenLayers,
  flaGraphicInstanceShapeOverrides: LayerSchema.shape.flaGraphicInstanceShapeOverrides,
  flaGraphicInstanceTransformOverrides: LayerSchema.shape.flaGraphicInstanceTransformOverrides,
  flaGraphicPaletteSteps: LayerSchema.shape.flaGraphicPaletteSteps,
});
export const GraphicWorkshopReceiptSchema = z.strictObject({
  shotId: z.uuid(), layerId: z.uuid(), takeId: z.uuid().nullable(),
  author: z.enum(['workbench','assistant']), definitionId: z.uuid(), version,
  request: GraphicWorkshopRequestSchema,
  original: drawing, last: drawing,
  results: z.array(z.strictObject({
    id, sourceVersion: version, resultVersion: version,
    appliedLook: GraphicPaletteRecipeSchema.optional(),
    pieceId: z.uuid().optional(), relative: LayerSpaceMatrixSchema.optional(),
    originalPiece: LayerSchema.optional(), lastPiece: LayerSchema.optional(),
    originalVisibility: z.array(VisibilityEventSchema).optional(), lastVisibility: z.array(VisibilityEventSchema).optional(),
  })),
});
export type GraphicWorkshopReceipt = z.infer<typeof GraphicWorkshopReceiptSchema>;
export type GraphicWorkshopRequest = z.infer<typeof GraphicWorkshopRequestSchema>;
export type GraphicWorkshopStep = GraphicWorkshopRequest['steps'][number];

const selection = z.strictObject({ shotId: z.uuid(), layerId: z.uuid(), takeId: z.uuid().nullable(), version });
const focus = z.strictObject({ partId: z.string().min(1), assetId: z.uuid(), version: version.optional() });
export type WorkshopFocus = z.infer<typeof focus>;
export const WorkshopBatchInputSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('update'), targets: z.array(selection).min(1), recipe: GraphicWorkshopRequestSchema, focus: focus.optional() }),
  z.strictObject({ kind: z.literal('withdraw'), id: z.uuid() }),
]);
export type WorkshopBatchInput = z.infer<typeof WorkshopBatchInputSchema>;

// Store only the selected drawings and changed accessories, never a copy of a Shot or delivery.
export const WorkshopBatchSchema = z.strictObject({
  id: z.uuid(), definitionId: z.uuid(), name: id, reason: GraphicWorkshopRequestSchema.shape.reason,
  entries: z.array(selection.extend({
    prior: GraphicWorkshopReceiptSchema.optional(), applied: version,
    before: drawing, after: drawing,
    pieces: z.array(z.strictObject({ id: z.uuid(), index: z.int(), before: LayerSchema.optional(), after: LayerSchema.optional(),
      beforeVisibility: z.array(VisibilityEventSchema), afterVisibility: z.array(VisibilityEventSchema) })),
  })).min(1),
});
export type WorkshopBatch = z.infer<typeof WorkshopBatchSchema>;
