import { planMuseCausalShorten, applyMuseCausalShorten, withdrawMuseCausalShorten } from '../../../domain/scene/museCausalCut';
import { useState } from 'react';
import { MuseCausalReviewSchema, MusePropRevisionReviewSchema } from '../../../domain/models/museAdaptation';
import type { GenesisScriptSource } from '../../../domain/models/genesisScriptSource';
import { previewMuseCausalReview, previewMusePropRevision } from '../../../domain/scene/museAdaptation';
import { editorialClock, editorialView } from '../../../domain/selectors/editorialClock';
import type { EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';
import { scenePreviewStore } from '../../stores/scenePreviewStore';
import { timelineUiStore } from '../timeline/timelineUiStore';
import { Button } from '../../ui';

/** Existing source evidence panel; author supplies stable native IDs rather than
 * making a name-based binding. No structural edits are made in this control. */
export function MuseCausalReviewControl({ snapshot, source, disabled }: {
  snapshot: EditorProjectSnapshot; source: GenesisScriptSource; disabled: boolean;
}) {
  const [input, setInput] = useState('');
  const [error, setError] = useState('');
  const [out, setOut] = useState('');
  const [propInput, setPropInput] = useState('');
  const [propPreview, setPropPreview] = useState<{ snapshot: EditorProjectSnapshot; report: ReturnType<typeof previewMusePropRevision> }>();
  const [cut, setCut] = useState<{ snapshot: EditorProjectSnapshot; input: string; out: string;
    receipt: ReturnType<typeof planMuseCausalShorten>['receipt'] }>();
  const [preview, setPreview] = useState<{ snapshot: EditorProjectSnapshot; input: string;
    report: ReturnType<typeof previewMuseCausalReview> }>();
  const live = preview?.snapshot === snapshot && preview.input === input;
  if (!source.adaptation?.clues.length || !snapshot.project.editorialSequences?.length) return null;
  return <details><summary>明确原著因果与出镜影响</summary>
    <p>当前依据版本：{source.adaptation.version}。选择已保存依据的 cueIndex、实际出镜与原生对象 ID；不猜测因果。</p>
    <details><summary>当前可选出镜与依据编号</summary>
      {source.adaptation.clues.map(clue => <p key={clue.key}>{clue.key}: {clue.cues.map((cue, i) => i + ' · ' + cue.channel + ' @' + cue.atMs).join(' / ')}</p>)}
      {snapshot.project.editorialSequences.map(sequence => <div key={sequence.id}>{sequence.name} · {sequence.id}
        {editorialClock(editorialView(snapshot.project, sequence.id)).spans.map(span => <details key={span.occurrence?.id}>
          <summary>{span.shot.name} · {span.occurrence?.id}</summary>
          <p>镜头 {span.shot.id}；演法 {span.occurrence?.takeId ?? snapshot.project.shotTakes?.find(row => row.shotId === span.shot.id)?.activeId ?? 'null'}</p>
          <ul>{span.shot.layers.filter(row => source.shots.find(shot => shot.shotId === span.shot.id)?.layerIds.includes(row.id)).map(row => <li key={row.id}>画面 · {row.name} · {row.id}</li>)}
            {span.shot.dialogues.filter(row => source.adaptationBindings?.some(binding => binding.shotId === span.shot.id && binding.dialogueId === row.id)).map(row => <li key={row.id}>对白/旁白 · {row.text} · {row.id}</li>)}
            {span.shot.audioClips.map(row => <li key={row.id}>声音 · {row.role} · {row.id}</li>)}
            {sequence.subtitleCues?.map(row => <li key={row.id}>字幕 · {row.text} · {row.id}</li>)}</ul>
        </details>)}
      </div>)}
    </details>
    <label>作者明确因果选择 JSON<textarea placeholder={'{"sourceVersion":"' + source.adaptation.version + '","sequenceId":"…","affectedOccurrenceIds":["…"],"operation":"delete-scene","bindings":[{"clueKey":"…","cueIndex":0,"occurrenceId":"…","shotId":"…","takeId":null,"targetId":"…","role":"knowledge","mustKeep":true,"reason":"…"}]}'} value={input} disabled={disabled} maxLength={75000}
      onChange={event => { setInput(event.target.value); setPreview(undefined); setError(''); }} /></label>
    <Button variant="secondary" disabled={disabled || !input.trim()} onClick={() => {
      try {
        const request = MuseCausalReviewSchema.parse(JSON.parse(input));
        setPreview({ snapshot, input, report: previewMuseCausalReview(snapshot.project, source, request) }); setError('');
      } catch (failure) { setPreview(undefined); setError(failure instanceof Error ? failure.message : '无法定位所选依据。'); }
    }}>比较迁移、缩短、保留</Button>
    {source.causalCuts?.map(receipt => <Button key={receipt.request.operationId} variant="secondary" disabled={disabled}
      onClick={() => {
        try {
          if (editorProjectStore.getSnapshot() !== snapshot) throw Error('工程已变化。');
          editorProjectStore.editProject(() => withdrawMuseCausalShorten(snapshot.project, source.id, receipt.request.operationId), '撤回原著因果缩短');
          setError('');
        } catch (failure) { setError(failure instanceof Error ? failure.message : '无法撤回。'); }
      }}>撤回{receipt.request.removeOccurrence ? '删场' : '缩短'} {receipt.request.review.affectedOccurrenceIds[0]}</Button>)}
    <details><summary>原著修订与道具候选</summary>
      <label>明确版本与道具选择 JSON<textarea value={propInput} disabled={disabled} maxLength={75000}
        placeholder='{"causalReview":{...},"compare":{...},"occurrenceId":"…","targetId":"…","sourceAssetId":"…","replacementAssetId":"…"}'
        onChange={event => { setPropInput(event.target.value); setPropPreview(undefined); }} /></label>
      <Button variant="secondary" disabled={disabled || !propInput.trim()} onClick={() => {
        try {
          const request = MusePropRevisionReviewSchema.parse(JSON.parse(propInput));
          setPropPreview({ snapshot, report: previewMusePropRevision(snapshot.project, source, request) }); setError('');
        } catch (failure) { setPropPreview(undefined); setError(failure instanceof Error ? failure.message : '无法定位候选。'); }
      }}>比较道具修订</Button>
      {propPreview?.snapshot === snapshot && <p>{propPreview.report.status === 'native-candidate-unverified' ? '原生可比候选，素材未核验' : '保留原版'} ·
        {propPreview.report.impactedClues.join(' / ')} · 同名未绑定 {propPreview.report.unboundSameName.length} · {propPreview.report.reasons.join(' / ')} · {propPreview.report.note}</p>}
    </details>
    {error && <p role="alert">{error}</p>}
    {preview && live && <>
      <label>普通末次出镜缩短至源时刻（毫秒）<input value={out} onChange={event => { setOut(event.target.value); setCut(undefined); }} /></label>
      <Button variant="secondary" disabled={disabled || !/^\d+$/u.test(out)} onClick={() => {
        try {
          const request = { sourceId: source.id, review: MuseCausalReviewSchema.parse(JSON.parse(input)),
            operationId: crypto.randomUUID(), sourceOutMs: Number(out) };
          const result = planMuseCausalShorten(snapshot.project, request);
          setCut({ snapshot, input, out, receipt: result.receipt }); setError('');
        } catch (failure) { setCut(undefined); setError(failure instanceof Error ? failure.message : '保留原版。'); }
      }}>预览安全缩短</Button>
      <Button variant="secondary" disabled={disabled} onClick={() => {
        try {
          const result = planMuseCausalShorten(snapshot.project, { sourceId: source.id,
            review: MuseCausalReviewSchema.parse(JSON.parse(input)), operationId: crypto.randomUUID(), removeOccurrence: true });
          setCut({ snapshot, input, out, receipt: result.receipt }); setError('');
        } catch (failure) { setCut(undefined); setError(failure instanceof Error ? failure.message : '保留原版。'); }
      }}>预览删除重复末场</Button>
      {cut?.snapshot === snapshot && cut.input === input && cut.out === out && <>
        <p>{cut.receipt.request.removeOccurrence ? '仅移除重复末场出镜，原镜头及前一副本保留' : '末次出镜源尾 ' + cut.receipt.priorOutMs + 'ms → ' + cut.receipt.request.sourceOutMs + 'ms'}，已核定位不变；待导演审片。</p>
        <Button disabled={disabled} onClick={() => {
          try {
            if (editorProjectStore.getSnapshot() !== snapshot) throw Error('工程已变化。');
            editorProjectStore.editProject(() => applyMuseCausalShorten(snapshot.project, cut.receipt.request, cut.receipt.beforeDigest).project, '采纳原著因果缩短');
            setCut(undefined); setError('');
          } catch (failure) { setError(failure instanceof Error ? failure.message : '无法采纳。'); }
        }}>采纳{cut.receipt.request.removeOccurrence ? '删除重复末场' : '安全缩短'}</Button>
      </>}
      <p>未定位 {preview.report.unresolved.length} 条线索提示；迁移、缩短需另行指定目标与确认，保留原版。</p>
      {preview.report.protectedOccurrences.map(row => <div key={row.occurrenceId}>
        {row.occurrenceId} · {row.finalized ? '保留定稿' : '未记录定稿'} · {row.baselineState === 'keep-manual' ? '保留手修' :
          row.baselineState === 'unchanged' ? '原基线一致' : '基线缺证'} · {row.otherSourceBinding ? '另有来源关联，须复查' : ''}
        <ul>{row.actions.map(action => <li key={action.bindingIndex}>{action.sourceKeys.join(' / ')} · {action.protection === 'keep-intentional' ?
          '保留已有改编决定' : '复查已有依据'}{action.protectedOutcome ? ' · 必须保留原结果' : ''}</li>)}</ul>
      </div>)}
      <ul>{preview.report.rows.map((row, index) => <li key={index}>{row.clueKey} · {row.channel} · {row.role} · {row.mustKeep ? '必须保留' : '待导演判断'}
        {'reasonUnknown' in row ? ' · ' + row.reasonUnknown : ' · ' + row.locator!.projectTimeMs + 'ms'}
        {'locator' in row && row.locator?.canOpenShot && <Button variant="secondary" disabled={disabled}
          onClick={() => {
            if (editorProjectStore.getSnapshot() !== snapshot) return;
            const location = row.locator!;
            const shot = snapshot.project.shots.find(item => item.id === location.shotId);
            if (shot) { scenePreviewStore.clear(); shotStore.select(shot.id); timelineUiStore.seek(location.shotTimeMs, shot.durationMs); }
          }}>回到镜头原时刻</Button>}
      </li>)}</ul>
    </>}
  </details>;
}
