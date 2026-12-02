import type { Shot } from '../../../domain';
import type { LiveShotSessionSource } from './shotObjectEditing';

export const SHOT_DRAG_TYPE = 'application/x-panda-stage-shot';

export type ShotDropEdge = 'before' | 'after';

/**
 * Local drag gesture session owned by ShotManager. Captures the source Shot ID,
 * project instance, and the live Shot ID order at drag start so unrelated
 * revisions (e.g. autosave or property edits) remain allowed while order
 * mutations, project switches, or reopens invalidate the gesture.
 */
export interface ShotDragSession {
  readonly sourceId: string;
  readonly projectInstanceId: number;
  readonly initialShotOrder: readonly string[];
}

export interface ShotDragPreview {
  readonly sourceId: string;
  readonly targetId: string | null;
  readonly edge: ShotDropEdge | null;
}

export interface ShotReorderPlan {
  readonly sourceId: string;
  readonly targetId: string;
  readonly edge: ShotDropEdge;
  readonly sourceIndex: number;
  readonly targetIndex: number;
  readonly destinationIndex: number;
  readonly isNoOp: boolean;
}

export interface ShotListRowBounds {
  readonly id: string;
  readonly top: number;
  readonly bottom: number;
}

export interface ShotListDropHit {
  readonly targetId: string;
  readonly edge: ShotDropEdge;
}

/**
 * Computes the final post-removal insertion index expected by `ShotService.move`
 * (`shots.splice(sourceIndex, 1); shots.splice(destinationIndex, 0, shot)`).
 *
 * - source === target: net-zero (`sourceIndex`)
 * - source < target: `before` -> `targetIndex - 1`, `after` -> `targetIndex`
 * - source > target: `before` -> `targetIndex`, `after` -> `targetIndex + 1`
 */
export function computeShotReorderDestinationIndex(
  sourceIndex: number,
  targetIndex: number,
  edge: ShotDropEdge,
): number {
  if (sourceIndex === targetIndex) return sourceIndex;
  if (sourceIndex < targetIndex) {
    return edge === 'before' ? targetIndex - 1 : targetIndex;
  }
  return edge === 'before' ? targetIndex : targetIndex + 1;
}

/** Resolves whether a pointer Y coordinate falls in the upper or lower half of a row. */
export function resolveShotDropEdge(
  clientY: number,
  rect: { readonly top: number; readonly height: number },
): ShotDropEdge {
  const midpoint = rect.top + rect.height / 2;
  return clientY < midpoint ? 'before' : 'after';
}

/**
 * Resolves a vertical pointer coordinate against the ordered visible rows of
 * the Shot list. Covers row interiors (by midpoint), inter-row gaps (where the
 * 2px insertion line renders), and the small top/bottom edge bands of the first
 * and last rows. Returns `null` outside droppable bounds so preview and drop
 * never diverge.
 */
export function resolveShotListDropTarget(
  clientY: number,
  rows: readonly ShotListRowBounds[],
  edgeTolerancePx = 6,
): ShotListDropHit | null {
  if (rows.length === 0 || !Number.isFinite(clientY)) return null;
  const first = rows[0]!;
  if (clientY < first.top) {
    return clientY >= first.top - edgeTolerancePx
      ? { targetId: first.id, edge: 'before' }
      : null;
  }
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    if (clientY <= row.bottom) {
      return {
        targetId: row.id,
        edge: resolveShotDropEdge(clientY, {
          top: row.top,
          height: row.bottom - row.top,
        }),
      };
    }
    const next = rows[index + 1];
    if (next && clientY < next.top) {
      const gapMidpoint = (row.bottom + next.top) / 2;
      return clientY < gapMidpoint
        ? { targetId: row.id, edge: 'after' }
        : { targetId: next.id, edge: 'before' };
    }
  }
  const last = rows[rows.length - 1]!;
  if (clientY <= last.bottom + edgeTolerancePx) {
    return { targetId: last.id, edge: 'after' };
  }
  return null;
}

export function sameShotOrder(
  expected: readonly string[],
  actual: readonly string[],
): boolean {
  if (expected.length !== actual.length) return false;
  for (let index = 0; index < expected.length; index += 1) {
    if (expected[index] !== actual[index]) return false;
  }
  return true;
}

/**
 * Resolves a reorder plan against the live Shot list by ID rather than stale
 * row indices. Returns `null` if either the source or target Shot no longer exists.
 */
export function resolveShotReorderPlan(
  shots: readonly Pick<Shot, 'id'>[],
  sourceId: string,
  targetId: string,
  edge: ShotDropEdge,
): ShotReorderPlan | null {
  const sourceIndex = shots.findIndex((shot) => shot.id === sourceId);
  const targetIndex = shots.findIndex((shot) => shot.id === targetId);
  if (sourceIndex < 0 || targetIndex < 0) return null;
  const destinationIndex = computeShotReorderDestinationIndex(
    sourceIndex,
    targetIndex,
    edge,
  );
  return {
    sourceId,
    targetId,
    edge,
    sourceIndex,
    targetIndex,
    destinationIndex,
    isNoOp: destinationIndex === sourceIndex,
  };
}

/**
 * Drop-time guard for docked Shot drag-and-drop. Validates the active internal
 * drag session, transferred drag payload, live projectInstanceId, live Shot ID
 * order, and non-no-op destination index before allowing one formal `shotStore.move`.
 */
export function validateShotReorderCommit(
  source: LiveShotSessionSource,
  session: ShotDragSession | null,
  targetId: string,
  edge: ShotDropEdge,
  transferredSourceId: string,
): ShotReorderPlan | null {
  if (!session || transferredSourceId !== session.sourceId) {
    return null;
  }
  const snapshot = source.getSnapshot();
  const liveInstanceId = source.getProjectInstanceId();
  if (
    !snapshot ||
    liveInstanceId === null ||
    liveInstanceId !== session.projectInstanceId
  ) {
    return null;
  }
  const liveOrder = snapshot.project.shots.map((shot) => shot.id);
  if (!sameShotOrder(session.initialShotOrder, liveOrder)) {
    return null;
  }
  const plan = resolveShotReorderPlan(
    snapshot.project.shots,
    session.sourceId,
    targetId,
    edge,
  );
  if (!plan || plan.isNoOp) {
    return null;
  }
  return plan;
}

const DISALLOWED_DRAG_START_SELECTOR = [
  'input',
  'textarea',
  'select',
  '[contenteditable="true"]',
  '[data-shot-inline-editor="true"]',
  '.shot-inline-editor-strip',
  '[data-testid="shot-inline-duration-trigger"]',
  '[data-testid="shot-quick-more"]',
].join(', ');

/**
 * Prevents interactive editing controls and menu triggers inside a Shot row
 * from accidentally initiating a row drag gesture.
 */
export function isShotDragDisallowedTarget(target: EventTarget | null): boolean {
  if (!target || typeof (target as Element).closest !== 'function') {
    return false;
  }
  return Boolean((target as Element).closest(DISALLOWED_DRAG_START_SELECTOR));
}
