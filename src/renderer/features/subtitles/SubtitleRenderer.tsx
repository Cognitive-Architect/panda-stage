import { Group, Rect, Text } from 'react-konva';
import {
  DEFAULT_SUBTITLE_STROKE_COLOR,
  PROJECT_HEIGHT,
  type SubtitleStyle,
} from '../../../domain';
import type { ActiveSubtitleCaption } from '../../../shared/preview/dialogue-subtitle';
import { STAGE_CAPTION_SAFE_AREA } from '../../../shared/stage/layout';
import {
  DEFAULT_SUBTITLE_STYLE,
  layoutSubtitleText,
  layoutSubtitleStack,
  subtitleStyleOrDefault,
} from '../../../shared/preview/subtitle-layout';

export interface SubtitleRendererProps {
  text: string | null;
  style?: SubtitleStyle;
  placement?: { y: number; height: number };
}

function subtitleY(position: SubtitleStyle['position']): number {
  if (position === 'top') return 40;
  if (position === 'center') {
    return (PROJECT_HEIGHT - STAGE_CAPTION_SAFE_AREA.height) / 2;
  }
  return STAGE_CAPTION_SAFE_AREA.y;
}

/** Shared, non-listening Konva subtitle projection for editor and preview. */
export function SubtitleRenderer({
  text,
  style,
  placement,
}: SubtitleRendererProps): React.JSX.Element | null {
  if (!text?.trim()) return null;
  const resolvedStyle = subtitleStyleOrDefault(style);
  const layout = layoutSubtitleText(text, resolvedStyle);
  if (!layout.text) return null;
  const y = placement?.y ?? subtitleY(resolvedStyle.position);
  const x = STAGE_CAPTION_SAFE_AREA.x;
  const textWidth = layout.width;
  const backgroundHeight = placement?.height ?? STAGE_CAPTION_SAFE_AREA.height;

  return (
    <Group
      listening={false}
      name="subtitle-renderer"
      opacity={1}
    >
      <Rect
        cornerRadius={34}
        fill={resolvedStyle.backgroundColor ?? DEFAULT_SUBTITLE_STYLE.backgroundColor}
        height={backgroundHeight}
        listening={false}
        width={STAGE_CAPTION_SAFE_AREA.width}
        x={x}
        y={y}
      />
      <Text
        align={resolvedStyle.align}
        fill={resolvedStyle.textColor ?? DEFAULT_SUBTITLE_STYLE.textColor}
        fontFamily={resolvedStyle.fontFamily ?? DEFAULT_SUBTITLE_STYLE.fontFamily}
        fontSize={layout.fontSize}
        fillAfterStrokeEnabled
        height={backgroundHeight - STAGE_CAPTION_SAFE_AREA.verticalPadding * 2}
        listening={false}
        lineHeight={1.25}
        name={layout.truncated ? 'subtitle-text-warning' : 'subtitle-text'}
        padding={0}
        stroke={resolvedStyle.strokeColor ?? DEFAULT_SUBTITLE_STROKE_COLOR}
        strokeWidth={resolvedStyle.strokeWidth ?? 0}
        text={layout.text}
        verticalAlign="middle"
        width={textWidth}
        x={x + (STAGE_CAPTION_SAFE_AREA.width - textWidth) / 2}
        y={y + STAGE_CAPTION_SAFE_AREA.verticalPadding}
      />
    </Group>
  );
}

export function SubtitleStack({ captions }: { captions: readonly ActiveSubtitleCaption[] }): React.JSX.Element | null {
  if (captions.length < 2 && captions[0]?.anchorY === undefined) {
    const caption = captions[0];
    return caption ? <SubtitleRenderer text={caption.text} style={caption.style} /> : null;
  }
  const positioned = layoutSubtitleStack(captions, PROJECT_HEIGHT);
  return (
    <Group listening={false} name={positioned.some(({ overcrowded }) => overcrowded) ? 'subtitle-stack-overcrowded' : 'subtitle-stack'}>
      {positioned.map(({ id, text, style, y, height }) => (
        <SubtitleRenderer key={id} text={text} style={style} placement={{ y, height }} />
      ))}
    </Group>
  );
}
