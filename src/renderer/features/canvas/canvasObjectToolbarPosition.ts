import type { Point, Size, VisualLocalRect } from '../../../domain';
import type { CanvasSelectionGeometry } from './useCanvasSelectionGeometry';

const inset = 6;
const height = 34;

export function placeCanvasObjectToolbar(
  viewport: Size,
  width: number,
  { bounds, rotationHandle }: CanvasSelectionGeometry,
  controls: readonly VisualLocalRect[],
): Point | null {
  const lastX = viewport.width - width - inset;
  const lastY = viewport.height - height - inset;
  if (lastX < inset || lastY < inset) return null;

  const clamp = (value: number, max: number) => Math.max(inset, Math.min(value, max));
  const centerX = clamp(bounds.x + (bounds.width - width) / 2, lastX);
  const upper = Math.min(bounds.y, rotationHandle ? rotationHandle.y - 8 : bounds.y);
  const bottom = bounds.y + bounds.height;
  const lower = Math.max(bottom, rotationHandle ? rotationHandle.y + 8 : bottom);
  const above = upper - height - inset;
  const below = lower + inset;
  const preferredY = clamp(above >= inset ? above : below, lastY);
  const free = (x: number, y: number) => controls.every(rect =>
    x + width + inset <= rect.x || x >= rect.x + rect.width + inset ||
    y + height + inset <= rect.y || y >= rect.y + rect.height + inset);

  if (free(centerX, preferredY)) return { x: centerX, y: preferredY };

  const xs = [centerX, inset, lastX, ...controls.flatMap(rect =>
    [rect.x - width - inset, rect.x + rect.width + inset]).map(x => clamp(x, lastX))];
  const ys = [preferredY, clamp(above, lastY), clamp(below, lastY), inset, lastY,
    ...controls.flatMap(rect => [rect.y - height - inset, rect.y + rect.height + inset]).map(y => clamp(y, lastY))];
  const nearest = (rows: number[]): Point | null => {
    let result: Point | null = null;
    let distance = Infinity;
    for (const y of rows) {
      for (const x of xs) {
        const next = Math.hypot(x - centerX, y - preferredY);
        if (next >= distance || !free(x, y)) continue;
        distance = next;
        result = { x, y };
      }
    }
    return result;
  };
  const besideObject = ys.filter(y => y <= above || y >= below);
  return nearest(besideObject) ?? nearest(ys);
}
