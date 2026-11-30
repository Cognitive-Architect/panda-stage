import { useSyncExternalStore } from 'react';
import {
  isValidFrameTime,
  lastValidFrameTime,
  resolveTimelineFrameTime,
} from '../../../domain';
import { shotStore } from '../../stores/shotStore';
import type { FlaGraphicExposureSelection } from '../canvas/flaGraphicEditScope';
import { clampTime, clampZoom, snapToFrame } from './timeGeometry';

type Listener = () => void;

/**
 * Stage A keeps the existing expanded Timeline surface usable while allowing
 * Cloud Touch landscape to trade Canvas space for Timeline space. These are
 * UI/session bounds only; they are never part of the formal Project model.
 *
 * Issue #422 re-baselines the expanded floor after the Toolbar, ruler/track
 * stack, and unified Task Tray were added. Collapse remains the explicit way
 * to reclaim more vertical space; an expanded Timeline must keep its core
 * surface usable.
 *
 * Issue #431 removes the obsolete Task Tray contribution from the expanded
 * floor. The pure Timeline minimum is derived only from the unchanged
 * Toolbar/ruler geometry and the BottomWorkspace border around them. The
 * final Cloud Touch landscape cascade already removes local padding and gap.
 *
 * Issue #432 R3-A keeps the accepted MIN = 162px total and reduces the upper
 * bound to exactly 2×MIN = 324px total so Timeline cannot expand into the
 * dead-cavity territory above the old 420px target. The real Subtitle/Audio
 * lanes now flex with the resize range and stay equal height (50/50 of the
 * available lane area), so a stored expanded height that exceeds the new MAX
 * is clamped by `setHeight` / `setHeightMax` to the new bound.
 */
export const TIMELINE_TOOLBAR_HEIGHT = 48;
export const TIMELINE_RULER_SCROLL_HEIGHT = 112;
export const TIMELINE_BOTTOM_WORKSPACE_BORDER_HEIGHT = 2;
export const TIMELINE_EXPANDED_CORE_MIN_HEIGHT =
  TIMELINE_TOOLBAR_HEIGHT + TIMELINE_RULER_SCROLL_HEIGHT;
export const TIMELINE_EXPANDED_MIN_HEIGHT =
  TIMELINE_EXPANDED_CORE_MIN_HEIGHT + TIMELINE_BOTTOM_WORKSPACE_BORDER_HEIGHT;
export const TIMELINE_EXPANDED_DEFAULT_HEIGHT = 280;
// Issue #432 R3-A: the accepted pure-Timeline MAX is 2×MIN = 324px, derived
// from the constant so the relationship stays auditable in the source.
export const TIMELINE_EXPANDED_MAX_HEIGHT = TIMELINE_EXPANDED_MIN_HEIGHT * 2;
export const TIMELINE_MIN_CANVAS_HEIGHT = 240;
export const TIMELINE_RESIZE_KEYBOARD_STEP = 16;

export interface TimelineHeightBounds {
  minHeight: number;
  maxHeight: number;
}

/** Clamp a candidate expanded height to one safe UI/session range. */
export function clampTimelineHeight(
  height: number,
  minHeight = TIMELINE_EXPANDED_MIN_HEIGHT,
  maxHeight = TIMELINE_EXPANDED_MAX_HEIGHT,
): number {
  const min = Number.isFinite(minHeight)
    ? Math.max(0, Math.round(minHeight))
    : TIMELINE_EXPANDED_MIN_HEIGHT;
  const max = Math.max(
    min,
    Number.isFinite(maxHeight) ? Math.round(maxHeight) : min,
  );
  const candidate = Number.isFinite(height) ? Math.round(height) : min;
  return Math.min(max, Math.max(min, candidate));
}

/**
 * Derive a generous but finite maximum from the live editor geometry. The
 * current body+bottom sum represents the available grid budget. The caller
 * may provide the strongest measured editor-body floor so Canvas and the
 * side-rail affordances are protected by the same bound.
 */
export function getTimelineHeightBounds(
  editorBodyHeight: number,
  currentBottomHeight: number,
  editorBodyMinimumHeight = TIMELINE_MIN_CANVAS_HEIGHT,
): TimelineHeightBounds {
  const body = Number.isFinite(editorBodyHeight)
    ? Math.max(0, editorBodyHeight)
    : 0;
  const bottom = Number.isFinite(currentBottomHeight)
    ? Math.max(0, currentBottomHeight)
    : 0;
  const bodyMinimum = Number.isFinite(editorBodyMinimumHeight)
    ? Math.max(TIMELINE_MIN_CANVAS_HEIGHT, editorBodyMinimumHeight)
    : TIMELINE_MIN_CANVAS_HEIGHT;
  const editorBodyPreservingMaximum = Math.floor(
    body + bottom - bodyMinimum,
  );
  const maxHeight = Math.min(
    TIMELINE_EXPANDED_MAX_HEIGHT,
    Math.max(TIMELINE_EXPANDED_MIN_HEIGHT, editorBodyPreservingMaximum),
  );
  return {
    minHeight: TIMELINE_EXPANDED_MIN_HEIGHT,
    maxHeight,
  };
}

/** Convert an upward/downward pointer delta into a clamped Timeline height. */
export function getTimelineHeightFromPointer(
  startHeight: number,
  startY: number,
  currentY: number,
  maxHeight: number,
): number {
  return clampTimelineHeight(
    startHeight - (currentY - startY),
    TIMELINE_EXPANDED_MIN_HEIGHT,
    maxHeight,
  );
}

export interface FlaGraphicInternalTimelineContext {
  readonly layerId: string;
  readonly animationId: string;
  /**
   * Authoritative authored frame ordinal that owns the displayed content.
   * This is the write target for transforms/structural edits; a held exposure
   * cell resolves to the earlier authored keyframe it exposes.
   */
  readonly frameOrdinal: number;
  /**
   * Played/exposure cell ordinal selected in the internal timeline. Kept
   * separate from `frameOrdinal` so the author can select the 2nd+ played frame
   * and still edit the real authored frame underneath it.
   */
  readonly exposureFrameOrdinal: number;
  readonly selectedNodePath: readonly string[] | null;
  readonly internalTimeMs: number;
  readonly fps: number;
  readonly timelineAuthoringActive: boolean;
}

/**
 * Bridges the shared internal-timeline session to the authoritative edit-target
 * resolver. Returns null when the session belongs to another layer, so an
 * unrelated Graphic instance can never inherit a stale exposure selection.
 */
export function flaGraphicExposureSelectionFromContext(
  context: FlaGraphicInternalTimelineContext | null | undefined,
  layerId: string | null | undefined,
): FlaGraphicExposureSelection | null {
  if (!context || !layerId || context.layerId !== layerId) return null;
  return {
    animationId: context.animationId,
    exposureFrameOrdinal: context.exposureFrameOrdinal,
  };
}

function normalizeExposureFrameOrdinal(ordinal: number): number {
  return Number.isFinite(ordinal) ? Math.max(0, Math.trunc(ordinal)) : 0;
}

/** Explicitly selected Character action segment (session-only, #1530 F01). */
export interface CharacterActionSegmentSelection {
  readonly layerId: string;
  readonly eventId: string;
  readonly actionId: string;
}

export interface TimelineUiState {
  characterMotionAutoKey: boolean;
  /** Segment the author explicitly selected for source-key editing, if any. */
  characterActionSegment: CharacterActionSegmentSelection | null;
  /** Transient reveal signal for focusing the current Part lane on Canvas re-click. */
  characterMotionRevealNonce: number;
  layerMotionAutoKey: boolean;
  /** Current playhead position in real milliseconds. UI-only, never persisted. */
  currentTimeMs: number;
  /** Horizontal scale multiplier (1 = fit duration to viewport width). */
  zoom: number;
  /** Horizontal scroll offset in pixels for zoomed timelines. */
  scrollPx: number;
  /** Whether the timeline ruler is expanded or collapsed to its header. */
  expanded: boolean;
  /** Last valid expanded height, in CSS pixels; UI-only and session-only. */
  expandedHeightPx: number;
  /** Live layout-derived upper bound for the expanded height. */
  expandedHeightMaxPx: number;
  /** Whether the dedicated Stage A resize handle currently owns a pointer. */
  resizing: boolean;
  /** Active Shared Definition internal timeline session context, if any. */
  flaGraphicInternalContext: FlaGraphicInternalTimelineContext | null;
}

const INITIAL_STATE: TimelineUiState = {
  characterActionSegment: null,
  characterMotionAutoKey: false,
  characterMotionRevealNonce: 0,
  layerMotionAutoKey: false,
  currentTimeMs: 0,
  zoom: 1,
  scrollPx: 0,
  expanded: true,
  // Issue #431 P-04: the old 280px startup height included room for the
  // removed Bottom Task Tray. Start the pure Timeline at the existing legal
  // minimum; the incumbent resize owner and its min/max bounds remain intact.
  expandedHeightPx: TIMELINE_EXPANDED_MIN_HEIGHT,
  expandedHeightMaxPx: TIMELINE_EXPANDED_MAX_HEIGHT,
  resizing: false,
  flaGraphicInternalContext: null,
};

/**
 * Holds all Timeline Shell UI/preview state. This store is deliberately
 * isolated from `EditorProjectStore`: seeking, zooming and scrolling never
 * write to the project snapshot, dirty flag, revision or History.
 */
export class TimelineUiStore {
  setCharacterMotionAutoKey(enabled: boolean): void { this.patch({ characterMotionAutoKey: enabled }); }
  /**
   * #1530 F01: select the Character action segment the author is editing. This is
   * session state only; it never writes the project, dirty flag or History. A
   * stale selection (layer/shot changed, segment deleted, re-pointed, reverted to
   * a shared action, or the playhead left its range) is never silently replaced:
   * the Timeline lane shows no private source keys and cancels writes with a
   * notice until the author re-selects or returns into the segment.
   */
  selectCharacterActionSegment(selection: CharacterActionSegmentSelection | null): void {
    const current = this.state.characterActionSegment;
    if (
      current === selection ||
      (current !== null && selection !== null &&
        current.layerId === selection.layerId &&
        current.eventId === selection.eventId &&
        current.actionId === selection.actionId)
    ) {
      return;
    }
    this.patch({ characterActionSegment: selection });
  }
  revealCharacterMotionPart(): void { this.patch({ characterMotionRevealNonce: this.state.characterMotionRevealNonce + 1 }); }
  setLayerMotionAutoKey(enabled: boolean): void {
    if (enabled === this.state.layerMotionAutoKey) return;
    this.patch({ layerMotionAutoKey: enabled });
  }
  private state: TimelineUiState = { ...INITIAL_STATE };
  private readonly listeners = new Set<Listener>();
  private readonly unsubscribeShot: () => void;
  private observedShotId: string | null = shotStore.getCurrentShotId();

  constructor() {
    // Reset the playhead whenever the active shot changes so a stale time from
    // the previous shot never carries over.
    this.unsubscribeShot = shotStore.subscribe(() => {
      const shotId = shotStore.getCurrentShotId();
      if (shotId === this.observedShotId) return;
      this.observedShotId = shotId;
      this.resetForShot();
    });
  }

  readonly getSnapshot = (): TimelineUiState => this.state;

  readonly subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private patch(next: Partial<TimelineUiState>): void {
    this.state = { ...this.state, ...next };
    this.notify();
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }

  /**
   * Move the playhead. Always clamps into `[0, durationMs]` and snaps to the
   * nearest 24 FPS frame. Does not touch the project. A no-op when the value
   * is already current (avoids render thrash during drag).
   */
  seek(timeMs: number, durationMs: number): void {
    const clamped = clampTime(timeMs, durationMs);
    // Snap to the nearest 24 FPS frame, then re-clamp to the shot window so a
    // non-integer-frame duration (e.g. 4321ms) never yields a playhead past
    // the shot end. The final current time always satisfies [0, durationMs].
    const snapped = Math.min(snapToFrame(clamped), durationMs);
    if (snapped === this.state.currentTimeMs) return;
    this.patch({ currentTimeMs: snapped });
  }

  setFlaGraphicInternalContext(
    context:
      | (Omit<
          FlaGraphicInternalTimelineContext,
          'internalTimeMs' | 'timelineAuthoringActive' | 'exposureFrameOrdinal'
        > & {
          readonly internalTimeMs?: number;
          readonly timelineAuthoringActive?: boolean;
          readonly exposureFrameOrdinal?: number;
        })
      | null,
  ): void {
    if (!context) {
      if (this.state.flaGraphicInternalContext === null) return;
      this.patch({ flaGraphicInternalContext: null });
      return;
    }
    const prev = this.state.flaGraphicInternalContext;
    const sameAnimation = Boolean(prev && prev.animationId === context.animationId);
    const internalTimeMs =
      context.internalTimeMs ??
      (sameAnimation ? prev!.internalTimeMs : 0);
    const timelineAuthoringActive =
      context.timelineAuthoringActive ??
      (sameAnimation ? prev!.timelineAuthoringActive : false);
    // Selecting another exposure cell keeps the internal millisecond clock and
    // the exposure selection distinct: only the authored frame ordinal follows
    // the resolved target, while the played cell stays where the author put it.
    const exposureFrameOrdinal = normalizeExposureFrameOrdinal(
      context.exposureFrameOrdinal ??
        (sameAnimation ? prev!.exposureFrameOrdinal : 0),
    );
    if (
      prev &&
      prev.layerId === context.layerId &&
      prev.animationId === context.animationId &&
      prev.frameOrdinal === context.frameOrdinal &&
      prev.exposureFrameOrdinal === exposureFrameOrdinal &&
      prev.internalTimeMs === internalTimeMs &&
      prev.fps === context.fps &&
      prev.timelineAuthoringActive === timelineAuthoringActive &&
      JSON.stringify(prev.selectedNodePath) ===
        JSON.stringify(context.selectedNodePath)
    ) {
      return;
    }
    this.patch({
      flaGraphicInternalContext: {
        layerId: context.layerId,
        animationId: context.animationId,
        frameOrdinal: context.frameOrdinal,
        exposureFrameOrdinal,
        selectedNodePath: context.selectedNodePath,
        internalTimeMs,
        fps: context.fps,
        timelineAuthoringActive,
      },
    });
  }

  /**
   * Selects the played/exposure cell shown by the internal timeline. Does not
   * change the authored frame ordinal, the internal millisecond clock, the
   * Project snapshot, dirty state, or History.
   *
   * An exposure operation can also re-resolve the cell to a different authored
   * frame (copy frame, blank keyframe, extend/shorten). Callers that already
   * know the new authored ordinal pass it so the shared session never keeps a
   * stale authored frame until another component re-resolves it (#1506 F1).
   */
  setFlaGraphicInternalExposureFrameOrdinal(
    exposureFrameOrdinal: number,
    authoredFrameOrdinal?: number,
  ): void {
    const current = this.state.flaGraphicInternalContext;
    if (!current) return;
    const normalized = normalizeExposureFrameOrdinal(exposureFrameOrdinal);
    const nextAuthored =
      authoredFrameOrdinal !== undefined && Number.isFinite(authoredFrameOrdinal)
        ? Math.max(0, Math.trunc(authoredFrameOrdinal))
        : current.frameOrdinal;
    if (normalized === current.exposureFrameOrdinal && nextAuthored === current.frameOrdinal) {
      return;
    }
    this.patch({
      flaGraphicInternalContext: {
        ...current,
        exposureFrameOrdinal: normalized,
        frameOrdinal: nextAuthored,
      },
    });
  }

  setFlaGraphicTimelineAuthoringActive(active: boolean): void {
    const current = this.state.flaGraphicInternalContext;
    if (!current || current.timelineAuthoringActive === active) return;
    this.patch({
      flaGraphicInternalContext: {
        ...current,
        timelineAuthoringActive: active,
      },
    });
  }

  seekFlaGraphicInternalTime(timeMs: number, durationMs = 10_000): void {
    const current = this.state.flaGraphicInternalContext;
    if (!current) return;
    const clamped = clampTime(timeMs, durationMs);
    const snapped = Math.min(snapToFrame(clamped), durationMs);
    if (
      snapped === current.internalTimeMs &&
      current.timelineAuthoringActive
    ) {
      return;
    }
    this.patch({
      flaGraphicInternalContext: {
        ...current,
        internalTimeMs: snapped,
        timelineAuthoringActive: true,
      },
    });
  }

  /**
   * Synchronize a visible playhead to the legal frame used by authoring.
   *
   * The Timeline may legitimately display a real, off-grid Shot end (for
   * example 4.321s). Position authoring must never silently retain that value;
   * this method moves the visible playhead to the last legal frame first.
   */
  syncToLegalFrame(durationMs: number): number {
    const currentTimeMs = this.state.currentTimeMs;
    const legalTimeMs =
      currentTimeMs === durationMs && !isValidFrameTime(currentTimeMs)
        ? lastValidFrameTime(durationMs)
        : resolveTimelineFrameTime(currentTimeMs, durationMs);
    if (legalTimeMs !== currentTimeMs) {
      this.patch({ currentTimeMs: legalTimeMs });
    }
    return legalTimeMs;
  }

  setZoom(zoom: number): void {
    const next = clampZoom(zoom);
    if (next === this.state.zoom) return;
    this.patch({ zoom: next });
  }

  setScrollPx(scrollPx: number): void {
    const next = Number.isFinite(scrollPx) && scrollPx > 0 ? Math.round(scrollPx) : 0;
    if (next === this.state.scrollPx) return;
    this.patch({ scrollPx: next });
  }

  /** Shared navigation command for the toolbar and Character placement. */
  returnToStart(durationMs: number): void {
    const before = this.state;
    this.seek(0, durationMs);
    this.setScrollPx(0);
    // The real ruler can temporarily diverge from scrollPx. A no-op command
    // still asks its mounted DOM mirror to reconcile, without changing time.
    if (this.state === before) this.notify();
  }

  setExpanded(expanded: boolean): void {
    if (expanded === this.state.expanded) return;
    this.patch({ expanded });
  }

  /** Set the last expanded height without touching Project or History. */
  setHeight(height: number): void {
    const next = clampTimelineHeight(
      height,
      TIMELINE_EXPANDED_MIN_HEIGHT,
      this.state.expandedHeightMaxPx,
    );
    if (next === this.state.expandedHeightPx) return;
    this.patch({ expandedHeightPx: next });
  }

  /** Update the live geometry bound and clamp the current expanded height. */
  setHeightMax(maxHeight: number): void {
    const nextMax = clampTimelineHeight(
      maxHeight,
      TIMELINE_EXPANDED_MIN_HEIGHT,
      TIMELINE_EXPANDED_MAX_HEIGHT,
    );
    const nextHeight = clampTimelineHeight(
      this.state.expandedHeightPx,
      TIMELINE_EXPANDED_MIN_HEIGHT,
      nextMax,
    );
    if (
      nextMax === this.state.expandedHeightMaxPx &&
      nextHeight === this.state.expandedHeightPx
    ) {
      return;
    }
    this.patch({
      expandedHeightMaxPx: nextMax,
      expandedHeightPx: nextHeight,
    });
  }

  setResizing(resizing: boolean): void {
    if (resizing === this.state.resizing) return;
    this.patch({ resizing });
  }

  /** Reset playhead + scroll on shot change. Zoom is intentionally kept. */
  resetForShot(): void {
    if (
      this.state.currentTimeMs === 0 &&
      this.state.scrollPx === 0 &&
      this.state.flaGraphicInternalContext === null &&
      this.state.characterActionSegment === null
    ) {
      return;
    }
    this.patch({
      currentTimeMs: 0,
      scrollPx: 0,
      flaGraphicInternalContext: null,
      // A segment selection belongs to the previous Shot's timeline events.
      characterActionSegment: null,
    });
  }

  dispose(): void {
    this.unsubscribeShot();
    this.listeners.clear();
  }
}

export const timelineUiStore = new TimelineUiStore();

/** React hook that subscribes to the Timeline UI store. */
export function useTimelineUi(): TimelineUiState {
  return useSyncExternalStore(timelineUiStore.subscribe, timelineUiStore.getSnapshot);
}
