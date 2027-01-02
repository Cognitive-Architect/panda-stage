import { useState } from 'react';
import type { Layer, Project, Shot } from '../../../domain';
import { activeRiglessAppearance, resolveEffectiveRig } from '../../../domain/selectors/layerCharacterAppearance';
import { doorGripHands, planDoorGrip } from '../../../domain/services/DoorGripService';
import { frameIndexForTimeMs, frameTimeMs, lastValidFrameTime } from '../../../domain/timeline/frame-grid';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';
import { Button } from '../../ui';
import { NumericField } from '../../ui/NumericField';
import { useTimelineCommittedTime } from '../timeline/timelineUiStore';

type Props = { snapshot: EditorProjectSnapshot; shot: Shot; layer: Layer; suspended: boolean; onPreview?: (project: Project, startMs: number) => void };
type Plan = Extract<ReturnType<typeof planDoorGrip>, { status: 'planned' }>;
const stages = [['gripFrame', '握住'], ['handoffFrame', '门带手'], ['releaseFrame', '松手'], ['recoveryFrame', '回原动作']] as const;

function Pick({ label, value, rows, onSelect }: {
  label: string; value: string; rows: { id: string; label: string }[]; onSelect: (id: string) => void;
}) {
  return <label>{label}<select value={value} onChange={event => onSelect(event.currentTarget.value)}>
    <option value="">请选择</option>
    {rows.map(row => <option key={row.id} value={row.id}>{row.label}</option>)}
  </select></label>;
}

export function DoorGripControl({ snapshot, shot, layer, suspended, onPreview }: Props) {
  const currentTimeMs = useTimelineCommittedTime();
  const fps = snapshot.project.fps;
  const max = frameIndexForTimeMs(lastValidFrameTime(shot.durationMs, fps), fps);
  const current = frameIndexForTimeMs(currentTimeMs, fps), start = Math.max(0, Math.min(current, max - 3));
  const axes = (layer.contactMarks ?? []).filter(mark => mark.kind === 'hinge');
  const grips = (layer.contactMarks ?? []).filter(mark => mark.kind === 'grip');
  const initial = layer.doorGrip;
  const [phase, setPhase] = useState(() => initial ?? { gripFrame: start, handoffFrame: Math.min(start + 4, max - 2),
    releaseFrame: Math.min(start + 8, max - 1), recoveryFrame: Math.min(start + 12, max) });
  const [actorId, setActor] = useState(initial?.actorLayerId ?? '');
  const [handId, setHand] = useState(initial?.handBoneId ?? '');
  const [axisId, setAxis] = useState(initial?.hingeMarkId ?? axes[0]?.id ?? '');
  const [gripId, setGrip] = useState(initial?.gripMarkId ?? grips[0]?.id ?? '');
  const [sourceId, setSource] = useState(initial?.sourceEventId ?? '');
  const [stored, setStored] = useState<{ snapshot: EditorProjectSnapshot; plan: Plan }>();
  const [error, setError] = useState('');
  if (max < 3 || !axes.length || !grips.length || layer.id === shot.backgroundLayerId || layer.source.kind === 'control') return null;
  const actors = shot.layers.flatMap(row => {
    if (row.id === layer.id || row.source.kind !== 'character' || row.locked) return [];
    const id = row.source.characterId;
    const character = snapshot.project.characters.find(item => item.id === id);
    if (character?.mode !== 'adaptive-parts' || activeRiglessAppearance(character, row)) return [];
    const rig = resolveEffectiveRig(character, row);
    const leaves = doorGripHands(rig);
    return leaves.length ? [{ id: row.id, label: row.name, leaves }] : [];
  });
  const resolvedAxis = axes.some(mark => mark.id === axisId) ? axisId : axes.length === 1 ? axes[0]!.id : '';
  const resolvedGrip = grips.some(mark => mark.id === gripId) ? gripId : grips.length === 1 ? grips[0]!.id : '';
  const hands = actors.find(row => row.id === actorId)?.leaves ?? [];
  const sources = shot.timelineEvents.flatMap(row => row.type === 'character-action' && row.layerId === actorId &&
    row.startMs <= frameTimeMs(phase.gripFrame, fps) && row.endMs >= frameTimeMs(phase.recoveryFrame, fps)
    ? [{ id: row.id, label: row.name ?? (row.actionId === initial?.actionId ? '门手修正' : '动作段 · ' + frameIndexForTimeMs(row.startMs, fps)) }] : [])
    .filter(row => row.id !== initial?.eventId);
  const resolvedSource = sources.some(row => row.id === sourceId) ? sourceId : sources.length === 1 ? sources[0]!.id : '';
  const live = () => !suspended && !layer.locked && editorProjectStore.getEditingSnapshot() === snapshot && shotStore.getCurrentShotId() === shot.id;
  const reset = () => { setStored(undefined); setError(''); };
  const inspect = () => {
    if (!live()) return;
    reset();
    try {
      const { gripFrame, handoffFrame, releaseFrame, recoveryFrame } = phase;
      const plan = planDoorGrip(snapshot.project, { shotId: shot.id, doorLayerId: layer.id, actorLayerId: actorId,
        sourceEventId: resolvedSource, handBoneId: handId, hingeMarkId: resolvedAxis, gripMarkId: resolvedGrip,
        gripFrame, handoffFrame, releaseFrame, recoveryFrame });
      if (plan.status === 'constraint') { setError('第 ' + plan.frame + ' 帧：' + plan.message); return; }
      setStored({ snapshot, plan });
    } catch (cause) { setError(cause instanceof Error ? cause.message : '不能生成这次交接。'); }
  };
  const plan = stored?.snapshot === snapshot ? stored.plan : undefined;
  return <details><summary>门手交接</summary>
    {!actors.length ? <p>在角色骨骼设置中标明左手或右手，再安排交接。</p> : <fieldset disabled={suspended || layer.locked} className="animation-curve-fields">
      <Pick label="拉门角色" value={actorId} rows={actors} onSelect={id => { setActor(id); setHand(''); setSource(''); reset(); }} />
      <Pick label="手部末端" value={handId} rows={hands.map(bone => ({ id: bone.id, label: bone.name ?? bone.semanticSlot ?? '末端骨骼' }))}
        onSelect={id => { setHand(id); reset(); }} />
      {axes.length > 1 && <Pick label="门轴" value={resolvedAxis} rows={axes.map(mark => ({ id: mark.id, label: mark.name }))} onSelect={id => { setAxis(id); reset(); }} />}
      {grips.length > 1 && <Pick label="握点" value={resolvedGrip} rows={grips.map(mark => ({ id: mark.id, label: mark.name }))} onSelect={id => { setGrip(id); reset(); }} />}
      {sources.length > 1 && <Pick label="原动作" value={resolvedSource} rows={sources} onSelect={id => { setSource(id); reset(); }} />}
      {actorId && !sources.length && <p>所选时间段需要被角色的原动作覆盖。</p>}
      <details><summary>交接时间</summary>
        {stages.map(([key, label]) => <div key={key}>
          <NumericField scope={key} label={label + '帧'} scrubLabel={'拖动调整' + label} value={String(phase[key])} min={0} max={max} step={1}
            onCommit={value => { setPhase(prev => ({ ...prev, [key]: Math.round(value) })); reset(); }} />
          <Button variant="secondary" aria-label={label + '使用当前帧'} onClick={() => { setPhase(prev => ({ ...prev, [key]: current })); reset(); }}>用当前帧</Button>
        </div>)}
      </details>
      <Button variant="secondary" disabled={!resolvedSource || !handId || !resolvedAxis || !resolvedGrip} onClick={inspect}>检查交接</Button>
      {plan && <>
        <span role="status">第 {plan.handoffFrame} 帧门带手 · 第 {plan.releaseFrame} 帧松手</span>
        {onPreview && <Button variant="secondary" onClick={() => { if (live()) onPreview(plan.project, frameTimeMs(plan.gripFrame, fps)); }}>原速预览交接</Button>}
        <Button onClick={() => {
          if (!live()) return;
          try { editorProjectStore.updateProject(plan.project, '编排门手交接'); reset(); }
          catch (cause) { setError(cause instanceof Error ? cause.message : '不能保存交接。'); }
        }}>写入可编辑交接键</Button>
      </>}
    </fieldset>}
    {error && <span role="alert">{error}</span>}
  </details>;
}
