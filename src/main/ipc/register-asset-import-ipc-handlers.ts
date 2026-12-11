import {
  type BrowserWindow,
} from 'electron';
import {
  AssetImportDroppedRequestSchema,
  AssetImportResponseSchema,
  type AssetImportCandidate,
  type AssetImportResponse,
} from '../../shared/asset-import-api';
import { assetsInvoke } from '../../shared/ipc/invoke/assets';
import type { GenesisActorRequest, GenesisActorResponse } from '../../shared/genesis-actor-api';
import {
  AssetImportService,
  AssetImportServiceError,
} from '../services/AssetImportService';
import { assertChannelTrustedSender } from './trusted-sender';
import { createIpcRegistrar } from './registration';

export interface AssetImportIpcHandlerDependencies {
  getMainWindow: () => BrowserWindow | null;
  assetImportService: AssetImportService;
  createGenesisActor?: (request: GenesisActorRequest) => Promise<GenesisActorResponse>;
  selectAssetCandidates: (
    window: BrowserWindow,
  ) => Promise<AssetImportCandidate[] | null>;
}

export function assetImportFailure(
  error: unknown,
  projectRoot: string,
): AssetImportResponse {
  const normalized =
    error instanceof AssetImportServiceError
      ? error
      : new AssetImportServiceError(
          'ASSET_IMPORT_OPERATION_FAILED',
          projectRoot,
          `Asset import failed at ${projectRoot}: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
  return AssetImportResponseSchema.parse({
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

async function executeImport(
  dependencies: AssetImportIpcHandlerDependencies,
  request: ReturnType<typeof AssetImportDroppedRequestSchema.parse>,
): Promise<AssetImportResponse> {
  try {
    const operation =
      await dependencies.assetImportService.importCandidates(request);
    // `choose` and `dropped` answer with the same response schema; this helper
    // is shared by both handlers, so it names no single channel contract.
    return assetsInvoke.importDropped.response.parse({
      ok: true,
      status: 'completed',
      ...operation,
    } satisfies AssetImportResponse);
  } catch (error) {
    return assetImportFailure(error, request.projectRoot);
  }
}

export function registerAssetImportIpcHandlers(
  dependencies: AssetImportIpcHandlerDependencies,
): () => void {
  const ipc = createIpcRegistrar();
  const createGenesisActor = dependencies.createGenesisActor;
  if (createGenesisActor) {
    const contract = assetsInvoke.createGenesisActor;
    ipc.handle(contract, async (event, raw: unknown) => {
      assertChannelTrustedSender(event, dependencies.getMainWindow(), contract.channel);
      const parsed = contract.request.safeParse(raw);
      if (!parsed.success) return { ok: false, message: '替身创建请求无效。' };
      try {
        return contract.response.parse(await createGenesisActor(parsed.data));
      } catch (error) {
        const cause = error instanceof Error ? error.cause : undefined;
        const message = cause instanceof Error ? cause.message : error instanceof Error ? error.message : '无法创建替身。';
        return contract.response.parse({ ok: false, message });
      }
    });
  }

  ipc.handle(
    assetsInvoke.choose,
    async (event, rawRequest: unknown) => {
      const window = assertChannelTrustedSender(
        event,
        dependencies.getMainWindow(),
        assetsInvoke.choose.channel,
      );
      const projectRequest =
        assetsInvoke.choose.request.parse(rawRequest);
      const candidates = await dependencies.selectAssetCandidates(window);
      if (!candidates || candidates.length === 0) {
        return assetsInvoke.choose.response.parse({
          ok: true,
          status: 'cancelled',
        } satisfies AssetImportResponse);
      }
      return executeImport(
        dependencies,
        AssetImportDroppedRequestSchema.parse({
          ...projectRequest,
          candidates,
        }),
      );
    },
  );

  ipc.handle(
    assetsInvoke.importDropped,
    async (event, rawRequest: unknown) => {
      assertChannelTrustedSender(
        event,
        dependencies.getMainWindow(),
        assetsInvoke.importDropped.channel,
      );
      return executeImport(
        dependencies,
        assetsInvoke.importDropped.request.parse(rawRequest),
      );
    },
  );

  return () => {
    ipc.dispose();
  };
}
