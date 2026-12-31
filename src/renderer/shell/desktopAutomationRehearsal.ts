import { castingChoiceAssets, castingGridAlternatives, castingSkinChoiceAssets } from '../../shared/rehearsal-casting-grid';
import { planGenesisVisual } from '../../domain/services/GenesisVisualService';
import { readImageSourceEvidence } from '../../domain/services/PartSourceEvidenceService';
import { projectShotAssetClosure } from '../../domain/services/ProjectResourceImportPlanner';
import { prepareObservedAssetReplacement } from './desktopAutomationAssetReplacement';
import { planOccurrenceSound, planOccurrenceSoundAudition, type OccurrenceSoundAuditionPlan, type OccurrenceSoundInput } from '../../domain/services/EditorialCueRetimeService';
import { compareOccurrenceKeyNeighborhood, planOccurrenceKeyRework, planReturnedOccurrenceRetime, type OccurrenceKeyReworkInput } from '../../domain/services/ShotTakeComposeService';
import { selectExportAudioGroups } from '../../domain/selectors/editorialMix';
import { editorialClock, editorialView } from '../../domain/selectors/editorialClock';
import { editorialTimeForSource } from '../../domain/selectors/editorialTiming';
import { projectReceiptView } from '../../shared/receipt-mode';
import { prepareEnsembleHandoff, replanEnsembleHandoff } from '../../domain/services/EnsembleHandoffService';
import { assertEnsembleRhythmCameraKey, reframeEnsembleRhythmCamera } from '../../domain/services/EnsembleRhythmCameraService';
import { assertEnsembleRhythmFootSelection, assertEnsembleRhythmFootUnchanged, replanEnsembleRhythmFoot } from '../../domain/services/EnsembleRhythmFootService';
import type { ContactPass } from '../../domain/models/layer';
import { planSeatSupport } from '../../domain/services/SeatSupportService';
import { clearGeneratedContactPass } from '../../domain/services/GeneratedContactPass';
import { planEnsemblePartnerReaction, readEnsemblePartnerContact } from '../../domain/services/EnsemblePartnerReactionService';
import { planCharacterReach } from '../../domain/services/CharacterReachService';
import { characterEndEffectorLockActiveAt } from '../../domain/character-end-effector-lock';
import { prepareShot } from '../../domain/prepared-shot';
import { evaluatePreparedShotAtTime, evaluateShotAtTime } from '../../domain/evaluate-shot-at-time';
import { comicDialogueDigest } from '../../shared/rehearsal-comic-history';
import { planEnsembleRhythmClock } from '../../domain/actions/ensemble-rhythm';
import { effectDriverTime } from '../../domain/models/effectCue';
import { resolveLayerCharacter, resolveActiveSkinIdAtTime } from '../../domain/selectors/layerCharacterAppearance';
import { resolveLayerVisualParts } from '../../domain/selectors/visualParts';
import { resolveDirectorStyle } from '../../domain/scene/director-style-pass';
import { applyDesktopCharacterEdit } from './desktopAutomationCharacter';
import { editorProjectStore } from '../stores/EditorProjectStore';
import type { z as Z } from 'zod';
import type { AssemblyHandRepairOperationGuardSchema } from '../../shared/series-assembly-api';
import { sequenceCheckpointContentDigest, sequencePrefixProof, mixedStepScope, mixedStepProof, mixedCheckpointDigest, isMixedDirectKey, isMixedSequenceStep, mixedTargetKeys, sequenceKeyOutput } from './rehearsal-sequence-checkpoint';
import { serializeRehearsalRecord } from '../../shared/rehearsal-record';
import { stableReceiptJson } from '../../domain/scene/stable-receipt-json';
import { assertEditorialReviewRange, captureDirectorReviewLocations, isolateEditorialOccurrenceShot, rehearsalEditorialObservation } from '../../shared/rehearsal-editorial-observation';
import { validRehearsalDeferredBeat, rehearsalRequiredCues } from '../../domain/services/RehearsalAdoption';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { auditBoneLocation, matchesAuditNoteSource, readAuditAudioClock } from '../../domain/services/rehearsalObservationAudit';
import { buildVoiceAudition, findVoiceSamples } from '../../domain/services/VoiceAudition';
import { planGazeFollow } from '../../domain/services/GazeFollowService';
import { planDirectorIntentTrials, silentIntentPreview } from '../../domain/services/DirectorIntentRehearsal';
import { gazeLocation, type DirectorStyleGazeReceipt, type DirectorStyleReactionReceipt, type IntentNote } from '../../shared/director-intent-rehearsal-api';
import { assertShotEditable } from '../../domain/models/shotFinal';
import { resolveDialogueVoiceParts } from '../../domain/selectors/dialogue-voice';
import { artworkReturnShotBlock, groupArtworkReturnMatches, planShotArtworkReturn } from '../../domain/services/ShotArtworkReturnService';
import { repairNativeDelta, repairPermits, repairSource } from '../../domain/services/RehearsalRepairPolicy';
import { faceRepairCaptureRange, faceRepairNeedsPrivateTake, planRehearsalFaceRepair } from '../../domain/services/RehearsalFaceRepairPolicy';
import { faceRepairComparison } from '../../shared/desktop-automation-rehearsal-api';
import type { MainRepairBudget, RehearsalRepairScope } from '../../shared/rehearsal-repair-api';
import { assessCastingAudition, auditionReferenceContext } from '../../domain/services/CastingAuditionEvidence';
import { spliceReferencePhase } from '../../domain/services/ReferencePhaseSpliceService';
import { FootContactRehearsalLimit } from '../../domain/services/FootContactRehearsalService';
import { ProjectSchema } from '../../domain';
import { type RetainedBatchScreening, BatchScreeningCheckpointSchema, ComicChoiceHistorySchema, type ComicChoiceHistory, MAX_GRID_CANDIDATES, MAX_REHEARSAL_DRAFT_BYTES, RehearsalAdoptionProofSchema, RehearsalDraftSchema, extendRehearsalAdoptionProof, preservesDeferredBeats, retainedAdoptionRequirements, retainedRehearsalCoverage, type RehearsalAdoptionTarget, type RehearsalDraft, type RetainedRehearsalPreview, type ShotArtworkVersions } from '../../shared/desktop-automation-rehearsal-api';
import { applyDesktopReusableResource } from './desktopAutomationReusableResource';
import { directorReviewSource, nativeReceiptChanges, prepareDirectorReview, recordDirectorSourceSelections, reverseDirectorReview } from './desktopAutomationDirector';
import { exclusiveOccurrenceTake, occurrenceTakeSource, writeOccurrenceTake, type OccurrenceTakeTarget } from '../../domain/services/EditorialOccurrenceTake';
import { captureStyleOccurrence, needsExplicitStyleScope, directorMotionKeyLocator, directorRootKeyLocator, DirectorReceiptSchema, type DirectorReceipt, MAX_DIRECTOR_RECEIPT_BYTES } from '../../shared/desktop-automation-director-api';
import { collectExportPreparationMedia } from '../../domain/export-preparation';
import { resolveCompositionAudioClips } from '../../domain/composition-playback';
import { frameIndexForTimeMs, frameTimeMs, lastValidFrameTime, resolveTimelineFrameTime } from '../../domain/timeline/frame-grid';
import { measureRehearsalBatchCandidate, readRehearsalBatchSound, rehearsalBatchMeasurementBasis, scoreRehearsalBatchCandidate, weightRehearsalBatchMeasurement, type RehearsalBatchMeasurement } from './rehearsalBatchRanking';
import type { Project } from '../../domain/models/project';
import type { ComicListenerTrialAuthorization, ComicListenerTrialReceipt, ComicListenerEnsemble, ComicListenerLocalReceipt } from '../../domain/models/comicPerfCue';
import { insertedListenerExpressionPair } from '../../domain/services/ComicPerfCueService';
import { comicListenerOccurrenceSource, planComicListenerOccurrence, projectComicListenerOccurrence, comicListenerOccurrenceObservation } from '../../domain/services/ComicListenerOccurrenceService';
import type { ComicListenerOccurrenceProjection } from '../../domain/models/comicPerfCue';
import { followEffectCues } from '../../domain/services/EffectCueService';
import {
  analyzeRehearsalSharedImpact,
  applyRehearsalChanges,
  changedRehearsalLocks,
  matchesRehearsalChangeScope,
  rehearsalEventsConflict,
  rehearsalChanges,
  rehearsalFramingContextConflicts,
  rehearsalFramingBaseline,
  rehearsalSharedSceneDependencyConflicts,
  readRehearsalValue,
  rebaseSharedCollection,
  retimeRehearsalChanges,
  restoreRehearsalProjection,
  type RehearsalChange,
  type RehearsalScopeOptions,
  type RehearsalSelector,
} from '../../domain/services/RehearsalChanges';
import { DesktopRehearsalOperationSchema, SequenceAdoptionMediaSchema } from '../../shared/desktop-automation-api';
import type { DesktopAutomationRendererRequest, DesktopAutomationResult, RetainedRehearsalSequence } from '../../shared/desktop-automation-api';

type Command = Extract<DesktopAutomationRendererRequest['command'], { name: 'rehearsal' }>;
type Action = Command['action'];
type Variant = Extract<Action, { kind: 'derive' }>['variant'];
type BatchStart = Extract<Action, { kind: 'start-batch' }>;
type Grid = NonNullable<BatchStart['grid']>;
type GridRow = { number: number; sourceNumber?: number; parameters: readonly { label: string; value: string | number }[] };
type BatchVariant = Variant & { direction?: string; gridRow?: GridRow };
type BatchArtworkBinding = { layerId: string; version: ShotArtworkVersions };
type AdoptionGate = NonNullable<RehearsalDraft['adoptionGate']>;
type RetimeBaseline = NonNullable<RehearsalDraft['retimeBaseline']>;
type Candidate = { id: string; label: string; version: number; parentIds: string[]; project: Project; changes: RehearsalChange[];
  comicListenerOccurrence?: ComicListenerOccurrenceProjection; comicListenerTrial?: ComicListenerTrialReceipt; comicListenerEnsemble?: ComicListenerEnsemble; comicListenerLocal?: ComicListenerLocalReceipt; localListenerPreviewed?: true; adoptionGate?: AdoptionGate; followingPaths: RehearsalSelector[][]; cost: number; artworkVersions: ShotArtworkVersions[]; batchArtworkBindings?: BatchArtworkBinding[]; retained?: RehearsalDraft; retimeBaseline?: RetimeBaseline; combined?: true };

type BatchRow = { id: string; label: string; direction?: string; gridRow?: GridRow; operations?: Variant['operations']; cost: number; attempts: number;
  status: 'pending' | 'ready' | 'failed' | 'released'; error?: string; producerVersion?: string; assetIds?: string[]; confirmedRevision?: number };

type AutoBatchStatus = 'running' | 'completed' | 'stopped-session' | 'stopped-revision' | 'stopped-error';
type BatchRunner = { session: Command['session']; readLive: NonNullable<Editor['readLive']>; edit: Editor['edit'] };

type SequencePlan = {
  liveReview?: boolean;
  signature: string; total: number; completed: number; cost: number;
  status: 'running' | 'ready' | 'failed' | 'paused' | 'stopped-revision' | 'stopped-session';
  pause?: () => boolean;
  runner?: { session: Command['session']; readLive: NonNullable<Editor['readLive']>; advance: () => void };
  failure?: { step: number; operation: string; message: string };
  retained?: RetainedRehearsalSequence;
  failureRetention?: 'pending' | 'retained' | 'unavailable';
  reusedPrefix?: number;
  mixed?: true;
  reusedSteps?: number;
  stepStates?: RetainedRehearsalSequence['stepStates'];
  recalculatedSteps?: number;
  media?: NonNullable<RetainedRehearsalSequence['checkpoint']>['assets'];
  mixedConflict?: RetainedRehearsalSequence['mixedConflict'];
  candidateId?: string;
  inputCost: number;
};
type StyleSwitch = { previousReviewId: string; free: Project; keptChannel?: 'sound' | 'gaze' };
type Set = {
  privateStyle?: OccurrenceTakeTarget;
  assetReplacement?: true;
  occurrenceKey?: { input: OccurrenceKeyReworkInput; review?: { revision: number; source: Project;
    plan: Extract<ReturnType<typeof planOccurrenceKeyRework>, { status: 'ready' }>; viewed: boolean; returned?: boolean };
    accepted?: { revision: number; takeId: string }; conflict?: string; acceptedArchive?: RehearsalDraft };
  ensembleGrip?: true;
  ensembleFraming?: true;
  ensemblePartner?: true;
  id: string; goal: string; shotIds: string[]; base: Project; revision: number;
  scopeOptions: RehearsalScopeOptions;
  retainedOrigin?: RehearsalDraft;
  assemblyHandRepair?: Z.infer<typeof AssemblyHandRepairOperationGuardSchema>;
  assemblyHandPreviewed?: boolean;
  liveComicCue?: true;
  comicListenerTrial?: ComicListenerTrialAuthorization;
  listenerEnsembleTrial?: true;
  comicOccurrenceScope?: ComicListenerEnsemble['scope'];
  comicOccurrenceAccepted?: { candidateId: string; projection: ComicListenerOccurrenceProjection; revision: number };
  soundTrial?: true;
  previewGeneration?: number;
  occurrenceSound?: { sourceAssetId: string; sequenceId: string; occurrenceId: string; cueId: string; clipId: string; unavailable: { mode: OccurrenceSoundInput['mode']; reason: string }[]; accepted?: { takeId: string; revision: number }; choices: Map<string, { mode: OccurrenceSoundInput['mode']; plan: ReturnType<typeof planOccurrenceSound> }>; viewed: globalThis.Set<string> };
  comicChoiceHistory?: ComicChoiceHistory;
  comicLiveArtwork?: Map<string, NonNullable<RehearsalDraft['comicLiveArtwork']>>;
  comicChoiceHistoryUnavailable?: true;
  explicitBatchArtwork?: true;
  crossBatchLocks?: RehearsalSelector[][];
  castingOnly?: true;
  screeningStage?: string;
  screeningActivated?: string;
  voiceAudition?: { level: 'matched-copy' | 'manual-copy'; evidence: Map<string, ReturnType<typeof buildVoiceAudition>[number]['evidence']>; previewed: globalThis.Set<string> };
  originalAudioIds?: ReadonlySet<string>;
  repairReadOnly?: true;
  repair?: { scope: RehearsalRepairScope; started: number; attempts: number; curveBases?: readonly string[]; observedCurves: Map<string, true>;
    stopped?: 'no-gain' | 'worse' | 'uncertain' | 'oscillation' | 'time-cap' | 'attempt-cap';
    previewed: Map<string, { version: number; revision: number }>; reviewedId?: string; accepted?: string };
  candidates: Map<string, Candidate>;
  sequence?: SequencePlan;
  batch?: { rows: BatchRow[]; signature: string; grid?: Grid; baselineDigest?: string; gridCost?: number; lockedPaths?: RehearsalSelector[][]; autoStatus?: AutoBatchStatus; runner?: BatchRunner;
    measurement?: { basis: string; cost: number; candidates: WeakMap<Candidate, { version: number; signature: string; value: RehearsalBatchMeasurement }> } };
  intent?: { mode?: 'style-camera' | 'style-sound' | 'style-gaze' | 'style-scene'; styleCameraTimeMs?: number; styleRuleId?: string; cameraSwitch?: NonNullable<NonNullable<DirectorReceipt['styleChoice']>['cameraSwitch']>; soundSwitch?: NonNullable<NonNullable<DirectorReceipt['styleChoice']>['soundSwitch']>; styleSwitch?: StyleSwitch; replacedStyleOccurrence?: NonNullable<DirectorReceipt['styleChoice']>['occurrence']; styleGaze?: DirectorStyleGazeReceipt; styleReaction?: DirectorStyleReactionReceipt; revealed: boolean; viewed: Map<string, number>; notes: Map<string, IntentNote & { version: number }>; skipped: number[] };
};
type Editor = {
  current: { project: Project; revision: number };
  readLive?: () => (Editor['current'] & { instanceId: number }) | undefined;
  verifiedDraft?: RehearsalDraft;
  directorReceipt?: DirectorReceipt;
  retainedSequence?: RetainedRehearsalSequence;
  retainedScreening?: RetainedBatchScreening;
  activateScreening?: string;
  unavailableSequenceImages?: readonly string[];
  retainFailedSequence?: (setId: string, revision: number) => Promise<boolean>;
  stagedMixed?: NonNullable<RetainedRehearsalSequence['mixedCheckpoint']>;
  stagedMixedReceipt?: string;
  stagedPrefix?: { proof: NonNullable<RetainedRehearsalSequence['checkpoint']>; completed: number; receiptId: string; priorPlan: RetainedRehearsalSequence['plan'] };
  prepareConfirmation?: true;
  confirmationId?: string;
  voiceLevelVerified?: true;
  mainRepairBudget?: MainRepairBudget;
  occurrenceKeyMediaProbe?: true;
  verifiedVisibleHandMarkId?: string;
  edit: (project: Project, operation: Variant['operations'][number]) => Project;
  preview: (project: Project, shotId: string, retained?: RetainedRehearsalPreview, range?: 'shot' | 'project', startPausedAtMs?: number, verifyLiveSource?: true, soundAudition?: OccurrenceSoundAuditionPlan) => boolean;
  readPreviewGeneration?: () => number | undefined;
  closePreview?: () => void;
  verifiedSoundAssetId?: string;
  commit: (project: Project, label?: string) => number;
};

const sets = new Map<string, Set>();
// Bind Main's async checks to the actual prepared candidate, without retaining
// released candidates or exposing a second user-facing candidate ID.
const preparedConfirmations = new WeakMap<Candidate, string>();
const CHANGE_BUDGET = 8 * 1024 * 1024;
const BATCH_ROW_COST = 256;
const retainedBatchRowCost = (row: Pick<BatchRow, 'gridRow'>) =>
  BATCH_ROW_COST + (row.gridRow ? JSON.stringify(row.gridRow).length * 2 : 0);
let boundProject: Command['session'] | undefined;
let batchTurnPending = false;
let lastRunBatchId: string | undefined;
const AUTO_BATCH_TURN_MS = 24;
const AUTO_BATCH_ITEMS_PER_TURN = 2;
const SEQUENCE_STEPS_PER_TURN = 12;
// Per-turn work stays on the native Project operations; do not accidentally
// admit an operation that starts its own background, history or media workflow.
const SEQUENCE_OPERATIONS = new Set<Variant['operations'][number]['name']>([
  'layer.controller.create-and-bind', 'layer.place', 'layer.edit', 'layer.keyframe', 'camera.edit',
  'character.bone.keyframe', 'character.face.keyframe', 'character.part.keyframe',
  'audio.place', 'audio.edit', 'effects.marker.set', 'effects.audio.timing',
]);

function scheduleRehearsalBatchTurn() {
  if (batchTurnPending) return;
  const pending = [...sets.values()].filter(set => set.batch?.runner || set.sequence?.runner);
  if (!pending.length) return;
  batchTurnPending = true;
  const turn = () => {
    batchTurnPending = false;
    const active = [...sets.values()].filter(set => set.batch?.runner || set.sequence?.runner);
    if (!active.length) return;
    const previous = active.findIndex(set => set.id === lastRunBatchId);
    const set = active[(previous + 1) % active.length]!;
    lastRunBatchId = set.id;
    const sequence = set.sequence;
    if (sequence?.runner) {
      const { session, readLive, advance } = sequence.runner;
      try {
        const live = readLive();
        if (!live || live.instanceId !== session.instanceId || live.project.id !== session.projectId ||
            boundProject?.sessionId !== session.sessionId || boundProject.projectId !== session.projectId ||
            boundProject.instanceId !== session.instanceId) {
          sequence.status = 'stopped-session';
        } else if (live.revision !== set.revision && !sequence.liveReview) {
          sequence.status = 'stopped-revision';
        } else advance();
      } catch {
        sequence.status = 'failed';
      } finally {
        if (sequence.status !== 'running') {
          sequence.cost = sequence.retained ? sequence.inputCost + JSON.stringify(sequence.retained.checkpoint ?? null).length * 2 : 256;
          delete sequence.runner;
          delete sequence.pause;
        }
        scheduleRehearsalBatchTurn();
      }
      return;
    }
    const batch = set.batch!;
    const runner = batch.runner!;
    const finish = (status: AutoBatchStatus) => {
      batch.autoStatus = status;
      delete batch.runner;
    };
    try {
      const live = runner.readLive();
      if (!live || live.instanceId !== runner.session.instanceId || live.project.id !== runner.session.projectId ||
          boundProject?.sessionId !== runner.session.sessionId || boundProject.projectId !== runner.session.projectId ||
          boundProject.instanceId !== runner.session.instanceId) {
        finish('stopped-session');
      } else if (live.revision !== set.revision) {
        finish('stopped-revision');
      } else {
        const candidateIds = batch.rows.filter(row => row.status === 'pending')
          .slice(0, AUTO_BATCH_ITEMS_PER_TURN).map(row => row.id);
        if (candidateIds.length) {
          const response = executeDesktopRehearsal({ name: 'rehearsal', session: runner.session,
            action: { kind: 'batch-advance', setId: set.id, expectedRevision: set.revision, candidateIds },
          }, {
            current: live,
            edit: runner.edit,
            preview: () => false,
            commit: () => { throw new Error('Background rehearsal must never edit the formal Project.'); },
          });
          if (!response.ok) finish('stopped-error');
        }
        if (batch.runner && !batch.rows.some(row => row.status === 'pending')) finish('completed');
      }
    } catch {
      finish('stopped-error');
    } finally {
      scheduleRehearsalBatchTurn();
    }
  };
  // An inactive editor can throttle chained timers by minutes. Yield between
  // bounded live-review slices via the event queue, keeping foreground edits
  // and the per-turn project/session checks in the same renderer.
  if (pending.some(set => set.sequence?.liveReview && set.sequence.runner) &&
      typeof window !== 'undefined' && typeof window.MessageChannel === 'function') {
    const { port1, port2 } = new window.MessageChannel();
    port1.onmessage = () => {
      port1.close();
      port2.close();
      turn();
    };
    port2.postMessage(null);
  } else {
    setTimeout(turn, AUTO_BATCH_TURN_MS);
  }
}

function sequenceDeclarationError(project: Project, { shotIds, variant }: RetainedRehearsalSequence['plan']): string | undefined {
  if (new Set(shotIds).size !== shotIds.length ||
      shotIds.some(id => !project.shots.some(shot => shot.id === id && !shot.sharedSceneLink))) {
    return '请声明不重复、未附接共享布景的现有镜头。';
  }
  const unsupported = variant.operations.findIndex(operation =>
    !SEQUENCE_OPERATIONS.has(operation.name) || !('shotId' in operation) || !shotIds.includes(operation.shotId));
  if (unsupported !== -1) return `第 ${unsupported + 1} 项不属于整段排练可用的原生编辑或不在声明镜头中。`;
}

function isExplicitBatchArtwork(operation: Variant['operations'][number]) {
  return operation.name === 'shot.artwork-return' && operation.input.targets?.every(target => target.partId === undefined);
}

function gridSteps(axis: Grid['axes'][number], index: number): Variant['operations'] {
  if (axis.kind !== 'casting-role') return [gridStep(axis, index)];
  const choice = axis.choices.find(item => item.id === axis.values[index]);
  if (!choice) throw Error('选角配方缺少明确映射。');
  return [{ name: 'c02.skin', operation: { kind: 'replace-character', shotId: axis.shotId, layerId: axis.layerId,
    targetCharacterId: choice.characterId, migrateDialogues: true } },
    ...(choice.action ? [{ name: 'action.edit' as const, shotId: axis.shotId, layerId: axis.layerId,
      edit: { kind: 'place' as const, ...choice.action } }] : [])];
}

function gridStep(axis: Exclude<Grid['axes'][number], { kind: 'casting-role' }>, index: number): Variant['operations'][number] {
  const shot = { shotId: axis.shotId };
  switch (axis.kind) {
    case 'layer-root-key': return { ...shot, name: 'layer.keyframe', layerId: axis.layerId,
      edit: { kind: 'upsert', timeMs: axis.timeMs, values: { [axis.property]: axis.values[index]! } } };
    case 'camera-zoom': return { ...shot, name: 'camera.edit',
      edit: { kind: 'key.set', timeMs: axis.timeMs, changes: { zoom: axis.values[index]! } } };
    case 'audio-volume': return { ...shot, name: 'audio.edit', clipId: axis.clipId,
      edit: { kind: 'volume', volume: axis.values[index]! } };
    case 'casting-skin': return { name: 'c02.skin', operation: { kind: 'assign', targets: [{ shotId: axis.shotId, layerId: axis.layerId }], skinId: axis.values[index]! } };
    case 'artwork-source': return { ...shot, name: 'shot.artwork-return',
      input: { originalAssetId: axis.originalAssetId, replacementAssetId: axis.values[index]!, targets: [{ layerId: axis.layerId }] } };
  }
}

/** Only an explicitly declared background axis may invoke the existing
 * ordinary visual-source planner. Generic artwork return still rejects a
 * background and the batch retains the same exact before/after byte bindings. */
function gridSceneBackground(grid: Grid | undefined, operation: Variant['operations'][number]) {
  if (operation.name !== 'shot.artwork-return' || operation.input.targets?.length !== 1 ||
      operation.input.targets[0]?.partId || operation.input.calibration || operation.input.comicChoice) return;
  const { originalAssetId, replacementAssetId } = operation.input, layerId = operation.input.targets[0]!.layerId;
  const axis = grid?.axes.find(row => row.kind === 'artwork-source' && row.sceneBackground &&
    row.shotId === operation.shotId && row.layerId === layerId && row.originalAssetId === originalAssetId &&
    row.values.includes(replacementAssetId));
  if (axis?.kind === 'artwork-source') return { axis, replacementAssetId };
}
function applyGridSceneBackground(project: Project, selected: NonNullable<ReturnType<typeof gridSceneBackground>>) {
  const { axis, replacementAssetId } = selected;
  const shot = project.shots.find(row => row.id === axis.shotId);
  const layer = shot?.layers.find(row => row.id === axis.layerId);
  const original = project.assets.find(row => row.id === axis.originalAssetId);
  const replacement = project.assets.find(row => row.id === replacementAssetId);
  if (!shot || artworkReturnShotBlock(project, shot) || shot.backgroundLayerId !== axis.layerId ||
      !layer || layer.locked || layer.source.kind !== 'asset' || layer.source.assetId !== axis.originalAssetId ||
      layer.source.artworkRegistration || layer.visualPlaceholder || layer.localProp || layer.pinWarp || layer.compositionCrop ||
      layer.parentLayerId || layer.parentAttachment || layer.parentSpaceOffset || layer.parentKeys?.length ||
      layer.shotMotion || layer.proceduralMotion?.length || layer.visualEffects || layer.effectStack?.length ||
      layer.maskTargets?.length || layer.particleEmitter || layer.adjustment || layer.contactMarks?.length ||
      layer.contactPasses?.length || shot.layers.some(row => row.parentLayerId === layer.id ||
        row.parentKeys?.some(key => key.parentLayerId === layer.id) || row.maskTargets?.includes(layer.id)) ||
      shot.timelineEvents.some(event => event.layerId === layer.id) || shot.effectCues?.some(cue=>cue.layerIds.includes(layer.id)) ||
      original?.kind !== 'image' || replacement?.kind !== 'image' || replacement.usage !== 'background' ||
      !original.sha256 || !replacement.sha256 || original.sha256 === replacement.sha256 ||
      original.width !== replacement.width || original.height !== replacement.height ||
      readImageSourceEvidence(project, replacement.id, 'project-use').status === 'restricted')
    throw Error('布景轴仅接受未锁定的独立普通背景、用途已登记的同尺寸画稿；保留复杂登记、受限画稿和原场景。');
  editorProjectStore.assertAssetNotDeleting(original.id);
  editorProjectStore.assertAssetNotDeleting(replacement.id);
  return planGenesisVisual(project, { kind: 'replace', shotId: shot.id, layerId: layer.id, assetId: replacement.id }).project;
}

function gridSkinAssignment(grid: Grid | undefined, operation: Variant['operations'][number]) {
  if (operation.name !== 'c02.skin' || operation.operation.kind !== 'assign' || operation.operation.targets.length !== 1) return undefined;
  const target = operation.operation.targets[0]!, skinId = operation.operation.skinId;
  if (typeof skinId !== 'string') return undefined;
  const axis = grid?.axes.find(axis => axis.kind === 'casting-skin' && axis.shotId === target.shotId &&
    axis.layerId === target.layerId && axis.values.includes(skinId));
  return axis?.kind === 'casting-skin' ? { axis, skinId } : undefined;
}

function selectedGridSkins(project: Project, grid: Grid | undefined, row: BatchRow) {
  return (grid?.axes ?? []).flatMap(axis => {
    if (axis.kind !== 'casting-skin') return [];
    const value = row.gridRow?.parameters.find(parameter => parameter.label === axis.label)?.value;
    if (typeof value !== 'string' || !axis.values.includes(value) || castingSkinChoiceAssets(project, axis, value).unavailable)
      throw Error('具名造型缺失、不属于原角色，或当前图层有保护的换肤事件。');
    return [{ axis, skinId: value }];
  });
}

function assertGridSkinResult(project: Project, selected: ReturnType<typeof selectedGridSkins>, baseline?: Project) {
  for (const { axis, skinId } of selected) {
    const shot = project.shots.find(row => row.id === axis.shotId);
    const layer = shot?.layers.find(row => row.id === axis.layerId);
    if (layer?.source.kind !== 'character' || layer.source.characterId !== axis.characterId || layer.characterAppearance?.skinId !== skinId ||
        castingSkinChoiceAssets(project, axis, skinId).unavailable)
      throw Error('原生造型产物与批准的实例及实际生效的皮肤部件不一致。');
    if (!baseline) continue;
    const priorShot = baseline.shots.find(row => row.id === axis.shotId);
    const priorLayer = priorShot?.layers.find(row => row.id === axis.layerId);
    if (!priorLayer || !priorShot) throw Error('原成员不可核对。');
    const actor = baseline.characters.find(row => row.id === axis.characterId);
    if (resolveActiveSkinIdAtTime(actor, priorLayer, priorShot.timelineEvents, 0) === skinId) continue;
    // One native initial frame, not a render or creative assessment: do not
    // report a different wardrobe when all changed roles are actually hidden
    // behind the instance's preserved geometry, expression or private art.
    const visibleRoles = (p: Project) => {
      const owner = p.shots.find(row => row.id === axis.shotId)!;
      const evaluated = evaluateShotAtTime(owner, 0, p).layers.find(row => row.id === axis.layerId);
      if (!evaluated?.visible || evaluated.opacity <= 0 || evaluated.parentSpaceUnavailable) return [];
      return resolveLayerVisualParts(p, owner, evaluated, 0, undefined, { omitTemporalEffects: true }).parts
        .filter(part => part.visible !== false && (part.opacity ?? 1) > 0 && part.assetId)
        .map(part => [part.slot, part.assetId, part.localRect, part.imageTransform]);
    };
    if (stableReceiptJson(visibleRoles(baseline)) === stableReceiptJson(visibleRoles(project)))
      throw Error('所选具名皮肤在原生首帧没有可核对的有效造型差异；保留原精修。');
  }
}

function sampleGridIndexes(grid: Grid): number[] {
  const count = grid.axes.reduce((product, axis) => product * axis.values.length, 1);
  const pool = Array.from({ length: count }, (_, i) => i);
  const sampling = grid.sampling;
  if (!sampling) return pool;
  const uniform = (rows: number[], size: number) =>
    Array.from({ length: size }, (_, i) => rows[Math.floor((i + .5) * rows.length / size)]!);
  if (sampling.kind === 'uniform') return uniform(pool, sampling.count);
  const seedRank = (index: number) => bytesToHex(sha256(stableReceiptJson([sampling.seed, index])));
  const ranks = new Map(pool.map(index => [index, seedRank(index)]));
  const compareSeed = (a: number, b: number) => ranks.get(a)! < ranks.get(b)! ? -1 : ranks.get(a)! > ranks.get(b)! ? 1 : a - b;
  if (sampling.kind === 'random') return pool.sort(compareSeed).slice(0, sampling.count);
  // Focus half the review budget on nearest points in the declared
  // discrete parameter grid, using the remaining half for global coverage.
  // Distance is in axis-index units, not label order or mixed physical units.
  const coordinate = (row: number) => grid.axes.map(axis => {
    const stride = grid.axes.slice(grid.axes.indexOf(axis) + 1).reduce((n, item) => n * item.values.length, 1);
    return Math.floor(row / stride) % axis.values.length;
  });
  const focus = coordinate(sampling.focusRow - 1);
  const distance = (row: number) => coordinate(row).reduce((sum, value, i) => sum + (value - focus[i]!) ** 2, 0);
  const near = [...pool].sort((a, b) => distance(a) - distance(b) || compareSeed(a, b)).slice(0, Math.ceil(sampling.count / 2));
  return [...near, ...uniform(pool.filter(index => !near.includes(index)), sampling.count - near.length)];
}

function expandBatchGrid(grid: Grid): BatchVariant[] {
  const count = grid.axes.reduce((product, axis) => product * axis.values.length, 1);
  return sampleGridIndexes(grid).map((row, offset) => {
    // Mixed radix in declaration order: the last selected axis changes fastest.
    let stride = count, remainder = row;
    const indexes = grid.axes.map(axis => {
      stride /= axis.values.length;
      const index = Math.floor(remainder / stride);
      remainder %= stride;
      return index;
    });
    const number = offset + 1;
    return { label: `${grid.labelPrefix} ${number}`, operations: grid.axes.flatMap((axis, i) => gridSteps(axis, indexes[i]!)),
      gridRow: { number, ...(grid.sampling && { sourceNumber: row + 1 }), parameters: grid.axes.map((axis, i) => ({ label: axis.label, value: axis.values[indexes[i]!]! })) } };
  });
}

const batchBaselineDigest = (project: Project) => bytesToHex(sha256(stableReceiptJson(project)));

function ordinaryArtworkChanges(base: Project, result: Project, shotIds: readonly string[]) {
  return shotIds.flatMap(shotId => {
    const before = base.shots.find(shot => shot.id === shotId);
    const after = result.shots.find(shot => shot.id === shotId);
    if (!before || !after || before.layers === after.layers) return [];
    const afterLayers = new Map(after.layers.map(layer => [layer.id, layer.source]));
    return before.layers.flatMap(layer => {
      const source = afterLayers.get(layer.id);
      return layer.source.kind === 'asset' && source?.kind === 'asset' && source.assetId !== layer.source.assetId
        ? [{ shotId, layerId: layer.id, before: layer.source.assetId, after: source.assetId }] : [];
    });
  });
}

function imageLayerBindings(shots: Project['shots'], imageIds: ReadonlySet<string>) {
  return shots.flatMap(shot => shot.layers.flatMap(layer =>
    (layer.source.kind === 'asset' || layer.source.kind === 'video') && imageIds.has(layer.source.assetId)
      ? [{ shotId: shot.id, layerId: layer.id, assetId: layer.source.assetId }] : []));
}

/** Restore the retained image binding on both sides when the candidate
 * did not author a source change, so it does not become an editable delta. */
function restoreRetainedImageBindings(base: Project, projection: Project, sources: NonNullable<RehearsalDraft['imageLayerSources']>) {
  const bindings = new Map(sources.map(({ shotId, layerId, assetId }) => [shotId + '/' + layerId, assetId]));
  const projectedShots = new Map(projection.shots.map(shot => [shot.id, shot]));
  const restore = (project: Project, isBase: boolean): Project => ({
    ...project,
    shots: project.shots.map(shot => ({ ...shot, layers: shot.layers.map(layer => {
      const assetId = bindings.get(shot.id + '/' + layer.id);
      if (!assetId || (layer.source.kind !== 'asset' && layer.source.kind !== 'video') || layer.source.assetId === assetId) return layer;
      if (isBase) {
        const candidateSource = projectedShots.get(shot.id)?.layers.find(row => row.id === layer.id)?.source;
        if (candidateSource?.kind !== layer.source.kind || candidateSource.assetId !== layer.source.assetId) return layer;
      }
      return { ...layer, source: { ...layer.source, assetId } };
    }) })),
  });
  return { base: restore(base, true), projection: restore(projection, false) };
}

const result = (data: Record<string, unknown>): DesktopAutomationResult => ({ ok: true, data });
const retimeShotDigest = (project: Project, shotId: string) => {
  const shot = project.shots.find(row => row.id === shotId);
  return shot && bytesToHex(sha256(stableReceiptJson(shot)));
};
const pathKey = (path: RehearsalSelector[]) => JSON.stringify(path);
const pathKeys = (paths: RehearsalSelector[][]) => new Set(paths.map(pathKey));
const changeKeys = (changes: RehearsalChange[]) => pathKeys(changes.map(change => change.path));

function candidateImpact(before: Project, after: Project, changes: RehearsalChange[], inherited: RehearsalSelector[][]) {
  const chosen = pathKeys(inherited);
  const followingPaths = changes.flatMap(change => chosen.has(pathKey(change.path)) ? [change.path] : []);
  const directPaths = changes.flatMap(change => chosen.has(pathKey(change.path)) ? [] : [change.path]);
  const ids = new Map(before.shots.map(shot => [shot.id, shot]));
  const result = new Map(after.shots.map(shot => [shot.id, shot]));
  const labels = (paths: RehearsalSelector[][]) => {
    const rows = new Map<string, { label: string; beforeMs?: number; afterMs?: number; clipId?: string; shotId: string }>();
    for (const path of paths) {
      const [, owner, collection, member, property] = path;
      if (!owner || !('id' in owner) || !collection || !('field' in collection)) continue;
      const shotId = owner.id, group = collection.field;
      const memberId = member && 'id' in member ? member.id : undefined;
      const field = property && 'field' in property ? property.field : undefined;
      const previous = ids.get(shotId), final = result.get(shotId);
      const key = [shotId, group, memberId, group === 'layers' && field === 'parentKeys'].join(':');
      if (rows.has(key) || !previous || !final || group === 'effectCues') continue;
      if (group === 'audioClips') {
        const oldClip = previous.audioClips.find(clip => clip.id === memberId);
        const clip = final.audioClips.find(clip => clip.id === memberId);
        if (oldClip && clip) rows.set(key, { label: clip.name, beforeMs: oldClip.startMs, afterMs: clip.startMs, clipId: clip.id, shotId });
      } else if (group === 'timelineMarkers') {
        const oldMarker = previous.timelineMarkers?.find(marker => marker.id === memberId);
        const marker = final.timelineMarkers?.find(marker => marker.id === memberId);
        if (marker) rows.set(key, { label: marker.name, beforeMs: oldMarker?.timeMs, afterMs: marker.timeMs, shotId });
      } else if (group === 'layers') {
        const layer = final.layers.find(row => row.id === memberId);
        if (layer) rows.set(key, { label: field === 'parentKeys' ? `道具交接 · ${layer.name}` : `效果 · ${layer.name}`, shotId });
      } else if (group === 'timelineEvents') {
        const event = final.timelineEvents.find(row => row.id === memberId);
        const oldEvent = previous.timelineEvents.find(row => row.id === memberId);
        if (event) rows.set(key, { label: '动作或效果 · ' + (final.layers.find(layer => layer.id === event.layerId)?.name ?? '镜头'),
          beforeMs: oldEvent?.startMs, afterMs: event.startMs, shotId });
      } else if (group === 'dialogues') {
        const line = final.dialogues.find(row => row.id === memberId);
        if (line) rows.set(key, { label: '对白 · ' + line.text.slice(0, 24), shotId });
      } else if (group === 'camera') rows.set(key, { label: '运镜关键帧', shotId });
      else if (group === 'name') rows.set(key, { label: '镜头标题', shotId });
    }
    return [...rows.values()];
  };
  const fixedSoundTimings = [];
  for (const [shotId, oldShot] of ids) {
    const shot = result.get(shotId);
    if (!shot || oldShot === shot) continue;
    for (const cue of shot.effectCues ?? []) {
      const previous = oldShot.effectCues?.find(row => row.id === cue.id);
      if (!previous) continue;
      for (const clipId of cue.lockedAudioClipIds ?? []) {
        if (previous.lastDriverMs === cue.lastDriverMs && previous.lockedAudioClipIds?.includes(clipId)) continue;
        const prior = oldShot.audioClips.find(clip => clip.id === clipId);
        const clip = shot.audioClips.find(row => row.id === clipId);
        if (prior && clip && clip.startMs === prior.startMs && clip.endMs === prior.endMs) {
          fixedSoundTimings.push({ shotId, cueId: cue.id, clipId, label: clip.name, atMs: clip.startMs });
        }
      }
    }
  }
  const followingEffects = labels(followingPaths);
  return { directPaths, followingPaths, directEdits: labels(directPaths), followingEffects,
    linkedSoundChanges: followingEffects.filter(row => row.clipId !== undefined && row.beforeMs !== row.afterMs),
    ...(fixedSoundTimings.length && { fixedSoundTimings }) };
}

function reportsCueImpact(candidate: Candidate) {
  return candidate.followingPaths.length > 0 || candidate.changes.some(({ path: [, , owner] }) =>
    owner && 'field' in owner && owner.field === 'effectCues');
}

function summary(candidate: Candidate, projectForImpact: Project) {
  const blockedExpressions = candidate.comicListenerEnsemble?.members.flatMap(member => {
    if (member.channel !== 'expression') return [];
    const occurrence = candidate.comicListenerOccurrence;
    const inserted = occurrence ? projectForImpact.shots.some(shot => {
      if (!candidate.project.editorialSequences?.some(sequence => sequence.id === occurrence.scope.sequenceId &&
          sequence.occurrences.some(row => row.id === occurrence.scope.occurrenceId && row.shotId === shot.id))) return false;
      const original = comicListenerOccurrenceSource(projectForImpact, shot.id, occurrence.scope).span.shot;
      const projected = editorialClock(editorialView(candidate.project, occurrence.scope.sequenceId!)).spans
        .find(row => row.occurrence?.id === occurrence.scope.occurrenceId)?.shot;
      return projected && insertedListenerExpressionPair(original, projected, member.listenerLayerId);
    }) : candidate.project.shots.some(shot => {
      const baseShot = projectForImpact.shots.find(row => row.id === shot.id);
      return baseShot && insertedListenerExpressionPair(baseShot, shot, member.listenerLayerId);
    });
    return inserted ? [] : [member.listenerLayerId];
  });
  const impact = analyzeRehearsalSharedImpact(projectForImpact, candidate.project);
  return {
    id: candidate.id, version: candidate.version, label: candidate.label, parentIds: candidate.parentIds,
    ...(candidate.comicListenerTrial && { comicListenerTrial: candidate.comicListenerTrial }),
    ...(candidate.comicListenerEnsemble && { comicListenerEnsemble: candidate.comicListenerEnsemble }),
    ...(candidate.comicListenerLocal && { comicListenerLocal: candidate.comicListenerLocal }),
    ...(candidate.comicListenerOccurrence && { comicListenerOccurrence: candidate.comicListenerOccurrence }),
    ...(blockedExpressions?.length && { blockedExpressions }),
    changed: candidate.changes.length, paths: candidate.changes.map(change => change.path),
    ...(reportsCueImpact(candidate) ? candidateImpact(projectForImpact, candidate.project, candidate.changes, candidate.followingPaths) : {}),
    ...(impact.hasSharedChanges ? { sharedImpact: impact } : {}),
  };
}

/** Source safety is independent of whether optional comparison metadata can
 * be retained. Each visual no-gag row must match a native B cue/layer; a pure
 * mute row keeps the explicitly referenced original source layers in this Shot. */
function comicLiveArtworkGuards(set: Set, variants: readonly Variant[], rows: readonly ReturnType<typeof summary>[]) {
  const guards = new Map<string, NonNullable<RehearsalDraft['comicLiveArtwork']>>();
  const replacements = variants.flatMap((variant, index) => {
    const op = variant.operations[0], row = rows[index + 1];
    const candidate = row && set.candidates.get(row.id);
    const version = candidate?.artworkVersions[0];
    return op?.name === 'shot.artwork-return' && op.input.comicChoice && version
      ? [{ cue: op.input.comicChoice.cue, layerId: op.input.targets?.[0]?.layerId, version }] : [];
  });
  variants.forEach((variant, index) => {
    const op = variant.operations[0], row = rows[index + 1];
    if (op?.name !== 'shot.comic-cue' || !row) return;
    const target = op.input.target;
    const pureMute = !!op.input.muteEffects?.length && !target && !op.input.omitReactionEventId && !op.input.linePresentation;
    const matches = replacements.filter(replacement => pureMute || target?.kind === 'visibility' && !target.visible &&
      target.layerId === replacement.layerId && stableReceiptJson(op.input.cue) === stableReceiptJson(replacement.cue));
    const pins = [...new Map(matches.map(({ version }) => [version.before.id, version.before])).values()];
    if (pins.length) guards.set(row.id, pins);
  });
  return guards;
}

function comicHistory(set: Set, variants: readonly Variant[], rows: readonly ReturnType<typeof summary>[]): ComicChoiceHistory | undefined {
  // This records only a fully prepared original/replacement/no-gag (+ optional
  // independent mute) comparison. Other legitimate comic cues stay live-only.
  if (variants.length < 2 || variants.length > 3 || rows.length !== variants.length + 1) return;
  const operations = variants.map(row => row.operations[0]);
  const replacementIndex = operations.findIndex(op => op?.name === 'shot.artwork-return' && op.input.comicChoice);
  const replacement = operations[replacementIndex];
  if (replacement?.name !== 'shot.artwork-return' || !replacement.input.comicChoice) return;
  const { comicChoice: choice } = replacement.input;
  const layerId = replacement.input.targets?.[0]?.layerId;
  const shot = set.base.shots.find(row => row.id === replacement.shotId);
  const dialogue = shot?.dialogues.find(row => row.id === choice.cue.dialogueId);
  const noGagIndex = operations.findIndex(op => op?.name === 'shot.comic-cue' &&
    stableReceiptJson(op.input.cue) === stableReceiptJson(choice.cue) &&
    op.input.target?.kind === 'visibility' && op.input.target.layerId === layerId && !op.input.target.visible &&
    !op.input.muteEffects && !op.input.omitReactionEventId && !op.input.linePresentation);
  if (!shot || !dialogue || !layerId || noGagIndex < 0) return;
  const quietIndex = operations.findIndex(op => op?.name === 'shot.comic-cue' && op.input.muteEffects?.length &&
    !op.input.cue && !op.input.target && !op.input.omitReactionEventId && !op.input.linePresentation);
  if (variants.length === 3 && quietIndex < 0) return;
  const artwork = set.candidates.get(rows[replacementIndex + 1]!.id)?.artworkVersions[0];
  const noGagShot = set.candidates.get(rows[noGagIndex + 1]!.id)?.project.shots.find(row => row.id === shot.id);
  const generated = noGagShot?.timelineEvents.filter(event => event.type === 'visibility' && event.layerId === layerId &&
    !shot.timelineEvents.some(prior => prior.id === event.id)).sort((a, b) => a.startMs - b.startMs);
  if (!artwork || generated?.length !== 2 || generated[0]?.type !== 'visibility' || generated[0].visible) return;
  const proofs = rows.flatMap((row, i) => {
    const candidate = set.candidates.get(row.id);
    const kind = i === 0 ? 'original' : i === replacementIndex + 1 ? 'replacement' : i === noGagIndex + 1 ? 'no-gag' : 'quiet';
    const quiet = operations[quietIndex];
    return candidate ? [{ candidateId: row.id, version: row.version, label: row.label, kind,
      deltaDigest: bytesToHex(sha256(stableReceiptJson(nativeReceiptChanges(candidate.changes)))),
      ...(kind === 'quiet' && quiet?.name === 'shot.comic-cue' && { mutedEffects: quiet.input.muteEffects }) }] : [];
  });
  const parsed = ComicChoiceHistorySchema.safeParse({ setId: set.id, shotId: shot.id, layerId, choice, fps: set.base.fps,
    dialogueDigest: comicDialogueDigest(dialogue),
    triggerMs: generated[0].startMs, restoreMs: generated[1]!.startMs, artwork, variants: proofs });
  return parsed.success ? parsed.data : undefined;
}

type AttributedChange = { path: RehearsalSelector[]; before?: unknown; after?: unknown; sources?: RehearsalChange['sources']; retimeBundle?: string };

/** A retime/linked operation can own an entire member while the final native
 * diff names its individual fields. Attribute only values the pick supplied. */
function withSources<T extends AttributedChange>(changes: readonly T[], origin: readonly AttributedChange[]): T[] {
  const byPath = new Map(origin.filter(change => change.sources?.length || change.retimeBundle)
    .map(change => [JSON.stringify(change.path), change]));
  return changes.map(change => {
    for (let length = change.path.length; length > 0; length--) {
      const source = byPath.get(JSON.stringify(change.path.slice(0, length)));
      if (!source) continue;
      // A shared collection may contain live additions outside this pick.
      // Reapply the official ID-based merge to the actual before value and
      // compare the whole resulting value, rather than claiming those live additions.
      const merged = length === 1 && change.path.length === 1
        ? rebaseSharedCollection(source, change.before) : undefined;
      const value = merged ? { found: true, value: merged.value }
        : readRehearsalValue(source.after, change.path.slice(length));
      if (value.found && JSON.stringify(value.value) === JSON.stringify(change.after)) {
        return { ...change, sources: source.sources, ...(source.retimeBundle ? { retimeBundle: source.retimeBundle } : {}) };
      }
    }
    return change;
  });
}

/** Attribute a native root move only when its exact source and destination
 * survived as whole key deltas. Never infer a move from a matching value. */
function directRootMove(before: Project, after: Project, operation: Variant['operations'][number]): AttributedChange[] {
  if (before === after || operation.name !== 'layer.keyframe' || operation.edit.kind !== 'move') return [];
  const changes = rehearsalChanges(before, after, [operation.shotId]);
  const { layerId, edit: { fromTimeMs, toTimeMs } } = operation;
  const frames = new Map<string, globalThis.Set<number>>();
  for (const change of changes) {
    const location = directorRootKeyLocator(change.path);
    if (!location || location.layerId !== layerId || !('timeMs' in change.path.at(-1)!) ||
        (location.timeMs === fromTimeMs ? change.before === undefined || change.after !== undefined :
          location.timeMs !== toTimeMs || change.before !== undefined || change.after === undefined)) return [];
    const pair = frames.get(location.track) ?? new Set<number>();
    frames.set(location.track, pair.add(location.timeMs));
  }
  if (!frames.size || [...frames.values()].some(pair => pair.size !== 2)) return [];
  const retimeBundle = crypto.randomUUID();
  return changes.map(change => ({ ...change, retimeBundle }));
}

/** Follow a key only through native, exact moves of the same set of tracks.
 * A changed intermediate key breaks provenance immediately, even if restored
 * before the next checkpoint. The stored bundle describes only the two ends. */
function advanceDirectRootMoves(before: Project, after: Project, operation: Variant['operations'][number],
  tracked: readonly AttributedChange[]) {
  if (before === after) return [...tracked];
  const step = directRootMove(before, after, operation);
  const sources = new Map(step.filter(row => row.after === undefined).map(row => [pathKey(row.path), row]));
  const bundles = new Map<string, AttributedChange[]>();
  for (const row of tracked) {
    const id = row.retimeBundle!;
    const bundle = bundles.get(id) ?? [];
    bundle.push(row);
    bundles.set(id, bundle);
  }
  const predecessor = sources.size ? [...bundles].filter(([, bundle]) => {
    const destinations = bundle.filter(row => row.before === undefined);
    return destinations.length === sources.size && destinations.every(row => {
      const removed = sources.get(pathKey(row.path));
      return removed && stableReceiptJson(removed.before) === stableReceiptJson(row.after);
    });
  }) : [];
  if (predecessor.length === 1) {
    const [id, bundle] = predecessor[0]!;
    bundles.set(id, [...bundle.filter(row => row.after === undefined),
      ...step.filter(row => row.before === undefined).map(row => {
        // The pick identifies the original candidate slot, even after the
        // destination moves again. Preserve that source per native track.
        const track = directorRootKeyLocator(row.path)!.track;
        const prior = bundle.find(item => item.before === undefined && directorRootKeyLocator(item.path)?.track === track);
        return { ...row, retimeBundle: id, sources: prior?.sources };
      })]);
  } else if (step.length) bundles.set(step[0]!.retimeBundle!, step);
  return [...bundles.values()].flatMap(bundle => bundle.every(row =>
    stableReceiptJson(readRehearsalValue(after, row.path).value) === stableReceiptJson(row.after)) ? bundle : []);
}

function completeRootMoveOrigins(changes: readonly AttributedChange[], origin: readonly AttributedChange[]) {
  const actual = new Map(changes.map(change => [pathKey(change.path), change]));
  const bundles = new Map<string, AttributedChange[]>();
  for (const source of origin) if (source.retimeBundle) {
    const rows = bundles.get(source.retimeBundle) ?? [];
    rows.push(source);
    bundles.set(source.retimeBundle, rows);
  }
  const exact = new Set<string>();
  for (const [id, rows] of bundles) {
    const roots = rows.flatMap(row => {
      const located = directorRootKeyLocator(row.path);
      return located && 'timeMs' in row.path.at(-1)! &&
        (row.before === undefined) !== (row.after === undefined) ? [{ located, removal: row.after === undefined }] : [];
    });
    if (roots.length < 2 || roots.length !== rows.length || roots.some(({ located, removal }) =>
      !roots.some(other => other.removal !== removal && other.located.shotId === located.shotId &&
        other.located.layerId === located.layerId && other.located.track === located.track))) continue;
    if (rows.every(row => {
      const final = actual.get(pathKey(row.path));
      return final && stableReceiptJson(final.before) === stableReceiptJson(row.before) &&
        stableReceiptJson(final.after) === stableReceiptJson(row.after);
    })) exact.add(id);
  }
  return exact;
}

function survivingDirectRootMoves(changes: readonly AttributedChange[], moves: readonly AttributedChange[]) {
  const complete = completeRootMoveOrigins(changes, moves);
  return moves.filter(move => complete.has(move.retimeBundle!));
}

/** Retain only immutable source + native delta, not the materialized Project.
 * This helper must not receive the expanded Project in its getter closure. */
function compactCandidate(base: Project, options: RehearsalScopeOptions, fields: Omit<Candidate, 'project'>): Candidate {
  return { ...fields, get project() {
    const restored = applyRehearsalChanges(base, fields.changes, options);
    if (restored.conflicts.length) throw new Error('这个候选无法从冻结基线还原。');
    return restored.project;
  } };
}

const screeningSignature = (candidate: Candidate) => {
    const ordered = candidate.changes.map(change => [pathKey(change.path), change.after !== undefined, change.after] as const)
      .sort(([first], [second]) => first < second ? -1 : first === second ? 0 : 1);
    return bytesToHex(sha256(JSON.stringify(ordered)));
  };

// A rebuilt private recipe obtains new native event IDs. Content evidence is
// stable across that reconstruction, without treating it as the old candidate
// or transferring any approval. Only newly created action events are normalized.
function castingProducerVersion(base: Project, candidate: Candidate) {
  const originalIds = new globalThis.Set(base.shots.flatMap(shot => shot.timelineEvents.map(event => event.id)));
  const created = new Map<string, string>();
  for (const shot of candidate.project.shots) {
    for (const event of shot.timelineEvents) {
      if (event.type === 'character-action' && !originalIds.has(event.id))
        created.set(event.id, '@new-action:' + created.size);
    }
  }
  const normalize = (value: unknown): unknown => {
    if (typeof value === 'string') return created.get(value) ?? value;
    if (Array.isArray(value)) return value.map(normalize);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, normalize(entry)]));
    return value;
  };
  const ordered = candidate.changes.map(change => [pathKey(normalize(change.path) as RehearsalSelector[]), change.after !== undefined, normalize(change.after)] as const)
    .sort(([first], [second]) => first.localeCompare(second));
  return bytesToHex(sha256(stableReceiptJson(ordered)));
}

function threeWay(current: Project, change: Pick<RehearsalChange, 'path' | 'before' | 'after'>) {
  const actual = readRehearsalValue(current, change.path);
  return { path: change.path, before: change.before, current: actual.value, after: change.after,
    beforePresent: change.before !== undefined, currentPresent: actual.found && actual.value !== undefined,
    targetPresent: actual.found, afterPresent: change.after !== undefined };
}

/** The next variant starts from a frozen parent, not necessarily the active Project. */
export function readRehearsalDerivationSource(
  session: Command['session'], action: Extract<Command['action'], { kind: 'derive' }>,
): Project | undefined {
  if (boundProject?.sessionId !== session.sessionId || boundProject.projectId !== session.projectId ||
      boundProject.instanceId !== session.instanceId) return;
  const set = sets.get(action.setId);
  return action.candidateId ? set?.candidates.get(action.candidateId)?.project : set?.base;
}

export function executeDesktopRehearsal({ session, action }: Command, editor: Editor): DesktopAutomationResult {
  if (action.kind === 'occurrence-sound-ack')
    return { ok: false, code: 'INVALID_REQUEST', message: '采纳回执只能由主进程核对。' };
  if (boundProject?.projectId !== session.projectId || boundProject?.instanceId !== session.instanceId || boundProject?.sessionId !== session.sessionId) {
    sets.clear();
    boundProject = session;
  }
  if (action.kind === 'close-preview') {
    // Close only the session we opened. A late retry must not dismiss a
    // subsequent preview (including a later audition in the same set).
    const owner = sets.get(action.setId);
    const current = editor.readPreviewGeneration?.();
    if (!owner || owner.previewGeneration === undefined || owner.previewGeneration !== action.previewGeneration ||
        editor.current.revision !== action.expectedRevision ||
        (current !== undefined && current !== action.previewGeneration))
      return { ok: false, code: 'REVISION_CONFLICT', message: '预览或工程已切换，保留当前窗口。' };
    if (!editor.readPreviewGeneration || !editor.closePreview)
      return { ok: false, code: 'UNAVAILABLE', message: '请在编辑器中关闭本次预览。' };
    if (current !== undefined) editor.closePreview();
    if (editor.readPreviewGeneration() !== undefined)
      return { ok: false, code: 'UNAVAILABLE', message: '预览尚未退出，请稍后重试。' };
    return result({ status: 'preview-closed', setId: owner.id, previewGeneration: action.previewGeneration,
      revision: editor.current.revision });
  }
  const stagedIds = [
    ...('setId' in action ? [action.setId] : []),
    ...('planId' in action ? [action.planId] : []),
    ...(action.kind === 'combine-batches' ? action.picks.map(row => row.setId) : []),
    ...(action.kind === 'repair-batch' ? action.items.map(row => row.setId) : []),
  ];
  if (stagedIds.some(id => sets.get(id)?.screeningStage) &&
      !(action.kind === 'release' && !action.candidateId) &&
      !(action.kind === 'batch-shortlist' && action.verifyCachedBasis &&
        editor.retainedScreening?.receiptId === sets.get(action.setId)?.screeningStage))
    return { ok: false, code: 'REVISION_CONFLICT', message: '留存候选尚未通过正式素材核对。' };

  if (stagedIds.some(id => sets.get(id)?.assetReplacement) &&
      !['compare', 'observe', 'preview', 'confirm', 'release'].includes(action.kind))
    return { ok: false, code: 'INVALID_REQUEST', message: '换源候选只允许按原范围观察、采纳或释放。' };

  // Ordinary set operations, particularly confirm/retain/derive, must not
  // turn this occurrence-specific authorization into a source-Shot edit.
  const occurrenceAction = action.kind === 'occurrence-key-find' || action.kind === 'occurrence-key-start' || action.kind === 'occurrence-key-review' ||
    action.kind === 'occurrence-key-accept';
  if (!occurrenceAction && action.kind !== 'retain' && !(action.kind === 'release' && !action.candidateId) &&
      stagedIds.some(id => sets.get(id)?.occurrenceKey))
    return { ok: false, code: 'INVALID_REQUEST', message: '此出场返工只允许按原授权复核、采纳或释放。' };

  // The 07A comparison owns read-only sound candidates. Do not allow
  // a generic combine/retain/confirm route to turn one into an edit.
  if (stagedIds.some(id => sets.get(id)?.occurrenceSound) &&
      !['occurrence-sound-preview', 'occurrence-sound-accept'].includes(action.kind) && !(action.kind === 'release' && !action.candidateId))
    return { ok: false, code: 'INVALID_REQUEST', message: '出场响点仅允许核对与明确采纳。' };
  if (stagedIds.some(id => sets.get(id)?.soundTrial && !sets.get(id)?.occurrenceSound) &&
      (!['compare', 'observe', 'preview', 'release'].includes(action.kind) ||
        action.kind === 'preview' && !action.currentCandidate))
    return { ok: false, code: 'INVALID_REQUEST', message: '响点试演只允许核对当前版本、试听与释放，正式采纳另行授权。' };

  function makeCandidate(set: Set, label: string, project: Project, parents: Candidate[], origin: readonly AttributedChange[] = [], combined = false, inherited = new Set<string>(), artworkVersions: readonly ShotArtworkVersions[] = [], compactId?: string, batchArtwork: readonly BatchArtworkBinding[] = [], explicitRetime?: RetimeBaseline[number]) {
    const locks = set.batch?.lockedPaths ?? set.crossBatchLocks;
    if (locks && changedRehearsalLocks(set.base, project, locks).length) {
      throw new Error('候选改动了导演锁定的内容。');
    }
    const changes = withSources(rehearsalChanges(set.base, project, set.shotIds, set.scopeOptions), origin);
    // rehearsalChanges has already checked locked catalog equality and
    // emitted every changed shared-definition path. Reuse those proven
    // immutable catalogs so candidate evaluation shares prepared lookup
    // indexes without another scan/hash; changed Character definitions
    // remain private to the candidate.
    if (project !== set.base) {
      const charactersChanged = changes.some(change => {
        const root = change.path[0];
        return root && 'field' in root && root.field === 'characters';
      });
      project = { ...project, assets: set.base.assets, animations: set.base.animations,
        characters: charactersChanged ? project.characters : set.base.characters };
    }
    const followingPaths = changes.flatMap(change => inherited.has(pathKey(change.path)) ? [change.path] : []);
    const cost = JSON.stringify(changes).length * 2 + JSON.stringify(followingPaths).length * 2 + 256;
    const used = totalUse() + (sets.get(set.id) === set ? 0 : use(set));
    if (used + cost > CHANGE_BUDGET) throw new Error('Release unused candidates before allocating another rehearsal.');
    // The Main confirmation receipt keeps only evidence for exact artwork edits
    // that survived the picks, not all artwork other parents tried in the same Shot.
    const explicitArtwork = set.batch || set.explicitBatchArtwork;
    const bindings = [...parents.flatMap(parent => parent.batchArtworkBindings ?? []), ...batchArtwork];
    const selectedArtwork = explicitArtwork ? ordinaryArtworkChanges(set.base, project, set.shotIds).map(change => {
      const exact = bindings.find(({ layerId, version }) => layerId === change.layerId && version.shotId === change.shotId &&
        version.before.id === change.before && version.after.id === change.after);
      // A stepped A→B→C edit does not independently establish an A→C binding.
      if (!exact) throw new Error('同一位置不能连续换源；请从原画直接选择最终画稿。');
      return exact;
    }) : [];
    const selectedVersions = explicitArtwork ? selectedArtwork.map(binding => binding.version)
      : [...parents.flatMap(parent => parent.artworkVersions), ...artworkVersions]
        .filter(({ shotId }) => changes.some(({ path: [, owner] }) => owner && 'id' in owner && shotId === owner.id));
    const retimeBaseline = [...new Map([...set.retainedOrigin?.retimeBaseline ?? [],
      ...parents.flatMap(parent => parent.retimeBaseline ?? []), ...(explicitRetime ? [explicitRetime] : [])]
      .map(row => [row.shotId + ':' + row.digest, row])).values()];
    const adoptionGates = parents.flatMap(parent => parent.adoptionGate ? [parent.adoptionGate] : []);
    const adoptionGate = set.retainedOrigin?.adoptionGate ?? adoptionGates[0];
    if (adoptionGate && adoptionGates.some(gate => stableReceiptJson(gate) !== stableReceiptJson(adoptionGate))) {
      throw new Error('必要内容的核对要求不同，请重新试演。');
    }
    const fields: Omit<Candidate, 'project'> = { id: compactId ?? crypto.randomUUID(), label, version: Math.max(0, ...parents.map(parent => parent.version)) + 1,
      parentIds: parents.map(parent => parent.id), changes, followingPaths, cost, adoptionGate,
      artworkVersions: [...new Map(selectedVersions.map(row => [JSON.stringify(row), row])).values()],
      ...(selectedArtwork.length && { batchArtworkBindings: selectedArtwork }),
      retained: scopedRetainedMedia(set, project), ...(retimeBaseline.length && { retimeBaseline }), ...(combined ? { combined: true } : {}) };
    const candidate = compactId ? compactCandidate(set.base, set.scopeOptions, fields) : { ...fields, project };
    if (compactId && rehearsalChanges(candidate.project, project, set.shotIds, set.scopeOptions).length) {
      throw new Error('此候选的正式变化不能按原样轻量恢复。');
    }
    set.candidates.set(candidate.id, candidate);
    return candidate;
  }
  function scopedAudioIds(project: Project, shotIds: string[]) {
    return new Set(project.shots.filter(shot => shotIds.includes(shot.id))
      .flatMap(shot => resolveCompositionAudioClips(project, shot).map(clip => clip.assetId)));
  }
  function scopedRetainedMedia(set: Set, project: Project): RehearsalDraft | undefined {
    const origin = set.retainedOrigin;
    if (!origin) return undefined;
    // All parents of a combine are from one set; only resume can supply its
    // one retained source. Keep evidence for the final projection, not the
    // union of parent previews (which includes paths the user did not pick).
    const shots = project.shots.filter(shot => set.shotIds.includes(shot.id));
    const used = new Set(collectExportPreparationMedia({ ...project, shots }).map(({ asset }) => asset.id));
    const imageLayerSources = origin.imageLayerSources?.filter(({ shotId, layerId, assetId }) => {
      const actual = shots.find(shot => shot.id === shotId)?.layers.find(layer => layer.id === layerId)?.source;
      return used.has(assetId) && (actual?.kind === 'asset' || actual?.kind === 'video') && actual.assetId === assetId;
    });
    const unfrozenMedia = origin.unfrozenMedia?.filter(asset => used.has(asset.id));
    const unknownUnfrozenCount = Math.max(0, (origin.unfrozenMediaCount ?? 0) - (origin.unfrozenMedia?.length ?? 0));
    return {
      ...origin, imageLayerSources, unfrozenMedia,
      unfrozenMediaCount: (unfrozenMedia?.length ?? 0) + unknownUnfrozenCount,
      images: origin.images?.filter(asset => used.has(asset.id)),
      audio: origin.audio?.filter(asset => used.has(asset.id)),
      videos: origin.videos?.filter(asset => used.has(asset.id)),
      missingVideoIds: origin.missingVideoIds?.filter(id => used.has(id)),
      missingImageIds: origin.missingImageIds?.filter(id => used.has(id)),
      missingAudioIds: origin.missingAudioIds?.filter(id => used.has(id)),
    };
  }
  function use(set: Set) {
    return [...set.candidates.values()].reduce((total, row) => total + row.cost, 512) +
      (set.comicChoiceHistory ? JSON.stringify(set.comicChoiceHistory).length * 2 : 0) +
      (set.comicLiveArtwork ? JSON.stringify([...set.comicLiveArtwork]).length * 2 : 0) +
      (set.batch?.rows.reduce((total, row) => total + row.cost, set.batch.signature.length * 2 + (set.batch.gridCost ?? 0) + (set.batch.measurement?.cost ?? 0)) ?? 0) +
      (set.sequence?.cost ?? 0) + (set.occurrenceSound ? [...set.occurrenceSound.choices.values()].reduce((cost, row) =>
        cost + (JSON.stringify(row.plan.project.shotTakes?.find(take => take.shotId === row.plan.shotId)?.takes.find(take => take.id === row.plan.takeId)) ?? "").length * 2, 512) : 0) + (set.occurrenceKey ? JSON.stringify(set.occurrenceKey.input).length * 2 + 512 : 0);
  }
  function totalUse() {
    return [...sets.values()].reduce((total, set) => total + use(set), 0);
  }
  function sequenceProgress(set: Set) {
    const sequence = set.sequence!;
    const candidate = sequence.status === 'ready' && sequence.candidateId && set.candidates.get(sequence.candidateId);
    const retaining = sequence.failureRetention === 'pending';
    // Do not announce a terminal failure that can still disappear on closing.
    return { status: retaining ? 'running' : sequence.status, setId: set.id, revision: set.revision,
      completed: sequence.completed, remaining: sequence.total - sequence.completed, total: sequence.total,
      ...(retaining ? { retainingFailure: true } : sequence.failure && {
        failure: sequence.failure, ...(sequence.failureRetention && { failureRetention: sequence.failureRetention }),
      }),
      ...(sequence.stepStates && { steps: sequence.stepStates }),
      ...(sequence.status === 'paused' && { paused: true }),
      ...(sequence.reusedPrefix && { reusedPrefix: sequence.reusedPrefix, readOnly: true }),
      ...(sequence.mixed && { reusedSteps: sequence.reusedSteps, recalculatedSteps: sequence.recalculatedSteps,
        ...(sequence.mixedConflict && { conflict: sequence.mixedConflict }) }),
      ...(candidate && { candidate: summary(candidate, set.base) }) };
  }

  function batchProgress(set: Set) {
    const rows = set.batch!.rows;
    return { setId: set.id, revision: set.revision, total: rows.length,
      ...(set.batch!.grid && { gridVersion: set.batch!.grid.version, sampling: set.batch!.grid.sampling, baselineDigest: set.batch!.baselineDigest, mediaEvidence: 'catalog-only' }),
      ...(set.batch!.lockedPaths && { lockedPaths: set.batch!.lockedPaths }),
      ...(set.batch!.autoStatus && { autoStatus: set.batch!.autoStatus }),
      ready: rows.filter(row => row.status === 'ready').length, pending: rows.filter(row => row.status === 'pending').length,
      failed: rows.filter(row => row.status === 'failed').length, released: rows.filter(row => row.status === 'released').length };
  }
  const batchRow = ({ id, label, direction, gridRow, status, attempts, error, producerVersion, assetIds, confirmedRevision }: BatchRow) =>
    ({ id, label, ...(direction && { direction }), ...(gridRow && { gridRow }), status, attempts, ...(error && { error }),
      ...(producerVersion && { producerVersion, assetIds }), ...(confirmedRevision !== undefined && { confirmedRevision }) });
  function makeOccurrenceListenerCandidate(set: Set, label: string, plan: ReturnType<typeof planComicListenerOccurrence>,
    parent?: Candidate): Candidate {
    const cost = JSON.stringify(plan.changes).length * 2 + 256;
    if (totalUse() + (sets.get(set.id) === set ? 0 : use(set)) + cost > CHANGE_BUDGET)
      throw Error('排练容量不足。');
    const candidate: Candidate = { id: crypto.randomUUID(), version: (parent?.version ?? 0) + 1,
      label, parentIds: parent ? [parent.id] : [], project: plan.project, changes: plan.changes,
      comicListenerOccurrence: plan.projection, cost, followingPaths: [], artworkVersions: [] };
    set.candidates.set(candidate.id, candidate);
    return candidate;
  }

  function build(set: Set, variant: Variant, parent?: Candidate, compactId?: string) {
    if (variant.operations.some(operation => operation.name === 'layer.place'))
      throw new Error('新道具产物须使用明确的原生依赖续排计划。');
    if (set.comicOccurrenceScope) {
      const op = variant.operations[0];
      if (parent || compactId || variant.operations.length !== 1 || op?.name !== 'shot.comic-cue' ||
          !op.input.listenerEnsemble || stableReceiptJson(op.input.listenerEnsemble.scope) !== stableReceiptJson(set.comicOccurrenceScope))
        throw Error('只允许确切出场的原生反应候选。');
      return makeOccurrenceListenerCandidate(set, variant.label,
        planComicListenerOccurrence(set.base, op.shotId, op.input.listenerEnsemble));
    }
    const handRepair = variant.operations.find(op => op.name === 'character.part.instance.edit' && op.edit.kind === 'attachment-key' &&
      op.edit.mode === 'source' && op.edit.assemblyRepair);
    if (handRepair && !set.assemblyHandRepair) throw Error('场记回填只能使用独立候选，不能混入其他排练操作。');
    if (!set.liveComicCue && variant.operations.some(operation => operation.name === 'shot.comic-cue' ||
      operation.name === 'shot.artwork-return' && operation.input.comicChoice))
      throw new Error('喜剧节拍请从当前镜头另开现场排练。');
    const explicitArtwork = set.batch || set.explicitBatchArtwork;
    if (explicitArtwork && variant.operations.some(operation => operation.name === 'shot.artwork-return' && !isExplicitBatchArtwork(operation))) {
      throw new Error('轻量批次换源只支持明确指定的普通图片图层。');
    }
    const explicitRetime = variant.operations.find(operation => operation.name === 'effects.retime');
    if (explicitRetime && variant.operations.length !== 1) {
      throw new Error('一次排练变体只接受一项带声音决定的移拍。可从已有候选继续派生，再单独调整其他细节。');
    }
    const base = parent?.project ?? set.base;
    const inheritedMoves = parent ? survivingDirectRootMoves(parent.changes, parent.changes) : [];
    const inheritedMoveIds = new Set(inheritedMoves.map(change => change.retimeBundle));
    let moves = inheritedMoves;
    const direct = variant.operations.reduce((next, operation, index) => {
      try {
        if (set.batch?.grid?.axes.some(axis => axis.kind === 'casting-role') && operation.name === 'c02.skin' &&
            operation.operation.kind === 'replace-character') {
          const cast = operation.operation;
          const layer = next.shots.find(shot => shot.id === cast.shotId)?.layers.find(item => item.id === cast.layerId);
          if (layer?.source.kind === 'character' && layer.source.characterId === cast.targetCharacterId) return next;
        }
        const skin = gridSkinAssignment(set.batch?.grid, operation);
        if (skin && castingSkinChoiceAssets(next, skin.axis, skin.skinId).unavailable)
          throw Error('当前角色、具名造型或保护的换肤事件不适合整段换装。');
        const sceneBackground = gridSceneBackground(set.batch?.grid, operation);
        const updated = sceneBackground ? applyGridSceneBackground(next, sceneBackground) : operation.name === 'character.part.instance.edit' && operation.edit.kind === 'attachment-key' &&
          operation.edit.mode === 'source' && operation.edit.assemblyRepair
          ? applyDesktopCharacterEdit(next, operation, id => editorProjectStore.assertAssetNotDeleting(id), true).project
          : editor.edit(next, operation);
        if (set.batch?.grid?.axes.some(axis => axis.kind === 'casting-role') && operation.name === 'c02.skin' &&
            operation.operation.kind === 'replace-character') {
          const cast = operation.operation;
          const oldShot = next.shots.find(shot => shot.id === cast.shotId);
          const newShot = updated.shots.find(shot => shot.id === cast.shotId);
          const otherObjects = (shot: Project['shots'][number]) => ({ ...shot,
            layers: shot.layers.filter(layer => layer.id !== cast.layerId),
            timelineEvents: shot.timelineEvents.filter(event => event.layerId !== cast.layerId),
            dialogues: shot.dialogues.map(dialogue => dialogue.speakerLayerId === cast.layerId
              ? { ...dialogue, characterId: undefined, voiceProfileId: undefined } : dialogue),
          });
          if (!oldShot || !newShot || stableReceiptJson(otherObjects(oldShot)) !== stableReceiptJson(otherObjects(newShot)) ||
              stableReceiptJson(next.assets) !== stableReceiptJson(updated.assets) ||
              stableReceiptJson(next.characters) !== stableReceiptJson(updated.characters) ||
              stableReceiptJson(next.shots.filter(shot => shot.id !== cast.shotId)) !==
              stableReceiptJson(updated.shots.filter(shot => shot.id !== cast.shotId)))
            throw Error('换角需要同时改动未选对象；保留原场，不扩大配方范围。');
        }
        if (skin) assertGridSkinResult(updated, [skin]);
        moves = advanceDirectRootMoves(next, updated, operation, moves);
        return updated;
      } catch (error) {
        if (!(error instanceof Error) || !variant.operations.some(step => step.name === 'layer.controller.create-and-bind')) throw error;
        throw new Error(`候选「${variant.label}」第 ${index + 1} 项（${operation.name}）：${error.message}`, { cause: error });
      }
    }, base);
    const project = followEffectCues(base, direct);
    const batchArtwork: BatchArtworkBinding[] = [];
    const artworkVersions = variant.operations.flatMap(operation => {
      const repair = operation.name === 'character.part.instance.edit' && operation.edit.kind === 'attachment-key' &&
        operation.edit.mode === 'source' ? operation.edit.assemblyRepair : undefined;
      if (repair) return [{ shotId: repair.selection.shotId,
        before: { id: repair.originalAssetId, sha256: repair.originalSha256 },
        after: { id: repair.replacementAssetId, sha256: repair.replacementSha256 } }];
      if (operation.name !== 'shot.artwork-return') return [];
      const version = (id: string) => {
        const asset = base.assets.find(row => row.id === id && row.kind === 'image');
        if (!asset?.sha256) throw new Error('画稿的来源校验已失效。');
        return { id, sha256: asset.sha256 };
      };
      const artwork = { shotId: operation.shotId, before: version(operation.input.originalAssetId),
        after: version(operation.input.replacementAssetId) };
      if (explicitArtwork) {
        for (const target of operation.input.targets ?? []) batchArtwork.push({ layerId: target.layerId, version: artwork });
        return [];
      }
      return [artwork];
    });
    if (explicitRetime) {
      const retimeBundle = crypto.randomUUID();
      const changes = rehearsalChanges(base, project, set.shotIds, set.scopeOptions);
      const origin = [...parent?.changes ?? [], ...changes.map(change => ({ ...change, retimeBundle }))];
      const followed = pathKeys(parent?.followingPaths ?? []);
      for (const { path } of changes) {
        const collection = path[2];
        if (collection && 'field' in collection && collection.field === 'audioClips') followed.add(pathKey(path));
        else followed.delete(pathKey(path));
      }
      const digest = retimeShotDigest(set.base, explicitRetime.shotId);
      if (!digest || !set.shotIds.includes(explicitRetime.shotId)) throw new Error('移拍须对应本组原生镜头。');
      return makeCandidate(set, variant.label, project, parent ? [parent] : [], origin, parent?.combined, followed,
        artworkVersions, compactId, batchArtwork, { shotId: explicitRetime.shotId, digest });
    }
    const exactMoves = moves.length ? survivingDirectRootMoves(rehearsalChanges(set.base, project, set.shotIds, set.scopeOptions), moves) : [];
    // Replace both ends together, including their pick attribution. A broken
    // chain must not leave the old removal independently reversible.
    const origin = [...(parent?.changes ?? []).filter(change => !inheritedMoveIds.has(change.retimeBundle)), ...exactMoves];
    if (project === direct && !parent?.followingPaths.length) {
      return makeCandidate(set, variant.label, project, parent ? [parent] : [], origin, parent?.combined, undefined, artworkVersions, compactId, batchArtwork);
    }
    const explicit = changeKeys(rehearsalChanges(base, direct, set.shotIds, set.scopeOptions));
    const inherited = pathKeys(parent?.followingPaths ?? []);
    for (const key of explicit) inherited.delete(key);
    for (const change of project === direct ? [] : rehearsalChanges(direct, project, set.shotIds, set.scopeOptions)) {
      const key = pathKey(change.path);
      if (!explicit.has(key)) inherited.add(key);
    }
    return makeCandidate(set, variant.label, project, parent ? [parent] : [], origin, parent?.combined, inherited, artworkVersions, compactId, batchArtwork);
  }

  // Existing precise project identity, excluding only save timestamp and
  // order of the uniquely keyed take sets, for exact historical reconstruction.
  function occurrenceComparisonBasis(project: Project, sequenceId: string) {
    const view = editorialView(project, sequenceId);
    return batchBaselineDigest({ ...view, updatedAt: '', shotTakes: [...view.shotTakes ?? []].sort((a, b) => a.shotId.localeCompare(b.shotId)) });
  }
  function occurrenceComparisonMedia(projects: readonly Project[]) {
    return [...new Map(projects.flatMap(view =>
      collectExportPreparationMedia({ ...view, shots: editorialClock(view).spans.map(span => span.shot) },
        undefined, undefined, selectExportAudioGroups(view)).map(({ asset }) => [asset.id, asset] as const))).values()];
  }
  function readOccurrenceTarget(project: Project, input: OccurrenceKeyReworkInput) {
    if (input.property !== 'transform.offsetX' || !project.editorialSequences?.some(row => row.id === input.sequenceId)) return;
    const span = editorialClock(editorialView(project, input.sequenceId)).spans.find(row => row.occurrence?.id === input.occurrenceId);
    if (!span || span.shot.id !== input.shotId || input.keyTimeMs < span.sourceInMs || input.keyTimeMs >= span.sourceOutMs) return;
    const layer = span.shot.layers.find(row => row.id === input.layerId);
    const track = layer?.shotMotion?.tracks.find(row => row.property === input.property && row.target.kind === 'layer' && row.target.layerId === input.layerId);
    const key = track?.keys.find(row => row.timeMs === input.keyTimeMs);
    if (!layer || !key) return;
    const takeSet = project.shotTakes?.find(row => row.shotId === input.shotId);
    const takeId = span.occurrence?.takeId ?? takeSet?.activeId;
    const take = takeSet?.takes.find(row => row.id === takeId);
    if (takeId && !take) return;
    return { layerId: layer.id, layerName: layer.name, value: key.value, sourceTimeMs: key.timeMs,
      ...(take && { takeId: take.id, takeName: take.name }) };
  }
  function occurrenceArchive(set: Set, draftId: string, reviewed = set.occurrenceKey?.review,
    returnReview?: NonNullable<RehearsalDraft['occurrenceKeyArchive']>['returnReview']) {
    const proposal = set.occurrenceKey!;
    if (proposal.acceptedArchive) return { ...proposal.acceptedArchive, id: draftId };
    const original = planOccurrenceKeyRework(set.base, set.base, proposal.input);
    const baseline = reviewed?.viewed && !proposal.conflict ? reviewed.source : set.base;
    const span = editorialClock(editorialView(baseline, proposal.input.sequenceId)).spans.find(row => row.occurrence?.id === proposal.input.occurrenceId);
    if (original.status !== 'ready' || !span) throw Error('原授权资料不可留存。');
    const selected = proposal.conflict ? undefined : reviewed?.viewed ? reviewed.plan.items : original.items;
    const facts = RehearsalDraftSchema.parse({ version: 1, id: draftId,
      projectId: session.projectId, projectSchemaVersion: editor.current.project.schemaVersion, source: { candidateId: set.id, candidateVersion: 1 },
      goal: set.goal, label: '限定出场 · 返工事实', shotIds: set.shotIds,
      changes: nativeReceiptChanges(reviewed?.viewed && !proposal.conflict ? reviewed.plan.changes : original.changes), baselineShots: [span.shot], historicalConflict: true,
      occurrenceKeyArchive: { input: proposal.input, baselineRevision: reviewed?.viewed && !proposal.conflict ? reviewed.revision : set.revision,
        decision: returnReview ? 'returned' : proposal.accepted ? 'accepted' : proposal.conflict ? 'conflict' : 'proposed',
        ...(returnReview && { returnReview }),
        ...(selected && { selectionItems: selected.map(({ kind, layerId, eventId, startMs, endMs, status, reason }) =>
          ({ kind, layerId, eventId, startMs, endMs, status, ...(reason && { reason: reason.slice(0,500) }) })) }),
        ...(proposal.conflict && { conflict: proposal.conflict.slice(0, 500) }),
        ...(proposal.accepted && { takeId: proposal.accepted.takeId, acceptedRevision: proposal.accepted.revision }) },
    });
    // Only retain the actually reviewed candidate, never manufacture a
    // playback option from a past input when an old fact is reopened.
    if (!reviewed?.viewed || proposal.conflict) return facts;
    try {
      const candidate = reviewed.plan.candidateProject;
      const { shotId, sequenceId } = proposal.input;
      const candidateTakeSet = candidate.shotTakes?.find(row => row.shotId === shotId);
      if (!candidateTakeSet) return facts;
      const media = occurrenceComparisonMedia([editorialView(baseline, sequenceId), editorialView(candidate, sequenceId)]);
      const allImages = media.filter(asset => asset.kind === 'image');
      const images = allImages.slice(0, 128);
      const audio = media.flatMap(asset => asset.kind === 'audio' && (asset.mimeType === 'audio/mpeg' || asset.mimeType === 'audio/wav') ? [asset] : []).slice(0, 128);
      const videos = media.filter(asset => asset.kind === 'video').slice(0, 128);
      const pinned = new Set([...images, ...audio, ...videos].map(asset => asset.id));
      const unfrozen = media.flatMap(asset => asset.kind !== 'image' && !pinned.has(asset.id) ?
        [{ id: asset.id, kind: asset.kind, name: asset.name.slice(0, 240) }] : []);
      const draft = RehearsalDraftSchema.parse({ ...facts, images, audio, videos,
        ...(allImages.length > images.length && { imageManifestTruncated: true, omittedImageCount: allImages.length - images.length }),
        ...(unfrozen.length && { unfrozenMedia: unfrozen.slice(0, 128), unfrozenMediaCount: unfrozen.length }),
        occurrenceKeyComparison: {
          baselineDigest: occurrenceComparisonBasis(baseline, sequenceId),
          candidateDigest: occurrenceComparisonBasis(candidate, sequenceId),
          baselineTakeId: span.occurrence?.takeId, baselineTakeSet: baseline.shotTakes?.find(row => row.shotId === shotId),
          candidateTakeId: reviewed.plan.takeId, candidateTakeSet,
        } });
      // Preserve the ordinary bounded archive even if its optional comparison
      // cannot be retained within the same formal storage limit.
      return new TextEncoder().encode(serializeRehearsalRecord(draft, MAX_REHEARSAL_DRAFT_BYTES)).length <= MAX_REHEARSAL_DRAFT_BYTES
        ? draft : facts;
    } catch { return facts; }
  }

  function restoreOccurrenceComparison(draft: RehearsalDraft) {
    const recorded = draft.occurrenceKeyArchive!, comparison = draft.occurrenceKeyComparison;
    if (!comparison) throw Error('旧留档只有事实，未保存实际候选。');
    const current = editor.current.project;
    const { shotId, sequenceId, occurrenceId } = recorded.input;
    const sequence = current.editorialSequences?.find(row => row.id === sequenceId);
    if (!sequence?.occurrences.some(row => row.id === occurrenceId && row.shotId === shotId))
      throw Error('原出场不可核对。');
    const materialize = (base: Project, takeSet: typeof comparison.baselineTakeSet, takeId: string | undefined, digest: string) => {
      const view = editorialView(ProjectSchema.parse({ ...base,
        shotTakes: [...base.shotTakes ?? []].filter(row => row.shotId !== shotId).concat(takeSet ? [takeSet] : []),
        editorialSequences: base.editorialSequences!.map(row => row.id !== sequenceId ? row : { ...row,
          occurrences: row.occurrences.map(occurrence => occurrence.id !== occurrenceId ? occurrence : { ...occurrence, takeId }) }),
      }), sequenceId);
      if (occurrenceComparisonBasis(view, sequenceId) !== digest) return;
      return view;
    };
    const materializePair = (base: Project) => {
      const original = materialize(base, comparison.baselineTakeSet, comparison.baselineTakeId, comparison.baselineDigest);
      const candidate = original && materialize(base, comparison.candidateTakeSet, comparison.candidateTakeId, comparison.candidateDigest);
      return original && candidate ? { original, candidate } : undefined;
    };
    const baselineShot = draft.baselineShots?.find(row => row.id === shotId);
    const canRestoreBaselineShot = recorded.decision === 'returned' && Boolean(baselineShot) &&
      (!comparison.baselineTakeId || !comparison.baselineTakeSet || comparison.baselineTakeId === comparison.baselineTakeSet.activeId);
    const pair = materializePair(current) ?? (canRestoreBaselineShot
      ? materializePair({ ...current, shots: current.shots.map(row => row.id === shotId ? baselineShot! : row) })
      : undefined);
    if (!pair) throw Error('保存的比较基线或工程时钟已变化。');
    const { original, candidate } = pair;
    const pinned = new Map([...draft.images ?? [], ...draft.audio ?? [], ...draft.videos ?? []].map(asset => [asset.id, asset]));
    const missing = new Set([...draft.missingImageIds ?? [], ...draft.missingAudioIds ?? [], ...draft.missingVideoIds ?? []]);
    const media = occurrenceComparisonMedia([original, candidate]);
    if (draft.imageManifestTruncated || draft.unfrozenMediaCount || draft.unfrozenMedia?.length ||
        media.some(asset => !asset.sha256 || missing.has(asset.id) || stableReceiptJson(pinned.get(asset.id)) !== stableReceiptJson(asset)))
      throw Error('原比较所需素材留档不完整或已失效，不用当前素材替代。');
    const retained: RetainedRehearsalPreview = { draftId: draft.id, revision: editor.current.revision, session,
      imageIds: new Set(draft.images?.map(asset => asset.id)), videoIds: new Set(draft.videos?.map(asset => asset.id)),
      historicalAudioIds: new Set(draft.audio?.map(asset => asset.id)), liveAudioIds: new Set(),
      unlistedImagesUnavailable: true, historicalAudioUnavailable: false, historicalVideoUnavailable: false };
    return { original, candidate, retained };
  }

  function registerOccurrenceKeyProposal(
    input: OccurrenceKeyReworkInput,
    plan: { changes: RehearsalChange[]; preserved: string; items?: unknown },
    extra: Record<string, unknown> = {},
  ): DesktopAutomationResult {
    const set: Set = {
      id: crypto.randomUUID(), goal: '限定出场 · 局部关键帧返工', shotIds: [input.shotId],
      base: editor.current.project, revision: editor.current.revision, scopeOptions: {}, candidates: new Map(),
      occurrenceKey: { input: structuredClone(input) },
    };
    if (totalUse() + use(set) > CHANGE_BUDGET)
      return { ok: false, code: 'UNAVAILABLE', message: '排练容量不足，请先释放不用的候选。' };
    sets.set(set.id, set);
    return result({
      status: 'occurrence-key-proposed', setId: set.id, revision: set.revision, scope: set.occurrenceKey!.input,
      changes: plan.changes, preserved: plan.preserved, ...(plan.items ? { items: plan.items } : {}), ...extra,
    });
  }

  try {
    if (action.kind === 'occurrence-sound-find') {
      if (action.expectedRevision !== editor.current.revision)
        return { ok: false, code: 'REVISION_CONFLICT', message: '工程已变化，请重新读取。' };
      const row = [...sets.values()].find(set => (!action.expectedSetId || set.id === action.expectedSetId) &&
        set.occurrenceSound?.sequenceId === action.sequenceId && set.occurrenceSound.occurrenceId === action.occurrenceId);
      const proposal = row?.occurrenceSound;
      if (!row || !proposal) return result({ status: 'occurrence-sound-not-found' });
      const currentTakeId = editor.current.project.editorialSequences?.find(sequence => sequence.id === proposal.sequenceId)
        ?.occurrences.find(occurrence => occurrence.id === proposal.occurrenceId)?.takeId;
      return result({ status: 'occurrence-sound-found', setId: row.id, revision: row.revision, assetId: proposal.sourceAssetId,
        cueId: proposal.cueId, clipId: proposal.clipId, viewed: [...proposal.viewed], unavailable: proposal.unavailable,
        recoveryState: proposal.accepted ? currentTakeId === proposal.accepted.takeId ? 'accepted' : 'conflict'
          : row.base === editor.current.project && row.revision === editor.current.revision ? 'not-executed' : 'conflict',
        choices: [...proposal.choices].map(([takeId, choice]) => ({ takeId, mode: choice.mode, startMs: choice.plan.clip.startMs, endMs: choice.plan.clip.endMs })),
        ...(proposal.accepted && { accepted: proposal.accepted, currentPinMatches: currentTakeId === proposal.accepted.takeId }) });
    }
    if (action.kind === 'occurrence-sound-start') {
      const { input } = action;
      if (action.expectedRevision !== editor.current.revision || input.sourceAssetId !== editor.verifiedSoundAssetId)
        return { ok: false, code: 'REVISION_CONFLICT', message: '须重新核对工程及实际音效原件。' };
      if ([...sets.values()].some(set => set.occurrenceSound?.sequenceId === input.sequenceId &&
          set.occurrenceSound.occurrenceId === input.occurrenceId))
        return { ok: false, code: 'INVALID_REQUEST', message: '此出场已有试听或采纳结果，请先找回核对或释放，不重复建立。' };
      const choices = new Map<string, { mode: OccurrenceSoundInput['mode']; plan: ReturnType<typeof planOccurrenceSound> }>();
      const modes: OccurrenceSoundInput['mode'][] = input.detach ? ['detach'] : ['early-three', 'on-beat', 'mute'];
      const unavailable: NonNullable<Set['occurrenceSound']>['unavailable'] = [];
      for (const mode of modes) {
        try {
          const plan = planOccurrenceSound(editor.current.project, { ...input, mode });
          if (plan.sourceAssetId !== input.sourceAssetId) throw Error('音效原件编号已变化。');
          choices.set(plan.takeId, { mode, plan });
        } catch (error) {
          unavailable.push({ mode, reason: (error instanceof Error ? error.message : '当前响点方案不可用。').slice(0, 300) });
        }
      }
      if (!choices.size) throw Error(unavailable.map(row => row.reason).filter((reason, index, rows) => rows.indexOf(reason) === index).join('；'));
      const set: Set = { id: crypto.randomUUID(), goal: '限定出场响点', shotIds: [choices.values().next().value!.plan.shotId],
        base: editor.current.project, revision: editor.current.revision, scopeOptions: {}, candidates: new Map(),
        soundTrial: true, occurrenceSound: { sourceAssetId: input.sourceAssetId, sequenceId: input.sequenceId, occurrenceId: input.occurrenceId, cueId: input.cueId, clipId: input.clipId, choices, unavailable, viewed: new globalThis.Set() } };
      if (totalUse() + use(set) > CHANGE_BUDGET) return { ok: false, code: 'UNAVAILABLE', message: '排练容量不足。' };
      sets.set(set.id, set);
      return result({ status: 'occurrence-sound-ready', setId: set.id, revision: set.revision, unavailable,
        choices: [...choices].map(([takeId, row]) => ({ takeId, mode: row.mode, startMs: row.plan.clip.startMs, endMs: row.plan.clip.endMs })) });
    }
    if (action.kind === 'occurrence-sound-preview' || action.kind === 'occurrence-sound-accept') {
      const set = sets.get(action.setId), proposal = set?.occurrenceSound;
      const choice = proposal?.choices.get(action.candidateTakeId);
      if (!set || !proposal || !choice || set.base !== editor.current.project || set.revision !== editor.current.revision ||
          action.expectedRevision !== set.revision || proposal.sourceAssetId !== action.sourceAssetId ||
          editor.verifiedSoundAssetId !== action.sourceAssetId)
        return { ok: false, code: 'REVISION_CONFLICT', message: '候选、原件或工程已变化，请重新试听。' };
      if (!editor.readPreviewGeneration || editor.readPreviewGeneration() !== undefined)
        return { ok: false, code: 'INVALID_REQUEST', message: '请先关闭当前预览窗口。' };
      if (action.kind === 'occurrence-sound-preview') {
        // The pinned occurrence is in the editorial timeline; its original source stays untouched.
        const view = editorialView(choice.plan.project, proposal.sequenceId);
        const audition = planOccurrenceSoundAudition(set.base, proposal.sequenceId, proposal.occurrenceId,
          proposal.cueId, [...proposal.choices.values()], action.candidateTakeId);
        if (!editor.preview(view, choice.plan.shotId, undefined, 'project', audition.window.startMs, true, audition))
          return { ok: false, code: 'COMMAND_FAILED', message: '无法打开当前出场试听。' };
        set.previewGeneration = editor.readPreviewGeneration();
        proposal.viewed.add(action.candidateTakeId);
        return result({ status: 'occurrence-sound-previewed', candidateTakeId: choice.plan.takeId, revision: set.revision,
          previewGeneration: set.previewGeneration });
      }
      if (!proposal.viewed.has(action.candidateTakeId))
        return { ok: false, code: 'INVALID_REQUEST', message: '先试听这一确切候选，再明确采纳。' };
      const revision = editor.commit(choice.plan.project, '仅采纳本次出场响点');
      proposal.accepted = { takeId: choice.plan.takeId, revision };
      proposal.choices.clear();
      proposal.viewed.clear();
      return result({ status: 'occurrence-sound-accepted', takeId: choice.plan.takeId, revision });
    }
    if (action.kind === 'occurrence-key-find') {
      if (action.expectedRevision !== editor.current.revision)
        return { ok: false, code: 'REVISION_CONFLICT', message: '工程已修改，请重新查询。' };
      return result({ status: 'occurrence-key-proposals', rows: [...sets.values()].flatMap(set => {
        const proposal = set.occurrenceKey;
        return proposal && proposal.input.sequenceId === action.sequenceId && proposal.input.occurrenceId === action.occurrenceId
          ? [{ setId: set.id, scope: proposal.input, ...proposal.accepted && { accepted: proposal.accepted } }] : [];
      }), revision: editor.current.revision });
    }
    if (action.kind === 'occurrence-key-start') {
      const requiredMark = action.input.gripProof?.visibleHandMarkId;
      if (requiredMark && editor.verifiedVisibleHandMarkId !== requiredMark)
        return { ok: false, code: 'REVISION_CONFLICT', message: '可见手框关联实际素材尚未重新核验。' };
      if (action.expectedRevision !== editor.current.revision || action.input.projectId !== session.projectId)
        return { ok: false, code: 'REVISION_CONFLICT', message: '请核对当前工程及授权范围。' };
      const plan = planOccurrenceKeyRework(editor.current.project, editor.current.project, action.input);
      if (plan.status !== 'ready') return result({ ...plan, revision: editor.current.revision });
      return registerOccurrenceKeyProposal(action.input, plan);
    }
    if (action.kind === 'occurrence-key-review' || action.kind === 'occurrence-key-accept') {
      const set = sets.get(action.setId), proposal = set?.occurrenceKey;
      if (!set || !proposal) return { ok: false, code: 'NOT_FOUND', message: '此出场返工授权已失效；请重新选定。' };
      if (editor.occurrenceKeyMediaProbe) {
        if (!proposal.accepted && action.expectedRevision !== editor.current.revision)
          return { ok: false, code: 'REVISION_CONFLICT', message: '工程已修改，请重新核对当前版本。' };
        return result({ status: 'occurrence-key-media-scope',
          ...(proposal.input.gripProof?.visibleHandMarkId && !proposal.accepted && { input: proposal.input }) });
      }
      if (proposal.accepted) {
        if (action.kind === 'occurrence-key-accept' && action.candidateTakeId !== proposal.accepted.takeId)
          return { ok: false, code: 'REVISION_CONFLICT', message: '已结算的候选编号不一致。' };
        const currentPin = editor.current.project.editorialSequences?.find(sequence => sequence.id === proposal.input.sequenceId)
          ?.occurrences.find(occurrence => occurrence.id === proposal.input.occurrenceId)?.takeId;
        return result({ status: 'occurrence-key-accepted', setId: set.id, ...proposal.accepted,
          currentRevision: editor.current.revision, currentPinMatches: currentPin === proposal.accepted.takeId,
          ...(action.kind === 'occurrence-key-accept' && proposal.acceptedArchive ? { retainedDraft: proposal.acceptedArchive } : {}) });
      }
      if (action.expectedRevision !== editor.current.revision)
        return { ok: false, code: 'REVISION_CONFLICT', message: '工程已修改，请重新核对当前版本。' };
      const requiredMark = proposal.input.gripProof?.visibleHandMarkId;
      if (requiredMark && editor.verifiedVisibleHandMarkId !== requiredMark) {
        // Invalidated evidence must not leave an earlier viewed candidate
        // eligible for acceptance without a fresh native review.
        proposal.review = undefined;
        return { ok: false, code: 'REVISION_CONFLICT', message: '可见手框关联实际素材尚未重新核验。' };
      }
      if (action.kind === 'occurrence-key-review') {
        if (action.comparison && (!action.preview || action.preview === 'current' || proposal.review?.returned || proposal.review?.plan.takeId !== action.comparison.candidateTakeId ||
          proposal.review.source !== editor.current.project || proposal.review.revision !== editor.current.revision))
          return { ok: false, code: 'REVISION_CONFLICT', message: '邻帧比较必须来自本次已核对的同一修订与演法。' };
        if (!proposal.review || proposal.review.returned || proposal.review.source !== editor.current.project || proposal.review.revision !== editor.current.revision) {
          const plan = planOccurrenceKeyRework(set.base, editor.current.project, proposal.input);
          proposal.review = undefined;
          if (plan.status !== 'ready') {
            proposal.conflict = plan.reason;
            return result({ ...plan, setId: set.id, revision: editor.current.revision });
          }
          proposal.conflict = undefined;
          proposal.review = { revision: editor.current.revision, source: editor.current.project, plan, viewed: false };
        }
        const review = proposal.review;
        const neighborhood = compareOccurrenceKeyNeighborhood(review.source, review.plan.candidateProject, proposal.input);
        const sample = action.comparison && neighborhood?.frames.find(row => row.sample?.frame === action.comparison!.frame)?.sample;
        if (action.comparison && !sample) return { ok: false, code: 'INVALID_REQUEST', message: '该邻帧缺失或跨越其它出场，不能预览。' };
        const targetSample = sample || neighborhood?.frames[1]?.sample;
        const comparisonUnavailable = proposal.input.property === 'transform.offsetX' && !neighborhood?.frames[1]?.sample;
        let previewed: boolean | undefined;
        if (action.preview) {
          const view = editorialView(action.preview === 'candidate' ? review.plan.candidateProject :
            action.preview === 'original' && proposal.input.property === 'selection' ? set.base : review.source, proposal.input.sequenceId);
          const span = editorialClock(view).spans.find(row => row.occurrence?.id === proposal.input.occurrenceId);
          if (!span) throw Error('当前出场已失效。');
          const fallbackSourceTimeMs = action.preview === 'candidate' && proposal.input.property === 'transform.offsetX' && proposal.input.targetTimeMs !== undefined
            ? proposal.input.targetTimeMs : proposal.input.keyTimeMs;
          previewed = editor.preview(view, proposal.input.shotId, undefined, 'project',
            targetSample?.timeMs ?? editorialTimeForSource(span, fallbackSourceTimeMs), true);
          if (action.preview === 'candidate' && previewed && !comparisonUnavailable && (!sample || sample.frame === neighborhood?.frames[1]?.sample?.frame)) review.viewed = true;
        }
        return result({ status: 'occurrence-key-reviewed', revision: review.revision, setId: set.id,
          candidateTakeId: review.plan.takeId, scope: proposal.input, candidatePreviewRequested: review.viewed,
          ...(neighborhood && { neighborhood }), ...(comparisonUnavailable && { comparisonUnavailable: true }),
          ...(action.preview && targetSample && { comparisonSample: targetSample }),
          changes: review.plan.changes, preserved: review.plan.preserved, ...(review.plan.items && { items: review.plan.items }), ...(previewed !== undefined && { previewed }) });
      }
      const review = proposal.review;
      if (!review || review.source !== editor.current.project || review.revision !== editor.current.revision ||
          review.plan.takeId !== action.candidateTakeId || !review.viewed || review.returned)
        return { ok: false, code: 'REVISION_CONFLICT', message: '须重新预览当前版本的确切候选，不能采纳旧候选。' };
      const revision = editor.commit(review.plan.candidateProject, '采纳指定出场局部返工');
      proposal.accepted = { revision, takeId: review.plan.takeId };
      proposal.review = undefined;
      // Archival failure cannot roll back or masquerade as a failed formal edit.
      try { proposal.acceptedArchive = occurrenceArchive(set, set.id, review); } catch { /* caller receives archive unavailable */ }
      return result({ status: 'occurrence-key-accepted', setId: set.id, ...proposal.accepted,
        currentRevision: revision, currentPinMatches: true,
        ...(proposal.acceptedArchive ? { retainedDraft: proposal.acceptedArchive } : { archiveStatus: 'unavailable' }) });
    }
    if (action.kind === 'retain' && action.returnReview && !sets.get(action.setId)?.occurrenceKey)
      return { ok: false, code: 'INVALID_REQUEST', message: '请选定要退回的出场返工候选。' };
    if (action.kind === 'retain' && sets.get(action.setId)?.occurrenceKey) {
      const set = sets.get(action.setId)!;
      if (action.expectedRevision !== editor.current.revision || action.candidateId !== set.id)
        return { ok: false, code: 'REVISION_CONFLICT', message: '请确认当前留档范围。' };
      const { input, review, accepted } = set.occurrenceKey!;
      if (action.returnReview) {
        if (input.property !== 'transform.offsetX' || accepted || !review?.viewed || review.source !== editor.current.project ||
            review.revision !== editor.current.revision || review.plan.takeId !== action.returnReview.candidateTakeId)
          return { ok: false, code: 'REVISION_CONFLICT', message: '请先试看当前出场的确切横移候选再退回。' };
        const evidence = compareOccurrenceKeyNeighborhood(review.source, review.plan.candidateProject, input);
        const sample = evidence?.frames[1]?.sample;
        const original = readOccurrenceTarget(review.source, input);
        if (!sample || !original)
          return { ok: false, code: 'REVISION_CONFLICT', message: '未找到原对象或实际比较画格。' };
        const retainedDraft = occurrenceArchive(set, action.draftId ?? review.plan.takeId, review, {
          ...action.returnReview, layerName: original.layerName, originalValue: original.value, sample,
          ...(original.takeId && { takeId: original.takeId, takeName: original.takeName }),
        });
        // Retrying storage is safe. Accepting this take after a return is not.
        review.returned = true;
        return result({ status: 'draft-ready', retainedDraft, revision: review.revision });
      }
      const archive = occurrenceArchive(set, action.draftId ?? (accepted ? set.id : crypto.randomUUID()));
      return result({ status: 'draft-ready', retainedDraft: archive, revision: editor.current.revision });
    }
    if (action.kind === 'release' && !action.candidateId && sets.get(action.setId)?.occurrenceKey) {
      sets.delete(action.setId);
      return result({ status: 'released', setId: action.setId });
    }
    if (action.kind === 'asset-replacement-plan' || action.kind === 'asset-replacement-start') {
      if (action.expectedRevision !== editor.current.revision)
        return { ok: false, code: 'REVISION_CONFLICT', message: '工程已变化，请重新核对素材及引用。' };
      const base = editor.current.project;
      const prepared = prepareObservedAssetReplacement(base, action, id => editorProjectStore.assertAssetNotDeleting(id),
        action.kind === 'asset-replacement-start' ? action.controlShotIds : undefined);
      const receipt = { ...prepared.receipt, affectedShotIds: prepared.affectedShotIds, shotIds: prepared.shotIds,
        observationUnavailable: prepared.observationUnavailable, revision: editor.current.revision };
      if (action.kind === 'asset-replacement-plan') return result(receipt);
      if (prepared.observationUnavailable || !prepared.artwork)
        return { ok: false, code: 'INVALID_REQUEST', message: prepared.observationUnavailable ?? '素材版本未核对。' };
      const set: Set = { id: crypto.randomUUID(), goal: '确切引用换源 · 原版与候选', shotIds: prepared.shotIds,
        base, revision: editor.current.revision, scopeOptions: { allowSharedDefinitions: prepared.impact.hasSharedChanges },
        candidates: new Map(), assetReplacement: true };
      const original = makeCandidate(set, '原版', base, []);
      const candidate = makeCandidate(set, '选定范围 · 换源', prepared.project, []);
      // Shared definitions can change the actual image without a Shot-local
      // delta. Pin the same two versions to every affected Shot explicitly,
      // so the existing Main confirmation/retention gate checks real bytes.
      candidate.artworkVersions = prepared.affectedShotIds.map(shotId => ({ shotId, ...prepared.artwork!,
        ...(prepared.impact.affectedShotIds.includes(shotId) && { sharedDefinition: true as const }) }));
      sets.set(set.id, set);
      return result({ ...receipt, setId: set.id, candidates: [summary(original, base), summary(candidate, base)] });
    }
    if (action.kind === 'artwork-return-impact') {
      if (action.expectedRevision !== editor.current.revision) return { ok: false, code: 'REVISION_CONFLICT', message: '工程已变更，请重新检查画稿。' };
      const { rows, referenceOnly, dimensions, referenceCount } = planShotArtworkReturn(editor.current.project, action.input, undefined, action.scopeShotIds);
      const { comicChoice, ...input } = action.input;
      return result({ rows, referenceOnly, dimensions, referenceCount, revision: editor.current.revision,
        ...(!comicChoice && { matchPlan: groupArtworkReturnMatches(rows, input) }) });
    }
    if (action.kind === 'repair-start') {
      if (action.expectedRevision !== editor.current.revision) return { ok: false, code: 'REVISION_CONFLICT', message: '工程已变更，请重新确认对象范围。' };
      const budget = action.scope.durableLocalBudget && editor.mainRepairBudget?.kind === 'start' ? editor.mainRepairBudget : undefined;
      if (action.scope.durableLocalBudget && !budget)
        return { ok: false, code: 'UNAVAILABLE', message: '持续试修须通过本地正式次数记录。' };
      if ('facePartId' in action.scope) {
        if (!budget) return { ok: false, code: 'UNAVAILABLE', message: '可信掉脸试修须经主进程核验实际素材及本地次数。' };
        const planned = planRehearsalFaceRepair(editor.current.project, action.scope);
        const set: Set = { id: crypto.randomUUID(), goal: '原生掉脸候选 · 保留导演判断', shotIds: [action.scope.shotId],
          base: editor.current.project, revision: editor.current.revision, scopeOptions: {}, candidates: new Map(),
          repair: { scope: { ...action.scope, maxAttempts: budget.limit }, started: Date.now(), attempts: budget.consumed,
            stopped: budget.stopped, observedCurves: new Map(), previewed: new Map() } };
        const original = makeCandidate(set, '原版 · 不改动', set.base, []);
        sets.set(set.id, set);
        return result({ status: 'repair-ready', setId: set.id, revision: set.revision, source: {
          shotId: action.scope.shotId, layerId: action.scope.layerId, markerId: planned.key.id,
          ...(action.scope.occurrence && { occurrence: action.scope.occurrence }), frames: planned.frames,
          originalAssetId: planned.original.id, originalSha256: planned.original.sha256, neighborFrames: planned.neighborFrames },
          tier: action.scope.tier, attempts: budget.consumed,
          durableBudget: { consumed: budget.consumed, known: budget.known, limit: budget.limit,
            ...(budget.stopped && { stopped: budget.stopped }) },
          hypotheses: ['恢复唯一已获准的原脸'], candidates: [summary(original, set.base)] });
      }
      const context = repairSource(editor.current.project, action.scope);
      const set: Set = { id: crypto.randomUUID(), goal: '只复查获准的单次脚部支撑', shotIds: [action.scope.shotId],
        base: editor.current.project, revision: editor.current.revision, scopeOptions: { allowSharedDefinitions: true }, candidates: new Map(),
        repair: { scope: budget ? { ...action.scope, maxAttempts: budget.limit } : action.scope, started: Date.now(), attempts: budget?.consumed ?? 0, stopped: budget?.stopped, observedCurves: new Map(), previewed: new Map() } };
      if (budget && context.layer.source.kind === 'character') {
        const actorId = context.layer.source.characterId;
        const actor = set.base.characters.find(row => row.id === actorId);
        const scopeClock = [action.scope.sourceEventId, action.scope.footBoneId, set.base.fps, set.base.width, set.base.height];
        const basis = (shot: unknown, character: unknown) =>
          bytesToHex(sha256(stableReceiptJson([shot, character, ...scopeClock])));
        // Names do not affect poses or support geometry. Only the first
        // basis is written. Keep older exact forms for previous attempts.
        const shotWithoutName = { ...context.shot, name: undefined };
        const actorWithoutName = actor ? { ...actor, name: undefined } : undefined;
        const shotWithoutLabels = { ...shotWithoutName, layers: context.shot.layers.map(layer => ({ ...layer, name: undefined })),
          timelineMarkers: context.shot.timelineMarkers?.map(marker => ({ ...marker, name: undefined })) };
        const motionShot = { ...shotWithoutLabels, layers: shotWithoutLabels.layers.map(layer => ({ ...layer,
          contactMarks: layer.contactMarks?.map(mark => ({ ...mark, name: undefined })) })) };
        const motionActor = actorWithoutName?.mode === 'adaptive-parts' ? { ...actorWithoutName,
          actions: actorWithoutName.actions?.map(action => ({ ...action, name: undefined })) } : actorWithoutName;
        set.repair!.curveBases = [basis(motionShot, motionActor), basis(shotWithoutLabels, actorWithoutName),
          basis({ ...shotWithoutName, layers: context.shot.layers.map(layer =>
          layer.id === context.layer.id ? { ...layer, name: undefined } : layer) }, actorWithoutName),
          basis(shotWithoutName, actorWithoutName), basis(context.shot, actor)];
      }
      const original = makeCandidate(set, '原版 · 不改动', set.base, []);
      sets.set(set.id, set);
      return result({ status: 'repair-ready', setId: set.id, revision: set.revision, source: { shotId: action.scope.shotId,
        layerId: action.scope.layerId, markerId: context.mark.id, actionEventId: action.scope.sourceEventId,
        frames: { startFrame: context.first, endFrame: context.last } }, tier: action.scope.tier, attempts: budget?.consumed ?? 0,
        ...(budget && { durableBudget: { consumed: budget.consumed, known: budget.known, limit: budget.limit,
          ...(budget.stopped && { stopped: budget.stopped }) } }),
        ...(repairPermits(action.scope.tier, 'suggest') && { hypotheses: ['校地面', ...(action.scope.alternate ? ['换支点'] : [])] }),
        candidates: [summary(original, set.base)] });
    }
    if (action.kind === 'repair-batch') {
      if (action.expectedRevision !== editor.current.revision) return { ok: false, code: 'REVISION_CONFLICT', message: '工程已变更，请复核各项范围。' };
      if (action.items.some(item => sets.get(item.setId)?.repair?.scope.durableLocalBudget))
        return { ok: false, code: 'INVALID_REQUEST', message: '已记账的事项每次只接受一项试修，不通过批量执行。' };
      return result({ status: 'repair-batch', revision: editor.current.revision, items: action.items.map(({ setId, attempt }) => {
        const repair = sets.get(setId)?.repair;
        const outcome = repair?.scope.tier !== 'continuous'
          ? { ok: false, code: 'INVALID_REQUEST', message: '连续批量试修需要该项的连续授权。' }
          : executeDesktopRehearsal({ name: 'rehearsal', session, action: { kind: 'repair-derive', setId, expectedRevision: action.expectedRevision, attempt } }, editor);
        // The exact session's existing budget owner is authoritative even
        // when a failed individual command has no attempts field.
        return { setId, cause: attempt.cause, ...(repair && { attempts: repair.attempts }), result: outcome };
      }) });
    }
    if (action.kind === 'voice-sample-search' || action.kind === 'voice-audition') {
      const { project, revision } = editor.current;
      if (action.expectedRevision !== revision) return { ok: false, code: 'REVISION_CONFLICT', message: '工程已变化，请重新选择试音。' };
      if (action.kind === 'voice-sample-search') return result({ status: 'voice-samples', revision,
        ...findVoiceSamples(project, action.search) });
      if (action.input.level === 'match' && !editor.voiceLevelVerified)
        return { ok: false, code: 'UNAVAILABLE', message: '音量匹配需要正式的本地解码。' };
      const set: Set = { id: crypto.randomUUID(), base: project, revision, goal: '本地对白盲听',
        shotIds: [action.input.shotId], scopeOptions: {}, candidates: new Map(), castingOnly: true,
        voiceAudition: { level: action.input.level === 'match' ? 'matched-copy' : 'manual-copy', evidence: new Map(), previewed: new globalThis.Set() } };
      const trials = buildVoiceAudition(project, action.input, () => crypto.randomUUID())
        .map(trial => ({ trial, shuffleKey: crypto.randomUUID() })).sort((a, b) => a.shuffleKey.localeCompare(b.shuffleKey));
      const candidates = trials.map(({ trial }, index) => {
        const row = makeCandidate(set, '盲听 ' + String.fromCharCode(65 + index), ProjectSchema.parse(trial.project), []);
        set.voiceAudition!.evidence.set(row.id, trial.evidence);
        return { id: row.id, label: row.label, version: row.version };
      });
      sets.set(set.id, set);
      return result({ status: 'voice-audition-ready', setId: set.id, revision, candidates, readOnly: true });
    }
    if (action.kind === 'ensemble-rhythm-start') {
      if (action.expectedRevision !== editor.current.revision) return { ok: false, code: 'REVISION_CONFLICT', message: '工程已变化，请重新选择节拍。' };
      const base = editor.current.project;
      let rhythmBase = base;
      let seatTiming: ContactPass['seatTiming'];
      if (action.seatStartMs !== undefined) {
        const original = base.shots.find(row => row.id === action.shotId);
        const selected = original?.timelineEvents.find(row => row.id === action.actorEventId && row.type === 'character-action');
        const owner = original?.layers.find(row => row.id === selected?.layerId);
        const pass = owner?.contactPasses?.find(row => row.kind === 'seat' && row.startMs === action.seatStartMs);
        if (!original || !selected || !owner || !pass?.seatTiming || pass.layerId !== owner.id || pass.shotId !== original.id ||
            frameTimeMs(pass.seatTiming.approachFrame, base.fps) !== pass.startMs ||
            frameTimeMs(pass.seatTiming.recoveryFrame, base.fps) !== pass.endMs ||
            selected.startMs > pass.startMs || selected.endMs < pass.endMs ||
            frameTimeMs(frameIndexForTimeMs(selected.startMs, base.fps), base.fps) !== selected.startMs) {
          return { ok: false, code: 'INVALID_REQUEST', message: '请选择完整位于本动作内、已保留明确椅面和手脚标记的入座段；旧版无依据的入座请在原工作台重新检查。' };
        }
        try { rhythmBase = clearGeneratedContactPass(base, pass); seatTiming = pass.seatTiming; }
        catch (error) { return { ok: false, code: 'INVALID_REQUEST', message: error instanceof Error ? error.message : '入座生成键已变化，请重新核对。' }; }
      }
      let handoff: ReturnType<typeof prepareEnsembleHandoff> | undefined;
      if (action.handoff) {
        if (!action.partner || action.partner.contact) return { ok: false, code: 'INVALID_REQUEST',
          message: '双手道具交接须选择同伴动作；已保存握点代替独立图片标点。' };
        try {
          handoff = prepareEnsembleHandoff(rhythmBase, action.shotId, action.actorEventId, action.partner.eventId, action.handoff);
          rhythmBase = handoff.project;
        } catch (error) { return { ok: false, code: 'INVALID_REQUEST', message: error instanceof Error ? error.message : '交接依据已变化。' }; }
      }
      const shot = rhythmBase.shots.find(row => row.id === action.shotId);
      const anchor = shot?.effectCues?.find(row => row.id === action.anchorCueId);
      const moving = shot?.effectCues?.find(row => row.id === action.movingCueId);
      const event = shot?.timelineEvents.find(row => row.id === action.actorEventId && row.type === 'character-action');
      const layer = shot?.layers.find(row => row.id === event?.layerId);
      const actor = layer && resolveLayerCharacter(rhythmBase, layer);
      const source = event?.type === 'character-action' && actor?.mode === 'adaptive-parts' && actor.actions?.find(row => row.id === event.actionId);
      const movedEvents = new Set([event?.id, action.partner?.eventId, ...moving?.eventIds ?? []].filter((id): id is string => !!id));
      const touched = new Set([event?.layerId, handoff?.propId, ...moving?.layerIds ?? [], ...shot?.timelineEvents.filter(row => movedEvents.has(row.id)).map(row => row.layerId) ?? [],
        ...moving?.parentKeys?.map(row => row.layerId) ?? []].filter((id): id is string => !!id));
      const referencesLayer = (id: string | null | undefined) => !!id && touched.has(id);
      // Existing actor locks are preserved and re-evaluated against the
      // shifted native pose only in the explicitly selected grip workflow.
      const supportedOwner = shot?.layers.some(owner => touched.has(owner.id) && ((owner.endEffectorLocks?.length &&
        !(((action.grip || seatTiming || action.foot) && owner.id === layer?.id || handoff && [handoff.actor.layerId, handoff.partner.layerId].includes(owner.id)) && owner.endEffectorLocks.every(lock => lock.space === 'stage' && (lock.weight ?? 1) === 1))) ||
        owner.contactPasses?.length || owner.doorGrip ||
        owner.parentLayerId || owner.parentKeys?.length ||
        (!(action.foot && owner.id === layer?.id) && shot.timelineMarkers?.some(row => row.footContact?.layerId === owner.id))));
      // Contact receipts live on the prop/door, not necessarily on the actor.
      // An independently attached or previously solved object must not be
      // silently dragged out of its proved contact interval by this timing-only slice.
      const dependentContact = shot?.layers.some(owner => referencesLayer(owner.parentLayerId) ||
        owner.parentKeys?.some(key => referencesLayer(key.parentLayerId)) ||
        owner.animationTimeLink && (referencesLayer(owner.animationTimeLink.sourceLayerId) || movedEvents.has(owner.animationTimeLink.eventId)) ||
        owner.doorGrip && (referencesLayer(owner.doorGrip.actorLayerId) || movedEvents.has(owner.doorGrip.sourceEventId) || movedEvents.has(owner.doorGrip.eventId)) ||
        owner.contactPasses?.some(pass => pass.locks.some(lock => referencesLayer(lock.layerId)) ||
          referencesLayer(pass.seatTiming?.seatLayerId) || pass.seatTiming?.limbs?.some(limb => referencesLayer(limb.layerId)) ||
          pass.parents.some(key => referencesLayer(key.before?.parentLayerId) || referencesLayer(key.after?.parentLayerId)) ||
          referencesLayer(pass.handoffTiming?.first.actorId) || referencesLayer(pass.handoffTiming?.second.actorId) ||
          referencesLayer(pass.catchTiming?.receiverId) || referencesLayer(pass.catchTiming?.flight.releaseFromActorId) ||
          pass.handoffLink?.kind === 'editorial' && pass.handoffLink.actorPairs.some(pair => referencesLayer(pair.left)))) ||
        base.shots.some(other => other.id !== shot?.id && other.layers.some(owner => owner.contactPasses?.some(pass =>
          pass.handoffLink?.kind === 'editorial' && pass.handoffLink.rightShotId === shot?.id &&
          pass.handoffLink.actorPairs.some(pair => referencesLayer(pair.right)))));
      if (!shot || shot.sharedSceneLink || !anchor || !moving || moving.driver.kind !== 'event' || moving.driver.id !== event?.id ||
          !layer || layer.locked || !source || !('kind' in source) || source.kind !== 'layered' || moving.cameraKeyTimes?.length ||
          supportedOwner || dependentContact) {
        return { ok: false, code: 'INVALID_REQUEST', message: '请选择新演员已有的独立分件动作及关联；足锁、椅面、接触或运镜需另行正式重算。' };
      }
      if (actor?.mode !== 'adaptive-parts' || source.tracks.some(track => !actor.parts.some(part => part.partId === track.partId)) ||
          source.boneTracks?.some(track => !actor.bones?.some(bone => bone.id === track.boneId))) {
        return { ok: false, code: 'INVALID_REQUEST', message: '新演员的动作部件或关节未匹配，保留原节奏并先校准动作。' };
      }
      if ((action.grip || seatTiming || action.foot) && layer.endEffectorLocks?.length &&
          (moving.layerIds.includes(layer.id) || shot.timelineEvents.some(row => row.id !== event.id &&
            row.layerId === layer.id && movedEvents.has(row.id)))) {
        return { ok: false, code: 'INVALID_REQUEST', message: '关联会移动本演员选中动作以外的动作或图层键，无法保证固定手脚支撑；请先拆开关联。' };
      }
      if (seatTiming && (moving.driver.edge !== 'start' || [seatTiming.seatLayerId, ...seatTiming.limbs?.map(row => row.layerId) ?? []].some(id => touched.has(id)) ||
          moving.layerIds.includes(layer.id) || shot.timelineEvents.some(row => row.id !== event.id && row.layerId === layer.id && movedEvents.has(row.id)))) {
        return { ok: false, code: 'INVALID_REQUEST', message: '入座必须从选中动作起点移拍，椅面、其他支撑和本演员其他动作不得同时移动。' };
      }
      if (action.grip && (moving.driver.edge !== 'start' || touched.has(action.grip.targetLayerId) ||
          !shot.layers.some(owner => owner.id === action.grip!.targetLayerId &&
            owner.contactMarks?.some(mark => mark.id === action.grip!.gripMarkId && mark.kind === 'grip')))) {
        return { ok: false, code: 'INVALID_REQUEST', message: '请选择独立道具的明确握点及新演员动作起点；不移动道具或猜测接触对象。' };
      }
      if (action.foot) {
        if (moving.driver.edge !== 'start' || touched.has(action.foot.supportLayerId) || moving.layerIds.includes(layer.id) ||
            shot.timelineEvents.some(row => row.id !== event.id && row.layerId === layer.id && movedEvents.has(row.id))) {
          return { ok: false, code: 'INVALID_REQUEST', message: '足部重算须从当前动作起点移拍；不同时移动独立地面或本演员其他动作及根键。' };
        }
        assertEnsembleRhythmFootSelection(base, shot.id, event.id, action.foot);
      }
      if (handoff && (moving.driver.edge !== 'start' || moving.layerIds.some(id => [handoff!.actor.layerId, handoff!.partner.layerId].includes(id)) ||
        shot.timelineEvents.some(row => row.id !== event.id && movedEvents.has(row.id) && row.id !== action.partner!.eventId &&
          [handoff!.actor.layerId, handoff!.partner.layerId].includes(row.layerId))))
        return { ok: false, code: 'INVALID_REQUEST', message: '交接重排仅移动两段明确演员动作，不额外移动演员根键。' };
      if (action.cameraFraming) assertEnsembleRhythmCameraKey(base, shot.id, action.cameraFraming);
      const [lock] = action.selection.lockedIntervals;
      if (!lock) throw Error('请选择相邻原节拍。');
      const set: Set = { id: crypto.randomUUID(), goal: '只借原节奏 · 新演员已有动作', base, revision: editor.current.revision,
        shotIds: [shot.id], scopeOptions: action.grip || action.foot ? { allowSharedDefinitions: true } : {}, candidates: new Map(),
        ...((action.grip || seatTiming || action.foot) && { ensembleGrip: true as const }), ...(action.cameraFraming && { ensembleFraming: true as const }),
        ...(action.partner && { ensemblePartner: true as const }) };
      const originalPartner = action.partner && planEnsemblePartnerReaction(base, base, shot.id, event.id, action.partner, !!handoff);
      const candidates: (ReturnType<typeof summary> & { cameraFraming?: Omit<ReturnType<typeof reframeEnsembleRhythmCamera>, 'project'>;
        partnerEvidence?: ReturnType<typeof planEnsemblePartnerReaction>['evidence']; handoffEvidence?: ReturnType<typeof replanEnsembleHandoff>['evidence'] })[] =
        [{ ...summary(makeCandidate(set, 'A · 保留新戏原版', base, []), base), ...(originalPartner && { partnerEvidence: originalPartner.evidence }) }];
      const limitations: string[] = [];
      const clocks = new Set<number>();
      for (const [label, lockedIntervals] of [['B · 按新对白适配', []], ['C · 保留原相邻帧距', [lock]]] as const) {
        let candidate: Candidate | undefined;
        let cameraFraming: Omit<ReturnType<typeof reframeEnsembleRhythmCamera>, 'project'> | undefined;
        try {
          const plan = planEnsembleRhythmClock(base, shot.id, { ...action.selection, lockedIntervals: [...lockedIntervals] });
          if (!plan.canApply) throw Error(plan.blockers[0]?.message ?? '所选节奏不可用。');
          const from = plan.marks.find(row => row.sourceMarkerId === lock.fromMarkerId);
          const to = plan.marks.find(row => row.sourceMarkerId === lock.toMarkerId);
          if (!from || !to || from.targetFrame >= to.targetFrame || from.timeMs !== effectDriverTime(shot, anchor.driver))
            throw Error('原节奏第一点须精确对应本镜已固定接点；此版不移动它。');
          if (to.timeMs === effectDriverTime(shot, moving.driver) || clocks.has(to.timeMs)) throw Error('本版与已有演法时点相同。');
          if (seatTiming || handoff) {
            const shifted = followEffectCues(rhythmBase, editor.edit(rhythmBase, { name: 'effects.retime', shotId: shot.id,
              cueId: moving.id, targetTimeMs: to.timeMs }));
            const moved = shifted.shots.find(row => row.id === shot.id)!.timelineEvents.find(row => row.id === event.id);
            if (!moved || frameTimeMs(frameIndexForTimeMs(moved.startMs, base.fps), base.fps) !== moved.startMs)
              throw Error('新入座接点不在正式帧网格。');
            const delta = frameIndexForTimeMs(moved.startMs, base.fps) - frameIndexForTimeMs(event.startMs, base.fps);
            const replanned = seatTiming ? planSeatSupport(shifted, { ...seatTiming, shotId: shot.id, layerId: layer.id,
              approachFrame: seatTiming.approachFrame + delta, sitFrame: seatTiming.sitFrame + delta,
              releaseFrame: seatTiming.releaseFrame + delta, recoveryFrame: seatTiming.recoveryFrame + delta }).project : shifted;
            const retimeBundle = crypto.randomUUID();
            const changes = rehearsalChanges(base, replanned, [shot.id], set.scopeOptions);
            const following = changeKeys(changes.filter(change => change.path[2] && 'field' in change.path[2] && change.path[2].field === 'audioClips'));
            candidate = makeCandidate(set, label, replanned, [], changes.map(change => ({ ...change, retimeBundle })), false, following,
              [], undefined, [], { shotId: shot.id, digest: retimeShotDigest(base, shot.id)! });
          } else {
            candidate = build(set, { label, operations: [{ name: 'effects.retime', shotId: shot.id,
              cueId: moving.id, targetTimeMs: to.timeMs }] });
          }
          const updated = candidate.project.shots.find(row => row.id === shot.id)!;
          if (effectDriverTime(updated, anchor.driver) !== from.timeMs || effectDriverTime(updated, moving.driver) !== to.timeMs ||
              JSON.stringify(updated.camera) !== JSON.stringify(shot.camera) || JSON.stringify(updated.dialogues) !== JSON.stringify(shot.dialogues)) {
            set.candidates.delete(candidate.id);
            throw Error('未能保留已选第一接点、对白或机位。');
          }
          if (action.grip) {
            const grip = action.grip;
            const placed = updated.timelineEvents.find(row => row.id === event.id);
            if (!placed) throw Error('新演员动作已失效。');
            const startFrame = frameIndexForTimeMs(placed.startMs, base.fps);
            if (frameTimeMs(startFrame, base.fps) !== placed.startMs) throw Error('接点不在正式帧网格。');
            const reach = planCharacterReach(candidate.project, { shotId: shot.id, layerId: layer.id,
              sourceEventId: event.id, handBoneId: grip.handBoneId, targetLayerId: grip.targetLayerId, gripMarkId: grip.gripMarkId,
              approachFrame: startFrame + grip.approachOffsetFrames, contactFrame: startFrame + grip.contactOffsetFrames,
              recoveryFrame: startFrame + grip.recoveryOffsetFrames, posture: seatTiming ? 'seated' : 'standing', maxBodyShift: 0 });
            if (reach.status !== 'planned') throw Error(reach.message);
            if (reach.project !== candidate.project) {
              const retimed = candidate;
              set.candidates.delete(retimed.id);
              candidate = makeCandidate(set, label, reach.project, [], retimed.changes, false, pathKeys(retimed.followingPaths),
                [], undefined, [], retimed.retimeBaseline?.[0]);
            }
          }
          if (action.foot) {
            const prior = candidate;
            const replanned = replanEnsembleRhythmFoot(base, prior.project, shot.id, event.id, action.foot);
            set.candidates.delete(prior.id);
            candidate = makeCandidate(set, label, replanned, [], prior.changes, false, pathKeys(prior.followingPaths),
              [], undefined, [], prior.retimeBaseline?.[0]);
          }
          const partner = action.partner && planEnsemblePartnerReaction(handoff ? rhythmBase : base, candidate.project, shot.id, event.id, action.partner, !!handoff);
          if (partner) {
            const retimed = candidate;
            set.candidates.delete(retimed.id);
            const bundle = crypto.randomUUID();
            const changes = rehearsalChanges(base, partner.project, set.shotIds, set.scopeOptions).map(change => ({ ...change, retimeBundle: bundle }));
            candidate = makeCandidate(set, label, partner.project, [], changes, false, pathKeys(retimed.followingPaths),
              [], undefined, [], retimed.retimeBaseline?.[0]);
          }
          const handoffPlan = handoff && replanEnsembleHandoff(handoff, candidate.project, shot.id);
          if (handoffPlan) {
            const prior = candidate;
            if (action.foot) assertEnsembleRhythmFootUnchanged(prior.project, handoffPlan.project, shot.id, event.id, action.foot);
            set.candidates.delete(prior.id);
            const retimeBundle = crypto.randomUUID();
            const changes = rehearsalChanges(base, handoffPlan.project, set.shotIds, set.scopeOptions).map(change => ({ ...change, retimeBundle }));
            candidate = makeCandidate(set, label, handoffPlan.project, [], changes, false, pathKeys(prior.followingPaths),
              [], undefined, [], prior.retimeBaseline?.[0]);
          }
          if (action.grip || seatTiming || action.foot) {
            // Check every affected native frame for unrelated pre-existing fixed
            // support, in addition to the formal reach/seat solver's own proof.
            const locks = layer.endEffectorLocks ?? [];
            if (locks.length) {
              const finalShot = candidate.project.shots.find(row => row.id === shot.id)!;
              const prepared = prepareShot(candidate.project, finalShot);
              const placed = finalShot.timelineEvents.find(row => row.id === event.id)!;
              for (const interval of [event, placed]) {
                const first = frameIndexForTimeMs(interval.startMs, base.fps);
                const last = frameIndexForTimeMs(interval.endMs, base.fps);
                if (last - first > 120) throw Error('固定手脚支撑核对超过 120 帧，请缩短本次动作段。');
                const times = new Set([interval.startMs, ...Array.from({ length: last - first + 1 }, (_, i) => frameTimeMs(first + i, base.fps))]);
                for (const time of times) {
                  if (time < interval.startMs || time >= interval.endMs) continue;
                  const active = locks.filter(lock => characterEndEffectorLockActiveAt(lock, time));
                  if (!active.length) continue;
                  const posed = evaluatePreparedShotAtTime(prepared, time).layers.find(row => row.id === layer.id);
                  if (!posed?.visible || posed.parentSpaceUnavailable || active.some(lock =>
                    !posed.characterBonePose?.some(bone => bone.boneId === lock.boneId) ||
                    posed.endEffectorResiduals?.some(residual => residual.lockId === lock.id)))
                    throw Error('新节奏下固定手脚支撑无法到达；保留原版。');
                }
              }
            }
          }
          if (action.cameraFraming) {
            const prior = candidate;
            const { project: framedProject, ...proof } = reframeEnsembleRhythmCamera(prior.project, shot.id, event.id, action.cameraFraming);
            cameraFraming = proof;
            set.candidates.delete(prior.id);
            candidate = makeCandidate(set, label, framedProject, [], prior.changes, false, pathKeys(prior.followingPaths),
              [], undefined, [], prior.retimeBaseline?.[0]);
          }
          const partnerEvidence = partner && cameraFraming && action.partner?.contact
            ? { ...partner.evidence, contact: readEnsemblePartnerContact(candidate.project, shot.id, event.id, action.partner) }
            : partner?.evidence;
          clocks.add(to.timeMs);
          candidates.push({ ...summary(candidate, base), ...(cameraFraming && { cameraFraming }), ...(partnerEvidence && { partnerEvidence }), ...(handoffPlan && { handoffEvidence: handoffPlan.evidence }) });
        } catch (error) {
          if (candidate) set.candidates.delete(candidate.id);
          limitations.push(label + '：' + (error instanceof Error ? error.message : '无法试演。'));
        }
      }
      sets.set(set.id, set);
      return result({ setId: set.id, revision: set.revision, candidates, limitations });
    }

    if (action.kind === 'intent-start' || action.kind === 'style-camera-start' || action.kind === 'style-sound-start' || action.kind === 'style-gaze-start' || action.kind === 'style-scene-start') {
      if (action.expectedRevision !== editor.current.revision) return { ok: false, code: 'REVISION_CONFLICT', message: '工程已变化，请重新选择导演节拍。' };
      const style = action.kind !== 'intent-start';
      const privateStyle = style && action.privateOccurrence;
      const range = !style ? undefined : action.kind === 'style-camera-start' ? { startMs: action.timeMs, endMs: action.timeMs }
        : action.kind === 'style-scene-start' ? action.gaze.segment : action.segment;
      const original = privateStyle ? occurrenceTakeSource(editor.current.project, action.shotId, privateStyle, range).source : editor.current.project;
      if (style && action.replaceReviewId) {
        const at = editor.directorReceipt?.styleChoice?.occurrence;
        const previousPrivate = at?.takeId && at.takeId !== at.nativeTakeId ? at : undefined;
        if (privateStyle ? !previousPrivate || previousPrivate.sequenceId !== privateStyle.sequenceId ||
          previousPrivate.occurrenceId !== privateStyle.occurrenceId || previousPrivate.takeId !== privateStyle.takeId : previousPrivate)
          throw Error('请选择旧风格的确切出场和演法。');
      }
      let base = original;
      let styleGaze: DirectorStyleGazeReceipt | undefined;
      let styleReaction: DirectorStyleReactionReceipt | undefined;
      let draft: { trials: { title: string; project: Project }[]; skipped: number[] };
      let styleGoal = '机位风格盲比';
      let cameraSwitch: NonNullable<NonNullable<DirectorReceipt['styleChoice']>['cameraSwitch']> | undefined;
      let soundSwitch: NonNullable<NonNullable<DirectorReceipt['styleChoice']>['soundSwitch']> | undefined;
      let replacedStyleOccurrence: NonNullable<DirectorReceipt['styleChoice']>['occurrence'];
      let styleSwitch: StyleSwitch | undefined;
      if ((action.kind === 'style-gaze-start' || action.kind === 'style-scene-start') && action.replaceReviewId) {
        const previous = editor.directorReceipt, choice = previous?.styleChoice;
        const scene = action.kind === 'style-scene-start', gaze = scene ? action.gaze : action;
        const location = choice?.soundLocation;
        if (!previous || previous.id !== action.replaceReviewId || !choice || choice.shotId !== action.shotId ||
          choice.mode !== (scene ? 'style-scene' : 'style-gaze') || choice.startMs !== gaze.segment.startMs ||
          choice.endMs !== gaze.segment.endMs || !choice.gazeLocation ||
          stableReceiptJson(choice.gazeLocation) !== stableReceiptJson(gazeLocation(gaze)) ||
          (location && (!scene || location.clipId !== action.sound.clipId || location.anchorDialogueId !== action.sound.dialogueId)))
          throw Error('旧风格与原戏段、目光对象或反应声不匹配。');
        const kept = new Set<'sound' | 'gaze'>();
        if (location && !sameSoundSource(original, action.shotId, location)) kept.add('sound');
        if (previous.styleSwitch?.keptChannel) kept.add(previous.styleSwitch.keptChannel);
        const channel = (path: RehearsalChange['path']) =>
          path[2] && 'field' in path[2] && path[2].field === 'audioClips' ? 'sound' : 'gaze';
        // Check the last transaction too. Returning to free has no owned
        // delta, but a later hand edit must still win over that old review.
        const reverse = (receipt: DirectorReceipt) => {
          // Ordinary undo is idempotent. A manual return to the old value
          // instead means this style no longer owns that channel.
          for (const { path, before } of receipt.changes) {
            const live = readRehearsalValue(original, path);
            if (live.found && (live.value === before || live.value !== undefined && before !== undefined &&
                stableReceiptJson(live.value) === stableReceiptJson(before))) kept.add(channel(path));
          }
          if (kept.size && (!scene || kept.size > 1)) throw Error('旧风格已有手修或依据变化，保留当前表演。');
          const changes = receipt.changes.filter(change => !kept.has(channel(change.path)));
          if (!changes.length) return original;
          const result = reverseDirectorReview(editor.current.project, { ...receipt, changes, sourceSelectionIds: undefined }, undefined, undefined, true);
          if (result.conflicts.length) throw Error('旧风格依据已变化，保留当前表演。');
          for (const path of result.keptConflicts) kept.add(channel(path));
          if (kept.size && (!scene || kept.size > 1)) throw Error('旧风格已有手修或依据变化，保留当前表演。');
          return directorReviewSource(result.project, receipt);
        };
        base = reverse(previous);
        if (previous.styleSwitch) base = reverse({ ...previous, changes: previous.styleSwitch.owned });
        styleSwitch = { previousReviewId: previous.id, free: base, keptChannel: [...kept][0] };
        replacedStyleOccurrence = choice.occurrence;
      }
      function sameSoundSource(project: Project, shotId: string, location: NonNullable<NonNullable<DirectorReceipt['styleChoice']>['soundLocation']>) {
        const shot = project.shots.find(row => row.id === shotId);
        const line = shot?.dialogues.find(row => row.id === location.anchorDialogueId);
        const clip = shot?.audioClips.find(row => row.id === location.clipId);
        if (!shot || !line || !clip || clip.assetId !== location.assetId || location.offsetMs !== clip.offsetMs ||
            line.audioClipId !== location.anchorVoiceClipId) return false;
        const parts = resolveDialogueVoiceParts(shot, line, id => project.assets.find(row => row.id === id));
        return stableReceiptJson(location.anchorVoiceParts) === stableReceiptJson(parts.map(part => ({
          clipId: part.clip.id, assetId: part.asset.id, name: part.clip.name, startMs: part.startMs, endMs: part.endMs, offsetMs: part.clip.offsetMs,
        })));
      }
      function soundTrial(action: Omit<DirectorStyleReactionReceipt, 'sourceExitMs'>, replaceReviewId?: string) {
        const shot = base.shots.find(row => row.id === action.shotId);
        if (!shot || shot.sharedSceneLink) throw Error('请选择独立可编辑镜头。');
        assertShotEditable(base, shot.id);
        const line = shot.dialogues.find(row => row.id === action.dialogueId);
        const clip = shot.audioClips.find(row => row.id === action.clipId);
        const asset = base.assets.find(row => row.id === clip?.assetId);
        const rule = base.directorStyles?.find(row => row.id === action.inheritedStyleId);
        if (!rule || resolveDirectorStyle(base, rule.id) !== rule || rule.reactionMs !== action.inheritedReactionMs)
          throw Error('已保存导演反应节拍已变化，请重新选定原规则。');
        if (!line || !clip || clip.role !== 'sfx' || clip.muted || !clip.volume ||
            asset?.kind !== 'audio' || asset.metadata?.status === 'error' || !asset.durationMs ||
            clip.endMs <= clip.startMs || clip.offsetMs + clip.endMs - clip.startMs > asset.durationMs ||
            shot.effectCues?.some(cue => cue.audioClipIds.includes(clip.id) || cue.driver.kind === 'audio' && cue.driver.id === clip.id) ||
            shot.retainedBeyondDuration?.audioClips.some(row => row.id === clip.id) ||
            shot.dialogues.some(row => row.audioClipId === clip.id || row.voiceSplice?.clips.some(part => part.id === clip.id)))
          throw Error('请选择允许独立移动的反应音效；原声、锁定关联和裁剪历史不改动。');
        const voices = resolveDialogueVoiceParts(shot, line, id => base.assets.find(row => row.id === id));
        const expected = line.voiceSplice?.clips.length ?? (line.audioClipId ? 1 : 0);
        if (!expected || voices.length !== expected || voices.some(row => row.clip.muted || !row.clip.volume || !row.asset.durationMs))
          throw Error('所选对白未完整绑定原声，不能推断录音结束点。');
        const sourceExitMs = Math.max(...voices.map(row => row.endMs));
        const segment = action.segment, duration = clip.endMs - clip.startMs;
        const inherited = sourceExitMs + rule.reactionMs, exception = sourceExitMs + action.exceptionDelayMs;
        let freeStartMs = clip.startMs;
        if (replaceReviewId) {
          const prior = editor.directorReceipt, choice = prior?.styleChoice, location = choice?.soundLocation;
          const owned = (field: string) => prior?.changes.find(change => stableReceiptJson(change.path) === stableReceiptJson([
            { field: 'shots' }, { id: shot.id }, { field: 'audioClips' }, { id: clip.id }, { field },
          ]));
          const start = owned('startMs'), end = owned('endMs');
          const uses = (base.editorialSequences ?? []).flatMap(sequence => sequence.occurrences.filter(row => row.shotId === shot.id));
          if (!prior || prior.id !== replaceReviewId || choice?.mode !== 'style-sound' ||
              choice.shotId !== shot.id || choice.startMs !== segment.startMs || choice.endMs !== segment.endMs ||
              !location || location.clipId !== clip.id || location.anchorDialogueId !== line.id || !sameSoundSource(base, shot.id, location) ||
              prior.changes.length !== 2 || typeof start?.before !== 'number' || typeof start.after !== 'number' ||
              typeof end?.before !== 'number' || typeof end.after !== 'number' ||
              end.before - start.before !== duration || end.after - start.after !== duration ||
              uses.length > 1 || base.shotTakes?.some(set => set.shotId === shot.id))
            throw Error('旧反应声只支持确切的独立音效和原录音依据；私有或重复出镜保持不动。');
          const reversed = reverseDirectorReview(editor.current.project, prior, undefined, undefined, true);
          if (reversed.conflicts.length || reversed.keptConflicts.length || start.after !== clip.startMs ||
              end.after !== clip.endMs || location.startMs !== clip.startMs || location.endMs !== clip.endMs)
            throw Error('反应声时点已有后手修或旧依据已变化，保留手修，不切换。');
          freeStartMs = choice.soundSwitch?.freeStartMs ?? start.before;
          soundSwitch = { previousReviewId: prior.id, freeStartMs };
          replacedStyleOccurrence = choice.occurrence;
        }
        const clocks = [freeStartMs, inherited, exception];
        if (styleSwitch?.keptChannel !== 'sound' && (segment.endMs > shot.durationMs || sourceExitMs < segment.startMs || sourceExitMs >= segment.endMs ||
            new Set(clocks).size !== 3 || clocks.some(time => time < segment.startMs || time + duration > segment.endMs)))
          throw Error('三版反应声必须各不相同且完整落在所选戏段内。');
        const trial = (title: string, time: number) => {
          if (styleSwitch?.keptChannel === 'sound') return { title, project: base };
          const project = editor.edit(base, { name: 'audio.edit', shotId: shot.id, clipId: clip.id, edit: { kind: 'move', startMs: time } });
          const desired = { ...shot, audioClips: shot.audioClips.map(row => row.id === clip.id ? { ...row, startMs: time, endMs: time + duration } : row) };
          const changes = rehearsalChanges(base, project, [shot.id]);
          if ((!changes.length && time !== clip.startMs) || stableReceiptJson(project.shots.find(row => row.id === shot.id)) !== stableReceiptJson(desired) ||
              changes.some(row => stableReceiptJson(row.path.slice(0, 3)) !== stableReceiptJson([{ field: 'shots' }, { id: shot.id }, { field: 'audioClips' }])))
            throw Error('无法只调整所选反应声，保留原版和其他声画。');
          return { title, project };
        };
        const receipt: DirectorStyleReactionReceipt = { shotId: shot.id, dialogueId: line.id, clipId: clip.id, sourceExitMs, segment,
          inheritedStyleId: rule.id, inheritedReactionMs: rule.reactionMs, exceptionDelayMs: action.exceptionDelayMs,
          ...(action.comparison && { comparison: action.comparison }) };
        const goal = `局部反应声风格盲比 · 已保存规则 ${rule.id} / 反应 ${rule.reactionMs} ms · ${segment.startMs}–${segment.endMs} ms`;
        return { receipt, goal, original: freeStartMs === clip.startMs ? { title: '自由 · 保留原声', project: base } : trial('自由 · 恢复原声时点', freeStartMs),
          inherited: trial('继承 · 已保存反应节拍：' + rule.name.slice(0, 90), inherited),
          exception: trial('破例 · 本次指定反应节拍', exception) };
      }

      function gazeTrial(action: DirectorStyleGazeReceipt) {
        const shot = base.shots.find(row => row.id === action.shotId);
        const rule = base.directorStyles?.find(row => row.id === action.inheritedStyleId);
        if (!shot || !rule || resolveDirectorStyle(base, rule.id) !== rule || rule.reactionMs !== action.inheritedReactionMs)
          throw Error('请选择有效镜头和已保存的导演反应规则。');
        // Legacy shots derive their framing from the live playback preference.
        // This blind set must not infer a static view or silently change it.
        if (!shot.camera) throw Error('请先在当前镜头明确保存机位模式，再试演局部目光；不会修改全局机位偏好。');
        const cueMs = frameTimeMs(action.cueFrame);
        const frames = [rule.reactionMs, action.exceptionDelayMs].map(delay => frameIndexForTimeMs(cueMs + delay));
        if (frames[0] === frames[1] || action.segment.endMs > shot.durationMs || cueMs < action.segment.startMs || cueMs >= action.segment.endMs ||
            frames.some(frame => frame < 1 || frameTimeMs(frame - 1) < action.segment.startMs || frameTimeMs(frame + action.holdFrames) >= action.segment.endMs))
          throw Error('两种目光节拍、保护帧及恢复帧必须完整落在所选戏段内，且落在不同帧。');
        const trial = (title: string, frame: number) => {
          if (styleSwitch?.keptChannel === 'gaze') return { title, project: base };
          const planned = planGazeFollow(base, shot.id, { layerId: action.layerId, targetLayerId: action.targetLayerId,
            originPartId: action.originPartId, headPartIds: action.headPartIds, eyePartIds: action.eyePartIds,
            headStartFrame: frame, endFrame: frame + action.holdFrames, leadFrames: 0, eyeTravel: action.eyeTravel,
            headTravel: action.headTravel, unavailable: 'release' });
          if (planned.unavailableFrames.length) throw Error('所选戏段存在不可定位的目光目标；保留原版或调整范围。');
          const changes = rehearsalChanges(base, planned.project, [shot.id]);
          if (!changes.length || changes.some(row => stableReceiptJson(row.path.slice(0, 5)) !== stableReceiptJson([
            { field: 'shots' }, { id: shot.id }, { field: 'layers' }, { id: action.layerId }, { field: 'shotMotion' }])))
            throw Error('无法仅调整所选角色的局部目光。');
          return { title, project: planned.project };
        };
        const receipt = action;
        const goal = '局部目光风格盲比 · 已保存规则 ' + rule.id + ' / ' + rule.reactionMs + ' ms';
        return { receipt, goal, original: { title: '自由 · 保留原表演', project: base },
          inherited: trial('继承 · 已保存反应节拍：' + rule.name.slice(0, 90), frames[0]!),
          exception: trial('破例 · 本次指定反应节拍', frames[1]!) };
      }

      if (action.kind === 'style-camera-start') {
        const shot = base.shots.find(row => row.id === action.shotId);
        const camera = shot?.camera;
        const key = camera?.keys.find(row => row.timeMs === action.timeMs);
        if (!shot || camera?.mode !== 'manual' || camera.overrides?.length || shot.sharedSceneLink ||
            !key || key.dialogueAnchorId) {
          return { ok: false, code: 'INVALID_REQUEST', message: '请选择无覆盖及对白锚定的现有手动机位关键帧；原镜、继承和破例的倍率须不同。' };
        }
        let freeZoom = key.zoom;
        if (action.replaceReviewId) {
          const prior = editor.directorReceipt;
          const choice = prior?.styleChoice;
          const expectedPath = [{ field: 'shots' }, { id: shot.id }, { field: 'camera' }, { field: 'keys' },
            { timeMs: key.timeMs }, { field: 'zoom' }];
          const owned = prior?.changes[0];
          const uses = (base.editorialSequences ?? []).flatMap(sequence => sequence.occurrences.filter(row => row.shotId === shot.id));
          if (!prior || prior.id !== action.replaceReviewId || choice?.mode !== 'style-camera' ||
              choice.shotId !== shot.id || choice.startMs !== key.timeMs || choice.endMs !== key.timeMs ||
              prior.changes.length !== 1 || !owned || stableReceiptJson(owned.path) !== stableReceiptJson(expectedPath) ||
              typeof owned.before !== 'number' || typeof owned.after !== 'number' ||
              uses.length > 1 || base.shotTakes?.some(set => set.shotId === shot.id)) {
            return { ok: false, code: 'INVALID_REQUEST', message: '旧风格只能切换确切的独立机位关键帧；私有或重复出镜保持不动。' };
          }
          const reversed = reverseDirectorReview(editor.current.project, prior, undefined, undefined, true);
          if (reversed.conflicts.length || reversed.keptConflicts.length || key.zoom !== owned.after) {
            return { ok: false, code: 'REVISION_CONFLICT', message: '该倍率已有后手修或旧风格依据已变化，保留手修，不切换。' };
          }
          freeZoom = choice.cameraSwitch?.freeZoom ?? owned.before;
          if (!Number.isFinite(freeZoom) || freeZoom < 0.01 || freeZoom > 20)
            throw Error('旧风格的原倍率证据不可用。');
          cameraSwitch = { previousReviewId: prior.id, freeZoom };
          replacedStyleOccurrence = choice.occurrence;
        }
        if (freeZoom === action.inheritedZoom || freeZoom === action.exceptionZoom)
          return { ok: false, code: 'INVALID_REQUEST', message: '原镜、继承和破例的倍率须不同。' };
        const saved = base.directorStyles?.find(row => row.id === action.inheritedStyleId);
        const authored = saved && resolveDirectorStyle(base, saved.id) === saved ? saved : undefined;
        if (action.inheritedStyleId && (!authored || authored.cameraZoom !== action.inheritedZoom)) {
          return { ok: false, code: 'INVALID_REQUEST', message: '已保存导演规则或原倍率已变化，请重新选定。' };
        }
        if (authored) styleGoal = `机位风格盲比 · 已保存规则 ${authored.id} / 倍率 ${authored.cameraZoom} · ${action.timeMs} ms`;
        const trial = (title: string, zoom: number) => {
          const project = editor.edit(base, { name: 'camera.edit', shotId: shot.id, edit: { kind: 'key.set', timeMs: key.timeMs, changes: { zoom } } });
          // Existing native planner can decline unsafe camera edits. Do not
          // turn a no-op or a change to dialogue, timing or another key into a blind reading.
          const changes = rehearsalChanges(base, project, [shot.id]);
          const candidate = project.shots.find(row => row.id === shot.id);
          const desired = { ...camera, keys: camera.keys.map(row => row === key ? { ...row, zoom } : row) };
          if ((!changes.length && zoom !== key.zoom) || changes.some(row => JSON.stringify(row.path.slice(0, 3)) !==
              JSON.stringify([{ field: 'shots' }, { id: shot.id }, { field: 'camera' }])) ||
              JSON.stringify(candidate?.camera) !== JSON.stringify(desired)) throw new Error('无法只改当前机位的一个倍率。');
          return { title, project };
        };
        draft = { trials: [freeZoom === key.zoom ? { title: '自由 · 保留原镜', project: base } : trial('自由 · 恢复原倍率', freeZoom), trial(authored ? `继承 · 已保存规则：${authored.name}`.slice(0, 120) : '继承 · 本次指定倍率', authored?.cameraZoom ?? action.inheritedZoom),
          trial('破例 · 本次指定倍率', action.exceptionZoom)], skipped: [] };
      } else if (action.kind === 'style-sound-start') {
        const row = soundTrial(action, action.replaceReviewId);
        styleReaction = row.receipt; styleGoal = row.goal;
        draft = { trials: [row.original, row.inherited, row.exception], skipped: [] };
      } else if (action.kind === 'style-gaze-start') {
        const { kind: _kind, expectedRevision: _revision, replaceReviewId: _review, privateOccurrence: _at, ...input } = action;
        void _kind; void _revision; void _review; void _at;
        const row = gazeTrial(input);
        styleGaze = row.receipt; styleGoal = row.goal;
        draft = { trials: [row.original, row.inherited, row.exception], skipped: [] };
      } else if (action.kind === 'style-scene-start') {
        const sound = soundTrial(action.sound), gaze = gazeTrial(action.gaze);
        styleReaction = sound.receipt; styleGaze = gaze.receipt;
        styleGoal = '同段声画风格盲比 · 已保存规则 ' + sound.receipt.inheritedStyleId;
        const both = (title: string, image: Project, audio: Project) => {
          const changes = [...rehearsalChanges(base, image, [action.shotId]), ...rehearsalChanges(base, audio, [action.shotId])];
          const combined = applyRehearsalChanges(base, changes, { requireSemanticBaseline: true });
          const exact = (rows: RehearsalChange[]) => rows.map(row => stableReceiptJson({ path: row.path, before: row.before, after: row.after })).sort();
          if (combined.conflicts.length || !combined.project || stableReceiptJson(exact(rehearsalChanges(base, combined.project, [action.shotId]))) !==
              stableReceiptJson(exact(changes))) throw Error('声画变量不能安全合并，请分别试演。');
          return { title, project: combined.project };
        };
        const remaining = styleSwitch?.keptChannel === 'sound' ? gaze : styleSwitch?.keptChannel === 'gaze' ? sound : undefined;
        draft = { trials: remaining ? [remaining.original, remaining.inherited, remaining.exception] : [
          { title: '自由 · 全不要，保留原表演', project: base },
          both('继承 · 目光与反应声', gaze.inherited.project, sound.inherited.project),
          both('破例 · 只改反应声节拍，保留继承目光', gaze.inherited.project, sound.exception.project),
          { title: '局部采用 · 只留继承目光', project: gaze.inherited.project },
          { title: '局部采用 · 只留继承反应声', project: sound.inherited.project },
          both('破例 · 只改目光节拍，保留继承反应声', gaze.exception.project, sound.inherited.project),
        ], skipped: [] };
      } else draft = planDirectorIntentTrials(base, action);
      const set: Set = { id: crypto.randomUUID(), goal: style ? styleGoal : '导演意图排练', base: original, revision: editor.current.revision,
        ...(privateStyle && { privateStyle }),
        shotIds: [action.shotId], scopeOptions: {}, candidates: new Map(), intent: {
          ...(style ? { mode: action.kind === 'style-sound-start' ? 'style-sound' as const : action.kind === 'style-gaze-start' ? 'style-gaze' as const : action.kind === 'style-scene-start' ? 'style-scene' as const : 'style-camera' as const } : {}),
          ...(action.kind === 'style-camera-start' && { styleCameraTimeMs: action.timeMs, styleRuleId: action.inheritedStyleId }),
          ...(cameraSwitch && { cameraSwitch, replacedStyleOccurrence }),
          ...(soundSwitch && { soundSwitch, replacedStyleOccurrence }),
          ...(styleSwitch && { styleSwitch, replacedStyleOccurrence }),
          ...(styleReaction && { styleReaction }), ...(styleGaze && { styleGaze }), revealed: false, viewed: new Map(), notes: new Map(), skipped: draft.skipped,
        } };
      const order = draft.trials.map(row => ({ row, random: crypto.randomUUID() })).sort((a, b) => a.random.localeCompare(b.random));
      const candidates = order.map(({ row }, index) => {
        const item = makeCandidate(set, row.title, ProjectSchema.parse(row.project), []);
        return { id: item.id, label: '盲看 ' + String(index + 1), version: item.version, changed: 0 };
      });
      sets.set(set.id, set);
      return result({ setId: set.id, revision: set.revision, candidates, blind: true, countUnavailable: draft.skipped.length,
        ...(styleSwitch?.keptChannel && { keptStyleChannel: styleSwitch.keptChannel }),
        ...((styleReaction || styleGaze) && { comparisonStatus: (styleReaction?.comparison || styleGaze?.comparison) ? 'requested-not-verified' : 'local-only' }) });
    }

    if (action.kind === 'casting-audition') {
      if (action.expectedRevision !== editor.current.revision) return { ok: false, code: 'REVISION_CONFLICT', message: '镜头已修改，请重新试镜。' };
      const { input } = action;
      const project = editor.current.project, shot = project.shots.find(row => row.id === input.shotId);
      const actorLayer = shot?.layers.find(row => row.id === input.actorLayerId);
      if (!shot || !actorLayer || actorLayer.source.kind !== 'character' || actorLayer.locked)
        throw new Error('请选择一个未锁定的角色图层。');
      const ordered = [...input.requiredBeats].sort((a, b) => a.startMs - b.startMs);
      if (ordered.some((beat, index) => beat.endMs > shot.durationMs || (ordered[index + 1]?.startMs ?? Infinity) < beat.endMs))
        throw new Error('试镜动作须在镜头内，且每个关键戏段不能重叠。');
      const context = auditionReferenceContext(project, shot, input);
      const set: Set = { id: crypto.randomUUID(), base: project, revision: editor.current.revision, goal: '同场试镜',
        shotIds: [shot.id], scopeOptions: {}, candidates: new Map(), castingOnly: true };
      const original = makeCandidate(set, 'A · 原场', project, []);
      const receipt = input.candidates.map((candidate, index) => {
        const actor = project.characters.find(row => row.id === candidate.characterId);
        try {
          if (!actor || actor.appearanceStatus === 'placeholder') throw new Error('这个角色尚无可试镜的正式外观。');
          if (candidate.try.some(trial => !input.requiredBeats.some(beat => beat.kind === trial.kind))) throw new Error('动作必须属于已选关键戏。');
          const neutral = actorLayer.source.kind === 'character' && actorLayer.source.characterId === candidate.characterId ? project
            : editor.edit(project, { name: 'c02.skin', operation: { kind: 'replace-character', shotId: shot.id,
              layerId: actorLayer.id, targetCharacterId: candidate.characterId, migrateDialogues: true } });
          let trial = neutral;
          const attempts = new Map<(typeof input.requiredBeats)[number]['kind'], { eventId?: string; why?: string }>();
          for (const beat of input.requiredBeats) {
            const attempt = candidate.try.find(row => row.kind === beat.kind);
            if (!attempt) continue;
            try {
              const before = new Set(trial.shots.find(row => row.id === shot.id)!.timelineEvents.map(row => row.id));
              const staged = editor.edit(trial, { name: 'action.edit', shotId: shot.id, layerId: actorLayer.id, edit: {
                kind: 'place', actionId: attempt.actionId, startMs: beat.startMs, endMs: beat.endMs,
              } });
              const event = staged.shots.find(row => row.id === shot.id)?.timelineEvents.find(row =>
                !before.has(row.id) && row.layerId === actorLayer.id && row.type === 'character-action' && row.actionId === attempt.actionId);
              if (!event) throw new Error('没有生成此戏段的独立动作。');
              trial = staged;
              attempts.set(beat.kind, { eventId: event.id });
            } catch (error) {
              attempts.set(beat.kind, { why: error instanceof Error ? error.message : '所选动作不能放入此角色图层。' });
            }
          }
          const outcome = trial.shots.find(row => row.id === shot.id)!;
          const excludeActor = (source: Project['shots'][number]) => ({ ...source,
            layers: source.layers.filter(layer => layer.id !== actorLayer.id),
            timelineEvents: source.timelineEvents.filter(event => event.layerId !== actorLayer.id),
            dialogues: source.dialogues.map(dialogue => dialogue.speakerLayerId === actorLayer.id
              ? { ...dialogue, characterId: undefined, voiceProfileId: undefined } : dialogue),
          });
          // Some substitutions touch related props/attachments. That would no
          // longer be a controlled same-scene comparison; keep the base intact.
          if (JSON.stringify(excludeActor(shot)) !== JSON.stringify(excludeActor(outcome)) ||
            JSON.stringify(project.assets) !== JSON.stringify(trial.assets) ||
            JSON.stringify(project.characters) !== JSON.stringify(trial.characters) ||
            JSON.stringify(project.shots.filter(row => row.id !== shot.id)) !== JSON.stringify(trial.shots.filter(row => row.id !== shot.id)))
            throw new Error('换角需要同时改动别的对象；保留原场，请选独立候选或先解开关联。');
          const evidence = assessCastingAudition(trial, neutral, outcome, input, candidate, attempts);
          // Observer starts from declared formal action ranges rather than an
          // isolated stripped scene; candidate playback includes the original sound.
          const row = makeCandidate(set, `${String.fromCharCode(66 + index)} · ${actor.name}`.slice(0, 120), trial, [original]);
          return { candidateId: row.id, characterId: actor.id, name: actor.name, styleNote: candidate.styleNote, evidence };
        } catch (error) {
          return { characterId: candidate.characterId, name: actor?.name, unavailable: error instanceof Error ? error.message : '未能在原场试镜。' };
        }
      });
      sets.set(set.id, set);
      return result({ setId: set.id, revision: set.revision, roleLayerId: actorLayer.id, stylePreference: input.stylePreference,
        context, audition: receipt, observationTimesMs: input.requiredBeats.map(beat => beat.contactMs), candidates: [...set.candidates.values()].map(candidate => ({ ...summary(candidate, project), castingOnly: true })),
        readOnly: true, artisticApproval: false, framePixelsVerified: false });
    }
    if (action.kind === 'combine-reference-phases') {
      if (action.expectedRevision !== editor.current.revision) return { ok: false, code: 'REVISION_CONFLICT', message: '工程已变更，请重新选择阶段。' };
      const shotIds = [...new Set(action.picks.map(pick => pick.target.shotId))];
      const set: Set = { id: crypto.randomUUID(), goal: '多段参考分阶段拼接', shotIds, base: editor.current.project,
        revision: editor.current.revision, scopeOptions: {}, candidates: new Map() };
      const checked = action.picks.map(pick => ({ pick, plan: spliceReferencePhase(set.base, pick) }));
      const limitations = checked.flatMap(({ pick, plan }) => 'reason' in plan && plan.reason
        ? [(pick.stage === 'heel' ? '抬跟：' : '收势：') + plan.reason] : []);
      const original = makeCandidate(set, 'A · 原版', set.base, []);
      const entries = checked.flatMap(({ pick, plan }, index) => {
        if (!('project' in plan) || !plan.project) return [];
        return [{ shotId: pick.target.shotId, event: plan.project.shots.find(shot => shot.id === pick.target.shotId)
          ?.timelineEvents.find(event => event.id === plan.eventId),
          candidate: makeCandidate(set, (pick.stage === 'heel' ? '抬跟' : '收势') + ' · 参考 ' + (index + 1), plan.project, []) }];
      });
      const variants = entries.map(entry => entry.candidate);
      // The ordinary combine is first-wins on conflicts; reference phases instead
      // keep A whenever more than one verified alternative claims the same channels.
      const overlaps = new Set(entries.filter(entry => entries.some(other => entry !== other && entry.shotId === other.shotId &&
        rehearsalEventsConflict(set.base, entry.shotId, entry.event, other.event))));
      const eligible = entries.filter(entry => !overlaps.has(entry)).map(entry => entry.candidate);
      sets.set(set.id, set);
      const merged = eligible.length ? executeDesktopRehearsal({ name: 'rehearsal', session, action: { kind: 'combine', setId: set.id,
        label: action.label, expectedRevision: set.revision, conflictPolicy: 'skip-conflicts',
        picks: eligible.map(candidate => ({ candidateId: candidate.id, paths: candidate.changes.map(change => change.path) })),
      } }, editor) : undefined;
      if (merged && !merged.ok) return merged;
      const combined = merged?.ok ? merged.data.candidate : overlaps.size
        ? summary(makeCandidate(set, action.label, set.base, []), set.base) : undefined;
      const skipped = merged?.ok ? merged.data.skippedConflicts : undefined;
      const conflicts = [...Array.from(overlaps).flatMap(entry => entry.candidate.changes.map(change => change.path)),
        ...(Array.isArray(skipped) ? skipped : [])];
      if (overlaps.size) limitations.push('重叠阶段保留原版；可单独预览额外候选。');
      if (Array.isArray(skipped) && skipped.length) limitations.push('组合时有冲突的修改未采用；可单独预览对应候选。');
      return result({ setId: set.id, revision: set.revision,
        candidates: [original, ...variants].map(candidate => summary(candidate, set.base)).concat(combined ? [combined as ReturnType<typeof summary>] : []),
        phases: checked.flatMap(({ plan }) => 'referencePhase' in plan ? [plan.referencePhase] : []),
        ...(conflicts.length ? { conflicts } : {}), limitations,
      });
    }
    if (action.kind === 'start') {
      if (action.expectedRevision !== editor.current.revision) return { ok: false, code: 'REVISION_CONFLICT', message: 'Read the current Project revision.' };
      if (new Set(action.shotIds).size !== action.shotIds.length || action.shotIds.some(id => !editor.current.project.shots.some(shot => shot.id === id))) {
        return { ok: false, code: 'INVALID_REQUEST', message: 'Declare existing unique Shots.' };
      }
      const comicArtwork = (op: Variant['operations'][number]) => op.name === 'shot.artwork-return' && !!op.input.comicChoice;
      const comicCue = action.variants.some(variant => variant.operations.some(op => op.name === 'shot.comic-cue' || comicArtwork(op)));
      if (comicCue && (action.shotIds.length !== 1 || action.variants.some(variant =>
          variant.operations.length !== 1 || !variant.operations[0] ||
          variant.operations[0].name !== 'shot.comic-cue' && !comicArtwork(variant.operations[0]) ||
          !('shotId' in variant.operations[0]) || variant.operations[0].shotId !== action.shotIds[0])))
        return { ok: false, code: 'INVALID_REQUEST', message: '同组喜剧节拍只比较同一镜头的独立完整演法。' };
      const trialOps = action.variants.flatMap(variant => variant.operations.flatMap(op =>
        op.name === 'shot.comic-cue' && op.input.soundTrial ? [op.input.soundTrial] : []));
      if (trialOps.length) {
        const identity = (row: typeof trialOps[number]) =>
          JSON.stringify([row.cueId, row.clipId, row.takeId, row.sequenceId, row.occurrenceId]);
        if (action.variants.length !== 3 || trialOps.length !== 3 ||
            new globalThis.Set(trialOps.map(row => row.mode)).size !== 3 ||
            trialOps.some(row => identity(row) !== identity(trialOps[0]!)))
          return { ok: false, code: 'INVALID_REQUEST', message: '同组响点试听必须是同一授权音效的提前、正拍、静音三个独立选择。' };
      }
      const ensembleOps = action.variants.flatMap(variant => variant.operations.flatMap(op =>
        op.name === 'shot.comic-cue' && op.input.listenerEnsemble ? [op.input.listenerEnsemble] : []));
      if (ensembleOps.length) {
        // Every alternative in one group belongs to the same explicit beat,
        // actors and channels. Timing is the only independent comparison axis
        // here; a changed selection requires a separate native rehearsal.
        const identity = ({ members, ...beat }: ComicListenerEnsemble) => stableReceiptJson({
          ...beat, members: members.map(member => {
            if (member.channel === 'none') return member;
            const { offsetFrames: ignored, ...selection } = member; void ignored; return selection;
          }).sort((a, b) => a.listenerLayerId.localeCompare(b.listenerLayerId)),
        });
        if (ensembleOps.length !== action.variants.length || ensembleOps.length > 2 ||
            new globalThis.Set(ensembleOps.map(row => stableReceiptJson({ ...row,
              members: [...row.members].sort((a, b) => a.listenerLayerId.localeCompare(b.listenerLayerId)),
            }))).size !== ensembleOps.length ||
            ensembleOps.some(row => identity(row) !== identity(ensembleOps[0]!)))
          return { ok: false, code: 'INVALID_REQUEST', message: '多人节拍同组须对应同一明确触发、对象、知情及通道。' };
      }
      const listenerOps = action.variants.flatMap(variant => variant.operations.flatMap(op => {
        if (op.name !== 'shot.comic-cue') return [];
        const gaze = op.input.listenerGaze, reaction = op.input.listenerReaction, expression = op.input.listenerExpression;
        if (gaze) { const { mode, ...selection } = gaze; return [{ mode, authorization: {
          channel: 'gaze' as const, shotId: op.shotId, selection,
        } } as ComicListenerTrialReceipt]; }
        if (expression) { const { mode, ...selection } = expression; return [{ mode, authorization: {
          channel: 'expression' as const, shotId: op.shotId, selection,
        } } as ComicListenerTrialReceipt]; }
        if (reaction) { const { mode, ...selection } = reaction; return [{ mode, authorization: {
          channel: 'reaction' as const, shotId: op.shotId, selection,
        } } as ComicListenerTrialReceipt]; }
        return [];
      }));
      const listenerAuthorization = listenerOps[0]?.authorization;
      // Existing independent reaction proposals can still prepare a single
      // alternative. Only a multi-variant comparison needs a matching pair.
      const independentReaction = listenerAuthorization?.channel === 'reaction' &&
        action.variants.length === 1 && listenerOps.length === 1;
      if (listenerAuthorization && !independentReaction && (!listenerAuthorization.selection.knowledge ||
          action.variants.length !== 2 || listenerOps.length !== 2 ||
          listenerOps[0]!.mode === listenerOps[1]!.mode ||
          stableReceiptJson(listenerAuthorization) !== stableReceiptJson(listenerOps[1]!.authorization)))
        return { ok: false, code: 'INVALID_REQUEST', message: '同组听者试演须对应同一知情标记、明确触发、对象及独立通道的两个不同选择。' };
      const scopeOptions: RehearsalScopeOptions = {
        allowSharedDefinitions: action.allowSharedDefinitions === true,
        allowSharedScenes: action.allowSharedScenes === true,
      };
      const set: Set = { id: crypto.randomUUID(), goal: action.goal, shotIds: action.shotIds, base: editor.current.project,
        revision: editor.current.revision, scopeOptions, candidates: new Map(), ...(comicCue && { liveComicCue: true as const }), ...(listenerAuthorization && { comicListenerTrial: listenerAuthorization }), ...(ensembleOps.length && { listenerEnsembleTrial: true as const }), ...(ensembleOps[0]?.scope.privateOccurrence && { comicOccurrenceScope: ensembleOps[0].scope }), ...(trialOps.length && { soundTrial: true as const }) };
      const limitations: string[] = [];
      const hasLocalSteps = comicCue || action.variants.some(variant => variant.operations.some(op => op.name === 'foot-contact.rehearse' || op.name === 'shot.artwork-return'));
      const handOperation = action.variants.flatMap(row => row.operations).find(op => op.name === 'character.part.instance.edit' &&
        op.edit.kind === 'attachment-key' && op.edit.mode === 'source' && op.edit.assemblyRepair);
      if (handOperation) {
        if (handOperation.name !== 'character.part.instance.edit' || handOperation.edit.kind !== 'attachment-key' ||
            handOperation.edit.mode !== 'source' || !handOperation.edit.assemblyRepair || action.variants.length !== 1 ||
            action.variants[0]?.operations.length !== 1 || action.shotIds.length !== 1 ||
            action.shotIds[0] !== handOperation.shotId || handOperation.edit.assemblyRepair.proof.expectedRevision !== action.expectedRevision)
          throw Error('场记回填必须独立试演一个确切换件。');
        set.assemblyHandRepair = handOperation.edit.assemblyRepair;
      }
      const candidates = [];
      if (hasLocalSteps) {
        const original = makeCandidate(set, 'A · 原版', set.base, []);
        if (listenerAuthorization) original.comicListenerTrial = { authorization: listenerAuthorization, mode: 'original' };
        candidates.push(summary(original, set.base));
      }
      for (const [index, variant] of action.variants.entries()) {
        try {
          const candidate = build(set, variant);
          if (listenerAuthorization) candidate.comicListenerTrial = listenerOps[index];
          if (ensembleOps.length) candidate.comicListenerEnsemble = ensembleOps[index];
          candidates.push(summary(candidate, set.base));
        } catch (error) {
          const step = variant.operations.length === 1 ? variant.operations[0] : undefined;
          if (!(error instanceof FootContactRehearsalLimit) || step?.name !== 'foot-contact.rehearse') throw error;
          // A candidate that cannot be solved does not discard siblings. Keep a
          // bounded, explicitly labelled alternative inside this read-only set.
          const alternatives = [
            ...(step.delayFrames > 1 ? [{ ...step, delayFrames: Math.floor(step.delayFrames / 2) }] : []),
            { ...step, delayFrames: step.delayFrames > 0 ? 1 : 0, heelLiftDeg: step.heelLiftDeg / 2 },
          ];
          let replacement = false;
          for (const alternative of alternatives) {
            try {
              const label = (variant.label.slice(0, 77) + ` · 改为 ${alternative.heelLiftDeg}°／晚 ${alternative.delayFrames} 帧`).slice(0, 120);
              candidates.push(summary(build(set, { label, operations: [alternative] }), set.base));
              limitations.push(variant.label + '不可达，已另列减量候选。');
              replacement = true;
              break;
            } catch (alternativeError) {
              if (!(alternativeError instanceof FootContactRehearsalLimit)) throw alternativeError;
            }
          }
          if (!replacement) limitations.push(variant.label + '不可达，未找到可用减量候选。');
        }
      }
      if (comicCue) {
        set.comicLiveArtwork = comicLiveArtworkGuards(set, action.variants, candidates);
        if (totalUse() + use(set) > CHANGE_BUDGET)
          throw Error('排练容量不足以保留换梗现场所需画稿校验；请先释放不用的候选。');
        set.comicChoiceHistory = comicHistory(set, action.variants, candidates);
        if (totalUse() + use(set) > CHANGE_BUDGET) set.comicChoiceHistory = undefined;
        if (!set.comicChoiceHistory && action.variants.some(variant => variant.operations.some(comicArtwork))) {
          set.comicChoiceHistoryUnavailable = true;
          limitations.push('本组未取得完整换梗对照的留存证明；仍可独立试演与采纳各合法候选。');
        }
      }
      sets.set(set.id, set);
      return result({ setId: set.id, revision: set.revision, candidates,
        ...(set.comicListenerTrial && { comicListenerTrial: set.comicListenerTrial }),
        ...(limitations.length ? { limitations } : {}),
        ...(scopeOptions.allowSharedDefinitions || scopeOptions.allowSharedScenes ? { scopeOptions } : {}) });
    }

    if (action.kind === 'sequence-prepare-new') {
      const prior = editor.retainedSequence;
      if (!prior || prior.projectId !== session.projectId || prior.plan.planId !== action.setId ||
          prior.receiptId !== action.expectedReceiptId || action.planId === action.setId || sets.has(action.planId))
        return { ok: false, code: 'INVALID_REQUEST', message: '请核对原留存回执并为重排指定未登记的新计划 ID。' };
      if (editor.current.revision !== action.expectedRevision)
        return { ok: false, code: 'REVISION_CONFLICT', message: '正式工程已改动，请重新准备。' };
      if (prior.paused) return { ok: false, code: 'INVALID_REQUEST', message: '暂停计划没有失败步骤；请直接续排。' };
      if (prior.mixedCheckpoint && mixedCheckpointDigest(prior.plan, prior.mixedCheckpoint.steps, prior.mixedRetryRequiresNewPlan, prior.mixedConflict, prior.mixedCheckpoint.admittedKeys) !== prior.mixedCheckpoint.contentDigest)
        return { ok: false, code: 'REVISION_CONFLICT', message: '原混合排练步骤内容已变；请手动准备新排练。' };
      if (prior.checkpoint && sequenceCheckpointContentDigest(prior.plan, prior.completed, prior.checkpoint.changes.map(change =>
        ({ ...change, before: change.before, after: change.after }))) !== prior.checkpoint.contentDigest)
        return { ok: false, code: 'REVISION_CONFLICT', message: '原排练步骤内容已变；请手动准备新排练。' };
      const failedIndex = prior.failure.step - 1;
      const failed = prior.plan.variant.operations[failedIndex];
      if (!failed || (!prior.plan.steps && prior.failure.step !== prior.completed + 1) || prior.failure.operation !== failed.name ||
          !('shotId' in failed) || !('shotId' in action.replacement) || action.replacement.shotId !== failed.shotId)
        return { ok: false, code: 'INVALID_REQUEST', message: '只可替换留存中失败的原生步骤，替换项必须仍在同一镜头。' };
      const operations = [...prior.plan.variant.operations];
      operations[failedIndex] = action.replacement;
      const plan: RetainedRehearsalSequence['plan'] = { kind: 'start-sequence', planId: action.planId,
        expectedRevision: action.expectedRevision, expectedBaseline: bytesToHex(sha256(JSON.stringify(editor.current.project))),
        goal: prior.plan.goal, shotIds: prior.plan.shotIds, ...(prior.plan.steps && { steps: prior.plan.steps }), variant: { label: prior.plan.variant.label, operations } };
      const invalid = sequenceDeclarationError(editor.current.project, plan);
      if (invalid) return { ok: false, code: 'INVALID_REQUEST', message: invalid };
      return result({ status: 'sequence-prepared-new', revision: action.expectedRevision, sourceReceiptId: prior.receiptId,
        replacedStep: prior.failure.step, startsFromStep: 1, started: false, command: { name: 'rehearsal', session, action: plan } });
    }

    if (action.kind === 'sequence-continue') {
      const before = editor.retainedSequence;
      if (!before || before.projectId !== session.projectId || before.plan.planId !== action.setId ||
          before.receiptId !== action.expectedReceiptId || action.planId === action.setId)
        return { ok: false, code: 'INVALID_REQUEST', message: '请核对原留存回执并为续排指定新计划 ID。' };
      if (before.mixedRetryRequiresNewPlan || before.mixedConflict)
        return { ok: false, code: 'REVISION_CONFLICT', message: '原续排存在同键手修冲突。先保留手修或明确准备新计划，不能直接继续旧步骤。' };
      if (before.paused && action.replacement) return { ok: false, code: 'INVALID_REQUEST', message: '暂停计划没有失败步骤；请直接续排。' };
      if (before.mixedCheckpoint) {
        if (mixedCheckpointDigest(before.plan, before.mixedCheckpoint.steps, before.mixedRetryRequiresNewPlan, before.mixedConflict, before.mixedCheckpoint.admittedKeys) !== before.mixedCheckpoint.contentDigest)
          return { ok: false, code: 'REVISION_CONFLICT', message: '留存混合步骤或计划内容已变。' };
        const operations = [...before.plan.variant.operations];
        const graph = before.plan.steps;
        const failedIndex = before.failure.step - 1;
        if (action.replacement) {
          const failed = operations[failedIndex];
          if (!failed || !('shotId' in failed) || !('shotId' in action.replacement) || failed.shotId !== action.replacement.shotId)
            return { ok: false, code: 'INVALID_REQUEST', message: '替换项须仍在失败步骤的原镜头。' };
          operations[failedIndex] = action.replacement;
        }
        if (!operations.every(graph ? isMixedSequenceStep : isMixedDirectKey))
          return { ok: false, code: 'UNAVAILABLE', message: '本次混合续排仅支持独立原生关键帧写入；需显式重新排练其他编辑。' };
        // A never-executed operation has no before/after success proof.
        // Compare at the official base, BEFORE any temporary prefix is
        // replayed. A missing original target can only be replaced explicitly
        // with an existing empty target, never overwrite a new hand key.
        const retainedSteps = new Map(before.mixedCheckpoint.steps.map((entry, index) => [entry.stepIndex ?? index, entry]));
        for (let index = graph ? 0 : before.completed; index < operations.length; index++) {
          const operation = operations[index]!;
          const current = mixedTargetKeys(editor.current.project, operation);
          const original = before.mixedCheckpoint.admittedKeys?.[index];
          if (index === failedIndex && action.replacement &&
              stableReceiptJson(operation) !== stableReceiptJson(before.plan.variant.operations[index])) {
            if (current?.length === 0) continue;
            // The corrected key may explicitly consume a private prop that
            // does not exist in the official baseline yet. Its declared
            // producer's own admission check guards the reserved identity.
            const input = graph?.[index]?.input;
            const producerIndex = graph?.findIndex(row => row.id === input?.producerStepId) ?? -1;
            const producer = operations[producerIndex];
            if (current === undefined && operation.name === 'layer.keyframe' &&
                input?.property === 'propLayerId' && producerIndex >= 0 && producerIndex < index &&
                producer?.name === 'layer.place' && producer.shotId === operation.shotId &&
                producer.layerId === operation.layerId &&
                mixedTargetKeys(editor.current.project, producer)?.length === 0) continue;
          } else if (current && original && stableReceiptJson(current) === stableReceiptJson(original)) continue;
          else if (index === failedIndex && action.replacement && current?.length === 0 && original == null) continue;
          else if (graph && !retainedSteps.has(index) && original == null && (current === undefined || current.length === 0)) continue;
          if (graph && retainedSteps.has(index)) return result({ status: 'sequence-suffix-conflict', revision: editor.current.revision,
            step: index + 1, operation: operation.name, before: original ?? null, current: current ?? null,
            proposed: retainedSteps.get(index)!.afterKeys, message: '已试算步骤的正式目标关键帧已手修；请比较两版。' });
          return result({ status: 'sequence-suffix-conflict', revision: editor.current.revision,
            step: index + 1, operation: operation.name, before: original ?? null, current: current ?? null,
            message: '未试算步骤的原目标关键帧未知或已手修；请明确准备新计划，未写入。' });
        }
        return executeDesktopRehearsal({ name: 'rehearsal', session, action: {
          kind: 'start-sequence', planId: action.planId, expectedRevision: action.expectedRevision,
          goal: before.plan.goal, shotIds: before.plan.shotIds, ...(graph && { steps: graph }), variant: { label: before.plan.variant.label, operations },
        } }, { ...editor, stagedMixed: before.mixedCheckpoint, stagedMixedReceipt: before.receiptId });
      }
      if (!before.checkpoint)
        return { ok: false, code: 'UNAVAILABLE', message: '此留存可读，但没有已验证的成功前缀；请显式重排。' };
      const operations = [...before.plan.variant.operations];
      if (action.replacement) operations[before.completed] = action.replacement;
      return executeDesktopRehearsal({ name: 'rehearsal', session, action: {
        kind: 'start-sequence', planId: action.planId, expectedRevision: action.expectedRevision,
        goal: before.plan.goal, shotIds: before.plan.shotIds, variant: { label: before.plan.variant.label, operations },
      } }, { ...editor, stagedPrefix: { proof: before.checkpoint, completed: before.completed, receiptId: before.receiptId, priorPlan: before.plan } });
    }

    if (action.kind === 'start-sequence') {
      if (editor.current.revision !== action.expectedRevision)
        return { ok: false, code: 'REVISION_CONFLICT', message: '正式工程已改动，请重新读取后排练。' };
      const signature = bytesToHex(sha256(JSON.stringify(editor.stagedPrefix ? [action, editor.stagedPrefix.receiptId] : editor.stagedMixed ? [action, editor.stagedMixedReceipt] : action)));
      const existing = sets.get(action.planId);
      if (existing) return existing.sequence?.signature === signature ? result(sequenceProgress(existing)) :
        { ok: false, code: 'INVALID_REQUEST', message: '这个编号已登记不同的排练计划。' };
      if (!editor.readLive) return { ok: false, code: 'UNAVAILABLE', message: '无法核对后台排练的工程身份。' };
      const { shotIds, variant, goal, expectedRevision: revision, planId } = action;
      const invalid = sequenceDeclarationError(editor.current.project, action);
      if (invalid) return { ok: false, code: 'INVALID_REQUEST', message: invalid };
      const graph = action.steps;
      if (variant.operations.some(operation => operation.name === 'layer.place')) {
        if (!graph)
          return { ok: false, code: 'INVALID_REQUEST', message: '新道具产物须声明原生依赖步骤。' };
        if (!editor.unavailableSequenceImages)
          return { ok: false, code: 'UNAVAILABLE', message: '新道具产物须通过正式图片内容核验。' };
      }
      if (graph && !variant.operations.every(isMixedSequenceStep))
        return { ok: false, code: 'UNAVAILABLE', message: '依赖续排目前仅支持可独立证明的原生关键帧。' };
      const base = editor.current.project;
      const baseline = bytesToHex(sha256(JSON.stringify(base)));
      if (action.expectedBaseline && action.expectedBaseline !== baseline)
        return { ok: false, code: 'REVISION_CONFLICT', message: '留存计划的工程基准已改变；对照后显式重新排练，不回放旧计划。' };
      let draft = base;
      // Prefix reuse currently proves only native root upserts, never a move.
      // Keep both halves of direct moves as the live sequence progresses.
      let moves: AttributedChange[] = [];
      const prefix = editor.stagedPrefix;
      const mixed = editor.stagedMixed;
      // Keep legacy pure-image continuation unchanged. New mixed proofs are
      // captured only for a declared all-direct-key plan with a character step.
      const journalEnabled = !prefix && variant.operations.every(graph ? isMixedSequenceStep : isMixedDirectKey) &&
        (Boolean(graph) || variant.operations.some(operation => operation.name !== 'layer.keyframe'));
      let journal: NonNullable<RetainedRehearsalSequence['mixedCheckpoint']>['steps'] | undefined = journalEnabled ? [] : undefined;
      const admittedKeys = journalEnabled ? variant.operations.map(operation => mixedTargetKeys(base, operation) ?? null) : undefined;
      let journalBytes = admittedKeys ? new TextEncoder().encode(JSON.stringify(admittedKeys)).byteLength : 0;
      if (journalBytes > 128 * 1024) { journal = undefined; journalBytes = 0; }
      if ((mixed || graph) && !journal) return { ok: false, code: 'UNAVAILABLE', message: '混合续排基准超出留存预算；请显式分段重排。' };
      if (prefix) {
        // Durable JSON omits missing values; native changes explicitly carry
        // them to distinguish a new keyed value from a deletion.
        const changes: RehearsalChange[] = prefix.proof.changes.map(change =>
          ({ ...change, before: change.before, after: change.after }));
        if (sequenceCheckpointContentDigest(prefix.priorPlan, prefix.completed, changes) !== prefix.proof.contentDigest)
          return { ok: false, code: 'REVISION_CONFLICT', message: '留存前缀或原排练步骤内容已变；请显式重排。' };
        const merged = applyRehearsalChanges(base, changes, { requireSemanticBaseline: true });
        if (merged.conflicts.length) {
          const byPath = new Map(changes.map(change => [pathKey(change.path), change]));
          const paths = merged.conflicts.slice(0, 24);
          let budget = 8192;
          const comparisons = paths.flatMap(path => {
            const change = byPath.get(pathKey(path));
            if (!change) return [];
            const current = readRehearsalValue(base, path).value;
            const row = { path, before: change.before, current, proposed: change.after };
            const size = JSON.stringify(row).length * 4;
            if (size > budget) return [];
            budget -= size;
            return [row];
          });
          return result({ status: 'sequence-prefix-conflict', revision, paths, comparisons,
            omittedPaths: Math.max(0, merged.conflicts.length - paths.length) });
        }
        const check = sequencePrefixProof(base, prefix.priorPlan, prefix.completed, changes);
        if (!check || check.seal !== prefix.proof.seal ||
            stableReceiptJson(check.assets) !== stableReceiptJson(prefix.proof.assets))
          return result({ status: 'sequence-prefix-dependency-changed', revision, candidate: undefined });
        draft = ProjectSchema.parse(merged.project);
      }
      const inputCost = JSON.stringify(action).length * 2 + 512;
      const mixedCost = mixed ? JSON.stringify(mixed).length * 2 : 0;
      const initialCost = inputCost + mixedCost + (prefix ? JSON.stringify(prefix.proof.changes).length * 2 : 0);
      const sequence: SequencePlan = { signature, status: 'running', total: variant.operations.length, completed: prefix?.completed ?? 0,
        cost: initialCost, inputCost, reusedPrefix: prefix?.completed, ...((mixed || graph) && { mixed: true, reusedSteps: 0, recalculatedSteps: 0 }),
        ...(graph && { stepStates: graph.map(step => ({ id: step.id, status: 'pending' })) }) };
      const set: Set = { id: planId, goal, base, revision, shotIds, scopeOptions: {}, sequence, candidates: new Map() };
      if (totalUse() + use(set) > CHANGE_BUDGET)
        // Exact existing-ID/collision checks ran above; this synchronous
        // failure occurs before sets.set or any scheduled native step.
        return { ok: false, code: 'UNAVAILABLE', message: '排练容量不足，请先释放不需要的排练组。',
          sequenceAdmission: { planId, status: 'not-admitted' } };
      const unavailableImages = new globalThis.Set(editor.unavailableSequenceImages);
      const savedSteps = new Map(mixed?.steps.map((entry, index) => [entry.stepIndex ?? index, entry]));
      const recalculated = new globalThis.Set<string>();
      let firstGraphFailure: SequencePlan['failure'];
      let cursor = sequence.completed;
      // Only the isolated candidate may continue while the director edits.
      // The normal combine/confirm path still checks the latest scene and revision.
      sequence.liveReview = action.liveReview;
      sequence.runner = { session, readLive: editor.readLive, advance: () => {
        const end = Math.min(cursor + SEQUENCE_STEPS_PER_TURN, sequence.total);
        let phase: 'edit' | 'checkpoint' | 'finalize' = 'edit';
        try {
          while (cursor < end) {
            const index = cursor++;
            let operation = variant.operations[index]!;
            const node = graph?.[index];
            const dependencies = node ? graph!.slice(0, index).filter((other, priorIndex) => {
              const earlier = variant.operations[priorIndex]!;
              return node.dependsOn.includes(other.id) ||
                ('layerId' in earlier && 'layerId' in operation && 'shotId' in earlier && 'shotId' in operation &&
                  earlier.shotId === operation.shotId && earlier.layerId === operation.layerId);
            }) : [];
            if (node && dependencies.some(dep => sequence.stepStates!.find(row => row.id === dep.id)?.status !== 'ready')) {
              sequence.stepStates![index]!.status = 'blocked';
              continue;
            }
            const oldStep = savedSteps.get(index);
            try {
              let updated: Project | undefined;
              let consumed: NonNullable<SequencePlan['stepStates']>[number]['consumed'];
              let consumedValue: number | string | undefined;
              if (node && operation.name==='layer.edit' && !['controllerLayerId', 'propLayerId'].includes(node.input?.property ?? ''))
                throw new Error('位置消费必须引用明确上游原生对象输出。');
              if (node && operation.name==='layer.controller.create-and-bind' && node.outputProperty!=='controllerLayerId')
                throw new Error('必须声明实际创建控制层的输出槽。');
              if (node && operation.name === 'layer.place' && node.outputProperty !== 'propLayerId')
                throw new Error('必须声明实际创建道具的输出槽。');
              if (node?.input) {
                const input = node.input;
                const producerIndex = graph!.findIndex(row => row.id === input.producerStepId);
                const produced = sequence.stepStates![producerIndex]?.output;
                const producerOperation=variant.operations[producerIndex]!;
                const actual = sequenceKeyOutput(draft, producerOperation, input.property);
                const propKey = operation.name === 'layer.keyframe' && operation.edit.kind === 'upsert' &&
                  Object.keys(operation.edit.values).every(key => ['transform.offsetX', 'transform.offsetY'].includes(key));
                const propPosition = operation.name === 'layer.edit' && operation.edit.kind === 'transform' &&
                  operation.edit.scope === 'base' && operation.edit.mode === 'absolute' &&
                  Object.keys(operation.edit.transform).every(key => ['x', 'y'].includes(key));
                if (typeof actual?.value === 'string' && input.property === 'propLayerId' &&
                    produced?.version === actual.version && (propKey || propPosition) && 'layerId' in operation && 'shotId' in operation &&
                    operation.layerId === actual.value && producerOperation.name === 'layer.place' &&
                    producerOperation.shotId === operation.shotId) {
                  consumed = { producerStepId: input.producerStepId, property: input.property, version: actual.version };
                  consumedValue = actual.value;
                } else if (typeof actual?.value === 'string' && input.property === 'controllerLayerId' &&
                    produced?.version === actual.version && operation.name === 'layer.edit' &&
                    operation.edit.kind === 'transform' && operation.layerId === actual.value &&
                    'shotId' in producerOperation && producerOperation.shotId === operation.shotId) {
                  // The exact native ID is verified against the graph producer,
                  // not inferred from a matching name or position.
                  consumed = {producerStepId:input.producerStepId,property:input.property,version:actual.version};
                  consumedValue = actual.value;
                } else {
                if (!produced || !actual || actual.version !== produced.version || typeof actual.value !== 'number' ||
                    !isMixedDirectKey(operation) || !('values' in operation.edit) ||
                    !Object.hasOwn(operation.edit.values, input.property))
                  throw new Error('上游原生关键帧输出缺失或已改变，请核对明确输入。');
                operation = DesktopRehearsalOperationSchema.parse({ ...operation,
                  edit: { ...operation.edit, values: { ...operation.edit.values, [input.property]: actual.value } } });
                consumed = { producerStepId: input.producerStepId, property: input.property, version: actual.version };
                consumedValue = actual.value;
                }
              }
              const layerTarget = 'shotId' in operation && 'layerId' in operation
                ? { shotId: operation.shotId, layerId: operation.layerId } : undefined;
              if (node && layerTarget && operation.name !== 'layer.place' &&
                  variant.operations.slice(0, index).some(prior => prior.name === 'layer.place' &&
                    prior.shotId === layerTarget.shotId && prior.layerId === layerTarget.layerId) &&
                  consumed?.property !== 'propLayerId')
                throw new Error('新道具的消费者必须明确引用该原生输出。');
              if (node && unavailableImages.size && mixedStepScope(draft, operation)?.assets.some(asset => unavailableImages.has(asset.id)))
                throw new Error('该步骤依赖的正式图片未通过内容核验；请补齐素材。');
              if (oldStep) {
                const current = mixedStepScope(draft, operation);
                if (!current) throw new Error('该原生关键帧依赖已失效，请重新定位目标。');
                const keyHash = stableReceiptJson(current.keys);
                // Graph continuation has independently checked every original base key
                // before replay. A recalculated predecessor may legitimately change
                // this private key; only that graph branch is recalculated.
                if (keyHash !== stableReceiptJson(oldStep.beforeKeys) && !node) {
                  sequence.mixedConflict = { step: index + 1, operation: operation.name,
                    before: oldStep.beforeKeys, current: current.keys, proposed: oldStep.afterKeys };
                  throw new Error('同一目标帧已有并行手修，未覆盖；请比较两版。');
                }
                if (keyHash === stableReceiptJson(oldStep.beforeKeys) && current.seal === oldStep.seal && !dependencies.some(dep => recalculated.has(dep.id))) {
                  const changes = oldStep.changes.map(change => ({ ...change, before: change.before, after: change.after }));
                  const merged = applyRehearsalChanges(draft, changes, { requireSemanticBaseline: true });
                  if (!merged.conflicts.length) {
                    const candidate = ProjectSchema.parse(merged.project);
                    if (stableReceiptJson(mixedStepScope(candidate, operation)?.keys) === stableReceiptJson(oldStep.afterKeys)) {
                      updated = candidate;
                      sequence.reusedSteps = (sequence.reusedSteps ?? 0) + 1;
                    }
                  }
                }
                if (!updated && !graph) sequence.recalculatedSteps = (sequence.recalculatedSteps ?? 0) + 1;
              }
              if (!updated && node) {
                recalculated.add(node.id);
                sequence.recalculatedSteps = (sequence.recalculatedSteps ?? 0) + 1;
              }
              updated ??= editor.edit(draft, operation);
              if (consumed?.property === 'propLayerId') {
                const consumerShotId = 'shotId' in operation ? operation.shotId : undefined;
                const layer = consumerShotId !== undefined && updated.shots.find(row => row.id === consumerShotId)?.layers
                  .find(row => row.id === consumedValue && row.source.kind === 'asset');
                if (!layer || (operation.name === 'layer.keyframe' && operation.edit.kind === 'upsert'
                  ? Object.entries(operation.edit.values).some(([property, value]) =>
                    sequenceKeyOutput(updated!, operation, property)?.value !== value)
                  : operation.name !== 'layer.edit' || operation.edit.kind !== 'transform' ||
                    Object.entries(operation.edit.transform).some(([key, value]) =>
                      (key !== 'x' && key !== 'y') || layer[key] !== value)))
                  throw new Error('道具消费者的实际原生键或位置与请求不同。');
              }
              const controllerShotId = operation.name === 'layer.edit' && operation.edit.kind === 'transform' ? operation.shotId : undefined;
              const verifiedController = typeof consumedValue === 'string' && controllerShotId !== undefined
                ? updated.shots.find(row => row.id === controllerShotId)?.layers.find(row =>
                  row.id === consumedValue && row.source.kind === 'control') : undefined;
              if (consumed && consumed.property !== 'propLayerId' && (typeof consumedValue === 'string'
                  ? !verifiedController || operation.name !== 'layer.edit' || operation.edit.kind !== 'transform' ||
                    Object.entries(operation.edit.transform).some(([key,value]) =>
                      (key !== 'x' && key !== 'y') || verifiedController[key] !== value)
                  : sequenceKeyOutput(updated, operation, consumed.property)?.value !== consumedValue))
                throw new Error('消费者实际原生键值与上游不同（转换、约束或无键），请核对键入范围。');
              const output = node?.outputProperty ? sequenceKeyOutput(updated, operation, node.outputProperty) : undefined;
              if (node?.outputProperty && !output) throw new Error('步骤未产生指定的原生产物。');
              if (journal) {
                let entry: ReturnType<typeof mixedStepProof>;
                try { entry = mixedStepProof(draft, updated, operation); } catch { /* an unprovable operation may still be rehearsed normally */ }
                if (entry && node) entry = { ...entry, stepIndex: index, ...(output && { output }), ...(consumed && { consumed }) };
                const cost = entry ? new TextEncoder().encode(JSON.stringify(entry)).byteLength : 0;
                if (node && !entry) throw new Error('该步骤的原生依赖无法核验；请补齐素材或明确重排。');
                if (!entry || journalBytes + cost > 128 * 1024) { journal = undefined; journalBytes = 0; }
                else { journal.push(entry); journalBytes += cost; }
              }
              if ((mixed || graph) && !journal) throw new Error('该混合步骤不能安全验证；请显式重排。');
              moves = advanceDirectRootMoves(draft, updated, operation, moves);
              draft = updated;
              sequence.completed++;
              if (node) {
                sequence.stepStates![index]!.status = 'ready';
                if (output) sequence.stepStates![index]!.output = output;
                if (consumed) sequence.stepStates![index]!.consumed = consumed;
              }
            } catch (error) {
              if (!node || !journal || sequence.mixedConflict) throw error;
              sequence.stepStates![index]!.status = 'failed';
              firstGraphFailure ??= { step: index + 1, operation: operation.name,
                message: (error instanceof Error ? error.message : '排练未能完成。').slice(0, 240) };
            }
          }
          phase = 'checkpoint';
          const direct = rehearsalChanges(base, draft, shotIds);
          if (moves.length) moves = survivingDirectRootMoves(direct, moves);
          sequence.cost = inputCost + mixedCost + JSON.stringify(direct).length * 2 + journalBytes + (moves.length ? JSON.stringify(moves).length * 2 : 0);
          if (totalUse() > CHANGE_BUDGET) throw new Error('试算结果超出排练容量。');
          if (cursor !== sequence.total) return;
          if (firstGraphFailure) throw new Error(firstGraphFailure.message);
          phase = 'finalize';
          if (mixed || graph) {
            const assets = [...new Map(journal!.flatMap(step => step.assets).map(asset => [asset.id, asset])).values()];
            if (!SequenceAdoptionMediaSchema.safeParse(assets).success) throw new Error('混合续排素材超出精确采纳核验范围，请分段。');
            sequence.media = assets;
          }
          // Follow linked events only after the complete edit, exactly as the
          // short rehearsal path does. No native history or preview yet exists.
          const project = followEffectCues(base, draft);
          const authored = changeKeys(direct);
          const following = project === draft ? [] : rehearsalChanges(draft, project, shotIds).filter(change => !authored.has(pathKey(change.path)));
          sequence.cost = 256;
          // The group ID denotes Original in continuous observation. Reserve it
          // and use the same candidate ID for stills, playback and confirmation.
          let candidateId = crypto.randomUUID();
          while (candidateId === set.id) candidateId = crypto.randomUUID();
          if (moves.length && project !== draft) moves = survivingDirectRootMoves(rehearsalChanges(base, project, shotIds), moves);
          makeCandidate(set, variant.label, project, [], moves, false, changeKeys(following), [], candidateId);
          sequence.candidateId = candidateId;
          sequence.status = 'ready';
        } catch (error) {
          const failed = phase === 'edit' ? variant.operations[graph ? cursor - 1 : sequence.completed] : undefined;
          if (graph && phase === 'edit') sequence.stepStates![cursor - 1]!.status = 'failed';
          sequence.failure = (!sequence.mixedConflict && journal && firstGraphFailure) || { step: graph ? (sequence.mixedConflict?.step ?? cursor) : sequence.completed + (failed ? 1 : 0),
            operation: failed?.name ?? phase, message: (error instanceof Error ? error.message : '排练未能完成。').slice(0, 240) };
          let proof: RetainedRehearsalSequence['checkpoint'];
          if (!graph && failed && sequence.completed) try {
            const changes = rehearsalChanges(base, draft, shotIds);
            const checked = sequencePrefixProof(base, action, sequence.completed, changes);
            if (checked && totalUse() + JSON.stringify(checked).length * 2 <= CHANGE_BUDGET) proof = checked;
          } catch { /* keeping the no-checkpoint failed receipt is still useful */ }
          const mixedRetryRequiresNewPlan = sequence.mixedConflict || (!graph && mixed && sequence.completed < mixed.steps.length) ? true as const : undefined;
          const mixedCheckpoint = (graph ? firstGraphFailure && journal && !sequence.mixedConflict && phase === 'checkpoint' : failed && journal?.length) && journal && journal.length === sequence.completed
            ? { steps: journal, admittedKeys, contentDigest: mixedCheckpointDigest(action, journal, mixedRetryRequiresNewPlan, sequence.mixedConflict, admittedKeys) } : undefined;
          sequence.retained = { version: 1, receiptId: crypto.randomUUID(), projectId: session.projectId, baseline, plan: action,
            completed: sequence.completed, failure: sequence.failure, ...(sequence.stepStates && { stepStates: sequence.stepStates }), ...(mixedRetryRequiresNewPlan && { mixedRetryRequiresNewPlan }),
            ...(sequence.mixedConflict && { mixedConflict: sequence.mixedConflict }),
            ...(mixedCheckpoint ? { mixedCheckpoint } : proof && { checkpoint: proof }) };
          sequence.status = 'failed';
          const retain = editor.retainFailedSequence;
          if (retain) {
            sequence.failureRetention = 'pending';
            // The same Main route validates scope and persists the existing
            // receipt; an explicit retry deduplicates against these bytes.
            void Promise.resolve().then(() => retain(set.id, revision)).then(
              stored => { sequence.failureRetention = stored ? 'retained' : 'unavailable'; },
              () => { sequence.failureRetention = 'unavailable'; });
          }
        }
      } };
      // A caller can explicitly stop at the last completed synchronous turn.
      // Persist the exact existing graph journal; never invent a failed step
      // or expose an unfinished candidate for formal adoption.
      if (graph) sequence.pause = () => {
        if (sequence.status !== 'running' || !journal || firstGraphFailure ||
            cursor === sequence.total || journal.length !== sequence.completed || cursor !== sequence.completed ||
            sequence.stepStates?.some((row, index) => row.status !== (index < cursor ? 'ready' : 'pending'))) return false;
        const mixedCheckpoint = { steps: journal, admittedKeys,
          contentDigest: mixedCheckpointDigest(action, journal, undefined, undefined, admittedKeys) };
        const retained: RetainedRehearsalSequence = { version: 1, receiptId: crypto.randomUUID(), projectId: session.projectId, baseline,
          plan: action, completed: sequence.completed, paused: true, stepStates: sequence.stepStates!,
          failure: { step: cursor + 1, operation: 'paused', message: '创作者明确暂停；未执行余下步骤。' }, mixedCheckpoint };
        const cost = JSON.stringify(retained).length * 2;
        if (totalUse() - sequence.cost + cost > CHANGE_BUDGET) return false;
        sequence.retained = retained;
        sequence.status = 'paused';
        sequence.cost = cost;
        delete sequence.runner;
        delete sequence.pause;
        return true;
      };
      sets.set(set.id, set);
      scheduleRehearsalBatchTurn();
      return result(sequenceProgress(set));
    }

    if (action.kind === 'start-batch') {
      if (action.expectedRevision !== editor.current.revision)
        return { ok: false, code: 'REVISION_CONFLICT', message: '工程已变化，请重新确认百版计划。' };
      // Retain a complete, bounded plan under a caller-provided id. Do
      // not run an unbounded generation loop on the Renderer event turn.
      const signature = bytesToHex(sha256(JSON.stringify(action)));
      const existing = sets.get(action.planId);
      if (existing) {
        if (existing.batch?.signature === signature) {
          if (existing.batch.grid && batchBaselineDigest(editor.current.project) !== existing.batch.baselineDigest)
            return { ok: false, code: 'REVISION_CONFLICT', message: '网格原工程目录版本已变化。' };
          return result({ status: 'batch-registered', registration: 'existing', ...batchProgress(existing) });
        }
        return { ok: false, code: 'INVALID_REQUEST', message: '这个编号已登记不同的排练计划。' };
      }
      if (action.grid?.axes.some(axis => {
        if (axis.kind !== 'camera-zoom') return false;
        const { fps, shots } = editor.current.project;
        const shot = shots.find(row => row.id === axis.shotId);
        return !shot || resolveTimelineFrameTime(axis.timeMs, shot.durationMs, fps) !== axis.timeMs;
      })) return { ok: false, code: 'INVALID_REQUEST', message: '摄影机参数轴必须指向镜头内准确的原生帧。' };
      const variants: BatchVariant[] = action.grid ? expandBatchGrid(action.grid) : action.variants ?? [];
      if (!variants.length || new Set(action.shotIds).size !== action.shotIds.length ||
          action.shotIds.some(id => !editor.current.project.shots.some(shot => shot.id === id)) ||
          variants.some(variant => variant.operations.some(operation =>
            (operation.name !== 'layer.keyframe' && operation.name !== 'camera.edit' &&
              operation.name !== 'audio.place' && operation.name !== 'audio.edit' &&
              !isExplicitBatchArtwork(operation) && !gridSkinAssignment(action.grid, operation) && !(action.grid?.axes.some(axis => axis.kind === 'casting-role') &&
                (operation.name === 'action.edit' && operation.edit.kind === 'place' ||
                  operation.name === 'c02.skin' && operation.operation.kind === 'replace-character'))) ||
            !action.shotIds.includes(operation.name === 'c02.skin' && operation.operation.kind === 'replace-character'
              ? operation.operation.shotId : gridSkinAssignment(action.grid, operation)?.axis.shotId ?? ('shotId' in operation ? operation.shotId : ''))))) {
        return { ok: false, code: 'INVALID_REQUEST', message: '轻量批次只接收已声明镜头的普通图片关键帧、显式位置换源、摄影机及音频编辑。' };
      }
      const { lockedPaths } = action;
      if (lockedPaths && (pathKeys(lockedPaths).size !== lockedPaths.length ||
          lockedPaths.some(path => {
            const [root, shot] = path;
            return !root || !('field' in root) || root.field !== 'shots' ||
              !shot || !('id' in shot) || !action.shotIds.includes(shot.id) ||
              readRehearsalValue(editor.current.project, path).value === undefined;
          }))) {
        return { ok: false, code: 'INVALID_REQUEST', message: '锁定路径必须唯一，并指向已声明镜头中的现有内容。' };
      }
      if (action.autoAdvance && !editor.readLive)
        return { ok: false, code: 'UNAVAILABLE', message: '此工作台无法核对后台排练的实时工程身份。' };
      const rows: BatchRow[] = variants.map(({ label, direction, gridRow, operations }) => ({
        id: crypto.randomUUID(), label, direction, gridRow, operations, cost: retainedBatchRowCost({ gridRow }) + (direction?.length ?? 0) * 2 + JSON.stringify(operations).length * 2, attempts: 0, status: 'pending',
      }));
      const set: Set = { id: action.planId, goal: action.goal, shotIds: action.shotIds, base: editor.current.project,
        revision: editor.current.revision, scopeOptions: {}, candidates: new Map(), batch: { rows, signature, lockedPaths, ...(action.grid && { grid: action.grid, gridCost: JSON.stringify(action.grid).length * 2, baselineDigest: batchBaselineDigest(editor.current.project) }) } };
      if (totalUse() + use(set) > CHANGE_BUDGET)
        return { ok: false, code: 'UNAVAILABLE', message: '排练容量不足，请先释放不需要的排练组。' };
      if (action.autoAdvance && editor.readLive) {
        set.batch!.autoStatus = 'running';
        set.batch!.runner = { session, readLive: editor.readLive, edit: editor.edit };
      }
      sets.set(set.id, set);
      scheduleRehearsalBatchTurn();
      return result({ status: 'batch-registered', registration: 'new', ...batchProgress(set) });
    }

    if (action.kind === 'discard-draft' || action.kind === 'list-drafts') return { ok: false, code: 'UNAVAILABLE', message: 'Discard is handled by the desktop draft store.' };

    if (action.kind === 'resume') {
      const draft = editor.verifiedDraft;
      if (draft?.liveComicCue)
        return { ok: false, code: 'REVISION_CONFLICT', message: '喜剧节拍依赖原现场对白与音轨；请用当前版本重新试演。' };
      if (!draft || draft.id !== action.draftId || draft.projectId !== session.projectId) {
        return { ok: false, code: 'INVALID_REQUEST', message: 'The desktop has not verified this draft for the active Project.' };
      }
      if (action.expectedRevision !== editor.current.revision || draft.projectSchemaVersion !== editor.current.project.schemaVersion) {
        return { ok: false, code: 'REVISION_CONFLICT', message: 'Read the current revision; drafts from another Project schema cannot be resumed.' };
      }
      if (draft.occurrenceKeyArchive) {
        const { input } = draft.occurrenceKeyArchive;
        if (action.occurrenceContinue) {
          const returned = draft.occurrenceKeyArchive.returnReview;
          if (draft.occurrenceKeyArchive.decision !== 'returned' || !returned || input.property !== 'transform.offsetX')
            return { ok: false, code: 'INVALID_REQUEST', message: '仅已退回的出场横移留档支持按当前版本续改。' };
          if (action.occurrenceContinue.sequenceId !== input.sequenceId || action.occurrenceContinue.occurrenceId !== input.occurrenceId)
            return { ok: false, code: 'INVALID_REQUEST', message: '留档出场不一致。' };
          const archivedShot = draft.baselineShots?.find(row => row.id === input.shotId);
          if (!archivedShot)
            return { ok: false, code: 'REVISION_CONFLICT', message: '旧留档缺少原镜头基线，无法按当前版本续改。' };
          const plan = planReturnedOccurrenceRetime(editor.current.project, {
            input, archivedShot, originalValue: returned.originalValue, archivedLayerName: returned.layerName,
            archivedEffectiveTakeId: returned.takeId, archivedPinnedTakeId: draft.occurrenceKeyComparison?.baselineTakeId,
            archivedAssets: [...draft.images ?? [], ...draft.audio ?? []],
            deltaFrames: action.occurrenceContinue.deltaFrames,
          });
          if (plan.status !== 'ready') return result({ ...plan, draftId: draft.id, revision: editor.current.revision });
          return registerOccurrenceKeyProposal(plan.input, plan, { continuedFromDraftId: draft.id });
        }
        const currentTarget = draft.occurrenceKeyArchive.returnReview && readOccurrenceTarget(editor.current.project, input);
        const facts = { status: 'occurrence-key-archive', draftId: draft.id,
          ...(currentTarget && { currentTarget }),
          archive: draft.occurrenceKeyArchive, changes: draft.changes, revision: editor.current.revision,
          message: '原返工事实仅供查看；须从当前出场重新授权，不重播旧指令。' };
        try {
          const comparison = restoreOccurrenceComparison(draft);
          const neighborhood = compareOccurrenceKeyNeighborhood(comparison.original, comparison.candidate, input);
          const comparisonFacts = { ...facts, ...(neighborhood && { neighborhood }),
            ...(input.property === 'transform.offsetX' && !neighborhood?.frames[1]?.sample && { comparisonUnavailable: true }) };
          if (!action.occurrencePreview) return result({ ...comparisonFacts, previewAvailable: true });
          if (action.occurrencePreview.sequenceId !== input.sequenceId || action.occurrencePreview.occurrenceId !== input.occurrenceId)
            throw Error('留档出场不一致。');
          const view = comparison[action.occurrencePreview.variant];
          const span = editorialClock(view).spans.find(row => row.occurrence?.id === input.occurrenceId);
          if (!span) throw Error('原出场不可核对。');
          const frame = action.occurrencePreview.frame;
          const sample = frame === undefined ? undefined : neighborhood?.frames.find(row => row.sample?.frame === frame)?.sample;
          if (frame !== undefined && !sample) throw Error('留档邻帧缺失或跨越其它出场。');
          const targetSample = sample ?? neighborhood?.frames[1]?.sample;
          const fallbackSourceTimeMs = action.occurrencePreview.variant === 'candidate' &&
            input.property === 'transform.offsetX' && input.targetTimeMs !== undefined
            ? input.targetTimeMs : input.keyTimeMs;
          const previewed = editor.preview(view, input.shotId, comparison.retained, 'project',
            targetSample?.timeMs ?? editorialTimeForSource(span, fallbackSourceTimeMs), true);
          return result({ ...comparisonFacts, previewAvailable: true, previewed, ...(targetSample && { comparisonSample: targetSample }) });
        } catch (error) {
          return result({ ...facts, previewAvailable: false, reason: error instanceof Error ? error.message : '原比较不可用。' });
        }
      }
      if (action.occurrencePreview || action.occurrenceContinue) return { ok: false, code: 'INVALID_REQUEST', message: '仅出场返工留档支持该回看或续改入口。' };
      if (draft.shotIds.some(id => !editor.current.project.shots.some(shot => shot.id === id))) {
        return { ok: false, code: 'REVISION_CONFLICT', message: 'A Shot in the retained draft no longer exists.' };
      }
      const scopeOptions: RehearsalScopeOptions = {
        allowSharedDefinitions: draft.allowSharedDefinitions === true,
        allowSharedScenes: draft.allowSharedScenes === true,
      };
      const changes = draft.changes.map(change => ({ ...change, before: change.before, after: change.after }));
      const rebased = applyRehearsalChanges(editor.current.project, changes, { requireSemanticBaseline: true, ...scopeOptions });
      let presentation = rebased.project;
      let base = editor.current.project;
      if (draft.baselineShots) {
        const historical = restoreRehearsalProjection(editor.current.project, draft.baselineShots, changes);
        const projection = applyRehearsalChanges(historical, changes, { requireSemanticBaseline: true, ...scopeOptions });
        if (projection.conflicts.length) return result({ status: 'conflict', conflicts: projection.conflicts,
          reason: 'historical-context-unavailable', revision: editor.current.revision });
        presentation = projection.project;
        base = !draft.historicalConflict && !rebased.conflicts.length && rebased.project === editor.current.project
          ? presentation : historical;
      } else {
        if (rebased.conflicts.length) {
          return result({ status: 'conflict', conflicts: rebased.conflicts, revision: editor.current.revision });
        }
      }
      if (draft.imageLayerSources?.length) {
        // The manifest is authoritative even for older re-retained drafts
        // whose full baseline was written with the live image binding.
        const restored = restoreRetainedImageBindings(base, presentation, draft.imageLayerSources);
        base = restored.base;
        presentation = restored.projection;
      }
      // Validate the visual candidate, including versions no longer present in
      // the live catalog, without ever installing this snapshot in the Editor.
      const pinned = new Map([...draft.images ?? [], ...draft.audio ?? [], ...draft.videos ?? []].map(asset => [asset.id, asset]));
      function parseProjection(project: Project) {
        const ids = new Set(project.assets.map(asset => asset.id));
        return ProjectSchema.parse({ ...project, assets: [...project.assets.map(asset =>
          pinned.get(asset.id)?.kind === 'video' ? pinned.get(asset.id)! : asset),
          ...[...pinned.values()].filter(asset => !ids.has(asset.id))] });
      }
      if (draft.assemblyHandRepair) throw Error('场记回填需按当前原场记重新核对，不能直接恢复旧候选。');
      const verifiedProject = parseProjection(presentation);
      const set: Set = { id: crypto.randomUUID(), goal: draft.goal, shotIds: draft.shotIds,
        revision: editor.current.revision, base: parseProjection(base), scopeOptions, retainedOrigin: draft,
        explicitBatchArtwork: draft.explicitBatchArtwork,
        originalAudioIds: new Set([
          ...scopedAudioIds(verifiedProject, draft.shotIds),
          ...(draft.audio ?? []).map(asset => asset.id),
          ...(draft.unfrozenMedia ?? []).filter(asset => asset.kind === 'audio').map(asset => asset.id),
        ]),
        candidates: new Map() };
      // A retained batch draft already contains only effective pairs. Bind
      // them back to the precise native slots before it can be recombined.
      const batchArtwork = draft.explicitBatchArtwork ? ordinaryArtworkChanges(set.base, verifiedProject, draft.shotIds).map(change => {
        const version = draft.artworkVersions?.find(row => row.shotId === change.shotId &&
          row.before.id === change.before && row.after.id === change.after);
        if (!version) throw new Error('留存画稿没有与此位置对应的换源凭证。');
        return { layerId: change.layerId, version };
      }) : [];
      const candidate = makeCandidate(set, draft.label, verifiedProject, [], draft.changes, draft.changes.some(change => !!change.sources),
        pathKeys(draft.followingPaths ?? []), draft.artworkVersions, undefined, batchArtwork);
      candidate.parentIds = [draft.source.candidateId];
      candidate.version = draft.source.candidateVersion + 1;
      if (draft.repairReadOnly) set.repairReadOnly = true;
      sets.set(set.id, set);
      return result({ status: 'resumed', draftId: draft.id, setId: set.id, revision: set.revision,
        candidate: { ...summary(candidate, set.base), ...(draft.historicalConflict ? { historicalOnly: true } : {}) },
        ...retainedRehearsalCoverage(candidate.retained!), repairReadOnly: draft.repairReadOnly, rebaseConflicts: rebased.conflicts });
    }

    if (action.kind === 'batch-screening-list' || action.kind === 'batch-screening-observation' || action.kind === 'batch-screening-discard' || action.kind === 'batch-screening-recall' || action.kind === 'sequence-recall' || action.kind === 'sequence-list' || action.kind === 'sequence-discard')
      return { ok: false, code: 'UNAVAILABLE', message: '留存计划须经桌面草稿存储处理。' };
    if (action.kind === 'combine-batches') {
      if (action.expectedRevision !== editor.current.revision)
        return { ok: false, code: 'REVISION_CONFLICT', message: '正式工程已改变，请重新核对跨批来源。' };
      const base = editor.current.project;
      const identity = batchBaselineDigest(base);
      const sources = action.picks.map(({ setId, candidateVersion, pick }) => {
        const origin = sets.get(setId);
        const candidate = origin?.candidates.get(pick.candidateId);
        if (!origin?.batch || origin.revision !== action.expectedRevision ||
            batchBaselineDigest(origin.base) !== identity || !candidate || candidate.version !== candidateVersion ||
            !origin.batch.rows.some(row => row.id === candidate.id && row.status === 'ready') ||
            candidate.retained || candidate.adoptionGate || candidate.artworkVersions.length || candidate.batchArtworkBindings?.length)
          throw new Error('只接受当前同一正式基线、已完成且明确版本的普通批次原生候选；素材换源、特殊授权须原路径核对。');
        return { origin, candidate, pick };
      });
      const shotIds = sources[0]!.origin.shotIds;
      const scopeKey = JSON.stringify([...shotIds].sort());
      if (sources.some(({ origin }) => JSON.stringify([...origin.shotIds].sort()) !== scopeKey))
        throw new Error('跨批镜头范围不一致，请使用同一镜头范围重新排练。');
      const locks = [...new Map(sources.flatMap(({ origin }) => origin.batch!.lockedPaths ?? [])
        .map(path => [pathKey(path), path])).values()];
      const bridge: Set = { id: crypto.randomUUID(), goal: action.label, shotIds, base, revision: action.expectedRevision,
        scopeOptions: {}, crossBatchLocks: locks, candidates: new Map(sources.map(({ candidate }) => [candidate.id, candidate])) };
      // Borrow immutable candidates only while running the same native combine.
      // Do not move or release source batch rows. Drop bridge on rejection.
      sets.set(bridge.id, bridge);
      let keep = false;
      try {
        const merged = executeDesktopRehearsal({ name: 'rehearsal', session, action: {
          kind: 'combine', setId: bridge.id, label: action.label, expectedRevision: action.expectedRevision,
          picks: sources.map(({ pick }) => pick), conflictPolicy: 'report',
        } }, editor);
        if (!merged.ok || merged.data.status === 'conflict') return merged;
        for (const { candidate } of sources) bridge.candidates.delete(candidate.id);
        keep = true;
        return result({ ...merged.data, sourceBatches: sources.map(({ origin, candidate }) => ({
          setId: origin.id, candidateId: candidate.id, candidateVersion: candidate.version, label: candidate.label,
        })), baselineDigest: identity, mediaEvidence: 'catalog-only', lockedPaths: locks });
      } finally {
        if (!keep) sets.delete(bridge.id);
      }
    }
    // An explicitly requested Main-verified restart restores only the native
    // immutable deltas and the measured evidence which actually survived.
    // Do not call build/edit or any rendering/measurement service for these rows.
    if (action.kind === 'batch-shortlist' && action.verifyCachedBasis && editor.retainedScreening && !sets.has(action.setId)) {
      const saved = editor.retainedScreening, checkpoint = saved.checkpoint;
      if (!checkpoint || saved.setId !== action.setId || saved.projectId !== session.projectId ||
          !action.ranking || rehearsalBatchMeasurementBasis(action.ranking) !== rehearsalBatchMeasurementBasis(saved.ranking) ||
          batchBaselineDigest(editor.current.project) !== saved.baseline)
        return { ok: false, code: 'REVISION_CONFLICT', message: '留存初选的冻结工程或测量依据已变化。' };
      const variants = expandBatchGrid(saved.grid);
      if (variants.length !== checkpoint.rows.length) throw Error('留存网格行数与原参数不符。');
      const basis = rehearsalBatchMeasurementBasis(saved.ranking);
      const measurement = { basis, cost: 512 * variants.length + basis.length * 2,
        candidates: new WeakMap<Candidate, { version: number; signature: string; value: RehearsalBatchMeasurement }>() };
      const rows: BatchRow[] = variants.map(({ label, direction, gridRow, operations }, i) => {
        const { id, attempts, status, error } = checkpoint.rows[i]!;
        const row = { id, attempts, status, error, label, direction, gridRow, cost: 0 };
        const pending = status === 'pending' || status === 'failed';
        return { ...row, cost: retainedBatchRowCost(row) + (direction?.length ?? 0) * 2 + (pending ? JSON.stringify(operations).length * 2 : 0),
          ...(pending && { operations }) };
      });
      const restored: Set = { id: saved.setId, screeningStage: saved.receiptId, goal: checkpoint.goal, shotIds: saved.shotIds, base: editor.current.project,
        revision: editor.current.revision, scopeOptions: {}, candidates: new Map(), batch: {
          rows, signature: 'retained:' + saved.requestDigest, lockedPaths: checkpoint.lockedPaths,
          grid: saved.grid, gridCost: JSON.stringify(saved.grid).length * 2, baselineDigest: saved.baseline, measurement,
        } };
      for (const [i, row] of rows.entries()) {
        const entry = checkpoint.rows[i]!.candidate;
        if (!entry) continue;
        const { version, followingPaths, artwork } = entry;
        // JSON omits absent values; the domain still requires explicit
        // before/after keys to represent an absent native property.
        const changes: RehearsalChange[] = entry.changes.map(change => ({
          ...change, before: change.before, after: change.after,
        }));
        const native = compactCandidate(restored.base, {}, {
          id: row.id, label: row.label, version, changes, followingPaths, parentIds: [],
          cost: JSON.stringify(changes).length * 2 + JSON.stringify(followingPaths).length * 2 + 256,
          artworkVersions: artwork.map(item => item.version), batchArtworkBindings: artwork,
        });
        const project = ProjectSchema.parse(native.project);
        const nativeChange = ({ path, before, after }: RehearsalChange) => ({ path, before, after });
        if (changedRehearsalLocks(restored.base, project, checkpoint.lockedPaths ?? []).length ||
            stableReceiptJson(rehearsalChanges(restored.base, project, restored.shotIds).map(nativeChange)) !==
            stableReceiptJson(changes.map(nativeChange)))
          throw Error('留存候选不能原样还原。');
        // Restore the producer evidence from actual retained native output,
        // not from a saved hash supplied by an older receipt.
        assertGridSkinResult(project, selectedGridSkins(restored.base, saved.grid, row), restored.base);
        if (saved.grid.axes.some(axis => axis.kind === 'casting-role' || axis.kind === 'casting-skin')) {
          const ids = new globalThis.Set<string>();
          for (const shotId of saved.shotIds) {
            const closure = projectShotAssetClosure(native.project, shotId);
            if (!closure || closure.issueCount) throw Error('留存选角素材依赖无法核对。');
            for (const id of closure.assetIds) ids.add(id);
          }
          if (ids.size > 256) throw Error('选角素材证明超过核对范围。');
          row.assetIds = [...ids].sort();
          row.producerVersion = castingProducerVersion(restored.base, native);
          row.cost += JSON.stringify(row.assetIds).length * 2 + 128;
        }
        restored.candidates.set(row.id, native);
        const observed = saved.rows.find(item => item.id === row.id);
        if (observed?.status === 'scored' || observed?.status === 'insufficient-evidence') {
          if (observed.version !== version) throw Error('留存测量不属于同一候选版本。');
          measurement.candidates.set(native, { version, signature: screeningSignature(native), value: {
            point: observed.geometry?.status === 'checked' ? observed.geometry.point : undefined,
            // Compare the restored candidate's authored clock with the saved row below.
            // A pre-roll receipt measured from the clip start stays readable as history.
            sound: readRehearsalBatchSound(project, saved.ranking.sound),
          } });
        }
      }
      if (totalUse() + use(restored) > CHANGE_BUDGET) throw Error('排练容量不足，无法恢复留存网格。');
      sets.set(restored.id, restored);
      let keep = false;
      try {
        const verified = executeDesktopRehearsal({ session, name: 'rehearsal', action }, { ...editor, activateScreening: undefined });
        if (!verified.ok) return verified;
        const audit = verified.data.ranking as { rows?: unknown; measurement?: { remainingIds?: unknown; newMeasurements?: unknown };
          observationProposal?: { stages?: { preparation?: unknown } } } | undefined;
        if (!audit || audit.measurement?.newMeasurements !== 0 || stableReceiptJson(audit.rows) !== stableReceiptJson(saved.rows) ||
            stableReceiptJson(audit.measurement.remainingIds) !== stableReceiptJson(saved.measurement.remainingIds) ||
            stableReceiptJson(audit.observationProposal?.stages?.preparation) !== stableReceiptJson(saved.preparation))
          throw Error('留存候选与原筛选测量结果不一致。');
        keep = true;
        return verified;
      } finally { if (!keep) sets.delete(restored.id); }
    }
    const set = sets.get(action.setId);
    if (!set) return { ok: false, code: 'NOT_FOUND', message: 'This rehearsal is released or belongs to another Project instance.' };
    if (editor.activateScreening) {
      if (action.kind !== 'batch-shortlist' || !action.verifyCachedBasis || editor.retainedScreening?.receiptId !== editor.activateScreening ||
          (set.screeningStage !== editor.activateScreening && set.screeningActivated !== editor.activateScreening) || set.revision !== editor.current.revision ||
          batchBaselineDigest(editor.current.project) !== editor.retainedScreening.baseline)
        return { ok: false, code: 'REVISION_CONFLICT', message: '留存网格未处于原核对阶段。' };
      delete set.screeningStage;
      set.screeningActivated = editor.activateScreening;
      return result({ status: 'screening-activated', setId: set.id, screeningActivated: editor.activateScreening });
    }
    if (set.crossBatchLocks && action.kind === 'batch-status')
      return result({ status: 'batch-status', setId: set.id, crossBatchBridge: true, revision: set.revision });
    if (set.crossBatchLocks && !['combine', 'compare', 'observe', 'preview', 'confirm', 'release'].includes(action.kind))
      return { ok: false, code: 'INVALID_REQUEST', message: '跨批合版只在当前正式版本核对采纳，不派生或留存旧授权。' };
    if (set.crossBatchLocks && set.revision !== editor.current.revision && action.kind !== 'release')
      return { ok: false, code: 'REVISION_CONFLICT', message: '跨批来源已过期，请重新选择。' };
    if (action.kind === 'sequence-status') {
      if (!set.sequence) return { ok: false, code: 'INVALID_REQUEST', message: '这一组不是整段排练。' };
      const data = sequenceProgress(set);
      return result(projectReceiptView(data, action.receiptMode, {
        brief: () => {
          if (!data.candidate) return data;
          const { paths, ...candidate } = data.candidate;
          return { ...data, candidate, omittedPathCount: paths.length,
            nextAction: { kind: 'sequence-status', setId: set.id, receiptMode: 'standard' } };
        },
        evidenceSummary: () => ({ candidateChangeCount: data.candidate?.changed ?? null,
          completed: data.completed, remaining: data.remaining }),
        // Native failure messages can contain paths or imported user data.
        // Leave their original text on the explicitly authorized standard read.
        diagnosticData: () => {
          if (!('failure' in data) || !data.failure) return data;
          const { message, ...failure } = data.failure;
          return { ...data, failure: { ...failure, messageWithheld: Boolean(message) },
            nextAction: { kind: 'sequence-status', setId: set.id, receiptMode: 'standard' } };
        },
        evidenceChecks: () => ({ candidate: data.candidate ? 'recorded' : 'not-recorded',
          retainedFailure: set.sequence?.failureRetention ?? 'not-recorded' }),
      }));
    }
    if (action.kind === 'sequence-retain') {
      if (action.expectedRevision !== editor.current.revision || (action.pause && action.expectedRevision !== set.revision))
        return { ok: false, code: 'REVISION_CONFLICT', message: '重新核对当前工程。' };
      if (action.pause && set.sequence?.status !== 'paused' && !set.sequence?.pause?.())
        return { ok: false, code: 'UNAVAILABLE', message: '仅可在原生依赖计划的已核步骤边界暂停；未停止或写入。' };
      if (!set.sequence?.retained)
        return { ok: false, code: 'UNAVAILABLE', message: '这一组没有可留存的失败计划。' };
      return result({ status: 'sequence-retention-ready', sequence: set.sequence.retained, revision: editor.current.revision });
    }
    // Main probes batch-status before observing or confirming. A native
    // sequence is not a batch, including after successful graph continuation.
    if (action.kind === 'batch-status' && !set.batch)
      return { ok: false, code: 'INVALID_REQUEST', message: '此排练没有分批计划。' };
    if (set.sequence && set.sequence.status !== 'ready' && (action.kind !== 'release' || action.candidateId))
      return { ok: false, code: 'UNAVAILABLE', message: '整段排练尚无完整候选，不能回看或采纳局部结果。' };
    if (set.sequence?.mixed && !['compare', 'observe', 'preview', 'confirm', 'release'].includes(action.kind))
      return { ok: false, code: 'UNAVAILABLE', message: '混合续排请先核对并一次采纳，不将旧步骤拆入其他流程。' };
    if (set.sequence?.reusedPrefix && action.kind !== 'compare' && action.kind !== 'observe' &&
        action.kind !== 'preview' && action.kind !== 'release') {
      return { ok: false, code: 'UNAVAILABLE', message: '续排候选只可回看；请用当前工程显式重新排练后采纳。' };
    }
    if (action.kind === 'batch-shortlist') {
      if (!set.batch) return { ok: false, code: 'INVALID_REQUEST', message: '此排练没有分批计划。' };
      if (editor.current.revision !== set.revision) {
        return { ok: false, code: 'REVISION_CONFLICT', message: '正式工程已改动，请在新基线复核候选。' };
      }
      const { contactSound, ranking } = action;
      if (ranking?.allPrepared && set.batch.rows.length > MAX_GRID_CANDIDATES)
        return { ok: false, code: 'INVALID_REQUEST', message: '全组实测限已有百版网格规模；更大的显式计划请分组选查，不把截断当作全组。' };
      if (contactSound && !set.shotIds.includes(contactSound.shotId)) {
        return { ok: false, code: 'INVALID_REQUEST', message: '接触声音检查只适用于排练组中的镜头。' };
      }
      if (ranking) {
        const shot = set.base.shots.find(row => row.id === ranking.geometry.shotId);
        if (!shot || !set.shotIds.includes(shot.id) || !shot.layers.some(row => row.id === ranking.geometry.layerId) ||
            frameTimeMs(ranking.geometry.frameIndex, set.base.fps) >= shot.durationMs ||
            (ranking.sound && !set.shotIds.includes(ranking.sound.shotId))) {
          return { ok: false, code: 'INVALID_REQUEST', message: '加权初选须指定排练范围内的真实图层、镜头内帧及接触声镜头。' };
        }
      }
      const scopeIds = ranking?.candidateIds ?? contactSound?.candidateIds;
      const selected = scopeIds && new Set(scopeIds);
      const scoped = selected ? set.batch.rows.filter(row => selected.has(row.id)) : set.batch.rows;
      if (selected && scoped.length !== selected.size) {
        return { ok: false, code: 'NOT_FOUND', message: '候选编号不属于这组排练。' };
      }
      // Only the current session plan and a single exact observation basis
      // own these small receipts. Rebuilt/released candidates cannot inherit
      // measurements by reusing a grid number or label. Compact candidates
      // rematerialize their project each read; pin native delta, not that object.
      const basis = ranking?.allPrepared ? rehearsalBatchMeasurementBasis(ranking) : undefined;
      let basisReset = false;
      if (action.verifyCachedBasis && (basis === undefined || set.batch.measurement?.basis !== basis))
        return { ok: false, code: 'REVISION_CONFLICT', message: '历史初选测量依据已不存在。' };
      if (basis !== undefined && set.batch.measurement?.basis !== basis) {
        const cost = 512 * set.batch.rows.length + basis.length * 2;
        if (totalUse() - (set.batch.measurement?.cost ?? 0) + cost > CHANGE_BUDGET)
          return { ok: false, code: 'UNAVAILABLE', message: '排练容量不足以保留本轮测量，请先释放不用的排练组。' };
        basisReset = !!set.batch.measurement;
        set.batch.measurement = { basis, cost, candidates: new WeakMap() };
      }
      const retained = basis !== undefined ? set.batch.measurement : undefined;
      const maxNewMeasurements = ranking?.maxNewMeasurements ?? MAX_GRID_CANDIDATES;
      let newMeasurements = 0, reusedMeasurements = 0;
      let stopReason: RetainedBatchScreening['measurement']['stopReason'];
      let bestError = Infinity, withoutImprovement = 0;
      const measurementStarted = performance.now();
      const remainingIds: string[] = [];
      const limit = action.limit ?? 5;
      const preferred = new Map((action.preferredDirections ?? []).map((label, index) => [label, index]));
      const priority = (row: BatchRow) => row.direction ? preferred.get(row.direction) ?? preferred.size : preferred.size + 1;
      const ready = scoped.filter(row => row.status === 'ready').sort((first, second) => priority(first) - priority(second));
      const signatures = new Map<string, string>();
      const candidateSignatures = new Map<string, string>();
      if (ranking) {
        // A measured representative belongs to an exact live candidate and
        // native delta, not its current director preference. Keep that valid
        // receipt when an equivalent row becomes preferred or is prepared
        // later. Otherwise use declared direction then original plan order.
        const representatives = new Map<string, { row: BatchRow; measured: boolean }>();
        for (const row of scoped) {
          if (row.status !== 'ready') continue;
          const candidate = set.candidates.get(row.id);
          if (!candidate?.changes.length) continue;
          const signature = screeningSignature(candidate);
          candidateSignatures.set(row.id, signature);
          const cached = retained?.candidates.get(candidate);
          const measured = !!cached && cached.version === candidate.version && cached.signature === signature;
          const previous = representatives.get(signature);
          if (!previous || measured && !previous.measured ||
              measured === previous.measured && !!row.direction && !previous.row.direction) {
            representatives.set(signature, { row, measured });
          }
        }
        for (const [signature, representative] of representatives) signatures.set(signature, representative.row.id);
      }
      const ranked: { row: BatchRow; version: number; tier: number; error?: number; score?: ReturnType<typeof scoreRehearsalBatchCandidate> }[] = [];
      const timingEntries = [];
      const evidence: ({ id: string; status: string; version?: number; duplicateOf?: string } &
        Partial<ReturnType<typeof scoreRehearsalBatchCandidate>>)[] = [];
      let duplicates = 0, unchanged = 0, unavailable = 0;
      for (const row of ready) {
        const candidate = set.candidates.get(row.id);
        if (!candidate) {
          unavailable++;
          if (contactSound) timingEntries.push({ id: row.id, status: 'candidate-unavailable' });
          if (ranking) evidence.push({ id: row.id, status: 'candidate-unavailable' });
          continue;
        }
        if (!candidate.changes.length) {
          unchanged++;
          if (contactSound) timingEntries.push({ id: row.id, status: 'unchanged' });
          if (ranking) evidence.push({ id: row.id, status: 'unchanged' });
          continue;
        }
        // Deduplicate actual native differences before any optional timing triage.
        const signature = candidateSignatures.get(row.id) ?? screeningSignature(candidate);
        const duplicateOf = signatures.get(signature);
        if (duplicateOf && duplicateOf !== row.id) {
          duplicates++;
          if (contactSound) timingEntries.push({ id: row.id, status: 'duplicate', duplicateOf });
          if (ranking) evidence.push({ id: row.id, status: 'duplicate', duplicateOf });
          continue;
        }
        signatures.set(signature, row.id);
        if (ranking) {
          let score: ReturnType<typeof scoreRehearsalBatchCandidate>;
          if (retained) {
            const cached = retained.candidates.get(candidate);
            if (cached && cached.version === candidate.version && cached.signature === signature) {
              reusedMeasurements++;
              score = weightRehearsalBatchMeasurement(cached.value, ranking);
            } else {
              const reason: typeof stopReason = stopReason ?? (newMeasurements >= maxNewMeasurements ? 'measurement-count' :
                ranking.maxMeasurementMs !== undefined && performance.now() - measurementStarted >= ranking.maxMeasurementMs ? 'measurement-time' :
                ranking.stopAtError !== undefined && ranked.filter(item => item.error !== undefined && item.error <= ranking.stopAtError!).length >= limit ?
                  'sufficient-benefit' :
                ranking.stopAfterNoImprovement !== undefined &&
                  withoutImprovement >= ranking.stopAfterNoImprovement ? 'no-improvement' : undefined);
              if (reason) {
                stopReason ??= reason;
                remainingIds.push(row.id);
                evidence.push({ id: row.id, version: candidate.version, status: 'not-measured-budget' });
                continue;
              }
              const value = measureRehearsalBatchCandidate(candidate.project, ranking);
              newMeasurements++;
              retained.candidates.set(candidate, { version: candidate.version, signature, value });
              score = weightRehearsalBatchMeasurement(value, ranking);
            }
          } else score = scoreRehearsalBatchCandidate(candidate.project, ranking);
          evidence.push({ id: row.id, version: candidate.version, ...score,
            status: score.error === undefined ? 'insufficient-evidence' : 'scored' });
          if (score.error !== undefined) {
            // Rebuild from exact versioned measurements in this request's order.
            // A new target or weights can change which candidate actually improved.
            withoutImprovement = score.error < bestError ? 0 : withoutImprovement + 1;
            bestError = Math.min(bestError, score.error);
            ranked.push({ row, version: candidate.version, tier: 0, error: score.error, score });
          }
          continue;
        }
        let tier = 0;
        if (contactSound) {
          const shot = candidate.project.shots.find(item => item.id === contactSound.shotId);
          const clock = shot && readAuditAudioClock(shot, set.base.fps, contactSound);
          if (clock?.kind === 'checked') {
            const matches = Math.abs(clock.actualOffsetMs - clock.expectedOffsetMs) <= clock.toleranceMs;
            timingEntries.push({ id: row.id, status: matches ? 'within-tolerance' : 'outside-tolerance',
              frame: clock.frame, timeMs: clock.timeMs, actualOffsetMs: clock.actualOffsetMs, toleranceMs: clock.toleranceMs });
            tier = matches ? 0 : 2;
          } else {
            timingEntries.push({ id: row.id, status: 'unavailable' });
            tier = 1;
          }
        }
        ranked.push({ row, version: candidate.version, tier });
      }
      if (ranking) ranked.sort((a, b) => (a.error ?? 0) - (b.error ?? 0));
      const directions = new Set<string>();
      const decisions = new Map<string, { status: string; against?: string; distancePx?: number; offsetDifferenceMs?: number }>();
      const recommendations: { id: string; label: string; version: number; direction?: string; error?: number; reason: string }[] = [];
      const diverse = ranking?.diversity;
      let diversityStatus: 'full-slate' | 'measured-exhausted' | 'search-budget-exhausted' | 'incomplete-evidence' | undefined;
      if (diverse) {
        // Pairwise measured separation is a hard constraint, distinct labels
        // alone are not evidence. Keep each candidate available for review.
        type Entry = typeof ranked[number];
        const near = (entry: Entry, prior: Entry) => {
          const score = entry.score, previous = prior.score;
          if (score?.geometry.status !== 'checked' || previous?.geometry.status !== 'checked') return;
          const distancePx = Math.hypot(score.geometry.point.x - previous.geometry.point.x, score.geometry.point.y - previous.geometry.point.y);
          const offsetDifferenceMs = score.sound?.status === 'checked' && previous.sound?.status === 'checked'
            ? Math.abs(score.sound.actualOffsetMs - previous.sound.actualOffsetMs) : undefined;
          return distancePx < diverse.minimumDistancePx &&
            !(diverse.minimumOffsetMs !== undefined && offsetDifferenceMs !== undefined && offsetDifferenceMs >= diverse.minimumOffsetMs)
            ? { against: prior.row.id, distancePx, ...(offsetDifferenceMs !== undefined && { offsetDifferenceMs }) } : undefined;
        };
        const eligible = ranked.filter(entry => entry.row.direction && entry.score?.geometry.status === 'checked');
        const compatible = eligible.map((entry, i) => eligible.map((other, j) =>
          i !== j && entry.row.direction !== other.row.direction && !near(entry, other)));
        // Prefer a full legal slate over a locally better single candidate.
        // Sorted indices preserve target-error order. Greedy is a cheap seed;
        // bounded deterministic branch-and-bound repairs its near-neighbor trap.
        let best: number[] = [];
        for (let i = 0; i < eligible.length && best.length < limit; i++) {
          if (best.every(j => compatible[j]![i])) best.push(i);
        }
        let searchNodes = 0, searchBudgetExhausted = false;
        const search = (prefix: number[], remaining: number[]): void => {
          if (best.length >= limit || searchBudgetExhausted) return;
          if (++searchNodes > 20_000) { searchBudgetExhausted = true; return; }
          if (prefix.length > best.length) best = prefix;
          if (best.length >= limit) return;
          // Distinct remaining direction count is an upper bound, not a
          // claim that all those directions are mutually compatible.
          if (prefix.length + new Set(remaining.map(i => eligible[i]!.row.direction)).size <= best.length) return;
          for (let at = 0; at < remaining.length; at++) {
            const next = remaining[at]!;
            search([...prefix, next], remaining.slice(at + 1).filter(i => compatible[next]![i]));
            if (best.length >= limit || searchBudgetExhausted) return;
          }
        };
        if (best.length < limit) search([], eligible.map((_, index) => index));
        const chosen = best.map(i => eligible[i]!);
        const selected = new Set(chosen.map(entry => entry.row.id));
        for (const entry of chosen) {
          const { row, version, error } = entry;
          directions.add(row.direction!);
          decisions.set(row.id, { status: 'selected' });
          recommendations.push({ id: row.id, label: row.label, version, direction: row.direction, error,
            reason: 'measured-distinct-direction' });
        }
        for (const entry of ranked) {
          const { row, score } = entry;
          if (selected.has(row.id)) continue;
          if (!row.direction) { decisions.set(row.id, { status: 'direction-not-declared' }); continue; }
          if (score?.geometry.status !== 'checked') { decisions.set(row.id, { status: 'insufficient-evidence' }); continue; }
          const same = chosen.find(item => item.row.direction === row.direction);
          if (same) { decisions.set(row.id, { status: 'same-direction', against: same.row.id }); continue; }
          const similar = chosen.map(prior => near(entry, prior)).find(Boolean);
          if (similar) { decisions.set(row.id, { status: 'near-measured-direction', ...similar }); continue; }
          decisions.set(row.id, { status: chosen.length >= limit ? 'slate-full' : 'search-not-selected' });
        }
        const incomplete = remainingIds.length > 0 || unavailable > 0 ||
          scoped.some(row => row.status === 'pending') || evidence.some(row => row.status === 'insufficient-evidence');
        diversityStatus = chosen.length >= limit ? 'full-slate' : searchBudgetExhausted ? 'search-budget-exhausted' :
          incomplete ? 'incomplete-evidence' : 'measured-exhausted';
      } else {
        const tiers = contactSound ? [0, 1, 2] : [0];
        for (const tier of tiers) {
          const distinct = [], overflow = [];
          for (const { row, version, tier: entryTier, error } of ranked) {
            if (entryTier !== tier) continue;
            const entry = { id: row.id, label: row.label, version, ...(row.direction && { direction: row.direction }),
              ...(error !== undefined && { error }) };
            if (!row.direction || directions.has(row.direction)) {
              if (overflow.length < limit) overflow.push({ ...entry, reason: 'remaining-unique' });
            } else {
              directions.add(row.direction);
              if (distinct.length < limit) distinct.push({ ...entry, reason:
                preferred.has(row.direction) ? 'preferred-direction' : 'distinct-direction' });
            }
          }
          recommendations.push(...[...distinct, ...overflow].slice(0, limit - recommendations.length));
          if (recommendations.length === limit) break;
        }
      }
      const screening = ranking && (ranking.allPrepared || diverse) ? scoped.map(row => {
        const measured = evidence.find(item => item.id === row.id);
        const decision = decisions.get(row.id);
        const selected = recommendations.some(item => item.id === row.id);
        return { ...batchRow(row), decision: row.status !== 'ready' ? 'not-ready' :
          decision?.status ?? (selected ? 'selected' : measured?.status === 'scored' ? 'not-selected' : measured?.status ?? 'not-measured'),
          ...(decision && { separation: decision }) };
      }) : undefined;
      // This is a read-only transition from native point/clock evidence to
      // the existing formal observation command. It does not start a job or
      // assert retained render/audio evidence (which belongs to Main).
      // A shared, bounded audition window contains each recommended version's
      // actual authored cue and clip onset (plus one adjacent frame on either
      // side), never a fabricated audio score or a silently truncated clock.
      const soundProposal = ranking?.sound && (() => {
        const { shotId, cueId, clipId, expectedOffsetMs, toleranceMs } = ranking.sound!;
        const shot = set.base.shots.find(row => row.id === shotId)!;
        const clocks = recommendations.map(row => evidence.find(item => item.id === row.id)?.sound);
        const base = { shotId, cueId, clipId, candidateIds: recommendations.map(row => row.id) };
        if (!recommendations.length || clocks.some(row => row?.status !== 'checked'))
          return { ...base, status: 'sound-clock-unavailable' };
        const duration = Math.min(shot.durationMs, ...recommendations.map(row =>
          set.candidates.get(row.id)?.project.shots.find(item => item.id === shotId)?.durationMs ?? 0));
        if (!duration) return { ...base, status: 'sound-clock-unavailable' };
        // Check the original millisecond clocks against the shared half-open
        // Shot before rounding: an out-of-range onset can otherwise round back
        // to the final legal frame, while a valid partial tail may round up.
        const timesMs = clocks.flatMap(clock => clock?.status === 'checked'
          ? [clock.cueTimeMs, clock.cueTimeMs + clock.actualOffsetMs, clock.cueTimeMs + expectedOffsetMs] : []);
        if (timesMs.some(timeMs => timeMs < 0 || timeMs >= duration))
          return { ...base, status: 'sound-clock-outside-shot' };
        const lastFrame = frameIndexForTimeMs(lastValidFrameTime(duration - 1, set.base.fps), set.base.fps);
        const points = timesMs.map(timeMs => Math.min(lastFrame, frameIndexForTimeMs(timeMs, set.base.fps)));
        const startFrame = Math.max(0, Math.min(...points) - 1);
        const endFrame = Math.min(lastFrame, Math.max(...points) + 1);
        if (endFrame - startFrame >= 24) return { ...base, status: 'window-exceeds-budget', startFrame, endFrame };
        return { ...base, status: 'window-and-audition-not-requested', requiresNewJobId: true,
          maximumPictures: recommendations.length * (endFrame - startFrame + 1), action: {
            kind: 'observe', setId: set.id, expectedRevision: set.revision, shotId, candidateIds: base.candidateIds,
            candidateVersions: recommendations.map(({ id, version }) => ({ id, version })),
            continuous: { startFrame, endFrame, audit: { contactSound: { cueId, clipId, expectedOffsetMs, toleranceMs } } },
          } };
      })();
      const observationFrames = ranking ? (ranking.observationNeighbors
        ? [ranking.geometry.frameIndex - 1, ranking.geometry.frameIndex, ranking.geometry.frameIndex + 1]
          .filter(frame => frame >= 0 && frameTimeMs(frame, set.base.fps) <
            set.base.shots.find(shot => shot.id === ranking.geometry.shotId)!.durationMs)
        : [ranking.geometry.frameIndex]) : [];
      const observationProposal = ranking && screening && {
        stages: {
          preparation: { readyIds: ready.map(row => row.id), failedIds: scoped.filter(row => row.status === 'failed').map(row => row.id),
            pendingIds: scoped.filter(row => row.status === 'pending').map(row => row.id),
            releasedIds: scoped.filter(row => row.status === 'released').map(row => row.id) },
          measurement: { measuredIds: evidence.filter(row => row.status === 'scored' || row.status === 'insufficient-evidence').map(row => row.id),
            unmeasuredIds: scoped.filter(row => !evidence.some(item => item.id === row.id && (item.status === 'scored' || item.status === 'insufficient-evidence'))).map(row => row.id) },
          observation: { status: 'not-requested', retainedIds: recommendations.map(row => row.id),
            omittedIds: scoped.filter(row => !recommendations.some(item => item.id === row.id)).map(row => row.id),
            pixelCheckedIds: [], audioListenedIds: [] },
        },
        ...(recommendations.length && {
          nextKeyframe: { action: { kind: 'observe', setId: set.id, expectedRevision: set.revision,
            shotId: ranking.geometry.shotId, candidateIds: recommendations.map(row => row.id),
            candidateVersions: recommendations.map(({ id, version }) => ({ id, version })),
            samples: { kind: 'frames', frameIndexes: observationFrames } },
            candidateVersions: recommendations.map(({ id, version }) => ({ id, version })),
            requiresNewJobId: true, maximumPictures: recommendations.length * observationFrames.length,
            reason: 'verify-proposed-world-point-with-real-keyframe' },
        }),
        ...(soundProposal && { continuousSound: soundProposal }),
      };
      const nativeCheckpoint = action.retainScreening && retained && set.batch.grid &&
        !set.batch.runner && ![...set.candidates.keys()].some(id => !set.batch!.rows.some(row => row.id === id)) &&
        set.batch.rows.every(row => row.status !== 'ready' || set.candidates.has(row.id)) ? {
          version: 1, goal: set.goal, lockedPaths: set.batch.lockedPaths,
          rows: set.batch.rows.map(row => {
            const candidate = row.status === 'ready' ? set.candidates.get(row.id) : undefined;
            return { id: row.id, attempts: row.attempts, status: row.status, error: row.error,
              ...(candidate && { candidate: { version: candidate.version, changes: candidate.changes,
                followingPaths: candidate.followingPaths, artwork: candidate.batchArtworkBindings ?? [] } }) };
          }),
        } : undefined;
      // Preserve the existing historical shortlist even if a native delta
      // cannot be represented by the durable JSON checkpoint contract.
      const persistedCheckpoint = nativeCheckpoint && BatchScreeningCheckpointSchema.safeParse(JSON.parse(stableReceiptJson(nativeCheckpoint)));
      const checkpoint = persistedCheckpoint && persistedCheckpoint.success ? persistedCheckpoint.data : undefined;
      return result({ status: 'batch-shortlist', ...batchProgress(set), ...(checkpoint && { checkpoint }),
        basis: ranking ? 'weighted-stage-point-and-optional-authored-clock' :
          contactSound ? 'declared-direction-exact-native-delta-and-authored-clock' : 'declared-direction-and-exact-native-delta',
        duplicates, unchanged, recommendations,
        ...(ranking && { ranking: { geometry: ranking.geometry,
          ...(ranking.sound && { sound: ranking.sound }),
          pixelCapture: false, soundReview: ranking.sound ? 'not-listened' : 'not-requested',
          candidatesRequested: scoped.length, candidatesReady: ready.length, candidatesMeasured: evidence.length - duplicates - unchanged - unavailable - remainingIds.length,
          candidatesScored: ranked.length, rows: evidence,
          ...(retained && { measurement: { scope: 'current-session', maxNewMeasurements, newMeasurements, reusedMeasurements,
            basisReset, remainingIds, status: remainingIds.length ? 'paused-budget' : 'eligible-complete',
            ...(stopReason && { stopReason }), ...(ranking.maxMeasurementMs !== undefined && { elapsedMeasurementMs: performance.now() - measurementStarted }),
            provisional: remainingIds.length > 0 || scoped.some(row => row.status === 'pending') } }),
          ...(screening && { screening, observationProposal, scope: ranking.allPrepared ? 'all-prepared-in-plan' : 'explicit-list',
            ...(diverse && { diversity: { ...diverse, selectedDirections: directions.size, requestedDirections: limit,
              unfilledSlots: Math.max(0, limit - directions.size),
              ...(diversityStatus === 'full-slate' || diversityStatus === 'measured-exhausted'
                ? { missingDirections: Math.max(0, limit - directions.size) } : {}),
              status: diversityStatus, basis: 'measured-point-and-optional-authored-clock', algorithm: 'bounded-target-error-combinations' } }) }),
          notReadyIds: scoped.filter(row => row.status !== 'ready').map(row => row.id) } }),
        ...(contactSound && { timing: { basis: 'authored-clock', soundReview: 'not-listened', shotId: contactSound.shotId,
          cueId: contactSound.cueId, clipId: contactSound.clipId, expectedOffsetMs: contactSound.expectedOffsetMs,
          entries: timingEntries, notReadyIds: scoped.filter(row => row.status !== 'ready').map(row => row.id) } }) });
    }
    if (action.kind === 'batch-replace-artwork') {
      const batch = set.batch;
      const current = editor.current.project;
      const { oldAssetId, newAssetId } = action;
      const newAsset = current.assets.find(asset => asset.id === newAssetId);
      if (!batch?.grid || batch.runner || batch.baselineDigest !== action.expectedBaseline ||
          action.expectedRevision !== editor.current.revision || action.expectedRevision <= set.revision ||
          newAsset?.kind !== 'image' || !newAsset.sha256 ||
          set.base.assets.some(asset => asset.id === newAssetId) ||
          set.base.assets.find(asset => asset.id === oldAssetId)?.kind !== 'image' ||
          batchBaselineDigest({ ...current, updatedAt: set.base.updatedAt,
            assets: current.assets.filter(asset => asset.id !== newAssetId) }) !== batch.baselineDigest)
        return { ok: false, code: 'REVISION_CONFLICT', message: '只允许在原网格基线上追加独立的新版本图片。' };
      const oldGrid = batch.grid;
      if (!oldGrid.axes.some(axis => axis.kind === 'artwork-source' && axis.values.includes(oldAssetId)) ||
          oldGrid.axes.some(axis => axis.kind === 'artwork-source' && axis.originalAssetId === oldAssetId))
        return { ok: false, code: 'INVALID_REQUEST', message: '须明确替换独立换源选项，不修改原场素材。' };
      const grid: Grid = { ...oldGrid, axes: oldGrid.axes.map(axis => axis.kind === 'artwork-source'
        ? { ...axis, values: axis.values.map(id => id === oldAssetId ? newAssetId : id) } : axis) };
      const before = expandBatchGrid(oldGrid), after = expandBatchGrid(grid);
      if (before.length !== batch.rows.length || batch.rows.some((row, i) =>
        stableReceiptJson(row.gridRow) !== stableReceiptJson(before[i]?.gridRow)))
        return { ok: false, code: 'REVISION_CONFLICT', message: '原网格行编号与取样参数不一致。' };
      // Exact same native deltas on the new catalog-only base. New candidate
      // objects deliberately drop any prepared confirmation on the old base.
      const affected: BatchRow[] = [];
      const nextCandidates = new Map<string, Candidate>();
      const nextRows = batch.rows.map((row, i): BatchRow => {
        const variant = after[i]!;
        if (stableReceiptJson(row.gridRow) !== stableReceiptJson(variant.gridRow)) {
          const replaced: BatchRow = { id: row.id, label: row.label, gridRow: variant.gridRow,
            attempts: row.attempts, status: 'released', cost: retainedBatchRowCost(variant) };
          affected.push(replaced);
          return replaced;
        }
        const candidate = set.candidates.get(row.id);
        if (candidate) {
          const { id, label, version, parentIds, changes, followingPaths, cost, artworkVersions, batchArtworkBindings } = candidate;
          if (parentIds.length || candidate.retained || candidate.adoptionGate || candidate.retimeBaseline)
            throw new Error('未受影响行具有额外来源，不能自动更新。');
          // The only project change is an unused catalog item. Rebind the
          // exact original native delta without evaluating/rendering all rows.
          nextCandidates.set(row.id, compactCandidate(current, set.scopeOptions, {
            id, label, version, parentIds, changes, followingPaths, cost, artworkVersions, batchArtworkBindings,
          }));
        }
        const { confirmedRevision: _oldConfirmation, ...retainedRow } = row;
        void _oldConfirmation;
        return retainedRow;
      });
      // Different objects cannot inherit confirmation. Transfer only exact
      // native point/clock measurements for unchanged, verified rows.
      const measurement = batch.measurement;
      if (measurement) for (const [id, candidate] of nextCandidates) {
        const prior = set.candidates.get(id)!;
        const cached = measurement.candidates.get(prior);
        if (cached && cached.version === candidate.version && cached.signature === screeningSignature(candidate))
          measurement.candidates.set(candidate, cached);
      }
      const discardedDerivedIds = [...set.candidates.keys()].filter(id => !batch.rows.some(row => row.id === id));
      const nextBatch = { ...batch, rows: nextRows, grid, gridCost: JSON.stringify(grid).length * 2,
        baselineDigest: batchBaselineDigest(current) };
      const next: Set = { ...set, base: current, revision: action.expectedRevision,
        candidates: nextCandidates, batch: nextBatch };
      delete next.screeningActivated;
      const replacement = { status: 'batch-artwork-replaced', ...batchProgress(next), invalidatedRows: affected.map(batchRow),
        preservedIds: nextRows.filter(row => !affected.includes(row)).map(row => row.id), discardedDerivedIds };
      // Main may ask the native owner to prepare the successor before the
      // durable epoch moves. Nothing becomes live until the verified commit.
      const prior = editor.retainedScreening;
      if (prior) {
        if (prior.setId !== set.id || prior.projectId !== session.projectId || prior.baseline !== action.expectedBaseline ||
            !prior.checkpoint || !prior.selection || !prior.ranking.allPrepared ||
            stableReceiptJson(prior.grid) !== stableReceiptJson(oldGrid))
          return { ok: false, code: 'REVISION_CONFLICT', message: '没有可核对的原初选续作依据。' };
        sets.set(set.id, next);
        try {
          const prepared = executeDesktopRehearsal({ session, name: 'rehearsal', action: {
            kind: 'batch-shortlist', setId: set.id, ranking: { ...prior.ranking, maxNewMeasurements: 0 }, ...prior.selection,
            retainScreening: { receiptId: prior.receiptId, expectedRevision: action.expectedRevision },
          } }, { ...editor, retainedScreening: undefined });
          if (!prepared.ok) return prepared;
          return result({ ...replacement, epochScreening: prepared.data });
        } finally { sets.set(set.id, set); }
      }
      set.base = next.base;
      set.revision = next.revision;
      set.candidates = next.candidates;
      set.batch = nextBatch;
      // Old durable screening receipts and prior observation/approval are
      // revision-bound. They cannot authorize a new candidate or base.
      delete set.screeningActivated;
      return result(replacement);
    }
    if (action.kind === 'batch-refresh-media') {
      const batch = set.batch;
      if (!batch?.grid || action.expectedBaseline !== batch.baselineDigest ||
          action.expectedRevision !== set.revision || editor.current.revision !== set.revision ||
          batchBaselineDigest(editor.current.project) !== batch.baselineDigest || batch.runner)
        return { ok: false, code: 'REVISION_CONFLICT', message: '原网格冻结基线不存在或仍在准备。' };
      // Derived/composed candidates do not carry an original grid row. Do
      // not silently rebind their media to an alternative they may use.
      const rowIds = new Set(batch.rows.map(row => row.id));
      if ([...set.candidates.keys()].some(id => !rowIds.has(id)))
        return { ok: false, code: 'UNAVAILABLE', message: '请先释放非网格派生候选，再核对素材。' };
      const changed = new Set(action.changedAssetIds);
      const axes = batch.grid.axes.filter(axis => axis.kind === 'artwork-source');
      const cast = castingGridAlternatives(set.base, batch.grid);
      if ([...changed].some(id => !axes.some(axis => axis.values.includes(id)) &&
          !cast.some(choice => choice.ids.includes(id))))
        return { ok: false, code: 'INVALID_REQUEST', message: '变化素材不是原网格指定的演员或换源选项。' };
      const variants = expandBatchGrid(batch.grid);
      if (variants.length !== batch.rows.length || batch.rows.some((row, i) =>
        stableReceiptJson(row.gridRow) !== stableReceiptJson(variants[i]?.gridRow)))
        return { ok: false, code: 'REVISION_CONFLICT', message: '原网格行编号与取样参数不一致。' };
      const affected = batch.rows.filter(row => row.assetIds
        ? row.assetIds.some(id => changed.has(id))
        : axes.some(axis => row.gridRow?.parameters.some(
          parameter => parameter.label === axis.label && typeof parameter.value === 'string' && changed.has(parameter.value))) ||
          cast.some(choice => row.gridRow?.parameters.some(parameter => parameter.label === choice.label &&
            parameter.value === choice.value) && (choice.unavailable || choice.ids.some(id => changed.has(id)))));

      for (const row of affected) {
        set.candidates.delete(row.id);
        row.status = 'released';
        row.cost = retainedBatchRowCost(row);
        delete row.operations;
        delete row.error;
        delete row.assetIds;
        delete row.producerVersion;
        delete row.confirmedRevision;
      }
      // Rebuild only these exact stable display numbers via batch-rebuild,
      // which issues fresh candidate IDs. Old measurements cannot migrate.
      return result({ status: 'batch-media-refreshed', ...batchProgress(set), invalidatedRows: affected.map(batchRow),
        preservedIds: batch.rows.filter(row => !affected.includes(row)).map(row => row.id) });
    }
    if (action.kind === 'batch-rebuild') {
      const batch = set.batch;
      if (!batch?.grid || action.expectedBaseline !== batch.baselineDigest)
        return { ok: false, code: 'REVISION_CONFLICT', message: '找不到同一网格计划的冻结基线。' };
      if (action.expectedRevision !== set.revision || editor.current.revision !== set.revision ||
          batchBaselineDigest(editor.current.project) !== batch.baselineDigest)
        return { ok: false, code: 'REVISION_CONFLICT', message: '原工程或素材目录版本已变化；原编号只作历史，须重新登记。' };
      const row = batch.rows.find(item => item.gridRow?.number === action.number);
      if (!row || row.status !== 'released')
        return { ok: false, code: 'INVALID_REQUEST', message: '只允许重建已释放的原网格编号。' };
      const variant = expandBatchGrid(batch.grid)[action.number - 1];
      if (!variant || stableReceiptJson(variant.gridRow) !== stableReceiptJson(row.gridRow))
        return { ok: false, code: 'REVISION_CONFLICT', message: '方案取样版本或参数无法匹配。' };
      const cost = retainedBatchRowCost(row) + JSON.stringify(variant.operations).length * 2;
      if (totalUse() - row.cost + cost > CHANGE_BUDGET)
        return { ok: false, code: 'UNAVAILABLE', message: '排练容量不足，请先释放其他预览。' };
      // Stable plan number is not an authorization for a now-released
      // candidate. Issue a fresh short-lived candidate id and use precisely
      // the same native preparation and lock enforcement as batch-advance.
      row.id = crypto.randomUUID();
      delete row.confirmedRevision;
      row.status = 'pending';
      row.cost = cost;
      row.operations = variant.operations;
      return executeDesktopRehearsal({ session, name: 'rehearsal',
        action: { kind: 'batch-advance', setId: set.id, expectedRevision: set.revision, candidateIds: [row.id] } }, editor);
    }
    if (action.kind === 'batch-status' || action.kind === 'batch-advance') {
      if (!set.batch) return { ok: false, code: 'INVALID_REQUEST', message: '此排练没有分批计划。' };
      if (action.kind === 'batch-status') {
        const start = action.offset ?? 0, end = start + (action.limit ?? 24);
        return result({ status: 'batch-status', ...batchProgress(set), rows: set.batch.rows.slice(start, end).map(batchRow),
          nextOffset: end < set.batch.rows.length ? end : null });
      }
      if (action.expectedRevision !== set.revision || editor.current.revision !== set.revision)
        return { ok: false, code: 'REVISION_CONFLICT', message: '正式工程已改动；登记的批次不会继续改用新基线。' };
      const rows = action.candidateIds.map(id => set.batch!.rows.find(row => row.id === id));
      if (rows.some(row => !row)) return { ok: false, code: 'NOT_FOUND', message: '候选编号不属于这组排练。' };
      for (const row of rows) {
        const operations = row?.operations;
        if (!row || !operations || row.status !== (action.retryFailed ? 'failed' : 'pending')) continue;
        const planCost = row.cost;
        // Convert reservation to actual delta size, and preserve only failed
        // instructions for explicit retry. Siblings are never regenerated.
        row.cost = retainedBatchRowCost(row);
        row.attempts++;
        try {
          for (const operation of operations) {
            if (operation.name === 'layer.keyframe' && !set.base.shots.find(shot => shot.id === operation.shotId)
              ?.layers.some(layer => layer.id === operation.layerId && layer.source.kind === 'asset')) {
              throw new Error('此候选需要冻结镜头中的普通图片。');
            }
          }
          const castAxes = set.batch!.grid?.axes.filter(axis => axis.kind === 'casting-role') ?? [];
          const selected = castAxes.map(axis => {
            const parameter = row.gridRow?.parameters.find(item => item.label === axis.label);
            const choice = axis.choices.find(item => item.id === parameter?.value);
            const actor = choice && set.base.characters.find(item => item.id === choice.characterId);
            const layer = set.base.shots.find(shot => shot.id === axis.shotId)?.layers.find(item => item.id === axis.layerId);
            if (!choice || !actor || layer?.source.kind !== 'character' || layer.locked ||
                castingChoiceAssets(set.base, choice).unavailable ||
                choice.action && !actor.actions?.some(item => item.id === choice.action!.actionId))
              throw Error('选角配方缺少批准角色、动作或素材映射。');
            return { axis, choice };
          });
          const skins = selectedGridSkins(set.base, set.batch!.grid, row);
          const candidate = build(set, { label: row.label, operations }, undefined, row.id);
          if (selected.length || skins.length) {
            const projection = candidate.project;
            assertGridSkinResult(projection, skins, set.base);
            for (const { axis, choice } of selected) {
              const shot = projection.shots.find(item => item.id === axis.shotId);
              const layer = shot?.layers.find(item => item.id === axis.layerId);
              if (layer?.source.kind !== 'character' || layer.source.characterId !== choice.characterId ||
                  choice.action && !shot?.timelineEvents.some(event => event.layerId === axis.layerId &&
                    event.type === 'character-action' && event.actionId === choice.action!.actionId &&
                    event.startMs === choice.action!.startMs && event.endMs === choice.action!.endMs))
                throw Error('原生选角产物与批准配方不一致。');
            }
            const ids = new globalThis.Set<string>();
            for (const shotId of set.shotIds) {
              const closure = projectShotAssetClosure(projection, shotId);
              if (!closure || closure.issueCount) throw Error('原生选角产物依赖未完整。');
              for (const id of closure.assetIds) ids.add(id);
            }
            if (ids.size > 256) throw Error('选角素材证明超过核对范围。');
            row.assetIds = [...ids].sort();
            row.producerVersion = castingProducerVersion(set.base, candidate);
            row.cost += JSON.stringify(row.assetIds).length * 2 + 128;
            if (totalUse() > CHANGE_BUDGET) throw Error('原生依赖证据超过排练容量。');
          }
          row.status = 'ready';
          delete row.operations;
          delete row.error;
        } catch (error) {
          set.candidates.delete(row.id);
          delete row.assetIds;
          delete row.producerVersion;
          row.cost = planCost;
          row.status = 'failed';
          row.error = (error instanceof Error ? error.message : '本候选未能生成。').slice(0, 240);
        }
      }
      return result({ status: 'batch-progress', ...batchProgress(set), rows: rows.flatMap(row => row ? [batchRow(row)] : []) });
    }
    if (set.voiceAudition && action.kind !== 'preview' && action.kind !== 'release' && action.kind !== 'voice-audition-reveal')
      return { ok: false, code: 'INVALID_REQUEST', message: '盲听不公开候选差异，不写入工程。' };
    if (action.kind === 'voice-audition-reveal') {
      if (set.revision !== editor.current.revision) return { ok: false, code: 'REVISION_CONFLICT', message: '原场已修改，请重新试音。' };
      const selected = set.voiceAudition?.previewed.has(action.candidateId) && set.voiceAudition.evidence.get(action.candidateId);
      if (!selected) return { ok: false, code: 'INVALID_REQUEST', message: '请选择已预览的试音组合。' };
      return result({ status: 'voice-audition-revealed', candidateId: action.candidateId, evidence: selected,
        level: set.voiceAudition?.level, applied: false, artisticApproval: false });
    }
    if (set.intent) {
      if (action.kind === 'preview' && action.currentCandidate)
        return { ok: false, code: 'INVALID_REQUEST', message: '盲审候选须使用原来的盲审预览。' };
      const blind = set.intent;
      if (set.revision !== editor.current.revision && action.kind !== 'release')
        return { ok: false, code: 'REVISION_CONFLICT', message: '工程已变化，请重新开始盲看。' };
      if (!blind.revealed && !['intent-note', 'intent-reveal', 'preview', 'release'].includes(action.kind))
        return { ok: false, code: 'INVALID_REQUEST', message: '先盲看并留下观察，再揭示意图；暂不提供名称、采纳、比较差异或留存。' };
      if (blind.revealed && !['intent-reveal', 'preview', 'compare', 'observe', 'confirm', 'retain', 'release'].includes(action.kind))
        return { ok: false, code: 'INVALID_REQUEST', message: '此组只能回看、对照或采纳已盲评的确切原版；另起排练处理新派生。' };
      const reviewed = (entry: Candidate) => blind.viewed.get(entry.id) === entry.version &&
        blind.notes.get(entry.id)?.version === entry.version;
      if (action.kind === 'release' && action.candidateId)
        return { ok: false, code: 'INVALID_REQUEST', message: '盲看可结束整组，不能改变候选次序。' };
      if (action.kind === 'intent-note') {
        const entry = set.candidates.get(action.candidateId);
        if (blind.revealed || action.expectedRevision !== set.revision || !entry || blind.viewed.get(entry.id) !== entry.version)
          return { ok: false, code: 'INVALID_REQUEST', message: '请先打开同一匿名候选的预览，再填写观察。' };
        blind.notes.set(entry.id, { saw: action.saw, unclear: action.unclear, version: entry.version });
        return result({ noted: true, notedCount: blind.notes.size, requiredCount: set.candidates.size });
      }
      if (action.kind === 'intent-reveal') {
        if (action.expectedRevision !== set.revision || ![...set.candidates.values()].every(reviewed))
          return { ok: false, code: 'INVALID_REQUEST', message: blind.mode ? '每个匿名候选都须先留下观察，再揭示。' : '每个匿名候选都须先记录看出谁在装、哪里不清楚，再揭示。' };
        blind.revealed = true;
        return result({ candidates: [...set.candidates.values()].map((row, index) => ({
          ...summary(row, set.base), blindLabel: '盲看 ' + String(index + 1), observation: blind.notes.get(row.id),
        })), unavailableWaitsMs: blind.skipped, directorChoiceRequired: true });
      }
      if (!blind.revealed && action.kind === 'preview') {
        if (action.auditLocation)
          return { ok: false, code: 'INVALID_REQUEST', message: '请先完成匿名盲看并揭示意图，再跳转到观察位置。' };
        const entry = set.candidates.get(action.candidateId);
        const silent = !blind.mode;
        if (!entry || action.shotId !== set.shotIds[0] || !editor.preview(silent ? silentIntentPreview(entry.project) : entry.project, action.shotId))
          return { ok: false, code: 'INVALID_REQUEST', message: '只可播放这个盲看集合内的候选。请先关闭其他预览。' };
        blind.viewed.set(entry.id, entry.version);
        set.previewGeneration = editor.readPreviewGeneration?.();
        return result({ status: 'previewed', candidateId: entry.id, version: entry.version, revision: set.revision,
          ...(set.previewGeneration && { previewGeneration: set.previewGeneration }),
          silent, subtitlesHidden: silent, artisticApproval: false });
      }
      if (action.kind === 'retain' && blind.mode)
        return { ok: false, code: 'INVALID_REQUEST', message: '风格盲比不另存可绕过原评审的草稿；可直接写下理由后采纳。' };
      if (action.kind === 'confirm' || action.kind === 'retain') {
        const entry = set.candidates.get(action.candidateId);
        if (!entry || !reviewed(entry) || (action.kind === 'confirm' && !action.directorNote))
          return { ok: false, code: 'INVALID_REQUEST', message: '只可选用已盲看并记录的确切候选版本；采纳时请由导演写下理由。' };
      }
    } else if (action.kind === 'intent-note' || action.kind === 'intent-reveal') {
      return { ok: false, code: 'INVALID_REQUEST', message: '这不是导演意图排练组。' };
    }
    if (set.assemblyHandRepair && !['compare', 'preview', 'confirm', 'release'].includes(action.kind))
      return { ok: false, code: 'INVALID_REQUEST', message: '场记回填只能独立试看和采纳。' };
    if (set.assemblyHandRepair && action.kind === 'confirm' && !set.assemblyHandPreviewed)
      return { ok: false, code: 'INVALID_REQUEST', message: '场记回填请先试看。' };
    if (set.retainedOrigin?.historicalConflict && !['compare', 'preview', 'retain', 'release'].includes(action.kind))
      return { ok: false, code: 'INVALID_REQUEST', message: '这份冲突留存只用于比较。请从当前工程重新试演后再采纳。' };
    if (set.castingOnly && action.kind !== 'compare' && action.kind !== 'observe' && action.kind !== 'preview' && action.kind !== 'release')
      return { ok: false, code: 'INVALID_REQUEST', message: '试镜只读；通过正式换角工作流再采用。' };
    if (set.castingOnly && set.revision !== editor.current.revision && action.kind !== 'release')
      return { ok: false, code: 'REVISION_CONFLICT', message: '原场已修改，请重新试镜。' };
    const find = (id: string) => {
      const candidate = set.candidates.get(id);
      if (!candidate) throw new Error('Candidate not found in this rehearsal.');
      if (candidate.comicListenerLocal &&
          set.candidates.get(candidate.comicListenerLocal.candidateId)?.version !== candidate.comicListenerLocal.candidateVersion)
        throw new Error('局部候选所依据的完整版本已释放或变化，请重新试演。');
      return candidate;
    };
    function projectWithRetainedImages(candidate: Candidate) {
      const captured = new Map([...candidate.retained?.images ?? [], ...candidate.retained?.audio ?? [], ...candidate.retained?.videos ?? []].map(asset => [asset.id, asset]));
      if (!captured.size) return candidate.project;
      return { ...candidate.project,
        assets: [...candidate.project.assets.filter(asset => !captured.has(asset.id)), ...captured.values()] };
    }
    const repair = set.repair;
    const checkedRepair = (action: 'review' | 'confirm') => {
      const permit = editor.mainRepairBudget;
      return permit?.kind === 'checked' && permit.setId === set.id && permit.action === action && !permit.stopped;
    };
    const allowsRepairAction = ['repair-derive', 'repair-review', 'compare', 'observe', 'preview', 'confirm', 'retain', 'release'];
    if ((repair || set.repairReadOnly) && !allowsRepairAction.includes(action.kind)) {
      return { ok: false, code: 'INVALID_REQUEST', message: '有范围约束的试修不能改走普通派生、提取或合版。' };
    }
    if (set.repairReadOnly && ['repair-derive', 'repair-review', 'confirm'].includes(action.kind)) {
      return { ok: false, code: 'INVALID_REQUEST', message: '重开的试修留存只可回看；不能恢复旧授权。' };
    }
    const repairReceipt = () => ({
      attempts: repair!.attempts, maxAttempts: repair!.scope.maxAttempts,
      elapsedMs: Math.max(0, Date.now() - repair!.started), spentMinor: 0,
      bestCandidateId: repair!.reviewedId, acceptedCandidateId: repair!.accepted,
    });
    const scopedShotIds = set.shotIds;
    const originalAudioIds = set.originalAudioIds;
    function changedMedia(candidate: Candidate): string[] {
      if (!candidate.retained?.images?.length && !candidate.retained?.audio?.length && !candidate.retained?.videos?.length) return [];
      const current = new Map(editor.current.project.assets.map(asset => [asset.id, asset.sha256]));
      const view = projectWithRetainedImages(candidate);
      const scoped = view.shots.filter(shot => scopedShotIds.includes(shot.id));
      const used = new Set(collectExportPreparationMedia({ ...view, shots: scoped }).map(({ asset }) => asset.id));
      const versions = [...candidate.retained.images ?? [], ...candidate.retained.audio ?? [], ...candidate.retained.videos ?? []].filter(asset => {
        if (!used.has(asset.id)) return false;
        if (current.get(asset.id) !== asset.sha256) return true;
        if (asset.kind !== 'video') return false;
        const live = editor.current.project.assets.find(row => row.id === asset.id);
        return live?.kind !== 'video' || stableReceiptJson(live.videoTiming) !== stableReceiptJson(asset.videoTiming);
      }).map(asset => asset.id);
      for (const source of candidate.retained.imageLayerSources ?? []) {
        const actual = editor.current.project.shots.find(shot => shot.id === source.shotId)?.layers.find(layer => layer.id === source.layerId)?.source;
        // The retained manifest describes the preview. Before adoption a replaced
        // layer must still use the original, not the image we are about to apply.
        const binding = candidate.batchArtworkBindings?.find(({ layerId, version }) =>
          layerId === source.layerId && version.shotId === source.shotId && version.after.id === source.assetId);
        const original = binding?.version.before;
        const expectedId = original?.id ?? source.assetId;
        if ((actual?.kind !== 'asset' && actual?.kind !== 'video') || actual.assetId !== expectedId ||
            (original && current.get(expectedId) !== original.sha256)) versions.push(source.assetId);
      }
      return [...new Set(versions)];
    }
    function scopedPreviewAudio(candidate: Candidate, mediaListIncomplete = false) {
      const historicalAudioIds = new Set<string>();
      const liveAudioIds = new Set<string>();
      let historicalAudioUnavailable = mediaListIncomplete;
      const pinned = new Set(candidate.retained?.audio?.map(asset => asset.id));
      const missing = new Set(candidate.retained?.missingAudioIds);
      for (const id of scopedAudioIds(candidate.project, scopedShotIds)) {
        if (originalAudioIds?.has(id)) {
          historicalAudioIds.add(id);
          if (!pinned.has(id) || missing.has(id)) historicalAudioUnavailable = true;
        } else {
          liveAudioIds.add(id);
        }
      }
      return { historicalAudioIds, liveAudioIds, historicalAudioUnavailable };
    }
    const retainedDraft = (candidate: Candidate, changes: RehearsalChange[], draftId: string, beforeConfirmation = false, baseline = editor.current.project,
      historicalConflict = set.retainedOrigin?.historicalConflict === true) => {
      // Scope the capture to assets actually used in the candidate's Shots,
      // not every library item in the Project.
      const formalView = projectWithRetainedImages(candidate);
      const privateScope = candidate.comicListenerOccurrence?.scope;
      const materialized = privateScope && editorialClock(editorialView(formalView, privateScope.sequenceId!)).spans
        .find(row => row.occurrence?.id === privateScope.occurrenceId)?.shot;
      const view = materialized ? { ...formalView, shots: formalView.shots.map(shot => shot.id === materialized.id ? materialized : shot) } : formalView;
      const shots = view.shots.filter(shot => set.shotIds.includes(shot.id));
      const media = collectExportPreparationMedia({ ...view, shots });
      const comic = beforeConfirmation && set.comicChoiceHistory;
      const renderedImages = media.flatMap(({ asset }) => asset.kind === 'image' ? [asset] : []);
      // Preserve the compared source pair even when the adopted edit is silence
      // or visibility; the ordinary frozen-media owner handles exact bytes.
      const comparisonImages = comic ? [comic.artwork.before, comic.artwork.after].flatMap(version =>
        set.base.assets.filter(asset => asset.kind === 'image' && asset.id === version.id && asset.sha256 === version.sha256)) : [];
      const allImages = comic ? [...new Map([...comparisonImages, ...renderedImages].map(asset => [asset.id, asset])).values()]
        .filter(asset => asset.kind === 'image') : renderedImages;
      const allAudio = media.flatMap(({ asset }) => asset.kind === 'audio' && (asset.mimeType === 'audio/mpeg' || asset.mimeType === 'audio/wav') ? [asset] : []);
      const audio = allAudio.slice(0, 128);
      const pinnedAudioIds = new Set(audio.map(asset => asset.id));
      const oldUnfrozen = new Set(candidate.retained?.unfrozenMedia?.filter(asset => asset.kind === 'video').map(asset => asset.id));
      const incompleteOldMedia = (candidate.retained?.unfrozenMediaCount ?? 0) > (candidate.retained?.unfrozenMedia?.length ?? 0);
      const videos = media.flatMap(({ asset }) => asset.kind === 'video' && !oldUnfrozen.has(asset.id) &&
        (!incompleteOldMedia || candidate.retained?.videos?.some(row => row.id === asset.id)) ? [asset] : []).slice(0, 128);
      const pinnedVideoIds = new Set(videos.map(asset => asset.id));
      const unfrozenMedia = media.flatMap(({ asset }) => asset.kind !== 'image' && !pinnedAudioIds.has(asset.id) && !pinnedVideoIds.has(asset.id) ? [{
        id: asset.id, kind: asset.kind, name: asset.name.slice(0, 240),
      }] : []);
      // Required artwork must survive the bounded native media manifest.
      const requiredArtworkIds = candidate.artworkVersions.map(row => row.after.id);
      const required = new Set(requiredArtworkIds);
      const images = (required.size ? [...allImages.filter(asset => required.has(asset.id)),
        ...allImages.filter(asset => !required.has(asset.id))] : allImages).slice(0, 128);
      const assetIds = new Set([...images, ...videos].map(image => image.id));
      const layerSources = imageLayerBindings(shots, assetIds);
      const baselineShots = baseline.shots.filter(shot => set.shotIds.includes(shot.id));
      // Do not turn a large snapshot into a global edit gate. The delta and
      // source references can still be retained, but historical rebuilding
      // across conflicts then needs a smaller retained range.
      const keepBaseline = JSON.stringify(baselineShots).length * 4 <= MAX_REHEARSAL_DRAFT_BYTES / 2;
      const framingBaseline = set.retainedOrigin ? set.retainedOrigin.framingBaseline
        : rehearsalFramingBaseline(set.base, set.shotIds);
      const classified = pathKeys(candidate.followingPaths);
      return RehearsalDraftSchema.parse({
        version: 1, id: draftId, projectId: session.projectId, projectSchemaVersion: editor.current.project.schemaVersion,
        goal: set.goal, label: candidate.label, shotIds: set.shotIds,
        ...(set.scopeOptions.allowSharedDefinitions ? { allowSharedDefinitions: true } : {}),
        ...(set.scopeOptions.allowSharedScenes ? { allowSharedScenes: true } : {}),
        changes: nativeReceiptChanges(changes), source: { candidateId: candidate.id, candidateVersion: candidate.version },
        ...(candidate.followingPaths.length ? {
          followingPaths: changes.filter(change => classified.has(pathKey(change.path))).map(change => change.path),
        } : {}),
        ...(candidate.adoptionGate ? { adoptionGate: candidate.adoptionGate } : {}),
        ...(candidate.retimeBaseline?.length ? { retimeBaseline: candidate.retimeBaseline } : {}),
        ...(keepBaseline ? { baselineShots, ...(historicalConflict ? { historicalConflict: true } : {}) } : {}),
        ...(framingBaseline?.length ? { framingBaseline } : {}),
        ...(images.length ? { images } : {}),
        ...(candidate.artworkVersions.length ? { artworkVersions: candidate.artworkVersions } : {}),
        ...(set.assemblyHandRepair ? { assemblyHandRepair: set.assemblyHandRepair } : {}),
        ...(set.batch || set.explicitBatchArtwork ? { explicitBatchArtwork: true } : {}),
        ...(audio.length ? { audio } : {}),
        ...(videos.length ? { videos } : {}),
        ...(layerSources.length ? { imageLayerSources: layerSources.slice(0, 128) } : {}),
        ...(allImages.length > 128 || layerSources.length > 128 ? { imageManifestTruncated: true } : {}),
        ...(allImages.length > 128 ? { omittedImageCount: allImages.length - images.length } : {}),
        ...(unfrozenMedia.length ? { unfrozenMedia: unfrozenMedia.slice(0, 128), unfrozenMediaCount: unfrozenMedia.length } : {}),
        ...(beforeConfirmation ? { retainedForConfirmation: true } : {}),
        ...(set.liveComicCue ? { liveComicCue: true } : {}),
        ...(beforeConfirmation && candidate.comicListenerTrial && { comicListenerTrial: candidate.comicListenerTrial }),
        ...(beforeConfirmation && candidate.comicListenerEnsemble && { comicListenerEnsemble: candidate.comicListenerEnsemble }),
        ...(beforeConfirmation && candidate.comicListenerOccurrence && { comicListenerOccurrence: candidate.comicListenerOccurrence }),
        ...(beforeConfirmation && candidate.comicListenerLocal && { comicListenerLocal: candidate.comicListenerLocal }),
        ...(comic && { comicChoiceHistory: comic }),
        ...(beforeConfirmation && set.comicLiveArtwork?.has(candidate.id) && { comicLiveArtwork: set.comicLiveArtwork.get(candidate.id) }),
        ...(set.intent?.styleReaction && { styleReaction: set.intent.styleReaction }),
        ...(set.intent?.styleGaze && { styleGaze: set.intent.styleGaze }),
        ...(set.repair || set.repairReadOnly || set.intent?.mode ? { repairReadOnly: true } : {}),
      });
    };
    // A grip proof is tied to the exact native actor and prop geometry.
    // It cannot travel through a retained or recombined generic candidate
    // without that proof; the adopted native action remains editable.
    if (set.ensembleFraming && (!['compare', 'observe', 'preview', 'confirm', 'release'].includes(action.kind) ||
        set.revision !== editor.current.revision && action.kind !== 'release'))
      return { ok: false, code: set.revision !== editor.current.revision ? 'REVISION_CONFLICT' : 'INVALID_REQUEST',
        message: '构图试演仅对当前版本的明确演员和机位帧有效；请整版核对，不拆分或跨版本留存。' };
    if ((set.ensembleGrip || set.ensemblePartner) && !['compare', 'observe', 'preview', 'confirm', 'release'].includes(action.kind))
      return { ok: false, code: 'INVALID_REQUEST', message: '接触与支撑试演请在当前工程整版核对采纳；不拆分或跨版本留存旧求解结果。' };
    if ((set.ensembleGrip || set.ensemblePartner) && set.revision !== editor.current.revision && action.kind !== 'release')
      return { ok: false, code: 'REVISION_CONFLICT', message: '接触与支撑试演的角色或道具可能已变，请重新试演。' };
    if (set.liveComicCue && (action.kind === 'combine' || action.kind === 'derive' || action.kind === 'retain' ||
        action.kind === 'confirm' && action.directorNote))
      return { ok: false, code: 'INVALID_REQUEST', message: '喜剧节拍须整段在当前工程采纳；不拆开切入／恢复，也不生成跨版本草稿或分项导演回执。' };
    if (set.listenerEnsembleTrial && !['comic-listener-local', 'compare', 'observe', 'preview', 'confirm', 'release'].includes(action.kind))
      return { ok: false, code: 'INVALID_REQUEST', message: '多人节拍仅允许实际观察、明确局部重排练与正式采纳。' };
    if (set.comicOccurrenceAccepted && action.kind === 'compare' &&
        action.candidateIds.length === 1 && action.candidateIds[0] === set.comicOccurrenceAccepted.candidateId) {
      const accepted = set.comicOccurrenceAccepted;
      const pin = editor.current.project.editorialSequences?.find(row => row.id === accepted.projection.scope.sequenceId)
        ?.occurrences.find(row => row.id === accepted.projection.scope.occurrenceId)?.takeId;
      return result({ status: 'occurrence-listener-accepted', setId: set.id, ...accepted,
        currentRevision: editor.current.revision, currentPinMatches: pin === accepted.projection.takeId });
    }
    if (set.liveComicCue && set.revision !== editor.current.revision && action.kind !== 'release')
      return { ok: false, code: 'REVISION_CONFLICT', message: '原现场已改动，请重新核对对白和音效后再试演。' };
    switch (action.kind) {
      case 'repair-derive': {
        if (!repair || !repairPermits(repair.scope.tier, 'trial'))
          return { ok: false, code: 'INVALID_REQUEST', message: '当前授权只允许观察或建议，不允许试修。' };
        if (set.revision !== editor.current.revision || action.expectedRevision !== set.revision)
          return { ok: false, code: 'REVISION_CONFLICT', message: '试修范围绑定原修订，请重新选定范围。' };
        const permit = editor.mainRepairBudget;
        const tracked = repair.scope.durableLocalBudget;
        if (tracked && (permit?.kind !== 'reserved' || permit.setId !== set.id))
          return { ok: false, code: 'UNAVAILABLE', message: '没有对应的本地试修次数回执；请重新打开本处。' };
        if (tracked && permit) repair.attempts = Math.max(repair.attempts, permit.consumed);
        if (repair.accepted) return result({ status: 'repair-stopped', reason: 'already-applied', ...repairReceipt() });
        if (!repair.stopped && Date.now() - repair.started >= repair.scope.maxElapsedMs) repair.stopped = 'time-cap';
        if (!tracked && !repair.stopped && repair.attempts >= repair.scope.maxAttempts) repair.stopped = 'attempt-cap';
        if (repair.stopped) return result({ status: 'repair-stopped', setId: set.id, reason: repair.stopped, ...repairReceipt() });
        if ('facePartId' in repair.scope) {
          if (action.attempt.cause !== 'restore-original-face' || permit?.kind !== 'reserved')
            return { ok: false, code: 'INVALID_REQUEST', message: '此试修仅支持恢复已确认的原脸。' };
          const planned = planRehearsalFaceRepair(set.base, repair.scope);
          const curveFingerprint = 'v1:' + bytesToHex(sha256(stableReceiptJson([
            planned.key.id, planned.missing.id, planned.missing.sha256, planned.original.id, planned.original.sha256,
          ])));
          if (permit.curveFingerprints.includes(curveFingerprint)) {
            repair.stopped = 'oscillation';
            return result({ status: 'repair-stopped', setId: set.id, reason: repair.stopped, curveFingerprint, ...repairReceipt() });
          }
          const original = [...set.candidates.values()].find(row => !row.changes.length);
          if (!original) throw new Error('原始演法已释放，请重新打开本处。');
          const candidate = makeCandidate(set, '恢复原脸 · 待正式复看', planned.candidate, []);
          const range = faceRepairCaptureRange(set.base, repair.scope);
          return result({ status: 'repair-candidate', setId: set.id, candidate: summary(candidate, set.base),
            ...(range && { faceComparison: faceRepairComparison(set.id, crypto.randomUUID(), set.revision, repair.scope.shotId,
              range, original, candidate, repair.scope.occurrence) }),
            curveFingerprint, verdict: 'needs-human-review', evidence: { frames: planned.frames, neighborFrames: planned.neighborFrames,
              source: 'verified-native-expression-and-managed-file', pixelImprovementVerified: false, audioListeningVerified: false },
            ...repairReceipt() });
        }
        if (action.attempt.cause === 'restore-original-face')
          return { ok: false, code: 'INVALID_REQUEST', message: '脚部试修不接受脸部换件。' };
        const alternate = action.attempt.cause === 'alternate-support';
        const support = alternate ? repair.scope.alternate : repair.scope.ground;
        if (alternate && (!support || action.attempt.groundLocalYOffset !== undefined))
          return { ok: false, code: 'INVALID_REQUEST', message: '没有授权该替代支点，或在同一候选混用了两种原因。' };
        if (!tracked) repair.attempts++;
        let candidate: Candidate | undefined;
        try {
          candidate = build(set, { label: alternate ? '换支点' : '校地面', operations: [{
            name: 'foot-contact.rehearse', shotId: repair.scope.shotId, markerId: repair.scope.markerId,
            sourceEventId: repair.scope.sourceEventId, footBoneId: repair.scope.footBoneId,
            delayFrames: action.attempt.delayFrames, heelLiftDeg: action.attempt.heelLiftDeg,
            ...(support && { supportLayerId: support.layerId, supportMarkId: support.markId }),
            ...(action.attempt.groundLocalYOffset !== undefined && { groundLocalYOffset: action.attempt.groundLocalYOffset }),
          }] });
          const native = repairNativeDelta(set.base, candidate.project, repair.scope);
          const signature = JSON.stringify(native);
          const fingerprints = tracked ? repair.curveBases?.map(basis =>
            'v1:' + bytesToHex(sha256(stableReceiptJson([basis, native])))) : undefined;
          const curveFingerprint = fingerprints?.[0];
          // A durable reservation contains only settled attempts; an uncertain
          // response still costs one try but cannot prove repeated motion.
          const repeated = tracked ? permit?.kind === 'reserved' &&
            fingerprints?.some(fingerprint => permit.curveFingerprints.includes(fingerprint))
            : repair.observedCurves.has(signature);
          if (repeated || Date.now() - repair.started >= repair.scope.maxElapsedMs) {
            repair.stopped = repeated ? 'oscillation' : 'time-cap';
            set.candidates.delete(candidate.id);
            return result({ status: 'repair-stopped', setId: set.id, reason: repair.stopped,
              ...(repeated && curveFingerprint && { curveFingerprint }), ...repairReceipt() });
          }
          if (!tracked) repair.observedCurves.set(signature, true);
          return result({ status: 'repair-candidate', setId: set.id, candidate: summary(candidate, set.base),
            ...(curveFingerprint && { curveFingerprint }), verdict: 'needs-human-review', ...repairReceipt() });
        } catch (cause) {
          if (candidate) set.candidates.delete(candidate.id);
          if (!(cause instanceof FootContactRehearsalLimit)) throw cause;
          return result({ status: 'repair-no-candidate', message: cause.message, ...repairReceipt() });
        }
      }
      case 'repair-review': {
        if (repair?.scope.durableLocalBudget && !checkedRepair('review'))
          return { ok: false, code: 'UNAVAILABLE', message: '没有对应的本地试修核对回执；请重新打开本处。' };
        if (!repair || !repairPermits(repair.scope.tier, 'trial'))
          return { ok: false, code: 'INVALID_REQUEST', message: '此项没有可审阅的试修。' };
        if (action.expectedRevision !== editor.current.revision || set.revision !== editor.current.revision)
          return { ok: false, code: 'REVISION_CONFLICT', message: '当前工程已变更，请复核。' };
        if (repair.stopped || repair.accepted) return result({ status: 'repair-stopped', reason: repair.stopped ?? 'already-applied', ...repairReceipt() });
        const candidate = find(action.candidateId);
        if (!candidate.changes.length) throw new Error('原版不需要试修判定。');
        if (action.verdict === 'improved') {
          const preview = repair.previewed.get(candidate.id);
          if (preview?.version !== candidate.version || preview.revision !== editor.current.revision) {
            return { ok: false, code: 'INVALID_REQUEST', message: '先用正式预览打开同一候选和修订，再判断改善。' };
          }
          repair.reviewedId = candidate.id;
        } else repair.stopped = action.verdict;
        return result({ status: repair.stopped ? 'repair-stopped' : 'repair-reviewed',
          setId: set.id, candidateId: candidate.id, reason: repair.stopped, role: 'director-judgment', ...repairReceipt() });
      }
      case 'comic-listener-local': {
        if (!set.listenerEnsembleTrial || action.expectedRevision !== set.revision || editor.current.revision !== set.revision)
          return { ok: false, code: 'REVISION_CONFLICT', message: '原多人节拍版本已变化，请重新试演。' };
        const source = set.candidates.get(action.candidateId);
        if (!source?.comicListenerEnsemble || source.comicListenerLocal || source.version !== action.candidateVersion)
          return { ok: false, code: 'REVISION_CONFLICT', message: '选择当前完整多人候选版本。' };
        const declaration = source.comicListenerEnsemble;
        const selected = declaration.members.find(member => member.listenerLayerId === action.listenerLayerId && member.channel === action.channel);
        if (!selected)
          return { ok: false, code: 'INVALID_REQUEST', message: '局部通道须属于刚才实际声明的候选。' };
        const receipt: ComicListenerLocalReceipt = { candidateId: source.id, candidateVersion: source.version,
          listenerLayerId: action.listenerLayerId, channel: action.channel };
        const existing = [...set.candidates.values()].find(candidate =>
          candidate.comicListenerLocal && stableReceiptJson(candidate.comicListenerLocal) === stableReceiptJson(receipt));
        if (existing) return result({ setId: set.id, candidate: summary(existing, set.base) });
        const shotId = set.shotIds[0]!;
        if (set.comicOccurrenceScope) {
          const projection = source.comicListenerOccurrence;
          if (!projection || selected.channel !== 'expression') throw Error('此出场表情未通过检查，保留原版。');
          const original = comicListenerOccurrenceSource(set.base, shotId, projection.scope).span.shot;
          const represented = editorialClock(editorialView(source.project, projection.scope.sequenceId!)).spans
            .find(row => row.occurrence?.id === projection.scope.occurrenceId)?.shot;
          const pair = represented && insertedListenerExpressionPair(original, represented, selected.listenerLayerId);
          if (!pair) throw Error('此人表情未通过检查，保留原版。');
          const changes = source.changes.filter(({ path }) => path[3] && 'id' in path[3] && pair.some(event => event.id === (path[3] as { id: string }).id));
          const localProjection = { ...projection, takeId: crypto.randomUUID() };
          const project = projectComicListenerOccurrence(set.base, shotId, localProjection, changes);
          const label = original.layers.find(row => row.id === selected.listenerLayerId)!.name + ' · 局部整脸换表情';
          const candidate = makeOccurrenceListenerCandidate(set, label, { project, changes, projection: localProjection }, source);
          candidate.comicListenerEnsemble = { ...declaration, members: declaration.members.map(member =>
            member.listenerLayerId === selected.listenerLayerId ? member : { channel: 'none', listenerLayerId: member.listenerLayerId, knowledge: member.knowledge }) };
          candidate.comicListenerLocal = receipt;
          return result({ setId: set.id, candidate: summary(candidate, set.base) });
        }
        const original = set.base.shots.find(row => row.id === shotId)!;
        const actor = original.layers.find(row => row.id === selected.listenerLayerId)!;
        const local: ComicListenerEnsemble = { ...declaration, members: declaration.members.map(member =>
          member.listenerLayerId === selected.listenerLayerId ? member :
            { channel: 'none', listenerLayerId: member.listenerLayerId, knowledge: member.knowledge }) };
        const expressionPair = selected.channel === 'expression'
          ? insertedListenerExpressionPair(original, source.project.shots.find(row => row.id === shotId)!, selected.listenerLayerId) : undefined;
        if (selected.channel === 'expression' && !expressionPair)
          return { ok: false, code: 'INVALID_REQUEST', message: '此人表情未通过实际口型、素材或手修检查，保留原版。' };
        const belongs = ({ path }: RehearsalChange) => {
          const [root, owner, collection, item, property] = path;
          return root && 'field' in root && root.field === 'shots' && owner && 'id' in owner && owner.id === shotId &&
            collection && 'field' in collection && item && 'id' in item &&
            (selected.channel === 'expression'
              ? collection.field === 'timelineEvents' && expressionPair!.some(event => event.id === item.id)
              : selected.channel === 'reaction'
              ? collection.field === 'timelineEvents' && item.id === selected.eventId
              : collection.field === 'layers' && item.id === selected.listenerLayerId &&
                property && 'field' in property && property.field === 'shotMotion');
        };
        const expected = source.changes.filter(belongs);
        const label = actor.name + ' · 局部' + (selected.channel === 'expression' ? '整脸换表情' : selected.channel === 'gaze' ? '眼神' :
          selected.channel === 'head' ? '偏头' : '头部动作');
        let candidate: Candidate;
        if (expressionPair) {
          // Apply only the exact parent-owned two native event changes, reusing
          // the ordinary rehearsal patch guards and stable UUIDs.
          if (expected.length !== 2) return { ok: false, code: 'INVALID_REQUEST', message: '原候选没有独立成对表情事件。' };
          const applied = applyRehearsalChanges(set.base, expected, set.scopeOptions);
          if (applied.conflicts.length) return { ok: false, code: 'INVALID_REQUEST', message: '成对表情与原版冲突，请重新试演。' };
          candidate = makeCandidate(set, label, applied.project, [source]);
        } else {
          // The existing native channel solver must re-establish exactly the
          // same layer or authored event change from the original frozen base.
          candidate = build(set, { label, operations: [
            { name: 'shot.comic-cue', shotId, input: { listenerEnsemble: local } },
          ] });
        }
        if (!candidate.changes.length || candidate.changes.some(change => !belongs(change)) ||
            stableReceiptJson(candidate.changes) !== stableReceiptJson(expected)) {
          set.candidates.delete(candidate.id);
          return { ok: false, code: 'INVALID_REQUEST', message: '原候选此通道无变化或不能独立保持实际结果；保留原版。' };
        }
        candidate.comicListenerEnsemble = local;
        candidate.comicListenerLocal = receipt;
        candidate.parentIds = [source.id];
        return result({ setId: set.id, candidate: summary(candidate, set.base) });
      }
      case 'derive':
        return result({ setId: set.id, candidate: summary(build(set, action.variant, action.candidateId ? find(action.candidateId) : undefined), set.base) });
      case 'compare': {
        let remaining = 64 * 1024;
        return result({ setId: set.id, goal: set.goal, ...(set.comicListenerTrial && { comicListenerTrial: set.comicListenerTrial }), shotIds: set.shotIds, baseRevision: set.revision, currentRevision: editor.current.revision,
          // Read-only recovery for a lost batch receipt. A candidate can be
          // compared again; its uncertain attempt must not be executed again.
          ...(repair && !repair.scope.durableLocalBudget && { repairStatus: {
            ...repairReceipt(), stopped: repair.stopped, candidates: [...set.candidates.values()].map(candidate => summary(candidate, set.base)),
          } }),
          candidates: action.candidateIds.map(id => {
            const candidate = find(id);
            const details = [];
            if (action.includeValues) for (const change of candidate.changes) {
              const receipt = { ...change, ...threeWay(editor.current.project, change) };
              const cost = JSON.stringify(receipt).length * 2;
              if (cost > remaining) continue;
              remaining -= cost;
              details.push(receipt);
            }
            return { ...summary(candidate, set.base), ...(action.includeValues ? { details, omittedDetailCount: candidate.changes.length - details.length } : {}) };
          }) });
      }
      case 'observe': {
        if (set.comicOccurrenceScope && (action.continuous?.editorialSequenceId !== set.comicOccurrenceScope.sequenceId ||
            action.continuous?.editorialOccurrenceId !== set.comicOccurrenceScope.occurrenceId))
          return { ok: false, code: 'INVALID_REQUEST', message: '请观察此次明确选择的出场。' };
        if (action.expectedRevision !== editor.current.revision || set.revision !== editor.current.revision) {
          return { ok: false, code: 'REVISION_CONFLICT', message: 'Rebase the rehearsal on the current revision before rendering candidates.' };
        }
        const index = set.base.shots.findIndex(shot => shot.id === action.shotId);
        const adjacentOriginal = action.continuous && action.candidateIds.length === 1 && action.candidateIds[0] === set.id &&
          index >= 0 && [set.base.shots[index - 1]?.id, set.base.shots[index + 1]?.id].some(id => id && set.shotIds.includes(id));
        if (!set.shotIds.includes(action.shotId) && !adjacentOriginal) {
          return { ok: false, code: 'INVALID_REQUEST', message: 'The Shot is not in this rehearsal.' };
        }
        if (action.continuous?.editorialSequenceId || action.continuous?.projectTimeline) {
          const { editorialSequenceId, editorialReview, startFrame, endFrame } = action.continuous;
          const { audition, range } = rehearsalEditorialObservation(set.base, editorialSequenceId, startFrame, endFrame);
          if (editorialReview) {
            if (!set.shotIds.includes(action.shotId)) return { ok: false, code: 'INVALID_REQUEST', message: '疑点须属于本次排练镜头。' };
            assertEditorialReviewRange(audition, action.shotId, editorialReview, startFrame, endFrame);
          }
          // A selected sequence range may show unedited neighboring Shots
          // as read-only context. The alternative only changes its native scope.
          if (!range.shots.some(shot => shot.id === action.shotId)) {
            return { ok: false, code: 'INVALID_REQUEST', message: '作品选段须包含本次排练的镜头。' };
          }
        }
        if (action.candidateVersions?.some(({ id, version }) =>
          (action.continuous && id === set.id ? 1 : set.candidates.get(id)?.version) !== version)) {
          return { ok: false, code: 'REVISION_CONFLICT', message: 'The proposed candidate version changed. Compare the shortlist again before observation.' };
        }
        if (action.candidateIds.some(id => {
          if (action.continuous && id === set.id) return false;
          const candidate = find(id);
          const retained = candidate.retained;
          return changedMedia(candidate).length > 0 || !!retained?.imageManifestTruncated || !!retained?.unfrozenMediaCount ||
            !!retained?.missingImageIds?.length || !!retained?.missingVideoIds?.length || (!!retained && scopedPreviewAudio(candidate).historicalAudioUnavailable);
        })) {
          return { ok: false, code: 'COMMAND_FAILED', message: 'Use the retained candidate preview for historical media. The live observation uses current source assets.' };
        }
        return result({ status: 'observation-ready', setId: set.id, shotId: action.shotId, revision: set.revision,
          variants: action.candidateIds.map(id => {
            if (action.continuous && id === set.id) {
              return { id, label: '原版', version: 1, changes: [] };
            }
            const { label, version, changes, comicListenerOccurrence } = find(id);
            return { id, label, version, changes, ...(comicListenerOccurrence && { comicListenerOccurrence }) };
          }) });
      }
      case 'combine': {
        if (action.expectedRevision !== undefined && action.expectedRevision !== editor.current.revision) {
          return { ok: false, code: 'REVISION_CONFLICT', message: 'The Project changed. Compare the selections again.' };
        }
        const parents = action.picks.map(pick => find(pick.candidateId));
        const retimeConflicts: RehearsalSelector[][] = [];
        const selectedByPick: Array<{ candidateId: string; changes: RehearsalChange[] }> = action.picks.map((pick, i) => {
          const parent = parents[i]!;
          let matched: RehearsalChange[];
          if (pick.paths?.length) {
            matched = pick.paths.map(path => {
              const match = parent.changes.find(change => JSON.stringify(change.path) === JSON.stringify(path));
              if (!match) throw new Error('Choose an actual change path from the candidate comparison receipt.');
              return match;
            });
          } else if (pick.scope) {
            matched = parent.changes.filter(change => matchesRehearsalChangeScope(change, pick.scope!, { base: set.base, candidate: parent.project }));
            if (!matched.length) throw new Error('No candidate changes matched the requested combine scope.');
          } else {
            throw new Error('Each pick requires paths or a scope selector.');
          }
          // A settled stamp certifies the complete follow result. A split
          // pick must not carry that stamp while dropping the linked effects.
          // Picking only the directly edited driver is safe: the formal
          // planner recomputes its followers once on the composed result.
          const followed = pathKeys(parent.followingPaths);
          const selectedKeys = changeKeys(matched);
          const partialFollowShots = new Set(matched.flatMap(change => {
            if (!followed.has(pathKey(change.path))) return [];
            const shot = change.path[1];
            if (!shot || !('id' in shot)) return [];
            const isInShot = (path: RehearsalSelector[]) => {
              const owner = path[1];
              return owner && 'id' in owner && owner.id === shot.id;
            };
            const fullFollow = parent.followingPaths.every(path => !isInShot(path) || selectedKeys.has(pathKey(path)));
            const directInShot = matched.filter(entry => isInShot(entry.path) && !followed.has(pathKey(entry.path)));
            const before = set.base.shots.find(row => row.id === shot.id);
            const after = parent.project.shots.find(row => row.id === shot.id);
            const markers = (after?.effectCues ?? []).flatMap(cue => {
              const prior = before?.effectCues?.find(row => row.id === cue.id);
              return cue.driver.kind === 'marker' && prior && cue.lastDriverMs !== prior.lastDriverMs ? [cue.driver.id] : [];
            });
            const hasDriver = markers.length ? markers.every(id => directInShot.some(({ path }) => {
              const collection = path[2], member = path[3];
              return collection && 'field' in collection && collection.field === 'timelineMarkers' &&
                (!member || ('id' in member && member.id === id));
            })) : directInShot.some(({ path }) => {
              const collection = path[2];
              return collection && 'field' in collection &&
                ['timelineMarkers', 'timelineEvents', 'dialogues', 'dialogueAnchors', 'audioClips'].includes(collection.field);
            });
            return !fullFollow || !hasDriver ? [shot.id] : [];
          }));
          if (partialFollowShots.size) {
            matched = matched.filter(change => {
              const owner = change.path[1];
              if (!owner || !('id' in owner) || !partialFollowShots.has(owner.id) || !followed.has(pathKey(change.path))) return true;
              retimeConflicts.push(change.path);
              return false;
            });
          }
          const selected = new Set(matched);
          const partialBundles = new Set<string>();
          for (const change of matched) {
            const bundle = change.retimeBundle;
            if (bundle && parent.changes.some(member => member.retimeBundle === bundle && !selected.has(member))) {
              partialBundles.add(bundle);
            }
          }
          if (partialBundles.size) {
            for (const member of parent.changes) {
              if (member.retimeBundle && partialBundles.has(member.retimeBundle)) retimeConflicts.push(member.path);
            }
            matched = matched.filter(change => !change.retimeBundle || !partialBundles.has(change.retimeBundle));
          }
          matched = matched.map(change => ({ ...change, sources: change.sources ?? [{
            candidateId: parent.id, candidateVersion: parent.version, label: parent.label, path: change.path,
          }] }));
          const retimed = retimeRehearsalChanges(matched, pick.retime ?? {}, { base: set.base, candidate: parent.project });
          const bundles = new Map<string, string>();
          matched = retimed.changes.map(change => {
            if (!change.retimeBundle) return change;
            const id = bundles.get(change.retimeBundle) ?? crypto.randomUUID();
            bundles.set(change.retimeBundle, id);
            return { ...change, retimeBundle: id };
          });
          retimeConflicts.push(...retimed.conflicts);
          return { candidateId: parent.id, changes: matched };
        });

        // Detect and resolve overlapping change paths across picks.
        const resolutionMap = new Map(
          (action.resolutions ?? []).map(item => [JSON.stringify(item.path), item.winnerCandidateId]),
        );
        const byPath = new Map<string, Array<{ candidateId: string; change: RehearsalChange }>>();
        for (const group of selectedByPick) {
          for (const change of group.changes) {
            const key = JSON.stringify(change.path);
            const entries = byPath.get(key) ?? [];
            entries.push({ candidateId: group.candidateId, change });
            byPath.set(key, entries);
          }
        }

        const policy = action.conflictPolicy ?? 'report';
        let resolvedChanges: RehearsalChange[] = [];
        const overlapConflictPaths: RehearsalSelector[][] = [];
        const conflictDetails: Array<{
          path: RehearsalSelector[];
          candidates: Array<{ candidateId: string; before: unknown; after: unknown }>;
        }> = [];
        const resolvedConflicts: Array<{ path: RehearsalSelector[]; winnerCandidateId: string; policy: string }> = [];
        const skippedConflicts: RehearsalSelector[][] = policy === 'skip-conflicts' ? [...retimeConflicts] : [];
        if (policy !== 'skip-conflicts') overlapConflictPaths.push(...retimeConflicts);

        for (const [key, entries] of byPath) {
          if (entries.length === 1) {
            resolvedChanges.push(entries[0]!.change);
            continue;
          }
          const distinctValues = new Set(entries.map(item => JSON.stringify(item.change.after)));
          if (distinctValues.size === 1) {
            resolvedChanges.push(entries[0]!.change);
            continue;
          }
          const explicitWinner = resolutionMap.get(key);
          if (explicitWinner) {
            const chosen = entries.find(item => item.candidateId === explicitWinner);
            if (!chosen) throw new Error('Conflict resolution winnerCandidateId does not match any conflicting pick.');
            resolvedChanges.push(chosen.change);
            resolvedConflicts.push({ path: chosen.change.path, winnerCandidateId: explicitWinner, policy: 'explicit' });
            continue;
          }
          if (policy === 'prefer-first') {
            resolvedChanges.push(entries[0]!.change);
            resolvedConflicts.push({ path: entries[0]!.change.path, winnerCandidateId: entries[0]!.candidateId, policy });
          } else if (policy === 'prefer-last') {
            const last = entries.at(-1)!;
            resolvedChanges.push(last.change);
            resolvedConflicts.push({ path: last.change.path, winnerCandidateId: last.candidateId, policy });
          } else {
            const target = policy === 'skip-conflicts' ? skippedConflicts : overlapConflictPaths;
            target.push(entries[0]!.change.path);
            conflictDetails.push({
              path: entries[0]!.change.path,
              candidates: entries.map(item => ({ candidateId: item.candidateId, before: item.change.before, after: item.change.after })),
            });
          }
        }

        // Different Event IDs can still collide on an exclusive authoring range.
        // Compare actual transformed intervals, not their ID keys.
        const blocked = new Set<RehearsalChange>();
        const interval = (change: RehearsalChange) => {
          const collection = change.path[2], shot = change.path[1], value = change.after;
          if (!collection || !('field' in collection) || collection.field !== 'timelineEvents' ||
              !shot || !('id' in shot) || !value || typeof value !== 'object' || !('type' in value)) return undefined;
          return { shot: shot.id, value };
        };
        const intervals = resolvedChanges.flatMap(change => {
          const span = interval(change);
          return span ? [{ change, span }] : [];
        });
        for (const [i, left] of intervals.entries()) {
          for (const right of intervals.slice(i + 1)) {
            if ((policy === 'prefer-first' || policy === 'prefer-last') && (blocked.has(left.change) || blocked.has(right.change))) continue;
            const { span: a } = left, { span: b } = right;
            if (a.shot !== b.shot || !rehearsalEventsConflict(set.base, a.shot, a.value, b.value)) continue;
            const candidates = [left.change, right.change].map(change => ({
              candidateId: byPath.get(JSON.stringify(change.path))?.find(entry => entry.change === change)?.candidateId ?? '',
              before: change.before, after: change.after,
            }));
            const leftWinner = resolutionMap.get(JSON.stringify(left.change.path));
            const rightWinner = resolutionMap.get(JSON.stringify(right.change.path));
            const explicit = leftWinner ?? rightWinner;
            const index = explicit ? candidates.findIndex(candidate => candidate.candidateId === explicit) :
              policy === 'prefer-first' ? 0 : policy === 'prefer-last' ? 1 : -1;
            if (index >= 0) {
              const winner = index === 0 ? left : right, loser = index === 0 ? right : left;
              blocked.add(loser.change);
              resolvedConflicts.push({ path: loser.change.path, winnerCandidateId: candidates[index]!.candidateId, policy: explicit ? 'explicit' : policy });
              if (winner === right) break;
            } else {
              blocked.add(left.change);
              blocked.add(right.change);
              const target = policy === 'skip-conflicts' ? skippedConflicts : overlapConflictPaths;
              target.push(left.change.path, right.change.path);
              conflictDetails.push({ path: right.change.path, candidates });
            }
          }
        }
        const bundles = new Map<string, RehearsalChange[]>();
        for (const pick of selectedByPick) for (const change of pick.changes) {
          if (change.retimeBundle) {
            const pair = bundles.get(change.retimeBundle) ?? [];
            pair.push(change);
            bundles.set(change.retimeBundle, pair);
          }
        }
        const resolvedSet = new Set(resolvedChanges);
        for (const pair of bundles.values()) {
          if (pair.some(change => !resolvedSet.has(change) || blocked.has(change))) {
            for (const change of pair) if (!blocked.has(change)) {
              blocked.add(change);
              skippedConflicts.push(change.path);
            }
          }
        }
        resolvedChanges = resolvedChanges.filter(change => !blocked.has(change));

        if (overlapConflictPaths.length > 0) {
          return result({
            status: 'conflict',
            conflicts: overlapConflictPaths,
            conflictDetails,
            nonConflictingCount: resolvedChanges.length,
          });
        }

        const apply = () => applyRehearsalChanges(set.base, resolvedChanges, {
          ...set.scopeOptions,
          skipConflicts: policy === 'skip-conflicts',
        });
        let combined = apply();
        if (policy === 'skip-conflicts' && combined.conflicts.length) {
          const applied = new Set(combined.appliedPaths?.map(path => JSON.stringify(path)));
          const incomplete = new Set<string>();
          for (const change of resolvedChanges) {
            if (change.retimeBundle && !applied.has(JSON.stringify(change.path))) incomplete.add(change.retimeBundle);
          }
          if (incomplete.size) {
            resolvedChanges = resolvedChanges.filter(change => {
              if (!change.retimeBundle || !incomplete.has(change.retimeBundle)) return true;
              skippedConflicts.push(change.path);
              return false;
            });
            combined = apply();
          }
        }
        if (combined.conflicts.length && policy !== 'skip-conflicts') {
          return result({ status: 'conflict', conflicts: combined.conflicts });
        }
        // Keep an archival projection for replaying the pick. Check independently
        // against the current Project before admitting any candidate for adoption.
        // A historical candidate with mismatched media continues to use its
        // frozen image/audio; normal confirm will reject that mismatch.
        const live = editor.current.project;
        // A resumed draft keeps its historical view by default. An explicit
        // partial merge must also skip conflicts with current unsaved edits.
        if (live !== set.base && (!set.retainedOrigin || policy === 'skip-conflicts')) {
          const onLive = () => applyRehearsalChanges(live, resolvedChanges, set.scopeOptions);
          let planned = onLive();
          if (policy === 'skip-conflicts') {
            while (planned.conflicts.length && resolvedChanges.length) {
              const conflicts = new Set(planned.conflicts.map(path => JSON.stringify(path)));
              const removed = resolvedChanges.filter(change => conflicts.has(JSON.stringify(change.path)));
              if (!removed.length) break;
              const removedBundles = new Set(removed.flatMap(change => change.retimeBundle ? [change.retimeBundle] : []));
              resolvedChanges = resolvedChanges.filter(change => {
                if (!removed.includes(change) && !(change.retimeBundle && removedBundles.has(change.retimeBundle))) return true;
                skippedConflicts.push(change.path);
                return false;
              });
              planned = onLive();
            }
            combined = apply();
          }
          if (planned.conflicts.length || combined.conflicts.length) {
            const conflicts = planned.conflicts.length ? planned.conflicts : combined.conflicts;
            const paths = new Set(conflicts.map(path => JSON.stringify(path)));
            return result({ status: 'conflict', conflicts,
              currentConflicts: resolvedChanges.filter(change => paths.has(JSON.stringify(change.path))).map(change => threeWay(live, change)) });
          }
          // 'Already present' is not an adoption. Keep its old variant but do
          // not include that path in the new candidate's authored selection.
          const actual = rehearsalChanges(live, planned.project, set.shotIds, set.scopeOptions);
          const adoptedPaths = new Set(actual.map(change => JSON.stringify(change.path)));
          // A moved owner can express a finer-grained result; keep the whole
          // authorized owner/bundle where any of its effective edits remains.
          const meaningful = (change: RehearsalChange) => {
            if (adoptedPaths.has(JSON.stringify(change.path))) return true;
            return actual.some(row => JSON.stringify(row.path.slice(0, change.path.length)) === JSON.stringify(change.path));
          };
          const activeBundles = new Set(resolvedChanges.flatMap(change => change.retimeBundle && meaningful(change) ? [change.retimeBundle] : []));
          resolvedChanges = resolvedChanges.filter(change => meaningful(change) || (change.retimeBundle && activeBundles.has(change.retimeBundle)));
          combined = apply();
        }
        if (combined.conflicts.length) return result({ status: 'conflict', conflicts: combined.conflicts });
        const validated = ProjectSchema.parse(combined.project);
        const attributed = resolvedChanges.map(change => {
          const peers = byPath.get(JSON.stringify(change.path)) ?? [];
          const sources = peers.filter(peer => JSON.stringify(peer.change.after) === JSON.stringify(change.after))
            .flatMap(peer => peer.change.sources ?? []);
          return { ...change, sources: [...new Map(sources.map(source => [JSON.stringify(source), source])).values()].slice(0, 32) };
        });
        const followedByParent = new Map(parents.map(parent => [parent.id, pathKeys(parent.followingPaths)]));
        const inherited = new Set<string>();
        for (const change of resolvedChanges) {
          const key = pathKey(change.path);
          const entries = byPath.get(key) ?? [];
          const sources = entries.filter(entry => JSON.stringify(entry.change.after) === JSON.stringify(change.after));
          if (sources.length && sources.every(entry => followedByParent.get(entry.candidateId)?.has(key))) inherited.add(key);
        }
        const settled = followEffectCues(set.base, validated);
        for (const change of rehearsalChanges(validated, settled, set.shotIds, set.scopeOptions)) inherited.add(pathKey(change.path));
        const created = makeCandidate(set, action.label, settled, parents, attributed, true, inherited);
        // A resumed set can still combine and retain a historical performance.
        // Keep that view unmodified, but tell clients when it cannot be adopted.
        const active = set.retainedOrigin && applyRehearsalChanges(live, created.changes, set.scopeOptions);
        const divergence = active ? [...active.conflicts, ...(!active.conflicts.length
          ? rehearsalSharedSceneDependencyConflicts(set.base, live, active.project) : [])] : [];
        const divergedPaths = new Set(divergence.map(path => JSON.stringify(path)));
        const mediaChangedIds = set.retainedOrigin ? changedMedia(created) : [];
        const historicalOnly = divergence.length > 0 || mediaChangedIds.length > 0;
        const alreadyPresent = active && !historicalOnly && active.project === live;
        return result({
          setId: set.id,
          candidate: { ...summary(created, set.base), ...(historicalOnly ? { historicalOnly: true } : alreadyPresent ? { alreadyPresent: true } : {}) },
          ...(active ? { historicalOnly, ...(historicalOnly ? { conflicts: divergence, mediaChangedIds,
            currentConflicts: created.changes.filter(change => divergedPaths.has(JSON.stringify(change.path)))
              .map(change => threeWay(live, change)) } :
            alreadyPresent ? { alreadyPresent: true } : {}) } : {}),
          appliedCount: combined.appliedPaths?.length ?? resolvedChanges.length,
          ...(resolvedConflicts.length ? { resolvedConflicts } : {}),
          ...(skippedConflicts.length || combined.conflicts.length ? {
            skippedConflicts: [...skippedConflicts, ...combined.conflicts],
            ...(conflictDetails.length ? { conflictDetails } : {}),
          } : {}),
        });
      }
      case 'preview': {
        if (set.soundTrial && !editor.readPreviewGeneration)
          return { ok: false, code: 'UNAVAILABLE', message: '当前播放器无法核对试听状态，暂不能安全试听。' };
        if (set.soundTrial && editor.readPreviewGeneration?.() !== undefined)
          return { ok: false, code: 'INVALID_REQUEST', message: '请先关闭当前试听或预览窗口，再切换响点方案。' };
        const candidate = find(action.candidateId);
        const liveCandidate = action.currentCandidate;
        if (set.assetReplacement && !liveCandidate) return { ok: false, code: 'INVALID_REQUEST', message: '换源须预览同一工程修订与确切候选版本。' };
        if (candidate.comicListenerLocal && (!liveCandidate ||
            set.candidates.get(candidate.comicListenerLocal.candidateId)?.version !== candidate.comicListenerLocal.candidateVersion))
          return { ok: false, code: 'INVALID_REQUEST', message: '局部候选须从当前完整候选版本实际原速试听。' };
        if (liveCandidate && (liveCandidate.revision !== editor.current.revision || liveCandidate.revision !== set.revision ||
            liveCandidate.version !== candidate.version))
          return { ok: false, code: 'REVISION_CONFLICT', message: '候选或工程版本已变化，请重新试排。' };
        if (set.comicOccurrenceScope) {
          const scope = set.comicOccurrenceScope;
          if (!liveCandidate || action.auditLocation || action.shotId !== set.shotIds[0] ||
              editor.readPreviewGeneration?.() !== undefined) throw Error('须在当前候选关闭其他窗口后回看指定出场。');
          const declarations = [...set.candidates.values()].filter(row => row.comicListenerEnsemble && !row.comicListenerLocal)
            .map(row => row.comicListenerEnsemble!);
          const context = comicListenerOccurrenceObservation(set.base, action.shotId, declarations);
          if (!context) throw Error('原速试听范围不可核对。');
          const view = editorialView(candidate.project, scope.sequenceId!);
          const span = editorialClock(view).spans.find(row => row.occurrence?.id === scope.occurrenceId);
          if (!span) throw Error('无法打开确切出场试听。');
          const window = { startMs: editorialTimeForSource(span, context.fromMs), endMs: editorialTimeForSource(span, context.toMs) };
          const alternatives = [...set.candidates.values()].filter(row => row === candidate ||
            !row.comicListenerEnsemble || (!candidate.comicListenerLocal && !row.comicListenerLocal));
          const audition: OccurrenceSoundAuditionPlan = { kind: 'listener-expression', initialTakeId: candidate.id, window,
            reason: '本次出场反应', variants: alternatives.map(row => ({ id: row.id, label: row.label,
              project: editorialView(row.project, scope.sequenceId!) })) };
          if (!editor.preview(view, action.shotId, undefined, 'project', window.startMs, true, audition))
            throw Error('无法打开确切出场试听。');
          candidate.localListenerPreviewed = true;
          set.previewGeneration = editor.readPreviewGeneration?.();
          return result({ status: 'previewed', candidateId: candidate.id, version: candidate.version, shotId: action.shotId,
            previewGeneration: set.previewGeneration, revision: set.revision });
        }
        const retained = candidate.retained;
        const imageIds = new Set(retained?.images?.map(image => image.id));
        const rebased = candidate.combined && !retained
          ? applyRehearsalChanges(editor.current.project, candidate.changes, set.scopeOptions) : undefined;
        const shown = rebased && !rebased.conflicts.length ? { ...candidate, project: ProjectSchema.parse(rebased.project) } : candidate;
        const view = projectWithRetainedImages(shown);
        const unavailable = new Set(retained?.unfrozenMedia?.map(asset => asset.id));
        const mediaListIncomplete = (retained?.unfrozenMediaCount ?? 0) > unavailable.size;
        const videoIds = new Set(retained?.videos?.map(asset => asset.id));
        const missingVideos = new Set(retained?.missingVideoIds ?? []);
        const historicalVideoUnavailable = mediaListIncomplete || missingVideos.size > 0 || retained?.unfrozenMedia?.some(asset => asset.kind === 'video') === true;
        const preview = historicalVideoUnavailable ? { ...view,
          assets: view.assets.filter(asset => asset.kind !== 'video' || (videoIds.has(asset.id) && !missingVideos.has(asset.id)) || (!mediaListIncomplete && !unavailable.has(asset.id) && !missingVideos.has(asset.id))),
        } : view;
        const artworkReview = [...set.candidates.values()].some(row => row.artworkVersions.length > 0);
        if (action.auditLocation) {
          const location = action.auditLocation;
          if (location.revision !== editor.current.revision || set.revision !== location.revision) {
            return { ok: false, code: 'REVISION_CONFLICT', message: '观察版本已变化，请重新观察该候选。' };
          }
          const shot = preview.shots.find(row => row.id === action.shotId);
          if (!shot || auditBoneLocation(preview, shot, location) === 'unavailable' || location.timeMs >= shot.durationMs || location.layerIds.some(id => !shot.layers.some(row => row.id === id)) ||
              (location.clipId && !shot.audioClips.some(row => row.id === location.clipId)) ||
              (location.source && !matchesAuditNoteSource(shot, location.timeMs, location.source, location.layerIds[0]))) {
            return { ok: false, code: 'COMMAND_FAILED', message: '该候选中没有相同的帧或对象，请重新观察。' };
          }
        }
        if (!set.shotIds.includes(action.shotId) || !editor.preview(preview, action.shotId, retained ? {
          draftId: retained.id, revision: editor.current.revision, session, imageIds, videoIds,
          ...scopedPreviewAudio(candidate, mediaListIncomplete),
          unlistedImagesUnavailable: retained.imageManifestTruncated === true, historicalVideoUnavailable,
        } : undefined, artworkReview || liveCandidate ? 'shot' : undefined, action.auditLocation?.timeMs, liveCandidate ? true : undefined)) {
          return { ok: false, code: 'COMMAND_FAILED', message: 'Select a Shot in this rehearsal and close any existing preview first.' };
        }
        if (candidate.comicListenerLocal && !action.auditLocation) candidate.localListenerPreviewed = true;
        set.previewGeneration = editor.readPreviewGeneration?.();
        if (!action.auditLocation) set.voiceAudition?.previewed.add(candidate.id);
        if (set.assemblyHandRepair && set.revision === editor.current.revision) set.assemblyHandPreviewed = true;
        if (!action.auditLocation && repair && set.revision === editor.current.revision && action.shotId === repair.scope.shotId && candidate.changes.length) {
          repair.previewed.set(candidate.id, { version: candidate.version, revision: editor.current.revision });
        }
        return result({ status: 'previewed', candidateId: candidate.id, version: candidate.version, shotId: action.shotId,
          revision: editor.current.revision, previewGeneration: set.previewGeneration,
          ...(candidate.comicListenerTrial && { comicListenerTrial: candidate.comicListenerTrial }),
          ...(candidate.comicListenerEnsemble && { comicListenerEnsemble: candidate.comicListenerEnsemble }),
          ...(candidate.comicListenerLocal && { comicListenerLocal: candidate.comicListenerLocal }), ...(action.auditLocation ? { auditLocation: action.auditLocation } : {}),
          ...(retained ? retainedRehearsalCoverage(retained) : {}) });
      }
      case 'retain': {
        if (action.expectedRevision !== editor.current.revision) return { ok: false, code: 'REVISION_CONFLICT', message: 'Read the current Project revision.' };
        const candidate = find(action.candidateId);
        const current = editor.current.project;
        // A branch from a retained version is archival, not a mutation of
        // the newer edit. Keep its original baseline even when those edits
        // would make formal confirmation conflict.
        const historical = candidate.retained?.baselineShots !== undefined;
        // The preview owns the image binding even before the first retain.
        // Rebase unrelated edits on the live Shot, then apply any explicit
        // source edits to the original binding, never to a replacement image.
        let baseline = historical ? set.base : current;
        if (!historical && current !== set.base) {
          const images = new Set(set.base.assets.filter(asset => asset.kind === 'image' || asset.kind === 'video').map(asset => asset.id));
          const sources = imageLayerBindings(set.base.shots.filter(shot => set.shotIds.includes(shot.id)), images);
          if (sources.length) baseline = restoreRetainedImageBindings(current, current, sources).base;
        }
        const anchored = historical ? { project: candidate.project, conflicts: [] } :
          applyRehearsalChanges(baseline, candidate.changes, { requireSemanticBaseline: true, ...set.scopeOptions });
        const framingReview = anchored.conflicts.length || set.retainedOrigin ? []
          : rehearsalFramingContextConflicts(set.base, current, anchored.project, set.shotIds);
        if (anchored.conflicts.length || framingReview.length) {
          // A conflict never rebases into the saved draft. Capture the actual
          // authored candidate and before-state, not the partially edited live
          // Project. An archive must not regain confirmation authority.
          const canArchive = !set.scopeOptions.allowSharedDefinitions && !set.scopeOptions.allowSharedScenes;
          if (canArchive && candidate.changes.length) {
            const archived = retainedDraft(candidate, candidate.changes, action.draftId ?? crypto.randomUUID(), false, set.base, true);
            if (archived.historicalConflict) {
              return result({ status: 'draft-ready', retainedDraft: archived, revision: editor.current.revision });
            }
          }
          return result({ status: 'conflict', conflicts: anchored.conflicts,
            reason: framingReview.length ? 'framing-context-changed' : 'historical-context-unavailable',
            shotIds: framingReview, candidateId: candidate.id, revision: editor.current.revision,
            message: '当前工程有并行修改，且无法保留完整原镜。正式工程未改动。' });
        }
        const changes = withSources(rehearsalChanges(baseline, anchored.project, set.shotIds, set.scopeOptions), candidate.changes);
        if (!changes.length) return result({ status: 'nothing-to-retain', revision: editor.current.revision });
        const draft = retainedDraft(candidate, changes, action.draftId ?? crypto.randomUUID(), false, baseline);
        if (historical && !draft.baselineShots) return result({ status: 'conflict', reason: 'historical-context-unavailable',
          message: 'The historical branch cannot be retained without its scoped before-state.', revision: editor.current.revision });
        return result({ status: 'draft-ready', retainedDraft: draft, revision: editor.current.revision });
      }
      case 'confirm': {
        if (set.assemblyHandRepair && !editor.prepareConfirmation && !editor.confirmationId)
          return { ok: false, code: 'UNAVAILABLE', message: '场记回填须经主进程重新核对原记录和许可。' };
        if (repair?.scope.durableLocalBudget && !editor.prepareConfirmation && !checkedRepair('confirm'))
          return { ok: false, code: 'UNAVAILABLE', message: '没有对应的本地试修核对回执；没有采纳候选。' };
        if (action.expectedRevision !== editor.current.revision) return { ok: false, code: 'REVISION_CONFLICT', message: 'Read the current Project revision.' };
        const prepared = set.candidates.get(action.candidateId);
        if (editor.confirmationId && (!prepared || preparedConfirmations.get(prepared) !== editor.confirmationId)) {
          return { ok: false, code: 'REVISION_CONFLICT', message: 'The prepared rehearsal changed. Review the current candidate before confirming.' };
        }
        const candidate = prepared ?? find(action.candidateId);
        if (candidate.comicListenerLocal && (!candidate.localListenerPreviewed || action.acceptPartialMedia ||
            set.candidates.get(candidate.comicListenerLocal.candidateId)?.version !== candidate.comicListenerLocal.candidateVersion))
          return { ok: false, code: 'INVALID_REQUEST', message: '局部候选须先实际原速试听，原候选与来源版本仍须有效。' };
        if (set.assetReplacement && !editor.prepareConfirmation && !editor.confirmationId)
          return { ok: false, code: 'UNAVAILABLE', message: '换源采纳须由正式主进程核对真实画稿。' };
        const current = set.privateStyle ? set.base : editor.current.project;
        if (set.comicOccurrenceScope) {
          const projection = candidate.comicListenerOccurrence;
          if (!projection || !candidate.localListenerPreviewed || action.acceptPartialMedia || action.reviewOccurrence || action.adoption ||
              set.base !== current || set.revision !== editor.current.revision || editor.readPreviewGeneration?.() !== undefined)
            throw Error('先回看确切候选并关闭窗口，当前出场与原版本须一致；不采纳旧候选。');
          const shotId = set.shotIds[0]!;
          const verified = projectComicListenerOccurrence(current, shotId, projection, candidate.changes);
          if (stableReceiptJson(verified) !== stableReceiptJson(candidate.project)) throw Error('候选演法已变化。');
          if (editor.prepareConfirmation) {
            const confirmationId = preparedConfirmations.get(candidate) ?? crypto.randomUUID();
            preparedConfirmations.set(candidate, confirmationId);
            return result({ status: 'confirmation-draft-ready', candidateId: candidate.id, revision: set.revision, confirmationId,
              retainedDraft: retainedDraft(candidate, candidate.changes, candidate.id, true,
                comicListenerOccurrenceSource(current, shotId, projection.scope).source) });
          }
          const revision = editor.commit(candidate.project, '仅采纳本次出场反应');
          set.comicOccurrenceAccepted = { candidateId: candidate.id, projection, revision };
          return result({ status: 'confirmed', candidateId: candidate.id, changed: true, revision,
            comicListenerEnsemble: candidate.comicListenerEnsemble, comicListenerLocal: candidate.comicListenerLocal,
            comicListenerOccurrence: projection });
        }
        if (set.sequence?.mixed && (set.revision !== editor.current.revision || !set.sequence.media))
          return result({ status: 'conflict', revision: editor.current.revision, message: '混合续排基准已变，请重新续排。' });
        // A policy that matches the old state may not produce a native diff;
        // never let later changes to that unchanged dependency slip through.
        if (candidate.retimeBaseline?.some(({ shotId, digest }) =>
          retimeShotDigest(current, shotId) !== digest || current.shotFinals?.some(row => row.shotId === shotId))) {
          return result({ status: 'conflict', revision: editor.current.revision,
            message: '移拍所依据的镜头或声音关系已变，请从当前镜头重新试演。' });
        }
        if (repair && 'facePartId' in repair.scope) {
          const checked = editor.mainRepairBudget?.kind === 'checked' && editor.mainRepairBudget.verifiedFace;
          if (!repair.scope.allowVerifiedRestore || !action.repairApproval || !action.faceComparisonJobId ||
              !candidate.changes.length || repair.accepted || repair.stopped || set.revision !== editor.current.revision ||
              Date.now() - repair.started >= repair.scope.maxElapsedMs ||
              !editor.prepareConfirmation && (!editor.confirmationId || !checked || checked.jobId !== action.faceComparisonJobId ||
                checked.candidateId !== candidate.id || checked.version !== candidate.version))
            return result({ status: 'repair-authorization-required', ...repairReceipt(),
              message: '须先明确授权并核验同一原脸、邻帧和声音，保留候选供复看。' });
        } else if (repair && (!repairPermits(repair.scope.tier, 'local') || !action.repairApproval ||
            repair.reviewedId !== candidate.id || repair.previewed.get(candidate.id)?.version !== candidate.version ||
            repair.previewed.get(candidate.id)?.revision !== editor.current.revision || repair.accepted || repair.stopped ||
            set.revision !== editor.current.revision || Date.now() - repair.started >= repair.scope.maxElapsedMs)) {
          return result({ status: 'repair-authorization-required', ...repairReceipt(),
            message: '试修须仍在同一授权窗口，由导演审阅改善后明确采纳；没有绕过正式留存。' });
        }
        if (candidate.artworkVersions.length && (set.revision !== editor.current.revision ||
            current.shots.some(shot => candidate.changes.some(({ path: [, owner] }) => owner && 'id' in owner &&
              owner.id === shot.id) && artworkReturnShotBlock(current, shot)))) {
          return result({ status: 'conflict', revision: editor.current.revision, message: '画稿试演的镜头范围已变化，请重新预演。' });
        }
        const mediaChangedIds = changedMedia(candidate);
        if (mediaChangedIds.length) return result({ status: 'conflict', revision: editor.current.revision, mediaChangedIds,
          message: 'Source media changed after retention. Review the candidate with the current media before committing it.' });
        const rebased = applyRehearsalChanges(current, candidate.changes, set.scopeOptions);
        if (rebased.conflicts.length) return result({ status: 'conflict', conflicts: rebased.conflicts, revision: editor.current.revision });
        const framingReview = rehearsalFramingContextConflicts(set.base, current, rebased.project, set.shotIds,
          set.retainedOrigin ? set.retainedOrigin.framingBaseline ?? [] : undefined);
        if (framingReview.length) return result({ status: 'conflict', reason: 'framing-context-changed',
          shotIds: framingReview, candidateId: candidate.id, revision: editor.current.revision,
          message: '同一镜头的表情和机位已有并行变更。保留旧候选用于比较，从当前版本重新试演后再决定是否采纳。' });
        const locks = set.batch?.lockedPaths ?? set.crossBatchLocks;
        if (locks) {
          const conflicts = changedRehearsalLocks(current, rebased.project, locks);
          if (conflicts.length) return result({ status: 'conflict', conflicts, revision: editor.current.revision,
            message: '采纳会改动导演锁定的内容。' });
        }
        if (repair && !('facePartId' in repair.scope)) repairNativeDelta(current, rebased.project, repair.scope);
        const dependencyConflicts = rehearsalSharedSceneDependencyConflicts(set.base, current, rebased.project);
        if (dependencyConflicts.length) return result({
          status: 'conflict', conflicts: dependencyConflicts, revision: editor.current.revision,
          message: 'Shared Scene inheritance changed. Replan including the affected Shots before confirming.',
        });
        // Compare the actual rebased native result, not an old link or a path
        // whose selector may be the entire collection.
        const sharedImpact = analyzeRehearsalSharedImpact(current, rebased.project);
        if (sharedImpact.hasSharedChanges && set.revision !== editor.current.revision) {
          const planned = analyzeRehearsalSharedImpact(set.base, candidate.project);
          if (sharedImpact.affectedShotIds.some(id => !planned.affectedShotIds.includes(id))) {
            return result({ status: 'conflict', candidateId: candidate.id, revision: editor.current.revision, sharedImpact,
              message: 'New Shots depend on this edit. Rehearse again to review the expanded scope.' });
          }
        }
        if (sharedImpact.hasSharedChanges && action.authorizeSharedImpact !== true) {
          return result({
            status: 'authorization-required',
            candidateId: candidate.id,
            revision: editor.current.revision,
            sharedImpact,
            message: 'Confirming shared character, shared scene, or subtitle style changes requires authorizeSharedImpact: true.',
          });
        }
        // A location is optional. Explicit selection is checked against the
        // actual rebased picture, not inferred from a source name or playhead.
        const requestedLocation = action.reviewOccurrence;
        if (set.intent?.mode && (action.styleSourceWide ? requestedLocation || set.privateStyle :
            !set.privateStyle && !requestedLocation && needsExplicitStyleScope(current, set.shotIds[0]!)))
          return result({ status: 'adoption-blocked', candidateId: candidate.id, revision: editor.current.revision,
            message: '请选择单次出场，或明确采纳到所有引用的源镜头。' });
        const styleSegment = set.intent?.styleReaction?.segment ?? set.intent?.styleGaze?.segment;
        const reaction = set.intent?.styleReaction;
        const styleSwitch = set.intent?.styleSwitch;
        const switched = styleSwitch && DirectorReceiptSchema.shape.styleSwitch.parse({ previousReviewId: styleSwitch.previousReviewId,
          ...(styleSwitch.keptChannel && { keptChannel: styleSwitch.keptChannel }),
          owned: nativeReceiptChanges(rehearsalChanges(styleSwitch.free, candidate.project, set.shotIds)) });
        const ownsReaction = reaction && [...candidate.changes, ...switched?.owned ?? []].some(({ path: [, shot, field, member] }) =>
          shot && 'id' in shot && shot.id === reaction.shotId && field && 'field' in field && field.field === 'audioClips' &&
          member && 'id' in member && member.id === reaction.clipId);
        const resolvedAnchor = (project: Project) => {
          if (!reaction) return;
          const shot = project.shots.find(item => item.id === reaction.shotId);
          const line = shot?.dialogues.find(item => item.id === reaction.dialogueId);
          if (!shot || !line?.audioClipId) return;
          const parts = resolveDialogueVoiceParts(shot, line, id => project.assets.find(item => item.id === id));
          if (parts.length !== (line.voiceSplice?.clips.length ?? 1) ||
              parts.some(part => part.clip.muted || !part.clip.volume || !part.asset.durationMs) ||
              Math.max(...parts.map(part => part.endMs)) !== reaction.sourceExitMs) return;
          return { primaryId: line.audioClipId, parts: parts.map(part => ({ clipId: part.clip.id,
            assetId: part.asset.id, name: part.clip.name, startMs: part.startMs, endMs: part.endMs, offsetMs: part.clip.offsetMs })),
            identity: parts.map(part => [part.clip.id, part.asset.id, part.startMs, part.endMs, part.clip.offsetMs,
              part.clip.volume, part.asset.sha256, part.asset.durationMs]) };
        };
        const anchor = ownsReaction ? resolvedAnchor(rebased.project) : undefined;
        const priorAnchor = ownsReaction ? resolvedAnchor(set.base) : undefined;
        if (ownsReaction && (!anchor || anchor.primaryId !== priorAnchor?.primaryId ||
          stableReceiptJson(anchor.identity) !== stableReceiptJson(priorAnchor?.identity)))
          return result({ status: 'adoption-blocked', candidateId: candidate.id, revision: editor.current.revision,
            message: '反应声所依据的对白录音片段已变化，请重新试演。' });
        const styleScope = set.intent?.mode ? {
          shotId: set.shotIds[0]!,
          startMs: styleSegment?.startMs ?? set.intent.styleCameraTimeMs!,
          endMs: styleSegment?.endMs ?? set.intent.styleCameraTimeMs!,
        } : undefined;
        const privateView = set.privateStyle && styleScope && occurrenceTakeSource(editor.current.project, styleScope.shotId, set.privateStyle, styleScope);
        if (privateView && (requestedLocation?.shotId !== styleScope!.shotId || requestedLocation.sequenceId !== privateView.sequence.id ||
            requestedLocation.occurrenceId !== privateView.picked.id))
          return result({ status: 'adoption-blocked', candidateId: candidate.id, revision: editor.current.revision,
            message: '仅可采纳到盲看时选定的出场。' });
        const styleOccurrence = privateView ? {
          sequenceId: privateView.sequence.id, occurrenceId: privateView.picked.id,
          takeId: exclusiveOccurrenceTake(editor.current.project, privateView) ?? crypto.randomUUID(),
          nativeTakeId: privateView.existing?.activeId ?? crypto.randomUUID(),
          sourceInMs: privateView.picked.sourceInMs, sourceOutMs: privateView.picked.sourceOutMs,
        } : styleScope && requestedLocation
          ? captureStyleOccurrence(rebased.project, styleScope, requestedLocation) : undefined;
        if ((set.intent?.cameraSwitch || set.intent?.soundSwitch || set.intent?.styleSwitch) && stableReceiptJson(styleOccurrence ?? null) !== stableReceiptJson(set.intent.replacedStyleOccurrence ?? null))
          return result({ status: 'adoption-blocked', candidateId: candidate.id, revision: editor.current.revision,
            message: '请使用旧风格的确切采纳范围；不会改变其他出场。' });
        if (styleScope && requestedLocation && !styleOccurrence)
          return result({ status: 'adoption-blocked', candidateId: candidate.id, revision: editor.current.revision,
            message: '未改动源镜头。请在开始盲看前先指定这一次出场。' });
        const candidateKeys = candidate.changes.flatMap(change => {
          const key = directorMotionKeyLocator(change.path);
          return key ? [key] : [];
        });
        if (requestedLocation && !styleScope && (set.liveComicCue || !set.shotIds.includes(requestedLocation.shotId) ||
          !captureDirectorReviewLocations(rebased.project, candidateKeys, requestedLocation).length))
          return result({ status: 'adoption-blocked', candidateId: candidate.id, revision: editor.current.revision,
            message: '选中的出镜不包含此候选的有效原生关键帧；未采纳。' });
        const gate = candidate.adoptionGate;
        const retainedRequired = retainedAdoptionRequirements(gate);
        const adoption = action.adoption ?? (gate && retainedRequired
          ? { mode: 'produce' as const, required: retainedRequired, deferred: gate.deferred } : undefined);
        if (gate && adoption && (stableReceiptJson(adoption.required) !== stableReceiptJson(retainedRequired) ||
            !preservesDeferredBeats(adoption.deferred, gate.deferred))) {
          return result({ status: 'adoption-blocked', candidateId: candidate.id, revision: editor.current.revision,
            message: '留存候选的必要内容已固定；如需修改要求，请重新试演。' });
        }
        const deferred = adoption?.deferred;
        const validNotes = deferred?.filter(beat => validRehearsalDeferredBeat(rebased.project, set.shotIds, beat));
        const invalidNote = deferred?.find(beat => !validNotes?.includes(beat));
        const adoptionTargets: RehearsalAdoptionTarget[] = [];
        const requirements = adoption && rehearsalRequiredCues(rebased.project, set.shotIds, adoption.required,
          (index, target) => { adoptionTargets[index] = target; });
        const missingRequirements = requirements?.some(row => row.error);
        const verified = requirements?.filter(row => !row.error);
        const proof = verified?.length ? RehearsalAdoptionProofSchema.parse(verified) : undefined;
        const aggregate = extendRehearsalAdoptionProof(gate, proof);
        // Mandatory cues belong to the exact take regardless of why
        // production was blocked. Never pin an invalid elective location.
        const keepProductionGate = adoption?.mode === 'produce' &&
          adoption.required.every(row => set.shotIds.includes(row.shotId));
        if (keepProductionGate && !aggregate.conflict) candidate.adoptionGate = {
          required: adoption.required, proof: aggregate.proof,
          deferred: validNotes?.length && preservesDeferredBeats(validNotes, gate?.deferred) ? validNotes : gate?.deferred,
        };
        const pendingAdoption = adoption?.mode === 'produce' && candidate.adoptionGate ? {
          pendingAdoption: { projectId: session.projectId, source: { candidateId: candidate.id, candidateVersion: candidate.version },
            shotIds: set.shotIds, adoptionGate: candidate.adoptionGate },
        } : {};
        if (invalidNote) return result({ status: 'adoption-blocked', candidateId: candidate.id, revision: editor.current.revision,
          ...pendingAdoption, invalidDeferredBeat: invalidNote, message: '待补的位置不属于此候选的有效镜头／出镜；正式工程未改动。' });
        if (aggregate.conflict) return result({ status: 'adoption-blocked', candidateId: candidate.id, revision: editor.current.revision,
          message: '留存候选的必要内容或录音版本已变化；正式工程未改动。' });
        if (missingRequirements) return result({ status: 'adoption-blocked', candidateId: candidate.id,
          revision: editor.current.revision, ...pendingAdoption,
          requirements: requirements?.map((row, index) => ({ ...row, target: adoptionTargets[index] })), message: '本段有必要内容仍未满足；正式工程未改动。' });
        if (adoption?.mode === 'check' || adoption && editor.prepareConfirmation && rebased.project === current) {
          return result({ status: 'adoption-check-ready', candidateId: candidate.id,
            revision: editor.current.revision, wouldChange: rebased.project !== current, adoptionProof: proof, adoptionTargets,
            ...(deferred && { deferredRehearsalBeats: deferred }) });
        }
        if (editor.prepareConfirmation) {
          if (rebased.project === current) {
            const row = set.batch?.rows.find(row => row.id === candidate.id && row.producerVersion);
            if (row) row.confirmedRevision = editor.current.revision;
            return result({ status: 'confirmed', candidateId: candidate.id,
            revision: editor.current.revision, changed: false, ...(candidate.comicListenerTrial && { comicListenerTrial: candidate.comicListenerTrial }),
            ...(candidate.comicListenerEnsemble && { comicListenerEnsemble: candidate.comicListenerEnsemble }),
            ...(candidate.comicListenerLocal && { comicListenerLocal: candidate.comicListenerLocal }) });
          }
          if (adoption?.mode === 'produce' && proof) candidate.adoptionGate = { required: adoption.required, proof, deferred };
          const changes = withSources(rehearsalChanges(current, rebased.project, set.shotIds, set.scopeOptions), candidate.changes);
          const confirmationId = preparedConfirmations.get(candidate) ?? crypto.randomUUID();
          preparedConfirmations.set(candidate, confirmationId);
          return result({ status: 'confirmation-draft-ready', candidateId: candidate.id, revision: editor.current.revision, confirmationId,
            ...(proof && { adoptionProof: proof, adoptionTargets }), ...(set.sequence?.mixed && { sequenceMedia: set.sequence.media }), retainedDraft: retainedDraft(candidate, changes, candidate.id, true, current) });
        }
        if (repair && 'facePartId' in repair.scope && repair.scope.occurrence && faceRepairNeedsPrivateTake(current, repair.scope.shotId)) {
          // Commit the very same occurrence projection used for the comparison.
          // A source-shot director receipt would point at the unedited siblings.
          const { shotId, occurrence: { sequenceId, occurrenceId } } = repair.scope;
          const takeId = crypto.randomUUID();
          const isolated = isolateEditorialOccurrenceShot(current, rebased.project, sequenceId, occurrenceId,
            shotId, candidate.changes, set.scopeOptions, { takeId, baseTakeId: crypto.randomUUID() });
          const revision = editor.commit(ProjectSchema.parse(isolated));
          repair.accepted = candidate.id;
          return result({ status: 'confirmed', candidateId: candidate.id, revision, changed: revision !== editor.current.revision,
            occurrence: { sequenceId, occurrenceId, takeId } });
        }
        const namedReview = action.directorNote ?? (set.intent?.mode ? '风格采纳 · ' + candidate.label : repair ? ('facePartId' in repair.scope ? '恢复原脸' : '脚步试修 · ' + candidate.label) :
          candidate.artworkVersions.length ? '画稿换源 · ' + candidate.label.slice(0, 100) :
            adoption?.mode === 'produce' ? '整段采纳 · ' + candidate.label.slice(0, 100) : candidate.combined ? candidate.label : undefined);
        // Comic Cue deliberately has no reusable Director receipt; ordinary,
        // stance and other native confirmations use the same durable history.
        const title = namedReview ?? (!set.liveComicCue ? '排练采纳 · ' + candidate.label : undefined);
        const prepareReview = (reviewTitle: string) => {
          const preparedReceipt = prepareDirectorReview(current, rebased.project, set.shotIds, reviewTitle, set.scopeOptions);
          const exactRootMoves = completeRootMoveOrigins(preparedReceipt.changes, candidate.changes);
          const pickedRootMoves = candidate.combined ? completeRootMoveOrigins(candidate.changes, candidate.changes) : undefined;
          const style = set.intent?.mode;
          // Persist only the verified comparison identities belonging to
          // channels actually adopted. Tokens remain transient permission proof.
          const references = ([
            ['sound', 'audioClips', set.intent?.styleReaction?.comparison],
            ['gaze', 'layers', set.intent?.styleGaze?.comparison],
          ] as const).flatMap(([channel, field, reference]) => reference &&
            (switched?.owned ?? preparedReceipt.changes).some(({ path }) => path[2] && 'field' in path[2] && path[2].field === field)
            ? [{ channel, selection: reference.selection, relationship: reference.relationship }] : []);
          const sound = set.intent?.styleReaction;
          const changedShot = sound && rebased.project.shots.find(shot => shot.id === sound.shotId);
          const clip = changedShot?.audioClips.find(clip => clip.id === sound?.clipId);
          const line = changedShot?.dialogues.find(line => line.id === sound?.dialogueId);
          const soundLocation = clip && line && anchor
            ? { clipId: clip.id, assetId: clip.assetId, anchorDialogueId: line.id, anchorVoiceClipId: anchor.primaryId, anchorVoiceParts: anchor.parts,
              startMs: clip.startMs, endMs: clip.endMs, offsetMs: clip.offsetMs } : undefined;
          const styleChoice = style && {
            ...(set.intent?.styleGaze && { gazeLocation: gazeLocation(set.intent.styleGaze) }),
            ...(references.length && { references }),
            ...(styleOccurrence && { occurrence: styleOccurrence }),
            ...(set.intent?.cameraSwitch && { cameraSwitch: set.intent.cameraSwitch }),
            ...(set.intent?.soundSwitch && { soundSwitch: set.intent.soundSwitch }),
            ...(soundLocation && { soundLocation }),
            mode: style, source: set.goal, ruleId: set.intent?.styleRuleId ?? set.intent?.styleReaction?.inheritedStyleId ?? set.intent?.styleGaze?.inheritedStyleId, label: candidate.label, candidateId: candidate.id,
            candidateVersion: candidate.version, ...styleScope!,
          };
          let receipt = recordDirectorSourceSelections({ ...preparedReceipt,
            ...(switched && { styleSwitch: switched }),
            ...(styleChoice && { styleChoice }),
            ...(deferred && { deferredRehearsalBeats: deferred }),
            ...(candidate.artworkVersions.length && { artworkVersions: candidate.artworkVersions }),
            changes: withSources(preparedReceipt.changes, candidate.changes).map(change => {
              // A direct adoption has a known source too, but only promote actual,
              // exact authored motion keys. Do not advertise unpicked or inseparable paths.
              const key = directorMotionKeyLocator(change.path);
              const field = change.path.at(-1);
              const fullMove = !!change.retimeBundle && exactRootMoves.has(change.retimeBundle);
              if (!fullMove && change.retimeBundle && pickedRootMoves?.has(change.retimeBundle)) {
                return { ...change, sources: undefined };
              }
              if (candidate.combined || change.sources?.length || !key || !field || !fullMove && (!('field' in field) ||
                  field.field !== 'value' || typeof change.before !== 'number' || typeof change.after !== 'number' ||
                  candidate.changes.some(source => {
                    if (source.before !== undefined && source.after !== undefined) return false;
                    const sibling = directorMotionKeyLocator(source.path);
                    return sibling?.shotId === key.shotId && sibling.layerId === key.layerId && sibling.track === key.track;
                  }) ||
                  !candidate.changes.some(source => pathKey(source.path) === pathKey(change.path) &&
                    JSON.stringify(source.after) === JSON.stringify(change.after)))) return change;
              return { ...change, sources: [{ candidateId: candidate.id, candidateVersion: candidate.version,
                label: candidate.label, path: change.path }] };
            }) }, current, rebased.project, candidate.followingPaths);
          if (requestedLocation && !styleScope) {
            const keys = receipt.changes.flatMap((change, index) => {
              const key = directorMotionKeyLocator(change.path);
              return key && receipt.sourceSelectionIds?.[index] && change.sources?.length ? [key] : [];
            });
            const locations = captureDirectorReviewLocations(rebased.project, keys, requestedLocation);
            if (!locations.length || locations.length > 128) throw Error('不能保留此出镜的精确局部采纳记录。');
            receipt = DirectorReceiptSchema.parse({ ...receipt, reviewLocations: locations });
          }
          if (new TextEncoder().encode(serializeRehearsalRecord(receipt, MAX_DIRECTOR_RECEIPT_BYTES)).byteLength > MAX_DIRECTOR_RECEIPT_BYTES) {
            throw new Error('Split the combined review into smaller selections before confirming.');
          }
          return receipt;
        };
        let directorReceipt: ReturnType<typeof prepareReview> | undefined;
        let defaultReviewUnavailable = false;
        if (title && rebased.project !== current) {
          try { directorReceipt = prepareReview(title); }
          catch (error) {
            if (namedReview || requestedLocation) throw error;
            // Advisory automatic receipts cannot make a previously valid
            // confirmation fail. Do not catch or alter the native edit below.
            defaultReviewUnavailable = true;
          }
        }
        const adopted = privateView && rebased.project !== current ? writeOccurrenceTake(editor.current.project, privateView,
          rebased.project.shots.find(row => row.id === privateView.original.id)!, {
            activeTakeId: styleOccurrence!.nativeTakeId!, takeId: styleOccurrence!.takeId!,
          }) : rebased.project;
        const revision = rebased.project === current ? editor.current.revision : editor.commit(adopted);
        if (repair && revision !== editor.current.revision) repair.accepted = candidate.id;
        const castRow = set.batch?.rows.find(row => row.id === candidate.id && row.producerVersion);
        if (castRow) castRow.confirmedRevision = revision;
        return result({
          status: 'confirmed', candidateId: candidate.id, revision, changed: revision !== editor.current.revision,
          ...(candidate.comicListenerTrial && { comicListenerTrial: candidate.comicListenerTrial }),
          ...(candidate.comicListenerEnsemble && { comicListenerEnsemble: candidate.comicListenerEnsemble }),
          ...(candidate.comicListenerLocal && { comicListenerLocal: candidate.comicListenerLocal }),
          ...(reportsCueImpact(candidate) ? candidateImpact(current, rebased.project,
            rehearsalChanges(current, rebased.project, set.shotIds, set.scopeOptions), candidate.followingPaths) : {}),
          ...(sharedImpact.hasSharedChanges ? { sharedImpact } : {}),
          ...(directorReceipt && revision !== editor.current.revision ? { directorReceipt } : {}),
          ...(set.comicChoiceHistoryUnavailable && revision !== editor.current.revision ? { comicHistoryStatus: 'unavailable',
            comicHistoryWarning: '已采纳此合法演法；本组未取得完整换梗对照留存证明。不要重复采纳。' } : {}),
          ...(defaultReviewUnavailable && revision !== editor.current.revision ? { directorReviewStatus: 'unavailable',
            warning: '已采纳；未能留存可单独撤回的导演回执。' } : {}),
        });
      }
      case 'extract-motion': {
        if (action.expectedRevision !== editor.current.revision) return { ok: false, code: 'REVISION_CONFLICT', message: 'Read the current Project revision.' };
        const candidate = find(action.candidateId);
        if (!set.shotIds.includes(action.shotId)) return { ok: false, code: 'INVALID_REQUEST', message: 'The Shot is not in this rehearsal.' };
        const captured = applyDesktopReusableResource(candidate.project, { name: 'recipe.capture-motion', session,
          expectedRevision: action.expectedRevision, shotId: action.shotId, layerId: action.layerId, title: action.title,
          startMs: action.startMs, endMs: action.endMs });
        const recipe = captured.project.actionRecipes?.at(-1);
        const motion = captured.project.userMotionPresets?.at(-1);
        if (!recipe || !motion) throw new Error('The candidate did not produce a reusable native motion.');
        const current = editor.current.project;
        const revision = editor.commit({ ...current, updatedAt: new Date().toISOString(),
          actionRecipes: [...(current.actionRecipes ?? []), recipe], userMotionPresets: [...(current.userMotionPresets ?? []), motion],
        }, '提取排练动作');
        return result({ status: 'extracted', candidateId: candidate.id, revision, recipeId: recipe.id, presetId: motion.id });
      }
      case 'release':
        if (set.soundTrial && set.previewGeneration !== undefined &&
          (!editor.readPreviewGeneration || editor.readPreviewGeneration() === set.previewGeneration))
          return { ok: false, code: 'INVALID_REQUEST', message: '请先关闭本组正在播放的试听窗口，再结束试演。' };
        if (action.candidateId) {
          set.candidates.delete(action.candidateId);
          const row = set.batch?.rows.find(row => row.id === action.candidateId);
          if (row) {
            row.status = 'released';
            row.cost = retainedBatchRowCost(row);
            delete row.operations;
            delete row.error;
            delete row.assetIds;
            delete row.producerVersion;
            delete row.confirmedRevision;
          }
        }
        else sets.delete(set.id);
        return result({ status: 'released' });
    }
  } catch (error) {
    return { ok: false, code: 'COMMAND_FAILED', message: error instanceof Error ? error.message : 'Rehearsal could not be completed.' };
  }
}
