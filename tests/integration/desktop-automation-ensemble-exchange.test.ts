import { packLibraryResource } from '../../src/domain/services/ResourceLibraryCharacterPackage';
import { collectProjectResourceClosure, buildImportedProjectCandidate } from '../../src/domain/services/ProjectResourceImportPlanner';
import { installNativeLibraryDefinition } from '../../src/main/services/NativeLibraryInstallationService';
import { setShotCameraKey } from '../../src/domain/shot-camera';
import { snapToFrame } from '../../src/domain/timeline/frame-grid';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { ensembleExchangeFixture } from '../helpers/ensembleExchangeFixture';
import { buildProject, IDS } from '../unit/domain/testProject';

it('retains an approved reusable exchange, previews late release, applies one history entry and reopens one native cue', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-exchange-'));
  const root = path.join(dir, '争抢工资条.pandastage');
  try {
    const service = new ProjectService();
    const created = await service.create(root, { name: '争抢' });
    const f = ensembleExchangeFixture();
    await service.save(root, { ...f.project, id: created.project.id });
    editor.open(root, (await service.openReadOnly(root)).project);
    const sessionId = randomUUID(), preview = vi.fn(() => true);
    const run = (command: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 10_000, sessionId,
      command: { ...command, session: { sessionId, projectId: created.project.id, instanceId: editor.getProjectInstanceId() },
        expectedRevision: editor.getSnapshot()!.revision },
    }), preview);
    const captured = run({ name: 'recipe.ensemble.exchange.capture', shotId: f.shotId, title: '鸡腿局部', input: f.capture });
    if (!captured.ok) throw new Error(captured.message);
    const acceptedSource = editor.getSnapshot()!.project.shots.find(row => row.id === f.shotId)!;
    const runInput = { shotId: f.targetId, recipeId: captured.data.recipeId, startMs: frameTimeMs(1),
      slotBindings: f.slotBindings, exchange: f.config };
    const before = editor.getSnapshot()!;
    expect(run({ name: 'recipe.ensemble.preview', run: runInput })).toMatchObject({ ok: true,
      data: { previewed: true, exchangeReceipt: { kind: 'full', releaseFrame: 12, landingFrame: f.capture.landingFrame } },
    });
    expect(preview).toHaveBeenCalledOnce();
    expect(editor.getSnapshot()).toBe(before);
    expect(run({ name: 'recipe.ensemble.apply', run: runInput })).toMatchObject({ ok: true });
    expect(editor.history.getSnapshot().undoCount).toBe(2);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots).toEqual(before.project.shots);
    expect(editor.redo()).toBe(true);
    await service.save(root, editor.getSnapshot()!.project);
    editor.clear();
    const reopened = (await service.openReadOnly(root)).project;
    const target = reopened.shots.find(row => row.id === f.targetId)!;
    expect(reopened.shots.find(row => row.id === f.shotId)).toEqual(acceptedSource);
    expect(target.effectCues).toHaveLength(1);
    expect(target.audioClips.map(row => row.assetId)).toEqual([f.config.soundId]);
    expect(reopened.actionRecipes?.[0]?.ensemble?.exchange).toBeDefined();
  } finally {
    editor.clear();
    await rm(dir, { recursive: true, force: true });
  }
});

it('returns the same partial extraction receipt from native plan/save and reopens an independently editable tail', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-extract-pages-'));
  const root = path.join(folder, 'extraction.pandastage');
  try {
    const files = new ProjectService();
    const created = await files.create(root, { name: '独立配方分页' });
    const source = buildProject();
    const shot = source.shots[0]!;
    const actor = shot.layers.find(layer => layer.id === IDS.layerChar)!;
    const otherId = randomUUID();
    const shotBody = { ...shot, durationMs: 7000, layers: [...shot.layers, { ...actor, id: otherId, name: '另一个出镜', zIndex: actor.zIndex + 1 }],
      timelineEvents: Array.from({ length: 50 }, (_, i) => ({
        id: randomUUID(), layerId: i % 2 ? actor.id : otherId, type: 'expression' as const,
        expressionId: IDS.expressionAngry, startMs: i * 100, endMs: i * 100 + 42,
      })),
      camera: { mode: 'manual' as const, keys: Array.from({ length: 49 }, (_, index) => ({
        timeMs: snapToFrame(600 + index * 130, source.fps), centerX: 520, centerY: 300, zoom: 1.6,
        rotationDeg: 0, interpolationToNext: 'linear' as const,
      })) },
    };
    await files.save(root, { ...source, id: created.project.id, shots: [shotBody] });
    editor.open(root, (await files.openReadOnly(root)).project);
    const sessionId = randomUUID();
    const run = (command: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 10_000, sessionId,
      command: { ...command, session: { sessionId, projectId: created.project.id, instanceId: editor.getProjectInstanceId() },
        expectedRevision: editor.getSnapshot()!.revision },
    }), () => false);
    const plan = (selection: object) => {
      const receipt = run({ name: 'recipe.ensemble.extract.plan', ...selection });
      if (!receipt.ok) throw new Error(receipt.message);
      return receipt.data;
    };
    const save = (selection: object) => {
      const result = run({ name: 'recipe.ensemble.extract.apply', ...selection });
      if (!result.ok) throw new Error(result.message);
      return result.data;
    };
    const input = { shotId: shot.id, title: '表情节奏', layerIds: [actor.id, otherId], startMs: 0, endMs: 7000, kinds: ['expression'] };
    let before = editor.getSnapshot()!;
    const first = plan(input);
    type PageToken = { sourceHash: string; offset: number };
    type OmissionRow = { kind: string; objectId: string; fromMs: number; toMs: number; reason: string };
    type ExtractionReceipt = { sourceHash: string; remaining: { continuation: PageToken };
      omissions: OmissionRow[]; omissionsPage: { offset: number; continuation: PageToken | null } };
    const firstReceipt = first.receipt as ExtractionReceipt;
    expect(firstReceipt).toMatchObject({ totalSteps: 50, remaining: { steps: 2, fromMs: 4800 }, omittedCount: 49,
      omissionsPage: { offset: 0, continuation: { offset: 48, sourceHash: firstReceipt.sourceHash } } });
    expect(firstReceipt.omissions).toHaveLength(48);
    const finalOmission = firstReceipt.omissionsPage.continuation!;
    expect(run({ name: 'recipe.ensemble.extract.plan', ...input, omissionContinuation: { ...finalOmission, offset: 47 } }))
      .toMatchObject({ ok: false, message: expect.stringContaining('有效分页边界') });
    const omissionTail = plan({ ...input, omissionContinuation: finalOmission });
    const tailReceipt = omissionTail.receipt as ExtractionReceipt;
    expect(tailReceipt.omissionsPage).toEqual({ offset: 48, continuation: null });
    expect([...firstReceipt.omissions, ...tailReceipt.omissions]).toEqual(shotBody.camera.keys.map(key => ({
      kind: 'camera-key', objectId: shot.id, fromMs: key.timeMs, toMs: key.timeMs, reason: 'unportable-key',
    })));
    expect(tailReceipt.remaining).toEqual(firstReceipt.remaining);
    expect(editor.getSnapshot()).toBe(before);
    expect(save({ ...input, expectedSourceHash: firstReceipt.sourceHash }).receipt).toEqual(first.receipt);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    const tail = { ...input, title: '末次反应', continuation: firstReceipt.remaining.continuation };
    const nativeBefore = editor.getSnapshot()!.project;
    editor.updateProject({ ...nativeBefore, characters: nativeBefore.characters.map(character =>
      character.id === IDS.character && character.mode === 'single-image' ? { ...character, expressions: character.expressions.map(expression =>
        expression.id === IDS.expressionAngry ? { ...expression, assetId: IDS.assetChar } : expression) } : character) },
    '修改原表情图片但保留同名同ID');
    const changed = editor.getSnapshot();
    const beforeRejectedApply = editor.history.getSnapshot().undoCount;
    expect(editor.getSnapshot()?.project.shots).toEqual(nativeBefore.shots);
    expect(run({ name: 'recipe.ensemble.extract.apply', ...tail })).toMatchObject({ ok: false,
      message: expect.stringContaining('来源或提取条件已变化') });
    expect(run({ name: 'recipe.ensemble.extract.plan', ...input, omissionContinuation: finalOmission })).toMatchObject({ ok: false,
      message: expect.stringContaining('来源或提取条件已变化') });
    expect(editor.getSnapshot()).toBe(changed);
    expect(editor.history.getSnapshot().undoCount).toBe(beforeRejectedApply);
    expect(editor.undo()).toBe(true);
    before = editor.getSnapshot()!;
    const remaining = plan(tail);
    expect(plan({ ...tail, omissionContinuation: finalOmission }).receipt).toMatchObject({
      remaining: null, omissionsPage: { offset: 48, continuation: null }, omissions: tailReceipt.omissions,
    });
    expect(remaining.receipt).toMatchObject({ pageStartMs: 4800, remaining: null,
      provenance: [{ ordinal: 48, source: { objectId: shotBody.timelineEvents[48]!.id } },
        { ordinal: 49, source: { objectId: shotBody.timelineEvents[49]!.id } }],
    });
    expect(editor.getSnapshot()).toBe(before);
    const second = save(tail);
    expect(second.receipt).toEqual(remaining.receipt);
    expect(editor.history.getSnapshot().undoCount).toBe(2);
    await files.save(root, editor.getSnapshot()!.project);
    editor.clear();
    const reopened = (await files.openReadOnly(root)).project;
    expect(reopened.shots).toEqual(before.project.shots);
    expect(reopened.actionRecipes?.find(recipe => recipe.id === second.recipeId)?.ensemble?.steps
      .map(step => [step.kind, step.offsetMs])).toEqual([['expression', 0], ['expression', 100]]);
  } finally {
    editor.clear();
    await rm(folder, { recursive: true, force: true });
  }
});

it('extracts and imports actual independent camera tail, previews without write and saves editable native camera keys', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-extract-camera-'));
  const root = path.join(folder, 'extraction.pandastage');
  try {
    const service = new ProjectService();
    const created = await service.create(root, { name: '机位复用' });
    const source = buildProject(), shot = source.shots[0]!;
    const actor = shot.layers.find(layer => layer.id === IDS.layerChar)!;
    const otherId = randomUUID(), targetId = randomUUID();
    const key = { timeMs: 6000, centerX: 520, centerY: 300, zoom: 1.6, rotationDeg: 10, interpolationToNext: 'linear' as const };
    const keys = [key, { ...key, timeMs: 6500, centerX: 700, zoom: 2 }];
    const shotBody = { ...shot, durationMs: 7000, layers: [...shot.layers, { ...actor, id: otherId, name: '第二演员', zIndex: actor.zIndex + 1 }],
      timelineEvents: Array.from({ length: 48 }, (_, i) => ({
        id: randomUUID(), type: 'expression' as const, layerId: actor.id, expressionId: IDS.expressionAngry, startMs: i * 100, endMs: i * 100 + 42,
      })), camera: { mode: 'manual' as const, keys } };
    const target = { ...shot, id: targetId, name: '新镜头', timelineEvents: [], dialogues: [], audioClips: [],
      layers: shot.layers.map(layer => ({ ...layer, id: randomUUID() })), backgroundLayerId: null, camera: undefined };
    await service.save(root, { ...source, id: created.project.id, shots: [shotBody, target] });
    editor.open(root, (await service.openReadOnly(root)).project);
    const sessionId = randomUUID(), preview = vi.fn(() => true);
    const run = (command: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 10_000, sessionId,
      command: { ...command, session: { sessionId, projectId: created.project.id, instanceId: editor.getProjectInstanceId() },
        expectedRevision: editor.getSnapshot()!.revision },
    }), preview);
    const input = { shotId: shot.id, title: '尾部运镜', layerIds: [actor.id, otherId], startMs: 0, endMs: 7000, kinds: ['expression', 'camera'] };
    const first = run({ name: 'recipe.ensemble.extract.plan', ...input });
    if (!first.ok) throw new Error(first.message);
    const receipt = first.data.receipt as { remaining: { continuation: { offset: number; sourceHash: string } } };
    const tail = { ...input, continuation: receipt.remaining.continuation };
    const saved = run({ name: 'recipe.ensemble.extract.apply', ...tail });
    if (!saved.ok) throw new Error(saved.message);
    expect(saved.data.receipt).toMatchObject({ remaining: null, omittedCount: 0, pageStartMs: 6000 });
    // Publish/import the detached native recipe through the existing resource path, with no source artwork dependencies.
    const withRecipe = editor.getSnapshot()!.project;
    const exported = packLibraryResource(withRecipe, { kind: 'action-recipe', id: saved.data.recipeId as string }, randomUUID(), new Date().toISOString());
    expect(exported.assets).toEqual([]);
    expect(exported.characters).toEqual([]);
    const selections = [{ kind: 'action-recipe' as const, id: exported.actionRecipes![0]!.id }];
    const closure = collectProjectResourceClosure(exported, selections);
    expect(closure.issues).toEqual([]);
    const imported = buildImportedProjectCandidate({ sourceProject: exported, targetProject: withRecipe, closure, selections,
      plannedAssets: [], createId: randomUUID, updatedAtIso: new Date().toISOString() });
    const installed = installNativeLibraryDefinition(withRecipe, imported, 'action-recipe', selections[0]!,
      { entryId: randomUUID(), versionId: randomUUID(), mode: 'independent' }, exported);
    editor.updateProject(installed, '导入独立配方');
    const recipeId = installed.libraryInstallations!.at(-1)!.targetId;
    const recipeRun = { shotId: targetId, recipeId, startMs: 500, slotBindings: {} };
    const before = editor.getSnapshot()!;
    expect(run({ name: 'recipe.ensemble.preview', run: recipeRun })).toMatchObject({ ok: true });
    expect(preview).toHaveBeenCalledOnce();
    expect(editor.getSnapshot()).toBe(before);
    expect(run({ name: 'recipe.ensemble.apply', run: recipeRun })).toMatchObject({ ok: true });
    await service.save(root, editor.getSnapshot()!.project);
    editor.clear();
    const reopened = (await service.openReadOnly(root)).project;
    expect(reopened.shots.find(row => row.id === shot.id)).toEqual(before.project.shots.find(row => row.id === shot.id));
    expect(reopened.shots.find(row => row.id === targetId)?.camera?.keys).toEqual(keys.map((row, i) => ({ ...row, timeMs: 500 + i * 500 })));
    const edited = setShotCameraKey(reopened, targetId, 1000, { zoom: 2.5 });
    expect(edited.shots.find(row => row.id === targetId)?.camera?.keys.at(-1)?.zoom).toBe(2.5);
    expect(edited.shots.find(row => row.id === shot.id)?.camera).toEqual(reopened.shots.find(row => row.id === shot.id)?.camera);
  } finally {
    editor.clear();
    await rm(folder, { recursive: true, force: true });
  }
});

it('saves and reopens independent camera and pause recipes through native automation on a single-actor source', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-single-actor-recipe-'));
  const root = path.join(folder, 'single.pandastage');
  try {
    const service = new ProjectService();
    const created = await service.create(root, { name: '单演员提取' });
    const source = buildProject(), shot = source.shots[0]!;
    const key = { timeMs: 0, centerX: 520, centerY: 300, zoom: 1.6, rotationDeg: 10, interpolationToNext: 'linear' as const };
    const single = { ...shot, timelineEvents: [{ id: randomUUID(), layerId: IDS.layerChar, type: 'expression' as const,
      expressionId: IDS.expressionAngry, startMs: 0, endMs: 125 }], dialogues: [], audioClips: [], camera: { mode: 'manual' as const, keys: [key] } };
    expect(single.layers.filter(layer => layer.source.kind === 'character')).toHaveLength(1);
    await service.save(root, { ...source, id: created.project.id, shots: [single] });
    editor.open(root, (await service.openReadOnly(root)).project);
    const sessionId = randomUUID();
    const run = (command: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 10_000, sessionId,
      command: { ...command, session: { sessionId, projectId: created.project.id, instanceId: editor.getProjectInstanceId() },
        expectedRevision: editor.getSnapshot()!.revision },
    }), () => false);
    const before = editor.getSnapshot()!;
    const base = { shotId: shot.id, startMs: 0, endMs: 250 };
    const camera = { ...base, title: '独立机位', layerIds: [], kinds: ['camera'] };
    const plan = run({ name: 'recipe.ensemble.extract.plan', ...camera });
    if (!plan.ok) throw new Error(plan.message);
    expect(plan.data.ensemble).toMatchObject({ roles: [], steps: [{ kind: 'camera-key' }] });
    expect(editor.getSnapshot()).toBe(before);
    const saved = run({ name: 'recipe.ensemble.extract.apply', ...camera });
    if (!saved.ok) throw new Error(saved.message);
    const pause = run({ name: 'recipe.ensemble.extract.apply', ...base, title: '单人停顿', layerIds: [IDS.layerChar], kinds: ['pause'] });
    if (!pause.ok) throw new Error(pause.message);
    expect(pause.data.ensemble).toMatchObject({ roles: [{ id: 'actor-1', kind: 'actor' }], steps: [{ kind: 'pause' }] });
    const expression = { ...base, title: '单人表情', layerIds: [IDS.layerChar], kinds: ['expression'] };
    const expressionPlan = run({ name: 'recipe.ensemble.extract.plan', ...expression });
    expect(expressionPlan).toMatchObject({ ok: true, data: { ensemble: { roles: [{ id: 'actor-1', kind: 'actor' }],
      steps: [{ kind: 'expression', preferredName: '生气' }] } } });
    const expressionSaved = run({ name: 'recipe.ensemble.extract.apply', ...expression });
    if (!expressionSaved.ok) throw new Error(expressionSaved.message);

    expect(run({ name: 'recipe.ensemble.extract.plan', ...base, title: '不允许的交接', layerIds: [IDS.layerChar], kinds: ['prop'] }))
      .toMatchObject({ ok: false });
    expect(editor.getSnapshot()!.project.shots).toEqual(before.project.shots);
    const withRecipe = editor.getSnapshot()!.project;
    const exported = packLibraryResource(withRecipe, { kind: 'action-recipe', id: saved.data.recipeId as string }, randomUUID(), new Date().toISOString());
    expect(exported.assets).toEqual([]);
    expect(exported.characters).toEqual([]);
    const selections = [{ kind: 'action-recipe' as const, id: exported.actionRecipes![0]!.id }];
    const closure = collectProjectResourceClosure(exported, selections);
    expect(closure.issues).toEqual([]);
    const imported = buildImportedProjectCandidate({ sourceProject: exported, targetProject: withRecipe, closure, selections,
      plannedAssets: [], createId: randomUUID, updatedAtIso: new Date().toISOString() });
    const installed = installNativeLibraryDefinition(withRecipe, imported, 'action-recipe', selections[0]!,
      { entryId: randomUUID(), versionId: randomUUID(), mode: 'independent' }, exported);
    editor.updateProject(installed, '导入独立机位');
    const importedId = installed.libraryInstallations!.at(-1)!.targetId;
    expect(run({ name: 'recipe.ensemble.apply', run: { shotId: shot.id, recipeId: importedId, startMs: 500, slotBindings: {} } }))
      .toMatchObject({ ok: true, data: { applied: 1 } });
    await service.save(root, editor.getSnapshot()!.project);
    editor.clear();
    const reopened = (await service.openReadOnly(root)).project;
    expect(reopened.actionRecipes?.find(recipe => recipe.id === saved.data.recipeId)?.ensemble?.roles).toEqual([]);
    expect(reopened.actionRecipes?.find(recipe => recipe.id === pause.data.recipeId)?.ensemble?.roles).toHaveLength(1);
    expect(reopened.shots[0]!.camera?.keys).toEqual([key, { ...key, timeMs: 500 }]);
    expect(reopened.shots[0]!.layers).toEqual(single.layers);
  } finally {
    editor.clear();
    await rm(folder, { recursive: true, force: true });
  }
});
