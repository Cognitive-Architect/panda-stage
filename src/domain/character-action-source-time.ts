import {
  CHARACTER_ACTION_SOURCE_MAX_RATE,
  CHARACTER_ACTION_SOURCE_MIN_RATE,
} from './constants';
import { evaluateAnimationTrackAtTime } from './evaluate-animation-core';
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
 * - Only positive playback rates are accepted; there is no reverse playback.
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
  /** Shot milliseconds one full source pass covers. */
  readonly passDurationMs: number;
  readonly lineage: CharacterActionSourceLineage;
  /** True when any additive source field is authored on the event. */
  readonly usesAuthoredSource: boolean;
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
  return extent;
}

function eventHasAuthoredSource(
  event: Pick<CharacterActionEvent, 'sourceStartMs' | 'sourceEndMs' | 'playbackRate' | 'loop'>,
): boolean {
  return (
    event.sourceStartMs !== undefined ||
    event.sourceEndMs !== undefined ||
    event.playbackRate !== undefined ||
    event.loop !== undefined
  );
}

function sourceFrameIndexForMs(timeMs: number): number {
  return Math.round((timeMs * TIMELINE_FPS) / 1_000);
}

/**
 * Normalize the event's optional additive fields against the referenced action.
 * Unsupported mappings are reported instead of guessed so callers can degrade.
 */
export function resolveCharacterActionSourceMapping(
  event: Pick<
    CharacterActionEvent,
    'startMs' | 'endMs' | 'sourceStartMs' | 'sourceEndMs' | 'playbackRate' | 'loop'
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
      mapping: {
        sourceStartMs: 0,
        sourceEndMs: eventDurationMs,
        playbackRate: 1,
        loop: false,
        passDurationMs: eventDurationMs,
        lineage: 'legacy',
        usesAuthoredSource: false,
      },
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
  const spanMs = sourceEndMs - sourceStartMs;
  const passDurationMs = spanMs / playbackRate;
  if (!(passDurationMs > 0)) {
    return { supported: false, reason: '源片段时长非法。' };
  }
  return {
    supported: true,
    mapping: {
      sourceStartMs,
      sourceEndMs,
      playbackRate,
      loop,
      passDurationMs,
      lineage: 'authored',
      usesAuthoredSource: true,
    },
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
    'startMs' | 'endMs' | 'sourceStartMs' | 'sourceEndMs' | 'playbackRate' | 'loop'
  >,
  action: LayeredCharacterAction,
  shotTimeMs: number,
): CharacterActionSourceSample | null {
  const resolved = resolveCharacterActionSourceMapping(event, action);
  if (!resolved.supported) return null;
  const { mapping } = resolved;
  const elapsedMs = Math.max(0, shotTimeMs - event.startMs);
  const passDurationMs = mapping.passDurationMs;
  const loopIndex = mapping.loop
    ? Math.floor(elapsedMs / passDurationMs)
    : 0;
  const passElapsedMs = mapping.loop
    ? elapsedMs - loopIndex * passDurationMs
    : Math.min(elapsedMs, passDurationMs);
  const holding = !mapping.loop && elapsedMs >= passDurationMs;
  const spanMs = mapping.sourceEndMs - mapping.sourceStartMs;
  const continuousSourceTimeMs = mapping.loop
    ? mapping.sourceStartMs + Math.min(spanMs - 1e-6, Math.max(0, passElapsedMs * mapping.playbackRate))
    : holding
      ? mapping.sourceEndMs
      : mapping.sourceStartMs + passElapsedMs * mapping.playbackRate;
  const startFrame = sourceFrameIndexForMs(mapping.sourceStartMs);
  const endFrameExact = (mapping.sourceEndMs * TIMELINE_FPS) / 1_000;
  let sourceFrameIndex: number;
  if (holding) {
    // The held pose is the value exactly at the exclusive end, so the terminal
    // frame at/inside the end is the editable frame for the hold.
    sourceFrameIndex = Math.floor(endFrameExact + 1e-9);
  } else if (mapping.loop) {
    // Half-open loop: the terminal frame exactly at the end is never sampled;
    // clamp to the last frame strictly before the boundary.
    sourceFrameIndex = Math.min(
      sourceFrameIndexForMs(continuousSourceTimeMs),
      Math.ceil(endFrameExact - 1e-9) - 1,
    );
  } else {
    sourceFrameIndex = Math.min(
      sourceFrameIndexForMs(continuousSourceTimeMs),
      Math.floor(endFrameExact + 1e-9),
    );
  }
  sourceFrameIndex = Math.max(startFrame, sourceFrameIndex);
  return {
    mapping,
    elapsedMs,
    loopIndex,
    holding,
    continuousSourceTimeMs,
    sourceFrameIndex,
    sourceFrameTimeMs: frameTimeMs(sourceFrameIndex),
  };
}

/** Source -> Shot inverse for display markers and cross-cycle diagnostics. */
export function resolveShotTimeForCharacterActionSource(
  event: Pick<CharacterActionEvent, 'startMs' | 'endMs'>,
  mapping: CharacterActionSourceMapping,
  sourceTimeMs: number,
  loopIndex = 0,
): CharacterActionSourceShotTime | null {
  if (!Number.isFinite(sourceTimeMs) || !Number.isInteger(loopIndex) || loopIndex < 0) return null;
  if (sourceTimeMs < mapping.sourceStartMs || sourceTimeMs > mapping.sourceEndMs) return null;
  const shotTimeMs = Math.round(
    event.startMs +
      (sourceTimeMs - mapping.sourceStartMs) / mapping.playbackRate +
      loopIndex * mapping.passDurationMs,
  );
  if (shotTimeMs < event.startMs || shotTimeMs >= event.endMs) return null;
  return { shotTimeMs, loopIndex };
}

/** Every visible Shot occurrence of one source time inside the event. */
export function characterActionSourceShotTimes(
  event: Pick<CharacterActionEvent, 'startMs' | 'endMs'>,
  mapping: CharacterActionSourceMapping,
  sourceTimeMs: number,
): CharacterActionSourceShotTime[] {
  const times: CharacterActionSourceShotTime[] = [];
  const limit = mapping.loop
    ? Math.ceil((event.endMs - event.startMs) / mapping.passDurationMs) + 1
    : 1;
  for (let loopIndex = 0; loopIndex < Math.max(1, limit); loopIndex += 1) {
    const resolved = resolveShotTimeForCharacterActionSource(event, mapping, sourceTimeMs, loopIndex);
    if (resolved) times.push(resolved);
  }
  return times;
}

/** Sorted distinct source frame times that carry a key for `partId` inside `mapping`. */
export function characterActionSourceKeyFrameTimes(
  action: LayeredCharacterAction,
  partId: string,
  mapping: CharacterActionSourceMapping,
): number[] {
  return [
    ...new Set(
      action.tracks
        .filter((track) => track.partId === partId)
        .flatMap((track) => track.keys.map((key) => key.timeMs))
        .filter((timeMs) => timeMs >= mapping.sourceStartMs && timeMs < mapping.sourceEndMs),
    ),
  ].sort((left, right) => left - right);
}

/** Evaluate one source-local property track through the shared core evaluator. */
export function evaluateCharacterActionSourceTrack(
  track: LayeredCharacterAction['tracks'][number],
  sourceTimeMs: number,
): number {
  return evaluateAnimationTrackAtTime(track, Math.max(0, Math.round(sourceTimeMs)));
}
