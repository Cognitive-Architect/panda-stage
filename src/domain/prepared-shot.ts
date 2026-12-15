import type {
  CharacterActionEvent,
  Layer,
  MouthCueEvent,
  MoveEvent,
  Project,
  ShakeEvent,
  Shot,
  TimelineEvent,
} from './models';
import {
  resolveShotCoverageMasks,
  type ShotCoverageMaskResolution,
} from './coverage-mask';
import { compareShakeEventOrder, compareTimelineEventOrder } from './evaluate-layer-motion';
import { shotWithRetainedInterpolation } from './retained-shot-interpolation';

/**
 * Immutable per-Snapshot lookups for the Shot hot path (#1616).
 *
 * A PreparedShot never copies the Project or pre-bakes frames: it holds the
 * exact snapshot references plus derived indexes. Everything here is a pure
 * function of `(project, shot)`, so a new Project revision (a new snapshot
 * object) simply produces a new PreparedShot, while one fixed Shot only pays
 * for grouping/sorting once instead of once per rendered frame.
 */
export interface PreparedShotLookups {
  readonly characters: Pick<ReadonlyMap<string, Project['characters'][number]>, 'get'>;
  readonly assets: Pick<ReadonlyMap<string, Project['assets'][number]>, 'get'>;
  readonly animations: Pick<ReadonlyMap<string, Project['animations'][number]>, 'get'>;
}

/**
 * Pre-grouped events of one Layer. `all` keeps the formal
 * `(startMs, id)` ordering used by the legacy evaluator; Shake keeps its own
 * payload-defined accumulation order.
 */
export interface PreparedLayerEvents {
  readonly authored: readonly TimelineEvent[];
  readonly all: readonly TimelineEvent[];
  readonly moves: readonly MoveEvent[];
  readonly shakes: readonly ShakeEvent[];
  readonly mouthCues: readonly MouthCueEvent[] | null;
  readonly characterActions: readonly CharacterActionEvent[] | null;
}

export interface PreparedShot {
  /** Immutable Project snapshot this preparation was derived from. */
  readonly project: Project;
  /** Immutable Shot snapshot this preparation was derived from. */
  readonly shot: Shot;
  readonly shotId: string;
  readonly durationMs: number;
  /** Authoring draw order (`zIndex` ascending), resolved once. */
  readonly layers: readonly Layer[];
  readonly layersById: ReadonlyMap<string, Layer>;
  readonly eventsByLayerId: ReadonlyMap<string, PreparedLayerEvents>;
  /** Present only for layers whose local pose has no between-boundary changes. */
  readonly localPoseBoundaries: ReadonlyMap<string, readonly number[]>;
  /** Shared empty record for Layers without events. */
  readonly emptyLayerEvents: PreparedLayerEvents;
  readonly coverageMasks: ShotCoverageMaskResolution;
  readonly lookups: PreparedShotLookups;
  /** Potential parent/attachment participation, resolved once. */
  readonly hasEndEffectorLocks: boolean;
}

const EMPTY_EVENTS: PreparedLayerEvents = {
  authored: [],
  all: [],
  moves: [],
  shakes: [],
  mouthCues: null,
  characterActions: null,
};

function mouthCueOrder(left: MouthCueEvent, right: MouthCueEvent): number {
  return (
    left.startMs - right.startMs ||
    left.endMs - right.endMs ||
    left.id.localeCompare(right.id)
  );
}

interface MutableLayerEvents {
  all: TimelineEvent[];
  moves: MoveEvent[];
  shakes: ShakeEvent[];
  mouthCues: MouthCueEvent[] | null;
  characterActions: CharacterActionEvent[] | null;
}

function pushTyped<T>(
  current: T[] | null,
  event: T,
): T[] {
  if (current) {
    current.push(event);
    return current;
  }
  return [event];
}

function prepareLayerEvents(events: readonly TimelineEvent[]): PreparedLayerEvents {
  if (events.length === 0) return EMPTY_EVENTS;
  const bucket: MutableLayerEvents = {
    all: [],
    moves: [],
    shakes: [],
    mouthCues: null,
        characterActions: null,
  };
  for (const event of events) {
    bucket.all.push(event);
    switch (event.type) {
      case 'move':
        bucket.moves.push(event);
        break;
      case 'shake':
        bucket.shakes.push(event);
        break;
      case 'mouth-cue':
        bucket.mouthCues = pushTyped(bucket.mouthCues, event);
        break;
      case 'character-action':
        bucket.characterActions = pushTyped(bucket.characterActions, event);
        break;
    }
  }
  return {
    authored: events,
    all: bucket.all.sort(compareTimelineEventOrder),
    moves: bucket.moves.sort(compareTimelineEventOrder),
    shakes: bucket.shakes.sort(compareShakeEventOrder),
    mouthCues: bucket.mouthCues?.sort(mouthCueOrder) ?? null,
    // Legacy overlapping actions follow authored order, not the draw/event sort.
    characterActions: bucket.characterActions,
  };
}

/**
 * Projects the formal Project snapshot into ID indexes once per Shot.
 *
 * Structural probe callers may hand in a partial Project that only carries the
 * fields their Shot actually touches, so every collection is treated as
 * optional and degrades to an empty index instead of throwing.
 */
export function prepareShotLookups(project: Project): PreparedShotLookups {
  return {
    characters: new Map((project.characters ?? []).map((entry) => [entry.id, entry])),
    assets: new Map((project.assets ?? []).map((entry) => [entry.id, entry])),
    animations: new Map((project.animations ?? []).map((entry) => [entry.id, entry])),
  };
}

function scanLookups(project: Project): PreparedShotLookups {
  const lookup = <T extends { id: string }>(rows: readonly T[] | undefined) =>
    ({ get: (id: string) => rows?.find(row => row.id === id) });
  return {
    characters: lookup(project.characters),
    assets: lookup(project.assets),
    animations: lookup(project.animations),
  };
}

const projectLookupCache = new WeakMap<Project, PreparedShotLookups>();

function lookupsForProject(project: Project): PreparedShotLookups {
  const cached = projectLookupCache.get(project);
  if (cached) return cached;
  const lookups = prepareShotLookups(project);
  projectLookupCache.set(project, lookups);
  return lookups;
}

/**
 * Builds the immutable prepared structure for one exact Project/Shot pair.
 * Callers that render many frames of one fixed Shot (editor canvas, product
 * preview, hidden export) should build this once and reuse it; the pure
 * `evaluateShotAtTime` entry remains the convenience adapter for one-off reads.
 */
export function prepareShot(project: Project, rawShot: Shot, lookups = scanLookups(project)): PreparedShot {
  const shot = shotWithRetainedInterpolation(rawShot);
  const layers = [...shot.layers].sort((left, right) => left.zIndex - right.zIndex);
  const layersById = new Map(layers.map((layer) => [layer.id, layer] as const));
  const grouped = new Map<string, TimelineEvent[]>();
  for (const event of shot.timelineEvents) {
    const list = grouped.get(event.layerId);
    if (list) list.push(event);
    else grouped.set(event.layerId, [event]);
  }
  const eventsByLayerId = new Map<string, PreparedLayerEvents>();
  for (const [layerId, events] of grouped) {
    eventsByLayerId.set(layerId, prepareLayerEvents(events));
  }
  const localPoseBoundaries = new Map<string, readonly number[]>();
  for (const layer of layers) {
    if ((layer.source.kind !== 'asset' && layer.source.kind !== 'control') ||
        layer.startTimeMs || layer.shotMotion || layer.pinWarp) continue;
    const events = eventsByLayerId.get(layer.id)?.all ?? EMPTY_EVENTS.all;
    if (events.every(event => event.type === 'visibility' || event.type === 'flip')) {
      // The event sort is already (startMs, id). Equal-time precedence remains
      // in the formal evaluator; this index only determines when to rerun it.
      localPoseBoundaries.set(layer.id, [...new Set(events.map(event => event.startMs))]);
    }
  }
  return {
    project,
    shot,
    shotId: shot.id,
    durationMs: shot.durationMs,
    layers,
    layersById,
    eventsByLayerId,
    localPoseBoundaries,
    emptyLayerEvents: EMPTY_EVENTS,
    coverageMasks: resolveShotCoverageMasks(shot),
    lookups,
    hasEndEffectorLocks: layers.some((layer) => (layer.endEffectorLocks?.length ?? 0) > 0),
  };
}

export function preparedLayerEvents(
  prepared: PreparedShot,
  layerId: string,
): PreparedLayerEvents {
  return prepared.eventsByLayerId.get(layerId) ?? prepared.emptyLayerEvents;
}

// Only steady-state consumers of immutable Project/Shot snapshots use this.
const preparedShotCache = new WeakMap<Project, WeakMap<Shot, PreparedShot>>();

export function prepareShotCached(project: Project, shot: Shot): PreparedShot {
  let byShot = preparedShotCache.get(project);
  if (!byShot) {
    byShot = new WeakMap();
    preparedShotCache.set(project, byShot);
  }
  const cached = byShot.get(shot);
  if (cached) return cached;
  const prepared = prepareShot(project, shot, lookupsForProject(project));
  byShot.set(shot, prepared);
  return prepared;
}
