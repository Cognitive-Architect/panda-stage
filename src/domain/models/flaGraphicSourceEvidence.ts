import { z } from 'zod';

/** Facts from the original direct source timeline's sampled import frames,
 * not a diagnosis of a subsequently edited structure or rendered pixels. */
const Frame = z.int().nonnegative();
const LayerRange = {
  layerIndex: z.int().nonnegative(), layerName: z.string().trim().min(1).max(500),
  startFrame: Frame, endFrameExclusive: Frame,
};
export const FlaGraphicSourceLayerRowSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('authored-hidden'), ...LayerRange, reason: z.enum(['layer-flag', 'ancestor-folder']) }),
  z.strictObject({ kind: z.literal('mask-dependency-skipped'), ...LayerRange }),
  z.strictObject({ kind: z.literal('ik-pose-skipped'), ...LayerRange }),
  z.strictObject({ kind: z.literal('shape-tween-held-start'), ...LayerRange,
    sourceSpanStart: Frame, sourceSpanEndExclusive: Frame, fallbackFrame: Frame }),
]).refine(row => row.startFrame < row.endFrameExclusive && (row.kind !== 'shape-tween-held-start' ||
  (row.fallbackFrame === row.sourceSpanStart && row.sourceSpanStart < row.startFrame &&
    row.endFrameExclusive <= row.sourceSpanEndExclusive)), 'Expected the actual sampled source interval.');
export type FlaGraphicSourceLayerRow = z.infer<typeof FlaGraphicSourceLayerRowSchema>;
export const FLA_SOURCE_LAYER_EVIDENCE_FRAME_LIMIT = 64;
export const FLA_SOURCE_LAYER_EVIDENCE_LIMIT = 512;
export const FlaGraphicSourceLayerEvidenceSchema = z.strictObject({
  rows: z.array(FlaGraphicSourceLayerRowSchema).max(FLA_SOURCE_LAYER_EVIDENCE_LIMIT),
  omitted: z.int().nonnegative(),
});
export type FlaGraphicSourceLayerEvidence = z.infer<typeof FlaGraphicSourceLayerEvidenceSchema>;
