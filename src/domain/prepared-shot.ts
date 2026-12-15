import type {
  CharacterActionEvent,
  GraphicFrameEvent,
  GraphicPlaybackEvent,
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
  readonly characters: ReadonlyMap<string, Project['characters'][number]>;
  readonly assets: ReadonlyMap<string, Project['assets'][number]>;
  readonly animations: ReadonlyMap<string, Project['animations'][number]>;
}

/**
 * Pre-grouped events of one Layer. `all` keeps the formal
 * `(startMs, id)` ordering used by the legacy evaluator; Shake keeps its own
 * payload-defined accumulation order.
 */
export interface PreparedLayerEvents {
  readonly all: readonly TimelineEvent[];
  readonly moves: readonly MoveEvent[];
  readonly shakes: readonly ShakeEvent[];
  readonly mouthCues: readonly MouthCueEvent[] | null;
  readonly graphicPlayback: readonly GraphicPlaybackEvent[] | null;
  readonly graphicFrame: readonly GraphicFrameEvent[] | null;
  readonly characterActions: readonly CharacterActionEvent[] | null;
}

export interface PreparedShot {
  /** Immutable Project snapshot this preparation was derived from. */
  readonly project: Project;
  /** Immutable Shot snapshot this preparation was derived from. */
  readonly shot: Shot;
  readonly shotId: string;
  readonly durationMs: number;
  readonly backgroundLayerId: string | null;
  /** Authoring draw order (`zIndex` ascending), resolved once. */
  readonly layers: readonly Layer[];
  readonly layersById: ReadonlyMap<string, Layer>;
  readonly eventsByLayerId: ReadonlyMap<string, PreparedLayerEvents>;
  /** Shared empty record for Layers without events. */
  readonly emptyLayerEvents: PreparedLayerEvents;
  readonly coverageMasks: ShotCoverageMaskResolution;
  readonly lookups: PreparedShotLookups;
  /** Potential parent/attachment participation, resolved once. */
  readonly hasParentingFeatures: boolean;
  readonly hasEndEffectorLocks: boolean;
}

const EMPTY_EVENTS: PreparedLayerEvents = {
  all: [],
  moves: [],
  shakes: [],
  mouthCues: null,
  graphicPlayback: null,
  graphicFrame: null,
  characterActions: null,
};

function timelineEventOrder(left: TimelineEvent, right: TimelineEvent): number {
  return left.startMs - right.startMs || left.id.localeCompare(right.id);
}

/** Shake contributions are summed in payload order so float sums stay stable. */
function shakeEventOrder(left: ShakeEvent, right: ShakeEvent): number {
  return (
    left.startMs - right.startMs ||
    left.endMs - right.endMs ||
    left.frequencyHz - right.frequencyHz ||
    left.amplitudeX - right.amplitudeX ||
    left.amplitudeY - right.amplitudeY
  );
}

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
  graphicPlayback: GraphicPlaybackEvent[] | null;
  graphicFrame: GraphicFrameEvent[] | null;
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
    graphicPlayback: null,
    graphicFrame: null,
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
      case 'graphic-playback':
        bucket.graphicPlayback = pushTyped(bucket.graphicPlayback, event);
        break;
      case 'graphic-frame':
        bucket.graphicFrame = pushTyped(bucket.graphicFrame, event);
        break;
      case 'character-action':
        bucket.characterActions = pushTyped(bucket.characterActions, event);
        break;
    }
  }
  return {
    all: bucket.all.sort(timelineEventOrder),
    moves: bucket.moves.sort(timelineEventOrder),
    shakes: bucket.shakes.sort(shakeEventOrder),
    mouthCues: bucket.mouthCues?.sort(mouthCueOrder) ?? null,
    // Typed buckets keep the same (startMs, id) order as `all` so the
    // first/last-wins lookups below stay byte-identical to the legacy scan.
    graphicPlayback: bucket.graphicPlayback?.sort(timelineEventOrder) ?? null,
    graphicFrame: bucket.graphicFrame?.sort(timelineEventOrder) ?? null,
    characterActions: bucket.characterActions?.sort(timelineEventOrder) ?? null,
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

interface CachedLookups {
  readonly lookups: PreparedShotLookups;
  readonly assetCount: number;
  readonly characterCount: number;
  readonly animationCount: number;
}

/**
 * Lookups are a property of the Project snapshot, not of one Shot, so the
 * editor/preview/export keep one set per snapshot instead of one per Shot.
 * Keying on the snapshot object keeps the cache bounded: a revision drops the
 * whole entry with the previous Project.
 */
const projectLookupCache = new WeakMap<Project, CachedLookups>();

function lookupsForProject(project: Project): PreparedShotLookups {
  const cached = projectLookupCache.get(project);
  if (
    cached &&
    cached.assetCount === (project.assets?.length ?? 0) &&
    cached.characterCount === (project.characters?.length ?? 0) &&
    cached.animationCount === (project.animations?.length ?? 0)
  ) {
    return cached.lookups;
  }
  const lookups = prepareShotLookups(project);
  projectLookupCache.set(project, {
    lookups,
    assetCount: project.assets?.length ?? 0,
    characterCount: project.characters?.length ?? 0,
    animationCount: project.animations?.length ?? 0,
  });
  return lookups;
}

/**
 * Builds the immutable prepared structure for one exact Project/Shot pair.
 * Callers that render many frames of one fixed Shot (editor canvas, product
 * preview, hidden export) should build this once and reuse it; the pure
 * `evaluateShotAtTime` entry remains the convenience adapter for one-off reads.
 */
export function prepareShot(project: Project, rawShot: Shot): PreparedShot {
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
  return {
    project,
    shot,
    shotId: shot.id,
    durationMs: shot.durationMs,
    backgroundLayerId: shot.backgroundLayerId,
    layers,
    layersById,
    eventsByLayerId,
    emptyLayerEvents: EMPTY_EVENTS,
    coverageMasks: resolveShotCoverageMasks(shot),
    lookups: lookupsForProject(project),
    hasParentingFeatures: layers.some(
      (layer) =>
        Boolean(layer.parentLayerId) ||
        Boolean(layer.parentSpaceOffset) ||
        (layer.parentKeys?.length ?? 0) > 0 ||
        layer.depth !== undefined ||
        Boolean(layer.depthKeys) ||
        Boolean(layer.cameraSpace),
    ),
    hasEndEffectorLocks: layers.some((layer) => (layer.endEffectorLocks?.length ?? 0) > 0),
  };
}

export function preparedLayerEvents(
  prepared: PreparedShot,
  layerId: string,
): PreparedLayerEvents {
  return prepared.eventsByLayerId.get(layerId) ?? prepared.emptyLayerEvents;
}

interface PreparedShotCacheEntry {
  readonly project: Project;
  readonly prepared: PreparedShot;
  readonly layerCount: number;
  readonly eventCount: number;
}

/**
 * Weak cache keyed by the Shot snapshot. A Project revision replaces the Shot
 * object, so the entry is dropped with the snapshot instead of accumulating
 * per-revision state; the identity + structural guards keep an in-place edit
 * from silently reusing stale indexes.
 */
const preparedShotCache = new WeakMap<Shot, PreparedShotCacheEntry>();

/**
 * Returns the PreparedShot for a fixed snapshot pair, building it at most once
 * per Shot object. Intended for the steady-state render loops of the editor
 * canvas, product preview and hidden export.
 */
export function prepareShotCached(project: Project, shot: Shot): PreparedShot {
  const cached = preparedShotCache.get(shot);
  if (
    cached &&
    cached.project === project &&
    cached.layerCount === shot.layers.length &&
    cached.eventCount === shot.timelineEvents.length
  ) {
    return cached.prepared;
  }
  const prepared = prepareShot(project, shot);
  preparedShotCache.set(shot, {
    project,
    prepared,
    layerCount: shot.layers.length,
    eventCount: shot.timelineEvents.length,
  });
  return prepared;
}
