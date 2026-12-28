import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  ProjectSchema,
  type Project,
} from '../../domain';
import {
  AssetThumbnailReadRequestSchema,
  type AssetThumbnailReadRequest,
  type AssetThumbnailReadResponse,
} from '../../shared/asset-thumbnail-api';
import { CacheService } from './CacheService';
import { validatePngThumbnail } from './PngThumbnailValidator';
import type { ThumbnailService } from './ThumbnailService';

const MAX_THUMBNAIL_BYTES = 6_000_000;

type AssetPathResolution =
  | { status: 'ready'; path: string }
  | { status: 'missing' }
  | { status: 'outside' }
  | { status: 'error' };

export interface AssetThumbnailServiceOptions {
  getCurrentProjectSnapshot?: (
    projectRoot: string,
  ) => { project: Project } | null;
  /** Main-only fast path borrowing an already validated tracked Project without cloning/re-parsing. */
  borrowValidatedProject?: (projectRoot: string) => Project | null;
  cache?: CacheService;
  thumbnailService?: Pick<ThumbnailService, 'ensureThumbnail'>;
}

type ThumbnailBytes = Exclude<AssetThumbnailReadResponse, { status: 'ready' }> |
  { ok: true; status: 'ready'; assetId: string; bytes: Buffer<ArrayBuffer> };

export class AssetThumbnailService {
  private readonly getCurrentProjectSnapshot:
    | ((projectRoot: string) => { project: Project } | null)
    | null;
  private readonly borrowValidatedProject:
    | ((projectRoot: string) => Project | null)
    | null;
  private readonly cache: CacheService;
  private readonly thumbnailService:
    | Pick<ThumbnailService, 'ensureThumbnail'>
    | null;
  private readonly activeReads = new Map<
    string,
    Promise<AssetThumbnailReadResponse>
  >();

  constructor(options: AssetThumbnailServiceOptions) {
    this.getCurrentProjectSnapshot =
      options.getCurrentProjectSnapshot ?? null;
    this.borrowValidatedProject =
      options.borrowValidatedProject ?? null;
    this.cache = options.cache ?? new CacheService();
    this.thumbnailService = options.thumbnailService ?? null;
  }

  read(
    rawRequest: unknown,
  ): Promise<AssetThumbnailReadResponse> {
    let request: AssetThumbnailReadRequest;
    try {
      request = AssetThumbnailReadRequestSchema.parse(rawRequest);
    } catch {
      return Promise.resolve(this.failure(
        'ASSET_THUMBNAIL_INVALID_REQUEST',
        this.requestAssetId(rawRequest),
        '缩略图请求格式无效。',
      ));
    }

    const dedupeKey = `${request.projectRoot}\u0000${request.assetId}\u0000${request.sha256 ?? ''}`;
    const existing = this.activeReads.get(dedupeKey);
    if (existing) return existing;
    const pending = this.readBytes(request).then((result): AssetThumbnailReadResponse =>
      result.ok && result.status === 'ready'
        ? { ok: true, status: 'ready', assetId: result.assetId, dataUrl: `data:image/png;base64,${result.bytes.toString('base64')}` }
        : result,
    ).finally(() => {
      this.activeReads.delete(dedupeKey);
    });
    this.activeReads.set(dedupeKey, pending);
    return pending;
  }

  async readBytes(request: AssetThumbnailReadRequest): Promise<ThumbnailBytes> {
    let project: Project;
    if (this.borrowValidatedProject) {
      let borrowed: Project | null;
      try {
        borrowed = this.borrowValidatedProject(request.projectRoot);
      } catch (error) {
        return this.failure(
          'ASSET_THUMBNAIL_READ_FAILED',
          request.assetId,
          `Unable to read the current project snapshot: ${this.errorText(error)}`,
        );
      }
      if (!borrowed) {
        return this.failure(
          'ASSET_THUMBNAIL_PROJECT_NOT_TRACKED',
          request.assetId,
          '当前项目尚未在 Main Process 中打开。',
        );
      }
      project = borrowed;
    } else {
      let snapshot: { project: Project } | null;
      try {
        snapshot = this.getCurrentProjectSnapshot?.(request.projectRoot) ?? null;
      } catch (error) {
        return this.failure(
          'ASSET_THUMBNAIL_READ_FAILED',
          request.assetId,
          `Unable to read the current project snapshot: ${this.errorText(error)}`,
        );
      }
      if (!snapshot) {
        return this.failure(
          'ASSET_THUMBNAIL_PROJECT_NOT_TRACKED',
          request.assetId,
          '当前项目尚未在 Main Process 中打开。',
        );
      }

      try {
        project = ProjectSchema.parse(snapshot.project);
      } catch (error) {
        return this.failure(
          'ASSET_THUMBNAIL_READ_FAILED',
          request.assetId,
          `The current project snapshot is invalid: ${this.errorText(error)}`,
        );
      }
    }

    const asset = project.assets.find(
      (candidate) => candidate.id === request.assetId,
    );
    if (!asset) {
      return this.failure(
        'ASSET_THUMBNAIL_ASSET_NOT_FOUND',
        request.assetId,
        '当前项目中找不到该素材。',
      );
    }
    if (asset.sha256 !== request.sha256) {
      return this.failure(
        'ASSET_THUMBNAIL_HASH_MISMATCH',
        request.assetId,
        '素材内容已经变化，请重新生成缩略图。',
      );
    }
    if (asset.kind !== 'image') {
      return { ok: true, status: 'missing', assetId: request.assetId };
    }

    try {
      const source = await this.resolveAssetPath(
        request.projectRoot,
        asset.relativePath,
      );
      if (source.status === 'missing') {
        return this.failure(
          'ASSET_THUMBNAIL_SOURCE_MISSING',
          request.assetId,
          `源文件缺失，无法重建缩略图：${asset.relativePath}`,
          asset.relativePath,
        );
      }
      if (source.status !== 'ready') {
        return this.failure(
          'ASSET_THUMBNAIL_READ_FAILED',
          request.assetId,
          source.status === 'outside'
            ? `Asset source is outside the project assets directory: ${asset.relativePath}`
            : `Unable to resolve asset source: ${asset.relativePath}`,
          asset.relativePath,
        );
      }

      const cacheKey = asset.sha256
        ? this.cache.thumbnailKey(asset.sha256)
        : null;
      let bytes = cacheKey
        ? await this.readCachedThumbnail(
            request.projectRoot,
            cacheKey,
          )
        : null;
      if (!bytes && this.thumbnailService && asset.sha256 && cacheKey) {
        await this.cache.removeThumbnail(request.projectRoot, cacheKey);
        await this.thumbnailService.ensureThumbnail({
          projectRoot: request.projectRoot,
          sourcePath: source.path,
          sha256: asset.sha256,
          width: asset.width,
          height: asset.height,
        });
        bytes = await this.readCachedThumbnail(
          request.projectRoot,
          cacheKey,
        );
      }
      return bytes
        ? {
            ok: true,
            status: 'ready',
            assetId: request.assetId,
            bytes,
          }
        : { ok: true, status: 'missing', assetId: request.assetId };
    } catch (error) {
      return this.failure(
        'ASSET_THUMBNAIL_READ_FAILED',
        request.assetId,
        `无法读取缩略图：${this.errorText(error)}`,
        asset.relativePath,
      );
    }
  }

  private async readCachedThumbnail(
    projectRoot: string,
    cacheKey: string,
  ): Promise<Buffer<ArrayBuffer> | null> {
    if (!(await this.cache.hasThumbnail(projectRoot, cacheKey))) {
      return null;
    }
    const bytes = await readFile(
      this.cache.thumbnailPath(projectRoot, cacheKey),
    );
    if (
      bytes.length > MAX_THUMBNAIL_BYTES ||
      !validatePngThumbnail(bytes)
    ) {
      return null;
    }
    return bytes;
  }

  private async resolveAssetPath(
    projectRoot: string,
    relativePath: string,
  ): Promise<AssetPathResolution> {
    const assetsRoot = path.resolve(projectRoot, 'assets');
    const assetPath = path.resolve(projectRoot, relativePath);
    if (!this.isInsideDirectory(assetsRoot, assetPath)) {
      return { status: 'outside' };
    }
    let realAssetsRoot: string;
    try {
      realAssetsRoot = await realpath(assetsRoot);
    } catch (error) {
      return isMissingPathError(error)
        ? { status: 'missing' }
        : { status: 'error' };
    }
    try {
      const realAssetPath = await realpath(assetPath);
      return this.isInsideDirectory(realAssetsRoot, realAssetPath)
        ? { status: 'ready', path: realAssetPath }
        : { status: 'outside' };
    } catch (error) {
      return isMissingPathError(error)
        ? { status: 'missing' }
        : { status: 'error' };
    }
  }

  private isInsideDirectory(directory: string, candidate: string): boolean {
    const relative = path.relative(directory, candidate);
    return (
      relative.length > 0 &&
      relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    );
  }

  private requestAssetId(rawRequest: unknown): string {
    try {
      if (
        typeof rawRequest === 'object' &&
        rawRequest !== null &&
        'assetId' in rawRequest &&
        typeof rawRequest.assetId === 'string'
      ) {
        return rawRequest.assetId;
      }
    } catch {
      // Treat hostile accessors as an invalid request without exposing them.
    }
    return '(invalid)';
  }

  private errorText(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    return (
      Array.from(message, (character) => {
        const code = character.charCodeAt(0);
        return code <= 0x1f || code === 0x7f ? ' ' : character;
      })
        .join('')
        .replace(/\s+/gu, ' ')
        .trim()
        .slice(0, 900) || 'Operation failed.'
    );
  }

  private failure(
    code:
      | 'ASSET_THUMBNAIL_INVALID_REQUEST'
      | 'ASSET_THUMBNAIL_PROJECT_NOT_TRACKED'
      | 'ASSET_THUMBNAIL_ASSET_NOT_FOUND'
      | 'ASSET_THUMBNAIL_HASH_MISMATCH'
      | 'ASSET_THUMBNAIL_SOURCE_MISSING'
      | 'ASSET_THUMBNAIL_READ_FAILED',
    assetId: string,
    message: string,
    relativePath?: string,
  ): Extract<AssetThumbnailReadResponse, { ok: false }> {
    return {
      ok: false,
      error: {
        code,
        message: this.errorText(message).slice(0, 1_000),
        assetId: this.errorText(assetId).slice(0, 200),
        ...(relativePath
          ? { relativePath: this.errorText(relativePath).slice(0, 32_767) }
          : {}),
      },
    };
  }
}

function isMissingPathError(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('code' in error)) {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}
