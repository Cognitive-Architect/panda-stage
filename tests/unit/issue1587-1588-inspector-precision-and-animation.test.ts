// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { frameTimeMs, LayerService, layerCompositeKeyTimes, ProjectSchema, recognizePositionChain } from '../../src/domain';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { RightInspector, type RightInspectorProps } from '../../src/renderer/shell/RightInspector';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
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

async function openDropdown(trigger: HTMLElement): Promise<void> {
  await act(async () => {
    trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, isPrimary: true, pointerType: 'mouse' }));
  });
}

async function clickMenuItem(label: string): Promise<void> {
  const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (el) => el.textContent?.trim() === label,
  );
  expect(item, `expected menuitem "${label}"`).toBeDefined();
  await act(async () => item!.click());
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

  it('F019 + F023: silences normal/no-op compact transform status while preserving errors, and provides accessible lock/delete object menu with 1-History Undo', async () => {
    vi.stubGlobal('pandaStage', {
      assets: { readThumbnail: vi.fn(async () => ({ ok: true, status: 'missing' })) },
    });
    const project = buildProject();
    editorProjectStore.open('D:/issue1587-f019-f023', project);
    shotStore.select(IDS.shot);
    selectionStore.select(IDS.layerAsset);
    timelineUiStore.seek(0, 3000);

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const getLayer = (id: string) =>
      editorProjectStore.getSnapshot()!.project.shots[0]!.layers.find((l) => l.id === id);

    try {
      await act(async () =>
        root.render(
          createElement<RightInspectorProps>(RightInspector, {


            layerListDocked: true,
          }),
        ),
      );

      // Normal commit in compact mode stays quiet (no process chatter)
      const xInput = () => host.querySelector<HTMLInputElement>('[data-testid="layer-transform-x"]')!;
      await act(async () => {
        xInput().focus();
        setNativeInput(xInput(), '512');
        xInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      });
      expect(getLayer(IDS.layerAsset)?.x).toBe(512);
      expect(host.querySelector('[data-testid="layer-transform-status"]')?.textContent ?? '').toBe('');

      const revision = editorProjectStore.getSnapshot()!.revision;
      await act(async () => setNativeInput(xInput(), 'invalid'));
      await act(async () => {
        xInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      });
      expect(xInput().value).toBe('invalid');
      expect(xInput().getAttribute('aria-invalid')).toBe('true');
      expect(editorProjectStore.getSnapshot()!.revision).toBe(revision);
      await act(async () => {
        xInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(xInput().value).toBe('512');

      // F023: Compact identity "更多" menu locks, disables delete when locked, unlocks, and deletes in 1 History + Undo
      const objMenuTrigger = () => host.querySelector<HTMLButtonElement>('[data-testid="right-inspector-object-menu-trigger"]')!;
      expect(objMenuTrigger()).not.toBeNull();
      await openDropdown(objMenuTrigger());
      await clickMenuItem('锁定图层');
      expect(getLayer(IDS.layerAsset)?.locked).toBe(true);

      await openDropdown(objMenuTrigger());
      const disabledDelete = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
        (el) => el.textContent?.trim() === '删除图层',
      );
      expect(disabledDelete?.getAttribute('data-disabled')).not.toBeNull();
      await clickMenuItem('解锁图层');
      expect(getLayer(IDS.layerAsset)?.locked).toBe(false);

      const undoBeforeDelete = editorProjectStore.history.getSnapshot().undoCount;
      await openDropdown(objMenuTrigger());
      await clickMenuItem('删除图层');
      expect(getLayer(IDS.layerAsset)).toBeUndefined();
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBeforeDelete + 1);

      await act(async () => {
        editorProjectStore.undo();
      });
      expect(getLayer(IDS.layerAsset)).toBeDefined();

      // Background layer does not expose delete object menu
      await act(async () => selectionStore.selectBackground());
      expect(host.querySelector('[data-testid="right-inspector-object-menu-trigger"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('S5 / F021 + F020: a fresh ordinary image keeps its base pose, explicitly adds F0/F118 transform keys, and retains non-zero Position tools', async () => {
    vi.stubGlobal('pandaStage', {
      assets: { readThumbnail: vi.fn(async () => ({ ok: true, status: 'missing' })) },
    });
    const base = buildProject();
    const durationMs = 5000;
    const project = ProjectSchema.parse({ ...base, shots: base.shots.map(shot => ({ ...shot, durationMs })) });
    const layerService = new LayerService();
    const created = layerService.createFromAsset(project, IDS.shot, {
      version: 2,
      type: 'asset-image',
      assetId: IDS.assetBg,
      position: { x: 400, y: 300 },
    });
    const freshLayerId = created.layer.id;
    expect(created.layer.depth).toBeUndefined();
    expect(created.layer.parentLayerId).toBeUndefined();

    editorProjectStore.open('D:/issue1588-f021-fresh', created.project);
    shotStore.select(IDS.shot);
    selectionStore.select(freshLayerId);
    timelineUiStore.seek(0, durationMs);

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const getFreshLayer = () =>
      editorProjectStore.getSnapshot()!.project.shots[0]!.layers.find((l) => l.id === freshLayerId)!;
    const keySection = () => host.querySelector<HTMLElement>('[data-testid="inspector-image-keyframes"]')!;

    try {
      await act(async () =>
        root.render(
          createElement<RightInspectorProps>(RightInspector, {


            layerListDocked: true,
          }),
        ),
      );

      const positionRow = host.querySelector('[data-testid="layer-transform-position"]')!;
      expect(positionRow.lastElementChild?.getAttribute('data-animation-state')).toBe('static');
      expect(positionRow.querySelector('.ui-numeric-field')?.firstElementChild?.tagName).toBe('INPUT');
      expect(host.querySelectorAll('.image-property-animation-status')).toHaveLength(1);

      const trigger = () => host.querySelector<HTMLButtonElement>('[data-testid="inspector-image-keyframe-menu-trigger"]')!;
      const baseLayer = getFreshLayer();
      const baseEvents = editorProjectStore.getSnapshot()!.project.shots[0]!.timelineEvents;
      const basePose = { x: baseLayer.x, y: baseLayer.y, scaleX: baseLayer.scaleX,
        scaleY: baseLayer.scaleY, rotationDeg: baseLayer.rotationDeg };
      expect(keySection().textContent).toContain('0:00 基础姿态');
      expect(keySection().textContent).not.toContain('非零帧可加键');
      expect(keySection().dataset.keyState).toBe('static');
      expect(layerCompositeKeyTimes(baseLayer)).toEqual([]);

      // The explicit operation, not simply arriving at F0, creates the native layer key.
      for (const frame of [0, 118]) {
        const timeMs = frameTimeMs(frame);
        await act(async () => timelineUiStore.seek(timeMs, durationMs));
        await openDropdown(trigger());
        await clickMenuItem('添加变换关键帧');
        // The native service seeds the hold at F0 when its first authored key is later.
        expect(layerCompositeKeyTimes(getFreshLayer())).toEqual(frame === 0 ? [0] : [0, timeMs]);
        expect(editorProjectStore.getSnapshot()!.project.shots[0]!.timelineEvents).toEqual(baseEvents);
        expect(getFreshLayer()).toMatchObject(basePose);
        expect(getFreshLayer().depth).toBeUndefined();
        expect(keySection().dataset.keyState).toBe('key');
        expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
        await act(async () => editorProjectStore.undo());
        expect(layerCompositeKeyTimes(getFreshLayer())).toEqual([]);
        expect(keySection().dataset.keyState).toBe('static');
      }

      // The existing explicit Position authoring path is still available at non-zero time.
      await act(async () => timelineUiStore.seek(500, durationMs));
      expect(trigger()).not.toBeNull();
      expect(trigger().textContent).toContain('关键帧');
      await openDropdown(trigger());
      await clickMenuItem('添加位置关键帧');

      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
      expect(getFreshLayer().depth).toBeUndefined();
      const chain1 = recognizePositionChain({
        shot: editorProjectStore.getSnapshot()!.project.shots[0]!,
        layer: getFreshLayer(),
      });
      expect(chain1.status).not.toBe('playback-only');
      if (chain1.status !== 'playback-only') {
        expect(chain1.chain.points.filter((p) => p.kind === 'key').map((p) => p.timeMs)).toEqual([500]);
      }
      expect(keySection().dataset.keyState).toBe('key');
      expect(trigger().title).toBe('当前有键');
      expect(host.querySelector<HTMLElement>('.image-property-animation-status')?.dataset.animationState).toBe('key');

      // Seek to 1000ms -> add second key via UI menu
      await act(async () => timelineUiStore.seek(1000, durationMs));
      await openDropdown(trigger());
      await clickMenuItem('添加位置关键帧');

      // Seek to 750ms -> evaluated state (distinct from static and key!)
      await act(async () => timelineUiStore.seek(750, durationMs));
      expect(keySection().textContent).not.toContain('当前无键');
      expect(trigger().title).toBe('当前无键');
      expect(keySection().dataset.keyState).toBe('evaluated');
      expect(host.querySelector<HTMLElement>('.image-property-animation-status')?.dataset.animationState).toBe('evaluated');

      // Jump to previous key (500ms) and delete it via UI menu -> Undo restores
      await openDropdown(trigger());
      await clickMenuItem('上一个关键帧');
      expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(500);
      expect(keySection().dataset.keyState).toBe('key');
      expect(trigger().title).toBe('当前有键');

      await openDropdown(trigger());
      await clickMenuItem('删除当前关键帧');
      const chainAfterDelete = recognizePositionChain({
        shot: editorProjectStore.getSnapshot()!.project.shots[0]!,
        layer: getFreshLayer(),
      });
      if (chainAfterDelete.status !== 'playback-only') {
        expect(chainAfterDelete.chain.points.filter((p) => p.kind === 'key').map((p) => p.timeMs)).toEqual([1000]);
      }

      await act(async () => editorProjectStore.undo());
      const chainAfterUndo = recognizePositionChain({
        shot: editorProjectStore.getSnapshot()!.project.shots[0]!,
        layer: getFreshLayer(),
      });
      if (chainAfterUndo.status !== 'playback-only') {
        expect(chainAfterUndo.chain.points.filter((p) => p.kind === 'key').map((p) => p.timeMs)).toEqual([500, 1000]);
      }
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('R04 + #1588: root-motion ordinary image preserves full-precision scale, creates real keys via UI menu, distinguishes static/evaluated/key states, and supports non-zero time property menu operations', async () => {
    vi.stubGlobal('pandaStage', {
      assets: { readThumbnail: vi.fn(async () => ({ ok: true, status: 'missing' })) },
    });
    const base = buildProject();
    // Set layerAsset scaleX/scaleY to high precision 1.00034 (100.034%) with depth: 0 (root-motion eligible)
    const project = ProjectSchema.parse({
      ...base,
      shots: base.shots.map((shot) =>
        shot.id !== IDS.shot
          ? shot
          : {
              ...shot,
              layers: shot.layers.map((layer) =>
                layer.id === IDS.layerAsset
                  ? { ...layer, x: 420, y: 300.123456789, scaleX: 1.00034, scaleY: 1.00034, rotationDeg: -36.223992639604376, depth: 0 }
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
      assetId: IDS.assetBg,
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


            layerListDocked: true,
          }),
        ),
      );

      // F028: idle text is compact, but focus uses the real number. Blur, Enter and Escape do not write it back.
      const rotationInput = host.querySelector<HTMLInputElement>('[data-testid="layer-transform-rotation"] input')!;
      const rotationBaseline = editorProjectStore.getSnapshot();
      const exactRotation = '-36.223992639604376';
      expect(rotationInput.value).toBe('-36.22');
      await act(async () => rotationInput.focus());
      expect(rotationInput.value).toBe(exactRotation);
      await act(async () => rotationInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
      await act(async () => rotationInput.blur());
      expect(rotationInput.value).toBe('-36.22');
      await act(async () => rotationInput.focus());
      await act(async () => setNativeInput(rotationInput, '10.34567890123'));
      await act(async () => rotationInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
      await act(async () => rotationInput.blur());
      expect(rotationInput.value).toBe('-36.22');
      expect(editorProjectStore.getSnapshot()).toBe(rotationBaseline);

      await act(async () => rotationInput.focus());
      await act(async () => setNativeInput(rotationInput, '10.34567890123'));
      await act(async () => rotationInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
      await act(async () => rotationInput.blur());
      expect(getLayer(IDS.layerAsset).rotationDeg).toBeCloseTo(10.34567890123, 12);
      expect(getLayer(IDS.layerAsset).scaleX).toBe(1.00034);
      expect(getLayer(IDS.layerAsset).y).toBe(300.123456789);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
      await act(async () => editorProjectStore.undo());
      // 1) Real scale: idle "100.03", true scaleX = 1.00034 -> ArrowUp gives 1.01034 with 1 History
      const scaleInput = () => host.querySelector<HTMLInputElement>('[data-testid="layer-transform-scale"] input')!;
      expect(scaleInput().value).toBe('100.03');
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

      // 2) Static state (quiet labels, no grey Circle clutter) -> add real composite root motion keys via UI keyframe menu!
      const keySection = () => host.querySelector<HTMLElement>('[data-testid="inspector-image-keyframes"]')!;
      const trigger = () => host.querySelector<HTMLButtonElement>('[data-testid="inspector-image-keyframe-menu-trigger"]')!;
      expect(keySection().textContent).not.toContain('未设关键帧');
      expect(trigger().title).toBe('未设关键帧');
      expect(host.querySelector('[data-testid="layer-transform-position"] .image-property-animation-status')?.getAttribute('data-animation-state')).toBe('static');

      // Add key at t=0 via real UI menu
      await openDropdown(trigger());
      await clickMenuItem('添加变换关键帧');
      expect(keySection().dataset.keyState).toBe('key');
      expect(trigger().title).toBe('当前有键');
      expect(host.querySelector<HTMLElement>('.image-property-animation-status')?.dataset.animationState).toBe('key');

      // Seek to t=1000ms -> add key via real UI menu -> toggle real UI Auto-Key button -> edit X to 620 via NumericField
      await act(async () => timelineUiStore.seek(1000, 3000));
      await openDropdown(trigger());
      await clickMenuItem('添加变换关键帧');
      const autoKeyBtn = () => host.querySelector<HTMLButtonElement>('[data-testid="layer-motion-auto-key"]')!;
      await act(async () => autoKeyBtn().click());
      const xInput = () => host.querySelector<HTMLInputElement>('[data-testid="layer-transform-x"]')!;
      await act(async () => {
        xInput().focus();
        setNativeInput(xInput(), '620');
        xInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      });
      await act(async () => autoKeyBtn().click());

      // Seek to t=500ms (evaluated between 0 and 1000ms -> x=520): state is 'evaluated'
      await act(async () => {
        timelineUiStore.seek(500, 3000);
      });
      expect(keySection().textContent).not.toContain('当前无键');
      expect(trigger().title).toBe('当前无键');
      expect(keySection().dataset.keyState).toBe('evaluated');
      expect(host.querySelector<HTMLElement>('.image-property-animation-status')?.dataset.animationState).toBe('evaluated');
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
