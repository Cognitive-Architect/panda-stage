import { useState } from 'react';
import { applyEnsembleRhythm, planEnsembleRhythm } from '../../../domain/actions/ensemble-rhythm';
import type { ActionRecipe } from '../../../domain/models/actionRecipe';
import type { Project, Shot } from '../../../domain';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { Button } from '../../ui';

export function EnsembleRhythmControl({ project, shot, recipe }: { project: Project; shot: Shot; recipe: ActionRecipe }) {
  const [duration, setDuration] = useState('');
  const [dialogue, selectDialogue] = useState('');
  const [picked, setPicked] = useState<string[]>([]);
  const [locked, setLocked] = useState<string[]>([]);
  const [report, setReport] = useState<{ source: Project; plan: ReturnType<typeof planEnsembleRhythm> }>();
  const [error, setError] = useState('');
  const markers = [...(recipe.ensemble?.markers ?? [])].sort((a, b) => a.offsetMs - b.offsetMs);
  const selected = markers.filter(row => picked.includes(row.id));
  const intervals = selected.slice(1).map((row, index) => ({ from: selected[index]!, to: row }));
  const ready = !!dialogue && !!picked.length && Number(duration) > 0;
  const current = report?.source === project ? report.plan : undefined;
  const run = (apply: boolean, withoutLocks = false) => {
    try {
      if (editorProjectStore.getEditingSnapshot()?.project !== project) throw new Error('工程已变化，请重新预览。');
      const input = { recipeId: recipe.id, targetDialogueId: dialogue, sourceDurationMs: Number(duration), markerIds: picked,
        lockedIntervals: withoutLocks ? [] : intervals.filter(row => locked.includes(row.from.id))
          .map(({ from, to }) => ({ fromMarkerId: from.id, toMarkerId: to.id })) };
      if (withoutLocks) setLocked([]);
      if (apply) editorProjectStore.editProject(next => applyEnsembleRhythm(next, shot.id, input).project, '沿用原节奏时间标记');
      else setReport({ source: project, plan: planEnsembleRhythm(project, shot.id, input) });
      setError('');
    } catch (cause) { setError(cause instanceof Error ? cause.message : '节奏无法适配。'); }
  };
  return <details><summary>按本镜对白只借节奏</summary>
    <p>仅带入可独立编辑的时间标记，不带旧配音、动作、造型或机位。</p>
    <div className="animation-curve-fields">
      <label>原选段长度（毫秒）<input type="number" min={1} max={3_600_000} value={duration}
        onChange={event => { setDuration(event.target.value); setReport(undefined); }} /></label>
      <label>新对白<select value={dialogue} onChange={event => { selectDialogue(event.target.value); setReport(undefined); }}>
        <option value="">选择本镜已有对白</option>
        {shot.dialogues.map(row => <option key={row.id} value={row.id}>{row.text.slice(0, 40)} · {row.startMs}–{row.endMs} ms</option>)}
      </select></label>
      {markers.map(row => <label key={row.id}><input type="checkbox" checked={picked.includes(row.id)} onChange={event => {
        setPicked(event.target.checked ? [...picked, row.id] : picked.filter(id => id !== row.id));
        setLocked([]); setReport(undefined);
      }} />{row.label} · {row.offsetMs} ms</label>)}
      {intervals.map(({ from, to }) => <label key={from.id}><input type="checkbox" checked={locked.includes(from.id)} onChange={event => {
        setLocked(event.target.checked ? [...locked, from.id] : locked.filter(id => id !== from.id)); setReport(undefined);
      }} />保留「{from.label}」至「{to.label}」的原帧间距</label>)}
    </div>
    <Button type="button" variant="secondary" disabled={!ready} onClick={() => run(false)}>预览节拍落点</Button>
    {current?.canApply && <>
      <ul>{current.marks.map(row => <li key={row.sourceMarkerId}>{row.label} · {row.timeMs} ms</li>)}</ul>
      <Button type="button" onClick={() => run(true)}>采纳为时间标记</Button>
    </>}
    {current && !current.canApply && <>
      <p role="alert">{current.blockers[0]?.message}</p>
      {'withoutLocks' in current && current.withoutLocks &&
        <Button type="button" variant="secondary" onClick={() => run(false, true)}>不锁间距，预览另一版</Button>}
    </>}
    {error && <p role="alert">{error}</p>}
  </details>;
}
