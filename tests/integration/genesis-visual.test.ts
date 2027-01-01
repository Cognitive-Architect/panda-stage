import { simulateImages } from '../../src/main/services/supplement-images';
import { simulationAccount, supplementBalance } from '../../src/main/services/supplement-quota';
import type { SupplementGateway } from '../../src/main/services/SupplementOrderService';
import { SupplementOrderCommand, type SupplementGrant, type SupplementJob } from '../../src/shared/supplement-order-api';
import { pasteSupplement } from '../../src/main/services/supplement-candidates';
import { resolveActiveSkinIdAtTime } from '../../src/domain/selectors/layerCharacterAppearance';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import type { SupplementPiece, SupplementBrief } from '../../src/shared/part-supplement-api';
import { prepareSupplementPixels } from '../../src/main/services/supplement-materials';
import { shotStore } from '../../src/renderer/stores/shotStore';
import * as windowsVolume from '../../src/main/services/windows-volume';
import * as fsPromises from 'node:fs/promises';
import { decodePngBufferToRgba, encodeRgbaToPngBuffer } from '../../src/main/services/autorig/RgbaImageCodec';
import { bindEffectCue } from '../../src/domain/services/EffectCueService';
import { readImageSourceEvidence, recordPartSourceEvidence } from '../../src/domain/services/PartSourceEvidenceService';
import { executeGenesisVisualCommand } from '../../src/renderer/shell/desktopAutomationVisual';
import { DesktopAutomationRendererRequestSchema, DesktopAutomationResultSchema } from '../../src/shared/desktop-automation-api';
import { createHash, randomUUID } from 'node:crypto';
import { applyPresetEvents, CharacterMotionService, createPresetEvents, ProjectSchema, CharacterService } from '../../src/domain';
import { commitGenesisActor } from '../../src/main/services/GenesisActorCreation';
import { GenesisCompletionService } from '../../src/main/services/GenesisCompletionService';
import { genesisExportSummary, listGenesisCompletion, planGenesisCompletion } from '../../src/domain/services/GenesisCompletionService';
import { editCreativeIntent } from '../../src/domain/services/CreativeIntentService';
import { mkdtemp, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { LayerService, ShotService, evaluateShotAtTime, resolveLayerVisualParts, CharacterPartAttachmentEventService } from '../../src/domain';
import { CharacterPartInstanceService } from '../../src/domain/services/CharacterPartInstanceService';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { GenesisVisualService } from '../../src/main/services/GenesisVisualService';
import * as recolorRaster from '../../src/main/services/skin-recolor-raster';
import { ProjectService } from '../../src/main/services/ProjectService';
import { AssetImportService } from '../../src/main/services/AssetImportService';
import { AutosaveService } from '../../src/main/services/AutosaveService';
import { RecoveryService } from '../../src/main/services/RecoveryService';
import { GenesisActorCreationController } from '../../src/renderer/features/characters/createGenesisActor';
import { EditorProjectStore, editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import type { GenesisVisualEdit, GenesisVisualPlanRequest, GenesisVisualPlanResponse } from '../../src/shared/genesis-visual-api';
import { SupplementShelfRequestSchema } from '../../src/shared/genesis-visual-api';
import { renderGenesisVisual } from '../../src/main/services/genesis-actor-art';

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, open: vi.fn(actual.open), readFile: vi.fn(actual.readFile) };
});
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
  const options: ConstructorParameters<typeof GenesisVisualService>[0] = { projects, importer, getSnapshot, userData: directory, getSavedProject: () => autosave.getSavedProjectForRoot(root),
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
  return { directory, root, projects, editor, autosave, options, visual, completion, controller, shotId, capture, sync, plan, commit, createRole };
}

async function toneWorkspace() {
  const w = await workspace();
  const { root, editor, shotId, capture, sync } = w;
  const bytes = encodeRgbaToPngBuffer({ width: 2, height: 2,
    data: new Uint8ClampedArray([255, 255, 255, 255, 0, 0, 0, 255, 128, 128, 128, 127, 0, 0, 0, 0]) });
  const id = randomUUID(), relativePath = 'assets/expression.png';
  const version = createHash('sha256').update(bytes).digest('hex');
  await writeFile(path.join(root, relativePath), bytes);
  const asset = { id, name: '白底', relativePath, sha256: version, mimeType: 'image/png',
    width: 2, height: 2, kind: 'image', usage: 'character', keywords: [] };
  let project = ProjectSchema.parse({ ...capture().project, assets: [asset] });
  const service = new CharacterService();
  for (const [i, name] of ['站', '坐', '另一人'].entries()) {
    project = service.createComposite(project, {
      name, bodyAssetId: id, mouthOpenAssetId: id, expressions: [{ name: '笑', assetId: id }],
      facePlacement: { offsetX: 4, offsetY: i * 20, scale: 1 + i, flipX: false, rotationDeg: 0 },
    });
  }
  const [standing, sitting] = project.characters;
  const expressionId = standing!.expressions![0]!.id;
  project = service.setExpressionFlipX(project, standing!.id, expressionId, true);
  const { project: ready, layer } = new LayerService().createFromAsset(project, shotId, {
    version: 2, type: 'character-expression', characterId: standing!.id, assetId: id, expressionId, position: { x: 50, y: 45 },
  });
  editor.updateProject(ready, '站坐两姿与共用原图的另一人');
  await sync();
  const edit = { kind: 'expression-tone' as const, shotId, layerId: layer.id, color: '#fae2da', alsoCharacterIds: [sitting!.id] };
  return { ...w, edit, before: capture().project, asset, bytes };
}

it('previews one shade for shared face art, commits the selected poses only and undoes in one step', async () => {
  const { root, plan, before, capture, edit, asset, visual, controller, sync, editor, projects, bytes } = await toneWorkspace();
  const candidate = await plan(edit);
  expect(capture().project).toBe(before);
  expect(await readdir(path.join(root, 'assets'))).toEqual(['expression.png']);
  const preview = candidate.project.assets.at(-1)!;
  const read = visual.readCandidateImage({ projectRoot: root, assetId: preview.id, sha256: preview.sha256! });
  if (!read?.ok || read.status !== 'ready') throw new Error('Missing candidate');
  const pixels = decodePngBufferToRgba(Buffer.from(read.bytes));
  expect([...pixels.data]).toEqual([250, 226, 218, 255, 0, 0, 0, 255, 125, 113, 109, 127, 0, 0, 0, 0]);
  const committed = await controller.startVisual(candidate.request, sync, request => visual.commit(request));
  if (!committed.ok) throw new Error(committed.message);
  const project = capture().project;
  expect(project.assets).toHaveLength(2);
  const image = project.assets.at(-1)!;
  for (const index of [0, 1]) {
    expect(project.characters[index]).toEqual({ ...before.characters[index], baseAssetId: image.id,
      expressions: [{ ...before.characters[index]!.expressions![0], assetId: image.id }] });
  }
  expect(project.characters[2]).toEqual(before.characters[2]);
  expect(project.shots).toEqual(before.shots);
  expect((await projects.open(root)).project.characters).toEqual(project.characters);
  expect(await readFile(path.join(root, asset.relativePath))).toEqual(bytes);
  expect(editor.undo()).toBe(true);
  expect(capture().project).toEqual(before);
  expect(editor.redo()).toBe(true);
  expect(capture().project.characters).toEqual(project.characters);
});

it('uses the same saved expression across separate edits and verifies it again on save', async () => {
  const { root, plan, commit, capture, visual, controller, sync, edit } = await toneWorkspace();
  await commit({ ...edit, alsoCharacterIds: [] });
  const first = capture().project.assets.at(-1)!;
  const shade = vi.spyOn(recolorRaster, 'shadeExpressionPixels');
  const candidate = await plan(edit);
  const redraws = shade.mock.calls.length;
  shade.mockRestore();
  expect(redraws).toBe(0);
  expect(candidate.note).toContain('1 个角色');
  expect(candidate.project.assets).toHaveLength(2);
  expect(candidate.project.characters[1]!.expressions![0]!.assetId).toBe(first.id);
  await commit(edit);
  expect(capture().project.assets).toHaveLength(2);
  await commit({ ...edit, color: '#ffffff' });
  const next = await plan(edit);
  const before = capture().project;
  await writeFile(path.join(root, first.relativePath), 'missing');
  const stale = await controller.startVisual(next.request, sync, request => visual.commit(request));
  expect(stale.ok).toBe(false);
  expect(capture().project).toEqual(before);
  const repaired = await commit(edit);
  expect(repaired.project.characters[0]!.expressions![0]!.assetId).not.toBe(first.id);
});

it('reports oversized faces and respects the original drawing restrictions on reuse', async () => {
  const { plan, commit, edit, asset, editor, sync, capture } = await toneWorkspace();
  await commit({ ...edit, alsoCharacterIds: [] });
  const before = capture().project;
  editor.editProject(project => recordPartSourceEvidence(project, asset.id, asset.sha256,
    { use: 'adaptation', decision: 'restricted', basis: '禁止改编' }));
  await sync();
  await expect(plan(edit)).rejects.toThrow('限制改编');
  editor.updateProject({ ...before, assets: before.assets.map(a =>
    a.id === asset.id && a.kind === 'image' ? { ...a, width: 4096, height: 4096 } : a) }, '大幅正脸');
  await sync();
  await expect(plan(edit)).rejects.toThrow('请缩小');
});

it('retints from the original, rejects stale sources and restores the original without creating more images', async () => {
  const { root, visual, edit, asset, capture, commit, sync, plan, controller } = await toneWorkspace();
  await commit(edit);
  const second = { ...edit, color: '#3388cc', alsoCharacterIds: [] };
  const next = await plan(second);
  const source = next.project.assets.at(-1)!;
  const read = visual.readCandidateImage({ projectRoot: root, assetId: source.id, sha256: source.sha256! });
  if (!read?.ok || read.status !== 'ready') throw new Error('Missing retint');
  expect([...decodePngBufferToRgba(Buffer.from(read.bytes)).data.slice(0, 4)]).toEqual([51, 136, 204, 255]);
  expect(source.kind === 'image' && source.derivedSource?.sourceAssetId).toBe(asset.id);
  await commit(second);
  const count = capture().project.assets.length;
  const restored = await commit({ ...edit, color: '#ffffff' });
  expect(restored.project.assets).toHaveLength(count);
  expect(restored.project.characters.map(c => c.expressions?.[0]?.assetId)).toEqual([asset.id, asset.id, asset.id]);
  const before = capture().project;
  const pending = await plan(edit);
  await writeFile(path.join(root, asset.relativePath), 'changed');
  const stale = await controller.startVisual(pending.request, sync, request => visual.commit(request));
  expect(stale.ok).toBe(false);
  expect(capture().project).toEqual(before);
});

it('creates real native and deliberately unfinished visuals with read-only preview, actual files, and one history entry', async () => {
  const { root, projects, editor, autosave, visual, shotId, capture, plan, commit } = await workspace();
  const input = capture().project;
  const preview = await plan({ kind: 'create', shotId, art: { style: 'solid', color: '#ee8800' }, placeholder: false });
  const candidate = preview.project.assets[0]!;
  const lookup = vi.spyOn(autosave, 'getProjectSnapshot');
  expect(visual.readCandidateImage({ projectRoot: root, assetId: randomUUID(), sha256: candidate.sha256! })).toBeUndefined();
  expect(lookup).not.toHaveBeenCalled();
  lookup.mockRestore();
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

it('cuts a local table from the verified managed background, protects the live scene, and reports external scope without sending (#1860)', async () => {
  const { root, projects, editor, visual, shotId, capture, sync, plan, commit, createRole } = await workspace();
  const initial = await commit({ kind: 'create', shotId, art: { style: 'solid', color: '#eeeeee' }, placeholder: false });
  const background = initial.project.shots[0]!.layers.find(row => row.id === initial.visualLayerId)!;
  if (background.source.kind !== 'asset') throw new Error('Expected native background');
  const sourceId = background.source.assetId;
  const original = initial.project.assets.find(row => row.id === sourceId)!;
  const crop = { x: 50, y: 80, width: 42, height: 28 };
  const picture = decodePngBufferToRgba(await readFile(path.join(root, original.relativePath)));
  const decoyRepair = encodeRgbaToPngBuffer(picture);
  const decoyPixels = new Uint8ClampedArray(crop.width * crop.height * 4);
  for (let i = 0; i < decoyPixels.length; i += 4) decoyPixels.set([211, 19, 77, 255], i);
  const decoyProp = encodeRgbaToPngBuffer({ width: crop.width, height: crop.height, data: decoyPixels });
  const foreignAssets = await Promise.all([decoyProp, decoyRepair].map(async (bytes, index) => {
    const id = randomUUID(), relativePath = `assets/foreign-${index}.png`;
    const decoded = decodePngBufferToRgba(bytes), sha256 = createHash('sha256').update(bytes).digest('hex');
    await writeFile(path.join(root, relativePath), bytes);
    return { id, kind: 'image' as const, name: '外部独立来历 ' + index, width: decoded.width, height: decoded.height, relativePath,
      mimeType: 'image/png', usage: 'uncategorized' as const, keywords: [], sha256,
      importedImageOrigin: { projectId: randomUUID(), assetId: randomUUID(), version: sha256 } };
  }));
  for (let y = crop.y; y < crop.y + crop.height; y++) for (let x = crop.x; x < crop.x + crop.width; x++)
    picture.data.set([211, 19, 77, 255], 4 * (y * picture.width + x));
  const bytes = encodeRgbaToPngBuffer(picture), sourceVersion = createHash('sha256').update(bytes).digest('hex');
  await writeFile(path.join(root, original.relativePath), bytes);
  editor.editProject(project => {
    let next = { ...project, assets: [...project.assets.map(asset => asset.id === sourceId ? { ...asset, sha256: sourceVersion } : asset), ...foreignAssets] };
    for (const asset of foreignAssets) {
      next = recordPartSourceEvidence(next, asset.id, asset.sha256,
        { use: 'external-distribution', decision: 'allowed', basis: '只有这张独立原件可外用（夹具）' });
      next = new CharacterService().create(next, { name: '保留的表情 ' + asset.id, expressions: [{ name: '默认', assetId: asset.id }] });
    }
    return next;
  });
  await sync();
  await createRole();
  const actor = capture().project.characters.find(row => row.mode === 'adaptive-parts');
  if (!actor) throw new Error('Expected editable actor');
  const layers = new LayerService();
  const body = layers.createFromAdaptiveCharacter(capture().project, shotId, actor.id, { x: 520, y: 610 });
  const moved = applyPresetEvents(body.project, shotId, createPresetEvents(body.project, shotId, body.layer.id, 'move-to',
    { startMs: 0, durationMs: 300, targetX: 575, targetY: 610 }));
  const arm = actor.parts.find(part => /手|臂|arm/iu.test(part.displayName ?? '')) ?? actor.parts.at(-1)!;
  const acted = new CharacterMotionService().apply(moved, { shotId, layerId: body.layer.id, partId: arm.partId,
    timeMs: 250, autoKey: true, actionEdit: null }, { 'transform.rotationDeg': 22 });
  const impactId = randomUUID(), impactAsset = randomUUID(), marker = randomUUID();
  const wav = Buffer.alloc(1644);
  wav.write('RIFF'); wav.writeUInt32LE(1636, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36);
  wav.writeUInt32LE(1600, 40); wav.writeInt16LE(123, 44);
  await writeFile(path.join(root, 'assets/table-impact.wav'), wav);
  const recorded = ProjectSchema.parse({ ...acted, assets: [...acted.assets, { id: impactAsset, name: '拍桌原声', kind: 'audio',
    relativePath: 'assets/table-impact.wav', mimeType: 'audio/wav', sha256: createHash('sha256').update(wav).digest('hex'), durationMs: 100 }],
    shots: acted.shots.map(row => ({ ...row, timelineMarkers: [{ id: marker, name: '拍桌', timeMs: 250 }], audioClips: [
      { id: impactId, name: '拍桌', role: 'sfx', assetId: impactAsset, startMs: 250, endMs: 350, offsetMs: 0, volume: 1 },
    ] })) });
  const cue = bindEffectCue(recorded, shotId, { name: '拍桌', driver: { kind: 'marker', id: marker }, layerIds: [], eventIds: [],
    audioClipIds: [impactId] }).project;
  editor.updateProject(cue, '原演员表演和拍桌原声');
  await sync();
  const base = capture().project;
  const edit = { kind: 'prop-cutout', shotId, backgroundLayerId: background.id, sourceVersion, crop,
    foreground: { kind: 'crop' }, repair: { kind: 'color-fill', color: '#eeeeee' },
  } as const;
  for (const forced of [
    { ...edit, foreground: { kind: 'imported' as const, assetId: foreignAssets[0]!.id } },
    { ...edit, repair: { kind: 'clean-plate' as const, assetId: foreignAssets[1]!.id } },
  ]) expect(await visual.plan({ ...capture(), edit: forced })).toMatchObject({ ok: false, message: expect.stringContaining('表情') });
  for (const treatment of [{ opacity: 0.5 }, { visualEffects: {
    blend: 'normal' as const, blur: 2, glow: { radius: 0, color: '#ffffff' }, outline: { radius: 0, color: '#000000' }, feather: 0,
  } }]) {
    const changed = ProjectSchema.parse({ ...base, shots: base.shots.map(shot => ({ ...shot, layers: shot.layers.map(
      row => row.id === background.id ? { ...row, ...treatment } : row),
    })) });
    expect(await visual.plan({ ...capture(), project: changed, edit })).toMatchObject({
      ok: false, message: expect.stringContaining('静态不透明原图'),
    });
  }
  const disk = await readFile(path.join(root, 'project.json'));
  const files = await readdir(path.join(root, 'assets'));
  // Close a preview without applying it. Both staged pictures are read-only
  // and the original disk, editor revision, actor key and source are unchanged.
  const canceled = await plan(edit);
  const canceledProp = canceled.project.shots[0]!.layers.find(row => row.id === canceled.layerId)!;
  expect(canceledProp.localProp).toMatchObject({ sourceAssetId: sourceId, sourceVersion, crop });
  expect(capture().project).toBe(base);
  expect(await readFile(path.join(root, 'project.json'))).toEqual(disk);
  expect(await readdir(path.join(root, 'assets'))).toEqual(files);
  const approved = await commit(edit);
  const next = (await projects.openReadOnly(root)).project;
  const scene = next.shots[0]!, layer = scene.layers.find(row => row.id === approved.visualLayerId)!;
  expect(scene.timelineEvents).toEqual(base.shots[0]!.timelineEvents);
  expect(scene.audioClips).toEqual(base.shots[0]!.audioClips);
  expect(scene.effectCues).toEqual(base.shots[0]!.effectCues);
  expect(await readFile(path.join(root, 'assets/table-impact.wav'))).toEqual(wav);
  expect(scene.layers.find(row => row.id === body.layer.id)?.shotMotion).toEqual(base.shots[0]!.layers.find(row => row.id === body.layer.id)?.shotMotion);
  const assetOn = (project: typeof next, layerId: string) => {
    const source = project.shots[0]!.layers.find(row => row.id === layerId)?.source;
    if (source?.kind !== 'asset') throw new Error('Expected asset layer');
    return project.assets.find(row => row.id === source.assetId)!;
  };
  const pixel = (image: typeof picture, x: number, y: number) => [...image.data.subarray((y * image.width + x) * 4, (y * image.width + x) * 4 + 4)];
  const prop = assetOn(next, layer.id), fix = assetOn(next, background.id);
  expect([prop.sha256, fix.sha256]).toEqual(foreignAssets.map(asset => asset.sha256));
  expect([prop.id, fix.id]).not.toEqual(foreignAssets.map(asset => asset.id));
  for (const current of [prop, fix]) {
    expect(foreignAssets.some(asset => asset.id === current.id)).toBe(false);
    expect(readImageSourceEvidence(next, current.id, 'external-distribution')).toMatchObject({ status: 'unknown' });
  }
  const cropped = decodePngBufferToRgba(await readFile(path.join(root, prop.relativePath)));
  const patched = decodePngBufferToRgba(await readFile(path.join(root, fix.relativePath)));
  expect(cropped).toMatchObject({ width: crop.width, height: crop.height });
  expect(pixel(cropped, 0, 0)).toEqual([211, 19, 77, 255]);
  expect(pixel(patched, crop.x, crop.y)).toEqual([238, 238, 238, 255]);
  expect(pixel(patched, 1, 1)).toEqual(pixel(picture, 1, 1));
  expect(await readFile(path.join(root, original.relativePath))).toEqual(bytes);
  const flipped = applyPresetEvents(next, shotId, createPresetEvents(next, shotId, layer.id, 'move-to',
    { startMs: 250, durationMs: 400, targetX: layer.x + 80, targetY: layer.y - 30 }));
  editor.updateProject(flipped, '掀起桌子');
  await sync();
  const motion = capture().project.shots[0]!.timelineEvents;
  const manual = await commit({ kind: 'replace', shotId, layerId: layer.id, assetId: sourceId });
  expect(manual.project.shots[0]!.timelineEvents).toEqual(motion);
  const fallback = await commit({ kind: 'prop-placeholder', shotId, layerId: layer.id, color: '#777777' });
  expect(fallback.project.shots[0]!.timelineEvents).toEqual(motion);
  expect(fallback.project.shots[0]!.layers.find(row => row.id === layer.id)).toMatchObject({
    localProp: { sourceAssetId: sourceId, sourceVersion, crop }, visualPlaceholder: true, x: layer.x, y: layer.y,
  });
  const external = { kind: 'prop-external-review', shotId, backgroundLayerId: background.id, propLayerId: layer.id, sourceVersion, crop,
    bounds: { allowedCrop: crop, currency: 'CNY', maxCostMinor: 500, maxAttempts: 1 },
    requested: { currency: 'CNY', costMinor: 450, attempts: 1 },
  } as const;
  const denied = await plan(external);
  expect(denied.externalReview).toMatchObject({ status: 'permission-required', called: false });
  expect(await visual.commit(denied.request)).toMatchObject({ ok: false });
  editor.editProject(project => recordPartSourceEvidence(project, sourceId, sourceVersion,
    { decision: 'allowed', use: 'external-distribution', basis: '夹具：仅批准圈定原图局部' }));
  await sync();
  expect((await plan({ ...external, requested: { ...external.requested, attempts: 2 } })).externalReview)
    .toMatchObject({ status: 'scope-exceeded', called: false });
  const beforeExternal = await readFile(path.join(root, 'project.json'));
  editorProjectStore.open(root, capture().project);
  try {
    const sessionId = randomUUID();
    const reply = await executeGenesisVisualCommand(DesktopAutomationRendererRequestSchema.parse({
      appVersion: 'test', requestId: randomUUID(), sessionId, deadlineMs: Date.now() + 5000,
      command: { name: 'visual.plan', session: { sessionId, projectId: next.id, instanceId: editorProjectStore.getProjectInstanceId() }, edit: external },
    }), { planVisual: (request: GenesisVisualPlanRequest) => visual.plan({ ...capture(), edit: request.edit }),
      commitVisual: () => { throw new Error('external report cannot commit'); } } as never, () => true);
    expect(reply).toMatchObject({ ok: true, data: { externalReview: { status: 'unavailable', called: false, approvedRange: crop } } });
    if (reply.ok) expect(reply.data.token).toBeUndefined();
  } finally { editorProjectStore.clear(); }
  expect(await readFile(path.join(root, 'project.json'))).toEqual(beforeExternal);
});

it('recolors only a selected garment across native poses, preserves private overrides, and publishes a new skin while old shots reopen unchanged', async () => {
  const { root, directory, projects, editor, visual, controller, shotId, capture, sync, plan, createRole } = await workspace();
  await createRole();
  const actor = capture().project.characters.find(row => row.mode === 'adaptive-parts')!;
  const service = new LayerService();
  const body = service.createFromAdaptiveCharacter(capture().project, shotId, actor.id, { x: 420, y: 460 });
  const { skinRecolorParts, previewRecoloredSkin } = await import('../../src/domain/services/CharacterSkinRecolorService');
  const { resolveLayerCharacter, resolveCharacterPartVisualSource, resolveLayerVisualParts } = await import('../../src/domain');
  const options = skinRecolorParts(body.project, shotId, body.layer.id, null);
  const chosen = options.find(row => /臂|手|arm/iu.test(row.part.displayName ?? '')) ?? options[0]!;
  expect(chosen).toBeDefined();
  const data = new Uint8ClampedArray(chosen.asset.width*chosen.asset.height*4);
  for(let i=0;i<data.length;i+=4)data.set([128,0,0,255],i);
  const original = encodeRgbaToPngBuffer({width:chosen.asset.width,height:chosen.asset.height,data});
  const sha256=createHash('sha256').update(original).digest('hex');
  await writeFile(path.join(root,chosen.asset.relativePath),original);
  let authored=ProjectSchema.parse({...body.project,assets:body.project.assets.map(asset=>asset.id===chosen.asset.id?{...asset,sha256}:asset)});
  const motion=new CharacterMotionService();
  authored=motion.apply(authored,{shotId,layerId:body.layer.id,partId:chosen.part.partId,timeMs:500,autoKey:true,actionEdit:null},{'transform.rotationDeg':35});
  authored=motion.apply(authored,{shotId,layerId:body.layer.id,partId:chosen.part.partId,timeMs:1000,autoKey:true,actionEdit:null},{'transform.rotationDeg':80});
  const second=service.createFromAdaptiveCharacter(authored,shotId,actor.id,{x:650,y:460});
  authored=ProjectSchema.parse({...second.project,shots:second.project.shots.map(shot=>({...shot,layers:shot.layers.map(layer=>
    layer.id===second.layer.id?{...layer,characterAppearance:{partImages:{[chosen.part.partId]:chosen.visual}}}:layer)}))});
  editor.updateProject(authored,'三个姿势及局部例外');
  await sync();
  const before=capture().project;
  const files=await readdir(path.join(root,'assets'));
  const edit:GenesisVisualEdit={kind:'skin-recolor',shotId,layerId:body.layer.id,sourceSkinId:null,skinName:'新蓝服',
    parts:[{partId:chosen.part.partId,sourceAssetId:chosen.asset.id,sourceSha256:sha256,
      operation:{kind:'recolor',crop:{x:0,y:0,width:1,height:1},sourceColor:'#ff0000',targetColor:'#0000ff',tolerance:5}}]};
  expect(await visual.plan({...capture(),edit:{...edit,parts:[{...edit.parts[0]!,sourceSha256:'a'.repeat(64)}]}})).toMatchObject({ok:false});
  const preview=await plan(edit);
  expect(preview.project.shots).toEqual(before.shots);
  expect(await readdir(path.join(root,'assets'))).toEqual(files);
  const candidate=preview.project.characters.find(row=>row.id===actor.id);
  if(candidate?.mode!=='adaptive-parts')throw new Error('candidate missing');
  const skin=candidate.skins?.find(row=>row.id===preview.skinId);
  if(!skin)throw new Error('candidate skin missing');
  const asset=preview.project.assets.find(row=>row.id===skin.partImages?.[chosen.part.partId]?.assetId)!;
  const bytes=visual.readCandidateImage({projectRoot:root,assetId:asset.id,sha256:asset.sha256!});
  if(!bytes?.ok)throw new Error('candidate PNG missing');
  const pixels=decodePngBufferToRgba(Buffer.from(bytes.bytes));
  expect([...pixels.data.slice(0,8)]).toEqual([0,0,128,255,128,0,0,255]);
  const transforms: unknown[]=[];
  for(const time of [0,500,1000]){
    const trial=previewRecoloredSkin(preview.project,shotId,body.layer.id,time,null,skin.id);
    const trialShot=trial.shots.find(row=>row.id===shotId)!;
    const trialLayer=trialShot.layers.find(row=>row.id===body.layer.id)!;
    const trialCharacter=resolveLayerCharacter(trial,trialLayer);
    if(trialCharacter?.mode!=='adaptive-parts')throw new Error('trial character missing');
    expect(resolveCharacterPartVisualSource(trialCharacter.parts.find(row=>row.partId===chosen.part.partId)!)).toMatchObject({assetId:asset.id});
    expect(trialShot.timelineEvents).toEqual(before.shots[0]!.timelineEvents);
    const candidateFrame=evaluateExportShotAtTime(trial,trialShot,time).layers.find(row=>row.id===body.layer.id)!;
    const originalShot=before.shots.find(row=>row.id===shotId)!;
    const originalFrame=evaluateExportShotAtTime(before,originalShot,time).layers.find(row=>row.id===body.layer.id)!;
    const trialParts=resolveLayerVisualParts(trial,trialShot,candidateFrame,time).parts;
    const originalParts=resolveLayerVisualParts(before,originalShot,originalFrame,time).parts;
    const trialPart=trialParts.find(part=>part.partId.endsWith(chosen.part.partId))!;
    const originalPart=originalParts.find(part=>part.partId.endsWith(chosen.part.partId))!;
    expect(trialPart).toBeDefined();
    expect(trialPart.imageTransform).toEqual(originalPart.imageTransform);
    expect(trialParts.filter(part=>part!==trialPart)).toEqual(originalParts.filter(part=>part!==originalPart));
    transforms.push(trialPart.imageTransform);

  }
  expect(transforms[0]).not.toEqual(transforms[2]);
  const exceptionTrial=previewRecoloredSkin(preview.project,shotId,second.layer.id,500,null,skin.id);
  const exceptionLayer=exceptionTrial.shots[0]!.layers.find(row=>row.id===second.layer.id)!;
  const exceptionCharacter=resolveLayerCharacter(exceptionTrial,exceptionLayer);
  if(exceptionCharacter?.mode!=='adaptive-parts')throw new Error('exception missing');
  expect(resolveCharacterPartVisualSource(exceptionCharacter.parts.find(row=>row.partId===chosen.part.partId)!)).toEqual(chosen.visual);
  const result=await controller.startVisual(preview.request,sync,next=>visual.commit(next));
  expect(result.ok).toBe(true);
  const saved=(await projects.open(root)).project;
  expect(saved.shots).toEqual(before.shots);
  const savedActor=saved.characters.find(row=>row.id===actor.id);
  if(savedActor?.mode!=='adaptive-parts')throw new Error('saved actor missing');
  expect(savedActor.defaultSkinId).toEqual(actor.defaultSkinId);
  expect(savedActor.parts).toEqual(actor.parts);
  expect(savedActor.skins?.find(row=>row.id===skin.id)?.name).toBe('新蓝服');
  expect(await readFile(path.join(root,chosen.asset.relativePath))).toEqual(original);
  const { LocalResourceLibraryService }=await import('../../src/main/services/LocalResourceLibraryService');
  const library=new LocalResourceLibraryService(projects);
  const catalog=path.join(directory,'library');
  await mkdir(catalog);
  const published=await library.publishResource({libraryDirectory:catalog,sourceProjectRoot:root,resource:{kind:'character-skin',id:skin.id}});
  expect(published.entry.id).toBeTruthy();
  expect((await projects.open(root)).project.shots).toEqual(before.shots);
  const savedAsset=saved.assets.find(row=>row.id===savedActor.skins?.find(row=>row.id===skin.id)?.partImages?.[chosen.part.partId]?.assetId);
  if(!savedAsset?.sha256)throw new Error('saved cuff bitmap missing');
  expect(savedAsset.kind === 'image' && savedAsset.derivedSource?.skinRecolor).toMatchObject({
    sourceSha256: sha256, crop: {x:0,y:0,width:1,height:1}, sourceColor:'#ff0000',targetColor:'#0000ff',tolerance:5});
  const firstBytes = await readFile(path.join(root,savedAsset.relativePath));
  const recolorAgain: GenesisVisualEdit={...edit,sourceSkinId:skin.id,skinName:'第二步绿袖',parts:[{...edit.parts[0]!,
    sourceAssetId:savedAsset.id,sourceSha256:savedAsset.sha256,operation:{kind:'recolor',
      crop:{x:0,y:0,width:1,height:1}, sourceColor:'#0000ff',targetColor:'#00ff00',tolerance:5}}]};
  const green=await plan(recolorAgain);
  expect((await controller.startVisual(green.request,sync,next=>visual.commit(next))).ok).toBe(true);
  const multi=(await projects.open(root)).project;
  const multiActor=multi.characters.find(row=>row.id===actor.id);
  if(multiActor?.mode!=='adaptive-parts')throw new Error('multi step actor missing');
  const greenId=multiActor.skins?.find(row=>row.id===green.skinId)?.partImages?.[chosen.part.partId]?.assetId;
  if(!greenId)throw new Error('green derivative missing');
  const {traceImageDerivation} = await import('../../src/domain/services/PartSourceEvidenceService');
  const trace=traceImageDerivation(multi,greenId,'project-use');
  expect(trace.chain.map(row=>row.assetId)).toEqual([greenId,savedAsset.id,chosen.asset.id]);
  expect(trace.chain.map(row=>row.parentLink)).toEqual(['recorded-version-matches','recorded-version-matches',undefined]);
  expect(trace.chain[0]?.derivedSource?.skinRecolor?.targetColor).toBe('#00ff00');
  expect(await readFile(path.join(root,savedAsset.relativePath))).toEqual(firstBytes);
  expect(await readFile(path.join(root,chosen.asset.relativePath))).toEqual(original);
  expect(multi.shots).toEqual(before.shots);
  const replacement:GenesisVisualEdit={...edit,skinName:'袖口补件',parts:[{...edit.parts[0]!,operation:{
    kind:'replace',assetId:savedAsset.id,sha256:savedAsset.sha256}}]};
  const cuff=await plan(replacement);
  const cuffActor=cuff.project.characters.find(row=>row.id===actor.id);
  if(cuffActor?.mode!=='adaptive-parts')throw new Error('cuff preview missing');
  expect(cuffActor.skins?.find(row=>row.id===cuff.skinId)?.partImages?.[chosen.part.partId]).toEqual({...chosen.visual,assetId:savedAsset.id});
  expect(cuff.project.shots).toEqual(before.shots);
  expect((await controller.startVisual(cuff.request,sync,next=>visual.commit(next))).ok).toBe(true);
  expect((await projects.open(root)).project.shots).toEqual(before.shots);
  // The same pixels from an explicitly restricted original must not
  // deduplicate to the earlier unrestricted output, or lose the restriction
  // when publishing just the named skin (which omits the original image).
  editor.editProject(project=>recordPartSourceEvidence(project,chosen.asset.id,sha256,
    {use:'external-distribution',decision:'restricted',basis:'原作者只允许工程内使用',conditions:'禁止转交'}));
  await sync();
  const restricted=await plan({...edit,skinName:'受限衍生衣服'});
  expect((await controller.startVisual(restricted.request,sync,next=>visual.commit(next))).ok).toBe(true);
  const restrictedSaved=(await projects.open(root)).project;
  const restrictedActor=restrictedSaved.characters.find(row=>row.id===actor.id);
  if(restrictedActor?.mode!=='adaptive-parts')throw new Error('restricted actor missing');
  const restrictedAssetId=restrictedActor.skins?.find(row=>row.id===restricted.skinId)?.partImages?.[chosen.part.partId]?.assetId;
  expect(restrictedAssetId).toBeTruthy();
  expect(restrictedAssetId).not.toBe(savedAsset.id);
  expect(readImageSourceEvidence(restrictedSaved,restrictedAssetId!,'external-distribution')).toMatchObject({status:'restricted'});
  expect(readImageSourceEvidence(restrictedSaved,restrictedAssetId!,'adaptation')).toMatchObject({status:'unknown'});
  await expect(library.publishResource({libraryDirectory:catalog,sourceProjectRoot:root,resource:{kind:'character-skin',id:restricted.skinId!}})).rejects.toThrow('限制转交');
  editor.editProject(project=>recordPartSourceEvidence(project,chosen.asset.id,sha256,
    {use:'adaptation',decision:'restricted',basis:'禁止改编'}));
  await sync();
  expect(await visual.plan({...capture(),edit})).toMatchObject({ok:false,message:expect.stringContaining('限制改编')});
  expect((await projects.open(root)).project.shots).toEqual(before.shots);
});

it('replaces a missing sleeve PNG in a new skin without needing its old pixels, while guarding both source and replacement versions', async () => {
  const { root, projects, editor, visual, controller, shotId, capture, sync, plan, createRole } = await workspace();
  await createRole();
  const actor = capture().project.characters.find(row => row.mode === 'adaptive-parts')!;
  const body = new LayerService().createFromAdaptiveCharacter(capture().project, shotId, actor.id, { x: 420, y: 460 });
  const { skinRecolorParts } = await import('../../src/domain/services/CharacterSkinRecolorService');
  const chosen = skinRecolorParts(body.project, shotId, body.layer.id, null).find(row => /臂|手|arm/iu.test(row.part.displayName ?? ''))!;
  expect(chosen).toBeDefined();
  const replacementAsset = async (width: number, height: number) => {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < data.length; i += 4) data.set([0, 90, 180, 255], i);
    const bytes = encodeRgbaToPngBuffer({ width, height, data });
    const id = randomUUID(), relativePath = `assets/${id}.png`;
    await writeFile(path.join(root, relativePath), bytes);
    return { bytes, image: { id, relativePath, name: '健康袖口补件', kind: 'image' as const,
      mimeType: 'image/png', width, height, sha256: createHash('sha256').update(bytes).digest('hex'),
      usage: 'character' as const, keywords: [] } };
  };
  const healthy = await replacementAsset(chosen.asset.width, chosen.asset.height);
  const wrongSize = await replacementAsset(chosen.asset.width + 1, chosen.asset.height);
  const authored = ProjectSchema.parse({ ...body.project, assets: [...body.project.assets, healthy.image, wrongSize.image] });
  editor.updateProject(authored, '添加独立同尺寸补件');
  await sync();
  await rm(path.join(root, chosen.asset.relativePath));
  const before = capture().project;
  const projectBytes = await readFile(path.join(root, 'project.json'));
  const edit: GenesisVisualEdit = { kind: 'skin-recolor', shotId, layerId: body.layer.id, sourceSkinId: null, skinName: '缺图袖口补件',
    parts: [{ partId: chosen.part.partId, sourceAssetId: chosen.asset.id, sourceSha256: chosen.asset.sha256!,
      operation: { kind: 'replace', assetId: healthy.image.id, sha256: healthy.image.sha256 } }] };
  const row = edit.parts[0]!;
  // A replacement uses the recorded original slot, never a mismatched slot/version.
  expect(await visual.plan({ ...capture(), edit: { ...edit, parts: [{ ...row, sourceSha256: 'a'.repeat(64) }] } }))
    .toMatchObject({ ok: false, message: expect.stringContaining('原图已变化') });
  expect(await visual.plan({ ...capture(), edit: { ...edit, parts: [{ ...row,
    operation: { kind: 'replace', assetId: healthy.image.id, sha256: 'a'.repeat(64) } }] } }))
    .toMatchObject({ ok: false, message: expect.stringContaining('补件版本已变化') });
  expect(await visual.plan({ ...capture(), edit: { ...edit, parts: [{ ...row,
    operation: { kind: 'replace', assetId: wrongSize.image.id, sha256: wrongSize.image.sha256 } }] } }))
    .toMatchObject({ ok: false, message: expect.stringContaining('同像素尺寸 PNG') });
  expect(await visual.plan({ ...capture(), edit: { ...edit, parts: [{ ...row,
    operation: { kind: 'recolor', crop: { x: 0, y: 0, width: 1, height: 1 }, sourceColor: '#ff0000', targetColor: '#0000ff', tolerance: 5 } }] } }))
    .toMatchObject({ ok: false, message: expect.stringContaining('原件不在工程中') });

  const candidate = await plan(edit);
  const candidateActor = candidate.project.characters.find(item => item.id === actor.id);
  if (candidateActor?.mode !== 'adaptive-parts') throw new Error('candidate actor missing');
  expect(candidateActor.skins?.find(item => item.id === candidate.skinId)?.partImages?.[chosen.part.partId])
    .toEqual({ ...chosen.visual, assetId: healthy.image.id });
  expect(candidate.project.shots).toEqual(before.shots);
  expect(await readFile(path.join(root, 'project.json'))).toEqual(projectBytes);

  // A healthy preview is not permission to accept changed replacement bytes.
  await writeFile(path.join(root, healthy.image.relativePath), wrongSize.bytes);
  expect(await controller.startVisual(candidate.request, sync, next => visual.commit(next))).toMatchObject({ ok: false });
  expect(capture().project).toEqual(before);
  expect(await readFile(path.join(root, 'project.json'))).toEqual(projectBytes);
  await writeFile(path.join(root, healthy.image.relativePath), healthy.bytes);
  const final = await plan(edit);
  const committed = await controller.startVisual(final.request, sync, next => visual.commit(next));
  expect(committed.ok).toBe(true);

  const reopened = (await projects.open(root)).project;
  expect(reopened.shots).toEqual(before.shots);
  const reopenedActor = reopened.characters.find(item => item.id === actor.id);
  if (reopenedActor?.mode !== 'adaptive-parts' || actor.mode !== 'adaptive-parts') throw new Error('reopened actor missing');
  expect(reopenedActor.parts).toEqual(actor.parts);
  expect(reopenedActor.defaultSkinId).toBe(actor.defaultSkinId);
  expect(reopenedActor.skins?.find(item => item.id === final.skinId)?.partImages?.[chosen.part.partId])
    .toEqual({ ...chosen.visual, assetId: healthy.image.id });
  expect(reopened.assets.find(item => item.id === chosen.asset.id)).toEqual(chosen.asset);
  await expect(readFile(path.join(root, chosen.asset.relativePath))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(path.join(root, healthy.image.relativePath))).toEqual(healthy.bytes);
  expect(editor.undo()).toBe(true);
  expect(capture().project).toEqual(before);
});

it('samples an exact reference PNG for garment shading and preserves protected pixels and original bytes', async () => {
  const { root, projects, editor, visual, controller, shotId, capture, sync, plan, createRole } = await workspace();
  await createRole();
  const actor = capture().project.characters.find(row => row.mode === 'adaptive-parts')!;
  const body = new LayerService().createFromAdaptiveCharacter(capture().project, shotId, actor.id, { x: 420, y: 460 });
  const { skinRecolorParts, previewRecoloredSkin } = await import('../../src/domain/services/CharacterSkinRecolorService');
  const chosen = skinRecolorParts(body.project, shotId, body.layer.id, null)[0]!;
  const data = new Uint8ClampedArray(chosen.asset.width * chosen.asset.height * 4);
  data.set([255,0,0,255, 128,0,0,127, 255,0,0,255, 0,0,0,255, 255,0,0,0]);
  const original = encodeRgbaToPngBuffer({ width: chosen.asset.width, height: chosen.asset.height, data });
  const sha256 = createHash('sha256').update(original).digest('hex');
  const sourceFile = path.join(root, chosen.asset.relativePath);
  await writeFile(sourceFile, original);
  const reference = encodeRgbaToPngBuffer({ width: 4, height: 1, data: new Uint8ClampedArray([4,7,9,0, 0,128,0,255, 0,0,0,255, 255,255,255,255]) });
  const referenceId = randomUUID(), referenceSha256 = createHash('sha256').update(reference).digest('hex');
  const referencePath = 'assets/garment-reference.png';
  const referenceFile = path.join(root, referencePath);
  await writeFile(referenceFile, reference);
  const secondShot = new ShotService().create(body.project, { name: '另一朝向', durationMs: 2000 });
  const secondShotId = secondShot.shots.at(-1)!.id;
  const second = new LayerService().createFromAdaptiveCharacter(secondShot, secondShotId, actor.id, { x: 440, y: 460 });
  const untouched = new LayerService().createFromAdaptiveCharacter(second.project, secondShotId, actor.id, { x: 700, y: 460 });
  const before = ProjectSchema.parse({ ...untouched.project, assets: [...body.project.assets.map(row => row.id === chosen.asset.id ? { ...row, sha256 } : row),
    { kind: 'image', id: referenceId, name: '配色参考', relativePath: referencePath, sha256: referenceSha256, mimeType: 'image/png', width: 4, height: 1, usage: 'character', keywords: [] }] });
  editor.updateProject(before, '参考图与原服饰'); await sync();
  const edit: GenesisVisualEdit = { kind: 'skin-recolor', shotId, layerId: body.layer.id, sourceSkinId: null, skinName: '参考绿服', applyTo: [{ shotId, layerId: body.layer.id }, { shotId: secondShotId, layerId: second.layer.id }], parts: [{
    partId: chosen.part.partId, sourceAssetId: chosen.asset.id, sourceSha256: sha256,
    operation: { kind: 'recolor', crop: { x: 0, y: 0, width: 5, height: 1 }, sourceColor: '#ff0000', tolerance: 10,
      reference: { assetId: referenceId, sha256: referenceSha256, x: 1, y: 0 }, protectedCrops: [{ x: 2, y: 0, width: 1, height: 1 }] },
  }] };
  const invalid = structuredClone(edit);
  if (invalid.parts[0]!.operation.kind !== 'recolor') throw Error('fixture');
  invalid.parts[0]!.operation.reference!.x = 0;
  expect(await visual.plan({ ...capture(), edit: invalid })).toMatchObject({ ok: false });
  for (const x of [2, 3]) {
    invalid.parts[0]!.operation.reference!.x = x;
    expect(await visual.plan({ ...capture(), edit: invalid })).toMatchObject({ ok: false, message: expect.stringContaining('明暗') });
  }
  const duplicate=structuredClone(edit);duplicate.applyTo!.push(duplicate.applyTo![0]!);
  expect(await visual.plan({...capture(),edit:duplicate})).toMatchObject({ok:false});
  const candidate = await plan(edit);
  const candidateActor = candidate.project.characters.find(row => row.id === actor.id)!;
  if (candidateActor.mode !== 'adaptive-parts') throw Error('fixture');
  const skin = candidateActor.skins?.find(row => row.id === candidate.skinId);
  if (!skin) throw Error('missing skin');
  const image = candidate.project.assets.find(row => row.id === skin.partImages?.[chosen.part.partId]?.assetId)!;
  const preview = visual.readCandidateImage({ projectRoot: root, assetId: image.id, sha256: image.sha256! });
  if (!preview?.ok) throw Error('missing candidate');
  const pixels = decodePngBufferToRgba(Buffer.from(preview.bytes));
  expect([...pixels.data.slice(0, 20)]).toEqual([0,128,0,255, 0,64,0,127, 255,0,0,255, 0,0,0,255, 255,0,0,0]);
  expect(capture().project.shots).toEqual(before.shots);
  expect(candidate.project.shots.find(row => row.id === secondShotId)!.layers.find(row => row.id === second.layer.id)!.characterAppearance?.skinId).toBe(skin.id);
  expect(candidate.project.shots.find(row => row.id === secondShotId)!.layers.find(row => row.id === untouched.layer.id)).toEqual(before.shots.find(row => row.id === secondShotId)!.layers.find(row => row.id === untouched.layer.id));
  for (const time of [0,500,1000]) expect(previewRecoloredSkin(candidate.project, shotId, body.layer.id, time, null, skin.id).shots[0]!.layers[0]!.characterAppearance?.skinId).toBe(skin.id);
  const stale = await plan(edit);
  await writeFile(referenceFile, original);
  expect(await controller.startVisual(stale.request, sync, request => visual.commit(request))).toMatchObject({ ok: false });
  expect((await projects.open(root)).project.characters).toEqual(before.characters);
  await writeFile(referenceFile, reference);
  const fresh = await plan(edit);
  expect(await controller.startVisual(fresh.request, sync, request => visual.commit(request))).toMatchObject({ ok: true });
  const saved = (await projects.open(root)).project;
  expect(saved.shots[0]!.layers.find(row => row.id === body.layer.id)!.characterAppearance?.skinId).toBe(fresh.skinId);
  expect(saved.shots.find(row => row.id === secondShotId)!.layers.find(row => row.id === second.layer.id)!.characterAppearance?.skinId).toBe(fresh.skinId);
  expect(saved.shots.find(row => row.id === secondShotId)!.layers.find(row => row.id === untouched.layer.id)).toEqual(before.shots.find(row => row.id === secondShotId)!.layers.find(row => row.id === untouched.layer.id));
  expect(await readFile(sourceFile)).toEqual(original);
  expect(await readFile(referenceFile)).toEqual(reference);
  expect(editor.undo()).toBe(true);
  expect(capture().project.characters).toEqual(before.characters);
  expect(capture().project.shots).toEqual(before.shots);

  // A retained camera-only Take inherits unoverridden layer art from the base
  // Shot. This is not an independently selected editorial appearance.
  const { readShotTake, shotTakeOverrides } = await import('../../src/domain/services/RehearsalChanges');
  const secondBase = before.shots.find(row => row.id === secondShotId)!;
  const alternate = { ...secondBase, camera: { mode: 'manual' as const, keys: [{ timeMs: 0, centerX: 400, centerY: 300, zoom: 1.2, rotationDeg: 0, interpolationToNext: 'linear' as const }] } };
  const activeId = randomUUID(), retainedId = randomUUID();
  const overrides = shotTakeOverrides(secondBase, alternate);
  const withRetained = ProjectSchema.parse({ ...before, shotTakes: [{ shotId: secondShotId, activeId, takes: [
    {id:activeId,name:'当前',overrides:[]}, {id:retainedId,name:'原机位',overrides},
  ] }] });
  editor.updateProject(withRetained, '保留独立机位'); await sync();
  const retainedBefore = readShotTake(secondBase, overrides);
  expect(await visual.plan({ ...capture(), edit })).toMatchObject({ ok: false, message: expect.stringContaining('留存方案') });
  expect(capture().project.shots).toEqual(withRetained.shots);
  const { applyTo: _ignored, ...saveOnly } = edit;
  expect(_ignored).toHaveLength(2);
  const unused = await plan(saveOnly);
  expect((await controller.startVisual(unused.request, sync, request => visual.commit(request))).ok).toBe(true);
  const savedOnly = (await projects.open(root)).project;
  expect(savedOnly.shots).toEqual(withRetained.shots);
  expect(savedOnly.shotTakes).toEqual(withRetained.shotTakes);
  const savedBase = savedOnly.shots.find(row=>row.id===secondShotId)!;
  expect(readShotTake(savedBase, savedOnly.shotTakes![0]!.takes[1]!.overrides)).toEqual(retainedBefore);
});

it('adopts registered hidden pixels and explicit inferred color as two independent gap patches without mutating the original scene', async () => {
  const { root, projects, editor, visual, shotId, capture, sync, plan, commit } = await workspace();
  const create = async (name: string, pixel: readonly [number, number, number, number]) => {
    const bytes = encodeRgbaToPngBuffer({ width: 8, height: 8, data: Uint8ClampedArray.from(Array.from({ length: 64 }, () => pixel).flat()) });
    const id = randomUUID(), relativePath = 'assets/' + id + '.png', sha256 = createHash('sha256').update(bytes).digest('hex');
    await writeFile(path.join(root, relativePath), bytes);
    return { asset: { kind: 'image' as const, id, name, relativePath, sha256, width: 8, height: 8, mimeType: 'image/png', usage: 'prop' as const, keywords: [] }, bytes };
  };
  const target = await create('原件', [12, 24, 36, 255]), hidden = await create('隐藏原画', [30, 130, 230, 255]);
  const arm = await create('可独立抬起的手臂', [80, 70, 60, 255]);
  const service = new LayerService();
  const base = { ...capture().project, assets: [...capture().project.assets, target.asset, hidden.asset, arm.asset] };
  const place = (project: typeof base, id: string) => service.createFromAsset(project, shotId, {
    type: 'asset-image', version: 2, assetId: id, position: { x: 500, y: 400 },
  });
  const first = place(base, target.asset.id), donor = place(first.project, hidden.asset.id);
  const hiddenProject = service.updateLayerAppearance(donor.project, shotId, donor.layer.id, { visible: false });
  const foreground = place(hiddenProject, arm.asset.id);
  const moving = applyPresetEvents(foreground.project, shotId, createPresetEvents(foreground.project, shotId, foreground.layer.id, 'move-to',
    { startMs: 250, durationMs: 400, targetX: 540, targetY: 340 }));
  editor.updateProject(recordPartSourceEvidence(moving, hidden.asset.id, hidden.asset.sha256,
    { use: 'external-distribution', decision: 'restricted', basis: '此处原画不允许对外转交' }), '原手臂试演与隐藏原件'); await sync();
  const before = capture().project;
  const source = { shotId, layerId: first.layer.id, sourceSha256: target.asset.sha256, kind: 'gap-patch' as const };
  const restored = { ...source, crop: { x: 0, y: 0, width: 2, height: 2 },
    fill: { kind: 'registered-hidden' as const, layerId: donor.layer.id, sourceSha256: hidden.asset.sha256 } };
  const inferred = { ...source, crop: { x: 4, y: 4, width: 2, height: 2 },
    fill: { kind: 'inferred-color' as const, color: '#9a6210', note: '未找到此处原画，临时人工补色', confirmedNoSuitableOriginal: true as const } };
  expect(DesktopAutomationRendererRequestSchema.safeParse({ appVersion: 'test', requestId: randomUUID(), sessionId: randomUUID(),
    deadlineMs: Date.now() + 1000, command: { name: 'visual.plan', session: { sessionId: randomUUID(), projectId: before.id,
      instanceId: capture().openInstanceId }, edit: restored } }).success).toBe(true);
  const probe = vi.spyOn(windowsVolume, 'queryWindowsFileAvailability').mockImplementation(async file =>
    path.basename(file) === path.basename(hidden.asset.relativePath) ? 'cloud-only' : 'local');
  const opened = vi.mocked(fsPromises.open);
  opened.mockClear();
  try {
    expect(await visual.plan({ ...capture(), edit: restored })).toMatchObject({ ok: false, message: expect.stringContaining('本机') });
    expect(opened.mock.calls.some(([file]) => path.basename(String(file)) === path.basename(hidden.asset.relativePath))).toBe(false);
    opened.mockClear();
    probe.mockImplementation(async file => path.basename(file) === path.basename(target.asset.relativePath) ? 'unknown' : 'local');
    expect(await visual.plan({ ...capture(), edit: restored })).toMatchObject({ ok: false, message: expect.stringContaining('本机') });
    expect(opened.mock.calls.some(([file]) => path.basename(String(file)) === path.basename(target.asset.relativePath))).toBe(false);
  } finally { opened.mockClear(); probe.mockRestore(); }
  editorProjectStore.open(root, before);
  try {
    const sessionId = randomUUID();
    const discovery = await executeGenesisVisualCommand(DesktopAutomationRendererRequestSchema.parse({
      appVersion: 'test', requestId: randomUUID(), sessionId, deadlineMs: Date.now() + 5000,
      command: { name: 'visual.plan', session: { sessionId, projectId: before.id, instanceId: editorProjectStore.getProjectInstanceId() },
        edit: { kind: 'gap-sources', shotId, layerId: first.layer.id } },
    }), { planVisual: () => { throw Error('read only'); }, commitVisual: () => { throw Error('read only'); } } as never, () => true);
    expect(discovery).toMatchObject({ ok: true, data: { changed: false, sourceSha256: target.asset.sha256,
      sources: [{ route: 'registered-hidden', sourceSha256: hidden.asset.sha256 }] } });
    const reply = await executeGenesisVisualCommand(DesktopAutomationRendererRequestSchema.parse({
      appVersion: 'test', requestId: randomUUID(), sessionId, deadlineMs: Date.now() + 5000,
      command: { name: 'visual.plan', session: { sessionId, projectId: before.id, instanceId: editorProjectStore.getProjectInstanceId() }, edit: restored },
    }), { planVisual: (request: GenesisVisualPlanRequest) => visual.plan({ ...capture(), edit: request.edit }),
      commitVisual: () => { throw new Error('plan cannot commit'); } } as never, () => true);
    expect(reply).toMatchObject({ ok: true, data: { changed: false, gapPatch: { basis: 'registered-hidden', sourceSha256: hidden.asset.sha256 } } });
    expect(capture().project).toBe(before);
  } finally { editorProjectStore.clear(); }
  const preview = await plan(restored);
  expect(capture().project).toBe(before);
  const draftLayer = preview.project.shots[0]!.layers.find(row => row.id === preview.layerId)!;
  if (draftLayer.source.kind !== 'asset') throw Error('gap image expected');
  const draftAssetId = draftLayer.source.assetId;
  const draftAsset = preview.project.assets.find(row => row.id === draftAssetId)!;
  const image = visual.readCandidateImage({ projectRoot: root, assetId: draftAsset.id, sha256: draftAsset.sha256! });
  expect(image?.ok).toBe(true);
  if (!image?.ok) throw Error('preview bytes unavailable');
  expect([...decodePngBufferToRgba(Buffer.from(image.bytes)).data.slice(0, 4)]).toEqual([30, 130, 230, 255]);
  // Source file changes after the native preview must not adopt a candidate.
  await writeFile(path.join(root, hidden.asset.relativePath), target.bytes);
  expect(await visual.commit(preview.request)).toMatchObject({ ok: false });
  expect(capture().project).toBe(before);
  expect((await projects.open(root)).project.shots[0]!.layers).toEqual(before.shots[0]!.layers);
  await writeFile(path.join(root, hidden.asset.relativePath), hidden.bytes);
  expect(await visual.plan({ ...capture(), edit: { ...restored, fill: { ...restored.fill, layerId: foreground.layer.id } } })).toMatchObject({ ok: false });
  const restoredResult = await commit(restored);
  const firstPatchId = restoredResult.visualLayerId;
  expect(capture().project.shots[0]!.layers.find(row => row.id === first.layer.id)!.source).toEqual(first.layer.source);
  const inferredResult = await commit(inferred);
  const secondPatchId = inferredResult.visualLayerId;
  const saved = (await projects.open(root)).project;
  const shot = saved.shots[0]!;
  const patch = (id: string) => {
    const layer = shot.layers.find(row => row.id === id)!;
    if (layer.source.kind !== 'asset') throw Error('expected patch layer');
    const assetId = layer.source.assetId;
    const asset = saved.assets.find(row => row.id === assetId);
    if (asset?.kind !== 'image') throw Error('expected patch asset');
    return { layer, asset };
  };
  const a = patch(firstPatchId), b = patch(secondPatchId);
  expect(a.asset.derivedSource?.gapPatch).toMatchObject({ basis: 'registered-hidden', sourceSha256: hidden.asset.sha256, crop: restored.crop });
  expect(b.asset.derivedSource?.gapPatch).toMatchObject({ basis: 'inferred-color', sourceSha256: target.asset.sha256, crop: inferred.crop });
  expect(readImageSourceEvidence(saved, a.asset.id, 'external-distribution').status).toBe('restricted');
  expect([...decodePngBufferToRgba(await readFile(path.join(root, b.asset.relativePath))).data.slice(0, 4)]).toEqual([154, 98, 16, 255]);
  expect(shot.timelineEvents).toEqual(before.shots[0]!.timelineEvents);
  expect(shot.layers.find(row => row.id === first.layer.id)!.visible).toBe(true);
  expect(shot.layers.find(row => row.id === donor.layer.id)!.visible).toBe(false);
  expect(a.layer.zIndex).toBeLessThan(shot.layers.find(row => row.id === foreground.layer.id)!.zIndex);
  expect(a.layer.x).toBe(497); expect(a.layer.y).toBe(397);
  expect(await readFile(path.join(root, target.asset.relativePath))).toEqual(target.bytes);
  expect(await readFile(path.join(root, hidden.asset.relativePath))).toEqual(hidden.bytes);
  expect(await visual.plan({ ...capture(), edit: restored })).toMatchObject({ ok: false });
  const local = { ...source, crop: restored.crop, replace: { layerId: a.layer.id, assetSha256: a.asset.sha256! },
    fill: { kind: 'nearby' as const, sourceX: 2, sourceY: 2 },
    finish: { feather: 0, direction: 'mirror-x' as const, red: 5, green: 0, blue: -2 } };
  const trial = await plan(local);
  expect(trial.layerId).toBe(a.layer.id);
  expect(capture().project.shots).toEqual(saved.shots);
  const changed = await commit(local);
  expect(changed.visualLayerId).toBe(a.layer.id);
  const reopened = (await projects.open(root)).project;
  const replaced = reopened.shots[0]!.layers.find(row => row.id === a.layer.id)!;
  if (replaced.source.kind !== 'asset') throw Error('expected a replacement patch');
  const alteredId = replaced.source.assetId;
  const altered = reopened.assets.find(row => row.id === alteredId)!;
  expect(altered).toMatchObject({ derivedSource: { gapPatch: { basis: 'nearby', sourceX: 2, sourceY: 2,
    sourceSha256: target.asset.sha256, targetSha256: target.asset.sha256, finish: local.finish } } });
  expect([...decodePngBufferToRgba(await readFile(path.join(root, altered.relativePath))).data.slice(0, 4)]).toEqual([17, 24, 34, 255]);
  expect(reopened.shots[0]!.layers.find(row => row.id === b.layer.id)).toEqual(b.layer);
  expect(reopened.shots[0]!.timelineEvents).toEqual(shot.timelineEvents);
  expect(await visual.plan({ ...capture(), edit: local })).toMatchObject({ ok: false });
  expect(editor.undo()).toBe(true);
  expect(capture().project.shots).toEqual(saved.shots);
  expect(editor.undo()).toBe(true);
  expect(capture().project.shots[0]!.layers.some(row => row.id === firstPatchId)).toBe(true);
  expect(capture().project.shots[0]!.layers.some(row => row.id === secondPatchId)).toBe(false);
  expect(editor.redo()).toBe(true);
  const independentlyHidden = service.updateLayerAppearance(capture().project, shotId, firstPatchId, { visible: false });
  expect(independentlyHidden.shots[0]!.layers.find(row => row.id === firstPatchId)!.visible).toBe(false);
  expect(independentlyHidden.shots[0]!.layers.find(row => row.id === secondPatchId)).toEqual(b.layer);
});

it('uses an exact registered other sequence frame as an independent gap patch without guessing motion', async () => {
  const {root,projects,editor,visual,shotId,capture,sync,plan,commit}=await workspace();
  const make=async(name:string, rgba:readonly[number,number,number,number])=>{
    const bytes=encodeRgbaToPngBuffer({width:8,height:8,data:Uint8ClampedArray.from(Array.from({length:64},()=>rgba).flat())});
    const id=randomUUID(),relativePath='assets/'+id+'.png',sha256=createHash('sha256').update(bytes).digest('hex');
    await writeFile(path.join(root,relativePath),bytes);
    return {asset:{kind:'image' as const,id,name,relativePath,sha256,width:8,height:8,mimeType:'image/png',usage:'prop' as const,keywords:[]},bytes};
  };
  const target=await make('有缺口静画',[20,30,40,255]);
  const start=await make('源画格一',[50,60,70,255]), chosen=await make('源画格二',[110,120,130,255]);
  const motion=await make('前景',[40,50,60,255]);
  const animationId=randomUUID(), animationSha256=createHash('sha256').update(start.bytes).update(chosen.bytes).digest('hex');
  const project=ProjectSchema.parse({...capture().project,assets:[...capture().project.assets,target.asset,start.asset,chosen.asset,motion.asset],
    animations:[...capture().project.animations,{id:animationId,name:'登记参考序列',source:{frameNames:['a.png','b.png'],basename:'frames',
      sha256:animationSha256,renderTargetId:'registered-sequence',targetKind:'image-sequence',targetName:'reference',startFrameIndex:0,endFrameIndex:1,
      sourceFps:10,canvas:{width:8,height:8},anchor:{x:0,y:0},documentCanvas:{width:8,height:8}},
      durationMs:200,frames:[start.asset,chosen.asset].map((asset,i)=>({ordinal:i,sourceFrameIndex:i,assetId:asset.id,sha256:asset.sha256,
        sourceViewport:{x:0,y:0,width:8,height:8},offset:{x:0,y:0},startMs:i*100,durationMs:100,createdBySequenceImport:true}))}]});
  const service=new LayerService(),position={x:500,y:400};
  const targetLayer=service.createFromAsset(project,shotId,{type:'asset-image',version:2,assetId:target.asset.id,position});
  const sequence=service.createFromAnimation(targetLayer.project,shotId,{animationId,position,startTimeMs:0});
  const hidden=service.updateLayerAppearance(sequence.project,shotId,sequence.layer.id,{visible:false});
  const foreground=service.createFromAsset(hidden,shotId,{type:'asset-image',version:2,assetId:motion.asset.id,position});
  const moving=applyPresetEvents(foreground.project,shotId,createPresetEvents(foreground.project,shotId,foreground.layer.id,'move-to',
    {startMs:250,durationMs:400,targetX:540,targetY:340}));
  editor.updateProject(moving,'登记原画格与前景');await sync();
  const before=capture().project;
  const frameFill={kind:'registered-frame' as const,layerId:sequence.layer.id,animationId,animationSha256,
    sourceFrameIndex:1,sourceSha256:chosen.asset.sha256};
  const edit:GenesisVisualEdit={kind:'gap-patch',shotId,layerId:targetLayer.layer.id,sourceSha256:target.asset.sha256,
    crop:{x:1,y:2,width:2,height:2},fill:frameFill};
  const {listRegisteredGapFrameDonors}=await import('../../src/domain/services/LocalGapPatchService');
  expect(listRegisteredGapFrameDonors(before,shotId,targetLayer.layer.id).map(row=>row.sourceFrameIndex)).toEqual([0,1]);
  expect(await visual.plan({...capture(),edit:{...edit,fill:{...frameFill,sourceFrameIndex:0}}})).toMatchObject({ok:false});
  const preview=await plan(edit);
  const candidate=preview.project.assets.find(row=>row.kind==='image'&&row.derivedSource?.gapPatch?.basis==='registered-frame');
  expect(candidate).toBeDefined();
  if(!candidate?.sha256)throw Error('missing crop preview');
  const bytes=visual.readCandidateImage({projectRoot:root,assetId:candidate.id,sha256:candidate.sha256});
  if(!bytes?.ok)throw Error('no candidate');
  expect([...decodePngBufferToRgba(Buffer.from(bytes.bytes)).data.slice(0,4)]).toEqual([110,120,130,255]);
  await writeFile(path.join(root,chosen.asset.relativePath),start.bytes);
  expect(await visual.commit(preview.request)).toMatchObject({ok:false});
  expect(capture().project).toBe(before);
  await writeFile(path.join(root,chosen.asset.relativePath),chosen.bytes);
  const adopted=await commit(edit);
  const saved=(await projects.open(root)).project;
  const patch=saved.assets.find(row=>row.kind==='image'&&row.derivedSource?.gapPatch?.basis==='registered-frame');
  expect(patch).toMatchObject({derivedSource:{sourceAssetId:chosen.asset.id,gapPatch:{basis:'registered-frame',animationId,animationSha256,
    sourceFrameIndex:1,sourceSha256:chosen.asset.sha256,crop:edit.crop}}});
  expect(saved.animations).toEqual(before.animations);
  expect(saved.shots[0]!.timelineEvents).toEqual(before.shots[0]!.timelineEvents);
  expect(saved.shots[0]!.layers.filter(row=>row.id!==adopted.visualLayerId).map(row=>({...row,zIndex:0})))
    .toEqual(before.shots[0]!.layers.map(row=>({...row,zIndex:0})));
  expect(await readFile(path.join(root,chosen.asset.relativePath))).toEqual(chosen.bytes);
  expect(await readFile(path.join(root,target.asset.relativePath))).toEqual(target.bytes);
  expect(editor.undo()).toBe(true);
  expect(capture().project.shots[0]!.layers.some(row=>row.id===adopted.visualLayerId)).toBe(false);
  expect(editor.redo()).toBe(true);
});

async function localSkinTrialFixture() {
  const { root, editor, visual, options, projects, controller, shotId, capture, sync, createRole } = await workspace();
  await createRole();
  const actor = capture().project.characters.find(row=>row.mode==='adaptive-parts')!;
  const body = new LayerService().createFromAdaptiveCharacter(capture().project, shotId, actor.id, {x:420,y:460});
  const { skinRecolorParts } = await import('../../src/domain/services/CharacterSkinRecolorService');
  const slots = skinRecolorParts(body.project, shotId, body.layer.id, null);
  expect(slots.length).toBeGreaterThanOrEqual(2);
  const hand = slots.find(row=>row.part.displayName==='右手');
  const sleeve = slots.find(row=>row.part.displayName==='右上臂');
  expect(hand).toBeDefined(); expect(sleeve).toBeDefined();
  let authored = body.project;
  type SkinTrialPart = Extract<GenesisVisualEdit, { kind: 'skin-recolor' }>['parts'][number];
  const rows: (SkinTrialPart & { operation: Extract<SkinTrialPart['operation'], { kind: 'replace' }> })[] = [];
  for (const [index,slot] of [hand!,sleeve!].entries()) {
    const { width,height } = slot.asset, id = randomUUID(), relativePath = 'assets/'+id+'.png';
    const pixels = new Uint8ClampedArray(width*height*4);
    for (let i=0;i<pixels.length;i+=4) pixels.set([80+index,100,200,255],i);
    const bytes = encodeRgbaToPngBuffer({width,height,data:pixels});
    const sha256=createHash('sha256').update(bytes).digest('hex');
    await writeFile(path.join(root,relativePath),bytes);
    authored = {...authored,assets:[...authored.assets,{id,relativePath,sha256,width,height,kind:'image',name:'试装补件'+index,mimeType:'image/png',usage:'character',keywords:[]}]};
    authored = recordPartSourceEvidence(authored,id,sha256,{use:'project-use',decision:'allowed',basis:'测试自制素材'});
    rows.push({partId:slot.part.partId,sourceAssetId:slot.asset.id,sourceSha256:slot.asset.sha256!,operation:{kind:'replace' as const,assetId:id,sha256}});
  }
  editor.updateProject(ProjectSchema.parse(authored),'登记两件本地补件');
  await sync();
  const before=capture().project, saved=await readFile(path.join(root,'project.json'));
  const edit: Extract<GenesisVisualEdit,{kind:'skin-recolor'}> = {kind:'skin-recolor',shotId,layerId:body.layer.id,sourceSkinId:null,skinName:'甲',localTrialBatch:randomUUID(),parts:[rows[0]!]};
  const plan = (next: typeof edit) => visual.plan({...capture(),edit:next});
  return {root,editor,visual,options,projects,controller,shotId,capture,sync,actor,body,rows,hand,before,saved,edit,plan};
}

function handBrief(w: Awaited<ReturnType<typeof localSkinTrialFixture>>): SupplementBrief {
  const { hand, shotId, actor, body } = w;
  const { asset, part } = hand!;
  return { shotId, first: 3, last: 7, purpose: 'turn', references: [], protect: [], must: '托住碗沿，腕口朝左', free: '指尖弯曲',
    target: { kind: 'part', layerId: body.layer.id, characterId: actor.id, partId: part.partId, skinId: null,
      assetId: asset.id, sha256: asset.sha256!, crop: { x: 0, y: 0, width: asset.width, height: asset.height } } };
}

it('reviews the pinned hand, references and permissions in both entries without admitting a plan', async () => {
  const w = await localSkinTrialFixture();
  const { root, visual, shotId, capture, sync, editor, hand } = w;
  const brief = handBrief(w);
  if (brief.target.kind !== 'part') throw Error('hand expected');
  const { assetId, sha256, layerId, partId, crop } = brief.target;
  brief.references.push({ shotId, layerId, assetId, sha256, partId, frame: 2, crop });
  const edit = { kind: 'supplement-review' as const, shotId, brief };
  let allowed = w.before;
  for (const use of ['project-use','external-distribution'] as const)
    allowed = recordPartSourceEvidence(allowed, assetId, sha256, { use, decision: 'allowed', basis: '私人场记，绝不外发' });
  editor.updateProject(allowed, '核对许可'); await sync();
  const scope = capture();
  const first = await visual.plan({ ...scope, edit });
  if (!first.ok || !first.supplementReview) throw Error(first.ok ? 'no review' : first.message);
  expect(first.supplementReview.images).toHaveLength(2);
  expect(first.supplementReview.images[0]).toMatchObject({ use: 'allowed', external: 'allowed', kind: 'target' });
  expect(first.supplementReview.prompt).toContain(brief.must);
  expect(first.supplementReview.prompt).not.toContain('私人场记');
  expect(first.supplementReview.prompt).not.toContain(hand!.asset.relativePath);
  expect(first.supplementReview.fit?.crop).toEqual(crop);
  expect(first.supplementReview.called).toBe(false);
  const changedUse = await visual.plan({ ...scope, edit: { ...edit, brief: { ...brief, purpose: 'profile' } } });
  if (!changedUse.ok || !changedUse.supplementReview) throw Error('missing changed use review');
  expect(changedUse.supplementReview.reviewId).not.toBe(first.supplementReview.reviewId);
  expect(changedUse.supplementReview.additions[0]).toContain('其他用途');
  expect(changedUse.supplementReview.called).toBe(false);
  expect(await visual.commit({ ...scope, token: first.token })).toMatchObject({ ok: false });
  editorProjectStore.open(root, scope.project);
  const sessionId = randomUUID();
  const request = DesktopAutomationRendererRequestSchema.parse({
    appVersion:'test', requestId:randomUUID(), sessionId, deadlineMs:Date.now()+10000,
    command:{ name:'visual.plan', session:{sessionId, projectId:scope.project.id, instanceId:editorProjectStore.getProjectInstanceId()}, edit },
  });
  const assistant = (switchShot = false) => executeGenesisVisualCommand(request, {
    planVisual: (input: GenesisVisualPlanRequest) => {
      if (switchShot) vi.spyOn(shotStore,'getNavigationGeneration').mockReturnValueOnce(91234);
      return visual.plan({ ...scope, edit: input.edit });
    }, commitVisual: () => { throw Error('read only'); },
  } as never, () => true);
  const result = await assistant();
  expect(result).toMatchObject({ ok: true, data: { changed: false, supplementReview: { reviewId: first.supplementReview.reviewId } } });
  try { expect(await assistant(true)).toMatchObject({ ok: false, message: expect.stringContaining('切换') }); }
  finally { vi.restoreAllMocks(); }
  expect(capture()).toEqual(scope);
  expect(await visual.plan({ ...scope, edit: { ...edit, brief: { ...brief, must: 'file:///local/project.json' } } })).toMatchObject({ ok: false });
  expect(await visual.plan({ ...scope, edit: { ...edit, brief: { ...brief, last: 100000 } } })).toMatchObject({ ok: false });
  const revoked = recordPartSourceEvidence(scope.project,assetId,sha256,{ use:'external-distribution', decision:'restricted',basis:'撤回' });
  editor.updateProject(revoked,'撤权'); await sync();
  expect(await visual.plan({ ...scope, edit })).toMatchObject({ ok: false });
  const after = await visual.plan({ ...capture(), edit });
  if (!after.ok || !after.supplementReview) throw Error('missing review');
  expect(after.supplementReview.images[0]).toMatchObject({ use: 'allowed', external: 'restricted' });
  expect(after.supplementReview.reviewId).not.toBe(first.supplementReview.reviewId);
  expect(editor.undo()).toBe(true);
  expect(capture().project).toEqual(scope.project);
}, 20000);

it('re-encodes only the crop without hidden RGB, protects the mask and never invents an image for a new prop', async () => {
  const image = { width: 4, height: 1, data: new Uint8ClampedArray([1,2,3,255, 66,77,88,0, 4,5,6,255, 88,99,0,255]) };
  const crop = { x: 1, y: 0, width: 2, height: 1 };
  const { png, mask, fit } = prepareSupplementPixels(image, crop, [{ ...crop, width: 1 }], 2);
  expect(fit.content).toEqual({ x: 0, y: 0, width: 2, height: 1 });
  expect([...decodePngBufferToRgba(Buffer.from(png,'base64')).data]).toEqual([0,0,0,0, 4,5,6,255, 0,0,0,0, 0,0,0,0]);
  expect([...decodePngBufferToRgba(Buffer.from(mask!,'base64')).data.filter((_, i) => i % 4 === 3)]).toEqual([255,0,255,255]);
  const { visual, capture, shotId } = await workspace();
  const brief: SupplementBrief = { shotId, target: { kind: 'new' }, first: 0, last: 0, purpose: 'prop', protect: [], references: [], must: '白瓷碗', free: '' };
  const result = await visual.plan({ ...capture(), edit: { kind: 'supplement-review', shotId, brief } });
  expect(result).toMatchObject({ ok: true, supplementReview: { images: [], called: false } });
});

it('pastes exactly 896 pixels and preserves all four channels for 5,184 outer and 64 protected pixels', () => {
  const width = 96, height = 64;
  const crop = {x: 20, y: 11, width: 40, height: 24}, guard = {x:27,y:20,width:8,height:8};
  const source = { width, height, data: new Uint8ClampedArray(width * height * 4) };
  const patch = { width, height, data: source.data.slice() };
  for (let i = 0; i < source.data.length; i += 4) {
    source.data.set([i % 249,23,51, i % 31 ? 130 : 0], i);
    patch.data.set([40,175,244,225], i);
  }
  const settings = { feather: 0, dx: 0, dy: 0 };
  const out = pasteSupplement(source, patch, 'native', crop, [guard], settings);
  const soft = pasteSupplement(source, patch, 'native', crop, [guard], { ...settings, feather: 3 });
  let outer = 0, protectedPixels = 0, replaced = 0, mismatches = 0;
  for (let y = 0; y < height; ++y) for (let x = 0; x < width; ++x) {
    const i = (y * width + x) * 4;
    const outside = x < 20 || y < 11 || x >= 60 || y >= 35;
    const protectedPixel = x >= 27 && y >= 20 && x < 35 && y < 28;
    if (outside) outer++; else if (protectedPixel) protectedPixels++; else replaced++;
    for (let c = i; c < i + 4; ++c) {
      if (out.data[c] !== (outside || protectedPixel ? source : patch).data[c]) mismatches++;
      if ((outside || protectedPixel) && soft.data[c] !== source.data[c]) mismatches++;
    }
  }
  expect({ outer, protectedPixels, replaced, mismatches }).toEqual({ outer:5184, protectedPixels:64, replaced:896, mismatches:0 });
  expect(soft.data[(11 * width + 20) * 4 + 1]).toBeLessThan(175);
  const padded = prepareSupplementPixels(patch, crop, [guard]);
  const projected = pasteSupplement(source, decodePngBufferToRgba(Buffer.from(padded.png,'base64')), 'padded', crop, [guard], settings);
  expect(Buffer.from(projected.data).equals(Buffer.from(out.data))).toBe(true);
});

async function trialWorkspace() {
  const w = await localSkinTrialFixture();
  const brief = handBrief(w);
  const { asset } = w.hand!;
  const source = recordPartSourceEvidence(w.before, asset.id, asset.sha256!, { use: 'project-use', decision: 'allowed', basis: '自制手稿' });
  w.editor.updateProject(source,'登记许可'); await w.sync();
  const { width, height } = asset;
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  data.fill(0,0,4);
  const bytes = encodeRgbaToPngBuffer({width,height,data});
  const review = await w.visual.plan({...w.capture(),edit:{kind:'supplement-review',shotId:w.shotId,brief}});
  if (!review.ok || !review.supplementReview) throw Error('missing review');
  const input = { kind:'import' as const, origin:'manual' as const, layout:'native' as const, png:bytes.toString('base64') };
  const piece: SupplementPiece = { brief, input, reviewId:review.supplementReview.reviewId,
    feather:0, dx:0, dy:0, useConfirmed:true, includesProp:false };
  const planTrial = (one = piece, visual = w.visual) => visual.plan({...w.capture(),edit:{kind:'supplement-try',shotId:w.shotId,pieces:[one]}});
  return { ...w, piece, input, planTrial, asset };
}

it('lists and explicitly reuses version-pinned project stock in the original supplement trial', async () => {
  const w = await trialWorkspace();
  const { visual, root, editor, capture, sync, shotId, piece, asset } = w;
  const id = randomUUID(), relativePath = 'assets/'+id+'.png';
  const data = new Uint8ClampedArray(asset.width * asset.height * 4);
  for (let i=4;i<data.length;i+=4) data.set([90,120,140,255],i);
  const bytes = encodeRgbaToPngBuffer({width:asset.width,height:asset.height,data});
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  await writeFile(path.join(root,relativePath),bytes);
  let project = {...capture().project,assets:[...capture().project.assets,{
    kind:'image' as const, id, name:'库存手型', relativePath, sha256, width:asset.width,height:asset.height,
    mimeType:'image/png' as const, usage:'character' as const,keywords:[]}]};
  project = recordPartSourceEvidence(project,id,sha256,{use:'project-use',decision:'allowed',basis:'自制库存'});
  project = recordPartSourceEvidence(project,id,sha256,{use:'adaptation',decision:'allowed',basis:'自制库存'});
  project = recordPartSourceEvidence(project,id,sha256,{use:'external-distribution',decision:'restricted',basis:'仅限本作'});
  editor.updateProject(project,'登记库存'); await sync();
  const before = capture();
  const reviewed = await visual.plan({...before,edit:{kind:'supplement-review',shotId,brief:piece.brief}});
  if (!reviewed.ok || !reviewed.supplementReview) throw Error('missing review');
  expect(reviewed.supplementReview).toMatchObject({called:false, stock:expect.arrayContaining([expect.objectContaining({assetId:id,sha256,
    name:'库存手型',use:'allowed',adaptation:'allowed'})])});
  const stockPiece: SupplementPiece = {...piece, reviewId:reviewed.supplementReview.reviewId, input:{kind:'stock',assetId:id,sha256}};
  const plan = () => visual.plan({...capture(),edit:{kind:'supplement-try',shotId,pieces:[stockPiece]}});
  expect(await visual.plan({...before,edit:{kind:'supplement-try',shotId,pieces:[{...stockPiece,useConfirmed:false}]}})).toMatchObject({ok:false});
  expect(await visual.plan({...before,edit:{kind:'supplement-try',shotId,pieces:[{...stockPiece,input:{kind:'stock',assetId:id,sha256:'0'.repeat(64)}}]}})).toMatchObject({ok:false});
  const attempted = await plan();
  if (!attempted.ok) throw Error(attempted.message);
  expect(attempted.supplementCandidates?.[0]).toMatchObject({origin:'stock',stockSource:{assetId:id,sha256}});
  expect(capture()).toEqual(before);
  const commitRequest={...before,token:attempted.token};
  await writeFile(path.join(root,relativePath),Buffer.from('changed'));
  expect(await visual.commit(commitRequest)).toMatchObject({ok:false});
  expect(capture()).toEqual(before);
  await writeFile(path.join(root,relativePath),bytes);
  const trial = await plan();
  if (!trial.ok) throw Error(trial.message);
  expect(await w.controller.startVisual({...before,token:trial.token},sync,next=>visual.commit(next))).toMatchObject({ok:true});
  const reopened = (await w.projects.open(root)).project;
  const receipt = reopened.supplementPlacements?.at(-1);
  expect(receipt?.sources[0]?.candidate).toMatchObject({origin:'stock',stockSource:{assetId:id,sha256}});
  expect(readImageSourceEvidence(reopened,receipt!.slots[0]!.assetId,'external-distribution').status).toBe('restricted');
  expect(await readFile(path.join(root,relativePath))).toEqual(bytes);
  expect(editor.undo()).toBe(true);
  expect(capture().project).toEqual(before.project);
  await sync();
  editor.updateProject(recordPartSourceEvidence(capture().project,id,sha256,
    {use:'adaptation',decision:'restricted',basis:'撤回库存改编许可'}),'撤回许可');
  await sync();
  const revoked=capture(), rereview=await visual.plan({...revoked,edit:{kind:'supplement-review',shotId,brief:piece.brief}});
  if (!rereview.ok || !rereview.supplementReview) throw Error('missing review');
  expect(rereview.supplementReview.stock).toContainEqual(expect.objectContaining({assetId:id,adaptation:'restricted'}));
  const next={...stockPiece,reviewId:rereview.supplementReview.reviewId};
  for (const input of [next.input,{kind:'candidate' as const,id:trial.supplementCandidates![0]!.id,adapt:true}])
    expect(await visual.plan({...revoked,edit:{kind:'supplement-try',shotId,pieces:[{...next,input}]}})).toMatchObject({ok:false});
  expect(capture()).toEqual(revoked);
}, 20000);

it.each([3,5,6])('reviews, fits and withdraws the onstage replacement hand at F%i without disturbing its switches', async first => {
  const w = await trialWorkspace();
  const { visual, controller, editor, root, sync, capture, projects, shotId, planTrial, piece, input } = w;
  if (piece.brief.target.kind !== 'part') throw Error('hand expected');
  const { layerId, partId } = piece.brief.target;
  const point = { shotId, layerId, partId };
  const parts = new CharacterPartInstanceService(), keys = new CharacterPartAttachmentEventService();
  const sources = w.rows.map(row => {
    const asset = w.before.assets.find(asset => asset.id === row.operation.assetId)!;
    if (asset.kind !== 'image') throw Error('image expected');
    const { width, height } = asset;
    const crop = { x: 0, y: 0, width, height };
    const source = { kind:'image' as const, assetId:asset.id, imageMapping:{crop,sourceWidth:width,sourceHeight:height,exportScale:1} };
    const pin = { crop, assetId:asset.id, sha256:asset.sha256! };
    return { asset, source, pin };
  });
  const base = sources[1]!, switched = sources[0]!;
  const ms = (n: number) => frameTimeMs(n,w.before.fps);
  const overridden = parts.replace(capture().project,{ ...point, source:base.source, sizeMode:'original' });
  const keyed = keys.setSource(overridden,{ ...point, source:switched.source, timeMs:ms(5),
    anchors:{original:{x:4,y:3},replacement:{x:1,y:1}} });
  const before = keys.setInherit(keyed,{ ...point,timeMs:ms(10) });
  const seen = (project:typeof before, n:number) => {
    const shot = project.shots.find(row => row.id === shotId)!;
    const layer = evaluateShotAtTime(shot,ms(n),project).layers.find(row => row.id === layerId)!;
    return resolveLayerVisualParts(project,shot,layer,ms(n)).parts.find(part => part.partId.endsWith(':'+partId))!;
  };
  const current = first < 5 ? base : switched, last = first < 5 ? 4 : 7;
  expect(seen(before, first).assetId).toBe(current.asset.id);
  editor.updateProject(before,'出场换手并打换件键'); await sync();
  const brief: SupplementBrief = { ...piece.brief, first,last,
    target:{ ...piece.brief.target, ...current.pin }, protect:[{ x:0,y:0,width:1,height:1 }],
    references:[{ ...point,frame:8,...switched.pin },{ ...point,frame:10,...base.pin }] };
  const review = (target:SupplementBrief) => visual.plan({ ...capture(),edit:{kind:'supplement-review',shotId,brief:target} });
  expect(await review({ ...brief,target:piece.brief.target,references:[] })).toMatchObject({ok:false});
  expect(await review({ ...brief,last:10 })).toMatchObject({ok:false});
  expect(await review({ ...brief,references:[{ ...point,frame:8,...base.pin }] })).toMatchObject({ok:false});
  expect(await planTrial()).toMatchObject({ok:false});
  const result = await review(brief);
  if (!result.ok || !result.supplementReview) throw Error(result.ok ? 'no review' : result.message);
  const { images, mask, fit, reviewId } = result.supplementReview;
  expect(images.map(row=>row.sha256)).toEqual([current.pin.sha256,switched.pin.sha256,base.pin.sha256]);
  const source = decodePngBufferToRgba(await readFile(path.join(root,current.asset.relativePath)));
  expect(fit?.crop).toEqual(current.pin.crop);
  const actual = prepareSupplementPixels(source,current.pin.crop,brief.protect);
  expect(mask === actual.mask && images[0]!.png === actual.png).toBe(true);
  const { width, height } = source, data = source.data.slice().fill(0,4,8);
  const attempted = await planTrial({ ...piece,brief,reviewId,
    input:{ ...input, png:encodeRgbaToPngBuffer({width,height,data:data.fill(255,0,4)}).toString('base64') } });
  if (!attempted.ok) throw Error(attempted.message);
  const staged = attempted.project.assets.at(-1)!;
  expect(staged).toMatchObject({width,height});
  const trial = visual.readCandidateImage({projectRoot:root,assetId:staged.id,sha256:staged.sha256!});
  if (!trial?.ok || trial.status !== 'ready') throw Error('no staged part');
  expect([...decodePngBufferToRgba(Buffer.from(trial.bytes)).data.slice(0,8)]).toEqual([...source.data.slice(0,4),0,0,0,0]);
  const frames = [2,3,4,5,6,7,8,9,10];
  const verify = (project:typeof before,id:string) => {
    expect(frames.map(n=>seen(project,n).assetId)).toEqual(
      frames.map(n=>n>=first && n<=last ? id : seen(before,n).assetId));
    expect(seen(project,first).imageTransform).toEqual(seen(before,first).imageTransform);
    expect(project.characters).toEqual(before.characters);
  };
  verify(attempted.project,staged.id);
  const saved = await controller.startVisual({...capture(),token:attempted.token},sync,next=>visual.commit(next));
  if (!saved.ok) throw Error(saved.message);
  const opened = (await projects.open(root)).project;
  const receipt = opened.supplementPlacements![0]!, adopted = receipt.slots[0]!.assetId;
  expect(adopted).not.toBe(staged.id);
  verify(opened,adopted);
  const withdraw = () => visual.plan({...capture(),edit:{kind:'supplement-withdraw',shotId,placementId:receipt.id}});
  const clean = await withdraw();
  if (!clean.ok) throw Error(clean.message);
  expect(clean.project.shots).toEqual(before.shots);
  editor.updateProject(keys.setInherit(opened,{ ...point,timeMs:ms(first+1) }),'区间内另换手'); await sync();
  expect(await withdraw()).toMatchObject({ok:false,message:expect.stringContaining('保留手修')});
  editor.updateProject(keys.setInherit(opened,{ ...point,timeMs:ms(first) }),'后续手修'); await sync();
  expect(await withdraw()).toMatchObject({ok:false,message:expect.stringContaining('保留手修')});
},20000);

it('registers only a private same-size part for the affected frames and isolates bad, opaque or unwritable returns', async () => {
  const w = await trialWorkspace();
  const { shotId, root, options, asset, body, capture, piece, input, planTrial } = w;
  const before = capture(), oldFiles = await readdir(path.join(root,'assets'));
  const noChange = (await readFile(path.join(root, asset.relativePath))).toString('base64');
  const history = w.editor.history.getSnapshot().undoCount;
  expect(await planTrial({ ...piece, input: { ...input, png: noChange } }))
    .toMatchObject({ ok: false, message: expect.stringContaining('与原件相同') });
  expect(capture()).toEqual(before);
  expect(w.editor.history.getSnapshot().undoCount).toBe(history);
  const fit = await planTrial();
  if (!fit.ok) throw Error(fit.message);
  expect(fit.localTrialBudget).toBeUndefined();
  expect(fit.project.assets.at(-1)).toMatchObject({ width:asset.width,height:asset.height });
  const shot = fit.project.shots.find(row=>row.id===shotId)!;
  const actor = fit.project.characters.find(row=>row.id===w.actor.id)!;
  const observe = (frame: number) => resolveActiveSkinIdAtTime(actor,body.layer,shot.timelineEvents,frameTimeMs(frame,fit.project.fps));
  expect([2,3,5,7,8].map(observe)).toEqual([null,fit.skinId,fit.skinId,fit.skinId,null]);
  const candidate = fit.supplementCandidates![0]!;
  expect(candidate.origin).toBe('manual');
  const recovered = await planTrial({...piece,input:{kind:'candidate',id:candidate.id}},new GenesisVisualService(options));
  expect(recovered).toMatchObject({ok:true,supplementCandidates:[candidate]});
  expect(await planTrial({...piece,includesProp:true})).toMatchObject({ ok:false,message:expect.stringContaining('碗') });
  expect(await planTrial({...piece,useConfirmed:false})).toMatchObject({ ok:false,message:expect.stringContaining('使用') });
  const broken = new GenesisVisualService({...options,userData:path.join(root,'project.json')});
  expect(await planTrial(piece,broken)).toMatchObject({ ok:false,message:expect.stringContaining('临时稿') });
  for (const width of [asset.width - 1, asset.width]) {
    const png = encodeRgbaToPngBuffer({width,height:asset.height,data:new Uint8ClampedArray(width*asset.height*4).fill(255)}).toString('base64');
    expect(await planTrial({...piece,input:{...input,png}})).toMatchObject({ok:false,message:expect.stringContaining(width===asset.width?'透明':'PNG')});
  }
  expect(capture()).toEqual(before);
  expect(await readdir(path.join(root,'assets'))).toEqual(oldFiles);
  const image = fit.project.assets.at(-1)!;
  const read = w.visual.readCandidateImage({projectRoot:root,assetId:image.id,sha256:image.sha256!});
  expect(read).toMatchObject({ok:true,status:'ready',width:asset.width,height:asset.height});
  const pending = planTrial();
  w.editor.updateProject({...before.project,name:'换版'},'换版'); await w.sync();
  expect(await pending).toMatchObject({ok:false});
},20000);

it('adopts only the selected slot, keeps receipts across reload, and withdraws around later hand edits', async () => {
  const w = await trialWorkspace();
  const { visual, capture, root, projects, editor, controller, shotId, planTrial, sync } = w;
  const before = capture();
  const losing = await planTrial(), chosen = await planTrial();
  if (!losing.ok || !chosen.ok) throw Error('missing trials');
  const lost = losing.supplementCandidates![0]!, keep = chosen.supplementCandidates![0]!;
  const request = { ...before, token: chosen.token };
  const saved = await controller.startVisual(request, sync, next => visual.commit(next));
  if (!saved.ok) throw Error(saved.message);
  const reopened = (await projects.open(root)).project;
  const receipt = reopened.supplementPlacements![0]!;
  expect(receipt.sources.map(row => row.candidate.id)).toEqual([keep.id]);
  expect(reopened.assets).toHaveLength(before.project.assets.length + 1);
  const adopted = receipt.slots[0]!;
  expect(adopted.assetId).not.toEqual(chosen.project.assets.at(-1)!.id);
  expect(readImageSourceEvidence(reopened, adopted.assetId, 'project-use').status).toBe('allowed');
  expect(editor.undo()).toBe(true);
  expect(capture().project).toEqual(before.project);
  expect(editor.redo()).toBe(true);
  await sync();
  const cleanup = (row: typeof keep) => visual.shelf({ ...capture(), shotId, action: { kind:'remove', id:row.id, sha256: row.sha256 } });
  expect(await cleanup(keep)).toMatchObject({ok:false});
  expect(await cleanup(lost)).toMatchObject({ok:true});
  const shelf = await new GenesisVisualService(w.options).shelf({ ...capture(), shotId, action: {kind:'list'} });
  expect(shelf).toMatchObject({ok:true,candidates:[keep]});
  const afterCleanup = (await projects.open(root)).project;
  expect(afterCleanup.supplementPlacements).toEqual(reopened.supplementPlacements);
  const layer = afterCleanup.shots[0]!.layers.find(row => row.id === receipt.layerId)!;
  const manual = { ...layer, x:layer.x + 37 };
  const handEdited = ProjectSchema.parse({...afterCleanup,shots:afterCleanup.shots.map(item => ({...item,
    layers:item.layers.map(row=>row.id===layer.id?manual:row)}))});
  editor.updateProject(handEdited,'另改走位'); await sync();
  const edit = { kind:'supplement-withdraw' as const, shotId, placementId: receipt.id };
  const withdrawal = await visual.plan({...capture(),edit});
  if (!withdrawal.ok) throw Error(withdrawal.message);
  const reverted = await controller.startVisual({...capture(),token:withdrawal.token},sync,next=>visual.commit(next));
  if (!reverted.ok) throw Error(reverted.message);
  const restored = (await projects.open(root)).project;
  expect(restored.shots[0]!.layers.find(row=>row.id===manual.id)?.x).toBe(manual.x);
  expect(restored.shots[0]!.timelineEvents).toEqual(before.project.shots[0]!.timelineEvents);
  expect(restored.supplementPlacements![0]!.withdrawn).toBe(true);
  expect(editor.undo()).toBe(true);
  const changed = ProjectSchema.parse({...handEdited, shots:handEdited.shots.map(item => ({ ...item,
    timelineEvents:item.timelineEvents.map(event=>event.id===receipt.switches[0]!.after.id?{...event,skinId:null}:event) }))});
  editor.updateProject(changed,'手修换装点'); await sync();
  expect(await visual.plan({...capture(),edit})).toMatchObject({ok:false,message:expect.stringContaining('保留手修')});
  expect(capture().project).toEqual(changed);
},20000);

it('keeps the original slot and files on failed adoption and requires a new review after a rights change', async () => {
  const w = await trialWorkspace();
  const { visual, root, capture, projects, sync, shotId, controller, asset, editor } = w;
  const before = capture(), files = await readdir(path.join(root,'assets'));
  const importer = new AssetImportService({projectService:projects,getCurrentProjectSnapshot:w.options.getSnapshot,
    faults:{beforeProjectBuild(){throw Error('不可写');}}});
  const failure = new GenesisVisualService({...w.options,importer});
  const tried = await w.planTrial(w.piece,failure);
  if (!tried.ok) throw Error(tried.message);
  const candidate = tried.supplementCandidates![0]!;
  expect(await controller.startVisual({...before,token:tried.token},sync,next=>failure.commit(next))).toMatchObject({ok:false});
  expect(capture().project).toEqual(before.project);
  expect(await readdir(path.join(root,'assets'))).toEqual(files);
  const conflict = recordPartSourceEvidence(before.project,asset.id,asset.sha256!,{use:'project-use',decision:'restricted',basis:'停用'});
  editor.updateProject(conflict,'收回使用许可'); await sync();
  expect(await w.planTrial({...w.piece,input:{kind:'candidate',id:candidate.id}})).toMatchObject({ok:false});
  const review = await visual.plan({...capture(),edit:{kind:'supplement-review',shotId,brief:w.piece.brief}});
  if (!review.ok) throw Error(review.message);
  expect(await w.planTrial({...w.piece,reviewId:review.supplementReview!.reviewId,input:{kind:'candidate',id:candidate.id,adapt:true}}))
    .toMatchObject({ok:false,message:expect.stringContaining('许可')});
  expect(await visual.shelf({...capture(),shotId,action:{kind:'list'}})).toMatchObject({ok:true,candidates:[candidate]});
},20000);

it.each([[false,false],[true,false],[false,true],[true,true]])('assembles hand, fingers and cuff per phase and withdraws one region then the rest (occurrence hand %s, stock cuff %s)', async (replace,stockCuff) => {
  const w = await localSkinTrialFixture();
  const { actor, body, shotId, editor, sync, visual, capture, root, projects, controller } = w;
  const { skinRecolorParts } = await import('../../src/domain/services/CharacterSkinRecolorService');
  const slots = skinRecolorParts(w.before,shotId,body.layer.id,null);
  const cuff = slots.find(row=>row.part.displayName==='右上臂')!;
  let base = w.before, hand = w.hand!;
  if (replace) {
    const asset = base.assets.find(row=>row.id===w.rows[0]!.operation.assetId);
    if (asset?.kind !== 'image') throw Error('missing replacement');
    const source = { ...hand.visual,assetId:asset.id };
    base = new CharacterPartInstanceService().replace(base,{shotId,layerId:body.layer.id,partId:hand.part.partId,source});
    hand = { ...hand,asset,visual:source };
  }
  for (const slot of [hand,cuff]) base = recordPartSourceEvidence(base, slot.asset.id, slot.asset.sha256!,
    {use:'project-use',decision:'allowed',basis:'授权分件'});
  editor.updateProject(base,'登记本件'); await sync();
  const make = async (slot: typeof hand, x: number, width: number, first: number, last: number, color: number): Promise<SupplementPiece> => {
    const { asset, part } = slot;
    const brief: SupplementBrief = { ...handBrief(w), first,last, purpose:slot===hand?'turn':'cuff',
      protect:slot===hand?[{x:4,y:3,width:2,height:2}]:[],
      target:{kind:'part',layerId:body.layer.id,characterId:actor.id,skinId:null,partId:part.partId,
        assetId:asset.id,sha256:asset.sha256!,crop:{x,y:0,width,height:asset.height}} };
    const checked = await visual.plan({...capture(),edit:{kind:'supplement-review',shotId,brief}});
    if (!checked.ok) throw Error(checked.message);
    const data = new Uint8ClampedArray(asset.width*asset.height*4).fill(color);
    for(let i=3;i<data.length;i+=4) data[i]=255;
    data[3]=0;
    return { brief, reviewId:checked.supplementReview!.reviewId, useConfirmed:true, includesProp:false, feather:0,dx:0,dy:0,
      input:{kind:'import',origin:'manual',layout:'native',png:encodeRgbaToPngBuffer({width:asset.width,height:asset.height,data}).toString('base64')} };
  };
  const pieces = [
    await make(hand,0,14,3,6,75), await make(hand,14,hand.asset.width-14,3,6,131),
    await make(cuff,0,cuff.asset.width,3,9,175), await make(hand,0,hand.asset.width,7,9,213),
  ];
  let stockId: string | undefined, stockSha: string | undefined;
  if (stockCuff) {
    stockId=randomUUID();
    const stockPath='assets/'+stockId+'.png', stockInput=pieces[2]!.input;
    if (stockInput.kind!=='import') throw Error('expected import');
    const stockBytes=Buffer.from(stockInput.png,'base64');
    stockSha=createHash('sha256').update(stockBytes).digest('hex');
    await writeFile(path.join(root,stockPath),stockBytes);
    base={...base,assets:[...base.assets,{...cuff.asset,id:stockId,relativePath:stockPath,sha256:stockSha,name:'库存袖口'}]};
    for (const use of ['project-use','adaptation','external-distribution'] as const)
      base=recordPartSourceEvidence(base,stockId,stockSha,{use,decision:'allowed',basis:'自制库存'});
    editor.updateProject(base,'登记库存袖口'); await sync();
    for (const row of pieces) {
      const checked=await visual.plan({...capture(),edit:{kind:'supplement-review',shotId,brief:row.brief}});
      if (!checked.ok || !checked.supplementReview) throw Error('missing review');
      row.reviewId=checked.supplementReview.reviewId;
    }
    pieces[2]!.input={kind:'stock',assetId:stockId,sha256:stockSha};
  }
  const plan = async (items: SupplementPiece[]) => {
    const result = await visual.plan({...capture(),edit:{kind:'supplement-try',shotId,pieces:items}});
    if(!result.ok) throw Error(result.message);
    return result;
  };
  const off = await plan(pieces.map((p,i)=>i===3?{...p,dx:2}:p));
  const correct = await plan(pieces.map((p,i)=>({...p,input:{kind:'candidate',id:off.supplementCandidates![i]!.id}})));
  const handSlots = (p: typeof correct.project) => p.supplementPlacements!.at(-1)!.slots.filter(row=>row.partId===hand.part.partId);
  expect(handSlots(off.project)[0]!.sha256).toEqual(handSlots(correct.project)[0]!.sha256);
  expect(handSlots(off.project)[1]!.sha256).not.toEqual(handSlots(correct.project)[1]!.sha256);
  const first = handSlots(correct.project)[0]!;
  const pixels = visual.readCandidateImage({projectRoot:root,assetId:first.assetId,sha256:first.sha256});
  if(!pixels?.ok||pixels.status!=='ready')throw Error('no preview');
  const image=decodePngBufferToRgba(Buffer.from(pixels.bytes));
  const old=decodePngBufferToRgba(await readFile(path.join(root,hand.asset.relativePath)));
  const pixel=(x:number,y:number)=>image.data[(y*image.width+x)*4];
  expect([pixel(5,7),pixel(19,7),pixel(4,3)]).toEqual([75,131,old.data[(3*old.width+4)*4]]);
  const save = async (token:string) => {
    const done = await controller.startVisual({...capture(),token},sync,request=>visual.commit(request));
    if(!done.ok)throw Error(done.message);
    return (await projects.open(root)).project;
  };
  const opened=await save(correct.token), receipt=opened.supplementPlacements![0]!;
  expect(receipt.sources).toHaveLength(4);
  const switches = (type: string) => receipt.switches.filter(row=>row.after.type===type).map(row=>row.after.startMs);
  const times = [3,7,10].map(frame=>frameTimeMs(frame,24));
  expect(switches('character-skin')).toEqual(times);
  expect(switches('character-part-attachment')).toEqual(replace ? times : []);
  const cuffSlots = receipt.slots.filter(row=>row.partId===cuff.part.partId);
  expect(cuffSlots[0]!.assetId).toBe(cuffSlots[1]!.assetId);
  expect(opened.assets).toHaveLength(base.assets.length+3);
  const moved={...opened,shots:opened.shots.map(s=>({...s,layers:s.layers.map(l=>l.id===body.layer.id?{...l,x:619}:l)}))};
  if (stockId && stockSha) expect(readImageSourceEvidence(opened,cuffSlots[0]!.assetId,'external-distribution').status).toBe('unknown');
  editor.updateProject(stockId && stockSha ? recordPartSourceEvidence(moved,stockId,stockSha,
    {use:'external-distribution',decision:'restricted',basis:'撤回外发许可'}) : moved,'另调站位'); await sync();
  const request=async (placementId:string, sourceIndex?:number) => {
    const reply=await visual.plan({...capture(),edit:{kind:'supplement-withdraw',shotId,placementId,sourceIndex}});
    if(!reply.ok)throw Error(reply.message);
    return save(reply.token);
  };
  const partial=await request(receipt.id,1);
  const reduced=partial.supplementPlacements!.at(-1)!;
  expect(reduced.sources.map(row=>row.candidate.id)).toEqual(receipt.sources.filter((_,i)=>i!==1).map(row=>row.candidate.id));
  expect(reduced.slots[0]!.sha256).not.toBe(first.sha256);
  expect(handSlots(partial)[1]!.assetId).toBe(handSlots(opened)[1]!.assetId);
  expect(reduced.slots.find(slot => slot.partId === cuff.part.partId)?.assetId).toBe(cuffSlots[0]!.assetId);
  if (stockCuff) expect(readImageSourceEvidence(partial,cuffSlots[0]!.assetId,'external-distribution').status).toBe('restricted');
  expect(partial.assets).toHaveLength(opened.assets.length + 1);
  const restored=await request(reduced.id);
  expect(restored.shots[0]!.layers.find(row=>row.id===body.layer.id)?.x).toBe(619);
  expect(restored.shots[0]!.timelineEvents).toEqual(base.shots[0]!.timelineEvents);
},30000);

async function orderWorkspace(newProp = false, episodeId?: string) {
  const w = await localSkinTrialFixture();
  const { shotId, capture, editor, sync } = w, { asset } = w.hand!;
  let allowed = w.before;
  for (const use of ['project-use', 'external-distribution'] as const) {
    allowed = recordPartSourceEvidence(allowed, asset.id, asset.sha256!, {use,decision:'allowed',basis:'离线回放'});
  }
  if (episodeId) allowed = ProjectSchema.parse({...allowed,seriesTemplate:{kind:'episode',
    spec:{seriesId:randomUUID(),templateId:randomUUID(),versionId:randomUUID(),version:1,slots:[],
      retain:{actors:true,sets:true,recipes:true,director:true,subtitles:true,delivery:true}},
    source:{projectId:allowed.id,projectName:allowed.name,updatedAt:allowed.updatedAt},
    episode:{episodeId,operationId:randomUUID(),productionOrder:1,storyStart:0,storyEnd:1,resourceMode:'frozen'}}});
  editor.updateProject(allowed, '本机模拟'); await sync();
  const brief: SupplementBrief = newProp ? { first:3,last:7,shotId,target:{kind:'new'},purpose:'prop',
    must:'绘一只干净的白瓷碗',free:'',references:[],protect:[] } : handBrief(w);
  const check = await w.visual.plan({...capture(),edit:{kind:'supplement-review',shotId,brief}});
  if (!check.ok || !check.supplementReview) throw Error('missing review');
  const { reviewId } = check.supplementReview;
  const account = simulationAccount();
  const sent = vi.fn<SupplementGateway['send']>(simulateImages);
  const gateway: SupplementGateway = {account:()=>account,send:sent};
  const createService = () => new GenesisVisualService({...w.options, supplementGateway:gateway});
  const visual = createService();
  const send = async (command: SupplementOrderCommand, service = visual) => service.shelf({...capture(),shotId,
    action:{kind:'order',command:SupplementOrderCommand.parse(command)}});
  const approve = (command: SupplementOrderCommand, service: GenesisVisualService) => service.shelf(SupplementShelfRequestSchema.parse({
    ...capture(), shotId, action: { kind: 'order', command, desktopApproval: true },
  }));
  const order = async (command: SupplementOrderCommand, service = visual) => {
    const reply = await send(command,service);
    if (!reply.ok || !reply.orders) throw Error(reply.ok?'no orders':reply.message);
    return reply.orders;
  };
  const expiresAt = new Date(Date.now()+3600_000).toISOString(), grantId = randomUUID();
  const authority = { kind:'authorize' as const, grantId, batchId:randomUUID(), brief, reviewId, confirmed:true as const,
    offer:account.offers[newProp ? 1 : 0]!, limits:{requests:1,images:1,minor:5},expiresAt };
  const run = {kind:'produce' as const,grantId,version:1,reviewId,operationId:randomUUID(),images:1};
  return {...w,visual,brief,review:check.supplementReview,account,authority,send,approve,order,run,sent,gateway,createService};
}

it('allows the assistant to use and reduce a desktop Images approval but not issue or expand one', async () => {
  const episodeId = randomUUID(), w = await orderWorkspace(true, episodeId);
  const { root, capture, shotId, authority } = w;
  const limits = { requests: 2, images: 2, minor: 10 };
  const offer = { ...authority.offer, provider: 'images' as const };
  const sessionId = randomUUID();
  editorProjectStore.open(root, capture().project);
  const snapshot = editorProjectStore.getSnapshot()!, instanceId = editorProjectStore.getProjectInstanceId()!;
  const session = { sessionId, instanceId, projectId: snapshot.project.id };
  const sendOnce = vi.fn(async () => { throw Error('private service detail'); });
  const reopen = () => new GenesisVisualService({ ...w.options,
    getSnapshot: file => ({ ...w.options.getSnapshot(file)!, revision: snapshot.revision, openInstanceId: instanceId }),
    imagesBroker: { account: () => ({ ...w.account, offers: [offer] }), sendOnce },
  });
  const scope = { ...capture(), baseRevision: snapshot.revision, openInstanceId: instanceId };
  const review = await reopen().plan({ ...scope, edit: { kind: 'supplement-review', shotId, brief: authority.brief } });
  if (!review.ok || !review.supplementReview) throw Error('missing review');
  const { reviewId } = review.supplementReview;
  const approval = { ...authority, reviewId, offer, episodeId, episodeLimits: limits, limits };
  const run = { ...w.run, reviewId };
  const shelf = (raw: unknown) => reopen().shelf(SupplementShelfRequestSchema.parse(raw));
  vi.stubGlobal('window', { pandaStage: { assets: { supplementShelf: shelf } } });
  const request = (order: unknown) => ({ sessionId, appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 15_000,
    command: { name: 'visual.supplement', session, expectedRevision: snapshot.revision, shotId, order } });
  const cli = (order: SupplementOrderCommand) => executeGenesisVisualCommand(
    DesktopAutomationRendererRequestSchema.parse(request(order)),
    { plan: vi.fn(), commit: vi.fn(), preview: vi.fn(), planVisual: vi.fn(), commitVisual: vi.fn() }, () => true);
  const desktop = (command: SupplementOrderCommand) => shelf({ ...scope, shotId, action: { kind: 'order', command, desktopApproval: true } });
  expect(await cli(approval)).toMatchObject({ ok: false, message: expect.stringContaining('桌面') });
  expect(DesktopAutomationRendererRequestSchema.safeParse(request({ ...approval, desktopApproval: true })).success).toBe(false);
  expect(await cli({ kind: 'history' })).toMatchObject({ ok: true, data: { orders: { grants: [], jobs: [] } } });
  expect(await desktop(approval)).toMatchObject({ ok: true, orders: { grants: [{ desktopApproved: true, version: 1 }] } });
  const revise = { kind: 'revise' as const, grantId: approval.grantId, version: 1, confirmed: true as const,
    expiresAt: approval.expiresAt, limits, episodeLimits: limits };
  for (const expansion of [
    { expiresAt: new Date(Date.parse(approval.expiresAt) + 1_000).toISOString() },
    ...['requests', 'images', 'minor'].flatMap(key => ['limits', 'episodeLimits'].map(scope => ({
      [scope]: { ...limits, [key]: 99 },
    }))),
  ]) expect(await cli({ ...revise, ...expansion })).toMatchObject({ ok: false, message: expect.stringContaining('桌面') });
  expect(sendOnce).not.toHaveBeenCalled();
  const reduced = { ...revise, limits: authority.limits, episodeLimits: authority.limits,
    expiresAt: new Date(Date.parse(revise.expiresAt) - 60_000).toISOString() };
  expect(await cli(reduced)).toMatchObject({ ok: true, data: { orders: { grants: [{ version: 2, limits: authority.limits }] } } });
  expect(await cli(run)).toMatchObject({ ok: false });
  const active = { ...run, version: 2 };
  const sent = await cli(active);
  expect(sent).toMatchObject({ ok: true, data: { orders: { jobs: [{ state: 'unknown' }] } } });
  expect(JSON.stringify(sent)).not.toContain('private service detail');
  expect(await cli({ kind: 'revoke', grantId: run.grantId, version: 2 })).toMatchObject({ ok: true });
  expect(await cli(active)).toMatchObject({ ok: true, data: { orders: { grants: [{ revoked: true }],
    jobs: [{ state: 'unknown' }], balances: [{ available: { requests: 0, images: 0 } }] } } });
  expect(await cli({ ...active, operationId: randomUUID() })).toMatchObject({ ok: false });
  expect(sendOnce).toHaveBeenCalledTimes(1);
  expect(editorProjectStore.getSnapshot()).toBe(snapshot);
}, 30000);

it('keeps legacy Images records readable but requires desktop confirmation before another delivery', async () => {
  const w = await orderWorkspace(true);
  const offer = { ...w.authority.offer, provider: 'images' as const };
  const sendOnce = vi.fn(async () => { throw Error('intercepted'); });
  const service = () => new GenesisVisualService({ ...w.options, imagesBroker: {
    account: () => ({ ...w.account, offers: [offer] }), sendOnce,
  } });
  const approval = { ...w.authority, offer };
  expect(await w.approve(approval, service())).toMatchObject({ ok: true,
    orders: { grants: [{ grantId: approval.grantId, desktopApproved: true }] } });
  // The previous file format had no distinction between an assistant's
  // confirmed flag and a button click in the properties panel.
  const file = path.join(w.options.userData!, 'part-supplements', 'orders.json');
  const journal = JSON.parse(await readFile(file, 'utf8'));
  delete journal.grants[0].grant.desktopApproved;
  await writeFile(file, JSON.stringify(journal));
  const revise = { kind: 'revise' as const, grantId: approval.grantId, version: 1, confirmed: true as const,
    limits: approval.limits, expiresAt: approval.expiresAt };
  expect(await w.order({ kind: 'history' }, service())).toMatchObject({ grants: [{ version: 1 }], jobs: [] });
  expect(await w.send(w.run, service())).toMatchObject({ ok: false, message: expect.stringContaining('桌面') });
  expect(await w.order(revise, service())).toMatchObject({ grants: [{ version: 2 }], jobs: [] });
  expect((await w.send({ ...w.run, version: 2 }, service())).ok).toBe(false);
  expect(sendOnce).not.toHaveBeenCalled();
  expect(await w.approve({ ...revise, version: 2 }, service())).toMatchObject({ ok: true,
    orders: { grants: [{ version: 3, desktopApproved: true }] } });
  expect(await w.order({ ...w.run, version: 3 }, service())).toMatchObject({ jobs: [{ state: 'unknown' }] });
  expect(sendOnce).toHaveBeenCalledTimes(1);
}, 30000);

it('approves only reviewed materials against confirmed gift credit, enforces both caps and stops a last-minute revocation', async () => {
  const w = await orderWorkspace();
  const { brief, account, authority, send, order, gateway, createService, sent, run } = w;
  const { grantId, limits, expiresAt } = authority;
  const before = w.capture();
  expect((await order({kind:'history'})).jobs).toEqual([]);
  await send({...authority,brief:{...brief,free:'扩大用途'}}).then(result=>expect(result.ok).toBe(false));
  for (const bad of [{episodeId:randomUUID()}, {offer:account.offers[1]!}, {offer:{...authority.offer,currency:'CNY' as const}},
    {expiresAt:'2020-01-01T00:00:00.000Z'}]) expect((await send({...authority,...bad})).ok).toBe(false);
  expect((await order(authority)).grants[0]?.episodeId).toBeUndefined();
  expect((await send({...run,images:2})).ok).toBe(false);
  expect((await send({...run,reviewId:'a'.repeat(64)})).ok).toBe(false);
  for (const fault of [{giftOnly:false}, {dedicatedProject:false}, {benefit:'wrong-org'}, {concurrentMicros:9_999_999},
    {expiresAt:'2020-01-01T00:00:00.000Z'}]) {
    const backup = {...account.credit};
    Object.assign(account.credit,fault);
    expect((await send(run)).ok).toBe(false);
    Object.assign(account.credit,backup);
  }
  const adjust = {kind:'revise' as const,grantId,version:1,limits:{...limits,minor:4},expiresAt,confirmed:true as const};
  await order(adjust);
  expect((await send({...run,version:2})).ok).toBe(false);
  await order({...adjust,version:2,limits:{requests:2,images:3,minor:14}});
  expect((await order({kind:'history'},createService())).jobs).toEqual([]);
  expect(sent).not.toHaveBeenCalled();
  const accepted = await order({...run,version:3,images:2});
  expect(accepted.balances[0]?.available).toEqual({requests:1,images:1,minor:5});
  expect(accepted.jobs[0]).toMatchObject({sent:true,state:'settled',images:2,estimateMicros:85000});
  expect(sent).toHaveBeenCalledTimes(1);
  const applied = accepted.grants[0]!;
  const episodeId = randomUUID();
  const episode: SupplementGrant = {...applied,episodeId,episodeLimits:{requests:1,images:1,minor:3}};
  expect(supplementBalance(episode,accepted.jobs)).toEqual({requests:1,images:1,minor:3});
  const pending: SupplementJob = {...accepted.jobs[0]!,grant:episode,state:'unknown',images:1};
  expect(supplementBalance(episode,[pending])).toEqual({requests:0,images:0,minor:0});
  const revoke = {kind:'revoke' as const,grantId,version:3};
  gateway.beforeSend = async () => {
    const mid = await order({kind:'history'},createService());
    expect(mid.jobs[1]?.state).toBe('reserved');
    await order(revoke,createService());
  };
  const next = {...run,version:3,previousId:run.operationId,operationId:randomUUID()};
  const stopped = await order(next);
  expect(stopped.jobs[1]).toMatchObject({state:'released',sent:false,reason:expect.stringContaining('撤回')});
  expect(stopped.balances).toEqual(accepted.balances);
  expect((await send({...next,operationId:randomUUID(),previousId:next.operationId})).ok).toBe(false);
  expect(sent).toHaveBeenCalledTimes(1);
  expect(w.capture()).toEqual(before);
},30000);

it('requires independent current project-use, adaptation and external permission and sends nothing on stale sessions', async () => {
  const { authority, send, order, run, sent, editor, sync, capture, hand, visual, brief, shotId } = await orderWorkspace();
  await order(authority);
  const allowed = capture().project;
  for (const use of ['project-use','adaptation','external-distribution'] as const) {
    editor.updateProject(recordPartSourceEvidence(allowed,hand!.asset.id,hand!.asset.sha256!,{use,decision:'restricted',basis:'撤权'}),'撤权');
    await sync();
    expect((await send(run)).ok).toBe(false);
    const check = await visual.plan({...capture(),edit:{kind:'supplement-review',shotId,brief}});
    if (!check.ok) throw Error(check.message);
    const response = await send({...authority,grantId:randomUUID(),reviewId:check.supplementReview!.reviewId});
    expect(response).toMatchObject({ok:false,message:expect.stringContaining('使用权')});
  }
  expect(sent).not.toHaveBeenCalled();
},30000);

it('keeps one episode ceiling across batches until explicit revision, even after service restart', async () => {
  const episodeId = randomUUID();
  const { authority, order, send, run, createService, sent, visual, capture, shotId } = await orderWorkspace(false,episodeId);
  const first = { ...authority, episodeId, episodeLimits:authority.limits };
  expect((await order(first)).episodeLimits).toEqual(first.episodeLimits);
  const brief = {...first.brief,free:'另一姿势'};
  const checked = await visual.plan({...capture(),edit:{kind:'supplement-review',shotId,brief}});
  if (!checked.ok) throw Error(checked.message);
  const next = { ...first, brief, reviewId:checked.supplementReview!.reviewId, grantId:randomUUID(), batchId:randomUUID() };
  const higher = {requests:2,images:2,minor:10};
  expect((await send({...next,episodeLimits:higher})).ok).toBe(false);
  await order(next);
  await order(run);
  const fresh = createService();
  const runNext = {...run,operationId:randomUUID(),grantId:next.grantId,reviewId:next.reviewId};
  expect((await send(runNext,fresh)).ok).toBe(false);
  const updated = await order({kind:'revise',grantId:first.grantId,version:1,confirmed:true,
    limits:first.limits,episodeLimits:higher,expiresAt:first.expiresAt},fresh);
  expect(updated.grants[1]).toMatchObject({episodeLimits:higher,limits:first.limits,version:2});
  expect(updated.balances[1]!.available).toEqual(next.limits);
  expect((await send(runNext)).ok).toBe(false);
  expect((await order({...runNext,version:2})).balances[1]!.available).toEqual({requests:0,images:0,minor:0});
  expect(sent).toHaveBeenCalledTimes(2);
},30000);

it('resumes one durable supplement intent across double submits, disconnection, partial results, duplicate bills and cancellation', async () => {
  const w = await orderWorkspace();
  const { order, send, run, authority, createService, sent, capture, shotId, gateway } = w;
  const limits = { requests:10, images:20, minor:150 };
  await order({...authority,limits});
  const before = capture();
  const history = () => order({kind:'history'},createService());
  const start = {...run,scenario:'disconnect' as const};
  const [a,b]=await Promise.all([order(start),order(start,createService())]);
  expect(a.jobs[0]!.clientId).toBe(b.jobs[0]!.clientId);
  const lost=(await history()).jobs[0]!;
  expect(lost).toMatchObject({state:'unknown',operationId:run.operationId,sent:true,reason:expect.stringContaining('断线')});
  expect(lost.requestId).toContain(lost.clientId);
  expect((await order(start,createService())).jobs).toEqual([lost]);
  expect((await send({...run,operationId:randomUUID(),previousId:lost.operationId})).ok).toBe(false);
  expect(sent).toHaveBeenCalledTimes(1);
  const proof = {kind:'reconcile' as const,operationId:lost.operationId,simulation:'not-executed' as const};
  expect((await order(proof)).balances[0]!.available).toEqual(limits);
  const next = {...run,operationId:randomUUID(),previousId:lost.operationId,images:3,scenario:'partial' as const};
  const partial = await order(next);
  expect(partial.jobs[1]).toMatchObject({received:1,state:'unknown',usage:{output_tokens:530},usageMicros:42499});
  expect(partial.account.pendingMicros).toBe(127500);
  expect((await send({...proof,operationId:next.operationId})).ok).toBe(false);
  const received = {kind:'reconcile' as const,operationId:next.operationId,simulation:'executed' as const};
  const charged = await order(received,createService());
  expect(charged.balances[0]!.available).toEqual({requests:9,images:19,minor:145});
  expect(charged.jobs[1]!.bill).toMatchObject({currency:'USD',micros:42499,scope:'request'});
  expect(await order(received)).toEqual(charged);
  const late = {...run,operationId:randomUUID(),previousId:next.operationId,scenario:'late' as const};
  expect((await order(late)).jobs[2]).toMatchObject({state:'unknown',candidateIds:[]});
  await order({kind:'cancel',operationId:late.operationId});
  const newlyOpen = createService();
  const final = await order({...received,operationId:late.operationId},newlyOpen);
  expect(final.jobs[2]).toMatchObject({cancelled:true,state:'settled',received:1,usageMicros:42499});
  expect(final.account.pendingMicros).toBe(0);
  const shelf=await newlyOpen.shelf({...capture(),shotId,action:{kind:'list'}});
  if(!shelf.ok) throw Error(shelf.message);
  expect(shelf.candidates.map(row=>row.id).sort()).toEqual(final.jobs.flatMap(row=>row.candidateIds).sort());
  expect(shelf.candidates.every(row=>row.origin==='simulation' && row.operationId)).toBe(true);
  expect(shelf.candidates).toHaveLength(2);
  expect(sent).toHaveBeenCalledTimes(3);
  const cancelled = {...run,operationId:randomUUID(),previousId:late.operationId};
  gateway.beforeSend=async()=>{await order({kind:'cancel',operationId:cancelled.operationId});};
  expect((await order(cancelled)).jobs[3]).toMatchObject({cancelled:true,sent:false,state:'released'});
  expect(sent).toHaveBeenCalledTimes(3);
  expect(capture()).toEqual(before);
},30000);

it('keeps precise supplement usage, releases only confirmed failures and retains overages separately from project bills', async () => {
  const { order, run, authority, sent, createService }=await orderWorkspace();
  const limits={requests:15,images:25,minor:250};
  await order({...authority,limits});
  let previousId: string|undefined;
  for(const [scenario,reason] of [['before','发送前'],['rate-limit','限速'],['exhausted','耗尽'],['rejected','拒绝']] as const){
    const operationId=randomUUID();
    const response=await order({...run,scenario,operationId,previousId},createService());
    expect(response.jobs.at(-1)).toMatchObject({state:'released',sent:scenario!=='before',reason:expect.stringContaining(reason)});
    expect(response.balances[0]!.available).toEqual(limits);
    previousId=operationId;
  }
  expect(sent).toHaveBeenCalledTimes(3);
  const over={...run,scenario:'over' as const,previousId,operationId:randomUUID()};
  const paid=await order(over);
  expect(paid.jobs.at(-1)).toMatchObject({state:'settled',usageMicros:42499,bill:{micros:53001}});
  expect(paid.balances[0]!.available.minor).toBe(244);
  const broken={...run,scenario:'broken' as const,previousId:over.operationId,operationId:randomUUID(),images:2};
  const images=await order(broken);
  expect(images.jobs.at(-1)).toMatchObject({state:'settled',received:2,invalid:1});
  expect(images.jobs.at(-1)!.candidateIds).toHaveLength(1);
  const aggregate={...run,previousId:broken.operationId,scenario:'aggregate' as const,operationId:randomUUID()};
  const result = await order(aggregate);
  expect(result.jobs.at(-1)).toMatchObject({state:'unknown',bill:{scope:'project-day'},usageMicros:42499});
  expect(result.account.pendingMicros).toBe(42500);
  expect((await order({kind:'history'},createService()))).toEqual(result);
},30000);

it('never resends after restart, releases an interrupted pre-send and cannot use the same bill twice', async () => {
  const w = await orderWorkspace();
  const { sent, authority, run, order, createService, options } = w;
  await order({...authority,limits:{requests:4,images:4,minor:20}});
  const first=await order({...run,scenario:'timeout'});
  expect(first.jobs[0]).toMatchObject({state:'unknown',sent:true});
  expect((await order(run,createService())).jobs).toEqual(first.jobs);
  const filename=path.join(options.userData!,'part-supplements','orders.json');
  const data=JSON.parse(await readFile(filename,'utf8'));
  const interruptedId=randomUUID();
  data.jobs.push({owner:data.jobs[0].owner,job:{...data.jobs[0].job,operationId:interruptedId,state:'reserved',sent:false}});
  await writeFile(filename,JSON.stringify(data));
  const recovered=await order({kind:'history'},createService());
  expect(recovered.jobs[1]).toMatchObject({state:'released',sent:false});
  expect(recovered.account.pendingMicros).toBe(42500);
  expect(sent).toHaveBeenCalledTimes(1);
  const settled=await order({kind:'reconcile',operationId:run.operationId,simulation:'executed'});
  const duplicate=settled.jobs[0]!;
  sent.mockResolvedValueOnce({requestId:duplicate.requestId,receiptId:duplicate.receiptId,bill:duplicate.bill,billedImages:1});
  const later=await order({...run,operationId:randomUUID(),previousId:interruptedId});
  expect(later.jobs[2]).toMatchObject({state:'unknown',reason:expect.stringContaining('其他原单')});
  expect(later.jobs.filter(job=>job.state==='settled')).toHaveLength(1);
},30000);

it('posts exactly one credential-free Images edit to a memory transport, with only reviewed PNGs, and waits for a specific bill', async () => {
  const w = await orderWorkspace();
  const { authority,account,brief,shotId,capture,order,send,run,options }=w;
  const target = brief.target;
  if(target.kind!=='part') throw Error('hand expected');
  const reviewBrief={...brief,protect:[{x:1,y:1,width:3,height:4}],
    references:[{shotId,assetId:target.assetId,sha256:target.sha256,layerId:target.layerId,partId:target.partId,
      frame:3,crop:{...target.crop,width:8,height:8}}]};
  const checked=await w.visual.plan({...capture(),edit:{kind:'supplement-review',shotId,brief:reviewBrief}});
  if(!checked.ok || !checked.supplementReview) throw Error('missing review');
  const material=checked.supplementReview;
  const { simulatedImages }=await import('../../src/main/services/supplement-receipts');
  const output=simulatedImages(material,1);
  const usage={input_tokens:11,output_tokens:120,input_tokens_details:{text_tokens:5,image_tokens:6},total_tokens:131};
  const memory=vi.fn<(request:Request)=>Promise<Response>>(async ()=>Response.json({data:[{b64_json:output[0]}],usage},
    {headers:{'x-request-id':'req-local-only'}}));
  const bill=vi.fn(async()=>({requestId:'req-local-only',receiptId:'invoice-one',billedImages:1,
    bill:{currency:'USD' as const,date:'2026-01-01',scope:'request' as const,micros:41452}}));
  // Exercise the production contract against an in-memory fake only.
  const offer={...authority.offer,provider:'images' as const};
  const service=new GenesisVisualService({...options,imagesBroker:{account:()=>({...account,offers:[offer]}),
    sendOnce:memory,lookup:bill}});
  const reviewId=material.reviewId;
  const approved={...authority,offer,brief:reviewBrief,reviewId};
  expect((await w.approve({...approved,offer:{...offer,model:'other-model'}},service)).ok).toBe(false);
  expect(await w.approve(approved,service)).toMatchObject({ ok: true,
    orders: { grants: [{ grantId: approved.grantId, desktopApproved: true }] } });
  expect((await send({...run,reviewId,scenario:'ok'},service)).ok).toBe(false);
  expect((await send({...run,reviewId,images:2},service)).ok).toBe(false);
  expect(memory).not.toHaveBeenCalled();
  const orderResult=await order({...run,reviewId},service);
  const job=orderResult.jobs[0]!;
  expect(job).toMatchObject({state:'unknown',requestId:'req-local-only',received:1,usage});
  expect(job.bill).toBeUndefined();
  expect(job.candidateIds).toHaveLength(1);
  expect(memory).toHaveBeenCalledTimes(1);
  const request=memory.mock.calls[0]![0];
  expect(request.url).toBe('https://api.openai.com/v1/images/edits');
  expect(request.redirect).toBe('error');
  expect(request.credentials).toBe('omit');
  expect([...request.headers.keys()]).toEqual(['content-type','x-client-request-id']);
  expect(request.headers.get('X-Client-Request-Id')).toBe(job.clientId);
  const body=await request.formData();
  expect([...body.keys()]).toEqual(['model','prompt','size','quality','output_format','background','n','image[]','image[]','mask']);
  expect(body.get('model')).toBe(offer.model);
  expect(body.get('n')).toBe('1');
  expect(body.get('prompt')).toBe(material.prompt);
  expect(body.get('output_format')).toBe('png');
  expect(body.get('size')).toBe('1024x1024');
  expect(body.get('quality')).toBe('medium');
  expect(body.get('background')).toBe('transparent');
  for(const [i,file] of [...body.getAll('image[]'),body.get('mask')].entries()){
    if(!file || typeof file==='string')throw Error('expected PNG');
    expect(file.name).toBe(['target.png','reference-1.png','mask.png'][i]);
    expect(Buffer.from(await file.arrayBuffer()).toString('base64')).toBe(i===2 ? material.mask : material.images[i]!.png);
  }
  const receipt={kind:'reconcile' as const,operationId:job.operationId};
  expect((await send({...receipt,simulation:'executed'},service)).ok).toBe(false);
  const paid=await order(receipt,service);
  expect(paid.jobs[0]?.bill?.micros).toBe(41452);
  expect((await order(receipt,service))).toEqual(paid);
  expect(bill).toHaveBeenCalledTimes(1);
  expect(memory).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(paid)).not.toContain(material.images[0]!.png);
},30000);

it('keeps a delayed Images hand as an old candidate and adapts it only by explicit choice', async () => {
  const w=await orderWorkspace();
  const {shotId,brief,order,authority,run,editor,sync,capture,visual,sent,controller}=w;
  await order(authority);
  await order({...run,scenario:'late'});
  const previous=capture().project;
  const moved={...previous,shots:previous.shots.map(shot=>({...shot,layers:shot.layers.map(layer=>
    layer.id===w.body.layer.id ? {...layer,x:907} : layer)}))};
  editor.updateProject(moved,'调整原镜');await sync();
  const bill=await order({kind:'reconcile',operationId:run.operationId,simulation:'executed'});
  const id=bill.jobs[0]!.candidateIds[0]!;
  expect(capture().project).toEqual(moved);
  const reviewed=await visual.plan({...capture(),edit:{kind:'supplement-review',shotId,brief}});
  if(!reviewed.ok)throw Error(reviewed.message);
  const reviewId=reviewed.supplementReview!.reviewId;
  const fit=(adapt:boolean)=>visual.plan({...capture(),edit:{kind:'supplement-try',shotId,pieces:[{
    reviewId,brief,feather:0,dx:0,dy:0,input:{kind:'candidate',id,adapt},useConfirmed:true,includesProp:false,
  }]}});
  expect(await fit(false)).toMatchObject({ok:false,message:expect.stringContaining('旧版')});
  const trial=await fit(true);
  if(!trial.ok)throw Error(trial.message);
  const adopt=await controller.startVisual({...capture(),token:trial.token},sync,r=>visual.commit(r));
  if(!adopt.ok)throw Error(adopt.message);
  const reopened=(await w.projects.open(w.root)).project;
  expect(reopened.supplementPlacements![0]!.sources[0]!.candidate).toMatchObject({origin:'simulation',id,operationId:run.operationId});
  const remove=await visual.plan({...capture(),edit:{kind:'supplement-withdraw',shotId,placementId:trial.token}});
  if(!remove.ok)throw Error(remove.message);
  expect((await controller.startVisual({...capture(),token:remove.token},sync,r=>visual.commit(r))).ok).toBe(true);
  expect(capture().project.shots[0]!.layers.find(row=>row.id===w.body.layer.id)?.x).toBe(907);
  expect(await order({kind:'history'})).toEqual(bill);
  expect(sent).toHaveBeenCalledTimes(1);
},30000);

it('generates one independently approved prop without borrowing hand permission, previews its contact and withdraws after a reopen', async () => {
  const w = await orderWorkspace(true);
  const { run, send, order, authority, account, capture, shotId, editor, sync, controller, visual, brief } = w;
  const { reviewId } = authority;
  expect(w.review).toMatchObject({images:[]});
  expect(w.review.mask).toBeUndefined();
  expect((await send(run)).ok).toBe(false);
  expect((await send({...authority,offer:account.offers[0]!})).ok).toBe(false);
  await order(authority);
  expect((await send({...run,images:2})).ok).toBe(false);
  const before=capture().project;
  const [left,right]=await Promise.all([order(run),order(run,w.createService())]);
  expect(right.jobs[0]!.clientId).toBe(left.jobs[0]!.clientId);
  expect(w.sent).toHaveBeenCalledTimes(1);
  const result=await order({kind:'history'});
  const job=result.jobs[0]!;
  expect(job).toMatchObject({state:'settled',received:1,grant:{offer:{tool:'generate',model:'gpt-image-2.6-flare'}}});
  const pose={x:640,y:576,width:160,anchor:'bottom' as const};
  const piece:SupplementPiece={brief,reviewId,input:{kind:'candidate',id:job.candidateIds[0]!},useConfirmed:true,
    includesProp:false,dx:0,dy:0,feather:0,pose};
  const tryProp=(draft:SupplementPiece)=>visual.plan({...capture(),edit:{kind:'supplement-try',shotId,pieces:[draft]}});
  expect((await tryProp({...piece,useConfirmed:false})).ok).toBe(false);
  const rejected=await tryProp({...piece,pose:{...pose,x:520,anchor:'center'}});
  if(!rejected.ok)throw Error(rejected.message);
  expect(rejected.project.shots[0]!.layers.find(row=>row.id===rejected.layerId)).toMatchObject({x:520,y:576});
  expect(capture().project).toEqual(before);
  expect((await w.projects.open(w.root)).project.assets).toEqual(before.assets);
  const chosen=await tryProp(piece);
  if(!chosen.ok)throw Error(chosen.message);
  const prop=chosen.project.shots[0]!.layers.find(row=>row.id===chosen.layerId)!;
  const image=chosen.project.assets.at(-1)!;
  if(image.kind!=='image')throw Error('expected image');
  expect(image.width*prop.scaleX).toBeCloseTo(160);
  expect(prop.y+image.height*prop.scaleY/2).toBeCloseTo(576);
  const at=(frame:number)=>evaluateExportShotAtTime(chosen.project,chosen.project.shots[0]!,frameTimeMs(frame,24))
    .layers.find(row=>row.id===chosen.layerId)?.visible ?? false;
  expect([2,3,7,8].map(at)).toEqual([false,true,true,false]);
  const save=await controller.startVisual({...capture(),token:chosen.token},sync,r=>visual.commit(r));
  if(!save.ok)throw Error(save.message);
  const reopened=(await w.projects.open(w.root)).project;
  const stored=reopened.supplementArtwork![0]!;
  expect(stored).toMatchObject({pose,candidate:{origin:'simulation',operationId:run.operationId}});
  expect(reopened.assets).toHaveLength(before.assets.length+1);
  expect(reopened.shots[0]!.layers.find(row=>row.id===stored.layerId)?.source).toMatchObject({assetId:stored.assetId});
  expect((await visual.shelf({...capture(),shotId,action:{kind:'remove',id:stored.candidate.id,sha256:stored.candidate.sha256}})).ok).toBe(false);
  editor.updateProject({...reopened,shots:reopened.shots.map(shot=>({...shot,layers:shot.layers.map(l=>
    l.id===w.body.layer.id?{...l,x:431}:l)}))},'原镜手修');await sync();
  const plan=await visual.plan({...capture(),edit:{kind:'supplement-withdraw',shotId,placementId:stored.id}});
  if(!plan.ok)throw Error(plan.message);
  const final=await controller.startVisual({...capture(),token:plan.token},sync,r=>visual.commit(r));
  if(!final.ok)throw Error(final.message);
  expect(final.removed).toBe(true);
  expect(final.project.shots[0]!.layers.some(row=>row.id===stored.layerId)).toBe(false);
  expect(final.project.shots[0]!.layers.find(row=>row.id===w.body.layer.id)?.x).toBe(431);
  expect(final.project.shots[0]!.timelineEvents).toEqual(before.shots[0]!.timelineEvents);
  expect(await order({kind:'history'})).toEqual(result);
},30000);

it('keeps generation text-only through the memory transport and never auto-retries a refused prop', async () => {
  const w=await orderWorkspace(true);
  const memory=vi.fn<(request:Request)=>Promise<Response>>(async()=>Response.json(
    {error:{code:'insufficient_quota',message:'private detail must never cross the boundary'}},{status:429}));
  const offer={...w.authority.offer,provider:'images' as const,model:'authorized-prop',perImageMicros:31549};
  const service=new GenesisVisualService({...w.options,imagesBroker:{
    account:()=>({...w.account,offers:[offer]}),sendOnce:memory}});
  expect(await w.approve({...w.authority,offer},service)).toMatchObject({ ok: true,
    orders: { grants: [{ grantId: w.authority.grantId, desktopApproved: true }] } });
  const response=await w.order(w.run,service);
  expect(response.jobs[0]).toMatchObject({state:'unknown',reason:expect.stringContaining('额度'),estimateMicros:31549});
  expect(await w.order(w.run,service)).toEqual(response);
  expect(memory).toHaveBeenCalledTimes(1);
  const request=memory.mock.calls[0]![0];
  expect(request.url).toBe('https://api.openai.com/v1/images/generations');
  expect(request.headers.get('Content-Type')).toBe('application/json');
  expect(await request.json()).toEqual({model:offer.model,prompt:w.review.prompt,n:1,output_format:'png',
    background:'transparent',size:'1024x1024',quality:'medium'});
  expect(JSON.stringify(response)).not.toContain('private detail');
},30000);

it('reuses the registered gap layer under a walking actor, keeping current floor protection after moving a table', async () => {
  const w=await workspace();
  const { capture, shotId, editor, sync, createRole, plan, commit, root, projects, visual, controller }=w;
  const base=await commit({kind:'create',shotId,art:{style:'solid',color:'#654321'},placeholder:false});
  const scene=base.project.shots[0]!.layers.find(row=>row.id===base.visualLayerId)!;
  const src=scene.source;
  if(src.kind!=='asset')throw Error('missing background');
  const old=base.project.assets.find(row=>row.id===src.assetId)!;
  if(old.kind!=='image') throw Error('missing background image');
  editor.updateProject(recordPartSourceEvidence(base.project,old.id,old.sha256!,
    {use:'project-use',decision:'allowed',basis:'离线合成'}),'本镜使用许可');
  await sync();
  const crop={x:190,y:120,width:100,height:46}, protect={x:200,y:130,width:4,height:4};
  const cut=await commit({kind:'prop-cutout',shotId,backgroundLayerId:scene.id,sourceVersion:old.sha256!,crop,
    foreground:{kind:'crop'},repair:{kind:'color-fill',color:'#778899'}});
  await createRole();
  const current=capture().project;
  const actor=current.characters.find(row=>row.mode==='adaptive-parts')!;
  const layer=new LayerService().createFromAdaptiveCharacter(current,shotId,actor.id,{x:760,y:570});
  const moved=applyPresetEvents(layer.project,shotId,createPresetEvents(layer.project,shotId,layer.layer.id,'move-to',
    {startMs:0,durationMs:1000,targetX:1160,targetY:570}));
  editor.updateProject({...moved,shots:moved.shots.map(shot=>({...shot,layers:shot.layers.map(row=>
    row.id===cut.visualLayerId ? {...row,x:1400} : row)}))},'移桌，人物从原位经过');
  await sync();
  const before=capture().project, original=await readFile(path.join(root,old.relativePath));
  const brief:SupplementBrief={shotId,first:0,last:47,purpose:'floor',must:'补齐地面，不画桌子',free:'',protect:[protect],
    references:[],target:{kind:'backdrop',layerId:scene.id,assetId:old.id,sha256:old.sha256!,crop,propLayerId:cut.visualLayerId}};
  const local=await plan({kind:'supplement-review',shotId,brief});
  expect(local.supplementReview!.images[0]).toMatchObject({use:'allowed',external:'unknown'});
  const returned=decodePngBufferToRgba(original);
  for(let i=0;i<returned.data.length;i+=4)returned.data.set([25,87,63,255],i);
  const piece:SupplementPiece={brief,reviewId:local.supplementReview!.reviewId,dx:0,dy:0,feather:0,useConfirmed:true,includesProp:false,
    input:{kind:'import',layout:'native',origin:'manual',png:encodeRgbaToPngBuffer(returned).toString('base64')}};
  const preview=await plan({kind:'supplement-try',shotId,pieces:[piece]});
  const proposed=preview.project.shots[0]!;
  const patch=proposed.layers.find(row=>row.id===preview.layerId)!;
  expect(patch.x).toBeCloseTo(scene.x);
  expect(patch.y).toBeCloseTo(scene.y+8*scene.scaleY);
  expect(patch.zIndex).toBeGreaterThan(proposed.layers.find(row=>row.id===scene.id)!.zIndex);
  expect(patch.zIndex).toBeLessThan(proposed.layers.find(row=>row.id===layer.layer.id)!.zIndex);
  const passing=evaluateExportShotAtTime(preview.project,proposed,500);
  expect(passing.layers.find(row=>row.id===layer.layer.id)!.x).toBeCloseTo(960);
  expect(capture().project).toEqual(before);
  const reply=await controller.startVisual(preview.request,sync,next=>visual.commit(next));
  if(!reply.ok)throw Error(reply.message);
  const saved=(await projects.open(root)).project;
  const added=saved.assets.find(row=>row.id===saved.supplementArtwork![0]!.assetId)!;
  expect(added).toMatchObject({width:100,height:46,derivedSource:{origin:'gap-patch',gapPatch:{basis:'supplement',crop}}});
  const actual=decodePngBufferToRgba(await readFile(path.join(root,added.relativePath)));
  const pixel=(x:number,y:number)=>[...actual.data.slice((100*y+x)*4,(100*y+x+1)*4)];
  expect(pixel(0,0)).toEqual([25,87,63,255]);
  expect(pixel(11,11)).toEqual([119,136,153,255]);
  expect(await readFile(path.join(root,old.relativePath))).toEqual(original);
  const undone=await commit({kind:'supplement-withdraw',shotId,placementId:preview.token});
  expect(undone.project.shots[0]!.layers.find(row=>row.id===cut.visualLayerId)?.x).toBe(1400);
  expect(undone.project.shots[0]!.timelineEvents).toEqual(before.shots[0]!.timelineEvents);
},30000);

async function settledLocalSkinTrialFixture() {
  const context=await localSkinTrialFixture();
  const {root,options,shotId,capture,body,rows,before,edit,plan}=context;
  const a=await plan(edit);
  expect(a).toMatchObject({ok:true,localTrialBudget:{consumed:1,known:1}});
  const b=await plan({...edit,skinName:'乙',parts:[rows[1]!]});
  expect(b).toMatchObject({ok:true,localTrialBudget:{consumed:2,known:2}});
  const final=await plan({...edit,skinName:'合并',parts:rows});
  expect(final).toMatchObject({ok:true,localTrialBudget:{consumed:3,known:3}});
  const {createRepairBudgetStore}=await import('../../src/main/ipc/desktop-automation-repair-budget');
  const store=createRepairBudgetStore(options.userData!);
  const directory=await store.locateSkinTrial({root,projectId:before.id,shotId,layerId:body.layer.id,batchId:edit.localTrialBatch!});
  const recoveredService=new GenesisVisualService(options);
  const recoveredA=await recoveredService.plan({...capture(),edit});
  expect(recoveredA).toEqual({...a,localTrialBudget:{limit:3,consumed:3,known:3}});
  return {...context, directory, a,b,final,recoveredService,recoveredA};
}

function missingCompletionProbe(probePath:string,receiptPath:string,receiptBytes:Buffer) {
  return async (run:()=>Promise<void>, substitute=false)=>{
    let removed=false;
    const probe=vi.spyOn(windowsVolume,'queryWindowsFileAvailability').mockImplementation(async file=>{
      if(!removed && file===probePath){
        removed=true;
        if(substitute) await writeFile(receiptPath,JSON.stringify({...JSON.parse(receiptBytes.toString('utf8')),candidateId:randomUUID()}));
        else await rm(receiptPath);
      }
      return 'local';
    });
    try { await run(); expect(removed).toBe(true); }
    finally { probe.mockRestore(); await writeFile(receiptPath,receiptBytes); }
  };
}

async function assertCombinedSkinTrialAdoption(context: Awaited<ReturnType<typeof localSkinTrialFixture>> &
  {a:GenesisVisualPlanResponse;b:GenesisVisualPlanResponse;final:GenesisVisualPlanResponse;recoveredService:GenesisVisualService}) {
  const {projects,controller,actor,capture,sync,rows,edit,root,before,editor,a,b,final,recoveredService}=context;
  if (!final.ok || !a.ok || !b.ok) throw new Error('missing candidate');
  expect(await recoveredService.plan({...capture(),edit:{...edit,skinName:'合并',parts:rows}})).toEqual(final);
  const result=await controller.startVisual({...capture(),token:final.token},sync,next=>recoveredService.commit(next));
  expect(result.ok).toBe(true);
  const reopened=(await projects.open(root)).project;
  const adopted=reopened.characters.find(row=>row.id===actor.id);
  if (adopted?.mode!=='adaptive-parts') throw new Error('missing actor');
  expect(adopted.skins?.some(row=>row.id===a.skinId || row.id===b.skinId)).toBe(false);
  expect(adopted.skins?.find(row=>row.id===final.skinId)?.partImages).toMatchObject({
    [rows[0]!.partId]:{assetId:rows[0]!.operation.assetId},[rows[1]!.partId]:{assetId:rows[1]!.operation.assetId},
  });
  expect(reopened.shots).toEqual(before.shots);
  expect(reopened.assets).toEqual(before.assets);
  expect(editor.undo()).toBe(true);
  expect(capture().project).toEqual(before);
}

it('B50 accounts exact authorized local trials, pauses at three, and adopts only the combined selection with one undo', async () => {
  const context=await localSkinTrialFixture();
  const {root,visual,options,shotId,capture,sync,body,rows,hand,before,saved,edit,plan}=context;

  expect(await plan({...edit,parts:[{...rows[0]!,operation:{kind:'replace',assetId:hand!.asset.id,sha256:hand!.asset.sha256!}}]}))
    .toMatchObject({ok:false,message:expect.stringContaining('工程使用许可')});
  const a=await plan(edit);
  expect(a).toMatchObject({ok:true,localTrialBudget:{consumed:1,known:1}});
  // A missing request index cannot turn an already claimed exact trial
  // into a fresh request; test before this batch reaches its limit.
  const { createRepairBudgetStore } = await import('../../src/main/ipc/desktop-automation-repair-budget');
  const store=createRepairBudgetStore(options.userData!);
  const directory=await store.locateSkinTrial({root,projectId:before.id,shotId,layerId:body.layer.id,batchId:edit.localTrialBatch!});
  const firstClaim=JSON.parse(await readFile(path.join(directory,'1.claim'),'utf8'));
  const firstRequestPath=path.join(directory,firstClaim.attemptId.toLowerCase()+'.request');
  const firstRequestBytes=await readFile(firstRequestPath);
  await rm(firstRequestPath);
  try {
    expect(await plan(edit)).toMatchObject({ok:false,uncertain:true,localTrialBudget:{limit:3,consumed:1,known:1}});
    expect(await new GenesisVisualService(options).plan({...capture(),edit})).toMatchObject({ok:false,uncertain:true,localTrialBudget:{limit:3,consumed:1,known:1}});
    expect(await store.read(directory)).toMatchObject({consumed:1,known:1});
    expect(await readFile(path.join(root,'project.json'))).toEqual(saved);
  } finally { await writeFile(firstRequestPath,firstRequestBytes); }
  expect(await plan(edit)).toEqual(a);
  const b=await plan({...edit,skinName:'乙',parts:[rows[1]!]});
  expect(b).toMatchObject({ok:true,localTrialBudget:{consumed:2,known:2}});
  const final=await plan({...edit,skinName:'合并',parts:rows});
  expect(final).toMatchObject({ok:true,localTrialBudget:{consumed:3,known:3}});
  expect(await plan({...edit,skinName:'超额'})).toMatchObject({ok:false,localTrialBudget:{consumed:3,known:3}});
  editorProjectStore.open(root,before);
  try {
    const sessionId=randomUUID();
    const reply=await executeGenesisVisualCommand(DesktopAutomationRendererRequestSchema.parse({
      appVersion:'test',requestId:randomUUID(),sessionId,deadlineMs:Date.now()+5000,
      command:{name:'visual.plan',session:{sessionId,projectId:before.id,instanceId:editorProjectStore.getProjectInstanceId()},
        edit:{...edit,skinName:'Agent 超额'}},
    }),{planVisual:(request:GenesisVisualPlanRequest)=>visual.plan({...capture(),edit:request.edit}),
      commitVisual:()=>{throw Error('plan cannot commit');}} as never,()=>true);
    expect(DesktopAutomationResultSchema.parse(reply)).toMatchObject({ok:false,localTrialBudget:{limit:3,consumed:3,known:3}});
  } finally {editorProjectStore.clear();}

  expect(await plan(edit)).toMatchObject({ok:true,localTrialBudget:{consumed:3,known:3}});
  expect(await plan({...edit,skinName:'合并',parts:[...rows].reverse()})).toEqual(final);
  const recoveredService = new GenesisVisualService(options);
  const recoveredA = await recoveredService.plan({...capture(),edit});
  expect(recoveredA).toEqual({...a,localTrialBudget:{limit:3,consumed:3,known:3}});
  // The candidate remains identical after an actual new service and a new
  // transient editor instance/revision, given the same exact project contents.
  const newScope={...capture(),openInstanceId:capture().openInstanceId+1,baseRevision:capture().baseRevision+1};
  const reopenedService=new GenesisVisualService({...options,getSnapshot:root=>{
    const active=options.getSnapshot(root);
    return active && {...active,openInstanceId:newScope.openInstanceId,revision:newScope.baseRevision};
  }});
  expect(await reopenedService.plan({...newScope,edit})).toEqual(recoveredA);
  // Eviction from the six-item in-memory window must not consume a fourth slot.
  for (let index=0;index<7;index++) expect(await visual.plan({...capture(),edit:{...edit,localTrialBatch:undefined,skinName:'普通试装'+index}})).toMatchObject({ok:true});
  expect(await plan(edit)).toEqual(recoveredA);

  expect(capture().project).toEqual(before);
  expect(await readFile(path.join(root,'project.json'))).toEqual(saved);
  await assertCombinedSkinTrialAdoption({...context,a,b,final,recoveredService});
  // A fresh batch after adopting and undoing the exhausted batch has its
  // own allowance, even in the same live project and Main service.
  await sync();
  expect(await plan({...edit,localTrialBatch:randomUUID()})).toMatchObject({ok:true,localTrialBudget:{consumed:1,known:1}});
});

it('B50 refuses preview when a source or settled receipt changes, including exact final read races', async () => {
  const {root,visual,options,capture,rows,before,saved,edit,directory,recoveredService,recoveredA}=await settledLocalSkinTrialFixture();
  // Exact source and donor bytes are both mandatory for a retained comparison.
  for (const assetId of [rows[0]!.sourceAssetId,rows[0]!.operation.assetId]) {
    const asset=before.assets.find(row=>row.id===assetId)!;
    const file=path.join(root,asset.relativePath);
    const bytes=await readFile(file);
    await writeFile(file,Buffer.concat([bytes,Buffer.from('changed byte content')]));
    try {
      expect(await visual.plan({...capture(),edit})).toMatchObject({ok:false,uncertain:true,localTrialBudget:{limit:3,consumed:3,known:3}});
      expect(await new GenesisVisualService(options).plan({...capture(),edit})).toMatchObject({ok:false,uncertain:true,localTrialBudget:{limit:3,consumed:3,known:3}});
    } finally { await writeFile(file,bytes); }
    expect(await new GenesisVisualService(options).plan({...capture(),edit})).toEqual(recoveredA);
  }
  // Missing completion evidence must stay uncertain rather than replaying the attempt.
  const receiptPath=path.join(directory,'1.result');
  const receiptBytes=await readFile(receiptPath);
  await rm(receiptPath);
  try {
    expect(await new GenesisVisualService(options).plan({...capture(),edit})).toMatchObject({ok:false,uncertain:true,localTrialBudget:{limit:3,consumed:3,known:2}});
    expect(await visual.plan({...capture(),edit})).toMatchObject({ok:false,uncertain:true,localTrialBudget:{limit:3,consumed:3,known:2}});
    if (!recoveredA.ok) throw Error('missing original candidate');
    expect(await recoveredService.commit({...capture(),token:recoveredA.token})).toMatchObject({ok:false,uncertain:true});
  } finally { await writeFile(receiptPath,receiptBytes); }
  expect(await new GenesisVisualService(options).plan({...capture(),edit})).toEqual(recoveredA);
  const probeAsset=before.assets.find(row=>row.id===rows[0]!.sourceAssetId)!;
  const probePath=path.join(root,probeAsset.relativePath);
  const withMissingCompletionDuringProbe=missingCompletionProbe(probePath,receiptPath,receiptBytes);
  // Delete the exact known completion while checking actual files, not merely
  // before the request starts. Neither the live cache nor cold rehydration
  // may return a stale successful candidate.
  for(const owner of [recoveredService,new GenesisVisualService(options)]){
    await withMissingCompletionDuringProbe(async()=>{
      expect(await owner.plan({...capture(),edit})).toMatchObject({ok:false,uncertain:true,localTrialBudget:{limit:3,consumed:3,known:2}});
    });
    expect(await owner.plan({...capture(),edit})).toEqual(recoveredA);
    await withMissingCompletionDuringProbe(async()=>{
      expect(await owner.plan({...capture(),edit})).toMatchObject({ok:false,uncertain:true,localTrialBudget:{limit:3,consumed:3,known:3}});
    },true);
    expect(await owner.plan({...capture(),edit})).toEqual(recoveredA);
  }
  // Intercept the exact LAST result bytes (after lookup, count, and PNG checks),
  // not the earlier probe. A returned Buffer is no longer an owner witness
  // if its pathname is moved/replaced before the async read returns.
  const actualFs=await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  const withChangedCompletionRead=async (nth:number,run:()=>Promise<void>, substitute=false, target=receiptPath)=>{
    const originalBytes=await actualFs.readFile(target);
    let reads=0, changed=false;
    const reader=vi.mocked(fsPromises.readFile);
    reader.mockImplementation((async (...args: Parameters<typeof fsPromises.readFile>)=>{
      const bytes=await actualFs.readFile(...args);
      if(args[0]===receiptPath && ++reads===nth){
        changed=true;
        await rm(target);
        if(substitute) await writeFile(target,JSON.stringify({...JSON.parse(originalBytes.toString('utf8')),candidateId:randomUUID()}));
      }
      return bytes;
    }) as typeof fsPromises.readFile);
    try { await run(); expect(changed).toBe(true); }
    finally { reader.mockImplementation(actualFs.readFile); await writeFile(target,originalBytes); }
  };
  for(const owner of [recoveredService,new GenesisVisualService(options)]){
    await withChangedCompletionRead(3,async()=>{
      expect(await owner.plan({...capture(),edit})).toMatchObject({ok:false,uncertain:true,localTrialBudget:{limit:3,consumed:3,known:2}});
    });
    expect(await owner.plan({...capture(),edit})).toEqual(recoveredA);
    await withChangedCompletionRead(3,async()=>{
      expect(await owner.plan({...capture(),edit})).toMatchObject({ok:false,uncertain:true,localTrialBudget:{limit:3,consumed:3,known:3}});
    },true);
    expect(await owner.plan({...capture(),edit})).toEqual(recoveredA);
  }
  // Earlier owner leaves are part of the same witnessed generation. Even if
  // the final result bytes are intact, losing its request or matching claim
  // during that read cannot yield a successful preview.
  const claimPath=path.join(directory,'1.claim');
  const requestPath=path.join(directory,JSON.parse(await readFile(claimPath,'utf8')).attemptId.toLowerCase()+'.request');
  for (const leaf of [claimPath,requestPath]) {
    await withChangedCompletionRead(3,async()=>{
      expect(await recoveredService.plan({...capture(),edit})).toMatchObject({ok:false,uncertain:true});
    },false,leaf);
    expect(await recoveredService.plan({...capture(),edit})).toEqual(recoveredA);
  }
  expect(capture().project).toEqual(before);
  expect(await readFile(path.join(root,'project.json'))).toEqual(saved);
});

it('B50 refuses adoption when the exact chosen completion changes during native commit, then recovers safely', async () => {
  const context=await settledLocalSkinTrialFixture();
  const {root,options,capture,rows,before,saved,edit,directory,b,recoveredService,recoveredA}=context;
  const receiptPath=path.join(directory,'1.result');
  const receiptBytes=await readFile(receiptPath);
  const probeAsset=before.assets.find(row=>row.id===rows[0]!.sourceAssetId)!;
  const probePath=path.join(root,probeAsset.relativePath);
  const withMissingCompletionDuringProbe=missingCompletionProbe(probePath,receiptPath,receiptBytes);
  const actualFs=await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  // Adoption's initial lookup succeeds, then the completion disappears in
  // the native importer’s final file checks. The formal project stays intact.
  if(!recoveredA.ok)throw Error('missing recovered candidate');
  await withMissingCompletionDuringProbe(async()=>{
    expect(await recoveredService.commit({...capture(),token:recoveredA.token})).toMatchObject({ok:false});
    expect(await readFile(path.join(root,'project.json'))).toEqual(saved);
  });
  expect(await new GenesisVisualService(options).plan({...capture(),edit})).toEqual(recoveredA);
  const secondReceiptPath=path.join(directory,'2.result');
  const secondReceiptBytes=await readFile(secondReceiptPath);
  const secondEdit={...edit,skinName:'乙',parts:[rows[1]!]};
  const second=await recoveredService.plan({...capture(),edit:secondEdit});
  if(!second.ok)throw Error('missing original second candidate');
  let readCount=0, changedSecond=false;
  const reader=vi.mocked(fsPromises.readFile);
  reader.mockImplementation((async (...args: Parameters<typeof fsPromises.readFile>)=>{
    const bytes=await actualFs.readFile(...args);
    if(args[0]===secondReceiptPath && ++readCount===2){changedSecond=true;await rm(secondReceiptPath);}
    return bytes;
  }) as typeof fsPromises.readFile);
  try {
    expect(await recoveredService.commit({...capture(),token:second.token})).toMatchObject({ok:false});
    expect(changedSecond).toBe(true);
    expect(await readFile(path.join(root,'project.json'))).toEqual(saved);
  } finally { reader.mockImplementation(actualFs.readFile); await writeFile(secondReceiptPath,secondReceiptBytes); }
  expect(await new GenesisVisualService(options).plan({...capture(),edit:secondEdit})).toEqual({...b,localTrialBudget:{limit:3,consumed:3,known:3}});
  expect(capture().project).toEqual(before);
  expect(await readFile(path.join(root,'project.json'))).toEqual(saved);
  await assertCombinedSkinTrialAdoption(context);
});

it('B50 preserves admitted identities and counts across revoked permission and unrelated project edits', async () => {
  const {editor,options,capture,sync,rows,edit,plan}=await localSkinTrialFixture();
  // Two admitted identities belong to an exact snapshot. An unrelated shot
  // edit changes that snapshot but does not make them fresh logical trials.
  await sync();
  const retryBatch=randomUUID(), retryA={...edit,localTrialBatch:retryBatch};
  const retryB={...retryA,skinName:'乙',parts:[rows[1]!]};
  expect(await plan(retryA)).toMatchObject({ok:true,localTrialBudget:{consumed:1,known:1}});
  expect(await plan(retryB)).toMatchObject({ok:true,localTrialBudget:{consumed:2,known:2}});
  editor.editProject(project=>recordPartSourceEvidence(project,rows[0]!.operation.assetId,rows[0]!.operation.sha256,
    {use:'project-use',decision:'restricted',basis:'测试撤回许可'}));
  await sync();
  expect(await new GenesisVisualService(options).plan({...capture(),edit:retryA}))
    .toMatchObject({ok:false,localTrialVersionConflict:true,localTrialBudget:{consumed:2,known:2}});
  expect(editor.undo()).toBe(true);
  await sync();
  editor.editProject(project=>({...project,shots:project.shots.map(shot=>({...shot,name:'无关镜头改名'}))}));
  await sync();
  expect(await plan(retryB)).toMatchObject({ok:false,localTrialVersionConflict:true,localTrialBudget:{consumed:2,known:2}});
  expect(await plan(retryA)).toMatchObject({ok:false,localTrialVersionConflict:true,localTrialBudget:{consumed:2,known:2}});
  expect(await new GenesisVisualService(options).plan({...capture(),edit:retryB}))
    .toMatchObject({ok:false,localTrialVersionConflict:true,localTrialBudget:{consumed:2,known:2}});
  expect(await plan({...retryA,skinName:'明确新组合',parts:rows})).toMatchObject({ok:true,localTrialBudget:{consumed:3,known:3}});
});

it('B50 never readmits a missing or replaced batch and restores the original count and token', async () => {
  const {root,options,shotId,capture,body,rows,before,saved,edit,plan}=await localSkinTrialFixture();
  const a=await plan(edit);
  expect(a).toMatchObject({ok:true,localTrialBudget:{consumed:1,known:1}});
  expect(await plan({...edit,skinName:'乙',parts:[rows[1]!]})).toMatchObject({ok:true,localTrialBudget:{consumed:2,known:2}});
  const {createRepairBudgetStore}=await import('../../src/main/ipc/desktop-automation-repair-budget');
  const store=createRepairBudgetStore(options.userData!);
  const directory=await store.locateSkinTrial({root,projectId:before.id,shotId,layerId:body.layer.id,batchId:edit.localTrialBatch!});
  // A whole batch disappearing must neither admit a restored candidate nor
  // replenish the budget for a distinct new choice. Restoration proves the
  // original token, two settled outcomes and unchanged on-disk project.
  const missingDirectory=directory+'.missing';
  await rename(directory,missingDirectory);
  try {
    const fresh=new GenesisVisualService(options);
    const recovery=await fresh.plan({...capture(),edit,localTrialContext:{recoverOnly:true,minimumConsumed:2}});
    expect(recovery).toMatchObject({ok:false,uncertain:true});
    expect(recovery.localTrialBudget).toBeUndefined();
    expect(await fresh.plan({...capture(),edit})).toMatchObject({ok:false,uncertain:true});
    expect(await fresh.plan({...capture(),edit:{...edit,skinName:'不能重开额度'}})).toMatchObject({ok:false,uncertain:true});
    expect(await readFile(path.join(root,'project.json'))).toEqual(saved);
    await expect(readdir(directory)).rejects.toMatchObject({code:'ENOENT'});
  } finally { await rename(missingDirectory,directory); }
  expect(await new GenesisVisualService(options).plan({...capture(),edit,localTrialContext:{recoverOnly:true,minimumConsumed:2}}))
    .toEqual({...a,localTrialBudget:{limit:3,consumed:2,known:2}});
  // An older client/batch without an admission witness still cannot silently
  // treat an explicitly restored request as new, or admit below its known count.
  const legacyBatch={...edit,localTrialBatch:randomUUID()};
  expect(await new GenesisVisualService(options).plan({...capture(),edit:legacyBatch,localTrialContext:{recoverOnly:true,minimumConsumed:0}}))
    .toMatchObject({ok:false,uncertain:true});
  expect(await new GenesisVisualService(options).plan({...capture(),edit:legacyBatch,localTrialContext:{recoverOnly:false,minimumConsumed:2}}))
    .toMatchObject({ok:false,uncertain:true});
  // Valid but unrelated empty replacement is not a fresh batch either.
  await rename(directory,missingDirectory);
  await mkdir(directory);
  try {
    expect(await new GenesisVisualService(options).plan({...capture(),edit})).toMatchObject({ok:false,uncertain:true});
    expect(await readdir(directory)).toEqual([]);
  } finally {
    await rm(directory,{recursive:true}); await rename(missingDirectory,directory);
  }
  expect(await new GenesisVisualService(options).plan({...capture(),edit}))
    .toEqual({...a,localTrialBudget:{limit:3,consumed:2,known:2}});
});
