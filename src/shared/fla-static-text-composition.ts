import {
  computeAuthoritativeGraphicViewport,
  renderedStaticTextViewBox,
  type FlaStaticTextBounds,
  type FlaStaticTextGraphicFraming,
  type FlaStaticTextRenderItem,
} from './fla-static-text';
import {
  FLA_SNAPSHOT_MAX_WIDTH,
  FLA_SNAPSHOT_MAX_HEIGHT,
  FLA_SNAPSHOT_MAX_PIXELS,
} from './fla-snapshot-output-size';

import type { StaticTextTile } from './fla-static-text-canvas';

function formatNum(value: number): string {
  return Number.isFinite(value) ? Number(value.toFixed(3)).toString() : '0';
}

export function composeStaticText(svg: string, texts: readonly FlaStaticTextRenderItem[],
  tiles: readonly StaticTextTile[], graphicFraming?: FlaStaticTextGraphicFraming) {
  let resolvedSvg = svg;
  let width: number | undefined, height: number | undefined;
  const measuredBoundsByPlaceholderId = new Map<string, FlaStaticTextBounds>();
  for (const [index, item] of texts.entries()) {
    const { bounds, dataUri } = tiles[index]!;
    measuredBoundsByPlaceholderId.set(item.placeholderId, bounds);
    const { x: bx, y: by, width: bw, height: bh } = bounds;
    const placeholderPattern = new RegExp(
      `<image id="${item.placeholderId}"[^>]*\\/>`,
      'u',
    );
    const replacement =
      `<image id="${item.placeholderId}" x="${formatNum(bx)}" y="${formatNum(by)}" ` +
      `width="${formatNum(bw)}" height="${formatNum(bh)}" preserveAspectRatio="none" href="${dataUri}"/>`;
    resolvedSvg = resolvedSvg.replace(placeholderPattern, () => replacement);
  }

  let sourceViewport: { x: number; y: number; width: number; height: number } | undefined;
  if (graphicFraming) {
    const authoritative = computeAuthoritativeGraphicViewport(graphicFraming, measuredBoundsByPlaceholderId);
    if (!authoritative) {
      throw new Error('BUDGET_EXCEEDED: Graphic static text viewport is not finite');
    }
    if (
      authoritative.outputWidth > FLA_SNAPSHOT_MAX_WIDTH ||
      authoritative.outputHeight > FLA_SNAPSHOT_MAX_HEIGHT ||
      authoritative.outputWidth * authoritative.outputHeight > FLA_SNAPSHOT_MAX_PIXELS
    ) {
      throw new Error(
        `BUDGET_EXCEEDED: Measured Graphic viewport ${authoritative.outputWidth}x${authoritative.outputHeight} exceeds snapshot budget`,
      );
    }
    const vb = renderedStaticTextViewBox(authoritative.viewBox);
    const vbAttr = `${vb.x} ${vb.y} ${vb.width} ${vb.height}`;
    resolvedSvg = resolvedSvg.replace(
      /<svg\b([^>]*)>/u,
      (_match, attrs: string) => {
        const updated = attrs
          .replace(/\bviewBox="[^"]*"/u, `viewBox="${vbAttr}"`)
          .replace(/\bwidth="[^"]*"/u, `width="${authoritative.outputWidth}"`)
          .replace(/\bheight="[^"]*"/u, `height="${authoritative.outputHeight}"`);
        return `<svg${updated}>`;
      },
    );
    resolvedSvg = resolvedSvg.replace(
      /<filter\b([^>]*filterUnits="userSpaceOnUse"[^>]*)>/gu,
      (_match, attrs: string) => {
        const updated = attrs
          .replace(/\bx="[^"]*"/u, `x="${vb.x}"`)
          .replace(/\by="[^"]*"/u, `y="${vb.y}"`)
          .replace(/\bwidth="[^"]*"/u, `width="${vb.width}"`)
          .replace(/\bheight="[^"]*"/u, `height="${vb.height}"`);
        return `<filter${updated}>`;
      },
    );
    sourceViewport = authoritative.viewBox;
    width = authoritative.outputWidth;
    height = authoritative.outputHeight;
  }

  return {
    svg: resolvedSvg, width, height,
    ...(sourceViewport ? { sourceViewport } : {}),
  };
}
