import { z } from 'zod';
import { AnimationKeySchema, AnimationTargetRefSchema, animationTargetIdentity } from './animationCore';
import { TransformAnimationPropertySchema } from './animationKeys';

export const NativeCharacterAmplitudeEntrySchema = z.strictObject({
  target: AnimationTargetRefSchema,
  property: TransformAnimationPropertySchema,
  expectedKeys: z.array(AnimationKeySchema).min(3).max(100).refine(keys => keys.every((key, i) => !i || key.timeMs > keys[i - 1]!.timeMs)),
  factor: z.number().finite().nonnegative(),
});
export const NativeCharacterAmplitudeSchema = z.strictObject({
  entries: z.array(NativeCharacterAmplitudeEntrySchema).min(1).max(64),
  sequenceId: z.uuid().optional(),
  occurrenceId: z.uuid().optional(),
}).refine(input => !!input.sequenceId === !!input.occurrenceId &&
  new Set(input.entries.map(entry => animationTargetIdentity(entry.target) + ':' + entry.property)).size === input.entries.length);
export type NativeCharacterAmplitude = z.infer<typeof NativeCharacterAmplitudeSchema>;


export const PrivateCharacterSourceAmplitudeSchema = z.array(NativeCharacterAmplitudeEntrySchema).min(1).max(64).refine(entries =>
  entries.every(entry => entry.target.kind === 'character-part' || entry.target.kind === 'character-bone') &&
  new Set(entries.map(entry => animationTargetIdentity(entry.target) + ':' + entry.property)).size === entries.length);
export type PrivateCharacterSourceAmplitude = z.infer<typeof PrivateCharacterSourceAmplitudeSchema>;
