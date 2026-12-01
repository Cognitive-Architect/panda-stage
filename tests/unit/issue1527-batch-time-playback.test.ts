// @vitest-environment happy-dom
import { act, createElement, type ComponentType } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LayerMotionService, ProjectSchema, layerCompositeKeyTimes } from '../../src/domain';
import { PendingDialoguePlacementProvider } from '../../src/renderer/features/timeline/PendingDialoguePlacement';
import { TimelineDock, type TimelineDockProps } from '../../src/renderer/features/timeline/TimelineDock';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { dialogueSelectionStore } from '../../src/renderer/stores/dialogueSelectionStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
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
  let result = ProjectSchema.parse({
    ...project,
    shots: project.shots.map((shot) => ({
      ...shot,
      layers: shot.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, cameraSpace: 'screen' } : layer),
      dialogues: [{ id: dialogueId, speakerType: 'narrator', text: '定向回归',
        subtitleStyleId: IDS.subtitle, startMs: 500, endMs: 1000 }],
    })),
  });
  for (const timeMs of [500, 1000, 1500]) result = new LayerMotionService().applyTransform(result,
    { shotId: IDS.shot, layerId: IDS.layerAsset, timeMs, autoKey: true }, { x: 400 + timeMs / 10 });
  return result;
}

function render(status: 'idle' | 'preparing' | 'playing', panelVisible = true) {
  act(() => root!.render(createElement(PendingDialoguePlacementProvider, null,
    createElement(TimelineDock as ComponentType<TimelineDockProps>,
      { playbackStatus: status, presentation: 'desktop', panelVisible }))));
}

function mount() {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1000);
  editorProjectStore.open('D:\\PandaStage-Acceptance\\issue1527', fixture());
  shotStore.select(IDS.shot);
  dialogueSelectionStore.select(dialogueId);
  timelineUiStore.seek(0, 3000);
  timelineUiStore.setExpanded(true);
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

function applyHandler(): () => void {
  const button = element('batch-time-apply');
  const key = Object.keys(button).find(key => key.startsWith('__reactProps$'))!;
  return (button as unknown as Record<string, { onClick(): void }>)[key]!.onClick;
}

function selectKeys(times: number[]) {
  const layer = container.querySelector<HTMLButtonElement>(`[data-layer-id="${IDS.layerAsset}"] .timeline-layer-name`)!;
  act(() => layer.click());
  for (const [index, time] of times.entries()) act(() => {
    const key = container.querySelector(`[data-testid="layer-motion-lane"] button[data-time-ms="${time}"]`)!;
    key.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: index > 0 }));
  });
}

function rootTimes() {
  return layerCompositeKeyTimes(editorProjectStore.getSnapshot()!.project.shots[0]!.layers.find(layer => layer.id === IDS.layerAsset)!);
}

function marker(time: number) {
  return container.querySelector<HTMLButtonElement>(`[data-testid="layer-motion-lane"] button[data-time-ms="${time}"]`)!;
}

function pointer(target: HTMLElement, type: string, clientX: number) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  for (const [name, value] of Object.entries({ pointerType: 'mouse', pointerId: 9, button: 0, clientX })) {
    Object.defineProperty(event, name, { value });
  }
  act(() => target.dispatchEvent(event));
}

afterEach(() => {
  if (root) act(() => root!.unmount());
  root = undefined;
  container?.remove();
  editorProjectStore.clear();
  vi.restoreAllMocks();
});

describe('issue #1527 real TimelineDock batch playback protection', () => {
  it.each(['fold', 'hidden', 'preparing', 'playing'] as const)('issue1543 preserves suspended dialogue/root draft and Escape focus: %s', (kind) => {
    mount();
    selectKeys([500, 1500]);
    click('timeline-batch-time-toggle');
    act(() => container.querySelector<HTMLInputElement>('[data-testid="batch-time-dialogue-list"] input')!.click());
    const panel = element('batch-time-edit-panel');
    act(() => [...container.querySelectorAll('button')].find(button => button.textContent === '+0.1s')!.click());
    const draft = element<HTMLInputElement>('batch-time-delta-input').value;
    const before = editorProjectStore.getSnapshot();
    const history = editorProjectStore.history.getSnapshot();
    if (kind === 'fold') act(() => timelineUiStore.setExpanded(false));
    else render(kind === 'hidden' ? 'idle' : kind, kind !== 'hidden');
    const outside = document.createElement('input');
    document.body.append(outside);
    outside.focus();
    act(() => {
      dialogueSelectionStore.clear();
      selectionStore.select(IDS.layerChar);
    });
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => outside.dispatchEvent(escape));
    expect(escape.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(outside);
    if (kind === 'fold') act(() => timelineUiStore.setExpanded(true));
    else render('idle');
    expect(element('batch-time-edit-panel')).toBe(panel);
    expect(element<HTMLInputElement>('batch-time-delta-input').value).toBe(draft);
    expect(container.querySelectorAll('[data-testid="batch-time-dialogue-list"] input:checked')).toHaveLength(1);
    expect(container.querySelectorAll('[data-testid="batch-time-action-list"] input:checked')).toHaveLength(2);
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(editorProjectStore.history.getSnapshot()).toEqual(history);
    click('batch-time-apply');
    // Cross-type movement snaps the common 600ms delta to 14 frames (583ms).
    expect(rootTimes()).toEqual([0, 1000, 1083, 2083]);
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.dialogues[0]!.startMs).toBe(1083);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(history.undoCount + 1);
    outside.remove();
  });

  it('issue1543 retains the parked Spacer insertion point and invalidates consent when its plan changes', () => {
    mount();
    act(() => timelineUiStore.seek(750, 3000));
    click('timeline-batch-time-toggle');
    click('batch-time-mode-insert-gap');
    render('playing');
    act(() => timelineUiStore.seek(2000, 3000));
    render('idle');
    const before = editorProjectStore.getSnapshot();
    click('batch-time-apply');
    expect(rootTimes()).toEqual([0, 500, 1500, 2000]);
    expect(editorProjectStore.getSnapshot()!.revision).toBe(before!.revision + 1);
    act(() => editorProjectStore.undo());
    act(() => timelineUiStore.seek(0, 3000));
    click('timeline-batch-time-toggle');
    click('batch-time-mode-insert-gap');
    for (let i = 0; i < 2; i++) act(() => element('batch-time-gap-duration-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', shiftKey: true, bubbles: true })));
    const consent = () => container.querySelector<HTMLInputElement>('[data-testid="batch-time-gap-extension"] input')!;
    act(() => consent().click());
    expect(element('batch-time-apply').disabled).toBe(false);
    act(() => timelineUiStore.seek(2500, 3000));
    expect(container.querySelector('[data-testid="batch-time-gap-extension"]')).toBeNull();
    act(() => timelineUiStore.seek(0, 3000));
    expect(consent().checked).toBe(false);
    expect(element('batch-time-apply').disabled).toBe(true);
    act(() => consent().click());
    act(() => timelineUiStore.seek(1000, 3000));
    expect(consent().checked).toBe(false);
    expect(element('batch-time-apply').disabled).toBe(true);
  });

  it.each(['edit', 'undo-redo', 'fold', 'hidden', 'playback', 'target'] as const)('issue1543 cancels root preview and late pointerup/click after %s', (kind) => {
    mount();
    selectKeys([500, 1500]);
    if (kind === 'undo-redo') act(() => editorProjectStore.updateProject({ ...editorProjectStore.getSnapshot()!.project, name: 'undo fixture' }));
    const key = marker(500);
    const scale = parseFloat(key.style.left) / 500;
    pointer(key, 'pointerdown', 0);
    pointer(key, 'pointermove', scale * 125);
    expect(key.dataset.dragging).toBe('true');
    if (kind === 'edit') act(() => editorProjectStore.updateProject({ ...editorProjectStore.getSnapshot()!.project, name: 'external' }));
    if (kind === 'undo-redo') { act(() => editorProjectStore.undo()); act(() => editorProjectStore.redo()); }
    if (kind === 'fold') { act(() => timelineUiStore.setExpanded(false)); act(() => timelineUiStore.setExpanded(true)); }
    if (kind === 'hidden') { render('idle', false); render('idle'); }
    if (kind === 'playback') { render('preparing'); render('playing'); render('idle'); }
    if (kind === 'target') { act(() => selectionStore.select(IDS.layerChar)); act(() => selectionStore.select(IDS.layerAsset)); }
    const before = editorProjectStore.getSnapshot();
    const history = editorProjectStore.history.getSnapshot();
    const selected = selectionStore.getSelectedRootKeyTimes();
    expect(marker(500).dataset.dragging).toBe('false');
    pointer(key, 'pointerup', scale * 125);
    act(() => key.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })));
    expect(rootTimes()).toEqual([0, 500, 1000, 1500]);
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(editorProjectStore.history.getSnapshot()).toEqual(history);
    expect(selectionStore.getSelectedRootKeyTimes()).toEqual(selected);
  });

  it.each([[500], [500, 1500]])('issue1543 preserves valid root drag %j as one transaction and net-zero/cancel as zero', (...times) => {
    mount();
    selectKeys(times);
    const before = editorProjectStore.getSnapshot()!;
    const key = marker(500);
    const scale = parseFloat(key.style.left) / 500;
    pointer(key, 'pointerdown', 0);
    pointer(key, 'pointermove', scale * 125);
    pointer(key, 'pointerup', scale * 125);
    expect(rootTimes()).toEqual([0, ...[500, 1000, 1500].map(time => times.includes(time) ? time + 125 : time)].sort((a, b) => a - b));
    expect(editorProjectStore.getSnapshot()!.revision).toBe(before.revision + 1);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    const after = editorProjectStore.getSnapshot();
    const moved = marker(625);
    for (const cancel of ['pointerup', 'pointercancel']) {
      pointer(moved, 'pointerdown', 0);
      pointer(moved, 'pointermove', scale * 50);
      pointer(moved, 'pointermove', 0);
      pointer(moved, cancel, 0);
      expect(editorProjectStore.getSnapshot()).toBe(after);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    }
  });

  it.each(['root', 'other', 'ambiguous'] as const)('issue1543 collapsed summary resolves %s identity without retaining A', (kind) => {
    mount();
    if (kind !== 'root') act(() => {
      const current = editorProjectStore.getSnapshot()!;
      editorProjectStore.updateProject(ProjectSchema.parse({ ...current.project, shots: current.project.shots.map(shot => ({ ...shot,
        timelineEvents: [{ id: '90000000-0000-4000-8000-000000001543', type: 'visibility', layerId: IDS.layerAsset,
          startMs: kind === 'other' ? 750 : 1000, endMs: kind === 'other' ? 750 : 1000, visible: false }],
      })) }));
    });
    selectKeys([500]);
    const before = editorProjectStore.getSnapshot();
    const history = editorProjectStore.history.getSnapshot();
    act(() => container.querySelector<HTMLButtonElement>(`[data-layer-id="${IDS.layerAsset}"] .timeline-layer-disclosure`)!.click());
    const time = kind === 'other' ? 750 : 1000;
    const scale = Number(element('timeline-ruler-scroll').dataset.pixelsPerMs);
    act(() => [...container.querySelectorAll<HTMLButtonElement>(`[data-layer-id="${IDS.layerAsset}"] .timeline-layer-key`)]
      .find(button => Math.abs(parseFloat(button.style.left) - time * scale) < 0.01)!.click());
    expect(selectionStore.getSelectedRootKeyTimes()).toEqual(kind === 'root' ? [1000] : []);
    click('timeline-batch-time-toggle');
    expect(container.querySelectorAll('[data-testid="batch-time-action-list"] input:checked')).toHaveLength(kind === 'root' ? 1 : 0);
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(editorProjectStore.history.getSnapshot()).toEqual(history);
  });
  it('issue1542 does not advertise locked keys as shiftable in duration mode', () => {
    mount();
    act(() => {
      const snapshot = editorProjectStore.getSnapshot()!;
      editorProjectStore.updateProject({ ...snapshot.project, shots: snapshot.project.shots.map(shot => ({ ...shot,
        layers: shot.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, locked: true } : layer),
      })) });
    });
    click('timeline-batch-time-toggle');
    click('batch-time-mode-unify');
    const rows = [...container.querySelectorAll('[data-batch-candidate]')];
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.querySelector('input')!.disabled).toBe(true);
      expect(row.textContent).toContain('已锁定');
      expect(row.textContent).not.toContain('仅支持平移');
    }
  });
  it.each([[1000], [500, 1500]])('issue1542 seeds exactly the real root selection %j, never the whole layer', (...times) => {
    mount();
    const before = editorProjectStore.getSnapshot()!;
    selectKeys(times);
    expect(selectionStore.getSelectedRootKeyTimes()).toEqual(times);
    click('timeline-batch-time-toggle');
    const selected = [...container.querySelectorAll<HTMLInputElement>('[data-testid="batch-time-action-list"] input:checked')];
    expect(selected).toHaveLength(times.length);
    expect(editorProjectStore.getSnapshot()).toBe(before);
    act(() => [...container.querySelectorAll('button')].find(button => button.textContent === '+0.5s')!.click());
    click('batch-time-apply');
    expect(rootTimes()).toEqual([0, ...[500, 1000, 1500].map(time => times.includes(time) ? time + 1000 : time)].sort((a, b) => a - b));
    expect(editorProjectStore.getSnapshot()!.revision).toBe(before.revision + 1);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    act(() => { editorProjectStore.undo(); });
    expect(rootTimes()).toEqual([0, 500, 1000, 1500]);
    act(() => { editorProjectStore.redo(); });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  });

  it('issue1542 rejects net zero and requires extension consent in the handler itself', () => {
    mount();
    click('timeline-batch-time-toggle');
    const before = editorProjectStore.getSnapshot();
    const delta = element<HTMLInputElement>('batch-time-delta-input');
    for (let i = 0; i < 5; i++) act(() => delta.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })));
    expect(element('batch-time-apply').disabled).toBe(true);
    act(applyHandler());
    expect(editorProjectStore.getSnapshot()).toBe(before);
    click('batch-time-mode-insert-gap');
    for (let i = 0; i < 2; i++) act(() => element('batch-time-gap-duration-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', shiftKey: true, bubbles: true })));
    expect(container.querySelector('[data-testid="batch-time-gap-extension"]')).not.toBeNull();
    expect(element('batch-time-apply').disabled).toBe(true);
    act(applyHandler());
    expect(editorProjectStore.getSnapshot()).toBe(before);
    act(() => container.querySelector<HTMLInputElement>('[data-testid="batch-time-gap-extension"] input')!.click());
    click('batch-time-apply');
    expect(editorProjectStore.getSnapshot()!.revision).toBe(before!.revision + 1);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  });

  it('issue1542 rejects detached, stale revision and same-ID reopened Apply callbacks', () => {
    mount();
    click('timeline-batch-time-toggle');
    const oldApply = applyHandler();
    act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
    const initial = editorProjectStore.getSnapshot();
    act(oldApply);
    expect(editorProjectStore.getSnapshot()).toBe(initial);
    click('timeline-batch-time-toggle');
    const stale = applyHandler();
    act(() => editorProjectStore.updateProject({ ...initial!.project, name: 'changed' }));
    const changed = editorProjectStore.getSnapshot();
    expect(element('batch-time-apply').disabled).toBe(true);
    act(stale);
    act(applyHandler());
    expect(editorProjectStore.getSnapshot()).toBe(changed);
    const reopenedApply = applyHandler();
    act(() => editorProjectStore.open('D:\\PandaStage-Acceptance\\issue1527', fixture()));
    const reopened = editorProjectStore.getSnapshot();
    act(reopenedApply);
    expect(editorProjectStore.getSnapshot()).toBe(reopened);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  });

  it('issue1542 preserves the draft on hide/fold but rejects an older active callback', () => {
    mount();
    click('timeline-batch-time-toggle');
    const oldApply = applyHandler();
    const before = editorProjectStore.getSnapshot();
    act(() => timelineUiStore.setExpanded(false));
    expect(element('batch-time-apply').disabled).toBe(true);
    act(oldApply);
    expect(editorProjectStore.getSnapshot()).toBe(before);
    act(() => timelineUiStore.setExpanded(true));
    expect(element('batch-time-apply').disabled).toBe(false);
    act(oldApply);
    expect(editorProjectStore.getSnapshot()).toBe(before);
    click('batch-time-apply');
    expect(editorProjectStore.getSnapshot()!.revision).toBe(before!.revision + 1);
  });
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
