import { useContext, useState } from 'react';
import { availableTemporaryTakes, planEditorialTakeAudition, type EditorialTakeAudition } from '../../../domain/services/EditorialSequenceService';
import { editorialClock, editorialSequence, editorialView } from '../../../domain/selectors/editorialClock';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { GenesisScriptContext } from './GenesisScriptContext';

export function EditorialTakeAuditionPanel({ snapshot, sequenceId, occurrenceId }: {
  snapshot: EditorProjectSnapshot; sequenceId: string; occurrenceId: string;
}) {
  const sequence = editorialSequence(snapshot.project, sequenceId);
  const occurrence = sequence?.occurrences.find(row => row.id === occurrenceId);
  const span = occurrence && editorialClock(editorialView(snapshot.project, sequenceId)).spans.find(row => row.occurrence?.id === occurrenceId);
  const takes = occurrence && availableTemporaryTakes(snapshot.project, occurrence) || [];
  const [chosen, setChosen] = useState<string[]>([]);
  const [reason, setReason] = useState('');
  const [start, setStart] = useState('');
  const [error, setError] = useState('');
  const preview = useContext(GenesisScriptContext);
  if (!preview || !span || sequence?.cameraCut || takes.length < 3) return null;
  const ids = chosen.filter(id => takes.some(take => take.id === id));
  const atMs = start === '' ? span.startMs : Number(start);
  return <details><summary>未决演法原速试映</summary>
    <p>保留保存原版；选择三个候选，在同一作品时钟看片听声。采纳仍用正式演法选择。</p>
    {takes.slice(0, 24).map(take => <label key={take.id}><input type="checkbox" checked={ids.includes(take.id)}
      disabled={!ids.includes(take.id) && ids.length >= 3} onChange={event => setChosen(old =>
        event.target.checked ? [...old.filter(id => takes.some(row => row.id === id)), take.id] : old.filter(id => id !== take.id))}/>{take.name}</label>)}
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
