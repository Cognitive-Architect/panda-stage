import { EffectDriverSchema, effectDriverTime } from './effectCue';
import type { Shot } from './shot';
import { CharacterBodyPoseSchema } from './character';
import { ShotCameraKeySchema } from './shotCamera';
import { EnsembleExchangeRunSchema, EnsembleExchangeSchema } from './ensembleExchange';
import { EditorialCharacterKnowledgeStateSchema } from './editorialReveal';
import { LayerProceduralControllerSchema } from './layerProceduralMotion';
import { ComicCueTimingSchema, ComicListenerGazeSchema } from './comicPerfCue';
import { EnsembleReferenceSchema } from './ensembleReference';
import { z } from 'zod';
import { FiniteNumberSchema, IdSchema, NameSchema } from './common';
import { CHARACTER_ACTION_SOURCE_MIN_RATE, CHARACTER_ACTION_SOURCE_MAX_RATE } from '../constants';

const StepBase = { id: IdSchema, offsetMs: z.number().int().nonnegative() };
const Duration = { durationMs: z.number().int().positive() };

const BuiltinPresetSchema = z.enum([
  'enter-left', 'enter-right', 'move-to', 'scale-emphasis', 'shake', 'fade-in', 'fade-out',
]);

export const ActionRecipePresetParametersSchema = z.object({
  targetX: FiniteNumberSchema.optional(),
  targetY: FiniteNumberSchema.optional(),
  scaleFactor: FiniteNumberSchema.optional(),
  amplitudeX: FiniteNumberSchema.optional(),
  amplitudeY: FiniteNumberSchema.optional(),
  frequencyHz: FiniteNumberSchema.optional(),
}).strict();
export type ActionRecipePresetParameters = z.infer<typeof ActionRecipePresetParametersSchema>;
export type ActionRecipePresetOverrides = Readonly<Record<string, ActionRecipePresetParameters>>;

export const ActionRecipeStepSchema = z.discriminatedUnion('kind', [
  z.object({
    ...StepBase, ...Duration, kind: z.literal('preset'), presetId: BuiltinPresetSchema,
    parameters: ActionRecipePresetParametersSchema.optional(),
  }).strict(),
  z.object({ ...StepBase, ...Duration, kind: z.literal('expression'), preferredName: NameSchema.optional() }).strict(),
  z.object({ ...StepBase, ...Duration, kind: z.literal('action'), preferredName: NameSchema.optional() }).strict(),
  z.object({ ...StepBase, kind: z.literal('motion'), presetId: IdSchema }).strict(),
]);

export const ComicOccurrenceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('dialogue'), id: IdSchema, edge: z.enum(['start', 'end']) }),
  z.strictObject({ kind: z.literal('event'), id: IdSchema, edge: z.enum(['start', 'end']) }),
  z.strictObject({ kind: z.literal('cue'), id: IdSchema }),
]);
export function comicOccurrenceTime(shot: Shot, occurrence: z.infer<typeof ComicOccurrenceSchema>): number | undefined {
  if (occurrence.kind === 'cue') {
    const cue = shot.effectCues?.find(row => row.id === occurrence.id);
    return cue && effectDriverTime(shot, cue.driver);
  }
  return effectDriverTime(shot, occurrence);
}
export const ComicExtractionSchema = z.strictObject({
  occurrence: ComicOccurrenceSchema,
  trigger: z.string().trim().min(1).max(120), purpose: z.string().trim().min(1).max(120),
  roles: z.array(z.strictObject({ layerId: z.uuid(), label: z.string().trim().min(1).max(120),
    knowledge: EditorialCharacterKnowledgeStateSchema.optional() })).min(1).max(8),
  gazeIds: z.array(IdSchema).max(8).optional(),
  proceduralIds: z.array(z.uuid()).max(32).optional(),
  eventIds: z.array(z.uuid()).max(96), dialogueIds: z.array(z.uuid()).max(48), cueIds: z.array(z.uuid()).max(24),
});

const EnsembleRoleId = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/u);
const EnsembleOffset = z.strictObject({ x: FiniteNumberSchema.min(-8192).max(8192), y: FiniteNumberSchema.min(-8192).max(8192) });
export const EnsembleRoleSchema = z.strictObject({ id: EnsembleRoleId, label: NameSchema, kind: z.enum(['actor', 'prop']),
  offset: EnsembleOffset.optional(), knowledge: EditorialCharacterKnowledgeStateSchema.optional() });
const EnsembleStepBase = { id: IdSchema, slot: EnsembleRoleId,
  offsetMs: z.number().int().min(-60_000).max(60_000).default(0),
  syncId: EnsembleRoleId.optional(), requires: z.array(IdSchema).max(20).optional() };
export const EnsembleRecipeStepSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...EnsembleStepBase, ...Duration, kind: z.literal('action'), preferredName: NameSchema,
    fallback: BuiltinPresetSchema.optional(), sourceStartMs: z.number().int().nonnegative().optional(),
    sourceEndMs: z.number().int().positive().optional(), sourceRate: z.number().finite().min(CHARACTER_ACTION_SOURCE_MIN_RATE).max(CHARACTER_ACTION_SOURCE_MAX_RATE).optional(),
    reverse: z.boolean().optional(), loop: z.boolean().optional() }),
  z.strictObject({ ...EnsembleStepBase, ...Duration, kind: z.literal('expression'), preferredName: NameSchema }),
  z.strictObject({ ...EnsembleStepBase, ...Duration, kind: z.literal('preset'), presetId: BuiltinPresetSchema,
    parameters: ActionRecipePresetParametersSchema.optional(), relativeTarget: EnsembleOffset.optional() }),
  z.strictObject({ ...EnsembleStepBase, kind: z.literal('mouth'), state: z.enum(['open', 'rest']) }),
  z.strictObject({ ...EnsembleStepBase, ...Duration, kind: z.literal('dialogue'), text: z.string().trim().min(1).max(8_000),
    audioAssetId: IdSchema.optional(), sourceOffsetMs: z.number().int().nonnegative().optional(),
    subtitleHidden: z.boolean().optional(), autoSpeechDisabled: z.boolean().optional() }),
  z.strictObject({ ...EnsembleStepBase, ...Duration, kind: z.literal('sound'), assetId: IdSchema, role: z.enum(['bgm', 'sfx']).optional(), sourceOffsetMs: z.number().int().nonnegative().optional(),
    volume: z.number().finite().min(0).max(2).optional() }),
  z.strictObject({ ...EnsembleStepBase, ...Duration, kind: z.literal('effect'), style: z.enum(['burst', 'speed-lines', 'flash']),
    radius: z.number().positive().max(2048), count: z.number().int().min(1).max(32).optional(), templateSlot: EnsembleRoleId.optional(), templateAssetId: IdSchema.optional() }),
  z.strictObject({ ...EnsembleStepBase, ...Duration, kind: z.literal('comic-controller'),
    source: LayerProceduralControllerSchema }).refine(step => step.source.kind === 'spring' && step.durationMs === step.source.endMs - step.source.startMs),
  z.strictObject({ ...EnsembleStepBase, kind: z.literal('comic-gaze'), dialogueStepId: IdSchema,
    targetSlot: EnsembleRoleId, calibration: ComicListenerGazeSchema.omit({ dialogueId: true, eventTrigger: true, listenerLayerId: true, targetLayerId: true, originPartId: true, eyePartId: true }),
    preferredOriginPart: NameSchema, preferredEyePart: NameSchema.optional() }),
  z.strictObject({ ...EnsembleStepBase, kind: z.literal('comic-visual'), dialogueStepId: IdSchema,
    timing: ComicCueTimingSchema.omit({ dialogueId: true }), target: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('expression'), preferredName: NameSchema }),
      z.strictObject({ kind: z.literal('visibility'), visible: z.boolean(), scope: z.enum(['eyes', 'style', 'prop', 'spirit']).optional() }),
    ]) }),
  z.strictObject({ ...EnsembleStepBase, kind: z.literal('prop'), propSlot: EnsembleRoleId }),
  z.strictObject({ ...EnsembleStepBase, ...Duration, kind: z.literal('pause') }),
  z.strictObject({ ...EnsembleStepBase, kind: z.literal('pose'), pose: CharacterBodyPoseSchema }),
  z.strictObject({ ...EnsembleStepBase, kind: z.literal('camera-key'),
    key: ShotCameraKeySchema.omit({ timeMs: true, dialogueAnchorId: true }).strict(),
    sourceWidth: z.number().positive(), sourceHeight: z.number().positive() }),
  z.strictObject({ ...EnsembleStepBase, ...Duration, kind: z.literal('camera'),
    preset: z.enum(['push-in', 'pull-out', 'pan-horizontal', 'pan-vertical', 'a-to-b', 'return-to-full-stage']),
    fromSlot: EnsembleRoleId.optional(), amplitude: z.number().finite().min(-2048).max(2048).optional() }),
]);
export const EnsembleRecipeSchema = z.strictObject({
  roles: z.array(EnsembleRoleSchema).max(8),
  markers: z.array(z.strictObject({ id: EnsembleRoleId, label: NameSchema, offsetMs: z.number().int().nonnegative(), comicSourceCue: z.strictObject({ id: IdSchema, driver: EffectDriverSchema }).optional() })).max(24).default([]),
  steps: z.array(EnsembleRecipeStepSchema).max(48),
  comic: z.strictObject({ sourceShotId: IdSchema, trigger: NameSchema, purpose: NameSchema,
    occurrence: ComicOccurrenceSchema, triggerOffsetMs: z.number().int().nonnegative(), triggerDialogueStepId: IdSchema.optional(),
    triggerRoleSlot: EnsembleRoleId.optional(), triggerEventType: NameSchema.optional(), triggerCueDriverKind: NameSchema.optional() }).optional(),
  exchange: EnsembleExchangeSchema.optional(),
  reference: EnsembleReferenceSchema.optional(),
  /** Detached evidence can be reused without materializing any partner motion. */
  referenceTargets: z.enum(['evidence-only', 'motion-only']).optional(),
}).superRefine((recipe, context) => {
  if (!recipe.steps.length && !recipe.exchange) context.addIssue({ code: 'custom', message: '多人配方需要步骤或交接节拍。' });
  if (!recipe.comic && recipe.roles.length < 2 && (recipe.exchange || recipe.reference || recipe.markers.length > 0 ||
    (recipe.roles.length === 0
      ? recipe.steps.some(step => !(step.kind === 'camera-key' && step.slot === 'camera' || step.kind === 'sound' && step.slot === 'sound'))
      : recipe.roles[0]?.kind !== 'actor' || recipe.steps.some(step => step.kind !== 'pose' && step.kind !== 'pause' && step.kind !== 'camera-key' && step.kind !== 'action' && step.kind !== 'expression' && step.kind !== 'sound'))))
    context.addIssue({ code: 'custom', message: '仅独立机位、声音、单演员动作、表情、姿势与停顿可以少于两个角色槽。' });
  if (recipe.comic && (recipe.exchange || recipe.reference || recipe.steps.some(step => step.kind === 'pause' || step.kind === 'camera' || step.kind === 'camera-key')))
    context.addIssue({ code: 'custom', message: '包袱模板只保存选定表演和实际节拍，不改变目标原有停顿、机位或争抢。' });
  if (recipe.referenceTargets && !recipe.reference) context.addIssue({ code: 'custom', message: '仅保留参考证据时需要实际参考。' });
  if (recipe.exchange && (recipe.reference || recipe.roles.length !== 3 || recipe.markers.length > 0 ||
    recipe.steps.some(step => step.slot === 'prop' || step.kind !== 'action' && step.kind !== 'preset') ||
    !recipe.roles.some(row => row.id === 'first' && row.kind === 'actor') ||
    !recipe.roles.some(row => row.id === 'second' && row.kind === 'actor') ||
    !recipe.roles.some(row => row.id === 'prop' && row.kind === 'prop'))) {
    context.addIssue({ code: 'custom', message: '物件争抢需要两位独立演员和一个道具槽。' });
  }
  if (recipe.comic && (
      recipe.comic.occurrence.kind === 'dialogue' && !recipe.steps.some(step => step.id === recipe.comic?.triggerDialogueStepId && step.kind === 'dialogue') ||
      recipe.comic.occurrence.kind === 'event' && (!recipe.comic.triggerRoleSlot || !recipe.comic.triggerEventType || !recipe.roles.some(role => role.id === recipe.comic?.triggerRoleSlot)) ||
      recipe.comic.occurrence.kind === 'cue' && !recipe.comic.triggerCueDriverKind))
    context.addIssue({ code: 'custom', message: '触发对象的原生类型或语义角色未记录。' });
  const roleIds = new Set(recipe.roles.map(row => row.id)), markerIds = new Set(recipe.markers.map(row => row.id));
  const stepIds = new Set(recipe.steps.map(row => row.id));
  if (roleIds.size !== recipe.roles.length || markerIds.size !== recipe.markers.length || stepIds.size !== recipe.steps.length)
    context.addIssue({ code: 'custom', message: '角色槽、同步点或步骤身份重复。' });
  if (recipe.reference) {
    const { primarySlot, subjects, source, handoffFrames } = recipe.reference;
    const inside = (frame: number) => frame >= source.firstFrame && frame <= source.lastFrame;
    if (primarySlot && recipe.roles.find(role => role.id === primarySlot)?.kind !== 'actor' ||
      new Set(subjects.map(subject => subject.slot)).size !== subjects.length ||
      subjects.length !== roleIds.size || subjects.some(subject => !roleIds.has(subject.slot) ||
        !inside(subject.regionFrame) || subject.marks.some(mark => !inside(mark.frame))) || handoffFrames.some(frame => !inside(frame))) {
      context.addIssue({ code: 'custom', message: '多人参考的对象或原帧范围与配方不一致。' });
    }
  }
  for (const [index, row] of recipe.steps.entries()) {
    if ((!roleIds.has(row.slot) && !((recipe.comic || recipe.roles.length < 2) && (row.kind === 'camera-key' && row.slot === 'camera' || row.kind === 'sound' && row.slot === 'sound'))) || row.syncId && !markerIds.has(row.syncId) || row.requires?.some(id => id === row.id || !stepIds.has(id)) ||
      row.kind === 'comic-controller' && !recipe.comic ||
      row.kind === 'comic-gaze' && (!recipe.comic || !row.requires?.includes(row.dialogueStepId) || !roleIds.has(row.targetSlot) ||
        !recipe.steps.some(step => step.id === row.dialogueStepId && step.kind === 'dialogue')) ||
      row.kind === 'comic-visual' && (!recipe.comic || !row.requires?.includes(row.dialogueStepId) ||
        !recipe.steps.some(step => step.id === row.dialogueStepId && step.kind === 'dialogue')) ||
      row.kind === 'prop' && (row.propSlot === row.slot || recipe.roles.find(role => role.id === row.propSlot)?.kind !== 'prop') ||
      row.kind === 'camera' && row.fromSlot && !roleIds.has(row.fromSlot) ||
      row.kind === 'effect' && row.templateSlot && recipe.roles.find(role => role.id === row.templateSlot)?.kind !== 'prop') context.addIssue({ code: 'custom',
        path: ['steps', index], message: '步骤引用了不存在的角色、道具、同步点或前置步骤。' });
  }
});
export type EnsembleRecipe = z.infer<typeof EnsembleRecipeSchema>;
export type EnsembleRecipeStep = z.infer<typeof EnsembleRecipeStepSchema>;
export const EnsembleRecipeRunSchema = z.strictObject({
  shotId: IdSchema, recipeId: IdSchema, exchange: EnsembleExchangeRunSchema.optional(), startMs: z.number().int().nonnegative(),
  slotBindings: z.record(EnsembleRoleId, IdSchema.nullable()),
  stepBindings: z.record(IdSchema, IdSchema.nullable()).optional(),
  comicTrigger: ComicOccurrenceSchema.optional(),
  comicTokens: z.record(IdSchema, z.string().trim().min(1).max(64)).optional(),
  comicGazeParts: z.record(IdSchema, z.strictObject({ originPartId: IdSchema, eyePartId: IdSchema.optional() })).optional(),
  comicKnowledge: z.record(EnsembleRoleId, EditorialCharacterKnowledgeStateSchema).optional(),
  tempo: z.number().finite().min(0.25).max(4).default(1),
  strength: z.number().finite().min(0).max(2).default(1),
  spacing: z.number().finite().min(0.1).max(4).default(1),
});
export type EnsembleRecipeRun = z.infer<typeof EnsembleRecipeRunSchema>;
export type EnsembleRecipeRunInput = z.input<typeof EnsembleRecipeRunSchema>;

export function ensembleRecipeAssetDependencies(ensemble: EnsembleRecipe | undefined) {
  return [...new Map((ensemble?.steps ?? []).flatMap((step): Array<[string, { id: string; kind: 'image' | 'audio' }]> => {
    if (step.kind === 'sound') return [[step.assetId, { id: step.assetId, kind: 'audio' }]];
    if (step.kind === 'dialogue' && step.audioAssetId) return [[step.audioAssetId, { id: step.audioAssetId, kind: 'audio' }]];
    if (step.kind === 'effect' && step.templateAssetId) return [[step.templateAssetId, { id: step.templateAssetId, kind: 'image' }]];
    return [];
  })).values()];
}

export const ActionRecipeSchema = z.object({
  id: IdSchema,
  name: NameSchema,
  steps: z.array(ActionRecipeStepSchema).max(32).refine(
    (steps) => new Set(steps.map(({ id }) => id)).size === steps.length,
    'Recipe step IDs must be unique.',
  ),
  ensemble: EnsembleRecipeSchema.optional(),
}).strict().refine(recipe => recipe.steps.length > 0 || recipe.ensemble !== undefined, 'A recipe needs at least one step.');

export type ActionRecipe = z.infer<typeof ActionRecipeSchema>;
export type ActionRecipeStep = z.infer<typeof ActionRecipeStepSchema>;
