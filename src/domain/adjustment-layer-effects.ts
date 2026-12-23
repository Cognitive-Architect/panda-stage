import { evaluateLayerEffectStack, isTemporalLayerEffect } from './layer-effect-stack';
import type { Layer, Shot } from './models';
import type { EvaluatedLayerEffect } from './models/layerEffectStack';

export interface LayerAdjustmentPass {
  id: string;
  maskLayerId?: string;
  effects: readonly EvaluatedLayerEffect[];
}

/** Adjustment layers are Shot-wide dependencies, not part of a target's
 * local pose. Evaluate each external stack once on the current frame, then
 * project only the passes that affect each authored target. */
export function prepareLayerAdjustmentPasses(shot: Shot, timeMs: number) {
  const active = shot.layers.filter(row => row.adjustment?.enabled && row.visible)
    .sort((a, b) => a.zIndex - b.zIndex);
  if (!active.length) return;
  const drawableIds = new Set(shot.layers.filter(layer => layer.source.kind !== 'control').map(layer => layer.id));
  const passes = active.flatMap(row => {
    const scope = row.adjustment!.scope;
    if (scope.kind === 'mask' && !drawableIds.has(scope.maskLayerId)) return [];
    const effects = evaluateLayerEffectStack(row.effectStack, timeMs)?.filter(entry => !isTemporalLayerEffect(entry.settings)) ?? [];
    if (!effects.length) return [];
    const pass: LayerAdjustmentPass = { id: row.id, effects, ...(scope.kind === 'mask' ? { maskLayerId: scope.maskLayerId } : {}) };
    return [{ zIndex: row.zIndex, targets: scope.layerIds && new Set(scope.layerIds), pass }];
  });
  if (!passes.length) return;
  return (target: Layer): LayerAdjustmentPass[] => target.source.kind === 'control' ? [] : passes.flatMap(({ zIndex, targets, pass }) =>
    zIndex > target.zIndex && (!targets || targets.has(target.id)) && pass.maskLayerId !== target.id ? [{ ...pass }] : []);
}
