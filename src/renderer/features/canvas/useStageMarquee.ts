import { useLayoutEffect, useRef, type PointerEvent as ReactPointerEvent } from 'react';
import { transformRectToWorldBounds } from '../../../domain/layout/excalidrawBoundsMath';
import { resolveCharacterActionRenderTransform } from '../../../domain/selectors/visualParts';
import type { EditorStageRenderLayer } from '../../../domain/selectors/stageRenderModel';
import { computeMarqueeIntersectingLayerIds, type StageSelectionRect } from '../../../domain/services/SemanticSelectionService';
import { stagePickMatrix } from './visibleStagePick';

type Mode = 'replace' | 'add' | 'toggle';
type Point = { x: number; y: number };

export function marqueeHits(layers: readonly EditorStageRenderLayer[], view: Parameters<typeof stagePickMatrix>[1],
  rect: StageSelectionRect) {
  return computeMarqueeIntersectingLayerIds(layers.flatMap(item => {
    if (item.render.isBackground || !item.render.visible || item.render.opacity <= 0) return [];
    const pose = item.evaluated.characterAction?.placement
      ? { ...item, evaluated: { ...item.evaluated, ...resolveCharacterActionRenderTransform(item.evaluated) } }
      : item;
    const matrix = stagePickMatrix(pose, view);
    const bounds = matrix && transformRectToWorldBounds(item.visual.combinedLocalBounds, matrix);
    if (!bounds) return [];
    // Retain a small target around control pivots, in displayed stage units.
    const width = Math.max(24, bounds.width), height = Math.max(24, bounds.height);
    return [{ layerId: item.layer.id, visible: true, isBackground: false, bounds: {
      x: bounds.centerX - width / 2, y: bounds.centerY - height / 2, width, height,
    } }];
  }), rect);
}

// A drag updates only the DOM outline, never the stage tree. Resolve the
// projected candidates once at release, and discard abandoned gestures.
export function useStageMarquee(context: string, width: number, height: number) {
  const outline = useRef<HTMLDivElement>(null);
  const stop = useRef<(() => void) | null>(null);
  useLayoutEffect(() => () => stop.current?.(), [context, width, height]);
  const begin = (event: ReactPointerEvent<HTMLDivElement>, isBlank: (point: Point) => boolean,
    finish: (rect: StageSelectionRect | null, mode: Mode) => void) => {
    if (event.button !== 0 || event.pointerType !== 'mouse' || stop.current || !outline.current) return;
    const node = event.currentTarget, box = node.getBoundingClientRect(), id = event.pointerId;
    if (!box.width || !box.height) return;
    const point = (e: Pick<PointerEvent, 'clientX' | 'clientY'>) => ({
      x: (e.clientX - box.left) * width / box.width, y: (e.clientY - box.top) * height / box.height,
    });
    const start = point(event);
    if (!isBlank(start)) return;
    try { node.setPointerCapture(id); } catch { return; }
    event.preventDefault();
    event.stopPropagation();
    node.focus({ preventScroll: true });
    const mode = event.ctrlKey || event.metaKey ? 'toggle' : event.shiftKey ? 'add' : 'replace';
    const border = outline.current;
    const update = (e: PointerEvent) => {
      if (e.pointerId !== id) return;
      const current = node.getBoundingClientRect();
      if (current.left !== box.left || current.top !== box.top || current.width !== box.width || current.height !== box.height) {
        cancel();
        return;
      }
      const end = point(e);
      const rect = { x: Math.min(start.x, end.x), y: Math.min(start.y, end.y),
        width: Math.abs(end.x - start.x), height: Math.abs(end.y - start.y) };
      const click = rect.width < 4 && rect.height < 4;
      if (e.type === 'pointerup') {
        cancel();
        finish(click ? null : rect, mode);
        return;
      }
      border.hidden = click;
      Object.assign(border.style, { left: rect.x + 'px', top: rect.y + 'px',
        width: rect.width + 'px', height: rect.height + 'px' });
    };
    const interrupt = (e: PointerEvent) => { if (e.pointerId === id) cancel(); };
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') cancel(); };
    const cancel = () => {
      stop.current = null;
      border.hidden = true;
      node.removeEventListener('pointermove', update);
      node.removeEventListener('pointerup', update);
      node.removeEventListener('pointercancel', interrupt);
      node.removeEventListener('lostpointercapture', interrupt);
      window.removeEventListener('blur', cancel);
      window.removeEventListener('keydown', escape, true);
      document.removeEventListener('visibilitychange', cancel);
      if (node.hasPointerCapture(id)) node.releasePointerCapture(id);
    };
    stop.current = cancel;
    node.addEventListener('pointermove', update);
    node.addEventListener('pointerup', update);
    node.addEventListener('pointercancel', interrupt);
    node.addEventListener('lostpointercapture', interrupt);
    window.addEventListener('blur', cancel);
    window.addEventListener('keydown', escape, true);
    document.addEventListener('visibilitychange', cancel);
  };
  return { outline, begin };
}
