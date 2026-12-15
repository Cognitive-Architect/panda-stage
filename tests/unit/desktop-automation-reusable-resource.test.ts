import { afterEach, expect, it } from 'vitest';
import { DialogueService, LayerMotionService, LayerService, ShotService, type Project } from '../../src/domain';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { FACE_GRAPHIC_ID, graphicFaceProject } from '../helpers/graphicFaceProject';
import { IDS } from './domain/testProject';

const sessionId = '93500000-0000-4000-8000-000000000001';
afterEach(() => editorProjectStore.clear());

function open(project: Project) {
  editorProjectStore.open('D:/test/reusable-resources', project);
  const session = { sessionId, instanceId: editorProjectStore.getProjectInstanceId()!, projectId: project.id };
  return (command: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    requestId: sessionId, appVersion: '0.1.0', sessionId, deadlineMs: Date.now() + 5000,
    command: 'target' in command ? command : { session, expectedRevision: editorProjectStore.getSnapshot()!.revision, ...command },
  }), () => false);
}

it('saves and lists a native Graphic range, plans it read-only, and places a distinct instance in another Shot', () => {
  const project = new ShotService().create(graphicFaceProject(), { name: '第二镜', durationMs: 2500 });
  const target = project.shots[1]!;
  const run = open(project);
  const segment = { name: '复用表情片段', animationId: FACE_GRAPHIC_ID, range: { firstFrame: 1, lastFrame: 2 },
    playback: { mode: 'loop', endBehavior: 'hold' }, position: { x: 320, y: 240 } };
  const bad = run({ name: 'animation-segment.save', segment: { ...segment, range: { firstFrame: 1, lastFrame: 42 } } });
  expect(bad).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  const saved = run({ name: 'animation-segment.save', segment });
  if (!saved.ok) throw new Error(saved.message);
  const segmentId = (saved.data.segment as { id: string }).id;
  expect(run({ name: 'query', target: { kind: 'animation-segments', search: '表情' } })).toMatchObject({
    ok: true, data: { total: 1, items: [{ id: segmentId, ...segment }] },
  });
  const beforePlace = editorProjectStore.getSnapshot()!;
  expect(run({ name: 'animation-segment.save', segment, replaceId: segmentId }))
    .toMatchObject({ ok: true, data: { changed: false } });
  const input = { shotId: target.id, segmentId, startTimeMs: 500 };
  const planned = run({ name: 'animation-segment.plan', ...input });
  expect(planned).toMatchObject({ ok: true, data: { ...input, range: segment.range, position: segment.position } });
  if (planned.ok) expect(planned.data).not.toHaveProperty('layerId');
  expect(editorProjectStore.getSnapshot()).toBe(beforePlace);
  const placed = run({ name: 'animation-segment.place', ...input });
  if (!placed.ok) throw new Error(placed.message);
  const after = editorProjectStore.getSnapshot()!.project;
  expect(after.shots[0]).toEqual(project.shots[0]);
  expect(after.shots[1]!.layers).toContainEqual(expect.objectContaining({ id: placed.data.layerId,
    source: { kind: 'animation', animationId: FACE_GRAPHIC_ID }, animationSourceRange: segment.range,
    startTimeMs: 500, animationPlayback: segment.playback }));
  expect(after.animations).toEqual(project.animations);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()?.project).toEqual(beforePlace.project);
});

it('keeps saved Shot templates separate from existing and instantiated Shots', () => {
  const project = new DialogueService().create(graphicFaceProject(), {
    shotId: IDS.shot, characterId: IDS.character, text: '不复制为对白', pointTimeMs: 500,
  });
  const run = open(project);
  const saved = run({ name: 'shot-template.save', shotId: IDS.shot, title: '房间镜头' });
  if (!saved.ok) throw new Error(saved.message);
  const { templateId } = saved.data;
  expect(editorProjectStore.getSnapshot()?.project.shots).toEqual(project.shots);
  expect(run({ name: 'shot-template.rename', templateId, title: '房间结构' }))
    .toMatchObject({ ok: true, data: { changed: true } });
  expect(run({ name: 'query', target: { kind: 'shot-templates', search: '结构' } }))
    .toMatchObject({ ok: true, data: { total: 1, items: [{ id: templateId, name: '房间结构', audioClipCount: 0 }] } });
  expect(run({ name: 'shot.from-template', templateId, title: '第二镜' })).toMatchObject({ ok: true, data: { changed: true } });
  const beforeDelete = editorProjectStore.getSnapshot()!.project;
  expect(beforeDelete.shots[1]!.dialogues).toEqual([]);
  const ids = new Set(beforeDelete.shots[0]!.layers.map(layer => layer.id));
  expect(beforeDelete.shots[1]!.layers.every(layer => !ids.has(layer.id))).toBe(true);
  expect(run({ name: 'shot-template.delete', templateId })).toMatchObject({ ok: true, data: { changed: true } });
  expect(editorProjectStore.getSnapshot()?.project.shots).toEqual(beforeDelete.shots);
  expect(editorProjectStore.getSnapshot()?.project.shotTemplates).toEqual([]);
});

it('manages recipes, lists target binding requirements and never deletes already baked motion', () => {
  const base = graphicFaceProject();
  const placed = new LayerService().createFromAnimation(base, IDS.shot, {
    animationId: FACE_GRAPHIC_ID, position: { x: 500, y: 400 }, startTimeMs: 0,
  });
  const address = { shotId: IDS.shot, layerId: placed.layer.id };
  const motion = new LayerMotionService();
  const keyed = motion.applyKeys(placed.project, { ...address, timeMs: 500 }, { 'transform.offsetX': 75 });
  const project = motion.saveUserMotionPreset(keyed, { ...address, name: '移步', startMs: 0, endMs: 500 });
  const preset = project.userMotionPresets![0]!;
  const run = open(project);
  const first = { id: '93500000-0000-4000-8000-000000000002', kind: 'motion', offsetMs: 0, presetId: preset.id };
  const second = { id: '93500000-0000-4000-8000-000000000003', kind: 'expression', offsetMs: 700, durationMs: 250, preferredName: '笑' };
  const recipe = { name: '登场', steps: [first, second] };
  expect(run({ name: 'recipe.save', recipe: { ...recipe, steps: [{ ...first, presetId: sessionId }] } }))
    .toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  const saved = run({ name: 'recipe.save', recipe });
  if (!saved.ok) throw new Error(saved.message);
  const recipeId = (saved.data.recipe as { id: string }).id;
  const before = editorProjectStore.getSnapshot()!;
  expect(run({ name: 'query', target: { kind: 'action-recipe', recipeId, target: address } })).toMatchObject({
    ok: true, data: { motionDependencies: [{ id: preset.id, name: '移步' }], bindings: [{ stepId: second.id, options: [] }] },
  });
  expect(run({ name: 'query', target: { kind: 'action-recipes', search: '登场' } })).toMatchObject({
    ok: true, data: { total: 1, items: [{ id: recipeId, name: '登场', stepCount: 2 }] },
  });
  expect(run({ name: 'query', target: { kind: 'action-recipes', target: address, limit: 1 } })).toMatchObject({
    ok: true, data: { target: address, total: 1, items: [{ id: recipeId,
      candidate: { status: 'missing-binding', missingBindings: [second.id], verifiedOnTimeline: false } }] },
  });
  expect(run({ name: 'recipe.save', recipe, replaceId: recipeId })).toMatchObject({ ok: true, data: { changed: false } });
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(run({ name: 'recipe.rename', recipeId, title: '登场改名' })).toMatchObject({ ok: true, data: { changed: true } });
  expect(run({ name: 'recipe.apply', ...address, recipeId, startMs: 1_000, bindings: { [second.id]: null } }))
    .toMatchObject({ ok: true, data: { changed: true } });
  const baked = editorProjectStore.getSnapshot()!.project.shots;
  expect(baked).not.toEqual(project.shots);
  expect(run({ name: 'recipe.delete', recipeId })).toMatchObject({ ok: true, data: { changed: true } });
  expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(baked);
  expect(editorProjectStore.getSnapshot()!.project.userMotionPresets).toEqual(project.userMotionPresets);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(4);
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()!.project.actionRecipes?.[0]?.name).toBe('登场改名');
});

it('saves an ordered batch of formal Shot templates as one undo and does not persist any partial batch', () => {
  const project = new ShotService().create(graphicFaceProject(), { name: '后镜', durationMs: 2500 });
  const [first, last] = project.shots;
  const run = open(project);
  const before = editorProjectStore.getSnapshot();
  const second = { shotId: last!.id, title: '后一镜', includeNonDialogueAudio: true };
  expect(run({ name: 'shot-template.save-many', shots: [second, { shotId: first!.id, title: second.title }] }))
    .toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  expect(run({ name: 'shot-template.save-many', expectedRevision: 100,
    shots: [second, { shotId: first!.id, title: '前一镜' }] })).toMatchObject({ ok: false });
  expect(run({ name: 'shot-template.save-many', shots: [second, { shotId: first!.id, title: '前一镜' }] }))
    .toMatchObject({ ok: true, data: { changed: true, templates: [
      { shotId: last!.id, title: '后一镜', includeNonDialogueAudio: true, templateId: expect.any(String) },
      { shotId: first!.id, title: '前一镜', includeNonDialogueAudio: false, templateId: expect.any(String) },
    ] } });
  expect(editorProjectStore.getSnapshot()?.project.shots).toEqual(project.shots);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()?.project).toEqual(before?.project);
});

it('captures an authored motion into a recipe in one Undo and applies it to an independent Shot', () => {
  const base = new ShotService().create(graphicFaceProject(), { name: '续集镜头', durationMs: 2500 });
  const targetShot = base.shots.at(-1)!;
  const layers = new LayerService();
  const at = { animationId: FACE_GRAPHIC_ID, position: { x: 500, y: 400 }, startTimeMs: 0 };
  const origin = layers.createFromAnimation(base, IDS.shot, at);
  const target = layers.createFromAnimation(origin.project, targetShot.id, at);
  const address = { shotId: IDS.shot, layerId: origin.layer.id };
  const source = new LayerMotionService().applyKeys(target.project,
    { ...address, timeMs: 500 }, { 'transform.offsetX': 75 });
  const run = open(source);
  const before = editorProjectStore.getSnapshot();
  const input = { name: 'recipe.capture-motion', ...address, title: '实拍走位', startMs: 0, endMs: 500 };
  expect(run({ ...input, endMs: 0 })).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(editorProjectStore.getSnapshot()).toBe(before);
  const capture = run(input);
  if (!capture.ok) throw Error(capture.message);
  const { recipeId, presetId } = capture.data;
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(source.shots);
  expect(run({ name: 'query', target: { kind: 'action-recipe', recipeId } })).toMatchObject({
    ok: true, data: { recipe: { id: recipeId }, motionDependencies: [{ id: presetId, name: '实拍走位' }] },
  });
  expect(run({ name: 'query', target: { kind: 'action-recipes', target: { shotId: targetShot.id, layerId: target.layer.id } } }))
    .toMatchObject({ ok: true, data: { items: [{ id: recipeId, candidate: { status: 'preview-required', verifiedOnTimeline: false } }] } });
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()?.project.actionRecipes).toEqual(source.actionRecipes);
  expect(editorProjectStore.getSnapshot()?.project.userMotionPresets).toEqual(source.userMotionPresets);
  expect(editorProjectStore.redo()).toBe(true);
  expect(run({ name: 'recipe.apply', recipeId, shotId: targetShot.id, layerId: target.layer.id, startMs: 500, bindings: {} }))
    .toMatchObject({ ok: true, data: { changed: true } });
  const after = editorProjectStore.getSnapshot()!.project;
  expect(after.shots[0]).toEqual(source.shots[0]);
  expect(after.shots.at(-1)!.layers.find(item => item.id === target.layer.id)?.shotMotion?.tracks)
    .toContainEqual(expect.objectContaining({ property: 'transform.offsetX',
      keys: expect.arrayContaining([expect.objectContaining({ timeMs: 1000, value: 75 })]) }));
});
