import { z } from 'zod';
import { AnimationKeySchema } from './animationKeys';

export const OrdinaryLayerPopShakeSchema = z.strictObject({
  startFrame: z.int().min(0),
  waitFrames: z.int().min(1).max(1000), entranceFrames: z.int().min(1).max(1000), settleFrames: z.int().min(1).max(1000),
  shakeFrames: z.int().min(3).max(1000), betweenShakesFrames: z.int().min(1).max(1000),
  holdFrames: z.int().min(1).max(1000), exitFrames: z.int().min(1).max(1000),
  entryOffsetX: z.number().finite(), overshootOffsetX: z.number().finite(),
  firstShake: z.number().finite().positive(), secondShake: z.number().finite().positive(), exitOffsetX: z.number().finite(),
});
export type OrdinaryLayerPopShake = z.infer<typeof OrdinaryLayerPopShakeSchema>;

export const SecondShakeReceiptSchema = z.strictObject({
  version: z.literal(1), repeat: z.literal(2),
  projectId: z.uuid(), shotId: z.uuid(), layerId: z.uuid(), assetId: z.uuid(),
  startFrame: z.int().nonnegative(), shakeFrames: z.int().min(3).max(1000),
  keys: z.tuple([AnimationKeySchema, AnimationKeySchema, AnimationKeySchema, AnimationKeySchema]),
});
export type SecondShakeReceipt = z.infer<typeof SecondShakeReceiptSchema>;

/** Only an actual native authoring transaction establishes this record. */
export const OrdinaryPopShakeRecordSchema = z.strictObject({
  id: z.string().regex(/^pop-shake:\d+$/),
  input: OrdinaryLayerPopShakeSchema,
  receipt: SecondShakeReceiptSchema,
  sourceDigest: z.hash('sha256'),
}).refine(row => row.id === 'pop-shake:' + row.receipt.startFrame &&
  row.receipt.startFrame === row.input.startFrame + row.input.waitFrames + row.input.entranceFrames +
    row.input.settleFrames + row.input.shakeFrames + row.input.betweenShakesFrames &&
  row.receipt.shakeFrames === row.input.shakeFrames &&
  row.receipt.keys[1].value === row.receipt.keys[0].value + row.input.secondShake &&
  row.receipt.keys[2].value === row.receipt.keys[0].value - row.input.secondShake,
'Performance record must match the original native second-shake parameters.');
export type OrdinaryPopShakeRecord = z.infer<typeof OrdinaryPopShakeRecordSchema>;
