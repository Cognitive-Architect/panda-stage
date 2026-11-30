// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  LayerService,
  addNativeGraphicBlankKeyframe,
  extendNativeGraphicExposure,
  type Project,
} from '../../src/domain';
import { FlaGraphicChildTransform } from '../../src/renderer/features/properties/FlaGraphicChildTransform';
import { FlaGraphicStructureTree } from '../../src/renderer/features/properties/FlaGraphicStructureTree';
import { FlaGraphicInternalTimelineBar } from '../../src/renderer/features/timeline/FlaGraphicInternalTimelineBar';
import {
  TimelineUiStore,
  flaGraphicExposureSelectionFromContext,
  timelineUiStore,
  type FlaGraphicInternalTimelineContext,
} from '../../src/renderer/features/timeline/timelineUiStore';
import {
  createFlaGraphicEditGestureSession,
  isFlaGraphicEditGestureSessionCurrent,
  revalidateFlaGraphicNodePath,
  resolveFlaGraphicEditTarget,
} from '../../src/renderer/features/canvas/flaGraphicEditScope';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import {
  PROJECT_ROOT,
  buildHeldNativeProject,
  buildThreeFrameNativeProject,
  definitionOf,
  frameTargetAt,
  identity,
} from '../helpers/nativeFrameTargetFixtures';

/**
 * Issue #1487 — shared internal-timeline exposure selection, Inspector
 * components, and late-gesture/selection revalidation regressions.
 */

function contextFor(
  overrides: Partial<FlaGraphicInternalTimelineContext> &
    Pick<FlaGraphicInternalTimelineContext, 'layerId' | 'animationId'>,
): FlaGraphicInternalTimelineContext {
  return {
    frameOrdinal: 0,
    exposureFrameOrdinal: 0,
    selectedNodePath: null,
    internalTimeMs: 0,
    fps: 24,
    timelineAuthoringActive: false,
    suspended: false,
    ...overrides,
  };
}

function renderBar(
  project: Project,
  context: FlaGraphicInternalTimelineContext,
): string {
  return renderToStaticMarkup(
    createElement(FlaGraphicInternalTimelineBar, { context, project }),
  );
}

describe('issue #1487 shared internal-timeline exposure session', () => {
  it('keeps the played cell separate from the authored frame and the internal clock', () => {
    const store = new TimelineUiStore();
    try {
      store.setFlaGraphicInternalContext({
        sessionKey: 'project-instance-1/shot-1/layer-1/animation-1',
        layerId: 'layer-1',
        animationId: 'animation-1',
        frameOrdinal: 0,
        selectedNodePath: null,
        fps: 24,
      });
      expect(store.getSnapshot().flaGraphicInternalContext).toMatchObject({
        frameOrdinal: 0,
        exposureFrameOrdinal: 0,
      });

      store.setFlaGraphicInternalExposureFrameOrdinal(2);
      expect(store.getSnapshot().flaGraphicInternalContext).toMatchObject({
        frameOrdinal: 0,
        exposureFrameOrdinal: 2,
      });

      // Selecting a cell must not move the internal millisecond clock.
      store.seekFlaGraphicInternalTime(500);
      expect(store.getSnapshot().flaGraphicInternalContext).toMatchObject({
        frameOrdinal: 0,
        exposureFrameOrdinal: 2,
        internalTimeMs: 500,
        timelineAuthoringActive: true,
      });

      // The authored frame ordinal follows the resolver, not the played cell.
      store.setFlaGraphicInternalContext({
        sessionKey: 'project-instance-1/shot-1/layer-1/animation-1',
        layerId: 'layer-1',
        animationId: 'animation-1',
        frameOrdinal: 1,
        selectedNodePath: ['frame-1-node'],
        fps: 24,
      });
      expect(store.getSnapshot().flaGraphicInternalContext).toMatchObject({
        frameOrdinal: 1,
        exposureFrameOrdinal: 2,
        internalTimeMs: 500,
      });

      // Another Definition starts at its own first cell.
      store.setFlaGraphicInternalContext({
        layerId: 'layer-2',
        animationId: 'animation-2',
        frameOrdinal: 0,
        selectedNodePath: null,
        fps: 24,
      });
      expect(store.getSnapshot().flaGraphicInternalContext?.exposureFrameOrdinal).toBe(0);
    } finally {
      store.dispose();
    }
  });

  it('normalizes illegal exposure values and clears with the session', () => {
    const store = new TimelineUiStore();
    try {
      store.setFlaGraphicInternalContext({
        layerId: 'layer-1',
        animationId: 'animation-1',
        frameOrdinal: 0,
        selectedNodePath: null,
        fps: 24,
      });
      store.setFlaGraphicInternalExposureFrameOrdinal(-4);
      expect(store.getSnapshot().flaGraphicInternalContext?.exposureFrameOrdinal).toBe(0);
      store.setFlaGraphicInternalExposureFrameOrdinal(2.9);
      expect(store.getSnapshot().flaGraphicInternalContext?.exposureFrameOrdinal).toBe(2);
      store.setFlaGraphicInternalContext(null);
      expect(store.getSnapshot().flaGraphicInternalContext).toBeNull();
    } finally {
      store.dispose();
    }
  });

  it('bridges the session to the resolver only for the owning layer', () => {
    const held = buildHeldNativeProject();
    const context = contextFor({
      layerId: held.layerId,
      animationId: held.animationId,
      frameOrdinal: 1,
      exposureFrameOrdinal: 2,
    });
    expect(flaGraphicExposureSelectionFromContext(context, held.layerId)).toEqual({
      animationId: held.animationId,
      exposureFrameOrdinal: 2,
    });
    expect(flaGraphicExposureSelectionFromContext(context, 'other-layer')).toBeNull();
    expect(flaGraphicExposureSelectionFromContext(null, held.layerId)).toBeNull();
  });
});

describe('issue #1487 internal timeline bar reads the shared exposure cell', () => {
  it('does not expose internal authoring controls during playback suspension', () => {
    const fixture = buildHeldNativeProject();
    expect(renderBar(fixture.project, contextFor({
      layerId: fixture.layerId, animationId: fixture.animationId, suspended: true,
    }))).toBe('');
  });

  it('selects the shared cell and shows the real authored frame of a held cell', () => {
    const fixture = buildHeldNativeProject();
    const markup = renderBar(
      fixture.project,
      contextFor({
        layerId: fixture.layerId,
        animationId: fixture.animationId,
        frameOrdinal: 1,
        exposureFrameOrdinal: 2,
      }),
    );
    expect(markup).toContain('data-testid="fla-internal-exposure-controls"');
    expect(markup).toContain('data-selected-exposure-ordinal="2"');
    expect(markup).toContain('data-authored-frame-ordinal="1"');
    expect(markup).toContain('value="2" selected=""');
    expect(markup).toContain('帧 3（保持：作者帧 2）');
  });

  it('moves the rendered selection when the shared cell changes', () => {
    const fixture = buildHeldNativeProject();
    const markup = renderBar(
      fixture.project,
      contextFor({
        layerId: fixture.layerId,
        animationId: fixture.animationId,
        frameOrdinal: 1,
        exposureFrameOrdinal: 1,
      }),
    );
    expect(markup).toContain('data-selected-exposure-ordinal="1"');
    expect(markup).toContain('value="1" selected=""');
    expect(markup).not.toContain('data-selected-exposure-ordinal="2"');
  });

  it('labels a blank exposure cell as blank', () => {
    const fixture = buildThreeFrameNativeProject();
    const blanked = addNativeGraphicBlankKeyframe(fixture.project, {
      animationId: fixture.animationId,
      frameOrdinal: 1,
    });
    const markup = renderBar(
      blanked.project,
      contextFor({
        layerId: fixture.layerId,
        animationId: fixture.animationId,
        frameOrdinal: 1,
        exposureFrameOrdinal: 1,
      }),
    );
    expect(markup).toContain('帧 2（空白）');
    expect(markup).toContain('data-authored-frame-ordinal="1"');
  });

  it('clamps a stale out-of-range shared cell to a legal option instead of frame 0', () => {
    const fixture = buildThreeFrameNativeProject();
    const markup = renderBar(
      fixture.project,
      contextFor({
        layerId: fixture.layerId,
        animationId: fixture.animationId,
        frameOrdinal: 2,
        exposureFrameOrdinal: 9,
      }),
    );
    expect(markup).toContain('data-selected-exposure-ordinal="2"');
    expect(markup).toContain('data-authored-frame-ordinal="2"');
    expect(markup).toContain('value="2" selected=""');
  });
});

describe('issue #1487 late-gesture and selection revalidation guards', () => {
  it('rejects a gesture session once its target, cell, path, or structure changed', () => {
    const fixture = buildHeldNativeProject();
    const heldCell = frameTargetAt(fixture, 2)!;
    const path = ['frame-1-node'];
    const session = createFlaGraphicEditGestureSession(heldCell, path);
    expect(isFlaGraphicEditGestureSessionCurrent(session, heldCell, path)).toBe(true);
    expect(
      isFlaGraphicEditGestureSessionCurrent(session, heldCell, ['frame-0-node']),
    ).toBe(false);
    // Same authored frame but another played cell: still a different gesture.
    const authoredCell = frameTargetAt(fixture, 1)!;
    expect(authoredCell.frameOrdinal).toBe(heldCell.frameOrdinal);
    expect(isFlaGraphicEditGestureSessionCurrent(session, authoredCell, path)).toBe(false);

    const revised = new LayerService().updateFlaGraphicSharedDefinitionTransform(
      fixture.project,
      fixture.shotId,
      fixture.layerId,
      heldCell.frameOrdinal,
      path,
      identity(15, 25),
    );
    const revisedTarget = frameTargetAt({ ...fixture, project: revised }, 2)!;
    expect(revisedTarget.key).not.toBe(heldCell.key);
    expect(isFlaGraphicEditGestureSessionCurrent(session, revisedTarget, path)).toBe(false);
  });

  it('revalidates selected identity/path against the new authoritative frame', () => {
    const fixture = buildThreeFrameNativeProject();
    const frameZero = frameTargetAt(fixture, 0)!.frame;
    const frameTwo = frameTargetAt(fixture, 2)!.frame;
    expect(revalidateFlaGraphicNodePath(frameTwo, ['frame-2-node'], fixture.definition.structure))
      .toEqual(['frame-2-node']);
    // A selection owned by another authored frame is dropped, not retargeted.
    expect(revalidateFlaGraphicNodePath(frameTwo, ['frame-0-node'], fixture.definition.structure))
      .toBeNull();
    expect(revalidateFlaGraphicNodePath(frameZero, ['frame-0-node'], fixture.definition.structure))
      .toEqual(['frame-0-node']);

    const blanked = addNativeGraphicBlankKeyframe(fixture.project, {
      animationId: fixture.animationId,
      frameOrdinal: 1,
    });
    const blankFrame = definitionOf(blanked.project, fixture.animationId).structure!.frames[1]!;
    expect(revalidateFlaGraphicNodePath(blankFrame, ['frame-1-node'], fixture.definition.structure))
      .toBeNull();
  });
});

let mountedRoot: Root | null = null;
let mountedContainer: HTMLDivElement | null = null;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function renderTreeAndInspector(): HTMLDivElement {
  mountedContainer = document.createElement('div');
  document.body.appendChild(mountedContainer);
  mountedRoot = createRoot(mountedContainer);
  act(() => {
    mountedRoot!.render(
      createElement(
        'div',
        null,
        createElement(FlaGraphicStructureTree),
        createElement(FlaGraphicChildTransform),
      ),
    );
  });
  return mountedContainer;
}

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot!.unmount());
    mountedRoot = null;
  }
  mountedContainer?.remove();
  mountedContainer = null;
  editorProjectStore.clear();
  selectionStore.clear();
  timelineUiStore.setFlaGraphicInternalContext(null);
});

describe('issue #1487 exposure operations keep a legal shared selection', () => {
  function renderMountedBar(
    project: Project,
    context: FlaGraphicInternalTimelineContext,
  ): HTMLDivElement {
    mountedContainer = document.createElement('div');
    document.body.appendChild(mountedContainer);
    mountedRoot = createRoot(mountedContainer);
    act(() => {
      mountedRoot!.render(createElement(FlaGraphicInternalTimelineBar, { context, project }));
    });
    return mountedContainer;
  }

  function clickTestId(container: HTMLElement, testId: string): void {
    const button = container.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
    expect(button).toBeTruthy();
    act(() => button!.click());
  }

  function currentContext(): FlaGraphicInternalTimelineContext {
    const context = timelineUiStore.getSnapshot().flaGraphicInternalContext;
    if (!context) throw new Error('internal timeline context is missing');
    return context;
  }

  it('copies the displayed cell into a new authored frame, selects it, and records one undo', () => {
    const fixture = buildHeldNativeProject();
    editorProjectStore.open(PROJECT_ROOT, fixture.project);
    timelineUiStore.setFlaGraphicInternalContext({
      layerId: fixture.layerId,
      animationId: fixture.animationId,
      frameOrdinal: 1,
      exposureFrameOrdinal: 2,
      selectedNodePath: ['frame-1-node'],
      internalTimeMs: 0,
      fps: 24,
      timelineAuthoringActive: true,
    });
    const undoBefore = editorProjectStore.history.getSnapshot().undoCount;
    const container = renderMountedBar(fixture.project, currentContext());
    clickTestId(container, 'fla-internal-copy-frame');

    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore + 1);
    const copiedProject = editorProjectStore.getSnapshot()!.project;
    expect(definitionOf(copiedProject, fixture.animationId).structure!.frames).toHaveLength(4);
    const selected = timelineUiStore.getSnapshot().flaGraphicInternalContext!;
    expect(selected.exposureFrameOrdinal).toBe(3);
    const target = resolveFlaGraphicEditTarget({
      project: copiedProject,
      projectRoot: PROJECT_ROOT,
      projectInstanceId: editorProjectStore.getProjectInstanceId(),
      shot: copiedProject.shots.find(({ id }) => id === fixture.shotId)!,
      layerId: fixture.layerId,
      exposure: {
        animationId: fixture.animationId,
        exposureFrameOrdinal: selected.exposureFrameOrdinal,
      },
    });
    expect(target?.frameOrdinal).toBe(3);
    expect(target?.heldExposure).toBe(false);
    // The copied frame is an independent author frame; earlier frames stay.
    expect(
      definitionOf(copiedProject, fixture.animationId).structure!.frames[3]!.layers
        .flatMap((layer) => layer.nodes),
    ).toHaveLength(1);
    expect(
      definitionOf(copiedProject, fixture.animationId).structure!.frames[1]!.layers[0]!.nodes[0]!.id,
    ).toBe('frame-1-node');

    act(() => {
      expect(editorProjectStore.undo()).toBe(true);
    });
    expect(
      definitionOf(editorProjectStore.getSnapshot()!.project, fixture.animationId)
        .structure!.frames,
    ).toHaveLength(3);
    expect(timelineUiStore.getSnapshot().flaGraphicInternalContext?.exposureFrameOrdinal).toBe(3);
  });

  it('blanks the selected cell in place and keeps the selection legal', () => {
    const fixture = buildThreeFrameNativeProject();
    editorProjectStore.open(PROJECT_ROOT, fixture.project);
    timelineUiStore.setFlaGraphicInternalContext({
      layerId: fixture.layerId,
      animationId: fixture.animationId,
      frameOrdinal: 2,
      exposureFrameOrdinal: 1,
      selectedNodePath: null,
      internalTimeMs: 0,
      fps: 24,
      timelineAuthoringActive: true,
    });
    const container = renderMountedBar(fixture.project, currentContext());
    clickTestId(container, 'fla-internal-insert-blank-frame');

    const blankedProject = editorProjectStore.getSnapshot()!.project;
    const blanked = definitionOf(blankedProject, fixture.animationId);
    expect(blanked.structure!.frames.map((frame) => frame.ordinal)).toEqual([0, 1, 2]);
    expect(blanked.structure!.frames[1]!.layers.flatMap((layer) => layer.nodes)).toEqual([]);
    expect(blanked.structure!.frames[0]!.layers[0]!.nodes[0]!.id).toBe('frame-0-node');
    expect(blanked.structure!.frames[2]!.layers[0]!.nodes[0]!.id).toBe('frame-2-node');
    const selected = timelineUiStore.getSnapshot().flaGraphicInternalContext!;
    expect(selected.exposureFrameOrdinal).toBe(1);
    const target = resolveFlaGraphicEditTarget({
      project: blankedProject,
      projectRoot: PROJECT_ROOT,
      projectInstanceId: editorProjectStore.getProjectInstanceId(),
      shot: blankedProject.shots.find(({ id }) => id === fixture.shotId)!,
      layerId: fixture.layerId,
      exposure: {
        animationId: fixture.animationId,
        exposureFrameOrdinal: selected.exposureFrameOrdinal,
      },
    });
    // A blank cell can keep being authored instead of falling back to frame 0.
    expect(target?.frameOrdinal).toBe(1);
    expect(target?.frame.layers.flatMap((layer) => layer.nodes)).toEqual([]);
  });

  it('clamps the shared selection after shortening trailing exposure', () => {
    const fixture = buildThreeFrameNativeProject();
    const extended = extendNativeGraphicExposure(fixture.project, {
      animationId: fixture.animationId,
      count: 2,
    });
    editorProjectStore.open(PROJECT_ROOT, extended.project);
    timelineUiStore.setFlaGraphicInternalContext({
      layerId: fixture.layerId,
      animationId: fixture.animationId,
      frameOrdinal: 2,
      exposureFrameOrdinal: 4,
      selectedNodePath: null,
      internalTimeMs: 0,
      fps: 24,
      timelineAuthoringActive: true,
    });
    const container = renderMountedBar(extended.project, currentContext());
    clickTestId(container, 'fla-internal-shorten-exposure');

    const shortenedProject = editorProjectStore.getSnapshot()!.project;
    expect(definitionOf(shortenedProject, fixture.animationId).structure!.frames).toHaveLength(4);
    const selected = timelineUiStore.getSnapshot().flaGraphicInternalContext!;
    expect(selected.exposureFrameOrdinal).toBe(3);
    const target = resolveFlaGraphicEditTarget({
      project: shortenedProject,
      projectRoot: PROJECT_ROOT,
      projectInstanceId: editorProjectStore.getProjectInstanceId(),
      shot: shortenedProject.shots.find(({ id }) => id === fixture.shotId)!,
      layerId: fixture.layerId,
      exposure: {
        animationId: fixture.animationId,
        exposureFrameOrdinal: selected.exposureFrameOrdinal,
      },
    });
    // Cell 3 is a held exposure of authored frame 2, still legal and editable.
    expect(target?.exposureFrameOrdinal).toBe(3);
    expect(target?.frameOrdinal).toBe(2);
    expect(target?.heldExposure).toBe(true);
  });
});

describe('issue #1487 structure tree and Inspector follow the authoritative frame', () => {
  it('shows the selected authored frame content and writes only that frame', () => {
    const fixture = buildThreeFrameNativeProject();
    editorProjectStore.open(PROJECT_ROOT, fixture.project);
    shotStore.select(fixture.shotId);
    selectionStore.selectExplicit(fixture.layerId);
    timelineUiStore.setFlaGraphicInternalContext({
      layerId: fixture.layerId,
      animationId: fixture.animationId,
      frameOrdinal: 2,
      exposureFrameOrdinal: 2,
      selectedNodePath: ['frame-2-node'],
      internalTimeMs: 0,
      fps: 24,
      timelineAuthoringActive: false,
    });
    const snapshot = editorProjectStore.getSnapshot()!;
    const target = resolveFlaGraphicEditTarget({
      project: snapshot.project,
      projectRoot: snapshot.projectRoot,
      projectInstanceId: editorProjectStore.getProjectInstanceId(),
      shot: snapshot.project.shots.find(({ id }) => id === fixture.shotId)!,
      layerId: fixture.layerId,
      exposure: { animationId: fixture.animationId, exposureFrameOrdinal: 2 },
    })!;
    selectionStore.setStructuredEditScope({
      targetKey: target.key,
      sessionKey: target.sessionKey,
      editMode: 'definition',
      frameOrdinal: target.frameOrdinal,
      path: [],
    });
    selectionStore.setSelectedStructuredNodeSelection(['frame-2-node']);

    // The Canvas resolves the same target for the shared exposure cell.
    expect(target.frameOrdinal).toBe(2);
    expect(target.frame.ordinal).toBe(2);

    const container = renderTreeAndInspector();
    // Structure tree projects frame 2 only.
    expect(container.textContent).toContain('原生图层 3');
    expect(container.textContent).toContain('星形-3.png');
    expect(container.textContent).not.toContain('原生图层 1');
    expect(container.textContent).not.toContain('星形-1.png');

    const form = container.querySelector<HTMLFormElement>('form[data-testid="fla-child-transform"]')!;
    expect(form).toBeTruthy();
    expect(container.querySelector('fieldset')?.disabled).toBe(false);
    const xInput = form.querySelector<HTMLInputElement>('input[name="x"]')!;
    expect(Number(xInput.defaultValue)).toBe(240);

    const undoBefore = editorProjectStore.history.getSnapshot().undoCount;
    act(() => {
      xInput.value = '300';
      form.requestSubmit();
    });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore + 1);

    const edited = editorProjectStore.getSnapshot()!.project;
    const editedDefinition = definitionOf(edited, fixture.animationId);
    const transforms = editedDefinition.structure!.frames.map(
      (frame) => frame.layers[0]!.nodes[0]!.localTransform,
    );
    expect(transforms[2]!.tx).toBe(300);
    expect(transforms[2]!.ty).toBe(20);
    // Frame 0 and the other authoritative frames are untouched.
    expect(transforms[0]).toEqual(identity(0, 0));
    expect(transforms[1]).toEqual(identity(120, 10));

    act(() => {
      expect(editorProjectStore.undo()).toBe(true);
    });
    expect(
      definitionOf(editorProjectStore.getSnapshot()!.project, fixture.animationId)
        .structure!.frames[2]!.layers[0]!.nodes[0]!.localTransform,
    ).toEqual(identity(240, 20));
  });
});
