// @vitest-environment happy-dom
import { act, createElement, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { editShotTake } from '../../../../src/domain/services/ShotTakeService';
import { LayerMotionService } from '../../../../src/domain';
import {
  collectNavigableKeyTimes,
  formatFrameNumber,
  formatTimelineReadout,
  generateRulerTicks,
  resolveAdjacentKeyTime,
} from '../../../../src/renderer/features/timeline/timeGeometry';
import {
  resolveTimelineSnap,
  snapTimeWithFrameGrid,
  type TimelineSnapCandidate,
} from '../../../../src/renderer/features/timeline/timelineSnapping';
import { beginTrialDrag, timelineTrialTime } from '../../../../src/renderer/features/assets/arsenalDrag';
import { TimelineDock } from '../../../../src/renderer/features/timeline/TimelineDock';
import { PendingDialoguePlacementProvider } from '../../../../src/renderer/features/timeline/PendingDialoguePlacement';
import { timelineUiStore } from '../../../../src/renderer/features/timeline/timelineUiStore';
import {
  resolveActivePlaybackLoop,
  resolveLoopClockStep,
  useEditorPlayback,
} from '../../../../src/renderer/shell/useEditorPlayback';
import { editorProjectStore } from '../../../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../../../src/renderer/stores/selectionStore';
import { shotStore } from '../../../../src/renderer/stores/shotStore';
import { buildProject, IDS } from '../../domain/testProject';

const syncImmediatelyMock = vi.fn();
const cancelPlaybackImmediatelyMock = vi.fn();

vi.mock('../../../../src/renderer/shell/productPreviewAudio', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/renderer/shell/productPreviewAudio')>();
  return {
    ...actual,
    PRODUCT_PREVIEW_AUDIO_SYNC_INTERVAL_MS: 100,
    useProductPreviewAudio: () => ({
      warning: null,
      prepareForPlayback: async () => ({ ready: true, reason: 'ready', waitedMs: 0 }),
      cancelPlaybackImmediately: cancelPlaybackImmediatelyMock,
      syncImmediately: syncImmediatelyMock,
    }),
  };
});

afterEach(() => {
  timelineUiStore.resetForShot();
  timelineUiStore.setTrackFilter('all');
  timelineUiStore.setTrackSearchQuery('');
  timelineUiStore.setTimeDisplayMode('timecode');
  timelineUiStore.setSnapEnabled(true);
  timelineUiStore.setLaneLabelWidthPx(null);
  editorProjectStore.clear();
  syncImmediatelyMock.mockReset();
  cancelPlaybackImmediatelyMock.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('P5-S01 time snapping & formal frame grid (#1597)', () => {
  it('picks nearest legal candidate and enforces Q186 tie-break priority', () => {
    const candidates: TimelineSnapCandidate[] = [
      { id: 'tick:500', kind: 'tick', timeMs: 500 },
      { id: 'key:b', kind: 'keyframe', timeMs: 500 },
      { id: 'key:a', kind: 'keyframe', timeMs: 500 },
      { id: 'playhead', kind: 'playhead', timeMs: 500 },
    ];
    // Equal distance: playhead > keyframe/clip-edge > tick
    const hitPlayhead = resolveTimelineSnap({
      targetTimeMs: 504,
      pixelsPerMs: 0.5,
      durationMs: 3_000,
      thresholdPx: 8,
      candidates,
    });
    expect(hitPlayhead?.candidate.id).toBe('playhead');

    // Excluding playhead: stable lexicographical id tie-break between equal-priority keyframes
    const hitKey = resolveTimelineSnap({
      targetTimeMs: 504,
      pixelsPerMs: 0.5,
      durationMs: 3_000,
      thresholdPx: 8,
      candidates,
      excludeIds: new Set(['playhead']),
    });
    expect(hitKey?.candidate.id).toBe('key:a');

    // Excluding keyframes: falls back to tick
    const hitTick = resolveTimelineSnap({
      targetTimeMs: 504,
      pixelsPerMs: 0.5,
      durationMs: 3_000,
      thresholdPx: 8,
      candidates,
      excludeIds: new Set(['playhead', 'key:a', 'key:b']),
    });
    expect(hitTick?.candidate.id).toBe('tick:500');

    // Illegal candidate predicate is respected
    const hitNone = resolveTimelineSnap({
      targetTimeMs: 504,
      pixelsPerMs: 0.5,
      durationMs: 3_000,
      thresholdPx: 8,
      candidates,
      isLegal: () => false,
    });
    expect(hitNone).toBeNull();
  });

  it('preserves exact 24fps frame grid (42 -> 83 -> 125) even when auxiliary snap is disabled or bypassed', () => {
    const candidates: TimelineSnapCandidate[] = [
      { id: 'key:125', kind: 'keyframe', timeMs: 125 },
    ];
    // With auxiliary snap enabled, 120ms snaps to key at 125ms with a visible guide
    const snapped = snapTimeWithFrameGrid({
      rawTimeMs: 120,
      durationMs: 3_000,
      pixelsPerMs: 1,
      snapEnabled: true,
      candidates,
    });
    expect(snapped.timeMs).toBe(125);
    expect(snapped.guideTimeMs).toBe(125);

    // With Alt bypass or magnet off, auxiliary guide disappears, but formal frame grid stays active
    const bypassed = snapTimeWithFrameGrid({
      rawTimeMs: 84,
      durationMs: 3_000,
      pixelsPerMs: 1,
      snapEnabled: true,
      bypassAuxiliarySnap: true,
      candidates,
    });
    expect(bypassed.timeMs).toBe(83);
    expect(bypassed.guideTimeMs).toBeNull();

    const magnetOff = snapTimeWithFrameGrid({
      rawTimeMs: 41,
      durationMs: 3_000,
      pixelsPerMs: 1,
      snapEnabled: false,
      candidates,
    });
    expect(magnetOff.timeMs).toBe(42);
    expect(magnetOff.guideTimeMs).toBeNull();
  });

  it('formats frames and timecodes and navigates adjacent keys cleanly', () => {
    expect(formatFrameNumber(0)).toBe('F0');
    expect(formatFrameNumber(1000)).toBe('F24');
    expect(formatTimelineReadout(1000, 'frames')).toBe('F24');
    expect(formatTimelineReadout(1000, 'timecode')).toBe('00:01.000');

    const frameTicks = generateRulerTicks(2_000, 0.5, 8, 'frames');
    expect(frameTicks[0]?.label).toBe('F0');
    expect(frameTicks.every((t) => /^F\d+$/u.test(t.label))).toBe(true);

    expect(resolveAdjacentKeyTime(500, -1, [0, 250, 500, 1000])).toBe(250);
    expect(resolveAdjacentKeyTime(500, 1, [0, 250, 500, 1000])).toBe(1000);
    expect(resolveAdjacentKeyTime(0, -1, [0, 250])).toBeNull();
  });
});

describe('P5-S01 playback loop range in formal transport (#1597)', () => {
  it('wraps cleanly at loop end and resyncs audio master without touching project', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    let rafCallback: FrameRequestCallback | null = null;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafCallback = cb;
      return 1;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);

    let nowMs = 1_000;
    vi.spyOn(performance, 'now').mockImplementation(() => nowMs);

    const project = buildProject();
    editorProjectStore.open('D:/p5-s01-loop.pandastage', project);
    shotStore.select(IDS.shot);
    const snapshot = editorProjectStore.getSnapshot()!;
    const shot = snapshot.project.shots.find((s) => s.id === IDS.shot)!;

    timelineUiStore.setPlaybackLoopRange({ startMs: 500, endMs: 1_000, enabled: true }, shot.durationMs);
    const loop = resolveActivePlaybackLoop(timelineUiStore.getSnapshot().playbackLoopRange, shot.durationMs);
    expect(loop).toEqual({ startMs: 500, endMs: 1_000 });
    expect(resolveLoopClockStep({ startedAtMs: 0, startTimeMs: 500 }, 520, shot.durationMs, loop)).toEqual({
      timeMs: 520,
      ended: false,
      wrapped: true,
    });

    // Cursor outside loop starts cleanly at loop.startMs (500ms)
    timelineUiStore.seek(0, shot.durationMs);
    const root = createRoot(document.createElement('div'));
    let playback: ReturnType<typeof useEditorPlayback> | undefined;
    function Harness() {
      playback = useEditorPlayback(
        snapshot,
        shot,
        editorProjectStore.getProjectInstanceId(),
        true,
        useRef(null),
      );
      return null;
    }

    try {
      await act(async () => root.render(createElement(Harness)));
      await act(async () => playback?.toggle());
      expect(playback?.status).toBe('playing');
      expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(500);

      // Advance past loop end (500 + 600 = 1100 >= 1000) -> wraps to ~600ms and resyncs audio
      syncImmediatelyMock.mockClear();
      nowMs = 1_600;
      await act(async () => {
        rafCallback?.(nowMs);
      });
      expect(playback?.status).toBe('playing');
      expect(timelineUiStore.getSnapshot().currentTimeMs).toBeGreaterThanOrEqual(500);
      expect(timelineUiStore.getSnapshot().currentTimeMs).toBeLessThan(1_000);
      expect(syncImmediatelyMock).toHaveBeenCalledTimes(1);
      expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe('P5-S01 multi-track TimelineDock workspace (#1597)', () => {
  it('expands two animated objects simultaneously without switching primary selection and filters cleanly', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    let project = buildProject();
    const shot0 = project.shots[0]!;
    const layerA = shot0.layers.find((l) => l.id === IDS.layerAsset)!;
    layerA.cameraSpace = 'screen';
    const secondLayerId = '00000000-0000-4000-8000-0000000000aa';
    const layerB = {
      ...structuredClone(layerA),
      id: secondLayerId,
      name: '道具B',
      zIndex: layerA.zIndex + 1,
      cameraSpace: 'screen' as const,
    };
    shot0.layers.push(layerB);

    const motionService = new LayerMotionService();
    project = motionService.applyKeys(
      project,
      { shotId: IDS.shot, layerId: layerA.id, timeMs: 500 },
      { 'transform.offsetX': 120, 'transform.offsetY': 40, 'transform.rotationDeg': 15 },
    );
    project = motionService.applyKeys(
      project,
      { shotId: IDS.shot, layerId: layerB.id, timeMs: 1_000 },
      { 'transform.offsetX': 200, 'transform.offsetY': -50, 'transform.rotationDeg': 30 },
    );

    editorProjectStore.open('D:/p5-s01-multitrack.pandastage', project);
    shotStore.select(IDS.shot);
    selectionStore.select(layerA.id);

    const snapshotBefore = editorProjectStore.getSnapshot()!;
    const historyBefore = editorProjectStore.history.getSnapshot();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          createElement(
            PendingDialoguePlacementProvider,
            null,
            createElement(TimelineDock),
          ),
        );
      });

      // Primary selection is layerA
      expect(selectionStore.getSelectedLayerId()).toBe(layerA.id);

      // Expand layerB WITHOUT changing primary selection
      const expandB = container.querySelector<HTMLButtonElement>(`[data-testid="timeline-expand-${layerB.id}"]`);
      const expandA = container.querySelector<HTMLButtonElement>(`[data-testid="timeline-expand-${layerA.id}"]`);
      expect(expandB).not.toBeNull();
      expect(expandA).not.toBeNull();

      await act(async () => {
        expandB!.click();
      });
      expect(selectionStore.getSelectedLayerId()).toBe(layerA.id);
      expect(container.querySelector(`[data-testid="timeline-layer-children-${layerB.id}"]`)).not.toBeNull();

      // Now also expand layerA -> BOTH objects expanded simultaneously!
      await act(async () => {
        expandA!.click();
      });
      expect(container.querySelector(`[data-testid="timeline-layer-children-${layerA.id}"]`)).not.toBeNull();
      expect(container.querySelector(`[data-testid="timeline-layer-children-${layerB.id}"]`)).not.toBeNull();

      // Expand all to reveal property rows under both objects
      const expandAllBtn = container.querySelector<HTMLButtonElement>('[data-testid="timeline-expand-all"]');
      expect(expandAllBtn).not.toBeNull();
      await act(async () => {
        expandAllBtn!.click();
      });
      const propRowsA = container.querySelectorAll(`[data-testid="timeline-property-row"][data-layer-id="${layerA.id}"]`);
      const propRowsB = container.querySelectorAll(`[data-testid="timeline-property-row"][data-layer-id="${layerB.id}"]`);
      expect(propRowsA.length).toBeGreaterThan(0);
      expect(propRowsB.length).toBeGreaterThan(0);

      // Clicking a keyframe does NOT force seek; double-clicking DOES seek
      timelineUiStore.seek(0, shot0.durationMs);
      const keyOnA = container.querySelector<HTMLButtonElement>(
        `[data-testid="timeline-property-key"][data-layer-id="${layerA.id}"][data-time-ms="500"]`,
      );
      expect(keyOnA).not.toBeNull();
      await act(async () => {
        keyOnA!.click();
      });
      expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(0);
      await act(async () => {
        keyOnA!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      });
      expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(500);

      // Filter by 'selected' shows only layerA while preserving selection
      const filterSelected = container.querySelector<HTMLButtonElement>('[data-testid="timeline-filter-selected"]');
      await act(async () => {
        filterSelected!.click();
      });
      expect(container.querySelectorAll('[data-testid="timeline-layer-track"]').length).toBe(1);
      expect(selectionStore.getSelectedLayerId()).toBe(layerA.id);

      // Navigable key times on shot include both 500 and 1000
      const allShotKeys = collectNavigableKeyTimes(snapshotBefore.project.shots[0]!, null);
      expect(allShotKeys).toContain(500);
      expect(allShotKeys).toContain(1_000);

      // Zero writes to Project or History from all view/expand/filter/seek actions
      expect(editorProjectStore.getSnapshot()).toBe(snapshotBefore);
      expect(editorProjectStore.history.getSnapshot()).toEqual(historyBefore);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});

it('focuses exact same-name canvas selection without selecting the hidden twin or changing the shot', async () => {
  const project = buildProject();
  const shot = project.shots[0]!;
  const first = shot.layers.find(layer => layer.id === IDS.layerAsset)!;
  first.name = '孢子';
  const second = { ...structuredClone(first), id: '00000000-0000-4000-8000-0000000000ab', zIndex: 91 };
  const third = { ...structuredClone(first), id: '00000000-0000-4000-8000-0000000000ac', zIndex: 92, visible: false };
  shot.layers.push(second, third);
  editorProjectStore.open('D:/selection-focus.pandastage', editShotTake(project, shot.id, { kind: 'fork', name: '第二次' }));
  shotStore.select(shot.id);
  // CanvasStage's ordinary click and modifier-click invoke these formal selection commands.
  selectionStore.select(first.id);
  selectionStore.toggleLayerSelection(second.id);
  timelineUiStore.seek(500, shot.durationMs);
  timelineUiStore.setZoom(2);
  const before = editorProjectStore.getSnapshot();
  const history = editorProjectStore.history.getSnapshot();
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(PendingDialoguePlacementProvider, null, createElement(TimelineDock))));
    const control = (id: string) => container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!;
    const visible = () => [...container.querySelectorAll('[data-layer-group]')].map(row => row.getAttribute('data-layer-group'));
    await act(async () => control('timeline-filter-selected').click());
    expect(visible()).toEqual([second.id, first.id]);
    expect(selectionStore.getSelectedLayerIds()).toEqual([first.id, second.id]);
    await act(async () => control('timeline-filter-all').click());
    expect(visible()).toContain(third.id);
    expect(selectionStore.getSelectedLayerIds()).toEqual([first.id, second.id]);
    expect(timelineUiStore.getSnapshot()).toMatchObject({ currentTimeMs: 500, zoom: 2 });
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(editorProjectStore.history.getSnapshot()).toEqual(history);
    await act(async () => {
      timelineUiStore.setFocusedTrackLayerId(first.id);
      const active = editorProjectStore.getSnapshot()!.project;
      const set = active.shotTakes![0]!;
      const other = set.takes.find(take => take.id !== set.activeId)!;
      editorProjectStore.updateProject(editShotTake(active, shot.id, { kind: 'switch', takeId: other.id }));
    });
    expect(selectionStore.getSelectedLayerIds()).toEqual([]);
    expect(timelineUiStore.getSnapshot()).toMatchObject({ focusedTrackLayerId: null, currentTimeMs: 500, zoom: 2 });
  } finally {
    await act(async () => root.unmount());
    container.remove();
    timelineUiStore.setZoom(1);
  }
});

it('does not treat sticky lane labels as a drop time on the horizontally scrolled timeline', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1000);
  editorProjectStore.open('D:/arsenal-scrolled-timeline.pandastage', buildProject());
  shotStore.select(IDS.shot);
  const snapshot = editorProjectStore.getSnapshot()!, durationMs = snapshot.project.shots[0]!.durationMs;
  const container = document.body.appendChild(document.createElement('div')), root = createRoot(container);
  const open = vi.fn(), transfer = new DataTransfer();
  const stop = beginTrialDrag(transfer, { projectId: snapshot.project.id, projectRevision: snapshot.revision,
    projectInstanceId: editorProjectStore.getProjectInstanceId()!, shotId: IDS.shot }, open);
  const dispatch = async (element: Element, type: string, x: number) => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.assign(event, { dataTransfer: transfer, clientX: x });
    await act(async () => element.dispatchEvent(event));
  };
  try {
    await act(async () => root.render(createElement(PendingDialoguePlacementProvider, null, createElement(TimelineDock))));
    const track = container.querySelector<HTMLElement>('[data-testid="timeline-ruler-track"]')!, scroll = container.querySelector<HTMLElement>('[data-testid="timeline-ruler-scroll"]')!;
    const resizer = container.querySelector<HTMLElement>('[data-testid="timeline-names-resizer"]')!;
    const labelWidth = Number.parseFloat(resizer.style.left) + 3;
    const pixelsPerMs = Number(scroll.dataset.pixelsPerMs);
    expect(Number.isFinite(labelWidth) && pixelsPerMs > 0).toBe(true);
    const scrolled = Math.min(100, durationMs * pixelsPerMs / 4);
    track.getBoundingClientRect = () => new DOMRect(-scrolled, 0, 1000, 400);
    scroll.getBoundingClientRect = () => new DOMRect(0, 0, 1000, 400);
    const sticky = container.querySelector('.timeline-lane-label')!;
    expect(sticky).toBeTruthy();
    await dispatch(sticky, 'dragover', labelWidth - 1);
    expect(container.querySelector('.timeline-arsenal-trial-marker')).toBeNull();
    await dispatch(sticky, 'drop', labelWidth - 1);
    expect(open).not.toHaveBeenCalled();
    // Same coordinates even if a sticky overlay is transparent.
    await dispatch(track, 'dragover', labelWidth - 1);
    expect(container.querySelector('.timeline-arsenal-trial-marker')).toBeNull();
    const clientX = labelWidth + Math.min(20, durationMs * pixelsPerMs / 4);
    const timeMs = timelineTrialTime({ clientX, trackLeft: -scrolled, visibleTrackLeft: 0, labelWidth, pixelsPerMs, durationMs, fps: snapshot.project.fps });
    expect(timeMs).not.toBeNull();
    await dispatch(track, 'dragover', clientX);
    expect(container.querySelector('.timeline-arsenal-trial-marker')?.textContent).toContain('插入片段');
    await dispatch(track, 'drop', clientX);
    expect(open).toHaveBeenCalledExactlyOnceWith({ kind: 'timeline', timeMs });
    expect(container.querySelector('.timeline-arsenal-trial-marker')).toBeNull();
  } finally { stop(); await act(async () => root.unmount()); container.remove(); }
});
