import type { LibraryPsdSource } from '../../shared/asset-import-api';
import { commitTrackedGenesisProject } from '../services/GenesisActorCreation';
import type { ProjectService } from '../services/ProjectService';
import path from 'node:path';
import { dialog } from 'electron';
import { assertPsdImportScope, importLayeredPsd, type PsdImportReceipt } from '../services/autorig/LayeredPsdImport';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import type { AutoRigPlannedBone, Project } from '../../domain';
import { autorigInvoke, type AutoRigDraftSummary } from '../../shared/ipc/invoke/autorig';
import type { AssetImportRevisionSnapshot, AssetImportService } from '../services/AssetImportService';
import type { AutoRigDraftRecord, AutoRigJobService } from '../services/autorig/AutoRigJobService';
import { encodeRgbaToPngBuffer } from '../services/autorig/RgbaImageCodec';
import { createIpcRegistrar } from './registration';
import { assertChannelTrustedSender } from './trusted-sender';

export interface AutoRigIpcDependencies {
  readonly getMainWindow: () => BrowserWindow | null;
  readonly autoRigJobService: AutoRigJobService;
  readonly assetImportService: AssetImportService;
  readonly projectService?: ProjectService;
  readonly resolveLibraryPsd?: (senderId: number, pick: LibraryPsdSource) =>
    Promise<{ sourcePath: string; expectedSourceVersion: string }>;
  readonly getSavedProject?: (root: string) => Project | null;
  readonly getCurrentProjectSnapshot?: (root: string) => AssetImportRevisionSnapshot | null;
  readonly settleRecoveredSave?: (
    projectRoot: string,
    saved: Project,
    baseRevision: number,
    openInstanceId: number,
  ) => boolean;
}

function encodeSplitPartPreviewDataUrl(
  rgba: { readonly width: number; readonly height: number; readonly data: Uint8ClampedArray },
): string | undefined {
  const maxDim = 256;
  const { width, height, data } = rgba;
  if (width <= 0 || height <= 0) return undefined;
  let outW = width;
  let outH = height;
  let outData = data;
  if (width > maxDim || height > maxDim) {
    const scale = maxDim / Math.max(width, height);
    outW = Math.max(1, Math.round(width * scale));
    outH = Math.max(1, Math.round(height * scale));
    outData = new Uint8ClampedArray(outW * outH * 4);
    for (let y = 0; y < outH; y += 1) {
      const sy = Math.min(height - 1, Math.floor((y + 0.5) / scale));
      for (let x = 0; x < outW; x += 1) {
        const sx = Math.min(width - 1, Math.floor((x + 0.5) / scale));
        const si = (sy * width + sx) * 4;
        const di = (y * outW + x) * 4;
        outData[di] = data[si]!;
        outData[di + 1] = data[si + 1]!;
        outData[di + 2] = data[si + 2]!;
        outData[di + 3] = data[si + 3]!;
      }
    }
  }
  const png = encodeRgbaToPngBuffer({ width: outW, height: outH, data: outData });
  const dataUrl = `data:image/png;base64,${png.toString('base64')}`;
  return dataUrl.length <= 524_288 ? dataUrl : undefined;
}

function summarizePlannedBone(b: AutoRigPlannedBone): AutoRigDraftSummary['bones'][number] {
  return {
    key: b.key,
    name: b.name,
    ...(b.semanticSlot ? { semanticSlot: b.semanticSlot } : {}),
    parentKey: b.parentKey,
    ...(b.partId ? { partId: b.partId } : {}),
    ...(b.existingBoneId ? { existingBoneId: b.existingBoneId } : {}),
    restLocal: b.restLocal,
    worldHead: b.worldHead,
    worldTail: b.worldTail,
    length: b.length,
    ...(b.minDeg !== undefined ? { minDeg: b.minDeg } : {}),
    ...(b.maxDeg !== undefined ? { maxDeg: b.maxDeg } : {}),
    ...(b.inheritRotation !== undefined ? { inheritRotation: b.inheritRotation } : {}),
    status: b.status,
    confidence: b.confidence,
    preserved: b.preserved,
    ...(b.skipped !== undefined ? { skipped: b.skipped } : {}),
  };
}

function summarizeDraft(draft: AutoRigDraftRecord): AutoRigDraftSummary {
  return {
    draftId: draft.draftId,
    kind: draft.kind,
    status: draft.status,
    ...(draft.progressPhase ? { progressPhase: draft.progressPhase } : {}),
    ...(draft.error ? { error: draft.error } : {}),
    projectId: draft.projectId,
    expectedRevision: draft.expectedRevision,
    ...(draft.sourceAssetId ? { sourceAssetId: draft.sourceAssetId } : {}),
    ...(draft.characterId ? { characterId: draft.characterId } : {}),
    ...(draft.imageRecognition
      ? {
          backend: draft.imageRecognition.backend,
          hasTransparency: draft.imageRecognition.hasTransparency,
          detectedChibi: draft.imageRecognition.detectedChibi,
          detectedPoseKind: draft.imageRecognition.detectedPoseKind,
          facing: draft.imageRecognition.facing,
          detectedPersons: [...draft.imageRecognition.detectedPersons],
          selectedPersonIndex: draft.imageRecognition.selectedPersonIndex,
        }
      : {}),
    bones: draft.plannedBones.map(summarizePlannedBone),
    ...(draft.splitResult
      ? {
          splitParts: draft.splitResult.parts.map((p) => {
            const previewDataUrl = encodeSplitPartPreviewDataUrl(p.rgba);
            return {
              partKey: p.partKey,
              boneKey: p.boneKey,
              slot: p.slot,
              displayName: p.displayName,
              drawOrder: p.drawOrder,
              crop: p.crop,
              visiblePixelCount: p.visiblePixelCount,
              inpaintedPixelCount: p.inpaintedPixelCount,
              inpaintStatus: p.inpaintStatus,
              ...(previewDataUrl ? { previewDataUrl } : {}),
            };
          }),
        }
      : {}),
    warnings: [...draft.warnings],
    ...(draft.committedCharacterId ? { committedCharacterId: draft.committedCharacterId } : {}),
  };
}

function buildPrepareImageInput(req: ReturnType<typeof autorigInvoke.prepareImage.request.parse>) {
  return {
    projectRoot: req.projectRoot,
    project: req.project,
    sourceAssetId: req.sourceAssetId,
    ...(req.characterId ? { characterId: req.characterId } : {}),
    expectedRevision: req.expectedRevision,
    options: {
      ...(req.personIndex !== undefined ? { personIndex: req.personIndex } : {}),
      ...(req.facing ? { facing: req.facing } : {}),
      ...(req.template ? { template: req.template } : {}),
      ...(req.alphaThreshold !== undefined ? { alphaThreshold: req.alphaThreshold } : {}),
      ...(req.backgroundTolerance !== undefined ? { backgroundTolerance: req.backgroundTolerance } : {}),
      ...(req.foregroundRect ? { foregroundRect: req.foregroundRect } : {}),
      ...(req.includeRects ? { includeRects: req.includeRects } : {}),
      ...(req.excludeRects ? { excludeRects: req.excludeRects } : {}),
      ...(req.includeSplitPreview !== undefined ? { includeSplitPreview: req.includeSplitPreview } : {}),
      splitOptions: {
        ...(req.underlapRadiusPx !== undefined ? { underlapRadiusPx: req.underlapRadiusPx } : {}),
        ...(req.enableInpainting !== undefined ? { enableInpainting: req.enableInpainting } : {}),
      },
    },
  };
}

export function registerAutoRigIpcHandlers(deps: AutoRigIpcDependencies): () => void {
  const ipc = createIpcRegistrar();
  const requireMainSender = (event: IpcMainInvokeEvent, channel: string) =>
    assertChannelTrustedSender(event, deps.getMainWindow(), channel);

  ipc.handle(autorigInvoke.runtimeStatus, async (event, rawRequest: unknown) => {
    requireMainSender(event, autorigInvoke.runtimeStatus.channel);
    autorigInvoke.runtimeStatus.request.parse(rawRequest);
    return autorigInvoke.runtimeStatus.response.parse(
      await deps.autoRigJobService.inspectRuntimeStatus(),
    );
  });

  // Exact descriptive receipt for the active session attempt; the character
  // and layer can also be found again through their stored operation identity.
  let psdReceipt: { operationId: string; projectId: string; receipt: PsdImportReceipt } | undefined;
  ipc.handle(autorigInvoke.importLayeredPsd, async (event, rawRequest: unknown) => {
    requireMainSender(event, autorigInvoke.importLayeredPsd.channel);
    const req = autorigInvoke.importLayeredPsd.request.parse(rawRequest);
    const readScope = deps.getCurrentProjectSnapshot;
    if (!readScope || !deps.projectService) throw new Error('PSD 导入没有可验证的 Main 工程会话。');
    const formalReceipt = (project: Project): PsdImportReceipt | undefined => {
      const shot = project.shots.find(row => row.id === req.shotId);
      const layer = shot?.layers.find(row => row.source.kind === 'character' && (req.appendLayerId ? row.id === req.appendLayerId : row.source.characterId === req.operationId));
      const characterId = layer?.source.kind === 'character' ? layer.source.characterId : undefined;
      const actor = project.characters.find(row => row.id === characterId);
      if (actor?.mode !== 'adaptive-parts' || !layer || !actor.parts.some(row =>
        row.source.sourceId.startsWith('psd-layer:' + req.operationId + ':'))) return undefined;
      if (psdReceipt?.operationId === req.operationId && psdReceipt.projectId === project.id) return psdReceipt.receipt;
      return { characterId: actor.id, layerId: layer.id, matchedSlots: actor.bones?.flatMap(bone => bone.semanticSlot ? [bone.semanticSlot] : []) ?? [],
        skinPartIds: actor.bitmapSkins?.map(skin => skin.partId) ?? [], omitted: [], warnings: ['已从保存工程核对角色，原拆件提示不再可用。'] };
    };
    let canceled = false;
    const result = await commitTrackedGenesisProject(req, deps.projectService, readScope,
      deps.getSavedProject ?? (() => null), deps.settleRecoveredSave ?? (() => false), {
        identity: ['layered-psd', req.shotId, req.sourcePath, req.name, req.expectedSourceVersion, req.layerPaths, req.librarySource, req.appendLayerId],
        hasCommit: project => Boolean(formalReceipt(project)),
        success: project => {
          const receipt = formalReceipt(project);
          return receipt ? { ok: true as const, operationId: req.operationId, project, savedRevision: req.baseRevision + 1, ...receipt }
            : { ok: false as const, uncertain: true as const, message: '保存结果无法核对，请查询同一次 PSD 导入。' };
        },
        async create(settle) {
          assertPsdImportScope(req, readScope);
          const window = deps.getMainWindow();
          if (!window) throw new Error('当前编辑窗口已关闭。');
          const picked = req.librarySource && await deps.resolveLibraryPsd?.(event.sender.id, req.librarySource);
          if (req.librarySource && !picked) throw Error('请重新打开素材目录，再选择画稿。');
          const sourcePath = picked?.sourcePath ?? req.sourcePath ?? (await dialog.showOpenDialog(window, {
            properties: ['openFile'], title: '导入分层 PSD 试演', filters: [{ name: '分层 Photoshop 画稿', extensions: ['psd'] }],
          })).filePaths[0];
          if (!sourcePath) { canceled = true; return { ok: false, message: '已取消 PSD 导入。' }; }
          const name = req.name ?? path.basename(sourcePath, path.extname(sourcePath)).trim().slice(0, 48);
          const imported = await importLayeredPsd({ ...req, ...picked, sourcePath, name: name || 'PSD 拆件' }, deps.assetImportService,
            settle, readScope, deps.autoRigJobService, { capture: receipt => {
              psdReceipt = { operationId: req.operationId, projectId: req.project.id, receipt };
            } });
          return imported.project;
        },
      });
    return autorigInvoke.importLayeredPsd.response.parse(canceled ? null : result);
  });

  ipc.handle(autorigInvoke.prepareImage, async (event, rawRequest: unknown) => {
    requireMainSender(event, autorigInvoke.prepareImage.channel);
    const req = autorigInvoke.prepareImage.request.parse(rawRequest);
    const draft = await deps.autoRigJobService.prepareImageRig(buildPrepareImageInput(req));
    return autorigInvoke.prepareImage.response.parse(summarizeDraft(draft));
  });

  ipc.handle(autorigInvoke.startImageJob, async (event, rawRequest: unknown) => {
    requireMainSender(event, autorigInvoke.startImageJob.channel);
    const req = autorigInvoke.startImageJob.request.parse(rawRequest);
    const draft = deps.autoRigJobService.startImageRigJob(buildPrepareImageInput(req));
    return autorigInvoke.startImageJob.response.parse(summarizeDraft(draft));
  });

  ipc.handle(autorigInvoke.retryJob, async (event, rawRequest: unknown) => {
    requireMainSender(event, autorigInvoke.retryJob.channel);
    const req = autorigInvoke.retryJob.request.parse(rawRequest);
    const draft = deps.autoRigJobService.retryImageRigJob(req.draftId, req.project);
    return autorigInvoke.retryJob.response.parse(summarizeDraft(draft));
  });

  ipc.handle(autorigInvoke.editDraft, async (event, rawRequest: unknown) => {
    requireMainSender(event, autorigInvoke.editDraft.channel);
    const req = autorigInvoke.editDraft.request.parse(rawRequest);
    const draft = deps.autoRigJobService.editDraft(req.draftId, {
      ...(req.personIndex !== undefined ? { personIndex: req.personIndex } : {}),
      ...(req.jointEdits ? { jointEdits: req.jointEdits } : {}),
      ...(req.recomputeSplit !== undefined ? { recomputeSplit: req.recomputeSplit } : {}),
      ...(req.regeneratePartSlot ? { regeneratePartSlot: req.regeneratePartSlot } : {}),
      ...(req.restorePartSlot ? { restorePartSlot: req.restorePartSlot } : {}),
      splitOptions: {
        ...(req.underlapRadiusPx !== undefined ? { underlapRadiusPx: req.underlapRadiusPx } : {}),
        ...(req.enableInpainting !== undefined ? { enableInpainting: req.enableInpainting } : {}),
        ...(req.drawOrderOverrides ? { drawOrderOverrides: req.drawOrderOverrides } : {}),
        ...(req.maskOverrides ? { maskOverrides: req.maskOverrides } : {}),
        ...(req.maskExcludes ? { maskExcludes: req.maskExcludes } : {}),
      },
    });
    return autorigInvoke.editDraft.response.parse(summarizeDraft(draft));
  });

  ipc.handle(autorigInvoke.inspectDraft, async (event, rawRequest: unknown) => {
    requireMainSender(event, autorigInvoke.inspectDraft.channel);
    const req = autorigInvoke.inspectDraft.request.parse(rawRequest);
    const draft = deps.autoRigJobService.getDraft(req.draftId);
    return autorigInvoke.inspectDraft.response.parse(draft ? summarizeDraft(draft) : null);
  });

  ipc.handle(autorigInvoke.applyImage, async (event, rawRequest: unknown) => {
    requireMainSender(event, autorigInvoke.applyImage.channel);
    const req = autorigInvoke.applyImage.request.parse(rawRequest);
    const result = await deps.autoRigJobService.applyImageRigDraft({
      draftId: req.draftId,
      project: req.project,
      ...(req.characterName ? { characterName: req.characterName } : {}),
      ...(req.attachBitmapSkin !== undefined ? { attachBitmapSkin: req.attachBitmapSkin } : {}),
      ...(req.bitmapSkinMode ? { bitmapSkinMode: req.bitmapSkinMode } : {}),
      ...(req.mode ? { mode: req.mode } : {}),
      ...(req.operationId ? { operationId: req.operationId } : {}),
      ...(req.forceNew !== undefined ? { forceNew: req.forceNew } : {}),
    });
    return autorigInvoke.applyImage.response.parse({
      project: result.project,
      characterId: result.characterId,
      primaryPartId: result.primaryPartId,
      ...(result.sourceAssetId ? { sourceAssetId: result.sourceAssetId } : {}),
      boneIds: [...result.boneIds],
      plannedBones: result.plannedBones.map(summarizePlannedBone),
      mode: result.mode,
      ...(result.skinId ? { skinId: result.skinId } : {}),
      ...(result.generatedSkin ? { generatedSkin: result.generatedSkin } : {}),
      ...(result.alreadyCommitted !== undefined ? { alreadyCommitted: result.alreadyCommitted } : {}),
    });
  });

  ipc.handle(autorigInvoke.materializeSplit, async (event, rawRequest: unknown) => {
    requireMainSender(event, autorigInvoke.materializeSplit.channel);
    const req = autorigInvoke.materializeSplit.request.parse(rawRequest);
    const result = await deps.autoRigJobService.materializeSplitDraft({
      draftId: req.draftId,
      projectRoot: req.projectRoot,
      project: req.project,
      baseRevision: req.baseRevision,
      assetImportService: deps.assetImportService,
      ...(req.openInstanceId !== undefined ? { openInstanceId: req.openInstanceId } : {}),
      ...(deps.settleRecoveredSave ? { settleRecoveredSave: deps.settleRecoveredSave } : {}),
      ...(req.operationId ? { operationId: req.operationId } : {}),
      ...(req.forceNew !== undefined ? { forceNew: req.forceNew } : {}),
      ...(req.characterName ? { characterName: req.characterName } : {}),
      ...(req.extractOnly !== undefined ? { extractOnly: req.extractOnly } : {}),
      ...(req.bindSkeleton !== undefined ? { bindSkeleton: req.bindSkeleton } : {}),
    });
    return autorigInvoke.materializeSplit.response.parse({
      project: result.project,
      savedRevision: result.savedRevision,
      assetIds: [...result.assetIds],
      ...(result.characterId ? { characterId: result.characterId } : {}),
      ...(result.boneIds ? { boneIds: [...result.boneIds] } : {}),
      ...(result.alreadyCommitted !== undefined ? { alreadyCommitted: result.alreadyCommitted } : {}),
    });
  });

  ipc.handle(autorigInvoke.replaceSplitPart, async (event, rawRequest: unknown) => {
    requireMainSender(event, autorigInvoke.replaceSplitPart.channel);
    const req = autorigInvoke.replaceSplitPart.request.parse(rawRequest);
    const result = await deps.autoRigJobService.regenerateAndReplaceSplitPart({
      draftId: req.draftId,
      projectRoot: req.projectRoot,
      project: req.project,
      baseRevision: req.baseRevision,
      assetImportService: deps.assetImportService,
      characterId: req.characterId,
      partId: req.partId,
      slot: req.slot,
      ...(req.openInstanceId !== undefined ? { openInstanceId: req.openInstanceId } : {}),
      ...(deps.settleRecoveredSave ? { settleRecoveredSave: deps.settleRecoveredSave } : {}),
      ...(req.operationId ? { operationId: req.operationId } : {}),
      ...(req.restoreOriginal !== undefined ? { restoreOriginal: req.restoreOriginal } : {}),
      splitOptions: {
        ...(req.underlapRadiusPx !== undefined ? { underlapRadiusPx: req.underlapRadiusPx } : {}),
        ...(req.enableInpainting !== undefined ? { enableInpainting: req.enableInpainting } : {}),
        ...(req.maskOverrides ? { maskOverrides: req.maskOverrides } : {}),
        ...(req.maskExcludes ? { maskExcludes: req.maskExcludes } : {}),
      },
    });
    return autorigInvoke.replaceSplitPart.response.parse({
      project: result.project,
      savedRevision: result.savedRevision,
      characterId: result.characterId,
      partId: result.partId,
      newAssetId: result.newAssetId,
      ...(result.previousAssetId ? { previousAssetId: result.previousAssetId } : {}),
      slot: result.slot,
      inpaintedPixelCount: result.inpaintedPixelCount,
      ...(result.alreadyCommitted !== undefined ? { alreadyCommitted: result.alreadyCommitted } : {}),
    });
  });

  ipc.handle(autorigInvoke.generateBitmapSkin, async (event, rawRequest: unknown) => {
    requireMainSender(event, autorigInvoke.generateBitmapSkin.channel);
    const req = autorigInvoke.generateBitmapSkin.request.parse(rawRequest);
    const result = await deps.autoRigJobService.generateAndAttachBitmapSkin({
      projectRoot: req.projectRoot,
      project: req.project,
      characterId: req.characterId,
      ...(req.partId ? { partId: req.partId } : {}),
      options: {
        ...(req.mode ? { mode: req.mode } : {}),
        ...(req.gridSpacingPx !== undefined ? { gridSpacingPx: req.gridSpacingPx } : {}),
        ...(req.jointRefineRadiusPx !== undefined ? { jointRefineRadiusPx: req.jointRefineRadiusPx } : {}),
        ...(req.rigidBoneIds ? { rigidBoneIds: req.rigidBoneIds } : {}),
      },
    });
    return autorigInvoke.generateBitmapSkin.response.parse({
      project: result.project,
      skin: result.skin,
      skinId: result.skinId,
      partId: result.partId,
      sourceAssetId: result.sourceAssetId,
      vertexCount: result.vertexCount,
      triangleCount: result.triangleCount,
    });
  });

  ipc.handle(autorigInvoke.cancelJob, async (event, rawRequest: unknown) => {
    requireMainSender(event, autorigInvoke.cancelJob.channel);
    const req = autorigInvoke.cancelJob.request.parse(rawRequest);
    return autorigInvoke.cancelJob.response.parse(
      deps.autoRigJobService.cancelJob(req.jobId),
    );
  });

  return () => ipc.dispose();
}
