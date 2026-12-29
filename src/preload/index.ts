import { AssetCanvasImageReadResponseSchema } from '../shared/asset-canvas-image-api';
import { AssetPreviewAudioReadResponseSchema } from '../shared/asset-preview-audio-api';
import { RetainedRehearsalImageRequestSchema } from '../shared/desktop-automation-rehearsal-api';
/**
 * Main-window preload bridge (C01-E, #1628).
 *
 * Every plain request/response method is one `invokeContract(...)` binding, so
 * the channel, the request schema and the response schema come from the same
 * contract the Main handler uses. Nothing here accepts a channel from the
 * renderer, and `ipcRenderer` is never exposed.
 *
 * The methods that are not a plain request/response pair keep an explicit
 * adapter: `desktopAutomation.status` sends no payload, `importDropped`
 * translates `File` objects through `webUtils.getPathForFile`, `prepare` keeps
 * its nested Project checks, and the scalar/default-argument methods keep their
 * existing public signatures.
 */

import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { serveAnimatedImage } from './animated-image';
import { ProjectSchema } from '../domain/models/project';
import { AssetCanvasImageSourceChangesSchema, type AssetCanvasImageSourceChanges } from '../shared/asset-canvas-image-api';
import { IPC_CHANNELS } from '../shared/ipc/channels';
import {
  AssetImportProjectRequestSchema,
  declaredMimeTypeForAssetPath,
  type AssetImportProjectRequest,
} from '../shared/asset-import-api';
import {
  DesktopAutomationImportGrantSchema,
  DesktopAutomationResultSchema,
  DesktopProjectHandoffWorkbenchSchema,
  DesktopRehearsalWorkbenchCommandSchema,
  DesktopAutomationRendererRequestSchema,
  DesktopAutomationRendererResponseSchema,
  DesktopAutomationStatusSchema,
  type DesktopAutomationRendererRequest,
  type DesktopAutomationRendererResponse,
} from '../shared/desktop-automation-api';
import { ExportJobUpdateSchema, type ExportJobUpdate } from '../shared/export-types';
import { FlaInspectionStartedSchema, type FlaInspectionStarted } from '../shared/fla-import-api';
import {
  FlaFrameSequenceProgressSchema,
  type FlaFrameSequenceProgress,
} from '../shared/fla-frame-sequence-api';
import {
  NativeCloseSyncRequestSchema,
  NativeCloseSyncResponseSchema,
  type NativeCloseSyncRequest,
  type NativeCloseSyncResponse,
} from '../shared/native-close-sync';
import { AutosaveErrorEventSchema, type RecoveryError } from '../shared/recovery-api';
import { appInvoke } from '../shared/ipc/invoke/app';
import { projectInvoke } from '../shared/ipc/invoke/project';
import { assetsInvoke } from '../shared/ipc/invoke/assets';
import { exportInvoke, exportPreparationInvoke } from '../shared/ipc/invoke/export';
import { flaInvoke } from '../shared/ipc/invoke/fla';
import { recoveryInvoke } from '../shared/ipc/invoke/recovery';
import { recentProjectsInvoke } from '../shared/ipc/invoke/recent-projects';
import { projectResourceImportInvoke } from '../shared/ipc/invoke/project-resource-import';
import { autorigInvoke } from '../shared/ipc/invoke/autorig';
import { RehearsalObservationControlSchema } from '../shared/desktop-automation-rehearsal-api';
import type { PandaStageBridge, Unsubscribe } from '../shared/ipc/panda-stage-bridge';
import { invokeContract, sendValidated, subscribeStrict, subscribeValidated } from './invoke';

const importDropped = invokeContract(assetsInvoke.importDropped);
/**
 * The preparation envelope keeps `project` opaque, so the nested `ProjectSchema`
 * check runs once, right after the envelope has been validated, and its parsed
 * value is what travels on the wire.
 */
const prepareExport = invokeContract(exportPreparationInvoke.prepare, (request) => ({
  ...request,
  project: ProjectSchema.parse(request.project),
}));
const cancelMouthPoseAnalysis = invokeContract(assetsInvoke.cancelMouthPoseAnalysis);

const pandaStageApi = {
  desktopAutomation: {
    readRehearsalAudio: async value => AssetPreviewAudioReadResponseSchema.parse(await ipcRenderer.invoke(
      IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_AUDIO, RetainedRehearsalImageRequestSchema.parse(value),
    )),
    readRehearsalImage: async value => AssetCanvasImageReadResponseSchema.parse(await ipcRenderer.invoke(
      IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_IMAGE, RetainedRehearsalImageRequestSchema.parse(value),
    )),
    rehearsal: async value => DesktopAutomationResultSchema.parse(await ipcRenderer.invoke(
      IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL, DesktopRehearsalWorkbenchCommandSchema.parse(value),
    )),
    importAssets: async (request: unknown) => assetsInvoke.importDropped.response.parse(
      await ipcRenderer.invoke(IPC_CHANNELS.DESKTOP_AUTOMATION_IMPORT, DesktopAutomationImportGrantSchema.parse(request)),
    ),
    selectResourceSource: async (request: unknown) => projectResourceImportInvoke.chooseSource.response.parse(
      await ipcRenderer.invoke(IPC_CHANNELS.DESKTOP_AUTOMATION_IMPORT, DesktopAutomationImportGrantSchema.parse(request)),
    ),
    rehearsalObservationControl: async (request: unknown) =>
      DesktopAutomationResultSchema.parse(await ipcRenderer.invoke(
        IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_OBSERVATION_CONTROL, RehearsalObservationControlSchema.parse(request),
      )),
    projectHandoff: async (request: unknown) => DesktopAutomationResultSchema.parse(await ipcRenderer.invoke(
      IPC_CHANNELS.DESKTOP_AUTOMATION_PROJECT_HANDOFF, DesktopProjectHandoffWorkbenchSchema.parse(request))),
    status: async () =>
      DesktopAutomationStatusSchema.parse(
        await ipcRenderer.invoke(IPC_CHANNELS.DESKTOP_AUTOMATION_STATUS),
      ),
    onRequest: (callback: (request: DesktopAutomationRendererRequest) => void): Unsubscribe =>
      subscribeValidated(
        IPC_CHANNELS.DESKTOP_AUTOMATION_REQUEST,
        (rawRequest) => {
          const request = DesktopAutomationRendererRequestSchema.safeParse(rawRequest);
          return request.success ? request.data : null;
        },
        callback,
      ),
    projectChanged: () => ipcRenderer.send(IPC_CHANNELS.DESKTOP_AUTOMATION_CHANGED),
    respond: (value: DesktopAutomationRendererResponse): void => {
      sendValidated(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, DesktopAutomationRendererResponseSchema, value);
    },
  },
  app: {
    ping: () => invokeContract(appInvoke.ping)({}),
  },
  project: {
    chooseDirectory: () => invokeContract(projectInvoke.chooseDirectory)({}),
    openFolder: (projectRoot: string) => invokeContract(projectInvoke.openFolder)({ projectRoot }),
    confirmSwitch: invokeContract(projectInvoke.confirmSwitch),
    create: invokeContract(projectInvoke.create),
    createAt: invokeContract(projectInvoke.createAt),
    seriesPerformance: invokeContract(projectInvoke.seriesPerformance),
    seriesProduction: invokeContract(projectInvoke.seriesProduction),
    open: invokeContract(projectInvoke.open),
    save: invokeContract(projectInvoke.save),
    saveTracked: invokeContract(projectInvoke.save),
    saveTemplate: invokeContract(projectInvoke.saveTemplate),
    saveCopy: invokeContract(projectInvoke.saveCopy),
    inspectTemplate: invokeContract(projectInvoke.inspectTemplate),
  },
  assets: {
    createGenesisActor: invokeContract(assetsInvoke.createGenesisActor),
    genesisHealth: invokeContract(assetsInvoke.genesisHealth),
    genesisRestore: invokeContract(assetsInvoke.genesisRestore),
    assetFolderRelinkPlan: invokeContract(assetsInvoke.assetFolderRelinkPlan),
    assetFolderRelinkApply: invokeContract(assetsInvoke.assetFolderRelinkApply),
    planGenesisVisual: invokeContract(assetsInvoke.planGenesisVisual),
    commitGenesisVisual: invokeContract(assetsInvoke.commitGenesisVisual),
    supplementShelf: invokeContract(assetsInvoke.supplementShelf),
    planGenesisScript: invokeContract(assetsInvoke.planGenesisScript),
    compareGenesisScript: invokeContract(assetsInvoke.compareGenesisScript),
    commitGenesisScript: invokeContract(assetsInvoke.commitGenesisScript),
    choose: invokeContract(assetsInvoke.choose),
    /**
     * The only method that accepts `File` objects: the trusted preload turns
     * them into paths, so a renderer can never submit an arbitrary local path
     * in their place.
     */
    importDropped: async (
      rawRequest: AssetImportProjectRequest,
      files: ReadonlyArray<
        Parameters<typeof webUtils.getPathForFile>[0] & {
          readonly type: string;
        }
      >,
    ) => {
      if (!rawRequest || typeof rawRequest !== 'object' || Array.isArray(rawRequest)) {
        AssetImportProjectRequestSchema.parse(rawRequest);
      }
      // The `importDropped` contract binding validates the complete dropped
      // request (including ProjectSchema) once at this trust boundary.
      return importDropped({
        ...(rawRequest as AssetImportProjectRequest),
        candidates: files.map((file) => ({
          sourcePath: webUtils.getPathForFile(file),
          declaredMimeType:
            file.type.trim() ||
            declaredMimeTypeForAssetPath(file.name) ||
            'application/octet-stream',
        })),
      });
    },
    refreshMetadata: invokeContract(assetsInvoke.refreshMetadata),
    cancelMetadata: (requestId: string) => invokeContract(assetsInvoke.cancelMetadata)({ requestId }),
    delete: invokeContract(assetsInvoke.remove),
    deleteBatch: invokeContract(assetsInvoke.removeBatch),
    displayImage: invokeContract(assetsInvoke.displayImage),
    readThumbnail: invokeContract(assetsInvoke.readThumbnail),
    readCanvasImage: invokeContract(assetsInvoke.readCanvasImage),
    onCanvasImageSourceChanges: (callback: (changes: AssetCanvasImageSourceChanges) => void) =>
      subscribeStrict(IPC_CHANNELS.ASSET_CANVAS_IMAGE_SOURCE_CHANGES,
        raw => AssetCanvasImageSourceChangesSchema.parse(raw), callback),
    readAudio: invokeContract(assetsInvoke.readAudio),
    analyzeMouthPoses: invokeContract(assetsInvoke.analyzeMouthPoses),
    recognizeDialogue: invokeContract(assetsInvoke.recognizeDialogue),
    /** Fire-and-forget: the channel answers with nothing. */
    cancelMouthPoseAnalysis: async (requestId: string) => {
      await cancelMouthPoseAnalysis({ requestId });
    },
    analyzeDialogueSilence: invokeContract(assetsInvoke.analyzeDialogueSilence),
    getAudioInfo: invokeContract(assetsInvoke.getAudioInfo),
  },
  projectResourceImport: {
    library: invokeContract(projectResourceImportInvoke.library),
    onLibraryPublished: (callback: () => void) =>
      subscribeStrict(IPC_CHANNELS.RESOURCE_LIBRARY_PUBLISHED, raw => {
        if (raw !== null) throw new Error('Invalid resource library publication event.');
        return null;
      }, callback),
    chooseSource: invokeContract(projectResourceImportInvoke.chooseSource),
    readVisual: invokeContract(projectResourceImportInvoke.readVisual),
    preview: invokeContract(projectResourceImportInvoke.preview),
    apply: invokeContract(projectResourceImportInvoke.apply),
    readAppearance: invokeContract(projectResourceImportInvoke.readAppearance),
    planAppearance: invokeContract(projectResourceImportInvoke.planAppearance),
    applyAppearance: invokeContract(projectResourceImportInvoke.applyAppearance),
  },
  recentProjects: {
    list: () => invokeContract(recentProjectsInvoke.list)({}),
    open: invokeContract(recentProjectsInvoke.open),
    remove: invokeContract(recentProjectsInvoke.remove),
    relocate: invokeContract(recentProjectsInvoke.relocate),
  },
  autosave: {
    track: invokeContract(recoveryInvoke.autosaveTrack),
    update: invokeContract(recoveryInvoke.autosaveUpdate),
    updateShots: invokeContract(recoveryInvoke.autosaveUpdateShots, undefined, { jitless: true }),
    stop: (projectRoot: string) => invokeContract(recoveryInvoke.autosaveStop)({ projectRoot }),
    onError: (callback: (error: RecoveryError) => void): Unsubscribe =>
      subscribeStrict(IPC_CHANNELS.AUTOSAVE_ERROR, AutosaveErrorEventSchema.parse, callback),
  },
  nativeClose: {
    onSyncRequest: (callback: (request: NativeCloseSyncRequest) => void): Unsubscribe =>
      subscribeStrict(
        IPC_CHANNELS.NATIVE_CLOSE_SYNC_REQUEST,
        NativeCloseSyncRequestSchema.parse,
        callback,
      ),
    respondSync: (response: NativeCloseSyncResponse): void => {
      sendValidated(IPC_CHANNELS.NATIVE_CLOSE_SYNC_RESPONSE, NativeCloseSyncResponseSchema, response);
    },
  },
  recovery: {
    detect: (projectRoot: string) => invokeContract(recoveryInvoke.detect)({ projectRoot }),
    restore: invokeContract(recoveryInvoke.restore),
    ignore: invokeContract(recoveryInvoke.ignore),
    discard: invokeContract(recoveryInvoke.discard),
    historicalNotes: invokeContract(recoveryInvoke.historicalNotes),
    copyProtected: invokeContract(recoveryInvoke.copyProtected),
  },
  export: {
    startFormal: (snapshotId: string, reuseSnapshot = false) =>
      invokeContract(exportInvoke.startFormal)({ snapshotId, reuseSnapshot }),
    cancel: (jobId: string) => invokeContract(exportInvoke.cancelJob)({ jobId }),
    revealOutput: (jobId: string, openFile?: true, openRecovery?: true) =>
      invokeContract(exportInvoke.revealOutput)({ jobId, ...(openFile ? { openFile } : {}), ...(openRecovery ? { openRecovery } : {}) }),
    onUpdate: (callback: (update: ExportJobUpdate) => void): Unsubscribe =>
      subscribeStrict(IPC_CHANNELS.EXPORT_JOB_UPDATE, ExportJobUpdateSchema.parse, callback),
  },
  exportPreparation: {
    resources: invokeContract(exportPreparationInvoke.resources),
    queue: invokeContract(exportPreparationInvoke.queue),
    seriesDelivery: invokeContract(exportPreparationInvoke.seriesDelivery),
    probe: invokeContract(exportPreparationInvoke.probe),
    selectOutput: invokeContract(exportPreparationInvoke.selectOutput),
    prepare: async (rawRequest: Parameters<typeof prepareExport>[0]) => {
      const result = await prepareExport(rawRequest);
      if (result.status === 'PREPARATION_READY') {
        return {
          ...result,
          candidate: {
            ...result.candidate,
            project: ProjectSchema.parse(result.candidate.project),
          },
        };
      }
      return result;
    },
    cancel: (attemptId: string) => invokeContract(exportPreparationInvoke.cancel)({ attemptId }),
    getSnapshotRetryStatus: (snapshotId: string) =>
      invokeContract(exportPreparationInvoke.getSnapshotRetryStatus)({ snapshotId }),
    discard: invokeContract(exportPreparationInvoke.discard),
  },
  fla: {
    chooseAndInspect: (requestId = crypto.randomUUID()) =>
      invokeContract(flaInvoke.inspectChoose)({ requestId }),
    onInspectionStarted: (callback: (event: FlaInspectionStarted) => void): Unsubscribe =>
      subscribeStrict(
        IPC_CHANNELS.FLA_INSPECTION_STARTED,
        FlaInspectionStartedSchema.parse,
        callback,
      ),
    cancel: (sessionId: string) =>
      invokeContract(flaInvoke.cancel)({ requestId: sessionId, sessionId }),
    previewSound: invokeContract(flaInvoke.previewSound),
    cancelSoundPreview: invokeContract(flaInvoke.cancelSoundPreview),
    importSound: invokeContract(flaInvoke.importSound),
    importSceneSoundTimeline: invokeContract(flaInvoke.importSceneSoundTimeline),
    previewVideo: invokeContract(flaInvoke.previewVideo),
    cancelVideoPreview: invokeContract(flaInvoke.cancelVideoPreview),
    importVideo: invokeContract(flaInvoke.importVideo),
    previewRaster: (sessionId: string, mediaId: string) =>
      invokeContract(flaInvoke.previewRaster)({ sessionId, mediaId }),
    commitSelected: invokeContract(flaInvoke.commitSelected),
    staticSnapshotCatalog: invokeContract(flaInvoke.staticSnapshotCatalog),
    staticSnapshotPreview: invokeContract(flaInvoke.staticSnapshotPreview),
    staticSnapshotCommit: invokeContract(flaInvoke.staticSnapshotCommit),
    staticSnapshotCancel: invokeContract(flaInvoke.staticSnapshotCancel),
    partPreview: invokeContract(flaInvoke.partPreview),
    partPreviewCancel: invokeContract(flaInvoke.partPreviewCancel),
    partRefetch: invokeContract(flaInvoke.partRefetch),
    partInvalidate: invokeContract(flaInvoke.partInvalidate),
    createCharacterFromParts: invokeContract(flaInvoke.createCharacterFromParts),
    getCharacterCreateStatus: invokeContract(flaInvoke.getCharacterCreateStatus),
    // V2-R2 Frame Sequence (Issue #294). Bounded contiguous frame range
    // preview, per-session cancel, and N-frame ImageAsset commit. The
    // renderer only sends serialized R2 contract objects; the per-frame
    // PNG bytes stay on the Main side of the process boundary (R2-E
    // invariant — no Renderer PNG accumulation).
    frameSequenceRender: invokeContract(flaInvoke.frameSequenceRender),
    frameSequenceCancel: invokeContract(flaInvoke.frameSequenceCancel),
    frameSequenceCommit: invokeContract(flaInvoke.frameSequenceCommit),
    commitGraphicInstance: invokeContract(flaInvoke.commitGraphicInstance),
    // R2-B (Corrective B): narrow typed progress subscription. The
    // Renderer receives only the Panda-owned R2 progress contract; the
    // raw ipcRenderer.on primitive is never exposed to the Renderer.
    frameSequenceProgressSubscribe: (
      callback: (progress: FlaFrameSequenceProgress) => void,
    ): Unsubscribe =>
      subscribeStrict(
        IPC_CHANNELS.FLA_FRAME_SEQUENCE_PROGRESS,
        FlaFrameSequenceProgressSchema.parse,
        callback,
      ),
  },
  autorig: {
    runtimeStatus: () => invokeContract(autorigInvoke.runtimeStatus)({}),
    importLayeredPsd: invokeContract(autorigInvoke.importLayeredPsd),
    prepareImage: invokeContract(autorigInvoke.prepareImage),
    startImageJob: invokeContract(autorigInvoke.startImageJob),
    retryJob: invokeContract(autorigInvoke.retryJob),
    editDraft: invokeContract(autorigInvoke.editDraft),
    inspectDraft: invokeContract(autorigInvoke.inspectDraft),
    applyImage: invokeContract(autorigInvoke.applyImage),
    materializeSplit: invokeContract(autorigInvoke.materializeSplit),
    replaceSplitPart: invokeContract(autorigInvoke.replaceSplitPart),
    generateBitmapSkin: invokeContract(autorigInvoke.generateBitmapSkin),
    cancelJob: invokeContract(autorigInvoke.cancelJob),
  },
} satisfies PandaStageBridge;

ipcRenderer.on(IPC_CHANNELS.ARSENAL_ANIMATED_IMAGE, (event, payload: unknown) => {
  const [port] = event.ports;
  if (port) void serveAnimatedImage(port, payload);
});

contextBridge.exposeInMainWorld('pandaStage', Object.freeze(pandaStageApi));
