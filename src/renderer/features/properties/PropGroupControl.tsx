import { useState } from 'react';
import { isReservedLayerExpressionAsset } from '../../../domain/services/LayerService';
import type { Layer, Shot } from '../../../domain';
import { resolveLayerParentBindingAtTime } from '../../../domain/layer-parent-space';
import { PropGroupService, propGroupMembers } from '../../../domain/services/PropGroupService';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { timelineUiStore } from '../timeline/timelineUiStore';
import { Button } from '../../ui';

const service = new PropGroupService();
export function PropGroupControl({ snapshot, shot, layer, timeMs, suspended }: {
  snapshot: EditorProjectSnapshot; shot: Shot; layer: Layer | null; timeMs: number; suspended: boolean;
}) {
  const [assetId, setAsset] = useState('');
  const [count, setCount] = useState(99);
  const [columns, setColumns] = useState(11);
  const [spacing, setSpacing] = useState(55);
  const [scale, setScale] = useState(0.1);
  const [message, setMessage] = useState('');
  const [reverse, setReverse] = useState(false);
  const groupId = layer?.source.kind === 'control' ? layer.id : layer?.parentLayerId;
  const members = groupId ? propGroupMembers(shot, groupId) : [];
  const group = members.length ? shot.layers.find(row => row.id === groupId) : undefined;
  const nameCounts = new Map<string, number>();
  for (const member of members) nameCounts.set(member.name, (nameCounts.get(member.name) ?? 0) + 1);
  const instance = editorProjectStore.getProjectInstanceId();
  const assets = snapshot.project.assets.filter(row => row.kind === 'image');
  const live = () => !suspended && shotStore.getCurrentShotId() === shot.id &&
    editorProjectStore.getProjectInstanceId() === instance && editorProjectStore.getEditingSnapshot() === snapshot &&
    selectionStore.getSelectedLayerId() === (layer?.id ?? null) && timelineUiStore.getSnapshot().currentTimeMs === timeMs;
  const run = (operation: () => void) => { if (!live()) { setMessage('镜头、选择或时间已改变，请重试。'); return; }
    try { operation(); } catch (error) { setMessage(error instanceof Error ? error.message : '道具组操作失败。'); } };
  if (shot.sharedSceneLink || (!group && layer && layer.id !== shot.backgroundLayerId)) return null;
  const grouped = layer && group && layer.id !== group.id &&
    resolveLayerParentBindingAtTime(layer, timeMs).parentLayerId === group.id;
  return <details className="prop-group-control">
    <summary>小道具组 · 独立轨迹</summary>
    {group ? <>
      <p>{group.name} · {members.length} 件 · 当前独立 {members.filter(row =>
        resolveLayerParentBindingAtTime(row, timeMs).parentLayerId !== group.id).length} 件</p>
      <label>定位组员<select value={layer?.id ?? group.id} onChange={event => selectionStore.setSelectedLayerIds([event.target.value])}>
        <option value={group.id}>选择组控制层</option>
        {members.map((row, index) => <option key={row.id} value={row.id}>{row.name}{(nameCounts.get(row.name) ?? 0) > 1 ? ' · 层序 ' + (index + 1) : ''} · {
          resolveLayerParentBindingAtTime(row, timeMs).parentLayerId === group.id ? '组内' : '独立'}</option>)}
      </select></label>
      {layer?.id !== group.id && layer ? <>
        <Button disabled={suspended || layer.locked || group.locked} onClick={() => run(() => {
          const next = service.switchMember(snapshot.project, shot.id, group.id, layer.id, timeMs, grouped ? 'independent' : 'return');
          editorProjectStore.updateProject(next, grouped ? '单独编辑道具' : '道具归组');
          setMessage(grouped ? '从当前帧独立，可用原生位移、旋转、父级交接和深度轨编辑。' : '从当前帧归组，先前轨迹保留。');
        })}>{grouped ? '从当前帧独立' : '从当前帧归组'}</Button>
      </> : <>
        <p>普通组员可重排；已归组者仅从当前帧调整，保留先前独立历史；控制层可使用原生运动轨调整全组位置、节奏。</p>
        <label>列数<input type="number" value={columns} min={1} max={99} onChange={e => setColumns(e.currentTarget.valueAsNumber)} /></label>
        <label>间距<input type="number" value={spacing} min={1} onChange={e => setSpacing(e.currentTarget.valueAsNumber)} /></label>
        <label><input type="checkbox" checked={reverse} onChange={e => setReverse(e.currentTarget.checked)} />反向重排</label>
        <Button disabled={suspended || group.locked} onClick={() => run(() => {
          const result = service.layout(snapshot.project, shot.id, group.id, { columns, spacing, reverse }, timeMs);
          editorProjectStore.updateProject(result.project, '重排普通小道具');
          setMessage(`普通组员 ${result.movedIds.length} 件，保护独立历史 ${result.protectedIds.length} 件。`);
        })}>重排普通组员</Button>
      </>}
    </> : <>
      <label>图片素材<select value={assetId} onChange={event => setAsset(event.target.value)}>
        <option value="">请选择</option>{assets.map(asset => <option key={asset.id} value={asset.id}>{asset.name}{isReservedLayerExpressionAsset(snapshot.project, asset.id) ? ' · 角色表情原图' : ''}</option>)}
      </select></label>
      <label>数量<input type="number" value={count} min={1} max={99} onChange={e => setCount(e.currentTarget.valueAsNumber)} /></label>
      <label>列数<input type="number" value={columns} min={1} max={99} onChange={e => setColumns(e.currentTarget.valueAsNumber)} /></label>
      <label>间距<input type="number" value={spacing} min={1} onChange={e => setSpacing(e.currentTarget.valueAsNumber)} /></label>
      <label>缩放<input type="number" value={scale} min={0.01} step={0.01} onChange={e => setScale(e.currentTarget.valueAsNumber)} /></label>
      <Button disabled={suspended || !assetId} onClick={() => run(() => {
        editorProjectStore.assertAssetNotDeleting(assetId);
        const result = service.create(snapshot.project, shot.id, { assetId, count, columns, spacing, scale,
          x: snapshot.project.width / 2, y: snapshot.project.height / 2 });
        editorProjectStore.updateProject(result.project, '铺设独立小道具组');
        selectionStore.setSelectedLayerIds([result.groupId]);
      })}>铺设道具组</Button>
    </>}
    {message && <p role="status">{message}</p>}
  </details>;
}
