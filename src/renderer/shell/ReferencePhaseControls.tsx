import { useState } from 'react';
import type { CharacterActionEvent, Project, Shot } from '../../domain/models';
import type { ReferencePhasePick } from '../../domain/models/referencePhase';
import { Button } from '../ui';

type Occurrence = { shot: Shot; event: CharacterActionEvent; layerName: string; label: string; characterId: string };
const isAction = (event: Shot['timelineEvents'][number]): event is CharacterActionEvent => event.type === 'character-action';

function occurrences(shots: readonly Shot[], characters: Project['characters'], source: boolean): Occurrence[] {
  return shots.flatMap(shot => shot.timelineEvents.filter(isAction).flatMap(event => {
    const layer = shot.layers.find(row => row.id === event.layerId);
    if (layer?.source.kind !== 'character' || !source && layer.locked || event.referencePhase) return [];
    const characterId = layer.source.characterId;
    const actor = characters.find(row => row.id === characterId);
    if (actor?.mode !== 'adaptive-parts') return [];
    const action = actor.actions?.find(row => row.id === event.actionId);
    if (!action || !('kind' in action) || source && !action.captureSource?.media) return [];
    return [{ shot, event, layerName: layer.name, label: action.name, characterId }];
  }));
}
function anchors(occurrence: Occurrence | undefined, stage: ReferencePhasePick['stage'], edge: 'start' | 'end') {
  return (occurrence?.shot.timelineMarkers ?? []).filter(marker => {
    const contact = marker.footContact;
    if (!contact || contact.origin === 'inferred' || !occurrence || contact.layerId !== occurrence.event.layerId ||
      marker.timeMs < occurrence.event.startMs || marker.timeMs > occurrence.event.endMs) return false;
    return (stage === 'heel' ? (edge === 'start' ? ['support', 'heel-lift'] : ['lift-off', 'passing', 'landing']) :
      (edge === 'start' ? ['landing', 'support'] : ['pause'])).includes(contact.phase);
  });
}

export function ReferencePhaseControls({ shot, shots, characters, disabled, submit }: {
  shot: Shot; shots: Project['shots']; characters: Project['characters']; disabled: boolean;
  submit(picks: ReferencePhasePick[]): void;
}) {
  const [stage, setStage] = useState<ReferencePhasePick['stage']>('heel');
  const [sourceId, setSource] = useState(''), [targetId, setTarget] = useState('');
  const [sourceStart, setSourceStart] = useState(''), [sourceEnd, setSourceEnd] = useState('');
  const [targetStart, setTargetStart] = useState(''), [targetEnd, setTargetEnd] = useState('');
  const [partIds, setParts] = useState<string[]>([]), [boneIds, setBones] = useState<string[]>([]);
  const [picks, setPicks] = useState<ReferencePhasePick[]>([]);
  const targetOptions = occurrences([shot], characters, false);
  const target = targetOptions.find(row => row.event.id === targetId);
  const actor = characters.find(row => row.id === target?.characterId);
  const sources = occurrences(shots, characters, true).filter(row => row.characterId === target?.characterId);
  const source = sources.find(row => row.event.id === sourceId);
  function add() {
    if (!source || !target || !sourceStart || !sourceEnd || !targetStart || !targetEnd || !partIds.length && !boneIds.length) return;
    const address = ({ shot, event }: Occurrence, startMarkerId: string, endMarkerId: string) =>
      ({ shotId: shot.id, layerId: event.layerId, eventId: event.id, startMarkerId, endMarkerId });
    setPicks(previous => [...previous, { stage, source: address(source, sourceStart, sourceEnd),
      target: address(target, targetStart, targetEnd), partIds, boneIds }]);
  }
  const anchorSelect = (occurrence: Occurrence | undefined, edge: 'start' | 'end', value: string, change: (value: string) => void, label: string) => {
    const rows = anchors(occurrence, stage, edge);
    return <label>{label}<select disabled={disabled || !rows.length} value={value} onChange={event => change(event.target.value)}>
      <option value="">选择可靠事件</option>{rows.map(marker =>
        <option key={marker.id} value={marker.id}>{marker.name} · {marker.timeMs} ms</option>)}</select></label>;
  };
  return <details>
    <summary>多段参考分阶段拼接</summary>
    <div className="rehearsal-workbench-row">
      <label>目标动作<select disabled={disabled} value={targetId} onChange={event => {
        setTarget(event.target.value); setSource(''); setParts([]); setBones([]);
        setSourceStart(''); setSourceEnd(''); setTargetStart(''); setTargetEnd('');
      }}><option value="">选原版中的动作</option>{targetOptions.map(row => <option key={row.event.id} value={row.event.id}>
        {row.layerName} · {row.label} · {row.event.startMs} ms
      </option>)}</select></label>
      <label>阶段<select disabled={disabled} value={stage} onChange={event => {
        setStage(event.target.value === 'settle' ? 'settle' : 'heel');
        setSourceStart(''); setSourceEnd(''); setTargetStart(''); setTargetEnd('');
      }}><option value="heel">抬跟</option><option value="settle">收势</option></select></label>
      <label>来源动作<select disabled={disabled || !target} value={sourceId} onChange={event => {
        setSource(event.target.value); setSourceStart(''); setSourceEnd('');
      }}><option value="">选带原帧依据的动作</option>{sources.map(row => <option key={row.event.id} value={row.event.id}>
        {row.shot.name} · {row.label} · {row.event.startMs} ms
      </option>)}</select></label>
    </div>
    {source && <>
      <div className="rehearsal-workbench-row">
        {anchorSelect(source, 'start', sourceStart, setSourceStart, '来源起点')}
        {anchorSelect(source, 'end', sourceEnd, setSourceEnd, '来源终点')}
        {anchorSelect(target, 'start', targetStart, setTargetStart, '目标起点')}
        {anchorSelect(target, 'end', targetEnd, setTargetEnd, '目标终点')}
      </div>
      {(!anchors(source, stage, 'end').length || !anchors(target, stage, 'end').length) &&
        <p>这段缺少可配对的终点，现有表演保留。可先在原片或目标镜头手标校正，再回来拼接。</p>}
    </>}
    {source && actor?.mode === 'adaptive-parts' && <details>
      <summary>只选可改的部件和骨骼</summary>
      {actor.parts.map(part => <label key={part.partId}><input type="checkbox" disabled={disabled}
        checked={partIds.includes(part.partId)} onChange={event => setParts(ids => event.target.checked
          ? [...ids, part.partId] : ids.filter(id => id !== part.partId))} />{part.displayName || '部件'}</label>)}
      {actor.bones?.map(bone => <label key={bone.id}><input type="checkbox" disabled={disabled} checked={boneIds.includes(bone.id)}
        onChange={event => setBones(ids => event.target.checked ? [...ids, bone.id] : ids.filter(id => id !== bone.id))} />{bone.name ?? '骨骼'}</label>)}
    </details>}
    <Button type="button" variant="secondary" disabled={disabled || picks.length >= 6 || !sourceStart || !sourceEnd ||
      !targetStart || !targetEnd || !partIds.length && !boneIds.length} onClick={add}>加入阶段</Button>
    {!!picks.length && <>
      <ul>{picks.map((pick, index) => <li key={index}>{pick.stage === 'heel' ? '抬跟' : '收势'} · {shots.find(row => row.id === pick.source.shotId)?.name}
        <Button type="button" variant="secondary" disabled={disabled}
          onClick={() => setPicks(rows => rows.filter((_, row) => row !== index))}>移除阶段</Button></li>)}</ul>
      <Button type="button" disabled={disabled} onClick={() => submit(picks)}>试拼选中阶段</Button>
    </>}
  </details>;
}
