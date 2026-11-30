import { useSyncExternalStore } from 'react';
import {
  isValidFrameTime,
  lastValidFrameTime,
  resolveTimelineFrameTime,
} from '../../../domain';
import { shotStore } from '../../stores/shotStore';
import type { FlaGraphicExposureSelection } from '../canvas/flaGraphicEditScope';
import { clampTime, clampZoom, snapToFrame, stepTimelineTime } from './timeGeometry';

type Listener = () => void;

export interface FlaGraphicInternalTimelineContext {
  /** Stable project/shot/instance/Definition identity from the target resolver. */
  readonly sessionKey?: string;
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
  /**
   * Playback formally suspends the interactive internal-timeline view. The
   * context is kept (internal time and authoring flag included) so the paused
   * definition scope resumes when playback stops, but seek and authoring
   * writes are rejected while suspended.
   */
  readonly suspended: boolean;
}

/**
 * True when both contexts describe the same Graphic definition timeline target.
 * Internal time and authoring state may only carry over inside one layer /
 * animation session; a legal authored/exposure frame change is not a new session.
 */
export function isSameFlaGraphicInternalTimelineTarget(
  previous: Pick<
    FlaGraphicInternalTimelineContext,
    'layerId' | 'animationId' | 'frameOrdinal' | 'sessionKey'
  > | null,
  next: Pick<
    FlaGraphicInternalTimelineContext,
    'layerId' | 'animationId' | 'frameOrdinal' | 'sessionKey'
  >,
): boolean {
  return Boolean(
    previous &&
      previous.layerId === next.layerId &&
      previous.animationId === next.animationId &&
      (previous.sessionKey !== undefined || next.sessionKey !== undefined
        ? previous.sessionKey === next.sessionKey
        : previous.frameOrdinal === next.frameOrdinal),
  );
}

/**
 * The internal-timeline tools render only while playback has not formally
 * suspended the session; the context itself intentionally stays alive.
 */
export function isFlaGraphicInternalTimelineInteractive(
  context: FlaGraphicInternalTimelineContext | null,
): context is FlaGraphicInternalTimelineContext {
  return context !== null && !context.suspended;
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
    ...(context.sessionKey !== undefined ? { sessionKey: context.sessionKey } : {}),
    animationId: context.animationId,
    exposureFrameOrdinal: context.exposureFrameOrdinal,
  };
}

function normalizeExposureFrameOrdinal(ordinal: number): number {
  return Number.isFinite(ordinal) ? Math.max(0, Math.trunc(ordinal)) : 0;
}

export interface TimelineUiState {
  characterMotionAutoKey: boolean;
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
  /** Active Shared Definition internal timeline session context, if any. */
  flaGraphicInternalContext: FlaGraphicInternalTimelineContext | null;
}

const INITIAL_STATE: TimelineUiState = {
  characterMotionAutoKey: false,
  characterMotionRevealNonce: 0,
  layerMotionAutoKey: false,
  currentTimeMs: 0,
  zoom: 1,
  scrollPx: 0,
  expanded: true,
  flaGraphicInternalContext: null,
};

/**
 * Holds all Timeline Shell UI/preview state. This store is deliberately
 * isolated from `EditorProjectStore`: seeking, zooming and scrolling never
 * write to the project snapshot, dirty flag, revision or History.
 */
export class TimelineUiStore {
  setCharacterMotionAutoKey(enabled: boolean): void { this.patch({ characterMotionAutoKey: enabled }); }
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
    const snapped = clamped === durationMs ? clamped : clampTime(snapToFrame(clamped), durationMs);
    if (snapped === this.state.currentTimeMs) return;
    this.patch({ currentTimeMs: snapped });
  }

  setFlaGraphicInternalContext(
    context:
      | (Omit<
          FlaGraphicInternalTimelineContext,
          'internalTimeMs' | 'timelineAuthoringActive' | 'suspended' | 'exposureFrameOrdinal'
        > & {
          readonly internalTimeMs?: number;
          readonly timelineAuthoringActive?: boolean;
          readonly suspended?: boolean;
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
    const sameTarget = isSameFlaGraphicInternalTimelineTarget(prev, context);
    const internalTimeMs =
      context.internalTimeMs ?? (sameTarget && prev ? prev.internalTimeMs : 0);
    const timelineAuthoringActive =
      context.timelineAuthoringActive ??
      (sameTarget && prev ? prev.timelineAuthoringActive : false);
    const suspended = context.suspended ?? false;
    // Selecting another exposure cell keeps the internal millisecond clock and
    // the exposure selection distinct: only the authored frame ordinal follows
    // the resolved target, while the played cell stays where the author put it.
    const exposureFrameOrdinal = normalizeExposureFrameOrdinal(
      context.exposureFrameOrdinal ??
        (sameTarget && prev ? prev.exposureFrameOrdinal : 0),
    );
    if (
      prev &&
      sameTarget &&
      prev.frameOrdinal === context.frameOrdinal &&
      prev.exposureFrameOrdinal === exposureFrameOrdinal &&
      prev.internalTimeMs === internalTimeMs &&
      prev.fps === context.fps &&
      prev.timelineAuthoringActive === timelineAuthoringActive &&
      prev.suspended === suspended &&
      JSON.stringify(prev.selectedNodePath) ===
        JSON.stringify(context.selectedNodePath)
    ) {
      return;
    }
    this.patch({
      flaGraphicInternalContext: {
        sessionKey: context.sessionKey,
        layerId: context.layerId,
        animationId: context.animationId,
        frameOrdinal: context.frameOrdinal,
        exposureFrameOrdinal,
        selectedNodePath: context.selectedNodePath,
        internalTimeMs,
        fps: context.fps,
        timelineAuthoringActive,
        suspended,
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
    if (!current || current.suspended) return;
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
    if (!current || current.suspended || current.timelineAuthoringActive === active) {
      return;
    }
    this.patch({
      flaGraphicInternalContext: {
        ...current,
        timelineAuthoringActive: active,
      },
    });
  }

  seekFlaGraphicInternalTime(timeMs: number, durationMs = 10_000): void {
    const current = this.state.flaGraphicInternalContext;
    if (!current || current.suspended) return;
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

  stepFrame(direction: -1 | 1, durationMs: number): void {
    this.seek(stepTimelineTime(this.state.currentTimeMs, durationMs, direction), durationMs);
  }

  setZoom(zoom: number, scrollPx = this.state.scrollPx): void {
    const next = clampZoom(zoom);
    const nextScroll = Number.isFinite(scrollPx) ? Math.max(0, Math.round(scrollPx)) : 0;
    if (next === this.state.zoom && nextScroll === this.state.scrollPx) return;
    this.patch({ zoom: next, scrollPx: nextScroll });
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

  /** Reset playhead + scroll on shot change. Zoom is intentionally kept. */
  resetForShot(): void {
    if (
      this.state.currentTimeMs === 0 &&
      this.state.scrollPx === 0 &&
      this.state.flaGraphicInternalContext === null
    ) {
      return;
    }
    this.patch({
      currentTimeMs: 0,
      scrollPx: 0,
      flaGraphicInternalContext: null,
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
  return useSyncExternalStore(timelineUiStore.subscribe, timelineUiStore.getSnapshot, timelineUiStore.getSnapshot);
}
