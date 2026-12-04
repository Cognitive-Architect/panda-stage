import { useRef, useState } from 'react';
import * as Menu from '@radix-ui/react-dropdown-menu';
import { Diamond } from 'lucide-react';
import { LayerMotionService, layerCompositeKeyTimes, recognizePositionChain, type Layer, type Shot } from '../../../domain';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { positionStore } from '../../stores/positionStore';
import { usePositionAuthoringSession } from '../../stores/positionAuthoringSessionStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { IconButton } from '../../ui';
import { addLayerMotionKey } from '../timeline/addLayerMotionKey';
import { timelineUiStore } from '../timeline/timelineUiStore';
import { isLayerMotionTransformEditableAtTime, isSupportedLayerMotionLayer } from './layerTransformTemporalGuard';

const layerMotionService = new LayerMotionService();

interface ImageTransformKeyControlProps {
  snapshot: EditorProjectSnapshot;
  shot: Shot;
  layer: Layer;
  timeMs: number;
  suspended: boolean;
}

export function ImageTransformKeyControl({
  snapshot, shot, layer, timeMs, suspended,
}: ImageTransformKeyControlProps): React.JSX.Element {
  const instance = editorProjectStore.getProjectInstanceId();
  const positionDraft = usePositionAuthoringSession();
  const hasDraft = positionDraft?.layerId === layer.id && positionDraft.shotId === shot.id;
  const rootMotion = isSupportedLayerMotionLayer(snapshot.project, shot, layer);
  const position = rootMotion ? null : recognizePositionChain({ shot, layer });
  const readOnly = position?.status === 'playback-only';
  const times = rootMotion ? layerCompositeKeyTimes(layer)
    : position && position.status !== 'playback-only'
      ? position.chain.points.filter(point => point.kind === 'key').map(point => point.timeMs)
      : [];
  const atKey = times.includes(timeMs);
  const previous = times.filter(time => time < timeMs).at(-1);
  const next = times.find(time => time > timeMs);
  const canAdd = rootMotion && !suspended && !atKey &&
    isLayerMotionTransformEditableAtTime(snapshot.project, shot.id, layer.id, timeMs);
  const canDelete = atKey && !suspended && !layer.locked && !readOnly && !hasDraft;
  const label = rootMotion ? '变换关键帧' : '位置关键帧';
  const status = readOnly ? '旧动画 · 只读' : hasDraft ? '位置草稿'
    : atKey ? '当前有键' : times.length ? '当前无键' : '未设关键帧';
  const scope = JSON.stringify([instance, snapshot.revision, shot.id, layer.id, timeMs, positionDraft?.sessionId]);
  const openedScope = useRef<string | null>(null);
  const [failure, setFailure] = useState<{ scope: string; message: string } | null>(null);
  const run = (action: () => void) => {
    if (openedScope.current !== scope || suspended ||
      editorProjectStore.getProjectInstanceId() !== instance || editorProjectStore.getSnapshot() !== snapshot ||
      shotStore.getCurrentShotId() !== shot.id || selectionStore.getSelectedLayerId() !== layer.id ||
      timelineUiStore.getSnapshot().currentTimeMs !== timeMs) return;
    try {
      action();
      setFailure(null);
    } catch (error) {
      setFailure({ scope, message: error instanceof Error ? error.message : '无法修改关键帧。' });
    }
  };
  const seek = (target: number | undefined) => {
    if (target === undefined) return;
    run(() => {
      selectionStore.selectRootKeys(rootMotion ? [target] : []);
      timelineUiStore.seek(target, shot.durationMs);
    });
  };
  const remove = () => {
    if (!canDelete) return;
    run(() => {
      if (rootMotion) {
        const nextProject = layerMotionService.deleteKey(snapshot.project, { shotId: shot.id, layerId: layer.id, timeMs });
        if (nextProject !== snapshot.project) {
          editorProjectStore.updateProject(nextProject, '删除对象动作关键帧');
          selectionStore.selectRootKeys(selectionStore.getSelectedRootKeyTimes().filter(time => time !== timeMs));
        }
      } else {
        positionStore.deleteKey(shot.id, layer.id, timeMs);
      }
    });
  };

  return (
    <div className="layer-transform-action-row" data-testid="inspector-image-keyframes">
      <span>{label} · {status}</span>
      {(canAdd || canDelete || times.length > 0) && <Menu.Root onOpenChange={open => {
        if (open) openedScope.current = scope;
      }}>
        <Menu.Trigger asChild>
          <IconButton aria-label={label + '操作'} icon={<Diamond aria-hidden="true" size={14} fill={atKey ? 'currentColor' : 'none'} />}
            disabled={suspended} type="button" variant="secondary" />
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Content className="workbench-menu" align="end" collisionPadding={8}>
            {previous !== undefined && <Menu.Item onSelect={() => seek(previous)}>上一个关键帧</Menu.Item>}
            {next !== undefined && <Menu.Item onSelect={() => seek(next)}>下一个关键帧</Menu.Item>}
            {canAdd && <Menu.Item onSelect={() => run(() => addLayerMotionKey(snapshot, shot, layer))}>添加变换关键帧</Menu.Item>}
            {canDelete && <Menu.Item onSelect={remove}>删除当前关键帧</Menu.Item>}
          </Menu.Content>
        </Menu.Portal>
      </Menu.Root>}
      {failure?.scope === scope && <span role="alert">{failure.message}</span>}
    </div>
  );
}
