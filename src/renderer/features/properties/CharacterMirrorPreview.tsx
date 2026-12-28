import { useContext, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { AdaptivePartsCharacter, Layer, Shot } from '../../../domain';
import { previewCharacterMirror, retainCharacterMirrorCandidate } from '../../../domain/services/CharacterMirrorPreview';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { Button } from '../../ui';
import { useTimelineUi, timelineUiStore } from '../timeline/timelineUiStore';
import { CanvasPropertyPreviewContext, SetCanvasPropertyPreviewContext, type CanvasPropertyPreview } from './CanvasPropertyPreview';

export function CharacterMirrorPreview({ snapshot, shot, layer, character, disabled }: {
  snapshot: EditorProjectSnapshot; shot: Shot; layer: Layer; character: AdaptivePartsCharacter; disabled: boolean;
}) {
  const { currentTimeMs, characterMotionAutoKey } = useTimelineUi();
  const selected = useSyncExternalStore(selectionStore.subscribe, selectionStore.getSelectedLayerId);
  const scope = useSyncExternalStore(selectionStore.subscribe, selectionStore.getCharacterInstanceEditScope);
  const selection = useSyncExternalStore(selectionStore.subscribe, selectionStore.getCharacterInstanceSelection);
  const instance = editorProjectStore.getProjectInstanceId();
  const current = useContext(CanvasPropertyPreviewContext);
  const setPreview = useContext(SetCanvasPropertyPreviewContext);
  const owned = useRef<CanvasPropertyPreview | null>(null);
  const [ids, setIds] = useState<string[]>([]);
  const [second, setSecond] = useState(currentTimeMs < shot.durationMs - 1 ? Math.min(shot.durationMs - 1, currentTimeMs + 1000) : 0);
  const [report, setReport] = useState<ReturnType<typeof previewCharacterMirror>>();
  const [error, setError] = useState('');
  function clearPreview() {
    const prior = owned.current;
    owned.current = null;
    if (prior) setPreview?.(current => current === prior ? null : current);
  }
  useLayoutEffect(() => {
    setReport(undefined);
    setError('');
    return clearPreview;
  // Snapshot/selection/playhead changes expire the disposable candidate.
  }, [snapshot, shot.id, layer.id, selected, currentTimeMs, instance, scope, selection, characterMotionAutoKey, disabled, ids, second, setPreview]);
  const blocked = disabled || layer.locked || selected !== layer.id || !setPreview || Boolean(current && current !== owned.current);
  function canRun() {
    return !blocked && editorProjectStore.getSnapshot() === snapshot && editorProjectStore.getProjectInstanceId() === instance &&
      shotStore.getCurrentShotId() === shot.id && selectionStore.getSelectedLayerId() === layer.id &&
      timelineUiStore.getSnapshot().currentTimeMs === currentTimeMs;
  }
  function retain() {
    if (!report || !canRun() || current !== owned.current || current?.project !== report.protectedPreview) return;
    try {
      const next = retainCharacterMirrorCandidate(snapshot.project, { shotId: shot.id, layerId: layer.id,
        times: [currentTimeMs, second], protectedPartIds: ids });
      editorProjectStore.updateProject(next, '保存独立镜像候选');
      clearPreview(); setReport(undefined); setError('');
    } catch (error) {
      setError(error instanceof Error ? error.message : '候选未保存。');
    }
  }
  function run() {
    if (!canRun()) return;
    try {
      const plan = previewCharacterMirror(snapshot.project, { shotId: shot.id, layerId: layer.id,
        times: [currentTimeMs, second], protectedPartIds: ids });
      setReport(plan);
      setError('');
      show(plan.protectedPreview);
    } catch (error) {
      clearPreview(); setReport(undefined); setError(error instanceof Error ? error.message : '无法预览。');
    }
  }
  function show(project: EditorProjectSnapshot['project']) {
    if (blocked || !setPreview || editorProjectStore.getSnapshot() !== snapshot ||
      selectionStore.getSelectedLayerId() !== layer.id || timelineUiStore.getSnapshot().currentTimeMs !== currentTimeMs) return;
    const previous = owned.current;
    const draft: CanvasPropertyPreview = { project, instance, revision: snapshot.revision, shotId: shot.id,
      layerId: layer.id, timeMs: currentTimeMs, ...(scope && scope.layerId === layer.id && scope.shotId === shot.id
        ? { characterPartScope: { instanceEdit: scope, selection, autoKey: characterMotionAutoKey } } : {}) };
    owned.current = draft;
    setPreview(value => !value || value === previous ? draft : value);
  }
  const pos = (p?: { parity: number; center: { x: number; y: number } }) => p
    ? `手性 ${p.parity > 0 ? '+' : p.parity < 0 ? '−' : '?'} · 中点 (${p.center.x.toFixed(1)}, ${p.center.y.toFixed(1)})` : '未知';
  return <details className="animation-key-selection" onToggle={event => {
    if (!event.currentTarget.open) { clearPreview(); setReport(undefined); }
  }}>
    <summary>换朝向前：保护左右特征试看</summary>
    <p>整体翻转、身体姿势镜像、动作镜像分别处理。试看整体翻转与所选图案局部反射；确认另存前不写入工程。</p>
    <p>请手选文字、眼罩、伤疤、惯用手、武器或饰品。图案手性不等于人物自身左右、握点或接触正确。</p>
    <fieldset disabled={blocked}><legend>需要保护的原有部件</legend>
      {character.parts.map(part => <label key={part.partId}><input type="checkbox" checked={ids.includes(part.partId)}
        onChange={event => { const checked = event.currentTarget.checked; setIds(old => checked ? [...old, part.partId] : old.filter(id => id !== part.partId)); }} />
        {part.displayName ?? part.partId}{character.semanticSlotRoles?.[part.partId] ? ` · ${character.semanticSlotRoles[part.partId]}` : ''}</label>)}
    </fieldset>
    <label>第二观察时刻（ms）<input type="number" min={0} max={shot.durationMs - 1} step={1} value={second} disabled={blocked}
      onChange={event => { if (Number.isFinite(event.currentTarget.valueAsNumber)) setSecond(event.currentTarget.valueAsNumber); }} /></label>
    <Button variant="secondary" disabled={blocked} onClick={run}>试看整体与图案反射</Button>
    {report && <>
      <div className="animation-curve-fields">
        <Button variant="secondary" disabled={blocked} onClick={() => show(snapshot.project)}>试看原样</Button>
        <Button variant="secondary" disabled={blocked} onClick={() => show(report.mirrored)}>试看整体翻转</Button>
        <Button variant="secondary" disabled={blocked} onClick={() => show(report.protectedPreview)}>试看图案反射候选</Button>
        <Button variant="secondary" disabled={blocked || current?.project !== report.protectedPreview}
          onClick={retain}>保存为独立镜像候选</Button>
        <Button variant="secondary" onClick={() => { clearPreview(); setReport(undefined); }}>结束试看</Button>
      </div>
      <p role="status">只有画布当前帧是试看，第二时刻为原生基础几何检查（不含光效和镜后处理）。候选另存后在镜头方案中打开，再用原有部件、骨骼和握点工具手调；原版仍为当前方案。实际脚底、身高、重心、握剑、节奏和剧情身份须核对转身前后画面。</p>
      {report.decisions.map(row => <p key={row.partId}>{character.parts.find(p => p.partId === row.partId)?.displayName ?? row.partId}：
        {row.status === 'trial' ? '两时刻图案手性与镜像中点成立；实际朝向、握点和过渡仍须手调核对。' : row.reason}</p>)}
      {report.samples.map(sample => <details key={sample.timeMs + ':' + report.samples.indexOf(sample)}>
        <summary>{sample.timeMs}ms 部件位置与手性</summary>
        {sample.parts.map(row => <div key={row.partId}>{row.name}：原样 {pos(row.evidence)}；整体 {pos(row.flipped)}；候选 {pos(row.trial)}</div>)}
      </details>)}
      <p>缺转身过渡：用既有身体姿势/动作补间、局部部件或骨骼调整，或选择切镜。不要把未试看的差异当成已自动保护。</p>
    </>}
    {error && <p role="alert">{error}</p>}
  </details>;
}
