import { z } from 'zod';
import { ProjectSchema } from '../domain/models/project';
import { GENESIS_ACTOR_COLORS, GENESIS_ACTOR_TEMPLATES } from '../domain/services/GenesisActorService';
import { AssetImportProjectRequestSchema } from './asset-import-api';

export const GenesisActorRequestSchema = AssetImportProjectRequestSchema.extend({
  operationId: z.uuid(),
  openInstanceId: z.number().int().positive(),
  checkOnly: z.boolean().optional(),
  actor: z.object({
    name: z.string().trim().min(1).max(100),
    template: z.enum(GENESIS_ACTOR_TEMPLATES),
    color: z.enum(GENESIS_ACTOR_COLORS),
    placeholder: z.boolean(),
  }).strict(),
}).strict();

export const GenesisActorResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), characterId: z.uuid(), operationId: z.uuid(),
    savedRevision: z.number().int().nonnegative(), project: ProjectSchema }).strict(),
  z.object({ ok: z.literal(false), message: z.string(), uncertain: z.boolean().optional() }).strict(),
]);

export type GenesisActorRequest = z.infer<typeof GenesisActorRequestSchema>;
export type GenesisActorResponse = z.infer<typeof GenesisActorResponseSchema>;
