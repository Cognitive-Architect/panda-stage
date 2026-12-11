import type { Project } from '../../domain/models/project';
import type { AssetImportCandidate } from '../../shared/asset-import-api';
import type { GenesisHealthRequest, GenesisHealthResponse, GenesisRestoreRequest, GenesisRestoreResponse } from '../../shared/genesis-completion-api';
import type { AssetImportRevisionSnapshot, AssetImportService } from './AssetImportService';
import { commitTrackedGenesisProject } from './GenesisActorCreation';
import { inspectGenesisAsset } from './genesis-asset-health';
import type { ProjectService } from './ProjectService';

type Options = {
  projects: ProjectService;
  importer: AssetImportService;
  getSnapshot(root: string): AssetImportRevisionSnapshot | null;
  getSavedProject(root: string): Project | null;
  settleRecoveredSave(root: string, project: Project, baseRevision: number, openInstanceId: number): boolean;
};

export class GenesisCompletionService {
  constructor(private readonly options: Options) {}

  async health(request: GenesisHealthRequest): Promise<GenesisHealthResponse> {
    const { projectRoot, projectId, openInstanceId } = request;
    const snapshot = this.options.getSnapshot(projectRoot);
    if (!snapshot || snapshot.openInstanceId !== openInstanceId || snapshot.project.id !== projectId) {
      return { ok: false, message: '当前工程已切换。' };
    }
    const assets = new Map(snapshot.project.assets.map(asset => [asset.id, asset]));
    const health: Extract<GenesisHealthResponse, { ok: true }>['health'] = {};
    for (const id of new Set(request.assetIds)) {
      const asset = assets.get(id);
      // Skip unknown IDs rather than pretend a media file has been checked.
      if (asset) health[id] = await inspectGenesisAsset(projectRoot, asset);
    }
    return { ok: true, health };
  }

  async restore(
    request: GenesisRestoreRequest,
    choose: () => Promise<AssetImportCandidate[] | null>,
  ): Promise<GenesisRestoreResponse> {
    const { projects, importer, getSnapshot, getSavedProject, settleRecoveredSave } = this.options;
    const target = request.project.assets.find(asset => asset.id === request.assetId);
    if (!target?.sha256) return { ok: false, message: '此素材没有可确认的原始校验指纹，不能安全覆盖原引用。' };
    const hash = target.sha256;
    return commitTrackedGenesisProject(request, projects, getSnapshot, getSavedProject, settleRecoveredSave, {
      identity: ['genesis-restore', target.id],
      hasCommit: saved => saved.assets.some(asset => asset.id === target.id &&
        asset.sha256 === hash && asset.relativePath !== target.relativePath),
      success: project => ({ ok: true as const, project, operationId: request.operationId, savedRevision: request.baseRevision + 1 }),
      create: async settle => {
        if (!['missing', 'damaged'].includes(await inspectGenesisAsset(request.projectRoot, target))) {
          return { ok: false, message: '没有可恢复的缺失或损坏文件，请重新检查。' };
        }
        const candidates = await choose();
        if (!candidates || !candidates.length) return { ok: false, message: '已取消，原引用未变。' };
        if (candidates.length !== 1) return { ok: false, message: '请选择一个与原素材内容相同的文件。' };
        const outcome = await importer.importCandidates({ projectRoot: request.projectRoot, project: request.project,
          baseRevision: request.baseRevision, candidates }, {
          openInstanceId: request.openInstanceId, operationId: request.operationId, imageHashes: new Set([hash]),
          restoreAssetId: target.id, settleRecoveredSave: settle,
          apply(project, results) {
            const result = results[0];
            if (result?.status !== 'imported' || result.asset?.sha256 !== hash || result.asset.kind !== target.kind) {
              throw new Error('所选文件不是原素材；原引用未变。');
            }
            const replacement = result.asset;
            return { ...project, assets: project.assets.flatMap(asset =>
              asset.id === replacement.id ? [] : asset.id === target.id ? [{ ...asset, relativePath: replacement.relativePath }] : [asset]) };
          },
        });
        return outcome.projectChanged ? outcome.project : { ok: false, message: '素材未恢复。' };
      },
    });
  }
}
