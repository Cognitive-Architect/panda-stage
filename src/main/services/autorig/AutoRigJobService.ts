import { randomUUID } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  AdaptivePartsCharacterSchema,
  ProjectSchema,
  type AdaptivePartsCharacter,
  type CharacterBone,
  type CharacterPart,
  type Project,
} from '../../../domain';
import {
  recognizeImageSkeleton,
  type ForegroundMaskOptions,
  type ImageSkeletonRecognitionResult,
} from '../../../domain/autorig-image-analysis';
import {
  splitCharacterImageIntoParts,
  type AutoSplitOptions,
  type AutoSplitResult,
} from '../../../domain/autorig-part-split';
import {
  generateBitmapSkinMesh,
  type BitmapSkinMeshGenerateOptions,
} from '../../../domain/character-bitmap-skin';
import {
  applyAutoRigPlan,
  convertSingleImageCharacterToAdaptiveParts,
  planPartAutoRig,
  type AutoRigPlanOptions,
  type AutoRigPartPlan,
  type AutoRigPlannedBone,
} from '../../../domain/services/AutoRigPartPlanService';
import { CharacterBitmapSkinService } from '../../../domain/services/CharacterBitmapSkinService';
import type { CharacterSemanticSlot } from '../../../domain/character-semantic-slots';
import { decodeImageFileToRgba, writeRgbaToPngFile, type RgbaImageData } from './RgbaImageCodec';
import { LocalOnnxRuntimeService, type LocalModelStatus } from './LocalOnnxRuntimeService';
import type { AssetImportService } from '../AssetImportService';

/**
 * Main-process AutoRig Job & Draft Workspace Service (Project AutoRig §4–§6).
 *
 * - Keeps temporary masks, joint candidates, split previews, and unconfirmed drafts
 *   isolated inside task-scoped memory (NEVER polluting `project.json` before confirm).
 * - Binds every draft/job to `projectId`, `sourceAssetId`, `characterId`, `revision`.
 * - Supports async background status, cancel, retry, and per-item partial success for batches.
 * - Materializes split/inpainted/extracted part PNGs through formal `AssetImportService`
 *   so every asset is SHA-256 hashed, safely copied into `assets/`, and rollback-safe!
 */

export type AutoRigJobStatus = 'queued' | 'running' | 'completed' | 'cancelled' | 'failed';
export type AutoRigDraftKind = 'part-rig' | 'image-rig' | 'image-split' | 'bitmap-skin';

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
  readonly error?: string;
  /** V1 part plan */
  partPlan?: AutoRigPartPlan;
  /** V2 image recognition result */
  imageRecognition?: ImageSkeletonRecognitionResult;
  /** Cached decoded source RGBA image for V2/V3/V4 local edits without re-reading disk */
  sourceRgba?: RgbaImageData;
  /** V4 split parts draft */
  splitResult?: AutoSplitResult;
  /** User/Agent editable planned bones (shared by V1/V2/V4) */
  plannedBones: AutoRigPlannedBone[];
  /** Warnings from latest computation */
  warnings: string[];
  /** Whether this draft was already committed (guards against duplicate apply) */
  committedCharacterId?: string;
  committedAssetIds?: readonly string[];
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

export class AutoRigJobService {
  private readonly drafts = new Map<string, AutoRigDraftRecord>();
  private readonly batchJobs = new Map<string, AutoRigBatchJob>();
  private readonly cancelledJobIds = new Set<string>();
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

  cancelJob(jobId: string): { cancelled: boolean; status: AutoRigJobStatus | 'not-found' } {
    this.cancelledJobIds.add(jobId);
    const draft = this.drafts.get(jobId);
    if (draft) {
      if (draft.status === 'queued' || draft.status === 'running') {
        this.drafts.set(jobId, { ...draft, status: 'cancelled', updatedAt: new Date().toISOString() });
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
      partPlan: plan,
      plannedBones: [...plan.bones],
      warnings: [...plan.warnings],
    });
  }

  /** V2: Prepare read-only skeleton recognition from a Project image Asset (or single-image Character). */
  async prepareImageRig(input: {
    readonly project: Project;
    readonly projectRoot: string;
    readonly sourceAssetId: string;
    readonly characterId?: string;
    readonly expectedRevision: number;
    readonly options?: ForegroundMaskOptions & {
      readonly personIndex?: number;
      readonly facing?: 'front' | 'back' | 'left' | 'right';
      readonly template?: 'standard-humanoid' | 'chibi' | 'custom';
      readonly includeSplitPreview?: boolean;
      readonly splitOptions?: AutoSplitOptions;
    };
  }): Promise<AutoRigDraftRecord> {
    const asset = input.project.assets.find((a) => a.id === input.sourceAssetId && a.kind === 'image');
    if (!asset) throw new Error(`找不到图片素材：${input.sourceAssetId}`);
    const absPath = path.resolve(input.projectRoot, asset.relativePath);
    const rgba = await decodeImageFileToRgba(absPath);

    // Try local CPU ONNX pose model first if installed; seamlessly degrades to silhouette CV
    const modelKeypoints = await this.onnxService.estimatePoseKeypoints(rgba);
    const recognition = recognizeImageSkeleton(rgba, {
      ...input.options,
      ...(modelKeypoints ? { modelKeypoints } : {}),
    });

    let splitResult: AutoSplitResult | undefined;
    if (input.options?.includeSplitPreview) {
      splitResult = splitCharacterImageIntoParts(
        rgba,
        recognition.personMask,
        recognition.bones,
        input.options.splitOptions,
      );
    }

    const now = new Date().toISOString();
    return this.storeDraft({
      draftId: randomUUID(),
      kind: input.options?.includeSplitPreview ? 'image-split' : 'image-rig',
      projectId: input.project.id,
      projectRoot: input.projectRoot,
      createdAt: now,
      updatedAt: now,
      sourceAssetId: asset.id,
      ...(input.characterId ? { characterId: input.characterId } : {}),
      expectedRevision: input.expectedRevision,
      status: 'completed',
      imageRecognition: recognition,
      sourceRgba: rgba,
      ...(splitResult ? { splitResult } : {}),
      plannedBones: [...recognition.bones],
      warnings: [...recognition.warnings, ...(splitResult?.warnings ?? [])],
    });
  }

  /**
   * Edits a draft's joint positions, semantic slots, skip flags, or re-runs split
   * preview from edited intermediate results without full recompute (Q91–Q95).
   */
  editDraft(
    draftId: string,
    patch: {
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
    },
  ): AutoRigDraftRecord {
    const draft = this.drafts.get(draftId);
    if (!draft) throw new Error(`未找到自动绑定草稿：${draftId}`);
    let plannedBones = [...draft.plannedBones];

    if (patch.jointEdits?.length) {
      const editByKey = new Map(patch.jointEdits.map((e) => [e.key, e] as const));
      plannedBones = plannedBones.map((bone) => {
        const edit = editByKey.get(bone.key) ?? (bone.semanticSlot ? editByKey.get(bone.semanticSlot) : undefined);
        if (!edit) return bone;
        const nextHead = edit.worldHead ?? bone.worldHead;
        const nextTail = edit.worldTail ?? bone.worldTail;
        const nextLen = Math.max(4, Math.hypot(nextTail.x - nextHead.x, nextTail.y - nextHead.y));
        const nextAngleDeg = (Math.atan2(nextTail.y - nextHead.y, nextTail.x - nextHead.x) * 180) / Math.PI;
        return {
          ...bone,
          worldHead: nextHead,
          worldTail: nextTail,
          length: nextLen,
          restLocal: bone.parentKey === null
            ? { x: nextHead.x, y: nextHead.y, rotationDeg: nextAngleDeg }
            : bone.restLocal,
          ...(edit.semanticSlot !== undefined ? { semanticSlot: edit.semanticSlot } : {}),
          ...(edit.name !== undefined ? { name: edit.name } : {}),
          ...(edit.skip !== undefined ? { skipped: edit.skip } : {}),
          status: 'manual',
          confidence: 1,
        };
      });
    }

    let splitResult = draft.splitResult;
    let warnings = [...draft.warnings];
    if (patch.recomputeSplit && draft.sourceRgba && draft.imageRecognition) {
      splitResult = splitCharacterImageIntoParts(
        draft.sourceRgba,
        draft.imageRecognition.personMask,
        plannedBones,
        patch.splitOptions,
      );
      warnings = [...draft.imageRecognition.warnings, ...splitResult.warnings];
    }

    const updated: AutoRigDraftRecord = {
      ...draft,
      updatedAt: new Date().toISOString(),
      plannedBones,
      ...(splitResult ? { splitResult } : {}),
      warnings,
    };
    return this.storeDraft(updated);
  }

  /**
   * V3: Generates and attaches a multi-bone bitmap mesh skin onto one adaptive Part
   * of a rigged Character using the actual PNG pixels on disk!
   */
  async generateAndAttachBitmapSkin(input: {
    readonly project: Project;
    readonly projectRoot: string;
    readonly characterId: string;
    readonly partId?: string;
    readonly options?: Omit<BitmapSkinMeshGenerateOptions, 'partId' | 'imageToCharacter'>;
  }): Promise<{ readonly project: Project; readonly skinId: string; readonly partId: string; readonly vertexCount: number; readonly triangleCount: number }> {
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
    const { extractForegroundMask } = await import('../../../domain/autorig-image-analysis');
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
      skinId: skin.id,
      partId: targetPart.partId,
      vertexCount: skin.vertices.length,
      triangleCount: skin.triangles.length,
    };
  }

  /**
   * V4: Materializes split/inpainted parts as formal Project PNG Assets (preserving
   * original source Asset untouched!) and either:
   * - extracts standalone part Assets (`extractOnly: true`), OR
   * - creates/updates an AdaptivePartsCharacter with bound skeleton & optional bitmap skins!
   */
  async materializeSplitDraft(input: {
    readonly draftId: string;
    readonly project: Project;
    readonly projectRoot: string;
    readonly baseRevision: number;
    readonly assetImportService: AssetImportService;
    readonly characterName?: string;
    readonly extractOnly?: boolean;
    readonly bindSkeleton?: boolean;
  }): Promise<{
    readonly project: Project;
    readonly savedRevision: number;
    readonly assetIds: readonly string[];
    readonly characterId?: string;
    readonly boneIds?: readonly string[];
  }> {
    const draft = this.drafts.get(input.draftId);
    if (!draft) throw new Error(`未找到拆件草稿：${input.draftId}`);
    if (!draft.sourceRgba || !draft.imageRecognition) {
      throw new Error('草稿缺少源图识别数据，无法执行自动拆件。');
    }
    const split = draft.splitResult ?? splitCharacterImageIntoParts(
      draft.sourceRgba,
      draft.imageRecognition.personMask,
      draft.plannedBones,
    );
    if (split.parts.length === 0) {
      throw new Error('未生成可导出的拆件部件。');
    }

    // Write each part RGBA to a temp PNG and import via formal AssetImportService transaction
    const tempFiles: { filePath: string; part: (typeof split.parts)[number] }[] = [];
    const baseName = (input.characterName ?? '角色').replace(/[^\w\u4e00-\u9fff-]+/gu, '_').slice(0, 24);
    try {
      for (const part of split.parts) {
        const tmpPath = path.join(os.tmpdir(), `${baseName}_${part.slot.replace('.', '_')}_${randomUUID().slice(0, 8)}.png`);
        await writeRgbaToPngFile(tmpPath, part.rgba);
        tempFiles.push({ filePath: tmpPath, part });
      }

      const importOp = await input.assetImportService.importCandidates({
        projectRoot: input.projectRoot,
        project: input.project,
        baseRevision: input.baseRevision,
        candidates: tempFiles.map(({ filePath }) => ({
          sourcePath: filePath,
          declaredMimeType: 'image/png',
        })),
      });

      const partAssetIds: string[] = [];
      const assetIdByPartKey = new Map<string, string>();
      let nextProject = importOp.project;

      // Stamp non-destructive derivedSource provenance onto newly imported split part assets
      const derivedUpdates = new Map<string, { partSlot: string; inpainted: boolean }>();
      for (let i = 0; i < tempFiles.length; i += 1) {
        const res = importOp.results[i];
        const part = tempFiles[i]!.part;
        const asset = res?.asset;
        if (!asset) continue;
        partAssetIds.push(asset.id);
        assetIdByPartKey.set(part.partKey, asset.id);
        derivedUpdates.set(asset.id, {
          partSlot: part.slot,
          inpainted: part.inpaintedPixelCount > 0,
        });
      }

      nextProject = ProjectSchema.parse({
        ...nextProject,
        assets: nextProject.assets.map((asset) => {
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

      if (input.extractOnly) {
        this.storeDraft({ ...draft, committedAssetIds: partAssetIds });
        return {
          project: nextProject,
          savedRevision: importOp.savedRevision,
          assetIds: partAssetIds,
        };
      }

      // Build AdaptivePartsCharacter from the materialized split parts + V2 skeleton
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

      // AdaptivePartsCharacterSchema requires contiguous 0..N-1 bottom-to-top drawOrder.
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

      const characterId = randomUUID();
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

      let boneIds: readonly string[] = [];
      if (input.bindSkeleton !== false) {
        const bonesWithParts: AutoRigPlannedBone[] = draft.plannedBones.map((bone) => {
          const boundPartId = bone.semanticSlot ? partIdBySlot.get(bone.semanticSlot) : undefined;
          return boundPartId ? { ...bone, partId: boundPartId } : bone;
        });
        const applied = applyAutoRigPlan(nextProject, characterId, bonesWithParts);
        nextProject = applied.project;
        boneIds = applied.boneIds;
      }

      this.storeDraft({
        ...draft,
        committedCharacterId: characterId,
        committedAssetIds: partAssetIds,
      });

      return {
        project: nextProject,
        savedRevision: importOp.savedRevision,
        assetIds: partAssetIds,
        characterId,
        boneIds,
      };
    } finally {
      await Promise.all(tempFiles.map(({ filePath }) => unlink(filePath).catch(() => undefined)));
    }
  }

  /**
   * V2/V3/V4 helper: Converts a single-image Character or creates a new AdaptivePartsCharacter
   * from a prepared image draft, binds its V2 skeleton, and optionally generates a V3 bitmap skin!
   */
  async applyImageRigDraft(input: {
    readonly draftId: string;
    readonly project: Project;
    readonly characterName?: string;
    readonly attachBitmapSkin?: boolean;
    readonly bitmapSkinMode?: 'flexible' | 'rigid-hybrid';
  }): Promise<{
    readonly project: Project;
    readonly characterId: string;
    readonly primaryPartId: string;
    readonly boneIds: readonly string[];
    readonly skinId?: string;
  }> {
    const draft = this.drafts.get(input.draftId);
    if (!draft) throw new Error(`未找到骨骼识别草稿：${input.draftId}`);
    if (!draft.sourceAssetId) throw new Error('草稿缺少源图片素材引用。');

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

    const applied = applyAutoRigPlan(nextProject, characterId, draft.plannedBones);
    nextProject = applied.project;

    let skinId: string | undefined;
    if (input.attachBitmapSkin && draft.sourceRgba && draft.imageRecognition) {
      const char = nextProject.characters.find((c) => c.id === characterId) as AdaptivePartsCharacter;
      const part = char.parts.find((p) => p.partId === primaryPartId)!;
      const skin = generateBitmapSkinMesh(
        draft.imageRecognition.personMask,
        draft.sourceRgba.width,
        draft.sourceRgba.height,
        (char.bones ?? []) as readonly CharacterBone[],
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
    }

    this.storeDraft({ ...draft, committedCharacterId: characterId });
    return {
      project: nextProject,
      characterId,
      primaryPartId,
      boneIds: applied.boneIds,
      ...(skinId ? { skinId } : {}),
    };
  }
}
