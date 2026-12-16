import { z } from 'zod';
import { NameSchema } from './common';

export const DirectorStyleId = z.string().trim().min(1).max(120);
export const DirectorStyleSchema = z.strictObject({
  id: DirectorStyleId, name: NameSchema,
  pace: z.number().finite().min(0.5).max(2),
  spacing: z.number().finite().min(0.45).max(2),
  cameraZoom: z.number().finite().min(1).max(2.5),
  reactionMs: z.number().int().min(0).max(900),
  intensity: z.number().finite().min(0).max(2.5),
  tailMs: z.number().int().min(0).max(2_000),
  composition: z.enum(['wide', 'speaker', 'reaction', 'offset']),
});
export type DirectorStyle = z.infer<typeof DirectorStyleSchema>;
export const DirectorBeatSchema = z.strictObject({
  ordinal: z.number().int().positive(),
  kind: z.enum(['emotion', 'conflict', 'turn', 'pause', 'punchline']),
  note: z.string().trim().max(240).optional(),
  pauseMs: z.number().int().min(0).max(3_000).optional(),
  importance: z.number().finite().min(0).max(2).optional(),
});
export const ScriptDirectionSchema = z.strictObject({
  styleId: DirectorStyleId,
  alternateStyleId: DirectorStyleId.optional(),
  keepTake: z.boolean().optional(),
  beats: z.array(DirectorBeatSchema).max(96).optional(),
});
export type ScriptDirection = z.infer<typeof ScriptDirectionSchema>;
export const ShotDirectionSchema = z.strictObject({
  style: DirectorStyleSchema, sourceKey: z.string().min(1).max(128),
  beats: z.array(DirectorBeatSchema).max(96).optional(),
  continuityWarnings: z.array(z.string().max(240)).max(16).optional(),
});
