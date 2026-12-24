import { retimeCharacterActionShotGroup } from '../../../domain/services/CharacterActionShotGroupService';
import { characterCompositeKeyTimes } from '../../../domain/services/CharacterMotionService';
import { useState } from 'react';
import type { ResolvedCharacterActionInstanceEdit } from '../../../domain/services/CharacterActionCopyService';
import { retimeCharacterActionInstanceSourceGroup } from '../../../domain/services/CharacterActionCopyService';
import { characterActionSourceKeyFrameTimes, type CharacterActionSourceTarget } from '../../../domain/character-action-source-time';
import type { EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { editMotionKeys, isCurrentMotionLane } from './editMotionKeys';
import { Button } from '../../ui/Button';

export function CharacterActionSourceGroupControls({ snapshot, instanceId, shotId, edit, disabled }: {
  snapshot: EditorProjectSnapshot; instanceId: number | null; shotId: string;
  edit: ResolvedCharacterActionInstanceEdit; disabled: boolean;
}) {
  const [chosen, setChosen] = useState<Record<string, number[]>>({});
  const [delta, setDelta] = useState(1);
  const [shotClock, setShotClock] = useState(false);
  const [nodeChosen, setNodeChosen] = useState<Record<string, number[]>>({});
  const [occurrenceId, setOccurrenceId] = useState('');
  const [error, setError] = useState('');
  const layer = snapshot.project.shots.find(row => row.id === shotId)?.layers.find(row => row.id === edit.layerId);
  const characterId = layer?.source.kind === 'character' ? layer.source.characterId : undefined;
  const character = snapshot.project.characters.find(row => row.id === characterId);
  if (!edit.mapping || character?.mode !== 'adaptive-parts') return null;
  const rows: { key: string; label: string; target: CharacterActionSourceTarget; times: number[] }[] = [
    ...[...new Set(edit.action.tracks.map(track => track.partId))].map(id => ({
      key: 'part:' + id, label: '分件 · ' + (character.parts.find(row => row.partId === id)?.displayName ?? id),
      target: id as CharacterActionSourceTarget,
    })),
    ...[...new Set(edit.action.boneTracks?.map(track => track.boneId))].map(id => ({
      key: 'bone:' + id, label: '骨骼 · ' + (character.bones?.find(row => row.id === id)?.name ?? id),
      target: { boneId: id } as CharacterActionSourceTarget,
    })),
  ].map(row => ({ ...row, times: characterActionSourceKeyFrameTimes(edit.action, row.target, edit.mapping!).filter(time => time !== 0) }));
  const sequence = snapshot.project.editorialSequences?.find(row => row.id === snapshot.project.activeEditorialSequenceId);
  const occurrences = sequence?.occurrences.filter(row => row.shotId === shotId) ?? [];
  const occurrence = occurrences.find(row => row.id === occurrenceId);
  const selected = rows.filter(row => chosen[row.key]?.length);
  const nodes = character.parts.map(part => ({ nodeId: 'part:' + part.partId, label: part.displayName,
    times: layer ? characterCompositeKeyTimes(layer, part.partId).filter(time => time > 0 && time >= edit.event.startMs && time < edit.event.endMs) : [],
  })).filter(node => node.times.length);
  if (rows.filter(row => row.times.length).length < 2) return null;
  const apply = () => {
    try {
      if (!isCurrentMotionLane(snapshot, instanceId, shotId, edit.layerId)) throw new Error('动作段或工程已经变化，请重新选择。');
      editMotionKeys(snapshot, instanceId, '成组移动分件与骨骼源关键帧', project => {
        const targets = selected.map(row => ({ target: row.target, sourceTimesMs: chosen[row.key]! }));
        return shotClock ? retimeCharacterActionShotGroup(project, shotId, edit, targets,
          nodes.filter(node => nodeChosen[node.nodeId]?.length).map(node => ({ nodeId: node.nodeId, shotTimesMs: nodeChosen[node.nodeId]! })), delta,
          occurrence && sequence ? { sequenceId: sequence.id, occurrenceId: occurrence.id,
            expectedTakeId: occurrence.takeId ?? snapshot.project.shotTakes?.find(row => row.shotId === shotId)?.activeId ?? null } : undefined)
          : retimeCharacterActionInstanceSourceGroup(project, edit, targets, delta);
      });
      setChosen({}); setNodeChosen({}); setError('');
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };
  return <details><summary>分件／骨骼源关键帧成组移动</summary>
    <p>明确勾选两个以上独立轨道的源帧；本副本的所有循环共用源帧；原镜、声音、动作段起止不移动。冲突或末端锁定时整组拒绝。</p>
    <fieldset disabled={disabled}>
      {rows.map(row => <fieldset key={row.key}><legend>{row.label}</legend>
        {row.times.map(time => <label key={time}><input type="checkbox" checked={chosen[row.key]?.includes(time) ?? false}
          onChange={e => setChosen(old => ({ ...old, [row.key]: e.target.checked ? [...(old[row.key] ?? []), time] : (old[row.key] ?? []).filter(value => value !== time) }))}/>{time}ms</label>)}</fieldset>)}
      <label><input type="checkbox" checked={shotClock} onChange={event => { setShotClock(event.target.checked); setNodeChosen({}); }}/>按镜头帧精确映射（循环不适用）</label>
      {shotClock && !!occurrences.length && <label>编辑范围<select value={occurrenceId} onChange={event => setOccurrenceId(event.target.value)}>
        <option value="">独立镜头实例（所有引用共同看到修改）</option>
        {occurrences.map(row => <option key={row.id} value={row.id}>仅出镜 {row.id} · {row.sourceInMs}–{row.sourceOutMs}ms</option>)}
      </select></label>}
      {shotClock && nodes.map(node => <fieldset key={node.nodeId}><legend>本镜节点 · {node.label}</legend>
        {node.times.map(time => <label key={time}><input type="checkbox" checked={nodeChosen[node.nodeId]?.includes(time) ?? false}
          onChange={event => setNodeChosen(old => ({ ...old, [node.nodeId]: event.target.checked ? [...(old[node.nodeId] ?? []), time] : (old[node.nodeId] ?? []).filter(value => value !== time) }))}/>{time}ms</label>)}
      </fieldset>)}
      <label>{shotClock ? '全部轨道镜头偏移（帧）' : '全部源轨偏移（帧）'}<input type="number" value={delta} onChange={e => setDelta(e.target.valueAsNumber)}/></label>
      <Button disabled={selected.length < 2 || !Number.isSafeInteger(delta) || delta === 0 || shotClock && !!occurrenceId && !occurrence} onClick={apply}>成组移动并保留声音</Button>
    </fieldset>
    {error && <p role="alert">{error}</p>}
  </details>;
}
