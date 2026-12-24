import { describe, expect, it } from 'vitest';
import { AudioClipService, ShotService } from '../../src/domain';
import { TimelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { CanvasViewportStore } from '../../src/renderer/stores/canvasViewportStore';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { LayerSelectionStore } from '../../src/renderer/stores/selectionStore';
import { ShotStore } from '../../src/renderer/stores/shotStore';
import { captureWorkbenchStagingContext } from '../../src/renderer/shell/workbenchTaskContext';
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

  it('does not resurrect a deleted parked object even if Undo makes its ID available again', () => {
    const stores = fixture();
    const restore = captureWorkbenchStagingContext(stores)!;
    const original = stores.editor.getSnapshot()!.project;
    stores.editor.updateProject({ ...original, shots: original.shots.map(shot => ({
      ...shot, layers: shot.layers.filter(layer => layer.id !== IDS.layerAsset),
    })) });
    stores.editor.updateProject(original);
    stores.selection.select(IDS.layerChar);
    expect(restore.restore()).toBe(false);
    expect(stores.selection.getSelectedLayerId()).toBe(IDS.layerChar);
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
