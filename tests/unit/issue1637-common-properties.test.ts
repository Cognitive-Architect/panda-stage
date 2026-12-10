// @vitest-environment happy-dom
import { act, createElement, useContext, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { evaluateShotAtTime, ProjectSchema, ShotService, type Project } from '../../src/domain';
import { CanvasPropertyPreviewContext, CanvasPropertyPreviewProvider, type CanvasPropertyPreview } from '../../src/renderer/features/properties/CanvasPropertyPreview';
import { ShotLayerListPanel } from '../../src/renderer/features/properties/ShotLayerListPanel';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { RightInspector, type RightInspectorProps } from '../../src/renderer/shell/RightInspector';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildProject, IDS } from './domain/testProject';

const B = '60000000-0000-4000-8000-0000000000b1';
const C = '60000000-0000-4000-8000-0000000000c1';
const A = IDS.layerAsset;
const targets = [A, B, C];
const initialXs = [100.123456789, 200.234567891, 300.345678912];
const initialYs = [310.11223344, 420.22334455, 530.33445566];

function fixture() {
  const project = buildProject();
  const shot = project.shots[0]!;
  const asset = shot.layers.find(layer => layer.id === A)!;
  shot.layers = [
    ...shot.layers.filter(layer => layer.id !== A),
    ...targets.map((id, i) => ({
      ...asset, id, x: initialXs[i]!, y: initialYs[i]!, name: ['样本 A', '筛选外 B', '样本 C'][i]!,
      zIndex: i + 3, opacity: 0.75, depth: 0, locked: i === 1,
    })),
  ];
  return ProjectSchema.parse(project);
}

function setInput(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('#1637 common inspector properties', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let preview: CanvasPropertyPreview | null;
  const before = () => editorProjectStore.getSnapshot()!;
  const history = () => editorProjectStore.history.getSnapshot().undoCount;
  const coordinate = (project: Project, axis: 'x' | 'y', timeMs = 0) => {
    const layers = evaluateShotAtTime(project.shots[0]!, timeMs, project).layers;
    return targets.map(id => layers.find(layer => layer.id === id)![axis]);
  };
  const field = (key: string) => host.querySelector<HTMLInputElement>(`[data-testid="batch-property-${key}"]`)!;
  const rowButton = (id: string) => host.querySelector<HTMLButtonElement>(
    `[data-testid="layer-list-row-${id}"] .workbench-layer-name`,
  )!;
  const batchControls = () => host.querySelector('[data-testid="batch-property-controls"]');
  const xScrub = () => host.querySelector<HTMLButtonElement>(
    '[data-testid="batch-property-row-x"] button',
  )!;
  const edit = (input: HTMLInputElement, value: string) => act(() => {
    input.focus();
    setInput(input, value);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  });

  function PreviewObserver(): ReactNode {
    preview = useContext(CanvasPropertyPreviewContext);
    return null;
  }

  function mount() {
    act(() => root.render(createElement(CanvasPropertyPreviewProvider, {
      children: [
        createElement(ShotLayerListPanel, { key: 'layers' }),
        createElement<RightInspectorProps>(RightInspector, { key: 'props', embedded: true, layerListDocked: true, shellMode: 'landscape' }),
        createElement(PreviewObserver, { key: 'preview' }),
      ],
    })));
  }

  function selectThree() {
    act(() => rowButton(A).click());
    act(() => rowButton(B).dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true })));
    act(() => rowButton(C).dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true })));
  }

  function dragControl() {
    const button = xScrub();
    let capture = false;
    Object.assign(button, {
      setPointerCapture: () => { capture = true; },
      hasPointerCapture: () => capture,
      releasePointerCapture: () => { capture = false; },
      getClientRects: () => [new DOMRect(0, 0, 29, 29)],
    });
    return (type: string, x: number) => {
      button.dispatchEvent(new PointerEvent(type, {
        bubbles: true, isPrimary: true, button: 0, pointerId: 8, clientX: x, pointerType: 'mouse',
      }));
    };
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('pandaStage', { assets: { readThumbnail: vi.fn(async () => ({ ok: true, status: 'missing' })) } });
    editorProjectStore.open('D:/issue1637-batch', fixture());
    shotStore.select(IDS.shot);
    timelineUiStore.resetForShot();
    timelineUiStore.setLayerMotionAutoKey(false);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    preview = null;
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    editorProjectStore.clear();
    selectionStore.clear();
    timelineUiStore.setLayerMotionAutoKey(false);
    vi.unstubAllGlobals();
  });

  it('uses the formal set, including a filter-hidden locked layer, while absolute edits and Undo/Redo affect only eligible layers', () => {
    mount();
    act(() => rowButton(A).click());
    expect(batchControls()).toBeNull();
    expect(host.querySelector('[data-testid="layer-transform-x"]')).not.toBeNull();
    selectThree();
    const ids = selectionStore.getSelectedLayerIds();
    const anchor = selectionStore.getSelectionAnchorLayerId();
    expect(ids).toEqual(targets);
    expect(selectionStore.getSelectedLayerId()).toBe(C);
    expect(host.querySelector('[data-testid="layer-transform-x"]')).toBeNull();
    expect(host.querySelector('[data-testid="right-inspector-object-menu-trigger"]')).toBeNull();
    const management = host.querySelector<HTMLDetailsElement>('[data-testid="batch-layer-controls"]')!;
    act(() => { management.open = true; management.dispatchEvent(new Event('toggle')); });
    expect(management.querySelector('input[type="checkbox"]')).toBeNull();
    expect(management.textContent).toContain('复制动画实例');
    expect(management.textContent).toContain('重置中心点');
    expect(management.textContent).toContain('删除图层');

    act(() => host.querySelector<HTMLButtonElement>('[data-testid="layer-search-toggle"]')!.click());
    act(() => setInput(host.querySelector<HTMLInputElement>('[data-testid="layer-search-input"]')!, '样本'));
    expect(rowButton(B)).toBeNull();
    expect(batchControls()?.textContent).toContain('已选 3 项');
    expect(field('x').value).toBe('');
    expect(field('x').placeholder).toBe('—');
    expect(field('opacity').value).toBe('75');
    expect(host.querySelector('[data-testid="batch-property-shared-scope"]')?.textContent).toContain('2/3');
    const initial = before().project;
    edit(field('x'), '50');
    expect(coordinate(before().project, 'x')).toEqual([50, initialXs[1], 50]);
    expect(coordinate(before().project, 'y')).toEqual(initialYs);
    expect(history()).toBe(1);
    expect(selectionStore.getSelectedLayerIds()).toBe(ids);
    expect(selectionStore.getSelectionAnchorLayerId()).toBe(anchor);
    act(() => editorProjectStore.undo());
    expect(before().project).toEqual(initial);
    act(() => editorProjectStore.redo());
    expect(coordinate(before().project, 'x')).toEqual([50, initialXs[1], 50]);
    expect(history()).toBe(1);
  });

  it('publishes the same full-precision multi-layer preview without writes and only commits once on release', () => {
    mount(); selectThree();
    const initial = before();
    const expected = [initialXs[0]! + 50, initialXs[1], initialXs[2]! + 50];
    const drag = dragControl();
    act(() => drag('pointerdown', 10));
    act(() => drag('pointermove', 110));
    expect(before()).toBe(initial);
    expect(history()).toBe(0);
    expect(coordinate(preview!.project, 'x')).toEqual(expected);
    expect(coordinate(preview!.project, 'y')).toEqual(initialYs);
    expect(preview?.batchScope?.ids).toBe(selectionStore.getSelectedLayerIds());
    act(() => drag('pointerup', 110));
    expect(preview).toBeNull();
    expect(history()).toBe(1);
    expect(coordinate(before().project, 'x')).toEqual(expected);
    expect(coordinate(before().project, 'y')).toEqual(initialYs);
  });

  it.each(['Enter', 'ArrowUp', 'ArrowDown', 'Tab', 'blur', 'input'] as const)(
    'does not turn a focused relative drag into an absolute edit on %s',
    key => {
      mount(); selectThree();
      const initial = before();
      const input = field('x');
      const drag = dragControl();
      act(() => input.focus());
      act(() => drag('pointerdown', 10));
      act(() => drag('pointermove', 110));
      const expected = [initialXs[0]! + 50, initialXs[1], initialXs[2]! + 50];
      expect(document.activeElement).toBe(input);
      expect(input.value).toBe('+50');
      expect(coordinate(preview!.project, 'x')).toEqual(expected);

      act(() => {
        if (key === 'blur') {
          field('y').focus();
        } else if (key === 'input') {
          setInput(input, '125');
        } else {
          const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
          input.dispatchEvent(event);
          if (key === 'Tab') {
            expect(event.defaultPrevented).toBe(false);
            field('y').focus(); // happy-dom does not perform the Tab default action.
          }
        }
      });
      expect(before()).toBe(initial);
      expect(history()).toBe(0);
      expect(coordinate(preview!.project, 'x')).toEqual(expected);
      expect(input.value).toBe('+50');

      act(() => drag('pointerup', 110));
      act(() => field('y').focus());
      expect(preview).toBeNull();
      expect(history()).toBe(1);
      expect(coordinate(before().project, 'x')).toEqual(expected);
      expect(coordinate(before().project, 'y')).toEqual(initialYs);
      act(() => editorProjectStore.undo());
      expect(before().project).toEqual(initial.project);
    },
  );

  it('clears a cancelled relative drag after focus moves and still accepts the next absolute edit', () => {
    mount(); selectThree();
    const initial = before();
    const input = field('x');
    const drag = dragControl();
    act(() => input.focus());
    act(() => drag('pointerdown', 10));
    act(() => drag('pointermove', 110));
    expect(input.value).toBe('+50');
    expect(preview).not.toBeNull();
    act(() => field('y').focus());
    act(() => drag('pointercancel', 110));
    act(() => drag('pointerup', 110));
    expect(preview).toBeNull();
    expect(before()).toBe(initial);
    expect(history()).toBe(0);
    expect(input.value).toBe('');

    edit(input, '50');
    expect(coordinate(before().project, 'x')).toEqual([50, initialXs[1], 50]);
    expect(history()).toBe(1);
  });

  it('does not write for Escape, invalid values, net-zero, or a stale selection/time/Auto Key gesture', () => {
    mount(); selectThree();
    const initial = before();
    let drag = dragControl();
    act(() => drag('pointerdown', 20));
    act(() => drag('pointermove', 64));
    expect(preview).not.toBeNull();
    act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    act(() => drag('pointerup', 64));
    expect(preview).toBeNull();
    expect(before()).toBe(initial);
    edit(field('opacity'), '101');
    expect(before()).toBe(initial);
    drag = dragControl();
    act(() => drag('pointerdown', 20));
    act(() => drag('pointermove', 64));
    act(() => drag('pointermove', 20));
    expect(preview).toBeNull();
    act(() => drag('pointerup', 20));
    expect(before()).toBe(initial);

    for (const change of [
      () => timelineUiStore.seek(500, 3000),
      () => timelineUiStore.setLayerMotionAutoKey(true),
      () => selectionStore.toggleLayerSelection(B),
    ]) {
      drag = dragControl();
      act(() => drag('pointerdown', 20));
      act(() => drag('pointermove', 64));
      expect(preview).not.toBeNull();
      act(() => { change(); drag('pointerup', 64); });
      expect(preview).toBeNull();
      expect(before()).toBe(initial);
      expect(history()).toBe(0);
    }
  });

  it('discards a captured preview on a same-root reopen and on a switch to another shot', () => {
    const original = new ShotService().create(fixture(), { name: '另一个镜头', durationMs: 3000 });
    editorProjectStore.open('D:/issue1637-batch', original);
    shotStore.select(IDS.shot);
    mount(); selectThree();
    let drag = dragControl();
    act(() => drag('pointerdown', 20));
    act(() => drag('pointermove', 64));
    expect(preview).not.toBeNull();
    const oldInstance = editorProjectStore.getProjectInstanceId();
    act(() => {
      editorProjectStore.open('D:/issue1637-batch', original);
      shotStore.select(IDS.shot);
      selectionStore.setSelectedLayerIds(targets, C);
      drag('pointerup', 64);
    });
    expect(editorProjectStore.getProjectInstanceId()).not.toBe(oldInstance);
    expect(preview).toBeNull();
    expect(coordinate(before().project, 'x')).toEqual(initialXs);
    expect(history()).toBe(0);

    drag = dragControl();
    act(() => drag('pointerdown', 20));
    act(() => drag('pointermove', 64));
    expect(preview).not.toBeNull();
    const initial = before();
    act(() => { shotStore.select(original.shots[1]!.id); drag('pointerup', 64); });
    expect(preview).toBeNull();
    expect(before()).toBe(initial);
    expect(history()).toBe(0);
    expect(batchControls()).toBeNull();
  });


  it('turns on the existing Auto Key mode without dismantling multi-selection and writes only eligible layer keys', () => {
    mount(); selectThree();
    act(() => timelineUiStore.seek(500, 3000));
    const ids = selectionStore.getSelectedLayerIds();
    const initial = before();
    const autoKey = host.querySelector<HTMLButtonElement>('[data-testid="batch-property-auto-key"]')!;
    expect(autoKey.getAttribute('aria-pressed')).toBe('false');
    act(() => autoKey.click());
    expect(autoKey.getAttribute('aria-pressed')).toBe('true');
    expect(before()).toBe(initial);
    expect(selectionStore.getSelectedLayerIds()).toBe(ids);
    edit(field('x'), '625');
    expect(history()).toBe(1);
    expect(coordinate(before().project, 'x', 500)).toEqual([625, initialXs[1], 625]);
    expect(coordinate(before().project, 'x', 0)).toEqual(initialXs);
    expect(coordinate(before().project, 'y', 500)).toEqual(initialYs);
  });

});
