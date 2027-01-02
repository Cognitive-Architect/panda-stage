import {
  type BrowserWindow,
} from 'electron';
import {
  AssetDeleteResponseSchema,
  BatchAssetDeleteResponseSchema,
  type AssetDeleteResponse,
  type BatchAssetDeleteResponse,
} from '../../shared/asset-delete-api';
import {
  AssetCanvasImageReadResponseSchema,
  type AssetCanvasImageReadResponse,
  type AssetCanvasImageReadRequest,
} from '../../shared/asset-canvas-image-api';
import {
  AssetPreviewAudioInfoResponseSchema,
  AssetPreviewAudioReadResponseSchema,
  type AssetPreviewAudioInfoResponse,
  type AssetPreviewAudioReadResponse,
} from '../../shared/asset-preview-audio-api';
import { assetsInvoke } from '../../shared/ipc/invoke/assets';
import {
  AssetDeleteService,
  AssetDeleteServiceError,
} from '../services/AssetDeleteService';
import { AssetThumbnailService } from '../services/AssetThumbnailService';
import { AssetCanvasImageService } from '../services/AssetCanvasImageService';
import { AssetPreviewAudioService } from '../services/AssetPreviewAudioService';
import { assertUntrustedSenderOnly } from './trusted-sender';
import { createIpcRegistrar } from './registration';

export interface AssetLibraryIpcHandlerDependencies {
  getMainWindow: () => BrowserWindow | null;
  assetDeleteService: AssetDeleteService;
  displayImage?: import('../services/AssetDisplayProtocol').AssetDisplayProtocol;
  assetThumbnailService: AssetThumbnailService;
  assetCanvasImageService: AssetCanvasImageService;
  assetPreviewAudioService: AssetPreviewAudioService;
  readCandidateImage?: (request: AssetCanvasImageReadRequest) => AssetCanvasImageReadResponse | undefined;
}

function deleteFailure(
  error: unknown,
  projectRoot: string,
  assetId: string,
): AssetDeleteResponse {
  const normalized =
    error instanceof AssetDeleteServiceError
      ? error
      : new AssetDeleteServiceError(
          'ASSET_DELETE_FAILED',
          projectRoot,
          assetId,
          `素材删除失败：${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
  return AssetDeleteResponseSchema.parse({
    ok: false,
    error: {
      code: normalized.code,
      message: normalized.message.slice(0, 1_000),
      projectRoot: normalized.projectRoot,
      assetId: normalized.assetId,
      ...(normalized.references.length > 0
        ? { references: normalized.references }
        : {}),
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

function deleteBatchFailure(
  error: unknown,
  projectRoot: string,
  assetId: string,
): BatchAssetDeleteResponse {
  const normalized =
    error instanceof AssetDeleteServiceError
      ? error
      : new AssetDeleteServiceError(
          'ASSET_DELETE_FAILED',
          projectRoot,
          assetId,
          `批量素材删除失败：${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
  return BatchAssetDeleteResponseSchema.parse({
    ok: false,
    error: {
      code: normalized.code,
      message: normalized.message.slice(0, 1_000),
      projectRoot: normalized.projectRoot,
      assetId: normalized.assetId,
      ...(normalized.references.length > 0
        ? { references: normalized.references }
        : {}),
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

function canvasImageFailure(
  error: unknown,
  assetId: string,
): AssetCanvasImageReadResponse {
  const rawMessage =
    error instanceof Error ? error.message : 'Canvas image service failed.';
  const message =
    Array.from(rawMessage, (character) => {
      const code = character.charCodeAt(0);
      return code <= 0x1f || code === 0x7f ? ' ' : character;
    })
      .join('')
      .replace(/\s+/gu, ' ')
      .trim()
      .slice(0, 1_000) || 'Canvas image service failed.';
  return AssetCanvasImageReadResponseSchema.parse({
    ok: false,
    error: {
      code: 'ASSET_CANVAS_IMAGE_READ_FAILED',
      message,
      assetId: assetId.slice(0, 200),
    },
  });
}

function previewAudioFailure(
  assetId: string,
): AssetPreviewAudioReadResponse {
  return AssetPreviewAudioReadResponseSchema.parse({
    ok: false,
    error: {
      code: 'ASSET_PREVIEW_AUDIO_READ_FAILED',
      message: 'Audio preview service failed.',
      assetId: assetId.slice(0, 200),
    },
  });
}

function previewAudioInfoFailure(assetId: string): AssetPreviewAudioInfoResponse {
  return AssetPreviewAudioInfoResponseSchema.parse({
    ok: false,
    error: {
      code: 'ASSET_PREVIEW_AUDIO_READ_FAILED',
      message: 'Audio preview source information is unavailable.',
      assetId: assetId.slice(0, 200),
    },
  });
}

export function registerAssetLibraryIpcHandlers(
  dependencies: AssetLibraryIpcHandlerDependencies,
): () => void {
  const ipc = createIpcRegistrar();

  ipc.handle(
    assetsInvoke.remove,
    async (event, rawRequest: unknown) => {
      assertUntrustedSenderOnly(
        event,
        dependencies.getMainWindow(),
        assetsInvoke.remove.channel,
      );
      let request;
      try {
        request = assetsInvoke.remove.request.parse(rawRequest);
      } catch (error) {
        return deleteFailure(
          new AssetDeleteServiceError(
            'ASSET_DELETE_INVALID_REQUEST',
            '.',
            '(invalid)',
            '素材删除请求格式无效。',
            { cause: error },
          ),
          '.',
          '(invalid)',
        );
      }
      try {
        const operation =
          await dependencies.assetDeleteService.deleteAsset(request);
        return assetsInvoke.remove.response.parse({
          ok: true,
          ...operation,
        });
      } catch (error) {
        return deleteFailure(
          error,
          request.projectRoot,
          request.assetId,
        );
      }
    },
  );

  ipc.handle(
    assetsInvoke.removeBatch,
    async (event, rawRequest: unknown) => {
      assertUntrustedSenderOnly(
        event,
        dependencies.getMainWindow(),
        assetsInvoke.removeBatch.channel,
      );
      let request;
      try {
        request = assetsInvoke.removeBatch.request.parse(rawRequest);
      } catch (error) {
        return deleteBatchFailure(
          new AssetDeleteServiceError(
            'ASSET_DELETE_INVALID_REQUEST',
            '.',
            '(invalid)',
            '批量素材删除请求格式无效。',
            { cause: error },
          ),
          '.',
          '(invalid)',
        );
      }
      try {
        const operation =
          await dependencies.assetDeleteService.deleteAssetsBatch(request);
        return assetsInvoke.removeBatch.response.parse({
          ok: true,
          ...operation,
        });
      } catch (error) {
        return deleteBatchFailure(
          error,
          request.projectRoot,
          request.assetIds[0] ?? 'batch',
        );
      }
    },
  );

  ipc.handle(assetsInvoke.displayImage, (event, rawRequest: unknown) => {
    const window = assertUntrustedSenderOnly(event, dependencies.getMainWindow(), assetsInvoke.displayImage.channel);
    if (event.senderFrame !== window.webContents.mainFrame) throw Error('Invalid asset frame.');
    const request = assetsInvoke.displayImage.request.parse(rawRequest);
    return assetsInvoke.displayImage.response.parse(dependencies.displayImage?.issue(request) ?? { status: 'unsupported' });
  });

  ipc.handle(
    assetsInvoke.readThumbnail,
    async (event, rawRequest: unknown) => {
      assertUntrustedSenderOnly(
        event,
        dependencies.getMainWindow(),
        assetsInvoke.readThumbnail.channel,
      );
      let request;
      try {
        request = assetsInvoke.readThumbnail.request.parse(rawRequest);
      } catch {
        return assetsInvoke.readThumbnail.response.parse({
          ok: false,
          error: {
            code: 'ASSET_THUMBNAIL_INVALID_REQUEST',
            message: '缩略图请求格式无效。',
            assetId: '(invalid)',
          },
        });
      }
      return assetsInvoke.readThumbnail.response.parse(
        await dependencies.assetThumbnailService.read(request),
      );
    },
  );

  ipc.handle(
    assetsInvoke.readCanvasImage,
    async (event, rawRequest: unknown) => {
      assertUntrustedSenderOnly(
        event,
        dependencies.getMainWindow(),
        assetsInvoke.readCanvasImage.channel,
      );
      let request;
      try {
        request = assetsInvoke.readCanvasImage.request.parse(rawRequest);
      } catch {
        return assetsInvoke.readCanvasImage.response.parse({
          ok: false,
          error: {
            code: 'ASSET_CANVAS_IMAGE_INVALID_REQUEST',
            message: 'Canvas image request is invalid.',
            assetId: '(invalid)',
          },
        });
      }
      try {
        const response = dependencies.readCandidateImage?.(request)
          ?? await dependencies.assetCanvasImageService.read(request);
        return assetsInvoke.readCanvasImage.response.parse(response);
      } catch (error) {
        return canvasImageFailure(error, request.assetId);
      }
    },
  );

  ipc.handle(
    assetsInvoke.readAudio,
    async (event, rawRequest: unknown) => {
      assertUntrustedSenderOnly(
        event,
        dependencies.getMainWindow(),
        assetsInvoke.readAudio.channel,
      );
      let request;
      try {
        request = assetsInvoke.readAudio.request.parse(rawRequest);
      } catch {
        return assetsInvoke.readAudio.response.parse({
          ok: false,
          error: {
            code: 'ASSET_PREVIEW_AUDIO_INVALID_REQUEST',
            message: 'Audio preview request is invalid.',
            assetId: '(invalid)',
          },
        });
      }
      try {
        const response = await dependencies.assetPreviewAudioService.read(
          request,
        );
        return assetsInvoke.readAudio.response.parse(response);
      } catch {
        return previewAudioFailure(request.assetId);
      }
    },
  );

  ipc.handle(assetsInvoke.prepareRetakeAudio, async (event, rawRequest: unknown) => {
    const contract = assetsInvoke.prepareRetakeAudio;
    assertUntrustedSenderOnly(event, dependencies.getMainWindow(), contract.channel);
    return contract.response.parse(await dependencies.assetPreviewAudioService.prepareRetakeAudio(contract.request.parse(rawRequest)));
  });

  ipc.handle(
    assetsInvoke.getAudioInfo,
    async (event, rawRequest: unknown) => {
      assertUntrustedSenderOnly(
        event,
        dependencies.getMainWindow(),
        assetsInvoke.getAudioInfo.channel,
      );
      let request;
      try {
        request = assetsInvoke.getAudioInfo.request.parse(rawRequest);
      } catch {
        return assetsInvoke.getAudioInfo.response.parse({
          ok: false,
          error: {
            code: 'ASSET_PREVIEW_AUDIO_INVALID_REQUEST',
            message: 'Audio preview request is invalid.',
            assetId: '(invalid)',
          },
        });
      }
      try {
        const response = await dependencies.assetPreviewAudioService.getInfo(request);
        return assetsInvoke.getAudioInfo.response.parse(response);
      } catch {
        return previewAudioInfoFailure(request.assetId);
      }
    },
  );

  ipc.handle(assetsInvoke.analyzeDialogueSilence, async (event, rawRequest: unknown) => {
    assertUntrustedSenderOnly(event, dependencies.getMainWindow(), assetsInvoke.analyzeDialogueSilence.channel);
    try {
      const request = assetsInvoke.analyzeDialogueSilence.request.parse(rawRequest);
      const result = await dependencies.assetPreviewAudioService.analyzeDialogueSilence(request);
      return assetsInvoke.analyzeDialogueSilence.response.parse(result);
    } catch {
      return null;
    }
  });

  ipc.handle(assetsInvoke.recognizeDialogue, async (event, payload: unknown) => {
    assertUntrustedSenderOnly(event, dependencies.getMainWindow(), assetsInvoke.recognizeDialogue.channel);
    const request = assetsInvoke.recognizeDialogue.request.parse(payload);
    return assetsInvoke.recognizeDialogue.response.parse(await dependencies.assetPreviewAudioService.recognizeDialogue(request));
  });

  ipc.handle(assetsInvoke.analyzeMouthPoses, async (event, payload: unknown) => {
    assertUntrustedSenderOnly(event, dependencies.getMainWindow(), assetsInvoke.analyzeMouthPoses.channel);
    const request = assetsInvoke.analyzeMouthPoses.request.parse(payload);
    return assetsInvoke.analyzeMouthPoses.response.parse(await dependencies.assetPreviewAudioService.analyzeMouthPoses(request));
  });
  ipc.handle(assetsInvoke.cancelMouthPoseAnalysis, (event, payload: unknown) => {
    assertUntrustedSenderOnly(event, dependencies.getMainWindow(), assetsInvoke.cancelMouthPoseAnalysis.channel);
    dependencies.assetPreviewAudioService.cancelMouthPoseAnalysis(assetsInvoke.cancelMouthPoseAnalysis.request.parse(payload).requestId);
  });

  return () => {
    ipc.dispose();
  };
}
