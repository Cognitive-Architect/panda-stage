// @vitest-environment happy-dom
import { act, createElement, type ComponentType } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { PendingDialoguePlacementProvider } from '../../src/renderer/features/timeline/PendingDialoguePlacement';
import { TimelineDock, type TimelineDockProps } from '../../src/renderer/features/timeline/TimelineDock';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { dialogueSelectionStore } from '../../src/renderer/stores/dialogueSelectionStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildProject, IDS } from './domain/testProject';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
class SilentResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
vi.stubGlobal('ResizeObserver', SilentResizeObserver);

const dialogueId = '80000000-0000-4000-8000-000000000001';
let root: Root | undefined;
let container: HTMLDivElement;

function fixture() {
  const project = buildProject();
  return ProjectSchema.parse({
    ...project,
    shots: project.shots.map((shot) => ({
      ...shot,
      dialogues: [{ id: dialogueId, speakerType: 'narrator', text: '定向回归',
        subtitleStyleId: IDS.subtitle, startMs: 500, endMs: 1000 }],
    })),
  });
}

function render(status: 'idle' | 'preparing' | 'playing') {
  act(() => root!.render(createElement(PendingDialoguePlacementProvider, null,
    createElement(TimelineDock as ComponentType<TimelineDockProps>,
      { playbackStatus: status, presentation: 'desktop' }))));
}

function mount() {
  editorProjectStore.open('D:\\PandaStage-Acceptance\\issue1527', fixture());
  shotStore.select(IDS.shot);
  dialogueSelectionStore.select(dialogueId);
  timelineUiStore.seek(0, 3000);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  render('idle');
}

function element<T extends HTMLElement = HTMLButtonElement>(testId: string): T {
  const found = container.querySelector<T>(`[data-testid="${testId}"]`);
  if (!found) throw new Error(`missing ${testId}`);
  return found;
}

function click(testId: string) {
  act(() => element<HTMLButtonElement>(testId).click());
}

afterEach(() => {
  if (root) act(() => root!.unmount());
  root = undefined;
  container?.remove();
  editorProjectStore.clear();
  vi.restoreAllMocks();
});

describe('issue #1527 real TimelineDock batch playback protection', () => {
  it.each(['preparing', 'playing'] as const)('blocks opening during %s without blocking navigation', (status) => {
    mount();
    render(status);
    expect(element('timeline-batch-time-toggle').disabled).toBe(true);
    click('timeline-batch-time-toggle');
    expect(container.querySelector('[data-testid="batch-time-edit-panel"]')).toBeNull();
    const before = editorProjectStore.getSnapshot();
    const nextFrame = container.querySelector<HTMLButtonElement>('[aria-label="后一帧"]')!;
    expect(nextFrame.disabled).toBe(false);
    act(() => nextFrame.click());
    click('timeline-zoom-in');
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBeGreaterThan(0);
    expect(editorProjectStore.getSnapshot()).toBe(before);
  });

  it.each(['shift', 'insert-gap'] as const)('suspends an open %s draft, rejects late Apply, then commits once after stop', (mode) => {
    mount();
    click('timeline-batch-time-toggle');
    if (mode === 'insert-gap') click('batch-time-mode-insert-gap');
    else {
      const increment = Array.from(container.querySelectorAll('button')).find((button) => button.textContent === '+0.1s')!;
      act(() => increment.click());
    }
    const panel = element('batch-time-edit-panel');
    const inputId = mode === 'shift' ? 'batch-time-delta-input' : 'batch-time-gap-duration-input';
    const draft = element<HTMLInputElement>(inputId).value;
    expect(element('batch-time-apply').disabled).toBe(false);
    const before = editorProjectStore.getSnapshot();
    const history = editorProjectStore.history.getSnapshot();
    // Invoke the currently mounted React handler, bypassing DOM disabled/inert,
    // to verify the consumer's commit guard as well as its native UI protection.
    for (const status of ['preparing', 'playing'] as const) {
      render(status);
      expect(element('batch-time-edit-panel')).toBe(panel);
      const apply = element('batch-time-apply');
      expect(apply.disabled).toBe(true);
      const propsKey = Object.keys(apply).find((key) => key.startsWith('__reactProps$'))!;
      const props = (apply as unknown as Record<string, { onClick(): void }>)[propsKey]!;
      act(() => props.onClick());
      expect(editorProjectStore.getSnapshot()).toBe(before);
      expect(editorProjectStore.history.getSnapshot()).toEqual(history);
      expect(panel.hasAttribute('inert')).toBe(true);
    }
    render('idle');
    expect(element('batch-time-edit-panel')).toBe(panel);
    expect(element<HTMLInputElement>(inputId).value).toBe(draft);
    expect(panel.hasAttribute('inert')).toBe(false);
    click('batch-time-apply');
    expect(editorProjectStore.getSnapshot()!.revision).toBe(before!.revision + 1);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(history.undoCount + 1);
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.dialogues[0]!.startMs)
      .toBe(mode === 'shift' ? 1100 : 1000);
    expect(container.querySelector('[data-testid="batch-time-edit-panel"]')).toBeNull();
  });

  it('does not restore an old draft into a reopened project instance with the same IDs', () => {
    mount();
    click('timeline-batch-time-toggle');
    click('batch-time-mode-insert-gap');
    render('playing');
    const oldPanel = element('batch-time-edit-panel');
    act(() => editorProjectStore.open('D:\\PandaStage-Acceptance\\issue1527', fixture()));
    render('idle');
    expect(element('batch-time-edit-panel')).not.toBe(oldPanel);
    expect(element('batch-time-mode-shift').getAttribute('aria-selected')).toBe('true');
    expect(editorProjectStore.getSnapshot()!.dirty).toBe(false);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  });
});
