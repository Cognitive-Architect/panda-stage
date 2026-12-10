import { Circle, Group, Line, Shape } from 'react-konva';
import type { CubicBezier2D, Point } from '../../../domain';
import { readCanvasControlColor } from './canvasControlColors';

export interface StaticArrayHandle {
  readonly id: string;
  readonly point: Point;
  move(point: Point): void;
}

export interface StaticArrayStageDraft {
  readonly projectInstanceId: number | null;
  readonly revision: number;
  readonly shotId: string;
  readonly layerId: string;
  readonly handles: readonly StaticArrayHandle[];
  readonly samples: readonly Point[];
  readonly guides?: readonly (readonly [Point, Point])[];
  readonly curve?: CubicBezier2D;
  readonly circle?: { readonly center: Point; readonly radius: number };
}

export function StaticArrayStageOverlay({ draft, scale }: {
  draft: StaticArrayStageDraft;
  scale: number;
}): React.JSX.Element {
  const unit = 1 / Math.max(0.05, scale);
  const accent = readCanvasControlColor('action-primary');
  const handleFill = readCanvasControlColor('selected-surface');
  return <Group name="static-array-overlay">
    {draft.guides?.map(([a, b], index) => (
      <Line key={index} points={[a.x, a.y, b.x, b.y]} stroke={accent} strokeWidth={unit} listening={false} />
    ))}
    {draft.curve && <Shape sceneFunc={(context, shape) => {
      const { p0, p1, p2, p3 } = draft.curve!;
      context.beginPath();
      context.moveTo(p0.x, p0.y);
      context.bezierCurveTo(p1.x, p1.y, p2.x, p2.y, p3.x, p3.y);
      context.strokeShape(shape);
    }} stroke={accent} strokeWidth={2 * unit} listening={false} />}
    {draft.circle && <Circle x={draft.circle.center.x} y={draft.circle.center.y} radius={draft.circle.radius}
      stroke={accent} strokeWidth={unit} listening={false} />}
    {draft.samples.map(({ x, y }, index) => (
      <Circle key={index} x={x} y={y} radius={3 * unit} fill={accent} listening={false} />
    ))}
    {draft.handles.map(({ id, point, move }) => (
      <Circle key={id} name={`static-array-${id}`} x={point.x} y={point.y} radius={6 * unit}
        stroke={accent} strokeWidth={2 * unit} hitStrokeWidth={10 * unit} fill={handleFill} draggable
        onDragMove={(event) => { event.cancelBubble = true; move(event.target.position()); }} />
    ))}
  </Group>;
}
