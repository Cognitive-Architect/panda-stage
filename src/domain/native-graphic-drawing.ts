import type { FlaEditableShapeRegion, FlaVectorContour } from './fla-shape-vector';
import type { NativeGraphicDrawing, NativeGraphicGeometry, NativeGraphicPaintEdit } from './models/nativeGraphicDrawing';

export function editNativeGraphicRegion(authored: FlaEditableShapeRegion, drawing: NativeGraphicDrawing,
  edits: readonly NativeGraphicPaintEdit[]): FlaEditableShapeRegion {
  const contours = nativeGraphicContours(drawing.geometry);
  if (authored.contours.length !== contours.length) throw new Error('请保持所选样式区的原轮廓数量。');
  const fill = !edits.includes('fill') ? authored.fill : drawing.fill === null ? { ...authored.fill, opacity: 0 } : {
    kind: 'solid' as const, color: drawing.fill, opacity: authored.fill.opacity || drawing.opacity, fillRule: authored.fill.fillRule,
  };
  const strokes = authored.strokes.map(stroke => {
    const index = authored.contours.findIndex(contour => JSON.stringify(contour.commands) === JSON.stringify(stroke.commands));
    return { ...stroke, ...contours[index],
      ...(drawing.stroke && edits.includes('stroke-color') ? { color: drawing.stroke.color } : {}),
      ...(drawing.stroke && edits.includes('stroke-width') ? { lineWidth: drawing.stroke.width } : {}) };
  });
  if (edits.includes('stroke-enabled')) {
    if (!drawing.stroke) return { ...authored, contours, fill, strokes: [] };
    if (!strokes.length) {
      const { color, width } = drawing.stroke;
      for (const contour of contours) strokes.push({ ...contour, color, lineWidth: width, opacity: drawing.opacity,
        lineCap: 'round', lineJoin: 'round', miterLimit: 4 });
    }
  }
  return { ...authored, contours, fill, strokes };
}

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
