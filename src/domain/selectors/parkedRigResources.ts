import type { Layer } from '../models/layer';
import type { CharacterPartVisualSource } from '../models/character';

/** Parked resources are invisible to playback but remain real references. */
export function* parkedRigVisualSources(layer: Pick<Layer, 'parkedRigPerformance'>): Iterable<CharacterPartVisualSource> {
  const parked = layer.parkedRigPerformance;
  if (!parked) return;
  for (const part of parked.motion?.adaptiveBasis?.parts ?? []) yield part.visualSource;
  for (const part of Object.values(parked.overrides ?? {})) if (part.visual) yield part.visual.source;
  for (const event of parked.events) {
    if (event.type === 'character-part-attachment' && event.attachment.kind === 'source') yield event.attachment.visual.source;
  }
}
