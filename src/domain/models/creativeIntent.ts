import { z } from 'zod';
import { IdSchema, MillisecondsSchema, NameSchema } from './common';

const range = { id: IdSchema, name: NameSchema, startMs: MillisecondsSchema, endMs: MillisecondsSchema };

export const CreativeIntentSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...range, kind: z.enum(['bgm', 'sfx']) }),
  z.strictObject({ ...range, kind: z.literal('action'), layerId: IdSchema }),
]).refine(({ startMs, endMs }) => startMs < endMs, {
  path: ['endMs'], message: 'An arranged interval must have positive duration.',
});

/** A real editorial interval, not a fake media or motion resource. */
export type CreativeIntent = z.infer<typeof CreativeIntentSchema>;

export function validateCreativeIntents(
  owner: {
    durationMs: number;
    creativeIntents?: readonly CreativeIntent[];
    audioClips: readonly { id: string }[];
    timelineEvents: readonly { id: string }[];
    layers: readonly { id: string; source: { kind: string }; creativeActionBindings?: readonly { id: string }[] }[];
  },
  context: z.RefinementCtx,
): void {
  const ids = new Set([...owner.audioClips, ...owner.timelineEvents].map(({ id }) => id));
  owner.layers.forEach(layer => layer.creativeActionBindings?.forEach(binding => ids.add(binding.id)));
  const characters = new Set(owner.layers.filter(({ source }) => source.kind === 'character').map(({ id }) => id));
  owner.creativeIntents?.forEach((intent, index) => {
    if (ids.has(intent.id)) context.addIssue({
      code: 'custom', path: ['creativeIntents', index, 'id'], message: 'The interval ID is already in use.',
    });
    ids.add(intent.id);
    if (intent.endMs > owner.durationMs) context.addIssue({
      code: 'custom', path: ['creativeIntents', index, 'endMs'], message: 'The interval exceeds the Shot duration.',
    });
    if (intent.kind === 'action' && !characters.has(intent.layerId)) context.addIssue({
      code: 'custom', path: ['creativeIntents', index, 'layerId'], message: 'The intent needs a Character Layer in this Shot.',
    });
  });
}
