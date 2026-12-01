import { layerCompositeKeyTimes, LayerMotionService, layerMotionValues, resolveTimelineFrameTime, type Layer, type Shot } from '../../../domain';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { isLayerMotionTransformEditableAtTime } from '../properties/layerTransformTemporalGuard';
import { timelineUiStore } from './timelineUiStore';

const motion = new LayerMotionService();

export function addLayerMotionKey(snapshot: EditorProjectSnapshot, shot: Shot, layer: Layer): void {
  if (editorProjectStore.getSnapshot() !== snapshot) return;
  const timeMs = resolveTimelineFrameTime(timelineUiStore.getSnapshot().currentTimeMs, shot.durationMs);
  if (!isLayerMotionTransformEditableAtTime(snapshot.project, shot.id, layer.id, timeMs) || layerCompositeKeyTimes(layer).includes(timeMs)) return;
  const target = { shotId: shot.id, layerId: layer.id, timeMs };
  const pose = layerMotionValues(snapshot.project, target);
  const next = motion.pastePoseSnapshot(snapshot.project, target, pose);
  if (next !== snapshot.project) editorProjectStore.updateProject(next, '添加对象动作关键帧');
}
