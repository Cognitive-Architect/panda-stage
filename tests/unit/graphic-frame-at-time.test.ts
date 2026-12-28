// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LayerService, ProjectSchema, ShotService, type Project } from '../../src/domain';
import { RightInspector, type RightInspectorProps } from '../../src/renderer/shell/RightInspector';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { GraphicFrameTargetProvider } from '../../src/renderer/features/properties/GraphicFrameAtTimeControl';
import { FACE_GRAPHIC_ID, graphicFaceProject } from '../helpers/graphicFaceProject';
import { IDS } from './domain/testProject';

const missingFrameId = '92000000-0000-4000-8000-000000000001';
const projectRoot = 'D:/graphic-frame-ui';
const service = new LayerService();
const placement = { animationId: FACE_GRAPHIC_ID, startTimeMs: 0, position: { x: 200, y: 100 } };
const first = service.createFromAnimation(graphicFaceProject(false), IDS.shot, placement);
const second = service.createFromAnimation(first.project, IDS.shot, placement);
const project = new ShotService().create(second.project, { name: 'Another shot', durationMs: 3_000 });
const firstId = first.layer.id;
const secondId = second.layer.id;
const secondShotId = project.shots[1]!.id;

let cleanup: (() => Promise<void>) | undefined;

afterEach(async () => {
  try {
    await cleanup?.();
  } finally {
    cleanup = undefined;
    editorProjectStore.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

async function mountInspector(options: { failFirstFrame?: boolean; project?: Project; layerId?: string } = {}) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private readonly callback: IntersectionObserverCallback) {}
    observe(target: Element) {
      this.callback([{ target, isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
    }
    disconnect() {}
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    clearRect: vi.fn(), drawImage: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  const pendingDecodes = new Set<HTMLImageElement>();
  const outstandingUrls = new Set<string>();
  let urlId = 0;
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
    const url = `blob:graphic-frame-test/${++urlId}`;
    outstandingUrls.add(url);
    return url;
  });
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(url => { outstandingUrls.delete(url); });
  vi.spyOn(window, 'Image').mockImplementation(function () {
    // Let the production resource session own load/error/dispose. Queue DOM
    // decodes on src assignment without starting Happy DOM's own image fetch.
    const image = document.createElement('img');
    Object.defineProperty(image, 'src', {
      set() { if (image.onload) pendingDecodes.add(image); },
      configurable: true,
    });
    return image;
  });
  let failFirstFrame = options.failFirstFrame ?? false;
  const readCanvasImage = vi.fn(async ({ assetId }: { assetId: string }) => failFirstFrame && assetId === missingFrameId
    ? { ok: true, status: 'missing' }
    : { ok: true, status: 'ready', bytes: new Uint8Array(1), mimeType: 'image/png' });
  vi.stubGlobal('pandaStage', { assets: {
    readThumbnail: vi.fn(async () => ({ ok: true, status: 'missing' })),
    readCanvasImage,
  } });
  const element = document.createElement('div');
  document.body.append(element);
  const root = createRoot(element);
  cleanup = async () => {
    await act(async () => root.unmount());
    element.remove();
    expect(outstandingUrls.size).toBe(0);
    expect([...pendingDecodes].every(image => !image.onload && !image.onerror)).toBe(true);
  };

  editorProjectStore.open(projectRoot, options.project ?? project);
  shotStore.select(IDS.shot);
  selectionStore.select(options.layerId ?? firstId);
  timelineUiStore.seek(0, 3_000);

  const render = (showInspector = true) => act(async () => root.render(createElement(GraphicFrameTargetProvider, {
    children: showInspector ? createElement<RightInspectorProps>(RightInspector, {  }) : null,
  })));
  await render();

  const control = () => element.querySelector<HTMLElement>('[data-testid="graphic-frame-at-time"]')!;
  const playback = () => element.querySelector<HTMLDetailsElement>('[data-testid="right-inspector-playback-section"]')!;
  const findButton = (label: string) => [...(control()?.querySelectorAll('button') ?? [])]
    .find(button => (button.getAttribute('aria-label') ?? button.textContent) === label);
  const button = (label: string) => findButton(label)!;
  const frame = (index: number) => control().querySelector<HTMLButtonElement>(`[data-testid="graphic-instance-frame-${index}"]`)!;
  const events = () => editorProjectStore.getSnapshot()!.project.shots[0]!.timelineEvents;
  const decode = () => act(() => {
    // Release each actual decode once, never re-invoke detached attempts.
    const current = [...pendingDecodes];
    pendingDecodes.clear();
    for (const image of current) image.onload?.(new Event('load'));
  });
  const openPicker = () => act(async () => button('帧选择器').click());
  const pin = () => act(() => button('固定目标').click());
  const select = (id: string) => act(() => selectionStore.select(id));
  const seekAndChoose = (timeMs: number, index: number) => act(() => {
    timelineUiStore.seek(timeMs, 3_000);
    frame(index).click();
  });
  const setPlaybackOpen = (open: boolean) => act(() => {
    const details = playback();
    details.open = open;
    details.dispatchEvent(new Event('toggle'));
  });
  return { element, control, playback, findButton, button, frame, events, decode, openPicker, pin, select, seekAndChoose,
    setPlaybackOpen, render, readCanvasImage, recoverFirstFrame: () => { failFirstFrame = false; } };
}

function setSyncEnd(control: HTMLElement, seconds: string): HTMLInputElement {
  const details = control.querySelector<HTMLDetailsElement>('[data-testid="graphic-playback-sync"]')!;
  act(() => {
    details.open = true;
    details.dispatchEvent(new Event('toggle'));
  });
  const input = details.querySelector<HTMLInputElement>('input[type="number"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, seconds);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  return input;
}

describe('Graphic frame-at-time inspector', () => {
  it('keeps failed/pending thumbnails read-only until retry decodes, then commits and clears live playhead keys', async () => {
    const ui = await mountInspector({ failFirstFrame: true });
    const before = editorProjectStore.getSnapshot()!;
    const instanceInspector = ui.element.querySelector('[data-graphic-instance]')!;
    expect(ui.playback().open).toBe(true);
    expect(ui.playback().querySelector('summary')?.textContent).toBe('动画');
    expect(ui.playback().contains(ui.control())).toBe(true);
    expect(ui.element.querySelectorAll('[data-testid="graphic-frame-at-time"]')).toHaveLength(1);
    expect(ui.findButton('固定目标')).toBeUndefined();
    expect(ui.playback().querySelector('[data-testid="animation-playback-controls"]')).not.toBeNull();
    expect(instanceInspector.querySelector('[data-testid="right-inspector-transform-section"] [data-testid="animation-playback-controls"]')).toBeNull();

    await ui.openPicker();
    expect(ui.frame(0).dataset.thumbnailStatus).toBe('failed');
    expect(ui.frame(2).dataset.thumbnailStatus).toBe('pending');
    expect(ui.frame(2).disabled).toBe(true);
    act(() => ui.frame(2).click());
    ui.recoverFirstFrame();
    await act(async () => ui.frame(0).click());
    expect(ui.frame(0).dataset.thumbnailStatus).toBe('pending');
    ui.decode();
    expect(ui.frame(0).dataset.thumbnailStatus).toBe('ready');
    expect(ui.frame(2).dataset.thumbnailStatus).toBe('ready');
    expect(ui.readCanvasImage.mock.calls.filter(([request]) => request.assetId === missingFrameId)).toHaveLength(2);
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);

    ui.seekAndChoose(1_000, 2);
    expect(ui.events()).toMatchObject([{ type: 'graphic-frame', layerId: firstId, startMs: 1_000, sourceFrameIndex: 9 }]);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    const originalId = ui.events()[0]!.id;
    act(() => ui.frame(1).click());
    expect(ui.events()).toMatchObject([{ id: originalId, sourceFrameIndex: 8 }]);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
    ui.seekAndChoose(1_500, 3);
    ui.seekAndChoose(2_000, 0);
    expect(ui.events()).toMatchObject([
      { layerId: firstId, startMs: 1_000, sourceFrameIndex: 8 },
      { layerId: firstId, startMs: 1_500, sourceFrameIndex: 10 },
      { layerId: firstId, startMs: 2_000, sourceFrameIndex: 7 },
    ]);
    act(() => ui.button('清除这次切换').click());
    expect(ui.events()).toHaveLength(2);
    act(() => editorProjectStore.undo());
    expect(ui.findButton('清除这次切换')).toBeDefined();
  });

  it('keeps a pinned Graphic and its draft across collapse/selection and restores selected-target focus on unpin', async () => {
    const ui = await mountInspector();
    await ui.openPicker();
    ui.decode();
    ui.pin();
    expect(ui.control().querySelector('button[aria-pressed="true"]')?.getAttribute('aria-label')).toContain(first.layer.name);
    expect(ui.control().querySelector('.inspector-graphic-fixed-name')?.textContent).toBe(first.layer.name);
    const pinnedPicker = ui.control();
    const endDraft = setSyncEnd(pinnedPicker, '2.5');
    expect(endDraft.value).toBe('2.5');

    ui.setPlaybackOpen(false);
    ui.select(IDS.layerAsset);
    expect(ui.playback().open).toBe(false);
    expect(ui.playback().querySelector('[data-testid="animation-playback-controls"]')).toBeNull();
    expect(ui.control()).toBe(pinnedPicker);
    expect(ui.element.querySelector('.inspector-graphic-pin-rail')?.textContent).toBe(first.layer.name);
    act(() => ui.frame(2).click());
    expect(ui.events()).toHaveLength(0);
    ui.setPlaybackOpen(true);
    ui.select(secondId);
    expect(ui.control()).toBe(pinnedPicker);
    expect(endDraft.isConnected).toBe(true);
    expect(endDraft.value).toBe('2.5');

    await ui.render(false);
    await ui.render();
    ui.decode();
    ui.seekAndChoose(2_000, 0);
    expect(ui.events()).toMatchObject([{ layerId: firstId, startMs: 2_000, sourceFrameIndex: 7 }]);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);

    const beforeUnpin = editorProjectStore.getSnapshot()!;
    act(() => {
      const formerTargetChoice = ui.frame(0);
      ui.button(`取消固定 · ${first.layer.name}`).click();
      formerTargetChoice.click();
    });
    expect(editorProjectStore.getSnapshot()).toBe(beforeUnpin);
    expect(document.activeElement).toBe(ui.button('帧选择器'));
    await ui.openPicker();
    expect(ui.findButton('清除这次切换')).toBeUndefined();
    ui.decode();
    expect(ui.frame(1).dataset.thumbnailStatus).toBe('ready');
    act(() => ui.frame(1).click());
    expect(ui.events().at(-1)).toMatchObject({ layerId: secondId, startMs: 2_000, sourceFrameIndex: 8 });
  });

  const invalidations: { action: string; change: (project: Project) => Project }[] = [
    { action: 'locking', change: live => service.setLocked(live, IDS.shot, firstId, true) },
    { action: 'replacing the source', change: live => {
      const shot = live.shots[0]!;
      const image = shot.layers.find(entry => entry.source.kind === 'asset')!;
      return ProjectSchema.parse({ ...live, shots: [
        { ...shot, layers: shot.layers.map(entry => entry.id === firstId ?
          { ...image, id: entry.id, zIndex: entry.zIndex } : entry) }, ...live.shots.slice(1),
      ] });
    } },
    { action: 'deleting', change: live => service.deleteLayer(live, IDS.shot, firstId) },
  ];

  it.each(invalidations)('rejects old pinned buttons after $action the target', async ({ action, change }) => {
    const ui = await mountInspector();
    await ui.openPicker();
    ui.decode();
    ui.pin();
    ui.select(secondId);
    const staleFrame = ui.frame(2);
    expect(staleFrame.dataset.thumbnailStatus).toBe('ready');
    act(() => {
      editorProjectStore.updateProject(change(editorProjectStore.getSnapshot()!.project), action);
      staleFrame.click();
    });
    expect(ui.events()).toHaveLength(0);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(ui.findButton(`取消固定 · ${first.layer.name}`)).toBeUndefined();
  });

  it.each(['shot', 'project'] as const)('does not retain a pin across a %s session change', async scope => {
    const ui = await mountInspector();
    await ui.openPicker();
    ui.pin();
    expect(ui.findButton(`取消固定 · ${first.layer.name}`)).toBeDefined();
    if (scope === 'shot') {
      await ui.render(false);
      act(() => shotStore.select(secondShotId));
      act(() => { shotStore.select(IDS.shot); selectionStore.select(firstId); });
      await ui.render();
    } else {
      await act(async () => {
        editorProjectStore.open(projectRoot, project);
        selectionStore.select(firstId);
      });
    }
    expect(ui.findButton(`取消固定 · ${first.layer.name}`)).toBeUndefined();
    expect(ui.events()).toHaveLength(0);
  });
});

it('previews ordinary image-sequence artwork before applying one state key to the selected instance', async () => {
  const base = graphicFaceProject(false);
  const definition = base.animations[0]!;
  const names = ['收起.png', '展开.png', '破损.png', '修复.png'];
  const plain = {
    id: definition.id, name: '演出道具状态', durationMs: definition.durationMs,
    source: { ...definition.source, targetKind: 'image-sequence', frameNames: names },
    frames: definition.frames,
  };
  const sequence = ProjectSchema.parse({ ...base, animations: [plain],
    assets: base.assets.map(asset => {
      if (asset.kind !== 'image' || !asset.flaGraphicFrame) return asset;
      return { ...asset, flaGraphicFrame: undefined };
    }) });
  const placed = service.createFromAnimation(sequence, IDS.shot, placement);
  const ui = await mountInspector({ project: placed.project, layerId: placed.layer.id });
  ui.setPlaybackOpen(true);
  await ui.openPicker();
  const choices = ui.control().querySelector<HTMLElement>('[data-testid="image-sequence-frame-choices"]')!;
  const before = editorProjectStore.getSnapshot();
  await act(async () => {
    const select = choices.querySelector('select')!;
    select.value = '2';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(choices.querySelector('[data-testid="animation-preview-stage"]')?.getAttribute('data-frame-index')).toBe('2');
  await act(async () => ui.button('应用状态帧').click());
  expect(ui.events()).toContainEqual(expect.objectContaining({ type: 'graphic-frame', layerId: placed.layer.id,
    animationId: definition.id, sourceFrameIndex: 9, startMs: 0 }));
  expect(ui.control().querySelector('[data-testid="graphic-playback-sync"]')).toBeNull();
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);

  const chooseState = async (timeMs: number, index: number) => {
    await act(async () => timelineUiStore.seek(timeMs, 3_000));
    await act(async () => {
      const select = ui.control().querySelector<HTMLSelectElement>('[data-testid="image-sequence-frame-choices"] select')!;
      select.value = String(index);
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => ui.button('应用状态帧').click());
  };
  await chooseState(750, 3); // append a later state first
  await chooseState(500, 1); // then edit an earlier state
  await act(async () => timelineUiStore.seek(1000, 3_000));
  expect(ui.control().querySelector<HTMLSelectElement>('[data-testid="image-sequence-frame-choices"] select')?.value).toBe('3');
});
