import type { z } from 'zod';
import type { SeriesBindingSchema } from '../../shared/desktop-automation-series-api';

type Binding = z.infer<typeof SeriesBindingSchema>;

/** Resolve explicit appearance before assembly default, then filter by identity. */
export function matchingCharacterBindings(bindings: readonly Binding[], episodeId: string, characterId: string, layerId?: string) {
  const inEpisode = bindings.filter(binding => binding.kind === 'character' && binding.episodeId === episodeId);
  const exact = layerId ? inEpisode.filter(binding => binding.objectId === layerId) : [];
  return exact.length ? exact : inEpisode.filter(binding => binding.objectId === characterId);
}
