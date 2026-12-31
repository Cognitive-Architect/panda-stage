import { isAutomaticSpeechDisabled } from '../models/speechPerformance';
import { compareSubtitleCuePriority } from '../../shared/preview/subtitle-engine';
import type { Dialogue, Project, Shot } from '../models';
import { resolveDialogueVoice, resolveDialogueVoiceParts } from './dialogue-voice';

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
  isVisible?: (layerId: string) => boolean,
) {
  if (dialogue.speakerLayerId === null) return undefined;
  const candidates = dialogueSpeakerCandidates(shot, dialogue.characterId);
  const layer = dialogue.speakerLayerId === undefined
    ? candidates.length === 1 ? candidates[0] : undefined
    : candidates.find(({ id }) => id === dialogue.speakerLayerId);
  return layer && (!isVisible || isVisible(layer.id)) ? layer : undefined;
}

type DialoguePerformance = {
  line: Dialogue;
  startMs: number;
  endMs: number;
  voice?: NonNullable<ReturnType<typeof resolveDialogueVoice>>;
};

/** One automatic performance per occurrence; independent occurrences can speak together. */
export function selectDialoguePerformanceBySpeakerLayer(
  project: Pick<Project, 'assets'>,
  shot: Pick<Shot, 'layers' | 'backgroundLayerId' | 'dialogues' | 'audioClips'>,
  timeMs: number,
  isVisible: (layerId: string) => boolean,
  explicitId?: string | null,
): ReadonlyMap<string, DialoguePerformance> {
  const speakers = new Map<string, DialoguePerformance>();
  for (const line of shot.dialogues) {
    // Thought-only lines keep their real voice/caption but cannot mask a
    // different eligible line speaking through the same on-screen instance.
    if (isAutomaticSpeechDisabled(line) || (explicitId !== undefined && line.id !== explicitId)) continue;
    const voice = resolveDialogueVoiceParts(shot, line, id => project.assets.find(asset => asset.id === id))
      .find(part => part.startMs <= timeMs && timeMs < part.endMs && (!line.voiceSplice || !part.clip.muted && part.clip.volume > 0));
    if (line.audioClipId && !voice) continue;
    const { startMs, endMs } = voice ?? line;
    if (timeMs < startMs || timeMs >= endMs) continue;
    const layer = resolveDialogueSpeakerLayer(shot, line, isVisible);
    if (!layer) continue;
    const previous = speakers.get(layer.id);
    if (!previous || compareSubtitleCuePriority(line, previous.line) < 0) {
      speakers.set(layer.id, { line, startMs, endMs, voice });
    }
  }
  return speakers;
}
