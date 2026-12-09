// @vitest-environment happy-dom
import { act, createElement, type ComponentType } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  copyNativeGraphicFrame,
  createNativeGraphicDefinitionFromNodes,
  duplicateNativeGraphicDefinitionForInstance,
  insertNativeGraphicExposureFrames,
  insertNativeGraphicKeyframeAt,
  isFlaGraphicDefinition,
  listNativeGraphicExposureFrames,
  removeNativeGraphicExposureFrames,
  type FlaGraphicDefinition,
  type Project,
} from '../../../../src/domain';
import { editorProjectStore } from '../../../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../../../src/renderer/stores/shotStore';
import { selectionStore } from '../../../../src/renderer/stores/selectionStore';
import { layerStore } from '../../../../src/renderer/stores/layerStore';
import { timelineUiStore } from '../../../../src/renderer/features/timeline/timelineUiStore';
import { TimelineDock, type TimelineDockProps } from '../../../../src/renderer/features/timeline/TimelineDock';
import { PendingDialoguePlacementProvider } from '../../../../src/renderer/features/timeline/PendingDialoguePlacement';
import {
  buildSourceGraphicFixture,
  placeGraphicLayer,
  SOURCE_CIRCLE_PATH,
  SOURCE_GRAPHIC_ID,
  SOURCE_RECT_PATH,
} from '../../../helpers/nativeGraphicProject';

vi.mock('../../../../src/renderer/shell/productPreviewAudio', async (importOriginal) => {
  const actual = await importOriginal<
    typeof import('../../../../src/renderer/shell/productPreviewAudio')
  >();
  return {
    ...actual,
    PRODUCT_PREVIEW_AUDIO_SYNC_INTERVAL_MS: 100,
    useProductPreviewAudio: () => ({
      warning: null,
      prepareForPlayback: async () => ({ ready: true, reason: 'ready', waitedMs: 0 }),
      cancelPlaybackImmediately: vi.fn(),
      syncImmediately: vi.fn(),
    }),
  };
});

let idCounter = 0;
function deterministicIds(): () => string {
  return () => {
    idCounter += 1;
    return `95000000-0000-4000-8000-${String(idCounter).padStart(12, '0')}`;
  };
}

function definitionOf(project: Project, animationId: string): FlaGraphicDefinition {
  const definition = project.animations.find((candidate) => candidate.id === animationId);
  if (!definition || !isFlaGraphicDefinition(definition)) {
    throw new Error('native definition is missing');
  }
  return definition;
}

function buildNativeGraphicTwoInstanceFixture() {
  const fixture = buildSourceGraphicFixture();
  const placed = placeGraphicLayer(fixture.project, fixture.shotId, SOURCE_GRAPHIC_ID);
  const created = createNativeGraphicDefinitionFromNodes(placed.project, {
    shotId: fixture.shotId,
    layerId: placed.layerId,
    frameOrdinal: 0,
    nodePaths: [SOURCE_CIRCLE_PATH, SOURCE_RECT_PATH],
    createId: deterministicIds(),
  });
  const placedA = placeGraphicLayer(
    created.project,
    fixture.shotId,
    created.animationId,
    { x: 400, y: 300 },
  );
  const placedB = placeGraphicLayer(
    placedA.project,
    fixture.shotId,
    created.animationId,
    { x: 800, y: 300 },
  );
  // Add a second authored keyframe at ordinal 1 so ordinal 0 is NON-TAIL.
  const copied = copyNativeGraphicFrame(placedB.project, {
    animationId: created.animationId,
    sourceFrameOrdinal: 0,
    createId: deterministicIds(),
  });
  return {
    project: copied.project,
    shotId: fixture.shotId,
    animationId: created.animationId,
    layerAId: placedA.layerId,
    layerBId: placedB.layerId,
  };
}

let mountedRoot: Root | null = null;
let mountedContainer: HTMLDivElement | null = null;

afterEach(() => {
  if (mountedRoot) {
    act(() => {
      mountedRoot!.unmount();
    });
    mountedRoot = null;
  }
  if (mountedContainer) {
    mountedContainer.remove();
    mountedContainer = null;
  }
  timelineUiStore.setFlaGraphicInternalContext(null);
  timelineUiStore.seek(0, 1_000);
  selectionStore.clearTimeSelection();
  selectionStore.clear();
  editorProjectStore.clear();
});

describe('P5-S05 Non-tail native Graphic exposure & keyframe editing (#1601)', () => {
  it('inserts and removes held exposure frames in a NON-TAIL span without duplicating authored content', () => {
    const fixture = buildNativeGraphicTwoInstanceFixture();
    const beforeDef = definitionOf(fixture.project, fixture.animationId);
    expect(beforeDef.structure!.frames.length).toBe(2);
    const frame0NodeIds = beforeDef.structure!.frames[0]!.layers[0]!.nodes.map((n) => n.id);
    const frame1NodeIds = beforeDef.structure!.frames[1]!.layers[0]!.nodes.map((n) => n.id);

    // Insert 2 held frames AFTER non-tail ordinal 0 (so authored keyframe 1 shifts to ordinal 3).
    const inserted = insertNativeGraphicExposureFrames(fixture.project, {
      animationId: fixture.animationId,
      atOrdinal: 0,
      count: 2,
    });
    expect(inserted.addedFrames).toBe(2);
    expect(inserted.authoredOrdinal).toBe(0);
    const afterInsert = definitionOf(inserted.project, fixture.animationId);
    expect(afterInsert.structure!.frames.length).toBe(4);
    expect(afterInsert.structure!.frames[0]!.holdFromOrdinal).toBeUndefined();
    expect(afterInsert.structure!.frames[1]!.holdFromOrdinal).toBe(0);
    expect(afterInsert.structure!.frames[1]!.layers).toHaveLength(0);
    expect(afterInsert.structure!.frames[2]!.holdFromOrdinal).toBe(0);
    expect(afterInsert.structure!.frames[2]!.layers).toHaveLength(0);
    // Former keyframe 1 shifted cleanly to ordinal 3 with identical authored node IDs.
    expect(afterInsert.structure!.frames[3]!.holdFromOrdinal).toBeUndefined();
    expect(afterInsert.structure!.frames[3]!.layers[0]!.nodes.map((n) => n.id)).toEqual(
      frame1NodeIds,
    );
    expect(afterInsert.structure!.frames[0]!.layers[0]!.nodes.map((n) => n.id)).toEqual(
      frame0NodeIds,
    );

    // Refuses silent deletion of authored keyframe at ordinal 0 by default.
    expect(() =>
      removeNativeGraphicExposureFrames(inserted.project, {
        animationId: fixture.animationId,
        startOrdinal: 0,
        count: 1,
      }),
    ).toThrow(/作者关键帧/);

    // Removes 1 held cell in the middle (ordinal 1), shifting ordinal 3 -> ordinal 2.
    const removed = removeNativeGraphicExposureFrames(inserted.project, {
      animationId: fixture.animationId,
      startOrdinal: 1,
      count: 1,
    });
    expect(removed.removedFrames).toBe(1);
    const afterRemove = definitionOf(removed.project, fixture.animationId);
    expect(afterRemove.structure!.frames.length).toBe(3);
    expect(afterRemove.structure!.frames[1]!.holdFromOrdinal).toBe(0);
    expect(afterRemove.structure!.frames[2]!.holdFromOrdinal).toBeUndefined();
    expect(afterRemove.structure!.frames[2]!.layers[0]!.nodes.map((n) => n.id)).toEqual(
      frame1NodeIds,
    );
  });

  it('distinguishes copy keyframe (independent node IDs) from held exposure, and isolates independent copies from shared definitions', () => {
    const fixture = buildNativeGraphicTwoInstanceFixture();
    // Extend non-tail span at ordinal 0 by 2 held frames -> [A0, H0, H0, A1]
    const withHold = insertNativeGraphicExposureFrames(fixture.project, {
      animationId: fixture.animationId,
      atOrdinal: 0,
      count: 2,
    }).project;

    // Convert held cell ordinal 1 into an independent copy keyframe -> [A0, A1_copy, H1, A2]
    const converted = insertNativeGraphicKeyframeAt(withHold, {
      animationId: fixture.animationId,
      atOrdinal: 1,
      mode: 'copy',
      createId: deterministicIds(),
    });
    expect(converted.frameOrdinal).toBe(1);
    const defAfterCopy = definitionOf(converted.project, fixture.animationId);
    const f0Ids = defAfterCopy.structure!.frames[0]!.layers[0]!.nodes.map((n) => n.id);
    const f1Ids = defAfterCopy.structure!.frames[1]!.layers[0]!.nodes.map((n) => n.id);
    expect(f1Ids.length).toBe(f0Ids.length);
    // Independent node IDs (NOT shared reference).
    expect(f1Ids).not.toEqual(f0Ids);
    // Subsequent held cell at ordinal 2 now holds from the new authored keyframe 1.
    expect(defAfterCopy.structure!.frames[2]!.holdFromOrdinal).toBe(1);

    // Shared editing: both layerA and layerB still point to the same animationId.
    const shotShared = converted.project.shots.find((s) => s.id === fixture.shotId)!;
    const layerA = shotShared.layers.find((l) => l.id === fixture.layerAId)!;
    const layerB = shotShared.layers.find((l) => l.id === fixture.layerBId)!;
    expect(layerA.source.kind === 'animation' && layerA.source.animationId).toBe(fixture.animationId);
    expect(layerB.source.kind === 'animation' && layerB.source.animationId).toBe(fixture.animationId);

    // Independent copy: duplicate for layerB, then edit layerB's copy — layerA's definition stays untouched.
    const dup = duplicateNativeGraphicDefinitionForInstance(converted.project, {
      shotId: fixture.shotId,
      layerId: fixture.layerBId,
      animationId: fixture.animationId,
      createId: deterministicIds(),
    });
    const editedB = insertNativeGraphicExposureFrames(dup.project, {
      animationId: dup.animationId,
      atOrdinal: 0,
      count: 3,
    }).project;
    expect(definitionOf(editedB, fixture.animationId).structure!.frames.length).toBe(4);
    expect(definitionOf(editedB, dup.animationId).structure!.frames.length).toBe(7);
  });
});

describe('P5-S05 TimelineDock mutually-exclusive Graphic workspace & History (#1601)', () => {
  it('switches TimelineDock mutually exclusively into Graphic internal workspace, supports F5/Undo/Redo, and never mutates main shot playhead', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const fixture = buildNativeGraphicTwoInstanceFixture();
    editorProjectStore.open('F:/tmp/p5-s05', fixture.project);
    shotStore.select(fixture.shotId);
    const shotDuration = fixture.project.shots.find((s) => s.id === fixture.shotId)!.durationMs;
    timelineUiStore.seek(750, shotDuration);
    timelineUiStore.setExpanded(true);

    timelineUiStore.setFlaGraphicInternalContext({
      sessionKey: 's05-test',
      layerId: fixture.layerAId,
      animationId: fixture.animationId,
      frameOrdinal: 0,
      exposureFrameOrdinal: 0,
      selectedNodePath: null,
      internalTimeMs: 0,
      fps: 24,
      timelineAuthoringActive: false,
      suspended: false,
    });

    mountedContainer = document.createElement('div');
    document.body.appendChild(mountedContainer);
    mountedRoot = createRoot(mountedContainer);

    act(() => {
      mountedRoot!.render(
        createElement(
          PendingDialoguePlacementProvider,
          null,
          createElement(TimelineDock as ComponentType<TimelineDockProps>, {
            docked: true,
            presentation: 'desktop',
            panelVisible: true,
          }),
        ),
      );
    });

    // Mutually exclusive: Graphic workspace is shown, main shot lanes & playhead are hidden.
    const workspace = mountedContainer.querySelector<HTMLElement>(
      '[data-testid="graphic-internal-timeline-workspace"]',
    );
    expect(workspace).not.toBeNull();
    expect(mountedContainer.querySelector('[data-testid="timeline-lanes"]')).toBeNull();
    expect(mountedContainer.querySelector('[data-testid="timeline-playhead"]')).toBeNull();

    // Pressing F5 inserts 1 exposure frame after ordinal 0 in 1 History step.
    act(() => {
      workspace!.dispatchEvent(new KeyboardEvent('keydown', { key: 'F5', bubbles: true }));
    });
    const afterDef = definitionOf(editorProjectStore.getSnapshot()!.project, fixture.animationId);
    expect(listNativeGraphicExposureFrames(afterDef).length).toBe(3);

    // Main shot playhead stayed strictly at 750ms!
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(750);

    // Single Undo restores original 2 frames (and no extra history entries were created); Redo re-applies 3 frames.
    let undone = false;
    act(() => {
      undone = editorProjectStore.undo();
    });
    expect(undone).toBe(true);
    expect(editorProjectStore.undo()).toBe(false);
    expect(
      listNativeGraphicExposureFrames(
        definitionOf(editorProjectStore.getSnapshot()!.project, fixture.animationId),
      ).length,
    ).toBe(2);
    act(() => {
      expect(editorProjectStore.redo()).toBe(true);
    });
    expect(
      listNativeGraphicExposureFrames(
        definitionOf(editorProjectStore.getSnapshot()!.project, fixture.animationId),
      ).length,
    ).toBe(3);

    // Exiting restores main shot timeline lanes & preserves main shot playhead 750ms.
    const exitBtn = mountedContainer.querySelector<HTMLButtonElement>(
      '[data-testid="graphic-timeline-exit"]',
    );
    expect(exitBtn).not.toBeNull();
    act(() => {
      exitBtn!.click();
    });
    expect(
      mountedContainer.querySelector('[data-testid="graphic-internal-timeline-workspace"]'),
    ).toBeNull();
    expect(mountedContainer.querySelector('[data-testid="timeline-lanes"]')).not.toBeNull();
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(750);
  });

  it('exposes layerStore non-tail exposure and keyframe methods with 1 History entry each', () => {
    const fixture = buildNativeGraphicTwoInstanceFixture();
    editorProjectStore.open('F:/tmp/p5-s05-store', fixture.project);
    shotStore.select(fixture.shotId);

    const added = layerStore.insertNativeGraphicExposureFrames(fixture.animationId, 0, 2);
    expect(added).toBe(2);
    const copiedOrdinal = layerStore.insertNativeGraphicKeyframeAt(fixture.animationId, 1, 'copy');
    expect(copiedOrdinal).toBe(1);
    const removed = layerStore.removeNativeGraphicExposureFrames(fixture.animationId, 2, 1);
    expect(removed).toBe(1);

    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.undo()).toBe(false);
    expect(
      definitionOf(editorProjectStore.getSnapshot()!.project, fixture.animationId).structure!.frames
        .length,
    ).toBe(2);
  });
});
