import type { FlaShapeTweenHintLocation } from '../../../domain';
import { layerStore } from '../../stores/layerStore';
import type { FlaShapeTweenHintSide } from './flaShapeTweenHintAuthoring';

/**
 * Direct Shape Tween hint marker drag ownership (#1506 F4, reusing the #1479
 * Pin Warp gesture experience).
 *
 * A marker drag pins the tween, endpoint pose, stable node identity, authored
 * frame, internal Graphic time and a per-gesture id at `dragStart`. Only that
 * still-current gesture may commit on pointer-up: a `pointercancel` /
 * `touchcancel`, leaving the endpoint/frame or switching the tween restores the
 * original marker and a late `dragEnd` writes nothing. The actual formal write
 * still goes through the one existing Layer store/History path.
 */

export interface FlaShapeTweenHintDragSource {
  readonly targetKey: string;
  readonly layerId: string;
  readonly tweenId: string;
  readonly pose: FlaShapeTweenHintSide;
  readonly frameOrdinal: number;
  readonly internalTimeMs: number;
  readonly nodePathKey: string;
}

export interface FlaShapeTweenHintDragSession {
  /** Monotonic per gesture, so a late end from an older gesture cannot match. */
  readonly gestureId: number;
  readonly hintId: string;
  readonly pose: FlaShapeTweenHintSide;
  readonly targetKey: string;
  readonly layerId: string;
  readonly tweenId: string;
  readonly frameOrdinal: number;
  readonly internalTimeMs: number;
  readonly nodePathKey: string;
}

/**
 * Stable identity of the hint-authoring candidate the marker belongs to. The
 * projection captures it at drag start and compares it on drag end; the Canvas
 * also re-derives it at commit time so a switch in either place is rejected.
 */
export function flaShapeTweenHintGestureIdentity(
  source: Omit<FlaShapeTweenHintDragSource, 'pose'> | null | undefined,
): string | null {
  if (!source) return null;
  return JSON.stringify([
    source.targetKey,
    source.layerId,
    source.tweenId,
    source.frameOrdinal,
    source.internalTimeMs,
    source.nodePathKey,
  ]);
}

export function createFlaShapeTweenHintDragSession(input: {
  readonly gestureId: number;
  readonly source: FlaShapeTweenHintDragSource;
  readonly hintId: string;
}): FlaShapeTweenHintDragSession | null {
  const { gestureId, source, hintId } = input;
  if (!Number.isSafeInteger(gestureId) || gestureId <= 0 || !hintId) return null;
  return {
    gestureId,
    hintId,
    pose: source.pose,
    targetKey: source.targetKey,
    layerId: source.layerId,
    tweenId: source.tweenId,
    frameOrdinal: source.frameOrdinal,
    internalTimeMs: source.internalTimeMs,
    nodePathKey: source.nodePathKey,
  };
}

export function isFlaShapeTweenHintDragSessionCurrent(
  session: FlaShapeTweenHintDragSession | null,
  source: FlaShapeTweenHintDragSource | null,
): boolean {
  if (!session || !source) return false;
  return (
    session.pose === source.pose &&
    session.targetKey === source.targetKey &&
    session.layerId === source.layerId &&
    session.tweenId === source.tweenId &&
    session.frameOrdinal === source.frameOrdinal &&
    session.internalTimeMs === source.internalTimeMs &&
    session.nodePathKey === source.nodePathKey
  );
}

export type FlaShapeTweenHintDragCommitOutcome =
  | { readonly status: 'committed' }
  | { readonly status: 'stale' }
  | { readonly status: 'failed'; readonly error: unknown };

/**
 * The one formal write for an owned hint drag gesture. A stale session (frame /
 * endpoint / tween / internal-time switch or a late end after cancel) writes
 * nothing; an invalid pair keeps the previously valid track because the Layer
 * service rejects before touching the Project.
 */
export function commitFlaShapeTweenHintDrag(input: {
  readonly session: FlaShapeTweenHintDragSession | null;
  readonly source: FlaShapeTweenHintDragSource | null;
  readonly hintId: string;
  readonly pose: FlaShapeTweenHintSide;
  readonly location: FlaShapeTweenHintLocation;
  readonly gestureId?: number;
}): FlaShapeTweenHintDragCommitOutcome {
  const { session, source, hintId, pose, location, gestureId } = input;
  if (!session || !isFlaShapeTweenHintDragSessionCurrent(session, source)) {
    return { status: 'stale' };
  }
  if (
    session.hintId !== hintId ||
    session.pose !== pose ||
    (gestureId !== undefined && session.gestureId !== gestureId)
  ) {
    return { status: 'stale' };
  }
  try {
    layerStore.updateFlaGraphicShapeTweenHint({
      layerId: session.layerId,
      tweenId: session.tweenId,
      hintId: session.hintId,
      ...(session.pose === 'from' ? { from: location } : { to: location }),
    });
    return { status: 'committed' };
  } catch (error) {
    return { status: 'failed', error };
  }
}
