// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { evaluateShotAtTime, LayerMotionService, type Project } from '../../src/domain';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { TimelineLayerTracks } from '../../src/renderer/features/timeline/TimelineLayerTracks';
import { buildTimelineTrackProjection } from '../../src/renderer/features/timeline/timelineTrackModel';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildProject, IDS } from './domain/testProject';

async function withLayerMenu(project: Project, run: (choose: (label: string, frame: number) => Promise<void>) => Promise<void>) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  editorProjectStore.open('/tmp/timed-prop', project);
  shotStore.select(IDS.shot);
  const div = document.createElement('div');
  document.body.append(div);
  const root = createRoot(div);
  async function choose(label: string, frame: number) {
    const snapshot = editorProjectStore.getSnapshot()!;
    const shot = snapshot.project.shots[0]!;
    const { objects } = buildTimelineTrackProjection({ project: snapshot.project, shot, selectedLayerId: IDS.layerAsset });
    await act(async () => root.render(createElement(TimelineLayerTracks, {
      objects, shot, snapshot, scopeKey: 'timeline', expandedTrackIds: [], currentTimeMs: frame,
      timeDisplayMode: 'frames', pixelsPerMs: 0.1, trackWidth: 300, disabled: false,
    })));
    const trigger = div.querySelector<HTMLButtonElement>('[aria-label="图层操作 道具"]')!;
    await act(async () => { trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    expect(items.map(node => node.textContent)).toContain(label);
    await act(async () => items.find(node => node.textContent === label)!.click());
  }
  try {
    await run(choose);
  } finally {
    await act(async () => root.unmount());
    div.remove();
    timelineUiStore.setPlaybackLoopRange(null, 0);
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
}

it('holds an animated prop over the selected loop, or four frames at the playhead', async () => {
  const project = new LayerMotionService().pastePoseSnapshot(buildProject(),
    { shotId: IDS.shot, layerId: IDS.layerAsset, timeMs: 1000 }, { 'transform.offsetX': 120 });
  await withLayerMenu(project, async choose => {
    const x = (timeMs: number) => {
      const p = editorProjectStore.getSnapshot()!.project;
      return evaluateShotAtTime(p.shots[0]!, timeMs, p).layers.find(l => l.id === IDS.layerAsset)!.x;
    };
    const after = x(542);
    await choose('从此帧停 4 帧', 375);
    expect(x(500)).toEqual(x(375));
    expect(x(542)).toBeCloseTo(after);
    timelineUiStore.setPlaybackLoopRange({ startMs: 625, endMs: 875, enabled: true }, project.shots[0]!.durationMs);
    await choose('在循环区间停 6 帧', 0);
    expect(x(833)).toEqual(x(625));
    expect(x(875)).toBeGreaterThan(x(833));
  });
});

it('sets and clears a visibility key at the playhead from the existing timeline layer menu', async () => {
  await withLayerMenu(buildProject(), async choose => {
    const events = () => editorProjectStore.getSnapshot()!.project.shots[0]!.timelineEvents.filter(e => e.type === 'visibility');
    await choose('从此帧隐藏', 375);
    expect(events()).toMatchObject([{ startMs: 375, visible: false }]);
    await choose('从此帧显示', 625);
    expect(events()).toMatchObject([{ startMs: 375, visible: false }, { startMs: 625, visible: true }]);
    await choose('删除此帧显隐', 375);
    expect(events()).toMatchObject([{ startMs: 625, visible: true }]);
  });
});
