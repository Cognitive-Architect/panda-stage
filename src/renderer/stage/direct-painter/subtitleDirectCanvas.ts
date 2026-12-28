import { PROJECT_HEIGHT, PROJECT_WIDTH } from '../../../domain/constants';
import { DEFAULT_SUBTITLE_STROKE_COLOR, type SubtitleStyle } from '../../../domain/models/subtitle';
import type { ActiveSubtitleCaption } from '../../../shared/preview/dialogue-subtitle';
import {
  DEFAULT_SUBTITLE_STYLE,
  layoutSubtitleStack,
  layoutSubtitleText,
  subtitleStyleOrDefault,
  subtitleY,
  type CaptionArea,
} from '../../../shared/preview/subtitle-layout';
import { STAGE_CAPTION_SAFE_AREA } from '../../../shared/stage/layout';
import { createDirectSurface, type DirectCanvas2D, type DirectCanvasSurface } from './effectsDirectCanvas';

interface CachedSubtitleOverlay {
  readonly canvas: DirectCanvasSurface;
  readonly offsetX: number;
  readonly offsetY: number;
  readonly width: number;
  readonly height: number;
}

function drawRoundedRectPath(
  ctx: DirectCanvas2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  const r = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + width - r, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + r);
  ctx.lineTo(x + width, y + height - r);
  ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  ctx.lineTo(x + r, y + height);
  ctx.quadraticCurveTo(x, y + height, x, y + height - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function normalizeFontFamily(fontFamily: string): string {
  return fontFamily
    .split(',')
    .map((raw) => {
      const family = raw.trim();
      if (!family) return family;
      const hasSpace = family.includes(' ');
      const hasQuotes = family.includes('"') || family.includes("'");
      return hasSpace && !hasQuotes ? `"${family}"` : family;
    })
    .join(', ');
}

function drawSingleSubtitle(
  ctx: DirectCanvas2D,
  text: string,
  style: SubtitleStyle | undefined,
  area: CaptionArea,
  placement?: { y: number; height: number },
): void {
  if (!text.trim()) return;
  const resolved = subtitleStyleOrDefault(style);
  const layout = layoutSubtitleText(text, resolved, area);
  if (!layout.text) return;

  const x = area.x;
  const y = placement?.y ?? subtitleY(resolved.position);
  const backgroundHeight = placement?.height ?? area.height;
  const bgColor = resolved.backgroundColor ?? DEFAULT_SUBTITLE_STYLE.backgroundColor;

  ctx.save();
  if (bgColor && !bgColor.endsWith('00')) {
    drawRoundedRectPath(ctx, x, y, area.width, backgroundHeight, 34);
    ctx.fillStyle = bgColor;
    ctx.fill();
  }

  const fontSize = layout.fontSize;
  const fontFamily = resolved.fontFamily ?? DEFAULT_SUBTITLE_STYLE.fontFamily;
  const lineHeightPx = fontSize * 1.25;
  const textBoxWidth = layout.width;
  const textBoxX = x + (area.width - textBoxWidth) / 2;
  const textBoxY = y + area.verticalPadding;
  const textBoxHeight = backgroundHeight - area.verticalPadding * 2;
  const alignY = (textBoxHeight - layout.lines.length * lineHeightPx) / 2;

  ctx.font = `normal normal ${fontSize}px ${normalizeFontFamily(fontFamily)}`;
  const metrics = ctx.measureText('M');
  const ascent = metrics.fontBoundingBoxAscent ?? metrics.actualBoundingBoxAscent;
  const descent = metrics.fontBoundingBoxDescent ?? metrics.actualBoundingBoxDescent;
  const baselineOffset = (ascent - descent) / 2 + lineHeightPx / 2;
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';

  const align = resolved.align ?? 'center';
  const strokeWidth = resolved.strokeWidth ?? 0;
  const strokeColor = resolved.strokeColor ?? DEFAULT_SUBTITLE_STROKE_COLOR;
  const fillColor = resolved.textColor ?? DEFAULT_SUBTITLE_STYLE.textColor;

  for (let i = 0; i < layout.lines.length; i++) {
    const line = layout.lines[i]!;
    const lineWidth = ctx.measureText(line).width;
    const lineTranslateX =
      align === 'right'
        ? textBoxWidth - lineWidth
        : align === 'center'
          ? (textBoxWidth - lineWidth) / 2
          : 0;
    const drawX = textBoxX + lineTranslateX;
    const drawY = textBoxY + alignY + baselineOffset + i * lineHeightPx;
    // Matches Konva Text fillAfterStrokeEnabled: stroke behind, crisp fill on top.
    if (strokeWidth > 0) {
      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = strokeWidth;
      ctx.strokeText(line, drawX, drawY);
    }
    ctx.fillStyle = fillColor;
    ctx.fillText(line, drawX, drawY);
  }
  ctx.restore();
}

/**
 * Headless cached subtitle rasterizer matching SubtitleRenderer / SubtitleStack geometry.
 * Each unique dialogue cue renders ONCE into an OffscreenCanvas and blits in ~0.05 ms
 * across all 48-120 frames of that line.
 */
export class CachedSubtitlePainter {
  private readonly cache = new Map<string, CachedSubtitleOverlay>();

  constructor(private readonly maxEntries = 32) {}

  paint(
    target: DirectCanvas2D,
    stageWidth: number,
    stageHeight: number,
    captions: readonly ActiveSubtitleCaption[],
    area: CaptionArea = STAGE_CAPTION_SAFE_AREA,
    defaultAnchorY?: number,
    pixelRatio = 1,
  ): void {
    const active = captions.filter((c) => c.text.trim().length > 0);
    if (active.length === 0) return;

    const pr = Number.isFinite(pixelRatio) && pixelRatio > 0 ? Math.round(pixelRatio * 1000) / 1000 : 1;
    const key = JSON.stringify([
      stageWidth,
      stageHeight,
      pr,
      area,
      defaultAnchorY ?? null,
      active.map((c) => [c.text, c.anchorY ?? null, c.style ?? null]),
    ]);
    let entry = this.cache.get(key);
    if (entry) {
      this.cache.delete(key);
      this.cache.set(key, entry);
    } else {
      const singleFastPath =
        area === STAGE_CAPTION_SAFE_AREA && active.length === 1 && active[0]!.anchorY === undefined;
      const items = singleFastPath
        ? (() => {
            const single = active[0]!;
            const resolved = subtitleStyleOrDefault(single.style);
            return [{ text: single.text, style: single.style, y: subtitleY(resolved.position), height: area.height }];
          })()
        : layoutSubtitleStack(active, stageHeight || PROJECT_HEIGHT, area, defaultAnchorY);
      const pad = 16;
      let minY = Number.POSITIVE_INFINITY;
      let maxY = Number.NEGATIVE_INFINITY;
      for (const item of items) {
        if (item.y < minY) minY = item.y;
        if (item.y + item.height > maxY) maxY = item.y + item.height;
      }
      const offsetX = Math.max(0, Math.floor(area.x - pad));
      const offsetY = Math.max(0, Math.floor((Number.isFinite(minY) ? minY : 0) - pad));
      const cropRight = Math.min(stageWidth || PROJECT_WIDTH, Math.ceil(area.x + area.width + pad));
      const cropBottom = Math.min(stageHeight || PROJECT_HEIGHT, Math.ceil((Number.isFinite(maxY) ? maxY : stageHeight || PROJECT_HEIGHT) + pad));
      const cropW = Math.max(1, cropRight - offsetX);
      const cropH = Math.max(1, cropBottom - offsetY);
      const surface = createDirectSurface(Math.max(1, Math.round(cropW * pr)), Math.max(1, Math.round(cropH * pr)));
      surface.ctx.save();
      surface.ctx.scale(pr, pr);
      surface.ctx.translate(-offsetX, -offsetY);
      for (const item of items) {
        drawSingleSubtitle(
          surface.ctx,
          item.text,
          item.style,
          area,
          singleFastPath ? undefined : { y: item.y, height: item.height },
        );
      }
      surface.ctx.restore();
      entry = { canvas: surface.canvas, offsetX, offsetY, width: cropW, height: cropH };
      if (this.cache.size >= this.maxEntries) {
        const oldest = this.cache.keys().next().value;
        if (oldest !== undefined) this.cache.delete(oldest);
      }
      this.cache.set(key, entry);
    }

    target.drawImage(entry.canvas, entry.offsetX, entry.offsetY, entry.width, entry.height);
  }

  clear(): void {
    this.cache.clear();
  }
}
