import type { SeriesAudioBus } from '../../shared/series-audio-delivery';
import { stableReceiptJson } from '../../domain/scene/stable-receipt-json';
import { actorOutput, projectActorDelivery } from '../../shared/actor-delivery';
import { projectEditorialPresentation } from '../../domain/services/EditorialPresentationService';
import { formatEditorialSupportMessage, inspectEditorialRangeSupport } from '../../shared/rehearsal-editorial-observation';
import { exportFrameIndexAtOrAfter } from '../../domain/timeline/frame-grid';
import { selectEditorialAudioBus, selectExportAudioGroups } from '../../domain/selectors/editorialMix';
import { editorialView } from '../../domain/selectors/editorialClock';
import { projectCompositionExport } from '../../shared/composition-export';
import { createHash, randomUUID } from 'node:crypto';
import type { ProductionCheck, ExportReuseEstimate } from '../../shared/export-production-check';
import { inspectProduction, installedFamilies, outputSpace } from './export-production-check';
import {
  lstat,
  open,
  readFile,
  realpath,
  stat,
  unlink,
} from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { DEFAULT_EXPORT_OUTPUT_CONFIGURATION, configureFormalOutput, freezeVideoOutputProfile, withPresentationViewport, type ExportVideoFormat } from '../../shared/export-output-profile';
import {
  ProjectSchema,
  type Asset,
  type Project,
} from '../../domain';
import {
  collectExportPreparationMedia,
  type ExportMediaAdvisory,
  evaluateExportPreparationBudget,
  evaluateExportPreparationSupport,
} from '../../domain/export-preparation';
import {
  EXPORT_PREPARATION_MAX_ASSETS,
  EXPORT_WORKBENCH_RESOURCE_BOUNDS,
  EXPORT_PREPARATION_RENDER_SETTINGS,
  EXPORT_PREPARATION_SUPPORT_PROFILE,
  EXPORT_PREPARATION_WINDOWS_FORMAL_OUTPUT_MAX_PATH_CHARACTERS,
  ExportPreparationCandidateSchema,
  ExportPreparationRequestSchema,
  type ExportOutputTargetIdentity,
  type ExportPreparationCandidate,
  type ExportPreparationIssue,
  type ExportPreparationMediaManifestEntry,
  type ExportPreparationRequest,
  type ExportPreparationResponse,
  type ExportPreparationSelectOutputRequest,
  type ExportPreparationSelectOutputResponse,
  type PngSequenceOptions,
} from '../../shared/export-preparation-types';
import { formalFrameCount, planPngSequenceFrames, resolveExportScope } from '../../shared/export-types';
import {
  AssetCanvasImageService,
} from './AssetCanvasImageService';
import {
  AssetPreviewAudioService,
} from './AssetPreviewAudioService';
import {
  FormalOutputPathTooLongError,
  isWithinWindowsFormalExportPathLimit,
  isWithinWindowsFormalSequencePathLimit,
} from './FileSystemService';
import {
  ExportPreparationFileStore,
  NodeExportPreparationFileStore,
  restoreFrozenAssetFile,
  type ExportPreparationCleanupFailure,
} from './ExportPreparationFileStore';
import { SEGMENT_CACHE_BYTES, segmentReadBatchSize } from './export-cache-budget';
import { isInsideDirectory, resolveProjectAssetPath } from './project-asset-path';

export interface TrackedProjectSnapshot {
  project: Project;
  revision: number;
  dirty: boolean;
  openInstanceId: number | null;
}

export interface ExportPreparationMediaReader {
  getByteLength(projectRoot: string, asset: Asset): Promise<number>;
  read(
    projectRoot: string,
    project: Project,
    asset: Asset,
  ): Promise<{ bytes: Uint8Array; mimeType: string }>;
}

export interface ExportPreparationServiceOptions {
  /** Internal preview-only selection keeps the same clock as the formal audio mix. */
  preserveEditorialRangeForObservation?: true;
  estimateReuse?: (candidate: ExportPreparationCandidate, signal: AbortSignal) => Promise<ExportReuseEstimate>;
  getCurrentProjectSnapshot: (
    projectRoot: string,
  ) => TrackedProjectSnapshot | null;
  /** Main may lend the immutable drawing tree for internal checks only. */
  borrowForComparison?: (projectRoot: string) => TrackedProjectSnapshot | null;
  validateVideoOutput?: (format: import('../../shared/export-output-profile').ExportVideoFormat,
    output: import('../../shared/export-output-profile').ExportOutputConfiguration) => Promise<void>;
  assertFormalOutputLocation?: (outputPath: string) => Promise<void>;
  fileStore?: ExportPreparationFileStore;
  mediaReader?: ExportPreparationMediaReader;
  now?: () => Date;
}

interface OutputSelection {
  selectionId: string;
  projectRoot: string;
  projectId: string;
  openInstanceId: number;
  targetPath: string;
  fileName: string;
  overwriteApproved: boolean;
  targetIdentity: ExportOutputTargetIdentity | null;
  pngSequence?: PngSequenceOptions;
  videoFormat?: ExportVideoFormat;
}

interface ActivePreparation {
  attemptId: string;
  controller: AbortController;
  snapshotId: string;
  completion: Promise<void>;
  settle(): void;
}

interface StoredCandidate {
  candidate: ExportPreparationCandidate;
  sourceSignature?: string;
  admittedAgainst?: { revision: number; dirty: boolean };
  invalid?: boolean;
  retryExpiresAt: number;
  expiryTimer?: ReturnType<typeof setTimeout>;
}

interface PendingCandidateCleanup {
  candidate: ExportPreparationCandidate;
  attempts: number;
  explicitRecoveryAttempts: number;
  lastError: string;
  retryTimer?: ReturnType<typeof setTimeout>;
  inFlight?: Promise<boolean>;
}

const EXPORT_RETRY_RETENTION_MS = 30 * 60 * 1_000;
const MAX_RETAINED_EXPORT_CANDIDATES = 2;
const MAX_CANDIDATE_CLEANUP_ATTEMPTS = 4;
const CANDIDATE_CLEANUP_RETRY_DELAYS_MS = [250, 1_000, 4_000] as const;

type FrozenMediaContent =
  | { bytes: Uint8Array<ArrayBuffer>; readBytes?: never }
  | { bytes?: never; readBytes(): Promise<Uint8Array<ArrayBuffer>> };

export type FrozenExportMedia =
  | { assetId: string; kind: 'image'; mimeType: 'image/png' | 'image/jpeg' | 'image/svg+xml'; bytes: Uint8Array<ArrayBuffer> }
  | ({ assetId: string; kind: 'audio'; mimeType: 'audio/mpeg' | 'audio/wav' } & FrozenMediaContent)
  | ({ assetId: string; kind: 'video'; mimeType: 'video/mp4' | 'video/quicktime' | 'video/webm'; verifiedOnRead?: string } & FrozenMediaContent);

export async function readFrozenMediaBytes(media: { bytes?: Uint8Array; readBytes?(): Promise<Uint8Array> }): Promise<Uint8Array> {
  const bytes = media.bytes ?? await media.readBytes?.();
  if (!bytes) throw new Error('FROZEN_MEDIA_UNAVAILABLE');
  return bytes;
}

export interface FrozenExportInput {
  /** Main-only, after a private warm-up or sealed queue ticket passes frozen input checks. */
  allowFrozenDraftReuse?: true;
  /** Main-only journal in the existing protected queue snapshot. No paths from disk. */
  segmentReceipt?: {
    load(): Promise<Record<string, string>>;
    append(group: Record<string, string>): Promise<void>;
  };
  /** Private automatic-follow PNG capture. Does not change the full output rectangle. */
  followObservation?: true;
  /** Private to live observation. No paths, rights or pixels cross the public export API. */
  observationBatch?: {
    pngs: ReadonlyMap<number, Uint8Array>;
    onPng?(frameIndex: number, bytes: Uint8Array): void;
    onDirectComplete(localShot: boolean): void;
  };
  candidate: ExportPreparationCandidate;
  media: FrozenExportMedia[];
}

/** Both a current export and a previously accepted queue item must recheck
 * their actual frozen media and the exact original output selection. */
export async function readVerifiedExportMedia(candidate: ExportPreparationCandidate,
  store: Pick<ExportPreparationFileStore, 'readAsset' | 'getOwnedPath'>, invalidate?: () => void,
  reader?: ExportPreparationMediaReader): Promise<FrozenExportMedia[]> {
  const { snapshotId } = candidate;
  if (!store.readAsset && candidate.mediaManifest.length > 0) {
    throw new Error('FROZEN_MEDIA_UNAVAILABLE');
  }
  const media: FrozenExportMedia[] = new Array(candidate.mediaManifest.length);
  const lazy = 'fit' in candidate.renderSettings;
  const concurrency = Math.min(8, Math.max(1, candidate.mediaManifest.length));
  let cursor = 0;
  let failure: { error: unknown } | undefined;
  const runWorker = async () => {
    while (!failure && cursor < candidate.mediaManifest.length) {
      const idx = cursor++;
      const entry = candidate.mediaManifest[idx]!;
      const readBytes = async (): Promise<Uint8Array<ArrayBuffer>> => {
        try {
          const bytes = await store.readAsset?.(snapshotId, entry.contentHandleId, entry.mimeType);
          if (!bytes) throw new Error('FROZEN_MEDIA_UNAVAILABLE');
          const verified = reader instanceof MainProjectAssetReader && reader.read === MainProjectAssetReader.prototype.read &&
            reader.matchesFrozenImage(candidate.projectRoot, candidate.project, entry, bytes);
          if (bytes.byteLength !== entry.byteLength || (!verified && createHash('sha256').update(bytes).digest('hex') !== entry.sha256)) {
            throw new Error('FROZEN_MEDIA_CHANGED');
          }
          return bytes;
        } catch (error) {
          const directory = store.getOwnedPath?.(snapshotId);
          const asset = candidate.project.assets.find(item => item.id === entry.assetId);
          if (directory && asset?.sha256 === entry.sha256 && asset.relativePath === entry.sourceRelativePath &&
              asset.kind === entry.kind && asset.mimeType === entry.mimeType) {
            const restored = await restoreFrozenAssetFile(directory, candidate.projectRoot, entry).catch(() => undefined);
            if (restored) return restored;
          }
          invalidate?.();
          if (error instanceof Error && error.message.startsWith('FROZEN_MEDIA_')) throw error;
          throw new Error('FROZEN_MEDIA_UNAVAILABLE', { cause: error });
        }
      };
      const meta = { assetId: entry.assetId };
      if (entry.kind === 'image' && (entry.mimeType === 'image/png' || entry.mimeType === 'image/jpeg' || entry.mimeType === 'image/svg+xml')) {
        media[idx] = { ...meta, kind: 'image', mimeType: entry.mimeType, bytes: await readBytes() };
      } else if (entry.kind === 'video' && (entry.mimeType === 'video/mp4' || entry.mimeType === 'video/quicktime' || entry.mimeType === 'video/webm')) {
        media[idx] = { ...meta, kind: 'video', mimeType: entry.mimeType, ...(lazy
          ? { readBytes, verifiedOnRead: entry.sha256 } : { bytes: await readBytes() }) };
      } else if (entry.kind === 'audio' && (entry.mimeType === 'audio/mpeg' || entry.mimeType === 'audio/wav')) {
        media[idx] = { ...meta, kind: 'audio', mimeType: entry.mimeType, ...(lazy ? { readBytes } : { bytes: await readBytes() }) };
      } else {
        throw new Error('FROZEN_MEDIA_CHANGED');
      }
    }
  };
  // Snapshot cleanup may start as soon as this rejects. Let in-flight reads and
  // repairs settle first, without dispatching more work after the first failure.
  await Promise.all(Array.from({ length: concurrency }, () => runWorker().catch(error => { failure ??= { error }; })));
  if (failure) throw failure.error;
  return media;
}

export async function assertFrozenOutputUnchanged(candidate: ExportPreparationCandidate): Promise<void> {
  const expected: OutputSelection = {
    selectionId: candidate.outputIntent.selectionId,
    projectRoot: candidate.projectRoot,
    projectId: candidate.projectId,
    openInstanceId: candidate.openInstanceId,
    targetPath: candidate.outputIntent.targetPath,
    fileName: candidate.outputIntent.fileName,
    overwriteApproved: candidate.outputIntent.overwriteApproved,
    targetIdentity: candidate.outputIntent.targetIdentity,
  };
  let current: CapturedTarget;
  try {
    current = await captureTargetIdentity(candidate.outputIntent.targetPath, Boolean(candidate.pngSequence));
  } catch {
    throw new Error('OUTPUT_TARGET_CHANGED');
  }
  if (!sameTarget(expected, current)) throw new Error('OUTPUT_TARGET_CHANGED');
}

/** Small native files share the existing bounded segment I/O allowance.
 * Drain the group before reporting errors or cleaning a cancelled snapshot,
 * and expose results in authored order regardless of completion order. */
async function* preparationReads<T, R>(entries: readonly T[], parallel: boolean,
  read: (entry: T) => Promise<R>, size?: (entry: T) => number) {
  const limit = parallel ? segmentReadBatchSize() : 1;
  for (let from = 0; from < entries.length;) {
    let end = from + 1;
    if (!size || size(entries[from]!) <= SEGMENT_CACHE_BYTES) {
      while (end < entries.length && end - from < limit && (!size || size(entries[end]!) <= SEGMENT_CACHE_BYTES)) end++;
    }
    const batch = entries.slice(from, end);
    const settled = await Promise.allSettled(batch.map(read));
    for (const [i, result] of settled.entries()) yield [batch[i]!, result] as const;
    from = end;
  }
}

class PreparationCancelledError extends Error {}

// Only a result object produced by this exact fresh Main read carries a
// proof. Injected readers and cached/wrapped reads are still hashed by freeze.
type MainReadResult = Awaited<ReturnType<ExportPreparationMediaReader['read']>>;
const freshVerifiedDigests = new WeakMap<MainReadResult, string>();
function mainReadResult(bytes: Uint8Array, mimeType: string, digest: string | undefined): MainReadResult {
  const result = { bytes, mimeType };
  if (digest) freshVerifiedDigests.set(result, digest);
  return result;
}

export class MainProjectAssetReader implements ExportPreparationMediaReader {
  private scope?: { projectRoot: string; projectId: string; budget: number };
  private readonly frozen = new Map<string, MainReadResult>();
  private readonly frozenPaths = new Set<string>();
  hasFrozenImage(relativePath: string) { return this.frozenPaths.has(relativePath); }
  matchesFrozenImage(root: string, project: Project, entry: ExportPreparationMediaManifestEntry, bytes: Uint8Array) {
    if (!this.scope || this.scope.projectId !== project.id || entry.kind !== 'image') return false;
    const asset = project.assets.find(item => item.id === entry.assetId);
    if (!asset || asset.sha256 !== entry.sha256 || asset.relativePath !== entry.sourceRelativePath ||
      asset.mimeType !== entry.mimeType) return false;
    const key = this.taskKey(root, asset);
    const frozen = key && this.frozen.get(key);
    return !!frozen && Buffer.from(frozen.bytes.buffer, frozen.bytes.byteOffset, frozen.bytes.byteLength).equals(bytes);
  }
  private diskReads = 0;
  private hits = 0;

  static createTaskScoped(scope: {projectRoot: string; projectId: string}, budget = 32 * 1024 ** 2) {
    const reader = new MainProjectAssetReader();
    reader.scope = { ...scope, budget };
    return reader;
  }

  stats() { return { diskReads: this.diskReads, hits: this.hits, verifiedEntries: this.frozen.size }; }
  dispose() { this.scope = undefined; this.frozen.clear(); this.frozenPaths.clear(); }

  private taskKey(root: string, asset: Asset) {
    return this.scope && this.scope.projectRoot === root && asset.sha256 && asset.kind === 'image'
      ? JSON.stringify([asset.id, asset.relativePath, asset.sha256, asset.mimeType, asset.width, asset.height])
      : undefined;
  }

  // This reader is only called after Main has validated the exact preparation
  // snapshot. Preserve file/metadata/hash checks without re-parsing the entire
  // Project once for every image and every bound recording.
  private readonly images = new AssetCanvasImageService({ getCurrentProjectSnapshot: () => null });
  private readonly audio = new AssetPreviewAudioService({ getCurrentProjectSnapshot: () => null });

  async getByteLength(projectRoot: string, asset: Asset): Promise<number> {
    const key = this.taskKey(projectRoot, asset);
    const prior = key && this.frozen.get(key);
    if (prior) return prior.bytes.byteLength;
    const sourcePath = await resolveProjectAssetPath(
      projectRoot,
      asset.relativePath,
      { preservePermissionErrors: true },
    );
    if (!sourcePath) throw new Error('The project asset source is unavailable.');
    const details = await stat(sourcePath, { bigint: true });
    if (!details.isFile() || details.size <= 0n) {
      throw new Error('The project asset is not a non-empty file.');
    }
    if (details.size > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error('The project asset size cannot be represented safely.');
    }
    return Number(details.size);
  }

  async read(
    projectRoot: string,
    project: Project,
    asset: Asset,
  ): Promise<{ bytes: Uint8Array; mimeType: string }> {
    if (asset.kind === 'image') {
      const key = this.scope?.projectId === project.id ? this.taskKey(projectRoot, asset) : undefined;
      const prior = key && this.frozen.get(key);
      if (prior) {
        this.hits++;
        return mainReadResult(Uint8Array.from(prior.bytes), prior.mimeType, asset.sha256);
      }
      this.diskReads++;
      const result = await this.images.readFromValidatedProject(project, {
        projectRoot,
        assetId: asset.id,
        sha256: asset.sha256,
      });
      if (!result.ok) throw new Error(result.error.message);
      if (key && this.scope && result.mimeType === asset.mimeType && result.bytes.byteLength <= this.scope.budget) {
        this.frozen.set(key, { bytes: Uint8Array.from(result.bytes), mimeType: result.mimeType });
        this.frozenPaths.add(asset.relativePath);
        this.scope.budget -= result.bytes.byteLength;
      }
      return mainReadResult(result.bytes, result.mimeType, asset.sha256);
    }

    if (asset.kind === 'video') {
      const fullPath = await resolveProjectAssetPath(projectRoot, asset.relativePath);
      if (!fullPath) {
        throw new Error(`Video asset "${asset.name}" path is missing or outside the project.`);
      }
      const bytes = new Uint8Array(await readFile(fullPath));
      if (asset.sha256) {
        const digest = createHash('sha256').update(bytes).digest('hex');
        if (digest !== asset.sha256) {
          throw new Error(`Video asset "${asset.name}" failed SHA-256 integrity verification.`);
        }
      }
      return mainReadResult(bytes, asset.mimeType, asset.sha256);
    }

    const result = await this.audio.readFromValidatedProject(project, {
      projectRoot,
      assetId: asset.id,
      sha256: asset.sha256,
    });
    if (!result.ok) throw new Error(result.error.message);
    return mainReadResult(result.bytes, result.mimeType, asset.sha256);
  }
}

type ReviewRequest = import('zod').infer<typeof import('../../shared/export-preparation-types').ReviewPinRequest>;

export class ExportPreparationService {
  // One recent screening, not an export grant. Main owns all bytes and rechecks
  // the live instance, current permissions and exact media on normal preparation.
  private screening?: { token: string; basis: ReviewRequest; project: Project; dirty: boolean; expires: number };

  pinReview(basis: ReviewRequest) {
    const live = this.currentProject(basis.projectRoot, 'owned');
    if (!live || live.openInstanceId !== basis.openInstanceId || live.revision !== basis.revision ||
      live.project.id !== basis.projectId || (basis.shotId && !live.project.shots.some(s => s.id === basis.shotId))) return null;
    const token = randomUUID();
    this.screening = { token, basis, project: live.project, dirty: live.dirty, expires: this.now().getTime() + EXPORT_RETRY_RETENTION_MS };
    return token;
  }

  private readonly fileStore: ExportPreparationFileStore;
  private readonly mediaReader: ExportPreparationMediaReader;
  private readonly now: () => Date;
  private selection: OutputSelection | null = null;
  private activePreparation: ActivePreparation | null = null;
  private readonly candidates = new Map<string, StoredCandidate>();
  private readonly pendingCandidateCleanups = new Map<
    string,
    PendingCandidateCleanup
  >();
  private readonly activeExportSnapshots = new Set<string>();
  private readonly usedAttemptIds = new Set<string>();
  private readonly diagnostics = new Map<string, string[]>();

  constructor(private readonly options: ExportPreparationServiceOptions) {
    this.fileStore =
      options.fileStore ?? new NodeExportPreparationFileStore();
    this.mediaReader = options.mediaReader ?? new MainProjectAssetReader();
    this.now = options.now ?? (() => new Date());
  }

  /** Only Main may turn an approved, unused native file choice into a
   * directory/prefix for independent actor jobs. Capture the live revision. */
  async consumeActorBatchSelection(selectionId: string, revision: number, format: 'webm' | 'gif' = 'webm') {
    const selection = this.selection;
    if (!selection || selection.selectionId !== selectionId || selection.videoFormat !== format || selection.pngSequence ||
        selection.targetIdentity || selection.overwriteApproved || this.activePreparation || this.activeExportSnapshots.size) throw new Error('OUTPUT_TARGET_CHANGED');
    const snapshot = this.currentProject(selection.projectRoot, 'owned');
    if (!snapshot || snapshot.openInstanceId !== selection.openInstanceId || snapshot.project.id !== selection.projectId ||
        snapshot.revision !== revision) throw new Error('PROJECT_SNAPSHOT_CHANGED');
    const target = await captureTargetIdentity(selection.targetPath, false);
    if (!sameTarget(selection, target) || this.selection !== selection ||
        await outputConflictsWithProject(selection, snapshot.project)) throw new Error('OUTPUT_TARGET_CHANGED');
    const current = this.currentProject(selection.projectRoot);
    if (!current || current.openInstanceId !== snapshot.openInstanceId || current.project.id !== snapshot.project.id ||
        current.revision !== revision || current.dirty !== snapshot.dirty || !projectsEqual(current.project, snapshot.project)) throw new Error('PROJECT_SNAPSHOT_CHANGED');
    // The path checks yielded above. A newer selection, cancellation,
    // preflight or active export must retain its own ownership.
    if (this.selection !== selection || this.activePreparation || this.activeExportSnapshots.size) throw new Error('OUTPUT_TARGET_CHANGED');
    this.selection = null;
    return { root: selection.projectRoot, outputPath: selection.targetPath, snapshot };
  }

  async selectOutput(
    request: ExportPreparationSelectOutputRequest,
    selectedPath: string | null,
    confirmReplace?: (canonicalPath: string) => Promise<boolean>,
    preservePendingSelection = false,
  ): Promise<ExportPreparationSelectOutputResponse> {
    await this.pruneExpiredCandidates();
    if (this.activeExportSnapshots.size > 0) {
      return {
        status: 'blocked',
        issue: {
          code: 'PREPARATION_BUSY',
          location: 'Export',
          problem: 'An export task is still active.',
          nextStep: 'Finish or cancel the current export before choosing another output.',
        },
      };
    }
    if (this.activePreparation) {
      return {
        status: 'blocked',
        issue: {
          code: 'PREPARATION_BUSY',
          location: '导出准备',
          problem: '已有一次工程检查正在进行。',
          nextStep: '等待当前检查结束后再选择输出位置。',
        },
      };
    }
    const overlappingSelection = (): ExportPreparationSelectOutputResponse => ({
      status: 'blocked',
      issue: {
        code: 'PREPARATION_BUSY',
        location: 'Export',
        problem: 'Another export already selected its output.',
        nextStep: 'Wait for the active preflight or cancel it before preparing a different export.',
      },
    });
    if (preservePendingSelection && this.selection) return overlappingSelection();
    this.selection = null;
    if (selectedPath === null) return { status: 'cancelled' };

    const current = this.currentProject(request.projectRoot);
    if (
      !current ||
      current.project.id !== request.projectId ||
      current.openInstanceId !== request.openInstanceId
    ) {
      return {
        status: 'blocked',
        issue: this.sessionChangedIssue(),
      };
    }
    if (
      process.platform === 'win32' &&
      (request.pngSequence
        ? !isWithinWindowsFormalSequencePathLimit(selectedPath, Boolean(request.pngSequence.spriteSheet), request.pngSequence.filePrefix)
        : !isWithinWindowsFormalExportPathLimit(selectedPath))
    ) {
      return {
        status: 'blocked',
        issue: this.outputPathTooLongIssue(),
      };
    }

    try {
      const videoFormat = request.videoFormat ?? 'mp4';
      if (!request.pngSequence && path.extname(selectedPath).toLowerCase() !== '.' + videoFormat) {
        return { status: 'blocked', issue: this.outputChangedIssue() };
      }
      const target = await captureTargetIdentity(selectedPath, Boolean(request.pngSequence));
      if (target.identity !== null && (request.pngSequence || !confirmReplace)) {
        return { status: 'blocked', issue: this.outputExistsIssue() };
      }
      try {
        if (!request.pngSequence) await this.options.assertFormalOutputLocation?.(target.canonicalPath);
      } catch (error) {
        return {
          status: 'blocked',
          issue:
            error instanceof FormalOutputPathTooLongError
              ? this.outputPathTooLongIssue()
              : isFilesystemPermissionError(error)
                ? this.outputLocationPermissionIssue()
              : this.outputLocationUnsupportedIssue(),
        };
      }
      const selectionId = randomUUID();
      const fileName = path.basename(target.canonicalPath);
      const selection: OutputSelection = {
        selectionId,
        projectRoot: path.resolve(request.projectRoot),
        projectId: request.projectId,
        openInstanceId: request.openInstanceId,
        targetPath: target.canonicalPath,
        fileName,
        overwriteApproved: false,
        targetIdentity: target.identity,
        pngSequence: request.pngSequence,
        videoFormat,
      };
      if (target.identity) {
        if (await outputConflictsWithProject(selection, current.project)) {
          return { status: 'blocked', issue: this.outputChangedIssue() };
        }
        if (!await confirmReplace!(target.canonicalPath)) return { status: 'cancelled' };
        const afterConfirmation = this.currentProject(request.projectRoot);
        if (afterConfirmation?.openInstanceId !== request.openInstanceId || afterConfirmation?.project.id !== request.projectId ||
            this.activePreparation || this.activeExportSnapshots.size > 0) {
          return { status: 'blocked', issue: this.sessionChangedIssue() };
        }
        if (!sameTarget(selection, await captureTargetIdentity(target.canonicalPath))) {
          return { status: 'blocked', issue: this.outputChangedIssue() };
        }
        selection.overwriteApproved = true;
      }
      if (request.snapshotId) {
        const stored = this.candidates.get(request.snapshotId);
        if (!stored) {
          return {
            status: 'blocked',
            issue: this.unavailableSnapshotIssue(),
          };
        }
        const candidate = stored.candidate;
        if (Boolean(candidate.pngSequence) !== Boolean(selection.pngSequence)) {
          return { status: 'blocked', issue: this.outputChangedIssue() };
        }
        if (!candidate.pngSequence && ('format' in candidate.renderSettings ? candidate.renderSettings.format : 'mp4') !== videoFormat) {
          return { status: 'blocked', issue: this.outputChangedIssue() };
        }
        if (
          candidate.projectRoot !== selection.projectRoot ||
          candidate.projectId !== selection.projectId ||
          candidate.openInstanceId !== selection.openInstanceId
        ) {
          return {
            status: 'blocked',
            issue: this.sessionChangedIssue(),
          };
        }
        if (await outputConflictsWithProject(selection, candidate.project)) {
          return {
            status: 'blocked',
            issue: this.outputChangedIssue(),
          };
        }
        stored.candidate = ExportPreparationCandidateSchema.parse({
          ...candidate,
          outputIntent: {
            selectionId,
            targetPath: selection.targetPath,
            fileName,
            overwriteApproved: selection.overwriteApproved,
            targetIdentity: target.identity,
          },
        }) as ExportPreparationCandidate;
        stored.retryExpiresAt = this.now().getTime() + EXPORT_RETRY_RETENTION_MS;
        this.scheduleCandidateExpiry(request.snapshotId);
      } else {
        if (preservePendingSelection && (this.selection || this.activePreparation || this.activeExportSnapshots.size)) {
          return overlappingSelection();
        }
        this.selection = selection;
      }
      return {
        status: 'selected',
        selectionId,
        fileName,
        overwriteApproved: selection.overwriteApproved,
      };
    } catch (error) {
      return {
        status: 'blocked',
        issue: isFilesystemPermissionError(error)
          ? this.outputLocationPermissionIssue()
          : {
              code: 'OUTPUT_TARGET_CHANGED',
              location: '输出位置',
              problem: safeTargetProblem(error),
              nextStep: '选择一个可写的 .mp4 输出位置后重试。',
            },
      };
    }
  }

  /** Re-authorize only the destination; leave the verified picture, audio and source revision untouched. */
  async retargetFrozen(candidate: ExportPreparationCandidate, targetPath: string): Promise<ExportPreparationCandidate> {
    const chosen = await this.selectOutput({
      projectRoot: candidate.projectRoot, projectId: candidate.projectId, projectName: candidate.projectName,
      openInstanceId: candidate.openInstanceId,
      ...(candidate.pngSequence ? { pngSequence: candidate.pngSequence } :
        { videoFormat: 'format' in candidate.renderSettings ? candidate.renderSettings.format as ExportVideoFormat : 'mp4' }),
    }, targetPath, undefined, true);
    const selection = this.selection;
    this.selection = null;
    if (chosen.status !== 'selected' || !selection || selection.selectionId !== chosen.selectionId)
      throw new Error(chosen.status === 'blocked' ? chosen.issue.code : 'SELECTION_CANCELLED');
    if (await outputConflictsWithProject(selection, candidate.project)) throw new Error('OUTPUT_TARGET_CHANGED');
    const next = ExportPreparationCandidateSchema.parse({ ...candidate, outputIntent: {
      selectionId: selection.selectionId, targetPath: selection.targetPath, fileName: selection.fileName,
      overwriteApproved: false, targetIdentity: selection.targetIdentity,
    } }) as ExportPreparationCandidate;
    await assertFrozenOutputUnchanged(next);
    return next;
  }

  async prepare(
    rawRequest: unknown,
    { audioBus, mutedRoles }: { audioBus?: SeriesAudioBus; mutedRoles?: ExportPreparationCandidate['mutedRoles'] } = {},
  ): Promise<ExportPreparationResponse> {
    const audioOnly = audioBus !== undefined;
    const startedAt = performance.now();
    const submittedAt = this.now().toISOString();
    const request = ExportPreparationRequestSchema.parse(
      rawRequest,
    ) as ExportPreparationRequest;
    if (
      this.activePreparation ||
      this.activeExportSnapshots.size > 0 ||
      this.usedAttemptIds.has(request.attemptId)
    ) {
      return this.block(
        request.attemptId,
        [
          {
            code: 'PREPARATION_BUSY',
            location: '导出准备',
            problem: '这次检查已开始，或另一次检查仍在进行。',
            nextStep: '等待当前检查结束，再重新选择输出位置。',
          },
        ],
        'duplicate or overlapping preparation request',
      );
    }

    const selection = this.selection;
    this.selection = null;
    if (!selection || selection.selectionId !== request.selectionId) {
      return this.block(
        request.attemptId,
        [
          {
            code: 'INVALID_PROJECT',
            location: '输出位置',
            problem: '输出位置已取消、已使用或已失效。',
            nextStep: '重新选择输出位置后检查工程。',
          },
        ],
        'output selection was missing or already consumed',
      );
    }
    this.usedAttemptIds.add(request.attemptId);
    this.trimUsedAttemptIds();

    if (
      selection.projectRoot !== path.resolve(request.projectRoot) ||
      selection.projectId !== request.projectId ||
      selection.openInstanceId !== request.openInstanceId
    ) {
      return this.block(
        request.attemptId,
        [this.sessionChangedIssue()],
        'output selection and renderer project identity differed',
      );
    }

    const tracked = this.currentProject(request.projectRoot);
    if (
      !tracked ||
      tracked.project.id !== request.projectId ||
      tracked.openInstanceId !== request.openInstanceId
    ) {
      return this.block(
        request.attemptId,
        [this.sessionChangedIssue()],
        'the requested project is no longer tracked by Main',
      );
    }

    const projectResult = ProjectSchema.safeParse(request.project);
    if (!projectResult.success) {
      const issues = projectResult.error.issues.slice(0, 200).map((item) => ({
        code: 'INVALID_PROJECT' as const,
        location: projectLocation(request.project, item.path),
        problem: '工程引用或时间范围无效。',
        nextStep: '检查指出的镜头或对象，修正后重新检查。',
      }));
      return this.block(
        request.attemptId,
        issues.length > 0
          ? issues
          : [
              {
                code: 'INVALID_PROJECT',
                location: '工程',
                problem: '工程数据无法通过当前工程校验。',
                nextStep: '修正工程数据后重新检查。',
              },
            ],
        projectResult.error.message,
      );
    }
    const liveProject = projectResult.data;
    const pin = request.reviewPin ? this.screening : undefined;
    if (request.reviewPin && (!pin || pin.token !== request.reviewPin || pin.expires <= this.now().getTime() ||
      pin.basis.projectRoot !== request.projectRoot || pin.basis.openInstanceId !== request.openInstanceId ||
      pin.basis.projectId !== request.projectId || pin.basis.cameraMode !== request.cameraMode ||
      request.actorDelivery || request.composition || selection.pngSequence || selection.videoFormat !== 'mp4' ||
      JSON.stringify(request.dialogueSilence ?? {}) !== JSON.stringify(pin.basis.dialogueSilence ?? {}) ||
      (pin.basis.shotId ? request.scope?.kind !== 'shot' || pin.basis.shotId !== request.scope.shotId
        : request.scope?.kind !== 'project') ||
      JSON.stringify(pin.project.partSourceEvidence) !== JSON.stringify(liveProject.partSourceEvidence))) {
      return this.block(request.attemptId, [this.projectChangedIssue()], 'Screening changed or expired; review again.');
    }
    const sourceProject = pin?.project ?? liveProject;
    if (sourceProject.id !== request.projectId) {
      return this.block(
        request.attemptId,
        [
          {
            code: 'INVALID_PROJECT',
            location: '工程',
            problem: '当前工程身份与输出位置选择时不一致。',
            nextStep: '重新打开工程并选择输出位置。',
          },
        ],
        'project id changed after output selection',
      );
    }
    if (
      tracked.revision !== request.revision ||
      tracked.dirty !== request.dirty ||
      !projectsEqual(tracked.project, liveProject)
    ) {
      return this.block(
        request.attemptId,
        [this.projectChangedIssue()],
        'renderer snapshot did not match Main current revision and Project',
      );
    }

    const pendingCleanupIdsBeforePrune = new Set(
      this.pendingCandidateCleanups.keys(),
    );
    await this.pruneExpiredCandidates();
    const hasSnapshotCapacity = await this.reserveCandidateSlot(
      pendingCleanupIdsBeforePrune,
    );
    if (!hasSnapshotCapacity) {
      return this.block(
        request.attemptId,
        [
          {
            code: 'PREPARATION_BUSY',
            location: '导出准备',
            problem: '旧导出临时文件还未清理，当前导出已安全停止。',
            nextStep:
              '请解除文件占用后重试导出；仍不能清理时，先解除占用再重启 Panda Stage。',
          },
        ],
        [...this.pendingCandidateCleanups.entries()]
          .map(([snapshotId, pending]) =>
            this.candidateCleanupDiagnostic(
              snapshotId,
              pending,
              pending.lastError || 'Cleanup remains pending.',
            ),
          )
          .join('\n'),
      );
    }
    const controller = new AbortController();
    const snapshotId = randomUUID();
    let settle!: () => void;
    const completion = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const active: ActivePreparation = {
      attemptId: request.attemptId,
      controller,
      snapshotId,
      completion,
      settle,
    };
    this.activePreparation = active;
    const diagnosticDetails: string[] = [];
    let snapshotDirectoryCreated = false;

    try {
      const actor = request.actorDelivery ? projectActorDelivery(sourceProject, request.actorDelivery) : undefined;
      if (actor && (request.composition || selection.pngSequence || (selection.videoFormat !== 'webm' && selection.videoFormat !== 'gif'))) throw new Error('角色透明交付仅支持 WebM 或 GIF。');
      if (actor && selection.videoFormat === 'gif' && actor.selection.audio) throw new Error('角色 GIF 不支持音轨。');
      const projection = request.composition ? projectCompositionExport(sourceProject, request.composition) : undefined;
      const wanted = actor?.scope ?? projection?.scope ?? request.scope;
      const presentation = wanted?.kind === 'sequence' && wanted.profileId
        ? projectEditorialPresentation(sourceProject, wanted.sequenceId, wanted.profileId) : undefined;
      const requestedScope = wanted?.kind === 'sequence' && presentation
        ? { ...wanted, profileId: undefined } : wanted;
      const editorialRange = requestedScope?.kind === 'range' && this.options.preserveEditorialRangeForObservation;
      const project = actor?.project ?? presentation?.project ?? projection?.project ?? (requestedScope?.kind === 'sequence'
        ? editorialView(sourceProject, requestedScope.sequenceId)
        : requestedScope?.kind === 'shot' || (selection.pngSequence && !requestedScope) ? editorialView(sourceProject) : sourceProject);
      if (selection.pngSequence?.layerId && (requestedScope?.kind === 'sequence' || project.activeEditorialSequenceId))
        throw new Error('对象序列请选择单个源镜头。');
      const pngSequence = selection.pngSequence && projection
        ? { ...selection.pngSequence, shotId: projection.shotId, layerId: undefined, range: undefined }
        : selection.pngSequence;
      const output = actor ? actorOutput({ ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, ...request.output }, sourceProject, actor.selection) : presentation ? withPresentationViewport({ ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, ...request.output }, presentation.profile)
        : request.output ?? (projection ? {
        ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION,
        width: projection.stageSize ? Math.max(2, Math.ceil(projection.stageSize.width / 2) * 2) : sourceProject.width,
        height: projection.stageSize ? Math.max(2, Math.ceil(projection.stageSize.height / 2) * 2) : sourceProject.height,
        ...(pngSequence ? { audio: false, transparent: pngSequence.transparent } : {}),
      } : undefined);
      const cameraMode = actor || projection?.stageSize ? 'static' : request.cameraMode;
      const scope = requestedScope && resolveExportScope(project, requestedScope);
      const renderSettings = output
        ? configureFormalOutput(output, pngSequence ? 'images' : selection.videoFormat ?? 'mp4', request.gifLoop)
        : pngSequence ? EXPORT_PREPARATION_RENDER_SETTINGS
          : freezeVideoOutputProfile(selection.videoFormat ?? 'mp4', request.videoOutput, request.gifLoop ?? project.exportPreferences?.gifLoop);
      if (scope && !audioOnly) formalFrameCount(scope.durationMs, renderSettings.fps, scope.sampleDurationMs);
      if (output && !pngSequence && !audioOnly) {
        await this.options.validateVideoOutput?.(selection.videoFormat ?? 'mp4', output);
        this.throwIfCancelled(active);
      }
      if (pngSequence && request.scope && !projection && !this.options.preserveEditorialRangeForObservation) {
        // Both frames and atlases use the explicit clock. The legacy anchor must agree.
        if (pngSequence.range || pngSequence.shotId !== scope?.shots[0]?.id)
          throw new Error('图片序列的镜头或旧时间段与指定导出范围冲突。');
      }
      const sequence = pngSequence ? planPngSequenceFrames(project, pngSequence, requestedScope, renderSettings.fps) : undefined;
      const selectedShots = scope?.shots ?? sequence?.shots ?? project.shots;
      const visibleAudioShots = new Set(selectedShots.map(shot => shot.id));
      const imagesOnly = !audioOnly && (Boolean(pngSequence) || selection.videoFormat === 'gif' || output?.audio === false);
      const audioGroups = imagesOnly ? [] : selectEditorialAudioBus(selectExportAudioGroups(project, scope || undefined), audioBus, mutedRoles);
      const visualProject = { ...project, shots: selectedShots };
      const outputProject = sequence?.selectedLayer ? { ...project, shots: [sequence.outputShot] } : visualProject;
      const issues = evaluateExportPreparationSupport(outputProject, cameraMode,
        { imagesOnly, workbench: output !== undefined, audioGroups, audioOnly, scope,
          outputLayerId: actor?.selection.layerId ?? sequence?.selectedLayer?.id });
      const advisory = new Map<string, ExportMediaAdvisory>();
      const media = collectExportPreparationMedia(audioOnly ? { ...visualProject, shots: [] } : visualProject,
        actor?.selection.layerId ?? sequence?.selectedLayer?.id, request.checkProduction && !audioOnly
        ? notice => { advisory.set([notice.kind, notice.shotId, notice.location].join('/'), notice); } : undefined, audioGroups);
      if (pin && media.some(({ asset }) => !asset.sha256 || !liveProject.assets.some(item =>
        item.id === asset.id && item.relativePath === asset.relativePath && item.sha256 === asset.sha256))) {
        return this.block(request.attemptId, [this.projectChangedIssue()], 'Reviewed media unavailable; review again.');
      }
      if (actor?.propIds.size) {
        const known = new Set(media.map(entry => entry.asset.id));
        for (const id of actor.propIds) {
          for (const entry of collectExportPreparationMedia(visualProject, id, undefined, [])) {
            if (known.has(entry.asset.id)) continue;
            known.add(entry.asset.id);
            media.push(entry);
          }
        }
      }
      const editorialSupportForScope = () => {
        if (!scope) return undefined;
        const startFrame = exportFrameIndexAtOrAfter(scope.startMs, renderSettings.fps);
        const endFrame = Math.max(startFrame, exportFrameIndexAtOrAfter(scope.endMs, renderSettings.fps) - 1);
        const support = inspectEditorialRangeSupport(project, startFrame, endFrame);
        return support.blockedRanges.length ? formatEditorialSupportMessage(support) : undefined;
      };
      if ((editorialRange || project.activeEditorialSequenceId) && selection.pngSequence && media.some(({ asset }) => asset.kind === 'video')) {
        const summary = editorialSupportForScope();
        return this.block(request.attemptId, [{ code: 'UNSUPPORTED_IN_CURRENT_EXPORT_SLICE', location: '作品跨切对照',
          problem: summary?.problem ?? '当前选段包含嵌入视频；跨切对照尚不能按独立出镜核验视频供帧。',
          nextStep: summary?.nextStep ?? '缩小到无嵌入视频的范围，或在单镜入口查看视频。' }], 'embedded video in editorial observation');
      }
      const overlapShots = scope?.spans.flatMap((span, index, all) => span.transitionMs > 0 && (scope?.startMs ?? Infinity) < span.startMs + span.transitionMs && (scope?.endMs ?? 0) > span.startMs
        ? [span.shot, ...(all[index - 1] ? [all[index - 1]!.shot] : [])] : []) ?? [];
      if (!audioOnly && overlapShots.length && collectExportPreparationMedia({ ...project, shots: overlapShots }, undefined, undefined, []).some(({ asset }) => asset.kind === 'video')) {
        const summary = editorialRange && selection.pngSequence ? editorialSupportForScope() : undefined;
        return this.block(request.attemptId, [{ code: 'INVALID_PROJECT', location: '作品过渡',
          problem: summary?.problem ?? '当前过渡叠加了视频源，无法同时验证两个视频取帧。',
          nextStep: summary?.nextStep ?? '仅将这一处过渡改为硬切，或先渲染该视频组合，再重新准备。' }], 'video in overlapping editorial transition');
      }
      const mediaSizes = new Map<string, number>();
      const budgetEntries: Array<{ byteLength: number; location: string; kind: Asset['kind'] }> = [];

      const targetAtStart = await captureTargetIdentity(selection.targetPath, Boolean(pngSequence));
      if (!sameTarget(selection, targetAtStart)) {
        issues.push(this.outputChangedIssue());
        return this.block(request.attemptId, issues, 'target changed before preflight');
      }
      if (await outputConflictsWithProject(selection, sourceProject) || (pin && await outputConflictsWithProject(selection, liveProject))) {
        issues.push({
          code: 'OUTPUT_TARGET_CHANGED',
          location: '输出位置',
          problem: '输出位置指向工程文件或工程素材。',
          nextStep: '选择工程目录之外的输出位置。',
        });
        return this.block(request.attemptId, issues, 'output target aliases a project file');
      }

      const workbench = output !== undefined;
      const maxEntries = workbench ? EXPORT_WORKBENCH_RESOURCE_BOUNDS.maximumFrozenEntries : EXPORT_PREPARATION_MAX_ASSETS;
      if (media.length > maxEntries) {
        issues.push({
          code: 'PREPARATION_BUDGET_EXCEEDED',
          location: '工程素材',
          problem:
            '本次准备需要检查的素材数量超过 ' +
            maxEntries +
            ' 项上限。',
          nextStep: '减少本次实际使用的素材数量后重新检查。',
        });
        return this.block(
          request.attemptId,
          issues,
          'required media count exceeded the preparation budget',
        );
      }

      const parallel = workbench && this.mediaReader instanceof MainProjectAssetReader &&
        this.fileStore instanceof NodeExportPreparationFileStore;
      const sizes = preparationReads(media, parallel, async entry => {
        this.throwIfCancelled(active);
        return this.mediaReader.getByteLength(request.projectRoot, entry.asset);
      });
      for await (const [entry, result] of sizes) {
        this.throwIfCancelled(active);
        try {
          if (result.status === 'rejected') throw result.reason;
          const byteLength = result.value;
          mediaSizes.set(entry.asset.id, byteLength);
          budgetEntries.push({
            byteLength, kind: entry.asset.kind,
            location: entry.usages[0] ?? '工程素材',
          });
        } catch (error) {
          diagnosticDetails.push(
            'Size inspection for asset ' +
              entry.asset.id +
              ': ' +
              errorMessage(error),
          );
          if (entry.optionalExpression) continue;
          issues.push(
            this.mediaUnavailableIssue(
              this.mediaIssueLocation(entry),
              error,
            ),
          );
        }
      }
      const budget = evaluateExportPreparationBudget(
        workbench ? budgetEntries.filter(entry => entry.kind === 'image') : budgetEntries,
        maxEntries,
      );
      issues.push(...budget.issues);
      if (workbench) {
        const { maximumStagedAudioVideoAssetBytes, maximumFrozenDiskBytes } = EXPORT_WORKBENCH_RESOURCE_BOUNDS;
        for (const entry of budgetEntries) {
          if (entry.kind !== 'image' && entry.byteLength > maximumStagedAudioVideoAssetBytes) {
            issues.push({ code: 'PREPARATION_BUDGET_EXCEEDED', location: entry.location,
              problem: '单个音视频超过逐项解码缓存上限（128 MiB）。', nextStep: '分段处理此素材或缩小输出范围。' });
          }
        }
        if (budgetEntries.reduce((total, entry) => total + entry.byteLength, 0) > maximumFrozenDiskBytes) {
          issues.push({ code: 'PREPARATION_BUDGET_EXCEEDED', location: '冻结目录',
            problem: '本任务冻结文件超过暂存盘预算（2 GiB）。', nextStep: '缩小导出范围，分段输出。' });
        }
      }

      let preflight: ProductionCheck | undefined;
      if (request.checkProduction && !audioOnly) {
        const range = scope ?? resolveExportScope(project, pngSequence
          ? { kind: 'shot', shotId: pngSequence.shotId } : { kind: 'project' });
        const local = !scope ? pngSequence?.range : undefined;
        const counts = { assets: media.length, audioAssets: media.filter(e => e.asset.kind === 'audio').length };
        preflight = await inspectProduction({
          project, render: renderSettings, imagesOnly, ...counts, advisory: advisory.values(), shotIds: visibleAudioShots, layerId: sequence?.selectedLayer?.id,
          startMs: range.startMs + (local?.startMs ?? 0), endMs: local ? range.startMs + local.endMs : range.endMs,
        }, outputSpace(selection.targetPath), () => installedFamilies(controller.signal)).catch((): ProductionCheck => ({
          ...counts, shots: visibleAudioShots.size, captions: 0, fonts: 'unavailable', space: { basis: 'unknown' },
          notes: [{ code: 'INSPECTION_INCOMPLETE', location: '导出检查', problem: '部分附加检查未完成。', nextStep: '请核对字幕和可用空间。' }],
        }));
        this.throwIfCancelled(active);
      }
      const overBudget = issues.some(
        (item) => item.code === 'PREPARATION_BUDGET_EXCEEDED',
      );
      const missingSize = media.some((entry) =>
        !entry.optionalExpression && !mediaSizes.has(entry.asset.id),
      );
      if (overBudget || (missingSize && mediaSizes.size === 0)) {
        return this.block(request.attemptId, issues, diagnosticDetails.join('\n'), preflight);
      }

      const freezeStartedAt = performance.now();
      await this.fileStore.create(snapshotId);
      snapshotDirectoryCreated = true;
      const mediaManifest: ExportPreparationMediaManifestEntry[] = [];
      const available = media.filter(entry => mediaSizes.has(entry.asset.id));
      const frozen = preparationReads(available, parallel, async entry => {
        this.throwIfCancelled(active);
        const loaded = await this.mediaReader.read(request.projectRoot, project, entry.asset);
        this.throwIfCancelled(active);
        // The Main reader just verified the same returned bytes (audio's
        // preview hash index is deliberately disabled). Do not repeat that
        // digest here; injected or wrapping readers receive no such trust.
        const verified = this.mediaReader instanceof MainProjectAssetReader &&
          this.mediaReader.read === MainProjectAssetReader.prototype.read
          ? freshVerifiedDigests.get(loaded) : undefined;
        freshVerifiedDigests.delete(loaded);
        const digest = verified ?? createHash('sha256').update(loaded.bytes).digest('hex');
        if (loaded.bytes.byteLength !== mediaSizes.get(entry.asset.id) ||
            digest !== entry.asset.sha256 || loaded.mimeType !== entry.asset.mimeType) {
          throw new Error('Media bytes, MIME type, or content hash changed during preparation.');
        }
        const contentHandleId = randomUUID();
        let contentRelativePath: string;
        try {
          contentRelativePath = await this.fileStore.writeAsset(
            snapshotId, contentHandleId, loaded.mimeType, loaded.bytes,
          );
        } catch (error) {
          return { copied: false as const, error };
        }
        const manifest: ExportPreparationMediaManifestEntry = {
          assetId: entry.asset.id,
          kind: entry.asset.kind,
          sourceRelativePath: entry.asset.relativePath,
          contentHandleId,
          contentRelativePath,
          mimeType: loaded.mimeType as ExportPreparationMediaManifestEntry['mimeType'],
          sha256: digest,
          byteLength: loaded.bytes.byteLength,
          usages: entry.usages.slice(0, 200),
        };
        return { copied: true as const, manifest };
      }, entry => mediaSizes.get(entry.asset.id)!);
      for await (const [entry, result] of frozen) {
        this.throwIfCancelled(active);
        const location = entry.usages[0] ?? '工程素材';
        if (result.status === 'rejected') {
          diagnosticDetails.push('Content validation for asset ' + entry.asset.id + ': ' + errorMessage(result.reason));
          if (!entry.optionalExpression) issues.push(this.mediaUnavailableIssue(this.mediaIssueLocation(entry), result.reason));
        } else if (!result.value.copied) {
          diagnosticDetails.push('Temporary copy for asset ' + entry.asset.id + ': ' + errorMessage(result.value.error));
          issues.push(this.preparationFailedIssue(location, result.value.error));
        } else {
          mediaManifest.push(result.value.manifest);
        }
      }

      this.throwIfCancelled(active);
      const targetAtEnd = await captureTargetIdentity(selection.targetPath, Boolean(pngSequence));
      if (!sameTarget(selection, targetAtEnd)) {
        issues.push(this.outputChangedIssue());
      }
      const currentAtEnd = this.currentProject(request.projectRoot);
      if (
        !currentAtEnd ||
        currentAtEnd.project.id !== request.projectId ||
        currentAtEnd.openInstanceId !== request.openInstanceId
      ) {
        issues.push(this.sessionChangedIssue());
        diagnosticDetails.push(
          'The Main tracked Project open instance changed during preparation.',
        );
      } else if (
        currentAtEnd.revision !== request.revision ||
        currentAtEnd.dirty !== request.dirty ||
        !projectsEqual(currentAtEnd.project, liveProject)
      ) {
        issues.push(this.projectChangedIssue());
      }

      if (issues.length > 0) {
        await this.fileStore.delete(snapshotId);
        snapshotDirectoryCreated = false;
        return this.block(
          request.attemptId,
          issues,
          diagnosticDetails.join('\n'), preflight,
        );
      }

      const candidate = ExportPreparationCandidateSchema.parse({
        version: 1,
        snapshotId,
        jobId: randomUUID(),
        attemptId: request.attemptId,
        projectId: project.id,
        projectName: project.name,
        projectRoot: path.resolve(request.projectRoot),
        openInstanceId: request.openInstanceId,
        revision: pin?.basis.revision ?? request.revision,
        dirtyAtCapture: pin?.dirty ?? request.dirty,
        ...(pngSequence ? { pngSequence: pngSequence } : {}),
        capturedAt: this.now().toISOString(),
        preparationTiming: { submittedAt, preflightMs: Math.round(freezeStartedAt - startedAt),
          freezeMs: Math.round(performance.now() - freezeStartedAt) },
        project,
        ...(requestedScope ? { scope: requestedScope } : {}),
        ...(presentation ? { presentationId: presentation.profile.id } : {}),
        ...(actor ? { actorDelivery: actor.selection } : {}),
        renderSettings,
        cameraMode,
        ...(request.composition ? { composition: request.composition } : {}),
        ...(projection?.stageSize ? { stageSize: projection.stageSize } : {}),
        ...(request.dialogueSilence ? { dialogueSilence: request.dialogueSilence } : {}),
        supportProfileVersion: EXPORT_PREPARATION_SUPPORT_PROFILE.version,
        supportProfile: EXPORT_PREPARATION_SUPPORT_PROFILE,
        outputIntent: {
          selectionId: selection.selectionId,
          targetPath: selection.targetPath,
          fileName: selection.fileName,
          overwriteApproved: selection.overwriteApproved,
          targetIdentity: selection.targetIdentity,
        },
        ...(audioBus !== undefined ? { mediaScope: 'audio-only', audioBus } : {}),
        ...(mutedRoles?.length ? { mutedRoles } : {}),
        mediaManifest,
        totalMediaBytes: mediaManifest.reduce((total, entry) => total + entry.byteLength, 0),
      }) as ExportPreparationCandidate;
      if (preflight) {
        preflight.reuse = await this.options.estimateReuse?.(candidate, controller.signal)
          .catch(() => ({ status: 'unavailable' as const, reason: 'estimate-failed' })) ??
          { status: 'unavailable', reason: 'estimator-unavailable' };
        this.throwIfCancelled(active);
      }
      this.candidates.set(snapshotId, {
        candidate: structuredClone(candidate),
        ...(pin && { admittedAgainst: { revision: request.revision, dirty: request.dirty } }),
        ...(project !== liveProject ? { sourceSignature: projectSignature(liveProject) } : {}),
        retryExpiresAt: this.now().getTime() + EXPORT_RETRY_RETENTION_MS,
      });
      this.scheduleCandidateExpiry(snapshotId);
      await this.pruneCandidateLimit();
      if (process.env.PANDA_STAGE_EXPORT_FRAME_TIMING === '1') console.info('PANDA_STAGE_O1_FREEZE ' + JSON.stringify({
        attemptId: request.attemptId, snapshotId, mediaCount: mediaManifest.length,
        frozenBytes: candidate.totalMediaBytes, elapsedMs: Math.round(performance.now() - startedAt),
      }));
      return { status: 'PREPARATION_READY', candidate: structuredClone(candidate), ...(preflight && { preflight }) };
    } catch (error) {
      if (error instanceof PreparationCancelledError) {
        return { status: 'CANCELLED', attemptId: request.attemptId };
      }
      diagnosticDetails.push(errorMessage(error));
      return this.block(
        request.attemptId,
        [this.preparationSetupFailedIssue(error)],
        diagnosticDetails.join('\n'),
      );
    } finally {
      if (snapshotDirectoryCreated) {
        const retained = this.candidates.has(snapshotId);
        if (!retained) {
          try {
            await this.fileStore.delete(snapshotId);
          } catch (error) {
            this.recordDiagnostic(
              request.attemptId,
              'Temporary preparation cleanup failed: ' + errorMessage(error),
            );
          }
        }
      }
      if (this.activePreparation === active) this.activePreparation = null;
      active.settle();
    }
  }

  async cancelActivePreparationAndWait(): Promise<boolean> {
    const active = this.activePreparation;
    if (!active) return false;
    active.controller.abort();
    await active.completion;
    return true;
  }

  hasActivePreparation(): boolean {
    return this.activePreparation !== null;
  }

  async getSnapshotRetryStatus(
    snapshotId: string,
  ): Promise<{ available: boolean; expiresAt: number | null }> {
    await this.pruneExpiredCandidates();
    return this.peekSnapshotRetryStatus(snapshotId);
  }

  peekSnapshotRetryStatus(snapshotId: string): { available: boolean; expiresAt: number | null } {
    const stored = this.candidates.get(snapshotId);
    return stored && (stored.retryExpiresAt > this.now().getTime() || this.activeExportSnapshots.has(snapshotId))
      ? { available: true, expiresAt: stored.retryExpiresAt }
      : { available: false, expiresAt: null };
  }

  cancel(attemptId: string): boolean {
    const active = this.activePreparation;
    if (!active || active.attemptId !== attemptId) return false;
    active.controller.abort();
    return true;
  }

  async acquireCandidateForExport(
    snapshotId: string,
    allowStaleRevision = false,
  ): Promise<FrozenExportInput> {
    const startedAt = process.env.PANDA_STAGE_EXPORT_FRAME_TIMING === '1' ? performance.now() : null;
    await this.pruneExpiredCandidates();
    if (this.activeExportSnapshots.has(snapshotId)) {
      throw new Error('PREPARATION_BUSY');
    }
    const stored = this.candidates.get(snapshotId);
    if (!stored) throw new Error('EXPORT_SNAPSHOT_UNAVAILABLE');
    const candidate = structuredClone(stored.candidate);
    const current = this.currentProject(candidate.projectRoot);
    if (
      !current ||
      current.project.id !== candidate.projectId ||
      current.openInstanceId !== candidate.openInstanceId
    ) {
      await this.discard(undefined, snapshotId);
      throw new Error('PROJECT_SESSION_CHANGED');
    }
    if (
      !allowStaleRevision &&
      (current.revision !== (stored.admittedAgainst?.revision ?? candidate.revision) ||
        current.dirty !== (stored.admittedAgainst?.dirty ?? candidate.dirtyAtCapture) ||
        (stored.sourceSignature ? projectSignature(current.project) !== stored.sourceSignature
          : !projectsEqual(current.project, candidate.project)))
    ) {
      throw new Error('PROJECT_SNAPSHOT_CHANGED');
    }

    this.activeExportSnapshots.add(snapshotId);
    try {
      await this.assertOutputTargetUnchanged(snapshotId);
      const media = await readVerifiedExportMedia(candidate, this.fileStore, () => { stored.invalid = true; }, this.mediaReader);
      if (startedAt !== null) console.info('PANDA_STAGE_O1_ACQUIRE ' + JSON.stringify({
        snapshotId, imageBytes: media.reduce((n, item) => n + (item.kind === 'image' ? item.bytes.byteLength : 0), 0),
        elapsedMs: Math.round(performance.now() - startedAt),
      }));
      return { candidate, media };
    } catch (error) {
      this.activeExportSnapshots.delete(snapshotId);
      if (
        error instanceof Error &&
        /FROZEN_MEDIA_UNAVAILABLE|FROZEN_MEDIA_CHANGED/iu.test(error.message)
      ) {
        try {
          await this.discard(undefined, snapshotId);
        } catch (cleanupError) {
          this.recordDiagnostic(
            candidate.attemptId,
            'Invalid frozen snapshot cleanup failed: ' + errorMessage(cleanupError),
          );
        }
      }
      throw error;
    }
  }

  async assertOutputTargetUnchanged(snapshotId: string): Promise<void> {
    const stored = this.candidates.get(snapshotId);
    if (!stored) throw new Error('EXPORT_SNAPSHOT_UNAVAILABLE');
    const candidate = stored.candidate;
    await assertFrozenOutputUnchanged(candidate);
  }

  releaseCandidateExport(snapshotId: string): void {
    this.activeExportSnapshots.delete(snapshotId);
  }

  async retainCandidateForRetry(snapshotId: string): Promise<void> {
    this.activeExportSnapshots.delete(snapshotId);
    const stored = this.candidates.get(snapshotId);
    if (stored?.invalid) { await this.removeCandidate(snapshotId); return; }
    if (stored) {
      stored.retryExpiresAt = this.now().getTime() + EXPORT_RETRY_RETENTION_MS;
      this.scheduleCandidateExpiry(snapshotId);
    }
    await this.pruneCandidateLimit();
  }

  async finalizeCandidateExport(snapshotId: string): Promise<void> {
    this.releaseCandidateExport(snapshotId);
    const removed = await this.removeCandidate(snapshotId);
    if (!removed) {
      const pending = this.pendingCandidateCleanups.get(snapshotId);
      if (pending) {
        throw new Error(this.candidateCleanupDiagnostic(
          snapshotId,
          pending,
          pending.lastError || 'Cleanup remains pending.',
        ));
      }
    }
  }

  getDiagnostics(diagnosticId: string): string[] {
    return [...(this.diagnostics.get(diagnosticId) ?? [])];
  }

  async discard(selectionId?: string, snapshotId?: string): Promise<boolean> {
    if (selectionId && this.selection?.selectionId === selectionId) {
      this.selection = null;
      return true;
    }
    if (snapshotId) {
      if (this.activeExportSnapshots.has(snapshotId)) return false;
      const candidate = this.candidates.get(snapshotId);
      if (!candidate) return false;
      return this.removeCandidate(snapshotId);
    }
    return false;
  }

  async dispose(): Promise<void> {
    this.activePreparation?.controller.abort();
    this.selection = null;
    this.activeExportSnapshots.clear();
    for (const snapshotId of [...this.candidates.keys()]) {
      await this.removeCandidate(snapshotId);
    }
    await Promise.all(
      [...this.pendingCandidateCleanups.values()]
        .map((pending) => pending.inFlight)
        .filter((inFlight): inFlight is Promise<boolean> => Boolean(inFlight))
        .map((inFlight) => inFlight.catch(() => false)),
    );
    for (const pending of this.pendingCandidateCleanups.values()) {
      this.clearCandidateCleanupRetry(pending);
    }
    try {
      await this.fileStore.dispose();
    } catch (error) {
      for (const [snapshotId, pending] of this.pendingCandidateCleanups) {
        this.recordDiagnostic(
          pending.candidate.attemptId,
          this.candidateCleanupDiagnostic(
            snapshotId,
            pending,
            `Application shutdown cleanup failed: ${errorMessage(error)}`,
          ),
        );
      }
      throw error;
    } finally {
      for (const stored of this.candidates.values()) {
        this.clearCandidateExpiry(stored);
      }
      this.candidates.clear();
      this.pendingCandidateCleanups.clear();
    }
  }

  disposeSync(): ExportPreparationCleanupFailure[] {
    this.activePreparation?.controller.abort();
    this.selection = null;
    this.activeExportSnapshots.clear();
    const attemptsBySnapshot = new Map<string, string>();
    for (const [snapshotId, stored] of this.candidates) {
      attemptsBySnapshot.set(snapshotId, stored.candidate.attemptId);
      this.clearCandidateExpiry(stored);
    }
    this.candidates.clear();
    for (const [snapshotId, pending] of this.pendingCandidateCleanups) {
      attemptsBySnapshot.set(snapshotId, pending.candidate.attemptId);
      this.clearCandidateCleanupRetry(pending);
    }
    this.pendingCandidateCleanups.clear();
    const failures = this.fileStore.disposeSync?.() ?? [];
    for (const failure of failures) {
      const attemptId = attemptsBySnapshot.get(failure.snapshotId) ?? failure.snapshotId;
      this.recordDiagnostic(
        attemptId,
        `Application shutdown cleanup failed for owned snapshot ${failure.snapshotId} at ${failure.ownedPath}: ${failure.error}. Takeover action: release the process holding this path, then remove only this exact owned snapshot directory.`,
      );
    }
    return failures;
  }

  private currentProject(projectRoot: string, usage: 'compare' | 'owned' = 'compare'): TrackedProjectSnapshot | null {
    try {
      if (usage === 'compare' && this.options.borrowForComparison) return this.options.borrowForComparison(projectRoot);
      return this.options.getCurrentProjectSnapshot(projectRoot);
    } catch {
      return null;
    }
  }

  /** Trigger only the normal expiry route for snapshots the native file
   * store exclusively created and still owns. No new unlink authorization. */
  async reclaimExpiredPressureCandidates(root: string, projectId: string, canContinue = () => true): Promise<number> {
    return this.pruneExpiredCandidates((snapshotId, candidate) => candidate.projectRoot === root &&
      candidate.projectId === projectId && !!this.fileStore.getOwnedPath?.(snapshotId), canContinue);
  }

  private async pruneExpiredCandidates(matches: (snapshotId: string, candidate: ExportPreparationCandidate) => boolean = () => true,
    canContinue = () => true): Promise<number> {
    const now = this.now().getTime();
    let removed = 0;
    for (const [snapshotId, stored] of this.candidates) {
      if (!canContinue()) break;
      if (stored.retryExpiresAt <= now && !this.activeExportSnapshots.has(snapshotId) &&
          matches(snapshotId, stored.candidate) && canContinue() && await this.removeCandidate(snapshotId)) removed++;
    }
    return removed;
  }

  private scheduleCandidateExpiry(snapshotId: string): void {
    const stored = this.candidates.get(snapshotId);
    if (!stored) return;
    this.clearCandidateExpiry(stored);
    const delay = Math.max(1, stored.retryExpiresAt - this.now().getTime());
    stored.expiryTimer = setTimeout(() => {
      void this.expireCandidate(snapshotId);
    }, delay);
    stored.expiryTimer.unref?.();
  }

  private async expireCandidate(snapshotId: string): Promise<void> {
    const stored = this.candidates.get(snapshotId);
    if (!stored) return;
    if (this.activeExportSnapshots.has(snapshotId)) {
      stored.retryExpiresAt = this.now().getTime() + EXPORT_RETRY_RETENTION_MS;
      this.scheduleCandidateExpiry(snapshotId);
      return;
    }
    if (stored.retryExpiresAt > this.now().getTime()) {
      this.scheduleCandidateExpiry(snapshotId);
      return;
    }
    await this.removeCandidate(snapshotId);
  }

  private clearCandidateExpiry(stored: StoredCandidate | undefined): void {
    if (!stored?.expiryTimer) return;
    clearTimeout(stored.expiryTimer);
    stored.expiryTimer = undefined;
  }

  private async pruneCandidateLimit(): Promise<void> {
    const retained = [...this.candidates.entries()]
      .filter(([snapshotId]) => !this.activeExportSnapshots.has(snapshotId))
      .sort((left, right) => left[1].retryExpiresAt - right[1].retryExpiresAt);
    while (this.candidates.size > MAX_RETAINED_EXPORT_CANDIDATES && retained.length > 0) {
      const [snapshotId] = retained.shift()!;
      await this.removeCandidate(snapshotId);
    }
  }

  private async reserveCandidateSlot(
    pendingCleanupIdsToRecheck: ReadonlySet<string>,
  ): Promise<boolean> {
    await Promise.all(
      [...pendingCleanupIdsToRecheck].map(async (snapshotId) => {
        const pending = this.pendingCandidateCleanups.get(snapshotId);
        if (!pending) return;
        await this.attemptCandidateCleanup(snapshotId, pending, 'explicit');
      }),
    );
    if (this.pendingCandidateCleanups.size > 0) return false;
    while (
      this.candidates.size + this.pendingCandidateCleanups.size >=
      MAX_RETAINED_EXPORT_CANDIDATES
    ) {
      const oldest = [...this.candidates.entries()]
        .filter(([snapshotId]) => !this.activeExportSnapshots.has(snapshotId))
        .sort((left, right) => left[1].retryExpiresAt - right[1].retryExpiresAt)[0];
      if (!oldest) return false;
      const removed = await this.removeCandidate(oldest[0]);
      if (!removed) return false;
    }
    return true;
  }

  private async removeCandidate(snapshotId: string): Promise<boolean> {
    if (this.activeExportSnapshots.has(snapshotId)) return false;
    let pending = this.pendingCandidateCleanups.get(snapshotId);
    if (!pending) {
      const stored = this.candidates.get(snapshotId);
      if (!stored) return true;
      this.clearCandidateExpiry(stored);
      this.candidates.delete(snapshotId);
      pending = {
        candidate: structuredClone(stored.candidate),
        attempts: 0,
        explicitRecoveryAttempts: 0,
        lastError: '',
      };
      this.pendingCandidateCleanups.set(snapshotId, pending);
    }
    this.activeExportSnapshots.delete(snapshotId);
    return this.attemptCandidateCleanup(
      snapshotId,
      pending,
      pending.attempts >= MAX_CANDIDATE_CLEANUP_ATTEMPTS
        ? 'explicit'
        : 'automatic',
    );
  }

  private async attemptCandidateCleanup(
    snapshotId: string,
    pending: PendingCandidateCleanup,
    attemptKind: 'automatic' | 'explicit' = 'automatic',
  ): Promise<boolean> {
    if (this.pendingCandidateCleanups.get(snapshotId) !== pending) return true;
    if (pending.inFlight) return pending.inFlight;
    this.clearCandidateCleanupRetry(pending);
    const operation = (async (): Promise<boolean> => {
      if (
        attemptKind === 'explicit' &&
        pending.attempts >= MAX_CANDIDATE_CLEANUP_ATTEMPTS
      ) {
        pending.explicitRecoveryAttempts += 1;
      } else {
        pending.attempts += 1;
      }
      try {
        await this.fileStore.delete(snapshotId);
        this.pendingCandidateCleanups.delete(snapshotId);
        return true;
      } catch (error) {
        pending.lastError = errorMessage(error);
        const diagnostic = this.candidateCleanupDiagnostic(
          snapshotId,
          pending,
          pending.lastError,
        );
        this.recordDiagnostic(
          pending.candidate.attemptId,
          diagnostic,
        );
        console.error(diagnostic);
        this.scheduleCandidateCleanupRetry(snapshotId, pending);
        return false;
      }
    })();
    pending.inFlight = operation;
    try {
      return await operation;
    } finally {
      if (pending.inFlight === operation) pending.inFlight = undefined;
    }
  }

  private scheduleCandidateCleanupRetry(
    snapshotId: string,
    pending: PendingCandidateCleanup,
  ): void {
    if (pending.attempts >= MAX_CANDIDATE_CLEANUP_ATTEMPTS) return;
    const delay = CANDIDATE_CLEANUP_RETRY_DELAYS_MS[pending.attempts - 1];
    if (delay === undefined) return;
    pending.retryTimer = setTimeout(() => {
      pending.retryTimer = undefined;
      void this.attemptCandidateCleanup(snapshotId, pending);
    }, delay);
    pending.retryTimer.unref?.();
  }

  private clearCandidateCleanupRetry(
    pending: PendingCandidateCleanup | undefined,
  ): void {
    if (!pending?.retryTimer) return;
    clearTimeout(pending.retryTimer);
    pending.retryTimer = undefined;
  }

  private candidateCleanupDiagnostic(
    snapshotId: string,
    pending: PendingCandidateCleanup,
    error: string,
  ): string {
    const ownedPath = this.fileStore.getOwnedPath?.(snapshotId) ?? snapshotId;
    const exhausted = pending.attempts >= MAX_CANDIDATE_CLEANUP_ATTEMPTS;
    const retry = exhausted
      ? 'Retry budget exhausted.'
      : 'A bounded retry is scheduled.';
    const takeover = exhausted
      ? ' Takeover action: release the process holding this path, then remove only this exact owned snapshot directory.'
      : '';
    const recoveryAttempt = pending.explicitRecoveryAttempts > 0
      ? `; explicit recovery ${pending.explicitRecoveryAttempts}`
      : '';
    return `Export snapshot cleanup ${exhausted ? 'exhausted' : 'failed'} for snapshot ${snapshotId} at ${ownedPath} (attempt ${pending.attempts}/${MAX_CANDIDATE_CLEANUP_ATTEMPTS}${recoveryAttempt}): ${error}. ${retry}${takeover}`;
  }

  private block(
    attemptId: string,
    issues: ExportPreparationIssue[],
    diagnostic: string,
    preflight?: ProductionCheck,
  ): ExportPreparationResponse {
    const diagnosticId = randomUUID();
    this.diagnostics.set(diagnosticId, [diagnostic].filter(Boolean));
    return {
      status: 'BLOCK',
      attemptId,
      diagnosticId,
      issues: issues.slice(0, 200),
      ...(preflight && { preflight }),
    };
  }

  private recordDiagnostic(attemptId: string, detail: string): void {
    this.diagnostics.set(attemptId, [
      ...(this.diagnostics.get(attemptId) ?? []),
      detail,
    ]);
  }

  private trimUsedAttemptIds(): void {
    while (this.usedAttemptIds.size > 1_024) {
      const oldest = this.usedAttemptIds.values().next().value as
        | string
        | undefined;
      if (!oldest) return;
      this.usedAttemptIds.delete(oldest);
    }
  }

  private throwIfCancelled(active: ActivePreparation): void {
    if (active.controller.signal.aborted) {
      throw new PreparationCancelledError('Preparation was cancelled.');
    }
  }

  private mediaIssueLocation(entry: { asset: Asset; usages: readonly string[] }): string {
    // Asset identity and usage are distinct, e.g. a background Layer can
    // retain an authored title after the material itself is renamed.
    return (`素材“${entry.asset.name.slice(0, 120)}” · ${entry.usages[0] ?? '工程素材'}`).slice(0, 240);
  }

  private mediaUnavailableIssue(
    location: string,
    error?: unknown,
  ): ExportPreparationIssue {
    if (error !== undefined && isFilesystemPermissionError(error)) {
      return {
        code: 'REQUIRED_MEDIA_UNAVAILABLE',
        location,
        problem: '无法读取所需素材，素材文件或所在目录可能没有读取权限。',
        nextStep: '检查素材文件和上级目录的读取权限，或重新导入素材后再检查。',
      };
    }
    return {
      code: 'REQUIRED_MEDIA_UNAVAILABLE',
      location,
      problem: '所需素材缺失、损坏，或内容与工程记录不一致。',
      nextStep: '重新导入这个素材，或修复工程中的资源引用后再检查。',
    };
  }

  private outputChangedIssue(): ExportPreparationIssue {
    return {
      code: 'OUTPUT_TARGET_CHANGED',
      location: '输出位置',
      problem: '选择输出位置后，目标文件已出现、消失或发生变化。',
      nextStep: '请选择一个尚未存在的新文件名后重试。',
    };
  }

  private outputExistsIssue(): ExportPreparationIssue {
    return {
      code: 'OUTPUT_TARGET_EXISTS',
      location: '输出位置',
      problem: '输出文件已存在，正式导出不会覆盖现有 MP4。',
      nextStep: '请选择一个尚未存在的新文件名，例如“第一集 (2).mp4”。',
    };
  }

  private outputLocationUnsupportedIssue(): ExportPreparationIssue {
    return {
      code: 'OUTPUT_LOCATION_UNSUPPORTED',
      location: '输出位置',
      problem: '正式 MP4 导出仅支持 Windows 本地 NTFS 文件夹。',
      nextStep: '请选择本机 NTFS 磁盘上的文件夹后重试。',
    };
  }

  private outputLocationPermissionIssue(): ExportPreparationIssue {
    return {
      code: 'OUTPUT_LOCATION_UNSUPPORTED',
      location: '输出位置',
      problem: '所选文件夹没有创建 MP4 文件所需的写入权限。',
      nextStep: '检查文件夹的写入权限，或选择当前账户可写的本地 NTFS 文件夹后重试。',
    };
  }

  private outputPathTooLongIssue(): ExportPreparationIssue {
    return {
      code: 'OUTPUT_LOCATION_UNSUPPORTED',
      location: '输出位置',
      problem:
        '正式 MP4 导出目标或同目录暂存路径超过 Windows ' +
        EXPORT_PREPARATION_WINDOWS_FORMAL_OUTPUT_MAX_PATH_CHARACTERS +
        ' 字符上限。',
      nextStep:
        '改选更浅的本机 NTFS 文件夹或缩短文件名，使目标和暂存路径都不超过 ' +
        EXPORT_PREPARATION_WINDOWS_FORMAL_OUTPUT_MAX_PATH_CHARACTERS +
        ' 个字符。',
    };
  }

  private sessionChangedIssue(): ExportPreparationIssue {
    return {
      code: 'PROJECT_SESSION_CHANGED',
      location: '当前工程',
      problem: '输出位置选择后，当前工程已关闭或切换。',
      nextStep: '打开目标工程并重新选择输出位置。',
    };
  }

  private projectChangedIssue(): ExportPreparationIssue {
    return {
      code: 'PROJECT_SESSION_CHANGED',
      location: '当前工程',
      problem: '选择输出位置后，工程内容或保存版本已变化。',
      nextStep: '重新选择输出位置，并检查当前工程版本。',
    };
  }

  private preparationFailedIssue(
    location: string,
    error?: unknown,
  ): ExportPreparationIssue {
    if (error !== undefined && isFilesystemPermissionError(error)) {
      return {
        code: 'PREPARATION_FAILED',
        location,
        problem: '所需素材无法写入临时准备目录，目录权限可能受限。',
        nextStep: '检查系统临时目录的写入权限后重新检查；工程和已有输出未被修改。',
      };
    }
    return {
      code: 'PREPARATION_FAILED',
      location,
      problem: '素材副本无法安全写入临时准备目录。',
      nextStep: '检查可用磁盘空间后重新检查；工程和已有输出未被修改。',
    };
  }

  private preparationSetupFailedIssue(error: unknown): ExportPreparationIssue {
    if (isFilesystemPermissionError(error)) {
      return {
        code: 'PREPARATION_FAILED',
        location: '导出准备',
        problem: '无法创建临时导出准备目录，目录权限可能受限。',
        nextStep: '检查系统临时目录的写入权限后重新检查；工程和已有输出未被修改。',
      };
    }
    return {
      code: 'PREPARATION_FAILED',
      location: '导出准备',
      problem: '工程检查未能安全完成。',
      nextStep: '重新选择输出位置后重试；工程和已有输出未被修改。',
    };
  }

  private unavailableSnapshotIssue(): ExportPreparationIssue {
    return {
      code: 'PREPARATION_FAILED',
      location: '\u539f\u5185\u5bb9\u5feb\u7167',
      problem: '\u51bb\u7ed3\u7684\u5185\u5bb9\u4e0d\u518d\u53ef\u7528\u3002',
      nextStep: '\u8bf7\u9009\u62e9\u201c\u6309\u5f53\u524d\u5185\u5bb9\u91cd\u65b0\u5bfc\u51fa\u201d\uff0c\u521b\u5efa\u65b0\u7684\u5185\u5bb9\u5feb\u7167\u3002',
    };
  }
}

function projectSignature(project: Project): string {
  return createHash('sha256').update(stableReceiptJson(project)).digest('hex');
}

function projectsEqual(left: Project, right: Project): boolean {
  // Equal validated snapshots need no sorted copies. Keep receipt semantics
  // for differences such as omitted properties versus explicit undefined.
  return isDeepStrictEqual(left, right) || stableReceiptJson(left) === stableReceiptJson(right);
}

interface CapturedTarget {
  canonicalPath: string;
  identity: ExportOutputTargetIdentity | null;
}

async function captureTargetIdentity(
  rawTargetPath: string,
  directoryTarget = false,
): Promise<CapturedTarget> {
  if (rawTargetPath.length > 32_767) {
    throw new Error('The selected output path exceeds the supported length.');
  }
  const absoluteTargetPath = path.resolve(rawTargetPath);
  if (!directoryTarget && !['.mp4', '.webm', '.gif'].includes(path.extname(absoluteTargetPath).toLocaleLowerCase())) {
    throw new Error('The selected output must use a supported video extension.');
  }
  const parentDirectory = await realpath(path.dirname(absoluteTargetPath));
  await assertOutputDirectoryWritable(parentDirectory);
  return inspectDeliveryTarget(absoluteTargetPath, parentDirectory, directoryTarget);
}

/** Reading an already published file must not require writing to its directory. */
export async function readDeliveryIdentity(file: string) {
  const absolute = path.resolve(file);
  const parent = await realpath(path.dirname(absolute));
  const { identity } = await inspectDeliveryTarget(absolute, parent, false);
  return identity;
}

async function inspectDeliveryTarget(absoluteTargetPath: string, parentDirectory: string, directoryTarget: boolean): Promise<CapturedTarget> {
  const canonicalPath = path.join(parentDirectory, path.basename(absoluteTargetPath));
  let linkDetails;
  try {
    linkDetails = await lstat(canonicalPath, { bigint: true });
  } catch (error) {
    if (isMissingFile(error)) return { canonicalPath, identity: null };
    throw error;
  }
  if ((!directoryTarget && !linkDetails.isFile()) || linkDetails.isSymbolicLink()) {
    throw new Error('The selected output target is not a regular file.');
  }
  const realTargetPath = await realpath(canonicalPath);
  if (!samePath(realTargetPath, canonicalPath)) {
    throw new Error('The selected output target changed while being inspected.');
  }
  const details = await stat(realTargetPath, { bigint: true });
  if (!directoryTarget && !details.isFile()) {
    throw new Error('The selected output target is not a regular file.');
  }
  return {
    canonicalPath: realTargetPath,
    identity: {
      canonicalPath: realTargetPath,
      volumeId: details.dev.toString(16),
      fileId: details.ino.toString(16),
      sizeBytes: details.size.toString(),
      modifiedTimeNs: details.mtimeNs.toString(),
      changedTimeNs: details.ctimeNs.toString(),
    },
  };
}

async function assertOutputDirectoryWritable(
  outputDirectory: string,
): Promise<void> {
  const probePath = path.join(
    outputDirectory,
    `.panda-stage-permission-probe-${randomUUID()}.tmp`,
  );
  const probeHandle = await open(probePath, 'wx');
  try {
    await probeHandle.close();
  } finally {
    await unlink(probePath);
  }
}

function sameTarget(
  selection: OutputSelection,
  current: CapturedTarget,
): boolean {
  if (!samePath(selection.targetPath, current.canonicalPath)) return false;
  return sameTargetIdentity(selection.targetIdentity, current.identity);
}

export function sameTargetIdentity(
  expected: ExportOutputTargetIdentity | null,
  current: ExportOutputTargetIdentity | null,
): boolean {
  if (expected === null || current === null) return expected === current;
  return (
    samePath(
      expected.canonicalPath,
      current.canonicalPath,
    ) &&
    expected.volumeId === current.volumeId &&
    expected.fileId === current.fileId &&
    expected.sizeBytes === current.sizeBytes &&
    expected.modifiedTimeNs === current.modifiedTimeNs &&
    expected.changedTimeNs === current.changedTimeNs
  );
}

async function outputConflictsWithProject(
  selection: OutputSelection,
  project: Project,
): Promise<boolean> {
  const projectRoot = await realpath(selection.projectRoot).catch(() =>
    path.resolve(selection.projectRoot),
  );
  const projectFile = path.resolve(projectRoot, 'project.json');
  const aliasesExistingTarget = async (candidate: string): Promise<boolean> => {
    if (!selection.targetIdentity) return false;
    const identity = await stat(candidate, { bigint: true }).catch(() => null);
    return identity?.dev.toString(16) === selection.targetIdentity.volumeId &&
      identity?.ino.toString(16) === selection.targetIdentity.fileId;
  };
  if (samePath(projectFile, selection.targetPath) || await aliasesExistingTarget(projectFile)) return true;
  // A new canonical destination outside the real asset tree cannot be a
  // resolved source. Existing files still need the hard-link checks.
  const assetsRoot = !selection.targetIdentity && await realpath(path.join(projectRoot, 'assets')).catch(() => null);
  const outsideAssets = assetsRoot && !isInsideDirectory(assetsRoot, selection.targetPath);
  for (const asset of project.assets) {
    const declaredPath = path.resolve(projectRoot, asset.relativePath);
    if (samePath(declaredPath, selection.targetPath)) return true;
    if (outsideAssets) continue;
    const sourcePath = await resolveProjectAssetPath(
      projectRoot,
      asset.relativePath,
    );
    if (sourcePath && (samePath(sourcePath, selection.targetPath) || await aliasesExistingTarget(sourcePath))) return true;
  }
  return false;
}

function projectLocation(rawProject: unknown, rawPath: PropertyKey[]): string {
  const pathParts = rawPath.filter(
    (part): part is string | number =>
      typeof part === 'string' || typeof part === 'number',
  );
  const shotIndex = pathParts.findIndex((part) => part === 'shots') + 1;
  const shot = shotIndex > 0 ? recordAt(rawProject, pathParts.slice(0, shotIndex + 1)) : null;
  const shotName = stringField(shot, 'name');
  if (shotName) {
    const layerIndex = pathParts.findIndex((part) => part === 'layers') + 1;
    const layer = layerIndex > 0 ? recordAt(rawProject, pathParts.slice(0, layerIndex + 1)) : null;
    const layerName = stringField(layer, 'name');
    if (layerName) return '镜头“' + shotName + '”的对象“' + layerName + '”';
    const audioIndex = pathParts.findIndex((part) => part === 'audioClips') + 1;
    const audio = audioIndex > 0 ? recordAt(rawProject, pathParts.slice(0, audioIndex + 1)) : null;
    const audioName = stringField(audio, 'name');
    if (audioName) return '镜头“' + shotName + '”的音频片段“' + audioName + '”';
    return '镜头“' + shotName + '”';
  }
  const characterIndex = pathParts.findIndex((part) => part === 'characters') + 1;
  const character = characterIndex > 0 ? recordAt(rawProject, pathParts.slice(0, characterIndex + 1)) : null;
  const characterName = stringField(character, 'name');
  if (characterName) return '角色“' + characterName + '”';
  const assetIndex = pathParts.findIndex((part) => part === 'assets') + 1;
  const asset = assetIndex > 0 ? recordAt(rawProject, pathParts.slice(0, assetIndex + 1)) : null;
  const assetName = stringField(asset, 'name');
  return assetName ? '素材“' + assetName + '”' : '工程';
}

function recordAt(value: unknown, indexes: readonly (string | number)[]): Record<string, unknown> | null {
  let current: unknown = value;
  for (const index of indexes) {
    if (typeof index === 'number' && Array.isArray(current)) {
      current = current[index];
    } else if (
      typeof index === 'string' &&
      typeof current === 'object' &&
      current !== null
    ) {
      current = (current as Record<string, unknown>)[index];
    } else {
      return null;
    }
  }
  return typeof current === 'object' && current !== null
    ? (current as Record<string, unknown>)
    : null;
}

function stringField(
  value: Record<string, unknown> | null,
  field: string,
): string | null {
  const result = value?.[field];
  return typeof result === 'string' ? result.slice(0, 160) : null;
}

function isFilesystemPermissionError(error: unknown): boolean {
  const seen = new Set<object>();
  let current = error;
  while (typeof current === 'object' && current !== null && !seen.has(current)) {
    seen.add(current);
    const candidate = current as {
      code?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    if (
      typeof candidate.code === 'string' &&
      ['EACCES', 'EPERM', 'EROFS'].includes(candidate.code)
    ) {
      return true;
    }
    if (
      typeof candidate.message === 'string' &&
      /(EACCES|EPERM|EROFS|permission denied|access is denied)/iu.test(
        candidate.message,
      )
    ) {
      return true;
    }
    current = candidate.cause;
  }
  return (
    typeof current === 'string' &&
    /(EACCES|EPERM|EROFS|permission denied|access is denied)/iu.test(current)
  );
}

function safeTargetProblem(error: unknown): string {
  const message = errorMessage(error);
  if (message.includes('.mp4')) {
    return '输出文件必须是 .mp4，且目标目录需要可写。';
  }
  return '无法确认所选输出文件的安全身份。';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isMissingFile(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

function samePath(left: string, right: string): boolean {
  const normalizedLeft = path.resolve(left);
  const normalizedRight = path.resolve(right);
  return process.platform === 'win32'
    ? normalizedLeft.toLocaleLowerCase() ===
        normalizedRight.toLocaleLowerCase()
    : normalizedLeft === normalizedRight;
}
