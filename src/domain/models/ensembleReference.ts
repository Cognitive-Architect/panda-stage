import { z } from 'zod';
import { IdSchema } from './common';
import { ActionReferenceRegionSchema, ActionReferenceSourceSchema } from './actionReference';

const Frame = z.number().int().nonnegative();
const Point = z.strictObject({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) });
const Mark = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('point'), frame: Frame, point: Point }),
  z.strictObject({ kind: z.literal('occluded'), frame: Frame }),
  z.strictObject({ kind: z.literal('missing'), frame: Frame }),
]);
const Subject = {
  region: ActionReferenceRegionSchema,
  regionFrame: Frame,
  marks: z.array(Mark).max(144).refine(marks => new Set(marks.map(mark => mark.frame)).size === marks.length,
    'Only one manual observation per subject and original frame.'),
};
const Handoffs = z.array(Frame).max(24).refine(frames => new Set(frames).size === frames.length);
export const EnsembleReferenceInputSchema = z.strictObject({
  assetId: IdSchema,
  expectedSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  firstFrame: Frame, lastFrame: Frame,
  primaryLayerId: IdSchema.optional(),
  subjects: z.array(z.strictObject({ layerId: IdSchema, ...Subject })).min(2).max(8),
  handoffFrames: Handoffs,
});
export type EnsembleReferenceInput = z.infer<typeof EnsembleReferenceInputSchema>;

/** Immutable media identity and manual evidence, not a second playback/animation owner. */
export const EnsembleReferenceSchema = z.strictObject({
  projectId: IdSchema,
  source: ActionReferenceSourceSchema,
  primarySlot: z.string().optional(),
  subjects: z.array(z.strictObject({ slot: z.string(), ...Subject })).min(2).max(8),
  handoffFrames: Handoffs,
  frameTimesMs: z.array(z.number().finite().nonnegative()).min(1).max(144),
}).refine(reference => reference.frameTimesMs.length === reference.source.lastFrame - reference.source.firstFrame + 1 &&
  reference.frameTimesMs.every((time, index, all) => index === 0 || time >= all[index - 1]!),
'Reference time samples must correspond to the selected original frames.');
export type EnsembleReference = z.infer<typeof EnsembleReferenceSchema>;

export function replaceEnsembleReferenceMark(
  marks: EnsembleReferenceInput['subjects'][number]['marks'],
  next: EnsembleReferenceInput['subjects'][number]['marks'][number],
) {
  return [...marks.filter(mark => mark.frame !== next.frame), next].sort((a, b) => a.frame - b.frame);
}
