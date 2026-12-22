import { saveCompositionContent } from './CompositionService';
import { z } from 'zod';
import { LayerEffectKeySchema, LayerEffectSettingsSchema, LayerEffectStackSchema, PathGlowSettingsSchema } from '../models/layerEffectStack';
import { supportsLayerPathGlow } from '../models/layer';
import { ProjectSchema, type Project } from '../models/project';

export const LayerEffectStackEditSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('add'), settings: LayerEffectSettingsSchema }),
  z.strictObject({ kind: z.literal('path-glow.schedule'), effectId: z.uuid().optional(), settings: PathGlowSettingsSchema,
    startMs: z.number().int().nonnegative().safe(), fullMs: z.number().int().positive().safe(),
    fadeMs: z.number().int().positive().safe(), endMs: z.number().int().positive().safe() })
    .refine(input => input.startMs < input.fullMs && input.fullMs <= input.fadeMs && input.fadeMs < input.endMs,
      '起光、推进完成、收光、消失须按时间排列。'),

  z.strictObject({ kind: z.literal('settings'), effectId: z.uuid(), settings: LayerEffectSettingsSchema }),
  z.strictObject({ kind: z.literal('enable'), effectIds: z.array(z.uuid()).min(1).max(16), enabled: z.boolean() }),
  z.strictObject({ kind: z.literal('remove'), effectIds: z.array(z.uuid()).min(1).max(16) }),
  z.strictObject({ kind: z.literal('copy'), sourceLayerId: z.uuid(), effectIds: z.array(z.uuid()).min(1).max(16) }),
  z.strictObject({ kind: z.literal('order'), effectIds: z.array(z.uuid()).max(16) }),
  z.strictObject({ kind: z.literal('key.set'), effectId: z.uuid(), key: LayerEffectKeySchema }),
  z.strictObject({ kind: z.literal('key.remove'), effectId: z.uuid(), property: z.string().min(1), timeMs: z.number().int().nonnegative().safe() }),
]);
export type LayerEffectStackEdit = z.infer<typeof LayerEffectStackEditSchema>;

export function editLayerEffectStack(project: Project, shotId: string, layerIds: readonly string[], requested: LayerEffectStackEdit) {
  const root = project.shots.find(row => row.id === shotId);
  const composition = root ? undefined : project.compositions?.find(row => row.content.id === shotId);
  const shot = root ?? composition?.content;
  if (!shot) throw new Error('找不到效果所属镜头。');
  const edit = LayerEffectStackEditSchema.parse(requested);
  const targets = new Set(layerIds);
  if (!targets.size || [...targets].some(id => !shot.layers.some(row => row.id === id && !row.locked && (row.source.kind !== 'control' || row.adjustment) && row.id !== shot.backgroundLayerId)))
    throw new Error('请选择同一镜头未锁定的可见对象图层。');
  const copy = edit.kind === 'copy' ? shot.layers.find(row => row.id === edit.sourceLayerId)?.effectStack?.filter(row => edit.effectIds.includes(row.id)) : undefined;
  if (edit.kind === 'copy' && (!copy?.length || copy.length !== new Set(edit.effectIds).size)) throw new Error('要复制的效果不存在。');
  const updated = { ...shot, layers: shot.layers.map(layer => {
      if (!targets.has(layer.id)) return layer;
      const before = layer.effectStack ?? [];
      const usesPathGlow = edit.kind === 'path-glow.schedule' ||
        ((edit.kind === 'add' || edit.kind === 'settings') && edit.settings.kind === 'path-glow') ||
        (edit.kind === 'copy' && copy?.some(effect => effect.settings.kind === 'path-glow'));
      if (usesPathGlow && !supportsLayerPathGlow(layer)) throw new Error('局部路径光效仅支持未注册校准、未变形的普通图片图层。');

      const require = (effectId: string) => {
        if (!before.some(effect => effect.id === effectId)) throw new Error('效果已删除或属于另一个图层。');
      };
      if (edit.kind === 'enable' || edit.kind === 'remove' || edit.kind === 'order') edit.effectIds.forEach(require);
      if (edit.kind === 'path-glow.schedule') {
        if (edit.endMs > shot.durationMs) throw new Error('光效结束须位于镜头时长内。');
        if (edit.effectId) require(edit.effectId);
        const old = before.find(effect => effect.id === edit.effectId);
        if (old && old.settings.kind !== 'path-glow') throw new Error('不能替换其他效果类型。');
        // Only this effect's two timing curves change. All other channels and IDs are retained.
        const timing = ([
          ['progress', edit.startMs, 0], ['progress', edit.fullMs, 1],
          ['strength', edit.startMs, 1], ['strength', edit.fadeMs, 1], ['strength', edit.endMs, 0],
        ] as const).map(([property, timeMs, value]) => ({ property, timeMs, value, interpolation: 'linear' as const }));
        const entry = { id: old?.id ?? crypto.randomUUID(), enabled: old?.enabled ?? true,
          settings: { ...edit.settings, progress: 0, strength: 0 },
          keys: [...old?.keys?.filter(key => key.property !== 'progress' && key.property !== 'strength') ?? [], ...timing] };
        return { ...layer, effectStack: LayerEffectStackSchema.parse(old ? before.map(effect => effect.id === old.id ? entry : effect) : [...before, entry]) };
      }
      if ('effectId' in edit) require(edit.effectId);

      if (edit.kind === 'key.set' && edit.key.timeMs > shot.durationMs) throw new Error('效果关键帧须在镜头范围内。');
      const next = edit.kind === 'add' ? [...before, { id: crypto.randomUUID(), enabled: true, settings: edit.settings }]
        : edit.kind === 'copy' ? [...before, ...copy!.map(effect => ({ ...structuredClone(effect), id: crypto.randomUUID() }))]
        : edit.kind === 'remove' ? before.filter(effect => !edit.effectIds.includes(effect.id))
        : edit.kind === 'order' ? (() => {
          if (edit.effectIds.length !== before.length || new Set(edit.effectIds).size !== before.length) throw new Error('重排必须包含当前全部效果。');
          return edit.effectIds.map(id => before.find(row => row.id === id)!);
        })()
        : before.map(effect => {
          if (edit.kind === 'enable') return edit.effectIds.includes(effect.id) ? { ...effect, enabled: edit.enabled } : effect;
          if (effect.id !== edit.effectId) return effect;
          if (edit.kind === 'settings') {
            if (edit.settings.kind !== effect.settings.kind) throw new Error('保持效果身份时不能更换类型。');
            return { ...effect, settings: edit.settings };
          }
          const key = edit.kind === 'key.set' ? edit.key : edit;
          const keys = (effect.keys ?? []).filter(row => row.property !== key.property || row.timeMs !== key.timeMs);
          if (edit.kind === 'key.set') keys.push(edit.key);
          return { ...effect, keys: keys.length ? keys : undefined };
        });
      return { ...layer, effectStack: next.length ? LayerEffectStackSchema.parse(next) : undefined };
  }) };
  return composition ? saveCompositionContent(project, composition.id, updated) : ProjectSchema.parse({ ...project,
    shots: project.shots.map(row => row.id === shotId ? updated : row), updatedAt: new Date().toISOString(),
  });
}
