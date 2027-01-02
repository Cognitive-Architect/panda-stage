import { useContext, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { AdaptivePartsCharacter, Layer, Shot } from '../../../domain';
import { previewCharacterMirror, retainCharacterMirrorCandidate, type CharacterMirrorMode } from '../../../domain/services/CharacterMirrorPreview';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { Button } from '../../ui';
import { useTimelineCommittedUi, timelineUiStore } from '../timeline/timelineUiStore';
import { CanvasPropertyPreviewContext, SetCanvasPropertyPreviewContext, type CanvasPropertyPreview } from './CanvasPropertyPreview';

export function CharacterMirrorPreview({ snapshot, shot, layer, character, disabled }: {
  snapshot: EditorProjectSnapshot; shot: Shot; layer: Layer; character: AdaptivePartsCharacter; disabled: boolean;
}) {
  const { currentTimeMs, characterMotionAutoKey } = useTimelineCommittedUi();
  const selected = useSyncExternalStore(selectionStore.subscribe, selectionStore.getSelectedLayerId);
  const scope = useSyncExternalStore(selectionStore.subscribe, selectionStore.getCharacterInstanceEditScope);
  const selection = useSyncExternalStore(selectionStore.subscribe, selectionStore.getCharacterInstanceSelection);
  const instance = editorProjectStore.getProjectInstanceId();
  const current = useContext(CanvasPropertyPreviewContext);
  const setPreview = useContext(SetCanvasPropertyPreviewContext);
  const owned = useRef<CanvasPropertyPreview | null>(null);
  const [ids, setIds] = useState<string[]>([]);
  const [modeKind, setModeKind] = useState<CharacterMirrorMode['kind']>('whole');
  const [poseId, setPoseId] = useState('');
  const [motionId, setMotionId] = useState('');
  const poses = character.bodyPoses ?? [];
  const motions = snapshot.project.universalMotions ?? [];
  const mode: CharacterMirrorMode = modeKind === 'body'
    ? { kind: 'body', poseId: poses.some(row => row.id === poseId) ? poseId : poses[0]?.id ?? '' }
    : modeKind === 'action' ? { kind: 'action', motionId: motions.some(row => row.id === motionId) ? motionId : motions[0]?.id ?? '' }
      : { kind: 'whole' };
  const modeReady = mode.kind === 'whole' || (mode.kind === 'body' ? !!mode.poseId : !!mode.motionId);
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
  }, [snapshot, shot.id, layer.id, selected, currentTimeMs, instance, scope, selection, characterMotionAutoKey, disabled, ids, second, modeKind, poseId, motionId, setPreview]);
  const blocked = disabled || layer.locked || selected !== layer.id || !setPreview || Boolean(current && current !== owned.current);
  function canRun() {
    return !blocked && editorProjectStore.getSnapshot() === snapshot && editorProjectStore.getProjectInstanceId() === instance &&
      shotStore.getCurrentShotId() === shot.id && selectionStore.getSelectedLayerId() === layer.id &&
      timelineUiStore.getSnapshot().currentTimeMs === currentTimeMs;
  }
  function retain() {
    if (!report || report.retentionBlockers.length || !canRun() || current !== owned.current || current?.project !== report.protectedPreview) return;
    try {
      const next = retainCharacterMirrorCandidate(snapshot.project, { shotId: shot.id, layerId: layer.id,
        times: [currentTimeMs, second], protectedPartIds: ids, mode, includeMiddle: true });
      editorProjectStore.updateProject(next, '保存独立镜像候选');
      clearPreview(); setReport(undefined); setError('');
    } catch (error) {
      setError(error instanceof Error ? error.message : '候选未保存。');
    }
  }
  function run() {
    if (!canRun() || !modeReady) return;
    try {
      const plan = previewCharacterMirror(snapshot.project, { shotId: shot.id, layerId: layer.id,
        times: [currentTimeMs, second], protectedPartIds: ids, mode, includeMiddle: true });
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
  const placement = (row: NonNullable<typeof report>['samples'][number]['placement']['trial']) =>
    (row.extent ? '框高 ' + row.extent.height.toFixed(1) + ' · 框心 (' + row.extent.center.x.toFixed(1) + ', ' + row.extent.center.y.toFixed(1) + ')' : '整体几何未知') +
    (row.feet.length ? '；' + row.feet.map(foot => foot.name + ' 下缘 ' + (foot.bottom?.toFixed(1) ?? '未知')).join('；') : '；未定位脚部');
  const pos = (p?: { parity: number; center: { x: number; y: number } }) => p
    ? `手性 ${p.parity > 0 ? '+' : p.parity < 0 ? '−' : '?'} · 中点 (${p.center.x.toFixed(1)}, ${p.center.y.toFixed(1)})` : '未知';
  return <details className="animation-key-selection" onToggle={event => {
    if (!event.currentTarget.open) { clearPreview(); setReport(undefined); }
  }}>
    <summary>换朝向前：保护左右特征试看</summary>
    <label>镜像对象<select aria-label="镜像对象" disabled={blocked} value={modeKind} onChange={event => setModeKind(event.currentTarget.value as CharacterMirrorMode['kind'])}>
      <option value="whole">整人翻转</option><option value="body">身体姿势</option><option value="action">通用动作</option>
    </select></label>
    {mode.kind === 'body' && <label>已存姿势<select aria-label="已存姿势" disabled={blocked} value={mode.poseId} onChange={event => setPoseId(event.currentTarget.value)}>
      {!poses.length && <option value="">先保存身体姿势</option>}{poses.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
    </select></label>}
    {mode.kind === 'action' && <label>通用动作<select aria-label="待镜像通用动作" disabled={blocked} value={mode.motionId} onChange={event => setMotionId(event.currentTarget.value)}>
      {!motions.length && <option value="">先保存通用动作</option>}{motions.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
    </select></label>}
    <p>请手选文字、眼罩、伤疤、惯用手、武器或饰品。图案手性不等于人物自身左右、握点或接触正确。</p>
    <fieldset disabled={blocked}><legend>需要保护的原有部件</legend>
      {character.parts.map(part => <label key={part.partId}><input type="checkbox" checked={ids.includes(part.partId)}
        onChange={event => { const checked = event.currentTarget.checked; setIds(old => checked ? [...old, part.partId] : old.filter(id => id !== part.partId)); }} />
        {part.displayName ?? part.partId}{character.semanticSlotRoles?.[part.partId] ? ` · ${character.semanticSlotRoles[part.partId]}` : ''}</label>)}
    </fieldset>
    <label>{mode.kind === 'action' ? '动作核对终点（ms）' : '第二观察时刻（ms）'}<input type="number" min={0} max={shot.durationMs - 1} step={1} value={second} disabled={blocked}
      onChange={event => { if (Number.isFinite(event.currentTarget.valueAsNumber)) setSecond(event.currentTarget.valueAsNumber); }} /></label>
    <Button variant="secondary" disabled={blocked || !modeReady} onClick={run}>{mode.kind === 'whole' ? '试看整体与图案反射' : mode.kind === 'body' ? '试看姿势原向与镜像' : '试看动作原向与镜像'}</Button>
    {report && <>
      <div className="animation-curve-fields">
        <Button variant="secondary" disabled={blocked} onClick={() => show(snapshot.project)}>试看原样</Button>
        <Button variant="secondary" disabled={blocked} onClick={() => show(report.mode.kind === 'whole' ? report.mirrored : report.referencePreview)}>{report.mode.kind === 'whole' ? '试看整体翻转' : '试看所选原向'}</Button>
        <Button variant="secondary" disabled={blocked} onClick={() => show(report.protectedPreview)}>{report.mode.kind === 'whole' ? '试看图案反射候选' : '试看所选镜像'}</Button>
        <Button variant="secondary" disabled={blocked || report.retentionBlockers.length > 0 || current?.project !== report.protectedPreview}
          onClick={retain}>保存为独立镜像候选</Button>
        <Button variant="secondary" onClick={() => { clearPreview(); setReport(undefined); }}>结束试看</Button>
      </div>
      <p role="status">画布当前帧是试看；其余观察帧为原生基础几何（不含光效和镜后处理）。框高、框心及脚部下缘不是像素接触、身高或物理重心。另存后可用原有部件、骨骼和握点工具手调。</p>
      {report.notices.length > 0 && <p>{report.notices.join('；')}</p>}
      {report.retentionBlockers.length > 0 && <p role="alert">{report.retentionBlockers.join('；')}</p>}
      {report.decisions.map(row => <p key={row.partId}>{character.parts.find(p => p.partId === row.partId)?.displayName ?? row.partId}：
        {row.status === 'trial' ? (report.mode.kind === 'whole' ? '观察帧图案手性与镜像中点成立；实际朝向、握点和过渡仍须手调核对。' : '观察帧保留原部件几何；握点和过渡未验证。') : row.reason}</p>)}
      {report.samples.map(sample => <details key={sample.timeMs + ':' + report.samples.indexOf(sample)}>
        <summary>{sample.timeMs}ms 部件位置与手性</summary>
        <p>原样：{placement(sample.placement.original)}；所选原向：{placement(sample.placement.reference)}；候选：{placement(sample.placement.trial)}</p>
        {sample.parts.map(row => <div key={row.partId}>{row.name}：原样 {pos(row.evidence)}；{report.mode.kind === 'whole' ? '整体' : '所选原向'} {pos(report.mode.kind === 'whole' ? row.flipped : row.reference)}；候选 {pos(row.trial)}</div>)}
      </details>)}
      <p>缺转身过渡：用既有身体姿势/动作补间、局部部件或骨骼调整，或选择切镜。不要把未试看的差异当成已自动保护。</p>
    </>}
    {error && <p role="alert">{error}</p>}
  </details>;
}
