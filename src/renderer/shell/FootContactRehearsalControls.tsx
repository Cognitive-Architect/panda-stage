import { useState } from 'react';
import type { z } from 'zod';
import type { Project } from '../../domain/models/project';
import type { Shot } from '../../domain/models/shot';
import type { DesktopRehearsalOperationSchema } from '../../shared/desktop-automation-api';
import { Button } from '../ui';

export type FootContactRehearsalOperation = Extract<z.infer<typeof DesktopRehearsalOperationSchema>, { name: 'foot-contact.rehearse' }>;

export function FootContactRehearsalControls({ shot, characters, disabled, start }: {
  shot: Shot; characters: Project['characters']; disabled: boolean;
  start: (operation: FootContactRehearsalOperation) => void;
}) {
  const [markerId, setMarkerId] = useState('');
  const [sourceEventId, setSourceEventId] = useState('');
  const [footBoneId, setFootBoneId] = useState('');
  const [supportChoice, setSupportChoice] = useState('');
  const [heelLiftDeg, setHeelLiftDeg] = useState(12);
  const [delayFrames, setDelayFrames] = useState(2);
  const marks = (shot.timelineMarkers ?? []).filter(mark => mark.footContact?.phase === 'heel-lift' &&
    mark.footContact.heel && mark.footContact.forefoot);
  const selected = marks.find(row => row.id === markerId);
  const foot = selected?.footContact;
  const layer = shot.layers.find(row => row.id === foot?.layerId);
  const characterId = layer?.source.kind === 'character' ? layer.source.characterId : undefined;
  const actor = characters.find(row => row.id === characterId);
  const bones = actor?.mode === 'adaptive-parts' ? actor.bones ?? [] : [];
  const leaves = bones.filter(bone => !bones.some(other => other.parentBoneId === bone.id));
  const landing = selected && foot && shot.timelineMarkers?.find(row => row.timeMs > selected.timeMs &&
    row.footContact?.layerId === foot.layerId && row.footContact.side === foot.side &&
    row.footContact.occurrence === foot.occurrence && row.footContact.phase === 'landing');
  const sourceEvents = selected && landing ? shot.timelineEvents.flatMap(row =>
    row.type === 'character-action' && row.layerId === layer?.id &&
    row.startMs <= selected.timeMs && row.endMs >= landing.timeMs &&
    actor?.actions?.some(action => action.id === row.actionId && 'kind' in action) ? [row] : []) : [];
  const supports = shot.layers.filter(item => item.id !== layer?.id).flatMap(item => [
    { value: item.id, layerId: item.id, markId: undefined, label: item.name },
    ...(item.contactMarks ?? []).filter(mark => mark.kind === 'ground' && mark.end).map(mark =>
      ({ value: item.id + ':' + mark.id, layerId: item.id, markId: mark.id, label: item.name + ' / ' + mark.name })),
  ]);
  const support = supports.find(item => item.value === supportChoice);
  if (marks.length === 0) return null;
  return <details>
    <summary>试演单次抬跟</summary>
    <div className="rehearsal-workbench-edit">
      <label>抬跟标记 <select value={markerId} onChange={event => {
        setMarkerId(event.target.value); setSourceEventId(''); setFootBoneId(''); setSupportChoice('');
      }}><option value="">选择一次抬跟</option>{marks.map(mark => <option key={mark.id} value={mark.id}>{mark.name}</option>)}</select></label>
      {selected && !landing && <span role="status">先标出同侧同一次的下一落地。</span>}
      {landing && <>
        <label>原动作 <select value={sourceEventId} onChange={event => setSourceEventId(event.target.value)}>
          <option value="">选择动作段</option>{sourceEvents.map(event =>
            <option key={event.id} value={event.id}>{event.name ?? actor?.actions?.find(action => action.id === event.actionId)?.name}</option>
          )}</select></label>
        <label>脚骨骼 <select value={footBoneId} onChange={event => setFootBoneId(event.target.value)}>
          <option value="">选择末端</option>{leaves.map((bone, index) =>
            <option key={bone.id} value={bone.id}>{bone.name ?? bone.semanticSlot ?? `末端 ${index + 1}`}</option>
          )}</select></label>
        <label>支撑面 <select value={supportChoice} onChange={event => setSupportChoice(event.target.value)}>
          <option value="">固定在手标位置</option>{supports.map(item =>
            <option key={item.value} value={item.value}>{item.label}</option>
          )}</select></label>
        <label>抬跟角度 <input type="number" min={1} max={45} value={heelLiftDeg}
          onChange={event => setHeelLiftDeg(Number(event.target.value))} /></label>
        <label>摆腿延迟（帧） <input type="number" min={0} max={12} value={delayFrames}
          onChange={event => setDelayFrames(Number(event.target.value))} /></label>
        <Button disabled={disabled || !Number.isInteger(delayFrames) || delayFrames < 0 || delayFrames > 12 || !leaves.some(bone => bone.id === footBoneId) ||
          !sourceEvents.some(event => event.id === sourceEventId) || heelLiftDeg <= 0 || heelLiftDeg > 45}
          onClick={() => start({ name: 'foot-contact.rehearse', shotId: shot.id, markerId, sourceEventId, footBoneId,
            heelLiftDeg, delayFrames, ...(support ? { supportLayerId: support.layerId, supportMarkId: support.markId } : {}) })}>{delayFrames > 0 ? '试演原速和延迟' : '试演抬跟'}</Button>
      </>}
    </div>
  </details>;
}
