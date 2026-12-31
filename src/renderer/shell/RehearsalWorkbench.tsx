import { isAutomaticSpeechDisabled, SPEECH_ARRANGEMENT_LABELS, SpeechArrangementSchema } from '../../domain/models/speechPerformance';
import { resolveDialogueSpeakerLayer } from '../../domain/selectors/dialogue-speaker';
import { AssetReplacementRehearsalControls } from './AssetReplacementRehearsalControls';
import type { StoryLocation } from '../../domain/models/editorialStoryLocation';
import { EditorialStorySearch } from './EditorialStorySearch';
import { stableReceiptJson } from '../../domain/scene/stable-receipt-json';
import { isReviewMarkOnlyChange, locateRetainedReviewPicture } from '../../domain/services/ReviewMarkService';
import type { OcclusionPictureReference } from '../../domain/models/reviewMark';
import { locateComicChoiceHistory } from '../../shared/rehearsal-comic-history';
import { EnsembleRhythmRehearsalControls } from './EnsembleRhythmRehearsalControls';
import { ComicArtworkChoiceControls } from './ComicArtworkChoiceControls';
import { ANY_EVENT_TYPE_LABEL } from '../../domain/services/TimelineEventBatchService';
import { locateRehearsalDeferredBeat } from '../../domain/services/RehearsalAdoption';
import { MAX_REHEARSAL_VARIANT_OPERATIONS, RehearsalAdoptionTargetSchema, RehearsalDeferredBeatSchema, RehearsalRequiredCueSchema, type RehearsalDeferredBeat, type RehearsalDraft } from '../../shared/desktop-automation-rehearsal-api';
import { DurableRepairStopSchema } from '../../shared/rehearsal-repair-api';
import { editorialContinuityChoices, editorialContinuityDetailChoices, editorialReviewOccurrences, editorialReviewTargets, directorReviewOccurrences, liveDirectorKeyOccurrences, locateLiveEditorialReview, saveIntentionalAirborne, saveIntentionalDeformation, type LiveDirectorKeyOccurrence } from '../../shared/rehearsal-editorial-observation';
import { directorMotionKeyLocator, type DirectorReviewLocation } from '../../shared/desktop-automation-director-api';
import { editorialClock, editorialSequence } from '../../domain/selectors/editorialClock';
import { VoiceAuditionControls } from './VoiceAuditionControls';
import type { buildVoiceAudition, findVoiceSamples } from '../../domain/services/VoiceAudition';
import { AnimatedContactComparisonControls } from './AnimatedContactComparisonControls';
import { ComicBeatControls, type ComicListenerObservationGroup } from './ComicBeatControls';
import { comicListenerOccurrenceObservation } from '../../domain/services/ComicListenerOccurrenceService';
import { comicListenerEnsembleObservation } from '../../domain/services/ComicPerfCueService';
import { editorialTimeForSource } from '../../domain/selectors/editorialTiming';
import { MAX_OBSERVATION_SAMPLES, MAX_PROJECT_REHEARSAL_FRAMES } from '../../shared/desktop-frame-observation';
import { DirectorIntentControls } from './DirectorIntentControls';
import { ShotArtworkReturnControls } from './ShotArtworkReturnControls';
import { auditBoneLocation, matchesAuditNoteSource } from '../../domain/services/rehearsalObservationAudit';
import { BatchGridControls } from './BatchGridControls';
import { CastingAuditionControls, type CastingAuditionReceipt } from './CastingAuditionControls';
import type { EditorialReviewClue, RehearsalAuditLocator } from '../../shared/rehearsal-observation-audit';
import { ReferencePhaseControls } from './ReferencePhaseControls';
import { ImpactReworkControls, type ImpactReworkEntry } from './ImpactReworkControls';
import type { RepairAttempt, RepairScope } from '../../shared/rehearsal-repair-api';
import { FootContactRehearsalControls } from './FootContactRehearsalControls';
import { faceRepairTargetsAt } from '../../domain/services/RehearsalFaceRepairPolicy';
import { ActorStanceRehearsalControls } from './ActorStanceRehearsalControls';
import { type ComponentProps, type Dispatch, type SetStateAction, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { z } from 'zod';
import { SilhouetteObservationControls } from './SilhouetteObservationControls';
import { RehearsalObservationControls, type ContactJump, type ObservedContactTarget } from './RehearsalObservationControls';
import { DirectorSelectionHistory } from './DirectorSelectionHistory';
import type { DirectorReceiptChecks } from './directorReceiptChecks';
import { exportFrameIndexAtOrAfter, frameIndexForTimeMs, frameTimeMs, lastValidFrameTime } from '../../domain/timeline/frame-grid';
import type { Shot } from '../../domain/models/shot';
import type { RehearsalSelector } from '../../domain/models/shotTake';
import type { Project } from '../../domain/models/project';
import { timelineUiStore, useTimelineCurrentTime } from '../features/timeline/timelineUiStore';
import type { DesktopRehearsalSchema, DesktopRehearsalOperationSchema } from '../../shared/desktop-automation-api';
import { Button, useConfirmDialog } from '../ui';
import './rehearsal-workbench.css';
import { editorProjectStore, type EditorProjectSnapshot } from '../stores/EditorProjectStore';
import { selectionStore } from '../stores/selectionStore';
import { audioClipSelectionStore } from '../stores/audioClipSelectionStore';
import { dialogueSelectionStore } from '../stores/dialogueSelectionStore';
import { shotStore } from '../stores/shotStore';
import { selectCameraTimelineTarget } from '../features/timeline/cameraTimelineSelection';
import { footContactObservation } from '../../domain/services/FootContactAlignment';

type Command = z.infer<typeof DesktopRehearsalSchema>;
type Action = Command['action'];
type ImpactItem = { label: string; beforeMs?: number; afterMs?: number };
type Candidate = { id: string; label: string; version: number; changed: number; paths?: RehearsalSelector[][]; directEdits?: ImpactItem[]; followingEffects?: ImpactItem[]; fixedSoundTimings?: { label: string; atMs: number }[]; historicalOnly?: true; alreadyPresent?: true; castingOnly?: true; sharedImpact?: { affectedShotIds: string[] } };
type RepairCause = RepairAttempt['cause'];
type RepairOutcome = { cause: RepairCause; attempt: RepairAttempt; status: 'candidate' | 'failed' | 'stopped' | 'unknown'; message: string };
const repairCauseLabels: Record<RepairCause, string> = { ground: '试校地面', 'alternate-support': '试换支点' };
function makeRepairAttempt(motion: Pick<RepairAttempt, 'heelLiftDeg' | 'delayFrames'>, cause: RepairCause, groundLocalYOffset: number): RepairAttempt {
  return { ...motion, cause, ...(cause === 'ground' && groundLocalYOffset && { groundLocalYOffset }) };
}
function sameRepairAttempt(a: RepairAttempt, b: RepairAttempt) {
  return a.cause === b.cause && a.heelLiftDeg === b.heelLiftDeg && a.delayFrames === b.delayFrames &&
    (a.groundLocalYOffset ?? 0) === (b.groundLocalYOffset ?? 0);
}
function trustedAttemptCount(value: unknown, minimum: number, maximum: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum && value <= maximum;
}

export type ActorStanceDraft = {
  shotId: string; setId: string; candidate: Candidate;
  basis: EditorProjectSnapshot; instanceId: number; previewed: boolean;
};
const impactLabel = ({ label, beforeMs, afterMs }: ImpactItem) =>
  beforeMs !== undefined && afterMs !== undefined && beforeMs !== afterMs ? `${label} ${beforeMs} → ${afterMs} ms` : label;
function candidateImpactDetails(candidate: Candidate) {
  return Boolean(candidate.followingEffects?.length || candidate.fixedSoundTimings?.length) && <details>
    <summary>直接修改与联动</summary>
    <div>直接修改：{candidate.directEdits?.map(impactLabel).join('；') || '无'}</div>
    <div>联动：{candidate.followingEffects?.map(impactLabel).join('；') || '无'}</div>
    {!!candidate.fixedSoundTimings?.length && <div>时点不变：{candidate.fixedSoundTimings.map(item => `${item.label} · ${item.atMs} ms`).join('；')}</div>}
  </details>;
}
type PickDetail = {
  path: RehearsalSelector[];
  before?: unknown; current?: unknown; after?: unknown;
  beforePresent: boolean; currentPresent: boolean; afterPresent: boolean; targetPresent: boolean;
};
type PickRow = { key: string; candidate: Candidate; change: PickDetail };
type Comparison = { setId: string; revision: number; rows: PickRow[] };
const scopeLabels: Record<string, string> = {
  name: '名称', layers: '画面', camera: '运镜', timelineEvents: '动作事件', audioClips: '音轨',
  dialogues: '对白', dialogueAnchors: '对白锚点', text: '文本', tracks: '轨道',
  startMs: '起点', endMs: '终点', rotationDeg: '转角', x: '横向位置', y: '纵向位置',
};
function pickValue(value: unknown, present: boolean, missing = '空') {
  if (!present) return missing;
  if (typeof value === 'string') return value.slice(0, 60);
  if (typeof value === 'number') return String(value);
  if (typeof value === 'boolean') return value ? '开启' : '关闭';
  if (value && typeof value === 'object') {
    if ('name' in value && typeof value.name === 'string') return value.name.slice(0, 60);
    if ('text' in value && typeof value.text === 'string') return value.text.slice(0, 60);
    if ('timeMs' in value && typeof value.timeMs === 'number') return 'F' + frameIndexForTimeMs(value.timeMs);
  }
  return '有内容 · 可预览';
}
function pickLabel(path: RehearsalSelector[]) {
  const fields = path.flatMap(selector => 'timeMs' in selector ? ['F' + frameIndexForTimeMs(selector.timeMs)] :
    'field' in selector && scopeLabels[selector.field] ? [scopeLabels[selector.field]] : []);
  return fields.join(' · ') || '局部改动';
}
type Draft = { id: string; source: NonNullable<Extract<Action, { kind: 'discard-draft' }>['expectedSource']>; label: string; shotIds: string[]; retainedForConfirmation: boolean; pinnedImageCount: number; pinnedAudioCount?: number; pinnedVideoCount?: number;
  liveComicCue?: boolean; comicChoiceHistory?: RehearsalDraft['comicChoiceHistory']; comicChoiceConfirmed?: RehearsalDraft['comicChoiceConfirmed']; comicChoiceMissingImagesAtRetention?: string[] };
type SequenceRow = { setId: string; receiptId: string; label: string; goal: string; shotIds: string[];
  completed: number; total: number; paused?: true; reusablePrefix: number; reusableSteps?: number; continuable: boolean;
  requiresNewPlan?: true; conflictStep?: number; failure?: { step: number; operation: string; message: string } };
type SequenceProgress = { setId: string; revision: number; status: string; completed: number; total: number;
  candidate?: Candidate; failure?: { step: number; message: string }; readOnly?: true };
export type SequenceRun = { planId: string; revision: number; session: Command['session']; shotIds: string[]; progress?: SequenceProgress };
const PAGE_SIZE = 20;
type Run = (action: Action) => Promise<Record<string, unknown>>;

export function RehearsalWorkbench({ projectId, shot, characters, assets, shots, revision, visible, targetFollowingDisabled, onClose, receiptChecks, deliveryDraftId, impactEntry, onImpactPreview, onEditorialPreview, onOccurrenceReview, storyHistory, onStoryHistory, onClearStoryHistory, stanceDrafts = [], setStanceDrafts, sequenceRun, setSequenceRun }: {
  projectId: string; shot: Shot; characters: Project["characters"]; assets: Project["assets"]; shots: Project['shots']; revision: number; visible: boolean; targetFollowingDisabled?: boolean; onClose: () => void; receiptChecks: DirectorReceiptChecks; deliveryDraftId?: string;
  impactEntry?: ImpactReworkEntry; onImpactPreview?: (project: Project, shotId: string) => boolean;
  storyHistory?: StoryLocation; onStoryHistory?: (target: StoryLocation, revision: number) => boolean; onClearStoryHistory?: () => void;
  onEditorialPreview?: (project: Project, shotId: string, timeMs: number) => boolean;
  onOccurrenceReview?: (picture: OcclusionPictureReference, instanceId: number, currentRevision: number) => boolean;
  stanceDrafts?: ActorStanceDraft[]; setStanceDrafts?: Dispatch<SetStateAction<ActorStanceDraft[]>>;
  sequenceRun?: SequenceRun; setSequenceRun?: Dispatch<SetStateAction<SequenceRun | undefined>>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const discardOpener = useRef<HTMLButtonElement | null>(null);
  const { requestConfirm, confirmDialog } = useConfirmDialog();
  const [session, setSession] = useState<Command['session']>();
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [sequenceList, setSequenceList] = useState<{ revision: number; session: Command['session']; visibilityEpoch: number;
    rows: SequenceRow[]; unreadable: number }>();
  const [offset, setOffset] = useState(0);
  const [total, setTotal] = useState(0);
  const [unreadable, setUnreadable] = useState(0);
  const [setId, setSetId] = useState<string>();
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [observedSetId, setObservedSetId] = useState<string>();
  const [comicObservation, setComicObservation] = useState<ComicListenerObservationGroup>();
  const registerComicObservation = useCallback((group: ComicListenerObservationGroup | undefined) => {
    setComicObservation(group);
    // Opening a new comic group or choosing a local member is an explicit
    // observation action, not a permanent override of the workbench owner.
    if (group) setObservedSetId(group.setId);
  }, []);
  const [repair, setRepair] = useState<{ scope: RepairScope; motion: Pick<RepairAttempt, 'heelLiftDeg' | 'delayFrames'>;
    attempts: number; attemptsUnconfirmed?: boolean; outcomes?: RepairOutcome[]; successfulAttempts?: RepairAttempt[]; stopped?: boolean; reviewed?: string; previewed?: ReadonlyMap<string, { version: number; revision: number }> }>();
  const [repairReadOnly, setRepairReadOnly] = useState(false);
  const [groundLocalYOffset, setGroundLocalYOffset] = useState(0);
  const [audition, setAudition] = useState<CastingAuditionReceipt>();
  const currentTimeMs = useTimelineCurrentTime();
  const parts = shot.layers.flatMap(layer => {
    if (layer.locked || layer.source.kind !== 'character') return [];
    const source = layer.source;
    const actor = characters.find(character => character.id === source.characterId);
    return actor?.mode === 'adaptive-parts' ? actor.parts.map(part => ({
      key: layer.id + ':' + part.partId, layerId: layer.id, partId: part.partId, label: layer.name + ' / ' + (part.displayName || '部件'),
    })) : [];
  });
  const [dialogueId, setDialogueId] = useState(shot.dialogues[0]?.id ?? '');
  const selectedDialogue = shot.dialogues.find(row => row.id === dialogueId);
  const arrangementTarget = useRef({ shotId: shot.id, dialogueId });
  useLayoutEffect(() => { arrangementTarget.current = { shotId: shot.id, dialogueId }; }, [shot.id, dialogueId]);
  const selectedPart = parts.find(row => row.key === dialogueId);
  const contacts = shot.timelineMarkers?.filter(marker => marker.footContact) ?? [];
  const selectedContact = contacts.find(row => row.id === dialogueId);
  const [text, setText] = useState(selectedDialogue?.text ?? shot.name);
  const [label, setLabel] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState(false);
  const [comparison, setComparison] = useState<Comparison>();
  const running = useRef(false);
  const [selectedPicks, setSelectedPicks] = useState<string[]>([]);
  const [partialCandidateId, setPartialCandidateId] = useState<string>();
  const [reviewAppearance, setReviewAppearance] = useState<{ candidateId: string; version: number; revision: number; instanceId: number; sequenceId: string; occurrenceId: string; shotId: string }>();
  const currentScope = useRef({ revision, session, visible, visibilityEpoch: 0 });
  useLayoutEffect(() => () => { currentScope.current = { ...currentScope.current, visible: false }; }, []);
  useLayoutEffect(() => {
    const previous = currentScope.current;
    currentScope.current = { revision, session, visible,
      visibilityEpoch: previous.visibilityEpoch + (visible === previous.visible ? 0 : 1) };
  }, [revision, session, visible]);
  const inputNumber = Number(text);
  const validInput = Boolean(text.trim()) &&
    (!selectedPart || Number.isFinite(inputNumber)) &&
    (!selectedContact || Number.isSafeInteger(inputNumber) && inputNumber >= 0 && frameTimeMs(inputNumber) < shot.durationMs);
  const followBoneGroups = shot.layers.flatMap(layer => {
    if (layer.source.kind !== 'character') return [];
    const { characterId } = layer.source;
    const actor = characters.find(candidate => candidate.id === characterId);
    if (actor?.mode !== 'adaptive-parts' || !actor.bones?.length) return [];
    return [{ label: layer.name, key: layer.id, bones: actor.bones.map((bone, index) => ({
      layerId: layer.id, boneId: bone.id, key: layer.id + ':' + bone.id,
      label: bone.name || bone.semanticSlot || '骨点 ' + (index + 1),
    })) }];
  });
  const frameCount = exportFrameIndexAtOrAfter(shot.durationMs);
  const currentFrame = Math.min(frameCount - 1, frameIndexForTimeMs(currentTimeMs));
  const currentSnapshot = editorProjectStore.getSnapshot();
  const currentProject = currentSnapshot?.project;
  const instanceId = editorProjectStore.getProjectInstanceId();
  const openStances = stanceDrafts.filter(draft => draft.instanceId === instanceId && draft.basis.project.id === projectId);
  function checkedStance(draft: ActorStanceDraft) {
    return draft.shotId === shot.id && draft.basis === editorProjectStore.getSnapshot() &&
      draft.instanceId === editorProjectStore.getProjectInstanceId();
  }
  // Keep each valid set's observation alive while its controls are hidden.
  // The set owns its accepted job and cancellation, not the currently shown tab.
  const liveStances = openStances.filter(checkedStance);
  const liveComicObservation = comicObservation?.revision === revision ? comicObservation : undefined;
  const observationGroups = [
    ...(setId && candidates.length ? [{ setId, candidates }] : []),
    ...liveStances.map(draft => ({ setId: draft.setId, candidates: [draft.candidate] })),
    ...(liveComicObservation ? [{ setId: liveComicObservation.setId, candidates: liveComicObservation.candidates }] : []),
  ];
  const observationSetId = observationGroups.find(group => group.setId === observedSetId)?.setId ?? observationGroups[0]?.setId;
  const observedStance = liveStances.find(draft => draft.setId === observationSetId);
  async function releaseStance(draft: ActorStanceDraft) {
    if (!session || session.instanceId !== draft.instanceId) throw Error('工程已切换，无法访问原双人候选。');
    const response = await window.pandaStage.desktopAutomation.rehearsal({ name: 'rehearsal', session,
      action: { kind: 'release', setId: draft.setId } });
    if (!response.ok && response.code !== 'NOT_FOUND') throw Error(response.message);
    setStanceDrafts?.(rows => rows.filter(row => row.setId !== draft.setId));
  }
  const workingSequence = currentProject?.id === projectId ? editorialSequence(currentProject) : undefined;
  const workingClock = currentProject?.id === projectId ? editorialClock(currentProject) : undefined;
  const nativeSpan = !workingSequence && workingClock?.spans.find(span => span.shot.id === shot.id);
  const projectWindow = currentProject && workingClock && nativeSpan ? {
    first: exportFrameIndexAtOrAfter(nativeSpan.startMs, currentProject.fps),
    after: exportFrameIndexAtOrAfter(nativeSpan.endMs, currentProject.fps),
    total: exportFrameIndexAtOrAfter(workingClock.durationMs, currentProject.fps), fps: currentProject.fps,
  } : undefined;
  const editorialObservation = workingSequence && currentProject && workingClock?.spans.some(span => span.shot.id === shot.id)
    ? { id: workingSequence.id, label: workingSequence.name, frameCount: exportFrameIndexAtOrAfter(workingClock.durationMs, currentProject.fps),
      fps: currentProject.fps,
      reviewOccurrences: editorialReviewOccurrences(currentProject, shot.id),
      beatAnchors: (occurrenceId: string) => {
        const span = workingClock.spans.find(row => row.occurrence?.id === occurrenceId && row.shot.id === shot.id);
        if (!span || span.occurrence?.takeId && !currentProject.shotTakes?.some(set => set.shotId === shot.id &&
            set.takes.some(take => take.id === span.occurrence!.takeId))) return [];
        return (span.shot.effectCues ?? []).flatMap(cue => cue.audioClipIds.flatMap(clipId => {
          const clip = span.shot.audioClips.find(row => row.id === clipId && row.role === 'sfx');
          return clip ? [{ cueId: cue.id, clipId, label: cue.name + ' · ' + clip.name }] : [];
        })).slice(0, 128);
      },
      continuityChoices: (occurrenceId:string, frame:number, actorLayerId:string) => editorialContinuityChoices(currentProject,occurrenceId,frame,actorLayerId),
      continuityDetails: (rule:NonNullable<EditorialReviewClue['continuity']>,frame:number) => editorialContinuityDetailChoices(currentProject,rule,frame),
      reviewTargets: (occurrenceId: string, frame: number, takeId: string | null, layerId?: string) =>
        editorialReviewTargets(currentProject, shot.id, occurrenceId, frame, takeId, layerId) }
    : undefined;

  // The existing group observation owner receives the exact, shared
  // authored reaction window. Source-only or unusually long performances
  // remain playable through native original-speed full-shot preview.
  const comicPreset: NonNullable<Extract<Action, { kind: 'observe' }>['continuous']> | undefined = (() => {
    if (!liveComicObservation || !currentProject) return;
    const declarations = liveComicObservation.candidates.flatMap(candidate => candidate.comicListenerEnsemble ? [{
      ...candidate.comicListenerEnsemble, members: candidate.comicListenerEnsemble.members.map(member =>
        candidate.blockedExpressions?.includes(member.listenerLayerId)
          ? { channel: 'none' as const, listenerLayerId: member.listenerLayerId, knowledge: member.knowledge } : member),
    }] : []);
    if (declarations.length !== liveComicObservation.candidates.length) return;
    const scope = declarations[0]?.scope;
    let context: ReturnType<typeof comicListenerEnsembleObservation>;
    try { context = scope?.privateOccurrence ? comicListenerOccurrenceObservation(currentProject, shot.id, declarations) : comicListenerEnsembleObservation(currentProject, shot, declarations); }
    catch { return; }
    if (!context || !scope) return;
    const span = scope.occurrenceId ? workingClock?.spans.find(row => row.occurrence?.id === scope.occurrenceId && row.shot.id === shot.id) :
      !workingSequence ? nativeSpan : undefined;
    if (scope.occurrenceId && (!span || scope.sequenceId !== workingSequence?.id)) return;
    const timeAt = (sourceMs: number) => span ? editorialTimeForSource(span, sourceMs) : sourceMs;
    const fps = currentProject.fps;
    const from = Math.floor(timeAt(context.fromMs) * fps / 1000);
    const to = exportFrameIndexAtOrAfter(timeAt(context.toMs), fps) - 1;
    if (to < from || to - from >= (span ? MAX_PROJECT_REHEARSAL_FRAMES : 2 * MAX_OBSERVATION_SAMPLES)) return;
    return { startFrame: from, endFrame: to, priorityFrames: [Math.max(from, Math.min(to, frameIndexForTimeMs(timeAt(context.targetMs), fps)))],
      ...(scope.occurrenceId && scope.sequenceId ? { editorialSequenceId: scope.sequenceId, editorialOccurrenceId: scope.occurrenceId } :
        span ? { projectTimeline: true as const } : {}),
      previewInitialPlayback: context.beat ? 'target' as const : true,
      ...(context.beat && { beatAnchor: context.beat }) };
  })();

  function selectedReviewOccurrence(candidate: Candidate) {
    if (!reviewAppearance || reviewAppearance.candidateId !== candidate.id || reviewAppearance.version !== candidate.version ||
        reviewAppearance.revision !== revision || reviewAppearance.instanceId !== instanceId || reviewAppearance.shotId !== shot.id ||
        reviewAppearance.sequenceId !== editorialObservation?.id) return;
    return { shotId: shot.id, sequenceId: reviewAppearance.sequenceId, occurrenceId: reviewAppearance.occurrenceId };
  }
  const maximumContactFrame = frameIndexForTimeMs(lastValidFrameTime(shot.durationMs - 1));
  const shotIndex = shots.findIndex(item => item.id === shot.id);
  const adjacentShot = (neighbor: Shot | undefined) => neighbor && ({
    id: neighbor.id, label: neighbor.name, frameCount: exportFrameIndexAtOrAfter(neighbor.durationMs),
  });

  useLayoutEffect(() => {
    const current = dialog.current!;
    if (!visible) return;
    if (!discardOpener.current) current.showModal();
    return () => current.close();
  }, [visible]);
  useEffect(() => {
    const opener = discardOpener.current;
    if (pending || !opener) return;
    discardOpener.current = null;
    const workbench = dialog.current;
    if (!visible || !workbench?.isConnected) return;
    if (!workbench.open) workbench.showModal();
    if (workbench.contains(opener) && !opener.disabled) opener.focus();
  }, [pending, visible]);
  useEffect(() => {
    let active = true;
    void window.pandaStage.desktopAutomation.rehearsal({ name: 'query', target: { kind: 'project' } }).then(reply => {
      if (!active) return;
      if (!reply.ok) throw Error(reply.message);
      const found = reply.data.session as Command['session'] | undefined;
      if (!found || found.projectId !== projectId) throw Error('工程已切换，请重开排练。');
      setSession(found);
    }).catch(reason => { if (active) setError(String(reason.message ?? reason)); });
    return () => { active = false; };
  }, [projectId]);

  useEffect(() => {
    if (!session) return;
    let active = true;
    void window.pandaStage.desktopAutomation.rehearsal({ name: 'rehearsal', session, action: {
      kind: 'list-drafts', expectedRevision: revision, offset, limit: PAGE_SIZE,
    } }).then(reply => {
      if (!active) return;
      if (!reply.ok) throw Error(reply.message);
      setDrafts(reply.data.summaries as Draft[]);
      setTotal(Number(reply.data.total ?? 0));
      setUnreadable(Number(reply.data.unreadableCount ?? 0));
    }).catch(reason => { if (active) setError(String(reason.message ?? reason)); });
    return () => { active = false; };
  }, [revision, session, offset]);

  function jumpToDeferredBeat(beat: RehearsalDeferredBeat, observedRevision: number) {
    const current = editorProjectStore.getSnapshot();
    if (!session || !visible || !current || current.project.id !== session.projectId ||
        current.revision !== observedRevision || observedRevision !== revision ||
        editorProjectStore.getProjectInstanceId() !== session.instanceId || shotStore.getCurrentShotId() !== beat.shotId ||
        shot.id !== beat.shotId) {
      setError('工程或镜头已变化，请重新打开这条待补记录。'); return;
    }
    const target = locateRehearsalDeferredBeat(current.project, beat);
    if (!target) {
      setError('当前剪法已无确切时段或演法；未跳到同源镜的另一次出镜。'); return;
    }
    if (target.kind === 'occurrence') {
      if (!onEditorialPreview?.(current.project, beat.shotId, target.timeMs)) {
        setError('暂时不能打开当前序列播放器。'); return;
      }
      setError('');
    } else {
      timelineUiStore.seek(target.timeMs, shot.durationMs);
      onClose();
    }
  }

  function jumpToComicHistory(history: NonNullable<Draft['comicChoiceHistory']>) {
    const current = editorProjectStore.getSnapshot();
    if (!session || !visible || !current || current.project.id !== session.projectId || current.revision !== revision ||
        editorProjectStore.getProjectInstanceId() !== session.instanceId || shotStore.getCurrentShotId() !== history.shotId || shot.id !== history.shotId) {
      setError('工程或镜头已变化，请重新打开换梗记录。'); return;
    }
    const position = locateComicChoiceHistory(current.project, history);
    if (position === undefined) { setError('触发对白、图层或画稿已变化；旧记录仅供查阅。'); return; }
    timelineUiStore.seek(position, shot.durationMs);
    onClose();
  }

  function declareAirborne(sequenceId: string, clue: EditorialReviewClue, observedRevision: number, expectedTakeId: string | null) {
    const current = editorProjectStore.getEditingSnapshot();
    if (!session || !visible || !current || current.project.id !== session.projectId || current.revision !== observedRevision ||
        current.revision !== revision || editorProjectStore.getProjectInstanceId() !== session.instanceId || shotStore.getCurrentShotId() !== shot.id) {
      setError('工程或镜头已变更，请重新定位。'); return;
    }
    try {
      const deformation = clue.technique?.kind === "intentional-deformation";
      const next = (deformation ? saveIntentionalDeformation : saveIntentionalAirborne)(current.project, sequenceId, shot.id, clue, expectedTakeId);
      editorProjectStore.editProject(() => next, deformation ? '保存有意关节变形声明' : '保存有意腾空声明');
      setNotice(deformation ? '已保存指定关节位移规则；其他疑点仍需核对。' : '已保存有意腾空声明；其他疑点仍需核对。');
    } catch (error) { setError(error instanceof Error ? error.message : '未保存声明。'); }
  }

  function jumpToEditorialClue(sequenceId: string, clue: EditorialReviewClue, observedRevision: number, expectedTakeId?: string | null, endpointShotId?: string) {
    const current = editorProjectStore.getSnapshot();
    if (!session || !visible || !current || current.project.id !== session.projectId ||
        current.revision !== observedRevision || current.revision !== revision ||
        editorProjectStore.getProjectInstanceId() !== session.instanceId || shotStore.getCurrentShotId() !== shot.id) {
      setError('工程或镜头已变更，请重新定位。'); return;
    }
    const position = locateLiveEditorialReview(current.project, sequenceId, endpointShotId ?? shot.id, clue, expectedTakeId, endpointShotId ? 'effective' : 'occurrence');
    if (!position) {
      setError('当前序列未找到该次出镜、指定版本或同一对象／事件；未跳到同源镜。'); return;
    }
    if (!onEditorialPreview?.(current.project, endpointShotId ?? shot.id, position.timeMs)) {
      setError('暂时不能打开当前序列播放器。'); return;
    }
    setError('');
  }

  function jumpToDirectorKey(key: Parameters<typeof liveDirectorKeyOccurrences>[1], appearance: LiveDirectorKeyOccurrence, observedRevision: number, recorded?: DirectorReviewLocation) {
    const current = editorProjectStore.getSnapshot();
    const exact = current?.revision === observedRevision && directorReviewOccurrences(current.project, key, recorded).find(row =>
      row.sequenceId === appearance.sequenceId && row.takeId === appearance.takeId &&
      row.clue.occurrenceId === appearance.clue.occurrenceId && row.clue.frame === appearance.clue.frame &&
      (!appearance.clue.source || row.entries?.some(entry => entry.source?.kind === appearance.clue.source?.kind &&
        entry.source?.id === appearance.clue.source?.id)));
    if (!exact) {
      setError('当前出镜已改动或不再包含该关键帧，未跳到其他出镜。'); return;
    }
    jumpToEditorialClue(exact.sequenceId, { ...exact.clue, ...(appearance.clue.source && { source: appearance.clue.source }) }, observedRevision, exact.takeId);
  }

  function jumpToEyeLocation(picture: OcclusionPictureReference, saved?: { before: EditorProjectSnapshot; after: EditorProjectSnapshot; markId: string }) {
    const current = editorProjectStore.getEditingSnapshot();
    const retained = current?.project.shots.find(row => row.id === picture.shotId)?.reviewMarks?.find(mark => mark.id === saved?.markId)?.retainedProblem?.retainedPicture;
    const liveBasis = saved ? saved.before.revision === revision && saved.after === current &&
      saved.after.revision === saved.before.revision + (saved.after.project === saved.before.project ? 0 : 1) &&
      stableReceiptJson(retained) === stableReceiptJson(picture) && isReviewMarkOnlyChange(saved.before.project, saved.after.project, picture.shotId)
      : current?.revision === revision;
    if (!session || !visible || !current || !liveBasis || picture.revision !== revision ||
        current.project.id !== session.projectId || picture.projectId !== session.projectId || picture.shotId !== shot.id ||
        editorProjectStore.getProjectInstanceId() !== session.instanceId || shotStore.getCurrentShotId() !== shot.id ||
        picture.candidateId !== observationSetId || !locateRetainedReviewPicture(current.project, picture)) {
      setError('画格或原出场已变化，请重新观察。'); return;
    }
    if (!onOccurrenceReview?.(picture, session.instanceId, current.revision)) {
      setError('暂不能打开该次出场的局部返工；未跳到共享源镜。'); return;
    }
    onClose();
  }

  function jumpToAudit(shotId: string, finding: RehearsalAuditLocator, observedRevision: number, candidateId: string, observedCandidateVersion?: number) {
    const current = editorProjectStore.getEditingSnapshot();
    if (!session || !visible || !current || current.project.id !== session.projectId || current.revision !== observedRevision ||
        current.revision !== revision || editorProjectStore.getProjectInstanceId() !== session.instanceId || shotStore.getCurrentShotId() !== shotId) {
      setError('工程或镜头已变更，请重新观察。'); return;
    }
    if (!observationSetId) {
      setError('已找不到该候选，请重新观察。'); return;
    }
    if (candidateId !== observationSetId) {
      const candidate = observationGroups.find(group => group.setId === observationSetId)?.candidates.find(row => row.id === candidateId);
      if (!candidate || observedCandidateVersion !== undefined && candidate.version !== observedCandidateVersion || (observedStance && observationSetId === observedStance.setId && !checkedStance(observedStance))) {
        setError('已找不到该候选，请重新观察。'); return;
      }
      handle(async run => {
        await run({ kind: 'preview', setId: observationSetId, candidateId, shotId, auditLocation: { ...finding, revision: observedRevision },
          ...((observedCandidateVersion !== undefined || observedStance) && { currentCandidate: { revision: observedRevision, version: observedCandidateVersion ?? candidate.version } }) });
      });
      return;
    }
    const target = current.project.shots.find(item => item.id === shotId);
    const bone = target && auditBoneLocation(current.project, target, finding);
    if (!target || bone === 'unavailable' || finding.timeMs >= target.durationMs || finding.layerIds.some(id => !target.layers.some(layer => layer.id === id)) ||
        (finding.clipId && !target.audioClips.some(clip => clip.id === finding.clipId)) ||
        (finding.source && !matchesAuditNoteSource(target, finding.timeMs, finding.source, finding.layerIds[0]))) {
      setError('当前时间轴没有同一位置或对象。'); return;
    }
    selectionStore.clear();
    audioClipSelectionStore.clear();
    dialogueSelectionStore.clear();
    if (finding.source?.kind === 'dialogue') dialogueSelectionStore.select(finding.source.id);
    else if (finding.source?.kind === 'audio-clip') audioClipSelectionStore.select(finding.source.id);
    else if (finding.source?.kind === 'timeline-event') {
      const event = target.timelineEvents.find(row => row.id === finding.source?.id);
      if (event) {
        selectionStore.select(event.layerId);
        if (event.type === 'character-action') selectionStore.selectCharacterAction(event.id);
      }
    }
    else if (finding.clipId) audioClipSelectionStore.select(finding.clipId);
    else if (finding.layerIds[0]) {
      selectionStore.select(finding.layerIds[0]);
      if (finding.boneId && bone === 'native') selectionStore.selectBone(finding.boneId);
    }
    timelineUiStore.seek(finding.timeMs, target.durationMs);
    if (bone === 'borrowed') {
      setError('已定位到图层和画格。该骨点来自借用骨架，当前检查器不能直接编辑这根骨骼。');
      return;
    }
    onClose();
  }

  function jumpToContact(target: ObservedContactTarget, jump: ContactJump, receiptRevision: number) {
    const current = editorProjectStore.getEditingSnapshot();
    if (!session || !visible || !current || current.project.id !== session.projectId || current.revision !== revision || receiptRevision !== revision ||
        editorProjectStore.getProjectInstanceId() !== session.instanceId || shotStore.getCurrentShotId() !== target.shotId) {
      setError('工程或镜头已变更，请重新观察。');
      return;
    }
    const currentShot = current.project.shots.find(row => row.id === target.shotId);
    if (!currentShot) { setError('所选镜头已不存在。'); return; }
    const actual = footContactObservation(current.project, currentShot, target.layerId, target.timeMs, target.timeMs)
      .find(contact => contact.markerId === target.markerId && contact.side === target.side &&
        contact.occurrence === target.occurrence && contact.phase === target.phase);
    if (!actual) { setError('此落脚只在该候选中，请保留或采纳后重新定位。'); return; }
    if (jump.kind === 'action') {
      const expected = target.placements.find(row => row.eventId === jump.eventId);
      const placement = actual.placements.find(row => row.eventId === jump.eventId);
      if (!expected || !placement || JSON.stringify(placement) !== JSON.stringify(expected)) {
        setError('这个候选的动作来源与当前时间轴不同，请先保留或采纳。');
        return;
      }
      audioClipSelectionStore.clear();
      dialogueSelectionStore.clear();
      selectionStore.select(actual.layerId);
      selectionStore.selectCharacterAction(placement.eventId);
      timelineUiStore.seek(actual.timeMs, currentShot.durationMs);
      if (!placement.atLandingEndpoint && placement.instanceEditable && placement.keyedPartIds.length + placement.keyedBoneIds.length === 1) {
        const keyTarget = placement.keyedPartIds.length ? { partId: placement.keyedPartIds[0]! } : { boneId: placement.keyedBoneIds[0]! };
        if ('partId' in keyTarget) selectionStore.selectCharacterPart(keyTarget.partId!);
        else selectionStore.selectBone(keyTarget.boneId);
        timelineUiStore.requestMotionSourceKeyJump({ projectId: session.projectId, instanceId: session.instanceId,
          revision: receiptRevision, shotId: actual.shotId, layerId: actual.layerId,
          eventId: placement.eventId, actionId: placement.actionId, loopIndex: placement.loopIndex,
          sourceFrameTimeMs: placement.sourceFrameTimeMs, target: keyTarget });
        timelineUiStore.setExpanded(true);
        timelineUiStore.revealCharacterMotionPart();
      }
    } else if (jump.kind === 'audio') {
      const clip = actual.audio.find(row => row.id === jump.id);
      if (!clip || clip.timeMs !== target.audio.find(row => row.id === jump.id)?.timeMs) {
        setError('当前时间轴没有同一联动声音位置。'); return;
      }
      selectionStore.clear();
      dialogueSelectionStore.clear();
      audioClipSelectionStore.select(clip.id);
      timelineUiStore.seek(clip.timeMs, currentShot.durationMs);
    } else if (jump.kind === 'camera') {
      if (!actual.camera.includes(jump.timeMs)) { setError('当前时间轴没有同一联动运镜键。'); return; }
      selectCameraTimelineTarget(currentShot, jump.timeMs);
    } else {
      audioClipSelectionStore.clear();
      dialogueSelectionStore.clear();
      selectionStore.select(actual.layerId);
      timelineUiStore.seek(actual.timeMs, currentShot.durationMs);
    }
    onClose();
  }

  function handle(task: (run: Run) => Promise<void>, showConflicts = false) {
    if (!session || running.current) return;
    running.current = true;
    setPending(true);
    setError('');
    setNotice('');
    const run: Run = async action => {
      const result = await window.pandaStage.desktopAutomation.rehearsal({ name: 'rehearsal', session, action });
      if (!result.ok) throw Object.assign(Error(result.message), {
        outcomeUnknown: result.outcomeUnknown === true,
      });
      if (!showConflicts && result.data.status === 'conflict') throw Object.assign(Error(Array.isArray(result.data.mediaChangedIds)
        ? '候选使用旧素材。仍可预览和派生；须用当前素材重新试演才能采纳。' : '候选与当前工程有冲突，正式工程未改动。'), { outcomeUnknown: false });
      if (result.data.status === 'authorization-required') throw Object.assign(Error('候选会影响共享内容，需另行审阅。'), { outcomeUnknown: false });
      return result.data;
    };
    void task(run).catch(reason => setError(String(reason.message ?? reason))).finally(() => {
      running.current = false;
      setPending(false);
    });
  }

  function sequenceScope() {
    const scope = currentScope.current;
    const snapshot = editorProjectStore.getSnapshot();
    if (!scope.visible || !scope.session || snapshot?.project.id !== scope.session.projectId ||
        snapshot.revision !== scope.revision || editorProjectStore.getProjectInstanceId() !== scope.session.instanceId ||
        shotStore.getCurrentShotId() !== shot.id) throw Error('工程或镜头已变化，请重新查询留存整段排练。');
    return { revision: scope.revision, session: scope.session, visibilityEpoch: scope.visibilityEpoch };
  }

  function sameSequenceScope(scope: ReturnType<typeof sequenceScope>) {
    const current = sequenceScope();
    return current.revision === scope.revision && current.session === scope.session &&
      current.visibilityEpoch === scope.visibilityEpoch;
  }

  const listCurrent = sequenceList?.revision === revision && sequenceList.session === session &&
    sequenceList.visibilityEpoch === currentScope.current.visibilityEpoch ? sequenceList : undefined;
  const runCurrent = sequenceRun && session && sequenceRun.session.sessionId === session.sessionId &&
    sequenceRun.session.projectId === session.projectId && sequenceRun.session.instanceId === session.instanceId ? sequenceRun : undefined;

  const listRetainedSequences = () => handle(async run => {
    const scope = sequenceScope();
    const data = await run({ kind: 'sequence-list', expectedRevision: scope.revision });
    if (!sameSequenceScope(scope) || data.status !== 'sequence-list' || data.revision !== scope.revision || !Array.isArray(data.rows))
      throw Error('留存整段排练查询已过期。');
    setSequenceList({ ...scope, rows: data.rows as SequenceRow[], unreadable: Number(data.unreadable ?? 0) });
  });

  const openSequenceProgress = (progress: Record<string, unknown>, admitted: NonNullable<typeof sequenceRun>, scope: ReturnType<typeof sequenceScope>) => {
    if (!sameSequenceScope(scope) || progress.setId !== admitted.planId || progress.revision !== admitted.revision)
      throw Error('续排回执不属于当前计划或正式版本；未打开候选。');
    setSequenceRun?.(current => current?.planId === admitted.planId ? { ...admitted, progress: progress as SequenceProgress } : current);
  };

  const continueSequence = (row: SequenceRow) => handle(async () => {
    const scope = sequenceScope();
    if (!listCurrent || !sameSequenceScope(listCurrent) || !row.shotIds.includes(shot.id) ||
        row.requiresNewPlan || row.conflictStep || row.continuable !== true || runCurrent || !setSequenceRun)
      throw Error('该回执不可直接续排；请重新核对留存。');
    const admitted = { planId: crypto.randomUUID(), revision: scope.revision, session: scope.session, shotIds: row.shotIds };
    // Preserve the original ID even if transport fails after admission.
    // A later status query never silently repeats the previous operation.
    setSequenceRun(admitted);
    const result = await window.pandaStage.desktopAutomation.rehearsal({ name: 'rehearsal', session: scope.session,
      action: { kind: 'sequence-continue', setId: row.setId, expectedReceiptId: row.receiptId,
        planId: admitted.planId, expectedRevision: scope.revision } });
    if (!result.ok) {
      // Only an explicit known rejection can release the local admission ID.
      // UNAVAILABLE/COMMAND_FAILED may be an incomplete transport receipt.
      if (!result.outcomeUnknown && result.sequenceAdmission?.status === 'not-admitted' &&
          result.sequenceAdmission.planId === admitted.planId)
        setSequenceRun(current => current?.planId === admitted.planId ? undefined : current);
      throw Error(result.message);
    }
    const data = result.data;
    if (data.status === 'sequence-suffix-conflict' || data.status === 'sequence-prefix-conflict' ||
        data.status === 'sequence-prefix-dependency-changed') {
      setSequenceRun(current => current?.planId === admitted.planId ? undefined : current);
      throw Error('续排遇到原生键或依赖冲突，未改正式工程；请明确重排。');
    }
    openSequenceProgress(data, admitted, scope);
  });

  const checkSequence = () => handle(async run => {
    const scope = sequenceScope();
    if (!runCurrent) throw Error('续排编号已不属于当前正式版本。');
    const data = await run({ kind: 'sequence-status', setId: runCurrent.planId });
    openSequenceProgress(data, runCurrent, scope);
  });

  const loadSequenceCandidate = () => handle(async run => {
    const scope = sequenceScope();
    if (!runCurrent || runCurrent.revision !== scope.revision || !runCurrent.shotIds.includes(shot.id))
      throw Error('续排候选不属于当前镜头或正式版本。');
    const data = await run({ kind: 'sequence-status', setId: runCurrent.planId });
    openSequenceProgress(data, runCurrent, scope);
    const candidate = data.candidate as Candidate | undefined;
    if (data.status !== 'ready' || !candidate?.id) throw Error('整段排练尚无完整候选。');
    showCandidates(runCurrent.planId, [candidate]);
    if (data.readOnly === true) {
      setRepairReadOnly(true);
      setNotice('已验证前缀续排只能比较与观察，不能采纳；请从当前工程明确重排后采用。');
    }
  });

  const resumeDraft = (draftId: string) => handle(async run => {
    const data = await run({ kind: 'resume', draftId, expectedRevision: revision });
    if (data.status !== 'resumed') { setNotice('该版本已在当前工程。'); return; }
    showCandidates(String(data.setId), [data.candidate as Candidate]);
    setRepairReadOnly(data.repairReadOnly === true);
    if (data.historicalConflict === true) setNotice('已打开冲突前的候选，只能比较；请从当前工程重新试演。');
    else if (Array.isArray(data.rebaseConflicts) && data.rebaseConflicts.length) setNotice('旧版可继续试演；当前工程有后来改动，采纳前须处理冲突。');
    reportCoverage(data);
  });

  async function refresh(run: Run) {
    const data = await run({ kind: 'list-drafts', expectedRevision: revision, offset, limit: PAGE_SIZE });
    setDrafts(data.summaries as Draft[]);
    setTotal(Number(data.total ?? 0));
    setUnreadable(Number(data.unreadableCount ?? 0));
    if (offset && offset >= Number(data.total ?? 0)) setOffset(Math.max(0, offset - PAGE_SIZE));
  }

  function reportCoverage(data: Record<string, unknown>, outcome = '') {
    const missing = Array.isArray(data.missingImageIds) ? data.missingImageIds.length : 0;
    const missingAudio = Array.isArray(data.missingAudioIds) ? data.missingAudioIds.length : 0;
    const unpinned = Number(data.unfrozenMediaCount ?? 0);
    const missingVideos = Array.isArray(data.missingVideoIds) ? data.missingVideoIds.length : 0;
    const warnings = [
      missing || data.mediaScopeIncomplete ? '部分历史图片未留存，预览不会换用现版。' : undefined,
      missingAudio ? `${missingAudio} 项历史音频不可用，预览不会换用现版。` : undefined,
      missingVideos ? `${missingVideos} 项历史视频不可用，预览不会换用现版。` : undefined,
      unpinned ? `${unpinned} 项历史音视频未冻结。` : undefined,
      data.fullScopedBaseline === false ? '本次只留差异；后续有重叠修改时不能完整恢复旧景。' : undefined,
    ].filter(Boolean);
    if (outcome || warnings.length) setNotice([outcome, ...warnings].filter(Boolean).join(' '));
  }
  function adoptionBlocked(data: Record<string, unknown>) {
    const issues = Array.isArray(data.requirements) ? data.requirements.flatMap(row => {
      if (typeof row?.error !== 'string') return [];
      const cue = RehearsalRequiredCueSchema.safeParse(row.required);
      if (!cue.success) return [row.error];
      const parsed = RehearsalAdoptionTargetSchema.safeParse(row.target);
      const target = parsed.success ? parsed.data : undefined;
      const shotName = target?.shotName ?? shots.find(item => item.id === cue.data.shotId)?.name ?? '候选镜头';
      const location = [`「${shotName}」`, target?.occurrence ? `第 ${target.occurrence} 次出镜` : undefined,
        target?.takeName ? `「${target.takeName}」演法` : undefined].filter(Boolean).join(' · ');
      const kind = { dialogue: '对白', sound: '音效', action: '动作' }[cue.data.kind];
      return [`${location} ${kind}${target?.cueName ? `「${target.cueName}」` : ''}：${row.error}`];
    }) : [];
    const note = RehearsalDeferredBeatSchema.safeParse(data.invalidDeferredBeat);
    if (note.success) issues.push(`「${note.data.label}」的待补位置已不适用。`);
    return issues.length ? '未采纳。' + [...new Set(issues)].join(' ')
      : typeof data.message === 'string' ? data.message : '必要内容尚未核对，未采纳这版。';
  }

  function reportConfirmation(data: Record<string, unknown>, applied: string) {
    if (data.status === 'adoption-blocked') { setError(adoptionBlocked(data)); return false; }
    if (data.status !== 'confirmed') {
      const message = typeof data.message === 'string' ? data.message : undefined;
      if (data.status === 'repair-authorization-required' || data.status === 'repair-stopped') {
        setNotice(message ?? '试修已停止或需要重新授权，本次没有采纳。');
      } else {
        setError(message ?? '无法确认采纳结果，请核对当前工程。');
      }
      return false;
    }
    reportCoverage(data, data.changed === true ? data.directorReviewStatus === 'unavailable'
      ? '已采纳，但未生成可单独撤回的记录。请勿重复采纳。' : applied : '这版没有需要修改的内容。');
    return true;
  }

  function clearComparison() {
    setComparison(undefined);
    setSelectedPicks([]);
  }

  function showCandidates(nextSetId: string, nextCandidates: SetStateAction<Candidate[]>) {
    clearComparison();
    if (nextSetId !== setId) {
      setPartialCandidateId(undefined);
      setRepair(undefined);
      setRepairReadOnly(false);
    }
    setObservedSetId(nextSetId);
    setSetId(nextSetId);
    setCandidates(nextCandidates);
  }

  async function deriveRepairs(run: Run, reasons: RepairCause[]) {
    if (!repair || !setId || !reasons.length) return;
    const forCause = (cause: RepairCause) => makeRepairAttempt(repair.motion, cause, groundLocalYOffset);
    // Repeating the exact known-successful candidate isn't a continuation.
    // A creator may explicitly choose different native parameters instead.
    reasons = reasons.filter(cause => {
      const prior = repair.outcomes?.find(row => row.cause === cause);
      return prior?.status !== 'unknown' && !repair.successfulAttempts?.some(attempt => sameRepairAttempt(attempt, forCause(cause)));
    });
    if (!reasons.length) return;
    // Keep the existing single-attempt/durable-budget workflow intact. The
    // grouped receipt state is only needed for the non-durable batch and its
    // explicitly selected incomplete causes.
    if (reasons.length === 1 && !repair.outcomes) {
      const data = await run({ kind: 'repair-derive', setId, expectedRevision: revision, attempt: forCause(reasons[0]!) });
      if (data.status === 'repair-candidate') showCandidates(setId, previous => [...previous, data.candidate as Candidate]);
      setRepair({ ...repair, attempts: trustedAttemptCount(data.attempts, repair.attempts, repair.scope.maxAttempts) ? data.attempts : repair.attempts,
        stopped: data.status === 'repair-stopped' && data.reason !== 'attempt-cap' });
      if (data.status === 'repair-stopped') setNotice('本处停止：' + String(data.reason) + '。已有候选与未查范围保留。');
      else if (typeof data.message === 'string') setNotice(data.message);
      return;
    }
    type Item = { setId: string; cause: RepairCause; attempts?: number;
      result: { ok: true; data: Record<string, unknown> } | { ok: false; message: string } };
    let items: Item[] = [];
    let missingMessage = '结果未知，请先核对原候选，不要重复试修。';
    try {
      // A continuation of a batch remains a batch even with only one item.
      // The outer call settles, while each nested rejection keeps its exact
      // status and authoritative cumulative count.
      const reply = await run({ kind: 'repair-batch', expectedRevision: revision,
        items: reasons.map(cause => ({ setId, attempt: forCause(cause) })) });
      if (reply.status === 'repair-batch' && Array.isArray(reply.items)) items = reply.items as Item[];
    } catch (cause) {
      missingMessage = '结果未知：' + (cause instanceof Error ? cause.message : String(cause)) + '。请先核对原候选，不要重复试修。';
    }
    const additions: Candidate[] = [];
    const successfulAttempts = [...(repair.successfulAttempts ?? [])];
    const outcomes = new Map((repair.outcomes ?? []).map(row => [row.cause, row]));
    let attempts = repair.attempts, attemptsUnconfirmed = true, stopped = repair.stopped;
    for (const reason of reasons) {
      const matches = items.filter(row => row?.setId === setId && row.cause === reason);
      const row = matches.length === 1 ? matches[0] : undefined;
      const data = row?.result?.ok === true ? row.result.data : undefined;
      const count = row?.attempts ?? data?.attempts;
      attemptsUnconfirmed = !trustedAttemptCount(count, attempts, repair.scope.maxAttempts);
      if (!attemptsUnconfirmed) attempts = count as number;
      let outcome: RepairOutcome;
      if (row?.result?.ok === false && typeof row.result.message === 'string') {
        outcome = { cause: reason, attempt: forCause(reason), status: 'failed', message: row.result.message };
      } else if (data?.status === 'repair-candidate' && data.candidate && typeof data.candidate === 'object' &&
          typeof (data.candidate as Candidate).id === 'string') {
        additions.push(data.candidate as Candidate);
        if (!successfulAttempts.some(attempt => sameRepairAttempt(attempt, forCause(reason)))) successfulAttempts.push(forCause(reason));
        outcome = { cause: reason, attempt: forCause(reason), status: 'candidate', message: '已有候选，待看片。' };
      } else if (data?.status === 'repair-no-candidate') {
        outcome = { cause: reason, attempt: forCause(reason), status: 'failed', message: typeof data.message === 'string' ? data.message : '未生成候选。' };
      } else if (data?.status === 'repair-stopped') {
        stopped ||= data.reason !== 'attempt-cap';
        outcome = { cause: reason, attempt: forCause(reason), status: 'stopped', message: '本处停止：' + String(data.reason) + '。已有候选与未查范围保留。' };
      } else {
        outcome = { cause: reason, attempt: forCause(reason), status: 'unknown', message: missingMessage };
      }
      outcomes.set(reason, outcome);
    }
    if (additions.length) showCandidates(setId, previous =>
      [...new Map([...previous, ...additions].map(candidate => [candidate.id, candidate])).values()]);
    setRepair({ ...repair, attempts, attemptsUnconfirmed, stopped, outcomes: [...outcomes.values()], successfulAttempts });
  }

  async function recheckRepair(run: Run) {
    if (!repair || !setId || !candidates.length || repair.scope.durableLocalBudget) return;
    const reply = await run({ kind: 'compare', setId, candidateIds: candidates.map(candidate => candidate.id) });
    const status = reply.repairStatus as { attempts?: unknown; stopped?: unknown; candidates?: Candidate[] } | undefined;
    if (reply.baseRevision !== revision || reply.currentRevision !== revision ||
        !status || !trustedAttemptCount(status.attempts, repair.attempts, repair.scope.maxAttempts) || !Array.isArray(status.candidates)) {
      setNotice('无法核对这次试修，请保留已有候选，不要重复提交未知项。');
      return;
    }
    showCandidates(setId, status.candidates);
    setRepair({ ...repair, attempts: status.attempts, attemptsUnconfirmed: false, stopped: repair.stopped || Boolean(status.stopped) });
    setNotice('已核对当前计次与候选；未收到的逐项结果仍未知，不会自动重试。');
  }

  function derive(run: Run, parent?: Candidate, sameBase = false) {
    return (async () => {
      const operation: z.infer<typeof DesktopRehearsalOperationSchema> = selectedContact?.footContact
        ? { name: 'effects.marker.foot-contact', shotId: shot.id, edit: {
          ...selectedContact.footContact, heel: undefined, forefoot: undefined,
          markerId: selectedContact.id, frame: inputNumber,
          range: { first: 0, last: maximumContactFrame },
        } }
        : selectedPart
          ? { name: 'character.part.keyframe', shotId: shot.id, layerId: selectedPart.layerId, partId: selectedPart.partId,
            edit: { kind: 'upsert', timeMs: Math.trunc(currentTimeMs), values: { 'transform.rotationDeg': Number(text) } } }
          : selectedDialogue
            ? { name: 'dialogue.update', shotId: shot.id, dialogueId: selectedDialogue.id, text }
            : { name: 'shot.rename', shotId: shot.id, title: text };
      const variant = { label: label.trim() || '临时试演', operations: [operation] };
      const data = (parent || sameBase) && setId
        ? await run({ kind: 'derive', setId, variant, ...(parent ? { candidateId: parent.id } : {}) })
        : await run({ kind: 'start', expectedRevision: revision, shotIds: [shot.id], goal: '排练 ' + shot.name.slice(0, 120), variants: [variant] });
      const created = (data.candidate ?? (data.candidates as Candidate[] | undefined)?.[0]) as Candidate | undefined;
      if (!created) throw Error('未取得排练候选。');
      const newSetId = String(data.setId);
      showCandidates(newSetId, parent || sameBase ? previous => [...previous, created] : [created]);
      if (label.trim() && created.changed) {
        reportCoverage(await run({ kind: 'retain', setId: newSetId, candidateId: created.id, expectedRevision: revision }));
        await refresh(run);
      }
    })();
  }

  // The normal candidate owner applies each existing speech.arrangement
  // operation through DialogueService. Scope selection is read-only; never
  // silently truncate a group to fit the operation budget.
  type ArrangementScope = 'line' | 'shot' | 'character';
  function arrangementLines(scope: ArrangementScope) {
    if (shot.sharedSceneLink || currentProject?.shotFinals?.some(row => row.shotId === shot.id)) return [];
    const lines = scope === 'line' ? (selectedDialogue ? [selectedDialogue] : [])
      : scope === 'character' ? (selectedDialogue?.characterId
        ? shot.dialogues.filter(line => line.characterId === selectedDialogue.characterId) : [])
        : shot.dialogues;
    return lines.filter(line => {
      const speaker = resolveDialogueSpeakerLayer(shot, line);
      return speaker && !speaker.locked && line.speechPerformance === undefined && !isAutomaticSpeechDisabled(line);
    });
  }
  const lineArrangementLines = arrangementLines('line');
  const shotArrangementLines = arrangementLines('shot');
  const characterArrangementLines = arrangementLines('character');
  const arrangementBlocked = !session || pending || !visible || !!repair || repairReadOnly || currentProject?.id !== projectId;
  const arrangementScopeBlocked = (lines: typeof shot.dialogues) =>
    arrangementBlocked || !lines.length || lines.length > MAX_REHEARSAL_VARIANT_OPERATIONS;

  async function trySpeechArrangements(run: Run, selectedScope: ArrangementScope = 'line') {
    const scope = currentScope.current;
    const target = arrangementTarget.current;
    const snapshot = editorProjectStore.getSnapshot();
    if (!session || !visible || scope.revision !== revision ||
      snapshot !== currentSnapshot || snapshot?.project.id !== projectId ||
      snapshot.project.shots.find(row => row.id === shot.id) !== shot ||
      editorProjectStore.getProjectInstanceId() !== session.instanceId || shotStore.getCurrentShotId() !== shot.id) return;
    const lines = arrangementLines(selectedScope);
    if (arrangementScopeBlocked(lines)) return;
    const roleName = characters.find(row => row.id === selectedDialogue?.characterId)?.name.slice(0, 32) ?? '该角色';
    const scopeLabel = selectedScope === 'line' ? lines[0]!.text.slice(0, 32)
      : (selectedScope === 'character' ? '本镜 · ' + roleName : '本镜') + ' · ' + lines.length + ' 句';
    const arrangementOptions = [...SpeechArrangementSchema.options.map(arrangement => ({
      arrangement, label: SPEECH_ARRANGEMENT_LABELS[arrangement],
    })), ...(lines.some(line => line.speechArrangement) ? [{ arrangement: null, label: '恢复原有演法' }] : [])];
    const opened = await run({ kind: 'start', expectedRevision: revision, shotIds: [shot.id],
      goal: selectedScope === 'line' ? '单句自动演法对照' : scopeLabel + '自动演法对照',
      variants: arrangementOptions.map(({ arrangement, label }) => ({ label: label + ' · ' + scopeLabel,
        operations: lines.map(line => ({ name: 'dialogue.edit', shotId: shot.id, dialogueId: line.id,
          edit: { kind: 'speech.arrangement', arrangement } })),
      })) });
    const openedSetId = String(opened.setId);
    if (scope !== currentScope.current || target !== arrangementTarget.current || editorProjectStore.getSnapshot() !== snapshot || shotStore.getCurrentShotId() !== shot.id) {
      await run({ kind: 'release', setId: openedSetId });
      return;
    }
    showCandidates(openedSetId, opened.candidates as Candidate[]);
  }

  async function comparePicks(run: Run) {
    if (!setId) return;
    const scope = currentScope.current;
    const data = await run({ kind: 'compare', setId, candidateIds: candidates.map(candidate => candidate.id), includeValues: true });
    if (scope !== currentScope.current) return;
    const compared = data.candidates as Array<Candidate & { details: PickDetail[]; omittedDetailCount: number }>;
    const rows = compared.flatMap(candidate => candidate.details.map(change => ({
      key: candidate.id + ':' + JSON.stringify(change.path), candidate, change,
    })));
    setComparison({ setId, revision: Number(data.currentRevision), rows });
    setSelectedPicks(previous => previous.filter(key => rows.some(row => row.key === key)));
    if (compared.some(candidate => candidate.omittedDetailCount)) setNotice('差异很多，这里只显示可核对的部分。未显示的改动不会被选进合版。');
  }

  async function combinePicks(run: Run, conflictPolicy: 'report' | 'skip-conflicts') {
    if (!comparison || comparison.setId !== setId || comparison.revision !== currentScope.current.revision ||
      session !== currentScope.current.session || !currentScope.current.visible) return;
    const byCandidate = new Map<string, RehearsalSelector[][]>();
    for (const row of comparison.rows) if (selectedPicks.includes(row.key)) {
      const paths = byCandidate.get(row.candidate.id) ?? [];
      paths.push(row.change.path);
      byCandidate.set(row.candidate.id, paths);
    }
    if (!byCandidate.size) return;
    const scope = currentScope.current;
    const data = await run({ kind: 'combine', setId: comparison.setId, label: '合版候选', conflictPolicy, expectedRevision: comparison.revision,
      picks: [...byCandidate].map(([candidateId, paths]) => ({ candidateId, paths })) });
    if (scope !== currentScope.current) return;
    if (data.status === 'conflict') {
      setNotice('有重叠、锁定或失效的改动。可先预览对应原候选，也可只合成互不冲突的部分。');
      return;
    }
    const candidate = data.candidate as Candidate | undefined;
    if (!candidate?.changed) { setNotice('选中的改动已在正式版，或没有可独立合并的内容。'); return; }
    setCandidates(previous => [...previous, candidate]);
    clearComparison();
    setNotice(data.historicalOnly === true ? '合版使用历史内容，可预览和留存；当前工程已变更，不能直接采纳。' : data.alreadyPresent === true ? '选中差异已在正式版，可以继续预览，不需再次采纳。' : Array.isArray(data.skippedConflicts)
      ? '仅合成无冲突部分，冲突留在原候选。正式工程尚未改动。' : '合版候选已准备好，正式工程尚未改动。');
  }

  function discard(run: Run, draft: Draft, opener: HTMLButtonElement) {
    return (async () => {
      const workbench = dialog.current;
      if (!workbench?.open) return;
      // Shared confirmation portals to body; close the native top-layer
      // modal while confirming, without unmounting the workbench or its draft.
      const { visibilityEpoch } = currentScope.current;
      discardOpener.current = opener;
      workbench.close();
      const confirmed = await requestConfirm({
        title: `移除留存「${draft.label}」？`, danger: true, confirmLabel: '移除留存',
        description: `影响 ${draft.shotIds.length} 个镜头的排练留存及 ${draft.pinnedImageCount} 张历史图片、${draft.pinnedAudioCount ?? 0} 项历史音频、${draft.pinnedVideoCount ?? 0} 项历史视频的引用；保留正式镜头。`,
      });
      if (!confirmed || !workbench.isConnected || !currentScope.current.visible ||
        currentScope.current.visibilityEpoch !== visibilityEpoch) return;
      if (currentScope.current.session !== session || currentScope.current.revision !== revision) {
        throw Error('工程版本已变更，请重新选择要移除的留存。');
      }
      await run({ kind: 'discard-draft', draftId: draft.id, expectedRevision: revision, expectedSource: draft.source });
      await refresh(run);
    })();
  }

  return <><dialog ref={dialog} className="rehearsal-workbench" aria-labelledby="rehearsal-workbench-title"
    onCancel={event => { event.preventDefault(); onClose(); }} onKeyDown={event => event.stopPropagation()}>
    <header><h2 id="rehearsal-workbench-title">排练</h2><Button variant="secondary" onClick={onClose}>关闭</Button></header>
    {session && currentProject?.id === projectId && <EnsembleRhythmRehearsalControls key={session.instanceId + ':' + shot.id + ':' + revision}
      project={currentProject} shot={shot} revision={revision} blocked={pending || !visible} dispatch={task => handle(task)} release={async setId => {
        const live = currentScope.current.session;
        if (!live || live.sessionId !== session.sessionId || live.projectId !== session.projectId || live.instanceId !== session.instanceId ||
            editorProjectStore.getProjectInstanceId() !== session.instanceId || editorProjectStore.getSnapshot()?.project.id !== session.projectId) return;
        const result = await window.pandaStage.desktopAutomation.rehearsal({ name: 'rehearsal', session, action: { kind: 'release', setId } });
        if (!result.ok && result.code !== 'NOT_FOUND') throw Error(result.message);
      }} />}
    <DirectorIntentControls key={revision} session={session ?? undefined} project={currentProject?.id === projectId ? currentProject : undefined} shot={shot} characters={characters} assets={assets}
      directorStyles={currentProject?.id === projectId ? currentProject.directorStyles : undefined}
      comparisonScope={session && currentSnapshot?.project.id === projectId && currentSnapshot.revision === revision
        ? { projectRoot: currentSnapshot.projectRoot, projectId, revision, openInstanceId: session.instanceId } : undefined} revision={revision}
      blocked={!session || pending} dispatch={task => handle(task)} />
    <ComicBeatControls key={[session?.sessionId, session?.instanceId, shot.id].join(':')} session={session} onObserveGroup={registerComicObservation} shot={shot} project={currentProject} characters={characters} revision={revision} blocked={!session || pending || !visible} dispatch={task => handle(task)} release={async setId => {
      if (!session) return;
      const result = await window.pandaStage.desktopAutomation.rehearsal({ name: 'rehearsal', session, action: { kind: 'release', setId } });
      if (!result.ok && result.code !== 'NOT_FOUND') throw Error(result.message);
    }} />
    {liveComicObservation && <Button variant="secondary" aria-pressed={observationSetId === liveComicObservation.setId}
      disabled={!session || pending} onClick={() => setObservedSetId(liveComicObservation.setId)}>观察多人候选</Button>}
    {currentProject?.id === projectId && <AnimatedContactComparisonControls key={shot.id} project={currentProject} shot={shot}
      currentTimeMs={currentTimeMs} disabled={!visible || pending} />}
    <div className="rehearsal-workbench-edit">
      <label>试演对象 <select value={dialogueId} onChange={e => {
        setDialogueId(e.target.value);
        const contact = contacts.find(row => row.id === e.target.value);
        setText(contact ? String(frameIndexForTimeMs(contact.timeMs)) : parts.some(part => part.key === e.target.value)
          ? '0' : shot.dialogues.find(row => row.id === e.target.value)?.text ?? shot.name);
      }}><option value="">镜头标题</option>{shot.dialogues.map((row, index) =>
        <option key={row.id} value={row.id}>{index + 1} · {row.text.slice(0, 36)}</option>)}{parts.map(part =>
        <option key={part.key} value={part.key}>{part.label}</option>)}{contacts.map(contact =>
        <option key={contact.id} value={contact.id}>{contact.name}</option>)}</select></label>
      <label>{selectedContact ? '候选落脚帧' : selectedPart ? '为当前帧设转角（度）' : selectedDialogue ? '候选对白' : '候选标题'}
        <input type={selectedPart || selectedContact ? 'number' : 'text'} step={selectedPart ? 'any' : selectedContact ? 1 : undefined} maxLength={selectedDialogue ? 8000 : 120}
        value={text} onChange={e => setText(e.target.value)} /></label>
      <label>留存名称 <input placeholder="留空仅在当前会话试演" maxLength={120}
        value={label} onChange={e => setLabel(e.target.value)} /></label>
      <Button disabled={!session || pending || !validInput || !!repair || repairReadOnly} onClick={() => handle(run => derive(run))}>试演新版本</Button>
      {selectedDialogue && <details>
        <summary>单句自动演法对照</summary>
        {selectedDialogue.speechPerformance !== undefined || isAutomaticSpeechDisabled(selectedDialogue)
          ? <p>保留本句显式说话演法或关闭自动说话的设置。</p>
          : <><span>当前：{selectedDialogue.speechArrangement ? SPEECH_ARRANGEMENT_LABELS[selectedDialogue.speechArrangement] : '原有演法'}。仅改变原镜头此句的自动嘴型节拍和头动（共享出镜沿用本句）。自然表演沿用原有默认节拍，不改录音、时间和手修。</span>
            <Button variant="secondary" disabled={arrangementScopeBlocked(lineArrangementLines)}
              onClick={() => handle(run => trySpeechArrangements(run))}>试演三档（仅此句）</Button></>}
      </details>}
      {shot.dialogues.length > 0 && <details>
        <summary>本镜自动演法对照</summary>
        <span>本镜可选 {shotArrangementLines.length} / {shot.dialogues.length} 句。只替换已有自动对白档位，不设新对白默认值。显式说话、手修、声源与时间保留；共享出镜沿用原镜头。</span>
        {(shot.sharedSceneLink || currentProject?.shotFinals?.some(row => row.shotId === shot.id)) && <p>共享场景或定稿镜头不可在此批量修改。</p>}
        {shotArrangementLines.length > MAX_REHEARSAL_VARIANT_OPERATIONS && <p>本镜超出单次对照范围，请按角色或单句试演。</p>}
        <Button variant="secondary" disabled={arrangementScopeBlocked(shotArrangementLines)}
          onClick={() => handle(run => trySpeechArrangements(run, 'shot'))}>试演三档（本镜）</Button>
        {selectedDialogue?.characterId && <>
          <span>{characters.find(row => row.id === selectedDialogue.characterId)?.name ?? '该角色'}：本镜可选 {characterArrangementLines.length} 句。</span>
          <Button variant="secondary" disabled={arrangementScopeBlocked(characterArrangementLines)}
            onClick={() => handle(run => trySpeechArrangements(run, 'character'))}>试演三档（本镜该角色）</Button>
        </>}
      </details>}
      {setId && !candidates[0]?.castingOnly && <Button variant="secondary" disabled={pending || !validInput || candidates.length >= 32 || !!repair || repairReadOnly}
        onClick={() => handle(run => derive(run, undefined, true))}>从同起点试演</Button>}
    </div>
    {setStanceDrafts && currentProject?.id === projectId && <ActorStanceRehearsalControls key={'actor-stance:' + revision} project={currentProject} shot={shot}
      currentTimeMs={currentTimeMs} disabled={!session || pending || !visible || openStances.some(draft => draft.shotId === shot.id)}
      submit={({ operations, label }) => handle(async run => {
        const instanceId = editorProjectStore.getProjectInstanceId();
        if (!session || !currentSnapshot || currentSnapshot.revision !== revision || instanceId !== session.instanceId ||
          editorProjectStore.getSnapshot() !== currentSnapshot || currentSnapshot.project.shots.find(row => row.id === shot.id) !== shot)
          throw Error('工程或镜头已变化，请重新选择演员。');
        const opened = await run({ kind: 'start', goal: label, expectedRevision: revision, shotIds: [shot.id],
          variants: [{ label, operations }] });
        const nextSetId = String(opened.setId);
        if (editorProjectStore.getSnapshot() !== currentSnapshot || editorProjectStore.getProjectInstanceId() !== instanceId) {
          await run({ kind: 'release', setId: nextSetId });
          throw Error('工程或镜头已变化，未保留此候选。');
        }
        const entries = opened.candidates as Candidate[];
        if (entries.length !== 1 || !entries[0]) {
          await run({ kind: 'release', setId: nextSetId });
          throw Error('没有生成可核对的双人候选。');
        }
        const candidate = entries[0];
        setStanceDrafts(rows => [...rows, { shotId: shot.id, setId: nextSetId, basis: currentSnapshot, instanceId,
          candidate, previewed: false }]);
        setObservedSetId(nextSetId);
      })} />}
    {openStances.length > 0 && <section aria-label="已保留的双人候选">
      <h3>已保留的双人候选</h3>
      {openStances.map(draft => {
        const { candidate } = draft;
        const sameShot = draft.shotId === shot.id;
        const stale = draft.basis !== currentSnapshot;
        return <div className="rehearsal-workbench-row" key={draft.setId}>
          <span>{shots.find(row => row.id === draft.shotId)?.name ?? '原镜头'} · {candidate.label} · v{candidate.version}</span>
          {candidateImpactDetails(candidate)}
          {!sameShot && <p role="status">切回原镜头可预览双人候选。</p>}
          {stale && <p role="status">工程或剪法已变化；请取消双人候选后重新试排。</p>}
          <Button variant="secondary" disabled={!session || pending} onClick={() => handle(() => releaseStance(draft))}>取消双人试排</Button>
          <Button variant="secondary" aria-pressed={observedStance?.setId === draft.setId}
            disabled={!session || pending || !sameShot || stale} onClick={() => setObservedSetId(draft.setId)}>观察双人候选</Button>
          <Button variant="secondary" disabled={!session || pending || !sameShot || stale} onClick={() => handle(async run => {
            if (!checkedStance(draft)) throw Error('工程已变化；请重新试排。');
            const preview = await run({ kind: 'preview', setId: draft.setId, candidateId: candidate.id, shotId: draft.shotId,
              currentCandidate: { revision: draft.basis.revision, version: candidate.version } });
            if (preview.status !== 'previewed' || preview.candidateId !== candidate.id || preview.shotId !== draft.shotId ||
              preview.version !== candidate.version || preview.revision !== draft.basis.revision || !checkedStance(draft))
              throw Error('候选或工程版本已变化；请重新试排。');
            setStanceDrafts?.(rows => rows.map(row => row.setId === draft.setId ? { ...row, previewed: true } : row));
          })}>预览</Button>
          <Button disabled={!session || pending || !candidate.changed || !draft.previewed || !sameShot || stale}
            onClick={() => handle(async run => {
              if (!draft.previewed || !checkedStance(draft)) throw Error('须预览同一工程版本；请重新试排。');
              const confirmed = await run({ kind: 'confirm', setId: draft.setId, candidateId: candidate.id, expectedRevision: revision });
              if (!reportConfirmation(confirmed, '已采纳双人试排。')) return;
              try { await releaseStance(draft); }
              catch { setNotice(previous => previous + ' 双人试排尚未关闭，可稍后取消。'); }
            })}>采纳</Button>
        </div>;
      })}
    </section>}
    {visible && currentProject?.id === projectId && faceRepairTargetsAt(currentProject, shot.id, currentTimeMs).map(({ scope, label, choices }) =>
      <form key={scope.expressionEventId + revision} className="rehearsal-workbench-row" onSubmit={event => {
        event.preventDefault();
        if (!session) return;
        const form = new FormData(event.currentTarget);
        const approved = form.has('approve');
        const choice = form.get('appearance');
        const selected = choice ? choices[Number(choice)] : undefined;
        if (choices.length && !selected) return;
        event.currentTarget.reset();
        const { visibilityEpoch } = currentScope.current;
        const active = () => currentScope.current.visible && currentScope.current.visibilityEpoch === visibilityEpoch &&
          currentScope.current.session === session && currentScope.current.revision === revision && shotStore.getCurrentShotId() === shot.id;
        handle(async run => {
          const opened = await run({ kind: 'repair-start', expectedRevision: revision,
            scope: { ...scope, ...(selected && { occurrence: { sequenceId: selected.sequenceId, occurrenceId: selected.occurrenceId } }),
              ...(approved && { allowVerifiedRestore: true as const }) } });
          if (!active()) return;
          const id = String(opened.setId);
          const attempt = await run({ kind: 'repair-derive', setId: id, expectedRevision: revision,
            attemptId: crypto.randomUUID(), attempt: { cause: 'restore-original-face' } });
          if (!active()) return;
          if (attempt.status !== 'repair-candidate') {
            setNotice(attempt.reason === 'no-gain' ? '这段已核对，画面没有改善。' : '试修已停止，原版未改动。');
            return;
          }
          const candidate = attempt.candidate as Candidate;
          showCandidates(id, [...opened.candidates as Candidate[], candidate]);
          setRepairReadOnly(true);
          if (!approved) return;
          if (!attempt.faceComparison) {
            setNotice('剪辑后的出场无法逐帧核对，保留原版和试修。');
            return;
          }
          const request = attempt.faceComparison as Extract<Action, { kind: 'observe' }>;
          const admitted = await run(request);
          if (admitted.jobId !== request.jobId) throw Error('取景任务已变化，保留原版和试修。');
          const started = Date.now();
          while (active() && Date.now() - started < scope.maxElapsedMs) {
            const reply = await window.pandaStage.desktopAutomation.rehearsalObservationControl({
              operation: 'status', jobId: request.jobId, session, expectedRevision: revision });
            if (!active()) return;
            if (!reply.ok || reply.data.jobId !== request.jobId || reply.data.revision !== revision) break;
            if (reply.data.status === 'completed') {
              const result = await run({ kind: 'confirm', setId: id, candidateId: candidate.id, expectedRevision: revision,
                repairApproval: true, faceComparisonJobId: request.jobId });
              if (result.reason === 'no-gain') setNotice('画面没有改善，已停止试修。');
              else reportConfirmation(result, '已恢复这段原脸，可撤销。');
              return;
            }
            if (reply.data.status !== 'running') break;
            await new Promise(resolve => setTimeout(resolve, 300));
          }
          if (active()) setNotice('画面或声音尚未核实，保留原版和试修。');
        });
      }}>
        {choices.length > 0 && <select aria-label="试修出场" name="appearance" disabled={pending} required defaultValue={choices.length === 1 ? '0' : ''}>
          {choices.length > 1 && <option value="">选择出场</option>}
          {choices.map((row, index) => <option key={row.sequenceId + row.occurrenceId} value={index}>{row.label}</option>)}
        </select>}
        <Button type="submit" disabled={!session || pending}>试修{label}缺失的原脸 · F{scope.range.startFrame}–{scope.range.endFrame}</Button>
        <label><input name="approve" type="checkbox" disabled={pending} />核实改善后自动采纳</label>
      </form>)}
    <FootContactRehearsalControls shot={shot} characters={characters} disabled={!session || pending}
      start={operation => handle(async run => {
        const proposal = await run({ kind: 'start', goal: '只调整这一次抬跟', shotIds: [shot.id], expectedRevision: revision,
          allowSharedDefinitions: true, variants: [
            { label: 'B · 只抬跟', operations: [{ ...operation, delayFrames: 0 }] },
            ...(operation.delayFrames > 0 ? [{ label: `C · 抬跟再晚 ${operation.delayFrames} 帧`, operations: [operation] }] : []),
          ] });
        showCandidates(String(proposal.setId), proposal.candidates as Candidate[]);
        if (Array.isArray(proposal.limitations)) setNotice(proposal.limitations.join(''));
      })} startRepair={(scope, operation) => handle(async run => {
        const opened = await run({ kind: 'repair-start', expectedRevision: revision, scope });
        showCandidates(String(opened.setId), opened.candidates as Candidate[]);
        const budget = opened.durableBudget as { limit?: number; stopped?: unknown } | undefined;
        const stopped = DurableRepairStopSchema.safeParse(budget?.stopped);
        setRepair({ scope: budget?.limit ? { ...scope, maxAttempts: budget.limit } : scope,
          motion: { heelLiftDeg: operation.heelLiftDeg, delayFrames: operation.delayFrames },
          attempts: Number(opened.attempts ?? 0), stopped: stopped.success });
        if (stopped.success) setNotice('本处已有明确停止依据：' + {
          'no-gain': '导演判定无改善', worse: '导演判定变差', uncertain: '导演判定难以确认改善，保留原版并停止自主试修', oscillation: '原生脚部轨迹重复',
        }[stopped.data] + '。原版未改动，可继续人工对照。');
        else if (Array.isArray(opened.hypotheses)) setNotice('可对照：' + opened.hypotheses.join('、'));
      })} />
    {repair && <section aria-label="单次脚部复查">
      <h3>限定范围 · F{repair.scope.range.startFrame}–F{repair.scope.range.endFrame}</h3>
      <p>{repair.attemptsUnconfirmed ? '至少 ' : ''}{repair.attempts}/{repair.scope.maxAttempts} 次本地试修{repair.attemptsUnconfirmed ? '（最新计次待核对）' : ''}{repair.scope.durableLocalBudget ? '已占用（结果未知仍计次）' : ''}。未自动判断听感或观感，未查范围不计为通过。</p>
      {repair.outcomes?.map(row => <p key={row.cause} role={row.status === 'candidate' ? undefined : 'status'}>
        {repairCauseLabels[row.cause]}：{row.message}</p>)}
      {(repair.attemptsUnconfirmed || repair.outcomes?.some(row => row.status === 'unknown')) && !repair.scope.durableLocalBudget &&
        <Button variant="secondary" disabled={pending} onClick={() => handle(recheckRepair)}>核对当前计次与候选</Button>}
      {!repair.stopped && !repair.attemptsUnconfirmed && repair.attempts < repair.scope.maxAttempts && ['trial', 'local', 'continuous'].includes(repair.scope.tier) && <div className="rehearsal-workbench-row">
        <label>{repair.scope.ground ? '地面局部 Y 偏移' : '舞台 Y 偏移'} <input type="number" min={-32} max={32} value={groundLocalYOffset}
          onChange={event => setGroundLocalYOffset(Number(event.target.value))} /></label>
        <Button variant="secondary" disabled={pending || Math.abs(groundLocalYOffset) > 32 ||
          repair.outcomes?.some(row => row.cause === 'ground' && row.status === 'unknown') ||
          repair.successfulAttempts?.some(attempt => sameRepairAttempt(attempt, makeRepairAttempt(repair.motion, 'ground', groundLocalYOffset)))}
          onClick={() => handle(run => deriveRepairs(run, ['ground']))}>试校地面</Button>
        {repair.scope.alternate && <Button variant="secondary" disabled={pending ||
          repair.outcomes?.some(row => row.cause === 'alternate-support' && row.status === 'unknown') ||
          repair.successfulAttempts?.some(attempt => sameRepairAttempt(attempt, makeRepairAttempt(repair.motion, 'alternate-support', groundLocalYOffset)))}
          onClick={() => handle(run => deriveRepairs(run, ['alternate-support']))}>试换支点</Button>}
        {repair.scope.alternate && repair.scope.tier === 'continuous' && !repair.scope.durableLocalBudget && (() => {
          const remaining = (['ground', 'alternate-support'] as const).filter(cause =>
            !repair.outcomes?.some(row => row.cause === cause && row.status !== 'failed') &&
            !repair.successfulAttempts?.some(attempt => sameRepairAttempt(attempt, makeRepairAttempt(repair.motion, cause, groundLocalYOffset))));
          return remaining.length > 0 && <Button variant="secondary" disabled={pending || remaining.includes('ground') && Math.abs(groundLocalYOffset) > 32}
            onClick={() => handle(run => deriveRepairs(run, remaining))}>
            {remaining.length === 2 ? '同时试修两种原因' : '仅重试未完成原因'}</Button>;
        })()}
      </div>}
    </section>}
    <ReferencePhaseControls shot={shot} shots={shots} characters={characters} disabled={!session || pending || !visible}
      submit={picks => handle(async run => {
        const proposal = await run({ kind: 'combine-reference-phases', expectedRevision: revision, label: '多段参考 · 合版', picks });
        showCandidates(String(proposal.setId), proposal.candidates as Candidate[]);
        if (Array.isArray(proposal.limitations) && proposal.limitations.length) setNotice(proposal.limitations.join(' '));
      })} />
    <BatchGridControls key={projectId + ':' + shot.id + ':' + (session?.instanceId ?? '') + ':' + (session?.sessionId ?? '')}
      shot={shot} fps={editorProjectStore.getSnapshot()?.project.fps ?? 24} revision={revision}
      characters={characters} assets={editorProjectStore.getSnapshot()?.project.assets}
      disabled={!session || pending || !visible} dispatch={handle} session={session}
      submitObservation={session ? async action => {
        const admitted = await window.pandaStage.desktopAutomation.rehearsal({ name: 'rehearsal', session, action });
        return admitted.ok ? { ok: true, data: { revision: action.expectedRevision, status: 'running', playbackAvailable: false, candidates: [] } } : admitted;
      } : undefined} release={async setId => {
        const live = currentScope.current.session;
        if (!session || !live || live.sessionId !== session.sessionId || live.projectId !== session.projectId ||
            live.instanceId !== session.instanceId || editorProjectStore.getProjectInstanceId() !== session.instanceId ||
            editorProjectStore.getSnapshot()?.project.id !== session.projectId) return;
        const result = await window.pandaStage.desktopAutomation.rehearsal({ name: 'rehearsal', session, action: { kind: 'release', setId } });
        if (!result.ok && result.code !== 'NOT_FOUND') throw Error(result.message);
      }} />
    <CastingAuditionControls key={shot.id} shot={shot} characters={characters} revision={revision} disabled={!session || pending || !visible}
      receipt={candidates[0]?.castingOnly ? audition : undefined}
        preview={candidateId => handle(async run => {
          if (setId && candidates.some(row => row.id === candidateId && row.castingOnly))
            await run({ kind: 'preview', setId, candidateId, shotId: shot.id });
        })}
      submit={(input, requestId) => handle(async run => {
        const proposal = await run({ kind: 'casting-audition', input, expectedRevision: revision });
        setAudition({ input, requestId, revision, audition: proposal.audition as CastingAuditionReceipt['audition'], context: proposal.context as CastingAuditionReceipt['context'] });
        showCandidates(String(proposal.setId), proposal.candidates as Candidate[]);
      })} />
    {session && currentProject?.id === projectId && <AssetReplacementRehearsalControls key={`${session.instanceId}:${session.sessionId}:${revision}`} project={currentProject} revision={revision} session={session} disabled={pending || !visible} onStatus={setNotice} />}
    <VoiceAuditionControls key={shot.id + ':' + revision} shot={shot} shots={shots}
      projectRoot={editorProjectStore.getSnapshot()?.projectRoot} disabled={!session || pending || !visible}
      search={(search, receive) => handle(async run => {
        const data = await run({ kind: 'voice-sample-search', expectedRevision: revision, search });
        if (data.status === 'voice-samples') receive(data as ReturnType<typeof findVoiceSamples>);
      })}
      start={(input, receive, previous) => handle(async run => {
        const data = await run({ kind: 'voice-audition', expectedRevision: revision, input });
        if (data.status !== 'voice-audition-ready') throw Error('未创建试听组合。');
        receive({ id: String(data.setId), candidates: data.candidates as { id: string; label: string }[] });
        if (previous) await run({ kind: 'release', setId: previous });
      })}
      preview={(setId, candidateId, done) => handle(async run => {
        const data = await run({ kind: 'preview', shotId: shot.id, setId, candidateId });
        if (data.status === 'previewed') done();
      })}
      reveal={(setId, candidateId, done) => handle(async run => {
        const data = await run({ kind: 'voice-audition-reveal', setId, candidateId });
        if (data.status === 'voice-audition-revealed') done(data.evidence as ReturnType<typeof buildVoiceAudition>[number]['evidence']);
      })} />
    {candidates.length > 0 && <section aria-label={candidates[0]?.castingOnly ? '上次提交的试镜预览' : '当前候选'}>
      <h3>{candidates[0]?.castingOnly ? '上次提交的试镜预览' : '当前候选'}</h3>
      {(liveStances.length > 0 || liveComicObservation) && <Button variant="secondary" aria-pressed={observationSetId === setId}
        disabled={!session || pending} onClick={() => setObservedSetId(setId)}>观察当前候选</Button>}
      {candidates.map(candidate => <div className="rehearsal-workbench-row" key={candidate.id}>
        <span>{candidate.label} · v{candidate.version}{candidate.historicalOnly ? ' · 仅历史预览' : candidate.alreadyPresent ? ' · 正式版已有' : ''}</span>
        {candidateImpactDetails(candidate)}
        <Button variant="secondary" disabled={pending} onClick={() => handle(async run => {
          const preview = await run({ kind: 'preview', setId: setId!, candidateId: candidate.id, shotId: shot.id });
          if (repair && preview.status === 'previewed' && preview.version === candidate.version && preview.revision === revision) {
            setRepair({ ...repair, previewed: new Map(repair.previewed).set(candidate.id, { version: candidate.version, revision }) });
          }
        })}>预览</Button>
        {!candidate.castingOnly && <><Button variant="secondary" disabled={pending || !validInput || !!repair || repairReadOnly || candidate.historicalOnly} onClick={() => handle(run => derive(run, candidate))}>继续试演</Button>
        <Button variant="secondary" disabled={pending || !candidate.changed} onClick={() => handle(async run => {
          const retained = await run({ kind: 'retain', setId: setId!, candidateId: candidate.id, expectedRevision: revision });
          if (retained.historicalConflict === true) setNotice('冲突前的候选已只读留存。正式工程未改动。');
          reportCoverage(retained);
          await refresh(run);
        })}>留存</Button>
        {candidate.sharedImpact && <span>角色动作库会变化，需确认 {candidate.sharedImpact.affectedShotIds.length} 个镜头的引用范围。</span>}
        {repair && candidate.changed > 0 && !repair.stopped &&
          <label>看片判断<select aria-label={'判断 ' + candidate.label}
            value={repair.reviewed === candidate.id ? 'improved' : ''} disabled={pending} onChange={event => {
              const verdict = event.target.value as 'improved' | 'no-gain' | 'worse' | 'uncertain';
              if (!verdict) return;
              handle(async run => {
                const outcome = await run({ kind: 'repair-review', setId: setId!, candidateId: candidate.id, expectedRevision: revision, verdict });
                setRepair({ ...repair, reviewed: outcome.status === 'repair-reviewed' ? candidate.id : repair.reviewed,
                  stopped: outcome.status === 'repair-stopped' });
                setNotice(outcome.status === 'repair-stopped' ? '本处停止，保留已试版本与未查范围。' : '已记导演判断；尚未改正式工程。');
              });
            }}><option value="">未判定</option><option value="improved" disabled={repair.previewed?.get(candidate.id)?.version !== candidate.version ||
              repair.previewed?.get(candidate.id)?.revision !== revision}>有改善（须先预览）</option><option value="no-gain">无改善</option>
              <option value="worse">变差</option><option value="uncertain">难分</option></select></label>}
        {candidate.paths?.some(path => directorMotionKeyLocator(path)?.shotId === shot.id) && !!editorialObservation?.reviewOccurrences.length && !candidate.historicalOnly &&
          <label>采纳定位（可选）<select aria-label={candidate.label + ' 采纳出镜'} disabled={pending}
            value={selectedReviewOccurrence(candidate)?.occurrenceId ?? ''} onChange={event =>
              setReviewAppearance(event.target.value && instanceId !== null ? { candidateId: candidate.id, version: candidate.version, revision, instanceId,
                shotId: shot.id, sequenceId: editorialObservation.id, occurrenceId: event.target.value } : undefined)}>
            <option value="">只采纳源镜头，不指定出镜</option>
            {editorialObservation.reviewOccurrences.map(row => <option key={row.id} value={row.id}>{row.label}</option>)}
          </select></label>}
        {partialCandidateId === candidate.id && <Button variant="secondary" disabled={pending}
          onClick={() => setPartialCandidateId(undefined)}>先不采纳</Button>}
        <Button disabled={pending || !candidate.changed || candidate.historicalOnly || candidate.alreadyPresent || repairReadOnly ||
          (!!repair && (repair.stopped || repair.reviewed !== candidate.id || !['local', 'continuous'].includes(repair.scope.tier)))} onClick={() => handle(async run => {
          const confirmed = await run({ kind: 'confirm', setId: setId!, candidateId: candidate.id, expectedRevision: revision,
            ...(selectedReviewOccurrence(candidate) && { reviewOccurrence: selectedReviewOccurrence(candidate) }),
            ...(partialCandidateId === candidate.id ? { acceptPartialMedia: true } : {}),
            ...(repair && { repairApproval: true as const }),
            ...(candidate.sharedImpact ? { authorizeSharedImpact: true } : {}) });
          if (confirmed.status === 'retention-incomplete') {
            setPartialCandidateId(candidate.id);
            reportCoverage(confirmed);
            await refresh(run);
            return;
          }
          setPartialCandidateId(undefined);
          if (reportConfirmation(confirmed, '已采纳；原候选可从留存中找回。') && repair && confirmed.changed === true) {
            setRepair({ ...repair, stopped: true });
          } else if (repair && confirmed.status === 'repair-stopped') {
            setRepair({ ...repair, stopped: true });
          }
        })}>{partialCandidateId === candidate.id ? '接受留存缺件并采纳' : candidate.sharedImpact ? '审阅并采纳角色动作' : '采纳'}</Button></>}
      </div>)}
      {!repair && !repairReadOnly && (candidates.length > 1 || (Boolean(candidates[0]?.changed) && !candidates[0]?.historicalOnly && !candidates[0]?.alreadyPresent)) && !candidates[0]?.castingOnly && <Button variant="secondary" disabled={pending || !setId || candidates.length > 32}
        onClick={() => handle(comparePicks)}>比较并合版</Button>}
      {comparison && comparison.setId === setId && <section aria-label="合版选择">
        {comparison.revision !== revision && <p>正式工程已变更，请重新比较后再合版。</p>}
        {comparison.rows.map(({ key, candidate, change }) => <label className="rehearsal-workbench-pick" key={key}>
          <input type="checkbox" checked={selectedPicks.includes(key)} disabled={pending || comparison.revision !== revision}
            onChange={event => {
              const checked = event.target.checked;
              setSelectedPicks(previous => checked ? [...previous, key] : previous.filter(item => item !== key));
            }} />
          <span>{candidate.label} · v{candidate.version} · {pickLabel(change.path)}</span>
          <small>起点：{pickValue(change.before, change.beforePresent)} ·
            正式：{pickValue(change.current, change.currentPresent, change.targetPresent ? '空' : '目标缺失')} ·
            候选：{pickValue(change.after, change.afterPresent)}</small>
        </label>)}
        <div className="rehearsal-workbench-row">
          <Button disabled={pending || comparison.revision !== revision || selectedPicks.length === 0 || selectedPicks.length > 256}
            onClick={() => handle(run => combinePicks(run, 'report'), true)}>合成候选</Button>
          <Button variant="secondary" disabled={pending || comparison.revision !== revision || selectedPicks.length === 0 || selectedPicks.length > 256}
            onClick={() => handle(run => combinePicks(run, 'skip-conflicts'), true)}>只合无冲突项</Button>
          <Button variant="secondary" disabled={pending} onClick={() => setComparison(undefined)}>收起</Button>
        </div>
      </section>}
    </section>}
    {session && currentProject?.id === projectId && <SilhouetteObservationControls
      key={[session.sessionId, session.instanceId, shot.id, revision].join(':')} project={currentProject} shot={shot}
      getVisibilityEpoch={() => currentScope.current.visibilityEpoch}
      onSeek={timeMs => {
        if (!currentScope.current.visible || currentScope.current.session !== session) return;
        const current = editorProjectStore.getSnapshot();
        if (!visible || !current || current.project.id !== session.projectId || current.revision !== revision ||
            editorProjectStore.getProjectInstanceId() !== session.instanceId || shotStore.getCurrentShotId() !== shot.id) {
          setError('工程或镜头已变化，请重新测量图层遮挡。'); return;
        }
        timelineUiStore.seek(timeMs, shot.durationMs);
        onClose();
      }}
      revision={revision} session={session} currentTimeMs={currentTimeMs} blocked={pending || !visible} />}
    {session && observationSetId && observationGroups.length > 0 && frameCount > 0 && <>
      {observationGroups.map(group => <div key={group.setId} hidden={group.setId !== observationSetId}>
      {group.setId === liveComicObservation?.setId && !comicPreset && <p>共同节拍超出当前连续观察范围或来源不适用，可原速带声完整回看。</p>}
      <GroupObservation boneGroups={followBoneGroups} setId={group.setId} shotId={shot.id} revision={revision}
        session={session} candidates={group.candidates}
        comicBeatGroup={group.setId === liveComicObservation?.setId}
        comicBeatComparison={group.setId === liveComicObservation?.setId ? comicPreset : undefined}
        currentFrame={currentFrame}
        frameCount={frameCount} targetFollowingDisabled={!visible || targetFollowingDisabled || group.setId !== observationSetId}
        output={{ width: 960, height: 540 }} stageSize={currentProject?.id === projectId ? { width: currentProject.width, height: currentProject.height } : undefined} editorialObservation={editorialObservation} projectWindow={projectWindow}
        contactLayers={shot.layers.filter(layer => layer.source.kind === 'character' &&
          shot.timelineMarkers?.some(marker => marker.footContact?.layerId === layer.id)).map(layer => ({ id: layer.id, label: layer.name }))}
        soundChecks={(shot.effectCues ?? []).flatMap(cue => cue.audioClipIds.flatMap(clipId => {
          const clip = shot.audioClips.find(item => item.id === clipId && !item.muted && item.volume > 0);
          return clip ? [{ cueId: cue.id, clipId, label: cue.name + ' · ' + clip.name }] : [];
        })).slice(0, 128)}
        auditLayers={shot.layers.map(layer => ({ id: layer.id, label: layer.name,
          grips: layer.contactMarks?.filter(mark => mark.kind === 'grip').map(({ id, name, start }) => ({ id, name, start })) }))}
        auditSources={[
          ...shot.dialogues.slice(0, 50).map(row => ({ kind: 'dialogue' as const, id: row.id, label: '对白 · ' + row.text.slice(0, 45) })),
          ...shot.audioClips.slice(0, 50).map(row => ({ kind: 'audio-clip' as const, id: row.id, label: '音轨 · ' + row.name })),
          ...shot.timelineEvents.slice(0, 50).map(row => ({ kind: 'timeline-event' as const, id: row.id,
            label: ANY_EVENT_TYPE_LABEL[row.type] + ' · ' + (shot.layers.find(layer => layer.id === row.layerId)?.name ?? '') + ' · ' + row.startMs + ' ms' })),
          ...(shot.timelineMarkers ?? []).slice(0, 50).map(row => ({ kind: 'marker' as const, id: row.id, label: '标记 · ' + row.name })),
        ]}
        jumpToAudit={jumpToAudit}
        jumpToEyeLocation={onOccurrenceReview ? jumpToEyeLocation : undefined}
        jumpToEditorialClue={onEditorialPreview ? jumpToEditorialClue : undefined}
        declareAirborne={declareAirborne}
        jumpToContact={jumpToContact}
        adjacentShots={{ previous: adjacentShot(shots[shotIndex - 1]), next: adjacentShot(shots[shotIndex + 1]) }}
        submit={async action => {
          const admitted = await window.pandaStage.desktopAutomation.rehearsal({ name: 'rehearsal', session, action });
          // Keep the admitted ID even if the next status read is temporarily unavailable.
          // Status uses its own scoped channel; socket results can contain local file paths.
          return admitted.ok ? { ok: true, data: {
            revision: action.expectedRevision, status: 'running', playbackAvailable: false, candidates: [],
            ...(action.continuous?.previewInitialPlayback === 'target' && {
              jobId: action.jobId, queued: admitted.data.queued === true, priorityFrames: action.continuous.priorityFrames,
            }),
          } } : admitted;
        }} />
      </div>)}
    </>}
    {setSequenceRun && <section aria-label="整段排练续排"><h3>整段排练续排</h3>
      <Button variant="secondary" disabled={pending || !session || !visible} onClick={listRetainedSequences}>查询留存整段排练</Button>
      {listCurrent && <>
        {!listCurrent.rows.length && <p>暂无留存整段排练。</p>}
        {listCurrent.rows.map(row => <div className="rehearsal-workbench-row" key={row.setId}>
          <span>{row.label} · {row.paused ? '已暂停' : '失败留存'} · {row.completed}/{row.total} 步</span>
          <span>可复用 {row.reusableSteps ?? row.reusablePrefix} 步</span>
          {!row.paused && row.failure && <span>{row.failure.step} 步：{row.failure.message}</span>}
          {(row.requiresNewPlan || row.conflictStep) && <span>须明确重排，不可直接续排。</span>}
          <Button variant="secondary" disabled={pending || !!runCurrent || !row.shotIds.includes(shot.id) ||
            Boolean(row.requiresNewPlan || row.conflictStep || row.continuable !== true)}
            onClick={() => continueSequence(row)}>继续原生排练</Button>
        </div>)}
        {listCurrent.unreadable > 0 && <p>{listCurrent.unreadable} 份留存无法读取。</p>}
      </>}
      {runCurrent && <div>
        <p>续排编号：{runCurrent.planId} · {runCurrent.progress ? runCurrent.progress.status + ' · ' +
          runCurrent.progress.completed + '/' + runCurrent.progress.total + ' 步' : '结果尚待核对，不会自动重试'}</p>
        <Button variant="secondary" disabled={pending || !visible} onClick={checkSequence}>核对续排进度</Button>
        {runCurrent.revision !== revision && <p>旧正式版本的续排，仅可核对原计划状态，不打开或采纳候选。</p>}
        {runCurrent.revision === revision && runCurrent.progress?.status === 'ready' && <Button variant="secondary" disabled={pending || !visible}
          onClick={loadSequenceCandidate}>查看完整续排候选</Button>}
        {runCurrent.progress?.status === 'failed' && <p>本次续排失败；查询留存可查看新失败回执。{runCurrent.progress.failure?.message}</p>}
        {!runCurrent.progress && <Button variant="secondary" disabled={pending}
          onClick={() => void navigator.clipboard.writeText(runCurrent.planId).then(() => setNotice('已复制原续排编号。'), () => setError('无法复制续排编号。'))}>复制待核对编号</Button>}
        {runCurrent.progress && ['failed', 'ready', 'paused'].includes(runCurrent.progress.status) &&
          <Button variant="secondary" disabled={pending} onClick={() => setSequenceRun(current => current?.planId === runCurrent.planId ? undefined : current)}>关闭本次续排记录</Button>}
      </div>}
    </section>}
    <section aria-label="已留存候选"><h3>已留存候选</h3>
      {deliveryDraftId && <Button variant="secondary" disabled={pending || !session || !visible}
        onClick={() => resumeDraft(deliveryDraftId)}>找回成片关联的排练</Button>}
      {!drafts.length && <p>暂无留存。</p>}
      {drafts.map(draft => <div className="rehearsal-workbench-row" key={draft.id}>
        <span>{draft.label}{draft.retainedForConfirmation ? ' · 采纳前留存' : ''}</span>
        {draft.comicChoiceHistory ? <>
          <span>{draft.comicChoiceConfirmed ? '已采纳记录' : '采纳尚未确认'} · {draft.comicChoiceHistory.choice.purpose} ·
            {' 触发「' + draft.comicChoiceHistory.choice.cue.token + '」 ' + draft.comicChoiceHistory.triggerMs + '–' + draft.comicChoiceHistory.restoreMs + ' ms'}</span>
          <span>原对照：{draft.comicChoiceHistory.variants.map(row => row.label + (draft.comicChoiceConfirmed?.candidateId === row.candidateId ? '（当时采纳）' : '')).join('、')}。旧版仅查记录，当前工程重新试演。
            {!!draft.comicChoiceMissingImagesAtRetention?.length && ' 留存时有对照图缺件。'}</span>
          <Button variant="secondary" disabled={pending || !draft.shotIds.includes(shot.id)}
            onClick={() => jumpToComicHistory(draft.comicChoiceHistory!)}>定位原触发</Button>
        </> : <Button variant="secondary" disabled={pending || draft.liveComicCue || !draft.shotIds.includes(shot.id)}
          onClick={() => resumeDraft(draft.id)}>找回</Button>}
        <Button variant="secondary" disabled={pending || !draft.shotIds.includes(shot.id)}
          onClick={() => void navigator.clipboard.writeText(draft.id).then(() => setNotice('已复制留档编号。'),
            () => setError('无法复制留档编号。'))}>复制编号</Button>
        <Button variant="secondary" disabled={pending} onClick={event => {
          const opener = event.currentTarget;
          handle(run => discard(run, draft, opener));
        }}>移除</Button>
      </div>)}
      {unreadable > 0 && <p>本页有 {unreadable} 份留存无法读取。</p>}
      {total > PAGE_SIZE && <div className="rehearsal-workbench-row">
        <Button variant="secondary" disabled={pending || offset === 0} onClick={() => setOffset(offset - PAGE_SIZE)}>上一页</Button>
        <span>{offset + 1}–{Math.min(offset + PAGE_SIZE, total)} / {total}</span>
        <Button variant="secondary" disabled={pending || offset + PAGE_SIZE >= total} onClick={() => setOffset(offset + PAGE_SIZE)}>下一页</Button>
      </div>}
    </section>
    {impactEntry && <ImpactReworkControls entry={impactEntry} visible={visible} onPreview={onImpactPreview} />}
    {session && currentProject?.id === projectId && <ComicArtworkChoiceControls key={shot.id} project={currentProject} shot={shot}
      revision={revision} blocked={pending || !visible} dispatch={task => handle(task)} release={async setId => {
        const result = await window.pandaStage.desktopAutomation.rehearsal({ name: 'rehearsal', session, action: { kind: 'release', setId } });
        if (!result.ok && result.code !== 'NOT_FOUND') throw Error(result.message);
      }} />}
    {session && <ShotArtworkReturnControls key={session.projectId + ':' + session.instanceId}
      snapshot={currentSnapshot} assets={currentProject?.assets ?? []} revision={revision} pending={pending || !visible} handle={handle} />}
    {session && currentProject?.id === projectId && onEditorialPreview && <EditorialStorySearch
      project={currentProject} revision={revision} blocked={pending || !visible} openHistory={onStoryHistory}
      preview={(target, observedRevision) => {
        const now = editorProjectStore.getSnapshot();
        return !!now && now.project === currentProject && now.revision === observedRevision &&
          editorProjectStore.getProjectInstanceId() === session.instanceId &&
          onEditorialPreview(now.project, target.shotId, target.outputTimeMs);
      }} />}
    {session && <DirectorSelectionHistory storyTarget={storyHistory} onClearStoryTarget={onClearStoryHistory} onResumeStoryDraft={resumeDraft} session={session} revision={revision} shotId={shot.id} blocked={pending || !visible} receiptChecks={receiptChecks} locateDeferredBeat={jumpToDeferredBeat}
      rootNavigation={onEditorialPreview && currentProject?.id === projectId ? { options: (key, recorded) => directorReviewOccurrences(currentProject, key, recorded), jump: jumpToDirectorKey } : undefined} />}
    {error ? <p role="alert">{error}</p> : notice ? <p role="status">{notice}</p> : null}
  </dialog>{confirmDialog}</>;
}

type FollowBoneGroup = { label: string; key: string; bones: { label: string; key: string; layerId: string; boneId: string }[] };

function GroupObservation({ boneGroups, ...controls }: Omit<ComponentProps<typeof RehearsalObservationControls>, 'followTargets'> & {
  boneGroups: FollowBoneGroup[];
}) {
  const [followKeys, setFollowKeys] = useState<string[]>([]);
  const followTargets = boneGroups.flatMap(group => group.bones).filter(bone => followKeys.includes(bone.key))
    .map(({ layerId, boneId }) => ({ layerId, boneId }));
  return <>
    {boneGroups.length > 0 && <details><summary>跟拍骨点</summary>
      <select aria-label="跟拍骨点（最多选四个）" multiple size={Math.min(4, boneGroups.reduce((count, group) => count + group.bones.length, 0))}
        value={followKeys} onChange={event => setFollowKeys(Array.from(event.currentTarget.selectedOptions, option => option.value).slice(0, 4))}>
        {boneGroups.map(group => <optgroup label={group.label} key={group.key}>
          {group.bones.map(bone => <option key={bone.key} value={bone.key}>{bone.label}</option>)}
        </optgroup>)}
      </select>
    </details>}
    <RehearsalObservationControls {...controls} followTargets={followTargets} reachBones={boneGroups.flatMap(group => group.bones.map(bone => ({ ...bone, label: group.label + ' · ' + bone.label })))} />
  </>;
}
