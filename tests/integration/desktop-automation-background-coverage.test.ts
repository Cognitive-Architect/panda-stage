import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { buildProject, IDS } from '../unit/domain/testProject';

it('returns the formal risk frame through camera.edit without changing snapshot, revision or Undo history', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-camera-coverage-'));
  try {
    const project = buildProject();
    const shot = project.shots[0]!;
    shot.camera = { mode: 'manual', keys: [
      { timeMs: 0, centerX: 960, centerY: 540, zoom: 1, rotationDeg: 0, interpolationToNext: 'linear' },
      { timeMs: 2958, centerX: 960, centerY: 540, zoom: 1, rotationDeg: 180, interpolationToNext: 'linear' },
    ] };
    editor.open(path.join(dir, 'coverage.pandastage'), project);
    shotStore.select(IDS.shot);
    const snapshot = editor.getSnapshot()!;
    const history = editor.history.getSnapshot();
    const sessionId = randomUUID();
    const result = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId,
      command: { name: 'camera.edit', shotId: shot.id, expectedRevision: snapshot.revision,
        session: { sessionId, projectId: project.id, instanceId: editor.getProjectInstanceId() },
        edit: { kind: 'coverage.inspect' } },
    }), () => false);
    expect(result).toMatchObject({ ok: true, data: { status: 'geometric-gap', inspectedFrames: 72,
      firstGap: { frameIndex: 1, timeMs: 41, authoringTimeMs: 42 }, pixelCoverage: 'not-inspected' } });
    expect(editor.getSnapshot()).toBe(snapshot);
    expect(editor.history.getSnapshot()).toEqual(history);
  } finally {
    editor.clear();
    await rm(dir, { recursive: true, force: true });
  }
});
