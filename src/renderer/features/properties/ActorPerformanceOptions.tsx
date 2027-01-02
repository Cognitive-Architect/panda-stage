import { useRef, useState } from 'react';
import type { Layer, Project, Shot } from '../../../domain';
import { planActorCalibration, type ActorCalibrationInput } from '../../../domain/services/ActorCalibrationService';
import { inspectActorPerformance } from '../../../domain/services/ActorPerformanceService';
import { useActionWorkbench } from '../actions/actionWorkbench';
import { timelineUiStore, useTimelineCommittedTime } from '../timeline/timelineUiStore';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { Button } from '../../ui';
import { expressionAuthoringStore } from './expressionAuthoringStore';

/** The same per-instance preflight as the Agent query, with links to existing native edits. */
export function ActorPerformanceOptions({ snapshot, shot, layer, suspended, onPreview }: {
  snapshot: EditorProjectSnapshot; shot: Shot; layer: Layer; suspended: boolean; onPreview?: (project: Project, startMs: number) => void;
}) {
  const details = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState('');
  const [pose, setPose] = useState('');
  const [calibration, setCalibration] = useState<{ snapshot: EditorProjectSnapshot; timeMs: number; plan: ReturnType<typeof planActorCalibration> }>();
  const [side, setSide] = useState<'L' | 'R'>('L');
  const currentTimeMs = useTimelineCommittedTime();
  const workbench = useActionWorkbench();
  const instance = editorProjectStore.getProjectInstanceId();
  const fit = open ? inspectActorPerformance(snapshot.project, shot, layer, { timeMs: currentTimeMs, includeRehearsalPlan: true }) : undefined;
  const live = () => !suspended && editorProjectStore.getProjectInstanceId() === instance &&
    editorProjectStore.getEditingSnapshot() === snapshot && shotStore.getCurrentShotId() === shot.id &&
    selectionStore.getSelectedLayerId() === layer.id && timelineUiStore.getSnapshot().currentTimeMs === currentTimeMs;
  const blocked = suspended || fit?.entrance.status === 'blocked';
  const currentCalibration = calibration?.snapshot === snapshot && calibration.timeMs === currentTimeMs ? calibration.plan : undefined;
  const calibrationLive = () => live() && details.current?.isConnected === true && details.current.open && !details.current.closest('[inert], [hidden]');
  const inspect = (input: ActorCalibrationInput) => {
    if (!calibrationLive()) return;
    const plan = planActorCalibration(snapshot.project, shot, layer, currentTimeMs, input);
    setCalibration({ snapshot, timeMs: currentTimeMs, plan });
  };
  return <details ref={details} className="animation-curve-fields" onToggle={event => { if (event.target === event.currentTarget) setOpen(event.currentTarget.open); }}>
    <summary>当前出场 · 选演法</summary>
    {fit && <>
      <p>{fit.effectiveMode === 'single-image' ? '整图出场：可用整体位移和已有姿势图，不把图片重叠算作持握。'
        : `有效部件 ${fit.structure.partCount} · 骨骼 ${fit.structure.boneCount}`}</p>
      <p>{!fit.structure.hands.length ? '缺明确手部握点，相关持握演法待补。' : fit.structure.hands.some(hand => hand.chain === 'incomplete')
        ? '手部骨链不完整，只暂停需要这条骨链的动作。' : '有可试演的手部骨链；仍需核对接触点和实际画面。'}</p>
      {fit.rehearsalPlan.status === 'blocked' &&
        <p>自动两版试演未就绪：请核对现有动作、关联对象与可用时段；原表演保留。</p>}
      {workbench && <div className="fla-subtree-action-row">
        <Button variant="secondary" disabled={blocked} onClick={() => { if (live()) workbench.openPreset('enter-left', layer.id, currentTimeMs); }}>左侧入场试演</Button>
        <Button variant="secondary" disabled={blocked} onClick={() => { if (live()) workbench.openPreset('enter-right', layer.id, currentTimeMs); }}>右侧入场试演</Button>
      </div>}
      {!!fit.alternatives.wholeImagePoses.length && <><label>已有整图姿势／表情<select value={pose} onChange={event => setPose(event.currentTarget.value)}>
        <option value="">请选择</option>{fit.alternatives.wholeImagePoses.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
      </select></label><Button variant="secondary" disabled={blocked || !fit.alternatives.wholeImagePoses.some(row => row.id === pose)} onClick={() => {
        if (!live()) return;
        const result = expressionAuthoringStore.setAtCurrentTime(pose);
        setStatus(result.ok ? '已设置当前出场，不改原图。可切回原姿势或撤销。' : result.error ?? '未修改。');
      }}>在当前帧使用这张姿势图</Button></>}
      {workbench?.openCharacterAppearance && (fit.alternatives.localSupplement || fit.alternatives.restoreRig) &&
        <Button variant="secondary" disabled={blocked} onClick={() => {
          if (live()) workbench.openCharacterAppearance?.({ shotId: shot.id, layerId: layer.id, characterId: fit.characterId });
        }}>{fit.alternatives.restoreRig ? '恢复原画／骨架' : '仅为此次出场选兼容补件'}</Button>}
      {fit.effectiveMode === 'adaptive-parts' && <>
        <Button variant="secondary" disabled={suspended} onClick={() => inspect({ kind: 'basis' })}>核对当前装配</Button>
        {currentCalibration?.basis.status === 'sampled-geometry' && <>
          <p>表情：{currentCalibration.basis.face?.expressionName ?? currentCalibration.basis.face?.image?.assetName ?? '无独立当前表情证据'} ·
            手部握点 {currentCalibration.basis.hands.reduce((sum, hand) => sum + hand.marks.length, 0)} ·
            支撑标记 {currentCalibration.basis.support.reduce((sum, foot) => sum + foot.markers.length + foot.locks.length, 0)}</p>
          <p>当前几何 {currentCalibration.basis.sampledPartCount}/{currentCalibration.basis.partCount}；文件字节、实际遮挡与接触尚未验证。用原有骨骼、表情及接触点工具单独修正。</p>
          <details><summary>部件与接触点</summary>
            {currentCalibration.basis.hands.map(hand => <p key={hand.side}>{hand.side === 'L' ? '左' : '右'}手：{hand.marks.map(mark => mark.name + (mark.stage ? '' : '（位置未核对）')).join('、') || '无登记握点'}</p>)}
            {currentCalibration.basis.support.map(foot => <p key={foot.side}>{foot.side === 'L' ? '左' : '右'}脚：{foot.mappedPartVisible ? '有可见部件' : '缺部件证据'} · 支撑标记 {foot.markers.length} · 锁定 {foot.locks.length}</p>)}
            {currentCalibration.basis.parts.filter(row => row.geometry === 'unavailable').map(row => <p key={row.partId}>{row.name ?? '未命名部件'} · 几何待核对</p>)}
            {!!currentCalibration.basis.omittedParts && <p>另有 {currentCalibration.basis.omittedParts} 个部件未逐项列出。</p>}
          </details>
          <label>试演侧<select value={side} onChange={event => {
            const next = event.currentTarget.value === 'R' ? 'R' : 'L';
            if (next === side) return;
            setSide(next);
            setCalibration(previous => previous?.plan.trial && previous.plan.trial.receipt.kind !== 'walk'
              ? { ...previous, plan: { ...previous.plan, trial: undefined } } : previous);
          }}>
            <option value="L">左</option><option value="R">右</option>
          </select></label>
          <div className="fla-subtree-action-row">
            <Button variant="secondary" disabled={blocked} onClick={() => inspect({ kind: 'knee', side })}>屈膝核对</Button>
            <Button variant="secondary" disabled={blocked} onClick={() => inspect({ kind: 'raise-hand', side })}>抬手核对</Button>
            <Button variant="secondary" disabled={blocked} onClick={() => inspect({ kind: 'walk' })}>走路核对</Button>
          </div>
          {currentCalibration.trial && (currentCalibration.trial.receipt.status === 'unavailable'
            ? <p role="status">{currentCalibration.trial.receipt.reason}</p>
            : <><p>原生候选有可观察变化，尚未确认接触或实际画面。</p>
              {onPreview && currentCalibration.trial.candidate && <Button variant="secondary" disabled={blocked}
                onClick={() => { if (calibrationLive() && currentCalibration.trial?.candidate) onPreview(currentCalibration.trial.candidate, currentCalibration.trial.startMs!); }}>试看当前装配候选</Button>}</>)}
          <Button variant="secondary" onClick={() => setCalibration(undefined)}>结束装配核对</Button>
        </>}
        {currentCalibration?.basis.status === 'unavailable' && <p role="status">{currentCalibration.basis.reason}</p>}
      </>}
      {status && <p role="status">{status}</p>}
    </>}
  </details>;
}
