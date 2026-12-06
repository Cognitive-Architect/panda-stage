// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyDiscretePropertyKeyMove,
  copyDiscretePropertyKeys,
  deleteDiscretePropertyKeys,
  discretePropertyKeyId,
  insertDiscretePropertyKeyAtTime,
  LayerMotionService,
  pasteDiscretePropertyKeys,
  planDiscretePropertyKeyMove,
  planDiscretePropertyKeyScale,
  setDiscretePropertyKeysEasing,
  setDiscretePropertyKeysValue,
  type DiscretePropertyKeyRef,
  type Project,
} from '../../../../src/domain';
import {
  clearDopeSheetClipboard,
  commitDiscreteKeyDelete,
  commitDiscreteKeyMove,
  commitPasteDiscreteKeys,
  copySelectedDiscreteKeys,
} from '../../../../src/renderer/features/timeline/dopeSheetEditing';
import {
  expandLayerSummaryKeyToLeafRefs,
  partitionSelectedPropertyKeysByVisibility,
  resolveSummaryKeySelectionState,
} from '../../../../src/renderer/features/timeline/dopeSheetSelection';
import { PendingDialoguePlacementProvider } from '../../../../src/renderer/features/timeline/PendingDialoguePlacement';
import { TimelineDock } from '../../../../src/renderer/features/timeline/TimelineDock';
import { timelineUiStore } from '../../../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore } from '../../../../src/renderer/stores/EditorProjectStore';
import {
  selectionStore,
  timelineTimeSelectionKey,
} from '../../../../src/renderer/stores/selectionStore';
import { shotStore } from '../../../../src/renderer/stores/shotStore';
import { buildProject, IDS } from '../../domain/testProject';

vi.mock('../../../../src/renderer/shell/productPreviewAudio', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/renderer/shell/productPreviewAudio')>();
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

const LAYER_B_ID = '00000000-0000-4000-8000-0000000000bb';

function buildTwoAnimatedImageLayersProject(): Project {
  let project = buildProject();
  const shot0 = project.shots[0]!;
  const layerA = shot0.layers.find((l) => l.id === IDS.layerAsset)!;
  layerA.cameraSpace = 'screen';
  shot0.layers.push({
    ...structuredClone(layerA),
    id: LAYER_B_ID,
    name: '道具B',
    zIndex: layerA.zIndex + 1,
    cameraSpace: 'screen',
  });
  const motion = new LayerMotionService();
  // Layer A: keys at 0, 42, 83, 500 on offsetX & offsetY
  project = motion.applyKeys(
    project,
    { shotId: IDS.shot, layerId: IDS.layerAsset, timeMs: 42 },
    { 'transform.offsetX': 10, 'transform.offsetY': 20 },
  );
  project = motion.applyKeys(
    project,
    { shotId: IDS.shot, layerId: IDS.layerAsset, timeMs: 83 },
    { 'transform.offsetX': 25, 'transform.offsetY': 40 },
  );
  project = motion.applyKeys(
    project,
    { shotId: IDS.shot, layerId: IDS.layerAsset, timeMs: 500 },
    { 'transform.offsetX': 100, 'transform.offsetY': 80 },
  );
  // Layer B: keys at 0, 500, 1000 on rotationDeg
  project = motion.applyKeys(
    project,
    { shotId: IDS.shot, layerId: LAYER_B_ID, timeMs: 500 },
    { 'transform.rotationDeg': 30 },
  );
  project = motion.applyKeys(
    project,
    { shotId: IDS.shot, layerId: LAYER_B_ID, timeMs: 1_000 },
    { 'transform.rotationDeg': 90 },
  );
  return project;
}

afterEach(() => {
  clearDopeSheetClipboard();
  selectionStore.clearTimeSelection();
  selectionStore.clear();
  timelineUiStore.resetForShot();
  timelineUiStore.setTrackFilter('all');
  editorProjectStore.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('P5-S02 DiscretePropertyKeyService domain contracts (#1598)', () => {
  it('moves selected X on layerA and rotation on layerB together without moving unselected Y at the same frame', () => {
    const project = buildTwoAnimatedImageLayersProject();
    const keys: DiscretePropertyKeyRef[] = [
      {
        layerId: IDS.layerAsset,
        target: { kind: 'layer', layerId: IDS.layerAsset },
        property: 'transform.offsetX',
        timeMs: 500,
      },
      {
        layerId: LAYER_B_ID,
        target: { kind: 'layer', layerId: LAYER_B_ID },
        property: 'transform.rotationDeg',
        timeMs: 500,
      },
    ];

    const plan = planDiscretePropertyKeyMove(project, {
      shotId: IDS.shot,
      keys,
      deltaFrames: 2, // 500ms (F12) -> F14 = 583ms
    });
    expect(plan.changed).toBe(true);
    const { project: next, remappedKeys } = applyDiscretePropertyKeyMove(project, plan);
    expect(remappedKeys.map((k) => k.timeMs)).toEqual([583, 583]);

    const shot = next.shots[0]!;
    const layerA = shot.layers.find((l) => l.id === IDS.layerAsset)!;
    const xTimes = layerA.shotMotion!.tracks.find((t) => t.property === 'transform.offsetX')!.keys.map((k) => k.timeMs);
    const yTimes = layerA.shotMotion!.tracks.find((t) => t.property === 'transform.offsetY')!.keys.map((k) => k.timeMs);
    expect(xTimes).toEqual([0, 42, 83, 583]);
    // Unselected Y at 500ms MUST stay at 500ms!
    expect(yTimes).toEqual([0, 42, 83, 500]);

    const layerB = shot.layers.find((l) => l.id === LAYER_B_ID)!;
    const rotTimes = layerB.shotMotion!.tracks.find((t) => t.property === 'transform.rotationDeg')!.keys.map((k) => k.timeMs);
    expect(rotTimes).toEqual([0, 583, 1_000]);
  });

  it('uses exact 24fps frame math (42 -> 83 -> 125) and allows valid in-group slot handoff without false collision', () => {
    const project = buildTwoAnimatedImageLayersProject();
    const keys: DiscretePropertyKeyRef[] = [
      {
        layerId: IDS.layerAsset,
        target: { kind: 'layer', layerId: IDS.layerAsset },
        property: 'transform.offsetX',
        timeMs: 42,
      },
      {
        layerId: IDS.layerAsset,
        target: { kind: 'layer', layerId: IDS.layerAsset },
        property: 'transform.offsetX',
        timeMs: 83,
      },
    ];
    const plan = planDiscretePropertyKeyMove(project, {
      shotId: IDS.shot,
      keys,
      deltaFrames: 1,
    });
    const { project: next } = applyDiscretePropertyKeyMove(project, plan);
    const layerA = next.shots[0]!.layers.find((l) => l.id === IDS.layerAsset)!;
    const xTimes = layerA.shotMotion!.tracks.find((t) => t.property === 'transform.offsetX')!.keys.map((k) => k.timeMs);
    expect(xTimes).toEqual([0, 83, 125, 500]);
  });

  it('protects zero-frame from move/delete while allowing value edits, and preserves unselected collisions unless explicit replace', () => {
    const project = buildTwoAnimatedImageLayersProject();
    const zeroKey: DiscretePropertyKeyRef = {
      layerId: IDS.layerAsset,
      target: { kind: 'layer', layerId: IDS.layerAsset },
      property: 'transform.offsetX',
      timeMs: 0,
    };
    expect(() =>
      planDiscretePropertyKeyMove(project, { shotId: IDS.shot, keys: [zeroKey], deltaFrames: 1 }),
    ).toThrow(/0 ms/);
    expect(() =>
      deleteDiscretePropertyKeys(project, { shotId: IDS.shot, keys: [zeroKey] }),
    ).toThrow(/0 ms/);

    // Value edit at 0ms IS legal
    const updatedZero = setDiscretePropertyKeysValue(project, {
      shotId: IDS.shot,
      keys: [zeroKey],
      mode: 'set',
      value: 15,
    });
    const x0 = updatedZero.shots[0]!.layers
      .find((l) => l.id === IDS.layerAsset)!
      .shotMotion!.tracks.find((t) => t.property === 'transform.offsetX')!
      .keys[0]!.value;
    expect(x0).toBe(15);

    // Moving 42ms by +1 frame collides with unselected 83ms
    const key42: DiscretePropertyKeyRef = { ...zeroKey, timeMs: 42 };
    expect(() =>
      planDiscretePropertyKeyMove(project, { shotId: IDS.shot, keys: [key42], deltaFrames: 1 }),
    ).toThrow(/已存在未选中的关键帧/);

    // Explicit conflictPolicy: 'replace' succeeds cleanly
    const replacePlan = planDiscretePropertyKeyMove(project, {
      shotId: IDS.shot,
      keys: [key42],
      deltaFrames: 1,
      conflictPolicy: 'replace',
    });
    expect(replacePlan.replacedKeys).toHaveLength(1);
    const replaced = applyDiscretePropertyKeyMove(project, replacePlan);
    const xAfter = replaced.project.shots[0]!.layers
      .find((l) => l.id === IDS.layerAsset)!
      .shotMotion!.tracks.find((t) => t.property === 'transform.offsetX')!
      .keys;
    expect(xAfter.map((k) => k.timeMs)).toEqual([0, 83, 500]);
    expect(xAfter.find((k) => k.timeMs === 83)!.value).toBe(10);
  });

  it('scales ONLY explicitly selected discrete keys and never pulls in unselected intermediate keys', () => {
    const project = buildTwoAnimatedImageLayersProject();
    // Select 42ms (F1) and 500ms (F12), leaving 83ms (F2) UNSELECTED!
    const selected: DiscretePropertyKeyRef[] = [
      {
        layerId: IDS.layerAsset,
        target: { kind: 'layer', layerId: IDS.layerAsset },
        property: 'transform.offsetX',
        timeMs: 42,
      },
      {
        layerId: IDS.layerAsset,
        target: { kind: 'layer', layerId: IDS.layerAsset },
        property: 'transform.offsetX',
        timeMs: 500,
      },
    ];
    const plan = planDiscretePropertyKeyScale(project, {
      shotId: IDS.shot,
      keys: selected,
      anchorTimeMs: 42,
      scaleFactor: 2, // 42 stays 42; 500 (F1 + 11) -> F1 + 22 = F23 = 958ms
    });
    const { project: next } = applyDiscretePropertyKeyMove(project, plan);
    const xTimes = next.shots[0]!.layers
      .find((l) => l.id === IDS.layerAsset)!
      .shotMotion!.tracks.find((t) => t.property === 'transform.offsetX')!
      .keys.map((k) => k.timeMs);
    expect(xTimes).toEqual([0, 42, 83, 958]);
  });

  it('copies/pastes with earliest-key anchor, relative frames, valid outgoing curves, and inserts sampled key cleanly', () => {
    let project = buildTwoAnimatedImageLayersProject();
    const key42: DiscretePropertyKeyRef = {
      layerId: IDS.layerAsset,
      target: { kind: 'layer', layerId: IDS.layerAsset },
      property: 'transform.offsetX',
      timeMs: 42,
    };
    const key500: DiscretePropertyKeyRef = { ...key42, timeMs: 500 };

    // Set ease-in on 42ms; 500ms is tail key so skipped
    const easingRes = setDiscretePropertyKeysEasing(project, {
      shotId: IDS.shot,
      keys: [key42, key500],
      interpolation: 'ease-in',
      curveToNext: { bezier: { x1: 0.4, y1: 0, x2: 1, y2: 1 } },
    });
    expect(easingRes.updatedCount).toBe(1);
    expect(easingRes.skippedTailCount).toBe(1);
    project = easingRes.project;

    const clipboard = copyDiscretePropertyKeys(project, {
      shotId: IDS.shot,
      keys: [key42, key500],
    });
    expect(clipboard.anchorTimeMs).toBe(42);
    expect(clipboard.entries[0]!.relativeFrames).toBe(0);
    expect(clipboard.entries[0]!.curveToNext?.bezier?.x1).toBe(0.4);
    // Tail key does NOT fabricate outgoing curve
    expect(clipboard.entries[1]!.hadOutgoingSegment).toBe(false);
    expect(clipboard.entries[1]!.curveToNext).toBeUndefined();

    // Paste at 1000ms (F24) -> F24 (1000) and F35 (1458)
    const pasted = pasteDiscretePropertyKeys(project, {
      shotId: IDS.shot,
      clipboard,
      targetTimeMs: 1_000,
    });
    const xKeys = pasted.project.shots[0]!.layers
      .find((l) => l.id === IDS.layerAsset)!
      .shotMotion!.tracks.find((t) => t.property === 'transform.offsetX')!
      .keys;
    expect(xKeys.map((k) => k.timeMs)).toEqual([0, 42, 83, 500, 1_000, 1_458]);

    // Insert evaluated sample at 250ms preserving curve
    const withSample = insertDiscretePropertyKeyAtTime(pasted.project, {
      shotId: IDS.shot,
      layerId: IDS.layerAsset,
      target: { kind: 'layer', layerId: IDS.layerAsset },
      property: 'transform.offsetX',
      timeMs: 250,
    });
    const xAfterSample = withSample.shots[0]!.layers
      .find((l) => l.id === IDS.layerAsset)!
      .shotMotion!.tracks.find((t) => t.property === 'transform.offsetX')!
      .keys;
    expect(xAfterSample.some((k) => k.timeMs === 250)).toBe(true);
  });
});

describe('P5-S02 formal selectionStore, summary partial state, hidden selection & single-History undo (#1598)', () => {
  it('tracks partial vs full summary state, hidden selections, private source key identity, and 1-History commit/undo', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const project = buildTwoAnimatedImageLayersProject();
    editorProjectStore.open('D:/p5-s02-consumer.pandastage', project);
    shotStore.select(IDS.shot);
    selectionStore.select(IDS.layerAsset);

    const snapshot0 = editorProjectStore.getSnapshot()!;
    const instanceId = editorProjectStore.getProjectInstanceId();
    const shot0 = snapshot0.project.shots[0]!;
    const layerA = shot0.layers.find((l) => l.id === IDS.layerAsset)!;

    // Summary key at 500ms expands to both offsetX and offsetY leaf refs
    const leaf500 = expandLayerSummaryKeyToLeafRefs(layerA, 500);
    expect(leaf500).toHaveLength(2);

    // Selecting only offsetX gives 'partial' summary state
    selectionStore.selectTimeItems([leaf500[0]!]);
    const idsPartial = new Set(selectionStore.getSelectedTimeItems().map(timelineTimeSelectionKey));
    expect(resolveSummaryKeySelectionState(leaf500, idsPartial)).toBe('partial');

    // Selecting both gives 'full' summary state
    selectionStore.selectTimeItems(leaf500);
    const idsFull = new Set(selectionStore.getSelectedTimeItems().map(timelineTimeSelectionKey));
    expect(resolveSummaryKeySelectionState(leaf500, idsFull)).toBe('full');

    // Partitioning visible vs hidden preserves hidden selection
    const partition = partitionSelectedPropertyKeysByVisibility(
      selectionStore.getSelectedPropertyKeys(),
      new Set([discretePropertyKeyId(leaf500[0]!)]),
    );
    expect(partition.visible).toHaveLength(1);
    expect(partition.hidden).toHaveLength(1);

    // Atomic batch move across 2 layers produces EXACTLY 1 History entry and clean Undo/Redo
    const crossKeys: DiscretePropertyKeyRef[] = [
      leaf500[0]!,
      {
        layerId: LAYER_B_ID,
        target: { kind: 'layer', layerId: LAYER_B_ID },
        property: 'transform.rotationDeg',
        timeMs: 500,
      },
    ];
    selectionStore.selectTimeItems(crossKeys.map((k) => ({ kind: 'property-key', ...k })));
    const historyBefore = editorProjectStore.history.getSnapshot().undoCount;

    const moveRes = commitDiscreteKeyMove(snapshot0, instanceId, IDS.shot, crossKeys, 2);
    expect(moveRes.committed).toBe(true);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(historyBefore + 1);
    expect(selectionStore.getSelectedPropertyKeys().map((k) => k.timeMs)).toEqual([583, 583]);

    // Copy + Paste + Delete + Undo through formal transactions
    const snapshot1 = editorProjectStore.getSnapshot()!;
    copySelectedDiscreteKeys(snapshot1.project, IDS.shot, selectionStore.getSelectedPropertyKeys());
    const pasteRes = commitPasteDiscreteKeys(snapshot1, instanceId, IDS.shot, 1_500);
    expect(pasteRes.committed).toBe(true);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(historyBefore + 2);

    const snapshot2 = editorProjectStore.getSnapshot()!;
    expect(commitDiscreteKeyDelete(snapshot2, instanceId, IDS.shot, pasteRes.remappedKeys)).toBe(true);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(historyBefore + 3);

    // Undo restores pasted keys, Undo again restores original 500ms
    editorProjectStore.undo();
    editorProjectStore.undo();
    editorProjectStore.undo();
    expect(editorProjectStore.getSnapshot()!.project).toEqual(snapshot0.project);

    // Live TimelineDock consumer renders partial summary state and selection action bar
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      selectionStore.selectTimeItems([leaf500[0]!]);
      await act(async () => {
        root.render(
          createElement(
            PendingDialoguePlacementProvider,
            null,
            createElement(
              TimelineDock as React.ComponentType<{ docked?: boolean; presentation?: 'desktop' }>,
              { docked: true, presentation: 'desktop' },
            ),
          ),
        );
      });

      expect(container.querySelector('[data-testid="timeline-selection-bar"]')).not.toBeNull();
      const summary500 = container.querySelector<HTMLElement>(
        `[data-testid="timeline-summary-key"][data-layer-id="${IDS.layerAsset}"][data-time-ms="500"]`,
      );
      expect(summary500?.dataset.partial).toBe('true');
      expect(summary500?.dataset.selected).toBe('false');
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
