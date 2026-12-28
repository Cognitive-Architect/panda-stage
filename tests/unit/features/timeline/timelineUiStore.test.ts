import { describe, expect, it } from 'vitest';
import { buildProject } from '../../../../tests/unit/domain/testProject';
import { editorProjectStore } from '../../../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../../../src/renderer/stores/shotStore';
import {
  timelineUiStore,
} from '../../../../src/renderer/features/timeline/timelineUiStore';

describe('timelineUiStore seek boundaries', () => {
  it('publishes time and settings independently, and resets both together', () => {
    timelineUiStore.resetForShot();
    const settings = timelineUiStore.getSettings();
    const times: number[] = [], scroll: number[] = [];
    const offTime = timelineUiStore.subscribeTime(() => times.push(timelineUiStore.getCurrentTime()));
    const offSettings = timelineUiStore.subscribeSettings(() => scroll.push(timelineUiStore.getSettings().scrollPx));
    try {
      timelineUiStore.seek(500, 1000);
      timelineUiStore.seek(500, 1000);
      expect(timelineUiStore.getSettings()).toBe(settings);
      expect(scroll).toEqual([]);
      timelineUiStore.setScrollPx(10);
      expect(times).toEqual([500]);
      expect(scroll).toEqual([10]);
      timelineUiStore.resetForShot();
      expect(times).toEqual([500, 0]);
      expect(scroll).toEqual([10, 0]);
    } finally { offTime(); offSettings(); }
  });

  it('clamps and snaps seek into [0, durationMs] without touching the project', () => {
    const before = editorProjectStore.getSnapshot();
    timelineUiStore.seek(5000, 3000);
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(3000);
    timelineUiStore.seek(-100, 3000);
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(0);
    timelineUiStore.seek(1000, 3000);
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(1000);
    timelineUiStore.seek(13, 3000);
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(0);
    // No project snapshot mutation from any seek.
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(editorProjectStore.getSnapshot()?.dirty).toBeFalsy();
  });

  it('zoom and scroll stay within safe bounds', () => {
    timelineUiStore.setZoom(100);
    expect(timelineUiStore.getSnapshot().zoom).toBe(8);
    timelineUiStore.setZoom(0.1);
    expect(timelineUiStore.getSnapshot().zoom).toBe(1);
    timelineUiStore.setScrollPx(-40);
    expect(timelineUiStore.getSnapshot().scrollPx).toBe(0);
    timelineUiStore.setScrollPx(120.6);
    expect(timelineUiStore.getSnapshot().scrollPx).toBe(121);
  });

  it('resetForShot returns playhead and scroll to zero', () => {
    timelineUiStore.seek(800, 3000);
    timelineUiStore.setScrollPx(50);
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBeGreaterThan(0);
    timelineUiStore.resetForShot();
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(0);
    expect(timelineUiStore.getSnapshot().scrollPx).toBe(0);
  });

  it('never seeks past the shot duration for non-integer-frame durations (V-193-01)', () => {
    // Project FPS is 24 → frame ≈ 41.667ms. A 4321ms shot is not on a frame
    // boundary, so a naive clamp-then-snap could land on frame 104 (4333ms),
    // overshooting the shot end. The store must keep current time in [0, dur].
    timelineUiStore.seek(0, 4321); // reset to a known state first
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(0);

    timelineUiStore.seek(4321, 4321);
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(4321);

    timelineUiStore.seek(4333, 4321);
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(4321);

    timelineUiStore.seek(5000, 4321);
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(4321);

    timelineUiStore.seek(-50, 4321);
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(0);

    timelineUiStore.seek(2000, 4321);
    const mid = timelineUiStore.getSnapshot().currentTimeMs;
    expect(mid).toBeGreaterThan(0);
    expect(mid).toBeLessThanOrEqual(4321);
  });

  it('synchronizes an off-grid Shot end to the visible final legal frame', () => {
    timelineUiStore.seek(4321, 4321);
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(4321);
    const before = editorProjectStore.getSnapshot();

    expect(timelineUiStore.syncToLegalFrame(4321)).toBe(4292);
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(4292);
    expect(editorProjectStore.getSnapshot()).toBe(before);
  });
});

describe('timelineUiStore shot-switch reset (real project wiring)', () => {
  it('resets playhead to 0 ms when the current shot changes', () => {
    const project = buildProject();
    const shotA = project.shots[0]!;
    const shotB = structuredClone(shotA);
    shotB.id = 'b0000000-0000-4000-8000-0000000000b2';
    shotB.name = 'Second Shot';
    shotB.durationMs = 2000;
    const layerIds = [
      'b0000000-0000-4000-8000-0000000000b1',
      'b0000000-0000-4000-8000-0000000000b2',
      'b0000000-0000-4000-8000-0000000000b3',
    ];
    shotB.layers = shotB.layers.map((layer, index) => ({
      ...layer,
      id: layerIds[index]!,
    }));
    shotB.backgroundLayerId = layerIds[0]!;
    project.shots = [shotA, shotB];
    editorProjectStore.open('D:/unit-test-root', project);

    shotStore.select(shotA.id);
    timelineUiStore.seek(1000, shotA.durationMs);
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(1000);

    // Switching to shot B must reset the playhead, not carry over shot A time.
    shotStore.select(shotB.id);
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(0);

    // And seeking in B writes only UI state, never the project.
    const snapshotBefore = editorProjectStore.getSnapshot();
    timelineUiStore.seek(400, shotB.durationMs);
    expect(editorProjectStore.getSnapshot()).toBe(snapshotBefore);
    expect(editorProjectStore.getSnapshot()?.dirty).toBe(false);
  });
});
