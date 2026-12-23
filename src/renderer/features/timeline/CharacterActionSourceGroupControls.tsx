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
  const selected = rows.filter(row => chosen[row.key]?.length);
  if (rows.filter(row => row.times.length).length < 2) return null;
  const apply = () => {
    try {
      if (!isCurrentMotionLane(snapshot, instanceId, shotId, edit.layerId)) throw new Error('动作段或工程已经变化，请重新选择。');
      editMotionKeys(snapshot, instanceId, '成组移动分件与骨骼源关键帧', project => retimeCharacterActionInstanceSourceGroup(project, edit,
        selected.map(row => ({ target: row.target, sourceTimesMs: chosen[row.key]! })), delta));
      setChosen({}); setError('');
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };
  return <details><summary>分件／骨骼源关键帧成组移动</summary>
    <p>明确勾选两个以上独立轨道的源帧；本副本的所有循环共用源帧；原镜、声音、动作段起止不移动。冲突或末端锁定时整组拒绝。</p>
    <fieldset disabled={disabled}>
      {rows.map(row => <fieldset key={row.key}><legend>{row.label}</legend>
        {row.times.map(time => <label key={time}><input type="checkbox" checked={chosen[row.key]?.includes(time) ?? false}
          onChange={e => setChosen(old => ({ ...old, [row.key]: e.target.checked ? [...(old[row.key] ?? []), time] : (old[row.key] ?? []).filter(value => value !== time) }))}/>{time}ms</label>)}</fieldset>)}
      <label>全部源轨偏移（帧）<input type="number" value={delta} onChange={e => setDelta(e.target.valueAsNumber)}/></label>
      <Button disabled={selected.length < 2 || !Number.isSafeInteger(delta) || delta === 0} onClick={apply}>成组移动并保留声音</Button>
    </fieldset>
    {error && <p role="alert">{error}</p>}
  </details>;
}
