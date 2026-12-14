import { afterEach, expect, it } from 'vitest';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { buildProject } from './domain/testProject';

const sessionId = '13800000-0000-4000-8000-000000000001';
const requestId = '13800000-0000-4000-8000-000000000002';
const projectRoot = 'C:/private/settings.pandastage';

function envelope(command: unknown) {
  return { requestId, sessionId, appVersion: '0.1.0', deadlineMs: Date.now() + 5_000, command };
}

function run(command: unknown) {
  return executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse(envelope(command)), () => false);
}

const read = () => run({ name: 'query', target: { kind: 'settings' } });

afterEach(() => editorProjectStore.clear());

it('edits formal settings in one undoable change without changing the Stage or Project path', () => {
  expect(read()).toMatchObject({ ok: false, code: 'NO_PROJECT' });
  const project = buildProject();
  editorProjectStore.open(projectRoot, project);
  const initial = editorProjectStore.getSnapshot()!;
  const before = read();
  if (!before.ok) throw new Error(before.message);
  const currentSession = before.data.session;
  expect(before.data.settings).toMatchObject({
    projectId: project.id, title: project.name, stage: { width: 1920, height: 1080, fps: 24, editable: false },
    exportPreferences: null, defaultExportPreferences: { format: 'mp4' },
  });

  const exportPreferences = { format: 'webm', rangeMode: 'range', transparent: true };
  const command = { name: 'project.settings', session: currentSession, expectedRevision: initial.revision,
    settings: { title: '  排练室  ', exportPreferences } };
  expect(run(command)).toMatchObject({ ok: true,
    data: { changed: true, dirty: true, revision: initial.revision + 1, title: '排练室', exportPreferences } });
  const changed = editorProjectStore.getSnapshot()!;
  expect(changed.projectRoot).toBe(projectRoot);
  expect(changed.project).toMatchObject({ id: project.id, name: '排练室', width: 1920, height: 1080, fps: 24 });
  expect(changed.project.shots).toEqual(project.shots);
  expect(read()).toMatchObject({ ok: true, data: { settings: { title: '排练室', exportPreferences } } });

  expect(run(command)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
  expect(run({ ...command, expectedRevision: changed.revision })).toMatchObject({ ok: true,
    data: { changed: false, dirty: true, revision: changed.revision } });
  expect(editorProjectStore.getSnapshot()).toBe(changed);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  expect(editorProjectStore.undo()).toBe(true);
  expect(read()).toMatchObject({ ok: true, data: { dirty: false, settings: { title: project.name, exportPreferences: null } } });
  expect(editorProjectStore.redo()).toBe(true);
  expect(read()).toMatchObject({ ok: true, data: { settings: { title: '排练室', exportPreferences } } });

  const reset = { ...command, expectedRevision: editorProjectStore.getSnapshot()!.revision, settings: { exportPreferences: null } };
  expect(run(reset)).toMatchObject({ ok: true, data: { changed: true, title: '排练室', exportPreferences: null } });
  expect(editorProjectStore.getSnapshot()!.project).not.toHaveProperty('exportPreferences');

  for (const settings of [{}, { width: 1280 }, { title: ' ' }, { exportPreferences: { ...exportPreferences, format: 'avi' } }]) {
    expect(DesktopAutomationRendererRequestSchema.safeParse(envelope({ ...command, settings })).success).toBe(false);
  }
  editorProjectStore.open(projectRoot, project);
  expect(run(command)).toMatchObject({ ok: false, code: 'STALE_SESSION' });
});
