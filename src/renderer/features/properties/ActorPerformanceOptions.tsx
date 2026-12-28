import { useState } from 'react';
import type { Layer, Shot } from '../../../domain';
import { inspectActorPerformance } from '../../../domain/services/ActorPerformanceService';
import { useActionWorkbench } from '../actions/actionWorkbench';
import { timelineUiStore, useTimelineCurrentTime } from '../timeline/timelineUiStore';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { Button } from '../../ui';
import { expressionAuthoringStore } from './expressionAuthoringStore';

/** The same per-instance preflight as the Agent query, with links to existing native edits. */
export function ActorPerformanceOptions({ snapshot, shot, layer, suspended }: {
  snapshot: EditorProjectSnapshot; shot: Shot; layer: Layer; suspended: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState('');
  const [pose, setPose] = useState('');
  const currentTimeMs = useTimelineCurrentTime();
  const workbench = useActionWorkbench();
  const instance = editorProjectStore.getProjectInstanceId();
  const fit = open ? inspectActorPerformance(snapshot.project, shot, layer, { timeMs: currentTimeMs, includeRehearsalPlan: true }) : undefined;
  const live = () => !suspended && editorProjectStore.getProjectInstanceId() === instance &&
    editorProjectStore.getEditingSnapshot() === snapshot && shotStore.getCurrentShotId() === shot.id &&
    selectionStore.getSelectedLayerId() === layer.id && timelineUiStore.getSnapshot().currentTimeMs === currentTimeMs;
  const blocked = suspended || fit?.entrance.status === 'blocked';
  return <details className="animation-curve-fields" onToggle={event => setOpen(event.currentTarget.open)}>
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
      {status && <p role="status">{status}</p>}
    </>}
  </details>;
}
