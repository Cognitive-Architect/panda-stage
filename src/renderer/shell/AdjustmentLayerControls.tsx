import { useState, useSyncExternalStore } from 'react';
import type { Layer, Shot } from '../../domain';
import type { LayerAdjustment } from '../../domain/models/layerAdjustment';
import { setAdjustmentLayer } from '../../domain/services/AdjustmentLayerService';
import { orderedEffectDefaults } from '../../domain/models/layerEffectStack';
import { editorProjectStore } from '../stores/EditorProjectStore';
import { selectionStore } from '../stores/selectionStore';
import { shotStore } from '../stores/shotStore';
import { Button } from '../ui';

function AdjustmentForm({ shot, selected, disabled }: { shot: Shot; selected?: Layer; disabled: boolean }) {
  const saved = selected?.adjustment;
  const [name, setName] = useState(selected?.name ?? '调整层');
  const [kind, setKind] = useState<LayerAdjustment['scope']['kind']>(saved?.scope.kind ?? 'objects');
  const [ids, setIds] = useState<string[]>(() => saved?.scope.layerIds ??
    [...selectionStore.getSelectedLayerIds()].filter(id => shot.layers.some(row => row.id === id && row.source.kind !== 'control')));
  const [maskId, setMaskId] = useState(saved?.scope.kind === 'mask' ? saved.scope.maskLayerId : '');
  const [enabled, setEnabled] = useState(saved?.enabled ?? true);
  const [order, setOrder] = useState(selected?.zIndex ?? Math.max(-1, ...shot.layers.map(row => row.zIndex)) + 1);
  const [error, setError] = useState('');
  const choices = shot.layers.filter(row => row.source.kind !== 'control' && row.zIndex < order);
  const masks = shot.layers.filter(row => row.source.kind !== 'control');
  return <form onSubmit={event => {
    event.preventDefault();
    if (disabled) return;
    const safe = ids.filter(id => choices.some(row => row.id === id));
    if (safe.length !== ids.length) { setError('保存前请移除已经不在下方或同一作用域的目标。'); return; }
    if (kind === 'objects' && !safe.length) { setError('请选择下方要调色的对象。'); return; }
    try {
      const applied = editorProjectStore.editProjectWithResult(project => {
        const result = setAdjustmentLayer(project, shot.id, { layerId: selected?.id, title: name.trim() || '调整层', zIndex: order,
          adjustment: { enabled, scope: kind === 'objects' ? { kind, layerIds: safe } : kind === 'mask'
            ? { kind, maskLayerId: maskId, ...(safe.length ? { layerIds: safe } : {}) }
            : { kind, ...(safe.length ? { layerIds: safe } : {}) } },
          ...(selected ? {} : { effectStack: [{ id: crypto.randomUUID(), settings: orderedEffectDefaults.grade, enabled: true }] }),
        });
        return { project: result.project, value: result.layer.id };
      }, selected ? '保存调整层作用域' : '创建调整层');
      selectionStore.setSelectedLayerIds([applied.value], applied.value);
      setError('');
    } catch (cause) { setError(cause instanceof Error ? cause.message : '无法保存调整层。'); }
  }}>
    <div className="animation-curve-fields">
      <label>名称<input value={name} onChange={event => setName(event.target.value)} /></label>
      <label>层级<input type="number" min={0} step={1} value={order} onChange={event => setOrder(Number(event.target.value))} /></label>
      <label>作用目标<select value={kind} onChange={event => setKind(event.target.value as typeof kind)}>
        <option value="objects">指定下方对象</option><option value="below">当前层级以下</option><option value="mask">遮罩范围内</option>
      </select></label>
      <label>进一步限制目标<select multiple value={ids} onChange={event => setIds(Array.from(event.target.selectedOptions, option => option.value))}>
        {choices.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
        {ids.filter(id => !choices.some(row => row.id === id)).map(id => <option key={id} value={id}>目标已失效 · {id}</option>)}
      </select></label>
      {kind === 'mask' && <label>遮罩<select value={maskId} onChange={event => setMaskId(event.target.value)} required>
        <option value="">请选择同一层级的遮罩</option>{masks.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
      </select></label>}
      <label><input type="checkbox" checked={enabled} onChange={event => setEnabled(event.target.checked)} />启用调整</label>
    </div>
    <Button type="submit" variant="secondary" disabled={disabled || !!selected?.locked}>{selected ? '保存范围' : '创建调整层'}</Button>
    <p>调整层不绘制自身；效果可在检查器排列。字幕和上方图层不参与调整。</p>
    {error && <p role="alert">{error}</p>}
  </form>;
}

export function AdjustmentLayerControls({ disabled = false }: { disabled?: boolean }) {
  const snapshot = useSyncExternalStore(editorProjectStore.subscribePresentation, editorProjectStore.getEditingSnapshot);
  const shotId = useSyncExternalStore(shotStore.subscribe, shotStore.getCurrentShotId);
  const layerId = useSyncExternalStore(selectionStore.subscribe, selectionStore.getSelectedLayerId, selectionStore.getSelectedLayerId);
  const shot = snapshot?.project.shots.find(row => row.id === shotId);
  if (!shot) return null;
  const selected = shot.layers.find(row => row.id === layerId && row.adjustment);
  return <details className="animation-key-selection">
    <summary>{selected ? `调整层 · ${selected.name}` : '调整层'}</summary>
    <AdjustmentForm key={`${shot.id}:${selected?.id ?? 'new'}`} shot={shot} selected={selected} disabled={disabled} />
  </details>;
}
