/**
 * V2-R1 Static Snapshot — commit path (R1-E).
 *
 * Issue #287 R1-E. Turns one confirmed, accepted snapshot preview into
 * exactly one ordinary Panda ImageAsset. It does NOT reuse the V1/V1.5
 * fla-raster-commit path; the R1 snapshot bytes come from the sandboxed
 * renderer, not from an inspected raster-media session, so a dedicated
 * contract (fla-static-snapshot-commit) keeps the two truthful and
 * distinguishable (R1-A boundary rule).
 *
 * Reuses the existing asset persistence / dedup / rollback primitives
 * (AssetImportFileSystemService, HashService, allocateAssetTargetName,
 * validatePngEncodedImage, ImageAssetSchema) so snapshot imports behave
 * identically to ordinary image imports.
 *
 * Guards (per R1-D / R1-E):
 *  - STALE_PREVIEW: the pinned confirmedPreviewRequestId must be the
 *    latest accepted preview for the session; otherwise a stale result
 *    cannot be committed.
 *  - STALE_PROJECT_REVISION: the request's project/revision must match.
 *  - SOURCE_MISMATCH: the confirmed preview's source identity must match.
 *  - no Project mutation occurs until the confirmed preview is pinned.
 */

import path from 'node:path';
import { fitImportedLayer, placeLayerWithOptions } from '../../domain/services/LayerPlacementService';
import { randomUUID } from 'node:crypto';
import {
  FlaStaticSnapshotCommitRequestSchema,
  FlaStaticSnapshotCommitResponseSchema,
  type FlaStaticSnapshotCommitRequest,
  type FlaStaticSnapshotCommitErrorCode,
  type FlaStaticSnapshotCommitResponse,
  type FlaRenderTarget,
} from '../../shared/fla-static-snapshot-api';
import {
  ImageAssetSchema,
  ProjectSchema,
  type ImageAsset,
  type Project,
} from '../../domain';
import { findMatchingFlaSnapshotAsset } from '../../domain/selectors/flaSnapshotReuse';
import {
  assetDisplayName,
  allocateAssetTargetName,
  sanitizeAssetFileName,
} from './AssetImportService';
import { safeUtf16Slice } from '../../shared/asset-name';
import { AssetImportFileSystemService } from './AssetImportFileSystemService';
import { HashService } from './HashService';
import {
  checkSavedFlaImageAsset,
  pinSavedFlaImageAsset,
  savedFlaImagePinsStillCurrent,
  savedFlaImagePinsAreLocal,
  cleanupFlaCommitFiles,
  collectFlaAssetFileNameIndex,
  flaTargetName,
  findFirstFlaImageAssetBySha256,
  isStaleProjectRevisionError,
  runExclusiveFlaSessionCommit,
  validateBoundedFlaPng,
} from './fla-commit-primitives';
import { ProjectService, type ProjectTransaction } from './ProjectService';
import type {
  FlaStaticSnapshotRenderSession,
} from './fla-static-snapshot-render-session';

export interface FlaStaticSnapshotProjectSnapshot {
  project: Project;
  revision: number;
}

export interface FlaStaticSnapshotCommitServiceOptions {
  projectService: ProjectService;
  getCurrentProjectSnapshot: (projectRoot: string) => FlaStaticSnapshotProjectSnapshot | null;
  previewStore: Pick<
    FlaStaticSnapshotRenderSession,
    'getConfirmedPreview' | 'releasePreview' | 'isLatestAcceptedPreview'
  > & Partial<Pick<FlaStaticSnapshotRenderSession, 'isConfirmedPreviewRetained'>>;
  fileSystem?: AssetImportFileSystemService;
  hashService?: HashService;
  faults?: FlaStaticSnapshotCommitFaultInjector;
  createId?: () => string;
  now?: () => Date;
}

export interface FlaStaticSnapshotCommitFaultInjector {
  beforeProjectSave?(project: Project): void | Promise<void>;
}

interface CommitErrorDetails extends ErrorOptions {
  currentProject?: Project;
  currentRevision?: number;
  residualPaths?: readonly string[];
}

function snapshotTargetDisplayName(userLabel: string): string {
  const basename = userLabel.replaceAll('\\', '/').split('/').at(-1) ?? '';
  const normalized = basename
    .normalize('NFC')
    .replace(/\p{Cc}/gu, '_')
    .trim();
  return safeUtf16Slice(normalized || 'Imported asset', 200);
}

function isSameConfirmedTarget(
  confirmed: FlaRenderTarget,
  requested: FlaRenderTarget,
): boolean {
  return confirmed.renderTargetId === requested.renderTargetId &&
    confirmed.kind === requested.kind &&
    confirmed.userLabel === requested.userLabel &&
    confirmed.suggestedFrameName === requested.suggestedFrameName &&
    confirmed.sourceLibraryItemName === requested.sourceLibraryItemName &&
    confirmed.sourceTimelineIndex === requested.sourceTimelineIndex &&
    confirmed.sourceSymbolName === requested.sourceSymbolName &&
    confirmed.frameCount === requested.frameCount &&
    (confirmed.selectedFrameIndex ?? 0) === (requested.selectedFrameIndex ?? 0) &&
    confirmed.compatibility.length === requested.compatibility.length &&
    confirmed.compatibility.every((status, index) => status === requested.compatibility[index]);
}

export class FlaStaticSnapshotCommitServiceError extends Error {
  readonly currentProject?: Project;
  readonly currentRevision?: number;
  readonly residualPaths: readonly string[];

  constructor(
    readonly code: FlaStaticSnapshotCommitErrorCode,
    readonly projectRoot: string,
    message: string,
    details: CommitErrorDetails = {},
  ) {
    super(message, { cause: details.cause });
    this.name = 'FlaStaticSnapshotCommitServiceError';
    this.currentProject = details.currentProject;
    this.currentRevision = details.currentRevision;
    this.residualPaths = details.residualPaths ?? [];
  }
}

export class FlaStaticSnapshotCommitService {
  private readonly projectService: ProjectService;
  private readonly getCurrentProjectSnapshot: (projectRoot: string) => FlaStaticSnapshotProjectSnapshot | null;
  private readonly previewStore: Pick<
    FlaStaticSnapshotRenderSession,
    'getConfirmedPreview' | 'releasePreview' | 'isLatestAcceptedPreview'
  > & Partial<Pick<FlaStaticSnapshotRenderSession, 'isConfirmedPreviewRetained'>>;
  private readonly fileSystem: AssetImportFileSystemService;
  private readonly hashService: HashService;
  private readonly faults: FlaStaticSnapshotCommitFaultInjector;
  private readonly createId: () => string;
  private readonly now: () => Date;
  private readonly activeSessions = new Set<string>();

  constructor(options: FlaStaticSnapshotCommitServiceOptions) {
    this.projectService = options.projectService;
    this.getCurrentProjectSnapshot = options.getCurrentProjectSnapshot;
    this.previewStore = options.previewStore;
    this.fileSystem = options.fileSystem ?? new AssetImportFileSystemService();
    this.hashService = options.hashService ?? new HashService();
    this.faults = options.faults ?? {};
    this.createId = options.createId ?? randomUUID;
    this.now = options.now ?? (() => new Date());
  }

  async commit(rawRequest: unknown): Promise<FlaStaticSnapshotCommitResponse> {
    let request: FlaStaticSnapshotCommitRequest;
    try {
      request = FlaStaticSnapshotCommitRequestSchema.parse(rawRequest);
    } catch (error) {
      return this.failure('INVALID_REQUEST', '(unknown project)', String(error));
    }
    return runExclusiveFlaSessionCommit(
      this.activeSessions,
      request.sessionId,
      () => this.failure('COMMIT_BUSY', request.projectRoot, 'This snapshot import is already being committed.'),
      async () => {
        try {
          return await this.projectService.transact(
            request.projectRoot,
            async (transaction) => this.commitInTransaction(transaction, request),
          );
        } catch (error) {
          if (error instanceof FlaStaticSnapshotCommitServiceError) {
            return this.failure(error.code, error.projectRoot, error.message, {
              cause: error,
              currentProject: error.currentProject,
              currentRevision: error.currentRevision,
              residualPaths: error.residualPaths,
            });
          }
          const stale = this.currentSnapshot(request.projectRoot);
          if (isStaleProjectRevisionError(error)) {
            return this.failure(
              'STALE_PROJECT_REVISION',
              request.projectRoot,
              'The Project changed before the snapshot could be saved. Refresh and retry.',
              { cause: error, currentProject: stale?.project, currentRevision: stale?.revision },
            );
          }
          return this.failure('ASSET_COMMIT_FAILED', request.projectRoot, 'The snapshot could not be committed.', { cause: error });
        }
      },
    );
  }

  private async commitInTransaction(
    transaction: ProjectTransaction,
    request: FlaStaticSnapshotCommitRequest,
  ): Promise<FlaStaticSnapshotCommitResponse> {
    // R1-D stale-preview guard: only the latest accepted preview may commit.
    const previewValid = this.previewStore.isConfirmedPreviewRetained
      ? this.previewStore.isConfirmedPreviewRetained(request.sessionId, request.confirmedPreviewRequestId)
      : this.previewStore.isLatestAcceptedPreview(request.sessionId, request.confirmedPreviewRequestId);
    if (!previewValid) {
      return this.failure('STALE_PREVIEW', transaction.projectRoot, 'The confirmed preview is no longer the latest; re-preview before importing.');
    }
    const confirmed = this.previewStore.getConfirmedPreview(request.confirmedPreviewRequestId);
    if (!confirmed) {
      return this.failure('STALE_PREVIEW', transaction.projectRoot, 'The confirmed preview has expired; re-preview before importing.');
    }
    // Pinned preview metadata must match the confirmed bytes exactly.
    if (
      confirmed.sha256 !== request.preview.sha256 ||
      confirmed.width !== request.preview.width ||
      confirmed.height !== request.preview.height ||
      confirmed.byteLength !== request.preview.byteLength
    ) {
      return this.failure('STALE_PREVIEW', transaction.projectRoot, 'The confirmed preview metadata does not match the rendered snapshot.');
    }
    if (
      confirmed.source.basename !== request.source.basename ||
      confirmed.source.sha256 !== request.source.sha256
    ) {
      return this.failure('SOURCE_MISMATCH', transaction.projectRoot, 'The snapshot source no longer matches the inspection session.');
    }
    if (!isSameConfirmedTarget(confirmed.target, request.target)) {
      return this.failure(
        'STALE_PREVIEW',
        transaction.projectRoot,
        'The requested target or frame does not match the confirmed preview; re-preview the selected target before importing.',
      );
    }

    const current = this.assertCurrentRevision(
      transaction.projectRoot,
      request.project,
      request.baseRevision,
    );

    const bytes = confirmed.pngBytes;
    const validatedPng = validateBoundedFlaPng(bytes);
    if (
      !validatedPng ||
      validatedPng.width !== confirmed.width ||
      validatedPng.height !== confirmed.height
    ) {
      return this.failure('ASSET_COMMIT_FAILED', transaction.projectRoot, 'The rendered snapshot is not a valid bounded PNG owned by Panda Stage.');
    }

    const sha256 = this.hashService.hashBytes(Buffer.from(bytes)).hex;
    const reserved = request.placement?.requestedLayerId;
    const placementSource = { sourceSha256: confirmed.source.originalSourceSha256 ?? confirmed.source.sha256,
      renderTargetId: request.target.renderTargetId, selectedFrameIndex: request.target.selectedFrameIndex ?? 0, previewSha256: sha256 };
    if (reserved) {
      const shotId = request.placement!.shotId;
      const layer = current.project.shots.find(row => row.id === shotId)?.layers.find(row => row.id === reserved);
      if (layer) {
        const savedLayer = transaction.existingDocument.project.shots.find(row => row.id === shotId)?.layers.find(row => row.id === reserved);
        const assetId = layer.source.kind === 'asset' ? layer.source.assetId : undefined;
        const asset = current.project.assets.find(row => row.id === assetId);
        // Historical placements used asset provenance, while new reserved placements also pin the exact source even if the raster asset was deduplicated.
        const proof = layer.source.kind === 'asset' && (layer.source.flaSnapshotPlacement ?? (asset?.kind === 'image' ? asset.flaSnapshot : undefined));
        const savedAsset = transaction.existingDocument.project.assets.find(row => row.id === assetId);
        const savedProof = savedLayer?.source.kind === 'asset' && (savedLayer.source.flaSnapshotPlacement ?? (savedAsset?.kind === 'image' ? savedAsset.flaSnapshot : undefined));
        const matches = (value: typeof proof) => value && value.sourceSha256 === placementSource.sourceSha256 &&
          value.renderTargetId === placementSource.renderTargetId && value.selectedFrameIndex === placementSource.selectedFrameIndex &&
          value.previewSha256 === placementSource.previewSha256;
        if (JSON.stringify(transaction.existingDocument.project) !== JSON.stringify(current.project) ||
            !asset || asset.kind !== 'image' || asset.sha256 !== sha256 ||
            !matches(proof) || !matches(savedProof) ||
            savedLayer?.source.kind !== 'asset' || savedLayer.source.assetId !== asset.id) {
          return this.failure('IMPORT_COLLISION', transaction.projectRoot, 'The reserved Layer exists but its saved snapshot identity cannot be verified. Check the original placement; no write was made.');
        }
        const pin = await pinSavedFlaImageAsset(transaction.projectRoot, transaction.existingDocument.project,
          { assetId: asset.id, sha256, relativePath: asset.relativePath }, this.hashService);
        const local = pin && await savedFlaImagePinsAreLocal([pin]);
        this.assertCurrentRevision(transaction.projectRoot, request.project, request.baseRevision);
        if (!pin || !local || !savedFlaImagePinsStillCurrent([pin])) return this.failure('IMPORT_COLLISION', transaction.projectRoot,
          'The saved snapshot bytes cannot be verified. No write was made.');
        this.previewStore.releasePreview(request.confirmedPreviewRequestId);
        return FlaStaticSnapshotCommitResponseSchema.parse({
          ok: true, status: 'completed', project: current.project, baseRevision: current.revision, savedRevision: current.revision,
          projectChanged: false, placement: { shotId, layerId: reserved },
          result: { assetId: asset.id, sourceName: flaTargetName(request.target), width: asset.width, height: asset.height,
            status: 'duplicate', sha256, asset, duplicateOfAssetId: asset.id, targetFileName: path.basename(asset.relativePath),
            renamed: false, message: 'Recovered the exact saved snapshot placement.' },
        });
      }
      if (request.placement?.recoverOnly) {
        return this.failure('IMPORT_COLLISION', transaction.projectRoot, 'The reserved Layer is absent; the earlier placement may have been undone. Check the saved Project before choosing a new placement.');
      }
    }
    const occupiedNames = collectFlaAssetFileNameIndex(current.project);
    const existing = findMatchingFlaSnapshotAsset(current.project,
      confirmed.source.originalSourceSha256 ?? confirmed.source.sha256, request.target, sha256)
      ?? findFirstFlaImageAssetBySha256(current.project, sha256);
    const isFirst = !existing;

    // The Windows FFmpeg thumbnail path cannot reopen non-ASCII input names;
    // keep the stored PNG path ASCII while preserving its display name below.
    const baseName = `fla-snapshot-${request.target.renderTargetId}-${sha256.slice(0, 12)}`.slice(0, 120);
    const preferredFileName = sanitizeAssetFileName(baseName, '.png');
    let targetFileName: string;
    const targetName = flaTargetName(request.target);
    let asset: ImageAsset;
    let duplicateOfAssetId: string | null = null;
    let renamed = false;
    if (existing) {
      targetFileName = path.basename(existing.relativePath);
      asset = existing;
      duplicateOfAssetId = existing.id;
    } else {
      try {
        targetFileName = await allocateAssetTargetName(
          this.fileSystem,
          transaction.projectRoot,
          preferredFileName,
          sha256,
          occupiedNames,
        );
      } catch (error) {
        return this.failure('IMPORT_COLLISION', transaction.projectRoot, 'A safe target name could not be allocated for the snapshot.', { cause: error });
      }
      renamed = targetFileName !== preferredFileName;
      asset = ImageAssetSchema.parse({
        id: this.createId(),
        name: safeUtf16Slice(
          (request.target.suggestedFrameName ? request.target.suggestedFrameName + ' · ' : '') +
            assetDisplayName(request.source.basename) + ' · ' +
            snapshotTargetDisplayName(targetName) + ' · 第 ' +
            String((request.target.selectedFrameIndex ?? 0) + 1) + ' 帧',
          200,
        ),
        relativePath: `assets/${targetFileName}`,
        mimeType: 'image/png',
        sha256,
        kind: 'image',
        width: validatedPng.width,
        height: validatedPng.height,
        usage: 'uncategorized',
        keywords: [],
        flaSnapshot: {
          sourceBasename: request.source.basename,
          sourceSha256:
            confirmed.source.originalSourceSha256 ?? request.source.sha256,
          targetName,
          ...(request.target.sourceLibraryItemName
            ? { sourceLibraryItemName: request.target.sourceLibraryItemName }
            : {}),
          renderTargetId: request.target.renderTargetId,
          selectedFrameIndex: request.target.selectedFrameIndex ?? 0,
          previewSha256: sha256,
        },
      });
    }

    if (!isFirst && !request.placement) {
      this.previewStore.releasePreview(request.confirmedPreviewRequestId);
      return FlaStaticSnapshotCommitResponseSchema.parse({
        ok: true,
        status: 'completed',
        project: current.project,
        baseRevision: current.revision,
        savedRevision: current.revision,
        projectChanged: false,
        result: {
          assetId: asset.id,
          sourceName: targetName,
          width: validatedPng.width,
          height: validatedPng.height,
          status: 'duplicate',
          sha256,
          asset,
          duplicateOfAssetId,
          targetFileName,
          renamed: false,
          message: 'Reused existing Asset ' + targetFileName + '.',
        },
      } satisfies FlaStaticSnapshotCommitResponse);
    }

    const operationId = this.createId();
    const temporaryFileName = `.fla-snapshot-commit.${operationId}.tmp`;
    const imported = isFirst ? ProjectSchema.parse({
      ...current.project,
      assets: [...current.project.assets, asset],
      updatedAt: this.now().toISOString(),
    }) : current.project;
    const placed = request.placement && placeLayerWithOptions(imported, request.placement.shotId,
      { kind: 'image', assetId: asset.id, ...(reserved ? { snapshotPlacement: placementSource } : {}) }, fitImportedLayer(imported, validatedPng, request.placement), id => {
        if (id !== asset.id) throw Error('The selected snapshot is not available.');
      }, undefined, request.placement.requestedLayerId);
    const nextProject = placed?.project ?? imported;

    let projectSaved = false;
    let targetCreated = false;
    try {
      if (isFirst) {
        await this.fileSystem.writeFlaCommitTemporary(transaction.projectRoot, bytes, temporaryFileName);
        await this.fileSystem.finalizeFlaCommitTemporary(
          transaction.projectRoot, temporaryFileName, targetFileName, () => { targetCreated = true; },
        );
      }
      await this.faults.beforeProjectSave?.(nextProject);
      const savedDocument = await transaction.save(nextProject, current.revision + 1, () => {
        this.assertCurrentRevision(transaction.projectRoot, current.project, current.revision);
      });
      projectSaved = true;
      const check = await checkSavedFlaImageAsset(
        transaction.projectRoot,
        savedDocument.project,
        { assetId: asset.id, sha256, relativePath: asset.relativePath },
        { fileSystem: this.fileSystem, hashService: this.hashService },
      );
      if (check === 'missing') {
        throw new Error('Saved Project does not reference the snapshot asset file.');
      }
      if (check === 'hash-mismatch') {
        throw new Error('The finalized snapshot file failed post-save verification.');
      }
      this.previewStore.releasePreview(request.confirmedPreviewRequestId);
      return FlaStaticSnapshotCommitResponseSchema.parse({
        ok: true,
        status: 'completed',
        project: savedDocument.project,
        baseRevision: current.revision,
        savedRevision: current.revision + 1,
        projectChanged: true,
        ...(placed && request.placement ? { placement: { shotId: request.placement.shotId, layerId: placed.layer.id } } : {}),
        result: {
          assetId: asset.id,
          sourceName: targetName,
          width: validatedPng.width,
          height: validatedPng.height,
          status: isFirst ? 'imported' : 'duplicate',
          sha256,
          asset,
          duplicateOfAssetId,
          targetFileName,
          renamed,
          message: !isFirst ? 'Reused existing Asset ' + targetFileName + '.' : `Imported ${targetName} as ${targetFileName}.`,
        },
      } satisfies FlaStaticSnapshotCommitResponse);
    } catch (error) {
      await this.rollbackAfterFailure(
        transaction,
        temporaryFileName,
        targetFileName,
        targetCreated,
        projectSaved,
        current.revision,
      );
      return this.failure('ASSET_COMMIT_FAILED', transaction.projectRoot, 'The snapshot could not be committed.', { cause: error });
    }
  }

  private assertCurrentRevision(
    projectRoot: string,
    requestProject: Project,
    baseRevision: number,
  ): FlaStaticSnapshotProjectSnapshot {
    const current = this.currentSnapshot(projectRoot);
    if (
      !current ||
      current.project.id !== requestProject.id ||
      current.revision !== baseRevision ||
      JSON.stringify(current.project) !== JSON.stringify(requestProject)
    ) {
      throw new FlaStaticSnapshotCommitServiceError(
        'STALE_PROJECT_REVISION',
        projectRoot,
        'The Project changed after the snapshot preview was made. Refresh and retry.',
        { currentProject: current?.project, currentRevision: current?.revision },
      );
    }
    return { project: ProjectSchema.parse(current.project), revision: current.revision };
  }

  private async rollbackAfterFailure(
    transaction: ProjectTransaction,
    temporaryFileName: string,
    targetFileName: string,
    targetCreated: boolean,
    projectSaved: boolean,
    baseRevision: number,
  ): Promise<void> {
    if (projectSaved) {
      try {
        await transaction.save(transaction.existingDocument.project, baseRevision);
      } catch (error) {
        throw new FlaStaticSnapshotCommitServiceError(
          'ROLLBACK_FAILED',
          transaction.projectRoot,
          'The snapshot commit failed and the Project could not be rolled back safely.',
          {
            cause: error,
            residualPaths: [
              ...(targetCreated ? [`assets/${targetFileName}`] : []),
              `assets/${temporaryFileName}`,
            ],
          },
        );
      }
    }
    // finalizeFlaCommitTemporary hard-links the temporary to the target and
    // deletes the temporary, so when the save faults only the finalized target
    // file remains on disk. Only remove files owned by this commit and surface
    // any residual paths if cleanup fails.
    const residualPaths = await cleanupFlaCommitFiles(this.fileSystem, transaction.projectRoot, [
      { temporaryFileName, targetFileName, targetCreated },
    ]);
    if (residualPaths.length > 0) {
      throw new FlaStaticSnapshotCommitServiceError(
        'ROLLBACK_FAILED',
        transaction.projectRoot,
        'The snapshot commit failed and left residual files that require cleanup.',
        { residualPaths },
      );
    }
  }

  private currentSnapshot(projectRoot: string): FlaStaticSnapshotProjectSnapshot | null {
    const snapshot = this.getCurrentProjectSnapshot(projectRoot);
    if (!snapshot) return null;
    return {
      project: ProjectSchema.parse(snapshot.project),
      revision: snapshot.revision,
    };
  }

  private failure(
    code: FlaStaticSnapshotCommitErrorCode,
    projectRoot: string,
    message: string,
    details: CommitErrorDetails = {},
  ): FlaStaticSnapshotCommitResponse {
    const error = new FlaStaticSnapshotCommitServiceError(code, projectRoot, message, details);
    return FlaStaticSnapshotCommitResponseSchema.parse({
      ok: false,
      error: {
        code: error.code,
        message: error.message.slice(0, 1_000),
        projectRoot: error.projectRoot,
        ...(error.currentProject ? { currentProject: error.currentProject } : {}),
        ...(error.currentRevision !== undefined ? { currentRevision: error.currentRevision } : {}),
        ...(error.residualPaths.length > 0 ? { residualPaths: error.residualPaths } : {}),
      },
    });
  }
}
