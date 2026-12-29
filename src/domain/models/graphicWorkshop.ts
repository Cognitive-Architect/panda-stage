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
