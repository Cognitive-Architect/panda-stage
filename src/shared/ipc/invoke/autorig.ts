import { z } from 'zod';
import { CharacterBitmapSkinSchema } from '../../../domain/models/characterBitmapSkin';
import { CharacterBoneRestLocalSchema } from '../../../domain/models/character';
import { CharacterSemanticSlotSchema } from '../../../domain/models/universalMotion';
import { ProjectSchema } from '../../../domain/models/project';
import { LibraryPsdSourceSchema, PsdLayerPathsSchema, SelectedSourceVersionSchema } from '../../asset-import-api';
import { IPC_CHANNELS } from '../channels';
import type { InvokeContract } from '../invoke-contract';

const ProjectRootSchema = z.string().trim().min(1).max(32_767);
const PointSchema = z.strictObject({ x: z.number().finite(), y: z.number().finite() });
const RectSchema = z.strictObject({
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().finite().positive(),
  height: z.number().finite().positive(),
});

const PlannedBoneSummarySchema = z.strictObject({
  key: z.string(),
  name: z.string(),
  semanticSlot: CharacterSemanticSlotSchema.optional(),
  parentKey: z.string().nullable(),
  partId: z.string().optional(),
  existingBoneId: z.uuid().optional(),
  restLocal: CharacterBoneRestLocalSchema,
  worldHead: PointSchema,
  worldTail: PointSchema,
  length: z.number().finite(),
  minDeg: z.number().finite().optional(),
  maxDeg: z.number().finite().optional(),
  inheritRotation: z.boolean().optional(),
  status: z.enum(['detected', 'inferred', 'missing', 'uncertain', 'manual']),
  confidence: z.number().finite(),
  preserved: z.boolean(),
  skipped: z.boolean().optional(),
});

const SplitPartSummarySchema = z.strictObject({
  partKey: z.string(),
  boneKey: z.string(),
  slot: CharacterSemanticSlotSchema,
  displayName: z.string(),
  drawOrder: z.number().int(),
  crop: RectSchema,
  visiblePixelCount: z.number().int().nonnegative(),
  inpaintedPixelCount: z.number().int().nonnegative(),
  inpaintStatus: z.enum(['none', 'exact', 'inferred', 'uncertain']),
  previewDataUrl: z.string().max(524_288).optional(),
});

const PersonSummarySchema = z.strictObject({
  personIndex: z.number().int().nonnegative(),
  bounds: z.strictObject({
    minX: z.number().finite(),
    minY: z.number().finite(),
    maxX: z.number().finite(),
    maxY: z.number().finite(),
    width: z.number().finite(),
    height: z.number().finite(),
    cx: z.number().finite(),
    cy: z.number().finite(),
  }),
  pixelCount: z.number().int().nonnegative(),
  areaRatio: z.number().finite(),
});

export const AutoRigDraftSummarySchema = z.strictObject({
  draftId: z.uuid(),
  kind: z.enum(['part-rig', 'image-rig', 'image-split', 'bitmap-skin']),
  status: z.enum(['queued', 'running', 'completed', 'cancelled', 'failed']),
  progressPhase: z.enum(['queued', 'decoding', 'recognizing', 'splitting', 'done']).optional(),
  error: z.string().optional(),
  projectId: z.uuid(),
  expectedRevision: z.number().int().nonnegative(),
  sourceAssetId: z.uuid().optional(),
  characterId: z.uuid().optional(),
  backend: z.enum(['silhouette-cv', 'onnx+silhouette']).optional(),
  hasTransparency: z.boolean().optional(),
  detectedChibi: z.boolean().optional(),
  detectedPoseKind: z.enum(['standing', 'sitting', 'side-view', 'asymmetric']).optional(),
  facing: z.enum(['front', 'back', 'left', 'right']).optional(),
  detectedPersons: z.array(PersonSummarySchema).optional(),
  selectedPersonIndex: z.number().int().nonnegative().optional(),
  bones: z.array(PlannedBoneSummarySchema),
  splitParts: z.array(SplitPartSummarySchema).optional(),
  warnings: z.array(z.string()),
  committedCharacterId: z.uuid().optional(),
});

const PrepareImageRequestSchema = z.strictObject({
  projectRoot: ProjectRootSchema,
  project: ProjectSchema,
  sourceAssetId: z.uuid(),
  characterId: z.uuid().optional(),
  expectedRevision: z.number().int().nonnegative(),
  personIndex: z.number().int().nonnegative().optional(),
  facing: z.enum(['front', 'back', 'left', 'right']).optional(),
  template: z.enum(['standard-humanoid', 'chibi', 'custom']).optional(),
  alphaThreshold: z.number().int().min(1).max(254).optional(),
  backgroundTolerance: z.number().min(1).max(200).optional(),
  foregroundRect: RectSchema.optional(),
  includeRects: z.array(RectSchema).max(32).optional(),
  excludeRects: z.array(RectSchema).max(32).optional(),
  includeSplitPreview: z.boolean().optional(),
  underlapRadiusPx: z.number().int().min(0).max(48).optional(),
  enableInpainting: z.boolean().optional(),
});

export const autorigInvoke = {
  runtimeStatus: {
    channel: IPC_CHANNELS.AUTORIG_RUNTIME_STATUS,
    request: z.strictObject({}),
    response: z.strictObject({
      onnxRuntimeAvailable: z.boolean(),
      executionProvider: z.enum(['cpu', 'none']),
      modelsDir: z.string(),
      poseModelPath: z.string().nullable(),
      poseModelKind: z.string().nullable().optional(),
      foregroundModelPath: z.string().nullable(),
      inpaintModelPath: z.string().nullable(),
    }),
  },
  importLayeredPsd: {
    channel: IPC_CHANNELS.AUTORIG_IMPORT_PSD,
    request: z.strictObject({
      projectRoot: ProjectRootSchema, project: ProjectSchema, shotId: z.uuid(),
      baseRevision: z.number().int().nonnegative(), openInstanceId: z.number().int().nonnegative(),
      operationId: z.uuid(), checkOnly: z.literal(true).optional(), name: z.string().trim().min(1).max(48).optional(),
      sourcePath: z.string().trim().min(1).max(32_767).optional(),
      librarySource: LibraryPsdSourceSchema.optional(),
      expectedSourceVersion: SelectedSourceVersionSchema.optional(), layerPaths: PsdLayerPathsSchema.optional(), appendLayerId: z.uuid().optional(),
    }),
    response: z.discriminatedUnion('ok', [z.strictObject({
      ok: z.literal(true), operationId: z.uuid(), project: ProjectSchema, savedRevision: z.number().int().nonnegative(),
      characterId: z.uuid(), layerId: z.uuid(), matchedSlots: z.array(z.string()), skinPartIds: z.array(z.uuid()), warnings: z.array(z.string()),
      omitted: z.array(z.strictObject({ name: z.string(), reason: z.string() })),
    }), z.strictObject({ ok: z.literal(false), message: z.string(), uncertain: z.literal(true).optional() })]).nullable(),
  },
  prepareImage: {
    channel: IPC_CHANNELS.AUTORIG_PREPARE_IMAGE,
    request: PrepareImageRequestSchema,
    response: AutoRigDraftSummarySchema,
  },
  startImageJob: {
    channel: IPC_CHANNELS.AUTORIG_START_IMAGE_JOB,
    request: PrepareImageRequestSchema,
    response: AutoRigDraftSummarySchema,
  },
  retryJob: {
    channel: IPC_CHANNELS.AUTORIG_RETRY_JOB,
    request: z.strictObject({
      draftId: z.uuid(),
      project: ProjectSchema,
    }),
    response: AutoRigDraftSummarySchema,
  },
  editDraft: {
    channel: IPC_CHANNELS.AUTORIG_EDIT_DRAFT,
    request: z.strictObject({
      draftId: z.uuid(),
      personIndex: z.number().int().nonnegative().optional(),
      jointEdits: z.array(z.strictObject({
        key: z.string().min(1).max(128),
        worldHead: PointSchema.optional(),
        worldTail: PointSchema.optional(),
        semanticSlot: CharacterSemanticSlotSchema.optional(),
        name: z.string().trim().min(1).max(64).optional(),
        skip: z.boolean().optional(),
      })).max(64).optional(),
      recomputeSplit: z.boolean().optional(),
      underlapRadiusPx: z.number().int().min(0).max(48).optional(),
      enableInpainting: z.boolean().optional(),
      drawOrderOverrides: z.record(z.string(), z.number().int().min(-1000).max(1000)).optional(),
      maskOverrides: z.record(z.string(), z.array(RectSchema).max(32)).optional(),
      maskExcludes: z.record(z.string(), z.array(RectSchema).max(32)).optional(),
      regeneratePartSlot: CharacterSemanticSlotSchema.optional(),
      restorePartSlot: CharacterSemanticSlotSchema.optional(),
    }),
    response: AutoRigDraftSummarySchema,
  },
  inspectDraft: {
    channel: IPC_CHANNELS.AUTORIG_INSPECT_DRAFT,
    request: z.strictObject({ draftId: z.uuid() }),
    response: AutoRigDraftSummarySchema.nullable(),
  },
  applyImage: {
    channel: IPC_CHANNELS.AUTORIG_APPLY_IMAGE,
    request: z.strictObject({
      draftId: z.uuid(),
      project: ProjectSchema,
      characterName: z.string().trim().min(1).max(64).optional(),
      attachBitmapSkin: z.boolean().optional(),
      bitmapSkinMode: z.enum(['flexible', 'rigid-hybrid']).optional(),
      mode: z.enum(['supplement', 'rebind']).optional(),
      operationId: z.string().trim().min(1).max(128).optional(),
      forceNew: z.boolean().optional(),
    }),
    response: z.strictObject({
      project: ProjectSchema,
      characterId: z.uuid(),
      primaryPartId: z.uuid(),
      sourceAssetId: z.uuid().optional(),
      boneIds: z.array(z.uuid()),
      plannedBones: z.array(PlannedBoneSummarySchema),
      mode: z.enum(['supplement', 'rebind']),
      skinId: z.uuid().optional(),
      generatedSkin: CharacterBitmapSkinSchema.optional(),
      alreadyCommitted: z.boolean().optional(),
    }),
  },
  materializeSplit: {
    channel: IPC_CHANNELS.AUTORIG_MATERIALIZE_SPLIT,
    request: z.strictObject({
      draftId: z.uuid(),
      projectRoot: ProjectRootSchema,
      project: ProjectSchema,
      baseRevision: z.number().int().nonnegative(),
      openInstanceId: z.number().int().nonnegative().optional(),
      operationId: z.string().trim().min(1).max(128).optional(),
      forceNew: z.boolean().optional(),
      characterName: z.string().trim().min(1).max(64).optional(),
      extractOnly: z.boolean().optional(),
      bindSkeleton: z.boolean().optional(),
    }),
    response: z.strictObject({
      project: ProjectSchema,
      savedRevision: z.number().int().nonnegative(),
      assetIds: z.array(z.uuid()),
      characterId: z.uuid().optional(),
      boneIds: z.array(z.uuid()).optional(),
      alreadyCommitted: z.boolean().optional(),
    }),
  },
  replaceSplitPart: {
    channel: IPC_CHANNELS.AUTORIG_REPLACE_SPLIT_PART,
    request: z.strictObject({
      draftId: z.uuid(),
      projectRoot: ProjectRootSchema,
      project: ProjectSchema,
      baseRevision: z.number().int().nonnegative(),
      characterId: z.uuid(),
      partId: z.uuid(),
      slot: CharacterSemanticSlotSchema,
      openInstanceId: z.number().int().nonnegative().optional(),
      operationId: z.string().trim().min(1).max(128).optional(),
      underlapRadiusPx: z.number().int().min(0).max(48).optional(),
      enableInpainting: z.boolean().optional(),
      maskOverrides: z.record(z.string(), z.array(RectSchema).max(32)).optional(),
      maskExcludes: z.record(z.string(), z.array(RectSchema).max(32)).optional(),
      restoreOriginal: z.boolean().optional(),
    }),
    response: z.strictObject({
      project: ProjectSchema,
      savedRevision: z.number().int().nonnegative(),
      characterId: z.uuid(),
      partId: z.uuid(),
      newAssetId: z.uuid(),
      previousAssetId: z.uuid().optional(),
      slot: CharacterSemanticSlotSchema,
      inpaintedPixelCount: z.number().int().nonnegative(),
      alreadyCommitted: z.boolean().optional(),
    }),
  },
  generateBitmapSkin: {
    channel: IPC_CHANNELS.AUTORIG_GENERATE_BITMAP_SKIN,
    request: z.strictObject({
      jobId: z.uuid().optional(),
      projectRoot: ProjectRootSchema,
      project: ProjectSchema,
      characterId: z.uuid(),
      partId: z.uuid().optional(),
      mode: z.enum(['flexible', 'rigid-hybrid']).optional(),
      gridSpacingPx: z.number().min(6).max(128).optional(),
      jointRefineRadiusPx: z.number().min(8).max(256).optional(),
      rigidBoneIds: z.array(z.uuid()).max(64).optional(),
    }),
    response: z.strictObject({
      project: ProjectSchema,
      skin: CharacterBitmapSkinSchema,
      skinId: z.uuid(),
      partId: z.uuid(),
      sourceAssetId: z.uuid(),
      vertexCount: z.number().int().positive(),
      triangleCount: z.number().int().positive(),
    }),
  },
  cancelJob: {
    channel: IPC_CHANNELS.AUTORIG_JOB_CANCEL,
    request: z.strictObject({ jobId: z.uuid() }),
    response: z.strictObject({
      cancelled: z.boolean(),
      status: z.enum(['queued', 'running', 'completed', 'cancelled', 'failed', 'not-found']),
    }),
  },
} as const satisfies Record<string, InvokeContract>;

export type AutoRigDraftSummary = z.infer<typeof AutoRigDraftSummarySchema>;
