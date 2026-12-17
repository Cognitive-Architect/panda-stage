import { useState } from 'react';
import type { Project } from '../../domain/models/project';
import type { SeriesTemplateSlot } from '../../domain/models/seriesTemplate';
import { seriesSlotValues } from '../../domain/services/SeriesTemplateService';

const SlotNames = { actor: '演员', background: '背景', prop: '道具', voice: '配音', recipe: '操作配方', director: '导演规则' };

export function SeriesTemplateSlots({ project, slots, onChange }: {
  project: Project; slots: SeriesTemplateSlot[]; onChange: (slots: SeriesTemplateSlot[]) => void;
}) {
  const [kind, setKind] = useState<SeriesTemplateSlot['kind']>('voice');
  const edit = (slot: SeriesTemplateSlot, patch: Partial<SeriesTemplateSlot>) =>
    onChange(slots.map(row => row.id === slot.id ? { ...row, ...patch } : row));
  return <details>
    <summary>编辑分集资源槽（{slots.length}）</summary>
    <label>添加资源槽<select value={kind} onChange={event => setKind(event.target.value as typeof kind)}>
      {Object.entries(SlotNames).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
    </select></label>
    <button type="button" disabled={slots.length >= 64 || kind === 'director' && slots.some(slot => slot.kind === kind)}
      onClick={() => {
        const firstRow = kind === 'voice' ? Array.from({ length: 65 }, (_, index) => index + 1)
          .find(ordinal => slots.every(slot => slot.dialogueOrdinal !== ordinal)) : undefined;
        const nextLabel = `${SlotNames[kind]} ${slots.filter(slot => slot.kind === kind).length + 1}`;
        onChange([...slots, { id: crypto.randomUUID(), kind, label: nextLabel, required: true, ...(firstRow ? { dialogueOrdinal: firstRow } : {}) }]);
      }}>添加槽位</button>
    {slots.map(slot => <fieldset key={slot.id}>
      <legend>{SlotNames[slot.kind]} · {slot.label}</legend>
      <label>{slot.kind === 'recipe' ? '剧本中的配方名' : '槽位名称'}
        <input value={slot.label} maxLength={120} onChange={event => edit(slot, { label: event.target.value })} /></label>
      {slot.kind === 'voice' && <label>对应剧本中的第几句对白<input type="number" min={1} max={4000} value={slot.dialogueOrdinal ?? ''}
        onChange={event => edit(slot, { dialogueOrdinal: event.target.value ? Number(event.target.value) : undefined })} /></label>}
      <label>默认资源<select value={slot.defaultId ?? ''} onChange={event => edit(slot, { defaultId: event.target.value || undefined })}>
        <option value="">由本集选择</option>
        {seriesSlotValues(project, slot.kind).map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select></label>
      <label><input type="checkbox" checked={slot.required} onChange={event => edit(slot, { required: event.target.checked })} />本集必须提供</label>
      <button type="button" onClick={() => onChange(slots.filter(row => row.id !== slot.id))}>移除此槽</button>
    </fieldset>)}
  </details>;
}
