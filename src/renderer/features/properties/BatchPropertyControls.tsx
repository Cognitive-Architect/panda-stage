import { useCallback, useContext, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { repeatCommandStore } from '../../stores/repeatCommandStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { Eye, EyeOff, Plus } from 'lucide-react';
import { applyScopedBatchPropertyEdit } from '../../../domain';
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
  const [selectionIdentity, setSelectionIdentity] = useState({ ids, generation: 0 });
  if (selectionIdentity.ids !== ids) {
    setSelectionIdentity({ ids, generation: selectionIdentity.generation + 1 });
  }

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

  const edit = (property: BatchProperty, mode: 'absolute' | 'relative' | 'factor', value: number, preview: boolean) => {
    if (!isLive()) {
      clearPreview();
      return;
    }
    try {
      const project = applyBatchPropertyEdit(snapshot.project, shotId, ids, primaryId, timeMs, autoKey, property, mode, value);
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
        editorProjectStore.updateProject(project, fields[property].history);
        if (property === 'x' || property === 'y') {
          if (mode !== 'factor') {
            repeatCommandStore.record({
              kind: 'batch-property',
              label: fields[property].history,
              patch: { [property]: { mode, value } },
            });
          }
        } else if (property === 'scale') {
          repeatCommandStore.record({
            kind: 'batch-property',
            label: fields[property].history,
            patch: { scale: { mode, value: mode === 'factor' ? value : value / 100 } },
          });
        } else if (property === 'rotation' && mode !== 'factor') {
          repeatCommandStore.record({
            kind: 'batch-property',
            label: fields[property].history,
            patch: { rotationDeg: { mode, value } },
          });
        } else if (property === 'opacity') {
          repeatCommandStore.record({
            kind: 'batch-property',
            label: fields[property].history,
            patch: { opacity: { mode, value: mode === 'factor' ? value : value / 100 } },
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
                  const result = applyScopedBatchPropertyEdit(
                    snapshot.project,
                    visibilityEligible.map((layer) => ({ shotId, layerId: layer.id })),
                    { visible: nextVisible },
                  );
                  if (result.project !== snapshot.project) {
                    editorProjectStore.updateProject(
                      result.project,
                      nextVisible ? '批量显示图层' : '批量隐藏图层',
                    );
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
        </InspectorNumericFields.Provider>
      )}
      {error ? <p className="batch-property-error" role="alert">{error}</p> : null}
    </section>
  );
}
