import { describe, expect, it, vi } from 'vitest';
import { AudioClipService, ShotService } from '../../src/domain';
import { TimelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { CanvasViewportStore } from '../../src/renderer/stores/canvasViewportStore';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { LayerSelectionStore } from '../../src/renderer/stores/selectionStore';
import { ShotStore } from '../../src/renderer/stores/shotStore';
import { captureWorkbenchStagingContext, captureRecoveryEditingContext, restoreRecoveryEditingContext, bindWorkbenchReturnAddresses, latestRecoveryReturnAddress, bindBrowserWorkbenchReturnAddresses, latestBrowserRecoveryReturnAddress } from '../../src/renderer/shell/workbenchTaskContext';
import { buildProject, IDS } from './domain/testProject';

function fixture() {
  const editor = new EditorProjectStore();
  editor.open('project', buildProject());
  const shots = new ShotStore(editor, new ShotService());
  const selection = new LayerSelectionStore(editor, shots);
  const timeline = new TimelineUiStore();
  const viewport = new CanvasViewportStore();
  selection.select(IDS.layerAsset);
  timeline.seek(250, 3000);
  timeline.setZoom(2, 60);
  viewport.navigate(1.6, { x: 20, y: -25 });
  return { editor, shots, selection, timeline, viewport };
}

describe('temporary workbench task context', () => {
  it('returns to the shared staging selection and original viewport without editing project', () => {
    const stores = fixture();
    stores.timeline.setTrackFilter('animated');
    stores.timeline.setTrackSearchQuery('原轨道');
    stores.timeline.setFocusedTrackLayerId(IDS.layerChar);
    const before = stores.editor.getSnapshot();
    const restore = captureWorkbenchStagingContext(stores)!;
    stores.selection.clear();
    stores.timeline.seek(750, 3000);
    stores.timeline.setZoom(4, 100);
    stores.timeline.setTrackFilter('all');
    stores.timeline.setTrackSearchQuery('调音');
    stores.timeline.setFocusedTrackLayerId(IDS.layerAsset);
    stores.viewport.navigate(1, { x: 0, y: 0 });
    expect(restore.restore()).toBe(true);
    expect(stores.selection.getSelectedLayerId()).toBe(IDS.layerAsset);
    expect(stores.timeline.getSnapshot()).toMatchObject({ currentTimeMs: 250, zoom: 2, scrollPx: 60, trackFilter: 'animated', trackSearchQuery: '原轨道', focusedTrackLayerId: IDS.layerChar });
    expect(stores.viewport.getSnapshot().navigation).toMatchObject({ zoom: 1.6, pan: { x: 20, y: -25 } });
    expect(stores.editor.getSnapshot()).toBe(before);
  });

  it('restores audio-only time selection and clears a later primary', () => {
    const stores = fixture();
    const assetId = '10000000-0000-4000-8000-000000000777';
    const clipId = '70000000-0000-4000-8000-000000000777';
    const project = stores.editor.getSnapshot()!.project;
    const withAudio = new AudioClipService({ createId: () => clipId, now: () => new Date() }).create({
      ...project, assets: [...project.assets, { id: assetId, kind: 'audio', name: 'sound',
        relativePath: 'assets/sound.wav', mimeType: 'audio/wav', durationMs: 1000,
        metadata: { status: 'ready', warnings: [] } }],
    }, { shotId: IDS.shot, assetId, role: 'bgm', startMs: 0 });
    stores.editor.updateProject(withAudio);
    stores.selection.clear();
    const item = { kind: 'clip', clipKind: 'bgm', clipId } as const;
    stores.selection.selectTimeItems([item]);
    const parked = captureWorkbenchStagingContext(stores)!;
    stores.selection.select(IDS.layerChar);
    stores.selection.clearTimeSelection();
    expect(parked.restore()).toBe(true);
    expect(stores.selection.getSelectedLayerId()).toBeNull();
    expect(stores.selection.getSelectedTimeItems()).toEqual([item]);
    const parkedAgain = captureWorkbenchStagingContext(stores)!;
    stores.editor.updateProject({ ...withAudio, shots: withAudio.shots.map(shot => ({ ...shot, audioClips: [] })) });
    stores.editor.updateProject(withAudio);
    expect(parkedAgain.restore()).toBe(true);
    expect(stores.selection.getSelectedTimeItems()).toEqual([]);
  });

  it('restores a legitimate unselected range anchor and does not resurrect a removed anchor', () => {
    const stores = fixture();
    stores.selection.toggleLayerSelection(IDS.layerChar);
    stores.selection.toggleLayerSelection(IDS.layerChar);
    expect(stores.selection.getSelectionAnchorLayerId()).toBe(IDS.layerChar);
    const restore = captureWorkbenchStagingContext(stores)!;
    stores.selection.clear();
    expect(restore.restore()).toBe(true);
    expect(stores.selection.getSelectedLayerIds()).toEqual([IDS.layerAsset]);
    expect(stores.selection.getSelectionAnchorLayerId()).toBe(IDS.layerChar);
    const parkedAgain = captureWorkbenchStagingContext(stores)!;
    const project = stores.editor.getSnapshot()!.project;
    stores.editor.updateProject({ ...project, shots: project.shots.map(shot => ({
      ...shot, layers: shot.layers.filter(layer => layer.id !== IDS.layerChar),
    })) });
    stores.editor.updateProject(project);
    expect(parkedAgain.restore()).toBe(true);
    expect(stores.selection.getSelectionAnchorLayerId()).toBeNull();
  });

  it('drops a deleted parked track focus even if its ID returns, preserving other parked state', () => {
    const stores = fixture();
    stores.timeline.setFocusedTrackLayerId(IDS.layerChar);
    stores.timeline.setTrackFilter('selected');
    stores.timeline.setTrackSearchQuery('演法');
    const restore = captureWorkbenchStagingContext(stores)!;
    const original = stores.editor.getSnapshot()!.project;
    stores.editor.updateProject({ ...original, shots: original.shots.map(shot => ({
      ...shot, layers: shot.layers.filter(layer => layer.id !== IDS.layerChar),
    })) });
    stores.editor.updateProject(original);
    stores.timeline.setFocusedTrackLayerId(IDS.layerAsset);
    expect(restore.restore()).toBe(true);
    expect(stores.timeline.getSnapshot()).toMatchObject({
      trackFilter: 'selected', trackSearchQuery: '演法', focusedTrackLayerId: null,
    });
    expect(stores.selection.getSelectedLayerId()).toBe(IDS.layerAsset);
  });

  it('clears all deleted parked members without discarding valid camera/time/focus and without resurrecting IDs', () => {
    const stores = fixture();
    const base = stores.editor.getSnapshot()!.project;
    const original = { ...base, shots: base.shots.map(shot => ({ ...shot, camera: { mode: 'manual' as const,
      keys: [{ timeMs: 0, centerX: 960, centerY: 540, zoom: 1, rotationDeg: 0, interpolationToNext: 'linear' as const }] } })) };
    stores.editor.updateProject(original);
    const camera = { kind: 'camera-key', timeMs: 0 } as const;
    stores.selection.selectTimeItems([camera]);
    stores.timeline.setTrackFilter('animated');
    stores.timeline.setFocusedTrackLayerId(IDS.layerChar);
    const restore = captureWorkbenchStagingContext(stores)!;
    stores.editor.updateProject({ ...original, shots: original.shots.map(shot => ({
      ...shot, layers: shot.layers.filter(layer => layer.id !== IDS.layerAsset),
    })) });
    stores.editor.updateProject(original);
    stores.selection.select(IDS.layerChar);
    stores.selection.clearTimeSelection();
    stores.timeline.seek(750, 3000);
    stores.timeline.setZoom(4, 100);
    stores.timeline.setTrackFilter('all');
    expect(restore.restore()).toBe(true);
    expect(stores.selection.getSelectedLayerId()).toBeNull();
    expect(stores.selection.getSelectedTimeItems()).toEqual([camera]);
    expect(stores.timeline.getSnapshot()).toMatchObject({ currentTimeMs: 250, zoom: 2, scrollPx: 60,
      trackFilter: 'animated', focusedTrackLayerId: IDS.layerChar });
  });

  it('does not apply a parked selection to the same IDs after closing and reopening an engineering instance', () => {
    const stores = fixture();
    const restore = captureWorkbenchStagingContext(stores)!;
    stores.editor.open('project', buildProject());
    stores.selection.select(IDS.layerChar);
    expect(restore.restore()).toBe(false);
    expect(stores.selection.getSelectedLayerId()).toBe(IDS.layerChar);
  });
});

it('restores surviving members and their precise time selection when one same-name member was deleted during audio work', () => {
  const stores = fixture();
  const original = stores.editor.getSnapshot()!.project;
  const layer = original.shots[0]!.layers.find(row => row.id === IDS.layerAsset)!;
  const second = '70000000-0000-4000-8000-000000000888';
  const third = '70000000-0000-4000-8000-000000000889';
  const project = { ...original, shots: original.shots.map(shot => ({ ...shot, layers: [
    ...shot.layers, { ...layer, id: second, name: layer.name, zIndex: 80 }, { ...layer, id: third, name: layer.name, zIndex: 81 },
  ] })) };
  stores.editor.updateProject(project);
  stores.selection.setSelectedLayerIds([layer.id, second], second);
  stores.timeline.setTrackFilter('selected');
  stores.timeline.setFocusedTrackLayerId(layer.id);
  stores.timeline.seek(500, original.shots[0]!.durationMs);
  const parked = captureWorkbenchStagingContext(stores)!;
  stores.selection.select(third);
  stores.timeline.setTrackFilter('all');
  stores.editor.updateProject({ ...project, shots: project.shots.map(shot => ({ ...shot, layers: shot.layers.filter(row => row.id !== second) })) });
  // The deleted ID returning does not resurrect it into the parked group.
  stores.editor.updateProject(project);
  stores.timeline.seek(750, original.shots[0]!.durationMs);
  expect(parked.restore()).toBe(true);
  expect(stores.selection.getSelectedLayerIds()).toEqual([layer.id]);
  expect(stores.selection.getSelectedLayerId()).toBe(layer.id);
  expect(stores.timeline.getSnapshot()).toMatchObject({ trackFilter: 'selected', focusedTrackLayerId: layer.id, currentTimeMs: 500 });
});

it('remembers exact group IDs and native key range, excludes the previous primary immediately, and recalls only valid same-scope members', () => {
  const stores = fixture();
  const original = stores.editor.getSnapshot()!.project;
  const layer = original.shots[0]!.layers.find(row => row.id === IDS.layerAsset)!;
  const second = '70000000-0000-4000-8000-000000000890';
  const third = '70000000-0000-4000-8000-000000000891';
  const property = 'transform.offsetX' as const;
  const make = (id: string, zIndex: number) => ({ ...layer, id, zIndex, shotMotion: { tracks: [{
    target: { kind: 'layer' as const, layerId: id }, property,
    keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' as const }, { timeMs: 500, value: 20, interpolationToNext: 'linear' as const }],
  }] } });
  const project = { ...original, shots: original.shots.map(shot => ({ ...shot, layers: [
    ...shot.layers.filter(row => row.id !== layer.id), make(layer.id, layer.zIndex), make(second, 80), make(third, 81),
  ] })) };
  stores.editor.updateProject(project);
  stores.selection.setSelectedLayerIds([layer.id, second], second);
  const items = [layer.id, second].flatMap(layerId => [0, 500].map(timeMs => ({
    kind: 'property-key' as const, layerId, target: { kind: 'layer' as const, layerId }, property, timeMs,
  })));
  stores.selection.selectTimeItems(items);
  const snapshot = stores.editor.getSnapshot();
  expect(stores.selection.rememberLayerGroup(500)?.layerIds).toEqual([layer.id, second]);
  stores.selection.toggleLayerSelection(second);
  expect(stores.selection.getSelectedLayerIds()).toEqual([layer.id]);
  expect(stores.selection.isLayerSelectionScopeBound()).toBe(true);
  expect(stores.selection.getSelectedTimeItems()).toEqual(items.slice(0, 2));
  expect(stores.selection.recallLayerGroup()?.timeMs).toBe(500);
  expect(stores.selection.getSelectedTimeItems()).toEqual(items);
  expect(stores.editor.getSnapshot()).toBe(snapshot);
  stores.editor.updateProject({ ...project, shots: project.shots.map(shot => ({ ...shot, layers: shot.layers.filter(row => row.id !== second) })) });
  stores.editor.updateProject(project);
  stores.selection.select(third);
  expect(stores.selection.recallLayerGroup()?.layerIds).toEqual([layer.id]);
  expect(stores.selection.getSelectedTimeItems()).toEqual(items.slice(0, 2));
  stores.selection.setSelectedLayerIds([layer.id, second], second);
  stores.selection.selectTimeItems(items);
  expect(stores.selection.rememberLayerGroup(500)?.layerIds).toEqual([layer.id, second]);
  stores.editor.updateProject({ ...project, shots: project.shots.map(shot => ({ ...shot, timelineEvents: [
    ...shot.timelineEvents, { id: '70000000-0000-4000-8000-000000000892', type: 'visibility' as const,
      layerId: second, startMs: 500, endMs: 500, visible: false, switchClock: 'frame' as const },
  ] })) });
  expect(stores.selection.getRememberedLayerGroup()?.layerIds).toEqual([layer.id]);
  stores.editor.updateProject(project);
  expect(stores.selection.recallLayerGroup()?.layerIds).toEqual([layer.id]);
  // A transparent layer is likewise excluded at the saved frame, not merely
  // when its authored visibility flag is false.
  stores.editor.updateProject({ ...project, shots: project.shots.map(shot => ({ ...shot, timelineEvents: [
    ...shot.timelineEvents, { id: '70000000-0000-4000-8000-000000000893', type: 'opacity' as const,
      layerId: layer.id, startMs: 500, endMs: 600, from: 0, to: 0, easing: 'linear' as const },
  ] })) });
  expect(stores.selection.recallLayerGroup()).toBeNull();
  stores.editor.updateProject(project);
  expect(stores.selection.recallLayerGroup()).toBeNull();
  stores.editor.open('project', project);
  expect(stores.selection.recallLayerGroup()).toBeNull();
});

it('recovers saved editing address and clears a stale scope without editing the recovered Project', () => {
  const source = fixture();
  const project = source.editor.getSnapshot()!.project;
  const context = captureRecoveryEditingContext(project, source)!;
  const reopened = fixture();
  reopened.selection.select(IDS.layerChar);
  reopened.timeline.seek(750, 3000);
  const before = reopened.editor.getSnapshot();
  restoreRecoveryEditingContext(project, context, reopened);
  expect(reopened.selection.getSelectedLayerId()).toBe(IDS.layerAsset);
  expect(reopened.timeline.getSnapshot().currentTimeMs).toBe(250);
  restoreRecoveryEditingContext(project, { ...context, scopeKey: 'different-take' }, reopened);
  expect(reopened.selection.getSelectedLayerId()).toBeNull();
  expect(reopened.timeline.getSnapshot().currentTimeMs).toBe(250);
  expect(reopened.editor.getSnapshot()).toBe(before);
});

it('persists clean navigation through the same UI preference owner without a Project write, then restores on reopen', () => {
  vi.useFakeTimers();
  try {
    const stores = fixture();
    const data = new Map<string, string>();
    const storage = { getItem: (key: string) => data.get(key) ?? null,
      setItem: vi.fn((key: string, value: string) => { data.set(key, value); }) };
    const owner = bindWorkbenchReturnAddresses(storage, stores);
    const project = stores.editor.getSnapshot()!.project;
    const original = stores.editor.getSnapshot();
    stores.selection.select(IDS.layerChar);
    stores.timeline.seek(500, 3000);
    stores.timeline.seek(750, 3000);
    expect(storage.setItem).not.toHaveBeenCalled();
    vi.advanceTimersByTime(750);
    expect(storage.setItem).toHaveBeenCalledTimes(1);
    expect(stores.editor.getSnapshot()).toBe(original);
    // Simulated process disappears after bounded checkpoint. Reopen same root.
    owner.dispose();
    const reopened = fixture();
    const second = bindWorkbenchReturnAddresses(storage, reopened);
    expect(reopened.selection.getSelectedLayerId()).toBe(IDS.layerChar);
    expect(reopened.timeline.getSnapshot().currentTimeMs).toBe(750);
    expect(reopened.editor.getSnapshot()?.dirty).toBe(false);
    expect(latestRecoveryReturnAddress('project', project, 0, storage)?.timeMs).toBe(750);
    expect(latestRecoveryReturnAddress('copy', project, 0, storage)).toBeUndefined();
    reopened.editor.open('copy', project);
    second.flush();
    expect(latestRecoveryReturnAddress('project', project, 0, storage)?.timeMs).toBe(750);
    second.dispose();
  } finally { vi.useRealTimers(); }
});


it('restores the local camera and timeline without importing another take’s track focus', () => {
  const saved = fixture();
  const data = new Map<string, string>();
  const storage = { getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); } };
  const owner = bindWorkbenchReturnAddresses(storage, saved);
  saved.timeline.setFocusedTrackLayerId(IDS.layerChar);
  saved.timeline.setExpanded(false);
  saved.timeline.setViewMode('graph');
  saved.timeline.setZoom(3, 140);
  saved.viewport.setMode('actual');
  saved.viewport.navigate(1.2, { x: 11, y: -2 });
  owner.dispose();
  const next = fixture();
  const before = next.editor.getSnapshot();
  const reopened = bindWorkbenchReturnAddresses(storage, next);
  expect(next.editor.getSnapshot()).toBe(before);
  expect(next.timeline.getSnapshot()).toMatchObject({ focusedTrackLayerId: IDS.layerChar,
    expanded: false, viewMode: 'graph', zoom: 3, scrollPx: 140 });
  expect(next.viewport.getSnapshot()).toMatchObject({ mode: 'actual', navigation: { zoom: 1.2, pan: { x: 11, y: -2 } } });
  reopened.dispose();
  const [key, value] = [...data][0]!;
  const addresses = JSON.parse(value);
  addresses[0].view.canvasZoom = 9_000;
  data.set(key, JSON.stringify(addresses));
  const invalid = fixture();
  invalid.timeline.seek(1_000, 3_000);
  const fallback = bindWorkbenchReturnAddresses(storage, invalid);
  expect(invalid.timeline.getSnapshot().currentTimeMs).toBe(250);
  expect(invalid.viewport.getSnapshot().mode).toBe('fit');
  fallback.dispose();
  addresses[0].view.canvasZoom = 1.2;
  addresses[0].context.scopeKey = 'another-take';
  data.set(key, JSON.stringify(addresses));
  const changed = fixture();
  const home = bindWorkbenchReturnAddresses(storage, changed);
  expect(changed.timeline.getSnapshot()).toMatchObject({ focusedTrackLayerId: null, zoom: 2 });
  expect(changed.viewport.getSnapshot().mode).toBe('fit');
  home.dispose();
});

it.each([true, false])('keeps the previous project’s close-up out of a new project (closed first: %s)', closed => {
  const stores = fixture();
  const data = new Map<string, string>();
  const storage = { getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); } };
  const first = stores.editor.getSnapshot()!.project;
  // Even a copied project can have the same project, shot and layer IDs.
  const owner = bindWorkbenchReturnAddresses(storage, stores);
  expect(stores.timeline.getSnapshot()).toMatchObject({ zoom: 2, currentTimeMs: 250 });
  stores.timeline.setFocusedTrackLayerId(IDS.layerChar);
  stores.timeline.setZoom(4, 360);
  stores.timeline.setExpanded(false);
  stores.timeline.setViewMode('graph');
  stores.viewport.setMode('actual');
  stores.viewport.navigate(8, { x: 3000, y: -1700 });
  stores.editor.clear();
  stores.viewport.reset();
  stores.timeline.resetProjectView();
  stores.editor.open('project', first);
  expect(stores.viewport.getSnapshot().navigation.zoom).toBe(8);
  if (closed) stores.editor.clear();
  stores.editor.open('copy', first);
  const expectFresh = () => {
    expect(stores.viewport.getSnapshot()).toMatchObject({ mode: 'fit', navigation: { zoom: 1, pan: { x: 0, y: 0 } } });
    expect(stores.timeline.getSnapshot()).toMatchObject({
      zoom: 1, scrollPx: 0, expanded: true, viewMode: 'dopesheet', focusedTrackLayerId: null,
    });
    expect(stores.editor.getSnapshot()?.dirty).toBe(false);
  };
  expectFresh();
  stores.editor.clear();
  stores.editor.open('project', first);
  expect(stores.viewport.getSnapshot().navigation.zoom).toBe(8);
  expect(stores.timeline.getSnapshot()).toMatchObject({ viewMode: 'graph', zoom: 4 });
  stores.editor.open('copy', first);
  expectFresh();
  owner.dispose();
});

it('keeps a legacy project’s playhead and selection when changing from another project’s graph view', () => {
  const stores = fixture();
  const project = stores.editor.getSnapshot()!.project;
  const context = captureRecoveryEditingContext(project, stores)!;
  let serialized = JSON.stringify([{ projectRoot: 'legacy', projectId: project.id, savedAtMs: 1, context }]);
  const owner = bindWorkbenchReturnAddresses({
    getItem: () => serialized, setItem: (_key, value) => { serialized = value; },
  }, stores);
  stores.timeline.setViewMode('graph');
  stores.timeline.seek(1_000, 3_000);
  stores.viewport.navigate(8, { x: 3000, y: -1700 });
  stores.editor.open('legacy', project);
  expect(stores.viewport.getSnapshot().navigation.zoom).toBe(1);
  expect(stores.timeline.getSnapshot()).toMatchObject({ currentTimeMs: 250, zoom: 1, viewMode: 'dopesheet' });
  expect(stores.selection.getSelectedLayerId()).toBe(IDS.layerAsset);
  owner.dispose();
});

it('flushes the browser-owned return address on pagehide and removes its listener on disposal', () => {
  vi.useFakeTimers();
  const stores = fixture();
  const data = new Map<string, string>();
  const storage = { getItem: (key: string) => data.get(key) ?? null,
    setItem: vi.fn((key: string, value: string) => { data.set(key, value); }) };
  const browser = Object.assign(new EventTarget(), { localStorage: storage });
  vi.stubGlobal('window', browser);
  try {
    const dispose = bindBrowserWorkbenchReturnAddresses(stores);
    expect(dispose).toBeTypeOf('function');
    const before = stores.editor.getSnapshot();
    stores.timeline.seek(1000, 3000);
    expect(storage.setItem).not.toHaveBeenCalled();
    browser.dispatchEvent(new Event('pagehide'));
    expect(storage.setItem).toHaveBeenCalledTimes(1);
    expect(latestBrowserRecoveryReturnAddress('project', before!.project, 0)?.timeMs).toBe(1000);
    expect(stores.editor.getSnapshot()).toBe(before);
    dispose?.();
    stores.timeline.seek(1100, 3000);
    browser.dispatchEvent(new Event('pagehide'));
    expect(storage.setItem).toHaveBeenCalledTimes(1);
    vi.stubGlobal('window', { get localStorage() { throw Error('disabled'); } });
    expect(bindBrowserWorkbenchReturnAddresses(stores)).toBeUndefined();
    expect(latestBrowserRecoveryReturnAddress('project', before!.project, 0)).toBeUndefined();
  } finally { vi.unstubAllGlobals(); vi.useRealTimers(); }
});
