import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { CharacterEndEffectorLockService } from '../../src/domain/services/CharacterEndEffectorLockService';
import { planSeatSupport } from '../../src/domain/services/SeatSupportService';
import { LayerService } from '../../src/domain/services/LayerService';
import { evaluateShotAtTime } from '../../src/domain/evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix, resolveLayerParentBindingAtTime } from '../../src/domain/layer-parent-space';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { FLOOR, FOOT, FOOT_REST, SEAT, seatSupportFixture } from '../helpers/seatSupportFixture';

it('plays a read-only seat candidate, applies one Undo entry, saves/reopens and edits a native stage boundary', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-seat-support-'));
  const root = path.join(dir, '抽椅.pandastage');
  try {
    const projects = new ProjectService();
    const created = await projects.create(root, { name: '抽椅' });
    const fixture = seatSupportFixture();
    await projects.save(root, { ...fixture.project, id: created.project.id });
    editor.open(root, (await projects.openReadOnly(root)).project);
    const before = editor.getSnapshot()!;
    const { shotId, ...base } = fixture.input;
    const input = { ...base, limbs: [{ boneId: FOOT, layerId: FLOOR, markId: FOOT_REST, phase: 'seated' as const }] };
    const preview = vi.fn(() => true), sessionId = randomUUID();
    const run = (name: 'character.seat-support.plan' | 'character.seat-support.apply') =>
      executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
        appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId,
        command: { name, session: { sessionId, projectId: before.project.id, instanceId: editor.getProjectInstanceId() },
          expectedRevision: before.revision, shotId, input, ...(name.endsWith('.plan') ? { previewInEditor: true } : {}) },
      }), preview);
    expect(run('character.seat-support.plan')).toMatchObject({ ok: true, data: { status: 'planned', previewed: true, limbCount: 1 } });
    expect(preview).toHaveBeenCalledWith(expect.objectContaining({ id: before.project.id }), shotId);
    expect(editor.getSnapshot()).toBe(before);
    expect(run('character.seat-support.apply')).toMatchObject({ ok: true, data: { status: 'applied', changed: true } });
    expect(run('character.seat-support.apply')).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots).toEqual(before.project.shots);
    expect(editor.redo()).toBe(true);
    const after = editor.getSnapshot()!.project;
    await projects.save(root, after);
    editor.clear();
    const reopened = (await projects.openReadOnly(root)).project;
    expect(reopened.shots).toEqual(after.shots);
    const shot = reopened.shots.find(row => row.id === shotId)!;
    const performer = shot.layers.find(row => row.id === input.layerId)!;
    expect(resolveLayerParentBindingAtTime(performer, frameTimeMs(12)).parentLayerId).toBe(SEAT);
    const conflictingApproach = fixture.input.recoveryFrame - 1;
    const stableHistory = editor.history.getSnapshot();
    expect(() => planSeatSupport(reopened, { ...input, shotId, approachFrame: conflictingApproach,
      sitFrame: conflictingApproach + 2, releaseFrame: conflictingApproach + 5,
      recoveryFrame: conflictingApproach + 9 })).toThrow('与另一段已采用的入座重叠');
    const kept = (await projects.openReadOnly(root)).project.shots.find(row => row.id === shotId)!
      .layers.find(row => row.id === input.layerId)!;
    expect(kept.parentKeys).toEqual(performer.parentKeys);
    expect(kept.endEffectorLocks).toHaveLength(1);
    expect(editor.history.getSnapshot()).toEqual(stableHistory);
    const stage = (frame: number) => evaluatedLayerWorldMatrix(evaluateShotAtTime(shot, frameTimeMs(frame), reopened)
      .layers.find(row => row.id === input.layerId)!);
    expect(stage(5)).toMatchObject({ tx: 401, ty: 500 });
    expect(stage(12)).toMatchObject({ tx: 415, ty: 500 });
    expect(stage(13)).toEqual(stage(12));
    const revised = new LayerService().setParentKey(reopened, shotId, input.layerId, frameTimeMs(12), null);
    const revisedPerformer = revised.shots.find(row => row.id === shotId)!.layers.find(row => row.id === input.layerId)!;
    expect(resolveLayerParentBindingAtTime(revisedPerformer, frameTimeMs(12)).parentLayerId).toBeUndefined();
    expect(revisedPerformer.endEffectorLocks).toEqual(performer.endEffectorLocks);
    expect(() => planSeatSupport(revised, { ...input, shotId, releaseFrame: 14 })).toThrow('已手修');

    const chair = shot.layers.find(layer => layer.id === SEAT)!;
    const alternateId = randomUUID();
    const alternate = { ...chair, id: alternateId, name: '换椅', x: chair.x + 4,
      zIndex: Math.max(...shot.layers.map(layer => layer.zIndex)) + 1, shotMotion: undefined };
    const changed = { ...reopened, shots: reopened.shots.map(row => row.id === shotId
      ? { ...row, layers: [...row.layers, alternate] } : row) };
    await projects.save(root, changed);
    editor.open(root, (await projects.openReadOnly(root)).project);
    const active = editor.getSnapshot()!;
    const resitInput = { ...input, seatLayerId: alternateId, releaseFrame: 14, limbs: undefined };
    const second = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId,
      command: { name: 'character.seat-support.apply', session: { sessionId, projectId: active.project.id,
        instanceId: editor.getProjectInstanceId() }, expectedRevision: active.revision, shotId, input: resitInput },
    }), preview);
    expect(second).toMatchObject({ ok: true, data: { status: 'applied', changed: true } });
    const reedited = editor.getSnapshot()!.project.shots.find(row => row.id === shotId)!.layers.find(row => row.id === input.layerId)!;
    expect(resolveLayerParentBindingAtTime(reedited, frameTimeMs(13)).parentLayerId).toBe(alternateId);
    expect(resolveLayerParentBindingAtTime(reedited, frameTimeMs(14)).parentLayerId).toBeUndefined();
    expect(reedited.endEffectorLocks).toBeUndefined();
    expect(reedited.shotMotion).toEqual(performer.shotMotion);
  } finally {
    editor.clear();
    await rm(dir, { recursive: true, force: true });
  }
});


it('rejects taking a far seat that breaks a satisfied authored foot lock, without locking intentional free frames', () => {
  const { project, input, foot } = seatSupportFixture();
  const layerId = input.layerId;
  const moveChair = (x: number) => ({ ...project, shots: project.shots.map(shot => ({ ...shot,
    layers: shot.layers.map(layer => layer.id === SEAT ? { ...layer, x } : layer),
  })) });
  const lock = (base: typeof project, start: number, end: number) =>
    new CharacterEndEffectorLockService().addLock(base, input, { boneId: FOOT, space: 'stage', target: foot,
      activeRange: { startMs: frameTimeMs(start), endMs: frameTimeMs(end) } });
  const pose = (base: typeof project, frame: number) => evaluateShotAtTime(base.shots[0]!, frameTimeMs(frame), base)
    .layers.find(row => row.id === layerId)!;
  const near = lock(moveChair(401), input.sitFrame, input.releaseFrame);
  const nearResult = planSeatSupport(near, input).project;
  expect(pose(nearResult, input.sitFrame).endEffectorResiduals).toBeUndefined();
  const far = lock(moveChair(1000), input.sitFrame, input.releaseFrame);
  expect(pose(far, input.sitFrame).endEffectorResiduals).toBeUndefined();
  const before = JSON.stringify(far);
  expect(() => planSeatSupport(far, input)).toThrow('入座会破坏原有的手脚锁定');
  expect(JSON.stringify(far)).toBe(before);

  // The exact same stage move is lawful while the original authored lock is
  // inactive, without snapping the actor's foot to an invented floor point.
  const released = lock(moveChair(1000), 0, input.approachFrame);
  const releasedResult = planSeatSupport(released, input).project;
  const authored = (base: typeof project) => base.shots[0]!.layers.find(row => row.id === layerId)!.endEffectorLocks;
  expect(authored(releasedResult)).toEqual(authored(released));
  expect(pose(releasedResult, input.sitFrame).parentSpace?.tx).toBeGreaterThan(500);
});
