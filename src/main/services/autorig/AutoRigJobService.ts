import { createHash, randomUUID } from 'node:crypto';
import { readFile, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  AdaptivePartsCharacterSchema,
  ProjectSchema,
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
  type AutoSplitOptions,
  type AutoSplitResult,
  type AutoSplitPartResult,
} from '../../../domain/autorig-part-split';
import {
  generateBitmapSkinMesh,
  type BitmapSkinMeshGenerateOptions,
} from '../../../domain/character-bitmap-skin';
import {
  applyAutoRigPlan,
  convertSingleImageCharacterToAdaptiveParts,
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
import { LocalOnnxRuntimeService, type LocalModelStatus } from './LocalOnnxRuntimeService';
import type { AssetImportCompletion, AssetImportService } from '../AssetImportService';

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
  readonly characterId?: string;
  readonly expectedRevision: number;
  readonly status: AutoRigJobStatus;
  readonly progressPhase?: 'queued' | 'decoding' | 'recognizing' | 'splitting' | 'done';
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
  /** Snapshot of original auto-split parts before manual single-part regen (for R014 restore) */
  originalSplitParts?: ReadonlyMap<CharacterSemanticSlot, AutoSplitPartResult>;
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

export class AutoRigJobService {
  private readonly drafts = new Map<string, AutoRigDraftRecord>();
  private readonly batchJobs = new Map<string, AutoRigBatchJob>();
  private readonly cancelledJobIds = new Set<string>();
  private readonly runningJobPromises = new Map<string, Promise<AutoRigDraftRecord>>();
  private readonly inFlightCommits = new Map<string, Promise<unknown>>();
  private readonly committedReceipts = new Map<string, unknown>();
  private readonly onnxService: LocalOnnxRuntimeService;
  private readonly bitmapSkinService = new CharacterBitmapSkinService();

  constructor(onnxService?: LocalOnnxRuntimeService) {
    this.onnxService = onnxService ?? new LocalOnnxRuntimeService();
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

  private isCancelled(jobId: string): boolean {
    return this.cancelledJobIds.has(jobId);
  }

  cancelJob(jobId: string): { cancelled: boolean; status: AutoRigJobStatus | 'not-found' } {
    this.cancelledJobIds.add(jobId);
    const draft = this.drafts.get(jobId);
    if (draft) {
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
    if (draft.sourceAssetId && !project.assets.some((a) => a.id === draft.sourceAssetId && a.kind === 'image')) {
      throw new Error('草稿引用的源图片素材已在当前工程中被删除或替换，请重新选择图片。');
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
    if (!asset) throw new Error(`找不到图片素材：${input.sourceAssetId}`);
    const absPath = path.resolve(input.projectRoot, asset.relativePath);
    const draftId = input.draftId ?? randomUUID();
    this.cancelledJobIds.delete(draftId);
    const now = new Date().toISOString();

    const initial = this.storeDraft({
      draftId,
      kind: input.options?.includeSplitPreview ? 'image-split' : 'image-rig',
      projectId: input.project.id,
      projectRoot: input.projectRoot,
      createdAt: now,
      updatedAt: now,
      sourceAssetId: asset.id,
      ...(input.characterId ? { characterId: input.characterId } : {}),
      expectedRevision: input.expectedRevision,
      status: 'queued',
      progressPhase: 'queued',
      prepareOptions: input.options,
      lastSplitOptions: input.options?.splitOptions,
      plannedBones: [],
      warnings: [],
    });

    const jobPromise = (async (): Promise<AutoRigDraftRecord> => {
      try {
        await yieldEventLoop();
        if (this.isCancelled(draftId)) {
          return this.storeDraft({
            ...(this.drafts.get(draftId) ?? initial),
            status: 'cancelled',
            updatedAt: new Date().toISOString(),
          });
        }

        this.storeDraft({
          ...(this.drafts.get(draftId) ?? initial),
          status: 'running',
          progressPhase: 'decoding',
          updatedAt: new Date().toISOString(),
        });
        const rgba = await decodeImageFileToRgba(absPath);

        await yieldEventLoop();
        if (this.isCancelled(draftId)) {
          return this.storeDraft({
            ...(this.drafts.get(draftId) ?? initial),
            status: 'cancelled',
            updatedAt: new Date().toISOString(),
          });
        }

        this.storeDraft({
          ...(this.drafts.get(draftId) ?? initial),
          status: 'running',
          progressPhase: 'recognizing',
          sourceRgba: rgba,
          updatedAt: new Date().toISOString(),
        });

        // Try local CPU ONNX pose model first if installed (cropped around selected person ROI
        // for accurate single- and multi-person pose estimation); seamlessly degrades to silhouette CV.
        const extractedForRoi = extractForegroundMask(rgba, input.options);
        const roiPersons = detectForegroundPersons(extractedForRoi.mask, rgba.width, rgba.height).persons;
        const targetPersonIdx = Math.max(
          0,
          Math.min(Math.max(0, roiPersons.length - 1), input.options?.personIndex ?? 0),
        );
        const selectedRoiBounds = roiPersons[targetPersonIdx]?.bounds;
        const modelKeypoints = await this.onnxService.estimatePoseKeypoints(
          rgba,
          selectedRoiBounds ? { cropBounds: selectedRoiBounds } : undefined,
        );

        await yieldEventLoop();
        if (this.isCancelled(draftId)) {
          return this.storeDraft({
            ...(this.drafts.get(draftId) ?? initial),
            status: 'cancelled',
            updatedAt: new Date().toISOString(),
          });
        }

        const recognition = recognizeImageSkeleton(rgba, {
          ...input.options,
          ...(modelKeypoints ? { modelKeypoints } : {}),
        });
        const plannedBones = recomputePlannedBonesHierarchy(recognition.bones);

        let splitResult: AutoSplitResult | undefined;
        let originalSplitParts: Map<CharacterSemanticSlot, AutoSplitPartResult> | undefined;
        if (input.options?.includeSplitPreview) {
          this.storeDraft({
            ...(this.drafts.get(draftId) ?? initial),
            status: 'running',
            progressPhase: 'splitting',
            imageRecognition: recognition,
            sourceRgba: rgba,
            plannedBones,
            updatedAt: new Date().toISOString(),
          });
          await yieldEventLoop();
          if (this.isCancelled(draftId)) {
            return this.storeDraft({
              ...(this.drafts.get(draftId) ?? initial),
              status: 'cancelled',
              updatedAt: new Date().toISOString(),
            });
          }
          splitResult = splitCharacterImageIntoParts(
            rgba,
            recognition.personMask,
            plannedBones,
            input.options.splitOptions,
          );
          originalSplitParts = new Map(splitResult.parts.map((p) => [p.slot, p] as const));
        }

        if (this.isCancelled(draftId)) {
          return this.storeDraft({
            ...(this.drafts.get(draftId) ?? initial),
            status: 'cancelled',
            updatedAt: new Date().toISOString(),
          });
        }

        return this.storeDraft({
          ...(this.drafts.get(draftId) ?? initial),
          status: 'completed',
          progressPhase: 'done',
          updatedAt: new Date().toISOString(),
          imageRecognition: recognition,
          sourceRgba: rgba,
          ...(splitResult ? { splitResult } : {}),
          ...(originalSplitParts ? { originalSplitParts } : {}),
          plannedBones,
          warnings: [...recognition.warnings, ...(splitResult?.warnings ?? [])],
        });
      } catch (err) {
        return this.storeDraft({
          ...(this.drafts.get(draftId) ?? initial),
          status: this.isCancelled(draftId) ? 'cancelled' : 'failed',
          error: err instanceof Error ? err.message : '自动识别失败。',
          updatedAt: new Date().toISOString(),
        });
      } finally {
        this.runningJobPromises.delete(draftId);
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
    const mergedSplitOptions: AutoSplitOptions = {
      ...(draft.lastSplitOptions ?? {}),
      ...(patch.splitOptions ?? {}),
      ...(patch.splitOptions?.maskOverrides || draft.lastSplitOptions?.maskOverrides
        ? {
            maskOverrides: {
              ...(draft.lastSplitOptions?.maskOverrides ?? {}),
              ...(patch.splitOptions?.maskOverrides ?? {}),
            },
          }
        : {}),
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
        mergedSplitOptions,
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
    const assetId = targetPart.visualSource?.kind === 'image'
      ? targetPart.visualSource.assetId
      : targetPart.assetId;
    if (!assetId) throw new Error('位图蒙皮仅适用于位图图片部件。');
    const asset = input.project.assets.find((a) => a.id === assetId && a.kind === 'image');
    if (!asset) throw new Error('部件引用的图片素材不存在。');

    const absPath = path.resolve(input.projectRoot, asset.relativePath);
    const rgba = await decodeImageFileToRgba(absPath);
    const fg = extractForegroundMask(rgba);

    const skin = generateBitmapSkinMesh(
      fg.mask,
      rgba.width,
      rgba.height,
      character.bones,
      {
        ...input.options,
        partId: targetPart.partId,
        imageToCharacter: {
          a: character.sourceRootTransform.a * targetPart.restTransform.a + character.sourceRootTransform.c * targetPart.restTransform.b,
          b: character.sourceRootTransform.b * targetPart.restTransform.a + character.sourceRootTransform.d * targetPart.restTransform.b,
          c: character.sourceRootTransform.a * targetPart.restTransform.c + character.sourceRootTransform.c * targetPart.restTransform.d,
          d: character.sourceRootTransform.b * targetPart.restTransform.c + character.sourceRootTransform.d * targetPart.restTransform.d,
          tx: character.sourceRootTransform.a * targetPart.restTransform.tx + character.sourceRootTransform.c * targetPart.restTransform.ty + character.sourceRootTransform.tx,
          ty: character.sourceRootTransform.b * targetPart.restTransform.tx + character.sourceRootTransform.d * targetPart.restTransform.ty + character.sourceRootTransform.ty,
        },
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
              characterParts.push({
                partId,
                source: {
                  kind: 'manual',
                  sourceId: `autorig-split:${part.slot}:${assetId}`,
                },
                displayName: part.displayName,
                assetId,
                imageMapping: {
                  sourceWidth: part.crop.width,
                  sourceHeight: part.crop.height,
                  crop: { x: 0, y: 0, width: part.crop.width, height: part.crop.height },
                  exportScale: 1,
                },
                restTransform: part.restTransform,
                drawOrder: part.drawOrder,
                visible: true,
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

        this.storeDraft({
          ...draft,
          ...(plannedCharacterId ? { committedCharacterId: plannedCharacterId } : {}),
          committedAssetIds,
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
      if (part && part.assetId === prev.newAssetId) {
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

      const mergedOpts: AutoSplitOptions = {
        ...(draft.lastSplitOptions ?? {}),
        ...(input.splitOptions ?? {}),
      };
      let partDraft: AutoSplitPartResult | null = null;
      if (input.restoreOriginal && draft.originalSplitParts?.has(input.slot)) {
        partDraft = draft.originalSplitParts.get(input.slot)!;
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
          mergedOpts,
        );
      }
      if (!partDraft) {
        throw new Error(`未能生成部位“${input.slot}”的替换图片，请检查蒙版区域。`);
      }

      const tmpPath = path.join(os.tmpdir(), `part_regen_${input.slot.replace('.', '_')}_${randomUUID().slice(0, 8)}.png`);
      try {
        await writeRgbaToPngFile(tmpPath, partDraft.rgba);
        const sha256 = await sha256OfFile(tmpPath);
        const previousAssetId = targetPart.visualSource?.kind === 'image'
          ? targetPart.visualSource.assetId
          : targetPart.assetId;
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
            return Boolean(c?.mode === 'adaptive-parts' && c.parts.some((p) => p.partId === input.partId && p.assetId === committedNewAssetId));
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

            // Replace ONLY the target part's image source while keeping partId, boneId,
            // drawOrder, expressions, actions, shotMotion, and all other parts untouched!
            const updatedCharacters = withAssets.characters.map((c) => {
              if (c.id !== input.characterId || c.mode !== 'adaptive-parts') return c;
              const nextParts = c.parts.map((p) => {
                if (p.partId !== input.partId) return p;
                return {
                  ...p,
                  assetId: imported.id,
                  ...(p.visualSource?.kind === 'image'
                    ? { visualSource: { ...p.visualSource, assetId: imported.id } }
                    : {}),
                  imageMapping: {
                    sourceWidth: partDraft!.crop.width,
                    sourceHeight: partDraft!.crop.height,
                    crop: { x: 0, y: 0, width: partDraft!.crop.width, height: partDraft!.crop.height },
                    exportScale: p.imageMapping?.exportScale ?? 1,
                  },
                  restTransform: partDraft!.restTransform,
                };
              });
              return AdaptivePartsCharacterSchema.parse({
                ...c,
                parts: nextParts,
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
      if (previous && input.project.characters.some((c) => c.id === previous.characterId)) {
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

      // R005: Inherit V1 supplement/rebind when target character already has bones!
      const targetCharBefore = nextProject.characters.find((c) => c.id === characterId) as AdaptivePartsCharacter;
      const merged = mergePlannedBonesWithExistingSkeleton(targetCharBefore, draft.plannedBones, mode);
      const applied = applyAutoRigPlan(nextProject, characterId, merged.bones);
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
