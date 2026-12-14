import { realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  ProjectSchema,
  scanAssetReferences,
  type Asset,
  type AssetReference,
  type Project,
} from '../../domain';
import {
  AssetDeleteRequestSchema,
  type AssetDeleteErrorCode,
  type AssetDeleteRequest,
} from '../../shared/asset-delete-api';
import { CacheService } from './CacheService';
import {
  AssetDeleteFileSystemService,
  type StagedAssetDeleteFile,
} from './AssetDeleteFileSystemService';
import { AtomicWriteCommitRejectedError } from './ProjectFileSystemService';
import {
  ProjectService,
  ProjectServiceError,
} from './ProjectService';

export interface AssetDeleteRevisionSnapshot {
  project: Project;
  revision: number;
}

export interface AssetDeleteServiceOptions {
  projectService: ProjectService;
  getCurrentProjectSnapshot: (
    projectRoot: string,
  ) => AssetDeleteRevisionSnapshot | null;
  fileSystem?: AssetDeleteFileSystemService;
  cache?: CacheService;
  now?: () => Date;
  beforeCommitValidation?: () => void | Promise<void>;
}

export interface AssetDeleteOperation {
  project: Project;
  baseRevision: number;
  savedRevision: number;
  deletedAssetId: string;
  cleanupResidualPaths: string[];
}

export interface BatchAssetDeleteRequest {
  projectRoot: string;
  project: Project;
  baseRevision: number;
  assetIds: readonly string[];
}

export interface BatchAssetDeleteSkip {
  readonly assetId: string;
  readonly code: 'not-found' | 'referenced' | 'shared-file';
  readonly reason: string;
  readonly references?: AssetReference[];
}

export interface BatchAssetDeleteOperation {
  readonly project: Project;
  readonly baseRevision: number;
  readonly savedRevision: number;
  readonly deletedAssetIds: readonly string[];
  readonly skipped: readonly BatchAssetDeleteSkip[];
  readonly cleanupResidualPaths: readonly string[];
}

interface AssetDeleteErrorDetails extends ErrorOptions {
  references?: AssetReference[];
  currentProject?: Project;
  currentRevision?: number;
  residualPaths?: string[];
}

export class AssetDeleteServiceError extends Error {
  readonly references: AssetReference[];
  readonly currentProject: Project | undefined;
  readonly currentRevision: number | undefined;
  readonly residualPaths: string[];

  constructor(
    readonly code: AssetDeleteErrorCode,
    readonly projectRoot: string,
    readonly assetId: string,
    message: string,
    details: AssetDeleteErrorDetails = {},
  ) {
    super(message, { cause: details.cause });
    this.name = 'AssetDeleteServiceError';
    this.references = details.references ?? [];
    this.currentProject = details.currentProject;
    this.currentRevision = details.currentRevision;
    this.residualPaths = details.residualPaths ?? [];
  }
}

export class AssetDeleteService {
  private readonly projectService: ProjectService;
  private readonly getCurrentProjectSnapshot: (
    projectRoot: string,
  ) => AssetDeleteRevisionSnapshot | null;
  private readonly fileSystem: AssetDeleteFileSystemService;
  private readonly cache: CacheService;
  private readonly now: () => Date;
  private readonly beforeCommitValidation:
    | (() => void | Promise<void>)
    | null;

  constructor(options: AssetDeleteServiceOptions) {
    this.projectService = options.projectService;
    this.getCurrentProjectSnapshot =
      options.getCurrentProjectSnapshot;
    this.fileSystem =
      options.fileSystem ?? new AssetDeleteFileSystemService();
    this.cache = options.cache ?? new CacheService();
    this.now = options.now ?? (() => new Date());
    this.beforeCommitValidation =
      options.beforeCommitValidation ?? null;
  }

  async deleteAsset(
    rawRequest: AssetDeleteRequest,
  ): Promise<AssetDeleteOperation> {
    let request: AssetDeleteRequest;
    try {
      request = AssetDeleteRequestSchema.parse(rawRequest);
    } catch (error) {
      throw new AssetDeleteServiceError(
        'ASSET_DELETE_INVALID_REQUEST',
        rawRequest.projectRoot,
        rawRequest.assetId,
        '素材删除请求格式无效。',
        { cause: error },
      );
    }

    try {
      return await this.projectService.transact(
        request.projectRoot,
        async (transaction) => {
          if (
            transaction.existingDocument.project.id !==
            request.project.id
          ) {
            throw new AssetDeleteServiceError(
              'ASSET_DELETE_PROJECT_MISMATCH',
              transaction.projectRoot,
              request.assetId,
              '磁盘上的项目与当前打开项目不是同一个项目。',
            );
          }
          const current = this.assertCurrentRevision(request);
          const asset = current.project.assets.find(
            (candidate) => candidate.id === request.assetId,
          );
          if (!asset) {
            throw new AssetDeleteServiceError(
              'ASSET_DELETE_ASSET_NOT_FOUND',
              transaction.projectRoot,
              request.assetId,
              '当前项目中找不到要删除的素材。',
            );
          }
          const references = scanAssetReferences(
            current.project,
            asset.id,
          );
          if (references.length > 0) {
            throw new AssetDeleteServiceError(
              'ASSET_DELETE_REFERENCED',
              transaction.projectRoot,
              asset.id,
              `素材“${asset.name}”仍被 ${references.length} 处内容使用，请先解除引用。`,
              { references },
            );
          }

          const assetPath = this.resolveAssetPath(transaction.projectRoot, asset);
          const otherAssets = current.project.assets.filter(candidate => candidate.id !== asset.id);
          if (otherAssets.some(candidate => path.relative(assetPath, path.resolve(transaction.projectRoot, candidate.relativePath)) === '')) {
            throw new AssetDeleteServiceError('ASSET_DELETE_FAILED', transaction.projectRoot, asset.id,
              '其他素材记录仍共享此文件，不能删除。');
          }
          const staged: StagedAssetDeleteFile[] = [];
          try {
            const canonicalRoot = await realpath(transaction.projectRoot);
            await this.assertNativeDeletePath(transaction.projectRoot, canonicalRoot, assetPath, true);
            const candidateThumbnailPath = otherAssets.some(candidate => candidate.sha256 === asset.sha256)
              ? null : this.thumbnailPath(transaction.projectRoot, asset);
            const thumbnailPath = candidateThumbnailPath &&
              await this.assertNativeDeletePath(transaction.projectRoot, canonicalRoot, candidateThumbnailPath, false)
              ? candidateThumbnailPath : null;
            const assetEntry = await this.fileSystem.stage(assetPath, 'asset', true);
            if (assetEntry) staged.push(assetEntry);
            if (thumbnailPath) {
              const thumbnailEntry = await this.fileSystem.stage(
                thumbnailPath,
                'thumbnail',
                false,
              );
              if (thumbnailEntry) staged.push(thumbnailEntry);
            }
          } catch (error) {
            const residualPaths =
              await this.fileSystem.rollback(staged);
            if (residualPaths.length > 0) {
              throw new AssetDeleteServiceError(
                'ASSET_DELETE_ROLLBACK_FAILED',
                transaction.projectRoot,
                asset.id,
                '删除准备失败，且部分素材文件未能恢复，请按残留路径手动恢复。',
                { cause: error, residualPaths },
              );
            }
            throw new AssetDeleteServiceError(
              'ASSET_DELETE_FAILED',
              transaction.projectRoot,
              asset.id,
              `无法删除素材“${asset.name}”，项目没有发生变化。`,
              { cause: error },
            );
          }

          try {
            await this.beforeCommitValidation?.();
            this.assertCommitSnapshot(request, asset.id);
          } catch (error) {
            const residualPaths =
              await this.fileSystem.rollback(staged);
            if (residualPaths.length > 0) {
              throw new AssetDeleteServiceError(
                'ASSET_DELETE_ROLLBACK_FAILED',
                transaction.projectRoot,
                asset.id,
                '删除提交校验失败，且部分素材文件未能恢复，请按残留路径手动恢复。',
                { cause: error, residualPaths },
              );
            }
            if (error instanceof AssetDeleteServiceError) {
              throw error;
            }
            throw new AssetDeleteServiceError(
              'ASSET_DELETE_FAILED',
              transaction.projectRoot,
              asset.id,
              `删除素材“${asset.name}”的提交校验失败，文件已恢复。`,
              { cause: error },
            );
          }

          const nextProject = ProjectSchema.parse({
            ...current.project,
            assets: current.project.assets.filter(
              (candidate) => candidate.id !== asset.id,
            ),
            updatedAt: this.now().toISOString(),
          });
          const savedRevision = request.baseRevision + 1;
          let saved;
          try {
            saved = await transaction.save(
              nextProject,
              savedRevision,
              () => this.assertCommitSnapshot(request, asset.id),
            );
          } catch (error) {
            const residualPaths =
              await this.fileSystem.rollback(staged);
            if (residualPaths.length > 0) {
              throw new AssetDeleteServiceError(
                'ASSET_DELETE_ROLLBACK_FAILED',
                transaction.projectRoot,
                asset.id,
                '项目保存失败，且部分素材文件未能恢复，请按残留路径手动恢复。',
                { cause: error, residualPaths },
              );
            }
            const commitError =
              error instanceof AtomicWriteCommitRejectedError
                ? error.cause
                : error;
            if (commitError instanceof AssetDeleteServiceError) {
              throw commitError;
            }
            throw new AssetDeleteServiceError(
              'ASSET_DELETE_FAILED',
              transaction.projectRoot,
              asset.id,
              `删除素材“${asset.name}”时无法保存项目，文件已恢复。`,
              { cause: error },
            );
          }

          const cleanupResidualPaths =
            await this.fileSystem.finalize(staged);
          return {
            project: saved.project,
            baseRevision: request.baseRevision,
            savedRevision,
            deletedAssetId: asset.id,
            cleanupResidualPaths,
          };
        },
      );
    } catch (error) {
      if (error instanceof AssetDeleteServiceError) throw error;
      if (
        error instanceof ProjectServiceError &&
        (error.code === 'PROJECT_NOT_FOUND' ||
          error.code === 'PROJECT_FILE_NOT_FOUND' ||
          error.code === 'INVALID_PROJECT_ROOT')
      ) {
        throw new AssetDeleteServiceError(
          'ASSET_DELETE_PROJECT_NOT_FOUND',
          request.projectRoot,
          request.assetId,
          '无法打开素材所属项目。',
          { cause: error },
        );
      }
      throw new AssetDeleteServiceError(
        'ASSET_DELETE_FAILED',
        request.projectRoot,
        request.assetId,
        `素材删除失败：${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }

  /**
   * Q21/Q23/U03: Atomically deletes multiple unreferenced assets inside ONE
   * Project transaction, ONE file staging/rollback envelope, and ONE saved
   * revision. Referenced or shared-with-kept assets are skipped with explicit
   * reasons rather than aborted mid-loop.
   */
  async deleteAssetsBatch(
    request: BatchAssetDeleteRequest,
  ): Promise<BatchAssetDeleteOperation> {
    const uniqueIds = [...new Set(request.assetIds)];
    const firstId = uniqueIds[0] ?? 'batch';
    if (uniqueIds.length === 0) {
      return {
        project: request.project,
        baseRevision: request.baseRevision,
        savedRevision: request.baseRevision,
        deletedAssetIds: [],
        skipped: [],
        cleanupResidualPaths: [],
      };
    }

    const compatRequest: AssetDeleteRequest = {
      projectRoot: request.projectRoot,
      project: request.project,
      baseRevision: request.baseRevision,
      assetId: firstId,
    };

    return this.projectService.transact(
      request.projectRoot,
      async (transaction) => {
        if (transaction.existingDocument.project.id !== request.project.id) {
          throw new AssetDeleteServiceError(
            'ASSET_DELETE_PROJECT_MISMATCH',
            transaction.projectRoot,
            firstId,
            '磁盘上的项目与当前打开项目不是同一个项目。',
          );
        }
        const current = this.assertCurrentRevision(compatRequest);
        const skipped: BatchAssetDeleteSkip[] = [];
        const candidates: Asset[] = [];

        for (const assetId of uniqueIds) {
          const asset = current.project.assets.find((item) => item.id === assetId);
          if (!asset) {
            skipped.push({
              assetId,
              code: 'not-found',
              reason: '当前项目中找不到该素材。',
            });
            continue;
          }
          const references = scanAssetReferences(current.project, asset.id);
          if (references.length > 0) {
            skipped.push({
              assetId: asset.id,
              code: 'referenced',
              reason: `素材“${asset.name}”仍被 ${references.length} 处内容使用，已保留。`,
              references,
            });
            continue;
          }
          candidates.push(asset);
        }

        // Verify shared file paths against assets that will remain in the project.
        const candidateIds = new Set(candidates.map((asset) => asset.id));
        const keptAssets = current.project.assets.filter(
          (asset) => !candidateIds.has(asset.id),
        );
        const deletable: Asset[] = [];
        for (const asset of candidates) {
          const assetPath = this.resolveAssetPath(transaction.projectRoot, asset);
          const sharedWithKept = keptAssets.some(
            (kept) =>
              path.relative(assetPath, path.resolve(transaction.projectRoot, kept.relativePath)) === '',
          );
          if (sharedWithKept) {
            skipped.push({
              assetId: asset.id,
              code: 'shared-file',
              reason: `素材“${asset.name}”与保留素材共享同一磁盘文件，已跳过。`,
            });
            continue;
          }
          deletable.push(asset);
        }

        if (deletable.length === 0) {
          return {
            project: current.project,
            baseRevision: request.baseRevision,
            savedRevision: request.baseRevision,
            deletedAssetIds: [],
            skipped,
            cleanupResidualPaths: [],
          };
        }

        const deletableIdSet = new Set(deletable.map((asset) => asset.id));
        const finalKeptAssets = current.project.assets.filter(
          (asset) => !deletableIdSet.has(asset.id),
        );

        const staged: StagedAssetDeleteFile[] = [];
        const stagedPaths = new Set<string>();
        try {
          const canonicalRoot = await realpath(transaction.projectRoot);
          for (const asset of deletable) {
            const assetPath = this.resolveAssetPath(transaction.projectRoot, asset);
            if (!stagedPaths.has(assetPath)) {
              await this.assertNativeDeletePath(transaction.projectRoot, canonicalRoot, assetPath, true);
              const entry = await this.fileSystem.stage(assetPath, 'asset', true);
              if (entry) {
                staged.push(entry);
                stagedPaths.add(assetPath);
              }
            }
            const candidateThumbnail = finalKeptAssets.some(
              (kept) => kept.sha256 === asset.sha256,
            )
              ? null
              : this.thumbnailPath(transaction.projectRoot, asset);
            if (candidateThumbnail && !stagedPaths.has(candidateThumbnail)) {
              const ok = await this.assertNativeDeletePath(
                transaction.projectRoot,
                canonicalRoot,
                candidateThumbnail,
                false,
              );
              if (ok) {
                const thumbEntry = await this.fileSystem.stage(
                  candidateThumbnail,
                  'thumbnail',
                  false,
                );
                if (thumbEntry) {
                  staged.push(thumbEntry);
                  stagedPaths.add(candidateThumbnail);
                }
              }
            }
          }
        } catch (error) {
          const residualPaths = await this.fileSystem.rollback(staged);
          if (residualPaths.length > 0) {
            throw new AssetDeleteServiceError(
              'ASSET_DELETE_ROLLBACK_FAILED',
              transaction.projectRoot,
              firstId,
              '批量删除准备失败，且部分文件未能恢复。',
              { cause: error, residualPaths },
            );
          }
          throw new AssetDeleteServiceError(
            'ASSET_DELETE_FAILED',
            transaction.projectRoot,
            firstId,
            '批量删除素材准备失败，项目与文件未变化。',
            { cause: error },
          );
        }

        const validateAllCommitSnapshots = (): void => {
          for (const asset of deletable) {
            this.assertCommitSnapshot(compatRequest, asset.id);
          }
        };

        try {
          await this.beforeCommitValidation?.();
          validateAllCommitSnapshots();
        } catch (error) {
          const residualPaths = await this.fileSystem.rollback(staged);
          if (residualPaths.length > 0) {
            throw new AssetDeleteServiceError(
              'ASSET_DELETE_ROLLBACK_FAILED',
              transaction.projectRoot,
              firstId,
              '批量删除校验失败，且部分文件未能恢复。',
              { cause: error, residualPaths },
            );
          }
          if (error instanceof AssetDeleteServiceError) throw error;
          throw new AssetDeleteServiceError(
            'ASSET_DELETE_FAILED',
            transaction.projectRoot,
            firstId,
            '批量删除提交校验失败，文件已恢复。',
            { cause: error },
          );
        }

        const nextProject = ProjectSchema.parse({
          ...current.project,
          assets: finalKeptAssets,
          updatedAt: this.now().toISOString(),
        });
        const savedRevision = request.baseRevision + 1;
        let saved;
        try {
          saved = await transaction.save(
            nextProject,
            savedRevision,
            validateAllCommitSnapshots,
          );
        } catch (error) {
          const residualPaths = await this.fileSystem.rollback(staged);
          if (residualPaths.length > 0) {
            throw new AssetDeleteServiceError(
              'ASSET_DELETE_ROLLBACK_FAILED',
              transaction.projectRoot,
              firstId,
              '批量删除保存失败，且部分文件未能恢复。',
              { cause: error, residualPaths },
            );
          }
          const commitError =
            error instanceof AtomicWriteCommitRejectedError ? error.cause : error;
          if (commitError instanceof AssetDeleteServiceError) throw commitError;
          throw new AssetDeleteServiceError(
            'ASSET_DELETE_FAILED',
            transaction.projectRoot,
            firstId,
            '批量删除保存项目失败，文件已恢复。',
            { cause: error },
          );
        }

        const cleanupResidualPaths = await this.fileSystem.finalize(staged);
        return {
          project: saved.project,
          baseRevision: request.baseRevision,
          savedRevision,
          deletedAssetIds: deletable.map((asset) => asset.id),
          skipped,
          cleanupResidualPaths,
        };
      },
    );
  }

  private assertCurrentRevision(
    request: AssetDeleteRequest,
  ): AssetDeleteRevisionSnapshot {
    const snapshot = this.getCurrentProjectSnapshot(
      request.projectRoot,
    );
    if (!snapshot) {
      throw new AssetDeleteServiceError(
        'ASSET_DELETE_STALE_REVISION',
        request.projectRoot,
        request.assetId,
        'Main Process 没有当前项目快照，请重新打开项目后重试。',
      );
    }
    const project = ProjectSchema.parse(snapshot.project);
    if (project.id !== request.project.id) {
      throw new AssetDeleteServiceError(
        'ASSET_DELETE_PROJECT_MISMATCH',
        request.projectRoot,
        request.assetId,
        'Main Process 当前跟踪的是另一个项目。',
      );
    }
    if (
      snapshot.revision !== request.baseRevision ||
      JSON.stringify(project) !== JSON.stringify(request.project)
    ) {
      throw new AssetDeleteServiceError(
        'ASSET_DELETE_STALE_REVISION',
        request.projectRoot,
        request.assetId,
        `删除请求的修订 ${request.baseRevision} 已过期；当前修订为 ${snapshot.revision}。`,
        {
          currentProject: project,
          currentRevision: snapshot.revision,
        },
      );
    }
    return { project, revision: snapshot.revision };
  }

  private assertCommitSnapshot(
    request: AssetDeleteRequest,
    assetId: string,
  ): void {
    const snapshot = this.getCurrentProjectSnapshot(
      request.projectRoot,
    );
    if (!snapshot) {
      throw new AssetDeleteServiceError(
        'ASSET_DELETE_STALE_REVISION',
        request.projectRoot,
        assetId,
        '删除提交前 Main Process 已失去当前项目快照，文件已恢复，请重新打开项目后重试。',
      );
    }
    const project = ProjectSchema.parse(snapshot.project);
    const references = scanAssetReferences(project, assetId);
    if (
      project.id !== request.project.id ||
      snapshot.revision !== request.baseRevision ||
      JSON.stringify(project) !== JSON.stringify(request.project) ||
      references.length > 0
    ) {
      throw new AssetDeleteServiceError(
        'ASSET_DELETE_STALE_REVISION',
        request.projectRoot,
        assetId,
        `删除期间项目已从修订 ${request.baseRevision} 变化到修订 ${snapshot.revision}，文件已恢复，请刷新后重试。`,
        {
          currentProject: project,
          currentRevision: snapshot.revision,
          references,
        },
      );
    }
  }

  private async assertNativeDeletePath(projectRoot: string, canonicalRoot: string, filePath: string, required: boolean): Promise<boolean> {
    const expected = path.resolve(canonicalRoot, path.relative(projectRoot, filePath));
    try {
      const actual = await realpath(filePath);
      if (path.relative(expected, actual) !== '') throw new Error('Refusing to delete a file through a redirected Project path.');
      return true;
    } catch (error) {
      if (!required && (error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  private resolveAssetPath(
    projectRoot: string,
    asset: Asset,
  ): string {
    const assetsRoot = path.resolve(projectRoot, 'assets');
    const assetPath = path.resolve(projectRoot, asset.relativePath);
    const relative = path.relative(assetsRoot, assetPath);
    if (
      !relative ||
      relative === '..' ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      throw new AssetDeleteServiceError(
        'ASSET_DELETE_FAILED',
        projectRoot,
        asset.id,
        '素材路径没有安全地指向项目 assets/ 目录。',
      );
    }
    return assetPath;
  }

  private thumbnailPath(
    projectRoot: string,
    asset: Asset,
  ): string | null {
    return asset.sha256
      ? this.cache.thumbnailPath(
          projectRoot,
          this.cache.thumbnailKey(asset.sha256),
        )
      : null;
  }
}
