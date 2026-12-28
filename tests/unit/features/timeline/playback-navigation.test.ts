// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, onTestFinished, vi } from 'vitest';
import { PendingDialoguePlacementProvider } from '../../../../src/renderer/features/timeline/PendingDialoguePlacement';
import { TimelineDock } from '../../../../src/renderer/features/timeline/TimelineDock';
import { timelineUiStore } from '../../../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore } from '../../../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../../../src/renderer/stores/shotStore';
import { buildProject, IDS } from '../../domain/testProject';

async function mountTimeline(playbackStatus: 'playing' | 'idle' = 'playing') {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const project = buildProject();
  project.shots[0]!.layers[1]!.depthKeys = [
    { timeMs: 0, value: 0, interpolationToNext: 'step' },
    { timeMs: 500, value: 1, interpolationToNext: 'step' },
    { timeMs: 1000, value: 0, interpolationToNext: 'step' },
  ];
  editorProjectStore.open('D:/playback-navigation.pandastage', project);
  shotStore.select(IDS.shot);
  timelineUiStore.setExpanded(true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  onTestFinished(async () => {
    await act(async () => root.unmount());
    host.remove();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  });
  await act(async () => root.render(createElement(PendingDialoguePlacementProvider, null,
    createElement(TimelineDock, { playbackStatus }))));
  return host;
}

it('jumps from the live playhead and updates both navigation boundaries while playing', async () => {
  const host = await mountTimeline();
  const next = host.querySelector<HTMLButtonElement>('[data-testid="timeline-next-key"]')!;
  const prev = host.querySelector<HTMLButtonElement>('[data-testid="timeline-prev-key"]')!;
  expect(prev.disabled).toBe(true);
  await act(async () => timelineUiStore.seek(700, 3000));
  await act(async () => next.click());
  expect(timelineUiStore.getCurrentTime()).toBe(1000);
  expect(next.disabled).toBe(true);
  await act(async () => prev.click());
  expect(timelineUiStore.getCurrentTime()).toBe(500);
});

it('keeps a vertical pointer wobble in click mode, then scrubs horizontally until release', async () => {
  const host = await mountTimeline('idle');
  const ruler = host.querySelector<HTMLDivElement>('[data-testid="timeline-ruler"]')!;
  Object.assign(ruler, { setPointerCapture: vi.fn(), releasePointerCapture: vi.fn(), hasPointerCapture: () => true });
  const point = (type: string, clientX: number, clientY: number) => act(async () => {
    ruler.dispatchEvent(new PointerEvent(type, { pointerId: 2, bubbles: true, isPrimary: true, button: 0, clientX, clientY }));
  });
  await point('pointerdown', 300, 10);
  await point('pointermove', 300, 15);
  expect(timelineUiStore.getSnapshot().scrubbing).toBe(false);
  await point('pointermove', 345, 15);
  expect(timelineUiStore.getSnapshot().scrubbing).toBe(true);
  await point('pointerup', 345, 15);
  expect(timelineUiStore.getSnapshot().scrubbing).toBe(false);
});
