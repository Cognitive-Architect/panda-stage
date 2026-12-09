import { type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
import {
  FlaCancelRequestSchema,
  FlaCancelResponseSchema,
  FlaInspectRequestSchema,
  FlaInspectionResponseSchema,
  FlaInspectionStartedSchema,
  FlaRasterPreviewRequestSchema,
  FlaRasterPreviewResponseSchema,
} from '../../shared/fla-import-api';
import {
  FlaAssetCommitResponseSchema,
  type FlaAssetCommitResponse,
} from '../../shared/fla-asset-commit-api';
import { IPC_CHANNELS } from '../../shared/ipc/channels';
import { FlaImportService } from '../services/FlaImportService';
import type { FlaSoundService } from '../services/FlaSoundService';
import type { FlaEmbeddedVideoService } from '../services/FlaEmbeddedVideoService';
import { AssetImportResponseSchema } from '../../shared/asset-import-api';
import {
  FlaSoundCancelRequestSchema,
  FlaSoundImportRequestSchema,
  FlaSoundPreviewRequestSchema,
  FlaSoundPreviewResponseSchema,
  FlaSoundTimelineImportRequestSchema,
  FlaSoundTimelineImportResponseSchema,
} from '../../shared/fla-sound-api';
import { FlaVideoImportResponseSchema } from '../../shared/fla-video-api';
import { assetImportFailure } from './register-asset-import-ipc-handlers';
import {
  FlaAssetCommitService,
  FlaAssetCommitServiceError,
} from '../services/FlaAssetCommitService';
import { fixedSenderGuard } from './trusted-sender';
import { createIpcRegistrar } from './registration';

const requireTrustedSender = fixedSenderGuard('Untrusted FLA IPC sender');

export interface FlaImportIpcDependencies {
  getMainWindow: () => BrowserWindow | null;
  flaImportService: FlaImportService;
  flaAssetCommitService: FlaAssetCommitService;
  flaSoundService?: FlaSoundService;
  flaEmbeddedVideoService?: Pick<FlaEmbeddedVideoService, 'importFromFlaSessionRequest'>;
  selectFlaSource: (window: BrowserWindow) => Promise<string | null>;
  onInspectionStarting?: () => void;
}

function commitFailure(
  error: unknown,
  projectRoot: string,
): FlaAssetCommitResponse {
  const normalized =
    error instanceof FlaAssetCommitServiceError
      ? error
      : new FlaAssetCommitServiceError(
          'ASSET_COMMIT_FAILED',
          projectRoot,
          'The selected FLA Assets could not be committed.',
          { cause: error },
        );
  return FlaAssetCommitResponseSchema.parse({
    ok: false,
    error: {
      code: normalized.code,
      message: normalized.message,
      projectRoot: normalized.projectRoot,
      ...(normalized.currentProject
        ? { currentProject: normalized.currentProject }
        : {}),
      ...(normalized.currentRevision !== undefined
        ? { currentRevision: normalized.currentRevision }
        : {}),
      ...(normalized.residualPaths.length > 0
        ? { residualPaths: normalized.residualPaths }
        : {}),
    },
  });
}

function requestProjectRoot(rawRequest: unknown): string {
  if (
    typeof rawRequest === 'object' &&
    rawRequest !== null &&
    'projectRoot' in rawRequest &&
    typeof rawRequest.projectRoot === 'string' &&
    rawRequest.projectRoot.trim()
  ) {
    return rawRequest.projectRoot;
  }
  return '(unknown project)';
}

export function registerFlaImportIpcHandlers(
  dependencies: FlaImportIpcDependencies,
): () => void {
  const ipc = createIpcRegistrar();

  const inspect = async (event: IpcMainInvokeEvent, rawRequest: unknown) => {
    requireTrustedSender(event, dependencies.getMainWindow());
    const request = FlaInspectRequestSchema.parse(rawRequest);
    const window = dependencies.getMainWindow();
    if (!window) {
      return FlaInspectionResponseSchema.parse({
        ok: false,
        error: { code: 'PARSER_CRASH', message: 'Panda Stage main window is unavailable' },
      });
    }
    const sourcePath = await dependencies.selectFlaSource(window);
    if (!sourcePath) {
      return FlaInspectionResponseSchema.parse({
        ok: false,
        error: { code: 'USER_CANCELLED', message: 'FLA inspection was cancelled' },
      });
    }
    dependencies.onInspectionStarting?.();
    // Start the Main-owned inspection first, then tell the Renderer that the
    // chooser boundary has been crossed. The signal stays narrow and
    // source-free: it only authorizes the existing Stage A presentation to
    // mount after the user has selected a real source.
    const inspection = dependencies.flaImportService.inspectSource(
      sourcePath,
      request.requestId,
    );
    event.sender.send(
      IPC_CHANNELS.FLA_INSPECTION_STARTED,
      FlaInspectionStartedSchema.parse({ requestId: request.requestId }),
    );
    return FlaInspectionResponseSchema.parse(
      await inspection,
    );
  };
  const cancel = async (event: IpcMainInvokeEvent, rawRequest: unknown) => {
    requireTrustedSender(event, dependencies.getMainWindow());
    const request = FlaCancelRequestSchema.parse(rawRequest);
    return FlaCancelResponseSchema.parse(dependencies.flaImportService.cancel(request));
  };

  const onReady = (event: IpcMainEvent) => {
    try {
      dependencies.flaImportService.markWorkerReady(event.sender.id);
    } catch (error) {
      console.error('FLA parser ready message rejected.', error);
    }
  };
  const onProgress = (event: IpcMainEvent, payload: unknown) => {
    try {
      dependencies.flaImportService.markWorkerProgress(event.sender.id, payload);
    } catch (error) {
      console.error('FLA parser progress message rejected.', error);
    }
  };
  const onResult = (event: IpcMainEvent, payload: unknown) => {
    try {
      dependencies.flaImportService.markWorkerResult(event.sender.id, payload);
    } catch (error) {
      console.error('FLA parser result message rejected.', error);
    }
  };
  const onError = (event: IpcMainEvent, payload: unknown) => {
    try {
      dependencies.flaImportService.markWorkerError(event.sender.id, payload);
    } catch (error) {
      console.error('FLA parser error message rejected.', error);
    }
  };

  ipc.handle(IPC_CHANNELS.FLA_INSPECT_CHOOSE, inspect);
  ipc.handle(IPC_CHANNELS.FLA_CANCEL, cancel);
  ipc.handle(IPC_CHANNELS.FLA_PREVIEW_RASTER, async (event, rawRequest: unknown) => {
    requireTrustedSender(event, dependencies.getMainWindow());
    const { sessionId, mediaId } = FlaRasterPreviewRequestSchema.parse(rawRequest);
    return FlaRasterPreviewResponseSchema.parse(await dependencies.flaImportService.previewRaster(sessionId, mediaId));
  });
  ipc.handle(
    IPC_CHANNELS.FLA_COMMIT_SELECTED,
    async (event, rawRequest: unknown) => {
      requireTrustedSender(event, dependencies.getMainWindow());
      const projectRoot = requestProjectRoot(rawRequest);
      try {
        const operation = await dependencies.flaAssetCommitService.commit(
          rawRequest,
        );
        return FlaAssetCommitResponseSchema.parse({
          ok: true,
          status: 'completed',
          ...operation,
        } satisfies FlaAssetCommitResponse);
      } catch (error) {
        return commitFailure(error, projectRoot);
      }
    },
  );
  const sound = dependencies.flaSoundService;
  if (sound) {
    ipc.handle(IPC_CHANNELS.FLA_SOUND_PREVIEW, async (event, rawRequest: unknown) => {
      requireTrustedSender(event, dependencies.getMainWindow());
      const request = FlaSoundPreviewRequestSchema.parse(rawRequest);
      return FlaSoundPreviewResponseSchema.parse(await sound.preview(request));
    });
    ipc.handle(IPC_CHANNELS.FLA_SOUND_CANCEL, (event, rawRequest: unknown) => {
      requireTrustedSender(event, dependencies.getMainWindow());
      const { sessionId, requestId } = FlaSoundCancelRequestSchema.parse(rawRequest);
      return FlaCancelResponseSchema.parse({ accepted: sound.cancelPreview(sessionId, requestId) });
    });
    ipc.handle(IPC_CHANNELS.FLA_SOUND_IMPORT, async (event, rawRequest: unknown) => {
      requireTrustedSender(event, dependencies.getMainWindow());
      const request = FlaSoundImportRequestSchema.parse(rawRequest);
      try {
        return AssetImportResponseSchema.parse(await sound.import(request));
      } catch (error) {
        return assetImportFailure(error, request.projectRoot);
      }
    });
    ipc.handle(IPC_CHANNELS.FLA_SOUND_IMPORT_TIMELINE, async (event, rawRequest: unknown) => {
      requireTrustedSender(event, dependencies.getMainWindow());
      const request = FlaSoundTimelineImportRequestSchema.parse(rawRequest);
      try {
        return FlaSoundTimelineImportResponseSchema.parse(await sound.importSceneTimeline(request));
      } catch (error) {
        return FlaSoundTimelineImportResponseSchema.parse(assetImportFailure(error, request.projectRoot));
      }
    });
  }
  const embeddedVideo = dependencies.flaEmbeddedVideoService;
  if (embeddedVideo) {
    ipc.handle(IPC_CHANNELS.FLA_VIDEO_IMPORT, async (event, rawRequest: unknown) => {
      requireTrustedSender(event, dependencies.getMainWindow());
      return FlaVideoImportResponseSchema.parse(
        await embeddedVideo.importFromFlaSessionRequest(rawRequest),
      );
    });
  }
  ipc.on(IPC_CHANNELS.FLA_WORKER_READY, onReady);
  ipc.on(IPC_CHANNELS.FLA_WORKER_PROGRESS, onProgress);
  ipc.on(IPC_CHANNELS.FLA_WORKER_RESULT, onResult);
  ipc.on(IPC_CHANNELS.FLA_WORKER_ERROR, onError);

  return () => {
    ipc.dispose();
  };
}
