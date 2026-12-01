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
 * - Only positive playback rates are accepted; direction is a separate
 *   `reverse` flag (#1523) so a rate and a direction can never contradict.
 * - Loop ranges are half-open `[sourceStartMs, sourceEndMs)`. A reversed pass
 *   starts on the last editable source frame and walks back to the window start.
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
  /** Sample the source window from its end towards its start (#1523). */
  readonly reverse: boolean;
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

/**
 * Last authored time of the referenced action source (its terminal key). Part
 * and Bone tracks share one source clock (#1532), so the extent is the maximum
 * terminal time over both target types.
 */
export function characterActionSourceExtentMs(action: LayeredCharacterAction): number {
  let extent = 0;
  for (const track of [...action.tracks, ...(action.boneTracks ?? [])]) {
    const last = track.keys.at(-1);
    if (last && last.timeMs > extent) extent = last.timeMs;
  }
  return extent;
}

function eventHasAuthoredSource(
  event: Pick<CharacterActionEvent, 'sourceStartMs' | 'sourceEndMs' | 'playbackRate' | 'loop' | 'reverse'>,
): boolean {
  return (
    event.sourceStartMs !== undefined ||
    event.sourceEndMs !== undefined ||
    event.playbackRate !== undefined ||
    event.loop !== undefined ||
    event.reverse === true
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
    lastEditableFrameIndex: base.loop
      ? Math.max(sourceStartFrameIndex, sourceEndFrameIndex - 1)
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
    'startMs' | 'endMs' | 'sourceStartMs' | 'sourceEndMs' | 'playbackRate' | 'loop' | 'reverse'
  >,
  action: LayeredCharacterAction,
): CharacterActionSourceMappingResult {
  const eventDurationMs = event.endMs - event.startMs;
  const extentMs = characterActionSourceExtentMs(action);
  const authored = eventHasAuthoredSource(event);
  const sourceStartMs = event.sourceStartMs ?? 0;
  const playbackRate = event.playbackRate ?? 1;
  const loop = event.loop === true;
  const reverse = event.reverse === true;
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
        reverse: false,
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
  const spanMs = sourceEndMs - sourceStartMs;
  const passDurationMs = spanMs / playbackRate;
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
      reverse,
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
    'startMs' | 'endMs' | 'sourceStartMs' | 'sourceEndMs' | 'playbackRate' | 'loop' | 'reverse'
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
  const travelledMs = passElapsedMs * mapping.playbackRate;
  const continuousSourceTimeMs = holding
    // A reversed pass holds the window start; a forward pass holds its end.
    ? (mapping.reverse ? mapping.sourceStartMs : mapping.sourceEndMs)
    : mapping.loop
      ? mapping.reverse
        // A reversed half-open pass starts just inside the exclusive end, so the
        // terminal frame is never revisited at the cycle boundary.
        ? mapping.sourceEndMs - Math.max(1e-6, Math.min(spanMs - 1e-6, Math.max(0, travelledMs)))
        : mapping.sourceStartMs + Math.min(spanMs - 1e-6, Math.max(0, travelledMs))
      : mapping.reverse
        ? mapping.sourceEndMs - travelledMs
        : mapping.sourceStartMs + travelledMs;
  const startFrame = mapping.sourceStartFrameIndex;
  let sourceFrameIndex: number;
  if (holding) {
    // The held pose is the terminal pose of the pass, so the persisted terminal
    // frame (`sourceEndFrameIndex`, e.g. frame 2 = 83ms) stays editable forward,
    // and the window start frame stays editable in reverse.
    sourceFrameIndex = mapping.reverse ? startFrame : mapping.sourceEndFrameIndex;
  } else if (mapping.loop) {
    // Half-open loop: the persisted terminal frame is never authored; clamp to
    // the last frame strictly before the boundary (frame 0 for a 42ms end).
    sourceFrameIndex = Math.min(
      sourceFrameIndexForMs(continuousSourceTimeMs),
      mapping.lastEditableFrameIndex,
    );
  } else {
    sourceFrameIndex = Math.min(
      sourceFrameIndexForMs(continuousSourceTimeMs),
      mapping.sourceEndFrameIndex,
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

/**
 * Source -> Shot inverse for display markers and cross-cycle diagnostics.
 *
 * Forward loops stay half-open `[sourceStartMs, sourceEndMs)`: the source start
 * projects onto the cycle start and the exclusive end has no occurrence.
 *
 * A REVERSED loop pass samples the source clock inside `(sourceStartMs,
 * sourceEndMs]`: it starts just inside the exclusive end and reaches the window
 * start only at the pass boundary, which the NEXT cycle owns (and which samples
 * the END). The inverse therefore maps the reversed window start onto the last
 * integer Shot millisecond of the pass that still samples the start frame
 * instead of onto the opposite-end boundary instant.
 *
 * Editable source frames are the persisted 24 fps indexes in the window; the
 * continuous sample a frame projects onto may sit up to one frame away from the
 * exact frame time. A projection is therefore only an addressable occurrence of
 * the authored source key, never a re-quantization of its time. When the event
 * end truncates the final pass before that in-pass instant, the projection is
 * null: the source start really is not sampled there.
 */
export function resolveShotTimeForCharacterActionSource(
  event: Pick<CharacterActionEvent, 'startMs' | 'endMs'>,
  mapping: CharacterActionSourceMapping,
  sourceTimeMs: number,
  loopIndex = 0,
): CharacterActionSourceShotTime | null {
  if (!Number.isFinite(sourceTimeMs) || !Number.isInteger(loopIndex) || loopIndex < 0) return null;
  if (sourceTimeMs < mapping.sourceStartMs) return null;
  // A non-loop event exposes its terminal hold at the exclusive end; a
  // half-open loop never owns the end boundary (it belongs to the next cycle).
  if (mapping.loop ? sourceTimeMs >= mapping.sourceEndMs : sourceTimeMs > mapping.sourceEndMs) {
    return null;
  }
  let shotTimeMs = Math.round(
    event.startMs +
      (mapping.reverse
        ? (mapping.sourceEndMs - sourceTimeMs) / mapping.playbackRate
        : (sourceTimeMs - mapping.sourceStartMs) / mapping.playbackRate) +
      loopIndex * mapping.passDurationMs,
  );
  if (mapping.reverse && mapping.loop) {
    // Rounding can also cross the boundary for a source time within half a Shot
    // millisecond of the window start; pull it back inside the pass so it never
    // becomes the instant that samples the opposite end.
    const passEndMs = event.startMs + (loopIndex + 1) * mapping.passDurationMs;
    if (shotTimeMs >= passEndMs) shotTimeMs = Math.ceil(passEndMs) - 1;
  }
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
        .filter((timeMs) =>
          timeMs >= mapping.sourceStartMs &&
          (mapping.loop ? timeMs < mapping.sourceEndMs : timeMs <= mapping.sourceEndMs)),
    ),
  ].sort((left, right) => left - right);
}

/** #1534 the same source key times for one Bone track address. */
export function characterActionSourceBoneKeyFrameTimes(
  action: LayeredCharacterAction,
  boneId: string,
  mapping: CharacterActionSourceMapping,
): number[] {
  return [
    ...new Set(
      (action.boneTracks ?? [])
        .filter((track) => track.boneId === boneId)
        .flatMap((track) => track.keys.map((key) => key.timeMs))
        .filter((timeMs) =>
          timeMs >= mapping.sourceStartMs &&
          (mapping.loop ? timeMs < mapping.sourceEndMs : timeMs <= mapping.sourceEndMs)),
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
  if (mapping.loop ? frameTime >= mapping.sourceEndMs : frameTime > mapping.sourceEndMs) {
    return null;
  }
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
 *
 * #1528 R05: a reversed mapping consumes the source clock opposite to the Shot
 * clock, so the requested source delta is negated (a rightward Shot drag moves
 * the source frame left) before the same clamp is applied. The fallback Shot
 * delta used when a target frame has no projection mirrors the source delta
 * through the rate in both directions.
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
  // A reversed pass consumes the source clock opposite to the Shot clock: a
  // rightward Shot drag moves the SOURCE frame left, so the requested delta is
  // negated before the source-frame clamp (#1528 R05). Forward is unchanged.
  const requestedSourceDeltaFrames = Math.round(
    (deltaPx / pixelsPerMs) * mapping.playbackRate * TIMELINE_FPS / 1_000 *
      (mapping.reverse ? -1 : 1),
  );
  const sourceDeltaFrames = Math.max(
    minDeltaFrames,
    Math.min(maxDeltaFrames, requestedSourceDeltaFrames),
  );
  const shotDeltaMs = (sourceDeltaFrames * (1_000 / TIMELINE_FPS)) / mapping.playbackRate;
  const previewShotDeltaMs = mapping.reverse ? -shotDeltaMs : shotDeltaMs;
  const previewSource = new Map<number, number>();
  const previewShot = new Map<number, number>();
  fromShotTimesMs.forEach((shotTimeMs, index) => {
    const currentFrame = fromFrames[index]!;
    const targetFrameTimeMs = frameTimeMs(currentFrame + sourceDeltaFrames);
    previewSource.set(shotTimeMs, targetFrameTimeMs);
    const projected = characterActionSourceFrameShotTime(event, mapping, currentFrame + sourceDeltaFrames, loopIndex);
    previewShot.set(
      shotTimeMs,
      projected ?? Math.round(shotTimeMs + previewShotDeltaMs),
    );
  });
  return {
    sourceDeltaFrames,
    anchorSourceFrameTimeMs: frameTimeMs(anchorFrame + sourceDeltaFrames),
    previewSourceFrameTimesByOrigin: previewSource,
    previewShotTimesByOrigin: previewShot,
  };
}

/** Evaluate one source-local property track through the shared core evaluator. */
export function evaluateCharacterActionSourceTrack(
  track: LayeredCharacterAction['tracks'][number],
  sourceTimeMs: number,
): number {
  return evaluateAnimationTrackAtTime(track, Math.max(0, Math.round(sourceTimeMs)));
}
