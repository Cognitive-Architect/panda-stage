import { describe, expect, it } from 'vitest';
import { LayerService } from '../../src/domain';
import type { AffineMatrix2D } from '../../src/shared/affine-matrix';
import {
  clearFlaGraphicEditTargetDrafts,
  createFlaGraphicEditGestureSession,
  flaGraphicNodePathKey,
  recordFlaGraphicEditDraft,
  resolveFlaGraphicGestureCommit,
  resolveFlaGraphicGestureOwnership,
  type FlaGraphicEditDrafts,
  type FlaGraphicEditTarget,
} from '../../src/renderer/features/canvas/flaGraphicEditScope';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { LayerStore } from '../../src/renderer/stores/layerStore';
import {
  PROJECT_ROOT,
  buildThreeFrameNativeProject,
  definitionOf,
  frameTargetAt,
  identity,
} from '../helpers/nativeFrameTargetFixtures';

/**
 * Issue #1506 F2 (#1487) — real gesture ownership.
 *
 * A transform gesture pins its session (target, exposure cell, authored frame,
 * internal time, edit mode, node, snapshot) at `dragStart`/`transformStart`.
 * Previews never create or retarget ownership; a gesture cancelled by a frame /
 * internal-time / snapshot switch writes nothing (no revision, dirty or History
 * change), and the next gesture commits normally with one Undo.
 */

function snapshotKeyOf(store: EditorProjectStore): string {
  return String(store.getSnapshot()?.revision ?? 0);
}

/** Mimics CanvasStage's commit decision + write, using the production helpers. */
function commitLikeCanvas(input: {
  readonly store: EditorProjectStore;
  readonly layerStore: LayerStore;
  readonly session: ReturnType<typeof createFlaGraphicEditGestureSession> | null;
  readonly target: FlaGraphicEditTarget | null;
  readonly nodePath: readonly string[];
  readonly matrix: AffineMatrix2D;
  readonly state: {
    readonly editMode: 'instance' | 'definition';
    readonly internalTimeMs: number | null;
    readonly snapshotKey: string;
  };
}): 'missing-session' | 'stale' | 'committed' {
  const decision = resolveFlaGraphicGestureCommit({
    session: input.session,
    target: input.target,
    nodePath: input.nodePath,
    state: input.state,
  });
  if (decision.status === 'missing-session') return 'missing-session';
  if (decision.status === 'stale') return 'stale';
  if (input.state.editMode === 'definition') {
    if (input.state.internalTimeMs !== null) {
      input.layerStore.updateFlaGraphicTimelineKeyframeTransform(
        decision.target.layerId,
        decision.target.frameOrdinal,
        input.nodePath,
        input.state.internalTimeMs,
        input.matrix,
      );
    } else {
      input.layerStore.updateFlaGraphicSharedDefinitionTransform(
        decision.target.layerId,
        decision.target.frameOrdinal,
        input.nodePath,
        input.matrix,
      );
    }
  } else {
    input.layerStore.updateFlaGraphicInstanceTransform(
      decision.target.layerId,
      decision.target.frameOrdinal,
      input.nodePath,
      input.matrix,
    );
  }
  return 'committed';
}

function fixtureWithStore() {
  const fixture = buildThreeFrameNativeProject();
  const store = new EditorProjectStore();
  store.open(PROJECT_ROOT, fixture.project);
  const layerStore = new LayerStore(
    store,
    { getCurrentShotId: () => fixture.shotId },
    new LayerService(),
    { select: () => undefined },
  );
  return { fixture, store, layerStore };
}

const NODE_PATH = ['frame-0-node'] as const;

describe('issue #1506 F2 pinned gesture ownership', () => {
  it('pins mode, internal Graphic time and snapshot identity at gesture start', () => {
    const { fixture } = fixtureWithStore();
    const target = frameTargetAt(fixture, 0)!;
    const session = createFlaGraphicEditGestureSession(target, NODE_PATH, {
      editMode: 'instance',
      internalTimeMs: null,
      snapshotKey: '7',
    });
    const live = (overrides: Partial<{
      editMode: 'instance' | 'definition';
      internalTimeMs: number | null;
      snapshotKey: string;
    }> = {}) => ({
      editMode: 'instance' as const,
      internalTimeMs: null as number | null,
      snapshotKey: '7',
      ...overrides,
    });
    expect(
      resolveFlaGraphicGestureCommit({ session, target, nodePath: NODE_PATH, state: live() })
        .status,
    ).toBe('commit');
    // Another edit mode pinned differently is a different gesture.
    expect(
      resolveFlaGraphicGestureCommit({
        session,
        target,
        nodePath: NODE_PATH,
        state: live({ editMode: 'definition' }),
      }).status,
    ).toBe('stale');
    // A changed internal Graphic time is a different gesture.
    const framed = createFlaGraphicEditGestureSession(target, NODE_PATH, {
      editMode: 'definition',
      internalTimeMs: 0,
      snapshotKey: '7',
    });
    expect(
      resolveFlaGraphicGestureCommit({
        session: framed,
        target,
        nodePath: NODE_PATH,
        state: live({ editMode: 'definition', internalTimeMs: 120 }),
      }).status,
    ).toBe('stale');
    expect(
      resolveFlaGraphicGestureCommit({
        session: framed,
        target,
        nodePath: NODE_PATH,
        state: live({ editMode: 'definition', internalTimeMs: 0 }),
      }).status,
    ).toBe('commit');
    // A changed Project snapshot is a different gesture.
    expect(
      resolveFlaGraphicGestureCommit({
        session,
        target,
        nodePath: NODE_PATH,
        state: live({ snapshotKey: '8' }),
      }).status,
    ).toBe('stale');
  });

  it('never lets a cancelled or never-started preview reclaim ownership', () => {
    const { fixture } = fixtureWithStore();
    const target = frameTargetAt(fixture, 0)!;
    // No session: a late preview after cancel/up must be ignored, not recorded.
    expect(
      resolveFlaGraphicGestureOwnership({
        session: null,
        target,
        nodePath: NODE_PATH,
      }),
    ).toBe('ignore');
    const session = createFlaGraphicEditGestureSession(target, NODE_PATH, {
      editMode: 'instance',
      internalTimeMs: null,
      snapshotKey: '0',
    });
    expect(
      resolveFlaGraphicGestureOwnership({ session, target, nodePath: NODE_PATH }),
    ).toBe('record');
    expect(
      resolveFlaGraphicGestureOwnership({
        session,
        target,
        nodePath: ['frame-2-node'],
      }),
    ).toBe('cancel');
    expect(
      resolveFlaGraphicGestureCommit({ session: null, target, nodePath: NODE_PATH }).status,
    ).toBe('missing-session');
  });

  it('writes nothing when the gesture frame changes mid-drag, then commits the next gesture', () => {
    const { fixture, store, layerStore } = fixtureWithStore();
    const targetA = frameTargetAt(fixture, 0)!;
    const sessionA = createFlaGraphicEditGestureSession(targetA, NODE_PATH, {
      editMode: 'instance',
      internalTimeMs: null,
      snapshotKey: snapshotKeyOf(store),
    });
    // Drag preview updates the transient draft only.
    let drafts: FlaGraphicEditDrafts = recordFlaGraphicEditDraft(
      {},
      targetA.key,
      NODE_PATH,
      identity(11, 22),
    );
    const before = JSON.stringify(store.getSnapshot()!.project);
    const revisionBefore = store.getSnapshot()!.revision;
    const undoBefore = store.history.getSnapshot().undoCount;

    // The author switches to the authored frame 2 while still dragging. The
    // live target is now B; the pinned gesture belongs to A.
    const targetB = frameTargetAt(fixture, 2)!;
    expect(
      resolveFlaGraphicGestureOwnership({
        session: sessionA,
        target: targetB,
        nodePath: ['frame-2-node'],
        state: { editMode: 'instance', internalTimeMs: null, snapshotKey: snapshotKeyOf(store) },
      }),
    ).toBe('cancel');
    // The late drag preview must be ignored once the Canvas observed the cancel.
    expect(
      resolveFlaGraphicGestureOwnership({
        session: null,
        target: targetB,
        nodePath: ['frame-2-node'],
      }),
    ).toBe('ignore');
    // A stale late pointer-up writes into neither A nor B.
    expect(
      commitLikeCanvas({
        store,
        layerStore,
        session: sessionA,
        target: targetB,
        nodePath: ['frame-2-node'],
        matrix: identity(500, 500),
        state: { editMode: 'instance', internalTimeMs: null, snapshotKey: snapshotKeyOf(store) },
      }),
    ).toBe('stale');
    expect(
      commitLikeCanvas({
        store,
        layerStore,
        session: null,
        target: targetA,
        nodePath: NODE_PATH,
        matrix: identity(11, 22),
        state: { editMode: 'instance', internalTimeMs: null, snapshotKey: snapshotKeyOf(store) },
      }),
    ).toBe('missing-session');
    expect(JSON.stringify(store.getSnapshot()!.project)).toBe(before);
    expect(store.getSnapshot()!.revision).toBe(revisionBefore);
    expect(store.getSnapshot()!.dirty).toBe(false);
    expect(store.history.getSnapshot().undoCount).toBe(undoBefore);
    // The transient preview is dropped, never persisted.
    drafts = clearFlaGraphicEditTargetDrafts(drafts, targetA.key);
    expect(drafts).toEqual({});

    // A fresh gesture on B owns B and commits exactly once.
    const sessionB = createFlaGraphicEditGestureSession(targetB, ['frame-2-node'], {
      editMode: 'instance',
      internalTimeMs: null,
      snapshotKey: snapshotKeyOf(store),
    });
    expect(
      commitLikeCanvas({
        store,
        layerStore,
        session: sessionB,
        target: targetB,
        nodePath: ['frame-2-node'],
        matrix: identity(300, 40),
        state: { editMode: 'instance', internalTimeMs: null, snapshotKey: snapshotKeyOf(store) },
      }),
    ).toBe('committed');
    expect(store.getSnapshot()!.revision).toBe(revisionBefore + 1);
    expect(store.history.getSnapshot().undoCount).toBe(undoBefore + 1);
    const layer = store.getSnapshot()!.project.shots
      .find((shot) => shot.id === fixture.shotId)!
      .layers.find((candidate) => candidate.id === fixture.layerId)!;
    expect(
      layer.flaGraphicInstanceTransformOverrides?.['2']?.[
        flaGraphicNodePathKey(['frame-2-node'])
      ]?.tx,
    ).toBe(300);
    expect(store.undo()).toBe(true);
    expect(JSON.stringify(store.getSnapshot()!.project)).toBe(before);
  });

  it('commits normal translate / rotate / scale gestures with one Undo each', () => {
    const { fixture, store, layerStore } = fixtureWithStore();
    const target = frameTargetAt(fixture, 0)!;
    const state = () => ({
      editMode: 'instance' as const,
      internalTimeMs: null,
      snapshotKey: snapshotKeyOf(store),
    });
    const matrices: AffineMatrix2D[] = [
      // translate
      { a: 1, b: 0, c: 0, d: 1, tx: 45, ty: -12 },
      // rotate 30°
      { a: Math.cos(Math.PI / 6), b: Math.sin(Math.PI / 6), c: -Math.sin(Math.PI / 6), d: Math.cos(Math.PI / 6), tx: 0, ty: 0 },
      // scale 1.5 x 0.75
      { a: 1.5, b: 0, c: 0, d: 0.75, tx: 0, ty: 0 },
    ];
    const startUndo = store.history.getSnapshot().undoCount;
    for (const matrix of matrices) {
      const session = createFlaGraphicEditGestureSession(target, NODE_PATH, state());
      expect(
        commitLikeCanvas({
          store,
          layerStore,
          session,
          target,
          nodePath: NODE_PATH,
          matrix,
          state: state(),
        }),
      ).toBe('committed');
    }
    expect(store.history.getSnapshot().undoCount).toBe(startUndo + matrices.length);
    const overrides = store.getSnapshot()!.project.shots
      .find((shot) => shot.id === fixture.shotId)!
      .layers.find((candidate) => candidate.id === fixture.layerId)!
      .flaGraphicInstanceTransformOverrides!['0']![
        flaGraphicNodePathKey(NODE_PATH)
      ]!;
    expect(overrides.a).toBeCloseTo(1.5, 8);
    expect(overrides.d).toBeCloseTo(0.75, 8);
    // Each gesture is exactly one Undo; the structure never changes.
    expect(store.undo()).toBe(true);
    expect(store.undo()).toBe(true);
    expect(store.undo()).toBe(true);
    expect(
      definitionOf(store.getSnapshot()!.project, fixture.animationId).structure!.frames[0]!
        .layers[0]!.nodes[0]!.localTransform,
    ).toEqual(identity(0, 0));
  });

  it('rejects a definition-mode gesture whose internal time moved, writing no track', () => {
    const { fixture, store, layerStore } = fixtureWithStore();
    const target = frameTargetAt(fixture, 0)!;
    // Author a real internal timeline keyframe at 0ms first.
    layerStore.addFlaGraphicTimelineKeyframe(
      fixture.layerId,
      target.frameOrdinal,
      NODE_PATH,
      0,
      'linear',
    );
    const before = JSON.stringify(store.getSnapshot()!.project);
    const revisionBefore = store.getSnapshot()!.revision;
    const undoBefore = store.history.getSnapshot().undoCount;
    const session = createFlaGraphicEditGestureSession(target, NODE_PATH, {
      editMode: 'definition',
      internalTimeMs: 0,
      snapshotKey: snapshotKeyOf(store),
    });
    // The author scrubs to 120ms mid-gesture; the late pointer-up is rejected.
    expect(
      commitLikeCanvas({
        store,
        layerStore,
        session,
        target,
        nodePath: NODE_PATH,
        matrix: identity(90, 90),
        state: {
          editMode: 'definition',
          internalTimeMs: 120,
          snapshotKey: snapshotKeyOf(store),
        },
      }),
    ).toBe('stale');
    expect(JSON.stringify(store.getSnapshot()!.project)).toBe(before);
    expect(store.getSnapshot()!.revision).toBe(revisionBefore);
    expect(store.history.getSnapshot().undoCount).toBe(undoBefore);
    // A new gesture at 120ms with the pinned time commits once.
    layerStore.addFlaGraphicTimelineKeyframe(
      fixture.layerId,
      target.frameOrdinal,
      NODE_PATH,
      120,
      'linear',
    );
    const at120 = createFlaGraphicEditGestureSession(target, NODE_PATH, {
      editMode: 'definition',
      internalTimeMs: 120,
      snapshotKey: snapshotKeyOf(store),
    });
    const undoAt120 = store.history.getSnapshot().undoCount;
    expect(
      commitLikeCanvas({
        store,
        layerStore,
        session: at120,
        target,
        nodePath: NODE_PATH,
        matrix: identity(90, 90),
        state: {
          editMode: 'definition',
          internalTimeMs: 120,
          snapshotKey: snapshotKeyOf(store),
        },
      }),
    ).toBe('committed');
    expect(store.history.getSnapshot().undoCount).toBe(undoAt120 + 1);
  });
});

