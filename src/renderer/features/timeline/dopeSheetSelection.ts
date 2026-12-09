import {
  discretePropertyKeyId,
  type DiscretePropertyKeyRef,
  type Layer,
} from '../../../domain';
import {
  timelineTimeSelectionKey,
  type TimelineTimeSelectionRef,
} from '../../stores/selectionStore';
import type {
  TimelineObjectTrackModel,
  TimelinePropertyGroupModel,
  TimelinePropertyRowModel,
} from './timelineTrackModel';

/** Projected editable tracks expose their keys either directly or on a summary row. */
export function collectTimelinePropertyKeyRefs(
  objects: readonly TimelineObjectTrackModel[],
): Extract<TimelineTimeSelectionRef, { kind: 'property-key' }>[] {
  return objects.flatMap(({ layer, propertyGroups }) =>
    layer.locked ? [] : propertyGroups.flatMap((group) =>
      group.propertyRows.flatMap((row) =>
        row.keys.map(({ timeMs }) => ({
          kind: 'property-key' as const,
          layerId: row.layerId,
          target: row.target,
          property: row.property,
          timeMs,
        })),
      ),
    ),
  );
}

export interface SelectionRect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

/**
 * Normalize a pointer drag box into positive screen/viewport bounds.
 * Adapted from OpenCut Classic `selection-hit-testing.ts` (cf5e79e, MIT).
 */
export function normalizeSelectionRect(
  startX: number,
  startY: number,
  currentX: number,
  currentY: number,
): SelectionRect {
  const left = Math.min(startX, currentX);
  const right = Math.max(startX, currentX);
  const top = Math.min(startY, currentY);
  const bottom = Math.max(startY, currentY);
  return {
    left,
    top,
    right,
    bottom,
    width: right - left,
    height: bottom - top,
  };
}

/** Axis-aligned bounding-box intersection check for marquee hit-testing. */
export function rectsIntersect(a: SelectionRect, b: SelectionRect): boolean {
  return a.left <= b.right && a.right >= b.left && a.top <= b.bottom && a.bottom >= b.top;
}

export type SummaryKeySelectionState = 'none' | 'partial' | 'full';

/** Expand an object summary diamond at `timeMs` into all real underlying property-key leaf refs. */
export function expandLayerSummaryKeyToLeafRefs(
  layer: Layer,
  timeMs: number,
): Extract<TimelineTimeSelectionRef, { kind: 'property-key' }>[] {
  const refs: Extract<TimelineTimeSelectionRef, { kind: 'property-key' }>[] = [];
  for (const track of layer.shotMotion?.tracks ?? []) {
    if (!track.keys.some((k) => k.timeMs === timeMs)) continue;
    refs.push({
      kind: 'property-key',
      layerId: layer.id,
      target: track.target,
      property: track.property,
      timeMs,
    });
  }
  return refs;
}

/** Expand a property-group summary diamond at `timeMs` into real leaf property-key refs. */
export function expandGroupSummaryKeyToLeafRefs(
  group: TimelinePropertyGroupModel,
  timeMs: number,
): Extract<TimelineTimeSelectionRef, { kind: 'property-key' }>[] {
  const refs: Extract<TimelineTimeSelectionRef, { kind: 'property-key' }>[] = [];
  for (const row of group.propertyRows) {
    if (!row.keys.some((k) => k.timeMs === timeMs)) continue;
    refs.push({
      kind: 'property-key',
      layerId: row.layerId,
      target: row.target,
      property: row.property,
      timeMs,
    });
  }
  return refs;
}

/** Determine whether a summary key has none, partial, or all of its leaf keys selected. */
export function resolveSummaryKeySelectionState(
  leafRefs: readonly TimelineTimeSelectionRef[],
  selectedIds: ReadonlySet<string>,
): SummaryKeySelectionState {
  if (leafRefs.length === 0) return 'none';
  let hitCount = 0;
  for (const ref of leafRefs) {
    if (selectedIds.has(timelineTimeSelectionKey(ref))) hitCount += 1;
  }
  if (hitCount === 0) return 'none';
  if (hitCount === leafRefs.length) return 'full';
  return 'partial';
}

/** Compute an inclusive Shift-click selection range along a single property row from its anchor. */
export function resolveSameTrackShiftRange(
  row: TimelinePropertyRowModel,
  anchorId: string | null,
  clickedTimeMs: number,
): Extract<TimelineTimeSelectionRef, { kind: 'property-key' }>[] {
  const clickedIndex = row.keys.findIndex((k) => k.timeMs === clickedTimeMs);
  if (clickedIndex < 0) return [];
  const anchorIndex = anchorId
    ? row.keys.findIndex(
        (k) =>
          timelineTimeSelectionKey({
            kind: 'property-key',
            layerId: row.layerId,
            target: row.target,
            property: row.property,
            timeMs: k.timeMs,
          }) === anchorId,
      )
    : -1;
  const start = anchorIndex >= 0 ? Math.min(anchorIndex, clickedIndex) : clickedIndex;
  const end = anchorIndex >= 0 ? Math.max(anchorIndex, clickedIndex) : clickedIndex;
  return row.keys.slice(start, end + 1).map((k) => ({
    kind: 'property-key',
    layerId: row.layerId,
    target: row.target,
    property: row.property,
    timeMs: k.timeMs,
  }));
}

/**
 * Resolve the default edit scope without clearing the formal selection.
 * The consumer supplies its current visible, editable leaf keys.
 */
export function partitionSelectedPropertyKeysByVisibility(
  selectedKeys: readonly DiscretePropertyKeyRef[],
  visiblePropertyKeyIds: ReadonlySet<string>,
): {
  readonly visible: readonly DiscretePropertyKeyRef[];
  readonly hidden: readonly DiscretePropertyKeyRef[];
} {
  const visible: DiscretePropertyKeyRef[] = [];
  const hidden: DiscretePropertyKeyRef[] = [];
  for (const key of selectedKeys) {
    if (visiblePropertyKeyIds.has(discretePropertyKeyId(key))) visible.push(key);
    else hidden.push(key);
  }
  return { visible, hidden };
}

export function computePropertyKeyTimeBounds(
  keys: readonly DiscretePropertyKeyRef[],
): { readonly minTimeMs: number; readonly maxTimeMs: number; readonly spanMs: number } | null {
  if (keys.length === 0) return null;
  let minTimeMs = Number.POSITIVE_INFINITY;
  let maxTimeMs = Number.NEGATIVE_INFINITY;
  for (const key of keys) {
    if (key.timeMs < minTimeMs) minTimeMs = key.timeMs;
    if (key.timeMs > maxTimeMs) maxTimeMs = key.timeMs;
  }
  return { minTimeMs, maxTimeMs, spanMs: Math.max(0, maxTimeMs - minTimeMs) };
}
