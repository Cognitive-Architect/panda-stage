import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it } from 'vitest';
import { LayerService, ShotService, evaluateShotAtTime } from '../../src/domain';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { GenesisVisualService } from '../../src/main/services/GenesisVisualService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { AssetImportService } from '../../src/main/services/AssetImportService';
import { AutosaveService } from '../../src/main/services/AutosaveService';
import { RecoveryService } from '../../src/main/services/RecoveryService';
import { GenesisActorCreationController } from '../../src/renderer/features/characters/createGenesisActor';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import type { GenesisVisualEdit } from '../../src/shared/genesis-visual-api';
import { renderGenesisVisual } from '../../src/main/services/genesis-actor-art';

const folders: string[] = [];
afterEach(async () => { await Promise.all(folders.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });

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
  const visual = new GenesisVisualService({ projects, importer, getSnapshot, getSavedProject: () => autosave.getSavedProjectForRoot(root),
    settleRecoveredSave: (r, saved, revision, openInstanceId) => autosave.settleRecoveredFormalSave(r, saved, revision, openInstanceId) });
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
  return { directory, root, projects, editor, visual, shotId, capture, sync, plan, commit };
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
  const { root, projects, editor, visual, shotId, capture, sync, commit } = await workspace();
  const base = await commit({ kind: 'create', shotId, art: { style: 'circle', size: 48 }, placeholder: true });
  const unchanged = await commit({ kind: 'create', shotId, art: { style: 'circle', size: 48 }, placeholder: true });
  const replacement = await commit({ kind: 'create', shotId, art: { style: 'rectangle', size: 72 }, placeholder: false });
  const service = new LayerService();
  const parent = service.createControl(capture().project, shotId);
  editor.updateProject(service.setParent(parent.project, shotId, base.visualLayerId, parent.layer.id, 0), '挂接道具');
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
  expect(editor.undo()).toBe(true);
  expect(capture().project).toEqual(before);
  expect(editor.redo()).toBe(true);
  expect(capture().project).toEqual(swapped.project);
  await rm(path.join(root, target.relativePath));
  const unavailable = await visual.plan({ ...capture(), edit: { kind: 'replace', shotId, layerId: unchanged.visualLayerId, assetId: target.id } });
  expect(unavailable).toMatchObject({ ok: false, message: expect.stringContaining('缺失') });
});
