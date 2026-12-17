import { sampleCompositionSource } from '../../domain/composition-source-time';
import { canvasViewportStore, type CanvasViewportSnapshot } from '../stores/canvasViewportStore';
import { editorProjectStore } from '../stores/EditorProjectStore';
import { selectionStore } from '../stores/selectionStore';
import { shotStore } from '../stores/shotStore';
import { timelineUiStore } from '../features/timeline/timelineUiStore';

const parentContexts: Array<{ instanceId: number | null; shotId: string | null; layers: readonly string[]; timeMs: number; viewport: CanvasViewportSnapshot }> = [];

export function enterCompositionEditor(definitionId: string, layerId?: string) {
  const instanceId = editorProjectStore.getProjectInstanceId();
  if (parentContexts[0]?.instanceId !== instanceId) parentContexts.length = 0;
  const shotId = shotStore.getCurrentShotId();
  const view = editorProjectStore.getEditingSnapshot();
  if (layerId && !view?.project.shots.find(shot => shot.id === shotId)?.layers.some(layer =>
    layer.id === layerId && layer.source.kind === 'composition' && layer.source.compositionId === definitionId))
    throw new Error('此合成实例已变化。');
  const selected = selectionStore.getSelectedLayerIds();
  const parent = { shotId, instanceId, layers: layerId && !selected.includes(layerId) ? [layerId] : selected,
    timeMs: timelineUiStore.getSnapshot().currentTimeMs, viewport: canvasViewportStore.getSnapshot() };
  const editShotId = editorProjectStore.enterComposition(definitionId);
  parentContexts.push(parent);
  shotStore.select(editShotId);
  selectionStore.setSelectedLayerIds([]);
  canvasViewportStore.reset();
  const composition = editorProjectStore.getCompositionDefinition()!;
  const instance = view?.project.shots.find(shot => shot.id === shotId)?.layers.find(layer => layer.id === layerId);
  const sourceTime = instance ? sampleCompositionSource(composition.content.durationMs, view!.project.fps, parent.timeMs, instance.compositionTiming,
    instance.compositionTiming ? 'frame-sample' : 'continuous')?.sourceTimeMs : undefined;
  timelineUiStore.seek(sourceTime ?? 0, composition.content.durationMs);
  return { editShotId, definitionId, contentId: composition.content.id };
}

export function exitCompositionEditor() {
  if (!editorProjectStore.getCompositionDefinition()) return { shotId: shotStore.getCurrentShotId() };
  const parent = parentContexts.pop();
  editorProjectStore.exitComposition();
  const snapshot = editorProjectStore.getEditingSnapshot();
  const target = snapshot?.project.shots.find(shot => shot.id === parent?.shotId) ?? snapshot?.project.shots[0];
  if (parent && parent.instanceId === editorProjectStore.getProjectInstanceId() && target) {
    shotStore.select(target.id);
    selectionStore.setSelectedLayerIds(parent.layers.filter(id => target.layers.some(layer => layer.id === id)));
    timelineUiStore.seek(parent.timeMs, target.durationMs);
    canvasViewportStore.setMode(parent.viewport.mode);
    canvasViewportStore.navigate(parent.viewport.navigation.zoom, parent.viewport.navigation.pan);
    canvasViewportStore.recordStagePoint(parent.viewport.lastStagePoint);
  }
  return { shotId: target?.id ?? null };
}
