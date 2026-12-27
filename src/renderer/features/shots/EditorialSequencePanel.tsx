import type { OcclusionPictureReference } from '../../../domain/models/reviewMark';
import { locateRetainedReviewPicture } from '../../../domain/services/ReviewMarkService';
import { EditorialCutContinuityPanel } from './EditorialCutContinuityPanel';
import { EditorialOccurrenceKeyRework } from './EditorialOccurrenceKeyRework';
import { EditorialTakeAuditionPanel } from './EditorialTakeAuditionPanel';
import { EditorialTransitionChoicePanel } from './EditorialTransitionChoicePanel';
import { separateArtworkOccurrence } from '../../../domain/services/EditorialArtworkOccurrenceService';
import { VerticalCutPanel } from './VerticalCutPanel';
import { EditorialCueRetimeBatchPanel } from './EditorialCueRetimeBatchPanel';
import { EditorialCueRetimePanel } from './EditorialCueRetimePanel';
import { EditorialPickupPanel } from './EditorialPickupPanel';
import { DirectorCameraPanel } from './DirectorCameraPanel';
import { EditorialCameraCutPanel } from './EditorialCameraCutPanel';
import { EditorialRevealPanel } from './EditorialRevealPanel';
import { EditorialOtioPanel } from './EditorialOtioPanel';
import { EditorialPresentationPanel } from './EditorialPresentationPanel';
import { EditorialVoiceTrimControl, voiceTrimConfirmation } from './EditorialVoiceTrimControl';
import { crosscutVoiceTrimImpact } from '../../../domain/services/EditorialVoiceGuard';
import { useConfirmDialog } from '../../ui';
import { saveSequencePresentation, saveSequenceSubtitles } from '../../../domain/services/EditorialPresentationService';
import { EditorialMixerPanel } from './EditorialMixerPanel';
import { useContext, useLayoutEffect, useRef, useState } from 'react';
import { mapProjectTime } from '../../../domain/selectors/projectTime';
import { editorialClock, editorialSequence, editorialView } from '../../../domain/selectors/editorialClock';
import { replaceEditorialOccurrences, rebindEditorialOccurrence, saveEditorialSequence, switchEditorialSequence, sequencesReferencingShot } from '../../../domain/services/EditorialSequenceService';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';
import { timelineUiStore } from '../timeline/timelineUiStore';
import { GenesisScriptContext } from './GenesisScriptContext';

export type OccurrenceReviewRequest = { picture: OcclusionPictureReference; instanceId: number; revision?: number };

export function EditorialSequencePanel({ snapshot, disabled, reviewRequest }: { snapshot: EditorProjectSnapshot; disabled: boolean; reviewRequest?: OccurrenceReviewRequest }) {
  const project = snapshot.project;
  const active = editorialSequence(project);
  const clock = editorialClock(project);
  const focusedReview = reviewRequest && (reviewRequest.revision ?? reviewRequest.picture.revision) === snapshot.revision &&
    editorProjectStore.getProjectInstanceId() === reviewRequest.instanceId && reviewRequest.picture.sequenceId === active?.id &&
    locateRetainedReviewPicture(project, reviewRequest.picture) ? reviewRequest.picture : undefined;
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const reviewRow = useRef<HTMLLIElement>(null);
  useLayoutEffect(() => {
    if (!focusedReview || !detailsRef.current || !reviewRow.current) return;
    detailsRef.current.open = true;
    reviewRow.current.scrollIntoView?.({ block: 'nearest' });
  }, [focusedReview]);
  const [title, setTitle] = useState('');
  const [shotId, setShotId] = useState('');
  const [markerLabel, setMarkerLabel] = useState('');
  const [position, setPosition] = useState('0');
  const [rangeStart, setRangeStart] = useState('0');
  const [rangeEnd, setRangeEnd] = useState('');
  const [error, setError] = useState('');
  const preview = useContext(GenesisScriptContext);
  const { requestConfirm, confirmDialog } = useConfirmDialog();
  const catchEdit = (action: (model: typeof project) => typeof project, label: string) => {
    try {
      if (editorProjectStore.getSnapshot() !== snapshot) throw new Error('工程已变化，请重试。');
      editorProjectStore.editProject(action, label); setError('');
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };
  const recut = async (action: (model: typeof project) => typeof project, label: string) => {
    if (!active) return;
    try {
      if (editorProjectStore.getSnapshot() !== snapshot) throw new Error('工程已变化，请重试。');
      const proposed = action(project);
      const impact = crosscutVoiceTrimImpact(project, proposed, active.id);
      if (impact && !impact.canAccept) { setError(impact.message); return; }
      if (impact && !await requestConfirm(voiceTrimConfirmation('裁切跨镜原声？', impact.message))) return;
      // The confirmation commits only the originally inspected proposal.
      catchEdit(() => proposed, label);
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };
  return <details ref={detailsRef} className="editorial-sequence-controls">
    <summary>作品序列{active ? ` · ${active.name}` : ''}</summary>
    <fieldset disabled={disabled}>
      <label>当前序列<select value={active?.id ?? ''} onChange={event =>
        catchEdit(model => switchEditorialSequence(model, event.target.value || undefined), '选择作品序列')}>
        <option value="">原镜头顺序</option>
        {project.editorialSequences?.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
      </select></label>
      <label>序列名称<input value={title} maxLength={160} onChange={event => setTitle(event.target.value)} /></label>
      <button type="button" disabled={!title.trim()} onClick={() => {
        const id = crypto.randomUUID();
        catchEdit(model => switchEditorialSequence(saveEditorialSequence(model, { id, name: title.trim(),
          occurrences: model.shots.map(shot => ({ id: crypto.randomUUID(), shotId: shot.id, sourceInMs: 0, sourceOutMs: shot.durationMs })) }), id), '创建作品序列');
      }}>新建（从镜头列表开始）</button>
      {active && <>
        <button type="button" disabled={!title.trim()} onClick={() =>
          catchEdit(model => saveEditorialSequence(model, { ...active, name: title.trim() }), '重命名作品序列')}>重命名</button>
        <label>源镜头<select value={shotId} onChange={event => setShotId(event.target.value)}>
          <option value="">选择源镜头</option>
          {project.shots.map(shot => <option key={shot.id} value={shot.id}>{shot.name}</option>)}
        </select></label>
        <button type="button" disabled={!shotId} onClick={() => {
          const shot = project.shots.find(row => row.id === shotId);
          if (shot) void recut(model => replaceEditorialOccurrences(model, active.id, [...active.occurrences,
            { id: crypto.randomUUID(), shotId, sourceInMs: 0, sourceOutMs: shot.durationMs }]), '追加镜头引用');
        }}>追加引用</button>
        <ol>{active.occurrences.map((row, index) => {
          const change = (patch: Partial<typeof row>) => void recut(model => replaceEditorialOccurrences(model, active.id,
            active.occurrences.map(item => item.id === row.id ? { ...row, ...patch } : item)), '修改引用');
          const move = (target: number) => void recut(model => {
            const ordered = [...active.occurrences];
            [ordered[index], ordered[target]] = [ordered[target]!, ordered[index]!];
            return replaceEditorialOccurrences(model, active.id, ordered);
          }, '移动引用');
          const shot = project.shots.find(item => item.id === row.shotId);
          return <li key={row.id} ref={focusedReview?.occurrenceId === row.id ? reviewRow : undefined}>
            <label>第 {index + 1} 次引用<select value={row.shotId} onChange={event => {
              const shotId = event.currentTarget.value;
              void recut(model => rebindEditorialOccurrence(model, active.id, row.id, shotId), '改绑引用');
            }}>
              {project.shots.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select></label>
            {shot && sequencesReferencingShot(project, shot.id).flatMap(item => item.occurrenceIds).length > 1 &&
              <button type="button" onClick={() => void recut(model => separateArtworkOccurrence(model, active.id, row.id),
                '为此出场独立复制画稿镜头')}>为此出场独立复制（用于新画稿校准）</button>}
            <label>源入点<input key={row.sourceInMs} type="number" defaultValue={row.sourceInMs} min={0}
              onBlur={event => {
                const sourceInMs = Number(event.currentTarget.value);
                if (sourceInMs !== row.sourceInMs) {
                  event.currentTarget.value = String(row.sourceInMs);
                  change({ sourceInMs });
                }
              }} /></label>
            <label>源出点<input key={row.sourceOutMs} type="number" defaultValue={row.sourceOutMs} max={shot?.durationMs}
              onBlur={event => {
                const sourceOutMs = Number(event.currentTarget.value);
                if (sourceOutMs !== row.sourceOutMs) {
                  event.currentTarget.value = String(row.sourceOutMs);
                  change({ sourceOutMs });
                }
              }} /></label>
            <label>速率<input type="number" min={0.125} max={8} step={0.125} key={row.rate ?? 1} defaultValue={row.rate ?? 1}
              onBlur={event => {
                const rate = Number(event.currentTarget.value);
                if (rate !== (row.rate ?? 1)) {
                  event.currentTarget.value = String(row.rate ?? 1);
                  change({ rate });
                }
              }} /></label>
            <label><input type="checkbox" checked={!!row.reverse} onChange={event => change({ reverse: event.target.checked ? true : undefined })} />倒放</label>
            <label>入场过渡<select value={row.transitionIn?.kind ?? 'cut'} disabled={index === 0} onChange={event => {
              const kind = event.target.value as NonNullable<typeof row.transitionIn>['kind'];
              change({ transitionIn: { kind, durationMs: kind === 'cut' ? 0 : row.transitionIn?.durationMs || 1000 } });
            }}><option value="cut">硬切</option><option value="dissolve">叠化</option><option value="fade">淡出淡入</option>
              <option value="flash">闪白</option><option value="wipe">擦除</option></select></label>
            {row.transitionIn && row.transitionIn.kind !== 'cut' && <>
              <label>过渡时长<input key={row.transitionIn.durationMs} type="number" min={0} max={30000}
                defaultValue={row.transitionIn.durationMs} onBlur={event => {
                  const transition = row.transitionIn!;
                  const durationMs = event.currentTarget.valueAsNumber;
                  event.currentTarget.value = String(transition.durationMs);
                  if (Number.isFinite(durationMs) && durationMs !== transition.durationMs)
                    change({ transitionIn: { ...transition, durationMs } });
                }} /></label>
              {clock.spans[index]?.transitionMs !== row.transitionIn.durationMs && <span>素材允许重叠 {clock.spans[index]?.transitionMs ?? 0}ms</span>}
              {row.transitionIn.kind === 'wipe' && <label>擦除方向<select value={row.transitionIn.direction ?? 'left'}
                onChange={event => change({ transitionIn: { ...row.transitionIn!, direction: event.target.value === 'right' ? 'right' : 'left' } })}>
                <option value="left">从左到右</option><option value="right">从右到左</option>
              </select></label>}
            </>}
            <label>对白前置／延后（毫秒）<input type="number" min={-20000} max={20000}
              key={row.dialogueOffsetMs ?? 0} defaultValue={row.dialogueOffsetMs ?? 0} onBlur={event => {
                const offset = Number(event.target.value);
                if (offset !== (row.dialogueOffsetMs ?? 0)) {
                  event.currentTarget.value = String(row.dialogueOffsetMs ?? 0);
                  change({ dialogueOffsetMs: offset });
                }
              }} /></label>
            <label>演法<select value={row.takeId ?? ''} onChange={event => change({ takeId: event.target.value || undefined, selectionReason: undefined, selectionReasonTakeId: undefined, rehearsalDraft: undefined })}>
              <option value="">镜头当前演法</option>
              {project.shotTakes?.find(set => set.shotId === row.shotId)?.takes.map(take => <option value={take.id} key={take.id}>{take.name}</option>)}
            </select></label>
            <EditorialTakeAuditionPanel snapshot={snapshot} sequenceId={active.id} occurrenceId={row.id} />
            <EditorialOccurrenceKeyRework snapshot={snapshot} sequenceId={active.id} occurrenceId={row.id}
              reviewPicture={focusedReview?.occurrenceId === row.id ? focusedReview : undefined}
              reviewRevision={focusedReview?.occurrenceId === row.id ? reviewRequest?.revision : undefined} />
            <details><summary>选版留档</summary>
            <label>{row.takeId ? '选版理由' : '出镜说明（不绑定当前演法）'}<input maxLength={240} key={row.selectionReason ?? ''} defaultValue={row.selectionReason ?? ''}
              onBlur={event => { const note = event.currentTarget.value.trim() || undefined; if (note !== row.selectionReason) change({ selectionReason: note, selectionReasonTakeId: note ? row.takeId : undefined }); }} /></label>
            <label>排练留档编号<input disabled={!row.takeId} title={row.takeId ? undefined : '先指定演法再关联排练留档'} maxLength={36} key={row.rehearsalDraft?.draftId ?? ''} defaultValue={row.rehearsalDraft?.draftId ?? ''}
              onBlur={event => {
                const draftId = event.currentTarget.value.trim();
                if (row.takeId && draftId !== (row.rehearsalDraft?.draftId ?? ''))
                  change({ rehearsalDraft: draftId ? { draftId, takeId: row.takeId } : undefined });
              }} /></label>
            </details>
            <button type="button" disabled={index === 0} onClick={() => move(index - 1)}>前移</button>
            <button type="button" disabled={index + 1 === active.occurrences.length} onClick={() => move(index + 1)}>后移</button>
            <button type="button" onClick={() => void recut(model => replaceEditorialOccurrences(model, active.id,
              active.occurrences.filter(item => item.id !== row.id)), '移除引用')}>移除引用</button>
          </li>;
        })}</ol>
        <EditorialCutContinuityPanel key={'cut-continuity:' + active.id} snapshot={snapshot} sequence={active} disabled={disabled} />
        <EditorialVoiceTrimControl key={'voice-trim:' + active.id} snapshot={snapshot} sequence={active} clock={clock} disabled={disabled} />
        <VerticalCutPanel key={'vertical:' + active.id} snapshot={snapshot} sequence={active} disabled={disabled} />
        <EditorialCueRetimePanel key={'cue-retime:' + active.id} snapshot={snapshot} sequence={active} disabled={disabled} />
        <EditorialCueRetimeBatchPanel key={'cue-retime-batch:' + active.id} snapshot={snapshot} sequence={active} disabled={disabled} />
        <EditorialPickupPanel key={'pickup:' + active.id} snapshot={snapshot} sequence={active} disabled={disabled} />
        <DirectorCameraPanel key={'director-camera:' + active.id} snapshot={snapshot} sequence={active} disabled={disabled} />
        <EditorialCameraCutPanel key={'camera-cut:' + active.id} snapshot={snapshot} sequence={active} disabled={disabled} />
        <EditorialOtioPanel key={`otio:${active.id}`} snapshot={snapshot} sequenceId={active.id} />
        <EditorialPresentationPanel key={`delivery:${active.id}`} project={project} sequence={active} durationMs={clock.durationMs}
          saveCaptions={cues => catchEdit(model => saveSequenceSubtitles(model, active.id, cues), '保存作品字幕')}
          saveProfile={profile => catchEdit(model => saveSequencePresentation(model, active.id, profile), '保存交付包装')} />
        <EditorialTransitionChoicePanel key={'transition:' + active.id} snapshot={snapshot} sequence={active} disabled={disabled} />
        <EditorialMixerPanel key={active.id} project={project} sequence={active} durationMs={clock.durationMs}
          save={audioMix => catchEdit(model => saveEditorialSequence(model, { ...active, audioMix }), '编辑作品混音')} />
        <EditorialRevealPanel key={`reveal:${active.id}`} snapshot={snapshot} sequenceId={active.id} />
        <p>作品时长 {clock.durationMs}ms{active.range && ` · 选区 ${active.range.startMs}–${active.range.endMs}ms`}</p>
        <label>作品时间（毫秒）<input type="number" min={0} max={clock.durationMs} value={position} onChange={event => setPosition(event.target.value)} /></label>
        <button type="button" disabled={!active.occurrences.length} onClick={() => {
          const locate = mapProjectTime(project, Number(position));
          if (locate.shot) { shotStore.select(locate.shot.id); timelineUiStore.seek(locate.shotLocalTimeMs, locate.shot.durationMs); }
        }}>定位源镜头</button>
        <label>标记名<input maxLength={160} value={markerLabel} onChange={event => setMarkerLabel(event.target.value)} /></label>
        <button type="button" disabled={!markerLabel.trim() || Number(position) >= clock.durationMs} onClick={() => {
          const locate = mapProjectTime(project, Number(position));
          catchEdit(model => saveEditorialSequence(model, { ...active, markers: [...(active.markers ?? []),
            { id: crypto.randomUUID(), timeMs: locate.projectTimeMs, label: markerLabel.trim(), occurrenceId: locate.occurrenceId }] }), '添加作品标记');
        }}>添加标记</button>
        {(active.markers ?? []).map(marker => <button type="button" key={marker.id}
          onClick={() => setPosition(String(marker.timeMs))}>{marker.label} · {marker.timeMs}ms</button>)}
        <label>选区入点<input type="number" min={0} value={rangeStart} onChange={event => setRangeStart(event.target.value)} /></label>
        <label>选区出点<input type="number" min={1} value={rangeEnd} onChange={event => setRangeEnd(event.target.value)} /></label>
        <button type="button" onClick={() => catchEdit(model => saveEditorialSequence(model, { ...active,
          range: { startMs: Number(rangeStart), endMs: Number(rangeEnd) } }), '保存作品选区')}>保存选区</button>
        <button type="button" disabled={!preview || !clock.spans.length} onClick={() => {
          const first = clock.spans[0];
          if (first && !preview?.preview(editorialView(project, active.id), first.shot.id, 'project')) setError('请先关闭其他预览。');
        }}>连续试播序列</button>
      </>}
    </fieldset>
    {error && <p role="alert">{error}</p>}
    {confirmDialog}
  </details>;
}
