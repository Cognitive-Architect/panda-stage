import { useState } from 'react';
import { ScriptLineVoiceRevisionControl } from './ScriptLineVoiceRevisionControl';
import type { GenesisScriptActions } from './GenesisScriptContext';
import { applyScriptLineRevision, listScriptLineRevisionTargets, planScriptLineRevision, type ScriptLineRevisionPlan } from '../../../domain/scene/scriptLineRevision';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { dialogueSelectionStore } from '../../stores/dialogueSelectionStore';
import { scenePreviewStore } from '../../stores/scenePreviewStore';
import { shotStore } from '../../stores/shotStore';
import { timelineUiStore } from '../timeline/timelineUiStore';

const seconds = (ms: number) => `${(ms / 1000).toFixed(3).replace(/\.?0+$/u, '')}s`;
const span = ({ startMs, endMs }: { startMs: number; endMs: number }) => endMs > startMs ? `${seconds(startMs)}–${seconds(endMs)}` : '未排轴';
const targetKey = ({ shotId, dialogueId }: { shotId: string; dialogueId: string }) => `${shotId}:${dialogueId}`;

/** A focused shortcut within the existing script-update workspace. */
export function ScriptLineRevisionControl({ snapshot, sourceId, disabled, onPreview }: {
  snapshot: EditorProjectSnapshot; sourceId: string; disabled: boolean; onPreview?: GenesisScriptActions['preview'];
}) {
  const [selection, setSelection] = useState('');
  const [text, setText] = useState('');
  const [preview, setPreview] = useState<{ result: ScriptLineRevisionPlan; instanceId: number; snapshot: EditorProjectSnapshot }>();
  const [error, setError] = useState('');
  const targets = listScriptLineRevisionTargets(snapshot.project, sourceId);
  const selected = targets.find(row => targetKey(row) === selection);
  const impact = preview?.result.impact;
  const stale = !!preview && (preview.snapshot !== snapshot || editorProjectStore.getProjectInstanceId() !== preview.instanceId);
  const reset = () => { setPreview(undefined); setError(''); };
  function plan() {
    if (!selected || disabled || editorProjectStore.getSnapshot() !== snapshot) return;
    const instanceId = editorProjectStore.getProjectInstanceId();
    if (instanceId === null) return;
    try {
      setPreview({ result: planScriptLineRevision(snapshot.project, { sourceId, shotId: selected.shotId, dialogueId: selected.dialogueId, text }),
        snapshot, instanceId });
      setError('');
    } catch (failure) { setPreview(undefined); setError(failure instanceof Error ? failure.message : '无法预览改稿影响。'); }
  }
  function adopt() {
    if (!preview || stale || disabled || !impact?.canApply || editorProjectStore.getSnapshot() !== snapshot) return;
    try {
      editorProjectStore.editProject(project => applyScriptLineRevision(project, preview.result), '采纳单句改稿文字');
      reset();
    } catch (failure) { setError(failure instanceof Error ? failure.message : '无法采纳改稿。'); }
  }
  function locate() {
    if (!impact || stale || disabled || editorProjectStore.getSnapshot() !== snapshot) return;
    const shot = snapshot.project.shots.find(row => row.id === impact.shotId);
    if (!shot) return;
    scenePreviewStore.clear();
    shotStore.select(shot.id);
    dialogueSelectionStore.select(impact.dialogueId);
    timelineUiStore.seek(impact.timing.startMs, shot.durationMs);
  }
  return <details>
    <summary>只改一句 · 先看影响</summary>
    <label>原稿句<select aria-label="选择原稿句" value={selection} disabled={disabled}
      onChange={event => {
        const key = event.target.value;
        setSelection(key); setText(targets.find(row => targetKey(row) === key)?.currentText ?? ''); reset();
      }}>
      <option value="">选择对应镜头与对白</option>
      {targets.map(row => <option key={targetKey(row)} value={targetKey(row)}>
        {row.shotName} · {row.speakerName} · {span(row.timing)} · {row.originalText}{row.currentText !== row.originalText && '（已手改）'}
      </option>)}
    </select></label>
    {selected && <>
      <label>新句<textarea className="auto-scene-input" aria-label="单句改稿文字" rows={2} value={text} maxLength={8000} disabled={disabled}
        onChange={event => { setText(event.target.value); reset(); }} /></label>
      <div className="auto-scene-toolbar-actions">
        <button type="button" className="auto-scene-secondary-btn" onClick={plan} disabled={disabled || !text.trim()}>{stale ? '重新预览影响' : '查看改稿影响'}</button>
        <button type="button" className="auto-scene-primary-btn" onClick={adopt} disabled={disabled || stale || !impact?.canApply}>只采纳文字</button>
        <button type="button" className="auto-scene-secondary-btn" onClick={() => { setText(selected.currentText); reset(); }} disabled={disabled}>取消</button>
      </div>
    </>}
    {error && <p role="alert">{error}</p>}
    {impact && <>
      <p>{impact.shotName} · {impact.speakerName} · {span(impact.timing)} <button type="button" onClick={locate} disabled={stale || disabled}>定位对白</button></p>
      <p>原稿：{impact.originalText}{impact.manualTextChanged && <>；现稿（已手改）：{impact.currentText}</>}<br />新稿：{impact.nextText}</p>
      {stale && <p role="status">工程已改变，请重新预览。</p>}
      {impact.blockedReason && <p role="alert">{impact.blockedReason}</p>}
      <ul className="auto-scene-issues">
        <li>字幕：{impact.subtitle ? `更新文字，保留 ${span(impact.subtitle)}` : '本句当前不显示字幕'}</li>
        <li>录音：{impact.recordingState === 'none' ? '尚未录音' : impact.recordingState === 'prepared' ? `保留待用录音 ${impact.preparedRecordingName ?? ''}，需复听` : impact.recordingState === 'incomplete' ? '保留现有录音，部分绑定缺失，待核对' : '保留旧录音，需复听'}
          {impact.recording.map(row => <div key={row.clipId}>{row.name} · {span(row)}{row.muted && '（静音）'}</div>)}</li>
        <li>口型：{impact.mouth.mode === 'none' ? '心声或旁白无需张嘴' : impact.mouth.mode === 'unresolved' ? '未确认说话实例，需核对' : '随本句表演复核'}；保留绑定自动 {impact.mouth.generated.length} 处、绑定手调 {impact.mouth.manual.length} 处
          {impact.mouth.independentManual.map(row => <div key={row.id}>独立手调口型，需复核 · {span(row)}</div>)}
          {impact.mouth.independentCues.map(row => <div key={`${row.id}:${row.startMs}`}>独立嘴型切换，需复核 · {row.state === 'open' ? '张嘴' : row.state === 'rest' ? '闭嘴' : '自动'} · {span(row)}（关键点 {seconds(row.authoredAtMs)}）</div>)}</li>
        {impact.pauses && <li>对白间隔：前 {seconds(impact.pauses.beforeMs)}，后 {seconds(impact.pauses.afterMs)}{impact.pauses.overlappingDialogueIds.length > 0 && `；另有 ${impact.pauses.overlappingDialogueIds.length} 句重叠`}，本次不改时序</li>}
        <li>关联表演：保留 {impact.relatedEvents.length} 个动作、{impact.relatedAnchors.length} 个时序关联、{impact.relatedCues.length} 个声画提示，需复核
          {impact.relatedEvents.map(row => <div key={row.id}>{row.layerName ?? '图层'} · {span(row)}</div>)}
          {impact.relatedAnchors.map(row => <div key={row.id}>{row.kind === 'camera' ? '运镜' : '表演'} · {row.times.map(seconds).join('、') || '待核对'}</div>)}
          {impact.relatedCues.map(row => <div key={row.id}>{row.name}</div>)}
          {(impact.incompletePerformanceLink || impact.missingRelatedEventCount > 0) && <div>部分旧动作关联缺失，需要人工核对。</div>}</li>
      </ul>
      {!stale && !impact.blockedReason && <ScriptLineVoiceRevisionControl key={`${impact.shotId}:${impact.dialogueId}:${impact.nextText}`}
        snapshot={snapshot} sourceId={sourceId} shotId={impact.shotId} dialogueId={impact.dialogueId} text={impact.nextText}
        disabled={disabled} onPreview={onPreview} onAdopt={reset} />}
    </>}
  </details>;
}
