// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { TimelineLayerTracks } from '../../src/renderer/features/timeline/TimelineLayerTracks';
import { buildTimelineTrackProjection } from '../../src/renderer/features/timeline/timelineTrackModel';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildProject, IDS } from './domain/testProject';

it('sets and clears a visibility key at the playhead from the existing timeline layer menu', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  editorProjectStore.open('/tmp/timed-prop', buildProject());
  shotStore.select(IDS.shot);
  const div = document.createElement('div');
  document.body.append(div);
  const root = createRoot(div);
  const events = () => editorProjectStore.getSnapshot()!.project.shots[0]!.timelineEvents.filter(e => e.type === 'visibility');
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
    await choose('从此帧隐藏', 375);
    expect(events()).toMatchObject([{ startMs: 375, visible: false }]);
    await choose('从此帧显示', 625);
    expect(events()).toMatchObject([{ startMs: 375, visible: false }, { startMs: 625, visible: true }]);
    await choose('删除此帧显隐', 375);
    expect(events()).toMatchObject([{ startMs: 625, visible: true }]);
  } finally {
    await act(async () => root.unmount());
    div.remove();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});
