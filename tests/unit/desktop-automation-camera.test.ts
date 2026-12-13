import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { DialogueService, ProjectSchema, ShotService } from '../../src/domain';
import { captureScriptDialogueAnchors } from '../../src/domain/services/DialogueAnchorService';
import { setShotCameraMode } from '../../src/domain/shot-camera';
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

function presetFixture(project = buildProject()) {
  store.open('C:/tmp/camera-preset.pandastage', project);
  const sessionId = randomUUID();
  const session = { sessionId, projectId: project.id, instanceId: store.getProjectInstanceId() };
  return (edit: Record<string, unknown>, expectedRevision = store.getSnapshot()!.revision) => executeDesktopAutomation(
    DesktopAutomationRendererRequestSchema.parse({ requestId: randomUUID(), sessionId, appVersion: '0.1.0',
      deadlineMs: Date.now() + 4000, command: { name: 'camera.edit', session, shotId: IDS.shot, edit, expectedRevision } }), () => false);
}

it('plans native Camera movement without writes and only replaces ordinary keys with explicit consent', () => {
  const run = presetFixture();
  try {
    expect(run({ kind: 'mode', mode: 'manual' })).toMatchObject({ ok: true });
    expect(run({ kind: 'key.set', timeMs: 0, changes: { centerX: 350, centerY: 300, zoom: 1 } })).toMatchObject({ ok: true });
    expect(run({ kind: 'key.set', timeMs: 500, changes: { centerX: 400, centerY: 300, zoom: 1 } })).toMatchObject({ ok: true });
    const motion = { preset: 'push-in', startTimeMs: 500, durationMs: 750, amplitude: 1.5, returnToStart: true };
    const before = store.getSnapshot()!;
    const history = store.history.getSnapshot();
    expect(run({ kind: 'preset.plan', motion })).toMatchObject({ ok: true, data: {
      changed: false, startTimeMs: 500, endTimeMs: 1250, returnTimeMs: 2000, conflictingKeyTimes: [500], anchoredKeyTimes: [],
    } });
    expect(run({ kind: 'preset.apply', motion })).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
    expect(run({ kind: 'preset.apply', motion, overwriteExisting: true }, before.revision - 1))
      .toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(store.getSnapshot()).toBe(before);
    expect(store.history.getSnapshot()).toEqual(history);
    expect(run({ kind: 'preset.apply', motion, overwriteExisting: true })).toMatchObject({ ok: true, data: {
      changed: true, keys: [{ timeMs: 500, zoom: 1 }, { timeMs: 1250, zoom: 1.5 }, { timeMs: 2000, zoom: 1 }],
    } });
    expect(store.getSnapshot()?.project.shots[0]?.camera?.keys.map(({ timeMs }) => timeMs)).toEqual([0, 500, 1250, 2000]);
    expect(store.history.getSnapshot().undoCount).toBe(history.undoCount + 1);
    expect(store.undo()).toBe(true);
    expect(store.getSnapshot()?.project.shots[0]?.camera).toEqual(before.project.shots[0]?.camera);
  } finally {
    store.clear();
  }
});

it('creates and reuses a formal hybrid override, refusing overlapping creation even with overwrite consent', () => {
  const run = presetFixture();
  try {
    expect(run({ kind: 'mode', mode: 'hybrid' })).toMatchObject({ ok: true });
    const motion = { preset: 'pan-horizontal', startTimeMs: 500, durationMs: 750, amplitude: 80, hybridAction: 'create-override' };
    const plan = run({ kind: 'preset.plan', motion });
    expect(plan).toMatchObject({ ok: true, data: { changed: false, createOverrideRange: { startMs: 500, endMs: 1250 } } });
    const apply = run({ kind: 'preset.apply', motion });
    expect(apply).toMatchObject({ ok: true, data: { changed: true, overrideId: expect.any(String) } });
    if (!apply.ok) throw new Error(apply.message);
    const before = store.getSnapshot();
    expect(before?.project.shots[0]?.camera?.overrides).toEqual([expect.objectContaining({ id: apply.data.overrideId, startMs: 500, endMs: 1250 })]);
    expect(run({ kind: 'preset.apply', motion, overwriteExisting: true })).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
    expect(store.getSnapshot()).toBe(before);
    expect(run({ kind: 'preset.plan', motion: { ...motion, hybridAction: 'use-selected-override', selectedOverrideId: apply.data.overrideId } }))
      .toMatchObject({ ok: true, data: { changed: false, reusedOverrideId: apply.data.overrideId, conflictingKeyTimes: [500, 1250] } });
  } finally {
    store.clear();
  }
});

it('preserves Camera keys still owned by a formal Dialogue Anchor even with overwrite consent', () => {
  const dialogue = new DialogueService();
  let project = dialogue.create(buildProject(), { shotId: IDS.shot, speakerType: 'narrator', pointTimeMs: 500, text: '保持原运镜' });
  const dialogueId = project.shots[0]!.dialogues[0]!.id;
  project = dialogue.setTiming(project, { shotId: IDS.shot, dialogueId, startMs: 500, endMs: 1250 });
  project = setShotCameraMode(project, IDS.shot, 'manual');
  const motion = { preset: 'pan-horizontal' as const, startTimeMs: 500, durationMs: 750 };
  project = new ShotService().applyCameraMotionPreset(project, IDS.shot, motion);
  project = ProjectSchema.parse(captureScriptDialogueAnchors(project, [{
    anchor: 'start', cameraKeyTimes: [500, 1250], shotId: IDS.shot, dialogueId, status: 'ready',
    eventIds: [], layerId: null, motionKeys: [],
  }], randomUUID));
  const run = presetFixture(project);
  try {
    const before = store.getSnapshot();
    expect(run({ kind: 'preset.plan', motion })).toMatchObject({ ok: true, data: { anchoredKeyTimes: [500, 1250] } });
    expect(run({ kind: 'preset.apply', motion, overwriteExisting: true }))
      .toMatchObject({ ok: false, code: 'COMMAND_FAILED', message: expect.stringContaining('Dialogue Anchor') });
    expect(store.getSnapshot()).toBe(before);
    expect(store.history.getSnapshot().undoCount).toBe(0);
    expect(before?.project.shots[0]?.dialogueAnchors).toHaveLength(1);
  } finally {
    store.clear();
  }
});
