import { useState, useSyncExternalStore } from 'react';
import { LayerMotionService, LayerService, layerHasNonNeutralMotion, type Layer, type Project } from '../../../domain';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { layoutPreviewStore } from '../../stores/layoutPreviewStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { timelineUiStore } from '../timeline/timelineUiStore';
import { BatchLayoutControls } from './BatchLayoutControls';
import { BatchRenameFields } from './BatchRenameFields';
import {
  analyzeBatchLayerDeleteImpact,
  sameLayerDeleteImpact,
  type BatchLayerDeleteImpact,
} from './layerDeleteSafety';

const service = new LayerService();
const motion = new LayerMotionService();

export function BatchLayerControls({ snapshot, shotId, layers, organizationAvailable = false }: {
  snapshot: EditorProjectSnapshot;
  shotId: string;
  layers: readonly Layer[];
  organizationAvailable?: boolean;
}): React.JSX.Element {
  const selectedIds = useSyncExternalStore(selectionStore.subscribe, selectionStore.getBatchLayerIds);
  const instance = editorProjectStore.getProjectInstanceId();
  const [error, setError] = useState('');
  const [deleteSelection, setDeleteSelection] = useState<{
    projectInstanceId: number | null;
    revision: number;
    ids: readonly string[];
    impact: BatchLayerDeleteImpact;
  }>();
  const selected = layers.filter((layer) => selectedIds.includes(layer.id));
  const editable = selected.filter((layer) => !layer.locked);
  const duplicable = editable.filter((layer) => layer.source.kind === 'animation' && layer.animationPlayback);
  const recenterable = editable.flatMap((layer) => {
    const motion = layer.shotMotion;
    const basis = motion?.graphicBasis;
    if (!motion || !basis) return [];
    const x = basis.sourceCanvas.width / 2;
    const y = basis.sourceCanvas.height / 2;
    if ((basis.pivot.x === x && basis.pivot.y === y) || layerHasNonNeutralMotion(motion, basis.target)) return [];
    return [{ id: layer.id, x, y }];
  });
  const currentShot = snapshot.project.shots.find((candidate) => candidate.id === shotId) ?? null;
  const liveBatchDeleteImpact = currentShot
    ? analyzeBatchLayerDeleteImpact(currentShot, editable.map(({ id }) => id))
    : null;
  const pendingDelete =
    deleteSelection &&
    liveBatchDeleteImpact &&
    deleteSelection.projectInstanceId === editorProjectStore.getProjectInstanceId() &&
    deleteSelection.revision === snapshot.revision &&
    editable.length > 0 &&
    editable.length === deleteSelection.ids.length &&
    editable.every(({ id }, index) => id === deleteSelection.ids[index]) &&
    sameLayerDeleteImpact(deleteSelection.impact, liveBatchDeleteImpact)
      ? deleteSelection
      : undefined;

  function apply(label: string, edit: (project: Project) => Project): void {
    if (editorProjectStore.getSnapshot() !== snapshot || editorProjectStore.getProjectInstanceId() !== instance ||
        shotStore.getCurrentShotId() !== shotId || selectionStore.getBatchLayerIds() !== selectedIds) {
      setError('镜头已变更，请重新选择图层。');
      return;
    }
    try {
      const project = edit(snapshot.project);
      if (project !== snapshot.project) editorProjectStore.updateProject(project, label);
      setError('');
      setDeleteSelection(undefined);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '批量操作失败。');
    }
  }

  return <details data-testid="batch-layer-controls" onKeyDown={(event) => {
    if (event.key === 'Delete' || event.key === 'Backspace') event.stopPropagation();
  }} onToggle={(event) => {
    if (event.currentTarget.open) return;
    layoutPreviewStore.clear();
    setDeleteSelection(undefined);
  }}>
    <summary>批量管理图层{selected.length ? `（${selected.length}）` : ''}</summary>
    {!organizationAvailable && <>
      <BatchLayoutControls snapshot={snapshot} shotId={shotId} selectedLayers={selected} onApply={apply} />
      <BatchRenameFields entries={editable} onApply={(names) => apply('批量改名图层',
        (project) => service.renameContentLayers(project, shotId, names))} />
    </>}
    <div className="layer-order-actions">
      <button type="button" disabled={!duplicable.length} onClick={() => apply('批量复制动画实例',
        (project) => duplicable.reduce((next, layer) => service.duplicateAnimationLayer(next, shotId, layer.id).project, project)
      )}>复制动画实例（{duplicable.length}）</button>
      {!organizationAvailable && <>
      <button type="button" disabled={!editable.length} onClick={() => apply('批量锁定图层',
        (project) => editable.reduce((next, layer) => service.setLocked(next, shotId, layer.id, true), project)
      )}>锁定（{editable.length}）</button>
      <button type="button" disabled={editable.length === selected.length} onClick={() => apply('批量解锁图层',
        (project) => selected.reduce((next, layer) => service.setLocked(next, shotId, layer.id, false), project)
      )}>解锁（{selected.length - editable.length}）</button>
      </>}
      <button type="button" disabled={!recenterable.length} onClick={() => apply('批量重置中心点',
        (project) => recenterable.reduce((next, { id, x, y }) =>
          motion.recalibratePivot(next, { shotId, layerId: id }, { space: 'target-local', x, y }), project)
      )}>重置中心点（{recenterable.length}）</button>
      <button type="button" disabled={!editable.length} onClick={() => {
        if (!liveBatchDeleteImpact) return;
        if (!pendingDelete) {
          setDeleteSelection({
            projectInstanceId: editorProjectStore.getProjectInstanceId(),
            revision: snapshot.revision,
            ids: editable.map(({ id }) => id),
            impact: liveBatchDeleteImpact,
          });
          return;
        }
        const { currentTimeMs } = timelineUiStore.getSnapshot();
        apply('批量删除图层',
          (project) => editable.reduce((next, layer) => service.deleteLayer(next, shotId, layer.id, currentTimeMs), project));
      }}>{pendingDelete ? '确认删除图层' : '删除图层'}（{editable.length}）</button>
      {pendingDelete ? <button type="button" onClick={() => setDeleteSelection(undefined)}>取消删除</button> : null}
    </div>
    {pendingDelete ? <p role="alert">{pendingDelete.impact.summary}</p> : null}
    {error ? <p role="alert">{error}</p> : null}
  </details>;
}
