// @vitest-environment happy-dom
import { act, createElement, useSyncExternalStore, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { depthToParallaxSlider, PARALLAX_SLIDER_ZERO_POSITION, type Project } from '../../src/domain';
import { LayerBackgroundControl, type LayerBackgroundControlProps } from '../../src/renderer/features/properties/LayerBackgroundControl';
import { LayerDepthControl } from '../../src/renderer/features/properties/LayerDepthControl';
import { LayerEffectsPreviewControl } from '../../src/renderer/features/properties/LayerEffectsPreviewControl';
import { LayerOrderControls, type LayerOrderControlsProps } from '../../src/renderer/features/properties/LayerOrderControls';
import { LayerParentControl } from '../../src/renderer/features/properties/LayerParentControl';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { LayerEffectPreviewDispatch } from '../../src/renderer/stage/LayerEffectPreview';
import { depthPreviewStore } from '../../src/renderer/stores/depthPreviewStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { InspectorNumericFields } from '../../src/renderer/ui/NumericField';
import { buildProject, IDS } from './domain/testProject';

const parentCandidateId = '60000000-0000-4000-8000-000000000004';

describe('#1614 compact Properties layer details', () => {
  let host: HTMLDivElement;
  let root: Root;
  const current = () => editorProjectStore.getSnapshot()!;
  const selectedLayer = () => current().project.shots[0]!.layers.find(layer => layer.id === IDS.layerAsset)!;
  const undoCount = () => editorProjectStore.history.getSnapshot().undoCount;
  const button = (label: string) => Array.from(host.querySelectorAll('button')).find(el => el.textContent?.trim() === label)!;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    selectionStore.clear();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  });

  function mount(render: (snapshot: ReturnType<typeof current>) => ReactNode, project: Project = buildProject()) {
    function InspectorHarness() {
      const snapshot = useSyncExternalStore(editorProjectStore.subscribe, editorProjectStore.getSnapshot)!;
      return createElement(InspectorNumericFields.Provider, { value: true }, render(snapshot));
    }
    editorProjectStore.open('D:/issue1614-layer-details', project);
    shotStore.select(IDS.shot);
    selectionStore.select(IDS.layerAsset);
    timelineUiStore.seek(500, project.shots[0]!.durationMs);
    act(() => root.render(createElement(InspectorHarness)));
  }

  function setSelect(selector: string, value: string) {
    const select = host.querySelector<HTMLSelectElement>(selector)!;
    act(() => {
      select.value = value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    return select;
  }

  it('keeps the simple parent command next to the selector and places confirmation after cross-depth parameters', () => {
    const project = buildProject();
    const shot = project.shots[0]!;
    shot.layers.find(layer => layer.id === IDS.layerChar)!.depth = 120;
    shot.layers.push({ ...shot.layers.find(layer => layer.id === IDS.layerAsset)!, id: parentCandidateId, zIndex: 3, name: '道具父级' });
    mount((snapshot) => createElement(LayerParentControl, {
      layer: selectedLayer(), project: snapshot.project, shot: snapshot.project.shots[0]!,
    }), project);
    const snapshotBefore = current();
    const target = setSelect('select[aria-label="在此帧切换父级"]', parentCandidateId);
    expect(target.closest('.layer-parent-handoff-target')?.contains(button('绑定'))).toBe(true);
    const changeDepth = 'select[aria-label="跨深度处理"]';
    expect(host.querySelector(changeDepth)).toBeNull();

    setSelect('select[aria-label="在此帧切换父级"]', IDS.layerChar);
    const depthMode = setSelect(changeDepth, 'inherit');
    expect(target.closest('.layer-parent-handoff-target')?.contains(button('绑定'))).toBe(false);
    expect(depthMode.compareDocumentPosition(button('绑定')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(current()).toBe(snapshotBefore);
    act(() => button('绑定').click());
    expect(selectedLayer().parentKeys?.[0]).toMatchObject({ timeMs: 500, parentLayerId: IDS.layerChar, depthMode: 'inherit' });
    expect(selectedLayer().parentLayerId).toBeUndefined();
    expect(undoCount()).toBe(1);

    setSelect('select[aria-label="在此帧切换父级"]', '__detach__');
    act(() => button('解绑').click());
    expect(selectedLayer().parentKeys?.[0]).toMatchObject({ timeMs: 500, parentLayerId: null });
    expect(undoCount()).toBe(2);
  });

  it('draws depth fill from nonlinear zero using the real depth, including a value that shares the zero thumb step', () => {
    mount((snapshot) => createElement(LayerDepthControl, {
      layer: selectedLayer(), shot: snapshot.project.shots[0]!, snapshot,
    }));
    const track = host.querySelector<HTMLElement>('[data-testid="layer-depth-slider-control"]')!;
    const slider = host.querySelector<HTMLInputElement>('[data-testid="layer-depth-slider"]')!;
    const box = host.querySelector<HTMLInputElement>('input[aria-label="图层深度"]')!;
    const depthFill = () => host.querySelector('[data-testid="layer-depth-slider-fill"]');
    const read = (property: string) => Number.parseFloat(track.style.getPropertyValue(property));
    const zero = PARALLAX_SLIDER_ZERO_POSITION * 100;
    expect(read('--depth-zero')).toBeCloseTo(zero, 9);
    expect(zero).not.toBe(50);
    expect(depthFill()).toBeNull();
    const zeroThumb = slider.value;

    // Drive the existing depth preview owner with positive and negative depth;
    // the mounted inspector must paint the interval without a project write.
    const saved = current();
    let preview!: NonNullable<ReturnType<typeof depthPreviewStore.begin>>;
    act(() => {
      preview = depthPreviewStore.begin(IDS.layerAsset, 0)!;
      preview.setDepth(0.01);
    });
    expect(slider.value).toBe(zeroThumb);
    expect(depthFill()).not.toBeNull();
    expect(read('--depth-span-start')).toBeCloseTo(zero, 9);
    expect(read('--depth-span-end')).toBeGreaterThan(zero);
    expect(current()).toBe(saved);

    act(() => preview.setDepth(-200));
    expect(read('--depth-span-start')).toBeCloseTo(depthToParallaxSlider(-200) * 100, 9);
    expect(read('--depth-span-end')).toBeCloseTo(zero, 9);
    expect(undoCount()).toBe(0);
    act(() => preview.cancel());
    expect(depthFill()).toBeNull();

    act(() => {
      box.focus();
      box.value = '120';
      box.blur();
    });
    expect(slider.getAttribute('aria-valuetext')).toBe('120');
    expect(read('--depth-span-start')).toBeCloseTo(zero, 9);
    expect(selectedLayer().depth).toBe(120);
    expect(undoCount()).toBe(1);
  });

  it('keeps effects drafts grouped, cancels preview on outer collapse, and applies one undoable edit', () => {
    const dispatch = vi.fn();
    mount((snapshot) => createElement(
      LayerEffectPreviewDispatch.Provider, { value: dispatch },
      createElement('details', { open: true, 'data-testid': 'effects-group' },
        createElement(LayerEffectsPreviewControl, { snapshot, shotId: IDS.shot, layer: selectedLayer() })),
    ));
    const group = host.querySelector<HTMLDetailsElement>('[data-testid="effects-group"]')!;
    const panel = host.querySelector<HTMLDetailsElement>('[data-testid="layer-effects-preview"]')!;
    act(() => { panel.open = true; });
    expect(host.textContent).not.toContain('合成与轮廓');
    expect(host.querySelector('input[aria-label="外发光颜色"]')).not.toBeNull();
    expect(host.querySelector('input[aria-label="描边颜色"]')).not.toBeNull();
    expect(host.querySelector('input[aria-label="剪影颜色"]')).toBeNull();

    const snapshotBefore = current();
    const blendSelector = '.layer-effect-property select';
    setSelect(blendSelector, 'multiply');
    act(() => button('预览').click());
    expect(dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ effects: expect.objectContaining({ blend: 'multiply' }) }));
    expect(current()).toBe(snapshotBefore);
    act(() => {
      group.open = false;
      group.dispatchEvent(new Event('toggle'));
    });
    expect(dispatch).toHaveBeenLastCalledWith(null);
    expect(undoCount()).toBe(0);
    act(() => { group.open = true; });
    expect(host.querySelector<HTMLSelectElement>(blendSelector)?.value).toBe('normal');

    setSelect(blendSelector, 'screen');
    act(() => host.querySelector<HTMLInputElement>('.layer-effect-check input')!.click());
    expect(host.querySelector('input[aria-label="剪影颜色"]')).not.toBeNull();
    expect(current()).toBe(snapshotBefore);
    act(() => button('应用').click());
    expect(selectedLayer().visualEffects).toMatchObject({ blend: 'screen', silhouette: '#000000' });
    expect(undoCount()).toBe(1);
  });

  it('keeps the full real background name and existing copy/paste commands with compact icon buttons', () => {
    const project = buildProject();
    const label = '长背景名字 · 第1帧 · 第1帧';
    project.shots[0]!.layers[0]!.name = label;
    mount(() => [
      createElement<LayerBackgroundControlProps>(LayerBackgroundControl, { key: 'background', presentation: 'landscape', compact: true }),
      createElement<LayerOrderControlsProps>(LayerOrderControls, { key: 'layer', organizationDocked: true }),
    ], project);
    const background = host.querySelector<HTMLElement>('[data-testid="current-background-name"]')!;
    expect(background.textContent).toBe(label);
    expect(background.title).toBe(label);
    expect(host.querySelector('[data-testid="select-current-shot-background"] > span > svg')).not.toBeNull();
    expect(button('复制图层').querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    expect(button('粘贴图层').disabled).toBe(true);
    const before = current();
    act(() => button('复制图层').click());
    expect(current()).toBe(before);
    expect(button('粘贴图层').disabled).toBe(false);
    act(() => button('粘贴图层').click());
    expect(current().project.shots[0]!.layers.length).toBe(before.project.shots[0]!.layers.length + 1);
    expect(undoCount()).toBe(1);
  });
});
