import { EditorialOccurrenceSound } from './EditorialOccurrenceSound';
import { useContext, useState } from 'react';
import type { EditorialSequence } from '../../../domain/models/editorialSequence';
import { planEditorialCueRetime, withdrawEditorialCueRetime } from '../../../domain/services/EditorialCueRetimeService';
import { editorialClock, editorialView } from '../../../domain/selectors/editorialClock';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { Button } from '../../ui';
import { GenesisScriptContext } from './GenesisScriptContext';

export function EditorialCueRetimePanel({ snapshot, sequence, disabled }: {
  snapshot: EditorProjectSnapshot; sequence: EditorialSequence; disabled: boolean;
}) {
  const [occurrenceId, setOccurrenceId] = useState('');
  const [cueId, setCueId] = useState('');
  const [delta, setDelta] = useState('2');
  const [draft, setDraft] = useState<{ snapshot: EditorProjectSnapshot; plan: ReturnType<typeof planEditorialCueRetime> }>();
  const [notice, setNotice] = useState('');
  const bridge = useContext(GenesisScriptContext);
  const spans = editorialClock(editorialView(snapshot.project, sequence.id)).spans;
  const span = spans.find(row => row.occurrence?.id === occurrenceId);
  const selected = span?.occurrence?.cueRetimeSelection;
  const current = draft?.snapshot === snapshot ? draft.plan : undefined;
  function run(action: () => void) {
    try { if (editorProjectStore.getSnapshot() !== snapshot) throw Error('工程已变化，请重新核对。');
      action(); setNotice('');
    } catch (cause) { setNotice(cause instanceof Error ? cause.message : '无法核对本次出镜。'); }
  }
  const clear = () => { setDraft(undefined); setNotice(''); };
  return <details>
    <summary>指定出镜接点改时</summary>
    <label>指定出镜<select value={occurrenceId} disabled={disabled} onChange={event => { setOccurrenceId(event.target.value); setCueId(''); clear(); }}>
      <option value="">请选择实际出镜</option>
      {spans.map(row => <option key={row.occurrence?.id} value={row.occurrence?.id}>第 {row.index+1} 段 · {row.shot.name} · {row.rate}× · {row.startMs} ms</option>)}
    </select></label>
    {span && <>
      <label>接点<select value={cueId} disabled={disabled} onChange={event => { setCueId(event.target.value); clear(); }}>
        <option value="">请选择原生接点</option>
        {span.shot.effectCues?.map(row => <option key={row.id} value={row.id}>{row.name} · {row.lastDriverMs} ms</option>)}
      </select></label>
      <label>成片帧偏移<input type="number" min={-240} max={240} value={delta} disabled={disabled}
        onChange={event => { setDelta(event.target.value); clear(); }}/></label>
      <Button disabled={disabled || !cueId || !Number(delta)} onClick={() => run(() => {
        setDraft(undefined); setDraft({ snapshot, plan: planEditorialCueRetime(snapshot.project, { sequenceId: sequence.id, occurrenceId, cueId, deltaFrames: Number(delta) }) });
      })}>核对仅此出镜的改时</Button>
      {current && <>
        <p>成片 F{current.receipt.fromFrame} → F{current.receipt.toFrame} · 源时间 {current.receipt.fromMs} → {current.receipt.toMs} ms</p>
        <ul>{[...current.receipt.following.map(item=>({...item, mode:'随动'})), ...current.receipt.fixed.map(item=>({...item, mode:'固定'}))].map((item,index)=>
          <li key={index}>{item.label} · {item.mode} · {item.beforeMs ?? '—'} → {item.afterMs ?? '—'} ms</li>)}</ul>
        {bridge && <>{(['original','candidate'] as const).map(mode => <Button key={mode} disabled={disabled} variant="secondary" onClick={() => run(() => {
          const view=editorialView(mode==='candidate'?current.project:snapshot.project,sequence.id);
          if (!bridge.preview(view,span.shot.id,'project',{width:view.width,height:view.height,fit:'contain',
            startTimeMs:Math.max(0,Math.min(current.receipt.fromFrame,current.receipt.toFrame)*1000/current.receipt.fps-600)})) throw Error('请先关闭其他预览。');
        })}>{mode==='original'?'试播原出镜':'试播改时出镜'}</Button>)}</>}
        <Button disabled={disabled} onClick={() => run(() => { editorProjectStore.editProject(() => current.project, '仅对所选出镜改时'); clear(); })}>仅采纳此出镜</Button>
        <Button disabled={disabled} variant="secondary" onClick={clear}>取消改时</Button>
      </>}
      {selected && span.occurrence?.takeId === selected.takeId && <Button disabled={disabled} variant="secondary" onClick={() => run(() => {
        editorProjectStore.editProject(project => withdrawEditorialCueRetime(project,sequence.id,occurrenceId,selected.takeId),'仅撤回此出镜改时'); clear();
      })}>仅撤回本次出镜改时</Button>}
      <EditorialOccurrenceSound key={occurrenceId} snapshot={snapshot} span={span} sequenceId={sequence.id} disabled={disabled} previewOpen={bridge?.previewOpen} />
    </>}
    {notice && <p role="alert">{notice}</p>}
  </details>;
}
