import { SupplementCandidateSchema, SupplementTryEditSchema, SupplementReviewEditSchema, SupplementReviewSchema } from './part-supplement-api';
import { CompositionCropSchema } from '../domain/models/compositionCrop';
import { GapBorrowRoute, GapFinishSchema, GapFollowSchema, GapIntervalSchema } from '../domain/models/asset';
import { SourceVersionSchema } from '../domain/models/localProp';
import { z } from 'zod';
import { SupplementOrderCommand, SupplementOrders } from './supplement-order-api';
import { GENESIS_BACKGROUNDS, GENESIS_PROPS } from '../domain/scene/genesisSceneNeeds';
import { ProjectSchema } from '../domain/models/project';
import { AssetImportProjectRequestSchema } from './asset-import-api';

const Color = z.string().regex(/^#[0-9a-f]{6}$/iu);
export const GenesisVisualArtSchema = z.strictObject({
  style: z.enum([...GENESIS_BACKGROUNDS, ...GENESIS_PROPS, 'solid', 'rectangle', 'circle', 'glow']),
  color: Color.optional(),
  size: z.number().int().min(16).max(512).optional(),
});
const CropSource = { backgroundLayerId: z.uuid(), sourceVersion: SourceVersionSchema, crop: CompositionCropSchema };
const ExternalBounds = z.strictObject({ allowedCrop: CompositionCropSchema, currency: z.string().regex(/^[A-Z]{3}$/u),
  maxCostMinor: z.int().nonnegative().max(1_000_000_000), maxAttempts: z.int().min(1).max(32) });
const Scope = { shotId: z.uuid() };
export const GenesisVisualEditSchema = z.discriminatedUnion('kind', [
  SupplementReviewEditSchema, SupplementTryEditSchema,
  z.strictObject({ kind: z.literal('supplement-withdraw'), shotId: z.uuid(), placementId: z.uuid(), sourceIndex: z.int().nonnegative().optional() }),
  z.strictObject({ kind: z.literal('expression-tone'), ...Scope, layerId: z.uuid(), color: Color,
    expressionIds: z.array(z.uuid()).min(1).optional(), alsoCharacterIds: z.array(z.uuid()).optional() }),
  z.strictObject({ kind: z.literal('skin-recolor'), ...Scope, layerId: z.uuid(),
    sourceSkinId: z.uuid().nullable(), skinName: z.string().trim().min(1).max(200),
    localTrialBatch: z.uuid().optional(),
    applyTo: z.array(z.strictObject({ shotId: z.uuid(), layerId: z.uuid() })).min(1).max(64).optional(),
    parts: z.array(z.strictObject({ partId: z.uuid(), sourceAssetId: z.uuid(), sourceSha256: z.string().regex(/^[a-f0-9]{64}$/u),
      operation: z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('recolor'), crop: CompositionCropSchema, sourceColor: Color, targetColor: Color.optional(),
          reference: z.strictObject({ assetId: z.uuid(), sha256: z.hash('sha256'), x: z.int().nonnegative(), y: z.int().nonnegative() }).optional(),
          protectedCrops: z.array(CompositionCropSchema).max(12).optional(), tolerance: z.number().min(0).max(45) })
          .refine(row => Boolean(row.targetColor) !== Boolean(row.reference), 'Choose either a target color or one reference pixel.'),
        z.strictObject({ kind: z.literal('replace'), assetId: z.uuid(), sha256: z.string().regex(/^[a-f0-9]{64}$/u) }),
      ]),
    })).min(1).max(12),
  }),
  z.strictObject({ kind: z.literal('create'), ...Scope, art: GenesisVisualArtSchema, placeholder: z.boolean() }),
  z.strictObject({ kind: z.literal('restyle'), ...Scope, layerId: z.uuid(), art: GenesisVisualArtSchema }),
  z.strictObject({ kind: z.literal('replace'), ...Scope, layerId: z.uuid(), assetId: z.uuid(), keepPlaceholder: z.boolean().optional() }),
  z.strictObject({ kind: z.literal('finish'), ...Scope, layerId: z.uuid() }),
  z.strictObject({ kind: z.literal('prop-cutout'), ...Scope, ...CropSource,
    foreground: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('crop') }),
      z.strictObject({ kind: z.literal('placeholder'), color: Color }),
      z.strictObject({ kind: z.literal('imported'), assetId: z.uuid() }),
    ]),
    repair: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('color-fill'), color: Color }),
      z.strictObject({ kind: z.literal('clean-plate'), assetId: z.uuid() }),
    ]),
  }),
  z.strictObject({ kind: z.literal('gap-patch'), ...Scope, layerId: z.uuid(), sourceSha256: z.hash('sha256'), crop: CompositionCropSchema,
    replace: z.strictObject({ layerId: z.uuid(), assetSha256: z.hash('sha256') }).optional(),
    finish: GapFinishSchema.optional(), interval: GapIntervalSchema.optional(), follow: GapFollowSchema.optional(),
    fill: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('nearby'), sourceX: z.int().nonnegative(), sourceY: z.int().nonnegative() }),
      z.strictObject({ kind: z.literal('borrowed'), route: GapBorrowRoute, shotId: z.uuid(), takeId: z.uuid().optional(),
        layerId: z.uuid(), sourceSha256: z.hash('sha256'), sourceX: z.int().nonnegative(), sourceY: z.int().nonnegative() }),
      z.strictObject({ kind: z.literal('registered-hidden'), layerId: z.uuid(), sourceSha256: z.hash('sha256') }),
      z.strictObject({ kind: z.literal('registered-frame'), layerId: z.uuid(), animationId: z.uuid(),
        animationSha256: z.hash('sha256'), sourceFrameIndex: z.int().nonnegative(), sourceSha256: z.hash('sha256') }),
      z.strictObject({ kind: z.literal('inferred-color'), color: Color, note: z.string().trim().min(1).max(400), confirmedNoSuitableOriginal: z.literal(true) }),
    ]),
  }),
  z.strictObject({ kind: z.literal('prop-placeholder'), ...Scope, layerId: z.uuid(), color: Color }),
  z.strictObject({ kind: z.literal('prop-external-review'), ...Scope, ...CropSource, propLayerId: z.uuid().optional(),
    bounds: ExternalBounds.optional(),
    requested: z.strictObject({ currency: z.string().regex(/^[A-Z]{3}$/u), costMinor: z.int().nonnegative().max(1_000_000_000),
      attempts: z.int().min(1).max(32) }).optional() }),
]);
export const PropExternalReviewSchema = z.strictObject({
  status: z.enum(['permission-required', 'scope-exceeded', 'unavailable']), called: z.literal(false),
  approvedRange: CompositionCropSchema.optional(),
  requested: z.strictObject({ currency: z.string(), costMinor: z.int().nonnegative(), attempts: z.int().positive() }).optional(),
  limits: ExternalBounds.optional(),
  reason: z.string(),
});
export type PropExternalReview = z.infer<typeof PropExternalReviewSchema>;
const Session = AssetImportProjectRequestSchema.extend({ openInstanceId: z.number().int().positive() });
export const LocalTrialBudget = z.strictObject({ limit: z.literal(3), consumed: z.int().min(0).max(3), known: z.int().min(0).max(3) });
const Failure = z.strictObject({ ok: z.literal(false), message: z.string(), uncertain: z.boolean().optional() });
export const GenesisVisualPlanRequestSchema = Session.extend({ edit: GenesisVisualEditSchema,
  // Recovery never admits a new attempt. The observed lower bound can only
  // restrict admission; Main's durable records still own the actual budget.
  localTrialContext: z.strictObject({ recoverOnly: z.boolean(), minimumConsumed: z.int().min(0).max(3) }).optional(),
}).strict().refine(row => !row.localTrialContext || (row.edit.kind === 'skin-recolor' && !!row.edit.localTrialBatch),
  'Trial recovery context requires a local trial batch.');
export const GenesisVisualCommitRequestSchema = Session.extend({ token: z.uuid(), checkOnly: z.boolean().optional() }).strict();
export const GenesisVisualPlanResponseSchema = z.discriminatedUnion('ok', [Failure.extend({ localTrialBudget: LocalTrialBudget.optional(), localTrialVersionConflict: z.literal(true).optional() }), z.strictObject({
  ok: z.literal(true), localTrialBudget: LocalTrialBudget.optional(), token: z.uuid(), shotId: z.uuid(), layerId: z.uuid(), project: ProjectSchema, skinId: z.uuid().optional(), note: z.string().optional(), externalReview: PropExternalReviewSchema.optional(),
  supplementReview: SupplementReviewSchema.optional(), supplementCandidates: z.array(SupplementCandidateSchema).optional(),
})]);
export const GenesisVisualCommitResponseSchema = z.discriminatedUnion('ok', [Failure, z.strictObject({
  ok: z.literal(true), operationId: z.uuid(), shotId: z.uuid(), visualLayerId: z.uuid(), removed: z.literal(true).optional(),
  savedRevision: z.number().int().nonnegative(), project: ProjectSchema,
})]);
export type GenesisVisualArt = z.infer<typeof GenesisVisualArtSchema>;
export type GenesisVisualEdit = z.infer<typeof GenesisVisualEditSchema>;
export type GenesisVisualPlanRequest = z.infer<typeof GenesisVisualPlanRequestSchema>;
export type GenesisVisualPlanResponse = z.infer<typeof GenesisVisualPlanResponseSchema>;
export type GenesisVisualCommitRequest = z.infer<typeof GenesisVisualCommitRequestSchema>;
export type GenesisVisualCommitResponse = z.infer<typeof GenesisVisualCommitResponseSchema>;

export const SupplementShelfRequestSchema = Session.extend({
  shotId: z.uuid(), action: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('list') }),
    // Only the desktop approval control supplies this. It isn't an order or automation parameter.
    z.strictObject({ kind: z.literal('order'), command: SupplementOrderCommand, desktopApproval: z.literal(true).optional() }),
    z.strictObject({ kind: z.literal('inspect'), id: z.uuid() }),
    z.strictObject({ kind: z.literal('remove'), id: z.uuid(), sha256: z.hash('sha256') }),
  ]),
}).strict();
export const SupplementShelfResponseSchema = z.discriminatedUnion('ok', [Failure, z.strictObject({
  ok: z.literal(true), candidates: z.array(SupplementCandidateSchema), orders: SupplementOrders.optional(), png: z.string().optional(), skipped: z.int().optional(),
})]);
export type SupplementShelfRequest = z.infer<typeof SupplementShelfRequestSchema>;
export type SupplementShelfResponse = z.infer<typeof SupplementShelfResponseSchema>;
