// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../../src/domain';
import { BuiltinActionWorkspace } from '../../src/renderer/features/actions/BuiltinActionWorkspace';
import {
  ActionWorkbenchContext, currentActionScope, hasActionPresetDrag, readActionPresetDrag, writeActionPresetDrag,
} from '../../src/renderer/features/actions/actionWorkbench';
import { TimelineLayerTracks } from '../../src/renderer/features/timeline/TimelineLayerTracks';
import { buildTimelineTrackProjection } from '../../src/renderer/features/timeline/timelineTrackModel';
import { ProductPreviewOverlay } from '../../src/renderer/shell/ProductPreviewOverlay';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildProject, IDS } from './domain/testProject';

afterEach(() => {
  editorProjectStore.clear();
  selectionStore.clear();
  vi.unstubAllGlobals();
});

describe('#1655 action workbench', () => {
  it('previews and applies to the captured occurrence and time even after changing observation and selection', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    editorProjectStore.open('/tmp/action-workbench-fixture', buildProject());
    shotStore.select(IDS.shot);
    selectionStore.select(IDS.layerAsset);
    const before = editorProjectStore.getSnapshot()!;
    const close = vi.fn();
    const preview = vi.fn<(project: Project, timeMs: number) => void>();
    const mount = document.createElement('div');
    document.body.append(mount);
    const root = createRoot(mount);
    try {
      await act(async () => root.render(createElement(BuiltinActionWorkspace, {
        project: before.project, shot: before.project.shots[0]!,
        draft: { ...currentActionScope()!, presetId: 'fade-in', token: 1, layerIds: [IDS.layerAsset], startMs: 750 },
        onClose: close, onPreview: preview, onStatus: vi.fn(),
      })));
      timelineUiStore.seek(1250, 3000);
      selectionStore.select(IDS.layerChar);
      expect(mount.querySelector<HTMLInputElement>('[data-testid="preset-param-startMs"]')?.value).toBe('750');
      const press = (name: string) => [...mount.querySelectorAll('button')].find((button) => button.textContent === name)!;
      await act(async () => press('预览').click());
      const event = preview.mock.calls[0]![0].shots[0]!.timelineEvents[0]!;
      expect(event).toMatchObject({ layerId: IDS.layerAsset, type: 'opacity', startMs: 750, endMs: 1550 });
      expect(preview.mock.calls[0]![1]).toBe(750);
      expect(editorProjectStore.getSnapshot()).toBe(before);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
      await act(async () => press('应用').click());
      expect(editorProjectStore.getSnapshot()!.project.shots[0]!.timelineEvents[0]).toMatchObject({
        layerId: IDS.layerAsset, type: 'opacity', startMs: 750, endMs: 1550,
      });
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
      expect(close).toHaveBeenCalledOnce();
    } finally {
      await act(async () => root.unmount());
      mount.remove();
    }
  });

  it('opens at the draft start and restarts the transport when the preview shot changes', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((() => new Proxy({
      measureText: () => ({ width: 0 }),
      getImageData: () => ({ data: new Uint8ClampedArray(4) }),
    }, { get: (target, prop) => Reflect.get(target, prop) ?? (() => undefined) })) as unknown as typeof HTMLCanvasElement.prototype.getContext);
    const raw = buildProject();
    const first = { ...raw.shots[0]!, layers: [], backgroundLayerId: null };
    const second = { ...first, id: crypto.randomUUID() };
    const project = { ...raw, assets: [], animations: [], characters: [], voiceProfiles: [], shots: [first, second] };
    const mount = document.createElement('div');
    document.body.append(mount);
    const root = createRoot(mount);
    const props = {
      projectRoot: '/tmp/action-preview-fixture', project, draftProject: project,
      initialRange: 'shot' as const, initialTimeMs: 750, autoCameraEnabled: false, surfaceActive: false,
      onAutoCameraChange: vi.fn(), onHandoffReady: vi.fn(), onClose: vi.fn(),
    };
    try {
      await act(async () => root.render(createElement(ProductPreviewOverlay, { ...props, shotId: first.id })));
      expect(mount.querySelector('[data-preview-time]')?.getAttribute('data-preview-time')).toBe('750');
      await act(async () => root.render(createElement(ProductPreviewOverlay, { ...props, shotId: second.id })));
      expect(mount.querySelector('[data-preview-time]')?.getAttribute('data-preview-time')).toBe('0');
    } finally {
      await act(async () => root.unmount());
      mount.remove();
      context.mockRestore();
    }
  });

  it('lands a timeline action on the last playable frame rather than the shot-end boundary', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    editorProjectStore.open('/tmp/action-workbench-timeline', buildProject());
    shotStore.select(IDS.shot);
    selectionStore.select(IDS.layerChar);
    const snapshot = editorProjectStore.getSnapshot()!;
    const shot = snapshot.project.shots[0]!;
    const { objects } = buildTimelineTrackProjection({ project: snapshot.project, shot, selectedLayerId: IDS.layerChar });
    const openPreset = vi.fn(() => true);
    const mount = document.createElement('div');
    document.body.append(mount);
    const root = createRoot(mount);
    try {
      await act(async () => root.render(createElement(ActionWorkbenchContext.Provider, {
        value: { openPreset, openLibrary: vi.fn(), quickApply: vi.fn(), previewPreset: vi.fn(), stagePick: null },
      }, createElement(TimelineLayerTracks, {
        objects, shot, snapshot, scopeKey: 'timeline', expandedTrackIds: [], currentTimeMs: 750,
        timeDisplayMode: 'frames', pixelsPerMs: 0.1, trackWidth: 300, disabled: false,
      }))));
      const target = mount.querySelector(`[data-track-content="layer-summary"][data-layer-id="${IDS.layerAsset}"]`)!;
      const dataTransfer = new DataTransfer();
      writeActionPresetDrag(dataTransfer, 'fade-in');
      const drop = new MouseEvent('drop', { bubbles: true, cancelable: true, clientX: 299 });
      Object.assign(drop, { dataTransfer });
      await act(async () => { target.dispatchEvent(drop); });
      expect(drop.defaultPrevented).toBe(true);
      expect(openPreset).toHaveBeenCalledExactlyOnceWith('fade-in', IDS.layerAsset, 2958);
      expect(editorProjectStore.getSnapshot()).toBe(snapshot);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
      expect(selectionStore.getSelectedLayerId()).toBe(IDS.layerChar);
    } finally {
      await act(async () => root.unmount());
      mount.remove();
    }
  });

  it('stamps a drag with the active shot and rejects a reopened project with the same IDs', () => {
    const project = buildProject();
    editorProjectStore.open('/tmp/action-workbench-fixture', project);
    shotStore.select(IDS.shot);
    const data = new DataTransfer();
    writeActionPresetDrag(data, 'move-to');
    expect(hasActionPresetDrag(data)).toBe(true);
    expect(readActionPresetDrag(data)).toBe('move-to');
    editorProjectStore.open('/tmp/action-workbench-fixture', project);
    shotStore.select(IDS.shot);
    expect(readActionPresetDrag(data)).toBeUndefined();
  });
});
