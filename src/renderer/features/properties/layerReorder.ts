import type { Layer, Shot } from '../../../domain';

export const LAYER_ORDER_DRAG_TYPE = 'application/x-panda-layer-order';

export type LayerDropEdge = 'before' | 'after';

export interface LayerDragSession {
  readonly sourceId: string;
  readonly projectInstanceId: number;
  readonly shotId: string;
  /** Descending content layer ID order at drag start (excludes formal background). */
  readonly initialContentOrder: readonly string[];
}

export interface LayerDragPreview {
  readonly sourceId: string;
  readonly targetId: string | null;
  readonly edge: LayerDropEdge | null;
}

export interface LayerListRowBounds {
  readonly id: string;
  readonly top: number;
  readonly bottom: number;
}

export interface LayerListDropHit {
  readonly targetId: string;
  readonly edge: LayerDropEdge;
}

export interface LayerReorderPlan {
  readonly sourceId: string;
  readonly targetId: string;
  readonly edge: LayerDropEdge;
  readonly sourceDescIndex: number;
  readonly targetDescIndex: number;
  readonly destinationDescIndex: number;
  /** Target layer ID expected by `LayerService.reorder(project, shotId, sourceId, { toLayerId })`. */
  readonly toLayerId: string;
  readonly isNoOp: boolean;
}

export interface LiveLayerSessionSource {
  getSnapshot: () => { readonly project: { readonly shots: readonly Shot[] } } | null;
  getProjectInstanceId: () => number | null;
  getCurrentShotId: () => string | null;
}

/**
 * Computes the post-removal destination index in descending display order.
 * Mirrors P1 `computeShotReorderDestinationIndex`.
 */
export function computeLayerReorderDestinationIndex(
  sourceIndex: number,
  targetIndex: number,
  edge: LayerDropEdge,
): number {
  if (sourceIndex === targetIndex) return sourceIndex;
  if (sourceIndex < targetIndex) {
    return edge === 'before' ? targetIndex - 1 : targetIndex;
  }
  return edge === 'before' ? targetIndex : targetIndex + 1;
}

/** Resolves whether a pointer Y coordinate falls in the upper or lower half of a row. */
export function resolveLayerDropEdge(
  clientY: number,
  rect: { readonly top: number; readonly height: number },
): LayerDropEdge {
  const midpoint = rect.top + rect.height / 2;
  return clientY < midpoint ? 'before' : 'after';
}

/**
 * Resolves a vertical pointer coordinate against the ordered visible movable
 * (non-background) rows of the layer list. Covers row interiors, inter-row gaps,
 * and top/bottom edge bands. Returns `null` outside droppable bounds so preview
 * and drop never diverge.
 */
export function resolveLayerListDropTarget(
  clientY: number,
  rows: readonly LayerListRowBounds[],
  edgeTolerancePx = 6,
): LayerListDropHit | null {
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
        edge: resolveLayerDropEdge(clientY, {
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

/** Returns content (non-background) layers sorted by zIndex descending (display order). */
export function getContentLayersDescending(shot: Shot): Layer[] {
  return shot.layers
    .filter((layer) => layer.id !== shot.backgroundLayerId)
    .sort((left, right) => right.zIndex - left.zIndex);
}

export function sameLayerOrder(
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
 * Resolves an insertion reorder plan against the FULL formal content layer list
 * (descending by zIndex) and maps the post-removal insertion slot to the exact
 * ascending `toLayerId` expected by `LayerService.reorder`.
 *
 * Works identically in both unfiltered and search-filtered lists: dropping
 * before/after a visible target places the source immediately before/after that
 * target in the full list without disturbing hidden layers' relative order.
 */
export function resolveLayerReorderPlan(
  shot: Shot,
  sourceId: string,
  targetId: string,
  edge: LayerDropEdge,
): LayerReorderPlan | null {
  if (sourceId === shot.backgroundLayerId || targetId === shot.backgroundLayerId) {
    return null;
  }
  const orderedDesc = getContentLayersDescending(shot);
  const sourceDescIndex = orderedDesc.findIndex((layer) => layer.id === sourceId);
  const targetDescIndex = orderedDesc.findIndex((layer) => layer.id === targetId);
  if (sourceDescIndex < 0 || targetDescIndex < 0) return null;
  const sourceLayer = orderedDesc[sourceDescIndex]!;
  if (sourceLayer.locked) return null;

  const destinationDescIndex = computeLayerReorderDestinationIndex(
    sourceDescIndex,
    targetDescIndex,
    edge,
  );
  // LayerService.reorder sorts ascending (index 0 = lowest zIndex) and splices to
  // targetIndex = orderedAsc.findIndex(c => c.id === toLayerId).
  // Since orderedAsc[k] === orderedDesc[N - 1 - k], the layer currently at
  // orderedDesc[destinationDescIndex] has ascending index (N - 1 - destinationDescIndex).
  const destinationHolder = orderedDesc[destinationDescIndex];
  if (!destinationHolder) return null;

  return {
    sourceId,
    targetId,
    edge,
    sourceDescIndex,
    targetDescIndex,
    destinationDescIndex,
    toLayerId: destinationHolder.id,
    isNoOp: destinationDescIndex === sourceDescIndex,
  };
}

export function encodeLayerDragPayload(
  projectInstanceId: number,
  shotId: string,
  layerId: string,
): string {
  return JSON.stringify([`${projectInstanceId}:${shotId}`, layerId]);
}

export function validateLayerReorderCommit(
  source: LiveLayerSessionSource,
  session: LayerDragSession | null,
  targetId: string,
  edge: LayerDropEdge,
  transferredPayload: string,
): LayerReorderPlan | null {
  if (!session) return null;
  const expectedPayload = encodeLayerDragPayload(
    session.projectInstanceId,
    session.shotId,
    session.sourceId,
  );
  if (transferredPayload !== expectedPayload) return null;

  const snapshot = source.getSnapshot();
  const liveInstanceId = source.getProjectInstanceId();
  const liveShotId = source.getCurrentShotId();
  if (
    !snapshot ||
    liveInstanceId === null ||
    liveInstanceId !== session.projectInstanceId ||
    liveShotId !== session.shotId
  ) {
    return null;
  }
  const shot = snapshot.project.shots.find((candidate) => candidate.id === liveShotId);
  if (!shot) return null;

  const liveOrder = getContentLayersDescending(shot).map((layer) => layer.id);
  if (!sameLayerOrder(session.initialContentOrder, liveOrder)) {
    return null;
  }

  const plan = resolveLayerReorderPlan(shot, session.sourceId, targetId, edge);
  if (!plan || plan.isNoOp) return null;
  return plan;
}

const DISALLOWED_LAYER_DRAG_START_SELECTOR = [
  'input',
  'textarea',
  'select',
  '[contenteditable="true"]',
  '[data-layer-inline-editor="true"]',
  '[data-layer-no-drag="true"]',
].join(', ');

/**
 * Prevents interactive row controls (visibility, lock, more menu, inline rename)
 * from accidentally starting a drag gesture.
 */
export function isLayerDragDisallowedTarget(target: EventTarget | null): boolean {
  if (!target || typeof (target as Element).closest !== 'function') {
    return false;
  }
  return Boolean((target as Element).closest(DISALLOWED_LAYER_DRAG_START_SELECTOR));
}
