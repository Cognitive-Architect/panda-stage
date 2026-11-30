import { readCanvasControlColor } from './canvasControlColors';
import { useCallback, useLayoutEffect, useRef } from 'react';
import Konva from 'konva';
import { Transformer } from 'react-konva';
import {
  LAYER_MAX_SCALE,
  LAYER_MIN_SCALE,
} from '../../../domain';
import type { AffineMatrix2D } from '../../../shared/affine-matrix';
import { getAffineMatrixScale } from '../../../shared/affine-matrix';

export interface TransformerBox {
  width: number;
  height: number;
}

export interface TransformerOverlayState {
  selected: boolean;
  isBackground: boolean;
  locked: boolean;
  imageReady: boolean;
}

export function isTransformerOverlayVisible({
  selected,
  isBackground,
  locked,
  imageReady,
}: TransformerOverlayState): boolean {
  return selected && !isBackground && !locked && imageReady;
}

export function isTransformerBoxAllowed(
  oldBox: TransformerBox,
  newBox: TransformerBox,
  currentScale: number,
  currentScaleY = currentScale,
): boolean {
  if (
    !Number.isFinite(oldBox.width) ||
    !Number.isFinite(oldBox.height) ||
    !Number.isFinite(newBox.width) ||
    !Number.isFinite(newBox.height) ||
    !Number.isFinite(currentScale) ||
    !Number.isFinite(currentScaleY) ||
    oldBox.width === 0 ||
    oldBox.height === 0 ||
    newBox.width === 0 ||
    newBox.height === 0
  ) {
    return false;
  }
  const widthScale =
    Math.abs(newBox.width / oldBox.width) * Math.abs(currentScale);
  const heightScale =
    Math.abs(newBox.height / oldBox.height) * Math.abs(currentScaleY);
  return (
    widthScale >= LAYER_MIN_SCALE &&
    widthScale <= LAYER_MAX_SCALE &&
    heightScale >= LAYER_MIN_SCALE &&
    heightScale <= LAYER_MAX_SCALE
  );
}

export function structuredChildTransformerScales(
  authoredLocalTransform: AffineMatrix2D,
  instanceOverride?: AffineMatrix2D,
  gestureDraft?: AffineMatrix2D,
): { scaleX: number; scaleY: number } {
  return getAffineMatrixScale(
    gestureDraft ?? instanceOverride ?? authoredLocalTransform,
  );
}

export interface LayerTransformerProps {
  nodeRef: React.RefObject<Konva.Group | null>;
  nodeBindingKey: string;
  selected: boolean;
  locked: boolean;
  scale: number;
  scaleY?: number;
  viewportScale?: number;
  /**
   * Optional owner-provided handle (#1507 G4). The Canvas needs the live
   * transformer to stop a real transform gesture when its pinned context is
   * invalidated, before the late `transformend` can commit.
   */
  transformerRef?: React.RefObject<Konva.Transformer | null>;
}

export function LayerTransformer({
  nodeRef,
  nodeBindingKey,
  selected,
  locked,
  scale,
  scaleY = scale,
  viewportScale = 1,
  transformerRef,
}: LayerTransformerProps): React.JSX.Element | null {
  const localTransformerRef = useRef<Konva.Transformer>(null);
  const attachTransformer = useCallback((node: Konva.Transformer | null): void => {
    localTransformerRef.current = node;
    if (transformerRef) transformerRef.current = node;
  }, [transformerRef]);

  useLayoutEffect(() => {
    const transformer = localTransformerRef.current;
    const node = nodeRef.current;
    if (!transformer) return;
    transformer.nodes(selected && !locked && node ? [node] : []);
    transformer.getLayer()?.batchDraw();
  }, [locked, nodeBindingKey, nodeRef, selected]);

  if (!selected || locked) return null;
  const pixel = 1 / Math.max(0.001, viewportScale);
  return (
    <Transformer
      anchorFill={readCanvasControlColor('text-primary')}
      anchorSize={11 * pixel}
      anchorStrokeWidth={1.5 * pixel}
      anchorCornerRadius={2 * pixel}
      anchorStroke={readCanvasControlColor('action-primary')}
      borderStroke={readCanvasControlColor('action-primary')}
      borderStrokeWidth={1.5 * pixel}
      boundBoxFunc={(oldBox, newBox) =>
        isTransformerBoxAllowed(oldBox, newBox, scale, scaleY)
          ? newBox
          : oldBox
      }
      enabledAnchors={[
        'top-left',
        'top-right',
        'bottom-left',
        'bottom-right',
      ]}
      flipEnabled={false}
      ignoreStroke
      keepRatio
      name="layer-transformer"
      ref={attachTransformer}
      rotateAnchorOffset={22 * pixel}
      rotateEnabled
    />
  );
}
