// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LayerService, ProjectSchema } from '../../src/domain';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { RightInspector, type RightInspectorProps } from '../../src/renderer/shell/RightInspector';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { layerStore } from '../../src/renderer/stores/layerStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { NumericField } from '../../src/renderer/ui/NumericField';
import { buildProject, IDS } from './domain/testProject';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

afterEach(() => {
  selectionStore.clear();
  editorProjectStore.clear();
  timelineUiStore.setLayerMotionAutoKey(false);
  vi.restoreAllMocks();
});

function setNativeInput(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('issue #1587 R04 & #1588 property precision, menus, and animation states', () => {
  it('R04: NumericField ArrowUp/Down starts from full scrubStartValue precision unless text was actively edited, preserves Shift/Alt and net-zero', async () => {
    const commits: number[] = [];
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const renderField = (opts: {
      value: string;
      scrubStartValue?: number;
      min?: number;
      max?: number;
      disabled?: boolean;
      inertParent?: boolean;
    }) =>
      root.render(
        createElement(
          'div',
          { inert: opts.inertParent || undefined },
          createElement(NumericField, {
            label: '缩放 %',
            scrubLabel: '%',
            value: opts.value,
            scrubStartValue: opts.scrubStartValue,
            step: 1,
            min: opts.min,
            max: opts.max,
            disabled: opts.disabled,
            scope: 'r04-test',
            testId: 'r04-scale',
            onCommit: (next) => commits.push(next),
          }),
        ),
      );

    try {
      // True value is 100.034%, displayed rounded as "100"
      await act(async () => renderField({ value: '100', scrubStartValue: 100.034, min: 1, max: 500 }));
      const input = () => host.querySelector<HTMLInputElement>('[data-testid="r04-scale"]')!;

      // Unmodified text + ArrowUp -> 101.034 (NOT 101)
      await act(async () => {
        input().focus();
        input().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
      });
      expect(commits).toEqual([101.034]);

      // Shift + ArrowUp -> +10 -> 110.034
      await act(async () => {
        input().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', shiftKey: true, bubbles: true, cancelable: true }));
      });
      expect(commits.at(-1)).toBe(110.034);

      // Alt + ArrowDown -> -0.1 -> 99.934
      await act(async () => {
        input().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true, cancelable: true }));
      });
      expect(commits.at(-1)).toBe(99.934);

      // Actively edited valid text ("120.5") + ArrowUp -> steps from typed value (121.5)
      await act(async () => {
        setNativeInput(input(), '120.5');
      });
      await act(async () => {
        input().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
      });
      expect(commits.at(-1)).toBe(121.5);

      // Boundary net-zero: already at max 500 -> ArrowUp produces 0 commits
      commits.length = 0;
      await act(async () => renderField({ value: '500', scrubStartValue: 500, min: 1, max: 500 }));
      await act(async () => {
        input().focus();
        input().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
      });
      expect(commits).toEqual([]);

      // Inert parent -> ArrowUp blocked
      await act(async () => renderField({ value: '100', scrubStartValue: 100.034, min: 1, max: 500, inertParent: true }));
      await act(async () => {
        input().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
      });
      expect(commits).toEqual([]);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('R04 + #1588: ordinary image ArrowUp preserves full-precision scale with single History, distinguishes static/evaluated/key states, and supports non-zero time keyframe + property menu operations', async () => {
    vi.stubGlobal('pandaStage', {
      assets: { readThumbnail: vi.fn(async () => ({ ok: true, status: 'missing' })) },
    });
    const base = buildProject();
    // Set layerAsset scaleX/scaleY to high precision 1.00034 (100.034%)
    const project = ProjectSchema.parse({
      ...base,
      shots: base.shots.map((shot) =>
        shot.id !== IDS.shot
          ? shot
          : {
              ...shot,
              layers: shot.layers.map((layer) =>
                layer.id === IDS.layerAsset
                  ? { ...layer, x: 420, y: 300, scaleX: 1.00034, scaleY: 1.00034, rotationDeg: 10, depth: 0 }
                  : layer,
              ),
            },
      ),
    });
    // Add a second ordinary image layer for same-space copy/paste verification
    const layerService = new LayerService();
    const withSecond = layerService.createFromAsset(project, IDS.shot, {
      version: 2,
      type: 'asset-image',
      assetId: IDS.assetChar2,
      position: { x: 800, y: 500 },
    });
    const layerBId = withSecond.layer.id;

    editorProjectStore.open('D:/issue1587-1588', withSecond.project);
    shotStore.select(IDS.shot);
    selectionStore.select(IDS.layerAsset);
    timelineUiStore.seek(0, 3000);

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const getLayer = (id: string) =>
      editorProjectStore.getSnapshot()!.project.shots[0]!.layers.find((l) => l.id === id)!;

    try {
      await act(async () =>
        root.render(
          createElement<RightInspectorProps>(RightInspector, {
            embedded: true,
            shellMode: 'landscape',
            layerListDocked: true,
          }),
        ),
      );

      // 1) R04 on real ordinary image scale: displayed as "100", true scaleX = 1.00034 -> ArrowUp gives 1.01034 with 1 History
      const scaleInput = () => host.querySelector<HTMLInputElement>('[data-testid="layer-transform-scale"] input')!;
      expect(scaleInput().value).toBe('100');
      await act(async () => {
        scaleInput().focus();
        scaleInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
      });
      expect(getLayer(IDS.layerAsset).scaleX).toBeCloseTo(1.01034, 5);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
      await act(async () => {
        editorProjectStore.undo();
      });
      expect(getLayer(IDS.layerAsset).scaleX).toBeCloseTo(1.00034, 5);

      // 2) Static state -> add motion keys at t=0 and t=1000ms -> verify key vs evaluated states and blur safety
      const keySection = () => host.querySelector<HTMLElement>('[data-testid="inspector-image-keyframes"]')!;
      expect(keySection().textContent).toContain('未设关键帧');
      const statusBadges = () =>
        [...host.querySelectorAll<HTMLElement>('.image-property-animation-status')].map((el) => el.dataset.animationState);
      expect(statusBadges()).toEqual(['static', 'static', 'static']);

      // Author real composite root motion keys at t=0 (x=420) and t=1000ms (x=620)
      await act(async () => {
        layerStore.applyMotionTransform(IDS.layerAsset, 0, true, { x: 420, y: 300 });
        layerStore.applyMotionTransform(IDS.layerAsset, 1000, true, { x: 620, y: 300 });
      });

      // At t=0 (on key): position state is 'key'
      expect(keySection().textContent).toContain('当前有键');
      expect(host.querySelector<HTMLElement>('.image-property-animation-status')?.dataset.animationState).toBe('key');

      // Seek to t=500ms (evaluated between 0 and 1000ms -> x=520): state is 'evaluated'
      await act(async () => {
        timelineUiStore.seek(500, 3000);
      });
      expect(keySection().textContent).toContain('当前无键');
      expect(host.querySelector<HTMLElement>('.image-property-animation-status')?.dataset.animationState).toBe('evaluated');
      const xInput = () => host.querySelector<HTMLInputElement>('[data-testid="layer-transform-x"]')!;
      expect(Number(xInput().value)).toBeCloseTo(520, 1);

      // Focus + blur on evaluated field at t=500ms MUST NOT overwrite base pose (x=420) or bump revision
      const revBeforeBlur = editorProjectStore.getSnapshot()!.revision;
      await act(async () => {
        xInput().focus();
        xInput().blur();
      });
      expect(editorProjectStore.getSnapshot()!.revision).toBe(revBeforeBlur);
      expect(getLayer(IDS.layerAsset).x).toBe(420);

      // 3) Property context menu is available at non-zero animated time t=500ms: copy X (520) -> switch to layerB -> paste X -> 520!
      const xScrubBtn = () => host.querySelector<HTMLButtonElement>('button[aria-label="X（中心）拖动调值"]')!;
      await act(async () => {
        xScrubBtn().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      });
      const copyItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
        (el) => el.textContent === '复制属性值',
      );
      expect(copyItem).toBeDefined();
      await act(async () => copyItem!.click());

      // Switch to layerB at t=0 and paste X -> layerB.x becomes 520
      await act(async () => {
        timelineUiStore.seek(0, 3000);
        selectionStore.select(layerBId);
      });
      await act(async () => {
        xScrubBtn().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      });
      const pasteItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
        (el) => el.textContent === '粘贴属性值',
      );
      expect(pasteItem).toBeDefined();
      expect(pasteItem!.getAttribute('aria-disabled')).not.toBe('true');
      await act(async () => pasteItem!.click());
      expect(getLayer(layerBId).x).toBeCloseTo(520, 1);

      // Trying to paste X clipboard onto Rotation must stay disabled (type/unit mismatch)
      const rotScrubBtn = () => host.querySelector<HTMLButtonElement>('button[aria-label="旋转角度拖动调值"]')!;
      await act(async () => {
        rotScrubBtn().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      });
      const pasteRotItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
        (el) => el.textContent === '粘贴属性值',
      );
      expect(pasteRotItem).toBeDefined();
      expect(pasteRotItem!.getAttribute('data-disabled')).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
