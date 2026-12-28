import { compareGenesisPlanBlock } from '../../domain/scene/compareGenesisPlans';
import { resolveMuseAdaptation } from '../../domain/scene/museAdaptation';
import { inspectGenesisAsset } from './genesis-asset-health';
import { roughCutVoiceFileMissing } from './SeriesRoughCutEvidence';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ProjectSchema, planScriptPerformance, scanAssetReferences, type Project, type ScriptPerformancePlan } from '../../domain';
import { collectExportPreparationMedia } from '../../domain/export-preparation';
import { resolveProjectAssetPath } from './project-asset-path';
import type { ImageAsset } from '../../domain/models/asset';
import { normalizeSceneResourceName } from '../../domain/scene/sceneResolver';
import { captureGenesisScriptSource, genesisUsesDirectorBaseline, planGenesisScriptUpdate, retainGenesisActionDependencies, settleGenesisScriptMaterialization,
  type GenesisScriptUpdatePlan, type MissingDialogueRecording } from '../../domain/scene/genesisScriptUpdate';
import { extractSharedSceneFromShot, linkExistingShotToSharedScene } from '../../domain/services/SharedSceneService';
import { collectGenesisSceneNeeds } from '../../domain/scene/genesisSceneNeeds';
import { createGenesisActor } from '../../domain/services/GenesisActorService';
import type { AssetCanvasImageReadRequest, AssetCanvasImageReadResponse } from '../../shared/asset-canvas-image-api';
import type { GenesisScriptCommitRequest, GenesisScriptCommitResponse, GenesisScriptCompareRequest, GenesisScriptCompareResponse, GenesisScriptPlanRequest, GenesisScriptPlanResponse } from '../../shared/genesis-script-api';
import type { AssetImportRevisionSnapshot, AssetImportService } from './AssetImportService';
import { commitTrackedGenesisProject } from './GenesisActorCreation';
import { renderGenesisActorImages, renderGenesisScenery } from './genesis-actor-art';
import type { ProjectService } from './ProjectService';

type Art = { bytes: Uint8Array; asset: ImageAsset };
type Prepared = {
  request: GenesisScriptPlanRequest;
  plan: ScriptPerformancePlan;
  arts: ReadonlyMap<string, Art>;
  update?: GenesisScriptUpdatePlan;
  missingRecording?: MissingDialogueRecording;
  selectedLegacyVersions?: ReadonlyMap<string, string>;
  sharedBackgroundShotIds?: readonly string[];
};
type Options = {
  projects: ProjectService;
  importer: AssetImportService;
  getSnapshot(root: string): AssetImportRevisionSnapshot | null;
  getSavedProject(root: string): Project | null;
  settleRecoveredSave(root: string, project: Project, baseRevision: number, openInstanceId: number): boolean;
  onContinuationRecordingConflict?: (ids: readonly string[]) => void;
};

/** Re-parsing a draft must not orphan the same speaker's manual duration
 * or audio choice. The formal revision scopes each provisional identity. */
function roleId(request: GenesisScriptPlanRequest, name: string): string {
  const hash = createHash('sha256').update(JSON.stringify([
    request.project.id, request.openInstanceId, request.baseRevision, 'genesis-role', normalizeSceneResourceName(name),
  ])).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

function snapshotsEqual(left: Project, right: Project): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

// This bounded remap applies only to the new, server-built shots and Genesis
// definitions. The input Project (including unrelated IDs/text) is never walked.
function remapStagedImageReferences(model: unknown, byId: ReadonlyMap<string, string>): unknown {
  if (Array.isArray(model)) return model.map(entry => remapStagedImageReferences(entry, byId));
  if (!model || typeof model !== 'object') return model;
  return Object.fromEntries(Object.entries(model).map(([key, value]) => {
    if ((key === 'assetId' || key === 'baseAssetId' || key === 'mouthOpenAssetId') && typeof value === 'string') {
      return [key, byId.get(value) ?? value];
    }
    return [key, remapStagedImageReferences(value, byId)];
  }));
}

function sharedBackgroundLayers(project: Project, ids: readonly string[]) {
  const pairs = ids.map(id => {
    const shot = project.shots.find(item => item.id === id);
    const layer = shot?.layers.find(item => item.id === shot.backgroundLayerId);
    if (!layer || layer.source.kind !== 'asset' || shot?.sharedSceneLink || layer.parentLayerId) {
      throw new Error('共享背景限于没有继承布景、已完成布置的普通图片背景。');
    }
    return { shotId: id, layerId: layer.id, assetId: layer.source.assetId };
  });
  if (new Set(pairs.map(row => row.assetId)).size !== 1) {
    throw new Error('选中的镜头没有使用同一图片背景；未创建共享布景。');
  }
  return pairs;
}

export class GenesisScriptService {
  private readonly plans = new Map<string, Prepared>();
  private settlingToken: string | null = null;
  private readonly actorArt = new Map<string, ReadonlyMap<string, Uint8Array>>();
  private readonly sceneryArt = new Map<string, Uint8Array>();

  constructor(private readonly options: Options) {}

  plan(request: GenesisScriptPlanRequest, missingRecording?: MissingDialogueRecording,
    unavailableRecordings?: ReadonlySet<string>, selectedLegacyVersions?: ReadonlyMap<string, string>): GenesisScriptPlanResponse {
    const active = this.options.getSnapshot(request.projectRoot);
    if (!active || active.openInstanceId !== request.openInstanceId || active.project.id !== request.project.id) {
      return { ok: false, message: '当前工程会话已变化，请重新解析。' };
    }
    try {
      if (request.inheritDirectorPreferences === false && (request.direction || request.update || request.directorBaseline))
        throw new Error('原稿排练只用于未指定导演风格的新镜头。');
      if (request.adaptation && request.update) throw new Error('改编证据只随新排演建立；已保存来源可先查版本影响，再按现有范围返工。');
      if (request.directorBaseline && (request.update || !request.direction?.keepTake ||
        request.direction.alternateStyleId && request.direction.alternateStyleId !== request.direction.styleId)) {
        throw new Error('无风格基准只适用于保留备选且未指定其他导演规则的新建镜头。');
      }
      if (request.update?.sourceRevision && (Object.keys(request.audioByDraftRowId ?? {}).length || Object.keys(request.audioByOrdinal ?? {}).length ||
          Object.keys(request.dialogueDurationByDraftRowId ?? {}).length || Object.keys(request.dialogueDurationByOrdinal ?? {}).length))
        throw new Error('来源更新仅改关联对白文字；录音和时长请分别修改。');
      const arts = new Map<string, Art>();
      const sharedActorArt = new Map<string, ImageAsset>();
      // Updating matches authoritative formal IDs later; the creation planner must
      // not mistake a matching Shot name for a duplicate new Shot.
      let candidateBase: Project = request.update ? { ...request.project, shots: [],
        editorialSequences: undefined, activeEditorialSequenceId: undefined, shotFinals: undefined, shotTakes: undefined,
        shotSplitReceipts: undefined, genesisScriptSources: undefined } : request.project;
      const addImage = (name: string, bytes: Uint8Array, usage: ImageAsset['usage']): ImageAsset => {
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        const encoded = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const id = randomUUID();
        const asset: ImageAsset = { kind: 'image', id, name, relativePath: `assets/genesis-${id}.png`,
          width: encoded.readUInt32BE(16), height: encoded.readUInt32BE(20), mimeType: 'image/png',
          sha256, usage, keywords: [] };
        arts.set(id, { asset, bytes });
        candidateBase = { ...candidateBase, assets: [...candidateBase.assets, asset] };
        return asset;
      };
      const needs = collectGenesisSceneNeeds(candidateBase, request.script, request.scene,
        request.defaultDurationMs, request.retainInvalidHeaderDrafts);
      for (const need of needs) {
        if (need.kind === 'actor') {
          const key = `${need.actor.template}:${need.actor.color}`;
          let images = this.actorArt.get(key);
          if (!images) {
            images = renderGenesisActorImages(need.actor);
            this.actorArt.set(key, images);
          }
          const slots = new Map<string, ImageAsset>();
          for (const [part, bytes] of images) {
            const hash = createHash('sha256').update(bytes).digest('hex');
            let image = sharedActorArt.get(hash);
            if (!image) {
              image = addImage(`内置替身-${need.actor.template}-${need.actor.color}-${part}`, bytes, 'character');
              sharedActorArt.set(hash, image);
            }
            slots.set(part, image);
          }
          candidateBase = createGenesisActor(candidateBase, need.actor, slots, randomUUID, roleId(request, need.actor.name)).project;
        } else {
          let art = this.sceneryArt.get(need.name);
          if (!art) {
            art = renderGenesisScenery(need.name);
            this.sceneryArt.set(need.name, art);
          }
          addImage(need.name, art, need.kind);
        }
      }
      const scriptSource = request.update ? request.project.genesisScriptSources?.find(item => item.id === request.update?.sourceId) : undefined;
      // CLI update callers can select preview row keys when asking for a
      // second, narrower token. When no UI draft identities were supplied,
      // keep those keys stable for this exact script/provenance/Project.
      let generatedRow = 0;
      const updateDraftPrefix = request.update && request.previousDialogueRows === undefined
        ? createHash('sha256').update(JSON.stringify([request.project.id, request.openInstanceId,
          request.baseRevision, request.update.sourceId, request.script])).digest('hex')
        : undefined;
      const baseOptions = {
        previousDialogueRows: request.previousDialogueRows,
        previousDialogueRowsAreMapped: request.previousDialogueRowsAreMapped,
        defaultDurationMs: request.defaultDurationMs,
        speechPace: request.speechPace ?? scriptSource?.speechPace,
        direction: request.direction ?? (genesisUsesDirectorBaseline(request.project, scriptSource) ? undefined : scriptSource?.direction),
        inheritDirectorPreferences: request.inheritDirectorPreferences !== false && !request.update,
        directorBaseline: request.directorBaseline,
        extendShotForPerformance: request.extendShotForPerformance,
        bindSpeakerInstances: true,
        createDraftRowId: updateDraftPrefix
          ? () => `script-update-${updateDraftPrefix}-${++generatedRow}`
          : randomUUID,
        overrides: { scene: request.scene, pendingUnvoiced: request.pendingUnvoiced,
          retainInvalidHeaderDrafts: request.retainInvalidHeaderDrafts, audioByDraftRowId: request.audioByDraftRowId,
          recipeByName: request.recipeByName,
          dialogueDurationByDraftRowId: request.dialogueDurationByDraftRowId, excludedDirectiveIds: request.excludedDirectiveIds },
      };
      // Both CLI ordinal options and UI stable row options feed the same planning seam.
      let plan = planScriptPerformance(candidateBase, request.script, baseOptions);
      if (request.audioByOrdinal || request.dialogueDurationByOrdinal) {
        const audio = { ...request.audioByDraftRowId };
        const duration = { ...request.dialogueDurationByDraftRowId };
        for (const row of plan.dialogues) {
          const key = String(row.ordinal);
          const voice = request.audioByOrdinal?.[key];
          const span = request.dialogueDurationByOrdinal?.[key];
          if (voice) audio[row.draftRowId] = voice;
          if (span !== undefined) duration[row.draftRowId] = span;
        }
        plan = planScriptPerformance(candidateBase, request.script, { ...baseOptions,
          previousDialogueRows: plan.dialogueDraftRows,
          overrides: { ...baseOptions.overrides, audioByDraftRowId: audio, dialogueDurationByDraftRowId: duration },
        });
      }
      if (request.adaptation) plan = { ...plan, adaptationPreview: resolveMuseAdaptation(plan, request.adaptation) };
      let sharedBackgroundShotIds: string[] | undefined;
      if (request.sharedBackground) {
        if (request.update || !plan.candidateProject) throw new Error('共享背景仅支持本次新建的镜头。');
        const { name, blocks } = request.sharedBackground;
        if (candidateBase.sharedScenes?.some(scene => normalizeSceneResourceName(scene.name) === normalizeSceneResourceName(name))) {
          throw new Error('共享布景名称已存在，请使用不同名称。');
        }
        sharedBackgroundShotIds = blocks.map(index => {
          const id = plan.blocks.find(block => block.scene.blockIndex === index)?.scene.createdShotId;
          if (!id || !plan.createdShotIds.includes(id)) throw new Error(`镜头 ${index} 未生成，不能创建共享背景。`);
          return id;
        });
        sharedBackgroundLayers(plan.candidateProject, sharedBackgroundShotIds);
      }
      const token = randomUUID();
      const update = request.update ? planGenesisScriptUpdate(request.project, plan, {
        ...request.update, revisionKey: createHash('sha256').update(request.update.sourceRevision
          ? JSON.stringify([request.script, request.direction, request.recipeByName, request.update.sourceRevision])
          : request.recipeByName
          ? JSON.stringify([request.script, request.direction, request.recipeByName])
          : request.direction ? JSON.stringify([request.script, request.direction]) : request.script).digest('hex'),
      }, missingRecording, unavailableRecordings) : undefined;
      this.plans.set(token, { request, plan, arts, update, missingRecording, selectedLegacyVersions, sharedBackgroundShotIds });
      // Bound the ephemeral in-memory candidates; never evict a save being
      // reconciled. Each plan is valid only for the original formal revision.
      for (const old of this.plans.keys()) {
        if (this.plans.size <= 4) break;
        if (old !== this.settlingToken) this.plans.delete(old);
      }
      if (!update) return { ok: true, token, plan, ...(sharedBackgroundShotIds && request.sharedBackground
        ? { sharedBackground: { name: request.sharedBackground.name, shotIds: sharedBackgroundShotIds } } : {}) };
      const { rows, createdShotIds, changedShotIds, sourceId, changed, hasIssues, receiptId, replayed } = update;
      return { ok: true, token, plan: { ...plan, candidateProject: update.project },
        update: { rows, createdShotIds, changedShotIds, sourceId, changed, hasIssues, receiptId, replayed } };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : '无法解析剧本。' };
    }
  }

  compare(request: GenesisScriptCompareRequest): GenesisScriptCompareResponse {
    const first = this.plans.get(request.tokenA), second = this.plans.get(request.tokenB);
    if (!first || !second || request.tokenA === request.tokenB || this.settlingToken)
      return { ok: false, message: '两个不同的有效候选均须保留，且不得有正在结算的计划。' };
    const active = this.options.getSnapshot(request.projectRoot);
    const sameBase = ({ request: source }: Prepared) => !source.update &&
      source.projectRoot === request.projectRoot && source.openInstanceId === request.openInstanceId &&
      source.baseRevision === request.baseRevision && snapshotsEqual(source.project, request.project);
    if (!active || active.openInstanceId !== request.openInstanceId || active.revision !== request.baseRevision ||
        !snapshotsEqual(active.project, request.project) || !sameBase(first) || !sameBase(second) ||
        first.request.script !== second.request.script)
      return { ok: false, message: '仅可比较同一当前工程修订、同一剧本的新镜头候选。请重新保留明确候选。' };
    const a = compareGenesisPlanBlock(first.plan, request.project, request.blockIndex);
    const b = compareGenesisPlanBlock(second.plan, request.project, request.blockIndex);
    if (!a || !b) return { ok: false, message: '所选原剧本镜头不同时存在于两个候选。' };
    return { ok: true, tokenA: request.tokenA, tokenB: request.tokenB, blockIndex: request.blockIndex,
      a, b, risk: 'unknown', cost: 'unknown', pixelsChecked: false, mediaFilesChecked: false, changed: false };
  }

  readCandidateImage(request: AssetCanvasImageReadRequest): AssetCanvasImageReadResponse | undefined {
    for (const prepared of this.plans.values()) {
      const source = prepared.request;
      if (source.projectRoot !== request.projectRoot) continue;
      const found = prepared.arts.get(request.assetId);
      if (!found || found.asset.sha256 !== request.sha256) continue;
      // Ordinary canvas parts are not provisional artwork. Only a matching
      // candidate needs a snapshot to check the current session and revision.
      const active = this.options.getSnapshot(request.projectRoot);
      if (!active || source.project.id !== active.project.id ||
        source.openInstanceId !== active.openInstanceId || source.baseRevision !== active.revision) continue;
      return { ok: true, status: 'ready', assetId: found.asset.id, mimeType: 'image/png',
        width: found.asset.width, height: found.asset.height,
        byteLength: found.bytes.byteLength, bytes: new Uint8Array(found.bytes) };
    }
  }

  async commit(request: GenesisScriptCommitRequest): Promise<GenesisScriptCommitResponse> {
    const prepared = this.plans.get(request.token);
    if (!prepared) return { ok: false, message: '候选已过期，请重新解析。', ...(request.checkOnly ? { uncertain: true } : {}) };
    const source = prepared.request;
    if (request.updateSourceId !== source.update?.sourceId ||
      (request.script !== undefined && request.script !== source.script) ||
      (request.sharedBackground !== undefined && JSON.stringify(request.sharedBackground) !== JSON.stringify(source.sharedBackground)) ||
      source.projectRoot !== request.projectRoot || source.baseRevision !== request.baseRevision ||
      source.openInstanceId !== request.openInstanceId || !snapshotsEqual(source.project, request.project)) {
      return { ok: false, message: '当前工程与候选不符，请重新解析。' };
    }
    if (!request.allowPartialConfirm && prepared.plan.adaptationPreview?.unboundLinks.length)
      return { ok: false, message: '所选原著依据尚有未生成的镜头或台词；请查缺并重新规划。' };
    const outcomeConflict = prepared.plan.adaptationPreview?.outcomeChecks.find(row => row.blocksCommit);
    if (outcomeConflict) return { ok: false,
      message: `第 ${outcomeConflict.block} 镜“${outcomeConflict.label}”必须保留声明的原动作结果；请核对候选与原文后重新规划。` };
    const update = prepared.update;
    const candidate = update?.project ?? prepared.plan.candidateProject;
    const createdShotIds = [...(update?.createdShotIds ?? prepared.plan.createdShotIds)];
    const firstShotId = createdShotIds[0] ?? (update
      ? update.changedShotIds.find(id => candidate?.shots.some(shot => shot.id === id))
        ?? candidate?.shots[0]?.id ?? update.sourceId
      : undefined);
    if (!candidate || !firstShotId) return { ok: false, message: '没有可生成的有效镜头。' };
    if (update && !update.changed) {
      const active = this.options.getSnapshot(request.projectRoot);
      if (!active || active.openInstanceId !== request.openInstanceId || active.revision !== request.baseRevision ||
        !snapshotsEqual(active.project, request.project)) return { ok: false, message: '工程已变化，请重新预览。' };
      if (update.hasIssues && !request.allowPartialConfirm) return { ok: false, message: '没有可确认的差异，请先选择要更新或保留的内容。' };
      return { ok: true, operationId: request.token, updateSourceId: update.sourceId, changed: false,
        firstShotId, createdShotIds, changedShotIds: [], ...(update.receiptId ? { receiptId: update.receiptId } : {}),
        ...(update.replayed ? { replayed: true as const } : {}), savedRevision: request.baseRevision, project: request.project, performanceLinks: [] };
    }
    if (!request.checkOnly && (update?.hasIssues ?? prepared.plan.hasIssues) && !request.allowPartialConfirm) {
      return { ok: false, message: '请修正行级问题，或明确确认仅生成合法内容。' };
    }
    if (this.settlingToken && this.settlingToken !== request.token) {
      return { ok: false, message: '另一次生成正在结算，请先查询其结果。' };
    }
    const { projects, getSnapshot, getSavedProject, settleRecoveredSave } = this.options;
    this.settlingToken = request.token;
    const response = await commitTrackedGenesisProject({ ...request, operationId: request.token },
      projects, getSnapshot, getSavedProject, settleRecoveredSave, {
        identity: 'genesis-script',
        hasCommit: project => update
          ? project.genesisScriptSources?.some(item => item.id === update.sourceId && item.lastOperationId === request.token) === true
          : createdShotIds.every(id => project.shots.some(shot => shot.id === id)),
        success: project => ({ ok: true as const, operationId: request.token, firstShotId, createdShotIds,
          ...(update ? { updateSourceId: update.sourceId, changedShotIds: [...update.changedShotIds],
            ...(update.receiptId ? { receiptId: update.receiptId } : {}) } : {}),
          savedRevision: request.baseRevision + 1, project,
          performanceLinks: (update ? [] : prepared.plan.performances).flatMap(row =>
            row.status === 'ready' && row.shotId && row.dialogueId ? [{
              status: 'ready' as const, shotId: row.shotId, dialogueId: row.dialogueId, layerId: row.layerId,
              eventIds: [...row.eventIds], ...(row.motionKeyTimes ? { motionKeyTimes: [...row.motionKeyTimes] } : {}),
              ...(row.anchorCoverage ? { anchorCoverage: row.anchorCoverage } : {}),
              ...(row.motionKeys ? { motionKeys: row.motionKeys.map(key =>
                ({ timeMs: key.timeMs, properties: [...key.properties] })) } : {}),
            }] : []),
        }),
        create: settle => this.save(prepared, candidate, request.token, settle),
      });
    if (response.ok || !response.uncertain) this.settlingToken = null;
    return response;
  }

  private async save(prepared: Prepared, candidate: Project, token: string,
    settle: (project: Project) => boolean): Promise<Project | { ok: false; message: string }> {
    const { request, plan, update, missingRecording, selectedLegacyVersions } = prepared;
    const withExpectedVersion = (asset: Project['assets'][number]) => {
      const pinned = selectedLegacyVersions?.get(asset.id);
      return pinned ? { ...asset, sha256: pinned } : asset;
    };
    const shotIds = new Set(update ? [...update.createdShotIds, ...update.changedShotIds] : plan.createdShotIds);
    const authored = candidate;
    const createdShots = authored.shots.filter(shot => shotIds.has(shot.id));
    const newRecordings = new Set<string>();
    const { onContinuationRecordingConflict } = this.options;
    if (update && onContinuationRecordingConflict) for (const shot of createdShots) {
      const before = request.project.shots.find(row => row.id === shot.id);
      for (const line of shot.dialogues) {
        const clip = shot.audioClips.find(row => row.id === line.audioClipId);
        if (!clip) continue;
        const oldLine = before?.dialogues.find(row => row.id === line.id);
        const oldClip = before?.audioClips.find(row => row.id === oldLine?.audioClipId);
        if (!oldClip || oldClip.assetId !== clip.assetId) newRecordings.add(clip.assetId);
      }
    }
    const actors = new Set(createdShots.flatMap(shot => [
      ...shot.layers.flatMap(layer => layer.source.kind === 'character' ? [layer.source.characterId] : []),
      ...shot.dialogues.flatMap(line => line.characterId ? [line.characterId] : []),
    ]));
    const newActors = candidate.characters.filter(actor => actors.has(actor.id) &&
      !request.project.characters.some(original => actor.id === original.id));
    const newVoiceIds = new Set(newActors.map(actor => actor.defaultVoiceProfileId));
    const additions = { ...candidate, characters: newActors, shots: createdShots,
      voiceProfiles: candidate.voiceProfiles.filter(voice => newVoiceIds.has(voice.id)) };
    const art = [...prepared.arts.values()].filter(item => scanAssetReferences(additions, item.asset.id).length > 0);
    const directory = await mkdtemp(path.join(tmpdir(), 'panda-genesis-script-'));
    try {
      const candidates = await Promise.all(art.map(async ({ asset, bytes }, index) => {
        const safeName = asset.name.replace(/[<>:"/\\|?*]/gu, '-');
        const sourcePath = path.join(directory, `${safeName}-${index + 1}.png`);
        await writeFile(sourcePath, bytes, { flag: 'wx' });
        return { sourcePath, declaredMimeType: 'image/png' };
      }));
      const result = await this.options.importer.importCandidates({
        projectRoot: request.projectRoot, project: request.project, baseRevision: request.baseRevision, candidates,
      }, {
        openInstanceId: request.openInstanceId, operationId: token,
        hasCommitted: project => update
          ? project.genesisScriptSources?.some(item => item.id === update.sourceId && item.lastOperationId === token) === true
          : createdShots.every(shot => project.shots.some(item => item.id === shot.id)),
        imageHashes: new Set(art.map(item => item.asset.sha256!)), settleRecoveredSave: settle,
        async apply(project, imports) {
          const changed: string[] = [];
          for (const id of newRecordings) {
            const recording = project.assets.find(asset => asset.id === id && asset.kind === 'audio');
            if (!recording || await inspectGenesisAsset(request.projectRoot, withExpectedVersion(recording)) !== 'ready')
              changed.push(id);
          }
          if (changed.length) {
            onContinuationRecordingConflict?.(changed);
            throw new Error('所选补录文件在确认前已变化，未更改原对白。');
          }
          if (missingRecording) {
            const original = project.assets.find(asset => asset.id === missingRecording.assetId);
            if (!original || !await roughCutVoiceFileMissing(request.projectRoot, original.relativePath))
              throw new Error('原录音状态已经变化，未覆盖，请重新核对。');
            const replacement = project.assets.find(asset => asset.id === missingRecording.replacementAssetId);
            if (!replacement || !newRecordings.has(replacement.id) && await inspectGenesisAsset(request.projectRoot, withExpectedVersion(replacement)) !== 'ready')
              throw new Error('所选补录文件不可用，未更改原对白。');
          }
          const assetIds = new Map<string, string>();
          const newAssets = new Map<string, ImageAsset>();
          art.forEach(({ asset }, index) => {
            const row = imports[index];
            if (!row?.asset || row.asset.kind !== 'image' || row.asset.sha256 !== asset.sha256 ||
              (row.status !== 'imported' && row.status !== 'duplicate')) throw new Error('内置素材没有完整保存，未生成作品。');
            assetIds.set(asset.id, row.asset.id);
            if (row.status === 'imported') newAssets.set(row.asset.id, { ...row.asset, name: asset.name, usage: asset.usage });
          });
          const materialized = new Map(createdShots.map(shot => [shot.id, remapStagedImageReferences(shot, assetIds)]));
          const savedShots = update ? authored.shots.map(shot => materialized.get(shot.id) ?? shot)
            : [...project.shots, ...materialized.values()];
          const savedShotIds = new Set((update ? authored.shots : [...project.shots, ...createdShots]).map(shot => shot.id));
          const candidateTakes = (authored.shotTakes ?? []).filter(set => savedShotIds.has(set.shotId) && shotIds.has(set.shotId));
          const stagedTakeIds = new Set(candidateTakes.map(set => set.shotId));
          const shotTakes = [...(project.shotTakes ?? []).filter(set => savedShotIds.has(set.shotId) && !stagedTakeIds.has(set.shotId)),
            ...candidateTakes.map(set => remapStagedImageReferences(set, assetIds))];
          let next = ProjectSchema.parse({ ...project,
            ...(shotTakes.length || project.shotTakes ? { shotTakes } : {}),
            assets: project.assets.map(asset => newAssets.get(asset.id) ?? asset),
            characters: [...retainGenesisActionDependencies(project, authored, createdShots),
              ...newActors.map(actor => remapStagedImageReferences(actor, assetIds))],
            shots: savedShots,
            voiceProfiles: [...project.voiceProfiles, ...additions.voiceProfiles],
            ...(update ? { genesisScriptSources: authored.genesisScriptSources?.map(item =>
              item.id === update.sourceId ? { ...item, lastOperationId: token } : item) } : {}),
          });
          if (prepared.sharedBackgroundShotIds && request.sharedBackground) {
            const [first, ...rest] = sharedBackgroundLayers(next, prepared.sharedBackgroundShotIds);
            const shared = extractSharedSceneFromShot(next, first!.shotId, {
              name: request.sharedBackground.name, layerIds: [first!.layerId],
            });
            next = shared.project;
            const memberId = shared.sharedScene.members[0]!.memberId;
            for (const row of rest) next = linkExistingShotToSharedScene(next, row.shotId, shared.sharedScene.id,
              { [memberId]: row.layerId });
          }
          next = update ? settleGenesisScriptMaterialization(next, update.sourceId, update.createdShotIds, authored)
            : captureGenesisScriptSource({ ...plan, candidateProject: next }, token,
              createHash('sha256').update(request.script).digest('hex'), assetIds) ?? next;
          const media = collectExportPreparationMedia({ ...next, shots: next.shots.filter(shot => shotIds.has(shot.id)) });
          const newShotMedia = update ? new Set(collectExportPreparationMedia({
            ...next, shots: next.shots.filter(shot => update.createdShotIds.includes(shot.id)),
          }).map(row => row.asset.id)) : undefined;
          const oldMedia = update ? new Set(collectExportPreparationMedia({
            ...request.project, shots: request.project.shots.filter(shot => shotIds.has(shot.id)),
          }).map(row => row.asset.id)) : undefined;
          for (const { asset, optionalExpression } of media) {
            if (oldMedia?.has(asset.id) && !newShotMedia?.has(asset.id)) continue;
            if (newAssets.has(asset.id) || optionalExpression) continue;
            const source = await resolveProjectAssetPath(request.projectRoot, asset.relativePath);
            const details = source ? await stat(source).catch(() => null) : null;
            if (!details?.isFile() || details.size <= 0) {
              throw new Error(`镜头引用的素材「${asset.name}」已缺失，请改用其他素材后再生成。`);
            }
          }
          return next;
        },
      });
      return result.projectChanged ? result.project : { ok: false, message: '工程未保存，未生成作品。' };
    } finally {
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
