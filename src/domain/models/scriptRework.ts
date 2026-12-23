import { z } from 'zod';
import { RehearsalSelectorSchema } from './shotTake';

export const ScriptReworkScopeSchema = z.strictObject({
  shotIds: z.array(z.uuid()).min(1).max(32).optional(),
  layerIds: z.array(z.uuid()).min(1).max(64).optional(),
  dialogueIds: z.array(z.uuid()).min(1).max(128).optional(),
  properties: z.array(z.string().trim().min(1).max(80)).min(1).max(24).optional(),
  window: z.strictObject({ startMs: z.number().int().nonnegative(), endMs: z.number().int().positive() })
    .refine(value => value.endMs > value.startMs, '返工时间段必须有正时长。').optional(),
  overwritePerformanceIds: z.array(z.uuid()).max(24).optional(),
  /** Reuse to retrieve an already applied unit rather than creating copies. */
  operationId: z.uuid().optional(),
}).refine(scope => Boolean(scope.shotIds || scope.layerIds || scope.dialogueIds || scope.properties || scope.window),
  '至少指定一项返工范围。').refine(scope => !scope.overwritePerformanceIds?.length ||
    Boolean(scope.shotIds && scope.layerIds && scope.dialogueIds && scope.properties && scope.window),
  '覆盖手工动作必须精确指定镜头、角色、对白、属性和时间范围。');
export type ScriptReworkScope = z.infer<typeof ScriptReworkScopeSchema>;

export const ReworkPatchSchema = z.strictObject({
  path: z.array(RehearsalSelectorSchema).min(3).max(32).refine(path =>
    !!path[0] && 'field' in path[0] && path[0].field === 'shots' && !!path[1] && 'id' in path[1]),
  before: z.json().optional(), after: z.json().optional(),
  semantics: z.strictObject({ before: z.string().nullable(), after: z.string().nullable() }).optional(),
});
export const ScriptReworkReceiptSchema = z.strictObject({
  id: z.uuid(), operationKey: z.string().min(1).max(120_000), scope: ScriptReworkScopeSchema,
  changedShotIds: z.array(z.uuid()).min(1).max(32),
  changes: z.array(ReworkPatchSchema).min(1).max(512),
  reverted: z.array(z.number().int().nonnegative()).max(512).optional(),
  previousRows: z.array(z.strictObject({ shotId: z.uuid(), kind: z.enum(['dialogue', 'performance']),
    id: z.uuid(), before: z.json().optional(), after: z.json().optional() })).max(512).optional(),
});
export type ScriptReworkReceipt = z.infer<typeof ScriptReworkReceiptSchema>;
