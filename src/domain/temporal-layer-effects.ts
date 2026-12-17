import { evaluatePreparedShotAtTime, type EvaluatedLayer } from './evaluate-shot-at-time';
import { prepareShotCached } from './prepared-shot';
import type { Layer, Project, Shot } from './models';
import type { EvaluatedLayerEffect } from './models/layerEffectStack';
import { isTemporalLayerEffect } from './layer-effect-stack';
import { projectShotDialogueVisual } from './selectors/temporalRender';

/** Resolves historical source frames from authoring time, never from the renderer's last painted frame. */
export function sampleTemporalLayerEffects(project: Project, shot: Shot, layer: Layer, current: EvaluatedLayer, timeMs: number) {
  if (!current.effectStack?.some(effect => isTemporalLayerEffect(effect.settings))) return [];
  const cache = new Map<number, EvaluatedLayer | undefined>();
  const prepared = prepareShotCached(project, shot);
  const sourceStart = layer.startTimeMs ?? 0;
  const effectPositions = new Map(layer.effectStack?.map((row, index) => [row.id, index]));
  const samples: { id: string; effectId: string; sourceMs: number; layer: EvaluatedLayer; prefix: EvaluatedLayerEffect[]; opacity: number }[] = [];
  for (const { id, settings } of current.effectStack) {
    if (!isTemporalLayerEffect(settings) || settings.strength <= 0) continue;
    for (let i = settings.count - 1; i >= 0; i--) {
      if (samples.length >= 24) break;
      const sourceMs = Math.round(timeMs - settings.offsetMs - i * settings.intervalMs);
      if (sourceMs < sourceStart || sourceMs >= timeMs) continue;
      if (!cache.has(sourceMs)) {
        const frame = evaluatePreparedShotAtTime(prepared, sourceMs);
        const withFaces = shot.dialogues.length ? projectShotDialogueVisual(project, shot, frame) : frame;
        cache.set(sourceMs, withFaces.layers.find(candidate => candidate.id === layer.id));
      }
      const past = cache.get(sourceMs);
      if (!past?.visible || past.opacity <= 0) continue;
      const position = effectPositions.get(id) ?? Infinity;
      // Only prior pixel operations are eligible. A history operation is never
      // recursively rendered as another historical source.
      const prefix = (past.effectStack ?? []).filter(frame =>
        (effectPositions.get(frame.id) ?? Infinity) < position && !isTemporalLayerEffect(frame.settings));
      if (settings.tint) prefix.push({ id: `${id}:tint`, settings: { kind: 'silhouette', color: settings.color } });
      samples.push({ id: `${id}:${i}`, effectId: id, sourceMs, layer: past, prefix,
        opacity: past.opacity * settings.strength * (settings.decay ** i) });
    }
  }
  return samples;
}
