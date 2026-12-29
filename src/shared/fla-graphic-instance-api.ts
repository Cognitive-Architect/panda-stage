import { z } from 'zod';
import { ProjectSchema } from '../domain/models/project';
import { LAYER_MAX_SCALE, LAYER_MIN_SCALE } from '../domain/constants';

const FileSystemPathSchema = z.string().trim().min(1).max(32_767);
const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u);
const AffineMatrixSchema = z.object({
  a: z.number().finite(),
  b: z.number().finite(),
  c: z.number().finite(),
  d: z.number().finite(),
  tx: z.number().finite(),
  ty: z.number().finite(),
}).strict();

const ShortReferenceTextSchema = z.string().trim().min(1).max(1_000);

export const FlaGraphicAuthorPoseNodeSchema = z.object({
  kind: z.enum(['group', 'symbol', 'bitmap', 'opaque']),
  opaqueKind: z.enum(['shape', 'text', 'filter', 'symbol', 'unknown']).optional(),
  sourceAddress: ShortReferenceTextSchema.optional(),
  symbolRef: ShortReferenceTextSchema.optional(),
  nestedDefinitionId: ShortReferenceTextSchema.optional(),
  bitmapRef: ShortReferenceTextSchema.optional(),
  sourceRef: ShortReferenceTextSchema.optional(),
  groupId: ShortReferenceTextSchema.optional(),
  regionRef: z.string().trim().min(1).max(128).optional(),
  descendantProvenance: z.array(ShortReferenceTextSchema).max(512).optional(),
  ancestorSymbolChain: z.array(ShortReferenceTextSchema).max(64),
  authoredWorldTransform: AffineMatrixSchema,
  drawOrderRank: z.number().int().nonnegative(),
}).strict();

export const FlaGraphicAuthorPoseReferenceSchema = z.object({
  origin: z.enum(['definition-frame', 'sibling-graphic', 'scene-frame']),
  sourceLabel: ShortReferenceTextSchema,
  referenceFrameOrdinal: z.number().int().nonnegative().optional(),
  referenceSymbolRef: ShortReferenceTextSchema.optional(),
  nodes: z.array(FlaGraphicAuthorPoseNodeSchema).max(2_000),
}).strict();

export const FlaGraphicGroupEditArtworkSchema = z.object({
  svg: z.string().min(1).max(2_000_000),
  viewBox: z.object({
    x: z.number().finite(),
    y: z.number().finite(),
    width: z.number().finite().positive().max(100_000),
    height: z.number().finite().positive().max(100_000),
  }).strict(),
}).strict();

const FlaGraphicGroupEditArtworkPlacementSchema = z.object({
  artwork: FlaGraphicGroupEditArtworkSchema,
  position: z.object({ x: z.number().finite(), y: z.number().finite() }).strict(),
}).strict();

/** Read-only source-backed canvas data; child transforms remain session-only. */
export const FlaGraphicGroupEditPreviewSchema = z.object({
  version: z.literal(1),
  source: z.object({
    sha256: Sha256Schema,
    outerOccurrenceId: z.string().regex(/^occ-[a-f0-9]{24,64}$/u),
    outerSourceAddress: z.string().trim().min(1).max(1_000),
    graphicSymbolName: z.string().trim().min(1).max(500),
  }).strict(),
  frameIndex: z.literal(0),
  frameOrigin: z.object({ x: z.number().finite(), y: z.number().finite() }).strict(),
  frameCanvas: z.object({
    width: z.number().finite().positive().max(100_000),
    height: z.number().finite().positive().max(100_000),
  }).strict(),
  group: z.object({
    groupId: z.string().trim().min(1).max(500),
    sourceAddress: z.string().trim().min(1).max(1_000),
    worldTransform: AffineMatrixSchema,
    canvasTransform: AffineMatrixSchema,
    opacity: z.number().finite().min(0).max(1).optional(),
  }).strict(),
  background: FlaGraphicGroupEditArtworkPlacementSchema.nullable(),
  foreground: FlaGraphicGroupEditArtworkPlacementSchema.nullable(),
  children: z.array(z.object({
    sourceAddress: z.string().trim().min(1).max(1_000),
    parentGroupSourceAddress: z.string().trim().min(1).max(1_000),
    kind: z.enum(['shape', 'bitmap']),
    sourceIdentity: z.string().trim().min(1).max(500),
    localTransform: AffineMatrixSchema,
    worldTransform: AffineMatrixSchema,
    artwork: FlaGraphicGroupEditArtworkSchema,
  }).strict()).min(1).max(2),
}).strict();

const extent = z.number().finite().positive();
export const GraphicPlacementSchema = z.strictObject({
  position: z.strictObject({ x: z.number().finite(), y: z.number().finite() }).optional(),
  initialScale: z.number().finite().min(LAYER_MIN_SCALE).max(LAYER_MAX_SCALE).optional(),
  fit: z.strictObject({ width: extent, height: extent }).optional(),
  requestedLayerId: z.uuid().optional(), recoverOnly: z.literal(true).optional(),
}).refine(value => !value.fit || value.initialScale === undefined)
  .refine(value => !value.recoverOnly || Boolean(value.requestedLayerId));

/** Root of an explicitly selected library plan. Never a Scene occurrence. */
export const FLA_DEFINITION_UNIT_ID = 'part-library-definition';

export const FlaGraphicInstanceCommitRequestSchema = z.object({
  format: z.literal('fla-graphic-instance-commit'),
  version: z.literal(1),
  requestId: z.uuid(),
  projectRoot: FileSystemPathSchema,
  projectId: z.uuid(),
  baseRevision: z.number().int().nonnegative(),
  openInstanceId: z.number().int().positive(),
  shotId: z.uuid().optional(),
  placement: GraphicPlacementSchema.optional(),
  /** Explicit native timeline insert is a new occurrence, even when the Definition is reused. */
  insertNewInstance: z.literal(true).optional(),
  acceptFullFrame: z.literal(true).optional(),
  /** Register the selected Graphic and replace precisely one actor instance Part in the same save. */
  partReplacement: z.strictObject({ layerId: z.uuid(), partId: z.uuid(), autoKey: z.boolean() }).optional(),
  startTimeMs: z.number().finite().nonnegative().default(0),
  plan: z.object({
    sessionId: z.uuid(),
    planId: z.uuid(),
    generation: z.number().int().positive(),
    poseIdentity: Sha256Schema,
    unitId: z.string().regex(/^part-[a-z0-9-]{8,160}$/u),
  }).strict(),
}).strict();

export const FlaGraphicInstanceCommitErrorCodeSchema = z.enum([
  'INVALID_REQUEST',
  'PROJECT_NOT_TRACKED',
  'STALE_PROJECT_REVISION',
  'STALE_PLAN',
  'UNSUPPORTED_SOURCE',
  'FULL_FRAME_REQUIRED',
  'FRAME_RENDER_FAILED',
  'ASSET_COMMIT_FAILED',
  'ROLLBACK_FAILED',
  'COMMIT_BUSY',
  'SHOT_NOT_FOUND',
  'TRANSFORM_UNSUPPORTED',
]);

export const FlaGraphicInstanceCommitResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    status: z.literal('completed'),
    requestId: z.uuid(),
    project: ProjectSchema,
    projectRoot: FileSystemPathSchema,
    projectId: z.uuid(),
    openInstanceId: z.number().int().positive(),
    baseRevision: z.number().int().nonnegative(),
    savedRevision: z.number().int().nonnegative(),
    projectChanged: z.boolean(),
    animationId: z.uuid(),
    layerId: z.uuid().nullable(),
    groupEditPreview: FlaGraphicGroupEditPreviewSchema.optional(),
    authorPoseReferences: z.array(FlaGraphicAuthorPoseReferenceSchema).max(16).optional(),
  }).strict().refine(
    (result) => result.project.id === result.projectId &&
      (result.projectChanged
        ? result.savedRevision === result.baseRevision + 1
        : result.savedRevision === result.baseRevision),
    'The saved Project identity and revision must match the commit receipt.',
  ),
  z.object({
    ok: z.literal(false),
    error: z.object({
      code: FlaGraphicInstanceCommitErrorCodeSchema,
      message: z.string().trim().min(1).max(1_000),
      requestId: z.uuid().optional(),
      projectRoot: FileSystemPathSchema,
      currentProject: ProjectSchema.optional(),
      currentRevision: z.number().int().nonnegative().optional(),
      openInstanceId: z.number().int().positive().optional(),
    }).strict(),
  }).strict(),
]);

export type FlaGraphicInstanceCommitRequest = z.infer<typeof FlaGraphicInstanceCommitRequestSchema>;
export type FlaGraphicInstanceCommitErrorCode = z.infer<typeof FlaGraphicInstanceCommitErrorCodeSchema>;
export type FlaGraphicGroupEditPreview = z.infer<typeof FlaGraphicGroupEditPreviewSchema>;
export type FlaGraphicInstanceCommitResponse = z.infer<typeof FlaGraphicInstanceCommitResponseSchema>;
