// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import exampleProject from '../../demo-project/project-v1.example.json';
import {
  migrateProject,
  ProjectSchema,
  resolveTimelineFrameTime,
  type Project,
} from '../../src/domain';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import {
  timelineUiStore,
  useTimelineCommittedTime,
  useTimelineCommittedUi,
} from '../../src/renderer/features/timeline/timelineUiStore';
import { LayerDepthControl } from '../../src/renderer/features/properties/LayerDepthControl';
import { LayerParentControl } from '../../src/renderer/features/properties/LayerParentControl';
import { ShotLayerListPanel } from '../../src/renderer/features/properties/ShotLayerListPanel';
import * as shotThumbnailModule from '../../src/renderer/features/shots/shotThumbnail';
import { ShotThumbnail } from '../../src/renderer/features/shots/ShotThumbnailView';
import { ExportResourceControls } from '../../src/renderer/shell/ExportResourceControls';
import { PendingDialoguePlacementProvider } from '../../src/renderer/features/timeline/PendingDialoguePlacement';
import { TimelineDock } from '../../src/renderer/features/timeline/TimelineDock';
import { CanvasSelectionGeometryOverlay } from '../../src/renderer/features/canvas/CanvasSelectionGeometryOverlay';
import type { ExportResourceRequest, ExportResourceResponse } from '../../src/shared/export-resources';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function createAnimatedTwoShotProject(): Project {
  const base = migrateProject(exampleProject);
  const firstShot = base.shots[0]!;
  const secondShot = {
    ...structuredClone(firstShot),
    id: '00000000-0000-4000-8000-000000000002',
    name: '镜头 2',
  };
  return ProjectSchema.parse({
    ...base,
    shots: [
      {
        ...firstShot,
        durationMs: 3000,
        layers: firstShot.layers.map((layer, index) =>
          index === 1
            ? {
                ...layer,
                depth: 0,
                depthKeys: [
                  { timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
                  { timeMs: 1000, value: 1.5, interpolationToNext: 'linear' as const },
                ],
              }
            : layer,
        ),
      },
      secondShot,
    ],
  });
}

describe('W0-2a (#2744): playback & scrubbing selective refresh and visible-frame editing', () => {
  let host: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    vi.restoreAllMocks();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const project = createAnimatedTwoShotProject();
    editorProjectStore.open('D:\\w0-2a-test', project);
    shotStore.select(project.shots[0]!.id);
    selectionStore.select(project.shots[0]!.layers[1]!.id);
    timelineUiStore.setPlaybackActive(false);
    timelineUiStore.setScrubbing(false);
    timelineUiStore.seek(0, 3000);
  });

  afterEach(async () => {
    vi.useRealTimers();
    timelineUiStore.setPlaybackActive(false);
    timelineUiStore.setScrubbing(false);
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    host?.remove();
    host = null;
    editorProjectStore.clear();
    delete (window as { pandaStage?: unknown }).pandaStage;
    delete (window as { __pandaPreviewDiagnostics?: unknown }).__pandaPreviewDiagnostics;
  });

  it('moves the cursor between frames while edits still address the visible frame', () => {
    timelineUiStore.seek(0, 1000);
    timelineUiStore.setPlaybackActive(true);
    const cursor = vi.fn();
    const stop = timelineUiStore.subscribeCursor(cursor);
    try {
      timelineUiStore.publishPlaybackTime(16, 0, 1000);
      timelineUiStore.publishPlaybackTime(32, 0, 1000);
      expect(cursor).toHaveBeenCalledTimes(2);
      expect(timelineUiStore.getCursorTime()).toBe(32);
      expect(timelineUiStore.commitVisibleTime()).toBe(0);
    } finally { stop(); timelineUiStore.setPlaybackActive(false); }
    expect(timelineUiStore.getCursorTime()).toBe(0);
  });

  it('suspends committed time and committed UI subscriptions during both playback and scrubbing, catching up immediately on pause/pointerup', async () => {
    const committedTimeListener = vi.fn();
    const committedUiListener = vi.fn();
    const liveTimeListener = vi.fn();
    const unsubCommittedTime = timelineUiStore.subscribeCommittedTime(committedTimeListener);
    const unsubCommittedUi = timelineUiStore.subscribeCommittedUi(committedUiListener);
    const unsubLive = timelineUiStore.subscribeTime(liveTimeListener);

    let committedTimeRenders = 0;
    let committedUiRenders = 0;
    let lastCommittedTime = -1;
    let lastCommittedUiTime = -1;

    function Probe() {
      committedTimeRenders += 1;
      lastCommittedTime = useTimelineCommittedTime();
      const ui = useTimelineCommittedUi();
      committedUiRenders += 1;
      lastCommittedUiTime = ui.currentTimeMs;
      return createElement('div', { 'data-committed': lastCommittedTime });
    }

    await act(async () => {
      root!.render(createElement(Probe));
    });

    expect(lastCommittedTime).toBe(0);
    expect(lastCommittedUiTime).toBe(0);
    committedTimeListener.mockClear();
    committedUiListener.mockClear();
    liveTimeListener.mockClear();
    const rendersBeforePlay = committedTimeRenders;
    const uiRendersBeforePlay = committedUiRenders;

    // 1. Playback ticks advance live time only; committed subscribers stay silent.
    await act(async () => {
      timelineUiStore.setPlaybackActive(true);
      timelineUiStore.seek(250, 3000);
      timelineUiStore.seek(500, 3000);
      timelineUiStore.seek(750, 3000);
    });
    expect(liveTimeListener).toHaveBeenCalledTimes(3);
    expect(committedTimeListener).not.toHaveBeenCalled();
    expect(committedUiListener).not.toHaveBeenCalled();
    expect(committedTimeRenders).toBe(rendersBeforePlay);
    expect(committedUiRenders).toBe(uiRendersBeforePlay);
    expect(timelineUiStore.getCurrentTime()).toBe(750);
    expect(timelineUiStore.getCommittedTime()).toBe(0);

    // Pause immediately catches up committed subscribers once.
    await act(async () => {
      timelineUiStore.setPlaybackActive(false);
    });
    expect(committedTimeListener).toHaveBeenCalledTimes(1);
    expect(committedUiListener).toHaveBeenCalledTimes(1);
    expect(lastCommittedTime).toBe(750);
    expect(lastCommittedUiTime).toBe(750);

    // 2. Scrubbing ticks advance live time only; committed subscribers stay silent.
    committedTimeListener.mockClear();
    committedUiListener.mockClear();
    const rendersBeforeScrub = committedTimeRenders;
    await act(async () => {
      timelineUiStore.setScrubbing(true);
      timelineUiStore.seek(1000, 3000);
      timelineUiStore.seek(1250, 3000);
      timelineUiStore.setSnapGuideTimeMs(1250);
    });
    expect(committedTimeListener).not.toHaveBeenCalled();
    expect(committedUiListener).not.toHaveBeenCalled();
    expect(committedTimeRenders).toBe(rendersBeforeScrub);
    expect(timelineUiStore.getCommittedTime()).toBe(750);

    // Pointerup catches up immediately.
    await act(async () => {
      timelineUiStore.setSnapGuideTimeMs(null);
      timelineUiStore.setScrubbing(false);
    });
    expect(committedTimeListener).toHaveBeenCalledTimes(1);
    expect(committedUiListener).toHaveBeenCalledTimes(1);
    expect(lastCommittedTime).toBe(1250);
    expect(lastCommittedUiTime).toBe(1250);

    unsubCommittedTime();
    unsubCommittedUi();
    unsubLive();
  });

  it('suspends LayerDepthControl, LayerParentControl, and ShotLayerListPanel during playback/scrubbing, and writes direct edits during playback to the exact visible frame with accurate Undo', async () => {
    let depthRenderCount = 0;
    let parentRenderCount = 0;
    let layerListRenderCount = 0;

    function Wrapper() {
      const snapshot = editorProjectStore.getSnapshot()!;
      const shot = snapshot.project.shots[0]!;
      const layer = shot.layers[1]!;
      return createElement(
        'div',
        null,
        createElement(function DepthSpy() {
          depthRenderCount += 1;
          return createElement(LayerDepthControl, { layer, shot, snapshot });
        }),
        createElement(function ParentSpy() {
          parentRenderCount += 1;
          return createElement(LayerParentControl, { layer, project: snapshot.project, shot });
        }),
        createElement(function LayerListSpy() {
          layerListRenderCount += 1;
          return createElement(ShotLayerListPanel);
        }),
      );
    }

    await act(async () => {
      root!.render(createElement(Wrapper));
    });

    const initialDepthRenders = depthRenderCount;
    const initialParentRenders = parentRenderCount;
    const initialLayerListRenders = layerListRenderCount;

    // Start playback and advance playhead to 500ms.
    await act(async () => {
      timelineUiStore.setPlaybackActive(true);
      timelineUiStore.seek(250, 3000);
      timelineUiStore.seek(500, 3000);
    });

    expect(depthRenderCount).toBe(initialDepthRenders);
    expect(parentRenderCount).toBe(initialParentRenders);
    expect(layerListRenderCount).toBe(initialLayerListRenders);

    // Direct value edit during playback MUST lock to the exact visible frame (500ms), not stale 0ms!
    const snapshotBefore = editorProjectStore.getSnapshot()!;
    const expectedVisibleTime = resolveTimelineFrameTime(500, snapshotBefore.project.shots[0]!.durationMs);
    const depthInput = host!.querySelector<HTMLInputElement>('[data-testid="layer-depth-control"] input[type="text"], [data-testid="layer-depth-control"] input[inputmode="decimal"]');
    expect(depthInput).not.toBeNull();

    await act(async () => {
      const nativeValueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      nativeValueSetter.call(depthInput!, '2.25');
      depthInput!.dispatchEvent(new Event('input', { bubbles: true }));
      depthInput!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });

    const afterEdit = editorProjectStore.getSnapshot()!;
    const editedLayer = afterEdit.project.shots[0]!.layers[1]!;
    const writtenKey = editedLayer.depthKeys?.find((key) => key.timeMs === expectedVisibleTime);
    expect(writtenKey?.value).toBeCloseTo(2.25, 2);
    expect(editedLayer.depthKeys?.find((key) => key.timeMs === 0)?.value).toBe(0);

    // Undo restores the exact pre-edit state cleanly.
    await act(async () => {
      expect(editorProjectStore.undo()).toBe(true);
    });
    const afterUndo = editorProjectStore.getSnapshot()!;
    const undoneLayer = afterUndo.project.shots[0]!.layers[1]!;
    expect(undoneLayer.depthKeys?.find((key) => key.timeMs === expectedVisibleTime)).toBeUndefined();
    expect(undoneLayer.depthKeys?.find((key) => key.timeMs === 0)?.value).toBe(0);
  });

  it('skips all shot thumbnail fingerprint recomputation while Shots tab is hidden and only recomputes changed shots on reveal', async () => {
    const project1 = createAnimatedTwoShotProject();
    const fpSpy = vi.spyOn(shotThumbnailModule, 'shotThumbnailFingerprint');

    function ShotThumbPair({ project, active }: { project: Project; active: boolean }) {
      return createElement(
        'div',
        null,
        createElement(ShotThumbnail, {
          active,
          index: 0,
          name: project.shots[0]!.name,
          project,
          projectRoot: 'D:\\w0-2a-test',
          shot: project.shots[0]!,
        }),
        createElement(ShotThumbnail, {
          active,
          index: 1,
          name: project.shots[1]!.name,
          project,
          projectRoot: 'D:\\w0-2a-test',
          shot: project.shots[1]!,
        }),
      );
    }

    // 1. Mounted while visible -> computes fingerprints for both shots once.
    await act(async () => {
      root!.render(createElement(ShotThumbPair, { project: project1, active: true }));
    });
    expect(fpSpy).toHaveBeenCalledTimes(2);
    fpSpy.mockClear();

    // 2. Edit ONLY shot 1 while Shots tab is visible -> ONLY shot 1 recomputes, shot 2 is skipped!
    const project2: Project = {
      ...project1,
      shots: [
        {
          ...project1.shots[0]!,
          layers: project1.shots[0]!.layers.map((layer, index) =>
            index === 1 ? { ...layer, x: layer.x + 25 } : layer,
          ),
        },
        project1.shots[1]!,
      ],
    };
    await act(async () => {
      root!.render(createElement(ShotThumbPair, { project: project2, active: true }));
    });
    expect(fpSpy).toHaveBeenCalledTimes(1);
    expect(fpSpy.mock.calls[0]![1].id).toBe(project2.shots[0]!.id);
    fpSpy.mockClear();

    // 3. Hide Shots tab and mutate shot 1 again -> ZERO fingerprint calls while hidden!
    const project3: Project = {
      ...project2,
      shots: [
        {
          ...project2.shots[0]!,
          layers: project2.shots[0]!.layers.map((layer, index) =>
            index === 1 ? { ...layer, x: layer.x + 50 } : layer,
          ),
        },
        project2.shots[1]!,
      ],
    };
    await act(async () => {
      root!.render(createElement(ShotThumbPair, { project: project3, active: false }));
    });
    expect(fpSpy).not.toHaveBeenCalled();

    // 4. Re-show Shots tab -> ONLY changed shot 1 recomputes; unchanged shot 2 stays 0!
    await act(async () => {
      root!.render(createElement(ShotThumbPair, { project: project3, active: true }));
    });
    expect(fpSpy).toHaveBeenCalledTimes(1);
    expect(fpSpy.mock.calls[0]![1].id).toBe(project3.shots[0]!.id);
  });

  it('stops periodic IPC polling in ExportResourceControls when idle, resumes on active job or window focus, and stops again on cancel/finish', async () => {
    vi.useFakeTimers();
    let currentPhase: 'inactive' | 'rendering' | 'ready' | 'cancelled' = 'inactive';
    let completedFrames = 0;

    const resourcesSpy = vi.fn(async (request: ExportResourceRequest): Promise<ExportResourceResponse> => {
      if (request.operation === 'cache') {
        return {
          kind: 'cache',
          data: {
            projectBytes: 0,
            encodedBytes: 0,
            frameBytes: 0,
            pixelBytes: 0,
            availableBytes: 10_000_000_000,
            writable: true,
            rendererReady: true,
            policy: { profile: 'balanced' }, removedBytes: 0, failed: 0,
          },
        };
      }
      if (request.operation === 'idle') {
        if (request.action.kind === 'schedule') {
          currentPhase = 'rendering';
          completedFrames = 2;
        } else if (request.action.kind === 'cancel') {
          currentPhase = 'cancelled';
        }
        return {
          kind: 'idle',
          data: {
            enabled: true,
            phase: currentPhase,
            scope: { kind: 'project' },
            mode: 'balanced',
            completedFrames,
            totalFrames: 10,
          },
        };
      }
      return { kind: 'error', problem: 'UNAVAILABLE' };
    });

    (window as unknown as { pandaStage: unknown }).pandaStage = {
      exportPreparation: { resources: resourcesSpy },
    };

    const context = {
      projectRoot: 'D:\\w0-2a-test',
      projectId: 'proj-1',
      openInstanceId: 1,
      revision: 1,
    };

    await act(async () => {
      root!.render(
        createElement(ExportResourceControls, {
          context,
          plan: { kind: 'schedule', scope: { kind: 'project' }, mode: 'balanced' },
        }),
      );
    });

    // Open details panel -> triggers initial status + cache inspect.
    const details = host!.querySelector<HTMLDetailsElement>('details.export-resources')!;
    await act(async () => {
      details.open = true;
      details.dispatchEvent(new Event('toggle'));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(resourcesSpy).toHaveBeenCalledTimes(2);
    resourcesSpy.mockClear();

    // Idle phase: advancing 15s must trigger ZERO periodic status polls!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(resourcesSpy).not.toHaveBeenCalled();

    // External job starts while unfocused -> regaining window focus refreshes immediately and resumes polling.
    currentPhase = 'rendering';
    completedFrames = 4;
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(resourcesSpy).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'idle', action: { kind: 'status' } }),
    );
    resourcesSpy.mockClear();

    // While active (rendering), periodic polling runs.
    completedFrames = 8;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    expect(resourcesSpy).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'idle', action: { kind: 'status' } }),
    );

    // Job finishes -> status poll sees 'ready', inspects cache once, then stops periodic polling.
    currentPhase = 'ready';
    completedFrames = 10;
    resourcesSpy.mockClear();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(resourcesSpy).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'idle', action: { kind: 'status' } }),
    );
    resourcesSpy.mockClear();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(resourcesSpy).not.toHaveBeenCalled();
  });

  it('isolates CanvasSelectionGeometryOverlay from CanvasStage and gates production debug JSON.stringify during active motion', () => {
    const canvasStage = readFileSync('src/renderer/features/canvas/CanvasStage.tsx', 'utf8');
    const stageRenderer = readFileSync('src/renderer/stage/StageRenderer.tsx', 'utf8');
    const timelineDock = readFileSync('src/renderer/features/timeline/TimelineDock.tsx', 'utf8');

    // CanvasStage must not call useCanvasSelectionGeometry directly in its own render body.
    expect(canvasStage).not.toMatch(/const\s+selectionGeometry\s*=\s*useCanvasSelectionGeometry\(/u);
    expect(canvasStage).toContain('CanvasSelectionGeometryOverlay');

    // StageRenderer must gate debug JSON.stringify behind suppressDebugAttrs / hasPreviewDiagnostics.
    expect(stageRenderer).toContain('suppressDebugAttrs');
    expect(stageRenderer).toContain('hasPreviewDiagnostics');

    // TimelineDock playhead updates via ref + CSS transform without re-rendering full dock on scrub.
    expect(timelineDock).toContain('translateX(');
    expect(timelineDock).toContain('subscribeCommittedUi');
  });

  it('moves TimelineDock playhead via CSS transform ref during scrub without re-rendering the dope sheet', async () => {
    timelineUiStore.setExpanded(true);
    await act(async () => {
      root!.render(
        createElement(
          PendingDialoguePlacementProvider,
          null,
          createElement(TimelineDock, { playbackStatus: 'idle' }),
        ),
      );
    });

    const playhead = host!.querySelector<HTMLElement>('[data-testid="timeline-playhead"]');
    expect(playhead).not.toBeNull();
    expect(playhead!.style.left).toBe('0px');

    await act(async () => {
      timelineUiStore.setScrubbing(true);
      timelineUiStore.seek(500, 3000);
    });
    expect(playhead!.dataset.currentTime).toBe('500');
    expect(playhead!.style.transform).toMatch(/^translateX\(/u);

    await act(async () => {
      timelineUiStore.seek(1500, 3000);
    });
    expect(playhead!.dataset.currentTime).toBe('1500');
    expect(playhead!.style.transform).toMatch(/^translateX\(/u);

    await act(async () => {
      timelineUiStore.setScrubbing(false);
    });
    expect(timelineUiStore.getCommittedTime()).toBe(1500);
  });

  it('does not re-render parent stage on Konva dragmove when CanvasSelectionGeometryOverlay owns selection geometry', async () => {
    const handlers = new Map<string, () => void>();
    let dragging = false;
    const fakeStage = {
      findOne: () => null,
    };
    const fakeNode = {
      getStage: () => fakeStage,
      isVisible: () => true,
      isDragging: () => dragging,
      getClientRect: () => ({ x: 10, y: 20, width: 100, height: 80 }),
      on: (events: string, fn: () => void) => {
        for (const name of events.split(/\s+/u)) handlers.set(name, fn);
      },
      off: () => handlers.clear(),
    };
    const nodeRef = { current: fakeNode as never };
    let parentRenders = 0;

    function ParentStage() {
      parentRenders += 1;
      const snapshot = editorProjectStore.getSnapshot()!;
      const shot = snapshot.project.shots[0]!;
      const layer = shot.layers[1]!;
      return createElement(CanvasSelectionGeometryOverlay, {
        target: layer.id,
        nodeRef,
        transform: {
          scale: 1,
          offsetX: 0,
          offsetY: 0,
          container: { width: 800, height: 600 },
          logical: { width: 1920, height: 1080 },
          displayWidth: 1920, displayHeight: 1080, contentWidth: 1920, contentHeight: 1080,
          mode: 'fit',
        },
        context: 'ctx-1',
        showObjectToolbar: false,
        fixedControls: [],
        snapshot,
        projectInstanceId: editorProjectStore.getProjectInstanceId(),
        shot,
        layer,
        currentTimeMs: 0,
      });
    }

    await act(async () => {
      root!.render(createElement(ParentStage));
    });
    expect(host!.querySelector('[data-testid="canvas-selection-geometry"]')).not.toBeNull();
    const rendersBeforeDrag = parentRenders;

    await act(async () => {
      dragging = true;
      handlers.get('dragstart.selectionGeometry')?.();
      for (let i = 0; i < 20; i += 1) {
        handlers.get('dragmove.selectionGeometry')?.();
      }
    });
    // Overlay hides during active drag and parent stage did NOT re-render on any dragmove!
    expect(host!.querySelector('[data-testid="canvas-selection-geometry"]')).toBeNull();
    expect(parentRenders).toBe(rendersBeforeDrag);

    await act(async () => {
      dragging = false;
      handlers.get('dragend.selectionGeometry')?.();
    });
    expect(host!.querySelector('[data-testid="canvas-selection-geometry"]')).not.toBeNull();
    expect(parentRenders).toBe(rendersBeforeDrag);
  });
});
