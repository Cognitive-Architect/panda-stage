import { collectFlaGraphicTimelineDurationMs } from '../../../domain';
import {
  getFlaGraphicNodeAtPath,
  type FlaGraphicEditScopeState,
  type FlaGraphicEditTarget,
} from './flaGraphicEditScope';
import {
  isSameFlaGraphicInternalTimelineTarget,
  type FlaGraphicInternalTimelineContext,
} from '../timeline/timelineUiStore';

export interface FlaGraphicInternalTimelineScopeInput {
  readonly target: FlaGraphicEditTarget | null;
  readonly scope: FlaGraphicEditScopeState | null;
  readonly cameraViewActive: boolean;
  readonly cameraTool: boolean;
  readonly playbackActive: boolean;
  readonly selectedNodePath: readonly string[] | null;
  readonly existingContext: FlaGraphicInternalTimelineContext | null;
}

function flaGraphicNodePathResolves(
  target: FlaGraphicEditTarget,
  path: readonly string[],
): boolean {
  return (
    path.length === 0 ||
    Boolean(getFlaGraphicNodeAtPath(target.frame, path, target.animation.structure))
  );
}

function resolveSelectedNodePath(
  target: FlaGraphicEditTarget,
  path: readonly string[] | null,
): readonly string[] | null {
  if (!path || path.length === 0) return null;
  const node = getFlaGraphicNodeAtPath(
    target.frame,
    path,
    target.animation.structure,
    { shared: target.animation.flaGraphicSharedShapeOverrides },
  );
  return node ? [...path] : null;
}

function flaGraphicScopeHoldsTarget(
  scope: FlaGraphicEditScopeState,
  target: FlaGraphicEditTarget,
): boolean {
  // `sessionKey` stays stable for legal structure updates inside one target
  // (for example a keyframe edit changes `targetKey` but not the session), so
  // the definition scope can keep its internal time across those updates.
  return scope.sessionKey !== undefined
    ? scope.sessionKey === target.sessionKey
    : scope.targetKey === target.key;
}

/**
 * Resolves the Shared Definition internal timeline context for the current
 * Graphic edit scope. This is UI/session state only: it never writes the
 * Project, dirty, revision or History.
 *
 * Playback suspends the interactive internal-timeline view instead of
 * discarding it, mirroring `resolveFlaGraphicEditActive`. The context keeps its
 * internal time and authoring flag while `suspended`, so stopping playback
 * resumes the same paused scope. Project instance / shot / layer / animation
 * changes or invalid scope paths clear the context, never restoring by animationId;
 * `sessionKey` continuity keeps it across legal frame/structure updates, and the
 * internal time is never clamped to the last keyframe or forced back to 0ms.
 */
export function resolveFlaGraphicInternalTimelineContext(
  input: FlaGraphicInternalTimelineScopeInput,
): FlaGraphicInternalTimelineContext | null {
  const { target, scope, existingContext } = input;
  if (!target || !scope || scope.editMode !== 'definition') return null;
  // Camera view/tool owns the canvas while playback is paused; the definition
  // internal-timeline tools must not float over that projection.
  if (!input.playbackActive && (input.cameraViewActive || input.cameraTool)) {
    return null;
  }
  if (!flaGraphicScopeHoldsTarget(scope, target)) return null;
  if (!flaGraphicNodePathResolves(target, scope.path)) return null;
  const sameTarget = isSameFlaGraphicInternalTimelineTarget(existingContext, {
    sessionKey: target.sessionKey,
    layerId: target.layerId,
    animationId: target.animation.id,
    frameOrdinal: target.frameOrdinal,
  });
  return {
    sessionKey: target.sessionKey,
    layerId: target.layerId,
    animationId: target.animation.id,
    frameOrdinal: target.frameOrdinal,
    exposureFrameOrdinal: target.exposureFrameOrdinal,
    selectedNodePath: resolveSelectedNodePath(
      target,
      input.selectedNodePath,
    ),
    internalTimeMs:
      sameTarget && existingContext ? existingContext.internalTimeMs : 0,
    fps: Math.max(1, target.animation.source.sourceFps || 24),
    timelineAuthoringActive:
      sameTarget && existingContext
        ? existingContext.timelineAuthoringActive
        : collectFlaGraphicTimelineDurationMs(
            target.animation.structure?.timeline,
            target.animation.structure,
          ) > 0,
    suspended: input.playbackActive,
  };
}
