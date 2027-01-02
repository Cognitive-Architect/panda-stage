import { z } from 'zod';
import { DesktopScriptInputSchema } from './structured-script-input';
import { GenesisAdaptationUpdateRequestSchema, GenesisSceneOverridesSchema } from './genesis-script-api';

const maxShots = 128;
const key = z.string().regex(/^[a-zA-Z][\w-]{0,63}$/u);
export const EpisodeShotGapSchema = z.strictObject({ shotKey: key, message: z.string() });
export const EpisodeRequirementGapSchema = EpisodeShotGapSchema.extend({
  key, sourceActionIds: z.array(z.uuid()).optional(),
});
const note = z.string().trim().min(1).max(2000);
const reference = z.discriminatedUnion('kind', [
  z.strictObject({ key, kind: z.literal('character'), id: z.uuid() }),
  z.strictObject({ key, kind: z.literal('asset'), id: z.uuid(), sha256: z.hash('sha256') }),
  z.strictObject({ key, kind: z.literal('assembly'), id: z.uuid(), characterId: z.uuid() }),
  z.strictObject({ key, kind: z.enum(['appearance', 'dialogue']), id: z.uuid(), shotId: z.uuid() }),
  z.strictObject({ key, kind: z.literal('occurrence'), id: z.uuid(), sequenceId: z.uuid(), shotId: z.uuid() }),
]);
// Free text is preserved for review, never interpreted as permission to edit.
const ms = z.int().nonnegative();
const layer = z.union([z.uuid(), z.strictObject({ cast: ms }), z.strictObject({ prop: ms })]);
const line = z.union([z.uuid(), z.strictObject({ ordinal: z.int().positive() })]);
const base = { key, detail: note, required: z.boolean() };
const requirement = z.discriminatedUnion('kind', [
  z.strictObject({ ...base, kind: z.literal('background'), edit: z.strictObject({ assetId: z.uuid().nullable() }).optional() }),
  z.strictObject({ ...base, kind: z.literal('composition'), edit: z.strictObject({ layer, x: z.number(), y: z.number() }).optional() }),
  z.strictObject({ ...base, kind: z.literal('occlusion'), edit: z.strictObject({ layer, visible: z.boolean() }).optional() }),
  z.strictObject({ ...base, kind: z.literal('camera'), edit: z.strictObject({ mode: z.enum(['static', 'speaker-focus', 'manual']) }).optional() }),
  z.strictObject({ ...base, kind: z.literal('keyframe'), edit: z.strictObject({ timeMs: ms, zoom: z.number().min(1).max(8), centerX: z.number(), centerY: z.number() }).optional() }),
  z.strictObject({ ...base, kind: z.literal('pose'), edit: z.strictObject({ layer, timeMs: ms, poseId: z.uuid() }).optional() }),
  z.strictObject({ ...base, kind: z.literal('action'), edit: z.strictObject({ layer, startMs: ms, endMs: ms, action: z.union([z.uuid(), z.strictObject({ name: note })]) }).optional() }),
  z.strictObject({ ...base, kind: z.enum(['expression', 'reaction']), edit: z.strictObject({ layer, timeMs: ms, expressionId: z.uuid() }).optional() }),
  z.strictObject({ ...base, kind: z.literal('mouth'), edit: z.strictObject({ layer, timeMs: ms, state: z.enum(['rest', 'open']) }).optional() }),
  z.strictObject({ ...base, kind: z.literal('subtitle'), edit: z.strictObject({ line, hidden: z.boolean() }).optional() }),
  z.strictObject({ ...base, kind: z.literal('style'), edit: z.strictObject({ line, subtitleStyleId: z.uuid() }).optional() }),
  z.strictObject({ ...base, kind: z.literal('effect'), edit: z.strictObject({ layer, blur: ms.max(32) }).optional() }),
  z.strictObject({ ...base, kind: z.literal('lock'), edit: z.strictObject({ layer, locked: z.literal(true) }).optional() }),
  z.strictObject({ ...base, kind: z.literal('exception'), edit: z.strictObject({ preserveLayer: layer }).optional() }),
  z.strictObject({ ...base, kind: z.enum(['speech', 'thought', 'voiceover']), edit: z.strictObject({ line }).optional() }),
  z.strictObject({ ...base, kind: z.literal('voice'), edit: z.strictObject({ line, voiceProfileId: z.uuid() }).optional() }),
  z.strictObject({ ...base, kind: z.literal('timing'), edit: z.strictObject({ durationMs: ms.positive() }).optional() }),
  z.strictObject({ ...base, kind: z.literal('pause'), edit: z.strictObject({ line, minimumMs: ms }).optional() }),
  z.strictObject({ ...base, kind: z.enum(['sound', 'music']), edit: z.strictObject({ mediaKey: key.optional(), sha256: z.hash('sha256'), startMs: ms, endMs: ms, volume: z.number().min(0).max(2) }).optional() }),
  z.strictObject({ ...base, kind: z.literal('mix'), edit: z.strictObject({ clipId: z.uuid(), volume: z.number().min(0).max(2), muted: z.boolean() }).optional() }),
]);
export type EpisodeRequirement = z.infer<typeof requirement>;
const distinct = (rows: readonly { key: string }[]) => new Set(rows.map(row => row.key)).size === rows.length;

/** V2 uses the existing Genesis script input for planning and guarded local source updates; no external order. */
export const EpisodeCompileMixedSheetSchema = z.strictObject({
  version: z.literal(2),
  source: z.strictObject({ key, version: note }),
  operation: z.enum(['create', 'update']),
  productionMode: z.enum(['draft', 'strict']),
  authorizationRefs: z.array(note).max(128),
  deliveryChecks: z.array(note).max(32),
  update: GenesisAdaptationUpdateRequestSchema.optional(),
  shotOrder: z.array(key).min(2).max(maxShots).optional(),
  moveOccurrence: z.strictObject({
    shotKey: key, referenceKey: key, expectedOrder: z.array(z.uuid()).min(1).max(2048),
    beforeOccurrenceId: z.uuid().nullable(),
  }).optional(),
  expectedSourceOperationId: z.uuid().nullable().optional(),
  shots: z.array(z.strictObject({
    key, fidelity: z.enum(['script-cast', 'storyboard-dialogue', 'director', 'structured']),
    script: DesktopScriptInputSchema,
    // Native Genesis explicit slot bindings for this one input block.
    scene: GenesisSceneOverridesSchema.valueType.optional(),
    performance: z.strictObject({
      mode: z.enum(['ordinary', 'thought', 'continuous', 'protected']).optional(),
      mouthMode: z.enum(['open-close', 'energy', 'acoustic']).optional(),
      camera: z.enum(['still', 'push', 'slow-push', 'punch', 'setup']).optional(),
      durationMs: z.int().positive().optional(), zoom: z.number().gt(1).max(2).optional(),
    }).refine(d => !(d.mode === 'protected' && d.camera) &&
      (!(d.durationMs || d.zoom) || !!d.camera && d.camera !== 'still'), 'Invalid push settings.').optional(),
    targetShotId: z.uuid().nullable().optional(),
    references: z.array(reference).max(128).refine(distinct, 'Duplicate reference key.').optional(),
    expectedShotDigest: z.hash('sha256').optional(),
    dependsOn: z.array(key).max(maxShots).optional(),
    requirements: z.array(requirement).max(128).refine(distinct, 'Duplicate requirement key.').optional(),
  })).min(1).max(maxShots).refine(distinct, 'Duplicate shot key.'),
  previewShotKey: key.optional(),
}).superRefine((sheet, ctx) => {
  if (sheet.operation === 'update' && (!sheet.update || sheet.expectedSourceOperationId === undefined))
    ctx.addIssue({ code: 'custom', path: ['update'], message: 'Update requires exact saved source identity and operation version.' });
  if (sheet.operation === 'create' && (sheet.update || sheet.expectedSourceOperationId !== undefined ||
      sheet.shots.some(row => row.targetShotId)))
    ctx.addIssue({ code: 'custom', path: ['operation'], message: 'Create cannot target existing shots or a saved source.' });
  if (sheet.operation === 'update') sheet.shots.forEach((row, index) => {
    if (row.performance) ctx.addIssue({ code: 'custom', path: ['shots', index, 'performance'],
      message: 'Performance defaults apply to creation only. Preview legacy conversion in Shot Takes.' });
    if (row.targetShotId === undefined)
      ctx.addIssue({ code: 'custom', path: ['shots', index, 'targetShotId'], message: 'Choose exact saved Shot ID or null for new.' });
  });
  const keys = new Set(sheet.shots.map(row => row.key));
  sheet.shots.forEach((row, index) => {
    if (row.dependsOn?.some(key => key === row.key || !keys.has(key)))
      ctx.addIssue({ code: 'custom', path: ['shots', index, 'dependsOn'], message: 'Expected another shot key in this batch.' });
    if (row.expectedShotDigest && !row.targetShotId)
      ctx.addIssue({ code: 'custom', path: ['shots', index, 'expectedShotDigest'], message: 'Expected a saved Shot.' });
  });
  if (sheet.shotOrder) {
    if (sheet.operation !== 'update' || new Set(sheet.shotOrder).size !== sheet.shotOrder.length ||
        sheet.shotOrder.some(key => !keys.has(key)))
      ctx.addIssue({ code: 'custom', path: ['shotOrder'], message: 'Order uses distinct keys from this update.' });
  }
  if (sheet.moveOccurrence) {
    const move = sheet.moveOccurrence;
    const shot = sheet.shots.find(row => row.key === move.shotKey);
    const ref = shot?.references?.find(row => row.key === move.referenceKey);
    if (sheet.operation !== 'update' || ref?.kind !== 'occurrence' || ref.shotId !== shot?.targetShotId)
      ctx.addIssue({ code: 'custom', path: ['moveOccurrence'], message: 'Move requires an exact editorial occurrence of the submitted shot.' });
  }
  if (sheet.shots.reduce((length, row) => length + row.script.length + 5, 0) > 96_000)
    ctx.addIssue({ code: 'custom', path: ['shots'], message: 'Combined script exceeds 96,000-character limit.' });
  if (sheet.previewShotKey && !sheet.shots.some(row => row.key === sheet.previewShotKey))
    ctx.addIssue({ code: 'custom', path: ['previewShotKey'], message: 'Unknown shot key.' });
});
export type EpisodeCompileMixedSheet = z.infer<typeof EpisodeCompileMixedSheetSchema>;
