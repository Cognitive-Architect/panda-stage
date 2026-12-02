import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import exampleProject from '../../demo-project/project-v1.example.json';
import { migrateProject, ShotService } from '../../src/domain';
import { ShotList } from '../../src/renderer/features/shots/ShotList';
import {
  computeShotReorderDestinationIndex,
  isShotDragDisallowedTarget,
  resolveShotDropEdge,
  resolveShotListDropTarget,
  resolveShotReorderPlan,
  SHOT_DRAG_TYPE,
  validateShotReorderCommit,
  type ShotDragSession,
} from '../../src/renderer/features/shots/shotReorder';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { ShotStore } from '../../src/renderer/stores/shotStore';

function fourShotStore() {
  const service = new ShotService();
  let project = migrateProject(exampleProject);
  project = service.create(project, { name: '镜头 2', durationMs: 2_000 });
  project = service.create(project, { name: '镜头 3', durationMs: 3_000 });
  project = service.create(project, { name: '镜头 4', durationMs: 4_000 });
  const editor = new EditorProjectStore();
  editor.open('D:/issue1560/project.pandastage', project);
  const shots = new ShotStore(editor, service);
  const ids = editor.getSnapshot()!.project.shots.map((shot) => shot.id);
  return { editor, shots, service, ids };
}

describe('#1560 Shot insertion-style reorder math & ShotService.move integration', () => {
  it('computes exact post-removal destination indices for down, up, endpoints, adjacent, and self', () => {
    // Same row -> always net-zero.
    expect(computeShotReorderDestinationIndex(1, 1, 'before')).toBe(1);
    expect(computeShotReorderDestinationIndex(1, 1, 'after')).toBe(1);

    // Moving down (source < target): before = target - 1, after = target.
    expect(computeShotReorderDestinationIndex(0, 1, 'before')).toBe(0); // adjacent net-zero
    expect(computeShotReorderDestinationIndex(0, 1, 'after')).toBe(1); // adjacent swap
    expect(computeShotReorderDestinationIndex(0, 2, 'before')).toBe(1);
    expect(computeShotReorderDestinationIndex(0, 2, 'after')).toBe(2);
    expect(computeShotReorderDestinationIndex(0, 3, 'before')).toBe(2);
    expect(computeShotReorderDestinationIndex(0, 3, 'after')).toBe(3); // first to last

    // Moving up (source > target): before = target, after = target + 1.
    expect(computeShotReorderDestinationIndex(1, 0, 'after')).toBe(1); // adjacent net-zero
    expect(computeShotReorderDestinationIndex(1, 0, 'before')).toBe(0); // adjacent swap
    expect(computeShotReorderDestinationIndex(3, 1, 'before')).toBe(1);
    expect(computeShotReorderDestinationIndex(3, 1, 'after')).toBe(2);
    expect(computeShotReorderDestinationIndex(3, 0, 'before')).toBe(0); // last to first
    expect(computeShotReorderDestinationIndex(3, 0, 'after')).toBe(1);
  });

  it('resolves drop edge using the row vertical midpoint and covers inter-row gaps & list edges without dead zones', () => {
    const rect = { top: 100, height: 44 }; // midpoint = 122
    expect(resolveShotDropEdge(100, rect)).toBe('before');
    expect(resolveShotDropEdge(121.9, rect)).toBe('before');
    expect(resolveShotDropEdge(122, rect)).toBe('after');
    expect(resolveShotDropEdge(143, rect)).toBe('after');

    const rows = [
      { id: 'A', top: 100, bottom: 144 },
      { id: 'B', top: 146, bottom: 190 }, // 2px gap: 144..146
      { id: 'C', top: 192, bottom: 236 }, // 2px gap: 190..192
    ];
    // Top edge insertion line band (100 - 6 .. 100)
    expect(resolveShotListDropTarget(98, rows)).toEqual({ targetId: 'A', edge: 'before' });
    expect(resolveShotListDropTarget(90, rows)).toBeNull();
    // Row interior
    expect(resolveShotListDropTarget(110, rows)).toEqual({ targetId: 'A', edge: 'before' });
    expect(resolveShotListDropTarget(135, rows)).toEqual({ targetId: 'A', edge: 'after' });
    // Exact 2px gap between A and B (144..146)
    expect(resolveShotListDropTarget(144.5, rows)).toEqual({ targetId: 'A', edge: 'after' });
    expect(resolveShotListDropTarget(145, rows)).toEqual({ targetId: 'B', edge: 'before' });
    expect(resolveShotListDropTarget(145.5, rows)).toEqual({ targetId: 'B', edge: 'before' });
    // Exact 2px gap between B and C (190..192)
    expect(resolveShotListDropTarget(191, rows)).toEqual({ targetId: 'C', edge: 'before' });
    // Bottom edge insertion line band (236 .. 236 + 6)
    expect(resolveShotListDropTarget(238, rows)).toEqual({ targetId: 'C', edge: 'after' });
    expect(resolveShotListDropTarget(250, rows)).toBeNull();
    // Empty list or non-finite Y
    expect(resolveShotListDropTarget(120, [])).toBeNull();
    expect(resolveShotListDropTarget(Number.NaN, rows)).toBeNull();
  });

  it('produces exact Shot ID sequences when applied through ShotService.move', () => {
    const { editor, service, ids } = fourShotStore();
    const [A, B, C, D] = ids as [string, string, string, string];
    const base = editor.getSnapshot()!.project;

    const apply = (
      sourceId: string,
      targetId: string,
      edge: 'before' | 'after',
    ) => {
      const plan = resolveShotReorderPlan(base.shots, sourceId, targetId, edge);
      expect(plan).not.toBeNull();
      const next = service.move(base, plan!.sourceId, plan!.destinationIndex);
      return {
        plan: plan!,
        order: next.shots.map((shot) => shot.id),
        sameRef: next === base,
      };
    };

    // Moving down
    expect(apply(A, C, 'before')).toMatchObject({
      plan: { destinationIndex: 1, isNoOp: false },
      order: [B, A, C, D],
    });
    expect(apply(A, C, 'after')).toMatchObject({
      plan: { destinationIndex: 2, isNoOp: false },
      order: [B, C, A, D],
    });
    expect(apply(A, D, 'after')).toMatchObject({
      plan: { destinationIndex: 3, isNoOp: false },
      order: [B, C, D, A],
    });

    // Moving up
    expect(apply(D, B, 'before')).toMatchObject({
      plan: { destinationIndex: 1, isNoOp: false },
      order: [A, D, B, C],
    });
    expect(apply(D, B, 'after')).toMatchObject({
      plan: { destinationIndex: 2, isNoOp: false },
      order: [A, B, D, C],
    });
    expect(apply(D, A, 'before')).toMatchObject({
      plan: { destinationIndex: 0, isNoOp: false },
      order: [D, A, B, C],
    });

    // Adjacent & self net-zero
    expect(apply(A, A, 'before')).toMatchObject({
      plan: { isNoOp: true },
      order: [A, B, C, D],
      sameRef: true,
    });
    expect(apply(A, B, 'before')).toMatchObject({
      plan: { isNoOp: true },
      order: [A, B, C, D],
      sameRef: true,
    });
    expect(apply(B, A, 'after')).toMatchObject({
      plan: { isNoOp: true },
      order: [A, B, C, D],
      sameRef: true,
    });

    // Missing source or target ID returns null.
    expect(resolveShotReorderPlan(base.shots, 'missing', B, 'before')).toBeNull();
    expect(resolveShotReorderPlan(base.shots, A, 'missing', 'after')).toBeNull();
  });
});

describe('#1560 Shot drag session lifecycle & commit guard', () => {
  it('commits a valid drag even after an unrelated revision, but rejects order changes, project reopens, and external drops', () => {
    const { editor, shots, ids } = fourShotStore();
    const [A, B, C, D] = ids as [string, string, string, string];
    const initialInstanceId = editor.getProjectInstanceId()!;
    const session: ShotDragSession = {
      sourceId: D,
      projectInstanceId: initialInstanceId,
      initialShotOrder: [A, B, C, D],
    };

    // Unrelated business revision (renaming B) does NOT invalidate the order context.
    shots.rename(B, '镜头 2 改名');
    const planAfterRename = validateShotReorderCommit(
      editor,
      session,
      A,
      'before',
      D,
    );
    expect(planAfterRename).toMatchObject({
      sourceId: D,
      targetId: A,
      edge: 'before',
      destinationIndex: 0,
      isNoOp: false,
    });

    // External drag / mismatched payload / null session are rejected.
    expect(validateShotReorderCommit(editor, null, A, 'before', D)).toBeNull();
    expect(validateShotReorderCommit(editor, session, A, 'before', '')).toBeNull();
    expect(validateShotReorderCommit(editor, session, A, 'before', C)).toBeNull();

    // Adjacent net-zero drop returns null (never triggers a formal write).
    expect(validateShotReorderCommit(editor, session, C, 'after', D)).toBeNull();

    // Order mutation during drag (e.g. another shot moved or removed) invalidates the session.
    shots.move(B, 2);
    expect(validateShotReorderCommit(editor, session, A, 'before', D)).toBeNull();

    // Restore order, then reopen the exact same project path (new projectInstanceId).
    shots.move(B, 1);
    const sameProject = editor.getSnapshot()!.project;
    editor.open('D:/issue1560/project.pandastage', sameProject);
    expect(editor.getProjectInstanceId()).not.toBe(initialInstanceId);
    expect(validateShotReorderCommit(editor, session, A, 'before', D)).toBeNull();
  });

  it('keeps net-zero moves completely inert and commits valid moves once with Undo/Redo & current Shot preserved', () => {
    const { editor, shots, ids } = fourShotStore();
    const [A, B, C, D] = ids as [string, string, string, string];
    shots.select(B);
    const before = editor.getSnapshot()!;
    const historyBefore = editor.history.getSnapshot();

    // Net-zero move does not bump revision, dirty, or History.
    shots.move(D, 3);
    expect(editor.getSnapshot()!.revision).toBe(before.revision);
    expect(editor.getSnapshot()!.dirty).toBe(false);
    expect(editor.history.getSnapshot().undoCount).toBe(historyBefore.undoCount);

    // Valid move of non-current D before A commits once and preserves selected B.
    const plan = resolveShotReorderPlan(
      editor.getSnapshot()!.project.shots,
      D,
      A,
      'before',
    )!;
    shots.move(plan.sourceId, plan.destinationIndex);
    expect(editor.getSnapshot()!.project.shots.map((s) => s.id)).toEqual([
      D,
      A,
      B,
      C,
    ]);
    expect(shots.getCurrentShotId()).toBe(B);
    expect(editor.getSnapshot()!.revision).toBe(before.revision + 1);
    expect(editor.getSnapshot()!.dirty).toBe(true);
    expect(editor.history.getSnapshot().undoCount).toBe(
      historyBefore.undoCount + 1,
    );

    // Single Undo restores exact order, single Redo reapplies it.
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots.map((s) => s.id)).toEqual([
      A,
      B,
      C,
      D,
    ]);
    expect(shots.getCurrentShotId()).toBe(B);

    expect(editor.redo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots.map((s) => s.id)).toEqual([
      D,
      A,
      B,
      C,
    ]);
    expect(shots.getCurrentShotId()).toBe(B);
  });

  it('blocks drag initiation from interactive editing controls & exposes drop-edge attribute without extra DOM nodes', () => {
    const match = (selector: string) =>
      ({
        closest: (query: string) => (query.includes(selector) ? {} : null),
      }) as unknown as EventTarget;
    expect(isShotDragDisallowedTarget(match('input'))).toBe(true);
    expect(isShotDragDisallowedTarget(match('[data-shot-inline-editor="true"]'))).toBe(true);
    expect(isShotDragDisallowedTarget(match('.shot-inline-editor-strip'))).toBe(true);
    expect(isShotDragDisallowedTarget(match('[data-testid="shot-inline-duration-trigger"]'))).toBe(true);
    expect(isShotDragDisallowedTarget(match('[data-testid="shot-quick-more"]'))).toBe(true);
    expect(isShotDragDisallowedTarget(null)).toBe(false);
    expect(SHOT_DRAG_TYPE).toBe('application/x-panda-stage-shot');

    const { editor, ids } = fourShotStore();
    const [A, B, C, D] = ids as [string, string, string, string];
    const html = renderToStaticMarkup(
      createElement(ShotList, {
        dragPreview: { sourceId: D, targetId: B, edge: 'before' },
        onCreate: () => true,
        onDragEndShot: () => undefined,
        onDragOverShot: () => true,
        onDragStartShot: () => true,
        onDropShotEdge: () => undefined,
        onMove: () => undefined,
        onSelect: () => undefined,
        selectedShotId: A,
        shots: editor.getSnapshot()!.project.shots,
      }),
    );
    expect(html).toContain(`data-shot-drop-edge="before"`);
    expect(html).toContain(`data-shot-dragging="true"`);
    expect(html).toContain(`data-shot-id="${C}"`);
  });
});
