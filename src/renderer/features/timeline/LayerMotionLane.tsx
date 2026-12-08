import { editMotionKeys } from './editMotionKeys';
import { useEffect, useState } from 'react';
import {
  frameTimeMs,
  hasLayerCompositeKeyOutgoingInterval,
  layerCompositeKeyEasing,
  layerCompositeKeyTimes,
  layerCompositePoseSnapshot,
  LayerMotionService,
  TIMELINE_FPS,
  type Layer,
  type LayerMotionValues,
  type Shot,
} from '../../../domain';
import {
  editorProjectStore,
  type EditorProjectSnapshot,
} from '../../stores/EditorProjectStore';
import { isSupportedLayerMotionLayer } from '../properties/layerTransformTemporalGuard';
import { MotionKeyLaneControl } from './MotionKeyLaneControl';

export interface LayerMotionLaneProps {
  snapshot: EditorProjectSnapshot;
  shot: Shot;
  layerId: string | null;
  pixelsPerMs: number;
  currentTimeMs: number;
  trackWidth: number;
  toolbarHost?: HTMLElement | null;
  productPreviewOpen?: boolean;
  playbackActive?: boolean;
  authoringSuspended?: boolean;
}

interface LayerPoseClipboard {
  scopeKey: string;
  pose: Partial<LayerMotionValues>;
}

const layerMotionService = new LayerMotionService();

/**
 * Single「对象动作」Timeline lane for a selected standalone FLA Graphic Layer.
 * Shares key marker / multi-select / touch capture UX via MotionKeyLaneControl.
 */
export function LayerMotionLane({
  snapshot,
  shot,
  layerId,
  pixelsPerMs,
  currentTimeMs,
  trackWidth,
  toolbarHost = null,
  productPreviewOpen = false,
  playbackActive = false,
  authoringSuspended = false,
}: LayerMotionLaneProps): React.JSX.Element | null {
  const layer: Layer | undefined = shot.layers.find(
    (candidate) => candidate.id === layerId,
  );
  const supported = isSupportedLayerMotionLayer(snapshot.project, shot, layer);
  const instanceId = editorProjectStore.getProjectInstanceId();
  const scopeKey = `${instanceId ?? 'none'}:${shot.id}:${layer?.id ?? 'none'}`;
  const [clipboard, setClipboard] = useState<LayerPoseClipboard | null>(null);

  useEffect(() => {
    setClipboard((current) =>
      current && current.scopeKey === scopeKey ? current : null,
    );
  }, [scopeKey]);

  if (!supported || !layer) return null;

  const timesMs = layerCompositeKeyTimes(layer);
  const hasClipboard = Boolean(clipboard && clipboard.scopeKey === scopeKey);

  return (
    <MotionKeyLaneControl
      currentTimeMs={currentTimeMs}
      hasClipboard={hasClipboard}
      playbackActive={playbackActive}
      authoringSuspended={authoringSuspended}
      hasOutgoingInterval={(timeMs) =>
        hasLayerCompositeKeyOutgoingInterval(layer, timeMs)
      }
      instanceId={instanceId}
      label="对象动作"
      laneClassName="layer-motion-lane"
      laneTestId="layer-motion-lane"
      layer={layer}
      onCopyPose={(timeMs) => {
        const pose = layerCompositePoseSnapshot(layer, timeMs);
        if (!pose) {
          throw new Error(`找不到位于 ${timeMs} ms 的可复制关键帧。`);
        }
        setClipboard({ scopeKey, pose });
      }}
      onDeleteKey={(timeMs) => {
        editMotionKeys(
          snapshot,
          instanceId,
          '删除对象动作关键帧',
          (project) => layerMotionService.deleteKey(project, {
            shotId: shot.id,
            layerId: layer.id,
            timeMs,
          }),
        );
      }}
      onPastePose={(targetTimeMs) => {
        if (!clipboard || clipboard.scopeKey !== scopeKey) return;
        editMotionKeys(
          snapshot,
          instanceId,
          '粘贴对象姿势',
          (project) => layerMotionService.pastePoseSnapshot(
            project,
            { shotId: shot.id, layerId: layer.id, timeMs: targetTimeMs },
            clipboard.pose,
          ),
        );
      }}
      onRetimeKeys={(fromTimesMs, deltaFrames) => {
        if (fromTimesMs.length === 1) {
          const fromTimeMs = fromTimesMs[0]!;
          const toTimeMs = frameTimeMs(
            Math.round((fromTimeMs * TIMELINE_FPS) / 1_000) + deltaFrames,
          );
          editMotionKeys(
            snapshot,
            instanceId,
            '调整对象动作关键帧时间',
            (project) => layerMotionService.retimeKey(project, {
              shotId: shot.id,
              layerId: layer.id,
              fromTimeMs,
              toTimeMs,
            }),
          );
          return [toTimeMs];
        }
        editMotionKeys(
          snapshot,
          instanceId,
          '批量移动对象动作关键帧',
          (project) => layerMotionService.retimeKeys(project, {
            shotId: shot.id,
            layerId: layer.id,
            fromTimesMs,
            deltaFrames,
          }),
        );
        return fromTimesMs.map((timeMs) =>
          frameTimeMs(Math.round((timeMs * TIMELINE_FPS) / 1_000) + deltaFrames),
        );
      }}
      onSetEasing={(timeMs, easing) => {
        editMotionKeys(
          snapshot,
          instanceId,
          '修改对象动作关键帧补间',
          (project) => layerMotionService.setKeyEasing(
            project,
            { shotId: shot.id, layerId: layer.id, timeMs },
            easing,
          ),
        );
      }}
      pixelsPerMs={pixelsPerMs}
      productPreviewOpen={productPreviewOpen}
      readEasing={(timeMs) => layerCompositeKeyEasing(layer, timeMs)}
      scopeKey={scopeKey}
      shot={shot}
      snapshot={snapshot}
      testIdPrefix="layer-motion"
      timesMs={timesMs}
      toolbarHost={toolbarHost}
      toolbarTestId="layer-motion-toolbar"
      trackWidth={trackWidth}
    />
  );
}
