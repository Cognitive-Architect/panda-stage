import { z } from 'zod';

const IdSchema = z.string().uuid();
export const ResourceLibraryModeSchema = z.enum(['follow', 'frozen', 'independent']);
export const DEFAULT_RESOURCE_LIBRARY_MODE = 'follow' as const;
export const ResourceLibraryBindingSchema = z.strictObject({
  entryId: IdSchema, versionId: IdSchema, mode: ResourceLibraryModeSchema,
  /** Local appearance choices survive even if a release temporarily matches them. */
  localOverrideSlots: z.array(z.string().trim().min(1).max(160)).optional(),
  /** Only slots that could not advance retain their older comparison baseline. */
  pendingSlots: z.record(z.string().trim().min(1).max(160), IdSchema).optional(),
});
export type ResourceLibraryMode = z.infer<typeof ResourceLibraryModeSchema>;
export type ResourceLibraryBinding = z.infer<typeof ResourceLibraryBindingSchema>;

export const ResourceLibraryResourceKindSchema = z.enum([
  'character', 'image', 'audio', 'animation', 'shot-template', 'whole-shot', 'shared-scene', 'composition',
  'animation-segment', 'motion-preset', 'action-recipe', 'universal-motion', 'character-action', 'character-pose', 'character-skin',
]);
export type ResourceLibraryResourceKind = z.infer<typeof ResourceLibraryResourceKindSchema>;
export const NativeResourceLibraryKindSchema = ResourceLibraryResourceKindSchema.exclude(['character']);
export type NativeResourceLibraryKind = z.infer<typeof NativeResourceLibraryKindSchema>;
export const NativeResourceLibraryInstallationSchema = ResourceLibraryBindingSchema.omit({ pendingSlots: true, localOverrideSlots: true }).extend({
  id: IdSchema, kind: NativeResourceLibraryKindSchema, sourceId: IdSchema, targetId: IdSchema, actorId: IdSchema.optional(),
  sourceMemberIds: z.array(IdSchema).optional(),
  installedSignature: z.string().regex(/^[a-f0-9]{64}$/),
  actorBinding: z.strictObject({ characterId: IdSchema, partMap: z.record(IdSchema, IdSchema),
    boneMap: z.record(IdSchema, IdSchema).optional() }).optional(),
});
export type NativeResourceLibraryInstallation = z.infer<typeof NativeResourceLibraryInstallationSchema>;

/**
 * Minimal cross-project import provenance stored optionally on imported
 * Animation and Character definitions.
 *
 * This metadata locates candidate target definitions and records exact
 * source -> target internal part/action identity correspondences so repeat
 * imports can evaluate reuse without scanning or hashing the whole project.
 * Compatibility is ALWAYS verified against live definitions and their actual
 * dependency closure before reuse is permitted.
 */
export const ResourceImportProvenanceSchema = z
  .object({
    sourceProjectId: IdSchema,
    sourceDefinitionId: IdSchema,
    /** Exact name assigned at import time so auto-numbered names remain distinguishable from user renames. */
    importedName: z.string().trim().min(1).max(300).optional(),
    /** Source -> target partId correspondence captured for adaptive-parts characters. */
    partIdMap: z.record(IdSchema, IdSchema).optional(),
    /** Source -> target actionId correspondence captured for characters with actions. */
    actionIdMap: z.record(IdSchema, IdSchema).optional(),
    /** An installed portable release; its local asset copies never require the library to be mounted. */
    library: ResourceLibraryBindingSchema.optional(),
  })
  .strict();
