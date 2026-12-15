import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import type { Project } from '../../domain';
import { autorigInvoke, type AutoRigDraftSummary } from '../../shared/ipc/invoke/autorig';
import type { AssetImportService } from '../services/AssetImportService';
import type { AutoRigDraftRecord, AutoRigJobService } from '../services/autorig/AutoRigJobService';
import { createIpcRegistrar } from './registration';
import { assertChannelTrustedSender } from './trusted-sender';

export interface AutoRigIpcDependencies {
  readonly getMainWindow: () => BrowserWindow | null;
  readonly autoRigJobService: AutoRigJobService;
  readonly assetImportService: AssetImportService;
  readonly settleRecoveredSave?: (
    projectRoot: string,
    saved: Project,
    baseRevision: number,
    openInstanceId: number,
  ) => boolean;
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
    bones: draft.plannedBones.map((b) => ({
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
    })),
    ...(draft.splitResult
      ? {
          splitParts: draft.splitResult.parts.map((p) => ({
            partKey: p.partKey,
            boneKey: p.boneKey,
            slot: p.slot,
            displayName: p.displayName,
            drawOrder: p.drawOrder,
            crop: p.crop,
            visiblePixelCount: p.visiblePixelCount,
            inpaintedPixelCount: p.inpaintedPixelCount,
            inpaintStatus: p.inpaintStatus,
          })),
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
      boneIds: [...result.boneIds],
      plannedBones: result.plannedBones.map((b) => ({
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
      })),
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
