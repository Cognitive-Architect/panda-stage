import { z } from 'zod';
import { FiniteNumberSchema } from './common';

/**
 * Pin-warp mesh bounds (#1460, R-D / R06 "小样" slice).
 *
 * The prototype deforms one bitmap Layer with dragged control pins between
 * authored poses. The mesh is a deterministic grid over the Layer's image
 * `localRect`; pins and mesh live on the Layer (never on a shared Definition),
 * in the same layer-local pixel space as `localRect` (origin at the image
 * center, +x right, +y down, 1 unit = 1 source image pixel).
 */
export const PIN_WARP_MIN_PINS = 2;
export const PIN_WARP_MAX_PINS = 32;
export const PIN_WARP_MIN_MESH_CELLS = 1;
export const PIN_WARP_MAX_MESH_CELLS = 24;
export const PIN_WARP_MAX_POSES = 64;
/** Sanity bound for authored coordinates; keeps persisted values finite/small. */
export const PIN_WARP_COORDINATE_LIMIT = 1_000_000;

const PinWarpCoordinateSchema = FiniteNumberSchema.min(
  -PIN_WARP_COORDINATE_LIMIT,
).max(PIN_WARP_COORDINATE_LIMIT);

export const PinWarpPointSchema = z.strictObject({
  x: PinWarpCoordinateSchema,
  y: PinWarpCoordinateSchema,
});
export type PinWarpPoint = z.infer<typeof PinWarpPointSchema>;

export const PinWarpMeshDensitySchema = z.strictObject({
  columns: z
    .number()
    .int()
    .min(PIN_WARP_MIN_MESH_CELLS)
    .max(PIN_WARP_MAX_MESH_CELLS),
  rows: z
    .number()
    .int()
    .min(PIN_WARP_MIN_MESH_CELLS)
    .max(PIN_WARP_MAX_MESH_CELLS),
});
export type PinWarpMeshDensity = z.infer<typeof PinWarpMeshDensitySchema>;

export const PinWarpIdSchema = z.string().trim().min(1).max(128);
export const PinWarpPoseSchema = z.strictObject({
  /** Shot-local authored time; must be a project frame-grid time inside the Shot. */
  timeMs: FiniteNumberSchema.int().nonnegative(),
  pins: z.array(PinWarpPointSchema).max(PIN_WARP_MAX_PINS),
  /** An authored zero is a constraint, not an undragged detail handle. */
  authoredDetailIds: z.array(PinWarpIdSchema).max(PIN_WARP_MAX_PINS).optional(),
  /** Sparse neighbor influence for an in-between pose keyed during a detail's fade. */
  detailInfluences: z.array(z.strictObject({
    id: PinWarpIdSchema, weight: FiniteNumberSchema.min(0).max(1),
  })).max(PIN_WARP_MAX_PINS).optional(),
});

/**
 * Load-tolerant reader used by the persisted `Layer` schema. It validates shape,
 * bounds, and finiteness only: a structurally valid-but-semantically broken warp
 * (pin-count mismatch, unordered poses) must not make the whole project
 * unreadable. Authoring paths additionally parse {@link PinWarpAuthoringSchema},
 * and every evaluation returns an explicit invalid result so a broken warp
 * degrades to the ordinary un-warped image locally (never NaN, never a crash).
 */
const PinWarpTopologySchema = z.strictObject({
  version: z.number().int().nonnegative(),
  ids: z.array(PinWarpIdSchema).min(PIN_WARP_MIN_PINS).max(PIN_WARP_MAX_PINS),
  /** Local detail entries store offsets from the existing deformation, not new global MLS constraints. */
  detailIds: z.array(PinWarpIdSchema).max(PIN_WARP_MAX_PINS),
  /** New undragged detail handles read the underlying field rather than constraining it to zero. */
  passiveZeroIds: z.array(PinWarpIdSchema).max(PIN_WARP_MAX_PINS).optional(),
  /** Retired influential controls become support samples so deleting a handle does not repaint all poses. */
  retiredIds: z.array(PinWarpIdSchema).max(PIN_WARP_MAX_PINS),
});
export type PinWarpTopology = z.infer<typeof PinWarpTopologySchema>;

export const PinWarpSchema = z.strictObject({
  mesh: PinWarpMeshDensitySchema,
  restPins: z.array(PinWarpPointSchema).max(PIN_WARP_MAX_PINS),
  poses: z.array(PinWarpPoseSchema).min(1).max(PIN_WARP_MAX_POSES),
  topology: PinWarpTopologySchema.optional(),
});
export type PinWarp = z.infer<typeof PinWarpSchema>;

function pinsAreFinite(pins: readonly PinWarpPoint[]): boolean {
  return pins.every(({ x, y }) => Number.isFinite(x) && Number.isFinite(y));
}

/**
 * Strict authoring contract: every pose has exactly one pin per rest pin, pose
 * times are strictly ascending project frame-grid times, and pin counts/bounds
 * are sane. Services parse this before writing so invalid data cannot be
 * authored; the persisted reader stays tolerant for old/foreign files.
 */
export const PinWarpAuthoringSchema = PinWarpSchema.superRefine(
  (pinWarp, context) => {
    const { restPins, poses, mesh } = pinWarp;
    if (restPins.length < PIN_WARP_MIN_PINS) {
      context.addIssue({
        code: 'custom',
        path: ['restPins'],
        message: `控制点变形至少需要 ${PIN_WARP_MIN_PINS} 个控制点。`,
      });
    }
    if (mesh.columns < PIN_WARP_MIN_MESH_CELLS || mesh.rows < PIN_WARP_MIN_MESH_CELLS) {
      context.addIssue({
        code: 'custom',
        path: ['mesh'],
        message: '变形网格至少需要 1 行 1 列。',
      });
    }
    if (!pinsAreFinite(restPins)) {
      context.addIssue({
        code: 'custom',
        path: ['restPins'],
        message: '控制点坐标必须是有限数字。',
      });
    }
    const topology = pinWarp.topology;
    if (topology && (topology.ids.length !== restPins.length || new Set(topology.ids).size !== topology.ids.length ||
      [...topology.detailIds, ...topology.retiredIds].some(id => !topology.ids.includes(id)) ||
      topology.passiveZeroIds?.some(id => !topology.detailIds.includes(id)) ||
      topology.ids.filter(id => !topology.retiredIds.includes(id)).length < PIN_WARP_MIN_PINS ||
      topology.ids.filter(id => !topology.detailIds.includes(id)).length < PIN_WARP_MIN_PINS)) {
      context.addIssue({ code: 'custom', path: ['topology'], message: '控制点身份和姿态数据不一致。' });
    }
    let previousTimeMs = -1;
    for (const [poseIndex, pose] of poses.entries()) {
      if (pose.authoredDetailIds?.some(id => !topology?.detailIds.includes(id)) ||
          pose.authoredDetailIds && new Set(pose.authoredDetailIds).size !== pose.authoredDetailIds.length)
        context.addIssue({ code: 'custom', path: ['poses', poseIndex, 'authoredDetailIds'], message: '姿态含无效的局部控制点身份。' });
      if (pose.detailInfluences && (pose.detailInfluences.some(({ id }) => !topology?.passiveZeroIds?.includes(id)) ||
          new Set(pose.detailInfluences.map(({ id }) => id)).size !== pose.detailInfluences.length))
        context.addIssue({ code: 'custom', path: ['poses', poseIndex, 'detailInfluences'], message: '姿态含无效的局部控制点影响。' });
      if (pose.pins.length !== restPins.length) {
        context.addIssue({
          code: 'custom',
          path: ['poses', poseIndex, 'pins'],
          message: '每个姿态的控制点数量必须与初始控制点一致。',
        });
      }
      if (!pinsAreFinite(pose.pins)) {
        context.addIssue({
          code: 'custom',
          path: ['poses', poseIndex, 'pins'],
          message: '姿态控制点坐标必须是有限数字。',
        });
      }
      if (pose.timeMs <= previousTimeMs) {
        context.addIssue({
          code: 'custom',
          path: ['poses', poseIndex, 'timeMs'],
          message: '姿态时间必须严格递增。',
        });
      }
      previousTimeMs = pose.timeMs;
    }
  },
);
