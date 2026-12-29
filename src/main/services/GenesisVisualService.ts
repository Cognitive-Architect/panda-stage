import { controlledImagesGateway, type ImagesBroker } from './supplement-images';
import { SupplementOrderService, type SupplementGateway } from './SupplementOrderService';
import { manageSupplementShelf, readSupplement, supplementDirectory } from './supplement-candidates';
import { materializeSupplement, withdrawSupplement } from '../../domain/services/SupplementPlacement';
import type { SupplementShelfRequest, SupplementShelfResponse } from '../../shared/genesis-visual-api';
import { prepareSupplementTrial, remainingSupplementPieces } from './supplement-trial';
import { reviewSupplement } from './supplement-materials';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { genesisVisualNames, genesisVisualUsage, planGenesisVisual } from '../../domain/services/GenesisVisualService';
import { canonicalSkinTrialEdit, skinTrialEditKey, resolveSkinColorReference, resolveSkinRecolorSources, saveRecoloredSkin } from '../../domain/services/CharacterSkinRecolorService';
import { readImageSourceEvidence } from '../../domain/services/PartSourceEvidenceService';
import { createRepairBudgetStore, RepairRequestIdentityConflict } from '../ipc/desktop-automation-repair-budget';
import { applyExpressionTone, resolveExpressionTone } from '../../domain/services/ExpressionToneService';
import { recolorSkinPixels, shadeExpressionPixels } from './skin-recolor-raster';
import { externalPropReview, localPropCropSource, LOCAL_PROP_PIXEL_LIMIT } from '../../domain/services/LocalPropService';
import { gapPatchDerivedSource, resolveGapPatchSource } from '../../domain/services/LocalGapPatchService';
import { stableReceiptJson } from '../../domain/scene/stable-receipt-json';
import type { ImageAsset } from '../../domain/models/asset';
import type { Project } from '../../domain/models/project';
import type { AssetCanvasImageReadRequest, AssetCanvasImageReadResponse } from '../../shared/asset-canvas-image-api';
import type { GenesisVisualCommitRequest, GenesisVisualCommitResponse, GenesisVisualPlanRequest, GenesisVisualPlanResponse } from '../../shared/genesis-visual-api';
import type { AssetImportRevisionSnapshot, AssetImportService } from './AssetImportService';
import { commitTrackedGenesisProject } from './GenesisActorCreation';
import { renderGenesisVisual } from './genesis-actor-art';
import { inspectGenesisAsset } from './genesis-asset-health';
import { coverLocalPropHole, cropLocalPropPng, paintLocalPropPlaceholder, readLocalPropPng, type LocalPropPngPin } from './local-prop-raster';
import type { ProjectService } from './ProjectService';

type Options = {
  projects: ProjectService;
  userData?: string;
  supplementGateway?: SupplementGateway;
  imagesBroker?: ImagesBroker;
  importer: AssetImportService;
  getSnapshot(root: string): AssetImportRevisionSnapshot | null;
  getSavedProject(root: string): Project | null;
  settleRecoveredSave(root: string, project: Project, baseRevision: number, openInstanceId: number): boolean;
};
type Planned = { request: GenesisVisualPlanRequest; result: Extract<GenesisVisualPlanResponse, { ok: true }>;
  tones?: Map<string, ImageAsset>; trialPins?: LocalPropPngPin[];
  staged: { image: ImageAsset; bytes: Uint8Array }[]; image?: ImageAsset; repair?: ImageAsset; original?: ImageAsset; skinImages?: ImageAsset[] };

function needsFreshImageIds(edit: GenesisVisualPlanRequest['edit']) {
  return edit.kind === 'supplement-try' || edit.kind === 'expression-tone' || edit.kind === 'prop-cutout' || edit.kind === 'prop-placeholder' || edit.kind === 'skin-recolor' || edit.kind === 'gap-patch';
}

// Match the exact white paper and its version before doing any pixel work.
async function reusableTone(request: GenesisVisualPlanRequest, source: ImageAsset, color: string) {
  for (const saved of request.project.assets) {
    if (saved.kind !== 'image' || !saved.sha256 || saved.mimeType !== 'image/png' ||
      saved.width !== source.width || saved.height !== source.height ||
      saved.derivedSource?.origin !== 'expression-tone' || saved.derivedSource.sourceAssetId !== source.id ||
      saved.derivedSource.expressionTone?.sourceSha256 !== source.sha256 ||
      saved.derivedSource.expressionTone?.color !== color) continue;
    if (await inspectGenesisAsset(request.projectRoot, saved) === 'ready') return saved;
  }
}

export class GenesisVisualService {
  private readonly plans = new Map<string, Planned>();
  private settling: string | null = null;
  private readonly trialBudget;
  private readonly orders: SupplementOrderService;
  constructor(private readonly options: Options) {
    this.orders = new SupplementOrderService(options.userData,
      options.imagesBroker ? controlledImagesGateway(options.imagesBroker) : options.supplementGateway);
    this.trialBudget = options.userData ? createRepairBudgetStore(options.userData) : undefined;
  }

  private assertTrialRights(project: Project, edit: Extract<GenesisVisualPlanRequest['edit'], {kind: 'skin-recolor'}>) {
    const scope = resolveSkinRecolorSources(project, edit);
    for (const { operation } of scope.rows) {
      if (operation.kind !== 'replace') throw new Error('额度试装仅支持已登记的本地同槽补件。');
      if (readImageSourceEvidence(project, operation.assetId, 'project-use').status !== 'allowed')
        throw new Error('请先登记该补件当前版本的工程使用许可。');
    }
  }

  async shelf(request: SupplementShelfRequest): Promise<SupplementShelfResponse> {
    try {
      const active = this.exactTrialScope(request);
      if (request.action.kind === 'order') {
        if (!active.shots.some(shot => shot.id === request.shotId)) throw new Error('镜头已不存在。');
        return await this.orders.execute({ ...request, project: active }, request.action.command, () => this.exactTrialScope(request));
      }
      const referenced = (project: Project | null, id: string) => project?.supplementPlacements?.some(
        row => row.sources.some(source => source.candidate.id === id)) || project?.supplementArtwork?.some(row=>row.candidate.id===id);
      return await manageSupplementShelf(this.options.userData, { ...request, project: active },
        () => this.exactTrialScope(request), id => Boolean(referenced(active, id) ||
          referenced(this.options.getSavedProject(request.projectRoot), id) ||
          (this.settling && this.plans.get(this.settling)?.result.supplementCandidates?.some(row => row.id === id))));
    } catch { return { ok: false, message: '临时稿仍被引用、已变化或不可读取，请重新核对。' }; }
  }

  private exactTrialScope(request: GenesisVisualPlanRequest | SupplementShelfRequest) {
    const active = this.options.getSnapshot(request.projectRoot);
    if (!active || active.openInstanceId !== request.openInstanceId || active.revision !== request.baseRevision ||
      stableReceiptJson(active.project) !== stableReceiptJson(request.project)) throw new Error('工程范围尚未同步，请重新核对。');
    return active.project;
  }

  private trialIdentity(request: GenesisVisualPlanRequest, edit: Extract<GenesisVisualPlanRequest['edit'], {kind: 'skin-recolor'}>) {
    const canonicalEdit = canonicalSkinTrialEdit(edit);
    const requestFingerprint = createHash('sha256').update(stableReceiptJson({ project: request.project, edit: canonicalEdit })).digest('hex');
    // Bind a logical trial to the batch + exact edit; the durable store must
    // reject a changed project fingerprint rather than admit it as new work.
    const attemptHash = createHash('sha256').update(skinTrialEditKey(edit)).digest('hex');
    const attemptId = attemptHash.slice(0,8)+'-'+attemptHash.slice(8,12)+'-4'+attemptHash.slice(13,16)+'-8'+attemptHash.slice(17,20)+'-'+attemptHash.slice(20,32);
    const identity = { attemptId, requestFingerprint };
    return identity;
  }

  private async requireTrialCompletion(directory: string, identity: ReturnType<GenesisVisualService['trialIdentity']>,
    token: string, expected?: { candidateAt?: string }) {
    const witness = await this.trialBudget?.lookupSkinTrialCompletion(directory, identity);
    const exact = witness?.receipt;
    if (!witness || exact?.outcome !== 'candidate' || exact.candidateId !== token ||
        (expected && exact.candidateAt !== expected.candidateAt))
      throw new Error('原候选结算结果待核对。');
    witness.assertCurrent();
    return { ...exact, assertCurrent: witness.assertCurrent };
  }

  private assertTrialPinsCurrent(pins: LocalPropPngPin[]) {
    if (!pins.every(pin => pin.stillCurrent()))
      throw new Error('本地试装素材登记已变化，请重新核对。');
  }

  private async planLocalTrial(request: GenesisVisualPlanRequest, edit: Extract<GenesisVisualPlanRequest['edit'], {kind: 'skin-recolor'}>) : Promise<GenesisVisualPlanResponse> {
    const store = this.trialBudget;
    if (!store) return { ok: false, message: '本地试装额度记录不可用。' };
    try {
      this.exactTrialScope(request);
      const locate = () => store.locateSkinTrial({ root: request.projectRoot, projectId: request.project.id,
        shotId: edit.shotId, layerId: edit.layerId, batchId: edit.localTrialBatch! });
      const directory = await locate();
      const verifyOwner = async () => {
        if (await locate() !== directory) throw new Error('试装所属工程位置已变化。');
        this.exactTrialScope(request);
      };
      const identity = this.trialIdentity(request, edit);
      const minimumConsumed = request.localTrialContext?.minimumConsumed ?? 0;
      const receipt = async () => { const { consumed, known } = await store.readSkinTrial(directory, minimumConsumed); return { limit: 3 as const, consumed, known }; };
      const uncertain = async (error: unknown): Promise<GenesisVisualPlanResponse> => ({
        ok: false, message: `原候选待核对，保留原额度，未再次执行：${error instanceof Error ? error.message : '素材或工程不可用'}`,
        uncertain: true, localTrialBudget: await receipt().catch(() => undefined),
      });
      const finalCandidate = async (token: string, expected: { candidateAt?: string }, pins: LocalPropPngPin[]) => {
        const budget = await receipt();
        await verifyOwner();
        await this.verifyTrialPins(pins);
        // Counts alone cannot prove THIS candidate. Re-read the exact immutable
        // completion after all long-running file/owner checks, and immediately
        // recheck byte pins and the active snapshot before publishing success.
        const completion = await this.requireTrialCompletion(directory, identity, token, expected);
        this.assertTrialPinsCurrent(pins);
        this.exactTrialScope(request);
        completion.assertCurrent();
        return budget;
      };
      const retained = async () : Promise<GenesisVisualPlanResponse | undefined> => {
        let existing: Awaited<ReturnType<typeof store.lookupSkinTrial>>;
        try { existing = await store.lookupSkinTrial(directory, identity); }
        catch (error) {
          if (!(error instanceof RepairRequestIdentityConflict)) return uncertain(error);
          return { ok: false, message: '该次试装对应的工程版本已变化，旧额度仍保留，未再次执行；请明确选择新的候选。', localTrialBudget: await receipt().catch(() => undefined), localTrialVersionConflict: true };
        }
        if (!existing) return undefined;
        if (existing.outcome !== 'candidate' || !existing.candidateId) {
          try {
            return { ok: false, message: '该次试装已计数，尚无可核对的成功候选；未再次执行。',
              localTrialBudget: await receipt(), ...(existing.outcome === 'unknown' && { uncertain: true }) };
          } catch (error) { return uncertain(error); }
        }
        const token = existing.candidateId;
        try {
          this.assertTrialRights(this.exactTrialScope(request), edit);
          const live = this.plans.get(token);
          if (live && (live.request.edit.kind !== 'skin-recolor' ||
              this.trialIdentity(live.request, live.request.edit).requestFingerprint !== identity.requestFingerprint))
            throw new Error('候选与已结算请求不一致。');
          if (live && live.request.projectRoot === request.projectRoot && live.request.openInstanceId === request.openInstanceId &&
              live.request.baseRevision === request.baseRevision) {
            const pins = await this.pinTrialFiles(request.projectRoot, request.project, edit);
            if (existing.candidateAt && existing.candidateAt !== live.result.project.updatedAt)
              throw new Error('候选时间与已结算请求不一致。');
            return { ...live.result, localTrialBudget: await finalCandidate(token, existing, pins) };
          }
          // A successful local slot combination is deterministic given the
          // exact project, edit and original token. Rehydrate only that
          // settled candidate; never reserve a slot or issue another request.
          // Historic receipts lack a preview clock; use the original project's
          // clock for that metadata, not a fresh candidate or asset identity.
          const restored = await this.planUnbudgeted(request, { token, candidateAt: existing.candidateAt ?? request.project.updatedAt });
          if (!restored.ok) throw new Error(restored.message);
          const pins = this.plans.get(token)?.trialPins;
          if (!pins) throw new Error('原候选暂不可用，请重新核对。');
          return { ...restored, localTrialBudget: await finalCandidate(token, existing, pins) };
        } catch (error) {
          // An invalidated cached token must not remain a usable candidate.
          this.plans.delete(token);
          return uncertain(error);
        }
      };
      const old = await retained();
      if (old) return old;
      if (request.localTrialContext?.recoverOnly)
        return uncertain(new Error('未找到原试装请求的确切凭证，请找回原记录。'));
      try { await receipt(); } catch (error) { return uncertain(error); }
      this.assertTrialRights(this.exactTrialScope(request), edit);
      await verifyOwner();
      let reservation: Awaited<ReturnType<typeof store.reserveSkinTrial>>;
      try { reservation = await store.reserveSkinTrial(directory, 3, identity, minimumConsumed); }
      catch (error) {
        if (error instanceof RepairRequestIdentityConflict) return await retained() ?? uncertain(error);
        return uncertain(error);
      }
      if (!reservation) {
        try { return await retained() ?? { ok: false, message: '该组本地试装额度已用尽，其他操作不受影响。', localTrialBudget: await receipt() }; }
        catch (error) { return uncertain(error); }
      }
      try {
        if (!reservation.assertAdmissionCurrent) throw new Error('试装受理凭证待核对。');
        this.exactTrialScope(request);
        reservation.assertAdmissionCurrent();
      } catch (error) { return uncertain(error); }
      const result = await this.planUnbudgeted(request);
      if (result.ok) {
        try { this.assertTrialRights(this.exactTrialScope(request), edit); await verifyOwner(); }
        catch (error) {
          this.plans.delete(result.token);
          try { await store.settle(directory, reservation, { outcome: 'no-candidate' }); }
          catch (settlementError) { return uncertain(settlementError); }
          throw error;
        }
      }
      try {
        await store.settle(directory, reservation, result.ok ? { outcome: 'candidate', candidateId: result.token, candidateAt: result.project.updatedAt } : { outcome: 'no-candidate' });
      } catch (error) { if (result.ok) this.plans.delete(result.token); return uncertain(error); }
      if (result.ok) {
        try {
          const pins = this.plans.get(result.token)?.trialPins;
          if (!pins) throw new Error('原候选暂不可用，请重新核对。');
          return { ...result, localTrialBudget: await finalCandidate(result.token, { candidateAt: result.project.updatedAt }, pins) };
        } catch (error) {
          this.plans.delete(result.token);
          return uncertain(error);
        }
      }
      return { ...result, localTrialBudget: await receipt() };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : '本地试装失败。' };
    }
  }

  async plan(request: GenesisVisualPlanRequest): Promise<GenesisVisualPlanResponse> {
    const { edit } = request;
    if (edit.kind === 'skin-recolor' && edit.localTrialBatch) return this.planLocalTrial(request, edit);
    return this.planUnbudgeted(request);
  }

  private async pinTrialFiles(root: string, project: Project, edit: Extract<GenesisVisualPlanRequest['edit'], {kind: 'skin-recolor'}>) {
    this.assertTrialRights(project, edit);
    const assets = new Map<string, ImageAsset>();
    for (const { asset, operation } of resolveSkinRecolorSources(project, edit).rows) {
      if (operation.kind !== 'replace') throw new Error('试装仅可使用本地同槽补件。');
      const replacement = project.assets.find((row): row is ImageAsset => row.kind === 'image' && row.id === operation.assetId);
      if (!replacement || replacement.sha256 !== operation.sha256) throw new Error('补件版本已变化。');
      assets.set(asset.id, asset);
      assets.set(replacement.id, replacement);
    }
    const pins: LocalPropPngPin[] = [];
    for (const asset of assets.values()) await readLocalPropPng(root, asset, pin => pins.push(pin));
    return pins;
  }

  private async verifyTrialPins(pins: LocalPropPngPin[]) {
    if (!(await Promise.all(pins.map(pin => pin.localNow()))).every(Boolean) || !pins.every(pin => pin.stillCurrent()))
      throw new Error('本地试装素材尚未确认在本机或登记已变化，请重新核对。');
  }

  private async planUnbudgeted(request: GenesisVisualPlanRequest,
    recovered?: { token: string; candidateAt: string }): Promise<GenesisVisualPlanResponse> {
    const { edit } = request;
    if (!this.sessionMatches(request)) return { ok: false, message: '工程已切换，请重新预演。' };
    try {
      let project = request.project;
      const staged: Planned['staged'] = [];
      const freshImageIds = needsFreshImageIds(edit);
      let image: ImageAsset | undefined;
      let repair: ImageAsset | undefined;
      let original: ImageAsset | undefined;
      let skinImages: ImageAsset[] | undefined;
      let tones: Map<string, ImageAsset> | undefined;
      const existing = (id: string) => {
        const asset = project.assets.find((row): row is ImageAsset => row.kind === 'image' && row.id === id);
        if (!asset?.sha256) throw new Error('请选择有确切版本的本地图片。');
        return asset;
      };
      const prepare = async (bytes: Uint8Array, name: string, usage: ImageAsset['usage'], derivedSource?: ImageAsset['derivedSource']) => {
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        const saved = !freshImageIds && project.assets.find((item): item is ImageAsset => item.kind === 'image' && item.sha256 === sha256);
        if (saved) {
          if (!staged.some(row => row.image.id === saved.id)) await this.assertAvailable(request.projectRoot, saved);
          return saved;
        }
        const id = randomUUID(), encoded = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const created: ImageAsset = { kind: 'image', id, name, relativePath: `assets/genesis-${id}.png`, sha256, mimeType: 'image/png',
          width: encoded.readUInt32BE(16), height: encoded.readUInt32BE(20), usage, keywords: [], ...(derivedSource ? { derivedSource } : {}) };
        staged.push({ image: created, bytes });
        project = { ...project, assets: [...project.assets, created] };
        return created;
      };
      const token = recovered?.token ?? randomUUID();
      let trialPins: LocalPropPngPin[] | undefined;
      if (edit.kind === 'supplement-withdraw' || edit.kind === 'supplement-try') {
        let actual = this.exactTrialScope(request);
        let pieces;
        if (edit.kind === 'supplement-withdraw') {
          const restored = withdrawSupplement(actual, edit.shotId, edit.placementId);
          if (edit.sourceIndex === undefined) {
            const result = { ok: true as const, shotId: edit.shotId, token, project: restored.project, layerId: restored.layer.id };
            this.rememberPlan(token, { request, staged, result });
            return result;
          }
          const placement = actual.supplementPlacements?.find(row => row.id === edit.placementId);
          if (!placement) throw new Error('单件道具或补片请整件撤回。');
          actual = restored.project;
          pieces = await remainingSupplementPieces({ ...request, project: actual }, placement, edit.sourceIndex);
        } else pieces = edit.pieces;
        const trial = await prepareSupplementTrial({ ...request, project: actual }, pieces, token,
          this.options.userData, () => this.exactTrialScope(request));
        this.exactTrialScope(request);
        const skinId = trial.project.supplementPlacements?.find(row => row.id === token)?.slots.find(slot => slot.skinId)?.skinId;
        const result = { ok: true as const, shotId: edit.shotId, token, project: trial.project,
          ...(skinId ? { skinId } : {}),
          layerId: trial.layerId, supplementCandidates: trial.candidates };
        // Store only private candidate references, never the renderer's file payload.
        const captured = { ...request, edit: { kind: 'supplement-try' as const, shotId: edit.shotId, pieces: pieces.map(
          (piece, index) => ({ ...piece, input: { kind: 'candidate' as const, id: trial.candidates[index]!.id } })) } };
        this.rememberPlan(token, { request: captured, staged: trial.staged, result, trialPins: trial.pins });
        return result;
      }
      if (edit.kind === 'supplement-review') {
        const actual = this.exactTrialScope(request);
        const { review } = await reviewSupplement({ ...request, project: actual }, edit.brief);
        this.exactTrialScope(request);
        const target = edit.brief.target;
        // A review can never be committed as a project edit.
        return { ok: true, shotId: edit.shotId, token, project: actual, supplementReview: review,
          layerId: target.kind === 'new' ? token : target.layerId };
      }
      if (edit.kind === 'prop-external-review') {
        // Trust only the tracked editor snapshot, not rights records supplied
        // in a preview request from a renderer or automation caller.
        const active = this.options.getSnapshot(request.projectRoot);
        if (!active || active.openInstanceId !== request.openInstanceId || active.project.id !== project.id ||
          active.revision !== request.baseRevision) throw new Error('工程范围尚未同步，请重新核对。');
        const { asset } = localPropCropSource(active.project, edit);
        const proof = externalPropReview(active.project, edit);
        if (proof.status === 'unavailable') await this.assertAvailable(request.projectRoot, asset);
        if (!this.sessionMatches(request)) throw new Error('工程已切换，请重新核对。');
        // Scope report only: no pending plan, transmission or execution.
        return { ok: true, token, shotId: edit.shotId, layerId: edit.propLayerId ?? edit.backgroundLayerId, project, externalReview: proof };
      }
      if (edit.kind === 'expression-tone') {
        const { sources, color } = resolveExpressionTone(project, edit);
        tones = new Map();
        for (const source of sources) {
          if (color === '#ffffff') {
            await this.assertAvailable(request.projectRoot, source);
            tones.set(source.id, source);
            continue;
          }
          const saved = await reusableTone(request, source, color);
          if (saved) {
            await this.assertAvailable(request.projectRoot, source);
            tones.set(source.id, saved);
            continue;
          }
          if (staged.length >= 100) throw new Error('请分批选择，每次最多新增 100 张图片。');
          if (source.width * source.height > LOCAL_PROP_PIXEL_LIMIT) {
            throw new Error(`表情「${source.name}」过大，请缩小到 ${LOCAL_PROP_PIXEL_LIMIT / 10000} 万像素以内再试色。`);
          }
          const pixels = await readLocalPropPng(request.projectRoot, source).catch(() => {
            throw new Error(`表情「${source.name}」原图无法读取或已变化，请重新选择有效的 PNG 表情。`);
          });
          const bytes = shadeExpressionPixels(pixels, color);
          const image = await prepare(bytes, `${source.name.slice(0, 108)} · ${color}`, source.usage, {
            origin: 'expression-tone', sourceAssetId: source.id, originalFormat: 'png',
            expressionTone: { sourceSha256: source.sha256!, color },
          });
          tones.set(source.id, image);
        }
      } else if (edit.kind === 'skin-recolor') {
        const scope = resolveSkinRecolorSources(project, edit);
        if (edit.localTrialBatch) trialPins = await this.pinTrialFiles(request.projectRoot, project, edit);
        skinImages = [];
        const sampledColors = new Map<string, string>();
        for (const { part, asset, operation } of scope.rows) {
          if (operation.kind === 'replace') {
            const replacement = existing(operation.assetId);
            if (replacement.sha256 !== operation.sha256) throw new Error('补件版本已变化。');
            if (!trialPins) await readLocalPropPng(request.projectRoot, replacement);
            skinImages.push(replacement);
          } else {
            const pixels = await readLocalPropPng(request.projectRoot, asset);
            let targetColor = operation.targetColor;
            if (operation.reference) {
              const { assetId, sha256, x, y } = operation.reference;
              const key = JSON.stringify([assetId, sha256, x, y]);
              targetColor = sampledColors.get(key);
              if (!targetColor) {
                const reference = await readLocalPropPng(request.projectRoot, resolveSkinColorReference(project, operation.reference));
                const offset = (y * reference.width + x) * 4;
                if (reference.data[offset + 3] !== 255) throw new Error('请选择参考图中的不透明色块。');
                targetColor = '#' + [...reference.data.subarray(offset, offset + 3)].map(channel => channel.toString(16).padStart(2, '0')).join('');
                sampledColors.set(key, targetColor);
              }
            }
            if (!targetColor) throw new Error('请选择目标颜色或参考图取色位置。');
            skinImages.push(await prepare(recolorSkinPixels(pixels, operation.crop, operation.sourceColor,
              targetColor, operation.tolerance, operation.protectedCrops, Boolean(operation.reference)), `${part.displayName ?? asset.name} · 服饰改色`, 'character',
              { origin: 'skin-recolor', sourceAssetId: asset.id, originalFormat: 'png',
                skinRecolor: { sourceSha256: asset.sha256!, crop: operation.crop, sourceColor: operation.sourceColor,
                  targetColor, tolerance: operation.tolerance, protectedCrops: operation.protectedCrops,
                  ...(operation.reference && { reference: { sha256: operation.reference.sha256,
                    x: operation.reference.x, y: operation.reference.y } }),
                } }));
          }
        }
      } else if (edit.kind === 'create' || edit.kind === 'restyle') {
        image = await prepare(renderGenesisVisual(edit.art), genesisVisualNames[edit.art.style], genesisVisualUsage(edit.art.style));
      } else if (edit.kind === 'gap-patch') {
        const scope = resolveGapPatchSource(project, edit);
        const pins: LocalPropPngPin[] = [];
        const basePixels = await readLocalPropPng(request.projectRoot, scope.original, check => pins.push(check));
        if (scope.prior) await readLocalPropPng(request.projectRoot, scope.prior, check => pins.push(check));
        let bytes: Uint8Array;
        if (edit.fill.kind !== 'inferred-color') {
          const pixels = scope.donor ? await readLocalPropPng(request.projectRoot, scope.donor.asset, check => pins.push(check)) : basePixels;
          const crop = scope.sourceCrop;
          let nonempty = false;
          for (let y = crop.y; !nonempty && y < crop.y + crop.height; y++)
            for (let x = crop.x; x < crop.x + crop.width; x++) if (pixels.data[(y * pixels.width + x) * 4 + 3]) { nonempty = true; break; }
          if (!nonempty) throw new Error('登记隐藏裁片为空，不能当作恢复原画。');
          bytes = cropLocalPropPng(pixels, crop, edit.finish);
        } else bytes = paintLocalPropPlaceholder(edit.crop, edit.fill.color, edit.finish);
        if (!(await Promise.all(pins.map(check => check.localNow()))).every(Boolean) || !pins.every(check => check.stillCurrent()))
          throw new Error('所选原图尚未确认在本机或登记已变化，请重新预演。');
        image = await prepare(bytes, edit.fill.kind === 'nearby' ? '缺口 · 邻近纹理' : edit.fill.kind === 'borrowed' ? '缺口 · 借图'
          : scope.frameDonor ? '登记序列画格 · 裁片' : scope.donor ? '登记隐藏原画 · 裁片' : '缺口 · 推测补色', 'prop', gapPatchDerivedSource(project, edit, scope));
      } else if (edit.kind === 'prop-cutout') {
        original = localPropCropSource(project, edit).asset;
        const pixels = edit.foreground.kind === 'crop' || edit.repair.kind === 'color-fill'
          ? await readLocalPropPng(request.projectRoot, original) : undefined;
        if (!pixels) await this.assertAvailable(request.projectRoot, original);
        image = edit.foreground.kind === 'crop' ? await prepare(cropLocalPropPng(pixels!, edit.crop), '桌子 · 本地裁片', 'prop')
          : edit.foreground.kind === 'placeholder' ? await prepare(paintLocalPropPlaceholder(edit.crop, edit.foreground.color), '桌子 · 占位', 'prop')
          : existing(edit.foreground.assetId);
        repair = edit.repair.kind === 'color-fill'
          ? await prepare(coverLocalPropHole(pixels!, edit.crop, edit.repair.color), '桌子移出 · 背景补色', 'background') : existing(edit.repair.assetId);
        if (repair.sha256 === original.sha256) throw new Error('清洁底图不能是原来粘着桌子的同一张图。');
      } else if (edit.kind === 'prop-placeholder') {
        const registered = this.layer(project, edit.shotId, edit.layerId)?.localProp;
        if (!registered) throw new Error('此图层没有独立道具登记。');
        image = await prepare(paintLocalPropPlaceholder(registered.crop, edit.color), '桌子 · 占位', 'prop');
      }
      const plan = edit.kind === 'expression-tone'
        ? applyExpressionTone(project, resolveExpressionTone(project, edit), tones!)
        : edit.kind === 'skin-recolor'
        ? { ...saveRecoloredSkin(project, edit, token, skinImages!), note: edit.applyTo ? '新造型仅用于明确选择的同源实例；默认皮肤与局部手修不变。' : '仅保存新的具名造型；旧镜头、默认皮肤与局部手修不变。' }
        : planGenesisVisual(project, edit, image, token, repair);
      const asset = plan.layer.source.kind === 'asset'
        ? plan.project.assets.find(item => plan.layer.source.kind === 'asset' && item.id === plan.layer.source.assetId) : undefined;
      for (const live of [asset, repair]) if (live?.kind === 'image' && !staged.some(row => row.image.id === live.id))
        await this.assertAvailable(request.projectRoot, live);
      if (trialPins) {
        await this.verifyTrialPins(trialPins);
        this.exactTrialScope(request);
      }
      if (!this.sessionMatches(request)) throw new Error('工程已切换，请重新预演。');
      const result = { ok: true as const, token, shotId: edit.shotId, layerId: plan.layer.id, project: recovered ? { ...plan.project, updatedAt: recovered.candidateAt } : plan.project,
        ...(edit.kind === 'skin-recolor' ? { skinId: token } : {}),
        ...(plan.note ? { note: plan.note } : {}) };
      this.rememberPlan(token, { request, staged, result, image, repair, original, skinImages, tones, trialPins });
      return result;
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : '不能预演此图层。' };
    }
  }

  private rememberPlan(token: string, plan: Planned) {
    this.plans.set(token, plan);
    for (const old of this.plans.keys()) {
      if (this.plans.size <= 6) break;
      if (old !== this.settling) this.plans.delete(old);
    }
  }

  readCandidateImage(request: AssetCanvasImageReadRequest): AssetCanvasImageReadResponse | undefined {
    for (const { request: scope, staged } of this.plans.values()) {
      if (scope.projectRoot !== request.projectRoot) continue;
      const candidate = staged.find(row => row.image.id === request.assetId && row.image.sha256 === request.sha256);
      if (!candidate || !this.sessionMatches(scope)) continue;
      const { bytes, image } = candidate;
      return { ok: true, status: 'ready', assetId: image.id, mimeType: 'image/png', width: image.width,
        height: image.height, bytes: new Uint8Array(bytes), byteLength: bytes.byteLength };
    }
  }

  async commit(request: GenesisVisualCommitRequest): Promise<GenesisVisualCommitResponse> {
    const prepared = this.plans.get(request.token);
    if (!prepared) return { ok: false, message: '预演已过期，请重新预演。', ...(request.checkOnly ? { uncertain: true } : {}) };
    const { request: captured, result, staged, image, original, repair, skinImages, tones } = prepared;
    const freshImageIds = needsFreshImageIds(captured.edit);
    if (request.projectRoot !== captured.projectRoot || request.openInstanceId !== captured.openInstanceId ||
      request.baseRevision !== captured.baseRevision || JSON.stringify(request.project) !== JSON.stringify(captured.project)) {
      return { ok: false, message: '工程已变更，请重新预演。' };
    }
    let recheckTrialCompletion: (() => ReturnType<GenesisVisualService['requireTrialCompletion']>) | undefined;
    if (captured.edit.kind === 'skin-recolor' && captured.edit.localTrialBatch) {
      try {
        const store = this.trialBudget;
        if (!store) throw new Error('试装额度记录不可用。');
        const edit = captured.edit;
        const locate = () => store.locateSkinTrial({ root: captured.projectRoot, projectId: captured.project.id,
          shotId: edit.shotId, layerId: edit.layerId, batchId: edit.localTrialBatch! });
        const directory = await locate();
        const identity = this.trialIdentity(captured, edit);
        const receipt = await this.requireTrialCompletion(directory, identity, request.token);
        if (receipt.candidateAt && receipt.candidateAt !== result.project.updatedAt) throw new Error('候选时间与已结算请求不一致。');
        receipt.assertCurrent();
        recheckTrialCompletion = async () => {
          if (await locate() !== directory) throw new Error('试装所属工程位置已变化。');
          return this.requireTrialCompletion(directory, identity, request.token, receipt);
        };
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : '试装结算记录不可用。', uncertain: true };
      }
    }
    if (this.settling && this.settling !== request.token) return { ok: false, message: '另一项操作正在保存。' };
    this.settling = request.token;
    const { projects, getSnapshot, getSavedProject, settleRecoveredSave } = this.options;
    const response = await commitTrackedGenesisProject({ ...request, operationId: request.token },
      projects, getSnapshot, getSavedProject, settleRecoveredSave, {
        identity: 'genesis-visual',
        hasCommit: project => {
          const sameLayer = (layerId: string) => {
            const actual = this.layer(project, result.shotId, layerId), expected = this.layer(result.project, result.shotId, layerId);
            if (!actual || !expected) return false;
            if (actual.source.kind !== 'asset' || expected.source.kind !== 'asset') return JSON.stringify(actual) === JSON.stringify(expected);
            const asset = project.assets.find(entry => actual.source.kind === 'asset' && entry.id === actual.source.assetId);
            const needed = staged.find(entry => expected.source.kind === 'asset' && entry.image.id === expected.source.assetId);
            return needed ? asset?.sha256 === needed.image.sha256 &&
              (!freshImageIds || !captured.project.assets.some(row => row.id === asset?.id)) &&
              JSON.stringify({ ...actual, source: expected.source }) === JSON.stringify(expected)
              : JSON.stringify(actual) === JSON.stringify(expected);
          };
          if (captured.edit.kind === 'supplement-withdraw')
            return stableReceiptJson(project.supplementPlacements) === stableReceiptJson(result.project.supplementPlacements) &&
              stableReceiptJson(project.supplementArtwork) === stableReceiptJson(result.project.supplementArtwork) &&
              stableReceiptJson(project.shots) === stableReceiptJson(result.project.shots);
          if (captured.edit.kind === 'supplement-try') {
            const draftArt = result.project.supplementArtwork?.find(row => row.id===request.token);
            if (draftArt) {
              const saved=project.supplementArtwork?.find(row=>row.id===request.token);
              const image=project.assets.find(row=>row.id===saved?.assetId);
              if (image?.kind!=='image' || image.sha256!==draftArt.sha256 || captured.project.assets.some(row=>row.id===image.id) ||
                  stableReceiptJson(image.derivedSource)!==stableReceiptJson(staged[0]?.image.derivedSource)) return false;
              const restored=materializeSupplement(project,result.project,request.token,new Map([[draftArt.assetId,image]]));
              return stableReceiptJson(project)===stableReceiptJson(restored);
            }
            const receipt = project.supplementPlacements?.find(row => row.id === request.token);
            const proposed = result.project.supplementPlacements?.find(row => row.id === request.token);
            if (!receipt || !proposed || receipt.slots.length !== proposed.slots.length) return false;
            const mapped = new Map<string, ImageAsset>();
            for (const [index, slot] of proposed.slots.entries()) {
              const image = project.assets.find(row => row.id === receipt.slots[index]?.assetId);
              const isNew = staged.some(entry => entry.image.id === slot.assetId);
              if (image?.kind !== 'image' || image.sha256 !== slot.sha256 ||
                  (isNew ? captured.project.assets.some(row => row.id === image.id) : image.id !== slot.assetId)) return false;
              mapped.set(slot.assetId, image);
            }
            const expected = materializeSupplement(project, result.project, request.token, mapped);
            return stableReceiptJson(project) === stableReceiptJson(expected);
          }
          if (captured.edit.kind === 'expression-tone') {
            if (!tones || JSON.stringify(project.shots) !== JSON.stringify(captured.project.shots)) return false;
            const scope = resolveExpressionTone(captured.project, captured.edit);
            const actual = new Map<string, ImageAsset>();
            for (const row of scope.rows) {
              const actor = project.characters.find(c => c.id === row.characterId);
              const id = actor?.expressions?.find(e => e.id === row.expressionId)?.assetId;
              const image = project.assets.find(a => a.id === id);
              const expected = tones.get(row.source.id);
              if (!expected || image?.kind !== 'image' || image.sha256 !== expected.sha256 ||
                JSON.stringify(image.derivedSource) !== JSON.stringify(expected.derivedSource)) return false;
              const stagedImage = staged.some(entry => entry.image.id === expected.id);
              if (stagedImage ? captured.project.assets.some(a => a.id === image.id) : image.id !== expected.id) return false;
              actual.set(row.source.id, image);
            }
            const rebuilt = applyExpressionTone({ ...captured.project, assets: project.assets }, scope, actual).project;
            return JSON.stringify(project.characters) === JSON.stringify(rebuilt.characters) &&
              (rebuilt.partSourceEvidence ?? []).every(note => project.partSourceEvidence?.some(saved =>
                saved.assetId === note.assetId && saved.version === note.version &&
                JSON.stringify(saved.declaration) === JSON.stringify(note.declaration)));
          }
          if (captured.edit.kind === 'skin-recolor') {
            const { character } = resolveSkinRecolorSources(captured.project, captured.edit);
            const actual = project.characters.find(row => row.id === character.id);
            const expected = result.project.characters.find(row => row.id === character.id);
            if (actual?.mode !== 'adaptive-parts' || expected?.mode !== 'adaptive-parts') return false;
            const skin = actual.skins?.find(row => row.id === result.skinId);
            const proposed = expected.skins?.find(row => row.id === result.skinId);
            if (!skin || !proposed || JSON.stringify(project.shots) !== JSON.stringify(result.project.shots) ||
              JSON.stringify({ ...actual, skins: actual.skins?.filter(row => row.id !== skin.id) }) !==
              JSON.stringify({ ...expected, skins: expected.skins?.filter(row => row.id !== skin.id) })) return false;
            const parts = Object.fromEntries(Object.entries(proposed.partImages ?? {}).map(([id, visual]) => {
              const current = skin.partImages?.[id];
              const candidate = staged.find(row => row.image.id === visual.assetId);
              const actualAsset = project.assets.find(row => row.id === current?.assetId);
              return [id, candidate && current && actualAsset?.sha256 === candidate.image.sha256
                ? { ...visual, assetId: current.assetId } : visual];
            }));
            if (JSON.stringify(skin) !== JSON.stringify({ ...proposed, partImages: parts })) return false;
            for (const [partId, visual] of Object.entries(proposed.partImages ?? {})) {
              const real = skin.partImages?.[partId];
              const candidate = staged.find(row => row.image.id === visual.assetId);
              if (!candidate || !real) continue;
              if (captured.project.assets.some(row => row.id === real.assetId)) return false;
              const actualAsset = project.assets.find(row => row.id === real.assetId);
              if (actualAsset?.kind !== 'image' || JSON.stringify(actualAsset.derivedSource) !== JSON.stringify(candidate.image.derivedSource)) return false;
              const expectedNotes = result.project.partSourceEvidence?.filter(row => row.assetId === candidate.image.id) ?? [];
              for (const note of expectedNotes) if (!project.partSourceEvidence?.some(row => row.assetId === real.assetId &&
                row.version === note.version && JSON.stringify(row.declaration) === JSON.stringify(note.declaration))) return false;
            }
            return true;
          }
          if (captured.edit.kind === 'gap-patch') {
            const fill = captured.edit.fill;
            const actual = this.layer(project, result.shotId, result.layerId);
            const actualId = actual?.source.kind === 'asset' ? actual.source.assetId : undefined;
            const actualAsset = project.assets.find(row => row.id === actualId);
            const expectedAsset = result.project.assets.find(row => row.id === image?.id);
            if (!sameLayer(result.layerId) || !sameLayer(captured.edit.layerId) ||
              ((fill.kind === 'registered-hidden' || fill.kind === 'registered-frame') && !sameLayer(fill.layerId)) ||
              (fill.kind === 'registered-frame' && stableReceiptJson(project.animations.find(row=>row.id===fill.animationId)) !==
                stableReceiptJson(captured.project.animations.find(row=>row.id===fill.animationId))) ||
              actualAsset?.kind !== 'image' || expectedAsset?.kind !== 'image' ||
              stableReceiptJson(actualAsset.derivedSource) !== stableReceiptJson(expectedAsset.derivedSource)) return false;
            return (result.project.partSourceEvidence?.filter(row => row.assetId === expectedAsset.id) ?? []).every(note =>
              project.partSourceEvidence?.some(row => row.assetId === actualAsset.id && row.version === note.version &&
                stableReceiptJson(row.declaration) === stableReceiptJson(note.declaration)));
          }
          return sameLayer(result.layerId) && (captured.edit.kind !== 'prop-cutout' || sameLayer(captured.edit.backgroundLayerId));
        },
        success: project => ({ ok: true as const, operationId: request.token, shotId: result.shotId,
          visualLayerId: result.layerId,
          ...(captured.edit.kind==='supplement-withdraw' && project.supplementArtwork?.some(row=>
            row.withdrawn && row.shotId===result.shotId && row.layerId===result.layerId) ? {removed:true as const} : {}),
          savedRevision: request.baseRevision + 1, project }),
        create: async settle => {
          const directory = staged.length ? await mkdtemp(path.join(tmpdir(), 'panda-genesis-visual-')) : undefined;
          try {
            const candidates = await Promise.all(staged.map(async ({ bytes }, index) => {
              const sourcePath = path.join(directory!, `Genesis-visual-${index}.png`);
              await writeFile(sourcePath, bytes, { flag: 'wx' });
              return { sourcePath, declaredMimeType: 'image/png' as const };
            }));
            const imported = await this.options.importer.importCandidates({
              projectRoot: request.projectRoot, project: request.project, baseRevision: request.baseRevision, candidates,
            }, {
              openInstanceId: request.openInstanceId, operationId: request.token,
              imageHashes: new Set(staged.flatMap(row => row.image.sha256 ?? [])),
              ...(freshImageIds ? { freshImageIds: true as const } : {}),
              settleRecoveredSave: settle,
              apply: async (project, rows) => {
                const mapped = new Map<string, ImageAsset>();
                for (const [index, source] of staged.entries()) {
                  const row = rows[index], actual = row?.asset;
                  if (!row || actual?.kind !== 'image' || actual.sha256 !== source.image.sha256 ||
                    !(row.status === 'imported' || !freshImageIds && row.status === 'duplicate')) throw new Error('视觉素材未能完整保存。');
                  if (row.status === 'duplicate') await this.assertAvailable(request.projectRoot, actual);
                  mapped.set(source.image.id, row.status === 'imported'
                    ? { ...actual, name: source.image.name, usage: source.image.usage, ...(source.image.derivedSource ? { derivedSource: source.image.derivedSource } : {}) } : actual);
                }
                const newRows = new Map([...mapped.values()].map(asset => [asset.id, asset]));
                const base = { ...project, assets: project.assets.map(row => newRows.get(row.id) ?? row) };
                if (original) await this.assertAvailable(request.projectRoot, original);
                if (captured.edit.kind === 'supplement-withdraw') {
                  this.exactTrialScope(captured);
                  return withdrawSupplement(base, captured.edit.shotId, captured.edit.placementId).project;
                }
                if (captured.edit.kind === 'supplement-try') {
                  for (const candidate of result.supplementCandidates ?? []) {
                    const current = await readSupplement(supplementDirectory(this.options.userData, captured), candidate.id);
                    if (stableReceiptJson(current.candidate) !== stableReceiptJson(candidate)) throw new Error('候选来源已变化。');
                  }
                  await this.verifyTrialPins(prepared.trialPins ?? []);
                  this.exactTrialScope(captured);
                  return materializeSupplement(base, result.project, request.token, mapped);
                }
                if (captured.edit.kind === 'expression-tone') {
                  const scope = resolveExpressionTone(base, captured.edit);
                  const images = new Map<string, ImageAsset>();
                  for (const source of scope.sources) {
                    await this.assertAvailable(request.projectRoot, source);
                    const planned = tones!.get(source.id)!;
                    if (planned.id !== source.id && !mapped.has(planned.id)) await this.assertAvailable(request.projectRoot, planned);
                    images.set(source.id, mapped.get(planned.id) ?? planned);
                  }
                  return applyExpressionTone(base, scope, images).project;
                }
                if (captured.edit.kind === 'skin-recolor') {
                  const trialPins = captured.edit.localTrialBatch ? await this.pinTrialFiles(request.projectRoot, base, captured.edit) : undefined;
                  const scope = resolveSkinRecolorSources(base, captured.edit);
                  // A replacement preserves the recorded slot/size but does not read the old pixels.
                  // Recoloring still requires its exact original; replacement bytes are checked below.
                  const references = new Map<string, ImageAsset>();
                  for (const { asset, operation } of scope.rows) if (operation.kind === 'recolor') {
                    await this.assertAvailable(request.projectRoot, asset);
                    if (operation.reference) references.set(operation.reference.assetId, resolveSkinColorReference(base, operation.reference));
                  }
                  const images = skinImages!.map(row => mapped.get(row.id) ?? row);
                  if (!trialPins) for (const row of skinImages!) if (!mapped.has(row.id)) await this.assertAvailable(request.projectRoot, row);
                  // Repeat the exact bounded reference read at the existing final project-build boundary.
                  for (const reference of references.values()) await readLocalPropPng(request.projectRoot, reference);
                  if (trialPins) {
                    await this.verifyTrialPins(trialPins);
                    const completion = await recheckTrialCompletion!();
                    this.assertTrialPinsCurrent(trialPins);
                    this.exactTrialScope(captured);
                    completion.assertCurrent();
                  }
                  return saveRecoloredSkin(base, captured.edit, result.skinId!, images).project;
                }
                if (captured.edit.kind === 'gap-patch') {
                  const scope = resolveGapPatchSource(base, captured.edit);
                  const pins: LocalPropPngPin[] = [];
                  await readLocalPropPng(request.projectRoot, scope.original, check => pins.push(check));
                  if (scope.prior) await readLocalPropPng(request.projectRoot, scope.prior, check => pins.push(check));
                  if (scope.donor) await readLocalPropPng(request.projectRoot, scope.donor.asset, check => pins.push(check));
                  // After all bounded byte reads, ensure neither pathname or
                  // identity changed while the other source was checked.
                  if (!(await Promise.all(pins.map(check => check.localNow()))).every(Boolean) || !pins.every(check => check.stillCurrent()))
                    throw new Error('所选原图尚未确认在本机或登记已变化，请重新预演。');
                  return planGenesisVisual(base, captured.edit, image && (mapped.get(image.id) ?? image), result.layerId).project;
                }
                const applied = planGenesisVisual(base, captured.edit, image && (mapped.get(image.id) ?? image), result.layerId,
                  repair && (mapped.get(repair.id) ?? repair));
                const layer = applied.layer;
                const asset = layer.source.kind === 'asset' ? applied.project.assets.find(item => layer.source.kind === 'asset' && item.id === layer.source.assetId) : undefined;
                for (const live of [asset, repair && !mapped.has(repair.id) ? repair : undefined]) {
                  if (live?.kind === 'image' && !newRows.has(live.id)) await this.assertAvailable(request.projectRoot, live);
                }
                return applied.project;
              },
            });
            return imported.projectChanged ? imported.project : { ok: false, message: '工程未改动。' };
          } finally {
            if (directory) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
          }
        },
      });
    if (response.ok || !response.uncertain) this.settling = null;
    return response;
  }

  private sessionMatches(scope: GenesisVisualPlanRequest): boolean {
    const active = this.options.getSnapshot(scope.projectRoot);
    return Boolean(active?.openInstanceId === scope.openInstanceId && active.project.id === scope.project.id &&
      active.revision <= scope.baseRevision);
  }

  private layer(project: Project, shotId: string, layerId: string) {
    return project.shots.find(shot => shot.id === shotId)?.layers.find(layer => layer.id === layerId);
  }

  private async assertAvailable(root: string, asset: ImageAsset): Promise<void> {
    const health = await inspectGenesisAsset(root, asset);
    if (health !== 'ready') throw new Error(`图片「${asset.name}」已缺失、损坏或无法读取，请选择其他来源。`);
  }
}
