/// <reference types="vite/client" />

import type { MouthPoseAnalysisRequest, MouthPoseAnalysisResponse } from '../shared/mouth-pose-analysis-api';
import type {
  AssetImportProjectRequest,
  AssetImportResponse,
} from '../shared/asset-import-api';
import type {
  ProjectResourceImportApplyRequest,
  ProjectResourceImportApplyResponse,
  ProjectResourceImportChooseRequest,
  ProjectResourceImportChooseResponse,
  ProjectResourceImportPreviewRequest,
  ProjectResourceImportPreviewResponse,
} from '../shared/project-resource-import-api';
import type {
  AssetMetadataCancelResponse,
  AssetMetadataRequest,
  AssetMetadataResponse,
} from '../shared/asset-metadata-api';
import type {
  AssetDeleteRequest,
  AssetDeleteResponse,
} from '../shared/asset-delete-api';
import type {
  AssetThumbnailReadRequest,
  AssetThumbnailReadResponse,
} from '../shared/asset-thumbnail-api';
import type {
  AssetCanvasImageReadRequest,
  AssetCanvasImageReadResponse,
} from '../shared/asset-canvas-image-api';
import type {
  AssetDialogueSilenceRequest,
  AssetPreviewAudioInfoResponse,
  AssetPreviewAudioReadRequest,
  AssetPreviewAudioReadResponse,
} from '../shared/asset-preview-audio-api';
import type { DialogueSilenceIntervals } from '../shared/dialogue-silence';
import type {
  AppPingResponse,
  HiddenReadyResponse,
} from '../shared/ipc/contracts';
import type {
  ExportFrameFailed,
  ExportFrameReady,
  ExportLoadProbeRequest,
  ExportLoadFormalRequest,
  ExportRenderFrameRequest,
  ExportCancelRenderRequest,
} from '../shared/export-types';
import type {
  RecentProjectsListResponse,
  RecentProjectsOpenRequest,
  RecentProjectsOpenResponse,
  RecentProjectsRelocateRequest,
  RecentProjectsRelocateResponse,
  RecentProjectsRemoveRequest,
} from '../shared/recent-projects-api';
import type {
  AutosaveTrackRequest,
  AutosaveUpdateRequest,
  RecoveryAcknowledgeResponse,
  RecoveryDetectResponse,
  RecoveryDiscardResponse,
  RecoveryError,
  RecoveryIgnoreResponse,
  RecoveryRestoreResponse,
  RecoverySelectionRequest,
} from '../shared/recovery-api';
import type {
  ProjectChooseDirectoryResponse,
  ProjectCreateAtRequest,
  ProjectCreateRequest,
  ProjectOpenRequest,
  ProjectOpenFolderResponse,
  ProjectOperationResponse,
  ProjectSaveRequest,
  ProjectSaveTemplateRequest,
  ProjectSwitchGuardRequest,
  ProjectSwitchGuardResponse,
} from '../shared/project-api';
import type {
  ExportCancelResponse,
  ExportRevealOutputResponse,
  ExportJobUpdate,
  ExportStartResponse,
  FullProbeExportRequest,
} from '../shared/export-types';
import type {
  ExportPreparationCancelResponse,
  ExportPreparationDiscardRequest,
  ExportPreparationDiscardResponse,
  ExportPreparationRequest,
  ExportPreparationResponse,
  ExportPreparationSelectOutputRequest,
  ExportPreparationSelectOutputResponse,
  ExportPreparationSnapshotStatusResponse,
} from '../shared/export-preparation-types';
import type {
  NativeCloseSyncRequest,
  NativeCloseSyncResponse,
} from '../shared/native-close-sync';
import type {
  FlaCancelResponse,
  FlaInspectionStarted,
  FlaInspectionResponse,
  FlaRasterPreviewResponse,
  FlaWorkerError,
  FlaWorkerProgress,
  FlaWorkerResult,
  FlaWorkerStartRequest,
} from '../shared/fla-import-api';
import type {
  FlaSoundCancelRequest,
  FlaSoundImportRequest,
  FlaSoundPreviewRequest,
  FlaSoundPreviewResponse,
  FlaSoundTimelineImportRequest,
  FlaSoundTimelineImportResponse,
} from '../shared/fla-sound-api';
import type {
  FlaVideoImportRequest,
  FlaVideoImportResponse,
} from '../shared/fla-video-api';
import type {
  FlaAssetCommitRequest,
  FlaAssetCommitResponse,
} from '../shared/fla-asset-commit-api';
import type {
  FlaRenderableTargetCatalogRequest,
  FlaRenderableTargetCatalogResponse,
  FlaStaticSnapshotCancelRequest,
  FlaStaticSnapshotCancelResponse,
  FlaStaticSnapshotCommitRequest,
  FlaStaticSnapshotCommitResponse,
  FlaStaticSnapshotPreviewRequest,
  FlaStaticSnapshotPreviewResponse,
} from '../shared/fla-static-snapshot-api';
import type {
  FlaFrameSequenceCancelRequest,
  FlaFrameSequenceCancelResponse,
  FlaFrameSequenceCommitRequest,
  FlaFrameSequenceCommitResponse,
  FlaFrameSequenceProgress,
  FlaFrameSequenceRequest,
  FlaFrameSequenceResponse,
} from '../shared/fla-frame-sequence-api';
import type {
  FlaPartPreviewCancelRequest,
  FlaPartPreviewCancelResponse,
  FlaPartPreviewRequest,
  FlaPartPreviewResponse,
} from '../shared/fla-part-preview-api';
import type {
  FlaCharacterCreateRequest,
  FlaCharacterCreateResponse,
  FlaCharacterCreateStatusRequest,
  FlaCharacterCreateStatusResponse,
} from '../shared/fla-character-create-api';
import type {
  FlaGraphicInstanceCommitRequest,
  FlaGraphicInstanceCommitResponse,
} from '../shared/fla-graphic-instance-api';

import type { DesktopAutomationRendererRequest, DesktopAutomationRendererResponse, DesktopAutomationStatus } from '../shared/desktop-automation-api';

declare global {
  interface Window {
    __pandaStageIssue816Acceptance?: {
      lastAttemptId: string | null;
      lastMainResponse: ExportPreparationResponse | null;
      inspect: () => Promise<unknown> | unknown;
      saveCurrentProject: () => Promise<unknown>;
      editUnsavedFixture: () => Promise<unknown> | unknown;
      setExportScenario: (
        scenario: 'baseline' | 'audio' | 'multi-shot' | 'no-background',
      ) => Promise<unknown>;
      reopenSamePath: () => Promise<unknown>;
      prepare: () => Promise<unknown>;
    };
    pandaStage: {
      desktopAutomation: {
        status(): Promise<DesktopAutomationStatus>;
        onRequest(callback: (request: DesktopAutomationRendererRequest) => void): () => void;
        respond(response: DesktopAutomationRendererResponse): void;
      };
      app: {
        ping: () => Promise<AppPingResponse>;
      };
      project: {
        chooseDirectory: () => Promise<ProjectChooseDirectoryResponse>;
        openFolder: (
          projectRoot: string,
        ) => Promise<ProjectOpenFolderResponse>;
        confirmSwitch: (
          request: ProjectSwitchGuardRequest,
        ) => Promise<ProjectSwitchGuardResponse>;
        create: (
          request: ProjectCreateRequest,
        ) => Promise<ProjectOperationResponse>;
        createAt: (
          request: ProjectCreateAtRequest,
        ) => Promise<ProjectOperationResponse>;
        open: (
          request: ProjectOpenRequest,
        ) => Promise<ProjectOperationResponse>;
        save: (
          request: ProjectSaveRequest,
        ) => Promise<ProjectOperationResponse>;
        saveTemplate: (request: ProjectSaveTemplateRequest) => Promise<ProjectOperationResponse>;
      };
      assets: {
        choose: (
          request: AssetImportProjectRequest,
        ) => Promise<AssetImportResponse>;
        importDropped: (
          request: AssetImportProjectRequest,
          files: readonly File[],
        ) => Promise<AssetImportResponse>;
        refreshMetadata: (
          request: AssetMetadataRequest,
        ) => Promise<AssetMetadataResponse>;
        cancelMetadata: (
          requestId: string,
        ) => Promise<AssetMetadataCancelResponse>;
        delete: (
          request: AssetDeleteRequest,
        ) => Promise<AssetDeleteResponse>;
        readThumbnail: (
          request: AssetThumbnailReadRequest,
        ) => Promise<AssetThumbnailReadResponse>;
        readCanvasImage: (
          request: AssetCanvasImageReadRequest,
        ) => Promise<AssetCanvasImageReadResponse>;
        readAudio: (
          request: AssetPreviewAudioReadRequest,
        ) => Promise<AssetPreviewAudioReadResponse>;
        analyzeMouthPoses: (request: MouthPoseAnalysisRequest) => Promise<MouthPoseAnalysisResponse>;
        cancelMouthPoseAnalysis: (requestId: string) => Promise<void>;
        analyzeDialogueSilence: (request: AssetDialogueSilenceRequest) => Promise<DialogueSilenceIntervals | null>;
        getAudioInfo: (
          request: AssetPreviewAudioReadRequest,
        ) => Promise<AssetPreviewAudioInfoResponse>;
      };
      projectResourceImport: {
        chooseSource: (
          request: ProjectResourceImportChooseRequest,
        ) => Promise<ProjectResourceImportChooseResponse>;
        preview: (
          request: ProjectResourceImportPreviewRequest,
        ) => Promise<ProjectResourceImportPreviewResponse>;
        apply: (
          request: ProjectResourceImportApplyRequest,
        ) => Promise<ProjectResourceImportApplyResponse>;
      };
      recentProjects: {
        list: () => Promise<RecentProjectsListResponse>;
        open: (
          request: RecentProjectsOpenRequest,
        ) => Promise<RecentProjectsOpenResponse>;
        remove: (
          request: RecentProjectsRemoveRequest,
        ) => Promise<RecentProjectsListResponse>;
        relocate: (
          request: RecentProjectsRelocateRequest,
        ) => Promise<RecentProjectsRelocateResponse>;
      };
      autosave: {
        track: (
          request: AutosaveTrackRequest,
        ) => Promise<RecoveryAcknowledgeResponse>;
        update: (
          request: AutosaveUpdateRequest,
        ) => Promise<RecoveryAcknowledgeResponse>;
        stop: (
          projectRoot: string,
        ) => Promise<RecoveryAcknowledgeResponse>;
        onError: (
          callback: (error: RecoveryError) => void,
        ) => () => void;
      };
      nativeClose: {
        onSyncRequest: (
          callback: (request: NativeCloseSyncRequest) => void,
        ) => () => void;
        respondSync: (response: NativeCloseSyncResponse) => void;
      };
      recovery: {
        detect: (projectRoot: string) => Promise<RecoveryDetectResponse>;
        restore: (
          request: RecoverySelectionRequest,
        ) => Promise<RecoveryRestoreResponse>;
        ignore: (
          request: RecoverySelectionRequest,
        ) => Promise<RecoveryIgnoreResponse>;
        discard: (
          request: RecoverySelectionRequest,
        ) => Promise<RecoveryDiscardResponse>;
      };
      export: {
        startProbe: (
          request: FullProbeExportRequest,
        ) => Promise<ExportStartResponse>;
        startFormal: (
          snapshotId: string,
          reuseSnapshot?: boolean,
        ) => Promise<ExportStartResponse>;
        cancel: (jobId: string) => Promise<ExportCancelResponse>;
        revealOutput: (jobId: string) => Promise<ExportRevealOutputResponse>;
        onUpdate: (callback: (update: ExportJobUpdate) => void) => () => void;
      };
      exportPreparation: {
        selectOutput: (
          request: ExportPreparationSelectOutputRequest,
        ) => Promise<ExportPreparationSelectOutputResponse>;
        prepare: (
          request: ExportPreparationRequest,
        ) => Promise<ExportPreparationResponse>;
        cancel: (
          attemptId: string,
        ) => Promise<ExportPreparationCancelResponse>;
        getSnapshotRetryStatus: (
          snapshotId: string,
        ) => Promise<ExportPreparationSnapshotStatusResponse>;
        discard: (
          request: ExportPreparationDiscardRequest,
        ) => Promise<ExportPreparationDiscardResponse>;
      };
      fla: {
        chooseAndInspect: (requestId?: string) => Promise<FlaInspectionResponse>;
        previewSound: (request: FlaSoundPreviewRequest) => Promise<FlaSoundPreviewResponse>;
        cancelSoundPreview: (request: FlaSoundCancelRequest) => Promise<{ accepted: boolean }>;
        importSound: (request: FlaSoundImportRequest) => Promise<AssetImportResponse>;
        importSceneSoundTimeline: (request: FlaSoundTimelineImportRequest) => Promise<FlaSoundTimelineImportResponse>;
        importVideo: (request: FlaVideoImportRequest) => Promise<FlaVideoImportResponse>;
        previewRaster: (sessionId: string, mediaId: string) => Promise<FlaRasterPreviewResponse>;
        onInspectionStarted: (
          callback: (event: FlaInspectionStarted) => void,
        ) => () => void;
        cancel: (sessionId: string) => Promise<FlaCancelResponse>;
        commitSelected: (
          request: FlaAssetCommitRequest,
        ) => Promise<FlaAssetCommitResponse>;
        staticSnapshotCatalog: (
          request: FlaRenderableTargetCatalogRequest,
        ) => Promise<FlaRenderableTargetCatalogResponse>;
        staticSnapshotPreview: (
          request: FlaStaticSnapshotPreviewRequest,
        ) => Promise<FlaStaticSnapshotPreviewResponse>;
        staticSnapshotCommit: (
          request: FlaStaticSnapshotCommitRequest,
        ) => Promise<FlaStaticSnapshotCommitResponse>;
        staticSnapshotCancel: (
          request: FlaStaticSnapshotCancelRequest,
        ) => Promise<FlaStaticSnapshotCancelResponse>;
        partPreview: (
          request: FlaPartPreviewRequest,
        ) => Promise<FlaPartPreviewResponse>;
        partPreviewCancel: (
          request: FlaPartPreviewCancelRequest,
        ) => Promise<FlaPartPreviewCancelResponse>;
        createCharacterFromParts: (
          request: FlaCharacterCreateRequest,
        ) => Promise<FlaCharacterCreateResponse>;
        getCharacterCreateStatus: (
          request: FlaCharacterCreateStatusRequest,
        ) => Promise<FlaCharacterCreateStatusResponse>;
        frameSequenceRender: (
          request: FlaFrameSequenceRequest,
        ) => Promise<FlaFrameSequenceResponse>;
        frameSequenceCancel: (
          request: FlaFrameSequenceCancelRequest,
        ) => Promise<FlaFrameSequenceCancelResponse>;
        frameSequenceCommit: (
          request: FlaFrameSequenceCommitRequest,
        ) => Promise<FlaFrameSequenceCommitResponse>;
        commitGraphicInstance: (
          request: FlaGraphicInstanceCommitRequest,
        ) => Promise<FlaGraphicInstanceCommitResponse>;
        frameSequenceProgressSubscribe: (
          callback: (progress: FlaFrameSequenceProgress) => void,
        ) => () => void;
      };
    };
    pandaStageFlaParser: {
      ready: () => void;
      onStart: (callback: (request: FlaWorkerStartRequest) => void) => () => void;
      onCancel: (callback: (sessionId: string) => void) => () => void;
      progress: (payload: FlaWorkerProgress) => void;
      result: (payload: FlaWorkerResult) => void;
      error: (payload: FlaWorkerError) => void;
    };
    pandaStageHidden: {
      ready: () => Promise<HiddenReadyResponse>;
      onLoadProbe: (
        callback: (request: ExportLoadProbeRequest) => void,
      ) => () => void;
      onLoadFormal: (
        callback: (request: ExportLoadFormalRequest) => void,
      ) => () => void;
      probeLoaded: (payload: {
        jobId: string;
        acknowledged: true;
      }) => void;
      formalLoaded: (payload: {
        jobId: string;
        acknowledged: true;
      }) => void;
      onRenderFrame: (
        callback: (request: ExportRenderFrameRequest) => void,
      ) => () => void;
      onCancelExport: (
        callback: (request: ExportCancelRenderRequest) => void,
      ) => () => void;
      frameReady: (payload: ExportFrameReady) => void;
      frameFailed: (payload: ExportFrameFailed) => void;
    };
  }
}

export {};
