import { useState } from 'react';
import type { Project, Shot } from '../../../domain';
import { contactHandBones } from '../../../domain/character-semantic-slots';
import { resolveEffectiveRig } from '../../../domain/selectors/layerCharacterAppearance';
import type { EnsembleExchangeRun } from '../../../domain/models/ensembleExchange';
import { captureEnsembleExchange } from '../../../domain/actions/ensemble-exchange';
import { frameIndexForTimeMs } from '../../../domain/timeline/frame-grid';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { Button } from '../../ui';

type Row = { id: string; label: string };
function Pick({ rows, label, value, set }: { rows: Row[]; label: string; value: string; set: (id: string) => void }) {
  return <label>{label}<select value={value} onChange={event => set(event.currentTarget.value)}>
    <option value="">请选择</option>{rows.map(row => <option key={row.id} value={row.id}>{row.label}</option>)}
  </select></label>;
}
const points = (shot: Shot, kind: 'ground' | 'grip', layerId?: string) => shot.layers.filter(row => !layerId || row.id === layerId)
  .flatMap(row => (row.contactMarks ?? []).filter(mark => mark.kind === kind).map(mark => ({
    id: row.id + ':' + mark.id, layerId: row.id, markId: mark.id, label: row.name + ' · ' + mark.name,
  })));
const hands = (project: Project, shot: Shot, actorId?: string | null) => {
  const actor = shot.layers.find(row => row.id === actorId);
  const id = actor?.source.kind === 'character' ? actor.source.characterId : undefined;
  const character = project.characters.find(row => row.id === id);
  return actor && character?.mode === 'adaptive-parts'
    ? contactHandBones(resolveEffectiveRig(character, actor)).map(row => ({ id: row.id, label: row.name ?? row.semanticSlot ?? '手' }))
    : [];
};

export function EnsembleExchangeCaptureControl({ project, shot, onSaved }: { project: Project; shot: Shot; onSaved: (id: string) => void }) {
  const [values, setValues] = useState({ name: '局部争抢', cue: '', first: '', second: '', gripA: '', gripB: '',
    table: '', plate: '', land: '', pause: '', length: '2', cut: '' });
  const [message, setMessage] = useState('');
  const change = (key: keyof typeof values, value: string) => setValues(current => ({ ...current, [key]: value }));
  const cues = (shot.effectCues ?? []).filter(cue => cue.driver.kind === 'marker' && cue.sourceLayerId && cue.anchorLayerId);
  if (!cues.length) return null;
  const chosen = cues.find(row => row.id === values.cue);
  const grips = chosen ? points(shot, 'grip', chosen.sourceLayerId) : [];
  const locked = shot.layers.flatMap(layer => hands(project, shot, layer.id).flatMap(hand =>
    (layer.endEffectorLocks ?? []).flatMap(lock => lock.boneId === hand.id && lock.activeRange && lock.targetSamples
      ? [{ id: lock.id, label: layer.name + ' · ' + hand.label, actorId: layer.id, handId: hand.id,
        graspFrame: frameIndexForTimeMs(lock.activeRange.startMs), releaseFrame: frameIndexForTimeMs(lock.activeRange.endMs) }] : [])));
  const table = chosen ? points(shot, 'ground', chosen.anchorLayerId) : [];
  const plate = points(shot, 'grip').filter(row => row.layerId !== chosen?.sourceLayerId);
  const save = () => {
    try {
      if (editorProjectStore.getEditingSnapshot()?.project !== project) throw new Error('工程已变化；请重选范围。');
      const a = locked.find(row => row.id === values.first), b = locked.find(row => row.id === values.second);
      const one = grips.find(row => row.id === values.gripA), two = grips.find(row => row.id === values.gripB);
      const support = table.find(row => row.id === values.table), landing = plate.find(row => row.id === values.plate);
      if (!chosen?.sourceLayerId || !a || !b || !one || !two || !support || !landing || !values.land || !values.pause) {
        throw new Error('请选择真实单次联动、两手握点、桌盘和已有停顿。');
      }
      const ref = (row: typeof support) => ({ layerId: row.layerId, markId: row.markId });
      const grip = (row: typeof a, markId: string) => ({ actorId: row.actorId, handId: row.handId, markId,
        graspFrame: row.graspFrame, releaseFrame: row.releaseFrame });
      const result = captureEnsembleExchange(project, shot.id, values.name, {
        first: grip(a, one.markId), second: grip(b, two.markId), propId: chosen.sourceLayerId, effectCueId: chosen.id,
        table: ref(support), plate: ref(landing), landingFrame: Number(values.land), pauseFrame: Number(values.pause),
        pauseFrames: Number(values.length), ...(values.cut && { cutFrame: Number(values.cut) }),
      });
      editorProjectStore.updateProject(result.project, '保存已校准的争抢配方');
      onSaved(result.recipeId);
      setMessage('已保存，不复制演员、道具或碰撞音。');
    } catch (cause) { setMessage(cause instanceof Error ? cause.message : '未保存争抢配方。'); }
  };
  return <details><summary>保存已认可的双人争抢</summary>
    <label>配方名<input value={values.name} onChange={event => change('name', event.currentTarget.value)} /></label>
    <Pick label="碰桌联动" rows={cues.map(row => ({ id: row.id, label: row.name }))} value={values.cue} set={value => change('cue', value)} />
    {chosen && <>
      <Pick label="起手锁" rows={locked} value={values.first} set={value => change('first', value)} />
      <Pick label="起手握点" rows={grips} value={values.gripA} set={value => change('gripA', value)} />
      <Pick label="接手锁" rows={locked} value={values.second} set={value => change('second', value)} />
      <Pick label="接手握点" rows={grips} value={values.gripB} set={value => change('gripB', value)} />
      <Pick label="已接触桌面" rows={table} value={values.table} set={value => change('table', value)} />
      <Pick label="原盘点" rows={plate} value={values.plate} set={value => change('plate', value)} />
      {([['land', '落盘帧'], ['pause', '停顿起始帧'], ['length', '停顿帧数'], ['cut', '已有硬切帧（可选）']] as const).map(([key, label]) =>
        <label key={key}>{label}<input type="number" min="0" value={values[key]} onChange={event => change(key, event.currentTarget.value)} /></label>)}
      <Button variant="secondary" onClick={save}>核对并保存争抢段</Button>
    </>}
    {message && <p role="status">{message}</p>}
  </details>;
}

export function EnsembleExchangeDestination({ project, shot, slots, value, set }: {
  project: Project; shot: Shot; slots: Record<string, string | null>;
  value: EnsembleExchangeRun | undefined; set: (value: EnsembleExchangeRun | undefined) => void;
}) {
  const [fields, change] = useState({ kind: 'full', handA: '', handB: '', markA: '', markB: '', table: '', plate: '',
    sound: '', reaction: '', delay: '5', inherit: false });
  const grip = slots.prop ? points(shot, 'grip', slots.prop) : [];
  const table = points(shot, 'ground'), plate = points(shot, 'grip').filter(row => row.layerId !== slots.prop);
  function update(next: typeof fields) {
    change(next);
    if (next.kind === 'timing') { set({ kind: 'timing', cut: true, pause: true }); return; }
    const a = grip.find(row => row.id === next.markA), b = grip.find(row => row.id === next.markB);
    const desk = table.find(row => row.id === next.table), tray = plate.find(row => row.id === next.plate);
    if (!a || !b || !desk || !tray || !next.handA || !next.handB || !next.sound || !next.reaction) { set(undefined); return; }
    set({ kind: 'full', first: { handId: next.handA, markId: a.markId }, second: { handId: next.handB, markId: b.markId },
      table: { layerId: desk.layerId, markId: desk.markId }, plate: { layerId: tray.layerId, markId: tray.markId },
      soundId: next.sound, reactionLayerId: next.reaction, delayFirstFrames: Number(next.delay), depthMode: next.inherit ? 'inherit' : 'preserve' });
  }
  const select = (key: keyof typeof fields, label: string, rows: Row[]) =>
    <Pick label={label} rows={rows} value={String(fields[key])} set={item => update({ ...fields, [key]: item })} />;
  return <details open><summary>争抢、脱手与碰桌校准</summary>
    <label>套用范围<select value={fields.kind} onChange={event => update({ ...fields, kind: event.currentTarget.value })}>
      <option value="full">完整重新编排</option><option value="timing">只借停顿与硬切</option>
    </select></label>
    {fields.kind === 'timing' && value?.kind === 'timing' ? <>
      <label><input type="checkbox" checked={value.pause} onChange={event => set({ ...value, pause: event.currentTarget.checked })} />插入停顿</label>
      <label><input type="checkbox" checked={value.cut} onChange={event => set({ ...value, cut: event.currentTarget.checked })} />实际拆镜</label>
    </> : <>
      {select('handA', '起手动作的手', hands(project, shot, slots.first))}
      {select('markA', '替换物起手握点', grip)}
      {select('handB', '接手动作的手', hands(project, shot, slots.second))}
      {select('markB', '替换物接手握点', grip)}
      {select('table', '新场景桌面', table)}
      {select('plate', '锁定落点', plate)}
      {select('sound', '目标碰撞音', project.assets.filter(row => row.kind === 'audio').map(row => ({ id: row.id, label: row.name })))}
      {select('reaction', '待触发的隐藏反应物', shot.layers.filter(row => !row.visible && !row.locked).map(row => ({ id: row.id, label: row.name })))}
      <label>起手角色晚松手帧<input type="number" min="0" max="24" value={fields.delay} onChange={event => update({ ...fields, delay: event.currentTarget.value })} /></label>
      <label><input type="checkbox" checked={fields.inherit} onChange={event => update({ ...fields, inherit: event.currentTarget.checked })} />继承主导者层深</label>
    </>}
  </details>;
}
