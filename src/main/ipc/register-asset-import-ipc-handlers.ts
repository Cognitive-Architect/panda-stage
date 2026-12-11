import type { GenesisCompletionService } from '../services/GenesisCompletionService';
import type { GenesisVisualService } from '../services/GenesisVisualService';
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
import type { GenesisScriptService } from '../services/GenesisScriptService';
import { assertChannelTrustedSender } from './trusted-sender';
import { createIpcRegistrar } from './registration';

export interface AssetImportIpcHandlerDependencies {
  getMainWindow: () => BrowserWindow | null;
  assetImportService: AssetImportService;
  createGenesisActor?: (request: GenesisActorRequest) => Promise<GenesisActorResponse>;
  genesisCompletion?: Pick<GenesisCompletionService, 'health' | 'restore'>;
  genesisVisual?: Pick<GenesisVisualService, 'plan' | 'commit'>;
  genesisScript?: Pick<GenesisScriptService, 'plan' | 'commit'>;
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
      } catch {
        // If a handler/response failed, do not infer that its write did not run.
        return contract.response.parse({ ok: false, uncertain: true, message: '无法确认替身是否保存，请查询结果。' });
      }
    });
  }

  const completion = dependencies.genesisCompletion;
  if (completion) {
    const health = assetsInvoke.genesisHealth;
    ipc.handle(health, async (event, raw: unknown) => {
      assertChannelTrustedSender(event, dependencies.getMainWindow(), health.channel);
      const request = health.request.safeParse(raw);
      return health.response.parse(request.success ? await completion.health(request.data) : { ok: false, message: '文件检查请求无效。' });
    });
    const restore = assetsInvoke.genesisRestore;
    ipc.handle(restore, async (event, raw: unknown) => {
      const window = assertChannelTrustedSender(event, dependencies.getMainWindow(), restore.channel);
      const request = restore.request.safeParse(raw);
      if (!request.success) return { ok: false, message: '恢复请求无效。' };
      try {
        return restore.response.parse(await completion.restore(request.data, () => dependencies.selectAssetCandidates(window)));
      } catch {
        return { ok: false, uncertain: true, message: '暂时不能确认素材是否恢复，请查询同一操作。' };
      }
    });
  }

  const visual = dependencies.genesisVisual;
  if (visual) {
    const plan = assetsInvoke.planGenesisVisual;
    ipc.handle(plan, async (event, raw: unknown) => {
      assertChannelTrustedSender(event, dependencies.getMainWindow(), plan.channel);
      const request = plan.request.safeParse(raw);
      return plan.response.parse(request.success ? await visual.plan(request.data) : { ok: false, message: '视觉请求无效。' });
    });
    const commit = assetsInvoke.commitGenesisVisual;
    ipc.handle(commit, async (event, raw: unknown) => {
      assertChannelTrustedSender(event, dependencies.getMainWindow(), commit.channel);
      const request = commit.request.safeParse(raw);
      if (!request.success) return { ok: false, message: '视觉请求无效。' };
      try {
        return commit.response.parse(await visual.commit(request.data));
      } catch {
        return { ok: false, uncertain: true, message: '无法确认视觉修改是否保存，请查询同一操作。' };
      }
    });
  }

  const script = dependencies.genesisScript;
  if (script) {
    const plan = assetsInvoke.planGenesisScript;
    ipc.handle(plan, async (event, raw: unknown) => {
      assertChannelTrustedSender(event, dependencies.getMainWindow(), plan.channel);
      const parsed = plan.request.safeParse(raw);
      return plan.response.parse(parsed.success ? script.plan(parsed.data) : { ok: false, message: '剧本请求无效。' });
    });
    const commit = assetsInvoke.commitGenesisScript;
    ipc.handle(commit, async (event, raw: unknown) => {
      assertChannelTrustedSender(event, dependencies.getMainWindow(), commit.channel);
      const parsed = commit.request.safeParse(raw);
      if (!parsed.success) return commit.response.parse({ ok: false, message: '生成请求无效。' });
      try {
        return commit.response.parse(await script.commit(parsed.data));
      } catch {
        return commit.response.parse({ ok: false, uncertain: true, message: '无法确认是否已生成，请查询同一操作。' });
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
