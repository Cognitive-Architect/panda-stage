import { useEffect } from 'react';
import type Konva from 'konva';
import type { Layer, Shot, ViewportTransform } from '../../../domain';
import type { EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { CanvasObjectToolbar } from './CanvasObjectToolbar';
import { useCanvasSelectionGeometry } from './useCanvasSelectionGeometry';

export interface CanvasSelectionGeometryOverlayProps {
  target: string | null;
  nodeRef: React.RefObject<Konva.Group | null> | null;
  transform: ViewportTransform;
  context: string;
  showObjectToolbar: boolean;
  fixedControls: readonly { x: number; y: number; width: number; height: number }[];
  snapshot: EditorProjectSnapshot | null;
  projectInstanceId: number | null;
  shot: Shot | null;
  layer: Layer | null;
  currentTimeMs: number;
  onManipulatingChange?: (manipulating: boolean) => void;
}

/**
 * Isolated selection-geometry and object-toolbar overlay. Owns
 * `useCanvasSelectionGeometry` so pointer `dragmove` / `transform` events on a
 * Konva node never force the 4,500-line `CanvasStage` to re-render.
 */
export function CanvasSelectionGeometryOverlay({
  target,
  nodeRef,
  transform,
  context,
  showObjectToolbar,
  fixedControls,
  snapshot,
  projectInstanceId,
  shot,
  layer,
  currentTimeMs,
  onManipulatingChange,
}: CanvasSelectionGeometryOverlayProps): React.JSX.Element | null {
  const selectionGeometry = useCanvasSelectionGeometry(target, nodeRef, transform, context);
  const manipulating = Boolean(selectionGeometry?.manipulating);

  useEffect(() => {
    onManipulatingChange?.(manipulating);
  }, [manipulating, onManipulatingChange]);

  useEffect(() => () => onManipulatingChange?.(false), [onManipulatingChange]);

  if (!selectionGeometry || selectionGeometry.manipulating) {
    return null;
  }

  return (
    <>
      <div
        hidden
        data-testid="canvas-selection-geometry"
        data-layer-id={selectionGeometry.target}
        data-bounds={JSON.stringify(selectionGeometry.bounds)}
        data-rotation-handle={JSON.stringify(selectionGeometry.rotationHandle)}
      />
      {showObjectToolbar && snapshot && shot && layer ? (
        <CanvasObjectToolbar
          key={JSON.stringify([projectInstanceId, shot.id, selectionGeometry.target])}
          geometry={selectionGeometry}
          viewport={transform.container}
          fixedControls={fixedControls}
          snapshot={snapshot}
          instanceId={projectInstanceId}
          shot={shot}
          layer={layer}
          currentTimeMs={currentTimeMs}
        />
      ) : null}
    </>
  );
}
