import { sameSerializedValue } from '../../shared/json-value-equality';
import { EpisodeCompileCreateCommand } from '../../shared/episode-production';
import { projectShotAssetClosure } from '../../domain/services/ProjectResourceImportPlanner';
import { resolveEditorialStory } from '../../domain/selectors/editorialStoryLocator';
import { OccurrenceKeyReworkInputSchema, type OccurrenceKeyReworkInput } from '../../domain/models/occurrenceKeyRework';
import { resolveGripSlipVersions } from '../../domain/services/GripSlipCheckService';
import { visibleHandRegistrationAssetIds } from '../../domain/services/ReviewMarkService';
import { OcclusionPictureReferenceSchema } from '../../domain/models/reviewMark';
import { applyMuseCausalShorten, museCausalCutPicturePins, withdrawMuseCausalShorten } from '../../domain/scene/museCausalCut';
import { planMuseCausalBinding } from '../../domain/scene/museCausalBinding';
import type { Project } from '../../domain';
import type { LocalDialogueRecognition } from '../services/LocalDialogueRecognition';
import { inspectDialogueAlignment } from '../../shared/dialogue-alignment';
import { localDialogueFailure } from '../../shared/local-dialogue-timing';
import { previewMuseCausalReview } from '../../domain/scene/museAdaptation';
import { editorialClock } from '../../domain/selectors/editorialClock';
import { weightRehearsalBatchMeasurement } from '../../shared/rehearsal-batch-measurement';
import { missingScreeningObservation, screeningCoverage, screeningObservationScope } from '../../shared/screening-observation-coverage';
import { stableReceiptJson } from '../../domain/scene/stable-receipt-json';
import { projectReceiptView, type ReceiptMode } from '../../shared/receipt-mode';
import { createMuseReadingArchive } from './desktop-muse-reading-archive';
import { createFeedbackPublication, type ControlledFeedbackBoard } from './desktop-production-feedback-publication';
import { isDeepStrictEqual } from 'node:util';
import type { RetainedRehearsalSequence } from '../../shared/desktop-automation-api';
import { canonicalFeedbackRoot, createProductionFeedbackDraftStore } from './desktop-production-feedback-drafts';
import { feedbackDraftPreview, rankFeedbackDrafts } from '../../shared/production-feedback-draft';
import { portableTargetOperationId } from '../services/portable-production-continuation';
import { capturePortableProductionProgress, claimPortableProductionUnit, verifyPortableClaimResume, createProductionRecoveryStore, productionCopyProof, productionDirectorNoChangeProof, productionOutputIdentity, inspectProductionRestart, productionUnitInputs, productionRoot, savedProductionProject, productionRevisionBaseline, productionRevisionTakeOwner, verifyProductionRecoveryProof,
  createDesktopExportRecovery, type ProductionRecoveryJournal, type ProductionRecoveryProof } from './desktop-automation-production-recovery';
import { cameraBorrowCatalog, cameraBorrowPlanDigest, cameraBorrowReference } from '../../domain/services/CameraBorrowService';
import { ApprovedCameraEvidenceSchema, type CameraBorrowReference } from '../../domain/models/cameraBorrow';
import { compareProductionFeedback } from '../../shared/production-feedback-comparison';
import type { analyzeReferenceFootContacts } from '../services/ReferenceFootContactService';
import { AssetCanvasImageReadResponseSchema } from '../../shared/asset-canvas-image-api';
import { FLA_PART_PREVIEW_LIMITS } from '../../shared/fla-part-preview-api';
import { normalizeSingleSeriesEpisodeOptions } from '../../domain/models/seriesTemplate';
import { planSeriesEpisode, planSeriesTemplate, seriesSlotValues } from '../../domain/services/SeriesTemplateService';
import { QueueCommandError, type ExportQueue } from '../services/ExportQueue';
import { controlQueueJob, liveJobReceipt } from './desktop-automation-jobs';
import { AssetPreviewAudioReadResponseSchema } from '../../shared/asset-preview-audio-api';
import { screeningObservationUnstarted, RetainedBatchScreeningSchema, BatchScreeningCheckpointSchema, ScreeningObservationEvidenceSchema, type ScreeningObservationJournal, MAX_REHEARSAL_DRAFT_BYTES, type RetainedBatchScreening, RehearsalAdoptionProofSchema, RehearsalAdoptionTargetSchema, RehearsalDeferredBeatsSchema, RehearsalDraftSchema, RehearsalPendingAdoptionSchema, RehearsalObservationControlSchema, RehearsalObservationSourceSchema,
  faceRepairComparison, RetainedRehearsalImageRequestSchema, retainedAdoptionRequirements, retainedRehearsalCoverage, type RehearsalDraft } from '../../shared/desktop-automation-rehearsal-api';
import { createRepairBudgetStore, type LocalRepairReservation } from './desktop-automation-repair-budget';
import { evaluateAutonomousRepairEligibility, MAX_AUTONOMOUS_REPAIR_ROUNDS } from '../../domain/services/autonomousRepairGate';
import { verifyFaceRepairMedia } from '../services/FaceRepairMediaProof';
import { RepairCurveFingerprintSchema, type FaceRepairScope, type MainRepairBudget } from '../../shared/rehearsal-repair-api';
import { faceRepairCaptureRange } from '../../domain/services/RehearsalFaceRepairPolicy';
import { createRehearsalDraftStore, ScreeningObservationCapacityError } from './desktop-automation-rehearsal-drafts';
import { gridCatalogDigest, gridMediaConflict, gridMediaReady, isolatedGridMediaChanges, pinGridMedia, pinProjectMedia, pinProjectMediaForCommit, type GridMediaPin } from './desktop-automation-grid-media';
import type { RehearsalBatchGridSchema } from '../../shared/desktop-automation-rehearsal-api';
import type { DirectorStyleComparison, DirectorStyleGazeReceipt, DirectorStyleReactionReceipt } from '../../shared/director-intent-rehearsal-api';
import { resolveDialogueVoiceParts } from '../../domain/selectors/dialogue-voice';
import { directorStyleOccurrenceScope, DirectorReceiptSchema, type DirectorReceipt } from '../../shared/desktop-automation-director-api';
import { occurrenceTakeSource, type OccurrenceTakeTarget } from '../../domain/services/EditorialOccurrenceTake';
import { countDirectorChanges, createDirectorReviewStore, directorReviewLocators, summarizeDirectorReview } from './desktop-automation-director';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { realpathSync, unlinkSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { queryWindowsFileAvailability } from '../services/windows-volume';
import { performance } from 'node:perf_hooks';
import type { BrowserWindow, IpcMain, IpcMainEvent, IpcMainInvokeEvent } from 'electron';
import {
  DesktopExportCommandSchema, DesktopFrameObservationCommandSchema, DesktopAutomationResultSchema, RetainedRehearsalSequenceSchema, SequenceAdoptionMediaSchema, DESKTOP_AUTOMATION_MAX_REQUEST_BYTES, DESKTOP_AUTOMATION_PROTOCOL, DESKTOP_AUTOMATION_TIMEOUT_MS,
  DesktopProjectHandoffWorkbenchSchema, type DesktopProjectHandoffWorkbenchRequest, type PortableProjectHandoffAction, DesktopRehearsalWorkbenchCommandSchema, DesktopRehearsalSchema, DesktopAutomationImportGrantSchema, DesktopAutomationAvailabilityContextSchema, DesktopAutomationSocketCommandSchema, EpisodeCompileSocketCommand, EpisodeEditorUploadInput, DesktopAutomationRendererResponseSchema,
  EpisodeBuildAlias, EpisodePatchAlias, DesktopAutomationSocketRequestSchema, DesktopAutomationStreamSchema, DesktopRehearsalOperationSchema, type DesktopAutomationAvailabilityContext, type DesktopAutomationRendererRequest,
  type DesktopAutomationResult, type DesktopAutomationStatus, type DesktopFlaSequenceManifest,
} from '../../shared/desktop-automation-api';
import { z } from 'zod';
import { ProductionSavedSlotSchema, ProductionScriptSchema, type ProductionSavedSlot, type ProductionScriptUnit } from '../../shared/structured-script-input';
import { ProjectResourceImportChooseResponseSchema, type ProjectResourceImportChooseResponse } from '../../shared/project-resource-import-api';
import { AssetImportResponseSchema, type AssetImportResponse } from '../../shared/asset-import-api';
import { faceRepairHasException, screeningObservationPreflight, type createDesktopFrameObservationJobs, type ReadScreeningEvidence } from './desktop-automation-frame-observation';
import type { createDesktopExportJobs } from './desktop-automation-export';
import type { createDesktopFlaInspectionJobs } from './desktop-automation-fla';
import { inspectDesktopLibrary, previewDesktopLibrary, readLibrarySvg, searchDesktopLibrary, searchDesktopLibraryMotion } from './desktop-automation-library';
import { castDesktopLibrary } from './desktop-library-casting';
import { createArsenalShelf, ShelfNotice, type ArsenalShelf } from './arsenal-shelf';
import { createLibraryVisualSearch } from './desktop-library-visual';
import { createDesktopLibraryInspectionQueue } from './desktop-library-inspection-queue';
import { createDesktopLibraryDirectoryIndex } from './desktop-automation-library-index';
import { createDesktopAutomationSeries } from './desktop-automation-series';
import { authorizeDesktopHistoricalSource } from './desktop-automation-historical-source';
import type { ThumbnailGenerator } from '../services/ThumbnailService';
import type { AudioMetadataProbe } from '../services/AssetMetadataService';
import { parseScriptSceneInput } from '../../domain/scene/scriptPerformanceInput';
import { PROJECT_ROOT_EXTENSION } from '../../shared/project-api';
import { IPC_CHANNELS } from '../../shared/ipc/channels';

type VideoImportCommand = Extract<DesktopAutomationRendererRequest['command'], { name: 'fla.video.import' }>;
const FLA_VIDEO_RECEIPT_LIMIT = 32;
const FLA_VIDEO_IMPORT_TIMEOUT_MS = 120_000;
// Opening or persisting a full editable project can outlast a normal command,
// especially when a saved Shot template holds its own vector drawings.
const PROJECT_IO_TIMEOUT_MS = 60_000;
const isProjectIO = (name: string) => name === 'project.open' || name === 'project.save';
const FLA_BATCH_IMPORT_TIMEOUT_MS = FLA_PART_PREVIEW_LIMITS.maxBatchWallTimeMs + DESKTOP_AUTOMATION_TIMEOUT_MS;
type VideoImportJob = { signature: string; result?: DesktopAutomationResult };

// Same live Main listener and trusted renderer acknowledgement as other
// detached work, but scoped to one explicitly authorized Genesis transaction.
const PRODUCTION_SCRIPT_TIMEOUT_MS = 120_000;
const PRODUCTION_RECEIPT_LIMIT = 128;
const STAGED_PRODUCTION_LIMIT = 8;
const STAGED_PRODUCTION_MAX_BYTES = 256 * 1024;
// Only authenticated correlated streams can pack existing staging chunks.
// The independent submit and its exact digest/schema/permission checks stay unchanged.
const PACKED_STAGE_MAX = 384 * 1024;
const packedStageSchema = DesktopAutomationSocketRequestSchema.extend({
  continuation: z.array(z.base64().min(4).max(32_768)).max(15),
});
const STAGED_PRODUCTION_TTL_MS = 5 * 60_000;
type ScriptApplyCommand = Extract<DesktopAutomationRendererRequest['command'], { name: 'script.apply' }>;
type DirectBatchCommand = Extract<DesktopAutomationRendererRequest['command'], { name: 'batch' }> & { expectedRevision: number };
type ProductionReceipt = {
  signature: string;
  generation?: string;
  write?: ProductionWriteReceipt;
  activeImportRequestId?: string;
  activeExport?: { jobId: string; operationId: string; generation?: string };
  session: ScriptApplyCommand['session'];
  revision: number;
  stagedDigest?: string;
  submittedAt: number;
  copyReceiptObservedMs?: number;
  audioReceiptObservedMs?: number;
  result?: DesktopAutomationResult;
  steps?: ProductionStepReceipt[];
  unitDetails?: Map<string, ProductionUnitDetail[]>;
  cancelRequested?: true;
  cancelled?: true;
  recovery?: ProductionRecoveryJournal;
  recoveredSteps?: Map<string, ProductionStepReceipt>;
  resumeEligible?: ReadonlySet<string>;
};
type UnitReceiptSpec = {
  id: string;
  shotAliases?: Extract<ProductionScriptUnit, { script: unknown }>['shotAliases'];
  slotAliases?: Extract<ProductionScriptUnit, { script: unknown }>['slotAliases'];
  importMedia?: true;
  flaMediaIds?: readonly string[];
  directorShotId?: string;
};

function productionReceiptSpec(unit: ProductionScriptUnit): UnitReceiptSpec {
  return {
    id: unit.id,
    ...('script' in unit ? { shotAliases: unit.shotAliases, slotAliases: unit.slotAliases } : {}),
    ...('importMedia' in unit ? { importMedia: true } : {}),
    ...('revise' in unit ? { directorShotId: unit.revise.shotId } : {}),
    ...('importFlaRaster' in unit ? { flaMediaIds: unit.importFlaRaster.mediaIds } : {}),
  };
}

type DirectorWriteProof = { kind: 'director-revision'; requestId: string; senderId: number; projectRoot: string;
  revision: number; unit: UnitReceiptSpec & { directorShotId: string }; late?: DesktopAutomationResult;
  settlement?: Promise<DesktopAutomationResult> };

type ProductionWriteReceipt = DirectorWriteProof | { revision: number; unit?: UnitReceiptSpec } & (
  | { kind: 'genesis' | 'asset.import' | 'fla.raster.import' | 'batch'; requestId: string; senderId: number; source?: string; projectRoot?: string; late?: DesktopAutomationResult }
  | { kind: 'copy' | 'export'; jobId: string; destination: string; format?: string }
);
type ProductionStepReceipt = {
  id: string;
  status: 'succeeded' | 'partial' | 'failed' | 'blocked' | 'unknown' | 'cancelled' | 'running';
  revision?: number;
  shotIds?: string[];
  shotAliases?: Record<string, string>;
  slotAliases?: Record<string, ProductionSavedSlot>;
  observationJobId?: string;
  directorReviewId?: string;
  directorRevision?: { shotId: string; changed: boolean; reviewStatus: 'recorded' | 'unavailable' | 'not-needed' };
  copyJobId?: string;
  exportJobId?: string;
  importedMedia?: { assetId: string; kind: 'image' | 'audio' | 'video' };
  dependency?: string;
  code?: FailureCode;
  message?: string;
  detailCount?: number;
};
const ProductionMediaDelivery = z.object({
  outputPath: z.string().min(1), nativeJobId: z.string().min(1), format: z.string().min(1),
  verification: z.enum(['formal-job-only', 'formal-media-probe']),
  snapshotId: z.string().optional(), scopeKind: z.enum(['project', 'shot', 'range']).optional(),
  shotId: z.uuid().optional(), rangeStartMs: z.number().optional(), rangeEndMs: z.number().optional(),
  plannedDurationMs: z.number().nonnegative().optional(), durationSeconds: z.number().nonnegative().optional(),
  audioRequested: z.boolean().optional(), audioPresent: z.boolean().optional(), audioCodec: z.string().optional(),
  width: z.number().int().positive().optional(), height: z.number().int().positive().optional(),
  frameCount: z.number().int().positive().optional(),
});
const NativeDeliveryProbe = z.object({
  durationSeconds: z.number().nonnegative(), hasAudio: z.boolean(), audioCodecName: z.string().nullable(),
  width: z.number().int().positive(), height: z.number().int().positive(),
  frameCount: z.number().int().positive(),
});
function sameDeliveryDestination(actual: string, requested: string): boolean {
  const key = (value: string) => {
    const resolved = path.resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  if (key(actual) === key(requested)) return true;
  // Formal preparation can canonicalize a user-selected ancestor directory.
  try { return key(realpathSync.native(actual)) === key(realpathSync.native(requested)); }
  catch { return false; }
}
type ProductionUnitDetail = Record<string, string | number | boolean | string[] | null>;
type StagedProductionSession = Extract<z.infer<typeof DesktopAutomationSocketCommandSchema>, { name: 'production.stage' }>['session'];
type StagedProduction = {
  session: StagedProductionSession;
  digest: string;
  count: number;
  chunks: Buffer[];
  bytes: number;
  expiresAt: number;
};

type AssetImportCommand = Extract<DesktopAutomationRendererRequest['command'], { name: 'asset.import' }>;
type ResourceLibraryCommand = Extract<DesktopAutomationRendererRequest['command'], { name: 'resource.library' }>;
type ResourceSourceCommand = Extract<DesktopAutomationRendererRequest['command'], { name: 'resource.source' }>;
type ScopedFileCommand = AssetImportCommand | ResourceSourceCommand;
type FailureCode = Extract<DesktopAutomationResult, { ok: false }>['code'];
const AVAILABILITY_PROBE_TIMEOUT_MS = 750;
function queueFailure(error: unknown) {
  return error instanceof QueueCommandError ? failure('INVALID_REQUEST', error.message)
    : failure('UNAVAILABLE', 'The local export queue could not save this request. Check its status before retrying.');
}
const discoveryNames = new Set<string>(['session.info', 'capabilities', 'help']);
const desktopExportNames = new Set<string>([...DesktopExportCommandSchema.options.map(schema => schema.shape.name.value),
  DesktopFrameObservationCommandSchema.shape.name.value, 'job.result.read', 'export.cache', 'export.idle', 'export.enqueue', 'export.deliver', 'export.queue', 'export.derive']);
const sessionExport = (name: string) => name === 'export.queue' || name === 'export.derive';
const isJobControl = (name: string) => name === 'job.status' || name === 'job.cancel';
const isLibraryCommand = (name: string) => name.startsWith('library.');
const isFlaInspectionCommand = (name: string) => name.startsWith('fla.inspect.');
const projectLifecycleNames = new Set(['project.create', 'project.open', 'project.close', 'project.save', 'project.handoff']);
const commandOptions = new Map<string, z.ZodType>(
  DesktopAutomationSocketCommandSchema.options.map(schema => ['shape' in schema ? schema.shape.name.value : schema === EpisodeCompileSocketCommand ? 'episode.compile' : 'series.continuity', schema]),
);
commandOptions.set('episode.build', EpisodeBuildAlias);
commandOptions.set('episode.patch', EpisodePatchAlias);
// Guidance over the registered formal entries, never a second execution or
// permission route. Mixed read/write commands name the safe planning action.
const productionWorkflowRoutes: Record<'whole-episode' | 'local-repair' | 'direct-edit' | 'observe' | 'export', Record<string, string>> = {
  'whole-episode': {
    'script.plan': 'Plan an authorized structured script in the open Project without editing.',
    'script.apply': 'Apply the explicitly accepted script plan in the current Project and revision.',
    'episode.build': 'Plan a new V2 sheet in the editor, or create a new authorized project. Omit mode only for legacy production.',
    'episode.patch': 'Plan or apply a V2 sheet update to the current guarded editor session.',
    'episode.compile': 'Plan or edit a specified sheet; mode:create publishes a new editable Project from granted local assets and recordings.',
    'episode.produce': 'Create a new episode from an explicitly authorized local sheet and destination; submit is a write.',
    'series.production': 'Plan or submit identified episode scripts with a versioned local template. Use action:plan for assistance only.',
  },
  'local-repair': {
    'script.plan': 'Plan a bounded script update; keep unaffected Shots and manual work.',
    'script.apply': 'Apply the selected script update after checking the same plan and revision.',
    'episode.retake': 'Plan or apply exact selected dialogue/recording retakes, not a full episode rebuild.',
    'script.prop-revision': 'Use a scoped prop revision candidate and acceptance for the specified Shot.',
  },
  'direct-edit': {
    'query': 'Read the current Project and exact selected object identities before editing.',
    'layer.edit': 'Edit the specified native Layer directly; no need for a whole-episode compile.',
    'layer.temporal.edit': 'Change the exact temporal state of one native Layer.',
    'character.part.instance.edit': 'Change the identified Character Part on the selected occurrence.',
  },
  observe: {
    'query': 'Read current native state and exact timeline targets.',
    'navigate': 'Navigate to the exact Shot or timeline location in the editor.',
    'observe.frames': 'Observe bounded exact frame samples; visual evidence is not creative approval.',
    'observe.clip': 'Observe a bounded native clip without applying a creative edit.',
  },
  export: {
    'export.prepare': 'Prepare an explicitly scoped formal export and inspect preflight.',
    'export.start': 'Start the original prepared job only once.',
    'export.enqueue': 'Submit an explicitly requested queued export, preserving the formal scope and source.',
    'job.status': 'Check the original export job before retrying.',
    'series.delivery': 'Plan or submit a locally saved series delivery through the original verified source.',
  },
};
const batchEnvelope = DesktopAutomationSocketRequestSchema.extend({
  command: z.object({ name: z.enum(['batch', 'edit.submit']), operations: z.array(z.unknown()) }),
});
const statusWithSession = DesktopAutomationSocketRequestSchema.extend({
  command: z.object({ name: z.literal('job.status'), session: z.unknown() }),
});

// Report the first failing instruction without echoing a path, a script or an ID.
function batchProblem(value: unknown, issue: z.core.$ZodIssue | undefined, secret: Buffer): string | undefined {
  if (!issue || issue.path[0] !== 'command' || issue.path[1] !== 'operations') return;
  const request = batchEnvelope.safeParse(value);
  if (!request.success || !timingSafeEqual(Buffer.from(request.data.credential, 'hex'), secret)) return;
  const { operations } = request.data.command;
  const step = issue.path[2];
  if (step === undefined && issue.code === 'too_big') {
    return `一次最多提交 ${issue.maximum} 步，这次有 ${operations.length} 步。请按可以独立撤销的修改分组提交。`;
  }
  if (typeof step !== 'number') return;
  const prefix = `第 ${step + 1} 步`;
  if (issue.path[3] === 'name') {
    return DesktopRehearsalOperationSchema.safeParse(operations[step]).success
      ? `${prefix}不支持批量提交，可用 rehearsal 试排后采纳。`
      : `${prefix}的操作名不支持批量提交，请用 help 核对。`;
  }
  const field = issue.path.slice(3, 5).filter(key => typeof key === 'string' && /^[a-z][a-zA-Z]{0,34}$/.test(key)).join('.');
  return `${prefix}${field ? ' 的 ' + field + ' ' : ''}参数有误，请用 help 核对。`;
}

type EditorAvailability = DesktopAutomationAvailabilityContext | null | undefined;

function commandAvailability(name: string, context: EditorAvailability, flaAvailable: boolean, exportAvailable: boolean) {
  if (discoveryNames.has(name)) return { status: 'available' };
  if (name === 'series.continuity') return { status: 'conditional', reason: 'EXPLICIT_SERIES_SCOPE_REQUIRED' };
  if (name === 'production.archive') return { status: 'conditional', reason: 'PRODUCTION_GENERATION_REQUIRED' };
  if (name === 'production.stage') return { status: 'conditional', reason: 'PRODUCTION_UPLOAD_REQUIRED' };
  if (name === 'production.status' || name === 'production.cancel' || name === 'production.reconcile' || name === 'production.resume') return { status: 'conditional', reason: 'PRODUCTION_OPERATION_REQUIRED' };
  if (name.startsWith('library.inspect') && !flaAvailable) return { status: 'blocked', reason: 'FLA_INSPECTION_UNAVAILABLE' };
  if (isLibraryCommand(name)) return { status: 'conditional', reason: name === 'library.motion' || name === 'library.search' || name === 'library.cast' || name === 'library.visual' ? 'EXPLICIT_ROOTS_REQUIRED' : 'LIBRARY_CANDIDATE_REQUIRED' };
  if (isFlaInspectionCommand(name)) return flaAvailable
    ? { status: 'conditional', reason: 'FLA_SOURCE_OR_JOB_REQUIRED' }
    : { status: 'blocked', reason: 'FLA_INSPECTION_UNAVAILABLE' };
  if (desktopExportNames.has(name) && !exportAvailable) return { status: 'blocked', reason: 'EXPORT_UNAVAILABLE' };
  if (sessionExport(name)) return { status: 'conditional', reason: 'DESKTOP_SESSION_REQUIRED' };
  if (isJobControl(name)) return { status: 'conditional', reason: 'EXPORT_JOB_REQUIRED' };
  if (name === 'fla.video.import.status') return flaAvailable
    ? { status: 'conditional', reason: 'FLA_VIDEO_OPERATION_REQUIRED' }
    : { status: 'blocked', reason: 'FLA_VIDEO_UNAVAILABLE' };
  if (context === null) return { status: 'blocked', reason: 'EDITOR_UNAVAILABLE' };
  if (context === undefined) return { status: 'unknown', reason: 'EDITOR_STATUS_UNKNOWN' };
  if (name === 'query') return context.hasProject ? { status: 'available' }
    : { status: 'conditional', reason: 'PROJECT_SUMMARY_ONLY' };
  if (name === 'state') return context.hasProject ? { status: 'available' }
    : { status: 'blocked', reason: 'NO_PROJECT' };
  if (name === 'character.appearance.read') return context.hasProject ? { status: 'conditional', reason: 'CHARACTER_VISUAL_REQUIRED' }
    : { status: 'blocked', reason: 'NO_PROJECT' };
  if (name === 'animation.frame.read') return context.hasProject ? { status: 'conditional', reason: 'ANIMATION_FRAME_REQUIRED' }
    : { status: 'blocked', reason: 'NO_PROJECT' };
  if (name === 'job.result.read') return context.hasProject ? { status: 'conditional', reason: 'ORIGINAL_RESULT_REQUIRED' }
    : { status: 'blocked', reason: 'NO_PROJECT' };
  if (name === 'asset.image.read') return context.hasProject ? { status: 'conditional', reason: 'IMAGE_OR_VIDEO_SAMPLE_REQUIRED' }
    : { status: 'blocked', reason: 'NO_PROJECT' };
  if (context.paused) return { status: 'blocked', reason: 'PAUSED' };
  if (context.busy) return { status: 'conditional', reason: 'EDITOR_BUSY' };
  if (name === 'project.save-as') return context.hasProject ? { status: 'conditional', reason: 'REVISION_REQUIRED' }
    : { status: 'blocked', reason: 'NO_PROJECT' };
  if (projectLifecycleNames.has(name)) {
    if (!context.lifecycleAvailable) return { status: 'blocked', reason: 'LIFECYCLE_UNAVAILABLE' };
    if (name === 'project.save') return context.hasProject ? { status: 'conditional', reason: 'REVISION_REQUIRED' }
      : { status: 'blocked', reason: 'NO_PROJECT' };
    if (context.dirty) return { status: 'conditional', reason: 'UNSAVED_CHANGES' };
    return name === 'project.close' && !context.hasProject ? { status: 'available' }
      : { status: 'conditional', reason: 'LIFECYCLE_PREFLIGHT_REQUIRED' };
  }
  if (!context.hasProject) return { status: 'blocked', reason: 'NO_PROJECT' };
  if (desktopExportNames.has(name)) return { status: 'conditional', reason: 'FORMAL_EXPORT_PREFLIGHT_REQUIRED' };
  if (name === 'asset.replacement.plan' || name === 'asset.replacement.apply') {
    return { status: 'conditional', reason: 'COMPATIBLE_ASSET_SCOPE_AND_REVISION_REQUIRED' };
  }
  if (name === 'production.submit' || name === 'edit.submit') return { status: 'conditional', reason: 'REVISION_REQUIRED' };
  if (name === 'project.settings') return { status: 'conditional', reason: 'REVISION_REQUIRED' };
  if (name === 'script.compare') return { status: 'conditional', reason: 'RETAINED_PLAN_TOKENS_AND_REVISION_REQUIRED' };
  if (name === 'fla.graphic.import' || name === 'fla.parts.import' || name === 'fla.parts.import.status') return flaAvailable
    ? { status: 'conditional', reason: 'FLA_GRAPHIC_PART_PLAN_REQUIRED' }
    : { status: 'blocked', reason: 'FLA_PART_PREVIEW_UNAVAILABLE' };
  if (name === 'fla.video.import') return flaAvailable
    ? { status: 'conditional', reason: 'FLA_VIDEO_CANDIDATE_AND_SHOT_REQUIRED' }
    : { status: 'blocked', reason: 'FLA_VIDEO_UNAVAILABLE' };
  if (name === 'fla.sequence.import') return flaAvailable
    ? { status: 'conditional', reason: 'FLA_FRAME_SEQUENCE_REQUIRED' }
    : { status: 'blocked', reason: 'FLA_FRAME_SEQUENCE_UNAVAILABLE' };
  if (name === 'fla.snapshot.import') return flaAvailable
    ? { status: 'conditional', reason: 'FLA_SNAPSHOT_PREVIEW_REQUIRED' }
    : { status: 'blocked', reason: 'FLA_SNAPSHOT_UNAVAILABLE' };
  if (name === 'fla.sound.import') return flaAvailable
    ? { status: 'conditional', reason: 'FLA_SOUND_INSPECTION_REQUIRED' }
    : { status: 'blocked', reason: 'FLA_INSPECTION_UNAVAILABLE' };
  if (name === 'navigate' && context.navigationBlocked) return { status: 'blocked', reason: 'NAVIGATION_UNAVAILABLE' };
  if (name.startsWith('visual.') && !context.visualAvailable) return { status: 'blocked', reason: 'VISUAL_UNAVAILABLE' };
  if (name === 'production.feedback-draft') return { status: 'conditional', reason: 'PRODUCTION_RECEIPT_OR_PRIVATE_DRAFT_REQUIRED' };
  if (name === 'recipe.preview' || name === 'recipe.ensemble.preview' || name === 'recipe.comic-instance.preview') return { status: 'conditional', reason: 'PREVIEW_TARGET_REQUIRED' };
  if (name === 'character.appearance.source') return { status: 'conditional', reason: 'SOURCE_SELECTION_REQUIRED' };
  return { status: 'available' };
}

function describeCommand(name: string, context: EditorAvailability, flaAvailable: boolean, exportAvailable: boolean, episodeAvailable: boolean) {
  if (name === 'episode.compile' && episodeAvailable) return { name, category: 'edit', requiresProject: false, requiresEditor: false, registered: true,
    availability: { status: 'conditional', reason: 'LOCAL_SOURCE_AND_DESTINATION_GRANTS_REQUIRED_FOR_CREATE' },
    editorModes: ['plan', 'apply'], headlessModes: ['create'] };
  if (name === 'series.continuity' || name === 'library.shelf') return { name, category: 'interactive', requiresProject: false, requiresEditor: false, registered: true,
    availability: commandAvailability(name, context, flaAvailable, exportAvailable) };
  const discovery = discoveryNames.has(name);
  const category = discovery ? 'discovery' : (name === 'state' || name === 'query' || name === 'script.compare' || name === 'dialogue.alignment.inspect' || name === 'dialogue.recording-review' || name === 'production.status' || name === 'job.result.read' || name === 'asset.image.read' || name === 'resource.part-source' || name === 'graphic.palette.plan' || name === 'graphic.native.trace.plan' || name === 'graphic.native.svg.inspect' || name === 'graphic.native.svg.export' || name === 'animation.frame.read' || name === 'character.appearance.read' || name === 'motion-preset.list' || name === 'motion.universal.list' || name === 'character.autorig.inspect' || name === 'fla.video.import.status' || isLibraryCommand(name)) ? 'read'
    : isFlaInspectionCommand(name) ? 'inspection'
    : desktopExportNames.has(name) ? 'export'
    : projectLifecycleNames.has(name) ? 'lifecycle'
    : name === 'navigate' || name === 'production.feedback-draft' ? 'interactive'
    : name === 'batch' || name === 'sequence' || name === 'edit.submit' ? 'group'
    : name === 'recipe.preview' || name === 'recipe.ensemble.preview' || name === 'recipe.comic-instance.preview' || name === 'character.appearance.source' ? 'interactive'
    : (name.endsWith('.plan') || name.endsWith('.prepare')) ? 'plan' : 'edit';
  return { name, category, requiresProject: name === 'project.save' || name === 'project.save-as' || (!discovery && !isFlaInspectionCommand(name) && !isLibraryCommand(name) && !sessionExport(name) && !isJobControl(name) && name !== 'fla.video.import.status' && name !== 'query' && name !== 'production.status' && name !== 'production.cancel' && name !== 'production.archive' && name !== 'production.stage' && !projectLifecycleNames.has(name)),
    requiresEditor: !discovery && name !== 'production.status' && name !== 'production.cancel' && name !== 'production.archive' && name !== 'production.stage' && !isFlaInspectionCommand(name) && !isLibraryCommand(name) && !sessionExport(name) && !isJobControl(name) && name !== 'fla.video.import.status', registered: true,
    availability: commandAvailability(name, context, flaAvailable, exportAvailable) };
}

/** Illustrative CLI parameter objects (the CLI supplies the command's name). */
function commandExamples(name: string, schema: z.ZodType) {
  const examples = name === 'query' ? [
    { parameters: { target: { kind: 'project' } }, note: 'Read the desktop session and current Project, even if no Project is open.' },
    { parameters: { target: { kind: 'shots', limit: 10 } }, note: 'With a Project open, list up to ten Shots.' },
  ] : name === 'library.shelf' ? [
    { parameters: { root: 'C:/素材库', action: { type: 'access' } },
      note: 'Check the directory preview policy, operation ceiling, target project and remaining visual allowance without listing cards.' },
    { parameters: { root: 'C:/素材库', action: { type: 'list', group: 'active' } },
      note: 'List saved local candidates and feedback. Keep from a completed preview with action {type:"keep",jobId,previewId}. Use {type:"reconnect",id,relativePath} after a rename. Reinspect the saved source version and frame before use.' },
    { parameters: { root: 'C:/旧库', action: { type: 'relocate', destination: 'D:/新库' } },
      note: 'Preview shelf relocation. Use apply:true to copy verified choices and saved filters, preserving existing edits.' },
    { parameters: { root: 'C:/素材库', action: { type: 'backup', file: 'D:/剧组.arsenal' } },
      note: 'Preview local shelf choices, covers and size. Set apply:true to create a new file. Use type:restore to preview it in another library.' },
  ] : name === 'library.cast' ? [
    { parameters: { roots: ['C:/素材库'], roles: [
      { id: '过客', any: ['乞丐', '老人'], beats: ['走路', '坐'], exclude: ['男孩'] },
      { id: '道具', must: ['碗'], prefer: ['破旧'] },
    ] }, note: 'Scan once for multiple needs. Name evidence cannot establish appearance or movement. Inspect before use.' },
    { parameters: { roots: ['C:/素材库'], roles: [{ id: '连续表演', performanceBeats: [
      { phrase: '起步', orientation: 'front' }, { phrase: '落脚', orientation: 'front' }, { phrase: '坐下', orientation: 'front' },
    ] }] }, note: 'Compare name-declared orientation per step. Optionally set observePerformanceJoins:true to sample bounded exact native previews of adjacent end/start frames in top groups. Preview equality/difference does not prove physical continuity, contact or repair frames.' },
  ] : name === 'library.visual' ? [
    { parameters: { roots: ['C:/素材库'], text: '红衣长发背影', limit: 8 },
      note: 'Rank pictures locally. Continue at scan.nextFileOffset, compare candidates only under the same method and framing.' },
    { parameters: { roots: ['C:/素材库'], references: [{ root: 'C:/参考图', relativePath: '角色.png',
      region: { x: 0.2, y: 0, width: 0.6, height: 0.5 } }] },
      note: 'Use only user-authorized roots and references. Open related files to inspect individual symbols.' },
    { parameters: { roots: ['C:/素材库'], flaDiscovery: {}, fileLimit: 4,
      references: [{ root: 'C:/参考图', relativePath: '角色.png' }] },
      note: 'Discover a bounded source page of stage, nested and unused FLA symbols without names. Compare first frames locally; continue with discovery.nextCursor verbatim. Unseen frames/sources remain unknown.' },
  ] : name === 'library.motion' ? [
    { parameters: { roots: ['C:/素材库'], direction: 'right', minDisplacement: 20, limit: 3 },
      note: 'Measured FLA movement. Use minPathLength, minExcursion and minTurns for out-and-back motion. Follow continuations for remaining spans, nextOffset for more files and nextCommand for the exact interval.' },
  ] : name === 'library.search' ? [
    { parameters: { roots: ['C:/素材库'], search: '背景', limit: 20 }, note: 'Replace the example path with a directory authorized by the user.' },
    { parameters: { roots: ['C:/素材库'], scope: 'image-sequences', search: '风车' },
      note: 'Find numbered images per folder and file type. Use nextCommand for ordered frames, gaps and duplicates.' },
    { parameters: { roots: ['C:/素材库'], scope: 'fla-stage', search: '背面 受伤 神机百炼' },
      note: 'Search FLA, ZIP-contained FLA and expanded XFL stage references. Page results via nextOffset, then resume the scan via scan.nextFileOffset.' },
    { parameters: { roots: ['C:/素材库'], scope: 'fla-scenes', file: '城郊/落日.fla' },
      note: 'List entire scenes including drawings without symbols. Use the exact timeline in nextCommand, even for duplicate labels.' },
    { parameters: { roots: ['C:/素材库'], scope: 'fla-library', search: '握拳' },
      note: 'Include nested and unplaced library symbols. Inspect via nextCommand to preserve the exact library path.' },
  ] : name === 'help' ? [
    { parameters: { command: 'query' }, note: 'Read the registered query schema and its current availability.' },
  ] : name === 'project.settings' ? [
    { parameters: { session: { sessionId: '550e8400-e29b-41d4-a716-446655440000',
      projectId: '550e8400-e29b-41d4-a716-446655440001', instanceId: 1 },
    expectedRevision: 0, settings: { title: 'Opening cut' } },
    note: 'Replace session and expectedRevision with the current query values. Title does not rename the project directory.' },
  ] : name === 'episode.compile' ? [
    { parameters: { session: { sessionId: '550e8400-e29b-41d4-a716-446655440000',
      projectId: '550e8400-e29b-41d4-a716-446655440001', instanceId: 1 }, expectedRevision: 0, mode: 'plan',
      sheet: { version: 2, source: { key: 'episode-one', version: 'v1' }, operation: 'create', productionMode: 'draft',
        authorizationRefs: [], deliveryChecks: [],
        shots: [{ key: 'opening', fidelity: 'script-cast', script: '镜头：开场\n时长：3000ms' }] } },
      note: 'Use current session/revision. V2 editor planning is read-only; each stable shot key has its own script and requirements. V1 single-Shot plan/apply remains supported.' },
    { parameters: { mode: 'create', sessionId: '550e8400-e29b-41d4-a716-446655440000', operationId: '550e8400-e29b-41d4-a716-446655440001',
      action: { kind: 'submit', parentDirectory: 'D:/Output', name: 'Opening', media: { voice: 'D:/Voice/line.wav' }, recordings: { '1': 'voice' },
        sheet: { version: 2, source: { key: 'episode-one', version: 'v1' }, operation: 'create', productionMode: 'strict', authorizationRefs: [], deliveryChecks: [],
          shots: [{ key: 'opening', fidelity: 'script-cast', script: '镜头：开场\n时长：3000ms\n对白：\n旁白：开始。' }] } } },
      note: 'With explicit local source and output grants, create an editable project without opening the editor. Query mode:create action:status with the same operationId; recordings maps native script dialogue ordinals (1-based) to media keys.' },
  ] : name === 'script.plan' ? [
    { parameters: { session: { sessionId: '550e8400-e29b-41d4-a716-446655440000',
      projectId: '550e8400-e29b-41d4-a716-446655440001', instanceId: 1 },
    expectedRevision: 0, script: { version: 1, shots: [{ name: '开场', durationMs: 3000 }] } },
    note: 'Replace session and expectedRevision with current state. Plan is read-only; apply the same script and planToken to commit.' },
  ] : name === 'script.compare' ? [
    { parameters: { session: { sessionId: '550e8400-e29b-41d4-a716-446655440000',
      projectId: '550e8400-e29b-41d4-a716-446655440001', instanceId: 1 },
      expectedRevision: 0, tokenA: '550e8400-e29b-41d4-a716-446655440002', tokenB: '550e8400-e29b-41d4-a716-446655440003', blockIndex: 1 },
      note: 'Compare two live retained script.plan tokens from the same Project revision and exact script; no rerender, apply or physical risk inference.' },
  ] : isJobControl(name) ? [
    { parameters: { jobId: '550e8400-e29b-41d4-a716-446655440002' },
      note: 'Use the original jobId without session. For collisions, specify jobType: export, queue or observation. Queue cancellation requires the sessionId from session.info. Use export.queue for pause, resume and retry.' },
  ] : name === 'export.start' ? [
    { parameters: { session: { sessionId: '550e8400-e29b-41d4-a716-446655440000',
      projectId: '550e8400-e29b-41d4-a716-446655440001', instanceId: 1 }, jobId: '550e8400-e29b-41d4-a716-446655440002' },
      note: 'Start an export.prepare job once, or register its start during preparation. export.enqueue runs automatically.' },
  ] : name === 'job.result.read' ? [
    { parameters: { session: { sessionId: '550e8400-e29b-41d4-a716-446655440000',
      projectId: '550e8400-e29b-41d4-a716-446655440001', instanceId: 1 },
      expectedRevision: 0, jobId: '550e8400-e29b-41d4-a716-446655440002',
      nativeJobId: '550e8400-e29b-41d4-a716-446655440003', byteOffset: 0 },
    note: 'Use the original job.status resultRef or diagnosticRef (kind and sha256) and the matching current session. Continue from nextOffset; do not re-export.' },
  ] : name === 'production.submit' ? [
    { parameters: { session: { sessionId: '550e8400-e29b-41d4-a716-446655440000',
      projectId: '550e8400-e29b-41d4-a716-446655440001', instanceId: 1 },
    operationId: '550e8400-e29b-41d4-a716-446655440002', expectedRevision: 0,
    script: { version: 1, shots: [{ name: '开场', durationMs: 3000 }] } },
    note: 'Replace the session and revision from state; choose a new operationId once. Read production.status for the same operation instead of submitting again.' },
  ] : name === 'shot.create' ? [
    { parameters: { session: { sessionId: '550e8400-e29b-41d4-a716-446655440000',
      projectId: '550e8400-e29b-41d4-a716-446655440001', instanceId: 1 },
    expectedRevision: 0, title: 'Opening', durationMs: 3000 },
    note: 'Replace session and expectedRevision with the current session and revision from query.' },
  ] : ['session.info', 'capabilities', 'state'].includes(name) ? [{ parameters: {} }] : [];
  return examples.filter(({ parameters }) => schema.safeParse({ ...parameters, name }).success);
}

const failure = (code: FailureCode, message: string): Extract<DesktopAutomationResult, { ok: false }> => ({ ok: false, code, message });

function isTrustedAutomationSender(window: BrowserWindow | null, event: IpcMainEvent | IpcMainInvokeEvent): boolean {
  return Boolean(window && !window.isDestroyed() && window.webContents.id === event.sender.id &&
    event.senderFrame?.routingId === window.webContents.mainFrame.routingId);
}

export function registerUnavailableDesktopAutomation(ipcMain: IpcMain, getWindow: () => BrowserWindow | null) {
  ipcMain.handle(IPC_CHANNELS.DESKTOP_AUTOMATION_STATUS, () => null);
  ipcMain.handle(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL, (event, value: unknown) => {
    if (!isTrustedAutomationSender(getWindow(), event) || !DesktopRehearsalWorkbenchCommandSchema.safeParse(value).success) {
      return failure('INVALID_REQUEST', 'Invalid rehearsal workbench request.');
    }
    return failure('UNAVAILABLE', '排练暂不可用。');
  });
  ipcMain.handle(IPC_CHANNELS.DESKTOP_AUTOMATION_PROJECT_HANDOFF, (event, value: unknown) => {
    if (!isTrustedAutomationSender(getWindow(), event) || !DesktopProjectHandoffWorkbenchSchema.safeParse(value).success) {
      return failure('INVALID_REQUEST', '本机工程交接请求无效。');
    }
    return failure('UNAVAILABLE', '本机工程交接暂不可用。');
  });
  return () => {
    ipcMain.removeHandler(IPC_CHANNELS.DESKTOP_AUTOMATION_STATUS);
    ipcMain.removeHandler(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL);
    ipcMain.removeHandler(IPC_CHANNELS.DESKTOP_AUTOMATION_PROJECT_HANDOFF);
  };
}

/** The local socket has only this set of typed commands and never calls IPC chosen by the client. */
export async function startDesktopAutomation(options: {
  registerMaintenanceCheck?: (ready: () => boolean) => void;
  ipcMain: IpcMain;
  retainedVideoDecoder?: Pick<import('../services/FlaEmbeddedVideoService').FlaEmbeddedVideoService, 'readSampleFrame'>;
  getWindow: () => BrowserWindow | null;
  userData: string;
  libraryDirectoryIndex?: ReturnType<typeof createDesktopLibraryDirectoryIndex>;
  libraryVisualSearch?: ReturnType<typeof createLibraryVisualSearch>;
  libraryShelf?: ArsenalShelf;
  libraryKnowledge?: { directory: string; assertDirectory: (scope?: 'queue' | 'queue-missing') => void; readQueue?: (file: string) => Promise<Buffer>; queueOwner?: () => string | undefined };
  appVersion: string;
  directorReviews?: ReturnType<typeof createDirectorReviewStore>;
  controlledFeedbackBoard?: ControlledFeedbackBoard;
  cliFile: string;
  frameObservation?: Omit<ReturnType<typeof createDesktopFrameObservationJobs>, 'requestStoryboard' | 'hasActiveCapture' | 'prepareRecentFrame' | 'discardPreparedFrame' | 'cancelActiveCapture' | 'waitForScreeningSettlement' | 'requestRehearsal' | 'controls' | 'playbackTail' | 'recordPlaybackOpened' | 'readPriorityFrame' | 'readRehearsalFrame' | 'readOcclusionPicture' | 'reviewFaceRepair' | 'summarizeRehearsalFrames' | 'inspectAuthorized' | 'readSavedFrameWindow' | 'readSavedSoundtrack' | 'screeningEvidence' | 'reconcileScreeningEvidence' | 'hasSilhouetteScope' | 'observationTiming' | 'subscribe'>
    & Partial<Pick<ReturnType<typeof createDesktopFrameObservationJobs>, 'requestStoryboard' | 'requestRehearsal' | 'controls' | 'playbackTail' | 'recordPlaybackOpened' | 'readPriorityFrame' | 'readRehearsalFrame' | 'readOcclusionPicture' | 'reviewFaceRepair' | 'summarizeRehearsalFrames' | 'inspectAuthorized' | 'readSavedFrameWindow' | 'readSavedSoundtrack' | 'screeningEvidence' | 'reconcileScreeningEvidence' | 'hasSilhouetteScope' | 'observationTiming' | 'subscribe'>>;
  exportJobs?: Omit<ReturnType<typeof createDesktopExportJobs>, 'hasOutstandingExport' | 'productionExportSource' | 'productionExportIdentity' | 'readPublishedVideo' | 'inspectPortableCopyJob' | 'subscribe' | 'requestTracked'> &
    Partial<Pick<ReturnType<typeof createDesktopExportJobs>, 'productionExportSource' | 'productionExportIdentity' | 'readPublishedVideo' | 'inspectPortableCopyJob' | 'subscribe' | 'requestTracked'>>;
  queueReady?: Promise<void>;
  exportQueue?: { worker: Pick<ExportQueue, 'command' | 'submit' | 'submitMany' | 'derive' | 'lookup'> & Partial<Pick<ExportQueue, 'provenance' | 'performanceDeliveryEvidence'>>;
    snapshot: import('../services/ExportPreparationService').ExportPreparationServiceOptions['getCurrentProjectSnapshot'] };
  idleRenderer?: import('../services/IdleRenderService').IdleRenderService;
  cliLauncherFile?: string;
  thumbnailGenerator?: ThumbnailGenerator;
  seriesDelivery?: import('../services/SeriesDeliveryService').SeriesDeliveryService;
  allowWindowlessSeriesDelivery?: () => boolean;
  seriesContinuity?: ReturnType<typeof createDesktopAutomationSeries>;
  seriesProduction?: import('../services/SeriesProductionService').SeriesProductionService;
  episodeProduction?: import('../services/EpisodeProductionService').EpisodeProductionService;
  episodeEditor?: ReturnType<typeof import('./desktop-automation-worker').createEpisodeEditorCommands>;
  ensureEpisodeSession?: () => Promise<void>;
  openEpisodeEditor?: () => Promise<void>;
  seriesTemplates?: { projects: import('../services/ProjectService').ProjectService;
    snapshot: import('../services/ExportPreparationService').ExportPreparationServiceOptions['getCurrentProjectSnapshot'] };
  libraryAudioProbe?: AudioMetadataProbe;
  libraryVideo?: import('./desktop-automation-library').LibraryVideoReader;
  localDialogueRecognition?: LocalDialogueRecognition;
  projectChangeEvents?: boolean;
  readStill?: import('../services/AssetCanvasImageService').AssetCanvasImageService['readFromValidatedProject'];
  readLiveProjectSnapshot?: Parameters<typeof createDesktopAutomationSeries>[0]['readLiveOpeningSnapshot'];
  flaInspection?: ReturnType<typeof createDesktopFlaInspectionJobs>;
  importAssets?: (projectRoot: string, command: AssetImportCommand) => Promise<AssetImportResponse>;
  referenceFootContacts?: {
    snapshot: import('../services/ExportPreparationService').ExportPreparationServiceOptions['getCurrentProjectSnapshot'];
    analyze: (input: Parameters<typeof analyzeReferenceFootContacts>[0]) => ReturnType<typeof analyzeReferenceFootContacts>;
  };
  openRehearsalObservation?: typeof import('../windows/rehearsal-player').openRehearsalPlayer;
  resourceLibrary?: (projectRoot: string, command: ResourceLibraryCommand) => Promise<DesktopAutomationResult>;
  readSavedCameraBorrowSource?: (projectRoot: string, sourceToken?: string, videoAssetId?: string) => Promise<import('../../domain').Project>;
  selectResourceSource?: (projectRoot: string, command: ResourceSourceCommand) => Promise<ProjectResourceImportChooseResponse>;
}): Promise<() => void> {
  const secret = randomBytes(32);
  const sessionId = randomUUID();
  const sessionFile = path.join(options.userData, `desktop-automation-${sessionId}.json`);
  const seriesContinuity = options.seriesContinuity ?? createDesktopAutomationSeries({ userData: options.userData, frameObservation: options.frameObservation,
    performanceDeliveryEvidence: async (...args) => {
      await options.queueReady;
      return options.exportQueue?.worker.performanceDeliveryEvidence?.(...args);
    },
    exportUsesJobId: id => options.exportJobs?.has(id) === true, readLiveOpeningSnapshot: options.readLiveProjectSnapshot });
  const directorReviews = options.directorReviews ?? createDirectorReviewStore(options.userData);
  type DirectorRevisionEntry = { signature: string; result: Promise<DesktopAutomationResult>;
    settle: (result: DesktopAutomationResult) => Promise<DesktopAutomationResult> | DesktopAutomationResult;
    late?: { requestId: string; senderId: number; accept: (result: DesktopAutomationResult) => void } };
  const directorRevisions = new Map<string, DirectorRevisionEntry>();
  const rehearsalDrafts = createRehearsalDraftStore(options.userData, options.retainedVideoDecoder);
  // Main owns retained facts. A failed explicit retain must not hide earlier
  // successful archives, and a proposed archive is never an accepted receipt.
  async function findOccurrenceAcceptedDraft(projectId: string, root: string, candidateId: string,
    takeId: unknown, revision: unknown): Promise<string | undefined> {
    const matches = (draft: Pick<RehearsalDraft, 'source' | 'occurrenceKeyArchive'>) =>
      draft.source.candidateId === candidateId && draft.source.candidateVersion === 1 &&
      draft.occurrenceKeyArchive?.decision === 'accepted' && draft.occurrenceKeyArchive.takeId === takeId &&
      draft.occurrenceKeyArchive.acceptedRevision === revision;
    const verify = async (id: string) => {
      const stored = await rehearsalDrafts.get(projectId, root, id).catch(() => undefined);
      return stored && matches(stored) ? id : undefined;
    };
    if (await verify(candidateId)) return candidateId;
    const limit = 64;
    for (let offset = 0; ; offset += limit) {
      const page = await rehearsalDrafts.list(projectId, root, offset, limit);
      for (const summary of page.summaries) {
        if (!matches(summary)) continue;
        const id = await verify(summary.id);
        if (id) return id;
      }
      if (offset + limit >= page.total) return undefined;
    }
  }

  const repairBudget = createRepairBudgetStore(options.userData);
  function repairBudgetCounts({ consumed, known, stopped }: Awaited<ReturnType<typeof repairBudget.read>>) {
    return { consumed, known, ...(stopped && { stopped }) };
  }

  // The Renderer owns the plan. Main owns only its original file proof,
  // which is never reconstructed from a later registration retry.
  type GridProof = { session: ProductionReceipt['session']; root: string; revision: number; baseline: string;
    shotIds: string[]; grid: z.infer<typeof RehearsalBatchGridSchema>; media: GridMediaPin; catalogUpdatedAt: string;
    isolatedInvalidation?: { assetIds: string[]; preservedIds: string[] }; replacedArtwork?: true };
  type BatchMediaProof = Pick<GridProof, 'session' | 'root' | 'revision' | 'baseline' | 'shotIds' | 'media'>;
  const ordinaryBatchProofs = new Map<string, BatchMediaProof>();
  const crossBatchProofs = new Map<string, BatchMediaProof>();
  const gridProofs = new Map<string, GridProof>();
  function batchMediaLive(proof: BatchMediaProof, session: GridProof['session']) {
    const snapshot = options.readLiveProjectSnapshot?.(proof.root);
    return sameProductionSession(proof.session, session) && snapshot?.openInstanceId === session.instanceId &&
      snapshot.project.id === session.projectId && snapshot.revision === proof.revision &&
      gridCatalogDigest(snapshot.project) === proof.baseline ? snapshot.project : undefined;
  }
  async function recheckBatchProof(proof: BatchMediaProof, session: GridProof['session']) {
    const project = batchMediaLive(proof, session);
    if (!project || !gridMediaReady(proof.media)) return false;
    const pin = await pinProjectMedia(proof.root, project, new Set(proof.media.rows.map(row => row.assetId))).catch(() => undefined);
    return !!pin && isDeepStrictEqual(pin, proof.media) && !!batchMediaLive(proof, session);
  }
  function boundedBatchProof<T extends BatchMediaProof>(map: Map<string, T>, id: string, proof: T) {
    map.set(id, proof);
    if (map.size > 128) map.delete(map.keys().next().value!);
  }
  const gridBusy = new Set<string>();
  const retentionProbes = new Map<string, Promise<DesktopAutomationResult>>();
  const screeningBusy = new Set<string>();
  // Renderer restoration mutates a private candidate owner. Until Main's
  // final byte/receipt verification succeeds, never route that ID through
  // the ordinary rehearsal fallback (including disconnected activations).
  const screeningQuarantine = new Map<string, { receiptId: string; session: GridProof['session'] }>();
  const gridMediaDigest = (media: GridMediaPin) => createHash('sha256').update(stableReceiptJson(media)).digest('hex');
  async function currentScreeningMedia(proof: GridProof, root: string, session: GridProof['session'], revision: number) {
    const live = () => {
      const snapshot = options.readLiveProjectSnapshot?.(root);
      return snapshot?.openInstanceId === session.instanceId && snapshot.project.id === session.projectId &&
        snapshot.revision === revision ? snapshot.project : undefined;
    };
    const project = live();
    if (!project || proof.root !== root || proof.revision !== revision || !sameProductionSession(proof.session, session) ||
        gridCatalogDigest(project) !== proof.baseline || !gridMediaReady(proof.media)) return false;
    const media = await pinGridMedia(root, project, proof.shotIds, proof.grid).catch(() => undefined);
    const current = live();
    return !!media && gridMediaReady(media) && isDeepStrictEqual(media, proof.media) && !!current &&
      gridCatalogDigest(current) === proof.baseline;
  }
  function gridReply(result: DesktopAutomationResult, proof: GridProof | undefined, rechecked = false): DesktopAutomationResult {
    if (!result.ok || !proof) return result;
    return { ...result, data: { ...result.data, mediaEvidence: proof.isolatedInvalidation && !rechecked ? 'isolated-invalidated-rows' : gridMediaReady(proof.media) ? 'actual-file-digests' : 'unverified-media',
      mediaEvidenceScope: rechecked ? 'checked-for-this-request' : 'registration-only',
      ...(proof.isolatedInvalidation && !rechecked && { invalidatedAssetIds: proof.isolatedInvalidation.assetIds }),
      mediaIssues: proof.media.rows.filter(row => row.health !== 'ready').map(({ assetId, health }) => ({ assetId, health })),
      unresolvedMediaDependencies: proof.media.unresolved, ...(proof.media.truncated && { mediaProofTruncated: true }) } };
  }
  function screeningBudgetView(journal: ScreeningObservationJournal) {
    const reservedPictures = journal.jobs.reduce((sum, job) => sum + (screeningObservationUnstarted(job) ? 0 : job.pictures), 0);
    const acquiredPictures = journal.jobs.reduce((sum, job) => sum + (job.evidence?.candidates.reduce((n, lane) => n + lane.frames.length, 0) ?? 0), 0);
    const elapsedMs = journal.jobs.reduce((sum, job) => sum + (job.evidence?.elapsedMs ?? 0), 0);
    return { imageLimit: journal.imageLimit, timeLimitMs: journal.timeLimitMs, reservedPictures, acquiredPictures, elapsedMs,
      invalidatedCandidateIds: journal.invalidatedCandidateIds ?? [],
      stopReason: journal.jobs.some(job => !job.evidence && !screeningObservationUnstarted(job)) ? 'outcome-unknown' : reservedPictures >= journal.imageLimit ? 'image-budget' :
        elapsedMs >= journal.timeLimitMs ? 'time-budget' : 'ready',
      jobs: journal.jobs.map(({ jobId, shotId, candidateVersions, frameIndexes, continuous, observationScope, pictures, evidence, rejectedBeforeAdmission, cancelledBeforeStart }) => ({
        jobId, shotId, candidateVersions, frameIndexes, continuous, observationScope, pictures: screeningObservationUnstarted({ rejectedBeforeAdmission, cancelledBeforeStart }) ? 0 : pictures, status: cancelledBeforeStart ? 'cancelled-before-start' : rejectedBeforeAdmission ? 'not-admitted' : evidence?.candidates.some(lane => lane.frames.length || lane.sound) ? 'historical-verified-bytes' : evidence ? 'settled-no-verified-artifacts' : 'outcome-unknown', evidence,
      })), retainedArtifacts: 'not-revalidated', listening: 'not-claimed' };
  }
  async function settleNativeScreening(setId: string, session: GridProof['session'], root: string, proof: GridProof,
    job: ScreeningObservationJournal['jobs'][number], read: ReadScreeningEvidence) {
    // Admission sealed this claim against the live grid. Settlement accounts
    // for that exact original request, not the later presentation revision.
    if (job.sessionId !== session.sessionId || job.instanceId !== session.instanceId ||
        proof.root !== root || proof.revision !== job.revision || !sameProductionSession(proof.session, session) ||
        !gridMediaReady(proof.media)) return;
    const raw = await read({ root, session, setId, shotId: job.shotId, revision: job.revision,
      receiptId: job.receiptId, frameIndexes: job.frameIndexes, continuous: job.continuous, observationScope: job.observationScope,
      candidateVersions: job.candidateVersions, pin: proof.media.rows });
    if (raw && 'cancelledBeforeStart' in raw && raw.cancelledBeforeStart === true) {
      return rehearsalDrafts.settleScreeningObservation(session.projectId, root, setId, job,
        { baseline: proof.baseline, mediaDigest: gridMediaDigest(proof.media) }, raw);
    }
    const evidence = ScreeningObservationEvidenceSchema.safeParse(raw);
    if (!evidence.success || evidence.data.candidates.reduce((n, lane) => n + lane.frames.length, 0) > job.pictures) return;
    return rehearsalDrafts.settleScreeningObservation(session.projectId, root, setId, job,
      { baseline: proof.baseline, mediaDigest: gridMediaDigest(proof.media) }, evidence.data);
  }
  function screeningShortlistView(data: Record<string, unknown>, journal: ScreeningObservationJournal,
    session: GridProof['session'], project: Project) {
    const parsed = z.object({ ranking: z.object({ observationProposal: z.object({
      stages: z.object({ observation: z.record(z.string(), z.unknown()) }).passthrough(),
      nextKeyframe: z.record(z.string(), z.unknown()).optional(),
      continuousSound: z.record(z.string(), z.unknown()).optional(),
    }).passthrough() }).passthrough() }).safeParse(data);
    if (!parsed.success) return data;
    const proposal = parsed.data.ranking.observationProposal;
    const next = { ...proposal, stages: { ...proposal.stages, observation: { ...proposal.stages.observation } } };
    for (const key of ['nextKeyframe', 'continuousSound'] as const) {
      const item = proposal[key];
      if (!item?.action || typeof item.action !== 'object') continue;
      const command = DesktopRehearsalSchema.safeParse({ name: 'rehearsal', session,
        action: { ...item.action, jobId: session.sessionId } });
      if (!command.success || command.data.action.kind !== 'observe') continue;
      const action = command.data.action;
      const shot = project.shots.find(row => row.id === action.shotId);
      if (!shot) continue;
      const budget = screeningBudgetView(journal);
      const remaining = missingScreeningObservation(action, journal, project.fps, shot.durationMs,
        budget.stopReason === 'ready' ? budget.imageLimit - budget.reservedPictures : 0);
      if (key === 'nextKeyframe') {
        next.stages.observation.pixelCheckedIds = remaining.checkedIds;
        next.stages.observation.pixelPartialIds = remaining.partialIds;
        next.stages.observation.pixelMissingIds = remaining.missingIds;
        // Preserve the scope of the proposed whole shortlist for the GUI to
        // recalculate remaining lanes after each settled subset.
        next.stages.observation.keyframeRequest = item.action;
      }
      if (key === 'continuousSound' && !remaining.overlappingIds.length) continue;
      const { action: _action, ...metadata } = item;
      void _action;
      if (remaining.action) {
        const { jobId: _jobId, ...operation } = remaining.action;
        void _jobId;
        next[key] = { ...metadata, action: operation, candidateIds: operation.candidateIds,
          candidateVersions: operation.candidateVersions,
          maximumPictures: operation.candidateIds.length * (operation.continuous ?
            operation.continuous.endFrame - operation.continuous.startFrame + 1 :
            operation.samples?.kind === 'frames' ? operation.samples.frameIndexes.length : 0) };
      } else {
        if (key === 'nextKeyframe') delete next.nextKeyframe;
        else next.continuousSound = { ...metadata, candidateIds: [], maximumPictures: 0, status: 'retained-bytes-not-listened' };
      }
    }
    return { ...data, ranking: { ...parsed.data.ranking, observationProposal: next } };
  }
  type StyleProof = { session: ProductionReceipt['session']; root: string; revision: number;
    receipt: DirectorStyleReactionReceipt; media: GridMediaPin; privateOccurrence?: OccurrenceTakeTarget };
  const styleGazeProofs = new Map<string, { session: ProductionReceipt['session']; root: string; revision: number; receipt: DirectorStyleGazeReceipt }>();
  const styleSoundProofs = new Map<string, StyleProof>();
  async function pinStyleSound(root: string, session: ProductionReceipt['session'], revision: number,
    input: Omit<DirectorStyleReactionReceipt, 'sourceExitMs'>, privateOccurrence?: OccurrenceTakeTarget): Promise<StyleProof | undefined> {
    const live = () => {
      const snapshot = options.readLiveProjectSnapshot?.(root);
      return snapshot?.openInstanceId === session.instanceId && snapshot.project.id === session.projectId &&
        snapshot.revision === revision ? snapshot.project : undefined;
    };
    const project = live();
    const shot = project && privateOccurrence ? occurrenceTakeSource(project, input.shotId, privateOccurrence, input.segment).span.shot
      : project?.shots.find(row => row.id === input.shotId);
    const line = shot?.dialogues.find(row => row.id === input.dialogueId);
    const clip = shot?.audioClips.find(row => row.id === input.clipId);
    if (!project || !shot || !line || clip?.role !== 'sfx' || clip.muted || !clip.volume) return;
    const assets = new Map(project.assets.map(row => [row.id, row]));
    const voices = resolveDialogueVoiceParts(shot, line, id => assets.get(id));
    const expected = line.voiceSplice?.clips.length ?? (line.audioClipId ? 1 : 0);
    if (!expected || voices.length !== expected || voices.some(row => row.clip.muted || !row.clip.volume || !row.asset.durationMs)) return;
    const ids = new Set([clip.assetId, ...voices.map(row => row.asset.id)]);
    // These are the selected, real audio sources we promise to compare and
    // retain, not a request to hash an entire unrelated scene.
    if ([...ids].some(id => { const asset = assets.get(id); return asset?.kind !== 'audio' || !asset.sha256; })) return;
    const media = await pinProjectMedia(root, project, ids);
    const current = live();
    if (!gridMediaReady(media) || !current || gridCatalogDigest(current) !== gridCatalogDigest(project)) return;
    return { root, session, revision, media, privateOccurrence, receipt: { ...input, sourceExitMs: Math.max(...voices.map(row => row.endMs)) } };
  }

  async function verifiedStyleComparison(comparison: DirectorStyleComparison, root: string,
    session: ProductionReceipt['session'], revision: number) {
    const live = () => {
      const snapshot = options.readLiveProjectSnapshot?.(root);
      return snapshot?.openInstanceId === session.instanceId && snapshot.project.id === session.projectId &&
        snapshot.revision === revision ? snapshot.project : undefined;
    };
    const project = live();
    if (!project) return false;
    const token = await seriesContinuity.searchFrameProof(comparison.selection, project, root).catch(() => undefined);
    return token === comparison.token && live() === project;
  }
  async function verifyFaceRepair(root: string, session: ProductionReceipt['session'], revision: number, focus: FaceRepairScope) {
    const snapshot = options.readLiveProjectSnapshot?.(root);
    if (!snapshot || snapshot.openInstanceId !== session.instanceId || snapshot.project.id !== session.projectId || snapshot.revision !== revision)
      throw new Error('当前工程快照已变。');
    if (focus.allowVerifiedRestore && (snapshot.project.shots.find(row => row.id === focus.shotId)?.preservePerformance ||
        await faceRepairHasException(root, snapshot.project, focus)))
      throw new Error('导演保留的表演或质检例外须先人工核对。');
    await verifyFaceRepairMedia(root, snapshot.project, focus);
    const latest = options.readLiveProjectSnapshot?.(root);
    if (!latest || latest.openInstanceId !== session.instanceId || latest.revision !== revision ||
        !isDeepStrictEqual(latest.project, snapshot.project))
      throw new Error('工程在素材核验期间变化。');
    return latest.project.editorialSequences?.filter(sequence => sequence.occurrences.some(row =>
      row.id === focus.occurrence?.occurrenceId && row.shotId === focus.shotId)).length === 1;
  }
  const trackedRepairs = new Map<string, { shotId: string; markerId: string; directory: string; faceOccurrence?: string; faceScope?: FaceRepairScope;
    faceOriginal?: { id: string; version: number };
    limit: number; revision: number; instanceId: number; scopeFingerprint: string; candidates: Map<string, LocalRepairReservation> }>();
  // One transient evidence/commit permission per exact marker in this Main.
  // A competing set can still preview, but cannot dispatch a new trial,
  // decide a verdict, or commit until this original result has settled.
  const repairScopeBusy = new Set<string>();
  // A verified terminal result with failed persistence still forbids another
  // formal trial or adoption in this Main. Only a verified disk read can clear it.
  const unconfirmedRepairStops = new Set<string>();
  const unconfirmedRepairStop = () => failure('UNAVAILABLE',
    '已得到正式停止依据，但尚未确认保存；本次桌面会话不会继续试修或采纳。');
  function acquireRepairScope(directory: string) {
    if (repairScopeBusy.has(directory)) return undefined;
    repairScopeBusy.add(directory);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      repairScopeBusy.delete(directory);
    };
  }
  const repairBusy = () => failure('UNAVAILABLE', '同一疑点的正式试修或复核仍在结算；等待原回执后再决定。');
  const feedbackDrafts = createProductionFeedbackDraftStore(options.userData);
  const museReading = createMuseReadingArchive(options.userData);
  const feedbackPublication = createFeedbackPublication(options.controlledFeedbackBoard);
  const libraryDirectoryIndex = options.libraryDirectoryIndex ?? createDesktopLibraryDirectoryIndex(options.userData);
  const libraryShelf = options.libraryShelf ?? createArsenalShelf(options.userData);
  const inspectionQueue = options.flaInspection?.hasSnapshotPreview && typeof options.flaInspection.attachInspectionQueue === 'function'
    ? createDesktopLibraryInspectionQueue(options.libraryKnowledge?.directory ?? options.userData, options.flaInspection, libraryShelf, options.libraryKnowledge?.assertDirectory, options.libraryKnowledge?.readQueue, libraryDirectoryIndex, options.libraryKnowledge?.queueOwner) : undefined;
  const detachInspectionQueue = inspectionQueue && options.flaInspection?.attachInspectionQueue(inspectionQueue.setForegroundBlocked, inspectionQueue.reviewHandoff);
  const visualSearch = options.libraryVisualSearch ?? createLibraryVisualSearch(
    options.userData, libraryDirectoryIndex, undefined, options.thumbnailGenerator, options.libraryVideo);
  const oversizedImage = () => failure('UNAVAILABLE',
    'Image exceeds the stream reply limit. Use a single asset.image.read with --image-dir.');
  const help = new Map<string, { schema: unknown; examples?: unknown[] }>();
  // A local dispatch needs only a deadline and a close event, never a TCP
  // connection or a copy of the external credential.
  class WorkbenchTurn extends EventEmitter {
    destroyed = false;
    private timer?: NodeJS.Timeout;
    constructor(readonly finish: (result?: DesktopAutomationResult) => void) { super(); }
    setTimeout(ms: number) {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.destroy(), ms);
    }
    destroy(result?: DesktopAutomationResult) {
      if (this.destroyed) return;
      this.destroyed = true;
      clearTimeout(this.timer);
      this.emit('close');
      this.finish(result);
    }
  }
  const sockets = new Set<Socket | WorkbenchTurn>();
  const videoImports = new Map<string, VideoImportJob>();
  const production = new Map<string, ProductionReceipt>();
  const exportOwner = (jobId: string) => [...production.values()].find(job => job.activeExport?.jobId === jobId)?.activeExport;
  const recoveryStore = createProductionRecoveryStore(options.userData);
  const exportRecovery = createDesktopExportRecovery(options.userData);
  const recoveryReservations = new Set<string>();
  let productionGeneration: string | undefined;
  const productionKey = (operationId: string, generation?: string) => `${generation ?? 'legacy'}:${operationId}`;
  const stagedProduction = new Map<string, StagedProduction>();
  type SoundAcceptanceScope = { setId: string; session: { sessionId: string; projectId: string; instanceId: number } };
  type SoundAcceptance = SoundAcceptanceScope & { candidateTakeId: string; receipt: string; resolved: boolean; rejected?: boolean };
  // A dispatched write remains owned until the receiving caller acknowledges
  // the exact acceptance or its fresh lookup; socket writes are not consumption.
  const soundAcceptanceKey = (original: SoundAcceptanceScope) =>
    JSON.stringify([original.session.sessionId, original.session.projectId, original.session.instanceId, original.setId]);
  const unsettledSoundAcceptances = new Map<string, SoundAcceptance>();
  const pending = new Map<string, { socket?: Socket | WorkbenchTurn; onComplete?: (result: DesktopAutomationResult, fromRenderer: boolean) => void; timer: NodeJS.Timeout; senderId: number; deadlineMs: number;
    fileCommand?: ScopedFileCommand; detachedImportRoot?: string; recoverDirector?: true; collectRehearsalReceipt?: true; occurrenceSoundAcceptance?: SoundAcceptance; collectRepairScope?: true; collectGridRequest?: 'probe' | 'mutation' }>();
  const flaAvailable = (name: string) => name.startsWith('fla.inspect.video') || name.startsWith('fla.video.import')
    ? options.flaInspection?.hasVideo === true : name.startsWith('fla.inspect.sequence') || name === 'fla.sequence.import'
    ? options.flaInspection?.hasFrameSequence === true : name.startsWith('fla.inspect.parts') || name === 'fla.graphic.import' || name.startsWith('fla.parts.import')
    ? options.flaInspection?.hasPartPreview === true : name.startsWith('library.inspect') || name === 'fla.inspect.catalog' || name.startsWith('fla.inspect.preview') || name === 'fla.snapshot.import'
    ? options.flaInspection?.hasSnapshotPreview === true : Boolean(options.flaInspection);
  let status: DesktopAutomationStatus = null;

  function complete(requestId: string, result: DesktopAutomationResult, fromRenderer = false): void {
    const request = pending.get(requestId);
    if (!request) return;
    pending.delete(requestId);
    clearTimeout(request.timer);
    if (request.onComplete) request.onComplete(result, fromRenderer);
  }

  const canSealPackage = () => ![...production.values()].some(job => !job.result || (!job.result.ok && job.result.outcomeUnknown) ||
    job.steps?.some(step => step.status === 'unknown'));
  options.registerMaintenanceCheck?.(() => !recoveryReservations.size && canSealPackage());
  async function runPortableClaim(service: NonNullable<typeof options.seriesTemplates>['projects'],
    action: Extract<PortableProjectHandoffAction, { kind: 'claim-unit' }>): Promise<DesktopAutomationResult> {
    const operationId = portableTargetOperationId(action.projectId, action.sourceOperationId, action.sourceUnitId);
    if (recoveryReservations.has(operationId) || [...production.values()].some(job => !job.result) ||
        production.get(productionKey(operationId)) && !production.get(productionKey(operationId))?.recovery?.portableClaim)
      return failure('UNAVAILABLE', 'The target operation is reserved or a production operation is still active.');
    recoveryReservations.add(operationId);
    try { return { ok: true, data: await claimPortableProductionUnit(recoveryStore, service, action) }; }
    catch (error) { return failure('COMMAND_FAILED', (error instanceof Error ? error.message : String(error)).slice(0, 1200)); }
    finally { recoveryReservations.delete(operationId); }
  }
  async function runPortableHandoff(service: NonNullable<typeof options.seriesTemplates>['projects'],
    action: Exclude<PortableProjectHandoffAction, { kind: 'claim-unit' }> | Extract<DesktopProjectHandoffWorkbenchRequest, { kind: 'receive-status' }>,
    receiveId?: string) {
    if (action.kind === 'inspect-received' || action.kind === 'receive-status') {
      const result = await service.inspectReceivedPortableCopy(action);
      const progress = result.sourceProgress;
      if (!progress) return result;
      const root = await productionRoot(action.kind === 'inspect-received' ? action.projectRoot : result.projectRoot!);
      // Read only the exact target operation; source progress alone is not
      // admission. Unknown or another package never clears a pending claim.
      const units = await Promise.all(progress.units.map(async unit => {
        const claim = unit.targetClaim;
        if (!claim || recoveryReservations.has(claim.operationId)) return unit;
        const journal = await recoveryStore.read(claim.operationId).catch(() => null);
        if (!journal || journal.root !== root || journal.projectId !== result.receipt.recipientProjectId ||
            journal.portableClaim?.packageSha256 !== result.receipt.sha256 ||
            journal.portableClaim.sourceOperationId !== progress.operationId || journal.portableClaim.sourceUnitId !== unit.id)
          return unit;
        return { ...unit, targetClaim: { ...claim, status: 'target-claimed', next: 'query-target-operation-only' } };
      }));
      return { ...result, sourceProgress: { ...progress, units } };
    }
    return action.kind === 'inspect' ? service.inspectPortableCopy(action.packagePath, action.sha256, action.assetOffset)
      : action.kind === 'read' ? service.readPortableCopyChunk(action) : action.kind === 'read-asset' ? service.readPortableAssetChunk(action)
        : action.kind === 'restore-dependency' ? service.restorePortableDependency(action) : service.receivePortableCopy(action, receiveId);
  }
  function trustedSender(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
    return isTrustedAutomationSender(options.getWindow(), event);
  }

  const onReply = (event: IpcMainEvent, value: unknown): void => {
    if (!trustedSender(event)) return;
    const parsed = DesktopAutomationRendererResponseSchema.safeParse(value);
    if (!parsed.success) return;
    const { requestId, result } = parsed.data;
    const active = pending.get(requestId);
    if (active?.senderId === event.sender.id) { complete(requestId, result, true); return; }
    if (active || (!result.ok && result.outcomeUnknown)) return;
    for (const revision of directorRevisions.values()) {
      if (revision.late?.requestId !== requestId || revision.late.senderId !== event.sender.id) continue;
      const { accept } = revision.late;
      delete revision.late;
      accept(result);
      return;
    }
    // The original authenticated editor may acknowledge after the request's socket deadline.
    // Retain at most one proof on the existing bounded production receipt, never replay the command.
    for (const job of production.values()) {
      const proof = job.write;
      if (proof && 'requestId' in proof && proof.requestId === requestId && proof.senderId === event.sender.id &&
          job.result && !job.result.ok && job.result.outcomeUnknown) {
        proof.late ??= result;
        break;
      }
    }
  };

  function describeVideoJob(operationId: string, job: VideoImportJob): DesktopAutomationResult {
    return { ok: true, data: { operationId, status: !job.result ? 'running' : job.result.ok ? 'completed' :
      job.result.outcomeUnknown ? 'unknown' : 'failed', ...(job.result ? { result: job.result } : {}) } };
  }

  function runVideoImport(target: BrowserWindow, command: VideoImportCommand, flaVideoSessionId: string, job: VideoImportJob) {
    const requestId = randomUUID();
    const deadlineMs = Date.now() + FLA_VIDEO_IMPORT_TIMEOUT_MS;
    const timer = setTimeout(() => complete(requestId, {
      ok: false, code: 'TIMEOUT', outcomeUnknown: true, recovery: { reason: 'unknown' },
      message: 'The video import may have reached disk. Check the saved Project before retrying.',
    }), FLA_VIDEO_IMPORT_TIMEOUT_MS);
    pending.set(requestId, { timer, deadlineMs, senderId: target.webContents.id, onComplete: result => { job.result = result; } });
    try {
      target.webContents.send(IPC_CHANNELS.DESKTOP_AUTOMATION_REQUEST, {
        requestId, sessionId, deadlineMs, appVersion: options.appVersion, command, flaVideoSessionId,
      });
    } catch {
      complete(requestId, failure('UNAVAILABLE', 'The desktop editor window closed.'));
    }
  }

  function sameProductionSession(a: ProductionReceipt['session'], b: ProductionReceipt['session']) {
    return a.sessionId === b.sessionId && a.projectId === b.projectId && a.instanceId === b.instanceId;
  }

  function isDirectBatchReceipt(result: DesktopAutomationResult, revision: number): boolean {
    return !result.ok ? !result.outcomeUnknown
      : result.data.command === 'batch' && typeof result.data.changed === 'boolean' &&
        result.data.revision === revision + Number(result.data.changed) &&
        typeof result.data.dirty === 'boolean' && Array.isArray(result.data.steps);
  }

  function isPartialProduction(result: DesktopAutomationResult) {
    return result.ok && (result.data.hasIssues === true ||
      z.object({ hasIssues: z.literal(true) }).safeParse(result.data.update).success);
  }

  function describeProduction(operationId: string, job: ProductionReceipt): DesktopAutomationResult {
    const result = job.result;
    const status = !result ? job.cancelRequested ? 'cancelling' : 'running'
      : !result.ok && result.outcomeUnknown ? 'unknown' : job.cancelled ? 'cancelled'
      : result.ok ? isPartialProduction(result) ? 'partial' : 'completed' : 'failed';
    return { ok: true, data: { operationId, session: job.session, baseRevision: job.revision, status,
      ...(job.generation ? { generation: job.generation } : {}),
      ...(job.steps ? { steps: job.steps } : {}), ...(result ? { result } : {}),
      ...(job.recovery ? { durable: true, ...(job.recovery.portableClaim && { portableClaim: job.recovery.portableClaim }), recoveryUnits: job.recovery.units.map(({ id, state, original }) =>
        ({ id, state, ...(original ? { original } : {}) })) } : {}),
      ...(status === 'unknown' && job.write ? { recoveryTarget: {
        kind: job.write.kind, revision: job.write.revision, unitId: job.write.unit?.id,
        ...('jobId' in job.write ? { jobId: job.write.jobId, destination: job.write.destination } : { requestId: job.write.requestId, ...('source' in job.write ? { source: job.write.source } : {}), projectRoot: job.write.projectRoot }),
        nextStep: 'Use production.reconcile on this operation. If the original proof is gone, inspect the saved Project or output before replanning; do not replay the write.',
      } } : {}) } };
  }


  // A raw status receipt can contain caller paths, authored text and native
  // error messages. Compact/diagnostic views select recorded facts rather
  // than attempting to scrub arbitrary strings out of an opaque result.
  const resultFacts = z.object({
    command: z.enum(['batch', 'script.apply']).optional(), revision: z.number().int().nonnegative().optional(),
    changed: z.boolean().optional(), dirty: z.boolean().optional(), hasIssues: z.boolean().optional(),
    firstShotId: z.uuid().optional(), createdShotIds: z.array(z.uuid()).optional(),
    references: z.record(z.string().regex(/^[a-zA-Z][\w-]{0,63}$/u), z.uuid()).optional(),
    applicableBlockCount: z.number().int().nonnegative().optional(), scheduledDialogueCount: z.number().int().nonnegative().optional(),
    unreadyDialogueCount: z.number().int().nonnegative().optional(), readyPerformanceCount: z.number().int().nonnegative().optional(),
    issuePerformanceCount: z.number().int().nonnegative().optional(), skippedPerformanceCount: z.number().int().nonnegative().optional(),
    update: z.object({ hasIssues: z.boolean() }).optional(),
    steps: z.array(z.object({
      command: z.string().regex(/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/u),
      shotId: z.uuid().optional(), layerId: z.uuid().optional(), characterId: z.uuid().optional(), assetId: z.uuid().optional(),
      dialogueId: z.uuid().optional(), presetId: z.uuid().optional(), recipeId: z.uuid().optional(), boneId: z.uuid().optional(),
      animationId: z.uuid().optional(), partId: z.uuid().optional(), skinId: z.uuid().optional(), actionId: z.uuid().optional(),
      expressionId: z.uuid().nullable().optional(), expressionIds: z.array(z.uuid()).optional(),
      partIds: z.array(z.uuid()).optional(), eventIds: z.array(z.uuid()).optional(), eventId: z.uuid().optional(),
      poseId: z.uuid().optional(), deleted: z.boolean().optional(),
      occurrenceId: z.uuid().optional(), takeId: z.uuid().optional(), anchorLayerId: z.uuid().optional(),
      removedBoneIds: z.array(z.uuid()).optional(), createdAudioClipIds: z.array(z.uuid()).optional(),
      isolateFrame: z.boolean().optional(), preview: z.boolean().optional(), requestedKeyCount: z.number().int().nonnegative().optional(),
      frame: z.number().int().nonnegative().optional(), fromTimeMs: z.number().nonnegative().optional(),
      timeDomain: z.literal('shot-local').optional().catch(undefined),
      action: z.enum(['upsert', 'delete', 'copy', 'move', 'hold', 'easing', 'place-points', 'retime-position-range', 'retime-position-group',
        'compose-position', 'author-pop-shake', 'revise-second-shake', 'replace-authored', 'upsert-many', 'refine-amplitude', 'refine-character-amplitude']).optional().catch(undefined),
      kind: z.enum(['image', 'audio', 'animation']).optional().catch(undefined),
      usage: z.enum(['uncategorized', 'background', 'character', 'prop', 'effect', 'dialogue', 'bgm', 'sfx']).optional().catch(undefined),
      scope: z.enum(['definition', 'instance']).optional().catch(undefined),
      edit: z.enum(['rename', 'delete', 'expression.add', 'expression.rename', 'expression.source', 'expression.default',
        'expression.remove', 'mouth.source', 'mouth.poses', 'face.placement', 'body.source', 'body.placement', 'head.set',
        'head.intensity', 'default.transform', 'action.save', 'action.remove', 'talking', 'subtitle.preference',
        'part.add', 'part.source', 'part.remove', 'part.adjust', 'face.binding', 'head.binding', 'skin.create', 'skin.delete',
        'part.edit', 'replace', 'restore', 'adjustment', 'appearance', 'attachment-key']).optional().catch(undefined),
      startMs: z.number().nonnegative().optional(), endMs: z.number().nonnegative().optional(), timeMs: z.number().nonnegative().optional(),
    })).optional(),
  });

  function viewProductionStatus(operationId: string, job: ProductionReceipt, mode: ReceiptMode | undefined): DesktopAutomationResult {
    const standard = describeProduction(operationId, job);
    if (!standard.ok || !mode || mode === 'standard') return standard;
    const { data } = standard;
    const steps = job.steps ?? [];
    const readOriginal = { name: 'production.status', operationId, session: job.session, generation: job.generation, receiptMode: 'standard' };
    const evidenceSummary = () => ({
      unitCount: steps.length, succeededUnitCount: steps.filter(step => step.status === 'succeeded').length,
      recordedUnitDetails: steps.reduce((count, step) => count + (job.unitDetails?.get(step.id)?.length ?? 0), 0),
      verifiedMediaCount: [...job.unitDetails?.values() ?? []].flat().filter(row => row.kind === 'media-export' && row.verification === 'formal-media-probe').length,
    });
    const compact = () => {
      const original = job.result;
      const safeResult = original?.ok
        ? { ok: true, data: Object.fromEntries(Object.entries(resultFacts.shape).flatMap(([key, schema]) => {
          const parsed = schema.safeParse(original.data[key]);
          return parsed.success && parsed.data !== undefined ? [[key, parsed.data]] : [];
        })), detailsAtOriginalReceipt: true }
        : original ? { ok: false, code: original.code, outcomeUnknown: original.outcomeUnknown,
          messageWithheld: true, ...(original.partial && { partialKind: original.partial.kind }) } : undefined;
      const recovery = data.status === 'unknown' ? job.write : undefined;
      return {
        operationId, session: job.session, baseRevision: job.revision, status: data.status,
        ...(job.generation && { generation: job.generation }),
        ...(job.steps && { steps: steps.map(({ message, ...step }) => ({ ...step, ...(message !== undefined && { messageWithheld: true }) })) }),
        ...(safeResult && { result: safeResult }),
        ...(job.recovery && { durable: true, recoveryUnits: data.recoveryUnits, ...(job.recovery.portableClaim && { portableClaim: job.recovery.portableClaim }) }),
        ...(recovery && { recoveryTarget: {
          kind: recovery.kind, revision: recovery.revision, unitId: recovery.unit?.id,
          ...('jobId' in recovery ? { jobId: recovery.jobId } : { requestId: recovery.requestId }),
          nextStep: 'Use production.reconcile on this operation. Do not replay an unknown write.',
        } }),
        nextAction: readOriginal,
      };
    };
    return { ok: true, data: projectReceiptView(data, mode, {
      brief: compact, diagnosticData: compact, evidenceSummary,
      evidenceChecks: () => ({
        operationResult: job.result ? data.status : 'not-settled',
        unitDetails: job.unitDetails ? 'recorded' : 'not-recorded',
        recoveryTarget: data.status === 'unknown' ? job.write ? 'recorded' : 'unavailable' : 'not-needed',
        ownerQuality: 'not-recorded',
      }),
    }) };
  }

  function viewRestartStatus(data: Awaited<ReturnType<typeof inspectProductionRestart>>['data'],
    session: ProductionReceipt['session'], mode: ReceiptMode | undefined) {
    const evidenceSummary = () => ({
      unitCount: data.units.length, verifiedUnitCount: data.units.filter(unit => unit.state === 'verified').length,
      unknownUnitCount: data.units.filter(unit => unit.state === 'unknown').length,
      eligibleUnitCount: data.eligible.length,
    });
    const compact = () => ({
      ...data, units: data.units.map(unit => {
        if (!('output' in unit)) return unit;
        const { output, ...rest } = unit;
        return { ...rest, ...(output && { output: { kind: output.kind, jobId: output.jobId, pathWithheld: true } }) };
      }),
      nextAction: { name: 'production.status', session, operationId: data.operationId, receiptMode: 'standard' },
    });
    return projectReceiptView(data, mode, {
      brief: compact, diagnosticData: compact, evidenceSummary,
      evidenceChecks: () => ({ checkpoint: 'read', units: data.units.map(unit =>
        ({ id: unit.id, state: unit.state, ...('exportEvidence' in unit && unit.exportEvidence && { exportEvidence: unit.exportEvidence }) })),
        ownerQuality: 'not-recorded' }),
    });
  }

  function runProduction(target: BrowserWindow, operationId: string, command: ScriptApplyCommand | DirectBatchCommand, job: ProductionReceipt, onComplete: (result: DesktopAutomationResult) => void,
    productionSlotAliases?: DesktopAutomationRendererRequest['productionSlotAliases'], unit?: ProductionScriptUnit) {
    const requestId = unit && job.recovery?.units.find(row => row.id === unit.id)?.original?.requestId || randomUUID();
    const isBatch = command.name === 'batch';
    job.write = { kind: isBatch ? 'batch' : 'genesis', requestId, senderId: target.webContents.id, revision: command.expectedRevision ?? job.revision, ...(unit ? { unit: productionReceiptSpec(unit) } : {}) };
    const timeoutMs = isBatch ? DESKTOP_AUTOMATION_TIMEOUT_MS : PRODUCTION_SCRIPT_TIMEOUT_MS;
    const deadlineMs = Date.now() + timeoutMs;
    const timer = setTimeout(() => complete(requestId, {
      ok: false, code: 'TIMEOUT', outcomeUnknown: true,
      message: isBatch ? 'The batch may already be in the editor. Reconcile this operation before replanning.'
        : 'The script might already have been saved. Inspect its formal Project result before any new operation.',
    }), timeoutMs);
    pending.set(requestId, { timer, deadlineMs, senderId: target.webContents.id, onComplete });
    try {
      target.webContents.send(IPC_CHANNELS.DESKTOP_AUTOMATION_REQUEST, {
        requestId, sessionId, deadlineMs, appVersion: options.appVersion, command,
        ...(isBatch ? { directEditOperationId: operationId } : { productionOperationId: operationId }), ...(productionSlotAliases ? { productionSlotAliases } : {}),
      });
    } catch {
      complete(requestId, failure('UNAVAILABLE', 'The desktop editor window closed before dispatch.'));
    }
  }

  function orderedProductionUnits(units: readonly ProductionScriptUnit[]) {
    const declared = new Map(units.map(unit => [unit.id, unit]));
    if (declared.size !== units.length || units.some(unit => unit.dependsOn?.some(id => !declared.has(id)))) return null;
    for (const unit of units) {
      if ('audioFromUnit' in unit) {
        for (const [ordinal, unitId] of Object.entries(unit.audioFromUnit ?? {})) {
          const source = declared.get(unitId);
          if (!unit.dependsOn?.includes(unitId) || !source || !('importMedia' in source) ||
            Object.hasOwn(unit.audioByOrdinal?.[ordinal] ?? {}, 'audioAssetId')) return null;
        }
      }
      if ('script' in unit && (unit.slotReferences?.length || unit.slotAliases)) {
        const parsed = parseScriptSceneInput(unit.script);
        const addresses = [...Object.values(unit.slotAliases ?? {}), ...(unit.slotReferences ?? []).map(ref => ref.target)];
        if (addresses.some(address => {
          const block = parsed.blocks.find(item => item.index === address.blockIndex);
          return !block || block.templateName || !(address.kind === 'cast' ? block.cast : block.props)
            .some(item => item.index === address.index);
        })) return null;
        for (const ref of unit.slotReferences ?? []) {
          const source = declared.get(ref.unitId);
          if (!unit.dependsOn?.includes(ref.unitId) || !source || !('slotAliases' in source) ||
            !source.slotAliases || !Object.hasOwn(source.slotAliases, ref.alias) ||
            source.slotAliases[ref.alias]?.kind !== ref.target.kind) return null;
        }
      }
      if (!('observe' in unit)) continue;
      const producer = declared.get(unit.observe.unitId);
      if (!unit.dependsOn?.includes(unit.observe.unitId) || !producer || !('script' in producer) ||
          !producer.shotAliases || !Object.hasOwn(producer.shotAliases, unit.observe.shotAlias)) return null;
    }
    const ready = new Set<string>();
    const ordered: ProductionScriptUnit[] = [];
    while (ordered.length < units.length) {
      const unit = units.find(item => !ready.has(item.id) && (item.dependsOn ?? []).every(id => ready.has(id)));
      if (!unit) return null;
      ordered.push(unit);
      ready.add(unit.id);
    }
    return ordered;
  }

  // Keep formal IDs and decisions without retaining any source text, full
  // Project, drawings, or internal candidate schema in the task ledger.
  function unitDetails(data: Record<string, unknown>): ProductionUnitDetail[] {
    const output: ProductionUnitDetail[] = [];
    const pick = (kind: string, input: unknown, fields: readonly string[]) => {
      if (!input || typeof input !== 'object') return;
      const entries = input as Record<string, unknown>;
      const row: ProductionUnitDetail = { kind };
      for (const field of fields) {
        const value = entries[field];
        if (typeof value === 'string') row[field] = value.slice(0, 350);
        else if (typeof value === 'number' || typeof value === 'boolean' || value === null) row[field] = value;
        else if (Array.isArray(value)) {
          const values = value.flatMap(entry => typeof entry === 'string' ? [entry.slice(0, 160)] :
            entry && typeof entry === 'object' && typeof entry.message === 'string' ? [entry.message.slice(0, 160)] : []);
          if (values.length) row[field] = values.slice(0, 12);
        }
      }
      output.push(row);
    };
    const rows = (kind: string, items: unknown, fields: readonly string[]) => {
      if (Array.isArray(items)) items.forEach(item => pick(kind, item, fields));
    };
    if (data.revisionEvidence && typeof data.revisionEvidence === 'object') {
      const evidence = data.revisionEvidence as Record<string, unknown>;
      const target = typeof evidence.target === 'object' && evidence.target ? evidence.target as Record<string, unknown> : {};
      pick('director-revision', { ...evidence, ...target, targetKind: target.kind },
        ['shotId', 'goal', 'targetKind', 'layerId', 'dialogueId', 'timeMs', 'property', 'before', 'after', 'selected', 'verification', 'scope', 'fromMs', 'toMs', 'planningMs', 'commitMs']);
      rows('director-candidate', evidence.candidates, ['id', 'changed', 'after']);
    }
    rows('parse', data.parseIssues, ['code', 'message', 'blockIndex', 'lineNumber']);
    rows('shot', data.blocks, ['blockIndex', 'applicable', 'createdShotId', 'issues']);
    rows('dialogue', data.dialogues, ['draftRowId', 'ordinal', 'blockIndex', 'status', 'shotId', 'dialogueId', 'audioClipId', 'issueCode', 'issueMessage']);
    rows('performance', data.performances, ['directiveId', 'blockIndex', 'status', 'shotId', 'layerId', 'dialogueId', 'eventIds', 'issueCode', 'issueMessage']);
    if (data.update && typeof data.update === 'object' && 'rows' in data.update) {
      rows('update', data.update.rows, ['key', 'kindOfChange', 'status', 'shotId', 'targetId', 'details']);
    }
    return output;
  }

  const liveProjectScope = z.object({
    session: z.object({ sessionId: z.uuid(), projectId: z.uuid(), instanceId: z.number() }),
    project: z.object({ root: z.string().min(1) }), revision: z.number(), desktopAvailability: DesktopAutomationAvailabilityContextSchema,
  });
  function checkedProjectRoot(result: DesktopAutomationResult, requested: ProductionReceipt['session'], revision?: number):
    Extract<DesktopAutomationResult, { ok: false }> | { ok: true; root: string; dirty: boolean; revision: number } {
    if (!result.ok) return result;
    const state = liveProjectScope.safeParse(result.data);
    if (!state.success) return failure('NO_PROJECT', 'An active Project snapshot is required.');
    if (!sameProductionSession(state.data.session, requested)) return failure('STALE_SESSION', 'The active Project instance changed.');
    if (state.data.desktopAvailability.paused) return failure('PAUSED', 'Desktop automation is paused.');
    if (state.data.desktopAvailability.busy) return failure('UNAVAILABLE', 'The editor has an active gesture or transaction.');
    if (revision !== undefined && state.data.revision !== revision) {
      return failure('REVISION_CONFLICT', 'The Project revision changed; query the editor before retrying.');
    }
    return { ok: true, root: state.data.project.root, dirty: state.data.desktopAvailability.dirty, revision: state.data.revision };
  }

  // Desktop state establishes the real root; the observation service checks
  // the same revision against its synchronized Main snapshot before reading.
  function readObservationScope(target: BrowserWindow, requested: ProductionReceipt['session'], revision: number | undefined,
    run: (scope: Extract<DesktopAutomationResult, { ok: false }> | { ok: true; root: string; dirty: boolean; revision: number }) => void,
    captureProductionBaseline = false) {
    const requestId = randomUUID();
    const deadlineMs = Date.now() + DESKTOP_AUTOMATION_TIMEOUT_MS;
    const timer = setTimeout(() => complete(requestId, failure('TIMEOUT', 'Could not read the active Project scope.')), DESKTOP_AUTOMATION_TIMEOUT_MS);
    pending.set(requestId, { timer, deadlineMs, senderId: target.webContents.id,
      onComplete: result => run(checkedProjectRoot(result, requested, revision)) });
    try {
      target.webContents.send(IPC_CHANNELS.DESKTOP_AUTOMATION_REQUEST, { requestId, sessionId, deadlineMs,
        appVersion: options.appVersion, command: { name: 'query', target: { kind: 'project' } },
        ...(captureProductionBaseline ? { captureProductionBaseline: true } : {}) });
    } catch {
      complete(requestId, failure('UNAVAILABLE', 'The desktop editor window closed.'));
    }
  }

  function mayAdopt(command: AssetImportCommand | { inspectionSessionId: string; session: { projectId: string } }) {
    const { projectId } = command.session;
    if ('inspectionSessionId' in command) {
      const source = options.flaInspection?.sourceForSession(command.inspectionSessionId);
      return !source || libraryShelf.canOperate(source, 4, projectId);
    }
    if (!command.paths.every(file => libraryShelf.canOperate(file, 4, projectId))) return false;
    if (!command.imageSequence) return true;
    const directories = new Set(command.imageSequence.frames.map(frame => path.dirname(frame.relativePath)));
    return [...directories].every(directory => libraryShelf.canOperate(path.resolve(command.paths[0]!, directory), 4, projectId));
  }

  function importProductionMedia(target: BrowserWindow, command: AssetImportCommand |
    Extract<DesktopAutomationRendererRequest['command'], { name: 'fla.raster.import' }>, root: string, job: ProductionReceipt,
    onComplete: (result: DesktopAutomationResult) => void, unit: ProductionScriptUnit) {
    if (!mayAdopt(command)) {
      onComplete(failure('UNAVAILABLE', 'AGENT_ACCESS_REQUIRED_L4'));
      return;
    }
    const requestId = randomUUID();
    job.write = { kind: command.name, requestId, senderId: target.webContents.id, revision: command.expectedRevision,
      unit: productionReceiptSpec(unit), projectRoot: root,
      source: command.name === 'asset.import' ? command.paths[0] : command.sourceLabel };
    const deadlineMs = Date.now() + PRODUCTION_SCRIPT_TIMEOUT_MS;
    const timer = setTimeout(() => complete(requestId, pending.get(requestId)?.fileCommand
      ? failure('TIMEOUT', 'The media import did not start.')
      : { ok: false, code: 'TIMEOUT', outcomeUnknown: true, message: 'The media import may already have saved. Verify the actual Project before retrying.' }),
    PRODUCTION_SCRIPT_TIMEOUT_MS);
    job.activeImportRequestId = requestId;
    pending.set(requestId, { timer, deadlineMs, senderId: target.webContents.id,
      ...(command.name === 'asset.import' ? { detachedImportRoot: root, fileCommand: command } : {}), onComplete(result) {
        if (job.activeImportRequestId === requestId) job.activeImportRequestId = undefined;
        onComplete(result);
      } });
    try {
      target.webContents.send(IPC_CHANNELS.DESKTOP_AUTOMATION_REQUEST, {
        requestId, sessionId, deadlineMs, appVersion: options.appVersion, command, productionMediaImport: true,
      });
    } catch {
      complete(requestId, failure('UNAVAILABLE', 'The desktop editor window closed before media dispatch.'));
    }
  }

  function recordProductionUnit(job: ProductionReceipt, unit: UnitReceiptSpec, step: ProductionStepReceipt,
    result: Extract<DesktopAutomationResult, { ok: true }>, revision: number): void {
    const details = job.unitDetails ??= new Map();
    delete step.code;
    delete step.message;
    step.revision = revision;
    const rows = unitDetails(result.data);
    const copy = z.object({ projectId: z.uuid(), projectRoot: z.string(), assetCount: z.number() }).safeParse(result.data.copy);
    if (copy.success) {
      rows.push({ kind: 'project-copy', ...copy.data });
      job.copyReceiptObservedMs ??= Math.round(performance.now() - job.submittedAt);
    }
    const output = ProductionMediaDelivery.safeParse(result.data.output);
    if (output.success) {
      rows.push({ kind: 'media-export', ...output.data });
      if (output.data.verification === 'formal-media-probe' && output.data.audioPresent === true) {
        job.audioReceiptObservedMs ??= Math.round(performance.now() - job.submittedAt);
      }
    }

    if (rows.length) {
      details.set(unit.id, rows);
      step.detailCount = rows.length;
    }
    step.status = isPartialProduction(result) ? 'partial' : 'succeeded';
    if (unit.flaMediaIds) {
      const items = z.array(z.object({ mediaId: z.string(), sourceName: z.string(), status: z.string(),
        assetId: z.uuid(), message: z.string().optional() })).safeParse(result.data.results);
      const selected = new Set(unit.flaMediaIds);
      for (const item of items.success ? items.data : []) {
        if (selected.delete(item.mediaId)) rows.push({ ...item, kind: 'fla-raster' });
      }
      if (selected.size || result.data.editorSynced !== true) step.status = 'partial';
      for (const mediaId of selected) rows.push({ kind: 'fla-raster', mediaId, status: 'unavailable',
        message: 'The selected bitmap was not confirmed in this Project.' });
      if (rows.length) { details.set(unit.id, rows); step.detailCount = rows.length; }
    }
    if (unit.importMedia) {
      const items = z.array(z.object({ status: z.string(), assetId: z.uuid().nullable(), assetKind: z.enum(['image', 'audio', 'video']).nullable().optional(),
        sourceName: z.string(), message: z.string().nullable().optional() })).safeParse(result.data.results);
      const item = items.success && items.data.length === 1 ? items.data[0] : undefined;
      if (item?.assetId && item.assetKind && (item.status === 'imported' || item.status === 'duplicate')) {
        step.importedMedia = { assetId: item.assetId, kind: item.assetKind };
        rows.push({ kind: 'imported-media', sourceName: item.sourceName, assetKind: item.assetKind,
          assetId: item.assetId, status: item.status });
      } else {
        step.status = 'failed';
        step.code = 'COMMAND_FAILED';
        step.message = item?.message || 'No registered media asset was returned by the import.';
        if (item) rows.push({ kind: 'imported-media', sourceName: item.sourceName, status: item.status, message: step.message });
      }
      if (rows.length) { details.set(unit.id, rows); step.detailCount = rows.length; }
    }
    if (Array.isArray(result.data.createdShotIds)) step.shotIds = result.data.createdShotIds
      .filter((id): id is string => typeof id === 'string');
    if ('shotAliases' in unit && unit.shotAliases) {
      const resolved = Object.entries(unit.shotAliases).flatMap(([alias, blockIndex]) => {
        const shotId = rows.find(row => row.kind === 'shot' && row.blockIndex === blockIndex)?.createdShotId;
        if (typeof shotId === 'string' && step.shotIds?.includes(shotId)) return [[alias, shotId] as const];
        rows.push({ kind: 'shot-alias', alias, blockIndex, status: 'unavailable', message: 'No formal Shot was saved for this block.' });
        return [];
      });
      step.shotAliases = Object.fromEntries(resolved);
      if (resolved.length !== Object.keys(unit.shotAliases).length) {
        step.status = 'partial';
        details.set(unit.id, rows);
        step.detailCount = rows.length;
      }
    }
    if ('slotAliases' in unit && unit.slotAliases) {
      const values = z.record(z.string(), ProductionSavedSlotSchema).safeParse(result.data.slotAliases);
      const resolved = Object.entries(unit.slotAliases).flatMap(([alias, address]) => {
        const slot = values.success && Object.hasOwn(values.data, alias) ? values.data[alias] : undefined;
        if (slot && step.shotIds?.includes(slot.shotId) &&
          (slot.binding.kind === 'cast') === (address.kind === 'cast')) return [[alias, slot] as const];
        rows.push({ kind: 'object-alias', alias, blockIndex: address.blockIndex, status: 'unavailable',
          message: 'The named slot was not committed with a compatible source.' });
        return [];
      });
      step.slotAliases = Object.fromEntries(resolved);
      if (resolved.length !== Object.keys(unit.slotAliases).length) {
        step.status = 'partial';
        details.set(unit.id, rows);
        step.detailCount = rows.length;
      }
    }
  }

  function readFormalOutput(proof: Extract<ProductionWriteReceipt, { jobId: string }>, job: ProductionReceipt,
    result: DesktopAutomationResult): DesktopAutomationResult | undefined {
    if (!result.ok || result.data.jobId !== proof.jobId || result.data.projectId !== job.session.projectId ||
      result.data.instanceId !== job.session.instanceId || result.data.revision !== proof.revision) return undefined;
    const data = result.data;
    if (data.status === 'failed' || data.status === 'cancelled') {
      if (data.incomplete || data.recoveryPath || data.cleanupError) return undefined;
      const issues = z.array(z.object({ code: z.string(), problem: z.string(), nextStep: z.string().optional() })).safeParse(data.issues);
      if (issues.success && issues.data.length && proof.unit) {
        const rows = issues.data.map(issue => ({ kind: 'export-issue', ...issue }));
        job.unitDetails?.set(proof.unit.id, rows);
        const step = job.steps?.find(item => item.id === proof.unit?.id);
        if (step) step.detailCount = rows.length;
      }
      const reason = issues.success ? issues.data[0] : undefined;
      return failure('COMMAND_FAILED', reason ? `${reason.code}: ${reason.problem}`
        : typeof data.error === 'string' ? data.error : 'The original formal job did not complete.');
    }
    if (data.status !== 'completed') return undefined;
    if (proof.kind === 'copy') {
      const copy = z.object({ projectId: z.uuid(), projectRoot: z.string().min(1), assetCount: z.number().int().nonnegative() }).safeParse(data.copy);
      if (copy.success && copy.data.projectId !== job.session.projectId &&
        sameDeliveryDestination(copy.data.projectRoot, proof.destination)) {
        return { ok: true, data: { revision: proof.revision, copy: copy.data } };
      }
    } else if (typeof data.outputPath === 'string' && data.outputPath && sameDeliveryDestination(data.outputPath, proof.destination) &&
      typeof data.nativeJobId === 'string' && data.nativeJobId) {
      const probe = NativeDeliveryProbe.safeParse(data.media);
      const scope = z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('project') }),
        z.object({ kind: z.literal('shot'), shotId: z.uuid() }),
        z.object({ kind: z.literal('range'), startMs: z.number().nonnegative(), endMs: z.number().positive() }),
      ]).safeParse(data.scope);
      const settings = z.object({ audio: z.boolean() }).safeParse(data.renderSettings);
      const plannedDuration = z.number().nonnegative().safeParse(data.plannedDurationMs);
      const artifact = ProductionMediaDelivery.safeParse({
        outputPath: data.outputPath, nativeJobId: data.nativeJobId, format: proof.format,
        verification: probe.success ? 'formal-media-probe' : 'formal-job-only',
        ...(typeof data.snapshotId === 'string' ? { snapshotId: data.snapshotId } : {}),
        ...(scope.success ? { scopeKind: scope.data.kind,
          ...(scope.data.kind === 'shot' ? { shotId: scope.data.shotId } : {}),
          ...(scope.data.kind === 'range' ? { rangeStartMs: scope.data.startMs, rangeEndMs: scope.data.endMs } : {}),
        } : {}),
        ...(settings.success ? { audioRequested: settings.data.audio } : {}),
        ...(plannedDuration.success ? { plannedDurationMs: plannedDuration.data } : {}),
        ...(probe.success ? { durationSeconds: probe.data.durationSeconds, audioPresent: probe.data.hasAudio,
          ...(probe.data.audioCodecName ? { audioCodec: probe.data.audioCodecName } : {}),
          width: probe.data.width, height: probe.data.height, frameCount: probe.data.frameCount,
        } : {}),
      });
      if (artifact.success) return { ok: true, data: { revision: proof.revision, output: artifact.data } };
    }
    return undefined;
  }

  function attachDirectorSummary(step: ProductionStepReceipt, shotId: string, result: Extract<DesktopAutomationResult, { ok: true }>) {
    step.directorRevision = { shotId, changed: result.data.changed === true,
      reviewStatus: result.data.directorReviewStatus === 'recorded' ? 'recorded'
        : result.data.changed ? 'unavailable' : 'not-needed' };
    if (typeof result.data.directorReviewId === 'string') step.directorReviewId = result.data.directorReviewId;
  }

  function settleDirectorWrite(job: ProductionReceipt, proof: DirectorWriteProof, result: DesktopAutomationResult) {
    if (!result.ok) return Promise.resolve(result);
    if (proof.settlement) return proof.settlement;
    const { directorReceipt, ...data } = result.data;
    const evidence = z.object({ shotId: z.uuid() }).safeParse(data.revisionEvidence);
    const revision = proof.revision + (data.changed === true ? 1 : 0);
    if (!evidence.success || evidence.data.shotId !== proof.unit.directorShotId ||
        typeof data.changed !== 'boolean' || data.revision !== revision) {
      return Promise.resolve({ ok: false as const, code: 'COMMAND_FAILED' as const, outcomeUnknown: true,
        message: 'The revision receipt did not match the original unit, Shot or revision. Do not replay it.' });
    }
    if (data.changed === false) return Promise.resolve({ ok: true as const, data });
    const receipt = DirectorReceiptSchema.safeParse({ ...(directorReceipt as object),
      // The original durable dispatch already owns this ID. It can recover
      // the native review without a second ledger if its final stamp is lost.
      ...(job.recovery ? { id: proof.requestId } : {}), capture: {
        sessionId: job.session.sessionId, instanceId: job.session.instanceId, beforeRevision: proof.revision, afterRevision: revision,
      } });
    if (!receipt.success || receipt.data.shotIds.length !== 1 || receipt.data.shotIds[0] !== proof.unit.directorShotId) {
      return Promise.resolve({ ok: true as const, data: { ...data, directorReviewStatus: 'unavailable' } });
    }
    proof.settlement = directorReviews.save(job.session.projectId, proof.projectRoot, receipt.data).then(
      () => ({ ok: true, data: { ...data, directorReviewStatus: 'recorded', directorReviewId: receipt.data.id } }),
      () => ({ ok: true, data: { ...data, directorReviewStatus: 'unavailable' } }));
    return proof.settlement;
  }

  async function settleRecoveryUnit(job: ProductionReceipt, unit: ProductionScriptUnit, step: ProductionStepReceipt,
    result: DesktopAutomationResult, beforeRevision: number) {
    const journal = job.recovery;
    if (!journal) return;
    const row = journal.units.find(item => item.id === unit.id)!;
    row.step = { ...step };
    if (!result.ok || step.status === 'failed') {
      row.state = !result.ok && result.outcomeUnknown ? 'unknown' : 'failed';
    } else {
      const shots = step.shotIds;
      const copy = z.object({ projectRoot: z.string(), projectId: z.uuid() }).safeParse(result.data.copy);
      const output = ProductionMediaDelivery.safeParse(result.data.output);
      let proof: ProductionRecoveryProof | undefined;
      if ('saveCopy' in unit && copy.success && step.copyJobId) {
        try { proof = await productionCopyProof(copy.data.projectRoot, copy.data.projectId, step.copyJobId); }
        catch { /* No exact saved copy evidence. Never replay the unit. */ }
      } else if ('exportMedia' in unit && output.success && step.exportJobId) {
        // The native job has already stored its original verified result
        // below, before this enclosing unit settlement.
        const original = row.proof;
        if (original?.kind === 'export' && original.jobId === step.exportJobId && original.file === output.data.outputPath)
          proof = original;
      } else if ('revise' in unit || 'script' in unit) {
        if (result.data.changed === false) proof = 'revise' in unit
          ? productionDirectorNoChangeProof(result.data.revisionEvidence, unit.revise) : { kind: 'no-change' };
        else if ('revise' in unit && step.directorReviewId && step.revision !== undefined) proof = {
          kind: 'director', reviewId: step.directorReviewId, sessionId: job.session.sessionId, instanceId: job.session.instanceId,
          beforeRevision, afterRevision: step.revision,
        };
        else if ('script' in unit && shots?.length) proof = { kind: 'shots', ids: shots };
      }
      row.state = proof ? 'settled' : 'unknown';
      row.proof = proof;
    }
    await recoveryStore.write(journal);
  }

  async function readRestartEvidence(journal: ProductionRecoveryJournal, activeRoot: string, projectId: string) {
    if (await productionRoot(activeRoot) !== journal.root || projectId !== journal.projectId) return null;
    const project = await savedProductionProject(activeRoot, projectId);
    return inspectProductionRestart(journal, project, reviewId => directorReviews.get(projectId, activeRoot, reviewId));
  }

  function runProductionUnits(target: BrowserWindow, operationId: string, units: readonly ProductionScriptUnit[],
    job: ProductionReceipt) {
    const steps: ProductionStepReceipt[] = [];
    job.steps = steps;
    const details = job.unitDetails = new Map();
    let revision = job.revision;
    // Only the read-only observation suffix can advance to another revision.
    // Never promote a later editor snapshot to a write/export authorization.
    let observationBase: { root: string; project: Project } | undefined;
    const summarize = () => ({ revision, hasIssues: steps.some(step => step.status !== 'succeeded') });
    const checkpointUnavailable = () => {
      job.result = { ok: false, code: 'UNAVAILABLE', outcomeUnknown: true,
        message: 'The original production checkpoint could not be saved. Check this operation before continuing.' };
      productions.changed();
    };
    function finish(result: DesktopAutomationResult) {
      if (!job.recovery) { job.result = result; productions.changed(); return; }
      job.recovery.status = job.cancelRequested ? 'cancelled' : 'stopped';
      void recoveryStore.write(job.recovery).then(() => { job.result = result; productions.changed(); }, checkpointUnavailable);
    }
    function stop(index: number, result?: Extract<DesktopAutomationResult, { ok: false }>) {
      const status = job.cancelRequested ? 'cancelled' : 'blocked';
      for (const unit of units.slice(index)) steps.push({ id: unit.id, status,
        ...(result ? { code: result.code, message: result.outcomeUnknown
          ? 'Earlier unit has an unknown write outcome. Verify its saved Project before continuing.'
          : result.message } : {}) });
      if (status === 'cancelled') job.cancelled = true;
      finish(result ?? { ok: true, data: summarize() });
    }
    function advance(from: number): void {
      if (job.cancelRequested) { stop(from); return; }
      for (let index = from; index < units.length; index++) {
        const unit = units[index]!;
        const recovered = job.recoveredSteps?.get(unit.id);
        if (recovered) { steps.push(recovered); continue; }
        if (job.resumeEligible && !job.resumeEligible.has(unit.id)) {
          steps.push({ id: unit.id, status: 'blocked' });
          continue;
        }
        const { observedShot, requiredSlots, requiredAudio, missingAudio, missingSlot, dependency } =
          productionUnitInputs(unit, id => steps.find(item => item.id === id));
        if (missingAudio) {
          steps.push({ id: unit.id, status: 'blocked', dependency: missingAudio.id,
            message: `对白 ${missingAudio.ordinal} 需要已正式导入的录音，未找到相符的音频。` });
          continue;
        }
        if (missingSlot) {
          steps.push({ id: unit.id, status: 'blocked', dependency: missingSlot.ref.unitId,
            message: `正式产物未提供别名 ${missingSlot.ref.alias}；没有按名称推测替代对象。` });
          continue;
        }
        if (dependency) {
          steps.push({ id: unit.id, status: 'blocked', dependency });
          continue;
        }
        const row = job.recovery?.units.find(item => item.id === unit.id);
        if (row?.state === 'pending' && job.recovery) {
          row.state = 'in-flight';
          row.original = 'script' in unit || 'revise' in unit ? { requestId: randomUUID() } : { jobId: randomUUID() };
          if ('revise' in unit) row.directorDispatch = {
            sessionId: job.session.sessionId, instanceId: job.session.instanceId, beforeRevision: revision,
          };
          // Persist the original identity before any call that can write. If
          // no trusted result arrives, this row can never be resent on restart.
          void recoveryStore.write(job.recovery).then(() => {
            if (job.cancelRequested) { row.state = 'cancelled'; stop(index); return; }
            if (status !== null) advance(index);
          }, checkpointUnavailable);
          return;
        }
        const step: ProductionStepReceipt = { id: unit.id, status: 'running' };
        steps.push(step);
        productions.changed();
        job.write = undefined;
        const beforeUnitRevision = revision;
        const onOutcome = (result: DesktopAutomationResult) => {
          if (result.ok) {
            const actual = result.data.revision;
            const syncRequired = 'importMedia' in unit || 'importFlaRaster' in unit;
            if (typeof actual !== 'number' || !Number.isSafeInteger(actual) || actual < revision ||
                (syncRequired && result.data.editorSynced !== true)) {
              step.status = 'unknown';
              stop(index + 1, { ok: false, code: 'COMMAND_FAILED', outcomeUnknown: true,
                message: 'The unit did not return a usable Project revision. Check the editor before retrying.' });
              return;
            }
            revision = actual;
            recordProductionUnit(job, productionReceiptSpec(unit), step, result, revision);
            if ('revise' in unit) attachDirectorSummary(step, unit.revise.shotId, result);
          } else {
            step.status = result.outcomeUnknown ? 'unknown' : 'failed';
            step.code = result.code;
            step.message = result.message;
            // A stale/paused editor or uncertain save is global to this
            // job. Do not issue further writes until its owner checks state.
          }
          const proceed = () => {
            if (!result.ok && (result.outcomeUnknown || result.code !== 'COMMAND_FAILED' && result.code !== 'BUDGET_EXHAUSTED')) {
              stop(index + 1, result);
              return;
            }
            if (status !== null) advance(index + 1);
          };
          if (job.recovery) void settleRecoveryUnit(job, unit, step, result, beforeUnitRevision).then(proceed, checkpointUnavailable);
          else proceed();
        };
        if ('script' in unit) {
          const scene: NonNullable<ScriptApplyCommand['scene']> = {};
          for (const { ref, slot } of requiredSlots) {
            if (!slot) continue;
            const block = scene[String(ref.target.blockIndex)] ??= {};
            if (slot.binding.kind === 'cast') {
              (block.cast ??= {})[String(ref.target.index)] = { characterId: slot.binding.characterId,
                ...(slot.binding.expressionId ? { expressionId: slot.binding.expressionId } : {}) };
            } else {
              (block.props ??= {})[String(ref.target.index)] = slot.binding;
            }
          }
          const audioByOrdinal = requiredAudio.length ? { ...unit.audioByOrdinal } : unit.audioByOrdinal;
          for (const { ordinal, media } of requiredAudio) {
            if (audioByOrdinal && media) audioByOrdinal[ordinal] = { ...audioByOrdinal[ordinal], audioAssetId: media.assetId };
          }
          const command: ScriptApplyCommand = { name: 'script.apply', session: job.session,
            expectedRevision: revision, script: unit.script, allowPartialConfirm: unit.allowPartialConfirm,
            audioByOrdinal, ...(requiredSlots.length ? { scene } : {}) };
          runProduction(target, operationId, command, job, onOutcome, unit.slotAliases, unit);
        } else if ('revise' in unit) {
          const beforeRevision = revision;
          readObservationScope(target, job.session, beforeRevision, scope => {
            if (job.cancelRequested) { step.status = 'cancelled'; stop(index + 1); return; }
            if (!scope.ok) { onOutcome(scope); return; }
            const requestId = row?.original?.requestId ?? randomUUID();
            const deadlineMs = Date.now() + DESKTOP_AUTOMATION_TIMEOUT_MS;
            const timer = setTimeout(() => complete(requestId, { ok: false, code: 'TIMEOUT', outcomeUnknown: true,
              message: 'No revision receipt arrived. Check the original Project and do not replay this unit.' }), DESKTOP_AUTOMATION_TIMEOUT_MS);
            const proof: DirectorWriteProof = { kind: 'director-revision', requestId, senderId: target.webContents.id,
              projectRoot: scope.root, revision: beforeRevision, unit: { id: unit.id, directorShotId: unit.revise.shotId } };
            job.write = proof;
            pending.set(requestId, { timer, deadlineMs, senderId: target.webContents.id,
              onComplete: result => { void settleDirectorWrite(job, proof, result).then(onOutcome); } });
            try {
              target.webContents.send(IPC_CHANNELS.DESKTOP_AUTOMATION_REQUEST, { requestId, sessionId, deadlineMs,
                appVersion: options.appVersion, productionOperationId: operationId,
                command: { name: 'director.unit.apply', session: job.session, expectedRevision: beforeRevision, revision: unit.revise } });
            } catch { complete(requestId, failure('UNAVAILABLE', 'The editor window closed before revision dispatch.')); }
          });
        } else if ('importFlaRaster' in unit) {
          readObservationScope(target, job.session, revision, scope => {
            if (job.cancelRequested) {
              step.status = 'cancelled'; stop(index + 1); return;
            }
            if (!scope.ok) { onOutcome(scope); return; }
            importProductionMedia(target, { name: 'fla.raster.import', session: job.session, expectedRevision: revision,
              ...unit.importFlaRaster }, scope.root, job, result => {
              // An expired catalog selection fails this unit, not independent work.
              onOutcome(!result.ok && result.code === 'NOT_FOUND' ? { ...result, code: 'COMMAND_FAILED' } : result);
            }, unit);
          });
        } else if ('importMedia' in unit) {
          if (!options.importAssets) {
            onOutcome(failure('COMMAND_FAILED', 'Formal asset import is unavailable.'));
            return;
          }
          readObservationScope(target, job.session, revision, scope => {
            if (job.cancelRequested) {
              step.status = 'cancelled'; stop(index + 1); return;
            }
            if (!scope.ok) { onOutcome(scope); return; }
            importProductionMedia(target, { name: 'asset.import', session: job.session, expectedRevision: revision,
              paths: [unit.importMedia.path] }, scope.root, job, onOutcome, unit);
          });
        } else if ('exportMedia' in unit) {
          const jobs = options.exportJobs;
          if (!jobs) {
            onOutcome(failure('COMMAND_FAILED', 'Formal export is unavailable.'));
            return;
          }
          const jobId = row?.original?.jobId ?? randomUUID();
          const matches = (data: Record<string, unknown>) => data.jobId === jobId &&
            data.projectId === job.session.projectId && data.instanceId === job.session.instanceId && data.revision === revision;
          const unknown = () => {
            onOutcome({ ok: false, code: 'COMMAND_FAILED', outcomeUnknown: true,
              message: 'The formal output could not be verified. Check this export job before retrying.' });
          };
          const release = () => { if (job.activeExport?.jobId === jobId) job.activeExport = undefined; };
          const reportFailure = (result: DesktopAutomationResult) => {
            if (!result.ok || !matches(result.data)) {
              onOutcome(failure('COMMAND_FAILED', 'The formal prepared snapshot is no longer available.')); return;
            }
            const issues = z.array(z.object({ code: z.string(), problem: z.string(), nextStep: z.string().optional() }))
              .safeParse(result.data.issues);
            if (issues.success) {
              const rows = issues.data.map(issue => ({ kind: 'export-issue', ...issue }));
              details.set(unit.id, rows);
              step.detailCount = rows.length;
            }
            const first = issues.success ? issues.data[0] : undefined;
            onOutcome(failure('COMMAND_FAILED', first ? `${first.code}: ${first.problem}`
              : typeof result.data.error === 'string' ? result.data.error : 'Formal export did not complete.'));
          };
          readObservationScope(target, job.session, revision, scope => {
            if (job.cancelRequested) {
              step.status = 'cancelled'; stop(index + 1); return;
            }
            if (!scope.ok) { onOutcome(scope); return; }
            const requested = jobs.request({ name: 'export.prepare', session: job.session, expectedRevision: revision,
              jobId, ...unit.exportMedia }, scope.root, Boolean(job.recovery));
            if (!requested.ok) {
              onOutcome(requested.code === 'STALE_SESSION' || requested.code === 'REVISION_CONFLICT'
                ? requested : failure('COMMAND_FAILED', requested.message));
              return;
            }
            step.exportJobId = jobId;
            job.activeExport = { jobId, operationId, generation: job.generation };
            const preparation = jobs.whenPrepared(jobId);
            if (!preparation) {
              jobs.inspect({ name: 'job.cancel', jobId });
              release(); onOutcome(failure('COMMAND_FAILED', 'No formal preparation job is available.')); return;
            }
            void preparation.then(() => {
              if (job.cancelRequested) { release(); step.status = 'cancelled'; stop(index + 1); return; }
              const prepared = jobs.inspect({ name: 'job.status', jobId });
              if (!prepared.ok || !matches(prepared.data) || prepared.data.status !== 'pending' || !prepared.data.snapshotAvailable) {
                release(); reportFailure(prepared); return;
              }
              readObservationScope(target, job.session, revision, confirmed => {
                if (job.cancelRequested || !confirmed.ok) {
                  jobs.inspect({ name: 'job.cancel', jobId });
                  release();
                  if (job.cancelRequested) { step.status = 'cancelled'; stop(index + 1); }
                  else if (!confirmed.ok) onOutcome(confirmed);
                  return;
                }
                // Only the original formal job can prove delivery of this output.
                const proof = job.write = { kind: 'export', unit: productionReceiptSpec(unit), jobId, revision,
                  destination: unit.exportMedia.outputPath, format: unit.exportMedia.target.format } as const;
                const runExport = async () => {
                  const journal = job.recovery;
                  if (journal && row) {
                    const source = jobs.productionExportSource?.(jobId);
                    if (source?.projectId === job.session.projectId && source.instanceId === job.session.instanceId && source.revision === revision) {
                      row.exportDispatch = { sessionId: job.session.sessionId, instanceId: job.session.instanceId,
                        revision, sourceDigest: source.sourceDigest };
                    }
                    await recoveryStore.write(journal);
                    if (job.cancelRequested) {
                      jobs.inspect({ name: 'job.cancel', jobId });
                      release(); step.status = 'cancelled'; stop(index + 1); return;
                    }
                    const current = await new Promise<Parameters<Parameters<typeof readObservationScope>[3]>[0]>(resolve =>
                      readObservationScope(target, job.session, revision, resolve));
                    if (!current.ok || !sameDeliveryDestination(current.root, confirmed.root) || job.cancelRequested) {
                      jobs.inspect({ name: 'job.cancel', jobId });
                      release();
                      if (job.cancelRequested) { step.status = 'cancelled'; stop(index + 1); }
                      else onOutcome(!current.ok ? current : failure('REVISION_CONFLICT', 'The original Project changed before export.'));
                      return;
                    }
                  }
                  const start = jobs.request({ name: 'export.start', session: job.session, jobId }, confirmed.root);
                  if (!start.ok) {
                    jobs.inspect({ name: 'job.cancel', jobId });
                    release(); onOutcome(failure('COMMAND_FAILED', start.message)); return;
                  }
                  void jobs.whenExportSettled(jobId).then(async () => {
                    release();
                    const result = jobs.inspect({ name: 'job.status', jobId });
                    if (result.ok && matches(result.data) && result.data.status === 'cancelled' && job.cancelRequested &&
                        !result.data.incomplete && !result.data.recoveryPath && !result.data.cleanupError) {
                      step.status = 'cancelled'; stop(index + 1); return;
                    }
                    const settled = readFormalOutput(proof, job, result);
                    if (settled?.ok && journal && row?.exportDispatch) {
                      const output = ProductionMediaDelivery.safeParse(settled.data.output);
                      if (output.success && output.data.verification === 'formal-media-probe') {
                        try {
                          const identity = jobs.productionExportIdentity?.(jobId);
                          const current = await productionOutputIdentity(output.data.outputPath);
                          if (!identity || Object.entries(identity).some(([key, value]) => current[key as keyof typeof current] !== value))
                            throw Error('Native export publication identity unavailable or changed.');
                          row.proof = { kind: 'export', jobId, file: output.data.outputPath, identity,
                            sourceDigest: row.exportDispatch.sourceDigest, nativeJobId: output.data.nativeJobId };
                          // Keep the row in-flight until the enclosing unit
                          // settles. Losing its receipt cannot lose this proof.
                          await recoveryStore.write(journal);
                        } catch {
                          row.proof = undefined;
                        }
                      }
                    }
                    if (settled) onOutcome(settled);
                    else unknown();
                  }, () => { release(); unknown(); });
                };
                void runExport().catch(() => {
                  jobs.inspect({ name: 'job.cancel', jobId });
                  release(); unknown();
                });
              });
            }, () => { release(); onOutcome(failure('COMMAND_FAILED', 'Formal export preparation failed.')); });
          });
        } else if ('saveCopy' in unit) {
          const jobs = options.exportJobs;
          if (!jobs) {
            onOutcome(failure('COMMAND_FAILED', 'Native Project copy is unavailable.'));
            return;
          }
          const jobId = row?.original?.jobId ?? randomUUID();
          readObservationScope(target, job.session, revision, scope => {
            if (job.cancelRequested) {
              step.status = 'cancelled'; stop(index + 1); return;
            }
            if (!scope.ok) { onOutcome(scope); return; }
            const requested = jobs.request({ name: 'project.save-as', session: job.session, expectedRevision: revision,
              jobId, ...unit.saveCopy }, scope.root);
            if (!requested.ok) {
              onOutcome(requested.code === 'STALE_SESSION' || requested.code === 'REVISION_CONFLICT'
                ? requested : failure('COMMAND_FAILED', requested.message));
              return;
            }
            step.copyJobId = jobId;
            const proof = job.write = { kind: 'copy', unit: productionReceiptSpec(unit), jobId, revision,
              destination: path.join(unit.saveCopy.parentDirectory, unit.saveCopy.projectName + PROJECT_ROOT_EXTENSION) } as const;
            const settlement = jobs.whenCopySettled(jobId);
            const unknown = () => onOutcome({ ok: false, code: 'COMMAND_FAILED', outcomeUnknown: true,
              message: 'The native copy could not be verified. Check the exact delivery directory and job before retrying.' });
            if (!settlement) { unknown(); return; }
            void settlement.then(() => {
              const settled = readFormalOutput(proof, job, jobs.inspect({ name: 'job.status', jobId }));
              if (settled) onOutcome(settled);
              else unknown();
            }, unknown);
          });
        } else if (!observedShot || !options.frameObservation) {
          onOutcome(failure('COMMAND_FAILED', !observedShot
            ? 'The named Shot was not formally committed.' : 'Formal frame observation is unavailable.'));
          return;
        } else {
          const jobs = options.frameObservation;
          const jobId = randomUUID();
          const independentReads = !job.recovery && units.slice(index).every(row => 'observe' in row &&
            !row.dependsOn?.some(id => id !== row.observe.unitId));
          readObservationScope(target, job.session, observationBase ? undefined : revision, scope => {
            if (job.cancelRequested) {
              step.status = 'cancelled'; stop(index + 1); return;
            }
            if (!scope.ok) { onOutcome(scope); return; }
            if (independentReads) {
              const live = options.readLiveProjectSnapshot?.(scope.root);
              const project = live?.openInstanceId === job.session.instanceId &&
                live.project.id === job.session.projectId && live.revision === scope.revision ? live.project : undefined;
              if (!observationBase && project) observationBase = { root: scope.root, project };
              if (observationBase && (!project || scope.root !== observationBase.root || scope.revision < revision)) {
                onOutcome(failure('REVISION_CONFLICT', '无法验证当前观测版本。'));
                return;
              }
              if (observationBase && project && project !== observationBase.project) {
                // Exact shot, all shared catalogs/rights, and sequence layout.
                // Ignore only unrelated shot bodies and the project timestamp.
                const inputs = (value: Project) => ({ ...value, updatedAt: undefined,
                  shots: value.shots.map(shot => shot.id === observedShot ? shot : [shot.id, shot.durationMs]) });
                if (!sameSerializedValue(inputs(observationBase.project), inputs(project))) {
                  step.status = 'blocked';
                  step.code = 'REVISION_CONFLICT';
                  step.message = '该观测的镜头或共享依赖已更改，请重新核对。';
                  advance(index + 1);
                  return;
                }
              }
              if (observationBase) revision = scope.revision;
            }
            const requested = jobs.request({ name: 'observe.frames', session: job.session, expectedRevision: revision,
              shotId: observedShot, jobId, samples: unit.observe.frameIndexes
                ? { kind: 'frames', frameIndexes: unit.observe.frameIndexes } : { kind: 'milestones' } }, scope.root);
            if (!requested.ok) {
              onOutcome(requested.code === 'STALE_SESSION' || requested.code === 'REVISION_CONFLICT'
                ? requested : failure('COMMAND_FAILED', requested.message));
              return;
            }
            step.observationJobId = jobId;
            step.shotIds = [observedShot];
            void Promise.resolve(jobs.whenSettled(jobId)).then(() => {
              const result = jobs.inspect({ name: 'job.status', jobId });
              if (result.ok && result.data.status === 'completed' && result.data.jobId === jobId &&
                  result.data.revision === revision && result.data.projectId === job.session.projectId &&
                  result.data.instanceId === job.session.instanceId && result.data.shotId === observedShot) {
                onOutcome({ ok: true, data: { revision } });
              } else {
                onOutcome(failure('COMMAND_FAILED', result.ok && typeof result.data.error === 'string'
                  ? result.data.error : 'No completed formal observation for this Shot and revision.'));
              }
            }, () => onOutcome(failure('COMMAND_FAILED', 'Formal observation failed.')));
          }, independentReads && !!options.readLiveProjectSnapshot);
        }
        return;
      }
      finish(steps.some(step => step.status === 'succeeded' || step.status === 'partial')
        ? { ok: true, data: summarize() }
        : failure('COMMAND_FAILED', 'No production unit succeeded. Inspect the unit receipts.'));
    }
    advance(0);
  }

  function pruneProductionUploads() {
    const now = Date.now();
    for (const [key, upload] of stagedProduction) {
      if (now >= upload.expiresAt) stagedProduction.delete(key);
    }
  }

  function sameUploadSession(a: StagedProductionSession, b: StagedProductionSession) {
    if ('expectedRevision' in a || 'expectedRevision' in b)
      return 'expectedRevision' in a && 'expectedRevision' in b && sameProductionSession(a, b) &&
        a.expectedRevision === b.expectedRevision && a.purpose === b.purpose;
    if ('purpose' in a || 'purpose' in b)
      return 'purpose' in a && 'purpose' in b && a.purpose === b.purpose && a.sessionId === b.sessionId;
    return sameProductionSession(a, b);
  }

  /** Decode a complete upload once, before choosing transient or durable execution.
   * Valid chunks stay available until admission; a declined attempt need not upload them again.
   */
  function readProductionInput(command: Extract<z.infer<typeof DesktopAutomationSocketCommandSchema>, { name: 'production.submit' }>):
    { ok: true; input: z.infer<typeof ProductionScriptSchema>; stagedDigest?: string } | Extract<DesktopAutomationResult, { ok: false }> {
    pruneProductionUploads();
    const key = productionKey(command.operationId, command.generation);
    const { script } = command;
    if (typeof script === 'string' || 'units' in script) {
      if (stagedProduction.has(key)) return failure('INVALID_REQUEST', 'This operationId already belongs to a staged script.');
      return { ok: true, input: script };
    }
    const decoded = readStagedInput(key, command.session, script.staged, ProductionScriptSchema);
    return decoded.ok ? { ...decoded, stagedDigest: script.staged } : decoded;
  }

  function readStagedInput<T>(key: string, session: StagedProductionSession, digest: string, schema: z.ZodType<T>):
    { ok: true; input: T } | Extract<DesktopAutomationResult, { ok: false }> {
    pruneProductionUploads();
    const upload = stagedProduction.get(key);
    if (!upload || !sameUploadSession(upload.session, session) || upload.digest !== digest || upload.chunks.length !== upload.count) {
      return failure('INVALID_REQUEST', 'The staged script is incomplete, expired, or bound to another Project or purpose.');
    }
    const bytes = Buffer.concat(upload.chunks, upload.bytes);
    if (createHash('sha256').update(bytes).digest('hex') !== digest) {
      stagedProduction.delete(key);
      return failure('INVALID_REQUEST', 'The staged script digest does not match. Upload again before submitting.');
    }
    const decoded = (() => {
      try { return schema.safeParse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))); }
      catch { return undefined; }
    })();
    if (!decoded?.success) {
      stagedProduction.delete(key);
      return failure('INVALID_REQUEST', 'The staged bytes do not contain a valid script.');
    }
    return { ok: true, input: decoded.data };
  }

  function readEditorUpload(ticket: Extract<z.infer<typeof EpisodeCompileSocketCommand>, { mode: 'staged' }>) {
    const { session, operationId, digest } = ticket;
    const key = productionKey(operationId);
    const decoded = readStagedInput(key, session, digest, EpisodeEditorUploadInput);
    if (!decoded.ok) return { ...ticket, error: decoded };
    stagedProduction.delete(key);
    const edit = decoded.input;
    if (edit.sheet.version !== 2 || session.purpose !== 'episode.compile.' + edit.mode ||
        !sameProductionSession(session, edit.session) || session.expectedRevision !== edit.expectedRevision)
      return { ...ticket, error: failure('INVALID_REQUEST', 'The staged sheet does not match its editor session, revision or purpose.') };
    return edit;
  }

  function readEpisodeCompileInput(command: Extract<z.infer<typeof DesktopAutomationSocketCommandSchema>, { name: 'episode.compile'; mode: 'create' }>) {
    const key = productionKey(command.operationId);
    pruneProductionUploads();
    if (command.action.kind !== 'submit-staged') {
      if (command.action.kind === 'submit' && stagedProduction.has(key))
        return failure('INVALID_REQUEST', 'This operationId already belongs to a staged input.');
      const direct = EpisodeCompileCreateCommand.safeParse(command);
      return direct.success ? { ok: true as const, input: direct.data } : failure('INVALID_REQUEST', 'Invalid episode compilation request.');
    }
    const schema = EpisodeCompileCreateCommand.shape.action;
    const decoded = readStagedInput(key, { sessionId: command.sessionId, purpose: 'episode.compile.create' }, command.action.digest, schema);
    if (!decoded.ok) return decoded;
    // Only an actual creation input may be admitted by the staged write route.
    if (decoded.input.kind !== 'submit') {
      stagedProduction.delete(key);
      return failure('INVALID_REQUEST', 'Staged episode compilation requires a submit action.');
    }
    stagedProduction.delete(key);
    return { ok: true as const, input: { ...command, action: decoded.input } };
  }

  // A watch keeps exactly one correlated read outstanding. Capture the token
  // BEFORE taking the snapshot: changes during a read or a slow stdout write
  // then make the next read return immediately, without a queue of old frames.
  function changeSignal() {
    const listeners = new Set<() => void>();
    let token = randomUUID();
    return {
      get token() { return token; },
      changed() {
        token = randomUUID();
        for (const wake of listeners) wake();
      },
      wait(wire: Socket, timeout: number) {
        return new Promise<void>(resolve => {
          const pipelined = () => wire.destroy();
          const wake = () => {
            clearTimeout(timer);
            listeners.delete(wake);
            wire.off('close', wake);
            wire.off('data', pipelined);
            if (!wire.destroyed) {
              wire.pause();
              wire.setTimeout(DESKTOP_AUTOMATION_TIMEOUT_MS + 1_000);
            }
            resolve();
          };
          const timer = setTimeout(wake, timeout);
          listeners.add(wake);
          wire.setTimeout(timeout + 1_000);
          wire.once('close', wake);
          wire.once('data', pipelined);
          wire.resume();
        });
      },
    };
  }
  const projects = changeSignal(), deliveries = changeSignal(), productions = changeSignal();
  // Session-local transport evidence only. Never retain command bodies or replay results.
  type WireReceipt = { command: string; state: 'accepted' | 'replied' | 'unknown'; ok?: boolean; outcomeUnknown?: boolean; admitted?: true };
  const wireReceipts = new Map<string, WireReceipt>();
  const tracked = new WeakSet<Promise<void>>();
  const server = createServer(wire => bindConnection(wire));
  function bindConnection(socket: Socket | WorkbenchTurn, localCommand?: z.infer<typeof DesktopAutomationSocketCommandSchema>) {
    const wire = socket instanceof WorkbenchTurn ? undefined : socket;
    sockets.add(socket);
    socket.setTimeout(localCommand ? DESKTOP_AUTOMATION_TIMEOUT_MS * 3 : DESKTOP_AUTOMATION_TIMEOUT_MS + 1_000);
    socket.on('timeout', () => socket.destroy());
    socket.on('error', () => socket.destroy());
    let activeRequestId: string | undefined;
    socket.on('close', () => {
      sockets.delete(socket);
      if (!activeRequestId) return;
      const request = pending.get(activeRequestId);
      if (request?.recoverDirector) {
        complete(activeRequestId, { ok: false, code: 'TIMEOUT', outcomeUnknown: true,
          message: 'Review connection closed. Recheck the same operation ID.' });
        return;
      }
      // This commit was explicitly authorised and has already been sent. Keep its original
      // collector only through the existing deadline, without resending the edit.
      if (request?.collectRehearsalReceipt && [...pending.values()].filter(row =>
        row.collectRehearsalReceipt && row.socket?.destroyed).length <= server.maxConnections) return;
      if (request?.collectRepairScope) {
        if ([...pending.values()].filter(row => row.collectRepairScope && row.socket?.destroyed).length <= server.maxConnections) return;
        complete(activeRequestId, { ok: false, code: 'TIMEOUT', outcomeUnknown: true,
          message: '原试修连接已断开，未能核对结果。' });
        return;
      }
      // Preserve the grid lock until a dispatched mutation settles (or its
      // original deadline expires). A disconnected read-only probe has no
      // side effect and can release immediately through its normal callback.
      if (request?.collectGridRequest === 'mutation') return;
      if (request?.collectGridRequest === 'probe') {
        complete(activeRequestId, failure('UNAVAILABLE', '原网格查询连接已断开。'));
        return;
      }
      if (request) clearTimeout(request.timer);
      pending.delete(activeRequestId);
    });
    let input = Buffer.alloc(0);
    let inputBytes = 0;
    let persistent = false;
    let acceptsPackedStage = false;
    let lastCorrection: string | undefined;

    async function parseLine(chunk: Buffer): Promise<void> {
      if (!wire) return;
      const socket = wire;
      const prefixBytes = inputBytes;
      const requestBytes = prefixBytes + chunk.byteLength;
      const packed = acceptsPackedStage && (prefixBytes ? input[0] : chunk[0]) === 0;
      const limit = packed ? PACKED_STAGE_MAX + 4 : DESKTOP_AUTOMATION_MAX_REQUEST_BYTES;
      if (requestBytes > limit) {
        socket.removeListener('data', parseLine);
        socket.end(`${JSON.stringify(failure('INVALID_REQUEST', 'Request exceeds the local command size limit.'))}\n`);
        return;
      }
      const newline = packed ? -1 : chunk.indexOf(10);
      let line = chunk;
      if (prefixBytes || newline === -1) {
        // A complete command needs no copy. Fragmented commands grow
        // amortized-linearly instead of repeatedly copying and rescanning.
        if (input.length < requestBytes) {
          const expanded = Buffer.alloc(Math.min(limit,
            Math.max(requestBytes, 4096, input.length * 2)));
          input.copy(expanded, 0, 0, prefixBytes);
          input = expanded;
        }
        chunk.copy(input, prefixBytes);
        inputBytes = requestBytes;
        if (packed) {
          if (requestBytes < 4) return;
          const length = input.readUInt32BE(0);
          if (!length || length > PACKED_STAGE_MAX || requestBytes > length + 4) {
            socket.removeListener('data', parseLine);
            socket.end(JSON.stringify(failure('INVALID_REQUEST', 'Invalid packed upload length.')) + '\n');
            return;
          }
          if (requestBytes < length + 4) return;
        } else if (newline === -1) return;
        line = input.subarray(packed ? 4 : 0, requestBytes);
      }
      input = Buffer.alloc(0);
      inputBytes = 0;
      const end = packed ? line.length : prefixBytes + newline;
      socket.pause();
      socket.removeListener('data', parseLine);
      const received = performance.now();
      let value: unknown;
      try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line.subarray(0, end))); } catch { /* validated below */ }
      const parsed = (packed ? packedStageSchema : DesktopAutomationSocketRequestSchema).safeParse(value);
      if (!parsed.success || line.subarray(end + 1).toString('utf8').trim()) {
        const mistaken = statusWithSession.safeParse(value);
        const hint = mistaken.success && 'session' in mistaken.data.command && timingSafeEqual(Buffer.from(mistaken.data.credential, 'hex'), secret)
          ? 'Remove session from job.status. Supply jobId and optionally receiptMode or jobType.'
          : !parsed.success ? batchProblem(value, parsed.error.issues[0], secret) : undefined;
        const result = failure('INVALID_REQUEST', hint ?? 'Unknown command or invalid parameters.');
        const stream = DesktopAutomationStreamSchema.safeParse(value && typeof value === 'object' && 'stream' in value ? value.stream : undefined);
        socket.end(`${JSON.stringify(stream.success ? { id: stream.data.id, result } : result)}\n`);
        return;
      }
      if (!timingSafeEqual(Buffer.from(parsed.data.credential, 'hex'), secret)) {
        const result = failure('UNAUTHORIZED', 'The desktop session credential does not match.');
        socket.end(`${JSON.stringify(parsed.data.stream ? { id: parsed.data.stream.id, result } : result)}\n`);
        return;
      }
      const { command, stream } = parsed.data;
      const continuation = 'continuation' in parsed.data ? parsed.data.continuation as string[] : [];
      if (packed && (!stream || command.name !== 'production.stage' || command.index !== 0 ||
          command.count !== continuation.length + 1)) {
        const result = failure('INVALID_REQUEST', 'Expected the complete staging upload.');
        socket.end(JSON.stringify(stream ? { id: stream.id, result } : result) + '\n');
        return;
      }
      if (stream && command.name === 'session.info') acceptsPackedStage = true;
      if (stream?.waitForObservationMs && command.name !== 'job.status') {
        socket.end(`${JSON.stringify({ id: stream.id, result: failure('INVALID_REQUEST', 'Only job.status may wait for an observation.') })}\n`);
        return;
      }
      if (persistent && !stream) {
        socket.end(`${JSON.stringify(failure('INVALID_REQUEST', 'Expected a correlated request on this connection.'))}\n`);
        return;
      }
      persistent = Boolean(stream);
      return dispatchAuthenticated(command, received, stream, continuation);
    }

    async function dispatchAuthenticated(input: z.infer<typeof DesktopAutomationSocketCommandSchema>,
      received: number, stream?: z.infer<typeof DesktopAutomationStreamSchema>, continuation: string[] = []) {
      const command = input.name === 'episode.compile' && input.mode === 'staged' ? readEditorUpload(input) : input;
      const authenticated = stream?.timings ? performance.now() : undefined;
      const previousCorrection = lastCorrection;
      lastCorrection = undefined;
      let dispatchedEdit: string | undefined;
      let wireReceipt: WireReceipt | undefined;
      if (stream && command.name !== 'session.info') {
        if (wireReceipts.has(stream.id)) {
          wireReceipts.set(stream.id, { command: command.name, state: 'unknown' });
        } else {
          if (wireReceipts.size >= 256) wireReceipts.delete(wireReceipts.keys().next().value!);
          wireReceipt = { command: command.name, state: 'accepted' };
          wireReceipts.set(stream.id, wireReceipt);
        }
      }
      const captureFrameSnapshot = command.name === 'observe.frames';
      const projecting = command.name === 'query' && command.snapshot &&
        ['shot', 'object', 'production-context'].includes(command.target.kind);
      const observing = command.name === 'job.status' && (!command.jobType || command.jobType === 'observation') && options.frameObservation?.has(command.jobId);
      const signal = !stream ? undefined
        : projecting && options.projectChangeEvents ? projects
        : command.name === 'production.status' && !('unit' in command) ? productions
        : command.name === 'job.status' && (observing ? options.frameObservation?.subscribe
          : (!command.jobType || command.jobType === 'export') && options.exportJobs?.subscribe && options.exportJobs.has(command.jobId)) ? deliveries : undefined;
      if (observing && signal && command.name === 'job.status') {
        const settled = options.frameObservation?.whenSettled(command.jobId);
        if (settled && !tracked.has(settled)) {
          tracked.add(settled);
          void settled.then(deliveries.changed, deliveries.changed);
        }
      }
      if (wire && stream?.waitForChange) {
        if (!signal || stream.waitForObservationMs) {
          wire.end(JSON.stringify({ id: stream.id, result: failure('INVALID_REQUEST', 'Unsupported change subscription.') }) + '\n');
          return;
        }
        if (stream.waitForChange.since === signal.token) await signal.wait(wire, stream.waitForChange.timeoutMs);
        if (wire.destroyed) return;
      }
      const changeToken = signal?.token;
      const identity = { sessionId, protocol: DESKTOP_AUTOMATION_PROTOCOL, appVersion: options.appVersion };
      let dispatched: number | undefined;
      let rendererReceipt: number | undefined;
      // A confirmation can visit the Renderer twice. Keep the non-overlapping
      // rehearsal phases alongside (not added to) the existing request total.
      const rehearsalPhasesMs: Record<string, number> = {};
      const timeRehearsal = async <T>(phase: string, work: () => Promise<T>): Promise<T> => {
        if (authenticated === undefined) return work();
        const started = performance.now();
        try { return await work(); }
        finally { rehearsalPhasesMs[phase] = performance.now() - started; }
      };
      // Look up the actual inspected source, including jobs started before a
      // director changed access. Cancellation remains available at all times.
      const inspectSource = command.name === 'fla.inspect.start' ? command.sourcePath
        : (command.name.startsWith('fla.inspect.') || command.name.startsWith('library.inspect.')) &&
          !command.name.endsWith('.cancel') && 'jobId' in command && typeof command.jobId === 'string'
          ? options.flaInspection?.sourceForJob(command.jobId) : undefined;
      const previewDisabled = () => failure('UNAVAILABLE', 'AGENT_PREVIEW_DISABLED');
      const motionJob = !!inspectSource && 'jobId' in command && typeof command.jobId === 'string' &&
        options.flaInspection?.isMotionSelectionJob(command.jobId);
      const mayReadMotion = (source: string) => libraryShelf.mayPreviewPath(source) && libraryShelf.canOperateLexical(source, 2);
      const motionAccessDenied = () => failure('UNAVAILABLE', 'AGENT_ACCESS_REQUIRED_L2');
      const reply = (result: DesktopAutomationResult) => {
        if (result.ok && motionJob && inspectSource && !mayReadMotion(inspectSource)) result = motionAccessDenied();
        if (result.ok && command.name === 'library.inspect' && command.motionSelection && typeof result.data.jobId === 'string') {
          const selectedSource = options.flaInspection?.sourceForJob(result.data.jobId);
          if (!selectedSource || !mayReadMotion(selectedSource)) result = motionAccessDenied();
        }
        if (result.ok && inspectSource && !libraryShelf.mayPreviewPath(inspectSource)) result = previewDisabled();
        if (wireReceipt) {
          wireReceipt.state = 'replied';
          wireReceipt.ok = result.ok;
          if (result.ok && command.name === 'episode.compile' && command.mode === 'create' &&
              (command.action.kind === 'submit' || command.action.kind === 'submit-staged') &&
              result.data.operationId === command.operationId && ['running', 'completed'].includes(String(result.data.status)))
            wireReceipt.admitted = true;
          if (!result.ok && result.outcomeUnknown) wireReceipt.outcomeUnknown = true;
        }
        if (stream && dispatchedEdit && result.ok && result.data.changed === true) {
          lastCorrection = dispatchedEdit;
          result = { ...result, data: { ...result.data, correctionId: dispatchedEdit } };
        }
        activeRequestId = undefined;
        if (socket.destroyed) return;
        if (socket instanceof WorkbenchTurn) { socket.destroy(result); return; }
        if (!stream) {
          socket.end(`${JSON.stringify(result)}\n`);
          return;
        }
        if (isProjectIO(command.name) || command.name === 'fla.graphic.import' || command.name === 'fla.sequence.import' ||
            command.name === 'episode.compile' && command.mode === 'create') {
          socket.setTimeout(DESKTOP_AUTOMATION_TIMEOUT_MS + 1_000);
        }
        const now = performance.now();
        const observation = authenticated !== undefined && command.name === 'job.status' && result.ok && observing
          ? options.frameObservation?.observationTiming?.(command.jobId) : undefined;
        const observationWait = command.name === 'job.status' && result.ok &&
          result.data.kind === 'frame-observation' && result.data.status === 'running' &&
          options.frameObservation?.has(command.jobId);
        const timing = authenticated === undefined ? undefined : {
          ...(observation && { observation }),
          mainMs: now - received, mainAuthenticateMs: authenticated - received,
          ...(Object.keys(rehearsalPhasesMs).length ? { rehearsalPhasesMs } : {}),
          ...(dispatched === undefined ? {} : { beforeRendererMs: dispatched - received, mainDispatchMs: dispatched - authenticated,
            ...(rendererReceipt === undefined ? { rendererAwaitMs: now - dispatched } :
              { rendererRoundTripMs: rendererReceipt - dispatched, mainReceiptMs: now - rendererReceipt }) }),
        };
        let line = JSON.stringify({ id: stream.id, result, ...(changeToken && { changeToken }),
          ...(observationWait && { observationWait }), ...(timing ? { timing } : {}) }) + '\n';
        if (command.name === 'asset.image.read' && Buffer.byteLength(line) > 64 * 1024 * 1024) {
          line = JSON.stringify({ id: stream.id, result: oversizedImage() }) + '\n';
        }
        socket.write(line, error => {
          if (error || socket.destroyed) { socket.destroy(); return; }
          socket.on('data', parseLine);
          socket.resume();
        });
      };
      if (command.name === 'episode.compile' && command.mode === 'staged') {
        reply(command.error);
        return;
      }
      // Direct inspection has no library-relative resolver. Check the lexical
      // permission before asking Windows for metadata, and never resolve a
      // cloud-only leaf with realpathSync/native before explicit retrieval.
      // The existing canonical path check below still applies to local files.
      if (command.name === 'fla.inspect.start') {
        if (!libraryShelf.mayPreview(path.resolve(command.sourcePath))) {
          reply(previewDisabled());
          return;
        }
        const availability = await queryWindowsFileAvailability(command.sourcePath);
        if (socket.destroyed) return;
        if (availability !== 'local') {
          reply(failure('UNAVAILABLE', availability === 'cloud-only' ? 'CLOUD_SOURCE_PENDING' : 'SOURCE_AVAILABILITY_UNKNOWN'));
          return;
        }
      }
      if (motionJob && inspectSource && !mayReadMotion(inspectSource)) { reply(motionAccessDenied()); return; }
      const trial = /^fla\.inspect\.(?:parts|sequence|video)(?:\.|$)/u.test(command.name);
      if (inspectSource && trial && !libraryShelf.canOperate(inspectSource, 3)) {
        reply(failure('UNAVAILABLE', 'AGENT_ACCESS_REQUIRED_L3'));
        return;
      }
      if (inspectSource && !libraryShelf.mayPreviewPath(inspectSource)) {
        reply(previewDisabled());
        return;
      }
      if (command.name === 'rehearsal') {
        const action = command.action;
        if (action.kind === 'occurrence-sound-ack') {
          const key = soundAcceptanceKey({ session: command.session, setId: action.setId });
          const original = unsettledSoundAcceptances.get(key);
          if (!original?.resolved || original.receipt !== action.acceptanceReceipt ||
              [...pending.values()].some(request => request.occurrenceSoundAcceptance === original)) {
            reply(failure('UNAVAILABLE', '请先核对原响点采纳回执。')); return;
          }
          unsettledSoundAcceptances.delete(key);
          reply({ ok: true, data: { status: 'occurrence-sound-acknowledged' } }); return;
        }
        const unsettled = (action.kind === 'release' || action.kind === 'occurrence-sound-preview' || action.kind === 'occurrence-sound-accept') &&
          unsettledSoundAcceptances.has(soundAcceptanceKey({ session: command.session, setId: action.setId }));
        const blocked = unsettled || [...pending.values()].some(request => {
          const original = request.occurrenceSoundAcceptance;
          return original && original.session.sessionId === command.session.sessionId &&
            original.session.projectId === command.session.projectId &&
            original.session.instanceId === command.session.instanceId &&
            (action.kind === 'release' || action.kind === 'occurrence-sound-preview' || action.kind === 'occurrence-sound-accept') &&
            action.setId === original.setId;
        });
        if (blocked) { reply(failure('UNAVAILABLE', '原响点采纳仍在结算；请先核对原试听结果。')); return; }
      }
      if (command.name === 'query' && command.snapshot && command.snapshot.sessionId !== sessionId) {
        reply(failure('STALE_SESSION', 'The selected desktop session is no longer active.'));
        return;
      }
      if (command.name === 'session.info') {
        const editor = options.getWindow();
        reply({ ok: true, data: { ...identity, processId: process.pid,
          ...(command.wireRequestId && { wireReceipt: wireReceipts.get(command.wireRequestId) ?? { state: 'unknown' } }),
          editorReady: Boolean(editor && !editor.isDestroyed() &&
            !editor.webContents.isLoadingMainFrame()), ...(stream ? { stream: true, packedStage: 'u32be-v1' } : {}),
          changeSubscriptions: ['production.status', ...(options.exportJobs?.subscribe || options.frameObservation ? ['job.status'] : []),
            ...(options.projectChangeEvents ? ['production-context', 'shot', 'object'] : [])] } });
        return;
      }
      // Resolve only dependencies on restored production jobs. Snapshot,
      // editor and session checks below still run against the live owners.
      if (options.queueReady && (sessionExport(command.name) || isJobControl(command.name) || command.name === 'export.start' || command.name === 'export.enqueue' ||
          command.name === 'export.deliver' || command.name === 'series.delivery' ||
          command.name === 'capabilities' || command.name === 'help' ||
          ((command.name === 'impact.rework.plan' || command.name === 'impact.rework.apply') && command.basis.kind === 'frozen'))) {
        await options.queueReady;
        if (socket.destroyed) return;
      }
      if (command.name === 'export.queue' || command.name === 'export.derive') {
        if (command.sessionId !== sessionId) reply(failure('STALE_SESSION', 'The selected desktop session is no longer active.'));
        else if (!options.exportQueue) reply(failure('UNAVAILABLE', 'The local export queue is unavailable.'));
        else if (command.name === 'export.derive') {
          const { jobId, sourceJobId, target, outputPath } = command;
          void options.exportQueue.worker.derive({ jobId, sourceJobId, target, outputPath }).then(data => reply({ ok: true, data }),
            error => reply(queueFailure(error)));
        } else if (command.action.kind === 'provenance') {
          const queue = options.exportQueue.worker;
          if (!queue.provenance) reply(failure('UNAVAILABLE', 'Frozen delivery provenance is unavailable.'));
          else void queue.provenance(command.action).then(data => reply({ ok: true, data }), error => reply(queueFailure(error)));
        } else void options.exportQueue.worker.command(command.action).then(data => reply({ ok: true, data }),
          error => reply(queueFailure(error)));
        return;
      }
      if (command.name === 'series.continuity') {
        if (command.action === 'query' && command.openingSession && command.openingSession.sessionId !== sessionId) {
          reply(failure('STALE_SESSION', 'Read the current desktop session before querying its opening.'));
          return;
        }
        void seriesContinuity(command).then(reply, () => reply(failure('COMMAND_FAILED', 'Could not complete the requested series operation.')));
        return;
      }
      if (command.name === 'library.shelf') {
        const jobs = options.flaInspection;
        const { action } = command;
        if ((action.type === 'relocate' || action.type === 'backup' || action.type === 'restore') && action.apply &&
            (!libraryShelf.canOperate(command.root, 5, undefined, true) ||
              (action.type === 'relocate' && !libraryShelf.canOperate(action.destination, 5, undefined, true)))) {
          reply(failure('UNAVAILABLE', 'AGENT_ACCESS_REQUIRED_L5'));
          return;
        }
        if ((action.type === 'relocate' || action.type === 'backup') && action.apply &&
            !libraryShelf.mayTransferCovers(command.root)) {
          reply(previewDisabled());
          return;
        }
        const transfer = action.type === 'relocate' || action.type === 'backup' || action.type === 'restore';
        const control = new AbortController();
        const stop = () => control.abort();
        if (transfer) {
          socket.setTimeout(PROJECT_IO_TIMEOUT_MS + 1_000);
          socket.once('close', stop);
        }
        const operation = transfer ? libraryShelf.transfer(command.root, action, control.signal, 'agent')
          : libraryShelf.run(command.root, action, 'agent', jobs?.shelfSelection.bind(jobs));
        void operation
          .then(result => reply({ ok: true, data: result }), error =>
            reply(failure('COMMAND_FAILED', error instanceof ShelfNotice ? error.message
              : 'The selected library or preview is unavailable. Refresh before continuing.')))
          .finally(() => {
            if (transfer) {
              socket.removeListener('close', stop);
              if (!socket.destroyed) socket.setTimeout(DESKTOP_AUTOMATION_TIMEOUT_MS + 1_000);
            }
          });
        return;
      }
      if (command.name === 'library.inspect.queue') {
        if (!inspectionQueue) reply(failure('UNAVAILABLE', 'The formal FLA inspection queue is unavailable.'));
        else void inspectionQueue.command(command.action).then(reply, () => reply(failure('COMMAND_FAILED', 'The inspection queue is unavailable.')));
        return;
      }
      if (command.name === 'library.inspect.frames' || command.name === 'library.inspect.frame') {
        const jobs = options.flaInspection;
        if (!jobs?.hasSnapshotPreview) reply(failure('UNAVAILABLE', 'The formal FLA inspector is unavailable.'));
        else if (command.name === 'library.inspect.frame') {
          reply(jobs.changeSymbolFrame(command.jobId, command.previewId, command.frameIndex));
        } else {
          void jobs.symbolFrames(command.jobId, command.previewId, command.search, command.offset, command.sampleLimit, command.motionRange,
            source => libraryShelf.mayPreview(source) && libraryShelf.canOperateLexical(source, 2), command.motionCuts)
            .then(reply, () => reply(failure('COMMAND_FAILED', 'Cannot read the selected timeline.')));
        }
        return;
      }
      if (command.name === 'library.inspect.status' || command.name === 'library.inspect.cancel') {
        const jobs = options.flaInspection;
        if (!jobs?.hasSnapshotPreview) reply(failure('UNAVAILABLE', 'The formal FLA inspector is unavailable.'));
        else reply(command.name === 'library.inspect.status' ? jobs.symbolStatus(command.jobId) : jobs.cancelSymbol(command.jobId, command.board));
        return;
      }
      if (command.name === 'library.motion' || command.name === 'library.search' || command.name === 'library.cast' || command.name === 'library.visual' || command.name === 'library.preview' || command.name === 'library.inspect') {
        const jobs = options.flaInspection;
        if (command.name === 'library.inspect' && !jobs?.hasSnapshotPreview) {
          reply(failure('UNAVAILABLE', 'The formal FLA inspector is unavailable.'));
          return;
        }
        const controller = new AbortController();
        const cancel = () => controller.abort();
        const timeout = setTimeout(cancel, DESKTOP_AUTOMATION_TIMEOUT_MS);
        socket.once('close', cancel);
        const result = (async (): Promise<DesktopAutomationResult> => {
          if (command.name === 'library.motion') return searchDesktopLibraryMotion({ ...command, roots: await libraryShelf.orderRoots(command.roots) }, controller.signal, libraryDirectoryIndex, source => libraryShelf.mayPreview(source) && libraryShelf.canOperateLexical(source, 2));
          if (command.name === 'library.search') {
            const ordered = { ...command, roots: await libraryShelf.orderRoots(command.roots) };
            if (!ordered.semantic) return searchDesktopLibrary(ordered, controller.signal, libraryDirectoryIndex, undefined, undefined,
              (source, deadline) => libraryShelf.sourceEvidence(source, 'agent', deadline));
            const { semantic, ...original } = ordered;
            const deferred: { read?: () => import('../../shared/fla-library-api').LibraryScanCoverage } = {};
            const exact = original.search?.trim()
              ? await searchDesktopLibrary({ ...original, exactName: true }, controller.signal, libraryDirectoryIndex, undefined, undefined,
                (source, deadline) => libraryShelf.sourceEvidence(source, 'agent', deadline), read => { deferred.read = read; })
              : { ok: true as const, data: { candidates: [], nextOffset: null, diagnosticCount: 0, diagnostics: [],
                scan: { fileOffset: 0, filesScanned: 0, reusedFiles: 0, nextFileOffset: null } } };
            if (!exact.ok) return exact;
            // Do not mix the symbol identity receipt with image-ranking scores.
            // The existing visual owner performs every permission and budget check.
            // The visual owner browses sibling pictures by directory, not by
            // exact FLA/ZIP file. Do not widen the caller's explicit source
            // selection; the scoped exact candidates remain usable.
            const similar = original.file
              ? failure('UNAVAILABLE', 'File-scoped visual discovery is unavailable; select exact candidates for inspection or explicitly search a directory.')
              : await visualSearch.search({ name: 'library.visual', roots: original.roots,
                search: original.pathFilter, ...semantic }, controller.signal, undefined, undefined, libraryShelf)
                .catch(() => failure(controller.signal.aborted ? 'TIMEOUT' : 'COMMAND_FAILED', 'Visual search did not complete.'));
            return { ok: true, data: { ...exact.data, ...(deferred.read && { coverage: deferred.read() }), exactBasis: original.search?.trim() ? 'name-or-code' : 'not-requested', similar } };
          }
          if (command.name === 'library.cast') return castDesktopLibrary({ ...command, roots: await libraryShelf.orderRoots(command.roots) }, controller.signal, libraryDirectoryIndex, libraryShelf, undefined, seriesContinuity, jobs);
          if (command.name === 'library.visual') return visualSearch.search({ ...command, roots: await libraryShelf.orderRoots(command.roots) }, controller.signal, undefined, undefined, libraryShelf, jobs);
          if (command.name === 'library.inspect') return inspectDesktopLibrary(command, controller.signal, jobs!.start,
            command.motionSelection ? source => libraryShelf.mayPreview(source) && libraryShelf.canOperateLexical(source, 2) : libraryShelf.mayPreview);
          return previewDesktopLibrary(command, options.thumbnailGenerator, controller.signal, options.libraryAudioProbe, options.flaInspection, options.libraryVideo, libraryShelf.mayPreview,
            source => libraryShelf.canOperateLexical(source, 2), libraryShelf.mayExternalAnalyze);
        })();
        void result.then(value => {
          if (!socket.destroyed) reply(value);
        }, () => {
          if (!socket.destroyed) reply(controller.signal.aborted ? failure('TIMEOUT', 'The library read timed out.')
            : failure('COMMAND_FAILED', 'Unable to read the selected library sources.'));
        }).finally(() => {
          clearTimeout(timeout);
          socket.removeListener('close', cancel);
        });
        return;
      }
      if (command.name === 'fla.inspect.start' || command.name === 'fla.inspect.status' || command.name === 'fla.inspect.cancel') {
        const jobs = options.flaInspection;
        if (!jobs) reply(failure('UNAVAILABLE', 'The formal FLA inspector is unavailable.'));
        else if (command.name === 'fla.inspect.start') reply(jobs.start(command.sourcePath, command.expectedSourceVersion));
        else if (command.name === 'fla.inspect.status') reply(jobs.status(command.jobId, command.offset ?? 0, command.limit ?? 25));
        else reply(jobs.cancel(command.jobId));
        return;
      }
      if (command.name === 'fla.inspect.catalog') {
        const jobs = options.flaInspection;
        if (!jobs?.hasSnapshotPreview) reply(failure('UNAVAILABLE', 'The formal FLA snapshot renderer is unavailable.'));
        else void jobs.catalog(command.jobId, command.includeAuthoredStates ?? true, command.directory).then(result => {
          if (!socket.destroyed) reply(result);
        }, () => {
          if (!socket.destroyed) reply(failure('COMMAND_FAILED', 'The formal FLA catalog could not be read.'));
        });
        return;
      }
      if (command.name === 'fla.inspect.preview' || command.name === 'fla.inspect.preview.status' || command.name === 'fla.inspect.preview.cancel') {
        const jobs = options.flaInspection;
        if (!jobs?.hasSnapshotPreview) reply(failure('UNAVAILABLE', 'The formal FLA snapshot renderer is unavailable.'));
        else if (command.name === 'fla.inspect.preview') reply(jobs.preview(command.jobId, command.candidateId, command.frameIndex, command.symbolVisibility));
        else if (command.name === 'fla.inspect.preview.status') reply(jobs.previewStatus(command.jobId, command.previewId));
        else reply(jobs.cancelPreview(command.jobId, command.previewId));
        return;
      }
      if (command.name === 'fla.inspect.video' || command.name === 'fla.inspect.video.status' || command.name === 'fla.inspect.video.cancel') {
        const jobs = options.flaInspection;
        if (!jobs?.hasVideo) reply(failure('UNAVAILABLE', 'The formal FLA video preview is unavailable.'));
        else if (command.name === 'fla.inspect.video') reply(jobs.startVideo(command.jobId, command.videoName, command.mode ?? 'frame'));
        else if (command.name === 'fla.inspect.video.status') reply(jobs.videoStatus(command.jobId, command.previewId));
        else reply(jobs.cancelVideo(command.jobId, command.previewId));
        return;
      }
      if (command.name === 'fla.video.import.status') {
        const job = videoImports.get(command.operationId);
        reply(job ? describeVideoJob(command.operationId, job) : failure('NOT_FOUND', 'The FLA video import receipt is unavailable.'));
        return;
      }
      if (command.name === 'fla.inspect.sequence' || command.name === 'fla.inspect.sequence.status' || command.name === 'fla.inspect.sequence.cancel') {
        const jobs = options.flaInspection;
        if (!jobs?.hasFrameSequence) reply(failure('UNAVAILABLE', 'The formal FLA frame sequence renderer is unavailable.'));
        else if (command.name === 'fla.inspect.sequence') reply(jobs.startSequence(command.jobId, command.range));
        else if (command.name === 'fla.inspect.sequence.status') reply(jobs.sequenceStatus(command.jobId, command.sequenceId));
        else reply(jobs.cancelSequence(command.jobId, command.sequenceId));
        return;
      }
      if (command.name === 'fla.inspect.parts' || command.name === 'fla.inspect.parts.status' ||
          command.name === 'fla.inspect.parts.refetch' || command.name === 'fla.inspect.parts.cancel') {
        const jobs = options.flaInspection;
        if (!jobs?.hasPartPreview) reply(failure('UNAVAILABLE', 'The formal FLA Part preview service is unavailable.'));
        else if (command.name === 'fla.inspect.parts') reply(jobs.startParts(command.jobId, command.candidateId, command.purpose, command.frameIndex, command.pick));
        else if (command.name === 'fla.inspect.parts.status') reply(jobs.partStatus(command.jobId, command.previewId, command.unitId, command.includeVisibleBounds));
        else if (command.name === 'fla.inspect.parts.refetch') {
          void jobs.refetchPart(command.jobId, command.previewId, command.unitId).then(result => {
            if (!socket.destroyed) reply(result);
          }, () => {
            if (!socket.destroyed) reply(failure('COMMAND_FAILED', 'The selected FLA part could not be refreshed.'));
          });
        }
        else reply(jobs.cancelParts(command.jobId, command.previewId));
        return;
      }
      if (command.name === 'export.start' && !options.exportJobs?.has(command.jobId) &&
          await options.exportQueue?.worker.lookup(command.jobId)) {
        reply(failure('INVALID_REQUEST', 'export.enqueue runs automatically. Use job.status or export.queue to inspect, resume or retry it.'));
        return;
      }
      if (command.name === 'job.status' || command.name === 'job.cancel') {
        const { jobId, jobType } = command;
        const worker = options.exportQueue?.worker;
        const queued = !jobType || jobType === 'queue' ? await worker?.lookup(jobId) : undefined;
        const concise = command.name === 'job.status' && (command.receiptMode === 'brief' || command.receiptMode === 'diagnostic');
        const prior = (!jobType || jobType === 'export') && !options.exportJobs?.has(jobId)
          ? await exportRecovery.lookup(jobId, undefined, concise) : undefined;
        if (socket.destroyed) return;
        const frames = (!jobType || jobType === 'observation') && options.frameObservation?.has(jobId) ? options.frameObservation : undefined;
        const single = (!jobType || jobType === 'export') && options.exportJobs?.has(jobId) ? options.exportJobs : undefined;
        if ([queued, frames, single ?? prior].filter(Boolean).length > 1) {
          reply(failure('INVALID_REQUEST', 'Multiple jobs share this jobId. Specify jobType: queue, export or observation.'));
          return;
        }
        if (command.name === 'job.cancel' && (queued || command.sessionId !== undefined) && command.sessionId !== sessionId) {
          reply(failure('STALE_SESSION', 'Use the current sessionId from session.info to cancel the queue job.'));
          return;
        }
        if (queued && worker) {
          try { reply(await controlQueueJob(worker, queued, command)); }
          catch (error) { reply(queueFailure(error)); }
        } else if (frames) {
          const jobs = frames;
          // Hold one correlated read until publication, not the native encoder's earlier completion.
          // A disconnected watcher releases its read only. It never cancels the underlying job.
          if (wire && command.name === 'job.status' && stream?.waitForObservationMs) {
            const settled = jobs.whenSettled(command.jobId);
            if (settled) {
              const pipelined = () => { socket.destroy(); };
              const timeout = stream.waitForObservationMs;
              socket.setTimeout(timeout + 1_000);
              socket.once('data', pipelined);
              wire.resume();
              let wake!: () => void;
              const disconnected = new Promise<void>(resolve => { wake = resolve; });
              const timer = setTimeout(wake, timeout);
              socket.once('close', wake);
              await Promise.race([settled, disconnected]).catch(() => undefined);
              clearTimeout(timer);
              socket.off('close', wake);
              wire.pause();
              socket.off('data', pipelined);
              if (socket.destroyed) return;
              socket.setTimeout(DESKTOP_AUTOMATION_TIMEOUT_MS + 1_000);
            }
          }
          reply(jobs.inspectAuthorized ? await jobs.inspectAuthorized(command, async ({ session, revision, root, dirty }) => {
            // A CLI edit can finish just before the autosave snapshot arrives.
            // Reuse the workbench's live scope check for a completed silhouette.
            const editor = options.getWindow();
            if (!editor || editor.isDestroyed() || editor.webContents.isLoadingMainFrame()) return false;
            return new Promise<boolean>(resolve => readObservationScope(editor, session, revision, scope =>
              resolve(scope.ok && scope.root === root && scope.dirty === dirty)));
          }) : jobs.inspect(command));
        } else if (single) {
          let result = single.inspect(command);
          if (single.requestTracked && result.ok && ['completed', 'failed', 'cancelled'].includes(String(result.data.status)) && !result.data.cancelling) {
            await single.whenExportSettled(jobId);
            const settled = single.inspect({ name: 'job.status', jobId });
            if (settled.ok) result = command.name === 'job.cancel'
              ? { ok: true, data: { ...settled.data, accepted: result.data.accepted } } : settled;
          }
          reply(liveJobReceipt('export', result, exportOwner(jobId), concise));
        } else if (prior) reply(prior.ok && command.name === 'job.cancel' ? { ok: true, data: { ...prior.data, accepted: false } } : prior);
        else reply(failure('NOT_FOUND', 'No matching desktop job. Check the original jobId, jobType and desktop session.'));
        return;
      }
      if (command.name === 'episode.compile' && command.mode === 'create') {
        if (command.sessionId !== sessionId) reply(failure('STALE_SESSION', '请重新读取桌面会话。'));
        else if (!options.episodeProduction) reply(failure('NOT_FOUND', '当前会话没有整集制作服务。'));
        else {
          const decoded = readEpisodeCompileInput(command);
          if (!decoded.ok) reply(decoded);
          else {
            // A completed receipt rechecks the delivered media, including
            // nested actor parts, even on a read-only status request.
            socket.setTimeout(PRODUCTION_SCRIPT_TIMEOUT_MS + 1_000);
            reply({ ok: true, data: await options.episodeProduction.runCompile(decoded.input, libraryShelf, recoveryStore.episodeCompile) });
          }
        }
        return;
      }
      if (command.name === 'episode.produce') {
        if (command.sessionId !== sessionId) reply(failure('STALE_SESSION', '请重新读取桌面会话。'));
        else if (!options.episodeProduction) reply(failure('NOT_FOUND', '当前会话没有整集制作服务。'));
        else if (command.action.kind === 'openEditor') {
          if (options.episodeEditor?.owns() && (!options.openEpisodeEditor || !options.episodeEditor.handoff())) {
            reply(failure('UNAVAILABLE', '后台工程仍在处理，请稍后接手。'));
            return;
          }
          await options.openEpisodeEditor?.();
          reply({ ok: true, data: { status: 'opening' } });
        } else reply({ ok: true, data: await options.episodeProduction.runLegacy(command, libraryShelf, recoveryStore.episodeCompile) });
        return;
      }
      if (command.name === 'project.open' && command.background ||
          options.episodeEditor?.owns() && (command.name === 'project.open' || command.name === 'project.close' ||
            command.name === 'project.save' || command.name === 'query' || command.name === 'dialogue.update' ||
            command.name === 'undo' || command.name === 'redo')) {
        if (!options.episodeEditor || options.getWindow()) {
          reply(failure('UNAVAILABLE', '请使用指定的后台制作会话。'));
          return;
        }
        if (isProjectIO(command.name)) socket.setTimeout(PROJECT_IO_TIMEOUT_MS + 1_000);
        reply(await options.episodeEditor.invoke(command, sessionId, () => !socket.destroyed && status !== null));
        return;
      }
      // A worker only starts the shared session for an explicit initial open.
      // Never infer a destination from a build receipt or re-open a stale edit.
      if (command.name === 'project.open' && command.expected === null && options.ensureEpisodeSession && !options.getWindow()) {
        if (command.sessionId !== sessionId) { reply(failure('STALE_SESSION', '请重新读取桌面会话。')); return; }
        socket.setTimeout(PROJECT_IO_TIMEOUT_MS + 1_000);
        try { await options.ensureEpisodeSession(); }
        catch { reply(failure('UNAVAILABLE', '后台工程会话未就绪，请重新查询。')); return; }
        if (socket.destroyed) return;
      }
      const window = options.getWindow();
      const readyWindow = window && !window.isDestroyed() && !window.webContents.isLoadingMainFrame() ? window : null;
      let finalCastingMedia: (() => Promise<boolean>) | undefined;
      if (command.name === 'production.archive') {
        if (command.session.sessionId !== sessionId) {
          reply(failure('STALE_SESSION', 'The desktop session changed.'));
          return;
        }
        if (!command.expectedGeneration) {
          productionGeneration ??= randomUUID();
          reply({ ok: true, data: { generation: productionGeneration, archivedCount: 0 } });
          return;
        }
        if (productionGeneration !== command.expectedGeneration) {
          reply(failure('INVALID_REQUEST', 'The production generation is no longer current. Read it again without expectedGeneration.'));
          return;
        }
        const managed = [...production].filter(([, job]) => job.generation === productionGeneration);
        pruneProductionUploads();
        if (managed.some(([, job]) => !job.result || (!job.result.ok && job.result.outcomeUnknown)) ||
            [...stagedProduction.keys()].some(key => key.startsWith(productionGeneration + ':'))) {
          reply(failure('UNAVAILABLE', 'The generation has active uploads or unknown/running operations.'));
          return;
        }
        for (const [key] of managed) production.delete(key);
        productionGeneration = randomUUID();
        reply({ ok: true, data: { generation: productionGeneration, archivedCount: managed.length } });
        return;
      }
      if (command.name === 'production.stage') {
        if (command.session.sessionId !== sessionId) {
          reply(failure('STALE_SESSION', 'The desktop session changed.'));
          return;
        }
        pruneProductionUploads();
        const { operationId, generation, digest, index, count, session, chunk } = command;
        if (generation && generation !== productionGeneration) {
          reply(failure('INVALID_REQUEST', 'This production generation is closed. It cannot run again.'));
          return;
        }
        const key = productionKey(operationId, generation);
        if (index >= count) {
          reply(failure('INVALID_REQUEST', 'Production upload index must be less than count.'));
          return;
        }
        const existing = production.get(key);
        if (existing) {
          reply(!('purpose' in session) && sameProductionSession(existing.session, session) && digest === existing.stagedDigest
            ? { ok: true, data: { operationId, status: 'submitted' } }
            : failure('INVALID_REQUEST', 'This upload identity is already in use.'));
          return;
        }
        if (recoveryReservations.has(operationId)) {
          reply(failure('UNAVAILABLE', 'This production checkpoint is being opened. Check the original operation.'));
          return;
        }
        const prior = stagedProduction.get(key);
        if (prior && (!sameUploadSession(prior.session, session) || prior.digest !== digest || prior.count !== count)) {
          reply(failure('INVALID_REQUEST', 'The staged upload is bound to different production input.'));
          return;
        }
        if (!prior && (index !== 0 || stagedProduction.size >= STAGED_PRODUCTION_LIMIT)) {
          reply(failure('UNAVAILABLE', 'Start at chunk zero, or wait for another upload slot to clear.'));
          return;
        }
        const upload = prior ?? { session, digest, count, chunks: [], bytes: 0, expiresAt: Date.now() + STAGED_PRODUCTION_TTL_MS };
        const parts = [chunk, ...continuation].map(part => Buffer.from(part, 'base64'));
        const additional = parts.slice(Math.max(0, upload.chunks.length - index));
        const total = additional.reduce((bytes, part) => bytes + part.length, upload.bytes);
        if (index > upload.chunks.length || total > STAGED_PRODUCTION_MAX_BYTES ||
            parts.some((part, i) => index + i < upload.chunks.length && !upload.chunks[index + i]!.equals(part))) {
          reply(failure('INVALID_REQUEST', 'Chunk is out of order, conflicts with a previous chunk, or exceeds the upload size limit.'));
          return;
        }
        if (additional.length) {
          upload.chunks.push(...additional);
          upload.bytes = total;
          stagedProduction.set(key, upload);
        }
        reply({ ok: true, data: { operationId, received: upload.chunks.length, count,
          status: upload.chunks.length === count ? 'ready' : 'uploading' } });
        return;
      }
      if (command.name === 'production.status' && command.receiptMode &&
          (command.unit || command.compare)) {
        reply(failure('INVALID_REQUEST', 'Receipt mode applies to the production status or feedback summary; request unit detail or comparison separately.'));
        return;
      }
      if (command.name === 'production.resume' || command.name === 'production.submit' || command.name === 'edit.submit' ||
          command.name === 'production.status' || command.name === 'production.reconcile' || command.name === 'production.cancel') {
        if (command.session.sessionId !== sessionId) {
          reply(failure('STALE_SESSION', 'The requested desktop session is no longer active.'));
          return;
        }
        const { operationId } = command;
        const live = production.get(productionKey(operationId, 'generation' in command ? command.generation : undefined));
        const sameLive = live && sameProductionSession(live.session, command.session);
        const durableSubmit = command.name === 'production.submit' && command.durable;
        if (durableSubmit && Object.keys(command).some(key => !['name', 'session', 'expectedRevision', 'operationId', 'durable', 'script'].includes(key))) {
          reply(failure('INVALID_REQUEST', 'Put all input choices inside the original durable units.'));
          return;
        }
        if (durableSubmit && live && (!sameLive || !live.recovery)) {
          // A settled non-durable receipt is still the sole owner of its ID.
          // Changing persistence mode is not authorization to start it again.
          reply(failure(sameLive ? 'INVALID_REQUEST' : 'NOT_FOUND', 'This operation already owns a receipt. Read its original status.'));
          return;
        }
        const start = durableSubmit || command.name === 'production.resume';
        const historical = (command.name === 'production.status' || command.name === 'production.reconcile' || command.name === 'production.cancel') &&
          (!sameLive || command.name === 'production.cancel' && live.recovery && live.result);
        const submitted = (command.name === 'production.submit' || command.name === 'edit.submit') && !sameLive;
        const reserved = start || submitted || (historical && command.name === 'production.cancel');
        if ((reserved || historical) && recoveryReservations.has(operationId)) {
          reply(failure('UNAVAILABLE', 'This production checkpoint is being opened. Check the original operation.'));
          return;
        }
        // Start/legacy submission races on the same identity are serialized
        // before any read of the durable owner, not after inspecting the file.
        if (reserved) recoveryReservations.add(operationId);
        let journal: ProductionRecoveryJournal | null = null;
        try {
          if (start || historical || submitted) journal = await recoveryStore.read(operationId);
        } catch {
          recoveryReservations.delete(operationId);
          reply(failure('UNAVAILABLE', 'The production checkpoint cannot be read. Do not resend the original operation.'));
          return;
        }
        if (durableSubmit && sameLive && journal) {
          const signature = createHash('sha256').update(JSON.stringify([command.name, command.session, command.expectedRevision, command.script])).digest('hex');
          recoveryReservations.delete(operationId);
          reply(journal.signature === signature ? describeProduction(operationId, live)
            : failure('INVALID_REQUEST', 'This operationId is already bound to different production input.'));
          return;
        }
        const recovering = (historical && journal) || start;
        if (recovering) {
          if (!readyWindow || status === null || live && !live.result) {
            recoveryReservations.delete(operationId);
            reply(failure('UNAVAILABLE', 'The current editor or production operation is not ready.'));
            return;
          }
          if ((start && 'generation' in command && command.generation) || (!journal && command.name !== 'production.submit')) {
            recoveryReservations.delete(operationId);
            reply(failure('INVALID_REQUEST', 'Use an original durable operation without a session generation.'));
            return;
          }
          const submittedPlan = !journal && command.name === 'production.submit' ? readProductionInput(command) : undefined;
          if (submittedPlan && !submittedPlan.ok) {
            recoveryReservations.delete(operationId);
            reply(submittedPlan);
            return;
          }
          const expectedRevision = start && 'expectedRevision' in command ? command.expectedRevision : undefined;
          readObservationScope(readyWindow, command.session, expectedRevision, scope => {
            void (async () => {
              try {
                if (!scope.ok) { reply(scope); return; }
                const plan = journal?.plan ?? submittedPlan?.input ?? null;
                const units = plan && typeof plan !== 'string' && 'units' in plan ? orderedProductionUnits(plan.units) : null;
                if (!units || units.some(unit => !('script' in unit || 'revise' in unit || 'saveCopy' in unit || 'exportMedia' in unit))) {
                  reply(failure('INVALID_REQUEST', 'Durable production accepts native script, revision, copy and export units only.'));
                  return;
                }
                const evidence = journal ? await readRestartEvidence(journal, scope.root, command.session.projectId) : null;
                if (journal && !evidence) { reply(failure('NOT_FOUND', 'The checkpoint belongs to a different Project or root.')); return; }
                if (command.name === 'production.status' || command.name === 'production.reconcile') {
                  if (command.name === 'production.status' && (command.unit || command.view)) {
                    reply(failure('INVALID_REQUEST', 'Read the durable operation summary after reopening.'));
                  } else reply({ ok: true, data: command.name === 'production.status'
                    ? viewRestartStatus(evidence!.data, command.session, command.receiptMode) : evidence!.data });
                  return;
                }
                if (command.name === 'production.cancel') {
                  journal!.status = 'cancelled';
                  await recoveryStore.write(journal!);
                  reply({ ok: true, data: { ...evidence!.data, status: 'cancelled', eligible: [], conditional: [] } });
                  return;
                }
                if (journal && command.name !== 'production.resume') {
                  reply(failure('INVALID_REQUEST', 'This operation already has a durable plan. Read it or explicitly resume its outstanding units.'));
                  return;
                }
                if (status === null || production.size >= PRODUCTION_RECEIPT_LIMIT ||
                    [...production.values()].some(job => job !== live && !job.result)) {
                  reply(failure('UNAVAILABLE', 'Another production operation is still active or the editor is closing.'));
                  return;
                }
                if (command.name === 'production.resume' && (scope.dirty || !evidence?.data.eligible.length)) {
                  reply(failure('UNAVAILABLE', scope.dirty
                    ? 'Save the current Project before resuming from the original saved evidence.'
                    : 'Nothing is proven eligible to continue. Check the original operation; no write was repeated.'));
                  return;
                }
                if (command.name === 'production.resume' && journal?.portableClaim) {
                  const projects = options.seriesTemplates?.projects;
                  if (!projects) { reply(failure('UNAVAILABLE', 'Portable claim verification is unavailable.')); return; }
                  await verifyPortableClaimResume(projects, scope.root, journal);
                }
                let recoveredSteps: Map<string, ProductionStepReceipt> | undefined = evidence?.steps;
                if (!journal && command.name === 'production.submit') {
                  // A disk save can still contain another take even when the
                  // desktop request names a valid open instance and revision.
                  const liveSnapshot = units.some(unit => 'revise' in unit)
                    ? options.readLiveProjectSnapshot?.(scope.root) : undefined;
                  const baseline = liveSnapshot?.project.id === command.session.projectId &&
                    liveSnapshot.openInstanceId === command.session.instanceId &&
                    liveSnapshot.revision === command.expectedRevision ? liveSnapshot.project : undefined;
                  journal = { version: 1, operationId, root: await productionRoot(scope.root), projectId: command.session.projectId,
                    signature: createHash('sha256').update(JSON.stringify([command.name, command.session, command.expectedRevision, command.script])).digest('hex'),
                    baseRevision: command.expectedRevision, plan: { units }, status: 'active',
                    units: units.map(unit => {
                      const baselineDigest = baseline && 'revise' in unit ? productionRevisionBaseline(baseline, unit.revise) : undefined;
                      const takeOwner = baseline && 'revise' in unit ? productionRevisionTakeOwner(baseline, unit.revise) : undefined;
                      return { id: unit.id, state: 'pending', ...(baselineDigest ? { baselineDigest } : {}),
                        ...(takeOwner !== undefined ? { takeOwner } : {}) };
                    }) };
                  for (const [index, unit] of units.entries()) {
                    if ('revise' in unit && !journal.units[index]?.baselineDigest) {
                      recoveredSteps ??= new Map();
                      recoveredSteps.set(unit.id, { id: unit.id, status: 'blocked',
                        message: 'The original editor target could not be verified. Check the target before starting a new operation for this unit.' });
                    }
                  }
                }
                if (!journal || expectedRevision === undefined) throw Error('Missing authorized production scope.');
                journal.status = 'active';
                const job: ProductionReceipt = { signature: journal.signature, session: command.session, revision: expectedRevision,
                  submittedAt: performance.now(), recovery: journal, recoveredSteps,
                  stagedDigest: submittedPlan?.stagedDigest,
                  ...(evidence && { resumeEligible: new Set(evidence.data.eligible) }) };
                production.set(productionKey(operationId), job);
                try { await recoveryStore.write(journal); }
                catch (error) { production.delete(productionKey(operationId)); throw error; }
                if (submittedPlan?.stagedDigest) stagedProduction.delete(productionKey(operationId));
                if (status === null) return;
                runProductionUnits(readyWindow, operationId, units, job);
                reply(describeProduction(operationId, job));
              } catch {
                reply(failure('UNAVAILABLE', 'The original checkpoint or saved Project could not be verified. No unproven unit was replayed.'));
              } finally {
                recoveryReservations.delete(operationId);
              }
            })();
          }, submittedPlan?.ok === true && typeof submittedPlan.input !== 'string' && 'units' in submittedPlan.input &&
            submittedPlan.input.units.some(unit => 'revise' in unit));
          return;
        }
        if (reserved) recoveryReservations.delete(operationId);
        if (journal && submitted) {
          reply(failure('INVALID_REQUEST', 'This operation already has a durable plan. Use status/reconcile and explicitly resume outstanding units.'));
          return;
        }
      }
      if (command.name === 'edit.submit' || command.name === 'production.submit' || command.name === 'production.status' || command.name === 'production.cancel' || command.name === 'production.reconcile') {
        if (command.session.sessionId !== sessionId) {
          reply(failure('STALE_SESSION', 'The requested desktop session is no longer active.'));
          return;
        }
        if (command.generation && command.generation !== productionGeneration) {
          reply(failure('INVALID_REQUEST', 'This production generation is closed. It cannot run again.'));
          return;
        }
        const key = productionKey(command.operationId, command.generation);
        const prior = production.get(key);
        if (prior && !sameProductionSession(prior.session, command.session)) {
          reply(failure('NOT_FOUND', 'Production receipt not found in this Project instance.'));
          return;
        }
        if (command.name === 'production.reconcile') {
          if (!prior) { reply(failure('NOT_FOUND', 'Production receipt not found.')); return; }
          const original = prior.result;
          const proof = prior.write;
          const operationId = command.operationId;
          const describe = () => describeProduction(operationId, prior);
          if (!original || original.ok || !original.outcomeUnknown || !proof) { reply(describe()); return; }
          const settle = (settled: DesktopAutomationResult | undefined) => {
            if (prior.result !== original || prior.write !== proof || !settled || (!settled.ok && settled.outcomeUnknown)) return describe();
            if (proof.kind === 'batch' && !isDirectBatchReceipt(settled, proof.revision)) return describe();
            if (settled.ok && (settled.data.revision !== proof.revision && settled.data.revision !== proof.revision + 1 ||
              (proof.kind === 'asset.import' || proof.kind === 'fla.raster.import') && settled.data.editorSynced !== true)) return describe();
            // No currently running/blocked dependent unit is dispatched by a read of this receipt.
            const unit = proof.unit;
            const step = unit ? prior.steps?.find(item => item.id === unit.id && item.status === 'unknown') : undefined;
            if (unit && !step) return describe();
            if (unit && step) {
              if (settled.ok) {
                recordProductionUnit(prior, unit, step, settled, settled.data.revision as number);
                if (proof.kind === 'director-revision') attachDirectorSummary(step, proof.unit.directorShotId, settled);
              }
              else {
                step.status = 'failed';
                step.code = settled.code;
                step.message = settled.message;
              }
            }
            const savedPlan = prior.recovery?.plan;
            const originalUnit = unit && savedPlan && typeof savedPlan !== 'string' ? savedPlan.units.find(item => item.id === unit.id) : undefined;
            if (originalUnit && step && prior.recovery?.status !== 'cancelled') {
              void settleRecoveryUnit(prior, originalUnit, step, settled, proof.revision).catch(() => undefined);
            }
            prior.result = prior.steps?.some(entry => entry.status === 'succeeded' || entry.status === 'partial')
              ? { ok: true, data: { hasIssues: prior.steps.some(entry => entry.status !== 'succeeded'),
                revision: Math.max(prior.revision, ...prior.steps.map(entry => entry.revision ?? prior.revision)) } }
              : step?.status === 'failed' && settled.ok
                ? failure(step.code ?? 'COMMAND_FAILED', step.message ?? 'No production unit succeeded. Inspect the unit receipts.')
                : settled;
            productions.changed();
            return describe();
          };
          if ('jobId' in proof) {
            const output = options.exportJobs?.inspect({ name: 'job.status', jobId: proof.jobId });
            reply(settle(output ? readFormalOutput(proof, prior, output) : undefined));
            return;
          }
          if (proof.kind === 'director-revision') {
            // A director revision cannot be inferred from an equal disk value or another session.
            // Only the original authenticated Renderer acknowledgement is accepted.
            if (proof.late) void settleDirectorWrite(prior, proof, proof.late).then(result => reply(settle(result)));
            else reply(describe());
            return;
          }
          if (proof.late) { reply(settle(proof.late)); return; }
          if (!readyWindow || proof.senderId !== readyWindow.webContents.id) { reply(describe()); return; }
          dispatch(readyWindow, command, 18_000, observed => {
            const check = observed.ok ? DesktopAutomationResultSchema.safeParse(observed.data.receipt) : undefined;
            return settle(check?.success ? check.data : undefined);
          }, undefined, proof.requestId);
          return;
        }
        if (command.name === 'production.status' || command.name === 'production.cancel') {
          if (command.name === 'production.cancel' && prior && !prior.result) {
            if (!prior.steps) {
              reply(failure('UNAVAILABLE', 'A single atomic Project transaction cannot be stopped after dispatch.'));
              return;
            }
            prior.cancelRequested = true;
            productions.changed();
            if (prior.recovery) {
              prior.recovery.status = 'cancelled';
              try { await recoveryStore.write(prior.recovery); }
              catch {
                reply(failure('UNAVAILABLE', 'Stop was requested, but its durable checkpoint could not be saved.'));
                return;
              }
            }
            if (prior.activeExport) options.exportJobs?.inspect({ name: 'job.cancel', jobId: prior.activeExport.jobId });
            if (prior.activeImportRequestId && pending.get(prior.activeImportRequestId)?.fileCommand) {
              complete(prior.activeImportRequestId, failure('COMMAND_FAILED', 'Media import was cancelled before the file grant was used.'));
            }
          }
          if (command.name === 'production.status' && command.compare && (command.view !== 'feedback' || command.unit)) {
            reply(failure('INVALID_REQUEST', 'Feedback comparison requires view feedback, without a unit detail.'));
            return;
          }
          if (command.name === 'production.status' && command.view === 'feedback') {
            if (!prior) { reply(failure('NOT_FOUND', 'Production receipt not found in this desktop session.')); return; }
            if (command.unit) { reply(failure('INVALID_REQUEST', 'Request the operation feedback and a unit detail separately.')); return; }
            const status = describeProduction(command.operationId, prior);
            if (!status.ok) { reply(status); return; }
            if (command.compare) {
              if (command.compare.operationId === command.operationId) {
                reply(failure('INVALID_REQUEST', 'Choose two distinct operations to compare.'));
                return;
              }
              const earlier = production.get(productionKey(command.compare.operationId, command.generation));
              if (!earlier || !sameProductionSession(earlier.session, command.session)) {
                reply(failure('NOT_FOUND', 'Comparison receipt not found in this Project instance.'));
                return;
              }
              const before = describeProduction(command.compare.operationId, earlier);
              if (!before.ok) { reply(before); return; }
              const exportStats = z.object({ elapsedMs: z.number().nonnegative().optional(),
                renderedFrames: z.number().int().nonnegative().optional(), encoderInputFrames: z.number().int().nonnegative().optional(),
                encodedReuseFrames: z.number().int().nonnegative().optional() });
              const evidence = (receipt: ProductionReceipt, operationStatus: unknown) => ({
                status: operationStatus, steps: (receipt.steps ?? []).map(({ id, status: stepStatus }) => ({ id, status: stepStatus })),
                copyReceiptObservedMs: receipt.copyReceiptObservedMs, audioReceiptObservedMs: receipt.audioReceiptObservedMs,
                verifiedMediaCount: [...receipt.unitDetails?.values() ?? []].flat()
                  .filter(row => row.kind === 'media-export' && row.verification === 'formal-media-probe').length,
                exports: (receipt.steps ?? []).flatMap(step => {
                  if (!step.exportJobId) return [];
                  const native = options.exportJobs?.inspect({ name: 'job.status', jobId: step.exportJobId });
                  if (!native?.ok || native.data.status !== 'completed' || native.data.jobId !== step.exportJobId ||
                      native.data.projectId !== receipt.session.projectId || native.data.instanceId !== receipt.session.instanceId ||
                      native.data.revision !== step.revision) return [];
                  const stats = exportStats.safeParse(native.data.exportStats);
                  return stats.success ? [{ jobId: step.exportJobId, ...stats.data }] : [];
                }),
              });
              reply({ ok: true, data: { operationId: command.operationId, earlierOperationId: command.compare.operationId, draftOnly: true,
                comparison: compareProductionFeedback(evidence(earlier, before.data.status), evidence(prior, status.data.status), command.compare) } });
              return;
            }
            const steps = prior.steps ?? [];
            const issues = steps.filter(step => step.status !== 'succeeded' && step.status !== 'running').map(step => ({
              unitId: step.id, status: step.status, ...(step.code ? { code: step.code } : {}),
              ...(step.dependency ? { dependency: step.dependency } : {}),
              ...(step.message ? { observed: step.message.slice(0, 350) } : {}),
              next: step.status === 'unknown' ? 'reconcile-original-operation' : step.status === 'blocked' ? 'read-dependency-receipt' : 'inspect-unit-receipt',
            }));
            const media = steps.flatMap(step => {
              const rows = prior.unitDetails?.get(step.id) ?? [];
              return rows.filter(row => row.kind === 'media-export').map(row => ({
                unitId: step.id, verification: row.verification,
                ...(typeof row.audioPresent === 'boolean' ? { audioPresent: row.audioPresent } : {}),
              }));
            });
            const feedback = { operationId: command.operationId, draftOnly: true, status: status.data.status,
              scope: 'this-operation', unitCount: steps.length, succeededUnitCount: steps.filter(step => step.status === 'succeeded').length,
              issues, media, timingEvidence: 'not-recorded', ownerQualityEvidence: 'not-recorded',
              ...(!steps.length && prior.result && !prior.result.ok ? { operationFailure: prior.result.code } : {}),
              ...(issues.some(issue => issue.next === 'reconcile-original-operation') ? { candidateQuestion: 'Can the original result be verified without repeating the write?' } : {}),
            };
            reply({ ok: true, data: projectReceiptView(feedback, command.receiptMode, {
              brief: () => ({ ...feedback, nextAction: { name: 'production.status', operationId: command.operationId,
                session: command.session, generation: command.generation, view: 'feedback', receiptMode: 'detailed' } }),
              evidenceSummary: () => ({ units: steps.map(({ id, status: unitStatus, revision, shotIds, detailCount, code, dependency,
                observationJobId, exportJobId, copyJobId, directorReviewId }) =>
                ({ id, status: unitStatus, revision, shotIds, detailCount, code, dependency, observationJobId, exportJobId, copyJobId, directorReviewId })),
                verifiedMediaCount: media.filter(row => row.verification === 'formal-media-probe').length }),
              diagnosticData: () => ({ ...feedback, issues: issues.map(({ observed, ...issue }) =>
                ({ ...issue, ...(observed !== undefined && { observedWithheld: true }) })),
                nextAction: { name: 'production.status', operationId: command.operationId,
                  session: command.session, generation: command.generation, view: 'feedback', receiptMode: 'standard' } }),
              evidenceChecks: () => ({ operationResult: !prior.result ? 'not-settled' : status.data.status,
                unitDetails: prior.unitDetails ? 'recorded' : 'not-recorded', ownerQuality: 'not-recorded', timing: 'not-recorded' }),
            }) });
            return;
          }
          if (command.name === 'production.status' && command.unit) {
            const { id, offset = 0, limit = 25 } = command.unit;
            const step = prior?.steps?.find(item => item.id === id);
            if (!step) {
              reply(failure('NOT_FOUND', 'This unit has not been dispatched or is not part of this production receipt.'));
              return;
            }
            const rows = prior?.unitDetails?.get(id) ?? [];
            reply({ ok: true, data: { operationId: command.operationId, step,
              offset, total: rows.length, nextOffset: offset + limit < rows.length ? offset + limit : null,
              items: rows.slice(offset, offset + limit) } });
            return;
          }
          reply(prior ? command.name === 'production.status'
            ? viewProductionStatus(command.operationId, prior, command.receiptMode)
            : describeProduction(command.operationId, prior)
            : failure('NOT_FOUND', 'Production receipt not found in this desktop session.'));
          return;
        }
        const { operationId, generation, name, ...params } = command;
        const signature = createHash('sha256').update(JSON.stringify([name, params])).digest('hex');
        if (prior) {
          reply(prior.signature === signature ? describeProduction(operationId, prior)
            : failure('INVALID_REQUEST', 'This operationId is already bound to different production input.'));
          return;
        }
        if (!readyWindow) {
          reply(failure('UNAVAILABLE', 'The desktop editor window is unavailable.'));
          return;
        }
        if ([...production.values()].some(job => !job.result ||
          (sameProductionSession(job.session, command.session) && !job.result.ok && job.result.outcomeUnknown))) {
          reply(failure('UNAVAILABLE', 'An earlier production operation is still running or must be resolved.'));
          return;
        }
        if ([...production.values()].filter(job => job.generation === generation).length >= PRODUCTION_RECEIPT_LIMIT) {
          reply(failure('UNAVAILABLE', generation
            ? 'Production receipt capacity reached. Archive the settled generation before creating another.'
            : 'Legacy receipt capacity reached. Use production.archive to start an explicit generation.'));
          return;
        }
        if (command.name === 'edit.submit') {
          pruneProductionUploads();
          if (stagedProduction.has(key)) {
            reply(failure('INVALID_REQUEST', 'This operationId already belongs to a staged script.'));
            return;
          }
          const receipt: ProductionReceipt = { signature, generation, session: command.session, revision: command.expectedRevision, submittedAt: performance.now() };
          production.set(key, receipt);
          runProduction(readyWindow, operationId, { name: 'batch', session: command.session,
            expectedRevision: command.expectedRevision, operations: command.operations }, receipt, value => {
            receipt.result = value.ok && !isDirectBatchReceipt(value, command.expectedRevision)
              ? { ok: false, code: 'COMMAND_FAILED', outcomeUnknown: true,
                message: 'The editor did not return a valid batch receipt. Reconcile the original operation.' }
              : value;
            productions.changed();
          });
          reply(describeProduction(operationId, receipt));
          return;
        }
        const decoded = readProductionInput(command);
        if (!decoded.ok) { reply(decoded); return; }
        const { input, stagedDigest } = decoded;
        if (typeof input !== 'string' && Object.entries(params).some(([key, value]) =>
          !['session', 'expectedRevision', 'script'].includes(key) && value !== undefined)) {
          reply(failure('INVALID_REQUEST', 'A multi-unit script only accepts options within its units.'));
          return;
        }
        const units = typeof input !== 'string' ? orderedProductionUnits(input.units) : undefined;
        if (units === null) {
          reply(failure('INVALID_REQUEST', 'Production units have repeated IDs, unknown dependencies or Shot aliases, or a cycle.'));
          return;
        }
        const receipt: ProductionReceipt = { signature, generation, session: command.session, revision: command.expectedRevision, stagedDigest, submittedAt: performance.now() };
        production.set(key, receipt);
        if (stagedDigest) stagedProduction.delete(key);
        if (typeof input === 'string') {
          const scriptCommand: ScriptApplyCommand = { ...params, script: input, name: 'script.apply' };
          runProduction(readyWindow, operationId, scriptCommand, receipt, value => { receipt.result = value; productions.changed(); });
        } else if (units) runProductionUnits(readyWindow, operationId, units, receipt);
        reply(describeProduction(operationId, receipt));
        return;
      }
      if (command.name === 'capabilities' || command.name === 'help') {
        const available = (name: string) => isJobControl(name) ? Boolean(options.exportJobs || options.frameObservation || options.exportQueue)
          : name === 'observe.frames' ? Boolean(options.frameObservation)
          : name === 'export.enqueue' || name === 'export.deliver' || sessionExport(name)
          ? Boolean(options.exportQueue) : Boolean(options.exportJobs);
        const availabilityScope = 'command-entry'; // Inputs, targets and revision are still checked at execution.
        let library: { scope: string; visual: Awaited<ReturnType<typeof visualSearch.status>> } | undefined;
        const currentCommand = (name: string, context: EditorAvailability) => {
          if (name === 'project.open' && !readyWindow && options.ensureEpisodeSession &&
              options.allowWindowlessSeriesDelivery?.()) return {
            name, category: 'lifecycle', requiresProject: false, requiresEditor: false, registered: true,
            availability: { status: 'conditional', reason: 'EXPLICIT_INITIAL_PROJECT_OPEN_REQUIRED' },
          };
          if (name === 'episode.produce' || name === 'episode.build') return {
            name, category: 'edit', requiresProject: false, requiresEditor: false, registered: true,
            availability: options.episodeProduction ? { status: 'conditional', reason: 'AUTHORIZED_SHEET_AND_DESTINATION_REQUIRED' }
              : { status: 'blocked', reason: 'EPISODE_PRODUCTION_UNAVAILABLE' },
          };
          // Saved delivery uses the original queue in explicit episode worker
          // mode as well as from a ready editor. No active Project is required.
          if (name === 'series.production' || name === 'series.delivery') {
            const windowless = name === 'series.delivery' && options.allowWindowlessSeriesDelivery?.() === true;
            return {
              name, category: name === 'series.production' ? 'edit' : 'export', requiresProject: false,
              requiresEditor: name !== 'series.delivery', registered: true,
              availability: !(name === 'series.production' ? options.seriesProduction : options.seriesDelivery)
                ? { status: 'blocked', reason: 'SERVICE_UNAVAILABLE' }
                : !readyWindow && !windowless ? { status: 'blocked', reason: 'EDITOR_UNAVAILABLE' }
                  : { status: 'conditional', reason: 'EXPLICIT_LOCAL_SCOPE_REQUIRED' },
            };
          }
          return describeCommand(name, context, flaAvailable(name), available(name), Boolean(options.episodeProduction));
        };
        let describe: (context: EditorAvailability) => DesktopAutomationResult;
        if (command.name === 'capabilities') {
          const { prefix, category, availability, offset, limit, workflow } = command;
          const uses = workflow === undefined ? undefined : productionWorkflowRoutes[workflow];
          const narrow = workflow !== undefined || prefix !== undefined || category !== undefined || availability !== undefined ||
            offset !== undefined || limit !== undefined;
          describe = context => {
            const matches = [...commandOptions.keys()]
              .filter(name => (prefix === undefined || name.startsWith(prefix)) && (!uses || Object.hasOwn(uses, name)))
              .map(name => ({ ...currentCommand(name, context), ...(uses && { workflowUse: uses[name] }) }))
              .filter(item => (category === undefined || item.category === category) &&
                (availability === undefined || item.availability.status === availability));
            if (!narrow) return { ok: true, data: { ...identity, availabilityScope, commands: matches } };
            const start = offset ?? 0;
            const commands = matches.slice(start, start + (limit ?? 30));
            return { ok: true, data: { ...identity, availabilityScope, commands, total: matches.length,
              ...(workflow && { workflow }),
              ...(library && { library }),
              nextOffset: start + commands.length < matches.length ? start + commands.length : null } };
          };
        } else {
          const schema = commandOptions.get(command.command);
          if (!schema) {
            reply(failure('INVALID_REQUEST', 'Unknown command. Call capabilities to list this version’s commands.'));
            return;
          }
          try {
            let fixed = help.get(command.command);
            if (!fixed) {
              const examples = commandExamples(command.command, schema);
              fixed = { schema: z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any', target: 'draft-2020-12' }),
                ...(examples.length ? { examples } : {}) };
              help.set(command.command, fixed);
            }
            const productionWorkflows = Object.entries(productionWorkflowRoutes).flatMap(([workflow, uses]) =>
              Object.hasOwn(uses, command.command) ? [{ workflow, use: uses[command.command] }] : []);
            describe = context => ({ ok: true, data: { ...identity, availabilityScope, command: command.command,
              ...currentCommand(command.command, context), ...fixed,
              ...(productionWorkflows.length && { productionWorkflows }) } });
          } catch {
            reply(failure('COMMAND_FAILED', 'The command schema could not be described by this build.'));
            return;
          }
        }
        const publish = () => {
          if (!readyWindow) reply(describe(null));
          else dispatch(readyWindow, { name: 'query', target: { kind: 'project' } },
            AVAILABILITY_PROBE_TIMEOUT_MS, result => {
              const context = DesktopAutomationAvailabilityContextSchema.safeParse(result.ok ? result.data.desktopAvailability : undefined);
              return describe(context.success ? context.data : undefined);
            });
        };
        if (command.name === 'capabilities' && (command.prefix === 'library' || command.prefix?.startsWith('library.'))) {
          void visualSearch.status().then(visual => {
            library = { scope: 'explicit-roots-per-request', visual };
            publish();
          }, publish);
        } else publish();
        return;
      }
      if (command.name === 'series.delivery') {
        if (!readyWindow && !options.allowWindowlessSeriesDelivery?.()) {
          reply(failure('UNAVAILABLE', 'The desktop editor window is unavailable.')); return;
        }
        if (!options.seriesDelivery) { reply(failure('UNAVAILABLE', 'Series delivery is unavailable.')); return; }
        if (command.sessionId !== sessionId) { reply(failure('STALE_SESSION', 'Read the current desktop session.')); return; }
        void options.seriesDelivery.command(command.action).then(data => {
          if (!socket.destroyed) reply({ ok: true, data });
        }, error => {
          if (!socket.destroyed) reply(failure('COMMAND_FAILED', (error instanceof Error ? error.message : String(error)).slice(0, 1200)));
        });
        return;
      }
      if (!readyWindow) {
        reply(failure('UNAVAILABLE', 'The desktop editor window is unavailable.'));
        return;
      }
      if ((command.name === 'graphic.native.svg.inspect' || command.name === 'graphic.native.svg.import') &&
          typeof command.svg !== 'string') {
        const ref = command.svg;
        try {
          const { svg, expectedSource } = await readLibrarySvg(ref, AbortSignal.timeout(DESKTOP_AUTOMATION_TIMEOUT_MS));
          if (socket.destroyed) return;
          const resolved = command.name === 'graphic.native.svg.import'
            ? { ...command, svg, allowPartial: command.allowPartial ?? false }
            : { ...command, svg };
          dispatch(readyWindow, resolved, undefined, result => result.ok ? {
            ...result, data: { ...result.data, editableSvg: { ...ref, expectedSource } },
          } : result);
        } catch {
          reply(failure('INVALID_REQUEST', '无法读取所选 SVG，请检查文件版本或将它作为图片使用。'));
        }
        return;
      }
      if (command.name === 'source.archive') {
        const { session: requested, expectedRevision, workId, version, action } = command;
        const readScope = () => new Promise<Parameters<Parameters<typeof readObservationScope>[3]>[0]>(resolve =>
          readObservationScope(readyWindow, requested, expectedRevision, resolve));
        const scope = await readScope();
        if (!scope.ok) { reply(scope); return; }
        if (socket.destroyed) return;
        try {
          const root = canonicalFeedbackRoot(scope.root);
          const stillCurrent = async () => {
            const confirmed = await readScope();
            return !socket.destroyed && confirmed.ok && canonicalFeedbackRoot(confirmed.root) === root;
          };
          const result = await museReading({ root, projectId: requested.projectId, workId, version }, action, stillCurrent);
          reply({ ok: true, data: result });
        } catch (error) {
          reply(failure('COMMAND_FAILED', error instanceof Error && !('code' in error) ? error.message : '无法安全核对原著阅读记录。'));
        }
        return;
      }
      if (command.name === 'production.feedback-draft') {
        const { action, operationId, generation, session: requested } = command;
        const scope = await new Promise<Parameters<Parameters<typeof readObservationScope>[3]>[0]>(resolve =>
          readObservationScope(readyWindow, requested, undefined, resolve));
        if (!scope.ok) { reply(scope); return; }
        if (socket.destroyed) return;
        const projectId = requested.projectId;
        try {
          const prior = production.get(productionKey(operationId, generation));
          const source = prior?.result && sameProductionSession(prior.session, requested) ? {
            appVersion: options.appVersion, submittedRevision: prior.revision,
            unitCount: prior.steps?.length ?? 0,
            succeededUnitCount: prior.steps?.filter(step => step.status === 'succeeded').length ?? 0,
          } : undefined;
          if (action.kind === 'rank') {
            if (operationId === action.otherOperationId) { reply(failure('INVALID_REQUEST', 'Choose two distinct private drafts.')); return; }
            const drafts = await Promise.all([operationId, action.otherOperationId].map(id =>
              feedbackDrafts.get(scope.root, projectId, id, generation)));
            const confirmed = await new Promise<Parameters<Parameters<typeof readObservationScope>[3]>[0]>(resolve =>
              readObservationScope(readyWindow, requested, undefined, resolve));
            if (!confirmed.ok) { reply(confirmed); return; }
            if (confirmed.root !== scope.root) { reply(failure('STALE_SESSION', '工程路径已变化，请重新打开场记。')); return; }
            if (!drafts[0] || !drafts[1]) { reply(failure('NOT_FOUND', 'Both selected private drafts must exist.')); return; }
            reply({ ok: true, data: { draftOnly: true, ranking: rankFeedbackDrafts([drafts[0], drafts[1]], name => commandOptions.has(name)) } });
            return;
          }
          if (action.kind === 'review-publication' || action.kind === 'authorize-publication' || action.kind === 'cancel-publication') {
            const publicationScope = { root: canonicalFeedbackRoot(scope.root), projectId, operationId, generation,
              sessionId: requested.sessionId, instanceId: requested.instanceId };
            try {
              if (action.kind === 'cancel-publication') {
                reply({ ok: true, data: feedbackPublication.cancel(publicationScope, action.reviewId) }); return;
              }
              const draft = await feedbackDrafts.get(publicationScope.root, projectId, operationId, generation);
              if (!draft || action.kind === 'review-publication' && draft.version !== action.expectedVersion) {
                reply(failure('REVISION_CONFLICT', '请重新打开并保存当前私稿版本。')); return;
              }
              const sameEditor = async () => {
                const confirmed = await new Promise<Parameters<Parameters<typeof readObservationScope>[3]>[0]>(resolve =>
                  readObservationScope(readyWindow, requested, undefined, resolve));
                return !socket.destroyed && confirmed.ok && canonicalFeedbackRoot(confirmed.root) === publicationScope.root;
              };
              const result = action.kind === 'review-publication'
                ? await feedbackPublication.review(publicationScope, draft, action.proposal, async () => {
                  const latest = await feedbackDrafts.get(publicationScope.root, projectId, operationId, generation);
                  return latest?.version === draft.version && await sameEditor();
                })
                : await feedbackDrafts.withVersion(publicationScope.root, projectId, operationId, generation, draft.version,
                  current => feedbackPublication.authorize(publicationScope, current, action.reviewId, action.proposal, sameEditor));
              reply({ ok: true, data: result }); return;
            } catch (error) {
              reply(failure('COMMAND_FAILED', error instanceof Error ? error.message : '公开操作无法核对。')); return;
            }
          }
          const draft = action.kind === 'open' ? await feedbackDrafts.get(scope.root, projectId, operationId, generation)
            : await feedbackDrafts.save(scope.root, projectId, operationId, generation, action.expectedVersion, action.fields, source);
          const confirmed = await new Promise<Parameters<Parameters<typeof readObservationScope>[3]>[0]>(resolve =>
            readObservationScope(readyWindow, requested, undefined, resolve));
          if (!confirmed.ok) { reply(confirmed); return; }
          if (confirmed.root !== scope.root) { reply(failure('STALE_SESSION', '工程路径已变化，请重新打开场记。')); return; }
          if (draft === 'conflict') reply(failure('REVISION_CONFLICT', '私稿已更新，请重新打开后再保存。'));
          else if (!draft) reply(failure('NOT_FOUND', '没有可回访的本机私稿或已结束的正式制作回执。'));
          else reply({ ok: true, data: { draftOnly: true, draft, preview: feedbackDraftPreview(draft) } });
        } catch {
          reply(failure('COMMAND_FAILED', '无法安全读取或保存本机制作私稿。'));
        }
        return;
      }
      if (command.name === 'effects.foot-contact.reference') {
        const service = options.referenceFootContacts;
        if (!service) reply(failure('UNAVAILABLE', '本地参考动作分析不可用。'));
        else authorizeProject(readyWindow, command.session, command.expectedRevision, async root => {
          const expected = () => {
            const snapshot = service.snapshot(root);
            return snapshot?.openInstanceId === command.session.instanceId && snapshot.project.id === command.session.projectId &&
              snapshot.revision === command.expectedRevision ? snapshot : undefined;
          };
          const snapshot = expected();
          if (!snapshot) return failure('REVISION_CONFLICT', '重新查询工程修订后再分析。');
          const shot = snapshot.project.shots.find(row => row.id === command.shotId);
          const asset = snapshot.project.assets.find(row => row.id === command.assetId);
          if (!shot?.layers.some(layer => layer.id === command.layerId && layer.source.kind === 'character') || asset?.kind !== 'video') {
            return failure('NOT_FOUND', '找不到所选角色或已导入的参考视频。');
          }
          const controller = new AbortController();
          const cancel = () => controller.abort();
          socket.once('close', cancel);
          const timeout = AbortSignal.timeout(16_000);
          try {
            const observed = await service.analyze({ projectRoot: root, asset, firstFrame: command.firstFrame, lastFrame: command.lastFrame, shoeAnchors: command.shoeAnchors, anchors: command.anchors,
              signal: AbortSignal.any([controller.signal, timeout]) });
            if (!expected()) return failure('REVISION_CONFLICT', '分析期间工程已变化，未修改工程。');
            return { ok: true, data: { command: command.name, shotId: shot.id, layerId: command.layerId, ...observed } };
          } catch (error) {
            return timeout.aborted ? failure('TIMEOUT', '分析未能及时完成，请缩短参考范围。')
              : failure('COMMAND_FAILED', error instanceof Error ? error.message : '无法完成本地参考分析。');
          } finally {
            socket.removeListener('close', cancel);
          }
        });
        return;
      }
      if (command.name === 'export.enqueue' || command.name === 'export.deliver') {
        const queue = options.exportQueue;
        if (!queue) reply(failure('UNAVAILABLE', 'The local export queue is unavailable.'));
        else authorizeProject(readyWindow, command.session, command.expectedRevision, async root => {
          const snapshot = queue.snapshot(root);
          if (!snapshot || snapshot.openInstanceId !== command.session.instanceId || snapshot.project.id !== command.session.projectId) {
            return failure('STALE_SESSION', 'The active Project instance changed.');
          }
          if (snapshot.revision !== command.expectedRevision) return failure('REVISION_CONFLICT', 'Query the current Project revision.');
          try {
            if (command.name === 'export.deliver') {
              return { ok: true, data: await queue.worker.submitMany(root, snapshot, command.items) };
            }
            const { jobId, target, outputPath, cameraMode, startPaused, edition, purpose } = command;
            const data = await queue.worker.submit(root, snapshot, { jobId, target, outputPath, cameraMode, startPaused, edition, purpose });
            return { ok: true, data };
          } catch (error) { return queueFailure(error); }
        });
        return;
      }
      if (command.name === 'export.idle') {
        const idle = options.idleRenderer;
        if (!idle) reply(failure('UNAVAILABLE', 'Idle render is unavailable.'));
        else authorizeProject(readyWindow, command.session, command.expectedRevision,
          root => ({ ok: true, data: idle.command({ root, projectId: command.session.projectId,
            instanceId: command.session.instanceId, revision: command.expectedRevision }, command.action) }));
        return;
      }
      // Frame observation uses the renderer lease; admitting it isn't a
      // blanket cancellation of frozen idle work (geometry needs no renderer).
      if (command.name === 'export.prepare' || command.name === 'observe.clip') {
        options.idleRenderer?.activity();
      }
      if (command.name === 'review.mark.occlusion-note' && command.observation) {
        if (!readyWindow) { reply(failure('UNAVAILABLE', '正式工程窗口不可用。')); return; }
        const { observation, ...note } = command;
        readObservationScope(readyWindow, note.session, note.expectedRevision, scoped => {
          if (!scoped.ok) { reply(scoped); return; }
          void (async () => {
            const read = options.frameObservation?.readOcclusionPicture;
            if (!read) { reply(failure('UNAVAILABLE', '真实遮挡留档不可用。')); return; }
            const result = await read(observation.jobId, scoped.root, note.session, note.expectedRevision,
              observation.candidateId, observation.candidateVersion, observation.frameIndex, note.purpose === 'problem');
            if (!result.ok) { reply(result); return; }
            const retainedPicture = OcclusionPictureReferenceSchema.parse(result.data);
            readObservationScope(readyWindow, note.session, note.expectedRevision, current => {
              if (!current.ok) { reply(current); return; }
              if (socket.destroyed) return;
              if (!sameDeliveryDestination(current.root, scoped.root)) { reply(failure('STALE_SESSION', '工程已切换。')); return; }
              dispatch(readyWindow, { ...note, name: 'review.mark.occlusion-note.verified', retainedPicture });
            });
          })().catch(error => { if (!socket.destroyed) reply(failure('COMMAND_FAILED', error instanceof Error ? error.message : '遮挡核验失败。')); });
        });
        return;
      }
      if (command.name === 'rehearsal.frame.summary') {
        const summarize = options.frameObservation?.summarizeRehearsalFrames;
        if (!summarize) reply(failure('UNAVAILABLE', 'Rehearsal frame summaries are unavailable.'));
        else authorizeProject(readyWindow, command.session, command.expectedRevision, root => summarize(command, root));
        return;
      }
      if (command.name === 'rehearsal.frame.read') {
        const read = options.frameObservation?.readRehearsalFrame;
        if (!read) reply(failure('UNAVAILABLE', 'Retained rehearsal frame reading is unavailable.'));
        else authorizeProject(readyWindow, command.session, command.expectedRevision, async root => {
          const result = await read(command, root);
          if (!result.ok) return result;
          // A Project may have switched while the file handle was open.
          // Check the active editor again before releasing any bytes.
          return new Promise<DesktopAutomationResult>(resolve => readObservationScope(readyWindow, command.session,
            command.expectedRevision, scope => resolve(!scope.ok ? scope
              : sameDeliveryDestination(scope.root, root) ? result : failure('STALE_SESSION', 'The active Project has changed.'))));
        });
        return;
      }
      if (command.name === 'observe.frames') {
        const frames = options.frameObservation;
        if (!frames) reply(failure('UNAVAILABLE', 'Formal frame observation is unavailable.'));
        else authorizeProject(readyWindow, command.session, command.expectedRevision, root => {
          if (options.exportJobs?.has(command.jobId)) return failure('INVALID_REQUEST', 'This jobId belongs to another command.');
          if (command.storyboard) {
            if (!frames.requestStoryboard) return failure('UNAVAILABLE', 'Batch storyboard unavailable.');
            socket.setTimeout(91_000);
            return frames.requestStoryboard(command, root, () => !socket.destroyed && !readyWindow.isDestroyed(),
              () => new Promise(resolve => readObservationScope(readyWindow, command.session, command.expectedRevision, scope =>
                resolve(!scope.ok ? scope : scope.root === root ? undefined : failure('STALE_SESSION', 'The storyboard Project changed.')))),
              async focus => {
                const directory = await repairBudget.locate({ root, projectId: command.session.projectId, shotId: focus.shotId,
                  markerId: focus.expressionEventId, faceOccurrence: focus.occurrence?.occurrenceId ?? 'source',
                  faceSequenceId: focus.occurrence?.sequenceId });
                if (unconfirmedRepairStops.has(directory)) throw new Error('试修状态待核对。');
                return repairBudget.read(directory);
              });
          }
          return frames.request(command, root);
        });
        return;
      }
      if (command.name === 'series.production') {
        if (!options.seriesProduction) { reply(failure('UNAVAILABLE', 'Series production is unavailable.')); return; }
        if (command.sessionId !== sessionId) { reply(failure('STALE_SESSION', 'Read the current desktop session.')); return; }
        void options.seriesProduction.command(command.action).then(data => {
          if (!socket.destroyed) reply({ ok: true, data });
        }, error => {
          if (!socket.destroyed) reply(failure('COMMAND_FAILED', (error instanceof Error ? error.message : String(error)).slice(0, 1200)));
        });
        return;
      }
      if (command.name === 'project.handoff') {
        const service = options.seriesTemplates?.projects;
        if (!service) { reply(failure('UNAVAILABLE', 'Local project handoff is unavailable.')); return; }
        if (command.sessionId !== sessionId) { reply(failure('STALE_SESSION', 'Read the current desktop session.')); return; }
        const { action } = command;
        if (action.kind === 'claim-unit') {
          void runPortableClaim(service, action).then(result => { if (!socket.destroyed) reply(result); });
          return;
        }
        const work = runPortableHandoff(service, action);
        void work.then(data => { if (!socket.destroyed) reply({ ok: true, data }); },
          () => { if (!socket.destroyed) reply(failure('COMMAND_FAILED', 'Package bytes, manifest, or destination could not be verified. No existing project was replaced.')); });
        return;
      }
      if (command.name === 'series.template') {
        const service = options.seriesTemplates, { action } = command;
        if (!service) { reply(failure('UNAVAILABLE', 'Series templates are unavailable.')); return; }
        if (command.sessionId !== sessionId) { reply(failure('STALE_SESSION', 'Read the current desktop session.')); return; }
        const perform = async (root?: string): Promise<DesktopAutomationResult> => {
          try {
            if (action.kind === 'preview' || action.kind === 'save') {
              const snapshot = root && service.snapshot(root);
              if (!snapshot || snapshot.revision !== action.expectedRevision || snapshot.project.id !== action.session.projectId ||
                snapshot.openInstanceId !== action.session.instanceId) return failure('REVISION_CONFLICT', '请重新读取工程修订。');
              if (action.kind === 'preview') {
                const { project: candidate, ...summary } = planSeriesTemplate(snapshot.project, action.series);
                return { ok: true, data: { ...summary, ready: candidate !== null } };
              }
              const document = await service.projects.saveAsTemplate({ projectRoot: root!, project: snapshot.project,
                revision: snapshot.revision, parentDirectory: action.parentDirectory, templateName: action.name, series: action.series });
              return { ok: true, data: { templateRoot: document.projectRoot, template: document.project.seriesTemplate } };
            }
            const template = await service.projects.readSeriesTemplate(action.templateRoot);
            if (action.kind === 'inspect') return { ok: true, data: { templateRoot: action.templateRoot, template: template.seriesTemplate,
              choices: template.seriesTemplate?.spec.slots.map(slot => ({ slotId: slot.id, choices: seriesSlotValues(template, slot.kind) })) } };
            if (action.kind === 'episode.preview') {
              const { project: candidate, ...summary } = planSeriesEpisode(template, normalizeSingleSeriesEpisodeOptions(action.episode));
              return { ok: true, data: { ...summary, ready: candidate !== null, castingPolicy: action.episode.resourceMode === undefined ? 'recognized-default' : action.episode.resourceMode,
                actorVersionsResolvedAtCreate: action.episode.resourceMode === undefined || action.episode.resourceMode === 'follow' } };
            }
            const document = await service.projects.createAt(action.parentDirectory, action.name, { name: action.name },
              action.templateRoot, action.episode);
            return { ok: true, data: { projectRoot: document.projectRoot, projectId: document.project.id, episode: document.project.seriesTemplate?.episode } };
          } catch (error) {
            return failure('COMMAND_FAILED', (error instanceof Error ? error.message : String(error)).slice(0, 1200));
          }
        };
        if (action.kind === 'preview' || action.kind === 'save')
          authorizeProject(readyWindow, action.session, action.expectedRevision, root => perform(root));
        else void perform().then(result => { if (!socket.destroyed) reply(result); });
        return;
      }
      if (command.name === 'query' && command.target.kind === 'script-source' &&
          command.target.causalReview && command.snapshot?.revision !== undefined && options.readLiveProjectSnapshot) {
        if (!readyWindow) { reply(failure('UNAVAILABLE', '正式工程窗口不可用。')); return; }
        const target = command.target, request = target.causalReview!, snapshot = command.snapshot;
        readObservationScope(readyWindow, snapshot, snapshot.revision, scope => {
          if (!scope.ok) { reply(scope); return; }
          const live = () => {
            const value = options.readLiveProjectSnapshot?.(scope.root);
            return value?.openInstanceId === snapshot.instanceId && value.project.id === snapshot.projectId &&
              value.revision === snapshot.revision ? value.project : undefined;
          };
          dispatch(readyWindow, command, undefined, async result => {
            if (!result.ok) return result;
            const project = live(), source = project?.genesisScriptSources?.find(row => row.id === target.sourceId);
            if (!project || !source || result.data.revision !== snapshot.revision)
              return failure('REVISION_CONFLICT', '原著核对期间工程已变化。');
            const initial = previewMuseCausalReview(project, source, request);
            const ids = new Set(initial.rows.flatMap(row => 'pictureAsset' in row && row.pictureAsset ? [row.pictureAsset.assetId] : []));
            const pin = await pinProjectMedia(scope.root, project, ids);
            const hashes = new Map(pin.rows.flatMap(row => row.health === 'ready' && row.sha256 ? [[row.assetId, row.sha256] as const] : []));
            const after = await new Promise<Parameters<Parameters<typeof readObservationScope>[3]>[0]>(resolve =>
              readObservationScope(readyWindow, snapshot, snapshot.revision, resolve));
            if (!after.ok) return after;
            if (after.root !== scope.root || !isDeepStrictEqual(live(), project) || socket.destroyed)
              return failure('STALE_SESSION', '原著核对期间工程已切换。');
            return { ...result, data: { ...result.data,
              causalReview: previewMuseCausalReview(project, source, request, false, hashes) } };
          });
        });
        return;
      }
      if (command.name==='script.causal-cut'&&command.action.kind!=='plan') {
        if (!readyWindow) {reply(failure('UNAVAILABLE','正式工程窗口不可用。'));return;}
        const action=command.action;
        readObservationScope(readyWindow,command.session,command.expectedRevision,scope=>{
          if(!scope.ok){reply(scope);return;}
          const live=()=>{
            const snapshot=options.readLiveProjectSnapshot?.(scope.root);
            return snapshot?.openInstanceId===command.session.instanceId&&snapshot.project.id===command.session.projectId&&
              snapshot.revision===command.expectedRevision?snapshot.project:undefined;
          };
          void(async()=>{
            const project=live();
            if(!project){reply(failure('STALE_SESSION','工程已切换。'));return;}
            const request=action.kind==='apply'?action.request:project.genesisScriptSources?.find(row=>row.id===action.sourceId)
              ?.causalCuts?.find(row=>row.request.operationId===action.operationId)?.request;
            if(!request){reply(failure('INVALID_REQUEST','未找到原剪法记录。'));return;}
            const candidate=action.kind==='apply'?applyMuseCausalShorten(project,action.request,action.expectedDigest).project:
              withdrawMuseCausalShorten(project,action.sourceId,action.operationId);
            const pictures=museCausalCutPicturePins(project,candidate,request);
            const pin=await pinProjectMedia(scope.root,project,new Set(pictures.keys()));
            if(!gridMediaReady(pin)||pin.rows.length!==pictures.size||pin.rows.some(row=>pictures.get(row.assetId)!==row.sha256)){
              reply(failure('REVISION_CONFLICT','应保留或恢复的原著实际图片已变化或不可读。'));return;
            }
            const current=await new Promise<Parameters<Parameters<typeof readObservationScope>[3]>[0]>(resolve=>
              readObservationScope(readyWindow,command.session,command.expectedRevision,resolve));
            if(!current.ok){reply(current);return;}
            if(current.root!==scope.root||!isDeepStrictEqual(live(),project)||socket.destroyed){
              if(!socket.destroyed)reply(failure('STALE_SESSION','工程已切换。'));return;
            }
            // The renderer scope round trip can outlive the original byte
            // check. Repin every protected image at the dispatch boundary.
            const final=await pinProjectMediaForCommit(scope.root,project,new Set(pictures.keys()));
            if(socket.destroyed)return;
            if(!isDeepStrictEqual(live(),project)){
              reply(failure('STALE_SESSION','工程已切换。'));return;
            }
            if(!final||!isDeepStrictEqual(final.pin,pin)||!gridMediaReady(final.pin)){
              reply(failure('REVISION_CONFLICT','提交前原著实际图片字节无法重新核对。'));return;
            }
            if(!final.stillCurrent()){
              reply(failure('REVISION_CONFLICT','提交前原著实际图片路径或文件身份已变化、无法核对。'));return;
            }
            // No further await between the current file/scope checks and the
            // revision-guarded mutation. This does not guard future external writes.
            dispatch(readyWindow,{...command,name:'script.causal-cut.verified',action},undefined,result=>result.ok
              ? {...result,data:{...result.data,mediaFilesChecked:pictures.size>0,pictureAssetsChecked:pictures.size}}:result);
          })().catch(error=>{if(!socket.destroyed)reply(failure('COMMAND_FAILED',error instanceof Error?error.message:'原著剪法核验失败。'));});
        });
        return;
      }
      if (command.name === 'script.causal-binding' && command.action.kind === 'confirm') {
        if (!readyWindow) { reply(failure('UNAVAILABLE', '正式工程窗口不可用。')); return; }
        const action = command.action;
        readObservationScope(readyWindow, command.session, command.expectedRevision, scope => {
          if (!scope.ok) { reply(scope); return; }
          const live = () => {
            const snapshot = options.readLiveProjectSnapshot?.(scope.root);
            return snapshot?.openInstanceId === command.session.instanceId && snapshot.project.id === command.session.projectId &&
              snapshot.revision === command.expectedRevision ? snapshot.project : undefined;
          };
          void (async () => {
            const project = live();
            if (!project) { reply(failure('STALE_SESSION', '工程已切换。')); return; }
            const receipt = planMuseCausalBinding(project, action.request);
            if (receipt.proof !== action.expectedProof) { reply(failure('REVISION_CONFLICT','绑定预览已变化。')); return; }
            if (receipt.pictureAsset) {
              const pin = await pinProjectMedia(scope.root, project, new Set([receipt.pictureAsset.assetId]));
              if (!gridMediaReady(pin) || pin.rows[0]?.sha256 !== receipt.pictureAsset.sha256) {
                reply(failure('REVISION_CONFLICT','原著图像实际文件不可读或已变化。')); return;
              }
            }
            readObservationScope(readyWindow, command.session, command.expectedRevision, current => {
              if (!current.ok) { reply(current); return; }
              if (current.root !== scope.root || !isDeepStrictEqual(live(), project) || socket.destroyed) {
                if (!socket.destroyed) reply(failure('STALE_SESSION','工程已切换。')); return;
              }
              dispatch(readyWindow, { ...command, name:'script.causal-binding.verified', action });
            });
          })().catch(error => { if (!socket.destroyed) reply(failure('COMMAND_FAILED', error instanceof Error ? error.message : '原著绑定核验失败。')); });
        });
        return;
      }
      if (command.name === 'script.prop-revision' && command.action.kind !== 'plan') {
        if (!readyWindow) { reply(failure('UNAVAILABLE', '正式工程窗口不可用。')); return; }
        const action = command.action;
        readObservationScope(readyWindow, command.session, command.expectedRevision, scope => {
          if (!scope.ok) { reply(scope); return; }
          const live = () => {
            const snapshot = options.readLiveProjectSnapshot?.(scope.root);
            return snapshot?.openInstanceId === command.session.instanceId &&
              snapshot.project.id === command.session.projectId && snapshot.revision === command.expectedRevision
              ? snapshot.project : undefined;
          };
          void (async () => {
            const project = live();
            const receipt = action.kind === 'withdraw' ? project?.genesisScriptSources?.find(row => row.id === action.sourceId)
              ?.propRevisions?.find(row => row.request.operationId === action.operationId) : undefined;
            const review = action.kind === 'apply' ? action.request.review : receipt?.request.review;
            const before = project?.assets.find(row => row.id === review?.sourceAssetId);
            const after = project?.assets.find(row => row.id === review?.replacementAssetId);
            if (!project || before?.kind !== 'image' || after?.kind !== 'image' || before.usage !== 'prop' ||
                after.usage !== 'prop' || !before.sha256 || !after.sha256 || before.id === after.id ||
                (receipt && (receipt.sourceSha256 !== before.sha256 || receipt.replacementSha256 !== after.sha256))) {
              reply(failure('REVISION_CONFLICT', '原始或替换道具版本尚未核实。')); return;
            }
            const pin = await pinProjectMedia(scope.root, project, new Set([before.id, after.id]));
            if (!gridMediaReady(pin) || pin.rows.length !== 2 ||
                pin.rows.find(row => row.assetId === before.id)?.sha256 !== before.sha256 ||
                pin.rows.find(row => row.assetId === after.id)?.sha256 !== after.sha256 ||
                !isDeepStrictEqual(live(), project)) {
              reply(failure('REVISION_CONFLICT', '道具实际文件版本已变化或不可读。')); return;
            }
            const current = await new Promise<Parameters<Parameters<typeof readObservationScope>[3]>[0]>(resolve =>
              readObservationScope(readyWindow, command.session, command.expectedRevision, resolve));
            if (!current.ok) { reply(current); return; }
            if (current.root !== scope.root || !isDeepStrictEqual(live(), project) || socket.destroyed) {
              if (!socket.destroyed) reply(failure('STALE_SESSION', '工程已切换。')); return;
            }
            if (action.kind === 'apply' ? action.request.group : receipt?.members) {
              const final = await pinProjectMediaForCommit(scope.root, project, new Set([before.id, after.id]));
              if (socket.destroyed) return;
              if (!final || !isDeepStrictEqual(live(), project) || !isDeepStrictEqual(final.pin, pin) || !final.stillCurrent()) {
                reply(failure('REVISION_CONFLICT', '组内道具文件或工程已变化，整组保留。')); return;
              }
            }
            dispatch(readyWindow, { ...command, name: 'script.prop-revision.verified', action });
          })().catch(() => { if (!socket.destroyed) reply(failure('UNAVAILABLE', '实际道具素材核验失败。')); });
        });
        return;
      }
      if (command.name === 'dialogue.alignment.inspect' && command.timing.kind === 'local-asr' && options.localDialogueRecognition) {
        const recognition = options.localDialogueRecognition;
        socket.setTimeout(65_000);
        if (!readyWindow) { reply(failure('UNAVAILABLE', '正式工程窗口不可用。')); return; }
        if (command.session.sessionId !== sessionId) { reply(failure('STALE_SESSION', '请重新核对当前工程。')); return; }
        readObservationScope(readyWindow, command.session, command.expectedRevision, scope => {
          if (!scope.ok) { reply(scope); return; }
          const live = () => {
            const snapshot = options.readLiveProjectSnapshot?.(scope.root);
            return snapshot?.openInstanceId === command.session.instanceId &&
              snapshot.project.id === command.session.projectId && snapshot.revision === command.expectedRevision
              ? snapshot.project : undefined;
          };
          const project = live();
          const asset = project?.assets.find(row => row.id === command.recordingAssetId);
          const span = project && !project.activeEditorialSequenceId && editorialClock(project).spans.find(row => row.shot.id === command.shotId);
          // Renderer validates the existing manual review rules; Main independently
          // derives the only audio interval that may reach the local runtime.
          dispatch(readyWindow, command, undefined, async result => {
            if (!result.ok) return result;
            if (!project || asset?.kind !== 'audio' || !asset.sha256 || !asset.durationMs || !span)
              return { ...result, data: { ...result.data, engineStatus: 'recording-unverified',
                issues: [{ block: 0, message: '当前录音或目标镜头范围尚未核验，不启动本地识别；请手工校对。' }] } };
            if (!Number.isSafeInteger(command.recordingEpisodeStartMs + asset.durationMs))
              return { ...result, data: { ...result.data, engineStatus: 'unsupported-window-or-format',
                issues: [{ block: 0, message: '录音时间范围无效，请手工核对。' }] } };
            const range = { startMs: Math.max(0, span.startMs - command.recordingEpisodeStartMs),
              endMs: Math.min(asset.durationMs, span.endMs - command.recordingEpisodeStartMs) };
            const same = () => {
              const current = live();
              return !!current && isDeepStrictEqual(current, project) && !socket.destroyed;
            };
            const scopeNow = () => new Promise<Parameters<Parameters<typeof readObservationScope>[3]>[0]>(resolve =>
              readObservationScope(readyWindow, command.session, command.expectedRevision, resolve));
            if (result.data.revision !== command.expectedRevision || !same()) return failure('REVISION_CONFLICT', '录音或工程版本已变化。');
            const current = await scopeNow();
            if (!current.ok) return current;
            if (current.root !== scope.root || !same()) return failure('STALE_SESSION', '工程已切换。');
            const cancellation = new AbortController();
            const cancel = () => cancellation.abort();
            socket.once('close', cancel);
            const output = await recognition.recognize(scope.root, { relativePath: asset.relativePath, sha256: asset.sha256 }, range,
              cancellation.signal).finally(() => socket.off('close', cancel));
            if (!same()) return failure('REVISION_CONFLICT', '录音或工程版本已变化。');
            if (output.status !== 'recognized') {
              const after = await scopeNow();
              if (!after.ok) return after;
              if (after.root !== scope.root || !same()) return failure('STALE_SESSION', '工程已切换。');
              const message = localDialogueFailure[output.status];
              return { ...result, data: { ...result.data, engineStatus: output.status, issues: [{ block: 0, message }] } };
            }
            const pin = await pinProjectMedia(scope.root, project, new Set([asset.id]));
            if (!gridMediaReady(pin) || pin.rows[0]?.sha256 !== asset.sha256 || !same())
              return failure('REVISION_CONFLICT', '核对期间录音或工程版本已变化。');
            const after = await scopeNow();
            if (!after.ok) return after;
            if (after.root !== scope.root || !same()) return failure('STALE_SESSION', '工程已切换。');
            const inspected = inspectDialogueAlignment(project, command, output);
            return { ...result, data: { revision: command.expectedRevision, ...inspected,
              recordingMediaEvidence: 'actual-file-digest', recognition: output,
              ...(!inspected.rows.some(row => row.recordingReviewCandidate) && { fallback: 'manual' }) } };
          });
        });
        return;
      }
      if (command.name === 'dialogue.alignment.inspect' &&
          (command.timing.kind === 'local-asr-result' || command.timing.kind === 'local-alignment-result' ||
            command.scriptSourceId && (command.timing.kind === 'srt' || command.timing.kind === 'time-table'))) {
        const timing = command.timing;
        if (!readyWindow) { reply(failure('UNAVAILABLE', '正式工程窗口不可用。')); return; }
        if (command.session.sessionId !== sessionId) { reply(failure('STALE_SESSION', '请重新核对当前工程。')); return; }
        readObservationScope(readyWindow, command.session, command.expectedRevision, scope => {
          if (!scope.ok) { reply(scope); return; }
          const live = () => {
            const snapshot = options.readLiveProjectSnapshot?.(scope.root);
            return snapshot?.openInstanceId === command.session.instanceId &&
              snapshot.project.id === command.session.projectId && snapshot.revision === command.expectedRevision
              ? snapshot.project : undefined;
          };
          void (async () => {
            const project = live();
            const asset = project?.assets.find(row => row.id === command.recordingAssetId);
            if (!project || asset?.kind !== 'audio' || !asset.sha256 ||
                (timing.kind === 'local-asr-result' || timing.kind === 'local-alignment-result') &&
                (asset.sha256 !== timing.sourceSha256 || asset.durationMs !== timing.sourceDurationMs)) {
              reply(failure('REVISION_CONFLICT', '录音版本或时长尚未核实；请重新核对本地转写。')); return;
            }
            const check = async () => {
              const before = live();
              if (!before || !isDeepStrictEqual(before.assets.find(row => row.id === asset.id), asset)) return false;
              const pin = await pinProjectMedia(scope.root, before, new Set([asset.id]));
              const current = live();
              return gridMediaReady(pin) && pin.rows[0]?.sha256 === asset.sha256 &&
                !!current && isDeepStrictEqual(current.assets.find(row => row.id === asset.id), asset);
            };
            if (!await check()) { reply(failure('REVISION_CONFLICT', '录音实际文件版本已变化或不可读。')); return; }
            const scopeNow = () => new Promise<Parameters<Parameters<typeof readObservationScope>[3]>[0]>(resolve =>
              readObservationScope(readyWindow, command.session, command.expectedRevision, resolve));
            const current = await scopeNow();
            if (!current.ok) { reply(current); return; }
            if (current.root !== scope.root || socket.destroyed) { reply(failure('STALE_SESSION', '工程已切换。')); return; }
            dispatch(readyWindow, command, undefined, async result => {
              if (!result.ok) return result;
              if (result.data.revision !== command.expectedRevision || !await check())
                return failure('REVISION_CONFLICT', '核对期间录音或工程版本已变化。');
              const after = await scopeNow();
              if (!after.ok) return after;
              if (after.root !== scope.root || !live() || socket.destroyed)
                return failure('STALE_SESSION', '工程已切换。');
              return { ...result, data: { ...result.data, recordingMediaEvidence: 'actual-file-digest' } };
            });
          })().catch(() => reply(failure('COMMAND_FAILED', '无法安全核对本地转写的录音版本。')));
        });
        return;
      }
      if (command.name === 'export.cache') {
        const jobs = options.exportJobs;
        if (!jobs) reply(failure('UNAVAILABLE', 'Formal export is unavailable.'));
        else authorizeProject(readyWindow, command.session, undefined,
          root => jobs.cache(command.action, root, command.session.projectId));
        return;
      }
      if (command.name === 'job.result.read') {
        const read = options.exportJobs?.readPublishedVideo;
        if (!read) reply(failure('UNAVAILABLE', 'Formal result reading is unavailable.'));
        else authorizeProject(readyWindow, command.session, command.expectedRevision, async root => {
          const result = await read(command, root);
          if (!result.ok) return result;
          // A Project may have switched while the file handle was open.
          // Check the active editor again before releasing any bytes.
          return new Promise<DesktopAutomationResult>(resolve => readObservationScope(readyWindow, command.session,
            command.expectedRevision, scope => resolve(!scope.ok ? scope
              : sameDeliveryDestination(scope.root, root) ? result : failure('STALE_SESSION', 'The active Project has changed.'))));
        });
        return;
      }
      if (command.name === 'export.prepare' || command.name === 'export.start' || command.name === 'export.mode' ||
        command.name === 'observe.clip' || command.name === 'project.save-as') {
        const jobs = options.exportJobs;
        if (command.name === 'project.save-as' && command.sealPackage && !canSealPackage()) {
          reply(failure('UNAVAILABLE', 'Settle active production before sealing a saved copy.')); return;
        }
        if (!jobs) reply(failure('UNAVAILABLE', 'Formal export is unavailable.'));
        else authorizeProject(readyWindow, command.session, 'expectedRevision' in command ? command.expectedRevision : undefined,
          async root => options.frameObservation?.has(command.jobId) ? failure('INVALID_REQUEST', 'This jobId belongs to frame observation.')
            : command.name === 'project.save-as' && !jobs.has(command.jobId) && await exportRecovery.lookup(command.jobId)
              ? failure('INVALID_REQUEST', 'Cannot reuse this export jobId for a saved copy. Choose a new jobId.')
            : command.name === 'export.start' && exportOwner(command.jobId)
              ? failure('INVALID_REQUEST', 'Production owns this export. Use production.status to check its progress.')
            : jobs.requestTracked && (command.name === 'export.prepare' || command.name === 'observe.clip')
              ? jobs.requestTracked(command, root, exportRecovery)
            : jobs.request(command, root, false, canSealPackage, command.name === 'project.save-as' && command.sourceOperationId
              ? async () => capturePortableProductionProgress(recoveryStore, command.sourceOperationId!, root,
                await savedProductionProject(root, command.session.projectId), command.expectedRevision,
                reviewId => directorReviews.get(command.session.projectId, root, reviewId)) : undefined));
        return;
      }
      if ((command.name === 'asset.import' || command.name === 'fla.raster.import' || command.name === 'fla.sound.import') &&
          !mayAdopt(command)) {
        reply(failure('UNAVAILABLE', 'AGENT_ACCESS_REQUIRED_L4'));
        return;
      }
      if (command.name === 'fla.snapshot.import' || command.name === 'fla.video.import' || command.name === 'fla.sequence.import' ||
          command.name === 'fla.graphic.import' || command.name === 'fla.parts.import' || command.name === 'character.autorig.import.psd') {
        const source = command.name === 'character.autorig.import.psd' ? command.sourcePath
          : options.flaInspection?.sourceForJob(command.jobId);
        if (source && !libraryShelf.canOperate(source, 4, command.session.projectId)) {
          reply(failure('UNAVAILABLE', 'AGENT_ACCESS_REQUIRED_L4'));
          return;
        }
      }
      if (command.name === 'asset.import' && !options.importAssets) {
        reply(failure('UNAVAILABLE', 'Asset import is unavailable in this session.'));
        return;
      }
      if (command.name === 'resource.apply' && command.historicalUse) {
        if (command.session.sessionId !== sessionId) {
          reply(failure('STALE_SESSION', 'The requested desktop session is no longer active.'));
          return;
        }
        const run = async (targetRoot?: string) => {
          try {
            const accepted = await authorizeDesktopHistoricalSource(command, seriesContinuity, targetRoot);
            if (socket.destroyed) return;
            if (!accepted) return failure('REVISION_CONFLICT', 'The series resource or saved source changed. Locate the exact resource again.');
            dispatch(readyWindow, command);
          } catch {
            return failure('COMMAND_FAILED', 'Unable to verify the series resource. No import started.');
          }
        };
        if (command.resources[0]?.kind === 'character-action') {
          dispatch(readyWindow, { name: 'query', target: { kind: 'project' } }, AVAILABILITY_PROBE_TIMEOUT_MS, result => {
            const scope = checkedProjectRoot(result, command.session, command.expectedRevision);
            return scope.ok ? run(scope.root) : scope;
          });
        } else void run().then(result => { if (result) reply(result); });
        return;
      }
      if (command.name === 'resource.library') {
        const run = options.resourceLibrary;
        if (!run) reply(failure('UNAVAILABLE', 'The local resource library is unavailable.'));
        else authorizeProject(readyWindow, command.session, command.expectedRevision, root => run(root, command));
        return;
      }
      if (command.name === 'resource.source' && !options.selectResourceSource) {
        reply(failure('UNAVAILABLE', 'Cross-project source selection is unavailable in this session.'));
        return;
      }
      if ((command.name === 'fla.graphic.import' || command.name === 'fla.snapshot.import' ||
          command.name === 'fla.sequence.import' || command.name === 'fla.parts.import') && options.flaInspection) {
        if (!await options.flaInspection.verifyLibrarySource(command.jobId)) {
          reply(failure('NOT_FOUND', 'The selected library source changed or expired. Select and inspect it again.'));
          return;
        }
        if (socket.destroyed) return;
      }
      if ((command.name === 'fla.parts.import' || command.name === 'fla.parts.import.status') && !options.flaInspection?.hasPartPreview) {
        reply(failure('UNAVAILABLE', 'The formal FLA Part preview service is unavailable.'));
        return;
      }
      if (command.name === 'fla.parts.import' && !options.flaInspection?.ownsCharacterParts(command.jobId, command.previewId, command.confirmation)) {
        reply(failure('NOT_FOUND', 'The editable FLA Part plan is missing or expired.'));
        return;
      }
      if (command.name === 'fla.graphic.import') {
        if (!options.flaInspection?.hasPartPreview) {
          reply(failure('UNAVAILABLE', 'The formal FLA Graphic plan service is unavailable.'));
          return;
        }
        if (!options.flaInspection.ownsGraphic(command.jobId, command.previewId, command.plan)) {
          reply(failure('NOT_FOUND', 'The retained native Graphic plan is missing or expired.'));
          return;
        }
      }
      if (command.name === 'fla.video.import') {
        const prior = videoImports.get(command.operationId);
        const signature = JSON.stringify(command);
        if (prior) {
          reply(prior.signature === signature ? describeVideoJob(command.operationId, prior)
            : failure('INVALID_REQUEST', 'The operationId belongs to another video import request.'));
          return;
        }
        if (command.session.sessionId !== sessionId) {
          reply(failure('STALE_SESSION', 'The requested desktop session is no longer active.'));
          return;
        }
        if (!options.flaInspection?.hasVideo) {
          reply(failure('UNAVAILABLE', 'The formal FLA embedded video importer is unavailable.'));
          return;
        }
        const inspectionSessionId = options.flaInspection.videoSession(command.jobId, command.videoName);
        if (!inspectionSessionId) {
          reply(failure('NOT_FOUND', 'The video is not in the live FLA inspection.'));
          return;
        }
        if ([...videoImports.values()].some(job => !job.result)) {
          reply(failure('UNAVAILABLE', 'Another desktop FLA video import is running. Check its receipt first.'));
          return;
        }
        if (videoImports.size >= FLA_VIDEO_RECEIPT_LIMIT) {
          const oldest = videoImports.keys().next().value;
          if (oldest !== undefined) videoImports.delete(oldest);
        }
        const job: VideoImportJob = { signature };
        videoImports.set(command.operationId, job);
        runVideoImport(readyWindow, command, inspectionSessionId, job);
        reply(describeVideoJob(command.operationId, job));
        return;
      }
      if (command.name === 'fla.sequence.import') {
        if (!options.flaInspection?.hasFrameSequence) {
          reply(failure('UNAVAILABLE', 'The formal FLA frame sequence renderer is unavailable.'));
          return;
        }
        const manifest = options.flaInspection.sequenceManifest(command.jobId, command.sequenceId);
        if (!manifest) {
          reply(failure('NOT_FOUND', 'The verified FLA frame sequence is not ready or has expired.'));
          return;
        }
        // A verified sequence can still contain a batch of large PNGs to
        // publish. Keep the save receipt alive through the import transaction.
        socket.setTimeout(FLA_BATCH_IMPORT_TIMEOUT_MS + 1_000);
        dispatch(readyWindow, command, FLA_BATCH_IMPORT_TIMEOUT_MS, undefined, manifest);
        return;
      }
      if (command.name === 'fla.snapshot.import') {
        if (!options.flaInspection?.hasSnapshotPreview) {
          reply(failure('UNAVAILABLE', 'The formal FLA snapshot renderer is unavailable.'));
          return;
        }
        if (options.flaInspection.snapshotSession(command.jobId, command.previewId) !== command.inspectionSessionId) {
          const expired = failure('NOT_FOUND', 'The retained FLA snapshot preview expired. Preview the selected frame again.');
          if (!command.refreshExpired) { reply(expired); return; }
          if (command.session.sessionId !== sessionId) { reply(failure('STALE_SESSION', 'Read the current desktop session.')); return; }
          const inspections = options.flaInspection;
          readObservationScope(readyWindow, command.session, command.expectedRevision, scope => {
            if (!scope.ok) { reply(scope); return; }
            if (socket.destroyed) return;
            void inspections.refreshSnapshot(command).then(previewId => {
              if (socket.destroyed) return;
              if (!previewId) { reply(expired); return; }
              dispatch(readyWindow, { ...command, previewId }, DESKTOP_AUTOMATION_TIMEOUT_MS, result =>
                result.ok ? { ...result, data: { ...result.data, previewRefreshed: true } } : result);
            }, () => { if (!socket.destroyed) reply(expired); });
          });
          return;
        }
      }
      if (command.name === 'fla.sound.import') {
        if (!options.flaInspection) {
          reply(failure('UNAVAILABLE', 'The formal FLA inspector is unavailable.'));
          return;
        }
        if (!options.flaInspection.hasSound(command.inspectionSessionId, command.soundId)) {
          reply(failure('NOT_FOUND', 'Sound was not found in a live desktop FLA inspection.'));
          return;
        }
      }
      if (command.name === 'director.review') {
        if (command.session.sessionId !== sessionId) {
          reply(failure('STALE_SESSION', 'The requested desktop session is no longer active.'));
          return;
        }
        const edit = (command.action.kind === 'reverse' || command.action.kind === 'restore') &&
          !command.action.preview && command.action.operationId ? command.action : undefined;
        readObservationScope(readyWindow, command.session, edit ? undefined : command.expectedRevision, scope => {
          if (!scope.ok) { reply(scope); return; }
          if (socket.destroyed) return;
          const action = command.action;
          const verifyArtworkReverse = async (receipt: DirectorReceipt): Promise<boolean> => {
            if (!receipt.artworkVersions?.length || (action.kind !== 'reverse' && action.kind !== 'restore')) return true;
            const groups = action.kind === 'reverse' ? action.groups : undefined;
            const selection = action.kind === 'reverse' ? action.selection : undefined;
            const selectedShots = selection && new Set(receipt.changes.flatMap((change, index) => {
              const [, owner] = change.path;
              const same = change.sources?.some(source => source.candidateId === selection.candidateId &&
                source.candidateVersion === selection.candidateVersion) &&
                (receipt.sourceSelectionIds?.[index] ?? undefined) === selection.selectionId;
              return same && owner && 'id' in owner ? [owner.id] : [];
            }));
            const sources = receipt.artworkVersions.filter(({ shotId, sharedDefinition }) =>
              (!groups || groups.some(group => group.kind === 'content' && group.shotId === shotId || sharedDefinition && group.kind === 'shared')) &&
              (!selectedShots || selectedShots.has(shotId)));
            try {
              // Both reverse and restore invert their respective actual persisted
              // diff. A reverse receipt already swaps these version fingerprints.
              await rehearsalDrafts.assertLiveArtwork(command.session.projectId, scope.root, sources.map(source => source.before));
              return true;
            } catch { return false; }
          };
          if (edit?.operationId) {
            const operationId = edit.operationId;
            const checkReceiptAction = { ...edit, receiptOnly: true };
            const root = scope.root;
            const projectId = command.session.projectId;
            const choice = edit.kind === 'reverse' ? { selection: edit.selection, preserveConflicts: edit.preserveConflicts, groups: edit.groups } : {};
            const revisionOf = { kind: edit.kind, reviewId: edit.reviewId, ...choice };
            const key = JSON.stringify([projectId, root, operationId]);
            const signature = JSON.stringify(revisionOf);
            const prior = directorRevisions.get(key);
            if (prior) {
              if (prior.signature !== signature) reply(failure('INVALID_REQUEST', 'This operation ID belongs to another selection.'));
              else void prior.result.then(prior.settle).then(result => reply(
                edit.receiptOnly && result.ok && result.data.directorReviewStatus === 'recorded'
                  ? { ok: true, data: { ...result.data, recovered: true, changed: false } } : result));
              return;
            }
            if (!edit.receiptOnly && directorRevisions.size >= 128) {
              reply(failure('UNAVAILABLE', 'The current desktop session has too many pending review operations.'));
              return;
            }
            function recordedResult(data: Record<string, unknown>): DesktopAutomationResult {
              return { ok: true, data: { ...data, directorReviewId: operationId, directorReviewStatus: 'recorded',
                ...(revisionOf.kind === 'reverse' && { restoreAction: { kind: 'restore', reviewId: operationId } }),
              } };
            }
            let expectedStyleScope: ReturnType<typeof directorStyleOccurrenceScope>;
            function settle(result: DesktopAutomationResult): Promise<DesktopAutomationResult> | DesktopAutomationResult {
              if (!result.ok || !result.data.changed) return result;
              const { directorRevisionReceipt, ...data } = result.data;
              const verified = DirectorReceiptSchema.safeParse(directorRevisionReceipt);
              if (!verified.success || verified.data.id !== operationId || JSON.stringify(verified.data.revisionOf) !== signature ||
                  JSON.stringify(verified.data.styleRevisionScope) !== JSON.stringify(expectedStyleScope)) {
                return { ok: true, data: { ...data, directorReviewStatus: 'unavailable', warning: 'The change was applied without a restorable receipt. Do not repeat the edit.' } };
              }
              return directorReviews.save(projectId, root, verified.data)
                .then((): DesktopAutomationResult => {
                  directorRevisions.delete(key);
                  return recordedResult(data);
                }, async (): Promise<DesktopAutomationResult> => {
                  const recorded = await directorReviews.get(projectId, root, operationId).catch(() => undefined);
                  if (recorded && JSON.stringify(recorded) === JSON.stringify(verified.data)) {
                    directorRevisions.delete(key);
                    return recordedResult(data);
                  }
                  return { ok: true, data: { ...data, directorReviewStatus: 'pending', operationId,
                    checkReceiptAction,
                    warning: 'The edit was applied. Recheck this operation ID to save its receipt without repeating the edit.' } };
                });
            }
            const finish = (response: DesktopAutomationResult) => {
              if ((!response.ok && !response.outcomeUnknown) || (response.ok && !response.data.changed)) directorRevisions.delete(key);
              return settle(response);
            };
            const result = (async (): Promise<DesktopAutomationResult> => {
              let recorded: DirectorReceipt | undefined;
              try { recorded = await directorReviews.get(projectId, root, operationId); }
              catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                  return failure('UNAVAILABLE', 'This operation ID has an unreadable receipt. Nothing was changed.');
                }
              }
              if (recorded) {
                if (JSON.stringify(recorded.revisionOf) !== signature) return failure('INVALID_REQUEST', 'This operation ID belongs to another selection.');
                return recordedResult({ status: edit.kind === 'restore' ? 'restored' : 'reversed', reviewId: edit.reviewId,
                  recovered: true, changed: false });
              }
              if (edit.receiptOnly) return failure('NOT_FOUND', 'No result was recorded for this operation. Preview again before confirming.');
              const saved = await directorReviews.get(projectId, root, edit.reviewId).catch(() => undefined);
              if (!saved) return failure('NOT_FOUND', 'No readable review receipt belongs to this Project and root.');
              expectedStyleScope = directorStyleOccurrenceScope(saved);
              if (!await verifyArtworkReverse(saved)) return failure('COMMAND_FAILED', '将恢复的画稿缺失或内容已变；正式工程未改动。');
              // The renderer verifies the original command revision and editor
              // instance again when dispatch reaches the live editing queue.
              if (socket.destroyed) return failure('UNAVAILABLE', 'No live requester remains.');
              return new Promise(resolve => dispatch(readyWindow, command, DESKTOP_AUTOMATION_TIMEOUT_MS, response => {
                resolve(response);
                return Promise.resolve(undefined);
              }, undefined, undefined, saved, undefined, undefined, (requestId, senderId) => {
                entry.late = { requestId, senderId, accept(result) {
                  entry.result = Promise.resolve(result);
                  void finish(result);
                } };
              }));
            })();
            const entry: DirectorRevisionEntry = { signature, result, settle };
            // A read-only lookup for an unknown ID must not reserve the ID
            // or race with a real, explicitly confirmed command.
            if (edit.receiptOnly) { void result.then(reply); return; }
            directorRevisions.set(key, entry);
            void result.then(finish).then(reply);
            return;
          }
          if (action.kind === 'retry-saved') {
            void directorReviews.retrySavedPerformances(command.session.projectId, scope.root, action.shotId).then(
              historyIssues => reply({ ok: true, data: { historyIssues } }),
              () => reply(failure('COMMAND_FAILED', 'The saved action retry is unavailable.')),
            );
            return;
          }
          if (action.kind === 'story-context') {
            const target = action.target;
            const current = options.readLiveProjectSnapshot?.(scope.root);
            if (!current || current.project.id !== command.session.projectId || current.openInstanceId !== command.session.instanceId ||
                current.revision !== command.expectedRevision || !resolveEditorialStory(current.project, target)) {
              reply(failure('REVISION_CONFLICT', 'The current formal story appearance could not be verified.'));
              return;
            }
            const candidates = [...production.entries()].filter(([key, job]) =>
              sameProductionSession(job.session, command.session) && (!action.productionOperationId || key === productionKey(action.productionOperationId, action.productionGeneration)))
              .sort((a,b) => b[1].submittedAt - a[1].submittedAt);
            const operations = candidates.slice(0, 10).map(([key, job]) => viewProductionStatus(key.slice(key.lastIndexOf(':') + 1), job, 'brief'));
            const previousOperation = async () => {
              if (!action.productionOperationId || candidates.length) return null;
              if (action.productionGeneration) return { status: 'unknown-original-generation-unavailable' as const };
              if (recoveryReservations.has(action.productionOperationId)) return { status: 'unknown-owner-busy' as const };
              try {
                const journal = await recoveryStore.read(action.productionOperationId);
                const evidence = journal && await readRestartEvidence(journal, scope.root, command.session.projectId);
                return evidence ? { status: 'recorded' as const, receipt: viewRestartStatus(evidence.data, command.session, 'brief') }
                  : { status: 'unknown-not-found-in-scope' as const };
              } catch { return { status: 'unknown-unavailable' as const }; }
            };
            const draftsPage = rehearsalDrafts.list(command.session.projectId, scope.root, action.draftOffset ?? 0, 20);
            const reviewsPage = directorReviews.list(command.session.projectId, scope.root, action.afterReviewId, 20, undefined, undefined, target);
            void Promise.allSettled([draftsPage, reviewsPage, previousOperation()]).then(([drafts, reviews, previous]) => {
              const latest = options.readLiveProjectSnapshot?.(scope.root);
              if (!latest || latest.project.id !== command.session.projectId || latest.openInstanceId !== command.session.instanceId ||
                  latest.revision !== command.expectedRevision || !resolveEditorialStory(latest.project, target)) {
                reply(failure('REVISION_CONFLICT', 'The story appearance changed while reading receipts.'));
                return;
              }
              reply({ ok: true, data: {
              target, expectedRevision: command.expectedRevision, projectSave: { revision: latest.revision, dirty: latest.dirty, status: latest.dirty ? 'unsaved' : 'saved' }, production: { scope: 'current-session-only',
                operations, total: candidates.length,
                historicalStatus: previous.status === 'fulfilled' && previous.value ? previous.value : 'unknown-use-original-production.status' },
              drafts: drafts.status === 'fulfilled' ? { ...drafts.value,
                summaries: drafts.value.summaries.filter(row => row.shotIds.includes(target.shotId)).map(row => {
                  const archive = row.occurrenceKeyArchive;
                  const same = !!archive && archive.input.sequenceId === target.sequenceId && archive.input.occurrenceId === target.occurrenceId;
                  return { ...row, storyScope: archive ? same ? archive.takeId === target.takeId ? 'same-appearance-and-take' : 'same-appearance-other-or-unknown-take' : 'other-appearance' : 'source-only',
                    ...(same && { recordedConflict: archive?.decision === 'conflict' }) };
                }) } : { status: 'unavailable' },
              reviews: reviews.status === 'fulfilled' ? reviews.value : { status: 'unavailable' },
              manualConflicts: { status: 'not-evaluated', nextAction: 'Preview the exact recorded review before editing.' },
              } });
            });
            return;
          }
          if (action.kind === 'list') {
            void directorReviews.list(command.session.projectId, scope.root, action.afterReviewId, action.limit, action.savedShotId, action.content, action.storyTarget).then(
              data => reply({ ok: true, data }), () => reply(failure('COMMAND_FAILED', 'The Project review list is unavailable.')),
            );
            return;
          }
          if (action.kind === 'confirmation') {
            const projectId = command.session.projectId;
            void directorReviews.list(projectId, scope.root, action.afterReviewId, action.limit).then(async page => {
              const selection = action.selection;
              const records = page.reviews.flatMap(row => row.status === 'recorded' && row.confirmedRehearsal?.setId === selection.setId &&
                row.confirmedRehearsal.candidateId === selection.candidateId && row.confirmedRehearsal.candidateVersion === selection.candidateVersion
                ? [row] : []);
              const saved = records.length ? await savedProductionProject(scope.root, projectId).catch(() => undefined) : undefined;
              const matches = await Promise.all(records.map(async ({ reviewId, title, shotIds, capture }) => {
                const savedTargets = !saved || !capture ? 'unverifiable' :
                  await verifyProductionRecoveryProof({ kind: 'director', reviewId, ...capture }, saved,
                    id => directorReviews.get(projectId, scope.root, id)) ? 'match' : 'not-verified';
                return { reviewId, title, shotIds, capture, savedTargets };
              }));
              if (socket.destroyed) return;
              readObservationScope(readyWindow, command.session, command.expectedRevision, current => {
                if (!current.ok) { reply(current); return; }
                if (current.root !== scope.root) { reply(failure('STALE_SESSION', 'The active Project root changed.')); return; }
                reply({ ok: true, data: { status: matches.length ? 'recorded' : page.nextReviewId ? 'more-pages' : 'not-proven',
                  selection, matches, nextReviewId: page.nextReviewId,
                  unreadable: page.reviews.filter(row => row.status === 'unavailable').length } });
              });
            }).catch(() => reply(failure('UNAVAILABLE', 'Could not verify a recorded confirmation. Do not repeat an unknown write.')));
            return;
          }
          void directorReviews.get(command.session.projectId, scope.root, action.reviewId).then(async receipt => {
            if (socket.destroyed) return;
            if (action.kind === 'reverse' || action.kind === 'restore') {
              if (!await verifyArtworkReverse(receipt)) {
                reply(failure('COMMAND_FAILED', '将恢复的画稿缺失或内容已变；正式工程未改动。'));
                return;
              }
              if (socket.destroyed) return;
              dispatch(readyWindow, command, DESKTOP_AUTOMATION_TIMEOUT_MS, undefined, undefined, undefined, receipt);
              return;
            }
            if (action.kind === 'detail' && action.receiptMode === 'brief') {
              readObservationScope(readyWindow, command.session, command.expectedRevision, current => {
                if (!current.ok) { reply(current); return; }
                if (current.root !== scope.root) { reply(failure('STALE_SESSION', 'The active Project root changed.')); return; }
                reply({ ok: true, data: { receiptMode: 'brief', summary: summarizeDirectorReview(receipt),
                  nextAction: { kind: 'detail', reviewId: receipt.id },
                } });
              });
              return;
            }
            const comparisonJobId = action.comparisonJobId;
            const capture = receipt.capture;
            const evidenceScope = capture?.sessionId === sessionId ? {
              projectId: command.session.projectId, instanceId: capture.instanceId,
              beforeRevision: capture.beforeRevision, afterRevision: capture.afterRevision,
              shotIds: [...new Set(receipt.changes.flatMap(change => {
                const shot = change.path[1];
                return shot && 'id' in shot ? [shot.id] : [];
              }))],
            } : undefined;
            if (action.kind === 'retain-still') {
              if (!evidenceScope || !options.frameObservation) {
                reply(failure('NOT_FOUND', 'Two verified frames at that exact Shot time are required.'));
                return;
              }
              void (async () => {
                try {
                  const still = await options.frameObservation!.readReviewStill(action.comparisonJobId, evidenceScope, action.shotTimeMs);
                  if (!still) { reply(failure('NOT_FOUND', 'Two verified frames at that exact Shot time are required.')); return; }
                  await directorReviews.retainStill(command.session.projectId, scope.root, receipt, action.comparisonJobId, still);
                  reply({ ok: true, data: { status: 'retained', shotId: still.shotId, shotTimeMs: still.shotTimeMs } });
                } catch {
                  reply(failure('COMMAND_FAILED', 'The still could not be retained. Only one pair up to 1 MiB per PNG is retained per review.'));
                }
              })();
              return;
            }
            const comparison = comparisonJobId && evidenceScope
              ? options.frameObservation?.reviewComparison(comparisonJobId, evidenceScope) : undefined;
            const answer = (still?: Awaited<ReturnType<typeof directorReviews.readStill>>) =>
              reply({ ok: true, data: { receipt,
                ...((action.receiptMode === 'detailed' || action.receiptMode === 'diagnostic') && {
                  receiptMode: action.receiptMode, summary: summarizeDirectorReview(receipt), changeCounts: countDirectorChanges(receipt),
                }),
                ...(action.receiptMode === 'diagnostic' && { evidenceChecks: {
                  capture: !capture ? 'not-recorded' : evidenceScope ? 'recorded-current-session' : 'recorded-other-session',
                  comparison: !comparisonJobId ? 'not-requested' : !evidenceScope ? 'capture-unbound'
                    : !options.frameObservation ? 'service-unavailable' : comparison ? 'found' : 'unavailable-or-out-of-scope',
                  retainedStill: !action.includeRetainedStill ? 'not-requested' : !still ? 'unavailable'
                    : still.evidence ? 'verified' : 'legacy-unbound',
                } }),
                locators: directorReviewLocators(receipt).map(locator => ({ ...locator,
                  navigation: { name: 'navigate', session: command.session, shotId: locator.shotId,
                    ...(locator.layerId ? { layerId: locator.layerId } : {}),
                    ...(locator.timeMs !== undefined ? { timeMs: locator.timeMs } : {}) },
                })),
                observationStatus: comparison?.status ?? (still ? 'retained-still' : comparisonJobId || action.includeRetainedStill ? 'unavailable' : 'not-retained'),
                ...(comparison ? { comparison } : {}),
                ...(still ? { retainedStill: still } : {}),
              } });
            if (action.includeRetainedStill) void directorReviews.readStill(command.session.projectId, scope.root, receipt).then(answer);
            else answer();
          }, () => reply(failure('NOT_FOUND', 'No readable review receipt belongs to this Project and root.')));
        });
        return;
      }
      if (command.name === 'rehearsal') {
        const action = command.action;
        const referencedSets = [
          ...('setId' in action ? [action.setId] : []),
          ...('planId' in action ? [action.planId] : []),
          ...(action.kind === 'combine-batches' ? action.picks.map(row => row.setId) : []),
          ...(action.kind === 'repair-batch' ? action.items.map(row => row.setId) : []),
        ];
        if (referencedSets.some(id => screeningQuarantine.has(id))) {
          // Explicitly release an entire quarantined group only. Keep the
          // tombstone for uncertain release; a fresh ID remains available.
          if (action.kind === 'release' && !action.candidateId && !gridBusy.has(action.setId)) {
            const quarantine = screeningQuarantine.get(action.setId)!;
            if (sameProductionSession(quarantine.session, command.session)) {
              gridBusy.add(action.setId);
              dispatch(readyWindow, command, undefined, result => {
                gridBusy.delete(action.setId);
                if (result.ok && result.data.status === 'released' && screeningQuarantine.get(action.setId) === quarantine) screeningQuarantine.delete(action.setId);
                return result;
              });
              return;
            }
          }
          reply(failure('REVISION_CONFLICT', '留存网格尚未通过实际素材及回执核对；请重新核对原初选回执。')); return;
        }
        if (action.kind === 'batch-screening-list') {
          readObservationScope(readyWindow, command.session, action.expectedRevision, scope => {
            if (!scope.ok) { reply(scope); return; }
            void rehearsalDrafts.listScreenings(command.session.projectId, scope.root, action.shotId).then(rows => {
              readObservationScope(readyWindow, command.session, action.expectedRevision, current => {
                if (!current.ok || current.root !== scope.root) { reply(failure('STALE_SESSION', '工程目录已变化。')); return; }
                reply({ ok: true, data: { status: 'screening-list', rows } });
              });
            }).catch(() => reply(failure('COMMAND_FAILED', '无法读取留存初选。')));
          });
          return;
        }
        if (action.kind === 'batch-screening-observation') {
          readObservationScope(readyWindow, command.session, action.expectedRevision, scope => {
            if (!scope.ok) { reply(scope); return; }
            void (async () => {
              const projectId = command.session.projectId;
              const receipt = await rehearsalDrafts.readScreening(projectId, scope.root, action.receiptId);
              if ('status' in receipt) { reply(failure('REVISION_CONFLICT', '原初选结果未知。')); return; }
              const journal = await rehearsalDrafts.readScreeningObservations(projectId, scope.root, receipt.setId);
              const job = journal?.jobs.find(row => row.jobId === action.jobId);
              if (!journal || !job) { reply(failure('NOT_FOUND', '没有该初选观察预约。')); return; }
              if (!job.evidence && !screeningObservationUnstarted(job)) {
                const native = options.frameObservation;
                if (native?.reconcileScreeningEvidence) {
                  await native.reconcileScreeningEvidence(job.jobId, { root: scope.root,
                    session: { sessionId: job.sessionId, projectId, instanceId: job.instanceId },
                    setId: receipt.setId, shotId: job.shotId, revision: job.revision, receiptId: job.receiptId,
                    frameIndexes: job.frameIndexes, continuous: job.continuous, observationScope: job.observationScope, candidateVersions: job.candidateVersions });
                } else {
                  const proof = gridProofs.get(receipt.setId);
                  if (proof && journal.baseline === proof.baseline && journal.mediaDigest === gridMediaDigest(proof.media) &&
                      job.revision === action.expectedRevision) {
                    const updated = await settleNativeScreening(receipt.setId, command.session, scope.root, proof, job,
                      async input => native?.screeningEvidence?.(job.jobId, input));
                    if (updated) { reply({ ok: true, data: screeningBudgetView(updated) }); return; }
                  }
                }
              }
              // The native terminal callback may have settled while this
              // read-only query was in flight. Return the current durable fact.
              const current = await rehearsalDrafts.readScreeningObservations(projectId, scope.root, receipt.setId);
              reply({ ok: true, data: screeningBudgetView(current ?? journal) });
            })().catch(() => reply(failure('COMMAND_FAILED', '无法核对初选观察原任务。')));
          });
          return;
        }
        if (action.kind === 'batch-screening-discard' || action.kind === 'batch-screening-recall' || action.kind === 'batch-shortlist' && action.retainScreening) {
          const expectedRevision = action.kind !== 'batch-shortlist' ? action.expectedRevision : action.retainScreening!.expectedRevision;
          const receiptId = action.kind !== 'batch-shortlist' ? action.receiptId : action.retainScreening!.receiptId;
          readObservationScope(readyWindow, command.session, expectedRevision, scope => {
            if (!scope.ok) { reply(scope); return; }
            const projectId = command.session.projectId;
            const requestDigest = createHash('sha256').update(JSON.stringify(action)).digest('hex');
            void (async () => {
              const prior = await rehearsalDrafts.readScreening(projectId, scope.root, receiptId).catch(error => {
                if (error?.code === 'ENOENT') return undefined;
                throw error;
              });
              if (socket.destroyed) return;
              if (action.kind === 'batch-screening-discard') {
                if (!prior) { reply(failure('NOT_FOUND', '没有该初选回执。')); return; }
                const receiptKey = JSON.stringify([projectId, scope.root, receiptId]);
                if (screeningBusy.has(receiptKey)) { reply(failure('UNAVAILABLE', '原初选回执正在核对。')); return; }
                screeningBusy.add(receiptKey);
                try {
                  const removed = await rehearsalDrafts.discardScreening(projectId, scope.root, receiptId, action.requestDigest, action.archiveOnly);
                  reply(removed ? { ok: true, data: { status: action.archiveOnly ? 'screening-archived' : 'screening-discarded', receiptId } } :
                    failure('REVISION_CONFLICT', '初选回执已变更、尚未明确结算、仍需作为续作凭证，或历史空间不足。'));
                } finally { screeningBusy.delete(receiptKey); }
                return;
              }
              if (prior) {
                if (action.kind !== 'batch-screening-recall' && prior.requestDigest !== requestDigest) {
                  reply(failure('REVISION_CONFLICT', '历史初选回执编号已被其他请求使用。')); return;
                }
                if ('status' in prior) {
                  reply({ ok: false, code: 'COMMAND_FAILED', outcomeUnknown: true,
                    message: '初选已登记但结果未知；不得重复执行原编号。' }); return;
                }
                readObservationScope(readyWindow, command.session, expectedRevision, async live => {
                  if (!live.ok) { reply(live); return; }
                  if (live.root !== scope.root) { reply(failure('STALE_SESSION', '工程目录已变化。')); return; }
                  const weights = action.kind === 'batch-screening-recall' ? action.weights : undefined;
                  if (weights && Boolean(prior.ranking.sound) !== (weights.sound !== undefined)) {
                    reply(failure('INVALID_REQUEST', '权重必须与原已测通道一致。')); return;
                  }
                  const historicalRescore = weights && (() => {
                    const ranking = { ...prior.ranking, geometry: { ...prior.ranking.geometry, weight: weights.geometry },
                      ...(prior.ranking.sound && { sound: { ...prior.ranking.sound, weight: weights.sound! } }) };
                    return prior.rows.filter(row => row.status === 'scored' || row.status === 'insufficient-evidence')
                      .map(row => ({ id: row.id, version: row.version, ...weightRehearsalBatchMeasurement({
                        point: row.geometry?.status === 'checked' ? row.geometry.point : undefined,
                        sound: row.sound?.status === 'checked' ? { frame: row.sound.frame, cueTimeMs: row.sound.cueTimeMs,
                          actualOffsetMs: row.sound.actualOffsetMs } : undefined,
                      }, ranking) }));
                  })();
                  const { checkpoint, checkpointSession: _checkpointSession, ...publicReceipt } = prior;
                  void _checkpointSession;
                  const observed = await rehearsalDrafts.readScreeningObservations(projectId, scope.root, prior.setId).catch(() => null);
                  if (observed === null) { reply(failure('COMMAND_FAILED', '无法核对初选观察预算。')); return; }
                  const historic = { status: 'screening-recalled', receipt: publicReceipt,
                    ...(observed && { observationBudget: screeningBudgetView(observed) }),
                    restartCheckpoint: checkpoint ? 'retained' : 'not-retained',
                    ...(historicalRescore && { historicalRescore, newMeasurements: 0 }),
                    evidenceScope: 'historical-registration-only', candidateAvailability: 'not-verified',
                    resumeStatus: 'requires-live-plan-and-evidence-revalidation', pixelCapture: false, soundReview: 'not-listened' };
                  if (action.kind !== 'batch-screening-recall' || !action.verifyResume) {
                    reply({ ok: true, data: historic }); return;
                  }
                  // Use the original live pin when available. Across a clean saved
                  // project restart only, reconstruct the pin from exact managed
                  // bytes and restore native deltas through the existing owner.
                  const epoch = observed?.epochCheckpoint;
                  const predecessor = observed?.epochPredecessor?.screening;
                  const saved = !scope.dirty && !live.dirty && options.readLiveProjectSnapshot?.(scope.root);
                  const identity = (value: RetainedBatchScreening) => value.receiptId === prior.receiptId &&
                    value.generation === prior.generation && value.requestDigest === prior.requestDigest &&
                    value.setId === prior.setId && value.projectId === projectId;
                  const recoveringPredecessor = !!(predecessor && identity(predecessor) && epoch && identity(epoch) && saved && !saved.dirty &&
                    gridCatalogDigest(saved.project) === predecessor.baseline);
                  const resume = recoveringPredecessor ? predecessor! : epoch && identity(epoch) && epoch.baseline === observed.baseline &&
                    epoch.mediaDigest === observed.mediaDigest ? epoch : prior;
                  let resumedJournal = observed;
                  const epochCurrent = async () => resume === prior || isDeepStrictEqual(
                    (await rehearsalDrafts.readScreeningObservations(projectId, scope.root, prior.setId))?.epochCheckpoint, resume);
                  const liveProof = gridProofs.get(prior.setId);
                  let proof = liveProof;
                  const receiptKey = JSON.stringify([projectId, scope.root, receiptId]);
                  const restart = !!resume.checkpoint && !!resume.checkpointSession && resume.checkpointSession.appVersion === options.appVersion && !scope.dirty && !live.dirty &&
                    (resume.checkpointSession.sessionId !== command.session.sessionId ||
                     resume.checkpointSession.instanceId !== command.session.instanceId) &&
                    (!liveProof || !sameProductionSession(liveProof.session, command.session));
                  if ((!proof && !restart) || !resume.mediaDigest || !resume.selection || weights ||
                      (!restart && (resume.sourceRevision !== expectedRevision || proof?.baseline !== resume.baseline ||
                        gridMediaDigest(proof.media) !== resume.mediaDigest || proof.replacedArtwork !== resume.replacedArtwork ||
                        !isDeepStrictEqual(proof.grid, resume.grid) || !isDeepStrictEqual(proof.shotIds, resume.shotIds))) ||
                      gridBusy.has(prior.setId) || screeningBusy.has(receiptKey)) {
                    reply({ ok: true, data: historic }); return;
                  }
                  gridBusy.add(prior.setId);
                  screeningBusy.add(receiptKey);
                  void (async () => {
                    try {
                      if (!await rehearsalDrafts.isLatestScreening(projectId, scope.root, prior) || (!recoveringPredecessor && !await epochCurrent())) {
                        reply({ ok: true, data: historic }); return;
                      }
                      if (restart) {
                        const snapshot = options.readLiveProjectSnapshot?.(scope.root);
                        if (!snapshot || snapshot.dirty || snapshot.project.id !== projectId ||
                            snapshot.openInstanceId !== command.session.instanceId || snapshot.revision !== expectedRevision ||
                            gridCatalogDigest(snapshot.project) !== resume.baseline) {
                          reply({ ok: true, data: historic }); return;
                        }
                        const media = await pinGridMedia(scope.root, snapshot.project, resume.shotIds, resume.grid);
                        if (!gridMediaReady(media) || gridMediaDigest(media) !== resume.mediaDigest) {
                          reply({ ok: true, data: historic }); return;
                        }
                        proof = { session: command.session, root: scope.root, revision: expectedRevision, baseline: resume.baseline,
                          grid: resume.grid, shotIds: resume.shotIds, media, catalogUpdatedAt: snapshot.project.updatedAt,
                          ...(resume.replacedArtwork && { replacedArtwork: true }) };
                      }
                      if (!proof || !await currentScreeningMedia(proof, scope.root, command.session, expectedRevision) || socket.destroyed) {
                        reply({ ok: true, data: historic }); return;
                      }
                      if (recoveringPredecessor) {
                        if (!restart || !observed || !await currentScreeningMedia(proof, scope.root, command.session, expectedRevision) || socket.destroyed) {
                          reply({ ok: true, data: historic }); return;
                        }
                        const recovered = await rehearsalDrafts.recoverPrecedingScreeningEpoch(projectId, scope.root, prior, observed);
                        if (!recovered || !await currentScreeningMedia(proof, scope.root, command.session, expectedRevision) || socket.destroyed) {
                          reply({ ok: true, data: historic }); return;
                        }
                        resumedJournal = recovered;
                      }
                      if (restart) {
                        const existing = screeningQuarantine.get(prior.setId);
                        if (existing && sameProductionSession(existing.session, command.session) && existing.receiptId !== prior.receiptId ||
                            !existing && screeningQuarantine.size >= 128) {
                          reply({ ok: true, data: historic }); return;
                        }
                        screeningQuarantine.set(prior.setId, { receiptId: prior.receiptId, session: command.session });
                      }
                      const probe = await new Promise<DesktopAutomationResult>(resolve => dispatch(readyWindow, {
                        name: 'rehearsal', session: command.session, action: { kind: 'batch-shortlist', setId: prior.setId,
                          ranking: { ...resume.ranking, maxNewMeasurements: 0 }, ...resume.selection,
                          verifyCachedBasis: true },
                      }, undefined, async result => { resolve(result); return undefined; },
                      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
                      restart ? resume : undefined));
                      if (!probe.ok || probe.data.setId !== prior.setId || probe.data.revision !== expectedRevision ||
                          probe.data.baselineDigest !== resume.baseline || probe.data.status !== 'batch-shortlist' || probe.data.autoStatus === 'running') {
                        reply({ ok: true, data: historic }); return;
                      }
                      const parsed = z.object({ ranking: z.object({
                        rows: RetainedBatchScreeningSchema.shape.rows,
                        measurement: RetainedBatchScreeningSchema.shape.measurement,
                        observationProposal: z.object({ stages: z.object({ preparation: RetainedBatchScreeningSchema.shape.preparation }) }),
                      }) }).safeParse(probe.data);
                      if (!parsed.success || parsed.data.ranking.measurement.newMeasurements !== 0 ||
                          !isDeepStrictEqual(parsed.data.ranking.rows, resume.rows) ||
                          !isDeepStrictEqual(parsed.data.ranking.measurement.remainingIds, resume.measurement.remainingIds) ||
                          !isDeepStrictEqual(parsed.data.ranking.observationProposal.stages.preparation, resume.preparation) ||
                          !isDeepStrictEqual(await rehearsalDrafts.readScreening(projectId, scope.root, receiptId), prior) ||
                          !await currentScreeningMedia(proof, scope.root, command.session, expectedRevision) ||
                          !await rehearsalDrafts.isLatestScreening(projectId, scope.root, prior) || !await epochCurrent() ||
                          socket.destroyed || gridProofs.get(prior.setId) !== liveProof) {
                        reply({ ok: true, data: historic }); return;
                      }
                      if (restart) {
                        // Only Main's second phase may make the restored
                        // private group available to ordinary renderer actions.
                        const activated = await new Promise<DesktopAutomationResult>(resolve => dispatch(readyWindow, {
                          name: 'rehearsal', session: command.session, action: { kind: 'batch-shortlist', setId: prior.setId,
                            ranking: { ...resume.ranking, maxNewMeasurements: 0 }, ...resume.selection, verifyCachedBasis: true },
                        }, undefined, async result => { resolve(result); return undefined; },
                        undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
                        resume, prior.receiptId));
                        if (!activated.ok || activated.data.screeningActivated !== prior.receiptId ||
                            socket.destroyed || !await currentScreeningMedia(proof, scope.root, command.session, expectedRevision) ||
                            !await rehearsalDrafts.isLatestScreening(projectId, scope.root, prior) || !await epochCurrent() || socket.destroyed || gridProofs.get(prior.setId) !== liveProof) {
                          reply({ ok: true, data: historic }); return;
                        }
                        boundedBatchProof(gridProofs, prior.setId, proof);
                        screeningQuarantine.delete(prior.setId);
                      }
                      reply({ ok: true, data: { ...historic, ...(resumedJournal && { observationBudget: screeningBudgetView(resumedJournal) }), candidateAvailability: 'verified-current-grid',
                        resumeStatus: restart ? 'verified-restored-continuation-candidate' : 'verified-live-continuation-candidate',
                        remainingIds: resume.measurement.remainingIds,
                        newMeasurements: 0, requiresFreshReceipt: true, dispatchAuthorized: false } });
                    } catch { reply({ ok: true, data: historic }); }
                    finally { gridBusy.delete(prior.setId); screeningBusy.delete(receiptKey); }
                  })();
                });
                return;
              }
              if (action.kind === 'batch-screening-recall') { reply(failure('NOT_FOUND', '没有该初选回执。')); return; }
              if (await rehearsalDrafts.isDiscardedScreening(projectId, scope.root, receiptId)) {
                reply(failure('REVISION_CONFLICT', '该历史初选编号已明确清理，不得重新执行。')); return;
              }
              const proof = gridProofs.get(action.setId);
              if (!proof || !sameProductionSession(proof.session, command.session) || proof.root !== scope.root || proof.revision !== expectedRevision) {
                reply(failure('REVISION_CONFLICT', '需要当前已登记网格的初选依据。')); return;
              }
              const receiptKey = JSON.stringify([projectId, scope.root, receiptId]);
              if (gridBusy.has(action.setId) || screeningBusy.has(receiptKey)) {
                reply(failure('UNAVAILABLE', '原网格或初选回执正在核对。')); return;
              }
              gridBusy.add(action.setId);
              screeningBusy.add(receiptKey);
              const unknown: DesktopAutomationResult = { ok: false, code: 'COMMAND_FAILED', outcomeUnknown: true,
                message: '初选已登记但结果未知；请查询原编号，不要重复执行。' };
              let mediaVerified = false;
              try {
                mediaVerified = await currentScreeningMedia(proof, scope.root, command.session, expectedRevision);
                if (!await rehearsalDrafts.claimScreening(projectId, scope.root, { receiptId, projectId, setId: action.setId,
                  sourceRevision: expectedRevision, baseline: proof.baseline, requestDigest, status: 'outcome-unknown' })) {
                  gridBusy.delete(action.setId); screeningBusy.delete(receiptKey); reply(unknown); return;
                }
                if (socket.destroyed) { gridBusy.delete(action.setId); screeningBusy.delete(receiptKey); return; }
              } catch {
                gridBusy.delete(action.setId); screeningBusy.delete(receiptKey); reply(unknown); return;
              }
              dispatch(readyWindow, command, DESKTOP_AUTOMATION_TIMEOUT_MS, async result => {
                try {
                  if (!result.ok) return { ...result, outcomeUnknown: true };
                  const data = result.data;
                  const shape = z.object({ ranking: z.object({ rows: z.unknown(), measurement: z.unknown(),
                    observationProposal: z.object({ stages: z.object({ preparation: z.unknown() }) }) }),
                    recommendations: z.array(z.object({ id: z.uuid() })).max(5), checkpoint: BatchScreeningCheckpointSchema.optional() }).safeParse(data);
                  if (!shape.success || data.setId !== action.setId || data.revision !== expectedRevision ||
                      data.baselineDigest !== proof.baseline || data.status !== 'batch-shortlist')
                    return unknown;
                  const receipt = RetainedBatchScreeningSchema.safeParse({ receiptId, projectId, setId: action.setId,
                    sourceRevision: expectedRevision, baseline: proof.baseline, requestDigest, ranking: action.ranking, grid: proof.grid, shotIds: proof.shotIds,
                    ...(mediaVerified && await currentScreeningMedia(proof, scope.root, command.session, expectedRevision) &&
                      gridProofs.get(action.setId) === proof && { mediaDigest: gridMediaDigest(proof.media),
                        ...(proof.replacedArtwork && { replacedArtwork: true }),
                        selection: { ...(action.limit !== undefined && { limit: action.limit }), ...(action.preferredDirections && { preferredDirections: action.preferredDirections }) } }),
                    rows: shape.data.ranking.rows, measurement: shape.data.ranking.measurement,
                    preparation: shape.data.ranking.observationProposal.stages.preparation,
                    recommendedIds: shape.data.recommendations.map(row => row.id) });
                  if (!receipt.success) return unknown;
                  const live = await new Promise<Extract<DesktopAutomationResult, { ok: false }> | { ok: true; root: string; dirty: boolean; revision: number }>(resolve =>
                    readObservationScope(readyWindow, command.session, expectedRevision, resolve));
                  if (!live.ok || live.root !== scope.root) return unknown;
                  if (!live.dirty && !scope.dirty && receipt.data.mediaDigest && shape.data.checkpoint) {
                    receipt.data.checkpoint = shape.data.checkpoint;
                    receipt.data.checkpointSession = { sessionId: command.session.sessionId, instanceId: command.session.instanceId, appVersion: options.appVersion };
                    // Preserve historical measurement even when a complex
                    // native checkpoint does not fit the existing disk budget.
                    if (Buffer.byteLength(JSON.stringify(receipt.data)) > MAX_REHEARSAL_DRAFT_BYTES - 128) {
                      delete receipt.data.checkpoint;
                      delete receipt.data.checkpointSession;
                    }
                  }
                  if (!await rehearsalDrafts.retainScreening(projectId, scope.root, receipt.data))
                    return failure('REVISION_CONFLICT', '初选回执编号冲突。');
                  // Internal native deltas belong to the recovery owner, not
                  // the everyday shortlist response.
                  const { checkpoint: _checkpoint, ...publicData } = result.data;
                  void _checkpoint;
                  const registered = gridReply({ ...result, data: publicData }, proof);
                  if (!registered.ok) return registered;
                  const observationJournal = await rehearsalDrafts.readScreeningObservations(projectId, scope.root, action.setId);
                  const currentSnapshot = options.readLiveProjectSnapshot?.(scope.root);
                  const currentProject = currentSnapshot?.openInstanceId === command.session.instanceId &&
                    currentSnapshot.revision === expectedRevision && currentSnapshot.project.id === projectId &&
                    gridProofs.get(action.setId) === proof ? currentSnapshot.project : undefined;
                  // The renderer owns proposal geometry; Main owns acquired
                  // bytes. Project its shortlist only against the exact
                  // current durable media/baseline, never a historic guess.
                  const projected = receipt.data.checkpoint && currentProject && observationJournal &&
                    observationJournal.baseline === receipt.data.baseline && observationJournal.mediaDigest === receipt.data.mediaDigest
                    ? screeningShortlistView(registered.data, observationJournal, command.session, currentProject) : registered.data;
                  return { ok: true, data: { ...projected, screeningReceiptId: receiptId,
                    persistedEvidenceScope: 'historical-registration-only', restartCheckpoint: receipt.data.checkpoint ? 'retained' : 'not-retained' } };
                } catch {
                  return unknown;
                } finally { gridBusy.delete(action.setId); screeningBusy.delete(receiptKey); }
              });
            })().catch(() => reply(failure('COMMAND_FAILED', '无法安全读取既有初选回执。')));
          });
          return;
        }
        // A screening rebind holds the same grid lock as registration and
        // candidate preparation. Reject other live actions until its proof
        // finishes; status remains read-only and historical recall is above.
        // Two implicit saves can arrive in one workbench turn. Wait only for
        // an earlier read-only grid probe, then run our own authorization.
        if (action.kind === 'retain') {
          while (retentionProbes.has(action.setId)) {
            await retentionProbes.get(action.setId);
            if (socket.destroyed) return;
          }
        }
        if (('setId' in action && action.kind !== 'batch-status' && gridBusy.has(action.setId)) ||
            (action.kind === 'start-batch' && gridBusy.has(action.planId))) {
          reply(failure('UNAVAILABLE', '同一网格正在核对，等待原回执。')); return;
        }
        if (action.kind === 'style-camera-start' && action.replaceReviewId) {
          readObservationScope(readyWindow, command.session, action.expectedRevision, scope => {
            if (!scope.ok) { reply(scope); return; }
            void directorReviews.get(command.session.projectId, scope.root, action.replaceReviewId!).then(receipt => {
              if (!receipt || socket.destroyed) { if (!socket.destroyed) reply(failure('NOT_FOUND', '旧风格的正式回执不可用。')); return; }
              dispatch(readyWindow, command, undefined, undefined, undefined, undefined, receipt);
            }, error => reply(failure((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'NOT_FOUND' : 'COMMAND_FAILED', '无法核对旧风格的正式回执。')));
          });
          return;
        }
        if (action.kind === 'style-gaze-start' || action.kind === 'style-sound-start' || action.kind === 'style-scene-start') {
          const expectedRevision = action.expectedRevision;
          const gaze = action.kind === 'style-scene-start' ? action.gaze : action.kind === 'style-gaze-start' ? (() => {
            const { kind, expectedRevision, replaceReviewId, privateOccurrence, ...receipt } = action;
            void kind; void expectedRevision; void replaceReviewId; void privateOccurrence; return receipt;
          })() : undefined;
          const sound = action.kind === 'style-scene-start' ? action.sound : action.kind === 'style-sound-start' ? (() => {
            const { kind, expectedRevision, replaceReviewId, privateOccurrence, ...receipt } = action;
            void kind; void expectedRevision; void replaceReviewId; void privateOccurrence; return receipt;
          })() : undefined;
          if (command.session.sessionId !== sessionId) { reply(failure('STALE_SESSION', '请重新打开当前排练。')); return; }
          readObservationScope(readyWindow, command.session, expectedRevision, scope => {
            if (!scope.ok) { reply(scope); return; }
            void (async () => {
              const comparisons = [gaze?.comparison, sound?.comparison].filter(row => row !== undefined);
              for (const comparison of comparisons) {
                if (!await verifiedStyleComparison(comparison, scope.root, command.session, expectedRevision)) {
                  reply(failure('REVISION_CONFLICT', '对照的已认可原戏或授权已变化，请重新查找。')); return;
                }
              }
              const proof = sound ? await pinStyleSound(scope.root, command.session, expectedRevision, sound, action.privateOccurrence) : undefined;
              if (sound && !proof) { reply(failure('REVISION_CONFLICT', '所选原声或反应音效的实际素材版本未核对，请检查原文件。')); return; }
              const previous = action.replaceReviewId
                ? await directorReviews.get(command.session.projectId, scope.root, action.replaceReviewId) : undefined;
              if (action.replaceReviewId && !previous) {
                reply(failure('NOT_FOUND', '旧风格的正式回执不可用。')); return;
              }
              if (socket.destroyed) return;
              dispatch(readyWindow, command, undefined, result => {
                if (!result.ok) return result;
                if (typeof result.data.setId !== 'string' || result.data.revision !== expectedRevision)
                  return failure('REVISION_CONFLICT', '无法核对原声画排练回执。');
                if (gaze) {
                  styleGazeProofs.set(result.data.setId, { session: command.session, root: scope.root, revision: expectedRevision, receipt: gaze });
                  if (styleGazeProofs.size > 128) styleGazeProofs.delete(styleGazeProofs.keys().next().value!);
                }
                if (proof) {
                  styleSoundProofs.set(result.data.setId, proof);
                  if (styleSoundProofs.size > 128) styleSoundProofs.delete(styleSoundProofs.keys().next().value!);
                }
                return { ...result, data: { ...result.data, ...(proof && { soundMediaEvidence: 'actual-file-digests' }),
                  ...(comparisons.length && { comparisonStatus: 'approved-scene-checked' }) } };
              }, undefined, undefined, previous);
            })().catch(() => reply(failure('COMMAND_FAILED', '无法安全核对声画排练来源。')));
          });
          return;
        }
        if (action.kind === 'release' && !action.candidateId) {
          const gaze = styleGazeProofs.get(action.setId), sound = styleSoundProofs.get(action.setId);
          if (gaze && sameProductionSession(gaze.session, command.session) || sound && sameProductionSession(sound.session, command.session)) {
            dispatch(readyWindow, command, undefined, result => {
              if (result.ok) {
                if (gaze && sameProductionSession(gaze.session, command.session)) styleGazeProofs.delete(action.setId);
                if (sound && sameProductionSession(sound.session, command.session)) styleSoundProofs.delete(action.setId);
              }
              return result;
            });
            return;
          }
        }
        // The automatic runner can build private native deltas without reading
        // media. Before a known grid is actually observed or retained/adopted,
        // verify its original file proof instead of treating readiness as evidence.
        if (action.kind === 'preview' || action.kind === 'observe' || action.kind === 'retain' || action.kind === 'confirm') {
          const crossProof = crossBatchProofs.get(action.setId);
          if (crossProof) {
            if (action.kind === 'observe' && (action.continuous?.projectTimeline || action.continuous?.editorialSequenceId ||
                !crossProof.shotIds.includes(action.shotId)) || action.kind === 'preview' && !crossProof.shotIds.includes(action.shotId) ||
                !await recheckBatchProof(crossProof, command.session) || crossBatchProofs.get(action.setId) !== crossProof) {
              reply(failure('REVISION_CONFLICT', '跨批实际素材或观察范围已变化。')); return;
            }
            if (socket.destroyed) return;
          }
          const proof = gridProofs.get(action.setId);
          if (proof) {
            const scope = await new Promise<Parameters<Parameters<typeof readObservationScope>[3]>[0]>(resolve =>
              readObservationScope(readyWindow, command.session, proof.revision, resolve));
            if (!scope.ok) { reply(scope); return; }
            const live = () => {
              const snapshot = options.readLiveProjectSnapshot?.(scope.root);
              return snapshot?.openInstanceId === command.session.instanceId && snapshot.project.id === command.session.projectId &&
                snapshot.revision === proof.revision ? snapshot.project : undefined;
            };
            const project = live();
            if (!sameProductionSession(proof.session, command.session) || scope.root !== proof.root ||
                !project || gridCatalogDigest(project) !== proof.baseline) {
              reply(failure('REVISION_CONFLICT', '原网格实际素材证明不可用，请重新登记。')); return;
            }
            const media = await pinGridMedia(scope.root, project, proof.shotIds, proof.grid).catch(() => undefined);
            const current = live();
            const chosenIds = action.kind === 'observe' ? action.candidateIds : [action.candidateId];
            const isolated = media && proof.isolatedInvalidation &&
              isolatedGridMediaChanges(project, proof.shotIds, proof.grid, proof.media, media);
            // Candidate identity alone does not prove media for another
            // shot or a project/editorial range. Keep the original whole
            // grid check for any observation that can leave its scope.
            const withinGridMedia = action.kind === 'observe'
              ? proof.shotIds.includes(action.shotId) && !action.continuous?.projectTimeline &&
                !action.continuous?.editorialSequenceId && !action.continuous?.editorialOccurrenceId
              : action.kind === 'preview' ? proof.shotIds.includes(action.shotId) : true;
            const scoped = withinGridMedia && !!isolated?.length &&
              isolated.every(id => proof.isolatedInvalidation!.assetIds.includes(id)) &&
              chosenIds.every(id => proof.isolatedInvalidation!.preservedIds.includes(id));
            // Casting confirmations always need their exact native ready-row
            // proof, including a fully-ready registration or a preserved row
            // after isolated invalidation. Unknown alternative media is only
            // permissible when absent from the baseline and selected rows.
            const casting = proof.grid.axes.some(axis => axis.kind === 'casting-role' || axis.kind === 'casting-skin');
            const castingConfirmation = casting && action.kind === 'confirm';
            const initiallyIncomplete = !gridMediaReady(proof.media);
            let independent = false;
            if (withinGridMedia && media && !proof.media.unresolved && !proof.media.truncated &&
                !media.unresolved && !media.truncated && casting && (castingConfirmation || initiallyIncomplete)) {
              const required = new Set<string>();
              let valid = chosenIds.length > 0;
              for (const shotId of proof.shotIds) {
                const closure = projectShotAssetClosure(project, shotId);
                if (!closure || closure.issueCount) { valid = false; break; }
                for (const id of closure.assetIds) required.add(id);
              }
              const remaining = new Set(chosenIds);
              for (let offset = 0; valid && remaining.size && offset < 100; offset += 32) {
                const page = await new Promise<DesktopAutomationResult>(resolve => dispatch(readyWindow,
                  { name: 'rehearsal', session: command.session, action: { kind: 'batch-status', setId: action.setId, offset, limit: 32 } },
                  undefined, async result => { resolve(result); return undefined; }));
                if (!page.ok || page.data.status !== 'batch-status' || page.data.setId !== action.setId ||
                    page.data.revision !== proof.revision || page.data.baselineDigest !== proof.baseline) { valid = false; break; }
                const rows = z.array(z.object({ id: z.uuid(), status: z.string(), producerVersion: z.hash('sha256').optional(),
                  assetIds: z.array(z.uuid()).max(256).optional() })).max(32).safeParse(page.data.rows);
                if (!rows.success) { valid = false; break; }
                for (const row of rows.data) if (remaining.has(row.id)) {
                  if (row.status !== 'ready' || !row.producerVersion || !row.assetIds) { valid = false; break; }
                  remaining.delete(row.id);
                  for (const id of row.assetIds) required.add(id);
                }
              }
              if (valid && !remaining.size && required.size <= 256) {
                // Re-read after renderer round trips. Original unknown bytes
                // cannot be silently promoted just because they appear later.
                const pin = await pinProjectMedia(scope.root, project, required).catch(() => undefined);
                const original = new Map(proof.media.rows.map(row => [row.assetId, row]));
                const matches = (checked: GridMediaPin) => gridMediaReady(checked) && checked.rows.every(row =>
                  original.get(row.assetId)?.health === 'ready' && original.get(row.assetId)?.sha256 === row.sha256);
                independent = !!pin && matches(pin);
                if (independent && castingConfirmation) finalCastingMedia = async () => {
                  const latest = live();
                  if (!latest || gridCatalogDigest(latest) !== proof.baseline || gridProofs.get(action.setId) !== proof) return false;
                  const final = await pinProjectMediaForCommit(scope.root, latest, required);
                  const current = live();
                  return !!final && matches(final.pin) && !!current && gridCatalogDigest(current) === proof.baseline &&
                    gridProofs.get(action.setId) === proof && final.stillCurrent();
                };
              }
            }
            if (proof.replacedArtwork && !withinGridMedia || !media || castingConfirmation && !finalCastingMedia ||
                !scoped && !(initiallyIncomplete && independent) && (!gridMediaReady(media) || !isDeepStrictEqual(proof.media, media)) || !current ||
                gridCatalogDigest(current) !== proof.baseline || !live() || gridCatalogDigest(live()!) !== proof.baseline || gridProofs.get(action.setId) !== proof) {
              reply(failure('REVISION_CONFLICT', media && gridMediaConflict(proof.media, media) || '原网格实际素材已变化，请重新登记。')); return;
            }
            if (socket.destroyed) return;
          } else if (!crossProof) {
            const id = action.setId;
            if (gridBusy.has(id)) { reply(failure('UNAVAILABLE', '同一网格正在核对，等待原回执。')); return; }
            gridBusy.add(id);
            const probe = new Promise<DesktopAutomationResult>(resolve => dispatch(readyWindow,
              { name: 'rehearsal', session: command.session, action: { kind: 'batch-status', setId: id, limit: 1 } },
              undefined, async result => { resolve(result); return undefined; }));
            if (action.kind === 'retain') retentionProbes.set(id, probe);
            const page = await probe.finally(() => { gridBusy.delete(id); retentionProbes.delete(id); });
            if (socket.destroyed) return;
            if (page.ok && (page.data.status !== 'batch-status' || page.data.setId !== id ||
                'gridVersion' in page.data || 'baselineDigest' in page.data || 'crossBatchBridge' in page.data)) {
              reply(failure('REVISION_CONFLICT', '原网格实际素材证明已不存在，请重新登记。')); return;
            }
            // Non-batch rehearsals have no batch page. Leave their original
            // media/confirmation handlers in charge; transport failures must
            // not bypass the proof check.
            if (!page.ok && page.code !== 'INVALID_REQUEST' && page.code !== 'NOT_FOUND') { reply(page); return; }
          }
        }
        // Ordinary registration retains the real dependency byte pin too.
        // Its normal native path remains available when no proof can be
        // established; such a batch simply cannot enter a cross-batch merge.
        if (action.kind === 'start-batch' && !action.grid && options.readLiveProjectSnapshot) {
          const id = action.planId;
          gridBusy.add(id);
          readObservationScope(readyWindow, command.session, action.expectedRevision, scope => {
            void (async () => {
              let proof: BatchMediaProof | undefined;
              if (scope.ok) try {
                const snapshot = options.readLiveProjectSnapshot?.(scope.root);
                if (snapshot && snapshot.openInstanceId === command.session.instanceId &&
                    snapshot.project.id === command.session.projectId && snapshot.revision === action.expectedRevision) {
                  const extra = (action.variants ?? []).flatMap(variant => variant.operations.flatMap(op =>
                    op.name === 'audio.place' ? [op.assetId] : op.name === 'audio.edit' && op.edit.kind === 'replace-source' ?
                      [op.edit.assetId] : op.name === 'shot.artwork-return' ? [op.input.originalAssetId, op.input.replacementAssetId] : []));
                  const media = await pinGridMedia(scope.root, snapshot.project, action.shotIds, undefined, extra);
                  const candidate = { session: command.session, root: scope.root, revision: action.expectedRevision,
                    baseline: gridCatalogDigest(snapshot.project), shotIds: action.shotIds, media };
                  if (gridMediaReady(media) && batchMediaLive(candidate, command.session)) proof = candidate;
                }
              } catch { /* ordinary native registration remains available */ }
              if (socket.destroyed) { gridBusy.delete(id); return; }
              dispatch(readyWindow, command, undefined, async result => {
                try {
                  if (proof && result.ok && result.data.status === 'batch-registered' && result.data.registration === 'new' &&
                      result.data.setId === id && result.data.revision === action.expectedRevision &&
                      await recheckBatchProof(proof, command.session)) {
                    boundedBatchProof(ordinaryBatchProofs, id, proof);
                    return { ...result, data: { ...result.data, mediaEvidence: 'actual-file-digests', mediaEvidenceScope: 'registration-only' } };
                  }
                  return result;
                } finally { gridBusy.delete(id); }
              });
            })();
          });
          return;
        }
        if (action.kind === 'combine-batches') {
          const ids = [...new Set(action.picks.map(row => row.setId))];
          const source = (id: string) => gridProofs.get(id) ?? ordinaryBatchProofs.get(id);
          const proofs = ids.map(source);
          if (ids.some(id => gridBusy.has(id)) || proofs.some(proof => !proof ||
              'isolatedInvalidation' in proof && proof.isolatedInvalidation ||
              proof.revision !== action.expectedRevision || !gridMediaReady(proof.media))) {
            reply(failure('REVISION_CONFLICT', '跨批来源没有已登记的实际素材证明或正在核对。')); return;
          }
          const common = proofs[0]!;
          const scopeKey = JSON.stringify([...common.shotIds].sort());
          if (proofs.some(proof => proof!.root !== common.root || proof!.baseline !== common.baseline ||
              !sameProductionSession(proof!.session, command.session) || JSON.stringify([...proof!.shotIds].sort()) !== scopeKey)) {
            reply(failure('REVISION_CONFLICT', '跨批素材基线或镜头范围不兼容。')); return;
          }
          for (const id of ids) gridBusy.add(id);
          const unlock = () => ids.forEach(id => gridBusy.delete(id));
          void (async () => {
            try {
              const mediaRows = new Map<string, GridMediaPin['rows'][number]>();
              for (const proof of proofs) for (const row of proof!.media.rows) {
                const previous = mediaRows.get(row.assetId);
                if (previous && !isDeepStrictEqual(previous, row)) {
                  unlock(); reply(failure('REVISION_CONFLICT', '跨批次原始素材版本不一致。')); return;
                }
                mediaRows.set(row.assetId, row);
              }
              const combined: BatchMediaProof = { ...common, media: { rows: [...mediaRows.values()].sort((a, b) => a.assetId.localeCompare(b.assetId)), unresolved: 0 } };
              if (!await recheckBatchProof(combined, command.session) || ids.some((id, i) => source(id) !== proofs[i]) || socket.destroyed) {
                unlock(); reply(failure('REVISION_CONFLICT', '跨批实际素材或工程版本变化。')); return;
              }
              dispatch(readyWindow, command, undefined, async result => {
                try {
                  if (!result.ok || result.data.status === 'conflict') return result;
                  const shape = z.object({ setId: z.uuid(), baselineDigest: z.hash('sha256'),
                    sourceBatches: z.array(z.object({ setId: z.uuid(), candidateId: z.uuid(), candidateVersion: z.int().positive() })) }).safeParse(result.data);
                  if (!shape.success || shape.data.baselineDigest !== common.baseline ||
                      !isDeepStrictEqual(shape.data.sourceBatches, action.picks.map(row => ({
                        setId: row.setId, candidateId: row.pick.candidateId, candidateVersion: row.candidateVersion,
                      }))) || !await recheckBatchProof(combined, command.session) || ids.some((id, i) => source(id) !== proofs[i]))
                    return failure('REVISION_CONFLICT', '不能证明确切跨批回执；不授予合版素材授权。');
                  boundedBatchProof(crossBatchProofs, shape.data.setId, combined);
                  return { ...result, data: { ...result.data, mediaEvidence: 'actual-file-digests', mediaEvidenceScope: 'checked-for-this-request' } };
                } finally { unlock(); }
              });
            } catch { unlock(); reply(failure('COMMAND_FAILED', '跨批实际素材证明不可用。')); }
          })();
          return;
        }
        const gridStart = action.kind === 'start-batch' && action.grid ? action : undefined;
        const gridRebuild = action.kind === 'batch-rebuild' ? action : undefined;
        const gridRefresh = action.kind === 'batch-refresh-media' ? action : undefined;
        const gridReplace = action.kind === 'batch-replace-artwork' ? action : undefined;
        // A row may be prepared well after registration. A known file pin
        // must not certify later preparation against silently replaced bytes.
        const gridAdvance = action.kind === 'batch-advance' &&
          gridProofs.has(action.setId) ? action : undefined;
        if (gridStart || gridRebuild || gridAdvance || gridRefresh || gridReplace) {
          const expectedRevision = (gridStart ?? gridRebuild ?? gridAdvance ?? gridRefresh ?? gridReplace)!.expectedRevision;
          if (command.session.sessionId !== sessionId) {
            reply(failure('STALE_SESSION', 'The requested desktop session is no longer active.')); return;
          }
          const id = gridStart?.planId ?? (gridRebuild ?? gridAdvance ?? gridRefresh ?? gridReplace)!.setId;
          if (gridBusy.has(id)) { reply(failure('UNAVAILABLE', '同一网格正在核对，等待原回执。')); return; }
          gridBusy.add(id);
          const finish = (result: DesktopAutomationResult) => { gridBusy.delete(id); reply(result); };
          readObservationScope(readyWindow, command.session, expectedRevision, scope => {
            if (!scope.ok) { finish(scope); return; }
            void (async () => {
              try {
                const live = () => {
                  const snapshot = options.readLiveProjectSnapshot?.(scope.root);
                  return snapshot?.openInstanceId === command.session.instanceId && snapshot.project.id === command.session.projectId &&
                    snapshot.revision === expectedRevision ? snapshot.project : undefined;
                };
                const project = live();
                if (!project) { finish(failure('REVISION_CONFLICT', '正式工程的素材基线尚未同步，请重新核对。')); return; }
                const baseline = gridCatalogDigest(project);
                const stored = gridProofs.get(id);
                const existing = stored && sameProductionSession(stored.session, command.session) && stored.root === scope.root ? stored : undefined;
                if ((gridRebuild || gridAdvance || gridRefresh) && (!existing || existing.revision !== expectedRevision ||
                    existing.baseline !== baseline || (gridRebuild ?? gridRefresh) && (gridRebuild ?? gridRefresh)!.expectedBaseline !== baseline)) {
                  finish(failure('REVISION_CONFLICT', '原网格实际素材版本无法核对；原编号只作历史，须重新登记。')); return;
                }
                if (gridReplace && (!existing || existing.revision >= expectedRevision ||
                    gridReplace.expectedBaseline !== existing.baseline || !gridMediaReady(existing.media))) {
                  finish(failure('REVISION_CONFLICT', '原网格新版本更新缺少可信旧基线。')); return;
                }
                const shotIds = gridStart?.shotIds ?? existing!.shotIds;
                let grid = gridStart?.grid ?? existing!.grid;
                if (gridReplace) {
                  const { oldAssetId, newAssetId } = gridReplace;
                  const newAsset = project.assets.find(asset => asset.id === newAssetId);
                  const oldAsset = project.assets.find(asset => asset.id === oldAssetId);
                  if (oldAsset?.kind !== 'image' || newAsset?.kind !== 'image' || !newAsset.sha256 ||
                      !grid.axes.some(axis => axis.kind === 'artwork-source' && axis.values.includes(oldAssetId)) ||
                      gridCatalogDigest({ ...project, updatedAt: existing!.catalogUpdatedAt,
                        assets: project.assets.filter(asset => asset.id !== newAssetId) }) !== existing!.baseline) {
                    finish(failure('REVISION_CONFLICT', '只允许追加独立的新版本图片，其他正式工程变化须另行核对。')); return;
                  }
                  grid = { ...grid, axes: grid.axes.map(axis => axis.kind === 'artwork-source'
                    ? { ...axis, values: axis.values.map(id => id === oldAssetId ? newAssetId : id) } : axis) };
                }
                const media = await pinGridMedia(scope.root, project, shotIds, grid);
                const confirmed = await new Promise<Parameters<Parameters<typeof readObservationScope>[3]>[0]>(resolve =>
                  readObservationScope(readyWindow, command.session, expectedRevision, resolve));
                if (!confirmed.ok) { finish(confirmed); return; }
                const current = live();
                if (confirmed.root !== scope.root || !current || gridCatalogDigest(current) !== baseline || socket.destroyed) {
                  finish(failure('REVISION_CONFLICT', '核对素材期间工程已变化，请重新登记。')); return;
                }
                if (gridReplace) {
                  const { oldAssetId, newAssetId } = gridReplace;
                  const other = (pin: GridMediaPin, excluded: string) => pin.rows.filter(row => row.assetId !== excluded);
                  if (!gridMediaReady(media) || media.rows.some(row => row.assetId === oldAssetId) ||
                      !media.rows.some(row => row.assetId === newAssetId) ||
                      !existing!.media.rows.some(row => row.assetId === oldAssetId) ||
                      !isDeepStrictEqual(other(existing!.media, oldAssetId), other(media, newAssetId))) {
                    finish(failure('REVISION_CONFLICT', '原场或其余候选的实际素材无法保持不变。')); return;
                  }
                  // A legal appended image may move the grid to a new proof,
                  // but never let it escape an outstanding paid reservation.
                  const priorJournal = await rehearsalDrafts.readScreeningObservations(command.session.projectId, scope.root, id);
                  if (priorJournal && (priorJournal.baseline !== existing!.baseline || priorJournal.mediaDigest !== gridMediaDigest(existing!.media) ||
                      priorJournal.jobs.some(job => !job.evidence && !screeningObservationUnstarted(job)))) {
                    finish(failure('UNAVAILABLE', '初选观察原任务结果未知或旧预算依据不匹配；不得变更观察依据。')); return;
                  }
                  // The journal has two bounded recovery endpoints. A later
                  // rotation may replace the alternate only after the actual
                  // saved project is one of the two endpoints it will retain.
                  // Otherwise discarding unsaved edits could strand the last
                  // saved source despite all original paid evidence surviving.
                  if (priorJournal?.epochPredecessor) {
                    const projects = options.seriesTemplates?.projects ?? new (await import('../services/ProjectService')).ProjectService();
                    const saved = await projects.openReadOnly(scope.root).catch(() => undefined);
                    const savedBaseline = saved && gridCatalogDigest(saved.project);
                    if (!saved || saved.project.id !== command.session.projectId ||
                        (savedBaseline !== existing!.baseline && savedBaseline !== baseline)) {
                      finish(failure('REVISION_CONFLICT', '请先保存当前画稿版本，或放弃未保存修改并恢复原初选，再继续更换画稿。')); return;
                    }
                  }
                  // Keep the existing durable authority until Main has an exact
                  // prepared successor. For a paid epoch the native command is
                  // first a read-only preparation with the original receipt.
                  const retained = priorJournal && await rehearsalDrafts.latestScreeningForSet(command.session.projectId, scope.root, id);
                  const checkpoint = priorJournal?.epochCheckpoint;
                  const preceding = checkpoint && retained && checkpoint.receiptId === retained.receiptId &&
                    checkpoint.generation === retained.generation && checkpoint.baseline === existing!.baseline &&
                    checkpoint.mediaDigest === gridMediaDigest(existing!.media) ? checkpoint : retained;
                  if (priorJournal && (!retained || !preceding?.checkpoint || !preceding.selection ||
                      !preceding.ranking.allPrepared || preceding.baseline !== existing!.baseline ||
                      preceding.mediaDigest !== gridMediaDigest(existing!.media))) {
                    finish(failure('REVISION_CONFLICT', '原初选续作依据尚未核对；保留原预算和计划。')); return;
                  }
                  dispatch(readyWindow, command, undefined, async result => {
                    try {
                      if (!result.ok) return result;
                      if (result.data.status !== 'batch-artwork-replaced' || result.data.setId !== id ||
                          result.data.revision !== expectedRevision || result.data.baselineDigest !== baseline ||
                          gridProofs.get(id) !== existing)
                        return failure('REVISION_CONFLICT', '无法核对新画稿网格回执。');
                      const repinned = await pinGridMedia(scope.root, project, shotIds, grid);
                      const final = live();
                      if (!final || gridCatalogDigest(final) !== baseline || gridProofs.get(id) !== existing ||
                          !isDeepStrictEqual(repinned, media))
                        return failure('REVISION_CONFLICT', '更新期间工程或素材已改变；不授予新证明。');
                      const proof: GridProof = { session: command.session, root: scope.root, revision: expectedRevision,
                        baseline, shotIds, grid, media, catalogUpdatedAt: project.updatedAt, replacedArtwork: true };
                      const resultRows = z.object({ total: z.int().min(1).max(100), preservedIds: z.array(z.uuid()).max(100),
                        invalidatedRows: z.array(z.object({ id: z.uuid(), status: z.literal('released') })).max(100) }).safeParse(result.data);
                      if (!resultRows.success || new Set([...resultRows.data.preservedIds, ...resultRows.data.invalidatedRows.map(row => row.id)]).size !== resultRows.data.total ||
                          resultRows.data.preservedIds.length + resultRows.data.invalidatedRows.length !== resultRows.data.total)
                        return failure('REVISION_CONFLICT', '无法核对新画稿保留与失效的候选编号。');
                      let recovery: { prior: RetainedBatchScreening; preceding: RetainedBatchScreening; successor: RetainedBatchScreening } | undefined;
                      if (retained && preceding) {
                        const prepared = z.object({ status: z.literal('batch-shortlist'), setId: z.uuid(), revision: z.int().nonnegative(),
                          baselineDigest: z.hash('sha256'), checkpoint: BatchScreeningCheckpointSchema, ranking: z.object({
                            rows: RetainedBatchScreeningSchema.shape.rows, measurement: RetainedBatchScreeningSchema.shape.measurement,
                            observationProposal: z.object({ stages: z.object({ preparation: RetainedBatchScreeningSchema.shape.preparation }) }),
                          }), recommendations: z.array(z.object({ id: z.uuid() })).max(5) }).safeParse(result.data.epochScreening);
                        if (!prepared.success || prepared.data.setId !== id || prepared.data.revision !== expectedRevision ||
                            prepared.data.baselineDigest !== baseline || prepared.data.ranking.measurement.newMeasurements !== 0 ||
                            !isDeepStrictEqual(prepared.data.checkpoint.rows.map(row => row.id).sort(),
                              [...resultRows.data.preservedIds, ...resultRows.data.invalidatedRows.map(row => row.id)].sort()))
                          return failure('REVISION_CONFLICT', '新画稿的续作 checkpoint 未核对；保留原计划。');
                        const successor = RetainedBatchScreeningSchema.safeParse({
                          ...preceding, sourceRevision: expectedRevision, baseline, mediaDigest: gridMediaDigest(media),
                          replacedArtwork: true, grid, checkpoint: prepared.data.checkpoint,
                          checkpointSession: { sessionId: command.session.sessionId, instanceId: command.session.instanceId, appVersion: options.appVersion },
                          ranking: { ...preceding.ranking, maxNewMeasurements: 0 }, rows: prepared.data.ranking.rows,
                          measurement: prepared.data.ranking.measurement,
                          preparation: prepared.data.ranking.observationProposal.stages.preparation,
                          recommendedIds: prepared.data.recommendations.map(row => row.id),
                        });
                        if (!successor.success || !await currentScreeningMedia(proof, scope.root, command.session, expectedRevision) ||
                            gridProofs.get(id) !== existing || socket.destroyed)
                          return failure('REVISION_CONFLICT', '新画稿的续作 checkpoint 已变化；保留原计划。');
                        recovery = { prior: retained, preceding, successor: successor.data };
                      }
                      const rotated = await rehearsalDrafts.rotateScreeningObservations(command.session.projectId, scope.root, id, priorJournal,
                        { baseline, mediaDigest: gridMediaDigest(media) }, resultRows.data.preservedIds, recovery);
                      if (!rotated) return failure('REVISION_CONFLICT', '初选预算的新依据未核对；保留原任务凭证，不重新预约。');
                      if (recovery) {
                        // The durable checkpoint and paid budget move in one
                        // write. Until native activation is verified, the old
                        // live grid stays quarantined and exact recall can
                        // recover the new epoch even across close/reopen.
                        screeningQuarantine.set(id, { receiptId: recovery.prior.receiptId, session: command.session });
                      }
                      if (!await currentScreeningMedia(proof, scope.root, command.session, expectedRevision) ||
                          gridProofs.get(id) !== existing || socket.destroyed)
                        return failure('REVISION_CONFLICT', '初选预算的新依据未核对；保留原任务凭证，不重新预约。');
                      let committed: DesktopAutomationResult = result;
                      if (recovery) {
                        committed = await new Promise<DesktopAutomationResult>(resolve => dispatch(readyWindow, command, undefined, async value => {
                          resolve(value); return undefined;
                        }));
                        if (!committed.ok || committed.data.status !== 'batch-artwork-replaced' ||
                            committed.data.setId !== id || committed.data.revision !== expectedRevision ||
                            committed.data.baselineDigest !== baseline ||
                            !isDeepStrictEqual(committed.data.preservedIds, result.data.preservedIds) ||
                            !isDeepStrictEqual(committed.data.invalidatedRows, result.data.invalidatedRows) ||
                            !isDeepStrictEqual(committed.data.discardedDerivedIds, result.data.discardedDerivedIds) ||
                            !await currentScreeningMedia(proof, scope.root, command.session, expectedRevision) ||
                            gridProofs.get(id) !== existing || socket.destroyed)
                          return failure('REVISION_CONFLICT', '新初选已留存，当前编辑器尚未核对；请恢复原编号。');
                        screeningQuarantine.delete(id);
                      }
                      gridProofs.set(id, proof);
                      return gridReply(committed, proof, true);
                    } catch { return failure('COMMAND_FAILED', '无法核对替换后的实际素材。'); }
                    finally { gridBusy.delete(id); }
                  }, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
                    undefined, undefined, preceding || undefined);
                  return;
                }
                if (gridRefresh) {
                  const changes = isolatedGridMediaChanges(project, shotIds, grid, existing!.media, media);
                  if (!changes?.length || !isDeepStrictEqual(changes, [...gridRefresh.changedAssetIds].sort())) {
                    finish(failure('REVISION_CONFLICT', '仅允许独立换源选项的确切素材变化；原工程依赖或未知版本变化须重新登记。')); return;
                  }
                  dispatch(readyWindow, command, undefined, async result => {
                    try {
                      if (!result.ok) return result;
                      if (result.data.status !== 'batch-media-refreshed' || result.data.setId !== id ||
                          result.data.revision !== expectedRevision || result.data.baselineDigest !== baseline ||
                          gridProofs.get(id) !== existing)
                        return failure('REVISION_CONFLICT', '无法核对原网格素材刷新回执。');
                      const repinned = await pinGridMedia(scope.root, project, shotIds, grid);
                      const final = live();
                      if (!final || gridCatalogDigest(final) !== baseline || gridProofs.get(id) !== existing ||
                          !isDeepStrictEqual(repinned, media))
                        return failure('REVISION_CONFLICT', '素材刷新期间文件或工程已变化；旧素材证明不更新。');
                      const receipt = z.object({ preservedIds: z.array(z.uuid()).max(100) }).safeParse(result.data);
                      if (!receipt.success) return failure('REVISION_CONFLICT', '无法核对保留的原网格行。');
                      // Keep the original registered pin. Damaged/new bytes
                      // cannot become valid artwork just through re-pinning.
                      // Only explicitly unaffected original IDs can use the
                      // scoped compatibility path while damage persists.
                      const updated: GridProof = { ...existing!, isolatedInvalidation: {
                        assetIds: changes, preservedIds: receipt.data.preservedIds,
                      } };
                      gridProofs.set(id, updated);
                      return { ...result, data: { ...result.data, mediaEvidence: 'isolated-invalidated-rows',
                        invalidatedAssetIds: changes, retainedOriginalMediaPin: true } };
                    } catch {
                      return failure('COMMAND_FAILED', '无法核对刷新后的实际素材。');
                    } finally { gridBusy.delete(id); }
                  });
                  return;
                }
                // A duplicate plan ID may not reset its original file proof.
                // Rebuild uses the exact old proof and never promotes unknown
                // old bytes simply because the file exists now.
                if (existing && (existing.revision !== expectedRevision || existing.baseline !== baseline ||
                    gridRebuild && !gridMediaReady(existing.media) || !isDeepStrictEqual(existing.media, media))) {
                  finish(failure('REVISION_CONFLICT', gridMediaConflict(existing.media, media) ?? '原网格素材或目录版本已变化，请重新登记。')); return;
                }
                if (gridRebuild && !gridMediaReady(media)) {
                  finish(failure('REVISION_CONFLICT', gridMediaConflict(existing!.media, media) ?? '原网格素材版本未核对。')); return;
                }
                dispatch(readyWindow, command, undefined, result => {
                  gridBusy.delete(id);
                  if (!result.ok) return result;
                  if (gridStart) {
                    if (result.data.setId !== id || result.data.revision !== expectedRevision ||
                        result.data.baselineDigest !== baseline || result.data.status !== 'batch-registered')
                      return failure('REVISION_CONFLICT', '无法核对网格登记回执。');
                    if (result.data.registration === 'new') {
                      const proof: GridProof = { session: command.session, root: scope.root, revision: expectedRevision, baseline, shotIds, grid, media, catalogUpdatedAt: project.updatedAt };
                      gridProofs.set(id, proof);
                      if (gridProofs.size > 128) gridProofs.delete(gridProofs.keys().next().value!);
                      return gridReply(result, proof, !gridStart.autoAdvance);
                    }
                    // Existing plans without their original Main receipt
                    // cannot claim a file version after an eviction or retry.
                    return gridReply(result, gridProofs.get(id) === existing ? existing : undefined, !gridStart.autoAdvance);
                  }
                  return gridReply(result, existing, true);
                });
              } catch {
                finish(failure('COMMAND_FAILED', '无法安全核对网格素材版本，未重建原方案。'));
              }
            })();
          });
          return;
        }
        // A live renderer can retain a grid after Main evicts its bounded
        // proof. Ask its read-only owner before dispatching an otherwise
        // ordinary advance; never recreate that missing proof from today's
        // bytes. Serialize with grid registration/release until the reply.
        if (action.kind === 'batch-advance') {
          const id = action.setId;
          if (gridBusy.has(id)) { reply(failure('UNAVAILABLE', '同一网格正在核对，等待原回执。')); return; }
          gridBusy.add(id);
          dispatch(readyWindow, { name: 'rehearsal', session: command.session,
            action: { kind: 'batch-status', setId: id, limit: 1 } }, undefined, async result => {
            if (!result.ok || result.data.setId !== id || result.data.status !== 'batch-status' ||
                'gridVersion' in result.data || 'baselineDigest' in result.data) {
              gridBusy.delete(id);
              return result.ok ? failure('REVISION_CONFLICT', '原网格实际素材证明已不存在，请重新登记。') : result;
            }
            if (socket.destroyed) { gridBusy.delete(id); return undefined; }
            dispatch(readyWindow, command, undefined, advanced => { gridBusy.delete(id); return advanced; });
            return undefined;
          });
          return;
        }
        if (action.kind === 'batch-status' || action.kind === 'batch-shortlist' || action.kind === 'release' ||
            action.kind === 'derive' || action.kind === 'combine') {
          const proof = gridProofs.get(action.setId);
          const sourceProof = proof ?? ordinaryBatchProofs.get(action.setId) ?? crossBatchProofs.get(action.setId);
          if (sourceProof && sameProductionSession(sourceProof.session, command.session)) {
            const modifiesGrid = action.kind !== 'batch-status';
            if (modifiesGrid) gridBusy.add(action.setId);
            dispatch(readyWindow, command, undefined, result => {
              if (modifiesGrid) gridBusy.delete(action.setId);
              if (result.ok && action.kind === 'release' && !action.candidateId) {
                if (gridProofs.get(action.setId) === proof) gridProofs.delete(action.setId);
                if (ordinaryBatchProofs.get(action.setId) === sourceProof) ordinaryBatchProofs.delete(action.setId);
                if (crossBatchProofs.get(action.setId) === sourceProof) crossBatchProofs.delete(action.setId);
                return result;
              }
              return action.kind === 'batch-status' || action.kind === 'batch-shortlist' ? gridReply(result, proof) : result;
            });
            return;
          }
        }
        const starting = action.kind === 'repair-start' && action.scope.tier === 'continuous' ? action : undefined;
        const follow = action.kind === 'repair-derive' || action.kind === 'repair-review' ? action : undefined;
        const tracked = follow && trackedRepairs.get(follow.setId);
        if (starting || follow && tracked) {
          if (follow && tracked && (follow.expectedRevision !== tracked.revision || command.session.instanceId !== tracked.instanceId)) {
            reply(failure('REVISION_CONFLICT', '试修所依据的镜头已经变化，请重新明确授权。'));
            return;
          }
          if (command.session.sessionId !== sessionId) {
            reply(failure('STALE_SESSION', 'The requested desktop session is no longer active.'));
            return;
          }
          const expectedRevision = (starting ?? follow)!.expectedRevision;
          readObservationScope(readyWindow, command.session, expectedRevision, scope => {
            if (!scope.ok) { reply(scope); return; }
            const bound = { root: scope.root, projectId: command.session.projectId };
            void (async () => {
              if (socket.destroyed) return;
              if (starting) {
                const { shotId, maxAttempts } = starting.scope;
                const faceScope = 'facePartId' in starting.scope ? starting.scope : undefined;
                const markerId = 'facePartId' in starting.scope ? starting.scope.expressionEventId : starting.scope.markerId;
                const faceOccurrence = faceScope ? faceScope.occurrence?.occurrenceId ?? 'source' : undefined;
                let singleOwner = false;
                if (faceScope) {
                  try { singleOwner = await verifyFaceRepair(scope.root, command.session, starting.expectedRevision, faceScope); }
                  catch { reply(failure('REVISION_CONFLICT', '没有核验到同一处实际缺件、唯一获准原脸及保护范围。')); return; }
                }
                const directory = await repairBudget.locate({ ...bound, shotId, markerId, faceOccurrence,
                  faceSequenceId: faceScope?.occurrence?.sequenceId, singleOwner });
                if (unconfirmedRepairStops.has(directory)) { reply(unconfirmedRepairStop()); return; }
                const status = await repairBudget.read(directory);
                if (unconfirmedRepairStops.has(directory)) { reply(unconfirmedRepairStop()); return; }
                const limit = Math.min(MAX_AUTONOMOUS_REPAIR_ROUNDS, maxAttempts);
                // Continuous is the agent-driven scope. Older callers that omit
                // the flag must not opt out of accounting for the same suspicion.
                const trackedStart = { ...command, action: { ...starting,
                  scope: { ...starting.scope, durableLocalBudget: true as const } } };
                dispatch(readyWindow, trackedStart, undefined, result => {
                  if (result.ok && result.data.status === 'repair-ready' && typeof result.data.setId === 'string') {
                    const original = z.object({ shotId: z.uuid(), markerId: z.uuid() }).safeParse(result.data.source);
                    if (!original.success || original.data.shotId !== shotId || original.data.markerId !== markerId ||
                        result.data.revision !== starting.expectedRevision)
                      return failure('REVISION_CONFLICT', '未核对到原试修范围。');
                    const originals = faceScope && z.array(z.object({ id: z.uuid(), version: z.int().positive(), changed: z.literal(0) })).length(1)
                      .safeParse(result.data.candidates);
                    trackedRepairs.set(result.data.setId, { shotId, markerId, directory, limit, faceOccurrence, faceScope,
                      faceOriginal: originals?.success ? originals.data[0] : undefined,
                      revision: starting.expectedRevision, instanceId: command.session.instanceId, scopeFingerprint: createHash('sha256').update(stableReceiptJson({ ...starting.scope, durableLocalBudget: true })).digest('hex'), candidates: new Map() });
                    if (trackedRepairs.size > 128) trackedRepairs.delete(trackedRepairs.keys().next().value!);
                  }
                  return result;
                }, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { kind: 'start', ...repairBudgetCounts(status), limit });
                return;
              }
              if (!follow || !tracked) return;
              const directory = await repairBudget.locate({ ...bound, shotId: tracked.shotId, markerId: tracked.markerId,
                faceOccurrence: tracked.faceOccurrence, faceSequenceId: tracked.faceScope?.occurrence?.sequenceId });
              if (directory !== tracked.directory) {
                reply(failure('REVISION_CONFLICT', '同一疑点的工程位置已变，请重新授权。'));
                return;
              }
              const stop = (status: Awaited<ReturnType<typeof repairBudget.read>>) => ({ ok: true as const, data: {
                status: 'repair-stopped', reason: status.stopped ?? 'attempt-cap', attempts: status.consumed,
                durableBudget: { ...repairBudgetCounts(status), limit: tracked.limit },
              } });
              if (unconfirmedRepairStops.has(directory)) { reply(unconfirmedRepairStop()); return; }
              const release = acquireRepairScope(directory);
              if (!release) {
                const status = await repairBudget.read(directory);
                reply(status.stopped ? stop(status) : unconfirmedRepairStops.has(directory) ? unconfirmedRepairStop() : repairBusy());
                return;
              }
              let dispatched = false;
              try {
                if (follow.kind === 'repair-review') {
                  const status = await repairBudget.read(directory);
                  if (status.stopped) { reply(stop(status)); return; }
                  const verdict = follow.verdict;
                  const terminal = verdict === 'no-gain' || verdict === 'worse' || verdict === 'uncertain' ? verdict : undefined;
                  const settled = tracked.candidates.get(follow.candidateId);
                  if (terminal && !settled) {
                    reply(failure('UNAVAILABLE', '试修结果尚未得到本地确认；不能把它记作已知停止。'));
                    return;
                  }
                  if (socket.destroyed) return;
                  dispatched = true;
                  dispatch(readyWindow, command, undefined, async result => {
                    if (!result.ok || !settled || !terminal) return result;
                    if (result.data.status !== 'repair-stopped' || result.data.reason !== terminal ||
                        result.data.role !== 'director-judgment' || result.data.setId !== follow.setId ||
                        result.data.candidateId !== follow.candidateId) return result;
                    unconfirmedRepairStops.add(directory);
                    try {
                      const status = await repairBudget.recordStop(directory, settled, follow.candidateId, terminal);
                      if (!status.stopped) return unconfirmedRepairStop();
                      unconfirmedRepairStops.delete(directory);
                      const response = stop(status);
                      return status.stopped === terminal ? { ...response, data: { ...result.data, ...response.data } } : response;
                    } catch {
                      return unconfirmedRepairStop();
                    }
                  }, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
                  { kind: 'checked', action: 'review', setId: follow.setId, ...repairBudgetCounts(status), limit: tracked.limit }, release);
                  return;
                }
                const request = follow.attemptId ? { attemptId: follow.attemptId.toLowerCase(),
                  requestFingerprint: createHash('sha256').update(stableReceiptJson([tracked.scopeFingerprint, follow.attempt])).digest('hex') } : undefined;
                const prior = async () => {
                  if (!request) return false;
                  const original = await repairBudget.lookup(directory, request);
                  if (!original) return false;
                  const status = await repairBudget.read(directory);
                  reply({ ok: true, data: { status: 'repair-attempt-recorded', attemptId: request.attemptId,
                    // Main accounting proves the historical result, not Renderer candidate liveness.
                    outcome: original.outcome, candidateAvailability: 'unavailable',
                    ...('admission' in original && original.admission && { admission: original.admission }),
                    ...(original.candidateId && { historicalCandidateId: original.candidateId }),
                    durableBudget: { ...repairBudgetCounts(status), limit: tracked.limit } } });
                  return true;
                };
                if (await prior()) return;
                if (tracked.faceScope) {
                  if (follow.attempt.cause !== 'restore-original-face') {
                    reply(failure('INVALID_REQUEST', '脸部试修只接受获准原脸恢复。')); return;
                  }
                  try { await verifyFaceRepair(scope.root, command.session, follow.expectedRevision, tracked.faceScope); }
                  catch { reply(failure('REVISION_CONFLICT', '原脸、换件缺件或授权已变化，保留原版。')); return; }
                } else if (follow.attempt.cause === 'restore-original-face') {
                  reply(failure('INVALID_REQUEST', '脚步试修不接受脸部换件。')); return;
                }
                if (tracked.faceScope) {
                  // Only the exact, verified original face is a deterministic restore. Keep
                  // already-recorded attempts queryable even when new rounds are exhausted.
                  const status = await repairBudget.read(directory);
                  const decision = evaluateAutonomousRepairEligibility({
                    issueId: tracked.markerId, authorized: tracked.faceScope.tier === 'continuous',
                    candidateFixCount: follow.attempt.cause === 'restore-original-face' ? 1 : 0,
                    consecutiveRoundsUsed: status.consumed,
                  });
                  if (!decision.allowed) { reply(stop(status)); return; }
                }
                const reservation = await repairBudget.reserve(directory, tracked.limit, request);
                if (!reservation && await prior()) return;
                if (!reservation || reservation.budget.stopped) {
                  reply(stop(reservation?.budget ?? await repairBudget.read(directory)));
                  return;
                }
                // Durable reservation is an await boundary. Re-check source
                // bytes/authority after it; a proven pre-dispatch rejection
                // consumes the conservative slot but records no admission.
                if (tracked.faceScope) {
                  try { await verifyFaceRepair(scope.root, command.session, follow.expectedRevision, tracked.faceScope); }
                  catch {
                    const accounted = await repairBudget.settle(directory, reservation, {
                      outcome: 'no-candidate', admission: 'not-dispatched',
                    }).catch(() => undefined);
                    reply({ ok: true, data: { status: 'repair-no-candidate', setId: follow.setId,
                      admission: 'not-dispatched', reason: 'source-changed-before-dispatch',
                      ...(request && { attemptId: request.attemptId }),
                      durableBudget: { ...repairBudgetCounts(accounted ?? reservation.budget), limit: tracked.limit },
                      ...(!accounted && { accounting: 'unconfirmed' }),
                    } });
                    return;
                  }
                }
                // A lost dispatch or result never frees a slot and never proves a terminal stop.
                if (socket.destroyed) return;
                dispatched = true;
                dispatch(readyWindow, command, undefined, async result => {
                  if (!result.ok) return result;
                  const outcome = result.data.status === 'repair-candidate' ? 'candidate'
                    : result.data.status === 'repair-no-candidate' ? 'no-candidate'
                    : result.data.status === 'repair-stopped' ? 'stopped' : undefined;
                  const candidate = z.object({ id: z.uuid() }).safeParse(result.data.candidate);
                  const candidateId = outcome === 'candidate' && result.data.setId === follow.setId && candidate.success
                    ? candidate.data.id : undefined;
                  const { curveFingerprint: internalFingerprint, ...publicData } = result.data;
                  const fingerprint = RepairCurveFingerprintSchema.safeParse(internalFingerprint);
                  const repeats = outcome === 'stopped' && result.data.setId === follow.setId && result.data.reason === 'oscillation';
                  if (repeats && (!fingerprint.success || !reservation.budget.curveFingerprints.includes(fingerprint.data)))
                    return failure('COMMAND_FAILED', '未核对到同一处已确认的重复曲线。');
                  const terminalStop = repeats
                    ? { reason: 'oscillation' as const, source: 'native-repeated-motion' as const } : undefined;
                  if (terminalStop) unconfirmedRepairStops.add(directory);
                  const settled = outcome && (outcome !== 'candidate' || candidateId && fingerprint.success)
                    ? await repairBudget.settle(directory, reservation, { outcome, candidateId, terminalStop,
                      ...(candidateId && fingerprint.success && { curveFingerprint: fingerprint.data }) }).catch(() => undefined)
                    : undefined;
                  if (terminalStop) {
                    if (!settled?.stopped) return unconfirmedRepairStop();
                    unconfirmedRepairStops.delete(directory);
                  }
                  if (settled && candidateId) tracked.candidates.set(candidateId, reservation);
                  if (settled?.stopped) return stop(settled);
                  const status = settled ?? reservation.budget;
                  return { ...result, data: { ...publicData, attempts: status.consumed,
                    durableBudget: { ...repairBudgetCounts(status), limit: tracked.limit }, ...(request && { attemptId: request.attemptId }) } };
                }, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
                { kind: 'reserved', setId: follow.setId, ...reservation.budget, limit: tracked.limit }, release);
              } finally {
                if (!dispatched) release();
              }
            })().catch(() => reply(failure('COMMAND_FAILED', '无法核对本地试修记录；未继续试修。')));
          });
          return;
        }
      }
      if (command.name === 'rehearsal' && command.action.kind === 'observe') {
        const action = command.action;
        const notAdmitted = (code: FailureCode, message: string): DesktopAutomationResult => ({
          ...failure(code, message), ...(action.screening && { screeningAdmission: { jobId: action.jobId, status: 'not-admitted' as const } }),
        });
        const requestRehearsal = options.frameObservation?.requestRehearsal;
        if (!requestRehearsal) { reply(failure('UNAVAILABLE', 'Formal rehearsal observation is unavailable.')); return; }
        if (command.session.sessionId !== sessionId) {
          reply(failure('STALE_SESSION', 'The requested desktop session is no longer active.'));
          return;
        }
        readObservationScope(readyWindow, command.session, action.expectedRevision, scope => {
          if (!scope.ok) { reply(scope); return; }
          if (socket.destroyed) return;
          if (options.exportJobs?.has(action.jobId)) {
            reply(failure('INVALID_REQUEST', 'This jobId belongs to another command.'));
            return;
          }
          dispatch(readyWindow, command, DESKTOP_AUTOMATION_TIMEOUT_MS, async result => {
            if (!result.ok) return result;
            const parsed = RehearsalObservationSourceSchema.safeParse(result.data);
            if (!parsed.success || parsed.data.setId !== action.setId || parsed.data.shotId !== action.shotId ||
                parsed.data.revision !== action.expectedRevision) {
              return failure('COMMAND_FAILED', 'The Editor did not return a verified rehearsal observation scope.');
            }
            // Renderer verification is asynchronous; an export might acquire
            // the same public job ID before observation admission.
            if (options.exportJobs?.has(action.jobId)) return failure('INVALID_REQUEST', 'This jobId belongs to another command.');
            if (socket.destroyed && action.continuous?.replaceQueuedJobId) {
              return failure('UNAVAILABLE', 'The replacement requester disconnected before admission.');
            }
            let settleRejected: (() => Promise<unknown>) | undefined;
            let settleScreening: ((read: ReadScreeningEvidence) => Promise<boolean>) | undefined;
            const journal = await rehearsalDrafts.readScreeningObservations(command.session.projectId, scope.root, action.setId);
            if (journal && !action.screening) return failure('INVALID_REQUEST', '本组已启用累计观察预算；请使用原初选回执。');
            if (action.screening) {
              if (!options.frameObservation?.screeningEvidence) return notAdmitted('UNAVAILABLE', '当前环境无法留存实际观察证据。');
              if (options.frameObservation.has(action.jobId)) return failure('REVISION_CONFLICT', '观察编号已存在；请核对原任务，不重新预约。');
              const plan = action.screening;
              const receipt = await rehearsalDrafts.readScreening(command.session.projectId, scope.root, plan.receiptId);
              const proof = gridProofs.get(action.setId);
              const versions = parsed.data.variants.map(({ id, version }) => ({ id, version }));
              const frames = action.samples?.kind === 'frames' ? action.samples.frameIndexes.length :
                action.continuous && !action.continuous.projectTimeline && !action.continuous.editorialSequenceId &&
                !action.continuous.retryOf && !action.continuous.reuseOf && !action.continuous.replaceQueuedJobId && !action.continuous.follow ?
                  action.continuous.endFrame - action.continuous.startFrame + 1 : 0;
              if ('status' in receipt || !receipt.checkpoint || receipt.setId !== action.setId || !proof ||
                  receipt.mediaDigest !== gridMediaDigest(proof.media) || !receipt.shotIds.includes(action.shotId) ||
                  !frames || action.delivery === 'geometry' || action.region || action.layerIds || action.perCandidateSamples ||
                  !isDeepStrictEqual(action.candidateVersions, versions) || versions.some(({ id, version }) =>
                    !receipt.rows.some(row => row.id === id && row.version === version && row.status === 'scored')) ||
                  !await currentScreeningMedia(proof, scope.root, command.session, action.expectedRevision))
                return notAdmitted('REVISION_CONFLICT', '初选观察授权、候选版本或实际素材未核对。');
              const frameIndexes = action.samples?.kind === 'frames' ? action.samples.frameIndexes :
                Array.from({ length: frames }, (_, index) => action.continuous!.startFrame + index);
              const project = options.readLiveProjectSnapshot?.(scope.root)?.project;
              if (!project) return notAdmitted('REVISION_CONFLICT', '无法核对初选实际帧时钟。');
              const invalid = screeningObservationPreflight(action, project, versions.length);
              if (invalid) return notAdmitted('INVALID_REQUEST', invalid);
              const durationMs = project.shots.find(shot => shot.id === action.shotId)!.durationMs;
              const pictures = frames * versions.length;
              let reserved: ScreeningObservationJournal | undefined;
              try { reserved = await rehearsalDrafts.updateScreeningObservations(command.session.projectId, scope.root, receipt, prior => {
                // A replacement may already be checking absence of a first
                // reservation. Do not admit against the old scope meanwhile.
                if (gridBusy.has(action.setId) || gridProofs.get(action.setId) !== proof) return;
                const value: ScreeningObservationJournal = prior ?? { setId: action.setId, projectId: command.session.projectId,
                  baseline: receipt.baseline, mediaDigest: receipt.mediaDigest!, imageLimit: plan.imageLimit, timeLimitMs: plan.timeLimitMs, jobs: [] };
                const duplicate = screeningCoverage(action, value, project.fps, durationMs).overlappingIds.length > 0;
                if (duplicate || value.baseline !== receipt.baseline || value.mediaDigest !== receipt.mediaDigest ||
                    versions.some(version => value.invalidatedCandidateIds?.includes(version.id)) ||
                    value.imageLimit !== plan.imageLimit || value.timeLimitMs !== plan.timeLimitMs ||
                    value.jobs.some(job => !job.evidence && !screeningObservationUnstarted(job) || job.jobId === action.jobId) ||
                    value.jobs.reduce((n, job) => n + (screeningObservationUnstarted(job) ? 0 : job.pictures), 0) + pictures > value.imageLimit ||
                    value.jobs.reduce((n, job) => n + (job.evidence?.elapsedMs ?? 0), 0) >= value.timeLimitMs) return;
                return { ...value, jobs: [...value.jobs, { jobId: action.jobId, receiptId: plan.receiptId, shotId: action.shotId,
                  pictures, frameIndexes, continuous: !!action.continuous, observationScope: screeningObservationScope(action), candidateVersions: versions,
                  sessionId: command.session.sessionId, instanceId: command.session.instanceId,
                  revision: action.expectedRevision }] };
              });
              } catch (error) {
                if (error instanceof ScreeningObservationCapacityError)
                  return notAdmitted('UNAVAILABLE', '初选观察账本已满；请先归档一个明确已结算的计划再继续。');
                throw error;
              }
              if (!reserved) return notAdmitted('UNAVAILABLE', '初选观察预算已停止或原任务结果未知；不得重复取图。');
              const claimed = reserved.jobs.at(-1)!;
              // The terminal fact belongs to the native owner, not this socket
              // or a later explicit status query. Only the exact durable claim
              // captured at admission can be settled.
              settleScreening = async read => !!await settleNativeScreening(action.setId, command.session, scope.root, proof, claimed, read);
              // Main's own pre-dispatch denial is an exact terminal fact,
              // independent of whether a newer ranking or live revision arrived.
              // Keep cross-owner collisions and uncertain CAS/IO conservative.
              settleRejected = () => rehearsalDrafts.settleScreeningObservation(command.session.projectId, scope.root, action.setId,
                claimed, { baseline: receipt.baseline, mediaDigest: receipt.mediaDigest! }, { notAdmitted: true });
              if (socket.destroyed || gridProofs.get(action.setId) !== proof ||
                  !await currentScreeningMedia(proof, scope.root, command.session, action.expectedRevision) ||
                  !await rehearsalDrafts.isLatestScreening(command.session.projectId, scope.root, receipt) ||
                  gridProofs.get(action.setId) !== proof) {
                if (!options.exportJobs?.has(action.jobId) && !options.frameObservation?.has(action.jobId) && await settleRejected())
                  return notAdmitted('REVISION_CONFLICT', '观察预约后授权变化，原任务未执行；请重新核对当前候选。');
                return failure('REVISION_CONFLICT', '观察预约后授权变化；请查询原任务，不重放。');
              }
            }
            // No await between these final ownership checks and admission.
            // Settlement/pinning can yield to a different public job owner;
            // the durable reservation remains unknown rather than replayable.
            if (options.exportJobs?.has(action.jobId))
              return failure('INVALID_REQUEST', 'This jobId belongs to another command.');
            if (socket.destroyed && (action.screening || action.continuous?.replaceQueuedJobId)) {
              if (settleRejected && !options.frameObservation?.has(action.jobId) && await settleRejected())
                return notAdmitted('UNAVAILABLE', 'The observation requester disconnected before admission.');
              return failure('UNAVAILABLE', 'The observation requester disconnected before admission.');
            }
            if (action.screening && options.frameObservation?.has(action.jobId))
              return failure('REVISION_CONFLICT', '观察编号已存在；请核对原任务，不重新预约。');
            const admitted = requestRehearsal(action, command.session, scope.root, parsed.data.variants, undefined, settleScreening);
            // Only a synchronous known rejection with no native job admits
            // a zero-cost receipt. Throws/late replies keep the claim unknown.
            if (!admitted.ok && settleRejected && !options.frameObservation?.has(action.jobId)) {
              await settleRejected();
            }
            return admitted;
          });
        });
        return;
      }
      if (command.name === 'rehearsal' && command.action.kind === 'start-sequence' &&
          command.action.steps && command.action.variant.operations.some(operation => operation.name === 'layer.place')) {
        const action = command.action;
        const rejectAdmission = (result: DesktopAutomationResult) => reply(result.ok ? result : { ...result,
          sequenceAdmission: { planId: action.planId, status: 'not-admitted' } });
        readObservationScope(readyWindow, command.session, action.expectedRevision, scope => {
          if (!scope.ok) { rejectAdmission(scope); return; }
          void rehearsalDrafts.unavailableGraphImages(command.session.projectId, scope.root, { plan: action })
            .then(unavailable => {
              if (socket.destroyed) return;
              readObservationScope(readyWindow, command.session, action.expectedRevision, live => {
                if (socket.destroyed) return;
                if (!live.ok) { rejectAdmission(live); return; }
                if (live.root !== scope.root) { rejectAdmission(failure('STALE_SESSION', '工程目录已变化。')); return; }
                dispatch(readyWindow, command, undefined, undefined, undefined, undefined, undefined, undefined,
                  undefined, undefined, undefined, undefined, undefined, undefined, unavailable);
              });
            }).catch(() => rejectAdmission(failure('COMMAND_FAILED', '无法核对新道具素材，未执行排练步骤。')));
        });
        return;
      }
      if (command.name === 'rehearsal' && (command.action.kind === 'sequence-continue' || command.action.kind === 'sequence-prepare-new')) {
        const action = command.action;
        // Only this Main pre-dispatch branch can certify that the requested
        // new plan did not reach the native executor. Transport errors and
        // generic status NOT_FOUND must never be interpreted as this proof.
        const rejectAdmission = (result: DesktopAutomationResult) => reply(result.ok || action.kind !== 'sequence-continue' ? result :
          { ...result, sequenceAdmission: { planId: action.planId, status: 'not-admitted' } });
        readObservationScope(readyWindow, command.session, action.expectedRevision, scope => {
          if (!scope.ok) { rejectAdmission(scope); return; }
          if (socket.destroyed) return;
          const projectId = command.session.projectId;
          void (async () => {
            const prior = await rehearsalDrafts.readSequence(projectId, scope.root, action.setId).catch(() => undefined);
            if (!prior) return rejectAdmission(failure('NOT_FOUND', '当前工程及原目录下没有对应的失败计划。'));
            if (prior.receiptId !== action.expectedReceiptId || action.planId === action.setId)
              return rejectAdmission(failure('REVISION_CONFLICT', '原回执已变或未指定新的续排编号。'));
            let unavailableSequenceImages: string[] | undefined;
            if (action.kind === 'sequence-continue') {
              if (prior.mixedRetryRequiresNewPlan || prior.mixedConflict) return rejectAdmission(failure('REVISION_CONFLICT', '原续排存在同键手修冲突；请明确准备新计划，不直接继续旧步骤。'));
              if (!prior.checkpoint && !prior.mixedCheckpoint) return rejectAdmission(failure('UNAVAILABLE', '旧计划可查看，但没有可信的成功前缀。'));
              try {
                if (prior.plan.steps && prior.mixedCheckpoint) unavailableSequenceImages = await rehearsalDrafts.unavailableGraphImages(projectId, scope.root, prior, action.replacement);
                else if (prior.mixedCheckpoint) await rehearsalDrafts.assertCurrentSequenceImages(projectId, scope.root,
                  [...new Set(prior.mixedCheckpoint.steps.flatMap(step => step.assets.map(asset => asset.id)))]);
                else await rehearsalDrafts.assertLiveArtwork(projectId, scope.root, prior.checkpoint!.assets);
              }
              catch { return rejectAdmission(failure('REVISION_CONFLICT', '原前缀引用的图片无法按原注册和内容核验；请核对后显式重排。')); }
            }
            const current = await rehearsalDrafts.readSequence(projectId, scope.root, action.setId);
            if (!isDeepStrictEqual(current, prior))
              return rejectAdmission(failure('REVISION_CONFLICT', '原续排回执在核对期间已变化。'));
            if (socket.destroyed) return;
            readObservationScope(readyWindow, command.session, action.expectedRevision, live => {
              if (socket.destroyed) return;
              if (!live.ok) { rejectAdmission(live); return; }
              if (live.root !== scope.root) { rejectAdmission(failure('STALE_SESSION', '工程目录已变化。')); return; }
              dispatch(readyWindow, command, undefined, undefined, undefined, undefined, undefined, undefined,
                undefined, undefined, undefined, undefined, undefined, prior, unavailableSequenceImages);
            });
          })().catch(() => rejectAdmission(failure('COMMAND_FAILED', '无法核对原计划回执；未执行任何排练步骤。')));
        });
        return;
      }
      if (command.name === 'rehearsal' && (command.action.kind === 'sequence-retain' || command.action.kind === 'sequence-recall' ||
          command.action.kind === 'sequence-list' || command.action.kind === 'sequence-discard')) {
        const action = command.action;
        readObservationScope(readyWindow, command.session, action.expectedRevision, scope => {
          if (!scope.ok) { reply(scope); return; }
          if (socket.destroyed) return;
          const projectId = command.session.projectId;
          if (action.kind === 'sequence-discard') {
            void rehearsalDrafts.discardSequence(projectId, scope.root, action.setId, action.expectedReceiptId).then(
              removed => reply(removed ? { ok: true, data: { status: 'sequence-discarded', setId: action.setId } } :
                failure('REVISION_CONFLICT', 'The retained sequence receipt changed.')),
              () => reply(failure('NOT_FOUND', 'No removable retained sequence belongs to this Project and root.')));
            return;
          }
          if (action.kind === 'sequence-recall' || action.kind === 'sequence-list') {
            const read = action.kind === 'sequence-recall'
              ? rehearsalDrafts.readSequence(projectId, scope.root, action.setId).then(({ checkpoint, mixedCheckpoint, ...sequence }) =>
                ({ status: 'sequence-recalled', sequence, reusablePrefix: sequence.plan.steps || sequence.mixedRetryRequiresNewPlan || sequence.mixedConflict ? 0 : mixedCheckpoint?.steps.length ?? (checkpoint ? sequence.completed : 0),
                  ...(sequence.plan.steps && { reusableSteps: sequence.mixedRetryRequiresNewPlan || sequence.mixedConflict ? 0 : mixedCheckpoint?.steps.length ?? 0 }) }))
              : rehearsalDrafts.listSequences(projectId, scope.root).then(list => ({ status: 'sequence-list', ...list }));
            void read.then(data => {
              if (socket.destroyed) return;
              readObservationScope(readyWindow, command.session, action.expectedRevision, live => {
                if (!live.ok) { reply(live); return; }
                if (live.root !== scope.root) { reply(failure('STALE_SESSION', 'The Project root changed.')); return; }
                reply({ ok: true, data: { ...data, revision: action.expectedRevision } });
              });
            }, () => reply(failure('NOT_FOUND', 'No retained sequence belongs to this Project and root.')));
            return;
          }
          dispatch(readyWindow, command, DESKTOP_AUTOMATION_TIMEOUT_MS, async result => {
            if (!result.ok) return result;
            const receipt = RetainedRehearsalSequenceSchema.safeParse(result.data.sequence);
            if (!receipt.success || receipt.data.plan.planId !== action.setId || receipt.data.projectId !== projectId ||
                result.data.revision !== action.expectedRevision)
              return failure('COMMAND_FAILED', 'The Editor did not provide a verified failed sequence.');
            try {
              const retained = await rehearsalDrafts.retainSequence(projectId, scope.root, receipt.data);
              if (retained === 'collision') return failure('REVISION_CONFLICT', 'This identifier belongs to another retained plan.');
              return { ok: true, data: { status: 'sequence-retained', setId: action.setId,
                revision: action.expectedRevision, reused: retained === 'existing' } };
            } catch {
              return failure('COMMAND_FAILED', 'Could not retain the sequence. No formal Project edit was made.');
            }
          });
        });
        return;
      }
      if (command.name === 'rehearsal' && (command.action.kind === 'occurrence-key-review' ||
          command.action.kind === 'occurrence-key-accept' ||
          command.action.kind === 'occurrence-key-start' && command.action.input.gripProof?.visibleHandMarkId)) {
        const action = command.action;
        if (!readyWindow || command.session.sessionId !== sessionId) { reply(failure('STALE_SESSION', 'Read the current desktop session first.')); return; }
        readObservationScope(readyWindow, command.session, action.expectedRevision, scope => {
          if (!scope.ok) { reply(scope); return; }
          if (socket.destroyed) return;
          const archive = action.kind === 'occurrence-key-accept' ? async (result: DesktopAutomationResult): Promise<DesktopAutomationResult> => {
            if (!result.ok || result.data.status !== 'occurrence-key-accepted') return result;
            const { retainedDraft, ...data } = result.data;
            const draft = RehearsalDraftSchema.safeParse(retainedDraft);
            if (!draft.success || draft.data.id !== action.setId || draft.data.projectId !== command.session.projectId ||
                draft.data.source.candidateId !== action.setId || draft.data.source.candidateVersion !== 1 ||
                draft.data.occurrenceKeyArchive?.decision !== 'accepted' ||
                draft.data.occurrenceKeyArchive.takeId !== action.candidateTakeId || data.takeId !== action.candidateTakeId ||
                draft.data.occurrenceKeyArchive.acceptedRevision !== data.revision)
              return { ok: true, data: { ...data, archiveStatus: 'unavailable' } };
            try {
              const saved = await rehearsalDrafts.retain(command.session.projectId, scope.root, draft.data);
              return { ok: true, data: { ...data, archiveStatus: saved === 'collision' ? 'unavailable' : 'retained',
                ...(saved !== 'collision' && { draftId: draft.data.id }) } };
            } catch { return { ok: true, data: { ...data, archiveStatus: 'unavailable' } }; }
          } : action.kind === 'occurrence-key-review' ? async (result: DesktopAutomationResult): Promise<DesktopAutomationResult> => {
            if (!result.ok || result.data.status !== 'occurrence-key-accepted') return result;
            const data = result.data;
            const draftId = await findOccurrenceAcceptedDraft(command.session.projectId, scope.root, action.setId, data.takeId, data.revision)
              .catch(() => undefined);
            return { ok: true, data: { ...data, archiveStatus: draftId ? 'retained' : 'unavailable',
              ...(draftId && { draftId }) } };
          } : undefined;
          const send = (verifiedVisibleHandMarkId?: string) => {
            if (socket.destroyed) return;
            dispatch(readyWindow, command, DESKTOP_AUTOMATION_TIMEOUT_MS, archive,
              undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
              verifiedVisibleHandMarkId ? { verifiedVisibleHandMarkId } : undefined);
          };
          const verify = async (input?: OccurrenceKeyReworkInput) => {
            const grip = input?.gripProof;
            if (!input || !grip?.visibleHandMarkId) { send(); return; }
            const live = () => {
              const snapshot = options.readLiveProjectSnapshot?.(scope.root);
              return snapshot?.project.id === command.session.projectId && snapshot.openInstanceId === command.session.instanceId &&
                snapshot.revision === action.expectedRevision ? snapshot.project : undefined;
            };
            const project = live(), source = project?.shots.find(row => row.id === input.shotId);
            if (!project || !source) { reply(failure('STALE_SESSION', '当前工程已变化。')); return; }
            const versions = resolveGripSlipVersions(project, source, grip);
            const expected = new Map<string, string>();
            for (const shot of [versions.baseline.shot, versions.candidate.shot]) for (const layerId of [grip.handPoint.layerId, grip.propPoint.layerId]) {
              const layer = shot.layers.find(row => row.id === layerId);
              const assetId = layer?.source.kind === 'asset' ? layer.source.assetId : undefined;
              const asset = project.assets.find(row => row.id === assetId);
              if (asset?.kind !== 'image' || !asset.sha256) { reply(failure('REVISION_CONFLICT', '手或道具实际素材不可核验。')); return; }
              expected.set(asset.id, asset.sha256);
            }
            const registered = visibleHandRegistrationAssetIds(project, input.shotId, grip.visibleHandMarkId, {
              sequenceId: input.sequenceId, occurrenceId: input.occurrenceId, candidateTakeId: grip.candidateTakeId,
              handLayerId: grip.handPoint.layerId, propLayerId: grip.propPoint.layerId, timeMs: input.keyTimeMs,
            });
            if (registered) for (const id of registered) {
              const asset = project.assets.find(row => row.id === id);
              if (asset?.kind === 'image' && asset.sha256) expected.set(id, asset.sha256);
            }
            const pin = registered && await pinProjectMediaForCommit(scope.root, project, new Set([...expected.keys(), ...registered]));
            if (socket.destroyed) return;
            if (!pin || !gridMediaReady(pin.pin) || pin.pin.rows.length !== expected.size ||
                pin.pin.rows.some(row => row.sha256 !== expected.get(row.assetId)) ||
                !isDeepStrictEqual(live(), project) || !pin.stillCurrent()) {
              // Ask the existing owner to invalidate any viewed candidate;
              // there is no new proposal state or retry ledger in Main.
              if (action.kind !== 'occurrence-key-start') send();
              else reply(failure('REVISION_CONFLICT', '可见手框相关实际素材已变化、无法核验。'));
              return;
            }
            // No further await or renderer round trip between pin and dispatch.
            send(grip.visibleHandMarkId);
          };
          const handleError = (error: unknown) => {
            if (!socket.destroyed) reply(failure('COMMAND_FAILED', error instanceof Error ? error.message : '手框素材核验失败。'));
          };
          if (action.kind === 'occurrence-key-start') void verify(action.input).catch(handleError);
          else {
            const requestId = randomUUID(), deadlineMs = Date.now() + DESKTOP_AUTOMATION_TIMEOUT_MS;
            const timer = setTimeout(() => complete(requestId, failure('TIMEOUT', '无法读取原返工范围。')), DESKTOP_AUTOMATION_TIMEOUT_MS);
            pending.set(requestId, { timer, deadlineMs, senderId: readyWindow.webContents.id, onComplete(result) {
              if (!result.ok) { reply(result); return; }
              if (result.data.status !== 'occurrence-key-media-scope') { reply(failure('COMMAND_FAILED', '无法核实原返工范围。')); return; }
              if (result.data.input === undefined) { void verify().catch(handleError); return; }
              const input = OccurrenceKeyReworkInputSchema.safeParse(result.data.input);
              if (!input.success) { reply(failure('COMMAND_FAILED', '原返工范围不可核实。')); return; }
              void verify(input.data).catch(handleError);
            } });
            try { readyWindow.webContents.send(IPC_CHANNELS.DESKTOP_AUTOMATION_REQUEST, { requestId, sessionId, deadlineMs,
              appVersion: options.appVersion, command: { ...command, action: { kind: 'occurrence-key-review', setId: action.setId,
                expectedRevision: action.expectedRevision } }, occurrenceKeyMediaProbe: true });
            } catch { complete(requestId, failure('UNAVAILABLE', '编辑器已关闭。')); }
          }
        });
        return;
      }
      if (command.name === 'rehearsal' && (command.action.kind === 'retain' || command.action.kind === 'resume' || command.action.kind === 'discard-draft' || command.action.kind === 'list-drafts')) {
        const action = command.action;
        if (command.session.sessionId !== sessionId) {
          reply(failure('STALE_SESSION', 'The requested desktop session is no longer active.'));
          return;
        }
        readObservationScope(readyWindow, command.session, action.expectedRevision, scope => {
          if (!scope.ok) { reply(scope); return; }
          if (socket.destroyed) return;
          if (action.kind === 'retain') {
            dispatch(readyWindow, command, DESKTOP_AUTOMATION_TIMEOUT_MS, async result => {
              if (!result.ok || result.data.status !== 'draft-ready') return result;
              const draft = RehearsalDraftSchema.safeParse(result.data.retainedDraft);
              if (!draft.success || draft.data.projectId !== command.session.projectId ||
                  draft.data.source.candidateId !== action.candidateId || (action.draftId && draft.data.id !== action.draftId) ||
                  draft.data.occurrenceKeyArchive?.returnReview?.candidateTakeId !== action.returnReview?.candidateTakeId ||
                  draft.data.occurrenceKeyArchive?.returnReview?.reason !== action.returnReview?.reason ||
                  result.data.revision !== action.expectedRevision) {
                return failure('COMMAND_FAILED', 'The Editor did not provide a verified rehearsal draft.');
              }
              try {
                let value = draft.data;
                let saved = await rehearsalDrafts.retain(command.session.projectId, scope.root, value);
                // The usual implicit ID is stable, but may already belong to
                // an immutable proposed archive. Never replace that history.
                const archive = value.occurrenceKeyArchive;
                if (saved === 'collision' && !action.draftId && archive?.decision === 'accepted') {
                  const existing = await findOccurrenceAcceptedDraft(command.session.projectId, scope.root,
                    value.source.candidateId, archive.takeId, archive.acceptedRevision);
                  if (existing) {
                    value = { ...value, id: existing };
                    saved = await rehearsalDrafts.retain(command.session.projectId, scope.root, value);
                  }
                  if (saved === 'collision') {
                    value = { ...value, id: archive.takeId! };
                    saved = await rehearsalDrafts.retain(command.session.projectId, scope.root, value);
                  }
                  // Concurrent implicit retains must try the same fallback
                  // IDs so the store's immutable write returns existing for
                  // the second caller, rather than admitting duplicate facts.
                  for (let attempt = 0; saved === 'collision' && attempt < 16; attempt++) {
                    const hash = createHash('sha256').update(JSON.stringify(['occurrence-key-accepted', value.projectId,
                      value.source.candidateId, archive.takeId, archive.acceptedRevision, attempt])).digest('hex');
                    const id = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
                    value = { ...value, id };
                    saved = await rehearsalDrafts.retain(command.session.projectId, scope.root, value);
                  }
                }
                if (saved === 'collision') return failure('REVISION_CONFLICT', 'This draft ID already belongs to different candidate data in this Project.');
                const stored = await rehearsalDrafts.inspect(command.session.projectId, scope.root, value.id);
                return { ok: true, data: { status: 'retained', draftId: value.id, revision: result.data.revision,
                  reused: saved === 'existing', ...retainedRehearsalCoverage(stored) } };
              } catch {
                return failure('COMMAND_FAILED', 'Could not retain the rehearsal draft. No formal Project edit was made.');
              }
            });
          } else if (action.kind === 'list-drafts') {
            void rehearsalDrafts.list(command.session.projectId, scope.root, action.offset, action.limit).then(
              drafts => reply({ ok: true, data: { status: 'retained-drafts', ...drafts } }),
              () => reply(failure('COMMAND_FAILED', 'Could not list the retained rehearsal drafts.')));
          } else if (action.kind === 'resume') {
            void rehearsalDrafts.resume(command.session.projectId, scope.root, action.draftId).then(draft => {
              if (!socket.destroyed) dispatch(readyWindow, command, DESKTOP_AUTOMATION_TIMEOUT_MS, undefined, undefined, undefined, undefined, draft);
            }, () => reply(failure('NOT_FOUND', 'No readable rehearsal draft belongs to this Project and root.')));
          } else {
            void rehearsalDrafts.discard(command.session.projectId, scope.root, action.draftId, action.expectedSource).then(
              status => reply(status === 'changed'
                ? failure('REVISION_CONFLICT', 'This retained draft changed. Select it again before removing it.')
                : { ok: true, data: { status: 'discarded', draftId: action.draftId } }),
              () => reply(failure('NOT_FOUND', 'No removable rehearsal draft belongs to this Project and root.')));
          }
        });
        return;
      }
      if (command.name === 'editorial.camera-borrow' && command.action.kind !== 'inspect') {
        const read = options.readSavedCameraBorrowSource;
        const action = command.action;
        const approved = action.kind === 'source' ? action.approvedHistory :
          action.source.kind === 'saved-camera' ? action.source.approvedHistory : undefined;
        if ((!read && !approved) || command.session.sessionId !== sessionId) {
          reply(failure('UNAVAILABLE', '摄影来源或项目会话不可用。')); return;
        }
        readObservationScope(readyWindow, command.session, command.expectedRevision, scope => {
          if (!scope.ok) { reply(scope); return; }
          const token = action.kind === 'source' ? action.sourceToken
            : action.source.kind === 'saved-camera' ? action.source.sourceToken : undefined;
          const videoAssetId = action.kind !== 'source' && action.source.kind === 'manual-video' ? action.source.assetId : undefined;
          const load = async () => {
            if (!approved) return { saved: await read!(scope.root, token, videoAssetId), evidence: undefined };
            const live = () => {
              const snapshot = options.readLiveProjectSnapshot?.(scope.root);
              return snapshot?.project.id === command.session.projectId && snapshot.openInstanceId === command.session.instanceId &&
                snapshot.revision === command.expectedRevision && snapshot.dirty === scope.dirty ? snapshot.project : undefined;
            };
            const current = live();
            if (!current) throw new Error('当前工程会话已变更。');
            const { seriesId, resourceRecordId, shotId, layerId, eventId, startMs, endMs } = approved;
            const checked = await seriesContinuity.searchApprovedRange({ seriesId, resourceRecordId, shotId, layerId, eventId, startMs, endMs },
              current, scope.root, true, 'example', true);
            const occurrence = checked?.occurrence;
            if (!checked?.approvedScene || !occurrence || occurrence.token !== approved.token ||
                occurrence.sourceEpisodeId !== approved.sourceEpisodeId || occurrence.resourceRecordId !== resourceRecordId ||
                occurrence.shotId !== shotId || occurrence.layerId !== layerId || occurrence.eventId !== eventId ||
                occurrence.startMs !== startMs || occurrence.endMs !== endMs || !isDeepStrictEqual(live(), current)) {
              throw new Error('整段认可、来源版本或当前作品权限已变更；请重新选择。');
            }
            return { saved: checked.project, evidence: ApprovedCameraEvidenceSchema.parse({ selection: approved, ...checked.approvedScene }) };
          };
          void load().then(({ saved, evidence }) => {
            if (!token && !approved && saved.id !== command.session.projectId) throw new Error('当前工程的保存身份已变更。');
            if (socket.destroyed) return;
            if (action.kind === 'source') {
              reply({ ok: true, data: cameraBorrowCatalog(saved, evidence) }); return;
            }
            const reference = cameraBorrowReference(saved, action.source, evidence);
            if (action.kind === 'apply' && action.expectedPlanDigest !==
                cameraBorrowPlanDigest(reference, action.target, command.expectedRevision, command.session)) {
              reply(failure('REVISION_CONFLICT', '来源、目标或画幅已变更；请重新检查同一摄影方案。')); return;
            }
            dispatch(readyWindow, command, DESKTOP_AUTOMATION_TIMEOUT_MS, undefined, undefined, undefined, undefined, undefined, undefined, undefined, reference);
          }).catch(error => reply(failure('COMMAND_FAILED', (error instanceof Error ? error.message : String(error)).slice(0, 800))));
        });
        return;
      }
      if (command.name === 'rehearsal' && command.action.kind === 'confirm') {
        const { observeAfter, setId, candidateId, acceptPartialMedia, adoption, reviewOccurrence, faceComparisonJobId, repairApproval } = command.action;
        const crossConfirmationProof = crossBatchProofs.get(setId);
        if (command.session.sessionId !== sessionId) {
          reply(failure('STALE_SESSION', 'The requested desktop session is no longer active.'));
          return;
        }
        const beforeRevision = command.action.expectedRevision;
        readObservationScope(readyWindow, command.session, beforeRevision, scope => {
          if (!scope.ok) { reply(scope); return; }
          if (socket.destroyed) return;
          const tracked = trackedRepairs.get(setId);
          if (faceComparisonJobId && (!tracked?.faceScope?.allowVerifiedRestore || !repairApproval || adoption || acceptPartialMedia)) {
            reply(failure('INVALID_REQUEST', '仅已预授权的原脸试修可以核对完整画面后采纳。')); return;
          }
          if (tracked && unconfirmedRepairStops.has(tracked.directory)) { reply(unconfirmedRepairStop()); return; }
          if (tracked && repairScopeBusy.has(tracked.directory)) { reply(repairBusy()); return; }
          dispatch(readyWindow, command, DESKTOP_AUTOMATION_TIMEOUT_MS, async prepared => {
            if (!prepared.ok) return prepared;
            const addObservation = (data: Record<string, unknown>) => {
              if (!observeAfter || typeof data.revision !== 'number') return data;
              try {
                const job = options.exportJobs?.has(observeAfter.jobId) ? undefined :
                  options.frameObservation?.request({ ...observeAfter, name: 'observe.frames',
                    session: command.session, expectedRevision: data.revision }, scope.root);
                return { ...data, observation: job?.ok ? job.data : { status: 'unavailable', jobId: observeAfter.jobId,
                  message: job?.message ?? 'Frame observation is unavailable or the job ID is in use.' } };
              } catch {
                return { ...data, observation: { status: 'unavailable', jobId: observeAfter.jobId } };
              }
            };
            if (prepared.data.status === 'adoption-blocked' && prepared.data.pendingAdoption !== undefined) {
              const pending = RehearsalPendingAdoptionSchema.safeParse(prepared.data.pendingAdoption);
              if (!pending.success || pending.data.projectId !== command.session.projectId ||
                  pending.data.source.candidateId !== candidateId || prepared.data.candidateId !== candidateId ||
                  prepared.data.revision !== beforeRevision ||
                  adoption && (adoption.mode !== 'produce' ||
                    !isDeepStrictEqual(retainedAdoptionRequirements(pending.data.adoptionGate), adoption.required))) {
                return failure('COMMAND_FAILED', '未能核对这次制作的必要内容；正式工程未改动。');
              }
              try { await rehearsalDrafts.retainPendingAdoption(command.session.projectId, scope.root, pending.data); }
              catch { return failure('COMMAND_FAILED', '未能留存这次制作的必要内容；正式工程未改动。'); }
              const data = { ...prepared.data };
              delete data.pendingAdoption;
              return { ok: true, data };
            }
            const proofExpected = !!adoption || prepared.data.adoptionProof !== undefined;
            const checks = proofExpected && (prepared.data.status === 'adoption-check-ready' || prepared.data.status === 'confirmation-draft-ready')
              ? RehearsalAdoptionProofSchema.safeParse(prepared.data.adoptionProof) : undefined;
            if (checks && (!checks.success || prepared.data.candidateId !== candidateId || prepared.data.revision !== beforeRevision ||
                adoption && !isDeepStrictEqual(checks.data.map(row => row.required), adoption.required))) {
              return failure('COMMAND_FAILED', '无法核对本段的必要内容。正式工程未改动。');
            }
            const checkLiveRequiredAudio = async () => {
              if (!checks?.success) return [];
              const missing = new Set(await timeRehearsal('requiredAudioCheck', () => rehearsalDrafts.unavailableLiveAudio(
                command.session.projectId, scope.root, checks.data.flatMap(row => row.audioParts ?? (row.audio ? [row.audio] : [])))));
              const targets = z.array(RehearsalAdoptionTargetSchema).max(8).safeParse(prepared.data.adoptionTargets);
              return checks.data.map(({ audio, audioParts, ...row }, index) => {
                const missingClipIds = audioParts?.filter(part => missing.has(part.id)).map(part => part.clipId) ?? [];
                const target = targets.success && targets.data.length === checks.data.length ? targets.data[index] : undefined;
                return { ...row,
                  ...(missingClipIds.length > 0 && { missingClipIds }),
                  ...((audio && missing.has(audio.id) || missingClipIds.length > 0) &&
                    { error: '所需录音缺失、内容已变，或无法核验当前版本。', ...(target && { target }) }),
                };
              });
            };
            if (prepared.data.status === 'adoption-check-ready') {
              if (!checks?.success) return failure('COMMAND_FAILED', '必要内容未得到验证。');
              const deferred = RehearsalDeferredBeatsSchema.optional().safeParse(prepared.data.deferredRehearsalBeats);
              if (!deferred.success || adoption && !isDeepStrictEqual(deferred.data, adoption.deferred))
                return failure('COMMAND_FAILED', '待补说明未得到验证。');
              const requirements = await checkLiveRequiredAudio();
              const current = await new Promise<Parameters<Parameters<typeof readObservationScope>[3]>[0]>(resolve =>
                readObservationScope(readyWindow, command.session, beforeRevision, resolve));
              if (!current.ok) return current;
              if (current.root !== scope.root) return failure('STALE_SESSION', '排练工程已切换。');
              if (requirements.some(row => row.error)) return { ok: true, data: { status: 'adoption-blocked',
                candidateId, revision: beforeRevision, requirements, message: '必要录音尚未就绪；正式工程未改动。' } };
              const data = { status: adoption?.mode === 'check' ? 'adoption-checked' : 'confirmed',
                candidateId, revision: beforeRevision, requirements, changed: false, wouldChange: prepared.data.wouldChange === true,
                ...(deferred.data && { deferredRehearsalBeats: deferred.data }) };
              return { ok: true, data: adoption?.mode === 'check' ? data : addObservation(data) };
            }
            if (adoption && prepared.data.status === 'confirmed') return failure('COMMAND_FAILED', '必要内容未得到验证。');
            if (adoption?.mode === 'check' && prepared.data.status === 'confirmation-draft-ready') {
              return failure('COMMAND_FAILED', '校对请求不能采纳排练。');
            }
            if (prepared.data.status !== 'confirmation-draft-ready') {
              return prepared.data.status === 'confirmed'
                ? { ok: true, data: addObservation(prepared.data) } : prepared;
            }
            const draft = RehearsalDraftSchema.safeParse(prepared.data.retainedDraft);
            const confirmation = z.uuid().safeParse(prepared.data.confirmationId);
            if (!confirmation.success || !draft.success || draft.data.projectId !== command.session.projectId || !draft.data.retainedForConfirmation || draft.data.comicChoiceConfirmed ||
                (draft.data.comicChoiceHistory && draft.data.comicChoiceHistory.setId !== setId) ||
                draft.data.source.candidateId !== candidateId || draft.data.id !== candidateId ||
                prepared.data.revision !== beforeRevision ||
                !isDeepStrictEqual(draft.data.adoptionGate?.proof, checks?.data) ||
                adoption && !isDeepStrictEqual(draft.data.adoptionGate?.deferred, adoption.deferred)) {
              return failure('COMMAND_FAILED', 'The Editor did not provide a verified rehearsal confirmation draft.');
            }
            const reaction = draft.data.styleReaction;
            const styleProof = styleSoundProofs.get(setId);
            const currentStyleSound = async () => {
              if (!reaction || !styleProof || !sameProductionSession(styleProof.session, command.session) ||
                  styleProof.root !== scope.root || styleProof.revision !== beforeRevision || !isDeepStrictEqual(styleProof.receipt, reaction)) return false;
              const { sourceExitMs: _exit, ...input } = reaction;
              void _exit;
              const checked = await pinStyleSound(scope.root, command.session, beforeRevision, input, styleProof.privateOccurrence);
              return !!checked && isDeepStrictEqual(checked.receipt, reaction) && isDeepStrictEqual(checked.media, styleProof.media);
            };
            if ((reaction || styleProof) && !await currentStyleSound())
              return failure('REVISION_CONFLICT', '原声或反应音效的实际素材版本已变化，未采纳。');
            const gaze = draft.data.styleGaze, gazeProof = styleGazeProofs.get(setId);
            if ((gaze || gazeProof) && (!gaze || !gazeProof ||
              !sameProductionSession(gazeProof.session, command.session) || gazeProof.root !== scope.root ||
              gazeProof.revision !== beforeRevision || !isDeepStrictEqual(gazeProof.receipt, gaze)))
              return failure('REVISION_CONFLICT', '原目光排练依据已变化，未采纳。');
            const comparisons = [reaction?.comparison, gaze?.comparison].filter(row => row !== undefined);
            const currentComparisons = async () => {
              for (const comparison of comparisons) if (!await verifiedStyleComparison(comparison, scope.root, command.session, beforeRevision)) return false;
              return true;
            };
            if (!await currentComparisons())
              return failure('REVISION_CONFLICT', '对照的原戏许可或保存来源已变化，未采纳新戏。');
            const sequenceMedia = SequenceAdoptionMediaSchema.optional().safeParse(prepared.data.sequenceMedia);
            if (!sequenceMedia.success) return failure('COMMAND_FAILED', '无法验证混合续排素材。');
            const changedArtwork = draft.data.artworkVersions?.flatMap(version => [version.before, version.after]);
            // Live source eligibility is independent of optional history metadata.
            // C/D guard the exact original source; B's ordinary artwork proof
            // includes both versions, even when the B-only comparison has no history.
            const comicLiveArtwork = draft.data.liveComicCue
              ? [...draft.data.comicLiveArtwork ?? [], ...changedArtwork ?? []] : undefined;
            try {
              if (sequenceMedia.data) await rehearsalDrafts.assertLiveArtwork(command.session.projectId, scope.root, sequenceMedia.data);
              await timeRehearsal('liveArtworkCheck', () => rehearsalDrafts.assertLiveArtwork(command.session.projectId, scope.root,
                comicLiveArtwork ?? changedArtwork));
            } catch {
              return failure('COMMAND_FAILED', '新画稿缺失、旧画稿不可恢复或入库内容已变；请检查来源后重新试演。');
            }
            let stored: RehearsalDraft;
            try {
              const retained = await timeRehearsal('retainAndVerify', async () => {
                const saved = await rehearsalDrafts.retain(command.session.projectId, scope.root, draft.data);
                return saved === 'collision' ? undefined : rehearsalDrafts.inspect(command.session.projectId, scope.root, draft.data.id);
              });
              if (!retained) return failure('REVISION_CONFLICT', 'The retained candidate has a different revision. Retain it explicitly or derive a new candidate.');
              stored = retained;
            } catch {
              return failure('COMMAND_FAILED', 'Could not retain this candidate. Nothing was applied; the rehearsal is still available.');
            }
            const coverage = retainedRehearsalCoverage(stored);
            if (stored.artworkVersions?.some(({ after }) => !stored.images?.some(asset =>
              asset.id === after.id && asset.sha256 === after.sha256) || coverage.missingImageIds.includes(after.id))) {
              return failure('COMMAND_FAILED', '换源所用的新画稿缺失或内容已变；请重新导入后试演。');
            }
            const requirements = checks?.success ? await checkLiveRequiredAudio() : undefined;
            if (requirements?.some(row => row.error)) return { ok: true, data: { status: 'adoption-blocked', candidateId,
              revision: beforeRevision, requirements, retainedDraftId: stored.id,
              message: '必要录音尚未就绪；不采纳半段表演。' } };
            if (!acceptPartialMedia && (coverage.missingImageIds.length || coverage.missingAudioIds.length || coverage.missingVideoIds.length || coverage.mediaScopeIncomplete || coverage.unfrozenMediaCount)) {
              return { ok: true, data: { status: 'retention-incomplete', revision: beforeRevision, retainedDraftId: stored.id, ...coverage,
                message: 'This candidate is retained with incomplete historical media. Review the gaps before accepting them; the formal Project is unchanged.' } };
            }
            if (socket.destroyed) return;
            let permit: MainRepairBudget | undefined;
            let release: (() => void) | undefined;
            let faceEvidence: Awaited<ReturnType<ReturnType<typeof createDesktopFrameObservationJobs>['reviewFaceRepair']>>;
            if (tracked) {
              const directory = await repairBudget.locate({ root: scope.root, projectId: command.session.projectId,
                shotId: tracked.shotId, markerId: tracked.markerId, faceOccurrence: tracked.faceOccurrence,
                faceSequenceId: tracked.faceScope?.occurrence?.sequenceId }).catch(() => undefined);
              if (directory !== tracked.directory || tracked.instanceId !== command.session.instanceId || tracked.revision !== beforeRevision)
                return failure('REVISION_CONFLICT', '试修所依据的镜头已经变化，请重新明确授权。');
              release = acquireRepairScope(directory);
              if (!release) return unconfirmedRepairStops.has(directory) ? unconfirmedRepairStop() : repairBusy();
              if (unconfirmedRepairStops.has(directory)) { release(); return unconfirmedRepairStop(); }
              const status = await repairBudget.read(directory).catch(() => undefined);
              if (!status) { release(); return failure('UNAVAILABLE', '无法核对本地停止依据；未采纳试修。'); }
              if (status.stopped) {
                release();
                return { ok: true, data: { status: 'repair-stopped', reason: status.stopped,
                  attempts: status.consumed, durableBudget: { ...repairBudgetCounts(status), limit: tracked.limit } } };
              }
              permit = { kind: 'checked', action: 'confirm', setId, ...repairBudgetCounts(status), limit: tracked.limit };
              if (tracked.faceScope) {
                const settled = tracked.candidates.get(candidateId);
                if (!faceComparisonJobId || !tracked.faceOriginal || !settled) {
                  release();
                  return failure('UNAVAILABLE', '缺少本次原脸试修与正式对照片的对应记录。');
                }
                const version = stored.source.candidateVersion;
                try {
                  const snapshot = options.readLiveProjectSnapshot?.(scope.root);
                  const range = snapshot && faceRepairCaptureRange(snapshot.project, tracked.faceScope);
                  if (range) {
                    const expected = faceRepairComparison(setId, faceComparisonJobId, beforeRevision, tracked.shotId,
                      range, tracked.faceOriginal, { id: candidateId, version }, tracked.faceScope.occurrence);
                    faceEvidence = await options.frameObservation?.reviewFaceRepair?.(expected, scope.root, command.session);
                  }
                  await verifyFaceRepair(scope.root, command.session, beforeRevision, tracked.faceScope);
                } catch {
                  release();
                  return failure('REVISION_CONFLICT', '原脸、素材或对照范围已变，请重新试验。');
                }
                if (faceEvidence?.verdict === 'no-gain') {
                  unconfirmedRepairStops.add(directory);
                  try {
                    const stopped = await repairBudget.recordStop(directory, settled, candidateId, 'no-gain', 'native-face-comparison');
                    if (!stopped.stopped) return unconfirmedRepairStop();
                    unconfirmedRepairStops.delete(directory);
                    return { ok: true, data: { status: 'repair-stopped', reason: stopped.stopped, faceEvidence,
                      attempts: stopped.consumed, durableBudget: { ...repairBudgetCounts(stopped), limit: tracked.limit } } };
                  } catch { return unconfirmedRepairStop(); }
                  finally { release(); }
                }
                if (faceEvidence?.verdict !== 'improved') {
                  release();
                  return { ok: true, data: { status: 'repair-authorization-required', faceEvidence,
                    message: '邻帧、对照画面或声音尚未核实，请保留原版与试修供复看。' } };
                }
                permit.verifiedFace = { jobId: faceComparisonJobId, candidateId, version };
              }
            }
            if (stored.assemblyHandRepair) {
              const guard = stored.assemblyHandRepair;
              const { digest, seriesId, episodeId, recordId, attachmentEventId, replacementAssetId, expectedRevision } = guard.proof;
              const verified = expectedRevision === beforeRevision && await seriesContinuity({
                name: 'series.continuity', action: 'prepare-assembly-hand-repair', seriesId, episodeId,
                recordId, attachmentEventId, replacementAssetId, expectedRevision, expectedDigest: digest,
              }, { projectRoot: scope.root, projectId: command.session.projectId, openInstanceId: command.session.instanceId,
                revision: beforeRevision, episodeId }).catch(() => undefined);
              const operation = verified && verified.ok ? verified.data.operation : undefined;
              const actual = operation && typeof operation === 'object' && 'edit' in operation ? operation.edit : undefined;
              if (!actual || typeof actual !== 'object' || !('assemblyRepair' in actual) || !isDeepStrictEqual(actual.assemblyRepair, guard)) {
                release?.();
                return failure('REVISION_CONFLICT', '原场记、许可、换件或实际文件已变化，未采纳正式手势。');
              }
            }
            if (sequenceMedia.data) try { await rehearsalDrafts.assertLiveArtwork(command.session.projectId, scope.root, sequenceMedia.data); }
            catch { release?.(); return failure('REVISION_CONFLICT', '混合续排素材已变化，未采纳。'); }
            const liveArtwork = comicLiveArtwork ?? changedArtwork;
            if (liveArtwork?.length) try { await rehearsalDrafts.assertLiveArtwork(command.session.projectId, scope.root, liveArtwork); }
            catch { release?.(); return failure('REVISION_CONFLICT', '试演所需画稿已变化，未采纳。'); }
            if (!await currentComparisons()) {
              release?.(); return failure('REVISION_CONFLICT', '对照的原戏许可或保存来源已变化，未采纳新戏。');
            }
            if ((reaction || styleProof) && !await currentStyleSound()) {
              release?.(); return failure('REVISION_CONFLICT', '原声或反应音效的实际素材版本已变化，未采纳。');
            }
            if (crossConfirmationProof && (crossBatchProofs.get(setId) !== crossConfirmationProof ||
                scope.root !== crossConfirmationProof.root || !await recheckBatchProof(crossConfirmationProof, command.session) ||
                crossBatchProofs.get(setId) !== crossConfirmationProof)) {
              release?.(); return failure('REVISION_CONFLICT', '跨批素材在正式采纳前已变化，未采纳。');
            }
            if (finalCastingMedia && !await finalCastingMedia()) {
              release?.(); return failure('REVISION_CONFLICT', '独立选角实际素材在正式采纳前已变化，未采纳。');
            }
            if (socket.destroyed) { release?.(); return; }
            dispatch(readyWindow, command, DESKTOP_AUTOMATION_TIMEOUT_MS, async result => {
              if (!result.ok) return result;
              const { directorReceipt, ...data } = result.data;
              if (data.status !== 'confirmed') return { ok: true, data };
              data.retainedDraftId = draft.data.id;
              if (faceEvidence) data.faceEvidence = faceEvidence;
              Object.assign(data, coverage);
              if (requirements) data.requirements = requirements;
              if (stored.adoptionGate?.deferred) data.deferredRehearsalBeats = stored.adoptionGate.deferred;
              // The edit is already committed. Neither observation nor receipt storage may trigger a replay.
              Object.assign(data, addObservation(data));
              if (stored.comicChoiceHistory && data.changed === true) {
                try {
                  if (data.candidateId !== candidateId || typeof data.revision !== 'number' || data.revision <= beforeRevision)
                    throw Error('Comic comparison settlement does not match the confirmed candidate.');
                  await rehearsalDrafts.recordComicAcceptance(command.session.projectId, scope.root, stored, {
                    candidateId, candidateVersion: stored.source.candidateVersion, sessionId, instanceId: command.session.instanceId,
                    beforeRevision, afterRevision: data.revision,
                  });
                  data.comicHistoryStatus = 'recorded';
                } catch {
                  data.comicHistoryStatus = 'unavailable';
                  data.comicHistoryWarning = '已采纳；未能登记换梗对照的采纳回执。不要重复采纳。';
                }
              }
              if (!directorReceipt || !data.changed) return { ok: true, data };
              const verified = DirectorReceiptSchema.safeParse(directorReceipt);
              if (verified.success && data.candidateId === candidateId &&
                  (reviewOccurrence ? (verified.data.styleChoice
                    ? verified.data.styleChoice.shotId === reviewOccurrence.shotId &&
                      verified.data.styleChoice.occurrence?.sequenceId === reviewOccurrence.sequenceId &&
                      verified.data.styleChoice.occurrence.occurrenceId === reviewOccurrence.occurrenceId
                    : verified.data.reviewLocations?.length && verified.data.reviewLocations.every(location =>
                      location.shotId === reviewOccurrence.shotId && location.sequenceId === reviewOccurrence.sequenceId &&
                      location.occurrenceId === reviewOccurrence.occurrenceId))
                    : !verified.data.reviewLocations && !verified.data.styleChoice?.occurrence) &&
                  JSON.stringify(verified.data.artworkVersions) === JSON.stringify(stored.artworkVersions) &&
                  JSON.stringify(verified.data.deferredRehearsalBeats) === JSON.stringify(stored.adoptionGate?.deferred)) {
                try {
                  const withCapture = DirectorReceiptSchema.parse({ ...verified.data, confirmedRehearsal: {
                    setId, candidateId, candidateVersion: stored.source.candidateVersion,
                  }, capture: {
                    sessionId, instanceId: command.session.instanceId, beforeRevision, afterRevision: data.revision,
                  } });
                  await directorReviews.save(command.session.projectId, scope.root, withCapture);
                  return { ok: true, data: { ...data, directorReviewId: verified.data.id, directorReviewStatus: 'recorded' } };
                } catch { /* The Editor already committed; do not report it as a failed write. */ }
              }
              return { ok: true, data: { ...data, directorReviewStatus: 'unavailable',
                warning: 'The edit was applied; its review receipt could not be retained. Do not repeat the edit.' } };
            }, undefined, undefined, undefined, undefined, confirmation.data, undefined, undefined, permit, release);
            return undefined;
          }, undefined, undefined, undefined, undefined, true);
        });
        return;
      }
      if ((command.name === 'impact.rework.plan' || command.name === 'impact.rework.apply') && command.basis.kind === 'frozen') {
        if (command.session.sessionId !== sessionId) { reply(failure('STALE_SESSION', 'Read the current desktop session first.')); return; }
        const queue = options.exportQueue?.worker;
        if (!queue?.provenance) { reply(failure('UNAVAILABLE', 'Frozen delivery provenance is unavailable.')); return; }
        const { jobId, timeMs } = command.basis;
        void queue.provenance({ kind: 'provenance', jobId, timeMs }).then(trace => {
          if (socket.destroyed) return;
          const { locator, edit } = command;
          const hit = trace.status === 'frozen' ? trace.picture.find(row => row.occurrenceId === locator.occurrenceId) : undefined;
          const matchingSound = edit.kind !== 'sound' || (trace.status === 'frozen' && trace.sound.find(sound =>
            sound.role === 'sfx' && sound.origin.kind === 'occurrence' && sound.origin.occurrenceId === locator.occurrenceId &&
            sound.origin.clipId === edit.clipId && !sound.origin.instancePath?.length && sound.assetId === edit.expectedAssetId));
          if (trace.status !== 'frozen' || !hit?.contentSha256 || !matchingSound || trace.projectId !== locator.projectId ||
            trace.sequenceId !== locator.sequenceId || trace.sequenceTimeMs !== locator.sequenceTimeMs ||
            hit.shotId !== locator.shotId || hit.takeId !== locator.takeId || hit.sourceTimeMs !== locator.sourceTimeMs ||
            hit.startMs !== locator.startMs || hit.endMs !== locator.endMs || hit.sourceInMs !== locator.sourceInMs ||
            hit.sourceOutMs !== locator.sourceOutMs || hit.rate !== locator.rate || hit.reverse !== locator.reverse ||
            locator.contentSha256 !== hit.contentSha256) {
            reply(failure('COMMAND_FAILED', 'The locator does not match the verified frozen delivery.')); return;
          }
          dispatch(readyWindow, { ...command,
            ...(edit.kind === 'sound' && matchingSound !== true
              ? { edit: { ...edit, expectedAssetSha256: matchingSound.assetSha256 } } : {}),
          });
        }, error => reply(queueFailure(error)));
        return;
      }
      if (isProjectIO(command.name)) {
        socket.setTimeout(PROJECT_IO_TIMEOUT_MS + 1_000);
        dispatch(readyWindow, command, PROJECT_IO_TIMEOUT_MS);
        return;
      }
      // A retained symbol can need a full render batch before the editor
      // commits its drawings. Keep the same connection for the save receipt.
      if (command.name === 'fla.graphic.import') {
        socket.setTimeout(FLA_BATCH_IMPORT_TIMEOUT_MS + 1_000);
        dispatch(readyWindow, command, FLA_BATCH_IMPORT_TIMEOUT_MS);
        return;
      }
      if (command.name === 'asset.image.read' && !command.imageSequence && command.sampleIndex === undefined &&
          command.sourceTimeMs === undefined && options.readStill && options.readLiveProjectSnapshot) {
        const { session, assetId } = command;
        const deadline = Date.now() + DESKTOP_AUTOMATION_TIMEOUT_MS;
        const read = options.readStill, snapshot = options.readLiveProjectSnapshot;
        // The editor owns session and revision. Only a matching live snapshot
        // can answer locally. Missing snapshots and non-stills use the editor.
        readObservationScope(readyWindow, session, undefined, scope => {
          if (socket.destroyed) return;
          if (!scope.ok) { reply(scope); return; }
          const before = snapshot(scope.root);
          const asset = before?.project.assets.find(row => row.id === assetId);
          if (!before || before.openInstanceId !== session.instanceId || before.project.id !== session.projectId ||
              before.revision !== scope.revision || asset?.kind !== 'image' || !asset.sha256 ||
              (asset.mimeType !== 'image/png' && asset.mimeType !== 'image/jpeg')) {
            dispatch(readyWindow, command);
            return;
          }
          const sha256 = asset.sha256;
          void read(before.project, { projectRoot: scope.root, assetId, sha256 }).then(image => {
            if (socket.destroyed) return;
            if (!image.ok) { reply(failure('COMMAND_FAILED', image.error.message)); return; }
            readObservationScope(readyWindow, session, undefined, after => {
              if (socket.destroyed) return;
              if (!after.ok) { reply(after); return; }
              if (Date.now() >= deadline) { reply(failure('TIMEOUT', 'Image observation expired.')); return; }
              const current = snapshot(after.root);
              if (after.root !== scope.root || current?.project.id !== session.projectId ||
                  current.openInstanceId !== session.instanceId) {
                reply(failure('STALE_SESSION', 'The active Project instance changed.'));
                return;
              }
              // A different layer may have changed while reading. Check the
              // source itself, or ask the editor if Main is behind.
              if (current.revision !== after.revision) { dispatch(readyWindow, command); return; }
              const latest = current.project.assets.find(a => a.id === assetId);
              if (latest?.kind !== 'image' || latest.sha256 !== sha256 || latest.relativePath !== asset.relativePath ||
                  latest.mimeType !== asset.mimeType || latest.width !== asset.width || latest.height !== asset.height ||
                  image.assetId !== assetId) {
                reply(failure('REVISION_CONFLICT', 'The asset changed during image observation.'));
                return;
              }
              if (stream && Math.ceil(image.byteLength / 3) * 4 >= 64 * 1024 * 1024) {
                reply(oversizedImage());
                return;
              }
              reply({ ok: true, data: { assetId, mimeType: image.mimeType, width: image.width, height: image.height,
                byteLength: image.byteLength, bytesBase64: Buffer.from(image.bytes.buffer, image.bytes.byteOffset, image.bytes.byteLength).toString('base64') } });
            });
          }, () => reply(failure('COMMAND_FAILED', 'The image could not be read.')));
        });
        return;
      }
      dispatch(readyWindow, command);

      function authorizeProject(target: BrowserWindow,
        requested: { sessionId: string; projectId: string; instanceId: number }, revision: number | undefined,
        run: (root: string) => DesktopAutomationResult | Promise<DesktopAutomationResult>): void {
        if (requested.sessionId !== sessionId) {
          reply(failure('STALE_SESSION', 'The requested desktop session is no longer active.'));
          return;
        }
        // A real operation must wait for the editor's live project check. The
        // short availability hint can expire while a newly opened project mounts.
        dispatch(target, { name: 'query', target: { kind: 'project' } }, DESKTOP_AUTOMATION_TIMEOUT_MS, async result => {
          if (socket.destroyed) return;
          const scope = checkedProjectRoot(result, requested, revision);
          return scope.ok ? run(scope.root) : scope;
        });
      }

      function dispatch(target: BrowserWindow, command: DesktopAutomationRendererRequest['command'],
        timeoutMs = DESKTOP_AUTOMATION_TIMEOUT_MS,
        projectResult?: (result: DesktopAutomationResult) => DesktopAutomationResult | Promise<DesktopAutomationResult | undefined>,
        flaSequence?: DesktopFlaSequenceManifest, productionRecoveryRequestId?: string, directorReceipt?: DirectorReceipt,
        rehearsalDraft?: RehearsalDraft, rehearsalConfirmation?: true | string,
        bindLateDirector?: (requestId: string, senderId: number) => void,
        cameraBorrowReference?: CameraBorrowReference, mainRepairBudget?: MainRepairBudget, releaseRepairScope?: () => void, retainedSequence?: RetainedRehearsalSequence, unavailableSequenceImages?: string[], retainedScreening?: RetainedBatchScreening, activateScreening?: string, occurrenceMedia?: { verifiedVisibleHandMarkId: string }): void {
        const requestId = randomUUID();
        const deadlineMs = Date.now() + timeoutMs;
        const prepareRehearsalConfirmation = rehearsalConfirmation === true;
        const collectRehearsalReceipt = command.name === 'rehearsal' && (command.action.kind === 'occurrence-key-accept' ||
          command.action.kind === 'occurrence-sound-accept' ||
          command.action.kind === 'confirm' && !prepareRehearsalConfirmation);
        // The Renderer owns the occurrence-to-set mapping. Capture the pending
        // set IDs at lookup dispatch and validate its exact returned identity,
        // so unrelated occurrence queries remain legal and late results cannot
        // accidentally reconcile a write which was pending at lookup time.
        const soundLookupPendingSets = () => command.name === 'rehearsal' && command.action.kind === 'occurrence-sound-find'
          ? new Set([...pending.values()].flatMap(request => {
              const original = request.occurrenceSoundAcceptance;
              return original && original.session.sessionId === command.session.sessionId &&
                original.session.projectId === command.session.projectId &&
                original.session.instanceId === command.session.instanceId ? [original.setId] : [];
            })) : undefined;
        const soundLookupPending = soundLookupPendingSets();
        const soundLookupUnsettled = command.name === 'rehearsal' && command.action.kind === 'occurrence-sound-find'
          ? new Map(unsettledSoundAcceptances) : undefined;
        const soundAcceptance: SoundAcceptance | undefined = command.name === 'rehearsal' && command.action.kind === 'occurrence-sound-accept'
          ? { setId: command.action.setId, session: command.session, candidateTakeId: command.action.candidateTakeId,
            receipt: randomUUID(), resolved: false } : undefined;
        if (soundAcceptance) unsettledSoundAcceptances.set(soundAcceptanceKey(soundAcceptance), soundAcceptance);
        const clearSoundAcceptance = (original: SoundAcceptance) => {
          const key = soundAcceptanceKey(original);
          if (unsettledSoundAcceptances.get(key) === original) unsettledSoundAcceptances.delete(key);
        };

        const collectGridRequest = projectResult && command.name === 'rehearsal' && (
          retainedScreening ? 'mutation' as const :
          (command.action.kind === 'batch-status' || command.action.kind === 'batch-shortlist' && command.action.verifyCachedBasis) && gridBusy.has(command.action.setId) ? 'probe' as const :
          command.action.kind === 'start-batch' && gridBusy.has(command.action.planId) ||
          command.action.kind === 'combine-batches' && command.action.picks.some(row => gridBusy.has(row.setId)) ||
          (command.action.kind === 'batch-rebuild' || command.action.kind === 'batch-advance' || command.action.kind === 'batch-refresh-media' || command.action.kind === 'batch-replace-artwork' ||
            command.action.kind === 'batch-shortlist' || command.action.kind === 'derive' || command.action.kind === 'combine' ||
            command.action.kind === 'release') && gridBusy.has(command.action.setId)
            ? 'mutation' as const : undefined);
        const timer = setTimeout(() => complete(requestId, bindLateDirector
          ? { ok: false, code: 'TIMEOUT', outcomeUnknown: true, message: 'Review change status is not yet known. Recheck the same operation ID.' }
          : collectRehearsalReceipt
          ? { ok: false, code: 'TIMEOUT', outcomeUnknown: true, message: 'The candidate confirmation is not yet proven. Look up its original selection; do not repeat it.' }
          : command.name === 'script.prop-revision.verified' || command.name === 'script.causal-binding.verified' || command.name==='script.causal-cut.verified' ||
            command.name==='script.causal-cut'&&command.action.kind==='withdraw' ||
            command.name === 'script.causal-binding' && command.action.kind === 'withdraw'
          ? { ok: false, code: 'TIMEOUT', outcomeUnknown: true, message: '原著操作结果暂未确认，请核对原操作记录，不要重复提交。' }
          : command.name === 'asset.delete'
          ? { ok: false, code: 'TIMEOUT', outcomeUnknown: true, message: 'Deletion may have reached disk. Check the saved Project before retrying.' }
          : command.name === 'fla.snapshot.import' || command.name === 'fla.graphic.import' || command.name === 'fla.parts.import' || command.name === 'fla.sequence.import'
            ? { ok: false, code: 'TIMEOUT', outcomeUnknown: true, recovery: { reason: 'unknown' },
              message: 'The FLA import may have reached disk. Check the saved Project before retrying.' }
            : command.name === 'resource.apply' && command.historicalUse
              ? { ok: false, code: 'TIMEOUT', outcomeUnknown: true, recovery: { reason: 'unknown' },
                message: 'Historical import or placement may have completed. Check the saved Project and editor before retrying.' }
          : isProjectIO(command.name)
          ? { ok: false, code: 'TIMEOUT', outcomeUnknown: true,
              message: '工程读写结果尚未确认，请先查询当前工程和保存状态再重试。' }
          : stream && command.name !== 'query' && command.name !== 'state' && !command.name.endsWith('.status')
              ? { ok: false, code: 'TIMEOUT', outcomeUnknown: true, message: 'No formal reply arrived. Verify the original operation or saved Project before retrying.' }
              : failure('TIMEOUT', 'The editor did not complete this request in time.')), timeoutMs);
        activeRequestId = requestId;
        const sentAt = dispatched = performance.now();
        rendererReceipt = undefined;
        pending.set(requestId, { socket, timer, deadlineMs, senderId: target.webContents.id,
          ...(bindLateDirector && { recoverDirector: true }),
          ...(collectRehearsalReceipt && { collectRehearsalReceipt: true }),
          ...(soundAcceptance && { occurrenceSoundAcceptance: soundAcceptance }),
          ...(releaseRepairScope && { collectRepairScope: true }),
          ...(collectGridRequest && { collectGridRequest }),
          onComplete: (result, fromRenderer) => {
            if (soundAcceptance && !result.ok && !result.outcomeUnknown) soundAcceptance.rejected = true;
            if (soundAcceptance && result.ok && result.data.status === 'occurrence-sound-accepted' &&
                result.data.takeId === soundAcceptance.candidateTakeId) {
              soundAcceptance.resolved = true;
              result = { ok: true, data: { ...result.data, acceptanceReceipt: soundAcceptance.receipt } };
            }
            if (command.name === 'rehearsal' && command.action.kind === 'occurrence-sound-find' && command.action.expectedSetId && result.ok &&
                (result.data.status !== 'occurrence-sound-found' || result.data.setId !== command.action.expectedSetId)) {
              const key = soundAcceptanceKey({ session: command.session, setId: command.action.expectedSetId });
              if (unsettledSoundAcceptances.has(key) || result.data.status === 'occurrence-sound-found') {
                result = { ok: false, code: 'UNAVAILABLE', outcomeUnknown: true, message: '原响点采纳结果尚不可核对。' };
              }
            }
            if (soundLookupPending && command.name === 'rehearsal' && result.ok &&
                result.data.status === 'occurrence-sound-found' && typeof result.data.setId === 'string') {
              const key = soundAcceptanceKey({ session: command.session, setId: result.data.setId });
              const unsettled = unsettledSoundAcceptances.get(key);
              if (soundLookupPending.has(result.data.setId) || soundLookupPendingSets()?.has(result.data.setId) ||
                  unsettled && soundLookupUnsettled?.get(key) !== unsettled) {
                result = { ok: false, code: 'UNAVAILABLE', outcomeUnknown: true, message: '原响点采纳仍在结算；请先核对原试听结果。' };
              } else if (unsettled) {
                const accepted = result.data.accepted as { takeId?: unknown } | undefined;
                if (!unsettled.rejected && accepted && accepted.takeId !== unsettled.candidateTakeId) {
                  result = { ok: false, code: 'UNAVAILABLE', outcomeUnknown: true, message: '原响点采纳身份不匹配；请核对原试听结果。' };
                } else {
                  unsettled.resolved = true;
                  result = { ok: true, data: { ...result.data, acceptanceReceipt: unsettled.receipt } };
                }
              }
            }
            if (fromRenderer && command.name === 'query' && command.target.kind === 'project' && result.ok) {
              const current = result.data.session as SoundAcceptance['session'] | undefined;
              if (current?.sessionId === sessionId) for (const original of unsettledSoundAcceptances.values()) {
                if (original.session.sessionId === sessionId && original.session.instanceId < current.instanceId)
                  clearSoundAcceptance(original);
              }
            }
            if (fromRenderer && authenticated !== undefined) {
              rendererReceipt = performance.now();
              if (command.name === 'rehearsal') {
                const phase = command.action.kind === 'start' ? 'candidateRendererRoundTrip' : command.action.kind === 'confirm'
                  ? prepareRehearsalConfirmation ? 'prepareRendererRoundTrip' : 'commitRendererRoundTrip'
                  : undefined;
                if (phase) rehearsalPhasesMs[phase] = rendererReceipt - sentAt;
              }
            }
            if (!projectResult) { releaseRepairScope?.(); reply(result); return; }
            void Promise.resolve().then(() => projectResult(result)).then(value => {
              releaseRepairScope?.();
              if (value) reply(value);
            }, () => {
              releaseRepairScope?.();
              reply(failure('COMMAND_FAILED', 'Could not prepare the requested formal receipt.'));
            });
          },
          ...((command.name === 'asset.import' || command.name === 'resource.source') && command.session.sessionId === sessionId ? { fileCommand: command } : {}) });
        if (command.name === 'shot.rename' || command.name === 'dialogue.update') dispatchedEdit = requestId;
        bindLateDirector?.(requestId, target.webContents.id);
        try {
          target.webContents.send(IPC_CHANNELS.DESKTOP_AUTOMATION_REQUEST, {
            ...(localCommand && { workbenchTurn: true }),
            ...(stream && command.name === 'undo' && previousCorrection && command.correctionOf === previousCorrection &&
              { correctionTarget: previousCorrection }),
            requestId, sessionId, deadlineMs, appVersion: options.appVersion, command, ...(flaSequence ? { flaSequence } : {}),
            // A frame request can beat the next React autosave effect. Synchronize
            // its project query before Main checks and freezes the requested revision.
            ...(captureFrameSnapshot && command.name === 'query' && { captureProductionBaseline: true }),
            ...(productionRecoveryRequestId ? { productionRecoveryRequestId } : {}),
            ...(directorReceipt ? { directorReceipt } : {}),
            ...(rehearsalDraft ? { rehearsalDraft } : {}),
            ...(prepareRehearsalConfirmation ? { prepareRehearsalConfirmation } : {}),
            ...(typeof rehearsalConfirmation === 'string' ? { rehearsalConfirmationId: rehearsalConfirmation } : {}),
            ...(cameraBorrowReference ? { cameraBorrowReference } : {}),
            ...(mainRepairBudget ? { mainRepairBudget } : {}),
            ...(retainedSequence ? { retainedSequence } : {}),
            ...(retainedScreening ? { retainedScreening } : {}),
            ...(activateScreening ? { activateScreening } : {}),
            ...(unavailableSequenceImages ? { unavailableSequenceImages } : {}),
            ...occurrenceMedia,
          });
        } catch {
          complete(requestId, failure('UNAVAILABLE', 'The desktop editor window closed.'));
        }
      }
    }

    if (localCommand) void dispatchAuthenticated(localCommand, performance.now()).catch(() => socket.destroy());
    else wire?.on('data', parseLine);
  }
  server.maxConnections = 32;

  async function connect() {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    server.on('error', () => { status = null; });
    const bound = server.address();
    if (typeof bound !== 'object' || !bound) throw new Error('Desktop automation socket has no address.');
    await writeFile(sessionFile, JSON.stringify({ protocol: DESKTOP_AUTOMATION_PROTOCOL, port: bound.port, processId: process.pid,
      credential: secret.toString('hex') }), { mode: 0o600, flag: 'wx' });
    status = { protocol: DESKTOP_AUTOMATION_PROTOCOL, appVersion: options.appVersion, sessionFile, cliFile: options.cliFile,
      ...(options.cliLauncherFile ? { cliLauncherFile: options.cliLauncherFile } : {}) };
  }

  const connected = connect();
  async function ready(event: IpcMainInvokeEvent) {
    if (!trustedSender(event)) return false;
    try { await connected; } catch { return false; }
    return status !== null && trustedSender(event);
  }
  options.ipcMain.handle(IPC_CHANNELS.DESKTOP_AUTOMATION_STATUS, async (event, value: unknown) => {
    return value === undefined && await ready(event) ? status : null;
  });

  options.ipcMain.handle(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_AUDIO, async (event, value: unknown) => {
    const parsed = RetainedRehearsalImageRequestSchema.safeParse(value);
    const missing = (assetId: string) => ({ ok: false, error: { code: 'ASSET_PREVIEW_AUDIO_READ_FAILED',
      assetId, message: 'This historical audio version is unavailable.' } });
    if (!await ready(event)) return missing('unavailable');
    const window = options.getWindow();
    if (!trustedSender(event) || !parsed.success || !window || parsed.data.session.sessionId !== sessionId) {
      return missing('unavailable');
    }
    const { session, revision, draftId, assetId, sha256 } = parsed.data;
    return new Promise(resolve => readObservationScope(window, session, revision, scope => {
      if (!scope.ok) { resolve(missing(assetId)); return; }
      void rehearsalDrafts.readAudio(session.projectId, scope.root, draftId, assetId, sha256).then(
        result => resolve(AssetPreviewAudioReadResponseSchema.safeParse(result).data ?? missing(assetId)),
        () => resolve(missing(assetId)));
    }));
  });
  options.ipcMain.handle(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_IMAGE, async (event, value: unknown) => {
    const parsed = RetainedRehearsalImageRequestSchema.safeParse(value);
    const missing = (assetId: string) => ({ ok: false, error: { code: 'ASSET_CANVAS_IMAGE_SOURCE_MISSING',
      assetId, message: 'This historical image version is unavailable.' } });
    if (!await ready(event)) return missing('unavailable');
    const window = options.getWindow();
    if (!trustedSender(event) || !parsed.success || !window || parsed.data.session.sessionId !== sessionId) {
      return missing('unavailable');
    }
    const { session, revision, draftId, assetId, sha256 } = parsed.data;
    return new Promise(resolve => readObservationScope(window, session, revision, scope => {
      if (!scope.ok) { resolve(missing(assetId)); return; }
      void rehearsalDrafts.readImage(session.projectId, scope.root, draftId, assetId, sha256).then(
        result => resolve(AssetCanvasImageReadResponseSchema.safeParse(result).data ?? missing(assetId)),
        () => resolve(missing(assetId)));
    }));
  });
  options.ipcMain.handle(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL, async (event, value: unknown) => {
    const command = DesktopRehearsalWorkbenchCommandSchema.safeParse(value);
    if (!trustedSender(event) || !command.success) return failure('INVALID_REQUEST', 'Invalid rehearsal workbench request.');
    if (!await ready(event)) return failure('UNAVAILABLE', '排练暂不可用。');
    const museCommand = command.data.name === 'script.prop-revision' || command.data.name === 'script.causal-binding' || command.data.name==='script.causal-cut' || command.data.name === 'query' && 'snapshot' in command.data
      ? command.data : undefined;
    if (museCommand) {
      const window = options.getWindow();
      if (!window || !options.readLiveProjectSnapshot) return failure('UNAVAILABLE', '无法核实当前工程。');
      const requested = museCommand.name === 'query' ? museCommand.snapshot : museCommand.session;
      const revision = museCommand.name === 'query' ? museCommand.snapshot.revision : museCommand.expectedRevision;
      const scope = await new Promise<Parameters<Parameters<typeof readObservationScope>[3]>[0]>(resolve =>
        readObservationScope(window, requested, revision, resolve));
      if (!scope.ok) return scope;
      if (!trustedSender(event)) return failure('UNAVAILABLE', '编辑器已关闭。');
      const current = options.readLiveProjectSnapshot(scope.root);
      if (current?.project.id !== requested.projectId || current.openInstanceId !== requested.instanceId || current.revision !== revision)
        return failure('REVISION_CONFLICT', '原著核对期间工程已变化。');
    }
    if (command.data.name === 'production.status' || command.data.name === 'production.feedback-draft' || command.data.name === 'source.archive') {
      const window = options.getWindow();
      if (!window) return failure('UNAVAILABLE', '无法核实当前工程。');
      const { session: requested } = command.data;
      const scope = await new Promise<Parameters<Parameters<typeof readObservationScope>[3]>[0]>(resolve =>
        readObservationScope(window, requested, undefined, resolve));
      if (!scope.ok) return scope;
      if (!trustedSender(event)) return failure('UNAVAILABLE', '编辑器已关闭。');
    }
    const local = DesktopAutomationSocketCommandSchema.safeParse(command.data);
    if (!local.success || !trustedSender(event)) return failure('INVALID_REQUEST', 'Invalid workbench command.');
    return new Promise<DesktopAutomationResult>(resolve => {
      const unknownMuseWrite = () => (command.data.name === 'script.prop-revision' || command.data.name === 'script.causal-binding' || command.data.name==='script.causal-cut') && command.data.action.kind !== 'plan';
      const unknownOccurrenceWrite = () => command.data.name === 'rehearsal' &&
        (command.data.action.kind === 'confirm' || command.data.action.kind === 'occurrence-key-accept' || command.data.action.kind === 'occurrence-sound-accept');
      const transportFailure = (message: string): DesktopAutomationResult => unknownOccurrenceWrite()
        ? { ok: false, code: 'COMMAND_FAILED', outcomeUnknown: true, message: '返工采纳回执未能确认，请核对原候选，不要重复提交。' }
        : unknownMuseWrite()
        ? { ok: false, code: 'COMMAND_FAILED', outcomeUnknown: true, message: '原著操作回执未能确认，请核对原操作记录，不要重复提交。' }
        : failure('UNAVAILABLE', message);
      bindConnection(new WorkbenchTurn(value => {
        if (!value) { resolve(transportFailure('The formal rehearsal response was incomplete.')); return; }
        try {
          const result = DesktopAutomationResultSchema.parse(value);
          // The workbench uses a separately scoped status channel. File paths
          // belong to Main and the authorized desktop automation client only.
          resolve(result.ok && command.data.name === 'rehearsal' && command.data.action.kind === 'observe'
            ? { ok: true, data: { admitted: true,
              // A target's next drag may replace this exact still-queued
              // admission. Return only its queue fact, never paths/artifacts.
              ...(command.data.action.continuous?.previewInitialPlayback === 'target' &&
                { queued: result.data.queued === true }) } } : result);
        }
        catch {
          const request = command.data;
          if (request.name === 'director.review' && (request.action.kind === 'reverse' || request.action.kind === 'restore') &&
            !request.action.preview && request.action.operationId) {
            resolve({ ok: false, code: 'COMMAND_FAILED', outcomeUnknown: true,
              message: 'Review reply could not be decoded. Recheck the original operation ID.' });
          } else if (unknownOccurrenceWrite() || unknownMuseWrite()) resolve(transportFailure('The formal rehearsal response was invalid.'));
          else resolve(failure('COMMAND_FAILED', 'The formal rehearsal response was invalid.'));
        }
      }), local.data);
    });
  });
  options.ipcMain.handle(IPC_CHANNELS.DESKTOP_AUTOMATION_PROJECT_HANDOFF, async (event, value: unknown) => {
    const request = DesktopProjectHandoffWorkbenchSchema.safeParse(value);
    if (!trustedSender(event) || !request.success) return failure('INVALID_REQUEST', '本机工程交接请求无效。');
    if (!await ready(event)) return failure('UNAVAILABLE', '本机工程交接暂不可用。');
    const data = request.data;
    if (data.kind === 'arsenal-bundle') {
      try { return { ok: true, data: await libraryShelf.bundle(data.action) }; }
      catch (error) { return failure('COMMAND_FAILED', error instanceof ShelfNotice
        ? error.message : '交接包、原件或目录无法核实，请检查摘要及缺件后重新预览。'); }
    }
    if (data.kind === 'handoff' || data.kind === 'receive-status') {
      const service = options.seriesTemplates?.projects;
      // Both authorized workbench and Agent claims share the native reservation.
      if (!service) return failure('UNAVAILABLE', '本机工程交接不可用。');
      const action = data.kind === 'handoff' ? data.action : data;
      if (action.kind === 'claim-unit') return runPortableClaim(service, action);
      try { return { ok: true, data: await runPortableHandoff(service, action, data.receiveId) }; }
      catch { return failure('COMMAND_FAILED', '封存字节、工程身份或接收位置无法核实。未覆盖现有工程或素材。'); }
    }
    const jobs = options.exportJobs;
    if (!jobs) return failure('UNAVAILABLE', '正式工程封存不可用。');
    const command = data.command;
    if (command.session.sessionId !== sessionId) return failure('STALE_SESSION', '原封存会话已变更。');
    // Query only the original exact job; a lookup never re-admits an expired job.
    if (data.kind === 'seal-status') return jobs.inspectPortableCopyJob?.(command) ?? failure('UNAVAILABLE', '原封存回执不可用。');
    if (!canSealPackage()) return failure('UNAVAILABLE', '请先结算活跃生产，再封存已保存工程。');
    const window = options.getWindow();
    if (!window) return failure('UNAVAILABLE', '无法核实当前工程。');
    const scope = await new Promise<Parameters<Parameters<typeof readObservationScope>[3]>[0]>(resolve =>
      readObservationScope(window, command.session, command.expectedRevision, resolve));
    if (!scope.ok) return scope;
    if (!trustedSender(event)) return failure('UNAVAILABLE', '编辑器已关闭。');
    if (scope.dirty) return failure('UNSAVED_CHANGES', '请先保存源工程，再封存独立副本。');
    if (options.frameObservation?.has(command.jobId)) return failure('INVALID_REQUEST', '本作业号属于画格观察。');
    return jobs.request(command, scope.root, false, canSealPackage, command.sourceOperationId
      ? async () => capturePortableProductionProgress(recoveryStore, command.sourceOperationId!, scope.root,
        await savedProductionProject(scope.root, command.session.projectId), command.expectedRevision,
        reviewId => directorReviews.get(command.session.projectId, scope.root, reviewId)) : undefined);
  });
  options.ipcMain.handle(IPC_CHANNELS.DESKTOP_AUTOMATION_IMPORT, async (event, value: unknown) => {
    if (!await ready(event)) throw new Error('The desktop import sender is unavailable.');
    const { requestId, projectRoot } = DesktopAutomationImportGrantSchema.parse(value);
    const request = pending.get(requestId);
    if (!request?.fileCommand || request.senderId !== event.sender.id ||
        Date.now() >= request.deadlineMs ||
        !(request.detachedImportRoot === projectRoot || (request.socket && !request.socket.destroyed))) {
      throw new Error('No active desktop asset import request.');
    }
    const command = request.fileCommand;
    delete request.fileCommand; // Consume before work begins, even if it fails.
    if (command.name === 'asset.import' && options.importAssets) {
      if (!mayAdopt(command)) throw Error('AGENT_ACCESS_REQUIRED_L4');
      return AssetImportResponseSchema.parse(await options.importAssets(projectRoot, command));
    }
    if (command.name === 'resource.source' && options.selectResourceSource) {
      return ProjectResourceImportChooseResponseSchema.parse(await options.selectResourceSource(projectRoot, command));
    }
    throw new Error('No active desktop asset import request.');
  });
  options.ipcMain.handle(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_OBSERVATION_CONTROL, async (event, value: unknown) => {
    if (!await ready(event)) return failure('UNAVAILABLE', '排练观察暂不可用。');
    const window = options.getWindow();
    if (!window || !trustedSender(event)) return failure('UNAVAILABLE', '无法核实编辑器。');
    const request = RehearsalObservationControlSchema.safeParse(value);
    if (!request.success) return failure('INVALID_REQUEST', '排练观察请求无效。');
    const { jobId, expectedRevision, session: requested, operation } = request.data;
    if (requested.sessionId !== sessionId) return failure('STALE_SESSION', '排练会话已变更。');
    const scoped = await new Promise<Parameters<Parameters<typeof readObservationScope>[3]>[0]>(resolve =>
      readObservationScope(window, requested, expectedRevision, resolve));
    if (!scoped.ok) return scoped;
    if (!trustedSender(event)) return failure('UNAVAILABLE', '编辑器已关闭。');
    if (request.data.operation === 'start-silhouette') {
      const { shotId, samples, silhouetteProbe } = request.data;
      return options.frameObservation?.request({ name: 'observe.frames', shotId, samples, silhouetteProbe, jobId,
        session: requested, expectedRevision }, scoped.root) ?? failure('UNAVAILABLE', '原生轮廓观察当前不可用。');
    }
    if (request.data.operation === 'status-silhouette' || request.data.operation === 'cancel-silhouette') {
      if (!options.frameObservation?.hasSilhouetteScope?.(jobId, scoped.root, requested, expectedRevision))
        return failure('NOT_FOUND', '原生轮廓观察已失效或不属于当前版本。');
      const result = request.data.operation === 'status-silhouette'
        ? await options.frameObservation.inspectAuthorized?.({ name: 'job.status', jobId })
        : options.frameObservation.inspect({ name: 'job.cancel', jobId });
      return trustedSender(event) && result ? result : failure('UNAVAILABLE', '轮廓观察回执当前不可用。');
    }
    if (request.data.operation === 'read-occlusion-picture') {
      const result = await options.frameObservation?.readOcclusionPicture?.(jobId, scoped.root, requested, expectedRevision,
        request.data.candidateId, request.data.candidateVersion, request.data.frameIndex, request.data.problem);
      return trustedSender(event) && result ? result : failure('UNAVAILABLE', '实际遮挡留档不可用。');
    }
    if (request.data.operation === 'read-priority') {
      const outcome = await options.frameObservation?.readPriorityFrame?.(jobId, scoped.root, requested, expectedRevision, request.data.frameIndex);
      return trustedSender(event) && outcome ? outcome : failure('UNAVAILABLE', '优先画格预览当前不可用。');
    }
    const outcome = options.frameObservation?.controls?.(jobId, scoped.root, requested, expectedRevision, request.data.operation);
    if (!outcome) return failure('UNAVAILABLE', '排练观察当前不可用。');
    if (operation !== 'open' && operation !== 'open-target-preview' || !outcome.ok) return outcome;
    const file = outcome.data.playbackPath;
    if (typeof file !== 'string' || !options.openRehearsalObservation) return failure('UNAVAILABLE', '无法打开对照播放。');
    const tail = options.frameObservation?.playbackTail?.(jobId, scoped.root, requested, expectedRevision, file);
    if (options.frameObservation?.playbackTail && !tail) return failure('NOT_FOUND', '观察播放来源已失效，请重新观察。');
    const error = await options.openRehearsalObservation(file, tail, window).catch(() => 'unavailable');
    if (error) return failure('UNAVAILABLE', '无法打开对照播放。');
    options.frameObservation?.recordPlaybackOpened?.(jobId, scoped.root, requested, expectedRevision, file);
    return { ok: true, data: { opened: true } };
  });
  function removeHandlers() {
    options.ipcMain.removeHandler(IPC_CHANNELS.DESKTOP_AUTOMATION_PROJECT_HANDOFF);
    options.ipcMain.removeHandler(IPC_CHANNELS.DESKTOP_AUTOMATION_STATUS);
    options.ipcMain.removeHandler(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL);
    options.ipcMain.removeHandler(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_IMAGE);
    options.ipcMain.removeHandler(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_AUDIO);
    options.ipcMain.removeHandler(IPC_CHANNELS.DESKTOP_AUTOMATION_IMPORT);
    options.ipcMain.removeHandler(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_OBSERVATION_CONTROL);
  }
  try {
    await connected;
  } catch (error) {
    removeHandlers();
    server.close();
    for (const socket of sockets) socket.destroy();
    throw error;
  }
  const projectChanged = (event: IpcMainEvent) => { if (trustedSender(event)) projects.changed(); };
  if (options.projectChangeEvents) options.ipcMain.on(IPC_CHANNELS.DESKTOP_AUTOMATION_CHANGED, projectChanged);
  const offExport = options.exportJobs?.subscribe?.(deliveries.changed);
  const offObservation = options.frameObservation?.subscribe?.(deliveries.changed);
  options.ipcMain.on(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, onReply);
  return () => {
    status = null;
    removeHandlers();
    offExport?.();
    offObservation?.();
    if (options.projectChangeEvents) options.ipcMain.removeListener(IPC_CHANNELS.DESKTOP_AUTOMATION_CHANGED, projectChanged);
    options.ipcMain.removeListener(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, onReply);
    for (const { timer } of pending.values()) clearTimeout(timer);
    pending.clear();
    unsettledSoundAcceptances.clear();
    videoImports.clear();
    production.clear();
    stagedProduction.clear();
    detachInspectionQueue?.();
    inspectionQueue?.close();
    options.flaInspection?.close();
    libraryShelf.close();
    void visualSearch.close();
    libraryDirectoryIndex.close();
    for (const socket of sockets) socket.destroy();
    server.close();
    try { unlinkSync(sessionFile); } catch { /* A stopped listener never accepts the orphaned credential. */ }
  };
}
