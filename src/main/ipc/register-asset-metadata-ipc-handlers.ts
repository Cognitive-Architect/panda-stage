import {
  type BrowserWindow,
} from 'electron';
import {
  AssetMetadataResponseSchema,
  type AssetMetadataResponse,
} from '../../shared/asset-metadata-api';
import { assetsInvoke } from '../../shared/ipc/invoke/assets';
import {
  AssetMetadataService,
  AssetMetadataServiceError,
} from '../services/AssetMetadataService';
import { assertUntrustedSenderOnly } from './trusted-sender';
import { createIpcRegistrar } from './registration';

export interface AssetMetadataIpcHandlerDependencies {
  getMainWindow: () => BrowserWindow | null;
  assetMetadataService: AssetMetadataService;
}

function failure(
  error: unknown,
  projectRoot: string,
  assetId: string,
): AssetMetadataResponse {
  const normalized =
    error instanceof AssetMetadataServiceError
      ? error
      : new AssetMetadataServiceError(
          'ASSET_METADATA_OPERATION_FAILED',
          projectRoot,
          assetId,
          `无法处理素材元数据：${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
  return AssetMetadataResponseSchema.parse({
    ok: false,
    error: {
      code: normalized.code,
      message: normalized.message,
      projectRoot: normalized.projectRoot,
      assetId: normalized.assetId,
      ...(normalized.relativePath
        ? { relativePath: normalized.relativePath }
        : {}),
      ...(normalized.currentProject
        ? { currentProject: normalized.currentProject }
        : {}),
      ...(normalized.currentRevision !== undefined
        ? { currentRevision: normalized.currentRevision }
        : {}),
    },
  });
}

export function registerAssetMetadataIpcHandlers(
  dependencies: AssetMetadataIpcHandlerDependencies,
): () => void {
  const ipc = createIpcRegistrar();

  const activeRequests = new Map<string, AbortController>();
  ipc.handle(
    assetsInvoke.refreshMetadata,
    async (event, rawRequest: unknown) => {
      assertUntrustedSenderOnly(
        event,
        dependencies.getMainWindow(),
        assetsInvoke.refreshMetadata.channel,
      );
      let request;
      try {
        request = assetsInvoke.refreshMetadata.request.parse(rawRequest);
      } catch (error) {
        return failure(
          new AssetMetadataServiceError(
            'ASSET_METADATA_INVALID_REQUEST',
            '.',
            '(invalid)',
            '素材元数据请求格式无效。',
            { cause: error },
          ),
          '.',
          '(invalid)',
        );
      }
      const controller = new AbortController();
      activeRequests.set(request.requestId, controller);
      try {
        const operation =
          await dependencies.assetMetadataService.refresh(
            request,
            { signal: controller.signal },
          );
        return assetsInvoke.refreshMetadata.response.parse({
          ok: true,
          ...operation,
        });
      } catch (error) {
        return failure(error, request.projectRoot, request.assetId);
      } finally {
        if (activeRequests.get(request.requestId) === controller) {
          activeRequests.delete(request.requestId);
        }
      }
    },
  );
  ipc.handle(
    assetsInvoke.cancelMetadata,
    (event, rawRequest: unknown) => {
      assertUntrustedSenderOnly(
        event,
        dependencies.getMainWindow(),
        assetsInvoke.refreshMetadata.channel,
      );
      const request = assetsInvoke.cancelMetadata.request.parse(rawRequest);
      const controller = activeRequests.get(request.requestId);
      controller?.abort();
      return assetsInvoke.cancelMetadata.response.parse({
        requestId: request.requestId,
        accepted: Boolean(controller),
      });
    },
  );

  return () => {
    for (const controller of activeRequests.values()) controller.abort();
    activeRequests.clear();
    ipc.dispose();
  };
}
