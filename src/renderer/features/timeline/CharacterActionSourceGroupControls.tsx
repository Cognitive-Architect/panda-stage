import { retimeCharacterActionShotGroup } from '../../../domain/services/CharacterActionShotGroupService';
import { characterCompositeKeyTimes } from '../../../domain/services/CharacterMotionService';
import { useContext, useEffect, useState } from 'react';
import type { CharacterActionSourceSelection, ResolvedCharacterActionInstanceEdit } from '../../../domain/services/CharacterActionCopyService';
import { retimeCharacterActionInstanceSourceGroup } from '../../../domain/services/CharacterActionCopyService';
import { characterActionSourceKeyFrameTimes, resolveShotTimeForCharacterActionSource, type CharacterActionSourceTarget } from '../../../domain/character-action-source-time';
import { TransformAnimationPropertySchema } from '../../../domain/models/animationKeys';
import { AnimationCurveDraftDispatch, AnimationCurveDraftOwnership, type AnimationCurveDraft } from './AnimationCurveDraft';
import { GRAPH_PROPERTY_LABELS } from './graphEditorMath';
import type { EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { editMotionKeys, isCurrentMotionLane } from './editMotionKeys';
import { Button } from '../../ui/Button';

export function CharacterActionSourceGroupControls({ snapshot, instanceId, shotId, edit, disabled }: {
  snapshot: EditorProjectSnapshot; instanceId: number | null; shotId: string;
  edit: ResolvedCharacterActionInstanceEdit; disabled: boolean;
}) {
  const [chosen, setChosen] = useState<Record<string, number[]>>({});
  const [properties, setProperties] = useState<Record<string, CharacterActionSourceSelection['property']>>({});
  const [delta, setDelta] = useState(1);
  const [shotClock, setShotClock] = useState(false);
  const [nodeChosen, setNodeChosen] = useState<Record<string, number[]>>({});
  const [occurrenceId, setOccurrenceId] = useState('');
  const [error, setError] = useState('');
  const dispatch = useContext(AnimationCurveDraftDispatch);
  const ownership = useContext(AnimationCurveDraftOwnership);
  const [preview, setPreview] = useState<{ draft: AnimationCurveDraft; binding: string }>();
  const binding = JSON.stringify([snapshot.revision, instanceId, edit.event.id, edit.actionId, chosen, properties, shotClock, nodeChosen, delta, occurrenceId]);
  const clear = ownership?.clearIfCurrent;
  useEffect(() => {
    if (preview && (disabled || preview.binding !== binding || ownership?.current !== preview.draft)) setPreview(undefined);
    return () => { if (preview) clear?.(preview.draft); };
  }, [binding, disabled, ownership?.current, preview, clear]);
  const layer = snapshot.project.shots.find(row => row.id === shotId)?.layers.find(row => row.id === edit.layerId);
  const characterId = layer?.source.kind === 'character' ? layer.source.characterId : undefined;
  const character = snapshot.project.characters.find(row => row.id === characterId);
  if (!edit.mapping || character?.mode !== 'adaptive-parts') return null;
  const rows = [
    ...[...new Set(edit.action.tracks.map(track => track.partId))].map(id => ({
      key: 'part:' + id, label: '分件 · ' + (character.parts.find(row => row.partId === id)?.displayName ?? id),
      target: id as CharacterActionSourceTarget,
    })),
    ...[...new Set(edit.action.boneTracks?.map(track => track.boneId))].map(id => ({
      key: 'bone:' + id, label: '骨骼 · ' + (character.bones?.find(row => row.id === id)?.name ?? id),
      target: { boneId: id } as CharacterActionSourceTarget,
    })),
  ].map(row => {
    const target = row.target;
    const tracks = typeof target === 'string' ? edit.action.tracks.filter(track => track.partId === target)
      : edit.action.boneTracks?.filter(track => track.boneId === target.boneId) ?? [];
    const options = TransformAnimationPropertySchema.options.filter(property => tracks.some(track => track.property === property));
    const property = properties[row.key];
    const times = characterActionSourceKeyFrameTimes(edit.action, target, edit.mapping!, property).filter(time => time !== 0);
    return { ...row, property, times, options };
  });
  const sequence = snapshot.project.editorialSequences?.find(row => row.id === snapshot.project.activeEditorialSequenceId);
  const occurrences = sequence?.occurrences.filter(row => row.shotId === shotId) ?? [];
  const occurrence = occurrences.find(row => row.id === occurrenceId);
  const selected = rows.filter(row => chosen[row.key]?.length);
  const nodes = character.parts.map(part => ({ nodeId: 'part:' + part.partId, label: part.displayName,
    times: layer ? characterCompositeKeyTimes(layer, part.partId).filter(time => time > 0 && time >= edit.event.startMs && time < edit.event.endMs) : [],
  })).filter(node => node.times.length);
  if (!rows.some(row => row.times.length || row.options.length)) return null;
  const valid = (selected.length > 1 || !!selected[0]?.property) && Number.isSafeInteger(delta) && delta !== 0 &&
    (!shotClock || !occurrenceId || !!occurrence);
  const apply = (trial: boolean) => {
    try {
      if (disabled || !valid || !isCurrentMotionLane(snapshot, instanceId, shotId, edit.layerId)) throw new Error('动作段或工程已经变化，请重新选择。');
      const targets = selected.map(row => ({ target: row.target, property: row.property, sourceTimesMs: chosen[row.key]! }));
      const plan = () => shotClock ? retimeCharacterActionShotGroup(snapshot.project, shotId, edit, targets,
        nodes.filter(node => nodeChosen[node.nodeId]?.length).map(node => ({ nodeId: node.nodeId, shotTimesMs: nodeChosen[node.nodeId]! })), delta,
        occurrence && sequence ? { sequenceId: sequence.id, occurrenceId: occurrence.id,
          expectedTakeId: occurrence.takeId ?? snapshot.project.shotTakes?.find(row => row.shotId === shotId)?.activeId ?? null } : undefined)
        : retimeCharacterActionInstanceSourceGroup(snapshot.project, edit, targets, delta);
      if (trial) {
        const marker = resolveShotTimeForCharacterActionSource(edit.event, edit.mapping!, targets[0]!.sourceTimesMs[0]!);
        if (!marker || !dispatch || !ownership) throw Error('所选源帧在这段动作里不可见。');
        if (ownership.current && !ownership.current.owner) throw Error('请先处理当前预览。');
        const draft: AnimationCurveDraft = { owner: 'character-source-retime', project: plan(), projectInstanceId: instanceId,
          revision: snapshot.revision, shotId, layerId: edit.layerId, timeMs: marker.shotTimeMs };
        setPreview({ draft, binding }); dispatch(draft);
      } else {
        if (preview && (preview.binding !== binding || ownership?.current !== preview.draft)) throw Error('试演已经变化，请重新核对。');
        editMotionKeys(snapshot, instanceId, '移动动作源关键帧', () => preview?.draft.project ?? plan());
        setChosen({}); setNodeChosen({}); setPreview(undefined);
      }
      setError('');
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };
  return <details data-testid="source-retime-controls"><summary>分件／骨骼源关键帧改时</summary>
    {edit.mapping.loop && <p>本副本的所有循环共用源帧。</p>}
    <fieldset disabled={disabled}>
      {rows.map(row => <fieldset key={row.key}><legend>{row.label}</legend>
        <select aria-label={row.label + '改时属性'} value={row.property ?? ''} onChange={event => {
          const property = row.options.find(value => value === event.target.value);
          setProperties(old => ({ ...old, [row.key]: property }));
          setChosen(old => ({ ...old, [row.key]: [] }));
        }}>
          <option value="">全部属性（成组）</option>
          {row.options.map(property => <option key={property} value={property}>{GRAPH_PROPERTY_LABELS[property]}</option>)}
        </select>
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
      <label>{shotClock ? '镜头偏移（帧）' : '源帧偏移（帧）'}<input type="number" value={delta} onChange={e => setDelta(e.target.valueAsNumber)}/></label>
      {dispatch && ownership && (preview
        ? <Button variant="secondary" onClick={() => setPreview(undefined)}>取消试演</Button>
        : <Button variant="secondary" disabled={!valid} onClick={() => apply(true)}>试演改时</Button>)}
      <Button disabled={!valid} onClick={() => apply(false)}>{preview ? '采用改时' : selected.length === 1 ? '移动所选属性' : '成组移动并保留声音'}</Button>
    </fieldset>
    {error && <p role="alert">{error}</p>}
  </details>;
}
