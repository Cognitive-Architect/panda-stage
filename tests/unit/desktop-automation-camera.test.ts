import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as store } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildProject, IDS } from './domain/testProject';

it('edits a different Shot through formal Camera frame resolution and keeps Undo and the current Shot', () => {
  const project = buildProject();
  const shotId = randomUUID();
  const next = { ...project.shots[0]!, id: shotId, layers: [], backgroundLayerId: null };
  store.open('C:/tmp/camera.pandastage', { ...project, shots: [...project.shots, next] });
  shotStore.select(IDS.shot);
  const sessionId = randomUUID();
  const session = { sessionId, projectId: project.id, instanceId: store.getProjectInstanceId() };
  const run = (edit: Record<string, unknown>, expectedRevision = store.getSnapshot()!.revision) => executeDesktopAutomation(
    DesktopAutomationRendererRequestSchema.parse({ requestId: randomUUID(), sessionId, appVersion: '0.1.0',
      deadlineMs: Date.now() + 4000, command: { name: 'camera.edit', session, shotId, edit, expectedRevision } }), () => false);
  try {
    expect(run({ kind: 'mode', mode: 'hybrid' })).toMatchObject({ ok: true, data: { mode: 'hybrid', changed: true } });
    expect(run({ kind: 'key.set', timeMs: 100, changes: { centerX: 300, centerY: 250, zoom: 1.5 } }))
      .toMatchObject({ ok: true, data: { mode: 'hybrid', timeMs: 83, changed: true } });
    expect(run({ kind: 'mode', mode: 'manual' })).toMatchObject({ ok: true, data: { mode: 'manual' } });
    expect(run({ kind: 'key.move', fromTimeMs: 83, toTimeMs: 209 }))
      .toMatchObject({ ok: true, data: { timeMs: 208, evaluatedPose: { centerX: 300, centerY: 250, zoom: 1.5 } } });
    const before = store.getSnapshot();
    expect(run({ kind: 'key.remove', timeMs: 208 }, 0)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(store.getSnapshot()).toBe(before);
    expect(run({ kind: 'key.remove', timeMs: 208 })).toMatchObject({ ok: true, data: { changed: true } });
    expect(store.undo()).toBe(true);
    expect(store.getSnapshot()?.project.shots[1]?.camera?.keys[0]?.timeMs).toBe(208);
    expect(shotStore.getCurrentShotId()).toBe(IDS.shot);
  } finally {
    store.clear();
  }
});
