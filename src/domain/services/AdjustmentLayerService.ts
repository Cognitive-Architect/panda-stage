import type { Layer, Project } from '../models';
import { LayerSchema } from '../models/layer';
import { ProjectSchema } from '../models/project';
import { LayerAdjustmentSchema, type LayerAdjustment } from '../models/layerAdjustment';
import { LayerEffectStackSchema, type LayerEffectEntry } from '../models/layerEffectStack';
import { saveCompositionContent } from './CompositionService';

export function setAdjustmentLayer(project: Project, shotId: string, input: {
  layerId?: string;
  title?: string;
  adjustment: LayerAdjustment;
  zIndex?: number;
  effectStack?: LayerEffectEntry[];
}) {
  const composition = project.compositions?.find(row => row.content.id === shotId);
  const root = project.shots.find(row => row.id === shotId);
  const shot = root ?? composition?.content;
  if (!shot) throw new Error('找不到此调整层所属的镜头或合成。');
  const current = input.layerId ? shot.layers.find(row => row.id === input.layerId) : undefined;
  if (input.layerId && (!current?.adjustment || current.locked)) throw new Error('该调整层不在当前作用域或已锁定。');
  const adjustment = LayerAdjustmentSchema.parse(input.adjustment);
  const zIndex = input.zIndex ?? current?.zIndex ?? Math.max(-1, ...shot.layers.map(row => row.zIndex)) + 1;
  for (const id of adjustment.scope.layerIds ?? []) {
    const target = shot.layers.find(row => row.id === id && row.source.kind !== 'control');
    if (!target || target.zIndex >= zIndex) throw new Error('目标对象须在同一作用域且位于调整层下方。');
  }
  if (adjustment.scope.kind === 'mask') {
    const maskId = adjustment.scope.maskLayerId;
    if (!shot.layers.some(row => row.id === maskId && row.source.kind !== 'control')) throw new Error('遮罩须来自同一作用域。');
  }
  const row: Layer = LayerSchema.parse({ id: current?.id ?? crypto.randomUUID(), name: input.title ?? current?.name ?? '调整层',
    source: { kind: 'control' }, anchor: 'center', x: 0, y: 0, zIndex, visible: current?.visible ?? true,
    locked: false, flipX: false, adjustment,
    effectStack: input.effectStack ? LayerEffectStackSchema.parse(input.effectStack) : current?.effectStack,
  });
  const next = { ...shot, layers: current ? shot.layers.map(layer => layer.id === row.id ? row : layer) : [...shot.layers, row] };
  return { layer: row, project: !root && composition ? saveCompositionContent(project, composition.id, next) :
    ProjectSchema.parse({ ...project, shots: project.shots.map(item => item.id === shotId ? next : item), updatedAt: new Date().toISOString() }) };
}
