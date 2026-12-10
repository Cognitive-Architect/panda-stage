import { compareSubtitleCuePriority } from '../../shared/preview/subtitle-engine';
import type { Dialogue, Shot } from '../models';

/** Speech and speaker focus do not depend on the caption visibility. */
export function selectActiveDialogue(dialogues: readonly Dialogue[], timeMs: number): Dialogue | undefined {
  let active: Dialogue | undefined;
  for (const dialogue of dialogues) {
    if (dialogue.startMs <= timeMs && timeMs < dialogue.endMs &&
      (!active || compareSubtitleCuePriority(dialogue, active) < 0)) active = dialogue;
  }
  return active;
}

/** A lost explicit binding (null) is distinct from automatic selection (absent). */
export function dialogueSpeakerCandidates(
  shot: Pick<Shot, 'layers' | 'backgroundLayerId'>,
  characterId: string | undefined,
) {
  return characterId === undefined ? [] : shot.layers.filter((layer) =>
    layer.id !== shot.backgroundLayerId &&
    layer.source.kind === 'character' && layer.source.characterId === characterId,
  );
}

export function resolveDialogueSpeakerLayer(
  shot: Pick<Shot, 'layers' | 'backgroundLayerId'>,
  dialogue: Pick<Dialogue, 'characterId' | 'speakerLayerId'>,
  isVisible: (layerId: string) => boolean,
) {
  if (dialogue.speakerLayerId === null) return undefined;
  const candidates = dialogueSpeakerCandidates(shot, dialogue.characterId)
    .filter(({ id }) => isVisible(id));
  return dialogue.speakerLayerId === undefined
    ? candidates.length === 1 ? candidates[0] : undefined
    : candidates.find(({ id }) => id === dialogue.speakerLayerId);
}

/** One automatic performance per occurrence; independent occurrences can speak together. */
export function selectDialogueBySpeakerLayer(
  shot: Pick<Shot, 'layers' | 'backgroundLayerId' | 'dialogues'>,
  timeMs: number,
  isVisible: (layerId: string) => boolean,
  explicitId?: string | null,
): ReadonlyMap<string, Dialogue> {
  const speakers = new Map<string, Dialogue>();
  const candidates = explicitId === undefined ? shot.dialogues :
    explicitId === null ? [] : shot.dialogues.filter(({ id }) => id === explicitId);
  for (const line of candidates) {
    if (timeMs < line.startMs || timeMs >= line.endMs) continue;
    const layer = resolveDialogueSpeakerLayer(shot, line, isVisible);
    if (!layer) continue;
    const previous = speakers.get(layer.id);
    if (!previous || compareSubtitleCuePriority(line, previous) < 0) speakers.set(layer.id, line);
  }
  return speakers;
}
