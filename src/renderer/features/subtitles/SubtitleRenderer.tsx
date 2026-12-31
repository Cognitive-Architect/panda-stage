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
  subtitleY,
  type CaptionArea,
} from '../../../shared/preview/subtitle-layout';

export interface SubtitleRendererProps {
  text: string | null;
  style?: SubtitleStyle;
  placement?: { y: number; height: number };
  area?: CaptionArea;
}

/** Shared, non-listening Konva subtitle projection for editor and preview. */
export function SubtitleRenderer({
  text,
  style,
  placement,
  area = STAGE_CAPTION_SAFE_AREA,
}: SubtitleRendererProps): React.JSX.Element | null {
  if (!text?.trim()) return null;
  const resolvedStyle = subtitleStyleOrDefault(style);
  const layout = layoutSubtitleText(text, resolvedStyle, area);
  if (!layout.text) return null;
  const y = placement?.y ?? subtitleY(resolvedStyle.position);
  const x = area.x;
  const textWidth = layout.width;
  const backgroundHeight = placement?.height ?? area.height;
  // Konva omits the last line if its complete line box cannot fit.
  // Keep the same text center as the direct canvas painter.
  const lineHeight = 1.25;
  const textHeight = Math.max(backgroundHeight - area.verticalPadding * 2, layout.lineCount * layout.fontSize * lineHeight);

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
        width={area.width}
        x={x}
        y={y}
      />
      <Text
        align={resolvedStyle.align}
        fill={resolvedStyle.textColor ?? DEFAULT_SUBTITLE_STYLE.textColor}
        fontFamily={resolvedStyle.fontFamily ?? DEFAULT_SUBTITLE_STYLE.fontFamily}
        fontSize={layout.fontSize}
        fillAfterStrokeEnabled
        height={textHeight}
        listening={false}
        lineHeight={lineHeight}
        name={layout.truncated ? 'subtitle-text-warning' : 'subtitle-text'}
        padding={0}
        stroke={resolvedStyle.strokeColor ?? DEFAULT_SUBTITLE_STROKE_COLOR}
        strokeWidth={resolvedStyle.strokeWidth ?? 0}
        text={layout.text}
        verticalAlign="middle"
        width={textWidth}
        x={x + (area.width - textWidth) / 2}
        y={y + (backgroundHeight - textHeight) / 2}
      />
    </Group>
  );
}

export function SubtitleStack({ captions, area, stageHeight = PROJECT_HEIGHT, defaultAnchorY }: { captions: readonly ActiveSubtitleCaption[]; area?: CaptionArea; stageHeight?: number; defaultAnchorY?: number }): React.JSX.Element | null {
  if (!area && captions.length < 2 && captions[0]?.anchorY === undefined) {
    const caption = captions[0];
    return caption ? <SubtitleRenderer text={caption.text} style={caption.style} /> : null;
  }
  const positioned = layoutSubtitleStack(captions, stageHeight, area, defaultAnchorY);
  return (
    <Group listening={false} name={positioned.some(({ overcrowded }) => overcrowded) ? 'subtitle-stack-overcrowded' : 'subtitle-stack'}>
      {positioned.map(({ id, text, style, y, height }) => (
        <SubtitleRenderer key={id} text={text} style={style} placement={{ y, height }} area={area} />
      ))}
    </Group>
  );
}
