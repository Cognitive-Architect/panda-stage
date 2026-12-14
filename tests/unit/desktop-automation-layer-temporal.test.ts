import { afterEach, expect, it } from 'vitest';
import { LayerService, evaluateShotAtTime, type Project } from '../../src/domain';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { FACE_GRAPHIC_ID, graphicFaceProject } from '../helpers/graphicFaceProject';
import { buildProject, IDS } from './domain/testProject';

const sessionId = '39100000-0000-4000-8000-000000000001';

function execute(command: unknown) {
  return executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    requestId: sessionId, sessionId, deadlineMs: Date.now() + 5000, appVersion: '0.1.0', command,
  }), () => false);
}
function open(project: Project) {
  editorProjectStore.open('C:/testing/formal-temporal.pandastage', project);
  const session = { sessionId, projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  return (layerId: string, edit: unknown, expectedRevision = editorProjectStore.getSnapshot()!.revision) =>
    execute({ name: 'layer.temporal.edit', session, shotId: IDS.shot, layerId, edit, expectedRevision });
}
afterEach(() => editorProjectStore.clear());

it('adds, queries and clears a real Expression step without changing the shared default pose', () => {
  const base = buildProject();
  const layer = base.shots[0]!.layers.find(item => item.source.kind === 'character')!;
  const edit = open(base);
  const added = edit(layer.id, { kind: 'expression.set', timeMs: 499, expressionId: IDS.expressionAngry });
  if (!added.ok) throw new Error(added.message);
  expect(added.data).toMatchObject({ changed: true, timeMs: 500, expressionId: IDS.expressionAngry,
    event: { type: 'expression', startMs: 500, endMs: 500, expressionId: IDS.expressionAngry } });
  const eventId = (added.data.event as { id: string }).id;
  const snapshot = editorProjectStore.getSnapshot()!;
  const evaluated = (time: number) =>
    evaluateShotAtTime(snapshot.project.shots[0]!, time, snapshot.project).layers.find(item => item.id === layer.id)?.currentExpressionId;
  expect(evaluated(458)).toBe(IDS.expressionNormal);
  expect(evaluated(500)).toBe(IDS.expressionAngry);
  expect(evaluated(1000)).toBe(IDS.expressionAngry);
  expect(snapshot.project.characters).toEqual(base.characters);
  expect(execute({ name: 'query', target: { kind: 'timeline-events', shotId: IDS.shot, layerId: layer.id, fromMs: 500 } }))
    .toMatchObject({ ok: true, data: { items: [expect.objectContaining({ id: eventId, expressionId: IDS.expressionAngry })] } });
  expect(edit(layer.id, { kind: 'expression.set', timeMs: 500, expressionId: IDS.expressionAngry }))
    .toMatchObject({ ok: true, data: { changed: false } });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  expect(edit(layer.id, { kind: 'expression.remove', eventId })).toMatchObject({ ok: true, data: { changed: true } });
  expect(editorProjectStore.getSnapshot()?.project.shots[0]!.timelineEvents).toEqual(base.shots[0]!.timelineEvents);
});

it('sets explicit source-frame keys and closes only the active Graphic playback window', () => {
  const base = graphicFaceProject();
  const placement = { animationId: FACE_GRAPHIC_ID, startTimeMs: 0, position: { x: 200, y: 250 } };
  const first = new LayerService().createFromAnimation(base, IDS.shot, placement);
  const second = new LayerService().createFromAnimation(first.project, IDS.shot, placement);
  const edit = open(second.project);
  const id = first.layer.id;
  const attempt = (timeMs: number, sourceFrameIndex: number) => ({
    kind: 'graphic-frame.set', animationId: FACE_GRAPHIC_ID, timeMs, sourceFrameIndex,
  });
  const initial = editorProjectStore.getSnapshot()!;
  expect(edit(id, attempt(500, 1))).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(edit(id, attempt(initial.project.shots[0]!.durationMs, 9))).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(editorProjectStore.getSnapshot()).toBe(initial);
  expect(edit(id, { kind: 'animation.playback', mode: 'loop', endBehavior: 'hold' }))
    .toMatchObject({ ok: true, data: { playback: { mode: 'loop', endBehavior: 'hold' } } });
  expect(edit(id, { kind: 'graphic-playback.sync', timeMs: 0, endMs: 1000, animationId: FACE_GRAPHIC_ID,
    settings: { firstFrame: 0, range: { firstFrame: 0, lastFrame: 2 }, playback: { mode: 'loop', endBehavior: 'hold' } } }))
    .toMatchObject({ ok: true, data: { event: { type: 'graphic-playback', endMs: 1000, firstFrame: 0 } } });
  const frame = edit(id, attempt(500, 9));
  if (!frame.ok) throw new Error(frame.message);
  expect(frame.data).toMatchObject({ changed: true, event: { type: 'graphic-frame', sourceFrameIndex: 9, startMs: 500 } });
  const eventId = (frame.data.event as { id: string }).id;
  const changed = editorProjectStore.getSnapshot()!.project.shots[0]!;
  expect(changed.timelineEvents).toContainEqual(expect.objectContaining({ type: 'graphic-playback', endMs: 500, layerId: id }));
  expect(changed.layers.find(item => item.id === second.layer.id)).toEqual(second.layer);
  expect(execute({ name: 'query', target: { kind: 'timeline-events', shotId: IDS.shot, layerId: id, fromMs: 500 } }))
    .toMatchObject({ ok: true, data: { items: [expect.objectContaining({ id: eventId, sourceFrameIndex: 9 })] } });
  expect(edit(id, { kind: 'graphic-frame.remove', eventId, animationId: FACE_GRAPHIC_ID, timeMs: 500 }))
    .toMatchObject({ ok: true, data: { changed: true } });
  expect(edit(id, { kind: 'animation.source-loop', firstFrame: 0, lastFrame: 3, closingReference: true }))
    .toMatchObject({ ok: true, data: { changed: true, sourceRange: { firstFrame: 0, lastFrame: 2 } } });
  expect(execute({ name: 'query', target: { kind: 'object', shotId: IDS.shot, layerId: id } }))
    .toMatchObject({ ok: true, data: { object: { animationSourceRange: { firstFrame: 0, lastFrame: 2 } } } });
});
