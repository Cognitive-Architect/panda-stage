import { useMemo, useState, useSyncExternalStore } from 'react';
import {
  AlignCenterVertical,
  Crosshair,
  Link2,
  Lock,
  Pencil,
  Unlink2,
  Unlock,
  X,
} from 'lucide-react';
import {
  LayerService,
  validBatchLayerParentTargets,
  type Layer,
  type Project,
  type Shot,
} from '../../../domain';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { layerStore } from '../../stores/layerStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { timelineUiStore } from '../timeline/timelineUiStore';
import { BatchLayoutControls } from './BatchLayoutControls';
import { BatchRenameFields } from './BatchRenameFields';

const layerService = new LayerService();

type BatchToolSection = 'parent' | 'layout' | 'rename';

export interface LayerBatchToolbarProps {
  readonly snapshot: EditorProjectSnapshot;
  readonly projectInstanceId: number | null;
  readonly shot: Shot;
  readonly selectedContentIds: readonly string[];
  readonly hiddenSelectedCount: number;
}

/**
 * Compact contextual batch toolbar shown ONLY when 2+ content layers are
 * selected in the unified formal selection (`selectionStore`).
 */
export function LayerBatchToolbar({
  snapshot,
  projectInstanceId,
  shot,
  selectedContentIds,
  hiddenSelectedCount,
}: LayerBatchToolbarProps): React.JSX.Element | null {
  const [activeSection, setActiveSection] = useState<BatchToolSection>('parent');
  const [batchParentId, setBatchParentId] = useState('');
  const [batchError, setBatchError] = useState('');
  const activeLayerId = useSyncExternalStore(
    selectionStore.subscribe,
    selectionStore.getSelectedLayerId,
  );

  const selectedLayers = useMemo(() => {
    const idSet = new Set(selectedContentIds);
    return shot.layers
      .filter((layer) => layer.id !== shot.backgroundLayerId && idSet.has(layer.id))
      .sort((left, right) => left.zIndex - right.zIndex);
  }, [selectedContentIds, shot]);

  const editableLayers = useMemo(
    () => selectedLayers.filter((layer) => !layer.locked),
    [selectedLayers],
  );
  const lockedCount = selectedLayers.length - editableLayers.length;
  const editableIds = useMemo(
    () => editableLayers.map((layer) => layer.id),
    [editableLayers],
  );

  const batchTargets = useMemo(
    () =>
      editableIds.length > 0
        ? validBatchLayerParentTargets(shot, editableIds)
        : [],
    [editableIds, shot],
  );

  const selectedHasDynamicKeys = useMemo(
    () => editableLayers.some((layer) => Boolean(layer.parentKeys?.length)),
    [editableLayers],
  );

  if (selectedLayers.length < 2) return null;

  const effectiveBatchTargetId = batchTargets.some(({ id }) => id === batchParentId)
    ? batchParentId
    : '';

  const isContextLive = (): boolean =>
    editorProjectStore.getProjectInstanceId() === projectInstanceId &&
    editorProjectStore.getSnapshot() === snapshot &&
    shotStore.getCurrentShotId() === shot.id;

  const applyProjectEdit = (label: string, edit: (project: Project) => Project): void => {
    if (!isContextLive()) {
      setBatchError('工程或镜头已变更，请重新选择图层。');
      return;
    }
    try {
      const next = edit(snapshot.project);
      if (next !== snapshot.project) {
        editorProjectStore.updateProject(next, label);
      }
      setBatchError('');
    } catch (cause) {
      setBatchError(cause instanceof Error ? cause.message : '批量操作失败。');
    }
  };

  const runBatchParentCommand = (run: () => void, fallbackError: string): void => {
    if (!isContextLive()) {
      setBatchError('工程或镜头已变更，请重新选择图层。');
      return;
    }
    try {
      run();
      setBatchError('');
    } catch (cause) {
      setBatchError(cause instanceof Error ? cause.message : fallbackError);
    }
  };

  const lockableLayers: readonly Layer[] = editableLayers;
  const unlockableLayers: readonly Layer[] = selectedLayers.filter((layer) => layer.locked);
  const activeLayer =
    selectedLayers.find((layer) => layer.id === activeLayerId) ?? selectedLayers[0] ?? null;

  return (
    <div
      className="workbench-layer-batch-bar"
      data-testid="batch-parent-toolbar"
    >
      <div className="workbench-layer-batch-header">
        <span className="workbench-layer-batch-count" data-testid="layer-batch-count">
          已选 {selectedLayers.length} 项
          {activeLayer ? ` · 参照：${activeLayer.name}` : ''}
          {hiddenSelectedCount > 0 ? `（含 ${hiddenSelectedCount} 项筛选隐藏）` : ''}
          {lockedCount > 0 ? ` · ${lockedCount} 项锁定` : ''}
        </span>
        <button
          type="button"
          className="workbench-layer-batch-clear"
          aria-label="切换活动参照对象"
          title="切换活动参照对象（保持选区）"
          data-testid="layer-batch-cycle-active"
          onClick={() => {
            selectionStore.cycleActiveLayer(1);
          }}
        >
          <Crosshair size={12} aria-hidden="true" />
          <span>切参照</span>
        </button>
        <button
          type="button"
          className="workbench-layer-batch-clear"
          aria-label="清空图层选区"
          data-testid="layer-batch-clear"
          onClick={() => {
            selectionStore.clear();
            setBatchError('');
          }}
        >
          <X size={12} aria-hidden="true" />
          <span>清空</span>
        </button>
      </div>

      <div className="workbench-layer-batch-tabs" role="tablist" aria-label="批量操作类别">
        <button
          type="button"
          role="tab"
          aria-selected={activeSection === 'parent'}
          data-testid="layer-batch-tab-parent"
          onClick={() => setActiveSection('parent')}
        >
          <Link2 size={12} aria-hidden="true" />
          <span>父级</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeSection === 'layout'}
          data-testid="layer-batch-tab-layout"
          onClick={() => setActiveSection('layout')}
        >
          <AlignCenterVertical size={12} aria-hidden="true" />
          <span>对齐</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeSection === 'rename'}
          data-testid="layer-batch-tab-rename"
          onClick={() => setActiveSection('rename')}
        >
          <Pencil size={12} aria-hidden="true" />
          <span>改名</span>
        </button>
        {lockableLayers.length > 0 ? (
          <button
            type="button"
            title={`锁定 ${lockableLayers.length} 个未锁定图层`}
            data-testid="layer-batch-lock"
            onClick={() =>
              applyProjectEdit('批量锁定图层', (project) =>
                lockableLayers.reduce(
                  (next, layer) => layerService.setLocked(next, shot.id, layer.id, true),
                  project,
                ),
              )
            }
          >
            <Lock size={12} aria-hidden="true" />
            <span>锁定</span>
          </button>
        ) : null}
        {unlockableLayers.length > 0 ? (
          <button
            type="button"
            title={`解锁 ${unlockableLayers.length} 个已锁定图层`}
            data-testid="layer-batch-unlock"
            onClick={() =>
              applyProjectEdit('批量解锁图层', (project) =>
                unlockableLayers.reduce(
                  (next, layer) => layerService.setLocked(next, shot.id, layer.id, false),
                  project,
                ),
              )
            }
          >
            <Unlock size={12} aria-hidden="true" />
            <span>解锁</span>
          </button>
        ) : null}
      </div>

      {activeSection === 'parent' ? (
        <div className="workbench-layer-batch-section">
          {lockedCount > 0 ? (
            <div className="workbench-layer-batch-note" data-testid="batch-parent-locked-note">
              父级批量命令仅作用于 {editableIds.length} 个未锁定图层（已锁定图层保持不变）
            </div>
          ) : null}
          {selectedHasDynamicKeys ? (
            <div className="workbench-layer-batch-note" data-testid="batch-parent-dynamic-note">
              含动态交接层：仅改静态基础父级，保留后续交接段
            </div>
          ) : null}
          <div className="workbench-layer-batch-controls">
            <select
              aria-label="批量目标父级"
              data-testid="batch-parent-target-select"
              value={effectiveBatchTargetId}
              disabled={editableIds.length === 0}
              onChange={(event) => setBatchParentId(event.currentTarget.value)}
            >
              <option value="">选择父级图层…</option>
              {batchTargets.map((target) => (
                <option key={target.id} value={target.id}>
                  {target.name}
                </option>
              ))}
            </select>
            <button
              type="button"
              data-testid="batch-parent-bind"
              data-ui-button
              data-ui-variant="secondary"
              disabled={!effectiveBatchTargetId || editableIds.length === 0}
              onClick={() => {
                if (!effectiveBatchTargetId || editableIds.length === 0) return;
                runBatchParentCommand(
                  () =>
                    layerStore.batchSetParent(
                      editableIds,
                      effectiveBatchTargetId,
                      timelineUiStore.getSnapshot().currentTimeMs,
                    ),
                  '无法批量绑定父级。',
                );
              }}
            >
              <Link2 size={12} aria-hidden="true" />
              <span>绑定</span>
            </button>
            <button
              type="button"
              data-testid="batch-parent-detach"
              data-ui-button
              data-ui-variant="secondary"
              disabled={editableIds.length === 0}
              onClick={() => {
                if (editableIds.length === 0) return;
                runBatchParentCommand(
                  () =>
                    layerStore.batchDetachParent(
                      editableIds,
                      timelineUiStore.getSnapshot().currentTimeMs,
                    ),
                  '无法批量解除绑定。',
                );
              }}
            >
              <Unlink2 size={12} aria-hidden="true" />
              <span>解绑</span>
            </button>
            <button
              type="button"
              data-testid="batch-parent-create-control"
              data-ui-button
              data-ui-variant="secondary"
              disabled={editableIds.length === 0}
              onClick={() => {
                if (editableIds.length === 0) return;
                runBatchParentCommand(
                  () =>
                    layerStore.createControllerAndBindLayers(
                      editableIds,
                      timelineUiStore.getSnapshot().currentTimeMs,
                    ),
                  '无法新建控制层并绑定。',
                );
              }}
            >
              <Crosshair size={12} aria-hidden="true" />
              <span>新建控制层并绑定</span>
            </button>
          </div>
        </div>
      ) : null}

      {activeSection === 'layout' ? (
        <div className="workbench-layer-batch-section" data-testid="layer-batch-layout-section">
          <BatchLayoutControls
            snapshot={snapshot}
            shotId={shot.id}
            selectedLayers={selectedLayers}
            onApply={applyProjectEdit}
          />
        </div>
      ) : null}

      {activeSection === 'rename' ? (
        <div className="workbench-layer-batch-section" data-testid="layer-batch-rename-section">
          {editableLayers.length === 0 ? (
            <div className="workbench-layer-batch-note">所选图层均已锁定，请先解锁后再批量改名。</div>
          ) : (
            <BatchRenameFields
              entries={editableLayers}
              onApply={(names) =>
                applyProjectEdit('批量改名图层', (project) =>
                  layerService.renameContentLayers(project, shot.id, names),
                )
              }
            />
          )}
        </div>
      ) : null}

      {batchError ? (
        <div className="workbench-layer-batch-error" role="alert">
          {batchError}
        </div>
      ) : null}
    </div>
  );
}
