import { z } from 'zod';
import { sameSerializedValue } from '../../shared/json-value-equality';
import type { VideoExtractSource } from '../../domain/models/asset';
import { ANIMATION_MAX_FRAMES } from '../../domain/models/animation';
import { inspectGenesisAsset } from './genesis-asset-health';
import { randomUUID } from 'node:crypto';
import { lstat, realpath, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { convertImageToDerivedPng } from './SafeImageConversionService';
import {
  AssetSchema,
  ProjectSchema,
  type Asset,
  type Project,
} from '../../domain';
import {
  AssetImportCandidateSchema,
  AssetImportDroppedRequestSchema,
  AssetImportProjectRequestSchema,
  type AssetImportCandidate,
  type AssetImportDroppedRequest,
  type AssetImportResult,
} from '../../shared/asset-import-api';
import {
  assetDisplayName,
  sanitizeAssetFileName,
  safeUtf16Slice,
} from '../../shared/asset-name';
import {
  AssetImportFileSystemCleanupError,
  AssetImportFileSystemService,
  type AssetCopyFileIdentity,
} from './AssetImportFileSystemService';
import type { OwnedImageProofs } from './owned-image-proofs';
import { HashService } from './HashService';
import { matchesSelectedSource, selectedSourceVersion, splitSelectedSourceVersion, SelectedSourceChangedError } from './selected-source-version';
import {
  MediaInspectionError,
  MediaInspectionService,
  type InspectedMedia,
} from './MediaInspectionService';
import { ProjectService } from './ProjectService';
import type { FFmpegAdapter } from './FFmpegAdapter';
import type { FlaNativeVideoProbe } from './fla-native-video-probe';
import type { AudioMetadataProbe } from './AssetMetadataService';
import { imageSourceIdentity } from '../../domain/models/partSourceEvidence';

const IMPORT_AUDIO_PROBE_BUDGET_MS = 5_000;
const IMPORT_PREPARATION_CONCURRENCY = 4;
type PreparedAssetSource =
  | { failure: AssetImportResult }
  | { inspected: InspectedMedia; sha256: string; canonicalPath: string; current: () => Promise<boolean>;
      recheckDigest: () => Promise<void> };

export interface AssetImportRevisionSnapshot {
  openInstanceId?: number | null;
  project: Project;
  revision: number;
}

export interface RegisteredAssetFile {
  filePath: string;
  sourceName: string;
  sha256: string;
}

export interface AssetImportFaultInjector {
  afterFileRegistered?(
    file: RegisteredAssetFile,
  ): void | Promise<void>;
  beforeProjectBuild?(
    files: readonly RegisteredAssetFile[],
  ): void | Promise<void>;
}

export interface AssetImportServiceOptions {
  projectService: ProjectService;
  getCurrentProjectSnapshot: (
    projectRoot: string,
  ) => AssetImportRevisionSnapshot | null;
  fileSystem?: AssetImportFileSystemService;
  hashService?: HashService;
  imageProofs?: OwnedImageProofs;
  /** Main only: snapshots borrowed from AutosaveService, not renderer input. */
  trustedSnapshots?: boolean;
  /** Main-only: consume a private, already synced input, never a user's original. */
  transferPrepared?: (source: string, target: string, sha256: string) => Promise<boolean>;
  /** Private episode assembly: map staging files to exact source spellings, never persisted. */
  preparedSources?: ReadonlyMap<string, string>;
  inspectionService?: MediaInspectionService;
  audioProbe?: AudioMetadataProbe;
  /** Native preparation receipts only, after matching the freshly copied bytes. */
  knownAudioDurationMs?: (sha256: string) => number | undefined;
  videoProbe?: Pick<FFmpegAdapter, 'probeReferenceVideo'>;
  faults?: AssetImportFaultInjector;
  createId?: () => string;
  now?: () => Date;
}

/** Internal composition only. IPC cannot supply a function or file path. */
export interface AssetImportCompletion {
  openInstanceId?: number;
  operationId: string;
  hasCommitted?: (project: Project) => boolean;
  imageHashes: ReadonlySet<string>;
  videoExtract?: { source: VideoExtractSource; assetOnly: boolean };
  restoreAssetId?: string;
  /** Internal derived media must establish its own identity, even for identical bytes. */
  freshImageIds?: true;
  /** One trusted source tuple per image selected via cross-project appearance. */
  imageSourceOrigins?: readonly NonNullable<ReturnType<typeof imageSourceIdentity>>[];
  settleRecoveredSave(project: Project): boolean;
  apply(project: Project, results: readonly AssetImportResult[]): Project | Promise<Project>;
}

export interface AssetImportOperation {
  project: Project;
  baseRevision: number;
  savedRevision: number;
  projectChanged: boolean;
  results: AssetImportResult[];
}

interface AssetImportErrorDetails extends ErrorOptions {
  currentProject?: Project;
  currentRevision?: number;
  residualPaths?: readonly string[];
}

export class AssetImportServiceError extends Error {
  readonly currentProject?: Project;
  readonly currentRevision?: number;
  readonly residualPaths: readonly string[];

  constructor(
    readonly code:
      | 'ASSET_IMPORT_PROJECT_MISMATCH'
      | 'ASSET_IMPORT_PROJECT_INVALID'
      | 'ASSET_IMPORT_STALE_REVISION'
      | 'ASSET_IMPORT_ROLLBACK_FAILED'
      | 'ASSET_IMPORT_OPERATION_FAILED',
    readonly projectRoot: string,
    message: string,
    details: AssetImportErrorDetails = {},
  ) {
    super(message, { cause: details.cause });
    this.name = 'AssetImportServiceError';
    this.currentProject = details.currentProject;
    this.currentRevision = details.currentRevision;
    this.residualPaths = details.residualPaths ?? [];
  }
}

/** Returned only to the trusted Main-side composite operation. The caller
 * must reconcile against a fresh Project document under its transaction lock. */
export class AssetImportSaveUncertain extends Error {
  constructor(
    readonly reconcile: (saved: Project) => Promise<'committed' | 'not-committed' | 'not-committed-preserved' | 'unknown'>,
    cause: unknown,
  ) {
    super('无法确认替身是否保存，已保留本次操作以供核对。', { cause });
  }
}

interface PendingFile extends RegisteredAssetFile {
  asset: Asset | null;
}

function assetDeduplicationKey(sha256: string, kind: Asset['kind'],
  range?: { readonly startMs: number; readonly endMs: number }): string {
  if (kind !== 'video') return `${kind}:${sha256}`;
  return range ? `video:${sha256}:${range.startMs}:${range.endMs}` : `video:${sha256}`;
}

export class AssetImportService {
  private readonly projectService: ProjectService;
  private readonly getCurrentProjectSnapshot: (
    projectRoot: string,
  ) => AssetImportRevisionSnapshot | null;
  private readonly fileSystem: AssetImportFileSystemService;
  private readonly transferPrepared?: AssetImportServiceOptions['transferPrepared'];
  private readonly preparedSources?: AssetImportServiceOptions['preparedSources'];
  private readonly preparedIds = new Map<string, string>();
  private readonly hashService: HashService;
  private readonly imageProofs?: OwnedImageProofs;
  private readonly trustedSnapshots: boolean;
  private readonly inspectionService: MediaInspectionService;
  private readonly audioProbe: AudioMetadataProbe | undefined;
  private readonly knownAudioDurationMs?: AssetImportServiceOptions['knownAudioDurationMs'];
  private readonly videoProbe: AssetImportServiceOptions['videoProbe'];
  private readonly faults: AssetImportFaultInjector;
  private readonly createId: () => string;
  private readonly now: () => Date;

  constructor(options: AssetImportServiceOptions) {
    this.projectService = options.projectService;
    this.getCurrentProjectSnapshot =
      options.getCurrentProjectSnapshot;
    this.fileSystem =
      options.fileSystem ?? new AssetImportFileSystemService();
    this.transferPrepared = options.transferPrepared;
    this.preparedSources = options.preparedSources;
    this.imageProofs = options.imageProofs;
    this.trustedSnapshots = options.trustedSnapshots === true;
    this.hashService = options.hashService ?? new HashService();
    this.inspectionService =
      options.inspectionService ?? new MediaInspectionService();
    this.audioProbe = options.audioProbe;
    this.knownAudioDurationMs = options.knownAudioDurationMs;
    this.videoProbe = options.videoProbe;
    this.faults = options.faults ?? {};
    this.createId = options.createId ?? randomUUID;
    this.now = options.now ?? (() => new Date());
  }

  /** The formal owner may have moved on while the save was settling.
   * Only reuse the exact already validated revision for the Main reply. */
  confirmedImportProject(root: string, result: AssetImportOperation): Project | undefined {
    if (!this.trustedSnapshots || !result.projectChanged) return;
    const current = this.getCurrentProjectSnapshot(root);
    if (current && current.revision === result.savedRevision &&
        sameSerializedValue(current.project, result.project)) return current.project;
  }

  confirmedImportBase(root: string, revision: number, raw: unknown): Project | undefined {
    if (!this.trustedSnapshots) return;
    const current = this.getCurrentProjectSnapshot(root);
    if (current && current.revision === revision && sameSerializedValue(current.project, raw)) return current.project;
  }

  async importCandidates(
    rawRequest: AssetImportDroppedRequest,
    completion?: AssetImportCompletion,
    expectedOpenInstanceId?: number,
  ): Promise<AssetImportOperation> {
    let request: AssetImportDroppedRequest;
    try {
      request = completion
        ? AssetImportProjectRequestSchema.extend({
          candidates: z.array(AssetImportCandidateSchema).max(ANIMATION_MAX_FRAMES),
        }).parse(rawRequest)
        : AssetImportDroppedRequestSchema.parse(rawRequest);
    } catch (error) {
      throw new AssetImportServiceError(
        'ASSET_IMPORT_PROJECT_INVALID',
        rawRequest.projectRoot,
        `Asset import request is invalid for ${rawRequest.projectRoot}.`,
        { cause: error },
      );
    }

    return this.importParsedCandidates(request, completion, expectedOpenInstanceId);
  }

  /** Main-only continuation. The IPC handler has already parsed the complete
   * request; other callers enter through importCandidates above. */
  async importParsedCandidates(
    request: AssetImportDroppedRequest,
    completion?: AssetImportCompletion,
    expectedOpenInstanceId?: number,
  ): Promise<AssetImportOperation> {
    try {
      return await this.projectService.transact(
        request.projectRoot,
        async (transaction) => {
          const pendingFiles: PendingFile[] = [];
          const diskProject = transaction.existingDocument.project;
          const ownedCopies = new Map<string, AssetCopyFileIdentity>();
          const copyResidues = new Set<string>();
          const referencedPaths = new Set<string>();
          const pathKey = (value: string) => {
            const resolved = path.resolve(transaction.projectRoot, value);
            return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
          };
          // A failed copy can leave files before it has an Asset result.
          // Keep their actual file identities alongside the registered copies.
          const rollbackCompositeFiles = async () => {
            let preserved = false;
            const files = new Map(pendingFiles.map(file => [file.filePath, file.sha256]));
            for (const residue of copyResidues) if (!files.has(residue)) files.set(residue, '');
            for (const [filePath, hash] of files) {
              if (referencedPaths.has(pathKey(filePath))) {
                preserved = true;
                continue;
              }
              const ownership = () => this.fileSystem.inspectImportFileOwnership(filePath, ownedCopies.get(filePath));
              const match = await ownership();
              if (match === 'missing') continue;
              if (match !== 'owned') {
                preserved = true;
                continue;
              }
              const removed = await this.fileSystem.rollbackImportedFile(filePath, async () => {
                try {
                  if (await ownership() === 'unverified') return false;
                  if (hash && (await this.hashService.hashFile(filePath)).hex !== hash) return false;
                  return await ownership() !== 'unverified';
                } catch (error) {
                  if ((error as NodeJS.ErrnoException).code === 'ENOENT') return await ownership() === 'missing';
                  throw error;
                }
              });
              if (!removed) preserved = true;
            }
            return preserved;
          };
          const deferRecovery = (error: unknown, committedProject?: Project): AssetImportSaveUncertain => {
            return new AssetImportSaveUncertain(async (saved) => {
              if (committedProject && projectsEqual(saved, committedProject)) return 'committed';
              if (!projectsEqual(saved, diskProject)) return 'unknown';
              return await rollbackCompositeFiles() ? 'not-committed-preserved' : 'not-committed';
            }, error);
          };
          try {
            const requestProject = request.project; // Validated once by the request schema above.
            if (diskProject.id !== requestProject.id) {
              throw new AssetImportServiceError(
                'ASSET_IMPORT_PROJECT_MISMATCH',
                transaction.projectRoot,
                `Cannot import assets: project identity at ${transaction.projectRoot} does not match the open project.`,
              );
            }

            const current = this.assertCurrentRevision(
              transaction.projectRoot,
              requestProject,
              request.baseRevision,
            );

            const baseProject = current.project;
            if (completion) {
              for (const asset of [...diskProject.assets, ...baseProject.assets]) {
                referencedPaths.add(pathKey(asset.relativePath));
              }
            }
            const expectedInstance = completion?.openInstanceId ?? expectedOpenInstanceId;
            const assertActive = () => {
              const active = this.assertCurrentRevision(transaction.projectRoot, baseProject, request.baseRevision);
              if (expectedInstance !== undefined && active.openInstanceId !== expectedInstance) {
                if (completion) throw new Error('打开的项目会话已变化，请重试。');
                throw new AssetImportServiceError('ASSET_IMPORT_STALE_REVISION', transaction.projectRoot,
                  '打开的项目会话已变化，请重试。', { currentRevision: active.revision });
              }
            };
            if (expectedInstance !== undefined) assertActive();
            if (completion) {
              if (completion.hasCommitted?.(diskProject) ?? diskProject.characters.some(character => character.id === completion.operationId)) {
                throw new Error('该创建操作已写入项目，请重新打开项目核对。');
              }
            }
            const scopedImageIdentity = !!completion?.imageSourceOrigins;
            const installed = scopedImageIdentity ? new Set(baseProject.libraryInstallations?.map(row => row.targetId)) : undefined;
            const extract = completion?.videoExtract;
            const duplicateLookup = this.createExistingDuplicateLookup(
              transaction.projectRoot,
              completion?.freshImageIds ? []
                : extract ? baseProject.assets.filter(asset => asset.kind !== 'video' &&
                    asset.videoExtract?.sourceSha256 === extract.source.sourceSha256 &&
                    asset.videoExtract.sourceBasename === extract.source.sourceBasename &&
                    asset.videoExtract.startMs === extract.source.startMs && asset.videoExtract.endMs === extract.source.endMs)
                : completion ? baseProject.assets.filter(asset => asset.kind === 'image' &&
                    (!asset.sha256 || completion.imageHashes.has(asset.sha256)) && !installed?.has(asset.id))
                : baseProject.assets,
              baseProject.id, scopedImageIdentity ? baseProject.id : undefined,
            );
            const occupiedNames = new Set(
              (completion ? [...diskProject.assets, ...baseProject.assets] : baseProject.assets).map((asset) =>
                path.basename(asset.relativePath).toLowerCase(),
              ),
            );
            const results: AssetImportResult[] = [];
            const repaired = new Map<string, Asset>();
            const aliases: Asset[] = [];

            // Only read/inspect/hash in parallel. Resolve IDs, collisions,
            // copies, and the formal Project transaction in input order.
            const sourceIds = new Map<string, string>();
            const correlate = () => {
              if (completion) return results;
              return results.map((result, inputIndex) => {
                // Source IDs identify submitted spellings, not lexical path
                // normalization: symlink parents/.. and case-sensitive roots
                // can otherwise collapse two different native inputs.
                const key = request.candidates[inputIndex]!.sourcePath;
                let sourceId = sourceIds.get(key);
                if (!sourceId) { sourceId = randomUUID(); sourceIds.set(key, sourceId); }
                return { ...result, inputIndex, sourceId };
              });
            };
            let prepared: PreparedAssetSource[] = [];
            let audioProbeSignal: AbortSignal | undefined;
            for (const [index, candidate] of request.candidates.entries()) {
              if (index % IMPORT_PREPARATION_CONCURRENCY === 0) {
                prepared = await Promise.all(request.candidates.slice(index, index + IMPORT_PREPARATION_CONCURRENCY)
                  .map(input => this.prepareSource({ ...input, referenceRange: input.referenceRange ?? request.referenceRange })));
              }
              const preparation = prepared[index % IMPORT_PREPARATION_CONCURRENCY]!;
              if ('failure' in preparation) {
                results.push(preparation.failure);
                continue;
              }
              const sourceName = this.sourceName(candidate.sourcePath);
              const referenceRange = candidate.referenceRange ?? request.referenceRange;
              const matchesSelection = preparation.current;
              const sourceChanged = (): AssetImportResult => this.sourceChanged(sourceName);
              // If the managed copy cannot be verified, distinguish a changed
              // source from a failed copy using the captured digest. A same-size
              // overwrite can retain Windows metadata. Do not re-read successful
              // copies, or claim the source changed merely because a temp did.
              const sourceChangedAfterCopyFailure = async (error: unknown) => {
                if (error instanceof SelectedSourceChangedError) return true;
                try {
                  await preparation.recheckDigest();
                  return false;
                } catch (verificationError) {
                  return verificationError instanceof SelectedSourceChangedError || !(await matchesSelection());
                }
              };
              if (!(await matchesSelection())) {
                results.push(sourceChanged());
                continue;
              }
              let inspected = preparation.inspected;
              let effectiveSourcePath = preparation.canonicalPath;
              let tempDerivedPngPath: string | null = null;
              let derivedOriginFormat: 'webp' | 'svg' | undefined;
              if (inspected.requiresDerivedPngConversion && (inspected.extension === '.webp' || inspected.extension === '.svg')) {
                derivedOriginFormat = inspected.extension === '.webp' ? 'webp' : 'svg';
                tempDerivedPngPath = path.join(os.tmpdir(), `panda-stage-derived-${randomUUID()}.png`);
                try {
                  const convertedDims = await convertImageToDerivedPng(
                    preparation.canonicalPath,
                    derivedOriginFormat,
                    tempDerivedPngPath,
                    preparation.sha256,
                  );
                  effectiveSourcePath = tempDerivedPngPath;
                  inspected = {
                    extension: '.png',
                    mimeType: 'image/png',
                    kind: 'image',
                    width: convertedDims.width,
                    height: convertedDims.height,
                  };
                } catch (error) {
                  await unlink(tempDerivedPngPath).catch(() => undefined);
                  results.push(error instanceof SelectedSourceChangedError || !await matchesSelection() ? sourceChanged() : this.inspectionFailure(sourceName, error));
                  continue;
                }
              }

              let sha256 = preparation.sha256;
              if (tempDerivedPngPath) {
                try {
                  // Conversion produced new bytes. Recheck the original read,
                  // including its digest, before giving those bytes an identity.
                  await preparation.recheckDigest();
                  sha256 = (await this.hashService.hashFile(effectiveSourcePath)).hex;
                } catch (error) {
                  await unlink(tempDerivedPngPath).catch(() => undefined);
                  results.push(error instanceof SelectedSourceChangedError || !(await matchesSelection())
                    ? sourceChanged() : this.hashFailure(sourceName));
                  continue;
                }
              }

              // The existing copy verification compares its bytes to this captured
              // hash. Check before duplicate reuse too; no transaction should
              // resolve a selected file to an unrelated existing asset.
              if (!(await matchesSelection())) {
                if (tempDerivedPngPath) await unlink(tempDerivedPngPath).catch(() => undefined);
                results.push(sourceChanged());
                continue;
              }
              const restoreTarget = completion?.restoreAssetId
                ? baseProject.assets.find(asset => asset.id === completion.restoreAssetId) : undefined;
              if (completion?.restoreAssetId && (!restoreTarget || restoreTarget.sha256 !== sha256 ||
                restoreTarget.kind !== inspected.kind ||
                !['missing', 'damaged'].includes(await inspectGenesisAsset(transaction.projectRoot, restoreTarget)))) {
                if (tempDerivedPngPath) await unlink(tempDerivedPngPath).catch(() => undefined);
                throw new Error('所选文件不匹配，或原素材已可用；原引用未变。');
              }
              const origin = completion?.imageSourceOrigins?.[index];
              if (scopedImageIdentity && (!origin || inspected.kind !== 'image' || origin.version !== sha256)) {
                if (tempDerivedPngPath) await unlink(tempDerivedPngPath).catch(() => undefined);
                throw new Error('来源图片与已核对的工程来源不符，未换源。');
              }
              const rawKey = assetDeduplicationKey(sha256, inspected.kind, referenceRange);
              const duplicateKey = origin ? JSON.stringify([rawKey, origin.projectId, origin.assetId, origin.version]) : rawKey;
              const source = !completion && this.preparedSources?.get(candidate.sourcePath);
              const identity = source && JSON.stringify([baseProject.id, source, duplicateKey]);
              const duplicate = await duplicateLookup.find(sha256, duplicateKey);
              if (!(await matchesSelection())) {
                if (tempDerivedPngPath) await unlink(tempDerivedPngPath).catch(() => undefined);
                results.push(sourceChanged());
                continue;
              }
              if (duplicate && !restoreTarget && !(completion?.freshImageIds && inspected.kind === 'image')) {
                if (tempDerivedPngPath) await unlink(tempDerivedPngPath).catch(() => undefined);
                // Earlier large batches could run out of probe time. Reuse
                // the verified project copy, keeping its ID and every clip.
                let repairDurationMs: number | undefined;
                if (!completion && duplicate.kind === 'audio' && duplicate.durationMs === undefined &&
                    duplicate.sha256 === sha256 && inspected.pcmDurationMs && !repaired.has(duplicate.id)) {
                  const owned = await this.inspectionService.inspect(path.join(transaction.projectRoot, duplicate.relativePath),
                    duplicate.mimeType).catch(() => undefined);
                  if (owned?.pcmDurationMs === inspected.pcmDurationMs) {
                    repairDurationMs = owned.pcmDurationMs;
                  }
                }
                // Unlike the new-copy path, duplicate adoption has no
                // subsequent owned copy hash. Re-read this exact source at
                // the adoption boundary; equal metadata alone is not proof.
                try {
                  await preparation.recheckDigest();
                } catch (error) {
                  results.push(error instanceof SelectedSourceChangedError || !(await matchesSelection())
                    ? sourceChanged() : this.hashFailure(sourceName));
                  continue;
                }
                if (repairDurationMs !== undefined && duplicate.kind === 'audio')
                  repaired.set(duplicate.id, { ...duplicate, durationMs: repairDurationMs });
                // The file is shared, not the source's name, use or permission. Reuse
                // only the same input and version, including across import batches.
                let record = duplicate;
                if (identity) {
                  const priorId = this.preparedIds.get(identity);
                  const prior = priorId && (baseProject.assets.find(item => item.id === priorId) ??
                    results.find(item => item.asset?.id === priorId)?.asset);
                  if (prior && prior.relativePath === duplicate.relativePath && prior.sha256 === sha256) record = prior;
                  else {
                    record = duplicate.kind === 'video'
                      ? { ...duplicate, id: this.createId(), name: assetDisplayName(sourceName) }
                      : this.createAsset(inspected, sourceName, path.basename(duplicate.relativePath), sha256,
                        duplicate.kind === 'audio' ? repairDurationMs ?? duplicate.durationMs : undefined, derivedOriginFormat);
                    aliases.push(record);
                    this.preparedIds.set(identity, record.id);
                  }
                }
                results.push({
                  sourceName,
                  status: 'duplicate',
                  sha256,
                  asset: record,
                  duplicateOfAssetId: duplicate.id,
                  code: null,
                  message: record.id === duplicate.id ? `“${sourceName}”与已有素材“${duplicate.name}”内容相同，已复用原记录。`
                    : `“${sourceName}”保留独立记录，共用已校验的文件。`,
                });
                continue;
              }

              const preferredName = sanitizeAssetFileName(
                sourceName,
                inspected.extension,
              );
              const targetFileName = await this.availableTargetName(
                transaction.projectRoot,
                preferredName,
                sha256,
                occupiedNames,
              );
              let targetPath: string;
              let transferred = false;
              try {
                const target = !completion && this.transferPrepared && !tempDerivedPngPath
                  ? this.fileSystem.assetPath(transaction.projectRoot, targetFileName) : undefined;
                if (target && this.transferPrepared && await this.transferPrepared(effectiveSourcePath, target, sha256)) {
                  transferred = true;
                  targetPath = target;
                } else targetPath = await this.fileSystem.copyIntoAssetsAtomically(
                    transaction.projectRoot,
                    effectiveSourcePath,
                    targetFileName,
                    completion ? (filePath, identity) => { ownedCopies.set(filePath, identity); } : undefined,
                  );
              } catch (error) {
                if (error instanceof AssetImportFileSystemCleanupError) {
                  if (completion) for (const residue of error.residualPaths) copyResidues.add(residue);
                  throw new AssetImportServiceError(
                    'ASSET_IMPORT_ROLLBACK_FAILED',
                    transaction.projectRoot,
                    `Asset copy cleanup is incomplete. Manually remove the residual files: ${error.residualPaths.join(', ')}`,
                    {
                      cause: error,
                      residualPaths: error.residualPaths,
                    },
                  );
                }
                if (await sourceChangedAfterCopyFailure(error)) {
                  results.push(sourceChanged());
                  continue;
                }
                results.push({
                  sourceName,
                  status: 'failed',
                  sha256,
                  asset: null,
                  duplicateOfAssetId: null,
                  code: 'ASSET_IMPORT_COPY_FAILED',
                  message: `无法把“${sourceName}”安全复制到项目 assets 目录。`,
                });
                continue;
              } finally {
                if (tempDerivedPngPath) await unlink(tempDerivedPngPath).catch(() => undefined);
              }

              const pending: PendingFile = {
                filePath: targetPath,
                sourceName,
                sha256,
                asset: null,
              };
              pendingFiles.push(pending);

              let copiedMedia: InspectedMedia;
              let video: FlaNativeVideoProbe | undefined;
              try {
                await this.faults.afterFileRegistered?.(pending);
                if (!transferred && !(await matchesSelection())) throw new SelectedSourceChangedError();
                copiedMedia = await this.inspectionService.inspect(
                  targetPath,
                  inspected.mimeType,
                );
                const copiedHash = copiedMedia.kind === 'image' && this.imageProofs
                  ? await this.imageProofs.verify(baseProject.id, targetPath, sha256, this.hashService, false)
                  : (await this.hashService.hashFile(targetPath)).hex;
                if (copiedHash !== sha256) {
                  throw new Error('Copied content differs from the captured import source.');
                }
                if (copiedMedia.kind === 'video') {
                  if (!this.videoProbe || completion) throw new Error('Reference video import is unavailable in this operation.');
                  video = await this.videoProbe.probeReferenceVideo(targetPath, referenceRange);
                  if ((await this.hashService.hashFile(targetPath)).hex !== sha256) {
                    throw new Error('Reference media changed during frame inspection.');
                  }
                }

              } catch (error) {
                // The atomic Genesis operation must verify ownership and clear
                // all its files together, including a failed post-copy check.
                if (completion) throw new Error('替身图片复制后校验失败。', { cause: error });
                await this.fileSystem.rollbackImportedFile(targetPath);
                removePendingFile(pendingFiles, targetPath);
                if (await sourceChangedAfterCopyFailure(error)) {
                  results.push(sourceChanged());
                  continue;
                }
                results.push({
                  sourceName,
                  status: 'failed',
                  sha256,
                  asset: null,
                  duplicateOfAssetId: null,
                  code: 'ASSET_IMPORT_COPY_FAILED',
                  message: `“${sourceName}”复制后的内容校验失败，未写入项目。`,
                });
                continue;
              }

              // Probe only owned, verified copies. Duration analysis must not turn an
              // otherwise valid import into a failure when the media tool is unavailable.
              let durationMs = copiedMedia.pcmDurationMs ??
                (copiedMedia.kind === 'audio' ? this.knownAudioDurationMs?.(sha256) : undefined);
              if (copiedMedia.kind === 'audio' && durationMs === undefined && this.audioProbe) {
                audioProbeSignal ??= AbortSignal.timeout(IMPORT_AUDIO_PROBE_BUDGET_MS);
                if (!audioProbeSignal.aborted) {
                  try {
                    const timing = await this.audioProbe.probeAudioFile(targetPath, audioProbeSignal);
                    // Persist an integer limit that a formal audio cut can safely reach.
                    // Rounding up even a fraction of a millisecond exceeds frozen media.
                    const measuredMs = Math.floor(timing.durationSeconds * 1_000);
                    if (Number.isSafeInteger(measuredMs) && measuredMs > 0) durationMs = measuredMs;
                  } catch {
                    // The existing metadata refresh can retry without copying any bytes.
                  }
                }
              }
              const created = this.createAsset(
                copiedMedia,
                sourceName,
                targetFileName,
                sha256,
                durationMs,
                derivedOriginFormat,
                video,
              );
              const asset: Asset = extract && created.kind !== 'video' ? { ...created, videoExtract: extract.source }
                : origin && created.kind === 'image' ? { ...created, importedImageOrigin: origin } : created;
              results.push({
                sourceName,
                status: 'imported',
                sha256,
                asset,
                duplicateOfAssetId: null,
                code: null,
                message: `已导入“${sourceName}”。`,
              });
              if (identity) this.preparedIds.set(identity, asset.id);
              pending.asset = asset;
              duplicateLookup.register(duplicateKey, asset);
              occupiedNames.add(targetFileName.toLowerCase());
            }

            assertActive();
            if (pendingFiles.length === 0 && !aliases.length && !repaired.size &&
                (!completion || (extract?.assetOnly && results.length === 1 && results[0]?.status === 'duplicate'))) {
              return {
                project: baseProject,
                baseRevision: request.baseRevision,
                savedRevision: request.baseRevision,
                projectChanged: false,
                results: correlate(),
              };
            }

            await this.faults.beforeProjectBuild?.(pendingFiles);
            const importedAssets = pendingFiles.map(({ asset }) => {
              if (!asset) {
                throw new Error(
                  'A copied asset reached project construction without a model record.',
                );
              }
              return asset;
            });
            const withAssets = {
              ...baseProject,
              assets: [...baseProject.assets.map(asset => repaired.get(asset.id) ?? asset), ...importedAssets, ...aliases],
              updatedAt: this.now().toISOString(),
            };
            // transaction.save validates the final project before publishing.
            const nextProject = completion
              ? ProjectSchema.parse(await completion.apply(ProjectSchema.parse(withAssets), results))
              : withAssets;
            const savedRevision = request.baseRevision + 1;
            const savedResult = (project: Project) => {
              pendingFiles.length = 0;
              for (const result of results) {
                const asset = result.asset && repaired.get(result.asset.id);
                if (asset) {
                  result.asset = asset;
                  result.message = `已复用“${asset.name}”并补回时长。`;
                }
              }
              return { project, baseRevision: request.baseRevision, savedRevision, projectChanged: true, results: correlate() };
            };
            assertActive();
            try {
              const savedDocument = await transaction.save(
                nextProject,
                savedRevision,
                expectedInstance !== undefined ? assertActive : undefined,
              );
              return savedResult(savedDocument.project);
            } catch (error) {
              // The formal Project owner may have published before an error
              // was reported. Check actual disk state under the same lock.
              const onDisk = await this.projectService.openReadOnly(transaction.projectRoot).catch(() => null);
              if (onDisk && projectsEqual(onDisk.project, nextProject)) {
                if (completion && !completion.settleRecoveredSave(onDisk.project))
                  throw deferRecovery(error, nextProject);
                return savedResult(onDisk.project);
              }
              if (!onDisk || !projectsEqual(onDisk.project, diskProject)) {
                if (completion) throw deferRecovery(error, nextProject);
                // Unknown save outcome is not evidence that the copied files
                // are unreferenced. Preserve them until the Project is checked.
                throw new AssetImportServiceError('ASSET_IMPORT_ROLLBACK_FAILED', transaction.projectRoot,
                  '无法确认素材导入的保存结果，已保留本次文件，请先核对工程。', { cause: error });
              }
              if (completion) {
                const preserved = await rollbackCompositeFiles()
                  .catch(cleanupError => { throw deferRecovery(cleanupError, nextProject); });
                if (preserved) throw deferRecovery(error, nextProject);
              } else {
                await this.rollbackPendingFiles(transaction.projectRoot, pendingFiles, error);
              }
              const rolledBackIds = new Set(pendingFiles.flatMap(file => file.asset ? [file.asset.id] : []));
              for (const [index, result] of results.entries()) {
                // A later input may have reused an asset written by this very
                // batch. Its formal identity did not survive the failed save.
                if (!result.asset || !rolledBackIds.has(result.asset.id)) continue;
                results[index] = {
                  sourceName: result.sourceName,
                  status: 'failed',
                  sha256: result.sha256,
                  asset: null,
                  duplicateOfAssetId: null,
                  code: 'ASSET_IMPORT_SAVE_FAILED',
                  message: '素材已回滚：项目保存失败，project.json 和 Asset 列表保持不变。',
                };
              }
              pendingFiles.length = 0;
              return {
                project: baseProject,
                baseRevision: request.baseRevision,
                savedRevision: request.baseRevision,
                projectChanged: false,
                results: correlate(),
              };
            }
          } catch (error) {
            if (error instanceof AssetImportSaveUncertain) throw error;
            if (completion && (pendingFiles.length > 0 || copyResidues.size > 0)) {
              // Retry even when the failed copy never reached pendingFiles.
              // Reconciliation retains the operation and re-reads the disk.
              if (copyResidues.size > 0) throw deferRecovery(error);
              const preserved = await rollbackCompositeFiles().catch(cleanupError => { throw deferRecovery(cleanupError); });
              if (preserved) throw deferRecovery(error);
            } else if (error instanceof AssetImportServiceError && error.code === 'ASSET_IMPORT_ROLLBACK_FAILED') {
              throw error;
            } else if (pendingFiles.length > 0) {
              await this.rollbackPendingFiles(transaction.projectRoot, pendingFiles, error);
            }
            throw error;
          }
        },
      );
    } catch (error) {
      if (error instanceof AssetImportServiceError || error instanceof AssetImportSaveUncertain) throw error;
      throw new AssetImportServiceError(
        'ASSET_IMPORT_OPERATION_FAILED',
        request.projectRoot,
        `Asset import failed for ${request.projectRoot}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }

  private sourceChanged(sourceName: string): AssetImportResult {
    return { sourceName, status: 'failed', sha256: null, asset: null, duplicateOfAssetId: null,
      code: 'ASSET_IMPORT_SOURCE_CHANGED', message: `“${sourceName}”已变化，请重新选中素材后导入。` };
  }

  private hashFailure(sourceName: string): AssetImportResult {
    return { sourceName, status: 'failed', sha256: null, asset: null, duplicateOfAssetId: null,
      code: 'ASSET_IMPORT_SOURCE_UNREADABLE', message: `无法读取“${sourceName}”进行 SHA-256 校验。` };
  }

  private async prepareSource(candidate: AssetImportCandidate): Promise<PreparedAssetSource> {
    const sourceName = this.sourceName(candidate.sourcePath);
    const expected = candidate.expectedSourceVersion;
    if (expected && !await matchesSelectedSource(candidate.sourcePath, expected))
      return { failure: this.sourceChanged(sourceName) };
    let canonicalPath: string;
    let version: string;
    try {
      canonicalPath = await realpath(candidate.sourcePath);
      const stats = await lstat(canonicalPath, { bigint: true });
      if (!stats.isFile()) throw Error('Not a regular file.');
      version = expected ?? selectedSourceVersion(stats);
    } catch {
      return { failure: expected ? this.sourceChanged(sourceName) : this.inspectionFailure(sourceName,
        new MediaInspectionError('ASSET_IMPORT_SOURCE_UNREADABLE', `无法读取“${sourceName}”。`)) };
    }
    const current = async () => {
      try {
        return (candidate.sourcePath === canonicalPath || await realpath(candidate.sourcePath) === canonicalPath) &&
          await matchesSelectedSource(canonicalPath, version);
      } catch { return false; }
    };
    let inspected: InspectedMedia;
    try {
      // Inspect the declared filename (including its extension) just as the
      // legacy path did; the pinned canonical source is used for byte reads.
      inspected = await this.inspectionService.inspectForImport(candidate.sourcePath, candidate.declaredMimeType);
    } catch (error) {
      return { failure: await current() ? this.inspectionFailure(sourceName, error) : this.sourceChanged(sourceName) };
    }
    if (candidate.referenceRange && inspected.kind !== 'video') return { failure: this.inspectionFailure(sourceName,
      new MediaInspectionError('ASSET_IMPORT_UNSUPPORTED_TYPE', '仅视频与 GIF 支持参考选段。')) };
    try {
      // Main's private compile lane already verified this staged digest on
      // close. Both the installed copy and duplicate adoption verify again.
      const preparedDigest = this.transferPrepared && expected ? splitSelectedSourceVersion(expected).digest : undefined;
      const sha256 = preparedDigest ?? (await this.hashService.hashFile(canonicalPath, undefined, version)).hex;
      if (!await current()) throw new SelectedSourceChangedError();
      const recheckDigest = async () => {
        if (!await current() ||
            (await this.hashService.hashFile(canonicalPath, undefined, version)).hex !== sha256 ||
            !await current()) throw new SelectedSourceChangedError();
      };
      return { inspected, sha256, canonicalPath, current, recheckDigest };
    } catch (error) {
      return { failure: error instanceof SelectedSourceChangedError || !await current()
        ? this.sourceChanged(sourceName) : this.hashFailure(sourceName) };
    }
  }

  private currentRevisionSnapshot(
    projectRoot: string,
  ): AssetImportRevisionSnapshot {
    const snapshot = this.getCurrentProjectSnapshot(projectRoot);
    if (!snapshot) {
      throw new AssetImportServiceError(
        'ASSET_IMPORT_STALE_REVISION',
        projectRoot,
        `Main has no active revision for ${projectRoot}. Reopen the project and retry the import.`,
      );
    }
    const project = this.trustedSnapshots ? snapshot.project : ProjectSchema.parse(snapshot.project);
    if (!Number.isInteger(snapshot.revision) || snapshot.revision < 0) {
      throw new AssetImportServiceError(
        'ASSET_IMPORT_PROJECT_INVALID',
        projectRoot,
        `Main has an invalid project revision for ${projectRoot}.`,
      );
    }
    return { project, revision: snapshot.revision, openInstanceId: snapshot.openInstanceId };
  }

  private assertCurrentRevision(
    projectRoot: string,
    requestProject: Project,
    baseRevision: number,
  ): AssetImportRevisionSnapshot {
    const current = this.currentRevisionSnapshot(projectRoot);
    if (current.project.id !== requestProject.id) {
      throw new AssetImportServiceError(
        'ASSET_IMPORT_PROJECT_MISMATCH',
        projectRoot,
        `Cannot import assets: Main tracks a different project identity at ${projectRoot}.`,
      );
    }
    if (
      baseRevision !== current.revision ||
      !projectsEqual(requestProject, current.project)
    ) {
      throw new AssetImportServiceError(
        'ASSET_IMPORT_STALE_REVISION',
        projectRoot,
        `Asset import revision ${baseRevision} is stale; Main currently has revision ${current.revision}. Refresh the project snapshot and retry.`,
        {
          currentProject: current.project,
          currentRevision: current.revision,
        },
      );
    }
    return current;
  }

  /** Lazily verifies on-disk hashes only for existing assets whose stored
   * `sha256` matches an incoming candidate (or legacy assets without a stored
   * hash), avoiding O(total existing asset bytes) full-disk re-hashing on every
   * import while preserving exact corruption/deletion detection. */
  private createExistingDuplicateLookup(
    projectRoot: string,
    assets: Asset[],
    projectId: string,
    sourceProjectId?: string,
  ): {
    find(candidateSha256: string, duplicateKey: string): Promise<Asset | undefined>;
    register(duplicateKey: string, asset: Asset): void;
  } {
    const assetsDir = path.resolve(projectRoot, 'assets');
    const assetsRoot = `${assetsDir}${path.sep}`;
    const byStoredHash = new Map<string, Asset[]>();
    const unhashed: Asset[] = [];
    for (const asset of assets) {
      const assetPath = path.resolve(projectRoot, asset.relativePath);
      if (
        assetPath !== assetsDir &&
        !assetPath.toLowerCase().startsWith(assetsRoot.toLowerCase())
      ) {
        continue;
      }
      if (asset.sha256) {
        const bucket = byStoredHash.get(asset.sha256);
        if (bucket) bucket.push(asset);
        else byStoredHash.set(asset.sha256, [asset]);
      } else {
        unhashed.push(asset);
      }
    }

    const verified = new Map<string, Asset>();
    const verifiedBuckets = new Set<string>();
    let verifiedUnhashed = false;

    const indexAssetOnDisk = async (asset: Asset): Promise<void> => {
      const assetPath = path.resolve(projectRoot, asset.relativePath);
      try {
        const sha256 = asset.kind === 'image' && asset.sha256 && this.imageProofs
          ? await this.imageProofs.verify(projectId, assetPath, asset.sha256, this.hashService, true)
          : (await this.hashService.hashFile(assetPath)).hex;
        // Video timing (including the selected window) is pinned to the verified bytes.
        // Changed or missing copies must not reuse that timing or masquerade as duplicates.
        if (asset.kind === 'video' && asset.sha256 !== sha256) return;
        const rawKey = assetDeduplicationKey(sha256, asset.kind,
          asset.kind === 'video' ? asset.videoTiming.referenceRange : undefined);
        const origin = sourceProjectId && asset.kind === 'image' && asset.sha256 === sha256
          ? imageSourceIdentity(sourceProjectId, asset, sha256) : undefined;
        if (sourceProjectId && !origin) return;
        const key = origin ? JSON.stringify([rawKey, origin.projectId, origin.assetId, origin.version]) : rawKey;
        if (asset.kind !== 'video' || !verified.has(key)) verified.set(key, asset);
      } catch {
        // A broken existing reference must not be treated as a duplicate.
      }
    };

    return {
      async find(candidateSha256: string, duplicateKey: string): Promise<Asset | undefined> {
        const hit = verified.get(duplicateKey);
        if (hit) return hit;
        if (!verifiedBuckets.has(candidateSha256)) {
          verifiedBuckets.add(candidateSha256);
          const bucket = byStoredHash.get(candidateSha256);
          if (bucket) {
            for (const asset of bucket) await indexAssetOnDisk(asset);
          }
        }
        const bucketHit = verified.get(duplicateKey);
        if (bucketHit) return bucketHit;
        if (!verifiedUnhashed && unhashed.length > 0) {
          verifiedUnhashed = true;
          for (const asset of unhashed) await indexAssetOnDisk(asset);
        }
        return verified.get(duplicateKey);
      },
      register(duplicateKey: string, asset: Asset): void {
        verified.set(duplicateKey, asset);
      },
    };
  }

  private async availableTargetName(
    projectRoot: string,
    preferredName: string,
    sha256: string,
    occupiedNames: Set<string>,
  ): Promise<string> {
    return allocateAssetTargetName(
      this.fileSystem,
      projectRoot,
      preferredName,
      sha256,
      occupiedNames,
    );
  }

  private createAsset(
    inspected: InspectedMedia,
    sourceName: string,
    targetFileName: string,
    sha256: string,
    durationMs?: number,
    derivedOriginFormat?: 'webp' | 'svg',
    video?: FlaNativeVideoProbe,
  ): Asset {
    const base = {
      id: this.createId(),
      name: assetDisplayName(sourceName),
      relativePath: `assets/${targetFileName}`,
      mimeType: inspected.mimeType,
      sha256,
    };
    if (inspected.kind === 'video' && video) {
      const durationMs = Math.ceil(video.durationSeconds * 1000 - 1e-8);
      return AssetSchema.parse({ ...base, kind: 'video', width: video.width, height: video.height, durationMs,
        videoTiming: {
          codec: video.codec, streamIndex: video.streamIndex, audioStreamIndex: video.audioStreamIndex,
          audioStartOffsetMs: video.audioStartOffsetMs, timeBase: video.timeBase, startTick: video.startTick,
          endTick: video.endTick, presentationTicks: video.presentationTicks, hasAudio: video.hasAudio,
          rotation: video.rotation, streamStartTick: video.streamStartTick, endTimingSource: video.endTimingSource,
          referenceRange: video.referenceRange, alphaMode: video.alphaMode,
        } });
    }
    return AssetSchema.parse(
      inspected.kind === 'image'
        ? {
            ...base,
            kind: 'image',
            width: inspected.width,
            height: inspected.height,
            usage: 'uncategorized',
            keywords: [],
            ...(derivedOriginFormat
              ? {
                  derivedSource: {
                    originalFormat: derivedOriginFormat,
                    origin: 'format-conversion' as const,
                    originalBasename: sourceName,
                  },
                }
              : {}),
          }
        : {
            ...base,
            kind: 'audio',
            ...(durationMs === undefined ? {} : { durationMs }),
          },
    );
  }

  private inspectionFailure(
    sourceName: string,
    error: unknown,
  ): AssetImportResult {
    const normalized =
      error instanceof MediaInspectionError
        ? error
        : new MediaInspectionError(
            'ASSET_IMPORT_INVALID_CONTENT',
            `无法验证“${sourceName}”的真实媒体内容。`,
            { cause: error },
          );
    return {
      sourceName,
      status: 'rejected',
      sha256: null,
      asset: null,
      duplicateOfAssetId: null,
      code: normalized.code,
      message: normalized.code === 'ASSET_IMPORT_SOURCE_UNREADABLE' ? `无法读取“${sourceName}”。` : normalized.message,
    };
  }

  private async rollbackPendingFiles(
    projectRoot: string,
    pendingFiles: readonly PendingFile[],
    cause: unknown,
  ): Promise<void> {
    const failures: Array<{ path: string; error: unknown }> = [];
    for (const pending of pendingFiles) {
      try {
        await this.fileSystem.rollbackImportedFile(pending.filePath);
      } catch (error) {
        failures.push({ path: pending.filePath, error });
      }
    }
    if (failures.length > 0) {
      const residualPaths = failures.map(({ path: filePath }) => filePath);
      throw new AssetImportServiceError(
        'ASSET_IMPORT_ROLLBACK_FAILED',
        projectRoot,
        `Asset import rollback failed; manual cleanup is required for: ${residualPaths.join(', ')}`,
        {
          cause,
          residualPaths,
        },
      );
    }
  }

  private sourceName(sourcePath: string): string {
    return safeUtf16Slice(
      path.basename(sourcePath).trim() || 'unnamed asset',
      260,
    );
  }
}

export { assetDisplayName, sanitizeAssetFileName };

/**
 * The deterministic collision policy shared by ordinary Asset import and the
 * FLA byte-backed batch.  Keeping this in the existing Asset import module
 * prevents the FLA path from inventing a second filename policy.
 */
export async function allocateAssetTargetName(
  fileSystem: AssetImportFileSystemService,
  projectRoot: string,
  preferredName: string,
  sha256: string,
  occupiedNames: ReadonlySet<string>,
): Promise<string> {
  if (
    !occupiedNames.has(preferredName.toLowerCase()) &&
    !(await fileSystem.fileExists(
      fileSystem.assetPath(projectRoot, preferredName),
    ))
  ) {
    return preferredName;
  }
  const extension = path.extname(preferredName);
  const stem = path.basename(preferredName, extension);
  const hashSuffix = sha256.slice(0, 8);
  for (let counter = 1; counter <= 10_000; counter += 1) {
    const suffix = counter === 1 ? hashSuffix : `${hashSuffix}-${counter}`;
    const candidate = `${stem}-${suffix}${extension}`;
    if (
      !occupiedNames.has(candidate.toLowerCase()) &&
      !(await fileSystem.fileExists(
        fileSystem.assetPath(projectRoot, candidate),
      ))
    ) {
      return candidate;
    }
  }
  throw new Error(`Could not allocate a safe target for ${preferredName}.`);
}

function projectsEqual(left: Project, right: Project): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function removePendingFile(
  pendingFiles: PendingFile[],
  filePath: string,
): void {
  const index = pendingFiles.findIndex(
    (pending) => pending.filePath === filePath,
  );
  if (index >= 0) pendingFiles.splice(index, 1);
}
