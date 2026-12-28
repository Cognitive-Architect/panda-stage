import { afterEach, expect, it, vi } from 'vitest';
import { Window } from 'happy-dom';
import { CharacterService, DialogueService, evaluateShotAtTime, ProjectSchema, ShotService, saveActionRecipe, type Project } from '../../src/domain';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { executeDesktopAutomation, executeDesktopNativeGeometry } from '../../src/renderer/shell/desktopAutomationCommands';
import { dialogueStore } from '../../src/renderer/stores/dialogueStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { editShotTake } from '../../src/domain/services/ShotTakeService';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { IDS, buildProject } from './domain/testProject';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';

const sessionId = '12900000-0000-4000-8000-000000000001';
const requestId = '12900000-0000-4000-8000-000000000002';
const dialogueId = '12900000-0000-4000-8000-000000000003';
const recipeStepId = '12900000-0000-4000-8000-000000000004';
const preview = vi.fn<(project: Project, shotId: string) => boolean>(() => true);

const requestFor = (value: unknown) => DesktopAutomationRendererRequestSchema.parse({
  requestId, sessionId, deadlineMs: Date.now() + 5_000, appVersion: '0.1.0', command: value,
});
const command = (value: unknown) => executeDesktopAutomation(requestFor(value), preview);
const geometry = (value: unknown) => executeDesktopNativeGeometry(requestFor(value), () => true, preview);

afterEach(() => { editorProjectStore.clear(); preview.mockClear(); });

it('applies atomic changes in the current History and preserves partial success in a sequence', () => {
  const project = new DialogueService({ createId: () => dialogueId }).create(buildProject(), {
    shotId: IDS.shot, text: 'Original line', pointTimeMs: 500, speakerType: 'narrator',
  });
  editorProjectStore.open('C:/tmp/cli-one.pandastage', project);
  shotStore.select(IDS.shot);
  const state = command({ name: 'state' });
  if (!state.ok) throw new Error(state.message);
  const session = state.data.session;
  const update = { name: 'dialogue.update', shotId: IDS.shot, dialogueId, text: 'Changed' };
  const preset = { name: 'preset.apply', shotId: IDS.shot, layerId: IDS.layerAsset, presetId: 'fade-in', parameters: { durationMs: 500 } };
  const invalid = { ...update, dialogueId: IDS.unknownExpression };
  const before = editorProjectStore.getSnapshot()!;
  expect(before.dirty).toBe(false);
  expect(command({ name: 'batch', session, operations: [update, invalid] })).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(command({ name: 'batch', session, operations: [update, preset] })).toMatchObject({ ok: true, data: { revision: before.revision + 1, dirty: true } });
  expect(editorProjectStore.getSnapshot()!.project.shots[0]!.timelineEvents).toHaveLength(1);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  expect(command({ name: 'undo', session })).toMatchObject({ ok: true, data: { undone: '桌面自动化批量编辑' } });
  expect(editorProjectStore.getSnapshot()!.project).toEqual(before.project);

  expect(command({ name: 'sequence', session, operations: [update, invalid] })).toMatchObject({ ok: true, data: { allSucceeded: false,
    steps: [{ result: { ok: true } }, { result: { ok: false, code: 'COMMAND_FAILED' } }] } });
  expect(editorProjectStore.getSnapshot()!.project.shots[0]!.dialogues[0]!.text).toBe('Changed');
  editorProjectStore.open('C:/tmp/cli-two.pandastage', project);
  const reopened = editorProjectStore.getSnapshot();
  expect(command({ ...update, session })).toMatchObject({ ok: false, code: 'STALE_SESSION' });
  expect(editorProjectStore.getSnapshot()).toBe(reopened);
});

it('previews and applies a rebound recipe without adding a separate History entry for preview', () => {
  const project = saveActionRecipe(buildProject(), { name: 'Change expression', steps: [
    { kind: 'expression', id: recipeStepId, offsetMs: 0, durationMs: 100 },
  ] });
  editorProjectStore.open('C:/tmp/cli-recipe.pandastage', project);
  shotStore.select(IDS.shot);
  const state = command({ name: 'state' });
  if (!state.ok) throw new Error(state.message);
  const session = state.data.session;
  const data = { session, recipeId: project.actionRecipes![0]!.id, shotId: IDS.shot, layerId: IDS.layerChar, startMs: 250,
    bindings: { [recipeStepId]: IDS.expressionAngry } };
  const before = editorProjectStore.getSnapshot();
  expect(command({ name: 'recipe.preview', ...data })).toMatchObject({ ok: true, data: { changed: false } });
  expect(preview).toHaveBeenCalledTimes(1);
  expect(preview.mock.calls[0]![0].shots[0]!.timelineEvents).toMatchObject([{ type: 'expression', expressionId: IDS.expressionAngry }]);
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(command({ name: 'recipe.apply', ...data })).toMatchObject({ ok: true, data: { changed: true } });
  expect(editorProjectStore.getSnapshot()!.project.shots[0]!.timelineEvents).toMatchObject([{ type: 'expression', expressionId: IDS.expressionAngry }]);
  expect(command({ name: 'undo', session })).toMatchObject({ ok: true, data: { undone: '应用操作配方' } });
  expect(editorProjectStore.getSnapshot()!.project).toEqual(project);
});

it('plans a pending sound read-only and checks desktop source and revision before keeping the same interval ID', () => {
  const source = buildProject();
  const assetId = '12900000-0000-4000-8000-000000000061';
  editorProjectStore.open('C:/tmp/cli-arrangement.pandastage', { ...source, assets: [...source.assets, {
    id: assetId, kind: 'audio', name: '脚步原件', mimeType: 'audio/wav', durationMs: 1000, relativePath: 'assets/steps.wav',
  }] });
  shotStore.select(IDS.shot);
  const initial = command({ name: 'state' });
  if (!initial.ok) throw new Error(initial.message);
  const session = initial.data.session;
  const create = { name: 'arrangement.edit', session, expectedRevision: editorProjectStore.getSnapshot()!.revision, shotId: IDS.shot,
    edit: { kind: 'create', intent: { kind: 'sfx', name: '脚步', startMs: 400, endMs: 1000 } } };
  const edited = command(create);
  if (!edited.ok) throw new Error(edited.message);
  const { intentId, revision } = edited.data;
  const parameters = { session, shotId: IDS.shot, intentId, source: { kind: 'audio', assetId } };
  const before = editorProjectStore.getSnapshot();
  expect(command({ ...parameters, name: 'arrangement.plan' })).toMatchObject({
    ok: true, data: { changed: false, revision, intentId, startMs: 400, endMs: 1000 },
  });
  expect(command({ ...parameters, name: 'arrangement.apply', expectedRevision: create.expectedRevision })).toMatchObject({
    ok: false, code: 'COMMAND_FAILED',
  });
  expect(command({ ...parameters, name: 'arrangement.apply', expectedRevision: revision })).toMatchObject({
    ok: false, code: 'UNAVAILABLE',
  });
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  const request = DesktopAutomationRendererRequestSchema.parse({
    requestId, sessionId, deadlineMs: Date.now() + 5_000, appVersion: '0.1.0',
    command: { ...parameters, name: 'arrangement.apply', expectedRevision: revision },
  });
  expect(executeDesktopAutomation(request, preview, assetId)).toMatchObject({ ok: true, data: { intentId, changed: true } });
  expect(editorProjectStore.getSnapshot()?.project.shots[0]?.audioClips).toMatchObject([{ id: intentId, assetId }]);
  expect(command({ name: 'undo', session })).toMatchObject({ ok: true, data: { undone: '原位绑定安排' } });
  expect(editorProjectStore.getSnapshot()?.project).toEqual(before?.project);
});

it('queries a different Shot by stable ID and leaves Project, History and the current Shot alone', () => {
  const initialProject = buildProject();
  const first = initialProject.shots[0]!;
  const secondId = '50000000-0000-4000-8000-000000000002';
  const layerId = '60000000-0000-4000-8000-000000000009';
  const project = { ...initialProject, shots: [first, { ...first, id: secondId,
    layers: [{ ...first.layers[1]!, id: layerId, x: 321 }], backgroundLayerId: null }] };
  editorProjectStore.open('C:/tmp/cli-query.pandastage', project);
  shotStore.select(first.id);
  const before = editorProjectStore.getSnapshot();
  const history = editorProjectStore.history.getSnapshot();
  expect(command({ name: 'query', target: { kind: 'shots', search: first.name, limit: 1 } })).toMatchObject({
    ok: true, data: { total: 2, nextOffset: 1, items: [{ id: first.id }] },
  });
  expect(command({ name: 'query', target: { kind: 'object', shotId: secondId, layerId, timeMs: 500 } })).toMatchObject({
    ok: true, data: { shotId: secondId, object: { id: layerId, authored: { x: 321 },
      evaluated: { x: 321 }, timeMs: 500, timeDomain: 'shot-local' } },
  });
  expect(command({ name: 'query', target: { kind: 'object', shotId: first.id, layerId } })).toMatchObject({
    ok: false, code: 'NOT_FOUND',
  });
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(editorProjectStore.history.getSnapshot()).toBe(history);
  expect(shotStore.getCurrentShotId()).toBe(first.id);
  expect(command({ name: 'navigate', session: { sessionId, projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId() },
    shotId: secondId, layerId, timeMs: 500 })).toMatchObject({ ok: true, data: { shotId: secondId, layerId, timeMs: 500, changed: false } });
  expect(shotStore.getCurrentShotId()).toBe(secondId);
  expect(editorProjectStore.getSnapshot()).toBe(before);
});

it('shares untouched content across inspector and automation dialogue edits and their history', () => {
  const source = new ShotService().create(buildProject(), { name: 'Other', durationMs: 2000 });
  const project = new DialogueService({ createId: () => dialogueId }).create(source, {
    shotId: IDS.shot, text: 'Original', pointTimeMs: 500, speakerType: 'narrator',
  });
  editorProjectStore.open('C:/tmp/dialogue-history.pandastage', project);
  shotStore.select(IDS.shot);
  const state = command({ name: 'state' });
  if (!state.ok) throw new Error(state.message);
  const before = editorProjectStore.getSnapshot()!.project;
  const inspect = (text: string) => {
    const current = editorProjectStore.getSnapshot()!.project;
    expect(current.shots[0]!.dialogues[0]!.text).toBe(text);
    expect(current.shots[0]!.layers).toBe(before.shots[0]!.layers);
    expect(current.shots[0]!.timelineEvents).toBe(before.shots[0]!.timelineEvents);
    expect(current.shots[1]).toBe(before.shots[1]);
    expect(current.assets).toBe(before.assets);
    expect(current.characters).toBe(before.characters);
    return current;
  };
  dialogueStore.update(dialogueId, { text: 'Manual' });
  const manual = inspect('Manual');
  const update = { name: 'dialogue.update', session: state.data.session, shotId: IDS.shot, dialogueId, text: 'CLI' };
  expect(command(update).ok).toBe(true);
  const automated = inspect('CLI');
  expect(command(update).ok).toBe(true);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
  expect(editorProjectStore.undo()).toBe(true);
  expect(inspect('Manual')).toBe(manual);
  expect(editorProjectStore.undo()).toBe(true);
  expect(inspect('Original')).toBe(before);
  expect(editorProjectStore.getSnapshot()!.dirty).toBe(false);
  expect(editorProjectStore.redo()).toBe(true);
  expect(editorProjectStore.redo()).toBe(true);
  expect(inspect('CLI')).toBe(automated);
});

it('checks the revision before redoing the editor’s existing History entry', () => {
  const project = new DialogueService({ createId: () => dialogueId }).create(buildProject(), {
    shotId: IDS.shot, text: 'Original', pointTimeMs: 500, speakerType: 'narrator',
  });
  editorProjectStore.open('C:/tmp/cli-redo.pandastage', project);
  const state = command({ name: 'state' });
  if (!state.ok) throw new Error(state.message);
  const session = state.data.session;
  expect(command({ name: 'dialogue.update', session, shotId: IDS.shot, dialogueId, text: 'Changed' }).ok).toBe(true);
  expect(editorProjectStore.undo()).toBe(true);
  const before = editorProjectStore.getSnapshot()!;
  expect(command({ name: 'redo', session, expectedRevision: before.revision - 1 })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(command({ name: 'redo', session, expectedRevision: before.revision })).toMatchObject({ ok: true, data: { changed: true } });
  expect(editorProjectStore.getSnapshot()!.project.shots[0]!.dialogues[0]!.text).toBe('Changed');
});

it('creates and renames a Shot through a batch-local reference, with one Undo and failure rollback', () => {
  const project = buildProject();
  editorProjectStore.open('C:/tmp/cli-refs.pandastage', project);
  shotStore.select(IDS.shot);
  const state = command({ name: 'state' });
  if (!state.ok) throw new Error(state.message);
  const session = state.data.session;
  const before = editorProjectStore.getSnapshot()!;
  const batch = {
    name: 'batch', session, expectedRevision: before.revision,
    operations: [
      { name: 'shot.create', title: 'New shot', durationMs: 2000, as: 'next' },
      { name: 'shot.rename', shotId: { ref: 'next' }, title: 'Renamed' },
    ],
  };
  expect(command({ ...batch, operations: [...batch.operations, { name: 'shot.rename', title: 'Unknown', shotId: { ref: 'missing' } }] }))
    .toMatchObject({ ok: false, code: 'COMMAND_FAILED', message: expect.stringContaining('Batch step 3') });
  expect(editorProjectStore.getSnapshot()).toBe(before);
  const created = command(batch);
  expect(created).toMatchObject({ ok: true, data: { references: { next: expect.any(String) }, changed: true } });
  const newShot = editorProjectStore.getSnapshot()!.project.shots.at(-1)!;
  expect(created).toMatchObject({ ok: true, data: { references: { next: newShot.id } } });
  expect(newShot.name).toBe('Renamed');
  expect(shotStore.getCurrentShotId()).toBe(IDS.shot);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  expect(command(batch)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()!.project).toEqual(before.project);
});

it('places existing art and a character in a specified non-current Shot with native background and Undo semantics', () => {
  const project = buildProject();
  editorProjectStore.open('C:/tmp/cli-stage.pandastage', project);
  shotStore.select(IDS.shot);
  const initial = command({ name: 'state' });
  if (!initial.ok) throw new Error(initial.message);
  const session = initial.data.session;
  const edit = (data: Record<string, unknown>) => command({ session, expectedRevision: editorProjectStore.getSnapshot()!.revision, ...data });
  const created = edit({ name: 'shot.create', title: 'Arrival', durationMs: 2000 });
  if (!created.ok) throw new Error(created.message);
  const shotId = created.data.shotId;
  const backdrop = edit({ name: 'layer.place', shotId, source: { kind: 'image', assetId: IDS.assetBg, asBackground: true },
    position: { x: 900, y: 500 } });
  if (!backdrop.ok) throw new Error(backdrop.message);
  const panda = edit({ name: 'layer.place', shotId, source: { kind: 'character', characterId: IDS.character },
    position: { x: 238, y: 450 } });
  if (!panda.ok) throw new Error(panda.message);
  const before = editorProjectStore.getSnapshot()!;
  const target = before.project.shots.find(shot => shot.id === shotId)!;
  expect(target.backgroundLayerId).toBe(backdrop.data.layerId);
  expect(target.layers).toContainEqual(expect.objectContaining({ id: backdrop.data.layerId, locked: true, zIndex: 0 }));
  expect(target.layers).toContainEqual(expect.objectContaining({ id: panda.data.layerId, x: 238, y: 450,
    source: { kind: 'character', characterId: IDS.character, expressionId: IDS.expressionNormal } }));
  expect(shotStore.getCurrentShotId()).toBe(IDS.shot);
  expect(edit({ name: 'layer.edit', shotId, layerId: backdrop.data.layerId, edit: { kind: 'delete', timeMs: 500 } }))
    .toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()?.project.shots.find(shot => shot.id === shotId)?.layers).toHaveLength(1);
});

it('places and scales one adaptive character root adjacent to a prop in a single reversible edit', () => {
  const actorId = '12900000-0000-4000-8000-000000000070';
  const project = new CharacterService({ createId: () => actorId }).createAdaptiveParts(buildProject(),
    { name: '林间角色', parts: adaptivePartsFixture(IDS.assetChar).slice(0, 3) });
  editorProjectStore.open('C:/tmp/cli-creek-fixture.pandastage', project);
  shotStore.select(IDS.shot);
  const initial = command({ name: 'state' });
  if (!initial.ok) throw new Error(initial.message);
  const session = initial.data.session;
  const snapshot = () => editorProjectStore.getSnapshot()!;
  const edit = (data: Record<string, unknown>, revision = snapshot().revision) => command({ session, expectedRevision: revision, shotId: IDS.shot, ...data });
  const placeActor = { name: 'layer.place', source: { kind: 'character', characterId: actorId } };
  const sibling = edit({ ...placeActor, position: { x: 810, y: 450 } });
  if (!sibling.ok) throw new Error(sibling.message);
  const siblingId = sibling.data.layerId;
  const before = snapshot();
  const undoCount = editorProjectStore.history.getSnapshot().undoCount;
  const options = { ...placeActor, position: { x: 300, y: 450 }, initialScale: 0.7,
    depth: { side: 'in-front-of', layerId: IDS.layerAsset } };
  expect(edit({ ...options, depth: { side: 'behind', layerId: IDS.unknownExpression } })).toMatchObject({ ok: false });
  expect(edit({ ...options, depth: { side: 'behind', layerId: IDS.layerBg } })).toMatchObject({ ok: false });
  expect(edit({ ...options, initialScale: 0.04 })).toMatchObject({ ok: false });
  expect(edit(options, before.revision - 1)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
  expect(snapshot()).toBe(before);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoCount);

  const placed = edit(options);
  if (!placed.ok) throw new Error(placed.message);
  const actorLayerId = placed.data.layerId;
  const first = snapshot();
  expect(first.revision).toBe(before.revision + 1);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoCount + 1);
  expect(placed).toMatchObject({ data: { transform: { x: 300, y: 450, scaleX: 0.7, scaleY: 0.7 } } });
  const inShot = first.project.shots[0]!;
  const actor = inShot.layers.find(layer => layer.id === actorLayerId)!;
  const prop = inShot.layers.find(layer => layer.id === IDS.layerAsset)!;
  const peer = inShot.layers.find(layer => layer.id === siblingId)!;
  expect(actor.source).toEqual({ kind: 'character', characterId: actorId });
  expect(actor.zIndex).toBe(prop.zIndex + 1);
  expect(peer.zIndex).toBeGreaterThan(actor.zIndex);
  expect(inShot.layers.find(layer => layer.id === IDS.layerBg)).toEqual(before.project.shots[0]!.layers.find(layer => layer.id === IDS.layerBg));
  expect(editorProjectStore.undo()).toBe(true);
  expect(snapshot().project).toEqual(before.project);
  expect(editorProjectStore.redo()).toBe(true);
  expect(snapshot().project).toEqual(first.project);

  // Keep normal base placement bounds; the existing native entrance
  // preset places the entire character outside the stage at the first frame.
  const enter = edit({ name: 'preset.apply', layerId: actorLayerId, presetId: 'enter-left',
    parameters: { startMs: 0, durationMs: 500 } });
  if (!enter.ok) throw new Error(enter.message);
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(snapshot().project)));
  const shot = reopened.shots[0]!;
  const at = (timeMs: number, id: unknown) => evaluateShotAtTime(shot, timeMs, reopened).layers.find(row => row.id === id);
  expect(at(0, actorLayerId)?.x).toBeLessThan(0);
  expect(at(250, actorLayerId)!.x).toBeGreaterThan(at(0, actorLayerId)!.x);
  expect(at(250, actorLayerId)!.x).toBeLessThan(300);
  expect(at(500, actorLayerId)).toMatchObject({ x: 300, y: 450, scaleX: 0.7, scaleY: 0.7 });
  expect(at(500, siblingId)).toMatchObject({ x: 810, y: 450 });
  expect(at(500, IDS.layerAsset)?.x).toBe(at(0, IDS.layerAsset)?.x);
  expect(reopened.characters.find(character => character.id === actorId)).toEqual(before.project.characters.find(character => character.id === actorId));
});

it('reports shot approvals and protects both direct and atomic CLI edits until explicitly unlocked', () => {
  editorProjectStore.open('C:/tmp/finals.pandastage', buildProject());
  shotStore.select(IDS.shot);
  const state = command({ name: 'state' });
  if (!state.ok) throw new Error(state.message);
  const run = (args: Record<string, unknown>) => command({
    ...args, session: state.data.session, expectedRevision: editorProjectStore.getSnapshot()!.revision,
  });
  const approval = (kind: string) => run({ name: 'shot.edit', shotId: IDS.shot, edit: { kind } });
  const rename = { name: 'shot.rename', shotId: IDS.shot, title: '偷偷改' };
  expect(approval('finalize')).toMatchObject({ ok: true, data: { approval: { status: 'approved' } } });
  const snapshot = editorProjectStore.getSnapshot();
  expect(run(rename)).toMatchObject({ ok: false, message: expect.stringContaining('解除定稿') });
  expect(run({ name: 'batch', operations: [{ name: 'shot.create', title: '另一镜', durationMs: 2000 }, rename] })).toMatchObject({ ok: false });
  expect(editorProjectStore.getSnapshot()).toBe(snapshot);
  expect(command({ name: 'state' })).toMatchObject({ ok: true, data: { shots: [{ approval: { status: 'approved' } }] } });
  expect(approval('unlock')).toMatchObject({ ok: true, data: { approval: null } });
  expect(run(rename)).toMatchObject({ ok: true, data: { changed: true } });
});

it('uses live shot takes in the formal history, rejects stale switches and keeps state compact', () => {
  editorProjectStore.open('C:/tmp/takes.pandastage', buildProject());
  shotStore.select(IDS.shot);
  const state = command({ name: 'state' });
  if (!state.ok) throw new Error(state.message);
  const take = (action: unknown, expectedRevision = editorProjectStore.getSnapshot()!.revision) =>
    command({ name: 'shot.edit', session: state.data.session, expectedRevision, shotId: IDS.shot, edit: { kind: 'take', action } });
  const revision = editorProjectStore.getSnapshot()!.revision;
  expect(take({ kind: 'fork', name: '后跳' })).toMatchObject({ ok: true, data: {
    takes: [{ name: '原版', active: false }, { name: '后跳', active: true }],
  } });
  const snapshot = editorProjectStore.getSnapshot()!;
  const takeId = snapshot.project.shotTakes![0]!.takes[0]!.id;
  expect(take({ kind: 'switch', takeId }, revision)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
  expect(editorProjectStore.getSnapshot()).toBe(snapshot);
  expect(command({ name: 'state' })).toMatchObject({ ok: true, data: {
    shots: [{ takes: [{ id: takeId, active: false }, { active: true }] }],
  } });
  expect(take({ kind: 'switch', takeId })).toMatchObject({ ok: true });
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()!.project.shotTakes![0]!.activeId).toBe(snapshot.project.shotTakes![0]!.activeId);
});

it('explicitly selects a different Shot’s protected background without changing the Project or History', () => {
  const project = buildProject();
  editorProjectStore.open('C:/tmp/cli-bg.pandastage', project);
  shotStore.select(IDS.shot);
  const state = command({ name: 'state' });
  if (!state.ok) throw new Error(state.message);
  const session = state.data.session;
  const created = command({ name: 'shot.edit', shotId: IDS.shot, edit: { kind: 'duplicate' }, session,
    expectedRevision: editorProjectStore.getSnapshot()!.revision });
  if (!created.ok) throw new Error(created.message);
  const before = editorProjectStore.getSnapshot()!;
  const second = before.project.shots[1]!;
  const layerId = second.backgroundLayerId!;
  const history = editorProjectStore.history.getSnapshot();
  expect(command({ name: 'navigate', session, shotId: second.id, layerId: IDS.layerBg })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  expect(shotStore.getCurrentShotId()).toBe(IDS.shot);
  expect(command({ name: 'query', target: { kind: 'object', shotId: second.id, layerId } }).ok).toBe(true);
  expect(shotStore.getCurrentShotId()).toBe(IDS.shot);
  expect(command({ name: 'navigate', session, shotId: second.id, layerId })).toMatchObject({ ok: true,
    data: { changed: false, shotId: second.id, layerId } });
  expect(selectionStore.getSelectedLayerId()).toBe(layerId);
  expect(shotStore.getCurrentShotId()).toBe(second.id);
  expect(command({ name: 'navigate', session, shotId: second.id, layerId: null })).toMatchObject({ ok: true, data: { layerId: null } });
  selectionStore.select(layerId);
  expect(selectionStore.getSelectedLayerId()).toBeNull();
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(editorProjectStore.history.getSnapshot()).toBe(history);
});

it('navigates only the exact visible group in the active occurrence/take, without creating history', () => {
  const project = buildProject();
  const shot = project.shots[0]!;
  const first = shot.layers.find(row => row.id === IDS.layerAsset)!;
  first.name = '孢子';
  const second = { ...structuredClone(first), id: '12900000-0000-4000-8000-000000000071', zIndex: 91 };
  const third = { ...structuredClone(first), id: '12900000-0000-4000-8000-000000000072', zIndex: 92, visible: false };
  shot.layers.push(second, third);
  shot.timelineEvents.push({ id: '12900000-0000-4000-8000-000000000077', type: 'visibility',
    layerId: third.id, startMs: 750, endMs: 750, visible: true, switchClock: 'frame' });

  const withTake = editShotTake(project, shot.id, { kind: 'fork', name: '第二次' });
  const takeId = withTake.shotTakes![0]!.activeId;
  const otherTake = withTake.shotTakes![0]!.takes.find(take => take.id !== takeId)!.id;
  const sequenceId = '12900000-0000-4000-8000-000000000073';
  const occurrenceId = '12900000-0000-4000-8000-000000000074';
  const otherOccurrenceId = '12900000-0000-4000-8000-000000000075';
  const occurrence = { id: occurrenceId, shotId: shot.id, takeId, sourceInMs: 0, sourceOutMs: 1000 };
  const priorOccurrence = { ...occurrence, id: otherOccurrenceId, takeId: otherTake };
  const scoped = ProjectSchema.parse({ ...withTake, activeEditorialSequenceId: sequenceId,
    editorialSequences: [{ id: sequenceId, name: '两次', occurrences: [priorOccurrence, occurrence] }] });
  editorProjectStore.open('C:/tmp/group-navigation.pandastage', scoped);
  shotStore.select(shot.id);
  const sessionResponse = command({ name: 'state' });
  if (!sessionResponse.ok) throw Error(sessionResponse.message);
  const session = sessionResponse.data.session;
  const request = { name: 'navigate', session, shotId: shot.id, layerIds: [first.id, second.id],
    takeId, sequenceId, occurrenceId, timeMs: 500, focusTracks: 'selected' };
  const before = editorProjectStore.getSnapshot();
  const history = editorProjectStore.history.getSnapshot();
  try {
    selectionStore.select(IDS.layerChar);
    timelineUiStore.seek(250, shot.durationMs);
    expect(command({ ...request, layerIds: [first.id, third.id] })).toMatchObject({ ok: false });
    expect(command({ ...request, occurrenceId: otherOccurrenceId })).toMatchObject({ ok: false });
    expect(command({ ...request, takeId: otherTake })).toMatchObject({ ok: false });
    expect(command({ ...request, timeMs: 1000 })).toMatchObject({ ok: false });
    expect(() => command({ ...request, layerIds: [first.id, first.id] })).toThrow();
    expect(selectionStore.getSelectedLayerIds()).toEqual([IDS.layerChar]);
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(250);
    expect(command(request)).toMatchObject({ ok: true, data: { changed: false, layerIds: [first.id, second.id],
      takeId, occurrenceId, focusTracks: 'selected', timeMs: 500 } });
    expect(command({ name: 'state' })).toMatchObject({ ok: true, data: { selection: { layerIds: [first.id, second.id], takeId, sequenceId, occurrenceId } } });
    expect(selectionStore.getSelectedLayerIds()).toEqual([first.id, second.id]);
    expect(timelineUiStore.getSnapshot()).toMatchObject({ trackFilter: 'selected', currentTimeMs: 500 });
    expect(command({ ...request, focusTracks: 'all' })).toMatchObject({ ok: true, data: { layerIds: [first.id, second.id] } });
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(editorProjectStore.history.getSnapshot()).toBe(history);
    expect(timelineUiStore.getSnapshot().trackFilter).toBe('all');
    const outside = command({ ...request, sequenceId: undefined, occurrenceId: undefined, timeMs: 1250 });
    expect(outside).toMatchObject({ ok: true, data: { changed: false, occurrenceStatus: 'source-only' } });
    if (!outside.ok) throw Error(outside.message);
    expect(outside.data).not.toHaveProperty('occurrenceId');

    expect(command(request)).toMatchObject({ ok: true });
    expect(command({ name: 'query', target: { kind: 'layers', shotId: shot.id, search: '孢子', timeMs: 500,
      takeId, sequenceId, occurrenceId } })).toMatchObject({ ok: true, data: {
      takeId, occurrenceId, total: 2, items: [{ id: first.id }, { id: second.id }],
    } });
    expect(command({ name: 'query', target: { kind: 'layers', shotId: shot.id, layerIds: [third.id], timeMs: 500,
      takeId, sequenceId, occurrenceId } })).toMatchObject({ ok: true, data: { total: 0 } });
    expect(command({ name: 'query', target: { kind: 'layers', shotId: shot.id, layerIds: [third.id], timeMs: 750,
      takeId, sequenceId, occurrenceId } })).toMatchObject({ ok: true, data: { total: 1, items: [{
      id: third.id, visible: true, authoredVisible: false, opacity: 1,
    }] } });
    expect(command({ name: 'query', target: { kind: 'layers', shotId: shot.id, layerIds: [third.id] } })).toMatchObject({
      ok: true, data: { items: [{ id: third.id, visible: false }] },
    });
    expect(command({ name: 'query', target: { kind: 'layers', shotId: shot.id, search: '孢子', timeMs: 500,
      takeId, sequenceId, occurrenceId: otherOccurrenceId } })).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    expect(command({ ...request, groupAction: 'remember' })).toMatchObject({ ok: true, data: {
      rememberedGroup: { layerIds: [first.id, second.id], timeMs: 500 },
    } });
    expect(command({ ...request, layerIds: [first.id], timeMs: 750 })).toMatchObject({ ok: true });
    const recall = { name: 'navigate', session, shotId: shot.id, takeId, sequenceId, occurrenceId, groupAction: 'restore' };
    expect(command({ ...recall, occurrenceId: otherOccurrenceId })).toMatchObject({ ok: false });
    expect(selectionStore.getSelectedLayerIds()).toEqual([first.id]);
    expect(command(recall)).toMatchObject({ ok: true, data: { changed: false, layerIds: [first.id, second.id],
      timeMs: 500, focusTracks: 'selected' } });
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(editorProjectStore.history.getSnapshot()).toBe(history);
    editorProjectStore.updateProject(ProjectSchema.parse({ ...scoped, shots: scoped.shots.map(row => row.id !== shot.id ? row : {
      ...row, timelineEvents: [...row.timelineEvents, { id: '12900000-0000-4000-8000-000000000078',
        type: 'visibility', layerId: second.id, visible: false, startMs: 500, endMs: 500, switchClock: 'frame' }],
    }) }));
    expect(command(recall)).toMatchObject({ ok: true, data: { layerIds: [first.id] } });
    editorProjectStore.updateProject(scoped);
    expect(command(recall)).toMatchObject({ ok: true, data: { layerIds: [first.id] } });
    timelineUiStore.setTrackFilter('all');
    timelineUiStore.setFocusedTrackLayerId(first.id);
    const replacementId = '12900000-0000-4000-8000-000000000076';
    const replacement = { ...occurrence, id: replacementId };
    editorProjectStore.updateProject(ProjectSchema.parse({ ...scoped, editorialSequences: [{
      id: sequenceId, name: '换为新出场', occurrences: [priorOccurrence, replacement],
    }] }));
    // Same Shot, same Take, same layer IDs; the previous occurrence is gone.
    expect(selectionStore.getSelectedLayerIds()).toEqual([]);
    expect(timelineUiStore.getSnapshot()).toMatchObject({ focusedTrackLayerId: null, currentTimeMs: 500, trackFilter: 'all' });
    expect(command(request)).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    expect(command(recall)).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    const gap = { ...occurrence, exchange: { gap: true } };
    editorProjectStore.updateProject(ProjectSchema.parse({ ...scoped, editorialSequences: [{
      id: sequenceId, name: '新出场与空段', occurrences: [gap, replacement],
    }] }));
    expect(command(request)).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    expect(command({ ...request, occurrenceId: replacementId })).toMatchObject({ ok: true, data: { occurrenceId: replacementId } });
    // A singleton explicit appearance navigation is still scope-bound, even
    // when the same ID is already selected by an ordinary source-layer click.
    selectionStore.select(first.id);
    expect(command({ ...request, occurrenceId: replacementId, layerIds: [first.id] })).toMatchObject({ ok: true });
    const nextSequenceId = '12900000-0000-4000-8000-000000000077';
    editorProjectStore.updateProject(ProjectSchema.parse({ ...scoped, activeEditorialSequenceId: nextSequenceId, editorialSequences: [{
      id: nextSequenceId, name: '另一序列', occurrences: [replacement],
    }] }));
    expect(selectionStore.getSelectedLayerIds()).toEqual([]);
    expect(timelineUiStore.getSnapshot().trackFilter).toBe('all');
    expect(command({ ...request, occurrenceId: replacementId })).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });

    // Another identical active-take occurrence cannot be represented separately in the current canvas.
    const ambiguous = ProjectSchema.parse({ ...scoped, editorialSequences: [{
      id: sequenceId, name: '重复', occurrences: [{ ...occurrence, id: otherOccurrenceId }, occurrence],
    }] });
    editorProjectStore.open('C:/tmp/group-ambiguous.pandastage', ambiguous);
    const reopened = command({ name: 'state' });
    if (!reopened.ok) throw Error(reopened.message);
    expect(command({ ...request, session: reopened.data.session })).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    expect(selectionStore.getSelectedLayerIds()).toEqual([]);
    const ambiguousSnapshot = editorProjectStore.getSnapshot();
    const ambiguousHistory = editorProjectStore.history.getSnapshot();
    // This is the same selection owner used by the canvas modifier click.
    selectionStore.select(first.id);
    selectionStore.toggleLayerSelection(second.id);
    const canvasSelection = command({ name: 'state' });
    expect(canvasSelection).toMatchObject({ ok: true, data: { selection: {
      layerIds: [first.id, second.id], takeId, occurrenceStatus: 'ambiguous',
    } } });
    if (!canvasSelection.ok) throw Error(canvasSelection.message);
    expect(canvasSelection.data.selection).not.toHaveProperty('occurrenceId');
    selectionStore.clear();
    const sourceNav = command({ ...request, sequenceId: undefined, occurrenceId: undefined, session: reopened.data.session });
    expect(sourceNav).toMatchObject({ ok: true, data: { changed: false, layerIds: [first.id, second.id],
      occurrenceStatus: 'ambiguous' } });
    if (!sourceNav.ok) throw Error(sourceNav.message);
    expect(sourceNav.data).not.toHaveProperty('occurrenceId');
    expect(command({ name: 'state' })).toMatchObject({ ok: true, data: { selection: { layerIds: [first.id, second.id],
      occurrenceStatus: 'ambiguous' } } });
    expect(editorProjectStore.getSnapshot()).toBe(ambiguousSnapshot);
    expect(editorProjectStore.history.getSnapshot()).toBe(ambiguousHistory);
  } finally { timelineUiStore.setTrackFilter('all'); }
});

it('guards v1 editing envelopes against a GUI revision change and preserves unguarded v1 and sequence behavior', () => {
  const service = new DialogueService({ createId: () => dialogueId });
  const source = service.create(buildProject(), { shotId: IDS.shot, text: 'Original', pointTimeMs: 500, speakerType: 'narrator' });
  editorProjectStore.open('C:/tmp/cli-version.pandastage', source);
  const state = command({ name: 'state' });
  if (!state.ok) throw new Error(state.message);
  const session = state.data.session;
  const expectedRevision = editorProjectStore.getSnapshot()!.revision;
  editorProjectStore.editProject(project => service.update(project, { shotId: IDS.shot, dialogueId, text: 'GUI edit' }), 'GUI');
  const before = editorProjectStore.getSnapshot()!;
  const history = editorProjectStore.history.getSnapshot();
  const edit = { name: 'dialogue.update', shotId: IDS.shot, dialogueId, text: 'CLI edit' };
  for (const payload of [edit, { name: 'undo' }, { name: 'batch', operations: [edit] }, { name: 'sequence', operations: [edit] },
    { name: 'dialogue.anchor', shotId: IDS.shot, dialogueId, edit: { kind: 'remove', anchorId: IDS.layerAsset } },
    { name: 'dialogue.timing', shotId: IDS.shot, dialogueId, startMs: 0, endMs: 200 },
    { name: 'preset.apply', shotId: IDS.shot, layerId: IDS.layerAsset, presetId: 'fade-in' },
    { name: 'recipe.apply', shotId: IDS.shot, layerId: IDS.layerAsset, recipeId: IDS.layerBg, startMs: 0, bindings: {} }]) {
    expect(command({ ...payload, session, expectedRevision })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
  }
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(editorProjectStore.history.getSnapshot()).toBe(history);
  expect(command({ name: 'sequence', session, expectedRevision: before.revision, operations: [edit,
    { ...edit, dialogueId: IDS.layerAsset }, { name: 'undo' }] })).toMatchObject({ ok: true, data: {
    allSucceeded: false, changed: true, steps: [{ result: { ok: true } }, { result: { ok: false } }, { result: { ok: true } }],
  } });
  expect(command({ ...edit, session })).toMatchObject({ ok: true, data: { changed: true, dirty: true } });
  expect(editorProjectStore.getSnapshot()!.project.shots[0]!.dialogues[0]!.text).toBe('CLI edit');
});

it('generates an editable linked flash through Animator and follows its marker in the same revision', () => {
  editorProjectStore.open('C:/tmp/cli-effect.pandastage', buildProject());
  shotStore.select(IDS.shot);
  const state = command({ name: 'state' });
  if (!state.ok) throw new Error(state.message);
  const context = { session: state.data.session, shotId: IDS.shot };
  const mark = command({ ...context, name: 'effects.marker.set', title: 'Beat', timeMs: 500,
    expectedRevision: editorProjectStore.getSnapshot()!.revision });
  expect(mark.ok).toBe(true);
  const beat = editorProjectStore.getSnapshot()!.project.shots[0]!.timelineMarkers![0]!;
  const generated = command({ ...context, name: 'effects.burst.generate', sourceLayerId: IDS.layerAsset, anchorLayerId: IDS.layerChar,
    style: 'flash', driver: { kind: 'marker', id: beat.id }, durationFrames: 4, radius: 80, seed: 1,
    expectedRevision: editorProjectStore.getSnapshot()!.revision });
  expect(generated).toMatchObject({ ok: true, data: { cue: { name: '冲击闪光', lastDriverMs: 500 } } });
  const before = editorProjectStore.getSnapshot()!;
  const moved = command({ ...context, name: 'effects.marker.set', markerId: beat.id, title: 'Beat', timeMs: 625,
    expectedRevision: before.revision });
  expect(moved).toMatchObject({ ok: true, data: { revision: before.revision + 1 } });
  expect(command({ ...context, name: 'effects.inspect' })).toMatchObject({ ok: true,
    data: { cues: [{ lastDriverMs: 625 }], markers: [{ timeMs: 625 }] } });
});

it('places and seeks a single native emitter through Animator', async () => {
  const { DEFAULT_PARTICLE_EMITTER } = await import('../../src/domain/models/particleEmitter');
  editorProjectStore.open('C:/tmp/cli-particles.pandastage', buildProject());
  shotStore.select(IDS.shot);
  const state = command({ name: 'state' });
  if (!state.ok) throw new Error(state.message);
  const context = { session: state.data.session, shotId: IDS.shot };
  const placed = command({ ...context, name: 'effects.emitter.set', assetId: IDS.assetBg, title: 'Smoke',
    emitter: { ...DEFAULT_PARTICLE_EMITTER, mode: 'continuous', durationMs: 2800 },
    expectedRevision: editorProjectStore.getSnapshot()!.revision });
  if (!placed.ok) throw new Error(placed.message);
  const layerId = placed.data.layerId;
  const a = command({ ...context, name: 'effects.emitter.sample', layerId, timeMs: 2500 });
  const b = command({ ...context, name: 'effects.emitter.sample', layerId, timeMs: 2500 });
  expect(a).toEqual(b);
  expect(a).toMatchObject({ ok: true, data: { particles: expect.arrayContaining([expect.objectContaining({ ageMs: expect.any(Number) })]) } });
  expect(editorProjectStore.getSnapshot()!.project.shots[0]?.layers.filter(layer => layer.particleEmitter)).toHaveLength(1);
  const emitter = { ...DEFAULT_PARTICLE_EMITTER, appearance: { kind: 'disc', color: '#ffffff' } };
  const edit = { ...context, name: 'effects.emitter.set', layerId, emitter };
  const owner = () => editorProjectStore.getSnapshot()!.project.shots[0]?.layers.find(layer => layer.id === layerId);
  expect(command({ ...edit, expectedRevision: editorProjectStore.getSnapshot()!.revision })).toMatchObject({ ok: true });
  expect(owner()?.source).toMatchObject({ kind: 'asset', assetId: IDS.assetBg });
  expect(command({ ...edit, assetId: null, expectedRevision: editorProjectStore.getSnapshot()!.revision })).toMatchObject({ ok: true });
  expect(owner()?.source).toEqual({ kind: 'particle' });
});

it('does not silently move attached dialogue audio during an Animator seal', async () => {
  const { ProjectSchema } = await import('../../src/domain/models/project');
  const raw = buildProject(), audio = crypto.randomUUID();
  const base = ProjectSchema.parse({ ...raw, assets: [...raw.assets, { id: audio, kind: 'audio', name: '测试音',
    mimeType: 'audio/wav', relativePath: 'line.wav', durationMs: 1000 }] });
  const authored = new DialogueService().createManyTimed(base, { shotId: IDS.shot, lines: [{
    text: '带声音。', speakerType: 'character', characterId: IDS.character, speakerLayerId: IDS.layerChar,
    audioAssetId: audio, startMs: 1000, endMs: 2000, audioEndMs: 2000,
  }] }).project;
  const clip = authored.shots[0]!.dialogues[0]!.audioClipId;
  editorProjectStore.open('C:/tmp/seal-voice.pandastage', authored);
  const state = command({ name: 'state' });
  if (!state.ok) throw new Error(state.message);
  const before = editorProjectStore.getSnapshot()!;
  const input = { name: 'composition.seal', title: '选定演员', session: state.data.session, shotId: IDS.shot,
    expectedRevision: before.revision, layerIds: [IDS.layerChar] };
  expect(command(input)).toMatchObject({ ok: false, message: expect.stringContaining('composition.plan-seal') });
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(command({ ...input, audioClipIds: [clip] })).toMatchObject({ ok: true, data: { changed: true } });
  expect(editorProjectStore.getSnapshot()!.project.compositions?.[0]?.content.audioClips.map(row => row.id)).toEqual([clip]);
  expect(editorProjectStore.getSnapshot()!.project.shots[0]?.audioClips.some(row => row.id === clip)).toBe(false);
});

it('creates duplicate ordered glows atomically on two layers and queries a keyed effect identity', () => {
  editorProjectStore.open('C:/tmp/cli-effect-stack.pandastage', buildProject());
  shotStore.select(IDS.shot);
  const state = command({ name: 'state' });
  if (!state.ok) throw new Error(state.message);
  const context = { session: state.data.session, shotId: IDS.shot };
  const sendEdit = (edit: unknown, layerIds: string[]) => command({ ...context, name: 'effects.stack.edit',
    expectedRevision: editorProjectStore.getSnapshot()!.revision, edit, layerIds });
  for (const radius of [5, 10]) expect(sendEdit({ kind: 'add', settings: { kind: 'glow', radius, color: '#ffffee' } },
    [IDS.layerAsset, IDS.layerChar])).toMatchObject({ ok: true });
  const stack = editorProjectStore.getSnapshot()!.project.shots[0]!.layers.find(layer => layer.id === IDS.layerAsset)!.effectStack!;
  expect(stack).toHaveLength(2);
  expect(sendEdit({ kind: 'key.set', effectId: stack[1]!.id, key: { property: 'enabled', timeMs: 600, value: false } }, [IDS.layerAsset]))
    .toMatchObject({ ok: true });
  expect(command({ ...context, name: 'effects.stack.inspect', layerId: IDS.layerAsset, timeMs: 600 })).toMatchObject({
    ok: true, data: { evaluated: [{ id: stack[0]!.id }] },
  });
});

it('refuses a stale instance-only landing correction after the editor changes the public parameter', async () => {
  const { randomUUID } = await import('node:crypto');
  const { ProjectSchema } = await import('../../src/domain/models/project');
  const { sealComposition } = await import('../../src/domain/services/CompositionService');
  const { exposeCompositionParameter, setCompositionParameterOverride } = await import('../../src/domain/services/CompositionParameterService');
  const raw = buildProject(), audio = randomUUID(), clip = randomUUID();
  const scented = ProjectSchema.parse({ ...raw, assets: [...raw.assets, { id: audio, kind: 'audio', name: 'Hit',
    relativePath: 'hit.wav', mimeType: 'audio/wav', sha256: 'c'.repeat(64), durationMs: 400 }],
    shots: raw.shots.map(shot => ({ ...shot, audioClips: [{ id: clip, assetId: audio, name: 'Hit', role: 'sfx',
      startMs: 700, endMs: 1000, offsetMs: 0, volume: 1 }] })),
  });
  const sealed = sealComposition(scented, IDS.shot, { name: 'Hit', layerIds: [IDS.layerAsset], audioClipIds: [clip] });
  const exposed = exposeCompositionParameter(sealed.project, sealed.definition.id, 'Local timing', { kind: 'audio-delay', clipId: clip });
  editorProjectStore.open('C:/tmp/landing.pandastage', exposed.project);
  const state = command({ name: 'state' });
  if (!state.ok) throw new Error(state.message);
  const expectedRevision = editorProjectStore.getSnapshot()!.revision;
  editorProjectStore.editProject(project => setCompositionParameterOverride(project, IDS.shot, sealed.instance.id, exposed.parameter.id,
    { kind: 'audio-delay', milliseconds: 25 }), 'Human edit');
  const request = { name: 'composition.audio.nudge', session: state.data.session, shotId: IDS.shot, layerId: sealed.instance.id,
    parameterId: exposed.parameter.id, parentFrames: 2 };
  expect(command({ ...request, expectedRevision })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
  expect(command({ ...request, expectedRevision: editorProjectStore.getSnapshot()!.revision }))
    .toMatchObject({ ok: true, data: { milliseconds: 108, deltaMs: 83 } });
});

it('creates a blank native graphic and commits the first editable vector contour through Animator', () => {
  editorProjectStore.open('C:/tmp/graphic-native.pandastage', buildProject());
  const state = command({ name: 'state' });
  if (!state.ok) throw new Error(state.message);
  const session = state.data.session;
  const made = command({ name: 'graphic.native.create', session, expectedRevision: editorProjectStore.getSnapshot()!.revision,
    title: 'An eye', width: 160, height: 120 });
  if (!made.ok) throw new Error(made.message);
  expect(made.data.animationId).toBeTruthy();
  const draw = command({ name: 'graphic.native.draw', session, expectedRevision: editorProjectStore.getSnapshot()!.revision,
    animationId: made.data.animationId, frameOrdinal: 0, drawing: { geometry: { kind: 'ellipse', x: 10, y: 10, width: 80, height: 40 },
      fill: '#2255ff', stroke: { color: '#000000', width: 3 } } });
  expect(draw).toMatchObject({ ok: true, data: { frameOrdinal: 0, nodePath: [expect.stringMatching(/^native-/)] } });
  expect(editorProjectStore.getSnapshot()!.project.assets).toEqual(buildProject().assets);
});

it('discards an SVG import if editing pauses or the same project reopens while geometry loads', async () => {
  const project = buildProject();
  editorProjectStore.open('C:/tmp/svg.pandastage', project);
  const state = command({ name: 'state' });
  if (!state.ok) throw Error(state.message);
  const request = requestFor({ name: 'graphic.native.svg.import', session: state.data.session,
    expectedRevision: editorProjectStore.getSnapshot()!.revision,
    svg: '<svg width="20" height="20"><rect width="10" height="10"/></svg>' });
  let active = true;
  const paused = executeDesktopNativeGeometry(request, () => active, preview);
  active = false;
  expect(await paused).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
  const stale = executeDesktopNativeGeometry(request, () => true, preview);
  editorProjectStore.open('C:/tmp/svg.pandastage', project);
  const reopened = editorProjectStore.getSnapshot();
  expect(await stale).toMatchObject({ ok: false, code: 'STALE_SESSION' });
  expect(editorProjectStore.getSnapshot()).toBe(reopened);
});

it('places an editable grouped SVG at the requested time as one undo step', async () => {
  vi.stubGlobal('DOMParser', new Window().DOMParser);
  try {
    const original = buildProject();
    editorProjectStore.open('C:/tmp/graphic-svg-placement.pandastage', original);
    const state = command({ name: 'state' });
    if (!state.ok) throw Error(state.message);
    const args = { session: state.data.session, expectedRevision: editorProjectStore.getSnapshot()!.revision,
      svg: '<svg width="80" height="40"><g id="翼"><rect width="30" height="20" fill="#2288ee"/></g></svg>' };
    expect(await geometry({ name: 'graphic.native.svg.inspect', ...args })).toMatchObject({
      ok: true, data: { groups: 1, elements: 1, warnings: [] },
    });
    const shotId = original.shots[0]!.id;
    const place = (id: string) => geometry({ name: 'graphic.native.svg.import', ...args,
      placement: { shotId: id, startTimeMs: 375 } });
    expect((await place(crypto.randomUUID())).ok).toBe(false);
    expect(editorProjectStore.getSnapshot()!.revision).toBe(args.expectedRevision);
    const result = await place(shotId);
    if (!result.ok) throw Error(result.message);
    const changed = editorProjectStore.getSnapshot()!;
    expect(changed.revision).toBe(args.expectedRevision + 1);
    expect(changed.project.animations.length).toBe(original.animations.length + 1);
    expect(changed.project.shots[0]!.layers.find(row => row.id === result.data.layerId)).toMatchObject({
      source: { kind: 'animation', animationId: result.data.animationId }, startTimeMs: 375,
      x: original.width / 2, y: original.height / 2,
    });
    editorProjectStore.undo();
    expect(editorProjectStore.getSnapshot()!.project).toEqual(original);
  } finally { vi.unstubAllGlobals(); }
});

it('inspects, imports once and exports editable SVG through Animator with live revision checks', async () => {
  vi.stubGlobal('DOMParser', new Window().DOMParser);
  try {
    editorProjectStore.open('C:/tmp/graphic-svg.pandastage', buildProject());
    const state = command({ name: 'state' });
    if (!state.ok) throw new Error(state.message);
    const revision = editorProjectStore.getSnapshot()!.revision;
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"><rect width="30" height="20" fill="#2288ee"/><image/></svg>';
    const args = { session: state.data.session, expectedRevision: revision, svg };
    expect(await geometry({ name: 'graphic.native.svg.inspect', ...args })).toMatchObject({
      ok: true, data: { width: 80, height: 40, elements: 1, warnings: [expect.objectContaining({ reason: expect.any(String) })] },
    });
    expect(editorProjectStore.getSnapshot()!.revision).toBe(revision);
    const imported = await geometry({ name: 'graphic.native.svg.import', ...args });
    if (!imported.ok) throw new Error(imported.message);
    expect(await geometry({ name: 'graphic.native.svg.import', ...args })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(command({ name: 'graphic.native.svg.export', session: args.session, expectedRevision: editorProjectStore.getSnapshot()!.revision,
      animationId: imported.data.animationId, frameOrdinal: 0 })).toMatchObject({
      ok: true, data: { elements: 1, svg: expect.stringContaining('fill="#2288ee"'), warnings: [] },
    });
  } finally {
    vi.unstubAllGlobals();
  }
});

it('corrects a saved foot contact from the desktop contract without claiming another occurrence', () => {
  editorProjectStore.open('C:/tmp/cli-landing.pandastage', buildProject());
  shotStore.select(IDS.shot);
  const state = command({ name: 'state' });
  if (!state.ok) throw new Error(state.message);
  const session = state.data.session;
  const before = editorProjectStore.getSnapshot()!;
  const edit = {
    layerId: IDS.layerChar, side: 'left', occurrence: 2, phase: 'landing', origin: 'inferred',
    source: { version: 'reference-a', frame: 20, fps: 30 }, frame: 38, range: { first: 20, last: 38 },
  };
  const create = { name: 'effects.marker.foot-contact', session, shotId: IDS.shot, expectedRevision: before.revision, edit };
  expect(command(create)).toMatchObject({ ok: true, data: { range: { first: 20, last: 38, count: 19 } } });
  const written = editorProjectStore.getSnapshot()!;
  const marker = written.project.shots[0]!.timelineMarkers![0]!;
  const correct = { ...create, edit: { ...edit, markerId: marker.id, side: 'right', origin: 'manual' } };
  expect(command(correct)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
  expect(command({ ...correct, expectedRevision: written.revision })).toMatchObject({
    ok: true, data: { marker: { id: marker.id, footContact: { side: 'right', occurrence: 2,
      origin: 'manual', source: edit.source } } },
  });
  expect(editorProjectStore.getSnapshot()!.project.shots[0]!.timelineEvents).toEqual(before.project.shots[0]!.timelineEvents);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
});

it('story search previews the explicit second editorial occurrence and refuses stale identity without editing', () => {
  const project = new DialogueService({ createId: () => dialogueId }).create(buildProject(), {
    shotId: IDS.shot, text: '第二次台词', pointTimeMs: 250, speakerType: 'narrator',
  });
  const sequenceId = crypto.randomUUID();
  const occurrences = [crypto.randomUUID(), crypto.randomUUID()].map(id => ({ id, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1000 }));
  const edited = ProjectSchema.parse({ ...project, activeEditorialSequenceId: sequenceId, editorialSequences: [{ id: sequenceId, name: '重复', occurrences }] });
  editorProjectStore.open('C:/tmp/story.pandastage', edited);
  const state = command({ name: 'state' });
  if (!state.ok) throw new Error(state.message);
  const session = state.data.session;
  const expectedRevision = editorProjectStore.getSnapshot()!.revision;
  const perform = (action: unknown) => command({ name: 'editorial.sequence', session, action });
  const found = perform({ kind: 'story.search', text: '第二次台词', expectedRevision });
  expect(found.ok).toBe(true);
  if (!found.ok) throw new Error(found.message);
  const hits = found.data.hits as { occurrenceId: string; outputTimeMs: number }[];
  expect(hits.map(hit => hit.occurrenceId)).toEqual(occurrences.map(row => row.id));
  expect(perform({ kind: 'story.preview', target: hits[1], expectedRevision })).toMatchObject({ ok: true, data: { previewed: true } });
  expect(preview.mock.calls.at(-1)).toMatchObject([edited, IDS.shot, 'project', { startTimeMs: hits[1]!.outputTimeMs }]);
  expect(perform({ kind: 'story.preview', target: { ...hits[1], occurrenceId: occurrences[0]!.id }, expectedRevision }))
    .toMatchObject({ ok: false, code: 'NOT_FOUND' });
  expect(editorProjectStore.getSnapshot()!.revision).toBe(expectedRevision);
});
