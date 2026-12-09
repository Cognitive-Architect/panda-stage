import { TimelineLayerTracks } from './TimelineLayerTracks';
import { MouthPoseLane } from './MouthPoseLane';
import { CharacterMotionLane } from './CharacterMotionLane';
import { LayerMotionLane } from './LayerMotionLane';
import { LayerParentLane } from './LayerParentLane';
import { ShotCameraLane } from './ShotCameraLane';
import {
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from 'react';
import {
  ChevronDown,
  CircleAlert,
  CircleDashed,
  ChevronUp,
  Clock3,
  Frame,
  StepBack,
  StepForward,
  MessageSquareText,
  LoaderCircle,
  Pause,
  Play,
  Spline,
  Search,
  SkipBack,
  SlidersHorizontal,
  Volume2,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { getBoundAudioEndRange, type AudioClip as ProjectAudioClip, type DialogueTextMatch } from '../../../domain';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import {
  anchoredTimelineScroll,
  clampZoom,
  computePixelsPerMs,
  MAX_TIMELINE_ZOOM,
  MIN_TIMELINE_ZOOM,
  formatTimecode,
  generateRulerTicks,
  pxToTime,
  timeToPx,
} from './timeGeometry';
import {
  isFlaGraphicInternalTimelineInteractive,
  timelineUiStore,
  useTimelineUi,
} from './timelineUiStore';
import { DialogueClip } from './DialogueClip';
import { AudioClip } from './AudioClip';
import { dialogueSelectionStore } from '../../stores/dialogueSelectionStore';
import { usePendingDialoguePlacement } from './PendingDialoguePlacement';
import { dialogueSpeakerName } from '../dialogue/dialogueSpeaker';
import { DialogueFindReplace } from '../dialogue/DialogueFindReplace';
import { PositionLane, recognizeSelectedPositionLane } from './PositionLane';
import { audioClipSelectionStore } from '../../stores/audioClipSelectionStore';
import { StandaloneAudioLane } from './StandaloneAudioLane';
import { StandaloneAudioControls } from './StandaloneAudioControls';
import { FlaGraphicInternalTimelineBar } from './FlaGraphicInternalTimelineBar';
import { projectWaveformViewport } from './audioWaveformGeometry';
import { TimelineAudioWaveform } from './TimelineAudioWaveform';
import { useTimelineAudio } from './useTimelineAudio';
import { NumericField } from '../../ui/NumericField';
import { hasAnimationCurveTracks } from './AnimationCurvePanel';
import { BatchTimeEditPanel } from './BatchTimeEditPanel';

const TIMELINE_LANE_LABEL_WIDTH = 82;
const PORTRAIT_TIMELINE_LANE_LABEL_WIDTH = 58;

function desktopLabelWidth(width: number): number {
  return Math.min(206, Math.max(76, Math.floor(width * 0.32)));
}

export interface TimelineDockProps {
  productPreviewOpen?: boolean;
  docked?: boolean;
  onOpenCurve?(): void;
  onOpenInspector?(): void;
  playbackStatus?: 'idle' | 'preparing' | 'playing';
  playbackWarning?: string | null;
  onPlaybackToggle?(): void;
  onPlaybackStep?(direction: -1 | 1): void;
  playbackAvailable?: boolean;
  panelVisible?: boolean;
  auditionStopRef?: RefObject<(() => void) | null>;
  presentation?: 'desktop' | 'landscape' | 'portrait';
}

/** Mirror Timeline UI scroll state into its one real horizontal viewport. */
export function syncTimelineRulerScroll(
  rulerScroll: Pick<HTMLDivElement, 'scrollLeft'> | null,
  scrollPx: number,
): void {
  if (rulerScroll && rulerScroll.scrollLeft !== scrollPx) {
    rulerScroll.scrollLeft = scrollPx;
  }
}

/** Bind the actual ruler viewport to Timeline scroll intent and commands. */
export function bindTimelineRulerScroll(
  rulerScroll: Pick<HTMLDivElement, 'scrollLeft'> | null,
): () => void {
  const reconcile = (): void => {
    syncTimelineRulerScroll(rulerScroll, timelineUiStore.getSnapshot().scrollPx);
  };
  reconcile();
  return timelineUiStore.subscribe(reconcile);
}

/**
 * The single product Timeline surface. It renders the current shot's
 * `0 → durationMs` range with a mm:ss.mmm readout and a seekable playhead.
 *
 * Seek / zoom / scroll / collapse write only to `timelineUiStore`.
 * Clip authoring delegates to the existing Dialogue / standalone audio owners;
 * this surface never directly mutates the project snapshot or History.
 */
export function TimelineDock({
  productPreviewOpen = false,
  docked = false,
  onOpenCurve,
  onOpenInspector,
  playbackStatus = 'idle',
  playbackWarning,
  onPlaybackToggle,
  onPlaybackStep,
  playbackAvailable = true,
  panelVisible = true,
  auditionStopRef,
  presentation = 'landscape',
}: TimelineDockProps = {}): React.JSX.Element {
  const currentShotId = useSyncExternalStore(
    shotStore.subscribe,
    shotStore.getCurrentShotId,
  );
  const snapshot = useSyncExternalStore(
    editorProjectStore.subscribe,
    editorProjectStore.getSnapshot,
  );
  const selectedLayerId = useSyncExternalStore(
    selectionStore.subscribe,
    selectionStore.getSelectedLayerId,
  );
  const ui = useTimelineUi();
  const selectedAudioClipId = useSyncExternalStore(audioClipSelectionStore.subscribe, audioClipSelectionStore.getSelectedAudioClipId);
  const selectedDialogueId = useSyncExternalStore(
    dialogueSelectionStore.subscribe,
    dialogueSelectionStore.getSelectedDialogueId,
  );
  const selectedDialogueIds = useSyncExternalStore(
    dialogueSelectionStore.subscribe,
    dialogueSelectionStore.getSelectedDialogueIds,
  );

  const durationMs = currentShotId
    ? snapshot?.project.shots.find((shot) => shot.id === currentShotId)
        ?.durationMs ?? 0
    : 0;
  const shot = currentShotId
    ? snapshot?.project.shots.find((candidate) => candidate.id === currentShotId) ?? null
    : null;
  const positionLane = recognizeSelectedPositionLane(shot, selectedLayerId);
  const motionLayer = shot?.layers.find(({ id }) => id === selectedLayerId);
  const hasCurveTracks = shot && motionLayer && hasAnimationCurveTracks(shot, motionLayer);
  const characters = snapshot?.project.characters ?? [];
  const audioClips = shot?.audioClips.filter(clip => clip.role === 'dialogue') ?? [];
  const selectedAudioClip = shot?.audioClips.find(clip => clip.id === selectedAudioClipId && clip.role !== 'dialogue');
  const selectedDialogueAudioId = shot?.dialogues.find(({ id }) => id === selectedDialogueId)?.audioClipId;
  const focusedAudio = selectedAudioClip ?? audioClips.find(({ id }) => id === selectedDialogueAudioId);
  const [visibleMedia, setVisibleMedia] = useState<ReadonlySet<ProjectAudioClip['role']>>(new Set());
  const [scrubAudio, setScrubAudio] = useState(true);
  const lastAudition = useRef<number | null>(null);
  const desktop = presentation === 'desktop';
  const playbackActive = playbackStatus !== 'idle';
  const clipGesturesSuspended = productPreviewOpen || playbackActive || !panelVisible || !ui.expanded;
  const playbackLabel = playbackStatus === 'preparing' ? '取消播放' : playbackStatus === 'playing' ? '暂停' : '播放';
  const PlaybackIcon = playbackStatus === 'preparing' ? LoaderCircle : playbackStatus === 'playing' ? Pause : Play;
  const projectInstance = editorProjectStore.getProjectInstanceId();

  const audioClipName = (assetId: string, clipName: string): string =>
    snapshot?.project.assets.find((asset) => asset.id === assetId)?.name ??
    clipName;

  // Whether a seekable ruler is actually mounted. The ruler only renders when
  // the Timeline is expanded AND a real shot is active, so `hasShot` flips
  // false→true *after* this component first mounts (the active shot is
  // selected once the project opens). The measurement effect below must re-run
  // on this change or `viewportWidth` stays frozen at its first (often 0) value.
  const hasShot = currentShotId !== null && durationMs > 0;

  const scrollRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const subtitleLaneContentRef = useRef<HTMLDivElement>(null);
  const rulerDragRef = useRef<{
    pointerId: number;
    element: HTMLDivElement;
    stopAudition?: () => void;
  } | null>(null);
  const mediaGestureRef = useRef<{ pointerId: number; x: number; y: number; axis: 'pending' | 'horizontal' | 'vertical' } | null>(null);
  const [viewportWidth, setViewportWidth] = useState(0);
  const viewportWidthRef = useRef(0);
  const verticalScroll = useRef(0);
  const laneLabelWidth = desktop ? desktopLabelWidth(viewportWidth || 650)
    : presentation === 'portrait' ? PORTRAIT_TIMELINE_LANE_LABEL_WIDTH : TIMELINE_LANE_LABEL_WIDTH;
  const contentWidth = desktop ? Math.max(0, viewportWidth - laneLabelWidth) : viewportWidth;
  const [motionToolbarHost, setMotionToolbarHost] = useState<HTMLDivElement | null>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [batchTimeOpen, setBatchTimeOpen] = useState(false);
  const findButton = useRef<HTMLButtonElement>(null);
  const batchTimeButton = useRef<HTMLButtonElement>(null);
  const {
    drag: pendingDrag,
    registerDropTarget,
  } = usePendingDialoguePlacement();

  // Re-measure whenever the ruler actually mounts or unmounts. The ruler only
  // exists when the Timeline is expanded (ui.expanded) and a real shot is
  // active (hasShot); both can change after the first mount. A one-shot mount
  // effect would freeze viewportWidth at its initial (often 0) reading, which
  // makes pixelsPerMs=0 → no ticks and a playhead that never seeks. Re-running
  // on [ui.expanded, hasShot] guarantees the live width is captured the moment
  // the ruler appears, fixing the stuck-at-0 seek failure (Issue #199).
  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    const measure = (): void => {
      const width = node.clientWidth;
      if (!width) { endRulerDrag(true); return; }
      const previous = viewportWidthRef.current;
      if (width !== previous && desktop && previous) {
        const live = timelineUiStore.getSnapshot();
        const before = previous - desktopLabelWidth(previous);
        const after = width - desktopLabelWidth(width);
        timelineUiStore.setScrollPx(anchoredTimelineScroll(live.scrollPx, 0,
          computePixelsPerMs(before, durationMs, live.zoom), computePixelsPerMs(after, durationMs, live.zoom), durationMs, after));
      }
      viewportWidthRef.current = width;
      setViewportWidth(width);
      if (desktop) node.scrollTop = verticalScroll.current;
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [ui.expanded, hasShot, desktop, durationMs]);

  // The store owns horizontal scroll intent. Subscribe the mounted ruler so a
  // return-to-start request can reconcile DOM even when UI state is 0/0.
  useLayoutEffect(() => {
    return bindTimelineRulerScroll(scrollRef.current);
  }, [currentShotId, hasShot, ui.expanded]);

  const endRulerDrag = (interrupted: boolean): void => {
    const drag = rulerDragRef.current;
    if (!drag) return;
    rulerDragRef.current = null;
    if (interrupted) drag.stopAudition?.();
    if (drag.element.hasPointerCapture(drag.pointerId)) {
      drag.element.releasePointerCapture(drag.pointerId);
    }
  };

  useLayoutEffect(() => {
    if (!hasShot || !ui.expanded) return;
    const cancelRulerDrag = (): void => { endRulerDrag(true); mediaGestureRef.current = null; };
    const escape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && rulerDragRef.current) {
        event.preventDefault();
        cancelRulerDrag();
      }
    };
    window.addEventListener('blur', cancelRulerDrag);
    window.addEventListener('keydown', escape);
    return () => {
      window.removeEventListener('blur', cancelRulerDrag);
      window.removeEventListener('keydown', escape);
      cancelRulerDrag();
    };
  }, [currentShotId, hasShot, ui.expanded, productPreviewOpen, panelVisible, projectInstance, playbackActive]);

  const pixelsPerMs = computePixelsPerMs(contentWidth, durationMs, ui.zoom);
  const trackWidth = durationMs * pixelsPerMs;
  const playheadPx = timeToPx(ui.currentTimeMs, pixelsPerMs);
  const ticks = generateRulerTicks(durationMs, pixelsPerMs, desktop ? Math.ceil(trackWidth / 86) : undefined);
  useLayoutEffect(() => {
    const viewport = scrollRef.current;
    if (viewport?.clientWidth) syncTimelineRulerScroll(viewport, ui.scrollPx);
  }, [trackWidth, laneLabelWidth, ui.scrollPx]);

  const zoomTimeline = (requested: number, anchorPx = contentWidth / 2) => {
    const zoom = clampZoom(requested);
    const live = timelineUiStore.getSnapshot();
    if (!desktop) { timelineUiStore.setZoom(zoom); return; }
    if (zoom === live.zoom) return;
    const before = computePixelsPerMs(contentWidth, durationMs, live.zoom);
    const after = computePixelsPerMs(contentWidth, durationMs, zoom);
    timelineUiStore.setZoom(zoom, anchoredTimelineScroll(live.scrollPx, anchorPx, before, after, durationMs, contentWidth));
  };
  useLayoutEffect(() => {
    const viewport = scrollRef.current;
    if (!desktop || !viewport || !hasShot) return;
    const wheel = (event: WheelEvent) => {
      if ((!event.ctrlKey && !event.altKey) || !event.deltaY || productPreviewOpen) return;
      event.preventDefault();
      const x = Math.min(contentWidth, Math.max(0, event.clientX - viewport.getBoundingClientRect().left - laneLabelWidth));
      const delta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaMode === 2 ? event.deltaY * viewport.clientHeight : event.deltaY;
      zoomTimeline(timelineUiStore.getSnapshot().zoom * Math.exp(-delta / 460), x);
    };
    viewport.addEventListener('wheel', wheel, { passive: false });
    return () => viewport.removeEventListener('wheel', wheel);
  }, [desktop, hasShot, ui.expanded, contentWidth, durationMs, laneLabelWidth, productPreviewOpen]);
  useLayoutEffect(() => {
    const viewport = scrollRef.current;
    if (!desktop || !viewport || !panelVisible || !hasShot || !ui.expanded) return;
    const lanes = [...viewport.querySelectorAll<HTMLElement>('[data-track-kind="audio"], [data-track-kind="bgm"], [data-track-kind="sfx"]')];
    const role = (lane: HTMLElement) => (lane.dataset.trackKind === 'audio' ? 'dialogue' : lane.dataset.trackKind) as ProjectAudioClip['role'];
    if (typeof IntersectionObserver === 'undefined') { setVisibleMedia(new Set(lanes.map(role))); return; }
    const visible = new Set<ProjectAudioClip['role']>();
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const kind = role(entry.target as HTMLElement);
        if (entry.isIntersecting && entry.intersectionRect.height > 0) visible.add(kind);
        else visible.delete(kind);
      }
      setVisibleMedia(new Set(visible));
    }, { root: viewport });
    for (const lane of lanes) observer.observe(lane);
    return () => { observer.disconnect(); };
  }, [desktop, panelVisible, hasShot, ui.expanded, currentShotId]);

  const waveformCandidates = desktop && panelVisible ? shot?.audioClips.filter(clip => visibleMedia.has(clip.role) &&
    projectWaveformViewport(clip, pixelsPerMs, ui.scrollPx, viewportWidth, laneLabelWidth)) ?? [] : [];
  const timelineAudio = useTimelineAudio(currentShotId, focusedAudio, panelVisible && ui.expanded && !productPreviewOpen, waveformCandidates);
  useLayoutEffect(() => {
    if (!auditionStopRef) return;
    const samples = timelineAudio.samples;
    const stop = () => { samples?.stop(); lastAudition.current = null; };
    auditionStopRef.current = stop;
    return () => { if (auditionStopRef.current === stop) auditionStopRef.current = null; stop(); };
  }, [auditionStopRef, timelineAudio.samples]);

  const waveformFor = (clip: ProjectAudioClip): React.ReactNode => {
    const result = timelineAudio.waveform(clip);
    if (result?.status === 'ready') return <TimelineAudioWaveform clip={clip} samples={result.samples} pixelsPerMs={pixelsPerMs}
      scrollPx={ui.scrollPx} viewportWidth={viewportWidth} laneLabelWidth={laneLabelWidth} />;
    if (result?.status === 'capacity') return <span className="timeline-waveform-capacity" title="音频容量不足，波形暂不可用"
      aria-label="音频容量不足，波形暂不可用">
      <CircleDashed size={12} aria-hidden="true" />
    </span>;
    return result?.status === 'unavailable' ? <span className="timeline-waveform-unavailable" title="波形不可用" aria-label="波形不可用">
      <CircleAlert size={12} aria-hidden="true" />
    </span> : null;
  };

  useLayoutEffect(() => {
    const element = subtitleLaneContentRef.current;
    if (presentation === 'portrait' || !ui.expanded || productPreviewOpen || !hasShot || !element) {
      registerDropTarget(null);
      return;
    }
    registerDropTarget({ element, durationMs, pixelsPerMs });
    return () => registerDropTarget(null);
  }, [durationMs, hasShot, pixelsPerMs, presentation, productPreviewOpen, registerDropTarget, ui.expanded]);

  const seekFromClientX = (clientX: number): void => {
    const track = trackRef.current;
    if (!track || !hasShot) return;
    const rect = track.getBoundingClientRect();
    const time = pxToTime(clientX - rect.left - laneLabelWidth, pixelsPerMs);
    timelineUiStore.seek(time, durationMs);
    const position = timelineUiStore.getSnapshot().currentTimeMs;
    if (!scrubAudio || productPreviewOpen || playbackActive || position === lastAudition.current) return;
    lastAudition.current = position;
    const samples = timelineAudio.samples;
    if (samples && rulerDragRef.current) {
      rulerDragRef.current.stopAudition = () => samples.stop();
    }
    void samples?.audition(position).catch(() => undefined);
  };

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (!hasShot || !event.isPrimary || event.button !== 0 || rulerDragRef.current || productPreviewOpen) return;
    if (desktop && event.target instanceof Element && event.target.closest('.timeline-lane-label, .timeline-ruler-label-spacer')) return;
    lastAudition.current = null;
    event.currentTarget.setPointerCapture(event.pointerId);
    rulerDragRef.current = { pointerId: event.pointerId, element: event.currentTarget };
    seekFromClientX(event.clientX);
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (rulerDragRef.current?.pointerId !== event.pointerId) return;
    seekFromClientX(event.clientX);
  };

  const handlePointerEnd = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (rulerDragRef.current?.pointerId === event.pointerId) {
      endRulerDrag(event.type !== 'pointerup');
    }
  };

  const handleScroll = (event: React.UIEvent<HTMLDivElement>): void => {
    if (!event.currentTarget.clientWidth) return;
    verticalScroll.current = event.currentTarget.scrollTop;
    timelineUiStore.setScrollPx(event.currentTarget.scrollLeft);
  };

  const mediaPointerDown = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (event.pointerType !== 'touch' ||
        getComputedStyle(event.currentTarget).overflowY !== 'auto') return;
    event.stopPropagation();
    lastAudition.current = null;
    mediaGestureRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, axis: 'pending' };
  };

  const mediaPointerMove = (event: React.PointerEvent<HTMLDivElement>): void => {
    const gesture = mediaGestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    event.stopPropagation();
    const dx = event.clientX - gesture.x;
    const dy = event.clientY - gesture.y;
    if (gesture.axis === 'pending' && Math.max(Math.abs(dx), Math.abs(dy)) > 6) {
      gesture.axis = Math.abs(dx) > Math.abs(dy) ? 'horizontal' : 'vertical';
    }
    if (gesture.axis === 'horizontal') seekFromClientX(event.clientX);
  };

  const mediaPointerEnd = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (mediaGestureRef.current?.pointerId !== event.pointerId) return;
    event.stopPropagation();
    mediaGestureRef.current = null;
  };

  const locateDialogue = (match: DialogueTextMatch): void => {
    const targetShot = editorProjectStore.getSnapshot()?.project.shots.find((entry) => entry.id === match.shotId);
    const target = targetShot?.dialogues.find((entry) => entry.id === match.dialogueId);
    if (!targetShot || !target || target.text !== match.text) return;
    shotStore.select(targetShot.id);
    dialogueSelectionStore.select(target.id);
    timelineUiStore.setExpanded(true);
    timelineUiStore.seek(target.startMs, targetShot.durationMs);
    const scale = computePixelsPerMs(contentWidth, targetShot.durationMs, timelineUiStore.getSnapshot().zoom);
    timelineUiStore.setScrollPx(Math.max(0, timeToPx(target.startMs, scale) - contentWidth / 4));
  };

  const mainTracks = <>
    {shot && snapshot && motionLayer ? (
      <ShotCameraLane key={shot.id + ":" + motionLayer.id + ":depth"} shot={shot} snapshot={snapshot}
        depthLayer={motionLayer} currentTimeMs={ui.currentTimeMs} pixelsPerMs={pixelsPerMs}
        trackWidth={trackWidth} disabled={Boolean(productPreviewOpen)} />
    ) : null}
    {shot && snapshot && motionLayer && shot.backgroundLayerId !== motionLayer.id && motionLayer.parentKeys?.length ? (
      <LayerParentLane
        key={shot.id + ":" + motionLayer.id + ":parent"}
        shot={shot}
        snapshot={snapshot}
        layer={motionLayer}
        currentTimeMs={ui.currentTimeMs}
        pixelsPerMs={pixelsPerMs}
        trackWidth={trackWidth}
        disabled={Boolean(productPreviewOpen)}
      />
    ) : null}
    {!playbackActive && isFlaGraphicInternalTimelineInteractive(ui.flaGraphicInternalContext) && snapshot?.project ? (
      <FlaGraphicInternalTimelineBar
        context={ui.flaGraphicInternalContext}
        project={snapshot.project}
      />
    ) : null}
    {positionLane && shot ? (
      <PositionLane
        productPreviewOpen={productPreviewOpen}
        key={`${shot.id}:${positionLane.layer.id}`}
        currentTimeMs={ui.currentTimeMs}
        layer={positionLane.layer}
        pixelsPerMs={pixelsPerMs}
        shot={shot}
        trackWidth={trackWidth}
        snapshot={snapshot!}
      />
    ) : null}
  </>;
  const motionTracks = <>
    {shot && snapshot ? (
      <CharacterMotionLane
        project={snapshot.project}
        shot={shot}
        layerId={selectedLayerId}
        pixelsPerMs={pixelsPerMs}
        currentTimeMs={ui.currentTimeMs}
        trackWidth={trackWidth}
        toolbarHost={motionToolbarHost}
        productPreviewOpen={productPreviewOpen}
        playbackActive={playbackActive}
        authoringSuspended={!panelVisible || !ui.expanded}
      />
    ) : null}
    {shot && snapshot && selectedLayerId ? <MouthPoseLane
      key={`${snapshot.project.id}/${shot.id}/${selectedLayerId}`}
      project={snapshot.project} shot={shot} layerId={selectedLayerId}
      pixelsPerMs={pixelsPerMs} currentTimeMs={ui.currentTimeMs}
      trackWidth={trackWidth} disabled={Boolean(productPreviewOpen)} /> : null}
    {shot && snapshot ? (
      <LayerMotionLane
        snapshot={snapshot}
        shot={shot}
        layerId={selectedLayerId}
        pixelsPerMs={pixelsPerMs}
        currentTimeMs={ui.currentTimeMs}
        trackWidth={trackWidth}
        toolbarHost={motionToolbarHost}
        productPreviewOpen={productPreviewOpen}
        playbackActive={playbackActive}
        authoringSuspended={!panelVisible || !ui.expanded}
      />
    ) : null}
  </>;

  return (
    <section
      aria-label="镜头时间轴"
      className="timeline-dock"
      data-expanded={ui.expanded ? 'true' : 'false'}
      data-has-shot={hasShot ? 'true' : 'false'}
      data-lane-label-width={laneLabelWidth}
      data-has-position-lane={positionLane ? 'true' : 'false'}
      data-waveform-leases={timelineAudio.leaseCount}
      data-presentation={presentation}
      data-testid="timeline-dock"
      style={
        {
          '--timeline-lane-label-width': `${laneLabelWidth}px`,
          '--timeline-scroll-px': `${ui.scrollPx}px`,
        } as React.CSSProperties
      }
    >
      <header
        aria-label="时间轴工具栏"
        className="timeline-header timeline-toolbar"
        data-testid="timeline-toolbar"
        data-timeline-layer="toolbar"
        role="toolbar"
      >
        {!docked && <button
          type="button"
          className="timeline-collapse"
          data-testid="timeline-collapse"
          data-expanded={ui.expanded ? 'true' : 'false'}
          aria-expanded={ui.expanded}
          aria-label={ui.expanded ? '收起时间轴' : '展开时间轴'}
          title={ui.expanded ? '收起时间轴' : '展开时间轴'}
          onClick={() => timelineUiStore.setExpanded(!ui.expanded)}
        >
          {ui.expanded ? (
            <ChevronUp aria-hidden="true" focusable="false" size={18} />
          ) : (
            <ChevronDown aria-hidden="true" focusable="false" size={18} />
          )}
          <span className="timeline-collapse-label">
            {ui.expanded ? '收起时间轴' : '展开时间轴'}
          </span>
        </button>}
        <output
          className="timeline-timecode"
          data-testid="timeline-timecode"
          data-current-time={ui.currentTimeMs}
          data-duration={durationMs}
        >
          <Clock3 aria-hidden="true" focusable="false" size={14} />
          <span>
            {formatTimecode(ui.currentTimeMs)} / {formatTimecode(durationMs)}
          </span>
        </output>
        <button
          type="button"
          className="timeline-return-to-start"
          data-testid="timeline-return-to-start"
          aria-label="回到起点"
          title="回到起点"
          disabled={!hasShot}
          onClick={() => timelineUiStore.returnToStart(durationMs)}
        >
          <SkipBack aria-hidden="true" focusable="false" size={18} />
        </button>
        {desktop && <>
          {onPlaybackToggle && <button type="button" aria-label={playbackLabel} title={playbackLabel} data-testid="timeline-play-pause"
            aria-pressed={playbackStatus === 'playing'} disabled={!hasShot || !playbackAvailable || productPreviewOpen}
            onClick={onPlaybackToggle}><PlaybackIcon aria-hidden="true" size={16} /></button>}
          <button type="button" aria-label="前一帧" title="前一帧" disabled={!hasShot || productPreviewOpen}
            onClick={() => onPlaybackStep ? onPlaybackStep(-1) : timelineUiStore.stepFrame(-1, durationMs)}><StepBack aria-hidden="true" size={16} /></button>
          <button type="button" aria-label="后一帧" title="后一帧" disabled={!hasShot || productPreviewOpen}
            onClick={() => onPlaybackStep ? onPlaybackStep(1) : timelineUiStore.stepFrame(1, durationMs)}><StepForward aria-hidden="true" size={16} /></button>
          <div className="timeline-exact-time">
            <NumericField label="定位时间（毫秒）" scrubLabel="ms" value={String(ui.currentTimeMs)} min={0} max={durationMs} step={1}
              disabled={!hasShot || productPreviewOpen} scope={String(projectInstance) + ':' + currentShotId}
              onCommit={time => timelineUiStore.seek(time, durationMs)} />
          </div>
        </>}
        <button type="button" className="timeline-dialogue-find" ref={findButton}
          aria-label="台词查找替换" title="台词查找替换" aria-expanded={findOpen && !productPreviewOpen}
          disabled={!hasShot || productPreviewOpen} onClick={() => setFindOpen(!findOpen)}>
          <Search aria-hidden="true" focusable="false" size={16} />
        </button>
        <button
          type="button"
          className="timeline-batch-time-toggle"
          data-testid="timeline-batch-time-toggle"
          ref={batchTimeButton}
          aria-label="批量时间编辑"
          title="批量时间编辑"
          aria-expanded={batchTimeOpen && !productPreviewOpen}
          disabled={!hasShot || productPreviewOpen || playbackActive}
          onClick={() => {
            if (!playbackActive) setBatchTimeOpen((open) => !open);
          }}
        >
          <SlidersHorizontal aria-hidden="true" focusable="false" size={16} />
          {selectedDialogueIds.length > 1 ? (
            <span className="timeline-batch-time-count">
              {selectedDialogueIds.length}
            </span>
          ) : null}
        </button>
        {hasCurveTracks && !productPreviewOpen && onOpenCurve ? (
          <button type="button" className="animation-curve-toggle" aria-label="属性曲线" title="属性曲线"
            onClick={onOpenCurve}>
            <Spline aria-hidden="true" focusable="false" size={16} />
          </button>
        ) : null}
        <div
          className="character-motion-toolbar-host"
          data-testid="character-motion-toolbar-host"
          ref={setMotionToolbarHost}
          inert={playbackActive || undefined}
        />
        {playbackWarning && <span role="status" className="timeline-audio-notice">{playbackWarning}</span>}
        {focusedAudio && ui.expanded && !productPreviewOpen && !playbackActive ? (
          timelineAudio.status === 'unavailable' ? (
            <span role="status" className="timeline-audio-notice">这段音频无法解码</span>
          ) : timelineAudio.status === 'capacity' ? (
            <span role="status" className="timeline-audio-notice">音频容量不足，波形与试听暂不可用</span>
          ) : (
            <button type="button" className="timeline-scrub-audio" aria-pressed={scrubAudio}
              title="拖动播放头时试听附近声音"
              onClick={() => {
                timelineAudio.samples?.stop();
                setScrubAudio(!scrubAudio);
              }}>擦听</button>
          )) : null}
        {selectedAudioClip && ui.expanded && !productPreviewOpen && !playbackActive ? (
          <StandaloneAudioControls
            key={`${editorProjectStore.getProjectInstanceId()}:${selectedAudioClip.id}`}
            clip={selectedAudioClip}
            displayName={audioClipName(selectedAudioClip.assetId, selectedAudioClip.name)}
          />
        ) : null}
        <div className="timeline-zoom">
          {desktop && <button type="button" aria-label="适合时间轴视图" title="适合时间轴视图" disabled={!hasShot}
            onClick={() => timelineUiStore.setZoom(1, 0)}><Frame aria-hidden="true" size={16} /></button>}
          <button
            type="button"
            className="timeline-zoom-out"
            data-testid="timeline-zoom-out"
            aria-label="缩小时间轴"
            title="缩小时间轴"
            onClick={() => zoomTimeline(ui.zoom / 2)}
          >
            <ZoomOut aria-hidden="true" focusable="false" size={16} />
          </button>
          <span className="timeline-zoom-value" data-testid="timeline-zoom-value">
            {Number(ui.zoom.toFixed(2))}×
          </span>
          {desktop && <input type="range" className="timeline-zoom-slider" aria-label="时间轴缩放"
            min={MIN_TIMELINE_ZOOM} max={MAX_TIMELINE_ZOOM} step={0.05} value={ui.zoom} disabled={!hasShot}
            onChange={event => zoomTimeline(Number(event.target.value))} />}
          <button
            type="button"
            className="timeline-zoom-in"
            data-testid="timeline-zoom-in"
            aria-label="放大时间轴"
            title="放大时间轴"
            onClick={() => zoomTimeline(ui.zoom * 2)}
          >
            <ZoomIn aria-hidden="true" focusable="false" size={16} />
          </button>
        </div>
      </header>
      {findOpen && !productPreviewOpen && snapshot && currentShotId ? (
        <DialogueFindReplace key={editorProjectStore.getProjectInstanceId()} project={snapshot.project} shotId={currentShotId}
          onLocate={locateDialogue} onClose={() => {
            setFindOpen(false);
            findButton.current?.focus();
          }} />
      ) : null}
      {batchTimeOpen && !productPreviewOpen && snapshot && shot ? (
        <BatchTimeEditPanel
          key={`${editorProjectStore.getProjectInstanceId()}:${shot.id}`}
          project={snapshot.project}
          shot={shot}
          suspended={playbackActive || !panelVisible || !ui.expanded}
          onClose={() => {
            setBatchTimeOpen(false);
            batchTimeButton.current?.focus();
          }}
        />
      ) : null}
      {ui.expanded ? (
        hasShot ? (
          <div
            aria-label="时间标尺和时间轴轨道"
            className="timeline-ruler-scroll"
            data-timeline-scroll-owner="timeline-ui-store"
            ref={scrollRef}
            onScroll={handleScroll}
            data-pixels-per-ms={pixelsPerMs}
            data-testid="timeline-ruler-scroll"
          >
            <div
              className="timeline-ruler-track"
              ref={trackRef}
              style={{
                width: `${trackWidth + laneLabelWidth}px`,
              }}
              data-duration={durationMs}
              data-testid="timeline-ruler-track"
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerEnd}
              onPointerCancel={handlePointerEnd}
              onLostPointerCapture={handlePointerEnd}
            >
              <div
                aria-label="时间标尺"
                className="timeline-ruler"
                data-testid="timeline-ruler"
                data-timeline-layer="ruler"
              >
                <span
                  aria-hidden="true"
                  className="timeline-ruler-label-spacer"
                />
                {desktop && <span className="timeline-playhead-handle" aria-hidden="true" style={{ left: laneLabelWidth + playheadPx }} />}
                {ticks.map((tick) => (
                  <div
                    key={tick.timeMs}
                    className="timeline-tick"
                    data-testid="timeline-tick"
                    style={{
                      left: `${laneLabelWidth + tick.px}px`,
                    }}
                  >
                    <span className="timeline-tick-label">{tick.label}</span>
                  </div>
                ))}
              </div>
              <div
                aria-label="时间轴轨道"
                className="timeline-track-stack"
                data-testid="timeline-track-stack"
                data-timeline-layer="track-stack"
                role="group"
              >
                <div className="timeline-lanes" data-testid="timeline-lanes" inert={playbackActive || undefined}>
                  {(shot?.camera?.mode === 'manual' || shot?.camera?.mode === 'hybrid') && snapshot ? (
                    <ShotCameraLane key={shot.id} shot={shot} snapshot={snapshot} currentTimeMs={ui.currentTimeMs}
                      pixelsPerMs={pixelsPerMs} trackWidth={trackWidth} disabled={Boolean(productPreviewOpen)} />
                  ) : null}
                  {desktop && shot && snapshot ? <TimelineLayerTracks
                    key={String(projectInstance) + ":" + shot.id} shot={shot} snapshot={snapshot}
                    selectedLayerId={selectedLayerId} currentTimeMs={ui.currentTimeMs} pixelsPerMs={pixelsPerMs} trackWidth={trackWidth}
                    disabled={productPreviewOpen || playbackActive || !panelVisible || !ui.expanded} activeTracks={<>{mainTracks}{motionTracks}</>}
                    openInspector={onOpenInspector} openCurve={onOpenCurve} /> : mainTracks}
                  <div
                    className="timeline-media-lanes"
                    onPointerDown={mediaPointerDown}
                    onPointerMove={mediaPointerMove}
                    onPointerUp={mediaPointerEnd}
                    onPointerCancel={mediaPointerEnd}
                  >
                  {!desktop && motionTracks}
                  <div
                    className="timeline-lane timeline-subtitle-lane"
                    data-testid="timeline-subtitle-track"
                    data-track-kind="subtitle"
                  >
                    <span
                      className="timeline-lane-label"
                      data-track-label="subtitle"
                    >
                      <MessageSquareText
                        aria-hidden="true"
                        className="timeline-lane-icon"
                        focusable="false"
                        size={16}
                      />
                      <span className="timeline-lane-label-text">字幕</span>
                    </span>
                    <div
                      className={`timeline-lane-content${
                        pendingDrag ? ' pending-drop-surface' : ''
                      }`}
                      data-pending-drop-surface="subtitle"
                      data-pending-drop-target={
                        pendingDrag ? pendingDrag.dropState : undefined
                      }
                      ref={subtitleLaneContentRef}
                      style={{ width: `${trackWidth}px` }}
                    >
                      <div
                        className="dialogue-track"
                        data-testid="dialogue-track"
                      >
                        {shot?.dialogues.map((dialogue) => (
                          <DialogueClip
                            characterName={dialogueSpeakerName(
                              dialogue,
                              characters,
                            )}
                            dialogue={dialogue}
                            durationMs={durationMs}
                            key={dialogue.id}
                            pixelsPerMs={pixelsPerMs}
                            projectRoot={snapshot?.projectRoot ?? ''}
                            selected={
                              dialogue.id === selectedDialogueId ||
                              selectedDialogueIds.includes(dialogue.id)
                            }
                            shotId={shot.id}
                            suspended={clipGesturesSuspended}
                          />
                          ))}
                        {pendingDrag &&
                        pendingDrag.mappedStartMs !== null ? (
                          <div
                            aria-hidden="true"
                            className="pending-dialogue-drop-marker"
                            data-testid="pending-dialogue-drop-marker"
                            style={{
                              left: `${timeToPx(
                                pendingDrag.mappedStartMs,
                                pixelsPerMs,
                              )}px`,
                            }}
                          />
                        ) : null}
                        {pendingDrag?.dropState === 'valid' &&
                        pendingDrag.previewStartMs !== null &&
                        pendingDrag.previewEndMs !== null ? (
                          <div
                            aria-hidden="true"
                            className="pending-dialogue-drop-preview"
                            data-end-ms={pendingDrag.previewEndMs}
                            data-start-ms={pendingDrag.previewStartMs}
                            data-testid="pending-dialogue-drop-preview"
                            style={{
                              left: `${timeToPx(
                                pendingDrag.previewStartMs,
                                pixelsPerMs,
                              )}px`,
                              width: `${Math.max(
                                10,
                                timeToPx(
                                  pendingDrag.previewEndMs -
                                    pendingDrag.previewStartMs,
                                  pixelsPerMs,
                                ),
                              )}px`,
                            }}
                          />
                        ) : null}
                      </div>
                    </div>
                  </div>
                  <div
                    className={`timeline-lane timeline-audio-lane ${
                      audioClips.length === 0 ? 'is-empty' : 'has-clips'
                    }`}
                    data-audio-state={
                      audioClips.length === 0 ? 'empty' : 'populated'
                    }
                    data-testid="timeline-audio-track"
                    data-track-kind="audio"
                  >
                    <span
                      className="timeline-lane-label"
                      data-track-label="audio"
                    >
                      <Volume2
                        aria-hidden="true"
                        className="timeline-lane-icon"
                        focusable="false"
                        size={16}
                      />
                      <span className="timeline-lane-label-text">对白</span>
                    </span>
                    <div
                      className="timeline-lane-content"
                      data-pending-drop-target={
                        pendingDrag ? 'not-allowed' : undefined
                      }
                      style={{ width: `${trackWidth}px` }}
                    >
                      {audioClips.map((clip) => {
                        const dialogue =
                          shot?.dialogues.find(
                            (candidate) => candidate.audioClipId === clip.id,
                          ) ?? null;
                        const asset = snapshot?.project.assets.find(
                          (candidate) => candidate.id === clip.assetId,
                        );
                        const legalRange =
                          dialogue &&
                          asset?.kind === 'audio' &&
                          asset.durationMs !== undefined
                            ? getBoundAudioEndRange({
                                shotDurationMs: durationMs,
                                dialogueEndMs: dialogue.endMs,
                                clipStartMs: clip.startMs,
                                clipOffsetMs: clip.offsetMs,
                                sourceDurationMs: asset.durationMs,
                              })
                            : null;
                        return (
                          <AudioClip
                            clip={clip}
                            dialogue={dialogue}
                            displayName={audioClipName(clip.assetId, clip.name)}
                            key={clip.id}
                            maximumEndMs={legalRange?.maximumEndMs ?? null}
                            pixelsPerMs={pixelsPerMs}
                            projectRoot={snapshot?.projectRoot ?? ''}
                            selected={
                              Boolean(dialogue) &&
                              (dialogue!.id === selectedDialogueId ||
                                selectedDialogueIds.includes(dialogue!.id))
                            }
                            shotId={shot!.id}
                            waveform={waveformFor(clip)}
                            suspended={clipGesturesSuspended}
                          />
                        );
                      })}
                      {audioClips.length === 0 ? (
                        <span
                          className="timeline-audio-empty"
                          data-testid="timeline-audio-empty"
                        >
                          暂无音频片段
                        </span>
                      ) : null}
                    </div>
                  </div>
                  {shot && snapshot ? (['sfx', 'bgm'] as const).map(role => (
                    <StandaloneAudioLane key={`${editorProjectStore.getProjectInstanceId()}:${shot.id}:${role}`} role={role} project={snapshot.project} shotId={shot.id}
                      trackWidth={trackWidth} pixelsPerMs={pixelsPerMs} selectedClipId={selectedAudioClipId} waveformFor={waveformFor}
                      suspended={clipGesturesSuspended} />
                  )) : null}
                  </div>
                </div>
              </div>
              <div
                className="timeline-playhead"
                data-testid="timeline-playhead"
                style={{
                  left: `${laneLabelWidth + playheadPx}px`,
                }}
                data-current-time={ui.currentTimeMs}
              >
                {!desktop && <span className="timeline-playhead-handle" />}
              </div>
            </div>
          </div>
        ) : (
          <div className="timeline-empty" data-testid="timeline-empty">
            新建镜头后，这里会显示时间轴。
          </div>
        )
      ) : null}
    </section>
  );
}
