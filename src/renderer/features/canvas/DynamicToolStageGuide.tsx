import { Circle, Ellipse, Group, Line } from 'react-konva';
import type { Point } from '../../../domain';
import { readCanvasControlColor } from './canvasControlColors';

export interface DynamicToolGuide {
  readonly shape: 'circle' | 'ellipse';
  readonly center: Point;
  readonly radiusX: number;
  readonly radiusY: number;
  readonly paths?: readonly (readonly Point[])[];
  readonly move: (handle: 'center' | 'radius-x' | 'radius-y', point: Point) => void;
}

/** Transient guide, drawn using the same Stage coordinate system as the controls. */
export function DynamicToolStageGuide({ guide, scale }: { guide: DynamicToolGuide; scale: number }) {
  const unit = 1 / Math.max(0.05, scale);
  const accent = readCanvasControlColor('action-primary');
  const handleFill = readCanvasControlColor('selected-surface');
  const { center, radiusX, radiusY } = guide;
  const handles = [
    { name: 'center', point: center },
    { name: 'radius-x', point: { x: center.x + radiusX, y: center.y } },
    ...(guide.shape === 'ellipse' ? [{ name: 'radius-y' as const, point: { x: center.x, y: center.y + radiusY } }] : []),
  ] as const;
  return <Group name="dynamic-tool-guide">
    <Ellipse x={center.x} y={center.y} radiusX={radiusX} radiusY={radiusY}
      stroke={accent} strokeWidth={unit} dash={[5 * unit, 4 * unit]} listening={false} />
    {guide.paths?.map((points, index) => <Line key={index} points={points.flatMap(({ x, y }) => [x, y])}
      stroke={accent} strokeWidth={unit} opacity={0.65} listening={false} />)}
    {handles.map(({ name, point }) =>
      <Group key={name}>
        {name !== 'center' && <Line points={[center.x, center.y, point.x, point.y]} stroke={accent}
          strokeWidth={unit} listening={false} />}
        <Circle name={'dynamic-tool-' + name} x={point.x} y={point.y} radius={5 * unit}
          stroke={accent} strokeWidth={2 * unit} fill={handleFill} hitStrokeWidth={10 * unit} draggable
          onMouseDown={(event) => { event.cancelBubble = true; }}
          onDragMove={(event) => {
            event.cancelBubble = true;
            guide.move(name, event.target.position());
          }}
          onDragEnd={(event) => {
            event.cancelBubble = true;
            guide.move(name, event.target.position());
          }} />
      </Group>)}
  </Group>;
}
