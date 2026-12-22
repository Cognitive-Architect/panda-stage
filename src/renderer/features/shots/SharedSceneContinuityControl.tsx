import { useState } from 'react';
import { inspectSharedSceneViews, previewSharedDoorContinuation } from '../../../domain/services/SharedSceneContinuityService';
import type { Shot } from '../../../domain';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';
import { selectionStore } from '../../stores/selectionStore';
import { timelineUiStore } from '../timeline/timelineUiStore';
import { Button } from '../../ui';

export function SharedSceneContinuityControl({ snapshot, shot, memberId, disabled }: {
  snapshot: EditorProjectSnapshot; shot: Shot; memberId: string; disabled: boolean;
}) {
  const [otherShotId, setOtherShotId] = useState('');
  const [sourceFrame, setSourceFrame] = useState(0);
  const [targetFrame, setTargetFrame] = useState(0);
  const [hingeId, setHingeId] = useState('');
  const [status, setStatus] = useState('');
  const [comparison, setComparison] = useState<{ snapshot: EditorProjectSnapshot; rows: ReturnType<typeof inspectSharedSceneViews> } | null>(null);
  const [carry, setCarry] = useState<{ snapshot: EditorProjectSnapshot; result: ReturnType<typeof previewSharedDoorContinuation> } | null>(null);
  const otherShots = snapshot.project.shots.filter(row => row.id !== shot.id && row.sharedSceneLink?.sharedSceneId === shot.sharedSceneLink?.sharedSceneId &&
    row.sharedSceneLink?.memberLayerIds[memberId]);
  const targetShotId = otherShots.find(row => row.id === otherShotId)?.id ?? otherShots[0]?.id;
  const layer = shot.layers.find(row => row.id === shot.sharedSceneLink?.memberLayerIds[memberId]);
  const hinges = layer?.contactMarks?.filter(mark => mark.kind === 'hinge') ?? [];
  const selectedHinge = hinges.find(mark => mark.id === hingeId)?.id ?? hinges[0]?.id;
  const clear = () => { setComparison(null); setCarry(null); setStatus(''); };
  const guard = (approved: EditorProjectSnapshot) => editorProjectStore.assertSnapshotCurrent({
    snapshot: approved, onStale: () => new Error('工程已改变，请重新预览。'),
  });
  const run = (action: () => void) => {
    setStatus('');
    try { action(); } catch (error) { setStatus(error instanceof Error ? error.message : '空间核对失败。'); }
  };
  if (!targetShotId) return null;
  const input = { sourceShotId: shot.id, sourceFrame, targetShotId, targetFrame, memberId };
  const coords = (point: { x: number; y: number } | null) => point ? `(${point.x.toFixed(1)}, ${point.y.toFixed(1)})` : '不可见';
  return <details className="shared-scene-continuity" data-testid="shared-scene-continuity">
    <summary>正反打空间核对 / 门状态延续</summary>
    <label>对照镜头<select value={targetShotId} disabled={disabled} onChange={event => { setOtherShotId(event.target.value); clear(); }}>
      {otherShots.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
    </select></label>
    <label>当前镜画格（从 0 起）<input type="number" min={0} step={1} value={sourceFrame} disabled={disabled} onChange={event => { setSourceFrame(event.target.valueAsNumber); clear(); }} /></label>
    <label>对照镜画格（从 0 起）<input type="number" min={0} step={1} value={targetFrame} disabled={disabled} onChange={event => { setTargetFrame(event.target.valueAsNumber); clear(); }} /></label>
    <Button type="button" variant="secondary" disabled={disabled} onClick={() => run(() => { clear(); guard(snapshot);
      setComparison({ snapshot, rows: inspectSharedSceneViews(snapshot.project, input) }); })}>比较当前成员</Button>
    {comparison?.snapshot === snapshot ? comparison.rows.map(row => <div key={row.shotId}>
      <strong>{row.shotName} · F{row.frame}</strong>
      <div>世界位置 {coords(row.world)} / 画面位置 {coords(row.display)}；旋转 {row.rotationDeg.toFixed(1)}°；{row.flipX ? '水平翻转' : '未翻转'}</div>
      {row.marks.map(mark => <div key={mark.id}>{mark.name}：世界 {coords(mark.world)} / 画面 {coords(mark.display)}{mark.displayEnd ? ` → ${coords(mark.displayEnd)}` : ''}</div>)}
      <div>与其他共享成员的画面支点距离：{row.distances.map(item => `${item.name} ${item.displayPx.toFixed(1)}px`).join('、') || '无可比较成员'}</div>
      <div>当前支点的几何点选顺序（前→后）：{row.stack.map(item => `${item.name} (层 ${item.zIndex})`).join('、') || '无命中'}</div>
      <Button type="button" variant="secondary" disabled={disabled} onClick={() => run(() => { guard(comparison.snapshot);
        shotStore.select(row.shotId); selectionStore.setSelectedLayerIds([row.layerId], row.layerId);
        timelineUiStore.seek(row.timeMs, snapshot.project.shots.find(s => s.id === row.shotId)!.durationMs);
      })}>回到画格与对应标记图层</Button>
    </div>) : null}
    <small>仅原生 2D 几何与图层顺序，不代表像素遮挡或自动生成反向透视。</small>
    {selectedHinge ? <>
      <label>门轴标记<select disabled={disabled} value={selectedHinge} onChange={event => { setHingeId(event.target.value); setCarry(null); }}>
        {hinges.map(mark => <option key={mark.id} value={mark.id}>{mark.name}</option>)}
      </select></label>
      <Button type="button" variant="secondary" disabled={disabled || targetFrame !== 0} onClick={() => run(() => {
        setCarry(null); guard(snapshot);
        setCarry({ snapshot, result: previewSharedDoorContinuation(snapshot.project, input, selectedHinge) });
      })}>预览延续到对照镜首帧</Button>
      {carry?.snapshot === snapshot ? <div>
        仅修改「{carry.result.after.shotName}」的局部门姿态：
        {coords(carry.result.before.world)} / {carry.result.before.rotationDeg.toFixed(1)}° → {coords(carry.result.after.world)} / {carry.result.after.rotationDeg.toFixed(1)}°，共享布景与其他镜头不变。
        <Button type="button" variant="secondary" disabled={disabled} onClick={() => run(() => {
          guard(carry.snapshot); editorProjectStore.updateProject(carry.result.project, '延续共享门局部姿态'); clear(); setStatus('已应用局部门状态。');
        })}>确认延续</Button>
      </div> : null}
    </> : null}
    {status && <output>{status}</output>}
  </details>;
}
