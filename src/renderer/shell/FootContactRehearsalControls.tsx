import { useState } from 'react';
import type { z } from 'zod';
import type { Project } from '../../domain/models/project';
import type { Shot } from '../../domain/models/shot';
import type { DesktopRehearsalOperationSchema } from '../../shared/desktop-automation-api';
import { frameIndexForTimeMs } from '../../domain/timeline/frame-grid';
import { REPAIR_TIERS, type RepairScope } from '../../shared/rehearsal-repair-api';
import { Button } from '../ui';

export type FootContactRehearsalOperation = Extract<z.infer<typeof DesktopRehearsalOperationSchema>, { name: 'foot-contact.rehearse' }>;

const LEVELS = { observe: '仅观察', suggest: '观察并建议', trial: '试修但不可采纳', local: '审阅后单项采纳', continuous: '连续试修 · 仍需逐项采纳' };

export function FootContactRehearsalControls({ shot, characters, disabled, start, startRepair }: {
  shot: Shot; characters: Project['characters']; disabled: boolean;
  start: (operation: FootContactRehearsalOperation) => void;
  startRepair: (scope: RepairScope, operation: FootContactRehearsalOperation) => void;
}) {
  const [markerId, setMarkerId] = useState('');
  const [sourceEventId, setSourceEventId] = useState('');
  const [footBoneId, setFootBoneId] = useState('');
  const [supportChoice, setSupportChoice] = useState('');
  const [heelLiftDeg, setHeelLiftDeg] = useState(12);
  const [delayFrames, setDelayFrames] = useState(2);
  const [repairTier, setRepairTier] = useState<RepairScope['tier']>('observe');
  const [maxAttempts, setMaxAttempts] = useState(3);
  const [alternateChoice, setAlternateChoice] = useState('');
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
  const alternate = supports.find(item => item.value === alternateChoice && item.markId && item.value !== supportChoice);
  const ready = Boolean(landing && selected && layer && !disabled && Number.isInteger(delayFrames) && delayFrames >= 0 && delayFrames <= 12 &&
    leaves.some(bone => bone.id === footBoneId) && sourceEvents.some(event => event.id === sourceEventId) && heelLiftDeg > 0 && heelLiftDeg <= 45);
  const operation: FootContactRehearsalOperation = { name: 'foot-contact.rehearse', shotId: shot.id, markerId, sourceEventId, footBoneId,
    heelLiftDeg, delayFrames, ...(support ? { supportLayerId: support.layerId, supportMarkId: support.markId } : {}) };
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
        <Button disabled={!ready} onClick={() => start(operation)}>{delayFrames > 0 ? '试演原速和延迟' : '试演抬跟'}</Button>
        <details><summary>按限定范围复查或试修</summary>
          <label>授权<select value={repairTier} onChange={event => {
            const tier = event.target.value as RepairScope['tier'];
            setRepairTier(tier);
            if (tier === 'continuous') setMaxAttempts(value => Math.min(3, value));
          }}>
            {REPAIR_TIERS.map(tier => <option key={tier} value={tier}>{LEVELS[tier]}</option>)}
          </select></label>
          <label>可试次数 <input type="number" min={1} max={repairTier === 'continuous' ? 3 : 8} value={maxAttempts}
            onChange={event => setMaxAttempts(Number(event.target.value))} /></label>
          <label>替代支点<select value={alternateChoice} onChange={event => setAlternateChoice(event.target.value)}>
            <option value="">不授权替代支点</option>
            {supports.filter(item => item.markId && item.value !== supportChoice).map(item =>
              <option key={item.value} value={item.value}>{item.label}</option>)}
          </select></label>
          <p>限这一次、这一脚，15 分钟内，只做本地试修；脸、切点与其他动作不改。{repairTier === 'continuous' && '本处最多三次，重开不重置。'}</p>
          <Button disabled={!ready || !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > (repairTier === 'continuous' ? 3 : 8)} onClick={() => {
            if (!ready || !layer || !selected || !landing) return;
            startRepair({ shotId: shot.id, layerId: layer.id, markerId, sourceEventId, footBoneId, tier: repairTier,
              maxAttempts, maxElapsedMs: 900_000, maxCostMinor: 0,
              ...(repairTier === 'continuous' && { durableLocalBudget: true as const }),
              range: { startFrame: frameIndexForTimeMs(selected.timeMs), endFrame: frameIndexForTimeMs(landing.timeMs) },
              ...(support && { ground: { layerId: support.layerId, markId: support.markId } }),
              ...(alternate?.markId && { alternate: { layerId: alternate.layerId, markId: alternate.markId } }),
            }, operation);
          }}>开启这一次专项复查</Button>
        </details>
      </>}
    </div>
  </details>;
}
