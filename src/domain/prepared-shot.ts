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
import { hasLayerWorldSpace } from './layer-parent-space';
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
  /** Local activity compiled from immutable bitmap/control layer inputs only. */
  readonly localActivityByLayerId: ReadonlyMap<string, LocalLayerActivity>;
  /** Shared empty record for Layers without events. */
  readonly emptyLayerEvents: PreparedLayerEvents;
  readonly coverageMasks: ShotCoverageMaskResolution;
  readonly lookups: PreparedShotLookups;
  /** Potential parent/attachment participation, resolved once. */
  readonly hasEndEffectorLocks: boolean;
  readonly hasLayerWorldSpace: boolean;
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

const compiledEventsByLayer = new WeakMap<Layer, PreparedLayerEvents>();

function reusePreparedLayerEvents(layer: Layer | undefined, events: readonly TimelineEvent[]): PreparedLayerEvents {
  if (!layer) return prepareLayerEvents(events);
  const previous = compiledEventsByLayer.get(layer);
  if (previous && previous.authored.length === events.length &&
      previous.authored.every((event, i) => event === events[i])) return previous;
  const prepared = prepareLayerEvents(events);
  compiledEventsByLayer.set(layer, prepared);
  return prepared;
}

export interface LocalLayerActivity {
  readonly boundaries: readonly number[];
  /** Interval 0 precedes the first boundary. */
  readonly continuous: readonly boolean[];
}

const activityByLayer = new WeakMap<Layer, {
  readonly events: readonly TimelineEvent[];
  readonly activity: LocalLayerActivity;
}>();

function compileLocalActivity(layer: Layer, events: PreparedLayerEvents): LocalLayerActivity | undefined {
  if ((layer.source.kind !== 'asset' && layer.source.kind !== 'control') ||
      layer.startTimeMs || layer.shotMotion || layer.pinWarp ||
      // An otherwise held bitmap still changes when its effect parameters are keyed.
      layer.effectStack?.some(effect => effect.keys?.length)) return undefined;
  const cached = activityByLayer.get(layer);
  if (cached && cached.events.length === events.authored.length &&
      cached.events.every((event, i) => event === events.authored[i])) return cached.activity;
  const changes = new Map<number, number>();
  const add = (time: number, delta: number) => changes.set(time, (changes.get(time) ?? 0) + delta);
  for (const event of events.all) {
    if (event.type === 'visibility' || event.type === 'flip') add(event.startMs, 0);
    else if (event.type === 'move' || event.type === 'scale' || event.type === 'opacity' || event.type === 'shake') {
      // Last authored point is inclusive, including one-sample events.
      add(event.startMs, 1);
      add(Math.floor(event.endMs) + 1, -1);
    } else return undefined;
  }
  const boundaries = [...changes.keys()].sort((a, b) => a - b);
  let active = 0;
  const continuous = [false, ...boundaries.map(time => (active += changes.get(time)!) !== 0)];
  const activity = { boundaries, continuous };
  activityByLayer.set(layer, { events: events.authored, activity });
  return activity;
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

function sharedCatalogIndex<T extends { id: string }>() {
  const cache = new WeakMap<readonly T[], ReadonlyMap<string, T>>();
  const empty = new Map<string, T>();
  return (rows: readonly T[] | undefined) => {
    if (!rows) return empty;
    const hit = cache.get(rows);
    if (hit) return hit;
    const index = new Map(rows.map(row => [row.id, row] as const));
    cache.set(rows, index);
    return index;
  };
}
const assetsById = sharedCatalogIndex<Project['assets'][number]>();
const animationsById = sharedCatalogIndex<Project['animations'][number]>();
const charactersById = sharedCatalogIndex<Project['characters'][number]>();

/** Weak indexes are shared by immutable catalogs, including across Shot-only revisions. */
export function prepareShotLookups(project: Project): PreparedShotLookups {
  return {
    assets: assetsById(project.assets),
    animations: animationsById(project.animations),
    characters: charactersById(project.characters),
  };
}

/**
 * Builds the immutable prepared structure for one exact Project/Shot pair.
 * Callers that render many frames of one fixed Shot (editor canvas, product
 * preview, hidden export) should build this once and reuse it; the pure
 * `evaluateShotAtTime` entry remains the convenience adapter for one-off reads.
 */
export function prepareShot(project: Project, rawShot: Shot, lookups = scanLookups(project)): PreparedShot {
  return { ...compileShot(rawShot, false), project, lookups };
}

type ShotProgram = Omit<PreparedShot, 'project' | 'lookups'>;
type LayerTopology = Pick<ShotProgram, 'layers' | 'layersById' | 'coverageMasks' | 'hasLayerWorldSpace' | 'hasEndEffectorLocks'>;
const immutableTopology = new WeakMap<Shot['layers'], LayerTopology>();
const immutableBuckets = new WeakMap<Shot['timelineEvents'], Map<string, TimelineEvent[]>>();
const immutableEventPrograms = new WeakMap<readonly TimelineEvent[], PreparedLayerEvents>();
const immutableShotPrograms = new WeakMap<Shot, ShotProgram>();

function compileTopology(shot: Shot): LayerTopology {
  const layers = [...shot.layers].sort((left, right) => left.zIndex - right.zIndex);
  return {
    layers,
    layersById: new Map(layers.map((layer) => [layer.id, layer] as const)),
    coverageMasks: resolveShotCoverageMasks(shot),
    hasLayerWorldSpace: hasLayerWorldSpace(shot),
    hasEndEffectorLocks: layers.some((layer) => (layer.endEffectorLocks?.length ?? 0) > 0),
  };
}

function compileBuckets(timelineEvents: readonly TimelineEvent[]): Map<string, TimelineEvent[]> {
  const grouped = new Map<string, TimelineEvent[]>();
  for (const event of timelineEvents) {
    const list = grouped.get(event.layerId);
    if (list) list.push(event);
    else grouped.set(event.layerId, [event]);
  }
  return grouped;
}

function compileShot(rawShot: Shot, reusable: boolean): ShotProgram {
  if (reusable) {
    const cached = immutableShotPrograms.get(rawShot);
    if (cached) return cached;
  }
  const shot = shotWithRetainedInterpolation(rawShot);
  const topology = (reusable ? immutableTopology.get(shot.layers) : undefined) ?? compileTopology(shot);
  const grouped = (reusable ? immutableBuckets.get(shot.timelineEvents) : undefined) ?? compileBuckets(shot.timelineEvents);
  if (reusable) {
    immutableTopology.set(shot.layers, topology);
    immutableBuckets.set(shot.timelineEvents, grouped);
  }
  const eventsByLayerId = new Map<string, PreparedLayerEvents>();
  for (const [layerId, events] of grouped) {
    const compiled = (reusable ? immutableEventPrograms.get(events) : undefined) ??
      reusePreparedLayerEvents(topology.layersById.get(layerId), events);
    if (reusable) immutableEventPrograms.set(events, compiled);
    eventsByLayerId.set(layerId, compiled);
  }
  const localActivityByLayerId = new Map<string, LocalLayerActivity>();
  for (const layer of topology.layers) {
    const activity = compileLocalActivity(layer, eventsByLayerId.get(layer.id) ?? EMPTY_EVENTS);
    if (activity) localActivityByLayerId.set(layer.id, activity);
  }
  const program = {
    ...topology,
    shot,
    shotId: shot.id,
    durationMs: shot.durationMs,
    eventsByLayerId,
    localActivityByLayerId,
    emptyLayerEvents: EMPTY_EVENTS,
  };
  if (reusable) immutableShotPrograms.set(rawShot, program);
  return program;
}

export function preparedLayerEvents(
  prepared: PreparedShot,
  layerId: string,
): PreparedLayerEvents {
  return prepared.eventsByLayerId.get(layerId) ?? prepared.emptyLayerEvents;
}

// Only steady-state consumers of immutable Project/Shot snapshots use this.
const preparedShotCache = new WeakMap<Project, WeakMap<Shot, PreparedShot>>();
const immutablePreparations = new WeakSet<PreparedShot>();

/** Only canonical immutable snapshot consumers retain runtime results. */
export function hasPreparedShotRuntime(prepared: PreparedShot): boolean {
  return immutablePreparations.has(prepared);
}


export function prepareShotCached(project: Project, shot: Shot): PreparedShot {
  let byShot = preparedShotCache.get(project);
  if (!byShot) {
    byShot = new WeakMap();
    preparedShotCache.set(project, byShot);
  }
  const cached = byShot.get(shot);
  if (cached) return cached;
  const prepared = { ...compileShot(shot, true), project, lookups: prepareShotLookups(project) };
  immutablePreparations.add(prepared);
  byShot.set(shot, prepared);
  return prepared;
}
