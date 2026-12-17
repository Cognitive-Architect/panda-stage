import { planShotMerge, planShotSplit } from '../../../domain/services/ShotStructureService';
import { useContext, useState } from 'react';
import type { Shot } from '../../../domain/models/shot';
import type { ShotStoryboard } from '../../../domain/models/shotStoryboard';
import { editStoryboard, planStoryboardDurations, storyboardPlayback } from '../../../domain/services/StoryboardService';
import { type EditorProjectStore, editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';
import { GenesisScriptContext } from './GenesisScriptContext';

type DurationPlan = ReturnType<typeof planStoryboardDurations>;
export function StoryboardPanel({ snapshot, shot, disabled, editor = editorProjectStore }: {
  snapshot: EditorProjectSnapshot; shot: Shot; disabled: boolean; editor?: EditorProjectStore;
}) {
  const [notes, setNotes] = useState<ShotStoryboard>(shot.storyboard ?? { phase: 'rough' });
  const images = snapshot.project.assets.filter(asset => asset.kind === 'image');
  const [selected, setSelected] = useState([shot.id]);
  const [ms, setMs] = useState(String(shot.durationMs));
  const [pending, setPending] = useState<{ revision: number; root: string; plan: DurationPlan }>();
  const [cutTime, setCutTime] = useState(String(Math.floor(shot.durationMs / 2)));
  const [structural, setStructural] = useState<{ revision: number; root: string; plan: ReturnType<typeof planShotSplit>; label: string }>();
  const split = snapshot.project.shotSplitReceipts?.find(row => row.leftId === shot.id || row.rightId === shot.id);
  const [message, setMessage] = useState('');
  const [open, setOpen] = useState(false);
  const script = useContext(GenesisScriptContext);
  const isFinal = snapshot.project.shotFinals?.some(row => row.shotId === shot.id);
  const canEdit = !disabled && !isFinal;
  const stale = pending && (pending.revision !== snapshot.revision || pending.root !== snapshot.projectRoot);
  function perform(action: () => void) {
    try { setMessage(''); action(); }
    catch (error) { setMessage(error instanceof Error ? error.message : String(error)); }
  }
  return <details open={open} onToggle={event => setOpen(event.currentTarget.open)} className="shot-storyboard">
    <summary>动态分镜 · {shot.storyboard?.phase === 'formal' ? '正式画面' : '草稿'}</summary>
    {open && <>
      <fieldset disabled={!canEdit}>
        <legend>{shot.name}的分镜笔记</legend>
        <label>文字分镜<textarea maxLength={6000} value={notes.brief ?? ''} onChange={event => setNotes({ ...notes, brief: event.target.value })} /></label>
        <label>镜头意图<input maxLength={1000} value={notes.intent ?? ''} onChange={event => setNotes({ ...notes, intent: event.target.value })} /></label>
        <label>草图<select value={notes.sketchAssetId ?? ''} onChange={event => setNotes({ ...notes, sketchAssetId: event.target.value || undefined })}>
          <option value="">不指定草图</option>
          {images.map(asset => <option value={asset.id} key={asset.id}>{asset.name}</option>)}
        </select></label>
        <label>参考图<select multiple value={notes.referenceAssetIds ?? []} onChange={event => setNotes({
          ...notes, referenceAssetIds: Array.from(event.target.selectedOptions, item => item.value).slice(0, 12),
        })}>{images.map(asset => <option value={asset.id} key={asset.id}>{asset.name}</option>)}</select></label>
        <label>角色计划<input maxLength={2000} value={notes.castPlan ?? ''} onChange={event => setNotes({ ...notes, castPlan: event.target.value })} /></label>
        <label>动作计划<textarea maxLength={4000} value={notes.actionPlan ?? ''} onChange={event => setNotes({ ...notes, actionPlan: event.target.value })} /></label>
        <label>当前画面<select value={notes.phase} onChange={event => setNotes({ ...notes, phase: event.target.value === 'formal' ? 'formal' : 'rough' })}>
          <option value="rough">草图与占位</option><option value="formal">正式画面（保留分镜笔记）</option></select></label>
        <button type="button" onClick={() => perform(() => {
          editor.editProject(project => editStoryboard(project, shot.id, notes), '保存分镜笔记'); setMessage('已保存分镜。');
        })}>保存分镜</button>
      </fieldset>
      <p>{shot.dialogues.length} 条对白 · {shot.audioClips.length} 段声音 · {shot.durationMs}ms</p>
      <button type="button" disabled={disabled || !script} onClick={() => perform(() => {
        const project = storyboardPlayback(snapshot.project), first = project.shots[0];
        if (!first || !script?.preview(project, first.id, 'project')) throw new Error('请先关闭其他预览。');
      })}>连续带声试播</button>
      <fieldset disabled={disabled}>
        <legend>拆分或合并镜头</legend>
        {!split ? <><label>切点（毫秒）<input type="number" value={cutTime} onChange={event => { setStructural(undefined); setCutTime(event.target.value); }} /></label>
          <button type="button" onClick={() => perform(() => {
            setStructural({ revision: snapshot.revision, root: snapshot.projectRoot,
              plan: planShotSplit(snapshot.project, shot.id, Number(cutTime), crypto.randomUUID()), label: '拆分镜头与剪辑引用' });
          })}>预览拆分</button></> : <button type="button" onClick={() => perform(() => setStructural({
            revision: snapshot.revision, root: snapshot.projectRoot, plan: planShotMerge(snapshot.project, split.id), label: '合并镜头与剪辑引用',
          }))}>预览合并原拆分</button>}
        {structural && <>
          <ul>{structural.plan.references.map(row => <li key={`${row.sequenceId}/${row.occurrenceIds[0]}`}>{row.name}：{row.occurrenceIds.length} 次引用</li>)}
            {structural.plan.impacts.map(row => <li key={`${row.sequenceId}/${row.occurrenceId}`}>
              {row.title} · {row.sourceInMs}–{row.sourceOutMs}ms · {row.result === 'both' ? '拆成两段' : row.result === 'left' ? '留在左段' : '重定位到右段'}</li>)}
            {structural.plan.issues.map((issue, index) => <li key={index}>{issue}</li>)}</ul>
          <button type="button" disabled={!!structural.plan.issues.length || structural.revision !== snapshot.revision}
            onClick={() => perform(() => {
              if (editor.getSnapshot()?.revision !== structural.revision || editor.getSnapshot()?.projectRoot !== structural.root)
                throw new Error('工程已变化，请重新检查拆合影响。');
              editor.editProject(() => structural.plan.project, structural.label); setStructural(undefined);
            })}>确认（可一次撤销）</button>
          <button type="button" onClick={() => setStructural(undefined)}>取消</button>
        </>}
      </fieldset>
      <fieldset disabled={disabled}>
        <legend>批量调整时长</legend>
        {snapshot.project.shots.map(row => <label key={row.id}><input type="checkbox" checked={selected.includes(row.id)}
          onChange={event => {
            setPending(undefined);
            setSelected(event.target.checked ? [...selected, row.id].slice(0, 32) : selected.filter(id => id !== row.id));
          }} />{row.name}</label>)}
        <label>新时长（毫秒）<input type="number" min={1} value={ms} onChange={event => { setPending(undefined); setMs(event.target.value); }} /></label>
        <button type="button" disabled={!selected.length || !ms} onClick={() => perform(() => {
          setPending({ revision: snapshot.revision, root: snapshot.projectRoot, plan: planStoryboardDurations(snapshot.project,
            selected.map(shotId => ({ shotId, durationMs: Number(ms) }))) });
        })}>预览批量调整</button>
        {pending && <><ul>{pending.plan.rows.map(row => <li key={row.shotId}>
          {row.title}：{'message' in row ? row.message : `${row.previousMs} → ${row.durationMs}ms，保留 ${row.retainedCount} 项，恢复 ${row.restoredCount} 项`}
          {'beyond' in row && row.beyond?.length ? <ul>{row.beyond.map(item => <li key={item.id}><button type="button"
            onClick={() => shotStore.select(row.shotId)}>{item.kind} · {item.timeMs}ms</button></li>)}</ul> : null}
        </li>)}</ul>
        <button type="button" disabled={!!stale || pending.plan.project === snapshot.project} onClick={() => perform(() => {
          if (editor.getSnapshot()?.revision !== pending.revision || editor.getSnapshot()?.projectRoot !== pending.root)
            throw new Error('工程已变化，重新预览后再确认。');
          editor.editProject(() => pending.plan.project, '批量调整分镜时长');
          setPending(undefined);
        })}>确认调整（可一次撤销）</button></>}
      </fieldset>
      {message && <p role="status">{message}</p>}
    </>}
  </details>;
}
