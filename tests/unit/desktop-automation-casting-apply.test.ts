import { afterEach, expect, it } from 'vitest';
import { evaluateShotAtTime, ProjectSchema, resolveShotVisualParts } from '../../src/domain';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as store } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { buildProject, IDS } from './domain/testProject';

const sessionId = '80500000-0000-4000-8000-000000000001';
const root = 'C:/example/casting.pandastage';
const shotId = IDS.shot;
const candidate = { kind: 'imported-image', assetId: IDS.assetChar2, title: '选中的演员', expressionName: '受惊' };

function execute({ instanceId = store.getProjectInstanceId(), expectedRevision = 0,
  ...overrides }: Record<string, unknown> = {}) {
  const raw = DesktopAutomationRendererRequestSchema.parse({
    requestId: crypto.randomUUID(), sessionId, appVersion: 'test', deadlineMs: Date.now() + 10_000,
    command: { name: 'casting.apply', candidate, placement: { kind: 'place' }, shotId, expectedRevision,
      session: { sessionId, projectId: IDS.project, instanceId }, ...overrides },
  });
  return executeDesktopAutomation(raw, () => false);
}

afterEach(() => store.clear());

it('assembles the exact imported image and places an editable actor in one History action', () => {
  const original = buildProject();
  store.open(root, original);
  const result = execute({ placement: { kind: 'place', position: { x: 180, y: 240 } } });
  expect(result).toMatchObject({ ok: true, data: {
    assembled: true, revision: 1, shotId, layerId: expect.any(String), characterId: expect.any(String),
  } });
  if (!result.ok) throw new Error(result.message);
  const project = ProjectSchema.parse(store.getSnapshot()?.project);
  const created = project.characters.find(actor => actor.id === result.data.characterId);
  expect(created).toMatchObject({ mode: 'single-image', expressions: [{ name: '受惊', assetId: IDS.assetChar2 }] });
  const shot = project.shots.find(shot => shot.id === shotId)!;
  const layer = shot.layers.find(item => item.id === result.data.layerId);
  expect(layer).toMatchObject({ x: 180, y: 240, source: { kind: 'character', characterId: created?.id } });
  expect(resolveShotVisualParts(project, shot, evaluateShotAtTime(shot, 0, project))
    .find(item => item.ownerLayerId === layer?.id)?.parts).toEqual([expect.objectContaining({ assetId: IDS.assetChar2 })]);
  expect(store.history.getSnapshot().undoCount).toBe(1);
  expect(store.undo()).toBe(true);
  expect(store.getSnapshot()?.project).toEqual(original);
  expect(store.redo()).toBe(true);
  expect(store.getSnapshot()?.project.shots[0]?.layers).toEqual(project.shots[0]?.layers);
});

it('swaps only an explicitly addressed placeholder, keeping its layer identity and authored position', () => {
  const project = buildProject();
  const original = ProjectSchema.parse({ ...project,
    characters: project.characters.map(actor => ({ ...actor, appearanceStatus: 'placeholder' })),
    shots: project.shots.map(shot => ({ ...shot, timelineEvents: [
      { id: crypto.randomUUID(), type: 'move', layerId: IDS.layerChar, startMs: 0, endMs: 600,
        from: { x: 500, y: 600 }, to: { x: 700, y: 800 }, easing: 'linear' },
    ] })),
  });
  store.open(root, original);
  const before = original.shots[0]!.layers.find(layer => layer.id === IDS.layerChar)!;
  const result = execute({ placement: { kind: 'replace-placeholder', layerId: IDS.layerChar } });
  expect(result).toMatchObject({ ok: true, data: {
    kind: 'replace-character', assembled: true, revision: 1, layerId: IDS.layerChar, characterId: expect.any(String),
  } });
  if (!result.ok) throw new Error(result.message);
  const after = store.getSnapshot()!.project;
  const retained = after.shots[0]!.layers.find(layer => layer.id === before.id);
  expect(retained).toMatchObject({ x: before.x, y: before.y,
    source: { kind: 'character', characterId: result.data.characterId } });
  expect(retained?.parentLayerId).toBe(before.parentLayerId);
  expect(after.shots[0]?.timelineEvents).toEqual(original.shots[0]?.timelineEvents);
  expect(after.shots[0]?.layers).toHaveLength(original.shots[0]!.layers.length);
  expect(after.shots[0]?.dialogues).toEqual(original.shots[0]?.dialogues);
  expect(after.characters.find(actor => actor.id === IDS.character)?.appearanceStatus).toBe('placeholder');
  expect(store.history.getSnapshot().undoCount).toBe(1);
  expect(store.undo()).toBe(true);
  expect(store.getSnapshot()?.project).toEqual(original);
});

it('rejects stale or non-placeholder targets without leaking a newly assembled character or History', () => {
  const original = buildProject();
  store.open(root, original);
  expect(execute({ expectedRevision: 9 })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
  expect(execute({ placement: { kind: 'replace-placeholder', layerId: IDS.layerChar } }))
    .toMatchObject({ ok: false, message: expect.stringContaining('不是占位角色') });
  expect(execute({ placement: { kind: 'place', expressionId: IDS.unknownExpression } })).toMatchObject({ ok: false });
  expect(store.getSnapshot()?.project).toEqual(original);
  expect(store.history.getSnapshot().undoCount).toBe(0);

  const result = execute({ candidate: { kind: 'character', characterId: IDS.character },
    placement: { kind: 'place', expressionId: IDS.expressionAngry } });
  expect(result).toMatchObject({ ok: true, data: { assembled: false, characterId: IDS.character } });
  expect(store.getSnapshot()?.project.characters).toHaveLength(original.characters.length);
});
