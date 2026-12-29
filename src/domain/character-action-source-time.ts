import {
  CHARACTER_ACTION_SOURCE_MAX_RATE,
  CHARACTER_ACTION_SOURCE_MIN_RATE,
} from './constants';
import type { LayeredCharacterAction } from './models/character';
import type { CharacterActionEvent } from './models/timeline-event';
import {
  TIMELINE_FPS,
  frameTimeMs,
  isValidFrameTime,
} from './timeline/frame-grid';

/**
 * #1492: the single pure source-time resolver for layered Character actions.
 *
 * Formal playback (`evaluateShotAtTime`), instance-copy edit resolution and the
 * motion-key lane all map a Shot time onto the action-source clock here. Two
 * directions are kept explicit:
 *
 * - Shot -> source: {@link resolveCharacterActionSourceSample}
 * - source -> Shot: {@link resolveShotTimeForCharacterActionSource}
 *
 * Guarantees:
 * - Positive speed and source direction are independent.
 * - Loop ranges are half-open `[sourceStartMs, sourceEndMs)`.
 * - A non-looping event holds the terminal source pose once the window ends.
 * - Source frames are quantized by frame INDEX (`Math.round(index)`), so the
 *   24 fps grid never accumulates the rounded 42 ms frame gap.
 *
 * Legacy events (no additive source fields) keep the historical
 * `shotTimeMs - event.startMs` clock with rate 1 and no loop.
 */

export type CharacterActionSourceLineage = 'legacy' | 'authored';

export interface CharacterActionSourceMapping {
  readonly sourceStartMs: number;
  readonly sourceEndMs: number;
  readonly playbackRate: number;
  readonly loop: boolean;
  readonly reverse?: boolean;
  readonly loopCount?: number;
  readonly sourceEndBehavior?: 'hold' | 'release';
  /** Shot milliseconds one full source pass covers. */
  readonly passDurationMs: number;
  readonly lineage: CharacterActionSourceLineage;
  /** True when any additive source field is authored on the event. */
  readonly usesAuthoredSource: boolean;
  /** Persisted 24 fps source frame index of `sourceStartMs`. */
  readonly sourceStartFrameIndex: number;
  /**
   * Persisted 24 fps source frame index of `sourceEndMs`. The persisted frame
   * time is `frameTimeMs(sourceEndFrameIndex)`, which is exactly the stored
   * integer boundary; it must not be re-derived with a theoretical floor/ceil.
   */
  readonly sourceEndFrameIndex: number;
  /**
   * Highest source frame index authoring may target. A non-looping event holds
   * its terminal pose at the exclusive end, so that persisted frame is editable;
   * a half-open loop excludes the end boundary.
   */
  readonly lastEditableFrameIndex: number;
}

/** Identity of one editable source key, independent of its Shot projection. */
export interface CharacterActionSourceKeyIdentity {
  readonly eventId: string;
  readonly actionId: string;
  readonly sourceFrameIndex: number;
  readonly sourceFrameTimeMs: number;
  /** Cycle of the displayed Shot occurrence; editing always targets the key. */
  readonly loopIndex: number;
}

export type CharacterActionSourceMappingResult =
  | { readonly supported: true; readonly mapping: CharacterActionSourceMapping }
  | { readonly supported: false; readonly reason: string };

export interface CharacterActionSourceSample {
  readonly mapping: CharacterActionSourceMapping;
  /** Shot time elapsed inside the event (never negative). */
  readonly elapsedMs: number;
  /** Zero-based cycle index; always 0 for non-looping events. */
  readonly loopIndex: number;
  /** True once a non-looping event holds its terminal source pose. */
  readonly holding: boolean;
  readonly released?: boolean;
  /** Continuous source clock consumed by formal playback. */
  readonly continuousSourceTimeMs: number;
  /** Nearest source frame index used by edit display and key writes. */
  readonly sourceFrameIndex: number;
  /** Persisted integer source frame time (`sourceFrameIndex * 1000/24`, rounded). */
  readonly sourceFrameTimeMs: number;
}

export interface CharacterActionSourceShotTime {
  readonly shotTimeMs: number;
  readonly loopIndex: number;
}

/** Last authored time of the referenced action source (its terminal key). */
export function characterActionSourceExtentMs(action: LayeredCharacterAction): number {
  let extent = 0;
  for (const track of action.tracks) {
    const last = track.keys.at(-1);
    if (last && last.timeMs > extent) extent = last.timeMs;
  }
  for (const track of action.boneTracks ?? []) {
    const last = track.keys.at(-1);
    if (last && last.timeMs > extent) extent = last.timeMs;
  }
  return extent;
}

function eventHasAuthoredSource(
  event: Pick<CharacterActionEvent, 'sourceStartMs' | 'sourceEndMs' | 'playbackRate' | 'loop' | 'reverse' | 'loopCount' | 'sourceEndBehavior'>,
): boolean {
  return (
    event.sourceStartMs !== undefined ||
    event.sourceEndMs !== undefined ||
    event.playbackRate !== undefined ||
    event.loop !== undefined || event.reverse === true || event.sourceEndBehavior === 'release'
  );
}

/**
 * Persisted frame index of a source time. The Timeline persists frame
 * `index` as `frameTimeMs(index)`, so the index must round-trip through the
 * same grid instead of using a theoretical floor/ceil of the rounded value.
 */
export function characterActionSourceFrameIndexForTimeMs(timeMs: number): number {
  if (!Number.isFinite(timeMs)) return 0;
  return Math.max(0, Math.round((timeMs * TIMELINE_FPS) / 1_000));
}

function sourceFrameIndexForMs(timeMs: number): number {
  return characterActionSourceFrameIndexForTimeMs(timeMs);
}

/** True when an authored target frame is inside this mapping's edit window. */
export function isCharacterActionSourceFrameEditable(
  mapping: CharacterActionSourceMapping,
  sourceFrameIndex: number,
): boolean {
  return (
    Number.isInteger(sourceFrameIndex) &&
    sourceFrameIndex >= mapping.sourceStartFrameIndex &&
    sourceFrameIndex <= mapping.lastEditableFrameIndex
  );
}

function withFrameBoundaries(
  base: Omit<
    CharacterActionSourceMapping,
    'sourceStartFrameIndex' | 'sourceEndFrameIndex' | 'lastEditableFrameIndex'
  >,
): CharacterActionSourceMapping {
  const sourceStartFrameIndex = sourceFrameIndexForMs(base.sourceStartMs);
  const sourceEndFrameIndex = sourceFrameIndexForMs(base.sourceEndMs);
  return {
    ...base,
    sourceStartFrameIndex,
    sourceEndFrameIndex,
    lastEditableFrameIndex: base.loop || base.reverse
      ? Math.max(sourceStartFrameIndex, sourceEndFrameIndex - Number(frameTimeMs(sourceEndFrameIndex) >= base.sourceEndMs))
      : sourceEndFrameIndex,
  };
}

/**
 * Normalize the event's optional additive fields against the referenced action.
 * Unsupported mappings are reported instead of guessed so callers can degrade.
 */
export function resolveCharacterActionSourceMapping(
  event: Pick<
    CharacterActionEvent,
    'startMs' | 'endMs' | 'sourceStartMs' | 'sourceEndMs' | 'playbackRate' | 'loop' | 'reverse' | 'loopCount' | 'sourceEndBehavior'
  >,
  action: LayeredCharacterAction,
): CharacterActionSourceMappingResult {
  const eventDurationMs = event.endMs - event.startMs;
  const extentMs = characterActionSourceExtentMs(action);
  const authored = eventHasAuthoredSource(event);
  const sourceStartMs = event.sourceStartMs ?? 0;
  const playbackRate = event.playbackRate ?? 1;
  const loop = event.loop === true;
  if (!authored) {
    if (!(eventDurationMs > 0)) {
      return { supported: false, reason: '动作段时长无效。' };
    }
    return {
      supported: true,
      mapping: withFrameBoundaries({
        sourceStartMs: 0,
        sourceEndMs: eventDurationMs,
        playbackRate: 1,
        loop: false,
        passDurationMs: eventDurationMs,
        lineage: 'legacy',
        usesAuthoredSource: false,
      }),
    };
  }
  if (!Number.isFinite(playbackRate) ||
      playbackRate < CHARACTER_ACTION_SOURCE_MIN_RATE ||
      playbackRate > CHARACTER_ACTION_SOURCE_MAX_RATE) {
    return { supported: false, reason: '源播放速率无效。' };
  }
  if (!Number.isInteger(sourceStartMs) || sourceStartMs < 0 || !isValidFrameTime(sourceStartMs)) {
    return { supported: false, reason: '源片段起点非法。' };
  }
  if (sourceStartMs >= extentMs) {
    return { supported: false, reason: '源片段超出动作源范围。' };
  }
  const sourceEndMs = event.sourceEndMs ?? extentMs;
  if (!Number.isInteger(sourceEndMs) || !isValidFrameTime(sourceEndMs) || sourceEndMs <= sourceStartMs) {
    return { supported: false, reason: '源片段范围非法。' };
  }
  const passDurationMs = (sourceFrameIndexForMs(sourceEndMs) - sourceFrameIndexForMs(sourceStartMs)) * FRAME_MS / playbackRate;
  if (!(passDurationMs > 0)) {
    return { supported: false, reason: '源片段时长非法。' };
  }
  return {
    supported: true,
    mapping: withFrameBoundaries({
      sourceStartMs,
      sourceEndMs,
      playbackRate,
      loop,
      ...(event.reverse ? { reverse: true } : {}),
      ...(loop && event.loopCount !== undefined ? { loopCount: event.loopCount } : {}),
      ...(event.sourceEndBehavior ? { sourceEndBehavior: event.sourceEndBehavior } : {}),
      passDurationMs,
      lineage: 'authored',
      usesAuthoredSource: true,
    }),
  };
}

/**
 * Map a Shot time onto the action-source clock for formal playback.
 * Returns `null` for an unsupported authored mapping so callers can degrade to
 * the legacy shot-local clock instead of playing a guessed window.
 */
export function resolveCharacterActionSourceSample(
  event: Pick<
    CharacterActionEvent,
    'startMs' | 'endMs' | 'sourceStartMs' | 'sourceEndMs' | 'playbackRate' | 'loop' | 'reverse' | 'loopCount' | 'sourceEndBehavior'
  >,
  action: LayeredCharacterAction,
  shotTimeMs: number,
): CharacterActionSourceSample | null {
  const resolved = resolveCharacterActionSourceMapping(event, action);
  if (!resolved.supported) return null;
  return sampleActionMapping(resolved.mapping, event.startMs, shotTimeMs);
}

const FRAME_MS = 1000 / TIMELINE_FPS;

/** Persisted frame positions are rounded. Map the space between them too,
 * so a fractional sample never falls behind a preceding saved frame. */
function exactFrameClock(timeMs: number) {
  if (!Number.isFinite(timeMs) || timeMs < 0) return timeMs;
  let lower = Math.floor(timeMs / FRAME_MS);
  if (frameTimeMs(lower) > timeMs) lower--;
  else if (frameTimeMs(lower + 1) <= timeMs) lower++;
  const before = frameTimeMs(lower), after = frameTimeMs(lower + 1);
  return (lower + (timeMs - before) / (after - before)) * FRAME_MS;
}

function savedFrameClock(timeMs: number) {
  const position = timeMs / FRAME_MS;
  const nearest = Math.round(position);
  if (Math.abs(position - nearest) <= 1e-10) return frameTimeMs(nearest);
  const lower = Math.floor(position);
  const before = frameTimeMs(lower);
  const saved = before + (position - lower) * (frameTimeMs(lower + 1) - before);
  const integer = Math.round(saved);
  return Math.abs(saved - integer) <= 1e-9 ? integer : saved;
}

function sampleActionMapping(mapping: CharacterActionSourceMapping, eventStartMs: number, shotTimeMs: number): CharacterActionSourceSample {
  const clock = mapping.usesAuthoredSource ? exactFrameClock : (timeMs: number) => timeMs;
  const elapsedMs = Math.max(0, clock(shotTimeMs) - clock(eventStartMs));
  const startFrame = mapping.sourceStartFrameIndex;
  const start = clock(mapping.sourceStartMs), end = clock(mapping.sourceEndMs);
  const passDurationMs = mapping.passDurationMs;
  const passes = mapping.loop ? mapping.loopCount ?? Number.POSITIVE_INFINITY : 1;
  const progressed = elapsedMs / passDurationMs;
  const holding = progressed + 1e-10 >= passes;
  const loopIndex = mapping.loop ? Math.min(Math.floor(progressed + 1e-10), passes - 1) : 0;
  const passElapsedMs = holding ? passDurationMs : Math.max(0, elapsedMs - loopIndex * passDurationMs);
  const lastEditable = clock(frameTimeMs(mapping.lastEditableFrameIndex));
  const rawSourceTimeMs = mapping.reverse
    ? Math.max(start, lastEditable - passElapsedMs * mapping.playbackRate)
    : Math.min(mapping.loop ? holding ? lastEditable : end - 1e-6 : end, start + passElapsedMs * mapping.playbackRate);
  const nearestFrame = Math.round(rawSourceTimeMs / FRAME_MS + 1e-10);
  const continuousSourceTimeMs = mapping.usesAuthoredSource ? savedFrameClock(rawSourceTimeMs) : rawSourceTimeMs;
  let sourceFrameIndex = Math.min(nearestFrame, mapping.lastEditableFrameIndex);
  sourceFrameIndex = Math.max(startFrame, sourceFrameIndex);
  return {
    mapping,
    elapsedMs,
    loopIndex,
    holding,
    ...(holding && mapping.sourceEndBehavior === 'release' ? { released: true } : {}),
    continuousSourceTimeMs,
    sourceFrameIndex,
    sourceFrameTimeMs: frameTimeMs(sourceFrameIndex),
  };
}

function isPastSourceEnd(mapping: CharacterActionSourceMapping, timeMs: number) {
  return mapping.loop || mapping.reverse ? timeMs >= mapping.sourceEndMs : timeMs > mapping.sourceEndMs;
}

/** Source -> Shot inverse for display markers and cross-cycle diagnostics. */
export function resolveShotTimeForCharacterActionSource(
  event: Pick<CharacterActionEvent, 'startMs' | 'endMs'>,
  mapping: CharacterActionSourceMapping,
  sourceTimeMs: number,
  loopIndex = 0,
): CharacterActionSourceShotTime | null {
  if (!Number.isFinite(sourceTimeMs) || !Number.isInteger(loopIndex) || loopIndex < 0) return null;
  if (sourceTimeMs < mapping.sourceStartMs || (!mapping.loop && loopIndex !== 0) ||
      (mapping.loopCount !== undefined && loopIndex >= mapping.loopCount)) return null;
  // A non-loop may display its terminal source pose during a hold, but
  // neither a loop nor an event owns its exclusive Shot end boundary.
  if (isPastSourceEnd(mapping, sourceTimeMs)) return null;
  const clock = mapping.usesAuthoredSource ? exactFrameClock : (timeMs: number) => timeMs;
  const eventEnd = clock(event.endMs);
  const passStart = clock(event.startMs) + loopIndex * mapping.passDurationMs;
  const passEnd = mapping.loop || mapping.sourceEndBehavior === 'release'
    ? Math.min(eventEnd, passStart + mapping.passDurationMs) : eventEnd;
  const exact = passStart + (mapping.reverse
    ? clock(frameTimeMs(mapping.lastEditableFrameIndex)) - clock(sourceTimeMs)
    : clock(sourceTimeMs) - clock(mapping.sourceStartMs)) / mapping.playbackRate;
  // Reject trimmed source keys before trying the nearest saved Shot sample.
  if (exact < passStart - 1e-8 || exact >= passEnd - 1e-8) return null;
  // Preserve the displayed offset of a saved source key within its pass.
  // Only the pass start is projected from the precise clock; its rounded
  // duration is never accumulated. Recheck the proposed marker by playback.
  const savedPassStart = mapping.usesAuthoredSource ? savedFrameClock(passStart) : passStart;
  const sourceDelta = mapping.reverse ? frameTimeMs(mapping.lastEditableFrameIndex) - sourceTimeMs
    : sourceTimeMs - mapping.sourceStartMs;
  const closest = Math.max(Math.ceil(passStart - 1e-8), Math.round(savedPassStart + sourceDelta / mapping.playbackRate));
  const frame = sourceFrameIndexForMs(sourceTimeMs);
  for (const shotTimeMs of new Set([closest, closest + 1, closest - 1, Math.round(exact)])) {
    if (shotTimeMs < event.startMs || shotTimeMs >= event.endMs) continue;
    const sample = sampleActionMapping(mapping, event.startMs, shotTimeMs);
    if (sample.loopIndex === loopIndex && !sample.released && sample.sourceFrameIndex === frame)
      return { shotTimeMs, loopIndex };
  }
  return null;
}

/** Sorted distinct source frame times that carry a key for `partId` inside `mapping`. */
export type CharacterActionSourceTarget = string | { readonly boneId: string };

export function characterActionSourceKeyFrameTimes(
  action: LayeredCharacterAction,
  partId: CharacterActionSourceTarget,
  mapping: CharacterActionSourceMapping,
  property?: LayeredCharacterAction['tracks'][number]['property'],
): number[] {
  return [
    ...new Set(
      (typeof partId === 'string' ? action.tracks.filter(track => track.partId === partId)
        : (action.boneTracks ?? []).filter(track => track.boneId === partId.boneId))
        .filter(track => property === undefined || track.property === property)
        .flatMap((track) => track.keys.map((key) => key.timeMs))
        .filter((timeMs) =>
          timeMs >= mapping.sourceStartMs &&
          !isPastSourceEnd(mapping, timeMs)),
    ),
  ].sort((left, right) => left - right);
}

/** Shot projection of one persisted source frame, or null when not visible. */
export function characterActionSourceFrameShotTime(
  event: Pick<CharacterActionEvent, 'startMs' | 'endMs'>,
  mapping: CharacterActionSourceMapping,
  sourceFrameIndex: number,
  loopIndex = 0,
): number | null {
  if (!Number.isInteger(sourceFrameIndex)) return null;
  const frameTime = frameTimeMs(sourceFrameIndex);
  return resolveShotTimeForCharacterActionSource(event, mapping, frameTime, loopIndex)?.shotTimeMs ?? null;
}

export interface CharacterActionSourceKeyGroupShiftPreview {
  readonly sourceDeltaFrames: number;
  readonly anchorSourceFrameTimeMs: number;
  readonly previewSourceFrameTimesByOrigin: ReadonlyMap<number, number>;
  readonly previewShotTimesByOrigin: ReadonlyMap<number, number>;
}

/**
 * #1506 F7: drag preview for source keys whose Shot display is only a
 * projection. The requested Shot pixel delta is converted into whole SOURCE
 * frames through the playback rate, clamped against unselected source keys and
 * the editable source window, then projected back onto Shot times for display.
 * No display-time snapping touches the authored source frame.
 */
export function previewCharacterActionSourceKeyGroupShift(input: {
  readonly event: Pick<CharacterActionEvent, 'startMs' | 'endMs'>;
  readonly mapping: CharacterActionSourceMapping;
  readonly loopIndex: number;
  readonly fromShotTimesMs: readonly number[];
  readonly fromSourceFrameTimesMs: readonly number[];
  readonly anchorShotTimeMs: number;
  readonly unselectedSourceFrameTimesMs: readonly number[];
  readonly deltaPx: number;
  readonly pixelsPerMs: number;
}): CharacterActionSourceKeyGroupShiftPreview {
  const {
    event,
    mapping,
    loopIndex,
    fromShotTimesMs,
    fromSourceFrameTimesMs,
    anchorShotTimeMs,
    unselectedSourceFrameTimesMs,
    deltaPx,
    pixelsPerMs,
  } = input;
  const noopSource = new Map<number, number>();
  const noopShot = new Map<number, number>();
  for (let index = 0; index < fromShotTimesMs.length; index += 1) {
    const shotTimeMs = fromShotTimesMs[index]!;
    noopShot.set(shotTimeMs, shotTimeMs);
    const sourceTimeMs = fromSourceFrameTimesMs[index];
    if (sourceTimeMs !== undefined) noopSource.set(shotTimeMs, sourceTimeMs);
  }
  const anchorSourceTimeMs = fromSourceFrameTimesMs[fromShotTimesMs.indexOf(anchorShotTimeMs)];
  if (
    fromShotTimesMs.length === 0 ||
    fromShotTimesMs.length !== fromSourceFrameTimesMs.length ||
    anchorSourceTimeMs === undefined ||
    !Number.isFinite(deltaPx) ||
    !Number.isFinite(pixelsPerMs) ||
    pixelsPerMs <= 0
  ) {
    return {
      sourceDeltaFrames: 0,
      anchorSourceFrameTimeMs: anchorSourceTimeMs ?? 0,
      previewSourceFrameTimesByOrigin: noopSource,
      previewShotTimesByOrigin: noopShot,
    };
  }

  const fromFrames = fromSourceFrameTimesMs.map((timeMs) =>
    characterActionSourceFrameIndexForTimeMs(timeMs));
  const anchorFrame = characterActionSourceFrameIndexForTimeMs(anchorSourceTimeMs);
  // The 0 ms seed key is never a drag target.
  if (fromFrames.some((frame) => frame <= 0)) {
    return {
      sourceDeltaFrames: 0,
      anchorSourceFrameTimeMs: anchorSourceTimeMs,
      previewSourceFrameTimesByOrigin: noopSource,
      previewShotTimesByOrigin: noopShot,
    };
  }
  const unselectedFrames = [...new Set(
    unselectedSourceFrameTimesMs.map((timeMs) => characterActionSourceFrameIndexForTimeMs(timeMs)),
  )].sort((left, right) => left - right);
  const minSourceFrame = Math.max(1, mapping.sourceStartFrameIndex);
  let minDeltaFrames = -Infinity;
  let maxDeltaFrames = Infinity;
  for (const currentFrame of fromFrames) {
    let previousFrame = 0;
    let nextFrame: number | null = null;
    for (const candidate of unselectedFrames) {
      if (candidate < currentFrame) previousFrame = candidate;
      else if (candidate > currentFrame) {
        nextFrame = candidate;
        break;
      }
    }
    minDeltaFrames = Math.max(minDeltaFrames, Math.max(minSourceFrame, previousFrame + 1) - currentFrame);
    maxDeltaFrames = Math.min(
      maxDeltaFrames,
      Math.min(mapping.lastEditableFrameIndex, nextFrame === null ? Infinity : nextFrame - 1) - currentFrame,
    );
  }
  if (maxDeltaFrames < minDeltaFrames) {
    return {
      sourceDeltaFrames: 0,
      anchorSourceFrameTimeMs: anchorSourceTimeMs,
      previewSourceFrameTimesByOrigin: noopSource,
      previewShotTimesByOrigin: noopShot,
    };
  }
  const requestedSourceDeltaFrames = Math.round(
    (deltaPx / pixelsPerMs) * mapping.playbackRate * (mapping.reverse ? -1 : 1) * TIMELINE_FPS / 1_000,
  );
  const sourceDeltaFrames = Math.max(
    minDeltaFrames,
    Math.min(maxDeltaFrames, requestedSourceDeltaFrames),
  );
  const previewSource = new Map<number, number>();
  const previewShot = new Map<number, number>();
  fromShotTimesMs.forEach((shotTimeMs, index) => {
    const currentFrame = fromFrames[index]!;
    const targetFrameTimeMs = frameTimeMs(currentFrame + sourceDeltaFrames);
    previewSource.set(shotTimeMs, targetFrameTimeMs);
    const projected = characterActionSourceFrameShotTime(event, mapping, currentFrame + sourceDeltaFrames, loopIndex);
    previewShot.set(
      shotTimeMs,
      projected ?? Math.round(
        shotTimeMs + (sourceDeltaFrames * (1_000 / TIMELINE_FPS)) / mapping.playbackRate,
      ),
    );
  });
  return {
    sourceDeltaFrames,
    anchorSourceFrameTimeMs: frameTimeMs(anchorFrame + sourceDeltaFrames),
    previewSourceFrameTimesByOrigin: previewSource,
    previewShotTimesByOrigin: previewShot,
  };
}
