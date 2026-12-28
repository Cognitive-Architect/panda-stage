import { z } from 'zod';
import { DirectorUnitRevisionSchema } from './desktop-automation-revision-api';
import { SHOT_MIN_DURATION_MS } from '../domain/constants';
import { ActionRecipePresetParametersSchema } from '../domain/models/actionRecipe';
import { ProjectNameSchema } from './project-api';
import { ExportTargetSchema } from './desktop-export-target';
import { ExportPreparationCameraModeSchema } from './export-preparation-types';
import { FlaMediaIdSchema } from './fla-import-api';

export const DesktopLocalProjectPathSchema = z.string().trim().min(1).max(32_767).refine(
  value => /^(?:[a-z]:[\\/]|\/)/iu.test(value) && !value.startsWith('//'),
  'Use an absolute local path.',
);

// This adapter intentionally accepts the subset that can round-trip through
// Genesis's existing source format, including its stable script update path.
const scriptText = z.string().trim().min(1).max(32_000);
const line = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\r\n\u2028\u2029]+$/u);
const roleName = line(100).refine(value =>
  !/[、,，；;:@：()[\]（）【】]/u.test(value) &&
  !/^(?:镜头|背景|出场|站位|时长|道具|模板|对白|表演|无|空|没有|none|empty|-)$/iu.test(value),
'Name is reserved or contains a Genesis field separator.');
const itemName = line(160).refine(value =>
  !/[、,，；;()[\]（）【】]/u.test(value) && !/^(?:无|空|没有|none|empty|-)$/iu.test(value));
const key = z.string().regex(/^[a-zA-Z][\w-]{0,63}$/u);
const ms = z.number().int().min(0).max(86_400_000);
const actionToken = line(160).refine(value => !/[|｜]/u.test(value));
const objectSlot = z.strictObject({ kind: z.enum(['cast', 'prop']), ref: key });
const typedAction = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('move-relative'), reference: objectSlot, dx: z.number().finite(), dy: z.number().finite() }),
  z.strictObject({ kind: z.literal('camera'), preset: z.enum(['push-in', 'pull-out', 'pan-horizontal',
    'pan-vertical', 'a-to-b', 'return-to-full-stage', 'follow']), amplitude: z.number().positive().optional() }),
  z.strictObject({ kind: z.literal('recipe'), id: z.uuid(),
    presetOverrides: z.record(z.uuid(), ActionRecipePresetParametersSchema.refine(fields => Object.keys(fields).length > 0))
      .refine(entries => Object.keys(entries).length <= 32).optional(),
    bindings: z.record(z.string().regex(/^[\w-]{1,100}$/u), z.uuid().nullable())
      .refine(value => Object.keys(value).length <= 32, 'Use at most 32 recipe step bindings.').optional() }),
  z.strictObject({ kind: z.literal('character-action'), id: z.uuid() }),
  z.strictObject({ kind: z.literal('expression'), id: z.uuid() }),
]);
const beat = z.strictObject({
  dialogue: key.optional(),
  atMs: ms.optional(),
  action: z.union([actionToken.refine(value => !/[:：]/u.test(value)), typedAction]),
  parameters: z.array(actionToken).max(12).optional(),
  target: objectSlot.optional(),
  anchor: z.enum(['start', 'end']).optional(),
  offsetMs: z.number().int().min(-86_400_000).max(86_400_000).optional(),
  durationMs: ms.min(1).optional(),
}).refine(value => (value.dialogue === undefined) !== (value.atMs === undefined),
'Specify exactly one dialogue reference or atMs.')
  .refine(value => typeof value.action === 'string' ||
    (!value.parameters?.length && (value.action.kind !== 'camera' || (value.action.preset === 'follow'
      ? value.target?.kind === 'cast' && value.action.amplitude === undefined : value.target === undefined))),
  'Use a declared cast target only for follow. Typed beats cannot mix text parameters.')
  .refine(value => typeof value.action === 'string' || value.action.kind !== 'move-relative' || value.target !== undefined,
    'Relative moves require a separate declared subject slot.')
  .refine(value => value.anchor === undefined || value.dialogue !== undefined,
    'A start or end anchor requires a dialogue reference.')
  .refine(value => !value.parameters?.some(parameter => (
    (value.anchor !== undefined && /^(?:(?:锚点|anchor)\s*=|(?:起点|开头|结尾|结束|start|end)$)/iu.test(parameter)) ||
    (value.offsetMs !== undefined && /^(?:(?:偏移|offset)\s*=|[+-]\d+(?:\.\d+)?\s*(?:ms|毫秒|s|sec|秒)$)/iu.test(parameter)) ||
    (value.durationMs !== undefined && /^(?:时长|duration)\s*=/iu.test(parameter))
  )), 'Use either typed beat timing or its equivalent in parameters, not both.');
const structuredScript = z.strictObject({
  version: z.literal(1),
  shots: z.array(z.strictObject({
    name: line(100),
    durationMs: ms.min(SHOT_MIN_DURATION_MS).optional(),
    background: line(160).optional(),
    template: line(160).optional(),
    cast: z.array(z.strictObject({ key: key.optional(), name: roleName, appearance: z.enum(['rig', 'image']).optional() })).max(32).optional(),
    props: z.array(z.union([itemName, z.strictObject({ key: key.optional(), name: itemName })])).max(32).optional(),
    dialogue: z.array(z.strictObject({ key, speaker: roleName, text: line(4000) })).max(128).optional(),
    beats: z.array(beat).max(128).optional(),
  })).min(1).max(64),
}).transform(({ shots }, ctx) => {
  let ordinal = 0;
  let invalid = false;
  const result = shots.map((shot, i) => {
    const rows: string[] = [`镜头：${shot.name}`];
    if (shot.durationMs !== undefined) rows.push(`时长：${shot.durationMs}ms`);
    if (shot.background) rows.push(`背景：${shot.background}`);
    if (shot.template) rows.push(`模板：${shot.template}`);
    if (shot.cast?.length) rows.push(`出场：${shot.cast.map(c => c.name + (c.appearance === 'image' ? '[整图]' : '')).join('、')}`);
    if (shot.props?.length) rows.push(`道具：${shot.props.map(p => typeof p === 'string' ? p : p.name).join('、')}`);
    const slots = { cast: new Map<string, number>(), prop: new Map<string, number>() };
    for (const [kind, entries] of [['cast', shot.cast], ['prop', shot.props]] as const) {
      for (const [j, entry] of (entries ?? []).entries()) {
        if (typeof entry === 'string' || !entry.key) continue;
        if (slots[kind].has(entry.key)) {
          ctx.addIssue({ code: 'custom', path: ['shots', i, kind === 'prop' ? 'props' : kind, j, 'key'], message: 'Duplicate slot key in Shot.' });
          invalid = true;
        }
        slots[kind].set(entry.key, j + 1);
      }
    }
    const ordinals = new Map<string, number>();
    if (shot.dialogue?.length) rows.push('对白：');
    for (const [j, entry] of (shot.dialogue ?? []).entries()) {
      if (ordinals.has(entry.key)) {
        ctx.addIssue({ code: 'custom', path: ['shots', i, 'dialogue', j, 'key'], message: 'Duplicate dialogue key in Shot.' });
        invalid = true;
      }
      ordinals.set(entry.key, ++ordinal);
      rows.push(`${entry.speaker}：${entry.text}`);
    }
    if (shot.beats?.length) rows.push('表演：');
    for (const [j, entry] of (shot.beats ?? []).entries()) {
      const anchor = entry.dialogue === undefined ? `镜头时间=${entry.atMs}ms` : ordinals.get(entry.dialogue);
      if (anchor === undefined) {
        ctx.addIssue({ code: 'custom', path: ['shots', i, 'beats', j, 'dialogue'], message: 'Unknown dialogue key in this Shot.' });
        invalid = true;
        continue;
      }
      const action = entry.action;
      const reference = typeof action === 'object' && action.kind === 'move-relative' ? action.reference : undefined;
      const referenceIndex = reference ? slots[reference.kind].get(reference.ref) : undefined;
      if (reference && (referenceIndex === undefined || (entry.target?.kind === reference.kind && entry.target.ref === reference.ref))) {
        ctx.addIssue({ code: 'custom', path: ['shots', i, 'beats', j, 'action', 'reference'],
          message: 'Use a different declared object slot in this Shot as the position reference.' });
        invalid = true;
        continue;
      }
      const typedTokens = typeof action === 'string' ? [action, ...(entry.parameters ?? [])]
        : action.kind === 'camera' ? ['运镜', `预设=${action.preset}`,
          ...(action.amplitude === undefined ? [] : [`幅度=${action.amplitude}`])]
        : action.kind === 'move-relative' ? ['移动', `x=${action.dx}`, `y=${action.dy}`,
          `参考=草稿${action.reference.kind === 'cast' ? '角色' : '道具'}${referenceIndex}`]
        : [action.kind === 'recipe' ? '配方' : action.kind === 'character-action' ? '角色动作' : '表情', `@id:${action.id}`];
      const tokens = [anchor, ...typedTokens];
      if (typeof action !== 'string' && action.kind === 'recipe') {
        for (const [stepId, targetId] of Object.entries(action.bindings ?? {}).sort(([a], [b]) => a.localeCompare(b, 'en'))) {
          tokens.push(`绑定=${stepId}:${targetId ?? 'skip'}`);
        }
        for (const [step, fields] of Object.entries(action.presetOverrides ?? {}).sort(([a], [b]) => a.localeCompare(b, 'en'))) {
          for (const [field, value] of Object.entries(fields)) tokens.push(`配方参数=${step}:${field}:${value}`);
        }
      }
      if (entry.anchor !== undefined) tokens.push(`锚点=${entry.anchor}`);
      if (entry.offsetMs !== undefined) tokens.push(`偏移=${entry.offsetMs}ms`);
      if (entry.durationMs !== undefined) tokens.push(`时长=${entry.durationMs}ms`);
      if (entry.target) {
        const index = slots[entry.target.kind].get(entry.target.ref);
        if (index === undefined || entry.parameters?.some(token => /^目标\s*=/u.test(token))) {
          ctx.addIssue({ code: 'custom', path: ['shots', i, 'beats', j, 'target'],
            message: 'Use a declared slot of this kind without a second target in parameters.' });
          invalid = true;
          continue;
        }
        tokens.push(`目标=草稿${entry.target.kind === 'cast' ? '角色' : '道具'}${index}`);
      }
      rows.push(tokens.join('｜'));
    }
    return rows.join('\n');
  }).join('\n---\n');
  if (result.length > 32_000) {
    ctx.addIssue({ code: 'custom', path: ['shots'], message: 'Compiled script exceeds the existing 32,000-character limit.' });
    invalid = true;
  }
  return invalid ? z.NEVER : result;
});

export const DesktopScriptInputSchema = z.union([scriptText, structuredScript]);


export const ScriptAudioByOrdinalSchema = z.record(z.string().regex(/^\d+$/u), z.strictObject({
  audioAssetId: z.uuid().nullable().optional(),
  sourceStartMs: z.number().int().nonnegative().optional(),
  sourceEndMs: z.number().int().nonnegative().optional(),
}));
const ProductionSlotAddress = z.strictObject({
  blockIndex: z.number().int().min(1).max(64), kind: z.enum(['cast', 'prop']),
  index: z.number().int().min(0).max(31),
});
export const ProductionSlotAliasesSchema = z.record(key, ProductionSlotAddress)
  .refine(entries => Object.keys(entries).length <= 32, 'Declare at most 32 object aliases.');
const ProductionSlotReferencesSchema = z.array(z.strictObject({
  target: ProductionSlotAddress, unitId: key, alias: key,
})).min(1).max(32).refine(entries => new Set(entries.map(({ target }) =>
  `${target.blockIndex}:${target.kind}:${target.index}`)).size === entries.length, 'Bind each destination slot at most once.');
export const ProductionSavedSlotSchema = z.strictObject({
  shotId: z.uuid(), layerId: z.uuid(),
  binding: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('cast'), characterId: z.uuid(), expressionId: z.uuid().optional() }),
    z.strictObject({ kind: z.literal('image'), assetId: z.uuid() }),
    z.strictObject({ kind: z.literal('animation'), animationId: z.uuid() }),
  ]),
});
export type ProductionSavedSlot = z.infer<typeof ProductionSavedSlotSchema>;
export const FormalFlaRasterSelectionSchema = z.strictObject({
  inspectionSessionId: z.uuid(), sourceLabel: z.string().trim().min(1).max(260), sourceSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  mediaIds: z.array(FlaMediaIdSchema).min(1).max(100).refine(ids => new Set(ids).size === ids.length),
});
const productionUnitIdentity = { id: key, dependsOn: z.array(key).max(31).optional() };
const ProductionUnit = z.union([
  z.strictObject({
    ...productionUnitIdentity,
    script: DesktopScriptInputSchema,
    allowPartialConfirm: z.boolean().optional(),
    audioByOrdinal: ScriptAudioByOrdinalSchema.optional(),
    slotAliases: ProductionSlotAliasesSchema.optional(),
    audioFromUnit: z.record(z.string().regex(/^[1-9]\d{0,3}$/u), key)
      .refine(entries => Object.keys(entries).length <= 32).optional(),
    slotReferences: ProductionSlotReferencesSchema.optional(),
    shotAliases: z.record(key, z.number().int().min(1).max(64))
      .refine(entries => Object.keys(entries).length <= 32, 'Declare at most 32 Shot aliases.').optional(),
  }),
  z.strictObject({
    ...productionUnitIdentity,
    importFlaRaster: FormalFlaRasterSelectionSchema,
  }),
  z.strictObject({
    ...productionUnitIdentity,
    importMedia: z.strictObject({ path: DesktopLocalProjectPathSchema }),
  }),
  z.strictObject({
    ...productionUnitIdentity,
    exportMedia: z.strictObject({ outputPath: DesktopLocalProjectPathSchema, target: ExportTargetSchema,
      cameraMode: ExportPreparationCameraModeSchema.optional() }),
  }),
  z.strictObject({
    ...productionUnitIdentity,
    saveCopy: z.strictObject({ parentDirectory: DesktopLocalProjectPathSchema, projectName: ProjectNameSchema }),
  }),
  z.strictObject({ ...productionUnitIdentity, revise: DirectorUnitRevisionSchema }),
  z.strictObject({
    ...productionUnitIdentity,
    observe: z.strictObject({ unitId: key, shotAlias: key,
      frameIndexes: z.array(ms).min(1).max(8)
        .refine(indexes => new Set(indexes).size === indexes.length, 'Select each frame once.').optional() }),
  }),
]);
export const ProductionScriptSchema = z.union([
  DesktopScriptInputSchema,
  z.strictObject({ units: z.array(ProductionUnit).min(1).max(32) }),
]);
export type ProductionScriptUnit = z.infer<typeof ProductionUnit>;

// Read-only restart evidence: the original plan's declared predecessor and
// product alias, not proof that the predecessor may be repeated.
export const ProductionRecoveryBlockerSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('dependency'), unitId: key }),
  z.strictObject({ kind: z.literal('missing-slot'), unitId: key, alias: key }),
]);
export type ProductionRecoveryBlocker = z.infer<typeof ProductionRecoveryBlockerSchema>;
export const ProductionRecoveryConflictSchema = z.enum(['target-changed', 'baseline-unavailable']);
