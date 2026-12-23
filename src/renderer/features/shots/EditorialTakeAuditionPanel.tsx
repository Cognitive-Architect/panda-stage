import { useContext, useState } from 'react';
import { availableTemporaryTakes, planEditorialTakeAudition, type EditorialTakeAudition } from '../../../domain/services/EditorialSequenceService';
import { editorialClock, editorialSequence, editorialView } from '../../../domain/selectors/editorialClock';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { GenesisScriptContext } from './GenesisScriptContext';

const TAKE_PAGE_SIZE = 24;
type Props = { snapshot: EditorProjectSnapshot; sequenceId: string; occurrenceId: string };

export function EditorialTakeAuditionPanel(props: Props) {
  const { snapshot, sequenceId, occurrenceId } = props;
  const occurrence = editorialSequence(snapshot.project, sequenceId)?.occurrences.find(row => row.id === occurrenceId);
  // An explicit comparison choice belongs to this project instance and occurrence.
  const scope = JSON.stringify([editorProjectStore.getProjectInstanceId(), snapshot.project.id, snapshot.projectRoot,
    sequenceId, occurrenceId, occurrence?.shotId]);
  return <ScopedEditorialTakeAuditionPanel key={scope} {...props} />;
}

function ScopedEditorialTakeAuditionPanel({ snapshot, sequenceId, occurrenceId }: Props) {
  const sequence = editorialSequence(snapshot.project, sequenceId);
  const occurrence = sequence?.occurrences.find(row => row.id === occurrenceId);
  const span = occurrence && editorialClock(editorialView(snapshot.project, sequenceId)).spans.find(row => row.occurrence?.id === occurrenceId);
  const takes = occurrence && availableTemporaryTakes(snapshot.project, occurrence) || [];
  const [chosen, setChosen] = useState<string[]>([]);
  const [page, setPage] = useState(0);
  const [reason, setReason] = useState('');
  const [start, setStart] = useState('');
  const [error, setError] = useState('');
  const preview = useContext(GenesisScriptContext);
  if (!preview || !span || sequence?.cameraCut || takes.length < 3) return null;
  const eligibleIds = new Set(takes.map(take => take.id));
  const ids = chosen.filter(id => eligibleIds.has(id));
  const pageCount = Math.ceil(takes.length / TAKE_PAGE_SIZE);
  const currentPage = Math.min(page, pageCount - 1);
  const visibleTakes = takes.slice(currentPage * TAKE_PAGE_SIZE, (currentPage + 1) * TAKE_PAGE_SIZE);
  const atMs = start === '' ? span.startMs : Number(start);
  return <details><summary>未决演法原速试映</summary>
    <p>保留保存原版；选择三个候选，在同一作品时钟看片听声。采纳仍用正式演法选择。</p>
    {visibleTakes.map(take => <label key={take.id}><input type="checkbox" checked={ids.includes(take.id)}
      disabled={!ids.includes(take.id) && ids.length >= 3} onChange={event => {
        const checked = event.currentTarget.checked;
        setChosen(old => {
          const retained = old.filter(id => eligibleIds.has(id));
          if (!checked) return retained.filter(id => id !== take.id);
          return retained.length < 3 && !retained.includes(take.id) ? [...retained, take.id] : retained;
        });
      }}/>{take.name}</label>)}
    {pageCount > 1 && <div>
      <button type="button" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>上一页</button>
      <span>{currentPage + 1} / {pageCount} · 已选 {ids.length}/3</span>
      <button type="button" disabled={currentPage + 1 >= pageCount} onClick={() => setPage(currentPage + 1)}>下一页</button>
      {!!ids.length && <p>已选：{ids.map(id => takes.find(take => take.id === id)?.name).join('、')}</p>}
    </div>}
    <label>共同起点（作品毫秒）<input type="number" min={span.startMs} max={span.endMs - 1} value={start === '' ? span.startMs : start}
      onChange={event => setStart(event.target.value)} /></label>
    <label>未决原因<input value={reason} maxLength={180} onChange={event => setReason(event.target.value)}/></label>
    <button type="button" disabled={ids.length !== 3 || !reason.trim() || !Number.isSafeInteger(atMs)} onClick={() => {
      try {
        if (editorProjectStore.getSnapshot() !== snapshot) throw Error('工程已变化，请重新选择。');
        const request: EditorialTakeAudition = { sequenceId, occurrenceId, takeIds: ids as EditorialTakeAudition['takeIds'], atMs, reason: reason.trim() };
        const plan = planEditorialTakeAudition(snapshot.project, request);
        if (!preview.preview(plan.variants[0]!.project, plan.shotId, 'project', { width: snapshot.project.width,
          height: snapshot.project.height, fit: 'contain', startTimeMs: atMs, startPaused: true, readOnlySource: snapshot.project, takeAudition: request }))
          throw Error('未能打开此试映，请关闭其他预览后再试。');
        setError('');
      } catch (failure) { setError(failure instanceof Error ? failure.message : '试映不可用。'); }
    }}>打开原版及三个候选</button>
    {error && <p role="alert">{error}</p>}
  </details>;
}
