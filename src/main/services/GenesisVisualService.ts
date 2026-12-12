import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { genesisVisualNames, genesisVisualUsage, planGenesisVisual } from '../../domain/services/GenesisVisualService';
import type { ImageAsset } from '../../domain/models/asset';
import type { Project } from '../../domain/models/project';
import type { AssetCanvasImageReadRequest, AssetCanvasImageReadResponse } from '../../shared/asset-canvas-image-api';
import type { GenesisVisualCommitRequest, GenesisVisualCommitResponse, GenesisVisualPlanRequest, GenesisVisualPlanResponse } from '../../shared/genesis-visual-api';
import type { AssetImportRevisionSnapshot, AssetImportService } from './AssetImportService';
import { commitTrackedGenesisProject } from './GenesisActorCreation';
import { renderGenesisVisual } from './genesis-actor-art';
import { inspectGenesisAsset } from './genesis-asset-health';
import type { ProjectService } from './ProjectService';

type Options = {
  projects: ProjectService;
  importer: AssetImportService;
  getSnapshot(root: string): AssetImportRevisionSnapshot | null;
  getSavedProject(root: string): Project | null;
  settleRecoveredSave(root: string, project: Project, baseRevision: number, openInstanceId: number): boolean;
};
type Planned = { request: GenesisVisualPlanRequest; result: Extract<GenesisVisualPlanResponse, { ok: true }>;
  staged?: { image: ImageAsset; bytes: Uint8Array } };

export class GenesisVisualService {
  private readonly plans = new Map<string, Planned>();
  private settling: string | null = null;
  constructor(private readonly options: Options) {}

  async plan(request: GenesisVisualPlanRequest): Promise<GenesisVisualPlanResponse> {
    const { edit } = request;
    if (!this.sessionMatches(request)) return { ok: false, message: '工程已切换，请重新预演。' };
    try {
      let project = request.project;
      let staged: Planned['staged'];
      let image: ImageAsset | undefined;
      if (edit.kind === 'create' || edit.kind === 'restyle') {
        const bytes = renderGenesisVisual(edit.art);
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        const existing = project.assets.find((item): item is ImageAsset => item.kind === 'image' && item.sha256 === sha256);
        if (existing) {
          await this.assertAvailable(request.projectRoot, existing);
          image = existing;
        } else {
          const id = randomUUID();
          const encoded = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
          image = { kind: 'image', id, name: genesisVisualNames[edit.art.style], relativePath: `assets/genesis-${id}.png`,
            sha256, mimeType: 'image/png', width: encoded.readUInt32BE(16), height: encoded.readUInt32BE(20),
            usage: genesisVisualUsage(edit.art.style), keywords: [] };
          staged = { bytes, image };
          project = { ...project, assets: [...project.assets, image] };
        }
      }
      const token = randomUUID();
      const plan = planGenesisVisual(project, edit, image, token);
      const asset = plan.layer.source.kind === 'asset'
        ? plan.project.assets.find(item => plan.layer.source.kind === 'asset' && item.id === plan.layer.source.assetId)
        : undefined;
      if (!staged && asset?.kind === 'image') await this.assertAvailable(request.projectRoot, asset);
      if (!this.sessionMatches(request)) throw new Error('工程已切换，请重新预演。');
      const result = { ok: true as const, token, shotId: edit.shotId, layerId: plan.layer.id, project: plan.project,
        ...(plan.note ? { note: plan.note } : {}) };
      this.plans.set(token, { request, staged, result });
      for (const old of this.plans.keys()) {
        if (this.plans.size <= 6) break;
        if (old !== this.settling) this.plans.delete(old);
      }
      return result;
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : '不能预演此图层。' };
    }
  }

  readCandidateImage(request: AssetCanvasImageReadRequest): AssetCanvasImageReadResponse | undefined {
    for (const { request: scope, staged } of this.plans.values()) {
      if (!staged || scope.projectRoot !== request.projectRoot || staged.image.id !== request.assetId ||
        staged.image.sha256 !== request.sha256 || !this.sessionMatches(scope)) continue;
      const { bytes, image } = staged;
      return { ok: true, status: 'ready', assetId: image.id, mimeType: 'image/png', width: image.width,
        height: image.height, bytes: new Uint8Array(bytes), byteLength: bytes.byteLength };
    }
  }

  async commit(request: GenesisVisualCommitRequest): Promise<GenesisVisualCommitResponse> {
    const prepared = this.plans.get(request.token);
    if (!prepared) return { ok: false, message: '预演已过期，请重新预演。', ...(request.checkOnly ? { uncertain: true } : {}) };
    const { request: captured, result, staged } = prepared;
    if (request.projectRoot !== captured.projectRoot || request.openInstanceId !== captured.openInstanceId ||
      request.baseRevision !== captured.baseRevision || JSON.stringify(request.project) !== JSON.stringify(captured.project)) {
      return { ok: false, message: '工程已变更，请重新预演。' };
    }
    if (this.settling && this.settling !== request.token) return { ok: false, message: '另一项操作正在保存。' };
    this.settling = request.token;
    const { projects, getSnapshot, getSavedProject, settleRecoveredSave } = this.options;
    const proof = this.layer(result.project, result.shotId, result.layerId);
    const response = await commitTrackedGenesisProject({ ...request, operationId: request.token },
      projects, getSnapshot, getSavedProject, settleRecoveredSave, {
        identity: 'genesis-visual',
        hasCommit: project => {
          const actual = this.layer(project, result.shotId, result.layerId);
          if (!actual || !proof) return false;
          if (!staged) return JSON.stringify(actual) === JSON.stringify(proof);
          if (actual.source.kind !== 'asset') return false;
          const actualId = actual.source.assetId;
          const asset = project.assets.find(entry => entry.id === actualId);
          return asset?.sha256 === staged.image.sha256 &&
            JSON.stringify({ ...actual, source: proof.source }) === JSON.stringify(proof);
        },
        success: project => ({ ok: true as const, operationId: request.token, shotId: result.shotId,
          visualLayerId: result.layerId, savedRevision: request.baseRevision + 1, project }),
        create: async settle => {
          const directory = staged ? await mkdtemp(path.join(tmpdir(), 'panda-genesis-visual-')) : undefined;
          try {
            const sourcePath = directory && path.join(directory, 'Genesis-visual.png');
            if (sourcePath && staged) await writeFile(sourcePath, staged.bytes, { flag: 'wx' });
            const imported = await this.options.importer.importCandidates({
              projectRoot: request.projectRoot, project: request.project, baseRevision: request.baseRevision,
              candidates: sourcePath ? [{ sourcePath, declaredMimeType: 'image/png' }] : [],
            }, {
              openInstanceId: request.openInstanceId, operationId: request.token,
              imageHashes: new Set(staged?.image.sha256 ? [staged.image.sha256] : []),
              settleRecoveredSave: settle,
              apply: async (project, rows) => {
                const actual = rows[0]?.asset;
                if (staged && (actual?.kind !== 'image' || actual.sha256 !== staged.image.sha256 ||
                  !['imported', 'duplicate'].includes(rows[0]!.status))) throw new Error('视觉素材未能完整保存。');
                const image = staged && actual?.kind === 'image' ? actual : undefined;
                const base = image && rows[0]!.status === 'imported'
                  ? { ...project, assets: project.assets.map(item => item.id === image.id && item.kind === 'image'
                    ? { ...item, name: staged!.image.name, usage: staged!.image.usage } : item) } : project;
                const applied = planGenesisVisual(base, captured.edit, image ?? this.existingGenerated(captured, result), result.layerId);
                const layer = applied.layer;
                const asset = layer.source.kind === 'asset'
                  ? applied.project.assets.find(item => layer.source.kind === 'asset' && item.id === layer.source.assetId) : undefined;
                if (asset?.kind === 'image' && !(image?.id === asset.id && rows[0]!.status === 'imported')) {
                  await this.assertAvailable(request.projectRoot, asset);
                }
                return applied.project;
              },
            });
            return imported.projectChanged ? imported.project : { ok: false, message: '工程未改动。' };
          } finally {
            if (directory) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
          }
        },
      });
    if (response.ok || !response.uncertain) this.settling = null;
    return response;
  }

  private existingGenerated(captured: GenesisVisualPlanRequest, result: Planned['result']): ImageAsset | undefined {
    if (captured.edit.kind !== 'create' && captured.edit.kind !== 'restyle') return undefined;
    const layer = this.layer(result.project, result.shotId, result.layerId);
    if (layer?.source.kind !== 'asset') return undefined;
    const assetId = layer.source.assetId;
    const image = captured.project.assets.find(item => item.id === assetId);
    return image?.kind === 'image' ? image : undefined;
  }

  private sessionMatches(scope: GenesisVisualPlanRequest): boolean {
    const active = this.options.getSnapshot(scope.projectRoot);
    return Boolean(active?.openInstanceId === scope.openInstanceId && active.project.id === scope.project.id &&
      active.revision <= scope.baseRevision);
  }

  private layer(project: Project, shotId: string, layerId: string) {
    return project.shots.find(shot => shot.id === shotId)?.layers.find(layer => layer.id === layerId);
  }

  private async assertAvailable(root: string, asset: ImageAsset): Promise<void> {
    const health = await inspectGenesisAsset(root, asset);
    if (health !== 'ready') throw new Error(`图片「${asset.name}」已缺失、损坏或无法读取，请选择其他来源。`);
  }
}
