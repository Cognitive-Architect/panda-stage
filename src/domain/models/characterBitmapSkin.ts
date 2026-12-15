import { z } from 'zod';
import { FiniteNumberSchema, IdSchema } from './common';

export const CHARACTER_BITMAP_SKIN_MAX_COUNT = 64 as const;
export const CHARACTER_BITMAP_SKIN_MAX_VERTICES = 4_096 as const;
export const CHARACTER_BITMAP_SKIN_MAX_TRIANGLES = 8_192 as const;
export const CHARACTER_BITMAP_SKIN_MAX_INFLUENCES = 8 as const;

export const BitmapSkinAffineMatrixSchema = z.strictObject({
  a: FiniteNumberSchema,
  b: FiniteNumberSchema,
  c: FiniteNumberSchema,
  d: FiniteNumberSchema,
  tx: FiniteNumberSchema,
  ty: FiniteNumberSchema,
});

/**
 * One vertex in a bitmap skin mesh.
 * `(x, y)` is the bind position in Character rest space.
 * `(u, v)` is the source image pixel coordinate on the bound Part's bitmap.
 */
export const CharacterBitmapSkinVertexSchema = z.strictObject({
  x: FiniteNumberSchema.min(-1_000_000).max(1_000_000),
  y: FiniteNumberSchema.min(-1_000_000).max(1_000_000),
  u: FiniteNumberSchema.min(-1_000_000).max(1_000_000),
  v: FiniteNumberSchema.min(-1_000_000).max(1_000_000),
  /** Optional marker protecting rigid sub-regions (face, mouth, glasses, props). */
  rigid: z.boolean().optional(),
});

export const CharacterBitmapSkinInfluenceSchema = z.strictObject({
  boneId: IdSchema,
  weight: FiniteNumberSchema.min(0).max(1),
});

export const CharacterBitmapSkinVertexWeightsSchema = z
  .strictObject({
    vertexIndex: z.number().int().nonnegative().max(CHARACTER_BITMAP_SKIN_MAX_VERTICES - 1),
    influences: z.array(CharacterBitmapSkinInfluenceSchema).min(1).max(CHARACTER_BITMAP_SKIN_MAX_INFLUENCES),
  })
  .superRefine(({ influences }, context) => {
    const ids = new Set(influences.map(({ boneId }) => boneId));
    if (ids.size !== influences.length) {
      context.addIssue({
        code: 'custom',
        path: ['influences'],
        message: 'Vertex weight influences must not repeat a Bone.',
      });
    }
    const sum = influences.reduce((total, entry) => total + entry.weight, 0);
    if (!Number.isFinite(sum) || Math.abs(sum - 1) > 1e-4) {
      context.addIssue({
        code: 'custom',
        path: ['influences'],
        message: 'Vertex weight influences must sum to 1.',
      });
    }
  });

/** Independent Bind Pose snapshot per influencing Bone (V3.03 / Q41–Q42). */
export const CharacterBitmapSkinBindBoneSchema = z.strictObject({
  boneId: IdSchema,
  restWorld: BitmapSkinAffineMatrixSchema,
});

export const CharacterBitmapSkinTriangleSchema = z.tuple([
  z.number().int().nonnegative(),
  z.number().int().nonnegative(),
  z.number().int().nonnegative(),
]);

/**
 * Multi-bone bitmap mesh skinning binding (Project AutoRig V3).
 * Distinct from C02 `skins` (appearance swaps) and `vectorSkins` (two-bone FLA vector skins).
 *
 * Math contract: `p' = Σ w_i * M_pose_i * inverse(M_bind_i) * p_bind`
 */
export const CharacterBitmapSkinSchema = z
  .strictObject({
    id: IdSchema,
    partId: IdSchema,
    mode: z.enum(['flexible', 'rigid-hybrid']).default('flexible'),
    vertices: z.array(CharacterBitmapSkinVertexSchema).min(3).max(CHARACTER_BITMAP_SKIN_MAX_VERTICES),
    triangles: z.array(CharacterBitmapSkinTriangleSchema).min(1).max(CHARACTER_BITMAP_SKIN_MAX_TRIANGLES),
    weights: z.array(CharacterBitmapSkinVertexWeightsSchema).min(3).max(CHARACTER_BITMAP_SKIN_MAX_VERTICES),
    bindBones: z.array(CharacterBitmapSkinBindBoneSchema).min(1).max(64),
    /** Indices of vertices whose weights were hand-authored and should be preserved during local recompute. */
    manualVertexIndices: z.array(z.number().int().nonnegative()).max(CHARACTER_BITMAP_SKIN_MAX_VERTICES).optional(),
    /** Optional guard band for folded-mesh fallback; matches Pin Warp convention. */
    seamOverlap: FiniteNumberSchema.min(0).max(8).optional(),
  })
  .superRefine((skin, context) => {
    const vertexCount = skin.vertices.length;
    const bindBoneIds = new Set<string>();
    skin.bindBones.forEach((entry, index) => {
      if (bindBoneIds.has(entry.boneId)) {
        context.addIssue({
          code: 'custom',
          path: ['bindBones', index, 'boneId'],
          message: `Duplicate bind Bone identity: ${entry.boneId}`,
        });
      }
      bindBoneIds.add(entry.boneId);
    });
    skin.triangles.forEach(([a, b, c], index) => {
      if (a >= vertexCount || b >= vertexCount || c >= vertexCount || a === b || b === c || a === c) {
        context.addIssue({
          code: 'custom',
          path: ['triangles', index],
          message: 'Bitmap skin triangle references invalid or duplicate vertex indices.',
        });
      }
    });
    const weightedVertices = new Set<number>();
    skin.weights.forEach((entry, index) => {
      if (entry.vertexIndex >= vertexCount) {
        context.addIssue({
          code: 'custom',
          path: ['weights', index, 'vertexIndex'],
          message: 'Weight entry references an out-of-range vertex index.',
        });
      }
      if (weightedVertices.has(entry.vertexIndex)) {
        context.addIssue({
          code: 'custom',
          path: ['weights', index, 'vertexIndex'],
          message: 'Duplicate weight entry for vertex.',
        });
      }
      weightedVertices.add(entry.vertexIndex);
      entry.influences.forEach((influence, infIndex) => {
        if (!bindBoneIds.has(influence.boneId)) {
          context.addIssue({
            code: 'custom',
            path: ['weights', index, 'influences', infIndex, 'boneId'],
            message: `Weight influence references a Bone missing from bindBones: ${influence.boneId}`,
          });
        }
      });
    });
  });

export const CharacterBitmapSkinsSchema = z
  .array(CharacterBitmapSkinSchema)
  .max(CHARACTER_BITMAP_SKIN_MAX_COUNT)
  .refine((skins) => new Set(skins.map(({ id }) => id)).size === skins.length, 'Bitmap skin ids must be unique.')
  .refine((skins) => new Set(skins.map(({ partId }) => partId)).size === skins.length, 'Each Part may carry at most one bitmap skin.')
  .optional();

export type CharacterBitmapSkinVertex = z.infer<typeof CharacterBitmapSkinVertexSchema>;
export type CharacterBitmapSkinInfluence = z.infer<typeof CharacterBitmapSkinInfluenceSchema>;
export type CharacterBitmapSkinVertexWeights = z.infer<typeof CharacterBitmapSkinVertexWeightsSchema>;
export type CharacterBitmapSkinBindBone = z.infer<typeof CharacterBitmapSkinBindBoneSchema>;
export type CharacterBitmapSkin = z.infer<typeof CharacterBitmapSkinSchema>;
