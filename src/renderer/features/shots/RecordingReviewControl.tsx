import { useEffect, useRef, useState } from 'react';
import type { AudioAsset } from '../../../domain';
import type { GenesisScriptSource } from '../../../domain/models/genesisScriptSource';
import { RecordingReviewRowSchema } from '../../../domain/models/genesisScriptSource';
import { prepareRecordingDecision, recordingDecision, reviewDialogueRecording } from '../../shell/desktopAutomationRecordingReview';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { verifyCurrentAudioPins } from '../../shell/desktopAutomationDialogueSplice';
import { inspectDialogueAlignment } from '../../../shared/dialogue-alignment';
import { localDialogueFailure } from '../../../shared/local-dialogue-timing';
import { AssetAudioPreview } from '../assets/AssetAudioPreview';

const REVIEW_STATUS: Record<string, string> = {
  'may-review-for-adoption': '语义不变，可人工采纳', 'keep-script': '忠实或已保护原稿',
  'different-speaker': '说话人不一致', 'meaning-changed': '含义改变', 'missing': '整句遗漏',
  'speaker-unverified': '说话人待确认', 'meaning-unverified': '含义或改编权限待确认',
  'outside-shot': '录音范围超出镜头', 'same-text': '实录与原稿一致', 'unknown-target': '无法找到原稿句', 'extra': '额外录音', 'no-input': '没有录音',
};

export function RecordingReviewControl({ snapshot, source, disabled }: {
  snapshot: EditorProjectSnapshot; source: GenesisScriptSource; disabled: boolean;
}) {
  const [shotId, setShotId] = useState('');
  const [dialogueId, setDialogueId] = useState('');
  const [assetId, setAssetId] = useState('');
  const [episodeStart, setEpisodeStart] = useState('0');
  const [srt, setSrt] = useState('');
  const [heardText, setHeardText] = useState('');
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [speaker, setSpeaker] = useState('');
  const [meaning, setMeaning] = useState('uncertain');
  const [basis, setBasis] = useState('');
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [audition, setAudition] = useState(false);
  const [auditionOpened, setAuditionOpened] = useState(false);
  const [attested, setAttested] = useState(false);
  const [preview, setPreview] = useState<{ snapshot: EditorProjectSnapshot; input: Parameters<typeof prepareRecordingDecision>[1] }>();
  const request = useRef<string | undefined>(undefined);
  const localRequest = useRef<string | undefined>(undefined);
  const [recognizing, setRecognizing] = useState(false);
  const instance = editorProjectStore.getProjectInstanceId();
  const selected = source.shots.find(row => row.shotId === shotId);
  const assets = snapshot.project.assets.filter((row): row is AudioAsset => row.kind === 'audio' && !!row.sha256 && !!row.durationMs);
  const asset = assets.find(row => row.id === assetId);
  const receipt = recordingDecision(snapshot.project, source.id, shotId, dialogueId);
  const cancelRequest = () => {
    const id = request.current;
    request.current = undefined;
    if (id && id === localRequest.current) {
      localRequest.current = undefined;
      void window.pandaStage?.assets?.recognizeDialogue?.({ kind: 'cancel', requestId: id }).catch(() => undefined);
    } else if (id) {
      void window.pandaStage?.assets?.cancelMouthPoseAnalysis?.(id)?.catch(() => undefined);
    }
  };
  const invalidate = () => {
    cancelRequest(); setBusy(false); setRecognizing(false);
    setPreview(undefined); setAudition(false); setAuditionOpened(false); setAttested(false); setError('');
  };
  useEffect(() => { setBusy(false); setRecognizing(false); return cancelRequest; }, [snapshot, disabled, instance]);
  const ready = preview?.snapshot === snapshot ? preview : undefined;
  let review: ReturnType<typeof reviewDialogueRecording>['rows'][number] | undefined;
  if (ready) review = reviewDialogueRecording(snapshot.project, { ...ready.input, rows: [ready.input.row] }).rows[0];
  async function suggestTime() {
    if (disabled || busy || request.current || editorProjectStore.getSnapshot() !== snapshot || instance === null) return;
    invalidate();
    const id = crypto.randomUUID(); request.current = id; setBusy(true);
    const live = () => request.current === id && editorProjectStore.getSnapshot() === snapshot && editorProjectStore.getProjectInstanceId() === instance;
    try {
      const dialogue = selected?.dialogues.find(row => row.dialogueId === dialogueId);
      if (!dialogue || !asset?.sha256 || srt.length > 128_000) throw Error('先选择原稿对白和录音。');
      const offset = episodeStart.trim() ? Number(episodeStart) : NaN;
      if (!Number.isSafeInteger(offset) || offset < 0) throw Error('请输入录音整集起点。');
      if (!srt.trim()) { setRecognizing(true); localRequest.current = id; }
      const local = srt.trim() ? undefined : await window.pandaStage.assets.recognizeDialogue({
        kind: 'recognize', requestId: id, projectRoot: snapshot.projectRoot, projectId: snapshot.project.id,
        revision: snapshot.revision, instanceId: instance, assetId: asset.id, sha256: asset.sha256,
        shotId, recordingEpisodeStartMs: offset,
      });
      if (!live()) return;
      if (local && local.status !== 'recognized') throw Error(localDialogueFailure[local.status]);
      const result = inspectDialogueAlignment(snapshot.project, {
        shotId, scriptSourceId: source.id, recordingAssetId: asset.id,
        recordingEpisodeStartMs: offset, lines: [{ ordinal: 1, dialogueId, text: dialogue.text }],
        timing: local ? { kind: 'local-asr' } : { kind: 'srt', text: srt },
      }, local);
      const candidate = result.rows[0]?.recordingReviewCandidate?.row.heard;
      if (!candidate) throw Error('未找到唯一完整且未确认的精确文本时间范围，保留手工校对。');
      await verifyCurrentAudioPins(snapshot, [{ assetId: asset.id, sha256: asset.sha256 }], window.pandaStage.assets, live);
      if (!live()) return;
      setHeardText(candidate.text); setStart(String(candidate.sourceStartMs)); setEnd(String(candidate.sourceEndMs));
      setSpeaker(''); setMeaning('uncertain'); setBasis(''); setMissing(false);
    } catch (failure) { if (live()) setError(failure instanceof Error ? failure.message : '未生成时间候选。'); }
    finally {
      if (request.current === id) {
        request.current = localRequest.current = undefined; setBusy(false); setRecognizing(false);
      }
    }
  }
  function inspect() {
    try {
      const milliseconds = (value: string) => value.trim() ? Number(value) : NaN;
      const row = RecordingReviewRowSchema.parse({ rowId: dialogueId, dialogueId, heard: missing ? undefined : {
        text: heardText, sourceStartMs: milliseconds(start), sourceEndMs: milliseconds(end),
        speaker: speaker === 'narrator' ? { kind: 'narrator' } : speaker ? { kind: 'character', characterId: speaker } : { kind: 'unknown' },
        judgment: basis.trim() ? { meaning, basis } : undefined,
      } });
      const recordingEpisodeStartMs = milliseconds(episodeStart);
      if (!Number.isSafeInteger(recordingEpisodeStartMs) || recordingEpisodeStartMs < 0) throw new Error('请输入录音整集起点。');
      const input = { scriptSourceId: source.id, shotId, recordingAssetId: assetId, recordingEpisodeStartMs, row, decision: 'accept' as const };
      reviewDialogueRecording(snapshot.project, { ...input, rows: [row] });
      setPreview({ snapshot, input }); setAudition(false); setAuditionOpened(false); setAttested(false); setError('');
    } catch (failure) { invalidate(); setError(failure instanceof Error ? failure.message : '逐句核对失败。'); }
  }
  async function decide(decision: 'accept' | 'decline' | 'withdraw') {
    const input = decision === 'withdraw' && receipt ? { scriptSourceId: source.id, shotId, recordingAssetId: receipt.recordingAssetId,
      recordingEpisodeStartMs: receipt.recordingEpisodeStartMs, row: receipt.row } : ready?.input;
    if (!input || decision === 'accept' && (!attested || !review?.auditionKey) || disabled || busy || request.current || editorProjectStore.getSnapshot() !== snapshot || instance === null) return;
    const id = crypto.randomUUID(); request.current = id; setBusy(true); setError(''); setAudition(false);
    const live = () => request.current === id && editorProjectStore.getSnapshot() === snapshot && editorProjectStore.getProjectInstanceId() === instance;
    try {
      editorProjectStore.assertProjectOperationIdle();
      const result = await prepareRecordingDecision(snapshot, { ...input, decision, ...(decision === 'accept' && { auditionKey: review?.auditionKey }) }, window.pandaStage.assets, live, id);
      if (!live()) return;
      editorProjectStore.updateProject(result.project, '逐句录音校对');
      setPreview(undefined);
    } catch (failure) { if (live()) setError(failure instanceof Error ? failure.message : '未更改工程。'); }
    finally { if (request.current === id) { request.current = undefined; setBusy(false); } }
  }
  const frozen = disabled || busy;
  return <details><summary>按实录逐句校对</summary>
    <label>镜头<select value={shotId} disabled={frozen} onChange={event => { setShotId(event.target.value); setDialogueId(''); invalidate(); }}>
      <option value="">选择镜头</option>{source.shots.map(row => <option key={row.shotId} value={row.shotId}>{row.name}</option>)}
    </select></label>
    <label>原稿对白<select value={dialogueId} disabled={frozen} onChange={event => { setDialogueId(event.target.value); setHeardText(''); setStart(''); setEnd(''); setSpeaker(''); setMeaning('uncertain'); setBasis(''); setMissing(false); invalidate(); }}>
      <option value="">选择原稿句</option>{selected?.dialogues.map((row, i) => <option key={row.dialogueId} value={row.dialogueId}>{i + 1} · {row.text} · {row.speakerType === 'narrator' ? '旁白' : snapshot.project.characters.find(role => role.id === row.characterId)?.name ?? '未知'}</option>)}
    </select></label>
    {receipt && <p>本句上次选择：{receipt.decision === 'accepted' ? '采纳' : receipt.decision === 'declined' ? '退回' : '已撤回'} · {receipt.row.heard?.text ?? '遗漏'}
      {receipt.decision === 'accepted' && <button type="button" disabled={frozen} onClick={() => void decide('withdraw')}>撤回本句采纳</button>}</p>}
    <label>原录音<select value={assetId} disabled={frozen} onChange={event => { setAssetId(event.target.value); invalidate(); }}>
      <option value="">选择已导入音轨</option>{assets.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
    </select></label>
    <label>录音整集起点（ms）<input type="number" min={0} value={episodeStart} disabled={frozen} onChange={event => { setEpisodeStart(event.target.value); invalidate(); }} /></label>
    <label>可选 SRT 时间表<textarea value={srt} maxLength={128_000} disabled={frozen} onChange={event => { setSrt(event.target.value); invalidate(); }} /></label>
    {recognizing ? <button type="button" onClick={invalidate}>取消识别</button> :
      <button type="button" disabled={frozen || !dialogueId || !assetId || receipt?.decision === 'accepted'}
        onClick={() => void suggestTime()}>{srt.trim() ? '提取本句时间候选（需试听确认）' : '本机识别本句'}</button>}
    <label><input type="checkbox" checked={missing} disabled={frozen} onChange={event => { setMissing(event.target.checked); invalidate(); }} />整句遗漏</label>
    {!missing && <>
      <label>实录文本<input value={heardText} disabled={frozen} onChange={event => { setHeardText(event.target.value); invalidate(); }} /></label>
      <label>录音源起点（ms）<input type="number" min={0} value={start} disabled={frozen} onChange={event => { setStart(event.target.value); invalidate(); }} /></label>
      <label>录音源终点（ms）<input type="number" min={0} value={end} disabled={frozen} onChange={event => { setEnd(event.target.value); invalidate(); }} /></label>
      <label>实录说话人<select value={speaker} disabled={frozen} onChange={event => { setSpeaker(event.target.value); invalidate(); }}>
        <option value="">未知</option><option value="narrator">旁白</option>{snapshot.project.characters.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
      </select></label>
      <label>导演语义判断<select value={meaning} disabled={frozen} onChange={event => { setMeaning(event.target.value); invalidate(); }}>
        <option value="uncertain">不确定</option><option value="unchanged">语义不变</option><option value="changed">已经改意</option>
      </select></label>
      <label>判断依据<input value={basis} maxLength={300} disabled={frozen} onChange={event => { setBasis(event.target.value); invalidate(); }} /></label>
    </>}
    <button type="button" disabled={frozen || !dialogueId || !assetId} onClick={inspect}>核对本句</button>
    {review && <div><p>原稿：{review.script?.text} · 实录：{review.heard?.text ?? '遗漏'}</p>
      <p>{REVIEW_STATUS[review.status] ?? '保留原稿，待核对'}</p>
      {review.heard && <p>实录范围 {review.heard.sourceStartMs}–{review.heard.sourceEndMs} ms · 判断依据：{review.heard.judgment?.basis ?? '未提供'}</p>}
      {review.recordingRange && review.heard && asset?.sha256 && <>
        <button type="button" disabled={frozen} onClick={() => { setAudition(true); setAuditionOpened(true); }}>试听原录音该句</button>
        {audition && <AssetAudioPreview projectRoot={snapshot.projectRoot} assetId={asset.id} sha256={asset.sha256} name={asset.name}
          startMs={review.heard.sourceStartMs} endMs={review.heard.sourceEndMs} onClose={() => setAudition(false)} />}
      </>}
      {review.auditionKey && (review.status === 'may-review-for-adoption' || review.mayConfirmTiming) && <label><input type="checkbox" checked={attested} disabled={frozen || !auditionOpened} onChange={event => setAttested(event.target.checked)} />已试听核对本句原录音及范围</label>}
      <button type="button" disabled={frozen || !attested || (review.status !== 'may-review-for-adoption' && !review.mayConfirmTiming) || receipt?.decision === 'accepted'} onClick={() => void decide('accept')}>采纳实录</button>
      <button type="button" disabled={frozen || receipt?.decision === 'accepted'} onClick={() => void decide('decline')}>退回，保留原稿和录音证据</button>
    </div>}
    {error && <p role="alert">{error}</p>}
  </details>;
}
