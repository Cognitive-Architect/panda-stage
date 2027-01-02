import type { AssetPreviewAudioReadResponse } from '../asset-preview-audio-api';
import type { RetainedRehearsalImageRequest } from '../desktop-automation-rehearsal-api';
import type { AssetCanvasImageReadResponse } from '../asset-canvas-image-api';
import type { DesktopRehearsalWorkbenchCommand } from '../desktop-automation-api';
import type { ContractInvoke, ContractResponse } from './invoke-contract';
import type { appInvoke } from './invoke/app';
import type { projectInvoke } from './invoke/project';
import type { assetsInvoke } from './invoke/assets';
import type { exportInvoke, exportPreparationInvoke } from './invoke/export';
import type { flaInvoke } from './invoke/fla';
import type { recoveryInvoke } from './invoke/recovery';
import type { recentProjectsInvoke } from './invoke/recent-projects';
import type { projectResourceImportInvoke } from './invoke/project-resource-import';
import type { autorigInvoke } from './invoke/autorig';
import type { AssetCanvasImageSourceChanges } from '../asset-canvas-image-api';
import type { AssetImportProjectRequest, AssetImportResponse } from '../asset-import-api';
import type { AutosaveUpdateRequest, RecoveryError } from '../recovery-api';
import type { ProjectTrackedSaveRequest } from '../project-api';
import type { ExportJobUpdate } from '../export-types';
import type {
  ExportPreparationDiscardRequest,
  ExportPreparationRequest,
  ExportPreparationResponse,
} from '../export-preparation-types';
import type { FlaInspectionStarted } from '../fla-import-api';
import type { FlaFrameSequenceProgress } from '../fla-frame-sequence-api';
import type { NativeCloseSyncRequest, NativeCloseSyncResponse } from '../native-close-sync';
import type {
  DesktopAutomationImportGrant,
  DesktopProjectHandoffWorkbenchRequest,
  DesktopAutomationResult,
  DesktopAutomationRendererRequest,
  DesktopAutomationRendererResponse,
  DesktopAutomationStatus,
} from '../desktop-automation-api';

import type { RehearsalObservationControl } from '../desktop-automation-rehearsal-api';

export type Unsubscribe = () => void;

/**
 * The main-window bridge surface (`window.pandaStage`).
 *
 * Every plain method is derived from its invoke contract, so the channel, the
 * argument type and the result type come from the same declaration the Main
 * handler uses. The methods that wrap a scalar into a request object, default
 * an argument, translate `File` objects, or answer with `void` declare their
 * public shape here — that shape is the API, not a duplicated schema.
 *
 * This is a type-only module: importing it never pulls Electron or preload
 * code into the renderer bundle.
 */
export interface PandaStageBridge {
  readonly desktopAutomation: {
    readRehearsalAudio(request: RetainedRehearsalImageRequest): Promise<AssetPreviewAudioReadResponse>;
    readRehearsalImage(request: RetainedRehearsalImageRequest): Promise<AssetCanvasImageReadResponse>;
    rehearsal(command: DesktopRehearsalWorkbenchCommand): Promise<DesktopAutomationResult>;
    projectHandoff(request: DesktopProjectHandoffWorkbenchRequest): Promise<DesktopAutomationResult>;
    status(): Promise<DesktopAutomationStatus>;
    rehearsalObservationControl(request: RehearsalObservationControl): Promise<DesktopAutomationResult>;
    onRequest(callback: (request: DesktopAutomationRendererRequest) => void): Unsubscribe;
    projectChanged?(): void;
    respond(response: DesktopAutomationRendererResponse): void;
    importAssets(request: DesktopAutomationImportGrant): Promise<AssetImportResponse>;
    selectResourceSource(request: DesktopAutomationImportGrant): Promise<ContractResponse<typeof projectResourceImportInvoke.chooseSource>>;
  };
  readonly app: {
    ping(): Promise<ContractResponse<typeof appInvoke.ping>>;
  };
  readonly project: {
    chooseDirectory(): Promise<ContractResponse<typeof projectInvoke.chooseDirectory>>;
    openFolder(projectRoot: string): Promise<ContractResponse<typeof projectInvoke.openFolder>>;
    confirmSwitch: ContractInvoke<typeof projectInvoke.confirmSwitch>;
    create: ContractInvoke<typeof projectInvoke.create>;
    createAt: ContractInvoke<typeof projectInvoke.createAt>;
    open: ContractInvoke<typeof projectInvoke.open>;
    save: ContractInvoke<typeof projectInvoke.save>;
    saveTracked(request: ProjectTrackedSaveRequest): Promise<ContractResponse<typeof projectInvoke.save>>;
    saveTemplate: ContractInvoke<typeof projectInvoke.saveTemplate>;
    saveCopy: ContractInvoke<typeof projectInvoke.saveCopy>;
    cancelUpgrade: ContractInvoke<typeof projectInvoke.cancelUpgrade>;
    inspectTemplate: ContractInvoke<typeof projectInvoke.inspectTemplate>;
    seriesPerformance: ContractInvoke<typeof projectInvoke.seriesPerformance>;
    seriesProduction: ContractInvoke<typeof projectInvoke.seriesProduction>;
  };
  readonly assets: {
    createGenesisActor: ContractInvoke<typeof assetsInvoke.createGenesisActor>;
    genesisHealth: ContractInvoke<typeof assetsInvoke.genesisHealth>;
    genesisRestore: ContractInvoke<typeof assetsInvoke.genesisRestore>;
    assetFolderRelinkPlan: ContractInvoke<typeof assetsInvoke.assetFolderRelinkPlan>;
    assetFolderRelinkApply: ContractInvoke<typeof assetsInvoke.assetFolderRelinkApply>;
    planGenesisVisual: ContractInvoke<typeof assetsInvoke.planGenesisVisual>;
    commitGenesisVisual: ContractInvoke<typeof assetsInvoke.commitGenesisVisual>;
    supplementShelf: ContractInvoke<typeof assetsInvoke.supplementShelf>;
    planGenesisScript: ContractInvoke<typeof assetsInvoke.planGenesisScript>;
    compareGenesisScript: ContractInvoke<typeof assetsInvoke.compareGenesisScript>;
    commitGenesisScript: ContractInvoke<typeof assetsInvoke.commitGenesisScript>;
    choose: ContractInvoke<typeof assetsInvoke.choose>;
    /**
     * The only method that accepts `File` objects: the trusted preload turns
     * them into paths through `webUtils.getPathForFile`, so a renderer can
     * never submit an arbitrary local path in their place.
     */
    importDropped(
      request: AssetImportProjectRequest,
      files: readonly File[],
    ): Promise<AssetImportResponse>;
    refreshMetadata: ContractInvoke<typeof assetsInvoke.refreshMetadata>;
    cancelMetadata(requestId: string): Promise<ContractResponse<typeof assetsInvoke.cancelMetadata>>;
    delete: ContractInvoke<typeof assetsInvoke.remove>;
    deleteBatch?: ContractInvoke<typeof assetsInvoke.removeBatch>;
    displayImage?: ContractInvoke<typeof assetsInvoke.displayImage>;
    readThumbnail: ContractInvoke<typeof assetsInvoke.readThumbnail>;
    readCanvasImage: ContractInvoke<typeof assetsInvoke.readCanvasImage>;
    onCanvasImageSourceChanges?(callback: (changes: AssetCanvasImageSourceChanges) => void): Unsubscribe;
    readAudio: ContractInvoke<typeof assetsInvoke.readAudio>;
    analyzeMouthPoses: ContractInvoke<typeof assetsInvoke.analyzeMouthPoses>;
    recognizeDialogue: ContractInvoke<typeof assetsInvoke.recognizeDialogue>;
    /** Fire-and-forget: the channel answers with nothing. */
    cancelMouthPoseAnalysis(requestId: string): Promise<void>;
    analyzeDialogueSilence: ContractInvoke<typeof assetsInvoke.analyzeDialogueSilence>;
    prepareRetakeAudio?: ContractInvoke<typeof assetsInvoke.prepareRetakeAudio>;
    getAudioInfo: ContractInvoke<typeof assetsInvoke.getAudioInfo>;
  };
  readonly projectResourceImport: {
    library?: ContractInvoke<typeof projectResourceImportInvoke.library>;
    onLibraryPublished?(callback: () => void): Unsubscribe;
    chooseSource: ContractInvoke<typeof projectResourceImportInvoke.chooseSource>;
    readVisual: ContractInvoke<typeof projectResourceImportInvoke.readVisual>;
    preview: ContractInvoke<typeof projectResourceImportInvoke.preview>;
    apply: ContractInvoke<typeof projectResourceImportInvoke.apply>;
    readAppearance: ContractInvoke<typeof projectResourceImportInvoke.readAppearance>;
    planAppearance: ContractInvoke<typeof projectResourceImportInvoke.planAppearance>;
    applyAppearance: ContractInvoke<typeof projectResourceImportInvoke.applyAppearance>;
  };
  readonly recentProjects: {
    list(request?: Parameters<ContractInvoke<typeof recentProjectsInvoke.list>>[0]): Promise<ContractResponse<typeof recentProjectsInvoke.list>>;
    open: ContractInvoke<typeof recentProjectsInvoke.open>;
    remove: ContractInvoke<typeof recentProjectsInvoke.remove>;
    relocate: ContractInvoke<typeof recentProjectsInvoke.relocate>;
    cleanup?: ContractInvoke<typeof recentProjectsInvoke.cleanup>;
  };
  readonly autosave: {
    track: ContractInvoke<typeof recoveryInvoke.autosaveTrack>;
    update(request: AutosaveUpdateRequest): Promise<ContractResponse<typeof recoveryInvoke.autosaveUpdate>>;
    updateShots: ContractInvoke<typeof recoveryInvoke.autosaveUpdateShots>;
    stop(projectRoot: string): Promise<ContractResponse<typeof recoveryInvoke.autosaveStop>>;
    onError(callback: (error: RecoveryError) => void): Unsubscribe;
  };
  readonly nativeClose: {
    onSyncRequest(callback: (request: NativeCloseSyncRequest) => void): Unsubscribe;
    respondSync(response: NativeCloseSyncResponse): void;
  };
  readonly recovery: {
    detect(projectRoot: string): Promise<ContractResponse<typeof recoveryInvoke.detect>>;
    restore: ContractInvoke<typeof recoveryInvoke.restore>;
    ignore: ContractInvoke<typeof recoveryInvoke.ignore>;
    discard: ContractInvoke<typeof recoveryInvoke.discard>;
    historicalNotes: ContractInvoke<typeof recoveryInvoke.historicalNotes>;
    copyProtected: ContractInvoke<typeof recoveryInvoke.copyProtected>;
  };
  readonly export: {
    startFormal(snapshotId: string, reuseSnapshot?: boolean): Promise<ContractResponse<typeof exportInvoke.startFormal>>;
    cancel(jobId: string): Promise<ContractResponse<typeof exportInvoke.cancelJob>>;
    revealOutput(jobId: string, openFile?: true, openRecovery?: true): Promise<ContractResponse<typeof exportInvoke.revealOutput>>;
    onUpdate(callback: (update: ExportJobUpdate) => void): Unsubscribe;
  };
  readonly exportPreparation: {
    resources: ContractInvoke<typeof exportPreparationInvoke.resources>;
    queue: ContractInvoke<typeof exportPreparationInvoke.queue>;
    seriesDelivery: ContractInvoke<typeof exportPreparationInvoke.seriesDelivery>;
    pinReview: ContractInvoke<typeof exportPreparationInvoke.pinReview>;
    probe: ContractInvoke<typeof exportPreparationInvoke.probe>;
    selectOutput: ContractInvoke<typeof exportPreparationInvoke.selectOutput>;
    /**
     * The response schema keeps `candidate.project` opaque; the adapter below
     * re-validates it with `ProjectSchema`, which is what makes this narrowed
     * result type true rather than asserted.
     */
    prepare(request: ExportPreparationRequest): Promise<ExportPreparationResponse>;
    cancel(attemptId: string): Promise<ContractResponse<typeof exportPreparationInvoke.cancel>>;
    getSnapshotRetryStatus(
      snapshotId: string,
    ): Promise<ContractResponse<typeof exportPreparationInvoke.getSnapshotRetryStatus>>;
    discard(request: ExportPreparationDiscardRequest): Promise<
      ContractResponse<typeof exportPreparationInvoke.discard>
    >;
  };
  readonly fla: {
    chooseAndInspect(requestId?: string): Promise<ContractResponse<typeof flaInvoke.inspectChoose>>;
    onInspectionStarted(callback: (event: FlaInspectionStarted) => void): Unsubscribe;
    cancel(sessionId: string): Promise<ContractResponse<typeof flaInvoke.cancel>>;
    previewSound: ContractInvoke<typeof flaInvoke.previewSound>;
    cancelSoundPreview: ContractInvoke<typeof flaInvoke.cancelSoundPreview>;
    importSound: ContractInvoke<typeof flaInvoke.importSound>;
    importSceneSoundTimeline: ContractInvoke<typeof flaInvoke.importSceneSoundTimeline>;
    previewVideo: ContractInvoke<typeof flaInvoke.previewVideo>;
    cancelVideoPreview: ContractInvoke<typeof flaInvoke.cancelVideoPreview>;
    importVideo: ContractInvoke<typeof flaInvoke.importVideo>;
    previewRaster(sessionId: string, mediaId: string): Promise<ContractResponse<typeof flaInvoke.previewRaster>>;
    commitSelected: ContractInvoke<typeof flaInvoke.commitSelected>;
    staticSnapshotCatalog: ContractInvoke<typeof flaInvoke.staticSnapshotCatalog>;
    staticSnapshotPreview: ContractInvoke<typeof flaInvoke.staticSnapshotPreview>;
    staticSnapshotCommit: ContractInvoke<typeof flaInvoke.staticSnapshotCommit>;
    staticSnapshotCancel: ContractInvoke<typeof flaInvoke.staticSnapshotCancel>;
    partPreview: ContractInvoke<typeof flaInvoke.partPreview>;
    partPreviewCancel: ContractInvoke<typeof flaInvoke.partPreviewCancel>;
    partRefetch: ContractInvoke<typeof flaInvoke.partRefetch>;
    partInvalidate: ContractInvoke<typeof flaInvoke.partInvalidate>;
    createCharacterFromParts: ContractInvoke<typeof flaInvoke.createCharacterFromParts>;
    getCharacterCreateStatus: ContractInvoke<typeof flaInvoke.getCharacterCreateStatus>;
    frameSequenceRender: ContractInvoke<typeof flaInvoke.frameSequenceRender>;
    frameSequenceCancel: ContractInvoke<typeof flaInvoke.frameSequenceCancel>;
    frameSequenceCommit: ContractInvoke<typeof flaInvoke.frameSequenceCommit>;
    commitGraphicInstance: ContractInvoke<typeof flaInvoke.commitGraphicInstance>;
    frameSequenceProgressSubscribe(callback: (progress: FlaFrameSequenceProgress) => void): Unsubscribe;
  };
  readonly autorig: {
    runtimeStatus(): Promise<ContractResponse<typeof autorigInvoke.runtimeStatus>>;
    importLayeredPsd: ContractInvoke<typeof autorigInvoke.importLayeredPsd>;
    prepareImage: ContractInvoke<typeof autorigInvoke.prepareImage>;
    startImageJob: ContractInvoke<typeof autorigInvoke.startImageJob>;
    retryJob: ContractInvoke<typeof autorigInvoke.retryJob>;
    editDraft: ContractInvoke<typeof autorigInvoke.editDraft>;
    inspectDraft: ContractInvoke<typeof autorigInvoke.inspectDraft>;
    applyImage: ContractInvoke<typeof autorigInvoke.applyImage>;
    materializeSplit: ContractInvoke<typeof autorigInvoke.materializeSplit>;
    replaceSplitPart: ContractInvoke<typeof autorigInvoke.replaceSplitPart>;
    generateBitmapSkin: ContractInvoke<typeof autorigInvoke.generateBitmapSkin>;
    cancelJob: ContractInvoke<typeof autorigInvoke.cancelJob>;
  };
}
