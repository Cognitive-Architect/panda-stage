import {
  listNativeGraphicExposureFrames,
  type FlaGraphicDefinition,
  type NativeGraphicExposureFrameInfo,
} from '../../../domain';

export type GraphicExposureCellKind = 'keyframe' | 'blank' | 'held';

export interface GraphicExposureCellView {
  readonly ordinal: number;
  readonly authoredOrdinal: number;
  readonly kind: GraphicExposureCellKind;
  readonly isSpanStart: boolean;
  readonly isSpanEnd: boolean;
  readonly spanStartOrdinal: number;
  readonly spanEndOrdinal: number;
  readonly layerCount: number;
}

export interface GraphicExposureSpan {
  readonly authoredOrdinal: number;
  readonly startOrdinal: number;
  readonly endOrdinal: number;
  readonly length: number;
  readonly blank: boolean;
}

/**
 * Project formal `NativeGraphicExposureFrameInfo[]` into contiguous exposure spans
 * and per-cell rendering metadata (authored keyframe dot, blank hollow circle,
 * held exposure bar, and span end cap).
 */
export function buildGraphicExposureCellModel(
  definition: FlaGraphicDefinition,
): {
  readonly frames: readonly NativeGraphicExposureFrameInfo[];
  readonly spans: readonly GraphicExposureSpan[];
  readonly cells: readonly GraphicExposureCellView[];
} {
  const frames = listNativeGraphicExposureFrames(definition);
  if (frames.length === 0) {
    return { frames: [], spans: [], cells: [] };
  }

  const spans: GraphicExposureSpan[] = [];
  for (const frame of frames) {
    const prev = spans[spans.length - 1];
    if (prev && frame.held && prev.authoredOrdinal === frame.authoredOrdinal) {
      spans[spans.length - 1] = {
        ...prev,
        endOrdinal: frame.ordinal,
        length: prev.length + 1,
      };
    } else {
      spans.push({
        authoredOrdinal: frame.authoredOrdinal,
        startOrdinal: frame.ordinal,
        endOrdinal: frame.ordinal,
        length: 1,
        blank: frame.blank,
      });
    }
  }

  const spanByOrdinal = new Map<number, GraphicExposureSpan>();
  for (const span of spans) {
    for (let i = span.startOrdinal; i <= span.endOrdinal; i += 1) {
      spanByOrdinal.set(i, span);
    }
  }

  const cells: GraphicExposureCellView[] = frames.map((frame) => {
    const span = spanByOrdinal.get(frame.ordinal)!;
    const kind: GraphicExposureCellKind = frame.held
      ? 'held'
      : frame.blank
        ? 'blank'
        : 'keyframe';
    return {
      ordinal: frame.ordinal,
      authoredOrdinal: frame.authoredOrdinal,
      kind,
      isSpanStart: frame.ordinal === span.startOrdinal,
      isSpanEnd: frame.ordinal === span.endOrdinal,
      spanStartOrdinal: span.startOrdinal,
      spanEndOrdinal: span.endOrdinal,
      layerCount: frame.layerCount,
    };
  });

  return { frames, spans, cells };
}
