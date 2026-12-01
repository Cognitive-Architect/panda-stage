import { describe, expect, it } from 'vitest';
import exampleProject from '../../demo-project/project-v1.example.json';
import {
  evaluateShotAtTime,
  migrateProject,
  type Project,
} from '../../src/domain';
import {
  createPinWarpEditSession,
  type PinWarpEditSessionDescriptor,
} from '../../src/renderer/features/canvas/pinWarpEditorFrame';
import {
  commitPinWarpEditorSession,
  currentPinWarpEditOwnership,
} from '../../src/renderer/features/canvas/pinWarpEditSession';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { layerStore } from '../../src/renderer/stores/layerStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';

/**
 * #1479 G2 acceptance on the single real editor stack (no second store): the
 * pointer-up commit must validate the drag-session descriptor against the live
 * shot/Layer/frame and write at the session's own frame. A seek, a Layer switch
 * or a cancelled gesture writes nothing, no pose and no Undo; a normal drag is
 * exactly one write + one Undo; a net-zero drag writes nothing; the explicit
 * “记录当前姿态” action still inserts a pose.
 */
const FRAME_A = 500;
const FRAME_B = 1_000;

interface Fixture {
  readonly layerId: string;
  readonly durationMs: number;
}

function openFixture(): Fixture {
  const project = migrateProject(exampleProject);
  editorProjectStore.open('D:\\g2-pin-session.pandastage', project);
  const shot = project.shots[0]!;
  timelineUiStore.seek(0, shot.durationMs);
  const layer = layerStore.createFromAsset({
    version: 2,
    assetId: project.assets[0]!.id,
    type: 'asset-image',
    position: { x: 960, y: 540 },
  });
  layerStore.bindPinWarp(layer.id, 0);
  selectionStore.select(layer.id);
  selectionStore.setPinWarpEditActive(true);
  timelineUiStore.seek(0, shot.durationMs);
  return { layerId: layer.id, durationMs: shot.durationMs };
}

function currentProject(): Project {
  const snapshot = editorProjectStore.getSnapshot();
  if (!snapshot) throw new Error('missing project snapshot');
  return snapshot.project;
}

function undoCount(): number {
  return editorProjectStore.history.getSnapshot().undoCount;
}

function poseTimes(project: Project, layerId: string): number[] {
  const layer = project.shots[0]!.layers.find(
    (candidate) => candidate.id === layerId,
  );
  return (layer?.pinWarp?.poses ?? []).map((pose) => pose.timeMs);
}

function sessionAt(
  fixture: Fixture,
  timeMs: number,
  sessionId = 1,
): PinWarpEditSessionDescriptor {
  const session = createPinWarpEditSession(sessionId, {
    ...currentPinWarpEditOwnership(),
    shotId: shotStore.getCurrentShotId(),
    layerId: fixture.layerId,
    timeMs,
    eligible: true,
  });
  if (!session) throw new Error('Expected an owned pin-warp session.');
  return session;
}

describe('pin-warp pointer-up session commit (#1479 G2)', () => {
  it('rejects late commits after leaving the tool or reopening the same project instance identity', () => {
    const fixture = openFixture();
    const session = sessionAt(fixture, 0);
    const before = editorProjectStore.getSnapshot();
    const history = undoCount();
    selectionStore.setPinWarpEditActive(false);
    const input = { session, pinIndex: 1, point: { x: 0, y: 120 } };
    expect(commitPinWarpEditorSession(input).status).toBe('stale');
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(undoCount()).toBe(history);
    editorProjectStore.open(before!.projectRoot, before!.project);
    selectionStore.select(fixture.layerId);
    selectionStore.setPinWarpEditActive(true);
    const reopened = editorProjectStore.getSnapshot();
    expect(commitPinWarpEditorSession(input).status).toBe('stale');
    expect(editorProjectStore.getSnapshot()).toBe(reopened);
    expect(undoCount()).toBe(0);
  });

  it('writes nothing on a frame reached by seeking, then commits the same drag on its own frame', () => {
    const fixture = openFixture();
    timelineUiStore.seek(FRAME_A, fixture.durationMs);
    expect(currentPinWarpEditOwnership()).toMatchObject({
      shotId: shotStore.getCurrentShotId(),
      layerId: fixture.layerId,
      timeMs: FRAME_A,
      eligible: true,
    });
    const session = sessionAt(fixture, FRAME_A);
    const projectBefore = currentProject();
    const undoBefore = undoCount();

    // Same visual pose, different frame: only the session descriptor notices.
    timelineUiStore.seek(FRAME_B, fixture.durationMs);
    expect(currentProject()).toBe(projectBefore);
    const stale = commitPinWarpEditorSession({
      session,
      pinIndex: 1,
      point: { x: 0, y: 120 },
    });
    expect(stale.status).toBe('stale');
    expect(currentProject()).toBe(projectBefore);
    expect(undoCount()).toBe(undoBefore);
    expect(poseTimes(currentProject(), fixture.layerId)).toEqual([0]);

    // Back on the owned frame the same descriptor commits exactly once.
    timelineUiStore.seek(FRAME_A, fixture.durationMs);
    const committed = commitPinWarpEditorSession({
      session,
      pinIndex: 1,
      point: { x: 0, y: 120 },
    });
    expect(committed.status).toBe('committed');
    expect(undoCount()).toBe(undoBefore + 1);
    expect(poseTimes(currentProject(), fixture.layerId)).toEqual([
      0,
      FRAME_A,
    ]);
    const pose = currentProject().shots[0]!.layers.find(
      (layer) => layer.id === fixture.layerId,
    )!.pinWarp!.poses[1]!;
    expect(pose.pins[1]).toEqual({ x: 0, y: 120 });

    // One drag = one Undo, restoring exactly the pre-drag pin state.
    expect(editorProjectStore.undo()).toBe(true);
    expect(poseTimes(currentProject(), fixture.layerId)).toEqual([0]);
  });

  it('writes nothing when the selected Layer changes mid-drag', () => {
    const fixture = openFixture();
    const other = layerStore.createFromAsset({
      version: 2,
      assetId: currentProject().assets[0]!.id,
      type: 'asset-image',
      position: { x: 480, y: 270 },
    });
    layerStore.bindPinWarp(other.id, 0);
    selectionStore.select(fixture.layerId);
    selectionStore.setPinWarpEditActive(true);
    const projectBefore = currentProject();
    const undoBefore = undoCount();
    timelineUiStore.seek(FRAME_A, fixture.durationMs);
    const session = sessionAt(fixture, FRAME_A);

    selectionStore.select(other.id);
    const outcome = commitPinWarpEditorSession({
      session,
      pinIndex: 1,
      point: { x: 0, y: 120 },
    });

    expect(outcome.status).toBe('stale');
    expect(currentProject()).toBe(projectBefore);
    expect(undoCount()).toBe(undoBefore);
    expect(poseTimes(currentProject(), fixture.layerId)).toEqual([0]);
    expect(poseTimes(currentProject(), other.id)).toEqual([0]);
  });

  it('treats a net-zero drag at the owned frame as no project write and no Undo', () => {
    const fixture = openFixture();
    timelineUiStore.seek(FRAME_A, fixture.durationMs);
    const session = sessionAt(fixture, FRAME_A);
    const project = currentProject();
    const evaluated = evaluateShotAtTime(project.shots[0]!, FRAME_A, project)
      .layers.find((layer) => layer.id === fixture.layerId)!;
    if (evaluated.pinWarp?.status !== 'valid') throw new Error('Expected valid warp.');
    const evaluatedPin = evaluated.pinWarp.pins[1]!;
    const projectBefore = currentProject();
    const undoBefore = undoCount();

    const outcome = commitPinWarpEditorSession({
      session,
      pinIndex: 1,
      point: evaluatedPin,
    });

    expect(outcome.status).toBe('committed');
    expect(currentProject()).toBe(projectBefore);
    expect(undoCount()).toBe(undoBefore);
    expect(poseTimes(currentProject(), fixture.layerId)).toEqual([0]);
  });

  it('keeps the explicit “记录当前姿态” action inserting one pose and one Undo', () => {
    const fixture = openFixture();
    timelineUiStore.seek(FRAME_A, fixture.durationMs);
    const undoBefore = undoCount();

    layerStore.addPinWarpPose(fixture.layerId, FRAME_A);

    expect(undoCount()).toBe(undoBefore + 1);
    expect(poseTimes(currentProject(), fixture.layerId)).toEqual([
      0,
      FRAME_A,
    ]);
  });
});
