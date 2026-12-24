import { stagePickEditingScope } from '../../domain';
import { editorProjectStore, type EditorProjectStore } from '../stores/EditorProjectStore';
import { shotStore, type ShotStore } from '../stores/shotStore';
import { selectionStore, isTimelineTimeItemValidInShot, timelineTimeSelectionKey, type LayerSelectionStore } from '../stores/selectionStore';
import { canvasViewportStore, type CanvasViewportStore } from '../stores/canvasViewportStore';
import { timelineUiStore, type TimelineUiStore } from '../features/timeline/timelineUiStore';

interface ContextOwners {
  editor: EditorProjectStore;
  shots: ShotStore;
  selection: LayerSelectionStore;
  timeline: TimelineUiStore;
  viewport: CanvasViewportStore;
}

export function focusWorkbenchAudioTimeline() { timelineUiStore.setExpanded(true); }

const owners: ContextOwners = {
  editor: editorProjectStore, shots: shotStore, selection: selectionStore,
  timeline: timelineUiStore, viewport: canvasViewportStore,
};

/** Park a read-only return address, not a second active selection or Project. */
export function captureWorkbenchStagingContext({ editor, shots, selection, timeline, viewport }: ContextOwners = owners) {
  const snapshot = editor.getEditingSnapshot();
  const shotId = shots.getCurrentShotId();
  if (!snapshot || !shotId) return null;
  const instance = editor.getProjectInstanceId();
  const scopeKey = stagePickEditingScope(snapshot.project, shotId).key;
  const primary = selection.getSelectedLayerId();
  const scopeBound = selection.isLayerSelectionScopeBound();
  let anchor = selection.getSelectionAnchorLayerId();
  const layers = selection.getSelectedLayerIds().slice();
  let timeItems = selection.getSelectedTimeItems().slice();
  const timeAnchor = selection.getTimeSelectionAnchorId();
  const time = timeline.getSnapshot();
  const view = viewport.getSnapshot();
  let focusedTrackLayerId = time.focusedTrackLayerId;
  let valid = true;
  function currentShot() {
    const current = editor.getEditingSnapshot();
    const shot = current?.project.shots.find(row => row.id === shotId);
    return current && shot && editor.getProjectInstanceId() === instance &&
      shots.getCurrentShotId() === shotId && stagePickEditingScope(current.project, shot.id).key === scopeKey &&
      layers.every(id => shot.layers.some(layer => layer.id === id)) ? shot : null;
  }
  const invalidate = () => {
    const shot = currentShot();
    if (!shot) { valid = false; return; }
    if (anchor && (shot.backgroundLayerId === anchor || !shot.layers.some(layer => layer.id === anchor))) anchor = null;
    if (focusedTrackLayerId && !shot.layers.some(layer => layer.id === focusedTrackLayerId)) focusedTrackLayerId = null;
    timeItems = timeItems.filter(item => isTimelineTimeItemValidInShot(shot, item));
  };
  const unsubscribeEditor = editor.subscribe(invalidate);
  const unsubscribeShot = shots.subscribe(invalidate);
  function dispose() {
    unsubscribeEditor();
    unsubscribeShot();
    valid = false;
  }
  return {
    dispose,
    restore() {
      const shot = valid ? currentShot() : null;
      dispose();
      if (!shot) return false;
      if (primary && (selection.getSelectedLayerId() !== primary ||
        layers.join() !== selection.getSelectedLayerIds().join() || anchor !== selection.getSelectionAnchorLayerId() ||
        scopeBound !== selection.isLayerSelectionScopeBound())) {
        selection.restoreLayerSelection(layers, primary, anchor, scopeBound);
      }
      if (!primary) selection.clear();
      selection.selectTimeItems(timeItems, {
        anchorId: timeItems.some(item => timelineTimeSelectionKey(item) === timeAnchor) ? timeAnchor : null,
      });
      timeline.seek(time.currentTimeMs, shot.durationMs);
      timeline.setZoom(time.zoom, time.scrollPx);
      timeline.setExpanded(time.expanded);
      timeline.setTrackFilter(time.trackFilter);
      timeline.setTrackSearchQuery(time.trackSearchQuery);
      timeline.setFocusedTrackLayerId(shot.layers.some(layer => layer.id === focusedTrackLayerId) ? focusedTrackLayerId : null);
      if (viewport.getSnapshot().mode !== view.mode) viewport.setMode(view.mode);
      viewport.navigate(view.navigation.zoom, view.navigation.pan);
      return true;
    },
  };
}
