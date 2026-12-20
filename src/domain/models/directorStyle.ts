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
const DirectorExchangeActor = z.string().trim().min(1).max(120);
const DirectorExchangeTarget = z.strictObject({
  actor: DirectorExchangeActor,
  delayMs: z.int().min(0).max(2_000).optional(),
  amount: z.number().finite().min(0.1).max(1).optional(),
});
const DirectorExchangeSchema = z.strictObject({
  ordinal: z.int().positive(), listener: DirectorExchangeTarget,
  observers: z.array(DirectorExchangeTarget).max(4).optional(),
  still: z.array(DirectorExchangeActor).max(5).optional(),
});
export const DirectorIntentSchema = z.strictObject({
  focus: z.string().trim().min(1).max(240),
  mood: z.enum(['comic', 'restrained', 'tense', 'neutral']).optional(),
  rhythm: z.enum(['snappy', 'balanced', 'patient']).optional(),
  blocks: z.array(z.number().int().positive()).min(1).max(96).optional(),
  ordinals: z.array(z.number().int().positive()).min(1).max(96).optional(),
  roles: z.array(z.strictObject({
    actor: z.string().trim().min(1).max(120),
    mode: z.enum(['accent', 'lean', 'retain']),
    amount: z.number().finite().min(0.1).max(2).optional(),
  })).max(16).optional(),
  preserve: z.array(z.enum(['camera', 'blocking', 'audio', 'dialogue'])).max(4).optional(),
  simplify: z.array(z.enum(['reaction-tail', 'extra-reactions'])).max(2).optional(),
  exchanges: z.array(DirectorExchangeSchema).min(1).max(32)
    .refine(rows => new Set(rows.map(row => row.ordinal)).size === rows.length, 'Each exchange needs a distinct line.').optional(),
});
export type DirectorIntent = z.infer<typeof DirectorIntentSchema>;
export const DirectorCameraModeSchema = z.enum(['style', 'keep-native']);
const cameraChoice = z.strictObject({ block: z.int().positive(), mode: DirectorCameraModeSchema });
const cameraChoices = z.strictObject({
  episode: DirectorCameraModeSchema.optional(),
  shots: z.array(cameraChoice).max(96).refine(rows => new Set(rows.map(row => row.block)).size === rows.length,
    'Each block may have one camera choice.').optional(),
  current: cameraChoice.optional(),
});
export const ScriptDirectionSchema = z.strictObject({
  styleId: DirectorStyleId,
  alternateStyleId: DirectorStyleId.optional(),
  keepTake: z.boolean().optional(),
  intent: DirectorIntentSchema.optional(),
  beats: z.array(DirectorBeatSchema).max(96).optional(),
  cameraChoices: cameraChoices.optional(),
});
export type ScriptDirection = z.infer<typeof ScriptDirectionSchema>;
export const ShotDirectionSchema = z.strictObject({
  style: DirectorStyleSchema, sourceKey: z.string().min(1).max(128),
  beats: z.array(DirectorBeatSchema).max(96).optional(),
  intent: DirectorIntentSchema.optional(),
  cameraDecision: z.strictObject({ mode: DirectorCameraModeSchema,
    source: z.enum(['current', 'shot', 'episode', 'style']), generated: z.boolean() }).optional(),
  continuityWarnings: z.array(z.string().max(240)).max(16).optional(),
});
