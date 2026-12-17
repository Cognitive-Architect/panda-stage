import type { Project } from './project';
import type { Shot } from './shot';
import { z } from 'zod';
import { IdSchema, NameSchema } from './common';

const color = z.string().regex(/^#[\da-f]{6}$/iu);
const text = z.string().trim().min(1).max(500);
const publicKind = z.enum(['subtitle-text', 'subtitle-color', 'opacity', 'actor', 'audio-offset', 'audio-delay', 'emitter-color']);
export const CompositionParameterTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('subtitle-text'), dialogueId: IdSchema }),
  z.strictObject({ kind: z.literal('subtitle-color'), dialogueId: IdSchema }),
  z.strictObject({ kind: z.literal('opacity'), layerId: IdSchema }),
  z.strictObject({ kind: z.literal('actor'), layerId: IdSchema }),
  z.strictObject({ kind: z.literal('audio-offset'), clipId: IdSchema }),
  z.strictObject({ kind: z.literal('audio-delay'), clipId: IdSchema }),
  z.strictObject({ kind: z.literal('emitter-color'), layerId: IdSchema }),
  z.strictObject({ kind: z.literal('relay'), layerId: IdSchema, parameterId: IdSchema, valueKind: publicKind }),
]);
export const CompositionParameterSchema = z.strictObject({ id: IdSchema, name: NameSchema, target: CompositionParameterTargetSchema });
export const CompositionParameterValueSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('subtitle-text'), text }),
  z.strictObject({ kind: z.literal('subtitle-color'), color }),
  z.strictObject({ kind: z.literal('opacity'), opacity: z.number().finite().min(0).max(1) }),
  z.strictObject({ kind: z.literal('actor'), characterId: IdSchema }),
  z.strictObject({ kind: z.literal('audio-offset'), milliseconds: z.number().int().nonnegative().safe() }),
  z.strictObject({ kind: z.literal('audio-delay'), milliseconds: z.number().int().min(-120_000).max(120_000) }),
  z.strictObject({ kind: z.literal('emitter-color'), color }),
]);
export const CompositionParameterOverridesSchema = z.record(IdSchema, CompositionParameterValueSchema);
export type CompositionParameter = z.infer<typeof CompositionParameterSchema>;
export type CompositionParameterTarget = z.infer<typeof CompositionParameterTargetSchema>;
export type CompositionParameterValue = z.infer<typeof CompositionParameterValueSchema>;

export function compositionParameterKind(target: CompositionParameterTarget): CompositionParameterValue['kind'] {
  return target.kind === 'relay' ? target.valueKind : target.kind;
}

export function compositionTargetExists(content: Shot, target: CompositionParameterTarget, project?: Pick<Project, 'compositions'>): boolean {
  switch (target.kind) {
    case 'subtitle-text':
    case 'subtitle-color': return content.dialogues.some(line => line.id === target.dialogueId);
    case 'audio-offset': return content.audioClips.some(clip => clip.id === target.clipId);
    case 'audio-delay': return content.audioClips.some(clip => clip.id === target.clipId && clip.role !== 'dialogue');
    case 'emitter-color': return content.layers.some(layer => layer.id === target.layerId && Boolean(layer.particleEmitter));
    case 'relay': {
      const source = content.layers.find(layer => layer.id === target.layerId)?.source;
      const definition = source?.kind === 'composition' && project?.compositions?.find(row => row.id === source.compositionId);
      const parameter = definition && definition.parameters?.find(row => row.id === target.parameterId);
      return Boolean(parameter && compositionParameterKind(parameter.target) === target.valueKind);
    }
    case 'opacity': return content.layers.some(layer => layer.id === target.layerId);
    case 'actor': return content.layers.some(layer => layer.id === target.layerId && layer.source.kind === 'character');
  }
}
