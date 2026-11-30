// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import {
  FlaGraphicDefinitionSchema,
  ProjectSchema,
  type FlaGraphicDefinition,
  type Project,
} from '../../src/domain';
import { FlaGraphicStructureTree } from '../../src/renderer/features/properties/FlaGraphicStructureTree';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import {
  ISOLATED_SVG_ASSET_ID,
  UNUSED_MEDIA_ASSET_ID,
} from '../helpers/nativeGraphicProject';
import {
  PROJECT_ROOT,
  buildMultiLayerNativeProject,
  definitionOf,
  type FrameFixture,
} from '../helpers/nativeFrameTargetFixtures';

/**
 * Issue #1510 U7 — a source Definition frame can hold more than 120 valid
 * candidates. The picker pages through every candidate in batches of 120, keeps
 * the current page/selection consistent when the source or frame changes, and
 * hands the exact definition/frame/node path to the real write service.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SOURCE_GRAPHIC_ID = '70000000-0000-4000-8000-0000000000f1';
const CANDIDATE_COUNT = 121;
const PAGE_SIZE = 120;
const FPS = 24;
const FRAME_DURATION_MS = 1_000 / FPS;

let mountedRoot: Root | null = null;
let mountedContainer: HTMLDivElement | null = null;

function sourceNode(index: number) {
  const isolated = index === CANDIDATE_COUNT - 1;
  return {
    type: 'bitmap' as const,
    id: `source-${String(index).padStart(3, '0')}`,
    authored: 'native' as const,
    drawOrder: index,
    // A unique authored X makes the exact delivered node path observable.
    localTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 2, ty: 0 },
    bitmapRef: isolated ? 'isolated-shape.svg' : '星形.png',
    assetId: isolated ? ISOLATED_SVG_ASSET_ID : UNUSED_MEDIA_ASSET_ID,
  };
}

function frameRecord(ordinal: number) {
  return {
    ordinal,
    sourceFrameIndex: ordinal,
    sourceViewport: { x: 0, y: 0, width: 40, height: 30 },
    offset: { x: 0, y: 0 },
    startMs: ordinal * FRAME_DURATION_MS,
    durationMs: FRAME_DURATION_MS,
    createdBySequenceImport: false,
  };
}

/**
 * Fixture with one extra source Definition: frame 0 exposes two candidates and
 * frame 1 exposes 121 candidates, so both frame switching and paging are real.
 */
function buildPaginatedSourceProject(): FrameFixture {
  const fixture = buildMultiLayerNativeProject();
  const definition: FlaGraphicDefinition = FlaGraphicDefinitionSchema.parse({
    id: SOURCE_GRAPHIC_ID,
    name: '候选来源元件',
    kind: 'fla-graphic',
    source: {
      origin: 'native',
      targetKind: 'graphic-symbol',
      targetName: '候选来源元件',
      startFrameIndex: 0,
      endFrameIndex: 1,
      sourceFps: FPS,
      canvas: { width: 40, height: 30 },
      anchor: { x: 0, y: 0 },
      documentCanvas: { width: 40, height: 30 },
    },
    durationMs: 2 * FRAME_DURATION_MS,
    frames: [frameRecord(0), frameRecord(1)],
    structure: {
      version: 1,
      frames: [
        {
          ordinal: 0,
          layers: [
            {
              name: '来源帧 1',
              nodes: [
                { ...sourceNode(0), id: 'frame-0-source-a', drawOrder: 0 },
                { ...sourceNode(1), id: 'frame-0-source-b', drawOrder: 1 },
              ],
            },
          ],
        },
        {
          ordinal: 1,
          layers: [
            {
              name: '来源帧 2',
              nodes: Array.from({ length: CANDIDATE_COUNT }, (_unused, index) =>
                sourceNode(index),
              ),
            },
          ],
        },
      ],
    },
  });
  const project: Project = ProjectSchema.parse({
    ...fixture.project,
    animations: [...fixture.project.animations, definition],
  });
  return {
    ...fixture,
    project,
    definition: definitionOf(project, fixture.animationId),
  };
}

function mount(fixture: FrameFixture): HTMLDivElement {
  editorProjectStore.open(PROJECT_ROOT, fixture.project);
  shotStore.select(fixture.shotId);
  selectionStore.selectExplicit(fixture.layerId);
  timelineUiStore.setFlaGraphicInternalContext({
    layerId: fixture.layerId,
    animationId: fixture.animationId,
    frameOrdinal: 1,
    exposureFrameOrdinal: 1,
    selectedNodePath: null,
    internalTimeMs: 0,
    fps: 24,
    timelineAuthoringActive: false,
  });
  mountedContainer = document.createElement('div');
  document.body.append(mountedContainer);
  mountedRoot = createRoot(mountedContainer);
  act(() => {
    mountedRoot!.render(createElement(FlaGraphicStructureTree));
  });
  return mountedContainer;
}

function clickTestId(container: HTMLElement, testId: string): void {
  const element = container.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  expect(element, `missing [data-testid="${testId}"]`).toBeTruthy();
  act(() => element!.click());
}

function nodeButtons(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>('[data-testid="native-source-node"]')];
}

function pageText(container: HTMLElement): string | null {
  return (
    container.querySelector('[data-testid="native-source-node-page"]')?.textContent ?? null
  );
}

function treeItemByLabel(container: HTMLElement, label: string): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>('[role="treeitem"]')].filter(
    (candidate) => candidate.getAttribute('aria-label') === label,
  );
}

function liveFrame(fixture: FrameFixture, ordinal = 1) {
  const snapshot = editorProjectStore.getSnapshot();
  expect(snapshot).not.toBeNull();
  return definitionOf(snapshot!.project, fixture.animationId).structure!.frames.find(
    (frame) => frame.ordinal === ordinal,
  )!;
}

function openPaginatedSource(
  container: HTMLElement,
  mode: 'add' | 'replace' = 'add',
): void {
  clickTestId(
    container,
    mode === 'add' ? 'native-content-add' : 'native-content-replace',
  );
  clickTestId(container, `native-source-definition-${SOURCE_GRAPHIC_ID}`);
}

function goToSecondPage(container: HTMLElement): void {
  clickTestId(container, 'native-source-node-next');
  expect(pageText(container)).toBe('2 / 2');
  expect(nodeButtons(container)).toHaveLength(CANDIDATE_COUNT - PAGE_SIZE);
}

function selectLastCandidate(container: HTMLElement): void {
  act(() => nodeButtons(container)[0]!.click());
  expect(
    container.querySelector('[data-testid="native-content-picker-hint"]')!.textContent,
  ).toContain('将添加');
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

describe('issue #1510 U7 native source candidate paging', () => {
  it('reaches candidate 121 and adds its exact node path to the target layer', () => {
    const fixture = buildPaginatedSourceProject();
    const container = mount(fixture);
    clickTestId(container, 'native-enter-shared-edit');
    clickTestId(container, 'native-target-layer-1');
    clickTestId(container, 'native-content-add');
    // The small default candidate set keeps the pre-#1510 flat behavior.
    expect(nodeButtons(container)).toHaveLength(2);
    expect(container.querySelector('[data-testid="native-source-node-next"]')).toBeNull();

    clickTestId(container, `native-source-definition-${SOURCE_GRAPHIC_ID}`);
    expect(nodeButtons(container)).toHaveLength(PAGE_SIZE);
    expect(pageText(container)).toBe('1 / 2');
    expect(
      container.querySelector<HTMLButtonElement>(
        '[data-testid="native-source-node-previous"]',
      )!.disabled,
    ).toBe(true);

    // Paging across sources/frames keeps the page and selection consistent.
    goToSecondPage(container);
    selectLastCandidate(container);
    clickTestId(container, 'native-source-frame-0');
    expect(pageText(container)).toBeNull();
    expect(nodeButtons(container)).toHaveLength(2);
    expect(
      container.querySelector<HTMLButtonElement>(
        '[data-testid="native-content-picker-confirm"]',
      )!.disabled,
    ).toBe(true);
    clickTestId(container, `native-source-definition-${fixture.animationId}`);
    expect(pageText(container)).toBeNull();
    expect(nodeButtons(container)).toHaveLength(2);
    clickTestId(container, `native-source-definition-${SOURCE_GRAPHIC_ID}`);
    // The previously selected source frame 0 still exposes only two candidates.
    expect(pageText(container)).toBeNull();
    expect(nodeButtons(container)).toHaveLength(2);
    // Returning to the 121-candidate frame starts again from page 1, unselected.
    clickTestId(container, 'native-source-frame-1');
    expect(pageText(container)).toBe('1 / 2');
    expect(nodeButtons(container)).toHaveLength(PAGE_SIZE);
    expect(
      container.querySelector<HTMLButtonElement>(
        '[data-testid="native-content-picker-confirm"]',
      )!.disabled,
    ).toBe(true);

    goToSecondPage(container);
    expect(nodeButtons(container)[0]!.textContent).toContain('isolated-shape.svg');
    selectLastCandidate(container);
    const undoBefore = editorProjectStore.history.getSnapshot().undoCount;
    clickTestId(container, 'native-content-picker-confirm');

    expect(container.querySelector('[data-testid="native-content-picker"]')).toBeNull();
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore + 1);
    const targetFrame = liveFrame(fixture);
    const targetLayer = targetFrame.layers[1]!;
    expect(targetLayer.nodes).toHaveLength(2);
    expect(targetLayer.nodes[0]!.id).toBe('frame-1-upper');
    const added = targetLayer.nodes[1]!;
    // Asset and unique authored X prove the 121st source node path was delivered.
    expect(added).toMatchObject({
      type: 'bitmap',
      authored: 'native',
      assetId: ISOLATED_SVG_ASSET_ID,
      localTransform: { a: 1, b: 0, c: 0, d: 1, tx: 240, ty: 0 },
    });
    expect(targetFrame.layers[0]!.nodes.map((node) => node.id)).toEqual([
      'frame-1-lower',
    ]);
    // Undo still removes exactly that one added node.
    act(() => {
      expect(editorProjectStore.undo()).toBe(true);
    });
    expect(liveFrame(fixture).layers[1]!.nodes).toHaveLength(1);
  });

  it('delivers the 121st node path through the replace entry as well', () => {
    const fixture = buildPaginatedSourceProject();
    const container = mount(fixture);
    clickTestId(container, 'native-enter-shared-edit');
    const upperRow = treeItemByLabel(container, '星形.png')[1]!;
    act(() => upperRow.click());
    openPaginatedSource(container, 'replace');
    expect(pageText(container)).toBe('1 / 2');
    goToSecondPage(container);
    act(() => nodeButtons(container)[0]!.click());
    expect(
      container.querySelector('[data-testid="native-content-picker-hint"]')!.textContent,
    ).toContain('将替换');
    clickTestId(container, 'native-content-picker-confirm');

    const targetFrame = liveFrame(fixture);
    const replaced = targetFrame.layers[1]!.nodes[0]!;
    expect(replaced.id).toBe('frame-1-upper');
    expect(replaced).toMatchObject({
      type: 'bitmap',
      id: 'frame-1-upper',
      assetId: ISOLATED_SVG_ASSET_ID,
      localTransform: { a: 1, b: 0, c: 0, d: 1, tx: 20, ty: 15 },
    });
    expect(targetFrame.layers[0]!.nodes).toEqual([
      expect.objectContaining({ id: 'frame-1-lower' }),
    ]);

    act(() => {
      expect(editorProjectStore.undo()).toBe(true);
    });
    expect(liveFrame(fixture).layers[1]!.nodes[0]).toMatchObject({
      id: 'frame-1-upper',
      assetId: UNUSED_MEDIA_ASSET_ID,
    });
  });

  it('keeps cancellation on a paged source free of project or History changes', () => {
    const fixture = buildPaginatedSourceProject();
    const container = mount(fixture);
    clickTestId(container, 'native-enter-shared-edit');
    clickTestId(container, 'native-content-add');
    openPaginatedSource(container);
    goToSecondPage(container);
    selectLastCandidate(container);

    const projectBefore = JSON.stringify(editorProjectStore.getSnapshot()!.project);
    const revisionBefore = editorProjectStore.getSnapshot()!.revision;
    const undoBefore = editorProjectStore.history.getSnapshot().undoCount;
    clickTestId(container, 'native-content-picker-cancel');
    expect(container.querySelector('[data-testid="native-content-picker"]')).toBeNull();
    expect(JSON.stringify(editorProjectStore.getSnapshot()!.project)).toBe(projectBefore);
    expect(editorProjectStore.getSnapshot()!.revision).toBe(revisionBefore);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore);
  });
});
