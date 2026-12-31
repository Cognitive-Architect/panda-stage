import { useCallback, useEffect, useRef, useState } from 'react';
import type { AudioAsset, Project } from '../../../domain';
import { recordingPermission } from '../../../domain/models/eventSound';
import { describeScriptLineVoiceTarget, planScriptLineVoiceRevision, planShortScriptLineVoiceAlternative, scriptLineSoundCueOptions, scriptLinePerformanceAnchorOptions, type SoundCuePolicy, type BorrowTailManualPolicy, type ScriptLineVoiceRevisionPlan, type ScriptLineVoiceMode } from '../../../domain/scene/scriptLineVoiceRevision';
import { prepareScriptLineVoiceAdoption, prepareScriptLineVoiceComparison, rememberScriptLineVoiceComparison, previouslyAdmittedVoiceAuditionKey, scriptLineVoiceCandidateScope, type ScriptLineSubtitleOpening } from '../../shell/desktopAutomationScriptLineVoiceRevision';
import { editShotTake } from '../../../domain/services/ShotTakeService';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import type { EditorialPreviewGeometry } from './GenesisScriptContext';

const seconds = (ms: number) => `${(ms / 1000).toFixed(3).replace(/\.?0+$/u, '')}s`;
const span = ({ startMs, endMs }: { startMs: number; endMs: number }) => `${seconds(startMs)}–${seconds(endMs)}`;

export function ScriptLineVoiceRevisionControl({ snapshot, sourceId, shotId, dialogueId, text, disabled, onPreview, onAdopt }: {
  snapshot: EditorProjectSnapshot; sourceId: string; shotId: string; dialogueId: string; text: string; disabled: boolean;
  onPreview?: (draft: Project, shotId: string, range: 'shot', geometry: EditorialPreviewGeometry) => boolean;
  onAdopt(): void;
}) {
  const shot = snapshot.project.shots.find(row => row.id === shotId);
  const line = shot?.dialogues.find(row => row.id === dialogueId);
  const performanceAnchorOptions = scriptLinePerformanceAnchorOptions(snapshot.project, shotId);
  const subsequentDialogues = (shot?.dialogues ?? []).filter(row => row.id !== dialogueId && line && row.startMs >= line.endMs && row.endMs > row.startMs);
  const oldAssetId = shot?.audioClips.find(row => row.id === line?.audioClipId)?.assetId;
  const assets = snapshot.project.assets.filter((row): row is AudioAsset => row.kind === 'audio' && row.id !== oldAssetId && Boolean(row.sha256) && Boolean(row.durationMs) && row.metadata?.status !== 'error');
  const restrictedRecording = (row: AudioAsset) => recordingPermission(snapshot.project, row) === 'restricted';
  const [assetId, chooseAsset] = useState('');
  const [shortAssetId, chooseShortAsset] = useState('');
  const [cropStart, setCropStart] = useState('0');
  const [cropEnd, setCropEnd] = useState('');
  const [subtitleOpening, setSubtitleOpening] = useState<ScriptLineSubtitleOpening>('keep');
  const [reservedTailSilence, setReservedTailSilence] = useState('0');
  const [manualPerformancePolicy, setManualPerformancePolicy] = useState<BorrowTailManualPolicy>('keep-in-place');
  const [lockedDialogueIds, setLockedDialogueIds] = useState<string[]>([]);
  const [soundCuePolicies, setSoundCuePolicies] = useState<SoundCuePolicy[]>([]);
  const [followGeneratedDialogueIds, setFollowGeneratedDialogueIds] = useState<string[]>([]);
  const [followPerformanceEventIds, setFollowPerformanceEventIds] = useState<string[]>([]);
  const [authorRanges, setAuthorRanges] = useState<{ kind: 'protect' | 'borrow'; startMs: number; endMs: number }[]>([]);
  const [onlyAuthorized, setOnlyAuthorized] = useState(false);
  const [allowExtendShot, setAllowExtendShot] = useState(false);
  const [rangeStart, setRangeStart] = useState('');
  const [rangeEnd, setRangeEnd] = useState('');
  const [rangeKind, setRangeKind] = useState<'protect' | 'borrow'>('protect');
  const [plan, setPlan] = useState<{ snapshot: EditorProjectSnapshot; result: ScriptLineVoiceRevisionPlan; short?: ReturnType<typeof planShortScriptLineVoiceAlternative> }>();
  const [error, setError] = useState('');
  const [pending, setPending] = useState<string>();
  const request = useRef<string | undefined>(undefined);
  const auditionProof = useRef<{ snapshot: EditorProjectSnapshot; keys: Map<string, string> } | undefined>(undefined);
  const busy = pending !== undefined && request.current === pending;
  const instance = editorProjectStore.getProjectInstanceId();
  const ready = plan?.snapshot === snapshot ? plan.result : undefined;
  const short = ready ? plan?.short : undefined;
  useEffect(() => {
    chooseShortAsset(''); setAllowExtendShot(false); setAuthorRanges([]); setOnlyAuthorized(false); setRangeStart(''); setRangeEnd(''); setPlan(undefined);
  }, [instance, shotId, dialogueId, sourceId]);
  useEffect(() => {
    if (auditionProof.current?.snapshot !== snapshot) auditionProof.current = undefined;
    setSoundCuePolicies([]); setFollowGeneratedDialogueIds([]); setFollowPerformanceEventIds([]);
  }, [snapshot, shotId, dialogueId]);
  const target = describeScriptLineVoiceTarget(snapshot.project, shotId);
  const cancelRequest = useCallback(() => {
    const id = request.current;
    request.current = undefined;
    if (id) void window.pandaStage?.assets?.cancelMouthPoseAnalysis?.(id)?.catch(() => undefined);
  }, []);
  useEffect(() => () => cancelRequest(), [snapshot, assetId, subtitleOpening, disabled, cancelRequest]);
  const selectedAsset = assets.find(row => row.id === assetId);
  const input = { sourceId, shotId, dialogueId, text, assetId,
    sourceStartMs: cropStart.trim() ? Math.round(Number(cropStart) * 1000) : undefined,
    sourceEndMs: cropEnd.trim() ? Math.round(Number(cropEnd) * 1000) : undefined,
    reservedTailSilenceMs: reservedTailSilence.trim() ? Math.max(0, Math.round(Number(reservedTailSilence) * 1000)) : undefined,
    lockedDialogueIds: lockedDialogueIds.length ? lockedDialogueIds : undefined,
    allowExtendShot, manualPerformancePolicy, soundCuePolicies, followGeneratedDialogueIds, followPerformanceEventIds,
    protectedRanges: authorRanges.filter(row => row.kind === 'protect').map(({ startMs, endMs }) => ({ startMs, endMs })),
    borrowableRanges: onlyAuthorized ? authorRanges.filter(row => row.kind === 'borrow').map(({ startMs, endMs }) => ({ startMs, endMs })) : undefined };
  function addAuthorRange() {
    const startMs = Math.round(Number(rangeStart) * 1000), endMs = Math.round(Number(rangeEnd) * 1000);
    if (!rangeStart.trim() || !rangeEnd.trim() || !Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) || startMs < 0 ||
      endMs <= startMs || endMs > (shot?.durationMs ?? 0) || authorRanges.length >= 100) { setError('请选择有效镜内时段。'); return; }
    if (authorRanges.some(row => row.kind === rangeKind && row.startMs === startMs && row.endMs === endMs)) return;
    setAuthorRanges(rows => [...rows, { kind: rangeKind, startMs, endMs }]);
    if (rangeKind === 'borrow') setOnlyAuthorized(true);
    setPlan(undefined); setError('');
  }
  function compare() {
    if (disabled || busy || editorProjectStore.getSnapshot() !== snapshot) return;
    try {
      const result = planScriptLineVoiceRevision(snapshot.project, input);
      let alternate: ReturnType<typeof planShortScriptLineVoiceAlternative> | undefined;
      let message = '';
      if (shortAssetId) {
        try { alternate = planShortScriptLineVoiceAlternative(snapshot.project, input, result, shortAssetId); }
        catch (failure) { message = failure instanceof Error ? failure.message : '短录不可用。'; }
      }
      setPlan({ snapshot, result, short: alternate }); setError(message);
    }
    catch (failure) { setPlan(undefined); setError(failure instanceof Error ? failure.message : '无法比较录音。'); }
  }
  async function act(mode: ScriptLineVoiceMode | 'original', adopt: boolean, useShort = false) {
    if (disabled || busy || !ready || (useShort && !short) || request.current || instance === null || editorProjectStore.getSnapshot() !== snapshot) return;
    const id = crypto.randomUUID();
    request.current = id;
    const live = () => request.current === id && editorProjectStore.getSnapshot() === snapshot && editorProjectStore.getProjectInstanceId() === instance;
    setPending(id); setError('');
    try {
      if (adopt) {
        if (mode === 'original') return;
        const selected = useShort ? short!.input : input;
        const scope = scriptLineVoiceCandidateScope(snapshot.project, selected, mode, subtitleOpening);
        const key = (auditionProof.current?.snapshot === snapshot ? auditionProof.current.keys.get(scope) : undefined) ??
          previouslyAdmittedVoiceAuditionKey(snapshot, selected, mode, subtitleOpening);
        const prepared = await prepareScriptLineVoiceAdoption(snapshot, selected, mode, subtitleOpening, window.pandaStage.assets, live, id, undefined, key);
        if (!live()) return;
        editorProjectStore.updateProject(prepared.project, '采纳单句改稿及录音');
        onAdopt();
      } else {
        const initial = mode === 'original' ? mode : (useShort ? 'short:' : 'primary:') + mode;
        const comparison = await prepareScriptLineVoiceComparison(snapshot, input, shortAssetId || undefined, initial, subtitleOpening, window.pandaStage.assets, live, id);
        if (!live()) return;
        if (!onPreview?.(comparison.project, shotId, 'shot', comparison.geometry)) throw new Error('请先关闭当前预览。');
        rememberScriptLineVoiceComparison(snapshot, comparison);
        const keys = auditionProof.current?.snapshot === snapshot ? auditionProof.current.keys : new Map<string, string>();
        comparison.adoption.forEach(row => keys.set(row.prepared.scopeKey, row.auditionKey));
        auditionProof.current = { snapshot, keys };
      }
    } catch (failure) {
      if (live()) setError(failure instanceof Error ? failure.message : '新录音未应用。');
    } finally {
      if (request.current === id) { request.current = undefined; setPending(undefined); }
    }
  }
  function renderChoice(choice: ScriptLineVoiceRevisionPlan['choices'][number], useShort: boolean) {
    const labels = {
      keep: { mode: '保留时段', action: '保留版' },
      adjust: { mode: '调整时段', action: '调整版' },
      'borrow-tail': { mode: '借镜尾时段', action: '借尾版' },
      'borrow-pause': { mode: '借获准内部停顿', action: '借停顿版' },
      extend: { mode: choice.extension?.purpose === 'preserve-tail' ? '保留镜尾时段的延镜' : '按差额延长镜头', action: '延镜版' },
      tighten: { mode: '单独收紧后续节奏', action: '收紧版' },
    }[choice.mode];
    return <li key={(useShort ? 'short:' : '') + choice.mode}>
      <strong>{useShort ? '短录 · ' : ''}{labels.mode}</strong> · 对白 {span(choice.dialogueTiming)}；录音 {span(choice.recordingTiming)}；尾部留白 {seconds(choice.remainingSilenceMs)}
      {choice.extension && <div>
        镜头 {seconds(choice.extension.shotBeforeMs)} → {seconds(choice.extension.shotAfterMs)}（{choice.extension.purpose === 'preserve-tail' ? '保留原镜尾时段' : '理论增量'} +{seconds(choice.extension.addedMs)} · 合法缺口 {seconds(choice.extension.legalShortfallMs)} · {choice.project ? '已授权，可执行' : choice.extension.executableWhenAuthorized ? '授权后可执行' : '存在冲突，不可执行'}）；
        {choice.extension.sequenceName ?? '作品'} {seconds(choice.extension.episodeBeforeMs)} → {seconds(choice.extension.episodeAfterMs)}
        {choice.extension.affectedSpans.map((row, index) => <div key={row.occurrenceId ?? row.shotId + ':' + index}>
          {row.shotName}：{span(row.before)} → {span(row.after)}{row.transitionMs > 0 && ` · 转场 ${seconds(row.transitionMs)}（时长不变）`}{row.finalized && ' · 已定稿'}
        </div>)}
        {choice.extension.affectedAudio.map((row, index) => <div key={row.name + ':' + index}>整集音轨：{row.name} · {span(row.timing)}（需单独核对）</div>)}
        {choice.extension.affectedGainBuses.length > 0 && <div>整集音量包络：{choice.extension.affectedGainBuses.map(name =>
          ({ dialogue: '对白', music: '音乐', effects: '拟音', ambience: '环境声', master: '总混音' } as Record<string, string>)[name] ?? name).join('、')}（需单独核对）</div>}
      </div>}
      {choice.borrowTail && choice.mode !== 'extend' && <div>
        {choice.mode === 'tighten' ? `后续对白提前 ${seconds(choice.borrowTail.tightenMs ?? 0)}`
          : choice.mode === 'borrow-pause' ? choice.borrowTail.borrowedPause
          ? `借用停顿 ${span(choice.borrowTail.borrowedPause)}`
          : `内部停顿可借 ${seconds(choice.borrowTail.availablePauseMs ?? 0)}`
          : `借用镜尾 ${seconds(choice.borrowTail.borrowMs)} · 镜尾可用 ${seconds(choice.borrowTail.availableTailMs)}`}
        {choice.borrowTail.shortfallMs > 0
          ? ` · 差额 ${seconds(choice.borrowTail.shortfallMs)}`
          : ` · ${choice.mode === 'tighten' ? '提前' : '顺延'} ${choice.borrowTail.movedDialogueIds.length} 句 · 镜尾余 ${seconds(choice.borrowTail.remainingTailMs)}`}
        {choice.borrowTail.conflicts.map(item => <div key={`${item.kind}:${item.dialogueId ?? ''}:${item.eventId ?? ''}:${item.startMs}`}>
          {item.label}（{span(item)}）
        </div>)}
      </div>}
      {choice.timingImpact && <details><summary>实际时段影响（{choice.timingImpact.filter(row => row.disposition !== 'fixed').length} 项改变）</summary>
        {choice.timingImpact.map(row => <div key={row.kind + ':' + row.id}>
          {({ dialogue: '对白', subtitle: '字幕', recording: '录音', mouth: '口型', performance: '表演', sound: '声音' } as const)[row.kind]} · {row.label} ·
          {row.kind === 'sound' && choice.soundChanges.some(sound => sound.clipId === row.id && sound.mode === 'follow') ? '授权跟随' :
            ({ fixed: '固定原位', follow: '跟随', changed: '改变', removed: '移除', added: '新增', detached: '原位解除关联' } as const)[row.disposition]} {row.before ? span(row.before) : '无'} → {row.after ? span(row.after) : '无'}
        </div>)}
      </details>}
      {choice.blockers.map(message => <div key={message}>{message}</div>)}
      {choice.conflicts.map(row => <div key={row.dialogueId}>相邻对白：{row.text} · {span(row)}</div>)}
      {choice.conflictingAudio.map(row => <div key={row.clipId}>相邻配音：{row.name} · {span(row)}</div>)}
      {onPreview && <button type="button" disabled={disabled || busy || !choice.project} onClick={() => void act(choice.mode, false, useShort)}>试听{useShort ? '短录' : ''}{labels.action}</button>}
      <button type="button" className="auto-scene-primary-btn" disabled={disabled || busy || !choice.project} onClick={() => void act(choice.mode, true, useShort)}>采纳{useShort ? '短录' : ''}{labels.action}</button>
    </li>;
  }
  return <details>
    <summary>本句换录</summary>
    <p>当前编辑演法：{target.editingTakeName}</p>
    {target.occurrences.length > 0 && <ul className="auto-scene-issues">
      {target.occurrences.map(row => <li key={row.sequenceId + ':' + row.occurrenceId}>
        作品出场：{row.sequenceName} · {row.takeName}{row.matchesEditing ? '' : '（与当前编辑不一致）'}
      </li>)}
    </ul>}
    {target.switchTo && <button type="button" disabled={disabled || busy} onClick={() => {
      if (editorProjectStore.getSnapshot() !== snapshot || editorProjectStore.getProjectInstanceId() !== instance) return;
      try {
        const takeId = target.switchTo!.id;
        editorProjectStore.editProject(project => editShotTake(project, shotId, { kind: 'switch', takeId }), '切换至实际作品出场演法');
        onAdopt(); // Old impact no longer describes the newly selected take.
      } catch (failure) { setError(failure instanceof Error ? failure.message : '无法切换演法。'); }
    }}>切换至作品演法“{target.switchTo.name}”并重新核对</button>}
    <label>新录音<select aria-label="选择本句新录音" value={assetId} disabled={disabled || busy} onChange={event => { chooseAsset(event.target.value); chooseShortAsset(''); setAllowExtendShot(false); setCropStart('0'); setCropEnd(''); setPlan(undefined); setError(''); }}>
      <option value="">从已导入录音选择</option>
      {assets.map(row => <option key={row.id} value={row.id} disabled={restrictedRecording(row)}>{row.name} · {seconds(row.durationMs!)}{restrictedRecording(row) && ' · 限制工程使用'}</option>)}
    </select></label>
    {selectedAsset && <label>本句另有短录<select aria-label="选择已确认的短录" value={shortAssetId} disabled={disabled || busy}
      onChange={event => { chooseShortAsset(event.target.value); setPlan(undefined); setError(''); }}>
      <option value="">无其他获准短录</option>
      {assets.filter(row => row.id !== selectedAsset.id && row.durationMs! < selectedAsset.durationMs!)
        .map(row => <option key={row.id} value={row.id} disabled={restrictedRecording(row)}>{row.name} · {seconds(row.durationMs!)}{restrictedRecording(row) && ' · 限制工程使用'}</option>)}
    </select></label>}
    {selectedAsset && <details><summary>只用这份录音的一段</summary>
      <label>源起点（秒）<input type="number" min={0} max={selectedAsset.durationMs! / 1000} step="0.001" value={cropStart} disabled={disabled || busy}
        onChange={event => { setCropStart(event.target.value); setPlan(undefined); }} /></label>
      <label>源终点（秒）<input type="number" min={0} max={selectedAsset.durationMs! / 1000} step="0.001" placeholder={String(selectedAsset.durationMs! / 1000)} value={cropEnd} disabled={disabled || busy}
        onChange={event => { setCropEnd(event.target.value); setPlan(undefined); }} /></label>
    </details>}
    <label>字幕开头<select value={subtitleOpening} disabled={disabled || busy} onChange={event => setSubtitleOpening(event.target.value === 'onset' ? 'onset' : 'keep')}>
      <option value="keep">保留原时点</option><option value="onset">新录音开口时</option>
    </select></label>
    {selectedAsset && <details><summary>借镜尾保护与手调策略</summary>
      <label><input type="checkbox" checked={allowExtendShot} disabled={disabled || busy} onChange={event => {
        setAllowExtendShot(event.target.checked); setPlan(undefined);
      }} />允许仅按差额延长此镜头，后续切点影响先比较</label>
      <label>镜尾保护留白（秒）<input type="number" min={0} step="0.001" value={reservedTailSilence} disabled={disabled || busy}
        onChange={event => { setReservedTailSilence(event.target.value); setPlan(undefined); }} /></label>
      <label>后句手调口型与表情<select value={manualPerformancePolicy} disabled={disabled || busy}
        onChange={event => { setManualPerformancePolicy(event.target.value === 'follow-dialogue' ? 'follow-dialogue' : 'keep-in-place'); setPlan(undefined); }}>
        <option value="keep-in-place">原位保留手调</option><option value="follow-dialogue">逐项授权随句移动</option>
      </select></label>
      <label><input type="checkbox" checked={onlyAuthorized} disabled={disabled || busy} onChange={event => {
        setOnlyAuthorized(event.target.checked); setPlan(undefined);
      }} />仅借明确获准区间</label>
      <details><summary>作者时段</summary>
        <label>时段用途<select aria-label="时段用途" value={rangeKind} disabled={disabled || busy}
          onChange={event => setRangeKind(event.target.value === 'borrow' ? 'borrow' : 'protect')}>
          <option value="protect">保护原内容及时间</option><option value="borrow">允许借用</option>
        </select></label>
        <label>起点（秒）<input aria-label="作者时段起点" type="number" min={0} step="0.001" value={rangeStart}
          disabled={disabled || busy} onChange={event => setRangeStart(event.target.value)} /></label>
        <label>终点（秒）<input aria-label="作者时段终点" type="number" min={0} step="0.001" value={rangeEnd}
          disabled={disabled || busy} onChange={event => setRangeEnd(event.target.value)} /></label>
        <button type="button" disabled={disabled || busy} onClick={addAuthorRange}>标记时段</button>
        {authorRanges.map(row => <div key={row.kind + ':' + row.startMs + ':' + row.endMs}>
          {row.kind === 'protect' ? '保护' : '可借'} {span(row)}
          <button type="button" aria-label={`移除${row.kind === 'protect' ? '保护' : '可借'}时段 ${span(row)}`}
            disabled={disabled || busy} onClick={() => { setAuthorRanges(rows => rows.filter(item => item !== row)); setPlan(undefined); }}>移除</button>
        </div>)}
      </details>
      {manualPerformancePolicy === 'follow-dialogue' && shot?.timelineEvents.filter(event => subsequentDialogues.some(row =>
        event.type === 'mouth-pose' && event.origin === 'manual' && event.dialogueId === row.id ||
        event.type === 'expression' && row.speakerLayerId === event.layerId && event.startMs >= row.startMs && event.startMs < row.endMs ||
        performanceAnchorOptions.some(option => option.dialogueId === row.id && option.eventId === event.id))).map(event =>
        <label key={'performance:' + event.id}><input type="checkbox" checked={followPerformanceEventIds.includes(event.id)}
          disabled={disabled || busy} onChange={change => {
            setFollowPerformanceEventIds(ids => change.target.checked ? [...ids, event.id] : ids.filter(id => id !== event.id)); setPlan(undefined);
          }} />授权{performanceAnchorOptions.some(option => option.eventId === event.id) ? '关联表演' : event.type === 'expression' ? '表情' : '手调口型'} {span(event)}</label>)}
      {subsequentDialogues.filter(row => shot?.timelineEvents.some(event => event.type === 'mouth-pose' && event.origin === 'generated' && event.dialogueId === row.id)).map(row =>
        <label key={'generated:' + row.id}><input type="checkbox" checked={followGeneratedDialogueIds.includes(row.id)} disabled={disabled || busy}
          onChange={event => { setFollowGeneratedDialogueIds(ids => event.target.checked ? [...ids, row.id] : ids.filter(id => id !== row.id)); setPlan(undefined); }}>
          </input>授权自动口型随句：{row.text}</label>)}
      {scriptLineSoundCueOptions(snapshot.project, shotId).map(option => <label key={option.clipId}>{option.clipName} · {option.cueName}
        <select aria-label={`声音归属 ${option.clipName}`} disabled={disabled || busy}
          value={soundCuePolicies.find(row => row.clipId === option.clipId)?.mode ?? ''}
          onChange={event => {
            const mode = event.target.value;
            const policy: SoundCuePolicy | undefined = mode === 'follow' || mode === 'lock'
              ? { cueId: option.cueId, clipId: option.clipId, mode } : undefined;
            setSoundCuePolicies(rows => [...rows.filter(row => row.clipId !== option.clipId), ...(policy ? [policy] : [])]);
            setPlan(undefined);
          }}>
          <option value="">{option.fixed ? '已固定原位' : '未授权变动'}</option>
          <option value="follow">{option.driver.kind === 'dialogue' || option.driver.kind === 'dialogue-anchor' ? '授权跟对白' : '授权跟动作或响点'}</option>
          <option value="lock">固定镜头时间</option>
        </select></label>)}
      {subsequentDialogues.map(row => <label key={row.id}>
        <input type="checkbox" checked={lockedDialogueIds.includes(row.id)} disabled={disabled || busy} onChange={event => {
          setLockedDialogueIds(prev => event.target.checked ? [...prev, row.id] : prev.filter(id => id !== row.id));
          setPlan(undefined);
        }} />锁定后续对白：{row.text}（{span(row)}）
      </label>)}
    </details>}
    <button type="button" className="auto-scene-secondary-btn" disabled={disabled || busy || !assetId} onClick={compare}>比较时段方案</button>
    {ready && <ul className="auto-scene-issues">
      <li>原对白 {span(ready.oldTiming)} · 原录音 {ready.oldAssetId ? span(ready.oldRecording) : '未录音'}
        {onPreview && <button type="button" disabled={disabled || busy || ready.target.occurrences.some(row => !row.matchesEditing)} onClick={() => void act('original', false)}>听原版</button>}</li>
      {ready.choices.map(choice => renderChoice(choice, false))}
      {!short && <li>未提供另一份实际短录。</li>}
      {short && <>
        <li><strong>短录：{assets.find(row => row.id === short.plan.assetId)?.name} · {seconds(short.plan.sourceEndMs)}</strong>
          {!short.plan.choices.some(choice => choice.project) && <div>这份短录也无合法方案：{short.plan.choices[0]?.blockers.join('；')}</div>}
        </li>
        {short.plan.choices.filter(choice => choice.project).map(choice => renderChoice(choice, true))}
      </>}
      {ready.unassociatedSounds.length > 0 && <li>未确认归属的独立音效保留原位：{ready.unassociatedSounds.map(row => row.name + ' ' + span(row.timing)).join('、')}</li>}
      <li>{ready.mouth === 'analyze' ? '新录音将重新分析自动口型，保留手调' : ready.mouth === 'none' ? '心声或旁白不新增张嘴' : ready.mouth === 'native' ? '沿用本角色的正式自动说话表现' : '需要确认说话实例'}</li>
    </ul>}
    {busy && <p role="status">正在核对录音与口型… <button type="button" onClick={() => { cancelRequest(); setPending(undefined); }}>取消</button></p>}
    {error && <p role="alert">{error}</p>}
  </details>;
}
