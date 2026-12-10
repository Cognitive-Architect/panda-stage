import { useCallback, useContext, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Plus } from 'lucide-react';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { selectionStore, type CharacterInstanceEditScope, type CharacterInstanceItemSelection } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { Button, DecorativeIcon } from '../../ui';
import { InspectorNumericFields, NumericField } from '../../ui/NumericField';
import {
  applyCharacterInstanceBatchEdit, projectCharacterInstanceBatchFields,
  type CharacterInstanceBatchAddress, type CharacterInstanceBatchProperty,
} from '../characters/characterInstanceBatchEdit';
import { timelineUiStore } from '../timeline/timelineUiStore';
import { SetCanvasPropertyPreviewContext, type CanvasPropertyPreview } from './CanvasPropertyPreview';
import './batch-property-controls.css';

const LABELS = {
  'transform.offsetX': { label: '位置 X', unit: 'px', displayScale: 1 },
  'transform.offsetY': { label: '位置 Y', unit: 'px', displayScale: 1 },
  'transform.scaleX': { label: '缩放 X', unit: '%', displayScale: 100 },
  'transform.scaleY': { label: '缩放 Y', unit: '%', displayScale: 100 },
  'transform.rotationDeg': { label: '旋转', unit: '°', displayScale: 1 },
  opacity: { label: '不透明度', unit: '%', displayScale: 100 },
  visible: { label: '显隐', unit: '', displayScale: 1 },
} satisfies Record<CharacterInstanceBatchProperty, { label: string; unit: string; displayScale: number }>;

export function CharacterInstanceBatchProperties({
  snapshot, instanceEdit, selection, timeMs, autoKey, suspended, advancedOnly = false,
}: {
  snapshot: EditorProjectSnapshot;
  instanceEdit: CharacterInstanceEditScope;
  selection: CharacterInstanceItemSelection;
  timeMs: number;
  autoKey: boolean;
  suspended: boolean;
  advancedOnly?: boolean;
}) {
  const { projectInstanceId, shotId, layerId } = instanceEdit;
  const addr = useMemo<CharacterInstanceBatchAddress>(() => ({ shotId, layerId, selection, timeMs, autoKey }),
    [shotId, layerId, selection, timeMs, autoKey]);
  const setPreview = useContext(SetCanvasPropertyPreviewContext);
  const ownPreview = useRef<CanvasPropertyPreview | null>(null);
  const [error, setError] = useState('');
  const root = useRef<HTMLElement>(null);
  const localId = useId();
  const fields = useMemo(() => {
    try {
      return { rows: projectCharacterInstanceBatchFields(snapshot.project, addr), error: '' };
    } catch (cause) {
      return { rows: [], error: cause instanceof Error ? cause.message : '无法读取当前共同属性。' };
    }
  }, [snapshot.project, addr]);
  const visibleRows = advancedOnly
    ? fields.rows.filter(row => ['transform.scaleX', 'transform.scaleY', 'opacity', 'visible'].includes(row.property))
    : fields.rows;
  const clearPreview = useCallback(() => {
    const owned = ownPreview.current;
    ownPreview.current = null;
    if (owned) setPreview?.(current => current === owned ? null : current);
  }, [setPreview]);
  useLayoutEffect(() => {
    setError('');
    return clearPreview;
  }, [snapshot, instanceEdit, selection, timeMs, autoKey, suspended, clearPreview]);

  const isCurrent = () => {
    const ui = timelineUiStore.getSnapshot();
    return !suspended && root.current?.isConnected &&
      !root.current.closest('[inert], [hidden], details:not([open])') &&
      editorProjectStore.getProjectInstanceId() === projectInstanceId &&
      editorProjectStore.getSnapshot() === snapshot && shotStore.getCurrentShotId() === shotId &&
      selectionStore.getCharacterInstanceEditScope() === instanceEdit &&
      selectionStore.getCharacterInstanceSelection() === selection &&
      ui.currentTimeMs === timeMs && ui.characterMotionAutoKey === autoKey;
  };

  const edit = (property: CharacterInstanceBatchProperty, mode: 'absolute' | 'relative', value: number, preview: boolean) => {
    if (!isCurrent()) { clearPreview(); return; }
    try {
      const project = applyCharacterInstanceBatchEdit(snapshot.project, addr, property, mode, value);
      if (preview && project !== snapshot.project) {
        const draft: CanvasPropertyPreview = {
          project, instance: projectInstanceId, revision: snapshot.revision, shotId, layerId, timeMs,
          characterPartScope: { instanceEdit, partId: selection.primaryId, autoKey, selection },
        };
        ownPreview.current = draft;
        setPreview?.(draft);
      } else {
        clearPreview();
        if (!preview && project !== snapshot.project) editorProjectStore.updateProject(project, `编辑${advancedOnly ? '部件' : '共同'}${LABELS[property].label}`);
      }
      setError('');
    } catch (cause) {
      clearPreview();
      setError(cause instanceof Error ? cause.message : '无法修改当前角色实例的共同属性。');
    }
  };

  const fieldContent = (
    <section ref={root} className="batch-property-controls" aria-label={advancedOnly ? '部件外观与独立缩放' : '角色共同属性'}
      data-testid={advancedOnly ? 'character-instance-appearance' : 'character-instance-batch-properties'}>
      {!advancedOnly && <div className="batch-property-heading">
        <strong>共同属性</strong>
        <span>已选 {selection.ids.length} {selection.kind === 'part' ? '个部件' : '根骨骼'}</span>
        <Button type="button" variant={autoKey ? 'primary' : 'secondary'} aria-pressed={autoKey} disabled={suspended}
          onClick={() => {
            if (!isCurrent()) return;
            clearPreview();
            timelineUiStore.setCharacterMotionAutoKey(!autoKey);
          }}>
          <DecorativeIcon icon={Plus} size={14} />自动关键帧
        </Button>
      </div>}
      {!visibleRows.length && !fields.error ? <p className="batch-property-note">
        {selection.kind === 'bone' && !autoKey ? '开启自动关键帧，编辑选中骨骼的姿态。' : '当前选择没有可共同编辑的属性。'}
      </p> : null}
      <InspectorNumericFields.Provider value={true}>
        {visibleRows.map(row => {
          const { label, unit, displayScale } = LABELS[row.property];
          const id = `${localId}-${row.property}`;
          const value = row.value === null ? null : row.value * displayScale;
          const scope = JSON.stringify([projectInstanceId, snapshot.revision, layerId, selection.kind, selection.ids,
            selection.primaryId, selection.anchorId, timeMs, autoKey, suspended]);
          return (
            <div key={row.property} className="batch-property-row">
              <label htmlFor={id}>{label}</label>
              {row.property === 'visible'
                ? <select id={id} aria-label="部件显隐" value={row.value === null ? '' : String(row.value)} disabled={suspended}
                    onChange={event => {
                      if (event.currentTarget.value !== '') edit('visible', 'absolute', Number(event.currentTarget.value), false);
                    }}>
                    <option value="" disabled>—</option><option value="1">显示</option><option value="0">隐藏</option>
                  </select>
                : <NumericField
                    id={id} testId={`character-instance-property-${row.property}`} label={`${label}${value === null ? '（混合值）' : ''}`}
                    scrubLabel={unit} scope={scope} step={1} disabled={suspended}
                    value={value === null ? '' : String(value)} idleDisplayValue={value === null ? undefined : String(Number(value.toFixed(2)))}
                    placeholder={value === null ? '—' : undefined} min={row.min * displayScale} max={row.max * displayScale}
                    relative={{
                      min: row.minDelta * displayScale, max: row.maxDelta * displayScale,
                      onPreview: delta => edit(row.property, 'relative', delta / displayScale, true),
                      onCommit: delta => edit(row.property, 'relative', delta / displayScale, false),
                    }}
                    onCommit={next => edit(row.property, 'absolute', next / displayScale, false)}
                    onCancel={() => { clearPreview(); setError(''); }} />}
              {row.participants !== selection.ids.length && <span className="batch-property-note">{row.participants}/{selection.ids.length} 项可改</span>}
            </div>
          );
        })}
      </InspectorNumericFields.Provider>
      {error || fields.error ? <p className="batch-property-error" role="alert">{error || fields.error}</p> : null}
    </section>
  );
  return advancedOnly ? <details className="right-inspector-section"><summary>外观与独立缩放</summary>{fieldContent}</details> : fieldContent;
}
