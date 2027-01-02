import type { CompositionClockDirection } from './composition-source-time';
import { findShotById } from './selectors/projectCollectionIndex';
import { sampleLayerProceduralController, sampleLayerProceduralRoot, sampleLayerProceduralSurface } from './layer-procedural-motion';
import { prepareLayerAdjustmentPasses, type LayerAdjustmentPass } from './adjustment-layer-effects';
import { evaluateLayerEffectStack } from './layer-effect-stack';
import { resolveActiveSkinIdAtTime, resolveEffectiveRig, resolveLayerCharacter } from './selectors/layerCharacterAppearance';
import { applyLayerParenting, resolveActiveLayerParentScope, resolvePreparedConstraintGroups, resolvePreparedParentScope } from './layer-parent-space';
import { resolveLayerAnimationTimeLink } from './animation-time-link';
import {
  applyResolvedCoverageMasks,
  type EvaluatedCoverageMask,
} from './coverage-mask';
import type { AffineMatrix2D } from '../shared/affine-matrix';
import type {
  FlaGraphicDefinition,
  FlaGraphicStructureNode,
  BakedCharacterAction,
  LayeredCharacterAction,
  Layer,
  LayerParentKey,
  MouthPose,
  MoveEvent,
  Project,
  ShakeEvent,
  Shot,
  TimelineEvent,
  GraphicPlaybackEvent,
} from './models';
import type { CharacterPartAttachmentEvent, MouthCueEvent, MouthCueState } from './models/timeline-event';
import { resolveCharacterPartAttachmentsAtTime } from './character-part-instance';
import { isFlaGraphicDefinition, supportsAnimationFrameSwitch, type ProjectAnimationDefinition } from './models/animation';
import {
  evaluateFlaVideoClock,
  flaVideoFrameAssetKey,
} from '../shared/fla-video-clock';
import { resolveFlaGraphicPreviewTimeline, sampleTimedFrames } from './selectors/animationSourceTimeline';
import {
  collectFlaGraphicTimelineDurationMs,
  type FlaGraphicInternalTimeline,
} from './models/flaGraphicTimeline';
import { LAYER_MAX_SCALE, LAYER_MIN_SCALE } from './constants';
import { TIMELINE_FPS, frameIndexForTimeMs, frameTimeMs, isValidFrameTime, isValidSignedFrameTime, resolveExportFrameAuthoringTime } from './timeline/frame-grid';
import {
  compareTimelineEventOrder,
  evaluateLayerMotionAtTime,
  evaluateLayerMotionFromEvents,
  type EvaluatedLayerMotion,
} from './evaluate-layer-motion';
import {
  hasPreparedShotRuntime,
  preparedLayerEvents,
  prepareShot,
  type LocalLayerActivity,
  type PreparedLayerEvents,
  type PreparedShot,
  type PreparedShotLookups,
} from './prepared-shot';
import { evaluateAnimationClipAtTime, evaluateAnimationEase, type EvaluatedAnimationValue } from './evaluate-animation-core';
import { composeCharacterControllerValues } from './evaluate-character-controller';
import {
  evaluateCompositeFacePoseAtTime,
  type EvaluatedCharacterNodePose,
} from './character-node-animation';
import {
  characterBonePoseMap,
  composeCharacterBoneBasePoseValues,
  characterBoneProtectedPartIds,
  evaluateCharacterBonePose,
  evaluatedCharacterBonePoseList,
  type EvaluatedCharacterBonePose,
} from './character-bone-pose';
import {
  applyCharacterEndEffectorLocksToValues,
  characterEndEffectorLayerStageMatrix,
  characterEndEffectorLockActiveAt,
  resolveCharacterEndEffectorResidualsFromPose,
  type CharacterEndEffectorResidual,
  type CharacterEndEffectorResidualReason,
} from './character-end-effector-lock';
import {
  composeAnimatedLayerTransform,
  evaluateLayerRelativeMotionValues,
  layerRootMotionClip,
  type LayerBasePose,
} from './layer-animation';
import { resolveCharacterActionForLayer } from './character-part-animation';
import {
  resolveCharacterActionSourceSample,
  type CharacterActionSourceMapping,
} from './character-action-source-time';
import {
  mixCharacterActionSegments,
  resolveActionEventEffectiveWeight,
  compareCharacterActionMixSegments,
  type CharacterActionMixSegment, type CharacterActionChannelMix,
} from './character-action-mix';
import { evaluateLayerPinWarp, pinWarpRectForGraphic, type EvaluatedPinWarp } from './pin-warp';

function activeExpressionBake(event: Extract<TimelineEvent, { type: 'expression' }>, layer: Layer, timeMs: number) {
  return !event.localControllerBakeId || (layer.controllerUnboundRanges ?? []).some(range =>
    range.controllerId === event.localControllerBakeId && event.startMs >= range.startMs && event.startMs <= range.endMs &&
      timeMs >= range.startMs && timeMs <= range.endMs);
}

/**
 * A single evaluated layer at one exact moment. Its formal fields remain
 * compatible with the legacy evaluator so `shared/stage/render-model.ts` can
 * consume it; optional runtime projection fields stay transient. `assetId` is
 * the resolved image asset used by the renderer (for character layers this is
 * the active expression's asset).
 */
export interface EvaluatedLayer {
  /** The owning composition has already converted the parent sample to a continuous clock. */
  continuousCompositionClock?: true;
  compositionClockDirection?: CompositionClockDirection;
  visualEffects?: import('./models/layerVisualEffects').LayerVisualEffects;
  effectStack?: import('./models/layerEffectStack').EvaluatedLayerEffect[];
  adjustments?: LayerAdjustmentPass[];
  /**
   * Resolved author-level coverage mask relation for this exact frame (#1454).
   * A `mask-layer` Layer supplies coverage and must not be drawn as ordinary
   * output; a `masked-target` Layer is clipped by `maskLayerId`.
   */
  coverageMask?: EvaluatedCoverageMask;
  /** Inherited affine space. The ordinary pose and animation tracks stay local. */
  parentSpace?: AffineMatrix2D;
  parentSpaceUnavailable?: true;
  parentAttachmentFallback?: true;
  control?: true;
  proceduralMotion?: { readonly activeIds: readonly string[]; readonly contactId?: string; readonly repeats?: readonly { id: string; repeatIndex: number; phaseFrame: number }[]; readonly surfaceLimited?: 'multiple-locked-contacts' };
  effectiveDepth?: number;
  effectiveCameraSpace?: 'world' | 'screen';
  /** Transient Animation Core values at the same absolute Shot time. */
  animationValues?: EvaluatedAnimationValue[];
  /** Unconstrained Bone channels from action mixing, separate from the Clip contract. */
  actionBoneValues?: readonly EvaluatedAnimationValue[];
  /** Absolute Shot timestamp used for both outer motion and Graphic internal playback. */
  animationTimeMs?: number;
  /** Formal Part source choices at this absolute Shot time, distinct from continuous keys. */
  characterPartAttachments?: readonly CharacterPartAttachmentEvent[];
  visualSwitchTimeMs?: number;
  /** Q70/Q75: Active named skin ID at this frame (null = default character art). */
  activeSkinId?: string | null;
  /** Transient evaluated Composite Face pose for Character Node Clip v3. */
  faceTransform?: EvaluatedCharacterNodePose;
  /**
   * Deterministic parent-first FK Bone pose map for an Adaptive Parts Character
   * instance (#1455). Transient, plain serializable matrices; Stage, Preview and
   * Export derive the same Part matrices from this evaluation seam.
   */
  characterBonePose?: EvaluatedCharacterBonePose[];
  /**
   * Transient per-Layer end-effector lock feedback (#1456). Present only when
   * an authored lock is active at this time and either could not be reached or
   * was skipped because a higher-priority lock owns a shared ancestor.
   */
  endEffectorResiduals?: CharacterEndEffectorResidual[];
  /**
   * Transient bitmap pin-warp evaluation for this exact frame (#1460). Present
   * only for Layers that author `pinWarp`; Stage, Preview, Export, and the
   * editor all consume this one evaluated mesh. `invalid` means the local
   * degradation path (draw the ordinary un-warped image).
   */
  pinWarp?: EvaluatedPinWarp;
  id: string;
  assetId: string;
  /** The formal Expression state before any transient Mouth projection. */
  currentExpressionId?: string | null;
  /** The transient Mouth asset projected after formal evaluation, if any. */
  mouthOverrideAssetId?: string | null;
  mouthOpen?: boolean;
  mouthPose?: MouthPose;
  /** Local height ratio for an independent, single-image mouth only. */
  mouthHeight?: number;
  /** After a pose fails to load, preserve this native Part even when it has no bitmap ID. */
  mouthFallbackPartId?: string;
  /** Transient named Character action replacing the base Character visual. */
  characterAction?: BakedCharacterAction;
  /**
   * Transient layered Character action with the resolved source clock. Editing
   * (`sourceFrameTime`) and playback (`localTimeMs`) both come from the single
   * #1492 source-time resolver.
   */
  layeredCharacterAction?: {
    /** Export can floor the continuous sample below the authored on-frame visibility switch. */
    visibilityTimeMs?: number;
    /** Present for overlaps or partial-weight playback; each source keeps its own clock. */
    mix?: readonly CharacterActionMixSegment[];
    channelMix?: readonly CharacterActionChannelMix[];
    /** Pre-constraint authored values, only when observing the mix. */
    observedPose?: readonly EvaluatedAnimationValue[];
    action: LayeredCharacterAction;
    localTimeMs: number;
    sourceFrameTimeMs: number;
    loopIndex: number;
    holding: boolean;
    mapping: CharacterActionSourceMapping;
    /** R006: Full NLA-mixed Part values across overlapping/masked/blended layered action segments. */
    mixedPartValues?: EvaluatedAnimationValue[];
    mixedPartActions?: ReadonlyMap<string, LayeredCharacterAction>;
    mixedHeadAnchorPartId?: string | null;
  };
  talkingAnimationElapsedMs?: number | 'rest';
  /** Transient source-canvas projection for a formal animation instance. */
  animationFrame?: {
    animationId: string;
    frameOrdinal: number;
    internalTimeMs?: number;
    offset: { x: number; y: number };
    viewport: { width: number; height: number };
    canvas: { width: number; height: number };
  };
  /** Runtime-only Head Group transform projected from the active Dialogue. */
  headGroupTransform?: EvaluatedHeadGroupTransform;
  speechHeadPartIds?: readonly string[];
  anchor: 'center';
  x: number;
  y: number;
  scaleX: number;
  scaleY: number;
  flipX: boolean;
  rotationDeg: number;
  opacity: number;
  visible: boolean;
  zIndex: number;
}

export interface EvaluatedHeadGroupTransform {
  /** Translation relative to the Character-local Head pivot. */
  translateX: number;
  translateY: number;
  scaleX: number;
  scaleY: number;
  rotationDeg: number;
}

// Editorial takes keep the same Shot and Layer IDs. Keep the selected source
// through transient frame projections without adding a Shot to JSON payloads.
export const evaluatedTakeSource = Symbol('evaluatedTakeSource');
export interface EvaluatedShot {
  readonly [evaluatedTakeSource]?: Shot;
  shotId: string;
  timeMs: number;
  backgroundLayerId: string | null;
  layers: EvaluatedLayer[];
}

function interpolate(from: number, to: number, progress: number): number {
  return from + (to - from) * progress;
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function eventEasing(event: TimelineEvent): 'linear' | 'ease-in-out' {
  if (event.type === 'scale') {
    return event.easing;
  }
  return 'linear';
}

interface ResolvedLayerVisualState {
  assetId: string | null;
  currentExpressionId: string | null;
  animationVisible?: boolean;
  animationFrame?: EvaluatedLayer['animationFrame'];
}

function resolveLayerVisualState(
  project: Project,
  layer: Layer,
  timeMs = 0,
): ResolvedLayerVisualState {
  if (layer.source.kind === 'asset') {
    return { assetId: layer.source.assetId, currentExpressionId: null };
  }
  if (layer.source.kind === 'video') {
    const videoAssetId = layer.source.assetId;
    const asset = project.assets.find((candidate) => candidate.id === videoAssetId);
    if (!asset || asset.kind !== 'video') {
      return { assetId: null, currentExpressionId: null };
    }
    const sample = evaluateFlaVideoClock({
      shotTimeMs: timeMs,
      layerStartTimeMs: layer.startTimeMs ?? 0,
      timing: asset.videoTiming,
      playbackMode: layer.source.playbackMode,
      trimStartMs: layer.source.trimStartMs,
      trimEndMs: layer.source.trimEndMs,
      heldFrameIndex: layer.source.heldFrameIndex,
      sourceFps: layer.source.sourceFps,
    });
    return {
      assetId: sample ? flaVideoFrameAssetKey(asset.id, sample.sampleIndex) : null,
      currentExpressionId: null,
    };
  }
  if (layer.source.kind === 'animation' || layer.source.kind === 'control' || layer.source.kind === 'composition' || layer.source.kind === 'particle') {
    return { assetId: null, currentExpressionId: null };
  }
  const expressionId = layer.source.expressionId;
  const character = resolveLayerCharacter(project, layer);
  if (!character) {
    return { assetId: null, currentExpressionId: null };
  }
  if (character.mode === 'adaptive-parts') {
    const expressions = character.expressions ?? [];
    const targetId = expressionId ?? character.defaultExpressionId;
    const expression = targetId
      ? expressions.find((candidate) => candidate.id === targetId)
      : undefined;
    return {
      assetId: expression?.assetId ?? null,
      currentExpressionId: expression?.id ?? null,
    };
  }
  const expression = character?.expressions.find(
    (candidate) => candidate.id === expressionId,
  );
  return {
    assetId: expression?.assetId ?? null,
    currentExpressionId: expression?.id ?? null,
  };
}

export interface AnimationPlaybackFrameState<TFrame> {
  readonly frame: TFrame;
  readonly sourceFrameIndex: number;
  readonly internalTimeMs: number;
  readonly elapsedMs: number;
  readonly completedOnce: boolean;
  readonly finished?: boolean;
}

function resolveCharacterActionHoldTimeMs(animation: ProjectAnimationDefinition): number {
  const outerEnd = Math.max(0, animation.durationMs - 1);
  if (!isFlaGraphicDefinition(animation) || animation.frames.length !== 1) return outerEnd;

  const timeline = resolveFlaGraphicPreviewTimeline(animation, true);
  if (!timeline.hasInternalTimeline) return outerEnd;
  const lastFrame = timeline.sampleAtFrameIndex(timeline.totalFrames - 1);
  // Sample the terminal authored pose so a nested Graphic does not wrap
  // while the outer action is holding at the end of its source.
  return Math.max(timeline.timelineDurationMs, lastFrame.internalTimeMs ?? 0);
}

function elapsedAnimationSourcePosition(timeMs: number, startTimeMs: number, sourceFps: number): number {
  // Resolve on-grid stamps (including negative signed frame offsets) as frame indices so 958 ms is frame 23 at 24 fps.
  return isValidFrameTime(timeMs) && isValidSignedFrameTime(startTimeMs)
    ? (Math.round(timeMs * TIMELINE_FPS / 1_000) - Math.round(startTimeMs * TIMELINE_FPS / 1_000)) *
      sourceFps / TIMELINE_FPS
    : (timeMs - startTimeMs) * sourceFps / 1_000;
}

/**
 * Shared FLA Graphic / Sequence playback frame & internal clock resolver.
 * Projects a Shot-level elapsed timeline onto frame selection and continuous
 * `internalTimeMs` so Animation layers and Graphic CharacterParts share one rule.
 */
export function resolveAnimationPlaybackFrameState<
  TAnimation extends {
    readonly frames: readonly { readonly ordinal: number; readonly startMs?: number; readonly durationMs?: number }[];
    readonly source: { readonly sourceFps: number; readonly targetKind?: string };
    readonly kind?: string;
    readonly structure?: {
      readonly timeline?: FlaGraphicInternalTimeline;
    };
  },
>(
  animation: TAnimation,
  startTimeMs: number,
  firstFrameIndex: number,
  playback: NonNullable<Layer['animationPlayback']>,
  timeMs: number,
): AnimationPlaybackFrameState<TAnimation['frames'][number]> | null {
  if (animation.frames.length === 0) {
    return null;
  }
  const elapsedMs = timeMs - startTimeMs;
  if (animation.source.targetKind === 'video-frames') {
    const state = sampleTimedFrames(animation.frames, elapsedAnimationSourcePosition(timeMs, startTimeMs, 1_000),
      playback, Math.min(firstFrameIndex, animation.frames.length - 1));
    return state && { ...state, frame: animation.frames[state.sourceFrameIndex]!, elapsedMs };
  }
  const elapsedSourcePosition = elapsedAnimationSourcePosition(timeMs, startTimeMs, animation.source.sourceFps);
  const elapsedSourceFrames = Math.floor(Math.max(0, elapsedSourcePosition));
  const firstFrame = Math.min(firstFrameIndex, animation.frames.length - 1);
  const availableFrames = animation.frames.length - firstFrame;
  const completedOnce = elapsedSourceFrames >= availableFrames;
  const sourceFrameIndex = playback.mode === 'single-frame'
    ? firstFrame
    : playback.mode === 'loop'
      ? firstFrame + (elapsedSourceFrames % availableFrames)
      : Math.min(animation.frames.length - 1, firstFrame + elapsedSourceFrames);
  const frameMs = 1_000 / Math.max(1, animation.source.sourceFps || 24);
  const firstFrameMs = Math.round(firstFrame * frameMs);
  const clampedElapsedMs = Math.max(0, elapsedMs);
  let internalTimeMs = firstFrameMs;
  if (playback.mode !== 'single-frame') {
    if (playback.mode === 'loop') {
      const timelineDurationMs =
        animation.kind === 'fla-graphic' && animation.structure
          ? collectFlaGraphicTimelineDurationMs(animation.structure.timeline)
          : 0;
      const loopDurationMs =
        animation.frames.length > 1
          ? Math.round(availableFrames * frameMs)
          : timelineDurationMs > firstFrameMs
            ? timelineDurationMs - firstFrameMs
            : 0;
      internalTimeMs =
        loopDurationMs > 0
          ? firstFrameMs + (clampedElapsedMs % loopDurationMs)
          : firstFrameMs + clampedElapsedMs;
    } else {
      internalTimeMs = firstFrameMs + clampedElapsedMs;
    }
  }
  const frame = animation.frames[sourceFrameIndex];
  if (!frame) {
    return null;
  }
  return {
    frame,
    sourceFrameIndex,
    internalTimeMs,
    elapsedMs,
    completedOnce,
  };
}

/**
 * Returns true when an FLA Graphic Definition carries temporal motion across
 * external frames, root/nested timelines, or multi-frame nested symbol instances.
 * Static single-frame Graphics stay pinned at frame 0 / resting clock.
 */
export function hasFlaGraphicTemporalPlayback(
  definition: FlaGraphicDefinition,
): boolean {
  if (definition.frames.length > 1) return true;
  if (!definition.structure) return false;
  if (
    collectFlaGraphicTimelineDurationMs(
      definition.structure.timeline,
      definition.structure,
    ) > 0
  ) {
    return true;
  }
  const visitedSymbolDefs = new Set<string>();
  const hasAnimatedNestedSymbol = (
    nodes: readonly FlaGraphicStructureNode[],
  ): boolean => {
    for (const node of nodes) {
      if (node.type === 'symbol') {
        const nestedDefId = node.nestedDefinitionId;
        const nestedDef = nestedDefId
          ? definition.structure?.symbolDefinitions?.[nestedDefId]
          : undefined;
        if (nestedDef) {
          if ((nestedDef.sourceFrameCount ?? 1) > 1) return true;
          if (nestedDefId && !visitedSymbolDefs.has(nestedDefId)) {
            visitedSymbolDefs.add(nestedDefId);
            if (hasAnimatedNestedSymbol(nestedDef.children)) return true;
          }
        }
        if (node.children && hasAnimatedNestedSymbol(node.children)) return true;
      } else if (node.type === 'group' && hasAnimatedNestedSymbol(node.children)) {
        return true;
      }
    }
    return false;
  };
  return definition.structure.frames.some((frame) =>
    frame.layers.some((layer) => hasAnimatedNestedSymbol(layer.nodes)),
  );
}

function resolveAnimationFrame(
  animation: ProjectAnimationDefinition | undefined,
  startTimeMs: number,
  firstFrameIndex: number,
  playback: NonNullable<Layer['animationPlayback']>,
  timeMs: number,
  selectedSourceFrameIndex?: number,
  range?: Layer['animationSourceRange'],
  rangeFirstFrame?: number,
): ResolvedLayerVisualState {
  if (!animation || animation.frames.length === 0) {
    return {
      assetId: null,
      currentExpressionId: null,
      animationVisible: false,
    };
  }
  const selectedSample = selectedSourceFrameIndex !== undefined && supportsAnimationFrameSwitch(animation)
    ? resolveFlaGraphicPreviewTimeline(animation, true).sampleAtFrameIndex(selectedSourceFrameIndex - animation.source.startFrameIndex)
    : undefined;
  const state = range
    ? resolveAnimationSegmentFrame(animation, range, startTimeMs, playback, timeMs, rangeFirstFrame)
    : resolveAnimationPlaybackFrameState(animation, startTimeMs, firstFrameIndex, playback, timeMs);
  if (!state) {
    return {
      assetId: null,
      currentExpressionId: null,
      animationVisible: false,
    };
  }
  const { elapsedMs, completedOnce, finished } = state;
  const frame = selectedSample ? animation.frames[selectedSample.frameOrdinal] ?? state.frame : state.frame;
  const internalTimeMs = selectedSample?.internalTimeMs ?? state.internalTimeMs;
  return {
    // Native FLA Graphic Definitions have no baked frame media asset; the
    // structured animationFrame below is their display source.
    assetId: frame.assetId ?? null,
    currentExpressionId: null,
    animationVisible:
      elapsedMs >= 0 &&
      !(playback.endBehavior === 'hide' && (finished ?? (playback.mode === 'once' && completedOnce))),
    animationFrame: {
      animationId: animation.id,
      frameOrdinal: frame.ordinal,
      internalTimeMs,
      offset: frame.offset,
      viewport: {
        width: frame.sourceViewport.width,
        height: frame.sourceViewport.height,
      },
      canvas: animation.source.canvas,
    },
  };
}

function resolveAnimationSegmentFrame(
  animation: ProjectAnimationDefinition,
  range: NonNullable<Layer['animationSourceRange']>,
  startTimeMs: number,
  playback: NonNullable<Layer['animationPlayback']>,
  timeMs: number,
  firstFrame = range.firstFrame,
): AnimationPlaybackFrameState<ProjectAnimationDefinition['frames'][number]> | null {
  const timeline = resolveFlaGraphicPreviewTimeline(animation, true);
  if (range.lastFrame >= timeline.totalFrames) return null;
  const elapsedMs = timeMs - startTimeMs;
  if (animation.source.targetKind === 'video-frames') {
    const state = sampleTimedFrames(animation.frames, elapsedAnimationSourcePosition(timeMs, startTimeMs, 1_000),
      playback, range.firstFrame, range.lastFrame, firstFrame);
    return state && { ...state, frame: animation.frames[state.sourceFrameIndex]!, elapsedMs };
  }
  const elapsedFrames = Math.max(0, elapsedAnimationSourcePosition(timeMs, startTimeMs, timeline.fps));
  const length = range.lastFrame - range.firstFrame + 1;
  const position = firstFrame - range.firstFrame + elapsedFrames;
  const completedOnce = position >= length;
  const local = playback.mode === 'single-frame' ? firstFrame - range.firstFrame
    : playback.mode === 'loop' ? position % length
    : completedOnce ? length - 1 : position;
  const sourceFrameIndex = range.firstFrame + Math.floor(local);
  const { frameOrdinal } = timeline.sampleAtFrameIndex(sourceFrameIndex);
  const frame = animation.frames[frameOrdinal];
  if (!frame) return null;
  return {
    frame, sourceFrameIndex, elapsedMs, completedOnce,
    internalTimeMs: (range.firstFrame + local) * 1_000 / timeline.fps,
  };
}

export function findGraphicPlaybackAtTime(
  events: readonly TimelineEvent[],
  layerId: string,
  animationId: string,
  timeMs: number,
): GraphicPlaybackEvent | undefined {
  return events.find((event): event is GraphicPlaybackEvent => event.type === 'graphic-playback' &&
    event.layerId === layerId && event.animationId === animationId && event.startMs <= timeMs && timeMs < event.endMs);
}

function resolveExpressionState(
  project: Project,
  layer: Layer,
  expressionId: string,
  fallbackExpressionId: string | undefined,
): ResolvedLayerVisualState {
  const character = resolveLayerCharacter(project, layer);
  if (!character) {
    return { assetId: null, currentExpressionId: null };
  }
  if (character.mode === 'adaptive-parts' && !character.faceBinding) {
    return { assetId: null, currentExpressionId: null };
  }
  const expressions = character.expressions ?? [];
  const target =
    expressions.find(
      (candidate) => candidate.id === expressionId,
    ) ??
    expressions.find(
      (candidate) => candidate.id === fallbackExpressionId,
    );
  return {
    assetId: target?.assetId ?? null,
    currentExpressionId: target?.id ?? null,
  };
}

export interface EvaluatedLayerPreTrackState {
  readonly basePose: LayerBasePose;
  readonly motion: EvaluatedLayerMotion;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly rotationDeg: number;
  readonly opacity: number;
  readonly flipX: boolean;
  readonly visible: boolean;
  readonly controlledByMove: boolean;
  readonly controlledByScale: boolean;
  readonly assetId: string | null;
  readonly currentExpressionId: string | null;
  readonly animationVisible: boolean;
  readonly animationFrame?: EvaluatedLayer['animationFrame'];
}

function lastPreparedMouthCue(cues: readonly MouthCueEvent[], timeMs: number): MouthCueState | 'none' {
  for (let i = cues.length - 1; i >= 0; i--) {
    const cue = cues[i]!;
    if (cue.startMs <= timeMs) return cue.state;
  }
  return 'none';
}

export interface LayerEvaluationIndex {
  readonly events: readonly TimelineEvent[];
  readonly moves: readonly MoveEvent[];
  readonly shakes: readonly ShakeEvent[];
  readonly lookups: PreparedShotLookups;
}

// One held pose per compiled immutable layer and exact set of events.
// World dependencies, masks, locks and caller-specific projections continue
// through the same formal evaluation after this cache.
const localPoseByPreparation =
  new WeakMap<LocalLayerActivity, { boundary: number; pose: EvaluatedLayer }>();

function discreteSwitchTime(timeMs: number, graphicFrameTimeMs: number | undefined, durationMs: number) {
  return graphicFrameTimeMs !== undefined && graphicFrameTimeMs !== timeMs &&
    graphicFrameTimeMs === resolveExportFrameAuthoringTime(timeMs, durationMs) ? graphicFrameTimeMs : timeMs;
}

function localPoseBoundary(boundaries: readonly number[], timeMs: number, switchTimeMs: number): number | undefined {
  let lo = 0;
  let hi = boundaries.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (boundaries[mid]! <= timeMs) lo = mid + 1;
    else hi = mid;
  }
  // A switch across the next boundary can coexist with motion sampled just
  // before it. Neither adjacent interval owns that mixed sample.
  return switchTimeMs > timeMs && boundaries[lo] === switchTimeMs ? undefined : lo;
}

export interface ShotEvaluationOptions {
  readonly observeActionMix?: boolean;
  readonly continuousCompositionClock?: true;
  readonly compositionClockDirection?: CompositionClockDirection;
  readonly compositionSampleTimeMs?: number;
  graphicFrameTimeMs?: number;
  includeShake?: boolean;
}

/**
 * Evaluate `Static/Basis -> legacy TimelineEvents -> legacy Shake` before any
 * Layer Property Track composition. Shared by the Shot evaluator and
 * LayerMotionService back-solving.
 */
export function evaluateLayerPreTrackState(
  shot: Shot,
  layer: Layer,
  requestedTimeMs: number,
  project: Project,
  eventsOverride?: readonly TimelineEvent[],
  graphicFrameTimeMs?: number,
  index?: LayerEvaluationIndex,
): EvaluatedLayerPreTrackState {
  const timeMs = Math.max(
    0,
    Math.min(Math.round(requestedTimeMs), shot.durationMs),
  );
  const lookups = index?.lookups;
  const layerBasis = layer.shotMotion?.graphicBasis;
  const basePose: LayerBasePose = layerBasis
    ? { ...layerBasis.baseTransform }
    : {
        x: layer.x,
        y: layer.y,
        scaleX: layer.scaleX,
        scaleY: layer.scaleY,
        rotationDeg: layer.rotationDeg,
      };
  let scaleX = basePose.scaleX;
  let scaleY = basePose.scaleY;
  const rotationDeg = basePose.rotationDeg;
  let opacity = layer.opacity;
  let flipX = layer.flipX;
  let visible = layer.visible;
  const animationSource =
    layer.source.kind === 'animation' ? layer.source : null;
  const animation = animationSource
    ? (lookups
        ? lookups.animations.get(animationSource.animationId)
        : project.animations.find((entry) => entry.id === animationSource.animationId))
    : undefined;
  const graphicTimeMs = animation && isFlaGraphicDefinition(animation)
    ? graphicFrameTimeMs ?? timeMs
    : timeMs;
  // A floor-rounded export sample can be 1 ms before its authored frame.
  // Only explicit frame cues opt in. A millisecond edit can land at the same timestamp.
  const switchTimeMs = discreteSwitchTime(graphicTimeMs, graphicFrameTimeMs, shot.durationMs);
  const resolvedTimeLink = animationSource
    ? resolveLayerAnimationTimeLink(shot, layer)
    : { status: 'none' as const };
  const activeTimeLink =
    resolvedTimeLink.status === 'active' ? resolvedTimeLink : null;
  const effectiveStartTimeMs = activeTimeLink
    ? activeTimeLink.startMs
    : (layer.startTimeMs ?? 0);
  const insideTimeLinkWindow = activeTimeLink
    ? !activeTimeLink.outOfShotBounds &&
      graphicTimeMs >= activeTimeLink.visibleStartMs &&
      graphicTimeMs < activeTimeLink.visibleEndMs
    : true;
  const events = index
    ? index.events
    : [...(eventsOverride ?? shot.timelineEvents.filter((event) => event.layerId === layer.id))].sort(
        compareTimelineEventOrder,
      );
  const playbackRange = animationSource && graphicTimeMs >= effectiveStartTimeMs
    ? findGraphicPlaybackAtTime(events, layer.id, animationSource.animationId, graphicTimeMs)
    : undefined;
  const frameSwitch = !playbackRange && animationSource && events.filter((event) =>
    event.type === 'graphic-frame' && event.animationId === animationSource.animationId &&
    event.startMs <= (animation?.source.targetKind === 'image-sequence' ? switchTimeMs : graphicTimeMs)).at(-1);
  const initialVisual = animationSource && playbackRange
    ? resolveAnimationFrame(animation, playbackRange.playbackStartMs,
        playbackRange.firstFrame, playbackRange.playback, graphicTimeMs, undefined, playbackRange.range, playbackRange.firstFrame)
    : animationSource
    ? resolveAnimationFrame(
        animation,
        effectiveStartTimeMs,
        layer.animationFirstFrame ?? 0,
        layer.animationPlayback ?? { mode: 'once', endBehavior: 'hold' },
        graphicTimeMs,
        frameSwitch && frameSwitch.type === 'graphic-frame' ? frameSwitch.sourceFrameIndex : undefined,
        layer.animationSourceRange,
      )
    : resolveLayerVisualState(project, layer, timeMs);
  const animationVisible = (initialVisual.animationVisible ?? true) && insideTimeLinkWindow;
  let assetId = initialVisual.assetId;
  let currentExpressionId = initialVisual.currentExpressionId;

  const motion = index
    ? evaluateLayerMotionFromEvents(
        { x: basePose.x, y: basePose.y },
        index.moves,
        index.shakes,
        graphicTimeMs,
      )
    : evaluateLayerMotionAtTime(
        { id: layer.id, x: basePose.x, y: basePose.y },
        events,
        graphicTimeMs,
      );
  let controlledByMove = false;
  let controlledByScale = false;

  for (const event of events) {
    if (event.type === 'move') {
      if (graphicTimeMs >= event.startMs) controlledByMove = true;
      // Position + Shake are resolved by the single formal motion seam above.
      continue;
    }
    if (event.type === 'shake') {
      continue;
    }
    if (event.type === 'visibility') {
      if ((event.switchClock === 'frame' ? switchTimeMs : graphicTimeMs) >= event.startMs) visible = event.visible;
      continue;
    }
    // Future events (timeMs before the event starts) must not participate
    // in evaluation: skipping them leaves the layer at its base state
    // (or the state produced by earlier events) instead of overwriting it
    // with `from`. Events whose start has passed keep contributing — for
    // timeMs > endMs `rawProgress` resolves to 1, applying the final state.
    const eventTimeMs = event.type === 'expression' && event.switchClock === 'frame' ? switchTimeMs : graphicTimeMs;
    if (eventTimeMs < event.startMs) {
      continue;
    }
    const span = Math.max(1, event.endMs - event.startMs);
    const rawProgress =
      graphicTimeMs < event.startMs
        ? 0
        : graphicTimeMs > event.endMs
          ? 1
          : (graphicTimeMs - event.startMs) / span;
    const progress = event.type === 'opacity'
      ? evaluateAnimationEase(rawProgress, event.easing, event.curveToNext)
      : evaluateAnimationEase(rawProgress, eventEasing(event));

    switch (event.type) {
      case 'scale': {
        controlledByScale = true;
        scaleX = interpolate(event.from.x, event.to.x, progress);
        scaleY = interpolate(event.from.y, event.to.y, progress);
        break;
      }
      case 'opacity': {
        opacity = clamp01(interpolate(event.from, event.to, progress));
        break;
      }
      case 'expression': {
        if (layer.source.kind === 'character' && activeExpressionBake(event, layer, eventTimeMs)) {
          const resolved = resolveExpressionState(
            project,
            layer,
            event.expressionId,
            layer.source.expressionId,
          );
          if (resolved.currentExpressionId) {
            assetId = resolved.assetId;
            currentExpressionId = resolved.currentExpressionId;
          }
        }
        break;
      }
      case 'flip': {
        flipX = event.flipped;
        break;
      }
    }
  }

  return {
    basePose,
    motion,
    scaleX,
    scaleY,
    rotationDeg,
    opacity,
    flipX,
    visible,
    controlledByMove,
    controlledByScale,
    assetId,
    currentExpressionId,
    animationVisible,
    animationFrame: initialVisual.animationFrame,
  };
}

const FINAL_SCALE_TOLERANCE = 1e-12;

/**
 * Enforce that a Layer Clip v2's composed final scaleX/scaleY stay within
 * `LAYER_MIN_SCALE..LAYER_MAX_SCALE` across authored timestamps and legacy
 * ScaleEvent boundaries. Used at authoring boundaries, never to silently clamp.
 */
export function assertLayerClipFinalScalesInBounds(
  shot: Shot,
  layer: Layer,
  project: Project,
  extraTimesMs: readonly number[] = [],
): void {
  const clip = layerRootMotionClip(layer);
  if (!clip) return;
  const events = shot.timelineEvents.filter((event) => event.layerId === layer.id);
  const scaleTracks = clip.tracks.filter(
    (track) =>
      track.target.kind === 'layer' && (track.property === 'transform.scaleX' || track.property === 'transform.scaleY'),
  );
  if (scaleTracks.length === 0) return;

  const checkTimes = new Set<number>([0]);
  for (const timeMs of extraTimesMs) {
    if (Number.isFinite(timeMs)) {
      checkTimes.add(Math.max(0, Math.min(Math.round(timeMs), shot.durationMs)));
    }
  }
  for (const track of scaleTracks) {
    for (const key of track.keys) {
      checkTimes.add(Math.max(0, Math.min(Math.round(key.timeMs), shot.durationMs)));
    }
  }
  const scaleEvents = events.filter(
    (event): event is Extract<TimelineEvent, { type: 'scale' }> =>
      event.type === 'scale',
  );
  for (const event of scaleEvents) {
    checkTimes.add(Math.max(0, Math.min(Math.round(event.startMs), shot.durationMs)));
    checkTimes.add(Math.max(0, Math.min(Math.round(event.endMs), shot.durationMs)));

    if (event.from.x === event.to.x && event.from.y === event.to.y) continue;
    const eventStart = Math.max(0, Math.round(event.startMs));
    const eventEnd = Math.min(shot.durationMs, Math.round(event.endMs));
    if (eventStart >= eventEnd) continue;

    for (const track of scaleTracks) {
      for (let index = 0; index < track.keys.length - 1; index += 1) {
        const fromKey = track.keys[index]!;
        const toKey = track.keys[index + 1]!;
        if (fromKey.value === toKey.value || fromKey.interpolationToNext === 'step') {
          continue;
        }
        const overlapStart = Math.max(eventStart, fromKey.timeMs);
        const overlapEnd = Math.min(eventEnd, toKey.timeMs);
        if (overlapStart >= overlapEnd) continue;

        const startFrame = Math.max(
          0,
          Math.floor((overlapStart * TIMELINE_FPS) / 1_000) - 1,
        );
        const endFrame = Math.max(
          0,
          Math.ceil((overlapEnd * TIMELINE_FPS) / 1_000) + 1,
        );
        for (let frameIndex = startFrame; frameIndex <= endFrame; frameIndex += 1) {
          const frameMs = frameTimeMs(frameIndex, TIMELINE_FPS);
          if (frameMs >= overlapStart && frameMs <= overlapEnd) {
            checkTimes.add(frameMs);
          }
        }
      }
    }
  }

  for (const timeMs of checkTimes) {
    const preTrack = evaluateLayerPreTrackState(shot, layer, timeMs, project, events);
    const relative = evaluateLayerRelativeMotionValues(clip, layer.id, timeMs);
    for (const [axis, preScale, multiplier] of [
      ['scaleX', preTrack.scaleX, relative['transform.scaleX']],
      ['scaleY', preTrack.scaleY, relative['transform.scaleY']],
    ] as const) {
      const finalScale = preScale * multiplier;
      if (
        !Number.isFinite(finalScale) ||
        finalScale < LAYER_MIN_SCALE - FINAL_SCALE_TOLERANCE ||
        finalScale > LAYER_MAX_SCALE + FINAL_SCALE_TOLERANCE
      ) {
        throw new Error(
          `镜头“${shot.name}” F${frameIndexForTimeMs(timeMs, project.fps)} 图层“${layer.name}”最终显示缩放 ${axis}：` +
          `${preScale} × ${multiplier} = ${Number(finalScale.toPrecision(12))}，超出合法范围（${LAYER_MIN_SCALE}–${LAYER_MAX_SCALE}）。` +
          `请${finalScale < LAYER_MIN_SCALE ? '调高' : '调低'}该轴的基础缩放或关键帧倍率。`,
        );
      }
    }
  }
}

/**
 * Normalizes a requested Shot timestamp to an integer millisecond value
 * clamped within `[0, durationMs]`, matching `evaluateShotAtTime`.
 */
export function normalizeShotTimeMs(
  requestedTimeMs: number,
  durationMs: number,
): number {
  return Math.max(0, Math.min(Math.round(requestedTimeMs), durationMs));
}

/**
 * Deterministic point-state resolver for authored Mouth Cues (`rest | open | none`).
 * Depends strictly on `shot.timelineEvents`, `layerId`, and `requestedTimeMs`.
 */
export function resolveEffectiveMouthCueEvent(
  shot: Shot,
  layerId: string,
  requestedTimeMs: number,
): MouthCueEvent | undefined {
  const timeMs = normalizeShotTimeMs(requestedTimeMs, shot.durationMs);
  return shot.timelineEvents
    .filter(
      (event): event is MouthCueEvent =>
        event.type === 'mouth-cue' &&
        event.layerId === layerId &&
        event.startMs <= timeMs,
    )
    .sort(
      (left, right) =>
        left.startMs - right.startMs ||
        left.endMs - right.endMs ||
        left.id.localeCompare(right.id),
    )
    .at(-1);
}

export function resolveEffectiveMouthCue(shot: Shot, layerId: string, requestedTimeMs: number): MouthCueState | 'none' {
  return resolveEffectiveMouthCueEvent(shot, layerId, requestedTimeMs)?.state ?? 'none';
}

function resolveAuthoredMouthOpenOverride(
  project: Project,
  layer: Layer,
): {
  assetId?: string;
  mouthOverrideAssetId: string | null;
  mouthOpen?: boolean;
} | null {
  if (layer.source.kind !== 'character') return null;
  const character = resolveLayerCharacter(project, layer);
  if (
    !character ||
    (character.mode === 'adaptive-parts' && !character.faceBinding) ||
    (!character.mouthOpenAssetId && !character.mouthOpenVisualSource)
  ) {
    return null;
  }
  const mouthAsset = character.mouthOpenAssetId
    ? project.assets.find((candidate) => candidate.id === character.mouthOpenAssetId)
    : undefined;
  if (!character.mouthOpenVisualSource && mouthAsset?.kind !== 'image') {
    return null;
  }
  return {
    ...(mouthAsset?.kind === 'image' ? { assetId: mouthAsset.id } : {}),
    mouthOverrideAssetId: mouthAsset?.id ?? null,
    ...(character.mouthOpenVisualSource ? { mouthOpen: true } : {}),
  };
}

/**
 * Evaluates a validated shot into a deterministic, serializable snapshot at
 * one exact moment. Time is clamped to `[0, shot.durationMs]`. Supports all
 * seven timeline event kinds; character expression events resolve the active
 * image asset, falling back to the layer's base expression when the reference
 * is invalid (R6) instead of throwing.
 */
export function evaluateShotAtTime(
  shot: Shot,
  requestedTimeMs: number,
  project: Project,
  options?: ShotEvaluationOptions,
): EvaluatedShot {
  return evaluatePreparedShotAtTime(prepareShot(project, shot), requestedTimeMs, options);
}

/**
 * Evaluates a pre-indexed Shot snapshot at one exact moment (#1616 P100).
 * Steady-state consumers (hidden export, observation, rehearsal comparison)
 * build a PreparedShot once per Snapshot/Shot and call this per frame.
 */
export function evaluatePreparedShotAtTime(
  prepared: PreparedShot,
  requestedTimeMs: number,
  options?: ShotEvaluationOptions,
): EvaluatedShot {
  return evaluatePreparedShot(prepared, requestedTimeMs, options);
}

/** Query one object and the exact active parent/lock component. Unknown
 * topology uses the full solve; mask projection always uses the full graph. */
export function evaluatePreparedShotObjectAtTime(
  prepared: PreparedShot, layerId: string, requestedTimeMs: number, options?: ShotEvaluationOptions,
): { timeMs: number; layer: EvaluatedLayer } | undefined {
  const authored = prepared.layersById.get(layerId);
  if (!authored) return undefined;
  const output = evaluatePreparedShot(prepared, requestedTimeMs, options, authored);
  const layer = output.layers.find(entry => entry.id === layerId);
  return layer ? { timeMs: output.timeMs, layer } : undefined;
}

interface ConstraintFrameSample {
  readonly shotId: string;
  readonly projectId: string;
  readonly durationMs: number;
  readonly timeMs: number | null;
  readonly graphicTimeMs: number | undefined;
  readonly shake: boolean;
  readonly worldSpace: boolean;
  readonly catalog?: {
    readonly assets: Project['assets'];
    readonly animations: Project['animations'];
    readonly characters: Project['characters'];
  };
  readonly inputs: readonly {
    readonly layer: Layer;
    readonly events: PreparedLayerEvents;
    readonly holdBoundary?: number;
    readonly bindingKey?: LayerParentKey;
  }[];
  readonly rows: readonly EvaluatedLayer[];
}

// One derived sample per live leader, owned weakly. A new parent edge or
// authored input invalidates only the connected groups it actually affects.
const constraintFrameByLeader = new WeakMap<Layer, ConstraintFrameSample>();

type RuntimeConstraintScope = NonNullable<ReturnType<typeof resolvePreparedParentScope>>;
type RuntimeGroupProgram = {
  readonly reusable: readonly { scope: RuntimeConstraintScope; members: readonly Layer[] }[];
  readonly remainder: readonly Layer[];
};
const constraintPrograms = new WeakMap<ReadonlyMap<string, RuntimeConstraintScope>, RuntimeGroupProgram>();

function constraintProgram(groups: ReadonlyMap<string, RuntimeConstraintScope>, ordered: readonly Layer[]): RuntimeGroupProgram {
  const existing = constraintPrograms.get(groups);
  if (existing) return existing;
  const reusable: { scope: RuntimeConstraintScope; members: readonly Layer[] }[] = [];
  const covered = new Set<string>();
  for (const scope of new Set(groups.values())) {
    const members = [...scope.authored.values()];
    // Time-linked Graphics can consult external layer/event state.
    if ((members.length === 1 && !members[0]?.endEffectorLocks?.length) ||
        members.some(member => member.animationTimeLink)) continue;
    reusable.push({ scope, members });
    for (const member of members) covered.add(member.id);
  }
  const program = { reusable, remainder: ordered.filter(layer => !covered.has(layer.id)) };
  constraintPrograms.set(groups, program);
  return program;
}


function evaluatePreparedShot(
  prepared: PreparedShot, requestedTimeMs: number, options?: ShotEvaluationOptions, queriedLayer?: Layer,
): EvaluatedShot {
  const { project, shot, lookups } = prepared;
  const timeMs = normalizeShotTimeMs(requestedTimeMs, prepared.durationMs);
  const switchTimeMs = discreteSwitchTime(timeMs, options?.graphicFrameTimeMs, prepared.durationMs);
  const mayScope = queriedLayer !== undefined && !prepared.hasEndEffectorLocks;
  const lockScope = queriedLayer && prepared.hasEndEffectorLocks && prepared.hasLayerWorldSpace &&
      prepared.layersById.size === prepared.layers.length
    ? resolvePreparedConstraintGroups(prepared.layersById, timeMs)?.get(queriedLayer.id)
    : undefined;
  const parentScope = lockScope ?? (mayScope && prepared.hasLayerWorldSpace
    ? resolveActiveLayerParentScope(prepared.layersById, queriedLayer, timeMs)
    : undefined);
  const scopedLayers = parentScope ? Array.from(parentScope.authored.values())
    : queriedLayer && !prepared.hasLayerWorldSpace ? [queriedLayer] : prepared.layers;
  const coverageMaskResolution = prepared.coverageMasks;
  const includeShake = options?.includeShake !== false;
  const noShakes: readonly ShakeEvent[] = [];

  const evaluateLocalLayer = (layer: Layer): EvaluatedLayer => {
    const activity = prepared.localActivityByLayerId.get(layer.id);
    const boundary = activity && Number.isFinite(timeMs) ? localPoseBoundary(activity.boundaries, timeMs, switchTimeMs) : undefined;
    const held = boundary !== undefined && !activity!.continuous[boundary] && !options?.observeActionMix && !layer.proceduralMotion?.some(row => row.enabled);
    const cached = held ? localPoseByPreparation.get(activity!) : undefined;
    if (cached && cached.boundary === boundary) return { ...cached.pose };
    const preparedEvents = preparedLayerEvents(prepared, layer.id);
    const characterId = layer.source.kind === 'character'
      ? layer.source.characterId
      : undefined;
    const rawCharacter = characterId ? lookups.characters.get(characterId) : undefined;
    const character = rawCharacter?.mode === 'adaptive-parts' ? resolveEffectiveRig(rawCharacter, layer) : rawCharacter;
    const activeActions = layer.source.kind === 'character'
      ? preparedEvents.characterActions?.filter(event => {
          if (event.startMs > timeMs || timeMs >= event.endMs || resolveActionEventEffectiveWeight(event, timeMs) <= 0) return false;
          if (event.sourceEndBehavior !== 'release') return true;
          const action = resolveCharacterActionForLayer(character, event.actionId, layer.id);
          return !action || !('kind' in action) || !resolveCharacterActionSourceSample(event, action, timeMs)?.released;
        })
      : undefined;
    const actionEvent = activeActions?.[0];
    // #1449: an instance-scoped action copy is only playable by the Layer
    // that owns it. A foreign reference degrades to the shared origin action
    // and never silently shares the private copy.
    const characterAction = actionEvent?.type === 'character-action'
      ? resolveCharacterActionForLayer(character, actionEvent.actionId, layer.id)
      : undefined;
    const bakedAction = characterAction && 'animationId' in characterAction ? characterAction : undefined;
    const actionAnimation = bakedAction
      ? lookups.animations.get(bakedAction.animationId)
      : undefined;
    const actionFrame = actionEvent?.type === 'character-action' && actionAnimation
      ? resolveAnimationPlaybackFrameState(
          actionAnimation,
          actionEvent.startMs,
          0,
          { mode: 'once', endBehavior: 'hold' },
          timeMs,
        )
      : null;
    const activeCharacterAction = bakedAction && actionAnimation && actionFrame
      ? bakedAction
      : undefined;
    // #1492: the layered action always samples the single pure source-time
    // resolver. Unsupported authored windows degrade to the legacy
    // `shotTimeMs - event.startMs` clock rather than guessing a window.
    const primaryLayeredAction = characterAction && 'kind' in characterAction && actionEvent
      ? (() => {
          const sample = resolveCharacterActionSourceSample(actionEvent, characterAction, timeMs);
          if (!sample) {
            return {
              action: characterAction,
              localTimeMs: timeMs - actionEvent.startMs,
              sourceFrameTimeMs: frameTimeMs(Math.round(((timeMs - actionEvent.startMs) * TIMELINE_FPS) / 1_000)),
              loopIndex: 0,
              holding: false,
              mapping: {
                sourceStartMs: 0,
                sourceEndMs: actionEvent.endMs - actionEvent.startMs,
                playbackRate: 1,
                loop: false,
                passDurationMs: actionEvent.endMs - actionEvent.startMs,
                lineage: 'legacy',
                sourceStartFrameIndex: 0,
                sourceEndFrameIndex: Math.max(
                  0,
                  Math.round((((actionEvent.endMs - actionEvent.startMs) * TIMELINE_FPS) / 1_000)),
                ),
                lastEditableFrameIndex: Math.max(
                  0,
                  Math.round((((actionEvent.endMs - actionEvent.startMs) * TIMELINE_FPS) / 1_000)),
                ),
                usesAuthoredSource: false,
              } as CharacterActionSourceMapping,
            };
          }
          return {
            action: characterAction,
            localTimeMs: sample.continuousSourceTimeMs,
            ...(options?.graphicFrameTimeMs !== undefined && options.graphicFrameTimeMs !== timeMs &&
              characterAction.tracks.some(track => track.property === 'appearance.visible') ? {
              visibilityTimeMs: resolveCharacterActionSourceSample(actionEvent, characterAction, options.graphicFrameTimeMs)
                ?.continuousSourceTimeMs ?? sample.continuousSourceTimeMs,
            } : {}),
            sourceFrameTimeMs: sample.sourceFrameTimeMs,
            loopIndex: sample.loopIndex,
            holding: sample.holding,
            mapping: sample.mapping,
          };
        })()
      : undefined;
    const layerEvents = preparedEvents.authored;
    const characterPartAttachments = character?.mode === 'adaptive-parts' &&
      layerEvents.some(event => event.type === 'character-part-attachment')
      // A floored Export sample (41ms) and authoring Frame 1 (42ms) are
      // the same raster frame; use the existing visual-switch clock.
      ? [...resolveCharacterPartAttachmentsAtTime(layerEvents, layer.id, switchTimeMs).values()]
      : undefined;
    const activeSkinId =
      layer.source.kind === 'character' && rawCharacter && rawCharacter.mode !== 'composite'
        ? resolveActiveSkinIdAtTime(
            rawCharacter,
            layer,
            layerEvents,
            options?.graphicFrameTimeMs ?? timeMs,
          )
        : undefined;
    const preTrack = evaluateLayerPreTrackState(
      shot,
      layer,
      timeMs,
      project,
      layerEvents,
      options?.graphicFrameTimeMs,
      {
        events: preparedEvents.all,
        moves: preparedEvents.moves,
        shakes: includeShake ? preparedEvents.shakes : noShakes,
        lookups,
      },
    );
    // #1460: the pin-warp mesh is resolved once per frame by the single
    // formal evaluator; renderers never re-derive poses or deformation.
    // Asset lookup stays inside the authored-warp branch so a Layer without
    // `pinWarp` takes the exact pre-#1460 evaluation path (and structural
    // probe callers without a full Project are unaffected).
    let pinWarpAsset: { readonly width: number; readonly height: number; readonly kind: string } | null = null;
    if (layer.pinWarp && layer.source.kind === 'asset') {
      const sourceAssetId = layer.source.assetId;
      const sourceAsset = lookups.assets.get(sourceAssetId);
      if (sourceAsset?.kind === 'image') pinWarpAsset = sourceAsset;
    }
    const pinWarp = layer.pinWarp
      ? evaluateLayerPinWarp({
          pinWarp: layer.pinWarp,
          sourceKind: layer.source.kind,
          asset: pinWarpAsset,
          vectorRect: layer.source.kind === 'animation' ? pinWarpRectForGraphic(lookups.animations.get(layer.source.animationId)) : null,
          timeMs,
        })
      : undefined;
    const clip = layer.shotMotion;
    const rootMotionClip = layerRootMotionClip(layer);
    // Floor-rounded export frames must still hit authored image root keys.
    // Keep legacy events and other layer clocks on the requested sample time.
    const useAuthoredFrame = clip?.graphicBasis || (layer.source.kind === 'asset' && rootMotionClip);
    const clipTimeMs = useAuthoredFrame ? options?.graphicFrameTimeMs ?? timeMs : timeMs;
    const shotMotionValues = clip ? evaluateAnimationClipAtTime(clip, clipTimeMs, options?.graphicFrameTimeMs ?? clipTimeMs) : undefined;
    const authoredAnimationValues = clip?.graphicBasis ? shotMotionValues
      : clip?.adaptiveBasis || clip?.nodeBases
        ? shotMotionValues?.filter(({ target }) => target.kind !== 'layer')
        : undefined;
    const baseAnimationValues = character?.mode === 'adaptive-parts' && layer.characterBoneBasePose
      ? composeCharacterBoneBasePoseValues(authoredAnimationValues ?? [], layer.id, character, layer.characterBoneBasePose)
      : authoredAnimationValues;
    const controllerComposition = character?.mode === 'adaptive-parts' && character.controllers?.length
      ? composeCharacterControllerValues(character, layer, timeMs, baseAnimationValues ?? [])
      : undefined;
    const animationValues = controllerComposition
      ? (controllerComposition.values.length > 0 ? controllerComposition.values : baseAnimationValues)
      : baseAnimationValues;
    const faceTransform =
      clip?.nodeBases
        ? evaluateCompositeFacePoseAtTime(project, layer, timeMs, animationValues) ??
          undefined
        : undefined;
    const hasControllerDrivenBone = Boolean(
      controllerComposition?.values.some((entry) => entry.target.kind === 'character-bone'),
    );
    // V5 / R006: Evaluate overlapping/blended NLA layered character action segments
    // across BOTH Part tracks AND Bone tracks (even for pure-Part characters without bones!).
    let actionMixedBoneValues: EvaluatedAnimationValue[] | undefined;
    let actionMixedPartValues: EvaluatedAnimationValue[] | undefined;
    let channelMix: readonly CharacterActionChannelMix[] | undefined;
    let observedPose: readonly EvaluatedAnimationValue[] | undefined;
    let mixedPartActions: ReadonlyMap<string, LayeredCharacterAction> | undefined;
    let mixedHeadAnchorPartId: string | null | undefined;
    const activeLayeredSegments: CharacterActionMixSegment[] = [];
    if (character?.mode === 'adaptive-parts') {
      for (const ev of preparedEvents.characterActions ?? []) {
        if (timeMs < ev.startMs || timeMs > ev.endMs) continue;
        // Half-open unless at exact shot end matching event end
        if (timeMs === ev.endMs && timeMs < shot.durationMs) continue;
        const act = resolveCharacterActionForLayer(character, ev.actionId, layer.id);
        if (!act || !('kind' in act)) continue;
        const sample = resolveCharacterActionSourceSample(ev, act, timeMs);
        if (sample?.released) continue;
        const localTimeMs = sample ? sample.continuousSourceTimeMs : Math.max(0, timeMs - ev.startMs);
        const effectiveWeight = resolveActionEventEffectiveWeight(ev, timeMs);
        if (effectiveWeight <= 0) continue;
        activeLayeredSegments.push({
          eventId: ev.id,
          eventStartMs: ev.startMs,
          priority: ev.priority ?? 0,
          weight: effectiveWeight,
          blendMode: ev.blendMode ?? 'override',
          ...(ev.mask ? { mask: ev.mask } : {}),
          ...(ev.referenceTimeMs !== undefined ? { referenceTimeMs: ev.referenceTimeMs } : {}),
          action: act,
          localTimeMs,
          ...(options?.graphicFrameTimeMs !== undefined ? {
            visibilityTimeMs: resolveCharacterActionSourceSample(ev, act, options.graphicFrameTimeMs)?.continuousSourceTimeMs ?? localTimeMs,
          } : {}),
          ...(ev.amplitudeScale !== undefined ? { amplitudeScale: ev.amplitudeScale } : {}),
          ...(ev.directionSign !== undefined ? { directionSign: ev.directionSign } : {}),
        });
      }
      const hasBoneActionTracks = activeLayeredSegments.some((seg) => (seg.action.boneTracks?.length ?? 0) > 0);
      const hasPartActionTracks = activeLayeredSegments.some((seg) => seg.action.tracks.length > 0);
      // A primary segment may be present for timeline metadata but contribute
      // no pose (e.g. at the first frame of a fade). Do not render its legacy
      // tracks or pivot as a fallback.
      const inactivePrimaryPartPose = Boolean(primaryLayeredAction &&
        (primaryLayeredAction.action.tracks.length || primaryLayeredAction.action.partPivotOffsets?.length ||
          primaryLayeredAction.action.headAnchorPartId) &&
        !activeLayeredSegments.some(segment => segment.eventId === actionEvent?.id));
      const requiresNlaPartMix = inactivePrimaryPartPose ||
        (hasPartActionTracks &&
        (activeLayeredSegments.length > 1 ||
          activeLayeredSegments.some(
            (seg) =>
              seg.weight < 1 ||
              seg.blendMode === 'additive' ||
              seg.mask !== undefined ||
              seg.amplitudeScale !== undefined ||
              seg.directionSign !== undefined,
          )));
      const needsPartAnchors = requiresNlaPartMix && (inactivePrimaryPartPose || activeLayeredSegments.some(({ action }) =>
        action.headAnchorPartId !== undefined || Boolean(action.partPivotOffsets?.length)));
      if ((hasBoneActionTracks && (character.bones?.length ?? 0) > 0) || requiresNlaPartMix || options?.observeActionMix) {
        const mixed = mixCharacterActionSegments({
          layerId: layer.id,
          character,
          segments: activeLayeredSegments,
          baseValues: animationValues ?? [],
          observe: options?.observeActionMix || needsPartAnchors,
        });
        if (options?.observeActionMix) {
          channelMix = mixed.channelMix;
          observedPose = mixed.values;
        }
        if (needsPartAnchors) {
          const segments = new Map(activeLayeredSegments.map(segment => [segment.eventId, segment]));
          const drivers = new Map<string, CharacterActionMixSegment>();
          let anchor: CharacterActionMixSegment | undefined;
          for (const { target, property, contributors } of mixed.channelMix) {
            if (target.kind !== 'character-part' || !property.startsWith('transform.')) continue;
            const partId = target.partId;
            for (const contributor of contributors) {
              const segment = segments.get(contributor.eventId)!;
              // Translation follows the combined pose but does not define a
              // pivot. A mask that leaves only offsets cannot seize rotation's basis.
              if ((property === 'transform.rotationDeg' || property === 'transform.scaleX' || property === 'transform.scaleY') &&
                  segment.action.partPivotOffsets?.some(entry => entry.partId === partId)) {
                const incumbent = drivers.get(partId);
                if (!incumbent || compareCharacterActionMixSegments(incumbent, segment) < 0) drivers.set(partId, segment);
              }
              if (segment.action.headAnchorPartId === partId &&
                  (!anchor || compareCharacterActionMixSegments(anchor, segment) < 0)) anchor = segment;
            }
          }
          mixedPartActions = new Map([...drivers].map(([partId, segment]) => [partId, segment.action]));
          mixedHeadAnchorPartId = anchor?.action.headAnchorPartId ?? null;
        }
        if (hasBoneActionTracks && (character.bones?.length ?? 0) > 0) {
          const boneOnly = mixed.values.filter((v) => v.target.kind === 'character-bone');
          if (boneOnly.length > 0) actionMixedBoneValues = boneOnly;
        }
        if (requiresNlaPartMix) {
          const partOnly = mixed.values.filter((v) => v.target.kind === 'character-part');
          actionMixedPartValues = partOnly;
        }
      }
    }

    const boneEvalValues = actionMixedBoneValues
      ? (() => {
          const byKey = new Map<string, EvaluatedAnimationValue>();
          for (const entry of animationValues ?? []) {
            if (entry.target.kind === 'character-bone') {
              byKey.set(`${entry.target.boneId}:${entry.property}`, entry);
            }
          }
          for (const entry of actionMixedBoneValues) {
            if (entry.target.kind === 'character-bone') {
              byKey.set(`${entry.target.boneId}:${entry.property}`, entry);
            }
          }
          return [...byKey.values()];
        })()
      : (animationValues ?? []);

    const characterBonePose =
      (clip?.adaptiveBasis || layer.characterBoneBasePose || hasControllerDrivenBone || Boolean(actionMixedBoneValues?.length)) &&
      character?.mode === 'adaptive-parts' &&
      (character.bones?.length ?? 0) > 0
        ? evaluatedCharacterBonePoseList(
            evaluateCharacterBonePose({
              character,
              values: boneEvalValues,
              layerId: layer.id,
            }),
          )
        : undefined;
    const finalTransform: LayerBasePose =
      rootMotionClip
        ? composeAnimatedLayerTransform(
            rootMotionClip.graphicBasis ?? { kind: 'layer', layerId: layer.id },
            {
              x: preTrack.motion.displayPosition.x,
              y: preTrack.motion.displayPosition.y,
              scaleX: preTrack.scaleX,
              scaleY: preTrack.scaleY,
              rotationDeg: preTrack.rotationDeg,
            },
            preTrack.flipX,
            shotMotionValues ?? [],
          )
        : {
            x: preTrack.motion.displayPosition.x,
            y: preTrack.motion.displayPosition.y,
            scaleX: preTrack.scaleX,
            scaleY: preTrack.scaleY,
            rotationDeg: preTrack.rotationDeg,
          };

    const mouthCue =
      layer.source.kind === 'character'
        ? (preparedEvents.mouthCues
            ? lastPreparedMouthCue(preparedEvents.mouthCues, timeMs)
            : 'none')
        : 'none';
    const mouthOpenOverride =
      mouthCue === 'open'
        ? resolveAuthoredMouthOpenOverride(project, layer)
        : null;

    const effectStack = evaluateLayerEffectStack(layer.effectStack, timeMs);
    const controllerRoot = layer.proceduralMotion?.length
      ? sampleLayerProceduralRoot(finalTransform, layer.proceduralMotion, timeMs, switchTimeMs) : undefined;
    const pose: EvaluatedLayer = {
      ...(effectStack ? { effectStack } : {}),
      id: layer.id,
      ...(pinWarp ? { pinWarp } : {}),
      ...(animationValues ? { animationValues, animationTimeMs: timeMs } : {}),
      ...(layer.source.kind === 'composition' ? {
        animationTimeMs: options?.continuousCompositionClock || options?.compositionSampleTimeMs !== undefined
          ? Math.max(0, Math.min(options.compositionSampleTimeMs ?? requestedTimeMs, prepared.durationMs)) : timeMs,
        ...(options?.continuousCompositionClock || options?.compositionSampleTimeMs !== undefined ? {
          continuousCompositionClock: true as const, compositionClockDirection: options.compositionClockDirection,
        } : {}),
      } : {}),
      ...(actionMixedBoneValues && layer.endEffectorLocks?.length ? { actionBoneValues: boneEvalValues } : {}),
      ...(characterPartAttachments?.length ? { characterPartAttachments } : {}),
      ...(switchTimeMs !== timeMs && layerEvents.some(event =>
        event.type === 'character-part-order' && event.startMs > timeMs && event.startMs <= switchTimeMs)
        ? { visualSwitchTimeMs: switchTimeMs } : {}),
      ...(activeSkinId !== undefined ? { activeSkinId } : {}),
      ...(faceTransform ? { faceTransform } : {}),
      ...(characterBonePose?.length ? { characterBonePose } : {}),
      assetId: actionFrame?.frame.assetId ?? mouthOpenOverride?.assetId ?? preTrack.assetId ?? '',
      currentExpressionId:
        layerEvents.some((event) => {
          if (event.type !== 'expression') return false;
          const at = event.switchClock === 'frame' ? switchTimeMs : timeMs;
          return event.startMs <= at && activeExpressionBake(event, layer, at);
        })
          ? preTrack.currentExpressionId
          : controllerComposition?.expressionId ?? preTrack.currentExpressionId,
      ...(activeCharacterAction ? { characterAction: activeCharacterAction } : {}),
      ...(primaryLayeredAction ? {
        layeredCharacterAction: {
          ...primaryLayeredAction,
          ...(channelMix ? { channelMix, observedPose } : {}),
          ...(mixedPartActions ? { mixedPartActions, mixedHeadAnchorPartId } : {}),
          ...(actionMixedPartValues ? { mixedPartValues: actionMixedPartValues } : {}),
          ...(options?.observeActionMix || activeLayeredSegments.length > 1 || activeLayeredSegments.some(segment => segment.weight < 1)
            ? { mix: activeLayeredSegments } : {}),
        },
      } : {}),
      mouthOverrideAssetId: mouthOpenOverride?.mouthOverrideAssetId ?? null,
      ...(mouthOpenOverride?.mouthOpen ? { mouthOpen: true } : {}),
      ...(actionFrame && actionAnimation
        ? {
            animationFrame: {
              animationId: actionAnimation.id,
              frameOrdinal: actionFrame.frame.ordinal,
              internalTimeMs: Math.min(
                actionFrame.internalTimeMs,
                resolveCharacterActionHoldTimeMs(actionAnimation),
              ),
              offset: actionFrame.frame.offset,
              viewport: {
                width: actionFrame.frame.sourceViewport.width,
                height: actionFrame.frame.sourceViewport.height,
              },
              canvas: actionAnimation.source.canvas,
            },
          }
        : preTrack.animationFrame
        ? { animationFrame: preTrack.animationFrame }
        : {}),
      ...(layer.source.kind === 'control' ? { control: true } : {}),
      anchor: layer.anchor,
      x: controllerRoot?.x ?? finalTransform.x,
      y: controllerRoot?.y ?? finalTransform.y,
      ...(controllerRoot?.activeIds.length ? { proceduralMotion: { activeIds: controllerRoot.activeIds, contactId: controllerRoot.contactId, ...(controllerRoot.repeats && { repeats: controllerRoot.repeats }) } } : {}),
      scaleX: finalTransform.scaleX,
      scaleY: finalTransform.scaleY,
      flipX: preTrack.flipX,
      rotationDeg: finalTransform.rotationDeg,
      opacity: preTrack.opacity,
      visible: preTrack.visible && preTrack.animationVisible,
      zIndex: layer.zIndex,
      ...(layer.visualEffects ? { visualEffects: layer.visualEffects } : {}),
    };
    if (held) localPoseByPreparation.set(activity!, { boundary, pose: { ...pose } });
    return pose;
  };

  // The mask projection is resolved exactly once, after the final bone /
  // parent-space evaluation. The end-effector lock pass (#1456) re-parents the
  // Shot from the raw Layers, so projecting masks before it would drop them on
  // every solved frame (#1464 R1).
  const activeParentScope = parentScope ?? (
    prepared.hasLayerWorldSpace && prepared.layersById.size === prepared.layers.length
      ? resolvePreparedParentScope(prepared.layersById, timeMs) : undefined
  );
  const solve = (members: readonly Layer[], scope = activeParentScope): EvaluatedLayer[] => {
    const local = members.map(evaluateLocalLayer);
    const reparent = (rows: EvaluatedLayer[]) => prepared.hasLayerWorldSpace
      ? applyLayerParenting(project, shot, rows, timeMs, scope) : rows;
    const parented = reparent(local);
    return prepared.hasEndEffectorLocks
      ? applyEndEffectorLocks(project, local, parented, timeMs, reparent, members)
      : parented;
  };
  const groups = queriedLayer === undefined && hasPreparedShotRuntime(prepared) &&
      (prepared.hasLayerWorldSpace || prepared.hasEndEffectorLocks) &&
      prepared.layersById.size === prepared.layers.length
    ? resolvePreparedConstraintGroups(prepared.layersById, timeMs) : undefined;
  const program = !options?.observeActionMix && groups ? constraintProgram(groups, scopedLayers) : undefined;
  let lockedLayers: EvaluatedLayer[];
  if (program?.reusable.length) {
    const byId = new Map<string, EvaluatedLayer>();
    for (const { scope: group, members } of program.reusable) {
      const layer = members[0]!;
      const inputs = members.map(member => {
        const activity = prepared.localActivityByLayerId.get(member.id);
        const boundary = activity && !member.endEffectorLocks?.length && !member.depthKeys?.length && !member.proceduralMotion?.some(row => row.enabled) &&
          Number.isFinite(timeMs) ? localPoseBoundary(activity.boundaries, timeMs, switchTimeMs) : undefined;
        return {
          layer: member,
          events: preparedLayerEvents(prepared, member.id),
          holdBoundary: boundary !== undefined && !activity!.continuous[boundary] ? boundary : undefined,
          bindingKey: group.bindings.get(member.id)?.key,
        };
      });
      const heldAcrossTime = inputs.every(input => input.holdBoundary !== undefined);
      const clock = heldAcrossTime ? null : timeMs;
      const graphicClock = heldAcrossTime ? undefined : options?.graphicFrameTimeMs;
      // Simple image/control poses and ordinary parent edges never read the
      // catalog. Do not drop their solved worlds for an unrelated media edit.
      // Rich sources, attachment targets and pin-warps keep the conservative
      // catalog identity; the mask projection below always runs on the frame.
      const usesCatalog = members.some(member =>
        (member.source.kind !== 'asset' && member.source.kind !== 'control') ||
        member.pinWarp || group.bindings.get(member.id)?.parentAttachment);
      const previous = constraintFrameByLeader.get(layer);
      let rows: readonly EvaluatedLayer[];
      if (previous && previous.projectId === project.id && previous.shotId === shot.id &&
          previous.durationMs === prepared.durationMs && previous.timeMs === clock &&
          previous.graphicTimeMs === graphicClock && previous.shake === includeShake &&
          previous.worldSpace === prepared.hasLayerWorldSpace &&
          (usesCatalog
            ? previous.catalog?.assets === project.assets && previous.catalog.animations === project.animations &&
              previous.catalog.characters === project.characters
            : !previous.catalog) &&
          previous.inputs.length === inputs.length && previous.inputs.every((saved, index) => {
            const input = inputs[index]!;
            return saved.layer === input.layer && saved.events === input.events &&
              saved.holdBoundary === input.holdBoundary && saved.bindingKey === input.bindingKey;
          })) {
        rows = previous.rows;
      } else {
        rows = solve(members, group);
        constraintFrameByLeader.set(layer, {
          projectId: project.id, shotId: shot.id, durationMs: prepared.durationMs,
          timeMs: clock, graphicTimeMs: graphicClock, shake: includeShake, worldSpace: prepared.hasLayerWorldSpace,
          catalog: usesCatalog ? { assets: project.assets, animations: project.animations, characters: project.characters } : undefined,
          inputs,
          rows,
        });
      }
      for (const row of rows) byId.set(row.id, { ...row });
    }
    for (const row of solve(program.remainder)) byId.set(row.id, row);
    lockedLayers = scopedLayers.map(layer => byId.get(layer.id)!);
  } else {
    lockedLayers = solve(scopedLayers);
  }
  // External adjustment stacks depend on the current Shot and clock, not
  // just a held target or its parent group. Like masks, attach them after
  // the retained pose solve so edits/seeks do not invalidate unrelated poses.
  const adjustmentsFor = prepareLayerAdjustmentPasses(shot, timeMs);
  return {
    ...(project.activeEditorialSequenceId && project.shotTakes?.length &&
      findShotById(project.shots, shot.id) !== shot && { [evaluatedTakeSource]: shot }),
    shotId: shot.id,
    timeMs,
    backgroundLayerId: shot.backgroundLayerId,
    layers: applyResolvedCoverageMasks(lockedLayers.map(cachedRow => {
      const authored = prepared.layersById.get(cachedRow.id);
      const adjustments = authored && adjustmentsFor?.(authored);
      const row = adjustments?.length ? { ...cachedRow, adjustments } : cachedRow;
      const controllers = authored?.proceduralMotion;
      if (!controllers?.some(controller => controller.kind === 'squash' &&
        Boolean(sampleLayerProceduralController(controller, timeMs)?.amount))) return row;
      const center = authored?.shotMotion?.adaptiveBasis?.fixedCharacterCenter;
      const lockedIds = new Set(authored?.endEffectorLocks?.filter(lock => characterEndEffectorLockActiveAt(lock, timeMs)).map(lock => lock.boneId));
      const locks = center ? row.characterBonePose?.filter(pose => lockedIds.has(pose.boneId)) ?? [] : [];
      if (locks.length > 1 && row.proceduralMotion)
        return { ...row, proceduralMotion: { ...row.proceduralMotion, surfaceLimited: 'multiple-locked-contacts' as const } };
      const foot = locks[0]?.world;
      return sampleLayerProceduralSurface(row, controllers, timeMs, foot && center
        ? { x: foot.tx - center.x, y: foot.ty - center.y } : undefined);
    }), coverageMaskResolution),
  };
}

interface ActiveEndEffectorLockCandidate {
  readonly character: Extract<Project['characters'][number], { mode: 'adaptive-parts' }>;
  readonly locks: readonly NonNullable<Layer['endEffectorLocks']>[number][];
  readonly fixedCharacterCenter: { readonly x: number; readonly y: number };
}

/**
 * #1456 end-effector lock post-pass. It runs inside the formal evaluation path
 * after the Layer world/parent space is known, then reparents at most twice so
 * an attachment target that follows a solved Bone sees the final Part matrix.
 * Only Layers with an active lock are touched, so a project without locks is
 * evaluated byte-identically through the early return above.
 */
function applyEndEffectorLocks(
  project: Project,
  baseLayers: EvaluatedLayer[],
  parentedLayers: EvaluatedLayer[],
  timeMs: number,
  reparent: (layers: EvaluatedLayer[]) => EvaluatedLayer[],
  authoredLayers: readonly Layer[],
): EvaluatedLayer[] {
  const candidates = new Map<string, ActiveEndEffectorLockCandidate>();
  for (const layer of authoredLayers) {
    const locks = layer.endEffectorLocks;
    if (!locks?.length) continue;
    const activeLocks = locks.filter((lock) => characterEndEffectorLockActiveAt(lock, timeMs));
    if (activeLocks.length === 0) continue;
    const source = layer.source;
    if (source.kind !== 'character') continue;
    const adaptiveBasis = layer.shotMotion?.adaptiveBasis;
    if (!adaptiveBasis) continue;
    const raw = project.characters.find(({ id }) => id === source.characterId);
    const character = raw?.mode === 'adaptive-parts' ? resolveEffectiveRig(raw, layer) : undefined;
    if (!character?.bones?.length) continue;
    candidates.set(layer.id, {
      character,
      locks: activeLocks,
      fixedCharacterCenter: adaptiveBasis.fixedCharacterCenter,
    });
  }
  if (candidates.size === 0) return parentedLayers;

  let currentLayers = baseLayers;
  let parented = parentedLayers;
  // #1510: every pass must start from the unconstrained pose of THIS frame. The
  // second pass exists only to refresh the parent-space input of an attachment
  // target; feeding it the first pass's already-solved values would apply the
  // lock weight again on top of the remaining error, so a half-weight lock
  // became ~0.75 and the final pose depended on whether a prop was attached.
  const baseLayersById = new Map(baseLayers.map((layer) => [layer.id, layer] as const));
  const structuralReasonsByLayerId = new Map<
    string,
    ReadonlyMap<string, CharacterEndEffectorResidualReason>
  >();
  for (let pass = 0; pass < 2; pass += 1) {
    const spacesById = new Map(parented.map((layer) => [layer.id, layer.parentSpace]));
    let solvedThisPass = false;
    let resetThisPass = false;
    currentLayers = currentLayers.map((layer): EvaluatedLayer => {
      const candidate = candidates.get(layer.id);
      const baseLayer = baseLayersById.get(layer.id);
      const baseValues = baseLayer?.animationValues;
      if (!candidate || !baseLayer || !baseValues) return layer;
      const localToStage = characterEndEffectorLayerStageMatrix(
        { ...layer, parentSpace: spacesById.get(layer.id) },
        candidate.fixedCharacterCenter,
      );
      const applied = applyCharacterEndEffectorLocksToValues({
        character: candidate.character,
        values: baseLayer.actionBoneValues
          ? [...baseValues.filter(value => value.target.kind !== 'character-bone'), ...baseLayer.actionBoneValues]
          : baseValues,
        layerId: layer.id,
        locks: candidate.locks,
        localToStage,
        protectedPartIds: characterBoneProtectedPartIds(candidate.character),
        timeMs,
      });
      structuralReasonsByLayerId.set(layer.id, applied.structuralReasons);
      if (applied.solvedBoneIds.length === 0) {
        // Nothing solved in this parent space: drop any superseded solve from an
        // earlier pass and keep the exact unconstrained frame pose.
        if (layer === baseLayer) return layer;
        resetThisPass = true;
        return {
          ...layer,
          animationValues: baseValues,
          ...(baseLayer.characterBonePose
            ? { characterBonePose: baseLayer.characterBonePose }
            : {}),
        };
      }
      solvedThisPass = true;
      const poses = evaluateCharacterBonePose({
        character: candidate.character,
        values: applied.values,
        layerId: layer.id,
      });
      // The visual evaluator expects authored Clip slots plus complete
      // all-channel replacements for solver-owned Bones. Other mixed Bone
      // channels remain represented by the authoritative FK pose.
      const solvedBones = new Set(applied.solvedBoneIds);
      const baseBoneSlots = new Set(baseValues.flatMap(value => value.target.kind === 'character-bone'
        ? [`${value.target.boneId}:${value.property}`] : []));
      return {
        ...layer,
        animationValues: baseLayer.actionBoneValues ? applied.values.filter(value =>
          value.target.kind !== 'character-bone' || solvedBones.has(value.target.boneId) ||
          baseBoneSlots.has(`${value.target.boneId}:${value.property}`)) : applied.values,
        characterBonePose: evaluatedCharacterBonePoseList(poses),
      };
    });
    if (!solvedThisPass) {
      // The reset above changed the returned pose basis, so the cached parent
      // spaces must follow it instead of describing a superseded solve.
      if (resetThisPass) parented = reparent(currentLayers);
      break;
    }
    const nextParented = reparent(currentLayers);
    const nextSpaces = new Map(nextParented.map((layer) => [layer.id, layer.parentSpace]));
    let spacesStable = true;
    for (const [layerId, space] of spacesById) {
      if (JSON.stringify(space ?? null) !== JSON.stringify(nextSpaces.get(layerId) ?? null)) {
        spacesStable = false;
        break;
      }
    }
    parented = nextParented;
    if (spacesStable) break;
  }
  // #1469: re-measure every active lock against the FINAL returned Layers,
  // i.e. the final FK pose in the final parent space. The solve loop above may
  // run a second parent-space pass, so a residual measured mid-loop would
  // otherwise describe a superseded position.
  const finalSpacesById = new Map(parented.map((layer) => [layer.id, layer.parentSpace]));
  return parented.map((layer): EvaluatedLayer => {
    const candidate = candidates.get(layer.id);
    if (!candidate) return layer;
    const localToStage = characterEndEffectorLayerStageMatrix(
      { ...layer, parentSpace: finalSpacesById.get(layer.id) },
      candidate.fixedCharacterCenter,
    );
    const poses = layer.characterBonePose
      ? characterBonePoseMap(layer.characterBonePose)
      : evaluateCharacterBonePose({
          character: candidate.character,
          values: layer.animationValues ?? [],
          layerId: layer.id,
        });
    const residuals = resolveCharacterEndEffectorResidualsFromPose({
      character: candidate.character,
      poses,
      locks: candidate.locks,
      localToStage,
      timeMs,
      structuralReasons: structuralReasonsByLayerId.get(layer.id),
    });
    return residuals.length > 0 ? { ...layer, endEffectorResiduals: residuals } : layer;
  });
}
