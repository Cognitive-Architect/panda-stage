import type { Point } from './geometry';
import type {
  Layer,
  MoveEvent,
  ShakeEvent,
  TimelineEvent,
} from './models';

/** The runtime-only position values resolved for one layer at one time. */
export interface EvaluatedLayerMotion {
  /** The authored/main route before any temporary Shake contribution. */
  readonly mainPosition: Point;
  /** The sum of all active temporary Shake contributions. */
  readonly shakeOffset: Point;
  /** The position sent to display consumers. */
  readonly displayPosition: Point;
}

/** Formal per-Layer event order used by Move accumulation. */
export function compareTimelineEventOrder(
  left: Pick<TimelineEvent, 'startMs' | 'id'>,
  right: Pick<TimelineEvent, 'startMs' | 'id'>,
): number {
  return left.startMs - right.startMs || left.id.localeCompare(right.id);
}

/**
 * Shake contributions are summed in a payload-defined order rather than by
 * event id. This keeps floating-point accumulation stable when persisted
 * event ids or the input array order changes.
 */
export function compareShakeEventOrder(left: ShakeEvent, right: ShakeEvent): number {
  return (
    left.startMs - right.startMs ||
    left.endMs - right.endMs ||
    left.frequencyHz - right.frequencyHz ||
    left.amplitudeX - right.amplitudeX ||
    left.amplitudeY - right.amplitudeY
  );
}

const NO_EVENTS: readonly never[] = [];

function interpolate(from: number, to: number, progress: number): number {
  return from + (to - from) * progress;
}

function ease(progress: number, easing: MoveEvent['easing']): number {
  if (easing === 'linear') {
    return progress;
  }
  return progress < 0.5
    ? 2 * progress * progress
    : 1 - Math.pow(-2 * progress + 2, 2) / 2;
}

/** `moveEvents` must already follow `compareTimelineEventOrder`. */
function applyMoveAtTime(
  basePosition: Point,
  moveEvents: readonly MoveEvent[],
  timeMs: number,
): Point {
  // Every started Move fully replaces Position. Only the last started
  // event in formal (start, id) order can contribute, including overlap.
  let low = 0;
  let high = moveEvents.length;
  while (low < high) {
    const mid = low + Math.floor((high - low) / 2);
    if (timeMs < moveEvents[mid]!.startMs) high = mid;
    else low = mid + 1;
  }
  const event = moveEvents[low - 1];
  if (!event) return { ...basePosition };
  const span = Math.max(1, event.endMs - event.startMs);
  const rawProgress = timeMs > event.endMs ? 1 : (timeMs - event.startMs) / span;
  const progress = ease(rawProgress, event.easing);
  return {
    x: interpolate(event.from.x, event.to.x, progress),
    y: interpolate(event.from.y, event.to.y, progress),
  };
}

/** `shakeEvents` must already follow `compareShakeEventOrder`. */
function applyShakeAtTime(
  shakeEvents: readonly ShakeEvent[],
  timeMs: number,
): Point {
  const shakeOffset = { x: 0, y: 0 };

  for (const event of shakeEvents) {
    if (timeMs < event.startMs) break;
    if (timeMs > event.endMs) continue;
    const seconds = (timeMs - event.startMs) / 1_000;
    const wave = Math.sin(2 * Math.PI * event.frequencyHz * seconds);
    shakeOffset.x += event.amplitudeX * wave;
    shakeOffset.y += event.amplitudeY * wave;
  }

  return shakeOffset;
}

/**
 * Resolve Position + Shake from already grouped, already ordered event lists.
 *
 * This is the steady-state seam used by PreparedShot: callers group/sort once
 * per Snapshot instead of per rendered frame. The result is runtime-only and
 * never written back into the Project.
 */
export function evaluateLayerMotionFromEvents(
  basePosition: Point,
  moveEvents: readonly MoveEvent[],
  shakeEvents: readonly ShakeEvent[],
  timeMs: number,
): EvaluatedLayerMotion {
  const mainPosition = applyMoveAtTime(
    basePosition,
    moveEvents.length > 0 ? moveEvents : NO_EVENTS,
    timeMs,
  );
  const shakeOffset = applyShakeAtTime(
    shakeEvents.length > 0 ? shakeEvents : NO_EVENTS,
    timeMs,
  );
  return {
    mainPosition,
    shakeOffset,
    displayPosition: {
      x: mainPosition.x + shakeOffset.x,
      y: mainPosition.y + shakeOffset.y,
    },
  };
}

/**
 * Resolve Position + Shake once for one layer. The result is runtime-only:
 * it is never written into the Project or treated as an authored key.
 *
 * `timeMs` is expected to be the already-clamped time supplied by the formal
 * Shot evaluator. Move events keep their existing start/id ordering, while
 * Shake is evaluated independently and added only after main Position is
 * complete.
 *
 * This convenience entry filters and orders an arbitrary event list; the Shot
 * hot path consumes `evaluateLayerMotionFromEvents` with prepared lists.
 */
export function evaluateLayerMotionAtTime(
  layer: Pick<Layer, 'id' | 'x' | 'y'>,
  events: readonly TimelineEvent[],
  timeMs: number,
): EvaluatedLayerMotion {
  const moveEvents = events
    .filter((event): event is MoveEvent => event.layerId === layer.id && event.type === 'move')
    .sort(compareTimelineEventOrder);
  const shakeEvents = events
    .filter((event): event is ShakeEvent => event.layerId === layer.id && event.type === 'shake')
    .sort(compareShakeEventOrder);
  return evaluateLayerMotionFromEvents(
    { x: layer.x, y: layer.y },
    moveEvents,
    shakeEvents,
    timeMs,
  );
}
