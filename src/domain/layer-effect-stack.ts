import { evaluateAnimationEase } from './evaluate-animation-core';
import type { EvaluatedLayerEffect, LayerEffectEntry, LayerEffectSettings } from './models/layerEffectStack';

/** Effect keys travel with stable effect identity, not the position in the list. */
export function evaluateLayerEffectStack(stack: readonly LayerEffectEntry[] | undefined, timeMs: number): EvaluatedLayerEffect[] | undefined {
  if (!stack?.length) return undefined;
  const entries = stack.filter(row => effectEnabledAt(row, timeMs)).map(row => {
    if (!row.keys?.length) return { id: row.id, settings: row.settings };
    const interpolated: Record<string, unknown> = { ...row.settings };
    for (const property of new Set(row.keys.filter(key => key.property !== 'enabled').map(key => key.property))) {
      const keys = row.keys.filter(key => key.property === property).sort((a, b) => a.timeMs - b.timeMs);
      const upcoming = keys.findIndex(key => key.timeMs > timeMs);
      if (upcoming === 0) continue;
      const previous = upcoming < 0 ? keys.at(-1)! : keys[upcoming - 1]!;
      const next = upcoming > 0 ? keys[upcoming] : undefined;
      interpolated[property] = next && typeof previous.value === 'number' && typeof next.value === 'number'
        && property !== 'seed' && property !== 'count'
        ? previous.value + (next.value - previous.value) * evaluateAnimationEase(
          (timeMs - previous.timeMs) / (next.timeMs - previous.timeMs), previous.interpolation, previous.curve)
        : previous.value;
    }
    return { id: row.id, settings: interpolated as unknown as LayerEffectSettings };
  });
  return entries.length ? entries : undefined;
}

export function effectEnabledAt(row: LayerEffectEntry, timeMs: number): boolean {
  if (!row.enabled) return false;
  const state = row.keys?.filter(key => key.property === 'enabled' && key.timeMs <= timeMs)
    .sort((a, b) => b.timeMs - a.timeMs)[0]?.value;
  return typeof state === 'boolean' ? state : row.enabled;
}

export function isTemporalLayerEffect(settings: LayerEffectSettings): settings is Extract<LayerEffectSettings, { kind: 'afterimage' | 'trail' | 'motion-blur' }> {
  return settings.kind === 'afterimage' || settings.kind === 'trail' || settings.kind === 'motion-blur';
}

/** Grade and solid silhouette preserve the source image's footprint. */
export function isSpatialLayerEffect({ settings }: Pick<LayerEffectEntry, 'settings'>) {
  return settings.kind !== 'grade' && settings.kind !== 'silhouette';
}
