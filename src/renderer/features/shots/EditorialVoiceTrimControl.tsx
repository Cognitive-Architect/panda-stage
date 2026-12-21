import { useState, type FormEvent } from 'react';
import type { EditorialSequence, EditorialVoiceGuard } from '../../../domain/models/editorialSequence';
import type { editorialClock } from '../../../domain/selectors/editorialClock';
import { replaceEditorialOccurrences } from '../../../domain/services/EditorialSequenceService';
import { assertEditorialVoicePreserved, crosscutVoiceTrimImpact } from '../../../domain/services/EditorialVoiceGuard';
import { useConfirmDialog, type ConfirmDialogOptions } from '../../ui';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';

export function voiceTrimConfirmation(title: string, message: string): ConfirmDialogOptions {
  return { title, description: <span style={{ whiteSpace: 'pre-line' }}>{message}</span>,
    confirmLabel: '接受裁切', cancelLabel: '保留原剪法', danger: true };
}

type Trim = {
  snapshot: EditorProjectSnapshot;
  instanceId: number;
  targetId: string;
  sourceIn: string;
  sourceOut: string;
  occurrenceId: string;
  dialogueId: string;
  subtitleCueId: string;
};

export function EditorialVoiceTrimControl({ snapshot, sequence, clock, disabled }: {
  snapshot: EditorProjectSnapshot;
  sequence: EditorialSequence;
  clock: ReturnType<typeof editorialClock>;
  disabled: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const [draft, setDraft] = useState<Trim>();
  const [error, setError] = useState('');
  const { requestConfirm, confirmDialog } = useConfirmDialog();
  const stale = draft && (draft.snapshot !== snapshot || draft.instanceId !== editorProjectStore.getProjectInstanceId());
  const spans = expanded ? clock.spans.filter(span => span.occurrence && !span.occurrence.exchange?.gap) : [];
  const target = spans.find(span => span.occurrence?.id === draft?.targetId);
  const source = spans.find(span => span.occurrence?.id === draft?.occurrenceId && !span.reverse && span.rate === 1);
  const lines = source?.shot.dialogues.filter(line => line.audioClipId && !line.voiceSplice);
  const line = lines?.find(row => row.id === draft?.dialogueId);
  const captionRequired = sequence.subtitleCues !== undefined && !!line && !line.subtitleHidden;
  const captionId = draft?.subtitleCueId;
  const ready = !disabled && !stale && !!draft && !!target && !!source && !!line?.audioClipId &&
    (!captionRequired || !!captionId) && (!captionId || !!sequence.subtitleCues?.some(row => row.id === captionId));
  const label = (span: typeof spans[number]) => `第 ${span.index + 1} 次出镜 · ${span.shot.name}`;

  const chooseTarget = (id: string) => {
    const selected = spans.find(span => span.occurrence?.id === id);
    const instanceId = editorProjectStore.getProjectInstanceId();
    if (disabled || stale || instanceId === null || editorProjectStore.getSnapshot() !== snapshot) return;
    setError('');
    setDraft(selected ? { ...(draft ?? { snapshot, instanceId, occurrenceId: '', dialogueId: '', subtitleCueId: '' }),
      targetId: id, sourceIn: String(selected.sourceInMs), sourceOut: String(selected.sourceOutMs) } : undefined);
  };
  const change = (patch: Partial<Trim>) => {
    setError('');
    setDraft(current => current && { ...current, ...patch });
  };
  const clear = () => { setDraft(undefined); setError(''); };
  const apply = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!ready || !draft || !target?.occurrence || !source?.occurrence || !line?.audioClipId) return;
    const sourceInMs = Number(draft.sourceIn), sourceOutMs = Number(draft.sourceOut);
    if (!draft.sourceIn.trim() || !draft.sourceOut.trim() || !Number.isSafeInteger(sourceInMs) ||
        !Number.isSafeInteger(sourceOutMs) || sourceInMs < 0 || sourceOutMs <= sourceInMs) {
      setError('请输入有效的源入点和出点。'); return;
    }
    if (sourceInMs === target.sourceInMs && sourceOutMs === target.sourceOutMs) { setError(''); return; }
    const selection: EditorialVoiceGuard = { occurrenceId: source.occurrence.id, dialogueId: line.id, clipId: line.audioClipId,
      ...(captionId && { subtitleCueId: captionId }) };
    try {
      const before = draft.snapshot.project;
      const proposed = replaceEditorialOccurrences(before, sequence.id,
        sequence.occurrences.map(row => row.id === draft.targetId ? { ...row, sourceInMs, sourceOutMs } : row));
      assertEditorialVoicePreserved(before, proposed, sequence.id, selection);
      const impact = crosscutVoiceTrimImpact(before, proposed, sequence.id);
      if (impact && !impact.canAccept) { setError(impact.message); return; }
      if (impact && !await requestConfirm(voiceTrimConfirmation('裁切其他跨镜原声？', impact.message))) return;
      editorProjectStore.editProject(() => proposed, {
        label: '保护原声改切',
        guard: { snapshot: draft.snapshot, projectInstanceId: draft.instanceId, onStale: () => new Error('工程已变化；请重新选择本次改切。') },
        beforeCommit: (current, proposed) => { assertEditorialVoicePreserved(current, proposed, sequence.id, selection); },
      });
      clear();
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };

  return <><details onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>本次改切保护原声／字幕</summary>
    {expanded && (stale ? <>
      <p role="alert">工程已变化；请重新选择本次改切。</p>
      <button type="button" disabled={disabled} onClick={clear}>重新选择</button>
    </> : <form onSubmit={apply}>
      <label>改切哪次出镜<select value={draft?.targetId ?? ''} disabled={disabled} onChange={event => chooseTarget(event.currentTarget.value)}>
        <option value="">选择出镜</option>
        {spans.map(span => <option key={span.occurrence!.id} value={span.occurrence!.id}>{label(span)}</option>)}
      </select></label>
      {draft && target && <>
        <label>改切源入点（毫秒）<input type="number" min={0} max={target.shot.durationMs} value={draft.sourceIn}
          onChange={event => change({ sourceIn: event.currentTarget.value })} /></label>
        <label>改切源出点（毫秒）<input type="number" min={1} max={target.shot.durationMs} value={draft.sourceOut}
          onChange={event => change({ sourceOut: event.currentTarget.value })} /></label>
        <label>保留哪次出镜的原声<select value={draft.occurrenceId}
          onChange={event => change({ occurrenceId: event.currentTarget.value, dialogueId: '', subtitleCueId: '' })}>
          <option value="">选择出镜</option>
          {spans.filter(span => !span.reverse && span.rate === 1 && span.shot.dialogues.some(row => row.audioClipId && !row.voiceSplice))
            .map(span => <option key={span.occurrence!.id} value={span.occurrence!.id}>{label(span)}</option>)}
        </select></label>
        {source && <label>保留哪句对白<select value={draft.dialogueId}
          onChange={event => change({ dialogueId: event.currentTarget.value, subtitleCueId: '' })}>
          <option value="">选择对白</option>
          {lines?.map(row => <option key={row.id} value={row.id}>{row.text}</option>)}
        </select></label>}
        {line && sequence.subtitleCues !== undefined && <label>保留哪条作品字幕<select value={draft.subtitleCueId}
          onChange={event => change({ subtitleCueId: event.currentTarget.value })}>
          <option value="">{captionRequired ? '选择对应字幕' : '此对白隐藏字幕，只保留原声'}</option>
          {sequence.subtitleCues.map(row => <option key={row.id} value={row.id}>{row.startMs}ms · {row.text}</option>)}
        </select></label>}
        {error && <p role="alert">{error}</p>}
        <button type="submit" disabled={!ready}>保留原声并改切</button>
        <button type="button" onClick={clear}>取消改切</button>
      </>}
    </form>)}
  </details>{confirmDialog}</>;
}
