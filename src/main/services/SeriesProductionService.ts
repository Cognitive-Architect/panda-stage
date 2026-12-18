import { genesisUsesDirectorBaseline } from '../../domain/scene/genesisScriptUpdate';
import { occurrenceId } from '../../domain/composition-audio-occurrences';
import { ProjectSchema } from '../../domain/models/project';
import { createHash, randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { Project } from '../../domain/models/project';
import { planSeriesEpisode, seriesEpisodeScriptDefaults } from '../../domain/services/SeriesTemplateService';
import { PROJECT_ROOT_EXTENSION } from '../../shared/project-api';
import { SeriesBatchContinueSchema, SeriesBatchSubmissionSchema, SeriesEpisodeProductionInputSchema, SeriesScriptInputSchema, SeriesProductionPlanSchema,
  type SeriesBatchAction, type SeriesBatchReceipt } from '../../shared/series-production-api';
import { AssetImportService, type AssetImportRevisionSnapshot } from './AssetImportService';
import { GenesisScriptService } from './GenesisScriptService';
import { PROJECT_FILE_NAME } from './ProjectFileSystemService';
import { ProjectService } from './ProjectService';
import type { ProjectOperationCoordinator } from './ProjectOperationCoordinator';
import { assessSeriesProduction, inspectPlannedEpisode, inspectSavedEpisode } from './SeriesProductionPlan';
import { readBoundedJsonFile, writeDurableJsonFile } from './fla-commit-primitives';

const MAX_RECORD = 4_000_000;
const Clock = z.string().min(1).max(80);
const Work = z.strictObject({ operationId: z.uuid(), fingerprint: z.string(), input: SeriesScriptInputSchema,
  expectedProjectUpdatedAt: Clock.optional() });
const Receipt = z.strictObject({
  ...SeriesEpisodeProductionInputSchema.shape,
  state: z.enum(['pending', 'running', 'uncertain', 'partial', 'completed', 'failed']),
  attempt: Work,
  pastOperations: z.array(z.strictObject({ id: z.uuid(), fingerprint: z.string() })).max(32),
  projectRoot: z.string().optional(), projectId: z.uuid().optional(), projectUpdatedAt: Clock.optional(),
  priorSignature: z.string().optional(), pendingToken: z.uuid().optional(),
  voicePickups: z.array(z.strictObject({ ordinal: z.number().int().min(1).max(4000), label: z.string().max(300),
    shotId: z.uuid().optional(), dialogueId: z.uuid().optional() })).max(64).optional(),
  sourceId: z.uuid().optional(), resultingShotIds: z.array(z.uuid()).max(1000).optional(),
  notices: z.array(z.string().max(1000)).max(32).optional(), uncertainty: z.string().max(1000).optional(), plannedComplete: z.boolean().optional(),
});
const Journal = z.strictObject({ batchId: z.uuid(), fingerprint: z.string(), parentDirectory: z.string(),
  templateRoot: z.string(), templateVersionId: z.uuid(), templateSignature: z.string(), episodes: z.array(Receipt).min(1).max(12), planning: SeriesProductionPlanSchema.optional() });
type Journal = z.infer<typeof Journal>;
type Receipt = z.infer<typeof Receipt>;
const validId = z.uuid();
// A running journal with an intent token can be the last durable write before a crash.
const needsSaveProof = (row: Receipt) => row.state === 'uncertain' || (row.state === 'running' && !!row.pendingToken);
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 1000);
const publicReceipt = ({ batchId, templateVersionId, episodes, planning }: Journal) => ({ batchId, templateVersionId, planning, episodes: episodes.map(row => ({
  name: row.name, episodeId: row.episode.episodeId, productionOrder: row.episode.productionOrder, storyStart: row.episode.storyStart,
  storyEnd: row.episode.storyEnd, operationId: row.attempt.operationId, state: row.state, projectRoot: row.projectRoot, projectId: row.projectId,
  projectUpdatedAt: row.projectUpdatedAt, sourceId: row.sourceId, resultingShotIds: row.resultingShotIds, notices: row.uncertainty ? [...row.notices ?? [], row.uncertainty] : row.notices,
})) });

/** Runs the existing two-phase Genesis planner on each independent native Project. The active editor is never switched. */
export class SeriesProductionService {
  private readonly fileLocks = new Map<string, Promise<unknown>>();
  private readonly workers = new Map<string, Promise<void>>();
  constructor(private readonly directory: string, private readonly projects: ProjectService,
    private readonly editorOwns: (root: string) => boolean = () => false,
    private readonly coordinator?: ProjectOperationCoordinator) {}

  private file(batchId: string) { return path.join(this.directory, validId.parse(batchId).toLowerCase() + '.json'); }
  private read(batchId: string) { return readBoundedJsonFile(this.file(batchId), MAX_RECORD, Journal, 'Series production journal'); }
  private async write(journal: Journal) {
    const targetPath = this.file(journal.batchId);
    await writeDurableJsonFile(Journal.parse(journal), { targetPath, temporaryPath: targetPath + '.' + randomUUID() + '.tmp',
      maxBytes: MAX_RECORD, label: 'Series production journal' });
  }
  private lock<T>(id: string, action: () => Promise<T>): Promise<T> {
    const head = this.fileLocks.get(id) ?? Promise.resolve();
    const result = head.catch(() => undefined).then(action);
    this.fileLocks.set(id, result);
    void result.finally(() => { if (this.fileLocks.get(id) === result) this.fileLocks.delete(id); }).catch(() => undefined);
    return result;
  }

  async command(action: SeriesBatchAction): Promise<SeriesBatchReceipt> {
    if (action.kind === 'submit' || action.kind === 'plan') {
      const request = SeriesBatchSubmissionSchema.parse(action.value);
      if (!path.isAbsolute(request.parentDirectory) || !path.isAbsolute(request.templateRoot))
        throw new Error('请给出模板和分集存放目录的绝对路径。');
      if (request.brief?.source === 'saved-episodes') throw new Error('此计划应从已保存的原批次读取。');
      const inspect = (template: Project) => request.brief ? assessSeriesProduction(request.brief,
        template.seriesTemplate!.spec.slots, [...request.episodes].sort((a, b) => a.episode.productionOrder - b.episode.productionOrder).map(row => {
          try {
            return inspectPlannedEpisode(template, row);
          } catch (error) {
            return { episode: { episodeId: row.episode.episodeId, name: row.name, status: 'blocked' as const,
              shots: [], notices: [message(error)], resourceNeeds: [] } };
          }
        })) : undefined;
      if (action.kind === 'plan') {
        const template = await this.projects.readSeriesTemplate(request.templateRoot);
        return { batchId: request.batchId, templateVersionId: template.seriesTemplate!.spec.versionId, episodes: [], planning: inspect(template) };
      }
      const journal = await this.lock(request.batchId, async () => {
        const existing = await this.read(request.batchId), fingerprint = digest(request);
        if (existing) {
          if (existing.fingerprint !== fingerprint) throw new Error('该批次 ID 对应的是另一份输入。');
          return existing;
        }
        const template = await this.projects.readSeriesTemplate(request.templateRoot);
        const templateVersionId = template.seriesTemplate!.spec.versionId;
        const planning = inspect(template);
        const byId = new Map(request.episodes.map(row => [row.episode.episodeId, row]));
        const ranked = planning ? planning.episodes.map(plan => byId.get(plan.episodeId)!) : request.episodes;
        const episodes: Receipt[] = ranked.map((row, index) => {
          const stale = row.episode.templateVersionId !== undefined && row.episode.templateVersionId !== templateVersionId;
          return { ...row, episode: planning ? { ...row.episode, productionOrder: index + 1 } : row.episode,
            state: stale ? 'failed' : 'pending', pastOperations: [],
            ...(stale ? { notices: ['系列模板版本已变化，请重新预览后提交这一集。'] } : {}),
            attempt: { operationId: row.episode.operationId, input: row.input, fingerprint: digest(row.input) } };
        });
        const record: Journal = { batchId: request.batchId, fingerprint, parentDirectory: request.parentDirectory,
          templateRoot: request.templateRoot, templateVersionId, templateSignature: digest(template), episodes, planning };
        await this.write(record);
        return record;
      });
      this.kick(journal.batchId);
      return publicReceipt(journal);
    }
    if (action.kind === 'continue') {
      const value = SeriesBatchContinueSchema.parse(action.value);
      if (this.workers.has(value.batchId)) throw new Error('这批分集仍在结算；请先再次查询。');
      const record = await this.lock(value.batchId, async () => {
        const journal = await this.require(value.batchId);
        const row = journal.episodes.find(item => item.episode.episodeId === value.episodeId);
        if (!row || !row.projectRoot) throw new Error('该分集没有已保存的工程，无法局部续作。');
        const fingerprint = digest([value.input, value.expectedProjectUpdatedAt]);
        const previous = row.pastOperations.find(item => item.id === value.operationId);
        if (row.attempt.operationId === value.operationId || previous) {
          if ((previous?.fingerprint ?? row.attempt.fingerprint) !== fingerprint) throw new Error('此操作 ID 的请求内容不同。');
          return journal;
        }
        if (needsSaveProof(row)) throw new Error('上次保存结果待核对，请先恢复待运行分集。');
        if (row.pastOperations.length >= 32) throw new Error('此分集续作记录已达上限。');
        if (this.editorOwns(row.projectRoot)) throw new Error('请先保存并关闭这一集的编辑器，再续作同一份工程。');
        const project = (await this.projects.openReadOnly(row.projectRoot)).project;
        if (project.id !== row.projectId || project.updatedAt !== value.expectedProjectUpdatedAt) throw new Error('已保存工程已变化，请重新核对版本。');
        if (row.sourceId && (value.input.update?.sourceId !== row.sourceId || !value.input.update.scope))
          throw new Error('已有作品的续作必须指定原剧本来源和局部返工范围。');
        row.pastOperations.push({ id: row.attempt.operationId, fingerprint: row.attempt.fingerprint });
        row.attempt = { operationId: value.operationId, input: value.input, fingerprint, expectedProjectUpdatedAt: value.expectedProjectUpdatedAt };
        row.state = 'pending';
        row.pendingToken = undefined;
        row.uncertainty = undefined;
        row.plannedComplete = undefined;
        row.priorSignature = undefined;
        await this.write(journal);
        return journal;
      });
      this.kick(record.batchId);
      return publicReceipt(record);
    }
    const journal = await this.require(action.batchId);
    if (action.kind === 'plan-existing') {
      if (action.brief.source !== 'saved-episodes') throw new Error('请选择从已保存的原批次规划。');
      const parts = await Promise.all(journal.episodes.map(async row => {
        if (row.projectRoot && row.projectId && !needsSaveProof(row)) {
          const project = (await this.projects.openReadOnly(row.projectRoot).catch(() => null))?.project;
          const state = project?.seriesTemplate;
          if (project?.id === row.projectId && state?.episode?.episodeId === row.episode.episodeId &&
            state.spec.versionId === journal.templateVersionId)
            return { ...inspectSavedEpisode(project, row.episode.episodeId, row.name), slots: state.spec.slots };
        }
        return { episode: { episodeId: row.episode.episodeId, name: row.name, status: 'blocked' as const,
          shots: [], notices: ['没有已确认的原分集工程。'], resourceNeeds: [] }, slots: undefined };
      }));
      return { ...publicReceipt(journal), planning: assessSeriesProduction(action.brief,
        parts.find(row => row.slots)?.slots ?? [], parts) };
    }
    if (action.kind === 'recover') this.kick(action.batchId);
    if (action.kind === 'inspect-episode') {
      const row = journal.episodes.find(item => item.episode.episodeId === action.episodeId);
      if (!row?.projectRoot || !row.projectId || needsSaveProof(row)) throw new Error('分集没有可续作的已确认版本。');
      const project = (await this.projects.openReadOnly(row.projectRoot)).project;
      if (project.id !== row.projectId) throw new Error('分集路径已指向其他工程，未读取内容。');
      const source = project.genesisScriptSources?.find(item => item.id === row.sourceId);
      if (row.sourceId && !source) throw new Error('分集原剧本来源已经不存在。');
      const shots = (source?.shots ?? []).flatMap(owned => {
        const shot = project.shots.find(item => item.id === owned.shotId);
        if (!shot) return [];
        const ids = new Set(owned.dialogues.map(line => line.dialogueId));
        return [{ id: shot.id, name: shot.name, dialogues: shot.dialogues.filter(line => ids.has(line.id))
          .map(line => ({ id: line.id, text: line.text, hasRecording: !!line.audioClipId || !!line.preparedAudio })) }];
      });
      return { ...publicReceipt(journal), editing: { episodeId: action.episodeId, savedAt: project.updatedAt, sourceId: source?.id,
        shots, recordings: project.assets.flatMap(asset => asset.kind === 'audio' && asset.durationMs
          ? [{ id: asset.id, name: asset.name }] : []) } };
    }
    return publicReceipt(journal);
  }

  async settled(batchId: string): Promise<void> { await this.workers.get(batchId); }

  private async require(batchId: string) {
    const result = await this.read(batchId);
    if (!result) throw new Error('找不到系列批次。');
    return result;
  }

  private kick(batchId: string) {
    if (this.workers.has(batchId)) return;
    const job = this.lock(batchId, async () => {
      const journal = await this.require(batchId);
      for (const row of journal.episodes) {
        if (row.state !== 'pending' && row.state !== 'running' && row.state !== 'uncertain') continue;
        await this.perform(journal, row);
      }
    });
    this.workers.set(batchId, job);
    void job.finally(() => this.workers.delete(batchId)).catch(() => undefined);
  }

  private bindPlannedShots(journal: Journal, row: Receipt, source: NonNullable<Project['genesisScriptSources']>[number]) {
    const plan = journal.planning?.episodes.find(item => item.episodeId === row.episode.episodeId);
    if (!plan || row.attempt.operationId !== row.episode.operationId) return;
    // A trusted Genesis source from this exact attempt can establish the mapping once.
    // Duplicate original labels are not a stable block mapping, so leave them unbound.
    for (const shot of plan.shots) {
      if (shot.shotId || plan.shots.filter(item => item.label === shot.label).length !== 1) continue;
      const matches = source.shots.filter(item => item.scriptName === shot.label);
      if (matches.length === 1) shot.shotId = matches[0]!.shotId;
    }
  }

  private async seedEditorialCut(root: string, project: Project, authoredShotIds: readonly string[]): Promise<Project> {
    const authored = new Set(authoredShotIds);
    const shots = project.shots.filter(shot => authored.has(shot.id));
    if (!shots.length || project.editorialSequences?.length && project.editorialSequences.every(row => row.occurrences.length)) return project;
    const cuts = project.editorialSequences?.length ? project.editorialSequences : [{
      id: occurrenceId(project.id, [], 'episode-default-cut'), name: '本集正片', occurrences: [],
    }];
    const actual = await this.projects.transact(root, async transaction => {
      if (this.editorOwns(root) || digest(transaction.existingDocument.project) !== digest(project))
        throw new Error('分集在建立作品序列时被编辑，已保留正式镜头以供人工续作。');
      const prepared = ProjectSchema.parse({ ...project, updatedAt: new Date().toISOString(), editorialSequences: cuts.map(cut =>
        cut.occurrences.length ? cut : { ...cut, occurrences: shots.map(shot => ({
          id: occurrenceId(cut.id, [], shot.id), shotId: shot.id, sourceInMs: 0, sourceOutMs: shot.durationMs,
        })) }) });
      return transaction.save(prepared, undefined, () => { if (this.editorOwns(root)) throw new Error('分集已在编辑器打开。'); });
    });
    return actual.project;
  }

  private async perform(journal: Journal, row: Receipt) {
    const priorPickups = row.voicePickups;
    let needsProof = needsSaveProof(row);
    try {
      const root = row.projectRoot ?? path.join(journal.parentDirectory, row.name.trim() + PROJECT_ROOT_EXTENSION);
      if (needsProof && (!row.projectRoot || !row.projectId))
        throw new Error('缺少待核对分集的原工程身份，没有重新创建或写入。');
      if (this.editorOwns(root)) throw new Error('该分集工程在编辑器打开，不能从后台覆盖。');
      let project: Project;
      const existing = await lstat(root).catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      });
      if (existing) {
        if (!existing.isDirectory() || existing.isSymbolicLink()) throw new Error('目标不是安全的分集工程目录。');
        project = (await this.projects.openReadOnly(root)).project;
        if (project.seriesTemplate?.episode?.operationId !== row.episode.operationId || (row.projectId && project.id !== row.projectId))
          throw new Error('同名目录属于另一份工程，未覆盖。');
      } else {
        if (needsProof || row.projectRoot || row.projectId)
          throw new Error('找不到记录中的原分集工程，请恢复原目录再核对；没有重新创建或写入。');
        const template = await this.projects.readSeriesTemplate(journal.templateRoot);
        if (digest(template) !== journal.templateSignature) throw new Error('模板内容已变化，不能自动替换冻结的模板输入。');
        const pinned = { ...row.episode, templateVersionId: row.episode.templateVersionId ?? journal.templateVersionId };
        const episodePlanning = { deferUnboundVoice: row.attempt.input.allowPartial };
        const preview = planSeriesEpisode(template, pinned, episodePlanning);
        if (!preview.project) throw new Error([...preview.issues, ...preview.missing.map(item => `缺少“${item.label}”`)].join('；'));
        project = (await this.projects.createAt(journal.parentDirectory, row.name, { name: row.name }, journal.templateRoot, pinned, episodePlanning)).project;
      }
      // A formal Genesis receipt survives a crash between its Project commit and the batch journal write.
      const previous = row.pendingToken && project.genesisScriptSources?.find(source => source.lastOperationId === row.pendingToken || source.id === row.pendingToken);
      if (previous) {
        needsProof = true;
        row.sourceId = previous.id; row.resultingShotIds = previous.shots.map(item => item.shotId);
        this.bindPlannedShots(journal, row, previous);
        project = await this.seedEditorialCut(root, project, row.resultingShotIds);
        row.projectUpdatedAt = project.updatedAt;
        row.state = row.plannedComplete ? 'completed' : 'partial';
        row.uncertainty = undefined;
        await this.write(journal); return;
      }
      if (needsProof) {
        row.state = 'uncertain';
        row.uncertainty = '上次保存结果仍待核对，未找到该次写入的正式回执；没有重新写入。';
        await this.write(journal);
        return;
      }
      row.projectRoot = root;
      row.projectId = project.id;
      row.projectUpdatedAt = project.updatedAt;
      row.state = 'running';
      await this.write(journal);

      if (row.priorSignature && row.priorSignature !== digest(project))
        throw new Error('上次运行后工程已修改，未覆盖；请以新修订发起局部续作。');
      if (row.attempt.expectedProjectUpdatedAt && row.attempt.expectedProjectUpdatedAt !== project.updatedAt)
        throw new Error('分集已保存版本改变，未覆盖。');

      const projectFile = path.join(root, PROJECT_FILE_NAME);
      const originalBytes = readFileSync(projectFile);
      let formal = project;
      let active: AssetImportRevisionSnapshot = { project, revision: 0, openInstanceId: 1 };
      const snapshot = (candidate: string) => candidate === root && !this.editorOwns(root) &&
        (active.revision > 0 || readFileSync(projectFile).equals(originalBytes)) ? active : null;
      const local = new ProjectService({ coordinator: this.coordinator, onProjectSaved: (_root, saved, revision) => {
        formal = saved; active = { ...active, project: saved, revision: revision ?? active.revision + 1 };
      } });
      const importer = new AssetImportService({ projectService: local, getCurrentProjectSnapshot: snapshot });
      const scripts = new GenesisScriptService({ projects: local, importer, getSnapshot: snapshot, getSavedProject: () => formal,
        settleRecoveredSave: (_root, saved) => { formal = saved; active = { ...active, project: saved, revision: active.revision + 1 }; return true; },
      });
      const input = row.attempt.input;
      const capture = { project, projectRoot: root, baseRevision: 0, openInstanceId: 1 };
      const slotInputs = seriesEpisodeScriptDefaults(project, Boolean(input.update));
      if (slotInputs.issues.length) throw new Error(slotInputs.issues.join('；'));
      const source = input.update ? project.genesisScriptSources?.find(row => row.id === input.update?.sourceId) : undefined;
      const direction = input.direction ?? (genesisUsesDirectorBaseline(project, source) ? undefined :
        source?.direction ?? (slotInputs.directorStyleId ? { styleId: slotInputs.directorStyleId } : undefined));
      const defaultRecipes = new Map(Object.entries(slotInputs.recipeByName).map(([name, id]) => [name.trim().toLocaleLowerCase(), id]));
      for (const [name, id] of Object.entries(input.recipeByName ?? {})) defaultRecipes.set(name.trim().toLocaleLowerCase(), id);
      const audioByOrdinal: NonNullable<typeof input.audioByOrdinal> = { ...slotInputs.audioByOrdinal };
      const episode = project.seriesTemplate;
      const unboundSlots = episode?.spec.slots.flatMap(slot =>
        slot.kind === 'voice' && slot.required && slot.dialogueOrdinal !== undefined && !episode.resolved?.[slot.id]
          ? [{ ordinal: slot.dialogueOrdinal, label: slot.label }] : []) ?? [];
      if (!input.update) for (const { ordinal } of unboundSlots) audioByOrdinal[String(ordinal)] = { audioAssetId: null };
      for (const [ordinal, override] of Object.entries(input.audioByOrdinal ?? {}))
        audioByOrdinal[ordinal] = { ...audioByOrdinal[ordinal], ...override };
      const planned = scripts.plan({ ...capture, script: input.script, scene: input.scene,
        direction, audioByOrdinal: Object.keys(audioByOrdinal).length ? audioByOrdinal : undefined,
        recipeByName: defaultRecipes.size ? Object.fromEntries(defaultRecipes) : undefined, update: input.update });
      if (!planned.ok) throw new Error(planned.message);
      const scripted = new Set(planned.plan.dialogues.map(row => String(row.ordinal)));
      const missingVoiceRows = Object.keys(slotInputs.audioByOrdinal).filter(ordinal => !scripted.has(ordinal));
      if (missingVoiceRows.length) throw new Error(`本集剧本没有配音槽所需的对白序号：${missingVoiceRows.join('、')}。`);
      const projected = planned.plan.candidateProject;
      const voicePickups = input.update ? (priorPickups ?? []).map(pickup => {
        if (pickup.shotId && pickup.dialogueId) return pickup;
        // Learn the formal identity only from a selected addition or from
        // the planner's explicit confirmation of the existing recording.
        const draft = planned.plan.dialogues.find(line => line.ordinal === pickup.ordinal);
        const matched = draft && planned.update?.rows.find(item => item.kind === 'dialogue' &&
          (item.status === 'add' || item.confirmedAudioAssetId !== undefined) && item.key === 'dialogue:' + draft.draftRowId);
        if (!matched?.shotId || !matched.targetId ||
          !projected?.shots.find(shot => shot.id === matched.shotId)?.dialogues.some(line => line.id === matched.targetId)) return pickup;
        return { ...pickup, shotId: matched.shotId, dialogueId: matched.targetId };
      }) : unboundSlots.map(slot => {
        const pending = planned.plan.dialogues.find(line => line.ordinal === slot.ordinal);
        return { ...slot, shotId: pending?.shotId ?? undefined, dialogueId: pending?.dialogueId ?? undefined };
      });
      const missingPickups = voicePickups.flatMap(pickup => {
        const shot = projected?.shots.find(item => item.id === pickup.shotId);
        const line = shot?.dialogues.find(item => item.id === pickup.dialogueId);
        return line?.preparedAudio || line?.audioClipId && shot?.audioClips.some(clip => clip.id === line.audioClipId)
          ? [] : [`第 ${pickup.ordinal} 句缺少“${pickup.label}”配音，保留工程待补录。`];
      });
      row.voicePickups = voicePickups.length ? voicePickups : undefined;
      row.notices = [...missingPickups, ...(planned.update?.rows.flatMap(item => item.details ?? []) ?? []),
        ...planned.plan.dialogues.flatMap(item => item.issueCode && item.issueMessage ? [item.issueMessage] : []),
        ...planned.plan.performances.flatMap(item => item.issueMessage ? [item.issueMessage] : []),
        ...planned.plan.parsed.sceneParseIssues.map(item => item.message)].slice(0, 32).map(value => value.slice(0, 1000));
      row.plannedComplete = !missingPickups.length && !(planned.update?.hasIssues ?? planned.plan.hasIssues);
      if (!row.plannedComplete && !input.allowPartial) {
        if (input.update) row.voicePickups = priorPickups;
        row.pendingToken = undefined; row.state = 'partial'; await this.write(journal); return;
      }
      row.pendingToken = planned.token;
      row.priorSignature = digest(project);
      await this.write(journal);
      needsProof = true;
      const result = await scripts.commit({ ...capture, token: planned.token, allowPartialConfirm: input.allowPartial,
        updateSourceId: input.update?.sourceId });
      if (!result.ok) { needsProof = result.uncertain === true; throw new Error(result.message); }
      project = (await this.projects.openReadOnly(root)).project;
      const formalSource = project.genesisScriptSources?.find(source => source.lastOperationId === planned.token || source.id === planned.token ||
        source.id === result.updateSourceId);
      if (formalSource) this.bindPlannedShots(journal, row, formalSource);
      row.sourceId = formalSource?.id ?? row.sourceId;
      row.resultingShotIds = formalSource?.shots.map(shot => shot.shotId) ?? result.createdShotIds;
      project = await this.seedEditorialCut(root, project, row.resultingShotIds);
      row.projectUpdatedAt = project.updatedAt;
      row.state = row.plannedComplete ? 'completed' : 'partial';
      await this.write(journal);
    } catch (error) {
      row.state = needsProof ? 'uncertain' : row.sourceId ? 'partial' : 'failed';
      if (needsProof) row.uncertainty = message(error);
      else {
        if (row.attempt.input.update) row.voicePickups = priorPickups;
        row.pendingToken = undefined;
        row.notices = [message(error)];
      }
      await this.write(journal);
    }
  }
}
