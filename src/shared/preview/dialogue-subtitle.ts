import type { Character, Dialogue, Shot, SubtitleStyle } from '../../domain';
import { capSubtitleAtGrapheme, compareSubtitleCuePriority, subtitleTextAtTime, type SubtitleCue } from './subtitle-engine';

export const DIALOGUE_SUBTITLE_MAX_TEXT_LENGTH = 500;

/**
 * Single Dialogue → SubtitleCue projection for editor Canvas and Product
 * Preview. It deliberately accepts legacy overlap and leaves winner selection
 * to evaluateSubtitleAtTime().
 */
export function buildDialogueSubtitleCues(
  dialogues: readonly Dialogue[],
): SubtitleCue[] {
  return dialogues
    .filter((dialogue) => !dialogue.subtitleHidden && dialogue.endMs > dialogue.startMs)
    .map((dialogue) => ({
      id: dialogue.id,
      startMs: dialogue.subtitleWindow?.startMs ?? dialogue.startMs,
      endMs: dialogue.subtitleWindow?.endMs ?? dialogue.endMs,
      text: dialogue.subtitleRevealMs
        ? capSubtitleAtGrapheme(dialogue.text.trim(), DIALOGUE_SUBTITLE_MAX_TEXT_LENGTH)
        : dialogue.text.trim().slice(0, DIALOGUE_SUBTITLE_MAX_TEXT_LENGTH),
      styleId: dialogue.subtitleStyleId,
      ...(dialogue.subtitleRevealMs && { revealMs: dialogue.subtitleRevealMs }),
    }))
    .filter((cue) => cue.text.length > 0)
    .sort(
      (left, right) =>
        left.startMs - right.startMs ||
        left.endMs - right.endMs ||
        (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
    );
}

export interface ActiveSubtitleCaption {
  id: string;
  text: string;
  style?: SubtitleStyle;
  anchorY?: number;
}

export function resolveDialogueSubtitleStyle(
  styles: readonly SubtitleStyle[],
  shot: Pick<Shot, 'defaultSubtitleStyleId'>,
  dialogue: Dialogue,
  characters: readonly Character[] = [],
): SubtitleStyle | undefined {
  const styleId = dialogue.subtitleStyleInherits ? shot.defaultSubtitleStyleId : dialogue.subtitleStyleId;
  const style = styles.find(({ id }) => id === styleId) ??
    styles.find(({ id }) => id === shot.defaultSubtitleStyleId) ?? styles[0];
  const preference = dialogue.subtitleStyleInherits
    ? characters.find(({ id }) => id === dialogue.characterId)?.subtitleStylePreference : undefined;
  return style && (preference || dialogue.subtitleLocalStyle)
    ? { ...style, ...preference, ...dialogue.subtitleLocalStyle } : style;
}

export function resolveActiveSubtitleCaptions(
  styles: readonly SubtitleStyle[],
  cues: readonly SubtitleCue[],
  timeMs: number,
  shot?: Pick<Shot, 'defaultSubtitleStyleId' | 'dialogues'>,
  characters: readonly Character[] = [],
): ActiveSubtitleCaption[] {
  return cues.filter(({ startMs, endMs }) => startMs <= timeMs && timeMs < endMs)
    .sort(compareSubtitleCuePriority)
    .map(cue => {
      const { id, styleId } = cue;
      const text = subtitleTextAtTime(cue, timeMs);
      const line = shot?.dialogues.find((dialogue) => dialogue.id === id);
      const style = shot && line ? resolveDialogueSubtitleStyle(styles, shot, line, characters) :
        styles.find((style) => style.id === styleId);
      return { id, text, style, ...(line?.subtitleAnchorY === undefined ? {} : { anchorY: line.subtitleAnchorY }) };
    });
}
