import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';
import { createDesktopAutomationAssetImporter } from '../../src/main/ipc/desktop-automation-asset-import';
import { executeDesktopAssetImport } from '../../src/renderer/shell/desktopAutomationAssetImport';
import { AssetImportResponseSchema } from '../../src/shared/asset-import-api';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { promisify } from 'node:util';
import type { BrowserWindow, IpcMain } from 'electron';
import { createDesktopExportJobs } from '../../src/main/ipc/desktop-automation-export';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import { mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { collectGenesisSceneNeeds, evaluateShotAtTime, LayerService, ProjectSchema, scanAssetReferences, ShotService, type Project } from '../../src/domain';
import { saveActionRecipe } from '../../src/domain/actions/action-recipe';
import { directorPreviewProject } from '../../src/domain/scene/director-intent-report';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { ProjectService } from '../../src/main/services/ProjectService';
import { AssetImportService } from '../../src/main/services/AssetImportService';
import { AutosaveService } from '../../src/main/services/AutosaveService';
import { RecoveryService } from '../../src/main/services/RecoveryService';
import { GenesisScriptService } from '../../src/main/services/GenesisScriptService';
import { ProjectFileSystemService } from '../../src/main/services/ProjectFileSystemService';
import { executeGenesisScriptCommand, reconcileGenesisProduction } from '../../src/renderer/shell/desktopAutomationGenesis';
import { createHash, randomUUID } from 'node:crypto';
import { editorProjectStore, EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { GenesisActorCreationController } from '../../src/renderer/features/characters/createGenesisActor';
import { GenesisScriptCompareResponseSchema, GenesisScriptPlanRequestSchema } from '../../src/shared/genesis-script-api';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';

const TWO_SHOTS = `镜头：排练开场
背景：排练室
道具：圆凳
出场：张三、李四[整图]
时长：1s
对白：
张三：来练习。
表演：
1｜角色动作｜挥手
---
镜头：夜色告别
背景：夜色
出场：李四、张三
时长：1s
对白：
李四：再见。
表演：
2｜淡入`;

const folders: string[] = [];
afterEach(async () => { await Promise.all(folders.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });

async function harness(fileSystem?: ProjectFileSystemService, keep = false, editor = new EditorProjectStore()) {
  const directory = await mkdtemp(path.join(keep ? process.env.GENESIS_SCRIPT_FIXTURE! : tmpdir(), 'genesis-script-'));
  if (!keep) folders.push(directory);
  const root = path.join(directory, '双角色.pandastage');
  const autosave = new AutosaveService({ recoveryService: new RecoveryService(),
    clock: { setInterval: () => 0 as unknown as ReturnType<typeof setInterval>, clearInterval: () => undefined },
  });
  const projects = new ProjectService({ fileSystem, onProjectSaved: (savedRoot, project, revision) => {
    if (revision !== undefined) autosave.markFormalSaved(savedRoot, project, revision);
  } });
  const document = await projects.create(root, { name: '从空白开始' });
  editor.open(root, document.project);
  const sessionId = editor.getProjectInstanceId()!;
  const sync = async () => {
    const snapshot = editor.getSnapshot()!;
    autosave.track({ projectRoot: root, project: snapshot.project,
      revision: snapshot.revision, dirty: snapshot.dirty, openInstanceId: sessionId });
  };
  await sync();
  const snapshot = () => autosave.getProjectSnapshot(root);
  const importer = new AssetImportService({ projectService: projects, getCurrentProjectSnapshot: snapshot });
  const scripts = new GenesisScriptService({ projects, importer, getSnapshot: snapshot,
    getSavedProject: projectRoot => autosave.getSavedProjectForRoot(projectRoot),
    settleRecoveredSave: (projectRoot, project, baseRevision, openInstanceId) =>
      autosave.settleRecoveredFormalSave(projectRoot, project, baseRevision, openInstanceId),
  });
  return { root, directory, editor, projects, autosave, scripts, sync,
    capture: () => ({ projectRoot: root, project: editor.getSnapshot()!.project,
      baseRevision: editor.getSnapshot()!.revision, openInstanceId: sessionId }) };
}

it.each([false, true])('commits and reopens retargeted actions on an existing actor in both takes (append: %s)', async append => {
  const { root, editor, projects, scripts, sync, capture } = await harness();
  const controller = new GenesisActorCreationController(editor);
  const initial = capture();
  const seed = scripts.plan({ ...initial, script: '镜头：演员存档\n时长：2s\n出场：张三、李四[整图]' });
  if (!seed.ok) throw new Error(seed.message);
  const created = await controller.startScript({ ...initial, token: seed.token, allowPartialConfirm: true },
    sync, request => scripts.commit(request), '已有演员', () => true);
  if (!created.ok) throw new Error(created.message);
  const actor = created.project.characters.find(row => row.name === '张三');
  if (actor?.mode !== 'adaptive-parts') throw new Error('Missing existing actor');
  const bone = actor.bones?.find(row => row.name === '躯干');
  if (!bone) throw new Error('Missing torso');
  const motionId = randomUUID();
  const configured = ProjectSchema.parse({ ...created.project, universalMotions: [{
    id: motionId, name: '正式骨骼递件', category: 'custom', durationMs: 1000,
    referenceSkeleton: [{ slot: 'torso', parentSlot: null, length: bone.length ?? 20,
      restLocal: { x: 0, y: 0, rotationDeg: 0 } }],
    rootMotion: { hasTranslation: true, defaultMode: 'preserve' },
    channels: [{ slot: 'torso', property: 'transform.offsetY', keys: [
      { timeMs: 0, value: 0, interpolationToNext: 'linear' }, { timeMs: 1000, value: 10, interpolationToNext: 'linear' },
    ] }],
  }] });
  editor.updateProject(saveActionRecipe(configured, { name: '首次正式递件', steps: [], ensemble: {
    roles: [{ id: 'sender', label: '演员', kind: 'actor' }, { id: 'receiver', label: '对手', kind: 'actor' }],
    markers: [{ id: 'hand-off', label: '交接', offsetMs: 0 }],
    steps: [0, 1000, 2000].map(offsetMs => ({ id: randomUUID(), kind: 'action' as const,
      slot: 'sender', preferredName: '正式骨骼递件', offsetMs, syncId: 'hand-off', durationMs: 1000 })),
  } }), '添加正式动作配方');
  await sync();
  const input = capture();
  const update = append ? { sourceId: created.project.genesisScriptSources![0]!.id, blocks: { '1': null } } : undefined;
  const plan = scripts.plan({ ...input, update, script: '镜头：正式应用递件\n时长：4s\n出场：张三、李四\n表演：镜头时间=0ms｜配方｜首次正式递件｜槽=sender:角色1｜槽=receiver:角色2',
    direction: { styleId: 'restrained', alternateStyleId: 'exaggerated', keepTake: true } });
  if (!plan.ok) throw new Error(plan.message);
  expect(plan.plan.performances.find(row => row.property === 'ensemble-recipe')).toMatchObject({ status: 'ready' });
  if (append) expect(plan.update?.rows).toContainEqual(expect.objectContaining({ kind: 'shot', status: 'add' }));
  const saved = await controller.startScript({ ...input, token: plan.token, allowPartialConfirm: true, updateSourceId: update?.sourceId },
    sync, request => scripts.commit(request), '保存两版正式递件', () => true);
  if (!saved.ok) throw new Error(saved.message);
  const reopened = (await projects.openReadOnly(root)).project;
  const target = reopened.characters.find(row => row.id === actor.id);
  if (target?.mode !== 'adaptive-parts') throw new Error('Missing saved actor');
  const sources = target.universalMotionActionSources?.filter(row => row.universalMotionId === motionId);
  expect(sources).toHaveLength(1);
  expect(target.actions?.slice(0, actor.actions?.length)).toEqual(actor.actions);
  const show = saved.createdShotIds[0]!;
  expect(reopened.shotTakes?.find(row => row.shotId === show)?.takes).toHaveLength(2);
  const positions = [reopened, directorPreviewProject(reopened, show, 'alternate')!].map(project => {
    const shot = project.shots.find(row => row.id === show)!;
    const events = shot.timelineEvents.filter(row => row.type === 'character-action');
    expect(events.map(row => row.actionId)).toEqual(Array(3).fill(sources![0]!.generatedActionId));
    return evaluateShotAtTime(shot, 500, project).layers.find(row => row.id === events[0]!.layerId)
      ?.characterBonePose?.find(row => row.boneId === bone.id)?.values.offsetY ?? 0;
  });
  expect(positions[0]).toBeGreaterThan(0);
  expect(positions[1]).toBeGreaterThan(positions[0]!);
});

it('plans from an empty project without writes, then creates two editable shots and one History entry', async () => {
  const keep = Boolean(process.env.GENESIS_SCRIPT_FIXTURE);
  const { root, directory, editor, projects, autosave, scripts, sync, capture } = await harness(undefined, keep);
  const input = capture();
  expect(input.project.characters).toEqual([]);
  expect(input.project.assets).toEqual([]);
  const controller = new GenesisActorCreationController(editor);
  const { script, ...request } = GenesisScriptPlanRequestSchema.parse({ ...input,
    script: TWO_SHOTS, dialogueDurationByOrdinal: { '1': 800, '2': 800 } });
  expect(collectGenesisSceneNeeds(input.project, script).map(need => need.kind)).toEqual(['actor', 'actor', 'background', 'prop', 'background']);
  const planned = scripts.plan({ ...request, script });
  if (!planned.ok) throw new Error(planned.message);
  const candidate = planned.plan.candidateProject!;
  expect(planned.plan.createdShotIds).toHaveLength(2);
  expect(planned.plan.scheduledDialogueCount).toBe(2);
  expect(planned.plan.readyPerformanceCount).toBe(2);
  expect(candidate.characters.map(character => character.mode)).toEqual(['adaptive-parts', 'single-image']);
  const provisional = candidate.assets.find(asset => asset.kind === 'image')!;
  const lookup = vi.spyOn(autosave, 'getProjectSnapshot');
  expect(scripts.readCandidateImage({ projectRoot: root, assetId: randomUUID(), sha256: provisional.sha256! })).toBeUndefined();
  expect(lookup).not.toHaveBeenCalled();
  lookup.mockRestore();
  expect(scripts.readCandidateImage({ projectRoot: root, assetId: provisional.id, sha256: provisional.sha256! }))
    .toMatchObject({ ok: true, assetId: provisional.id, mimeType: 'image/png' });
  expect(await readdir(path.join(root, 'assets'))).toEqual([]);
  expect(editor.getSnapshot()?.project).toEqual(input.project);
  expect(editor.undo()).toBe(false);

  const result = await controller.startScript({ ...input, token: planned.token, allowPartialConfirm: false },
    sync, value => scripts.commit(value), '自动布景', () => true);
  if (!result.ok) throw new Error(result.message);
  const saved = ProjectSchema.parse(result.project);
  expect(saved.shots).toHaveLength(input.project.shots.length + 2);
  expect(result.createdShotIds).toEqual(planned.plan.createdShotIds);
  expect(saved.shots.slice(-2).map(shot => shot.audioClips.length)).toEqual([0, 0]);
  expect(saved.shots.slice(-2).map(shot => shot.dialogues[0]?.endMs)).toEqual([800, 800]);
  expect(saved.shots.slice(-2).map(shot => shot.dialogues[0]?.audioDurationMode)).toEqual(['manual', 'manual']);
  for (const shot of saved.shots.slice(-2)) {
    const dialogue = shot.dialogues[0]!;
    const layer = shot.layers.find(item => item.id === dialogue.speakerLayerId);
    expect(layer?.source).toMatchObject({ kind: 'character', characterId: dialogue.characterId });
    expect(shot.layers).toHaveLength(shot.name === '排练开场' ? 4 : 3);
    expect(evaluateShotAtTime(shot, 400, saved).layers.length).toBeGreaterThanOrEqual(3);
    expect(evaluateExportShotAtTime(saved, shot, 400).layers.length).toBeGreaterThanOrEqual(3);
  }
  expect(saved.assets.every(asset => scanAssetReferences(saved, asset.id).length > 0)).toBe(true);
  expect(new Set(saved.assets.map(asset => asset.sha256)).size).toBe(saved.assets.length);
  expect((await readdir(path.join(root, 'assets'))).length).toBe(saved.assets.length);
  expect((await projects.openReadOnly(root)).project).toEqual(saved);
  expect(autosave.getSavedProjectForRoot(root)).toEqual(saved);
  expect(editor.undo()).toBe(true);
  expect(editor.getSnapshot()?.project).toEqual(input.project);
  expect(editor.undo()).toBe(false);
  expect(editor.redo()).toBe(true);
  expect(editor.getSnapshot()?.project).toEqual(saved);
  if (!keep) {
    const moved = path.join(directory, '更换目录.pandastage');
    await rename(root, moved);
    expect((await projects.openReadOnly(moved)).project).toEqual(saved);
  } else {
    console.info('GENESIS_SCRIPT_PROJECT', root);
  }
}, 10_000);

it('respects revision and legal-subset confirmation and never invents actors from dialogue alone', async () => {
  const { editor, scripts, sync, projects, root, capture } = await harness();
  const script = '镜头：备选\n背景：不存在的布景\n出场：阿甲\n对白：\n旁白：开始。\n场外无素材：不要创造我。\n阿甲：你好。';
  const input = capture();
  const planned = scripts.plan({ ...input, script });
  if (!planned.ok) throw new Error(planned.message);
  expect(planned.plan.candidateProject?.characters.map(actor => actor.name)).toEqual(['阿甲']);
  expect(planned.plan.dialogues.map(line => line.status)).toEqual(['scheduled', 'parse-issue', 'scheduled']);
  expect(planned.plan.hasIssues).toBe(true);
  const command = { ...input, token: planned.token, allowPartialConfirm: false };
  expect(await scripts.commit(command)).toMatchObject({ ok: false });
  expect(await readdir(path.join(root, 'assets'))).toEqual([]);
  editor.editProject(project => ({ ...project, name: '更新后' }), '改名');
  await sync();
  expect(await scripts.commit({ ...command, ...capture(), allowPartialConfirm: true })).toMatchObject({ ok: false });
  expect((await projects.openReadOnly(root)).project.shots).toEqual(input.project.shots);
  expect(await readdir(path.join(root, 'assets'))).toEqual([]);
});

it('recovers the same saved two-shot candidate after a real write acknowledgement and first read are lost', async () => {
  class LostAck extends ProjectFileSystemService {
    writeLost = false;
    failRead = false;

    override async writeProjectFileAtomically(root: string, contents: string, guard?: () => void): Promise<void> {
      await super.writeProjectFileAtomically(root, contents, guard);
      if (this.writeLost) {
        this.writeLost = false;
        this.failRead = true;
        throw new Error('保存后回执丢失');
      }
    }

    override async readProjectFile(root: string): Promise<string> {
      if (this.failRead) {
        this.failRead = false;
        throw new Error('首次读回失败');
      }
      return super.readProjectFile(root);
    }
  }
  const fileSystem = new LostAck();
  const { scripts, autosave, projects, root, capture } = await harness(fileSystem);
  const input = capture();
  const planned = scripts.plan({ ...input, script: TWO_SHOTS, dialogueDurationByOrdinal: { '1': 800, '2': 800 } });
  if (!planned.ok) throw new Error(planned.message);
  const command = { ...input, token: planned.token, allowPartialConfirm: true };
  fileSystem.writeLost = true;
  expect(await scripts.commit(command)).toMatchObject({ ok: false, uncertain: true });
  const settled = await scripts.commit({ ...command, checkOnly: true });
  if (!settled.ok) throw new Error(settled.message);
  expect(settled.createdShotIds).toEqual(planned.plan.createdShotIds);
  expect((await projects.openReadOnly(root)).project).toEqual(settled.project);
  expect(autosave.getSavedProjectForRoot(root)).toEqual(settled.project);
  expect(await scripts.commit({ ...command, checkOnly: true })).toEqual(settled);
  expect(await readdir(path.join(root, 'assets'))).toHaveLength(settled.project.assets.length);
});

it('keeps draft actor identity while changing manual durations and resolves the same formal actor across later scripts', async () => {
  const { scripts, capture, sync, editor, root } = await harness();
  const controller = new GenesisActorCreationController(editor);
  const request = capture();
  const firstPlan = scripts.plan({ ...request, script: TWO_SHOTS });
  if (!firstPlan.ok) throw new Error(firstPlan.message);
  const firstRow = firstPlan.plan.dialogueDraftRows[0]!;
  const edited = scripts.plan({ ...request, script: TWO_SHOTS,
    previousDialogueRows: [...firstPlan.plan.dialogueDraftRows],
    dialogueDurationByDraftRowId: { [firstRow.draftRowId]: 600 } });
  if (!edited.ok) throw new Error(edited.message);
  expect(edited.plan.dialogueDraftRows[0]).toMatchObject({
    draftRowId: firstRow.draftRowId, characterId: firstRow.characterId,
  });
  expect(edited.plan.dialogues[0]?.endMs).toBe(600);
  const seed = await controller.startScript({ ...request, token: edited.token, allowPartialConfirm: true },
    sync, value => scripts.commit(value), '第一段', () => true);
  if (!seed.ok) throw new Error(seed.message);

  const [establishedActor, voiceOnly] = seed.project.characters;
  const laterRequest = capture();
  const later = scripts.plan({ ...laterRequest,
    script: '镜头：正式人物再入场\n背景：排练室\n道具：圆凳\n出场：师父\n对白：\n师父：先听我讲。\n李四：我在门外。',
    scene: { 1: { cast: { 0: { characterId: establishedActor!.id } } } },
  });
  if (!later.ok) throw new Error(later.message);
  expect(later.plan.candidateProject?.assets).toEqual(seed.project.assets);
  expect(later.plan.candidateProject?.characters).toEqual(seed.project.characters);
  const commit = { ...laterRequest, token: later.token, allowPartialConfirm: false };
  const result = await controller.startScript(commit, sync, value => scripts.commit(value), '第二段', () => true);
  if (!result.ok) throw new Error(result.message);
  const shot = result.project.shots.at(-1)!;
  expect(shot.dialogues).toMatchObject([
    { characterId: establishedActor!.id, speakerLayerId: expect.any(String) },
    { characterId: voiceOnly!.id, speakerLayerId: null },
  ]);
  expect(shot.layers.filter(({ source }) => source.kind === 'character')).toHaveLength(1);
  expect(await scripts.commit({ ...commit, checkOnly: true })).toEqual(result);
  expect(await readdir(path.join(root, 'assets'))).toHaveLength(seed.project.assets.length);
  expect(editor.history.getSnapshot().undoCount).toBe(2);
});

it('requires real selected assets at confirmation and rolls back newly staged scenery if an existing source disappears', async () => {
  const { scripts, capture, sync, editor, projects, root } = await harness();
  const controller = new GenesisActorCreationController(editor);
  const initial = capture();
  const seedPlan = scripts.plan({ ...initial, script: '镜头：素材就绪\n背景：排练室' });
  if (!seedPlan.ok) throw new Error(seedPlan.message);
  const seed = await controller.startScript({ ...initial, token: seedPlan.token, allowPartialConfirm: false },
    sync, value => scripts.commit(value), '布景', () => true);
  if (!seed.ok) throw new Error(seed.message);
  const next = capture();
  const intended = scripts.plan({ ...next, script: '镜头：新场景\n背景：排练室\n道具：圆凳' });
  if (!intended.ok) throw new Error(intended.message);
  await rm(path.join(root, seed.project.assets[0]!.relativePath));
  expect(await scripts.commit({ ...next, token: intended.token, allowPartialConfirm: false }))
    .toMatchObject({ ok: false, message: expect.stringContaining('镜头引用的素材') });
  expect(await readdir(path.join(root, 'assets'))).toEqual([]);
  expect((await projects.openReadOnly(root)).project).toEqual(seed.project);
});

it('uses the real CLI script token to commit the same Main candidate through one editor command', async () => {
  const { root, scripts, sync, editor } = await harness(undefined, false, editorProjectStore);
  try {
    const controller = new GenesisActorCreationController(editor);
    const actions = {
      plan: async (request: Parameters<GenesisScriptService['plan']>[0]) => scripts.plan(request),
      commit: (...[request, label, present]: Parameters<import('../../src/renderer/features/shots/GenesisScriptContext').GenesisScriptActions['commit']>) =>
        controller.startScript(request, sync, value => scripts.commit(value), label, present),
      preview: () => false,
    };
    const sessionId = randomUUID();
    const session = { sessionId, projectId: editor.getSnapshot()!.project.id, instanceId: editor.getProjectInstanceId()! };
    const requestBase = { requestId: randomUUID(), sessionId, appVersion: 'test', deadlineMs: Date.now() + 10000 };
    const planned = await executeGenesisScriptCommand({ ...requestBase,
      command: { name: 'script.plan', session, script: TWO_SHOTS, speechPace: 0.7, dialogueDurationByOrdinal: { '1': 800, '2': 800 } },
    }, actions);
    if (!planned.ok) throw new Error(planned.message);
    expect(planned.data).toMatchObject({ changed: false, applicableBlockCount: 2, scheduledDialogueCount: 2 });
    expect(await readdir(path.join(root, 'assets'))).toEqual([]);
    const result = await executeGenesisScriptCommand({ ...requestBase,
      command: { name: 'script.apply', session, script: TWO_SHOTS, planToken: String(planned.data.planToken) },
    }, actions);
    if (!result.ok) throw new Error(result.message);
    expect(result.data).toMatchObject({ changed: true, revision: 1, createdShotIds: planned.data.createdShotIds });
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    const sourceId = editor.getSnapshot()!.project.genesisScriptSources![0]!.id;
    expect(editor.getSnapshot()!.project.genesisScriptSources![0]!.speechPace).toBe(0.7);
    const replayPlan = await executeGenesisScriptCommand({ ...requestBase,
      command: { name: 'script.plan', session, script: TWO_SHOTS, dialogueDurationByOrdinal: { '1': 800, '2': 800 }, update: { sourceId } },
    }, actions);
    if (!replayPlan.ok) throw new Error(replayPlan.message);
    expect(replayPlan.data.update).toMatchObject({ changed: false, hasIssues: false });
    const replay = await executeGenesisScriptCommand({ ...requestBase,
      command: { name: 'script.apply', session, script: TWO_SHOTS, planToken: String(replayPlan.data.planToken), update: { sourceId } },
    }, actions);
    if (!replay.ok) throw new Error(replay.message);
    expect(replay.data).toMatchObject({ changed: false, revision: 1 });
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    const [left, right] = editor.getSnapshot()!.project.shots;
    const modified = TWO_SHOTS.replace('再见。', '下次再见。');
    const update = { sourceId, blocks: { '1': left!.id, '2': right!.id },
      dialogues: { '1': left!.dialogues[0]!.id, '2': right!.dialogues[0]!.id } };
    const preview = await executeGenesisScriptCommand({ ...requestBase,
      command: { name: 'script.plan', session, script: modified, update },
    }, actions);
    if (!preview.ok) throw new Error(preview.message);
    expect(preview.data.update).toMatchObject({ changed: true, rows: expect.arrayContaining([
      expect.objectContaining({ targetId: left!.dialogues[0]!.id, status: 'noop', timing: { startMs: 0, endMs: 800 } }),
      expect.objectContaining({ targetId: right!.dialogues[0]!.id, status: 'update', timing: { startMs: 0, endMs: 800 } }),
    ]) });
    const updated = await executeGenesisScriptCommand({ ...requestBase,
      command: { name: 'script.apply', session, script: modified, planToken: String(preview.data.planToken),
        allowPartialConfirm: true, update },
    }, actions);
    if (!updated.ok) throw new Error(updated.message);
    expect(editor.getSnapshot()!.project.shots[0]).toEqual(left);
    expect(editor.getSnapshot()!.project.shots[1]!.dialogues[0]).toMatchObject({
      id: right!.dialogues[0]!.id, text: '下次再见。', endMs: 800, audioDurationMode: 'manual',
    });
  } finally {
    editor.clear();
  }
});

it('replays a partially changed accepted script sheet from durable mappings after reopen without a new save or history entry', async () => {
  const { root, projects, scripts, editor, sync, capture } = await harness();
  const controller = new GenesisActorCreationController(editor);
  const script = TWO_SHOTS.replace('表演：\n1｜角色动作｜挥手\n', '').replace('\n表演：\n2｜淡入', '');
  const dialogueDurationByOrdinal = { '1': 800, '2': 800 };
  const original = capture();
  const initial = scripts.plan({ ...original, script, dialogueDurationByOrdinal });
  if (!initial.ok) throw new Error(initial.message);
  const saved = await controller.startScript({ ...original, token: initial.token, allowPartialConfirm: false },
    sync, request => scripts.commit(request), '生成两镜', () => true);
  if (!saved.ok) throw new Error(saved.message);
  const sourceId = saved.project.genesisScriptSources![0]!.id;
  const [first, second] = saved.project.shots;
  const modified = script.replace('再见。', '下次见。');
  const update = { sourceId, blocks: { '1': first!.id, '2': second!.id },
    dialogues: { '1': first!.dialogues[0]!.id, '2': second!.dialogues[0]!.id } };
  const context = capture();
  const plan = scripts.plan({ ...context, script: modified, dialogueDurationByOrdinal, update });
  if (!plan.ok) throw new Error(plan.message);
  expect(plan.update).toMatchObject({ changed: true, hasIssues: false, changedShotIds: [second!.id] });
  const adopted = await controller.startScript({ ...context, token: plan.token, updateSourceId: sourceId, allowPartialConfirm: false },
    sync, request => scripts.commit(request), '修改第二镜', () => true);
  if (!adopted.ok) throw new Error(adopted.message);
  expect(adopted.project.shots[0]).toEqual(first);
  expect(adopted.project.shots[1]!.dialogues[0]).toMatchObject({ id: second!.dialogues[0]!.id, text: '下次见。' });

  const reopened = (await projects.openReadOnly(root)).project;
  const assetsBefore = await readdir(path.join(root, 'assets'));
  editor.open(root, reopened);
  const live = editor.getSnapshot()!;
  const freshContext = { projectRoot: root, project: live.project, baseRevision: live.revision, openInstanceId: editor.getProjectInstanceId()! };
  const autosave = new AutosaveService({ recoveryService: new RecoveryService(),
    clock: { setInterval: () => 0 as unknown as ReturnType<typeof setInterval>, clearInterval: () => undefined } });
  const syncReopened = async () => { const current = editor.getSnapshot()!; autosave.track({ projectRoot: root,
    project: current.project, revision: current.revision, dirty: current.dirty, openInstanceId: freshContext.openInstanceId }); };
  await syncReopened();
  const getSnapshot = (projectRoot: string) => autosave.getProjectSnapshot(projectRoot);
  const restarted = new GenesisScriptService({ projects, importer: new AssetImportService({ projectService: projects, getCurrentProjectSnapshot: getSnapshot }),
    getSnapshot, getSavedProject: projectRoot => autosave.getSavedProjectForRoot(projectRoot),
    settleRecoveredSave: (projectRoot, project, baseRevision, instance) => autosave.settleRecoveredFormalSave(projectRoot, project, baseRevision, instance) });
  const replay = restarted.plan({ ...freshContext, script: modified, dialogueDurationByOrdinal, update: { sourceId } });
  if (!replay.ok) throw new Error(replay.message);
  expect(replay.update).toMatchObject({ changed: false, hasIssues: false, changedShotIds: [], createdShotIds: [] });
  expect(replay.update?.rows.map(row => row.targetId)).toEqual([first!.id, first!.dialogues[0]!.id, second!.id, second!.dialogues[0]!.id]);
  const repeated = await new GenesisActorCreationController(editor).startScript({ ...freshContext, token: replay.token,
    updateSourceId: sourceId, allowPartialConfirm: false }, syncReopened, request => restarted.commit(request), '重复确认同稿', () => true);
  expect(repeated).toMatchObject({ ok: true, changed: false, savedRevision: live.revision });
  expect(editor.getSnapshot()).toEqual(live);
  expect(editor.history.getSnapshot().undoCount).toBe(0);
  expect(await readdir(path.join(root, 'assets'))).toEqual(assetsBefore);
  expect((await projects.openReadOnly(root)).project).toEqual(reopened);
});

it('keeps a default actor when a requested face is missing and binds the only surviving duplicate slot', async () => {
  const { scripts, capture, editor, sync, root, projects } = await harness();
  const controller = new GenesisActorCreationController(editor);
  const input = capture();
  const script = '镜头：办公室\n背景：排练室\n出场：张三（生气）\n对白：\n张三：这个月怎么又没发工资？';
  const planned = scripts.plan({ ...input, script, dialogueDurationByOrdinal: { 1: 900 } });
  if (!planned.ok) throw new Error(planned.message);
  expect(planned.plan.blocks[0]!.scene.cast[0]).toMatchObject({
    layerId: expect.any(String), match: { expressionName: '生气', status: 'matched', message: expect.stringContaining('默认外观') },
  });
  expect(planned.plan.candidateProject?.characters).toHaveLength(1);
  expect(planned.plan.candidateProject?.characters[0]?.expressions?.some(e => e.name === '生气')).toBe(false);
  expect(await readdir(path.join(root, 'assets'))).toEqual([]);
  const save = (captureAtPlan: ReturnType<typeof capture>, token: string) => controller.startScript({
    ...captureAtPlan, token, allowPartialConfirm: true,
  }, sync, value => scripts.commit(value), '剧本生成', () => true);
  const first = await save(input, planned.token);
  if (!first.ok) throw new Error(first.message);
  const actor = first.project.characters[0]!;
  const firstShot = first.project.shots.at(-1)!;
  expect(firstShot.dialogues[0]).toMatchObject({ characterId: actor.id, speakerLayerId: expect.any(String),
    endMs: 900, audioDurationMode: 'manual' });
  const recordingId = randomUUID();
  const wav = Buffer.alloc(44 + 8000 * 2, 0);
  wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(16000, 40);
  await writeFile(path.join(root, 'assets/recording.wav'), wav);
  editor.editProject(project => ({ ...project, assets: [...project.assets, {
    id: recordingId, kind: 'audio', name: '台词录音', relativePath: 'assets/recording.wav',
    durationMs: 1000, mimeType: 'audio/wav', sha256: createHash('sha256').update(wav).digest('hex'),
  }] }), '导入录音');
  await sync();
  const second = capture();
  const reused = scripts.plan({ ...second, script: '镜头：两次摆放\n背景：排练室\n出场：张三（惊讶）、张三（生气）\n对白：\n张三：终于到了。\n旁白：结束。' });
  if (!reused.ok) throw new Error(reused.message);
  expect(reused.plan.dialogues[0]).toMatchObject({
    status: 'parse-issue', issueMessage: expect.stringContaining('多个出场实例'),
  });
  const only = scripts.plan({ ...second, script: reused.plan.rawInput,
    scene: { 1: { cast: { 0: 'skip' } } },
    audioByOrdinal: { 1: { audioAssetId: recordingId, sourceStartMs: 0, sourceEndMs: 1000 } },
    dialogueDurationByOrdinal: { 1: 900 } });
  if (!only.ok) throw new Error(only.message);
  const [skipped, kept] = only.plan.blocks[0]!.scene.cast;
  expect(skipped?.layerId).toBeNull();
  expect(kept).toMatchObject({ layerId: expect.any(String), match: { expressionName: '生气',
    selectedRef: { characterId: actor.id }, message: expect.stringContaining('默认外观') } });
  const saved = await save(second, only.token);
  if (!saved.ok) throw new Error(saved.message);
  const reopened = (await projects.openReadOnly(root)).project;
  const lastShot = reopened.shots.at(-1)!;
  expect(lastShot.dialogues).toMatchObject([
    { characterId: actor.id, speakerLayerId: kept!.layerId, endMs: 900, audioDurationMode: 'manual' },
    { speakerType: 'narrator' },
  ]);
  expect(evaluateExportShotAtTime(reopened, lastShot, 42).layers.find(l => l.id === kept!.layerId)?.mouthOverrideAssetId)
    .toBe(actor.mouthOpenAssetId);
  expect(lastShot.audioClips).toHaveLength(1);
  expect(lastShot.audioClips[0]).toMatchObject({ assetId: recordingId, startMs: 0, endMs: 1000, offsetMs: 0 });
  expect(reopened.characters.map(c => c.id)).toEqual([actor.id]);
  expect(editor.history.getSnapshot().undoCount).toBe(3);
});

it('keeps script-authored dialogue anchors through save, editable timing, and independent Shot duplication', async () => {
  const { root, projects, scripts, capture, sync, editor } = await harness();
  const { DialogueService, ShotService, LayerService } = await import('../../src/domain');
  const { editDialogueAnchor, removeDialogueAnchor } = await import('../../src/domain/services/DialogueAnchorService');
  const { TimelineEventBatchService } = await import('../../src/domain/services/TimelineEventBatchService');
  const context = capture();
  const planned = scripts.plan({ ...context, script: TWO_SHOTS.replaceAll('时长：1s', '时长：2s'), dialogueDurationByOrdinal: { '1': 600, '2': 600 } });
  if (!planned.ok) throw new Error(planned.message);
  const controller = new GenesisActorCreationController(editor);
  const result = await controller.startScript({ ...context, token: planned.token, allowPartialConfirm: false },
    sync, value => scripts.commit(value), '生成剧本', () => true);
  if (!result.ok) throw new Error(result.message);
  const reopened = (await projects.openReadOnly(root)).project;
  const shot = reopened.shots.find(row => row.id === result.firstShotId)!;
  const line = shot.dialogues[0]!;
  const link = shot.dialogueAnchors![0]!;
  if (link.target.kind !== 'event') throw new Error('Expected event anchor');
  const eventId = link.target.eventId;
  const event = shot.timelineEvents.find(row => row.id === eventId)!;
  expect(link).toMatchObject({ dialogueId: line.id, edge: 'start', offsetMs: event.startMs - line.startMs });
  const times = new DialogueService();
  const eventAt = (project: typeof reopened) => project.shots.find(row => row.id === shot.id)!.timelineEvents.find(row => row.id === eventId)!;
  const moving = (project: typeof reopened) => times.move(project, { shotId: shot.id, dialogueId: line.id, deltaMs: 83 });
  editor.open(root, reopened);
  editor.editProject(moving, '移动关联对白');
  const moved = editor.getSnapshot()!.project;
  expect(eventAt(moved).startMs).toBe(event.startMs + 83);
  expect(eventAt(moved).endMs - eventAt(moved).startMs).toBe(event.endMs - event.startMs);
  const outputShot = moved.shots.find(row => row.id === shot.id)!;
  const actorAt = (p: typeof reopened, timeMs: number) =>
    evaluateExportShotAtTime(p, p.shots.find(row => row.id === shot.id)!, timeMs).layers.find(row => row.id === event.layerId)!;
  expect(actorAt(moved, event.startMs)).not.toEqual(actorAt(reopened, event.startMs));
  expect(actorAt(moved, eventAt(moved).startMs).id).toBe(event.layerId);
  expect(outputShot.dialogues[0]?.startMs).toBe(line.startMs + 83);
  expect(editor.undo()).toBe(true);
  expect(editor.getSnapshot()!.project).toEqual(reopened);
  expect(editor.redo()).toBe(true);
  expect(editor.getSnapshot()!.project).toEqual(moved);

  const anchoredEnd = editDialogueAnchor(moved, { shotId: shot.id, dialogueId: line.id, anchorId: link.id, edge: 'end' });
  const manual = new TimelineEventBatchService().apply(anchoredEnd, {
    shotId: shot.id, eventIds: [eventId], edit: { action: 'shift', deltaMs: 42 },
  });
  const manualShot = manual.shots.find(row => row.id === shot.id)!;
  expect(manualShot.dialogueAnchors![0]).toMatchObject({ edge: 'end', offsetMs: eventAt(manual).startMs - manualShot.dialogues[0]!.endMs });
  const end = manualShot.dialogues[0]!.endMs;
  const resized = times.resize(manual, { shotId: shot.id, dialogueId: line.id, edge: 'end', timeMs: end + 42 });
  expect(eventAt(resized).startMs).toBe(eventAt(manual).startMs + 42);
  const locked = new LayerService().setLocked(resized, shot.id, event.layerId, true);
  expect(() => times.resize(locked, { shotId: shot.id, dialogueId: line.id, edge: 'end', timeMs: end + 84 })).toThrow('关联表演');
  const duplicate = new ShotService().duplicate(resized, shot.id);
  const copy = duplicate.shots[duplicate.shots.findIndex(row => row.id === shot.id) + 1]!;
  expect(copy.dialogueAnchors![0]).toMatchObject({ dialogueId: copy.dialogues[0]!.id, edge: 'end',
    target: { kind: 'event', eventId: copy.timelineEvents.find(row => row.type === event.type)!.id } });
  expect(copy.dialogueAnchors![0]!.id).not.toBe(link.id);
  const removed = times.remove(resized, shot.id, line.id);
  expect(removed.shots.find(row => row.id === shot.id)?.dialogueAnchors).toBeUndefined();
  expect(eventAt(removed)).toEqual(eventAt(resized));
  const free = removeDialogueAnchor(resized, shot.id, link.id);
  expect(eventAt(times.resize(free, { shotId: shot.id, dialogueId: line.id, edge: 'end', timeMs: end + 84 }))).toEqual(eventAt(resized));
});

it('previews and saves a bounded script update without rebuilding or taking over hand-edited work', async () => {
  const { root, projects, scripts, capture, sync, editor } = await harness();
  const { DialogueService, createPresetEvents, applyPresetEvents } = await import('../../src/domain');
  const script = TWO_SHOTS.replaceAll('时长：1s', '时长：3s').replace('挥手', '挥手｜锚点=结尾');
  const controller = new GenesisActorCreationController(editor);
  const initial = capture();
  const generate = scripts.plan({ ...initial, script, dialogueDurationByOrdinal: { '1': 600, '2': 600 } });
  if (!generate.ok) throw new Error(generate.message);
  const created = await controller.startScript({ ...initial, token: generate.token, allowPartialConfirm: false },
    sync, request => scripts.commit(request), '生成', () => true);
  if (!created.ok) throw new Error(created.message);
  const source = created.project.genesisScriptSources![0]!;
  const [first, second] = created.project.shots;
  const firstLine = first!.dialogues[0]!;
  const secondLine = second!.dialogues[0]!;
  const action = first!.timelineEvents.find(row => row.type === 'character-action')!;
  const preset = createPresetEvents(created.project, first!.id, action.layerId, 'shake', { startMs: 2000, durationMs: 250, amplitudeX: 5 });
  editor.editProject(project => applyPresetEvents(new DialogueService().update(project, {
    shotId: second!.id, dialogueId: secondLine.id, text: '我手工改的结尾。',
  }), first!.id, preset), '手工修改');
  const handmade = editor.getSnapshot()!.project;
  await projects.save(root, handmade);
  const reopened = (await projects.openReadOnly(root)).project;
  // Use the same Editor session/instance from the trusted harness.
  expect(reopened).toEqual(handmade);
  await sync();
  const request = capture();
  const modified = script.replace('背景：排练室', '背景：草地').replace('来练习。', '先走位。\n张三：然后打招呼。').replace('再见。', '脚本里的新结尾。').replace('2｜淡入', '3｜淡入');
  const update = {
    sourceId: source.id, blocks: { '1': first!.id, '2': second!.id },
    dialogues: { '1': firstLine.id, '2': null, '3': secondLine.id },
  };
  const fileList = await readdir(path.join(root, 'assets'));
  const plan = scripts.plan({ ...request, script: modified, update, dialogueDurationByOrdinal: { '1': 800, '2': 600, '3': 600 } });
  if (!plan.ok || !plan.update) throw new Error(!plan.ok ? plan.message : 'Missing diff');
  expect(plan.update.rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ status: 'update', targetId: firstLine.id }),
    expect.objectContaining({ status: 'add', kind: 'dialogue' }),
    expect.objectContaining({ status: 'conflict', targetId: secondLine.id }),
  ]));
  expect(await readdir(path.join(root, 'assets'))).toEqual(fileList);
  expect(editor.getSnapshot()!.project).toBe(request.project);
  const result = await controller.startScript({ ...request, token: plan.token, updateSourceId: source.id, allowPartialConfirm: true },
    sync, commit => scripts.commit(commit), '更新剧本', () => true);
  if (!result.ok) throw new Error(result.message);
  const [updated, protectedShot] = result.project.shots;
  expect(updated?.id).toBe(first!.id);
  const background = updated?.layers.find(layer => layer.id === first!.backgroundLayerId);
  if (background?.source.kind !== 'asset') throw new Error('Expected stable generated background layer');
  const meadowAssetId = background.source.assetId;
  const meadow = result.project.assets.find(asset => asset.id === meadowAssetId)!;
  expect(meadow.name).toContain('草地');
  expect(await readdir(path.join(root, 'assets'))).toEqual(expect.arrayContaining([...fileList, path.basename(meadow.relativePath)]));
  expect(updated?.dialogues.map(row => row.text)).toEqual(['先走位。', '然后打招呼。']);
  expect(updated?.dialogues[0]?.id).toBe(firstLine.id);
  expect(updated?.timelineEvents.find(row => row.id === action.id)?.startMs).toBe(action.startMs + 200);
  const atNewStart = (project: typeof result.project) =>
    evaluateExportShotAtTime(project, project.shots[0]!, action.startMs + 100).layers.find(layer => layer.id === action.layerId);
  expect(atNewStart(handmade)?.layeredCharacterAction).toBeDefined();
  expect(atNewStart(result.project)?.layeredCharacterAction).toBeUndefined();
  expect(updated?.timelineEvents.find(row => row.id === preset[0]!.id)).toEqual(preset[0]);
  expect(protectedShot).toEqual(handmade.shots[1]);
  expect((await projects.openReadOnly(root)).project).toEqual(result.project);
  expect(editor.undo()).toBe(true);
  expect(editor.getSnapshot()!.project).toEqual(handmade);
  expect(editor.redo()).toBe(true);
  expect(editor.getSnapshot()!.project).toEqual(result.project);
  const again = scripts.plan({ ...capture(), script: modified, update, dialogueDurationByOrdinal: { '1': 800, '2': 600, '3': 600 } });
  if (!again.ok || !again.update) throw new Error(!again.ok ? again.message : 'Missing replay diff');
  expect(again.update.rows.some(row => row.status === 'add')).toBe(false);
  expect(again.update.changed).toBe(false);
});

it('persists a mixed quick batch with independent template copies and a real pending dialogue', async () => {
  const { root, editor, projects, scripts, sync, capture } = await harness();
  const controller = new GenesisActorCreationController(editor);
  const service = new ShotService();
  const existing = editor.getSnapshot()!.project.shots[0];
  const withShot = existing ? editor.getSnapshot()!.project :
    service.create(editor.getSnapshot()!.project, { name: '正式参考', durationMs: 2000 });
  const source = withShot.shots[0]!;
  editor.updateProject(service.saveShotTemplate(withShot, source.id, { name: '正式结构' }), '存为模板');
  await sync();
  const before = capture();
  const template = before.project.shotTemplates!.at(-1)!;
  const request = GenesisScriptPlanRequestSchema.parse({ ...before, pendingUnvoiced: true, scene: {
    1: { templateId: template.id }, 3: { templateId: template.id }, 4: { included: false },
  }, script: [
    '镜头：甲\n模板：正式结构',
    '镜头：排练\n背景：排练室\n出场：李四[整图]\n对白：李四：还没配音。\n表演：镜头时间=200ms｜淡入｜目标=角色1',
    '镜头：乙\n模板：正式结构',
    '镜头：留在草稿',
  ].join('\n---\n') });
  const plan = scripts.plan(request);
  if (!plan.ok) throw new Error(plan.message);
  expect(plan.plan.applicableBlockCount).toBe(3);
  expect(await readdir(path.join(root, 'assets'))).toEqual([]);
  expect(editor.getSnapshot()?.revision).toBe(before.baseRevision);
  const history = editor.history.getSnapshot().undoCount;
  const committed = await controller.startScript({ ...before, token: plan.token, allowPartialConfirm: true },
    sync, args => scripts.commit(args), '快速创作混合批次', () => true);
  if (!committed.ok) throw new Error(committed.message);
  const reopened = (await projects.openReadOnly(root)).project;
  const [first, second, third] = reopened.shots.slice(-3);
  expect([first?.name, second?.name, third?.name]).toEqual(['甲', '排练', '乙']);
  expect(first?.id).not.toBe(third?.id);
  expect(second?.dialogues[0]).toMatchObject({ text: '还没配音。', startMs: 0, endMs: 0 });
  expect(second?.dialogues[0]?.speakerLayerId).toBe(second?.timelineEvents[0]?.layerId);
  expect(second?.audioClips).toHaveLength(0);
  expect((await readdir(path.join(root, 'assets'))).length).toBeGreaterThan(0);
  expect(editor.history.getSnapshot().undoCount).toBe(history + 1);
  expect(editor.undo()).toBe(true);
  expect(editor.getSnapshot()?.project.shots).toHaveLength(before.project.shots.length);
});

it('provisions new template cast and props using the combined planned slots rather than inherited overrides', async () => {
  const { root, editor, projects, scripts, sync, capture } = await harness();
  const controller = new GenesisActorCreationController(editor);
  const create = async (input: Parameters<typeof scripts.plan>[0]) => {
    const plan = scripts.plan(input);
    if (!plan.ok) throw new Error(plan.message);
    const placed = await controller.startScript({ ...capture(), token: plan.token, allowPartialConfirm: false },
      sync, request => scripts.commit(request), '验证模板对象', () => true);
    if (!placed.ok) throw new Error(placed.message);
    return placed;
  };
  const initial = await create({ ...capture(), script: '镜头：原咖啡店\n出场：老板[整图]\n道具：圆凳' });
  editor.updateProject(new ShotService().saveShotTemplate(initial.project, initial.firstShotId, { name: '店面布局' }), '保存模板');
  await sync();
  const before = capture();
  const template = before.project.shotTemplates![0]!;
  const history = editor.history.getSnapshot().undoCount;
  const placed = await create({ ...before, pendingUnvoiced: true,
    script: '镜头：新店面\n模板：店面布局\n出场：主角[整图]、不建此角色[整图]\n道具：方箱\n对白：主角：开始营业。\n表演：镜头时间=100ms｜移动｜目标=道具2｜x=202.5｜y=300',
    scene: { 1: { templateId: template.id, cast: { 0: 'skip', 2: 'skip' }, props: { 0: 'skip' }, propPositions: { 1: { x: 123, y: 420 } } } },
  });
  const reopened = (await projects.openReadOnly(root)).project;
  const shot = reopened.shots.find(row => row.id === placed.firstShotId)!;
  const actor = reopened.characters.find(row => row.name === '主角');
  expect(shot.dialogues).toEqual([expect.objectContaining({ characterId: actor?.id, startMs: 0, endMs: 0 })]);
  expect(reopened.characters.some(row => row.name === '不建此角色')).toBe(false);
  const moved = shot.layers.find(row => row.id === shot.timelineEvents[0]?.layerId);
  expect(moved?.source).toEqual({ kind: 'asset', assetId: reopened.assets.find(row => row.name === '方箱')?.id });
  expect(moved).toMatchObject({ x: 123, y: 420 });
  expect(reopened.shotTemplates).toEqual(before.project.shotTemplates);
  expect(editor.history.getSnapshot().undoCount).toBe(history + 1);
  expect(editor.undo()).toBe(true);
  expect(editor.getSnapshot()!.project.shots).toEqual(before.project.shots);
});

it('keeps invalid quick rows addressable through IPC without staging them or changing valid dialogue ordinals', async () => {
  const { root, editor, projects, scripts, sync, capture } = await harness();
  const request = GenesisScriptPlanRequestSchema.parse({ ...capture(),
    retainInvalidHeaderDrafts: true, pendingUnvoiced: true, dialogueDurationByOrdinal: { '2': 450 },
    script: '\n时长：\n出场：暂不落地[整图]\n道具：圆凳\n对白：暂不落地：不要生成。\n---\n镜头：有效镜头\n对白：旁白：留下这句。',
  });
  expect(request.script.startsWith('\n')).toBe(true);
  const plan = scripts.plan(request);
  if (!plan.ok) throw new Error(plan.message);
  expect(plan.plan.parsed.sceneParseIssues.map(issue => issue.field)).toEqual(['镜头', '时长']);
  expect(plan.plan.parsed.dialogues.map(line => [line.ordinal, line.sourceLineNumber])).toEqual([[1, 5], [2, 8]]);
  expect(plan.plan.blocks.map(block => block.scene.applicable)).toEqual([false, true]);
  expect(plan.plan.candidateProject?.characters).toEqual([]);
  expect(plan.plan.candidateProject?.assets).toEqual([]);
  const controller = new GenesisActorCreationController(editor);
  const result = await controller.startScript({ ...capture(), token: plan.token, allowPartialConfirm: true },
    sync, args => scripts.commit(args), '仅生成合法镜头', () => true);
  if (!result.ok) throw new Error(result.message);
  const saved = (await projects.openReadOnly(root)).project;
  expect(result.createdShotIds).toHaveLength(1);
  expect(saved.shots.at(-1)).toMatchObject({ name: '有效镜头', dialogues: [expect.objectContaining({
    text: '留下这句。', startMs: 0, endMs: 450,
  })] });
  expect(saved.characters).toEqual([]);
  expect(await readdir(path.join(root, 'assets'))).toEqual([]);
});

it('turns a structured script into saved editable shots through the existing Genesis transaction', async () => {
  const { root, scripts, sync, editor } = await harness(undefined, false, editorProjectStore);
  try {
    const controller = new GenesisActorCreationController(editor);
    const actions = {
      plan: async (request: Parameters<GenesisScriptService['plan']>[0]) => scripts.plan(request),
      commit: (...[request, label, present]: Parameters<import('../../src/renderer/features/shots/GenesisScriptContext').GenesisScriptActions['commit']>) =>
        controller.startScript(request, sync, value => scripts.commit(value), label, present),
      preview: () => false,
    };
    const before = editor.getSnapshot()!;
    const sessionId = randomUUID();
    const session = { sessionId, projectId: before.project.id, instanceId: editor.getProjectInstanceId()! };
    const script = { version: 1, shots: [{
      name: '车站', durationMs: 2300, cast: [{ name: '旅人', appearance: 'image' }], props: [{ key: 'bench', name: '圆凳' }],
      dialogue: [{ key: 'greeting', speaker: '旅人', text: '到站了。' }],
      beats: [{ dialogue: 'greeting', action: '淡入', target: { kind: 'prop', ref: 'bench' },
        anchor: 'end', offsetMs: 100, durationMs: 400 }],
    }] };
    const run = (command: object) => executeGenesisScriptCommand(DesktopAutomationRendererRequestSchema.parse({
      requestId: randomUUID(), appVersion: 'test', deadlineMs: Date.now() + 10000,
      sessionId, command: { session, script, ...command },
    }), actions);
    expect(await run({ name: 'script.apply', expectedRevision: before.revision + 1 }))
      .toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    const preview = await run({ name: 'script.plan', includeBindings: true, expectedRevision: before.revision, dialogueDurationByOrdinal: { '1': 800 } });
    if (!preview.ok) throw new Error(preview.message);
    expect(preview.data).toMatchObject({ applicableBlockCount: 1, scheduledDialogueCount: 1, readyPerformanceCount: 1, changed: false });
    expect(editor.getSnapshot()).toBe(before);
    expect(await readdir(path.join(root, 'assets'))).toEqual([]);
    const applied = await run({ name: 'script.apply', expectedRevision: before.revision, planToken: preview.data.planToken });
    expect(applied).toMatchObject({ ok: true, data: { createdShotIds: preview.data.createdShotIds, changed: true } });
    const current = editor.getSnapshot()!.project;
    const produced = current.shots.find(shot => shot.name === '车站');
    expect(produced).toMatchObject({
      durationMs: 2300, dialogues: [{ text: '到站了。' }],
    });
    const prop = produced!.layers.find(layer => layer.source.kind === 'asset' && layer.id !== produced!.backgroundLayerId);
    expect(prop).toBeDefined();
    expect(preview.data.performances).toMatchObject([{ layerId: prop!.id, status: 'ready', startMs: 900, endMs: 1300 }]);
    expect(preview.data.blocks).toMatchObject([{ bindings: { scope: 'plan', props: [{ index: 0, name: '圆凳',
      status: 'matched', layerId: prop!.id, provisional: true, selected: { kind: 'image', assetId: expect.any(String) },
    }] } }]);
    expect(JSON.parse(await readFile(path.join(root, 'project.json'), 'utf8')).shots)
      .toEqual(current.shots);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    const sourceId = current.genesisScriptSources![0]!.id;
    const line = produced!.dialogues[0]!;
    const originalShot = script.shots[0]!;
    const revision = editor.getSnapshot()!.revision;
    const newScript = { ...script, shots: [{ ...originalShot, name: '未确认的镜头名',
      dialogue: [{ ...originalShot.dialogue[0]!, text: '咱们到站了。' }] }] };
    const update = { sourceId, blocks: { '1': produced!.id }, dialogues: { '1': line.id } };
    const editPreview = await run({ name: 'script.plan', script: newScript, update, expectedRevision: revision });
    if (!editPreview.ok) throw new Error(editPreview.message);
    const changes = editPreview.data.update as { rows: { kind: string; status: string; key: string; targetId: string }[] };
    const dialogueRow = changes.rows.find(row => row.kind === 'dialogue' && row.targetId === line.id);
    expect(dialogueRow).toMatchObject({ status: 'update' });
    const selected = { ...update, selected: [dialogueRow!.key] };
    const narrow = await run({ name: 'script.plan', script: newScript, update: selected, expectedRevision: revision });
    if (!narrow.ok) throw new Error(narrow.message);
    expect(editor.getSnapshot()!.project).toBe(current);
    const edited = await run({ name: 'script.apply', script: newScript, update: selected, expectedRevision: revision,
      planToken: narrow.data.planToken, allowPartialConfirm: true });
    expect(edited).toMatchObject({ ok: true, data: { changed: true, changedShotIds: [produced!.id] } });
    expect(editor.getSnapshot()!.project.shots).toEqual(current.shots.map(shot => shot.id === produced!.id
      ? { ...shot, dialogues: [{ ...line, text: '咱们到站了。' }] } : shot));
    expect(editor.history.getSnapshot().undoCount).toBe(2);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots).toEqual(current.shots);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots).toEqual(before.project.shots);
  } finally { editor.clear(); }
});

async function detachedGenesisProductionHarness() {
  const { directory, root, editor, scripts, sync } = await harness(undefined, false, editorProjectStore);
  const controller = new GenesisActorCreationController(editor);
  const actions = {
    plan: async (request: Parameters<GenesisScriptService['plan']>[0]) => scripts.plan(request),
    reconcile: (token: string) => controller.query(token),
    commit: (...[request, label, present, settled]: Parameters<import('../../src/renderer/features/shots/GenesisScriptContext').GenesisScriptActions['commit']>) =>
      controller.startScript(request, sync, value => scripts.commit(value), label, present, undefined, settled),
    preview: () => false,
  };
  const ipc = Object.assign(new EventEmitter(), { handle() {}, removeHandler() {} });
  const senderFrame = { routingId: 9 };
  const requests: unknown[] = [];
  const sender = { id: 11, mainFrame: senderFrame, isLoadingMainFrame: () => false,
    send: (channel: string, raw: unknown) => {
      expect(channel).toBe(IPC_CHANNELS.DESKTOP_AUTOMATION_REQUEST);
      const request = DesktopAutomationRendererRequestSchema.parse(raw);
      if (request.command.name === 'production.reconcile') {
        void reconcileGenesisProduction(request, actions).then(result => {
          ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
        });
      } else requests.push(raw);
    } };
  const cli = path.resolve('scripts/panda-live.cjs');
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, userData: directory, cliFile: cli,
    appVersion: 'test', getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
  const run = await desktopAutomationSocket(path.join(directory, (await readdir(directory)).find(name => name.startsWith('desktop-automation-'))!));
  const bootstrap = await run('session.info');
  const snap = editor.getSnapshot()!;
  const session = { sessionId: bootstrap.data.sessionId, projectId: snap.project.id, instanceId: editor.getProjectInstanceId()! };
  return { directory, root, editor, actions, ipc, sender, senderFrame, requests, cli, close, run, snap, session };
}

it('retains a detached production receipt across CLI processes without running the script twice', async () => {
  const { root, editor, actions, ipc, sender, senderFrame, requests, close, run, snap, session } =
    await detachedGenesisProductionHarness();
  try {
    const receipt = { session, operationId: randomUUID() };
    const payload = { ...receipt, expectedRevision: snap.revision,
      script: { version: 1, shots: [{ name: '异步制作', durationMs: 900 }] } };
    expect(await run('production.submit', payload)).toMatchObject({ ok: true, data: { status: 'running', operationId: receipt.operationId } });
    expect(await run('production.status', receipt)).toMatchObject({ ok: true, data: { status: 'running' } });
    expect(await run('production.submit', payload)).toMatchObject({ ok: true, data: { status: 'running' } });
    await expect(run('production.submit', { ...payload, script: '镜头：不同请求' })).rejects.toMatchObject({
      stdout: expect.stringContaining('INVALID_REQUEST'),
    });
    expect(requests).toHaveLength(1);
    const request = DesktopAutomationRendererRequestSchema.parse(requests[0]);
    expect(request).toMatchObject({ productionOperationId: receipt.operationId,
      command: { name: 'script.apply', expectedRevision: snap.revision } });
    expect(editor.getSnapshot()).toBe(snap);
    const result = await executeGenesisScriptCommand(request, actions);
    ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
    expect(await run('production.status', receipt)).toMatchObject({
      ok: true, data: { status: 'completed', result: { ok: true, data: { revision: snap.revision + 1 } } },
    });
    expect(await run('production.submit', payload)).toMatchObject({ ok: true, data: { status: 'completed' } });
    expect(requests).toHaveLength(1);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(JSON.parse(await readFile(path.join(root, 'project.json'), 'utf8')).shots)
      .toMatchObject([{ name: '异步制作', durationMs: 900 }]);
    await expect(run('production.status', { ...receipt, session: { ...session, instanceId: session.instanceId + 1 } }))
      .rejects.toMatchObject({ stdout: expect.stringContaining('NOT_FOUND') });
    const graphBase = editor.getSnapshot()!.revision;
    const graph = { session, operationId: randomUUID() };
    const graphDraft = { ...graph, expectedRevision: graphBase, script: { units: [
      { id: 'blocked', dependsOn: ['bad'], script: '镜头：不能创建' },
      { id: 'good', script: '镜头：独立有效' },
      { id: 'bad', dependsOn: ['good'], script: '镜头：错误\n模板：不存在' },
      { id: 'independent', script: '镜头：仍然继续' },
    ] } };
    await expect(run('production.submit', { ...graphDraft, script: { units: [
      { id: 'first', dependsOn: ['second'], script: '镜头：循环' },
      { id: 'second', dependsOn: ['first'], script: '镜头：循环' },
    ] } })).rejects.toMatchObject({ stdout: expect.stringContaining('INVALID_REQUEST') });
    expect(requests).toHaveLength(1);
    await run('production.submit', graphDraft);
    const dispatch = async (index: number, script: string, rev: number) => {
      const pending = DesktopAutomationRendererRequestSchema.parse(requests[index]);
      expect(pending.command).toMatchObject({ name: 'script.apply', script, expectedRevision: rev });
      const response = await executeGenesisScriptCommand(pending, actions);
      ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: pending.requestId, result: response });
    };
    await dispatch(1, '镜头：独立有效', graphBase);
    await dispatch(2, '镜头：错误\n模板：不存在', graphBase + 1);
    await dispatch(3, '镜头：仍然继续', graphBase + 1);
    expect(await run('production.status', graph)).toMatchObject({ ok: true, data: {
      status: 'partial', steps: [
        { id: 'good', status: 'succeeded', revision: graphBase + 1, shotIds: [expect.any(String)] },
        { id: 'bad', status: 'failed' }, { id: 'blocked', status: 'blocked', dependency: 'bad' },
        { id: 'independent', status: 'succeeded', revision: graphBase + 2 },
      ],
    } });
    expect(editor.getSnapshot()!.project.shots.map(shot => shot.name)).toEqual(['异步制作', '独立有效', '仍然继续']);
    const landedShot = editor.getSnapshot()!.project.shots.find(shot => shot.name === '独立有效')!;
    const detail = { ...graph, unit: { id: 'good', limit: 1 } };
    const detailReceipt = await run('production.status', detail);
    expect(detailReceipt).toMatchObject({ ok: true, data: { step: { status: 'succeeded', detailCount: 1 },
      total: 1, nextOffset: null, items: [{ kind: 'shot', applicable: true, createdShotId: landedShot.id }],
    } });
    expect(await run('production.status', detail)).toEqual(detailReceipt);
    expect(await run('production.status', { ...graph, unit: { id: 'blocked' } })).toMatchObject({
      ok: true, data: { step: { status: 'blocked', dependency: 'bad' }, items: [] },
    });

    const firstEpoch = (await run('production.archive', { session })).data.generation;
    expect(await run('production.archive', { session })).toMatchObject({ ok: true, data: { generation: firstEpoch, archivedCount: 0 } });
    const stopped = { session, generation: firstEpoch, operationId: randomUUID() };
    const stoppedRequest = { ...stopped, expectedRevision: graphBase + 2, script: { units: [
      { id: 'active', script: '镜头：已开始' }, { id: 'queued', script: '镜头：未开始' },
    ] } };
    await run('production.submit', stoppedRequest);
    await expect(run('production.archive', { session, expectedGeneration: firstEpoch }))
      .rejects.toMatchObject({ stdout: expect.stringContaining('UNAVAILABLE') });
    expect(await run('production.cancel', stopped)).toMatchObject({ ok: true, data: { status: 'cancelling' } });
    await dispatch(4, '镜头：已开始', graphBase + 2);
    expect(await run('production.status', stopped)).toMatchObject({ ok: true, data: {
      status: 'cancelled', steps: [{ id: 'active', status: 'succeeded' }, { id: 'queued', status: 'cancelled' }],
    } });

    const archive = await run('production.archive', { session, expectedGeneration: firstEpoch });
    expect(archive).toMatchObject({ ok: true, data: { generation: expect.any(String), archivedCount: 1 } });
    expect(archive.data.generation).not.toBe(firstEpoch);
    await expect(run('production.submit', stoppedRequest))
      .rejects.toMatchObject({ stdout: expect.stringContaining('INVALID_REQUEST') });
    expect(await run('production.status', graph)).toMatchObject({ ok: true, data: { status: 'partial' } });

  } finally { close(); editor.clear(); }
});

it('settles unknown staged production without replay and rejects archiving unconfirmed results', async () => {
  const { directory, editor, actions, ipc, sender, senderFrame, requests, cli, close, run, session } =
    await detachedGenesisProductionHarness();
  try {
    const generation = (await run('production.archive', { session })).data.generation;
    const settledCount = requests.length;
    const interrupted = { session, generation: generation, operationId: randomUUID() };
    const largeScript = '镜头：长稿\n时长：3000ms\n对白：\n' +
      Array.from({ length: 7 }, (_, index) => `旁白：${index}${'长'.repeat(3500)}`).join('\n');
    const next = { ...interrupted, expectedRevision: editor.getSnapshot()!.revision, script: largeScript };
    expect(Buffer.byteLength(JSON.stringify(next))).toBeGreaterThan(64 * 1024);
    const scriptBytes = Buffer.from(JSON.stringify(largeScript));
    const digest = createHash('sha256').update(scriptBytes).digest('hex');
    await expect(run('production.submit', { ...next, script: { staged: digest } })).rejects.toMatchObject({
      stdout: expect.stringContaining('INVALID_REQUEST'),
    });
    const upload = { ...interrupted, digest, count: Math.ceil(scriptBytes.length / (24 * 1024)), index: 0, chunk: scriptBytes.subarray(0, 24 * 1024).toString('base64') };
    // A base64 chunk can fit the socket protocol but exceed Windows argv.
    const chunkFile = path.join(directory, 'chunk-params.json');
    await writeFile(chunkFile, JSON.stringify(upload));
    const stageChunk = async () => JSON.parse((await promisify(execFile)(process.execPath,
      [cli, '--session-dir', directory, 'production.stage', '--params-file', chunkFile])).stdout);
    expect(await stageChunk()).toMatchObject({ ok: true, data: { status: 'uploading', received: 1 } });
    expect(await stageChunk()).toMatchObject({ ok: true, data: { status: 'uploading', received: 1 } });
    expect(requests).toHaveLength(settledCount);
    const file = path.join(directory, 'large-params.json');
    await writeFile(file, JSON.stringify(next));
    const submitFile = async () => JSON.parse((await promisify(execFile)(process.execPath,
      [cli, '--session-dir', directory, 'production.submit', '--params-file', file])).stdout);
    expect(await submitFile()).toMatchObject({ ok: true, data: { status: 'running' } });
    const second = DesktopAutomationRendererRequestSchema.parse(requests[settledCount]);
    expect(second.command).toMatchObject({ name: 'script.apply', script: largeScript });
    ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: second.requestId,
      result: { ok: false, code: 'TIMEOUT', outcomeUnknown: true, message: 'Saved acknowledgement lost.' } });
    expect(await run('production.status', interrupted)).toMatchObject({ ok: true, data: { status: 'unknown' } });
    await expect(run('production.archive', { session, expectedGeneration: generation }))
      .rejects.toMatchObject({ stdout: expect.stringContaining('UNAVAILABLE') });
    expect(await submitFile()).toMatchObject({ ok: true, data: { status: 'unknown' } });
    await expect(run('production.submit', { ...next, script: '镜头：再次尝试', operationId: randomUUID() })).rejects.toMatchObject({
      stdout: expect.stringContaining('UNAVAILABLE'),
    });
    expect(requests).toHaveLength(settledCount + 1);
    expect(await run('production.reconcile', interrupted)).toMatchObject({ ok: true, data: { status: 'unknown' } });
    expect(editor.getSnapshot()!.revision).toBe(next.expectedRevision);
    // The original dispatch later reaches formal save, but its IPC response is
    // deliberately not sent back to the socket broker.
    const landed = await executeGenesisScriptCommand(second, actions);
    expect(landed).toMatchObject({ ok: true, data: { revision: next.expectedRevision + 1 } });
    expect(await run('production.reconcile', interrupted)).toMatchObject({
      ok: true, data: { status: 'completed', result: { ok: true, data: { revision: next.expectedRevision + 1 } } },
    });
    expect(await submitFile()).toMatchObject({ ok: true, data: { status: 'completed' } });
    expect(editor.getSnapshot()!.project.shots.filter(shot => shot.name === '长稿')).toHaveLength(1);
    expect(requests).toHaveLength(settledCount + 1);
    // A settled failure is not a save; it unlocks only after the same
    // dispatch's actual formal result is available to recovery.
    const failed = { session, generation: generation, operationId: randomUUID() };
    await run('production.submit', { ...failed, expectedRevision: next.expectedRevision + 1, script: '镜头：不会创建\n模板：没有此模板' });
    const failRequest = DesktopAutomationRendererRequestSchema.parse(requests.at(-1));
    ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: failRequest.requestId,
      result: { ok: false, code: 'TIMEOUT', outcomeUnknown: true, message: 'No response before timeout.' } });
    expect(await executeGenesisScriptCommand(failRequest, actions)).toMatchObject({ ok: false });
    expect(await run('production.reconcile', failed)).toMatchObject({ ok: true, data: { status: 'failed' } });
    expect(editor.getSnapshot()!.revision).toBe(next.expectedRevision + 1);
  } finally { close(); editor.clear(); }
});

it('recovers declared Shot, actor and prop aliases from the original saved production unit', async () => {
  const { root, editor, actions, ipc, sender, senderFrame, requests, close, run, session } =
    await detachedGenesisProductionHarness();
  try {
    const lead = { kind: 'cast', blockIndex: 1, index: 0 }, prop = { kind: 'prop', blockIndex: 1, index: 0 };
    const receipt = { session, operationId: randomUUID() };
    const expectedRevision = editor.getSnapshot()!.revision;
    await run('production.submit', { ...receipt, expectedRevision, script: { units: [
      { id: 'create', script: '镜头：原正式镜头\n出场：李四[整图]\n道具：圆凳',
        shotAliases: { hero: 1 }, slotAliases: { actor: lead, chair: prop } },
      { id: 'deferred', dependsOn: ['create'], script: '镜头：不可以自动再跑' },
    ] } });
    const original = DesktopAutomationRendererRequestSchema.parse(requests[0]);
    ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: original.requestId,
      result: { ok: false, code: 'TIMEOUT', outcomeUnknown: true, message: 'Lost acknowledgement.' } });
    expect(await run('production.reconcile', receipt)).toMatchObject({ ok: true, data: { status: 'unknown' } });
    expect((await executeGenesisScriptCommand(original, actions)).ok).toBe(true);
    const disk = JSON.parse(await readFile(path.join(root, 'project.json'), 'utf8'));
    const shot = disk.shots.find((item: { name: string }) => item.name === '原正式镜头');
    const actor = shot.layers.find((item: { source: { kind: string } }) => item.source.kind === 'character');
    const chair = shot.layers.find((item: { source: { kind: string } }) => item.source.kind === 'asset');
    const result = await run('production.reconcile', receipt);
    expect(result).toMatchObject({ ok: true, data: { status: 'partial', steps: [
      { id: 'create', status: 'succeeded', shotAliases: { hero: shot.id }, slotAliases: {
        actor: { shotId: shot.id, layerId: actor.id, binding: { kind: 'cast', characterId: actor.source.characterId } },
        chair: { shotId: shot.id, layerId: chair.id, binding: { kind: 'image', assetId: chair.source.assetId } },
      } }, { id: 'deferred', status: 'blocked' },
    ] } });
    expect(await run('production.reconcile', receipt)).toEqual(result);
    expect(await run('production.status', receipt)).toEqual(result);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(requests).toHaveLength(1);
  } finally { close(); editor.clear(); }
});

it('saves a shared background for explicitly selected new shots without rebuilding their layers', async () => {
  const { editor, scripts, root, sync, capture } = await harness();
  const before = editor.getSnapshot()!;
  const controller = new GenesisActorCreationController(editor);
  const script = [
    '镜头：舞台一\n背景：排练室\n出场：甲[整图]',
    '镜头：舞台二\n背景：排练室\n出场：乙[整图]',
    '镜头：外景\n背景：草地',
  ].join('\n---\n');
  expect(scripts.plan({ ...capture(), script, sharedBackground: { name: '场景', blocks: [1, 3] } }))
    .toMatchObject({ ok: false, message: expect.stringContaining('同一图片背景') });
  const planned = scripts.plan({ ...capture(), script, sharedBackground: { name: '场景', blocks: [1, 2] } });
  if (!planned.ok) throw Error(planned.message);
  expect(planned.sharedBackground).toMatchObject({ name: '场景', shotIds: planned.plan.createdShotIds.slice(0, 2) });
  expect(await readdir(path.join(root, 'assets'))).toEqual([]);
  const result = await controller.startScript({ ...capture(), script, token: planned.token, allowPartialConfirm: false },
    sync, input => scripts.commit(input), '生成共享背景', () => true);
  if (!result.ok) throw Error(result.message);
  const saved = editor.getSnapshot()!.project;
  expect(saved.sharedScenes).toHaveLength(1);
  const scene = saved.sharedScenes![0]!;
  expect(scene).toMatchObject({ name: '场景', members: [{ role: 'background' }] });
  expect(saved.shots[0]!.sharedSceneLink?.sharedSceneId).toBe(scene.id);
  expect(saved.shots[1]!.sharedSceneLink?.sharedSceneId).toBe(scene.id);
  expect(saved.shots[2]!.sharedSceneLink).toBeUndefined();
  for (const shot of saved.shots.slice(0, 2)) {
    expect(shot.sharedSceneLink?.memberLayerIds[scene.members[0]!.memberId]).toBe(shot.backgroundLayerId);
    expect(shot.layers.filter(layer => layer.id === shot.backgroundLayerId)).toHaveLength(1);
    expect(shot.layers.map(layer => layer.id)).toEqual(planned.plan.candidateProject?.shots.find(candidate => candidate.id === shot.id)?.layers.map(layer => layer.id));
  }
  expect(JSON.parse(await readFile(path.join(root, 'project.json'), 'utf8')).sharedScenes).toEqual(saved.sharedScenes);
  expect(editor.history.getSnapshot().undoCount).toBe(1);
  expect(editor.undo()).toBe(true);
  expect(editor.getSnapshot()!.project).toEqual(before.project);
});

it.each([false, true])('resolves a forward-declared Shot alias into a formal observation only after its source is saved (interleave: %s)', async interleave => {
  const { directory, root, editor, scripts, sync, autosave } = await harness(undefined, false, editorProjectStore);
  const audioAssetId = randomUUID();
  const wav = await readFile(path.resolve('tests/fixtures/assets/熊猫 声音.wav'));
  await writeFile(path.join(root, 'assets/voice.wav'), wav);
  editor.editProject(project => ({ ...project, assets: [...project.assets, {
    id: audioAssetId, kind: 'audio', name: '实际录音', relativePath: 'assets/voice.wav',
    durationMs: 250, mimeType: 'audio/wav', sha256: createHash('sha256').update(wav).digest('hex'),
  }] }), '导入配音');
  await sync();
  const controller = new GenesisActorCreationController(editor);
  const actions = {
    plan: async (request: Parameters<GenesisScriptService['plan']>[0]) => scripts.plan(request),
    commit: (...[request, label, present, settled]: Parameters<import('../../src/renderer/features/shots/GenesisScriptContext').GenesisScriptActions['commit']>) =>
      controller.startScript(request, sync, value => scripts.commit(value), label, present, undefined, settled),
    preview: () => false,
  };
  const ipc = Object.assign(new EventEmitter(), { handle() {}, removeHandler() {} });
  const senderFrame = { routingId: 13 };
  const kinds: string[] = [];
  const sender = { id: 14, mainFrame: senderFrame, isLoadingMainFrame: () => false,
    send: (_channel: string, raw: unknown) => {
      const request = DesktopAutomationRendererRequestSchema.parse(raw);
      kinds.push(request.command.name);
      if (request.command.name === 'query') {
        const snapshot = editor.getSnapshot()!;
        ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame },
          { requestId: request.requestId, result: { ok: true, data: { session: { sessionId: request.sessionId,
            projectId: snapshot.project.id, instanceId: editor.getProjectInstanceId() }, project: { root },
          revision: snapshot.revision, desktopAvailability: { hasProject: true, dirty: false, paused: false, busy: false,
            navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true } } } });
      } else void executeGenesisScriptCommand(request, actions).then(result =>
        ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result }));
    } };
  let observed: Record<string, unknown> = {};
  const completed: string[] = [];
  const frameObservation = {
    reviewComparison: () => undefined,
    readReviewStill: async () => undefined,
    readSavedStill: async () => undefined,
    requestSaved: vi.fn(),
    has: (jobId: string) => jobId === observed.jobId,
    whenSettled: async () => {
      completed.push(observed.jobId as string);
      if (!interleave || completed.length !== 1) return;
      editor.editProject(current => ({ ...current, shots: current.shots.map(shot =>
        shot.name === '另一镜' ? { ...shot, name: '导演精修' } : shot) }), '手改另一镜');
      editor.editProject(current => ({ ...current, name: '比较用' }), '临时名称');
      expect(editor.undo()).toBe(true);
      await sync();
    },
    request: captureObservation,
    inspect: () => ({ ok: true as const, data: observed }),
  };
  function captureObservation(cmd: import('../../src/shared/desktop-automation-api').DesktopFrameObservationCommand, projectRoot: string) {
    expect(projectRoot).toBe(root);
    expect(editor.getSnapshot()?.project.shots.some(shot => shot.id === cmd.shotId && shot.name === '有名镜头')).toBe(true);
    expect(cmd.samples).toEqual({ kind: 'frames', frameIndexes: [0, 4] });
    observed = { jobId: cmd.jobId, status: 'completed', projectId: cmd.session.projectId, instanceId: cmd.session.instanceId,
      revision: cmd.expectedRevision, shotId: cmd.shotId };
    return { ok: true as const, data: observed };
  }
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, userData: directory,
    cliFile: path.resolve('scripts/panda-live.cjs'), appVersion: 'test', frameObservation,
    readLiveProjectSnapshot: value => autosave.borrowValidatedSnapshot(value),
    getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
  try {
    const run = async (name: string, params?: object) => JSON.parse((await promisify(execFile)(process.execPath,
      ['scripts/panda-live.cjs', '--session-dir', directory, name, ...(params ? [JSON.stringify(params)] : [])])).stdout);
    const before = editor.getSnapshot()!;
    const session = { sessionId: (await run('session.info')).data.sessionId,
      projectId: before.project.id, instanceId: editor.getProjectInstanceId() };
    const receipt = { session, operationId: randomUUID() };
    const args = { ...receipt, expectedRevision: before.revision };
    const create = { id: 'create', script: '镜头：有名镜头\n对白：\n旁白：有录音。' + (interleave ? '\n---\n镜头：另一镜\n时长：2s\n对白：\n旁白：另一句。' : ''),
      shotAliases: { hero: 1, ...(interleave && { other: 2 }) }, audioByOrdinal: { 1: { audioAssetId, sourceStartMs: 40, sourceEndMs: 200 } } };
    const look = { id: 'review', dependsOn: ['create'], observe: { unitId: 'create', shotAlias: 'hero', frameIndexes: [0, 4] } };
    await expect(run('production.submit', { ...args, script: { units: [{ ...look, observe: { ...look.observe, shotAlias: 'unknown' } }, create] } }))
      .rejects.toMatchObject({ stdout: expect.stringContaining('INVALID_REQUEST') });
    expect(kinds).toEqual([]);
    const extra = interleave ? [
      { ...look, id: 'changed', observe: { ...look.observe, shotAlias: 'other' } }, { ...look, id: 'again' },
    ] : [];
    await run('production.submit', { ...args, script: { units: [look, ...extra, create] } });
    let status = await run('production.status', receipt);
    for (let attempt = 0; attempt < 8 && status.data.status === 'running'; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 35));
      status = await run('production.status', receipt);
    }
    const target = editor.getSnapshot()!.project.shots.find(shot => shot.name === '有名镜头')!;
    expect(status).toMatchObject({ ok: true, data: { status: interleave ? 'partial' : 'completed', steps: [
      { id: 'create', status: 'succeeded', shotAliases: { hero: target.id } },
      { id: 'review', status: 'succeeded', revision: before.revision + 1, observationJobId: completed[0], shotIds: [target.id] },
      ...(interleave ? [{ id: 'changed', status: 'blocked', code: 'REVISION_CONFLICT' },
        { id: 'again', status: 'succeeded', revision: before.revision + 4, observationJobId: completed[1], shotIds: [target.id] }] : []),
    ] } });
    expect(kinds).toEqual(['script.apply', 'query', ...(interleave ? ['query', 'query'] : [])]);
    expect(completed).toHaveLength(interleave ? 2 : 1);
    expect(editor.history.getSnapshot().undoCount).toBe(interleave ? 3 : 2);
    if (interleave) expect(editor.history.getSnapshot().redoCount).toBe(1);
    expect(JSON.parse(await readFile(path.join(root, 'project.json'), 'utf8')).shots)
      .toContainEqual(expect.objectContaining({ id: target.id, name: '有名镜头',
        dialogues: [expect.objectContaining({ audioClipId: expect.any(String) })],
        audioClips: [expect.objectContaining({ assetId: audioAssetId, role: 'dialogue', offsetMs: 40 })],
      }));
  } finally { close(); editor.clear(); }
});

it('binds dependent production slots by committed IDs and delivers a native copy without another source write', async () => {
  const { directory, root, editor, projects, autosave, scripts, sync } = await harness(undefined, false, editorProjectStore);
  const controller = new GenesisActorCreationController(editor);
  const actions = {
    plan: async (request: Parameters<GenesisScriptService['plan']>[0]) => scripts.plan(request),
    commit: (...[request, label, present, settled]: Parameters<import('../../src/renderer/features/shots/GenesisScriptContext').GenesisScriptActions['commit']>) =>
      controller.startScript(request, sync, value => scripts.commit(value), label, present, undefined, settled),
    preview: () => false,
  };
  const unavailable = () => { throw new Error('Native copy must not use the media exporter.'); };
  const exportJobs = createDesktopExportJobs(
    { selectOutput: unavailable, prepare: unavailable, cancel: unavailable, discard: unavailable, peekSnapshotRetryStatus: unavailable },
    { getActiveJobId: () => null, getJob: () => null, cancelJob: unavailable, getCompletedOutputPath: unavailable },
    unavailable, requested => autosave.getProjectSnapshot(requested), projects,
  );
  const readImport = (requestedRoot: string) => requestedRoot === root ? { ...editor.getSnapshot()!,
    openInstanceId: editor.getProjectInstanceId()! } : null;
  const importAssets = createDesktopAutomationAssetImporter(new AssetImportService({
    projectService: projects, getCurrentProjectSnapshot: readImport,
    audioProbe: { probeAudioFile: async () => ({ codecName: 'pcm_s16le', sampleRate: 44_100, channels: 1, durationSeconds: 0.25, raw: null }) },
  }), readImport);
  const invoke = new Map<string, (event: unknown, request: unknown) => unknown>();
  const ipc = Object.assign(new EventEmitter(), {
    handle: (channel: string, callback: (event: unknown, request: unknown) => unknown) => { invoke.set(channel, callback); },
    removeHandler: (channel: string) => { invoke.delete(channel); },
  }), senderFrame = { routingId: 17 };
  const sender = { id: 19, mainFrame: senderFrame, isLoadingMainFrame: () => false, send: (_channel: string, raw: unknown) => {
    const request = DesktopAutomationRendererRequestSchema.parse(raw);
    const respond = (result: import('../../src/shared/desktop-automation-api').DesktopAutomationResult) =>
      ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
    if (request.command.name === 'asset.import') {
      const bridge = { importAssets: async (input: unknown) => AssetImportResponseSchema.parse(
        await invoke.get(IPC_CHANNELS.DESKTOP_AUTOMATION_IMPORT)!({ sender, senderFrame }, input)) };
      void executeDesktopAssetImport(request, request.command, bridge, async () => { await sync(); }, () => true)
        .then(async result => { await sync(); respond(result); });
      return;
    }
    if (request.command.name !== 'query') { void executeGenesisScriptCommand(request, actions).then(respond); return; }
    const snapshot = editor.getSnapshot()!;
    respond({ ok: true, data: { session: { sessionId: request.sessionId, projectId: snapshot.project.id,
      instanceId: editor.getProjectInstanceId() }, project: { root }, revision: snapshot.revision, desktopAvailability: {
      hasProject: true, dirty: false, paused: false, busy: false, navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true,
    } } });
  } };
  const cli = path.resolve('scripts/panda-live.cjs');
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, userData: directory, cliFile: cli,
    appVersion: 'test', exportJobs: { ...exportJobs, whenCopySettled: () => undefined }, importAssets, getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
  try {
    const run = await desktopAutomationSocket(path.join(directory, (await readdir(directory)).find(name => name.startsWith('desktop-automation-'))!));
    const before = editor.getSnapshot()!;
    const session = { sessionId: (await run('session.info')).data.sessionId, projectId: before.project.id,
      instanceId: editor.getProjectInstanceId() };
    const receipt = { session, operationId: randomUUID() };
    const lead = { kind: 'cast', blockIndex: 1, index: 0 }, chair = { kind: 'prop', blockIndex: 1, index: 0 };
    const voice = { id: 'voice', importMedia: { path: path.resolve('tests/fixtures/assets/熊猫 声音.wav') } };
    const follow = { id: 'next', dependsOn: ['stage', 'voice'], script: '镜头：续集镜头\n出场：新称呼\n道具：另一张凳\n对白：\n旁白：新一集。\n表演：\n镜头时间=240ms｜移动｜x=40｜y=0｜参考=草稿道具1｜目标=草稿角色1｜时长=400ms',
      audioFromUnit: { '1': 'voice' }, audioByOrdinal: { '1': { sourceStartMs: 40, sourceEndMs: 200 } },
      slotReferences: [{ target: lead, unitId: 'stage', alias: 'lead' }, { target: chair, unitId: 'stage', alias: 'stool' }] };
    const stage = { id: 'stage', script: '镜头：已保存镜头\n出场：李四[整图]\n道具：圆凳',
      slotAliases: { lead, stool: chair } };
    const handoff = { id: 'handoff', dependsOn: ['next'], saveCopy: { parentDirectory: directory, projectName: '交付副本' } };
    const args = { ...receipt, expectedRevision: before.revision, script: { units: [handoff, follow, stage, voice] } };
    await expect(run('production.submit', { ...args, script: { units: [{ ...follow,
      slotReferences: [{ target: lead, unitId: 'stage', alias: 'stool' }] }, stage, voice] } }))
      .rejects.toMatchObject({ stdout: expect.stringContaining('INVALID_REQUEST') });
    expect(editor.getSnapshot()).toBe(before);
    await run('production.submit', args);
    let status = await vi.waitFor(async () => {
      const reading = await run('production.status', receipt);
      expect(reading).toMatchObject({ ok: true, data: { status: 'unknown', recoveryTarget: { kind: 'copy',
        jobId: expect.any(String), unitId: 'handoff' } } });
      return reading;
    }, { timeout: 3_200, interval: 25 });
    await exportJobs.whenCopySettled(status.data.recoveryTarget.jobId);
    status = await run('production.reconcile', receipt);
    expect(status).toMatchObject({ ok: true, data: { status: 'completed', steps: [
      { id: 'stage', status: 'succeeded', revision: before.revision + 1, slotAliases: {
        lead: { binding: { kind: 'cast', characterId: expect.any(String) } },
        stool: { binding: { kind: 'image', assetId: expect.any(String) } },
      } },
      { id: 'voice', status: 'succeeded', revision: before.revision + 2,
        importedMedia: { kind: 'audio', assetId: expect.any(String) } },
      { id: 'next', status: 'succeeded', revision: before.revision + 3 },
      { id: 'handoff', status: 'succeeded', revision: before.revision + 3, copyJobId: expect.any(String), detailCount: 1 },
    ] } });
    const detail = await run('production.status', { ...receipt, unit: { id: 'handoff' } });
    expect(detail.data.items).toEqual([expect.objectContaining({ kind: 'project-copy',
      projectRoot: path.join(await realpath(directory), '交付副本.pandastage'), assetCount: expect.any(Number) })]);
    const copy = await projects.openReadOnly(detail.data.items[0].projectRoot);
    expect(copy.project.id).not.toBe(session.projectId);
    const sequel = copy.project.shots.find(shot => shot.name === '续集镜头')!;
    const resolved = status.data.steps[0].slotAliases;
    expect(sequel.layers).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: expect.objectContaining({ kind: 'character', characterId: resolved.lead.binding.characterId }) }),
      expect.objectContaining({ source: expect.objectContaining({ kind: 'asset', assetId: resolved.stool.binding.assetId }) }),
    ]));
    expect(sequel.layers.some(layer => layer.id === resolved.lead.layerId || layer.id === resolved.stool.layerId)).toBe(false);
    const propLayer = sequel.layers.find(layer => layer.source.kind === 'asset' && layer.source.assetId === resolved.stool.binding.assetId)!;
    expect(sequel.timelineEvents).toContainEqual(expect.objectContaining({
      type: 'move', to: { x: propLayer.x + 40, y: propLayer.y },
    }));
    expect(sequel.audioClips).toEqual([expect.objectContaining({
      role: 'dialogue', assetId: status.data.steps[1].importedMedia.assetId, offsetMs: 40,
    })]);
    expect(editor.getSnapshot()!.project.id).toBe(session.projectId);
    expect(editor.history.getSnapshot().undoCount).toBe(3);
    await expect(run('production.submit', args)).resolves.toMatchObject({
      ok: true, data: { status: 'completed', steps: status.data.steps },
    });
  } finally { close(); editor.clear(); }
});

it('commits an alternate director take through Main, with materialized images after reopen', async () => {
  const { root, projects, scripts, capture } = await harness();
  const before = capture();
  const planned = scripts.plan({ ...before, script: TWO_SHOTS,
    direction: { styleId: 'exaggerated', alternateStyleId: 'restrained', keepTake: true } });
  if (!planned.ok) throw new Error(planned.message);
  expect(planned.plan.candidateProject?.shotTakes).toHaveLength(2);
  const saved = await scripts.commit({ ...before, token: planned.token, allowPartialConfirm: true });
  if (!saved.ok) throw new Error(saved.message);
  const reopened = (await projects.openReadOnly(root)).project;
  expect(reopened.shotTakes?.map(set => set.shotId)).toEqual(saved.createdShotIds);
  expect(reopened.shotTakes).toEqual(saved.project.shotTakes);
});

it.each([['restrained', '克制'], [undefined, '无风格基准']] as const)(
  'previews director alternate %s without writing and commits only its live token', async (alternateStyleId, label) => {
  const { root, projects, scripts, sync, editor } = await harness(undefined, false, editorProjectStore);
  try {
    const controller = new GenesisActorCreationController(editor);
    const preview = vi.fn<(candidate: Project, shotId: string) => boolean>(() => true);
    const actions = {
      plan: async (request: Parameters<GenesisScriptService['plan']>[0]) => scripts.plan(request),
      commit: (...[request, label, present]: Parameters<import('../../src/renderer/features/shots/GenesisScriptContext').GenesisScriptActions['commit']>) =>
        controller.startScript(request, sync, value => scripts.commit(value), label, present),
      preview,
    };
    const sessionId = randomUUID();
    const session = { sessionId, projectId: editor.getSnapshot()!.project.id, instanceId: editor.getProjectInstanceId()! };
    const run = (command: object) => executeGenesisScriptCommand(DesktopAutomationRendererRequestSchema.parse({
      requestId: randomUUID(), sessionId, appVersion: 'test', deadlineMs: Date.now() + 10000, command: { ...command, session },
    }), actions);
    const script = TWO_SHOTS.replaceAll('1s', '3s');
    const direction = { styleId: 'exaggerated', alternateStyleId, keepTake: true,
      intent: { focus: '张三抢笑点，李四只探身', preserve: ['camera'],
        roles: [{ actor: '张三', mode: 'accent' }, { actor: '李四', mode: 'lean' }] } };
    const planned = await run({ name: 'script.plan', script, direction,
      directorPreview: { variant: 'alternate', sampleTimesMs: [300, 700] } });
    if (!planned.ok) throw new Error(planned.message);
    expect(planned.data).toMatchObject({ changed: false, previewed: true, selectedCandidate: 'alternate',
      director: { shots: expect.arrayContaining([expect.objectContaining({ candidates: expect.arrayContaining([
        expect.objectContaining({ style: label, poses: expect.any(Array), cameraKeys: [] }),
        expect.objectContaining({ style: '夸张', poses: expect.any(Array), cameraKeys: [] }),
      ]) })]) } });
    expect(preview).toHaveBeenCalledOnce();
    expect(await readdir(path.join(root, 'assets'))).toEqual([]);
    const token = planned.data.planToken;
    const applied = await run({ name: 'script.apply', script, planToken: token, allowPartialConfirm: true, expectedRevision: 0 });
    if (!applied.ok) throw new Error(applied.message);
    const reopened = (await projects.openReadOnly(root)).project;
    expect(reopened.shots.every(shot => shot.direction?.style.id === alternateStyleId && !shot.camera?.keys.length)).toBe(true);
    const [shown, shotId] = preview.mock.calls[0]!;
    const original = shown.shots.find(row => row.id === shotId)!;
    const saved = reopened.shots.find(row => row.id === shotId)!;
    expect(saved.camera).toEqual(original.camera);
    expect(saved.dialogues).toEqual(original.dialogues);
    expect(saved.audioClips).toEqual(original.audioClips);
    expect(saved.timelineEvents).toEqual(original.timelineEvents);
    if (!alternateStyleId) {
      const source = reopened.genesisScriptSources![0]!;
      expect(source.direction).toBeUndefined();
      expect(source.directionBaseline).toBe(true);
      expect(directorPreviewProject(reopened, shotId, 'alternate')?.shots.find(row => row.id === shotId)?.direction?.style.id).toBe('exaggerated');
      const snapshot = editor.getSnapshot()!;
      const continued = scripts.plan({ projectRoot: root, project: snapshot.project, baseRevision: snapshot.revision,
        openInstanceId: editor.getProjectInstanceId()!, script, update: {
          sourceId: source.id, blocks: Object.fromEntries(source.shots.map((shot, index) => [String(index + 1), shot.shotId])),
        } });
      if (!continued.ok) throw new Error(continued.message);
      expect(continued.plan.performances.filter(row => row.directiveId.startsWith('director:'))).toEqual([]);
      expect(continued.update?.rows.some(row => row.key.startsWith('performance:director:'))).toBe(false);
    }
    expect(await run({ name: 'script.apply', script, planToken: token, expectedRevision: 0 }))
      .toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
  } finally {
    editor.clear();
  }
});

it('retains bounded Muse evidence through formal Genesis save and reopens version impact without editing', async () => {
  const { root, projects, scripts, sync, capture } = await harness(undefined, false, editorProjectStore);
  try {
    const before = capture();
    const workId = randomUUID();
    const at = { volume: '卷一', chapter: '第80章', scene: '修表铺', start: 80, end: 81 };
    const adaptation = {
      workId, version: 'v1', title: '歪燕子', mode: 'compressed', readThrough: at,
      excerpts: [{ key: 'ledger', at, text: '她翻出账本，认出旧怀表的刻痕。' }],
      claims: [
        { key: 'fact', kind: 'fact', text: '表壳有刻痕。', sourceKeys: ['ledger'] },
        { key: 'claim', kind: 'testimony', text: '刻痕不是父亲留下的。', speaker: '李四', sourceKeys: ['ledger'] },
      ],
      clues: [{ key: 'clue', text: '刻痕', claimKeys: ['fact', 'claim'], occurred: 1, sourceReveal: 80,
        adaptationRevealMs: 800, knowledge: [{ actor: '李四', atMs: 500, opportunity: '见到表壳' }], cues: [
          { channel: 'sound', atMs: 500, reference: '提前出现的表声', disposition: 'check' },
          { channel: 'picture', atMs: 700, reference: '刻意提前给的特写', disposition: 'intentional-early' },
        ] }],
      links: [
        { block: 1, dialogueOrdinal: 1, sourceKeys: ['ledger'], clueKeys: ['clue'], action: 'keep', reason: '保留对白' },
        { block: 2, sourceKeys: ['ledger'], action: 'omit', reason: '有意不交代旁白' },
      ],
    };
    const broken = GenesisScriptPlanRequestSchema.safeParse({ ...before, script: TWO_SHOTS,
      adaptation: { ...adaptation, readThrough: { ...at, end: 80 } } });
    expect(broken.success).toBe(false);
    const request = GenesisScriptPlanRequestSchema.parse({ ...before, script: TWO_SHOTS, adaptation });
    const plan = scripts.plan(request);
    if (!plan.ok) throw new Error(plan.message);
    expect(plan.plan.adaptationPreview?.bindings).toHaveLength(2);
    expect(capture().project.genesisScriptSources).toBeUndefined();
    const controller = new GenesisActorCreationController(editorProjectStore);
    const saved = await controller.startScript({ ...before, token: plan.token, allowPartialConfirm: true },
      sync, command => scripts.commit(command), '保存原著改编依据', () => true);
    if (!saved.ok) throw new Error(saved.message);
    const reopened = (await projects.openReadOnly(root)).project;
    const source = reopened.genesisScriptSources![0]!;
    const first = reopened.shots[0]!;
    const second = reopened.shots[1]!;
    const compare = { workId, version: 'v2', replacements: [{ key: 'ledger', at, text: '她翻出收据。' }], removedKeys: [] };
    expect(source.adaptationBindings).toEqual([
      { index: 0, shotId: first.id, dialogueId: first.dialogues[0]!.id },
      { index: 1, shotId: second.id },
    ]);
    const { queryDesktopProject } = await import('../../src/renderer/shell/desktopAutomationQuery');
    const sessionId = randomUUID(), current = editorProjectStore.getSnapshot()!;
    const guard = { sessionId, projectId: reopened.id, instanceId: editorProjectStore.getProjectInstanceId()!, revision: current.revision };
    const query = { kind: 'script-source' as const, sourceId: source.id, text: '怀表',
      compare };
    expect(queryDesktopProject(sessionId, query)).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    expect(queryDesktopProject(sessionId, query, guard)).toMatchObject({ ok: true, data: {
      version: 'v1', beyondReadThrough: 'unknown',
      claims: [{ kind: 'fact' }, { kind: 'testimony', speaker: '李四' }],
      clues: [{ basis: 'authored-evidence-only', channels: expect.arrayContaining([
        { channel: 'sound', coverage: 'authored', early: [expect.objectContaining({ atMs: 500 })], intentional: [] },
        { channel: 'narration', coverage: 'unknown', early: [], intentional: [] },
      ]) }],
      impact: { changedExcerptKeys: ['ledger'], applied: false, suggestedShotIds: [first.id], rows: [
        expect.objectContaining({ shotId: first.id, disposition: 'review-existing' }),
        expect.objectContaining({ shotId: second.id, disposition: 'keep-intentional' }),
      ] },
    } });
    expect(editorProjectStore.getSnapshot()).toBe(current);
    await sync();
    const { readMuseAdaptation } = await import('../../src/domain/scene/museAdaptation');
    const extraIntent = { ...source, adaptation: { ...source.adaptation!, links: [...source.adaptation!.links, {
      block: 1, sourceKeys: ['ledger'], action: 'omit' as const, reason: '有意不让这一镜沿用原著揭晓。',
    }] }, adaptationBindings: [...source.adaptationBindings!, { index: source.adaptation!.links.length, shotId: first.id }] };
    expect(readMuseAdaptation({ ...reopened, genesisScriptSources: [extraIntent] }, {
      ...query, shotId: first.id, dialogueId: first.dialogues[0]!.id,
    })?.impact).toMatchObject({ suggestedShotIds: [], rows: [{ disposition: 'keep-intentional' }] });
    const revisionCapture = capture();
    const revisionScript = TWO_SHOTS.replace('来练习。', '只换成收据。').replace('再见。', '别改这句。');
    const update = { sourceId: source.id, sourceRevision: compare, blocks: { '1': first.id, '2': second.id },
      dialogues: { '1': first.dialogues[0]!.id } };
    // Dialogue IDs are local to each Shot. Only first/X and second/Y are linked.
    const x = first.dialogues[0]!.id;
    const y = second.dialogues[0]!.id;
    const shared = { ...reopened, shots: reopened.shots.map(shot => shot !== second ? shot : { ...shot,
      dialogues: [{ ...shot.dialogues[0]!, endMs: 500 }, { ...shot.dialogues[0]!, id: x, startMs: 500, endMs: 1000 }] }),
      genesisScriptSources: [{ ...source, adaptation: { ...source.adaptation!, links: [source.adaptation!.links[0]!,
        { ...source.adaptation!.links[0]!, block: 2, dialogueOrdinal: 2 }] },
        adaptationBindings: [source.adaptationBindings![0]!, { index: 1, shotId: second.id, dialogueId: y }],
        shots: source.shots.map(shot => shot.shotId !== second.id ? shot : { ...shot,
          dialogues: [{ ...shot.dialogues[0]!, endMs: 500 }, { ...shot.dialogues[0]!, dialogueId: x, startMs: 500, endMs: 1000 }] }),
      }] };
    const cross = scripts.plan({ ...revisionCapture, project: shared, script: revisionScript,
      update: { ...update, dialogues: { '2': x } } });
    if (!cross.ok) throw new Error(cross.message);
    expect(cross.update?.rows).toContainEqual(expect.objectContaining({
      kind: 'dialogue', shotId: second.id, targetId: x, status: 'retained',
    }));
    expect(cross.update?.changed).toBe(false);
    const revision = scripts.plan({ ...revisionCapture, script: revisionScript, update });
    if (!revision.ok) throw new Error(revision.message);
    if (!revision.update?.changed) throw new Error(JSON.stringify(revision.update?.rows));
    expect(revision.update).toMatchObject({ changedShotIds: [first.id], createdShotIds: [] });
    expect(revision.plan.candidateProject?.shots.find(row => row.id === second.id)).toEqual(second);
    expect(revision.plan.candidateProject?.shots.find(row => row.id === first.id)?.dialogues[0]?.text).toBe('只换成收据。');
    const blockedActions = { plan: vi.fn(), commit: vi.fn(), preview: () => false };
    expect(await executeGenesisScriptCommand(DesktopAutomationRendererRequestSchema.parse({
      requestId: randomUUID(), sessionId, appVersion: 'test', deadlineMs: Date.now() + 10000,
      command: { name: 'script.apply', session: { sessionId, projectId: guard.projectId, instanceId: guard.instanceId }, script: revisionScript, planToken: revision.token, update },
    }), blockedActions)).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    expect(blockedActions.commit).not.toHaveBeenCalled();
    const actions = {
      plan: async (request: Parameters<GenesisScriptService['plan']>[0]) => scripts.plan(request),
      commit: (...[request, label, present]: Parameters<import('../../src/renderer/features/shots/GenesisScriptContext').GenesisScriptActions['commit']>) =>
        controller.startScript(request, sync, value => scripts.commit(value), label, present),
      preview: () => false,
    };
    const agentSession = { sessionId, projectId: guard.projectId, instanceId: guard.instanceId };
    const runRevision = (command: object) => executeGenesisScriptCommand(DesktopAutomationRendererRequestSchema.parse({
      requestId: randomUUID(), sessionId, appVersion: 'test', deadlineMs: Date.now() + 10000, command,
    }), actions);
    const agentPlan = await runRevision({ name: 'script.plan', session: agentSession, script: revisionScript, update });
    if (!agentPlan.ok) throw new Error(agentPlan.message);
    expect(agentPlan.data.update).toMatchObject({ changedShotIds: [first.id], createdShotIds: [] });
    const revised = await runRevision({ name: 'script.apply', session: agentSession, script: revisionScript,
      planToken: agentPlan.data.planToken, update: { sourceId: source.id }, allowPartialConfirm: true });
    if (!revised.ok) throw new Error(revised.message);
    const onDisk = (await projects.openReadOnly(root)).project;
    expect(onDisk.shots.find(row => row.id === second.id)).toEqual(second);
    expect(onDisk.shots.find(row => row.id === first.id)?.dialogues[0]?.text).toBe('只换成收据。');
    await sync();
    const v3 = { ...compare, version: 'v3', replacements: adaptation.excerpts };
    expect(readMuseAdaptation(onDisk, { ...query, compare: v3 })?.impact).toMatchObject({
      fromVersion: 'v2', changedExcerptKeys: ['ledger'], suggestedShotIds: [first.id],
      rows: [{ shotId: first.id, sourceVersion: 'v2' }],
    });
    expect(readMuseAdaptation(onDisk, query)?.impact?.rows).toMatchObject([{ shotId: second.id, sourceVersion: 'v1' }]);
    const restored = scripts.plan({ ...capture(), script: TWO_SHOTS, update: { ...update, sourceRevision: v3 } });
    if (!restored.ok) throw new Error(restored.message);
    expect(restored.update?.changedShotIds).toEqual([first.id]);
    const replay = scripts.plan({ ...capture(), script: revisionScript, update });
    expect(replay).toMatchObject({ ok: true, update: { changed: false, replayed: true, createdShotIds: [] } });
    const { withdrawScriptRework } = await import('../../src/domain/scene/scriptReworkWithdrawal');
    expect(revised.data.receiptId).toBeDefined();
    const withdrawn = withdrawScriptRework(onDisk, source.id, String(revised.data.receiptId));
    expect(withdrawn.applied).toBeGreaterThan(0);
    expect(withdrawn.project.shots.find(row => row.id === first.id)?.dialogues[0]?.text).toBe(first.dialogues[0]?.text);
    expect(withdrawn.project.shots.find(row => row.id === second.id)).toEqual(second);
    expect(readMuseAdaptation(withdrawn.project, query)?.impact).toMatchObject({
      fromVersion: 'v1', suggestedShotIds: [first.id],
    });
    const changed = { ...onDisk, shots: onDisk.shots.map(shot => shot.id !== first.id ? shot
      : { ...shot, dialogues: shot.dialogues.map(line => ({ ...line, text: '独立手修。' })) }) };
    editorProjectStore.open(root, ProjectSchema.parse(changed));
    const v4 = { ...compare, version: 'v4', replacements: [{ key: 'ledger', at, text: '她翻出一本日记。' }] };
    expect(queryDesktopProject(sessionId, { ...query, compare: v4 }, { ...guard, instanceId: editorProjectStore.getProjectInstanceId()!,
      revision: editorProjectStore.getSnapshot()!.revision })).toMatchObject({ ok: true, data: {
      impact: { suggestedShotIds: [], rows: [expect.objectContaining({ disposition: 'keep-manual' }), expect.any(Object)] },
    } });
  } finally { editorProjectStore.clear(); }
});

it('guards an authored hit or miss in all three adaptation modes, with no unannotated guess', async () => {
  const { root, projects, scripts, sync, capture } = await harness(undefined, false, editorProjectStore);
  try {
    const before = capture();
    const at = { chapter: '第六场', start: 1, end: 1 };
    const adaptation = { workId: randomUUID(), version: 'v1', title: '动作对照', readThrough: at };
    const request = (original: 'hit' | 'miss', candidate: 'hit' | 'miss' | undefined, mode?: string, mustKeep?: true) =>
      GenesisScriptPlanRequestSchema.parse({ ...before, script: TWO_SHOTS, adaptation: { ...adaptation, mode,
        excerpts: [{ key: 'result', at, text: original === 'hit' ? '小渔踢中了。' : '小渔一脚踢空。' }],
        links: [{ block: 1, sourceKeys: ['result'], action: 'adapt', reason: '可调整机位',
          actionOutcome: { label: '踢击结果', original, candidate, mustKeep } }],
      } });
    const locked = [
      request('hit', 'miss', 'faithful'), request('hit', 'miss'), request('miss', 'hit', 'compressed'),
      request('miss', 'hit', 'free', true), request('hit', undefined, 'faithful'),
    ];
    for (const input of locked) {
      const plan = scripts.plan(input);
      if (!plan.ok) throw new Error(plan.message);
      expect(plan.plan.adaptationPreview?.outcomeChecks).toMatchObject([{ blocksCommit: true,
        original: input.adaptation!.links[0]!.actionOutcome!.original, basis: 'authored-outcome-only' }]);
      expect(await scripts.commit({ ...before, token: plan.token, allowPartialConfirm: true }))
        .toMatchObject({ ok: false, message: expect.stringContaining('必须保留') });
      expect(capture().project).toEqual(before.project);
    }
    const free = scripts.plan(request('hit', 'miss', 'free'));
    if (!free.ok) throw new Error(free.message);
    expect(free.plan.adaptationPreview?.outcomeChecks).toMatchObject([{ status: 'changed', blocksCommit: false }]);
    const noEvidence = scripts.plan(GenesisScriptPlanRequestSchema.parse({ ...before, script: TWO_SHOTS, adaptation: {
      ...adaptation, excerpts: [{ key: 'result', at, text: '小渔一脚踢空。' }],
    } }));
    if (!noEvidence.ok) throw new Error(noEvidence.message);
    expect(noEvidence.plan.adaptationPreview?.outcomeChecks).toEqual([]);
    const kept = request('miss', 'miss');
    const duplicate = kept.adaptation!.links[0]!;
    const twoActions = GenesisScriptPlanRequestSchema.parse({ ...kept, adaptation: {
      ...kept.adaptation!, links: [duplicate, { ...duplicate,
        actionOutcome: { ...duplicate.actionOutcome!, label: '第二次踢击' } }],
    } });
    const multiple = scripts.plan(twoActions);
    if (!multiple.ok) throw new Error(multiple.message);
    expect(multiple.plan.adaptationPreview?.outcomeChecks.map(row => row.label)).toEqual(['踢击结果', '第二次踢击']);
    expect(GenesisScriptPlanRequestSchema.safeParse({ ...kept, adaptation: {
      ...kept.adaptation!, links: [duplicate, { ...duplicate, action: 'keep' }],
    } }).success).toBe(false);
    const allowed = scripts.plan(twoActions);
    if (!allowed.ok) throw new Error(allowed.message);
    expect(allowed.plan.adaptationPreview).toMatchObject({ adaptation: { mode: 'compressed' },
      outcomeChecks: [{ status: 'kept', blocksCommit: false }, { status: 'kept', blocksCommit: false }] });
    const controller = new GenesisActorCreationController(editorProjectStore);
    const saved = await controller.startScript({ ...before, token: allowed.token, allowPartialConfirm: true }, sync,
      command => scripts.commit(command), '保存原动作结果', () => true);
    if (!saved.ok) throw new Error(saved.message);
    const reopened = (await projects.openReadOnly(root)).project;
    expect(reopened.genesisScriptSources?.[0]).toMatchObject({
      adaptation: { mode: 'compressed', links: [
        { actionOutcome: { original: 'miss', candidate: 'miss' } },
        { actionOutcome: { label: '第二次踢击' } },
      ] },
      adaptationBindings: [{ index: 0, shotId: reopened.shots[0]!.id }, { index: 1, shotId: reopened.shots[0]!.id }],
    });
    const current = capture();
    const sourceId = reopened.genesisScriptSources![0]!.id;
    const updating = { ...twoActions, ...current, update: { sourceId } };
    expect(scripts.plan(updating)).toMatchObject({ ok: false, message: expect.stringContaining('改编证据只随新排演建立') });
    expect(scripts.plan({ ...updating, adaptation: undefined })).toMatchObject({ ok: true });
  } finally { editorProjectStore.clear(); }
});

it('reopens authored cross-chapter testimony threads without resolving contradictory claims or widening a Shot scope', async () => {
  const { root, projects, scripts, sync, capture } = await harness(undefined, false, editorProjectStore);
  try {
    const before = capture();
    const at = (chapter: number) => ({ volume: '卷一', chapter: `第${chapter}章`, start: chapter, end: chapter });
    const threadId = 'watch-mark-dispute';
    const workId = randomUUID();
    const adaptation = {
      workId, version: 'v1', title: '短段验证', readThrough: at(35),
      excerpts: [
        { key: 'mark', at: at(1), text: '怀表背后有刻痕。' },
        { key: 'claim', at: at(12), text: '不是他留下的。' },
        { key: 'seen', at: at(35), text: '我亲见他留下刻痕。' },
        { key: 'other', at: at(2), text: '今天下雨。' },
      ],
      claims: [
        { key: 'mark-fact', kind: 'fact', text: '有刻痕', sourceKeys: ['mark'],
          story: { at: 1, subjectId: 'watch', threadId } },
        { key: 'denial', kind: 'testimony', speaker: '修表人', subject: '旧物', text: '不是他留下的', sourceKeys: ['claim'],
          story: { at: 12, subjectId: 'watch', speakerId: 'repairer-a', relatedIds: ['father'], threadId } },
        { key: 'affirmation', kind: 'testimony', speaker: '路人', subject: '旧物', text: '我亲见他留下刻痕', sourceKeys: ['seen'],
          story: { at: 35, subjectId: 'watch', speakerId: 'witness-b', relatedIds: ['father'], threadId } },
        { key: 'alias', kind: 'alias', text: '旧物是这块表的称呼', sourceKeys: ['claim'],
          story: { at: 12, subjectId: 'watch', threadId } },
        { key: 'other', kind: 'fact', text: '下雨', sourceKeys: ['other'] },
      ],
      links: [
        { block: 1, action: 'keep', reason: '保留刻痕', sourceKeys: ['mark'] },
        { block: 2, action: 'keep', reason: '保留两种说法', sourceKeys: ['claim', 'seen'] },
      ],
    };
    // The original reading boundary cannot be extended by an authored story time.
    expect(GenesisScriptPlanRequestSchema.safeParse({ ...before, script: TWO_SHOTS,
      adaptation: { ...adaptation, readThrough: at(12) } }).success).toBe(false);
    const plan = scripts.plan(GenesisScriptPlanRequestSchema.parse({ ...before, script: TWO_SHOTS, adaptation }));
    if (!plan.ok) throw new Error(plan.message);
    const controller = new GenesisActorCreationController(editorProjectStore);
    const saved = await controller.startScript({ ...before, token: plan.token, allowPartialConfirm: true },
      sync, command => scripts.commit(command), '证词来源', () => true);
    if (!saved.ok) throw new Error(saved.message);
    const reopened = (await projects.openReadOnly(root)).project;
    const source = reopened.genesisScriptSources![0]!;
    expect(source.adaptation!.claims).toEqual(adaptation.claims);
    const { readMuseAdaptation } = await import('../../src/domain/scene/museAdaptation');
    const query = { kind: 'script-source' as const, sourceId: source.id, text: '怀表' };
    const report = readMuseAdaptation(reopened, query)!;
    expect(report.excerpts.map(row => row.key)).toEqual(['mark', 'claim', 'seen']);
    expect(report.claims).toEqual(adaptation.claims.slice(0, 4));
    expect(report).toMatchObject({ workId, version: 'v1', readThrough: at(35), beyondReadThrough: 'unknown' });
    expect(readMuseAdaptation(reopened, { ...query, text: 'witness-b' })?.excerpts.map(row => row.key))
      .toEqual(['mark', 'claim', 'seen']);
    const scoped = readMuseAdaptation(reopened, { ...query, shotId: reopened.shots[0]!.id })!;
    expect(scoped.excerpts.map(row => row.key)).toEqual(['mark']);
    expect(scoped.claims.map(row => row.key)).toEqual(['mark-fact']);
    const { queryDesktopProject } = await import('../../src/renderer/shell/desktopAutomationQuery');
    const current = editorProjectStore.getSnapshot()!;
    const sessionId = randomUUID();
    expect(queryDesktopProject(sessionId, query, { sessionId, projectId: current.project.id,
      instanceId: editorProjectStore.getProjectInstanceId()!, revision: current.revision })).toMatchObject({
      ok: true, data: { version: 'v1', excerpts: report.excerpts, claims: report.claims },
    });
    expect(editorProjectStore.getSnapshot()).toBe(current);
  } finally { editorProjectStore.clear(); }
});

it('selects exact saved reading evidence, checks production needs and applies a second native plan without changing the first; resolves exact line or omission', async () => {
  const { root, scripts, projects, sync, editor } = await harness(undefined, false, editorProjectStore);
  try {
    const { queryDesktopProject } = await import('../../src/renderer/shell/desktopAutomationQuery');
    const controller = new GenesisActorCreationController(editor);
    const actions = {
      plan: async (request: Parameters<GenesisScriptService['plan']>[0]) => scripts.plan(request),
      commit: (...[request, label, present]: Parameters<import('../../src/renderer/features/shots/GenesisScriptContext').GenesisScriptActions['commit']>) =>
        controller.startScript(request, sync, value => scripts.commit(value), label, present),
      preview: () => true,
    };
    const sessionId = randomUUID(), session = { sessionId, projectId: editor.getSnapshot()!.project.id, instanceId: editor.getProjectInstanceId()! };
    const run = (command: unknown) => executeGenesisScriptCommand(DesktopAutomationRendererRequestSchema.parse({
      requestId: randomUUID(), sessionId, appVersion: 'test', deadlineMs: Date.now() + 15_000, command,
    }), actions);
    const at = { chapter: '第301章', start: 1_200_000, end: 1_200_020 };
    const workId = randomUUID();
    const original = { workId, title: '原著长篇', version: 'V1', readThrough: at, mode: 'compressed',
      excerpts: [{ key: 'line', at, text: '原文中的称呼和台词' }, { key: 'omit', at, text: '她迟疑，藏起怀表' }, { key: 'other', at, text: '不应选中的内容' }],
      links: [{ block: 1, dialogueOrdinal: 1, sourceKeys: ['line'], action: 'keep', reason: '原版保留称呼' },
        { block: 2, sourceKeys: ['omit'], action: 'omit', reason: '原版删去旁白' }] };
    const seed = await run({ name: 'script.plan', session, script: TWO_SHOTS, adaptation: original });
    if (!seed.ok) throw new Error(seed.message);
    expect(await run({ name: 'script.apply', session, script: TWO_SHOTS, planToken: seed.data.planToken, allowPartialConfirm: true })).toMatchObject({ ok: true });
    await sync();
    const before = editor.getSnapshot()!, source = before.project.genesisScriptSources![0]!;
    const guard = { ...session, revision: before.revision };
    const target = { kind: 'script-source-selection' as const, sourceId: source.id, excerptKeys: ['line', 'omit'], mode: 'compressed' as const,
      links: [{ block: 1, dialogueOrdinal: 1, sourceKeys: ['line'], action: 'keep' as const, reason: '第二分集称呼不改' },
        { block: 2, sourceKeys: ['omit'], action: 'omit' as const, reason: '第二分集用画面取代旁白' },
        { block: 2, dialogueOrdinal: 2, sourceKeys: ['omit'], action: 'keep' as const, reason: '第二句保持独立版本' }] };
    expect(queryDesktopProject(sessionId, target)).toMatchObject({ ok: false });
    expect(queryDesktopProject(sessionId, { ...target, excerptKeys: ['unread'] }, guard)).toMatchObject({ ok: false });
    const selected = queryDesktopProject(sessionId, target, guard);
    if (!selected.ok) throw Error(selected.message);
    expect(selected.data).toMatchObject({ changed: false, adaptation: { workId, title: '原著长篇', version: 'V1', excerpts: [{ key: 'line' }, { key: 'omit' }] } });
    expect(JSON.stringify(selected.data)).not.toContain('不应选中的内容');
    const script = TWO_SHOTS.replace('排练开场','第二分集开场').replace('夜色告别','第二分集告别');
    const needs = queryDesktopProject(sessionId, { kind: 'production-needs', script: script.replace('圆凳', '不存在的特殊道具') }, guard);
    expect(needs).toMatchObject({ ok: true, data: { items: expect.arrayContaining([expect.objectContaining({ name: '不存在的特殊道具', status: 'missing' })]) } });
    const incomplete = await run({ name: 'script.plan', session, script, adaptation: selected.data.adaptation, scene: { '2': { included: false } } });
    if (!incomplete.ok) throw Error(incomplete.message);
    expect(incomplete.data).toMatchObject({ adaptationPreview: { unboundLinks: [{ index: 1, block: 2 }, { index: 2, block: 2 }] } });
    expect(await run({ name: 'script.apply', session, script, planToken: incomplete.data.planToken, allowPartialConfirm: false })).toMatchObject({ ok: false });
    expect(editor.getSnapshot()).toBe(before);
    const plan = await run({ name: 'script.plan', session, script, adaptation: selected.data.adaptation, previewCandidate: true });
    if (!plan.ok) throw Error(plan.message);
    expect(plan.data).toMatchObject({ changed: false, adaptationPreview: { unboundLinks: [], provisionalBindings: [{ index: 0 }, { index: 1 }, { index: 2 }] } });
    expect(editor.getSnapshot()).toBe(before);
    expect(await run({ name: 'script.apply', session, script, planToken: plan.data.planToken, allowPartialConfirm: true })).toMatchObject({ ok: true });
    const reopened = (await projects.openReadOnly(root)).project;
    expect(reopened.genesisScriptSources![0]).toEqual(source);
    expect(reopened.shots.slice(0, before.project.shots.length)).toEqual(before.project.shots);
    const next = reopened.genesisScriptSources![1]!, [first, second, otherLine] = next.adaptationBindings!;
    const latestGuard = { ...session, revision: editor.getSnapshot()!.revision };
    const line = queryDesktopProject(sessionId, { kind: 'script-source', sourceId: next.id, shotId: first!.shotId, dialogueId: first!.dialogueId }, latestGuard);
    expect(line).toMatchObject({ ok: true, data: { excerpts: [{ key: 'line' }], bindings: [{ bindingIndex: 0, reason: '第二分集称呼不改' }] } });
    const omit = queryDesktopProject(sessionId, { kind: 'script-source', sourceId: next.id, shotId: second!.shotId, bindingIndex: 1 }, latestGuard);
    expect(omit).toMatchObject({ ok: true, data: { excerpts: [{ key: 'omit' }], bindings: [{ bindingIndex: 1, action: 'omit', reason: '第二分集用画面取代旁白' }] } });
    expect(queryDesktopProject(sessionId, { kind: 'script-source', sourceId: next.id, shotId: first!.shotId, bindingIndex: 1 }, latestGuard))
      .toMatchObject({ ok: true, data: { excerpts: [], bindings: [] } });
    await sync();
    const replacement = { key: 'line', at, text: '新版原文保留更新后的称呼' };
    const nextText = script.replace('来练习。', '新版称呼。');
    const update = { sourceId: next.id, blocks: { '1': first!.shotId, '2': otherLine!.shotId },
      dialogues: { '1': first!.dialogueId }, sourceRevision: { workId, version: 'V2', replacements: [replacement], removedKeys: [] } };
    const revise = await run({ name: 'script.plan', session, script: nextText, update });
    if (!revise.ok) throw Error(revise.message);
    expect(await run({ name: 'script.apply', session, script: nextText, planToken: revise.data.planToken,
      update: { sourceId: next.id }, allowPartialConfirm: true })).toMatchObject({ ok: true });
    const revised = (await projects.openReadOnly(root)).project;
    const revisedGuard = { ...session, revision: editor.getSnapshot()!.revision };
    expect(queryDesktopProject(sessionId, { kind: 'script-source', sourceId: next.id, shotId: first!.shotId,
      dialogueId: first!.dialogueId, text: '新版原文' }, revisedGuard)).toMatchObject({ ok: true, data: {
      version: 'V1', excerpts: [{ key: 'line', text: '原文中的称呼和台词' }],
      effectiveEvidence: [{ sourceVersion: 'V2', state: 'replacement', excerpt: replacement }],
    } });
    expect(queryDesktopProject(sessionId, { kind: 'script-source', sourceId: next.id, shotId: otherLine!.shotId,
      dialogueId: otherLine!.dialogueId }, revisedGuard)).toMatchObject({ ok: true, data: {
      effectiveEvidence: [{ sourceVersion: 'V1', state: 'retained', excerpt: { text: '她迟疑，藏起怀表' } }],
    } });
    expect(revised.shots.find(shot => shot.id === otherLine!.shotId)).toEqual(reopened.shots.find(shot => shot.id === otherLine!.shotId));
  } finally { editorProjectStore.clear(); }
}, 30_000);

it('plans the raw script without inherited stored camera and rhythm through the real Genesis service', async () => {
  const { editor, scripts, capture } = await harness(undefined, false, editorProjectStore);
  try {
    editor.editProject(project => ({ ...project, directorPreferences: { series: {
      rhythm: { pace: 0.8, reactionMs: 390 }, camera: { mode: 'style', cameraZoom: 1.8, composition: 'offset' },
    } } }), '明确认可偏好');
    const initial = editor.getSnapshot()!;
    const script = '镜头：原稿对照\n时长：6s\n出场：张三、李四\n对白：\n张三：来练习。\n李四：是。';
    const normal = scripts.plan(GenesisScriptPlanRequestSchema.parse({ ...capture(), script }));
    if (!normal.ok) throw Error(normal.message);
    const styled = normal.plan.candidateProject!.shots.find(row => row.id === normal.plan.createdShotIds[0])!;
    expect(styled.direction?.style).toMatchObject({ pace: 0.8, reactionMs: 390, cameraZoom: 1.8, composition: 'offset' });
    expect(styled.camera?.keys.some(key => key.zoom === 1.8)).toBe(true);
    const raw = scripts.plan(GenesisScriptPlanRequestSchema.parse({ ...capture(), script, inheritDirectorPreferences: false }));
    if (!raw.ok) throw Error(raw.message);
    const unstyled = raw.plan.candidateProject!.shots.find(row => row.id === raw.plan.createdShotIds[0])!;
    expect(unstyled.direction).toBeUndefined();
    expect(unstyled.camera?.keys.length ?? 0).toBe(0);
    expect(raw.plan.candidateProject!.directorPreferences).toEqual(initial.project.directorPreferences);
    const sessionId = randomUUID(), session = { sessionId, projectId: initial.project.id, instanceId: editor.getProjectInstanceId()! };
    const nativePlan = vi.fn(async (input: Parameters<GenesisScriptService['plan']>[0]) => scripts.plan(input));
    const agent = await executeGenesisScriptCommand(DesktopAutomationRendererRequestSchema.parse({
      requestId: randomUUID(), sessionId, appVersion: 'test', deadlineMs: Date.now() + 5000,
      command: { name: 'script.plan', session, script, inheritDirectorPreferences: false },
    }), { plan: nativePlan, commit: vi.fn(), preview: () => false });
    expect(agent).toMatchObject({ ok: true });
    expect(nativePlan).toHaveBeenCalledWith(expect.objectContaining({ inheritDirectorPreferences: false, direction: undefined }));
    const agentPlan: ReturnType<GenesisScriptService['plan']> = await nativePlan.mock.results[0]!.value;
    if (!agentPlan.ok) throw Error(agentPlan.message);
    expect(agentPlan.plan.candidateProject!.shots.find(row => row.id === agentPlan.plan.createdShotIds[0])?.direction).toBeUndefined();
    expect(editor.getSnapshot()).toBe(initial);
  } finally { editorProjectStore.clear(); }
});

it('compares two exact retained native new-shot plans on the same revision without regeneration or formal writes', async () => {
  const { root, editor, scripts, capture, sync } = await harness(undefined, false, editorProjectStore);
  const original = capture();
  const script = '镜头：同机位试摆\n背景：排练室\n出场：张三、李四\n道具：缺碗\n时长：2s';
  const a = scripts.plan({ ...original, script, scene: { 1: { castPositions: { 0: { x: 500, y: 600 }, 1: { x: 500, y: 600 } } } } });
  const b = scripts.plan({ ...original, script, scene: { 1: { castPositions: { 0: { x: 700, y: 650 }, 1: { x: 1700, y: 650 } } } } });
  if (!a.ok || !b.ok) throw Error('Expected two native candidate tokens');
  const model = editor.getSnapshot(), bytes = await readFile(path.join(root, 'project.json'));
  const plan = vi.spyOn(scripts, 'plan');
  const result = GenesisScriptCompareResponseSchema.parse(scripts.compare({ ...original, tokenA: a.token, tokenB: b.token, blockIndex: 1 }));
  if (!result.ok) throw Error(result.message);
  expect(result).toMatchObject({ tokenA: a.token, tokenB: b.token, blockIndex: 1, risk: 'unknown', cost: 'unknown',
    a: { slots: expect.arrayContaining([expect.objectContaining({ kind: 'cast', index: 0, layout: expect.objectContaining({ x: 500, y: 600 }) })]) },
    b: { slots: expect.arrayContaining([expect.objectContaining({ kind: 'cast', index: 0, layout: expect.objectContaining({ x: 700, y: 650 }) })]) },
  });
  expect(result.a.trial?.shotId).toBe(a.plan.blocks[0]!.scene.createdShotId);
  expect(result.b.trial?.shotId).toBe(b.plan.blocks[0]!.scene.createdShotId);
  expect(result.a.trial?.camera).toEqual({ centerX: 960, centerY: 540, zoom: 1, rotationDeg: 0 });
  expect(result.a.trial?.overlaps).toEqual([{ foreground: '李四', behind: '张三' }]);
  expect(result.b.trial?.overlaps).toEqual([]);
  expect(result.a.workEvidence).toMatchObject({basis:'retained-plan', elapsed:'unknown', totalWork:'unknown',
    steps: expect.arrayContaining([{kind:'overlap', subject:'李四 / 张三', evidence:'开场轮廓相交，复查实际遮挡'}])});
  expect(result.b.workEvidence?.steps.some(row => row.kind === 'overlap')).toBe(false);
  const gap = result.a.slots.find(row => row.kind === 'prop')!;
  expect(gap.alternatives?.basis).toBe('registered-candidates');
  expect(gap.alternatives?.options.map(row => row.kind)).toEqual(['borrow', 'adapt', 'supply']);
  expect(result.a.slots.find(row => row.kind === 'cast')?.selected).toEqual(a.plan.blocks[0]!.scene.cast[0]!.match.selectedRef);
  expect(result.b.slots.find(row => row.kind === 'cast')?.selected).toEqual(b.plan.blocks[0]!.scene.cast[0]!.match.selectedRef);
  expect(result.a.slots.find(row => row.kind === 'prop')?.status).toBe(a.plan.blocks[0]!.scene.props[0]!.match.status);
  expect(result.a.slots.find(row => row.kind === 'cast')?.layout?.x).not.toBe(result.b.slots.find(row => row.kind === 'cast')?.layout?.x);
  const sessionId = randomUUID();
  const command = DesktopAutomationRendererRequestSchema.parse({ sessionId, requestId: randomUUID(), appVersion: 'test', deadlineMs: Date.now() + 5000,
    command: { name: 'script.compare', session: { sessionId, projectId: original.project.id, instanceId: original.openInstanceId },
      expectedRevision: original.baseRevision, tokenA: a.token, tokenB: b.token, blockIndex: 1 } });
  const compare = vi.fn(async request => scripts.compare(request));
  const commit = vi.fn(), preview = vi.fn();
  expect(executeDesktopAutomation(command, preview)).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
  expect(editor.getSnapshot()).toBe(model);
  expect(preview).not.toHaveBeenCalled();
  const agent = await executeGenesisScriptCommand(command, { plan: vi.fn(), compare, commit, preview });
  expect(agent).toMatchObject({ ok: true, data: { ...result, revision: original.baseRevision } });
  expect(compare).toHaveBeenCalledOnce(); expect(commit).not.toHaveBeenCalled(); expect(preview).not.toHaveBeenCalled();
  expect(plan).not.toHaveBeenCalled();
  expect(editor.getSnapshot()).toBe(model);
  expect(await readFile(path.join(root, 'project.json'))).toEqual(bytes);
  expect(scripts.compare({ ...original, tokenA: a.token, tokenB: a.token, blockIndex: 1 }).ok).toBe(false);
  expect(scripts.compare({ ...original, tokenA: a.token, tokenB: b.token, blockIndex: 2 }).ok).toBe(false);
  expect(scripts.compare({ ...original, tokenA: a.token, tokenB: b.token, blockIndex: 1, openInstanceId: original.openInstanceId + 1 }).ok).toBe(false);
  const different = scripts.plan({ ...original, script: script.replace('缺碗', '杯') });
  if (!different.ok) throw Error(different.message);
  expect(scripts.compare({ ...original, tokenA: a.token, tokenB: different.token, blockIndex: 1 }).ok).toBe(false);
  // Native retained-owner capacity is four tokens; losing A does not replan it.
  const skipped = scripts.plan({ ...original, script, scene: {1:{included:false}} });
  if (!skipped.ok) throw Error(skipped.message);
  const skippedComparison = GenesisScriptCompareResponseSchema.parse(scripts.compare({ ...original, tokenA:b.token, tokenB:skipped.token, blockIndex:1 }));
  if (!skippedComparison.ok) throw Error(skippedComparison.message);
  expect(skippedComparison.b.included).toBe(false);
  expect(skippedComparison.b.workEvidence).toMatchObject({steps:[], omitted:0, totalWork:'unknown'});
  expect(skippedComparison.b.slots.every(row => row.workState === 'not-applicable' && !row.alternatives)).toBe(true);
  const c = scripts.plan({ ...original, script }), d = scripts.plan({ ...original, script });
  if (!c.ok || !d.ok) throw Error('Expected more retained candidates');
  expect(scripts.compare({ ...original, tokenA: a.token, tokenB: b.token, blockIndex: 1 }).ok).toBe(false);
  expect(scripts.compare({ ...original, tokenA: c.token, tokenB: d.token, blockIndex: 1 }).ok).toBe(true);
  expect(scripts.compare({ ...original, tokenA: c.token, tokenB: d.token, blockIndex: 1, projectRoot: path.dirname(original.projectRoot) }).ok).toBe(false);
  editor.updateProject({ ...original.project, name: '新修订' }, '改正式工程');
  await sync();
  expect(scripts.compare({ ...original, tokenA: c.token, tokenB: d.token, blockIndex: 1 }).ok).toBe(false);
  editorProjectStore.clear();
});

it('keeps the accepted plan material basis and unresolved missing prop in the saved script source', async () => {
  const { root, editor, projects, scripts, capture, sync } = await harness();
  const input = capture(), controller = new GenesisActorCreationController(editor);
  const script = '镜头：缺碗仍待补件\n背景：不存在的秘境\n出场：张三\n道具：不存在的碗\n时长：2s';
  const result = scripts.plan({ ...input, script });
  const intentionallyEmpty = scripts.plan({ ...input, script, scene: { 1: { background: { kind: 'empty' } } } });
  if (!result.ok || !intentionallyEmpty.ok) throw Error('Missing retained plan');
  const compared = GenesisScriptCompareResponseSchema.parse(scripts.compare({ ...input, tokenA: result.token, tokenB: intentionallyEmpty.token, blockIndex: 1 }));
  if (!compared.ok) throw Error(compared.message);
  expect(compared.a.slots[0]).toMatchObject({ kind: 'background', status: 'missing', actualName: null,
    placed: false, unresolved: true, alternatives: { basis: 'registered-candidates' } });
  expect(compared.b.slots[0]).toMatchObject({ kind: 'background', status: 'empty', actualName: null, placed: false, unresolved: false });
  expect(compared.b.slots[0]?.alternatives).toBeUndefined();
  const accepted = await controller.startScript({ ...input, token: result.token, allowPartialConfirm: true },
    sync, request => scripts.commit(request), '保存选材方案', () => true);
  if (!accepted.ok) throw Error(accepted.message);
  const reopened = (await projects.openReadOnly(root)).project;
  const selection = reopened.genesisScriptSources?.find(row => row.id === result.token)?.shots[0]?.creationMaterialSelection;
  expect(selection).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'cast', requested: '张三', selectedName: '张三', basis: 'planner', placed: true, unresolved: false }),
    expect.objectContaining({ kind: 'prop', requested: '不存在的碗', selectedName: null, status: 'missing', placed: false, unresolved: true }),
    expect.objectContaining({ kind: 'background', requested: '不存在的秘境', status: 'missing', placed: false, unresolved: true }),
  ]));
});

it('compares actual work to replace a missing bowl against a placed donor and leaves the saved scene untouched', async () => {
  const { root, editor, scripts, capture, sync } = await harness();
  const controller = new GenesisActorCreationController(editor);
  const initial = capture();
  const seed = scripts.plan({ ...initial, script: '镜头：原镜\n背景：排练室\n出场：张三\n道具：圆凳' });
  if (!seed.ok) throw Error(seed.message);
  const saved = await controller.startScript({ ...initial, token: seed.token, allowPartialConfirm: true },
    sync, request => scripts.commit(request), '借用素材存档', () => true);
  if (!saved.ok) throw Error(saved.message);
  const donor = saved.project.assets.find(row => row.name === '圆凳' && row.kind === 'image')!;
  if (donor.kind !== 'image') throw Error('Missing image donor');
  const background = saved.project.assets.find(row => row.kind === 'image' && row.name === '排练室');
  if (!background) throw Error('Missing background donor');
  const input = capture(), snapshot = editor.getSnapshot(), bytes = await readFile(path.join(root, 'project.json'));
  const history = editor.history.getSnapshot();
  const script = '镜头：端碗\n背景：缺酒楼\n出场：张三\n道具：缺碗\n时长：2s\n表演：镜头时间=100ms｜移动｜目标=道具1｜x=202.5｜y=300';
  const a = scripts.plan({ ...input, script, scene: { 1: { propPositions: { 0: { x: 400, y: 500 } } } } });
  const b = scripts.plan({ ...input, script, scene: { 1: { castPositions: { 0: { x: 400, y: 500 } },
    background: {kind:'image', assetId:background.id}, props: { 0: { kind: 'image', assetId: donor.id } }, propPositions: { 0: { x: 400, y: 500 } } } } });
  if (!a.ok || !b.ok) throw Error('Missing native comparison plans');
  const receipt = GenesisScriptCompareResponseSchema.parse(scripts.compare({ ...input, tokenA: a.token, tokenB: b.token, blockIndex: 1 }));
  if (!receipt.ok) throw Error(receipt.message);
  const missingBackground = receipt.a.slots.find(row => row.kind === 'background')!;
  expect(missingBackground.workState).toBe('missing');
  expect(receipt.b.slots.find(row => row.kind === 'background')).toMatchObject({actualName:'排练室', placed:true});
  expect(missingBackground.alternatives?.options).toEqual(expect.arrayContaining([
    expect.objectContaining({kind:'borrow', basis:expect.stringContaining('排练室')}),
    expect.objectContaining({kind:'stage', work:expect.stringContaining('镜头构图')}),
  ]));
  expect(receipt.a.workEvidence?.steps).toEqual(expect.arrayContaining([
    expect.objectContaining({kind:'material', subject:expect.stringContaining('缺酒楼')}),
    expect.objectContaining({kind:'material', subject:expect.stringContaining('缺碗')}),
  ]));
  const missing = receipt.a.slots.find(row => row.kind === 'prop')!;
  const options = missing.alternatives!.options;
  expect(missing.placed).toBe(false);
  expect(receipt.b.slots.find(row => row.kind === 'prop')).toMatchObject({ actualName: '圆凳', placed: true });
  expect(receipt.a.trial?.camera).toEqual(receipt.b.trial?.camera);
  expect(options[0]).toMatchObject({ kind: 'borrow', basis: expect.stringContaining('圆凳') });
  expect(options[0]!.work).toContain(donor.width + '×' + donor.height);
  expect(options[0]!.work).toContain('握点');
  expect(receipt.b.trial?.overlaps).toEqual(expect.arrayContaining([
    expect.objectContaining({ foreground: '圆凳', behind: '张三' }),
  ]));
  expect(options[0]!.risk).toContain('张三');
  expect(options[0]!.risk).toContain('轮廓相交');
  expect(options[0]!.risk).toContain('遮挡');
  expect(options[1]!.work).toContain('副本');
  expect(options[1]!.work).toContain('握点');
  expect(options[2]!.work).toContain('400, 500');
  expect(options[2]!.work).toContain('移动');
  expect(options[2]!.risk).toContain('未知');
  expect(new Set(options.map(row => row.work)).size).toBe(3);
  expect(receipt).toMatchObject({ changed: false, pixelsChecked: false, mediaFilesChecked: false, cost: 'unknown' });
  expect(editor.getSnapshot()).toBe(snapshot);
  expect(editor.history.getSnapshot()).toEqual(history);
  expect(await readFile(path.join(root, 'project.json'))).toEqual(bytes);
});

it('keeps failed locked template replacements distinct from the actual selected proposal across compare and reopen', async () => {
  const { root, editor, projects, scripts, capture, sync } = await harness();
  const controller = new GenesisActorCreationController(editor);
  const initial = capture();
  const seed = scripts.plan({ ...initial, script: '镜头：带道具的模板\n出场：张三、李四[整图]\n道具：圆凳、方箱\n时长：2s' });
  if (!seed.ok) throw Error(seed.message);
  const created = await controller.startScript({ ...initial, token: seed.token, allowPartialConfirm: true },
    sync, request => scripts.commit(request), '建立模板素材', () => true);
  if (!created.ok) throw Error(created.message);
  const original = created.project.shots.find(row => row.id === created.firstShotId)!;
  const stool = created.project.assets.find(row => row.name === '圆凳')!;
  const box = created.project.assets.find(row => row.name === '方箱')!;
  const oldActor = created.project.characters.find(row => row.name === '张三')!;
  const donor = created.project.characters.find(row => row.name === '李四')!;
  const propLayer = original.layers.find(row => row.source.kind === 'asset' && row.source.assetId === stool.id)!;
  const castLayer = original.layers.find(row => row.source.kind === 'character' && row.source.characterId === oldActor.id)!;
  const layers = new LayerService();
  const locked = layers.setLocked(layers.setLocked(created.project, original.id, propLayer.id, true), original.id, castLayer.id, true);
  editor.updateProject(new ShotService().saveShotTemplate(locked, original.id, { name: '锁定原件' }), '保留不可换件模板');
  await sync();
  const input = capture(), template = input.project.shotTemplates!.at(-1)!;
  const script = '镜头：试摆换件\n模板：锁定原件\n时长：2s';
  const first = scripts.plan({ ...input, script, scene: { 1: { templateId: template.id } } });
  const second = scripts.plan({ ...input, script, scene: { 1: { templateId: template.id,
    props: { 0: { kind: 'image', assetId: box.id } }, cast: { 0: { characterId: donor.id } } } } });
  if (!first.ok || !second.ok) throw Error('Missing exact template candidate');
  const comparison = GenesisScriptCompareResponseSchema.parse(scripts.compare({ ...input, tokenA: first.token, tokenB: second.token, blockIndex: 1 }));
  if (!comparison.ok) throw Error(comparison.message);
  expect(comparison.a.slots).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'prop', index: 0, selectedName: '圆凳', basis: 'planner', placed: true }),
    expect.objectContaining({ kind: 'cast', index: 0, selectedName: '张三', basis: 'planner', placed: true }),
  ]));
  expect(comparison.b.slots).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'prop', index: 0, selectedName: '方箱', actualName: '圆凳', basis: 'manual', placed: false, unresolved: true,
      message: expect.stringContaining('保留原道具') }),
    expect.objectContaining({ kind: 'cast', index: 0, selectedName: '李四', actualName: '张三', basis: 'manual', placed: false, unresolved: true }),
  ]));
  const retained = comparison.b.slots.find(row => row.kind === 'prop' && row.index === 0)!;
  expect(retained.alternatives).toBeUndefined();
  expect(retained.workState).toBe('locked');
  expect(comparison.b.workEvidence?.steps.filter(row => row.kind === 'locked')).toHaveLength(2);
  expect(retained.message).toContain('解锁');
  expect(comparison.b.slots.find(row => row.kind === 'cast' && row.index === 0)?.alternatives).toBeUndefined();
  const accepted = await controller.startScript({ ...input, token: second.token, allowPartialConfirm: true },
    sync, request => scripts.commit(request), '保存合法模板部分', () => true);
  if (!accepted.ok) throw Error(accepted.message);
  const reopened = (await projects.openReadOnly(root)).project;
  const current = reopened.shots.find(row => row.id === accepted.firstShotId)!;
  const actualTemplateProp = current.layers.find(row => row.source.kind === 'asset' && row.source.assetId === stool.id);
  expect(actualTemplateProp?.locked).toBe(true);
  expect(reopened.genesisScriptSources?.find(row => row.id === second.token)?.shots[0]?.creationMaterialSelection)
    .toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'prop', index: 0, selectedName: '方箱', actualName: '圆凳', placed: false, unresolved: true,
        basis: 'manual', message: expect.stringContaining('保留原道具') }),
      expect.objectContaining({ kind: 'cast', index: 0, selectedName: '李四', actualName: '张三', placed: false, unresolved: true,
        basis: 'manual' }),
    ]));
  expect(reopened.shots.find(row => row.id === original.id)).toEqual(locked.shots.find(row => row.id === original.id));
  const inheritedInput = capture();
  const inherited = scripts.plan({ ...inheritedInput, script: '镜头：继承模板原件\n模板：锁定原件\n时长：2s',
    scene: { 1: { templateId: template.id } } });
  if (!inherited.ok) throw Error(inherited.message);
  const inheritedAccepted = await controller.startScript({ ...inheritedInput, token: inherited.token, allowPartialConfirm: true },
    sync, request => scripts.commit(request), '保存模板继承', () => true);
  if (!inheritedAccepted.ok) throw Error(inheritedAccepted.message);
  const inheritedReopened = (await projects.openReadOnly(root)).project;
  expect(inheritedReopened.genesisScriptSources?.find(row => row.id === inherited.token)?.shots[0]?.creationMaterialSelection)
    .toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'prop', index: 0, selectedName: '圆凳', actualName: '圆凳', basis: 'planner', placed: true }),
      expect.objectContaining({ kind: 'cast', index: 0, selectedName: '张三', actualName: '张三', basis: 'planner', placed: true }),
    ]));
});
