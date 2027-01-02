import { useLayoutEffect, useRef, useState } from 'react';
import type Konva from 'konva';
import { stageToScreen, type ViewportTransform } from '../../../domain';

export interface CanvasSelectionGeometry {
  target: string;
  bounds: { x: number; y: number; width: number; height: number };
  manipulating: boolean;
  rotationHandle?: { x: number; y: number };
}

export function useCanvasSelectionGeometry(
  target: string | null,
  nodeRef: React.RefObject<Konva.Group | null> | null,
  transform: ViewportTransform,
  context: string,
): CanvasSelectionGeometry | null {
  const [geometry, setGeometry] = useState<CanvasSelectionGeometry | null>(null);
  const manipulating = useRef<Konva.Group | null>(null);
  const owner = useRef<{ node: Konva.Group; target: string; context: string } | null>(null);
  const latestMeasure = useRef<(() => void) | null>(null);

  const measure = () => {
    const node = nodeRef?.current;
    const stage = node?.getStage();
    if (!target || !node || !stage || !node.isVisible() || transform.scale <= 0) {
      manipulating.current = null;
      setGeometry(null);
      return;
    }
    const active = node.isDragging() || manipulating.current === node;
    if (active) {
      // While actively dragging/transforming, the selection overlay hides itself;
      // avoid per-pixel React re-renders and re-measure accurately on gesture end.
      setGeometry((previous) =>
        previous?.target === target && previous.manipulating
          ? previous
          : {
              target,
              bounds: previous?.bounds ?? { x: 0, y: 0, width: 0, height: 0 },
              manipulating: true,
              rotationHandle: previous?.rotationHandle,
            },
      );
      return;
    }
    const rect = node.getClientRect({ relativeTo: stage, skipStroke: true, skipShadow: true });
    const transformer = stage.findOne<Konva.Transformer>('.layer-transformer');
    const rotationNode = transformer?.nodes().includes(node)
      ? transformer.findOne('.rotater') : stage.findOne('.parent-layer-rotate');
    const rotationHandle = rotationNode ? stageToScreen(rotationNode.getAbsolutePosition(stage), transform) : undefined;
    const origin = stageToScreen(rect, transform);
    const bounds = { ...origin, width: rect.width * transform.scale, height: rect.height * transform.scale };
    setGeometry(previous => previous?.target === target && previous.manipulating === false &&
      previous.bounds.x === bounds.x && previous.bounds.y === bounds.y &&
      previous.bounds.width === bounds.width && previous.bounds.height === bounds.height &&
      previous.rotationHandle?.x === rotationHandle?.x && previous.rotationHandle?.y === rotationHandle?.y
      ? previous : { target, bounds, manipulating: false, rotationHandle });
  };

  // Geometry can change on any commit. The gesture listeners follow the
  // actual node and editing context, so coordinate updates leave gestures intact.
  useLayoutEffect(() => {
    latestMeasure.current = measure;
    const node = nodeRef?.current;
    const current = owner.current;
    if (!target && !current) {
      setGeometry((previous) => (previous === null ? previous : null));
      return;
    }
    if (!target || !node || !node.getStage() || !node.isVisible() ||
      current?.node !== node || current.target !== target || current.context !== context) {
      current?.node.off('.selectionGeometry');
      owner.current = null;
      manipulating.current = null;
      if (target && node?.getStage() && node.isVisible()) {
        const update = () => latestMeasure.current?.();
        const start = () => { manipulating.current = node; update(); };
        const end = () => { manipulating.current = null; update(); };
        node.on('dragstart.selectionGeometry transformstart.selectionGeometry canvasgesturestart.selectionGeometry', start);
        node.on('dragmove.selectionGeometry transform.selectionGeometry canvasgesturemove.selectionGeometry', update);
        node.on('dragend.selectionGeometry transformend.selectionGeometry canvasgestureend.selectionGeometry', end);
        owner.current = { node, target, context };
      }
    }
    measure();
  });

  useLayoutEffect(() => () => {
    owner.current?.node.off('.selectionGeometry');
    owner.current = null;
    manipulating.current = null;
    latestMeasure.current = null;
  }, []);

  return geometry?.target === target ? geometry : null;
}
