import { useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { repeatCommandStore } from '../../stores/repeatCommandStore';
import { selectiveClipboardStore } from '../../stores/selectiveClipboardStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { ClipboardCopy, ClipboardPaste, Eye, EyeOff, Globe, Plus } from 'lucide-react';
import {
  applyGroupSpatialTransform,
  applyScopedBatchPropertyEdit,
  applySelectivePaste,
  captureSelectiveLayerSnapshot,
  collectScopedLayerTargets,
  validateScopedTargetPlanFreshness,
  type ScopedBatchPropertyPatch,
  type SelectivePasteGroup,
} from '../../../domain';
import { Button, DecorativeIcon } from '../../ui';
import { InspectorNumericFields, NumericField } from '../../ui/NumericField';
import { timelineUiStore } from '../timeline/timelineUiStore';
import { SetCanvasPropertyPreviewContext, type CanvasPropertyPreview } from './CanvasPropertyPreview';
import { applyBatchPropertyEdit, projectBatchPropertyRows, type BatchProperty } from './batchPropertyEditing';
import { isSupportedLayerMotionLayer } from './layerTransformTemporalGuard';
import './batch-property-controls.css';

const fields = {
  x: { label: '位置 X', unit: 'px', history: '批量修改位置 X' },
  y: { label: '位置 Y', unit: 'px', history: '批量修改位置 Y' },
  scale: { label: '缩放', unit: '%', history: '批量修改缩放' },
  rotation: { label: '旋转', unit: '°', history: '批量修改旋转' },
  opacity: { label: '不透明度', unit: '%', history: '批量修改不透明度' },
} satisfies Record<BatchProperty, { label: string; unit: string; history: string }>;

const pasteGroups: ReadonlyArray<readonly [SelectivePasteGroup, string]> = [
  ['transform', '变换'], ['opacity', '不透明度'], ['visible', '可见性'],
  ['visualEffects', '特效'], ['expression', '表情'], ['playback', '播放'], ['motionKeys', '运动键'],
];

interface BatchPropertyControlsProps {
  snapshot: EditorProjectSnapshot;
  shotId: string;
  ids: readonly string[];
  primaryId: string | null;
  timeMs: number;
  autoKey: boolean;
  suspended: boolean;
}

export function BatchPropertyControls({
  snapshot, shotId, ids, primaryId, timeMs, autoKey, suspended,
}: BatchPropertyControlsProps): React.JSX.Element {
  const instance = editorProjectStore.getProjectInstanceId();
  const anchor = selectionStore.getSelectionAnchorLayerId();
  const setCanvasPreview = useContext(SetCanvasPropertyPreviewContext);
  const root = useRef<HTMLElement>(null);
  const ownPreview = useRef<CanvasPropertyPreview | null>(null);
  const [error, setError] = useState('');
  const [scopeMode, setScopeMode] = useState<'current-shot' | 'project-same-source'>('current-shot');
  const [groupFeedback, setGroupFeedback] = useState('');
  const [groupFactor, setGroupFactor] = useState('1.1');
  const [copyGroups, setCopyGroups] = useState<readonly SelectivePasteGroup[]>(['opacity', 'visualEffects']);
  const factor = Number(groupFactor);
  const clipboardSnapshot = useSyncExternalStore(
    selectiveClipboardStore.subscribe,
    selectiveClipboardStore.getSnapshot,
  );
  const [selectionIdentity, setSelectionIdentity] = useState({ ids, generation: 0 });
  if (selectionIdentity.ids !== ids) {
    setSelectionIdentity({ ids, generation: selectionIdentity.generation + 1 });
  }

  const crossShotPlan = useMemo(() => {
    if (scopeMode !== 'project-same-source') return null;
    return collectScopedLayerTargets(snapshot.project, {
      scope: { kind: 'project' },
      projectInstanceId: instance,
      baseRevision: snapshot.revision,
      commandKind: 'batch-property',
      seedTargets: ids.map((layerId) => ({ shotId, layerId })),
      semantic: 'same-source',
    });
  }, [scopeMode, snapshot.project, snapshot.revision, instance, ids, shotId]);

  const rows = useMemo(() => projectBatchPropertyRows(snapshot.project, shotId, ids, primaryId, timeMs, autoKey),
    [snapshot.project, shotId, ids, primaryId, timeMs, autoKey]);

  const clearPreview = useCallback(() => {
    const previous = ownPreview.current;
    if (!previous) return;
    ownPreview.current = null;
    setCanvasPreview?.(current => current === previous ? null : current);
  }, [setCanvasPreview]);

  useLayoutEffect(() => {
    setError('');
    return clearPreview;
  }, [snapshot, instance, shotId, ids, primaryId, anchor, timeMs, autoKey, suspended, clearPreview]);

  const isLive = () => {
    const liveUi = timelineUiStore.getSnapshot();
    return !suspended && root.current?.isConnected &&
      !root.current.closest('[inert], [hidden], details:not([open])') &&
      editorProjectStore.getProjectInstanceId() === instance &&
      editorProjectStore.getSnapshot() === snapshot && shotStore.getCurrentShotId() === shotId &&
      selectionStore.getSelectedLayerIds() === ids && selectionStore.getSelectedLayerId() === primaryId &&
      selectionStore.getSelectionAnchorLayerId() === anchor &&
      liveUi.currentTimeMs === timeMs && liveUi.layerMotionAutoKey === autoKey;
  };

  const buildPropertyPatch = (
    property: BatchProperty,
    mode: 'absolute' | 'relative' | 'factor',
    value: number,
  ): ScopedBatchPropertyPatch | null => {
    if (property === 'x' || property === 'y') {
      return mode === 'factor' ? null : { [property]: { mode, value } };
    }
    if (property === 'scale') {
      return { scale: { mode, value: mode === 'factor' ? value : value / 100 } };
    }
    if (property === 'rotation') {
      return mode === 'factor' ? null : { rotationDeg: { mode, value } };
    }
    return { opacity: { mode, value: mode === 'factor' ? value : value / 100 } };
  };

  const edit = (property: BatchProperty, mode: 'absolute' | 'relative' | 'factor', value: number, preview: boolean) => {
    if (!isLive()) {
      clearPreview();
      return;
    }
    try {
      let project: typeof snapshot.project;
      if (scopeMode === 'project-same-source' && crossShotPlan) {
        const freshness = validateScopedTargetPlanFreshness(crossShotPlan, snapshot.project, {
          projectInstanceId: instance,
          currentRevision: snapshot.revision,
          expectedCommandKind: 'batch-property',
        });
        if (!freshness.ok) {
          clearPreview();
          setError(freshness.reason);
          return;
        }
        const patch = buildPropertyPatch(property, mode, value);
        if (!patch) {
          clearPreview();
          return;
        }
        const scoped = applyScopedBatchPropertyEdit(
          snapshot.project,
          crossShotPlan.eligibleTargets,
          patch,
        );
        project = scoped.project;
      } else {
        project = applyBatchPropertyEdit(snapshot.project, shotId, ids, primaryId, timeMs, autoKey, property, mode, value);
      }
      if (project === snapshot.project) {
        clearPreview();
      } else if (preview) {
        const next: CanvasPropertyPreview = {
          project, instance, revision: snapshot.revision, shotId, layerId: primaryId, timeMs,
          batchScope: { ids, autoKey },
        };
        ownPreview.current = next;
        setCanvasPreview?.(next);
      } else {
        clearPreview();
        const historyLabel =
          scopeMode === 'project-same-source' && crossShotPlan
            ? `跨镜头${fields[property].history}（${crossShotPlan.shotCount} 镜头）`
            : fields[property].history;
        editorProjectStore.updateProject(project, historyLabel);
        const patch = buildPropertyPatch(property, mode, value);
        if (patch) {
          repeatCommandStore.record({
            kind: 'batch-property',
            label: historyLabel,
            patch,
            batchProperty: property,
            batchMode: mode,
            batchValue: value,
            preserveTimeAndAutoKey: scopeMode === 'current-shot',
            recordedAutoKey: autoKey,
          });
        }
      }
      setError('');
    } catch (cause) {
      clearPreview();
      setError(cause instanceof Error ? cause.message : '无法修改共同属性。');
    }
  };
  const scope = JSON.stringify([selectionIdentity.generation, instance, snapshot.revision, shotId, ids, primaryId, anchor,
    timeMs, autoKey, suspended]);
  const shot = snapshot.project.shots.find(shot => shot.id === shotId);
  const selected = shot?.layers.filter(layer => ids.includes(layer.id)) ?? [];
  const lockedCount = selected.filter(layer => layer.locked).length;
  const showAutoKey = selected.some(layer => !layer.locked && isSupportedLayerMotionLayer(snapshot.project, shot, layer));
  const visibilityEligible = selected.filter(
    layer => !layer.locked && layer.id !== shot?.backgroundLayerId && layer.source.kind !== 'control',
  );
  const allVisible = visibilityEligible.length > 0 && visibilityEligible.every(layer => layer.visible);
  const allHidden = visibilityEligible.length > 0 && visibilityEligible.every(layer => !layer.visible);
  const mixedVisible = visibilityEligible.length > 0 && !allVisible && !allHidden;

  const transformScopes = [...new Set(rows.filter(row => row.property !== 'opacity').map(row => row.scopeLabel))];
  const sharedScope = transformScopes.length === 1 ? transformScopes[0] : undefined;
  const coverage = rows[0];
  const sharedCoverage = coverage && rows.every(row =>
    row.editableCount === coverage.editableCount && row.lockedCount === coverage.lockedCount &&
    row.excludedCount === coverage.excludedCount,
  ) ? coverage : undefined;
  const describeCoverage = (row: Pick<NonNullable<typeof coverage>, 'editableCount' | 'lockedCount' | 'excludedCount'>) =>
    `${row.editableCount}/${ids.length} 项可改${row.lockedCount > 0 ? ` · ${row.lockedCount} 项锁定` : ''}${row.excludedCount > 0 ? ` · ${row.excludedCount} 项范围不适用` : ''}`;

  return (
    <section ref={root} className="batch-property-controls" aria-label="共同属性" data-testid="batch-property-controls">
      <div className="batch-property-heading">
        <strong>共同属性</strong>
        <span data-testid="batch-property-count">已选 {ids.length} 项{lockedCount > 0 && ` · ${lockedCount} 项锁定`}</span>
        {snapshot.project.shots.length > 1 ? (
          <Button
            type="button"
            variant={scopeMode === 'project-same-source' ? 'primary' : 'secondary'}
            aria-pressed={scopeMode === 'project-same-source'}
            data-testid="batch-property-scope-toggle"
            disabled={suspended}
            title="在保留当前镜头选区的前提下，将本次修改扩展到全工程同源图层"
            onClick={() =>
              setScopeMode((prev) =>
                prev === 'current-shot' ? 'project-same-source' : 'current-shot',
              )
            }
          >
            <DecorativeIcon icon={Globe} size={14} />
            {scopeMode === 'project-same-source' ? '全工程同源' : '当前镜头'}
          </Button>
        ) : null}
        {showAutoKey ? (
          <Button type="button" variant={autoKey ? 'primary' : 'secondary'} aria-pressed={autoKey}
            data-testid="batch-property-auto-key" disabled={suspended}
            title={autoKey ? '修改变换时记录适用图层的关键帧' : '修改基准变换，不新增关键帧'}
            onClick={() => {
              if (!isLive()) return;
              clearPreview();
              timelineUiStore.setLayerMotionAutoKey(!autoKey);
            }}>
            <DecorativeIcon icon={Plus} size={14} />自动关键帧
          </Button>
        ) : null}
      </div>
      {crossShotPlan ? (
        <p className="batch-property-note" data-testid="batch-property-cross-shot-preview">
          作用范围：全工程同源 · {crossShotPlan.shotCount} 镜头 / {crossShotPlan.eligibleTargets.length} 项可改
          {crossShotPlan.skippedLocked.length > 0 ? ` · ${crossShotPlan.skippedLocked.length} 项锁定跳过` : ''}
        </p>
      ) : null}
      {(sharedScope || (sharedCoverage && sharedCoverage.editableCount !== ids.length)) && (
        <p className="batch-property-note" data-testid="batch-property-shared-scope">
          {[sharedScope, sharedCoverage && sharedCoverage.editableCount !== ids.length
            ? describeCoverage(sharedCoverage) : null].filter(Boolean).join(' · ')}
        </p>
      )}
      {rows.length === 0 ? <p className="batch-property-note">当前选区在此帧没有可共同编辑的属性。</p> : (
        <InspectorNumericFields.Provider value={true}>
          {visibilityEligible.length > 0 ? (
            <div className="batch-property-row" data-testid="batch-property-row-visible">
              <label>可见性</label>
              <Button
                type="button"
                variant="secondary"
                disabled={suspended}
                data-testid="batch-property-visible-toggle"
                onClick={() => {
                  if (!isLive()) return;
                  clearPreview();
                  const nextVisible = !allVisible;
                  const targetList =
                    scopeMode === 'project-same-source' && crossShotPlan
                      ? crossShotPlan.eligibleTargets
                      : visibilityEligible.map((layer) => ({ shotId, layerId: layer.id }));
                  const result = applyScopedBatchPropertyEdit(
                    snapshot.project,
                    targetList,
                    { visible: nextVisible },
                  );
                  if (result.project !== snapshot.project) {
                    const label =
                      scopeMode === 'project-same-source' && crossShotPlan
                        ? nextVisible
                          ? `跨镜头显示图层（${crossShotPlan.shotCount} 镜头）`
                          : `跨镜头隐藏图层（${crossShotPlan.shotCount} 镜头）`
                        : nextVisible
                          ? '批量显示图层'
                          : '批量隐藏图层';
                    editorProjectStore.updateProject(result.project, label);
                    repeatCommandStore.record({
                      kind: 'batch-property',
                      label,
                      patch: { visible: nextVisible },
                    });
                  }
                }}
              >
                <DecorativeIcon icon={allHidden ? EyeOff : Eye} size={14} />
                {mixedVisible ? '混合（点击全部显示）' : allVisible ? '全部可见' : '全部隐藏'}
              </Button>
            </div>
          ) : null}
          {rows.map(row => {
            const { property, value, editableCount, min, max, minDelta, maxDelta, scopeLabel } = row;
            const { label, unit } = fields[property];
            const localScope = !sharedScope && property !== 'opacity' ? scopeLabel : '';
            const localCoverage = !sharedCoverage && editableCount !== ids.length ? describeCoverage(row) : '';
            return (
              <div key={property} className="batch-property-row" data-testid={`batch-property-row-${property}`}>
                <label htmlFor={`batch-property-${property}`}>{label}</label>
                <NumericField
                  id={`batch-property-${property}`} testId={`batch-property-${property}`}
                  label={`共同${label}${value === null ? '（混合值）' : ''}`} scrubLabel={unit} scope={scope}
                  value={value === null ? '' : String(value)}
                  idleDisplayValue={value === null ? undefined : String(Number(value.toFixed(2)))}
                  placeholder={value === null ? '—' : undefined}
                  step={1} min={min} max={max} disabled={suspended || editableCount === 0}
                  relative={{
                    min: minDelta, max: maxDelta,
                    onPreview: delta => edit(property, 'relative', delta, true),
                    onCommit: delta => edit(property, 'relative', delta, false),
                  }}
                  onCommit={value => edit(property, 'absolute', value, false)}
                  onCancel={() => { clearPreview(); setError(''); }}
                />
                {(localScope || localCoverage) && (
                  <span className="batch-property-note" data-testid={`batch-property-scope-${property}`}>
                    {[localScope, localCoverage].filter(Boolean).join(' · ')}
                  </span>
                )}
              </div>
            );
          })}
          <div className="batch-property-row" data-testid="batch-property-group-tools">
            <label>整体与属性复用</label>
            <input type="number" min="0.01" step="0.1" value={groupFactor} disabled={suspended}
              aria-label="选区整体缩放倍率" onChange={event => setGroupFactor(event.target.value)} />
            <details>
              <summary>选择复制属性组</summary>
              {pasteGroups.map(([group, label]) => <label key={group}>
                <input type="checkbox" checked={copyGroups.includes(group)} disabled={suspended}
                  onChange={event => setCopyGroups(groups => event.target.checked ? [...groups, group] : groups.filter(item => item !== group))} />
                {label}
              </label>)}
            </details>
            <Button
              type="button"
              variant="secondary"
              disabled={suspended || ids.length < 2 || !Number.isFinite(factor) || factor <= 0}
              data-testid="batch-group-scale-110"
              title="按选区整体中心等比缩放，父子同选时不会重复变换"
              onClick={() => {
                if (!isLive()) return;
                clearPreview();
                const res = applyGroupSpatialTransform(snapshot.project, {
                  shotId,
                  layerIds: ids,
                  activeLayerId: primaryId,
                  scaleFactor: factor,
                  pivotMode: 'selection-center',
                  timeMs,
                });
                if (res.project !== snapshot.project) {
                  editorProjectStore.updateProject(res.project, `整体缩放选区（×${factor}）`);
                  repeatCommandStore.record({
                    kind: 'group-transform',
                    label: `整体缩放选区（×${factor}）`,
                    params: { scaleFactor: factor, pivotMode: 'selection-center' },
                  });
                  setGroupFeedback(`已整体缩放 ${res.transformedLayerIds.length} 项`);
                }
              }}
            >
              整体 ×{groupFactor}
            </Button>
            <Button
              type="button"
              variant="secondary"
              disabled={suspended || !primaryId || copyGroups.length === 0}
              data-testid="batch-selective-copy"
              title="复制活动参照层中选定的属性组"
              onClick={() => {
                const sourceLayer = selected.find((l) => l.id === primaryId) ?? selected[0];
                if (!sourceLayer) return;
                const snap = captureSelectiveLayerSnapshot(
                  snapshot.project,
                  { shotId, layerId: sourceLayer.id },
                  timeMs,
                );
                selectiveClipboardStore.capture(snap, copyGroups, instance);
                setGroupFeedback(`已复制「${sourceLayer.name}」的 ${copyGroups.length} 组属性`);
              }}
            >
              <DecorativeIcon icon={ClipboardCopy} size={14} />复制属性
            </Button>
            <Button
              type="button"
              variant="secondary"
              disabled={
                suspended ||
                !clipboardSnapshot ||
                selectiveClipboardStore.getProjectInstanceId() !== instance
              }
              data-testid="batch-selective-paste"
              title="将已复制属性选择性粘贴到当前作用范围"
              onClick={() => {
                if (!isLive() || !clipboardSnapshot) return;
                clearPreview();
                const groups = selectiveClipboardStore.getGroups();
                const targets =
                  scopeMode === 'project-same-source' && crossShotPlan
                    ? crossShotPlan.eligibleTargets
                    : ids.map((layerId) => ({ shotId, layerId }));
                const pasteOptions = { groups, targetTimeMs: timeMs, timeAnchor: 'align-to-target-time' as const };
                const res = applySelectivePaste(
                  snapshot.project,
                  clipboardSnapshot,
                  targets,
                  pasteOptions,
                );
                if (res.project !== snapshot.project) {
                  editorProjectStore.updateProject(res.project, '选择性粘贴图层属性');
                  repeatCommandStore.record({
                    kind: 'selective-paste',
                    label: '选择性粘贴图层属性',
                    snapshot: clipboardSnapshot,
                    options: pasteOptions,
                  });
                  setGroupFeedback(`已粘贴到 ${res.applied.length} 项`);
                }
              }}
            >
              <DecorativeIcon icon={ClipboardPaste} size={14} />粘贴属性
            </Button>
          </div>
          {groupFeedback ? (
            <p className="batch-property-note" data-testid="batch-property-group-feedback">
              {groupFeedback}
            </p>
          ) : null}
        </InspectorNumericFields.Provider>
      )}
      {error ? <p className="batch-property-error" role="alert">{error}</p> : null}
    </section>
  );
}
