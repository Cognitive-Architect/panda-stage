// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  compactInstanceDrawings,
  resolveInstanceDrawings,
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
import { TimelineDock } from '../../../../src/renderer/features/timeline/TimelineDock';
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
  vi.restoreAllMocks();
  timelineUiStore.setFlaGraphicInternalContext(null);
  timelineUiStore.seek(0, 1_000);
  selectionStore.clearTimeSelection();
  selectionStore.clear();
  editorProjectStore.clear();
});

function openGraphicTimeline(fixture: ReturnType<typeof buildNativeGraphicTwoInstanceFixture>) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  editorProjectStore.open('F:/tmp/p5-s05-graphic-session', fixture.project);
  shotStore.select(fixture.shotId);
  timelineUiStore.seek(750, fixture.project.shots[0]!.durationMs);
  timelineUiStore.setExpanded(true);
  const context = {
    sessionKey: 'graphic-session-a',
    layerId: fixture.layerAId,
    animationId: fixture.animationId,
    frameOrdinal: 0,
    exposureFrameOrdinal: 0,
    selectedNodePath: null,
    fps: 24,
    suspended: false,
  };
  timelineUiStore.setFlaGraphicInternalContext(context);
  const container = document.createElement('div');
  document.body.appendChild(container);
  mountedContainer = container;
  mountedRoot = createRoot(container);
  const render = (panelVisible = true) => act(() => {
    mountedRoot!.render(
      createElement(
        PendingDialoguePlacementProvider,
        null,
        createElement(TimelineDock, {
          panelVisible,
        }),
      ),
    );
  });
  render();
  const button = (id: string) => {
    const found = container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
    if (!found) throw new Error(`Missing Graphic timeline button: ${id}`);
    return found;
  };
  const clickCell = (ordinal: number) => {
    act(() => container.querySelector<HTMLButtonElement>(
      `[data-testid="graphic-exposure-cell"][data-ordinal="${ordinal}"]`,
    )!.click());
  };
  return { button, context, clickCell, render, container };
}

describe('P5-S05 Non-tail native Graphic exposure & keyframe editing (#1601)', () => {
  it('retains the other instance drawing when the original slot moves and its first exposure is deleted', () => {
    const fixture = buildNativeGraphicTwoInstanceFixture();
    const { animationId, layerAId, layerBId, project } = fixture;
    const definition = definitionOf(project, animationId);
    const [path, drawing] = Object.entries(definition.flaGraphicSharedShapeOverrides!['0']!)[0]!;
    const second = Object.keys(definition.flaGraphicSharedShapeOverrides!['1']!)[0]!;
    const layer = (p: Project, id = layerAId) => p.shots[0]!.layers.find(l => l.id === id)!;
    layer(project).flaGraphicInstanceShapeOverrides = compactInstanceDrawings({
      '0': { [path]: drawing }, '1': { [second]: drawing },
    });
    const inserted = insertNativeGraphicExposureFrames(project, { animationId, atOrdinal: 0, count: 2 }).project;
    const read = (p: Project) => resolveInstanceDrawings(layer(p).flaGraphicInstanceShapeOverrides);
    expect(Object.keys(read(inserted)!)).toEqual(['0', '3']);
    const removed = removeNativeGraphicExposureFrames(inserted, {
      animationId, startOrdinal: 0, count: 3, allowDeleteAuthoredKeyframes: true,
    }).project;
    expect(read(removed)).toEqual({ '0': { [second]: drawing } });
    expect(layer(removed, layerBId).flaGraphicInstanceShapeOverrides).toBeUndefined();
    expect(Object.keys(read(project)!)).toEqual(['0', '1']);
  });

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
          createElement(TimelineDock, {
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

  it('deletes only an explicitly selected authored cell, keeps later aliases and instance edits, and protects the last frame (#1636 R08)', () => {
    const base = buildNativeGraphicTwoInstanceFixture();
    const project = insertNativeGraphicExposureFrames(base.project, {
      animationId: base.animationId,
      atOrdinal: 0,
      count: 1,
    }).project;
    const definition = definitionOf(project, base.animationId);
    const promotedNode = definition.structure!.frames[0]!.layers[0]!.nodes[0]!;
    const keptNode = definition.structure!.frames[2]!.layers[0]!.nodes[0]!;
    definition.structure!.nodeIdentityAliases = {
      'frame:0': { [promotedNode.id]: 'promoted-node' },
      'frame:2': { [keptNode.id]: 'kept-node' },
    };
    const instance = project.shots[0]!.layers.find((layer) => layer.id === base.layerAId)!;
    const transform = { ...keptNode.localTransform, tx: 23 };
    const nodePath = JSON.stringify([keptNode.id]);
    const promotedPath = JSON.stringify([promotedNode.id]);
    const promotedTransform = { ...promotedNode.localTransform, tx: 35 };
    instance.flaGraphicInstanceTransformOverrides = {
      '0': { [promotedPath]: promotedTransform },
      '2': { [nodePath]: transform },
    };
    const { button, clickCell } = openGraphicTimeline({ ...base, project });
    const editedProject = () => editorProjectStore.getSnapshot()!.project;
    const definitionNow = () => definitionOf(editedProject(), base.animationId);
    const deleteKeyframe = () => button('graphic-delete-authored-keyframe-btn');
    const shorten = () => button('graphic-remove-exposure-btn');

    expect(shorten().disabled).toBe(true);
    clickCell(1);
    expect(deleteKeyframe().disabled).toBe(true);
    expect(shorten().disabled).toBe(false);
    act(() => deleteKeyframe().click());
    expect(editorProjectStore.undo()).toBe(false);
    act(() => shorten().click());
    expect(listNativeGraphicExposureFrames(definitionNow())).toHaveLength(2);
    expect(definitionNow().structure!.frames[0]!.layers[0]!.nodes[0]!.id).toBe(promotedNode.id);
    act(() => { expect(editorProjectStore.undo()).toBe(true); });

    // Delete the FIRST authored cell explicitly. Its held continuation survives;
    // the distinct authored drawing previously stored at ordinal 2 moves to 1.
    clickCell(0);
    const beforeDeleteRevision = editorProjectStore.getSnapshot()!.revision;
    act(() => deleteKeyframe().click());
    expect(editorProjectStore.getSnapshot()!.revision).toBe(beforeDeleteRevision + 1);
    expect(listNativeGraphicExposureFrames(definitionNow())).toMatchObject([
      { ordinal: 0, authoredOrdinal: 0 },
      { ordinal: 1, authoredOrdinal: 1 },
    ]);
    expect(definitionNow().structure!.frames[1]!.layers[0]!.nodes[0]!.id).toBe(keptNode.id);
    expect(definitionNow().structure!.nodeIdentityAliases).toEqual({
      'frame:0': { [promotedNode.id]: 'promoted-node' },
      'frame:1': { [keptNode.id]: 'kept-node' },
    });
    expect(editedProject().shots[0]!.layers.find((layer) => layer.id === base.layerAId)!
      .flaGraphicInstanceTransformOverrides).toEqual({
      '0': { [promotedPath]: promotedTransform },
      '1': { [nodePath]: transform },
    });
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(750);

    act(() => { expect(editorProjectStore.undo()).toBe(true); });
    expect(editorProjectStore.undo()).toBe(false);
    expect(listNativeGraphicExposureFrames(definitionNow())).toHaveLength(3);
    act(() => { expect(editorProjectStore.redo()).toBe(true); });

    clickCell(1);
    act(() => deleteKeyframe().click());
    expect(deleteKeyframe().disabled).toBe(true);
    const lastFrame = editedProject();
    act(() => deleteKeyframe().click());
    expect(editedProject()).toBe(lastFrame);
    expect(listNativeGraphicExposureFrames(definitionNow())).toHaveLength(1);
    expect(timelineUiStore.getSnapshot().flaGraphicInternalContext).toMatchObject({
      exposureFrameOrdinal: 0,
      frameOrdinal: 0,
      internalTimeMs: 0,
    });
  });

  it('stops Graphic preview on same-layer session change, target switch, suspension and exit without changing main time (#1636 R09)', () => {
    const fixture = buildNativeGraphicTwoInstanceFixture();
    const { button, context, render, container } = openGraphicTimeline(fixture);
    const pending = new Map<number, FrameRequestCallback>();
    let nextRequestId = 0;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      nextRequestId += 1;
      pending.set(nextRequestId, callback);
      return nextRequestId;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      pending.delete(id);
    });
    vi.spyOn(performance, 'now').mockReturnValue(1_000);

    const play = () => button('graphic-internal-play-toggle');
    const start = () => {
      act(() => play().click());
      expect(play().getAttribute('aria-pressed')).toBe('true');
      expect(pending.size).toBe(1);
      return pending.get(nextRequestId)!;
    };
    const setContext = (next: Parameters<typeof timelineUiStore.setFlaGraphicInternalContext>[0]) =>
      act(() => timelineUiStore.setFlaGraphicInternalContext(next));

    const firstFrame = start();
    // Advance the real preview, then deliberately retain a scheduled callback to
    // model a stale browser frame after React has disposed the old session.
    pending.delete(nextRequestId);
    act(() => firstFrame(1_050));
    expect(timelineUiStore.getSnapshot().flaGraphicInternalContext!.exposureFrameOrdinal).toBe(1);
    const stale = pending.get(nextRequestId)!;

    setContext({ ...context, sessionKey: 'graphic-session-a-reopened' });
    expect(play().getAttribute('aria-pressed')).toBe('false');
    expect(pending.size).toBe(0);
    act(() => stale(1_050));
    expect(timelineUiStore.getSnapshot().flaGraphicInternalContext!.exposureFrameOrdinal).toBe(0);
    expect(pending.size).toBe(0);

    start();
    const branchB = { ...context, sessionKey: 'graphic-session-b', layerId: fixture.layerBId };
    setContext(branchB);
    expect(play().getAttribute('aria-pressed')).toBe('false');
    expect(pending.size).toBe(0);

    const frameB = start();
    pending.delete(nextRequestId);
    act(() => frameB(1_050));
    const beforeSuspend = timelineUiStore.getSnapshot().flaGraphicInternalContext!;
    expect(beforeSuspend).toMatchObject({ exposureFrameOrdinal: 1, internalTimeMs: 42 });
    const lastFrame = pending.get(nextRequestId)!;
    setContext({ ...beforeSuspend, suspended: true });
    expect(pending.size).toBe(0);
    setContext(beforeSuspend);
    expect(play().getAttribute('aria-pressed')).toBe('false');
    act(() => lastFrame(1_100));
    expect(timelineUiStore.getSnapshot().flaGraphicInternalContext!.internalTimeMs).toBe(42);
    expect(pending.size).toBe(0);

    start();
    render(false);
    expect(container.querySelector('[data-testid="graphic-internal-timeline-workspace"]')).toBeNull();
    expect(pending.size).toBe(0);
    render(true);
    expect(play().getAttribute('aria-pressed')).toBe('false');

    start();
    act(() => button('graphic-timeline-exit').click());
    expect(pending.size).toBe(0);
    expect(timelineUiStore.getSnapshot().flaGraphicInternalContext).toBeNull();
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(750);
    expect(editorProjectStore.undo()).toBe(false);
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
