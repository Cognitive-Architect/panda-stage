import type { Dialogue, Shot } from '../../domain/models';
import { dialogueSpeakerCandidates, resolveDialogueSpeakerLayer } from '../../domain/selectors/dialogue-speaker';
import type { z } from 'zod';
import type { SeriesBindingSchema } from '../../shared/desktop-automation-series-api';

type Binding = z.infer<typeof SeriesBindingSchema>;

/** Resolve explicit appearance before assembly default, then filter by identity. */
export function matchingCharacterBindings(bindings: readonly Binding[], episodeId: string, characterId: string, layerId?: string) {
  const inEpisode = bindings.filter(binding => binding.kind === 'character' && binding.episodeId === episodeId);
  const exact = layerId ? inEpisode.filter(binding => binding.objectId === layerId) : [];
  return exact.length ? exact : inEpisode.filter(binding => binding.objectId === characterId);
}


/** Resolve a live dialogue identity without turning an unresolved occurrence
 * into an assembly-default speaker. Character voiceover with no on-screen
 * occurrence may still use its explicit character's assembly binding. */
export function dialogueCharacterIdentity(bindings: readonly Binding[], episodeId: string,
  shot: Pick<Shot, 'layers' | 'backgroundLayerId'>, line: Pick<Dialogue, 'characterId' | 'speakerLayerId'>) {
  const { characterId, speakerLayerId } = line;
  if (!characterId || speakerLayerId === null) return undefined;
  const selected = resolveDialogueSpeakerLayer(shot, line);
  if (speakerLayerId !== undefined && !selected) return undefined;
  const candidates = selected ? [selected] : dialogueSpeakerCandidates(shot, characterId);
  const uniqueIdentity = (layerId?: string) => {
    const ids = new Set(matchingCharacterBindings(bindings, episodeId, characterId, layerId).map(binding => binding.identityId));
    return ids.size === 1 ? ids.values().next().value : undefined;
  };
  if (!candidates.length) return uniqueIdentity();
  const identity = uniqueIdentity(candidates[0]!.id);
  return identity && candidates.every(layer => uniqueIdentity(layer.id) === identity) ? identity : undefined;
}
