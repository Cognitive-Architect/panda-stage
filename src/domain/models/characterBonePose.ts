import { z } from 'zod';
import { FiniteNumberSchema } from './common';
import { CHARACTER_PART_MAX_SCALE, CHARACTER_PART_MIN_SCALE } from '../constants';

/** Authored Bone pose deltas, never definition topology or rest geometry. */
export const CharacterBonePoseValuesSchema = z.strictObject({
  offsetX: FiniteNumberSchema.min(-1_000_000).max(1_000_000),
  offsetY: FiniteNumberSchema.min(-1_000_000).max(1_000_000),
  rotationDeg: FiniteNumberSchema,
  scaleX: FiniteNumberSchema.min(CHARACTER_PART_MIN_SCALE).max(CHARACTER_PART_MAX_SCALE),
  scaleY: FiniteNumberSchema.min(CHARACTER_PART_MIN_SCALE).max(CHARACTER_PART_MAX_SCALE),
});

export type CharacterBonePoseValues = Readonly<z.infer<typeof CharacterBonePoseValuesSchema>>;
