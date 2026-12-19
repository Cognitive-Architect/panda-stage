import { useRef, useState } from 'react';
import * as Menu from '@radix-ui/react-dropdown-menu';
import { Diamond } from 'lucide-react';
import { LayerMotionService, layerCompositeKeyTimes, recognizePositionChain, type Layer, type Shot } from '../../../domain';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { positionStore } from '../../stores/positionStore';
import { positionAuthoringSessionStore, usePositionAuthoringSession } from '../../stores/positionAuthoringSessionStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { Button } from '../../ui';
import { addLayerMotionKey } from '../timeline/addLayerMotionKey';
import { timelineUiStore } from '../timeline/timelineUiStore';
import { canInsertLayerMotionKeyAtTime, isSupportedLayerMotionLayer } from './layerTransformTemporalGuard';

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
  const positionEntry = rootMotion ? null : positionAuthoringSessionStore.getEntryState();
  const readOnly = position?.status === 'playback-only';
  const times = rootMotion ? layerCompositeKeyTimes(layer)
    : position && position.status !== 'playback-only'
      ? position.chain.points.filter(point => point.kind === 'key').map(point => point.timeMs)
      : [];
  const atKey = times.includes(timeMs);
  const previous = times.filter(time => time < timeMs).at(-1);
  const next = times.find(time => time > timeMs);
  const canAddRootKey = !suspended && !atKey && !positionDraft && (rootMotion || timeMs > 0) &&
    canInsertLayerMotionKeyAtTime(snapshot.project, shot.id, layer.id, timeMs);
  const canAddPositionKey = !rootMotion && !suspended && !layer.locked && !readOnly && !hasDraft &&
    !atKey && Boolean(positionEntry?.canHold);
  const canStartPositionAuthoring = !rootMotion && !suspended && !layer.locked && !readOnly && !hasDraft &&
    Boolean(positionEntry?.canBegin);
  const canDelete = atKey && !suspended && !layer.locked && !readOnly && !hasDraft;
  const hasMenuActions = canAddRootKey || canAddPositionKey || canStartPositionAuthoring || canDelete ||
    previous !== undefined || next !== undefined;
  const label = rootMotion ? '变换关键帧' : '位置关键帧';
  const status = readOnly ? '旧动画 · 只读'
    : hasDraft ? '位置草稿'
    : atKey ? '当前有键'
    : !rootMotion && timeMs === 0
      ? (times.length > 0 ? '0:00 基础姿态' : '0:00 基础姿态 · 非零帧可加键')
    : times.length > 0 ? '当前无键'
    : '未设关键帧';
  const keyState = hasDraft ? 'draft' : atKey ? 'key' : times.length > 0 ? 'evaluated' : 'static';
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

  const addPositionKey = () => {
    if (!canAddPositionKey) return;
    run(() => {
      const liveEntry = positionAuthoringSessionStore.getEntryState();
      if (!liveEntry.canHold) {
        throw new Error(liveEntry.reason?.message ?? '当前帧不可添加位置关键帧。');
      }
      if (liveEntry.requiresTimeSync && liveEntry.shotDurationMs !== null) {
        timelineUiStore.syncToLegalFrame(liveEntry.shotDurationMs);
      }
      const result = positionAuthoringSessionStore.createHold();
      if (result.status !== 'committed') {
        throw new Error(result.error.message);
      }
    });
  };

  const beginPositionAuthoring = () => {
    if (!canStartPositionAuthoring) return;
    run(() => {
      const liveEntry = positionAuthoringSessionStore.getEntryState();
      if (!liveEntry.canBegin) {
        throw new Error(liveEntry.reason?.message ?? '当前帧不可调整位置。');
      }
      if (liveEntry.requiresTimeSync && liveEntry.shotDurationMs !== null) {
        timelineUiStore.syncToLegalFrame(liveEntry.shotDurationMs);
      }
      const result = positionAuthoringSessionStore.begin();
      if (!result.ok) {
        throw new Error(result.error.message);
      }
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
    <div className="inspector-keyframe-row" data-testid="inspector-image-keyframes" data-key-state={keyState}>
      {(readOnly || hasDraft || (!rootMotion && timeMs === 0 && !atKey) || !hasMenuActions) &&
        <span className="inspector-keyframe-summary">{status}</span>}
      {hasMenuActions && <Menu.Root onOpenChange={open => {
        if (open) openedScope.current = scope;
      }}>
        <Menu.Trigger asChild>
          <Button
            className="inspector-keyframe-trigger"
            data-testid="inspector-image-keyframe-menu-trigger"
            data-key-state={keyState}
            aria-label={label + '操作'}
            title={status}
            disabled={suspended}
            type="button"
            variant="secondary"
          >
            <Diamond aria-hidden="true" size={13} fill={atKey ? 'currentColor' : 'none'} />
            <span>关键帧</span>
          </Button>
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Content className="workbench-menu" align="end" collisionPadding={8}>
            {previous !== undefined && <Menu.Item onSelect={() => seek(previous)}>上一个关键帧</Menu.Item>}
            {next !== undefined && <Menu.Item onSelect={() => seek(next)}>下一个关键帧</Menu.Item>}
            {canAddRootKey && <Menu.Item onSelect={() => run(() => addLayerMotionKey(snapshot, shot, layer))}>添加变换关键帧</Menu.Item>}
            {canAddPositionKey && <Menu.Item onSelect={addPositionKey}>添加位置关键帧</Menu.Item>}
            {canStartPositionAuthoring && <Menu.Item onSelect={beginPositionAuthoring}>调整当前帧位置</Menu.Item>}
            {canDelete && <Menu.Item onSelect={remove}>删除当前关键帧</Menu.Item>}
          </Menu.Content>
        </Menu.Portal>
      </Menu.Root>}
      {failure?.scope === scope && <span role="alert">{failure.message}</span>}
    </div>
  );
}
