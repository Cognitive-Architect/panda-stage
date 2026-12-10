// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import {
  LayerMotionService, LayerService, ProjectSchema, evaluateShotAtTime, frameTimeMs,
  type Layer, type Project,
} from '../../src/domain';
import { BackgroundTilesPanel } from '../../src/renderer/features/tools/BackgroundTilesPanel';
import { CurveMotionPanel } from '../../src/renderer/features/tools/CurveMotionPanel';
import type { CurveMotionStageDraft } from '../../src/renderer/features/canvas/CurveMotionStageOverlay';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { layerStore } from '../../src/renderer/stores/layerStore';
import { GridArrayPanel } from '../../src/renderer/features/tools/GridArrayPanel';
import type { StaticArrayStageDraft } from '../../src/renderer/features/canvas/StaticArrayStageOverlay';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildProject, IDS } from './domain/testProject';

function imageProject(): Project {
  const project = buildProject();
  const source = project.shots[0]!.layers.find(({ id }) => id === IDS.layerAsset)!;
  source.source = { kind: 'asset', assetId: IDS.assetChar };
  source.x = 420;
  source.y = 460;
  source.scaleX = 1;
  source.scaleY = 360 / 640;
  return project;
}

function withImageMotion(value: number): Project {
  const project = imageProject();
  const source = project.shots[0]!.layers.find(({ id }) => id === IDS.layerAsset)!;
  source.shotMotion = {
    tracks: [{
      target: { kind: 'layer', layerId: source.id }, property: 'transform.offsetX',
      keys: [
        { timeMs: 0, value: 0, interpolationToNext: 'linear' },
        { timeMs: 500, value, interpolationToNext: 'linear' },
      ],
    }],
  };
  return ProjectSchema.parse(project);
}

function spatialBounds(project: Project, ids: readonly string[]) {
  return project.shots[0]!.layers.filter(({ id }) => ids.includes(id))
    .map(({ x, y, source, rotationDeg }) => ({ x, y, source, rotationDeg }));
}

describe('#1657 ordinary image space tools', () => {
  it('preserves the template and its source/motion as each static layout creates independent copies', () => {
    const layers = new LayerService();
    const project = withImageMotion(60);
    const original = project.shots[0]!.layers.find(({ id }) => id === IDS.layerAsset)!;
    const grid = layers.duplicateAnimationLayerGrid(project, IDS.shot, IDS.layerAsset, {
      rows: 2, cols: 3, spacingX: 100, spacingY: 40, origin: { x: 100, y: 300 },
    });
    expect(grid.layers.map(({ x, y }) => [x, y])).toEqual([
      [100, 300], [200, 300], [300, 300], [100, 340], [200, 340], [300, 340],
    ]);
    const radial = layers.duplicateAnimationLayerRadial(project, IDS.shot, IDS.layerAsset, {
      count: 4, center: { x: 700, y: 500 }, radius: 100, startAngleDeg: 0, orientation: 'align',
    });
    expect(radial.layers.map(({ x, y, rotationDeg }) => [x, y, rotationDeg])).toEqual([
      [800, 500, 0], [700, 600, 90], [600, 500, -180], [700, 400, -90],
    ]);
    const path = layers.duplicateAnimationLayerAlongPath(project, IDS.shot, IDS.layerAsset, {
      count: 3, curve: { p0: { x: 100, y: 300 }, p1: { x: 200, y: 300 }, p2: { x: 300, y: 300 }, p3: { x: 400, y: 300 } },
      orientation: 'keep',
    });
    path.layers.forEach(({ x }, index) => expect(x).toBeCloseTo([100, 250, 400][index]!));
    for (const result of [grid, radial, path]) {
      const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(result.project)));
      expect(reopened.assets).toEqual(project.assets);
      expect(reopened.shots[0]!.layers.find(({ id }) => id === original.id)).toEqual(original);
      for (const layer of result.layers) {
        expect(layer.source).toEqual(original.source);
        expect(layer.shotMotion?.tracks[0]?.target).toEqual({ kind: 'layer', layerId: layer.id });
        expect(evaluateShotAtTime(reopened.shots[0]!, 500, reopened).layers.find(({ id }) => id === layer.id)?.x)
          .toBeCloseTo(layer.x + 60);
      }
    }
  });

  it('uses native unclamped motion to tile ordinary images without gaps on any scroll axis', () => {
    const layers = new LayerService();
    const project = withImageMotion(40);
    const original = project.shots[0]!.layers.find(({ id }) => id === IDS.layerAsset)!;
    const startTimeMs = frameTimeMs(12);
    expect(layers.generateBackgroundTiles(project, IDS.shot, original.id, { mode: 'static' }).layers.map(({ x, y }) => [x, y]))
      .toEqual([180, 540, 900].flatMap((y) => [320, 960, 1600].map((x) => [x, y])));
    for (const direction of ['left', 'right', 'up', 'down'] as const) {
      const result = layers.generateBackgroundTiles(project, IDS.shot, original.id, {
        mode: 'loop', direction, periodFrames: 16, startTimeMs,
      });
      const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(result.project)));
      const shot = reopened.shots[0]!;
      expect(shot.layers.filter(({ id }) => project.shots[0]!.layers.some((layer) => layer.id === id))
        .map(({ id }) => id)).toEqual(project.shots[0]!.layers.map(({ id }) => id));
      expect(shot.layers.find(({ id }) => id === original.id)?.shotMotion).toEqual(original.shotMotion);
      const horizontal = direction === 'left' || direction === 'right';
      const axis = horizontal ? 'x' : 'y';
      const cross = horizontal ? 'y' : 'x';
      const pitch = horizontal ? 640 : 360;
      const extent = horizontal ? 1920 : 1080;
      const ids = new Set(result.layers.filter((layer) => layer[cross] === result.layers[0]![cross]).map(({ id }) => id));
      expect(result.layers.every((layer) => layer.source.kind === 'asset' && !layer.shotMotion?.graphicBasis &&
        layer.shotMotion?.tracks.every(({ keys }) => keys[0]?.timeMs === 0 && keys[1]?.timeMs === startTimeMs))).toBe(true);
      expect(evaluateShotAtTime(shot, startTimeMs - 5, reopened).layers.filter(({ id }) => ids.has(id))
        .every(({ visible }) => !visible)).toBe(true);
      new LayerMotionService().applyKeys(reopened, {
        shotId: shot.id, layerId: result.layers[0]!.id, timeMs: startTimeMs,
      }, { 'transform.offsetX': 80 });
      for (const t of [startTimeMs, 724, frameTimeMs(28) - 4, frameTimeMs(28), 1962]) {
        const intervals = evaluateShotAtTime(shot, t, reopened).layers
          .filter(({ id, visible }) => ids.has(id) && visible)
          .map((layer) => ({ start: layer[axis] - pitch / 2, end: layer[axis] + pitch / 2 }))
          .filter(({ start, end }) => start < extent - 1e-6 && end > 1e-6)
          .sort((a, b) => a.start - b.start);
        expect(intervals[0]!.start).toBeLessThanOrEqual(1e-6);
        expect(intervals.at(-1)!.end).toBeGreaterThanOrEqual(extent - 1e-6);
        for (let index = 1; index < intervals.length; index++) {
          expect(intervals[index]!.start).toBeCloseTo(intervals[index - 1]!.end, 5);
        }
      }
    }
    expect(() => layers.generateBackgroundTiles(project, IDS.shot, original.id, {
      mode: 'loop', direction: 'left', periodFrames: 16, startTimeMs: 3500,
    })).toThrow(/合法帧/u);
    const hidden = layers.generateBackgroundTiles(project, IDS.shot, original.id, {
      mode: 'static', startTimeMs, hideTemplate: true,
    }).project;
    const hiddenShot = hidden.shots[0]!;
    expect(evaluateShotAtTime(hiddenShot, startTimeMs - 1, hidden).layers.find(({ id }) => id === original.id)?.visible).toBe(true);
    expect(evaluateShotAtTime(hiddenShot, startTimeMs, hidden).layers.find(({ id }) => id === original.id)?.visible).toBe(false);
    expect(hiddenShot.layers.find(({ id }) => id === original.id)?.shotMotion).toEqual(original.shotMotion);
  });

  it('tiles a translated and scaled image without reusing its motion and locally rejects a rotated template', () => {
    const layers = new LayerService();
    const project = withImageMotion(40);
    const shot = project.shots[0]!;
    const template = shot.layers.find(({ id }) => id === IDS.layerAsset)!;
    // A 640×640 image now fills a 480×540 tile; its world position
    // and native motion remain properties of the source only.
    template.x = 700;
    template.y = 300;
    template.scaleX = 0.75;
    template.scaleY = 0.84375;
    const staticResult = layers.generateBackgroundTiles(project, shot.id, template.id, { mode: 'static', startTimeMs: 500 });
    expect(staticResult.layers.map(({ x, y }) => [x, y]))
      .toEqual([270, 810].flatMap((y) => [240, 720, 1200, 1680].map((x) => [x, y])));
    const loop = layers.generateBackgroundTiles(project, shot.id, template.id, {
      mode: 'loop', direction: 'right', startTimeMs: 500, periodFrames: 24,
    });
    for (const result of [staticResult, loop]) {
      const generatedShot = result.project.shots[0]!;
      const evaluated = evaluateShotAtTime(generatedShot, 500, result.project);
      expect(evaluated.layers.find(({ id }) => id === template.id)).toMatchObject({ x: 740, y: 300 });
      expect(generatedShot.layers.find(({ id }) => id === template.id)).toMatchObject({
        x: 700, y: 300, shotMotion: template.shotMotion,
      });
      expect(result.layers.every(({ scaleX, scaleY }) => scaleX === 0.75 && scaleY === 0.84375)).toBe(true);
    }
    template.rotationDeg = 15;
    expect(() => layers.generateBackgroundTiles(project, shot.id, template.id, { mode: 'static' })).toThrow('旋转为 0°');
    expect(project.shots[0]!.layers.find(({ id }) => id === template.id)).toBe(template);
  });

  it('shows live real geometry for a fixed template and commits the same image layout once, with Undo/Redo', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const project = imageProject();
    editorProjectStore.open('D:/p64-space.pandastage', project);
    shotStore.select(IDS.shot);
    selectionStore.select(IDS.layerAsset);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const onDraft = vi.fn<(value: StaticArrayStageDraft | null) => void>();
    const onPreview = vi.fn<(project: Project, timeMs: number) => void>();
    const onApplied = vi.fn<(layers: readonly Layer[]) => void>();
    const submit = () => host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    const preview = () => [...host.querySelectorAll('button')].find(({ textContent }) => textContent === '预览')!;
    const renderGrid = (suspended: boolean) => root.render(createElement(GridArrayPanel, {
      targetLayerId: IDS.layerAsset, initialTimeMs: 500, onStageDraft: onDraft, onPreview, onApplied, suspended,
      onCancel: () => undefined,
    }));
    try {
      await act(async () => renderGrid(false));
      const draft = () => onDraft.mock.calls.at(-1)?.[0];
      expect(draft()?.samples).toHaveLength(12);
      await act(async () => {
        selectionStore.select(IDS.layerChar);
        draft()!.handles.find(({ id }) => id === 'origin')!.move({ x: 600, y: 500 });
      });
      expect(draft()?.layerId).toBe(IDS.layerAsset);
      expect(draft()?.samples[0]).toEqual({ x: 600, y: 500 });
      await act(async () => renderGrid(true));
      expect(draft()).toBeNull();
      expect(submit().disabled).toBe(true);
      await act(async () => renderGrid(false));
      expect(draft()?.samples[0]).toEqual({ x: 600, y: 500 });
      await act(async () => preview().click());
      const [candidate, time] = onPreview.mock.calls[0]!;
      expect(time).toBe(500);
      expect(editorProjectStore.getSnapshot()).toMatchObject({ revision: 0, dirty: false });
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
      await act(async () => submit().click());
      const layers = onApplied.mock.calls[0]![0];
      expect(layers).toHaveLength(12);
      const committed = editorProjectStore.getSnapshot()!.project;
      const candidateIds = candidate.shots[0]!.layers.slice(-12).map(({ id }) => id);
      expect(spatialBounds(committed, layers.map(({ id }) => id))).toEqual(spatialBounds(candidate, candidateIds));
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
      await act(async () => { editorProjectStore.undo(); });
      expect(editorProjectStore.getSnapshot()!.project.shots[0]!.layers).toEqual(project.shots[0]!.layers);
      await act(async () => { editorProjectStore.redo(); });
      expect(editorProjectStore.getSnapshot()!.project.shots[0]!.layers).toEqual(committed.shots[0]!.layers);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      editorProjectStore.clear();
      vi.unstubAllGlobals();
    }
  });

  it('bakes a real ordinary image curve on the captured template and protects positions outside the authorized interval', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const project = imageProject();
    const image = project.shots[0]!.layers.find(({ id }) => id === IDS.layerAsset)!;
    const target = { kind: 'layer' as const, layerId: image.id };
    const keys = (values: readonly [number, number][]) =>
      values.map(([timeMs, value]) => ({ timeMs, value, interpolationToNext: 'linear' as const }));
    image.shotMotion = { tracks: [
      { target, property: 'transform.offsetX', keys: keys([[0, 0], [250, 20], [2000, 90], [2500, 160]]) },
      { target, property: 'transform.scaleX', keys: keys([[0, 1], [1250, 1.3]]) },
    ] };
    editorProjectStore.open('D:/p64-curve.pandastage', ProjectSchema.parse(project));
    shotStore.select(IDS.shot);
    selectionStore.select(IDS.layerAsset);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const onDraft = vi.fn<(value: CurveMotionStageDraft | null) => void>();
    const onPreview = vi.fn<(project: Project, timeMs: number) => void>();
    const onApplied = vi.fn<(layers: readonly Layer[]) => void>();
    const submit = () => host.querySelector<HTMLButtonElement>('[data-testid="curve-motion-submit"]')!;
    const preview = () => host.querySelector<HTMLButtonElement>('[data-tool-intent="preview"]')!;
    const controls = () => onDraft.mock.calls.at(-1)?.[0];
    const layer = (snapshot: Project) => snapshot.shots[0]!.layers.find(({ id }) => id === IDS.layerAsset)!;
    const pose = (snapshot: Project, time: number) =>
      evaluateShotAtTime(snapshot.shots[0]!, time, snapshot).layers.find(({ id }) => id === IDS.layerAsset)!;
    try {
      await act(async () => root.render(createElement(CurveMotionPanel, {
        targetLayerId: IDS.layerAsset, initialTimeMs: 500, onStageDraft: onDraft, onPreview, onApplied,
        onCancel: () => undefined,
      })));
      expect(submit().disabled).toBe(true);
      await act(async () => {
        selectionStore.select(IDS.layerChar);
        timelineUiStore.seek(2100, 3000);
        host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
      });
      expect(host.querySelector<HTMLInputElement>('[data-testid="curve-motion-start-frame"]')?.value).toBe('12');
      expect(controls()?.layerId).toBe(IDS.layerAsset);
      expect(controls()?.fixedEnd).toBe(true);
      const endFrame = Number(host.querySelector<HTMLInputElement>('[data-testid="curve-motion-end-frame"]')!.value);
      const endMs = frameTimeMs(endFrame);
      await act(async () => controls()!.move('p1', { x: 600, y: 300 }));
      await act(async () => preview().click());
      const [candidate, startMs] = onPreview.mock.calls[0]!;
      expect(startMs).toBe(500);
      expect(editorProjectStore.getSnapshot()).toMatchObject({ dirty: false, revision: 0 });
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
      await act(async () => submit().click());
      expect(onApplied.mock.calls[0]?.[0].map(({ id }) => id)).toEqual([IDS.layerAsset]);
      const after = editorProjectStore.getSnapshot()!.project;
      expect(ProjectSchema.parse(after)).toBeDefined();
      expect(layer(after).shotMotion).toEqual(layer(candidate).shotMotion);
      expect(layer(after).shotMotion!.tracks.find(({ property }) => property === 'transform.scaleX'))
        .toEqual(image.shotMotion.tracks[1]);
      expect(after.shots[0]!.layers.find(({ id }) => id === IDS.layerChar))
        .toEqual(project.shots[0]!.layers.find(({ id }) => id === IDS.layerChar));
      for (const sample of [250, 400, endMs, 1750, 2300, 2500]) {
        expect(pose(after, sample).x).toBeCloseTo(pose(project, sample).x, 5);
        expect(pose(after, sample).y).toBeCloseTo(pose(project, sample).y, 5);
      }
      expect(pose(after, 875).y).not.toBeCloseTo(pose(project, 875).y, 3);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
      await act(async () => { editorProjectStore.undo(); });
      expect(layer(editorProjectStore.getSnapshot()!.project).shotMotion).toEqual(image.shotMotion);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      editorProjectStore.clear();
      vi.unstubAllGlobals();
    }
  });

  it('disarms a pending ordinary curve when its captured source is locked, rather than targeting the new selection', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const project = imageProject();
    editorProjectStore.open('D:/p64-curve-lock.pandastage', project);
    shotStore.select(IDS.shot);
    selectionStore.select(IDS.layerAsset);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const onDraft = vi.fn<(value: CurveMotionStageDraft | null) => void>();
    const onPreview = vi.fn<(project: Project, timeMs: number) => void>();
    const onApplied = vi.fn<(layers: readonly Layer[]) => void>();
    try {
      await act(async () => root.render(createElement(CurveMotionPanel, {
        targetLayerId: IDS.layerAsset, initialTimeMs: 500, onStageDraft: onDraft, onPreview, onApplied,
        onCancel: () => undefined,
      })));
      const submit = host.querySelector<HTMLButtonElement>('[data-testid="curve-motion-submit"]')!;
      const staleDraft = onDraft.mock.calls.at(-1)?.[0];
      expect(staleDraft?.layerId).toBe(IDS.layerAsset);
      expect(submit.disabled).toBe(false);
      await act(async () => {
        selectionStore.select(IDS.layerChar);
        layerStore.setLocked(IDS.layerAsset, true);
      });
      const locked = editorProjectStore.getSnapshot()!;
      expect(submit.disabled).toBe(true);
      expect(onDraft.mock.calls.at(-1)?.[0]).toBeNull();
      await act(async () => {
        staleDraft!.move('p3', { x: 750, y: 330 });
        submit.click();
      });
      expect(onApplied).not.toHaveBeenCalled();
      expect(onPreview).not.toHaveBeenCalled();
      expect(editorProjectStore.getSnapshot()).toBe(locked);
      expect(locked.project.shots[0]!.layers.every((item) => !item.shotMotion)).toBe(true);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      editorProjectStore.clear();
      vi.unstubAllGlobals();
    }
  });

  it('previews and commits the same true image-background plan from the captured start', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const project = imageProject();
    editorProjectStore.open('D:/p64-background.pandastage', project);
    shotStore.select(IDS.shot);
    selectionStore.select(IDS.layerChar);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const onPreview = vi.fn<(project: Project, timeMs: number) => void>();
    try {
      await act(async () => root.render(createElement(BackgroundTilesPanel, {
        targetLayerId: IDS.layerAsset, initialTimeMs: 500, onPreview, onCancel: () => undefined,
      })));
      await act(async () => [...host.querySelectorAll('button')].find(({ textContent }) => textContent === '预览')!.click());
      const [candidate, from] = onPreview.mock.calls[0]!;
      expect(from).toBe(500);
      expect(editorProjectStore.getSnapshot()).toMatchObject({ revision: 0, dirty: false });
      expect(candidate.shots[0]!.timelineEvents.every(({ startMs }) => startMs === 500)).toBe(true);
      await act(async () => host.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
      const actual = editorProjectStore.getSnapshot()!.project.shots[0]!;
      expect(actual.layers.map(({ x, y, source }) => [x, y, source]))
        .toEqual(candidate.shots[0]!.layers.map(({ x, y, source }) => [x, y, source]));
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      editorProjectStore.clear();
      vi.unstubAllGlobals();
    }
  });
});
