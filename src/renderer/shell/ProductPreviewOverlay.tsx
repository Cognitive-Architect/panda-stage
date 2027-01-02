import { planEditorialTakeAudition, type EditorialTakeAudition } from '../../domain/services/EditorialSequenceService';
import { useExportForegroundPlayback } from './exportForegroundPlayback';
import { loadSceneCutComparison, locateSceneCut, sceneCutPreviewAngles, SCENE_ANGLE_LABELS } from '../../domain/services/EditorialCameraCutService';
import type { SceneAngle, SceneCutEdit } from '../../domain/models/editorialCameraCut';
import { editorialView } from '../../domain/selectors/editorialClock';
import { editorialSpeechTimings } from '../../domain/selectors/editorialSpeech';
import { sequenceSubtitleCaptions } from '../../domain/services/EditorialPresentationService';
import { editorialClock } from '../../domain/selectors/editorialClock';
import { editorialTransitionWeights } from '../../domain/selectors/editorialTiming';
import { resolveCompositionDialogues } from '../../domain/composition-playback';
import { PRODUCT_PREVIEW_DIRTY_RECTS_QUERY } from '../../shared/preview/dirty-rects';
import { evaluateExportShotAtTime, selectExportDrawingLayers } from '../../export-renderer/evaluateExportShotAtTime';
import { scopeShotForLayerExport } from '../../shared/export-types';
import { resolveActiveSubtitleCaptions } from '../../shared/preview/dialogue-subtitle';
/**
 * Stage 1B product preview overlay.
 *
 * Contract (Issue #76):
 *   - Reuses the **formal** evaluator (`evaluateShotAtTime`) and the **formal**
 *     renderer (`CanvasStage` -> `StageRenderer` -> `buildStageRenderModel`).
 *     No preview-only evaluation or drawing code exists here.
 *   - The overlay reads a frozen Project. Only an explicitly enabled command
 *     on a saved editorial comparison can request a formal camera-cut edit.
 *   - It owns its playback clock (`timeMs`, `playing`), first-frame
 *     data/handoff readiness gates, and bounded asset URLs. The optional
 *     Camera mode is owned by EditorShell across Preview mounts.
 *     Closing the overlay throws that state away; the editor is untouched.
 *   - No second project tree and no hidden DOM: the overlay is mounted only
 *     while open and unmounted on close.
 */
import { Download, Expand, Maximize, Minimize, Pause, Play, Repeat, RotateCcw, SkipBack, SkipForward, Square, StepBack, StepForward, Volume2, VolumeX, X } from 'lucide-react';
import {
  type CSSProperties,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  evaluatePreparedShotAtTime,
  prepareShotCached,
  mapProjectTime,
  prepareShotCamera,
  projectDurationMs,
  type CameraView,
  type Project,
} from '../../domain';
import type { DialogueSilence } from '../../shared/dialogue-silence';
import { evaluateSubtitleAtTime } from '../../shared/preview/subtitle-engine';
import type { LayerEffectPreview } from '../stage/LayerEffectPreview';
import { CanvasStage } from '../stage/CanvasStage';
import {
  previewDiagnosticNow,
  recordPreviewDiagnostic,
  recordPreviewDuration,
} from '../stage/previewDiagnostics';
import type { StageImageResourceFailure } from '../stage/stageImageResourceSession';
import { SegmentedTabs } from '../ui/SegmentedTabs';
import {
  applyProductPreviewMouthFallback,
  buildProductPreviewImagePlan,
  buildProductPreviewCues,
  clampProductPreviewTime,
  formatProductPreviewTimecode,
  parseProductPreviewTimecode,
  stepProductPreviewFrame,
  stepProjectPreviewFrame,
  isProductPreviewMouthFallbackFailure,
  listProductPreviewAssetIds,
  projectProductPreviewDialogue,
  resolveProductPreviewShot,
  resolveProductPreviewSubtitleStyle,
  resolveProductPreviewClockTime,
  resolveProductPreviewTransportAction,
  resolveProductPreviewVisibilityPause,
  sampleAnimationFrameTimeMs,
  type ProductPreviewClockAnchor,
  type ProductPreviewRange,
  type ProductPreviewTransportAction,
  type ProductPreviewTransportState,
} from './productPreviewModel';
import {
  PRODUCT_PREVIEW_AUDIO_SYNC_INTERVAL_MS,
  useProductPreviewAudio,
  type ProductPreviewAudioSource,
} from './productPreviewAudio';
import { MAX_ACTIVE_PREVIEW_CANDIDATE_CACHE, useProductPreviewImages, type ProductPreviewImageSessionOptions } from './productPreviewImages';
import {
  advanceProductPreviewHandoffPhase,
  canStartProductPreviewPlayback,
  productPreviewRevealPhaseFromHandoff,
  scheduleProductPreviewPaintFence,
  scheduleProductPreviewWarmupStatus,
  shouldBlockProductPreviewWarmupKeyboard,
  shouldStartProductPreviewAutoplay,
  type ProductPreviewHandoffPhase,
} from './productPreviewReveal';

/** Optional read-only media source for a frozen Preview revision. */
export interface ProductPreviewMediaSource {
  audio: ProductPreviewAudioSource;
  image: NonNullable<ProductPreviewImageSessionOptions['readCanvasImage']>;
  missingAudioOrVideo: boolean;
}

export interface ProductPreviewOverlayProps {
  dialogueSilence?: DialogueSilence;
  /** Project folder of the current project, used by bounded asset reads. */
  projectRoot: string;
  /** The already loaded formal project. Treated as immutable input. */
  project: Project;
  /** Computed edit preview, discarded when the overlay closes. */
  draftProject?: Project | null;
  mediaSource?: ProductPreviewMediaSource;
  layerEffectPreview?: LayerEffectPreview;
  /** Shot selected in the editor, or `null` when nothing is selected. */
  shotId: string | null;
  /** Starts the existing preview transport immediately when the overlay mounts. */
  autoPlay?: boolean;
  initialRange?: ProductPreviewRange;
  initialTimeMs?: number;
  /** Session-only Camera mode shared with the persistent editor rail. */
  autoCameraEnabled: boolean;
  onAutoCameraChange(enabled: boolean): void;
  /** Whether EditorShell has committed the Preview surface handoff. */
  surfaceActive: boolean;
  /** Requests that EditorShell commit visual ownership after warmup. */
  onHandoffReady(): void;
  /** Closes the overlay and discards all preview-local playback state. */
  onClose(): void;
  onExport?(range: ProductPreviewRange): void;
  embedded?: boolean;
  previewClip?: { startMs: number; endMs: number };
  outputLayerId?: string;
  suppressAudio?: boolean;
  previewGeometry?: { width: number; height: number; fit: 'fit' | 'crop'; transparent: boolean; background?: string; cropPosition?: number; actorCrop?: import('../../shared/desktop-frame-observation').ExportObservationRegion };
  onPosition?(timeMs: number): void;
  onSceneCut?(edit: SceneCutEdit): string;
  takeAudition?: EditorialTakeAudition;
  soundAudition?: import('../../domain/services/EditorialCueRetimeService').OccurrenceSoundAuditionPlan;
  validateSoundAudition?: (variantId: string) => Promise<void>;
}

type ProductPreviewInitialReadiness = 'preparing' | 'ready' | 'error';

export function ProductPreviewOverlay({
  dialogueSilence,
  projectRoot,
  project: formalProject,
  draftProject,
  mediaSource,
  layerEffectPreview,
  shotId,
  autoPlay = false,
  initialRange = 'shot',
  initialTimeMs = 0,
  autoCameraEnabled,
  onAutoCameraChange,
  surfaceActive,
  onHandoffReady,
  onClose,
  onExport,
  embedded = false,
  previewClip: requestedClip,
  previewGeometry,
  outputLayerId,
  suppressAudio = false,
  onPosition,
  onSceneCut,
  takeAudition,
  soundAudition,
  validateSoundAudition,
}: ProductPreviewOverlayProps): React.JSX.Element {
  const original = draftProject ?? formalProject;
  const compared = useMemo(() => {
    const id = original.activeEditorialSequenceId;
    if (!draftProject || embedded || outputLayerId || !id || !original.editorialSequences?.some(row => row.id === id && row.cameraCut)) return;
    try { return { comparison: loadSceneCutComparison(original, id) }; }
    catch (error) { return { error: error instanceof Error ? error.message : '摄影试剪不能共享原钟。' }; }
  }, [original, draftProject, embedded, outputLayerId]);
  const audition = useMemo(() => soundAudition ?? (takeAudition && planEditorialTakeAudition(original, takeAudition)), [original, takeAudition, soundAudition]);
  const [auditionVersion, setAuditionVersion] = useState(soundAudition?.initialTakeId ?? 'original');
  const auditionWindow = soundAudition?.variants.find(row => row.id === auditionVersion)?.window ?? soundAudition?.window;
  const previewClip = auditionWindow ?? requestedClip;
  const [soundAuditionError, setSoundAuditionError] = useState('');
  const [auditionEpoch, setAuditionEpoch] = useState(0);
  const auditionEpochRef = useRef(0);
  const [cutVersion, setCutVersion] = useState<string>();
  const [cutAngle, setCutAngle] = useState<SceneAngle>('wide');
  const [cutNotice, setCutNotice] = useState('');
  const [compareAngles, setCompareAngles] = useState(false);
  const [angleComparisonError, setAngleComparisonError] = useState(false);
  const comparison = compared?.comparison;
  const currentVersion = comparison?.variants.find(row => row.id === cutVersion)?.id ?? original.activeEditorialSequenceId;
  const lenses = useMemo(() => {
    if (!comparison || !original.activeEditorialSequenceId) return [];
    try { return sceneCutPreviewAngles(original, original.activeEditorialSequenceId); } catch { return []; }
  }, [comparison, original]);
  const auditionProject = audition ? audition.variants.find(row => row.id === auditionVersion)?.project ?? original : undefined;
  const project = useMemo(() => auditionProject ?? (comparison && currentVersion ? editorialView(original, currentVersion) : original),
    [auditionProject, comparison, original, currentVersion]);
  // Visual version switches never replace or re-seek the original sound transport.
  // Only a different native audition take changes both picture and listening.
  const listeningProject = useMemo(() => auditionProject ?? (comparison ? editorialView(original, comparison.sourceSequenceId) : original),
    [auditionProject, comparison, original]);
  const [previewDirtyRectsEnabled] = useState(() => typeof window !== 'undefined' &&
    new URLSearchParams(window.location.search).get(PRODUCT_PREVIEW_DIRTY_RECTS_QUERY) === '1');
  const incrementalPreview = previewDirtyRectsEnabled && !draftProject && !embedded && !outputLayerId && !previewClip;
  const renderStartedAt = previewDiagnosticNow();
  const currentShot = useMemo(
    () => resolveProductPreviewShot(project, shotId),
    [project, shotId],
  );
  const listeningCurrentShot = useMemo(() => resolveProductPreviewShot(listeningProject, shotId), [listeningProject, shotId]);
  const [range, setRange] = useState<ProductPreviewRange>(initialRange);
  const rangeShotRef = useRef(currentShot?.id);
  // Playback position and transport flag: the ONLY temporal state in the app
  // that belongs to the preview. Both die with the overlay.
  const [timeMs, setTimeMs] = useState(() => clampProductPreviewTime(initialTimeMs,
    initialRange === 'shot' ? currentShot?.durationMs ?? 0 : projectDurationMs(project)));
  const [playing, setPlaying] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(1);
  const playbackRateRef = useRef(1);
  const [loop, setLoop] = useState(Boolean(soundAudition && soundAudition.kind !== 'voice-revision'));
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const audioVolumeRef = useRef(1);
  audioVolumeRef.current = muted || suppressAudio ? 0 : volume;
  const [fullscreen, setFullscreen] = useState(false);
  const [controlsHidden, setControlsHidden] = useState(false);
  const [actualSize, setActualSize] = useState(false);
  const [timecodeDraft, setTimecodeDraft] = useState<string | null>(null);
  const [timecodeInvalid, setTimecodeInvalid] = useState(false);
  const timeMsRef = useRef(timeMs);
  const initialAutoplayConsumedRef = useRef(false);
  const initialAutoplayRequestRef = useRef(false);
  const playbackStartRequestRef = useRef(0);
  const playbackStartPendingRef = useRef(false);
  const waitingPicture = useRef<{ scope: object; request: number } | null>(null);
  const playbackClockAnchorRef =
    useRef<ProductPreviewClockAnchor | null>(null);
  const playbackClockGenerationRef = useRef(0);
  useEffect(() => () => { playbackStartRequestRef.current += 1; }, []);
  const projectIdRef = useRef(project.id);
  const [initialReadiness, setInitialReadiness] =
    useState<ProductPreviewInitialReadiness>('preparing');
  const [playbackStartPending, setPlaybackStartPending] = useState(false);
  useExportForegroundPlayback(playing || playbackStartPending || initialReadiness === 'preparing');
  const [handoffPhase, setHandoffPhase] =
    useState<ProductPreviewHandoffPhase>('warming');
  const [showWarmupStatus, setShowWarmupStatus] = useState(false);
  const [seekRevision, setSeekRevision] = useState(0);
  const seekRevisionRef = useRef(seekRevision);
  const [stageImageFailures, setStageImageFailures] = useState<
    StageImageResourceFailure[]
  >([]);
  const initialStageReadyRef = useRef(false);
  const initialReadinessRef = useRef<ProductPreviewInitialReadiness>(
    'preparing',
  );
  const overlayRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (!embedded) overlayRef.current?.focus();
  }, [embedded]);
  const handoffPhaseRef = useRef<ProductPreviewHandoffPhase>('warming');
  handoffPhaseRef.current = handoffPhase;
  const handoffReadyNotifiedRef = useRef(false);
  const revealPhase = productPreviewRevealPhaseFromHandoff(handoffPhase);
  const previewSurfaceActive = surfaceActive && handoffPhase === 'active';
  const projectPosition = useMemo(
    () => mapProjectTime(project, range === 'project' ? timeMs : 0),
    [project, range, timeMs],
  );
  const shot = range === 'project' ? projectPosition.shot : currentShot;
  const durationMs =
    range === 'project'
      ? projectPosition.totalDurationMs
      : currentShot?.durationMs ?? 0;
  const durationMsRef = useRef(durationMs);
  useLayoutEffect(() => {
    durationMsRef.current = durationMs;
  }, [durationMs]);
  const displayedTimeMs = clampProductPreviewTime(timeMs, durationMs);
  useEffect(() => { onPosition?.(displayedTimeMs); }, [displayedTimeMs, onPosition]);
  const activeShotTimeMs =
    range === 'project' ? projectPosition.shotLocalTimeMs : displayedTimeMs;
  // Audition windows and lens comparisons have exact, potentially sub-frame boundaries.
  const sampledShotTimeMs = shot && !previewClip && !audition && !comparison
    ? sampleAnimationFrameTimeMs(activeShotTimeMs, shot.durationMs, project.fps)
    : activeShotTimeMs;
  const activeShotIndex =
    range === 'project'
      ? projectPosition.shotIndex
      : shot
        ? project.shots.findIndex((candidate) => candidate.id === shot.id)
        : null;
  const transition = range === 'project' && !outputLayerId ? projectPosition.transition : undefined;
  const compareCurrentOccurrence = compareAngles && !angleComparisonError && !actualSize && range === 'project' && !transition &&
    lenses.length > 1 && projectPosition.occurrenceId === comparison?.occurrenceId;
  const writeCut = (angle: SceneAngle) => {
    if (!onSceneCut || !currentVersion) return;
    const now = readMasterSnapshot(performance.now()).projectTimeMs;
    if (now === null) return;
    const location = locateSceneCut(project, currentVersion, now);
    if (!location.editable || !location.occurrenceId) { setCutNotice('当前帧不是这个引用的可编辑画格。'); return; }
    setCutNotice(onSceneCut({ sequenceId: currentVersion, occurrenceId: location.occurrenceId, atMs: now, angle }));
  };
  const outgoingShot = transition?.outgoingShot;
  const transitionWeights = transition ? editorialTransitionWeights(transition.kind, transition.progress) : undefined;
  const assetIds = useMemo(
    () => [...new Set([...(shot ? listProductPreviewAssetIds(project, shot) : []),
      ...(outgoingShot ? listProductPreviewAssetIds(project, outgoingShot) : [])])],
    [project, shot, outgoingShot],
  );
  const spans = range === 'project' ? editorialClock(project).spans : undefined;
  const nextShot = spans && activeShotIndex !== null ? spans[activeShotIndex + 1]?.shot ?? null : null;
  const nextAssetIds = useMemo(
    () => (nextShot ? listProductPreviewAssetIds(project, nextShot) : []),
    [nextShot, project],
  );
  const outgoing = useMemo(() => {
    if (!transition) return null;
    const { outgoingShot: model, outgoingTimeMs: time } = transition;
    const captionOwner = { ...model, dialogues: resolveCompositionDialogues(project, model) };
    const cues = buildProductPreviewCues(captionOwner);
    const raw = evaluatePreparedShotAtTime(prepareShotCached(project, model), time);
    const occurrence = transition.outgoingOccurrenceId;
    const evaluated = occurrence && editorialSpeechTimings(project).has(occurrence)
      ? projectProductPreviewDialogue(project, model, raw, undefined, dialogueSilence, occurrence) : raw;
    return { evaluated, camera: prepareShotCamera(project, model, autoCameraEnabled ? 'speaker-focus' : 'static')(time),
      captions: resolveActiveSubtitleCaptions(project.subtitleStyles, cues, time, captionOwner, project.characters) };
  }, [transition, project, autoCameraEnabled, dialogueSilence]);
  const captionShot = useMemo(() => shot ? { ...shot, dialogues: resolveCompositionDialogues(project, shot) } : null, [shot, project]);
  const cues = useMemo(() => captionShot ? buildProductPreviewCues(captionShot) : [], [captionShot]);

  useLayoutEffect(() => {
    timeMsRef.current = timeMs;
  }, [timeMs]);
  useLayoutEffect(() => {
    seekRevisionRef.current = seekRevision;
  }, [seekRevision]);

  const readMasterSnapshot = useCallback(
    (sampledAtMs: number) => {
      const anchor = playbackClockAnchorRef.current;
      const sampled = anchor
        ? resolveProductPreviewClockTime(anchor, sampledAtMs, durationMs)
        : { timeMs: clampProductPreviewTime(timeMsRef.current, durationMs), ended: false };
      const window = auditionWindow;
      const masterStep = window ? {
        timeMs: Math.max(window.startMs, Math.min(window.endMs, sampled.timeMs)),
        ended: sampled.ended || sampled.timeMs >= window.endMs || sampled.timeMs < window.startMs,
      } : sampled;
      const liveProjectPosition = range === 'project'
        ? mapProjectTime(listeningProject, masterStep.timeMs)
        : null;
      const liveShot = range === 'project'
        ? liveProjectPosition?.shot ?? null
        : listeningCurrentShot;
      const shotLocalTimeMs = range === 'project'
        ? liveProjectPosition?.shotLocalTimeMs ?? 0
        : clampProductPreviewTime(masterStep.timeMs, liveShot?.durationMs ?? 0);
      return {
        projectRoot,
        projectId: listeningProject.id,
        range,
        shotId: liveShot?.id ?? null,
        timeMs: shotLocalTimeMs,
        projectTimeMs: range === 'project' ? masterStep.timeMs : null,
        sampledAtMs,
        playing: anchor !== null && !masterStep.ended && liveShot !== null,
        clockGeneration: playbackClockGenerationRef.current,
        playbackRate: anchor?.playbackRate ?? playbackRateRef.current,
        volume: audioVolumeRef.current,
      };
    },
    [listeningCurrentShot, durationMs, listeningProject, projectRoot, range, auditionWindow],
  );
  const audioSyncTick = Math.floor(displayedTimeMs / PRODUCT_PREVIEW_AUDIO_SYNC_INTERVAL_MS);
  const listeningVolume = muted || suppressAudio ? 0 : volume;
  const listeningShot = useMemo(() => range === 'project' ? mapProjectTime(listeningProject, displayedTimeMs).shot : listeningCurrentShot,
    [listeningProject, displayedTimeMs, range, listeningCurrentShot]);
  const audioInput = useMemo(
    () => ({ projectRoot, project: listeningProject, shot: listeningShot, range, playing, seekRevision, syncTick: audioSyncTick, readMasterSnapshot, listeningVolume, playbackWindow: auditionWindow }),
    [audioSyncTick, playing, listeningProject, projectRoot, range, readMasterSnapshot, seekRevision, listeningShot, listeningVolume, auditionWindow],
  );
  const audioInputRef = useRef(audioInput);
  audioInputRef.current = audioInput;
  const intentionallySilent = Boolean(outputLayerId || suppressAudio);
  const audioController = useProductPreviewAudio(intentionallySilent ? null : audioInput, mediaSource?.audio, intentionallySilent);
  const historicalMediaWarning = mediaSource?.missingAudioOrVideo
    ? '部分历史音视频未留存；不会用当前素材替代。' : undefined;
  const audioWarning = audioController.warning || historicalMediaWarning;

  const commitTransportState = useCallback(
    (
      next: ProductPreviewTransportState,
      anchoredAtMs: number,
    ): void => {
      const positionMs = auditionWindow ? Math.max(auditionWindow.startMs, Math.min(auditionWindow.endMs - 1, next.timeMs)) : next.timeMs;
      waitingPicture.current = null;
      playbackStartRequestRef.current += 1;
      playbackStartPendingRef.current = false;
      setPlaybackStartPending(false);
      playbackClockGenerationRef.current += 1;
      playbackClockAnchorRef.current = next.playing
        ? { startedAtMs: anchoredAtMs, startTimeMs: positionMs, playbackRate: playbackRateRef.current }
        : null;
      timeMsRef.current = positionMs;
      let nextSeekRevision = seekRevisionRef.current;
      if (next.repositionAudio) {
        nextSeekRevision += 1;
        seekRevisionRef.current = nextSeekRevision;
        setSeekRevision(nextSeekRevision);
      }
      if (next.playing) {
        audioController.cancelPendingStartPreparation();
        audioController.syncImmediately({
          ...audioInputRef.current,
          playing: true,
          seekRevision: nextSeekRevision,
        });
      } else {
        audioController.cancelPlaybackImmediately();
      }
      setTimeMs(positionMs);
      setPlaying(next.playing);
    },
    [
      audioController.cancelPendingStartPreparation,
      audioController.cancelPlaybackImmediately,
      audioController.syncImmediately,
      auditionWindow,
    ],
  );

  const pauseAtCurrentClock = useCallback((): number => {
    const now = window.performance.now();
    const anchor = playbackClockAnchorRef.current;
    const positionMs = anchor
      ? resolveProductPreviewClockTime(
          anchor,
          now,
          durationMsRef.current,
        ).timeMs
      : timeMsRef.current;
    commitTransportState(
      { timeMs: positionMs, playing: false, repositionAudio: false },
      now,
    );
    return positionMs;
  }, [commitTransportState]);

  const closePreview = useCallback((): void => {
    playbackStartRequestRef.current += 1;
    audioController.cancelPlaybackImmediately();
    if (document.fullscreenElement === overlayRef.current) void document.exitFullscreen().catch(() => {});
    onClose();
  }, [audioController.cancelPlaybackImmediately, onClose]);

  const applyTransportAction = useCallback(
    (action: ProductPreviewTransportAction): void => {
      if (
        !previewSurfaceActive ||
        !canStartProductPreviewPlayback(
          initialReadiness === 'ready',
          handoffPhase,
        )
      ) {
        return;
      }
      const now = window.performance.now();
      const anchor = playbackClockAnchorRef.current;
      const currentTimeMs = anchor
        ? resolveProductPreviewClockTime(anchor, now, durationMs).timeMs
        : displayedTimeMs;
      const resolved = resolveProductPreviewTransportAction(
        action.type === 'play' && previewClip && (currentTimeMs < previewClip.startMs || currentTimeMs >= previewClip.endMs)
          ? previewClip.startMs : currentTimeMs,
        durationMs,
        action,
      );
      const next = action.type === 'replay' && previewClip
        ? { ...resolved, timeMs: previewClip.startMs } : auditionWindow
          ? { ...resolved, timeMs: Math.max(auditionWindow.startMs, Math.min(auditionWindow.endMs - 1, resolved.timeMs)) }
          : resolved;
      if (next.playing && document.visibilityState !== 'visible') return;
      if (next.playing) {
        if (action.type === 'replay') {
          // End the current clock/audio generation before replay preparation can
          // yield to a slow read or the bounded startup timeout.
          commitTransportState(
            { timeMs: next.timeMs, playing: false, repositionAudio: false },
            now,
          );
        }
        playbackStartPendingRef.current = true;
        setPlaybackStartPending(true);
        const requestId = ++playbackStartRequestRef.current;
        const clockGeneration = playbackClockGenerationRef.current;
        setSoundAuditionError('');
        const isCurrent = () => requestId === playbackStartRequestRef.current && clockGeneration === playbackClockGenerationRef.current;
        void (async () => {
          if (validateSoundAudition) await validateSoundAudition(auditionVersion);
          // A verifying read can finish after another candidate, pause or close.
          if (!isCurrent()) return;
          const preparation = await audioController.prepareForPlayback(next.timeMs);
          if (requestId === playbackStartRequestRef.current) {
            playbackStartPendingRef.current = false;
            setPlaybackStartPending(false);
          }
          if (preparation.reason === 'cancelled' ||
              requestId !== playbackStartRequestRef.current ||
              clockGeneration !== playbackClockGenerationRef.current ||
              !previewSurfaceActive || document.visibilityState !== 'visible') return;
          initialAutoplayConsumedRef.current = true;
          commitTransportState(next, window.performance.now());
        })().catch(error => {
          if (!isCurrent()) return;
          playbackStartPendingRef.current = false;
          setPlaybackStartPending(false);
          setSoundAuditionError(error instanceof Error ? error.message : '录音已无法核验，请重新比较。');
        });
        return;
      }
      commitTransportState(next, now);
    },
    [
      displayedTimeMs,
      durationMs,
      handoffPhase,
      initialReadiness,
      previewSurfaceActive,
      previewClip,
      auditionWindow,
      auditionVersion,
      validateSoundAudition,
      audioController.prepareForPlayback,
      commitTransportState,
    ],
  );

  const switchPreviewRange = useCallback(
    (nextRange: ProductPreviewRange): void => {
      if (nextRange === range) return;
      // Range changes pause and reset the new range. The existing media
      // transports observe the reset and invalidate their old async work.
      commitTransportState(
        { timeMs: 0, playing: false, repositionAudio: true },
        window.performance.now(),
      );
      setRange(nextRange);
    },
    [commitTransportState, range],
  );

  useLayoutEffect(() => {
    if (projectIdRef.current === project.id) return;
    projectIdRef.current = project.id;
    commitTransportState(
      { timeMs: 0, playing: false, repositionAudio: true },
      window.performance.now(),
    );
  }, [commitTransportState, project.id]);

  useLayoutEffect(() => {
    const nextShotId = currentShot?.id;
    const previousShotId = rangeShotRef.current;
    rangeShotRef.current = nextShotId;
    if (range !== 'shot' || previousShotId === nextShotId) return;
    // Switching the shot restarts its transport; mounting a draft retains
    // the authorized tool start. Explicit range switches already reset it.
    commitTransportState(
      { timeMs: 0, playing: false, repositionAudio: true },
      window.performance.now(),
    );
  }, [commitTransportState, currentShot?.id, range]);

  useLayoutEffect(() => {
    if (durationMs > 0) return;
    commitTransportState(
      { timeMs: 0, playing: false, repositionAudio: true },
      window.performance.now(),
    );
  }, [commitTransportState, durationMs]);

  useEffect(() => {
    if (!playing || durationMs <= 0) {
      return;
    }
    const anchor = playbackClockAnchorRef.current;
    if (!anchor) return;
    let generation = playbackClockGenerationRef.current;
    let frame = 0;
    let previousFrameAt = anchor.startedAtMs;
    const tick = (now: number): void => {
      if (generation !== playbackClockGenerationRef.current) return;
      const activeAnchor = playbackClockAnchorRef.current;
      if (!activeAnchor) return;
      const delta = Math.max(0, now - previousFrameAt);
      previousFrameAt = now;
      recordPreviewDiagnostic('tick-callback', { deltaMs: delta });
      const elapsed = resolveProductPreviewClockTime(
        activeAnchor,
        now,
        previewClip?.endMs ?? durationMs,
      );
      recordPreviewDiagnostic('raf', {
        frameTimeMs: now,
        deltaMs: delta,
        elapsedMs: Math.max(0, now - activeAnchor.startedAtMs),
        requestedTimeMs: activeAnchor.startTimeMs + Math.max(0, now - activeAnchor.startedAtMs),
        nextTimeMs: elapsed.timeMs,
        visibility: document.visibilityState,
        focused: document.hasFocus(),
      });
      timeMsRef.current = elapsed.timeMs;
      setTimeMs(elapsed.timeMs);
      if (elapsed.ended) {
        if (loop && !validateSoundAudition) {
          commitTransportState({ timeMs: previewClip?.startMs ?? 0, playing: true, repositionAudio: true }, now);
          generation = playbackClockGenerationRef.current;
          frame = window.requestAnimationFrame(tick);
          return;
        }
        commitTransportState(
          {
            timeMs: elapsed.timeMs,
            playing: false,
            repositionAudio: false,
          },
          now,
        );
        return;
      }
      frame = window.requestAnimationFrame(tick);
    };
    frame = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(frame);
  }, [commitTransportState, durationMs, loop, playbackRate, playing, previewClip, validateSoundAudition]);

  useEffect(() => {
    const onVisibilityChange = (): void => {
      const now = window.performance.now();
      const pause = resolveProductPreviewVisibilityPause(
        document.visibilityState,
        playbackClockAnchorRef.current,
        now,
        durationMsRef.current,
      );
      if (pause) commitTransportState(pause, now);
      else if (document.visibilityState === 'hidden' && waitingPicture.current) {
        commitTransportState({ playing: false, timeMs: timeMsRef.current, repositionAudio: false }, now);
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    if (document.visibilityState === 'hidden') onVisibilityChange();
    return () =>
      document.removeEventListener('visibilitychange', onVisibilityChange);
  }, [commitTransportState]);

  const stepFrame = useCallback((direction: -1 | 1): void => {
    const anchor = playbackClockAnchorRef.current;
    const current = anchor
      ? resolveProductPreviewClockTime(anchor, performance.now(), durationMs).timeMs
      : timeMsRef.current;
    applyTransportAction({ type: 'seek', timeMs: range === 'project'
      ? stepProjectPreviewFrame(project, current, direction) : stepProductPreviewFrame(current, durationMs, direction) });
  }, [applyTransportAction, durationMs, range, project]);

  const toggleFullscreen = (): void => {
    const overlay = overlayRef.current;
    if (!overlay) return;
    if (document.fullscreenElement === overlay) void document.exitFullscreen().catch(() => {});
    else void overlay.requestFullscreen?.().catch(() => {});
  };

  useEffect(() => {
    const sync = (): void => setFullscreen(document.fullscreenElement === overlayRef.current);
    document.addEventListener('fullscreenchange', sync);
    return () => document.removeEventListener('fullscreenchange', sync);
  }, []);

  useEffect(() => {
    if (!fullscreen) return;
    const shell = overlayRef.current;
    if (!shell) return;
    let timer = 0;
    const show = (): void => {
      setControlsHidden(false);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (document.activeElement === shell || !shell.contains(document.activeElement)) setControlsHidden(true);
      }, 2400);
    };
    shell.addEventListener('pointermove', show);
    shell.addEventListener('focusin', show);
    show();
    return () => {
      window.clearTimeout(timer);
      shell.removeEventListener('pointermove', show);
      shell.removeEventListener('focusin', show);
    };
  }, [fullscreen]);

  useEffect(() => {
    if (embedded) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (handoffPhase !== 'active') {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          closePreview();
          return;
        }
        const targetInsidePreview =
          typeof Node !== 'undefined' &&
          event.target instanceof Node &&
          Boolean(overlayRef.current?.contains(event.target));
        if (
          shouldBlockProductPreviewWarmupKeyboard(
            event.key,
            targetInsidePreview,
          )
        ) {
          event.preventDefault();
          event.stopPropagation();
        }
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (document.fullscreenElement === overlayRef.current) void document.exitFullscreen().catch(() => {});
        else closePreview();
        return;
      }
      const target = event.target instanceof Element ? event.target : null;
      if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing ||
          target?.closest('input, textarea, select, [contenteditable]')) return;
      if (event.code === 'Space' && !target?.closest('button')) {
        event.preventDefault();
        event.stopImmediatePropagation();
        applyTransportAction({ type: playbackClockAnchorRef.current || playbackStartPendingRef.current ? 'pause' : 'play' });
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight' || event.key === 'Home' || event.key === 'End') {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (event.key === 'Home' || event.key === 'End') {
          applyTransportAction({ type: 'seek', timeMs: event.key === 'Home' ? 0 : durationMs });
        } else stepFrame(event.key === 'ArrowLeft' ? -1 : 1);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [applyTransportAction, closePreview, durationMs, embedded, handoffPhase, stepFrame]);

  const evaluatedShot = useMemo(
    () => {
      if (!shot) return null;
      const startedAt = previewDiagnosticNow();
      const evaluated = outputLayerId
        ? selectExportDrawingLayers(evaluateExportShotAtTime(project, shot, sampledShotTimeMs, undefined, dialogueSilence, outputLayerId))
        : evaluatePreparedShotAtTime(prepareShotCached(project, shot), sampledShotTimeMs);
      recordPreviewDuration('evaluate-shot', startedAt, {
        timeMs: sampledShotTimeMs,
        layerCount: evaluated.layers.length,
      });
      return evaluated;
    },
    [sampledShotTimeMs, dialogueSilence, outputLayerId, project, shot],
  );
  const activeCue = !outputLayerId && evaluatedShot
    ? evaluateSubtitleAtTime(cues, evaluatedShot.timeMs)
    : null;
  const cameraPlan = useMemo(
    () => shot && !outputLayerId ? prepareShotCamera(project, shot, autoCameraEnabled ? 'speaker-focus' : 'static') : null,
    [project, shot, autoCameraEnabled, outputLayerId],
  );
  const camera = cameraPlan?.(sampledShotTimeMs);
  const renderedShot = useMemo(
    () => {
      if (!shot || !evaluatedShot || outputLayerId) return evaluatedShot;
      const startedAt = previewDiagnosticNow();
      const projected = projectProductPreviewDialogue(
        project,
        shot,
        evaluatedShot,
        undefined,
        dialogueSilence,
        range === 'project' ? projectPosition.occurrenceId : undefined,
      );
      recordPreviewDuration('mouth-projection', startedAt, {
        timeMs: evaluatedShot.timeMs,
      });
      return projected;
    },
    [dialogueSilence, evaluatedShot, outputLayerId, project, projectPosition.occurrenceId, range, shot],
  );
  const editorialCaptions = range === 'project' && !outputLayerId ? sequenceSubtitleCaptions(project, displayedTimeMs) : undefined;
  const outgoingEditorialCaptions = transition && range === 'project' && !outputLayerId
    ? sequenceSubtitleCaptions(project, displayedTimeMs, 'outgoing') : undefined;
  const overlayCaptions = transition ? sequenceSubtitleCaptions(project, displayedTimeMs, 'overlay') : undefined;
  const caption = editorialCaptions !== undefined ? null : activeCue?.text ?? null;
  const captionStyle = resolveProductPreviewSubtitleStyle(project, activeCue);
  const shotCaptions = useMemo(() => !outputLayerId && evaluatedShot ? resolveActiveSubtitleCaptions(
    project.subtitleStyles, cues, evaluatedShot.timeMs, captionShot ?? undefined, project.characters,
  ) : [], [project.subtitleStyles, project.characters, cues, evaluatedShot, outputLayerId, captionShot]);
  const captions = editorialCaptions ?? shotCaptions;
  const imagePlan = useMemo<ReturnType<typeof buildProductPreviewImagePlan>>(
    () => {
      if (!shot || !renderedShot) {
        return {
          requiredAssetIds: [],
          fallbackAssetIds: [],
          candidateAssetIds: assetIds,
            recentAnimationAssetIds: [],
          mouthFallbacks: [],
        };
      }
      const startedAt = previewDiagnosticNow();
      const plan = buildProductPreviewImagePlan(project, outputLayerId ? scopeShotForLayerExport(shot, outputLayerId).shot : shot, renderedShot);
      recordPreviewDuration('image-plan', startedAt, {
        timeMs: renderedShot.timeMs,
      });
      return plan;
    },
    [assetIds, outputLayerId, project, renderedShot, shot],
  );
  const expressionFallbacks = imagePlan.expressionFallbacks ?? [];
  const isExpressionFallbackFailure = useCallback((failure: StageImageResourceFailure): boolean =>
    imagePlan.expressionFallbacks?.some((rule) =>
      rule.partId === failure.partId && rule.sourceAssetId === failure.assetId,
    ) ?? false, [imagePlan]);
  const decodeFallbackAssetIds = [...imagePlan.mouthFallbacks, ...expressionFallbacks]
    .filter((rule) =>
      stageImageFailures.some(
        (failure) =>
          failure.partId === rule.partId &&
          failure.assetId === rule.sourceAssetId,
      ),
    )
    .flatMap((rule) => rule.fallbackAssetIds ?? ('fallbackAssetId' in rule ? [rule.fallbackAssetId] : []));
  const imageScope = {
    ...imagePlan,
    requiredAssetIds: [
      ...new Set([...imagePlan.requiredAssetIds, ...decodeFallbackAssetIds]),
    ],
  };
  const assets = useProductPreviewImages(projectRoot, project, imageScope, nextAssetIds, mediaSource?.image);
  const currentStageImageFailures = stageImageFailures.filter(
    (failure) =>
      imagePlan.requiredAssetIds.includes(failure.assetId) &&
      assets.urls[failure.assetId] === failure.sourceUrl,
  );
  const stageMouthFailureAssetIds = currentStageImageFailures
    .filter((failure) =>
      isProductPreviewMouthFallbackFailure(imagePlan, failure),
    )
    .map((failure) => failure.assetId);
  const failedExpressionAssetIds = [
    ...new Set([
      ...(assets.degradedAssetIds ?? []).filter((id) =>
        expressionFallbacks.some((rule) => rule.sourceAssetId === id),
      ),
      ...currentStageImageFailures.filter(isExpressionFallbackFailure).map((failure) => failure.assetId),
    ]),
  ];
  const failedVisualKey = JSON.stringify([...new Set([...failedExpressionAssetIds, ...stageMouthFailureAssetIds])].sort());
  const displayAssetUrls = useMemo(() => {
    const failedIds: string[] = JSON.parse(failedVisualKey);
    if (failedIds.length === 0) return assets.urls;
    const urls = { ...assets.urls };
    for (const id of failedIds) delete urls[id];
    return urls;
  }, [assets.urls, failedVisualKey]);
  const degradedAssetIds = [
    ...new Set([
      ...(assets.degradedAssetIds ?? []).filter((id) => !failedExpressionAssetIds.includes(id)),
      ...stageMouthFailureAssetIds,
    ]),
  ];
  const fatalAssetIds = [
    ...new Set([
      ...(assets.fatalAssetIds ?? []),
      ...currentStageImageFailures
        .filter(
          (failure) =>
            !isProductPreviewMouthFallbackFailure(imagePlan, failure) &&
            !isExpressionFallbackFailure(failure),
        )
        .map((failure) => failure.assetId),
    ]),
  ];
  const displayedShot = useMemo(
    () =>
      shot && renderedShot && degradedAssetIds.length > 0
        ? applyProductPreviewMouthFallback(
            project,
            shot,
            renderedShot,
            new Set(degradedAssetIds),
            imagePlan.resolvedVisualsByLayer,
          )
        : renderedShot,
    [degradedAssetIds.join('|'), imagePlan.resolvedVisualsByLayer, project, renderedShot, shot],
  );
  const previewDegraded =
    (degradedAssetIds.length > 0 || failedExpressionAssetIds.length > 0) &&
    (assets.status === 'ready' || assets.status === 'degraded');
  const handleInitialStageReady = useCallback((): void => {
    if (audition && auditionEpochRef.current !== auditionEpoch) return;
    if (
      initialStageReadyRef.current ||
      initialReadinessRef.current === 'error'
    ) {
      return;
    }
    initialStageReadyRef.current = true;
    initialReadinessRef.current = 'ready';
    setInitialReadiness('ready');
  }, [audition, auditionEpoch]);
  const handleInitialStageError = useCallback((): void => {
    if (audition && auditionEpochRef.current !== auditionEpoch) return;
    if (
      (!audition && handoffPhaseRef.current === 'active') ||
      initialReadinessRef.current === 'error'
    ) {
      return;
    }
    initialReadinessRef.current = 'error';
    setInitialReadiness('error');
    if (handoffPhaseRef.current !== 'active') setHandoffPhase('warming');
    pauseAtCurrentClock();
  }, [pauseAtCurrentClock, audition, auditionEpoch]);
  const handleImageResourceFailure = useCallback(
    (failure: StageImageResourceFailure): void => {
      if (audition && auditionEpochRef.current !== auditionEpoch) return;
      if (assets.urls[failure.assetId] !== failure.sourceUrl) return;
      setStageImageFailures((current) =>
        current.some(
          (item) =>
            item.partId === failure.partId &&
            item.assetId === failure.assetId &&
            item.sourceUrl === failure.sourceUrl,
        )
          ? current
          : [...current, failure],
      );
      if (isProductPreviewMouthFallbackFailure(imagePlan, failure) || isExpressionFallbackFailure(failure)) return;

      initialReadinessRef.current = 'error';
      setInitialReadiness('error');
      pauseAtCurrentClock();
      if (handoffPhaseRef.current !== 'active') {
        setHandoffPhase('warming');
      }
    },
    [assets.urls, imagePlan, isExpressionFallbackFailure, pauseAtCurrentClock, audition, auditionEpoch],
  );
  useEffect(() => {
    if (assets.status === 'error') {
      if (audition || handoffPhase !== 'active') handleInitialStageError();
      return;
    }
    if (initialReadiness !== 'preparing') return;
    if (shot === null) {
      if (assets.status === 'ready') handleInitialStageReady();
      return;
    }
    // A shot with no image layers has no browser image boundary to await; its
    // formal blank frame is already stable once the bounded asset read is
    // complete.
    if (assets.status === 'ready' && assetIds.length === 0 && renderedShot) {
      handleInitialStageReady();
    }
  }, [
    assetIds.length,
    assets.status,
    audition,
    handleInitialStageError,
    handleInitialStageReady,
    handoffPhase,
    initialReadiness,
    renderedShot,
    shot,
  ]);
  useEffect(() => {
    if (initialReadiness !== 'ready' || handoffPhase !== 'warming') return;
    return scheduleProductPreviewPaintFence(() => {
      if (handoffReadyNotifiedRef.current) return;
      handoffReadyNotifiedRef.current = true;
      setHandoffPhase((current) =>
        advanceProductPreviewHandoffPhase(current, 'paint-fence-passed'),
      );
      onHandoffReady();
    });
  }, [handoffPhase, initialReadiness, onHandoffReady]);
  useEffect(() => {
    if (handoffPhase !== 'ready' || !surfaceActive) return;
    setHandoffPhase((current) =>
      advanceProductPreviewHandoffPhase(current, 'surface-activated'),
    );
  }, [handoffPhase, surfaceActive]);
  useEffect(() => {
    if (handoffPhase !== 'warming') return;
    return scheduleProductPreviewWarmupStatus(() => {
      setShowWarmupStatus(true);
    });
  }, [handoffPhase]);
  useEffect(() => {
    if (
      !validateSoundAudition &&
      !initialAutoplayConsumedRef.current &&
      !playbackClockAnchorRef.current &&
      document.visibilityState === 'visible' &&
      previewSurfaceActive &&
      shouldStartProductPreviewAutoplay({
        autoPlay,
        autoplayConsumed: initialAutoplayConsumedRef.current,
        dataReady: initialReadiness === 'ready',
        durationMs: projectDurationMs(project),
        revealPhase: handoffPhase,
      })
    ) {
      const next = resolveProductPreviewTransportAction(
        timeMsRef.current,
        durationMs,
        { type: 'play' },
      );
      if (!next.playing || initialAutoplayRequestRef.current) return;
      initialAutoplayRequestRef.current = true;
      playbackStartPendingRef.current = true;
      setPlaybackStartPending(true);
      const requestId = ++playbackStartRequestRef.current;
      const clockGeneration = playbackClockGenerationRef.current;
      void audioController.prepareForPlayback(next.timeMs).then((preparation) => {
        initialAutoplayRequestRef.current = false;
        if (requestId === playbackStartRequestRef.current) {
          playbackStartPendingRef.current = false;
          setPlaybackStartPending(false);
        }
        if (preparation.reason === 'cancelled' ||
            requestId !== playbackStartRequestRef.current ||
            clockGeneration !== playbackClockGenerationRef.current ||
            initialAutoplayConsumedRef.current ||
            !previewSurfaceActive || document.visibilityState !== 'visible') return;
        const start = resolveProductPreviewTransportAction(
          timeMsRef.current,
          durationMsRef.current,
          { type: 'play' },
        );
        if (!start.playing) return;
        initialAutoplayConsumedRef.current = true;
        commitTransportState(start, window.performance.now());
      });
    }
  }, [
    autoPlay,
    validateSoundAudition,
    commitTransportState,
    durationMs,
    handoffPhase,
    initialReadiness,
    previewSurfaceActive,
    audioController.prepareForPlayback,
    project,
  ]);
  // A second use of the same Shot (even with the same character) owns a
  // different timeline interval. Only continuous playback inside one interval
  // may hold an older picture; a seek must await its own frame.
  const occurrenceKey = JSON.stringify([projectRoot, project.id, currentVersion, range,
    activeShotIndex, shot?.id, outputLayerId, auditionEpoch]);
  const pictureScope = useMemo(() => ({}), [occurrenceKey, project, seekRevision]);
  const pictureHost = useRef<HTMLDivElement | null>(null);
  const presented = useRef<object | null>(null);
  const handlePresented = useCallback(() => {
    presented.current = pictureScope;
    handleInitialStageReady();
    const pending = waitingPicture.current;
    if (pending?.scope !== pictureScope || pending.request !== playbackStartRequestRef.current) return;
    waitingPicture.current = null;
    playbackStartPendingRef.current = false;
    setPlaybackStartPending(false);
    applyTransportAction({ type: 'play' });
  }, [applyTransportAction, handleInitialStageReady, pictureScope]);
  const lastReadyVisual = useRef<{
    scope: object;
    assetUrls: typeof assets.urls;
    caption: typeof caption;
    captionStyle: typeof captionStyle;
    captions: typeof captions;
    overlayCaptions: typeof overlayCaptions;
    project: Project;
    projectRoot: string;
    range: ProductPreviewRange;
    outputLayerId?: string;
    evaluatedShot: NonNullable<typeof displayedShot>;
    degraded: boolean;
    camera?: CameraView;
  } | null>(null);
  useLayoutEffect(() => {
    if (
      (assets.status !== 'ready' && assets.status !== 'degraded') ||
      !displayedShot
    ) {
      return;
    }
    lastReadyVisual.current = {
      scope: pictureScope,
      assetUrls: displayAssetUrls,
      caption,
      captionStyle,
      captions,
      overlayCaptions,
      project,
      projectRoot,
      range,
      outputLayerId,
      evaluatedShot: displayedShot,
      degraded: previewDegraded,
      camera,
    };
  }, [
    assets.status,
    displayAssetUrls,
    caption,
    captionStyle,
    captions,
    overlayCaptions,
    project,
    projectRoot,
    range,
    outputLayerId,
    camera,
    displayedShot,
    previewDegraded,
    pictureScope,
  ]);
  const previous = assets.status === 'loading' ? lastReadyVisual.current : null;
  const heldVisual = playing && previous?.scope === pictureScope && presented.current === pictureScope && previous.project === project && previous.projectRoot === projectRoot &&
    previous.range === range && previous.outputLayerId === outputLayerId ? previous : null;
  const initialReadinessError =
    initialReadiness === 'error' ||
    assets.status === 'error' ||
    fatalAssetIds.length > 0;
  const previewVisualState = initialReadinessError
    ? 'error'
    : initialReadiness === 'preparing'
      ? 'preparing'
      : heldVisual
        ? 'holding'
        : previewDegraded
          ? 'degraded'
          : assets.status;
  const showAngleGrid = compareCurrentOccurrence && !initialReadinessError &&
    assets.status === 'ready' && !!renderedShot && !previewDegraded;
  const lastOccurrence = useRef(activeShotIndex);
  useLayoutEffect(() => {
    const crossed = lastOccurrence.current !== activeShotIndex;
    lastOccurrence.current = activeShotIndex;
    const pending = waitingPicture.current;
    if (pending && (!previewSurfaceActive || pending.scope !== pictureScope || initialReadinessError || showAngleGrid)) {
      commitTransportState({ playing: false, timeMs: displayedTimeMs, repositionAudio: false }, performance.now());
      return;
    }
    if (!playing || !playbackClockAnchorRef.current || !shot || showAngleGrid) return;
    if (!initialReadinessError && presented.current === pictureScope) return;
    // Replays may already have the exact decoded image. Only inspect the
    // current incoming stage on the first commit of an interval.
    if (!initialReadinessError && assets.status !== 'loading' &&
        (assetIds.length === 0 || pictureHost.current?.querySelector('[data-stage-display-ready="true"]'))) {
      presented.current = pictureScope;
      return;
    }
    // Freeze both clocks at the incoming edit, not at the time the image
    // happens to decode. The normal preparation path rechecks permission.
    const position = crossed && range === 'project'
      ? Math.max(projectPosition.shotStartMs, previewClip?.startMs ?? 0) : displayedTimeMs;
    commitTransportState({ playing: false, timeMs: position, repositionAudio: false }, performance.now());
    if (initialReadinessError || !previewSurfaceActive) return;
    waitingPicture.current = { scope: pictureScope, request: playbackStartRequestRef.current };
    playbackStartPendingRef.current = true;
    setPlaybackStartPending(true);
  }, [assetIds.length, assets.status, commitTransportState, displayedTimeMs, initialReadinessError,
    activeShotIndex, pictureScope, playing, previewClip, previewSurfaceActive, projectPosition.shotStartMs,
    range, shot, showAngleGrid]);
  const atEnd = durationMs > 0 && displayedTimeMs >= durationMs;
  const sourceRatio = project.width / project.height;
  const frameRatio = previewGeometry ? previewGeometry.width / previewGeometry.height : sourceRatio;
  const pan = 0.5 - (previewGeometry?.cropPosition ?? 0.5);
  const actorCrop = previewGeometry?.actorCrop;
  const displayGeometry = actualSize
    ? { width: project.width, height: project.height, maxWidth: 'none', maxHeight: 'none', flex: 'none' }
    : { aspectRatio: frameRatio, width: `min(100cqw, calc(100cqh * ${frameRatio}))`,
        '--preview-crop-x': `${actorCrop ? ((project.width - actorCrop.width) / 2 - actorCrop.x) / project.width * 100 : pan * (1 - Math.min(1, frameRatio / sourceRatio)) * 100}%`,
        '--preview-crop-y': `${actorCrop ? ((project.height - actorCrop.height) / 2 - actorCrop.y) / project.height * 100 : pan * (1 - Math.min(1, sourceRatio / frameRatio)) * 100}%`,
        '--preview-matte': previewGeometry?.background ?? '#000',
        '--preview-crop-width': `${(actorCrop ? project.width / actorCrop.width : Math.max(1, sourceRatio / frameRatio)) * 100}%`,
        '--preview-crop-height': `${(actorCrop ? project.height / actorCrop.height : Math.max(1, frameRatio / sourceRatio)) * 100}%` } as CSSProperties;
  useLayoutEffect(() => {
    recordPreviewDuration('overlay-render-to-commit', renderStartedAt, { timeMs });
  });
  recordPreviewDuration('overlay-render-pre-jsx', renderStartedAt, { timeMs });

  return (
    <div
      aria-label="产品预览"
      aria-modal={embedded ? undefined : previewSurfaceActive}
      className="product-preview-overlay"
      data-preview-playing={String(playing)}
      data-preview-output-layer={outputLayerId}
      data-embedded-preview={embedded}
      data-controls-hidden={fullscreen && controlsHidden}
      data-preview-range={range}
      data-speaker-focus={String(autoCameraEnabled)}
      data-preview-data-ready={String(initialReadiness === 'ready')}
      data-preview-degraded={String(previewDegraded)}
      data-preview-failed-asset-ids={JSON.stringify(fatalAssetIds)}
      data-preview-stage-failures={JSON.stringify(
        currentStageImageFailures.map(({ partId, assetId, sourceUrl, reason }) => ({
          partId,
          assetId,
          sourceUrl,
          reason,
        })),
      )}
      data-preview-readiness={initialReadiness}
      data-preview-handoff={handoffPhase}
      data-preview-reveal={revealPhase}
      data-preview-shot-id={shot?.id ?? ''}
      data-preview-time={evaluatedShot?.timeMs ?? 0}
      data-preview-project-time={displayedTimeMs}
      data-preview-surface={previewSurfaceActive ? 'active' : 'warming'}
      data-testid="product-preview-overlay"
      ref={overlayRef}
      role={embedded ? 'region' : 'dialog'}
      tabIndex={-1}
    >
      {!previewSurfaceActive && (showWarmupStatus || initialReadinessError) ? (
        <div
          aria-live="polite"
          className="product-preview-warmup-status"
          data-testid="product-preview-warmup-status"
          role="status"
        >
          <span>
            {initialReadinessError
              ? '预览首帧无法显示，编辑器保持不变。'
              : '正在准备预览…'}
          </span>
          <button
            className="product-preview-warmup-cancel"
            data-testid="product-preview-cancel"
            onClick={closePreview}
            type="button"
          >
            取消
          </button>
        </div>
      ) : null}
      <div className="product-preview-frame">
        {!embedded && <button
          aria-label="关闭预览"
          className="product-preview-close task4-hit-target"
          data-task4-core="preview-close"
          data-testid="product-preview-close"
          onClick={closePreview}
          title="关闭预览"
          type="button"
        >
          <X size={16} aria-hidden="true" />
        </button>}

        {shot === null ? (
          <div
            className="product-preview-empty"
            data-testid="product-preview-empty"
          >
            <strong>当前项目还没有可预览的镜头</strong>
            <span>请先在镜头管理中创建一个镜头，然后再打开产品预览。</span>
          </div>
        ) : (
          <>
            <div className="product-preview-player">
              {!embedded && <div
                className="product-preview-transport-meta"
                data-testid="product-preview-range"
              >
                {audition && (range === 'project' || soundAudition?.kind === 'voice-revision' || soundAudition?.kind === 'shot-audio') && <div className="product-preview-header-actions" aria-label={soundAudition?.kind === 'voice-revision' ? '本句原速试听' : soundAudition?.kind === 'listener-expression' ? '本次出场反应原速试演' : soundAudition ? '出场响点原速试演' : '未决演法原速试映'}>
                  <SegmentedTabs aria-label={soundAudition?.kind === 'voice-revision' ? '原版与换录候选' : soundAudition?.kind === 'listener-expression' ? '原版与反应候选' : soundAudition ? '同一时钟的响点方案' : '同一时钟的原版和三个候选'} options={audition.variants.map(row => ({ value: row.id, label: row.label }))}
                    value={auditionVersion} onChange={value => {
                      if (value === auditionVersion) return;
                      const at = pauseAtCurrentClock();
                      const nextWindow = soundAudition?.variants.find(row => row.id === value)?.window ?? soundAudition?.window;
                      if (nextWindow) {
                        // No fabricated tail when switching to a genuinely shorter recording.
                        const position = Math.max(nextWindow.startMs, Math.min(nextWindow.endMs - 1, at));
                        timeMsRef.current = position;
                        setTimeMs(position);
                      }
                      setSoundAuditionError('');
                      // Old candidate callbacks cannot finish the next candidate's readiness,
                      // even if the user switches A -> B -> A.
                      setAuditionEpoch(++auditionEpochRef.current);
                      initialStageReadyRef.current = false;
                      initialReadinessRef.current = 'preparing';
                      setInitialReadiness('preparing');
                      setStageImageFailures([]);
                      setAuditionVersion(value);
                    }} />
                  {soundAuditionError && <span role="alert">{soundAuditionError}</span>}
                  <span>{soundAudition ? '局部试听' : '未决试映'} · {audition.reason}；切版停在共同播放位置，超出该版时段时停在末尾。关闭不采纳。</span>
                </div>}
                {compared?.error && <span role="status">{compared.error}</span>}
                {comparison && range === 'project' && <div className="product-preview-header-actions" aria-label="同一表演的三版摄影">
                  <SegmentedTabs aria-label="共享播放头的三版" options={comparison.variants.map(row => ({ value: row.id, label: row.label }))}
                    value={currentVersion ?? ''} onChange={value => { setCutVersion(value); setCutNotice(''); }} />
                  <span>原时长 {comparison.durationMs} ms · 同一录音</span>
                  {lenses.length > 1 && <button type="button" aria-pressed={compareAngles} disabled={actualSize || initialReadiness !== 'ready'}
                    onClick={() => { setAngleComparisonError(false); setCompareAngles(value => !value); }}>
                    机位并看
                  </button>}
                  {compareAngles && !compareCurrentOccurrence && <span role="status">{angleComparisonError
                    ? '并看无法显示，已回到成片。' : '所选出镜的非转场部分可并看。'}</span>}
                  {onSceneCut && !compareCurrentOccurrence && <><select aria-label="要记录的机位" value={cutAngle}
                    onChange={event => setCutAngle(event.target.value as SceneAngle)}>
                    {Object.entries(SCENE_ANGLE_LABELS).map(([key, label]) => {
                      const available = comparison.variants.find(row => row.id === currentVersion)?.angles.includes(key as SceneAngle);
                      return <option key={key} value={key} disabled={!available}>{label}{!available ? '（缺机位）' : ''}</option>;
                    })}
                  </select><button type="button" disabled={!currentVersion || !comparison.variants.find(row => row.id === currentVersion)?.angles.includes(cutAngle) ||
                    projectPosition.occurrenceId !== comparison.occurrenceId || !!transition}
                    onClick={() => writeCut(cutAngle)}>写入当前帧机位</button></>}
                  {cutNotice && <span role="status">{cutNotice}</span>}
                </div>}
                {soundAudition?.kind !== 'voice-revision' && soundAudition?.kind !== 'shot-audio' && <SegmentedTabs
                  aria-label="预览范围"
                  className="product-preview-range-control"
                  onChange={(value) => switchPreviewRange(value as ProductPreviewRange)}
                  options={[
                    { value: 'project', label: '整个项目' },
                    ...(audition ? [] : [{ value: 'shot', label: '当前镜头' }]),
                  ]}
                  value={range}
                />}
                <div className="product-preview-header-actions">
                  {!draftProject && onExport && <button type="button" title="导出成片" aria-label="导出成片" onClick={() => onExport(range)}>
                    <Download size={16} aria-hidden="true" />
                  </button>}
                  <button type="button" title="实际大小" aria-label="实际大小" aria-pressed={actualSize} onClick={() => setActualSize(value => !value)}>
                    <Expand size={16} aria-hidden="true" />
                  </button>
                  <button type="button" title={fullscreen ? '退出全屏' : '全屏'} aria-label={fullscreen ? '退出全屏' : '全屏'} onClick={toggleFullscreen}>
                    {fullscreen ? <Minimize size={16} aria-hidden="true" /> : <Maximize size={16} aria-hidden="true" />}
                  </button>
                {!shot?.camera && <button
                  aria-pressed={autoCameraEnabled}
                  className="product-preview-speaker-focus"
                  data-testid="product-preview-speaker-focus"
                  onClick={() => onAutoCameraChange(!autoCameraEnabled)}
                  type="button"
                >
                  自动运镜
                </button>}
                </div>
              </div>}
              <div className="product-preview-stage-scroll" data-actual-size={actualSize} tabIndex={actualSize ? 0 : undefined}>
              <div
                key={occurrenceKey}
                className="product-preview-stage"
                data-preview-image-source="bounded-original"
                data-preview-stage-fit="contain"
                style={showAngleGrid ? undefined : transition ? { ...displayGeometry, position: 'relative' } : displayGeometry}
                data-angle-comparison={showAngleGrid || undefined}
                data-output-fit={previewGeometry?.fit}
                data-output-transparent={previewGeometry?.transparent}
                data-manual-camera={shot?.camera?.mode === 'manual' || shot?.camera?.mode === 'hybrid' ? 'true' : undefined}
                data-preview-visual-state={previewVisualState}
              >
                {initialReadinessError ? (
                  assets.status === 'error' ? (
                    <div
                      className="product-preview-message product-preview-warning"
                      data-testid="product-preview-asset-warning"
                    >
                      <strong>部分素材无法预览</strong>
                      <span>
                        有 {assets.missingCount} 个图片素材无法读取，请在项目素材库中重新导入或刷新后再试。
                      </span>
                    </div>
                  ) : (
                    <div
                      className="product-preview-message product-preview-warning"
                      data-testid="product-preview-stage-warning"
                    >
                      <strong>预览首帧无法显示</strong>
                      <span>请检查项目图片素材后重试。</span>
                    </div>
                  )
                ) : assets.status === 'ready' && renderedShot && !previewDegraded ? (
                  showAngleGrid ? <div className="product-preview-angle-grid" aria-label="同一画格的可用机位"
                    style={{ gridTemplateColumns: `repeat(${lenses.length === 4 ? 2 : lenses.length}, minmax(0, 1fr))`,
                      gridAutoRows: 'minmax(0, 1fr)' }}>
                    {lenses.map(({ angle, cameraAt }) => <section key={angle} aria-label={SCENE_ANGLE_LABELS[angle]}>
                      <div className="product-preview-angle-stage">
                        <CanvasStage assetUrls={assets.urls} evaluatedShot={renderedShot} precomputedVisuals={imagePlan.resolvedVisualsByLayer} camera={cameraAt(sampledShotTimeMs)}
                          caption={caption} captionStyle={captionStyle} captions={captions}
                          preferDirectCanvas
                          project={project} suppressDebugAttrs={playing} onError={() => setAngleComparisonError(true)}
                          onImageResourceFailure={handleImageResourceFailure} />
                      </div>
                      {onSceneCut ? <button type="button" onClick={() => writeCut(angle)}>切到{SCENE_ANGLE_LABELS[angle]}</button>
                        : <span>{SCENE_ANGLE_LABELS[angle]}</span>}
                    </section>)}
                  </div> : <>
                    {outgoing && transitionWeights && <div style={{ position: 'absolute', inset: 0,
                      background: transitionWeights.fill ?? 'transparent', pointerEvents: 'none' }}>
                      <div style={{ position: 'absolute', inset: 0, opacity: transitionWeights.from }}>
                        <CanvasStage key={audition ? 'outgoing:' + auditionEpoch : undefined} assetUrls={assets.urls} evaluatedShot={outgoing.evaluated} camera={outgoing.camera} caption={null}
                          captions={outgoingEditorialCaptions ?? outgoing.captions} preferDirectCanvas project={project} suppressDebugAttrs={playing} onError={handleInitialStageError} />
                      </div>
                    </div>}
                    <div ref={pictureHost} className={transitionWeights ? 'product-preview-incoming' : undefined}
                      style={transitionWeights ? { position: 'absolute', inset: 0, '--picture-opacity': transitionWeights.to,
                      '--picture-clip': transitionWeights.wipe === null ? undefined : transition?.direction === 'right'
                        ? `inset(0 0 0 ${100 - transitionWeights.wipe * 100}%)`
                        : `inset(0 ${100 - transitionWeights.wipe * 100}% 0 0)` } as CSSProperties : { display: 'contents' }}>
                    <CanvasStage
                      key={audition ? auditionEpoch : undefined}
                      layerEffectPreview={layerEffectPreview}
                      assetUrls={assets.urls}
                      prewarmAssetIds={playing && previewSurfaceActive
                        ? imagePlan.candidateAssetIds.slice(0, MAX_ACTIVE_PREVIEW_CANDIDATE_CACHE)
                        : []}
                      camera={camera}
                      caption={caption}
                      captionStyle={captionStyle}
                      captions={captions}
                      overlayCaptions={overlayCaptions}
                      evaluatedShot={renderedShot}
                      precomputedVisuals={imagePlan.resolvedVisualsByLayer}
                      onDisplayReady={presented.current === pictureScope ? undefined : handlePresented}
                      onError={handleInitialStageError}
                      onImageResourceFailure={handleImageResourceFailure}
                      onReady={
                        initialReadiness === 'preparing'
                          ? handleInitialStageReady
                          : undefined
                      }
                      preferDirectCanvas
                      project={project}
                      suppressDebugAttrs={playing}
                      previewDirtyRectScope={incrementalPreview && previewSurfaceActive ? project.id + ':' + renderedShot.shotId : undefined}
                    />
                    </div>
                    {(assets.optionalFailedAssetIds?.length ?? 0) > 0 ? (
                      <div
                        className="product-preview-message product-preview-warning"
                        data-testid="product-preview-optional-warning"
                      >
                        <strong>部分候选素材未能预加载</strong>
                        <span>切换到对应画面时仍会按需检查这些素材。</span>
                      </div>
                    ) : null}
                  </>
                ) : previewDegraded && displayedShot ? (
                  <>
                    <CanvasStage
                      key={audition ? auditionEpoch : undefined}
                      layerEffectPreview={layerEffectPreview}
                      assetUrls={displayAssetUrls}
                      camera={camera}
                      caption={caption}
                      captionStyle={captionStyle}
                      captions={captions}
                      overlayCaptions={overlayCaptions}
                      degraded
                      evaluatedShot={displayedShot}
                      onDisplayReady={presented.current === pictureScope ? undefined : handlePresented}
                      onError={handleInitialStageError}
                      onImageResourceFailure={handleImageResourceFailure}
                      preferDirectCanvas
                      project={project}
                      suppressDebugAttrs={playing}
                    />
                    <div
                      className="product-preview-message product-preview-warning"
                      data-testid={degradedAssetIds.length > 0
                        ? 'product-preview-mouth-degraded-warning'
                        : 'product-preview-expression-degraded-warning'}
                    >
                      {degradedAssetIds.length > 0 ? (
                        <>
                          <strong>嘴型素材不可用，已显示当前表情</strong>
                          <span>修复嘴型素材后，预览会恢复到目标嘴型。</span>
                        </>
                      ) : (
                        <strong>表情素材不可用，已显示原脸。</strong>
                      )}
                    </div>
                    {(assets.optionalFailedAssetIds?.length ?? 0) > 0 ? (
                      <div
                        className="product-preview-message product-preview-warning"
                        data-testid="product-preview-optional-warning"
                      >
                        <strong>部分候选素材未能预加载</strong>
                        <span>切换到对应画面时仍会按需检查这些素材。</span>
                      </div>
                    ) : null}
                  </>
                ) : heldVisual ? (
                  <CanvasStage
                    layerEffectPreview={layerEffectPreview}
                    assetUrls={heldVisual.assetUrls}
                    camera={heldVisual.camera}
                    caption={heldVisual.caption}
                    captionStyle={heldVisual.captionStyle}
                    captions={heldVisual.captions}
                    overlayCaptions={heldVisual.overlayCaptions}
                    degraded={heldVisual.degraded}
                    evaluatedShot={heldVisual.evaluatedShot}
                    preferDirectCanvas
                    project={project}
                  />
                ) : assets.status === 'loading' ? (
                  <div
                    className="product-preview-message"
                    data-testid="product-preview-loading"
                  >
                    <strong>预览素材加载中</strong>
                    <span>正在读取当前镜头需要的图片素材。</span>
                  </div>
                ) : displayedShot ? (
                  <CanvasStage
                    layerEffectPreview={layerEffectPreview}
                    assetUrls={displayAssetUrls}
                    camera={camera}
                    caption={caption}
                    captionStyle={captionStyle}
                    captions={captions}
                    overlayCaptions={overlayCaptions}
                    degraded={previewDegraded}
                    evaluatedShot={displayedShot}
                    preferDirectCanvas
                    project={project}
                  />
                ) : null}
              </div>

              </div>
              <div className="product-preview-transport">
                <div
                  aria-label="产品预览播放控制"
                  className="product-preview-controls"
                >
                  <button
                    aria-label={playing || playbackStartPending ? '暂停' : '播放'}
                    aria-pressed={playing}
                    className="product-preview-icon-button task4-hit-target"
                    data-task4-core={
                      playing ? 'preview-pause' : 'preview-play'
                    }
                    data-testid="product-preview-play-pause"
                    disabled={
                      durationMs <= 0 ||
                      !previewSurfaceActive ||
                      !canStartProductPreviewPlayback(
                        initialReadiness === 'ready',
                        handoffPhase,
                      ) ||
                      (!playing && atEnd)
                    }
                    onClick={() =>
                      applyTransportAction({
                        type: playbackClockAnchorRef.current || playbackStartPendingRef.current
                          ? 'pause'
                          : 'play',
                      })
                    }
                    title={playing || playbackStartPending ? '暂停' : '播放'}
                    type="button"
                  >
                    {playing || playbackStartPending ? (
                      <span
                        aria-hidden="true"
                        className="product-preview-icon"
                        data-testid="product-preview-pause"
                      >
                        <Pause size={16} />
                      </span>
                    ) : (
                      <span
                        aria-hidden="true"
                        className="product-preview-icon"
                        data-testid="product-preview-play"
                      >
                        <Play size={16} />
                      </span>
                    )}
                  </button>
                  <button
                    aria-label="停止"
                    className="product-preview-icon-button task4-hit-target"
                    data-task4-core="preview-stop"
                    data-testid="product-preview-stop"
                    disabled={
                      durationMs <= 0 ||
                      !previewSurfaceActive ||
                      !canStartProductPreviewPlayback(
                        initialReadiness === 'ready',
                        handoffPhase,
                      )
                    }
                    onClick={() => applyTransportAction({ type: 'stop' })}
                    title="停止"
                    type="button"
                  >
                    <span aria-hidden="true" className="product-preview-icon">
                      <Square size={16} />
                    </span>
                  </button>
                  <button
                    aria-label="重播"
                    className="product-preview-icon-button task4-hit-target"
                    data-task4-core="preview-replay"
                    data-testid="product-preview-replay"
                    disabled={
                      durationMs <= 0 ||
                      !previewSurfaceActive ||
                      !canStartProductPreviewPlayback(
                        initialReadiness === 'ready',
                        handoffPhase,
                      )
                    }
                    onClick={() => applyTransportAction({ type: 'replay' })}
                    title="重播"
                    type="button"
                  >
                    <span aria-hidden="true" className="product-preview-icon">
                      <RotateCcw size={16} />
                    </span>
                  </button>
                  <button aria-label="首帧" title="首帧" type="button" onClick={() => applyTransportAction({ type: 'seek', timeMs: 0 })}><SkipBack size={16} /></button>
                  <button aria-label="前一帧" title="前一帧" type="button" onClick={() => stepFrame(-1)}><StepBack size={16} /></button>
                  <button aria-label="后一帧" title="后一帧" type="button" onClick={() => stepFrame(1)}><StepForward size={16} /></button>
                  <button aria-label="末帧" title="末帧" type="button" onClick={() => applyTransportAction({ type: 'seek', timeMs: durationMs })}><SkipForward size={16} /></button>
                  {!validateSoundAudition && <button aria-label="循环" title="循环" aria-pressed={loop} type="button" onClick={() => setLoop(value => !value)}><Repeat size={16} /></button>}
                  <select aria-label="播放倍速" disabled={!!soundAudition} value={playbackRate} onChange={event => {
                    const now = performance.now();
                    const anchor = playbackClockAnchorRef.current;
                    const rate = Number(event.target.value);
                    playbackRateRef.current = rate;
                    setPlaybackRate(rate);
                    if (anchor) commitTransportState({
                      timeMs: resolveProductPreviewClockTime(anchor, now, durationMs).timeMs,
                      playing: true, repositionAudio: true,
                    }, now);
                  }}>
                    {[0.25, 0.5, 1, 1.5, 2].map(rate => <option key={rate} value={rate}>{rate}×</option>)}
                  </select>
                  <button aria-label={muted ? '取消静音' : '静音'} title={muted ? '取消静音' : '静音'} aria-pressed={muted} type="button" onClick={() => setMuted(value => !value)}>
                    {muted ? <VolumeX size={16} /> : <Volume2 size={16} />}
                  </button>
                  <input type="range" className="product-preview-volume" aria-label="预览音量" min={0} max={1} step={0.01} value={volume} onChange={event => {
                    setVolume(Number(event.target.value));
                    setMuted(false);
                  }} />
                </div>
                <div className="product-preview-seek">
                {!soundAudition && range === 'project' && durationMs > 0 && <div className="product-preview-segments" aria-label="按镜头跳转">
                  {(() => {
                    let start = 0;
                    return project.shots.map((candidate, index) => {
                      const time = start;
                      start += candidate.durationMs;
                      return <button type="button" key={candidate.id} style={{ flexGrow: candidate.durationMs }}
                        aria-label={`跳到镜头 ${index + 1}：${candidate.name}`} title={candidate.name}
                        aria-current={candidate.id === shot.id ? 'true' : undefined}
                        onClick={() => applyTransportAction({ type: 'seek', timeMs: time })} />;
                    });
                  })()}
                </div>}
                <input
                  aria-label="产品预览进度"
                  className="product-preview-scrubber"
                  data-testid="product-preview-scrubber"
                  max={auditionWindow ? auditionWindow.endMs - 1 : durationMs}
                  min={auditionWindow?.startMs ?? 0}
                  onChange={(event) => {
                    applyTransportAction({
                      type: 'seek',
                      timeMs: Number(event.target.value),
                    });
                  }}
                  step={1}
                  type="range"
                  value={displayedTimeMs}
                />
                </div>
                <span
                  className="product-preview-timecode"
                  data-testid="product-preview-timecode"
                >
                  {activeShotIndex !== null && activeShotIndex >= 0
                    ? `镜头 ${activeShotIndex + 1} / ${spans?.length ?? project.shots.length} · `
                    : ''}
                  <input aria-label="跳转时间码" aria-invalid={timecodeInvalid} title="分:秒.毫秒，按 Enter 跳转"
                    value={timecodeDraft ?? formatProductPreviewTimecode(displayedTimeMs)}
                    onChange={event => { setTimecodeDraft(event.target.value); setTimecodeInvalid(false); }}
                    onBlur={() => { setTimecodeDraft(null); setTimecodeInvalid(false); }}
                    onKeyDown={event => {
                      if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
                      const target = parseProductPreviewTimecode(event.currentTarget.value);
                      if (target === null || target > durationMs) { setTimecodeInvalid(true); return; }
                      setTimecodeDraft(null);
                      applyTransportAction({ type: 'seek', timeMs: target });
                    }} /> /{' '}
                  {formatProductPreviewTimecode(durationMs)}
                </span>
              </div>
            </div>

            {audioWarning ? (
              <p
                className="product-preview-hint product-preview-warning"
                data-testid="product-preview-audio-warning"
                title={audioWarning}
                role="status"
              >
                {audioWarning}
              </p>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
