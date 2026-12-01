// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { ProjectSchema, type FlaGraphicDefinition, type Project } from '../../src/domain';
import { FlaGraphicStructureTree } from '../../src/renderer/features/properties/FlaGraphicStructureTree';
import { FlaGraphicInternalTimelineBar } from '../../src/renderer/features/timeline/FlaGraphicInternalTimelineBar';
import {
  timelineUiStore,
  type FlaGraphicInternalTimelineContext,
} from '../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { UNUSED_MEDIA_ASSET_ID } from '../helpers/nativeGraphicProject';
import {
  PROJECT_ROOT,
  buildMultiLayerNativeProject,
  definitionOf,
  type FrameFixture,
} from '../helpers/nativeFrameTargetFixtures';

/**
 * Issue #1510 U5 — the native "add content" draft must not trust a captured
 * array index. The authored frame's layer stack can change in the same frame
 * (timeline layer delete / reorder) while the picker is open; confirm has to
 * re-resolve the captured layer identity, or cancel safely, but never write a
 * neighbouring layer.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mountedRoot: Root | null = null;
let mountedContainer: HTMLDivElement | null = null;

function clickTestId(container: HTMLElement, testId: string): void {
  const element = container.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  expect(element, `missing [data-testid="${testId}"]`).toBeTruthy();
  act(() => element!.click());
}

function bitmapNode(id: string, tx: number) {
  return {
    type: 'bitmap' as const,
    id,
    authored: 'native' as const,
    drawOrder: 0,
    localTransform: { a: 1, b: 0, c: 0, d: 1, tx, ty: 0 },
    bitmapRef: '星形.png',
    assetId: UNUSED_MEDIA_ASSET_ID,
  };
}

/**
 * Issue #1510 U5 fixture: authored frame 1 has three sibling content layers
 * `[A, B, C]`, so removing/reordering a sibling really changes which layer an
 * old array index would address.
 */
function buildThreeLayerNativeProject(emptyTargets = false): FrameFixture {
  const fixture = buildMultiLayerNativeProject();
  const definition = definitionOf(fixture.project, fixture.animationId);
  const frames = definition.structure!.frames.map((frame) =>
    frame.ordinal !== 1
      ? frame
      : {
          ...frame,
          layers: [
            { name: '层 A', nodes: [bitmapNode('frame-1-a', 0)] },
            emptyTargets
              ? { name: '图层 3', nodes: [] }
              : { name: '层 B', nodes: [bitmapNode('frame-1-b', 100)] },
            emptyTargets
              ? { name: '图层 3', nodes: [] }
              : { name: '层 C', nodes: [bitmapNode('frame-1-c', 200)] },
          ],
        },
  );
  const project: Project = ProjectSchema.parse({
    ...fixture.project,
    animations: fixture.project.animations.map((animation) =>
      animation.id === fixture.animationId
        ? { ...definition, structure: { ...definition.structure!, frames } }
        : animation,
    ),
  });
  return {
    ...fixture,
    project,
    definition: definitionOf(project, fixture.animationId),
  };
}

function mount(fixture: FrameFixture): {
  readonly container: HTMLDivElement;
  readonly context: FlaGraphicInternalTimelineContext;
} {
  editorProjectStore.open(PROJECT_ROOT, fixture.project);
  shotStore.select(fixture.shotId);
  selectionStore.selectExplicit(fixture.layerId);
  const context: FlaGraphicInternalTimelineContext = {
    layerId: fixture.layerId,
    animationId: fixture.animationId,
    frameOrdinal: 1,
    exposureFrameOrdinal: 1,
    selectedNodePath: null,
    internalTimeMs: 0,
    fps: 24,
    timelineAuthoringActive: false,
    suspended: false,
  };
  timelineUiStore.setFlaGraphicInternalContext(context);
  mountedContainer = document.createElement('div');
  document.body.append(mountedContainer);
  mountedRoot = createRoot(mountedContainer);
  mountComponents(context, fixture.project);
  return { container: mountedContainer, context };
}

function mountComponents(
  context: FlaGraphicInternalTimelineContext,
  project: Project,
): void {
  act(() => {
    mountedRoot!.render(
      createElement(
        'div',
        null,
        createElement(FlaGraphicStructureTree),
        createElement(FlaGraphicInternalTimelineBar, { context, project }),
      ),
    );
  });
}

function liveFrame(animationId: string, frameOrdinal = 1) {
  const snapshot = editorProjectStore.getSnapshot();
  expect(snapshot).not.toBeNull();
  const definition: FlaGraphicDefinition = definitionOf(snapshot!.project, animationId);
  return definition.structure!.frames.find((frame) => frame.ordinal === frameOrdinal)!;
}

function liveLayers(animationId: string) {
  return liveFrame(animationId).layers;
}

function layerNodeIds(animationId: string, layerIndex: number): string[] {
  return liveLayers(animationId)[layerIndex]!.nodes.map((node) => node.id);
}

function pickExposureLayer(container: HTMLElement, index: number): void {
  const select = container.querySelector<HTMLSelectElement>(
    '[data-testid="fla-internal-exposure-layer"]',
  );
  expect(select).toBeTruthy();
  act(() => {
    select!.value = String(index);
    select!.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

function openAddDraftForLayerB(container: HTMLElement, candidateIndex = 0): void {
  clickTestId(container, 'native-enter-shared-edit');
  clickTestId(container, 'native-target-layer-1');
  clickTestId(container, 'native-content-add');
  act(() =>
    container
      .querySelectorAll<HTMLElement>('[data-testid="native-source-node"]')[
        candidateIndex
      ]!.click(),
  );
  expect(
    container.querySelector('[data-testid="native-content-picker-target"]')!.textContent,
  ).toContain('层 B');
}

function historyState() {
  return {
    revision: editorProjectStore.getSnapshot()!.revision,
    dirty: editorProjectStore.getSnapshot()!.dirty,
    undoCount: editorProjectStore.history.getSnapshot().undoCount,
    projectJson: JSON.stringify(editorProjectStore.getSnapshot()!.project),
  };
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

describe('issue #1510 U5 native add draft target identity', () => {
  it('re-resolves the captured layer after an earlier sibling layer is deleted', () => {
    const fixture = buildThreeLayerNativeProject();
    const { container } = mount(fixture);
    // Source content lives on layer C so deleting A cannot invalidate it.
    openAddDraftForLayerB(container, 2);

    // Delete layer A through the real Timeline internal-layer control while the
    // add draft is still open. The old index 1 now addresses layer C.
    clickTestId(container, 'fla-internal-remove-layer');
    expect(liveLayers(fixture.animationId).map((layer) => layer.name)).toEqual([
      '层 B',
      '层 C',
    ]);
    expect(
      container.querySelector('[data-testid="native-content-picker-target"]')!.textContent,
    ).toContain('层 B');

    const afterDelete = historyState();
    clickTestId(container, 'native-content-picker-confirm');

    // B received the node; C (the layer the stale index would have hit) did not.
    expect(layerNodeIds(fixture.animationId, 0)).toHaveLength(2);
    expect(layerNodeIds(fixture.animationId, 0)[0]).toBe('frame-1-b');
    expect(layerNodeIds(fixture.animationId, 1)).toEqual(['frame-1-c']);
    expect(container.querySelector('[data-testid="native-content-picker"]')).toBeNull();
    expect(editorProjectStore.getSnapshot()!.revision).toBe(afterDelete.revision + 1);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(
      afterDelete.undoCount + 1,
    );

    // One legal add is still exactly one Undo step.
    act(() => {
      expect(editorProjectStore.undo()).toBe(true);
    });
    expect(layerNodeIds(fixture.animationId, 0)).toEqual(['frame-1-b']);
    expect(layerNodeIds(fixture.animationId, 1)).toEqual(['frame-1-c']);
  });

  it('re-resolves the captured layer after the target sibling is reordered', () => {
    const fixture = buildThreeLayerNativeProject();
    const { container } = mount(fixture);
    openAddDraftForLayerB(container);

    // Move B in front of C: [A, B, C] -> [A, C, B]. Index 1 now addresses C.
    pickExposureLayer(container, 1);
    clickTestId(container, 'fla-internal-move-layer-forward');
    expect(liveLayers(fixture.animationId).map((layer) => layer.name)).toEqual([
      '层 A',
      '层 C',
      '层 B',
    ]);
    expect(
      container.querySelector('[data-testid="native-content-picker-target"]')!.textContent,
    ).toContain('层 B');

    clickTestId(container, 'native-content-picker-confirm');

    expect(layerNodeIds(fixture.animationId, 2)).toHaveLength(2);
    expect(layerNodeIds(fixture.animationId, 2)[0]).toBe('frame-1-b');
    expect(layerNodeIds(fixture.animationId, 1)).toEqual(['frame-1-c']);
    expect(layerNodeIds(fixture.animationId, 0)).toEqual(['frame-1-a']);
  });

  it('does not reclaim a deleted empty target through an identically named empty sibling', () => {
    const fixture = buildThreeLayerNativeProject(true);
    const { container } = mount(fixture);
    clickTestId(container, 'native-enter-shared-edit');
    const openEmptyTarget = () => {
      clickTestId(container, 'native-target-layer-1');
      clickTestId(container, 'native-content-add');
      clickTestId(container, 'native-source-node');
    };

    openEmptyTarget();
    expect(liveLayers(fixture.animationId).map(({ name }) => name)).toEqual([
      '层 A', '图层 3', '图层 3',
    ]);
    // Both empty layers have identical names and node-ID sets; deleting the
    // captured target makes the other layer occupy the same array index.
    pickExposureLayer(container, 1);
    clickTestId(container, 'fla-internal-remove-layer');
    expect(liveLayers(fixture.animationId)).toHaveLength(2);
    expect(layerNodeIds(fixture.animationId, 1)).toEqual([]);

    const afterDelete = historyState();
    clickTestId(container, 'native-content-picker-confirm');
    expect(historyState()).toEqual(afterDelete);
    expect(layerNodeIds(fixture.animationId, 1)).toEqual([]);
    expect(container.querySelector('.native-content-picker-error')?.textContent)
      .toContain('目标内容层已变化');

    // The remaining empty layer is still a valid target for a new draft.
    clickTestId(container, 'native-content-picker-cancel');
    const enterShared = container.querySelector<HTMLElement>('[data-testid="native-enter-shared-edit"]');
    if (enterShared) act(() => enterShared.click());
    openEmptyTarget();
    clickTestId(container, 'native-content-picker-confirm');
    expect(layerNodeIds(fixture.animationId, 1)).toHaveLength(1);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(afterDelete.undoCount + 1);
  });

  it('cancels safely when the captured target layer itself was deleted', () => {
    const fixture = buildThreeLayerNativeProject();
    const { container } = mount(fixture);
    openAddDraftForLayerB(container);

    // Delete B itself. A stale-index write would land on C.
    pickExposureLayer(container, 1);
    clickTestId(container, 'fla-internal-remove-layer');
    expect(liveLayers(fixture.animationId).map((layer) => layer.name)).toEqual([
      '层 A',
      '层 C',
    ]);

    const afterDelete = historyState();
    clickTestId(container, 'native-content-picker-confirm');

    // An invalidated confirm never writes, dirties, bumps revision, or adds History.
    expect(historyState()).toEqual(afterDelete);
    expect(layerNodeIds(fixture.animationId, 1)).toEqual(['frame-1-c']);
    expect(layerNodeIds(fixture.animationId, 0)).toEqual(['frame-1-a']);
    const error = container.querySelector(
      '[data-testid="native-content-picker"] .native-content-picker-error',
    );
    expect(error?.textContent).toContain('目标内容层已变化');

    // Cancelling the invalidated draft stays a pure session action.
    clickTestId(container, 'native-content-picker-cancel');
    expect(container.querySelector('[data-testid="native-content-picker"]')).toBeNull();
    expect(historyState()).toEqual(afterDelete);
  });
});
