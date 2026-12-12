import type { Layer } from '../models/layer';
import type { CharacterPartVisualSource } from '../models/character';

/** Parked resources are invisible to playback but remain real references. */
export function* parkedRigVisualSources(layer: ParkedLayer): Iterable<CharacterPartVisualSource> {
  for (const parked of parkedRigRecords(layer)) {
    for (const part of parked.motion?.adaptiveBasis?.parts ?? []) yield part.visualSource;
    yield* Object.values(parked.appearancePartImages ?? {});
    for (const part of Object.values(parked.overrides ?? {})) if (part.visual) yield part.visual.source;
    for (const event of parked.events) {
      if (event.type === 'character-part-attachment' && event.attachment.kind === 'source') yield event.attachment.visual.source;
    }
    }
}

type ParkedLayer = Pick<Layer, 'parkedRigPerformance' | 'parkedRigBacklog'>;
export function parkedRigRecords(layer: ParkedLayer) {
  return [...(layer.parkedRigPerformance ? [layer.parkedRigPerformance] : []), ...(layer.parkedRigBacklog ?? [])];
}
