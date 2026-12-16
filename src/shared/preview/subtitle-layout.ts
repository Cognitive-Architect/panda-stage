import {
  DEFAULT_SUBTITLE_STROKE_COLOR,
  PROJECT_HEIGHT,
  type SubtitleStyle,
} from '../../domain';
import { STAGE_CAPTION_SAFE_AREA } from '../stage/layout';

export interface SubtitleLayout {
  text: string;
  lines: readonly string[];
  lineCount: number;
  truncated: boolean;
  warning: string | null;
  width: number;
  height: number;
  fontSize: number;
}

const DEFAULT_FONT_SIZE = 44;
const DEFAULT_TEXT_COLOR = '#fffdf6';
// Issue #467 R4: the default projection is text-only. Keep the background
// field in the style model so an explicit future style can still opt in.
const DEFAULT_BACKGROUND_COLOR = '#0a141100';

export const DEFAULT_SUBTITLE_STYLE = {
  fontFamily: 'Microsoft YaHei, Segoe UI, sans-serif',
  fontSize: DEFAULT_FONT_SIZE,
  textColor: DEFAULT_TEXT_COLOR,
  backgroundColor: DEFAULT_BACKGROUND_COLOR,
  strokeColor: DEFAULT_SUBTITLE_STROKE_COLOR,
  strokeWidth: 0,
  position: 'bottom' as const,
  align: 'center' as const,
  maxWidth: STAGE_CAPTION_SAFE_AREA.width,
};

function characterUnits(character: string): number {
  return (character.codePointAt(0) ?? 0) <= 0xff ? 0.58 : 1;
}

export function subtitleY(position: SubtitleStyle['position']): number {
  if (position === 'top') return 40;
  if (position === 'center') {
    return (PROJECT_HEIGHT - STAGE_CAPTION_SAFE_AREA.height) / 2;
  }
  return STAGE_CAPTION_SAFE_AREA.y;
}

export function estimateSubtitleLineWidth(line: string, fontSize: number) {
  return Array.from(line).reduce((width, character) => width + characterUnits(character), 0) * fontSize;
}

function wrapLine(line: string, maxUnits: number): string[] {
  const result: string[] = [];
  let current = '';
  let currentUnits = 0;
  for (const character of Array.from(line)) {
    const nextUnits = currentUnits + characterUnits(character);
    if (current && nextUnits > maxUnits) {
      result.push(current.trimEnd());
      current = character;
      currentUnits = characterUnits(character);
    } else {
      current += character;
      currentUnits = nextUnits;
    }
  }
  if (current.trim().length > 0 || line.length === 0) {
    result.push(current.trimEnd());
  }
  return result;
}

function truncateSecondLine(line: string, maxUnits: number): string {
  const ellipsis = '…';
  let result = '';
  let width = 0;
  for (const character of Array.from(line)) {
    const next = width + characterUnits(character);
    if (next + characterUnits(ellipsis) > maxUnits) break;
    result += character;
    width = next;
  }
  return `${result.trimEnd()}${ellipsis}`;
}

/**
 * Deterministic, renderer-independent subtitle wrapping. The product safe
 * area is deliberately narrower than the full stage and never emits more than
 * two lines. A long cue is visibly shortened and carries a warning for the
 * editor instead of overflowing the stage or silently changing the contract.
 */
export function layoutSubtitleText(
  rawText: string,
  style: Pick<SubtitleStyle, 'fontSize' | 'maxWidth'> = DEFAULT_SUBTITLE_STYLE,
): SubtitleLayout {
  const fontSize = Number.isInteger(style.fontSize) && style.fontSize > 0
    ? style.fontSize
    : DEFAULT_FONT_SIZE;
  const width = Math.max(
    240,
    Math.min(
      STAGE_CAPTION_SAFE_AREA.width - STAGE_CAPTION_SAFE_AREA.horizontalPadding * 2,
      style.maxWidth,
    ),
  );
  const maxUnits = Math.max(8, width / fontSize);
  const normalized = rawText.replace(/\r\n?/gu, '\n').trim();
  if (!normalized) {
    return {
      text: '',
      lines: [],
      lineCount: 0,
      truncated: false,
      warning: null,
      width,
      height: STAGE_CAPTION_SAFE_AREA.height,
      fontSize,
    };
  }

  const wrapped = normalized
    .split('\n')
    .flatMap((line) => wrapLine(line, maxUnits));
  let lines = wrapped.slice(0, 2);
  const truncated = wrapped.length > 2;
  if (truncated && lines.length === 2) {
    lines = [lines[0]!, truncateSecondLine(lines[1]!, maxUnits)];
  }
  const text = lines.join('\n');
  return {
    text,
    lines,
    lineCount: lines.length,
    truncated,
    warning: truncated
      ? '字幕超过安全区两行，已截断；请在对白编辑器中缩短文本。'
      : null,
    width,
    height: STAGE_CAPTION_SAFE_AREA.height,
    fontSize,
  };
}

export function subtitleStyleOrDefault(
  style: SubtitleStyle | undefined,
): SubtitleStyle | typeof DEFAULT_SUBTITLE_STYLE {
  return style ?? DEFAULT_SUBTITLE_STYLE;
}

/** Stack cues in stable priority order using their actual wrapped text height. */
export function layoutSubtitleStack(
  captions: readonly import('./dialogue-subtitle').ActiveSubtitleCaption[],
  stageHeight: number,
) {
  const inset = STAGE_CAPTION_SAFE_AREA.verticalPadding;
  const top = 40;
  const bottom = stageHeight - top;
  const gap = 8;
  const occupied: Array<{ y: number; height: number }> = [];
  // Pin manually positioned captions first. Automatic captions avoid those
  // reservations, without silently moving an author's explicit placement.
  const ordered = [...captions].sort((a, b) => Number(b.anchorY !== undefined) - Number(a.anchorY !== undefined));
  return ordered.map((caption) => {
    const style = subtitleStyleOrDefault(caption.style);
    const layout = layoutSubtitleText(caption.text, style);
    const height = Math.min(bottom - top, Math.ceil(layout.lineCount * layout.fontSize * 1.25) + 2 * inset);
    const preferred = caption.anchorY !== undefined ? Math.round(top + (bottom - top - height) * caption.anchorY) :
      style.position === 'top' ? top :
      style.position === 'center' ? Math.round((stageHeight - height) / 2) : bottom - height;
    const starts = [preferred, top, bottom - height, ...occupied.flatMap((entry) =>
      [entry.y - height - gap, entry.y + entry.height + gap])];
    starts.sort((a, b) => Math.abs(a - preferred) - Math.abs(b - preferred) || a - b);
    const available = (y: number) => occupied.every((entry) =>
      y + height + gap <= entry.y || entry.y + entry.height + gap <= y);
    const valid = starts.filter((y) => y >= top && y + height <= bottom);
    const position = caption.anchorY === undefined ? valid.find(available) :
      available(preferred) ? preferred : undefined;
    const overlap = (y: number) => occupied.reduce((sum, entry) =>
      sum + Math.max(0, Math.min(y + height, entry.y + entry.height) - Math.max(y, entry.y)), 0);
    const y = position ?? (caption.anchorY !== undefined ? preferred :
      valid.sort((a, b) => overlap(a) - overlap(b))[0] ?? preferred);
    occupied.push({ y, height });
    return { ...caption, y, height, overcrowded: position === undefined };
  });
}

export function subtitleStackNeedsRoom(
  captions: readonly import('./dialogue-subtitle').ActiveSubtitleCaption[],
  stageHeight: number,
): boolean {
  return captions.length > 1 && layoutSubtitleStack(captions, stageHeight).some(({ overcrowded }) => overcrowded);
}
