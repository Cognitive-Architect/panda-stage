import { saveCompositionContent } from './CompositionService';
import { z } from 'zod';
import { LayerEffectKeySchema, LayerEffectSettingsSchema, LayerEffectStackSchema, PathGlowPhasesSchema, PathGlowSettingsSchema, type LayerEffectEntry, type LayerEffectKey, type PathGlowPhases } from '../models/layerEffectStack';
import { supportsLayerPathGlow } from '../models/layer';
import { ProjectSchema, type Project } from '../models/project';

export const LayerEffectStackEditSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('add'), settings: LayerEffectSettingsSchema }),
  PathGlowPhasesSchema.safeExtend({ kind: z.literal('path-glow.schedule'), effectId: z.uuid().optional(), settings: PathGlowSettingsSchema,
    originalPhases: PathGlowPhasesSchema.optional() }),

  z.strictObject({ kind: z.literal('settings'), effectId: z.uuid(), settings: LayerEffectSettingsSchema }),
  z.strictObject({ kind: z.literal('enable'), effectIds: z.array(z.uuid()).min(1).max(16), enabled: z.boolean() }),
  z.strictObject({ kind: z.literal('remove'), effectIds: z.array(z.uuid()).min(1).max(16) }),
  z.strictObject({ kind: z.literal('copy'), sourceLayerId: z.uuid(), effectIds: z.array(z.uuid()).min(1).max(16) }),
  z.strictObject({ kind: z.literal('order'), effectIds: z.array(z.uuid()).max(16) }),
  z.strictObject({ kind: z.literal('key.set'), effectId: z.uuid(), key: LayerEffectKeySchema }),
  z.strictObject({ kind: z.literal('key.remove'), effectId: z.uuid(), property: z.string().min(1), timeMs: z.number().int().nonnegative().safe() }),
]);
export type LayerEffectStackEdit = z.infer<typeof LayerEffectStackEditSchema>;

export const pathGlowPhaseFields = [
  ['startMs', '起光'], ['fullMs', '推进完成'], ['fadeMs', '开始收光'], ['endMs', '完全消退'],
] as const;
type PhaseCandidates = Record<keyof PathGlowPhases, number[]>;

/** A manual key can reach full progress or zero brightness before an
 * edited terminal key. Neither storage order nor the first extreme proves
 * which key was authored as the anchor. Keep only feasible phase times. */
export function inspectPathGlowPhases(effect: LayerEffectEntry | undefined): {
  phases?: PathGlowPhases; candidates?: PhaseCandidates; needsConfirmation?: typeof pathGlowPhaseFields[number][];
} {
  if (effect?.settings.kind !== 'path-glow') return {};
  if (effect.pathGlowPhases) return { phases: effect.pathGlowPhases };
  const times = (property: 'progress' | 'strength', value?: number) => (effect.keys ?? [])
    .filter(key => key.property === property && (value === undefined || key.value === value))
    .map(key => key.timeMs).sort((a, b) => a - b);
  const strengthOn = times('strength', 1);
  const starts = times('progress', 0).filter(time => strengthOn.includes(time));
  const firstStart = starts[0];
  if (firstStart === undefined) return {};
  // Interior value keys following an intact generated pair/triple are
  // independent. If that shape was edited, include earlier *and* later
  // keys, including nonzero endpoints, for explicit confirmation.
  const anchors = (property: 'progress' | 'strength', index: number, value: number) => {
    const keys = effect.keys?.filter(key => key.property === property) ?? [];
    const nominal = keys[index];
    const intact = keys[0]?.timeMs === firstStart && nominal?.value === value &&
      nominal.interpolation === 'linear' && !nominal.curve &&
      (property === 'progress' || keys[1]?.value === 1);
    return keys.filter(key => !intact || key.timeMs >= nominal.timeMs || key.value === value)
      .map(key => key.timeMs).sort((a, b) => a - b);
  };
  const progress = anchors('progress', 1, 1).filter(time => time > firstStart);
  const firstFull = progress[0];
  if (firstFull === undefined) return {};
  const firstFade = strengthOn.find(time => time >= firstFull);
  if (firstFade === undefined) return {};
  const endMs = anchors('strength', 2, 0).filter(time => time > firstFade);
  if (!endMs.length) return {};

  // Each remaining time must have a valid prefix and suffix.
  const fadeMs = strengthOn.filter(time => time >= firstFull && time < endMs.at(-1)!);
  const fullMs = progress.filter(time => time <= fadeMs.at(-1)!);
  const startMs = starts.filter(time => time < fullMs.at(-1)!);
  const candidates = { startMs, fullMs, fadeMs, endMs };
  const needsConfirmation = pathGlowPhaseFields.filter(([field]) => candidates[field].length > 1 ||
    (field === 'fullMs' && !times('progress', 1).includes(firstFull)) ||
    (field === 'endMs' && !times('strength', 0).includes(endMs[0]!)));
  if (needsConfirmation.length) return { candidates, needsConfirmation };
  return { phases: { startMs: firstStart, fullMs: firstFull, fadeMs: firstFade, endMs: endMs[0]! } };
}

export function readPathGlowPhases(effect: LayerEffectEntry | undefined): PathGlowPhases | undefined {
  return inspectPathGlowPhases(effect).phases;
}

const phaseAnchors = [
  ['progress', 'startMs', 0], ['progress', 'fullMs', 1],
  ['strength', 'startMs', 1], ['strength', 'fadeMs', 1], ['strength', 'endMs', 0],
] as const;
function retimePathGlowKeys(effect: LayerEffectEntry | undefined, next: PathGlowPhases,
  original?: PathGlowPhases): LayerEffectKey[] {
  const before = effect?.keys ?? [];
  const { phases, candidates, needsConfirmation } = inspectPathGlowPhases(effect);
  if (original && (!candidates || !pathGlowPhaseFields.every(([field]) => candidates[field].includes(original[field])))) {
    throw new Error('原阶段关键帧已改变，请重新确认。');
  }
  const prior = phases ?? original;
  if (!prior && before.some(key => key.property === 'progress' || key.property === 'strength')) {
    const ambiguity = candidates && needsConfirmation?.map(([field, label]) => `${label}：${candidates[field].join(' / ')} ms`).join('；');
    throw new Error(ambiguity
      ? `无法确认旧光效阶段关键帧（${ambiguity}），请保留手工关键帧并先明确该阶段。`
      : '无法确认旧光效阶段关键帧，请保留手工关键帧并先明确阶段。');
  }
  const moved = phaseAnchors.filter(([, phase]) => prior === undefined || prior[phase] !== next[phase]);
  const keys = before.filter(key => !prior ||
    !moved.some(([property, phase]) => key.property === property && key.timeMs === prior[phase]));
  for (const [property, phase, value] of moved) {
    const previous = prior === undefined ? undefined :
      before.find(key => key.property === property && key.timeMs === prior[phase]);
    const timeMs = next[phase];
    if (keys.some(key => key.property === property && key.timeMs === timeMs)) {
      throw new Error('新阶段与已有手工关键帧冲突，请先调整阶段或手工键。');
    }
    keys.push(previous ? { ...previous, timeMs } : { property, timeMs, value, interpolation: 'linear' });
  }
  return keys;
}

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
        const pathGlowPhases = { startMs: edit.startMs, fullMs: edit.fullMs,
          fadeMs: edit.fadeMs, endMs: edit.endMs };
        const entry = { id: old?.id ?? crypto.randomUUID(), enabled: old?.enabled ?? true,
          settings: { ...edit.settings, progress: old?.settings.kind === 'path-glow' ? old.settings.progress : 0,
            strength: old?.settings.kind === 'path-glow' ? old.settings.strength : 0 },
          pathGlowPhases, keys: retimePathGlowKeys(old, pathGlowPhases, edit.originalPhases) };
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
          // A timing edit can obscure the originally unique legacy phase.
          // Pin the identity before adding, replacing, or removing a key.
          const isTimingEdit = (key.property === 'progress' || key.property === 'strength') &&
            (edit.kind === 'key.set' || keys.length !== (effect.keys?.length ?? 0));
          const { phases: pathGlowPhases, candidates } = isTimingEdit
            ? inspectPathGlowPhases(effect) : { phases: effect.pathGlowPhases };
          // Deleting an unresolved anchor would erase the only evidence of
          // its identity and make a later manual key look like its replacement.
          if (edit.kind === 'key.remove' && candidates && phaseAnchors.some(([property, field]) =>
            property === key.property && candidates[field].includes(key.timeMs))) {
            throw new Error('请先在路径光效中确认并保存原阶段，再删除该关键帧。');
          }
          if (edit.kind === 'key.set') keys.push(edit.key);
          return { ...effect, keys: keys.length ? keys : undefined,
            ...(pathGlowPhases ? { pathGlowPhases } : {}) };
        });
      return { ...layer, effectStack: next.length ? LayerEffectStackSchema.parse(next) : undefined };
  }) };
  return composition ? saveCompositionContent(project, composition.id, updated) : ProjectSchema.parse({ ...project,
    shots: project.shots.map(row => row.id === shotId ? updated : row), updatedAt: new Date().toISOString(),
  });
}
