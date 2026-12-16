import { evaluateLayerEffectStack, isTemporalLayerEffect } from './layer-effect-stack';
import type { Layer, Shot } from './models';
import type { EvaluatedLayerEffect } from './models/layerEffectStack';

export interface LayerAdjustmentPass {
  id: string;
  maskLayerId?: string;
  effects: readonly EvaluatedLayerEffect[];
}

export function layerAdjustmentPasses(shot: Shot, target: Layer, timeMs: number): LayerAdjustmentPass[] {
  if (target.source.kind === 'control') return [];
  return shot.layers.filter(row => row.adjustment?.enabled && row.visible && row.zIndex > target.zIndex)
    .sort((a, b) => a.zIndex - b.zIndex)
    .flatMap(row => {
      const scope = row.adjustment!.scope;
      if (scope.layerIds && !scope.layerIds.includes(target.id)) return [];
      if (scope.kind === 'mask' && (scope.maskLayerId === target.id ||
          !shot.layers.some(mask => mask.id === scope.maskLayerId && mask.source.kind !== 'control'))) return [];
      const effects = evaluateLayerEffectStack(row.effectStack, timeMs)?.filter(entry => !isTemporalLayerEffect(entry.settings)) ?? [];
      return effects.length ? [{ id: row.id, effects, ...(scope.kind === 'mask' ? { maskLayerId: scope.maskLayerId } : {}) }] : [];
    });
}
