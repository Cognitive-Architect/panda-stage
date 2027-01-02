import { FootContactReference } from './FootContactReference';
import { LayerContactControls } from './LayerContactControls';
import { FootContactControls, type RequestFootContactPick } from './FootContactControls';
import { formatFootSupportLabel, summarizeFootSupportTimeline } from '../../../domain/services/FootContactAlignment';
import { CreativeIntentEditor, type CreativeIntentTarget } from './CreativeIntentEditor';
import { TimelineLayerTracks } from './TimelineLayerTracks';
import { TimelineGraphEditor } from './TimelineGraphEditor';
import { MouthPoseLane } from './MouthPoseLane';
import { CharacterMotionLane } from './CharacterMotionLane';
import { LayerMotionLane } from './LayerMotionLane';
import { ShotCameraLane } from './ShotCameraLane';
import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
  type DragEvent,
} from 'react';
import {
  ChevronFirst,
  ChevronLast,
  ChevronsDownUp,
  ChevronsUpDown,
  CircleAlert,
  CircleDashed,
  Clock3,
  Frame,
  Hash,
  LoaderCircle,
  Magnet,
  MessageSquareText,
  Pause,
  Play,
  Repeat,
  Search,
  SkipBack,
  SlidersHorizontal,
  Space,
  Spline,
  StepBack,
  StepForward,
  Volume2,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { discretePropertyKeyId, frameIndexForTimeMs, frameTimeMs, getBoundAudioEndRange, type AudioClip as ProjectAudioClip, type DialogueTextMatch, type Project } from '../../../domain';
import { effectDrivers } from '../../../domain/services/EffectCueService';
import { dropTrial, hasCurrentTrialDrag, hasTrialDrag, isSoundTrial, subscribeTrialInvalidation, timelineTrialTime, type TrialDestination } from '../assets/arsenalDrag';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import {
  anchoredTimelineScroll,
  clampZoom,
  collectNavigableKeyTimes,
  computePixelsPerMs,
  formatTimelineReadout,
  formatTimecode,
  generateRulerTicks,
  MAX_TIMELINE_ZOOM,
  MIN_TIMELINE_ZOOM,
  pxToTime,
  resolveAdjacentKeyTime,
  timeToPx,
} from './timeGeometry';
import {
  clampTimelineLabelWidth,
  isFlaGraphicInternalTimelineInteractive,
  timelineUiStore,
  rememberTimelineLayerGroup, recallTimelineLayerGroup,
  useTimelineCurrentTime,
  useTimelineSnapGuideTime,
  type TimelineTrackFilter,
} from './timelineUiStore';
import {
  collectShotSnapCandidates,
  snapTimeWithFrameGrid,
} from './timelineSnapping';
import { buildTimelineTrackProjection, type TimelineCharacterScope } from './timelineTrackModel';
import {
  collectTimelinePropertyKeyRefs,
  normalizeSelectionRect,
  partitionSelectedPropertyKeysByVisibility,
  rectsIntersect,
  type SelectionRect,
} from './dopeSheetSelection';
import {
  commitDiscreteKeyDelete,
  commitDuplicateDiscreteKeys,
  commitPasteDiscreteKeys,
  copySelectedDiscreteKeys,
  getPartAttachmentClipboard,
  setPartAttachmentClipboard,
  subscribeDopeSheetClipboard,
} from './dopeSheetEditing';
import {
  attachmentTimeRef,
  collectPartAttachmentClipboard,
  commitPartAttachmentDelete,
  commitPartAttachmentPaste,
  type PartAttachmentTimeRef,
} from './timelinePartAttachmentEditing';
import {
  timelineTimeSelectionKey,
  type TimelineTimeSelectionRef,
} from '../../stores/selectionStore';
import { resolveTimelineFrameTime } from '../../../domain';
import { DialogueClip } from './DialogueClip';
import { placeDialogueSublanes } from './dialogueSublanes';
import { AudioClip } from './AudioClip';
import { dialogueSelectionStore } from '../../stores/dialogueSelectionStore';
import { usePendingDialoguePlacement } from './PendingDialoguePlacement';
import { dialogueSpeakerName } from '../dialogue/dialogueSpeaker';
import { DialogueFindReplace } from '../dialogue/DialogueFindReplace';
import { audioClipSelectionStore } from '../../stores/audioClipSelectionStore';
import { StandaloneAudioLane } from './StandaloneAudioLane';
import { StandaloneAudioControls } from './StandaloneAudioControls';
import { FlaGraphicInternalTimelineWorkspace } from './FlaGraphicInternalTimelineWorkspace';
import { projectWaveformViewport } from './audioWaveformGeometry';
import { TimelineAudioWaveform } from './TimelineAudioWaveform';
import { useTimelineAudio } from './useTimelineAudio';
import { NumericField } from '../../ui/NumericField';
import { isImeComposingEvent, isMenuOrModalKeyboardTarget } from '../../ui/keyboard';
import { hasAnimationCurveTracks } from './AnimationCurvePanel';
import { BatchTimeEditPanel } from './BatchTimeEditPanel';
import { TimelineSpacerBar } from './TimelineSpacerBar';
import { mirrorDialogueOnlySelection, timelineTimeHits, useTimelineGroupDrag } from './useTimelineGroupDrag';


function desktopLabelWidth(width: number): number {
  return Math.min(206, Math.max(76, Math.floor(width * 0.32)));
}

export interface TimelineDockProps {
  productPreviewOpen?: boolean;
  onOpenCurve?(): void;
  onPickFootContact?: RequestFootContactPick;
  onCancelFootContactPick?: () => void;
  onOpenInspector?(): void;
  playbackStatus?: 'idle' | 'preparing' | 'playing';
  playbackWarning?: string | null;
  onPlaybackToggle?(): void;
  onPlaybackStep?(direction: -1 | 1): void;
  playbackAvailable?: boolean;
  panelVisible?: boolean;
  auditionStopRef?: RefObject<(() => void) | null>;
  onPreviewCreativeIntent?: (project: Project, startMs: number) => void;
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
function TimelineTimecodeOutput({
  durationMs,
  timeDisplayMode,
}: {
  durationMs: number;
  timeDisplayMode: import('./timeGeometry').TimelineTimeDisplayMode;
}): React.JSX.Element {
  const currentTimeMs = useTimelineCurrentTime();
  return (
    <output
      className="timeline-timecode"
      data-testid="timeline-timecode"
      data-current-time={currentTimeMs}
      data-duration={durationMs}
      data-display-mode={timeDisplayMode}
    >
      <Clock3 aria-hidden="true" focusable="false" size={14} />
      <span>
        {formatTimelineReadout(currentTimeMs, timeDisplayMode)} /{' '}
        {formatTimelineReadout(durationMs, timeDisplayMode)}
      </span>
    </output>
  );
}

function TimelineKeyNavigation({ keyTimes, durationMs, disabled }: {
  keyTimes: readonly number[];
  durationMs: number;
  disabled: boolean;
}): React.JSX.Element {
  const currentTimeMs = useTimelineCurrentTime();
  const prevKeyTime = resolveAdjacentKeyTime(currentTimeMs, -1, keyTimes);
  const nextKeyTime = resolveAdjacentKeyTime(currentTimeMs, 1, keyTimes);
  return (
    <>
      <button
        type="button"
        data-testid="timeline-prev-key"
        aria-label="上一关键帧"
        title="上一关键帧"
        disabled={disabled || prevKeyTime === null}
        onClick={() => {
          if (prevKeyTime !== null) timelineUiStore.seek(prevKeyTime, durationMs);
        }}
      >
        <ChevronFirst aria-hidden="true" size={15} />
      </button>
      <button
        type="button"
        data-testid="timeline-next-key"
        aria-label="下一关键帧"
        title="下一关键帧"
        disabled={disabled || nextKeyTime === null}
        onClick={() => {
          if (nextKeyTime !== null) timelineUiStore.seek(nextKeyTime, durationMs);
        }}
      >
        <ChevronLast aria-hidden="true" size={15} />
      </button>
    </>
  );
}

function TimelinePlayheadHandle({
  laneLabelWidth,
  pixelsPerMs,
}: {
  laneLabelWidth: number;
  pixelsPerMs: number;
}): React.JSX.Element {
  const handleRef = useRef<HTMLSpanElement>(null);
  const initialX = laneLabelWidth + timeToPx(timelineUiStore.getCursorTime(), pixelsPerMs);
  useLayoutEffect(() => {
    const sync = () => {
      const el = handleRef.current;
      if (!el) return;
      const x = laneLabelWidth + timeToPx(timelineUiStore.getCursorTime(), pixelsPerMs);
      el.style.transform = `translateX(${x}px) translateX(-50%)`;
    };
    sync();
    return timelineUiStore.subscribeCursor(sync);
  }, [laneLabelWidth, pixelsPerMs]);
  return (
    <span
      ref={handleRef}
      className="timeline-playhead-handle"
      aria-hidden="true"
      style={{ left: 0, transform: `translateX(${initialX}px) translateX(-50%)` }}
    />
  );
}

function TimelinePlayheadLine({
  laneLabelWidth,
  pixelsPerMs,
}: {
  laneLabelWidth: number;
  pixelsPerMs: number;
}): React.JSX.Element {
  const lineRef = useRef<HTMLDivElement>(null);
  const initialTime = timelineUiStore.getCursorTime();
  const initialX = laneLabelWidth + timeToPx(initialTime, pixelsPerMs);
  useLayoutEffect(() => {
    const sync = () => {
      const el = lineRef.current;
      if (!el) return;
      const timeMs = timelineUiStore.getCursorTime();
      const x = laneLabelWidth + timeToPx(timeMs, pixelsPerMs);
      el.style.transform = `translateX(${x}px)`;
      el.dataset.currentTime = String(timeMs);
    };
    sync();
    return timelineUiStore.subscribeCursor(sync);
  }, [laneLabelWidth, pixelsPerMs]);
  return (
    <div
      ref={lineRef}
      className="timeline-playhead"
      data-testid="timeline-playhead"
      style={{
        left: 0,
        transform: `translateX(${initialX}px)`,
      }}
      data-current-time={initialTime}
    />
  );
}

function TimelineSnapGuide({
  laneLabelWidth,
  pixelsPerMs,
}: {
  laneLabelWidth: number;
  pixelsPerMs: number;
}): React.JSX.Element | null {
  const snapGuideTimeMs = useTimelineSnapGuideTime();
  if (snapGuideTimeMs === null) return null;
  return (
    <div
      aria-hidden="true"
      className="timeline-snap-guide"
      data-testid="timeline-snap-guide"
      data-snap-time-ms={snapGuideTimeMs}
      style={{
        left: `${laneLabelWidth + timeToPx(snapGuideTimeMs, pixelsPerMs)}px`,
      }}
    />
  );
}

export function TimelineDock({
  productPreviewOpen = false,
  onOpenCurve,
  onPickFootContact,
  onCancelFootContactPick,
  onOpenInspector,
  playbackStatus = 'idle',
  playbackWarning,
  onPlaybackToggle,
  onPlaybackStep,
  playbackAvailable = true,
  panelVisible = true,
  auditionStopRef,
  onPreviewCreativeIntent,
}: TimelineDockProps): React.JSX.Element {
  const currentShotId = useSyncExternalStore(
    shotStore.subscribe,
    shotStore.getCurrentShotId,
  );
  const snapshot = useSyncExternalStore(
    editorProjectStore.subscribePresentation,
    editorProjectStore.getEditingSnapshot,
  );
  const selectedLayerId = useSyncExternalStore(
    selectionStore.subscribe,
    selectionStore.getSelectedLayerId,
  );
  const batchLayerIds = useSyncExternalStore(
    selectionStore.subscribe,
    selectionStore.getBatchLayerIds,
  );
  const playbackActive = playbackStatus !== 'idle';
  const ui = useSyncExternalStore(
    playbackActive ? timelineUiStore.subscribeSettings : timelineUiStore.subscribeCommittedUi,
    timelineUiStore.getCommittedSnapshot,
  );
  const rememberedGroup = useSyncExternalStore(selectionStore.subscribe, selectionStore.getRememberedLayerGroup);
  const instanceScope = useSyncExternalStore(selectionStore.subscribe, selectionStore.getCharacterInstanceEditScope);
  const instanceSelection = useSyncExternalStore(selectionStore.subscribe, selectionStore.getCharacterInstanceSelection);
  const formalTimeSelection = useSyncExternalStore(selectionStore.subscribe, selectionStore.getSelectedTimeItems);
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
  const clipGesturesSuspended = productPreviewOpen || playbackActive || !panelVisible || !ui.expanded;
  const playbackLabel = playbackStatus === 'preparing' ? '取消播放' : playbackStatus === 'playing' ? '暂停' : '播放';
  const PlaybackIcon = playbackStatus === 'preparing' ? LoaderCircle : playbackStatus === 'playing' ? Pause : Play;
  const projectInstance = editorProjectStore.getProjectInstanceId();
  const intentEditorSerial = useRef(0);
  const [contactTarget, setContactTarget] = useState<{ instance: typeof projectInstance; shotId: string; layerId: string } | null>(null);
  const [surfaceTarget, setSurfaceTarget] = useState<typeof contactTarget>(null);
  const surfaceLayer = shot?.layers.find(layer => layer.id === selectedLayerId && !layer.locked &&
    layer.source.kind !== 'control');
  const surfaceMatches = !!surfaceTarget && surfaceTarget.instance === projectInstance && surfaceTarget.shotId === shot?.id
    && surfaceTarget.layerId === surfaceLayer?.id;
  const canMarkContact = !!shot?.layers.some(layer => layer.id === selectedLayerId && layer.source.kind === 'character' && !layer.locked);
  const contactMatches = !!contactTarget && contactTarget.instance === projectInstance && contactTarget.shotId === shot?.id
    && contactTarget.layerId === selectedLayerId && canMarkContact;
  const contactOpen = contactMatches && !clipGesturesSuspended;
  useLayoutEffect(() => {
    if (!contactOpen && !(surfaceMatches && !clipGesturesSuspended)) onCancelFootContactPick?.();
  }, [contactOpen, surfaceMatches, clipGesturesSuspended, onCancelFootContactPick]);
  const [intentEditor, setIntentEditor] = useState<{
    instance: number | null; shotId: string; target: CreativeIntentTarget; startMs: number; serial: number;
  } | null>(null);
  const openIntentEditor = (target: CreativeIntentTarget) => {
    if (!shot || clipGesturesSuspended) return;
    setIntentEditor({ instance: projectInstance, shotId: shot.id, target, startMs: timelineUiStore.getCurrentTime(), serial: ++intentEditorSerial.current });
  };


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
    lastClientX: number;
    element: HTMLDivElement;
    stopAudition?: () => void;
  } | null>(null);
  const mediaGestureRef = useRef<{ pointerId: number; x: number; y: number; axis: 'pending' | 'horizontal' | 'vertical' } | null>(null);
  const [viewportWidth, setViewportWidth] = useState(0);
  const viewportWidthRef = useRef(0);
  const verticalScroll = useRef(0);
  const scopedScroll = useRef<{ outerKey: string; left: number; top: number; view: typeof ui.viewMode } | null>(null);
  const labelResizeRef = useRef<{
    pointerId: number;
    element: HTMLDivElement;
    startClientX: number;
    startWidth: number;
  } | null>(null);
  const loopDragRef = useRef<{
    pointerId: number;
    element: HTMLDivElement;
    edge: 'start' | 'end';
  } | null>(null);
  const trackStackRef = useRef<HTMLDivElement>(null);
  const marqueeRef = useRef<{
    pointerId: number;
    element: HTMLDivElement;
    startClientX: number;
    startClientY: number;
    additive: boolean;
    moved: boolean;
  } | null>(null);
  const marqueeClick = useRef(false);
  const [marqueeRect, setMarqueeRect] = useState<SelectionRect | null>(null);
  const laneLabelWidth = ui.laneLabelWidthPx !== null
    ? clampTimelineLabelWidth(ui.laneLabelWidthPx, viewportWidth || 650)
    : desktopLabelWidth(viewportWidth || 650);
  const contentWidth = Math.max(0, viewportWidth - laneLabelWidth);
  const outerTrackScopeKey = `${projectInstance ?? 'none'}:${currentShotId ?? 'none'}`;
  const timelineCharacterScope = useMemo<TimelineCharacterScope | undefined>(() =>
    !clipGesturesSuspended && instanceScope?.shotId === currentShotId && instanceScope.projectInstanceId === projectInstance
      ? { layerId: instanceScope.layerId, selection: instanceSelection }
      : undefined, [clipGesturesSuspended, currentShotId, instanceScope, instanceSelection, projectInstance]);
  // Retain scoped/outer view identity while temporarily suspended by playback or the host.
  const trackScopeKey = instanceScope?.layerId
    ? `${outerTrackScopeKey}:character:${instanceScope.layerId}` : outerTrackScopeKey;
  const expandedTrackIds = ui.expandedTracksByScope[trackScopeKey] ?? [];
  // The ruler and current-key markers move during scrubbing, but the tracks
  // and their authored key/clip snap points stay put until the shot changes.
  const trackProjection = useMemo(() =>
    shot && snapshot
      ? buildTimelineTrackProjection({
          project: snapshot.project,
          shot,
          selectedLayerId,
          batchLayerIds,
          filter: timelineCharacterScope ? 'all' : ui.trackFilter,
          searchQuery: timelineCharacterScope ? '' : ui.trackSearchQuery,
          characterScope: timelineCharacterScope,
        })
      : null, [shot, snapshot, selectedLayerId, batchLayerIds, timelineCharacterScope, ui.trackFilter, ui.trackSearchQuery]);
  const rulerSnapCandidates = useMemo(() => shot ? collectShotSnapCandidates({
    shot,
    playheadMs: 0,
    includePlayhead: false,
    includeTicks: false,
  }) : [], [shot]);
  useLayoutEffect(() => {
    const viewport = scrollRef.current;
    if (instanceScope && !scopedScroll.current) {
      const liveUi = timelineUiStore.getSnapshot();
      scopedScroll.current = {
        outerKey: outerTrackScopeKey, left: liveUi.scrollPx, top: verticalScroll.current, view: liveUi.viewMode,
      };
      if (viewport) viewport.scrollTop = 0;
      verticalScroll.current = 0;
    } else if (!instanceScope && scopedScroll.current) {
      const saved = scopedScroll.current;
      scopedScroll.current = null;
      if (saved.outerKey === outerTrackScopeKey) {
        timelineUiStore.setScrollPx(saved.left);
        timelineUiStore.setViewMode(saved.view);
        verticalScroll.current = saved.top;
        if (viewport) viewport.scrollTop = saved.top;
      }
    }
  }, [instanceScope, outerTrackScopeKey]);

  useLayoutEffect(() => {
    if (!timelineCharacterScope || !trackProjection) return;
    const now = timelineUiStore.getSnapshot().expandedTracksByScope[trackScopeKey] ?? [];
    const owner = trackProjection.objects[0];
    if (!owner) return;
    const desired = [owner.layer.id, ...(instanceSelection ? owner.propertyGroups.map((group) => group.groupId) : [])];
    for (const id of desired) if (!now.includes(id)) timelineUiStore.setTrackExpanded(trackScopeKey, id, true);
  // Expansion is established when the scope/target changes, not while the user toggles a row.
  }, [trackScopeKey, instanceSelection, Boolean(timelineCharacterScope)]);

  const [motionToolbarHost, setMotionToolbarHost] = useState<HTMLDivElement | null>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [batchTimeOpen, setBatchTimeOpen] = useState(false);
  const [batchTimeSelection, setBatchTimeSelection] = useState<readonly TimelineTimeSelectionRef[]>();
  const [spacerOpen, setSpacerOpen] = useState(false);
  const [attachmentError, setAttachmentError] = useState('');
  useLayoutEffect(() => setAttachmentError(''), [projectInstance, currentShotId, panelVisible, ui.expanded, playbackActive, productPreviewOpen]);
  const visibleAttachmentRefs = (trackProjection?.objects ?? []).flatMap((model) =>
    expandedTrackIds.includes(model.layer.id)
      ? model.attachmentRows.flatMap(({ points }) => points.map(attachmentTimeRef))
      : []);
  const visibleAttachmentIds = new Set(visibleAttachmentRefs.map(timelineTimeSelectionKey));
  const selectedAttachmentRefs = formalTimeSelection.filter((item): item is PartAttachmentTimeRef =>
    item.kind === 'part-attachment' && visibleAttachmentIds.has(timelineTimeSelectionKey(item)));
  const attachmentClipboard = useSyncExternalStore(subscribeDopeSheetClipboard, getPartAttachmentClipboard);
  const [spacerRulerHost, setSpacerRulerHost] = useState<HTMLDivElement | null>(null);
  const { visiblePropertyRefs, timeKeyRefs } = useMemo(() => {
    const refs = collectTimelinePropertyKeyRefs(trackProjection?.objects ?? []);
    return { visiblePropertyRefs: refs, timeKeyRefs: new Map(refs.map(ref => [timelineTimeSelectionKey(ref), ref])) };
  }, [trackProjection]);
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
      if (width !== previous && previous) {
        const live = timelineUiStore.getSnapshot();
        const before = previous - desktopLabelWidth(previous);
        const after = width - desktopLabelWidth(width);
        timelineUiStore.setScrollPx(anchoredTimelineScroll(live.scrollPx, 0,
          computePixelsPerMs(before, durationMs, live.zoom), computePixelsPerMs(after, durationMs, live.zoom), durationMs, after));
      }
      viewportWidthRef.current = width;
      setViewportWidth(width);
      node.scrollTop = verticalScroll.current;
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [ui.expanded, hasShot, durationMs]);

  // The store owns horizontal scroll intent. Subscribe the mounted ruler so a
  // return-to-start request can reconcile DOM even when UI state is 0/0.
  useLayoutEffect(() => {
    return bindTimelineRulerScroll(scrollRef.current);
  }, [currentShotId, hasShot, ui.expanded]);

  const endRulerDrag = (interrupted: boolean): void => {
    const drag = rulerDragRef.current;
    if (drag) {
      rulerDragRef.current = null;
      timelineUiStore.setScrubbing(false);
      if (interrupted) drag.stopAudition?.();
      if (drag.element.hasPointerCapture(drag.pointerId)) {
        drag.element.releasePointerCapture(drag.pointerId);
      }
    }
    const resize = labelResizeRef.current;
    if (resize) {
      labelResizeRef.current = null;
      if (resize.element.hasPointerCapture(resize.pointerId)) {
        resize.element.releasePointerCapture(resize.pointerId);
      }
    }
    const loopDrag = loopDragRef.current;
    if (loopDrag) {
      loopDragRef.current = null;
      if (loopDrag.element.hasPointerCapture(loopDrag.pointerId)) {
        loopDrag.element.releasePointerCapture(loopDrag.pointerId);
      }
    }
    const marquee = marqueeRef.current;
    if (marquee) {
      marqueeRef.current = null;
      if (marquee.element.hasPointerCapture(marquee.pointerId)) {
        marquee.element.releasePointerCapture(marquee.pointerId);
      }
      setMarqueeRect(null);
    }
    timelineUiStore.setSnapGuideTimeMs(null);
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
  const [arsenalDropTime, setArsenalDropTime] = useState<number | null>(null);
  useLayoutEffect(() => {
    const clear = () => setArsenalDropTime(null);
    clear();
    const unsubscribe = subscribeTrialInvalidation(clear);
    window.addEventListener('blur', clear);
    window.addEventListener('dragend', clear);
    return () => {
      unsubscribe();
      window.removeEventListener('blur', clear);
      window.removeEventListener('dragend', clear);
    };
  }, [projectInstance, snapshot, currentShotId, clipGesturesSuspended, ui.flaGraphicInternalContext]);
  const arsenalContext = snapshot && shot && projectInstance !== null && !clipGesturesSuspended &&
    !isFlaGraphicInternalTimelineInteractive(ui.flaGraphicInternalContext)
    ? { projectId: snapshot.project.id, projectInstanceId: projectInstance, projectRevision: snapshot.revision, shotId: shot.id } : null;
  function arsenalTarget(event: DragEvent<HTMLDivElement>): Extract<TrialDestination, {kind:'timeline'}> | null {
    if (!arsenalContext || !snapshot || !shot || !hasCurrentTrialDrag(event.dataTransfer, arsenalContext)) return null;
    if (event.target instanceof Element && event.target.closest('.timeline-lane-label, .timeline-ruler-label-spacer, .timeline-names-resizer, .timeline-loop-handle')) return null;
    const timeMs = timelineTrialTime({ clientX: event.clientX, trackLeft: event.currentTarget.getBoundingClientRect().left,
      visibleTrackLeft: scrollRef.current?.getBoundingClientRect().left, labelWidth: laneLabelWidth, pixelsPerMs, durationMs, fps: snapshot.project.fps });
    if (timeMs === null || !(event.target instanceof Element)) return null;
    const track = event.target.closest<HTMLElement>('[data-track-kind]')?.dataset.trackKind;
    const ruler = event.target.closest('[data-timeline-layer="ruler"]');
    const action = event.target.closest<HTMLElement>('[data-timeline-clip-kind="character-action"]')?.dataset.actionId;
    if (isSoundTrial()) {
      if (!ruler && track !== 'sfx' && !action) return null;
      const matches = effectDrivers(shot).filter(row => row.driver.kind !== 'audio' && (action ?
        row.driver.kind === 'event' && row.driver.id === action : Math.abs(row.timeMs - timeMs) * pixelsPerMs <= 7));
      if (action && !matches.length) return null;
      const only = matches.length === 1 ? matches[0] : undefined;
      return { kind: 'timeline', timeMs: only?.timeMs ?? timeMs, sound: matches.map(row => row.driver), label: only?.label };
    }
    if (track) return null;
    const layerId = event.target.closest<HTMLElement>('[data-layer-group]')?.dataset.layerGroup;
    const layer = shot.layers.find(item => item.id === layerId);
    if (layerId && (!layer || layer.locked)) return null;
    const actor = layer?.source.kind === 'character' || layer?.source.kind === 'animation';
    return { kind: 'timeline', timeMs, ...(actor && { layerId, label: layer.name + (action ? ' · 动作' : '') }) };
  }

  const groupDrag = useTimelineGroupDrag({
    snapshot, shot, instanceId: projectInstance, pixelsPerMs,
    disabled: clipGesturesSuspended || isFlaGraphicInternalTimelineInteractive(ui.flaGraphicInternalContext),
    scope: JSON.stringify([trackScopeKey, ui.trackFilter, ui.trackSearchQuery, ui.viewMode, expandedTrackIds,
      ui.trackFilter === 'selected' ? [selectedLayerId, batchLayerIds] : null]),
    keys: timeKeyRefs,
    openInspector: onOpenInspector,
  });

  const ticks = generateRulerTicks(
    durationMs,
    pixelsPerMs,
    Math.ceil(trackWidth / 86),
    ui.timeDisplayMode,
  );
  const focusLayerId = ui.focusedTrackLayerId ?? selectedLayerId;
  const navigableKeyTimes = useMemo(() => collectNavigableKeyTimes(shot, focusLayerId), [shot, focusLayerId]);
  useLayoutEffect(() => {
    const viewport = scrollRef.current;
    if (viewport?.clientWidth) syncTimelineRulerScroll(viewport, ui.scrollPx);
  }, [trackWidth, laneLabelWidth, ui.scrollPx]);

  const zoomTimeline = (requested: number, anchorPx = contentWidth / 2) => {
    const zoom = clampZoom(requested);
    const live = timelineUiStore.getSnapshot();
    if (zoom === live.zoom) return;
    const before = computePixelsPerMs(contentWidth, durationMs, live.zoom);
    const after = computePixelsPerMs(contentWidth, durationMs, zoom);
    timelineUiStore.setZoom(zoom, anchoredTimelineScroll(live.scrollPx, anchorPx, before, after, durationMs, contentWidth));
  };
  useLayoutEffect(() => {
    const viewport = scrollRef.current;
    if (!viewport || !hasShot) return;
    const wheel = (event: WheelEvent) => {
      if (productPreviewOpen) return;
      if ((event.ctrlKey || event.altKey) && event.deltaY) {
        event.preventDefault();
        const x = Math.min(contentWidth, Math.max(0, event.clientX - viewport.getBoundingClientRect().left - laneLabelWidth));
        const delta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaMode === 2 ? event.deltaY * viewport.clientHeight : event.deltaY;
        zoomTimeline(timelineUiStore.getSnapshot().zoom * Math.exp(-delta / 460), x);
        return;
      }
      if (event.shiftKey && event.deltaY) {
        event.preventDefault();
        const delta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
        const maxScroll = Math.max(0, viewport.scrollWidth - viewport.clientWidth);
        const nextScroll = Math.min(maxScroll, Math.max(0, viewport.scrollLeft + delta));
        viewport.scrollLeft = nextScroll;
        timelineUiStore.setScrollPx(nextScroll);
      }
    };
    viewport.addEventListener('wheel', wheel, { passive: false });
    return () => viewport.removeEventListener('wheel', wheel);
  }, [hasShot, ui.expanded, contentWidth, durationMs, laneLabelWidth, productPreviewOpen]);
  useLayoutEffect(() => {
    const viewport = scrollRef.current;
    if (!viewport || !panelVisible || !hasShot || !ui.expanded) return;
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
  }, [panelVisible, hasShot, ui.expanded, currentShotId]);

  // Selected sound effects stay in the bounded waveform window while
  // working on the middle pose even after the viewport scrolls.
  const middleSoundIds = new Set(batchTimeOpen ? batchTimeSelection?.flatMap(row =>
    row.kind === 'clip' && row.clipKind === 'sfx' ? [row.clipId] : []) : []);
  const waveformCandidates = panelVisible ? [...(shot?.audioClips.filter(clip => middleSoundIds.has(clip.id)) ?? []),
    ...(shot?.audioClips.filter(clip => !middleSoundIds.has(clip.id) && visibleMedia.has(clip.role) &&
      projectWaveformViewport(clip, pixelsPerMs, ui.scrollPx, viewportWidth, laneLabelWidth)) ?? [])] : [];
  const timelineAudio = useTimelineAudio(currentShotId, focusedAudio, panelVisible && ui.expanded && !productPreviewOpen, waveformCandidates);
  useLayoutEffect(() => {
    if (!scrubAudio || productPreviewOpen || playbackActive || !panelVisible || !ui.expanded || !batchTimeOpen) timelineAudio.stopCandidateAudition();
  }, [scrubAudio, productPreviewOpen, playbackActive, panelVisible, ui.expanded, batchTimeOpen, timelineAudio.stopCandidateAudition]);
  useLayoutEffect(() => {
    if (!auditionStopRef) return;
    const samples = timelineAudio.samples;
    const stop = () => { samples?.stop(); timelineAudio.stopCandidateAudition(); lastAudition.current = null; };
    auditionStopRef.current = stop;
    return () => { if (auditionStopRef.current === stop) auditionStopRef.current = null; stop(); };
  }, [auditionStopRef, timelineAudio.samples, timelineAudio.stopCandidateAudition]);

  const waveformFor = (clip: ProjectAudioClip): React.ReactNode => {
    const result = timelineAudio.waveform(clip);
    if (result?.status === 'ready') return <TimelineAudioWaveform clip={clip} samples={result.samples} pixelsPerMs={pixelsPerMs}
      scrollPx={ui.scrollPx} viewportWidth={viewportWidth} laneLabelWidth={laneLabelWidth} />;
    if (result?.status === 'capacity' || result?.status === 'source-capacity') {
      const reason = result.status === 'source-capacity' ? '音频超过 64 MiB，波形不可用' : '音频容量不足，波形暂不可用';
      return <span className="timeline-waveform-capacity" title={reason} aria-label={reason}>
        <CircleDashed size={12} aria-hidden="true" />
      </span>;
    }
    return result?.status === 'unavailable' ? <span className="timeline-waveform-unavailable" title="波形不可用" aria-label="波形不可用">
      <CircleAlert size={12} aria-hidden="true" />
    </span> : null;
  };

  useLayoutEffect(() => {
    const element = subtitleLaneContentRef.current;
    if (!ui.expanded || productPreviewOpen || !hasShot || !element) {
      registerDropTarget(null);
      return;
    }
    registerDropTarget({ element, durationMs, pixelsPerMs });
    return () => registerDropTarget(null);
  }, [durationMs, hasShot, pixelsPerMs, productPreviewOpen, registerDropTarget, ui.expanded]);

  const seekFromClientX = (clientX: number, bypassAuxSnap = false): void => {
    const track = trackRef.current;
    if (!track || !hasShot) return;
    const rect = track.getBoundingClientRect();
    const rawTime = pxToTime(clientX - rect.left - laneLabelWidth, pixelsPerMs);
    let targetTime = rawTime;
    if (shot) {
      const snapResult = snapTimeWithFrameGrid({
        rawTimeMs: rawTime,
        durationMs,
        pixelsPerMs,
        snapEnabled: timelineUiStore.getSnapshot().snapEnabled,
        bypassAuxiliarySnap: bypassAuxSnap,
        alignToFrameGrid: true,
        candidates: rulerSnapCandidates,
      });
      targetTime = snapResult.timeMs;
      timelineUiStore.setSnapGuideTimeMs(snapResult.guideTimeMs);
    }
    timelineUiStore.seek(targetTime, durationMs);
    const position = timelineUiStore.getSnapshot().currentTimeMs;
    if (!scrubAudio || productPreviewOpen || playbackActive || position === lastAudition.current) return;
    lastAudition.current = position;
    if (rulerDragRef.current) rulerDragRef.current.stopAudition = timelineAudio.stopScrubAudition;
    timelineAudio.auditionScrub(position, durationMs);
  };

  const handleRulerPointerDown = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (!hasShot || !event.isPrimary || event.button !== 0 || rulerDragRef.current || productPreviewOpen) return;
    if (event.target instanceof Element && event.target.closest('.timeline-lane-label, .timeline-ruler-label-spacer, .timeline-names-resizer, .timeline-loop-handle')) return;
    lastAudition.current = null;
    event.currentTarget.setPointerCapture(event.pointerId);
    rulerDragRef.current = { pointerId: event.pointerId, element: event.currentTarget, lastClientX: event.clientX };
    seekFromClientX(event.clientX, event.altKey);
  };

  const handleRulerPointerMove = (event: React.PointerEvent<HTMLDivElement>): void => {
    const drag = rulerDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId || drag.lastClientX === event.clientX) return;
    drag.lastClientX = event.clientX;
    timelineUiStore.setScrubbing(true);
    seekFromClientX(event.clientX, event.altKey);
  };

  const handleRulerPointerEnd = (event: React.PointerEvent<HTMLDivElement>): void => {
    const drag = rulerDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    // The last pointermove can be coalesced before release. Cancel/lost
    // capture coordinates do not describe a requested seek.
    if (event.type === 'pointerup' && event.clientX !== drag.lastClientX) {
      seekFromClientX(event.clientX, event.altKey);
    }
    endRulerDrag(event.type !== 'pointerup');
  };

  const handleNamesResizerPointerDown = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (!event.isPrimary || event.button !== 0) return;
    event.stopPropagation();
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    labelResizeRef.current = {
      pointerId: event.pointerId,
      element: event.currentTarget,
      startClientX: event.clientX,
      startWidth: laneLabelWidth,
    };
  };

  const handleNamesResizerPointerMove = (event: React.PointerEvent<HTMLDivElement>): void => {
    const resize = labelResizeRef.current;
    if (!resize || resize.pointerId !== event.pointerId) return;
    event.stopPropagation();
    const nextWidth = resize.startWidth + (event.clientX - resize.startClientX);
    timelineUiStore.setLaneLabelWidthPx(nextWidth, viewportWidth || 650);
  };

  const handleNamesResizerPointerEnd = (event: React.PointerEvent<HTMLDivElement>): void => {
    const resize = labelResizeRef.current;
    if (!resize || resize.pointerId !== event.pointerId) return;
    event.stopPropagation();
    labelResizeRef.current = null;
    if (resize.element.hasPointerCapture(resize.pointerId)) {
      resize.element.releasePointerCapture(resize.pointerId);
    }
  };

  const handleLoopEdgePointerDown = (
    edge: 'start' | 'end',
    event: React.PointerEvent<HTMLDivElement>,
  ): void => {
    if (!hasShot || !event.isPrimary || event.button !== 0 || productPreviewOpen) return;
    event.stopPropagation();
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    loopDragRef.current = { pointerId: event.pointerId, element: event.currentTarget, edge };
  };

  const handleLoopEdgePointerMove = (event: React.PointerEvent<HTMLDivElement>): void => {
    const drag = loopDragRef.current;
    const track = trackRef.current;
    if (!drag || drag.pointerId !== event.pointerId || !track || !hasShot) return;
    event.stopPropagation();
    const rect = track.getBoundingClientRect();
    const time = pxToTime(event.clientX - rect.left - laneLabelWidth, pixelsPerMs);
    if (drag.edge === 'start') timelineUiStore.setPlaybackLoopIn(time, durationMs);
    else timelineUiStore.setPlaybackLoopOut(time, durationMs);
  };

  const handleLoopEdgePointerEnd = (event: React.PointerEvent<HTMLDivElement>): void => {
    const drag = loopDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    event.stopPropagation();
    loopDragRef.current = null;
    if (drag.element.hasPointerCapture(drag.pointerId)) {
      drag.element.releasePointerCapture(drag.pointerId);
    }
  };

  const handleTrackEmptyClick = (event: React.MouseEvent<HTMLDivElement>): void => {
    if (playbackActive || productPreviewOpen) return;
    if (marqueeClick.current) {
      marqueeClick.current = false;
      return;
    }
    const target = event.target as Element | null;
    if (
      target?.closest(
        'button, input, select, [data-timeline-clip-id], .timeline-lane-label, .timeline-layer-key, .timeline-character-action, .dialogue-clip, .audio-clip, .standalone-audio-clip',
      )
    ) {
      return;
    }
    selectionStore.selectRootKeys([]);
    selectionStore.clearTimeSelection();
  };

  const handleTrackMarqueePointerDown = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (!hasShot || playbackActive || productPreviewOpen || !event.isPrimary || event.button !== 0) return;
    const target = event.target as Element | null;
    if (
      target?.closest(
        'button, input, select, [data-timeline-clip-id], .timeline-lane-label, .timeline-layer-key, .timeline-character-action, .dialogue-clip, .audio-clip, .standalone-audio-clip, .timeline-selection-bar, .timeline-conflict-bar',
      )
    ) {
      return;
    }
    event.currentTarget.setPointerCapture(event.pointerId);
    marqueeRef.current = {
      pointerId: event.pointerId,
      element: event.currentTarget,
      startClientX: event.clientX,
      startClientY: event.clientY,
      additive: event.ctrlKey || event.metaKey || event.shiftKey,
      moved: false,
    };
  };

  const handleTrackMarqueePointerMove = (event: React.PointerEvent<HTMLDivElement>): void => {
    const marquee = marqueeRef.current;
    const stack = trackStackRef.current;
    if (!marquee || marquee.pointerId !== event.pointerId || !stack) return;
    const dx = event.clientX - marquee.startClientX;
    const dy = event.clientY - marquee.startClientY;
    if (!marquee.moved && Math.max(Math.abs(dx), Math.abs(dy)) < 4) return;
    marquee.moved = true;
    const stackRect = stack.getBoundingClientRect();
    setMarqueeRect(
      normalizeSelectionRect(
        marquee.startClientX - stackRect.left,
        marquee.startClientY - stackRect.top,
        event.clientX - stackRect.left,
        event.clientY - stackRect.top,
      ),
    );
  };

  const handleTrackMarqueePointerEnd = (event: React.PointerEvent<HTMLDivElement>): void => {
    const marquee = marqueeRef.current;
    const stack = trackStackRef.current;
    if (!marquee || marquee.pointerId !== event.pointerId) return;
    marqueeRef.current = null;
    if (marquee.element.hasPointerCapture(marquee.pointerId)) {
      marquee.element.releasePointerCapture(marquee.pointerId);
    }
    const wasPointerUp = event.type === 'pointerup';
    setMarqueeRect(null);
    if (!wasPointerUp || !marquee.moved || !stack || !shot || !trackProjection) return;

    const screenBox = normalizeSelectionRect(
      marquee.startClientX,
      marquee.startClientY,
      event.clientX,
      event.clientY,
    );
    marqueeClick.current = true;
    const hits = timelineTimeHits(stack, timeKeyRefs).flatMap(({ element, refs }) => {
      const box = element.getBoundingClientRect();
      return rectsIntersect(screenBox, box) ? refs : [];
    });

    const previous = selectionStore.getSelectedTimeItems();
    if (marquee.additive) {
      selectionStore.addTimeItems(hits);
    } else {
      selectionStore.selectTimeItems(hits);
    }
    mirrorDialogueOnlySelection(shot, previous);
  };

  const runAttachmentCommand = (
    command: 'copy' | 'paste' | 'paste-to-part' | 'duplicate' | 'delete',
  ): void => {
    if (!snapshot || !shot || clipGesturesSuspended ||
        isFlaGraphicInternalTimelineInteractive(ui.flaGraphicInternalContext) || ui.viewMode !== 'dopesheet') return;
    setAttachmentError('');
    try {
      if (command === 'copy') {
        if (selectedAttachmentRefs.length > 0) {
          setPartAttachmentClipboard(collectPartAttachmentClipboard(shot, selectedAttachmentRefs));
        }
      } else if (command === 'delete') {
        commitPartAttachmentDelete(snapshot, projectInstance, shot, selectedAttachmentRefs);
      } else if (command === 'duplicate') {
        const clipboard = collectPartAttachmentClipboard(shot, selectedAttachmentRefs);
        const last = clipboard.events.at(-1);
        if (last) commitPartAttachmentPaste(snapshot, projectInstance, shot, clipboard,
          frameTimeMs(frameIndexForTimeMs(last.startMs) + 1), { duplicate: true });
      } else {
        const clipboard = getPartAttachmentClipboard();
        if (!clipboard) return;
        const scope = selectionStore.getCharacterInstanceEditScope();
        const partId = selectionStore.getSelectedCharacterPartId();
        const target = scope?.projectInstanceId === projectInstance && scope.shotId === shot.id && partId
          ? { layerId: scope.layerId, partId } : undefined;
        if (command === 'paste-to-part' && !target) throw new Error('请先进入角色实例并选择粘贴目标部件。');
        // Ordinary same-shot paste keeps authored targets. Cross-shot paste
        // requires a real selected Part in an explicit, current instance scope.
        const remap = command === 'paste-to-part' || clipboard.shotId !== shot.id ? target : undefined;
        const pasted = commitPartAttachmentPaste(snapshot, projectInstance, shot, clipboard, timelineUiStore.getCurrentTime(), { target: remap });
        for (const layerId of new Set(pasted.map((ref) => ref.layerId))) {
          timelineUiStore.setTrackExpanded(trackScopeKey, layerId, true);
        }
      }
    } catch (cause) {
      setAttachmentError(cause instanceof Error ? cause.message : '无法编辑部件换件点。');
    }
  };

  const handleTimelineKeyDown = (event: React.KeyboardEvent<HTMLElement>): void => {
    if (
      !panelVisible || !ui.expanded || !snapshot || !shot ||
      playbackActive || productPreviewOpen || ui.viewMode !== 'dopesheet' ||
      isFlaGraphicInternalTimelineInteractive(ui.flaGraphicInternalContext) ||
      event.defaultPrevented || isImeComposingEvent(event.nativeEvent) || isMenuOrModalKeyboardTarget(event.target)
    ) return;
    const target = event.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' ||
        target.isContentEditable)
    ) {
      return;
    }

    const mod = event.ctrlKey || event.metaKey;
    const allSelectedKeys = selectionStore.getSelectedPropertyKeys();
    const { visible: selectedKeys } = partitionSelectedPropertyKeysByVisibility(
      allSelectedKeys,
      new Set(visiblePropertyRefs.map(discretePropertyKeyId)),
    );
    const keyLower = event.key.toLowerCase();

    if (mod && keyLower === 'a' && trackProjection) {
      event.preventDefault();
      selectionStore.selectTimeItems(target?.closest('[data-track-content="part-attachment"]')
        ? visibleAttachmentRefs : [...timeKeyRefs.values()]);
      return;
    }

    if (mod && keyLower === 'v' && getPartAttachmentClipboard()) {
      event.preventDefault();
      runAttachmentCommand('paste');
      return;
    }
    const attachmentCommand = mod && keyLower === 'c' ? 'copy' :
      mod && keyLower === 'd' ? 'duplicate' :
        event.key === 'Delete' || event.key === 'Backspace' ? 'delete' : null;
    if (formalTimeSelection.some((item) => item.kind === 'part-attachment')) {
      if (event.key === 'Escape') {
        event.preventDefault();
        selectionStore.clearTimeSelection();
        return;
      }
      if (attachmentCommand) {
        event.preventDefault();
        if (formalTimeSelection.some((item) => item.kind !== 'part-attachment')) {
          setAttachmentError('复制或删除换件点时，请单独选择换件点。');
        } else runAttachmentCommand(attachmentCommand);
        return;
      }
    }

    if (mod && keyLower === 'c' && allSelectedKeys.length > 0) {
      event.preventDefault();
      if (selectedKeys.length === 0) return;
      try {
        copySelectedDiscreteKeys(snapshot.project, shot.id, selectedKeys);
      } catch {
        // Ignore non-copyable selection
      }
      return;
    }

    if (mod && keyLower === 'v') {
      event.preventDefault();
      try {
        const targetTime = resolveTimelineFrameTime(timelineUiStore.getCurrentTime(), shot.durationMs);
        commitPasteDiscreteKeys(snapshot, projectInstance, shot.id, targetTime);
      } catch {
        // Conflict/incompatibility handled locally
      }
      return;
    }

    if (mod && keyLower === 'd' && allSelectedKeys.length > 0) {
      event.preventDefault();
      if (selectedKeys.length === 0) return;
      try {
        commitDuplicateDiscreteKeys(snapshot, projectInstance, shot.id, selectedKeys);
      } catch {
        // Conflict handled locally
      }
      return;
    }

    if ((event.key === 'Delete' || event.key === 'Backspace') && allSelectedKeys.length > 0) {
      event.preventDefault();
      if (selectedKeys.length === 0) return;
      try {
        commitDiscreteKeyDelete(snapshot, projectInstance, shot.id, selectedKeys);
      } catch {
        // Zero-frame / lock protection handled locally
      }
      return;
    }

    if (event.key === 'Escape' && allSelectedKeys.length > 0) {
      event.preventDefault();
      selectionStore.clearTimeSelection();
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

  const characterMotionTrack = shot && snapshot ? (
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
    ) : null;
  const motionTracks = <>
    {characterMotionTrack}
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

  const subtitleSublanes = placeDialogueSublanes(shot?.dialogues ?? []);
  return (
    <section
      aria-label="镜头时间轴"
      className="timeline-dock"
      data-expanded={ui.expanded ? 'true' : 'false'}
      data-has-shot={hasShot ? 'true' : 'false'}
      data-lane-label-width={laneLabelWidth}
      data-waveform-leases={timelineAudio.leaseCount}
      data-presentation="desktop"
      data-testid="timeline-dock"
      tabIndex={-1}
      onKeyDown={handleTimelineKeyDown}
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
        <TimelineTimecodeOutput durationMs={durationMs} timeDisplayMode={ui.timeDisplayMode} />
        {(
          <button
            type="button"
            className="timeline-time-mode-toggle"
            data-testid="timeline-time-mode-toggle"
            aria-label={ui.timeDisplayMode === 'frames' ? '切换为时间码' : '切换为帧号'}
            title={ui.timeDisplayMode === 'frames' ? '切换为时间码' : '切换为帧号'}
            aria-pressed={ui.timeDisplayMode === 'frames'}
            disabled={!hasShot}
            onClick={() => timelineUiStore.toggleTimeDisplayMode()}
          >
            <Hash aria-hidden="true" size={14} />
          </button>
        )}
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
        {<>
          {onPlaybackToggle && <button type="button" aria-label={playbackLabel} title={playbackLabel} data-testid="timeline-play-pause"
            aria-pressed={playbackStatus === 'playing'} disabled={!hasShot || !playbackAvailable || productPreviewOpen}
            onClick={onPlaybackToggle}><PlaybackIcon aria-hidden="true" size={16} /></button>}
          <button type="button" aria-label="前一帧" title="前一帧" disabled={!hasShot || productPreviewOpen}
            onClick={() => onPlaybackStep ? onPlaybackStep(-1) : timelineUiStore.stepFrame(-1, durationMs)}><StepBack aria-hidden="true" size={16} /></button>
          <button type="button" aria-label="后一帧" title="后一帧" disabled={!hasShot || productPreviewOpen}
            onClick={() => onPlaybackStep ? onPlaybackStep(1) : timelineUiStore.stepFrame(1, durationMs)}><StepForward aria-hidden="true" size={16} /></button>
          <TimelineKeyNavigation keyTimes={navigableKeyTimes} durationMs={durationMs} disabled={!hasShot || productPreviewOpen} />
          <button
            type="button"
            className="timeline-loop-toggle"
            data-testid="timeline-loop-toggle"
            aria-label="循环播放区间"
            title={
              ui.playbackLoopRange
                ? `循环 ${formatTimelineReadout(ui.playbackLoopRange.startMs, ui.timeDisplayMode)} – ${formatTimelineReadout(ui.playbackLoopRange.endMs, ui.timeDisplayMode)}`
                : '切换循环播放'
            }
            aria-pressed={Boolean(ui.playbackLoopRange?.enabled)}
            disabled={!hasShot || productPreviewOpen}
            onClick={() => timelineUiStore.togglePlaybackLoop(durationMs)}
          >
            <Repeat aria-hidden="true" size={14} />
          </button>
          <button
            type="button"
            className="timeline-loop-bound"
            data-testid="timeline-loop-in"
            aria-label="设入点"
            title="以当前播放头设为循环入点"
            disabled={!hasShot || productPreviewOpen}
            onClick={() => timelineUiStore.setPlaybackLoopIn(timelineUiStore.getCurrentTime(), durationMs)}
          >
            入
          </button>
          <button
            type="button"
            className="timeline-loop-bound"
            data-testid="timeline-loop-out"
            aria-label="设出点"
            title="以当前播放头设为循环出点"
            disabled={!hasShot || productPreviewOpen}
            onClick={() => timelineUiStore.setPlaybackLoopOut(timelineUiStore.getCurrentTime(), durationMs)}
          >
            出
          </button>
          <button
            type="button"
            className="timeline-snap-toggle"
            data-testid="timeline-snap-toggle"
            aria-label="时间吸附"
            title="辅助吸附（拖动时按 Alt 临时解除）"
            aria-pressed={ui.snapEnabled}
            disabled={!hasShot || productPreviewOpen}
            onClick={() => timelineUiStore.toggleSnapEnabled()}
          >
            <Magnet aria-hidden="true" size={14} />
          </button>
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
            if (playbackActive) return;
            const stack = trackStackRef.current;
            const visible = new Set((stack ? timelineTimeHits(stack, timeKeyRefs) : [])
              .flatMap(({ refs }) => refs.map(timelineTimeSelectionKey)));
            const formal = selectionStore.getSelectedTimeItems();
            setBatchTimeSelection(formal.length
              ? formal.filter((item) => visible.has(timelineTimeSelectionKey(item))) : undefined);
            setBatchTimeOpen(!batchTimeOpen);
          }}
        >
          <SlidersHorizontal aria-hidden="true" focusable="false" size={16} />
          {(formalTimeSelection.length || selectedDialogueIds.length) > 1 ? (
            <span className="timeline-batch-time-count">
              {formalTimeSelection.length || selectedDialogueIds.length}
            </span>
          ) : null}
        </button>
        {(
          <button
            type="button"
            className={`timeline-batch-time-toggle ${spacerOpen ? 'is-active' : ''}`}
            data-testid="timeline-spacer-toggle"
            aria-label="插入留白"
            title="插入留白工具"
            aria-pressed={spacerOpen && !productPreviewOpen}
            disabled={!hasShot || productPreviewOpen || playbackActive}
            onClick={() => {
              if (!playbackActive) setSpacerOpen((open) => !open);
            }}
          >
            <Space aria-hidden="true" focusable="false" size={16} />
          </button>
        )}
        {hasCurveTracks && !productPreviewOpen && onOpenCurve ? (
          <button type="button" className="animation-curve-toggle" aria-label="属性曲线" title="属性曲线"
            onClick={onOpenCurve}>
            <Spline aria-hidden="true" focusable="false" size={16} />
          </button>
        ) : null}
        {hasShot && (
          <div className="timeline-view-switcher" role="group" aria-label="时间轴视图模式">
            <button
              type="button"
              className="timeline-filter-pill"
              data-testid="timeline-view-dopesheet"
              aria-pressed={ui.viewMode === 'dopesheet'}
              onClick={() => timelineUiStore.setViewMode('dopesheet')}
            >
              关键帧
            </button>
            <button
              type="button"
              className="timeline-filter-pill"
              data-testid="timeline-view-graph"
              aria-pressed={ui.viewMode === 'graph'}
              onClick={() => timelineUiStore.setViewMode('graph')}
            >
              曲线图
            </button>
          </div>
        )}
        <div
          className="character-motion-toolbar-host"
          data-testid="character-motion-toolbar-host"
          ref={setMotionToolbarHost}
          inert={playbackActive || undefined}
        />
        {playbackWarning && <span role="status" className="timeline-audio-notice">{playbackWarning}</span>}
        {!!shot?.audioClips.length && ui.expanded && !productPreviewOpen && !playbackActive ? (
          <button type="button" className="timeline-scrub-audio" aria-pressed={scrubAudio}
            title="拖动播放头时试听已就绪的附近声音"
            onClick={() => {
              timelineAudio.stopScrubAudition();
              setScrubAudio(!scrubAudio);
            }}>擦听</button>
        ) : null}
        {focusedAudio && ui.expanded && !productPreviewOpen && !playbackActive && timelineAudio.status === 'unavailable' &&
          <span role="status" className="timeline-audio-notice">这段音频无法解码</span>}
        {focusedAudio && ui.expanded && !productPreviewOpen && !playbackActive && timelineAudio.status === 'capacity' &&
          <span role="status" className="timeline-audio-notice">音频容量不足，波形与试听暂不可用</span>}
        {focusedAudio && ui.expanded && !productPreviewOpen && !playbackActive && timelineAudio.status === 'source-capacity' &&
          <span role="status" className="timeline-audio-notice">音频超过 64 MiB，波形与试听不可用</span>}
        {selectedAudioClip && ui.expanded && !productPreviewOpen && !playbackActive ? (
          <StandaloneAudioControls
            key={`${editorProjectStore.getProjectInstanceId()}:${selectedAudioClip.id}`}
            clip={selectedAudioClip}
            displayName={audioClipName(selectedAudioClip.assetId, selectedAudioClip.name)}
          />
        ) : null}
        {onPickFootContact && canMarkContact && !clipGesturesSuspended && <button type="button"
          className="timeline-selection-btn" aria-pressed={contactOpen} title="用入点与出点选范围，再于播放头标定这一脚"
          onClick={() => {
            onCancelFootContactPick?.();
            setContactTarget(contactOpen || !shot || !selectedLayerId ? null : { instance: projectInstance, shotId: shot.id, layerId: selectedLayerId });
          }}>落脚标定</button>}
        {shot && selectedLayerId && canMarkContact &&
          (shot.timelineMarkers ?? []).some(marker => marker.footContact?.layerId === selectedLayerId) && (() => {
            const fps = snapshot?.project.fps;
            const frame = frameIndexForTimeMs(
              resolveTimelineFrameTime(ui.currentTimeMs, shot.durationMs, fps),
              fps,
            );
            const status = summarizeFootSupportTimeline(shot, selectedLayerId, fps).describeAtFrame(frame);
            const label = formatFootSupportLabel(status);
            return <span className="timeline-selection-chip" data-testid="timeline-foot-support-status"
              data-layer-id={selectedLayerId} data-frame={frame} data-support={status.support}
              data-intentional-airborne={status.intentionalAirborne ? 'true' : 'false'}>{label}</span>;
          })()}
        {onPickFootContact && shot && surfaceLayer && !clipGesturesSuspended && <button type="button"
          className="timeline-selection-btn" aria-pressed={surfaceMatches} onClick={() => {
            onCancelFootContactPick?.();
            setSurfaceTarget(surfaceMatches ? null : { instance: projectInstance, shotId: shot.id, layerId: surfaceLayer.id });
          }}>接触标记</button>}
        <div className="timeline-zoom">
          {<button type="button" aria-label="适合时间轴视图" title="适合时间轴视图" disabled={!hasShot}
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
          {<input type="range" className="timeline-zoom-slider" aria-label="时间轴缩放"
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
      {surfaceMatches && shot && surfaceLayer && onPickFootContact && <LayerContactControls
        key={`${projectInstance}:${shot.id}:${surfaceLayer.id}`} shotId={shot.id} layer={surfaceLayer} onPick={onPickFootContact}
        suspended={clipGesturesSuspended} onClose={() => { onCancelFootContactPick?.(); setSurfaceTarget(null); }} />}
      {contactMatches && shot && contactTarget && onPickFootContact && <FootContactControls
        key={`${contactTarget.instance}:${shot.id}:${contactTarget.layerId}`} shot={shot} layerId={contactTarget.layerId}
        suspended={clipGesturesSuspended} onPick={onPickFootContact} onClose={() => { onCancelFootContactPick?.(); setContactTarget(null); }} />}
      {contactMatches && shot && contactTarget && <FootContactReference
        key={`foot-reference:${contactTarget.instance}:${shot.id}:${contactTarget.layerId}`} shot={shot} layerId={contactTarget.layerId} suspended={clipGesturesSuspended} />}
      {intentEditor && shot && snapshot && intentEditor.shotId === shot.id && intentEditor.instance === projectInstance ? (
        <CreativeIntentEditor key={intentEditor.serial} snapshot={snapshot} shot={shot}
          target={intentEditor.target} initialStartMs={intentEditor.startMs} suspended={clipGesturesSuspended}
          onClose={() => setIntentEditor(null)} onPreview={onPreviewCreativeIntent} />
      ) : null}
      {attachmentError && <div className="timeline-group-error" role="alert">{attachmentError}</div>}
      {!clipGesturesSuspended && ui.viewMode === 'dopesheet' &&
          !isFlaGraphicInternalTimelineInteractive(ui.flaGraphicInternalContext) &&
          (selectedAttachmentRefs.length > 0 || attachmentClipboard) ? (
        <div className="timeline-selection-bar" role="group" aria-label="换件点操作">
          {selectedAttachmentRefs.length > 0 ? <>
            <span>{selectedAttachmentRefs.length} 个换件点</span>
            <button type="button" className="timeline-selection-btn" onClick={() => runAttachmentCommand('copy')}>复制换件点</button>
            <button type="button" className="timeline-selection-btn" onClick={() => runAttachmentCommand('duplicate')}>建立副本</button>
            <button type="button" className="timeline-selection-btn" onClick={() => runAttachmentCommand('delete')}>删除换件点</button>
          </> : null}
          {attachmentClipboard ? <>
            <button type="button" className="timeline-selection-btn" onClick={() => runAttachmentCommand('paste')}>粘贴换件点</button>
            {selectionStore.getCharacterInstanceEditScope() && selectionStore.getSelectedCharacterPartId() ? (
              <button type="button" className="timeline-selection-btn" onClick={() => runAttachmentCommand('paste-to-part')}>粘贴到当前部件</button>
            ) : null}
          </> : null}
        </div>
      ) : null}
      {findOpen && !productPreviewOpen && snapshot && currentShotId ? (
        <DialogueFindReplace key={editorProjectStore.getProjectInstanceId()} project={snapshot.project} shotId={currentShotId}
          onLocate={locateDialogue} onClose={() => {
            setFindOpen(false);
            findButton.current?.focus();
          }} />
      ) : null}
      {spacerOpen && !productPreviewOpen && snapshot && shot ? (
        <TimelineSpacerBar
          key={`spacer:${editorProjectStore.getProjectInstanceId()}:${shot.id}`}
          currentTimeMs={ui.currentTimeMs}
          shotDurationMs={shot.durationMs}
          selectedLayerId={selectedLayerId}
          batchLayerIds={batchLayerIds}
          rulerHost={spacerRulerHost}
          laneLabelWidth={laneLabelWidth}
          pixelsPerMs={pixelsPerMs}
          disabled={playbackActive || !panelVisible || !ui.expanded}
          onClose={() => setSpacerOpen(false)}
        />
      ) : null}
      {batchTimeOpen && snapshot && shot ? (
        <BatchTimeEditPanel
          key={`${editorProjectStore.getProjectInstanceId()}:${shot.id}`}
          project={snapshot.project}
          shot={shot}
          timeSelection={batchTimeSelection}
          auditionMiddleSound={window => {
            if (!scrubAudio || productPreviewOpen || playbackActive) return false;
            const rows = window.clips.flatMap(candidate => {
              const source = shot.audioClips.find(row => row.id === candidate.id);
              return source ? [{ source, candidate }] : [];
            });
            return timelineAudio.auditionCandidate(window, rows);
          }}
          stopMiddleSound={timelineAudio.stopCandidateAudition}
          suspended={productPreviewOpen || playbackActive || !panelVisible || !ui.expanded}
          onClose={() => {
            setBatchTimeOpen(false);
            batchTimeButton.current?.focus();
          }}
        />
      ) : null}
      {ui.expanded && hasShot && trackProjection ? (
        <div
          className="timeline-filter-bar"
          data-testid="timeline-filter-bar"
          role="toolbar"
          aria-label="轨道筛选与搜索"
        >
          <div className="timeline-filter-pills" role="group" aria-label="轨道筛选">
            {(
              [
                ['all', '全部'],
                ['selected', '已选'],
                ['animated', '有动画'],
              ] as readonly [TimelineTrackFilter, string][]
            ).map(([filterKey, label]) => (
              <button
                key={filterKey}
                type="button"
                className="timeline-filter-pill"
                data-testid={`timeline-filter-${filterKey}`}
                aria-pressed={ui.trackFilter === filterKey}
                onClick={() => timelineUiStore.setTrackFilter(filterKey)}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="timeline-filter-pills" role="group" aria-label="选组记忆">
            <button type="button" className="timeline-filter-pill" data-testid="timeline-remember-group"
              disabled={clipGesturesSuspended || batchLayerIds.length === 0 || !!instanceScope}
              title="记住当前镜头、演法、对象和已选择的时间项"
              onClick={() => rememberTimelineLayerGroup()}>记住选组</button>
            {rememberedGroup && <button type="button" className="timeline-filter-pill" data-testid="timeline-recall-group"
              disabled={clipGesturesSuspended || !!instanceScope}
              title="恢复同一演法下仍合法的选组与时间位置"
              onClick={() => recallTimelineLayerGroup(durationMs)}>恢复选组 ({rememberedGroup.layerIds.length})</button>}
          </div>
          <div className="timeline-track-search">
            <Search size={12} aria-hidden="true" />
            <input
              type="search"
              aria-label="搜索轨道"
              data-testid="timeline-track-search"
              placeholder="搜索轨道"
              value={ui.trackSearchQuery}
              onChange={(event) => timelineUiStore.setTrackSearchQuery(event.target.value)}
            />
            {ui.trackSearchQuery ? (
              <button
                type="button"
                className="timeline-track-search-clear"
                aria-label="清空轨道搜索"
                onClick={() => timelineUiStore.setTrackSearchQuery('')}
              >
                <X size={12} aria-hidden="true" />
              </button>
            ) : null}
          </div>
          <div className="timeline-expand-actions">
            <button
              type="button"
              data-testid="timeline-expand-all"
              aria-label="全部展开"
              title="全部展开"
              disabled={trackProjection.expandableIds.length === 0}
              onClick={() =>
                timelineUiStore.expandAllTracks(trackScopeKey, trackProjection.expandableIds)
              }
            >
              <ChevronsUpDown size={13} aria-hidden="true" />
            </button>
            <button
              type="button"
              data-testid="timeline-collapse-all"
              aria-label="全部折叠"
              title="全部折叠"
              disabled={expandedTrackIds.length === 0}
              onClick={() => timelineUiStore.collapseAllTracks(trackScopeKey)}
            >
              <ChevronsDownUp size={13} aria-hidden="true" />
            </button>
          </div>
        </div>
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
              onDragOverCapture={event => {
                if (!hasTrialDrag(event.dataTransfer)) return;
                event.preventDefault(); event.stopPropagation();
                const target = arsenalTarget(event);
                setArsenalDropTime(target?.timeMs ?? null);
                event.dataTransfer.dropEffect = target ? 'copy' : 'none';
              }}
              onDropCapture={event => {
                if (!hasTrialDrag(event.dataTransfer)) return;
                event.preventDefault(); event.stopPropagation();
                const target = arsenalTarget(event);
                setArsenalDropTime(null);
                if (target) dropTrial(event.dataTransfer, arsenalContext, target);
              }}
              onDragLeave={event => {
                if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setArsenalDropTime(null);
              }}
            >
              {arsenalDropTime !== null && <div className="timeline-arsenal-trial-marker" aria-live="polite"
                style={{ left: laneLabelWidth + timeToPx(arsenalDropTime, pixelsPerMs) }}>
                <span>{isSoundTrial() ? '试听' : '插入片段'} · {formatTimecode(arsenalDropTime)}（不写入）</span>
              </div>}
              <div
                aria-label="时间标尺"
                className="timeline-ruler"
                data-testid="timeline-ruler"
                ref={setSpacerRulerHost}
                data-timeline-layer="ruler"
                onPointerDown={handleRulerPointerDown}
                onPointerMove={handleRulerPointerMove}
                onPointerUp={handleRulerPointerEnd}
                onPointerCancel={handleRulerPointerEnd}
                onLostPointerCapture={handleRulerPointerEnd}
              >
                <span
                  aria-hidden="true"
                  className="timeline-ruler-label-spacer"
                />
                <div
                    role="separator"
                    aria-orientation="vertical"
                    aria-label="调整轨道名称列宽"
                    className="timeline-names-resizer"
                    data-testid="timeline-names-resizer"
                    style={{ left: laneLabelWidth - 3 }}
                    onPointerDown={handleNamesResizerPointerDown}
                    onPointerMove={handleNamesResizerPointerMove}
                    onPointerUp={handleNamesResizerPointerEnd}
                    onPointerCancel={handleNamesResizerPointerEnd}
                    onDoubleClick={(event) => {
                      event.stopPropagation();
                      timelineUiStore.setLaneLabelWidthPx(null);
                    }}
                  />
                {ui.playbackLoopRange ? (
                  <div
                    className="timeline-loop-range"
                    data-testid="timeline-loop-range"
                    data-enabled={ui.playbackLoopRange.enabled ? 'true' : 'false'}
                    style={{
                      left: laneLabelWidth + timeToPx(ui.playbackLoopRange.startMs, pixelsPerMs),
                      width: Math.max(
                        8,
                        timeToPx(
                          ui.playbackLoopRange.endMs - ui.playbackLoopRange.startMs,
                          pixelsPerMs,
                        ),
                      ),
                    }}
                    title="双击重置为完整镜头播放区间"
                    onDoubleClick={(event) => {
                      event.stopPropagation();
                      timelineUiStore.clearPlaybackLoopRange();
                    }}
                  >
                    <div
                      className="timeline-loop-handle timeline-loop-handle-start"
                      data-testid="timeline-loop-handle-start"
                      onPointerDown={(event) => handleLoopEdgePointerDown('start', event)}
                      onPointerMove={handleLoopEdgePointerMove}
                      onPointerUp={handleLoopEdgePointerEnd}
                      onPointerCancel={handleLoopEdgePointerEnd}
                    />
                    <div
                      className="timeline-loop-handle timeline-loop-handle-end"
                      data-testid="timeline-loop-handle-end"
                      onPointerDown={(event) => handleLoopEdgePointerDown('end', event)}
                      onPointerMove={handleLoopEdgePointerMove}
                      onPointerUp={handleLoopEdgePointerEnd}
                      onPointerCancel={handleLoopEdgePointerEnd}
                    />
                  </div>
                ) : null}
                <TimelinePlayheadHandle laneLabelWidth={laneLabelWidth} pixelsPerMs={pixelsPerMs} />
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
                ref={trackStackRef}
                onClick={handleTrackEmptyClick}
                onClickCapture={groupDrag.onClickCapture}
                onPointerDownCapture={(event) => {
                  marqueeClick.current = false;
                  groupDrag.onPointerDownCapture(event);
                }}
                onPointerMoveCapture={groupDrag.onPointerMoveCapture}
                onPointerUpCapture={groupDrag.onPointerEndCapture}
                onPointerCancelCapture={groupDrag.onPointerEndCapture}
                onLostPointerCaptureCapture={groupDrag.onPointerEndCapture}
                onPointerDown={handleTrackMarqueePointerDown}
                onPointerMove={handleTrackMarqueePointerMove}
                onPointerUp={handleTrackMarqueePointerEnd}
                onPointerCancel={handleTrackMarqueePointerEnd}
                onLostPointerCapture={handleTrackMarqueePointerEnd}
              >
                {groupDrag.preview && (
                  <div className="timeline-group-preview" data-testid="timeline-group-preview"
                    data-delta-ms={groupDrag.preview.deltaMs} aria-hidden="true">
                    {groupDrag.preview.boxes.map((box, i) => (
                      <span className="timeline-group-ghost" key={i} style={box} />
                    ))}
                  </div>
                )}
                {groupDrag.error && <div className="timeline-group-error" role="alert">{groupDrag.error}</div>}
                {marqueeRect ? (
                  <div
                    aria-hidden="true"
                    className="timeline-marquee-box"
                    data-testid="timeline-marquee-box"
                    style={{
                      left: marqueeRect.left,
                      top: marqueeRect.top,
                      width: marqueeRect.width,
                      height: marqueeRect.height,
                    }}
                  />
                ) : null}
                {!playbackActive && isFlaGraphicInternalTimelineInteractive(ui.flaGraphicInternalContext) && snapshot?.project ? (
                  <FlaGraphicInternalTimelineWorkspace
                    context={ui.flaGraphicInternalContext}
                    suspended={!panelVisible || productPreviewOpen}
                    project={snapshot.project}
                    layerName={
                      shot?.layers.find((candidate) => candidate.id === ui.flaGraphicInternalContext?.layerId)?.name ??
                      'Graphic'
                    }
                  />
                ) : (
                <div className="timeline-lanes" data-testid="timeline-lanes" inert={playbackActive || undefined}>
                  {!timelineCharacterScope && (shot?.camera?.mode === 'manual' || shot?.camera?.mode === 'hybrid') && snapshot ? (
                    <ShotCameraLane key={shot.id} shot={shot} snapshot={snapshot} currentTimeMs={ui.currentTimeMs}
                      pixelsPerMs={pixelsPerMs} trackWidth={trackWidth} disabled={Boolean(productPreviewOpen)} />
                  ) : null}
                  {ui.viewMode === 'graph' && shot && snapshot ? (
                    <TimelineGraphEditor
                      key={`graph:${trackScopeKey}`}
                      shot={shot}
                      snapshot={snapshot}
                      selectedLayerId={selectedLayerId}
                      batchLayerIds={batchLayerIds}
                      characterScope={timelineCharacterScope}
                      currentTimeMs={ui.currentTimeMs}
                      timeDisplayMode={ui.timeDisplayMode}
                      pixelsPerMs={pixelsPerMs}
                      trackWidth={trackWidth}
                      disabled={productPreviewOpen || playbackActive || !panelVisible || !ui.expanded}
                    />
                  ) : shot && snapshot && trackProjection ? (
                    <TimelineLayerTracks
                      key={trackScopeKey}
                      shot={shot}
                      snapshot={snapshot}
                      objects={trackProjection.objects}
                      scopeKey={trackScopeKey}
                      characterScope={timelineCharacterScope}
                      expandedTrackIds={expandedTrackIds}
                      currentTimeMs={ui.currentTimeMs}
                      timeDisplayMode={ui.timeDisplayMode}
                      pixelsPerMs={pixelsPerMs}
                      trackWidth={trackWidth}
                      disabled={productPreviewOpen || playbackActive || !panelVisible || !ui.expanded}
                      productPreviewOpen={productPreviewOpen}
                      playbackActive={playbackActive}
                      authoringSuspended={!panelVisible || !ui.expanded}
                      motionToolbarHost={motionToolbarHost}
                      openInspector={onOpenInspector}
                      openIntentEditor={openIntentEditor}
                      openCurve={onOpenCurve}
                      openGraph={() => timelineUiStore.setViewMode('graph')}
                    />
                  ) : null}
                  {!timelineCharacterScope ? <div
                    className="timeline-media-lanes"
                    onPointerDown={mediaPointerDown}
                    onPointerMove={mediaPointerMove}
                    onPointerUp={mediaPointerEnd}
                    onPointerCancel={mediaPointerEnd}
                  >
                  {motionTracks}
                  <div
                    className="timeline-lane timeline-subtitle-lane"
                    data-testid="timeline-subtitle-track"
                    data-track-kind="subtitle"
                    style={subtitleSublanes.rowCount > 1 ? { flexBasis: `${48 + (subtitleSublanes.rowCount - 1) * 34}px` } : undefined}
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
                            laneRow={subtitleSublanes.rowByDialogue.get(dialogue.id)}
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
                      suspended={clipGesturesSuspended} onOpenInspector={onOpenInspector} openIntentEditor={openIntentEditor} />
                  )) : null}
                  </div> : characterMotionTrack}
                </div>
                )}
              </div>
              <TimelineSnapGuide laneLabelWidth={laneLabelWidth} pixelsPerMs={pixelsPerMs} />
              {!(!playbackActive && isFlaGraphicInternalTimelineInteractive(ui.flaGraphicInternalContext) && snapshot?.project) ? (
                <TimelinePlayheadLine laneLabelWidth={laneLabelWidth} pixelsPerMs={pixelsPerMs} />
              ) : null}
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
