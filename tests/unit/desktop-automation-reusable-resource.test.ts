import { afterEach, expect, it } from 'vitest';
import { DialogueService, ShotService, type Project } from '../../src/domain';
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
