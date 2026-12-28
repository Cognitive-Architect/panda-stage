import { GaitRhythmSourceSchema } from '../domain/models/gaitRhythm';
import { z } from 'zod';
import { AssetSchema, ImageAssetSchema, ImageAssetUsageSchema } from '../domain/models/asset';
import { BorrowedRigSchema, CharacterSchema, VoiceProfileSchema } from '../domain/models/character';
import { ProjectAnimationDefinitionSchema } from '../domain/models/animation';
import { ProjectSchema } from '../domain/models/project';

const IdSchema = z.string().uuid();
const NonEmptyPathSchema = z.string().trim().min(1).max(4_096);
const NonNegativeIntSchema = z.number().int().nonnegative();

export const ProjectResourceImportItemKindSchema = z.enum([
  'character',
  'animation',
  'image',
  'audio',
  'shot-template',
  'whole-shot',
  'composition',
  'shared-scene',
  'animation-segment',
  'motion-preset',
  'action-recipe',
  'character-action',
  'character-pose',
  'character-skin',
  'universal-motion',
]);

export const ProjectResourceImportSelectionSchema = z
  .object({
    kind: ProjectResourceImportItemKindSchema,
    id: IdSchema,
    templateMode: z.enum(['instantiate', 'retain']).optional(),
    gaitRhythmSource: GaitRhythmSourceSchema.optional(),
    motionOnly: z.boolean().optional(),
    dialogueOverrides: z.array(z.strictObject({
      dialogueId: IdSchema, text: z.string().trim().min(1).max(10_000),
      voice: z.enum(['keep', 'clear']),
    })).min(1).max(32).refine(rows => new Set(rows.map(row => row.dialogueId)).size === rows.length).optional(),
    actorOverrides: z.array(z.strictObject({
      layerId: IdSchema, characterId: IdSchema, voice: z.enum(['keep', 'clear']),
    })).min(1).max(8).refine(rows => new Set(rows.map(row => row.layerId)).size === rows.length).optional(),
    actionTarget: z.strictObject({ characterId: IdSchema, partMap: z.record(IdSchema, IdSchema),
      boneMap: z.record(IdSchema, IdSchema).optional() }).optional(),
  })
  .strict().refine(item => item.templateMode === undefined || item.kind === 'shot-template',
    'templateMode applies only to Shot templates.')
  .refine(item => item.gaitRhythmSource === undefined || item.kind === 'character-action',
    'gaitRhythmSource applies only to Character Actions.')
  .refine(item => item.motionOnly === undefined || item.kind === 'character-action',
    'motionOnly applies only to Character Actions.')
  .refine(item => item.dialogueOverrides === undefined || item.kind === 'whole-shot',
    'dialogueOverrides applies only to complete Shots.')
  .refine(item => item.actorOverrides === undefined || item.kind === 'whole-shot',
    'actorOverrides applies only to complete Shots.')
  .refine(item => (['character-action', 'character-pose', 'character-skin'].includes(item.kind)) === Boolean(item.actionTarget), 'Specify a Character target for an action, pose or skin.');
export type ProjectResourceImportSelection = z.infer<
  typeof ProjectResourceImportSelectionSchema
>;

export const ProjectResourceImportOptionSchema = z
  .object({
    id: IdSchema,
    kind: ProjectResourceImportItemKindSchema,
    name: z.string().trim().min(1).max(300),
    mode: z.enum(['single-image', 'composite', 'adaptive-parts']).optional(),
    animationKind: z.enum(['fla-graphic', 'frame-sequence']).optional(),
    usage: ImageAssetUsageSchema.optional(),
    dependencyAssetCount: NonNegativeIntSchema,
    dependencyAnimationCount: NonNegativeIntSchema,
    dependencyMotionPresetCount: NonNegativeIntSchema.optional(),
    sourceCharacterId: IdSchema.optional(),
    requiredPartIds: z.array(IdSchema).optional(),
    requiredBoneIds: z.array(IdSchema).optional(),
    sourcePartNames: z.record(IdSchema, z.string()).optional(),
    sourceBoneNames: z.record(IdSchema, z.string()).optional(),
    requiredTargetBindingCount: NonNegativeIntSchema.optional(),
    hasNameConflict: z.boolean(),
    supported: z.boolean(),
    reason: z.string().trim().min(1).max(500).optional(),
    /** Present for `shot-template` options: the snapshot's Shot duration. */
    durationMs: NonNegativeIntSchema.optional(),
    /** Present for `shot-template` options: retained structure layer count. */
    layerCount: NonNegativeIntSchema.optional(),
    /** Present for `shot-template` options: retained audio clip count. */
    audioClipCount: NonNegativeIntSchema.optional(),
  })
  .strict();
export type ProjectResourceImportOption = z.infer<
  typeof ProjectResourceImportOptionSchema
>;

export const ProjectResourceImportNameConflictSchema = z
  .object({
    kind: z.enum(['character', 'animation']),
    sourceName: z.string().trim().min(1).max(300),
    resolvedName: z.string().trim().min(1).max(300),
  })
  .strict();

export const ProjectResourceImportReuseChoiceSchema = z
  .object({
    kind: z.enum(['character', 'animation']),
    sourceId: IdSchema,
    targetId: IdSchema,
  })
  .strict();
export type ProjectResourceImportReuseChoice = z.infer<
  typeof ProjectResourceImportReuseChoiceSchema
>;

export const ProjectResourceImportReusableDefinitionSchema = z
  .object({
    kind: z.enum(['character', 'animation']),
    sourceId: IdSchema,
    sourceName: z.string().trim().min(1).max(300),
    targetId: IdSchema,
    targetName: z.string().trim().min(1).max(300),
  })
  .strict();

export const ProjectResourceImportReuseDiagnosticSchema = z
  .object({
    kind: z.enum(['character', 'animation']),
    sourceId: IdSchema,
    sourceName: z.string().trim().min(1).max(300),
    targetId: IdSchema.optional(),
    targetName: z.string().trim().min(1).max(300).optional(),
    code: z.enum([
      'TARGET_MODIFIED',
      'SOURCE_OR_DEPENDENCY_CHANGED',
      'INTERNAL_IDENTITY_AMBIGUOUS',
      'MULTIPLE_TARGET_CANDIDATES',
      'NAME_ONLY_MATCH',
      'DISK_ASSET_UNVERIFIED',
    ]),
    reason: z.string().trim().min(1).max(500),
  })
  .strict();

export const ProjectResourceImportErrorCodeSchema = z.enum([
  'PROJECT_RESOURCE_SOURCE_INVALID',
  'PROJECT_RESOURCE_SOURCE_EQUALS_TARGET',
  'PROJECT_RESOURCE_SELECTION_STALE',
  'PROJECT_RESOURCE_SELECTION_UNSUPPORTED',
  'PROJECT_RESOURCE_TARGET_STALE',
  'PROJECT_RESOURCE_ROLLBACK_FAILED',
  'PROJECT_RESOURCE_OPERATION_FAILED',
]);
export type ProjectResourceImportErrorCode = z.infer<
  typeof ProjectResourceImportErrorCodeSchema
>;

export const ProjectResourceImportErrorSchema = z
  .object({
    code: ProjectResourceImportErrorCodeSchema,
    message: z.string().trim().min(1).max(2_000),
    projectRoot: NonEmptyPathSchema,
    currentProject: ProjectSchema.optional(),
    currentRevision: NonNegativeIntSchema.optional(),
    residualPaths: z.array(NonEmptyPathSchema).max(500).optional(),
  })
  .strict();
export type ProjectResourceImportError = z.infer<
  typeof ProjectResourceImportErrorSchema
>;

/** Recovery facts from the official cross-project import commit. */
export const ProjectResourceImportRecoverySchema = z.strictObject({
  reason: z.enum(['rollback', 'unknown']),
  residualPaths: ProjectResourceImportErrorSchema.shape.residualPaths,
});
export type ProjectResourceImportRecovery = z.infer<typeof ProjectResourceImportRecoverySchema>;

export const ProjectResourceImportChooseRequestSchema = z
  .object({
    projectRoot: NonEmptyPathSchema,
    project: ProjectSchema,
    baseRevision: NonNegativeIntSchema,
    openInstanceId: NonNegativeIntSchema.optional(),
    forAppearance: z.boolean().optional(),
  })
  .strict();
export type ProjectResourceImportChooseRequest = z.infer<
  typeof ProjectResourceImportChooseRequestSchema
>;

export const ProjectResourceImportChooseResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      status: z.literal('cancelled'),
    })
    .strict(),
  z
    .object({
      ok: z.literal(true),
      status: z.literal('selected'),
      sourceToken: IdSchema,
      sourceProjectName: z.string().trim().min(1).max(300),
      items: z.array(ProjectResourceImportOptionSchema).max(2_000),
      recommendedResource: ProjectResourceImportSelectionSchema.optional(),
      preferVerifiedAssetReuse: z.literal(true).optional(),
      appearanceImages: z.array(ImageAssetSchema).optional(),
      appearanceRoles: z.array(z.strictObject({
        id: IdSchema, name: z.string(), whole: IdSchema.optional(), rig: BorrowedRigSchema.optional(),
        parts: z.array(z.strictObject({ semanticId: z.string(), imageId: IdSchema })),
      })).optional(),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      error: ProjectResourceImportErrorSchema,
    })
    .strict(),
]);
export type ProjectResourceImportChooseResponse = z.infer<
  typeof ProjectResourceImportChooseResponseSchema
>;

export const ProjectResourceImportPreviewRequestSchema = z
  .object({
    projectRoot: NonEmptyPathSchema,
    project: ProjectSchema,
    baseRevision: NonNegativeIntSchema,
    openInstanceId: NonNegativeIntSchema.optional(),
    sourceToken: IdSchema,
    resources: z.array(ProjectResourceImportSelectionSchema).max(100),
    reuseIdenticalAssets: z.boolean().optional(),
    reuseDefinitions: z
      .array(ProjectResourceImportReuseChoiceSchema)
      .optional(),
  })
  .strict();
export type ProjectResourceImportPreviewRequest = z.infer<
  typeof ProjectResourceImportPreviewRequestSchema
>;

export const ProjectResourceImportPreviewResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      selectedCount: NonNegativeIntSchema,
      characterCount: NonNegativeIntSchema,
      animationCount: NonNegativeIntSchema,
      assetCount: NonNegativeIntSchema,
      templateCount: NonNegativeIntSchema.optional(),
      wholeShotCount: NonNegativeIntSchema.optional(),
      animationSegmentCount: NonNegativeIntSchema.optional(),
      motionPresetCount: NonNegativeIntSchema.optional(),
      actionRecipeCount: NonNegativeIntSchema.optional(),
      actionPlans: z.array(z.strictObject({ sourceId: IdSchema, characterId: IdSchema,
        name: z.string(), partMap: z.record(IdSchema, IdSchema), boneMap: z.record(IdSchema, IdSchema).optional(),
        reusedActionId: IdSchema.optional() })).optional(),
      retainedTemplateCount: NonNegativeIntSchema.optional(),
      instantiatedShotCount: NonNegativeIntSchema.optional(),
      retainedTemplates: z.array(z.strictObject({ sourceId: IdSchema,
        sourceName: z.string().min(1).max(200), proposedName: z.string().min(1).max(200) })).max(100).optional(),
      subtitleStyleCount: NonNegativeIntSchema.optional(),
      reusableAssetCount: NonNegativeIntSchema,
      newFileCount: NonNegativeIntSchema,
      reusedCharacterCount: NonNegativeIntSchema.optional(),
      reusedAnimationCount: NonNegativeIntSchema.optional(),
      reusableDefinitions: z
        .array(ProjectResourceImportReusableDefinitionSchema)
        .optional(),
      /** Definitions that survived dependency-closure checks and will actually be reused. */
      effectiveReusedDefinitions: z
        .array(ProjectResourceImportReusableDefinitionSchema)
        .optional(),
      reuseDiagnostics: z
        .array(ProjectResourceImportReuseDiagnosticSchema)
        .optional(),
      nameConflicts: z.array(ProjectResourceImportNameConflictSchema).max(500),
      issues: z.array(z.string().trim().min(1).max(500)),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      error: ProjectResourceImportErrorSchema,
    })
    .strict(),
]);
export type ProjectResourceImportPreviewResponse = z.infer<
  typeof ProjectResourceImportPreviewResponseSchema
>;

export const ProjectResourceImportContinuationSchema = z.strictObject({
  sourceToken: IdSchema,
  sourceProjectName: z.string().trim().min(1).max(300),
  items: z.array(ProjectResourceImportOptionSchema).max(2_000),
});
export type ProjectResourceImportContinuation = z.infer<typeof ProjectResourceImportContinuationSchema>;

export const ProjectResourceImportVisualRequestSchema = z.strictObject({
  projectRoot: NonEmptyPathSchema,
  sourceToken: IdSchema,
  resource: ProjectResourceImportSelectionSchema,
});
export type ProjectResourceImportVisualRequest = z.infer<typeof ProjectResourceImportVisualRequestSchema>;
export const ProjectResourceImportVisualResponseSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true),
    bytes: z.instanceof(Uint8Array).refine((bytes) => bytes.byteLength > 0 && bytes.byteLength <= 16 * 1024 * 1024),
    mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/svg+xml']),
    visual: z.enum(['direct', 'dependency']),
  }),
  z.strictObject({ ok: z.literal(false), message: z.string().trim().min(1).max(500) }),
]);
export type ProjectResourceImportVisualResponse = z.infer<typeof ProjectResourceImportVisualResponseSchema>;

export const ProjectResourceImportApplyRequestSchema = z
  .object({
    projectRoot: NonEmptyPathSchema,
    project: ProjectSchema,
    baseRevision: NonNegativeIntSchema,
    openInstanceId: NonNegativeIntSchema.optional(),
    sourceToken: IdSchema,
    continueSource: z.boolean().optional(),
    expectedSourceProjectId: IdSchema.optional(),
    expectedSourceRoot: NonEmptyPathSchema.optional(),
    expectedSourceUpdatedAt: z.string().datetime().optional(),
    resources: z.array(ProjectResourceImportSelectionSchema).min(1).max(100),
    reuseIdenticalAssets: z.boolean().optional(),
    reuseDefinitions: z
      .array(ProjectResourceImportReuseChoiceSchema)
      .optional(),
  })
  .strict();
export type ProjectResourceImportApplyRequest = z.infer<
  typeof ProjectResourceImportApplyRequestSchema
>;

export const ProjectResourceImportApplyResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      status: z.literal('completed'),
      projectRoot: NonEmptyPathSchema,
      projectId: IdSchema,
      openInstanceId: NonNegativeIntSchema.optional(),
      project: ProjectSchema,
      baseRevision: NonNegativeIntSchema,
      savedRevision: NonNegativeIntSchema,
      sourceProjectName: z.string().trim().min(1).max(300),
      continuation: ProjectResourceImportContinuationSchema.optional(),
      sourceProjectId: IdSchema.optional(),
      sourceProjectUpdatedAt: z.string().datetime().optional(),
      importedAssets: z.array(AssetSchema),
      reusedAssetIds: z.array(IdSchema),
      /** Actual copies caused by disk verification failure, not preview estimates. */
      degradedAssetReuseCount: NonNegativeIntSchema.optional(),
      importedAnimations: z.array(ProjectAnimationDefinitionSchema),
      reusedAnimationIds: z.array(IdSchema).optional(),
      importedCharacters: z.array(CharacterSchema),
      reusedCharacterIds: z.array(IdSchema).optional(),
      importedVoiceProfiles: z.array(VoiceProfileSchema),
      /** Shots instantiated from selected cross-project Shot templates. */
      createdShotIds: z.array(IdSchema).optional(),
      shotTemplateResults: z.array(z.strictObject({
        sourceId: IdSchema, targetId: IdSchema, mode: z.enum(['instantiate', 'retain']),
      })).max(100).optional(),
      importedShotTemplateIds: z.array(IdSchema).optional(),
      compositionResults: z.array(z.strictObject({ sourceId: IdSchema, targetId: IdSchema })).optional(),
      wholeShotResults: z.array(z.strictObject({ sourceId: IdSchema, targetId: IdSchema })).max(100).optional(),
      importedAnimationSegmentIds: z.array(IdSchema).optional(),
      importedMotionPresetIds: z.array(IdSchema).optional(),
      importedActions: z.array(z.strictObject({ sourceId: IdSchema, characterId: IdSchema, actionId: IdSchema, reused: z.literal(true).optional() })).optional(),
      importedActionRecipeIds: z.array(IdSchema).optional(),
      nameConflicts: z.array(ProjectResourceImportNameConflictSchema).max(500),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      error: ProjectResourceImportErrorSchema,
    })
    .strict(),
]);
export type ProjectResourceImportApplyResponse = z.infer<
  typeof ProjectResourceImportApplyResponseSchema
>;
