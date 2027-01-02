import { SpeechArrangementSchema } from '../domain/models/speechPerformance';
import { EpisodeProductionCommand, EpisodeCompileCreateSocketCommand } from './episode-production';
import { BundleAction } from './arsenal-bundle';
import { castingPreferences } from '../domain/scene/castingPreference';
import { ProductionMaterialNeedsSchema } from './production-material-needs';
import { GraphicPaletteChainSchema, GraphicPaletteRecipeSchema } from '../domain/graphic-palette';
import { GraphicWorkshopRequestSchema, WorkshopBatchInputSchema } from '../domain/models/graphicWorkshop';
import { EditorialCutContinuitySubjectKeySchema } from '../domain/models/editorialCutContinuity';
import { StoryLocationSchema } from '../domain/models/editorialStoryLocation';
import { ComicInstanceEditSchema } from '../domain/models/comicInstance';
import { OcclusionPictureReferenceSchema } from '../domain/models/reviewMark';
import { ReceiptModeSchema } from './receipt-mode';
import { EditorialReviewClueSchema, MarkedGripPoint } from './rehearsal-observation-audit';
import { MuseReadingActionSchema } from './muse-reading-archive';
import { FollowMethodActionSchema } from '../domain/models/rehearsalFollowMethod';
import { RecordingReviewRowSchema } from '../domain/models/genesisScriptSource';
import { AssemblyHandRepairOperationGuardSchema } from './series-assembly-api';
import { CrowdReactionEditSchema } from '../domain/models/crowdReaction';
import { RehearsalChangeSchema } from './desktop-automation-rehearsal-api';
import type { StagePickToken } from '../domain/services/StagePickService';
import { EnsembleRhythmSelectionSchema } from '../domain/models/ensembleRhythm';
import { MainRepairBudgetSchema } from './rehearsal-repair-api';
import { PropPickupComparisonSchema, PropPickupContinuitySchema } from '../domain/models/propPickupContinuity';
import { FeedbackDraftActionSchema } from './production-feedback-draft';
import { EditorialTransitionChoiceSchema, EditorialTransitionPlanSchema, EditorialTransitionReceiptSchema } from '../domain/models/editorialTransitionChoice';
import { ComicPerfCueSchema } from '../domain/models/comicPerfCue';
import { MuseAdaptationSchema, MuseAdaptationReportQuerySchema, MuseSourceSelectionQuerySchema, MuseRuleUpgradeSchema, MuseCausalReviewSchema, MuseCausalShortenSchema, MusePropRevisionRequestSchema, MuseCausalBindingRequestSchema } from '../domain/models/museAdaptation';
import { EditorialRevealOrderSelectionSchema, EditorialRevealSchema } from '../domain/models/editorialReveal';
import { DialogueVoiceSpliceInputSchema } from '../domain/services/DialogueVoiceSplice';
import { AppearanceTurnInputSchema } from '../domain/models/appearanceTurn';
import { ApprovedCameraSelectionSchema, CameraBorrowReferenceSchema, CameraBorrowSourceSchema, CameraBorrowTargetSchema } from '../domain/models/cameraBorrow';
import { EnsembleExchangeCaptureSchema } from '../domain/models/ensembleExchange';
import { VerticalCutRequestSchema, VerticalInsertRequestSchema } from '../domain/models/verticalCut';
import { KneeAuditionSchema, KneePlaceholderSchema } from '../domain/models/kneeAudition';
import { DirectorCameraRequestSchema, SceneCutEditSchema, SceneCutRequestSchema } from '../domain/models/editorialCameraCut';
import { PartSourceUseSchema } from '../domain/models/partSourceEvidence';
import { DoorGripInputSchema } from '../domain/models/doorGrip';
import { AuthoredPropCatchSchema, HandoffReachSchema, PropHandoffSchema } from '../domain/models/propHandoff';
import { SeatSupportInputSchema } from '../domain/models/seatSupport';
import { CharacterReachInputSchema } from '../domain/models/characterReach';
import { MotionJoinSchema } from '../domain/models/motionJoin';
import { ShotMixInputSchema } from '../domain/models/shotMix';
import { EnvironmentTakeSchema } from '../domain/models/environmentTake';
import { ImpactReworkEditSchema, ImpactReworkLocatorSchema, ImpactReworkProtectionSchema } from '../domain/models/impactRework';
import { ProductionFeedbackComparisonSchema } from './production-feedback-comparison';
import { EnsembleReferenceInputSchema } from '../domain/models/ensembleReference';
import { PropReboundInputSchema } from '../domain/models/propRebound';
import { MAX_GAIT_STEPS } from '../domain/models/gaitRhythm';
import { FootContactObservationSchema, MAX_REFERENCE_FOOT_ANCHORS, ReferenceFootAnchorSchema, ReferenceShoeAnchorsSchema } from '../domain/models/footContactObservation';
import { LayerContactKindSchema, LayerContactPointSchema } from '../domain/models/layerContactMark';
import { ActionReferenceSelectionSchema } from '../domain/models/actionReference';
import { OtioActionSchema } from './otio-exchange-api';
import { SeriesDeliveryActionSchema } from './series-delivery-api';
import { SeriesBatchActionSchema } from './series-production-api';
import { SeriesSingleEpisodeOptionsSchema, SeriesTemplateOptionsSchema } from '../domain/models/seriesTemplate';
import { EditorialPresentationSchema, EditorialSubtitleSchema } from '../domain/models/editorialPresentation';
import { EditorialAudioMixSchema, LocalSfxGainRequestSchema } from '../domain/models/editorialAudioMix';
import { EditorialOccurrenceSchema, EditorialSequenceSchema, EditorialVoiceGuardSchema } from '../domain/models/editorialSequence';
import { ShotStoryboardSchema, StoryboardExceptionSchema } from '../domain/models/shotStoryboard';
import { ArsenalNoteEditSchema } from '../domain/models/arsenalNote';
import { DirectorPreferenceEditSchema, DirectorPreferenceFamilySchema, DirectorPreferencePatchSchema, DirectorPreferenceScopeSchema, DirectorStyleSchema, ScriptDirectionSchema } from '../domain/models/directorStyle';
import { ComicExtractionSchema, EnsembleRecipeRunSchema, EnsembleRecipeSchema } from '../domain/models/actionRecipe';
import { LayerProceduralControllersSchema, ProceduralBakeKeySchema } from '../domain/models/layerProceduralMotion';
import { VectorSkinAnchorEditSchema, VectorSkinBrushStrokeSchema } from '../domain/models/vectorSkinBrush';
import { NativeBitmapTraceOptionsSchema } from '../domain/models/nativeBitmapTrace';
import { NativeGraphicBooleanOperationSchema } from '../domain/models/nativeGraphicBoolean';
import { NativeGraphicDrawingSchema, NativeGraphicPaintEditsSchema } from '../domain/models/nativeGraphicDrawing';
import { LayerAdjustmentSchema } from '../domain/models/layerAdjustment';
import { LayerEffectStackSchema } from '../domain/models/layerEffectStack';
import { LayerEffectStackEditSchema } from '../domain/services/LayerEffectStackService';
import { ParticleEmitterSchema } from '../domain/models/particleEmitter';
import { EditorialCueRetimeBatchSchema } from '../domain/models/editorialCueRetimeBatch';
import { ShotSoundMixSchema } from '../domain/models/shotSoundMix';
import { EventSoundSchema, SoundSourceSchema } from '../domain/models/eventSound';
import { EffectDriverSchema, EffectRetimeAudioPolicySchema, FootContactEditSchema } from '../domain/models/effectCue';
import { CompositionCropSchema } from '../domain/models/composition';
import { CompositionPlaybackSchema } from '../domain/models/compositionPlayback';
import { CompositionParameterTargetSchema, CompositionParameterValueSchema } from '../domain/models/compositionParameters';
import { ResourceLibraryModeSchema } from '../domain/models/importProvenance';
import { ResourceLibraryOperationSchema } from './resource-library-api';
import { CharacterReplacementMappingOverridesSchema } from '../domain/models/characterSkin';
import { DirectorUnitRevisionSchema } from './desktop-automation-revision-api';
import { ExportCacheActionSchema } from './export-cache';
import { DerivativeSchema } from './export-review';
import { QueueActionSchema, QueueSubmissionSchema } from './export-queue';
import { DeliveryProvenanceActionSchema } from './delivery-provenance';
import { IdleModeSchema, IdleRenderActionSchema } from './export-idle';
import { DesktopDirectorCommandSchema, DirectorReceiptSchema } from './desktop-automation-director-api';
import { DesktopSeriesCommandSchema } from './desktop-automation-series-api';
import { ExportObservationRegionSchema, MAX_OBSERVATION_FRAME_CHUNK_BYTES, MAX_OBSERVATION_SAMPLES, ObservationSequenceSchema, ObservationOutputSchema, ObservationReachProbeSchema, ObservationSilhouetteProbeSchema, ObservationSilhouetteWindowSchema, ObservationSamplesSchema } from './desktop-frame-observation';
import { AssetReplacementInputFields } from './desktop-automation-asset-replacement-api';
import { makeDesktopRehearsalSchema, rehearseSequenceStart, RetainedBatchScreeningSchema, RehearsalDraftSchema, ShotArtworkReturnInputSchema } from './desktop-automation-rehearsal-api';
import { ActionRecipeStepSchema } from '../domain/models/actionRecipe';
import { FlaShapeTweenEasingSchema, FlaShapeTweenHintLocationSchema, FlaShapeTweenTrajectorySchema } from '../domain/models/flaShapeTween';
import { FlaGraphicTransformEasingSchema } from '../domain/models/flaGraphicTimelineSchema';
import { FlaGraphicTextValueSchema } from '../domain/models/flaGraphicInstanceText';
import { LayerCoverageMaskTargetsSchema } from '../domain/models/layerCoverageMask';
import { LayerVisualEffectsSchema } from '../domain/models/layerVisualEffects';
import { PIN_WARP_MAX_PINS, PinWarpIdSchema, PinWarpMeshDensitySchema, PinWarpPointSchema } from '../domain/models/pinWarp';
import { ReusableAnimationSegmentSchema } from '../domain/models/reusableAnimationSegment';
import { AnimationSourceRangeSchema } from '../domain/models/animationSourceRange';
import { ManualCameraPoseSchema, ShotCameraAutoFramingSchema, ShotCameraKeySchema, ShotCameraModeSchema } from '../domain/models/shotCamera';
import { CreativeIntentSourceSchema } from './creative-intent-source';
import { GenesisCompletionChoiceSchema } from './genesis-completion-api';
import { SupplementOrderCommand } from './supplement-order-api';
import { GenesisVisualEditSchema, LocalTrialBudget } from './genesis-visual-api';
import { CharacterAppearanceShape } from './character-appearance-api';
import { GenesisSceneOverridesSchema, GenesisAdaptationUpdateRequestSchema, GenesisSharedBackgroundSchema } from './genesis-script-api';
import { EpisodeCompileMixedSheetSchema } from './episode-compile-sheet';
import { DesktopLocalProjectPathSchema, DesktopScriptInputSchema, FormalFlaRasterSelectionSchema, ProductionScriptSchema, ProductionSlotAliasesSchema, ScriptAudioByOrdinalSchema } from './structured-script-input';
import { z } from 'zod';
import { ArsenalSceneCueSchema, ArsenalShelfActionSchema, LibraryAspectSchema, LibraryFrameRegion } from './fla-library-api';
import { ShotTakeActionSchema } from '../domain/models/shotTake';
import { ProjectResourceImportRecoverySchema, ProjectResourceImportSelectionSchema, ProjectResourceImportReuseChoiceSchema } from './project-resource-import-api';
import { FlaCharacterCreateRequestSchema } from './fla-character-create-api';
import { FlaGraphicInstanceCommitRequestSchema } from './fla-graphic-instance-api';
import { FlaVideoImportRequestSchema, FlaVideoPreviewRequestSchema } from './fla-video-api';
import { FlaLibrarySequenceManifestSchema, LibraryVideoCueSchema } from './fla-library-api';
import { FlaFrameSequenceCommitRequestSchema, FlaFrameSequenceRangeSchema } from './fla-frame-sequence-api';
import { FlaMotionCursorSchema, FlaRenderTargetIdSchema, FlaRenderableTargetDirectoryQuerySchema, FlaSourceMotionRangeSchema, FlaStaticSnapshotCommitRequestSchema, FlaSymbolVisibilitySchema } from './fla-static-snapshot-api';
import { FlaPartPickSchema, FlaPartRefetchRequestSchema } from './fla-part-preview-api';
import { FlaSoundImportRequestSchema } from './fla-sound-api';
import { ImageSequenceImport, ImageSequenceWindow, VideoAudioImport, VideoFramesImport } from './library-image-sequence-api';
import { AssetImportErrorSchema, PsdLayerPathsSchema, ReferenceMediaRangeSchema, SelectedSourceVersionSchema } from './asset-import-api';
import { ProjectNameSchema } from './project-api';
import { CHARACTER_ACTION_SOURCE_MAX_RATE, CHARACTER_ACTION_SOURCE_MIN_RATE, SHOT_MIN_DURATION_MS } from '../domain/constants';
import { BodyPlacementSchema, CharacterArmChainKindSchema, CharacterArmChainSchema, FacePlacementSchema, CharacterBoneSchema, CharacterFaceGraphicSourceSchema, CharacterPartSchema, CharacterPartTransformSchema, CharacterPartVisualSourceSchema, MouthPoseSetSchema } from '../domain/models/character';
import { NameSchema } from '../domain/models/common';
import { CharacterActionBlendEditSchema } from '../domain/models/character-performance-event';
import { AssetKeywordsSchema, AudioAssetUsageSchema, ImageAssetUsageSchema } from '../domain/models/asset';
import { ExportOutputConfigurationSchema } from './export-output-profile';
import { ExportTargetSchema } from './desktop-export-target';
import { ExportPreparationCameraModeSchema } from './export-preparation-types';
import { AnimationBezierSchema, AnimationCurveSchema, AnimationInterpolationSchema, AnimationPropertySchema, TransformAnimationPropertySchema } from '../domain/models/animationKeys';
import { AnimationTargetRefSchema, TargetLocalPivotSchema } from '../domain/models/animationCore';
import { NativeCharacterAmplitudeSchema, PrivateCharacterSourceAmplitudeSchema } from '../domain/models/characterAmplitude';
import { OrdinaryLayerPopShakeSchema, ordinaryPositionCompositionFor, OrdinaryPositionRangeRetimeSchema, ordinaryPositionGroupRetimeFor, OrdinaryTransformAmplitudeSchema, SecondShakeReceiptSchema } from '../domain/models/ordinaryLayerPerformance';
import { ExportPreferencesSchema } from '../domain/models/exportPreferences';
import { AnimationPlaybackSchema, CharacterEndEffectorLockSchema, LayerDepthSchema, CharacterPartInstanceAdjustmentSchema, LayerAttachmentTargetSchema, LayerParentKeyDepthModeSchema } from '../domain/models/layer';
import { FLA_GRAPHIC_STRUCTURE_MAX_DEPTH, FlaStructureMatrixV1Schema } from '../domain/models/flaGraphicStructure';
import { SubtitleRevealMsSchema, SubtitleStyleOverrideSchema } from '../domain/models/subtitle';
import { CharacterBoneMotionMappingRuleSchema, CharacterHeadSchema, CharacterMotionMappingRuleSchema, TalkingAnimationPlaybackSchema,
  TalkingHeadMotionIntensityPercentSchema } from '../domain/models/character';
import { MouthCueStateSchema } from '../domain/models/timeline-event';
import {
  DesktopC02BatchOperationSchema,
  DesktopC02ConfigOperationSchema,
  DesktopC02ControllerOperationSchema,
  DesktopC02SharedSceneOperationSchema,
  DesktopSharedSceneImpactOperationSchema,
  DesktopC02SkinOperationSchema,
  DesktopC02TimelineOperationSchema,
} from './desktop-automation-c02';
import {
  AutoRigApplyOperationSchema,
  AutoRigEditOperationSchema,
  AutoRigInspectOperationSchema,
  AutoRigMeshGenerateOperationSchema,
  AutoRigPrepareOperationSchema,
  UniversalMotionBatchParamsSchema,
  UniversalMotionCaptureParamsSchema,
  UniversalMotionRetargetApplyParamsSchema,
  UniversalMotionRetargetPlanParamsSchema,
} from './desktop-automation-autorig';

export const DESKTOP_AUTOMATION_PROTOCOL = 1 as const;
export const DESKTOP_AUTOMATION_MAX_REQUEST_BYTES = 64 * 1024;
export const DESKTOP_AUTOMATION_TIMEOUT_MS = 20_000;

const TimeMsSchema = z.number().int().nonnegative();
const PresetParametersSchema = z.object({
  startMs: TimeMsSchema.optional(), durationMs: z.number().int().positive().optional(),
  targetX: z.number().finite().optional(), targetY: z.number().finite().optional(), scaleFactor: z.number().finite().optional(),
  amplitudeX: z.number().finite().optional(), amplitudeY: z.number().finite().optional(), frequencyHz: z.number().finite().optional(),
  expressionId: z.uuid().optional(),
}).strict();
const DialogueEditSchema = z.object({ name: z.literal('dialogue.update'), shotId: z.uuid(), dialogueId: z.uuid(),
  text: z.string().trim().min(1).max(8_000) }).strict();
const DialogueAnchorEditSchema = z.strictObject({
  name: z.literal('dialogue.anchor'), shotId: z.uuid(), dialogueId: z.uuid(),
  edit: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('bind'), eventId: z.uuid(), edge: z.enum(['start', 'end']), offsetMs: z.number().int().safe().optional() }),
    z.strictObject({ kind: z.literal('adjust'), anchorId: z.uuid(), edge: z.enum(['start', 'end']), offsetMs: z.number().int().safe().optional() }),
    z.strictObject({ kind: z.literal('remove'), anchorId: z.uuid() }),
  ]),
});
const DialogueTimingEditSchema = z.strictObject({
  name: z.literal('dialogue.timing'), shotId: z.uuid(), dialogueId: z.uuid(), startMs: TimeMsSchema, endMs: TimeMsSchema,
});
const PresetEditSchema = z.object({ name: z.literal('preset.apply'), shotId: z.uuid(), layerId: z.uuid(),
  presetId: z.enum(['enter-left', 'enter-right', 'move-to', 'scale-emphasis', 'shake', 'expression-switch', 'fade-in', 'fade-out']),
  parameters: PresetParametersSchema.optional(),
}).strict();
const RecipeShape = { shotId: z.uuid(), layerId: z.uuid(), recipeId: z.uuid(), startMs: TimeMsSchema,
  bindings: z.record(z.uuid(), z.uuid().nullable()) };
const RecipeEditSchema = z.object({ name: z.literal('recipe.apply'), ...RecipeShape }).strict();
const UndoSchema = z.object({ name: z.literal('undo') }).strict();
const EditSchema = z.discriminatedUnion('name', [DialogueEditSchema, DialogueAnchorEditSchema, DialogueTimingEditSchema, PresetEditSchema, RecipeEditSchema]);
const LocalNameSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/u);
const ShotTitleSchema = z.string().trim().min(1).max(200);
const ShotCreateSchema = z.strictObject({ name: z.literal('shot.create'), title: ShotTitleSchema,
  durationMs: TimeMsSchema.min(SHOT_MIN_DURATION_MS) });
const ShotRenameSchema = z.strictObject({ name: z.literal('shot.rename'), title: ShotTitleSchema, shotId: z.uuid() });
const ScriptCommandShape = {
  adaptation: MuseAdaptationSchema.optional(),
  script: DesktopScriptInputSchema,
  includeBindings: z.boolean().optional(),
  direction: ScriptDirectionSchema.optional(),
  previewCandidate: z.boolean().optional(),
  directorPreview: z.strictObject({ variant: z.enum(['primary', 'alternate']).default('primary'),
    choose: z.boolean().optional(), shotId: z.uuid().optional(), sampleTimesMs: z.array(TimeMsSchema).max(12).optional() }).optional(),
  expectedRevision: TimeMsSchema.optional(),
  extendShotForPerformance: z.boolean().optional(),
  speechPace: z.number().min(0.5).max(2).optional(),
  dialogueDurationByOrdinal: z.record(z.string().regex(/^[1-9]\d*$/u), TimeMsSchema.min(1)).optional(),
  excludedDirectiveIds: z.array(z.string().min(1).max(128)).max(128).optional(),
  audioByOrdinal: ScriptAudioByOrdinalSchema.optional(),
  defaultDurationMs: z.number().int().positive().optional(),
  scene: GenesisSceneOverridesSchema.optional(),
  update: GenesisAdaptationUpdateRequestSchema.optional(),
  sharedBackground: GenesisSharedBackgroundSchema.optional(),
};
const GraphicNodePathSchema = z.array(z.string().trim().min(1).max(1_000)).min(1).max(FLA_GRAPHIC_STRUCTURE_MAX_DEPTH);
const GraphicNodeTargetShape = { frameOrdinal: TimeMsSchema, nodePath: GraphicNodePathSchema };
const GraphicShapeRegion = { regionRef: z.string().trim().min(1).max(128), internalTimeMs: TimeMsSchema.optional() };
const GraphicShapeTweenId = z.string().trim().min(1).max(128);
const GraphicShapeScope = z.enum(['instance', 'definition']);
const GraphicShapeTweenEditSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('fill'), scope: GraphicShapeScope, ...GraphicShapeRegion,
    color: z.string().regex(/^#[0-9a-f]{6}$/iu), opacity: z.number().min(0).max(1).optional() }),
  z.strictObject({ kind: z.literal('opacity'), scope: GraphicShapeScope, ...GraphicShapeRegion, opacity: z.number().min(0).max(1) }),
  z.strictObject({ kind: z.literal('stroke-width'), scope: GraphicShapeScope, ...GraphicShapeRegion, lineWidth: z.number().positive().max(10_000) }),
  z.strictObject({ kind: z.literal('vertex'), scope: GraphicShapeScope, ...GraphicShapeRegion,
    target: z.strictObject({ contourIndex: TimeMsSchema.max(511), commandIndex: TimeMsSchema.max(19_999),
      pointKind: z.enum(['anchor', 'q-control', 'c1', 'c2']) }), x: z.number().finite(), y: z.number().finite() }),
  z.strictObject({ kind: z.literal('tween.create'), scope: z.literal('definition'), regionRef: GraphicShapeRegion.regionRef,
    startTimeMs: TimeMsSchema, durationMs: TimeMsSchema.positive(), easing: FlaShapeTweenEasingSchema.optional() }),
  z.strictObject({ kind: z.literal('tween.update'), scope: z.literal('definition'), tweenId: GraphicShapeTweenId,
    startTimeMs: TimeMsSchema.optional(), endTimeMs: TimeMsSchema.optional(), easing: FlaShapeTweenEasingSchema.optional(), trajectory: FlaShapeTweenTrajectorySchema.nullable().optional() })
    .refine(edit => edit.startTimeMs !== undefined || edit.endTimeMs !== undefined || edit.easing !== undefined || edit.trajectory !== undefined, 'Provide a tween timing, easing or trajectory change.'),
  z.strictObject({ kind: z.literal('tween.remove'), scope: z.literal('definition'), tweenId: GraphicShapeTweenId }),
  z.strictObject({ kind: z.literal('tween.hint.add'), scope: z.literal('definition'), tweenId: GraphicShapeTweenId,
    from: FlaShapeTweenHintLocationSchema, to: FlaShapeTweenHintLocationSchema }),
  z.strictObject({ kind: z.literal('tween.hint.move'), scope: z.literal('definition'), tweenId: GraphicShapeTweenId,
    hintId: GraphicShapeTweenId, from: FlaShapeTweenHintLocationSchema.optional(), to: FlaShapeTweenHintLocationSchema.optional() })
    .refine(value => value.from !== undefined || value.to !== undefined, 'Choose an endpoint to move.'),
  z.strictObject({ kind: z.literal('tween.hint.remove'), scope: z.literal('definition'), tweenId: GraphicShapeTweenId, hintId: GraphicShapeTweenId }),
]);
const GraphicNodeSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('media-asset'), assetId: z.uuid() }),
  z.strictObject({ kind: z.literal('graphic-node'), animationId: z.uuid(), ...GraphicNodeTargetShape }),
]);
const GraphicDefinitionEditSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('duplicate'), title: NameSchema.optional() }),
  z.strictObject({ kind: z.literal('node.add'), frameOrdinal: TimeMsSchema, layerIndex: TimeMsSchema.optional(),
    source: GraphicNodeSourceSchema, afterNodePath: GraphicNodePathSchema.optional() }),
  z.strictObject({ kind: z.literal('node.replace'), ...GraphicNodeTargetShape, source: GraphicNodeSourceSchema }),
  z.strictObject({ kind: z.literal('node.move'), ...GraphicNodeTargetShape, direction: z.union([z.literal(1), z.literal(-1)]) }),
  z.strictObject({ kind: z.literal('node.remove'), ...GraphicNodeTargetShape }),
  z.strictObject({ kind: z.literal('frame.blank'), frameOrdinal: TimeMsSchema }),
  z.strictObject({ kind: z.literal('frame.copy'), frameOrdinal: TimeMsSchema }),
  z.strictObject({ kind: z.literal('frame.extend'), count: z.number().int().positive() }),
  z.strictObject({ kind: z.literal('frame.insert-hold'), frameOrdinal: TimeMsSchema, count: z.number().int().positive() }),
]);
const QueryPage = {
  offset: TimeMsSchema.max(1_000_000).optional(),
  limit: z.number().int().min(1).max(100).optional(),
  search: z.string().trim().min(1).max(200).optional(),
};
const QueryWindow = { fromMs: TimeMsSchema.optional(), toMs: TimeMsSchema.optional() };
const ContextPage = z.strictObject({ ...QueryPage, limit: z.number().int().min(1).max(20).optional() });
const ProductionContextSections = z.strictObject({
  shots: ContextPage.optional(),
  characters: ContextPage.optional(),
  assets: ContextPage.extend({ assetKind: z.enum(['image', 'audio', 'video']).optional() }).optional(),
  assetReferences: ContextPage.extend({
    assetIds: z.array(z.uuid()).min(1).max(12).refine(ids => new Set(ids).size === ids.length, 'Use unique asset IDs.'),
    impactShotIds: z.array(z.uuid()).min(1).max(12)
      .refine(ids => new Set(ids).size === ids.length, 'Use unique shot IDs.').optional(),
  }).optional(),
  layers: ContextPage.extend({ shotId: z.uuid() }).optional(),
  dialogues: ContextPage.extend({ shotId: z.uuid(), ...QueryWindow }).optional(),
  events: ContextPage.extend({ shotId: z.uuid(), layerId: z.uuid().optional(), ...QueryWindow }).optional(),
  shotPages: z.array(z.discriminatedUnion('kind', [
    ContextPage.extend({ kind: z.literal('layers'), shotId: z.uuid() }),
    ContextPage.extend({ kind: z.literal('dialogues'), shotId: z.uuid(), ...QueryWindow }),
    ContextPage.extend({ kind: z.literal('audio-clips'), shotId: z.uuid(), ...QueryWindow }),
    ContextPage.extend({ kind: z.literal('timeline-events'), shotId: z.uuid(), layerId: z.uuid().optional(), ...QueryWindow }),
  ])).min(1).max(12).refine(pages => new Set(pages.map(page => page.kind + ':' + page.shotId)).size === pages.length,
    'Use one exact page per Shot and section.').optional(),
});
const ArrayPoint = z.strictObject({ x: z.number(), y: z.number() });
const QueryTargetSchema = z.discriminatedUnion('kind', [
  MuseAdaptationReportQuerySchema, MuseSourceSelectionQuerySchema,
  z.strictObject({ kind: z.literal('production-check'), shotId: z.uuid().optional(), ...QueryPage,
    severity: z.enum(['error', 'review', 'pending']).optional(),
    expectedVisible: z.strictObject({ timeMs: TimeMsSchema, layerIds: z.array(z.uuid()).min(1).max(24) }).optional(),
    exportSupport: z.strictObject({ kind: z.enum(['video', 'images']),
      cameraMode: ExportPreparationCameraModeSchema.optional() }).optional(),
  }).refine(target => !target.expectedVisible || target.shotId !== undefined, 'Expected visibility requires an explicit Shot.'),
  z.strictObject({ kind: z.literal('production-repair'), repair: z.literal('fit-dialogue-to-bound-voice'),
    shotId: z.uuid(), dialogueId: z.uuid() }),
  z.strictObject({ kind: z.literal('production-impact'), operation: DesktopSharedSceneImpactOperationSchema,
    offset: TimeMsSchema.max(100_000).optional(), limit: z.number().int().min(1).max(50).optional(),
    frameBudget: z.number().int().min(0).max(24).optional() }),
  z.strictObject({ kind: z.literal('production-context'), sections: ProductionContextSections.optional(),
    incremental: z.strictObject({ since: z.uuid().optional() }).optional() }),
  z.strictObject({ kind: z.literal('production-needs'), script: DesktopScriptInputSchema,
    scene: GenesisSceneOverridesSchema.optional(), includeDialogueAudio: z.boolean().optional(),
    audioByOrdinal: ScriptAudioByOrdinalSchema.optional(), includeCastingCandidates: z.boolean().optional(), declaredMaterialNeeds: ProductionMaterialNeedsSchema.optional(),
    shootOrder: z.array(z.number().int().min(1).max(4000)).min(1).max(4000)
      .refine(rows => new Set(rows).size === rows.length, 'Shoot order must not contain duplicates.').optional(), ...QueryPage }),
  z.strictObject({ kind: z.literal('project') }),
  z.strictObject({ kind: z.enum(['shot-templates', 'animation-segments']), ...QueryPage }),
  z.strictObject({ kind: z.literal('action-recipes'), ...QueryPage,
    target: z.strictObject({ shotId: z.uuid(), layerId: z.uuid() }).optional() }),
  z.strictObject({ kind: z.literal('action-recipe'), recipeId: z.uuid(),
    target: z.strictObject({ shotId: z.uuid(), layerId: z.uuid() }).optional() }),
  z.strictObject({ kind: z.literal('settings') }),
  z.strictObject({ kind: z.enum(['shots', 'characters']), ...QueryPage }),
  z.strictObject({ kind: z.literal('assets'), ...QueryPage, assetKind: z.enum(['image', 'audio', 'video']).optional(),
    usage: z.union([ImageAssetUsageSchema, AudioAssetUsageSchema]).optional() }),
  z.strictObject({ kind: z.literal('shot'), shotId: z.uuid() }),
  z.strictObject({ kind: z.literal('arsenal-handoff'), shotId: z.uuid(), timeMs: TimeMsSchema.optional(), ...QueryPage }),
  z.strictObject({ kind: z.literal('manual-camera-group'), shotId: z.uuid(), keyTimes: z.array(TimeMsSchema).min(1).max(128),
    sequenceId: z.uuid().optional(), occurrenceId: z.uuid().optional() })
    .refine(target => !!target.sequenceId === !!target.occurrenceId),
  z.strictObject({ kind: z.literal('review-marks'), shotId: z.uuid(), layerId: z.uuid().optional(), ...QueryPage, ...QueryWindow }),
  z.strictObject({ kind: z.literal('layers'), shotId: z.uuid(), ...QueryPage,
    layerIds: z.array(z.uuid()).min(1).max(128).optional(), timeMs: TimeMsSchema.optional(),
    takeId: z.uuid().nullable().optional(), sequenceId: z.uuid().optional(), occurrenceId: z.uuid().optional(),
  }).refine(target => (target.sequenceId === undefined) === (target.occurrenceId === undefined) &&
    (target.occurrenceId === undefined || target.timeMs !== undefined && target.takeId !== undefined)),
  z.strictObject({ kind: z.literal('asset'), assetId: z.uuid() }),
  z.strictObject({ kind: z.literal('asset-references'), assetId: z.uuid(), ...QueryPage }),
  z.strictObject({ kind: z.literal('graphics'), ...QueryPage }),
  z.strictObject({ kind: z.literal('graphic-shape-state'), shotId: z.uuid(), layerId: z.uuid(), animationId: z.uuid(),
    ...GraphicNodeTargetShape, scope: GraphicShapeScope, fromSource: z.boolean().optional(), tweenId: GraphicShapeTweenId.optional(), sampleTimeMs: TimeMsSchema.optional(), ...QueryPage }),
  z.strictObject({ kind: z.literal('graphic-node-state'), shotId: z.uuid(), layerId: z.uuid(), animationId: z.uuid(),
    ...GraphicNodeTargetShape, keyOffset: TimeMsSchema.optional(), keyLimit: z.number().int().min(1).max(100).optional() }),
  z.strictObject({ kind: z.literal('graphic-nodes'), animationId: z.uuid(), frameOrdinal: TimeMsSchema,
    parentPath: GraphicNodePathSchema.optional(), ...QueryPage }),
  z.strictObject({ kind: z.literal('character'), characterId: z.uuid(),
    section: z.enum(['expressions', 'parts', 'assembly', 'bones', 'actions', 'mouth', 'body-poses', 'arm-chains', 'vector-skins', 'bitmap-skins', 'voices']).optional(), ...QueryPage }),
  z.strictObject({ kind: z.literal('universal-motions'), ...QueryPage }),
  z.strictObject({ kind: z.literal('gait-rhythms'), steps: z.number().int().min(1).max(MAX_GAIT_STEPS), ...QueryPage }),
  z.strictObject({ kind: z.literal('bitmap-skin-status'), shotId: z.uuid(), layerId: z.uuid(), timeMs: TimeMsSchema }),
  z.strictObject({ kind: z.literal('character-swap'), shotId: z.uuid(), layerId: z.uuid(), targetCharacterId: z.uuid(),
    targetOverrides: CharacterReplacementMappingOverridesSchema.optional() }),
  z.strictObject({ kind: z.literal('character-references'), characterId: z.uuid(), ...QueryPage }),
  z.strictObject({ kind: z.literal('dialogues'), shotId: z.uuid(), ...QueryPage, ...QueryWindow }),
  z.strictObject({ kind: z.literal('audio-clips'), shotId: z.uuid(), ...QueryPage, ...QueryWindow }),
  z.strictObject({ kind: z.literal('dialogue-anchors'), shotId: z.uuid(), dialogueId: z.uuid().optional(), ...QueryPage, ...QueryWindow }),
  z.strictObject({ kind: z.literal('action-source'), shotId: z.uuid(), layerId: z.uuid(), eventId: z.uuid() }),
  z.strictObject({ kind: z.literal('part-motion'), shotId: z.uuid(), layerId: z.uuid(), partId: z.uuid(), timeMs: TimeMsSchema }),
  z.strictObject({ kind: z.literal('face-motion'), shotId: z.uuid(), layerId: z.uuid(), timeMs: TimeMsSchema }),
  z.strictObject({ kind: z.literal('bone-motion'), shotId: z.uuid(), layerId: z.uuid(), boneId: z.uuid(), timeMs: TimeMsSchema }),
  z.strictObject({ kind: z.literal('vector-skin-anchors'), characterId: z.uuid(), skinId: z.uuid(), ...QueryPage }),
  z.strictObject({ kind: z.literal('vector-skin-status'), shotId: z.uuid(), layerId: z.uuid(), timeMs: TimeMsSchema, ...QueryPage }),
  z.strictObject({ kind: z.literal('subtitle-styles'), ...QueryPage }),
  z.strictObject({ kind: z.literal('timeline-events'), shotId: z.uuid(), layerId: z.uuid().optional(), ...QueryPage, ...QueryWindow }),
  z.strictObject({ kind: z.literal('instance-capabilities'), shotId: z.uuid(), timeMs: TimeMsSchema,
    subject: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('layer'), layerId: z.uuid() }),
      z.strictObject({ kind: z.literal('camera') }),
      z.strictObject({ kind: z.literal('audio'), clipId: z.uuid() }),
      z.strictObject({ kind: z.literal('selection'), layerIds: z.array(z.uuid()).min(1).max(16) }),
    ]) }),
  z.strictObject({ kind: z.literal('actor-performance'), shotId: z.uuid(), layerId: z.uuid(), timeMs: TimeMsSchema,
    localPoint: ArrayPoint.optional(),
    calibration: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('basis') }),
      z.strictObject({ kind: z.literal('knee'), side: z.enum(['L', 'R']) }),
      z.strictObject({ kind: z.literal('raise-hand'), side: z.enum(['L', 'R']) }),
      z.strictObject({ kind: z.literal('walk') }),
    ]).optional(),
    grip: z.strictObject({ propLayerId: z.uuid(), handBoneId: z.uuid(), markId: z.uuid().optional() }).optional() }),
  z.strictObject({ kind: z.literal('layer-visual'), shotId: z.uuid(), layerId: z.uuid(), timeMs: TimeMsSchema.optional() }),
  z.strictObject({ kind: z.literal('character-locks'), shotId: z.uuid(), layerId: z.uuid(), timeMs: TimeMsSchema }),
  z.strictObject({ kind: z.literal('parent-keys'), shotId: z.uuid(), layerId: z.uuid(), ...QueryPage }),
  z.strictObject({ kind: z.literal('layer-tracks'), shotId: z.uuid(), layerId: z.uuid(), ...QueryPage }),
  z.strictObject({ kind: z.literal('track-keys'), shotId: z.uuid(), layerId: z.uuid(),
    trackTarget: AnimationTargetRefSchema, property: AnimationPropertySchema, ...QueryPage, ...QueryWindow }),
  z.strictObject({ kind: z.literal('object'), shotId: z.uuid(), layerId: z.uuid(), timeMs: TimeMsSchema.optional(),
    sequenceId: z.uuid().optional(), occurrenceId: z.uuid().optional(), throughCamera: z.boolean().optional() }),
  z.strictObject({ kind: z.literal('stage-pick'), shotId: z.uuid(), timeMs: TimeMsSchema,
    point: z.strictObject({ x: z.number().finite(), y: z.number().finite() }),
    throughCamera: z.boolean().optional(), sequenceId: z.uuid().optional(), occurrenceId: z.uuid().optional(),
    includeBackground: z.boolean().optional() }),
]);

const SessionSchema = z.object({ sessionId: z.uuid(), projectId: z.uuid(), instanceId: z.number().int().nonnegative() }).strict();
const Scene = { session: SessionSchema };
const CharacterFaceSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('image'), assetId: z.uuid() }), CharacterFaceGraphicSourceSchema,
]);
const CompatEditScene = { ...Scene, expectedRevision: TimeMsSchema.optional() };
const ProjectPathSchema = DesktopLocalProjectPathSchema;
const EditableSvgInput = z.union([z.string().min(1).max(1_000_000), z.strictObject({
  root: ProjectPathSchema, relativePath: z.string().min(1).max(32_767), expectedSource: z.string().min(1).max(256),
})]);
const LifecycleGuard = {
  sessionId: z.uuid(),
  expected: z.strictObject({ projectId: z.uuid(), instanceId: TimeMsSchema, revision: TimeMsSchema }).nullable(),
  onDirty: z.enum(['cancel', 'save', 'discard']).optional(),
};
const ResourceSelection = {
  ...Scene, expectedRevision: TimeMsSchema, sourceToken: z.uuid(),
  resources: z.array(ProjectResourceImportSelectionSchema).min(1).max(100),
  reuseIdenticalAssets: z.boolean().optional(),
  reuseDefinitions: z.array(ProjectResourceImportReuseChoiceSchema).max(100).optional(),
};
const GuardedScene = { ...Scene, expectedRevision: TimeMsSchema, shotId: z.uuid() };
const GraphicPaletteSelection = { ...GuardedScene, layerId: z.uuid(), animationId: z.uuid(),
  workshop: GraphicWorkshopRequestSchema.optional(),
  batch: WorkshopBatchInputSchema.optional(),
  recipeName: GraphicPaletteRecipeSchema.shape.recipeName, layerNames: GraphicPaletteRecipeSchema.shape.layerNames,
  visibility: GraphicPaletteRecipeSchema.shape.visibility,
  colors: GraphicPaletteRecipeSchema.shape.colors.optional(), recipeSteps: GraphicPaletteChainSchema.optional() };
const paletteSelectionExclusive = (step: { workshop?: unknown; batch?: unknown; recipeSteps?: unknown; colors?: unknown[]; layerNames?: unknown; visibility?: unknown[]; recipeName?: unknown }) => {
  const selections = [step.recipeSteps, step.workshop, step.batch].filter(Boolean).length;
  return !selections || (selections === 1 && !step.colors?.length && !step.layerNames && !step.visibility?.length && !step.recipeName);
};
const ReviewReworkShape = { ...GuardedScene, markId: z.uuid(), repairNoteId: z.uuid().optional(),
  textOverride: z.string().trim().max(500).optional(), deltaFrames: z.int().min(-240).max(240).optional(),
  cueId: z.uuid().optional(), audioPolicy: EffectRetimeAudioPolicySchema.optional(),
  standaloneAudioMove: z.strictObject({ clipId: z.uuid(), startMs: TimeMsSchema }).optional(),
  sequenceId: z.uuid().optional(), occurrenceId: z.uuid().optional() };
const EditorialCueRetimeShape = { ...Scene, expectedRevision: TimeMsSchema, sequenceId: z.uuid(), occurrenceId: z.uuid(),
  cueId: z.uuid(), deltaFrames: z.int().min(-240).max(240), audioPolicy: EffectRetimeAudioPolicySchema.optional() };
const MotionMapShape = { ...GuardedScene, layerId: z.uuid(), startMs: TimeMsSchema,
  overlapPolicy: z.enum(['prefer-existing', 'prefer-new', 'mix']).optional(),
  sourceCharacterId: z.uuid(), sourceActionId: z.uuid(),
  sourceOccurrence: z.strictObject({ shotId: z.uuid(), layerId: z.uuid(), eventId: z.uuid() }).optional(),
  sourceRange: z.strictObject({ startMs: TimeMsSchema, endMs: TimeMsSchema }).optional(),
  placementScope: z.discriminatedUnion('kind',[z.strictObject({kind:z.literal('source-shot')}),
    z.strictObject({kind:z.literal('occurrence'),sequenceId:z.uuid(),occurrenceId:z.uuid()})]).optional(),
  rules: z.array(CharacterMotionMappingRuleSchema).optional(),
  boneRules: z.array(CharacterBoneMotionMappingRuleSchema).optional() };
const MotionTemplateShape = { ...GuardedScene, layerId: z.uuid(), edit: z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.enum(['teleport', 'shake', 'sway', 'nod', 'head-shake', 'look-up', 'look-down', 'smooth-head-shake']),
    templateName: NameSchema, startMs: TimeMsSchema, endMs: TimeMsSchema, cycles: z.int(), amplitude: z.number(),
    deltaY: z.number().optional(), headPartId: z.uuid().optional() }),
  z.strictObject({ kind: z.literal('expression'), expressionId: z.uuid(), timeMs: TimeMsSchema, fadeFrames: TimeMsSchema.max(24) }),
]) };
const DialogueScheduleShape = { ...GuardedScene, startMs: TimeMsSchema, gapMs: TimeMsSchema.optional(),
  speechPace: z.number().positive().optional(), overlap: z.boolean().optional(),
  recordingFit: z.literal('existing-gaps').optional(),
  rows: z.array(z.strictObject({
    ordinal: z.int().positive(), text: z.string().trim().min(1), speakerName: NameSchema,
    speakerType: z.enum(['character', 'narrator']), characterId: z.uuid().optional(),
    speakerLayerId: z.uuid().nullable().optional(), existingDialogueId: z.uuid().optional(),
    manualAudioAssetId: z.uuid().nullable().optional(), durationMs: TimeMsSchema.min(1).optional(),
    sourceStartMs: TimeMsSchema.optional(), sourceEndMs: TimeMsSchema.optional(),
    episodeRange: z.strictObject({ startMs: TimeMsSchema, endMs: TimeMsSchema }).optional(),
    presentation: z.strictObject({ autoSpeechDisabled: z.boolean().optional(), voiceVolume: z.number().min(0).max(2).optional(),
      subtitlePosition: z.enum(['top', 'center', 'bottom']).optional() }).optional(),
  })).min(1).max(100) };
const ArrayPlacement = { count: z.int().positive(), orientation: z.enum(['keep', 'align']) };
const TileOptions = { startTimeMs: TimeMsSchema.optional(), hideTemplate: z.boolean().optional() };
const LayerCopyShape = { ...GuardedScene, layerId: z.uuid(), operation: z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('face-follow'), targets: z.array(z.strictObject({
    shotId: z.uuid(), bodyLayerId: z.uuid(), faceLayerId: z.uuid().optional(),
  })).min(1).optional(), previewShotId: z.uuid().optional() }),
  z.strictObject({ kind: z.literal('duplicate'), destinationShotId: z.uuid().optional(), timeMs: TimeMsSchema.optional() }),
  z.strictObject({ kind: z.literal('grid'), rows: z.int().positive(), cols: z.int().positive(),
    spacingX: z.number(), spacingY: z.number(), origin: ArrayPoint.optional() }),
  z.strictObject({ kind: z.literal('radial'), ...ArrayPlacement, center: ArrayPoint, radius: z.number(), startAngleDeg: z.number() }),
  z.strictObject({ kind: z.literal('path'), ...ArrayPlacement,
    curve: z.strictObject({ p0: ArrayPoint, p1: ArrayPoint, p2: ArrayPoint, p3: ArrayPoint }) }),
  z.strictObject({ kind: z.literal('tiles'), input: z.discriminatedUnion('mode', [
    z.strictObject({ mode: z.literal('static'), ...TileOptions }),
    z.strictObject({ mode: z.literal('loop'), ...TileOptions, direction: z.enum(['left', 'right', 'up', 'down']), periodFrames: z.int().positive() }),
  ]) }),
]) };
const DialogueVoiceSourceSchema = z.strictObject({
  assetId: z.uuid(), sourceStartMs: TimeMsSchema.optional(), sourceEndMs: TimeMsSchema.optional(),
});
const GuardedDialogueEditSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('speaker'), speaker: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('narrator') }),
    z.strictObject({ kind: z.literal('character'), characterId: z.uuid(), layerId: z.uuid().optional() }),
  ]) }),
  z.strictObject({ kind: z.literal('arrange'), startMs: TimeMsSchema.optional() }),
  z.strictObject({ kind: z.literal('speech.arrangement'), arrangement: SpeechArrangementSchema.nullable() }),
  z.strictObject({ kind: z.literal('voice.profile'), voiceProfileId: z.uuid().nullable().optional(), voiceContext: z.enum(['speech', 'thought']).optional() })
    .refine(edit => edit.voiceProfileId !== undefined || edit.voiceContext !== undefined, 'Choose a voice profile or context.'),
  z.strictObject({ kind: z.literal('voice.prepare'), source: DialogueVoiceSourceSchema.nullable() }),
  z.strictObject({ kind: z.literal('voice.bind'), source: DialogueVoiceSourceSchema }),
  z.strictObject({ kind: z.literal('voice.edit'), startMs: TimeMsSchema, sourceStartMs: TimeMsSchema, sourceEndMs: TimeMsSchema }),
  z.strictObject({ kind: z.literal('voice.splice'), selection: DialogueVoiceSpliceInputSchema.omit({ shotId: true, dialogueId: true }),
    mode: z.enum(['fixed', 'ripple']) }),
  z.strictObject({ kind: z.literal('voice.splice.restore') }),
  z.strictObject({ kind: z.literal('voice.fit') }),
  z.strictObject({ kind: z.literal('voice.unbind') }),
  z.strictObject({ kind: z.literal('subtitle'), hidden: z.boolean().optional(),
    style: z.union([z.uuid(), z.literal('inherit')]).optional(), localStyle: SubtitleStyleOverrideSchema.nullable().optional(),
    anchorY: z.number().min(0).max(1).nullable().optional(), revealMs: SubtitleRevealMsSchema.nullable().optional(),
    window: z.strictObject({ startMs: TimeMsSchema, endMs: TimeMsSchema }).nullable().optional() }),
  z.strictObject({ kind: z.literal('remove') }),
]);

const LayerPlacementSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('image'), assetId: z.uuid(), asBackground: z.boolean().optional() }),
  z.strictObject({ kind: z.literal('character'), characterId: z.uuid(), expressionId: z.uuid().optional() }),
  z.strictObject({ kind: z.literal('animation'), animationId: z.uuid(), startTimeMs: TimeMsSchema }),
  z.strictObject({ kind: z.literal('control') }),
]);
const IntentTime = { name: z.string().trim().min(1).max(200), startMs: TimeMsSchema, endMs: TimeMsSchema };
const IntentCreateSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...IntentTime, kind: z.enum(['bgm', 'sfx']) }),
  z.strictObject({ ...IntentTime, kind: z.literal('action'), layerId: z.uuid() }),
]);
const IntentEditSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('create'), intent: IntentCreateSchema }),
  z.strictObject({ kind: z.literal('update'), intentId: z.uuid(), ...IntentTime }),
  z.strictObject({ kind: z.literal('duplicate'), intentId: z.uuid() }),
  z.strictObject({ kind: z.literal('remove'), intentId: z.uuid() }),
]);
const IntentBindingShape = {
  shotId: z.uuid(), intentId: z.uuid(),
  source: CreativeIntentSourceSchema,
};

const StoryboardQa = z.strictObject({
    verifyOriginal: z.literal(true).optional(),
    faceProbe: z.strictObject({ allowVerifiedRestore: z.literal(true).optional(), expressionEventId: z.uuid(), originalSha256: z.hash('sha256'),
      protectedRanges: z.array(z.strictObject({ startFrame: z.int().nonnegative(), endFrame: z.int().nonnegative() })
        .refine(row => row.startFrame <= row.endFrame)).max(24).optional() }).optional(),
    reviewedKeys: z.array(z.string().regex(/^[a-f0-9]{64}$/u)).max(MAX_OBSERVATION_SAMPLES).optional(),
    exceptions: z.array(z.strictObject({
      id: z.uuid(), shotId: z.uuid(), issueCode: z.string().min(1).max(64), directorApproved: z.literal(true),
      reason: z.string().trim().min(1).max(256), inputFingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
      scope: z.enum(['shot', 'character', 'series']).optional(), characterId: z.uuid().optional(), seriesId: z.uuid().optional(),
    }).refine(value => value.scope === 'character' ? !!value.characterId && !value.seriesId :
      value.scope === 'series' ? !!value.seriesId && !value.characterId : !value.characterId && !value.seriesId)).max(24).optional(),
    review: z.strictObject({ key: z.string().regex(/^[a-f0-9]{64}$/u), verdict: z.enum(['pass', 'suspect', 'fail']),
      notes: z.string().trim().max(256).optional() }).optional(),
  });
export const DesktopFrameObservationCommandSchema = z.strictObject({
  name: z.literal('observe.frames'), ...GuardedScene, jobId: z.uuid(), samples: z.union([ObservationSamplesSchema, ObservationSilhouetteWindowSchema, ObservationSequenceSchema]),
  qa: StoryboardQa.optional(),
  storyboard: z.array(z.strictObject({ shotId: z.uuid(), frameIndex: TimeMsSchema.optional(),
    qa: StoryboardQa.optional() })).min(1).max(11).optional(),
  output: ObservationOutputSchema.optional(),
  region: ExportObservationRegionSchema.optional(), compareToJobId: z.uuid().optional(),
  delivery: z.enum(['png', 'geometry']).optional(), reachProbe: ObservationReachProbeSchema.optional(),
  silhouetteProbe: ObservationSilhouetteProbeSchema.optional(),
  cameraMode: z.enum(['static', 'speaker-focus']).optional(),
  layerIds: z.array(z.uuid()).min(1).max(24).optional(),
}).refine(command => !command.storyboard || (
  !command.layerIds && !command.silhouetteProbe && !command.compareToJobId && !command.reachProbe && !command.delivery &&
  (command.samples.kind === 'frames' && command.samples.frameIndexes.length === 1 || command.samples.kind === 'milestones') &&
  new Set([command.shotId, ...command.storyboard.map(row => row.shotId)]).size === command.storyboard.length + 1),
'Storyboard expects distinct shots, one exact frame or one ranked event per shot.')
  .refine(command => !command.reachProbe || command.delivery === 'geometry', 'Reach measurements require geometry delivery.')
  .refine(command => command.samples.kind !== 'sequence' || command.samples.count <= MAX_OBSERVATION_SAMPLES ||
    !(command.delivery === 'geometry' || command.silhouetteProbe || command.compareToJobId),
  'Long sequences require ordinary PNG delivery.')
  .refine(command => command.samples.kind !== 'reach-window' || !!command.reachProbe && command.delivery === 'geometry', 'Reach window requires a native geometry reach probe.')
  .refine(command => command.samples.kind !== 'silhouette-window' || !!command.silhouetteProbe, 'Silhouette window requires a native silhouette probe.')
  .refine(command => !command.silhouetteProbe || !(command.output || command.region || command.compareToJobId ||
    command.reachProbe || command.cameraMode || command.layerIds || command.delivery), 'Silhouette measurement uses the native transparent output grid.');
export type DesktopFrameObservationCommand = z.infer<typeof DesktopFrameObservationCommandSchema>;
export const DesktopRehearsalFrameReadCommandSchema = z.strictObject({ name: z.literal('rehearsal.frame.read'), ...GuardedScene, jobId: z.uuid(),
  candidateId: z.uuid(), frameIndex: TimeMsSchema, byteOffset: TimeMsSchema.optional(),
  byteLimit: z.int().min(1).max(MAX_OBSERVATION_FRAME_CHUNK_BYTES).optional() });
export type DesktopRehearsalFrameReadCommand = z.infer<typeof DesktopRehearsalFrameReadCommandSchema>;
export const DesktopRehearsalFrameSummaryCommandSchema = z.strictObject({
  name: z.literal('rehearsal.frame.summary'), ...GuardedScene, jobId: z.uuid(), receiptMode: ReceiptModeSchema.optional(),
  budget: z.discriminatedUnion('level', [
    z.strictObject({ level: z.enum(['minimal', 'economy', 'balanced', 'detailed']) }),
    z.strictObject({ level: z.literal('custom'), maxImages: z.int().min(1).max(48) }),
  ]).optional(),
  focusFrames: z.array(TimeMsSchema).min(1).max(8).refine(frames => new Set(frames).size === frames.length).optional(),
});
export type DesktopRehearsalFrameSummaryCommand = z.infer<typeof DesktopRehearsalFrameSummaryCommandSchema>;


const AssetMetadataFields = { name: NameSchema.optional(), keywords: AssetKeywordsSchema.optional() };
const AssetReplacementShape = { ...Scene, expectedRevision: TimeMsSchema, ...AssetReplacementInputFields };
const AssetAuthorEditSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('image'), assetId: z.uuid(), changes: z.strictObject({
    ...AssetMetadataFields, usage: ImageAssetUsageSchema.optional(),
  }) }),
  z.strictObject({ kind: z.literal('audio'), assetId: z.uuid(), changes: z.strictObject({
    ...AssetMetadataFields, usage: AudioAssetUsageSchema.optional(),
  }) }),
  z.strictObject({ kind: z.literal('animation'), animationId: z.uuid(), changes: z.strictObject({
    ...AssetMetadataFields, usage: ImageAssetUsageSchema.optional(),
  }) }),
]).refine(({ changes }) => Object.values(changes).some(value => value !== undefined),
  'Provide a name, usage, or keywords.');
const CameraMotionPresetSchema = z.strictObject({
  preset: z.enum(['push-in', 'pull-out', 'pan-horizontal', 'pan-vertical', 'a-to-b', 'return-to-full-stage']),
  startTimeMs: TimeMsSchema,
  durationMs: TimeMsSchema.positive(),
  amplitude: z.number().finite().optional(),
  targetZoom: z.number().finite().positive().optional(),
  easing: AnimationInterpolationSchema.optional(),
  curveToNext: AnimationCurveSchema.optional(),
  startPose: ManualCameraPoseSchema.partial().optional(),
  endPose: ManualCameraPoseSchema.partial().optional(),
  startTargetLayerId: z.uuid().optional(),
  targetLayerId: z.uuid().optional(),
  returnToStart: z.boolean().optional(),
  returnDurationMs: TimeMsSchema.positive().optional(),
  returnEasing: AnimationInterpolationSchema.optional(),
  returnCurveToNext: AnimationCurveSchema.optional(),
  hybridAction: z.enum(['use-selected-override', 'create-override']).optional(),
  selectedOverrideId: z.uuid().optional(),
});

const AudioBatchShape = {
  ...GuardedScene,
  operations: z.array(z.strictObject({ clipId: z.uuid(), edit: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('rename'), title: NameSchema }),
    z.strictObject({ kind: z.literal('move'), startMs: TimeMsSchema }),
    z.strictObject({ kind: z.literal('volume'), volume: z.number().min(0).max(2) }),
    z.strictObject({ kind: z.literal('trim-start'), startMs: TimeMsSchema }),
    z.strictObject({ kind: z.literal('trim-end'), endMs: TimeMsSchema }),
    z.strictObject({ kind: z.literal('reset-trim') }),
    z.strictObject({ kind: z.literal('remove') }),
  ]) })).min(1).max(100).refine(operations => new Set(operations.map(op => op.clipId)).size === operations.length,
    'Each standalone audio clip may be addressed once per batch.'),
};
const LayoutRatioSchema = z.number().finite().min(0).max(1);
const LayerLayoutShape = { ...GuardedScene, layerIds: z.array(z.uuid()).min(1).max(100), timeMs: TimeMsSchema,
  action: z.enum(['align-left', 'align-center-x', 'align-right', 'align-top', 'align-center-y', 'align-bottom',
    'distribute-horizontal', 'distribute-vertical', 'match-height', 'standing-layout']),
  autoKey: z.boolean().optional(), referenceLayerId: z.uuid().nullable().optional(),
  negativeGapStrategy: z.enum(['center-distribute', 'expand', 'error']).optional(), expandGapPx: z.number().finite().nonnegative().optional(),
  standingOptions: z.strictObject({ groundYRatio: LayoutRatioSchema.optional(), leftXRatio: LayoutRatioSchema.optional(),
    rightXRatio: LayoutRatioSchema.optional(), matchHeight: z.boolean().optional() }).optional(),
};
const TimelineKeyRetimeShape = {
  ...GuardedScene,
  keys: z.array(z.strictObject({
    layerId: z.uuid(), target: AnimationTargetRefSchema, property: AnimationPropertySchema, timeMs: TimeMsSchema,
  })).min(1).max(200),
  edit: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('move'), deltaFrames: z.number().int().safe() }),
    z.strictObject({ kind: z.literal('scale'), anchorTimeMs: TimeMsSchema, scaleFactor: z.number().finite().positive() }),
    z.strictObject({ kind: z.literal('copy'), targetTimeMs: TimeMsSchema, targetLayerId: z.uuid().optional() }),
  ]),
  conflictPolicy: z.enum(['preserve', 'replace']).optional(),
};
const TimelineClipGroupShape = {
  ...GuardedScene,
  clips: z.array(z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('character-action'), clipId: z.uuid(), layerId: z.uuid() }),
    z.strictObject({ kind: z.enum(['dialogue', 'bgm', 'sfx']), clipId: z.uuid() }),
  ])).min(1).max(100).refine(clips => new Set(clips.map(clip => clip.clipId)).size === clips.length,
    'Provide each clip once.'),
  requestedDeltaMs: z.number().int().safe(),
  sharedAudioClipPolicy: z.enum(['split', 'include']).optional(),
};
const TimelineShiftShape = { ...Scene, expectedRevision: TimeMsSchema, shotId: z.uuid(), deltaMs: z.int(),
  dialogueIds: z.array(z.uuid()).max(500).optional(), eventIds: z.array(z.uuid()).max(500).optional(),
  audioClipIds: z.array(z.uuid()).max(500).refine(ids => new Set(ids).size === ids.length, 'Provide each clip once.').optional(),
  layerMotionSpans: z.array(z.strictObject({ id: z.string().min(1).max(128), layerId: z.uuid(),
    trackTarget: AnimationTargetRefSchema.optional(),
    startMs: TimeMsSchema, endMs: TimeMsSchema, keyTimesMs: z.array(TimeMsSchema).max(500).optional(),
  })).max(500).optional(), sharedClipPolicy: z.enum(['split', 'include']).optional(),
  boundaryMode: z.enum(['reject', 'clamp']).optional() };
const TimelineGapShape = { ...Scene, expectedRevision: TimeMsSchema, shotId: z.uuid(), atMs: TimeMsSchema,
  durationMs: TimeMsSchema.positive(), layerIds: z.array(z.uuid()).min(1).max(100).optional(),
  includeDialogueLane: z.boolean().optional(), sharedClipPolicy: z.enum(['split', 'include']).optional() };
const CharacterLockShape = CharacterEndEffectorLockSchema.shape;
const CharacterLockPatchSchema = z.strictObject({
  space: CharacterLockShape.space.optional(), target: CharacterLockShape.target.optional(),
  footRotationDeg: CharacterLockShape.footRotationDeg.nullable(),
  weight: CharacterLockShape.weight.nullable(), activeRange: CharacterLockShape.activeRange.nullable(),
}).refine(patch => Object.keys(patch).length > 0, 'Provide at least one lock property.');
const CharacterArmAddressShape = { ...GuardedScene, layerId: z.uuid(), timeMs: TimeMsSchema };
const CharacterArmAimShape = { ...CharacterArmAddressShape, chainId: z.uuid(),
  stagePoint: z.strictObject({ x: z.number().finite(), y: z.number().finite() }) };
const BodyPoseShape = { ...GuardedScene, layerId: z.uuid(), timeMs: TimeMsSchema };
const BodyPoseTargetIds = z.array(z.uuid()).max(100).optional();
const BodyPosePlacementFields = {
  mirrorX: z.boolean().optional(), partIds: BodyPoseTargetIds, boneIds: BodyPoseTargetIds,
  properties: z.array(TransformAnimationPropertySchema).min(1).max(5).refine(rows => new Set(rows).size === rows.length).optional(),
  partMap: z.record(z.uuid(), z.uuid()).optional(), boneMap: z.record(z.uuid(), z.uuid()).optional(),
};
const BodyPosePlacementShape = { ...BodyPoseShape, poseId: z.uuid(),
  editMode: z.enum(['base', 'keyframe', 'private-source']), ...BodyPosePlacementFields,
  privateAction: z.strictObject({ eventId: z.uuid(), expectedActionId: z.uuid() }).optional() };
const BodyPosePlacementValid = (mode: { editMode: string; privateAction?: unknown }) =>
  (mode.editMode === 'private-source') === Boolean(mode.privateAction);
const BoneKeyValuesSchema = z.partialRecord(z.enum(['transform.offsetX', 'transform.offsetY', 'transform.rotationDeg',
  'transform.scaleX', 'transform.scaleY']), z.number().finite())
  .refine(values => Object.keys(values).length > 0, 'Provide at least one Bone pose property.');

const assetEditStep = z.strictObject({ name: z.literal('asset.edit'), edit: AssetAuthorEditSchema });
const actionSourceTargets = z.array(z.strictObject({
  partId: z.uuid().optional(), boneId: z.uuid().optional(), sourceTimesMs: z.array(TimeMsSchema).min(1).max(100),
  property: TransformAnimationPropertySchema.optional(),
}).refine(row => Boolean(row.partId) !== Boolean(row.boneId))).min(1).max(64)
  .refine(targets => targets.length > 1 || !!targets[0]?.property, 'Choose an explicit property for a single track.');
const transformKeyframeValues = z.partialRecord(TransformAnimationPropertySchema, z.number().finite())
  .refine(values => Object.keys(values).length > 0, 'Provide at least one authored transform key value.');
const transformKeyframeSeries = z.strictObject({ kind: z.literal('upsert-many'), keys: z.array(z.strictObject({
  timeMs: TimeMsSchema, values: transformKeyframeValues,
})).min(1).max(100) });
const StagePickTokenSchema = z.strictObject({
  projectId: z.uuid(),
  instanceId: z.number().int().nonnegative(),
  shotId: z.uuid(),
  layerId: z.uuid(),
  timeMs: TimeMsSchema,
  sequenceId: z.uuid().optional(),
  occurrenceId: z.uuid().optional(),
  takeId: z.uuid().optional(),
  throughCamera: z.boolean(),
}) satisfies z.ZodType<StagePickToken>;
// Batch targets may refer to earlier creations. Pick tokens, receipts and source IDs stay concrete.
const [layerTrack, partTrack, boneTrack, nodeTrack] = AnimationTargetRefSchema.options;
const layerKeyframeStepFor = <T extends z.ZodType>(targetId: T) => z.strictObject({
  name: z.literal('layer.keyframe'), shotId: targetId, layerId: targetId, edit: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('upsert'), timeMs: TimeMsSchema, values: transformKeyframeValues }),
    z.strictObject({ kind: z.literal('place-points'), anchorLayerId: targetId, isolateFrame: z.boolean().optional(),
      stagePointSpace: z.enum(['world', 'stage']).optional(),
      throughCamera: z.boolean().optional(),
      sequenceId: z.uuid().optional(), occurrenceId: z.uuid().optional(),
      expectedPick: StagePickTokenSchema.optional(),
      expectedTakeId: z.uuid().optional(), expectedTimeMs: TimeMsSchema.optional(),
      keys: z.array(z.strictObject({
      timeMs: TimeMsSchema, localPoint: ArrayPoint, stagePoint: ArrayPoint,
      rotationDeg: z.number().optional(), scaleX: z.number().positive().optional(), scaleY: z.number().positive().optional(),
    })).min(1).max(100).refine(keys => new Set(keys.map(key => key.timeMs)).size === keys.length, 'Choose unique contact frames.') }),
    OrdinaryLayerPopShakeSchema.extend({ kind: z.literal('author-pop-shake') }),
    OrdinaryPositionRangeRetimeSchema.safeExtend({ kind: z.literal('retime-position-range'), preview: z.boolean().optional() }),
    NativeCharacterAmplitudeSchema.safeExtend({ kind: z.literal('refine-character-amplitude'), preview: z.boolean().optional(),
      followKey: z.string().regex(/^[0-9a-f]{64}$/u).optional() }),
    OrdinaryTransformAmplitudeSchema.safeExtend({ kind: z.literal('refine-amplitude'), preview: z.boolean().optional() }),
    ordinaryPositionGroupRetimeFor(targetId).safeExtend({ kind: z.literal('retime-position-group'), preview: z.boolean().optional() }),
    ordinaryPositionCompositionFor(targetId).safeExtend({ kind: z.literal('compose-position'), preview: z.boolean().optional() }),
    z.strictObject({ kind: z.literal('revise-second-shake'), receipt: SecondShakeReceiptSchema,
      amplitude: z.number().finite().positive(), preview: z.boolean().optional() }),
    transformKeyframeSeries,
    z.strictObject({ kind: z.literal('replace-authored'), keys: z.array(z.strictObject({
      timeMs: TimeMsSchema, expectedValues: transformKeyframeValues, values: transformKeyframeValues,
    }).refine(key => {
      const updates = Object.keys(key.values);
      return updates.length === Object.keys(key.expectedValues).length &&
        updates.every(property => Object.hasOwn(key.expectedValues, property));
    }, 'Expected and replacement values must name the same properties.')).min(1).max(100)
      .refine(keys => new Set(keys.map(key => key.timeMs)).size === keys.length, 'Choose unique authored frames.') }),
    z.strictObject({ kind: z.literal('move'), fromTimeMs: TimeMsSchema, toTimeMs: TimeMsSchema }),
    z.strictObject({ kind: z.literal('hold'), fromTimeMs: TimeMsSchema, toTimeMs: TimeMsSchema }),
    z.strictObject({ kind: z.literal('copy'), fromTimeMs: TimeMsSchema, toTimeMs: TimeMsSchema }),
    z.strictObject({ kind: z.literal('delete'), timeMs: TimeMsSchema }),
    z.strictObject({ kind: z.literal('easing'), timeMs: TimeMsSchema, property: AnimationPropertySchema,
      trackTarget: z.discriminatedUnion('kind', [
        layerTrack.extend({ layerId: targetId }), partTrack.extend({ layerId: targetId }),
        boneTrack.extend({ layerId: targetId }), nodeTrack.extend({ layerId: targetId }),
      ]).optional(),
      curve: z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('preset'), easing: AnimationInterpolationSchema }),
        z.strictObject({ kind: z.literal('bezier'), bezier: AnimationBezierSchema }),
      ]) }),
  ]) });
const layerKeyframeStep = layerKeyframeStepFor(z.uuid());
const characterCreateStep = z.strictObject({ name: z.literal('character.create'),
    title: NameSchema, assetId: z.uuid(), expressionName: NameSchema.optional() });
const characterCompositeCreateStep = z.strictObject({ name: z.literal('character.composite.create'),
    title: NameSchema, bodyAssetId: z.uuid(), bodyPlacement: BodyPlacementSchema.optional(), facePlacement: FacePlacementSchema,
    expressions: z.array(z.strictObject({ name: NameSchema, assetId: z.uuid() })).min(1).max(100),
    defaultExpressionIndex: TimeMsSchema.optional(), mouthOpenAssetId: z.uuid().optional(),
  });
const characterPartsCreateStep = z.strictObject({ name: z.literal('character.parts.create'),
    title: NameSchema, parts: z.array(CharacterPartSchema).min(1).max(100),
    sourceRootTransform: CharacterPartTransformSchema.optional(),
  });
const characterDefinitionEditStep = z.strictObject({ name: z.literal('character.definition.edit'), characterId: z.uuid(),
    edit: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('rename'), name: NameSchema }),
      z.strictObject({ kind: z.literal('delete'), confirm: z.literal(true) }),
      z.strictObject({ kind: z.literal('expression.add'), name: NameSchema, source: CharacterFaceSourceSchema }),
      z.strictObject({ kind: z.literal('expression.flip'), expressionId: z.uuid(), flipX: z.boolean() }),
      z.strictObject({ kind: z.literal('expression.rename'), expressionId: z.uuid(), name: NameSchema }),
      z.strictObject({ kind: z.literal('expression.source'), expressionId: z.uuid(), source: CharacterFaceSourceSchema }),
      z.strictObject({ kind: z.literal('expression.default'), expressionId: z.uuid().nullable() }),
      z.strictObject({ kind: z.literal('expression.remove'), expressionId: z.uuid() }),
      z.strictObject({ kind: z.literal('mouth.source'), source: CharacterFaceSourceSchema.nullable() }),
      z.strictObject({ kind: z.literal('mouth.poses'), poseSet: MouthPoseSetSchema }),
      z.strictObject({ kind: z.literal('face.placement'), placement: FacePlacementSchema }),
      z.strictObject({ kind: z.literal('body.source'), assetId: z.uuid() }),
      z.strictObject({ kind: z.literal('body.placement'), placement: BodyPlacementSchema }),
      z.strictObject({ kind: z.literal('head.set'), head: CharacterHeadSchema.nullable() }),
      z.strictObject({ kind: z.literal('head.intensity'), percent: TalkingHeadMotionIntensityPercentSchema.unwrap() }),
      z.strictObject({ kind: z.literal('default.transform'), scale: z.number().min(0.1).max(10), flipX: z.boolean() }),
      z.strictObject({ kind: z.literal('action.save'), actionId: z.uuid().optional(), name: NameSchema, animationId: z.uuid(),
        placement: z.strictObject({ offsetX: z.number(), offsetY: z.number(), scale: z.number().positive() }).optional() }),
      z.strictObject({ kind: z.literal('action.remove'), actionId: z.uuid() }),
      z.strictObject({ kind: z.literal('talking'), expressionId: z.uuid().optional(), animationId: z.uuid().nullable(),
        playback: TalkingAnimationPlaybackSchema.optional() }),
      z.strictObject({ kind: z.literal('subtitle.preference'), patch: SubtitleStyleOverrideSchema.nullable() }),
      z.strictObject({ kind: z.literal('part.add'), part: CharacterPartSchema }),
      z.strictObject({ kind: z.literal('part.source'), partId: z.uuid(), source: z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('image'), assetId: z.uuid() }),
        z.strictObject({ kind: z.literal('fla-graphic'), animationId: z.uuid() }),
      ]) }),
      z.strictObject({ kind: z.literal('part.remove'), partId: z.uuid() }),
      z.strictObject({ kind: z.literal('part.adjust'), partId: z.uuid(), adjustment: CharacterPartSchema.shape.staticAdjustment.unwrap() }),
      z.strictObject({ kind: z.literal('face.binding'), binding: z.strictObject({
        targetPartId: z.uuid(), replacePartIds: z.array(z.uuid()).optional(), keepBase: z.boolean().optional(),
        placement: FacePlacementSchema.optional(),
      }).nullable() }),
      z.strictObject({ kind: z.literal('head.binding'), partIds: z.array(z.uuid()).nullable() }),
      z.strictObject({ kind: z.literal('skin.create'), partId: z.uuid(), boneIds: z.tuple([z.uuid(), z.uuid()]) }),
      z.strictObject({ kind: z.literal('skin.delete'), skinId: z.uuid() }),
      z.strictObject({ kind: z.literal('part.edit'), partId: z.uuid(), changes: z.strictObject({
        displayName: CharacterPartSchema.shape.displayName, drawOrder: CharacterPartSchema.shape.drawOrder.optional(),
        visible: CharacterPartSchema.shape.visible.optional(),
      }).refine(changes => Object.keys(changes).length > 0, 'Provide part changes.') }),
    ]),
  });
const partAnchorPairSchema = z.strictObject({
  original: LayerContactPointSchema,
  replacement: LayerContactPointSchema,
});
const characterPartInstanceEditStep = z.strictObject({ name: z.literal('character.part.instance.edit'), shotId: z.uuid(), layerId: z.uuid(), partId: z.uuid(),
    edit: z.union([
      z.strictObject({ kind: z.literal('replace'), source: CharacterPartVisualSourceSchema,
        sizeMode: z.enum(['fit', 'original']).optional(), allowRigidFallback: z.boolean().optional(),
        anchors: partAnchorPairSchema.optional() }),
      z.strictObject({ kind: z.literal('restore') }),
      z.strictObject({ kind: z.literal('adjustment'), value: CharacterPartInstanceAdjustmentSchema }),
      z.strictObject({ kind: z.literal('appearance'), opacity: z.number().min(0).max(1).optional(), visible: z.boolean().optional() })
        .refine(value => value.opacity !== undefined || value.visible !== undefined, 'Provide opacity or visibility.'),
      z.strictObject({ kind: z.literal('attachment-key'), timeMs: z.number().int().nonnegative(),
        mode: z.literal('source'),
        assemblyRepair: AssemblyHandRepairOperationGuardSchema.optional(),
        source: CharacterPartVisualSourceSchema,
        sizeMode: z.enum(['fit', 'original']).optional(),
        allowRigidFallback: z.boolean().optional(),
        anchors: partAnchorPairSchema.optional() }),
      z.strictObject({ kind: z.literal('attachment-key'), timeMs: z.number().int().nonnegative(),
        mode: z.enum(['inherit', 'delete']) }),
    ]),
  });
const characterBoneCreateStep = z.strictObject({ name: z.literal('character.bone.create'), characterId: z.uuid(),
    bone: CharacterBoneSchema.pick({ name: true, parentBoneId: true, partId: true, restLocal: true, length: true,
      minDeg: true, maxDeg: true, inheritRotation: true }).partial({ restLocal: true }),
  });
const characterBoneEditStep = z.strictObject({ name: z.literal('character.bone.edit'),
    characterId: z.uuid(), boneId: z.uuid(), edit: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('update'), changes: z.strictObject({
        name: CharacterBoneSchema.shape.name.nullable(),
        restLocal: CharacterBoneSchema.shape.restLocal.partial().optional(),
        length: CharacterBoneSchema.shape.length.nullable(),
        minDeg: CharacterBoneSchema.shape.minDeg.nullable(),
        maxDeg: CharacterBoneSchema.shape.maxDeg.nullable(),
        inheritRotation: CharacterBoneSchema.shape.inheritRotation.nullable(),
        semanticSlot: CharacterBoneSchema.shape.semanticSlot.nullable(),
      }).refine(changes => Object.values(changes).some(value => value !== undefined), 'Provide a Bone change.') }),
      z.strictObject({ kind: z.literal('reparent'), parentBoneId: CharacterBoneSchema.shape.parentBoneId }),
      z.strictObject({ kind: z.literal('bind-part'), partId: z.uuid().nullable() }),
      z.strictObject({ kind: z.literal('delete') }),
    ]) });
const ProductionStep = z.discriminatedUnion('name', [
  assetEditStep,
  layerKeyframeStep,
  characterCreateStep,
  characterCompositeCreateStep,
  characterPartsCreateStep,
  characterDefinitionEditStep,
  characterPartInstanceEditStep,
  characterBoneCreateStep,
  characterBoneEditStep,
]);
export type ProductionEdit = z.infer<typeof ProductionStep>;
const ReconcileProduction = z.strictObject({ name: z.literal('production.reconcile'),
  ...Scene, operationId: z.uuid(), generation: z.uuid().optional() });
const audioPlaceStep = z.strictObject({ name: z.literal('audio.place'), shotId: z.uuid(), assetId: z.uuid(), role: z.enum(['bgm', 'sfx']),
    startMs: TimeMsSchema, endMs: TimeMsSchema.optional(), offsetMs: TimeMsSchema.optional(),
    title: NameSchema.optional(), volume: z.number().min(0).max(2).optional() });
const audioEditStep = z.strictObject({ name: z.literal('audio.edit'), shotId: z.uuid(), clipId: z.uuid(), edit: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('rename'), title: NameSchema }),
    z.strictObject({ kind: z.literal('reset-trim') }),
    z.strictObject({ kind: z.literal('move'), startMs: TimeMsSchema }),
    z.strictObject({ kind: z.literal('trim-start'), startMs: TimeMsSchema }),
    z.strictObject({ kind: z.literal('trim-end'), endMs: TimeMsSchema }),
    z.strictObject({ kind: z.literal('volume'), volume: z.number().min(0).max(2) }),
    z.strictObject({ kind: z.literal('mute'), muted: z.boolean() }),
    z.strictObject({ kind: z.literal('replace-source'), assetId: z.uuid() }),
    z.strictObject({ kind: z.literal('duplicate'), startMs: TimeMsSchema.optional() }),
    z.strictObject({ kind: z.literal('split'), atMs: TimeMsSchema }),
    z.strictObject({ kind: z.literal('remove') }),
  ]) });
const cameraEditStepFor = <T extends z.ZodType>(targetId: T) => z.strictObject({
  name: z.literal('camera.edit'), shotId: targetId, edit: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('mode'), mode: ShotCameraModeSchema }),
    z.strictObject({ kind: z.literal('auto-framing'), framing: ShotCameraAutoFramingSchema.nullable() }),
    z.strictObject({ kind: z.literal('key.set'), timeMs: TimeMsSchema, changes: ShotCameraKeySchema
      .omit({ timeMs: true, dialogueAnchorId: true }).partial() }),
    z.strictObject({ kind: z.literal('key.move'), fromTimeMs: TimeMsSchema, toTimeMs: TimeMsSchema }),
    z.strictObject({ kind: z.literal('key.remove'), timeMs: TimeMsSchema }),
    z.strictObject({ kind: z.literal('coverage.inspect'), output: ExportOutputConfigurationSchema.optional(), legacyMode: z.enum(['static', 'speaker-focus']).optional() }),
    z.strictObject({ kind: z.literal('preset.plan'), motion: CameraMotionPresetSchema }),
    z.strictObject({ kind: z.literal('preset.apply'), motion: CameraMotionPresetSchema.extend({
      startTargetLayerId: targetId.optional(), targetLayerId: targetId.optional(),
    }), overwriteExisting: z.boolean().optional() }),
  ]) });
const cameraEditStep = cameraEditStepFor(z.uuid());
const rehearsalControllerStep = z.strictObject({ name: z.literal('layer.controller.create-and-bind'), shotId: z.uuid(),
  pivot: ArrayPoint.optional(), reuseExisting: z.boolean().optional(),
  controllerLayerId: z.uuid(), timeMs: TimeMsSchema, actors: z.array(z.strictObject({
    layerId: z.uuid(), characterId: z.uuid(),
  })).min(1).max(100).refine(actors => new Set(actors.map(actor => actor.layerId)).size === actors.length,
    'Choose each exact actor instance only once.') });
const LayerCameraSpaceEditSchema = z.strictObject({
  kind: z.literal('camera-space'), scope: z.literal('base'), space: z.enum(['world', 'screen']),
});
const validAttachment = (edit: { parentLayerId?: unknown; target?: unknown }) =>
  edit.parentLayerId !== null || edit.target === undefined;
const layerEditStepFor = <T extends z.ZodType>(targetId: T) => z.strictObject({
  name: z.literal('layer.edit'), shotId: targetId, layerId: targetId, edit: z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('rename'), title: ShotTitleSchema }),
  z.strictObject({ kind: z.literal('lock'), locked: z.boolean() }),
  z.strictObject({ kind: z.literal('visibility'), scope: z.literal('base'), visible: z.boolean() }),
  LayerCameraSpaceEditSchema,
  z.strictObject({ kind: z.literal('parent'), scope: z.literal('base'), parentLayerId: targetId.nullable(),
    timeMs: TimeMsSchema, target: LayerAttachmentTargetSchema.optional() })
    .refine(validAttachment, 'A detached Layer cannot specify an attachment target.'),
  z.strictObject({ kind: z.literal('parent-key.set'), parentLayerId: targetId.nullable(), timeMs: TimeMsSchema,
    target: LayerAttachmentTargetSchema.optional(), depthMode: LayerParentKeyDepthModeSchema.optional() })
    .refine(validAttachment, 'A detached key cannot specify an attachment target.'),
  z.strictObject({ kind: z.literal('parent-key.move'), fromTimeMs: TimeMsSchema, toTimeMs: TimeMsSchema }),
  z.strictObject({ kind: z.literal('parent-key.remove'), timeMs: TimeMsSchema }),
  z.strictObject({ kind: z.literal('reorder'), order: z.enum(['forward', 'backward', 'front', 'back']) }),
  z.strictObject({ kind: z.literal('delete'), timeMs: TimeMsSchema }),
  z.strictObject({ kind: z.literal('transform'), scope: z.literal('base'), mode: z.enum(['absolute', 'relative']),
    transform: z.strictObject({
      x: z.number().finite().optional(), y: z.number().finite().optional(),
      scaleX: z.number().finite().optional(), scaleY: z.number().finite().optional(),
      rotationDeg: z.number().finite().optional(), opacity: z.number().finite().optional(),
    }).refine(patch => Object.values(patch).some(value => value !== undefined), 'Provide an authored transform field.'),
  }),
]) });
const layerEditStep = layerEditStepFor(z.uuid());
const layerTemporalEditStepFor = <T extends z.ZodType>(targetId: T) => z.strictObject({
  name: z.literal('layer.temporal.edit'), shotId: targetId, layerId: targetId,
  edit: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('expression.set'), timeMs: TimeMsSchema, expressionId: z.uuid() }),
    z.strictObject({ kind: z.literal('expression.remove'), eventId: z.uuid() }),
    z.strictObject({ kind: z.literal('flip.set'), timeMs: TimeMsSchema, flipped: z.boolean() }),
    z.strictObject({ kind: z.literal('visibility.set'), timeMs: TimeMsSchema, visible: z.boolean() }),
    z.strictObject({ kind: z.literal('visibility.remove'), eventId: z.uuid() }),
    z.strictObject({ kind: z.literal('graphic-frame.set'), timeMs: TimeMsSchema, animationId: z.uuid(), sourceFrameIndex: TimeMsSchema }),
    z.strictObject({ kind: z.literal('graphic-frame.remove'), timeMs: TimeMsSchema, animationId: z.uuid(), eventId: z.uuid() }),
    z.strictObject({ kind: z.literal('graphic-playback.sync'), timeMs: TimeMsSchema, endMs: TimeMsSchema, animationId: z.uuid(),
      settings: z.strictObject({ firstFrame: TimeMsSchema, range: AnimationSourceRangeSchema, playback: AnimationPlaybackSchema }) }),
    z.strictObject({ kind: z.literal('animation.playback'), startTimeMs: TimeMsSchema.optional(),
      mode: z.enum(['once', 'loop', 'source']).optional(), endBehavior: z.enum(['hold', 'hide']).optional() })
      .refine(edit => edit.startTimeMs !== undefined || edit.mode !== undefined || edit.endBehavior !== undefined,
        'Provide an animation playback setting.'),
    z.strictObject({ kind: z.literal('animation.source-loop'), firstFrame: TimeMsSchema, lastFrame: TimeMsSchema,
      throughLayerId: targetId.optional(), closingReference: z.boolean().optional() }),
  ]) });
const layerTemporalEditStep = layerTemporalEditStepFor(z.uuid());
// Both editing and native rehearsal use the same pin identity/topology contract.
const warpControlEdits = [
  z.strictObject({ kind: z.literal('warp.pin'), timeMs: TimeMsSchema, pinIndex: TimeMsSchema.max(PIN_WARP_MAX_PINS - 1).optional(),
    pinId: PinWarpIdSchema.optional(), topologyVersion: TimeMsSchema.optional(), point: PinWarpPointSchema })
    .refine(edit => (edit.pinId === undefined) !== (edit.pinIndex === undefined), 'Specify the stable point ID or the versioned ordinal, not both.'),
  z.strictObject({ kind: z.literal('warp.pin.add'), rest: PinWarpPointSchema }),
  z.strictObject({ kind: z.literal('warp.pin.remove'), pinId: PinWarpIdSchema }),
] as const;

const layerVisualEditStep = z.strictObject({ name: z.literal('layer.visual.edit'), shotId: z.uuid(), layerId: z.uuid(),
  edit: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('coverage-mask'), targetLayerIds: LayerCoverageMaskTargetsSchema.nullable() }),
    z.strictObject({ kind: z.literal('effects'), effects: LayerVisualEffectsSchema.nullable() }),
    z.strictObject({ kind: z.literal('camera-attachment'), attached: z.boolean() }),
    z.strictObject({ kind: z.literal('depth.base'), depth: LayerDepthSchema.nullable() }),
    z.strictObject({ kind: z.literal('depth.key'), timeMs: TimeMsSchema, depth: LayerDepthSchema.optional() }),
    z.strictObject({ kind: z.literal('depth.remove-key'), timeMs: TimeMsSchema }),
    z.strictObject({ kind: z.enum(['warp.bind', 'warp.add-pose', 'warp.remove-pose', 'warp.reset-pose']), timeMs: TimeMsSchema }),
    ...warpControlEdits,
    z.strictObject({ kind: z.literal('warp.density'), density: PinWarpMeshDensitySchema }),
    z.strictObject({ kind: z.literal('warp.clear') }),
  ]) });
const characterPartKeyframeStep = z.strictObject({ name: z.literal('character.part.keyframe'), shotId: z.uuid(), layerId: z.uuid(), partId: z.uuid(),
  edit: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('pivot'), pivot: TargetLocalPivotSchema }),
    z.strictObject({ kind: z.literal('upsert'), timeMs: TimeMsSchema, values: transformKeyframeValues }),
    transformKeyframeSeries.refine(({ keys }) => new Set(keys.map(key => key.timeMs)).size === keys.length,
      'Provide unique authored frame times.'),
    z.strictObject({ kind: z.literal('appearance'), timeMs: TimeMsSchema, visible: z.boolean().optional(),
      opacity: z.number().min(0).max(1).optional() }).refine(row => row.visible !== undefined || row.opacity !== undefined),
    z.strictObject({ kind: z.literal('delete'), timeMs: TimeMsSchema }),
    z.strictObject({ kind: z.literal('copy'), fromTimeMs: TimeMsSchema, toTimeMs: TimeMsSchema }),
    z.strictObject({ kind: z.literal('move'), fromTimesMs: z.array(TimeMsSchema).min(1).max(100), deltaFrames: z.int() }),
    z.strictObject({ kind: z.literal('easing'), timeMs: TimeMsSchema, easing: AnimationInterpolationSchema }),
  ]) });
const characterFaceKeyframeStep = z.strictObject({ name: z.literal('character.face.keyframe'), shotId: z.uuid(), layerId: z.uuid(),
  edit: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('upsert'), timeMs: TimeMsSchema,
      space: z.enum(['relative', 'effective']).optional(),
      values: z.partialRecord(TransformAnimationPropertySchema, z.number()).refine(values => Object.keys(values).length > 0) }),
    z.strictObject({ kind: z.literal('copy'), fromTimeMs: TimeMsSchema, toTimeMs: TimeMsSchema }),
    z.strictObject({ kind: z.literal('move'), fromTimeMs: TimeMsSchema, toTimeMs: TimeMsSchema }),
    z.strictObject({ kind: z.literal('delete'), timeMs: TimeMsSchema }),
    z.strictObject({ kind: z.literal('easing'), timeMs: TimeMsSchema, easing: AnimationInterpolationSchema }),
  ]) });
const characterBoneKeyframeStep = z.strictObject({ name: z.literal('character.bone.keyframe'), shotId: z.uuid(), layerId: z.uuid(), boneId: z.uuid(),
  edit: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('copy'), fromTimeMs: TimeMsSchema, toTimeMs: TimeMsSchema }),
    z.strictObject({ kind: z.literal('easing'), timeMs: TimeMsSchema, easing: AnimationInterpolationSchema }),
    z.strictObject({ kind: z.literal('upsert'), timeMs: TimeMsSchema, values: BoneKeyValuesSchema }),
    z.strictObject({ kind: z.literal('move'), fromTimeMs: TimeMsSchema, toTimeMs: TimeMsSchema }),
    z.strictObject({ kind: z.literal('delete'), timeMs: TimeMsSchema }),
  ]) });
const motionTemplateStep = z.strictObject({ name: z.literal('motion.template.apply'), shotId: z.uuid(), layerId: z.uuid(), edit: MotionTemplateShape.edit });
const motionPresetApplyStep = z.strictObject({ name: z.literal('motion-preset.apply'), shotId: z.uuid(), layerId: z.uuid(), timeMs: TimeMsSchema, presetId: z.uuid() });
const actionEditStep = z.strictObject({ name: z.literal('action.edit'), shotId: z.uuid(), layerId: z.uuid(), edit: z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('capture'), name: NameSchema, startMs: TimeMsSchema, endMs: TimeMsSchema,
    partIds: z.array(z.uuid()).min(1), headAnchorPartId: z.uuid().optional() }),
  z.strictObject({ kind: z.literal('place'), actionId: z.uuid(), eventId: z.uuid().optional(), name: NameSchema.optional(),
    startMs: TimeMsSchema, endMs: TimeMsSchema }),
  z.strictObject({ kind: z.literal('remove'), eventId: z.uuid() }),
]) });
const mouthCueStep = z.strictObject({ name: z.literal('mouth.cue'), shotId: z.uuid(), layerId: z.uuid(), edit: z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('set'), timeMs: TimeMsSchema, state: MouthCueStateSchema }),
  z.strictObject({ kind: z.literal('remove'), eventId: z.uuid() }),
]) });
const dialogueCreateStep = z.strictObject({ name: z.literal('dialogue.create'), shotId: z.uuid(), pointTimeMs: TimeMsSchema,
  text: z.string().trim().min(1).max(8_000), speaker: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('narrator') }),
    z.strictObject({ kind: z.literal('character'), characterId: z.uuid(), voiceProfileId: z.uuid().optional(), voiceContext: z.enum(['speech', 'thought']).optional() }),
  ]) });
const dialogueEditStep = z.strictObject({ name: z.literal('dialogue.edit'), shotId: z.uuid(), dialogueId: z.uuid(),
  edit: GuardedDialogueEditSchema.refine(edit => edit.kind !== 'voice.splice' && edit.kind !== 'voice.splice.restore',
    'Use the guarded dialogue.voice.splice.preview or dialogue.edit for local voice-splice material.') });
const BatchTargetId = z.union([z.uuid(), z.strictObject({ ref: LocalNameSchema })]);
const BatchLayerPlacement = z.discriminatedUnion('kind', [
  LayerPlacementSchema.options[0], LayerPlacementSchema.options[1].extend({ characterId: BatchTargetId }),
  LayerPlacementSchema.options[2], LayerPlacementSchema.options[3],
]);
const BatchDialogueSpeaker = z.discriminatedUnion('kind', [
  dialogueCreateStep.shape.speaker.options[0],
  dialogueCreateStep.shape.speaker.options[1].extend({ characterId: BatchTargetId }),
]);
const BatchDialogueEdit = z.discriminatedUnion('kind', [
  GuardedDialogueEditSchema.options[0].extend({ speaker: z.discriminatedUnion('kind', [
    GuardedDialogueEditSchema.options[0].shape.speaker.options[0],
    GuardedDialogueEditSchema.options[0].shape.speaker.options[1].extend({
      characterId: BatchTargetId, layerId: BatchTargetId.optional(),
    }),
  ]) }),
  ...GuardedDialogueEditSchema.options.slice(1),
]).refine(edit => edit.kind !== 'voice.splice' && edit.kind !== 'voice.splice.restore',
  'Use the guarded voice-splice entry for local voice-splice material.');
const BatchEditSchema = z.discriminatedUnion('name', [
  DialogueEditSchema.extend({ shotId: BatchTargetId, dialogueId: BatchTargetId }),
  DialogueAnchorEditSchema.extend({ shotId: BatchTargetId, dialogueId: BatchTargetId }),
  DialogueTimingEditSchema.extend({ shotId: BatchTargetId, dialogueId: BatchTargetId }),
  PresetEditSchema.extend({ shotId: BatchTargetId, layerId: BatchTargetId }),
  RecipeEditSchema.extend({ shotId: BatchTargetId, layerId: BatchTargetId }),
  assetEditStep, layerKeyframeStepFor(BatchTargetId),
  characterPartInstanceEditStep.extend({ shotId: BatchTargetId, layerId: BatchTargetId }),
  characterBoneEditStep.extend({ characterId: BatchTargetId }),
  characterCreateStep.extend({ as: LocalNameSchema.optional() }),
  characterCompositeCreateStep.extend({ as: LocalNameSchema.optional() }),
  characterPartsCreateStep.extend({ as: LocalNameSchema.optional() }),
  characterDefinitionEditStep.extend({ characterId: BatchTargetId }),
  characterBoneCreateStep.extend({ characterId: BatchTargetId }),
  ShotCreateSchema.extend({ as: LocalNameSchema.optional() }),
  ShotRenameSchema.extend({ shotId: BatchTargetId }),
  z.strictObject({ name: z.literal('layer.place'), shotId: BatchTargetId, source: BatchLayerPlacement,
    as: LocalNameSchema.optional(),
    position: z.strictObject({ x: z.number().finite(), y: z.number().finite() }).optional(),
    initialScale: z.number().finite().optional(), cameraSpace: z.enum(['world', 'screen']).optional(),
    depth: z.strictObject({ side: z.enum(['behind', 'in-front-of']), layerId: BatchTargetId }).optional() }),
  layerEditStepFor(BatchTargetId),
  layerTemporalEditStepFor(BatchTargetId),
  dialogueCreateStep.extend({ shotId: BatchTargetId, speaker: BatchDialogueSpeaker, as: LocalNameSchema.optional() }),
  dialogueEditStep.extend({ shotId: BatchTargetId, dialogueId: BatchTargetId, edit: BatchDialogueEdit }),
  audioPlaceStep.extend({ shotId: BatchTargetId, as: LocalNameSchema.optional() }),
  audioEditStep.extend({ shotId: BatchTargetId, clipId: BatchTargetId }),
  cameraEditStepFor(BatchTargetId),
  z.strictObject({ name: z.literal('shot.edit'), shotId: BatchTargetId, edit: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('duration'), durationMs: TimeMsSchema.min(SHOT_MIN_DURATION_MS) }),
    z.strictObject({ kind: z.literal('move'), index: TimeMsSchema }),
  ]) }),
]);
const footContactStep = z.strictObject({ name: z.literal('effects.marker.foot-contact'), shotId: z.uuid(), edit: FootContactEditSchema });
const effectMarkerStep = z.strictObject({ name: z.literal('effects.marker.set'), shotId: z.uuid(),
  markerId: z.uuid().optional(), title: NameSchema, timeMs: TimeMsSchema });
const effectBindStep = z.strictObject({ name: z.literal('effects.bind'), shotId: z.uuid(), driver: EffectDriverSchema,
  title: NameSchema, sourceLayerId: z.uuid().optional(), layerIds: z.array(z.uuid()).max(128).default([]),
  eventIds: z.array(z.uuid()).max(2048).default([]), audioClipIds: z.array(z.uuid()).max(128).default([]),
  parentKeys: z.array(z.strictObject({ layerId: z.uuid(), timeMs: TimeMsSchema })).max(128).optional(),
  cameraKeyTimes: z.array(TimeMsSchema).max(128).optional(),
});
const effectAudioTimingStep = z.strictObject({ name: z.literal('effects.audio.timing'), shotId: z.uuid(),
  cueId: z.uuid(), clipId: z.uuid(), mode: z.enum(['lock', 'follow', 'detach']) });
const effectAudioSyncPointStep = z.strictObject({ name: z.literal('effects.audio.sync-point'), shotId: z.uuid(),
  cueId: z.uuid(), clipId: z.uuid(), syncPointSourceMs: TimeMsSchema, cueOffsetMs: z.number().int().min(-60_000).max(60_000).optional() });
const effectRetimeStep = z.strictObject({ name: z.literal('effects.retime'), shotId: z.uuid(),
  cueId: z.uuid(), targetTimeMs: TimeMsSchema, audioPolicy: EffectRetimeAudioPolicySchema.optional() });
const c02BatchStep = z.strictObject({ name: z.literal('c02.batch'), operation: DesktopC02BatchOperationSchema });
const c02TimelineStep = z.strictObject({ name: z.literal('c02.timeline'), operation: DesktopC02TimelineOperationSchema });
const c02ControllerStep = z.strictObject({ name: z.literal('c02.controller'), operation: DesktopC02ControllerOperationSchema });
const c02SkinStep = z.strictObject({ name: z.literal('c02.skin'), operation: DesktopC02SkinOperationSchema });
const c02SharedSceneStep = z.strictObject({ name: z.literal('c02.shared-scene'), operation: DesktopC02SharedSceneOperationSchema });
const gaitLegParts = z.strictObject({ thigh: z.uuid(), shin: z.uuid(), foot: z.uuid(), footFollower: z.uuid().optional() });
const characterSteps = z.strictObject({ name: z.literal('character.steps.apply'),
  shotId: z.uuid(), layerId: z.uuid(), gait: z.enum(['walk', 'run']), startMs: TimeMsSchema, endMs: TimeMsSchema,
  steps: z.number().int().min(1).max(MAX_GAIT_STEPS), firstSide: z.enum(['left', 'right']), direction: z.union([z.literal(-1), z.literal(1)]),
  distance: z.number().positive().finite().optional(), rhythm: z.array(z.number().positive().max(10000)).min(1).max(MAX_GAIT_STEPS).optional(),
  rhythmSourceId: z.string().min(1).max(160).optional(),
  parts: z.strictObject({ left: gaitLegParts, right: gaitLegParts }),
});

export const DesktopRehearsalOperationSchema = z.discriminatedUnion('name', [
  z.strictObject({ name: z.literal('shot.comic-cue'), shotId: z.uuid(), input: ComicPerfCueSchema }),
  ...EditSchema.options, layerKeyframeStep, ShotRenameSchema, audioPlaceStep, audioEditStep, cameraEditStep,
  rehearsalControllerStep, layerEditStep, layerTemporalEditStep, layerVisualEditStep,
  z.strictObject({ name: z.literal('layer.place'), shotId: z.uuid(), layerId: z.uuid(),
    source: z.strictObject({ kind: z.literal('image'), assetId: z.uuid() }),
    sourceSha256: z.hash('sha256'), position: ArrayPoint.optional() }),
  characterPartKeyframeStep, characterFaceKeyframeStep, characterBoneKeyframeStep, characterPartInstanceEditStep,
  motionTemplateStep, motionPresetApplyStep, actionEditStep, mouthCueStep, characterSteps,
  dialogueCreateStep, dialogueEditStep, footContactStep, effectMarkerStep.extend({ markerId: z.uuid() }), effectAudioTimingStep, effectRetimeStep,
  z.strictObject({ name: z.literal('shot.artwork-return'), shotId: z.uuid(),
    input: ShotArtworkReturnInputSchema.extend({
      targets: z.array(z.strictObject({ layerId: z.uuid(), partId: z.uuid().optional() })).min(1).max(128).optional(),
    }) }),
  z.strictObject({ name: z.literal('character.seat-support'), shotId: z.uuid(), input: SeatSupportInputSchema.omit({ shotId: true }) }),
  z.strictObject({ name: z.literal('foot-contact.rehearse'), shotId: z.uuid(), markerId: z.uuid(),
    sourceEventId: z.uuid(), footBoneId: z.uuid(), heelLiftDeg: z.number().finite().positive().max(45),
    delayFrames: z.number().int().min(0).max(92), groundLocalYOffset: z.number().min(-32).max(32).optional(), supportLayerId: z.uuid().optional(), supportMarkId: z.uuid().optional() }),
  z.strictObject({ name: z.literal('subtitle.style.duplicate'), styleId: z.uuid(), title: NameSchema }),
  z.strictObject({ name: z.literal('subtitle.style.delete'), styleId: z.uuid(), confirm: z.literal(true) }),
  z.strictObject({ name: z.literal('subtitle.style.edit'), styleId: z.uuid(), patch: SubtitleStyleOverrideSchema }),
  characterCreateStep, characterCompositeCreateStep, characterPartsCreateStep, characterDefinitionEditStep, c02BatchStep, c02TimelineStep, c02ControllerStep, c02SkinStep, c02SharedSceneStep,
]);
export const DesktopRehearsalSchema = makeDesktopRehearsalSchema(DesktopRehearsalOperationSchema);
export const SequenceMediaIdentitySchema = z.strictObject({ id: z.uuid(), relativePath: z.string().min(1).max(1000), sha256: z.hash('sha256') });
// Adoption checks the union across up to 192 steps, not one step's 16 images.
// Keep a bounded list (one full plan of distinct single-image steps) and Main's aggregate byte budget.
export const SequenceAdoptionMediaSchema = z.array(SequenceMediaIdentitySchema).min(1).max(192);
const SequenceKeyOutputSchema = z.strictObject({ property: z.string().max(80), version: z.hash('sha256'), value: z.union([z.number(), z.uuid()]) });
const SequenceKeyInputReceiptSchema = z.strictObject({ producerStepId: z.uuid(), property: z.string().max(80), version: z.hash('sha256') });
const MixedSequenceStepSchema = z.strictObject({
  output: SequenceKeyOutputSchema.optional(), consumed: SequenceKeyInputReceiptSchema.optional(),
  stepIndex: z.int().nonnegative().optional(),
  seal: z.hash('sha256'),
  beforeKeys: z.array(z.json()).max(32), afterKeys: z.array(z.json()).max(32),
  changes: z.array(RehearsalChangeSchema).max(192),
  assets: z.array(SequenceMediaIdentitySchema).max(16),
});
export const RetainedRehearsalSequenceSchema = z.strictObject({
  version: z.literal(1), receiptId: z.uuid(), projectId: z.uuid(), baseline: z.hash('sha256'),
  plan: rehearseSequenceStart(DesktopRehearsalOperationSchema), completed: z.int().nonnegative(), paused: z.literal(true).optional(),
  stepStates: z.array(z.strictObject({ id: z.uuid(), status: z.enum(['pending', 'ready', 'failed', 'blocked']),
    output: SequenceKeyOutputSchema.optional(), consumed: SequenceKeyInputReceiptSchema.optional(),
  })).max(192).optional(),
  failure: z.strictObject({ step: z.int().positive(), operation: z.string().min(1).max(64), message: z.string().max(240) }),
  checkpoint: z.strictObject({
    seal: z.hash('sha256'), contentDigest: z.hash('sha256'),
    assets: z.array(z.strictObject({ id: z.uuid(), relativePath: z.string().min(1).max(1000), sha256: z.hash('sha256') })).min(1).max(16),
    changes: z.array(RehearsalChangeSchema).max(192),
  }).optional(),
  mixedCheckpoint: z.strictObject({ contentDigest: z.hash('sha256'), steps: z.array(MixedSequenceStepSchema).max(192),
    admittedKeys: z.array(z.array(z.json()).max(32).nullable()).min(1).max(192).optional() }).optional(),
  mixedRetryRequiresNewPlan: z.literal(true).optional(),
  mixedConflict: z.strictObject({ step: z.int().positive(), operation: z.string().min(1).max(64),
    before: z.array(z.json()).max(32), current: z.array(z.json()).max(32), proposed: z.array(z.json()).max(32) }).optional(),
}).refine(value => value.completed <= value.plan.variant.operations.length &&
  value.failure.step <= value.plan.variant.operations.length &&
  (value.plan.steps ? !!value.stepStates && value.stepStates.length === value.plan.steps.length &&
    value.stepStates.every((row, index) => row.id === value.plan.steps?.[index]?.id) &&
    value.stepStates.filter(row => row.status === 'ready').length === value.completed &&
    (value.paused ? value.failure.operation === 'paused' && value.failure.step === value.completed + 1 && !!value.mixedCheckpoint && !value.mixedConflict && !value.mixedRetryRequiresNewPlan &&
      value.stepStates.every((row,index) => row.status === (index < value.completed ? 'ready' : 'pending')) :
      (['checkpoint', 'finalize'].includes(value.failure.operation) ||
      value.stepStates[value.failure.step - 1]?.status === 'failed' &&
      value.plan.variant.operations[value.failure.step - 1]?.name === value.failure.operation)) : value.stepStates === undefined && !value.paused) &&
  (!value.checkpoint || value.completed > 0 && value.failure.step === value.completed + 1) &&
  (!value.mixedCheckpoint || !value.checkpoint && value.completed === value.mixedCheckpoint.steps.length &&
    (value.plan.steps ? !!value.mixedCheckpoint.admittedKeys && value.mixedCheckpoint.steps.every((entry, i, rows) =>
      entry.stepIndex !== undefined && entry.stepIndex < value.plan.variant.operations.length &&
      (i === 0 || entry.stepIndex > rows[i - 1]!.stepIndex!) && value.stepStates?.[entry.stepIndex]?.status === 'ready' && entry.stepIndex !== value.failure.step - 1 &&
      JSON.stringify(value.stepStates?.[entry.stepIndex]?.output) === JSON.stringify(entry.output) &&
      JSON.stringify(value.stepStates?.[entry.stepIndex]?.consumed) === JSON.stringify(entry.consumed)) :
      value.mixedCheckpoint.steps.length > 0 && value.mixedCheckpoint.steps.every(entry => entry.stepIndex === undefined) &&
      value.failure.step === value.completed + 1) && (!value.mixedCheckpoint.admittedKeys ||
      value.mixedCheckpoint.admittedKeys.length === value.plan.variant.operations.length)) &&
  (!value.mixedConflict || value.mixedConflict.step === value.failure.step && value.mixedConflict.operation === value.failure.operation),
  'Retained progress must belong to the original plan.');
export type RetainedRehearsalSequence = z.infer<typeof RetainedRehearsalSequenceSchema>;
export const DesktopCameraBorrowSchema = z.strictObject({ name: z.literal('editorial.camera-borrow'), ...Scene,
  expectedRevision: TimeMsSchema, action: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('source'), sourceToken: z.uuid().optional(), approvedHistory: ApprovedCameraSelectionSchema.optional() })
      .refine(row => !(row.sourceToken && row.approvedHistory)),
    z.strictObject({ kind: z.literal('inspect'), sequenceId: z.uuid(), preview: z.literal(true).optional() }),
    z.strictObject({ kind: z.literal('plan'), source: CameraBorrowSourceSchema, target: CameraBorrowTargetSchema, previewInEditor: z.boolean().optional() }),
    z.strictObject({ kind: z.literal('apply'), source: CameraBorrowSourceSchema, target: CameraBorrowTargetSchema,
      expectedPlanDigest: z.string().regex(/^[a-f0-9]{64}$/) }),
  ]) });
const DesktopEditorialRevealSchema = z.strictObject({ name: z.literal('editorial.reveal'), ...Scene,
  expectedRevision: TimeMsSchema, sequenceId: z.uuid(), action: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('list') }),
    z.strictObject({ kind: z.literal('inspect'), clueId: z.uuid(), audition: z.enum(['target', 'earliest']).optional(), evidenceId: z.uuid().optional() }).refine(row => !row.audition || !row.evidenceId),
    z.strictObject({ kind: z.literal('knowledge-at'), clueId: z.uuid(), characterId: z.uuid(), occurrenceId: z.uuid(), atMs: TimeMsSchema }),
    z.strictObject({ kind: z.literal('save'), clue: EditorialRevealSchema }),
    z.strictObject({ kind: z.literal('order-plan'), selection: EditorialRevealOrderSelectionSchema, previewInEditor: z.boolean().optional() }),
    z.strictObject({ kind: z.literal('order-apply'), selection: EditorialRevealOrderSelectionSchema, expectedPlanDigest: z.string().regex(/^[a-f0-9]{64}$/) }),
    z.strictObject({ kind: z.literal('move'), clueId: z.uuid(), audienceTargetMs: TimeMsSchema, standaloneSoundClipId: z.uuid().optional() }),
    z.strictObject({ kind: z.literal('move-visual'), clueId: z.uuid(), audienceTargetMs: TimeMsSchema,
      evidenceId: z.uuid(), previewOnly: z.literal(true).optional() }),
  ]) });
const EnsembleExtractPage = z.strictObject({ offset: z.int().positive(), sourceHash: z.string().regex(/^[a-f0-9]{64}$/u) });
const EnsembleExtractSelection = { ...Scene, expectedRevision: TimeMsSchema,
    shotId: z.uuid(), title: NameSchema, layerIds: z.array(z.uuid()).max(16), audioClipIds: z.array(z.uuid()).max(32).optional(),
    startMs: TimeMsSchema, endMs: TimeMsSchema, reference: EnsembleReferenceInputSchema.optional(), kinds: z.array(z.enum(['action', 'expression', 'preset', 'mouth', 'dialogue', 'sound', 'effect', 'prop', 'pose', 'pause', 'camera'])).min(1).max(11)
      .refine(items => new Set(items).size === items.length, 'Use unique extraction kinds.').optional(),
    comic: ComicExtractionSchema.optional(),
    continuation: EnsembleExtractPage.optional(),
    omissionContinuation: EnsembleExtractPage.optional(),
    expectedSourceHash: z.string().regex(/^[a-f0-9]{64}$/u).optional() };

const PropMouthContactShape = {
  propId: z.uuid(),
  actorId: z.uuid(),
  gripMarkId: z.uuid(),
  mouthMarkId: z.uuid(),
  graspFrame: z.number().int().nonnegative(),
  mouthFrame: z.number().int().nonnegative(),
  openEndFrame: z.number().int().nonnegative(),
  releaseFrame: z.number().int().nonnegative(),
};
const PropMouthActionInputSchema = z.union([z.strictObject({
  ...PropMouthContactShape,
  handId: z.uuid(),
  flightEndFrame: z.number().int().nonnegative(),
  releasePush: z.strictObject({ x: z.number().finite(), y: z.number().finite() }).optional(),
  depthMode: z.enum(['preserve', 'inherit']).optional(),
}), z.strictObject({
  ...PropMouthContactShape,
  mode: z.literal('align-authored'),
  companionIds: z.array(z.uuid()).optional(),
  palmHold: z.strictObject({ markId: z.uuid(), releaseFrame: z.number().int().nonnegative() }).optional(),
})]);

export const DesktopMusePropRevisionCommandSchema = z.strictObject({ name: z.literal('script.prop-revision'), ...Scene, expectedRevision: TimeMsSchema, action: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('plan'), request: MusePropRevisionRequestSchema }),
    z.strictObject({ kind: z.literal('apply'), request: MusePropRevisionRequestSchema, expectedDigest: z.hash('sha256'), confirm: z.literal(true) }),
    z.strictObject({ kind: z.literal('withdraw'), sourceId: z.uuid(), operationId: z.uuid(), confirm: z.literal(true) }),
  ]) });
export type DesktopMusePropRevisionCommand = z.infer<typeof DesktopMusePropRevisionCommandSchema>;

// The native creator uses the existing authenticated Main query and mutation
// route. Renderer IPC cannot name an arbitrary query, file or verified command.
export const DesktopMuseCausalWorkbenchQuerySchema = z.strictObject({
  name: z.literal('query'),
  target: z.strictObject({ kind: z.literal('script-source'), sourceId: z.uuid(), causalReview: MuseCausalReviewSchema }),
  snapshot: SessionSchema.extend({ revision: TimeMsSchema }),
});

export const DesktopMuseCausalBindingCommandSchema = z.strictObject({ name: z.literal('script.causal-binding'), ...Scene, expectedRevision: TimeMsSchema, action: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('plan'), request: MuseCausalBindingRequestSchema }),
    z.strictObject({ kind: z.literal('confirm'), request: MuseCausalBindingRequestSchema, expectedProof: z.hash('sha256'), confirm: z.literal(true) }),
    z.strictObject({ kind: z.literal('withdraw'), sourceId: z.uuid(), operationId: z.uuid(), confirm: z.literal(true) }),
  ]) });
export type DesktopMuseCausalBindingCommand = z.infer<typeof DesktopMuseCausalBindingCommandSchema>;

export const DesktopMuseCausalCutCommandSchema = z.strictObject({ name: z.literal('script.causal-cut'), ...Scene, expectedRevision: TimeMsSchema, action: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('plan'), request: MuseCausalShortenSchema }),
    z.strictObject({ kind: z.literal('apply'), request: MuseCausalShortenSchema, expectedDigest: z.hash('sha256') }),
    z.strictObject({ kind: z.literal('withdraw'), sourceId: z.uuid(), operationId: z.uuid(), confirm: z.literal(true) }),
  ]) });
export type DesktopMuseCausalCutCommand=z.infer<typeof DesktopMuseCausalCutCommandSchema>;

const EpisodeCompileEditorCommand = z.strictObject({ name: z.literal('episode.compile'), ...GuardedScene, shotId: z.uuid().optional(), mode: z.enum(['plan', 'apply']),
    sheet: z.union([z.strictObject({
      version: z.literal(1), backgroundLayerId: z.uuid().optional(),
      lines: z.array(z.strictObject({
        characterId: z.uuid(), layerId: z.uuid(), assetId: z.uuid().optional(), startMs: TimeMsSchema,
        mode: z.enum(['spoken', 'thought']), text: z.string().trim().min(1).max(8000),
        action: z.strictObject({ actionId: z.uuid(), startMs: TimeMsSchema, endMs: TimeMsSchema }).optional(),
        schedule: z.strictObject({
          durationMs: z.int().positive().optional(),
          sourceStartMs: TimeMsSchema.optional(), sourceEndMs: TimeMsSchema.optional(),
          subtitle: z.boolean().optional(), autoSpeech: z.boolean().optional(),
        }).optional(),
      }).refine(line => !!line.assetId || !!line.schedule, '录音或首排设置不能为空。')
        .refine(line => line.assetId ? line.schedule?.durationMs === undefined
          : line.schedule?.sourceStartMs === undefined && line.schedule?.sourceEndMs === undefined,
        '录音时长来自解码，只有未配音对白可指定估时；裁切需要录音。')).min(1).max(100),
      sounds: z.array(z.strictObject({ assetId: z.uuid(), startMs: TimeMsSchema,
        volume: z.number().min(0).max(1).optional() })).max(100).optional(),
      camera: z.array(z.strictObject({ timeMs: TimeMsSchema, zoom: z.number().positive(),
        centerX: z.number().optional(), centerY: z.number().optional() })).max(100).optional(),
      keys: z.array(z.strictObject({ layerId: z.uuid(), timeMs: TimeMsSchema,
        values: transformKeyframeValues })).max(100).optional(),
    }), EpisodeCompileMixedSheetSchema]),
  }).superRefine((command, ctx) => {
    if (command.sheet.version === 2 && (command.shotId !== undefined || command.mode === 'apply' && command.sheet.operation !== 'update'))
      ctx.addIssue({ code: 'custom', path: ['mode'], message: 'Version 2 requires per-shot targets; only existing-source updates may apply.' });
    if (command.sheet.version === 1 && !command.shotId)
      ctx.addIssue({ code: 'custom', path: ['shotId'], message: 'Version 1 requires a Shot ID.' });
  });

export const DesktopAutomationCommandSchema = z.discriminatedUnion('name', [
  DesktopEditorialRevealSchema,
  DesktopCameraBorrowSchema,
  DesktopRehearsalSchema,
  characterSteps.extend({ ...Scene, expectedRevision: TimeMsSchema }),
  z.strictObject({ name: z.literal('impact.rework.plan'),
    basis: z.discriminatedUnion('kind', [z.strictObject({ kind: z.literal('frozen'), jobId: z.uuid(), timeMs: TimeMsSchema }),
      z.strictObject({ kind: z.literal('live-reviewed') })]), ...Scene, expectedRevision: TimeMsSchema,
    locator: ImpactReworkLocatorSchema, edit: ImpactReworkEditSchema, protected: z.array(ImpactReworkProtectionSchema).max(16).optional(),
    preview: z.enum(['original', 'candidate']).optional() }),
  z.strictObject({ name: z.literal('impact.rework.apply'),
    basis: z.discriminatedUnion('kind', [z.strictObject({ kind: z.literal('frozen'), jobId: z.uuid(), timeMs: TimeMsSchema }),
      z.strictObject({ kind: z.literal('live-reviewed') })]), ...Scene, expectedRevision: TimeMsSchema,
    locator: ImpactReworkLocatorSchema, edit: ImpactReworkEditSchema, protected: z.array(ImpactReworkProtectionSchema).max(16).optional() }),
  z.strictObject({ name: z.literal('prop.group.create'), ...GuardedScene, input: z.strictObject({
    assetId: z.uuid(), count: z.number().int().min(1).max(99), columns: z.number().int().min(1).max(99),
    spacing: z.number().positive().max(1920), scale: z.number().positive(), x: z.number().finite(), y: z.number().finite() }) }),
  z.strictObject({ name: z.literal('prop.group.layout'), ...GuardedScene, groupId: z.uuid(), timeMs: TimeMsSchema.optional(), input: z.strictObject({
    columns: z.number().int().min(1).max(99), spacing: z.number().positive().max(1920), reverse: z.boolean().optional() }) }),
  z.strictObject({ name: z.literal('prop.group.member'), ...GuardedScene, groupId: z.uuid(), memberId: z.uuid(),
    timeMs: TimeMsSchema, action: z.enum(['independent', 'return']) }),
  z.strictObject({ name: z.literal('prop.handoff.plan'), ...Scene, expectedRevision: TimeMsSchema, shotId: z.uuid(),
    input: PropHandoffSchema, reach: HandoffReachSchema.optional(), previewInEditor: z.literal(true).optional() }),
  z.strictObject({ name: z.literal('prop.handoff.apply'), ...Scene, expectedRevision: TimeMsSchema, shotId: z.uuid(),
    input: PropHandoffSchema, reach: HandoffReachSchema.optional() }),
  z.strictObject({ name: z.literal('prop.handoff.catch.plan'), ...GuardedScene, input: AuthoredPropCatchSchema,
    previewInEditor: z.literal(true).optional() }),
  z.strictObject({ name: z.literal('prop.handoff.catch.apply'), ...GuardedScene, input: AuthoredPropCatchSchema }),
  z.strictObject({ name: z.literal('prop.mouth-action.plan'), ...GuardedScene, input: PropMouthActionInputSchema,
    previewInEditor: z.literal(true).optional() }),
  z.strictObject({ name: z.literal('prop.mouth-action.apply'), ...GuardedScene, input: PropMouthActionInputSchema }),
  z.strictObject({ name: z.literal('character.appearance-turn.plan'), ...Scene, expectedRevision: TimeMsSchema,
    shotId: z.uuid(), input: AppearanceTurnInputSchema, previewInEditor: z.literal(true).optional() }),
  z.strictObject({ name: z.literal('character.appearance-turn.apply'), ...Scene, expectedRevision: TimeMsSchema,
    shotId: z.uuid(), input: AppearanceTurnInputSchema }),
  z.strictObject({ name: z.literal('prop.rebound.plan'), ...Scene, expectedRevision: TimeMsSchema, shotId: z.uuid(),
    input: PropReboundInputSchema.omit({ shotId: true }), previewInEditor: z.literal(true).optional() }),
  z.strictObject({ name: z.literal('prop.rebound.apply'), ...Scene, expectedRevision: TimeMsSchema, shotId: z.uuid(),
    input: PropReboundInputSchema.omit({ shotId: true }) }),
  z.strictObject({ name: z.literal('prop.door-grip.plan'), ...Scene, expectedRevision: TimeMsSchema, shotId: z.uuid(), previewInEditor: z.boolean().optional(),
    input: DoorGripInputSchema.omit({ shotId: true }) }),
  z.strictObject({ name: z.literal('prop.door-grip.apply'), ...Scene, expectedRevision: TimeMsSchema, shotId: z.uuid(),
    input: DoorGripInputSchema.omit({ shotId: true }) }),
  z.strictObject({ name: z.literal('character.seat-support.plan'), ...Scene, expectedRevision: TimeMsSchema, shotId: z.uuid(), previewInEditor: z.boolean().optional(),
    input: SeatSupportInputSchema.omit({ shotId: true }) }),
  z.strictObject({ name: z.literal('character.seat-support.apply'), ...Scene, expectedRevision: TimeMsSchema, shotId: z.uuid(),
    input: SeatSupportInputSchema.omit({ shotId: true }) }),
  z.strictObject({ name: z.literal('character.reach.plan'), ...Scene, expectedRevision: TimeMsSchema, shotId: z.uuid(), previewInEditor: z.boolean().optional(),
    input: CharacterReachInputSchema.omit({ shotId: true }) }),
  z.strictObject({ name: z.literal('character.reach.apply'), ...Scene, expectedRevision: TimeMsSchema, shotId: z.uuid(),
    input: CharacterReachInputSchema.omit({ shotId: true }) }),
  DesktopDirectorCommandSchema,
  ReconcileProduction,
  z.object({ name: z.literal('state') }).strict(),
  z.strictObject({ name: z.literal('query'), target: QueryTargetSchema,
    snapshot: SessionSchema.extend({ revision: TimeMsSchema.optional() }).optional() }),
  z.strictObject({ name: z.literal('project.settings'), ...Scene, expectedRevision: TimeMsSchema,
    settings: z.strictObject({ title: NameSchema.optional(), exportPreferences: ExportPreferencesSchema.nullable().optional() })
      .refine(settings => settings.title !== undefined || settings.exportPreferences !== undefined, 'Provide at least one setting.') }),
  z.strictObject({ name: z.literal('character.appearance.read'), ...Scene, characterId: z.uuid(),
    expressionId: z.uuid().optional() }),
  z.strictObject({ name: z.literal('animation.frame.read'), ...Scene, animationId: z.uuid(),
    frameIndex: TimeMsSchema.max(1_000_000).optional() }),
  z.strictObject({ name: z.literal('asset.image.read'), ...Scene, assetId: z.uuid(),
    sampleIndex: TimeMsSchema.max(1_000_000).optional(), sourceTimeMs: z.number().finite().nonnegative().optional(),
    imageSequence: z.strictObject({ assetIds: z.array(z.uuid()).min(2).max(1200), fps: z.number().int().min(1).max(120) }).optional() })
    .refine(command => command.sampleIndex === undefined || command.sourceTimeMs === undefined, 'Choose frame index or elapsed source time.'),
  z.strictObject({ name: z.literal('asset.import'), ...Scene, expectedRevision: TimeMsSchema,
    imageSequence: ImageSequenceImport.optional(), videoFrames: VideoFramesImport.optional(), videoAudio: VideoAudioImport.optional(),
    paths: z.array(ProjectPathSchema).min(1).max(100), expectedSourceVersion: SelectedSourceVersionSchema.optional(), referenceRange: ReferenceMediaRangeSchema.optional() }),
  z.strictObject({ name: z.literal('asset.replacement.plan'), ...AssetReplacementShape }),
  z.strictObject({ name: z.literal('asset.replacement.apply'), ...AssetReplacementShape }),
  assetEditStep.extend({ ...Scene, expectedRevision: TimeMsSchema }),
  z.strictObject({ name: z.literal('asset.delete'), ...Scene, expectedRevision: TimeMsSchema, assetId: z.uuid(),
    confirmPermanent: z.literal(true) }),
  z.strictObject({ name: z.literal('graphic.native.create'), ...Scene, expectedRevision: TimeMsSchema,
    title: NameSchema.optional(), width: z.number().int().min(1).max(8192), height: z.number().int().min(1).max(8192) }),
  z.strictObject({ name: z.literal('graphic.native.draw'), ...Scene, expectedRevision: TimeMsSchema,
    animationId: z.uuid(), frameOrdinal: TimeMsSchema, layerIndex: TimeMsSchema.optional(),
    nodePath: GraphicNodePathSchema.optional(), regionRef: z.string().trim().min(1).max(128).optional(),
    drawing: NativeGraphicDrawingSchema, geometryOnly: z.boolean().optional(), paintEdits: NativeGraphicPaintEditsSchema.optional() }),
  z.strictObject({ name: z.literal('character.vector-skin.create'), ...Scene, expectedRevision: TimeMsSchema,
    characterId: z.uuid(), partId: z.uuid(), boneIds: z.array(z.uuid()).min(2).max(8) }),
  z.strictObject({ name: z.literal('character.vector-skin.paint'), ...Scene, expectedRevision: TimeMsSchema,
    characterId: z.uuid(), skinId: z.uuid(), stroke: VectorSkinBrushStrokeSchema }),
  z.strictObject({ name: z.literal('character.vector-skin.weight'), ...Scene, expectedRevision: TimeMsSchema,
    characterId: z.uuid(), skinId: z.uuid(), edit: VectorSkinAnchorEditSchema }),
  z.strictObject({ name: z.literal('graphic.palette.plan'), ...GraphicPaletteSelection, captureWorkshopAtMs: TimeMsSchema.optional() })
    .refine(step => paletteSelectionExclusive(step) && (step.captureWorkshopAtMs === undefined || (!step.batch && !step.workshop && !step.recipeSteps &&
      !step.colors && !step.layerNames && !step.visibility && !step.recipeName))),
  z.strictObject({ name: z.literal('graphic.palette.apply'), ...GraphicPaletteSelection })
    .refine(step => paletteSelectionExclusive(step) && (Boolean(step.batch) || Boolean(step.workshop) || Boolean(step.recipeSteps) || !!step.colors?.length || Boolean(step.visibility?.length))),
  z.strictObject({ name: z.literal('graphic.native.trace.plan'), ...Scene, expectedRevision: TimeMsSchema, assetId: z.uuid(),
    settings: NativeBitmapTraceOptionsSchema }),
  z.strictObject({ name: z.literal('graphic.native.trace.apply'), ...Scene, expectedRevision: TimeMsSchema, assetId: z.uuid(),
    settings: NativeBitmapTraceOptionsSchema, title: NameSchema.optional() }),
  z.strictObject({ name: z.literal('graphic.native.svg.inspect'), ...Scene, expectedRevision: TimeMsSchema,
    svg: EditableSvgInput }),
  z.strictObject({ name: z.literal('graphic.native.svg.import'), ...Scene, expectedRevision: TimeMsSchema,
    svg: EditableSvgInput, title: NameSchema.optional(), allowPartial: z.boolean().optional(),
    placement: z.strictObject({ shotId: z.uuid(), startTimeMs: TimeMsSchema }).optional() }),
  z.strictObject({ name: z.literal('graphic.native.svg.export'), ...Scene, expectedRevision: TimeMsSchema,
    animationId: z.uuid(), frameOrdinal: TimeMsSchema }),
  z.strictObject({ name: z.literal('graphic.native.boolean'), ...Scene, expectedRevision: TimeMsSchema,
    animationId: z.uuid(), frameOrdinal: TimeMsSchema, leftPath: GraphicNodePathSchema, rightPath: GraphicNodePathSchema,
    operation: NativeGraphicBooleanOperationSchema, apply: z.boolean().default(false) }),
  z.strictObject({ name: z.literal('graphic.native.attach'), ...Scene, expectedRevision: TimeMsSchema,
    animationId: z.uuid(), characterId: z.uuid(), partId: z.uuid().optional(), title: NameSchema,
    x: z.number().finite(), y: z.number().finite() }),
  z.strictObject({ name: z.literal('effects.adjustment.set'), ...GuardedScene, layerId: z.uuid().optional(),
    title: NameSchema.optional(), adjustment: LayerAdjustmentSchema, zIndex: z.number().int().nonnegative().safe().optional(),
    effectStack: LayerEffectStackSchema.optional() }),
  z.strictObject({ name: z.literal('effects.adjustment.inspect'), ...Scene, shotId: z.uuid() }),
  z.strictObject({ name: z.literal('effects.stack.edit'), ...GuardedScene,
    layerIds: z.array(z.uuid()).min(1).max(128), edit: LayerEffectStackEditSchema }),
  z.strictObject({ name: z.literal('effects.stack.inspect'), ...Scene, shotId: z.uuid(), layerId: z.uuid(), timeMs: TimeMsSchema.optional() }),
  z.strictObject({ name: z.literal('effects.emitter.set'), ...Scene, shotId: z.uuid(), expectedRevision: TimeMsSchema,
    layerId: z.uuid().optional(), assetId: z.uuid().nullable().optional(), title: NameSchema.optional(),
    position: z.strictObject({ x: z.number().finite(), y: z.number().finite() }).optional(),
    emitter: ParticleEmitterSchema.nullable() }),
  z.strictObject({ name: z.literal('effects.emitter.sample'), ...Scene, shotId: z.uuid(), layerId: z.uuid(), timeMs: TimeMsSchema }),
  z.strictObject({ name: z.literal('effects.foot-contact.observe'), ...GuardedScene, layerId: z.uuid(),
    camera: z.enum(['external-background', 'native-shot']),
    input: FootContactObservationSchema }),
  z.strictObject({ name: z.literal('effects.inspect'), ...Scene, shotId: z.uuid(),
    timeMs: TimeMsSchema.optional(), frame: z.number().int().nonnegative().safe().optional() }),
  effectMarkerStep.extend({ ...Scene, expectedRevision: TimeMsSchema }),
  effectAudioSyncPointStep.extend(GuardedScene),
  z.strictObject({ name: z.literal('effects.marker.foot-contact'), ...GuardedScene, edit: FootContactEditSchema }),
  effectBindStep.extend({ ...Scene, expectedRevision: TimeMsSchema }),
  effectAudioTimingStep.extend(GuardedScene),
  z.strictObject({ name: z.literal('review.grip-slip.check'), ...GuardedScene,
    handPoint: MarkedGripPoint,
    propPoint: MarkedGripPoint,
    gripStartFrame: z.number().int().nonnegative(),
    releaseFrame: z.number().int().positive(),
    baselineTakeId: z.uuid().optional(),
    candidateTakeId: z.uuid().optional(),
    slipThresholdPx: z.number().nonnegative().finite().optional(),
    occludedFrames: z.array(z.number().int().nonnegative()).optional(),
    preview: z.enum(['baseline', 'candidate']).optional(),
    previewFrameOffset: z.union([z.literal(-1), z.literal(0), z.literal(1)]).optional() })
    .refine(row => row.releaseFrame > row.gripStartFrame, '松手帧须晚于握住帧。'),
  z.strictObject({ name: z.literal('review.occlusion.check'), ...GuardedScene,
    occluderLayerId: z.uuid(),
    subjectLayerId: z.uuid().optional(),
    eyeRegion: z.strictObject({ x: z.number().finite(), y: z.number().finite(), width: z.number().positive().finite(), height: z.number().positive().finite() }),
    firstFrame: z.number().int().nonnegative(), lastFrame: z.number().int().nonnegative(),
    compareTakeId: z.uuid().optional(),
    eyeRegionSpace: z.enum(['display', 'subject-head']).optional(),
    jumpTo: z.enum(['peak','previous','next']).optional(),
    previewComparison: z.boolean().optional(),
    opaqueBoundsByAssetId: z.record(z.uuid(), z.strictObject({
      x: z.number().min(0).max(1), y: z.number().min(0).max(1),
      width: z.number().min(0).max(1), height: z.number().min(0).max(1),
    })).optional(),
    ignoredFrames: z.array(z.number().int().nonnegative()).max(500).optional() })
    .refine(row => row.lastFrame >= row.firstFrame, '结束帧不能早于起始帧。'),
  z.strictObject({ name: z.literal('shot.take.compose.plan'), ...GuardedScene,
    baseTakeId: z.uuid().optional(),
    selections: z.strictObject({ pauses: z.uuid().optional(), voice: z.uuid().optional(), expressions: z.uuid().optional(), audio: z.uuid().optional(), motion: z.uuid().optional() }),
    lockedDialogueIds: z.array(z.uuid()).max(100).optional(),
    fallbackConflictingChannels: z.boolean().optional(),
    previewInEditor: z.boolean().optional(),
    startTimeMs: TimeMsSchema.optional() }),
  z.strictObject({ name: z.literal('shot.take.compose.apply'), ...GuardedScene,
    baseTakeId: z.uuid().optional(),
    selections: z.strictObject({ pauses: z.uuid().optional(), voice: z.uuid().optional(), expressions: z.uuid().optional(), audio: z.uuid().optional(), motion: z.uuid().optional() }),
    lockedDialogueIds: z.array(z.uuid()).max(100).optional(),
    fallbackConflictingChannels: z.boolean().optional(),
    saveAsTakeName: NameSchema.optional() }),
  z.strictObject({ name: z.literal('editorial.occurrence.compose.plan'), ...Scene, previewInEditor: z.boolean().optional(), startTimeMs: TimeMsSchema.optional(), expectedRevision: TimeMsSchema,
    sequenceId: z.uuid(), occurrenceId: z.uuid(),
    selections: z.strictObject({ pauses: z.uuid().optional(), voice: z.uuid().optional(), expressions: z.uuid().optional(), audio: z.uuid().optional(), motion: z.uuid().optional() }),
    lockedDialogueIds: z.array(z.uuid()).max(100).optional(),
    fallbackConflictingChannels: z.boolean().optional(),
    saveAsTakeName: NameSchema.optional() }),
  z.strictObject({ name: z.literal('editorial.occurrence.compose.apply'), ...Scene, expectedRevision: TimeMsSchema,
    sequenceId: z.uuid(), occurrenceId: z.uuid(),
    selections: z.strictObject({ pauses: z.uuid().optional(), voice: z.uuid().optional(), expressions: z.uuid().optional(), audio: z.uuid().optional(), motion: z.uuid().optional() }),
    lockedDialogueIds: z.array(z.uuid()).max(100).optional(),
    fallbackConflictingChannels: z.boolean().optional(),
    saveAsTakeName: NameSchema.optional() }),
  z.strictObject({ name: z.literal('editorial.cue-retime.plan'), ...EditorialCueRetimeShape, preview: z.enum(['original','candidate']).optional() }),
  z.strictObject({ name: z.literal('editorial.cue-retime.apply'), ...EditorialCueRetimeShape }),
  z.strictObject({ name: z.literal('editorial.cue-retime.withdraw'), ...Scene, expectedRevision: TimeMsSchema, sequenceId: z.uuid(), occurrenceId: z.uuid(), takeId: z.uuid(), confirm: z.literal(true) }),
  z.strictObject({ name: z.literal('editorial.cue-retime-batch.plan'), ...Scene, expectedRevision: TimeMsSchema,
    input: EditorialCueRetimeBatchSchema, preview: z.enum(['original', 'candidate', 'alternative']).optional() }),
  z.strictObject({ name: z.literal('editorial.cue-retime-batch.apply'), ...Scene, expectedRevision: TimeMsSchema,
    input: EditorialCueRetimeBatchSchema, acceptAlternativeDigest: z.hash('sha256').optional() }),
  z.strictObject({ name: z.literal('effects.retime.plan'), ...GuardedScene, cueId: z.uuid(), targetTimeMs: TimeMsSchema,
    audioPolicy: EffectRetimeAudioPolicySchema.optional(), previewInEditor: z.literal(true).optional() }),
  z.strictObject({ name: z.literal('effects.retime.apply'), ...GuardedScene, cueId: z.uuid(), targetTimeMs: TimeMsSchema,
    audioPolicy: EffectRetimeAudioPolicySchema.optional(), expectedImpactDigest: z.hash('sha256').optional() }),
  z.strictObject({ name: z.literal('arsenal.note'), ...GuardedScene, edit: ArsenalNoteEditSchema }),
  z.strictObject({ name: z.literal('review.mark.create'), ...GuardedScene,
    expectedPick: StagePickTokenSchema, text: z.string().trim().min(1).max(500) }),
  z.strictObject({ name: z.literal('review.mark.occlusion-note'), ...GuardedScene, markId: z.uuid().optional(), confirm: z.literal(true), purpose: z.enum(['visible-hand', 'problem']).optional(), observation: z.strictObject({ jobId: z.uuid(), candidateId: z.uuid(), candidateVersion: z.int().positive(), frameIndex: z.int().nonnegative() }).optional() }).refine(row => Boolean(row.markId || row.purpose === 'problem' && row.observation)),
  z.strictObject({ name: z.literal('review.rework.plan'), ...ReviewReworkShape,
    previewInEditor: z.literal(true).optional() }),
  z.strictObject({ name: z.literal('review.rework.apply'), ...ReviewReworkShape }),
  z.strictObject({ name: z.literal('effects.unbind'), ...Scene, shotId: z.uuid(), expectedRevision: TimeMsSchema, cueId: z.uuid() }),
  z.strictObject({ name: z.literal('effects.burst.generate'), ...Scene, shotId: z.uuid(), expectedRevision: TimeMsSchema,
    sourceLayerId: z.uuid(), anchorLayerId: z.uuid().optional(), driver: EffectDriverSchema,
    startFrame: z.number().int().nonnegative().optional(), offsetFrames: z.number().int().min(-2400).max(2400).optional(),
    center: z.strictObject({ x: z.number().finite(), y: z.number().finite() }).optional(), radius: z.number().positive().finite(),
    durationFrames: z.number().int().min(1).max(2400), count: z.number().int().min(1).max(128).optional(),
    seed: z.number().int().safe(), style: z.enum(['burst', 'speed-lines', 'flash']).optional(),
    shakeStrength: z.number().finite().min(0).max(96).optional(), audioClipIds: z.array(z.uuid()).max(128).optional() }),
  z.strictObject({ name: z.literal('composition.create'), ...Scene, expectedRevision: TimeMsSchema,
    title: z.string().trim().min(1).max(200), durationMs: z.number().int().min(100),
    width: z.number().int().min(1).max(8192).optional(), height: z.number().int().min(1).max(8192).optional() }),
  z.strictObject({ name: z.literal('composition.place'), ...Scene, expectedRevision: TimeMsSchema,
    shotId: z.uuid(), compositionId: z.uuid(), x: z.number().finite().optional(), y: z.number().finite().optional() }),
  z.strictObject({ name: z.literal('composition.plan-seal'), ...Scene, expectedRevision: TimeMsSchema,
    shotId: z.uuid(), layerIds: z.array(z.uuid()).min(1).max(400), audioClipIds: z.array(z.uuid()).max(400).optional() }),
  z.strictObject({ name: z.literal('composition.performance.copy'), ...Scene, expectedRevision: TimeMsSchema, shotId: z.uuid(),
    layerIds: z.array(z.uuid()).min(1).max(32), audioClipIds: z.array(z.uuid()).max(32).optional(),
    title: NameSchema, startMs: TimeMsSchema, endMs: TimeMsSchema }),
  z.strictObject({ name: z.literal('composition.seal'), ...Scene, expectedRevision: TimeMsSchema,
    shotId: z.uuid(), title: z.string().trim().min(1).max(200), layerIds: z.array(z.uuid()).min(1).max(400),
    audioClipIds: z.array(z.uuid()).max(400).optional() }),
  z.strictObject({ name: z.literal('composition.independent'), ...Scene, expectedRevision: TimeMsSchema,
    shotId: z.uuid(), layerId: z.uuid(), title: z.string().trim().min(1).max(200) }),
  z.strictObject({ name: z.literal('composition.plan-unwrap'), ...Scene, expectedRevision: TimeMsSchema,
    shotId: z.uuid(), layerId: z.uuid() }),
  z.strictObject({ name: z.literal('composition.unwrap'), ...Scene, expectedRevision: TimeMsSchema,
    shotId: z.uuid(), layerId: z.uuid() }),
  z.strictObject({ name: z.literal('composition.parameter.expose'), ...Scene, expectedRevision: TimeMsSchema,
    compositionId: z.uuid(), title: z.string().trim().min(1).max(200), target: CompositionParameterTargetSchema }),
  z.strictObject({ name: z.literal('composition.parameter.set'), ...Scene, expectedRevision: TimeMsSchema,
    shotId: z.uuid(), layerId: z.uuid(), parameterId: z.uuid(), value: CompositionParameterValueSchema.nullable() }),
  z.strictObject({ name: z.literal('composition.crop'), ...Scene, expectedRevision: TimeMsSchema,
    compositionId: z.uuid(), crop: CompositionCropSchema.nullable() }),
  z.strictObject({ name: z.literal('composition.crop.instance'), ...Scene, expectedRevision: TimeMsSchema,
    shotId: z.uuid(), layerId: z.uuid(), crop: CompositionCropSchema.nullable() }),
  z.strictObject({ name: z.literal('composition.timing'), ...Scene, expectedRevision: TimeMsSchema,
    shotId: z.uuid(), layerId: z.uuid(), timing: CompositionPlaybackSchema.nullable() }),
  z.strictObject({ name: z.literal('composition.audio.volume'), ...Scene, expectedRevision: TimeMsSchema,
    shotId: z.uuid(), layerId: z.uuid(), volume: z.number().finite().min(0).max(2) }),
  z.strictObject({ name: z.literal('composition.audio.nudge'), ...GuardedScene,
    layerId: z.uuid(), parameterId: z.uuid(), parentFrames: z.number().int().min(-240).max(240) }),
  z.strictObject({ name: z.literal('composition.audio.inspect'), ...Scene, expectedRevision: TimeMsSchema,
    shotId: z.uuid(), layerId: z.uuid().optional(), timeMs: z.number().finite().nonnegative().optional() }),
  z.strictObject({ name: z.literal('composition.path.trace'), ...Scene, expectedRevision: TimeMsSchema,
    shotId: z.uuid(), path: z.array(z.uuid()).min(1), timeMs: z.number().finite().nonnegative() }),
  z.strictObject({ name: z.literal('composition.path.locate'), ...Scene, expectedRevision: TimeMsSchema,
    shotId: z.uuid(), path: z.array(z.uuid()).min(1), passes: z.array(z.number().int().nonnegative()),
    frameIndex: z.number().int().nonnegative(), movePlayhead: z.boolean().optional() }),
  z.strictObject({ name: z.literal('composition.enter'), ...Scene, expectedRevision: TimeMsSchema,
    compositionId: z.uuid(), layerId: z.uuid().optional() }),
  z.strictObject({ name: z.literal('composition.exit'), ...Scene, expectedRevision: TimeMsSchema }),
  z.strictObject({ name: z.literal('composition.list'), ...Scene }),
  z.strictObject({ name: z.literal('character.library.mode'), ...Scene, expectedRevision: TimeMsSchema,
    characterId: z.uuid(), entryId: z.uuid(), expectedVersionId: z.uuid(), mode: ResourceLibraryModeSchema }),
  z.strictObject({ name: z.literal('resource.library.installation.mode'), ...Scene, expectedRevision: TimeMsSchema,
    installationId: z.uuid(), expectedVersionId: z.uuid(), mode: ResourceLibraryModeSchema }),
  z.strictObject({ name: z.literal('resource.library'), ...Scene, expectedRevision: TimeMsSchema,
    libraryDirectory: DesktopLocalProjectPathSchema, operation: ResourceLibraryOperationSchema }),
  z.strictObject({ name: z.literal('resource.source'), ...Scene, expectedRevision: TimeMsSchema, sourceRoot: ProjectPathSchema,
    includeWholeShots: z.boolean().optional() }),
  z.strictObject({ name: z.literal('resource.part-source'), ...Scene, expectedRevision: TimeMsSchema,
    use: PartSourceUseSchema, includeLineage: z.literal(true).optional(), target: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('asset'), assetId: z.uuid() }),
      z.strictObject({ kind: z.literal('part'), shotId: z.uuid(), layerId: z.uuid(), partId: z.uuid(), timeMs: TimeMsSchema }),
    ]) }),
  z.strictObject({ name: z.literal('resource.preview'), ...ResourceSelection }),
  z.strictObject({ name: z.literal('resource.apply'), ...ResourceSelection,
    historicalUse: z.strictObject({ seriesId: z.string().min(1).max(128), resourceRecordId: z.string().min(1).max(128),
      sourceProjectId: z.uuid(), sourceRoot: ProjectPathSchema, sourceProjectUpdatedAt: z.string().datetime(),
      placement: z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('new-shot') }),
        z.strictObject({ kind: z.literal('segment'), shotId: z.uuid(), startMs: TimeMsSchema }),
        z.strictObject({ kind: z.literal('motion-preset'), shotId: z.uuid(), layerId: z.uuid(), timeMs: TimeMsSchema }),
        z.strictObject({ kind: z.literal('recipe'), shotId: z.uuid(), layerId: z.uuid(), startMs: TimeMsSchema,
          bindings: RecipeShape.bindings }),
        z.strictObject({ kind: z.literal('character-action'), shotId: z.uuid(), layerId: z.uuid(), startMs: TimeMsSchema,
          endMs: TimeMsSchema, playbackRate: z.number().min(CHARACTER_ACTION_SOURCE_MIN_RATE).max(CHARACTER_ACTION_SOURCE_MAX_RATE).optional() }).refine(input => input.startMs < input.endMs, 'Choose a positive action interval.'),
      ]),
    }).optional(),
  }).refine(input => !input.historicalUse || input.resources.length === 1, 'Historical application requires exactly one explicit resource.'),
  FormalFlaRasterSelectionSchema.extend({ name: z.literal('fla.raster.import'), ...Scene, expectedRevision: TimeMsSchema }),
  z.strictObject({ name: z.literal('fla.video.import'), ...Scene, expectedRevision: TimeMsSchema,
    jobId: z.uuid(), operationId: z.uuid(), videoName: FlaVideoImportRequestSchema.shape.videoName,
    shotId: z.uuid(), playbackMode: FlaVideoImportRequestSchema.shape.playbackMode,
    startTimeMs: FlaVideoImportRequestSchema.shape.startTimeMs,
    trimStartMs: FlaVideoImportRequestSchema.shape.trimStartMs, trimEndMs: FlaVideoImportRequestSchema.shape.trimEndMs,
    heldFrameIndex: FlaVideoImportRequestSchema.shape.heldFrameIndex, includeAudio: FlaVideoImportRequestSchema.shape.includeAudio,
    x: FlaVideoImportRequestSchema.shape.x, y: FlaVideoImportRequestSchema.shape.y,
  }),
  z.strictObject({ name: z.literal('fla.sequence.import'), ...Scene, expectedRevision: TimeMsSchema,
    jobId: z.uuid(), sequenceId: z.uuid(), mode: z.enum(['animation', 'images']), animationName: NameSchema.optional(),
    placement: FlaFrameSequenceCommitRequestSchema.shape.placement,
  }).refine(command => command.animationName === undefined || command.mode === 'animation', 'An animation name requires animation mode.')
    .refine(command => !command.placement || command.mode === 'animation', 'A placement requires animation mode.'),
  z.strictObject({ name: z.literal('fla.parts.import'), ...Scene, expectedRevision: TimeMsSchema,
    jobId: z.uuid(), previewId: z.uuid(), operationId: z.uuid(), title: NameSchema,
    confirmation: FlaCharacterCreateRequestSchema.shape.confirmation,
  }),
  z.strictObject({ name: z.literal('fla.parts.import.status'), ...Scene, operationId: z.uuid() }),
  z.strictObject({ name: z.literal('fla.graphic.import'), ...Scene, expectedRevision: TimeMsSchema,
    jobId: z.uuid(), previewId: z.uuid(), plan: FlaGraphicInstanceCommitRequestSchema.shape.plan,
    placement: FlaGraphicInstanceCommitRequestSchema.shape.placement,
    shotId: z.uuid().optional(), startTimeMs: TimeMsSchema.optional() }),
  z.strictObject({ name: z.literal('fla.snapshot.import'), ...Scene, expectedRevision: TimeMsSchema,
    jobId: z.uuid(), previewId: z.uuid(), inspectionSessionId: z.uuid(),
    refreshExpired: z.boolean().optional(),
    placement: FlaStaticSnapshotCommitRequestSchema.shape.placement,
    snapshot: z.strictObject({
      source: FlaStaticSnapshotCommitRequestSchema.shape.source,
      target: FlaStaticSnapshotCommitRequestSchema.shape.target,
      preview: FlaStaticSnapshotCommitRequestSchema.shape.preview,
    }),
  }),
  z.strictObject({ name: z.literal('fla.sound.import'), ...Scene, expectedRevision: TimeMsSchema,
    inspectionSessionId: z.uuid(), soundId: FlaSoundImportRequestSchema.shape.soundId }),
  z.strictObject({ name: z.literal('episode.retake'), ...Scene, expectedRevision: TimeMsSchema,
    mode: z.enum(['plan', 'apply']),
    inspectBatch: z.boolean().optional(),
    auditionDialogueId: z.uuid().optional(),
    comparisonEventId: z.uuid().optional(),
    selectedDialogueIds: z.array(z.uuid()).min(1).max(50).optional(),
    confirmManualMouthCollisions: z.array(z.strictObject({ dialogueId: z.uuid(), eventId: z.uuid() })).max(500).optional(),
    lines: z.array(z.strictObject({
      shotId: z.uuid(), dialogueId: z.uuid(), expectedText: z.string(), expectedAssetId: z.uuid(),
      text: z.string().trim().min(1).max(8000), assetId: z.uuid(), allowExtend: z.boolean().optional(),
      pausePolicy: z.enum(['borrow', 'tighten']).optional(),
      target: z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('occurrence'), sequenceId: z.uuid(), occurrenceId: z.uuid(), takeId: z.uuid().nullable() }),
        z.strictObject({ kind: z.literal('shared') }),
      ]).optional(),
      headPartIds: z.array(z.uuid()).min(1).max(128).optional(),
      listener: z.strictObject({ layerId: z.uuid(), expressionId: z.uuid(),
        beforeEndMs: z.int().positive(), holdMs: z.int().positive() }).optional(),
    })).min(1).max(50),
  }),
  EpisodeCompileEditorCommand,
  audioPlaceStep.extend({ ...Scene, expectedRevision: TimeMsSchema }),
  z.strictObject({ name: z.literal('audio.mix.preview'), ...GuardedScene, input:ShotSoundMixSchema }),
  z.strictObject({ name: z.literal('audio.mix.apply'), ...GuardedScene, input:ShotSoundMixSchema }),
  z.strictObject({ name: z.literal('audio.marker.remove'), ...GuardedScene, markerId:z.uuid() }),
  z.strictObject({ name: z.literal('audio.search'), ...GuardedScene, purpose:z.string().trim().max(260).optional(),
    trait:z.enum(['any','impact','sustained','bright','low']).default('any'),
    assetIds:z.array(z.uuid()).optional(), reference:SoundSourceSchema.optional() }),
  z.strictObject({ name: z.literal('audio.event.preview'), ...GuardedScene, input:EventSoundSchema }),
  z.strictObject({ name: z.literal('audio.event.apply'), ...GuardedScene, input:EventSoundSchema }),
  z.strictObject({ name: z.literal('audio.onset'), ...GuardedScene, clipId: z.uuid() }),
  z.strictObject({ name: z.literal('audio.batch.plan'), ...AudioBatchShape }),
  z.strictObject({ name: z.literal('audio.batch.apply'), ...AudioBatchShape, allowClamped: z.boolean().optional() }),
  audioEditStep.extend({ ...Scene, expectedRevision: TimeMsSchema }),
  z.strictObject({ name: z.literal('dialogue.create'), ...GuardedScene, pointTimeMs: TimeMsSchema,
    text: z.string().trim().min(1).max(8_000), speaker: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('narrator') }),
      z.strictObject({ kind: z.literal('character'), characterId: z.uuid(), voiceProfileId: z.uuid().optional(), voiceContext: z.enum(['speech', 'thought']).optional() }),
    ]) }),
  z.strictObject({ name: z.literal('dialogue.edit'), ...GuardedScene, dialogueId: z.uuid(), edit: GuardedDialogueEditSchema }),
  z.strictObject({ name: z.literal('dialogue.voice.splice.preview'), ...GuardedScene, dialogueId: z.uuid(),
    selection: DialogueVoiceSpliceInputSchema.omit({ shotId: true, dialogueId: true }), mode: z.enum(['fixed', 'ripple']) }),
  z.strictObject({ name: z.literal('dialogue.voice.splice.analyze'), ...GuardedScene, dialogueId: z.uuid(), apply: z.boolean().optional() }),
  z.strictObject({ name: z.literal('dialogue.voice.splice.plan'), ...GuardedScene, dialogueId: z.uuid(),
    selection: DialogueVoiceSpliceInputSchema.omit({ shotId: true, dialogueId: true }) }),
  z.strictObject({ name: z.literal('dialogue.script-line.plan'), ...GuardedScene,
    sourceId: z.uuid(), dialogueId: z.uuid(), text: z.string().trim().min(1).max(8_000) }),
  z.strictObject({ name: z.literal('dialogue.script-line.apply'), ...GuardedScene,
    sourceId: z.uuid(), dialogueId: z.uuid(), text: z.string().trim().min(1).max(8_000),
    expectedCurrentText: z.string().min(1).max(10_000) }),
  z.strictObject({ name: z.literal('dialogue.script-line.voice.plan'), ...GuardedScene,
    sourceId: z.uuid(), dialogueId: z.uuid(), text: z.string().trim().min(1).max(8_000),
    shortAssetId: z.uuid().optional(),
    assetId: z.uuid(), sourceStartMs: TimeMsSchema.optional(), sourceEndMs: TimeMsSchema.optional(),
    allowExtendShot: z.boolean().optional(), reservedTailSilenceMs: TimeMsSchema.optional(), lockedDialogueIds: z.array(z.uuid()).max(100).optional(),
    protectedRanges: z.array(z.strictObject({ startMs: TimeMsSchema, endMs: TimeMsSchema })).max(100).optional(),
    borrowableRanges: z.array(z.strictObject({ startMs: TimeMsSchema, endMs: TimeMsSchema })).max(100).optional(),
    soundCuePolicies: z.array(z.strictObject({ cueId: z.uuid(), clipId: z.uuid(), mode: z.enum(['follow', 'lock']) })).max(128).optional(),
    followGeneratedDialogueIds: z.array(z.uuid()).max(100).optional(),
    followPerformanceEventIds: z.array(z.uuid()).max(100).optional(),
    manualPerformancePolicy: z.enum(['keep-in-place', 'follow-dialogue']).optional() }),
  z.strictObject({ name: z.literal('dialogue.script-line.voice.preview'), ...GuardedScene,
    sourceId: z.uuid(), dialogueId: z.uuid(), text: z.string().trim().min(1).max(8_000),
    assetId: z.uuid(), shortAssetId: z.uuid().optional(), initialRecording: z.enum(['original', 'primary', 'short']).optional(), sourceStartMs: TimeMsSchema.optional(), sourceEndMs: TimeMsSchema.optional(),
    allowExtendShot: z.boolean().optional(), reservedTailSilenceMs: TimeMsSchema.optional(), lockedDialogueIds: z.array(z.uuid()).max(100).optional(),
    protectedRanges: z.array(z.strictObject({ startMs: TimeMsSchema, endMs: TimeMsSchema })).max(100).optional(),
    borrowableRanges: z.array(z.strictObject({ startMs: TimeMsSchema, endMs: TimeMsSchema })).max(100).optional(),
    soundCuePolicies: z.array(z.strictObject({ cueId: z.uuid(), clipId: z.uuid(), mode: z.enum(['follow', 'lock']) })).max(128).optional(),
    followGeneratedDialogueIds: z.array(z.uuid()).max(100).optional(),
    followPerformanceEventIds: z.array(z.uuid()).max(100).optional(),
    manualPerformancePolicy: z.enum(['keep-in-place', 'follow-dialogue']).optional(),
    expectedCurrentText: z.string().min(1).max(10_000), mode: z.enum(['keep', 'adjust', 'borrow-tail', 'borrow-pause', 'extend', 'tighten']), subtitleOpening: z.enum(['keep', 'onset']) }),
  z.strictObject({ name: z.literal('dialogue.script-line.voice.apply'), ...GuardedScene,
    sourceId: z.uuid(), dialogueId: z.uuid(), auditionKey: z.uuid().optional(), text: z.string().trim().min(1).max(8_000),
    assetId: z.uuid(), sourceStartMs: TimeMsSchema.optional(), sourceEndMs: TimeMsSchema.optional(),
    allowExtendShot: z.boolean().optional(), reservedTailSilenceMs: TimeMsSchema.optional(), lockedDialogueIds: z.array(z.uuid()).max(100).optional(),
    protectedRanges: z.array(z.strictObject({ startMs: TimeMsSchema, endMs: TimeMsSchema })).max(100).optional(),
    borrowableRanges: z.array(z.strictObject({ startMs: TimeMsSchema, endMs: TimeMsSchema })).max(100).optional(),
    soundCuePolicies: z.array(z.strictObject({ cueId: z.uuid(), clipId: z.uuid(), mode: z.enum(['follow', 'lock']) })).max(128).optional(),
    followGeneratedDialogueIds: z.array(z.uuid()).max(100).optional(),
    followPerformanceEventIds: z.array(z.uuid()).max(100).optional(),
    manualPerformancePolicy: z.enum(['keep-in-place', 'follow-dialogue']).optional(),
    expectedCurrentText: z.string().min(1).max(10_000), mode: z.enum(['keep', 'adjust', 'borrow-tail', 'borrow-pause', 'extend', 'tighten']), subtitleOpening: z.enum(['keep', 'onset']) }),
  z.strictObject({ name: z.literal('dialogue.recording-review'), ...GuardedScene,
    scriptSourceId: z.uuid(), recordingAssetId: z.uuid(), recordingEpisodeStartMs: TimeMsSchema,
    rows: z.array(RecordingReviewRowSchema).min(1).max(100),
  }),
  z.strictObject({ name: z.literal('dialogue.recording-review.decide'), ...GuardedScene,
    scriptSourceId: z.uuid(), recordingAssetId: z.uuid(), recordingEpisodeStartMs: TimeMsSchema,
    row: RecordingReviewRowSchema, decision: z.enum(['accept', 'decline', 'preview', 'withdraw']),
    auditionKey: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  }),
  z.strictObject({ name: z.literal('dialogue.alignment.inspect'), ...GuardedScene,
    recordingAssetId: z.uuid(), recordingEpisodeStartMs: TimeMsSchema,
    scriptSourceId: z.uuid().optional(),
    lines: z.array(z.strictObject({ ordinal: z.int().positive(), text: z.string().trim().min(1).max(1000), dialogueId: z.uuid().optional() })).min(1).max(100),
    timing: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('manual') }),
      z.strictObject({ kind: z.literal('local-asr') }),
      z.strictObject({ kind: z.literal('local-asr-result'),
        sourceSha256: z.string().regex(/^[a-f0-9]{64}$/u), sourceDurationMs: TimeMsSchema,
        engine: z.enum(['sherpa-onnx', 'whisper.cpp']), version: z.string().regex(/^[a-zA-Z0-9._+-]{1,64}$/u),
        cues: z.array(z.strictObject({ text: z.string().trim().min(1).max(1000),
          startMs: TimeMsSchema, endMs: TimeMsSchema })).max(300),
      }),
      z.strictObject({ kind: z.literal('local-alignment-result'),
        sourceSha256: z.string().regex(/^[a-f0-9]{64}$/u), sourceDurationMs: TimeMsSchema,
        engine: z.literal('sherpa-onnx'), version: z.string().regex(/^[a-zA-Z0-9._+-]{1,64}$/u),
        // This is a caller-supplied result for a selected original recording
        // window, not an assertion that the engine recognized the words.
        window: z.strictObject({ startMs: TimeMsSchema, endMs: TimeMsSchema }),
        cues: z.array(z.strictObject({ text: z.string().trim().min(1).max(1000),
          startMs: TimeMsSchema, endMs: TimeMsSchema })).max(300),
      }),
      z.strictObject({ kind: z.literal('srt'), text: z.string().max(128_000) }),
      z.strictObject({ kind: z.literal('time-table'), cues: z.array(z.strictObject({
        text: z.string().trim().min(1).max(1000), startMs: TimeMsSchema, endMs: TimeMsSchema,
      })).max(300) }),
    ]),
  }),
  z.strictObject({ name: z.literal('dialogue.schedule.plan'), ...DialogueScheduleShape }),
  z.strictObject({ name: z.literal('subtitle.style.edit'), ...Scene, expectedRevision: TimeMsSchema,
    styleId: z.uuid(), patch: SubtitleStyleOverrideSchema }),
  z.strictObject({ name: z.literal('motion.join.plan'), ...GuardedScene, input: MotionJoinSchema, previewInEditor: z.boolean().optional() }),
  z.strictObject({ name: z.literal('shot.mix.plan'), ...GuardedScene, input: ShotMixInputSchema, previewInEditor: z.boolean().optional() }),
  z.strictObject({ name: z.literal('shot.environment.plan'), ...GuardedScene, input: EnvironmentTakeSchema, previewInEditor: z.boolean().optional() }),
  z.strictObject({ name: z.literal('shot.environment.apply'), ...GuardedScene, input: EnvironmentTakeSchema,
    signature: z.string().length(64), takeName: NameSchema, activate: z.boolean() }),
  z.strictObject({ name: z.literal('shot.mix.apply'), ...GuardedScene, input: ShotMixInputSchema,
    signature: z.string().length(64), takeName: NameSchema, activate: z.boolean() }),
  z.strictObject({ name: z.literal('motion.join.review'), ...GuardedScene, input: MotionJoinSchema,
    signature: z.string().length(64), reject: z.boolean() }),
  z.strictObject({ name: z.literal('motion.join.apply'), ...GuardedScene, input: MotionJoinSchema,
    signature: z.string().length(64), saveAs: NameSchema.optional() }),
  z.strictObject({ name: z.literal('motion.mapping.sources'), ...GuardedScene, layerId: z.uuid(),
    query: z.string().trim().max(160).optional(), offset: z.int().min(0).optional() }),
  z.strictObject({ name: z.literal('motion.mapping.plan'), ...MotionMapShape }),
  z.strictObject({ name: z.literal('motion.template.plan'), ...MotionTemplateShape }),
  z.strictObject({ name: z.literal('motion.template.apply'), ...MotionTemplateShape }),
  z.strictObject({ name: z.literal('motion.mapping.apply'), ...MotionMapShape, allowPartial: z.boolean().optional(),
    confirmRecalibratedPivot: z.boolean().optional() })
    .refine(command => Boolean(command.rules?.length || command.boneRules?.length), 'Choose a Part or Bone mapping before applying.'),
  characterPartKeyframeStep.extend(GuardedScene),
  z.strictObject({ name: z.literal('dialogue.schedule.apply'), ...DialogueScheduleShape, extendShotToMs: TimeMsSchema.optional() }),
  z.strictObject({ name: z.literal('mouth.cue'), ...GuardedScene, layerId: z.uuid(), edit: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('set'), timeMs: TimeMsSchema, state: MouthCueStateSchema }),
    z.strictObject({ kind: z.literal('remove'), eventId: z.uuid() }),
  ]) }),
  z.strictObject({ name: z.literal('navigate'), ...Scene, shotId: z.uuid(),
    layerId: z.uuid().nullable().optional(), timeMs: TimeMsSchema.optional(),
    layerIds: z.array(z.uuid()).min(1).max(128).refine(ids => new Set(ids).size === ids.length).optional(),
    takeId: z.uuid().nullable().optional(), sequenceId: z.uuid().optional(), occurrenceId: z.uuid().optional(),
    focusTracks: z.enum(['selected', 'all']).optional(), groupAction: z.enum(['remember', 'restore']).optional(),
  }).refine(command => command.groupAction === 'restore'
    ? command.layerIds === undefined && command.layerId === undefined && command.timeMs === undefined &&
      command.takeId !== undefined && ((command.sequenceId === undefined) === (command.occurrenceId === undefined))
    : command.layerIds
    ? command.layerId === undefined && command.takeId !== undefined &&
      ((command.sequenceId === undefined) === (command.occurrenceId === undefined))
    : command.takeId === undefined && command.sequenceId === undefined && command.occurrenceId === undefined && command.focusTracks === undefined && command.groupAction === undefined,
  'Group navigation requires exact layerIds, active takeId (null for no Take), and paired sequence/occurrence IDs when specified.'),
  cameraEditStep.extend({ ...Scene, expectedRevision: TimeMsSchema }),
  z.strictObject({ name: z.literal('redo'), session: SessionSchema, expectedRevision: TimeMsSchema }),
  z.strictObject({ name: z.literal('project.create'), ...LifecycleGuard, parentDirectory: ProjectPathSchema, projectName: ProjectNameSchema }),
  z.strictObject({ name: z.literal('project.open'), ...LifecycleGuard, projectRoot: ProjectPathSchema, background: z.literal(true).optional() }),
  z.strictObject({ name: z.literal('project.close'), ...LifecycleGuard }),
  z.strictObject({ name: z.literal('project.save'), sessionId: LifecycleGuard.sessionId, expected: LifecycleGuard.expected }),
  ShotCreateSchema.extend({ ...Scene, expectedRevision: TimeMsSchema }),
  ShotRenameSchema.extend({ ...Scene, expectedRevision: TimeMsSchema }),
  z.strictObject({ name: z.literal('shot.edit'), ...GuardedScene, edit: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('finalize') }),
    z.strictObject({ kind: z.literal('unlock') }),
    z.strictObject({ kind: z.literal('take'), action: ShotTakeActionSchema }),
    z.strictObject({ kind: z.literal('duration'), durationMs: TimeMsSchema.min(SHOT_MIN_DURATION_MS) }),
    z.strictObject({ kind: z.literal('move'), index: TimeMsSchema }),
    z.strictObject({ kind: z.literal('delete'), confirm: z.literal(true) }),
    z.strictObject({ kind: z.literal('duplicate'), mode: z.enum(['full', 'structure-only']).optional(), includeNonDialogueAudio: z.boolean().optional() }),
  ]) }),
  z.strictObject({ name: z.literal('shot.structure'), ...Scene, action: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('split'), expectedRevision: TimeMsSchema, shotId: z.uuid(), cutMs: TimeMsSchema,
      operationId: z.uuid(), commit: z.boolean().default(false) }),
    z.strictObject({ kind: z.literal('merge'), expectedRevision: TimeMsSchema, operationId: z.uuid(), commit: z.boolean().default(false) }),
    z.strictObject({ kind: z.literal('list') }),
  ]) }),
  z.strictObject({ name: z.literal('editorial.otio'), ...Scene, action: OtioActionSchema }),
  z.strictObject({ name: z.literal('editorial.cut-continuity'), ...Scene, action: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('inspect'), sequenceId: z.uuid(), leftOccurrenceId: z.uuid(), rightOccurrenceId: z.uuid(),
      preview: z.enum(['left', 'right']).optional() }),
    z.strictObject({ kind: z.literal('approve'), expectedRevision: TimeMsSchema, sequenceId: z.uuid(),
      leftOccurrenceId: z.uuid(), rightOccurrenceId: z.uuid(), subjectKey: EditorialCutContinuitySubjectKeySchema,
      reason: z.string().trim().min(1).max(240), expectedScopeDigest: z.hash('sha256') }),
    z.strictObject({ kind: z.literal('revoke'), expectedRevision: TimeMsSchema, sequenceId: z.uuid(),
      leftOccurrenceId: z.uuid(), rightOccurrenceId: z.uuid(), subjectKey: EditorialCutContinuitySubjectKeySchema }),
    z.strictObject({ kind: z.literal('jump'), sequenceId: z.uuid(), leftOccurrenceId: z.uuid(), rightOccurrenceId: z.uuid(),
      side: z.enum(['left', 'right']), subjectKey: z.string().min(1).max(120).optional() }),
  ]) }),
  z.strictObject({ name: z.literal('editorial.vertical-cut'), ...Scene, expectedRevision: TimeMsSchema,
    action: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('fork.plan'), request: VerticalCutRequestSchema, preview: z.literal(true).optional() }),
      z.strictObject({ kind: z.literal('fork.apply'), request: VerticalCutRequestSchema, expectedPlanDigest: z.string().regex(/^[a-f0-9]{64}$/) }),
      z.strictObject({ kind: z.literal('insert.plan'), request: VerticalInsertRequestSchema, preview: z.literal(true).optional() }),
      z.strictObject({ kind: z.literal('insert.apply'), request: VerticalInsertRequestSchema, expectedPlanDigest: z.string().regex(/^[a-f0-9]{64}$/) }),
      z.strictObject({ kind: z.literal('remove-insert'), sequenceId: z.uuid(), occurrenceId: z.uuid(), confirm: z.literal(true) }),
      z.strictObject({ kind: z.literal('review'), sequenceId: z.uuid(), portrait: z.boolean().default(true), preview: z.literal(true).optional() }),
    ]) }),
  z.strictObject({ name: z.literal('editorial.camera-cut'), ...Scene, expectedRevision: TimeMsSchema,
    action: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('director.plan'), request: DirectorCameraRequestSchema, preview: z.literal(true).optional() }),
      z.strictObject({ kind: z.literal('director.apply'), request: DirectorCameraRequestSchema, expectedDigest: z.string().regex(/^[a-f0-9]{64}$/) }),
      z.strictObject({ kind: z.literal('three.plan'), request: SceneCutRequestSchema, preview: z.literal(true).optional() }),
      z.strictObject({ kind: z.literal('three.apply'), request: SceneCutRequestSchema, expectedDigest: z.string().regex(/^[a-f0-9]{64}$/) }),
      z.strictObject({ kind: z.literal('inspect'), sequenceId: z.uuid(), atMs: TimeMsSchema.optional(), preview: z.literal(true).optional() }),
      z.strictObject({ kind: z.literal('cut.apply'), request: SceneCutEditSchema }),
    ]) }),
  z.strictObject({ name: z.literal('editorial.presentation'), ...Scene, action: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('list'), sequenceId: z.uuid() }),
    z.strictObject({ kind: z.literal('save'), sequenceId: z.uuid(), expectedRevision: TimeMsSchema, profile: EditorialPresentationSchema }),
    z.strictObject({ kind: z.literal('play'), sequenceId: z.uuid(), profileId: z.uuid(), expectedRevision: TimeMsSchema }),
    z.strictObject({ kind: z.literal('srt.export'), sequenceId: z.uuid(), profileId: z.uuid().optional() }),
    z.strictObject({ kind: z.literal('srt.inspect'), sequenceId: z.uuid(), text: z.string().max(2_000_000), styleId: z.uuid().optional() }),
    z.strictObject({ kind: z.literal('subtitle.save'), sequenceId: z.uuid(), expectedRevision: TimeMsSchema,
      cues: z.array(EditorialSubtitleSchema).max(4096) }),
  ]) }),
  z.strictObject({ name: z.literal('editorial.mix'), ...Scene, action: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('inspect'), sequenceId: z.uuid(), atMs: TimeMsSchema.optional() }),
    z.strictObject({ kind: z.literal('save'), sequenceId: z.uuid(), expectedRevision: TimeMsSchema, mix: EditorialAudioMixSchema }),
    z.strictObject({ kind: z.literal('local-gain.save'), sequenceId: z.uuid(), expectedRevision: TimeMsSchema, input: LocalSfxGainRequestSchema }),
    z.strictObject({ kind: z.literal('local-gain.preview'), sequenceId: z.uuid(), expectedRevision: TimeMsSchema,
      input: LocalSfxGainRequestSchema, candidate: z.boolean(), isolated: z.boolean() }),
  ]) }),
  z.strictObject({ name: z.literal('editorial.sequence'), ...Scene, action: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('miss.declare'), expectedRevision: TimeMsSchema, sequenceId: z.uuid(), shotId: z.uuid(),
      expectedTakeId: z.uuid().nullable(), clue: EditorialReviewClueSchema }),
    z.strictObject({ kind: z.literal('airborne.declare'), expectedRevision: TimeMsSchema, sequenceId: z.uuid(), shotId: z.uuid(),
      expectedTakeId: z.uuid().nullable(), clue: EditorialReviewClueSchema }),
    z.strictObject({ kind: z.literal('deformation.declare'), expectedRevision: TimeMsSchema, sequenceId: z.uuid(), shotId: z.uuid(),
      expectedTakeId: z.uuid().nullable(), clue: EditorialReviewClueSchema }),
    z.strictObject({ kind: z.literal('take-audition'), expectedRevision: TimeMsSchema, sequenceId: z.uuid(), occurrenceId: z.uuid(),
      takeIds: z.tuple([z.uuid(), z.uuid(), z.uuid()]).refine(ids => new Set(ids).size === 3),
      atMs: TimeMsSchema, reason: z.string().trim().min(1).max(180) }),
    z.strictObject({ kind: z.literal('pickup.inspect'), expectedRevision: TimeMsSchema, input: PropPickupContinuitySchema }),
    z.strictObject({ kind: z.literal('pickup.compare'), expectedRevision: TimeMsSchema, input: PropPickupComparisonSchema,
      preview: z.enum(['original', 'proposal']).optional() }),
    z.strictObject({ kind: z.literal('pickup.apply'), expectedRevision: TimeMsSchema, input: PropPickupComparisonSchema,
      expectedPlanDigest: z.string().regex(/^[a-f0-9]{64}$/) }),
    z.strictObject({ kind: z.literal('pickup.shorten-plan'), expectedRevision: TimeMsSchema, sequenceId: z.uuid(), occurrenceId: z.uuid(), takeId: z.uuid(), pickupFrame: z.int().min(3).max(86_400),
      preview: z.enum(['original', 'proposal']).optional() }),
    z.strictObject({ kind: z.literal('pickup.shorten'), expectedRevision: TimeMsSchema, sequenceId: z.uuid(), occurrenceId: z.uuid(), takeId: z.uuid(), pickupFrame: z.int().min(3).max(86_400), expectedPlanDigest: z.string().regex(/^[a-f0-9]{64}$/) }),
    z.strictObject({ kind: z.literal('pickup.withdraw'), expectedRevision: TimeMsSchema, sequenceId: z.uuid(), occurrenceId: z.uuid(), takeId: z.uuid(), confirm: z.literal(true) }),
    z.strictObject({ kind: z.literal('transition.plan'), expectedRevision: TimeMsSchema, input: EditorialTransitionPlanSchema, play: z.literal(true).optional() }),
    z.strictObject({ kind: z.literal('transition.discard'), expectedRevision: TimeMsSchema, receipt: EditorialTransitionReceiptSchema, confirm: z.literal(true) }),
    z.strictObject({ kind: z.literal('transition.apply'), expectedRevision: TimeMsSchema, choice: EditorialTransitionChoiceSchema,
      reverse: z.literal(true).optional(), preview: z.literal(true).optional(), allowCrosscutVoiceTrim: z.literal(true).optional() }),
    z.strictObject({ kind: z.literal('inspect'), sequenceId: z.uuid().optional() }),
    z.strictObject({ kind: z.literal('select'), expectedRevision: TimeMsSchema, sequenceId: z.uuid().optional() }),
    z.strictObject({ kind: z.literal('save'), expectedRevision: TimeMsSchema, sequence: EditorialSequenceSchema,
      allowCrosscutVoiceTrim: z.literal(true).optional() }),
    z.strictObject({ kind: z.literal('occurrences'), expectedRevision: TimeMsSchema, sequenceId: z.uuid(),
      occurrences: z.array(EditorialOccurrenceSchema).max(2048), preserveVoice: EditorialVoiceGuardSchema.optional(),
      allowCrosscutVoiceTrim: z.literal(true).optional() }),
    z.strictObject({ kind: z.literal('references'), shotId: z.uuid() }),
    z.strictObject({ kind: z.literal('rebind'), expectedRevision: TimeMsSchema, sequenceId: z.uuid(), occurrenceId: z.uuid(), shotId: z.uuid(),
      allowCrosscutVoiceTrim: z.literal(true).optional() }),
    z.strictObject({ kind: z.literal('separate-artwork-occurrence'), expectedRevision: TimeMsSchema, sequenceId: z.uuid(), occurrenceId: z.uuid(),
      allowCrosscutVoiceTrim: z.literal(true).optional() }),
    z.strictObject({ kind: z.literal('story.search'), expectedRevision: TimeMsSchema, text: z.string().trim().min(1).max(200), offset: z.int().nonnegative().optional() }),
    z.strictObject({ kind: z.literal('story.preview'), expectedRevision: TimeMsSchema, target: StoryLocationSchema }),
    z.strictObject({ kind: z.literal('locate'), sequenceId: z.uuid(), timeMs: TimeMsSchema, jump: z.boolean().optional() }),
    z.strictObject({ kind: z.literal('play'), sequenceId: z.uuid(), expectedRevision: TimeMsSchema }),
  ]) }),
  z.strictObject({ name: z.literal('storyboard'), ...Scene, action: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('inspect'), shotId: z.uuid().optional() }),
    z.strictObject({ kind: z.literal('qa-exception'), expectedRevision: TimeMsSchema, grant: StoryboardExceptionSchema }),
    z.strictObject({ kind: z.literal('qa-revoke'), expectedRevision: TimeMsSchema, id: z.uuid() }),
    z.strictObject({ kind: z.literal('edit'), expectedRevision: TimeMsSchema, shotId: z.uuid(), notes: ShotStoryboardSchema }),
    z.strictObject({ kind: z.literal('play'), expectedRevision: TimeMsSchema }),
    z.strictObject({ kind: z.literal('duration'), expectedRevision: TimeMsSchema, commit: z.boolean().default(false),
      updates: z.array(z.strictObject({ shotId: z.uuid(), durationMs: TimeMsSchema.min(SHOT_MIN_DURATION_MS) })).min(1).max(32) }),
  ]) }),
  z.strictObject({ name: z.literal('recipe.save'), ...Scene, expectedRevision: TimeMsSchema,
    recipe: z.strictObject({ name: NameSchema, steps: z.array(ActionRecipeStepSchema).min(1).max(32) }),
    replaceId: z.uuid().optional() }),
  z.strictObject({ name: z.literal('recipe.capture-motion'), ...GuardedScene, layerId: z.uuid(),
    title: NameSchema, startMs: TimeMsSchema, endMs: TimeMsSchema }),
  z.strictObject({ name: z.literal('recipe.rename'), ...Scene, expectedRevision: TimeMsSchema, recipeId: z.uuid(), title: NameSchema }),
  z.strictObject({ name: z.literal('recipe.delete'), ...Scene, expectedRevision: TimeMsSchema, recipeId: z.uuid() }),
  z.strictObject({ name: z.literal('shot-template.save'), ...GuardedScene, title: NameSchema,
    includeNonDialogueAudio: z.boolean().optional(),
    staging: z.strictObject({ timeMs: TimeMsSchema, layerIds: z.array(z.uuid()) }).optional(),
  }).refine(input => !input.staging || !input.includeNonDialogueAudio, '布景只保留机位与选定图层，不含声音。'),
  z.strictObject({ name: z.literal('shot-template.save-many'), ...Scene, expectedRevision: TimeMsSchema,
    shots: z.array(z.strictObject({ shotId: z.uuid(), title: NameSchema, includeNonDialogueAudio: z.boolean().optional() }))
      .min(2).max(12).refine(items => new Set(items.map(item => item.shotId)).size === items.length, 'Select each Shot only once.') }),
  z.strictObject({ name: z.literal('shot-template.rename'), ...Scene, expectedRevision: TimeMsSchema, templateId: z.uuid(), title: NameSchema }),
  z.strictObject({ name: z.literal('shot-template.delete'), ...Scene, expectedRevision: TimeMsSchema, templateId: z.uuid() }),
  z.strictObject({ name: z.literal('animation-segment.save'), ...Scene, expectedRevision: TimeMsSchema,
    segment: ReusableAnimationSegmentSchema.omit({ id: true }), replaceId: z.uuid().optional() }),
  z.strictObject({ name: z.literal('animation-segment.plan'), ...GuardedScene, segmentId: z.uuid(), startTimeMs: TimeMsSchema }),
  z.strictObject({ name: z.literal('animation-segment.place'), ...GuardedScene, segmentId: z.uuid(), startTimeMs: TimeMsSchema }),
  z.strictObject({ name: z.literal('shot.from-template'), ...Scene, expectedRevision: TimeMsSchema,
    templateId: z.uuid(), title: ShotTitleSchema.optional(), durationMs: TimeMsSchema.min(SHOT_MIN_DURATION_MS).optional() }),
  z.strictObject({ name: z.literal('layer.place'), ...GuardedScene, source: LayerPlacementSchema,
    position: z.strictObject({ x: z.number().finite(), y: z.number().finite() }).optional(),
    initialScale: z.number().finite().optional(), cameraSpace: z.enum(['world', 'screen']).optional(),
    depth: z.strictObject({ side: z.enum(['behind', 'in-front-of']), layerId: z.uuid() }).optional() }),
  z.strictObject({ name: z.literal('casting.apply'), ...GuardedScene,
    candidate: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('character'), characterId: z.uuid() }),
      z.strictObject({ kind: z.literal('imported-image'), assetId: z.uuid(), title: NameSchema, expressionName: NameSchema.optional() }),
    ]),
    placement: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('place'), expressionId: z.uuid().optional(),
        position: z.strictObject({ x: z.number().finite(), y: z.number().finite() }).optional() }),
      z.strictObject({ kind: z.literal('replace-placeholder'), layerId: z.uuid(), migrateDialogues: z.boolean().optional() }),
    ]),
  }),
  z.strictObject({ name: z.literal('layer.layout.plan'), ...LayerLayoutShape }),
  z.strictObject({ name: z.literal('layer.copy.plan'), ...LayerCopyShape }),
  z.strictObject({ name: z.literal('layer.copy.apply'), ...LayerCopyShape }),
  z.strictObject({ name: z.literal('layer.layout.apply'), ...LayerLayoutShape, allowSkipped: z.boolean().optional() }),
  z.strictObject({ name: z.literal('layer.controller.create-and-bind'), ...GuardedScene,
    reuseExisting: z.boolean().optional(),
    childLayerIds: z.array(z.uuid()).min(1).max(100), timeMs: TimeMsSchema, pivot: ArrayPoint.optional() }),
  z.strictObject({ name: z.literal('layer.edit'), ...GuardedScene, layerId: z.uuid(), edit: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('rename'), title: ShotTitleSchema }),
    z.strictObject({ kind: z.literal('lock'), locked: z.boolean() }),
    z.strictObject({ kind: z.literal('visibility'), scope: z.literal('base'), visible: z.boolean() }),
    LayerCameraSpaceEditSchema,
    z.strictObject({ kind: z.literal('parent'), scope: z.literal('base'), parentLayerId: z.uuid().nullable(),
      timeMs: TimeMsSchema, target: LayerAttachmentTargetSchema.optional() })
      .refine(edit => edit.parentLayerId !== null || edit.target === undefined, 'A detached Layer cannot specify an attachment target.'),
    z.strictObject({ kind: z.literal('parent-key.set'), parentLayerId: z.uuid().nullable(), timeMs: TimeMsSchema,
      target: LayerAttachmentTargetSchema.optional(), depthMode: LayerParentKeyDepthModeSchema.optional() })
      .refine(edit => edit.parentLayerId !== null || edit.target === undefined, 'A detached key cannot specify an attachment target.'),
    z.strictObject({ kind: z.literal('parent-key.move'), fromTimeMs: TimeMsSchema, toTimeMs: TimeMsSchema }),
    z.strictObject({ kind: z.literal('parent-key.remove'), timeMs: TimeMsSchema }),
    z.strictObject({ kind: z.literal('reorder'), order: z.enum(['forward', 'backward', 'front', 'back']) }),
    z.strictObject({ kind: z.literal('delete'), timeMs: TimeMsSchema }),
    z.strictObject({ kind: z.literal('transform'), scope: z.literal('base'), mode: z.enum(['absolute', 'relative']),
      transform: z.strictObject({
        x: z.number().finite().optional(), y: z.number().finite().optional(),
        scaleX: z.number().finite().optional(), scaleY: z.number().finite().optional(),
        rotationDeg: z.number().finite().optional(), opacity: z.number().finite().optional(),
      }).refine(patch => Object.values(patch).some(value => value !== undefined), 'Provide an authored transform field.'),
    }),
  ]) }),
  z.strictObject({ name: z.literal('character.arm-ik.plan'), ...CharacterArmAimShape }),
  z.strictObject({ name: z.literal('character.arm-ik.apply'), ...CharacterArmAimShape }),
  z.strictObject({ name: z.literal('character.arm-chain.edit'), ...CharacterArmAddressShape,
    edit: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('save'), chain: CharacterArmChainSchema, title: NameSchema,
        chainId: z.uuid().optional(), role: CharacterArmChainKindSchema.optional() }),
      z.strictObject({ kind: z.literal('rename'), chainId: z.uuid(), title: NameSchema }),
      z.strictObject({ kind: z.literal('delete'), chainId: z.uuid() }),
    ]) }),
  z.strictObject({ name: z.literal('character.end-effector.edit'), ...GuardedScene, layerId: z.uuid(),
    edit: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('add'), lock: CharacterEndEffectorLockSchema.omit({ id: true }) }),
      z.strictObject({ kind: z.literal('pin'), timeMs: TimeMsSchema, lock: CharacterEndEffectorLockSchema.omit({ id: true, target: true }) }),
      z.strictObject({ kind: z.literal('update'), lockId: z.uuid(), patch: CharacterLockPatchSchema }),
      z.strictObject({ kind: z.literal('remove'), lockId: z.uuid() }),
      z.strictObject({ kind: z.literal('solve'), timeMs: TimeMsSchema }),
    ]) }),
  z.strictObject({ name: z.literal('character.body-pose.save'), ...BodyPoseShape, title: z.string().trim().min(1).max(64),
    partIds: BodyPoseTargetIds, boneIds: BodyPoseTargetIds })
    .refine(command => (command.partIds?.length ?? 0) + (command.boneIds?.length ?? 0) > 0, 'Select at least one Part or Bone.'),
  z.strictObject({ name: z.literal('character.body-pose.plan'), ...BodyPosePlacementShape }).refine(BodyPosePlacementValid),
  z.strictObject({ name: z.literal('character.body-pose.apply'), ...BodyPosePlacementShape }).refine(BodyPosePlacementValid),
  z.strictObject({ name: z.literal('character.body-pose.action'), ...BodyPoseShape, title: NameSchema,
    source: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('pose'), poseId: z.uuid(), durationMs: TimeMsSchema, ...BodyPosePlacementFields }),
      z.strictObject({ kind: z.literal('range'), startMs: TimeMsSchema, endMs: TimeMsSchema,
        partIds: z.array(z.uuid()).max(100), boneIds: z.array(z.uuid()).max(100), reference: ActionReferenceSelectionSchema.optional() }),
      z.strictObject({ kind: z.literal('bake'), startMs: TimeMsSchema, endMs: TimeMsSchema,
        partIds: z.array(z.uuid()).max(100), boneIds: z.array(z.uuid()).max(100),
        reference: ActionReferenceSelectionSchema.optional(),
        compact: z.boolean().optional(), retainedSourceTimesMs: z.array(TimeMsSchema).max(1200).optional() }),
    ]),
  }),
  z.strictObject({ name: z.literal('character.body-pose.delete'), ...BodyPoseShape, poseId: z.uuid() }),
  characterFaceKeyframeStep.extend(GuardedScene),
  characterBoneKeyframeStep.extend(GuardedScene),
  z.strictObject({ name: z.literal('timeline.keys.retime.plan'), ...TimelineKeyRetimeShape }),
  z.strictObject({ name: z.literal('timeline.keys.retime.apply'), ...TimelineKeyRetimeShape }),
  z.strictObject({ name: z.literal('timeline.clip-group.plan'), ...TimelineClipGroupShape }),
  z.strictObject({ name: z.literal('timeline.clip-group.apply'), ...TimelineClipGroupShape,
    expectedEffectiveDeltaMs: z.number().int().safe().optional() }),
  z.strictObject({ name: z.literal('timeline.shift.plan'), ...TimelineShiftShape }),
  z.strictObject({ name: z.literal('timeline.shift.apply'), ...TimelineShiftShape }),
  z.strictObject({ name: z.literal('timeline.gap.plan'), ...TimelineGapShape }),
  z.strictObject({ name: z.literal('timeline.gap.apply'), ...TimelineGapShape, extensionToMs: TimeMsSchema.nullable().optional() }),
  z.strictObject({ name: z.literal('motion-preset.list'), ...Scene, offset: TimeMsSchema.optional(),
    limit: z.number().int().min(1).max(100).optional() }),
  z.strictObject({ name: z.literal('motion-preset.save'), ...GuardedScene, layerId: z.uuid(), title: NameSchema,
    startMs: TimeMsSchema, endMs: TimeMsSchema, replaceId: z.uuid().optional() }),
  z.strictObject({ name: z.literal('motion.borrow.plan'), ...GuardedScene,
    sourceLayerId: z.uuid(),
    targets: z.array(z.strictObject({
      layerId: z.uuid(),
      directionX: z.union([z.literal(1), z.literal(-1)]).optional(),
      heightScale: z.number().positive().finite().optional(),
      delayFrames: z.number().int().nonnegative().optional(),
    })).min(1).max(64),
    sourceRangeMs: z.strictObject({ startMs: TimeMsSchema, endMs: TimeMsSchema })
      .refine(r => r.endMs >= r.startMs, '源区间终点不能早于起点。').optional(),
    previewInEditor: z.boolean().optional() }),
  z.strictObject({ name: z.literal('motion.borrow.apply'), ...GuardedScene,
    sourceLayerId: z.uuid(),
    targets: z.array(z.strictObject({
      layerId: z.uuid(),
      directionX: z.union([z.literal(1), z.literal(-1)]).optional(),
      heightScale: z.number().positive().finite().optional(),
      delayFrames: z.number().int().nonnegative().optional(),
    })).min(1).max(64),
    sourceRangeMs: z.strictObject({ startMs: TimeMsSchema, endMs: TimeMsSchema })
      .refine(r => r.endMs >= r.startMs, '源区间终点不能早于起点。').optional() }),
  z.strictObject({ name: z.literal('motion.borrow.reapply.plan'), ...GuardedScene,
    sourceLayerId: z.uuid(),
    targets: z.array(z.strictObject({
      layerId: z.uuid(),
      directionX: z.union([z.literal(1), z.literal(-1)]).optional(),
      heightScale: z.number().positive().finite().optional(),
      delayFrames: z.number().int().nonnegative().optional(),
      overwriteManualTimesMs: z.array(TimeMsSchema).max(256).optional(),
    })).min(1).max(64),
    sourceRangeMs: z.strictObject({ startMs: TimeMsSchema, endMs: TimeMsSchema })
      .refine(r => r.endMs >= r.startMs, '源区间终点不能早于起点。').optional(),
    previewInEditor: z.boolean().optional() }),
  z.strictObject({ name: z.literal('motion.borrow.reapply.apply'), ...GuardedScene,
    sourceLayerId: z.uuid(),
    targets: z.array(z.strictObject({
      layerId: z.uuid(),
      directionX: z.union([z.literal(1), z.literal(-1)]).optional(),
      heightScale: z.number().positive().finite().optional(),
      delayFrames: z.number().int().nonnegative().optional(),
      overwriteManualTimesMs: z.array(TimeMsSchema).max(256).optional(),
    })).min(1).max(64),
    sourceRangeMs: z.strictObject({ startMs: TimeMsSchema, endMs: TimeMsSchema })
      .refine(r => r.endMs >= r.startMs, '源区间终点不能早于起点。').optional() }),
  z.strictObject({ name: z.literal('motion-preset.plan'), ...GuardedScene, layerId: z.uuid(), timeMs: TimeMsSchema, presetId: z.uuid() }),
  z.strictObject({ name: z.literal('motion-preset.apply'), ...GuardedScene, layerId: z.uuid(), timeMs: TimeMsSchema, presetId: z.uuid() }),
  z.strictObject({ name: z.literal('motion-preset.rename'), ...Scene, expectedRevision: TimeMsSchema, presetId: z.uuid(), title: NameSchema }),
  z.strictObject({ name: z.literal('motion-preset.delete'), ...Scene, expectedRevision: TimeMsSchema, presetId: z.uuid(),
    detachRecipeReferences: z.boolean().optional() }),
  z.strictObject({ name: z.literal('layer.visual.edit'), ...GuardedScene, layerId: z.uuid(),
    edit: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('coverage-mask'), targetLayerIds: LayerCoverageMaskTargetsSchema.nullable() }),
      z.strictObject({ kind: z.literal('effects'), effects: LayerVisualEffectsSchema.nullable() }),
      z.strictObject({ kind: z.literal('camera-attachment'), attached: z.boolean() }),
      z.strictObject({ kind: z.literal('depth.base'), depth: LayerDepthSchema.nullable() }),
      z.strictObject({ kind: z.literal('depth.key'), timeMs: TimeMsSchema, depth: LayerDepthSchema.optional() }),
      z.strictObject({ kind: z.literal('depth.remove-key'), timeMs: TimeMsSchema }),
      z.strictObject({ kind: z.enum(['warp.bind', 'warp.add-pose', 'warp.remove-pose', 'warp.reset-pose']), timeMs: TimeMsSchema }),
      ...warpControlEdits,
      z.strictObject({ kind: z.literal('warp.density'), density: PinWarpMeshDensitySchema }),
      z.strictObject({ kind: z.literal('motion.bake'), startMs: TimeMsSchema, endMs: TimeMsSchema,
        proceduralIds: z.array(z.uuid()).max(12), characterControllerIds: z.array(z.uuid()).max(12).optional() }),
      z.strictObject({ kind: z.literal('motion.bake.key'), controllerId: z.uuid(), startMs: TimeMsSchema, key: ProceduralBakeKeySchema }),
      z.strictObject({ kind: z.literal('motion.bake.restore'), controllerId: z.uuid(), startMs: TimeMsSchema,
        legacyExpressionIds: z.array(z.uuid()).optional() }),
      z.strictObject({ kind: z.literal('motion.controllers'), controllers: LayerProceduralControllersSchema }),
      z.strictObject({ kind: z.literal('contact.mark'), timeMs: TimeMsSchema, mark: z.strictObject({
        id: z.uuid().optional(), name: NameSchema, kind: LayerContactKindSchema,
        start: LayerContactPointSchema, end: LayerContactPointSchema.optional(),
      }) }),
      z.strictObject({ kind: z.literal('contact.remove'), markId: z.uuid() }),
      z.strictObject({ kind: z.literal('warp.clear') }),
    ]) }),
  layerTemporalEditStep.extend(GuardedScene),
  layerKeyframeStep.extend({ ...Scene, expectedRevision: TimeMsSchema }),
  DialogueEditSchema.extend(CompatEditScene), DialogueAnchorEditSchema.extend(CompatEditScene), DialogueTimingEditSchema.extend(CompatEditScene), PresetEditSchema.extend(CompatEditScene), RecipeEditSchema.extend(CompatEditScene), UndoSchema.extend({ ...CompatEditScene, correctionOf: z.uuid().optional() }),
  z.strictObject({ name: z.literal('recipe.ensemble.exchange.capture'), ...Scene, expectedRevision: TimeMsSchema,
    shotId: z.uuid(), title: NameSchema, input: EnsembleExchangeCaptureSchema }),
  z.strictObject({ name: z.literal('recipe.ensemble.extract.plan'), ...EnsembleExtractSelection }),
  z.strictObject({ name: z.literal('recipe.ensemble.extract.apply'), ...EnsembleExtractSelection }),
  z.strictObject({ name: z.literal('crowd.reaction.plan'), ...GuardedScene, edit: CrowdReactionEditSchema }),
  z.strictObject({ name: z.literal('crowd.reaction.apply'), ...GuardedScene, edit: CrowdReactionEditSchema }),
  z.strictObject({ name: z.literal('recipe.ensemble.rhythm.plan'), ...GuardedScene, selection: EnsembleRhythmSelectionSchema }),
  z.strictObject({ name: z.literal('recipe.ensemble.rhythm.apply'), ...GuardedScene, selection: EnsembleRhythmSelectionSchema }),
  z.strictObject({ name: z.literal('recipe.ensemble.save'), ...Scene, expectedRevision: TimeMsSchema,
    title: NameSchema, recipeId: z.uuid().optional(), ensemble: EnsembleRecipeSchema }),
  z.strictObject({ name: z.literal('recipe.comic-instance.preview'), ...Scene, expectedRevision: TimeMsSchema, edit: ComicInstanceEditSchema }),
  z.strictObject({ name: z.literal('recipe.comic-instance.apply'), ...Scene, expectedRevision: TimeMsSchema, edit: ComicInstanceEditSchema }),
  z.strictObject({ name: z.literal('recipe.ensemble.preview'), ...Scene, expectedRevision: TimeMsSchema, run: EnsembleRecipeRunSchema }),
  z.strictObject({ name: z.literal('recipe.ensemble.apply'), ...Scene, expectedRevision: TimeMsSchema, run: EnsembleRecipeRunSchema }),
  z.object({ name: z.literal('recipe.preview'), ...RecipeShape, ...Scene }).strict(),
  z.strictObject({ name: z.literal('arrangement.edit'), ...Scene, shotId: z.uuid(), expectedRevision: TimeMsSchema, edit: IntentEditSchema }),
  z.strictObject({ name: z.literal('arrangement.plan'), ...Scene, ...IntentBindingShape }),
  z.strictObject({ name: z.literal('arrangement.apply'), ...Scene, ...IntentBindingShape, expectedRevision: TimeMsSchema, acceptActionChanges: z.boolean().optional() }),
  characterCreateStep.extend({ ...Scene, expectedRevision: TimeMsSchema }),
  characterCompositeCreateStep.extend({ ...Scene, expectedRevision: TimeMsSchema }),
  characterPartsCreateStep.extend({ ...Scene, expectedRevision: TimeMsSchema }),
  characterDefinitionEditStep.extend({ ...Scene, expectedRevision: TimeMsSchema }),
  characterPartInstanceEditStep.extend({ ...Scene, expectedRevision: TimeMsSchema }),
  characterBoneCreateStep.extend({ ...Scene, expectedRevision: TimeMsSchema }),
  characterBoneEditStep.extend({ ...Scene, expectedRevision: TimeMsSchema }),
  z.strictObject({ name: z.literal('action.edit'), ...GuardedScene, layerId: z.uuid(), edit: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('capture'), name: NameSchema, startMs: TimeMsSchema, endMs: TimeMsSchema,
      partIds: z.array(z.uuid()).min(1), headAnchorPartId: z.uuid().optional() }),
    z.strictObject({ kind: z.literal('place'), actionId: z.uuid(), eventId: z.uuid().optional(), name: NameSchema.optional(),
      startMs: TimeMsSchema, endMs: TimeMsSchema, weight: z.number().min(0).max(1).optional(),
      blend: CharacterActionBlendEditSchema.optional(),
      playbackRate: z.number().min(CHARACTER_ACTION_SOURCE_MIN_RATE).max(CHARACTER_ACTION_SOURCE_MAX_RATE).optional() }),
    z.strictObject({ kind: z.literal('remove'), eventId: z.uuid() }),
  ]) }),
  z.strictObject({ name: z.literal('action.source.edit'), ...GuardedScene, layerId: z.uuid(), eventId: z.uuid(), expectedActionId: z.uuid(),
    edit: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('mapping.set'), sourceStartMs: TimeMsSchema.optional(), sourceEndMs: TimeMsSchema.optional(),
        playbackRate: z.number().positive().optional(), loop: z.boolean().optional(), reverse: z.boolean().optional(),
        loopCount: z.number().int().min(1).max(1000).nullable().optional(), sourceEndBehavior: z.enum(['hold', 'release']).optional() })
        .refine(edit => edit.sourceStartMs !== undefined || (edit.sourceEndMs === undefined &&
          (edit.playbackRate !== undefined || edit.loop !== undefined || edit.reverse !== undefined ||
            edit.loopCount !== undefined || edit.sourceEndBehavior !== undefined)),
          'Provide a playback property, or set the source range with an explicit sourceStartMs.'),
      z.strictObject({ kind: z.literal('mapping.reset') }),
      z.strictObject({ kind: z.literal('instance.copy') }),
      z.strictObject({ kind: z.literal('instance.restore') }),
      z.strictObject({ kind: z.literal('key.upsert'), partId: z.uuid().optional(), boneId: z.uuid().optional(), loopIndex: z.int().nonnegative().optional(), sourceTimeMs: TimeMsSchema,
        values: z.partialRecord(AnimationPropertySchema, z.number()).refine(values => Object.keys(values).length > 0) }),
      z.strictObject({ kind: z.literal('key.delete'), partId: z.uuid().optional(), boneId: z.uuid().optional(), loopIndex: z.int().nonnegative().optional(), sourceTimeMs: TimeMsSchema }),
      z.strictObject({ kind: z.literal('key.copy'), partId: z.uuid().optional(), boneId: z.uuid().optional(), loopIndex: z.int().nonnegative().optional(), fromSourceTimeMs: TimeMsSchema,
        sourceTimeMs: TimeMsSchema, conflictPolicy: z.enum(['preserve', 'replace']).optional() }),
      z.strictObject({ kind: z.literal('key.easing'), partId: z.uuid().optional(), boneId: z.uuid().optional(), loopIndex: z.int().nonnegative().optional(), sourceTimeMs: TimeMsSchema, easing: AnimationInterpolationSchema }),
      z.strictObject({ kind: z.literal('keys.refine-amplitude'), entries: PrivateCharacterSourceAmplitudeSchema, preview: z.boolean().optional() }),
      z.strictObject({ kind: z.literal('keys.borrow-root-translation'), sourceCharacterId: z.uuid(), sourceActionId: z.uuid(),
        translationScale: z.number().positive().max(4), preview: z.boolean().optional() }),
      z.strictObject({ kind: z.literal('keys.group-move-shot'), targets: actionSourceTargets, preview: z.boolean().optional(),
        nodes: z.array(z.strictObject({ nodeId: z.string().regex(/^part:[0-9a-f-]+$/iu), shotTimesMs: z.array(TimeMsSchema).min(1).max(100) })).max(64),
        occurrence: z.strictObject({ sequenceId: z.uuid(), occurrenceId: z.uuid(), expectedTakeId: z.uuid().nullable() }).optional(),
        deltaFrames: z.int() }),
      z.strictObject({ kind: z.literal('keys.group-move'), targets: actionSourceTargets, deltaFrames: z.int(), preview: z.boolean().optional() }),
      z.strictObject({ kind: z.literal('keys.move'), partId: z.uuid().optional(), boneId: z.uuid().optional(), loopIndex: z.int().nonnegative().optional(), sourceTimesMs: z.array(TimeMsSchema).min(1).max(100),
        deltaFrames: z.int() }),
    ]).refine(edit => !('sourceTimeMs' in edit || edit.kind === 'keys.move') ||
      Boolean(edit.partId) !== Boolean(edit.boneId), 'Choose exactly one Part or Bone for a source key edit.') }),
  z.strictObject({ name: z.literal('graphic.shape.edit'), ...GuardedScene, layerId: z.uuid(), animationId: z.uuid(),
    ...GraphicNodeTargetShape, edit: GraphicShapeTweenEditSchema }),
  z.strictObject({ name: z.literal('graphic.node.author'), ...GuardedScene, layerId: z.uuid(), animationId: z.uuid(),
    ...GraphicNodeTargetShape,
    edit: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('transform'), scope: z.enum(['instance', 'definition']), matrix: FlaStructureMatrixV1Schema }),
      z.strictObject({ kind: z.literal('text'), scope: z.literal('instance'), characters: FlaGraphicTextValueSchema }),
      z.strictObject({ kind: z.literal('key.add'), scope: z.literal('definition'), internalTimeMs: TimeMsSchema,
        easing: FlaGraphicTransformEasingSchema.optional() }),
      z.strictObject({ kind: z.literal('key.transform'), scope: z.literal('definition'), internalTimeMs: TimeMsSchema,
        matrix: FlaStructureMatrixV1Schema }),
      z.strictObject({ kind: z.literal('key.easing'), scope: z.literal('definition'), internalTimeMs: TimeMsSchema,
        easing: FlaGraphicTransformEasingSchema }),
      z.strictObject({ kind: z.literal('key.remove'), scope: z.literal('definition'), internalTimeMs: TimeMsSchema }),
      z.strictObject({ kind: z.enum(['key.move', 'key.copy']), scope: z.literal('definition'),
        fromInternalTimeMs: TimeMsSchema, toInternalTimeMs: TimeMsSchema }),
    ]),
  }),
  z.strictObject({ name: z.literal('graphic.create'), ...GuardedScene, layerId: z.uuid(), frameOrdinal: TimeMsSchema,
    nodePaths: z.array(GraphicNodePathSchema).min(1).max(64), title: NameSchema.optional() }),
  z.strictObject({ name: z.literal('graphic.edit'), ...Scene, expectedRevision: TimeMsSchema,
    animationId: z.uuid(), scope: z.literal('definition'), edit: GraphicDefinitionEditSchema }),
  z.strictObject({ name: z.literal('graphic.instance.detach'), ...GuardedScene, layerId: z.uuid(),
    animationId: z.uuid(), title: NameSchema.optional() }),
  z.strictObject({ name: z.literal('character.appearance.source'), ...Scene }),
  z.object({ name: z.literal('character.appearance.plan'), ...CharacterAppearanceShape, sourceToken: z.uuid().optional(), ...Scene }).strict(),
  z.object({ name: z.literal('character.appearance.apply'), expectedRevision: TimeMsSchema, ...CharacterAppearanceShape, sourceToken: z.uuid().optional(), ...Scene }).strict(),
  z.strictObject({ name: z.literal('completion.plan'), ...Scene, choices: z.array(GenesisCompletionChoiceSchema).min(1).max(40) }),
  z.strictObject({ name: z.literal('completion.apply'), ...Scene, choices: z.array(GenesisCompletionChoiceSchema).min(1).max(40),
    expectedRevision: TimeMsSchema, allowPartial: z.boolean().optional(), acceptActionChanges: z.boolean().optional() }),
  z.strictObject({ name: z.literal('visual.supplement'), shotId: z.uuid(), order: SupplementOrderCommand, expectedRevision: TimeMsSchema, ...Scene }),
  z.strictObject({ name: z.literal('visual.plan'), edit: z.union([GenesisVisualEditSchema,
    z.strictObject({ kind: z.literal('gap-sources'), shotId: z.uuid(), layerId: z.uuid() })]), ...Scene }),
  z.strictObject({ name: z.literal('visual.apply'), planToken: z.uuid(), expectedRevision: TimeMsSchema, ...Scene }),
  z.strictObject({ name: z.literal('script.style.save'), ...Scene, expectedRevision: TimeMsSchema, style: DirectorStyleSchema }),
  z.strictObject({ name: z.literal('script.style.list'), ...Scene,
    backup: z.strictObject({ scope: DirectorPreferenceScopeSchema, family: DirectorPreferenceFamilySchema }).optional(),
    receiptShotId: z.uuid().optional() }),
  z.strictObject({ name: z.literal('script.style.preferences.manage'), ...Scene, expectedRevision: TimeMsSchema,
    action: DirectorPreferenceEditSchema }),
  z.strictObject({ name: z.literal('script.style.preferences.save'), ...Scene, expectedRevision: TimeMsSchema,
    scope: z.enum(['personal', 'series', 'episode']), values: DirectorPreferencePatchSchema.nullable() }),
  z.strictObject({ name: z.literal('rehearsal.follow-method'), ...Scene, expectedRevision: TimeMsSchema, action: FollowMethodActionSchema }),
  DesktopMusePropRevisionCommandSchema,
  DesktopMuseCausalBindingCommandSchema,
  DesktopMuseCausalCutCommandSchema,
  z.strictObject({ name: z.literal('script.rule-upgrade.apply'), ...Scene, expectedRevision: TimeMsSchema,
    sourceId: z.uuid(), ruleUpgrade: MuseRuleUpgradeSchema }),
  z.strictObject({ name: z.literal('script.rework.list'), ...Scene, sourceId: z.uuid() }),
  z.strictObject({ name: z.literal('script.rework.withdraw.preview'), ...Scene, sourceId: z.uuid(), receiptId: z.uuid() }),
  z.strictObject({ name: z.literal('script.rework.withdraw'), ...Scene, sourceId: z.uuid(), receiptId: z.uuid(), expectedRevision: TimeMsSchema }),
  z.strictObject({ name: z.literal('script.compare'), ...Scene, expectedRevision: TimeMsSchema,
    tokenA: z.uuid(), tokenB: z.uuid(), blockIndex: z.int().min(1).max(4000) }).refine(row => row.tokenA !== row.tokenB),
  z.object({ name: z.literal('script.plan'), ...ScriptCommandShape, inheritDirectorPreferences: z.literal(false).optional(), ...Scene }).strict(),
  z.object({ name: z.literal('script.apply'), ...ScriptCommandShape, inheritDirectorPreferences: z.literal(false).optional(), planToken: z.uuid().optional(), allowPartialConfirm: z.boolean().optional(), ...Scene }).strict(),
  z.object({ name: z.literal('batch'), ...Scene, expectedRevision: TimeMsSchema.optional(), operations: z.array(BatchEditSchema).min(1).max(128) }).strict(),
  z.object({ name: z.literal('sequence'), ...CompatEditScene, operations: z.array(z.union([EditSchema, UndoSchema, ProductionStep])).min(1).max(128) }).strict(),

  // R008 (Q84): Formal Animator commands sharing exact C02 domain services & EditorProjectStore transactions with GUI.
  z.strictObject({ name: z.literal('repeat.last'), ...Scene, expectedRevision: TimeMsSchema }),
  z.strictObject({ name: z.literal('c02.batch.plan'), ...Scene, expectedRevision: TimeMsSchema, operation: DesktopC02BatchOperationSchema }),
  z.strictObject({ name: z.literal('c02.batch'), ...Scene, expectedRevision: TimeMsSchema, operation: DesktopC02BatchOperationSchema }),
  z.strictObject({ name: z.literal('c02.config'), ...Scene, expectedRevision: TimeMsSchema, operation: DesktopC02ConfigOperationSchema }),
  z.strictObject({ name: z.literal('c02.shared-scene'), ...Scene, expectedRevision: TimeMsSchema, operation: DesktopC02SharedSceneOperationSchema }),
  z.strictObject({ name: z.literal('c02.timeline'), ...Scene, expectedRevision: TimeMsSchema, operation: DesktopC02TimelineOperationSchema }),
  z.strictObject({ name: z.literal('c02.controller'), ...Scene, expectedRevision: TimeMsSchema, operation: DesktopC02ControllerOperationSchema }),
  z.strictObject({ name: z.literal('c02.skin'), ...Scene, expectedRevision: TimeMsSchema, operation: DesktopC02SkinOperationSchema }),

  // Project AutoRig (V1–V5): Unified AutoRig & Universal Motion Retargeting commands.
  z.strictObject({ name: z.literal('character.knee-audition.plan'), ...Scene, expectedRevision: TimeMsSchema, shotId: z.uuid(),
    input: KneeAuditionSchema, preview: z.enum(['original', 'candidate']).optional() }),
  z.strictObject({ name: z.literal('character.knee-audition.apply'), ...Scene, expectedRevision: TimeMsSchema, shotId: z.uuid(),
    input: KneeAuditionSchema, placeholder: KneePlaceholderSchema.optional() }),
  z.strictObject({ name: z.literal('character.autorig.import.psd'), ...Scene, expectedRevision: TimeMsSchema,
    shotId: z.uuid(), sourcePath: z.string().trim().min(1).max(32_767),
    expectedSourceVersion: SelectedSourceVersionSchema.optional(), layerPaths: PsdLayerPathsSchema.optional(), appendLayerId: z.uuid().optional(), characterName: z.string().trim().min(1).max(48).optional(), operationId: z.uuid() }),
  z.strictObject({ name: z.literal('character.autorig.prepare'), ...Scene, operation: AutoRigPrepareOperationSchema }),
  z.strictObject({ name: z.literal('character.autorig.inspect'), ...Scene, operation: AutoRigInspectOperationSchema }),
  z.strictObject({ name: z.literal('character.autorig.edit'), ...Scene, expectedRevision: TimeMsSchema, operation: AutoRigEditOperationSchema }),
  z.strictObject({ name: z.literal('character.autorig.apply'), ...Scene, expectedRevision: TimeMsSchema, operation: AutoRigApplyOperationSchema }),
  z.strictObject({ name: z.literal('character.skin.mesh.generate'), ...Scene, expectedRevision: TimeMsSchema, ...AutoRigMeshGenerateOperationSchema.shape }),
  z.strictObject({ name: z.literal('motion.universal.list'), ...Scene }),
  z.strictObject({
    name: z.literal('motion.universal.capture'),
    ...Scene,
    expectedRevision: TimeMsSchema,
    nameValue: UniversalMotionCaptureParamsSchema.shape.name,
    category: UniversalMotionCaptureParamsSchema.shape.category,
    sourceCharacterId: UniversalMotionCaptureParamsSchema.shape.sourceCharacterId,
    sourceActionId: UniversalMotionCaptureParamsSchema.shape.sourceActionId,
    shotId: UniversalMotionCaptureParamsSchema.shape.shotId,
    layerId: UniversalMotionCaptureParamsSchema.shape.layerId,
    startMs: UniversalMotionCaptureParamsSchema.shape.startMs,
    endMs: UniversalMotionCaptureParamsSchema.shape.endMs,
    defaultRootMotionMode: UniversalMotionCaptureParamsSchema.shape.defaultRootMotionMode,
  }),
  z.strictObject({ name: z.literal('motion.universal.retarget.plan'), ...Scene, ...UniversalMotionRetargetPlanParamsSchema.shape }),
  z.strictObject({ name: z.literal('motion.universal.retarget.apply'), ...Scene, expectedRevision: TimeMsSchema, ...UniversalMotionRetargetApplyParamsSchema.shape }),
  z.strictObject({ name: z.literal('motion.universal.batch'), ...Scene, expectedRevision: TimeMsSchema, ...UniversalMotionBatchParamsSchema.shape }),
  z.strictObject({ name: z.literal('motion.universal.delete'), ...Scene, expectedRevision: TimeMsSchema, universalMotionId: z.uuid() }),
]);
const ExportRequestShape = { ...Scene, expectedRevision: TimeMsSchema, jobId: z.uuid(), outputPath: ProjectPathSchema,
  cameraMode: ExportPreparationCameraModeSchema.optional() };
const DesktopSaveAsCommandSchema = z.strictObject({ name: z.literal('project.save-as'), ...Scene, expectedRevision: TimeMsSchema, jobId: z.uuid(),
  parentDirectory: ProjectPathSchema, projectName: ProjectNameSchema, sealPackage: z.literal(true).optional(), splitManifest: z.literal(true).optional(), recoveryCopy: z.literal(true).optional(), sourceOperationId: z.uuid().optional(),
  // Absent preserves the ordinary/legacy full copy. An explicit empty set excludes all local notes.
  handoffNoteIds: z.array(z.uuid()).max(4096).refine(ids => new Set(ids).size === ids.length).optional() });
const JobIdentity = { jobId: z.uuid(), jobType: z.enum(['export', 'queue', 'observation']).optional() };
export const DesktopExportCommandSchema = z.discriminatedUnion('name', [
  z.strictObject({ name: z.literal('export.prepare'), ...ExportRequestShape, target: ExportTargetSchema,
    estimateReuse: z.boolean().optional(), checkProduction: z.boolean().optional() }),
  z.strictObject({ name: z.literal('observe.clip'), ...ExportRequestShape,
    range: z.strictObject({ startMs: TimeMsSchema, endMs: TimeMsSchema }), output: ExportOutputConfigurationSchema.optional() }),
  DesktopSaveAsCommandSchema,
  z.strictObject({ name: z.literal('export.start'), ...Scene, jobId: z.uuid(), retry: z.literal(true).optional() }),
  z.strictObject({ name: z.literal('export.mode'), ...Scene, jobId: z.uuid(), mode: IdleModeSchema }),
  z.strictObject({ name: z.literal('job.status'), ...JobIdentity, receiptMode: ReceiptModeSchema.optional() }),
  z.strictObject({ name: z.literal('job.cancel'), ...JobIdentity, sessionId: z.uuid().optional() }),
]);
export type DesktopExportCommand = z.infer<typeof DesktopExportCommandSchema>;
/** Read only a bounded portion of an original immutable job result. */
export const DesktopVideoResultReadCommandSchema = z.strictObject({ name: z.literal('job.result.read'), ...Scene,
  expectedRevision: TimeMsSchema, jobId: z.uuid(), nativeJobId: z.uuid().optional(),
  kind: z.enum(['video', 'diagnostic', 'project-package']).optional(),
  sha256: z.hash('sha256').optional(),
  byteOffset: TimeMsSchema.optional(), byteLimit: z.int().min(1).max(MAX_OBSERVATION_FRAME_CHUNK_BYTES).optional(),
}).refine(command => !command.kind || command.kind === 'video'
  ? Boolean(command.nativeJobId) && !command.sha256 : Boolean(command.sha256),
  'Use the exact original video or immutable sealed result reference.');
export type DesktopVideoResultReadCommand = z.infer<typeof DesktopVideoResultReadCommandSchema>;
const LibraryExtensions = z.array(z.enum(['png', 'jpg', 'jpeg', 'webp', 'svg', 'wav', 'mp3', 'fla', 'xfl', 'zip',
  'gif', 'mp4', 'mov', 'webm', 'psd', 'apng'])).min(1).max(16);
const LibrarySearchPhrase = z.string().trim().max(260);
const CastTerms = z.array(z.string().trim().min(1).max(120)).min(1).max(12);
const CastRole = z.strictObject({
  id: z.string().trim().min(1).max(64), must: CastTerms.optional(), any: CastTerms.optional(),
  prefer: CastTerms.optional(), exclude: CastTerms.optional(), beats: CastTerms.optional(),
  performanceBeats: z.array(z.strictObject({ phrase: CastTerms.element, orientation: z.enum(['front', 'back', 'side', 'left-side', 'right-side']).optional() })).min(1).max(12).optional(),
  lock: z.string().regex(/^#?[a-f0-9]{8}$/iu).optional(),
  profileOffset: z.int().nonnegative().optional(),
  purpose: z.enum(['same', 'explore', 'variant', 'continue']).optional(),
  continuityIdentityId: z.string().min(1).max(128).optional(),
}).refine(role => !!(role.must || role.any || role.beats || role.performanceBeats || role.lock),
  'Provide positive name conditions, beats, or a selected code.')
  .refine(role => !(role.beats && role.performanceBeats), 'Use either plain or structured performance beats.')
  .refine(role => (role.purpose !== 'same' && role.purpose !== 'variant' || !!role.lock) &&
    (role.purpose !== 'explore' || !role.lock) && (role.purpose === 'continue') === !!role.continuityIdentityId,
  'Same/variant requires a selected code; exploration must not lock one actor; continuation requires an explicit series identity.');

// A renderer can only request a native picker. Absolute destinations stay
// on the trusted desktop command boundary.
const TransferOptions = { apply: z.boolean().optional(), includeKnowledge: z.boolean().optional(), knowledgeOnly: z.boolean().optional(), ids: z.array(z.uuid()).min(1).optional(),
  issueOffset: z.int().nonnegative().optional(), sampleOffset: z.int().nonnegative().optional(), knowledgeSourceOffset: z.int().nonnegative().optional() };
export const ArsenalTransferSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('relocate'), destination: ProjectPathSchema, ...TransferOptions, expectedSourceVersion: z.string().min(1).max(256).optional(), expectedDestinationVersion: z.string().regex(/^[0-9a-f]{64}$/u).optional() }),
  z.strictObject({ type: z.literal('backup'), file: ProjectPathSchema, ...TransferOptions, knowledgeHandoff: z.literal(true).optional(), knowledgeDossierIds: z.array(z.hash('sha256')).min(1).max(48).refine(ids => new Set(ids).size === ids.length).optional(), expectedSourceVersion: z.string().min(1).max(256).optional() }),
  z.strictObject({ type: z.literal('restore'), file: ProjectPathSchema, ...TransferOptions, knowledgeDossierIds: z.array(z.hash('sha256')).min(1).max(48).refine(ids => new Set(ids).size === ids.length).optional(), expectedSourceVersion: z.string().min(1).max(256).optional(), expectedDestinationVersion: z.string().regex(/^[0-9a-f]{64}$/u).optional() }),
]);
export type ArsenalTransfer = z.infer<typeof ArsenalTransferSchema>;

const LibraryInspectFields = {
  root: ProjectPathSchema, relativePath: z.string().min(1).max(32_767), archiveEntry: z.string().min(1).max(32_767).optional(),
  expectedSource: z.string().min(1).max(256),
  libraryItemName: z.string().min(1).max(32_767).optional(), sourceTimelineIndex: z.int().min(0).max(10_000).optional(),
  frameIndex: TimeMsSchema.optional(),
};
const oneLibraryTarget = (item: { libraryItemName?: string; sourceTimelineIndex?: number }) =>
  (item.libraryItemName === undefined) !== (item.sourceTimelineIndex === undefined);
export const LibraryInspectionCandidateSchema = z.strictObject(LibraryInspectFields)
  .refine(oneLibraryTarget, 'Select a library symbol by full name or a document scene by timeline index.');
export const LibraryInspectionConsumerIdsSchema = z.array(z.uuid()).min(1).max(12)
  .refine(ids => new Set(ids).size === ids.length, 'Consumer IDs must be unique.');
const LibraryInspectionBudget = z.strictObject({ root: ProjectPathSchema, limit: z.int().min(0).max(12) });
// Survey commands discover a bounded FLA stage-name window; they never imply
// full-library rendering or charge more than the existing native item limits.
export const LibrarySurveyScopeSchema = z.strictObject({
  root: ProjectPathSchema, fileOffset: z.int().nonnegative().optional(),
  fileLimit: z.int().min(1).max(12), limit: z.int().min(0).max(12),
});
export const LibrarySurveyRequestSchema = z.strictObject({
  sources: z.array(LibrarySurveyScopeSchema).min(1).max(4),
  requirements: z.array(LibrarySearchPhrase.min(1)).min(1).max(12).optional(),
}).refine(row => row.sources.reduce((n, source) => n + source.fileLimit, 0) <= 12 &&
  new Set(row.sources.map(source => source.root)).size === row.sources.length &&
  (!row.requirements || new Set(row.requirements).size === row.requirements.length),
'Survey one bounded, non-repeating source window (at most twelve files per batch).');
export const LibraryInspectionQueueActionSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('survey-estimate'), survey: LibrarySurveyRequestSchema }),
  z.strictObject({ type: z.literal('survey-submit'), survey: LibrarySurveyRequestSchema, batchId: z.uuid(), retain: z.literal(true) }),
  z.strictObject({ type: z.literal('survey-refresh'), batchId: z.uuid(), retain: z.literal(true) }),
  z.strictObject({ type: z.literal('estimate'), candidates: z.array(LibraryInspectionCandidateSchema).min(1).max(12) }),
  z.strictObject({ type: z.literal('submit'), batchId: z.uuid(), retain: z.literal(true),
    candidates: z.array(LibraryInspectionCandidateSchema).min(1).max(12), budgets: z.array(LibraryInspectionBudget).min(1).max(12).optional(),
    cues: z.array(ArsenalSceneCueSchema).min(1).max(12).optional(),
    consumerIdsByCandidate: z.array(LibraryInspectionConsumerIdsSchema).min(1).max(12).optional(), currentConsumerId: z.uuid().optional(),
  }).refine(row => !row.cues || row.cues.length === row.candidates.length && row.cues.every((cue, index) => {
    const frame = row.candidates[index]!.frameIndex ?? 0;
    return !cue.range || frame >= cue.range.startFrameIndex && frame <= cue.range.endFrameIndex;
  }), 'Bind each scene cue to its exact inspected frame and source interval.').refine(row => row.consumerIdsByCandidate
    ? row.consumerIdsByCandidate.length === row.candidates.length &&
      (!row.currentConsumerId || row.consumerIdsByCandidate.some(ids => ids.includes(row.currentConsumerId!)))
    : row.currentConsumerId === undefined, 'Bind the exact submitted candidates to explicit consumer IDs.'),
  z.strictObject({ type: z.literal('update-consumers'), batchId: z.uuid(), expectedConsumerRevision: z.int().nonnegative(),
    removeConsumerIds: z.array(z.uuid()).min(1).max(144).refine(ids => new Set(ids).size === ids.length).optional(),
    currentConsumerId: z.uuid().nullable().optional(),
  }).refine(row => !!row.removeConsumerIds || row.currentConsumerId !== undefined),
  z.strictObject({ type: z.literal('set-budget'), batchId: z.uuid(), ...LibraryInspectionBudget.shape }),
  z.strictObject({ type: z.literal('status'), batchId: z.uuid().optional() }),
  z.strictObject({ type: z.literal('move'), batchId: z.uuid(), beforeId: z.uuid().nullable() }),
  z.strictObject({ type: z.literal('cancel'), batchId: z.uuid() }),
  z.strictObject({ type: z.literal('resume'), batchId: z.uuid() }),
  z.strictObject({ type: z.literal('dismiss'), batchId: z.uuid() }),
]);
export type LibraryInspectionQueueAction = z.infer<typeof LibraryInspectionQueueActionSchema>;

const LibraryVisualConditionFields = {
  text: LibrarySearchPhrase.min(1).optional(),
  references: z.array(z.strictObject({
    root: ProjectPathSchema, relativePath: z.string().min(1).max(32_767),
    expectedSource: z.string().min(1).max(256).optional(), region: LibraryFrameRegion.optional(),
    avoid: z.boolean().optional(), weight: z.number().positive().max(10).optional(),
    aspect: LibraryAspectSchema.optional(), candidateRegion: LibraryFrameRegion.optional(),
  }).refine(ref => !ref.candidateRegion || (!!ref.region && !!ref.expectedSource))).min(1).max(8).optional(),
  framing: z.enum(['full', 'subject']).optional(), method: z.enum(['auto', 'color-layout']).optional(),
  fileOffset: z.int().nonnegative().optional(), fileLimit: z.int().positive().max(100_000).optional(),
  limit: z.int().positive().max(50).optional(),
};
const hasPositiveVisualCondition = (condition: { text?: string; references?: { avoid?: boolean }[] }) =>
  !!condition.text || condition.references?.some(row => !row.avoid);
const LibrarySemanticSearchSchema = z.strictObject(LibraryVisualConditionFields)
  .refine(hasPositiveVisualCondition, 'Provide a description or a positive reference.');

export const DesktopLibraryCommandSchema = z.discriminatedUnion('name', [
  z.strictObject({ name: z.literal('library.shelf'), root: ProjectPathSchema, action: z.union([ArsenalShelfActionSchema, ArsenalTransferSchema]) }),
  z.strictObject({ name: z.literal('library.cast'), roots: z.array(ProjectPathSchema).min(1).max(16),
    preference: z.enum(castingPreferences).optional(),
    scope: z.enum(['fla-stage', 'fla-library']).optional(), file: z.string().trim().min(1).max(32_767).optional(),
    observePerformanceJoins: z.literal(true).optional(),
    roles: z.array(CastRole).min(1).max(16), limit: z.int().min(1).max(12).optional(),
    continuityContext: z.strictObject({ seriesId: z.string().min(1).max(128), episodeId: z.string().min(1).max(128),
      openingShotId: z.string().min(1).max(128), storyTime: TimeMsSchema, priorStoryTime: TimeMsSchema.optional(),
      styleScope: z.enum(['shot', 'episode', 'series']).optional(),
    }).refine(context => context.priorStoryTime === undefined || context.priorStoryTime < context.storyTime).optional(),
    detail: z.enum(['summary', 'standard', 'full']).optional(),
    fileOffset: z.int().nonnegative().optional(), fileLimit: z.int().positive().optional(),
  }).refine(c => new Set(c.roles.map(r => r.id)).size === c.roles.length &&
    !!c.continuityContext === c.roles.some(role => role.purpose === 'continue'), 'Use unique role labels and explicit context only for continuation.')
    .refine(c => !c.observePerformanceJoins || c.roles.some(role => (role.performanceBeats?.length ?? 0) >= 2), 'Observed joins require ordered performance steps.'),
  z.strictObject({ name: z.literal('library.visual'), roots: z.array(ProjectPathSchema).min(1).max(16),
    flaCandidates: z.array(LibraryInspectionCandidateSchema).min(1).max(12).optional(),
    // An optional discovery window uses the existing deep symbol catalog, not
    // arbitrary text-to-actor inference. One source's bounded page at a time.
    flaDiscovery: z.strictObject({
      fileOffset: z.int().nonnegative().max(1_000_000).optional(),
      symbolOffset: z.int().nonnegative().max(1_000_000).optional(),
      sourcePin: z.strictObject({ root: ProjectPathSchema, relativePath: LibraryInspectFields.relativePath,
        archiveEntry: LibraryInspectFields.archiveEntry, expectedSource: LibraryInspectFields.expectedSource }).optional(),
    }).refine(c => !!c.symbolOffset === !!c.sourcePin, 'A continued symbol page requires its original source identity.').optional(),
    search: LibrarySearchPhrase.optional(), ...LibraryVisualConditionFields,
  }).refine(hasPositiveVisualCondition, 'Provide a description or a positive reference.')
    .refine(c => !c.flaDiscovery || (!c.flaCandidates && c.fileOffset === undefined), 'Choose either explicit frames or the discovery cursor.'),
  z.strictObject({ name: z.literal('library.motion'), roots: z.array(ProjectPathSchema).min(1).max(16),
    offset: TimeMsSchema.max(1_000_000).optional(), limit: z.int().min(1).max(4).optional(),
    direction: z.enum(['left', 'right', 'up', 'down', 'mixed', 'stationary']).optional(),
    minDisplacement: z.number().nonnegative().optional(), maxDisplacement: z.number().nonnegative().optional(),
    minPathLength: z.number().nonnegative().optional(), minExcursion: z.number().nonnegative().optional(),
    minTurns: z.int().min(0).max(22).optional(),
    resume: FlaMotionCursorSchema.extend({ digest: z.hash('sha256'), relativePath: z.string().min(1).max(32_767) }).optional(),
    minSpeed: z.number().nonnegative().optional(), maxSpeed: z.number().nonnegative().optional(),
  }).refine(c => (c.minDisplacement ?? 0) <= (c.maxDisplacement ?? Infinity) && (c.minSpeed ?? 0) <= (c.maxSpeed ?? Infinity)),
  z.strictObject({ name: z.literal('library.search'), roots: z.array(ProjectPathSchema).min(1).max(16),
    refreshSubtree: z.string().min(1).max(32_767).refine(value => value === '.' ||
      value.split('/').every(part => part && part !== '.' && part !== '..' && !/[\\:\0]/u.test(part))).optional(),
    scope: z.enum(['fla-stage', 'fla-library', 'fla-scenes', 'image-sequences', 'media']).optional(), file: z.string().min(1).max(32_767).optional(),
    fileOffset: z.int().nonnegative().optional(), fileLimit: z.int().positive().optional(),
    search: LibrarySearchPhrase.optional(), pathFilter: LibrarySearchPhrase.optional(),
    exactName: z.literal(true).optional(), semantic: LibrarySemanticSearchSchema.optional(), extensions: LibraryExtensions.optional(),
    offset: TimeMsSchema.max(1_000_000).optional(), limit: z.number().int().min(1).max(100).optional(),
    queries: z.array(z.strictObject({ id: z.string().regex(/^[a-zA-Z][\w-]{0,63}$/u),
      search: LibrarySearchPhrase.optional(), extensions: LibraryExtensions.optional(),
      offset: TimeMsSchema.max(1_000_000).optional(), limit: z.number().int().min(1).max(24).optional(),
    })).min(1).max(16).optional(),
  }).refine(c => !(c.exactName || c.semantic) || (!c.queries && !c.refreshSubtree &&
    (c.scope === undefined || c.scope === 'fla-stage' || c.scope === 'fla-library') &&
    (!!c.search?.trim() || !!c.semantic)), 'Combined search requires one original symbol name or a visual condition.'),
  z.strictObject({ name: z.literal('library.inspect'), ...LibraryInspectFields,
    motionSelection: z.strictObject({ digest: z.string().regex(/^[0-9a-f]{64}$/u), startFrameIndex: TimeMsSchema.max(99_999), endFrameIndex: TimeMsSchema.max(99_999),
      occurrenceSymbol: z.string().min(1).max(500), sourceLayerName: z.string().min(1).max(500) })
      .refine(r => r.endFrameIndex > r.startFrameIndex && r.endFrameIndex - r.startFrameIndex < 24).optional(),
    resume: z.strictObject({ id: z.uuid(), sourceVersion: z.string().min(1).max(512).optional(),
      reuse: z.strictObject({ jobId: z.uuid(), resumeId: z.uuid(), previewId: z.uuid() }).optional(),
    }).optional(),
  }).refine(c => oneLibraryTarget(c) && (!c.motionSelection || c.frameIndex === c.motionSelection.startFrameIndex), 'Select an exact target and motion start frame.'),
  z.strictObject({ name: z.literal('library.inspect.queue'), action: LibraryInspectionQueueActionSchema }),
  z.strictObject({ name: z.literal('library.inspect.status'), jobId: z.uuid() }),
  z.strictObject({ name: z.literal('library.inspect.frames'), jobId: z.uuid(), previewId: z.uuid(),
    search: z.string().trim().max(120).optional(), offset: TimeMsSchema.max(100_000).optional(),
    sampleLimit: z.int().min(2).max(12).optional(), motionRange: FlaSourceMotionRangeSchema.optional(),
    motionCuts: z.array(z.strictObject({ label: z.string().trim().min(1).max(80).optional(),
      startFrameIndex: TimeMsSchema.max(99_999), endFrameIndex: TimeMsSchema.max(99_999) })
      .refine(cut => cut.startFrameIndex < cut.endFrameIndex)).min(1).max(12).optional() }),
  z.strictObject({ name: z.literal('library.inspect.frame'), jobId: z.uuid(), previewId: z.uuid(),
    frameIndex: TimeMsSchema.max(99_999) }),
  z.strictObject({ name: z.literal('library.inspect.cancel'), jobId: z.uuid(),
    board: z.strictObject({ resumeId: z.uuid(), sourceVersion: z.string().min(1).max(512), previewId: z.uuid().optional() }).optional() }),
  z.strictObject({ name: z.literal('library.preview'), mode: z.enum(['preview', 'select', 'retrieve']).optional(),
    purpose: z.literal('external-analysis').optional(), candidates: z.array(z.strictObject({
    flaJobId: z.uuid().optional(), verifyVideo: z.literal(true).optional(), videoCue: LibraryVideoCueSchema.optional(), verifyAudio: z.literal(true).optional(), referenceRange: ReferenceMediaRangeSchema.optional(),
    auditionRange: ReferenceMediaRangeSchema.optional(), motion: z.union([z.boolean(), z.enum(['with-audio', 'frames'])]).optional(), layerImages: z.boolean().optional(), sequence: ImageSequenceWindow.optional(),
    root: ProjectPathSchema, relativePath: z.string().min(1).max(32_767), archiveEntry: z.string().min(1).max(32_767).optional(),
    expectedSource: z.string().min(1).max(256).optional(),
  })).min(1).max(6) }).refine(command => command.mode !== 'retrieve' ||
    (command.candidates.length === 1 && !!command.candidates[0]?.expectedSource &&
      Object.keys(command.candidates[0]).every(key => ['root', 'relativePath', 'expectedSource'].includes(key))),
    'Retrieve only one explicitly selected file with its current metadata version.').refine(command =>
      !command.candidates.some(item => item.verifyVideo || item.verifyAudio) || (command.candidates.length === 1 &&
        !(command.candidates[0]?.verifyVideo && command.candidates[0]?.verifyAudio) &&
        command.mode !== 'retrieve' && command.mode !== 'select' && !!command.candidates[0]?.expectedSource),
    'Verify only one explicitly selected media preview.').refine(command =>
      command.candidates.every(item => !item.videoCue || (item.verifyVideo && (!item.referenceRange || item.videoCue === 'analysis') && !item.motion && !item.sequence && !item.flaJobId && !command.purpose)),
    'Search cues only in a pinned local video.').refine(command =>
      command.purpose !== 'external-analysis' || ((command.mode === undefined || command.mode === 'preview') &&
        command.candidates.every(item => !!item.expectedSource && !item.sequence && !item.flaJobId)),
    'External-analysis preparation requires explicitly selected versions and ordinary single-source previews.'),
]);
export type DesktopLibraryCommand = z.infer<typeof DesktopLibraryCommandSchema>;
export const DesktopReferenceFootContactSchema = z.strictObject({ name: z.literal('effects.foot-contact.reference'), ...GuardedScene,
    layerId: z.uuid(), assetId: z.uuid(), firstFrame: TimeMsSchema, lastFrame: TimeMsSchema,
    shoeAnchors: ReferenceShoeAnchorsSchema.optional(), anchors: z.array(ReferenceFootAnchorSchema).max(MAX_REFERENCE_FOOT_ANCHORS).optional() });
// Series evidence is issued only by the saved-source service, never by generic live exports.
const DesktopQueueSubmission = QueueSubmissionSchema.omit({ series: true });
export const DesktopMuseReadingArchiveSchema = z.strictObject({
  name: z.literal('source.archive'), ...Scene, expectedRevision: TimeMsSchema,
  workId: z.uuid(), version: z.string().trim().min(1).max(120), action: MuseReadingActionSchema,
});
export const DesktopProductionFeedbackDraftSchema = z.strictObject({
  name: z.literal('production.feedback-draft'), ...Scene, operationId: z.uuid(), generation: z.uuid().optional(),
  action: FeedbackDraftActionSchema,
});

// Shared local portable-copy actions; the GUI below narrows the same native contract.
const PortableReceiveSchema = z.strictObject({ kind: z.literal('receive'), packagePath: ProjectPathSchema, sha256: z.hash('sha256'),
  parentDirectory: ProjectPathSchema, projectName: ProjectNameSchema, allowMissing: z.boolean().optional() });
export const PortableProjectHandoffActionSchema = z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('inspect'), packagePath: ProjectPathSchema, sha256: z.hash('sha256'), assetOffset: TimeMsSchema.optional() }),
    z.strictObject({ kind: z.literal('read'), packagePath: ProjectPathSchema, sha256: z.hash('sha256'),
      byteOffset: TimeMsSchema.optional(), byteLimit: z.int().min(1).max(MAX_OBSERVATION_FRAME_CHUNK_BYTES).optional() }),
    z.strictObject({ kind: z.literal('read-asset'), packagePath: ProjectPathSchema, sha256: z.hash('sha256'), assetId: z.union([z.uuid(), z.hash('sha256')]),
      byteOffset: TimeMsSchema.optional(), byteLimit: z.int().min(1).max(MAX_OBSERVATION_FRAME_CHUNK_BYTES).optional() }),
    z.strictObject({ kind: z.literal('restore-dependency'), projectRoot: ProjectPathSchema, projectId: z.uuid(), sha256: z.hash('sha256'),
      assetId: z.union([z.uuid(), z.hash('sha256')]), assetFile: ProjectPathSchema }),
    z.strictObject({ kind: z.literal('claim-unit'), projectRoot: ProjectPathSchema, projectId: z.uuid(), sha256: z.hash('sha256'),
      sourceOperationId: z.uuid(), sourceUnitId: z.string().regex(/^[a-zA-Z][\w-]{0,63}$/u), authorize: z.literal('claim-unstarted-unit') }),
    PortableReceiveSchema,
    z.strictObject({ kind: z.literal('inspect-received'), projectRoot: ProjectPathSchema, projectId: z.uuid(), sha256: z.hash('sha256'),
      operationIds: z.array(z.uuid()).max(64).optional(), assetOffset: TimeMsSchema.optional(),
      latePackage: z.strictObject({ packagePath: ProjectPathSchema, sha256: z.hash('sha256'),
        shotOffset: z.number().int().nonnegative().safe().optional(), assetOffset: z.number().int().nonnegative().safe().optional() }).optional() }),
  ]);
export type PortableProjectHandoffAction = z.infer<typeof PortableProjectHandoffActionSchema>;
const DesktopSealCommandSchema = DesktopSaveAsCommandSchema.extend({ sealPackage: z.literal(true) });
export const DesktopProjectHandoffWorkbenchSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('arsenal-bundle'), action: BundleAction }),
  z.strictObject({ kind: z.literal('seal'), command: DesktopSealCommandSchema, authorize: z.literal('local-copy') }),
  z.strictObject({ kind: z.literal('seal-status'), command: DesktopSealCommandSchema }),
  z.strictObject({ kind: z.literal('receive-status'), command: PortableReceiveSchema, receiveId: z.uuid() }),
  z.strictObject({ kind: z.literal('handoff'), action: PortableProjectHandoffActionSchema,
    receiveId: z.uuid().optional(), authorize: z.literal('local-copy').optional() }).refine(({ action, authorize, receiveId }) =>
    (!receiveId || action.kind === 'receive') &&
    !(action.kind === 'inspect-received' && action.operationIds) &&
    ((action.kind !== 'receive' && action.kind !== 'restore-dependency' && action.kind !== 'claim-unit') || authorize === 'local-copy')),
]);
export type DesktopProjectHandoffWorkbenchRequest = z.infer<typeof DesktopProjectHandoffWorkbenchSchema>;

// The CLI stages only the original parameters, so the implicit command name
// does not consume part of the 256 KiB parameter-file budget.
export const EpisodeEditorUploadInput = z.preprocess(input =>
  input && typeof input === 'object' && !Array.isArray(input) && !('name' in input)
    ? { ...input, name: 'episode.compile' } : input, EpisodeCompileEditorCommand);
const EpisodeEditorUploadSession = SessionSchema.extend({
  purpose: z.enum(['episode.compile.plan', 'episode.compile.apply']), expectedRevision: TimeMsSchema,
});
export const EpisodeCompileSocketCommand = z.discriminatedUnion('mode', [EpisodeCompileEditorCommand, EpisodeCompileCreateSocketCommand,
  z.strictObject({ name: z.literal('episode.compile'), mode: z.literal('staged'), session: EpisodeEditorUploadSession,
    operationId: z.uuid(), digest: z.hash('sha256') }),
]);
export const DesktopAutomationSocketCommandSchema = z.discriminatedUnion('name', [
  EpisodeProductionCommand,
  DesktopProductionFeedbackDraftSchema, DesktopMuseReadingArchiveSchema,
  z.strictObject({ name: z.literal('project.handoff'), sessionId: z.uuid(), action: PortableProjectHandoffActionSchema }),
  z.strictObject({ name: z.literal('series.delivery'), sessionId: z.uuid(), action: SeriesDeliveryActionSchema }),
  z.strictObject({ name: z.literal('series.production'), sessionId: z.uuid(), action: SeriesBatchActionSchema }),
  z.strictObject({ name: z.literal('series.template'), sessionId: z.uuid(), action: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('preview'), ...Scene, expectedRevision: TimeMsSchema, series: SeriesTemplateOptionsSchema }),
    z.strictObject({ kind: z.literal('save'), ...Scene, expectedRevision: TimeMsSchema, series: SeriesTemplateOptionsSchema,
      parentDirectory: ProjectPathSchema, name: ProjectNameSchema }),
    z.strictObject({ kind: z.literal('inspect'), templateRoot: ProjectPathSchema }),
    z.strictObject({ kind: z.literal('episode.preview'), templateRoot: ProjectPathSchema, episode: SeriesSingleEpisodeOptionsSchema }),
    z.strictObject({ kind: z.literal('episode.create'), templateRoot: ProjectPathSchema, episode: SeriesSingleEpisodeOptionsSchema,
      parentDirectory: ProjectPathSchema, name: ProjectNameSchema }),
  ]) }),
  DesktopSeriesCommandSchema,
  ...DesktopAutomationCommandSchema.options.filter(schema => schema !== EpisodeCompileEditorCommand),
  EpisodeCompileSocketCommand,
  ...DesktopExportCommandSchema.options,
  DesktopVideoResultReadCommandSchema,
  z.strictObject({ name: z.literal('export.derive'), sessionId: z.uuid(), ...DerivativeSchema.shape }),
  z.strictObject({ name: z.literal('export.deliver'), ...Scene, expectedRevision: TimeMsSchema, items: z.array(DesktopQueueSubmission).min(1) }),
  z.strictObject({ name: z.literal('export.enqueue'), ...Scene, expectedRevision: TimeMsSchema, ...DesktopQueueSubmission.shape }),
  z.strictObject({ name: z.literal('export.queue'), sessionId: z.uuid(), action: z.union([QueueActionSchema, DeliveryProvenanceActionSchema]) }),
  z.strictObject({ name: z.literal('export.cache'), ...Scene, action: ExportCacheActionSchema }),
  z.strictObject({ name: z.literal('export.idle'), ...Scene, expectedRevision: TimeMsSchema, action: IdleRenderActionSchema }),
  DesktopFrameObservationCommandSchema,
  DesktopRehearsalFrameReadCommandSchema,
  DesktopRehearsalFrameSummaryCommandSchema,
  DesktopReferenceFootContactSchema,
  ...DesktopLibraryCommandSchema.options,
  z.strictObject({ name: z.literal('edit.submit'), ...Scene, expectedRevision: TimeMsSchema,
    operationId: z.uuid(), generation: z.uuid().optional(), operations: z.array(BatchEditSchema).min(1).max(128) }),
  z.strictObject({ name: z.literal('session.info'), wireRequestId: z.uuid().optional() }),
  z.strictObject({ name: z.literal('fla.inspect.catalog'), jobId: z.uuid(),
    includeAuthoredStates: z.boolean().optional(), directory: FlaRenderableTargetDirectoryQuerySchema.optional() }),
  z.strictObject({ name: z.literal('fla.inspect.preview'), jobId: z.uuid(), symbolVisibility: FlaSymbolVisibilitySchema.optional(),
    candidateId: FlaRenderTargetIdSchema, frameIndex: TimeMsSchema.max(99_999).optional() }),
  z.strictObject({ name: z.literal('fla.inspect.preview.status'), jobId: z.uuid(), previewId: z.uuid() }),
  z.strictObject({ name: z.literal('fla.inspect.video'), jobId: z.uuid(), videoName: FlaVideoPreviewRequestSchema.shape.videoName,
    mode: FlaVideoPreviewRequestSchema.shape.mode.optional() }),
  z.strictObject({ name: z.literal('fla.inspect.video.status'), jobId: z.uuid(), previewId: z.uuid() }),
  z.strictObject({ name: z.literal('fla.inspect.video.cancel'), jobId: z.uuid(), previewId: z.uuid() }),
  z.strictObject({ name: z.literal('fla.video.import.status'), operationId: z.uuid() }),
  z.strictObject({ name: z.literal('fla.inspect.sequence'), jobId: z.uuid(), range: FlaFrameSequenceRangeSchema }),
  z.strictObject({ name: z.literal('fla.inspect.sequence.status'), jobId: z.uuid(), sequenceId: z.uuid() }),
  z.strictObject({ name: z.literal('fla.inspect.sequence.cancel'), jobId: z.uuid(), sequenceId: z.uuid() }),
  z.strictObject({ name: z.literal('fla.inspect.parts'), jobId: z.uuid(), candidateId: FlaRenderTargetIdSchema,
    purpose: z.enum(['parts', 'graphic-instance']), frameIndex: TimeMsSchema.max(99_999).optional(),
    pick: FlaPartPickSchema.optional() }),
  z.strictObject({ name: z.literal('fla.inspect.parts.status'), jobId: z.uuid(), previewId: z.uuid(),
    unitId: FlaGraphicInstanceCommitRequestSchema.shape.plan.shape.unitId.optional(), includeVisibleBounds: z.boolean().optional() }),
  z.strictObject({ name: z.literal('fla.inspect.parts.refetch'), jobId: z.uuid(), previewId: z.uuid(),
    unitId: FlaPartRefetchRequestSchema.shape.unitId }),
  z.strictObject({ name: z.literal('fla.inspect.parts.cancel'), jobId: z.uuid(), previewId: z.uuid() }),
  z.strictObject({ name: z.literal('fla.inspect.preview.cancel'), jobId: z.uuid(), previewId: z.uuid() }),
  z.strictObject({ name: z.literal('fla.inspect.start'), sourcePath: ProjectPathSchema,
    expectedSourceVersion: SelectedSourceVersionSchema.optional() }).refine(({ sourcePath, expectedSourceVersion }) =>
    /\.fla$/iu.test(sourcePath) ||
    (/\.zip$/iu.test(sourcePath) && !!expectedSourceVersion?.startsWith('zip:')) ||
    (/(?:^|[\\/])DOMDocument\.xml$/iu.test(sourcePath) && !!expectedSourceVersion?.startsWith('xfl:'))),
  z.strictObject({ name: z.literal('fla.inspect.status'), jobId: z.uuid(),
    offset: TimeMsSchema.max(1_000_000).optional(), limit: z.number().int().min(1).max(100).optional() }),
  z.strictObject({ name: z.literal('fla.inspect.cancel'), jobId: z.uuid() }),
  z.strictObject({ name: z.literal('production.archive'), ...Scene, expectedGeneration: z.uuid().optional() }),
  z.strictObject({ name: z.literal('production.stage'), session: z.union([SessionSchema, EpisodeEditorUploadSession,
    z.strictObject({ sessionId: z.uuid(), purpose: z.literal('episode.compile.create') })]), operationId: z.uuid(), generation: z.uuid().optional(),
    digest: z.string().regex(/^[a-f0-9]{64}$/u), index: z.number().int().min(0).max(15),
    count: z.number().int().min(1).max(16), chunk: z.base64().min(4).max(32_768) })
    .refine(input => !('purpose' in input.session) || input.generation === undefined, 'Episode compilation does not use an editor production generation.'),
  z.strictObject({ name: z.literal('production.submit'), ...Scene, ...ScriptCommandShape,
    script: z.union([ProductionScriptSchema, z.strictObject({ staged: z.string().regex(/^[a-f0-9]{64}$/u) })]),
    expectedRevision: TimeMsSchema, operationId: z.uuid(), generation: z.uuid().optional(), allowPartialConfirm: z.boolean().optional(), durable: z.literal(true).optional() }),
  z.strictObject({ name: z.literal('production.resume'), ...Scene, operationId: z.uuid(), expectedRevision: TimeMsSchema }),
  z.strictObject({ name: z.literal('production.status'), ...Scene, operationId: z.uuid(), generation: z.uuid().optional(),
    view: z.literal('feedback').optional(), receiptMode: ReceiptModeSchema.optional(),
    compare: ProductionFeedbackComparisonSchema.optional(),
    unit: z.strictObject({ id: z.string().regex(/^[a-zA-Z][\w-]{0,63}$/u),
      offset: TimeMsSchema.max(10_000).optional(), limit: z.number().int().min(1).max(50).optional() }).optional() }),
  z.strictObject({ name: z.literal('production.cancel'), ...Scene, operationId: z.uuid(), generation: z.uuid().optional() }),
  z.strictObject({
    name: z.literal('capabilities'),
    workflow: z.enum(['whole-episode', 'local-repair', 'direct-edit', 'observe', 'export']).optional(),
    prefix: z.string().trim().min(1).max(100).optional(),
    category: z.enum(['discovery', 'read', 'inspection', 'export', 'lifecycle', 'interactive', 'group', 'plan', 'edit']).optional(),
    availability: z.enum(['available', 'conditional', 'blocked', 'unknown']).optional(),
    offset: z.number().int().min(0).max(10_000).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),
  z.strictObject({ name: z.literal('help'), command: z.string().min(1).max(100) }),
]);
export const DesktopAutomationStreamSchema = z.strictObject({
  id: z.uuid(), timings: z.boolean().optional(),
  waitForObservationMs: z.number().int().min(1).max(1_800_000).optional(),
  waitForChange: z.strictObject({ since: z.uuid(), timeoutMs: z.number().int().min(1).max(1_800_000) }).optional(),
});
// Normalize aliases at the authenticated boundary, before the existing
// session/revision, permission, replay and admission checks.
export const EpisodeBuildAlias = z.union([
  EpisodeProductionCommand.extend({ name: z.literal('episode.build') }),
  EpisodeCompileCreateSocketCommand.extend({ name: z.literal('episode.build') }),
  z.strictObject({ name: z.literal('episode.build'), ...Scene, expectedRevision: TimeMsSchema, mode: z.literal('plan'),
    sheet: EpisodeCompileMixedSheetSchema.refine(sheet => sheet.operation === 'create') }),
]);
export const EpisodePatchAlias = z.strictObject({ name: z.literal('episode.patch'), ...Scene, expectedRevision: TimeMsSchema, mode: z.enum(['plan', 'apply']),
  sheet: EpisodeCompileMixedSheetSchema.refine(sheet => sheet.operation === 'update') });
const authenticatedCommand = z.preprocess(input => {
  if (!input || typeof input !== 'object' || !('name' in input)) return input;
  const schema = input.name === 'episode.build' ? EpisodeBuildAlias : input.name === 'episode.patch' ? EpisodePatchAlias : null;
  if (!schema) return input;
  if (!schema.safeParse(input).success) return undefined;
  return { ...input, name: 'mode' in input ? 'episode.compile' : 'episode.produce' };
}, DesktopAutomationSocketCommandSchema);
export const DesktopAutomationSocketRequestSchema = z.object({
  protocol: z.literal(DESKTOP_AUTOMATION_PROTOCOL),
  credential: z.string().regex(/^[a-f0-9]{64}$/u),
  stream: DesktopAutomationStreamSchema.optional(),
  command: authenticatedCommand,
}).strict();

export const DesktopAutomationStatusSchema = z.object({
  protocol: z.literal(DESKTOP_AUTOMATION_PROTOCOL),
  appVersion: z.string(),
  sessionFile: z.string(),
  cliFile: z.string(),
  cliLauncherFile: z.string().optional(),
}).strict().nullable();

/** A point-in-time, object-independent view from the session's editor. */
export const DesktopAutomationAvailabilityContextSchema = z.strictObject({
  hasProject: z.boolean(),
  dirty: z.boolean(),
  paused: z.boolean(),
  busy: z.boolean(),
  navigationBlocked: z.boolean(),
  lifecycleAvailable: z.boolean(),
  visualAvailable: z.boolean(),
});
export type DesktopAutomationAvailabilityContext = z.infer<typeof DesktopAutomationAvailabilityContextSchema>;

// Filled by Main after checking the inspection-owned sequence. Not part of the socket schema.
export const DesktopFlaSequenceManifestSchema = FlaLibrarySequenceManifestSchema;
export type DesktopFlaSequenceManifest = z.infer<typeof DesktopFlaSequenceManifestSchema>;

export const DesktopAutomationRendererRequestSchema = z.object({
  workbenchTurn: z.literal(true).optional(),
  correctionTarget: z.uuid().optional(),
  requestId: z.uuid(),
  sessionId: z.uuid(),
  appVersion: z.string(),
  deadlineMs: z.number().int().positive(),
  command: z.discriminatedUnion('name', [...DesktopAutomationCommandSchema.options,
    z.strictObject({name:z.literal('script.causal-cut.verified'),...Scene,expectedRevision:TimeMsSchema,
      action:z.discriminatedUnion('kind',[
        z.strictObject({kind:z.literal('apply'),request:MuseCausalShortenSchema,expectedDigest:z.hash('sha256')}),
        z.strictObject({kind:z.literal('withdraw'),sourceId:z.uuid(),operationId:z.uuid(),confirm:z.literal(true)}),
      ])}),
    z.strictObject({ name: z.literal('review.mark.occlusion-note.verified'), ...GuardedScene, markId: z.uuid().optional(), confirm: z.literal(true), purpose: z.enum(['visible-hand', 'problem']).optional(), retainedPicture: OcclusionPictureReferenceSchema }).refine(row => Boolean(row.markId || row.purpose === 'problem')),
    z.strictObject({ name: z.literal('script.causal-binding.verified'), ...Scene, expectedRevision: TimeMsSchema,
      action: z.strictObject({ kind: z.literal('confirm'), request: MuseCausalBindingRequestSchema, expectedProof: z.hash('sha256'), confirm: z.literal(true) }) }),
    z.strictObject({ name: z.literal('script.prop-revision.verified'), ...Scene, expectedRevision: TimeMsSchema, action: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('apply'), request: MusePropRevisionRequestSchema, expectedDigest: z.hash('sha256'), confirm: z.literal(true) }),
      z.strictObject({ kind: z.literal('withdraw'), sourceId: z.uuid(), operationId: z.uuid(), confirm: z.literal(true) }),
    ]) }),
    z.strictObject({ name: z.literal('director.unit.apply'), ...Scene, expectedRevision: TimeMsSchema, revision: DirectorUnitRevisionSchema })]),
  flaSequence: DesktopFlaSequenceManifestSchema.optional(),
  flaVideoSessionId: z.uuid().optional(),
  productionOperationId: z.uuid().optional(),
  productionSlotAliases: ProductionSlotAliasesSchema.optional(),
  productionMediaImport: z.literal(true).optional(),
  productionRecoveryRequestId: z.uuid().optional(),
  captureProductionBaseline: z.literal(true).optional(),
  directEditOperationId: z.uuid().optional(),
  cameraBorrowReference: CameraBorrowReferenceSchema.optional(),
  directorReceipt: DirectorReceiptSchema.optional(),
  rehearsalDraft: RehearsalDraftSchema.optional(),
  retainedSequence: RetainedRehearsalSequenceSchema.optional(),
  retainedScreening: RetainedBatchScreeningSchema.optional(),
  activateScreening: z.uuid().optional(),
  unavailableSequenceImages: z.array(z.uuid()).max(6144).optional(),
  prepareRehearsalConfirmation: z.literal(true).optional(),
  rehearsalConfirmationId: z.uuid().optional(),
  mainRepairBudget: MainRepairBudgetSchema.optional(),
  occurrenceKeyMediaProbe: z.literal(true).optional(),
  verifiedVisibleHandMarkId: z.uuid().optional(),
}).strict();

// Read-only, same authenticated Project instance as the formal CLI feedback.
export const DesktopProductionComparisonWorkbenchSchema = z.strictObject({
  name: z.literal('production.status'), view: z.literal('feedback'), ...Scene,
  operationId: z.uuid(), generation: z.uuid().optional(), compare: ProductionFeedbackComparisonSchema,
});

export const DesktopRehearsalWorkbenchCommandSchema = z.union([
  DesktopCameraBorrowSchema,
  DesktopRehearsalSchema,
  DesktopReferenceFootContactSchema,
  DesktopProductionComparisonWorkbenchSchema,
  DesktopProductionFeedbackDraftSchema, DesktopMuseReadingArchiveSchema,
  DesktopMusePropRevisionCommandSchema, DesktopMuseCausalBindingCommandSchema, DesktopMuseCausalCutCommandSchema, DesktopMuseCausalWorkbenchQuerySchema,
  DesktopDirectorCommandSchema.refine(({ action }) =>
    action.kind === 'list' || action.kind === 'story-context' || action.kind === 'reverse' || action.kind === 'restore' ||
      (action.kind === 'detail' && action.receiptMode === 'brief')),
  z.strictObject({ name: z.literal('query'), target: z.strictObject({ kind: z.literal('project') }) }),
]);
export type DesktopRehearsalWorkbenchCommand = z.infer<typeof DesktopRehearsalWorkbenchCommandSchema>;

export const DesktopAutomationResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), data: z.record(z.string(), z.unknown()) }).strict(),
  z.object({ ok: z.literal(false), code: z.enum([
    'INVALID_REQUEST', 'UNAUTHORIZED', 'UNAVAILABLE', 'TIMEOUT', 'NO_PROJECT', 'STALE_SESSION', 'NOT_FOUND', 'REVISION_CONFLICT', 'PAUSED', 'UNSAVED_CHANGES', 'COMMAND_FAILED', 'BUDGET_EXHAUSTED',
  ]), message: z.string(), localTrialBudget: LocalTrialBudget.optional(), recovery: ProjectResourceImportRecoverySchema.extend({
    residualPaths: z.union([ProjectResourceImportRecoverySchema.shape.residualPaths, AssetImportErrorSchema.shape.residualPaths]),
  }).optional(), outcomeUnknown: z.boolean().optional(),
  screeningAdmission: z.strictObject({ jobId: z.uuid(), status: z.literal('not-admitted') }).optional(),
  sequenceAdmission: z.strictObject({ planId: z.uuid(), status: z.literal('not-admitted') }).optional(),
  partial: z.strictObject({
    kind: z.literal('project.create'), created: z.literal(true), opened: z.boolean(), createdRoot: z.string().min(1).max(32_767),
  }).optional() }).strict(),
]);

// Renderer redeems an already authenticated, one-use Main request. No source paths on this IPC.
export const DesktopAutomationImportGrantSchema = z.strictObject({ requestId: z.uuid(), projectRoot: ProjectPathSchema });
export type DesktopAutomationImportGrant = z.infer<typeof DesktopAutomationImportGrantSchema>;

export const DesktopAutomationRendererResponseSchema = z.object({
  requestId: z.uuid(), result: DesktopAutomationResultSchema,
}).strict();

export type DesktopAutomationRendererRequest = z.infer<typeof DesktopAutomationRendererRequestSchema>;
export type DesktopAutomationRendererResponse = z.infer<typeof DesktopAutomationRendererResponseSchema>;
export type DesktopAutomationResult = z.infer<typeof DesktopAutomationResultSchema>;
export type DesktopAutomationStatus = z.infer<typeof DesktopAutomationStatusSchema>;
export type DesktopAutomationEdit = z.infer<typeof EditSchema>;
