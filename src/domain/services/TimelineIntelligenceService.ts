import {
  CHARACTER_ACTION_SOURCE_MAX_RATE,
  CHARACTER_ACTION_SOURCE_MIN_RATE,
  SHOT_MIN_DURATION_MS,
} from '../constants';
import {
  ProjectSchema,
  RecurringPerformanceRuleSchema,
  type AnimationKey,
  type AnimationTargetRef,
  type AudioClip,
  type CharacterActionEvent,
  type Project,
  type RecurringPerformanceRule,
  type Shot,
  type ShotRetainedBeyondDuration,
  type TimelineEvent,
} from '../models';
import { frameIndexForTimeMs, frameTimeMs } from '../timeline/frame-grid';
import { followDialogueAnchors } from './DialogueAnchorService';

function quantizeFrame(timeMs: number): number {
  return frameTimeMs(frameIndexForTimeMs(timeMs));
}

function sameTargetRef(a: AnimationTargetRef, b: AnimationTargetRef): boolean {
  if (a.kind !== b.kind || a.layerId !== b.layerId) return false;
  if (a.kind === 'character-part' && b.kind === 'character-part') return a.partId === b.partId;
  if (a.kind === 'character-bone' && b.kind === 'character-bone') return a.boneId === b.boneId;
  if (a.kind === 'character-node' && b.kind === 'character-node') return a.nodeId === b.nodeId;
  return true;
}

export type RippleScope =
  | { readonly kind: 'whole-shot' }
  | {
      readonly kind: 'tracks';
      readonly layerIds?: readonly string[];
      readonly includeDialogues?: boolean;
      readonly includeStandaloneAudio?: boolean;
      readonly includeCamera?: boolean;
    };

export interface RippleRangeEditInput {
  readonly shotId: string;
  readonly action: 'insert-gap' | 'delete-range' | 'close-gap';
  readonly startMs: number;
  readonly durationMs: number;
  readonly scope?: RippleScope;
  /** Default true: independent BGM clips (`role === 'bgm'`) stay untouched (Q47/U10). */
  readonly protectBgm?: boolean;
  /** Optional already-moved IDs to prevent double-shifting anchored items. */
  readonly alreadyMovedEventIds?: ReadonlySet<string>;
  readonly alreadyMovedDialogueIds?: ReadonlySet<string>;
}

export interface RippleRangeEditResult {
  readonly project: Project;
  readonly movedEventIds: readonly string[];
  readonly removedEventIds: readonly string[];
  readonly movedDialogueIds: readonly string[];
  readonly movedAudioClipIds: readonly string[];
  readonly protectedBgmIds: readonly string[];
  readonly movedCameraKeys: number;
  readonly movedMotionKeys: number;
}

/**
 * Q46/Q47/Q50: Scoped ripple insert-gap, delete-range, and close-gap covering
 * events, dialogues, linked & standalone audio (protecting BGM by default),
 * camera keys/overrides, layer motion keys, depthKeys, and parentKeys.
 */
export function applyRippleRangeEdit(
  rawProject: Project,
  input: RippleRangeEditInput,
  now: () => Date = () => new Date(),
): RippleRangeEditResult {
  const project = ProjectSchema.parse(rawProject);
  const shot = project.shots.find((candidate) => candidate.id === input.shotId);
  if (!shot) throw new Error('目标镜头不存在。');

  const startMs = Math.round(input.startMs);
  const durationMs = Math.round(input.durationMs);
  if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(durationMs) || startMs < 0 || durationMs <= 0) {
    throw new Error('波纹编辑需要合法的非负起点和正时长。');
  }
  const endMs = startMs + durationMs;
  const deltaMs = input.action === 'insert-gap' ? durationMs : -durationMs;
  const scope: RippleScope = input.scope ?? { kind: 'whole-shot' };
  const protectBgm = input.protectBgm ?? true;

  const isLayerInScope = (layerId: string): boolean => {
    if (scope.kind === 'whole-shot') return true;
    return Boolean(scope.layerIds?.includes(layerId));
  };
  const includeDialogues = scope.kind === 'whole-shot' || Boolean(scope.includeDialogues);
  const includeStandaloneAudio =
    scope.kind === 'whole-shot' || Boolean(scope.includeStandaloneAudio);
  const includeCamera = scope.kind === 'whole-shot' || Boolean(scope.includeCamera);

  // Q47: Verify no affected layer in scope is locked before modifying anything.
  for (const layer of shot.layers) {
    if (!isLayerInScope(layer.id) || !layer.locked) continue;
    const hasAffectedEvent = shot.timelineEvents.some(
      (event) =>
        event.layerId === layer.id &&
        !input.alreadyMovedEventIds?.has(event.id) &&
        event.endMs > startMs,
    );
    const hasAffectedKeys =
      (layer.shotMotion?.tracks.some((t) => t.keys.some((k) => k.timeMs >= startMs && k.timeMs > 0)) ?? false) ||
      (layer.depthKeys?.some((k) => k.timeMs >= startMs) ?? false) ||
      (layer.parentKeys?.some((k) => k.timeMs >= startMs) ?? false);
    if (hasAffectedEvent || hasAffectedKeys) {
      throw new Error(`图层“${layer.name}”已锁定，波纹操作已中止以保护同步关系。`);
    }
  }

  const movedEventIds: string[] = [];
  const removedEventIds: string[] = [];
  const movedDialogueIds: string[] = [];
  const movedAudioClipIds: string[] = [];
  const protectedBgmIds: string[] = [];
  let movedCameraKeys = 0;
  let movedMotionKeys = 0;

  // Compute required shot duration when inserting gap
  let nextDurationMs = shot.durationMs;
  if (input.action === 'insert-gap') {
    nextDurationMs = Math.max(shot.durationMs, shot.durationMs + durationMs);
  }

  // 1. Timeline events
  const nextEvents: TimelineEvent[] = [];
  for (const event of shot.timelineEvents) {
    if (!isLayerInScope(event.layerId) || input.alreadyMovedEventIds?.has(event.id)) {
      nextEvents.push(event);
      continue;
    }

    if (input.action === 'insert-gap') {
      if (event.startMs >= startMs) {
        movedEventIds.push(event.id);
        nextEvents.push({
          ...event,
          startMs: event.startMs + deltaMs,
          endMs: event.endMs + deltaMs,
        });
      } else if (event.startMs < startMs && event.endMs > startMs) {
        // Crossing cut: extend endMs cleanly for range events
        movedEventIds.push(event.id);
        nextEvents.push({ ...event, endMs: event.endMs + deltaMs });
      } else {
        nextEvents.push(event);
      }
      continue;
    }

    // delete-range or close-gap: [startMs, endMs)
    if (event.endMs <= startMs && !(event.startMs === event.endMs && event.startMs >= startMs)) {
      nextEvents.push(event);
    } else if (event.startMs >= endMs) {
      movedEventIds.push(event.id);
      nextEvents.push({
        ...event,
        startMs: event.startMs + deltaMs,
        endMs: event.endMs + deltaMs,
      });
    } else if (input.action === 'close-gap') {
      // close-gap only closes empty time; overlapping content is rejected
      throw new Error(`区间 [${startMs}ms, ${endMs}ms] 内存在事件，不能直接闭合空隙。`);
    } else if (event.startMs >= startMs && event.endMs <= endMs) {
      // Wholly inside deleted range
      removedEventIds.push(event.id);
    } else if (event.startMs < startMs && event.endMs > endMs) {
      // Spans across entire deleted range: shorten by durationMs
      movedEventIds.push(event.id);
      nextEvents.push({ ...event, endMs: event.endMs + deltaMs });
    } else if (event.startMs < startMs && event.endMs > startMs) {
      // Tail overlaps deleted range: trim right edge to startMs
      movedEventIds.push(event.id);
      nextEvents.push({ ...event, endMs: startMs });
    } else {
      // Head overlaps deleted range: trim left edge and shift to startMs
      const remaining = event.endMs - endMs;
      if (remaining > 0) {
        movedEventIds.push(event.id);
        nextEvents.push({ ...event, startMs, endMs: startMs + remaining });
      } else {
        removedEventIds.push(event.id);
      }
    }
  }

  // 2. Dialogues & linked dialogue audio clips
  const dialogueLinkedClipIds = new Set<string>();
  for (const dialogue of shot.dialogues) {
    if (dialogue.audioClipId) dialogueLinkedClipIds.add(dialogue.audioClipId);
  }
  const removedClipIds = new Set<string>();
  const shiftedDialogueClipDelta = new Map<string, { startMs: number; endMs: number }>();

  const nextDialogues: Shot['dialogues'] = [];
  for (const dialogue of shot.dialogues) {
    if (!includeDialogues || input.alreadyMovedDialogueIds?.has(dialogue.id)) {
      nextDialogues.push(dialogue);
      continue;
    }
    if (input.action === 'insert-gap') {
      if (dialogue.startMs >= startMs) {
        movedDialogueIds.push(dialogue.id);
        const updated = {
          ...dialogue,
          startMs: dialogue.startMs + deltaMs,
          endMs: dialogue.endMs + deltaMs,
        };
        if (dialogue.audioClipId) {
          shiftedDialogueClipDelta.set(dialogue.audioClipId, {
            startMs: updated.startMs,
            endMs: updated.endMs,
          });
        }
        nextDialogues.push(updated);
      } else {
        nextDialogues.push(dialogue);
      }
    } else if (dialogue.endMs <= startMs) {
      nextDialogues.push(dialogue);
    } else if (dialogue.startMs >= endMs) {
      movedDialogueIds.push(dialogue.id);
      const updated = {
        ...dialogue,
        startMs: dialogue.startMs + deltaMs,
        endMs: dialogue.endMs + deltaMs,
      };
      if (dialogue.audioClipId) {
        shiftedDialogueClipDelta.set(dialogue.audioClipId, {
          startMs: updated.startMs,
          endMs: updated.endMs,
        });
      }
      nextDialogues.push(updated);
    } else if (input.action === 'close-gap') {
      throw new Error(`区间 [${startMs}ms, ${endMs}ms] 内存在对白，不能直接闭合空隙。`);
    } else if (dialogue.startMs >= startMs && dialogue.endMs <= endMs) {
      if (dialogue.audioClipId) removedClipIds.add(dialogue.audioClipId);
    } else {
      nextDialogues.push(dialogue);
    }
  }

  // 3. Audio clips (linked dialogue clips + standalone SFX/BGM)
  const nextAudioClips: AudioClip[] = [];
  for (const clip of shot.audioClips) {
    if (removedClipIds.has(clip.id)) continue;

    if (dialogueLinkedClipIds.has(clip.id)) {
      const linked = shiftedDialogueClipDelta.get(clip.id);
      if (linked) {
        movedAudioClipIds.push(clip.id);
        const shift = linked.startMs - clip.startMs;
        nextAudioClips.push({
          ...clip,
          startMs: Math.max(0, clip.startMs + shift),
          endMs: Math.max(0, clip.endMs + shift),
        });
      } else {
        nextAudioClips.push(clip);
      }
      continue;
    }

    // Standalone audio
    if (protectBgm && clip.role === 'bgm') {
      protectedBgmIds.push(clip.id);
      nextAudioClips.push(clip);
      continue;
    }
    if (!includeStandaloneAudio) {
      nextAudioClips.push(clip);
      continue;
    }

    if (input.action === 'insert-gap') {
      if (clip.startMs >= startMs) {
        movedAudioClipIds.push(clip.id);
        nextAudioClips.push({
          ...clip,
          startMs: clip.startMs + deltaMs,
          endMs: clip.endMs + deltaMs,
        });
      } else {
        nextAudioClips.push(clip);
      }
    } else if (clip.endMs <= startMs) {
      nextAudioClips.push(clip);
    } else if (clip.startMs >= endMs) {
      movedAudioClipIds.push(clip.id);
      nextAudioClips.push({
        ...clip,
        startMs: clip.startMs + deltaMs,
        endMs: clip.endMs + deltaMs,
      });
    } else if (input.action === 'delete-range' && clip.startMs >= startMs && clip.endMs <= endMs) {
      // Remove standalone clip fully inside deleted range
    } else if (input.action === 'delete-range' && clip.startMs < startMs && clip.endMs > startMs) {
      movedAudioClipIds.push(clip.id);
      nextAudioClips.push({ ...clip, endMs: startMs });
    } else {
      nextAudioClips.push(clip);
    }
  }

  // 4. Camera keys & camera overrides
  let nextCamera = shot.camera;
  if (includeCamera && shot.camera) {
    const nextCamKeys = shot.camera.keys
      .filter((key) => {
        if (input.action === 'delete-range' && key.timeMs > 0 && key.timeMs >= startMs && key.timeMs < endMs) {
          return false;
        }
        return true;
      })
      .map((key) => {
        if (key.timeMs === 0) return key;
        if (input.action === 'insert-gap' && key.timeMs >= startMs) {
          movedCameraKeys += 1;
          return { ...key, timeMs: quantizeFrame(key.timeMs + deltaMs) };
        }
        if (input.action !== 'insert-gap' && key.timeMs >= endMs) {
          movedCameraKeys += 1;
          return { ...key, timeMs: Math.max(1, quantizeFrame(key.timeMs + deltaMs)) };
        }
        return key;
      })
      .sort((a, b) => a.timeMs - b.timeMs);

    const nextOverrides = shot.camera.overrides
      ?.filter((override) => {
        if (input.action === 'delete-range' && override.startMs >= startMs && override.endMs <= endMs) {
          return false;
        }
        return true;
      })
      .map((override) => {
        if (input.action === 'insert-gap' && override.startMs >= startMs) {
          return { ...override, startMs: override.startMs + deltaMs, endMs: override.endMs + deltaMs };
        }
        if (input.action !== 'insert-gap' && override.startMs >= endMs) {
          return { ...override, startMs: override.startMs + deltaMs, endMs: override.endMs + deltaMs };
        }
        return override;
      });

    nextCamera = {
      ...shot.camera,
      keys: nextCamKeys,
      ...(nextOverrides ? { overrides: nextOverrides } : {}),
    };
  }

  // 5. Layer motion keys, depthKeys, parentKeys
  const nextLayers = shot.layers.map((layer) => {
    if (!isLayerInScope(layer.id)) return layer;
    let layerChanged = false;
    let nextShotMotion = layer.shotMotion;

    if (layer.shotMotion) {
      const nextTracks = layer.shotMotion.tracks.map((track) => {
        let trackChanged = false;
        const nextKeys: AnimationKey[] = [];
        for (const key of track.keys) {
          if (key.timeMs === 0) {
            nextKeys.push(key);
            continue;
          }
          if (input.action === 'insert-gap') {
            if (key.timeMs >= startMs) {
              movedMotionKeys += 1;
              trackChanged = true;
              nextKeys.push({ ...key, timeMs: quantizeFrame(key.timeMs + deltaMs) });
            } else {
              nextKeys.push(key);
            }
          } else if (key.timeMs < startMs) {
            nextKeys.push(key);
          } else if (key.timeMs >= endMs) {
            movedMotionKeys += 1;
            trackChanged = true;
            nextKeys.push({ ...key, timeMs: quantizeFrame(key.timeMs + deltaMs) });
          } else if (input.action === 'delete-range') {
            trackChanged = true;
            // Dropped because inside deleted range
          } else {
            throw new Error(`区间 [${startMs}ms, ${endMs}ms] 内存在关键帧，不能直接闭合空隙。`);
          }
        }
        if (!trackChanged) return track;
        layerChanged = true;
        // Deduplicate any collided timestamp keeping the earlier key
        const byTime = new Map<number, AnimationKey>();
        for (const k of nextKeys.sort((a, b) => a.timeMs - b.timeMs)) {
          if (!byTime.has(k.timeMs)) byTime.set(k.timeMs, k);
        }
        return { ...track, keys: [...byTime.values()] };
      });
      if (layerChanged) {
        nextShotMotion = { ...layer.shotMotion, tracks: nextTracks };
      }
    }

    let nextDepthKeys = layer.depthKeys;
    if (layer.depthKeys?.length) {
      const mapped = layer.depthKeys
        .filter((k) => !(input.action === 'delete-range' && k.timeMs >= startMs && k.timeMs < endMs))
        .map((k) => {
          if (input.action === 'insert-gap' && k.timeMs >= startMs) {
            layerChanged = true;
            return { ...k, timeMs: quantizeFrame(k.timeMs + deltaMs) };
          }
          if (input.action !== 'insert-gap' && k.timeMs >= endMs) {
            layerChanged = true;
            return { ...k, timeMs: quantizeFrame(k.timeMs + deltaMs) };
          }
          return k;
        });
      nextDepthKeys = mapped.length > 0 ? (mapped as typeof layer.depthKeys) : undefined;
    }

    let nextParentKeys = layer.parentKeys;
    if (layer.parentKeys?.length) {
      const mapped = layer.parentKeys
        .filter((k) => !(input.action === 'delete-range' && k.timeMs >= startMs && k.timeMs < endMs))
        .map((k) => {
          if (input.action === 'insert-gap' && k.timeMs >= startMs) {
            layerChanged = true;
            return { ...k, timeMs: quantizeFrame(k.timeMs + deltaMs) };
          }
          if (input.action !== 'insert-gap' && k.timeMs >= endMs) {
            layerChanged = true;
            return { ...k, timeMs: quantizeFrame(k.timeMs + deltaMs) };
          }
          return k;
        });
      nextParentKeys = mapped.length > 0 ? mapped : undefined;
    }

    if (!layerChanged) return layer;
    const copy = { ...layer };
    if (nextShotMotion) copy.shotMotion = nextShotMotion;
    if (nextDepthKeys) copy.depthKeys = nextDepthKeys;
    else delete copy.depthKeys;
    if (nextParentKeys) copy.parentKeys = nextParentKeys;
    else delete copy.parentKeys;
    return copy;
  });

  // Update shot duration when shrinking via delete/close-gap if safe
  if (input.action !== 'insert-gap') {
    const contentMax = Math.max(
      SHOT_MIN_DURATION_MS,
      ...nextEvents.map((e) => e.endMs),
      ...nextDialogues.map((d) => d.endMs),
      ...nextAudioClips.map((c) => c.endMs),
      ...(nextCamera?.keys.map((k) => k.timeMs) ?? []),
      ...(nextCamera?.overrides?.map((o) => o.endMs) ?? []),
      ...nextLayers.flatMap((l) => [
        ...(l.shotMotion?.tracks.flatMap((t) => t.keys.map((k) => k.timeMs)) ?? []),
        ...(l.depthKeys?.map((k) => k.timeMs) ?? []),
        ...(l.parentKeys?.map((k) => k.timeMs) ?? []),
      ]),
    );
    nextDurationMs = Math.max(contentMax, shot.durationMs + deltaMs);
  }

  const nextShot: Shot = {
    ...shot,
    durationMs: nextDurationMs,
    timelineEvents: nextEvents,
    dialogues: nextDialogues,
    audioClips: nextAudioClips,
    layers: nextLayers,
    ...(nextCamera ? { camera: nextCamera } : {}),
  };

  return {
    project: ProjectSchema.parse({
      ...project,
      shots: project.shots.map((candidate) => (candidate.id === shot.id ? nextShot : candidate)),
      updatedAt: now().toISOString(),
    }),
    movedEventIds,
    removedEventIds,
    movedDialogueIds,
    movedAudioClipIds,
    protectedBgmIds,
    movedCameraKeys,
    movedMotionKeys,
  };
}

export interface RippleDialogueResizeInput {
  readonly shotId: string;
  readonly dialogueId: string;
  readonly newEndMs: number;
  readonly rippleSubsequent?: boolean;
  readonly protectBgm?: boolean;
}

/**
 * U10/Q46–Q49: Extends or shortens a dialogue, updates its linked audio clip end,
 * follows persistent `dialogueAnchors`, and optionally ripples subsequent content
 * without double-moving anchored events and without touching independent BGM!
 */
export function rippleAdjustDialogueDuration(
  rawProject: Project,
  input: RippleDialogueResizeInput,
  now: () => Date = () => new Date(),
): { readonly project: Project; readonly deltaMs: number; readonly protectedBgmIds: readonly string[] } {
  const project = ProjectSchema.parse(rawProject);
  const shot = project.shots.find((candidate) => candidate.id === input.shotId);
  const dialogue = shot?.dialogues.find((candidate) => candidate.id === input.dialogueId);
  if (!shot || !dialogue) throw new Error('指定镜头或对白不存在。');

  const newEndMs = Math.round(input.newEndMs);
  if (newEndMs <= dialogue.startMs) {
    throw new Error('对白结束时间必须大于开始时间。');
  }
  const deltaMs = newEndMs - dialogue.endMs;
  if (deltaMs === 0) {
    return { project: rawProject, deltaMs: 0, protectedBgmIds: [] };
  }

  const oldEndMs = dialogue.endMs;

  // Identify event IDs anchored to this dialogue's end edge so we NEVER move them twice!
  const anchoredEventIds = new Set<string>();
  for (const anchor of shot.dialogueAnchors ?? []) {
    if (anchor.dialogueId === dialogue.id && anchor.target.kind === 'event') {
      anchoredEventIds.add(anchor.target.eventId);
    }
  }

  let working = project;
  let protectedBgmIds: readonly string[] = [];

  // When extending (deltaMs > 0), ripple subsequent content FIRST (excluding anchored events)
  // so downstream events clear space before anchored events slide forward!
  if ((input.rippleSubsequent ?? true) && deltaMs > 0) {
    const rippled = applyRippleRangeEdit(
      working,
      {
        shotId: shot.id,
        action: 'insert-gap',
        startMs: oldEndMs,
        durationMs: deltaMs,
        protectBgm: input.protectBgm ?? true,
        alreadyMovedEventIds: anchoredEventIds,
        alreadyMovedDialogueIds: new Set([dialogue.id]),
      },
      now,
    );
    working = rippled.project;
    protectedBgmIds = rippled.protectedBgmIds;
  }

  const preAnchorShot = working.shots.find((candidate) => candidate.id === shot.id)!;
  const requiredDuration = Math.max(
    preAnchorShot.durationMs,
    newEndMs,
  );

  // Update dialogue & linked dialogue audio clip, then follow persistent dialogueAnchors
  const updatedShotBase: Shot = {
    ...preAnchorShot,
    durationMs: requiredDuration,
    dialogues: preAnchorShot.dialogues.map((row) =>
      row.id === dialogue.id ? { ...row, endMs: newEndMs } : row,
    ),
    audioClips: preAnchorShot.audioClips.map((clip) =>
      dialogue.audioClipId && clip.id === dialogue.audioClipId
        ? { ...clip, endMs: Math.max(clip.startMs + 1, clip.endMs + deltaMs) }
        : clip,
    ),
  };

  const afterAnchorsShot = followDialogueAnchors(
    working,
    { ...preAnchorShot, durationMs: requiredDuration },
    updatedShotBase,
  );

  working = ProjectSchema.parse({
    ...working,
    shots: working.shots.map((candidate) =>
      candidate.id === shot.id ? afterAnchorsShot : candidate,
    ),
    updatedAt: now().toISOString(),
  });

  // When shortening (deltaMs < 0), anchored events moved left first; now ripple subsequent content left!
  if ((input.rippleSubsequent ?? true) && deltaMs < 0) {
    const rippled = applyRippleRangeEdit(
      working,
      {
        shotId: shot.id,
        action: 'delete-range',
        startMs: newEndMs,
        durationMs: -deltaMs,
        protectBgm: input.protectBgm ?? true,
        alreadyMovedEventIds: anchoredEventIds,
        alreadyMovedDialogueIds: new Set([dialogue.id]),
      },
      now,
    );
    working = rippled.project;
    protectedBgmIds = rippled.protectedBgmIds;
  }

  return { project: working, deltaMs, protectedBgmIds };
}

export interface TimeStretchRangeInput {
  readonly shotId: string;
  readonly rangeStartMs: number;
  readonly rangeEndMs: number;
  readonly newDurationMs: number;
  readonly layerIds?: readonly string[];
  readonly collisionPolicy?: 'reject' | 'keep-first' | 'keep-last';
}

export interface TimeStretchRangeResult {
  readonly project: Project;
  readonly stretchedKeyCount: number;
  readonly stretchedEventCount: number;
  readonly collisions: readonly { readonly layerId: string; readonly timeMs: number }[];
}

/**
 * U11/Q51: Proportionally stretches keyframes and timeline events within
 * `[rangeStartMs, rangeEndMs]` to `[rangeStartMs, rangeStartMs + newDurationMs]`,
 * preserving relative rhythm, key ordering, interpolation curves, and unselected content.
 * Does NOT force audio pitch/speed warping.
 */
export function stretchTimelineRange(
  rawProject: Project,
  input: TimeStretchRangeInput,
  now: () => Date = () => new Date(),
): TimeStretchRangeResult {
  const project = ProjectSchema.parse(rawProject);
  const shot = project.shots.find((candidate) => candidate.id === input.shotId);
  if (!shot) throw new Error('目标镜头不存在。');

  const { rangeStartMs, rangeEndMs, newDurationMs } = input;
  const oldDurationMs = rangeEndMs - rangeStartMs;
  if (rangeStartMs < 0 || oldDurationMs <= 0 || newDurationMs <= 0) {
    throw new Error('时间伸缩需要合法的正源区间和正目标时长。');
  }

  const ratio = newDurationMs / oldDurationMs;
  const targetEndMs = rangeStartMs + newDurationMs;
  const collisionPolicy = input.collisionPolicy ?? 'reject';
  const layerFilter = input.layerIds ? new Set(input.layerIds) : null;

  const mapTime = (t: number): number =>
    quantizeFrame(rangeStartMs + (t - rangeStartMs) * ratio);

  let stretchedKeyCount = 0;
  let stretchedEventCount = 0;
  const collisions: Array<{ layerId: string; timeMs: number }> = [];

  const nextLayers = shot.layers.map((layer) => {
    if (layerFilter && !layerFilter.has(layer.id)) return layer;
    if (!layer.shotMotion) return layer;
    if (layer.locked) {
      const hasInRange = layer.shotMotion.tracks.some((track) =>
        track.keys.some((key) => key.timeMs >= rangeStartMs && key.timeMs <= rangeEndMs && key.timeMs > 0),
      );
      if (hasInRange) throw new Error(`图层“${layer.name}”已锁定，无法伸缩关键帧。`);
      return layer;
    }

    let layerChanged = false;
    const nextTracks = layer.shotMotion.tracks.map((track) => {
      const mappedKeys: AnimationKey[] = [];
      let trackChanged = false;

      for (const key of track.keys) {
        if (key.timeMs >= rangeStartMs && key.timeMs <= rangeEndMs && key.timeMs > 0) {
          const nextTime = Math.max(1, mapTime(key.timeMs));
          if (nextTime !== key.timeMs) trackChanged = true;
          stretchedKeyCount += 1;
          mappedKeys.push({ ...key, timeMs: nextTime });
        } else {
          mappedKeys.push(key);
        }
      }

      if (!trackChanged) return track;
      layerChanged = true;
      mappedKeys.sort((a, b) => a.timeMs - b.timeMs);

      // Collision check on quantized frame grid
      const resolved: AnimationKey[] = [];
      for (const key of mappedKeys) {
        const prev = resolved[resolved.length - 1];
        if (prev && prev.timeMs === key.timeMs) {
          collisions.push({ layerId: layer.id, timeMs: key.timeMs });
          if (collisionPolicy === 'reject') {
            throw new Error(
              `时间压缩导致图层“${layer.name}”在 ${key.timeMs}ms 发生同帧关键帧冲突，请调整目标时长或选择冲突合并策略。`,
            );
          }
          if (collisionPolicy === 'keep-last') {
            resolved[resolved.length - 1] = key;
          }
          continue;
        }
        resolved.push(key);
      }
      return { ...track, keys: resolved };
    });

    return layerChanged
      ? { ...layer, shotMotion: { ...layer.shotMotion, tracks: nextTracks } }
      : layer;
  });

  const nextEvents = shot.timelineEvents.map((event) => {
    if (layerFilter && !layerFilter.has(event.layerId)) return event;
    if (event.startMs < rangeStartMs || event.endMs > rangeEndMs) return event;
    const nextStart = Math.round(rangeStartMs + (event.startMs - rangeStartMs) * ratio);
    const nextEnd =
      event.startMs === event.endMs
        ? nextStart
        : Math.max(nextStart + 1, Math.round(rangeStartMs + (event.endMs - rangeStartMs) * ratio));
    stretchedEventCount += 1;
    if (event.type === 'character-action') {
      const targetLayer = shot.layers.find((l) => l.id === event.layerId);
      const ownerChar =
        targetLayer?.source.kind === 'character'
          ? project.characters.find((c) => c.id === (targetLayer.source as { characterId: string }).characterId)
          : undefined;
      const action = ownerChar?.actions?.find((a) => a.id === event.actionId);
      if (action && 'kind' in action) {
        const currentRate = event.playbackRate ?? 1;
        const nextRate = Math.min(
          CHARACTER_ACTION_SOURCE_MAX_RATE,
          Math.max(CHARACTER_ACTION_SOURCE_MIN_RATE, currentRate / ratio),
        );
        return { ...event, startMs: nextStart, endMs: nextEnd, playbackRate: nextRate };
      }
    }
    return { ...event, startMs: nextStart, endMs: nextEnd };
  });

  const nextDurationMs = Math.max(shot.durationMs, targetEndMs);
  const nextShot: Shot = {
    ...shot,
    durationMs: nextDurationMs,
    layers: nextLayers,
    timelineEvents: nextEvents,
  };

  return {
    project: ProjectSchema.parse({
      ...project,
      shots: project.shots.map((candidate) => (candidate.id === shot.id ? nextShot : candidate)),
      updatedAt: now().toISOString(),
    }),
    stretchedKeyCount,
    stretchedEventCount,
    collisions,
  };
}

export type PatternFillMode = 'repeat' | 'ping-pong' | 'alternate' | 'step-hold' | 'interval';

export interface TimelinePatternFillInput {
  readonly shotId: string;
  readonly seedEventIds: readonly string[];
  readonly mode: PatternFillMode;
  readonly count: number;
  readonly gapMs?: number;
  readonly stepHoldMultiplier?: number;
}

/**
 * Q52/U12: Generates independent editable event sequences from explicit seed event(s)
 * supporting repeat, ping-pong, alternate, step-hold, and interval patterns.
 */
export function applyTimelinePatternFill(
  rawProject: Project,
  input: TimelinePatternFillInput,
  now: () => Date = () => new Date(),
): { readonly project: Project; readonly createdEventIds: readonly string[] } {
  const project = ProjectSchema.parse(rawProject);
  const shot = project.shots.find((candidate) => candidate.id === input.shotId);
  if (!shot) throw new Error('目标镜头不存在。');
  if (input.count <= 0) return { project: rawProject, createdEventIds: [] };

  const seeds = input.seedEventIds
    .map((id) => shot.timelineEvents.find((event) => event.id === id))
    .filter((event): event is TimelineEvent => event !== undefined)
    .sort((a, b) => a.startMs - b.startMs);
  if (seeds.length === 0) throw new Error('请选择至少一个初始事件作为填充样本。');

  const gapMs = Math.max(0, Math.round(input.gapMs ?? 0));
  const stepHold = Math.max(1, Math.round(input.stepHoldMultiplier ?? 2));
  const created: TimelineEvent[] = [];

  let cursorMs = Math.max(...seeds.map((s) => s.endMs)) + gapMs;
  for (let rep = 0; rep < input.count; rep += 1) {
    let sequence: TimelineEvent[];
    if (input.mode === 'ping-pong') {
      sequence = rep % 2 === 0 ? [...seeds].reverse() : [...seeds];
    } else if (input.mode === 'alternate' && seeds.length >= 2) {
      sequence = [seeds[rep % seeds.length]!];
    } else {
      sequence = [...seeds];
    }

    const baseStart = Math.min(...sequence.map((s) => s.startMs));
    let maxGeneratedEnd = cursorMs;

    for (const seed of sequence) {
      const relOffset = seed.startMs - baseStart;
      const baseDur = Math.max(0, seed.endMs - seed.startMs);
      const effectiveDur = input.mode === 'step-hold' ? baseDur * stepHold : baseDur;
      const nextStart = cursorMs + relOffset;
      const nextEnd = nextStart + effectiveDur;
      const cloned: TimelineEvent = {
        ...structuredClone(seed),
        id: crypto.randomUUID(),
        startMs: nextStart,
        endMs: nextEnd,
      };
      if (input.mode === 'ping-pong' && rep % 2 === 0 && cloned.type === 'character-action') {
        cloned.directionSign = cloned.directionSign === -1 ? 1 : -1;
      }
      created.push(cloned);
      maxGeneratedEnd = Math.max(maxGeneratedEnd, nextEnd);
    }

    cursorMs = maxGeneratedEnd + gapMs;
  }

  const nextDurationMs = Math.max(shot.durationMs, ...created.map((e) => e.endMs));
  const nextShot: Shot = {
    ...shot,
    durationMs: nextDurationMs,
    timelineEvents: [...shot.timelineEvents, ...created],
  };

  return {
    project: ProjectSchema.parse({
      ...project,
      shots: project.shots.map((candidate) => (candidate.id === shot.id ? nextShot : candidate)),
      updatedAt: now().toISOString(),
    }),
    createdEventIds: created.map((e) => e.id),
  };
}

export interface RuleBasedLoopInput {
  readonly shotId: string;
  readonly layerId: string;
  readonly actionId: string;
  readonly startMs: number;
  readonly cycleDurationMs: number;
  readonly loopCount?: number;
  readonly endMs?: number;
  readonly playbackRate?: number;
  readonly sourceStartMs?: number;
  readonly sourceEndMs?: number;
}

/**
 * Q53/U12: Creates ONE rule-based looping `character-action` event with explicit
 * count or duration termination (distinct from Pattern Fill's N independent copies).
 */
export function createRuleBasedActionLoop(
  rawProject: Project,
  input: RuleBasedLoopInput,
  now: () => Date = () => new Date(),
): { readonly project: Project; readonly eventId: string } {
  const project = ProjectSchema.parse(rawProject);
  const shot = project.shots.find((candidate) => candidate.id === input.shotId);
  if (!shot) throw new Error('目标镜头不存在。');
  const rate = input.playbackRate ?? 1;
  const effectiveCycleMs = Math.max(1, Math.round(input.cycleDurationMs / rate));
  const endMs =
    input.endMs !== undefined
      ? Math.round(input.endMs)
      : input.startMs + effectiveCycleMs * Math.max(1, input.loopCount ?? 2);

  const event: CharacterActionEvent = {
    id: crypto.randomUUID(),
    type: 'character-action',
    layerId: input.layerId,
    actionId: input.actionId,
    startMs: Math.round(input.startMs),
    endMs,
    loop: true,
    ...(input.loopCount !== undefined ? { loopCount: input.loopCount } : {}),
    ...(input.playbackRate !== undefined ? { playbackRate: input.playbackRate } : {}),
    ...(input.sourceStartMs !== undefined ? { sourceStartMs: input.sourceStartMs } : {}),
    ...(input.sourceEndMs !== undefined ? { sourceEndMs: input.sourceEndMs } : {}),
  };

  const nextShot: Shot = {
    ...shot,
    durationMs: Math.max(shot.durationMs, endMs),
    timelineEvents: [...shot.timelineEvents, event],
  };

  return {
    project: ProjectSchema.parse({
      ...project,
      shots: project.shots.map((candidate) => (candidate.id === shot.id ? nextShot : candidate)),
      updatedAt: now().toISOString(),
    }),
    eventId: event.id,
  };
}

/**
 * Q53/U12: Expands a specified sub-range (or whole duration) of a rule-based looping
 * `character-action` event into independent editable per-cycle events (`loop: false`),
 * preserving any remaining loop range outside the expanded slice!
 */
export function expandRuleBasedActionLoop(
  rawProject: Project,
  shotId: string,
  eventId: string,
  cycleDurationMs: number,
  options: { readonly expandStartMs?: number; readonly expandEndMs?: number } = {},
  now: () => Date = () => new Date(),
): { readonly project: Project; readonly expandedEventIds: readonly string[] } {
  const project = ProjectSchema.parse(rawProject);
  const shot = project.shots.find((candidate) => candidate.id === shotId);
  const sourceEvent = shot?.timelineEvents.find(
    (event): event is CharacterActionEvent =>
      event.id === eventId && event.type === 'character-action',
  );
  if (!shot || !sourceEvent) throw new Error('未找到可展开的角色动作循环事件。');
  if (cycleDurationMs <= 0) throw new Error('单周期时长必须为正数。');

  const rate = sourceEvent.playbackRate ?? 1;
  const stepMs = Math.max(1, Math.round(cycleDurationMs / rate));
  const sliceStart = Math.max(sourceEvent.startMs, options.expandStartMs ?? sourceEvent.startMs);
  const sliceEnd = Math.min(sourceEvent.endMs, options.expandEndMs ?? sourceEvent.endMs);
  if (sliceEnd <= sliceStart) throw new Error('展开区间无效。');

  const replacement: TimelineEvent[] = [];
  const expandedEventIds: string[] = [];

  // Keep leading rule-based loop segment if sliceStart > sourceEvent.startMs
  if (sliceStart > sourceEvent.startMs) {
    replacement.push({
      ...sourceEvent,
      id: crypto.randomUUID(),
      endMs: sliceStart,
    });
  }

  // Materialize independent editable cycles inside [sliceStart, sliceEnd]
  let cursor = sliceStart;
  while (cursor < sliceEnd) {
    const segEnd = Math.min(sliceEnd, cursor + stepMs);
    const id = crypto.randomUUID();
    expandedEventIds.push(id);
    const copy: CharacterActionEvent = {
      ...sourceEvent,
      id,
      startMs: cursor,
      endMs: segEnd,
      loop: false,
    };
    delete copy.loopCount;
    replacement.push(copy);
    cursor = segEnd;
  }

  // Keep trailing rule-based loop segment if sliceEnd < sourceEvent.endMs
  if (sliceEnd < sourceEvent.endMs) {
    replacement.push({
      ...sourceEvent,
      id: crypto.randomUUID(),
      startMs: sliceEnd,
    });
  }

  const nextShot: Shot = {
    ...shot,
    timelineEvents: [
      ...shot.timelineEvents.filter((event) => event.id !== eventId),
      ...replacement,
    ],
  };

  return {
    project: ProjectSchema.parse({
      ...project,
      shots: project.shots.map((candidate) => (candidate.id === shot.id ? nextShot : candidate)),
      updatedAt: now().toISOString(),
    }),
    expandedEventIds,
  };
}

/**
 * Q54/U12: Registers an explicit recurring performance rule (e.g. periodic blink) and
 * materializes events at `intervalMs`, strictly skipping any interval overlapping
 * existing manually authored events on that layer so manual refinements are preserved!
 */
export function applyRecurringPerformanceRule(
  rawProject: Project,
  shotId: string,
  rawRule: RecurringPerformanceRule,
  now: () => Date = () => new Date(),
): {
  readonly project: Project;
  readonly createdEventIds: readonly string[];
  readonly skippedConflictStartsMs: readonly number[];
} {
  const project = ProjectSchema.parse(rawProject);
  const shot = project.shots.find((candidate) => candidate.id === shotId);
  if (!shot) throw new Error('目标镜头不存在。');
  const rule = RecurringPerformanceRuleSchema.parse(rawRule);

  const created: TimelineEvent[] = [];
  const skippedConflictStartsMs: number[] = [];

  if (rule.enabled) {
    for (let t = rule.startMs; t < rule.endMs; t += rule.intervalMs) {
      const segEnd = Math.min(rule.endMs, t + rule.holdMs);
      if (rule.kind === 'expression' && rule.expressionId) {
        const hasManualOverlap = shot.timelineEvents.some(
          (event) =>
            event.layerId === rule.layerId &&
            event.type === 'expression' &&
            event.startMs >= t &&
            event.startMs <= segEnd,
        );
        if (hasManualOverlap) {
          skippedConflictStartsMs.push(t);
          continue;
        }
        created.push({
          id: crypto.randomUUID(),
          type: 'expression',
          layerId: rule.layerId,
          expressionId: rule.expressionId,
          startMs: t,
          endMs: t,
        });
        if (rule.returnExpressionId && segEnd <= rule.endMs) {
          created.push({
            id: crypto.randomUUID(),
            type: 'expression',
            layerId: rule.layerId,
            expressionId: rule.returnExpressionId,
            startMs: segEnd,
            endMs: segEnd,
          });
        }
      } else if (rule.kind === 'action' && rule.actionId) {
        const hasManualOverlap = shot.timelineEvents.some(
          (event) =>
            event.layerId === rule.layerId &&
            event.type === 'character-action' &&
            event.startMs < segEnd &&
            t < event.endMs,
        );
        if (hasManualOverlap) {
          skippedConflictStartsMs.push(t);
          continue;
        }
        created.push({
          id: crypto.randomUUID(),
          type: 'character-action',
          layerId: rule.layerId,
          actionId: rule.actionId,
          startMs: t,
          endMs: segEnd,
        });
      }
    }
  }

  const existingRules = (shot.recurringRules ?? []).filter((r) => r.id !== rule.id);
  const nextShot: Shot = {
    ...shot,
    durationMs: Math.max(shot.durationMs, rule.endMs),
    recurringRules: [...existingRules, rule],
    timelineEvents: [...shot.timelineEvents, ...created],
  };

  return {
    project: ProjectSchema.parse({
      ...project,
      shots: project.shots.map((candidate) => (candidate.id === shot.id ? nextShot : candidate)),
      updatedAt: now().toISOString(),
    }),
    createdEventIds: created.map((e) => e.id),
    skippedConflictStartsMs,
  };
}

/**
 * Q55/U12: Non-destructive Shot duration resizing.
 * - When shortening below existing independent content: looping actions adapt cleanly
 *   to `newDurationMs`, and out-of-range independent events/audio/keys are parked in
 *   `shot.retainedBeyondDuration` with exact original timestamps (so active validators,
 *   preview, and export remain 100% valid).
 * - When re-extending: retained content that now fits within `newDurationMs` is
 *   automatically restored at its exact original timestamps!
 */
export function resizeShotDurationNonDestructive(
  rawProject: Project,
  shotId: string,
  rawDurationMs: number,
  now: () => Date = () => new Date(),
): {
  readonly project: Project;
  readonly retainedCount: number;
  readonly restoredCount: number;
} {
  const project = ProjectSchema.parse(rawProject);
  const shot = project.shots.find((candidate) => candidate.id === shotId);
  if (!shot) throw new Error('目标镜头不存在。');

  const newDurationMs = Math.round(rawDurationMs);
  if (!Number.isSafeInteger(newDurationMs) || newDurationMs < SHOT_MIN_DURATION_MS) {
    throw new Error(`镜头时长不能小于 ${SHOT_MIN_DURATION_MS}ms。`);
  }

  // Q55: Protect core dialogue boundaries — never silently truncate or drop active dialogue lines.
  const outOfRangeDialogue = shot.dialogues.find((dialogue) => dialogue.endMs > newDurationMs);
  if (outOfRangeDialogue) {
    throw new Error(
      `对白“${outOfRangeDialogue.text.slice(0, 20)}”延伸到 ${outOfRangeDialogue.endMs}ms，请先调整对白后再将镜头缩短到 ${newDurationMs}ms。`,
    );
  }

  const existingRetained: ShotRetainedBeyondDuration = shot.retainedBeyondDuration ?? {
    timelineEvents: [],
    audioClips: [],
    motionKeys: [],
    cameraKeys: [],
  };

  let retainedCount = 0;
  let restoredCount = 0;

  // Combine active + retained, then partition cleanly by `newDurationMs`
  const activeEvents: TimelineEvent[] = [];
  const nextRetainedEvents: TimelineEvent[] = [];

  for (const event of shot.timelineEvents) {
    if (event.endMs <= newDurationMs) {
      activeEvents.push(event);
    } else if (
      event.type === 'character-action' &&
      event.loop &&
      event.startMs < newDurationMs
    ) {
      // Looping rule adapts cleanly to shortened range
      activeEvents.push({ ...event, endMs: newDurationMs });
    } else {
      retainedCount += 1;
      nextRetainedEvents.push(event);
    }
  }

  for (const event of existingRetained.timelineEvents) {
    if (event.endMs <= newDurationMs) {
      restoredCount += 1;
      activeEvents.push(event);
    } else {
      nextRetainedEvents.push(event);
    }
  }

  const activeAudio: AudioClip[] = [];
  const nextRetainedAudio: AudioClip[] = [];
  for (const clip of shot.audioClips) {
    if (clip.endMs <= newDurationMs) activeAudio.push(clip);
    else {
      retainedCount += 1;
      nextRetainedAudio.push(clip);
    }
  }
  for (const clip of existingRetained.audioClips) {
    if (clip.endMs <= newDurationMs) {
      restoredCount += 1;
      activeAudio.push(clip);
    } else {
      nextRetainedAudio.push(clip);
    }
  }

  const nextRetainedMotionKeys = [...existingRetained.motionKeys];
  const restoredMotionKeyIndices = new Set<number>();
  const nextLayers = shot.layers.map((layer) => {
    let motion = layer.shotMotion;
    let changed = false;

    if (motion) {
      const nextTracks = motion.tracks.map((track) => {
        const kept: AnimationKey[] = [];
        for (const key of track.keys) {
          if (key.timeMs <= newDurationMs) {
            kept.push(key);
          } else {
            retainedCount += 1;
            changed = true;
            nextRetainedMotionKeys.push({
              layerId: layer.id,
              target: track.target,
              property: track.property,
              key,
            });
          }
        }
        // Restore retained keys for this track
        existingRetained.motionKeys.forEach((entry, idx) => {
          if (
            entry.layerId === layer.id &&
            entry.property === track.property &&
            sameTargetRef(entry.target, track.target) &&
            entry.key.timeMs <= newDurationMs
          ) {
            restoredMotionKeyIndices.add(idx);
            restoredCount += 1;
            changed = true;
            if (!kept.some((k) => k.timeMs === entry.key.timeMs)) {
              kept.push(entry.key);
            }
          }
        });
        kept.sort((a, b) => a.timeMs - b.timeMs);
        return { ...track, keys: kept };
      });
      if (changed) motion = { ...motion, tracks: nextTracks };
    }

    return changed && motion ? { ...layer, shotMotion: motion } : layer;
  });

  const remainingRetainedMotionKeys = nextRetainedMotionKeys.filter((_, idx) => {
    if (idx < existingRetained.motionKeys.length && restoredMotionKeyIndices.has(idx)) {
      return false;
    }
    return true;
  });

  let nextCamera = shot.camera;
  const nextRetainedCameraKeys = [...existingRetained.cameraKeys];
  const restoredCamKeyIndices = new Set<number>();
  if (shot.camera) {
    const keptCamKeys = shot.camera.keys.filter((key) => {
      if (key.timeMs <= newDurationMs) return true;
      retainedCount += 1;
      nextRetainedCameraKeys.push(key);
      return false;
    });
    existingRetained.cameraKeys.forEach((key, idx) => {
      if (key.timeMs <= newDurationMs) {
        restoredCamKeyIndices.add(idx);
        restoredCount += 1;
        if (!keptCamKeys.some((k) => k.timeMs === key.timeMs)) keptCamKeys.push(key);
      }
    });
    keptCamKeys.sort((a, b) => a.timeMs - b.timeMs);
    nextCamera = { ...shot.camera, keys: keptCamKeys };
  }
  const remainingRetainedCameraKeys = nextRetainedCameraKeys.filter((_, idx) => {
    if (idx < existingRetained.cameraKeys.length && restoredCamKeyIndices.has(idx)) return false;
    return true;
  });

  const hasAnyRetained =
    nextRetainedEvents.length > 0 ||
    nextRetainedAudio.length > 0 ||
    remainingRetainedMotionKeys.length > 0 ||
    remainingRetainedCameraKeys.length > 0;

  const nextShot: Shot = {
    ...shot,
    durationMs: newDurationMs,
    timelineEvents: activeEvents,
    audioClips: activeAudio,
    layers: nextLayers,
    ...(nextCamera ? { camera: nextCamera } : {}),
  };
  if (hasAnyRetained) {
    nextShot.retainedBeyondDuration = {
      timelineEvents: nextRetainedEvents,
      audioClips: nextRetainedAudio,
      motionKeys: remainingRetainedMotionKeys,
      cameraKeys: remainingRetainedCameraKeys,
    };
  } else {
    delete nextShot.retainedBeyondDuration;
  }

  return {
    project: ProjectSchema.parse({
      ...project,
      shots: project.shots.map((candidate) => (candidate.id === shot.id ? nextShot : candidate)),
      updatedAt: now().toISOString(),
    }),
    retainedCount,
    restoredCount,
  };
}
