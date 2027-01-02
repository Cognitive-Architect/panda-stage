import { depthPreviewStore } from '../stores/depthPreviewStore';
import { opacityPreviewStore } from '../stores/opacityPreviewStore';
import { positionAuthoringSessionStore } from '../stores/positionAuthoringSessionStore';
import { captureShotInputs } from '../../domain/services/ShotFinalService';
import { sameSerializedValue } from '../../shared/json-value-equality';
import {
  approveEditorialCutContinuity,
  EditorialCutContinuityConflictError,
  inspectEditorialCutContinuity,
  revokeEditorialCutContinuityApproval,
} from '../../domain/services/EditorialCutContinuityService';
import { jumpToEditorialCutTarget } from '../features/shots/editorialCutJump';
import { searchEditorialStory, resolveEditorialStory } from '../../domain/selectors/editorialStoryLocator';
import { inspectLocalSfxGains, isolateLocalSfxGain, localSfxGainClips, saveLocalSfxGain } from '../../domain/services/LocalSfxGainService';
import { planComicInstanceEdit } from '../../domain/actions/comic-instance';
import { planMuseCausalBinding, confirmMuseCausalBinding, withdrawMuseCausalBinding } from '../../domain/scene/museCausalBinding';
import { planMusePropRevision, applyMusePropRevision, withdrawMusePropRevision } from '../../domain/scene/musePropRevision';
import { directorStyleOccurrenceScope } from '../../shared/desktop-automation-director-api';
import { planMuseCausalShorten, applyMuseCausalShorten, withdrawMuseCausalShorten } from '../../domain/scene/museCausalCut';
import { editFollowMethodLibrary } from '../../domain/services/FollowMethodLibrary';
import { saveIntentionalAirborne, saveIntentionalMiss, saveIntentionalDeformation } from '../../shared/rehearsal-editorial-observation';
import { applyMuseRuleUpgrade } from '../../domain/scene/museAdaptation';
import { separateArtworkOccurrence } from '../../domain/services/EditorialArtworkOccurrenceService';
import { PropGroupService } from '../../domain/services/PropGroupService';
import { planCrowdReaction } from '../../domain/actions/crowd-reaction';
import { reviewDialogueRecording } from './desktopAutomationRecordingReview';
import { applyScriptLineRevision, planScriptLineRevision } from '../../domain/scene/scriptLineRevision';
import { describeScriptLineVoiceRevision, planScriptLineVoiceRevision, planShortScriptLineVoiceAlternative } from '../../domain/scene/scriptLineVoiceRevision';
import { applyEnsembleRhythm, planEnsembleRhythm } from '../../domain/actions/ensemble-rhythm';
import { assertEditorialVoicePreserved, crosscutVoiceTrimImpact } from '../../domain/services/EditorialVoiceGuard';
import { editorialCueRetimeAlternativeDigest, planEditorialCueRetime, planEditorialCueRetimeBatch, withdrawEditorialCueRetime } from '../../domain/services/EditorialCueRetimeService';
import { adoptPropPickup, inspectPropPickupContinuity, planPropPickupComparison, planShorterPropPickup, shortenPropPickup, withdrawPropPickup } from '../../domain/services/PropPickupContinuityService';
import { inspectDialogueAlignment } from '../../shared/dialogue-alignment';
import { frameIndexForTimeMs, frameTimeMs, resolveTimelineFrameTime } from '../../domain/timeline/frame-grid';
import { applyEditorialTransitionChoice, commitEditorialTransitionChoice, discardEditorialTransitionReceipt, planEditorialTransitionChoice } from '../../domain/services/EditorialTransitionChoiceService';
import { rehearseComicPerfCue } from '../../domain/services/ComicPerfCueService';
import type { EditorialPreviewGeometry } from '../features/shots/GenesisScriptContext';
import { applyEditorialRevealOrder, planEditorialRevealOrder, inspectEditorialKnowledgeAt, inspectEditorialReveal, moveEditorialReveal, moveEditorialRevealSound, moveEditorialRevealVisual, saveEditorialReveal } from '../../domain/services/EditorialRevealService';
import { describeDialogueVoiceSplice, planDialogueVoiceSplice } from '../../domain/services/DialogueVoiceSplice';
import { planShotArtworkReturn } from '../../domain/services/ShotArtworkReturnService';
import { planAppearanceTurn } from '../../domain/services/AppearanceTurnService';
import { cameraBorrowPlanDigest, planCameraBorrow } from '../../domain/services/CameraBorrowService';
import type { RecordingSteps } from '../../domain/services/DialogueService';
import { inspectRetakeEpisode, previewRetakeLine, retakeEpisode } from './desktopAutomationRetake';
import { mixedEpisodeUpdateOperationId, planMixedEpisodeSheet } from '../../domain/scene/mixedEpisodeCompile';
import { compileEpisodeScene } from './desktopAutomationEpisode';
import { captureEnsembleExchange } from '../../domain/actions/ensemble-exchange';
import { forkVerticalCut, planVerticalInsert, removeVerticalInsert, verticalCutDigest, verticalCutPreview } from '../../domain/services/VerticalCutService';
import { kneeAuditionReceipt, planKneeAudition } from '../../domain/services/KneeAuditionService';
import { directorCameraDigest, planDirectorCamera } from '../../domain/services/DirectorCameraTakeService';
import { editSceneCut, loadSceneCutComparison, locateSceneCut, planSceneCuts, sceneCutPlanDigest } from '../../domain/services/EditorialCameraCutService';
import { impactPreviewProject, planImpactRework } from '../../domain/services/ImpactReworkService';
import { planDoorGrip } from '../../domain/services/DoorGripService';
import { planAuthoredPropCatch, planPropHandoff } from '../../domain/services/PropHandoffService';
import { planAssistedHandoff } from '../../domain/services/HandoffReachService';
import { planPropMouthAction } from '../../domain/services/PropMouthActionService';
import { planPropRebound } from '../../domain/services/PropReboundService';
import { planSeatSupport } from '../../domain/services/SeatSupportService';
import { planCharacterReach } from '../../domain/services/CharacterReachService';
import { observeFootContacts } from '../../domain/services/FootContactObservationService';
import { prepareShotCamera, resolveLayerCameraTransform } from '../../domain/shot-camera';
import { prepareShot } from '../../domain/prepared-shot';
import { evaluatePreparedShotObjectAtTime } from '../../domain/evaluate-shot-at-time';

import { rehearseFootContact } from '../../domain/services/FootContactRehearsalService';
import type { RetainedRehearsalPreview } from '../../shared/desktop-automation-rehearsal-api';
import { exportEditorialOtio, importEditorialOtio } from '../../domain/editorial/otio';
import { editorialSubtitles, inspectSrt, projectEditorialPresentation, saveSequencePresentation,
  saveSequenceSubtitles, writeSrt } from '../../domain/services/EditorialPresentationService';
import { editorialMixClips, gainEnvelopeAt } from '../../domain/selectors/editorialMix';
import { planShotMerge, planShotSplit } from '../../domain/services/ShotStructureService';
import { editorialClock, editorialSequence, editorialView } from '../../domain/selectors/editorialClock';
import { mapProjectTime } from '../../domain/selectors/projectTime';
import { rebindEditorialOccurrence, replaceEditorialOccurrences, saveEditorialSequence,
  sequencesReferencingShot, switchEditorialSequence, planEditorialTakeAudition } from '../../domain/services/EditorialSequenceService';
import { editStoryboard, editStoryboardException, planStoryboardDurations, storyboardPlayback } from '../../domain/services/StoryboardService';
import { editArsenalNote, linkedReworkNotes, recordLinkedRework } from '../../domain/services/ArsenalNotes';
import { withdrawScriptRework } from '../../domain/scene/scriptReworkWithdrawal';
import { backupDirectorPreference, editDirectorPreference, saveDirectorPreferences } from '../../domain/scene/director-preferences';
import { BUILTIN_DIRECTOR_STYLES, saveDirectorStyle } from '../../domain/scene/director-style-pass';
import { extractEnsembleRecipe, planEnsembleExtraction } from '../../domain/actions/extract-ensemble-recipe';
import { applyEnsembleRecipe } from '../../domain/actions/ensemble-recipe';
import { copyCompositionPerformanceRange } from '../../domain/services/CompositionService';
import { CharacterVectorSkinService } from '../../domain/services/CharacterVectorSkinService';
import { importEditableSvg } from '../features/assets/importEditableSvg';
import { exportNativeGraphicSvg } from '../../domain/native-graphic-svg-export';
import { isNativeFlaGraphicDefinition } from '../../domain/models/animation';
import { attachNativeGraphicPart, createBlankNativeGraphicDefinition, setNativeGraphicDrawing } from '../../domain/services/NativeGraphicDefinitionService';
import { nudgeCompositionAudio } from '../../domain/services/CompositionParameterService';
import { setAdjustmentLayer } from '../../domain/services/AdjustmentLayerService';
import { editLayerEffectStack } from '../../domain/services/LayerEffectStackService';
import { evaluateLayerEffectStack } from '../../domain/layer-effect-stack';
import { evaluateShotAtTime } from '../../domain/evaluate-shot-at-time';
import { stagePickGroupCandidates } from '../../domain/services/StagePickService';
import { sampleAttachedParticles } from '../../domain/particle-attachment';
import { setParticleEmitter } from '../../domain/services/ParticleEmitterService';
import { planEffectCueRetime } from '../../domain/services/EffectCueRetimeService';
import { planSourceCueRetime } from '../../domain/services/EffectCueSourceImpact';
import { planReviewDelayRework } from '../../domain/services/ReviewReworkService';
import { createPickedReviewMark, editReviewMarks, intentionalOcclusionStatus, locateReviewMarkPicture, recordRetainedOcclusionPicture } from '../../domain/services/ReviewMarkService';
import { readShotTake } from '../../domain/services/RehearsalChanges';
import { inspectRegionOcclusion } from '../../domain/services/RegionOcclusionCheckService';
import { bindAuthoredEffectCue, effectDrivers, generateLinkedBurst, planAlignAudioClipSyncPointToCue, setEffectMarker, setEffectCueAudioTiming, setFootContactMarker, unbindEffectCue } from '../../domain/services/EffectCueService';
import { inspectGripSlip, resolveGripSlipVersions } from '../../domain/services/GripSlipCheckService';
import { summarizeFootSupportTimeline } from '../../domain/services/FootContactAlignment';
import { collectCompositionAudioOccurrences } from '../../domain/composition-audio-occurrences';
import { locateCompositionSourceFrame, observeCompositionPath } from '../../domain/services/CompositionPathService';
import { exposeCompositionParameter, setCompositionParameterOverride } from '../../domain/services/CompositionParameterService';
import { addCompositionInstance, createBlankComposition, forkCompositionInstance, planCompositionSeal, planCompositionUnwrap, sealComposition, setCompositionCrop, setCompositionInstanceCrop, setCompositionTiming, setCompositionVolume, unwrapCompositionInstance } from '../../domain/services/CompositionService';
import { enterCompositionEditor, exitCompositionEditor } from './compositionEditorContext';
import { editNativeLibraryMode } from '../../domain/services/NativeResourceLibraryInstallation';
import { setResourceLibraryCharacterMode } from '../../domain/services/ResourceLibraryCharacterSync';
import { shotApproval } from '../../domain/services/ShotFinalService';
import { applyOccurrenceTakeComposition, applyShotTakeComposition, planOccurrenceTakeComposition, planShotTakeComposition } from '../../domain/services/ShotTakeComposeService';
import { listShotTakes } from '../../domain/services/ShotTakeService';
import { DirectorUnitBudgetError, planDesktopDirectorUnit } from './desktopAutomationDirectorUnit';
import { directorKeyConflictValues, directorReverseGroups, directorReviewSource, directorSelections, prepareDirectorReview, reverseDirectorReview } from './desktopAutomationDirector';
import { executeDesktopRehearsal } from './desktopAutomationRehearsal';
import { applyDesktopAction, applyDesktopActionSource } from './desktopAutomationActionSource';
import { isAutoRigDesktopCommand } from './desktopAutomationCommandSets';
import { prepareDialogueSchedule } from './desktopAutomationSchedule';
import { editFaceMotion, editPartMotion, prepareMotionMapping } from './desktopAutomationPartMotion';
import { findBorrowableMotions } from '../../domain/services/CharacterMotionSources';
import { planMotionJoin } from '../../domain/services/MotionJoinService';
import { planShotMix, adoptShotMix } from '../../domain/services/ShotMixService';
import { planEnvironment, saveEnvironment } from '../../domain/services/EnvironmentTakeService';
import { confirmMotionJoin, rejectedMotionJoin, reviewMotionJoin } from './motionJoinReview';
import { SubtitleStyleService } from '../../domain/services/SubtitleStyleService';
import { applyMotionBorrow, applyMotionBorrowReapply, planMotionBorrow, planMotionBorrowReapply } from '../../domain/services/MotionBorrowService';
import { planCharacterAppearanceSwitch, planCharacterMotionTemplate } from '../../domain/services/CharacterMotionTemplateService';
import { facePlacementChoices, missingFace } from '../../domain/services/FacePlacementCopy';
import { prepareDesktopLayerCopy, prepareDesktopLayerLayout } from './desktopAutomationLayerLayout';
import { applyDesktopGraphicShape } from './desktopAutomationGraphicShape';
import { applyDesktopGraphicNodeAuthoring } from './desktopAutomationGraphicNodeAuthoring';
import { applyDesktopArmChain, prepareDesktopArmIk } from './desktopAutomationArmIk';
import { applyDesktopLayerVisual } from './desktopAutomationLayerVisual';
import { applyDesktopReusableResource, planDesktopAnimationSegment } from './desktopAutomationReusableResource';
import { applyDesktopLayerTemporal } from './desktopAutomationLayerTemporal';
import { prepareDesktopAssetReplacement } from './desktopAutomationAssetReplacement';
import { applyDesktopEndEffector } from './desktopAutomationEndEffector';
import { applyDesktopBodyPose, planDesktopBodyPose } from './desktopAutomationBodyPose';
import { applyDesktopBoneKey, applyDesktopMotionPreset, applyDesktopTimelineGap, planDesktopTimelineGap,
  planDesktopShift, applyDesktopShift, planDesktopMotionPreset,
  applyDesktopTimelineClipGroup, planDesktopTimelineClipGroup, prepareDesktopKeyRetime } from './desktopAutomationTimeline';
import { applyDesktopCameraEdit } from './desktopAutomationCamera';
import { applyDesktopProjectAuthoringCommand } from './desktop-project-authoring';
import { applyDesktopGraphicEdit } from './desktopAutomationGraphic';
import { applyDesktopSoundEdit, prepareDesktopAudioBatch } from './desktopAutomationAudio';
import type { MeasuredEditRequest } from './desktopFaceBinding';
import type { FaceImageBounds } from '../features/characters/faceBindingImageBounds';
import { applyDesktopCharacterEdit } from './desktopAutomationCharacter';
import { applyDesktopCasting } from './desktopAutomationCasting';
import { applyDesktopAssetEdit } from './desktopAutomationAssetEdit';
import { applyDesktopStagingEdit } from './desktopAutomationStaging';
import { applyDesktopLayerKeyframe } from './desktopAutomationLayerKeyframe';
import { queryDesktopProject } from './desktopAutomationQuery';
import { editDialogueAnchor, removeDialogueAnchor } from '../../domain/services/DialogueAnchorService';
import {
  ACTION_PRESETS, DialogueService, ShotService, applyActionRecipe, saveActionRecipe,
  applyCreativeIntentBinding, editCreativeIntent, planCreativeIntentBinding, summarizeCreativeActionBinding,
  applyScriptPerformancePlan, planScriptPerformance, stagePickEditingScope, stagePickSelectionLocation,
  type Project, type ScriptDialogueAudioOverride, type ScriptPerformancePlan,
} from '../../domain';
import type { ProductionEdit, DesktopAutomationEdit, DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import { characterAppearanceSlots } from '../../domain/services/CharacterAppearanceService';
import { planCharacterSteps } from '../../domain/services/CharacterGaitService';
import { transformActionPresetApplication } from '../features/actions/actionPresetStore';
import { clampTime, snapToFrame } from '../features/timeline/timeGeometry';
import { timelineUiStore, rememberTimelineLayerGroup, recallTimelineLayerGroup } from '../features/timeline/timelineUiStore';
import { editorProjectStore } from '../stores/EditorProjectStore';
import { rememberEpisodePlan } from '../stores/episodePlanStore';
import { repeatCommandStore } from '../stores/repeatCommandStore';
import { selectionStore } from '../stores/selectionStore';
import { shotStore } from '../stores/shotStore';
import { dialoguePerformanceLinkStore } from '../stores/dialoguePerformanceLinkStore';

const dialogue = new DialogueService({ ownsValidatedSnapshot: editorProjectStore.ownsValidatedSnapshot });
const shots = new ShotService();
const fail = (code: Extract<DesktopAutomationResult, { ok: false }>['code'], message: string): DesktopAutomationResult => ({ ok: false, code, message });

function voiceTrimRefusal(impact: ReturnType<typeof crosscutVoiceTrimImpact>, accepted?: boolean) {
  if (impact && (!impact.canAccept || !accepted))
    return fail('INVALID_REQUEST', impact.message + (impact.canAccept ? ' 如已接受裁切，请明确指定 allowCrosscutVoiceTrim:true。' : ' 未能核对的原声不能确认裁切。'));
}

function outcome(beforeRevision: number, data: Record<string, unknown>): DesktopAutomationResult {
  const snapshot = editorProjectStore.getSnapshot()!;
  const changed = snapshot.revision !== beforeRevision;
  const reviewShots = changed && snapshot.project.shotFinals?.flatMap(({ shotId }) => {
    const approval = shotApproval(snapshot.project, shotId);
    return approval?.status === 'review' ? [{ shotId, changed: approval.changed }] : [];
  });
  return { ok: true, data: { ...data, changed, revision: snapshot.revision, dirty: snapshot.dirty,
    ...(reviewShots && reviewShots.length && { reviewShots }) } };
}

function readState(request: DesktopAutomationRendererRequest): DesktopAutomationResult {
  const snapshot = editorProjectStore.getSnapshot();
  const instanceId = editorProjectStore.getProjectInstanceId();
  if (!snapshot || instanceId === null) return fail('NO_PROJECT', 'No Project is open in the desktop editor.');
  const { project, revision, dirty } = snapshot;
  const shotId = shotStore.getCurrentShotId();
  const shot = project.shots.find(({ id }) => id === shotId);
  const selectedLayer = shot?.layers.find(({ id }) => id === selectionStore.getSelectedLayerId());
  const selectionScope = selectedLayer && shot ? stagePickSelectionLocation(project, shot.id, timelineUiStore.getSnapshot().currentTimeMs) : null;
  const selectedOccurrence = selectionStore.isLayerSelectionScopeBound() ? selectionScope?.represented : undefined;
  return { ok: true, data: {
    appVersion: request.appVersion,
    session: { sessionId: request.sessionId, projectId: project.id, instanceId },
    project: { id: project.id, name: project.name, schemaVersion: project.schemaVersion, revision, dirty },
    shots: project.shots.map(({ id, name, durationMs }) => ({ id, name, durationMs,
      ...(project.shotTakes && { takes: listShotTakes(project, id) }),
      ...(project.shotFinals && { approval: shotApproval(project, id) }) })),
    shot: shot ? { id: shot.id, name: shot.name, durationMs: shot.durationMs,
      playheadMs: timelineUiStore.getSnapshot().currentTimeMs,
      ...(shot.creativeIntents?.length ? { arrangements: shot.creativeIntents } : {}),
      ...(shot.dialogueAnchors?.length ? { dialogueAnchors: shot.dialogueAnchors } : {}),
      timelineEvents: shot.timelineEvents.map(({ id, layerId, type, startMs, endMs }) => ({ id, layerId, type, startMs, endMs })),
      dialogues: shot.dialogues.map(({ id, text, startMs, endMs }) => ({ id, text, startMs, endMs })),
      layers: shot.layers.map(({ id, name, locked, source, creativeActionBindings }) => ({ id, name, locked,
        ...(creativeActionBindings?.length ? { creativeActionBindings } : {}),
        ...(source.kind === 'character' ? { characterId: source.characterId } : {}),
      })),
    } : null,
    selection: selectedLayer ? { layerId: selectedLayer.id, nodeId: selectionStore.getSelectedCharacterNodeId(),
      layerIds: selectionStore.getSelectedLayerIds(),
      takeId: selectionScope?.takeId ?? null, occurrenceStatus: selectedOccurrence ? 'unique' : selectionScope?.occurrenceStatus === 'ambiguous' ? 'ambiguous' : 'source-only',
      ...(selectedOccurrence && { sequenceId: selectedOccurrence.sequenceId, occurrenceId: selectedOccurrence.occurrenceId }),
      focusTracks: timelineUiStore.getSnapshot().trackFilter } : null,
    rememberedLayerGroup: selectionStore.getRememberedLayerGroup(),
    history: editorProjectStore.history.getSnapshot(),
    presets: ACTION_PRESETS.map(({ id, label }) => ({ id, label })),
    recipes: project.actionRecipes ?? [],
    scriptSources: project.genesisScriptSources?.map(source => ({ id: source.id, name: source.name, lastOperationId: source.lastOperationId ?? null,
      shots: source.shots.map(shot => ({ id: shot.shotId, name: shot.name,
        ...(shot.episodeBinding && { episodeBinding: shot.episodeBinding }),
        dialogues: shot.dialogues.map(line => ({ id: line.dialogueId, text: line.text })),
        performances: shot.performances.map(row => ({ id: row.id, dialogueId: row.dialogueId, layerId: row.layerId })),
      })),
    })) ?? [],
    audioAssets: project.assets.flatMap(asset => asset.kind === 'audio' ? [{ id: asset.id, name: asset.name, durationMs: asset.durationMs }] : []),
    imageAssets: project.assets.filter(asset => asset.kind === 'image').map(({ id, name, width, height }) => ({ id, name, width, height })),
    characters: project.characters.map(character => ({
      id: character.id, name: character.name, appearanceSlots: characterAppearanceSlots(character),
      actions: character.actions?.map(entry => ({ id: entry.id, name: entry.name })) ?? [],
      expressions: character.expressions?.map(entry => ({ id: entry.id, name: entry.name })) ?? [],
      ...(character.mode === 'adaptive-parts' && character.controllers?.length
        ? { controllers: character.controllers.map(c => ({ id: c.id, name: c.name, dimension: c.dimension })) }
        : {}),
      ...(character.mode !== 'composite' && character.skins?.length
        ? { skins: character.skins.map(s => ({ id: s.id, name: s.name })) }
        : {}),
    })),
    ...(project.sharedScenes?.length
      ? { sharedScenes: project.sharedScenes.map(sc => ({ id: sc.id, name: sc.name, memberCount: sc.members.length })) }
      : {}),
    ...(project.projectRules?.length
      ? { projectRules: project.projectRules.map(r => ({ id: r.id, kind: r.kind, matchText: r.matchText })) }
      : {}),
  } };
}

type ShotEdit = Extract<DesktopAutomationRendererRequest['command'], { name: 'shot.create' | 'shot.rename' }>;
type PureEdit = ProductionEdit | DesktopAutomationEdit | Omit<Extract<ShotEdit, {name: 'shot.create'}>, 'session' | 'expectedRevision'>
  | Omit<Extract<ShotEdit, {name: 'shot.rename'}>, 'session' | 'expectedRevision'>;

type BatchStep = Extract<DesktopAutomationRendererRequest['command'], { name: 'batch' }>['operations'][number];

function resolveBatchKeyframe(edit: Extract<BatchStep, { name: 'layer.keyframe' }>['edit'],
  layer: (key: string | { ref: string }) => string): Extract<ProductionEdit, { name: 'layer.keyframe' }>['edit'] {
  switch (edit.kind) {
    case 'place-points': return { ...edit, anchorLayerId: layer(edit.anchorLayerId) };
    case 'compose-position': return { ...edit, firstLayerId: layer(edit.firstLayerId), secondLayerId: layer(edit.secondLayerId) };
    case 'easing': return { ...edit, trackTarget: edit.trackTarget && { ...edit.trackTarget, layerId: layer(edit.trackTarget.layerId) } };
    case 'retime-position-group': {
      const { soundGroup, nativeGroup } = edit;
      // Preserve existing receipts, authorized layer lists and exact expected keys.
      return { ...edit,
        entries: edit.entries.map(entry => ({ ...entry, layerId: layer(entry.layerId) })),
        soundGroup: soundGroup && { ...soundGroup, anchor: { ...soundGroup.anchor, layerId: layer(soundGroup.anchor.layerId) } },
        nativeGroup: nativeGroup && { ...nativeGroup,
          anchor: nativeGroup.anchor && { ...nativeGroup.anchor, layerId: layer(nativeGroup.anchor.layerId) },
          members: nativeGroup.members.map(member => member.kind !== 'new-gaze' ? member : { ...member,
            gaze: { ...member.gaze, layerId: layer(member.gaze.layerId), targetLayerId: layer(member.gaze.targetLayerId) },
          }),
        },
      };
    }
    default: return edit;
  }
}

const SHARED_AUTHORING_EDIT_NAMES = [
  'asset.edit', 'layer.keyframe', 'character.create', 'character.composite.create',
  'character.parts.create', 'character.definition.edit', 'character.part.instance.edit',
  'character.bone.create', 'character.bone.edit',
] as const;
type SharedAuthoringEditName = typeof SHARED_AUTHORING_EDIT_NAMES[number];
type SharedAuthoringEdit = Extract<PureEdit, { name: SharedAuthoringEditName }>;
const sharedAuthoringEditNames: ReadonlySet<string> = new Set(SHARED_AUTHORING_EDIT_NAMES);

function isSharedAuthoringEdit(operation: { name: string }): operation is SharedAuthoringEdit {
  return sharedAuthoringEditNames.has(operation.name);
}

function applySharedAuthoringEdit(project: Project, operation: SharedAuthoringEdit, faceBounds?: FaceImageBounds): { project: Project; label: string; value: Record<string, unknown> } {
  const checkAsset = (id: string) => editorProjectStore.assertAssetNotDeleting(id);
  if (operation.name === 'asset.edit') return applyDesktopAssetEdit(project, operation.edit, checkAsset);
  if (operation.name === 'layer.keyframe') {
    const snapshot = editorProjectStore.getSnapshot();
    return applyDesktopLayerKeyframe(project, operation, {
      projectId: snapshot?.project.id ?? project.id,
      revision: snapshot?.revision,
      instanceId: editorProjectStore.getProjectInstanceId() ?? 0,
    });
  }
  return applyDesktopCharacterEdit(project, operation, checkAsset, false, faceBounds);
}

function editProject(project: Project, operation: PureEdit, faceBounds?: FaceImageBounds): { project: Project; label: string; target: Record<string, unknown> } {
  if (isSharedAuthoringEdit(operation)) {
    const change = applySharedAuthoringEdit(project, operation, faceBounds);
    return { project: change.project, label: change.label, target: change.value };
  }
  if (operation.name === 'shot.create') {
    const next = shots.create(project, { name: operation.title, durationMs: operation.durationMs });
    return { project: next, label: '创建镜头', target: { shotId: next.shots.at(-1)!.id } };
  }
  if (operation.name === 'shot.rename') {
    const existing = project.shots.find(({ id }) => id === operation.shotId);
    const next = existing?.name === operation.title ? project : shots.rename(project, operation.shotId, operation.title);
    return { project: next, label: '重命名镜头', target: { shotId: operation.shotId } };
  }
  const { shotId } = operation;
  if (operation.name === 'dialogue.update') {
    const { text, dialogueId } = operation;
    const before = project.shots.find(({ id }) => id === shotId)?.dialogues.find(({ id }) => id === dialogueId);
    const next = before?.text === text ? project : dialogue.update(project, { shotId, dialogueId, text });
    return { project: next, label: 'Edit dialogue', target: { shotId, dialogueId, text } };
  }
  if (operation.name === 'dialogue.timing') {
    const { dialogueId, startMs, endMs } = operation;
    return { project: dialogue.setTiming(project, { shotId, dialogueId, startMs, endMs }),
      label: '调整对白时间', target: { shotId, dialogueId, startMs, endMs } };
  }
  if (operation.name === 'dialogue.anchor') {
    const { dialogueId, edit } = operation;
    if (edit.kind === 'remove' && !project.shots.find(shot => shot.id === shotId)?.dialogueAnchors?.some(anchor =>
      anchor.id === edit.anchorId && anchor.dialogueId === dialogueId)) throw new Error('当前对白没有这个锚点。');
    return {
      project: edit.kind === 'remove' ? removeDialogueAnchor(project, shotId, edit.anchorId)
        : editDialogueAnchor(project, { shotId, dialogueId, ...edit }),
      label: '编辑对白锚点', target: { shotId, dialogueId },
    };
  }
  const { layerId } = operation;
  if (operation.name === 'preset.apply') {
    const { presetId } = operation;
    const applied = transformActionPresetApplication(project, shotId, layerId, presetId, operation.parameters);
    if (!applied.ok) throw new Error(applied.errors.join('；'));
    return {
      project: applied.project,
      label: applied.label,
      target: { shotId, layerId, presetId, eventIds: [...applied.eventIds] },
    };
  }
  const { recipeId, startMs, bindings } = operation;
  const recipe = project.actionRecipes?.find(({ id }) => id === recipeId);
  const stepsById = new Map(recipe?.steps.map(step => [step.id, step]));
  if (Object.entries(bindings).some(([id, value]) => {
    const step = stepsById.get(id);
    return !step || (value !== null && step.kind !== 'action' && step.kind !== 'expression');
  })) throw new Error('A recipe binding does not match a step in this recipe.');
  return { project: applyActionRecipe(project, recipeId, { shotId, layerId, startMs }, bindings),
    label: '应用操作配方', target: { shotId, layerId, recipeId, startMs } };
}

function captureOccurrenceSelection(shotId: string) {
  const owner = editorProjectStore.getProjectInstanceId();
  const ids = selectionStore.getSelectedLayerIds(), primary = selectionStore.getSelectedLayerId();
  const anchor = selectionStore.getSelectionAnchorLayerId(), bound = selectionStore.isLayerSelectionScopeBound();
  const items = selectionStore.getSelectedTimeItems(), anchorId = selectionStore.getTimeSelectionAnchorId();
  return () => {
    if (editorProjectStore.getProjectInstanceId() !== owner || shotStore.getCurrentShotId() !== shotId) return;
    if (primary) selectionStore.restoreLayerSelection(ids, primary, anchor, bound);
    selectionStore.selectTimeItems(items, { anchorId });
  };
}

type SerialOperation = PureEdit | { name: 'undo'; correctionOf?: string };
function commitOne(operation: SerialOperation, faceBounds?: FaceImageBounds): DesktopAutomationResult {
  const current = editorProjectStore.getSnapshot()!;
  try {
    if (operation.name === 'undo') {
      const label = editorProjectStore.history.getSnapshot().nextUndoLabel;
      const undone = editorProjectStore.undo(!!operation.correctionOf);
      return outcome(current.revision, { command: 'undo', undone: undone ? label : null });
    }
    const { value: target } = editorProjectStore.editProjectWithResult((project) => {
      const change = editProject(project, operation, faceBounds);
      return { project: change.project, label: change.label, value: change.target };
    });
    return outcome(current.revision, { command: operation.name, ...target });
  } catch (error) {
    return fail('COMMAND_FAILED', error instanceof Error ? error.message : 'The requested operation failed.');
  }
}

function buildScriptPlanFromCommand(
  project: Project,
  command: Extract<DesktopAutomationRendererRequest['command'], { name: 'script.plan' | 'script.apply' }>,
): ScriptPerformancePlan {
  const baseOptions = {
    direction: command.direction, inheritDirectorPreferences: command.inheritDirectorPreferences,
    ...(command.defaultDurationMs !== undefined ? { defaultDurationMs: command.defaultDurationMs } : {}),
    ...(command.speechPace !== undefined ? { speechPace: command.speechPace } : {}),
    ...(command.extendShotForPerformance !== undefined ? { extendShotForPerformance: command.extendShotForPerformance } : {}),
  };
  if (!Object.keys(command.audioByOrdinal ?? {}).length && !Object.keys(command.dialogueDurationByOrdinal ?? {}).length) {
    return planScriptPerformance(project, command.script, {
      ...baseOptions,
      ...(command.excludedDirectiveIds
        ? { overrides: { excludedDirectiveIds: command.excludedDirectiveIds } }
        : {}),
    });
  }
  // Map 1-based ordinal overrides to stable draftRowIds via the same shared planner.
  const initial = planScriptPerformance(project, command.script, baseOptions);
  const audioByDraftRowId: Record<string, ScriptDialogueAudioOverride> = {};
  const dialogueDurationByDraftRowId: Record<string, number> = {};
  for (const row of initial.dialogues) {
    const ordinal = String(row.ordinal);
    const duration = command.dialogueDurationByOrdinal?.[ordinal];
    if (duration !== undefined) dialogueDurationByDraftRowId[row.draftRowId] = duration;
    const override = command.audioByOrdinal?.[ordinal];
    if (override) {
      audioByDraftRowId[row.draftRowId] = {
        ...(override.audioAssetId !== undefined ? { audioAssetId: override.audioAssetId } : {}),
        ...(override.sourceStartMs !== undefined ? { sourceStartMs: override.sourceStartMs } : {}),
        ...(override.sourceEndMs !== undefined ? { sourceEndMs: override.sourceEndMs } : {}),
      };
    }
  }
  return planScriptPerformance(project, command.script, {
    ...baseOptions,
    previousDialogueRows: initial.dialogueDraftRows,
    overrides: {
      audioByDraftRowId,
      dialogueDurationByDraftRowId,
      ...(command.excludedDirectiveIds ? { excludedDirectiveIds: command.excludedDirectiveIds } : {}),
    },
  });
}

export function summarizeScriptPlan(plan: ScriptPerformancePlan, bindingBase?: Project): Record<string, unknown> {
  const baseIds = bindingBase ? new Set([
    ...bindingBase.assets.map(item => item.id), ...bindingBase.characters.map(item => item.id),
    ...bindingBase.animations.map(item => item.id),
  ]) : undefined;
  type BindingRef = { assetId: string } | { characterId: string } | { animationId: string } | { kind: 'empty' };
  const isProvisional = (ref: BindingRef) => {
    const id = 'assetId' in ref ? ref.assetId : 'characterId' in ref ? ref.characterId : 'animationId' in ref ? ref.animationId : null;
    return id !== null && !baseIds?.has(id);
  };
  const summarizeMatch = <Ref extends BindingRef>(match: {
    queryName: string | null; status: string; selectedRef: Ref | null;
    candidates: readonly { name: string; ref: Ref }[];
  }) => ({
    name: match.queryName, status: match.status, selected: match.selectedRef,
    ...(match.selectedRef && isProvisional(match.selectedRef) ? { provisional: true } : {}),
    ...(match.status === 'ambiguous' ? {
      candidateCount: match.candidates.length,
      candidates: match.candidates.slice(0, 8).map(({ name, ref }) => ({ name, ref, ...(isProvisional(ref) ? { provisional: true } : {}) })),
    } : {}),
  });

  return {
    ...(plan.direction ? { direction: plan.direction, directedShots: plan.candidateProject?.shots.filter(shot => plan.createdShotIds.includes(shot.id))
      .map(shot => ({ shotId: shot.id, style: shot.direction?.style.name, continuityWarnings: shot.direction?.continuityWarnings ?? [],
        cameraKeyCount: shot.camera?.keys.length ?? 0,
        framing: shot.camera?.keys.map(({ timeMs, zoom, centerX, centerY }) => ({ timeMs, zoom, centerX, centerY })),
      })) } : {}),
    applicableBlockCount: plan.applicableBlockCount,
    scheduledDialogueCount: plan.scheduledDialogueCount,
    unreadyDialogueCount: plan.unreadyDialogueCount,
    readyPerformanceCount: plan.readyPerformanceCount,
    issuePerformanceCount: plan.issuePerformanceCount,
    skippedPerformanceCount: plan.skippedPerformanceCount,
    hasIssues: plan.hasIssues,
    createdShotIds: plan.createdShotIds,
    dialogueIdByDraftRowId: plan.dialogueIdByDraftRowId,
    parseIssues: plan.parsed.sceneParseIssues,
    blocks: plan.blocks.map((block) => ({
      blockIndex: block.scene.blockIndex,
      shotName: block.scene.shotName,
      applicable: block.scene.applicable,
      createdShotId: block.scene.createdShotId,
      finalDurationMs: block.finalDurationMs,
      extendedForAudio: block.extendedForAudio,
      extendedForPerformance: block.extendedForPerformance,
      issues: block.scene.issues,
      directorPreferences: plan.candidateProject?.shots.find(shot => shot.id === block.scene.createdShotId)?.direction?.preferenceReceipt,
      effectiveDirectorStyle: plan.candidateProject?.shots.find(shot => shot.id === block.scene.createdShotId)?.direction?.style,
      ...(baseIds ? {
        bindings: {
          scope: 'plan',
          background: { ...summarizeMatch(block.scene.background), layerId: block.scene.backgroundLayerId },
          cast: block.scene.cast.map(({ index, match, layerId }) => ({ index, ...summarizeMatch(match), layerId })),
          props: block.scene.props.map(({ index, match, layerId }) => ({ index, ...summarizeMatch(match), layerId })),
        },
      } : {}),
    })),
    dialogues: plan.dialogues.map((row) => ({
      draftRowId: row.draftRowId,
      ordinal: row.ordinal,
      blockIndex: row.blockIndex,
      speakerName: row.speakerName,
      text: row.text,
      status: row.status,
      shotId: row.shotId,
      dialogueId: row.dialogueId,
      audioClipId: row.audioClipId,
      startMs: row.startMs,
      endMs: row.endMs,
      issueCode: row.issueCode,
      issueMessage: row.issueMessage,
    })),
    performances: plan.performances.map((row) => ({
      directiveId: row.directiveId,
      blockIndex: row.blockIndex,
      dialogueOrdinal: row.dialogueOrdinal,
      draftRowId: row.draftRowId,
      dialogueId: row.dialogueId,
      shotId: row.shotId,
      layerId: row.layerId,
      action: row.action,
      actionLabel: row.actionLabel,
      startMs: row.startMs,
      endMs: row.endMs,
      requiredShotDurationMs: row.requiredShotDurationMs,
      status: row.status,
      eventIds: row.eventIds,
      ...(row.motionKeyTimes ? { motionKeyTimes: row.motionKeyTimes } : {}),
      ...(row.motionKeys ? { motionKeys: row.motionKeys } : {}),
      ...(row.cameraKeyTimes ? { cameraKeyTimes: row.cameraKeyTimes } : {}),
      ...(row.anchorCoverage ? { anchorCoverage: row.anchorCoverage } : {}),
      issueCode: row.issueCode,
      issueMessage: row.issueMessage,
    })),
  };
}

type NativeGeometry = typeof import('../../domain/native-graphic-geometry');

export async function executeDesktopNativeGeometry(request: DesktopAutomationRendererRequest,
  canCommit: () => boolean, previewDraft: Parameters<typeof executeDesktopAutomation>[1]): Promise<DesktopAutomationResult> {
  if (Date.now() >= request.deadlineMs) return fail('TIMEOUT', 'The desktop command expired.');
  const geometry = await import('../../domain/native-graphic-geometry');
  if (!canCommit()) return fail('UNAVAILABLE', '编辑已暂停，请重新操作。');
  // Recheck deadline, live session, revision and operation ownership after loading.
  return executeDesktopAutomation({ ...request, geometry }, previewDraft);
}

export function executeDesktopAutomation(request: MeasuredEditRequest & { readonly geometry?: NativeGeometry; episodeAudioMs?: ReadonlyMap<string, number>; recordingSteps?: ReadonlyMap<string, RecordingSteps> },
  previewDraft: (project: Project, shotId: string, range?: 'project' | 'shot', geometry?: EditorialPreviewGeometry, retained?: RetainedRehearsalPreview) => boolean, verifiedIntentMedia?: string | ReadonlySet<string>, graphicSourceSvg?: string, voiceLevelVerified?: true, unavailableOcclusionAssets?: ReadonlySet<string>, occlusionLegacyCameraMode: 'static' | 'speaker-focus' = 'static', readPreviewGeneration?: () => number | undefined,
  closePreview?: () => void): DesktopAutomationResult {
  if (Date.now() >= request.deadlineMs) return fail('TIMEOUT', 'The desktop command expired.');
  const command = request.command;
  if (command.name === 'state') return readState(request);
  if (command.name === 'script.compare') {
    return fail('UNAVAILABLE', 'Retained plan comparison requires the formal desktop Genesis transaction.');
  }
  if (command.name === 'production.reconcile') {
    return fail('UNAVAILABLE', 'Production reconciliation requires the formal desktop Genesis transaction.');
  }
  if (command.name === 'asset.import' || command.name === 'resource.source' || command.name === 'resource.library' || command.name === 'resource.preview' || command.name === 'resource.apply' ||
      command.name === 'fla.raster.import' || command.name === 'fla.sound.import' || command.name === 'fla.snapshot.import' || command.name === 'fla.sequence.import' || command.name === 'fla.video.import' || command.name === 'fla.graphic.import' || command.name === 'fla.parts.import' || command.name === 'fla.parts.import.status') {
    return fail('UNAVAILABLE', 'Asset import requires the guarded desktop dispatch.');
  }
  if (command.name === 'audio.mix.preview' || command.name === 'audio.mix.apply' || command.name === 'audio.marker.remove' ||
      command.name === 'audio.search' || command.name === 'audio.event.preview' || command.name === 'audio.event.apply')
    return fail('UNAVAILABLE', '请通过本机工作台核对原录音。');
  if (command.name === 'audio.onset') return fail('UNAVAILABLE', '起音分析需要读取本地录音。');
  if (command.name === 'dialogue.voice.splice.analyze' || command.name === 'dialogue.voice.splice.preview') return fail('UNAVAILABLE', '口型分析需要本地录音读取。');
  if (command.name === 'graphic.palette.plan' || command.name === 'graphic.palette.apply')
    return fail('UNAVAILABLE', '元件配色需要桌面编辑器读取工程图形。');
  if (command.name === 'graphic.native.trace.plan' || command.name === 'graphic.native.trace.apply')
    return fail('UNAVAILABLE', 'Bitmap tracing requires the guarded image decoder.');
  if (command.name === 'resource.part-source') return fail('UNAVAILABLE', 'Asset provenance requires the guarded desktop file read.');
  if (command.name === 'asset.image.read' || command.name === 'animation.frame.read' || command.name === 'character.appearance.read') return fail('UNAVAILABLE', 'Image observation requires the official desktop dispatch.');
  if (command.name === 'asset.delete') return fail('UNAVAILABLE', 'Asset deletion requires the guarded desktop dispatch.');
  if (command.name === 'query') return queryDesktopProject(request.sessionId, command.target, command.snapshot);
  if (command.name === 'project.create' || command.name === 'project.open' || command.name === 'project.close' || command.name === 'project.save') {
    return fail('UNAVAILABLE', 'Project lifecycle commands require the official desktop dispatch.');
  }
  if (command.name === 'completion.plan' || command.name === 'completion.apply') {
    return fail('UNAVAILABLE', '批量完善需要正式桌面会话。');
  }
  if (command.name === 'visual.plan' || command.name === 'visual.apply' || command.name === 'visual.supplement') {
    return { ok: false, code: 'UNAVAILABLE', message: '视觉编辑需要正式桌面会话。' };
  }
  if (command.name === 'character.appearance.plan' || command.name === 'character.appearance.apply' || command.name === 'character.appearance.source') {
    return fail('UNAVAILABLE', 'Character appearance commands require the guarded desktop dispatch.');
  }
  const canonical = editorProjectStore.getSnapshot();
  const view = editorProjectStore.getEditingSnapshot();
  const current = 'shotId' in command && view?.project.shots.some(shot => shot.id === command.shotId)
    ? view : canonical;
  if (!current || command.session.sessionId !== request.sessionId || command.session.projectId !== current.project.id ||
    command.session.instanceId !== editorProjectStore.getProjectInstanceId()) {
    return fail('STALE_SESSION', 'The original desktop Project session is no longer active. Read state again.');
  }
  // These commands commit synchronously after leaving the desktop queue. Check the
  // live revision here, not when the socket request arrives. Keep the existing
  // arrangement path's version check and v1 error contract unchanged.
  if ('expectedRevision' in command && command.expectedRevision !== undefined &&
      command.name !== 'arrangement.edit' && command.name !== 'arrangement.apply' &&
      command.expectedRevision !== current.revision) {
    return fail('REVISION_CONFLICT', 'Project changed. Read its revision again.');
  }
  const history = editorProjectStore.history;
  const finishAutomation = !request.workbenchTurn && history.beginAutomation(request.requestId, (before, after) => {
    if (history.protectsRedo()) {
      throw Error('导演正在比较历史版本，请重做到头或在工作台明确采纳后重新核对。');
    }
    // Use the same nested assets, cast and shared scene dependency closure
    // as final-shot review. Never replace a live gesture with a stale draft.
    for (const draft of [depthPreviewStore.getSnapshot(), opacityPreviewStore.getSnapshot(), positionAuthoringSessionStore.getSnapshot()]) {
      if (!draft) continue;
      const target = before.shots.find(shot => shot.id === draft.shotId);
      const next = after.shots.find(shot => shot.id === draft.shotId);
      if (!target || !next || before.width !== after.width || before.height !== after.height || before.fps !== after.fps ||
          !sameSerializedValue(captureShotInputs(before, target), captureShotInputs(after, next))) {
        throw Error('导演仍在试调此镜头，请在应用或取消后重新核对。');
      }
    }
  });
  try {
    if (command.name === 'undo' && command.correctionOf && (command.correctionOf !== request.correctionTarget ||
        !history.canCorrect(command.correctionOf))) {
      return fail('REVISION_CONFLICT', '仅可纠正当前连接刚刚生效、仍在栈顶的编辑。');
    }
    editorProjectStore.assertProjectOperationIdle();
    if (command.name === 'episode.retake') {
      if (command.auditionDialogueId && command.mode !== 'plan') return fail('INVALID_REQUEST', '试听只支持预演模式。');
      if (command.mode === 'plan' && (command.lines.length > 1 || command.inspectBatch || command.auditionDialogueId)) {
        const inspected = inspectRetakeEpisode(
          current.project,
          command,
          id => editorProjectStore.assertAssetNotDeleting(id),
          request.episodeAudioMs,
          request.recordingSteps,
        );
        if (Date.now() >= request.deadlineMs) return fail('TIMEOUT', '换录已超时，未写入工程。');
        return outcome(current.revision, {
          status: inspected.canApplyWholeBatch ? 'planned' : 'conflicts',
          canApplyWholeBatch: inspected.canApplyWholeBatch,
          conflicts: inspected.conflicts,
          ...(command.auditionDialogueId && { audition: previewRetakeLine(current, command, inspected, previewDraft) }),
          auditionableDialogueIds: inspected.auditionableDialogueIds,
          lineReports: inspected.lineReports,
          ...(inspected.wholeBatchResult ? inspected.wholeBatchResult.receipt : {}),
        });
      }
      const result = retakeEpisode(current.project, command, id => editorProjectStore.assertAssetNotDeleting(id), request.episodeAudioMs, request.recordingSteps);
      if (Date.now() >= request.deadlineMs) return fail('TIMEOUT', '换录已超时，未写入工程。');
      const preview = command.mode === 'plan';
      if (!preview && result.project !== current.project)
        editorProjectStore.editProject(() => result.project, command.selectedDialogueIds ? '采纳换录子集' : '整组换录');
      return outcome(current.revision, { status: preview ? 'planned' : result.project === current.project ? 'reused' : 'applied',
        ...result.receipt });
    }
    if (command.name === 'episode.compile') {
      if (command.sheet.version === 2) {
        const sheet = command.sheet;
        if (command.shotId !== undefined || command.mode === 'apply' && sheet.operation !== 'update')
          return fail('INVALID_REQUEST', '新建整集在编辑器只支持计划模式。');
        const source = current.project.genesisScriptSources?.find(row => row.id === sheet.update?.sourceId);
        const sourceOperationId = mixedEpisodeUpdateOperationId(current.project, sheet);
        if (command.mode === 'apply' && source?.lastOperationId === sourceOperationId) {
          // Only the last accepted operation identity is durable. Recompute
          // outstanding rows read-only against the current source version;
          // never claim the previous draft was complete or still matches.
          let currentPlan: ReturnType<typeof planMixedEpisodeSheet>['receipt'] | undefined;
          try {
            currentPlan = planMixedEpisodeSheet(current.project, sheet).receipt;
          } catch { /* Prior admission is still known; current gaps are not. */ }
          if (Date.now() >= request.deadlineMs) currentPlan = undefined;
          return outcome(current.revision, { status: 'reused', sourceId: source.id, sourceOperationId,
            replayed: true, writtenShots: 0, originalCompletion: 'unknown',
            ...(currentPlan ? { currentPlan } : { currentPlanStatus: 'unavailable' }),
            message: '已认回最后一次采纳凭据，原单完整度未留存；当前差额如上，不重新写入。' });
        }
        if (command.mode === 'apply' && (!source || (source.lastOperationId ?? null) !== sheet.expectedSourceOperationId))
          return fail('REVISION_CONFLICT', '保存的剧本来源或来源操作版本不匹配。');
        const plan = planMixedEpisodeSheet(current.project, sheet);
        if (Date.now() >= request.deadlineMs) return fail('TIMEOUT', '制作单已超时，未写入镜头。');
        if (command.mode === 'plan') {
          const draft = plan.preview;
          const shot = draft?.project.shots.find(item => item.id === draft.shotId);
          // The player can switch to the whole project. Only the requested
          // candidate has passed the planner's preview permission check.
          const previewed = !!(draft && shot && previewDraft(
            { ...draft.project, shots: [shot], activeEditorialSequenceId: undefined }, shot.id, 'shot',
            { width: draft.project.width, height: draft.project.height, fit: 'contain', readOnlySource: current.project }));
          rememberEpisodePlan({ snapshot: current, instanceId: command.session.instanceId, receipt: plan.receipt });
          return outcome(current.revision, { ...plan.receipt, previewed });
        }
        if (!plan.localUpdate || sheet.productionMode === 'strict' && !plan.receipt.complete)
          return fail('INVALID_REQUEST', '本次更新含尚未支持的素材、录音、时序或未解决要求，请先核对计划。');
        const { project, changedShotIds, createdShots, removedShotIds, movedOccurrence } = plan.localUpdate;
        if (!changedShotIds.length && !movedOccurrence) return outcome(current.revision, { ...plan.receipt,
          status: plan.receipt.complete ? 'reused' : 'retained', sourceId: source!.id,
          sourceOperationId: source!.lastOperationId ?? null });
        editorProjectStore.editProject(() => ({ ...project, genesisScriptSources: project.genesisScriptSources?.map(row =>
          row.id === source!.id ? { ...row, lastOperationId: sourceOperationId } : row) }), {
          label: '采纳整集制作单修改', guard: { snapshot: current, projectInstanceId: command.session.instanceId,
            onStale: () => Error('工程已变更，请重新预览剧本差异。') },
        });
        return outcome(current.revision, { ...plan.receipt, status: 'applied', sourceId: source!.id, sourceOperationId,
          shots: plan.receipt.shots.map(row => ({ ...row, requirements: row.requirements.map(item =>
            item.status === 'candidate-bound' ? { ...item, status: 'satisfied' } : item) })),
          ...(createdShots.length && { createdShots }), ...(removedShotIds.length && { removedShotIds }),
          impact: { ...plan.receipt.impact, writtenShots: changedShotIds.length,
            ...(movedOccurrence && { movedOccurrence }) }, changedShotIds });
      }
      if (!command.shotId) return fail('INVALID_REQUEST', '旧制作单要求镜头编号。');
      const result = compileEpisodeScene(current.project, { ...command, shotId: command.shotId, sheet: command.sheet }, id => editorProjectStore.assertAssetNotDeleting(id), request.episodeAudioMs);
      if (Date.now() >= request.deadlineMs) return fail('TIMEOUT', '制作单已超时，未写入镜头。');
      const preview = command.mode === 'plan';
      if (!preview && result.project !== current.project) {
        editorProjectStore.editProject(() => result.project, '按制作单编排镜头');
      }
      return outcome(current.revision, { status: preview ? 'planned' : result.project === current.project ? 'reused' : 'applied',
        ...result.receipt });
    }
    if (command.name === 'director.unit.apply') {
      if (!request.productionOperationId) return fail('INVALID_REQUEST', 'A formal production operation is required.');
      const plan = planDesktopDirectorUnit(current.project, command.revision, (target, value) => {
        const { shotId } = command.revision;
        if (target.kind === 'shot-title') return editProject(current.project, { name: 'shot.rename', shotId, title: value as string }).project;
        if (target.kind === 'dialogue-text') return editProject(current.project, { name: 'dialogue.update', shotId,
          dialogueId: target.dialogueId, text: value as string }).project;
        return editProject(current.project, { name: 'layer.keyframe', shotId, layerId: target.layerId,
          edit: { kind: 'upsert', timeMs: target.timeMs, values: { [target.property]: value as number } } }).project;
      });
      const commitStarted = performance.now();
      if (plan.project !== current.project) editorProjectStore.editProject(() => plan.project, '导演返工');
      const commitMs = performance.now() - commitStarted;
      let after: string | null = null;
      try { after = plan.verify(editorProjectStore.getSnapshot()!.project); } catch { /* Preserve the already committed edit and receipt. */ }
      return outcome(current.revision, { directorReceipt: plan.review, revisionEvidence: { ...plan.evidence,
        after, verification: after === null ? 'unavailable' : plan.evidence.verification, commitMs } });
    }
    if (command.name === 'director.review') {
      const saved = request.directorReceipt;
      const action = command.action;
      if ((action.kind !== 'reverse' && action.kind !== 'restore') || !saved || saved.id !== action.reviewId ||
        (action.kind === 'restore' && saved.revisionOf?.kind !== 'reverse')) {
        return fail('INVALID_REQUEST', 'This review has not been verified by the desktop editor.');
      }
      if (action.receiptOnly) return fail('INVALID_REQUEST', 'A receipt lookup cannot dispatch an editor operation.');
      const groups = action.kind === 'reverse' ? action.groups : undefined;
      const selection = action.kind === 'reverse' ? action.selection : undefined;
      const preserveConflicts = action.kind === 'reverse' ? action.preserveConflicts : undefined;
      if (preserveConflicts && !selection && !saved.styleChoice)
        return fail('INVALID_REQUEST', 'Choose a recorded style or source selection before preserving conflicts.');
      if (selection && !directorSelections(saved).some(source =>
        source.candidateId === selection.candidateId && source.candidateVersion === selection.candidateVersion &&
        source.selectionId === selection.selectionId)) {
        return fail('INVALID_REQUEST', 'A requested source selection does not belong to this Director review.');
      }
      const known = directorReverseGroups(saved);
      if (groups?.some(requested => !known.some(group => group.shotId === requested.shotId && group.kind === requested.kind))) {
        return fail('INVALID_REQUEST', 'A requested reverse group does not belong to this Director review.');
      }
      const reversed = reverseDirectorReview(current.project, saved, groups, selection, preserveConflicts);
      if (action.preview) {
        const descriptions = (groups ?? known).map(group => {
          const result = reverseDirectorReview(current.project, saved, [group]);
          return { ...group, status: result.conflicts.length ? 'conflict' : result.project === current.project ? 'already-reversed' : 'available',
            conflicts: result.conflicts };
        });
        return outcome(current.revision, { status: 'preview', reviewId: saved.id, groups: descriptions, conflicts: reversed.conflicts,
          ...(saved.savedPerformance && reversed.project !== current.project && !reversed.conflicts.length &&
            { savedTake: saved }),
          ...(selection && { selection }), selections: directorSelections(saved, current.project),
          ...(action.kind === 'reverse' && reversed.conflicts.length && {
            keyConflicts: directorKeyConflictValues(current.project, saved, reversed.conflicts),
          }),
          ...(reversed.keptConflicts.length > 0 && { keptConflicts: reversed.keptConflicts }),
          wouldChange: reversed.project !== current.project });
      }
      if (reversed.conflicts.length) return { ok: true, data: { status: 'conflict', reviewId: saved.id,
        conflicts: reversed.conflicts, revision: current.revision,
        ...(action.kind === 'reverse' && { keyConflicts: directorKeyConflictValues(current.project, saved, reversed.conflicts) }) } };
      const title = action.kind === 'restore' ? '恢复指定返工' : '撤回指定返工';
      let directorRevisionReceipt: ReturnType<typeof prepareDirectorReview> | undefined;
      const operationId = action.operationId;
      if (reversed.project !== current.project) editorProjectStore.editProject(() => ({
        ...reversed.project, updatedAt: new Date().toISOString(),
      }), { label: title, ...(operationId ? { beforeCommit: (before: Project, after: Project) => {
          // Preflight the exact canonical result, including ordinary effect
          // follow-through, before any history change or project revision.
          directorRevisionReceipt = prepareDirectorReview(directorReviewSource(before, saved), directorReviewSource(after, saved), saved.shotIds, title,
            { allowSharedDefinitions: saved.sharedScope, allowSharedScenes: saved.sharedScope },
            { id: operationId, revisionOf: { kind: action.kind, reviewId: saved.id, selection, preserveConflicts, groups } });
          const styleRevisionScope = directorStyleOccurrenceScope(saved);
          if (styleRevisionScope) directorRevisionReceipt = { ...directorRevisionReceipt, styleRevisionScope };
          const artworkVersions = saved.artworkVersions?.filter(({ shotId, sharedDefinition }) =>
            directorRevisionReceipt?.changes.some(({ path: [root, owner] }) => root && 'field' in root &&
              (root.field === 'shots' && owner && 'id' in owner && owner.id === shotId ||
               sharedDefinition && root.field === 'characters' && directorRevisionReceipt?.sharedShotIds?.includes(shotId))))
            .map(({ shotId, before, after, sharedDefinition }) => ({ shotId, before: after, after: before, ...(sharedDefinition && { sharedDefinition }) }));
          if (artworkVersions?.length) directorRevisionReceipt = { ...directorRevisionReceipt, artworkVersions };
        } } : {}) });
      return outcome(current.revision, { status: action.kind === 'restore' ? 'restored' : 'reversed', reviewId: saved.id,
        ...(groups && { groups }), ...(selection && { selection }),
        ...(reversed.keptConflicts.length > 0 && { keptConflicts: reversed.keptConflicts }),
        ...(directorRevisionReceipt && { directorRevisionReceipt }) });
    }
    if (command.name === 'rehearsal') return executeDesktopRehearsal(command, {
      current, directorReceipt: request.directorReceipt,
      occurrenceKeyMediaProbe: request.occurrenceKeyMediaProbe, verifiedVisibleHandMarkId: request.verifiedVisibleHandMarkId,
      readPreviewGeneration, closePreview,
      verifiedSoundAssetId: typeof verifiedIntentMedia === 'string' ? verifiedIntentMedia : undefined,
      readLive: () => {
        const snapshot = editorProjectStore.getSnapshot();
        const instanceId = editorProjectStore.getProjectInstanceId();
        return snapshot && instanceId !== null ? { ...snapshot, instanceId } : undefined;
      },
      retainFailedSequence: typeof window !== 'undefined' && window.pandaStage?.desktopAutomation?.rehearsal
        ? async (setId, expectedRevision) => {
          const retained = await window.pandaStage.desktopAutomation.rehearsal({
            name: 'rehearsal', session: command.session, action: { kind: 'sequence-retain', setId, expectedRevision },
          });
          return retained.ok && retained.data.status === 'sequence-retained' && retained.data.setId === setId &&
            retained.data.revision === expectedRevision;
        } : undefined,
      verifiedDraft: request.rehearsalDraft, retainedScreening: request.retainedScreening, activateScreening: request.activateScreening, retainedSequence: request.retainedSequence, unavailableSequenceImages: request.unavailableSequenceImages, prepareConfirmation: request.prepareRehearsalConfirmation,
      confirmationId: request.rehearsalConfirmationId, voiceLevelVerified, mainRepairBudget: request.mainRepairBudget,
      edit: (project, operation) => {
        const scope = { session: command.session, expectedRevision: current.revision };
        const checkAsset = (id: string) => editorProjectStore.assertAssetNotDeleting(id);
        switch (operation.name) {
          case 'shot.comic-cue':
            return rehearseComicPerfCue(project, operation.shotId, operation.input);
          case 'shot.artwork-return': {
            checkAsset(operation.input.originalAssetId);
            checkAsset(operation.input.replacementAssetId);
            const proposal = planShotArtworkReturn(project, operation.input, operation.shotId);
            if (proposal.project === project) throw new Error('该镜头没有可安全换源的部件，请重查影响范围。');
            return proposal.project;
          }
          case 'character.seat-support':
            return planSeatSupport(project, { shotId: operation.shotId, ...operation.input }).project;
          case 'foot-contact.rehearse':
            return rehearseFootContact(project, operation);
          case 'subtitle.style.duplicate':
            return new SubtitleStyleService().duplicate(project, operation.styleId, operation.title);
          case 'subtitle.style.delete':
            return new SubtitleStyleService().remove(project, operation.styleId);
          case 'subtitle.style.edit':
            return new SubtitleStyleService().update(project, operation.styleId, operation.patch);
          case 'camera.edit':
            if (operation.edit.kind === 'coverage.inspect') throw new Error('Run coverage.inspect separately; it is a read-only inspection.');
            if (operation.edit.kind === 'preset.plan') throw new Error('Use camera preset.apply to rehearse the result.');
            return applyDesktopCameraEdit(project, { ...scope, ...operation }).project;
          case 'effects.marker.foot-contact':
            return setFootContactMarker(project, operation.shotId, operation.edit).project;
          case 'effects.marker.set':
            return setEffectMarker(project, operation.shotId, { id: operation.markerId, name: operation.title, timeMs: operation.timeMs }).project;
          case 'effects.retime': {
            const planned = planEffectCueRetime(project, operation.shotId, operation.cueId, operation.targetTimeMs, operation.audioPolicy);
            if (planned.receipt.conflicts.length) throw new Error(planned.receipt.conflicts[0]);
            return planned.project;
          }
          case 'effects.audio.timing':
            return setEffectCueAudioTiming(project, operation.shotId, operation.cueId, operation.clipId, operation.mode);
          case 'audio.place':
          case 'audio.edit':
          case 'dialogue.create':
          case 'dialogue.edit':
          case 'mouth.cue':
            return applyDesktopSoundEdit(project, { ...scope, ...operation }, checkAsset).project;
          case 'layer.place': {
            const asset = project.assets.find(row => row.id === operation.source.assetId);
            if (asset?.kind !== 'image' || asset.usage !== 'prop' || asset.sha256 !== operation.sourceSha256)
              throw new Error('道具图片的原生素材登记或版本已改变。');
            return applyDesktopStagingEdit(project, { ...scope, name: operation.name, shotId: operation.shotId,
              source: operation.source, position: operation.position }, checkAsset, operation.layerId).project;
          }
          case 'layer.controller.create-and-bind': {
            const { shotId, timeMs, actors, controllerLayerId } = operation;
            const shot = project.shots.find(row => row.id === shotId);
            for (const { layerId, characterId } of actors) {
              const layer = shot?.layers.find(row => row.id === layerId);
              if (layer?.source.kind !== 'character' || layer.source.characterId !== characterId) {
                throw new Error(`绑定的角色实例不匹配：${layerId}。`);
              }
            }
            return applyDesktopStagingEdit(project, { ...scope, name: operation.name, shotId, timeMs, pivot: operation.pivot,
              reuseExisting: operation.reuseExisting, childLayerIds: actors.map(actor => actor.layerId) }, checkAsset, controllerLayerId).project;
          }
          case 'layer.edit':
            return applyDesktopStagingEdit(project, { ...scope, ...operation }, checkAsset).project;
          case 'layer.temporal.edit':
            return applyDesktopLayerTemporal(project, { ...scope, ...operation }).project;
          case 'layer.visual.edit':
            return applyDesktopLayerVisual(project, { ...scope, ...operation }).project;
          case 'character.part.keyframe':
            return editPartMotion(project, { ...scope, ...operation });
          case 'character.steps.apply':
            return planCharacterSteps(project, operation);
          case 'character.face.keyframe':
            return editFaceMotion(project, { ...scope, ...operation });
          case 'character.bone.keyframe':
            return applyDesktopBoneKey(project, { ...scope, ...operation }).project;
          case 'motion.template.apply':
            return operation.edit.kind === 'expression'
              ? planCharacterAppearanceSwitch(project, { ...operation.edit, shotId: operation.shotId, layerId: operation.layerId })
              : planCharacterMotionTemplate(project, { ...operation.edit, shotId: operation.shotId, layerId: operation.layerId });
          case 'motion-preset.apply':
            return applyDesktopMotionPreset(project, { ...scope, ...operation }).project;
          case 'action.edit':
            return applyDesktopAction(project, { ...scope, ...operation }).project;
          case 'c02.batch':
          case 'c02.timeline':
          case 'c02.controller':
          case 'c02.skin':
          case 'c02.shared-scene':
            return applyDesktopProjectAuthoringCommand(project, { ...scope, ...operation }, checkAsset).project;
          default:
            return editProject(project, operation, request.faceImageBounds).project;
        }
      },
      preview: (project, shotId, retained, range, startPausedAtMs, verifyLiveSource, soundAudition) => {
        if (verifyLiveSource && (!canonical || editorProjectStore.getSnapshot() !== canonical)) return false;
        const geometry: EditorialPreviewGeometry | undefined = startPausedAtMs !== undefined || verifyLiveSource ? {
          width: project.width, height: project.height, fit: 'contain',
          ...(startPausedAtMs !== undefined && { startTimeMs: startPausedAtMs, startPaused: true }),
          ...(verifyLiveSource && canonical && { readOnlySource: canonical.project }),
          ...(soundAudition && { soundAudition }),
        } : undefined;
        return previewDraft(project, shotId, range ?? (geometry ? 'shot' : undefined), geometry, retained);
      },
      commit: (project, label) => {
        editorProjectStore.editProject(() => ({ ...project, updatedAt: new Date().toISOString() }), label ?? '确认排练候选');
        return editorProjectStore.getSnapshot()!.revision;
      },
    });
    if (command.name === 'editorial.reveal') {
      const { action, sequenceId } = command;
      const sequence = current.project.editorialSequences?.find(row => row.id === sequenceId);
      if (!sequence) return fail('NOT_FOUND', '找不到线索的作品序列。');
      if (action.kind === 'list') return { ok: true, data: { clues: (sequence.reveals ?? []).map(row => ({
        id: row.id, name: row.name, audienceTargetMs: row.audienceTargetMs })), revision: current.revision } };
      if (action.kind === 'knowledge-at') {
        const { clueId, characterId, occurrenceId, atMs } = action;
        const result = inspectEditorialKnowledgeAt(current.project, sequenceId, { clueId, characterId, occurrenceId, atMs });
        return { ok: true, data: { ...result, revision: current.revision, changed: false } };
      }
      if (action.kind === 'inspect') {
        const data = inspectEditorialReveal(current.project, sequenceId, action.clueId);
        const evidence = action.evidenceId ? data.evidence.find(row => row.id === action.evidenceId)?.resolution : undefined;
        const point = evidence?.status === 'located' ? evidence.location : action.audition === 'earliest' ? data.earliest : action.audition === 'target' ? data.target : undefined;
        const previewed = !!point && previewDraft({ ...current.project, activeEditorialSequenceId: sequenceId }, point.shotId, 'project',
          { width: current.project.width, height: current.project.height, fit: 'contain', startTimeMs: Math.max(0, point.atMs - (action.evidenceId ? 0 : 600)) });
        return { ok: true, data: { ...data, previewed, revision: current.revision } };
      }
      if (action.kind === 'save') {
        editorProjectStore.updateProject(saveEditorialReveal(current.project, sequenceId, action.clue), '记录线索知情与揭晓');
        return outcome(current.revision, { clueId: action.clue.id });
      }
      if (action.kind === 'order-plan' || action.kind === 'order-apply') {
        const plan = action.kind === 'order-plan' ? planEditorialRevealOrder(current.project, sequenceId, action.selection) :
          applyEditorialRevealOrder(current.project, sequenceId, action.selection, action.expectedPlanDigest);
        const { project, ...receipt } = plan;
        if (action.kind === 'order-plan') {
          const point = inspectEditorialReveal(project, sequenceId, receipt.rows[0]!.targetClueId).target;
          const previewed = !!action.previewInEditor && !!point && previewDraft({ ...project, activeEditorialSequenceId: sequenceId }, point.shotId, 'project',
            { width: current.project.width, height: current.project.height, fit: 'contain', startTimeMs: Math.max(0, point.atMs - 600) });
          return { ok: true, data: { ...receipt, previewed, revision: current.revision } };
        }
        if (plan.changed) editorProjectStore.updateProject(project, '只借两处独立音效揭晓顺序');
        return outcome(current.revision, receipt);
      }
      if (action.kind === 'move-visual') {
        const visual = moveEditorialRevealVisual(current.project, sequenceId, action.clueId, action.evidenceId, action.audienceTargetMs);
        const receipt = { clueId: action.clueId, takeId: visual.takeId, firstGateFrameMs: visual.firstGateFrameMs,
          firstGateFrame: visual.firstGateFrame, affected: visual.affected };
        if (action.previewOnly) {
          const point = inspectEditorialReveal(visual.project, sequenceId, action.clueId).target;
          const previewed = !!point && previewDraft({ ...visual.project, activeEditorialSequenceId: sequenceId }, point.shotId, 'project',
            { width: current.project.width, height: current.project.height, fit: 'contain', startTimeMs: Math.max(0, point.atMs - 600) });
          return { ok: true, data: { ...receipt, previewed, revision: current.revision } };
        }
        if (visual.project !== current.project) editorProjectStore.updateProject(visual.project, '采用独立观众画面揭晓');
        return outcome(current.revision, receipt);
      }
      const moved = action.standaloneSoundClipId
        ? moveEditorialRevealSound(current.project, sequenceId, action.clueId, action.standaloneSoundClipId, action.audienceTargetMs)
        : moveEditorialReveal(current.project, sequenceId, action.clueId, action.audienceTargetMs);
      if (moved.project !== current.project) editorProjectStore.updateProject(moved.project, '调整观众揭晓计划');
      return outcome(current.revision, { clueId: action.clueId, affected: moved.affected });
    }
    if (command.name === 'editorial.camera-borrow') {
      const { action } = command;
      if (action.kind === 'inspect') {
        const sequence = current.project.editorialSequences?.find(row => row.id === action.sequenceId);
        const receipt = sequence?.cameraBorrow;
        if (!sequence || !receipt) return fail('NOT_FOUND', '没有保存的摄影借用回执。');
        const previewed = action.preview ? previewDraft({ ...current.project, activeEditorialSequenceId: sequence.id }, receipt.targetShotId,
          'project', { ...receipt.targetSize, fit: receipt.targetFit === 'crop' ? 'cover' : 'contain' }) : false;
        return { ok: true, data: { sequenceId: sequence.id, name: sequence.name, receipt, occurrences: sequence.occurrences,
          previewed, revision: current.revision } };
      }
      const reference = request.cameraBorrowReference;
      if (action.kind === 'source' || !reference || reference.provenance.kind !== action.source.kind) {
        return fail('INVALID_REQUEST', '未获得已核对的保存来源，请重新选择。');
      }
      const planDigest = cameraBorrowPlanDigest(reference, action.target, current.revision, command.session);
      if (action.kind === 'apply' && action.expectedPlanDigest !== planDigest) {
        return fail('REVISION_CONFLICT', '来源、目标或画幅已变更；请重新检查同一摄影方案。');
      }
      const selection = action.source, identity = reference.provenance;
      if (selection.kind === 'manual-video' && (identity.kind !== 'manual-video' ||
          !current.project.assets.some(asset => asset.id === selection.assetId && asset.kind === 'video' &&
            asset.sha256 === identity.sha256))) {
        return fail('REVISION_CONFLICT', '手标对应的视频版本已变化。');
      }
      const plan = planCameraBorrow(current.project, reference, action.target);
      if (plan.status === 'unmatched') return { ok: true, data: { ...plan, revision: current.revision } };
      const { project, ...receipt } = plan;
      if (action.kind === 'plan') {
        const output = action.target.output;
        const preview = action.previewInEditor ? previewDraft({ ...project, activeEditorialSequenceId: plan.sequenceId },
          action.target.shotId, 'project', output && { width: output.width, height: output.height, fit: output.fit === 'crop' ? 'cover' : 'contain' }) : false;
        return { ok: true, data: { ...receipt, planDigest, previewed: preview, revision: current.revision } };
      }
      editorProjectStore.updateProject(project, '借鉴取景与切点');
      return outcome(current.revision, { ...receipt, status: 'applied' });
    }
    if (command.name === 'motion.template.plan' || command.name === 'motion.template.apply') {
      const { shotId, layerId, edit } = command;
      const project = edit.kind === 'expression'
        ? planCharacterAppearanceSwitch(current.project, { ...edit, shotId, layerId })
        : planCharacterMotionTemplate(current.project, { ...edit, shotId, layerId });
      const old = new Set(current.project.shots.find(item => item.id === shotId)!.timelineEvents.map(item => item.id));
      const events = project.shots.find(item => item.id === shotId)!.timelineEvents.filter(event => !old.has(event.id));
      if (command.name === 'motion.template.plan') return { ok: true, data: { revision: current.revision,
        events: events.map(({ type, startMs, endMs }) => ({ type, startMs, endMs })) } };
      editorProjectStore.editProject(() => project, '应用角色动作模板');
      return outcome(current.revision, { command: command.name, events });
    }
    if (command.name === 'prop.group.create') {
      editorProjectStore.assertAssetNotDeleting(command.input.assetId);
      const { project, ...receipt } = new PropGroupService().create(current.project, command.shotId, command.input);
      editorProjectStore.updateProject(project, '铺设独立小道具组');
      return outcome(current.revision, receipt);
    }
    if (command.name === 'prop.group.layout') {
      const { project, ...receipt } = new PropGroupService().layout(current.project, command.shotId, command.groupId, command.input, command.timeMs);
      editorProjectStore.updateProject(project, '重排普通小道具');
      return outcome(current.revision, receipt);
    }
    if (command.name === 'prop.group.member') {
      const project = new PropGroupService().switchMember(current.project, command.shotId, command.groupId, command.memberId, command.timeMs, command.action);
      editorProjectStore.updateProject(project, command.action === 'independent' ? '单独编辑道具' : '道具归组');
      return outcome(current.revision, { groupId: command.groupId, memberId: command.memberId, action: command.action });
    }
    if (command.name === 'prop.mouth-action.plan' || command.name === 'prop.mouth-action.apply') {
      const { project, ...receipt } = planPropMouthAction(current.project, command.shotId, command.input);
      if (command.name === 'prop.mouth-action.plan') {
        const previewed = command.previewInEditor === true && previewDraft(project, command.shotId, 'shot', {
          width: project.width, height: project.height, fit: 'contain', startTimeMs: frameTimeMs(command.input.graspFrame, project.fps),
        });
        return { ok: true, data: { ...receipt, status: 'planned', previewed, revision: current.revision } };
      }
      editorProjectStore.updateProject(project, '采纳嘴边开壳动作');
      return outcome(current.revision, { ...receipt, status: 'applied' });
    }
    if (command.name === 'prop.handoff.catch.plan' || command.name === 'prop.handoff.catch.apply') {
      const { project, ...receipt } = planAuthoredPropCatch(current.project, command.shotId, command.input);
      if (command.name === 'prop.handoff.catch.plan') {
        const previewed = command.previewInEditor === true && previewDraft(receipt.split ? editorialView(project, receipt.split.sequenceId) : project,
          command.shotId, receipt.split ? 'project' : 'shot', {
            width: project.width, height: project.height, fit: 'contain',
            startTimeMs: receipt.split?.startSequenceTime ?? (receipt.generatedFlight ? frameTimeMs(receipt.generatedFlight.startFrame) : Math.max(0, frameTimeMs(command.input.frame) - 400)),
          });
        return { ok: true, data: { ...receipt, previewed, revision: current.revision } };
      }
      if (command.input.holdRepair && !command.input.holdRepair.reviewedVisible)
        throw Error('握持修复仅为原生几何候选；实际画面确认无未知遮挡或有意滑动后才能采纳。');
      editorProjectStore.updateProject(project, receipt.holdRepair ? '采纳局部握持修复' : receipt.generatedFlight ? '采纳飞行接住' : '采纳已对齐的道具接住');
      return outcome(current.revision, { ...receipt, status: 'applied' });
    }
    if (command.name === 'prop.handoff.plan' || command.name === 'prop.handoff.apply') {
      const assisted = command.reach && planAssistedHandoff(current.project, command.shotId, command.input, command.reach);
      if (assisted?.status === 'constraint') {
        if (command.name === 'prop.handoff.apply') throw Error(assisted.message);
        const previewed = command.previewInEditor === true && assisted.firstMiss !== undefined &&
          previewDraft(current.project, command.shotId, 'shot', { width: current.project.width, height: current.project.height,
            fit: 'contain', startTimeMs: frameTimeMs(assisted.firstMiss) });
        return { ok: true, data: { ...assisted, revision: current.revision, previewed, changed: false } };
      }
      const { project, ...native } = assisted?.plan ?? planPropHandoff(current.project, command.shotId, command.input);
      const receipt = { ...native, ...(assisted && { attempts: assisted.attempts, chosen: assisted.chosen }) };
      if (command.name === 'prop.handoff.plan') {
        const previewed = command.previewInEditor === true && previewDraft(receipt.split ? editorialView(project, receipt.split.sequenceId) : project,
          command.shotId, receipt.split || receipt.transfer ? 'project' : 'shot');
        return { ok: true, data: { ...receipt, status: 'planned', previewed, revision: current.revision } };
      }
      editorProjectStore.updateProject(project, '采纳双人道具交接');
      return outcome(current.revision, { ...receipt, status: 'applied' });
    }
    if (command.name === 'character.appearance-turn.plan' || command.name === 'character.appearance-turn.apply') {
      const plan = planAppearanceTurn(current.project, command.shotId, command.input);
      if (plan.status === 'missing-angle') return { ok: true, data: { ...plan, revision: current.revision } };
      const { project, ...receipt } = plan;
      if (command.name === 'character.appearance-turn.plan') {
        const previewed = command.previewInEditor ? previewDraft(project, command.shotId, 'shot') : false;
        return { ok: true, data: { ...receipt, previewed, revision: current.revision } };
      }
      editorProjectStore.updateProject(project, '采纳转面装配');
      return outcome(current.revision, { ...receipt, status: 'applied' });
    }
    if (command.name === 'character.knee-audition.plan') {
      const plan = planKneeAudition(current.project, command.shotId, command.input);
      const receipt = kneeAuditionReceipt(plan);
      const previewed = command.preview && plan.status !== 'approximate' &&
        (command.preview === 'original' || plan.status === 'compatible')
        ? previewDraft(command.preview === 'candidate' && plan.status === 'compatible' ? plan.patchedPreview : plan.baselinePreview, command.shotId)
        : false;
      return { ok: true, data: { ...receipt, previewed, revision: current.revision } };
    }
    if (command.name === 'prop.rebound.plan' || command.name === 'prop.rebound.apply') {
      const plan = planPropRebound(current.project, { shotId: command.shotId, ...command.input });
      if (plan.status === 'constraint') return { ok: true, data: { ...plan, revision: current.revision } };
      const { project, ...receipt } = plan;
      if (command.name === 'prop.rebound.plan') {
        const previewed = command.previewInEditor && previewDraft(receipt.split ? editorialView(project, receipt.split.sequenceId) : project,
          command.shotId, receipt.split ? 'project' : 'shot',
          { width: project.width, height: project.height, fit: 'contain', startTimeMs: receipt.split?.startSequenceTime ?? frameTimeMs(command.input.startFrame) });
        return { ok: true, data: { ...receipt, ...(command.previewInEditor && { previewed }), revision: current.revision } };
      }
      editorProjectStore.updateProject(project, '编排道具单次接触');
      return outcome(current.revision, { ...receipt, status: 'applied' });
    }
    if (command.name === 'prop.door-grip.plan' || command.name === 'prop.door-grip.apply') {
      const result = planDoorGrip(current.project, { shotId: command.shotId, ...command.input });
      if (result.status === 'constraint') return { ok: true, data: { ...result, revision: current.revision } };
      const { project, ...receipt } = result;
      if (command.name === 'prop.door-grip.plan') {
        const previewed = command.previewInEditor ? previewDraft(project, command.shotId) : false;
        return { ok: true, data: { ...receipt, previewed, revision: current.revision } };
      }
      editorProjectStore.updateProject(project, '编排门手交接');
      return outcome(current.revision, { ...receipt, status: 'applied' });
    }
    if (command.name === 'character.reach.plan' || command.name === 'character.reach.apply') {
      const result = planCharacterReach(current.project, { shotId: command.shotId, ...command.input });
      if (result.status === 'constraint') return { ok: true, data: { ...result, revision: current.revision } };
      const { project, ...plan } = result;
      if (command.name === 'character.reach.plan') {
        const previewed = command.previewInEditor ? previewDraft(project, command.shotId, 'shot',
          { width: project.width, height: project.height, fit: 'contain', startTimeMs: frameTimeMs(plan.walk?.startFrame ?? command.input.approachFrame, project.fps) }) : false;
        return { ok: true, data: { ...plan, previewed, revision: current.revision } };
      }
      if (project !== current.project) editorProjectStore.updateProject(project, '编排伸手取物');
      return outcome(current.revision, { ...plan, status: 'applied' });
    }
    if (command.name === 'character.seat-support.plan' || command.name === 'character.seat-support.apply') {
      const { project, ...plan } = planSeatSupport(current.project, { shotId: command.shotId, ...command.input });
      if (command.name === 'character.seat-support.plan') {
        const previewed = command.previewInEditor ? previewDraft(project, command.shotId) : false;
        return { ok: true, data: { status: 'planned', ...plan, previewed, revision: current.revision } };
      }
      editorProjectStore.updateProject(project, '编排落座支撑');
      return outcome(current.revision, { status: 'applied', ...plan });
    }
    if (command.name === 'impact.rework.plan' || command.name === 'impact.rework.apply') {
      if (command.edit.kind === 'sound') editorProjectStore.assertAssetNotDeleting(command.edit.assetId);
      const { project, ...plan } = planImpactRework(current.project, command.locator, command.edit, command.protected);
      if (command.name === 'impact.rework.plan') {
        const previewed = command.preview ? previewDraft(
          impactPreviewProject(command.preview === 'original' ? current.project : project, command.locator.sequenceId, plan.previewRange),
          command.locator.shotId, 'project',
        ) : false;
        // Planned IDs are ephemeral; only the explicit Apply may create a take.
        return { ok: true, data: { status: 'planned', revision: current.revision, label: plan.label, direct: plan.direct,
          following: plan.following, preserved: plan.preserved, reviewOccurrenceIds: plan.reviewOccurrenceIds,
          previewRange: plan.previewRange, observation: plan.observation, previewed } };
      }
      editorProjectStore.updateProject(project, '采纳指定出镜的拍桌返工');
      return outcome(current.revision, { status: 'applied', ...plan });
    }
    if (command.name === 'character.steps.apply') {
      const next = planCharacterSteps(current.project, command);
      editorProjectStore.updateProject(next, '分步编排');
      const before = new Set(current.project.shots.find(shot => shot.id === command.shotId)?.timelineEvents.map(event => event.id));
      const steps = next.shots.find(shot => shot.id === command.shotId)!.timelineEvents.filter(event =>
        event.type === 'character-action' && !before.has(event.id));
      return outcome(current.revision, { steps, rhythmBasis: command.rhythm || command.rhythmSourceId ? 'borrowed-timing' : 'inferred',
        ...(command.rhythmSourceId ? { rhythmSourceId: command.rhythmSourceId } : {}), stopMs: command.endMs });
    }
    if (command.name === 'character.part.keyframe') {
      editorProjectStore.editProject(project => editPartMotion(project, command), '编辑分件关键帧');
      return outcome(current.revision, { command: command.name, partId: command.partId,
        ...(command.edit.kind === 'upsert-many' ? { requestedKeyCount: command.edit.keys.length } : {}) });
    }
    if (command.name === 'character.face.keyframe') {
      editorProjectStore.editProject(project => editFaceMotion(project, command), '编辑脸部关键帧');
      return outcome(current.revision, { command: command.name, layerId: command.layerId });
    }
    if (command.name === 'subtitle.style.edit') {
      editorProjectStore.editProject(project => new SubtitleStyleService().update(project, command.styleId, command.patch), '修改字幕样式');
      return outcome(current.revision, { command: command.name, styleId: command.styleId });
    }
    if (command.name === 'shot.environment.plan') {
      const { project, ...plan } = planEnvironment(current.project, command.shotId, command.input);
      const previewed = !!command.previewInEditor && !!plan.applied.length && previewDraft(project, command.shotId, 'shot');
      return { ok: true, data: { revision: current.revision, ...plan, previewed } };
    }
    if (command.name === 'shot.environment.apply') {
      const project = saveEnvironment(current.project, command.shotId, command.input, command.signature, command.takeName, command.activate);
      editorProjectStore.updateProject(project, '布景切版');
      return outcome(current.revision, { command: command.name, signature: command.signature, activated: command.activate,
        takeId: project.shotTakes?.find(set => set.shotId === command.shotId)?.takes.at(-1)?.id });
    }
    if (command.name === 'shot.mix.plan') {
      const { project, ...plan } = planShotMix(current.project, command.shotId, command.input);
      const previewed = !!command.previewInEditor && previewDraft(project, command.shotId, 'shot');
      return { ok: true, data: { revision: current.revision, ...plan, previewed } };
    }
    if (command.name === 'shot.mix.apply') {
      const project = adoptShotMix(current.project, command.shotId, command.input, command.signature, command.takeName, command.activate);
      editorProjectStore.updateProject(project, '镜头混搭');
      return outcome(current.revision, { command: command.name, signature: command.signature, activated: command.activate,
        takeId: project.shotTakes?.find(set => set.shotId === command.shotId)?.takes.at(-1)?.id });
    }
    if (command.name === 'motion.join.plan') {
      const { project, ...plan } = planMotionJoin(current.project, command.shotId, command.input);
      const rejected = rejectedMotionJoin(plan.signature);
      const previewed = !rejected && plan.status !== 'short' && !!command.previewInEditor &&
        previewDraft(project, command.shotId, 'shot');
      return { ok: true, data: { revision: current.revision, ...plan, rejected, previewed } };
    }
    if (command.name === 'motion.join.review') {
      reviewMotionJoin(current.project, command.shotId, command.input, command.signature, command.reject);
      return { ok: true, data: { revision: current.revision, rejected: command.reject } };
    }
    if (command.name === 'motion.join.apply') {
      const project = confirmMotionJoin(current.project, command.shotId, command.input, command.signature, command.saveAs);
      editorProjectStore.updateProject(project, '过渡试演');
      return outcome(current.revision, { command: command.name, signature: command.signature, saveAs: command.saveAs });
    }
    if (command.name === 'motion.mapping.sources') {
      const layer = current.project.shots.find(s => s.id === command.shotId)?.layers.find(l => l.id === command.layerId);
      const id = layer?.source.kind === 'character' ? layer.source.characterId : undefined;
      const target = current.project.characters.find(c => c.id === id);
      if (target?.mode !== 'adaptive-parts') return fail('COMMAND_FAILED', '请选择分件角色。');
      const { sources, references, fallback } = findBorrowableMotions(current.project, target, command.query);
      const offset = command.offset ?? 0;
      const rows = sources.slice(offset, offset + 40).map(({ character, action, group, occurrence, window, matched, channels }) => ({
        sourceCharacterId: character.id, sourceActionId: action.id, character: character.name, action: action.name,
        group, sourceOccurrence: occurrence, window, matched, channels,
      }));
      return { ok: true, data: { revision: current.revision, sources: rows, references: references.slice(offset, offset + 40),
        sourceCount: sources.length, referenceCount: references.length, fallback } };
    }
    if (command.name === 'motion.mapping.plan' || command.name === 'motion.mapping.apply') {
      const { project, receipt, actionId, eventId } = prepareMotionMapping(current.project, command);
      if (command.name === 'motion.mapping.plan') return { ok: true, data: { revision: current.revision, ...receipt } };
      if (!command.allowPartial && (receipt.missingSourcePartIds.length ||
        (command.boneRules?.length && receipt.missingSourceBoneIds.length))) {
        return fail('COMMAND_FAILED', 'Review unmapped parts and bones before applying.');
      }
      editorProjectStore.editProject(() => project, '映射角色动作');
      return outcome(current.revision, { command: command.name, ...receipt, actionId, eventId });
    }
    if (command.name === 'dialogue.voice.splice.plan') {
      const plan = planDialogueVoiceSplice(current.project, { ...command.selection, shotId: command.shotId, dialogueId: command.dialogueId });
      return outcome(current.revision, describeDialogueVoiceSplice(plan));
    }
    if (command.name === 'dialogue.script-line.voice.plan') {
      const plan = planScriptLineVoiceRevision(current.project, command);
      if (!command.shortAssetId) return outcome(current.revision, describeScriptLineVoiceRevision(plan));
      try {
        const short = planShortScriptLineVoiceAlternative(current.project, command, plan, command.shortAssetId);
        return outcome(current.revision, { ...describeScriptLineVoiceRevision(plan), shortRecording: describeScriptLineVoiceRevision(short.plan) });
      } catch (error) {
        return outcome(current.revision, { ...describeScriptLineVoiceRevision(plan),
          shortRecordingUnavailable: error instanceof Error ? error.message : '短录不可用。' });
      }
    }
    if (command.name === 'dialogue.script-line.voice.preview' || command.name === 'dialogue.script-line.voice.apply')
      return fail('UNAVAILABLE', '单句换录需要正式桌面录音分析和校验。');
    if (command.name === 'dialogue.script-line.plan' || command.name === 'dialogue.script-line.apply') {
      const plan = planScriptLineRevision(current.project, command);
      if (command.name === 'dialogue.script-line.plan') return outcome(current.revision, plan.impact);
      if (plan.impact.currentText !== command.expectedCurrentText) return fail('REVISION_CONFLICT', '当前对白已改变，请重新预览改稿影响。');
      editorProjectStore.updateProject(applyScriptLineRevision(current.project, plan), '采纳单句改稿文字');
      return outcome(current.revision, plan.impact);
    }
    if (command.name === 'dialogue.recording-review.decide') return fail('UNAVAILABLE', '逐句录音校对需要正式桌面录音校验。');
    if (command.name === 'dialogue.recording-review') {
      editorProjectStore.assertAssetNotDeleting(command.recordingAssetId);
      return { ok: true, data: { revision: current.revision, ...reviewDialogueRecording(current.project, command) } };
    }
    if (command.name === 'dialogue.alignment.inspect') {
      editorProjectStore.assertAssetNotDeleting(command.recordingAssetId);
      return { ok: true, data: { revision: current.revision, ...inspectDialogueAlignment(current.project, command) } };
    }
    if (command.name === 'dialogue.schedule.plan' || command.name === 'dialogue.schedule.apply') {
      const prepared = prepareDialogueSchedule(current.project, command, id => editorProjectStore.assertAssetNotDeleting(id), request.recordingSteps);
      if (!prepared.project) return { ok: true, data: { revision: current.revision, ...prepared.receipt } };
      const project = prepared.project;
      editorProjectStore.editProject(() => project, '对白配音排程');
      return outcome(current.revision, { command: command.name, ...prepared.receipt });
    }
    if (command.name === 'asset.replacement.plan' || command.name === 'asset.replacement.apply') {
      const prepared = prepareDesktopAssetReplacement(current.project, command,
        assetId => editorProjectStore.assertAssetNotDeleting(assetId));
      if (command.name === 'asset.replacement.plan') {
        return { ok: true, data: { revision: current.revision, ...prepared.receipt } };
      }
      if (!prepared.receipt.canApply) {
        return fail('COMMAND_FAILED', 'Replacement is not fully compatible in this scope. Read the plan and select compatible targets explicitly.');
      }
      editorProjectStore.editProject(() => prepared.project, '替换工程素材引用');
      return outcome(current.revision, { command: command.name, ...prepared.receipt });
    }
    if (isSharedAuthoringEdit(command)) {
      const restore = command.name === 'layer.keyframe' && command.edit.kind === 'retime-position-group' &&
        !command.edit.preview && command.edit.occurrenceId && shotStore.getCurrentShotId() === command.shotId
        ? captureOccurrenceSelection(command.shotId) : undefined;
      const change = editorProjectStore.editProjectWithResult<Record<string, unknown>>(
        project => applySharedAuthoringEdit(project, command, request.faceImageBounds),
        { replayEffects: restore && { afterUndo: restore, afterRedo: restore } },
      );
      return outcome(current.revision, { command: command.name, ...change.value });
    }
    if (command.name === 'project.settings') {
      const { title, exportPreferences } = command.settings;
      const updated = editorProjectStore.editProject(project => {
        const next = { ...project };
        if (title !== undefined) next.name = title;
        if (exportPreferences === null) delete next.exportPreferences;
        else if (exportPreferences !== undefined) next.exportPreferences = exportPreferences;
        return next;
      }, '修改工程设置');
      return outcome(current.revision, { command: command.name, projectId: updated.id,
        title: updated.name, exportPreferences: updated.exportPreferences ?? null });
    }
    if (command.name === 'audio.batch.plan' || command.name === 'audio.batch.apply') {
      const prepared = prepareDesktopAudioBatch(current.project, command,
        assetId => editorProjectStore.assertAssetNotDeleting(assetId));
      if (command.name === 'audio.batch.plan') return { ok: true, data: { revision: current.revision, ...prepared.value } };
      if (prepared.value.clampedCount && !command.allowClamped) {
        return fail('COMMAND_FAILED', 'Read the exact resulting trim in audio.batch.plan; use allowClamped only if that result is intended.');
      }
      editorProjectStore.editProject(() => prepared.project, '批量编辑独立音频');
      return outcome(current.revision, { command: command.name, ...prepared.value });
    }
    if (command.name === 'audio.place' || command.name === 'audio.edit' || command.name === 'dialogue.create' ||
        command.name === 'dialogue.edit' || command.name === 'mouth.cue') {
      const change = editorProjectStore.editProjectWithResult(project => applyDesktopSoundEdit(project, command,
        assetId => editorProjectStore.assertAssetNotDeleting(assetId), request.recordingSteps));
      return outcome(current.revision, { command: command.name, ...change.value });
    }
    if (command.name === 'action.edit') {
      const change = editorProjectStore.editProjectWithResult<ReturnType<typeof applyDesktopAction>['value']>(
        project => applyDesktopAction(project, command), '编辑角色动作');
      return outcome(current.revision, { command: command.name, ...change.value });
    }
    if (command.name === 'action.source.edit') {
      const change = editorProjectStore.editProjectWithResult(project => applyDesktopActionSource(project, command), '编辑角色动作片段来源');
      return outcome(current.revision, { command: command.name, ...change.value });
    }
    if (command.name === 'graphic.shape.edit') {
      const change = editorProjectStore.editProjectWithResult(project => applyDesktopGraphicShape(project, command, graphicSourceSvg), '编辑元件形状');
      return outcome(current.revision, { command: command.name, ...change.value });
    }
    if (command.name === 'graphic.node.author') {
      const change = editorProjectStore.editProjectWithResult(project => applyDesktopGraphicNodeAuthoring(project, command), '编辑元件内部节点');
      return outcome(current.revision, { command: command.name, ...change.value });
    }
    if (command.name === 'graphic.native.create') {
      const changed = editorProjectStore.editProjectWithResult(project => {
        const result = createBlankNativeGraphicDefinition(project, { name: command.title, width: command.width, height: command.height });
        return { project: result.project, value: { animationId: result.animationId, name: result.name } };
      }, '创建空白原生图形');
      return outcome(current.revision, { command: command.name, ...changed.value });
    }
    if (command.name === 'graphic.native.draw') {
      const changed = editorProjectStore.editProjectWithResult(project => {
        const result = setNativeGraphicDrawing(project, command);
        return { project: result.project, value: { animationId: result.animationId, frameOrdinal: result.authoredFrameOrdinal, nodePath: result.nodePath } };
      }, '绘制原生轮廓');
      return outcome(current.revision, { command: command.name, ...changed.value });
    }
    if (command.name === 'shot.structure') {
      const { action } = command;
      if (action.kind === 'list') return outcome(current.revision, { cuts: (current.project.shotSplitReceipts ?? [])
        .map(({ id, leftId, rightId, cutMs }) => ({ operationId: id, leftId, rightId, cutMs })) });
      if (action.expectedRevision !== current.revision) return fail('REVISION_CONFLICT', 'Project changed. Read its revision again.');
      const { project, ...result } = action.kind === 'split'
        ? planShotSplit(current.project, action.shotId, action.cutMs, action.operationId)
        : planShotMerge(current.project, action.operationId);
      const committed = action.commit && project !== current.project;
      if (committed) editorProjectStore.editProject(() => project, action.kind === 'split' ? '拆分镜头与剪辑引用' : '合并镜头与剪辑引用');
      return outcome(current.revision, { ...result, committed });
    }
    if (command.name === 'editorial.otio') {
      const { action } = command;
      if (action.kind === 'export') return outcome(current.revision, exportEditorialOtio(current.project, action.sequenceId, action.options));
      if (action.kind === 'import' && action.expectedRevision !== current.revision)
        return fail('REVISION_CONFLICT', 'Project changed. Read its revision again.');
      const { project, ...report } = importEditorialOtio(current.project, action.text, action.options);
      if (action.kind === 'import') editorProjectStore.editProject(() => project, '导入可编辑 OTIO 剪辑');
      return outcome(current.revision, report);
    }
    if (command.name === 'editorial.cut-continuity') {
      const { action } = command;
      if (action.kind === 'inspect') {
        const report = inspectEditorialCutContinuity(current.project, action.sequenceId, action.leftOccurrenceId, action.rightOccurrenceId);
        const side = report.status === 'ready' && action.preview
          ? (action.preview === 'left' ? report.left : report.right)
          : undefined;
        const previewed = Boolean(side && previewDraft(editorialView(current.project, action.sequenceId), side.shotId, 'project', {
          width: current.project.width, height: current.project.height, fit: 'contain', startTimeMs: side.timeMs, startPaused: true,
        }));
        return outcome(current.revision, { report, ...(action.preview ? { previewed } : {}) });
      }
      if (action.kind === 'jump') {
        const report = inspectEditorialCutContinuity(current.project, action.sequenceId, action.leftOccurrenceId, action.rightOccurrenceId);
        if (report.status !== 'ready') return fail('INVALID_REQUEST', report.reason);
        const subject = action.subjectKey
          ? report.subjects.find(row => row.key === action.subjectKey)
          : report.subjects.find(row => row.key === 'camera');
        if (!subject) return fail('INVALID_REQUEST', '未在当前切点找到对应的核对对象。');
        const target = action.side === 'left' ? subject.leftTarget : subject.rightTarget;
        if (!target) return fail('INVALID_REQUEST', '该对象仅存在于切点另一侧。');
        const jumped = jumpToEditorialCutTarget(current.project, target);
        if (!jumped && !target.pinnedNonActiveTake) return fail('INVALID_REQUEST', '找不到对应源镜头或图层。');
        return outcome(current.revision, {
          jumped,
          target,
          requiresTakeSwitch: target.pinnedNonActiveTake,
          sharedOccurrenceWarning: target.sharedOccurrenceCount > 1,
        });
      }
      if (action.expectedRevision !== current.revision) return fail('REVISION_CONFLICT', 'Project changed. Read its revision again.');
      if (action.kind === 'approve') {
        let next: Project;
        try {
          next = approveEditorialCutContinuity(current.project, {
            sequenceId: action.sequenceId,
            leftOccurrenceId: action.leftOccurrenceId,
            rightOccurrenceId: action.rightOccurrenceId,
            subjectKey: action.subjectKey,
            reason: action.reason,
            expectedScopeDigest: action.expectedScopeDigest,
          });
        } catch (error) {
          if (error instanceof EditorialCutContinuityConflictError) return fail('REVISION_CONFLICT', error.message);
          throw error;
        }
        if (next !== current.project) editorProjectStore.editProject(() => next, '认可跨切跳切');
        return outcome(current.revision, {
          report: inspectEditorialCutContinuity(editorProjectStore.getSnapshot()!.project, action.sequenceId, action.leftOccurrenceId, action.rightOccurrenceId),
        });
      }
      const next = revokeEditorialCutContinuityApproval(current.project, {
        sequenceId: action.sequenceId,
        leftOccurrenceId: action.leftOccurrenceId,
        rightOccurrenceId: action.rightOccurrenceId,
        subjectKey: action.subjectKey,
      });
      editorProjectStore.editProject(() => next, '撤回跨切认可');
      return outcome(current.revision, {
        report: inspectEditorialCutContinuity(editorProjectStore.getSnapshot()!.project, action.sequenceId, action.leftOccurrenceId, action.rightOccurrenceId),
      });
    }
    if (command.name === 'editorial.vertical-cut') {
      const { action } = command;
      if (action.kind === 'review') {
        const view = verticalCutPreview(current.project, action.sequenceId, action.portrait);
        return { ok: true, data: { ...view.audit, range: view.range, receipt: view.receipt, revision: current.revision,
          previewed: !!action.preview && previewDraft(view.project, view.shotId, 'project', view.geometry) } };
      }
      if (action.kind === 'remove-insert') {
        editorProjectStore.updateProject(removeVerticalInsert(current.project, action.sequenceId, action.occurrenceId), '仅撤回竖屏补镜');
        return outcome(current.revision, { status: 'insert-removed', sequenceId: action.sequenceId });
      }
      const digest = verticalCutDigest(current.revision, action.request, command.session);
      if ('expectedPlanDigest' in action && action.expectedPlanDigest !== digest)
        return fail('REVISION_CONFLICT', '授权范围有变化，请重新检查同一切口。');
      const plan = action.kind === 'fork.plan' || action.kind === 'fork.apply'
        ? forkVerticalCut(current.project, action.request) : planVerticalInsert(current.project, action.request);
      const { project, ...receipt } = plan;
      if (action.kind === 'fork.apply' || action.kind === 'insert.apply') {
        if (plan.audit.cutsProtectedRegion) return fail('INVALID_REQUEST', '裁切会挡住已标记需保留的区域；先调整位置或完整适配。');
        editorProjectStore.updateProject(project, action.kind === 'fork.apply' ? '另存竖屏序列' : '加入获准的竖屏补镜');
        return outcome(current.revision, { status: 'applied', ...receipt });
      }
      const view = action.preview ? verticalCutPreview(project, plan.sequenceId, true) : undefined;
      return { ok: true, data: { status: 'planned', ...receipt, planDigest: digest, revision: current.revision,
        previewed: !!view && previewDraft(view.project, view.shotId, 'project', view.geometry) } };
    }
    if (command.name === 'editorial.camera-cut') {
      const { action } = command;
      if (action.kind === 'director.plan' || action.kind === 'director.apply') {
        const digest = directorCameraDigest(current.revision, action.request, command.session);
        if (action.kind === 'director.apply' && action.expectedDigest !== digest)
          return fail('REVISION_CONFLICT', '已检查的摄影范围有变，请重新试拍。');
        const { project, ...receipt } = planDirectorCamera(current.project, action.request);
        if (action.kind === 'director.apply') {
          editorProjectStore.updateProject(project, '采纳独立导演机位');
          return outcome(current.revision, { ...receipt, status: 'applied' });
        }
        return { ok: true, data: { ...receipt, status: 'planned', planDigest: digest, revision: current.revision,
          previewed: !!action.preview && previewDraft(editorialView(project, receipt.sequenceId), receipt.shotId, 'project',
            { width: project.width, height: project.height, fit: 'contain', startTimeMs: receipt.startAtMs }) } };
      }
      if (action.kind === 'cut.apply') {
        const { project, ...receipt } = editSceneCut(current.project, action.request);
        editorProjectStore.updateProject(project, '写入摄影切点');
        return outcome(current.revision, { ...receipt, status: 'applied' });
      }
      if (action.kind === 'inspect') {
        const comparison = loadSceneCutComparison(current.project, action.sequenceId);
        return { ok: true, data: { ...comparison,
          ...(action.atMs !== undefined && { location: locateSceneCut(current.project, action.sequenceId, action.atMs) }),
          previewed: !!action.preview && previewDraft(editorialView(current.project, action.sequenceId), comparison.shotId, 'project',
            { width: current.project.width, height: current.project.height, fit: 'contain', startTimeMs: action.atMs ?? comparison.startMs, sceneCutEdits: 'saved-version' }),
          revision: current.revision } };
      }
      const digest = sceneCutPlanDigest(current.revision, action.request, command.session);
      if (action.kind === 'three.apply' && action.expectedDigest !== digest)
        return fail('REVISION_CONFLICT', '试剪范围有变，请重新检查。');
      const { project, ...receipt } = planSceneCuts(current.project, action.request);
      if (action.kind === 'three.apply') {
        editorProjectStore.updateProject(project, '保存三版摄影试剪');
        return outcome(current.revision, { ...receipt, status: 'applied' });
      }
      const comparison = loadSceneCutComparison(project, receipt.sequenceIds[0]);
      return { ok: true, data: { ...receipt, status: 'planned', comparison, planDigest: digest, revision: current.revision,
        previewed: !!action.preview && previewDraft(editorialView(project, receipt.sequenceIds[0]), receipt.shotId, 'project',
          { width: project.width, height: project.height, fit: 'contain', startTimeMs: comparison.startMs }) } };
    }
    if (command.name === 'editorial.presentation') {
      const { action } = command, project = current.project;
      const sequence = editorialSequence(project, action.sequenceId);
      if (!sequence) return fail('INVALID_REQUEST', '找不到要包装的作品序列。');
      if ('expectedRevision' in action && action.expectedRevision !== current.revision)
        return fail('REVISION_CONFLICT', 'Project changed. Read its revision again.');
      if (action.kind === 'list') return outcome(current.revision, { presentations: sequence.presentations ?? [],
        subtitles: sequence.subtitleCues ?? [], isImported: sequence.subtitleCues !== undefined });
      if (action.kind === 'srt.inspect') return outcome(current.revision, inspectSrt(action.text,
        editorialClock(editorialView(project, sequence.id)).durationMs, action.styleId));
      if (action.kind === 'srt.export') {
        const view = action.profileId ? projectEditorialPresentation(project, sequence.id, action.profileId).project : project;
        return outcome(current.revision, writeSrt(editorialSubtitles(view, sequence.id)));
      }
      if (action.kind === 'play') {
        const presentation = projectEditorialPresentation(project, sequence.id, action.profileId);
        const sample = editorialClock(presentation.project);
        return outcome(current.revision, { profile: presentation.profile, prependedMs: presentation.prependedMs, durationMs: sample.durationMs,
          previewed: !!sample.spans[0] && previewDraft(presentation.project, sample.spans[0].shot.id, 'project',
            { width: presentation.profile.width, height: presentation.profile.height, fit: presentation.profile.fit, cropPosition: presentation.profile.cropPosition }) });
      }
      if (action.kind === 'subtitle.save') editorProjectStore.editProject(() => saveSequenceSubtitles(project, sequence.id, action.cues), '保存作品字幕');
      else editorProjectStore.editProject(() => saveSequencePresentation(project, sequence.id, action.profile), '保存交付包装');
      return outcome(current.revision, { sequenceId: sequence.id });
    }
    if (command.name === 'editorial.mix') {
      const { action } = command, project = current.project;
      const sequence = editorialSequence(project, action.sequenceId);
      if (!sequence) return fail('INVALID_REQUEST', '找不到要混音的作品序列。');
      if (action.kind === 'inspect') {
        const view = editorialView(project, sequence.id), at = action.atMs;
        return outcome(current.revision, { mix: sequence.audioMix, localSfxClips: localSfxGainClips(project, sequence.id), localSfxGains: inspectLocalSfxGains(project, sequence.id), clips: editorialMixClips(view)?.slice(0, 128).map(clip => ({
          id: clip.id, assetId: clip.assetId, role: clip.role, startMs: clip.startMs, endMs: clip.endMs,
          ...(at === undefined ? {} : { playing: clip.startMs <= at && at < clip.endMs, gain: clip.volume * gainEnvelopeAt(clip.gainEnvelope, at) }),
        })) });
      }
      if (action.expectedRevision !== current.revision) return fail('REVISION_CONFLICT', 'Project changed. Read its revision again.');
      if (action.kind === 'local-gain.save' || action.kind === 'local-gain.preview') {
        const proposed = saveLocalSfxGain(project, sequence.id, action.input);
        if (action.kind === 'local-gain.save') {
          editorProjectStore.editProject(() => proposed, '局部压低音效');
          return outcome(current.revision, { sequenceId: sequence.id, clipId: action.input.clipId });
        }
        const clip = localSfxGainClips(project, sequence.id).find(row => row.id === action.input.clipId)!;
        const source = action.candidate ? proposed : project;
        const view = action.isolated ? isolateLocalSfxGain(source, sequence.id, clip.id) : editorialView(source, sequence.id);
        const first = editorialClock(view).spans[0];
        return outcome(current.revision, { previewed: !!first && previewDraft(view, first.shot.id, 'project',
          { width: project.width, height: project.height, fit: 'contain', startTimeMs: clip.startMs + action.input.startMs - Math.min(300, clip.startMs + action.input.startMs),
            readOnlySource: project }), clipId: clip.id });
      }
      editorProjectStore.editProject(() => saveEditorialSequence(project, { ...sequence, audioMix: action.mix }), '编辑作品混音');
      return outcome(current.revision, { sequenceId: sequence.id });
    }
    if (command.name === 'editorial.sequence') {
      const { action } = command, project = current.project;
      if ('expectedRevision' in action && action.expectedRevision !== current.revision)
        return fail('REVISION_CONFLICT', 'Project changed. Read its revision again.');
      if (action.kind === 'story.search') {
        const hits = searchEditorialStory(project, action.text), offset = action.offset ?? 0;
        return outcome(current.revision, { hits: hits.slice(offset, offset + 50), total: hits.length,
          nextOffset: offset + 50 < hits.length ? offset + 50 : null });
      }
      if (action.kind === 'story.preview') {
        const target = resolveEditorialStory(project, action.target);
        if (!target) return fail('NOT_FOUND', '当前正式版本已不包含该次出镜或事件，请重新查找。');
        return outcome(current.revision, { target, previewed: previewDraft(project, target.shotId, 'project',
          { width: project.width, height: project.height, fit: 'contain', startTimeMs: target.outputTimeMs }) });
      }
      if (action.kind === 'miss.declare') {
        const next = saveIntentionalMiss(project,action.sequenceId,action.shotId,action.clue,action.expectedTakeId);
        editorProjectStore.editProject(() => next, '保存有意漏接声明');
        return outcome(current.revision,{status:'miss-declared'});
      }
      if (action.kind === 'airborne.declare') {
        const next = saveIntentionalAirborne(project, action.sequenceId, action.shotId, action.clue, action.expectedTakeId);
        editorProjectStore.editProject(() => next, '保存有意腾空声明');
        return outcome(current.revision, { status: 'airborne-declared' });
      }
      if (action.kind === 'deformation.declare') {
        const next = saveIntentionalDeformation(project, action.sequenceId, action.shotId, action.clue, action.expectedTakeId);
        editorProjectStore.editProject(() => next, '保存有意关节变形声明');
        return outcome(current.revision, { status: 'deformation-declared' });
      }
      if (action.kind === 'take-audition') {
        const request = { sequenceId: action.sequenceId, occurrenceId: action.occurrenceId, takeIds: action.takeIds,
          atMs: action.atMs, reason: action.reason };
        const plan = planEditorialTakeAudition(project, request);
        const previewed = previewDraft(plan.variants[0]!.project, plan.shotId, 'project', { width: project.width, height: project.height,
          fit: 'contain', startTimeMs: plan.atMs, startPaused: true, readOnlySource: project, takeAudition: request });
        return outcome(current.revision, { previewed, status: 'unresolved', atMs: plan.atMs,
          variants: plan.variants.map(({ id, label }) => ({ id, label })), reason: plan.reason, audition: 'unverified' });
      }
      if (action.kind === 'pickup.inspect') return outcome(current.revision, inspectPropPickupContinuity(project, action.input));
      if (action.kind === 'pickup.apply' || action.kind === 'pickup.shorten') {
        const result = action.kind === 'pickup.apply' ? adoptPropPickup(project, action.input, action.expectedPlanDigest) :
          shortenPropPickup(project, action.sequenceId, action.occurrenceId, action.takeId, action.pickupFrame, action.expectedPlanDigest);
        editorProjectStore.editProject(() => result.project, action.kind === 'pickup.apply' ? '采纳本次出镜的拾取' : '缩短本次出镜的拾取');
        return outcome(current.revision, { ...result.receipt, selected: result.selected });
      }
      if (action.kind === 'pickup.withdraw') {
        const original = withdrawPropPickup(project, action.sequenceId, action.occurrenceId, action.takeId);
        editorProjectStore.editProject(() => original, '撤回本次出镜的拾取');
        return outcome(current.revision, { status: 'pickup-withdrawn' });
      }
      if (action.kind === 'pickup.compare' || action.kind === 'pickup.shorten-plan') {
        const plan = action.kind === 'pickup.compare' ? planPropPickupComparison(project, action.input) :
          planShorterPropPickup(project, action.sequenceId, action.occurrenceId, action.takeId, action.pickupFrame);
        if (!('candidate' in plan) || !plan.candidate) return outcome(current.revision, plan.receipt);
        const view = action.preview === 'proposal' ? plan.candidate : action.preview === 'original' ? plan.original : undefined;
        return outcome(current.revision, { ...plan.receipt, previewed: !!view &&
          previewDraft(view, plan.receipt.outgoing.shotId, 'project',
            { width: view.width, height: view.height, fit: 'contain', startTimeMs: plan.startTimeMs, readOnlySource: project }) });
      }
      if (action.kind === 'inspect') return outcome(current.revision, {
        activeId: project.activeEditorialSequenceId, sequences: action.sequenceId
          ? [editorialSequence(project, action.sequenceId)].filter(Boolean) : project.editorialSequences ?? [],
      });
      if (action.kind === 'references') return outcome(current.revision, { references: sequencesReferencingShot(project, action.shotId) });
      if (action.kind === 'transition.discard') {
        const next = discardEditorialTransitionReceipt(project, action.receipt);
        editorProjectStore.editProject(() => next, '移除跨镜声画留档（保留剪辑与混音）');
        return outcome(current.revision, { status: 'receipt-discarded' });
      }
      if (action.kind === 'transition.plan' || action.kind === 'transition.apply') {
        const plan = action.kind === 'transition.plan' ? planEditorialTransitionChoice(project, action.input)
          : { choice: action.choice, ...(action.preview ? applyEditorialTransitionChoice : commitEditorialTransitionChoice)(project, action.choice, action.reverse === true) };
        const impact = crosscutVoiceTrimImpact(project, plan.project, plan.choice.sequenceId);
        if (action.kind === 'transition.apply' && !action.preview) {
          const refusal = voiceTrimRefusal(impact, action.allowCrosscutVoiceTrim);
          if (refusal) return refusal;
          editorProjectStore.editProject(() => plan.project, action.reverse ? '撤回跨镜转场与声音' : '采用跨镜转场与声音');
        }
        const play = action.kind === 'transition.plan' && action.play;
        const view = play && editorialView(plan.project, plan.choice.sequenceId);
        const first = view && editorialClock(view).spans[0];
        return outcome(current.revision, { choice: plan.choice, timing: plan.timing,
          ...(impact && (action.kind === 'transition.plan' || action.preview) && { crosscutVoiceTrim: impact }),
          ...(view && first ? { previewed: previewDraft(view, first.shot.id, 'project',
            { width: view.width, height: view.height, fit: 'contain', startTimeMs: Math.max(0, plan.timing.startMs - 600) }) } : {}) });
      }
      if (action.kind === 'play' || action.kind === 'locate') {
        const view = editorialView(project, action.sequenceId);
        if (action.kind === 'locate') {
          const { shot, transition, ...position } = mapProjectTime(view, action.timeMs);
          if (action.jump && shot) { shotStore.select(shot.id); timelineUiStore.seek(position.shotLocalTimeMs, shot.durationMs); }
          return outcome(current.revision, { ...position, shotId: shot?.id, ...(transition ? { transition: {
            kind: transition.kind, progress: transition.progress, outgoingShotId: transition.outgoingShot.id,
            outgoingTimeMs: transition.outgoingTimeMs, outgoingOccurrenceId: transition.outgoingOccurrenceId } } : {}) });
        }
        const first = editorialClock(view).spans[0];
        return outcome(current.revision, { previewed: !!first && previewDraft(view, first.shot.id, 'project') });
      }
      const next = action.kind === 'save' ? saveEditorialSequence(project, action.sequence)
        : action.kind === 'select' ? switchEditorialSequence(project, action.sequenceId)
        : action.kind === 'rebind' ? rebindEditorialOccurrence(project, action.sequenceId, action.occurrenceId, action.shotId)
        : action.kind === 'separate-artwork-occurrence' ? separateArtworkOccurrence(project, action.sequenceId, action.occurrenceId)
        : replaceEditorialOccurrences(project, action.sequenceId, action.occurrences);
      const preservedVoice = action.kind === 'occurrences' && action.preserveVoice
        ? assertEditorialVoicePreserved(project, next, action.sequenceId, action.preserveVoice) : undefined;
      if (action.kind !== 'select') {
        const impact = crosscutVoiceTrimImpact(project, next, action.kind === 'save' ? action.sequence.id : action.sequenceId);
        const refusal = voiceTrimRefusal(impact, action.allowCrosscutVoiceTrim);
        if (refusal) return refusal;
      }
      editorProjectStore.editProject(() => next, '编辑作品序列');
      return outcome(current.revision, { activeId: next.activeEditorialSequenceId, ...(preservedVoice && { preservedVoice }), ...(action.kind === 'separate-artwork-occurrence' && {
        shotId: next.editorialSequences?.find(row => row.id === action.sequenceId)?.occurrences.find(row => row.id === action.occurrenceId)?.shotId }) });
    }
    if (command.name === 'storyboard') {
      const { action } = command;
      if ('expectedRevision' in action && action.expectedRevision !== current.revision)
        return fail('REVISION_CONFLICT', 'Project changed. Read its revision again.');
      if (action.kind === 'qa-exception' || action.kind === 'qa-revoke') {
        const grant = action.kind === 'qa-exception' ? action.grant : action.id;
        const next = editStoryboardException(current.project, grant);
        if (next !== current.project) editorProjectStore.editProject(() => next, '编辑分镜质检例外');
        return outcome(current.revision, { id: typeof grant === 'string' ? grant : grant.id, changed: next !== current.project });
      }
      if (action.kind === 'inspect') return outcome(current.revision, { shots: current.project.shots
        .filter(shot => !action.shotId || shot.id === action.shotId).slice(0, 128).map(shot => ({
          shotId: shot.id, title: shot.name, notes: shot.storyboard, durationMs: shot.durationMs,
          exceptionIds: current.project.storyboardExceptions?.filter(item => item.targets.some(target => target.shotId === shot.id)).map(item => item.id),
          dialogue: shot.dialogues.map(line => ({ id: line.id, text: line.text, startMs: line.startMs, endMs: line.endMs, voiced: !!line.audioClipId })),
        })) });
      if (action.kind === 'play') {
        const first = current.project.shots[0];
        return outcome(current.revision, { previewed: !!first && previewDraft(storyboardPlayback(current.project), first.id, 'project') });
      }
      if (action.kind === 'edit') {
        editorProjectStore.editProject(project => editStoryboard(project, action.shotId, action.notes), '编辑分镜');
        return outcome(current.revision, { shotId: action.shotId });
      }
      const batch = planStoryboardDurations(current.project, action.updates);
      if (action.commit && batch.project !== current.project) editorProjectStore.editProject(() => batch.project, '批量调整分镜时长');
      return outcome(current.revision, { rows: batch.rows, committed: action.commit && batch.project !== current.project });
    }
    if (command.name === 'script.prop-revision') {
      if (command.action.kind !== 'plan') return fail('INVALID_REQUEST', '采纳或撤回须核验实际素材。');
      return outcome(current.revision, { status: 'preview-only', receipt: planMusePropRevision(current.project, command.action.request).receipt });
    }
    if (command.name === 'script.prop-revision.verified') {
      const action = command.action;
      if (action.kind === 'withdraw') {
        editorProjectStore.editProject(() => withdrawMusePropRevision(current.project, action.sourceId, action.operationId), '撤回原著道具修订');
        return outcome(current.revision, { status: 'withdrawn' });
      }
      const result = applyMusePropRevision(current.project, action.request, action.expectedDigest);
      if (result.project !== current.project) editorProjectStore.editProject(() => result.project, '采纳原著道具修订');
      return outcome(current.revision, { status: 'applied', mediaFilesChecked: true, receipt: result.receipt });
    }
    if (command.name === 'script.causal-binding') {
      const action = command.action;
      if (action.kind === 'confirm') return fail('INVALID_REQUEST', '正式绑定须由 Main 核验。');
      if (action.kind === 'withdraw') {
        editorProjectStore.editProject(() => withdrawMuseCausalBinding(current.project, action.sourceId, action.operationId), '撤回原著因果绑定');
        return outcome(current.revision, { status:'withdrawn' });
      }
      return outcome(current.revision, { status:'preview-only', receipt:planMuseCausalBinding(current.project, action.request) });
    }
    if (command.name === 'script.causal-binding.verified') {
      const action = command.action;
      const result = confirmMuseCausalBinding(current.project, action.request, action.expectedProof);
      if (result.project !== current.project) editorProjectStore.editProject(() => result.project, '确认原著因果绑定');
      return outcome(current.revision, { status:'confirmed', receipt:result.receipt });
    }
    if (command.name === 'script.causal-cut.verified') {
      const {action}=command;
      if (action.kind==='withdraw') {
        editorProjectStore.editProject(()=>withdrawMuseCausalShorten(current.project,action.sourceId,action.operationId),'撤回原著因果剪法');
        return outcome(current.revision,{status:'withdrawn'});
      }
      const result=applyMuseCausalShorten(current.project,action.request,action.expectedDigest);
      if (result.project!==current.project) editorProjectStore.editProject(()=>result.project,action.request.merge ? '采纳逐场并角' :
        action.request.middle ? '采纳中场剪法及线索' : action.request.migration?'采纳原著删场因果迁移':
        action.request.removeOccurrence?'删除原著重复末场':'采纳原著因果缩短');
      return outcome(current.revision,{status:'applied',receipt:result.receipt});
    }
    if (command.name === 'script.causal-cut') {
      if (command.expectedRevision !== current.revision) return fail('REVISION_CONFLICT', 'Project changed. Read its revision again.');
      const { action } = command;
      if (action.kind !== 'plan') return fail('INVALID_REQUEST','采纳或撤回须由 Main 核验实际素材。');
      return outcome(current.revision,{status:'preview-only',receipt:planMuseCausalShorten(current.project,action.request).receipt});
    }
    if (command.name === 'script.rule-upgrade.apply') {
      const result = applyMuseRuleUpgrade(current.project, command.sourceId, command.ruleUpgrade);
      if (result.project !== current.project) editorProjectStore.editProject(() => result.project, '转换所选镜头剧本规则');
      return outcome(current.revision, { appliedShotIds: result.appliedShotIds, rows: result.rows });
    }
    if (command.name === 'script.rework.list') {
      const source = current.project.genesisScriptSources?.find(row => row.id === command.sourceId);
      if (!source) throw new Error('没有找到此剧本。');
      return outcome(current.revision, { receipts: source.reworkReceipts?.map(row => ({
        id: row.id, scope: row.scope, shotIds: row.changedShotIds,
        remainingChanges: row.changes.length - (row.reverted?.length ?? 0),
      })) ?? [] });
    }
    if (command.name === 'script.rework.withdraw.preview' || command.name === 'script.rework.withdraw') {
      const { project, applied, conflicts } = withdrawScriptRework(current.project, command.sourceId, command.receiptId);
      if (command.name === 'script.rework.withdraw' && applied > 0)
        editorProjectStore.editProject(() => project, '撤回局部剧本返工');
      return outcome(current.revision, { receiptId: command.receiptId, reversibleChanges: applied, conflicts });
    }
    if (command.name === 'rehearsal.follow-method') {
      const updated = editFollowMethodLibrary(current.project, command.action);
      if (updated.project !== current.project)
        editorProjectStore.editProject(() => updated.project, '保存三版跟拍方法选择');
      return outcome(current.revision, { library: updated.library ?? null, procedure: updated.procedure });
    }
    if (command.name === 'script.style.list') {
      const shot = command.receiptShotId ? current.project.shots.find(row => row.id === command.receiptShotId) : undefined;
      if (command.receiptShotId && !shot) return fail('INVALID_REQUEST', 'The selected shot is not in this Project.');
      return outcome(current.revision, { styles: [...BUILTIN_DIRECTOR_STYLES, ...(current.project.directorStyles ?? [])],
        preferences: current.project.directorPreferences,
        ...(command.backup && { backup: backupDirectorPreference(current.project, command.backup.scope, command.backup.family) }),
        ...(shot && { decision: { shotId: shot.id, name: shot.name, direction: shot.direction ?? null } }) });
    }
    if (command.name === 'script.style.preferences.manage') {
      editorProjectStore.editProject(project => editDirectorPreference(project, command.action), '管理范围偏好');
      return outcome(current.revision, { preferences: editorProjectStore.getSnapshot()?.project.directorPreferences });
    }
    if (command.name === 'script.style.preferences.save') {
      editorProjectStore.editProject(project => saveDirectorPreferences(project, command.scope, command.values), '保存明确认可的范围偏好');
      return outcome(current.revision, { scope: command.scope, preferences: editorProjectStore.getSnapshot()?.project.directorPreferences });
    }
    if (command.name === 'script.style.save') {
      editorProjectStore.editProject(project => saveDirectorStyle(project, command.style), '保存导演规则');
      return outcome(current.revision, { styleId: command.style.id });
    }
    if (command.name === 'character.vector-skin.create' || command.name === 'character.vector-skin.paint' || command.name === 'character.vector-skin.weight') {
      const service = new CharacterVectorSkinService();
      const changed = editorProjectStore.editProjectWithResult(project => {
        if (command.name === 'character.vector-skin.create') {
          const next = service.create(project, command.characterId, command);
          const skin = service.list(next, command.characterId).find(row => row.partId === command.partId);
          return { project: next, value: { skinId: skin?.id, changedAnchors: 0 } };
        }
        const result = command.name === 'character.vector-skin.weight'
          ? service.setAnchorWeight(project, command.characterId, command.skinId, command.edit)
          : service.paint(project, command.characterId, command.skinId, command.stroke);
        return { project: result.project, value: { skinId: command.skinId, changedAnchors: result.changedAnchors } };
      }, '修改矢量蒙皮权重');
      return outcome(current.revision, { command: command.name, ...changed.value });
    }
    if (command.name === 'graphic.native.svg.inspect' || command.name === 'graphic.native.svg.import') {
      if (typeof command.svg !== 'string') throw Error('请先读取素材库中的 SVG。');
      if (!request.geometry) return fail('UNAVAILABLE', '请先加载矢量绘图工具。');
      const plan = request.geometry.planEditableSvg(command.svg);
      const groups = new Set(plan.shapes.flatMap(shape => shape.groups?.map(group => group.key) ?? [])).size;
      const report = { width: plan.width, height: plan.height, elements: plan.shapes.length, groups, warnings: plan.warnings };
      if (command.name === 'graphic.native.svg.inspect') return outcome(current.revision, { command: command.name, ...report });
      if (plan.warnings.length && command.allowPartial === false) {
        throw Error('部分效果无法编辑，请用 graphic.native.svg.inspect 核对后选择 allowPartial 或使用整图。');
      }
      const imported = editorProjectStore.editProjectWithResult(project =>
        importEditableSvg(project, plan, command.title, command.placement), '导入可编辑 SVG');
      return outcome(current.revision, { command: command.name, ...imported.value, ...report });
    }
    if (command.name === 'graphic.native.svg.export') {
      const definition = current.project.animations.find(row => row.id === command.animationId);
      if (!definition || !isNativeFlaGraphicDefinition(definition)) throw new Error('请选择原生图形定义。');
      const report = exportNativeGraphicSvg(definition, command.frameOrdinal);
      return outcome(current.revision, { command: command.name, ...report });
    }
    if (command.name === 'graphic.native.boolean') {
      if (!request.geometry) return fail('UNAVAILABLE', '请先加载矢量绘图工具。');
      const { nativeGraphicBoolean } = request.geometry;
      if (!command.apply) {
        const report = nativeGraphicBoolean(current.project, command);
        return outcome(current.revision, { command: command.name, empty: report.empty, authoredFrameOrdinal: report.authoredFrameOrdinal,
          regions: report.regions, invalidatedTweenIds: report.invalidatedTweenIds, leftPath: report.leftPath, rightPath: report.rightPath });
      }
      const result = editorProjectStore.editProjectWithResult(project => {
        const edited = nativeGraphicBoolean(project, command);
        return { project: edited.project, value: { authoredFrameOrdinal: edited.authoredFrameOrdinal, regions: edited.regions,
          invalidatedTweenIds: edited.invalidatedTweenIds, empty: edited.empty } };
      }, '提交矢量布尔结果');
      return outcome(current.revision, { command: command.name, ...result.value });
    }
    if (command.name === 'graphic.native.attach') {
      const changed = editorProjectStore.editProjectWithResult(project => {
        const result = attachNativeGraphicPart(project, { ...command, partName: command.title });
        return { project: result.project, value: { partId: result.partId, animationId: command.animationId, characterId: command.characterId } };
      }, '装配原生矢量部件');
      return outcome(current.revision, { command: command.name, ...changed.value });
    }
    if (command.name === 'graphic.create' || command.name === 'graphic.edit' || command.name === 'graphic.instance.detach') {
      const change = editorProjectStore.editProjectWithResult(project => applyDesktopGraphicEdit(project, command));
      return outcome(current.revision, { command: command.name, ...change.value });
    }
    if (command.name === 'timeline.keys.retime.plan' || command.name === 'timeline.keys.retime.apply') {
      const prepared = prepareDesktopKeyRetime(current.project, command);
      if (command.name === 'timeline.keys.retime.plan') return { ok: true, data: { revision: current.revision, ...prepared.value } };
      editorProjectStore.editProject(() => prepared.project, '调整选中关键帧时间');
      return outcome(current.revision, { command: command.name, ...prepared.value });
    }
    if (command.name === 'timeline.clip-group.plan') return { ok: true, data: { revision: current.revision,
      ...planDesktopTimelineClipGroup(current.project, command) } };
    if (command.name === 'timeline.clip-group.apply') {
      const change = editorProjectStore.editProjectWithResult(project => applyDesktopTimelineClipGroup(project, command), '移动时间轴片段组');
      return outcome(current.revision, { command: command.name, ...change.value });
    }
    if (command.name === 'timeline.shift.plan') return { ok: true, data: { revision: current.revision,
      ...planDesktopShift(current.project, command) } };
    if (command.name === 'timeline.shift.apply') {
      const change = editorProjectStore.editProjectWithResult(project => applyDesktopShift(project, command));
      return outcome(current.revision, { command: command.name, ...change.value });
    }
    if (command.name === 'timeline.gap.plan') return { ok: true, data: { revision: current.revision,
      ...planDesktopTimelineGap(current.project, command) } };
    if (command.name === 'timeline.gap.apply') {
      const change = editorProjectStore.editProjectWithResult(project => applyDesktopTimelineGap(project, command));
      return outcome(current.revision, { command: command.name, ...change.value });
    }
    if (command.name === 'character.arm-ik.plan' || command.name === 'character.arm-ik.apply') {
      const prepared = prepareDesktopArmIk(current.project, command);
      if (command.name === 'character.arm-ik.plan') return { ok: true, data: { revision: current.revision, ...prepared.value } };
      editorProjectStore.editProject(() => prepared.project, '摆放部件骨链');
      return outcome(current.revision, { command: command.name, ...prepared.value });
    }
    if (command.name === 'character.arm-chain.edit') {
      const change = editorProjectStore.editProjectWithResult(project => applyDesktopArmChain(project, command), '修改共享部件骨链');
      return outcome(current.revision, { command: command.name, ...change.value });
    }
    if (command.name === 'character.end-effector.edit') {
      const change = editorProjectStore.editProjectWithResult(project => applyDesktopEndEffector(project, command), '编辑末端锁定');
      return outcome(current.revision, { command: command.name, ...change.value });
    }
    if (command.name === 'character.body-pose.plan') {
      const { project: planned, ...details } = planDesktopBodyPose(current.project, command);
      return { ok: true, data: { revision: current.revision, changed: planned !== current.project,
        shotId: command.shotId, layerId: command.layerId, poseId: command.poseId, timeMs: command.timeMs, editMode: command.editMode, ...details } };
    }
    if (command.name === 'character.body-pose.save' || command.name === 'character.body-pose.apply' ||
        command.name === 'character.body-pose.delete' || command.name === 'character.body-pose.action') {
      const change = editorProjectStore.editProjectWithResult<ReturnType<typeof applyDesktopBodyPose>["value"]>(project => applyDesktopBodyPose(project, command),
        command.name === 'character.body-pose.save' ? '保存身体姿势' : command.name === 'character.body-pose.delete' ? '删除身体姿势' : command.name === 'character.body-pose.action' ? '另存姿势动作' : '应用身体姿势');
      return outcome(current.revision, { command: command.name, ...change.value });
    }
    if (command.name === 'character.bone.keyframe') {
      const change = editorProjectStore.editProjectWithResult(project => applyDesktopBoneKey(project, command));
      return outcome(current.revision, { command: command.name, ...change.value });
    }
    if (command.name === 'motion.borrow.plan') {
      const plan = planMotionBorrow(current.project, command);
      const previewed = command.previewInEditor && plan.candidateProject
        ? previewDraft(plan.candidateProject, command.shotId, 'shot', {
          width: plan.candidateProject.width, height: plan.candidateProject.height, fit: 'contain', startTimeMs: 0,
        })
        : undefined;
      return outcome(current.revision, {
        command: command.name, shotId: plan.shotId, sourceLayerId: plan.sourceLayerId,
        sourceKeyframeCount: plan.sourceKeyframeCount, canApply: plan.canApply,
        appliedTargets: plan.appliedTargets, skippedTargets: plan.skippedTargets,
        ...(previewed !== undefined ? { previewed } : {}),
      });
    }
    if (command.name === 'motion.borrow.apply') {
      const applied = editorProjectStore.editProjectWithResult(project => {
        const res = applyMotionBorrow(project, command);
        return { project: res.project, value: { appliedTargets: res.plan.appliedTargets, skippedTargets: res.plan.skippedTargets } };
      }, '借用位置关键帧动作');
      return outcome(current.revision, { command: command.name, shotId: command.shotId, ...applied.value });
    }
    if (command.name === 'motion.borrow.reapply.plan') {
      const plan = planMotionBorrowReapply(current.project, command);
      const previewed = command.previewInEditor && plan.candidateProject
        ? previewDraft(plan.candidateProject, command.shotId, 'shot', {
          width: plan.candidateProject.width, height: plan.candidateProject.height, fit: 'contain', startTimeMs: 0,
        })
        : undefined;
      return outcome(current.revision, {
        command: command.name, shotId: plan.shotId, sourceLayerId: plan.sourceLayerId,
        sourceKeyframeCount: plan.sourceKeyframeCount, canApply: plan.canApply,
        appliedTargets: plan.appliedTargets, skippedTargets: plan.skippedTargets,
        ...(previewed !== undefined ? { previewed } : {}),
      });
    }
    if (command.name === 'motion.borrow.reapply.apply') {
      const applied = editorProjectStore.editProjectWithResult(project => {
        const res = applyMotionBorrowReapply(project, command);
        return { project: res.project, value: { appliedTargets: res.plan.appliedTargets, skippedTargets: res.plan.skippedTargets } };
      }, '重套已选目标弹跳动作');
      return outcome(current.revision, { command: command.name, shotId: command.shotId, ...applied.value });
    }
    if (command.name === 'motion-preset.plan') return { ok: true, data: { revision: current.revision,
      ...planDesktopMotionPreset(current.project, command) } };
    if (command.name === 'motion-preset.list') {
      const presets = current.project.userMotionPresets ?? [];
      const offset = command.offset ?? 0;
      const end = offset + (command.limit ?? 25);
      return { ok: true, data: { revision: current.revision, total: presets.length, nextOffset: end < presets.length ? end : null,
        presets: presets.slice(offset, end).map(entry => ({ id: entry.id, name: entry.name })) } };
    }
    if (command.name === 'motion-preset.save' || command.name === 'motion-preset.apply' || command.name === 'motion-preset.rename' ||
        command.name === 'motion-preset.delete') {
      const change = editorProjectStore.editProjectWithResult(project => applyDesktopMotionPreset(project, command));
      return outcome(current.revision, { command: command.name, ...change.value });
    }
    if (command.name === 'layer.copy.plan' || command.name === 'layer.copy.apply') {
      const face = command.operation.kind === 'face-follow' ? command.operation : undefined;
      const project = face ? canonical?.project : current.project;
      if (!project || (face && !project.shots.some(row => row.id === command.shotId)))
        throw new Error('请选择正式镜头中的表情层。');
      if (face && command.name === 'layer.copy.plan' && !face.targets) {
        const shot = project.shots.find(row => row.id === command.shotId);
        const layer = shot?.layers.find(row => row.id === command.layerId);
        if (!layer || !shot) throw new Error('请选择已挂在身体上的表情层。');
        const choices = facePlacementChoices(project, shot, layer);
        return { ok: true, data: { revision: current.revision, choices, count: choices.filter(missingFace).length } };
      }
      const prepared = prepareDesktopLayerCopy(project, command);
      const count = prepared.layers.length;
      const receipt = 'added' in prepared ? { added: prepared.added, adjusted: prepared.adjusted } : {};
      if (command.name === 'layer.copy.plan') {
        if (face?.previewShotId && !face.targets?.some(row => row.shotId === face.previewShotId))
          throw new Error('预览镜头必须在所选出场内。');
        const preview = face?.previewShotId ? { previewed: previewDraft(prepared.project, face.previewShotId, 'shot') } : {};
        return { ok: true, data: { revision: current.revision, count, ...receipt, ...preview } };
      }
      if (count) editorProjectStore.editProject(() => prepared.project, face ? '跨镜装脸' : '复制图层');
      return outcome(current.revision, { command: command.name, count, ...receipt, layerIds: prepared.layers.map(layer => layer.id) });
    }
    if (command.name === 'layer.layout.plan' || command.name === 'layer.layout.apply') {
      const prepared = prepareDesktopLayerLayout(current.project, command);
      if (command.name === 'layer.layout.plan') return { ok: true, data: { revision: current.revision, ...prepared.receipt } };
      if (!prepared.receipt.plan.ok) return fail('COMMAND_FAILED', prepared.receipt.plan.error ?? 'The selected layout is unavailable.');
      if (prepared.receipt.plan.skipped.length > 0 && !command.allowSkipped) {
        return fail('COMMAND_FAILED', 'Read skipped objects in the layout plan. Apply only the supported subset if intended.');
      }
      editorProjectStore.editProject(() => prepared.project, '排列图层');
      return outcome(current.revision, { command: command.name, ...prepared.receipt });
    }
    if (command.name === 'layer.visual.edit') {
      const change = editorProjectStore.editProjectWithResult(project => applyDesktopLayerVisual(project, command), '编辑图层视觉');
      return outcome(current.revision, { command: command.name, ...change.value });
    }
    if (command.name === 'layer.temporal.edit') {
      const change = editorProjectStore.editProjectWithResult(project => applyDesktopLayerTemporal(project, command), '编辑时点与播放');
      return outcome(current.revision, { command: command.name, ...change.value });
    }
    if (command.name === 'camera.edit') {
      if (command.edit.kind === 'coverage.inspect') {
        const change = applyDesktopCameraEdit(current.project, command);
        return outcome(current.revision, { command: command.name, ...change.value });
      }
      const change = editorProjectStore.editProjectWithResult(project => applyDesktopCameraEdit(project, command));
      return outcome(current.revision, { command: command.name, ...change.value });
    }
    if (command.name === 'repeat.last') {
      if (command.expectedRevision !== current.revision) {
        return fail('REVISION_CONFLICT', '工程已变更，请重新读取后再重复上次操作。');
      }
      const res = repeatCommandStore.repeatOnCurrentSelection();
      if (!res.ok) return fail('COMMAND_FAILED', res.reason);
      return outcome(current.revision, {
        command: command.name,
        label: res.label,
        appliedCount: res.appliedCount,
        skippedCount: res.skippedCount,
      });
    }
    if (command.name === 'c02.batch.plan') {
      const preview = applyDesktopProjectAuthoringCommand(current.project, { ...command, name: 'c02.batch' },
        id => editorProjectStore.assertAssetNotDeleting(id));
      const data = { ...preview.value };
      delete data.eventIds;
      return { ok: true, data: { ...data, revision: current.revision } };
    }
    if (
      command.name === 'c02.batch' ||
      command.name === 'c02.config' ||
      command.name === 'c02.shared-scene' ||
      command.name === 'c02.timeline' ||
      command.name === 'c02.controller' ||
      command.name === 'c02.skin'
    ) {
      if (command.expectedRevision !== current.revision) {
        return fail('REVISION_CONFLICT', '工程已变更，请重新读取后再执行操作。');
      }
      let appliedLabel = '';
      const change = editorProjectStore.editProjectWithResult(project => {
        const res = applyDesktopProjectAuthoringCommand(project, command, id => editorProjectStore.assertAssetNotDeleting(id));
        appliedLabel = res.label;
        return { project: res.project, label: res.label, value: res.value };
      });
      if (command.name === 'c02.batch' && editorProjectStore.getSnapshot()!.revision !== current.revision) {
        const op = command.operation;
        if (op.kind === 'scoped-property') {
          repeatCommandStore.record({ kind: 'batch-property', label: appliedLabel, patch: op.patch });
        } else if (op.kind === 'group-transform') {
          const { pivotMode, customPivot, deltaX, deltaY, scaleFactor, rotationDeltaDeg } = op.transform;
          repeatCommandStore.record({ kind: 'group-transform', label: appliedLabel,
            params: { pivotMode, customPivot, deltaX, deltaY, scaleFactor, rotationDeltaDeg } });
        } else if (op.kind === 'scoped-preset') {
          repeatCommandStore.record({ kind: 'action-preset', label: appliedLabel, presetId: op.presetId,
            params: op.params, staggerMs: op.staggerMs });
        }
      }
      return outcome(current.revision, { command: command.name, ...change.value });
    }
    if (command.name === 'navigate') {
      const shot = current.project.shots.find(({ id }) => id === command.shotId);
      if (!shot || (command.layerId && !shot.layers.some(({ id }) => id === command.layerId))) {
        return fail('NOT_FOUND', 'The requested Shot or Layer is not in the current Project.');
      }
      if (command.groupAction === 'restore') {
        const saved = shotStore.getCurrentShotId() === shot.id ? selectionStore.getRememberedLayerGroup() : null;
        if (!saved || saved.takeId !== command.takeId)
          return fail('INVALID_REQUEST', 'There is no remembered group in this active Shot and Take.');
        const scope = stagePickSelectionLocation(current.project, shot.id, saved.timeMs);
        if (command.occurrenceId !== undefined && (!scope.represented ||
            scope.represented.occurrenceId !== command.occurrenceId || scope.represented.sequenceId !== command.sequenceId))
          return fail('INVALID_REQUEST', 'The remembered group does not represent that occurrence.');
        const group = recallTimelineLayerGroup(shot.durationMs);
        if (!group) return fail('INVALID_REQUEST', 'The remembered group is no longer valid.');
        if (command.focusTracks) timelineUiStore.setTrackFilter(command.focusTracks);
        return outcome(current.revision, { command: command.name, shotId: shot.id, groupAction: command.groupAction,
          takeId: group.takeId, occurrenceStatus: scope.occurrenceStatus,
          ...(scope.represented && { sequenceId: scope.represented.sequenceId, occurrenceId: scope.represented.occurrenceId }),
          layerId: selectionStore.getSelectedLayerId(), layerIds: group.layerIds, timeItems: group.timeItems,
          timeMs: timelineUiStore.getSnapshot().currentTimeMs, focusTracks: timelineUiStore.getSnapshot().trackFilter });
      }
      // Group navigation is the same transient selection/filter used by the
      // GUI. Validate the whole request before moving even the playhead.
      if (command.layerIds) {
        const { takeId, sequenceId, occurrences: matches } = stagePickEditingScope(current.project, shot.id);
        if (command.takeId !== takeId) return fail('INVALID_REQUEST', 'The requested Take is not the active editing Take.');
        if (matches.length > 1 && command.occurrenceId !== undefined) return fail('INVALID_REQUEST', 'Repeated occurrences share this Shot and Take; isolate the occurrence before group navigation. Omit occurrence IDs for source-only navigation.');
        const occurrence = matches.length === 1 ? matches[0] : undefined;
        if (command.occurrenceId !== undefined &&
            (sequenceId !== command.sequenceId || occurrence?.occurrenceId !== command.occurrenceId)) {
          return fail('INVALID_REQUEST', 'The requested occurrence is not represented by the active Shot and Take.');
        }
        const requestedTime = command.timeMs ?? (shotStore.getCurrentShotId() === shot.id ? timelineUiStore.getSnapshot().currentTimeMs : 0);
        const clamped = clampTime(requestedTime, shot.durationMs);
        const timeMs = clamped === shot.durationMs ? clamped : clampTime(snapToFrame(clamped), shot.durationMs);
        const selectionLocation = stagePickSelectionLocation(current.project, shot.id, timeMs);
        if (command.occurrenceId !== undefined && !selectionLocation.represented) {
          return fail('INVALID_REQUEST', 'The target frame is outside the occurrence source range.');
        }
        const evaluated = stagePickGroupCandidates(current.project, shot, timeMs);
        if (command.layerIds.some(id => !evaluated.some(row => row.id === id))) {
          return fail('INVALID_REQUEST', 'A requested group layer is missing, hidden or transparent at the target frame.');
        }
        shotStore.select(shot.id);
        selectionStore.setSelectedLayerIds(command.layerIds, command.layerIds.at(-1), { bindToEditingScope: true });
        timelineUiStore.setFocusedTrackLayerId(null);
        if (command.timeMs !== undefined) timelineUiStore.seek(timeMs, shot.durationMs);
        if (command.focusTracks) {
          timelineUiStore.setTrackFilter(command.focusTracks);
          if (command.focusTracks === 'selected') timelineUiStore.setTrackSearchQuery('');
        }
        const remembered = command.groupAction === 'remember' ? rememberTimelineLayerGroup() : null;
        return outcome(current.revision, { command: command.name, shotId: shot.id, takeId,
          ...(remembered && { rememberedGroup: remembered }), occurrenceStatus: selectionLocation.occurrenceStatus,
          ...(selectionLocation.represented && { sequenceId: selectionLocation.represented.sequenceId,
            occurrenceId: selectionLocation.represented.occurrenceId }),
          layerId: selectionStore.getSelectedLayerId(), layerIds: selectionStore.getSelectedLayerIds(),
          timeMs: timelineUiStore.getSnapshot().currentTimeMs, focusTracks: timelineUiStore.getSnapshot().trackFilter });
      }
      shotStore.select(shot.id);
      if (command.layerId === null) selectionStore.clear();
      else if (command.layerId === shot.backgroundLayerId && command.layerId) selectionStore.selectBackground();
      else if (command.layerId) selectionStore.select(command.layerId);
      if (command.timeMs !== undefined) timelineUiStore.seek(command.timeMs, shot.durationMs);
      return outcome(current.revision, { command: command.name, shotId: shot.id,
        layerId: selectionStore.getSelectedLayerId(), timeMs: timelineUiStore.getSnapshot().currentTimeMs });
    }
    if (command.name === 'redo') {
      const label = editorProjectStore.history.getSnapshot().nextRedoLabel;
      return outcome(current.revision, { command: 'redo', redone: editorProjectStore.redo() ? label : null });
    }
    if (command.name === 'shot.edit' && command.edit.kind === 'delete') {
      shotStore.remove(command.shotId);
      return outcome(current.revision, { command: command.name, action: command.edit.kind, shotId: command.shotId,
        currentShotId: shotStore.getCurrentShotId() });
    }
    if (command.name === 'animation-segment.plan') return { ok: true, data: { revision: current.revision,
      ...planDesktopAnimationSegment(current.project, command).receipt } };
    if (command.name === 'animation-segment.save' || command.name === 'animation-segment.place' ||
        command.name === 'shot-template.save' || command.name === 'shot-template.save-many' ||
        command.name === 'shot-template.rename' || command.name === 'shot-template.delete' ||
        command.name === 'recipe.save' || command.name === 'recipe.capture-motion' ||
        command.name === 'recipe.rename' || command.name === 'recipe.delete') {
      const change = editorProjectStore.editProjectWithResult<ReturnType<typeof applyDesktopReusableResource>['value']>(project => applyDesktopReusableResource(project, command), '编辑复用资源');
      return outcome(current.revision, { command: command.name, ...change.value });
    }
    if (command.name === 'casting.apply') {
      const change = editorProjectStore.editProjectWithResult(project => applyDesktopCasting(project, command,
        assetId => editorProjectStore.assertAssetNotDeleting(assetId)));
      return outcome(current.revision, { command: command.name, ...change.value });
    }
    if (command.name === 'layer.place' || command.name === 'layer.edit' || command.name === 'layer.controller.create-and-bind' || command.name === 'shot.edit' || command.name === 'shot.from-template') {
      const change = editorProjectStore.editProjectWithResult(project => applyDesktopStagingEdit(project, command,
        assetId => editorProjectStore.assertAssetNotDeleting(assetId)));
      return outcome(current.revision, { command: command.name, ...change.value });
    }
    if (command.name === 'shot.create' || command.name === 'shot.rename') {
      return commitOne(command);
    }
    if (command.name === 'arrangement.edit') {
      if (command.expectedRevision !== current.revision) return fail('COMMAND_FAILED', '工程已变化，请重新读取。');
      const { value: intentId } = editorProjectStore.editProjectWithResult(project => {
        const edit = editCreativeIntent(project, command.shotId, command.edit);
        return { project: edit.project, value: edit.intentId };
      }, '编辑待绑定安排');
      return outcome(current.revision, { command: command.name, shotId: command.shotId, intentId });
    }
    if (command.name === 'arrangement.plan' || command.name === 'arrangement.apply') {
      if (command.name === 'arrangement.apply' && command.expectedRevision !== current.revision) {
        return fail('COMMAND_FAILED', '工程已变化，请重新预览绑定。');
      }
      const plan = planCreativeIntentBinding(current.project, command.shotId, command.intentId, command.source);
      const actionOutcome = plan.actionBinding && summarizeCreativeActionBinding(plan.actionBinding);
      if (command.name === 'arrangement.apply') {
        const verified = typeof verifiedIntentMedia === 'string' ? new Set([verifiedIntentMedia]) : verifiedIntentMedia;
        if (plan.mediaAssetIds.some(id => !verified?.has(id))) return fail('UNAVAILABLE', '所需媒体需通过桌面原件检查。');
        plan.mediaAssetIds.forEach(id => editorProjectStore.assertAssetNotDeleting(id));
        editorProjectStore.editProject(project => applyCreativeIntentBinding(project, plan, command.acceptActionChanges),
          actionOutcome?.converted ? '将安排转换为关键帧' : '原位绑定安排');
      }
      return outcome(current.revision, { command: command.name, shotId: plan.shotId, intentId: plan.intent.id,
        name: plan.intent.name, kind: plan.intent.kind, startMs: plan.startMs, endMs: plan.endMs,
        shortened: (actionOutcome?.coveredDurationMs ?? (plan.endMs - plan.startMs)) < plan.intent.endMs - plan.intent.startMs,
        ...(plan.actionBinding ? { actionBinding: plan.actionBinding, actionOutcome } : {}) });
    }
    if ((command.name === 'script.plan' || command.name === 'script.apply') && command.inheritDirectorPreferences === false &&
        (command.direction || command.update || command.directorPreview?.variant === 'alternate' || command.name === 'script.apply' && command.planToken))
      return fail('INVALID_REQUEST', '原稿排练须在不指定导演风格的新镜头计划中选择。');
    if ((command.name === 'script.plan' || command.name === 'script.apply') && (command.adaptation || command.update?.sourceRevision)) {
      return fail('UNAVAILABLE', 'Adaptation evidence requires the formal desktop Genesis transaction.');
    }
    if ((command.name === 'script.plan' || command.name === 'script.apply') && command.sharedBackground) {
      return fail('UNAVAILABLE', 'Shared background production requires the formal desktop Genesis transaction.');
    }
    if (command.name === 'script.plan') {
      const plan = buildScriptPlanFromCommand(current.project, command);
      const first = plan.createdShotIds[0];
      const previewed = !!(command.previewCandidate && plan.candidateProject && first && previewDraft(plan.candidateProject, first));
      return outcome(current.revision, { command: command.name, previewed, ...summarizeScriptPlan(plan, command.includeBindings ? current.project : undefined) });
    }
    if (command.name === 'script.apply') {
      type ScriptApplyOutcome =
        | { readonly ok: false; readonly message: string }
        | {
            readonly ok: true;
            readonly plan: ScriptPerformancePlan;
            readonly applied: Extract<ReturnType<typeof applyScriptPerformancePlan>, { ok: true }>;
          };
      const { value } = editorProjectStore.editProjectWithResult<ScriptApplyOutcome>((project) => {
        const plan = buildScriptPlanFromCommand(project, command);
        const applied = applyScriptPerformancePlan(project, plan, {
          allowPartialConfirm: command.allowPartialConfirm ?? false,
        });
        if (!applied.ok) {
          return { project, value: { ok: false, message: applied.message } };
        }
        const label = plan.parsed.hasDialogueOrPerformance
          ? `剧本表演生成（${applied.createdShotIds.length} 镜头 / ${applied.scheduledDialogueCount} 对白 / ${applied.readyPerformanceCount} 动作）`
          : `自动布景（${applied.createdShotIds.length} 个镜头）`;
        return { project: applied.project, label, value: { ok: true, plan, applied } };
      });
      if (!value.ok) return fail('COMMAND_FAILED', value.message);
      dialoguePerformanceLinkStore.capture(
        value.applied.project.id,
        value.applied.performances,
        value.applied.project,
      );
      shotStore.select(value.applied.firstShotId);
      return outcome(current.revision, {
        command: command.name,
        firstShotId: value.applied.firstShotId,
        ...summarizeScriptPlan({
          ...value.plan,
          performances: value.applied.performances,
        }, command.includeBindings ? current.project : undefined),
      });
    }
    if ((command.name === 'batch' || command.name === 'sequence') && command.expectedRevision === undefined &&
        command.operations.some(step => step.name === 'asset.edit' || step.name === 'layer.keyframe' || step.name.startsWith('character.'))) {
      return fail('INVALID_REQUEST', 'Production edits require expectedRevision.');
    }
    if (command.name === 'sequence') {
      const steps = command.operations.map(operation => ({ command: operation.name, result: commitOne(operation, request.faceImageBounds) }));
      return outcome(current.revision, { command: command.name, steps, allSucceeded: steps.every(({ result }) => result.ok) });
    }
    if (command.name === 'batch') {
      const guardedBatch = command.operations.some(({ name }) =>
        name === 'shot.create' || name === 'shot.rename' || name === 'shot.edit' ||
        name === 'audio.place' || name === 'audio.edit' || name === 'camera.edit' ||
        name === 'layer.place' || name === 'layer.edit' || name === 'layer.temporal.edit' ||
        name === 'dialogue.create' || name === 'dialogue.edit');
      if (command.expectedRevision === undefined && guardedBatch) {
        return fail('INVALID_REQUEST', 'expectedRevision is required for scene edits.');
      }
      type ReferenceKind = 'Shot' | 'Character' | 'Layer' | 'Dialogue' | 'Audio clip';
      const references = new Map<string, { id: string; kind: ReferenceKind }>();
      const resolve = (key: string | { ref: string }, kind: ReferenceKind): string => {
        if (typeof key === 'string') return key;
        const target = references.get(key.ref);
        if (target?.kind !== kind) throw new Error(`Batch reference "${key.ref}" does not identify an earlier created ${kind}.`);
        return target.id;
      };
      const scope = { session: command.session, expectedRevision: command.expectedRevision ?? current.revision };
      const checkAsset = (id: string) => editorProjectStore.assertAssetNotDeleting(id);
      const { value: receipt } = editorProjectStore.editProjectWithResult((project) => {
        let next = project;
        const stepResults = command.operations.map((operation, index) => {
          try {
            if ('as' in operation && operation.as && references.has(operation.as))
              throw new Error(`Batch reference "${operation.as}" is already declared.`);
            let change: Pick<ReturnType<typeof editProject>, 'project' | 'target'>;
            const formal = (result: { project: Project; value: Record<string, unknown> }) =>
              ({ project: result.project, target: result.value });
            switch (operation.name) {
              case 'shot.rename':
                change = editProject(next, { ...operation, shotId: resolve(operation.shotId, 'Shot') }, request.faceImageBounds);
                break;
              case 'character.definition.edit':
              case 'character.bone.create':
              case 'character.bone.edit':
                change = editProject(next, { ...operation, characterId: resolve(operation.characterId, 'Character') }, request.faceImageBounds);
                break;
              case 'dialogue.update':
              case 'dialogue.anchor':
              case 'dialogue.timing':
                change = editProject(next, { ...operation, shotId: resolve(operation.shotId, 'Shot'),
                  dialogueId: resolve(operation.dialogueId, 'Dialogue') }, request.faceImageBounds);
                break;
              case 'preset.apply':
              case 'recipe.apply':
              case 'character.part.instance.edit':
                change = editProject(next, { ...operation, shotId: resolve(operation.shotId, 'Shot'),
                  layerId: resolve(operation.layerId, 'Layer') }, request.faceImageBounds);
                break;
              case 'layer.keyframe':
                change = editProject(next, { ...operation, shotId: resolve(operation.shotId, 'Shot'),
                  layerId: resolve(operation.layerId, 'Layer'),
                  edit: resolveBatchKeyframe(operation.edit, key => resolve(key, 'Layer')),
                }, request.faceImageBounds);
                break;
              case 'layer.place':
                change = formal(applyDesktopStagingEdit(next, { ...scope, ...operation,
                  source: operation.source.kind === 'character'
                    ? { ...operation.source, characterId: resolve(operation.source.characterId, 'Character') }
                    : operation.source,
                  shotId: resolve(operation.shotId, 'Shot'),
                  depth: operation.depth ? { ...operation.depth, layerId: resolve(operation.depth.layerId, 'Layer') } : undefined,
                }, checkAsset));
                break;
              case 'layer.edit': {
                const edit = operation.edit;
                change = formal(applyDesktopStagingEdit(next, { ...scope, ...operation, shotId: resolve(operation.shotId, 'Shot'),
                  layerId: resolve(operation.layerId, 'Layer'),
                  edit: edit.kind === 'parent' || edit.kind === 'parent-key.set'
                    ? { ...edit, parentLayerId: edit.parentLayerId === null ? null : resolve(edit.parentLayerId, 'Layer') }
                    : edit,
                }, checkAsset));
                break;
              }
              case 'shot.edit':
                change = formal(applyDesktopStagingEdit(next, { ...scope, ...operation, shotId: resolve(operation.shotId, 'Shot') }, checkAsset));
                break;
              case 'layer.temporal.edit': {
                const edit = operation.edit;
                change = formal(applyDesktopLayerTemporal(next, { ...scope, ...operation, shotId: resolve(operation.shotId, 'Shot'),
                  layerId: resolve(operation.layerId, 'Layer'),
                  edit: edit.kind === 'animation.source-loop'
                    ? { ...edit, throughLayerId: edit.throughLayerId && resolve(edit.throughLayerId, 'Layer') } : edit,
                }));
                break;
              }
              case 'dialogue.create':
                change = formal(applyDesktopSoundEdit(next, { ...scope, ...operation, shotId: resolve(operation.shotId, 'Shot'),
                  speaker: operation.speaker.kind === 'character'
                    ? { ...operation.speaker, characterId: resolve(operation.speaker.characterId, 'Character') }
                    : operation.speaker,
                }, checkAsset));
                break;
              case 'dialogue.edit': {
                const edit = operation.edit;
                change = formal(applyDesktopSoundEdit(next, { ...scope, ...operation, shotId: resolve(operation.shotId, 'Shot'),
                  dialogueId: resolve(operation.dialogueId, 'Dialogue'), edit: edit.kind === 'speaker'
                    ? { ...edit, speaker: edit.speaker.kind === 'character'
                      ? { ...edit.speaker, characterId: resolve(edit.speaker.characterId, 'Character'),
                        layerId: edit.speaker.layerId ? resolve(edit.speaker.layerId, 'Layer') : undefined }
                      : edit.speaker }
                    : edit,
                }, checkAsset));
                break;
              }
              case 'audio.place':
                change = formal(applyDesktopSoundEdit(next, { ...scope, ...operation, shotId: resolve(operation.shotId, 'Shot') }, checkAsset));
                break;
              case 'audio.edit':
                change = formal(applyDesktopSoundEdit(next, { ...scope, ...operation, shotId: resolve(operation.shotId, 'Shot'),
                  clipId: resolve(operation.clipId, 'Audio clip') }, checkAsset));
                break;
              case 'camera.edit': {
                const edit = operation.edit;
                if (edit.kind === 'preset.plan') throw new Error('Use the standalone camera preset plan before editing.');
                change = formal(applyDesktopCameraEdit(next, { ...scope, ...operation, shotId: resolve(operation.shotId, 'Shot'),
                  edit: edit.kind === 'preset.apply' ? { ...edit, motion: { ...edit.motion,
                    startTargetLayerId: edit.motion.startTargetLayerId && resolve(edit.motion.startTargetLayerId, 'Layer'),
                    targetLayerId: edit.motion.targetLayerId && resolve(edit.motion.targetLayerId, 'Layer'),
                  } } : edit,
                }));
                break;
              }
              default:
                change = editProject(next, operation, request.faceImageBounds);
            }
            if ('as' in operation && operation.as) {
              const kind: ReferenceKind = operation.name === 'shot.create' ? 'Shot' : operation.name === 'layer.place' ? 'Layer'
                : operation.name === 'dialogue.create' ? 'Dialogue' : operation.name === 'audio.place' ? 'Audio clip' : 'Character';
              const id = change.target[kind === 'Shot' ? 'shotId' : kind === 'Layer' ? 'layerId'
                : kind === 'Dialogue' ? 'dialogueId' : kind === 'Audio clip' ? 'clipId' : 'characterId'];
              if (typeof id !== 'string') throw new Error(`Created ${kind} has no ID.`);
              references.set(operation.as, { id, kind });
            }
            next = change.project;
            return { command: operation.name, ...change.target };
          } catch (error) {
            throw new Error(`Batch step ${index + 1} (${operation.name}): ${error instanceof Error ? error.message : 'failed'}`, { cause: error });
          }
        });
        const liveReferences = new Map<string, string>();
        const transientReferences = new Map<string, string>();
        for (const [name, { id, kind }] of references) {
          const exists = kind === 'Character' ? next.characters.some(row => row.id === id)
            : kind === 'Shot' ? next.shots.some(row => row.id === id)
            : next.shots.some(shot => (kind === 'Layer' ? shot.layers : kind === 'Dialogue' ? shot.dialogues : shot.audioClips)
              .some(row => row.id === id));
          (exists ? liveReferences : transientReferences).set(name, id);
        }
        // Domain edits stamp updatedAt per step. An atomic group that restores
        // every other formal field must not commit the intermediate timestamps.
        const netZero = sameSerializedValue(project, { ...next, updatedAt: project.updatedAt });
        return { project: netZero ? project : next, value: { steps: stepResults,
          ...(liveReferences.size > 0 ? { references: Object.fromEntries(liveReferences) } : {}),
          ...(transientReferences.size > 0 ? { transientReferences: Object.fromEntries(transientReferences) } : {}),
        } };
      }, '桌面自动化批量编辑');
      return outcome(current.revision, { command: command.name, ...receipt });
    }
    if (command.name === 'effects.adjustment.set') {
      const result = editorProjectStore.editProjectWithResult(project => {
        const adjusted = setAdjustmentLayer(project, command.shotId, command);
        return { project: adjusted.project, value: adjusted.layer };
      }, '保存调整层与作用域');
      return outcome(current.revision, { command: command.name, shotId: command.shotId,
        layerId: result.value.id, adjustment: result.value.adjustment, zIndex: result.value.zIndex });
    }
    if (command.name === 'effects.adjustment.inspect') {
      const shot = current.project.shots.find(row => row.id === command.shotId) ??
        current.project.compositions?.find(row => row.content.id === command.shotId)?.content;
      if (!shot) return fail('NOT_FOUND', '找不到该调整层作用域。');
      return outcome(current.revision, { command: command.name, shotId: shot.id,
        adjustments: shot.layers.filter(row => row.adjustment).map(row =>
          ({ layerId: row.id, name: row.name, adjustment: row.adjustment, zIndex: row.zIndex, effects: row.effectStack })) });
    }
    if (command.name === 'effects.stack.edit') {
      const edited = editorProjectStore.editProject(project =>
        editLayerEffectStack(project, command.shotId, command.layerIds, command.edit), '编辑有序图层效果');
      const shot = edited.shots.find(shot => shot.id === command.shotId) ?? edited.compositions?.find(row => row.content.id === command.shotId)?.content;
      const layers = shot?.layers.filter(layer => command.layerIds.includes(layer.id));
      return outcome(current.revision, { command: command.name,
        layers: layers?.map(layer => ({ layerId: layer.id, effectStack: layer.effectStack ?? [] })) ?? [] });
    }
    if (command.name === 'effects.stack.inspect') {
      const shot = current.project.shots.find(shot => shot.id === command.shotId) ??
        current.project.compositions?.find(row => row.content.id === command.shotId)?.content;
      const layer = shot?.layers.find(row => row.id === command.layerId);
      if (!layer) return fail('NOT_FOUND', '找不到该效果图层。');
      return outcome(current.revision, { command: command.name, layerId: layer.id, legacy: layer.visualEffects,
        effects: layer.effectStack ?? [], evaluated: evaluateLayerEffectStack(layer.effectStack, command.timeMs ?? 0) ?? [] });
    }
    if (command.name === 'effects.emitter.set') {
      const result = editorProjectStore.editProjectWithResult(project => {
        const edited = setParticleEmitter(project, command.shotId, { layerId: command.layerId, assetId: command.assetId,
          name: command.title, position: command.position, emitter: command.emitter });
        return { project: edited.project, value: edited.layer };
      }, '设置粒子发射器');
      return outcome(current.revision, { command: command.name, layerId: result.value.id, emitter: result.value.particleEmitter });
    }
    if (command.name === 'effects.emitter.sample') {
      const shot = current.project.shots.find(row => row.id === command.shotId);
      const layer = shot?.layers.find(row => row.id === command.layerId);
      if (!shot || !layer?.particleEmitter) return fail('NOT_FOUND', '找不到粒子发射器。');
      const time = Math.min(command.timeMs, shot.durationMs);
      const evaluated = evaluateShotAtTime(shot, time, current.project).layers.find(row => row.id === layer.id);
      const particles = evaluated ? sampleAttachedParticles(current.project, shot, layer, evaluated, time) : [];
      return outcome(current.revision, { command: command.name, layerId: layer.id, timeMs: command.timeMs, particles });
    }
    if (command.name === 'effects.foot-contact.observe') {
      const project = current.project;
      const shot = project.shots.find(row => row.id === command.shotId);
      if (!shot || !shot.layers.some(row => row.id === command.layerId && row.source.kind === 'character')) {
        return fail('NOT_FOUND', '找不到所选镜头的角色。');
      }
      const input = command.input;
      if (command.camera === 'external-background') return outcome(current.revision, { command: command.name,
        layerId: command.layerId, ...observeFootContacts(input) });
      if (input.width !== project.width || input.height !== project.height) {
        return fail('INVALID_REQUEST', '自有镜头采样必须使用工程画面尺寸。');
      }
      const prepared = prepareShot(project, shot);
      const camera = prepareShotCamera(project, shot, 'static');
      const frames = input.frames.map(frame => {
        const timeMs = Math.round(frame.frame * 1000 / input.fps);
        const layer = timeMs < shot.durationMs ? evaluatePreparedShotObjectAtTime(prepared, command.layerId, timeMs)?.layer : undefined;
        const transform = layer ? resolveLayerCameraTransform(layer, camera(timeMs), project.width, project.height) : null;
        if (!transform) return { ...frame, feet: {} };
        const a = -transform.rotation * Math.PI / 180;
        const projectPoint = (point: { x: number; y: number }) => {
          const x = point.x - transform.x, y = point.y - transform.y;
          return { x: (x * Math.cos(a) - y * Math.sin(a)) / transform.scaleX + transform.offsetX,
            y: (x * Math.sin(a) + y * Math.cos(a)) / transform.scaleY + transform.offsetY };
        };
        const projectFoot = (foot: typeof frame.feet.left) => foot && { ankle: projectPoint(foot.ankle), confidence: foot.confidence,
          ...(foot.heel ? { heel: projectPoint(foot.heel) } : {}), ...(foot.forefoot ? { forefoot: projectPoint(foot.forefoot) } : {}) };
        return { ...frame, feet: { left: projectFoot(frame.feet.left), right: projectFoot(frame.feet.right) } };
      });
      return outcome(current.revision, { command: command.name, layerId: command.layerId, ...observeFootContacts({ ...input, frames }, true) });
    }
    if (command.name === 'effects.inspect') {
      const shot = current.project.shots.find(row => row.id === command.shotId);
      if (!shot) return fail('NOT_FOUND', '找不到所选镜头。');
      const fps = current.project.fps;
      const queryTimeMs = command.frame !== undefined
        ? frameTimeMs(command.frame, fps)
        : command.timeMs ?? timelineUiStore.getSnapshot().currentTimeMs;
      const frame = frameIndexForTimeMs(
        resolveTimelineFrameTime(queryTimeMs, shot.durationMs, fps),
        fps,
      );
      const footLayers = [...new Set((shot.timelineMarkers ?? []).flatMap(m => m.footContact ? [m.footContact.layerId] : []))];
      const footSupport = footLayers.map(layerId => {
        const summary = summarizeFootSupportTimeline(shot, layerId, fps);
        const status = summary.describeAtFrame(frame);
        return {
          layerId,
          frame: status.frame,
          support: status.support,
          intentionalAirborne: status.intentionalAirborne,
          intentionalAirborneFrames: summary.intentionalAirborneFrames,
          intentionalAirborneRanges: summary.intentionalAirborneRanges,
          switches: summary.switches,
        };
      });
      return outcome(current.revision, { command: command.name, drivers: effectDrivers(shot),
        markers: shot.timelineMarkers ?? [], cues: shot.effectCues ?? [], footSupport });
    }
    if (command.name === 'effects.marker.foot-contact') {
      const result = editorProjectStore.editProjectWithResult(project => {
        const { project: updated, ...value } = setFootContactMarker(project, command.shotId, command.edit);
        return { project: updated, value };
      }, '标定一次落脚');
      return outcome(current.revision, { command: command.name, ...result.value });
    }
    if (command.name === 'effects.marker.set') {
      const result = editorProjectStore.editProjectWithResult(project => {
        const edited = setEffectMarker(project, command.shotId, { id: command.markerId, name: command.title, timeMs: command.timeMs });
        return { project: edited.project, value: edited.marker };
      }, '设置特效时间标记');
      return outcome(current.revision, { command: command.name, marker: result.value });
    }
    if (command.name === 'effects.bind' || command.name === 'effects.burst.generate') {
      const result = editorProjectStore.editProjectWithResult(project => {
        const changed = command.name === 'effects.burst.generate'
          ? generateLinkedBurst(project, command)
          : bindAuthoredEffectCue(project, command.shotId, { driver: command.driver, name: command.title, sourceLayerId: command.sourceLayerId,
            layerIds: command.layerIds, eventIds: command.eventIds, audioClipIds: command.audioClipIds,
            parentKeys: command.parentKeys, cameraKeyTimes: command.cameraKeyTimes });
        return { project: changed.project, value: changed.cue };
      }, '生成并关联特效');
      return outcome(current.revision, { command: command.name, cue: result.value });
    }
    if (command.name === 'editorial.cue-retime-batch.plan' || command.name === 'editorial.cue-retime-batch.apply') {
      const plan = planEditorialCueRetimeBatch(current.project, command.input);
      const ready = plan.receipt.status === 'ready';
      const mode = command.name === 'editorial.cue-retime-batch.plan' ? command.preview : undefined;
      const acceptance = command.name === 'editorial.cue-retime-batch.apply' ? command.acceptAlternativeDigest : undefined;
      const alternative = plan.alternative;
      const alternativeDigest = alternative && editorialCueRetimeAlternativeDigest(current.revision, alternative.receipt.digest, command.session);
      if (acceptance && alternativeDigest !== acceptance)
        throw Error('带声备选已变化或不可用，重新核对后再采纳。');
      if (command.name === 'editorial.cue-retime-batch.apply') {
        if (acceptance && alternative)
          editorProjectStore.editProject(() => alternative.project, '一次采纳带声折中演法');
        else if (ready) editorProjectStore.editProject(() => plan.project, '一次采纳整段接点改时');
      }
      const chosen = mode === 'original' ? current.project : mode === 'candidate' && ready ? plan.project :
        mode === 'alternative' ? alternative?.project : undefined;
      const view = chosen && editorialView(chosen, command.input.sequenceId);
      const first = view && editorialClock(view).spans[0];
      const steps = mode === 'alternative' ? alternative?.receipt.steps : plan.receipt.status === 'ready' ? plan.receipt.steps : undefined;
      const previewed = !!first && !!view && previewDraft(view, first.shot.id, 'project',
        steps?.length ? { width: view.width, height: view.height, fit: 'contain',
          startTimeMs: Math.max(0, Math.min(...steps.flatMap(step => [step.fromFrame, step.toFrame]))
            * 1000 / plan.receipt.fps - 600) } : undefined);
      // Planned Take IDs are transient; only adopted receipts identify saved Takes.
      const receipt = plan.receipt.status === 'ready' && command.name === 'editorial.cue-retime-batch.plan'
        ? { ...plan.receipt, takes: undefined } : plan.receipt;
      return outcome(current.revision, { ...receipt, wouldChange: ready || Boolean(acceptance),
        ...(alternative && { alternative: { ...alternative.receipt, digest: alternativeDigest, takes: acceptance ? alternative.receipt.takes : undefined },
          ...(acceptance && { alternativeApplied: true }) }), ...(mode ? { previewed: previewed ? mode : false } : {}) });
    }
    if (command.name === 'editorial.cue-retime.withdraw') {
      editorProjectStore.editProject(project => withdrawEditorialCueRetime(project, command.sequenceId, command.occurrenceId, command.takeId), '撤回本次出镜改时');
      return outcome(current.revision, { sequenceId: command.sequenceId, occurrenceId: command.occurrenceId, withdrawnTakeId: command.takeId });
    }
    if (command.name === 'editorial.cue-retime.plan' || command.name === 'editorial.cue-retime.apply') {
      const plan = planEditorialCueRetime(current.project, command);
      if (command.name === 'editorial.cue-retime.apply') editorProjectStore.editProject(() => plan.project, '仅对所选出镜改时');
      const { changed: wouldChange, ...receipt } = plan.receipt;
      const view = command.name === 'editorial.cue-retime.plan' && command.preview
        ? editorialView(command.preview === 'candidate' ? plan.project : current.project, command.sequenceId) : undefined;
      const previewed = view && previewDraft(view, receipt.shotId, 'project', { width: view.width, height: view.height, fit:'contain',
        startTimeMs: Math.max(0, Math.min(receipt.fromFrame, receipt.toFrame) * 1000 / receipt.fps - 600) });
      return outcome(current.revision, { command: command.name, ...receipt, wouldChange,
        ...(view && { previewed }), ...(command.name === 'editorial.cue-retime.apply' && { takeId: plan.takeId }) });
    }
    if (command.name === 'arsenal.note') {
      const { value: noteId } = editorProjectStore.editProjectWithResult(
        project => editArsenalNote(project, command.shotId, command.edit, 'agent'), '编辑百宝阁场记');
      return outcome(current.revision, { shotId: command.shotId, noteId });
    }
    if (command.name === 'review.mark.create') {
      const { shotId, session, expectedPick, text } = command;
      const { value: mark } = editorProjectStore.editProjectWithResult(
        project => createPickedReviewMark(project, shotId, session.instanceId, expectedPick, text), '添加导演批注');
      return outcome(current.revision, { command: command.name, shotId, markId: mark.id, mark });
    }
    if (command.name === 'review.mark.occlusion-note' || command.name === 'review.mark.occlusion-note.verified') {
      if (command.name === 'review.mark.occlusion-note' && (command.observation || command.purpose)) return fail('INVALID_REQUEST', '真实留档须经 Main 核验。');
      const { shotId, markId } = command;
      const verified = command.name === 'review.mark.occlusion-note.verified' ? command.retainedPicture : undefined;
      if (verified && verified.shotId !== shotId) return fail('NOT_FOUND', '留档不是该镜头。');
      if (!markId && (!verified || command.purpose !== 'problem')) return fail('INVALID_REQUEST', '需要原批注。');
      const next = editorProjectStore.editProject(project => !markId && verified ? recordRetainedOcclusionPicture(project, verified, 'problem') :
        editReviewMarks(project, shotId, verified && command.purpose === 'problem'
          ? { action: 'record-problem', id: markId!, retainedPicture: verified }
          : verified && command.purpose === 'visible-hand' ? { action: 'record-visible-hand', id: markId!, retainedPicture: verified }
          : { action: 'recognize-occlusion', id: markId!, ...(verified && { retainedPicture: verified }) }),
        command.purpose === 'problem' ? '记录真实画格返修批注' : command.purpose === 'visible-hand' ? '记录可见手框与真实留档' : '记录有意遮挡');
      const shot = next.shots.find(row => row.id === shotId);
      const mark = shot?.reviewMarks?.find(row => markId ? row.id === markId : row.retainedProblem?.retainedPicture.jobId === verified?.jobId &&
        row.retainedProblem?.retainedPicture.frame === verified?.frame);
      if (!shot || !mark || (command.purpose === 'problem' ? !mark.retainedProblem : command.purpose === 'visible-hand' ? !mark.visibleHand : !mark.intentionalOcclusion?.length))
        return fail('NOT_FOUND', '找不到批注。');
      return outcome(current.revision, { command: command.name, shotId, markId: mark.id, mark, occlusionIntentStatus: intentionalOcclusionStatus(next, shot, mark),
        pictureLocation: locateReviewMarkPicture(next, shot, mark) });
    }
    if (command.name === 'review.rework.plan' || command.name === 'review.rework.apply') {
      const plan = planReviewDelayRework(current.project, {
        shotId: command.shotId,
        markId: command.markId,
        textOverride: command.textOverride,
        deltaFrames: command.deltaFrames,
        cueId: command.cueId,
        audioPolicy: command.audioPolicy,
        standaloneAudioMove: command.standaloneAudioMove,
        location: command.sequenceId || command.occurrenceId
          ? { sequenceId: command.sequenceId, occurrenceId: command.occurrenceId }
          : undefined,
      });
      const { project: candidate, ...receipt } = plan;
      const linkedNote = command.repairNoteId && plan.status === 'ready' && linkedReworkNotes(current.project, plan).find(note => note.id === command.repairNoteId);
      if (command.repairNoteId && plan.status === 'ready' && !linkedNote)
        return fail('INVALID_REQUEST', '请选中同镜头、同图层、同时点的修复场记。');
      if (command.name === 'review.rework.apply') {
        if (plan.status !== 'ready') {
          return fail('COMMAND_FAILED', plan.conflicts[0]?.message ?? '批注返工存在冲突，未写入工程。');
        }
        const retained = linkedNote ? recordLinkedRework(current.project, plan, linkedNote.id, 'agent') : undefined;
        if (candidate !== current.project) {
          editorProjectStore.editProject(() => retained?.project ?? candidate, '按批注采纳局部改时');
        }
        return outcome(current.revision, { command: command.name, ...receipt, changed: candidate !== current.project,
          ...(retained && { repairNoteId: linkedNote && linkedNote.id, repairAttemptId: retained.attempt.id, pictureEvidence: 'locator-only' }) });
      }
      const fullProject = plan.adjacentContext.fullProjectPreview;
      const previewed = command.previewInEditor && plan.status === 'ready'
        ? previewDraft(candidate, command.shotId, fullProject ? 'project' : 'shot', {
          width: candidate.width, height: candidate.height, fit: 'contain',
          startTimeMs: fullProject ? plan.adjacentContext.projectPreviewStartMs : plan.adjacentContext.previewWindow.startMs,
        })
        : undefined;
      return outcome(current.revision, { command: command.name, ...receipt, wouldChange: candidate !== current.project,
        ...(linkedNote && { repairNoteId: linkedNote.id, repairRecording: 'on-adoption' }),
        ...(previewed !== undefined ? { previewed } : {}) });
    }
    if (command.name === 'effects.retime.plan' || command.name === 'effects.retime.apply') {
      const plan = planSourceCueRetime(current.project, command.shotId, command.cueId, command.targetTimeMs, command.audioPolicy);
      if (command.name === 'effects.retime.apply') {
        if (plan.receipt.sourceImpact.requiresConfirmation && command.expectedImpactDigest !== plan.receipt.sourceImpact.digest)
          return fail('REVISION_CONFLICT', '改源镜会影响作品出镜；先核对完整影响并确认摘要。');
        if (plan.receipt.conflicts.length) return fail('COMMAND_FAILED', plan.receipt.conflicts[0]!);
        if (plan.receipt.changed) editorProjectStore.editProject(() => plan.project, '移动接点与关联内容');
      }
      const { changed: wouldChange, ...receipt } = plan.receipt;
      const previewed = command.name === 'effects.retime.plan' && command.previewInEditor
        ? wouldChange && previewDraft(plan.project, command.shotId, 'shot', {
          width: plan.project.width, height: plan.project.height, fit: 'contain', startTimeMs: Math.max(0, receipt.toMs - 600),
        }) : undefined;
      return outcome(current.revision, { command: command.name, ...receipt, wouldChange,
        ...(previewed !== undefined && { previewed }) });
    }
    if (command.name === 'effects.audio.timing') {
      editorProjectStore.editProject(project => setEffectCueAudioTiming(project, command.shotId, command.cueId, command.clipId, command.mode), '设置声音联动');
      return outcome(current.revision, { command: command.name, cueId: command.cueId, clipId: command.clipId, mode: command.mode });
    }
    if (command.name === 'effects.audio.sync-point') {
      const planned = planAlignAudioClipSyncPointToCue(current.project, command.shotId, command.cueId, command.clipId, {
        syncPointSourceMs: command.syncPointSourceMs,
        cueOffsetMs: command.cueOffsetMs,
      });
      if (!planned.ok) return fail('COMMAND_FAILED', planned.reason ?? '片内响点对位失败。');
      editorProjectStore.editProject(() => planned.project, '对准撞击响点');
      return outcome(current.revision, {
        command: command.name, cueId: command.cueId, clipId: command.clipId,
        syncPointSourceMs: command.syncPointSourceMs, impactShotMs: planned.impactShotMs,
        preRollMs: planned.preRollMs, shortfallMs: planned.shortfallMs,
      });
    }
    if (command.name === 'effects.unbind') {
      editorProjectStore.editProject(project => unbindEffectCue(project, command.shotId, command.cueId), '解除特效关联');
      return outcome(current.revision, { command: command.name, cueId: command.cueId });
    }
    if (command.name === 'review.grip-slip.check') {
      const project = current.project;
      const report = inspectGripSlip(project, command);
      const focus = report.worstSlipFrame?.frame ?? report.unverifiableRanges[0]?.firstFrame;
      if (command.preview && focus !== undefined) {
        const shot = project.shots.find(row => row.id === command.shotId)!;
        const versions = resolveGripSlipVersions(project, shot, command);
        const duration = Math.min(versions.baseline.shot.durationMs, versions.candidate.shot.durationMs);
        if (frameTimeMs(focus, project.fps) >= duration) return outcome(current.revision, { command: command.name, ...report });
        const frame = focus + (command.previewFrameOffset ?? 0);
        if (frame < report.gripStartFrame || frame >= report.releaseFrame || frameTimeMs(frame, project.fps) >= duration)
          return fail('INVALID_REQUEST', '该相邻帧不在本次有效握持区间。');
        const selected = versions[command.preview];
        // The preview owns a detached view, not a live Take switch or History edit.
        const view = { ...project, shots: project.shots.map(row => row.id === shot.id ? selected.shot : row) };
        const previewed = previewDraft(view, shot.id, 'shot', { width: view.width, height: view.height, fit: 'contain',
          startTimeMs: frameTimeMs(frame, project.fps), startPaused: true, readOnlySource: project });
        return outcome(current.revision, { command: command.name, ...report, previewed, previewFrame: frame });
      }
      return outcome(current.revision, { command: command.name, ...report });
    }
    if (command.name === 'review.occlusion.check') {
      const report = inspectRegionOcclusion(current.project, unavailableOcclusionAssets ? command : { ...command, opaqueBoundsByAssetId: {} }, unavailableOcclusionAssets ?? new Set(), occlusionLegacyCameraMode);
      const shot = current.project.shots.find(row => row.id === command.shotId)!;
      const peak = report.mostObviousFrame;
      if (command.jumpTo && peak) {
        shotStore.select(shot.id);
        selectionStore.select(command.occluderLayerId);
        const frame = command.jumpTo === 'previous' ? peak.adjacentFrames[0] : command.jumpTo === 'next' ? peak.adjacentFrames[1] : peak.frame;
        timelineUiStore.seek(frameTimeMs(frame, current.project.fps), shot.durationMs);
      }
      const takes = current.project.shotTakes?.find(row => row.shotId === shot.id);
      const take = command.previewComparison && command.compareTakeId
        ? takes?.takes.find(row => row.id === command.compareTakeId)
        : undefined;
      const previewTimeMs = peak?.timeMs ?? report.comparison?.mostObviousFrame?.timeMs ?? frameTimeMs(command.firstFrame, current.project.fps);
      const previewed = take && previewTimeMs < shot.durationMs ? previewDraft({
        ...current.project, shots: current.project.shots.map(row => row.id === shot.id && take.id !== takes?.activeId ? readShotTake(row, take.overrides) : row),
      }, shot.id, 'shot', { width: current.project.width, height: current.project.height, fit: 'contain',
        startTimeMs: previewTimeMs }) : undefined;
      return outcome(current.revision, { command: command.name, ...report, ...(previewed !== undefined ? { previewed, previewTimeMs } : {}) });
    }
    if (command.name === 'shot.take.compose.plan') {
      const plan = planShotTakeComposition(current.project, command);
      const previewed = command.previewInEditor && plan.candidateProject
        ? previewDraft(plan.candidateProject, command.shotId, 'shot', {
          width: plan.candidateProject.width, height: plan.candidateProject.height, fit: 'contain', startTimeMs: command.startTimeMs ?? 0,
        })
        : undefined;
      return outcome(current.revision, {
        command: command.name, shotId: plan.shotId, baseTakeId: plan.baseTakeId,
        canApply: plan.canApply, conflicts: plan.conflicts, sources: plan.sources,
        ...(previewed !== undefined ? { previewed } : {}),
      });
    }
    if (command.name === 'shot.take.compose.apply') {
      let appliedTakeId = '';
      let appliedSources: ReturnType<typeof planShotTakeComposition>['sources'] | undefined;
      editorProjectStore.editProject(project => {
        const applied = applyShotTakeComposition(project, command);
        appliedTakeId = applied.takeId;
        appliedSources = applied.plan.sources;
        return applied.project;
      }, '合成跨版创作方案');
      return outcome(current.revision, {
        command: command.name, shotId: command.shotId, takeId: appliedTakeId, sources: appliedSources,
      });
    }
    if (command.name === 'editorial.occurrence.compose.plan') {
      const planned = planOccurrenceTakeComposition(current.project, command);
      const view = command.previewInEditor && planned.candidateProject && editorialView(planned.candidateProject, planned.sequenceId);
      const span = view && editorialClock(view).spans.find(row => row.occurrence?.id === planned.occurrenceId);
      return outcome(current.revision, {
        ...(view && span ? { previewed: previewDraft(view, span.shot.id, 'project',
          { width: view.width, height: view.height, fit: 'contain', startTimeMs: command.startTimeMs ?? span.startMs }) } : {}),
        command: command.name, sequenceId: planned.sequenceId, occurrenceId: planned.occurrenceId,
        shotId: planned.shotId, canApply: planned.plan.canApply, conflicts: planned.plan.conflicts, sources: planned.plan.sources,
      });
    }
    if (command.name === 'editorial.occurrence.compose.apply') {
      const applied = editorProjectStore.editProjectWithResult(project => {
        const res = applyOccurrenceTakeComposition(project, command);
        return { project: res.project, value: { takeId: res.takeId, sources: res.plan.sources } };
      }, '仅对单次出场采纳合版');
      return outcome(current.revision, {
        command: command.name, sequenceId: command.sequenceId, occurrenceId: command.occurrenceId,
        takeId: applied.value.takeId, sources: applied.value.sources,
      });
    }
    if (command.name === 'composition.list') return outcome(current.revision, {
      command: command.name, compositions: (current.project.compositions ?? []).map(item =>
        ({ id: item.id, name: item.name, contentId: item.content.id, width: item.width, height: item.height, durationMs: item.content.durationMs })),
    });
    if (command.name === 'composition.plan-unwrap') {
      const { blockers, notices } = planCompositionUnwrap(editorProjectStore.getEditingSnapshot()!.project, command.shotId, command.layerId);
      return outcome(current.revision, { command: command.name, blockers, notices });
    }
    if (command.name === 'composition.independent') {
      const changed = editorProjectStore.editProjectWithResult(project => {
        const result = forkCompositionInstance(project, command.shotId, command.layerId, command.title);
        return { project: result.project, value: { definitionId: result.definition.id, layerId: result.instance.id } };
      }, '独立化合成实例');
      return outcome(current.revision, { command: command.name, ...changed.value });
    }
    if (command.name === 'composition.unwrap') {
      const changed = editorProjectStore.editProjectWithResult(project => {
        const result = unwrapCompositionInstance(project, command.shotId, command.layerId);
        return { project: result.project, value: { layerIds: result.layerIds, notices: result.notices } };
      }, '展开合成实例');
      return outcome(current.revision, { command: command.name, ...changed.value });
    }
    if (command.name === 'composition.parameter.expose') {
      const result = editorProjectStore.editProjectWithResult(project => {
        const exposed = exposeCompositionParameter(project, command.compositionId, command.title, command.target);
        return { project: exposed.project, value: exposed.parameter };
      }, '公开合成参数');
      return outcome(current.revision, { command: command.name, parameter: result.value });
    }
    if (command.name === 'composition.parameter.set') {
      editorProjectStore.editProject(project =>
        setCompositionParameterOverride(project, command.shotId, command.layerId, command.parameterId, command.value), '覆盖合成实例');
      return outcome(current.revision, { command: command.name, parameterId: command.parameterId, layerId: command.layerId });
    }
    if (command.name === 'composition.crop') {
      editorProjectStore.editProject(project => setCompositionCrop(project, command.compositionId, command.crop), '设置合成裁剪');
      return outcome(current.revision, { command: command.name, definitionId: command.compositionId, crop: command.crop });
    }
    if (command.name === 'composition.crop.instance') {
      editorProjectStore.editProject(project => setCompositionInstanceCrop(project, command.shotId, command.layerId, command.crop), '裁剪这个合成实例');
      return outcome(current.revision, { command: command.name, layerId: command.layerId, crop: command.crop });
    }
    if (command.name === 'composition.timing') {
      editorProjectStore.editProject(project => setCompositionTiming(project, command.shotId, command.layerId, command.timing), '设置合成实例播放');
      return outcome(current.revision, { command: command.name, layerId: command.layerId });
    }
    if (command.name === 'composition.audio.volume') {
      editorProjectStore.editProject(project => setCompositionVolume(project, command.shotId, command.layerId, command.volume), '设置合成实例音量');
      return outcome(current.revision, { command: command.name, layerId: command.layerId, volume: command.volume });
    }
    if (command.name === 'composition.audio.nudge') {
      const changed = editorProjectStore.editProjectWithResult(project => {
        const result = nudgeCompositionAudio(project, command);
        return { project: result.project, value: { deltaMs: result.deltaMs, milliseconds: result.milliseconds, signedRate: result.signedRate } };
      }, '校正此合成实例声音');
      return outcome(current.revision, { command: command.name, layerId: command.layerId, parameterId: command.parameterId, ...changed.value });
    }
    if (command.name === 'composition.audio.inspect') {
      const shot = current.project.shots.find(shot => shot.id === command.shotId);
      if (!shot) return fail('COMMAND_FAILED', '找不到目标镜头，未更改工程。');
      const time = command.timeMs;
      const clips = collectCompositionAudioOccurrences(current.project, shot).filter(clip => clip.instancePath?.length &&
        (!command.layerId || clip.instancePath[0]?.layerId === command.layerId) &&
        (time === undefined || clip.startMs <= time && time < clip.endMs));
      return outcome(current.revision, { command: command.name, shotId: shot.id, clips });
    }
    if (command.name === 'composition.path.trace') return outcome(current.revision, { command: command.name,
      ...observeCompositionPath(current.project, command.shotId, command.timeMs, command.path),
    });
    if (command.name === 'composition.path.locate') {
      const result = locateCompositionSourceFrame(current.project, command.shotId, command.path, command.frameIndex, command.passes);
      if (command.movePlayhead) {
        const shot = current.project.shots.find(item => item.id === command.shotId);
        const time = result.samples[0]?.parentTimeMs;
        if (!shot || time == null) return fail('COMMAND_FAILED', '合成路径已变化；未移动播放头。');
        shotStore.select(shot.id);
        timelineUiStore.seek(time, shot.durationMs);
      }
      return outcome(current.revision, { command: command.name, ...result });
    }
    if (command.name === 'composition.enter') return outcome(current.revision, {
      command: command.name, ...enterCompositionEditor(command.compositionId, command.layerId),
    });
    if (command.name === 'composition.exit') return outcome(current.revision, { command: command.name, ...exitCompositionEditor() });
    if (command.name === 'composition.plan-seal') {
      const view = editorProjectStore.getEditingSnapshot()!.project;
      const planned = planCompositionSeal(view, command.shotId, command);
      return outcome(current.revision, { command: command.name, blockers: planned.blockers, media: planned.media });
    }
    if (command.name === 'composition.performance.copy') {
      const changed = editorProjectStore.editProjectWithResult(project => {
        const { project: next, ...value } = copyCompositionPerformanceRange(project, command.shotId, { ...command, name: command.title });
        return { project: next, value };
      }, '复制可再编辑的表演片段');
      return outcome(current.revision, { command: command.name, ...changed.value });
    }
    if (command.name === 'composition.create' || command.name === 'composition.place' || command.name === 'composition.seal') {
      if (command.name === 'composition.place') {
        const placed = editorProjectStore.editProjectWithResult(project => {
          const change = addCompositionInstance(project, command.shotId, command.compositionId, command);
          return { project: change.project, value: { layerId: change.layer.id, compositionId: command.compositionId } };
        }, '放置合成实例');
        return outcome(current.revision, { command: command.name, ...placed.value });
      }
      if (command.name === 'composition.seal') {
        const view = editorProjectStore.getEditingSnapshot()!.project;
        const linked = planCompositionSeal(view, command.shotId, command).media.audio.filter(item => item.linkedOnly);
        if (linked.length) {
          const names = linked.slice(0, 5).map(item => `${item.name} (${item.id})`).join('、');
          return fail('COMMAND_FAILED', `未移动任何内容。另有 ${linked.length} 段关联录音：${names}。用 composition.plan-seal 查看完整清单，并通过 audioClipIds 明确选择后再封装。`);
        }
      }
      const authored = editorProjectStore.editProjectWithResult(project => {
        if (command.name === 'composition.create') {
          const change = createBlankComposition(project, { ...command, name: command.title });
          return { project: change.project, value: { definitionId: change.definition.id, contentId: change.definition.content.id, layerId: null as string | null } };
        }
        const sealed = sealComposition(project, command.shotId, { ...command, name: command.title });
        return { project: sealed.project, value: { definitionId: sealed.definition.id, contentId: sealed.definition.content.id, layerId: sealed.instance.id } };
      }, command.name === 'composition.create' ? '新建合成' : '封装选区为合成');
      return outcome(current.revision, { command: command.name, ...authored.value });
    }
    if (command.name === 'resource.library.installation.mode') {
      const change = editorProjectStore.editProjectWithResult(project => ({
        project: editNativeLibraryMode(project, command.installationId, command.expectedVersionId, command.mode),
        value: { installationId: command.installationId, mode: command.mode },
      }), '设置资源库版本关系');
      return outcome(current.revision, { command: command.name, ...change.value });
    }
    if (command.name === 'character.library.mode') {
      const change = editorProjectStore.editProjectWithResult(project => ({
        project: setResourceLibraryCharacterMode(project, command.characterId, command.entryId, command.expectedVersionId, command.mode),
        value: { characterId: command.characterId, mode: command.mode },
      }), '设置角色与资源库的关联');
      return outcome(current.revision, { command: command.name, ...change.value });
    }
    if (command.name === 'recipe.ensemble.exchange.capture') {
      const { project, ...receipt } = captureEnsembleExchange(current.project, command.shotId, command.title, command.input);
      editorProjectStore.updateProject(project, '保存已校准的争抢配方');
      return outcome(current.revision, receipt);
    }
    if (command.name === 'recipe.ensemble.extract.plan' || command.name === 'recipe.ensemble.extract.apply') {
      const input = { ...command, name: command.title };
      if (command.name === 'recipe.ensemble.extract.plan') {
        return outcome(current.revision, { command: command.name, ...planEnsembleExtraction(current.project, input) });
      }
      const result = editorProjectStore.editProjectWithResult(project => {
        const { project: next, ...report } = extractEnsembleRecipe(project, input);
        return { project: next, value: report };
      }, '提取可复用多人表演');
      return outcome(current.revision, { command: command.name, ...result.value });
    }
    if (command.name === 'crowd.reaction.plan' || command.name === 'crowd.reaction.apply') {
      const result = planCrowdReaction(current.project, command.shotId, command.edit);
      if (command.name === 'crowd.reaction.apply') editorProjectStore.editProject(() => result.project, '群演编排');
      return outcome(current.revision, { command: command.name, ...result.receipt });
    }
    if (command.name === 'recipe.ensemble.rhythm.plan') {
      return outcome(current.revision, { command: command.name,
        plan: planEnsembleRhythm(current.project, command.shotId, command.selection) });
    }
    if (command.name === 'recipe.ensemble.rhythm.apply') {
      const change = editorProjectStore.editProjectWithResult(project => {
        const { project: next, ...receipt } = applyEnsembleRhythm(project, command.shotId, command.selection);
        return { project: next, value: receipt };
      }, '沿用原节奏时间标记');
      return outcome(current.revision, { command: command.name, ...change.value });
    }
    if (command.name === 'recipe.ensemble.save') {
      const changed = editorProjectStore.editProjectWithResult(project => {
        const next = saveActionRecipe(project, { name: command.title, steps: [], ensemble: command.ensemble }, command.recipeId);
        return { project: next, value: command.recipeId ?? next.actionRecipes?.at(-1)?.id };
      }, '保存多人表演配方');
      return outcome(current.revision, { command: command.name, recipeId: changed.value });
    }
    if (command.name === 'recipe.comic-instance.preview' || command.name === 'recipe.comic-instance.apply') {
      const { project: next, ...report } = planComicInstanceEdit(current.project, command.edit);
      if (command.name === 'recipe.comic-instance.preview')
        return outcome(current.revision, { command: command.name, ...report,
          previewed: report.changed && previewDraft(next, command.edit.shotId, 'shot') });
      if (report.changed) editorProjectStore.editProject(() => next, '独立调整包袱拍');
      return outcome(current.revision, { command: command.name, ...report });
    }
    if (command.name === 'recipe.ensemble.preview' || command.name === 'recipe.ensemble.apply') {
      const draft = applyEnsembleRecipe(current.project, command.run);
      const { project: next, ...report } = draft;
      if (command.name === 'recipe.ensemble.preview') {
        const previewed = report.applied > 0 && previewDraft(next, command.run.shotId,
          report.exchangeReceipt?.kind === 'timing' && report.exchangeReceipt.cutShotId ? 'project' : 'shot');
        return outcome(current.revision, { command: command.name, ...report, previewed });
      }
      if (report.applied > 0) editorProjectStore.editProject(() => next, '应用多人表演配方');
      return outcome(current.revision, { command: command.name, ...report });
    }
    if (command.name === 'recipe.preview') {
      const change = editProject(current.project, { ...command, name: 'recipe.apply' });
      if (!previewDraft(change.project, command.shotId)) return fail('COMMAND_FAILED', 'Select the requested shot and close any existing preview first.');
      return outcome(current.revision, { command: command.name, ...change.target });
    }
    if (command.name === 'character.knee-audition.apply' || isAutoRigDesktopCommand(command)) {
      return fail('COMMAND_FAILED', 'AutoRig commands must execute through the async automation pipeline.');
    }
    return commitOne(command);
  } catch (error) {
    if (error instanceof DirectorUnitBudgetError) return fail('BUDGET_EXHAUSTED', error.message);
    return fail('COMMAND_FAILED', error instanceof Error ? error.message : 'The requested operation failed.');
  } finally {
    if (finishAutomation) finishAutomation();
  }
}
