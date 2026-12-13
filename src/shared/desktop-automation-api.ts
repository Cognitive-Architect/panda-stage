import { ShotCameraAutoFramingSchema, ShotCameraKeySchema, ShotCameraModeSchema } from '../domain/models/shotCamera';
import { CreativeIntentSourceSchema } from './creative-intent-source';
import { GenesisCompletionChoiceSchema } from './genesis-completion-api';
import { GenesisVisualEditSchema } from './genesis-visual-api';
import { CharacterAppearanceShape } from './character-appearance-api';
import { GenesisSceneOverridesSchema, GenesisScriptUpdateRequestSchema } from './genesis-script-api';
import { z } from 'zod';
import { ProjectResourceImportRecoverySchema, ProjectResourceImportSelectionSchema, ProjectResourceImportReuseChoiceSchema } from './project-resource-import-api';
import { FlaMediaIdSchema } from './fla-import-api';
import { ProjectNameSchema } from './project-api';
import { SHOT_MIN_DURATION_MS } from '../domain/constants';
import { CharacterBoneSchema } from '../domain/models/character';
import { NameSchema } from '../domain/models/common';
import { AnimationBezierSchema, AnimationInterpolationSchema, TransformAnimationPropertySchema } from '../domain/models/animationKeys';
import { FLA_GRAPHIC_STRUCTURE_MAX_DEPTH } from '../domain/models/flaGraphicStructure';

export const DESKTOP_AUTOMATION_PROTOCOL = 1 as const;
export const DESKTOP_AUTOMATION_MAX_REQUEST_BYTES = 64 * 1024;
export const DESKTOP_AUTOMATION_TIMEOUT_MS = 20_000;

const TimeMsSchema = z.number().int().nonnegative();
const PresetParametersSchema = z.object({
  startMs: TimeMsSchema.optional(), durationMs: z.number().int().positive().optional(),
  targetX: z.number().finite().optional(), targetY: z.number().finite().optional(), scaleFactor: z.number().finite().optional(),
  amplitudeX: z.number().finite().optional(), amplitudeY: z.number().finite().optional(), frequencyHz: z.number().finite().optional(),
  expressionId: z.uuid().optional(),
}).strict();
const DialogueEditSchema = z.object({ name: z.literal('dialogue.update'), shotId: z.uuid(), dialogueId: z.uuid(),
  text: z.string().trim().min(1).max(8_000) }).strict();
const DialogueAnchorEditSchema = z.strictObject({
  name: z.literal('dialogue.anchor'), shotId: z.uuid(), dialogueId: z.uuid(),
  edit: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('bind'), eventId: z.uuid(), edge: z.enum(['start', 'end']), offsetMs: z.number().int().safe().optional() }),
    z.strictObject({ kind: z.literal('adjust'), anchorId: z.uuid(), edge: z.enum(['start', 'end']), offsetMs: z.number().int().safe().optional() }),
    z.strictObject({ kind: z.literal('remove'), anchorId: z.uuid() }),
  ]),
});
const DialogueTimingEditSchema = z.strictObject({
  name: z.literal('dialogue.timing'), shotId: z.uuid(), dialogueId: z.uuid(), startMs: TimeMsSchema, endMs: TimeMsSchema,
});
const PresetEditSchema = z.object({ name: z.literal('preset.apply'), shotId: z.uuid(), layerId: z.uuid(),
  presetId: z.enum(['enter-left', 'enter-right', 'move-to', 'scale-emphasis', 'shake', 'expression-switch', 'fade-in', 'fade-out']),
  parameters: PresetParametersSchema.optional(),
}).strict();
const RecipeShape = { shotId: z.uuid(), layerId: z.uuid(), recipeId: z.uuid(), startMs: TimeMsSchema,
  bindings: z.record(z.uuid(), z.uuid().nullable()) };
const RecipeEditSchema = z.object({ name: z.literal('recipe.apply'), ...RecipeShape }).strict();
const UndoSchema = z.object({ name: z.literal('undo') }).strict();
const EditSchema = z.discriminatedUnion('name', [DialogueEditSchema, DialogueAnchorEditSchema, DialogueTimingEditSchema, PresetEditSchema, RecipeEditSchema]);
const LocalNameSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/u);
const ShotTitleSchema = z.string().trim().min(1).max(200);
const ShotCreateSchema = z.strictObject({ name: z.literal('shot.create'), title: ShotTitleSchema,
  durationMs: TimeMsSchema.min(SHOT_MIN_DURATION_MS) });
const ShotRenameSchema = z.strictObject({ name: z.literal('shot.rename'), title: ShotTitleSchema, shotId: z.uuid() });
const BatchEditSchema = z.discriminatedUnion('name', [...EditSchema.options,
  ShotCreateSchema.extend({ as: LocalNameSchema.optional() }),
  ShotRenameSchema.extend({ shotId: z.union([z.uuid(), z.strictObject({ ref: LocalNameSchema })]) }),
]);
const ScriptAudioOverrideSchema = z.object({
  audioAssetId: z.uuid().nullable().optional(),
  sourceStartMs: TimeMsSchema.optional(),
  sourceEndMs: TimeMsSchema.optional(),
}).strict();
const ScriptCommandShape = {
  script: z.string().trim().min(1).max(32_000),
  extendShotForPerformance: z.boolean().optional(),
  speechPace: z.number().min(0.5).max(2).optional(),
  dialogueDurationByOrdinal: z.record(z.string().regex(/^[1-9]\d*$/u), TimeMsSchema.min(1)).optional(),
  excludedDirectiveIds: z.array(z.string().min(1).max(128)).max(128).optional(),
  audioByOrdinal: z.record(z.string().regex(/^\d+$/u), ScriptAudioOverrideSchema).optional(),
  defaultDurationMs: z.number().int().positive().optional(),
  scene: GenesisSceneOverridesSchema.optional(),
  update: GenesisScriptUpdateRequestSchema.optional(),
};
const GraphicNodePathSchema = z.array(z.string().trim().min(1).max(1_000)).min(1).max(FLA_GRAPHIC_STRUCTURE_MAX_DEPTH);
const GraphicNodeTargetShape = { frameOrdinal: TimeMsSchema, nodePath: GraphicNodePathSchema };
const GraphicNodeSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('media-asset'), assetId: z.uuid() }),
  z.strictObject({ kind: z.literal('graphic-node'), animationId: z.uuid(), ...GraphicNodeTargetShape }),
]);
const GraphicDefinitionEditSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('duplicate'), title: NameSchema.optional() }),
  z.strictObject({ kind: z.literal('node.add'), frameOrdinal: TimeMsSchema, layerIndex: TimeMsSchema.optional(),
    source: GraphicNodeSourceSchema, afterNodePath: GraphicNodePathSchema.optional() }),
  z.strictObject({ kind: z.literal('node.replace'), ...GraphicNodeTargetShape, source: GraphicNodeSourceSchema }),
  z.strictObject({ kind: z.literal('node.move'), ...GraphicNodeTargetShape, direction: z.union([z.literal(1), z.literal(-1)]) }),
  z.strictObject({ kind: z.literal('node.remove'), ...GraphicNodeTargetShape }),
  z.strictObject({ kind: z.literal('frame.blank'), frameOrdinal: TimeMsSchema }),
  z.strictObject({ kind: z.literal('frame.copy'), frameOrdinal: TimeMsSchema }),
  z.strictObject({ kind: z.literal('frame.extend'), count: z.number().int().positive() }),
]);
const QueryPage = {
  offset: TimeMsSchema.max(1_000_000).optional(),
  limit: z.number().int().min(1).max(100).optional(),
  search: z.string().trim().min(1).max(200).optional(),
};
const QueryWindow = { fromMs: TimeMsSchema.optional(), toMs: TimeMsSchema.optional() };
const QueryTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('project') }),
  z.strictObject({ kind: z.enum(['shots', 'assets', 'characters']), ...QueryPage }),
  z.strictObject({ kind: z.literal('shot'), shotId: z.uuid() }),
  z.strictObject({ kind: z.literal('layers'), shotId: z.uuid(), ...QueryPage }),
  z.strictObject({ kind: z.literal('asset'), assetId: z.uuid() }),
  z.strictObject({ kind: z.literal('graphics'), ...QueryPage }),
  z.strictObject({ kind: z.literal('graphic-nodes'), animationId: z.uuid(), frameOrdinal: TimeMsSchema,
    parentPath: GraphicNodePathSchema.optional(), ...QueryPage }),
  z.strictObject({ kind: z.literal('character'), characterId: z.uuid(),
    section: z.enum(['expressions', 'parts', 'bones', 'actions']).optional(), ...QueryPage }),
  z.strictObject({ kind: z.literal('dialogues'), shotId: z.uuid(), ...QueryPage, ...QueryWindow }),
  z.strictObject({ kind: z.literal('audio-clips'), shotId: z.uuid(), ...QueryPage, ...QueryWindow }),
  z.strictObject({ kind: z.literal('timeline-events'), shotId: z.uuid(), layerId: z.uuid().optional(), ...QueryPage, ...QueryWindow }),
  z.strictObject({ kind: z.literal('layer-tracks'), shotId: z.uuid(), layerId: z.uuid(), ...QueryPage }),
  z.strictObject({ kind: z.literal('object'), shotId: z.uuid(), layerId: z.uuid(), timeMs: TimeMsSchema.optional() }),
]);

const SessionSchema = z.object({ sessionId: z.uuid(), projectId: z.uuid(), instanceId: z.number().int().nonnegative() }).strict();
const Scene = { session: SessionSchema };
const CompatEditScene = { ...Scene, expectedRevision: TimeMsSchema.optional() };
const ProjectPathSchema = z.string().trim().min(1).max(32_767).refine(
  value => /^(?:[a-z]:[\\/]|\/)/iu.test(value) && !value.startsWith('//'),
  'Use an absolute local path.',
);
const LifecycleGuard = {
  sessionId: z.uuid(),
  expected: z.strictObject({ projectId: z.uuid(), instanceId: TimeMsSchema, revision: TimeMsSchema }).nullable(),
  onDirty: z.enum(['cancel', 'save', 'discard']).optional(),
};
const ResourceSelection = {
  ...Scene, expectedRevision: TimeMsSchema, sourceToken: z.uuid(),
  resources: z.array(ProjectResourceImportSelectionSchema).min(1).max(100),
  reuseIdenticalAssets: z.boolean().optional(),
  reuseDefinitions: z.array(ProjectResourceImportReuseChoiceSchema).max(100).optional(),
};
const GuardedScene = { ...Scene, expectedRevision: TimeMsSchema, shotId: z.uuid() };
const LayerPlacementSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('image'), assetId: z.uuid(), asBackground: z.boolean().optional() }),
  z.strictObject({ kind: z.literal('character'), characterId: z.uuid(), expressionId: z.uuid().optional() }),
  z.strictObject({ kind: z.literal('animation'), animationId: z.uuid(), startTimeMs: TimeMsSchema }),
  z.strictObject({ kind: z.literal('control') }),
]);
const IntentTime = { name: z.string().trim().min(1).max(200), startMs: TimeMsSchema, endMs: TimeMsSchema };
const IntentCreateSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...IntentTime, kind: z.enum(['bgm', 'sfx']) }),
  z.strictObject({ ...IntentTime, kind: z.literal('action'), layerId: z.uuid() }),
]);
const IntentEditSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('create'), intent: IntentCreateSchema }),
  z.strictObject({ kind: z.literal('update'), intentId: z.uuid(), ...IntentTime }),
  z.strictObject({ kind: z.literal('duplicate'), intentId: z.uuid() }),
  z.strictObject({ kind: z.literal('remove'), intentId: z.uuid() }),
]);
const IntentBindingShape = {
  shotId: z.uuid(), intentId: z.uuid(),
  source: CreativeIntentSourceSchema,
};

export const DesktopAutomationCommandSchema = z.discriminatedUnion('name', [
  z.object({ name: z.literal('state') }).strict(),
  z.strictObject({ name: z.literal('query'), target: QueryTargetSchema }),
  z.strictObject({ name: z.literal('asset.import'), ...Scene, expectedRevision: TimeMsSchema,
    paths: z.array(ProjectPathSchema).min(1).max(100) }),
  z.strictObject({ name: z.literal('resource.source'), ...Scene, expectedRevision: TimeMsSchema, sourceRoot: ProjectPathSchema }),
  z.strictObject({ name: z.literal('resource.preview'), ...ResourceSelection }),
  z.strictObject({ name: z.literal('resource.apply'), ...ResourceSelection }),
  z.strictObject({ name: z.literal('fla.raster.import'), ...Scene, expectedRevision: TimeMsSchema, inspectionSessionId: z.uuid(),
    sourceLabel: z.string().trim().min(1).max(260), sourceSha256: z.string().regex(/^[a-f0-9]{64}$/u),
    mediaIds: z.array(FlaMediaIdSchema).min(1).max(100).refine(ids => new Set(ids).size === ids.length) }),
  z.strictObject({ name: z.literal('audio.place'), ...GuardedScene, assetId: z.uuid(), role: z.enum(['bgm', 'sfx']),
    startMs: TimeMsSchema, endMs: TimeMsSchema.optional(), offsetMs: TimeMsSchema.optional(),
    title: NameSchema.optional(), volume: z.number().min(0).max(2).optional() }),
  z.strictObject({ name: z.literal('audio.edit'), ...GuardedScene, clipId: z.uuid(), edit: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('move'), startMs: TimeMsSchema }),
    z.strictObject({ kind: z.literal('trim-start'), startMs: TimeMsSchema }),
    z.strictObject({ kind: z.literal('trim-end'), endMs: TimeMsSchema }),
    z.strictObject({ kind: z.literal('volume'), volume: z.number().min(0).max(2) }),
  ]) }),
  z.strictObject({ name: z.literal('dialogue.create'), ...GuardedScene, pointTimeMs: TimeMsSchema,
    text: z.string().trim().min(1).max(8_000), speaker: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('narrator') }),
      z.strictObject({ kind: z.literal('character'), characterId: z.uuid() }),
    ]) }),
  z.strictObject({ name: z.literal('navigate'), ...Scene, shotId: z.uuid(),
    layerId: z.uuid().nullable().optional(), timeMs: TimeMsSchema.optional() }),
  z.strictObject({ name: z.literal('camera.edit'), ...GuardedScene, edit: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('mode'), mode: ShotCameraModeSchema }),
    z.strictObject({ kind: z.literal('auto-framing'), framing: ShotCameraAutoFramingSchema.nullable() }),
    z.strictObject({ kind: z.literal('key.set'), timeMs: TimeMsSchema, changes: ShotCameraKeySchema
      .omit({ timeMs: true, dialogueAnchorId: true }).partial() }),
    z.strictObject({ kind: z.literal('key.move'), fromTimeMs: TimeMsSchema, toTimeMs: TimeMsSchema }),
    z.strictObject({ kind: z.literal('key.remove'), timeMs: TimeMsSchema }),
  ]) }),
  z.strictObject({ name: z.literal('redo'), session: SessionSchema, expectedRevision: TimeMsSchema }),
  z.strictObject({ name: z.literal('project.create'), ...LifecycleGuard, parentDirectory: ProjectPathSchema, projectName: ProjectNameSchema }),
  z.strictObject({ name: z.literal('project.open'), ...LifecycleGuard, projectRoot: ProjectPathSchema }),
  z.strictObject({ name: z.literal('project.close'), ...LifecycleGuard }),
  z.strictObject({ name: z.literal('project.save'), sessionId: LifecycleGuard.sessionId, expected: LifecycleGuard.expected }),
  ShotCreateSchema.extend({ ...Scene, expectedRevision: TimeMsSchema }),
  ShotRenameSchema.extend({ ...Scene, expectedRevision: TimeMsSchema }),
  z.strictObject({ name: z.literal('shot.edit'), ...GuardedScene, edit: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('duration'), durationMs: TimeMsSchema.min(SHOT_MIN_DURATION_MS) }),
    z.strictObject({ kind: z.literal('move'), index: TimeMsSchema }),
    z.strictObject({ kind: z.literal('duplicate'), mode: z.enum(['full', 'structure-only']).optional(), includeNonDialogueAudio: z.boolean().optional() }),
  ]) }),
  z.strictObject({ name: z.literal('shot.from-template'), ...Scene, expectedRevision: TimeMsSchema,
    templateId: z.uuid(), title: ShotTitleSchema.optional(), durationMs: TimeMsSchema.min(SHOT_MIN_DURATION_MS).optional() }),
  z.strictObject({ name: z.literal('layer.place'), ...GuardedScene, source: LayerPlacementSchema,
    position: z.strictObject({ x: z.number().finite(), y: z.number().finite() }).optional() }),
  z.strictObject({ name: z.literal('layer.edit'), ...GuardedScene, layerId: z.uuid(), edit: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('rename'), title: ShotTitleSchema }),
    z.strictObject({ kind: z.literal('lock'), locked: z.boolean() }),
    z.strictObject({ kind: z.literal('reorder'), order: z.enum(['forward', 'backward', 'front', 'back']) }),
    z.strictObject({ kind: z.literal('delete'), timeMs: TimeMsSchema }),
    z.strictObject({ kind: z.literal('transform'), scope: z.literal('base'), mode: z.enum(['absolute', 'relative']),
      transform: z.strictObject({
        x: z.number().finite().optional(), y: z.number().finite().optional(),
        scaleX: z.number().finite().optional(), scaleY: z.number().finite().optional(),
        rotationDeg: z.number().finite().optional(), opacity: z.number().finite().optional(),
      }).refine(patch => Object.values(patch).some(value => value !== undefined), 'Provide an authored transform field.'),
    }),
  ]) }),
  z.strictObject({ name: z.literal('layer.keyframe'), ...GuardedScene, layerId: z.uuid(), edit: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('upsert'), timeMs: TimeMsSchema,
      values: z.partialRecord(TransformAnimationPropertySchema, z.number().finite())
        .refine(values => Object.keys(values).length > 0, 'Provide at least one authored root key value.') }),
    z.strictObject({ kind: z.literal('move'), fromTimeMs: TimeMsSchema, toTimeMs: TimeMsSchema }),
    z.strictObject({ kind: z.literal('copy'), fromTimeMs: TimeMsSchema, toTimeMs: TimeMsSchema }),
    z.strictObject({ kind: z.literal('delete'), timeMs: TimeMsSchema }),
    z.strictObject({ kind: z.literal('easing'), timeMs: TimeMsSchema, property: TransformAnimationPropertySchema,
      curve: z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('preset'), easing: AnimationInterpolationSchema }),
        z.strictObject({ kind: z.literal('bezier'), bezier: AnimationBezierSchema }),
      ]) }),
  ]) }),
  DialogueEditSchema.extend(CompatEditScene), DialogueAnchorEditSchema.extend(CompatEditScene), DialogueTimingEditSchema.extend(CompatEditScene), PresetEditSchema.extend(CompatEditScene), RecipeEditSchema.extend(CompatEditScene), UndoSchema.extend(CompatEditScene),
  z.object({ name: z.literal('recipe.preview'), ...RecipeShape, ...Scene }).strict(),
  z.strictObject({ name: z.literal('arrangement.edit'), ...Scene, shotId: z.uuid(), expectedRevision: TimeMsSchema, edit: IntentEditSchema }),
  z.strictObject({ name: z.literal('arrangement.plan'), ...Scene, ...IntentBindingShape }),
  z.strictObject({ name: z.literal('arrangement.apply'), ...Scene, ...IntentBindingShape, expectedRevision: TimeMsSchema, acceptActionChanges: z.boolean().optional() }),
  z.strictObject({ name: z.literal('character.create'), ...Scene, expectedRevision: TimeMsSchema,
    title: NameSchema, assetId: z.uuid(), expressionName: NameSchema.optional() }),
  z.strictObject({ name: z.literal('character.bone.create'), ...Scene, expectedRevision: TimeMsSchema, characterId: z.uuid(),
    bone: CharacterBoneSchema.pick({ name: true, parentBoneId: true, partId: true, restLocal: true, length: true,
      minDeg: true, maxDeg: true, inheritRotation: true }).partial({ restLocal: true }),
  }),
  z.strictObject({ name: z.literal('graphic.create'), ...GuardedScene, layerId: z.uuid(), frameOrdinal: TimeMsSchema,
    nodePaths: z.array(GraphicNodePathSchema).min(1).max(64), title: NameSchema.optional() }),
  z.strictObject({ name: z.literal('graphic.edit'), ...Scene, expectedRevision: TimeMsSchema,
    animationId: z.uuid(), scope: z.literal('definition'), edit: GraphicDefinitionEditSchema }),
  z.strictObject({ name: z.literal('graphic.instance.detach'), ...GuardedScene, layerId: z.uuid(),
    animationId: z.uuid(), title: NameSchema.optional() }),
  z.strictObject({ name: z.literal('character.appearance.source'), ...Scene }),
  z.object({ name: z.literal('character.appearance.plan'), ...CharacterAppearanceShape, sourceToken: z.uuid().optional(), ...Scene }).strict(),
  z.object({ name: z.literal('character.appearance.apply'), expectedRevision: TimeMsSchema, ...CharacterAppearanceShape, sourceToken: z.uuid().optional(), ...Scene }).strict(),
  z.strictObject({ name: z.literal('completion.plan'), ...Scene, choices: z.array(GenesisCompletionChoiceSchema).min(1).max(40) }),
  z.strictObject({ name: z.literal('completion.apply'), ...Scene, choices: z.array(GenesisCompletionChoiceSchema).min(1).max(40),
    expectedRevision: TimeMsSchema, allowPartial: z.boolean().optional(), acceptActionChanges: z.boolean().optional() }),
  z.strictObject({ name: z.literal('visual.plan'), edit: GenesisVisualEditSchema, ...Scene }),
  z.strictObject({ name: z.literal('visual.apply'), planToken: z.uuid(), expectedRevision: TimeMsSchema, ...Scene }),
  z.object({ name: z.literal('script.plan'), ...ScriptCommandShape, ...Scene }).strict(),
  z.object({ name: z.literal('script.apply'), ...ScriptCommandShape, planToken: z.uuid().optional(), allowPartialConfirm: z.boolean().optional(), ...Scene }).strict(),
  z.object({ name: z.literal('batch'), ...Scene, expectedRevision: TimeMsSchema.optional(), operations: z.array(BatchEditSchema).min(1).max(32) }).strict(),
  z.object({ name: z.literal('sequence'), ...CompatEditScene, operations: z.array(z.union([EditSchema, UndoSchema])).min(1).max(32) }).strict(),
]);
export const DesktopAutomationSocketCommandSchema = z.discriminatedUnion('name', [
  ...DesktopAutomationCommandSchema.options,
  z.strictObject({ name: z.literal('session.info') }),
  z.strictObject({ name: z.literal('fla.inspect.start'), sourcePath: ProjectPathSchema.refine(value => /\.fla$/iu.test(value)) }),
  z.strictObject({ name: z.literal('fla.inspect.status'), jobId: z.uuid(),
    offset: TimeMsSchema.max(1_000_000).optional(), limit: z.number().int().min(1).max(100).optional() }),
  z.strictObject({ name: z.literal('fla.inspect.cancel'), jobId: z.uuid() }),
  z.strictObject({ name: z.literal('capabilities') }),
  z.strictObject({ name: z.literal('help'), command: z.string().min(1).max(100) }),
]);
export const DesktopAutomationSocketRequestSchema = z.object({
  protocol: z.literal(DESKTOP_AUTOMATION_PROTOCOL),
  credential: z.string().regex(/^[a-f0-9]{64}$/u),
  command: DesktopAutomationSocketCommandSchema,
}).strict();

export const DesktopAutomationStatusSchema = z.object({
  protocol: z.literal(DESKTOP_AUTOMATION_PROTOCOL),
  appVersion: z.string(),
  sessionFile: z.string(),
  cliFile: z.string(),
}).strict().nullable();

/** A point-in-time, object-independent view from the session's editor. */
export const DesktopAutomationAvailabilityContextSchema = z.strictObject({
  hasProject: z.boolean(),
  dirty: z.boolean(),
  paused: z.boolean(),
  busy: z.boolean(),
  navigationBlocked: z.boolean(),
  lifecycleAvailable: z.boolean(),
  visualAvailable: z.boolean(),
});
export type DesktopAutomationAvailabilityContext = z.infer<typeof DesktopAutomationAvailabilityContextSchema>;

export const DesktopAutomationRendererRequestSchema = z.object({
  requestId: z.uuid(),
  sessionId: z.uuid(),
  appVersion: z.string(),
  deadlineMs: z.number().int().positive(),
  command: DesktopAutomationCommandSchema,
}).strict();

export const DesktopAutomationResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), data: z.record(z.string(), z.unknown()) }).strict(),
  z.object({ ok: z.literal(false), code: z.enum([
    'INVALID_REQUEST', 'UNAUTHORIZED', 'UNAVAILABLE', 'TIMEOUT', 'NO_PROJECT', 'STALE_SESSION', 'NOT_FOUND', 'REVISION_CONFLICT', 'PAUSED', 'UNSAVED_CHANGES', 'COMMAND_FAILED',
  ]), message: z.string(), recovery: ProjectResourceImportRecoverySchema.optional(), outcomeUnknown: z.boolean().optional(),
  partial: z.strictObject({
    kind: z.literal('project.create'), created: z.literal(true), opened: z.boolean(), createdRoot: z.string().min(1).max(32_767),
  }).optional() }).strict(),
]);

// Renderer redeems an already authenticated, one-use Main request. No source paths on this IPC.
export const DesktopAutomationImportGrantSchema = z.strictObject({ requestId: z.uuid(), projectRoot: ProjectPathSchema });
export type DesktopAutomationImportGrant = z.infer<typeof DesktopAutomationImportGrantSchema>;

export const DesktopAutomationRendererResponseSchema = z.object({
  requestId: z.uuid(), result: DesktopAutomationResultSchema,
}).strict();

export type DesktopAutomationRendererRequest = z.infer<typeof DesktopAutomationRendererRequestSchema>;
export type DesktopAutomationRendererResponse = z.infer<typeof DesktopAutomationRendererResponseSchema>;
export type DesktopAutomationResult = z.infer<typeof DesktopAutomationResultSchema>;
export type DesktopAutomationStatus = z.infer<typeof DesktopAutomationStatusSchema>;
export type DesktopAutomationEdit = z.infer<typeof EditSchema>;
