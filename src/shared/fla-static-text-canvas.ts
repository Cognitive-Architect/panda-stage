import {
  FLA_STATIC_TEXT_LIMITS,
  layoutFlaStaticText,
  type FlaStaticTextRenderItem,
  type FlaStaticTextBounds,
  buildCanvasFontSpec,
  splitGraphemes,
  staticTextRunBaselineOffset,
  staticTextRunFontSize,
  type FlaStaticTextLayoutResult,
  type FlaStaticTextMeasurer,
} from './fla-static-text';

type Canvas2DLike = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

export function createCanvasStaticTextMeasurer(measureCtx: Canvas2DLike): FlaStaticTextMeasurer {
  let currentMeasureFont = '';
  return (text, run) => {
    const font = buildCanvasFontSpec(run);
    if (font !== currentMeasureFont) {
      measureCtx.font = font;
      currentMeasureFont = font;
    }
    const metrics = measureCtx.measureText(text);
    const ascent =
      typeof metrics.actualBoundingBoxAscent === 'number' && metrics.actualBoundingBoxAscent > 0
        ? metrics.actualBoundingBoxAscent
        : staticTextRunFontSize(run) * 0.85;
    const descent =
      typeof metrics.actualBoundingBoxDescent === 'number' && metrics.actualBoundingBoxDescent > 0
        ? metrics.actualBoundingBoxDescent
        : staticTextRunFontSize(run) * 0.25;
    return {
      width: Number.isFinite(metrics.width) ? metrics.width : 0,
      ascent,
      descent,
    };
  };
}

export function drawCanvasStaticText(
  ctx: Canvas2DLike, layout: FlaStaticTextLayoutResult, fillOverride?: string,
): void {
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';

  for (const line of layout.lines) {
    for (const fragment of line.fragments) {
      if (fragment.text.length === 0) continue;
      ctx.font = buildCanvasFontSpec(fragment.run);
      ctx.fillStyle = fillOverride ?? fragment.run.fillColor;
      ctx.globalAlpha = fragment.run.alpha;
      const baseline = line.baselineY + staticTextRunBaselineOffset(fragment.run);
      const angle = (fragment.run.rotation ?? 0) * Math.PI / 180;
      if (fragment.run.letterSpacing === 0 && angle === 0) {
        ctx.fillText(fragment.text, fragment.x, baseline);
      } else {
        let cursorX = fragment.x;
        for (const grapheme of splitGraphemes(fragment.text)) {
          if (angle === 0) {
            ctx.fillText(grapheme, cursorX, baseline);
          } else {
            ctx.save();
            ctx.translate(cursorX, baseline);
            ctx.rotate(angle);
            ctx.fillText(grapheme, 0, 0);
            ctx.restore();
          }
          cursorX += ctx.measureText(grapheme).width + fragment.run.letterSpacing;
        }
      }
      if (fragment.run.underline && fragment.width > 0) {
        const underlineY = baseline + Math.max(1, staticTextRunFontSize(fragment.run) * 0.12);
        const underlineHeight = Math.max(1, fragment.run.size * 0.06);
        ctx.fillRect(fragment.x, underlineY, fragment.width, underlineHeight);
      }
    }
  }
}

export type StaticTextTile = { bounds: FlaStaticTextBounds; dataUri: string };

export function paintStaticTextTiles(staticTexts: readonly FlaStaticTextRenderItem[]) {
  const measureCanvas = document.createElement('canvas');
  measureCanvas.width = 1;
  measureCanvas.height = 1;
  const measureCtx = measureCanvas.getContext('2d');
  if (!measureCtx) {
    throw new Error('snapshot static text canvas 2D context is unavailable');
  }

  const measure = createCanvasStaticTextMeasurer(measureCtx);

  const tiles: StaticTextTile[] = [];
  let totalRasterPixels = 0;

  for (const item of staticTexts) {
    const layout = layoutFlaStaticText(item.descriptor, measure);
    if (layout.truncated) {
      throw new Error(
        `BUDGET_EXCEEDED: Static text line count exceeds maximum ${FLA_STATIC_TEXT_LIMITS.maxLinesPerText} lines`,
      );
    }
    const { x: bx, y: by, width: bw, height: bh } = layout.bounds;
    const desiredScale = Math.min(4, Math.max(1, item.scaleHint));
    const maxScaleX = FLA_STATIC_TEXT_LIMITS.maxRasterDimension / Math.max(1, bw);
    const maxScaleY = FLA_STATIC_TEXT_LIMITS.maxRasterDimension / Math.max(1, bh);
    const effectiveScale = Math.max(0.25, Math.min(desiredScale, maxScaleX, maxScaleY));
    const pixelWidth = Math.max(1, Math.min(FLA_STATIC_TEXT_LIMITS.maxRasterDimension, Math.ceil(bw * effectiveScale)));
    const pixelHeight = Math.max(1, Math.min(FLA_STATIC_TEXT_LIMITS.maxRasterDimension, Math.ceil(bh * effectiveScale)));

    totalRasterPixels += pixelWidth * pixelHeight;
    if (totalRasterPixels > FLA_STATIC_TEXT_LIMITS.maxTotalRasterPixels) {
      throw new Error('BUDGET_EXCEEDED: snapshot static text raster pixel budget exceeded');
    }

    const textCanvas = document.createElement('canvas');
    textCanvas.width = pixelWidth;
    textCanvas.height = pixelHeight;
    const ctx = textCanvas.getContext('2d');
    if (!ctx) {
      throw new Error('snapshot static text draw context is unavailable');
    }
    ctx.clearRect(0, 0, pixelWidth, pixelHeight);
    ctx.scale(pixelWidth / bw, pixelHeight / bh);
    ctx.translate(-bx, -by);
    drawCanvasStaticText(ctx, layout);

    const dataUri = textCanvas.toDataURL('image/png');
    tiles.push({ bounds: layout.bounds, dataUri });
  }
  return tiles;
}
