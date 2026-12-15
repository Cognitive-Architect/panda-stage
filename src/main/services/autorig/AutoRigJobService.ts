import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import {
  invertAffineMatrix,
  multiplyAffineMatrices,
} from '../../../shared/affine-matrix';
import {
  AdaptivePartsCharacterSchema,
  ProjectSchema,
  resolveCharacterPartVisualSource,
  type AdaptivePartsCharacter,
  type CharacterBitmapSkin,
  type CharacterBone,
  type CharacterPart,
  type Project,
} from '../../../domain';
import {
  detectForegroundPersons,
  extractForegroundMask,
  recognizeImageSkeleton,
  type ForegroundMaskOptions,
  type ImageSkeletonRecognitionResult,
} from '../../../domain/autorig-image-analysis';
import {
  regenerateSingleSplitPart,
  splitCharacterImageIntoParts,
  type AutoSplitMaskOperation,
  type AutoSplitOptions,
  type AutoSplitResult,
  type AutoSplitPartResult,
  type SplitPartCropRect,
} from '../../../domain/autorig-part-split';
import {
  generateBitmapSkinMesh,
  type BitmapSkinMeshGenerateOptions,
} from '../../../domain/character-bitmap-skin';
import {
  applyAutoRigPlan,
  convertSingleImageCharacterToAdaptiveParts,
  isAutoRigImageResultCommitted,
  mergePlannedBonesWithExistingSkeleton,
  planPartAutoRig,
  recomputePlannedBonesHierarchy,
  type AutoRigApplyMode,
  type AutoRigPartPlan,
  type AutoRigPlanOptions,
  type AutoRigPlannedBone,
} from '../../../domain/services/AutoRigPartPlanService';
import { CharacterBitmapSkinService } from '../../../domain/services/CharacterBitmapSkinService';
import type { CharacterSemanticSlot } from '../../../domain/character-semantic-slots';
import { decodeImageFileToRgba, writeRgbaToPngFile, type RgbaImageData } from './RgbaImageCodec';
import { LocalOnnxRuntimeService, type LocalModelStatus, type OnnxPoseCropBounds } from './LocalOnnxRuntimeService';
import type { AutoRigWorkerTask } from './AutoRigComputeWorker';
import type { AssetImportCompletion, AssetImportService } from '../AssetImportService';
import { inspectGenesisAsset } from '../genesis-asset-health';

function sameCropRect(
  a: SplitPartCropRect | undefined,
  b: SplitPartCropRect | undefined,
): boolean {
  if (!a || !b) return false;
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function isImageMappingValidForAsset(
  mapping: {
    readonly crop: { readonly width: number; readonly height: number };
    readonly exportScale: number;
  },
  asset: { readonly width: number; readonly height: number },
): boolean {
  return (
    asset.width === Math.round(mapping.crop.width * mapping.exportScale) &&
    asset.height === Math.round(mapping.crop.height * mapping.exportScale)
  );
}

/**
 * Main-process AutoRig Job & Draft Workspace Service (Project AutoRig §4–§6, #1718 R001–R005/R013/R014).
 *
 * - Keeps temporary masks, joint candidates, split previews, and unconfirmed drafts
 *   isolated inside task-scoped memory (NEVER polluting `project.json` before confirm).
 * - Binds every draft/job to `projectId`, `projectRoot`, `sourceAssetId`, `characterId`, `expectedRevision`.
 * - Supports true non-blocking background jobs (`startImageRigJob` -> queued/running/completed/cancelled/failed)
 *   with cooperative phase yields, cancellation, and retry (R013).
 * - Enforces idempotent commits via `operationId` + in-flight deduplication (R002).
 * - Materializes split/inpainted/extracted/single-part-replaced PNGs inside ONE atomic
 *   `AssetImportService` composite `completion` transaction with rollback & recovery (R003/R014).
 */

export type AutoRigJobStatus = 'queued' | 'running' | 'completed' | 'cancelled' | 'failed';
export type AutoRigDraftKind = 'part-rig' | 'image-rig' | 'image-split' | 'bitmap-skin';

export interface AutoRigPrepareImageOptions extends ForegroundMaskOptions {
  readonly personIndex?: number;
  readonly facing?: 'front' | 'back' | 'left' | 'right';
  readonly template?: 'standard-humanoid' | 'chibi' | 'custom';
  readonly includeSplitPreview?: boolean;
  readonly splitOptions?: AutoSplitOptions;
}

export interface AutoRigDraftRecord {
  readonly draftId: string;
  readonly kind: AutoRigDraftKind;
  readonly projectId: string;
  readonly projectRoot: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly sourceAssetId?: string;
  /** R016: Recorded source image identity at prepare time so in-place asset replacement invalidates stale drafts */
  readonly sourceAssetSha256?: string;
  readonly sourceAssetRelativePath?: string;
  readonly sourceAssetDimensions?: { readonly width: number; readonly height: number };
  readonly characterId?: string;
  readonly expectedRevision: number;
  readonly status: AutoRigJobStatus;
  readonly progressPhase?: 'queued' | 'decoding' | 'recognizing' | 'splitting' | 'done';
  readonly runGeneration?: number;
  readonly error?: string;
  /** Stored prepare options so `retryJob` or `personIndex` switch can re-run cleanly */
  readonly prepareOptions?: AutoRigPrepareImageOptions;
  /** V1 part plan */
  partPlan?: AutoRigPartPlan;
  /** V2 image recognition result */
  imageRecognition?: ImageSkeletonRecognitionResult;
  /** Cached decoded source RGBA image for V2/V3/V4 local edits without re-reading disk */
  sourceRgba?: RgbaImageData;
  /** Cached last split options so single-part regen/restore inherits user overrides */
  lastSplitOptions?: AutoSplitOptions;
  /** V4 split parts draft */
  splitResult?: AutoSplitResult;
  /** Snapshot of original auto-split parts before manual single-part regen (for R014/R025 restore) */
  originalSplitParts?: ReadonlyMap<CharacterSemanticSlot, AutoSplitPartResult>;
  /** R025: Committed effective crop & restTransform baselines keyed by actual committed part `assetId` (only updated after transaction commit, synced naturally with Undo/Redo/failed rollback). */
  effectivePartBaselinesByAssetId?: ReadonlyMap<
    string,
    { readonly crop: SplitPartCropRect; readonly restTransform: AutoSplitPartResult['restTransform'] }
  >;
  /** User/Agent editable planned bones (shared by V1/V2/V4) */
  plannedBones: AutoRigPlannedBone[];
  /** Warnings from latest computation */
  warnings: string[];
  /** Committed references (for diagnostics & R002 idempotency) */
  committedCharacterId?: string;
  committedAssetIds?: readonly string[];
}

export interface AutoRigApplyImageResult {
  readonly project: Project;
  readonly characterId: string;
  readonly primaryPartId: string;
  readonly sourceAssetId?: string;
  readonly boneIds: readonly string[];
  readonly plannedBones: readonly AutoRigPlannedBone[];
  readonly mode: AutoRigApplyMode;
  readonly skinId?: string;
  readonly generatedSkin?: CharacterBitmapSkin;
  readonly alreadyCommitted?: boolean;
}

export interface AutoRigMaterializeSplitResult {
  readonly project: Project;
  readonly savedRevision: number;
  readonly assetIds: readonly string[];
  readonly characterId?: string;
  readonly boneIds?: readonly string[];
  readonly alreadyCommitted?: boolean;
}

export interface AutoRigReplaceSplitPartResult {
  readonly project: Project;
  readonly savedRevision: number;
  readonly characterId: string;
  readonly partId: string;
  readonly newAssetId: string;
  readonly previousAssetId?: string;
  readonly slot: CharacterSemanticSlot;
  readonly inpaintedPixelCount: number;
  readonly alreadyCommitted?: boolean;
}

export interface AutoRigBatchItemResult {
  readonly index: number;
  readonly sourceAssetId: string;
  readonly characterName: string;
  readonly status: 'completed' | 'failed' | 'cancelled';
  readonly characterId?: string;
  readonly boneCount?: number;
  readonly partCount?: number;
  readonly error?: string;
}

export interface AutoRigBatchJob {
  readonly jobId: string;
  readonly projectId: string;
  readonly status: AutoRigJobStatus;
  readonly total: number;
  readonly completed: number;
  readonly failed: number;
  readonly cancelled: boolean;
  readonly items: AutoRigBatchItemResult[];
}

const MAX_RETAINED_DRAFTS = 24;
const MAX_RETAINED_COMMITS = 64;

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function sha256OfFile(filePath: string): Promise<string> {
  const bytes = await readFile(filePath);
  return createHash('sha256').update(bytes).digest('hex');
}

export interface AutoRigJobServiceOptions {
  readonly onnxService?: LocalOnnxRuntimeService;
  /** Disable OS Worker Thread offloading (e.g. for deterministic test instrumentation). */
  readonly disableWorkerThreads?: boolean;
  /** Optional deterministic hook invoked before phases in tests (R020 generation isolation tests). */
  readonly testHookBeforePhase?: (
    phase: 'decoding' | 'recognizing' | 'splitting',
    draftId: string,
    runGeneration: number,
  ) => Promise<void>;
}

export class AutoRigJobService {
  private readonly drafts = new Map<string, AutoRigDraftRecord>();
  private readonly batchJobs = new Map<string, AutoRigBatchJob>();
  private readonly cancelledJobIds = new Set<string>();
  /** R020: Monotonic per-run execution generation and per-run cancellation / Worker tracking */
  private nextRunGeneration = 1;
  private readonly activeRunGenByDraftId = new Map<string, number>();
  private readonly cancelledRunKeys = new Set<string>();
  private readonly activeWorkers = new Map<string, Worker>();
  private readonly runningJobPromises = new Map<string, Promise<AutoRigDraftRecord>>();
  private readonly inFlightCommits = new Map<string, Promise<unknown>>();
  private readonly committedReceipts = new Map<string, unknown>();
  private readonly onnxService: LocalOnnxRuntimeService;
  private readonly bitmapSkinService = new CharacterBitmapSkinService();
  private readonly disableWorkerThreads: boolean;
  private readonly testHookBeforePhase?: AutoRigJobServiceOptions['testHookBeforePhase'];

  constructor(onnxOrOptions?: LocalOnnxRuntimeService | AutoRigJobServiceOptions) {
    if (onnxOrOptions instanceof LocalOnnxRuntimeService) {
      this.onnxService = onnxOrOptions;
      this.disableWorkerThreads = false;
    } else {
      this.onnxService = onnxOrOptions?.onnxService ?? new LocalOnnxRuntimeService();
      this.disableWorkerThreads = onnxOrOptions?.disableWorkerThreads ?? false;
      this.testHookBeforePhase = onnxOrOptions?.testHookBeforePhase;
    }
  }

  private runKey(draftId: string, runGeneration: number): string {
    return `${draftId}:${runGeneration}`;
  }

  private isCurrentRunActive(draftId: string, runGeneration: number): boolean {
    return (
      this.activeRunGenByDraftId.get(draftId) === runGeneration &&
      !this.cancelledRunKeys.has(this.runKey(draftId, runGeneration))
    );
  }

  private isRunCancelled(draftId: string, runGeneration: number): boolean {
    return this.cancelledRunKeys.has(this.runKey(draftId, runGeneration));
  }

  private updateDraftIfCurrentRun(
    draftId: string,
    runGeneration: number,
    fallback: AutoRigDraftRecord,
    patch: Partial<AutoRigDraftRecord>,
  ): AutoRigDraftRecord | null {
    if (this.activeRunGenByDraftId.get(draftId) !== runGeneration) {
      return null;
    }
    const base = this.drafts.get(draftId) ?? fallback;
    return this.storeDraft({
      ...base,
      ...patch,
      runGeneration,
      updatedAt: new Date().toISOString(),
    });
  }

  private resolveCompiledWorkerScript(): string | null {
    if (this.disableWorkerThreads) return null;
    if (!__filename.endsWith('.js')) return null;
    const candidate = path.join(__dirname, 'AutoRigComputeWorker.js');
    return existsSync(candidate) ? candidate : null;
  }

  private runInWorker<T>(
    draftId: string,
    runGeneration: number,
    task: AutoRigWorkerTask,
  ): Promise<T> {
    const workerScript = this.resolveCompiledWorkerScript();
    if (!workerScript) {
      throw new Error('WORKER_UNAVAILABLE');
    }
    const key = this.runKey(draftId, runGeneration);
    return new Promise<T>((resolve, reject) => {
      if (!this.isCurrentRunActive(draftId, runGeneration)) {
        reject(new Error('AUTORIG_RUN_CANCELLED'));
        return;
      }
      const worker = new Worker(workerScript, { workerData: task });
      this.activeWorkers.set(key, worker);
      let settled = false;
      const finish = (cb: () => void) => {
        if (settled) return;
        settled = true;
        if (this.activeWorkers.get(key) === worker) {
          this.activeWorkers.delete(key);
        }
        cb();
      };
      worker.once('message', (msg: { ok: boolean; error?: string } & Record<string, unknown>) => {
        finish(() => {
          if (msg?.ok) {
            resolve(msg as unknown as T);
          } else {
            reject(new Error(msg?.error ?? '自动绑定后台计算失败。'));
          }
        });
      });
      worker.once('error', (err) => {
        finish(() => reject(err));
      });
      worker.once('exit', (code) => {
        finish(() => {
          if (code !== 0) {
            reject(new Error(this.isRunCancelled(draftId, runGeneration) ? 'AUTORIG_RUN_CANCELLED' : `自动绑定后台进程异常退出 (${code})。`));
          }
        });
      });
    });
  }

  async inspectRuntimeStatus(): Promise<LocalModelStatus> {
    return this.onnxService.inspectStatus();
  }

  getDraft(draftId: string): AutoRigDraftRecord | null {
    return this.drafts.get(draftId) ?? null;
  }

  getBatchJob(jobId: string): AutoRigBatchJob | null {
    return this.batchJobs.get(jobId) ?? null;
  }

  cancelJob(jobId: string): { cancelled: boolean; status: AutoRigJobStatus | 'not-found' } {
    const draft = this.drafts.get(jobId);
    if (draft) {
      const currentGen = this.activeRunGenByDraftId.get(jobId);
      if (currentGen !== undefined) {
        const rKey = this.runKey(jobId, currentGen);
        this.cancelledRunKeys.add(rKey);
        const worker = this.activeWorkers.get(rKey);
        if (worker) {
          this.activeWorkers.delete(rKey);
          void worker.terminate();
        }
      }
      if (draft.status === 'queued' || draft.status === 'running') {
        this.drafts.set(jobId, {
          ...draft,
          status: 'cancelled',
          updatedAt: new Date().toISOString(),
        });
        return { cancelled: true, status: 'cancelled' };
      }
      return { cancelled: false, status: draft.status };
    }
    this.cancelledJobIds.add(jobId);
    const batch = this.batchJobs.get(jobId);
    if (batch) {
      if (batch.status === 'queued' || batch.status === 'running') {
        this.batchJobs.set(jobId, { ...batch, cancelled: true, status: 'cancelled' });
        return { cancelled: true, status: 'cancelled' };
      }
      return { cancelled: false, status: batch.status };
    }
    return { cancelled: false, status: 'not-found' };
  }

  private storeDraft(record: AutoRigDraftRecord): AutoRigDraftRecord {
    this.drafts.set(record.draftId, record);
    if (this.drafts.size > MAX_RETAINED_DRAFTS) {
      const oldestKey = this.drafts.keys().next().value;
      if (oldestKey) this.drafts.delete(oldestKey);
    }
    return record;
  }

  private recordCommittedReceipt<T>(key: string, receipt: T): void {
    this.committedReceipts.set(key, receipt);
    if (this.committedReceipts.size > MAX_RETAINED_COMMITS) {
      const oldest = this.committedReceipts.keys().next().value;
      if (oldest) this.committedReceipts.delete(oldest);
    }
  }

  private assertDraftContext(
    draft: AutoRigDraftRecord,
    project: Project,
    projectRoot?: string,
  ): void {
    if (draft.projectId !== project.id) {
      throw new Error('草稿所属工程与当前打开的工程不一致，请重新识别。');
    }
    if (projectRoot && path.resolve(draft.projectRoot) !== path.resolve(projectRoot)) {
      throw new Error('草稿工程路径与当前工程路径不一致，请重新识别。');
    }
    if (draft.sourceAssetId) {
      const asset = project.assets.find((a) => a.id === draft.sourceAssetId && a.kind === 'image');
      if (!asset || asset.kind !== 'image') {
        throw new Error('草稿引用的源图片素材已在当前工程中被删除或替换，请重新选择图片。');
      }
      // R016: Guard against in-place same-ID source image replacement!
      if (
        (draft.sourceAssetSha256 && asset.sha256 && asset.sha256 !== draft.sourceAssetSha256) ||
        (draft.sourceAssetRelativePath && asset.relativePath !== draft.sourceAssetRelativePath) ||
        (draft.sourceAssetDimensions &&
          (asset.width !== draft.sourceAssetDimensions.width || asset.height !== draft.sourceAssetDimensions.height))
      ) {
        throw new Error('草稿引用的源图片素材内容已更新，请重新识别后再应用。');
      }
    }
    if (draft.characterId && !project.characters.some((c) => c.id === draft.characterId)) {
      throw new Error('草稿绑定的目标角色已不存在，请重新选择角色。');
    }
  }

  /** V1: Prepare read-only AutoRig plan for an existing AdaptivePartsCharacter. */
  preparePartRig(input: {
    readonly project: Project;
    readonly projectRoot: string;
    readonly characterId: string;
    readonly expectedRevision: number;
    readonly options?: AutoRigPlanOptions;
  }): AutoRigDraftRecord {
    const plan = planPartAutoRig(input.project, input.characterId, input.options);
    const now = new Date().toISOString();
    return this.storeDraft({
      draftId: randomUUID(),
      kind: 'part-rig',
      projectId: input.project.id,
      projectRoot: input.projectRoot,
      createdAt: now,
      updatedAt: now,
      characterId: input.characterId,
      expectedRevision: input.expectedRevision,
      status: 'completed',
      progressPhase: 'done',
      partPlan: plan,
      plannedBones: recomputePlannedBonesHierarchy(plan.bones),
      warnings: [...plan.warnings],
    });
  }

  /**
   * R013: Starts a real non-blocking background image recognition (+ optional split) job.
   * Immediately registers & returns a `queued` draft with a stable `draftId` so GUI/CLI
   * can poll status, cancel mid-flight, or retry without blocking normal editing!
   */
  startImageRigJob(input: {
    readonly project: Project;
    readonly projectRoot: string;
    readonly sourceAssetId: string;
    readonly characterId?: string;
    readonly expectedRevision: number;
    readonly options?: AutoRigPrepareImageOptions;
    readonly draftId?: string;
  }): AutoRigDraftRecord {
    const asset = input.project.assets.find((a) => a.id === input.sourceAssetId && a.kind === 'image');
    if (!asset || asset.kind !== 'image') throw new Error(`找不到图片素材：${input.sourceAssetId}`);
    const absPath = path.resolve(input.projectRoot, asset.relativePath);
    const draftId = input.draftId ?? randomUUID();

    // R020: Allocate an isolated monotonic runGeneration for this execution and terminate any
    // superseded worker from a previous run on the same draftId (never clearing old cancel tokens!).
    const prevGen = this.activeRunGenByDraftId.get(draftId);
    if (prevGen !== undefined) {
      const prevKey = this.runKey(draftId, prevGen);
      this.cancelledRunKeys.add(prevKey);
      const prevWorker = this.activeWorkers.get(prevKey);
      if (prevWorker) {
        this.activeWorkers.delete(prevKey);
        void prevWorker.terminate();
      }
    }
    const runGen = this.nextRunGeneration++;
    this.activeRunGenByDraftId.set(draftId, runGen);
    const now = new Date().toISOString();

    const initial = this.storeDraft({
      draftId,
      kind: input.options?.includeSplitPreview ? 'image-split' : 'image-rig',
      projectId: input.project.id,
      projectRoot: input.projectRoot,
      createdAt: now,
      updatedAt: now,
      sourceAssetId: asset.id,
      ...(asset.sha256 ? { sourceAssetSha256: asset.sha256 } : {}),
      sourceAssetRelativePath: asset.relativePath,
      sourceAssetDimensions: { width: asset.width, height: asset.height },
      ...(input.characterId ? { characterId: input.characterId } : {}),
      expectedRevision: input.expectedRevision,
      status: 'queued',
      progressPhase: 'queued',
      runGeneration: runGen,
      prepareOptions: input.options,
      lastSplitOptions: input.options?.splitOptions,
      plannedBones: [],
      warnings: [],
    });

    const jobPromise = (async (): Promise<AutoRigDraftRecord> => {
      try {
        await yieldEventLoop();
        if (!this.isCurrentRunActive(draftId, runGen)) {
          return (
            this.updateDraftIfCurrentRun(draftId, runGen, initial, { status: 'cancelled' }) ??
            this.drafts.get(draftId) ??
            initial
          );
        }

        if (this.testHookBeforePhase) {
          await this.testHookBeforePhase('decoding', draftId, runGen);
        }
        if (!this.isCurrentRunActive(draftId, runGen)) {
          return (
            this.updateDraftIfCurrentRun(draftId, runGen, initial, { status: 'cancelled' }) ??
            this.drafts.get(draftId) ??
            initial
          );
        }

        this.updateDraftIfCurrentRun(draftId, runGen, initial, {
          status: 'running',
          progressPhase: 'decoding',
        });

        let rgba: RgbaImageData;
        let selectedRoiBounds: OnnxPoseCropBounds | undefined;
        if (this.resolveCompiledWorkerScript()) {
          const decoded = await this.runInWorker<{
            readonly rgba: RgbaImageData;
            readonly selectedRoiBounds: OnnxPoseCropBounds | null;
          }>(draftId, runGen, {
            kind: 'decode-and-roi',
            absPath,
            ...(input.options ? { options: input.options } : {}),
          });
          rgba = decoded.rgba;
          selectedRoiBounds = decoded.selectedRoiBounds ?? undefined;
        } else {
          rgba = await decodeImageFileToRgba(absPath);
          const extractedForRoi = extractForegroundMask(rgba, input.options);
          const roiPersons = detectForegroundPersons(extractedForRoi.mask, rgba.width, rgba.height).persons;
          const targetPersonIdx = Math.max(
            0,
            Math.min(Math.max(0, roiPersons.length - 1), input.options?.personIndex ?? 0),
          );
          selectedRoiBounds = roiPersons[targetPersonIdx]?.bounds;
        }

        await yieldEventLoop();
        if (this.testHookBeforePhase) {
          await this.testHookBeforePhase('recognizing', draftId, runGen);
        }
        if (!this.isCurrentRunActive(draftId, runGen)) {
          return (
            this.updateDraftIfCurrentRun(draftId, runGen, initial, { status: 'cancelled' }) ??
            this.drafts.get(draftId) ??
            initial
          );
        }

        this.updateDraftIfCurrentRun(draftId, runGen, initial, {
          status: 'running',
          progressPhase: 'recognizing',
          sourceRgba: rgba,
        });

        // Try local CPU ONNX pose model first (native C++ async thread pool, non-blocking);
        // cropped around selected person ROI and degrades cleanly to silhouette CV.
        const modelKeypoints = await this.onnxService.estimatePoseKeypoints(
          rgba,
          selectedRoiBounds ? { cropBounds: selectedRoiBounds } : undefined,
        );

        await yieldEventLoop();
        if (!this.isCurrentRunActive(draftId, runGen)) {
          return (
            this.updateDraftIfCurrentRun(draftId, runGen, initial, { status: 'cancelled' }) ??
            this.drafts.get(draftId) ??
            initial
          );
        }

        let recognition: ImageSkeletonRecognitionResult;
        let plannedBones: AutoRigPlannedBone[];
        let splitResult: AutoSplitResult | undefined;
        let originalSplitParts: Map<CharacterSemanticSlot, AutoSplitPartResult> | undefined;

        if (this.resolveCompiledWorkerScript()) {
          if (input.options?.includeSplitPreview) {
            this.updateDraftIfCurrentRun(draftId, runGen, initial, {
              status: 'running',
              progressPhase: 'splitting',
              sourceRgba: rgba,
            });
          }
          const computed = await this.runInWorker<{
            readonly recognition: ImageSkeletonRecognitionResult;
            readonly plannedBones: AutoRigPlannedBone[];
            readonly splitResult?: AutoSplitResult;
          }>(draftId, runGen, {
            kind: 'recognize-and-split',
            rgba,
            options: {
              ...input.options,
              ...(modelKeypoints ? { modelKeypoints } : {}),
            },
          });
          recognition = computed.recognition;
          plannedBones = computed.plannedBones;
          splitResult = computed.splitResult;
          if (splitResult) {
            originalSplitParts = new Map(splitResult.parts.map((p) => [p.slot, p] as const));
          }
        } else {
          recognition = recognizeImageSkeleton(rgba, {
            ...input.options,
            ...(modelKeypoints ? { modelKeypoints } : {}),
          });
          plannedBones = recomputePlannedBonesHierarchy(recognition.bones);

          if (input.options?.includeSplitPreview) {
            this.updateDraftIfCurrentRun(draftId, runGen, initial, {
              status: 'running',
              progressPhase: 'splitting',
              imageRecognition: recognition,
              sourceRgba: rgba,
              plannedBones,
            });
            await yieldEventLoop();
            if (this.testHookBeforePhase) {
              await this.testHookBeforePhase('splitting', draftId, runGen);
            }
            if (!this.isCurrentRunActive(draftId, runGen)) {
              return (
                this.updateDraftIfCurrentRun(draftId, runGen, initial, { status: 'cancelled' }) ??
                this.drafts.get(draftId) ??
                initial
              );
            }
            splitResult = splitCharacterImageIntoParts(
              rgba,
              recognition.personMask,
              plannedBones,
              input.options.splitOptions,
            );
            originalSplitParts = new Map(splitResult.parts.map((p) => [p.slot, p] as const));
          }
        }

        if (!this.isCurrentRunActive(draftId, runGen)) {
          return (
            this.updateDraftIfCurrentRun(draftId, runGen, initial, { status: 'cancelled' }) ??
            this.drafts.get(draftId) ??
            initial
          );
        }

        return (
          this.updateDraftIfCurrentRun(draftId, runGen, initial, {
            status: 'completed',
            progressPhase: 'done',
            imageRecognition: recognition,
            sourceRgba: rgba,
            ...(splitResult ? { splitResult } : {}),
            ...(originalSplitParts ? { originalSplitParts } : {}),
            plannedBones,
            warnings: [...recognition.warnings, ...(splitResult?.warnings ?? [])],
          }) ??
          this.drafts.get(draftId) ??
          initial
        );
      } catch (err) {
        // R020: Stale / superseded run errors MUST NEVER overwrite a newer runGeneration's state!
        if (this.activeRunGenByDraftId.get(draftId) !== runGen) {
          return this.drafts.get(draftId) ?? initial;
        }
        return (
          this.updateDraftIfCurrentRun(draftId, runGen, initial, {
            status: this.isRunCancelled(draftId, runGen) ? 'cancelled' : 'failed',
            error: err instanceof Error ? err.message : '自动识别失败。',
          }) ??
          this.drafts.get(draftId) ??
          initial
        );
      } finally {
        // Only remove runningJobPromises if THIS generation is still the active generation!
        if (this.activeRunGenByDraftId.get(draftId) === runGen) {
          this.runningJobPromises.delete(draftId);
        }
      }
    })();

    this.runningJobPromises.set(draftId, jobPromise);
    return initial;
  }

  /** Awaits a running background draft job to settle (used by `prepareImageRig` and tests). */
  async waitForDraft(draftId: string): Promise<AutoRigDraftRecord> {
    const running = this.runningJobPromises.get(draftId);
    if (running) return running;
    const existing = this.drafts.get(draftId);
    if (!existing) throw new Error(`未找到自动绑定任务：${draftId}`);
    return existing;
  }

  /** V2: Prepare read-only skeleton recognition from a Project image Asset and await completion. */
  async prepareImageRig(input: {
    readonly project: Project;
    readonly projectRoot: string;
    readonly sourceAssetId: string;
    readonly characterId?: string;
    readonly expectedRevision: number;
    readonly options?: AutoRigPrepareImageOptions;
  }): Promise<AutoRigDraftRecord> {
    const started = this.startImageRigJob(input);
    const settled = await this.waitForDraft(started.draftId);
    if (settled.status === 'failed') {
      throw new Error(settled.error ?? '整图骨骼识别失败。');
    }
    return settled;
  }

  /** R013: Retries a failed or cancelled image recognition job with the same parameters. */
  retryImageRigJob(draftId: string, project: Project): AutoRigDraftRecord {
    const existing = this.drafts.get(draftId);
    if (!existing || !existing.sourceAssetId) {
      throw new Error(`无法重试任务：未找到草稿 ${draftId}。`);
    }
    if (existing.projectId !== project.id) {
      throw new Error('草稿所属工程与当前工程不一致，请重新识别。');
    }
    return this.startImageRigJob({
      draftId,
      project,
      projectRoot: existing.projectRoot,
      sourceAssetId: existing.sourceAssetId,
      ...(existing.characterId ? { characterId: existing.characterId } : {}),
      expectedRevision: existing.expectedRevision,
      ...(existing.prepareOptions ? { options: existing.prepareOptions } : {}),
    });
  }

  /**
   * R004 + R012 + R014: Edits a draft's joint positions, semantic slots, skip flags,
   * selected person index (multi-person switch), split options, or regenerates/restores
   * a single split part without full recompute.
   * Recomputes ALL child bone `restLocal`, `length`, and parent-child wiring top-down!
   */
  editDraft(
    draftId: string,
    patch: {
      readonly personIndex?: number;
      readonly jointEdits?: readonly {
        readonly key: string;
        readonly worldHead?: { readonly x: number; readonly y: number };
        readonly worldTail?: { readonly x: number; readonly y: number };
        readonly semanticSlot?: CharacterSemanticSlot;
        readonly name?: string;
        readonly skip?: boolean;
      }[];
      readonly recomputeSplit?: boolean;
      readonly splitOptions?: AutoSplitOptions;
      readonly regeneratePartSlot?: CharacterSemanticSlot;
      readonly restorePartSlot?: CharacterSemanticSlot;
    },
  ): AutoRigDraftRecord {
    const draft = this.drafts.get(draftId);
    if (!draft) throw new Error(`未找到自动绑定草稿：${draftId}`);

    let imageRecognition = draft.imageRecognition;
    let plannedBones = [...draft.plannedBones];
    let splitResult = draft.splitResult;
    let originalSplitParts = draft.originalSplitParts;
    let warnings = [...draft.warnings];
    // R027: Preserve chronological local include/exclude mask operations so partial overlaps
    // ONLY override overlapping pixels while keeping non-overlapping pixels of prior edits intact!
    const appendRecordOps = (
      ops: AutoSplitMaskOperation[],
      record: Readonly<Record<string, readonly SplitPartCropRect[]>> | undefined,
      mode: 'include' | 'exclude',
    ): void => {
      if (!record) return;
      for (const [slotKey, rects] of Object.entries(record)) {
        const slot = slotKey as CharacterSemanticSlot;
        if (rects.length === 0) {
          for (let i = ops.length - 1; i >= 0; i -= 1) {
            if (ops[i]!.slot === slot && ops[i]!.mode === mode) ops.splice(i, 1);
          }
          continue;
        }
        for (const rect of rects) {
          ops.push({ slot, mode, rect });
        }
      }
    };

    const nextMaskOperations: AutoSplitMaskOperation[] = [
      ...(draft.lastSplitOptions?.maskOperations ?? []),
    ];
    // Migrate any legacy unordered overrides/excludes into ordered operations once
    if (nextMaskOperations.length === 0) {
      appendRecordOps(nextMaskOperations, draft.lastSplitOptions?.maskOverrides, 'include');
      appendRecordOps(nextMaskOperations, draft.lastSplitOptions?.maskExcludes, 'exclude');
    }
    appendRecordOps(nextMaskOperations, patch.splitOptions?.maskOverrides, 'include');
    appendRecordOps(nextMaskOperations, patch.splitOptions?.maskExcludes, 'exclude');
    if (patch.splitOptions?.maskOperations?.length) {
      nextMaskOperations.push(...patch.splitOptions.maskOperations);
    }
    if (patch.restorePartSlot) {
      for (let i = nextMaskOperations.length - 1; i >= 0; i -= 1) {
        if (nextMaskOperations[i]!.slot === patch.restorePartSlot) {
          nextMaskOperations.splice(i, 1);
        }
      }
    }

    const mergedSplitOptions: AutoSplitOptions = {
      ...(draft.lastSplitOptions ?? {}),
      ...(patch.splitOptions ?? {}),
      maskOverrides: undefined,
      maskExcludes: undefined,
      ...(nextMaskOperations.length > 0 ? { maskOperations: nextMaskOperations } : { maskOperations: undefined }),
      ...(patch.splitOptions?.drawOrderOverrides || draft.lastSplitOptions?.drawOrderOverrides
        ? {
            drawOrderOverrides: {
              ...(draft.lastSplitOptions?.drawOrderOverrides ?? {}),
              ...(patch.splitOptions?.drawOrderOverrides ?? {}),
            },
          }
        : {}),
    };

    // R012: Multi-person target switch genuinely refreshes recognition, plannedBones & split preview!
    if (
      patch.personIndex !== undefined &&
      draft.sourceRgba &&
      draft.imageRecognition &&
      patch.personIndex !== draft.imageRecognition.selectedPersonIndex
    ) {
      imageRecognition = recognizeImageSkeleton(draft.sourceRgba, {
        ...(draft.prepareOptions ?? {}),
        personIndex: patch.personIndex,
      });
      plannedBones = recomputePlannedBonesHierarchy(imageRecognition.bones);
      warnings = [...imageRecognition.warnings];
      if (draft.splitResult || patch.recomputeSplit) {
        splitResult = splitCharacterImageIntoParts(
          draft.sourceRgba,
          imageRecognition.personMask,
          plannedBones,
          mergedSplitOptions,
        );
        originalSplitParts = new Map(splitResult.parts.map((p) => [p.slot, p] as const));
        warnings = [...imageRecognition.warnings, ...splitResult.warnings];
      }
    }

    if (patch.jointEdits?.length) {
      const editByKey = new Map(patch.jointEdits.map((e) => [e.key, e] as const));
      const patched = plannedBones.map((bone) => {
        const edit = editByKey.get(bone.key) ?? (bone.semanticSlot ? editByKey.get(bone.semanticSlot) : undefined);
        if (!edit) return bone;
        const nextHead = edit.worldHead ?? bone.worldHead;
        const nextTail = edit.worldTail ?? bone.worldTail;
        const nextLen = Math.max(4, Math.hypot(nextTail.x - nextHead.x, nextTail.y - nextHead.y));
        return {
          ...bone,
          worldHead: nextHead,
          worldTail: nextTail,
          length: nextLen,
          ...(edit.semanticSlot !== undefined ? { semanticSlot: edit.semanticSlot } : {}),
          ...(edit.name !== undefined ? { name: edit.name } : {}),
          ...(edit.skip !== undefined ? { skipped: edit.skip } : {}),
          status: 'manual' as const,
          confidence: 1,
        };
      });
      // R004: Recompute parent-relative restLocal, length, and skipped-ancestor reparenting
      // across the ENTIRE hierarchy so child/elbow/knee restLocal stays mathematically exact!
      plannedBones = recomputePlannedBonesHierarchy(patched);
    }

    // R014: Single-part regeneration inside the draft (without rebuilding untouched parts!)
    if (patch.regeneratePartSlot && draft.sourceRgba && imageRecognition) {
      const baseSplit = splitResult ?? splitCharacterImageIntoParts(
        draft.sourceRgba,
        imageRecognition.personMask,
        plannedBones,
        mergedSplitOptions,
      );
      if (!originalSplitParts) {
        originalSplitParts = new Map(baseSplit.parts.map((p) => [p.slot, p] as const));
      }
      const regenerated = regenerateSingleSplitPart(
        draft.sourceRgba,
        baseSplit,
        plannedBones,
        patch.regeneratePartSlot,
        { ...mergedSplitOptions, personMask: imageRecognition.personMask },
      );
      if (!regenerated) {
        throw new Error(`未能重新生成部位“${patch.regeneratePartSlot}”，请调整蒙版或骨骼后再试。`);
      }
      const nextParts = baseSplit.parts.some((p) => p.slot === patch.regeneratePartSlot)
        ? baseSplit.parts.map((p) => (p.slot === patch.regeneratePartSlot ? regenerated : p))
        : [...baseSplit.parts, regenerated];
      splitResult = { ...baseSplit, parts: nextParts };
      warnings = [...imageRecognition.warnings, ...splitResult.warnings];
    } else if (patch.restorePartSlot && splitResult && originalSplitParts) {
      // R014: Restore a single regenerated part back to its original auto-split snapshot
      const original = originalSplitParts.get(patch.restorePartSlot);
      if (original) {
        splitResult = {
          ...splitResult,
          parts: splitResult.parts.map((p) => (p.slot === patch.restorePartSlot ? original : p)),
        };
      }
    } else if (patch.recomputeSplit && draft.sourceRgba && imageRecognition) {
      splitResult = splitCharacterImageIntoParts(
        draft.sourceRgba,
        imageRecognition.personMask,
        plannedBones,
        mergedSplitOptions,
      );
      if (!originalSplitParts) {
        originalSplitParts = new Map(splitResult.parts.map((p) => [p.slot, p] as const));
      }
      warnings = [...imageRecognition.warnings, ...splitResult.warnings];
    }

    const updated: AutoRigDraftRecord = {
      ...draft,
      updatedAt: new Date().toISOString(),
      ...(imageRecognition ? { imageRecognition } : {}),
      plannedBones,
      lastSplitOptions: mergedSplitOptions,
      ...(splitResult ? { splitResult } : {}),
      ...(originalSplitParts ? { originalSplitParts } : {}),
      warnings,
    };
    return this.storeDraft(updated);
  }

  /**
   * V3 + R001: Generates a multi-bone bitmap mesh skin from real PNG pixels on disk.
   * Returns BOTH pure `skin` (for safe live-store attach in Renderer without stale overwrite)
   * AND `project` (for direct service/integration callers).
   */
  async generateAndAttachBitmapSkin(input: {
    readonly project: Project;
    readonly projectRoot: string;
    readonly characterId: string;
    readonly partId?: string;
    readonly options?: Omit<BitmapSkinMeshGenerateOptions, 'partId' | 'imageToCharacter'>;
  }): Promise<{
    readonly project: Project;
    readonly skin: CharacterBitmapSkin;
    readonly skinId: string;
    readonly partId: string;
    readonly sourceAssetId: string;
    readonly vertexCount: number;
    readonly triangleCount: number;
  }> {
    const character = input.project.characters.find((c) => c.id === input.characterId);
    if (!character || character.mode !== 'adaptive-parts') {
      throw new Error('生成位图蒙皮网格需要分件角色。');
    }
    if (!character.bones?.length) {
      throw new Error('请先为角色创建或自动识别骨骼，再生成蒙皮网格。');
    }
    const targetPart = input.partId
      ? character.parts.find((p) => p.partId === input.partId)
      : character.parts[0];
    if (!targetPart) throw new Error('未找到目标角色部件。');
    const resolvedVisual = resolveCharacterPartVisualSource(targetPart);
    if (resolvedVisual.kind !== 'image') {
      throw new Error('位图蒙皮仅适用于位图图片部件。');
    }
    const asset = input.project.assets.find((a) => a.id === resolvedVisual.assetId && a.kind === 'image');
    if (!asset) throw new Error('部件引用的图片素材不存在。');

    const absPath = path.resolve(input.projectRoot, asset.relativePath);
    const rgba = await decodeImageFileToRgba(absPath);
    const fg = extractForegroundMask(rgba);

    // R028: Compose formal `cropToSource` (`visualParts.ts` semantics) so cropped/scaled
    // parts align mesh vertices pixel-for-pixel with Stage rendering!
    const mapping = resolvedVisual.imageMapping;
    const cropToSource = {
      a: 1 / mapping.exportScale,
      b: 0,
      c: 0,
      d: 1 / mapping.exportScale,
      tx: mapping.crop.x,
      ty: mapping.crop.y,
    };
    const partToChar = multiplyAffineMatrices(character.sourceRootTransform, targetPart.restTransform);
    const imageToCharacter = multiplyAffineMatrices(partToChar, cropToSource);

    const skin = generateBitmapSkinMesh(
      fg.mask,
      rgba.width,
      rgba.height,
      character.bones,
      {
        ...input.options,
        partId: targetPart.partId,
        imageToCharacter,
      },
    );

    const nextProject = this.bitmapSkinService.attachSkin(input.project, character.id, skin);
    return {
      project: nextProject,
      skin,
      skinId: skin.id,
      partId: targetPart.partId,
      sourceAssetId: asset.id,
      vertexCount: skin.vertices.length,
      triangleCount: skin.triangles.length,
    };
  }

  /**
   * V4 + R001 + R002 + R003: Atomically materializes split/inpainted parts as formal Project PNG
   * Assets + `derivedSource` + AdaptivePartsCharacter + bound skeleton inside ONE single
   * `AssetImportService` composite `completion` transaction!
   *
   * - Failure anywhere rolls back newly copied PNG files while protecting pre-existing assets.
   * - Concurrent or repeated confirmation with the same `draftId` + `operationId` returns the
   *   exact committed receipt without creating duplicates (R002).
   */
  async materializeSplitDraft(input: {
    readonly draftId: string;
    readonly project: Project;
    readonly projectRoot: string;
    readonly baseRevision: number;
    readonly assetImportService: AssetImportService;
    readonly openInstanceId?: number;
    readonly settleRecoveredSave?: (projectRoot: string, saved: Project, baseRevision: number, openInstanceId: number) => boolean;
    readonly operationId?: string;
    readonly forceNew?: boolean;
    readonly characterName?: string;
    readonly extractOnly?: boolean;
    readonly bindSkeleton?: boolean;
  }): Promise<AutoRigMaterializeSplitResult> {
    const draft = this.drafts.get(input.draftId);
    if (!draft) throw new Error(`未找到拆件草稿：${input.draftId}`);
    this.assertDraftContext(draft, input.project, input.projectRoot);
    if (!draft.sourceRgba || !draft.imageRecognition) {
      throw new Error('草稿缺少源图识别数据，无法执行自动拆件。');
    }

    const opKind = input.extractOnly ? 'split-extract' : 'split-character';
    const opKey = `${draft.draftId}:${opKind}:${input.operationId ?? 'default'}`;

    // R002: Join concurrent in-flight commit or return idempotent receipt on retry!
    if (!input.forceNew) {
      const inflight = this.inFlightCommits.get(opKey) as Promise<AutoRigMaterializeSplitResult> | undefined;
      if (inflight) return inflight;
      const previous = this.committedReceipts.get(opKey) as AutoRigMaterializeSplitResult | undefined;
      if (previous) {
        const stillPresent = previous.characterId
          ? input.project.characters.some((c) => c.id === previous.characterId)
          : previous.assetIds.every((id) => input.project.assets.some((a) => a.id === id));
        if (stillPresent) {
          return { ...previous, project: input.project, alreadyCommitted: true };
        }
      }
    }

    const runCommit = (async (): Promise<AutoRigMaterializeSplitResult> => {
      const split = draft.splitResult ?? splitCharacterImageIntoParts(
        draft.sourceRgba!,
        draft.imageRecognition!.personMask,
        draft.plannedBones,
        draft.lastSplitOptions,
      );
      if (split.parts.length === 0) {
        throw new Error('未生成可导出的拆件部件。');
      }

      const tempFiles: { filePath: string; sha256: string; part: AutoSplitPartResult }[] = [];
      const baseName = (input.characterName ?? '角色').replace(/[^\w\u4e00-\u9fff-]+/gu, '_').slice(0, 24);
      const plannedCharacterId = input.extractOnly ? undefined : randomUUID();
      const stableOperationId = plannedCharacterId ?? input.operationId ?? randomUUID();

      let committedAssetIds: string[] = [];
      let committedBoneIds: readonly string[] | undefined;
      let committedPartBaselines: Array<
        readonly [string, { readonly crop: SplitPartCropRect; readonly restTransform: AutoSplitPartResult['restTransform'] }]
      > = [];

      try {
        for (const part of split.parts) {
          const tmpPath = path.join(os.tmpdir(), `${baseName}_${part.slot.replace('.', '_')}_${randomUUID().slice(0, 8)}.png`);
          await writeRgbaToPngFile(tmpPath, part.rgba);
          const sha256 = await sha256OfFile(tmpPath);
          tempFiles.push({ filePath: tmpPath, sha256, part });
        }

        const imageHashes = new Set(tempFiles.map((f) => f.sha256));

        // R003: Single atomic AssetImportService composite completion transaction!
        const completion: AssetImportCompletion = {
          ...(input.openInstanceId !== undefined ? { openInstanceId: input.openInstanceId } : {}),
          operationId: stableOperationId,
          imageHashes,
          hasCommitted: (diskProject) => {
            if (plannedCharacterId) {
              return diskProject.characters.some((c) => c.id === plannedCharacterId);
            }
            return false;
          },
          settleRecoveredSave: (recoveredProject) => {
            if (input.settleRecoveredSave && input.openInstanceId !== undefined) {
              return input.settleRecoveredSave(input.projectRoot, recoveredProject, input.baseRevision, input.openInstanceId);
            }
            if (plannedCharacterId) {
              return recoveredProject.characters.some((c) => c.id === plannedCharacterId);
            }
            return true;
          },
          apply: (withAssets, results) => {
            const partAssetIds: string[] = [];
            const assetIdByPartKey = new Map<string, string>();
            const derivedUpdates = new Map<string, { partSlot: string; inpainted: boolean }>();

            for (let i = 0; i < tempFiles.length; i += 1) {
              const res = results[i];
              const part = tempFiles[i]!.part;
              const asset = res?.asset;
              if (!asset) {
                throw new Error(`拆件“${part.displayName}”导入失败：${res?.message ?? '未知错误'}`);
              }
              partAssetIds.push(asset.id);
              assetIdByPartKey.set(part.partKey, asset.id);
              if (res?.status === 'imported') {
                derivedUpdates.set(asset.id, {
                  partSlot: part.slot,
                  inpainted: part.inpaintedPixelCount > 0,
                });
              }
            }

            let nextProject = ProjectSchema.parse({
              ...withAssets,
              assets: withAssets.assets.map((asset) => {
                const info = derivedUpdates.get(asset.id);
                if (!info || asset.kind !== 'image') return asset;
                return {
                  ...asset,
                  usage: 'character',
                  derivedSource: {
                    ...(draft.sourceAssetId ? { sourceAssetId: draft.sourceAssetId } : {}),
                    origin: input.extractOnly
                      ? 'autorig-extract'
                      : info.inpainted
                        ? 'autorig-inpaint'
                        : 'autorig-split',
                    partSlot: info.partSlot,
                  },
                };
              }),
            });

            committedAssetIds = partAssetIds;
            committedPartBaselines = tempFiles.flatMap(({ part }, i) => {
              const asset = results[i]?.asset;
              return asset ? [[asset.id, { crop: part.crop, restTransform: part.restTransform }] as const] : [];
            });

            if (input.extractOnly) {
              return nextProject;
            }

            const characterParts: CharacterPart[] = [];
            const partIdBySlot = new Map<CharacterSemanticSlot, string>();
            for (const part of split.parts) {
              const assetId = assetIdByPartKey.get(part.partKey);
              if (!assetId) continue;
              const partId = randomUUID();
              partIdBySlot.set(part.slot, partId);
              const initialImageMapping = {
                sourceWidth: part.crop.width,
                sourceHeight: part.crop.height,
                crop: { x: 0, y: 0, width: part.crop.width, height: part.crop.height },
                exportScale: 1,
              };
              characterParts.push({
                partId,
                source: {
                  kind: 'manual',
                  sourceId: `autorig-split:${part.slot}:${assetId}`,
                },
                displayName: part.displayName,
                assetId,
                imageMapping: initialImageMapping,
                restTransform: part.restTransform,
                drawOrder: part.drawOrder,
                visible: true,
                autoRigBaseline: {
                  crop: part.crop,
                  restTransform: part.restTransform,
                  originalCrop: part.crop,
                  originalRestTransform: part.restTransform,
                  originalAssetId: assetId,
                  originalImageMapping: initialImageMapping,
                  ...(draft.sourceAssetId ? { sourceAssetId: draft.sourceAssetId } : {}),
                  slot: part.slot,
                },
              });
            }

            if (characterParts.length === 0) {
              throw new Error('拆件图片写入失败，未能创建分件角色。');
            }

            characterParts.sort((a, b) => a.drawOrder - b.drawOrder);
            const normalizedParts: CharacterPart[] = characterParts.map((part, index) => ({
              ...part,
              drawOrder: index,
            }));

            const existingNames = new Set(nextProject.characters.map((c) => c.name.trim().toLocaleLowerCase()));
            let desiredName = (input.characterName?.trim() || '自动拆件角色').slice(0, 60);
            for (let suffix = 2; existingNames.has(desiredName.toLocaleLowerCase()); suffix += 1) {
              desiredName = `${(input.characterName?.trim() || '自动拆件角色').slice(0, 52)} (${suffix})`;
            }

            const characterId = plannedCharacterId!;
            const defaultVoiceId = randomUUID();
            const voiceProfiles = [
              ...nextProject.voiceProfiles,
              { id: defaultVoiceId, name: `${desiredName} 音色`, characterId, locale: 'zh-CN', rate: 1, pitch: 0 },
            ];
            const createdCharacter: AdaptivePartsCharacter = AdaptivePartsCharacterSchema.parse({
              id: characterId,
              name: desiredName,
              mode: 'adaptive-parts',
              defaultVoiceProfileId: defaultVoiceId,
              defaultScale: 1,
              defaultFlipX: false,
              sourceRootTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
              parts: normalizedParts,
            });

            nextProject = ProjectSchema.parse({
              ...nextProject,
              updatedAt: new Date().toISOString(),
              voiceProfiles,
              characters: [...nextProject.characters, createdCharacter],
            });

            if (input.bindSkeleton !== false) {
              const bonesWithParts: AutoRigPlannedBone[] = recomputePlannedBonesHierarchy(draft.plannedBones).map((bone) => {
                const boundPartId = bone.semanticSlot ? partIdBySlot.get(bone.semanticSlot) : undefined;
                return boundPartId ? { ...bone, partId: boundPartId } : bone;
              });
              const applied = applyAutoRigPlan(nextProject, characterId, bonesWithParts);
              nextProject = applied.project;
              committedBoneIds = applied.boneIds;
            }

            return nextProject;
          },
        };

        const importOp = await input.assetImportService.importCandidates({
          projectRoot: input.projectRoot,
          project: input.project,
          baseRevision: input.baseRevision,
          candidates: tempFiles.map(({ filePath }) => ({
            sourcePath: filePath,
            declaredMimeType: 'image/png',
          })),
        }, completion);

        if (!importOp.projectChanged) {
          throw new Error('拆件事务未成功提交，已安全回滚。');
        }

        const nextEffectiveBaselines = new Map(draft.effectivePartBaselinesByAssetId ?? []);
        for (const [assetId, baseline] of committedPartBaselines) {
          nextEffectiveBaselines.set(assetId, baseline);
        }
        this.storeDraft({
          ...draft,
          ...(plannedCharacterId ? { committedCharacterId: plannedCharacterId } : {}),
          committedAssetIds,
          effectivePartBaselinesByAssetId: nextEffectiveBaselines,
        });

        const receipt: AutoRigMaterializeSplitResult = {
          project: importOp.project,
          savedRevision: importOp.savedRevision,
          assetIds: committedAssetIds,
          ...(plannedCharacterId ? { characterId: plannedCharacterId } : {}),
          ...(committedBoneIds ? { boneIds: committedBoneIds } : {}),
          alreadyCommitted: false,
        };
        this.recordCommittedReceipt(opKey, receipt);
        return receipt;
      } finally {
        await Promise.all(tempFiles.map(({ filePath }) => unlink(filePath).catch(() => undefined)));
      }
    })();

    this.inFlightCommits.set(opKey, runCommit);
    try {
      return await runCommit;
    } finally {
      this.inFlightCommits.delete(opKey);
    }
  }

  /**
   * R014: Regenerates ONE part from a prepared split draft (or an existing split Character's
   * source image) and replaces that single Part's image Asset IN PLACE inside ONE atomic
   * `AssetImportService` composite transaction!
   *
   * Strictly preserves:
   * - Original `partId`, `boneId`, `drawOrder`, `bitmapSkins`, `actions`, `shotMotion`,
   *   and all untouched parts & animations!
   * - Updates only the target Part's `assetId`/`visualSource`, `imageMapping`, and
   *   compensates `restTransform` only for any crop-origin delta so world pivot stays exact!
   */
  async regenerateAndReplaceSplitPart(input: {
    readonly draftId: string;
    readonly project: Project;
    readonly projectRoot: string;
    readonly baseRevision: number;
    readonly assetImportService: AssetImportService;
    readonly characterId: string;
    readonly partId: string;
    readonly slot: CharacterSemanticSlot;
    readonly openInstanceId?: number;
    readonly settleRecoveredSave?: (projectRoot: string, saved: Project, baseRevision: number, openInstanceId: number) => boolean;
    readonly operationId?: string;
    readonly splitOptions?: AutoSplitOptions;
    readonly restoreOriginal?: boolean;
  }): Promise<AutoRigReplaceSplitPartResult> {
    const draft = this.drafts.get(input.draftId);
    if (!draft) throw new Error(`未找到拆件草稿：${input.draftId}`);
    this.assertDraftContext(draft, input.project, input.projectRoot);
    if (!draft.sourceRgba || !draft.imageRecognition) {
      throw new Error('草稿缺少源图识别数据，无法单件重生成。');
    }

    const opKey = `${draft.draftId}:part-replace:${input.characterId}:${input.partId}:${input.operationId ?? 'default'}`;
    const inflight = this.inFlightCommits.get(opKey) as Promise<AutoRigReplaceSplitPartResult> | undefined;
    if (inflight) return inflight;
    const prev = this.committedReceipts.get(opKey) as AutoRigReplaceSplitPartResult | undefined;
    if (prev && input.operationId) {
      const char = input.project.characters.find((c) => c.id === prev.characterId);
      const part = char?.mode === 'adaptive-parts' ? char.parts.find((p) => p.partId === prev.partId) : undefined;
      const partAssetId = part?.visualSource?.kind === 'image' ? part.visualSource.assetId : part?.assetId;
      if (part && partAssetId === prev.newAssetId) {
        return { ...prev, project: input.project, alreadyCommitted: true };
      }
    }

    const runReplace = (async (): Promise<AutoRigReplaceSplitPartResult> => {
      const character = input.project.characters.find((c) => c.id === input.characterId);
      if (!character || character.mode !== 'adaptive-parts') {
        throw new Error('目标角色必须是分件角色。');
      }
      const targetPart = character.parts.find((p) => p.partId === input.partId);
      if (!targetPart) {
        throw new Error(`目标角色中未找到部件：${input.partId}`);
      }
      // R030: Never treat an FLA Graphic part as a bitmap image part!
      if (targetPart.visualSource?.kind === 'fla-graphic') {
        throw new Error('单部件图片换源仅支持位图图片部件，不支持 FLA Graphic 部件。');
      }

      const previousAssetId = targetPart.visualSource?.kind === 'image'
        ? targetPart.visualSource.assetId
        : targetPart.assetId;
      const partBaselineKey = previousAssetId ? `${input.characterId}:${input.partId}:${previousAssetId}` : undefined;

      // R031: Exact restore from persisted original committed part asset + authentic original geometry/mapping
      // (survives brand-new drafts with different split params/joints/masks, cold restarts, and asset dedup!).
      if (input.restoreOriginal && targetPart.autoRigBaseline?.originalAssetId) {
        const persistedOrigAssetId = targetPart.autoRigBaseline.originalAssetId;
        const origAsset = input.project.assets.find(
          (a): a is Extract<Project['assets'][number], { kind: 'image' }> =>
            a.id === persistedOrigAssetId && a.kind === 'image',
        );
        if (!origAsset) {
          throw new Error(
            '无法精确恢复原始分件：该部件持久化的原始分件素材已不存在，当前部件保持不变；如需重新生成，请直接执行部件重生成。',
          );
        }
        const assetHealth = await inspectGenesisAsset(input.projectRoot, origAsset);
        if (assetHealth !== 'ready') {
          throw new Error(
            '无法精确恢复原始分件：原始分件素材文件缺失或已损坏，当前部件保持不变；如需重新生成，请直接执行部件重生成。',
          );
        }

        const persistedOrigMapping = targetPart.autoRigBaseline.originalImageMapping;
        const restoredImageMapping =
          persistedOrigMapping && isImageMappingValidForAsset(persistedOrigMapping, origAsset)
            ? { ...persistedOrigMapping }
            : {
                sourceWidth: origAsset.width,
                sourceHeight: origAsset.height,
                crop: { x: 0, y: 0, width: origAsset.width, height: origAsset.height },
                exportScale: 1,
              };
        const restoredCrop: SplitPartCropRect =
          targetPart.autoRigBaseline.originalCrop ?? {
            x: 0,
            y: 0,
            width: origAsset.width,
            height: origAsset.height,
          };
        const restoredRestTransform =
          targetPart.autoRigBaseline.originalRestTransform ?? targetPart.restTransform;
        const restoredSlot = targetPart.autoRigBaseline.slot ?? input.slot;

        const restoreCompletion: AssetImportCompletion = {
          ...(input.openInstanceId !== undefined ? { openInstanceId: input.openInstanceId } : {}),
          operationId: input.operationId ?? randomUUID(),
          imageHashes: new Set(),
          settleRecoveredSave: (recoveredProject) => {
            if (input.settleRecoveredSave && input.openInstanceId !== undefined) {
              return input.settleRecoveredSave(input.projectRoot, recoveredProject, input.baseRevision, input.openInstanceId);
            }
            const c = recoveredProject.characters.find((x) => x.id === input.characterId);
            return Boolean(
              c?.mode === 'adaptive-parts' &&
                c.parts.some(
                  (p) =>
                    p.partId === input.partId &&
                    (p.visualSource?.kind === 'image' ? p.visualSource.assetId : p.assetId) === origAsset.id,
                ),
            );
          },
          apply: (withAssets) => {
            const liveOrigAsset = withAssets.assets.find(
              (a): a is Extract<Project['assets'][number], { kind: 'image' }> =>
                a.id === origAsset.id && a.kind === 'image',
            );
            if (!liveOrigAsset) {
              throw new Error('无法精确恢复原始分件：原始分件素材已不存在，当前部件保持不变。');
            }
            const updatedCharacters = withAssets.characters.map((c) => {
              if (c.id !== input.characterId || c.mode !== 'adaptive-parts') return c;
              let oldCropForSkin: SplitPartCropRect | null = null;
              const nextParts = c.parts.map((p) => {
                if (p.partId !== input.partId) return p;
                const currentBaseline =
                  p.autoRigBaseline ??
                  (partBaselineKey ? draft.effectivePartBaselinesByAssetId?.get(partBaselineKey) : undefined);
                const baseRest = currentBaseline?.restTransform;
                const invBaseRest = baseRest ? invertAffineMatrix(baseRest) : null;
                const preservedRestTransform = invBaseRest
                  ? multiplyAffineMatrices(
                      multiplyAffineMatrices(p.restTransform, invBaseRest),
                      restoredRestTransform,
                    )
                  : p.restTransform;
                oldCropForSkin = currentBaseline?.crop ?? null;

                const nextAutoRigBaseline = {
                  crop: restoredCrop,
                  restTransform: restoredRestTransform,
                  originalCrop: restoredCrop,
                  originalRestTransform: restoredRestTransform,
                  originalAssetId: origAsset.id,
                  originalImageMapping: restoredImageMapping,
                  ...(p.autoRigBaseline?.sourceAssetId
                    ? { sourceAssetId: p.autoRigBaseline.sourceAssetId }
                    : draft.sourceAssetId
                      ? { sourceAssetId: draft.sourceAssetId }
                      : {}),
                  slot: restoredSlot,
                };

                if (p.visualSource?.kind === 'image') {
                  return {
                    ...p,
                    visualSource: {
                      kind: 'image' as const,
                      assetId: origAsset.id,
                      imageMapping: restoredImageMapping,
                    },
                    ...(p.assetId !== undefined ? { assetId: origAsset.id } : {}),
                    ...(p.imageMapping !== undefined ? { imageMapping: restoredImageMapping } : {}),
                    restTransform: preservedRestTransform,
                    autoRigBaseline: nextAutoRigBaseline,
                  };
                }

                return {
                  ...p,
                  assetId: origAsset.id,
                  imageMapping: restoredImageMapping,
                  restTransform: preservedRestTransform,
                  autoRigBaseline: nextAutoRigBaseline,
                };
              });

              const nextBitmapSkins =
                oldCropForSkin && c.bitmapSkins?.some((s) => s.partId === input.partId)
                  ? c.bitmapSkins.map((skin) => {
                      if (skin.partId !== input.partId) return skin;
                      const oldC = oldCropForSkin!;
                      if (
                        oldC.x === restoredCrop.x &&
                        oldC.y === restoredCrop.y &&
                        oldC.width === restoredCrop.width &&
                        oldC.height === restoredCrop.height
                      ) {
                        return skin;
                      }
                      const dx = oldC.x - restoredCrop.x;
                      const dy = oldC.y - restoredCrop.y;
                      return {
                        ...skin,
                        vertices: skin.vertices.map((v) => ({
                          ...v,
                          u: v.u + dx,
                          v: v.v + dy,
                        })),
                      };
                    })
                  : c.bitmapSkins;

              return AdaptivePartsCharacterSchema.parse({
                ...c,
                parts: nextParts,
                ...(nextBitmapSkins ? { bitmapSkins: nextBitmapSkins } : {}),
              });
            });

            return ProjectSchema.parse({
              ...withAssets,
              updatedAt: new Date().toISOString(),
              characters: updatedCharacters,
            });
          },
        };

        const restoreOp = await input.assetImportService.importCandidates({
          projectRoot: input.projectRoot,
          project: input.project,
          baseRevision: input.baseRevision,
          candidates: [],
        }, restoreCompletion);

        if (!restoreOp.projectChanged) {
          throw new Error('原始分件恢复事务未提交，已保持当前部件不变。');
        }

        const latestDraft = this.drafts.get(draft.draftId) ?? draft;
        const nextBaselines = new Map(latestDraft.effectivePartBaselinesByAssetId ?? []);
        nextBaselines.set(`${input.characterId}:${input.partId}:${origAsset.id}`, {
          crop: restoredCrop,
          restTransform: restoredRestTransform,
        });
        nextBaselines.set(origAsset.id, {
          crop: restoredCrop,
          restTransform: restoredRestTransform,
        });
        this.storeDraft({
          ...latestDraft,
          effectivePartBaselinesByAssetId: nextBaselines,
        });

        const restoreReceipt: AutoRigReplaceSplitPartResult = {
          project: restoreOp.project,
          savedRevision: restoreOp.savedRevision,
          characterId: input.characterId,
          partId: input.partId,
          newAssetId: origAsset.id,
          ...(previousAssetId ? { previousAssetId } : {}),
          slot: restoredSlot,
          inpaintedPixelCount: 0,
          alreadyCommitted: false,
        };
        this.recordCommittedReceipt(opKey, restoreReceipt);
        return restoreReceipt;
      }

      const replaceMaskOps: AutoSplitMaskOperation[] = [
        ...(draft.lastSplitOptions?.maskOperations ?? []),
      ];
      if (input.splitOptions?.maskOverrides) {
        for (const [slotKey, rects] of Object.entries(input.splitOptions.maskOverrides)) {
          for (const rect of rects) replaceMaskOps.push({ slot: slotKey as CharacterSemanticSlot, mode: 'include', rect });
        }
      }
      if (input.splitOptions?.maskExcludes) {
        for (const [slotKey, rects] of Object.entries(input.splitOptions.maskExcludes)) {
          for (const rect of rects) replaceMaskOps.push({ slot: slotKey as CharacterSemanticSlot, mode: 'exclude', rect });
        }
      }
      if (input.splitOptions?.maskOperations?.length) {
        replaceMaskOps.push(...input.splitOptions.maskOperations);
      }
      const mergedOpts: AutoSplitOptions = {
        ...(draft.lastSplitOptions ?? {}),
        ...(input.splitOptions ?? {}),
        maskOverrides: undefined,
        maskExcludes: undefined,
        ...(replaceMaskOps.length > 0 ? { maskOperations: replaceMaskOps } : { maskOperations: undefined }),
      };

      let partDraft: AutoSplitPartResult | null = null;
      if (input.restoreOriginal) {
        // R031: Legacy part without persisted `originalAssetId`: only restore from the SAME draft
        // that actually materialized this character (and whose crop matches any persisted originalCrop).
        // Never pretend an approximate regeneration from a brand-new draft is an exact restore!
        const sameDraftOrig =
          draft.committedCharacterId === input.characterId
            ? draft.originalSplitParts?.get(input.slot)
            : undefined;
        const sameDraftMatchesOriginal =
          sameDraftOrig &&
          (!targetPart.autoRigBaseline?.originalCrop ||
            sameCropRect(sameDraftOrig.crop, targetPart.autoRigBaseline.originalCrop));
        if (!sameDraftMatchesOriginal) {
          throw new Error(
            '无法精确恢复原始分件：当前部件缺少持久化的原始分件引用，无法从新草稿精确还原；当前部件保持不变，如需重新生成请直接执行部件重生成。',
          );
        }
        partDraft = sameDraftOrig;
      } else {
        const baseSplit = draft.splitResult ?? splitCharacterImageIntoParts(
          draft.sourceRgba!,
          draft.imageRecognition!.personMask,
          draft.plannedBones,
          mergedOpts,
        );
        partDraft = regenerateSingleSplitPart(
          draft.sourceRgba!,
          baseSplit,
          draft.plannedBones,
          input.slot,
          { ...mergedOpts, personMask: draft.imageRecognition!.personMask },
        );
      }
      if (!partDraft) {
        throw new Error(`未能生成部位“${input.slot}”的替换图片，请检查蒙版区域。`);
      }

      const tmpPath = path.join(os.tmpdir(), `part_regen_${input.slot.replace('.', '_')}_${randomUUID().slice(0, 8)}.png`);
      try {
        await writeRgbaToPngFile(tmpPath, partDraft.rgba);
        const sha256 = await sha256OfFile(tmpPath);
        let committedNewAssetId = '';

        const completion: AssetImportCompletion = {
          ...(input.openInstanceId !== undefined ? { openInstanceId: input.openInstanceId } : {}),
          operationId: input.operationId ?? randomUUID(),
          imageHashes: new Set([sha256]),
          settleRecoveredSave: (recoveredProject) => {
            if (input.settleRecoveredSave && input.openInstanceId !== undefined) {
              return input.settleRecoveredSave(input.projectRoot, recoveredProject, input.baseRevision, input.openInstanceId);
            }
            const c = recoveredProject.characters.find((x) => x.id === input.characterId);
            return Boolean(
              c?.mode === 'adaptive-parts' &&
                c.parts.some(
                  (p) =>
                    p.partId === input.partId &&
                    (p.visualSource?.kind === 'image' ? p.visualSource.assetId : p.assetId) === committedNewAssetId,
                ),
            );
          },
          apply: (withAssets, results) => {
            const imported = results[0]?.asset;
            if (!imported) {
              throw new Error(`单件重生成图片导入失败：${results[0]?.message ?? '未知错误'}`);
            }
            committedNewAssetId = imported.id;

            const stampedAssets = withAssets.assets.map((asset) => {
              if (asset.id !== imported.id || asset.kind !== 'image' || results[0]?.status !== 'imported') return asset;
              return {
                ...asset,
                usage: 'character' as const,
                derivedSource: {
                  ...(draft.sourceAssetId ? { sourceAssetId: draft.sourceAssetId } : {}),
                  origin: partDraft!.inpaintedPixelCount > 0 ? 'autorig-inpaint' as const : 'autorig-split' as const,
                  partSlot: partDraft!.slot,
                },
              };
            });

            // R014 + R021 + R025 + R029 + R030:
            // - Primary baseline comes from the Part's OWN persisted `p.autoRigBaseline` (survives new drafts,
            //   cold restarts, Undo/Redo, failed rollback, AND deduplicated identical Asset IDs across parts!).
            // - Secondary fallback checks part-scoped memory key (`charId:partId:assetId`) or dimension-matched
            //   draft originalSplitParts for legacy parts without `autoRigBaseline` (never guessing on mismatch!).
            // - Synchronizes explicit `visualSource` (`assetId` + `imageMapping`) AND compatible legacy fields!
            const updatedCharacters = withAssets.characters.map((c) => {
              if (c.id !== input.characterId || c.mode !== 'adaptive-parts') return c;
              let oldCropForSkin: SplitPartCropRect | null = null;
              const nextParts = c.parts.map((p) => {
                if (p.partId !== input.partId) return p;
                const prevImgMap = p.visualSource?.kind === 'image' ? p.visualSource.imageMapping : p.imageMapping;
                const draftFallbackCandidate =
                  draft.originalSplitParts?.get(input.slot) ??
                  draft.splitResult?.parts.find((sp) => sp.slot === input.slot);
                const draftFallbackMatchesDims =
                  draftFallbackCandidate &&
                  (!prevImgMap ||
                    (prevImgMap.crop.x === 0 &&
                      prevImgMap.crop.y === 0 &&
                      prevImgMap.exportScale === 1 &&
                      prevImgMap.crop.width === prevImgMap.sourceWidth &&
                      prevImgMap.crop.height === prevImgMap.sourceHeight &&
                      draftFallbackCandidate.crop.width === prevImgMap.crop.width &&
                      draftFallbackCandidate.crop.height === prevImgMap.crop.height));
                const currentBaseline =
                  p.autoRigBaseline ??
                  (partBaselineKey ? draft.effectivePartBaselinesByAssetId?.get(partBaselineKey) : undefined) ??
                  (draftFallbackMatchesDims ? draftFallbackCandidate : undefined);

                const baseRest = currentBaseline?.restTransform;
                const invBaseRest = baseRest ? invertAffineMatrix(baseRest) : null;
                const preservedRestTransform = invBaseRest
                  ? multiplyAffineMatrices(
                      multiplyAffineMatrices(p.restTransform, invBaseRest),
                      partDraft!.restTransform,
                    )
                  : p.restTransform;

                // R032: A newly generated standalone part PNG ALWAYS uses a full-frame, zero-origin,
                // exportScale=1 imageMapping matching the actual generated PNG dimensions (never reusing
                // a partial crop from prevImgMap whose sourceWidth/sourceHeight happened to match).
                // Restoring an existing original asset uses the dedicated R031 restore branch above and
                // preserves that asset's authentic originalImageMapping.
                const nextAssetWidth = imported.kind === 'image' ? imported.width : partDraft!.crop.width;
                const nextAssetHeight = imported.kind === 'image' ? imported.height : partDraft!.crop.height;
                const nextImageMapping = {
                  sourceWidth: nextAssetWidth,
                  sourceHeight: nextAssetHeight,
                  crop: { x: 0, y: 0, width: nextAssetWidth, height: nextAssetHeight },
                  exportScale: 1,
                };

                oldCropForSkin = currentBaseline?.crop ?? null;

                const isUntouchedLegacyPart =
                  !p.autoRigBaseline ||
                  (!p.autoRigBaseline.originalAssetId &&
                    sameCropRect(p.autoRigBaseline.crop, p.autoRigBaseline.originalCrop));
                const preservedOriginalAssetId =
                  p.autoRigBaseline?.originalAssetId ??
                  (isUntouchedLegacyPart && !input.restoreOriginal
                    ? previousAssetId
                    : input.restoreOriginal
                      ? imported.id
                      : undefined);
                const preservedOriginalImageMapping =
                  p.autoRigBaseline?.originalImageMapping ??
                  (isUntouchedLegacyPart && !input.restoreOriginal
                    ? prevImgMap
                    : input.restoreOriginal
                      ? nextImageMapping
                      : undefined);

                const nextAutoRigBaseline = {
                  crop: partDraft!.crop,
                  restTransform: partDraft!.restTransform,
                  originalCrop: p.autoRigBaseline?.originalCrop ?? currentBaseline?.crop ?? partDraft!.crop,
                  originalRestTransform:
                    p.autoRigBaseline?.originalRestTransform ?? currentBaseline?.restTransform ?? partDraft!.restTransform,
                  ...(preservedOriginalAssetId ? { originalAssetId: preservedOriginalAssetId } : {}),
                  ...(preservedOriginalImageMapping ? { originalImageMapping: preservedOriginalImageMapping } : {}),
                  ...(p.autoRigBaseline?.sourceAssetId
                    ? { sourceAssetId: p.autoRigBaseline.sourceAssetId }
                    : draft.sourceAssetId
                      ? { sourceAssetId: draft.sourceAssetId }
                      : {}),
                  slot: p.autoRigBaseline?.slot ?? partDraft!.slot,
                };

                if (p.visualSource?.kind === 'image') {
                  return {
                    ...p,
                    visualSource: {
                      kind: 'image' as const,
                      assetId: imported.id,
                      imageMapping: nextImageMapping,
                    },
                    ...(p.assetId !== undefined ? { assetId: imported.id } : {}),
                    ...(p.imageMapping !== undefined ? { imageMapping: nextImageMapping } : {}),
                    restTransform: preservedRestTransform,
                    autoRigBaseline: nextAutoRigBaseline,
                  };
                }

                return {
                  ...p,
                  assetId: imported.id,
                  imageMapping: nextImageMapping,
                  restTransform: preservedRestTransform,
                  autoRigBaseline: nextAutoRigBaseline,
                };
              });

              // R021 + R025: Adapt existing bitmapSkin pixel-space UVs for the replaced part using
              // exact translation `(oldC.x - newC.x, oldC.y - newC.y)` from the currently-effective crop
              // so vertices sample the EXACT same source art pixel with zero clamping distortion or drift!
              const nextBitmapSkins =
                oldCropForSkin && c.bitmapSkins?.some((s) => s.partId === input.partId)
                  ? c.bitmapSkins.map((skin) => {
                      if (skin.partId !== input.partId) return skin;
                      const oldC = oldCropForSkin!;
                      const newC = partDraft!.crop;
                      if (
                        oldC.x === newC.x &&
                        oldC.y === newC.y &&
                        oldC.width === newC.width &&
                        oldC.height === newC.height
                      ) {
                        return skin;
                      }
                      const dx = oldC.x - newC.x;
                      const dy = oldC.y - newC.y;
                      return {
                        ...skin,
                        vertices: skin.vertices.map((v) => ({
                          ...v,
                          u: v.u + dx,
                          v: v.v + dy,
                        })),
                      };
                    })
                  : c.bitmapSkins;

              return AdaptivePartsCharacterSchema.parse({
                ...c,
                parts: nextParts,
                ...(nextBitmapSkins ? { bitmapSkins: nextBitmapSkins } : {}),
              });
            });

            return ProjectSchema.parse({
              ...withAssets,
              updatedAt: new Date().toISOString(),
              assets: stampedAssets,
              characters: updatedCharacters,
            });
          },
        };

        const importOp = await input.assetImportService.importCandidates({
          projectRoot: input.projectRoot,
          project: input.project,
          baseRevision: input.baseRevision,
          candidates: [{ sourcePath: tmpPath, declaredMimeType: 'image/png' }],
        }, completion);

        if (!importOp.projectChanged) {
          throw new Error('单件替换事务未提交，已保持原部件不变。');
        }

        // R025 + R029: Also keep part-scoped in-memory baseline map synced ONLY after commit succeeds
        // (primary truth is persisted on `part.autoRigBaseline`, so this works across restarts & deduped assets).
        const latestDraft = this.drafts.get(draft.draftId) ?? draft;
        const nextBaselines = new Map(latestDraft.effectivePartBaselinesByAssetId ?? []);
        const newPartKey = `${input.characterId}:${input.partId}:${committedNewAssetId}`;
        nextBaselines.set(newPartKey, {
          crop: partDraft.crop,
          restTransform: partDraft.restTransform,
        });
        nextBaselines.set(committedNewAssetId, {
          crop: partDraft.crop,
          restTransform: partDraft.restTransform,
        });
        this.storeDraft({
          ...latestDraft,
          effectivePartBaselinesByAssetId: nextBaselines,
        });

        const receipt: AutoRigReplaceSplitPartResult = {
          project: importOp.project,
          savedRevision: importOp.savedRevision,
          characterId: input.characterId,
          partId: input.partId,
          newAssetId: committedNewAssetId,
          ...(previousAssetId ? { previousAssetId } : {}),
          slot: partDraft.slot,
          inpaintedPixelCount: partDraft.inpaintedPixelCount,
          alreadyCommitted: false,
        };
        this.recordCommittedReceipt(opKey, receipt);
        return receipt;
      } finally {
        await unlink(tmpPath).catch(() => undefined);
      }
    })();

    this.inFlightCommits.set(opKey, runReplace);
    try {
      return await runReplace;
    } finally {
      this.inFlightCommits.delete(opKey);
    }
  }

  /**
   * V2/V3/R001/R002/R004/R005: Applies a prepared image rig draft onto a Project:
   * - Validates project/sourceAsset/character identity (R001)
   * - Idempotent per `draftId` + `operationId` (R002)
   * - Honors `mode: 'supplement' | 'rebind'` (default `'supplement'`) so existing Bone IDs,
   *   manual joints, bindPose, bitmapSkins weights, actions, shotMotion & locks survive (R005)!
   * - Returns both pure `plannedBones` + `generatedSkin` AND `project` so Renderer can apply
   *   cleanly onto the LIVE `editorProjectStore` without overwriting concurrent edits (R001)!
   */
  async applyImageRigDraft(input: {
    readonly draftId: string;
    readonly project: Project;
    readonly characterName?: string;
    readonly attachBitmapSkin?: boolean;
    readonly bitmapSkinMode?: 'flexible' | 'rigid-hybrid';
    readonly mode?: AutoRigApplyMode;
    readonly operationId?: string;
    readonly forceNew?: boolean;
  }): Promise<AutoRigApplyImageResult> {
    const draft = this.drafts.get(input.draftId);
    if (!draft) throw new Error(`未找到骨骼识别草稿：${input.draftId}`);
    this.assertDraftContext(draft, input.project);
    if (!draft.sourceAssetId) throw new Error('草稿缺少源图片素材引用。');

    const mode: AutoRigApplyMode = input.mode ?? 'supplement';
    const opKey = `${draft.draftId}:image-rig:${input.operationId ?? 'default'}`;

    if (!input.forceNew) {
      const inflight = this.inFlightCommits.get(opKey) as Promise<AutoRigApplyImageResult> | undefined;
      if (inflight) return inflight;
      const previous = this.committedReceipts.get(opKey) as AutoRigApplyImageResult | undefined;
      // R015 + R022: Treat a prior applyImageRigDraft receipt as `alreadyCommitted` ONLY when
      // its ACTUAL target rig state (bone coordinates, hierarchy, bindPose, skin, and rebind shot
      // cleanliness) is genuinely committed in `input.project` — NOT merely because old IDs exist!
      if (previous && isAutoRigImageResultCommitted(input.project, previous)) {
        return { ...previous, project: input.project, alreadyCommitted: true };
      }
    }

    const runApply = (async (): Promise<AutoRigApplyImageResult> => {
      let nextProject = input.project;
      let characterId = draft.characterId;
      let primaryPartId: string;

      if (characterId) {
        const converted = convertSingleImageCharacterToAdaptiveParts(nextProject, characterId);
        nextProject = converted.project;
        primaryPartId = converted.primaryPartId;
      } else {
        const asset = nextProject.assets.find(
          (a): a is Extract<Project['assets'][number], { kind: 'image' }> =>
            a.id === draft.sourceAssetId && a.kind === 'image',
        );
        if (!asset) throw new Error('源图片素材不存在。');
        const existingNames = new Set(nextProject.characters.map((c) => c.name.trim().toLocaleLowerCase()));
        let desiredName = (input.characterName?.trim() || asset.name).slice(0, 60);
        for (let suffix = 2; existingNames.has(desiredName.toLocaleLowerCase()); suffix += 1) {
          desiredName = `${(input.characterName?.trim() || asset.name).slice(0, 52)} (${suffix})`;
        }
        characterId = randomUUID();
        primaryPartId = randomUUID();
        const defaultVoiceId = randomUUID();
        const voiceProfiles = [
          ...nextProject.voiceProfiles,
          { id: defaultVoiceId, name: `${desiredName} 音色`, characterId, locale: 'zh-CN', rate: 1, pitch: 0 },
        ];
        const created = AdaptivePartsCharacterSchema.parse({
          id: characterId,
          name: desiredName,
          mode: 'adaptive-parts',
          defaultVoiceProfileId: defaultVoiceId,
          defaultScale: 1,
          defaultFlipX: false,
          sourceRootTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
          parts: [{
            partId: primaryPartId,
            source: { kind: 'manual', sourceId: `autorig-image:${asset.id}` },
            displayName: desiredName,
            assetId: asset.id,
            imageMapping: {
              sourceWidth: asset.width,
              sourceHeight: asset.height,
              crop: { x: 0, y: 0, width: asset.width, height: asset.height },
              exportScale: 1,
            },
            restTransform: { a: 1, b: 0, c: 0, d: 1, tx: -asset.width / 2, ty: -asset.height / 2 },
            drawOrder: 0,
            visible: true,
          }],
        });
        nextProject = ProjectSchema.parse({
          ...nextProject,
          updatedAt: new Date().toISOString(),
          voiceProfiles,
          characters: [...nextProject.characters, created],
        });
      }

      // R005 + R017: Inherit V1 supplement/rebind when target character already has bones,
      // preserving original independent `bindPose` on preserved bones in `supplement` mode!
      const targetCharBefore = nextProject.characters.find((c) => c.id === characterId) as AdaptivePartsCharacter;
      const merged = mergePlannedBonesWithExistingSkeleton(targetCharBefore, draft.plannedBones, mode);
      const applied = applyAutoRigPlan(nextProject, characterId, merged.bones, {
        preserveExistingBindPose: mode === 'supplement',
      });
      nextProject = applied.project;

      let skinId: string | undefined;
      let generatedSkin: CharacterBitmapSkin | undefined;
      const charAfterRig = nextProject.characters.find((c) => c.id === characterId) as AdaptivePartsCharacter;
      const alreadyHasSkinForPart = charAfterRig.bitmapSkins?.some((s) => s.partId === primaryPartId) ?? false;

      if (
        input.attachBitmapSkin &&
        draft.sourceRgba &&
        draft.imageRecognition &&
        (mode === 'rebind' || !alreadyHasSkinForPart)
      ) {
        const part = charAfterRig.parts.find((p) => p.partId === primaryPartId)!;
        const skin = generateBitmapSkinMesh(
          draft.imageRecognition.personMask,
          draft.sourceRgba.width,
          draft.sourceRgba.height,
          (charAfterRig.bones ?? []) as readonly CharacterBone[],
          {
            partId: primaryPartId,
            mode: input.bitmapSkinMode ?? 'flexible',
            imageToCharacter: {
              a: part.restTransform.a,
              b: part.restTransform.b,
              c: part.restTransform.c,
              d: part.restTransform.d,
              tx: part.restTransform.tx,
              ty: part.restTransform.ty,
            },
          },
        );
        nextProject = this.bitmapSkinService.attachSkin(nextProject, characterId, skin);
        skinId = skin.id;
        generatedSkin = skin;
      } else if (alreadyHasSkinForPart) {
        const existingSkin = charAfterRig.bitmapSkins!.find((s) => s.partId === primaryPartId)!;
        skinId = existingSkin.id;
      }

      this.storeDraft({ ...draft, committedCharacterId: characterId });
      const receipt: AutoRigApplyImageResult = {
        project: nextProject,
        characterId,
        primaryPartId,
        ...(draft.sourceAssetId ? { sourceAssetId: draft.sourceAssetId } : {}),
        boneIds: applied.boneIds,
        plannedBones: merged.bones,
        mode,
        ...(skinId ? { skinId } : {}),
        ...(generatedSkin ? { generatedSkin } : {}),
        alreadyCommitted: false,
      };
      this.recordCommittedReceipt(opKey, receipt);
      return receipt;
    })();

    this.inFlightCommits.set(opKey, runApply);
    try {
      return await runApply;
    } finally {
      this.inFlightCommits.delete(opKey);
    }
  }
}
