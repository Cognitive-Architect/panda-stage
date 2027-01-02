import type { ActionReferenceSelection } from '../../../domain/models/actionReference';
import { useSyncExternalStore } from 'react';
import {
  isValidFrameTime,
  lastValidFrameTime,
  resolveTimelineFrameTime,
} from '../../../domain';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import type { FlaGraphicExposureSelection } from '../canvas/flaGraphicEditScope';
import {
  clampTime,
  clampZoom,
  snapToFrame,
  stepTimelineTime,
  type TimelineTimeDisplayMode,
} from './timeGeometry';

export type TimelineViewMode = 'dopesheet' | 'graph';
export type TimelineTrackFilter = 'all' | 'selected' | 'animated';

export interface TimelinePlaybackLoopRange {
  readonly startMs: number;
  readonly endMs: number;
  readonly enabled: boolean;
}

const MIN_TIMELINE_LABEL_WIDTH_PX = 120;
const MAX_TIMELINE_LABEL_WIDTH_PX = 340;
const DEFAULT_TIMELINE_LABEL_WIDTH_PX = 206;

export function clampTimelineLabelWidth(widthPx: number, viewportWidthPx?: number): number {
  if (!Number.isFinite(widthPx)) return DEFAULT_TIMELINE_LABEL_WIDTH_PX;
  const maxByViewport =
    viewportWidthPx && Number.isFinite(viewportWidthPx) && viewportWidthPx > 0
      ? Math.max(MIN_TIMELINE_LABEL_WIDTH_PX, Math.min(MAX_TIMELINE_LABEL_WIDTH_PX, Math.floor(viewportWidthPx * 0.45)))
      : MAX_TIMELINE_LABEL_WIDTH_PX;
  return Math.min(maxByViewport, Math.max(MIN_TIMELINE_LABEL_WIDTH_PX, Math.round(widthPx)));
}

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

export type MotionSourceKeyJump = {
  projectId: string; instanceId: number; revision: number; shotId: string; layerId: string;
  eventId: string; actionId: string; loopIndex: number; sourceFrameTimeMs: number;
  target: { partId: string } | { boneId: string };
};

export interface TimelineUiState {
  motionSourceKeyJump?: MotionSourceKeyJump;
  characterMotionAutoKey: boolean;
  /** Transient reveal signal for focusing the current Part lane on Canvas re-click. */
  characterMotionRevealNonce: number;
  layerMotionAutoKey: boolean;
  /** True while formal editor playback is preparing or playing. Session-only. */
  playbackActive: boolean;
  /** True while the user is actively dragging the timeline ruler to scrub. Session-only. */
  scrubbing: boolean;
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
  /** Ruler & readout format: timecode (mm:ss.mmm) or formal frame index (F#). */
  timeDisplayMode: TimelineTimeDisplayMode;
  /** Active bottom timeline view mode (shared horizontal viewport & selection). */
  viewMode: TimelineViewMode;
  /** Auxiliary magnetic snapping toggle (never disables formal frame grid). */
  snapEnabled: boolean;
  /** Transient vertical snap guide time shown during an active gesture. */
  snapGuideTimeMs: number | null;
  /** Track visibility filter (session-only; hidden legal selections stay intact). */
  trackFilter: TimelineTrackFilter;
  /** Track name search query (session-only). */
  trackSearchQuery: string;
  /** User-adjusted left name column width in pixels (null = responsive default). */
  laneLabelWidthPx: number | null;
  /** Expanded object & property-group track IDs remembered per projectInstance:shotId. */
  expandedTracksByScope: Readonly<Record<string, readonly string[]>>;
  /** Temporary playback in/out loop range (null = full shot). */
  playbackLoopRange: TimelinePlaybackLoopRange | null;
  /** Explicitly focused layer track for prev/next key navigation without switching selection. */
  focusedTrackLayerId: string | null;
  actionReferenceDraft: { readonly projectInstanceId: number; readonly selection: ActionReferenceSelection;
    readonly hashes: readonly string[] } | null;
}

const INITIAL_STATE: TimelineUiState = {
  characterMotionAutoKey: false,
  characterMotionRevealNonce: 0,
  layerMotionAutoKey: false,
  playbackActive: false,
  scrubbing: false,
  currentTimeMs: 0,
  zoom: 1,
  scrollPx: 0,
  expanded: true,
  flaGraphicInternalContext: null,
  timeDisplayMode: 'timecode',
  viewMode: 'dopesheet',
  snapEnabled: true,
  snapGuideTimeMs: null,
  trackFilter: 'all',
  trackSearchQuery: '',
  laneLabelWidthPx: null,
  expandedTracksByScope: {},
  playbackLoopRange: null,
  focusedTrackLayerId: null,
  actionReferenceDraft: null,
};

const NON_COMMITTED_MOTION_KEYS = new Set<keyof TimelineUiState>([
  'currentTimeMs',
  'playbackActive',
  'scrubbing',
  'snapGuideTimeMs',
]);

/**
 * Holds all Timeline Shell UI/preview state. This store is deliberately
 * isolated from `EditorProjectStore`: seeking, zooming and scrolling never
 * write to the project snapshot, dirty flag, revision or History.
 */
export class TimelineUiStore {
  requestMotionSourceKeyJump(request: MotionSourceKeyJump | undefined): void {
    this.patch({ motionSourceKeyJump: request });
  }
  setCharacterMotionAutoKey(enabled: boolean): void { this.patch({ characterMotionAutoKey: enabled }); }
  revealCharacterMotionPart(): void { this.patch({ characterMotionRevealNonce: this.state.characterMotionRevealNonce + 1 }); }
  setLayerMotionAutoKey(enabled: boolean): void {
    if (enabled === this.state.layerMotionAutoKey) return;
    this.patch({ layerMotionAutoKey: enabled });
  }
  setPlaybackActive(active: boolean): void {
    if (active === this.state.playbackActive) return;
    this.patch({ playbackActive: active });
  }
  setScrubbing(active: boolean): void {
    if (active === this.state.scrubbing) return;
    this.patch({ scrubbing: active });
  }
  private state: TimelineUiState = { ...INITIAL_STATE };
  private committedTimeMs = INITIAL_STATE.currentTimeMs;
  private committedSnapshot: TimelineUiState = this.state;
  private readonly listeners = new Set<Listener>();
  private readonly cursorListeners = new Set<Listener>();
  private cursorMs: number | undefined;
  readonly getCursorTime = () => this.cursorMs ?? this.state.currentTimeMs;
  readonly subscribeCursor = (fn: Listener) => {
    this.cursorListeners.add(fn);
    const stop = this.subscribeTime(fn);
    return () => { this.cursorListeners.delete(fn); stop(); };
  };
  publishPlaybackTime(timeMs: number, frameTime: number, durationMs: number) {
    const previous = this.state.currentTimeMs;
    this.cursorMs = clampTime(timeMs, durationMs);
    this.seek(frameTime, durationMs);
    if (previous === this.state.currentTimeMs) for (const fn of this.cursorListeners) fn();
  }

  private readonly timeListeners = new Set<Listener>();
  private readonly committedTimeListeners = new Set<Listener>();
  private readonly settingsListeners = new Set<Listener>();
  private readonly committedUiListeners = new Set<Listener>();
  private readonly snapGuideListeners = new Set<Listener>();
  private settings: Omit<TimelineUiState, 'currentTimeMs'> = this.state;
  private readonly unsubscribeShot: () => void;
  private readonly unsubscribeEditingScope: () => void;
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
    this.unsubscribeEditingScope = selectionStore.subscribeEditingScopeInvalidated(() => {
      // A same-ID object in another Take/occurrence is not the old focus.
      if (this.state.focusedTrackLayerId !== null || this.state.trackFilter === 'selected') {
        this.patch({ focusedTrackLayerId: null, ...(this.state.trackFilter === 'selected' ? { trackFilter: 'all' } : {}) });
      }
    });
  }

  readonly getSnapshot = (): TimelineUiState => this.state;

  readonly subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getCurrentTime = (): number => this.state.currentTimeMs;
  readonly getCommittedTime = (): number => this.committedTimeMs;
  readonly getCommittedSnapshot = (): TimelineUiState => this.committedSnapshot;
  readonly getSnapGuideTimeMs = (): number | null => this.state.snapGuideTimeMs;
  readonly getSettings = () => this.settings;

  readonly subscribeTime = (listener: Listener): (() => void) => {
    this.timeListeners.add(listener);
    return () => { this.timeListeners.delete(listener); };
  };

  readonly subscribeCommittedTime = (listener: Listener): (() => void) => {
    this.committedTimeListeners.add(listener);
    return () => { this.committedTimeListeners.delete(listener); };
  };

  readonly subscribeSettings = (listener: Listener): (() => void) => {
    this.settingsListeners.add(listener);
    return () => { this.settingsListeners.delete(listener); };
  };

  readonly subscribeCommittedUi = (listener: Listener): (() => void) => {
    this.committedUiListeners.add(listener);
    return () => { this.committedUiListeners.delete(listener); };
  };

  readonly subscribeSnapGuide = (listener: Listener): (() => void) => {
    this.snapGuideListeners.add(listener);
    return () => { this.snapGuideListeners.delete(listener); };
  };

  /**
   * Synchronize committed time with the exact visible frame (e.g. when a direct
   * edit commits during live playback) and return the live visible frame time.
   */
  commitVisibleTime(): number {
    const liveTime = this.state.currentTimeMs;
    if (this.committedTimeMs !== liveTime) {
      this.committedTimeMs = liveTime;
      this.committedSnapshot = { ...this.state, currentTimeMs: liveTime };
      for (const listener of this.committedTimeListeners) listener();
      for (const listener of this.committedUiListeners) listener();
    }
    return liveTime;
  }

  private patch(next: Partial<TimelineUiState>): void {
    const before = this.state;
    this.state = { ...before, ...next };
    if (!this.state.playbackActive && this.cursorMs !== undefined) {
      this.cursorMs = undefined;
      for (const fn of this.cursorListeners) fn();
    }
    const changedKeys = (Object.keys(next) as (keyof TimelineUiState)[]).filter(
      key => !Object.is(next[key], before[key]),
    );
    const settingsChanged = changedKeys.some(key => key !== 'currentTimeMs');
    const committedSettingsChanged = changedKeys.some(
      key => !NON_COMMITTED_MOTION_KEYS.has(key),
    );
    const snapGuideChanged = before.snapGuideTimeMs !== this.state.snapGuideTimeMs;
    if (settingsChanged) this.settings = this.state;

    const liveMotion = this.state.playbackActive || this.state.scrubbing;
    const nextCommittedTime = liveMotion ? this.committedTimeMs : this.state.currentTimeMs;
    const committedTimeChanged = nextCommittedTime !== this.committedTimeMs;
    if (committedTimeChanged) {
      this.committedTimeMs = nextCommittedTime;
    }
    if (committedTimeChanged || committedSettingsChanged) {
      this.committedSnapshot = { ...this.state, currentTimeMs: this.committedTimeMs };
    }

    if (before.currentTimeMs !== this.state.currentTimeMs) {
      for (const listener of this.timeListeners) listener();
    }
    if (committedTimeChanged) {
      for (const listener of this.committedTimeListeners) listener();
    }
    if (snapGuideChanged) {
      for (const listener of this.snapGuideListeners) listener();
    }
    if (settingsChanged) for (const listener of this.settingsListeners) listener();
    if (committedTimeChanged || committedSettingsChanged) {
      for (const listener of this.committedUiListeners) listener();
    }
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

  setTimeDisplayMode(mode: TimelineTimeDisplayMode): void {
    if (mode === this.state.timeDisplayMode) return;
    this.patch({ timeDisplayMode: mode });
  }

  toggleTimeDisplayMode(): void {
    this.setTimeDisplayMode(this.state.timeDisplayMode === 'timecode' ? 'frames' : 'timecode');
  }

  setViewMode(viewMode: TimelineViewMode): void {
    if (viewMode === this.state.viewMode) return;
    this.patch({ viewMode });
  }

  setSnapEnabled(enabled: boolean): void {
    if (enabled === this.state.snapEnabled) return;
    this.patch({
      snapEnabled: enabled,
      snapGuideTimeMs: enabled ? this.state.snapGuideTimeMs : null,
    });
  }

  toggleSnapEnabled(): void {
    this.setSnapEnabled(!this.state.snapEnabled);
  }

  setSnapGuideTimeMs(timeMs: number | null): void {
    const next = timeMs !== null && Number.isFinite(timeMs) ? Math.max(0, Math.round(timeMs)) : null;
    if (next === this.state.snapGuideTimeMs) return;
    this.patch({ snapGuideTimeMs: next });
  }

  setTrackFilter(trackFilter: TimelineTrackFilter): void {
    if (trackFilter === this.state.trackFilter) return;
    this.patch({ trackFilter });
  }

  setTrackSearchQuery(query: string): void {
    if (query === this.state.trackSearchQuery) return;
    this.patch({ trackSearchQuery: query });
  }

  setLaneLabelWidthPx(widthPx: number | null, viewportWidthPx?: number): void {
    const next = widthPx === null ? null : clampTimelineLabelWidth(widthPx, viewportWidthPx);
    if (next === this.state.laneLabelWidthPx) return;
    this.patch({ laneLabelWidthPx: next });
  }

  setFocusedTrackLayerId(layerId: string | null): void {
    if (layerId === this.state.focusedTrackLayerId) return;
    this.patch({ focusedTrackLayerId: layerId });
  }

  getExpandedTrackIds(scopeKey: string): readonly string[] {
    return this.state.expandedTracksByScope[scopeKey] ?? [];
  }

  isTrackExpanded(scopeKey: string, trackId: string): boolean {
    return this.getExpandedTrackIds(scopeKey).includes(trackId);
  }

  setTrackExpanded(scopeKey: string, trackId: string, expanded: boolean): void {
    const current = this.state.expandedTracksByScope[scopeKey] ?? [];
    const has = current.includes(trackId);
    if (expanded === has) return;
    const next = expanded ? [...current, trackId] : current.filter((id) => id !== trackId);
    this.patch({
      expandedTracksByScope: {
        ...this.state.expandedTracksByScope,
        [scopeKey]: next,
      },
    });
  }

  toggleTrackExpanded(scopeKey: string, trackId: string): void {
    this.setTrackExpanded(scopeKey, trackId, !this.isTrackExpanded(scopeKey, trackId));
  }

  expandAllTracks(scopeKey: string, trackIds: readonly string[]): void {
    const unique = [...new Set(trackIds)];
    const current = this.state.expandedTracksByScope[scopeKey] ?? [];
    if (current.length === unique.length && unique.every((id) => current.includes(id))) return;
    this.patch({
      expandedTracksByScope: {
        ...this.state.expandedTracksByScope,
        [scopeKey]: unique,
      },
    });
  }

  collapseAllTracks(scopeKey: string): void {
    const current = this.state.expandedTracksByScope[scopeKey];
    if (!current || current.length === 0) return;
    this.patch({
      expandedTracksByScope: {
        ...this.state.expandedTracksByScope,
        [scopeKey]: [],
      },
    });
  }

  setPlaybackLoopRange(
    range: TimelinePlaybackLoopRange | null,
    durationMs: number,
  ): void {
    if (!range || !Number.isFinite(durationMs) || durationMs <= 0) {
      if (this.state.playbackLoopRange === null) return;
      this.patch({ playbackLoopRange: null });
      return;
    }
    const rawStart = clampTime(snapToFrame(range.startMs), durationMs);
    const rawEnd = range.endMs >= durationMs
      ? Math.round(durationMs)
      : clampTime(snapToFrame(range.endMs), durationMs);
    const startMs = Math.min(rawStart, rawEnd);
    const endMs = Math.max(rawStart, rawEnd);
    if (endMs <= startMs) {
      if (this.state.playbackLoopRange === null) return;
      this.patch({ playbackLoopRange: null });
      return;
    }
    const prev = this.state.playbackLoopRange;
    if (
      prev &&
      prev.startMs === startMs &&
      prev.endMs === endMs &&
      prev.enabled === range.enabled
    ) {
      return;
    }
    this.patch({
      playbackLoopRange: { startMs, endMs, enabled: range.enabled },
    });
  }

  setPlaybackLoopIn(timeMs: number, durationMs: number): void {
    if (!Number.isFinite(durationMs) || durationMs <= 0) return;
    const current = this.state.playbackLoopRange;
    const inMs = clampTime(snapToFrame(timeMs), durationMs);
    const currentEnd = current ? clampTime(current.endMs, durationMs) : Math.round(durationMs);
    const endMs = currentEnd > inMs ? currentEnd : Math.round(durationMs);
    if (endMs <= inMs) return;
    this.setPlaybackLoopRange(
      { startMs: inMs, endMs, enabled: current?.enabled ?? true },
      durationMs,
    );
  }

  setPlaybackLoopOut(timeMs: number, durationMs: number): void {
    if (!Number.isFinite(durationMs) || durationMs <= 0) return;
    const current = this.state.playbackLoopRange;
    const outMs = timeMs >= durationMs ? Math.round(durationMs) : clampTime(snapToFrame(timeMs), durationMs);
    const currentStart = current ? clampTime(current.startMs, durationMs) : 0;
    const startMs = currentStart < outMs ? currentStart : 0;
    if (outMs <= startMs) return;
    this.setPlaybackLoopRange(
      { startMs, endMs: outMs, enabled: current?.enabled ?? true },
      durationMs,
    );
  }

  togglePlaybackLoop(durationMs: number): void {
    if (!Number.isFinite(durationMs) || durationMs <= 0) return;
    const current = this.state.playbackLoopRange;
    if (!current) {
      this.setPlaybackLoopRange(
        { startMs: 0, endMs: Math.round(durationMs), enabled: true },
        durationMs,
      );
      return;
    }
    this.setPlaybackLoopRange(
      { ...current, enabled: !current.enabled },
      durationMs,
    );
  }

  setActionReferenceDraft(actionReferenceDraft: TimelineUiState['actionReferenceDraft']): void {
    this.patch({ actionReferenceDraft });
  }

  clearPlaybackLoopRange(): void {
    if (this.state.playbackLoopRange === null) return;
    this.patch({ playbackLoopRange: null });
  }

  /** Reset only the local project view, preserving a recovered playhead. */
  resetProjectView(): void {
    const { zoom, scrollPx, expanded, viewMode, focusedTrackLayerId } = INITIAL_STATE;
    this.patch({ zoom, scrollPx, expanded, viewMode, focusedTrackLayerId });
  }

  /** Reset playhead + scroll + transient shot states on shot change. Zoom is intentionally kept. */
  resetForShot(): void {
    if (
      this.state.currentTimeMs === 0 &&
      !this.state.playbackActive &&
      !this.state.scrubbing &&
      this.state.scrollPx === 0 &&
      this.state.flaGraphicInternalContext === null &&
      this.state.playbackLoopRange === null &&
      this.state.snapGuideTimeMs === null &&
      this.state.focusedTrackLayerId === null &&
      this.state.motionSourceKeyJump === undefined
    ) {
      return;
    }
    this.patch({
      currentTimeMs: 0,
      playbackActive: false,
      scrubbing: false,
      scrollPx: 0,
      flaGraphicInternalContext: null,
      playbackLoopRange: null,
      snapGuideTimeMs: null,
      focusedTrackLayerId: null,
      motionSourceKeyJump: undefined,
    });
  }

  dispose(): void {
    this.unsubscribeShot();
    this.unsubscribeEditingScope();
    this.listeners.clear();
    this.timeListeners.clear();
    this.cursorListeners.clear();
    this.committedTimeListeners.clear();
    this.settingsListeners.clear();
    this.committedUiListeners.clear();
    this.snapGuideListeners.clear();
  }
}

export const timelineUiStore = new TimelineUiStore();

/** Selection owner stores the return address; Timeline owns its display. */
export function rememberTimelineLayerGroup() {
  return selectionStore.rememberLayerGroup(timelineUiStore.getSnapshot().currentTimeMs);
}

export function recallTimelineLayerGroup(durationMs: number) {
  const group = selectionStore.recallLayerGroup();
  if (!group) return null;
  timelineUiStore.seek(group.timeMs, durationMs);
  timelineUiStore.setTrackFilter('selected');
  timelineUiStore.setTrackSearchQuery('');
  timelineUiStore.setFocusedTrackLayerId(group.primaryLayerId);
  return group;
}

export function useTimelineCurrentTime(): number {
  return useSyncExternalStore(timelineUiStore.subscribeTime, timelineUiStore.getCurrentTime, timelineUiStore.getCurrentTime);
}

/**
 * Committed playhead time for non-active inspector/layer panels. Suspends
 * updates during BOTH playback and ruler scrubbing, catching up immediately
 * on pause / pointerup.
 */
export function useTimelineCommittedTime(): number {
  return useSyncExternalStore(
    timelineUiStore.subscribeCommittedTime,
    timelineUiStore.getCommittedTime,
    timelineUiStore.getCommittedTime,
  );
}

export function useTimelineSettings(): Omit<TimelineUiState, 'currentTimeMs'> {
  return useSyncExternalStore(timelineUiStore.subscribeSettings, timelineUiStore.getSettings, timelineUiStore.getSettings);
}

/**
 * Committed timeline UI snapshot for panels that read both settings and time
 * without re-rendering per frame during playback or ruler scrubbing.
 */
export function useTimelineCommittedUi(): TimelineUiState {
  return useSyncExternalStore(
    timelineUiStore.subscribeCommittedUi,
    timelineUiStore.getCommittedSnapshot,
    timelineUiStore.getCommittedSnapshot,
  );
}

export function useTimelineSnapGuideTime(): number | null {
  return useSyncExternalStore(
    timelineUiStore.subscribeSnapGuide,
    timelineUiStore.getSnapGuideTimeMs,
    timelineUiStore.getSnapGuideTimeMs,
  );
}

/** Mixed views need one consistent time + settings snapshot. */
export function useTimelineUi(): TimelineUiState {
  return useSyncExternalStore(timelineUiStore.subscribe, timelineUiStore.getSnapshot, timelineUiStore.getSnapshot);
}
