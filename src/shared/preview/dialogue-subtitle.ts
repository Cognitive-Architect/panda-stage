import type { Dialogue } from '../../domain';
import { compareSubtitleCuePriority, type SubtitleCue } from './subtitle-engine';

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
      text: dialogue.text
        .trim()
        .slice(0, DIALOGUE_SUBTITLE_MAX_TEXT_LENGTH),
      styleId: dialogue.subtitleStyleId,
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
  style?: import('../../domain').SubtitleStyle;
}

export function resolveActiveSubtitleCaptions(
  styles: readonly import('../../domain').SubtitleStyle[],
  cues: readonly SubtitleCue[],
  timeMs: number,
): ActiveSubtitleCaption[] {
  return cues.filter(({ startMs, endMs }) => startMs <= timeMs && timeMs < endMs)
    .sort(compareSubtitleCuePriority)
    .map(({ id, text, styleId }) => ({ id, text, style: styles.find((style) => style.id === styleId) }));
}
