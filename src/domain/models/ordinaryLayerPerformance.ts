import { z } from 'zod';
import { AnimationKeySchema, TransformAnimationPropertySchema } from './animationKeys';
import { AudioClipSchema } from './audio';
import { ShotCameraKeySchema } from './shotCamera';
import { TimelineMarkerSchema } from './effectCue';

export const OrdinaryLayerPopShakeSchema = z.strictObject({
  startFrame: z.int().min(0),
  waitFrames: z.int().min(1).max(1000), entranceFrames: z.int().min(1).max(1000), settleFrames: z.int().min(1).max(1000),
  shakeFrames: z.int().min(3).max(1000), betweenShakesFrames: z.int().min(1).max(1000),
  holdFrames: z.int().min(1).max(1000), exitFrames: z.int().min(1).max(1000),
  entryOffsetX: z.number().finite(), overshootOffsetX: z.number().finite(),
  firstShake: z.number().finite().positive(), secondShake: z.number().finite().positive(), exitOffsetX: z.number().finite(),
});
export type OrdinaryLayerPopShake = z.infer<typeof OrdinaryLayerPopShakeSchema>;

export const SecondShakeReceiptSchema = z.strictObject({
  version: z.literal(1), repeat: z.literal(2),
  projectId: z.uuid(), shotId: z.uuid(), layerId: z.uuid(), assetId: z.uuid(),
  startFrame: z.int().nonnegative(), shakeFrames: z.int().min(3).max(1000),
  keys: z.tuple([AnimationKeySchema, AnimationKeySchema, AnimationKeySchema, AnimationKeySchema]),
});
export type SecondShakeReceipt = z.infer<typeof SecondShakeReceiptSchema>;

/** Only an actual native authoring transaction establishes this record. */
export const OrdinaryPopShakeRecordSchema = z.strictObject({
  id: z.string().regex(/^pop-shake:\d+$/),
  input: OrdinaryLayerPopShakeSchema,
  receipt: SecondShakeReceiptSchema,
  sourceDigest: z.hash('sha256'),
}).refine(row => row.id === 'pop-shake:' + row.receipt.startFrame &&
  row.receipt.startFrame === row.input.startFrame + row.input.waitFrames + row.input.entranceFrames +
    row.input.settleFrames + row.input.shakeFrames + row.input.betweenShakesFrames &&
  row.receipt.shakeFrames === row.input.shakeFrames &&
  row.receipt.keys[1].value === row.receipt.keys[0].value + row.input.secondShake &&
  row.receipt.keys[2].value === row.receipt.keys[0].value - row.input.secondShake,
'Performance record must match the original native second-shake parameters.');
export type OrdinaryPopShakeRecord = z.infer<typeof OrdinaryPopShakeRecordSchema>;

/** Bounded native relative transform composition. Discrete visibility needs an explicit conflict side. */
export const ordinaryPositionCompositionFor = <T extends z.ZodType>(layerId: T) => z.strictObject({
  firstLayerId: layerId, secondLayerId: layerId,
  startFrame: z.int().nonnegative(), endFrame: z.int().nonnegative(), secondStartFrame: z.int().nonnegative().optional(), targetStartFrame: z.int().nonnegative(),
  mode: z.enum(['override', 'add', 'blend', 'off']), weight: z.number().min(0).max(1).optional(),
  visibilityConflict: z.enum(['first', 'second']).optional(),
}).refine(row => (('firstLayerId' in row && 'secondLayerId' in row && row.firstLayerId !== row.secondLayerId) ||
    (row.secondStartFrame !== undefined && (row.secondStartFrame > row.endFrame ||
      row.secondStartFrame + (row.endFrame - row.startFrame) < row.startFrame))) && row.endFrame > row.startFrame &&
  row.endFrame - row.startFrame <= 96 && (row.mode === 'blend' ? row.weight !== undefined : row.weight === undefined) &&
  (row.visibilityConflict === undefined || row.mode === 'add' || row.mode === 'blend'),
'Select bounded 2–97 frame source ranges (disjoint on the same layer) and a weight only for blend.');
export const OrdinaryPositionCompositionSchema = ordinaryPositionCompositionFor(z.uuid());
export type OrdinaryPositionComposition = z.infer<typeof OrdinaryPositionCompositionSchema>;

export const OrdinaryPositionRangeRetimeSchema = z.strictObject({
  property: TransformAnimationPropertySchema,
  mode: z.enum(['scale', 'hold', 'reverse', 'move']),
  frames: z.int().min(-1000).max(1000).optional(),
  fixedEdges: z.strictObject({ before: AnimationKeySchema, after: AnimationKeySchema }).optional(),
  expectedKeys: z.array(AnimationKeySchema).min(2).max(100).refine(keys =>
    keys.every((key, i) => i === 0 || key.timeMs > keys[i - 1]!.timeMs)),
}).refine(row => row.mode === 'move' ? row.property === 'transform.offsetX' && !!row.fixedEdges && !!row.frames
  : !row.fixedEdges && (row.mode === 'reverse' ? row.frames === undefined : (row.frames ?? 0) > 0));
export type OrdinaryPositionRangeRetime = z.infer<typeof OrdinaryPositionRangeRetimeSchema>;

export const OrdinaryTransformAmplitudeSchema = z.strictObject({
  property: TransformAnimationPropertySchema,
  expectedKeys: z.array(AnimationKeySchema).min(3).max(100).refine(keys =>
    keys.every((key, i) => i === 0 || key.timeMs > keys[i - 1]!.timeMs)),
  factor: z.number().finite().nonnegative(),
  sequenceId: z.uuid().optional(), occurrenceId: z.uuid().optional(),
}).refine(input => !!input.sequenceId === !!input.occurrenceId);
export type OrdinaryTransformAmplitude = z.infer<typeof OrdinaryTransformAmplitudeSchema>;


const NativeGroupShift = {
  mode: z.enum(['follow', 'fixed', 'independent']),
  offsetFrames: z.int().min(-1000).max(1000).optional(),
};
const gazeGroupInputFor = <T extends z.ZodType>(layerId: T) => z.strictObject({
  layerId, targetLayerId: layerId, originPartId: z.uuid(),
  eyePartIds: z.array(z.uuid()).max(24), headPartIds: z.array(z.uuid()).min(1).max(24),
  headStartFrame: z.int().nonnegative(), endFrame: z.int().positive(), leadFrames: z.int().min(0).max(24),
  eyeTravel: z.number().min(0).max(200), headTravel: z.number().min(0).max(200),
  unavailable: z.enum(['hold', 'release']), cameraMode: z.enum(['static', 'speaker-focus']).optional(),
  covered: z.array(z.strictObject({ fromFrame: z.int().nonnegative(), toFrame: z.int().positive() })).max(24).optional(),
}).refine(row => new Set([...row.eyePartIds, ...row.headPartIds]).size === row.eyePartIds.length + row.headPartIds.length);
const GripPoint = z.strictObject({ layerId: z.uuid(), partId: z.string().min(1), x: z.number().min(0).max(1), y: z.number().min(0).max(1) });
const nativeGroupMemberFor = <T extends z.ZodType>(layerId: T) => z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('generated-catch'), layerId: z.uuid(), expectedReceipt: z.hash('sha256'),
    ...NativeGroupShift, gripPoints: z.strictObject({ handPoint: GripPoint, propPoint: GripPoint }).optional() }),
  z.strictObject({ kind: z.literal('listener-expression'), layerId: z.uuid(), beginEventId: z.uuid(),
    expectedReceipt: z.hash('sha256'), ...NativeGroupShift }),
  // This is a new explicit native gaze plan, not inference/retiming of older unowned keys.
  z.strictObject({ kind: z.literal('new-gaze'), gaze: gazeGroupInputFor(layerId), ...NativeGroupShift }),
]).refine(row => row.mode === 'independent' ? row.offsetFrames !== undefined : row.offsetFrames === undefined);
export const NativeGroupMemberSchema = nativeGroupMemberFor(z.uuid());
export const NativeCameraGroupSchema = z.strictObject({
  expectedReceipt: z.hash('sha256'), expectedKeys: z.array(ShotCameraKeySchema).min(1).max(128)
    .refine(keys => keys.every((key, index) => key.timeMs > 0 && (!index || key.timeMs > keys[index - 1]!.timeMs))),
  ...NativeGroupShift,
}).refine(row => row.mode === 'independent' ? row.offsetFrames !== undefined : row.offsetFrames === undefined);
export type NativeCameraGroup = z.infer<typeof NativeCameraGroupSchema>;
export type NativeGroupMember = z.infer<typeof NativeGroupMemberSchema>;

// Two separately parsed references to the same target still name a single track.
const layerKey = (row: object) => 'layerId' in row ? JSON.stringify(row.layerId) : undefined;

/** One bounded set of explicit native root-position ranges in the same source
 * clock. Different offsets stagger the group; a single entry can be nudged. */
export const ordinaryPositionGroupRetimeFor = <T extends z.ZodType>(layerId: T) => z.strictObject({
  sequenceId: z.uuid().optional(), occurrenceId: z.uuid().optional(),
  startMs: z.int().nonnegative(), endMs: z.int().positive(),
  protectedRanges: z.array(z.strictObject({ startMs: z.int().nonnegative(), endMs: z.int().positive() })
    .refine(range => range.endMs > range.startMs)).max(100).optional(),
  soundGroup: z.strictObject({
    eventMapping: z.literal('selected-key').optional(),
    anchor: z.strictObject({ layerId, property: z.enum(['transform.offsetX', 'transform.offsetY']), timeMs: z.int().nonnegative() }),
    clips: z.array(z.strictObject({ expected: AudioClipSchema, mode: z.enum(['follow', 'fixed', 'independent']),
      deltaMs: z.int().optional() }).refine(row => row.mode === 'independent' ? row.deltaMs !== undefined : row.deltaMs === undefined)).max(16)
      .refine(rows => rows.every(row => row.expected.role === 'sfx') && new Set(rows.map(row => row.expected.id)).size === rows.length),
    markers: z.array(TimelineMarkerSchema).max(16)
      .refine(rows => rows.every(row => !row.footContact) && new Set(rows.map(row => row.id)).size === rows.length),
    markerPolicies: z.array(z.strictObject({ id: z.uuid(), mode: z.enum(['follow', 'fixed', 'independent']),
      deltaMs: z.int().optional() }).refine(row => row.mode === 'independent' ? row.deltaMs !== undefined : row.deltaMs === undefined))
      .max(16).refine(rows => new Set(rows.map(row => row.id)).size === rows.length).optional(),
    authorizedLayerIds: z.array(z.uuid()).max(16)
      .refine(ids => new Set(ids).size === ids.length).optional(),
  }).refine(group => group.clips.length + group.markers.length > 0 &&
    (group.markerPolicies ?? []).every(policy => group.markers.some(marker => marker.id === policy.id))).optional(),
  nativeGroup: z.strictObject({
    anchor: z.strictObject({ layerId, property: z.enum(['transform.offsetX', 'transform.offsetY']),
      timeMs: z.int().nonnegative(), eventMapping: z.literal('selected-key').optional() }).optional(),
    members: z.array(nativeGroupMemberFor(layerId)).max(8).refine(rows =>
      new Set(rows.map(row => layerKey(row.kind === 'new-gaze' ? row.gaze : row))).size === rows.length),
    camera: NativeCameraGroupSchema.optional(),
  }).refine(group => group.members.length + Number(!!group.camera) > 0 && group.members.length + Number(!!group.camera) <= 8).optional(),
  entries: z.array(z.strictObject({
    layerId, property: z.enum(['transform.offsetX', 'transform.offsetY']),
    expectedKeys: z.array(AnimationKeySchema).min(2).max(100).refine(keys =>
      keys.every((key, i) => i === 0 || key.timeMs > keys[i - 1]!.timeMs)),
    mode: z.enum(['follow', 'fixed', 'independent']).optional(),
    offsetFrames: z.int().min(-1000).max(1000),
    frames: z.int().positive().max(1000).optional(),
  }).refine(row => row.mode !== 'fixed' || (row.offsetFrames === 0 && row.frames === undefined))).min(1).max(24),
}).refine(input => input.startMs < input.endMs && !!input.sequenceId === !!input.occurrenceId &&
  new Set(input.entries.map(entry => layerKey(entry) + ':' + entry.property)).size === input.entries.length);
export const OrdinaryPositionGroupRetimeSchema = ordinaryPositionGroupRetimeFor(z.uuid());
export type OrdinaryPositionGroupRetime = z.infer<typeof OrdinaryPositionGroupRetimeSchema>;
