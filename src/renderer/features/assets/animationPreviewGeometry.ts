import {
  evaluateFlaGraphicNodeCompositePlan,
  evaluateFlaGraphicVisual,
  unionFlaShapeRegionBounds,
  type EvaluatedFlaGraphicNode,
  type Project,
  type ProjectAnimationDefinition,
  type TalkingAnimationPlayback,
} from '../../../domain';
import { isZeroAlphaFlaInstanceColor } from '../../../shared/fla-instance-color';
import {
  resolveConfiguredAnimationFrameIndex,
  resolveFlaGraphicPreviewTimeline,
} from '../../../domain/selectors/animationSourceTimeline';

export interface PreviewRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export type PreviewFitMode = 'fit-content' | 'fit-canvas';

export interface AnimationPreviewSessionViewport {
  readonly viewport: PreviewRect;
  readonly mode: PreviewFitMode;
  readonly hasUnmeasuredNodes: boolean;
}

export interface AnimationPreviewDisplaySize {
  readonly width: number;
  readonly height: number;
  readonly scale: number;
}

function isValidRect(rect: PreviewRect | null | undefined): rect is PreviewRect {
  return Boolean(
    rect &&
      Number.isFinite(rect.x) &&
      Number.isFinite(rect.y) &&
      Number.isFinite(rect.width) &&
      Number.isFinite(rect.height) &&
      rect.width > 0 &&
      rect.height > 0,
  );
}

export function unionPreviewRects(
  a: PreviewRect | null,
  b: PreviewRect | null,
): PreviewRect | null {
  if (!isValidRect(a)) return isValidRect(b) ? b : null;
  if (!isValidRect(b)) return a;
  const left = Math.min(a.x, b.x);
  const top = Math.min(a.y, b.y);
  const right = Math.max(a.x + a.width, b.x + b.width);
  const bottom = Math.max(a.y + a.height, b.y + b.height);
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/**
 * Converts a flaGraphicCanvasRenderer rect (which is centered around authored
 * canvas center `(0, 0)`) into authored-canvas-top-left coordinates `[0, W] x [0, H]`.
 */
export function rasterRectToCanvasCoords(
  rasterRect: PreviewRect,
  canvas: { readonly width: number; readonly height: number },
): PreviewRect {
  return {
    x: rasterRect.x + canvas.width / 2,
    y: rasterRect.y + canvas.height / 2,
    width: rasterRect.width,
    height: rasterRect.height,
  };
}

function collectPreviewFrameIndices(
  animation: ProjectAnimationDefinition,
  playback?: TalkingAnimationPlayback,
  stillFrame?: number,
): { ordinals: number[]; samples: Array<{ frameOrdinal: number; internalTimeMs?: number }> } {
  const configured = playback !== undefined || stillFrame !== undefined;
  const spec = resolveFlaGraphicPreviewTimeline(animation, configured);
  const totalPreviewFrames =
    stillFrame !== undefined || playback?.mode === 'single frame'
      ? 1
      : playback
        ? playback.lastFrame - playback.firstFrame + 1
        : spec.totalFrames;

  const seenOrdinals = new Set<number>();
  const ordinals: number[] = [];
  const samples: Array<{ frameOrdinal: number; internalTimeMs?: number }> = [];
  const seenSamples = new Set<string>();

  for (let i = 0; i < totalPreviewFrames; i += 1) {
    const sourceFrame =
      stillFrame ??
      (playback && resolveConfiguredAnimationFrameIndex(playback, spec.totalFrames, i)) ??
      i;
    const sample = spec.sampleAtFrameIndex(sourceFrame);
    if (!seenOrdinals.has(sample.frameOrdinal)) {
      seenOrdinals.add(sample.frameOrdinal);
      ordinals.push(sample.frameOrdinal);
    }
    const sampleKey = `${sample.frameOrdinal}:${sample.internalTimeMs ?? ''}`;
    if (!seenSamples.has(sampleKey)) {
      seenSamples.add(sampleKey);
      samples.push({ frameOrdinal: sample.frameOrdinal, internalTimeMs: sample.internalTimeMs });
    }
  }

  return { ordinals, samples };
}

function measureEvaluatedGraphicNodes(
  nodes: readonly EvaluatedFlaGraphicNode[],
  assetSizeById: ReadonlyMap<string, { width: number; height: number }>,
  anchor: { readonly x: number; readonly y: number },
  visible = true,
): { bounds: PreviewRect | null; hasUnmeasured: boolean } {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  let hasUnmeasured = false;

  const includeCorners = (
    m: EvaluatedFlaGraphicNode['worldTransform'],
    corners: readonly [number, number][],
  ): void => {
    for (const [x, y] of corners) {
      const worldX = m.a * x + m.c * y + m.tx - anchor.x;
      const worldY = m.b * x + m.d * y + m.ty - anchor.y;
      if (!Number.isFinite(worldX) || !Number.isFinite(worldY)) continue;
      left = Math.min(left, worldX);
      top = Math.min(top, worldY);
      right = Math.max(right, worldX);
      bottom = Math.max(bottom, worldY);
    }
  };

  const walk = (list: readonly EvaluatedFlaGraphicNode[], inheritedVisible: boolean): void => {
    for (const node of list) {
      if (!node.renderable) continue;
      const plan = evaluateFlaGraphicNodeCompositePlan(node);
      const nodeVisibleByColor = plan.rgbaTransform
        ? !isZeroAlphaFlaInstanceColor({ rgbaTransform: plan.rgbaTransform })
        : plan.opacity > 0;
      const drawsVisible = inheritedVisible && nodeVisibleByColor;

      if (node.source.type === 'group' || node.source.type === 'symbol') {
        walk(node.children, drawsVisible);
        continue;
      }
      if (!drawsVisible) continue;

      if (node.staticText) {
        // Static text metrics require canvas 2D measurement; mark as unmeasured so
        // multi-frame sessions safely fall back unless a single-frame raster visibleRect is provided.
        hasUnmeasured = true;
        continue;
      }

      if (node.vectorVisual) {
        const bounds = unionFlaShapeRegionBounds(
          node.vectorVisual.regions,
          node.vectorVisual.residueStrokes,
        );
        if (!bounds) continue;
        const rx = bounds.x - node.vectorVisual.baseViewBox.x;
        const ry = bounds.y - node.vectorVisual.baseViewBox.y;
        includeCorners(node.worldTransform, [
          [rx, ry],
          [rx + bounds.width, ry],
          [rx, ry + bounds.height],
          [rx + bounds.width, ry + bounds.height],
        ]);
        continue;
      }

      if (node.source.type === 'bitmap') {
        const size = node.source.assetId ? assetSizeById.get(node.source.assetId) : undefined;
        if (!size || size.width <= 0 || size.height <= 0) {
          hasUnmeasured = true;
          continue;
        }
        includeCorners(node.worldTransform, [
          [0, 0],
          [size.width, 0],
          [0, size.height],
          [size.width, size.height],
        ]);
        continue;
      }

      if (node.source.type === 'opaque') {
        const vb = node.source.fallbackViewBox;
        if (!vb || vb.width <= 0 || vb.height <= 0) {
          hasUnmeasured = true;
          continue;
        }
        includeCorners(node.worldTransform, [
          [0, 0],
          [vb.width, 0],
          [0, vb.height],
          [vb.width, vb.height],
        ]);
      }
    }
  };

  walk(nodes, visible);
  const bounds =
    right > left && bottom > top
      ? { x: left, y: top, width: right - left, height: bottom - top }
      : null;
  return { bounds, hasUnmeasured };
}

/**
 * Computes a single, playback-stable viewport rectangle in authored-canvas-top-left
 * coordinates (`[0, canvas.width] x [0, canvas.height]`) for an entire preview session.
 *
 * D1: Defaults to Fit Content across the reliable overall motion envelope without
 * per-frame rasterization; safely falls back to Fit Canvas when overall content bounds
 * are empty, all-transparent, or contain unmeasured geometry.
 */
export function resolveAnimationPreviewSessionViewport(input: {
  animation: ProjectAnimationDefinition;
  assets: Project['assets'];
  playback?: TalkingAnimationPlayback;
  stillFrame?: number;
  singleFrameRasterBounds?: {
    rect: PreviewRect;
    visibleRect: PreviewRect | null;
  } | null;
}): AnimationPreviewSessionViewport {
  const { animation, assets, playback, stillFrame, singleFrameRasterBounds } = input;
  const canvas = animation.source.canvas;
  const canvasRect: PreviewRect = {
    x: 0,
    y: 0,
    width: Math.max(1, canvas.width),
    height: Math.max(1, canvas.height),
  };

  const assetSizeById = new Map<string, { width: number; height: number }>();
  for (const asset of assets) {
    if (asset.kind === 'image' && asset.width > 0 && asset.height > 0) {
      assetSizeById.set(asset.id, { width: asset.width, height: asset.height });
    }
  }

  const { samples } = collectPreviewFrameIndices(animation, playback, stillFrame);
  const isFlaGraphic = 'kind' in animation && animation.kind === 'fla-graphic';

  let overallContent: PreviewRect | null = null;
  let overallFullBounds: PreviewRect = canvasRect;
  let hasUnmeasuredNodes = false;

  for (const sample of samples) {
    const frame = animation.frames.find((candidate) => candidate.ordinal === sample.frameOrdinal);
    if (!frame) continue;

    if (isFlaGraphic) {
      const visual = evaluateFlaGraphicVisual({
        definition: animation,
        frameOrdinal: sample.frameOrdinal,
        mode: 'definition',
        internalTimeMs: sample.internalTimeMs,
      });
      if (visual?.structureFrame && visual.layers) {
        const measured = measureEvaluatedGraphicNodes(
          visual.layers.flatMap((layer) => layer.nodes),
          assetSizeById,
          visual.anchor,
        );
        if (measured.hasUnmeasured) hasUnmeasuredNodes = true;
        if (measured.bounds) {
          overallContent = unionPreviewRects(overallContent, measured.bounds);
          overallFullBounds = unionPreviewRects(overallFullBounds, measured.bounds) ?? overallFullBounds;
        }
        continue;
      }
    }

    // Normal frame-sequence or baked FLA Graphic frame: use trusted offset + sourceViewport
    const frameRect: PreviewRect = {
      x: frame.offset.x,
      y: frame.offset.y,
      width: frame.sourceViewport.width,
      height: frame.sourceViewport.height,
    };
    if (isValidRect(frameRect)) {
      overallContent = unionPreviewRects(overallContent, frameRect);
      overallFullBounds = unionPreviewRects(overallFullBounds, frameRect) ?? overallFullBounds;
    }
  }

  // For single-frame previews where static text or missing dimensions prevented pure-math
  // bounds, reuse the rendered raster's actual visibleRect (still fixed for the session).
  if (samples.length === 1 && singleFrameRasterBounds) {
    const rasterFull = rasterRectToCanvasCoords(singleFrameRasterBounds.rect, canvas);
    overallFullBounds = unionPreviewRects(overallFullBounds, rasterFull) ?? overallFullBounds;
    if (singleFrameRasterBounds.visibleRect) {
      const rasterVisible = rasterRectToCanvasCoords(singleFrameRasterBounds.visibleRect, canvas);
      if (isValidRect(rasterVisible)) {
        return {
          viewport: rasterVisible,
          mode: 'fit-content',
          hasUnmeasuredNodes: false,
        };
      }
    }
  }

  if (!hasUnmeasuredNodes && isValidRect(overallContent)) {
    return {
      viewport: overallContent,
      mode: 'fit-content',
      hasUnmeasuredNodes: false,
    };
  }

  return {
    viewport: overallFullBounds,
    mode: 'fit-canvas',
    hasUnmeasuredNodes,
  };
}

/**
 * Computes compact, aspect-ratio-preserving display dimensions for the preview stage
 * bounded bidirectionally by the window viewport (accounting for header, controls, and padding).
 */
export function computeAnimationPreviewDisplaySize(
  viewport: PreviewRect,
  windowSize: { readonly width: number; readonly height: number },
): AnimationPreviewDisplaySize {
  const safeW = Math.max(1, viewport.width);
  const safeH = Math.max(1, viewport.height);
  const maxStageWidth = Math.max(160, Math.min(820, windowSize.width - 68));
  const maxStageHeight = Math.max(100, Math.min(640, windowSize.height - 176));

  const fitScale = Math.min(maxStageWidth / safeW, maxStageHeight / safeH);
  // Gently upscale tiny symbols up to 2.5x (targeting ~320px max dim) so small content is
  // clearly legible without turning tiny bitmaps into blurry giants; never upscale >= 320px art.
  const gentleUpscaleCap = Math.max(1, Math.min(2.5, 320 / Math.max(safeW, safeH)));
  const scale = Math.max(0.01, Math.min(fitScale, gentleUpscaleCap));

  return {
    width: Math.max(1, Math.round(safeW * scale)),
    height: Math.max(1, Math.round(safeH * scale)),
    scale,
  };
}

export interface PreviewFramePlacementStyle {
  readonly left: string;
  readonly top: string;
  readonly width: string;
  readonly height: string;
}

/**
 * Maps a frame's image rect (in authored-canvas-top-left coordinates) into CSS percentages
 * relative to the fixed session viewport box.
 */
export function computePreviewFramePlacement(
  frameImageRect: PreviewRect,
  sessionViewport: PreviewRect,
): PreviewFramePlacementStyle {
  const vw = Math.max(1, sessionViewport.width);
  const vh = Math.max(1, sessionViewport.height);
  return {
    left: `${((frameImageRect.x - sessionViewport.x) / vw) * 100}%`,
    top: `${((frameImageRect.y - sessionViewport.y) / vh) * 100}%`,
    width: `${(frameImageRect.width / vw) * 100}%`,
    height: `${(frameImageRect.height / vh) * 100}%`,
  };
}
