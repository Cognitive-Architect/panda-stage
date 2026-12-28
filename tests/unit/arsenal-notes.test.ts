import { afterEach, expect, it } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { planSeriesTemplate } from '../../src/domain/services/SeriesTemplateService';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject, IDS } from './domain/testProject';

const sessionId = crypto.randomUUID();
function run(command: unknown) {
  return executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    requestId: crypto.randomUUID(), sessionId, appVersion: '0.1.0', deadlineMs: Date.now() + 5000, command,
  }), () => false);
}
function write(edit: object, expectedRevision = editorProjectStore.getSnapshot()!.revision) {
  const session = { sessionId, projectId: IDS.project, instanceId: editorProjectStore.getProjectInstanceId() };
  return run({ name: 'arsenal.note', session, expectedRevision, shotId: IDS.shot, edit });
}
const read = () => run({ name: 'query', target: { kind: 'arsenal-handoff', shotId: IDS.shot, search: '衣摆' } });
const add = { kind: 'add', category: 'repair', text: '腿被挡住，让衣摆跟着膝盖轻颤', layerId: IDS.layerChar, timeMs: 500 };
afterEach(() => editorProjectStore.clear());

it('retains a scoped production decision and marks it for review after the authored inputs change', () => {
  editorProjectStore.open('D:/inn', buildProject());
  const revision = editorProjectStore.getSnapshot()!.revision;
  const saved = write(add);
  if (!saved.ok) throw new Error(saved.message);
  const id = saved.data.noteId;
  expect(read()).toMatchObject({ ok: true, data: { total: 1, items: [{
    kind: 'note', id, category: 'repair', source: 'agent', status: 'current', timeMs: 500, layerId: IDS.layerChar,
  }] } });
  expect(write(add, revision)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
  const recorded = ProjectSchema.parse(JSON.parse(JSON.stringify(editorProjectStore.getSnapshot()!.project)));
  const next = planSeriesTemplate(recorded, {
    seriesId: crypto.randomUUID(), templateId: crypto.randomUUID(), versionId: crypto.randomUUID(), version: 1, slots: [],
    retain: { actors: true, sets: true, recipes: false, director: false, subtitles: true, delivery: false },
  });
  expect(next.issues).toEqual([]);
  expect(next.project).toBeTruthy();
  expect(next.project?.arsenalNotes).toBeUndefined();
  recorded.characters[0]!.name = '替换后的掌柜';
  editorProjectStore.open('D:/reopened', recorded);
  expect(read()).toMatchObject({ data: { items: [{ id, status: 'review', changed: ['cast'] }] } });
  const edit = { kind: 'revise', id, category: 'repair', text: '衣摆要轻颤' };
  expect(write(edit)).toMatchObject({ ok: true });
  expect(read()).toMatchObject({ data: { items: [{ id, text: edit.text, status: 'review' }] } });
  expect(write({ kind: 'recheck', id })).toMatchObject({ ok: true });
  expect(read()).toMatchObject({ data: { items: [{ id, status: 'current', changed: [] }] } });
  expect(write({ kind: 'remove', id })).toMatchObject({ ok: true });
  expect(read()).toMatchObject({ data: { total: 0 } });
  expect(editorProjectStore.getSnapshot()!.project.arsenalNotes).toBeUndefined();
});

it('leaves the project alone for missing targets and cannot write a director decision through the agent command', () => {
  editorProjectStore.open('D:/notes', buildProject());
  const before = editorProjectStore.getSnapshot();
  expect(write({ ...add, timeMs: 3000 })).toMatchObject({ ok: false });
  expect(write({ ...add, layerId: crypto.randomUUID() })).toMatchObject({ ok: false });
  expect(() => write({ ...add, source: 'director' })).toThrow();
  expect(editorProjectStore.getSnapshot()).toBe(before);
});
