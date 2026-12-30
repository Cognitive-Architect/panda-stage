import { z } from 'zod';
import { CompositionCropSchema as Crop } from '../domain/models/compositionCrop';

const Image = { assetId: z.uuid(), sha256: z.hash('sha256'), crop: Crop };
const Part = z.strictObject({ ...Image, kind: z.literal('part'), layerId: z.uuid(), characterId: z.uuid(),
  skinId: z.uuid().nullable(), partId: z.uuid() });
const Backdrop = z.strictObject({ ...Image, kind: z.literal('backdrop'), layerId: z.uuid(), propLayerId: z.uuid().optional() });
const Reference = z.strictObject({ ...Image, shotId: z.uuid(), layerId: z.uuid(), partId: z.uuid().optional(), frame: z.int().nonnegative() });
const DrawingText = z.string().trim().max(1000);
export const SupplementBriefSchema = z.strictObject({
  shotId: z.uuid(), first: z.int().nonnegative(), last: z.int().nonnegative(),
  purpose: z.enum(['pose', 'turn', 'cuff', 'profile', 'actor', 'floor', 'prop']),
  target: z.discriminatedUnion('kind', [Part, Backdrop, z.strictObject({ kind: z.literal('new') })]),
  protect: z.array(Crop).max(12), references: z.array(Reference).max(4),
  must: DrawingText.min(1), free: DrawingText,
});
export type SupplementBrief = z.infer<typeof SupplementBriefSchema>;

const PreviewImage = z.strictObject({
  kind: z.enum(['target', 'reference']), png: z.base64(), sha256: z.hash('sha256'),
  use: z.enum(['allowed','restricted','unknown']), external: z.enum(['allowed','restricted','unknown']),
});
const StockSource = z.strictObject({assetId:z.uuid(),sha256:z.hash('sha256')});
const StockChoice = StockSource.extend({
  name:z.string(), use:z.enum(['allowed','restricted','unknown']), adaptation:z.enum(['allowed','restricted','unknown']),
});
export const SupplementReviewSchema = z.strictObject({
  reviewId: z.hash('sha256'), called: z.literal(false), prompt: z.string(),
  images: z.array(PreviewImage), mask: z.base64().optional(),
  fit: z.strictObject({ crop: Crop, content: Crop, size: z.int().positive() }).optional(),
  alternatives: z.array(z.string()), stock: z.array(StockChoice).max(24).optional(), additions: z.array(z.string()),
});
export type SupplementReview = z.infer<typeof SupplementReviewSchema>;

export const SupplementReviewEditSchema = z.strictObject({
  kind: z.literal('supplement-review'), shotId: z.uuid(), brief: SupplementBriefSchema,
});

const SourceKind = z.enum(['manual', 'local-model', 'simulation', 'images', 'stock']);
export const SupplementCandidateSchema = z.strictObject({
  id: z.uuid(), brief: SupplementBriefSchema, reviewId: z.hash('sha256'),
  origin: SourceKind, layout: z.enum(['native', 'padded']), sha256: z.hash('sha256'),
  createdAt: z.iso.datetime(), operationId: z.uuid().optional(), stockSource: StockSource.optional(),
}).refine(row => (row.origin === 'stock') === Boolean(row.stockSource), '库存候选需要固定来源版本。');
export type SupplementCandidate = z.infer<typeof SupplementCandidateSchema>;
export const SupplementPropPose = z.strictObject({ x:z.number().finite(), y:z.number().finite(),
  width:z.number().finite().positive(), anchor:z.enum(['center','bottom']) });
export type SupplementPropPose = z.infer<typeof SupplementPropPose>;
export const SupplementPieceSchema = z.strictObject({
  brief: SupplementBriefSchema, reviewId: z.hash('sha256'),
  input: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('import'), origin: z.enum(['manual', 'local-model']),
      layout: z.enum(['native', 'padded']), png: z.string().max(89_478_488) }),
    z.strictObject({ kind: z.literal('candidate'), id: z.uuid(), adapt: z.boolean().optional() }),
    StockSource.extend({kind:z.literal('stock')}),
  ]),
  useConfirmed: z.boolean(), includesProp: z.boolean(), pose: SupplementPropPose.optional(),
  feather: z.int().min(0).max(16), dx: z.int().min(-8192).max(8192), dy: z.int().min(-8192).max(8192),
});
export type SupplementPiece = z.infer<typeof SupplementPieceSchema>;
export const SupplementTryEditSchema = z.strictObject({
  kind: z.literal('supplement-try'), shotId: z.uuid(), pieces: z.array(SupplementPieceSchema).min(1).max(12),
});
export type SupplementTryEdit = z.infer<typeof SupplementTryEditSchema>;
