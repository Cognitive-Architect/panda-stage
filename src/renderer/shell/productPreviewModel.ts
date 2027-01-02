import { sampleTimedFrames } from '../../domain/selectors/animationSourceTimeline';
import { editorialSpeechShot } from '../../domain/selectors/editorialSpeech';
/**
 * Pure, store-free helpers behind the Stage 1B product preview overlay.
 *
 * Everything here is a deterministic function of the *already loaded* formal
 * project. The overlay reuses the formal evaluator (`evaluateShotAtTime`) and
 * the formal renderer (`buildStageRenderModel` via `StageRenderer`), so this
 * module deliberately contains no rendering, no IPC, and no store access: it
 * only prepares inputs (asset ids, subtitle cues) and resolves the overlay's
 * anchored playback clock.
 *
 * Read-only guarantee: no function in this file mutates the project, the
 * revision, the dirty flag, the selection or the history. They all take the
 * project as a readonly input and return new values.
 */
import { frameIndexForTimeMs, frameTimeMs, lastValidFrameTime } from '../../domain/timeline/frame-grid';
import type { DialogueSilence } from '../../shared/dialogue-silence';
import {
  mapProjectTime,
  collectShotVisualCandidateAssetIds,
  listShotRuntimeImageAssets,
  projectShotMouth,
  projectShotDialogueVisual,
  resolveLayerVisualParts,
  type EvaluatedShot,
  type LayerVisualParts,
  type Project,
  type Shot,
  type SubtitleStyle,
} from '../../domain';
import type { SubtitleCue } from '../../shared/preview/subtitle-engine';
import { resolveTalkingAnimationFace } from '../../domain/selectors/characterFaceSource';
import { buildDialogueSubtitleCues } from '../../shared/preview/dialogue-subtitle';

export interface ProductPreviewTimeStep {
  /** Rounded, integer millisecond position inside `[0, durationMs]`. */
  timeMs: number;
  /** True once the clock reached the end of the shot. */
  ended: boolean;
}

/** Absolute monotonic-time anchor for the Preview's single playback clock. */
export interface ProductPreviewClockAnchor {
  startedAtMs: number;
  startTimeMs: number;
  playbackRate?: number;
}

/** The two playback ranges owned by one Product Preview surface. */
export type ProductPreviewRange = 'project' | 'shot';

/** Only the explicit return from export may override ordinary single-shot startup. */
export function screeningRange(sessionId: number, returning: { sessionId: number; shotId?: string } | null): ProductPreviewRange {
  return returning?.sessionId === sessionId && !returning.shotId ? 'project' : 'shot';
}

export type ProductPreviewTransportAction =
  | { type: 'play' }
  | { type: 'pause' }
  | { type: 'seek'; timeMs: number }
  | { type: 'stop' }
  | { type: 'replay' };

export interface ProductPreviewTransportState {
  timeMs: number;
  playing: boolean;
  /** Explicit reposition/reset token for the subordinate audio transport. */
  repositionAudio: boolean;
}

/**
 * Finds the shot the overlay should render. Returns `null` when the project
 * has no shots at all, or when the requested shot no longer exists.
 */
export function resolveProductPreviewShot(
  project: Project,
  shotId: string | null,
): Shot | null {
  if (project.shots.length === 0) {
    return null;
  }
  if (shotId === null) {
    return project.shots[0] ?? null;
  }
  return (
    project.shots.find((candidate) => candidate.id === shotId) ??
    project.shots[0] ??
    null
  );
}

/**
 * Lists every image asset id the shot can display at *any* time.
 *
 * The base layer assets are not enough: an `expression` timeline event can
 * swap a character layer to another expression mid-shot, so every expression
 * of every character used by the shot must be preloaded too. Otherwise the
 * formal render model would throw `MISSING_ASSET_URL` in the middle of
 * playback.
 */
export function listProductPreviewAssetIds(
  project: Project,
  shot: Shot,
): string[] {
  return listShotRuntimeImageAssets(project, shot).map((asset) => asset.id);
}

export interface ProductPreviewMouthFallback {
  partId: string;
  sourceAssetId: string;
  fallbackAssetId: string;
  fallbackAssetIds?: string[];
}

/**
 * Separates the exact current visual from bounded warmup candidates. The
 * resolver remains the only owner of Body/Head/Face/Mouth meaning; this plan only
 * classifies the resources that the Preview image session already owns.
 */
export interface ProductPreviewImagePlan {
  requiredAssetIds: string[];
  fallbackAssetIds: string[];
  candidateAssetIds: string[];
  /** Upcoming frame resources ordered by each instance's next playback time. */
  recentAnimationAssetIds: string[];
  /** Resources belonging to active visible loops; retained without eager reads. */
  retainedAnimationAssetIds?: string[];
  mouthFallbacks: ProductPreviewMouthFallback[];
  expressionFallbacks?: {
    partId: string;
    sourceAssetId: string;
    fallbackAssetIds: readonly string[];
  }[];
  /** Precomputed per-layer visuals for this frame so StageRenderer skips duplicate evaluation. */
  resolvedVisualsByLayer?: ReadonlyMap<string, LayerVisualParts>;
}

export const PRODUCT_PREVIEW_ANIMATION_PREWARM_FRAMES = 3;
export const PRODUCT_PREVIEW_MAX_RECENT_ANIMATION_ASSETS = 12;
/** Bound each evaluated retention scope to the existing 64-entry image cache. */
export const PRODUCT_PREVIEW_MAX_RETAINED_LOOP_ASSETS = 64;

// Animation entries are immutable within a Project snapshot; reuse their index
// across evaluated frames without keeping replaced snapshots alive.
const animationFrameAssetIdIndex = new WeakMap<object, ReadonlySet<string>>();

function getAnimationFrameAssetIdIndex(
  animation: Project['animations'][number],
): ReadonlySet<string> {
  const cached = animationFrameAssetIdIndex.get(animation);
  if (cached) return cached;
  const index = new Set(
    animation.frames
      .map((frame) => frame.assetId)
      .filter((assetId): assetId is string => assetId !== undefined),
  );
  animationFrameAssetIdIndex.set(animation, index);
  return index;
}

function appendUnique(target: string[], ids: readonly string[]): void {
  for (const id of ids) {
    if (!target.includes(id)) target.push(id);
  }
}

function upcomingAnimationFrameAssetIds(
  project: Project,
  shot: Shot,
  timeMs: number,
  reservedAssetIds: ReadonlySet<string>,
): string[] {
  const frameDurationBySecond = 1_000;
  const pending: Array<{
    assetId: string;
    aheadMs: number;
    layerIndex: number;
    frameStep: number;
  }> = [];

  shot.layers.forEach((layer, layerIndex) => {
    if (!layer.visible || layer.source.kind !== 'animation') return;
    const animationId = layer.source.animationId;
    const animation = project.animations.find(
      (candidate) => candidate.id === animationId,
    );
    if (!animation || animation.frames.length === 0) return;

    const fps = animation.source.sourceFps;
    const frameDurationMs = frameDurationBySecond / fps;
    const startTimeMs = layer.startTimeMs ?? 0;
    const elapsedMs = timeMs - startTimeMs;
    const playback = layer.animationPlayback ?? {
      mode: 'once' as const,
      endBehavior: 'hold' as const,
    };
    let firstFrameIndex = 0;
    let firstFrameAheadMs = Math.max(0, startTimeMs - timeMs);
    let frameCount = Math.min(
      PRODUCT_PREVIEW_ANIMATION_PREWARM_FRAMES,
      animation.frames.length,
    );

    const timed = animation.source.targetKind === 'video-frames';
    if (timed) {
      const first = layer.animationSourceRange?.firstFrame ?? layer.animationFirstFrame ?? 0;
      const last = layer.animationSourceRange?.lastFrame ?? animation.frames.length - 1;
      const state = sampleTimedFrames(animation.frames, elapsedMs, playback, first, last);
      if (!state || playback.mode === 'single-frame' || state.finished) return;
      const current = animation.frames[state.sourceFrameIndex]!;
      let aheadMs = elapsedMs < 0 ? -elapsedMs : current.startMs + current.durationMs - state.internalTimeMs;
      let next = elapsedMs < 0 ? first : state.sourceFrameIndex + 1;
      for (let frameStep = 0; frameStep < Math.min(frameCount, last - first + 1); frameStep++) {
        if (next > last && playback.mode !== 'loop') break;
        if (next > last) next = first;
        const frame = animation.frames[next++]!;
        if (frame.assetId) pending.push({ assetId: frame.assetId, aheadMs, layerIndex, frameStep });
        aheadMs += frame.durationMs;
      }
      return;
    }

    if (elapsedMs >= 0) {
      const elapsedSourceFrames = Math.floor(
        Math.max(0, elapsedMs) * fps / frameDurationBySecond,
      );
      if (
        playback.mode === 'once' &&
        elapsedSourceFrames >= animation.frames.length
      ) {
        return;
      }
      const currentFrameIndex =
        playback.mode === 'loop'
          ? elapsedSourceFrames % animation.frames.length
          : Math.min(animation.frames.length - 1, elapsedSourceFrames);
      firstFrameIndex = currentFrameIndex + 1;
      frameCount = Math.min(
        frameCount,
        playback.mode === 'loop'
          ? animation.frames.length
          : animation.frames.length - currentFrameIndex - 1,
      );
      firstFrameAheadMs =
        frameDurationMs -
        (Math.max(0, elapsedMs) - elapsedSourceFrames * frameDurationMs);
    }

    for (let frameStep = 0; frameStep < frameCount; frameStep += 1) {
      const frameIndex =
        playback.mode === 'loop'
          ? (firstFrameIndex + frameStep) % animation.frames.length
          : firstFrameIndex + frameStep;
      const frame = animation.frames[frameIndex];
      if (!frame || !frame.assetId) continue;
      pending.push({
        assetId: frame.assetId,
        aheadMs: firstFrameAheadMs + frameStep * frameDurationMs,
        layerIndex,
        frameStep,
      });
    }
  });

  pending.sort(
    (left, right) =>
      left.aheadMs - right.aheadMs ||
      left.layerIndex - right.layerIndex ||
      left.frameStep - right.frameStep,
  );
  const seen = new Set<string>();
  const assetIds: string[] = [];
  for (const candidate of pending) {
    if (
      reservedAssetIds.has(candidate.assetId) ||
      seen.has(candidate.assetId)
    ) {
      continue;
    }
    seen.add(candidate.assetId);
    assetIds.push(candidate.assetId);
    if (assetIds.length >= PRODUCT_PREVIEW_MAX_RECENT_ANIMATION_ASSETS) break;
  }
  return assetIds;
}

function retainedLoopAnimationAssetIds(
  project: Project,
  shot: Shot,
  timeMs: number,
): string[] {
  const activeLoops: Array<{
    frames: Project['animations'][number]['frames'];
    firstFrameIndex: number;
    frameCount: number;
  }> = [];

  for (const layer of shot.layers) {
    if (
      !layer.visible ||
      layer.source.kind !== 'animation' ||
      layer.animationPlayback?.mode !== 'loop'
    ) {
      continue;
    }
    const animationId = layer.source.animationId;
    const startTimeMs = layer.startTimeMs ?? 0;
    if (timeMs < startTimeMs) continue;
    const animation = project.animations.find(
      (candidate) => candidate.id === animationId,
    );
    if (!animation || animation.frames.length === 0) continue;

    const timed = animation.source.targetKind === 'video-frames';
    const first = layer.animationSourceRange?.firstFrame ?? layer.animationFirstFrame ?? 0;
    const last = layer.animationSourceRange?.lastFrame ?? animation.frames.length - 1;
    const state = timed && sampleTimedFrames(animation.frames, timeMs - startTimeMs, layer.animationPlayback, first, last);
    if (state && state.finished) continue;
    const frames = state ? animation.frames.slice(first, last + 1) : animation.frames;
    const firstFrameIndex = state ? state.sourceFrameIndex - first :
      Math.floor(
        (Math.max(0, timeMs - startTimeMs) * animation.source.sourceFps) / 1_000,
      ) %
      animation.frames.length;
    activeLoops.push({
      frames,
      firstFrameIndex,
      frameCount: Math.min(
        frames.length,
        PRODUCT_PREVIEW_MAX_RETAINED_LOOP_ASSETS,
      ),
    });
  }

  const retainedAssetIds = new Set<string>();
  let inspectedFrameCount = 0;
  for (
    let frameOffset = 0;
    frameOffset < PRODUCT_PREVIEW_MAX_RETAINED_LOOP_ASSETS &&
    activeLoops.length > 0;
    frameOffset += 1
  ) {
    let hasMoreFrames = false;
    for (const loop of activeLoops) {
      if (frameOffset >= loop.frameCount) continue;
      hasMoreFrames = true;
      if (inspectedFrameCount >= PRODUCT_PREVIEW_MAX_RETAINED_LOOP_ASSETS) {
        break;
      }
      inspectedFrameCount += 1;
      const frameIndex =
        (loop.firstFrameIndex + frameOffset) % loop.frames.length;
      const frame = loop.frames[frameIndex];
      if (frame?.assetId) retainedAssetIds.add(frame.assetId);
    }
    if (inspectedFrameCount >= PRODUCT_PREVIEW_MAX_RETAINED_LOOP_ASSETS) break;
    if (!hasMoreFrames) break;
  }

  return [...retainedAssetIds];
}

export function buildProductPreviewImagePlan(
  project: Project,
  shot: Shot,
  evaluatedShot: EvaluatedShot,
): ProductPreviewImagePlan {
  const requiredAssetIds: string[] = [];
  const fallbackAssetIds: string[] = [];
  const candidateAssetIds: string[] = [];
  const resolvedCandidateAssetIds: string[] = [];
  const mouthFallbacks: ProductPreviewMouthFallback[] = [];
  const expressionFallbacks: NonNullable<ProductPreviewImagePlan['expressionFallbacks']> = [];
  const requiredWithoutExpressionFallback = new Set<string>();
  const resolvedVisualsByLayer = new Map<string, LayerVisualParts>();

  for (const evaluatedLayer of evaluatedShot.layers) {
    const visual = resolveLayerVisualParts(
      project,
      shot,
      evaluatedLayer,
      evaluatedShot.timeMs,
      undefined,
      { collectCandidates: false },
    );
    resolvedVisualsByLayer.set(visual.ownerLayerId, visual);
    const activeFace = visual.activeFace;
    const talking = evaluatedLayer.talkingAnimationElapsedMs !== undefined;
    const expressionFallback = activeFace?.source === 'expression' && activeFace.originalPartsFallback;
    if (activeFace && expressionFallback) {
      expressionFallbacks.push({
        partId: expressionFallback.partId,
        sourceAssetId: activeFace.assetId,
        fallbackAssetIds: expressionFallback.assetIds,
      });
    }
    for (const { assetId } of visual.resources.required) {
      if (!expressionFallback || assetId !== activeFace?.assetId) {
        requiredWithoutExpressionFallback.add(assetId);
      }
    }
    appendUnique(
      requiredAssetIds,
      visual.resources.required.map((resource) => resource.assetId),
    );
    appendUnique(
      fallbackAssetIds,
      visual.resources.fallback.map((resource) => resource.assetId),
    );
    // Load alternative openings, but the original mouth alone is enough for recovery.
    appendUnique(fallbackAssetIds, activeFace?.compatibleMouthAssetIds ?? []);
    appendUnique(
      resolvedCandidateAssetIds,
      visual.resources.candidates.map((resource) => resource.assetId),
    );
    const ownerShotLayer = shot.layers.find((candidate) => candidate.id === visual.ownerLayerId);
    const ownerSource = ownerShotLayer?.source;
    const ownerCharacter =
      ownerSource?.kind === 'character'
        ? project.characters.find((candidate) => candidate.id === ownerSource.characterId)
        : undefined;
    const expressionId = evaluatedLayer?.currentExpressionId ?? ownerCharacter?.defaultExpressionId;
    if (talking && ownerCharacter && expressionId && ownerCharacter.expressionTalkingSources?.[expressionId]) {
      const common = resolveTalkingAnimationFace(project, ownerCharacter.talkingAnimationId,
        evaluatedLayer.talkingAnimationElapsedMs, ownerCharacter.talkingAnimationPlayback);
      appendUnique(fallbackAssetIds, common?.asset.flaGraphic?.resourceAssetIds ??
        (common?.asset.assetId ? [common.asset.assetId] : []));
    }
    const poseTarget = evaluatedLayer?.mouthPose?.target;
    const targetPartId = poseTarget?.kind === 'mouth' ? poseTarget.partId :
      ownerCharacter?.mode === 'adaptive-parts' ? ownerCharacter.faceBinding?.targetPartId : undefined;
    const adaptiveTargetPartId = targetPartId ? `${visual.ownerLayerId}:${targetPartId}` : null;
    const activeMouthPart = visual.parts.find(
      (part) => adaptiveTargetPartId !== null
        ? part.partId === adaptiveTargetPartId
        : (part.slot === 'face' || part.slot === 'single') &&
          (part.assetId === visual.activeFace?.assetId || Boolean(part.flaGraphic)),
    );
    if (
      visual.activeFace?.source === 'mouth' &&
      (visual.activeFace.fallbackAssetId || visual.activeFace.fallbackVisualSource || talking || poseTarget?.kind === 'mouth') &&
      activeMouthPart
    ) {
      for (const assetId of visual.activeFace.mouthResourceAssetIds ?? [visual.activeFace.assetId]) {
        mouthFallbacks.push({
          partId: activeMouthPart.flaGraphic ? `${visual.ownerLayerId}:fla-graphic-resource:${assetId}` : activeMouthPart.partId,
          sourceAssetId: assetId,
          fallbackAssetId: visual.activeFace.fallbackAssetId ?? '',
          ...(visual.activeFace.fallbackVisualSource || talking || poseTarget?.kind === 'mouth'
            ? { fallbackAssetIds: visual.resources.fallback.map(resource => resource.assetId) } : {}),
        });
      }
    }
  }

  const reservedAssetIds = new Set([
    ...requiredAssetIds,
    ...fallbackAssetIds,
  ]);
  const animationFrameAssetIdIndexes = new Set(
    shot.layers.flatMap((layer) => {
      if (layer.source.kind !== 'animation') return [];
      const animationId = layer.source.animationId;
      const animation = project.animations.find(
        (animation) => animation.id === animationId,
      );
      return animation ? [getAnimationFrameAssetIdIndex(animation)] : [];
    }),
  );
  const isAnimationFrameAsset = (assetId: string): boolean => {
    for (const index of animationFrameAssetIdIndexes) {
      if (index.has(assetId)) return true;
    }
    return false;
  };
  const recentAnimationAssetIds = upcomingAnimationFrameAssetIds(
    project,
    shot,
    evaluatedShot.timeMs,
    reservedAssetIds,
  );
  const retainedAnimationAssetIds = retainedLoopAnimationAssetIds(
    project,
    shot,
    evaluatedShot.timeMs,
  );
  appendUnique(
    resolvedCandidateAssetIds,
    collectShotVisualCandidateAssetIds(project, shot),
  );
  appendUnique(candidateAssetIds, recentAnimationAssetIds);
  appendUnique(
    candidateAssetIds,
    resolvedCandidateAssetIds.filter(
      (assetId) => !reservedAssetIds.has(assetId) && !isAnimationFrameAsset(assetId),
    ),
  );

  const currentShotAssetIds = listProductPreviewAssetIds(project, shot);
  appendUnique(
    candidateAssetIds,
    currentShotAssetIds.filter(
      (assetId) =>
        !reservedAssetIds.has(assetId) &&
        !isAnimationFrameAsset(assetId),
    ),
  );
  return {
    requiredAssetIds,
    fallbackAssetIds,
    candidateAssetIds,
    recentAnimationAssetIds,
    retainedAnimationAssetIds,
    mouthFallbacks,
    expressionFallbacks: expressionFallbacks.filter(
      (rule) => !requiredWithoutExpressionFallback.has(rule.sourceAssetId),
    ),
    resolvedVisualsByLayer,
  };
}

/** Keep exact current/fallback requirements while stopping optional work. */
export function gateProductPreviewImagePrewarm(
  plan: ProductPreviewImagePlan,
  enabled: boolean,
): ProductPreviewImagePlan {
  if (enabled) return plan;
  return {
    ...plan,
    candidateAssetIds: [],
    recentAnimationAssetIds: [],
    retainedAnimationAssetIds: [],
  };
}

/**
 * Only the current Mouth Face part has an S03-authorized fallback. Stage
 * reports the failed part and asset; Product Preview owns this decision.
 */
export function isProductPreviewMouthFallbackFailure(
  plan: ProductPreviewImagePlan,
  failure: { partId: string; assetId: string },
): boolean {
  return (
    plan.requiredAssetIds.includes(failure.assetId) &&
    plan.mouthFallbacks.some(
      (rule) =>
        rule.partId === failure.partId &&
        rule.sourceAssetId === failure.assetId,
    )
  );
}

/**
 * Keeps the clock when the character's common animation can replace a failed
 * dedicated source. Otherwise clearing the failed Mouth projection lets
 * the S03 resolver select the Expression that is current at this exact time;
 * it never invents a default or a previous-frame expression.
 */
export function applyProductPreviewMouthFallback(
  project: Project,
  shot: Shot,
  evaluatedShot: EvaluatedShot,
  failedMouthAssetIds: ReadonlySet<string>,
  precomputedVisuals?: ReadonlyMap<string, LayerVisualParts>,
): EvaluatedShot {
  let changed = false;
  const layers = evaluatedShot.layers.map((layer) => {
    const visual =
      precomputedVisuals?.get(layer.id) ??
      resolveLayerVisualParts(
        project,
        shot,
        layer,
        evaluatedShot.timeMs,
        undefined,
        { collectCandidates: false },
      );
    const activeFace = visual.activeFace;
    if (
      activeFace?.source !== 'mouth' ||
      (!failedMouthAssetIds.has(activeFace.assetId) && !activeFace.mouthResourceAssetIds?.some(id => failedMouthAssetIds.has(id))) ||
      (!activeFace.fallbackAssetId && !activeFace.fallbackVisualSource &&
        layer.mouthPose?.target.kind !== 'mouth' && layer.talkingAnimationElapsedMs === undefined)
    ) {
      return layer;
    }
    const source = shot.layers.find((entry) => entry.id === layer.id)?.source;
    const character = source?.kind === 'character'
      ? project.characters.find((entry) => entry.id === source.characterId)
      : undefined;
    const expressionId = layer.currentExpressionId ?? character?.defaultExpressionId;
    if (character && expressionId && character.expressionTalkingSources?.[expressionId] &&
        resolveTalkingAnimationFace(project, character.talkingAnimationId, layer.talkingAnimationElapsedMs,
          character.talkingAnimationPlayback, (id) => failedMouthAssetIds.has(id))) return layer;
    changed = true;
    return {
      ...layer,
      assetId: layer.characterAction ? layer.assetId : activeFace.fallbackAssetId ?? '',
      ...(layer.mouthPose?.target.kind === 'mouth' && { mouthFallbackPartId: layer.mouthPose.target.partId }),
      mouthPose: activeFace.compatibleMouthAssetIds?.length ? layer.mouthPose : undefined,
      talkingAnimationElapsedMs: undefined,
      mouthOverrideAssetId: null,
      ...(layer.mouthOpen === undefined ? {} : { mouthOpen: false }),
    };
  });
  return changed ? { ...evaluatedShot, layers } : evaluatedShot;
}

/**
 * Applies a transient mouth-open image after formal shot evaluation.
 *
 * Dialogue identity comes from the shared subtitle winner supplied by the
 * caller, while the bound AudioClip owns the half-open speaking interval.
 * The project and formal evaluated result remain untouched.
 */
export function projectProductPreviewMouth(
  project: Project,
  shot: Shot,
  evaluatedShot: EvaluatedShot,
  activeDialogueId: string | null,
): EvaluatedShot {
  return projectShotMouth(
    project,
    shot,
    evaluatedShot,
    activeDialogueId,
  );
}

/** Applies the shared read-only Mouth and Head projection for one requested time. */
export function projectProductPreviewDialogue(
  project: Project,
  shot: Shot,
  evaluatedShot: EvaluatedShot,
  activeDialogueId?: string | null,
  dialogueSilence?: DialogueSilence,
  occurrenceId?: string,
): EvaluatedShot {
  return projectShotDialogueVisual(
    project,
    shot,
    evaluatedShot,
    activeDialogueId,
    dialogueSilence,
    editorialSpeechShot(project, shot, evaluatedShot.timeMs, occurrenceId),
  );
}

/**
 * Projects the shot dialogues onto the shared subtitle cue contract so the
 * overlay can reuse `evaluateSubtitleAtTime` instead of re-implementing
 * subtitle timing. Dialogues with a non-positive span carry no visible window
 * and are dropped; text is trimmed and capped to the shared contract limit.
 */
export function buildProductPreviewCues(shot: Shot): SubtitleCue[] {
  return buildDialogueSubtitleCues(shot.dialogues);
}

export function resolveProductPreviewSubtitleStyle(
  project: Project,
  cue: SubtitleCue | null,
): SubtitleStyle | undefined {
  if (!cue?.styleId) return undefined;
  return project.subtitleStyles.find((style) => style.id === cue.styleId);
}

/** Clamps an arbitrary position into the shot's integer millisecond range. */
export function clampProductPreviewTime(
  requestedTimeMs: number,
  durationMs: number,
): number {
  if (!Number.isFinite(requestedTimeMs)) {
    return 0;
  }
  const maximum = Math.max(0, Math.round(durationMs));
  return Math.min(maximum, Math.max(0, Math.round(requestedTimeMs)));
}

/**
 * Snaps continuous playback/interaction clock time to the work's discrete FPS
 * frame grid so animation evaluation only recomputes once per work frame, while
 * paused, step-frame, and playback agree on the exact same frame at any time.
 */
export function sampleAnimationFrameTimeMs(
  timeMs: number,
  durationMs: number,
  fps?: number,
): number {
  const clamped = clampProductPreviewTime(timeMs, durationMs);
  if (clamped <= 0) return 0;
  const maximum = Math.max(0, Math.round(durationMs));
  if (clamped >= maximum) return maximum;
  return lastValidFrameTime(clamped, fps);
}

/**
 * Reads the current Preview position from its absolute monotonic-time anchor.
 * Long foreground stalls therefore catch up to elapsed wall time in one read;
 * only the rendered frame is skipped, never time from the master clock.
 */
export function resolveProductPreviewClockTime(
  anchor: ProductPreviewClockAnchor,
  nowMs: number,
  durationMs: number,
): ProductPreviewTimeStep {
  const elapsedMs =
    Number.isFinite(nowMs) && Number.isFinite(anchor.startedAtMs)
      ? Math.max(0, nowMs - anchor.startedAtMs)
      : 0;
  const maximum = Math.max(0, Math.round(durationMs));
  const timeMs = clampProductPreviewTime(
    anchor.startTimeMs + elapsedMs * (anchor.playbackRate ?? 1),
    maximum,
  );
  return { timeMs, ended: timeMs >= maximum };
}

/**
 * Hidden pages pause at the current master time. A visible notification never
 * resumes playback; the user must explicitly issue the Play action.
 */
export function resolveProductPreviewVisibilityPause(
  visibilityState: DocumentVisibilityState,
  anchor: ProductPreviewClockAnchor | null,
  nowMs: number,
  durationMs: number,
): ProductPreviewTransportState | null {
  if (visibilityState !== 'hidden' || !anchor) return null;
  const { timeMs } = resolveProductPreviewClockTime(anchor, nowMs, durationMs);
  return { timeMs, playing: false, repositionAudio: false };
}

/** Locks Product Preview's user-facing transport semantics as pure state. */
export function resolveProductPreviewTransportAction(
  currentTimeMs: number,
  durationMs: number,
  action: ProductPreviewTransportAction,
): ProductPreviewTransportState {
  const timeMs = clampProductPreviewTime(currentTimeMs, durationMs);
  switch (action.type) {
    case 'play':
      return {
        timeMs,
        playing: durationMs > 0 && timeMs < durationMs,
        repositionAudio: false,
      };
    case 'pause':
      return { timeMs, playing: false, repositionAudio: false };
    case 'seek':
      return {
        timeMs: clampProductPreviewTime(action.timeMs, durationMs),
        playing: false,
        repositionAudio: true,
      };
    case 'stop':
      return { timeMs: 0, playing: false, repositionAudio: true };
    case 'replay':
      return {
        timeMs: 0,
        playing: durationMs > 0,
        repositionAudio: true,
      };
  }
}

/** Formats a millisecond position as `分:秒.百分秒`, e.g. `0:03.20`. */
export function formatProductPreviewTimecode(timeMs: number): string {
  const safeTimeMs = Math.max(0, Math.round(timeMs));
  const minutes = Math.floor(safeTimeMs / 60_000);
  const seconds = Math.floor((safeTimeMs % 60_000) / 1_000);
  const hundredths = Math.floor((safeTimeMs % 1_000) / 10);
  return `${minutes}:${String(seconds).padStart(2, '0')}.${String(
    hundredths,
  ).padStart(2, '0')}`;
}


export function stepProjectPreviewFrame(project: Project, timeMs: number, direction: -1 | 1): number {
  const position = mapProjectTime(project, timeMs);
  const { shot, shotStartMs, shotLocalTimeMs, totalDurationMs } = position;
  if (!shot || project.activeEditorialSequenceId) return stepProductPreviewFrame(timeMs, totalDurationMs, direction);
  const visible = sampleAnimationFrameTimeMs(shotLocalTimeMs, shot.durationMs, project.fps);
  if (visible === 0 && direction < 0 && shotStartMs > 0) {
    const previous = mapProjectTime(project, shotStartMs - 1);
    return previous.shotStartMs + lastValidFrameTime(previous.shotLocalTimeMs, project.fps);
  }
  return shotStartMs + stepProductPreviewFrame(visible, shot.durationMs, direction);
}

/** Step to the next distinct authoring position, even when scrubbed off-grid. */
export function stepProductPreviewFrame(timeMs: number, durationMs: number, direction: -1 | 1): number {
  const current = sampleAnimationFrameTimeMs(timeMs, durationMs);
  const nearest = frameIndexForTimeMs(current);
  const frame = frameTimeMs(nearest);
  const index = direction === 1
    ? nearest + Number(frame <= current)
    : nearest - Number(frame >= current);
  return clampProductPreviewTime(frameTimeMs(index), durationMs);
}

export function parseProductPreviewTimecode(input: string): number | null {
  const parts = /^(\d+):([0-5]\d)(?:\.(\d{1,3}))?$/u.exec(input.trim());
  if (!parts) return null;
  const result = Number(parts[1]) * 60_000 + Number(parts[2]) * 1_000 +
    Number((parts[3] ?? '').padEnd(3, '0'));
  return Number.isSafeInteger(result) ? result : null;
}
