import { afterEach, expect, it } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { editArsenalNote } from '../../src/domain/services/ArsenalNotes';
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

it('captures repair attempt before/after input versions, retains failed attempts and never lets an Agent declare director approval', () => {
  editorProjectStore.open('D:/repair-notes', buildProject());
  const result = write(add);
  if (!result.ok) throw Error(result.message);
  const id = result.data.noteId;
  if (typeof id !== 'string') throw Error('Missing note ID.');
  const recorded = editorProjectStore.getSnapshot()!.project.arsenalNotes![0]!;
  expect(write({ kind: 'record-repair', id, solution: '重算落脚', outcome: 'unverified' })).toMatchObject({ ok: false });
  editorProjectStore.editProject(project => ({ ...project, characters: project.characters.map(character => ({ ...character, name: '新步态' })) }));
  const beforeAttempt = editorProjectStore.getSnapshot();
  expect(write({ kind: 'record-repair', id, solution: '重算落脚', outcome: 'director-confirmed' })).toMatchObject({ ok: false });
  expect(editorProjectStore.getSnapshot()).toBe(beforeAttempt);
  expect(write({ kind: 'record-repair', id, solution: '重算落脚', outcome: 'not-improved' })).toMatchObject({ ok: true });
  const saved = editorProjectStore.getSnapshot()!.project.arsenalNotes![0]!;
  expect(saved.repairHistory).toMatchObject([{ before: recorded.version, source: 'agent', problem: recorded.text, solution: '重算落脚', outcome: 'not-improved' }]);
  expect(saved.repairHistory![0]!.after.cast).not.toBe(recorded.version.cast);
  const same = editorProjectStore.getSnapshot();
  expect(write({ kind: 'record-repair', id, solution: '重算落脚', outcome: 'not-improved' })).toMatchObject({ ok: true });
  expect(editorProjectStore.getSnapshot()).toBe(same);
  expect(read()).toMatchObject({ ok: true, data: { items: [{ repairHistory: [{ outcome: 'not-improved', currentInputs: true }] }] } });
  expect(() => editArsenalNote(editorProjectStore.getSnapshot()!.project, IDS.shot, { kind: 'record-repair', id, solution: '另一修法', outcome: 'director-confirmed' }, 'director')).toThrow(/上一条/);
  editorProjectStore.editProject(project => ({ ...project, characters: project.characters.map(character => ({ ...character, name: '第二次实改' })) }));
  expect(write({ kind: 'record-repair', id, solution: '新的支撑调整', outcome: 'unverified' })).toMatchObject({ ok: true });
  const updated = editorProjectStore.getSnapshot()!.project.arsenalNotes![0]!;
  expect(updated.repairHistory![1]!.before).toEqual(saved.repairHistory![0]!.after);
  expect(updated.repairHistory![1]!.after.cast).not.toBe(updated.repairHistory![1]!.before.cast);
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(editorProjectStore.getSnapshot()!.project)));
  editorProjectStore.open('D:/repair-reopened', reopened);
  expect(write({ kind: 'recheck', id })).toMatchObject({ ok: true });
  expect(editorProjectStore.getSnapshot()!.project.arsenalNotes![0]!.repairHistory).toEqual(updated.repairHistory);
  editorProjectStore.editProject(project => ({ ...project, characters: project.characters.map(character => ({ ...character, name: '之后的改动' })) }));
  expect(read()).toMatchObject({ ok: true, data: { items: [{ repairHistory: [{ outcome: 'not-improved', currentInputs: false }, { outcome: 'unverified', currentInputs: false }] }] } });
});
