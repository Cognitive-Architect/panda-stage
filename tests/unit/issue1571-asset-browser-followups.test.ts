// @vitest-environment happy-dom
import { act, createElement, Fragment, useRef, useState, useSyncExternalStore } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import exampleProject from '../../demo-project/project-v1.example.json';
import { calculateViewportTransform, migrateProject, ProjectSchema, scanAssetReferences } from '../../src/domain';
import { AssetLibrary } from '../../src/renderer/features/assets/AssetLibrary';
import { ASSET_DRAG_MIME } from '../../src/renderer/features/assets/AssetDropPayload';
import { useCanvasDrop } from '../../src/renderer/features/canvas/useCanvasDrop';
import { StandaloneAudioLane } from '../../src/renderer/features/timeline/StandaloneAudioLane';
import { WorkbenchCommandBar } from '../../src/renderer/shell/WorkbenchCommandBar';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { layerStore } from '../../src/renderer/stores/layerStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import type { AssetDeleteRequest, AssetDeleteResponse } from '../../src/shared/asset-delete-api';
import type { AssetMetadataRequest, AssetMetadataResponse } from '../../src/shared/asset-metadata-api';
import { asExpressionCharacter } from '../helpers/characterAssertions';

const rootPath = 'D:/issue1571/project.pandastage';
const original = migrateProject(exampleProject);
const shotId = original.shots[0]!.id;
const imageId = '15710000-0000-4000-8000-000000000002';
const audioId = '15710000-0000-4000-8000-000000000003';
const sharedId = original.assets[1]!.id;
const hash = 'a'.repeat(64);
const project = ProjectSchema.parse({
  ...original,
  assets: [
    ...original.assets,
    { ...original.assets[1]!, id: imageId, name: 'Target image', relativePath: 'assets/target.png', usage: 'prop', sha256: hash },
    { ...original.assets[3]!, id: audioId, name: 'Target audio', relativePath: 'assets/target.wav' },
  ],
  characters: original.characters.map(character => {
    const expressionCharacter = asExpressionCharacter(character);
    return { ...expressionCharacter, expressions: [
      ...expressionCharacter.expressions,
      { ...expressionCharacter.expressions[0]!, id: '15710000-0000-4000-8000-000000000004', name: 'Alternate' },
    ] };
  }),
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function Harness({ showHistory }: { showHistory?: boolean }) {
  const snapshot = useSyncExternalStore(editorProjectStore.subscribe, editorProjectStore.getSnapshot)!;
  const viewportRef = useRef<HTMLDivElement>(null);
  const [canvasError, setCanvasError] = useState('');
  const canvas = useCanvasDrop({
    viewportRef, transform: calculateViewportTransform({ width: 1920, height: 1080 }, 'actual'),
    disabled: false, interactionDisabled: false, onPreview: () => undefined, onError: setCanvasError,
    animationDropTarget: {
      projectId: snapshot.project.id, projectInstanceId: editorProjectStore.getProjectInstanceId()!,
      projectRevision: snapshot.revision, shotId,
    },
    onDropAsset: (payload, position) => {
      try {
        layerStore.createFromAsset({ ...payload, position });
        setCanvasError('');
      } catch (error) {
        setCanvasError((error as Error).message);
      }
    },
  });
  const noop = () => undefined;
  return createElement(Fragment, null,
    showHistory ? createElement(WorkbenchCommandBar, {
      windowMenu: null, snapshot, shotId, busy: false, navigationBlocked: false,
      modalOpen: false, previewOpen: false, exportBusy: false, exportOpen: false,
      saveState: snapshot.dirty ? 'dirty' : 'saved', status: 'Ready',
      onShotChange: noop, onNew: noop, onOpen: noop, onSave: noop, onSaveCopy: noop, onClose: noop,
      onProjectCenter: noop, onFolder: noop, onImport: noop, onPreview: noop,
      onExport: noop, onExportSettings: noop, onCanvasView: noop,
    }) : null,
    createElement(AssetLibrary, { snapshot, compactImport: true }),
    createElement('div', { ref: viewportRef, 'data-testid': 'test-canvas', onDrop: canvas.onDrop }, canvasError),
    createElement(StandaloneAudioLane, {
      project: snapshot.project, shotId, role: 'sfx', trackWidth: 300, pixelsPerMs: 0.1, selectedClipId: null,
    }),
  );
}

describe('#1571 added asset browser fixes', () => {
  let container: HTMLDivElement;
  let root: Root;

  const cardSelector = (id: string) => `[data-asset-id="${id}"]`;
  const card = (id: string) => container.querySelector<HTMLElement>(cardSelector(id))!;
  const click = (selector: string) => act(async () => container.querySelector<HTMLElement>(selector)!.click());
  const category = (label: string) => act(async () => {
    const buttons = container.querySelectorAll<HTMLButtonElement>('nav[aria-label="素材分类"] button');
    Array.from(buttons).find(button => button.textContent === label)!.click();
  });
  const drag = (target: Element, type: 'dragstart' | 'drop', transfer = new DataTransfer()) => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.assign(event, { dataTransfer: transfer, clientX: 25, clientY: 40 });
    act(() => target.dispatchEvent(event));
    return { transfer, prevented: event.defaultPrevented };
  };
  const deleteFromMenu = async (id: string) => {
    await act(async () => card(id).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
    await act(async () => document.querySelector<HTMLElement>('[data-asset-command="delete"]')!.click());
    const confirm = document.querySelector<HTMLButtonElement>('[data-testid="confirm-dialog-confirm"]');
    if (confirm) await act(async () => { confirm.click(); });
  };
  const canvas = () => container.querySelector('[data-testid="test-canvas"]')!;
  const audioLane = () => container.querySelector('[data-testid="timeline-sfx-track"] .timeline-lane-content')!;
  const ready = (assetId: string) => ({ ok: true, status: 'ready', assetId, dataUrl: 'data:image/png;base64,cG5n' } as const);
  const mount = async (showHistory = false) => act(async () => root.render(createElement(Harness, { showHistory })));
  const missing = (assetId: string) => ({ ok: true, status: 'missing', assetId } as const);
  const refreshed = (request: AssetMetadataRequest): AssetMetadataResponse => ({
    ok: true, project: request.project, baseRevision: request.baseRevision, savedRevision: request.baseRevision + 1,
    result: { status: 'ready', asset: request.project.assets.find(asset => asset.id === request.assetId)!, thumbnail: null, warnings: [] },
  });

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('IntersectionObserver', undefined);
    vi.stubGlobal('pandaStage', { assets: { readThumbnail: vi.fn(async ({ assetId }) => ready(assetId)) } });
    editorProjectStore.open(rootPath, project);
    shotStore.select(shotId);
    container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  });

  it.each(['image', 'audio'] as const)('blocks fresh and in-flight %s drops only for the pending delete target', async kind => {
    const id = kind === 'image' ? imageId : audioId;
    const dropTarget = kind === 'image' ? canvas : audioLane;
    const reply = deferred<AssetDeleteResponse>();
    const deleteAsset = vi.fn<(request: AssetDeleteRequest) => Promise<AssetDeleteResponse>>(() => reply.promise);
    vi.stubGlobal('confirm', vi.fn(() => true));
    window.pandaStage.assets.delete = deleteAsset;
    await mount();

    const before = editorProjectStore.getSnapshot()!;
    const inFlight = drag(card(id), 'dragstart').transfer;
    expect(inFlight.getData(ASSET_DRAG_MIME)).toContain(id);
    await deleteFromMenu(id);
    expect(deleteAsset).toHaveBeenCalledTimes(1);
    expect(drag(card(id), 'dragstart').prevented).toBe(true);
    drag(dropTarget(), 'drop', inFlight);
    expect(dropTarget().textContent).toContain('正在删除此素材');
    expect(editorProjectStore.getSnapshot()).toBe(before);

    const otherId = kind === 'image' ? audioId : imageId;
    const otherDropTarget = kind === 'image' ? audioLane : canvas;
    drag(otherDropTarget(), 'drop', drag(card(otherId), 'dragstart').transfer);
    expect(scanAssetReferences(editorProjectStore.getSnapshot()!.project, otherId)).toHaveLength(1);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);

    const request = deleteAsset.mock.calls[0]![0];
    await act(async () => reply.resolve({
      ok: true, project: { ...request.project, assets: request.project.assets.filter(asset => asset.id !== id) },
      baseRevision: request.baseRevision, savedRevision: request.baseRevision + 1, deletedAssetId: id, cleanupResidualPaths: [],
    }));
    const after = editorProjectStore.getSnapshot()!;
    expect(after.project.assets.some(asset => asset.id === id)).toBe(false);
    expect(scanAssetReferences(after.project, id)).toEqual([]);
    expect(scanAssetReferences(after.project, otherId)).toHaveLength(1);
    expect(after).toMatchObject({ dirty: true, revision: before.revision + 2 });
    expect(editorProjectStore.history.getSnapshot()).toMatchObject({ undoCount: 0, redoCount: 0 });
  });

  it('protects both expression drag sources, then releases the target after a referenced response', async () => {
    const reply = deferred<AssetDeleteResponse>();
    vi.stubGlobal('confirm', vi.fn(() => true));
    window.pandaStage.assets.delete = vi.fn(() => reply.promise);
    await mount();
    const before = editorProjectStore.getSnapshot()!;
    const inFlight = drag(card(sharedId), 'dragstart').transfer;
    await deleteFromMenu(sharedId);
    drag(canvas(), 'drop', inFlight);
    expect(canvas().textContent).toContain('正在删除此素材');
    const rows = [...container.querySelectorAll(cardSelector(sharedId))];
    expect(rows).toHaveLength(2);
    expect(rows.map(row => drag(row, 'dragstart').prevented)).toEqual([true, true]);
    expect(() => editorProjectStore.updateProject({
      ...before.project, assets: before.project.assets.map(asset => asset.id === sharedId ? { ...asset, name: 'Pending rename' } : asset),
    })).toThrow('正在删除此素材');
    await act(async () => reply.resolve({ ok: false, error: {
      code: 'ASSET_DELETE_REFERENCED', message: 'Referenced', projectRoot: rootPath, assetId: sharedId,
      references: scanAssetReferences(before.project, sharedId),
    } }));
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(rows.map(row => drag(row, 'dragstart').prevented)).toEqual([false, false]);
  });

  it.each([
    ['undo', 'toolbar'],
    ['undo', 'menu'],
    ['redo', 'shortcut'],
  ] as const)('#1572 reports a rejected %s from the %s without changing Project or History', async (direction, source) => {
    const reply = deferred<AssetDeleteResponse>();
    vi.stubGlobal('confirm', vi.fn(() => true));
    window.pandaStage.assets.delete = vi.fn(() => reply.promise);
    await mount(true);
    drag(canvas(), 'drop', drag(card(imageId), 'dragstart').transfer);
    expect(scanAssetReferences(editorProjectStore.getSnapshot()!.project, imageId)).toHaveLength(1);

    const toolbar = (label: string) => click(`[data-testid="history-controls"] button[aria-label="${label}"]`);
    if (direction === 'undo') {
      await act(async () => editorProjectStore.updateProject(project, '移除图片图层'));
    } else {
      await toolbar('撤销');
    }
    expect(scanAssetReferences(editorProjectStore.getSnapshot()!.project, imageId)).toHaveLength(0);
    await deleteFromMenu(imageId);

    const feedback = () => container.querySelector('[data-testid="editor-action-status"]');
    if (source === 'toolbar') {
      drag(audioLane(), 'drop', drag(card(audioId), 'dragstart').transfer);
      await toolbar('撤销');
      expect(scanAssetReferences(editorProjectStore.getSnapshot()!.project, audioId)).toHaveLength(0);
      await toolbar('重做');
      expect(scanAssetReferences(editorProjectStore.getSnapshot()!.project, audioId)).toHaveLength(1);
      await toolbar('撤销');
      expect(feedback()).toBeNull();
    }

    const before = editorProjectStore.getSnapshot();
    const history = editorProjectStore.history.getSnapshot();
    const run = async () => {
      if (source === 'toolbar') return toolbar('撤销');
      if (source === 'shortcut') {
        await act(async () => {
          window.dispatchEvent(new KeyboardEvent('keydown', { key: 'y', ctrlKey: true, cancelable: true }));
        });
        return;
      }
      const trigger = [...container.querySelectorAll('button')].find(button => button.textContent === '编辑')!;
      await act(async () => {
        trigger.focus();
        trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, isPrimary: true, pointerType: 'mouse' }));
      });
      const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(row => row.textContent?.startsWith('撤销'))!;
      await act(async () => item.click());
    };

    await run();
    expect(feedback()?.textContent).toBe('正在删除此素材，请等待删除完成。');
    expect(container.querySelectorAll('[data-testid="editor-action-status"]')).toHaveLength(1);
    expect(container.querySelector('[data-testid="history-status"]')?.textContent).not.toContain('正在删除');
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(editorProjectStore.history.getSnapshot()).toEqual(history);

    await act(async () => reply.resolve({ ok: false, error: {
      code: 'ASSET_DELETE_REFERENCED', message: 'Referenced', projectRoot: rootPath, assetId: imageId, references: [],
    } }));
    await run();
    expect(scanAssetReferences(editorProjectStore.getSnapshot()!.project, imageId)).toHaveLength(1);
    expect(editorProjectStore.getSnapshot()!.revision).toBe(before!.revision + 1);
    expect(feedback()).toBeNull();
  });

  it.each(['read', 'decode'] as const)('recovers only the rebuilt thumbnail after a %s failure with the same hash', async failure => {
    const read = vi.fn(async ({ assetId }: { assetId: string }) => {
      if (failure === 'read' && assetId === imageId) throw new Error('Initial thumbnail read failed');
      return ready(assetId);
    });
    window.pandaStage.assets.readThumbnail = read;
    window.pandaStage.assets.refreshMetadata = vi.fn(async request => {
      read.mockImplementation(async ({ assetId }) => ready(assetId));
      return refreshed(request);
    });
    await mount();
    if (failure === 'decode') await act(async () => card(imageId).querySelector('img')!.dispatchEvent(new Event('error')));
    const initialReads = read.mock.calls.length;
    const rebuild = `${cardSelector(imageId)} .asset-card-recovery button`;
    const asset = card(imageId);
    const status = failure === 'read' ? '缩略图读取失败' : '缩略图无法显示';
    expect(asset.title).toContain(status);
    expect(asset.getAttribute('aria-description')).toBe(status);
    expect(container.querySelector<HTMLElement>(rebuild)?.title).toBe(`${status}，可重建缩略图`);
    expect(asset.outerHTML).not.toMatch(/Main returned|Renderer|<img>|Initial thumbnail read failed/);
    await click(rebuild);

    expect(card(imageId).querySelector('img')?.src).toBe(ready(imageId).dataUrl);
    expect(read.mock.calls.slice(initialReads)).toEqual([[{ projectRoot: rootPath, assetId: imageId, sha256: hash }]]);
  });

  it('keeps a missing thumbnail visible as a recoverable error after a rebuild receipt', async () => {
    window.pandaStage.assets.readThumbnail = vi.fn(async ({ assetId }) => missing(assetId));
    window.pandaStage.assets.refreshMetadata = vi.fn(async request => refreshed(request));
    await mount();
    const rebuild = `${cardSelector(imageId)} .asset-card-recovery button`;
    await click(rebuild);
    expect(container.querySelector(rebuild)).not.toBeNull();
    expect(card(imageId).title).toContain('缩略图读取失败');
  });

  it('keeps rebuild failure retryable and ignores a late response after reopening the same project', async () => {
    const read = vi.fn(async ({ assetId }: { assetId: string }) => missing(assetId));
    const reply = deferred<AssetMetadataResponse>();
    const refresh = vi.fn<(request: AssetMetadataRequest) => Promise<AssetMetadataResponse>>()
      .mockRejectedValueOnce(new Error('Temporary rebuild failure'))
      .mockReturnValueOnce(reply.promise);
    window.pandaStage.assets.readThumbnail = read;
    window.pandaStage.assets.refreshMetadata = refresh;
    await mount();
    const rebuild = `${cardSelector(imageId)} .asset-card-recovery button`;
    await click(rebuild);
    expect(card(imageId).title).toContain('缩略图读取失败');
    expect(card(imageId).outerHTML).not.toContain('Temporary rebuild failure');
    await click(rebuild);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(card(imageId).querySelector('[data-thumbnail-state="rebuilding"]')).not.toBeNull();
    expect(container.querySelector<HTMLButtonElement>(rebuild)?.disabled).toBe(true);
    await click(rebuild);
    expect(refresh).toHaveBeenCalledTimes(2);
    await act(async () => editorProjectStore.open(rootPath, project));
    const current = editorProjectStore.getSnapshot();
    const readsAfterReopen = read.mock.calls.length;
    await act(async () => reply.resolve(refreshed(refresh.mock.calls[1]![0])));
    expect(editorProjectStore.getSnapshot()).toBe(current);
    expect(read).toHaveBeenCalledTimes(readsAfterReopen);
  });

  it('distinguishes shared image contexts and preserves their drag payloads in grid and list', async () => {
    await mount();
    for (const display of ['grid', 'list']) {
      const grid = container.querySelector(`[data-display="${display}"]`)!;
      const entries = [...grid.querySelectorAll<HTMLElement>(cardSelector(sharedId))];
      expect(entries.map(entry => entry.querySelector('[data-shared-image-context]')?.textContent))
        .toEqual(['Panda · Alternate', 'Panda · Neutral']);
      expect(entries.map(entry => entry.getAttribute('aria-label')))
        .toEqual(['Panda neutral（Panda · Alternate）', 'Panda neutral（Panda · Neutral）']);
      for (const [i, entry] of entries.entries()) {
        const name = entry.getAttribute('aria-label');
        expect(entry.title).toBe(name);
        expect(entry.parentElement!.querySelector('button.asset-browser-more')?.getAttribute('aria-label')).toBe(`${name}的操作`);
        const { transfer } = drag(entry, 'dragstart');
        const expressionId = i === 0
          ? '15710000-0000-4000-8000-000000000004'
          : asExpressionCharacter(original.characters[0]!).expressions[0]!.id;
        const characterId = original.characters[0]!.id;
        expect(JSON.parse(transfer.getData(ASSET_DRAG_MIME))).toMatchObject({ assetId: sharedId, characterId, expressionId });
        drag(canvas(), 'drop', transfer);
        expect(editorProjectStore.getSnapshot()?.project.shots[0]?.layers.at(-1)?.source)
          .toEqual({ kind: 'character', characterId, expressionId });
      }
      if (display === 'grid') await click('button[aria-label="切换素材视图"]');
    }
    expect(card(imageId).hasAttribute('aria-label')).toBe(false);
  });

  it('preserves search and applicable usage across categories, clearing usage on audio', async () => {
    await mount();
    const search = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'Target');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      container
        .querySelector<HTMLElement>('[data-testid="asset-library-usage-filter"]')!
        .dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, ctrlKey: false }));
    });
    await act(async () => {
      document.querySelector<HTMLElement>('[data-usage-filter-value="prop"]')!.click();
    });
    expect(container.querySelector('[data-testid="asset-library-usage-filter"]')?.getAttribute('aria-pressed')).toBe('true');
    await category('其他');
    expect(container.querySelector('[data-testid="asset-library-usage-filter"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(search.value).toBe('Target');
    await category('音频');
    expect(container.querySelector('[data-testid="asset-library-usage-filter"]')?.getAttribute('aria-pressed')).toBe('false');
    await category('动作');
    expect(container.querySelector('[data-testid="asset-library-usage-filter"]')).toBeNull();
    await category('全部');
    expect(container.querySelector('[data-testid="asset-library-usage-filter"]')?.getAttribute('aria-pressed')).toBe('false');
    expect(container.querySelector<HTMLInputElement>('input[type="search"]')?.value).toBe('Target');
  });
});
