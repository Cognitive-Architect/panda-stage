import type { GenesisCompletionService } from '../services/GenesisCompletionService';
import type { GenesisVisualService } from '../services/GenesisVisualService';
import {
  type BrowserWindow,
} from 'electron';
import {
  AssetImportDroppedRequestSchema,
  AssetImportProjectRequestSchema,
  type AssetImportCandidate,
  type AssetImportResponse,
} from '../../shared/asset-import-api';
import { assetsInvoke } from '../../shared/ipc/invoke/assets';
import type { GenesisActorRequest, GenesisActorResponse } from '../../shared/genesis-actor-api';
import type { AssetImportService } from '../services/AssetImportService';
import { assetImportFailure } from './asset-import-result';
import type { GenesisScriptService } from '../services/GenesisScriptService';
import { assertChannelTrustedSender } from './trusted-sender';
import { createIpcRegistrar } from './registration';

export interface AssetImportIpcHandlerDependencies {
  getMainWindow: () => BrowserWindow | null;
  assetImportService: AssetImportService;
  createGenesisActor?: (request: GenesisActorRequest) => Promise<GenesisActorResponse>;
  folderRelink?: import('../services/AssetFolderRelinkService').AssetFolderRelinkService;
  chooseRelinkFolder?: (window: BrowserWindow) => Promise<string | null>;
  genesisCompletion?: Pick<GenesisCompletionService, 'health' | 'restore'>;
  genesisVisual?: Pick<GenesisVisualService, 'plan' | 'commit' | 'shelf'>;
  genesisScript?: Pick<GenesisScriptService, 'plan' | 'commit' | 'compare'>;
  selectAssetCandidates: (
    window: BrowserWindow,
  ) => Promise<AssetImportCandidate[] | null>;
}

const pickerHeader = AssetImportProjectRequestSchema.omit({ project: true });
function parsePickerRequest(service: AssetImportService, raw: unknown) {
  if (!raw || typeof raw !== 'object' || !('project' in raw)) return AssetImportProjectRequestSchema.parse(raw);
  const { project, ...rest } = raw;
  const header = pickerHeader.parse(rest);
  const confirmed = service.confirmedImportBase?.(header.projectRoot, header.baseRevision, project);
  return { ...header, project: confirmed ?? AssetImportProjectRequestSchema.shape.project.parse(project) };
}

const importedHeader = assetsInvoke.importDropped.response.options[0].omit({ project: true });

async function executeImport(
  dependencies: AssetImportIpcHandlerDependencies,
  request: ReturnType<typeof AssetImportDroppedRequestSchema.parse>,
): Promise<AssetImportResponse> {
  try {
    const operation =
      await dependencies.assetImportService.importParsedCandidates(request);
    const confirmed = dependencies.assetImportService.confirmedImportProject?.(request.projectRoot, operation);
    if (confirmed) {
      const { project, ...header } = operation;
      if (project.id === confirmed.id)
        return { ...importedHeader.parse({ ...header, ok: true, status: 'completed' }), project: confirmed };
    }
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

  const folderRelink = dependencies.folderRelink;
  const chooseRelinkFolder = dependencies.chooseRelinkFolder;
  if (folderRelink && chooseRelinkFolder) {
    const plan = assetsInvoke.assetFolderRelinkPlan;
    ipc.handle(plan, async (event, raw: unknown) => {
      const window = assertChannelTrustedSender(event, dependencies.getMainWindow(), plan.channel);
      const request = plan.request.safeParse(raw);
      if (!request.success) return { ok: false, message: '重连请求无效。' };
      try {
        const source = await chooseRelinkFolder(window);
        return plan.response.parse(source ? await folderRelink.plan(request.data, source) : { ok: false, message: '已取消，工程未修改。' });
      } catch { return { ok: false, message: '不能检查该素材目录，请检查权限后重试。' }; }
    });
    const apply = assetsInvoke.assetFolderRelinkApply;
    ipc.handle(apply, async (event, raw: unknown) => {
      assertChannelTrustedSender(event, dependencies.getMainWindow(), apply.channel);
      const request = apply.request.safeParse(raw);
      if (!request.success) return { ok: false, message: '确认请求无效。' };
      try { return apply.response.parse(await folderRelink.apply(request.data)); }
      catch { return { ok: false, message: '不能确认重连结果，请重新检查文件。' }; }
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
    const shelf = assetsInvoke.supplementShelf;
    ipc.handle(shelf, async (event, raw: unknown) => {
      assertChannelTrustedSender(event, dependencies.getMainWindow(), shelf.channel);
      const request = shelf.request.safeParse(raw);
      return shelf.response.parse(request.success ? await visual.shelf(request.data) : { ok: false, message: '临时稿请求无效。' });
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
    const compare = assetsInvoke.compareGenesisScript;
    ipc.handle(compare, async (event, raw: unknown) => {
      assertChannelTrustedSender(event, dependencies.getMainWindow(), compare.channel);
      const parsed = compare.request.safeParse(raw);
      if (!parsed.success) return compare.response.parse({ ok: false, message: '比较候选请求无效。' });
      try { return compare.response.parse(script.compare(parsed.data)); }
      catch { return compare.response.parse({ ok: false, message: '当前候选无法核对。' }); }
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
        parsePickerRequest(dependencies.assetImportService, rawRequest);
      const candidates = await dependencies.selectAssetCandidates(window);
      if (!candidates || candidates.length === 0) {
        return assetsInvoke.choose.response.parse({
          ok: true,
          status: 'cancelled',
        } satisfies AssetImportResponse);
      }
      return executeImport(
        dependencies,
        {
          ...projectRequest,
          candidates: AssetImportDroppedRequestSchema.shape.candidates.parse(
            candidates.map(candidate => ({ ...candidate, referenceRange: projectRequest.referenceRange })),
          ),
        },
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
