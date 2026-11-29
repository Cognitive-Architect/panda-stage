// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import type { Project } from '../../src/domain';
import { FlaGraphicStructureTree } from '../../src/renderer/features/properties/FlaGraphicStructureTree';
import {
  listNativeGraphicMediaAssets,
  listNativeGraphicNodeCandidates,
  listNativeGraphicSourceDefinitions,
} from '../../src/renderer/features/properties/nativeGraphicContentSources';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import {
  ISOLATED_SVG_ASSET_ID,
  UNUSED_MEDIA_ASSET_ID,
} from '../helpers/nativeGraphicProject';
import {
  MULTI_LAYER_GRAPHIC_ID,
  PROJECT_ROOT,
  buildMultiLayerNativeProject,
  definitionOf,
  type FrameFixture,
} from '../helpers/nativeFrameTargetFixtures';

/**
 * Issue #1488 — structure-tree entry points for adding real content to the
 * selected content layer of the current authored frame and replacing a selected
 * native leaf. Instance mode stays explicit (enter shared editing first), the
 * picker is a session draft only, and one confirm is one History step.
 */

let mountedRoot: Root | null = null;
let mountedContainer: HTMLDivElement | null = null;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function clickTestId(container: HTMLElement, testId: string): void {
  const element = container.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  expect(element, `missing [data-testid="${testId}"]`).toBeTruthy();
  act(() => element!.click());
}

function treeItemByLabel(container: HTMLElement, label: string): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>('[role="treeitem"]')].filter(
    (candidate) => candidate.getAttribute('aria-label') === label,
  );
}

function layerIndexes(fixture: FrameFixture, frameOrdinal: number): number[] {
  return definitionOf(fixture.project, fixture.animationId)
    .structure!.frames.find((frame) => frame.ordinal === frameOrdinal)!
    .layers.map((_layer, index) => index);
}

function mountTree(fixture: FrameFixture, exposureFrameOrdinal = 1): HTMLDivElement {
  editorProjectStore.open(PROJECT_ROOT, fixture.project);
  shotStore.select(fixture.shotId);
  selectionStore.selectExplicit(fixture.layerId);
  timelineUiStore.setFlaGraphicInternalContext({
    layerId: fixture.layerId,
    animationId: fixture.animationId,
    frameOrdinal: exposureFrameOrdinal,
    exposureFrameOrdinal,
    selectedNodePath: null,
    internalTimeMs: 0,
    fps: 24,
    timelineAuthoringActive: false,
  });
  mountedContainer = document.createElement('div');
  document.body.appendChild(mountedContainer);
  mountedRoot = createRoot(mountedContainer);
  act(() => {
    mountedRoot!.render(createElement(FlaGraphicStructureTree));
  });
  return mountedContainer;
}

function currentProject(): Project {
  return editorProjectStore.getSnapshot()!.project;
}

function definitionFromLive(fixture: FrameFixture) {
  return definitionOf(currentProject(), fixture.animationId);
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

describe('issue #1488 content-source projection', () => {
  it('lists real graphic definitions, editable leaf sources and bound media', () => {
    const fixture = buildMultiLayerNativeProject();
    const definitions = listNativeGraphicSourceDefinitions(fixture.project);
    const native = definitions.find((entry) => entry.id === MULTI_LAYER_GRAPHIC_ID);
    expect(native).toMatchObject({ isNative: true, authoredFrameOrdinals: [0, 1, 2] });
    // Source-backed Definitions are real node sources too, never fabricated.
    expect(definitions.some((entry) => entry.id === '70000000-0000-4000-8000-000000000001'))
      .toBe(false);
    expect(listNativeGraphicMediaAssets(fixture.project).map((asset) => asset.id))
      .toContain(UNUSED_MEDIA_ASSET_ID);

    const candidates = listNativeGraphicNodeCandidates(
      fixture.project,
      MULTI_LAYER_GRAPHIC_ID,
      1,
    );
    expect(candidates.map((candidate) => candidate.nodePath)).toEqual([
      ['frame-1-lower'],
      ['frame-1-upper'],
    ]);
    expect(candidates.every((candidate) => candidate.kind === 'media')).toBe(true);
    expect(candidates.map((candidate) => candidate.label)).toEqual(['星形.png', '星形.png']);
  });

  it('addresses nested source leaves by their complete node path', () => {
    const fixture = buildMultiLayerNativeProject();
    const definition = definitionOf(fixture.project, MULTI_LAYER_GRAPHIC_ID);
    const baseFrame = definition.structure!.frames[1]!;
    const nestedDefinition = {
      ...definition,
      structure: {
        ...definition.structure!,
        frames: definition.structure!.frames.map((frame) =>
          frame.ordinal !== 1
            ? frame
            : {
                ...frame,
                layers: [
                  frame.layers[0]!,
                  {
                    name: '上层 2',
                    nodes: [
                      {
                        type: 'group' as const,
                        id: 'group-1',
                        authored: 'native' as const,
                        drawOrder: 0,
                        localTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
                        groupId: '合组',
                        children: baseFrame.layers[1]!.nodes.map((node, index) => ({
                          ...node,
                          drawOrder: index,
                        })),
                      },
                    ],
                  },
                ],
              },
        ),
      },
    };
    const nestedProject = {
      ...fixture.project,
      animations: fixture.project.animations.map((animation) =>
        animation.id === MULTI_LAYER_GRAPHIC_ID ? nestedDefinition : animation,
      ),
    };
    const candidates = listNativeGraphicNodeCandidates(
      nestedProject,
      MULTI_LAYER_GRAPHIC_ID,
      1,
    );
    expect(candidates.map((candidate) => candidate.nodePath)).toEqual([
      ['frame-1-lower'],
      ['group-1', 'frame-1-upper'],
    ]);
    expect(candidates.every((candidate) => (candidate.source.kind ?? 'graphic-node') === 'graphic-node'))
      .toBe(true);
  });
});

describe('issue #1488 instance mode never mutates the shared Definition', () => {
  it('requires an explicit enter-shared-edit step before structure edits', () => {
    const fixture = buildMultiLayerNativeProject();
    const container = mountTree(fixture);
    const revisionBefore = editorProjectStore.getSnapshot()!.revision;
    const undoBefore = editorProjectStore.history.getSnapshot().undoCount;

    expect(container.querySelector('[data-testid="native-content-instance-note"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="native-content-add"]')).toBeNull();
    expect(container.querySelector('[data-testid="native-node-duplicate"]')).toBeNull();

    clickTestId(container, 'native-enter-shared-edit');
    expect(selectionStore.getStructuredEditScope()?.editMode).toBe('definition');
    expect(editorProjectStore.getSnapshot()!.revision).toBe(revisionBefore);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore);
    expect(container.querySelector('[data-testid="native-content-add"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="native-target-layer-0"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="native-target-layer-1"]')).toBeTruthy();
    // Structure mutation controls stay hidden until a node is selected.
    expect(container.querySelector('[data-testid="native-node-duplicate"]')).toBeNull();
  });
});

describe('issue #1488 add real content to the selected content layer', () => {
  it('adds a real source node to the selected layer of the non-zero author frame', () => {
    const fixture = buildMultiLayerNativeProject();
    const container = mountTree(fixture);
    const framesBefore = JSON.stringify(definitionOf(fixture.project, fixture.animationId).structure!.frames);
    expect(layerIndexes(fixture, 1)).toEqual([0, 1]);
    clickTestId(container, 'native-enter-shared-edit');
    clickTestId(container, 'native-target-layer-1');
    expect(
      container.querySelector('[data-testid="native-target-layer-1"]')!.getAttribute('aria-pressed'),
    ).toBe('true');

    clickTestId(container, 'native-content-add');
    const picker = container.querySelector('[data-testid="native-content-picker"]');
    expect(picker).toBeTruthy();
    expect(picker!.getAttribute('data-native-content-picker')).toBe('add');
    expect(container.querySelector('[data-testid="native-content-picker-target"]')!.textContent)
      .toContain('作者帧 2');
    expect(container.querySelector('[data-testid="native-content-picker-target"]')!.textContent)
      .toContain('上层 2');
    const candidates = container.querySelectorAll<HTMLElement>(
      '[data-testid="native-source-node"]',
    );
    expect(candidates).toHaveLength(2);

    const undoBefore = editorProjectStore.history.getSnapshot().undoCount;
    act(() => candidates[0]!.click());
    expect(container.querySelector('[data-testid="native-content-picker-hint"]')!.textContent)
      .toContain('将添加');
    clickTestId(container, 'native-content-picker-confirm');

    expect(container.querySelector('[data-testid="native-content-picker"]')).toBeNull();
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore + 1);
    const added = definitionFromLive(fixture);
    const frame1 = added.structure!.frames[1]!;
    expect(frame1.layers[1]!.nodes.map((node) => node.id)).toHaveLength(2);
    expect(frame1.layers[1]!.nodes.map((node) => node.drawOrder)).toEqual([0, 1]);
    const addedNode = frame1.layers[1]!.nodes[1]!;
    expect(addedNode).toMatchObject({
      type: 'bitmap',
      authored: 'native',
      assetId: UNUSED_MEDIA_ASSET_ID,
    });
    // Neither the other layer nor the other authored frames were written.
    expect(frame1.layers[0]!.nodes.map((node) => node.id)).toEqual(['frame-1-lower']);
    expect(JSON.stringify(added.structure!.frames[0])).toBe(
      JSON.stringify(JSON.parse(framesBefore)[0]),
    );
    expect(frame1.layers[1]!.nodes[1]!.id).not.toBe('frame-1-upper');

    act(() => {
      expect(editorProjectStore.undo()).toBe(true);
    });
    expect(
      definitionOf(currentProject(), fixture.animationId).structure!.frames[1]!.layers[1]!.nodes,
    ).toHaveLength(1);
    act(() => {
      expect(editorProjectStore.redo()).toBe(true);
    });
    expect(
      definitionOf(currentProject(), fixture.animationId).structure!.frames[1]!.layers[1]!.nodes,
    ).toHaveLength(2);
  });

  it('does not write anything when the picker is cancelled', () => {
    const fixture = buildMultiLayerNativeProject();
    const container = mountTree(fixture);
    clickTestId(container, 'native-enter-shared-edit');
    clickTestId(container, 'native-target-layer-1');
    const projectBefore = JSON.stringify(currentProject());
    const undoBefore = editorProjectStore.history.getSnapshot().undoCount;

    clickTestId(container, 'native-content-add');
    act(() =>
      container
        .querySelectorAll<HTMLElement>('[data-testid="native-source-node"]')[0]!
        .click(),
    );
    clickTestId(container, 'native-content-picker-cancel');

    expect(container.querySelector('[data-testid="native-content-picker"]')).toBeNull();
    expect(JSON.stringify(currentProject())).toBe(projectBefore);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore);
  });

  it('cancels the draft when the author frame switches and never writes', () => {
    const fixture = buildMultiLayerNativeProject();
    const container = mountTree(fixture);
    clickTestId(container, 'native-enter-shared-edit');
    clickTestId(container, 'native-content-add');
    act(() =>
      container
        .querySelectorAll<HTMLElement>('[data-testid="native-source-node"]')[0]!
        .click(),
    );
    const projectBefore = JSON.stringify(currentProject());
    const undoBefore = editorProjectStore.history.getSnapshot().undoCount;
    // The creator moves the internal timeline to another author frame while the
    // draft picker is still open: the draft must be dropped, not retargeted.
    timelineUiStore.setFlaGraphicInternalContext({
      layerId: fixture.layerId,
      animationId: fixture.animationId,
      frameOrdinal: 2,
      exposureFrameOrdinal: 2,
      selectedNodePath: null,
      internalTimeMs: 0,
      fps: 24,
      timelineAuthoringActive: false,
    });
    act(() => {
      mountedRoot!.render(createElement(FlaGraphicStructureTree));
    });

    expect(container.querySelector('[data-testid="native-content-picker"]')).toBeNull();
    expect(JSON.stringify(currentProject())).toBe(projectBefore);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore);
  });
});

describe('issue #1488 replace a selected native leaf from the picker', () => {
  it('replaces the selected leaf with real bound media while keeping its identity', () => {
    const fixture = buildMultiLayerNativeProject();
    const container = mountTree(fixture);
    clickTestId(container, 'native-enter-shared-edit');
    // Select the upper-layer node on frame 1 (two bitmap rows share a label).
    const upperRow = treeItemByLabel(container, '星形.png')[1]!;
    act(() => upperRow.click());
    expect(selectionStore.getSelectedStructuredNodePath()).toEqual(['frame-1-upper']);
    const replaceButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="native-content-replace"]',
    )!;
    expect(replaceButton.disabled).toBe(false);

    clickTestId(container, 'native-content-replace');
    expect(
      container.querySelector('[data-testid="native-content-picker"]')!.getAttribute(
        'data-native-content-picker',
      ),
    ).toBe('replace');
    expect(container.querySelector('[data-testid="native-content-picker-target"]')!.textContent)
      .toContain('作者帧 2');

    // Use the existing media library semantics: pick a real image asset.
    const tab = [...container.querySelectorAll<HTMLElement>('[role="tab"]')].find(
      (candidate) => candidate.textContent?.includes('图片素材'),
    )!;
    act(() => tab.click());
    clickTestId(container, 'native-media-asset-picker-selected');
    const assetButton = container.querySelector<HTMLElement>(
      `[data-testid="native-media-asset-picker-candidates"] [data-asset-id="${ISOLATED_SVG_ASSET_ID}"]`,
    )!;
    expect(assetButton).toBeTruthy();
    act(() => assetButton.click());
    clickTestId(container, 'native-content-picker-confirm');

    const definition = definitionFromLive(fixture);
    const frame1 = definition.structure!.frames[1]!;
    const replacedNode = frame1.layers[1]!.nodes.find(
      (node) => node.id === 'frame-1-upper',
    )!;
    expect(replacedNode).toMatchObject({
      type: 'bitmap',
      id: 'frame-1-upper',
      assetId: ISOLATED_SVG_ASSET_ID,
      localTransform: { a: 1, b: 0, c: 0, d: 1, tx: 20, ty: 15 },
    });
    expect(frame1.layers[0]!.nodes.map((node) => node.id)).toEqual(['frame-1-lower']);
    expect(
      editorProjectStore.getSnapshot()!.project.animations.find(
        (candidate) => candidate.id === fixture.animationId,
      ),
    ).toBeTruthy();

    act(() => {
      expect(editorProjectStore.undo()).toBe(true);
    });
    const restored = definitionOf(currentProject(), fixture.animationId)
      .structure!.frames[1]!.layers[1]!.nodes[0]!;
    expect(restored).toMatchObject({
      id: 'frame-1-upper',
      type: 'bitmap',
      assetId: UNUSED_MEDIA_ASSET_ID,
    });
  });
});
