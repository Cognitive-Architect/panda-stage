import { useState } from 'react';
import type { Layer, Project, Shot } from '../../../domain';
import type { SeatSupportInput } from '../../../domain/models/seatSupport';
import { activeRiglessAppearance, resolveEffectiveRig } from '../../../domain/selectors/layerCharacterAppearance';
import { planSeatSupport } from '../../../domain/services/SeatSupportService';
import { frameIndexForTimeMs, frameTimeMs, lastValidFrameTime } from '../../../domain/timeline/frame-grid';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';
import { Button } from '../../ui';
import { NumericField } from '../../ui/NumericField';
import { useTimelineCommittedTime } from '../timeline/timelineUiStore';

type Props = { snapshot: EditorProjectSnapshot; shot: Shot; layer: Layer; suspended: boolean; onPreview?: (project: Project, startMs: number) => void };
type Limb = NonNullable<SeatSupportInput['limbs']>[number];
type Plan = ReturnType<typeof planSeatSupport>;
type SelectOption = { value: string; label: string };
type LimbSelection = { boneId: string; mark: string; phase: Limb['phase'] };

function Pick({ label, value, choices, set }: {
  label: string; value: string; choices: SelectOption[]; set: (value: string) => void;
}) {
  return <label>{label}<select value={value} onChange={event => set(event.currentTarget.value)}>
    <option value="">请选择</option>
    {choices.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
  </select></label>;
}

export function SeatSupportControl({ snapshot, shot, layer, suspended, onPreview }: Props) {
  const currentTimeMs = useTimelineCommittedTime();
  const max = frameIndexForTimeMs(lastValidFrameTime(shot.durationMs));
  const begin = Math.max(0, Math.min(max - 3, frameIndexForTimeMs(currentTimeMs)));
  const [stages, setStages] = useState({ approachFrame: begin, sitFrame: Math.min(max - 2, begin + 4),
    releaseFrame: Math.min(max - 1, begin + 12), recoveryFrame: Math.min(max, begin + 24), reactionDelayFrames: 0 });
  const [reaction, setReaction] = useState<SeatSupportInput['reaction']>('hover');
  const [hip, setHip] = useState('');
  const [back, setBack] = useState('');
  const [chair, setChair] = useState('');
  const [seat, setSeat] = useState('');
  const [chairBack, setChairBack] = useState('');
  const [limbs, setLimbs] = useState<LimbSelection[]>([]);
  const [prepared, setPrepared] = useState<{ snapshot: EditorProjectSnapshot; plan: Plan }>();
  const [error, setError] = useState('');
  const id = layer.source.kind === 'character' && layer.source.characterId;
  const actor = snapshot.project.characters.find(row => row.id === id);
  if (actor?.mode !== 'adaptive-parts' || activeRiglessAppearance(actor, layer) || max < 3) return null;
  const rig = resolveEffectiveRig(actor, layer);
  const actorMarks = (layer.contactMarks ?? []).filter(mark => !mark.end)
    .map(mark => ({ value: mark.id, label: mark.name }));
  const marksOf = (id: string) => shot.layers.find(row => row.id === id)?.contactMarks ?? [];
  const chairs = shot.layers.filter(row => row.id !== layer.id && marksOf(row.id).some(mark => mark.kind === 'seat' && mark.end));
  const seats = marksOf(chair).filter(mark => mark.kind === 'seat' && mark.end).map(mark => ({ value: mark.id, label: mark.name }));
  const rests = shot.layers.filter(row => row.id !== layer.id).flatMap(row => (row.contactMarks ?? []).map(mark => ({
    value: row.id + ':' + mark.id, label: row.name + ' · ' + mark.name, layerId: row.id, markId: mark.id,
  })));
  const bones = (rig.bones ?? []).filter(bone => !(rig.bones ?? []).some(other => other.parentBoneId === bone.id))
    .map(bone => ({ value: bone.id, label: bone.name ?? bone.semanticSlot ?? (bone.partId && rig.parts.find(part => part.partId === bone.partId)?.displayName) ?? '末端骨骼' }));
  const reset = () => { setPrepared(undefined); setError(''); };
  const disabled = suspended || layer.locked;
  const live = () => editorProjectStore.getEditingSnapshot() === snapshot && shotStore.getCurrentShotId() === shot.id;
  const changeLimb = (index: number, next: Partial<LimbSelection>) => {
    setLimbs(prev => prev.map((row, i) => i === index ? { ...row, ...next } : row));
    reset();
  };
  const inspect = () => {
    if (disabled || !live()) return;
    try {
      const supports = limbs.map(row => {
        const target = rests.find(mark => mark.value === row.mark);
        if (!row.boneId || !target) throw new Error('请为每组手脚指定末端骨与支撑标记。');
        return { boneId: row.boneId, layerId: target.layerId, markId: target.markId, phase: row.phase };
      });
      const plan = planSeatSupport(snapshot.project, { shotId: shot.id, layerId: layer.id, seatLayerId: chair,
        hipMarkId: hip, backMarkId: back, seatMarkId: seat, chairBackMarkId: chairBack, ...stages, reaction, limbs: supports });
      setPrepared({ snapshot, plan });
      setError('');
    } catch (cause) {
      setPrepared(undefined);
      setError(cause instanceof Error ? cause.message : '不能安排支撑。');
    }
  };
  const plan = prepared?.snapshot === snapshot ? prepared.plan : undefined;
  return <details>
    <summary>落座与抽椅反应</summary>
    {actorMarks.length < 2 || chairs.length === 0 ? <p>先在画布标角色臀背两点、椅子座面线和靠背。</p> :
      <fieldset disabled={disabled} className="animation-curve-fields">
        <Pick label="角色臀点" choices={actorMarks} value={hip} set={id => { setHip(id); reset(); }} />
        <Pick label="角色背点" choices={actorMarks} value={back} set={id => { setBack(id); reset(); }} />
        <Pick label="支撑家具" choices={chairs.map(row => ({ value: row.id, label: row.name }))} value={chair}
          set={id => { setChair(id); setSeat(''); setChairBack(''); reset(); }} />
        <Pick label="座面线" choices={seats} value={seat} set={id => { setSeat(id); reset(); }} />
        <Pick label="靠背标记" choices={marksOf(chair).filter(mark => mark.id !== seat)
          .map(mark => ({ value: mark.id, label: mark.name }))} value={chairBack} set={id => { setChairBack(id); reset(); }} />
        <label>抽椅反应<select value={reaction} onChange={event => { setReaction(event.currentTarget.value as SeatSupportInput['reaction']); reset(); }}>
          <option value="hover">故意悬停</option><option value="stumble">失衡后回原动作</option>
        </select></label>
        <details><summary>调整支撑阶段和手脚</summary>
          {([
            ['approachFrame', '开始坐下帧'], ['sitFrame', '落座受力帧'], ['releaseFrame', '抽椅 / 离座帧'],
            ['recoveryFrame', '回原动作帧'], ['reactionDelayFrames', '反应延迟帧数'],
          ] as const).map(([key, label]) => <NumericField key={key} scope={key} label={label} scrubLabel={'拖动调节' + label}
            value={String(stages[key])} step={1} min={0} max={key === 'reactionDelayFrames' ? 96 : max}
            onCommit={value => { setStages(prev => ({ ...prev, [key]: Math.round(value) })); reset(); }} />)}
          {limbs.map((limb, i) => <section key={i} aria-label={`第 ${i + 1} 组手脚支撑`}>
            <Pick label="手脚末端骨" value={limb.boneId} choices={bones} set={boneId => changeLimb(i, { boneId })} />
            <Pick label="手脚支撑标记" value={limb.mark} choices={rests} set={mark => changeLimb(i, { mark })} />
            <label>阶段<select value={limb.phase} onChange={event => changeLimb(i, { phase: event.currentTarget.value as Limb['phase'] })}>
              <option value="seated">受力时</option><option value="reaction">离座反应时</option>
            </select></label>
            <Button variant="secondary" onClick={() => { setLimbs(prev => prev.filter((_, index) => i !== index)); reset(); }}>移除该支撑</Button>
          </section>)}
          <Button variant="secondary" disabled={bones.length === 0 || limbs.length >= 4}
            onClick={() => { setLimbs(prev => [...prev, { boneId: '', mark: '', phase: 'seated' }]); reset(); }}>加入手脚支撑</Button>
        </details>
        <Button variant="secondary" disabled={!hip || !back || !chair || !seat || !chairBack} onClick={inspect}>检查支撑与反应</Button>
        {plan && <>
          <span role="status">第 {plan.sitFrame} 帧落座 · 第 {plan.releaseFrame} 帧释放 · 第 {plan.recoveryFrame} 帧回原动作</span>
          {onPreview && <Button variant="secondary" onClick={() => {
            if (live()) onPreview(plan.project, frameTimeMs(plan.approachFrame));
          }}>原速预览反应</Button>}
          <Button onClick={() => {
            if (!live()) return;
            try { editorProjectStore.updateProject(plan.project, '编排落座支撑'); reset(); }
            catch (cause) { setError(cause instanceof Error ? cause.message : '不能保存支撑。'); }
          }}>写入可编辑支撑键</Button>
        </>}
      </fieldset>}
    {error && <span role="alert">{error}</span>}
  </details>;
}
