// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  evaluateAnimationTrackAtTime,
  insertAnimationTrackSample,
  LayerMotionService,
  type AnimationKey,
  type Project,
} from '../../../../src/domain';
import { AnimationCurvePanel, hasAnimationCurveTracks } from '../../../../src/renderer/features/timeline/AnimationCurvePanel';
import {
  arePropertiesValueCompatible,
  bezierHandlesToWorld,
  computeCurveLocalRange,
  normalizeDisplayValue,
  sampleValueGraphSegment,
  sampleValueGraphTrack,
  worldHandleToBezier,
} from '../../../../src/renderer/features/timeline/graphEditorMath';
import { PendingDialoguePlacementProvider } from '../../../../src/renderer/features/timeline/PendingDialoguePlacement';
import { TimelineDock } from '../../../../src/renderer/features/timeline/TimelineDock';
import { timelineUiStore } from '../../../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore } from '../../../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../../../src/renderer/stores/selectionStore';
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

function buildAnimatedImageProject(): Project {
  let project = buildProject();
  const shot0 = project.shots[0]!;
  const layerA = shot0.layers.find((l) => l.id === IDS.layerAsset)!;
  layerA.cameraSpace = 'screen';
  const motion = new LayerMotionService();
  project = motion.applyKeys(
    project,
    { shotId: IDS.shot, layerId: IDS.layerAsset, timeMs: 500 },
    { 'transform.offsetX': 120, 'transform.offsetY': -60, 'transform.rotationDeg': 45 },
  );
  project = motion.applyKeys(
    project,
    { shotId: IDS.shot, layerId: IDS.layerAsset, timeMs: 1_000 },
    { 'transform.offsetX': 20, 'transform.offsetY': 80, 'transform.rotationDeg': 90 },
  );
  return project;
}

afterEach(() => {
  timelineUiStore.setViewMode('dopesheet');
  timelineUiStore.resetForShot();
  selectionStore.clearTimeSelection();
  selectionStore.clear();
  editorProjectStore.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('P5-S03 Value Graph math & formal evaluator alignment (#1599)', () => {
  it('samples rising, falling, flat, step, cubic, and curve.window segments identically to evaluateAnimationTrackAtTime', () => {
    const keys: AnimationKey[] = [
      { timeMs: 0, value: 0, interpolationToNext: 'ease-in', curveToNext: { bezier: { x1: 0.4, y1: 0, x2: 1, y2: 1 } } },
      { timeMs: 500, value: 100, interpolationToNext: 'step' },
      { timeMs: 1_000, value: 20, interpolationToNext: 'linear' },
      { timeMs: 1_500, value: 20, interpolationToNext: 'linear' },
    ];
    const track = { keys };

    // Step segment produces exact horizontal hold + vertical jump at t1
    const stepSeg = sampleValueGraphSegment(track, keys[1]!, keys[2]!);
    expect(stepSeg).toEqual([
      { timeMs: 500, value: 100 },
      { timeMs: 1_000, value: 100 },
      { timeMs: 1_000, value: 20 },
    ]);

    // Cubic segment samples match formal evaluator exactly
    const cubicSeg = sampleValueGraphSegment(track, keys[0]!, keys[1]!, 10);
    for (const pt of cubicSeg) {
      expect(pt.value).toBeCloseTo(evaluateAnimationTrackAtTime(track, pt.timeMs), 5);
    }

    // Windowed curve (from insertAnimationTrackSample on ease-in-out) samples formally and does NOT fake handles
    const eioKeys: AnimationKey[] = [
      { timeMs: 0, value: 0, interpolationToNext: 'ease-in-out' },
      { timeMs: 1_000, value: 100, interpolationToNext: 'linear' },
    ];
    const splitKeys = insertAnimationTrackSample(eioKeys, 500);
    const windowedSamples = sampleValueGraphTrack({ keys: splitKeys }, 1_500, 12);
    expect(windowedSamples.length).toBeGreaterThan(10);
    for (const pt of windowedSamples) {
      expect(pt.value).toBeCloseTo(evaluateAnimationTrackAtTime({ keys: splitKeys }, pt.timeMs), 5);
    }
  });

  it('converts Bézier handles to/from world coordinates for rising & falling curves and hides handles on flat/step', () => {
    const risingFrom: AnimationKey = {
      timeMs: 0,
      value: 10,
      interpolationToNext: 'linear',
      curveToNext: { bezier: { x1: 0.25, y1: 0.1, x2: 0.75, y2: 0.9 } },
    };
    const risingTo: AnimationKey = { timeMs: 1_000, value: 110, interpolationToNext: 'linear' };
    const risingWorld = bezierHandlesToWorld(risingFrom, risingTo);
    expect(risingWorld).not.toBeNull();
    expect(risingWorld!.p1.timeMs).toBeCloseTo(250, 4);
    expect(risingWorld!.p1.value).toBeCloseTo(20, 4);
    const invertedRising = worldHandleToBezier(
      risingFrom,
      risingTo,
      risingWorld!.bezier,
      'first',
      300,
      50,
    );
    expect(invertedRising).toEqual({ x1: 0.3, y1: 0.4, x2: 0.75, y2: 0.9 });

    // Falling curve (v1 < v0) inverts cleanly without flipping sign
    const fallingFrom: AnimationKey = {
      timeMs: 500,
      value: 100,
      interpolationToNext: 'linear',
      curveToNext: { bezier: { x1: 0.2, y1: 0.3, x2: 0.8, y2: 0.7 } },
    };
    const fallingTo: AnimationKey = { timeMs: 1_500, value: 0, interpolationToNext: 'linear' };
    const fallingWorld = bezierHandlesToWorld(fallingFrom, fallingTo);
    expect(fallingWorld!.p1.value).toBeCloseTo(70, 4);
    const invertedFalling = worldHandleToBezier(
      fallingFrom,
      fallingTo,
      fallingWorld!.bezier,
      'first',
      700,
      60,
    );
    expect(invertedFalling!.x1).toBeCloseTo(0.2, 5);
    expect(invertedFalling!.y1).toBeCloseTo(0.4, 5);

    // Flat segment (v0 === v1) and step segment NEVER expose fake handles
    const flatFrom: AnimationKey = { timeMs: 0, value: 50, interpolationToNext: 'linear' };
    const flatTo: AnimationKey = { timeMs: 500, value: 50, interpolationToNext: 'linear' };
    expect(bezierHandlesToWorld(flatFrom, flatTo)).toBeNull();

    const stepFrom: AnimationKey = { timeMs: 0, value: 0, interpolationToNext: 'step' };
    const stepTo: AnimationKey = { timeMs: 500, value: 100, interpolationToNext: 'linear' };
    expect(bezierHandlesToWorld(stepFrom, stepTo)).toBeNull();

    // Unit compatibility and display-only normalization
    expect(arePropertiesValueCompatible(['transform.offsetX', 'transform.offsetY'])).toBe(true);
    expect(arePropertiesValueCompatible(['transform.offsetX', 'transform.rotationDeg'])).toBe(false);
    const localRange = computeCurveLocalRange({ keys: [risingFrom, risingTo] });
    expect(normalizeDisplayValue(60, localRange)).toBeCloseTo(0.5, 5);
  });
});

describe('P5-S03 TimelineGraphEditor & Docked Easing Editor consumers (#1599)', () => {
  it('switches Dope Sheet <-> Value Graph sharing selection, toggles normalize without writing project, and edits easing', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const project = buildAnimatedImageProject();
    editorProjectStore.open('D:/p5-s03-graph.pandastage', project);
    shotStore.select(IDS.shot);
    selectionStore.select(IDS.layerAsset);

    const keyX0 = {
      kind: 'property-key' as const,
      layerId: IDS.layerAsset,
      target: { kind: 'layer' as const, layerId: IDS.layerAsset },
      property: 'transform.offsetX' as const,
      timeMs: 0,
    };
    const keyX500 = { ...keyX0, timeMs: 500 };
    const keyX1000 = { ...keyX0, timeMs: 1_000 };
    selectionStore.selectTimeItems([keyX0, keyX500]);

    const snapshotBefore = editorProjectStore.getSnapshot()!;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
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

      // Switch to Graph Editor inside the bottom TimelineDock
      const graphBtn = container.querySelector<HTMLButtonElement>('[data-testid="timeline-view-graph"]');
      expect(graphBtn).not.toBeNull();
      await act(async () => {
        graphBtn!.click();
      });

      expect(container.querySelector('[data-testid="timeline-graph-editor"]')).not.toBeNull();
      expect(container.querySelectorAll('[data-testid="graph-curve-path"]').length).toBeGreaterThanOrEqual(3);
      // Selected segment renders real Bézier handles
      expect(container.querySelectorAll('[data-testid="graph-bezier-handles"]').length).toBeGreaterThan(0);

      // Toggle display-only normalization -> zero Project writes
      const normBtn = container.querySelector<HTMLButtonElement>('[data-testid="graph-normalize-toggle"]');
      await act(async () => {
        normBtn!.click();
      });
      expect(normBtn!.getAttribute('aria-pressed')).toBe('true');
      expect(editorProjectStore.getSnapshot()).toBe(snapshotBefore);

      // Apply Step preset via Graph toolbar -> 1 History entry & Undo
      const stepBtn = container.querySelector<HTMLButtonElement>('[data-testid="graph-preset-step"]');
      await act(async () => {
        stepBtn!.click();
      });
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
      const updatedTrack = editorProjectStore
        .getSnapshot()!
        .project.shots[0]!.layers.find((l) => l.id === IDS.layerAsset)!
        .shotMotion!.tracks.find((t) => t.property === 'transform.offsetX')!;
      expect(updatedTrack.keys[0]!.interpolationToNext).toBe('step');
      expect(updatedTrack.keys[1]!.interpolationToNext).toBe('step');

      editorProjectStore.undo();
      expect(editorProjectStore.getSnapshot()!.project).toEqual(snapshotBefore.project);

      // Independent Easing Editor works on ordinary image layerMotionTracks and batch-applies outgoing segments excluding tail
      const liveSnapshot = editorProjectStore.getSnapshot()!;
      const liveShot = liveSnapshot.project.shots[0]!;
      const liveLayer = liveShot.layers.find((l) => l.id === IDS.layerAsset)!;
      expect(hasAnimationCurveTracks(liveShot, liveLayer)).toBe(true);

      selectionStore.selectTimeItems([keyX500, keyX1000]);
      await act(async () => {
        root.render(
          createElement(AnimationCurvePanel, {
            snapshot: liveSnapshot,
            shot: liveShot,
            layer: liveLayer,
          }),
        );
      });
      expect(container.querySelector('[data-testid="easing-preset-grid"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="easing-batch-hint"]')).not.toBeNull();
      const easeInBtn = container.querySelector<HTMLButtonElement>('[data-testid="easing-mini-preset-ease-in"]');
      await act(async () => {
        easeInBtn!.click();
      });
      const afterBatch = editorProjectStore
        .getSnapshot()!
        .project.shots[0]!.layers.find((l) => l.id === IDS.layerAsset)!
        .shotMotion!.tracks.find((t) => t.property === 'transform.offsetX')!;
      expect(afterBatch.keys[1]!.interpolationToNext).toBe('ease-in');
      // Tail key (1000ms) has no fabricated curveToNext
      expect(afterBatch.keys[2]!.curveToNext).toBeUndefined();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
