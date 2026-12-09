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
 * Compute visible cell column range for culling large exposure timelines.
 * Adapted from Flare `timeline_cells.rs` (1796982, BSD-3-Clause).
 */
export function computeVisibleExposureRange(
  totalFrames: number,
  scrollLeftPx: number,
  viewportWidthPx: number,
  cellWidthPx: number,
  overscan = 4,
): { readonly start: number; readonly end: number } {
  if (totalFrames <= 0 || cellWidthPx <= 0) return { start: 0, end: 0 };
  if (!Number.isFinite(viewportWidthPx) || viewportWidthPx <= 0) {
    return { start: 0, end: totalFrames };
  }
  const safeScroll = Math.max(0, scrollLeftPx);
  const start = Math.max(0, Math.floor(safeScroll / cellWidthPx) - overscan);
  const end = Math.min(
    totalFrames,
    Math.ceil((safeScroll + viewportWidthPx) / cellWidthPx) + overscan,
  );
  return { start, end: Math.max(start, end) };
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
