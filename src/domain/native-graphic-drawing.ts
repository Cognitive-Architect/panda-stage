import type { FlaVectorContour } from './fla-shape-vector';
import type { NativeGraphicGeometry } from './models/nativeGraphicDrawing';

export function nativeGraphicContours(shape: NativeGraphicGeometry): FlaVectorContour[] {
  if (shape.kind === 'pen') return shape.contours;
  const { x, y, width, height } = shape;
  if (shape.kind === 'rectangle') return [{ closed: true, commands: [
    { type: 'M', x, y }, { type: 'L', x: x + width, y },
    { type: 'L', x: x + width, y: y + height }, { type: 'L', x, y: y + height }, { type: 'Z' },
  ] }];
  const rx = width / 2, ry = height / 2, cx = x + rx, cy = y + ry;
  const k = 0.5522847498307936, dx = rx * k, dy = ry * k;
  return [{ closed: true, commands: [
    { type: 'M', x: cx + rx, y: cy },
    { type: 'C', c1x: cx + rx, c1y: cy + dy, c2x: cx + dx, c2y: cy + ry, x: cx, y: cy + ry },
    { type: 'C', c1x: cx - dx, c1y: cy + ry, c2x: cx - rx, c2y: cy + dy, x: cx - rx, y: cy },
    { type: 'C', c1x: cx - rx, c1y: cy - dy, c2x: cx - dx, c2y: cy - ry, x: cx, y: cy - ry },
    { type: 'C', c1x: cx + dx, c1y: cy - ry, c2x: cx + rx, c2y: cy - dy, x: cx + rx, y: cy },
    { type: 'Z' },
  ] }];
}
