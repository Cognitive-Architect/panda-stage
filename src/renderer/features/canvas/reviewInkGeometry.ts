import type { ReviewMark } from '../../../domain/models/reviewMark';

type Point = ReviewMark['points'][number];
export function reviewPoint(event: { clientX: number; clientY: number },
  rect: Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>, stage: { width: number; height: number }): Point {
  const map = (value: number, size: number, extent: number) =>
    Math.max(0, Math.min(extent, Math.round(value * extent / Math.max(1, size))));
  return { x: map(event.clientX - rect.left, rect.width, stage.width), y: map(event.clientY - rect.top, rect.height, stage.height) };
}

export function visibleAt(mark: Pick<ReviewMark, 'timeMs' | 'range' | 'camera'>, timeMs: number, camera: boolean) {
  return Boolean(mark.camera) === camera && (mark.range
    ? mark.range.startMs <= timeMs && timeMs < mark.range.endMs : mark.timeMs === timeMs);
}

export function reviewPath(tool: ReviewMark['tool'], points: readonly Point[], scale: number) {
  if (points.length < 2) return '';
  const a = points[0]!, b = points.at(-1)!;
  const dx = b.x - a.x, dy = b.y - a.y;
  if (tool === 'freehand') return points.map((p, i) => `${i ? 'L' : 'M'} ${p.x} ${p.y}`).join(' ');
  if (tool === 'arrow') {
    const size = Math.min(11 / scale, Math.hypot(dx, dy) / 2);
    const wing = (radians: number) => {
      const angle = Math.atan2(dy, dx) + radians;
      return `${b.x - Math.cos(angle) * size} ${b.y - Math.sin(angle) * size}`;
    };
    return `M ${a.x} ${a.y} L ${b.x} ${b.y} M ${wing(0.5)} L ${b.x} ${b.y} L ${wing(-0.5)}`;
  }
  const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y), w = Math.abs(dx), h = Math.abs(dy);
  if (tool === 'box') return `M ${x} ${y} h ${w} v ${h} h ${-w} Z`;
  const arc = `A ${w / 2} ${h / 2} 0 1 0`;
  return `M ${x} ${y + h / 2} ${arc} ${x + w} ${y + h / 2} ${arc} ${x} ${y + h / 2} Z`;
}
