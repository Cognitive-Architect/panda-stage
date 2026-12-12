import { randomUUID } from 'node:crypto';
import { applyPresetEvents, createPresetEvents } from '../../src/domain';
import { commitGenesisActor } from '../../src/main/services/GenesisActorCreation';
import { GenesisCompletionService } from '../../src/main/services/GenesisCompletionService';
import { genesisExportSummary, listGenesisCompletion, planGenesisCompletion } from '../../src/domain/services/GenesisCompletionService';
import { editCreativeIntent } from '../../src/domain/services/CreativeIntentService';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { LayerService, ShotService, evaluateShotAtTime } from '../../src/domain';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { GenesisVisualService } from '../../src/main/services/GenesisVisualService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { AssetImportService } from '../../src/main/services/AssetImportService';
import { AutosaveService } from '../../src/main/services/AutosaveService';
import { RecoveryService } from '../../src/main/services/RecoveryService';
import { GenesisActorCreationController } from '../../src/renderer/features/characters/createGenesisActor';
import { EditorProjectStore, editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import type { GenesisVisualEdit } from '../../src/shared/genesis-visual-api';
import { renderGenesisVisual } from '../../src/main/services/genesis-actor-art';

const folders: string[] = [];
afterEach(async () => { vi.unstubAllGlobals(); editorProjectStore.clear(); await Promise.all(folders.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });

async function workspace() {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-genesis-visual-test-'));
  folders.push(directory);
  const root = path.join(directory, 'project.pandastage');
  const autosave = new AutosaveService({ recoveryService: new RecoveryService(),
    clock: { setInterval: () => 0 as unknown as ReturnType<typeof setInterval>, clearInterval: () => undefined } });
  const projects = new ProjectService({ onProjectSaved: (savedRoot, project, revision) => {
    if (revision !== undefined) autosave.markFormalSaved(savedRoot, project, revision);
  } });
  const editor = new EditorProjectStore();
  const empty = (await projects.create(root, { name: '视觉起步' })).project;
  const initial = new ShotService().create(empty, { name: '起步', durationMs: 2000 });
  editor.open(root, (await projects.save(root, initial)).project);
  const controller = new GenesisActorCreationController(editor);
  const instance = editor.getProjectInstanceId()!;
  const capture = () => {
    const { project, revision } = editor.getSnapshot()!;
    return { projectRoot: root, project, baseRevision: revision, openInstanceId: instance };
  };
  const track = async () => {
    const { project, baseRevision } = capture();
    autosave.track({ projectRoot: root, project, revision: baseRevision, dirty: editor.getSnapshot()!.dirty, openInstanceId: instance });
  };
  const sync = async () => {
    await track();
    const { project, baseRevision } = capture();
    await projects.save(root, project, baseRevision);
  };
  await track();
  const getSnapshot = () => autosave.getProjectSnapshot(root);
  const importer = new AssetImportService({ projectService: projects, getCurrentProjectSnapshot: getSnapshot });
  const options: ConstructorParameters<typeof GenesisVisualService>[0] = { projects, importer, getSnapshot, getSavedProject: () => autosave.getSavedProjectForRoot(root),
    settleRecoveredSave: (r, saved, revision, openInstanceId) => autosave.settleRecoveredFormalSave(r, saved, revision, openInstanceId) };
  const visual = new GenesisVisualService(options);
  const completion = new GenesisCompletionService(options);
  const shotId = capture().project.shots[0]!.id;
  const plan = async (edit: GenesisVisualEdit) => {
    const request = capture();
    const result = await visual.plan({ ...request, edit });
    if (!result.ok) throw new Error(result.message);
    return { ...result, request: { ...request, token: result.token } };
  };
  const commit = async (edit: GenesisVisualEdit) => {
    const { request } = await plan(edit);
    const result = await controller.startVisual(request, sync, next => visual.commit(next));
    if (!result.ok) throw new Error(result.message);
    return result;
  };
  const createRole = () => controller.start({ name: '移动角色', template: 'rig', color: 'jade', placeholder: true }, sync,
    request => commitGenesisActor(request, importer, projects, options.getSnapshot, options.getSavedProject, options.settleRecoveredSave),
    () => true);
  return { directory, root, projects, editor, visual, completion, controller, shotId, capture, sync, plan, commit, createRole };
}

it('creates real native and deliberately unfinished visuals with read-only preview, actual files, and one history entry', async () => {
  const { root, projects, editor, visual, shotId, capture, plan, commit } = await workspace();
  const input = capture().project;
  const preview = await plan({ kind: 'create', shotId, art: { style: 'solid', color: '#ee8800' }, placeholder: false });
  const candidate = preview.project.assets[0]!;
  const decoded = visual.readCandidateImage({ projectRoot: root, assetId: candidate.id, sha256: candidate.sha256! });
  expect(decoded).toMatchObject({ ok: true, width: 480, height: 270 });
  expect(await readdir(path.join(root, 'assets'))).toEqual([]);
  expect(capture().project).toBe(input);
  expect(editor.undo()).toBe(false);
  const bg = await commit({ kind: 'create', shotId, art: { style: 'solid', color: '#ee8800' }, placeholder: false });
  const prop = await commit({ kind: 'create', shotId, art: { style: 'circle', size: 64 }, placeholder: true });
  const fx = await commit({ kind: 'create', shotId, art: { style: 'glow', size: 96 }, placeholder: false });
  const saved = (await projects.open(root)).project;
  const shot = saved.shots[0]!;
  expect(shot.backgroundLayerId).toBe(bg.visualLayerId);
  expect(shot.layers.find(item => item.id === bg.visualLayerId)?.visualPlaceholder).toBeUndefined();
  expect(shot.layers.find(item => item.id === prop.visualLayerId)?.visualPlaceholder).toBe(true);
  expect(shot.layers.find(item => item.id === fx.visualLayerId)?.visualEffects?.blend).toBe('add');
  expect(evaluateExportShotAtTime(saved, shot, 0).layers).toHaveLength(3);
  const image = saved.assets.find(asset => asset.name === '纯色背景')!;
  expect(await readFile(path.join(root, image.relativePath))).toEqual(Buffer.from(renderGenesisVisual({ style: 'solid', color: '#ee8800' })));
  const beforePromotion = capture().project;
  const finished = await commit({ kind: 'finish', shotId, layerId: prop.visualLayerId });
  expect(finished.visualLayerId).toBe(prop.visualLayerId);
  expect(finished.project.shots[0]!.layers.find(item => item.id === prop.visualLayerId)?.visualPlaceholder).toBeUndefined();
  expect(editor.undo()).toBe(true);
  expect(capture().project).toEqual(beforePromotion);
  expect(editor.redo()).toBe(true);
  expect(capture().project).toEqual(finished.project);
});

it('swaps only the selected source, retains attachment and authored source neighbours, and rejects missing input', async () => {
  const { root, projects, editor, visual, shotId, capture, sync, commit, createRole } = await workspace();
  const base = await commit({ kind: 'create', shotId, art: { style: 'circle', size: 48 }, placeholder: true });
  const unchanged = await commit({ kind: 'create', shotId, art: { style: 'circle', size: 48 }, placeholder: true });
  const replacement = await commit({ kind: 'create', shotId, art: { style: 'rectangle', size: 72 }, placeholder: false });
  const service = new LayerService();
  await createRole();
  const role = capture().project.characters[0];
  if (!role || role.mode !== 'adaptive-parts') throw new Error('真实替身未创建');
  const parent = service.createFromAdaptiveCharacter(capture().project, shotId, role.id, { x: 420, y: 460 });
  const attached = service.setParent(parent.project, shotId, base.visualLayerId, parent.layer.id, 0,
    { kind: 'character-part', partId: role.parts[0]!.partId });
  const moved = applyPresetEvents(attached, shotId, createPresetEvents(attached, shotId, parent.layer.id, 'move-to',
    { startMs: 0, durationMs: 500, targetX: 720, targetY: 460 }));
  editor.updateProject(moved, '挂接并移动道具');
  await sync();
  const before = capture().project;
  const original = before.shots[0]!.layers.find(layer => layer.id === base.visualLayerId)!;
  const source = before.shots[0]!.layers.find(layer => layer.id === replacement.visualLayerId)!.source;
  if (source.kind !== 'asset') throw new Error('missing fixture asset');
  const target = before.assets.find(asset => asset.id === source.assetId)!;
  const ready = await visual.plan({ ...capture(), edit: { kind: 'replace', shotId, layerId: base.visualLayerId, assetId: target.id } });
  expect(ready).toMatchObject({ ok: true, note: expect.stringContaining('尺寸不同') });
  const swapped = await commit({ kind: 'replace', shotId, layerId: base.visualLayerId, assetId: target.id });
  const saved = (await projects.open(root)).project;
  const shot = saved.shots[0]!;
  expect(JSON.stringify(shot.layers.find(layer => layer.id === base.visualLayerId))).toBe(JSON.stringify({ ...original, source, visualPlaceholder: undefined }));
  expect(shot.layers.find(layer => layer.id === unchanged.visualLayerId)).toEqual(before.shots[0]!.layers.find(layer => layer.id === unchanged.visualLayerId));
  expect(shot.layers.find(layer => layer.id === base.visualLayerId)?.parentLayerId).toBe(parent.layer.id);
  expect(evaluateShotAtTime(shot, 0, saved).layers.length).toBeGreaterThanOrEqual(3);
  expect(evaluateExportShotAtTime(saved, shot, 0).layers.length).toBeGreaterThanOrEqual(3);
  const location = (project: typeof saved, timeMs: number) => {
    const layout = evaluateExportShotAtTime(project, project.shots[0]!, timeMs).layers.find(layer => layer.id === base.visualLayerId)!;
    const world = layout.parentSpace;
    return world ? (world.a * layout.x + world.c * layout.y + world.tx) : layout.x;
  };
  expect(location(saved, 500)).toBe(location(before, 500));
  expect(location(saved, 500)).not.toBe(location(saved, 0));
  expect(editor.undo()).toBe(true);
  expect(capture().project).toEqual(before);
  expect(editor.redo()).toBe(true);
  expect(capture().project).toEqual(swapped.project);
  await rm(path.join(root, target.relativePath));
  const unavailable = await visual.plan({ ...capture(), edit: { kind: 'replace', shotId, layerId: unchanged.visualLayerId, assetId: target.id } });
  expect(unavailable).toMatchObject({ ok: false, message: expect.stringContaining('缺失') });
});


it('keeps missing files distinct, restores exact media without changing references, and confirms the legitimate batch once', async () => {
  const { directory, root, projects, editor, completion, controller, shotId, capture, sync, commit } = await workspace();
  const placeholder1 = await commit({ kind: 'create', shotId, art: { style: 'circle', size: 48 }, placeholder: true });
  const placeholder2 = await commit({ kind: 'create', shotId, art: { style: 'rectangle', size: 56 }, placeholder: true });
  const missingLayer = await commit({ kind: 'create', shotId, art: { style: 'glow', size: 80 }, placeholder: false });
  const source = missingLayer.project.shots[0]!.layers.find(layer => layer.id === missingLayer.visualLayerId)!.source;
  if (source.kind !== 'asset') throw new Error('fixture error');
  const target = capture().project.assets.find(asset => asset.id === source.assetId)!;
  const backup = path.join(directory, 'backup.png');
  await writeFile(backup, await readFile(path.join(root, target.relativePath)));
  await rm(path.join(root, target.relativePath));
  const healthRequest = { projectRoot: root, projectId: capture().project.id, openInstanceId: capture().openInstanceId, assetIds: [target.id] };
  const health = await completion.health(healthRequest);
  expect(health).toEqual({ ok: true, health: { [target.id]: 'missing' } });
  const select = async () => [{ sourcePath: backup, declaredMimeType: 'image/png' }];
  const restore = await controller.startAppearance({ ...capture(), assetId: target.id, operationId: randomUUID() }, sync,
    request => completion.restore(request, select), '恢复资源');
  if (!restore.ok) throw new Error(restore.message);
  expect(restore.project.assets).toHaveLength(3);
  const asset = restore.project.assets.find(item => item.id === target.id)!;
  expect(asset.relativePath).not.toBe(target.relativePath);
  expect(await readFile(path.join(root, asset.relativePath))).toEqual(await readFile(backup));
  expect(restore.project.shots[0]!.layers.find(item => item.id === missingLayer.visualLayerId)?.source).toEqual(source);
  expect(await completion.health(healthRequest)).toEqual({ ok: true, health: { [target.id]: 'ready' } });

  const withBgm = editCreativeIntent(capture().project, shotId,
    { kind: 'create', intent: { kind: 'bgm', name: '先排音乐', startMs: 200, endMs: 1000 } });
  editor.updateProject(withBgm.project, '安排声音');
  const prior = capture().project;
  expect(genesisExportSummary(prior)).toMatchObject({ roles: 0, visual: 2, audio: 1, actions: 0 });
  const listed = listGenesisCompletion(prior);
  expect(listed.map(item => item.state)).toEqual(['placeholder', 'placeholder', 'pending']);
  const batch = planGenesisCompletion(prior, [
    { kind: 'visual', shotId, layerId: placeholder1.visualLayerId },
    { kind: 'visual', shotId, layerId: missingLayer.visualLayerId },
  ]);
  expect(batch.included).toHaveLength(1); expect(batch.skipped).toHaveLength(1);
  expect(capture().project).toBe(prior);
  editor.updateProject(batch.project, '批量完善创作素材');
  expect(editor.undo()).toBe(true); expect(capture().project).toEqual(prior);
  expect(editor.redo()).toBe(true);
  expect(genesisExportSummary(capture().project)).toMatchObject({ roles: 0, visual: 1, audio: 1, actions: 0 });
  expect(capture().project.shots[0]!.layers.find(item => item.id === placeholder2.visualLayerId)?.visualPlaceholder).toBe(true);
  await sync();
  const reopened = (await projects.open(root)).project;
  expect(genesisExportSummary(reopened)).toMatchObject({ visual: 1, audio: 1 });
  expect(evaluateExportShotAtTime(reopened, reopened.shots[0]!, 400).layers).toHaveLength(3);
});

it('uses the same renderable glow for fresh generation and restyling', async () => {
  const { commit, shotId, projects, root } = await workspace();
  const prop = await commit({ kind: 'create', shotId, art: { style: 'rectangle' }, placeholder: false });
  const art = { style: 'glow' as const, size: 68, color: '#aaffbb' };
  const fresh = await commit({ kind: 'create', shotId, art, placeholder: false });
  await commit({ kind: 'restyle', shotId, art, layerId: prop.visualLayerId });
  const saved = (await projects.open(root)).project;
  const frame = evaluateExportShotAtTime(saved, saved.shots[0]!, 0);
  const original = frame.layers.find(layer => layer.id === fresh.visualLayerId);
  const restyled = frame.layers.find(layer => layer.id === prop.visualLayerId);
  expect(restyled?.assetId).toBe(original?.assetId);
  expect(restyled?.visualEffects).toEqual(original?.visualEffects);
  expect(restyled?.visualEffects).toMatchObject({ blend: 'add', glow: { radius: 18, color: '#aaffbb' } });
});

it('rejects binding with a missing action-frame file, then binds the same arrangement once the file is restored', async () => {
  const { buildProjectWithAnimation } = await import('../unit/domain/testProject');
  const { ProjectSchema } = await import('../../src/domain');
  const { planCreativeIntentBinding } = await import('../../src/domain/services/CreativeIntentService');
  const { completionSourceAssetIds } = await import('../../src/domain/services/GenesisCompletionService');
  const { root, directory, shotId, editor, completion, controller, capture, sync, commit } = await workspace();
  const prop = await commit({ kind: 'create', shotId, art: { style: 'circle', size: 56 }, placeholder: false });
  const { project } = prop;
  const asset = project.assets.find(item => item.kind === 'image')!;
  const prefab = buildProjectWithAnimation().animations[0]!;
  const actionId = randomUUID();
  const roleId = randomUUID(), expressionId = randomUUID(), layerId = randomUUID(), voiceId = randomUUID();
  const prep = ProjectSchema.parse({
    ...project,
    animations: [{ ...prefab, frames: prefab.frames.map(frame => ({ ...frame, assetId: asset.id, sha256: asset.sha256 })) }],
    characters: [{ id: roleId, name: '整帧角色', mode: 'single-image', baseAssetId: asset.id, defaultVoiceProfileId: voiceId,
      expressions: [{ id: expressionId, name: '默认', assetId: asset.id }], defaultExpressionId: expressionId,
      defaultScale: 1, defaultFlipX: false, actions: [{ id: actionId, name: '整帧动作', animationId: prefab.id,
        placement: { offsetX: 0, offsetY: 0, scale: 1 } }] }],
    voiceProfiles: [{ id: voiceId, name: '默认', characterId: roleId, locale: 'zh-CN', rate: 1, pitch: 0 }],
    shots: project.shots.map(shot => ({ ...shot, layers: [...shot.layers, {
      ...shot.layers[0], id: layerId, name: '角色出场', zIndex: 1,
      source: { kind: 'character', characterId: roleId, expressionId },
    }] })),
  });
  const arranged = editCreativeIntent(prep, shotId, { kind: 'create', intent: {
    kind: 'action', layerId, name: '安排的整帧动作', startMs: 200, endMs: 900,
  } });
  const source = { kind: 'action', actionId } as const;
  const choice = { kind: 'arrangement', shotId, intentId: arranged.intentId, source } as const;
  editor.updateProject(arranged.project, '安排动作');
  await sync();
  const selectedIds = completionSourceAssetIds(capture().project, choice);
  expect(selectedIds).toEqual([asset.id]);
  const backup = path.join(directory, 'original.png');
  await writeFile(backup, await readFile(path.join(root, asset.relativePath)));
  await rm(path.join(root, asset.relativePath));
  const healthRequest = { projectRoot: root, projectId: prep.id, openInstanceId: capture().openInstanceId, assetIds: selectedIds };
  const check = () => completion.health(healthRequest);
  expect(await check()).toEqual({ ok: true, health: { [asset.id]: 'missing' } });
  expect(capture().project.shots[0]?.creativeIntents?.map(intent => intent.id)).toEqual([arranged.intentId]);
  const { executeVerifiedCreativeIntentBinding } = await import('../../src/renderer/shell/desktopAutomationCreativeIntent');
  editorProjectStore.open(root, capture().project);
  const sessionId = randomUUID();
  const session = { sessionId, projectId: prep.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  vi.stubGlobal('window', { pandaStage: { assets: { genesisHealth: check } } });
  const dispatch = (name: 'arrangement.plan' | 'arrangement.apply') => executeVerifiedCreativeIntentBinding({
    requestId: randomUUID(), sessionId, appVersion: 'test', deadlineMs: Date.now() + 10_000,
    command: name === 'arrangement.plan' ? { name, session, shotId, intentId: arranged.intentId, source }
      : { name, session, shotId, intentId: arranged.intentId, source, expectedRevision: editorProjectStore.getSnapshot()!.revision },
  }, () => true, () => false);
  expect(await dispatch('arrangement.plan')).toMatchObject({ ok: false, message: expect.stringContaining('动作所需素材') });
  expect(await dispatch('arrangement.apply')).toMatchObject({ ok: false, message: expect.stringContaining('待绑定安排保留') });
  expect(editorProjectStore.getSnapshot()?.project.shots[0]?.creativeIntents).toHaveLength(1);
  const restored = await controller.startAppearance({ ...capture(), assetId: asset.id, operationId: randomUUID() }, sync,
    request => completion.restore(request, async () => [{ sourcePath: backup, declaredMimeType: 'image/png' }]), '恢复原画');
  if (!restored.ok) throw new Error(restored.message);
  expect(await check()).toEqual({ ok: true, health: { [asset.id]: 'ready' } });
  expect(await dispatch('arrangement.apply')).toMatchObject({ ok: true, data: { changed: true, intentId: arranged.intentId } });
  expect(editorProjectStore.getSnapshot()?.project.shots[0]?.creativeIntents).toBeUndefined();
  const plan = planCreativeIntentBinding(capture().project, shotId, arranged.intentId, source);
  expect(plan.mediaAssetIds).toEqual([asset.id]);
  editor.updateProject(plan.result, '确认绑定');
  const frame = evaluateExportShotAtTime(plan.result, plan.result.shots[0]!, 400);
  expect(frame.layers.find(item => item.id === layerId)?.characterAction?.animationId).toBe(prefab.id);
  expect(editor.undo()).toBe(true);
  expect(capture().project.shots[0]?.creativeIntents?.map(intent => intent.id)).toEqual([arranged.intentId]);
});
