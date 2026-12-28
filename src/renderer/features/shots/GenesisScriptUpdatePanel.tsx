import { MuseCausalReviewControl } from './MuseCausalReviewControl';
import { MuseSourceRevisionControl } from './MuseSourceRevisionControl';
import { MuseReadingArchiveControl } from './MuseReadingArchiveControl';
import { RecordingReviewControl } from './RecordingReviewControl';
import { readMuseAdaptation } from '../../../domain/scene/museAdaptation';
import { propertyOfType } from '../../../domain/actions/createPresetEvents';
import { ScriptReworkScopeSchema } from '../../../domain/models/scriptRework';
import { scriptReworkDialogueOptions } from '../../../domain/scene/scriptReworkDialogueOptions';
import { withdrawScriptRework } from '../../../domain/scene/scriptReworkWithdrawal';
import { useEffect, useRef, useState } from 'react';
import type { GenesisScriptCommitResponse, GenesisScriptPlanResponse, GenesisScriptUpdateSelection } from '../../../shared/genesis-script-api';
import type { GenesisScriptUpdateRow } from '../../../domain/scene/genesisScriptUpdate';
import type { EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { scenePreviewStore } from '../../stores/scenePreviewStore';
import { shotStore } from '../../stores/shotStore';
import type { GenesisScriptActions } from './GenesisScriptContext';
import { MuseRuleUpgradeControl } from './MuseRuleUpgradeControl';
import { ScriptLineRevisionControl } from './ScriptLineRevisionControl';

type Mapping = 'blocks' | 'dialogues' | 'performances';
type Preview = Extract<GenesisScriptPlanResponse, { ok: true }>;
const STATUS: Record<GenesisScriptUpdateRow['status'], string> = {
  noop: '不变', retained: '保留', add: '新增', update: '更新', remove: '删除',
  'remove-candidate': '删除候选', conflict: '冲突，保留当前', ambiguous: '待指定',
};
const canApply = (row: GenesisScriptUpdateRow) => row.status === 'add' || row.status === 'update' || row.status === 'remove';

export function GenesisScriptUpdatePanel({ snapshot, actions, disabled, initialScript, back, done }: {
  snapshot: EditorProjectSnapshot; actions: GenesisScriptActions; disabled: boolean;
  initialScript: string; back: () => void; done: () => void;
}) {
  const [sourceText, setSourceText] = useState('');
  const [sourceShotId, setSourceShotId] = useState('');
  const [sourceDialogueId, setSourceDialogueId] = useState('');
  const [sourceBindingIndex, setSourceBindingIndex] = useState('');
  const [script, setScript] = useState(initialScript);
  const [request, setRequest] = useState<GenesisScriptUpdateSelection>({ sourceId: '' });
  const [preview, setPreview] = useState<{ result: Preview; snapshot: EditorProjectSnapshot; script: string; author: string }>();
  const [sourceRevisionMode, setSourceRevisionMode] = useState(false);
  const [scoped, setScoped] = useState(false);
  const [windowStart, setWindowStart] = useState('');
  const [windowEnd, setWindowEnd] = useState('');
  const [withdrawal, setWithdrawal] = useState<{ receiptId: string; snapshot: EditorProjectSnapshot;
    result: ReturnType<typeof withdrawScriptRework> }>();
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const generation = useRef(0);
  const operation = useRef(false);
  const instanceId = editorProjectStore.getProjectInstanceId();
  const sources = snapshot.project.genesisScriptSources ?? [];
  const source = sources.find(row => row.id === request.sourceId);
  const evidence = source?.adaptation && readMuseAdaptation(snapshot.project,
    { kind: 'script-source', sourceId: source.id, text: sourceText.trim() || undefined,
      shotId: sourceShotId || undefined, dialogueId: sourceDialogueId || undefined,
      bindingIndex: sourceBindingIndex === '' ? undefined : Number(sourceBindingIndex) });
  const signature = JSON.stringify(request);
  const scope = request.scope;
  const scopedShot = snapshot.project.shots.find(shot => shot.id === scope?.shotIds?.[0]);
  const activeLayerId = scope?.layerIds?.[0];
  const dialogueOptions = scopedShot ? scriptReworkDialogueOptions(scopedShot, activeLayerId,
    source?.shots.find(row => row.shotId === scopedShot.id)?.performances) : [];
  const properties = [...new Set(['dialogue', 'camera', ...(scopedShot?.timelineEvents
    .filter(event => !activeLayerId || event.layerId === activeLayerId).map(event => propertyOfType(event.type)) ?? [])])];
  const validScope = sourceRevisionMode ? !!request.sourceRevision : !scoped || ScriptReworkScopeSchema.safeParse(scope).success &&
    (!windowStart && !windowEnd || Boolean(scope?.window));
  const setScope = (next: GenesisScriptUpdateSelection['scope']) => {
    setRequest({ ...request, scope: next, selected: undefined }); scenePreviewStore.clear();
  };
  function setRange(start: string, end: string) {
    setWindowStart(start); setWindowEnd(end);
    setScope({ ...scope, window: start && end && Number.isSafeInteger(Number(start)) && Number.isSafeInteger(Number(end)) &&
      Number(start) >= 0 && Number(end) > Number(start) ? { startMs: Number(start), endMs: Number(end) } : undefined });
  }
  function reverse(receiptId: string, confirm: boolean) {
    if (disabled || !source || editorProjectStore.getSnapshot() !== snapshot) return;
    try {
      const result = withdrawScriptRework(snapshot.project, source.id, receiptId);
      if (!confirm) { setWithdrawal({ receiptId, snapshot, result }); setError(''); return; }
      if (withdrawal?.snapshot !== snapshot || withdrawal.receiptId !== receiptId) return;
      if (result.applied) editorProjectStore.editProject(() => result.project, '撤回局部剧本返工');
      setWithdrawal(undefined); setNotice(`已撤回 ${result.applied} 处，保留 ${result.conflicts.length} 处有冲突的修改。`);
      scenePreviewStore.clear();
    } catch (failure) { setError(failure instanceof Error ? failure.message : '无法撤回局部返工。'); }
  }
  const stale = Boolean(preview && (snapshot !== preview.snapshot || script !== preview.script || signature !== preview.author));
  const result = preview?.result;
  const rows = result?.update?.rows ?? [];
  const availableKeys = rows.filter(canApply).map(row => row.key);
  useEffect(() => {
    generation.current++;
    return () => { generation.current++; scenePreviewStore.clear(); };
  }, [instanceId]);

  useEffect(() => { if (disabled) scenePreviewStore.clear(); }, [disabled]);

  async function plan() {
    if (operation.current || busy || disabled || !source || instanceId === null || !script.trim() || !validScope) return;
    const token = ++generation.current;
    operation.current = true;
    setBusy(true); setError('');
    scenePreviewStore.clear();
    try {
      const next = await actions.plan({ projectRoot: snapshot.projectRoot, project: snapshot.project,
        baseRevision: snapshot.revision, openInstanceId: instanceId, script, update: request,
        previousDialogueRows: result ? [...result.plan.dialogueDraftRows] : undefined });
      if (token !== generation.current) return;
      if (!next.ok) { setError(next.message); return; }
      if (editorProjectStore.getProjectInstanceId() !== instanceId || editorProjectStore.getSnapshot() !== snapshot) {
        setError('工程已经变化，请重新预览。'); return;
      }
      setPreview({ result: next, snapshot, script, author: signature });
    } catch (error) {
      if (token === generation.current) setError(error instanceof Error ? error.message : '无法预览差异。');
    } finally {
      if (token === generation.current) { operation.current = false; setBusy(false); }
    }
  }

  async function commit() {
    if (operation.current || busy || disabled || stale || !result?.update?.changed || !source || instanceId === null ||
      editorProjectStore.getSnapshot() !== snapshot || editorProjectStore.getProjectInstanceId() !== instanceId) return;
    operation.current = true;
    setBusy(true); setError('');
    const token = generation.current;
    const live = () => token === generation.current && editorProjectStore.getProjectInstanceId() === instanceId;
    const settled = (response: GenesisScriptCommitResponse) => {
      if (!live() || !operation.current || (!response.ok && response.uncertain)) return;
      operation.current = false;
      setBusy(false);
      if (!response.ok) setError(response.message);
      else if (response.changed === false) setError('没有需要保存的改动。');
      else setPreview(undefined);
    };
    try {
      const response = await actions.commit({ projectRoot: snapshot.projectRoot, project: snapshot.project, script,
        baseRevision: snapshot.revision, openInstanceId: instanceId, token: result.token, allowPartialConfirm: true,
        updateSourceId: source.id,
      }, '增量更新剧本', id => {
        if (!live()) return false;
        scenePreviewStore.clear(); shotStore.select(id); done(); return true;
      }, settled);
      settled(response);
    } catch (error) {
      settled({ ok: false, message: error instanceof Error ? error.message : '无法保存剧本更新。' });
    }
  }

  function previewShot(row: GenesisScriptUpdateRow) {
    const project = result?.plan.candidateProject;
    const index = project?.shots.findIndex(shot => shot.id === row.shotId) ?? -1;
    const shot = project?.shots[index];
    if (!project || !shot || stale || disabled) return;
    scenePreviewStore.setPreview({ previewProject: project, previewShotId: shot.id, previewShotName: shot.name,
      shotIndex: index, shotCount: project.shots.length });
  }
  function mapping(row: GenesisScriptUpdateRow): { type: Mapping; key: string } {
    const [prefix, key] = row.key.split(':');
    if (prefix === 'block') return { type: 'blocks', key: key! };
    if (prefix === 'dialogue') {
      // Ordinal refers only to this incoming draft, never to formal ownership.
      const ordinal = result?.plan.dialogues.find(entry => entry.draftRowId === row.key.slice('dialogue:'.length))?.ordinal;
      return { type: 'dialogues', key: ordinal === undefined ? row.key.slice('dialogue:'.length) : String(ordinal) };
    }
    return { type: 'performances', key: row.key.slice('performance:'.length) };
  }

  return <section className="auto-scene-panel" aria-label="更新已有剧本">
    <div className="auto-scene-toolbar">
      <button className="auto-scene-secondary-btn" type="button" onClick={back} disabled={busy}>返回生成新内容</button>
      <label>作品<select aria-label="选择已有剧本来源" value={request.sourceId} disabled={busy}
        onChange={event => { scenePreviewStore.clear(); setPreview(undefined); setRequest({ sourceId: event.target.value }); setSourceRevisionMode(false); setScoped(false); setWindowStart(''); setWindowEnd(''); setWithdrawal(undefined); setNotice(''); setSourceText(''); setSourceShotId(''); setSourceDialogueId(''); setSourceBindingIndex(''); }}>
        <option value="">选择此前生成的作品</option>
        {sources.map(item => <option value={item.id} key={item.id}>{item.name} · {item.shots.length} 镜头</option>)}
      </select></label>
    </div>
    {source && <MuseRuleUpgradeControl key={`rules:${source.id}:${instanceId}`} snapshot={snapshot} source={source} disabled={disabled || busy} />}
    {source && <ScriptLineRevisionControl key={`${source.id}:${instanceId}`} snapshot={snapshot} sourceId={source.id} disabled={disabled || busy} onPreview={actions.preview} />}
    {source?.shots.some(row => row.creationMaterialSelection?.length) && <details>
      <summary>原选材依据与当时缺件</summary>
      {source.shots.flatMap(shot => (shot.creationMaterialSelection ?? []).map(row =>
        <p key={shot.shotId + ':' + row.kind + ':' + row.index}>{shot.name} · {row.requested}：拟选 {row.selectedName ?? '未选'}
          {row.actualName !== undefined && <> · 实际 {row.actualName ?? '未布置'}{row.actualAppearanceName && ' / 外观 ' + row.actualAppearanceName}</>}
          {' · '}{row.basis === 'manual' ? '导演明确选择' : '规划或模板继承'} · {row.unresolved ? '当时仍待核对或补齐' : row.placed ? '当时已布置' : '当时明确不布置'}
          {row.message && ' · ' + row.message}</p>))}
      <small>保存时的历史依据；当前素材与画面仍以正式镜头为准。</small>
    </details>}
    {source?.adaptation && <label><input type="checkbox" checked={sourceRevisionMode} disabled={disabled || busy}
      onChange={event => { setSourceRevisionMode(event.target.checked); setScoped(false); setRequest({ sourceId: source.id }); setPreview(undefined); scenePreviewStore.clear(); }} />按原著新版本返工</label>}
    {source?.adaptation && sourceRevisionMode && <MuseSourceRevisionControl key={'source-revision:' + source.id + ':' + instanceId} snapshot={snapshot} source={source} disabled={disabled || busy}
      value={request.sourceRevision} onChange={sourceRevision => { setRequest({ sourceId: source.id, sourceRevision }); setPreview(undefined); scenePreviewStore.clear(); }} />}
    {source?.adaptation && <MuseReadingArchiveControl key={'reading:' + source.id + ':' + instanceId} snapshot={snapshot} source={source.adaptation} disabled={disabled || busy} />}
    {source && <RecordingReviewControl key={`recording:${source.id}:${instanceId}`} snapshot={snapshot} source={source} disabled={disabled || busy} />}
    {evidence && <details>
      <summary>原著依据 · {evidence.title}（{evidence.version}）</summary>
      <p>已读至 {evidence.readThrough.volume ? evidence.readThrough.volume + ' / ' : ''}{evidence.readThrough.chapter}{evidence.readThrough.scene && ' / ' + evidence.readThrough.scene}（位置 {evidence.readThrough.end}），后文未知。</p>
      <label>回查具体镜头<select value={sourceShotId} disabled={disabled || busy} onChange={event => {
        setSourceShotId(event.target.value); setSourceDialogueId(''); setSourceBindingIndex(''); setSourceText('');
      }}><option value="">所有已绑定镜头</option>
        {source?.shots.map(row => <option key={row.shotId} value={row.shotId}>{row.name}</option>)}
      </select></label>
      {sourceShotId && <><label>回查具体台词<select value={sourceDialogueId} disabled={disabled || busy} onChange={event => {
        setSourceDialogueId(event.target.value); setSourceBindingIndex(''); setSourceText('');
      }}><option value="">镜头级及全部台词</option>
        {source?.shots.find(row => row.shotId === sourceShotId)?.dialogues.map((row, index) => <option key={row.dialogueId} value={row.dialogueId}>
          {index + 1} · {snapshot.project.shots.find(shot => shot.id === sourceShotId)?.dialogues.find(line => line.id === row.dialogueId)?.text ?? row.text}
        </option>)}
      </select></label>
      <label>回查删去的动作或内容<select value={sourceBindingIndex} disabled={disabled || busy} onChange={event => {
        setSourceBindingIndex(event.target.value); setSourceDialogueId(''); setSourceText('');
      }}><option value="">全部删改原因</option>
        {source?.adaptationBindings?.flatMap(binding => {
          const link = source.adaptation?.links[binding.index];
          return binding.shotId === sourceShotId && link?.action === 'omit' ? [<option key={binding.index} value={binding.index}>
            {link.actionOutcome?.label ?? link.reason}
          </option>] : [];
        })}
      </select></label></>}
      {sourceShotId && !evidence.excerpts.length && <p>当前精确对象没有匹配的原著依据，未扩大查询范围。</p>}
      <label>查原句或证词<input value={sourceText} maxLength={120}
        onChange={event => setSourceText(event.target.value)} /></label>
      {!!evidence.effectiveEvidence?.length && <section aria-label="当前绑定有效原著依据">
        <p>当前绑定用的原著版本及依据（与下方初始留存分别查看）：</p>
        <ul>{evidence.effectiveEvidence.map(row => <li key={row.bindingIndex + ':' + row.sourceKey}>
          <strong>版本 {row.sourceVersion} · {row.sourceKey}</strong> · {row.state === 'replacement' ? '已采纳替换摘录' :
            row.state === 'retained' ? '沿用初始摘录' : row.state === 'removed' ? '本版本已移除，不能当作现行原文' : '现行依据不可核对'}
          {'excerpt' in row && row.excerpt && <p>{row.excerpt.at.chapter} · {row.excerpt.at.start}–{row.excerpt.at.end}：{row.excerpt.text}</p>}
        </li>)}</ul>
        <p>以下是初始留存版本 {evidence.version} 的原文和当时记录的判断，不等于当前有效版本。</p>
      </section>}
      <ul className="auto-scene-issues">
        {evidence.excerpts.map(row => <li key={row.key}>
          <strong>{[row.at.volume, row.at.chapter, row.at.scene].filter(Boolean).join(' / ')}</strong>
          <blockquote>{row.text}</blockquote>
          <ul>{evidence.claims.filter(claim => claim.sourceKeys.includes(row.key)).map(claim => <li key={claim.key}>
            {({ fact: '原著事实', testimony: '人物说法', inference: '推断', adaptation: '改编新增', alias: '别名' })[claim.kind]}
            {claim.speaker && ' · ' + claim.speaker}：{claim.text}
            {claim.story ? <span> · 剧情时点 {claim.story.at} · 对象 {claim.subject && claim.subject !== claim.story.subjectId ? claim.subject + '（' + claim.story.subjectId + '）' : claim.story.subjectId}
              {claim.story.speakerId && ' · 发言者身份 ' + claim.story.speakerId}
              {claim.story.relatedIds?.length ? ' · 关联身份 ' + claim.story.relatedIds.join('、') : ''}
              {claim.story.threadId && ' · 证据组 ' + claim.story.threadId + '（并列说法，未判定真伪）'}
            </span> : <span> · 剧情时点未知</span>}
          </li>)}</ul>
          {evidence.bindings.filter(binding => binding.sourceKeys.includes(row.key)).map((binding, index) => {
            const shot = snapshot.project.shots.find(item => item.id === binding.shotId);
            return <div key={index}>{binding.action === 'omit' ? '删减' : binding.action === 'adapt' ? '改编' : '保留'}：{binding.reason}
              {binding.status === 'live' && shot && <button className="auto-scene-secondary-btn" type="button"
                disabled={busy || disabled} onClick={() => { scenePreviewStore.clear(); shotStore.select(shot.id); }}>定位 {shot.name}</button>}
            </div>;
          })}
        </li>)}
      </ul>
      {evidence.clues.map(clue => <p key={clue.key}>{clue.text}：待检查提前揭晓 {
        clue.channels.reduce((sum, channel) => sum + channel.early.length, 0)} 处，未标注通道 {
        clue.channels.filter(channel => channel.coverage === 'unknown').length} 个。</p>)}
    </details>}
    {source && <MuseCausalReviewControl key={'causal:' + source.id + ':' + source.adaptation?.version + ':' + instanceId} snapshot={snapshot} source={source} disabled={busy || disabled} />}
    <textarea aria-label="更新后的剧本" className="auto-scene-input" rows={8} value={script}
      onChange={event => { if (!operation.current) { scenePreviewStore.clear(); setPreview(undefined); setRequest({ sourceId: request.sourceId, scope: request.scope, sourceRevision: request.sourceRevision }); setScript(event.target.value); } }}
      readOnly={busy || disabled} />
    {source && !sourceRevisionMode && <label><input type="checkbox" checked={scoped} disabled={disabled || busy}
      onChange={event => { setScoped(event.target.checked); setScope(undefined); setWindowStart(''); setWindowEnd(''); }}
    />仅返工指定范围</label>}
    {source && scoped && <fieldset disabled={disabled || busy}>
      <legend>局部返工范围</legend>
      <label>镜头<select value={scope?.shotIds?.[0] ?? ''} onChange={event => setScope({ ...scope,
        shotIds: event.target.value ? [event.target.value] : undefined, layerIds: undefined, dialogueIds: undefined,
        overwritePerformanceIds: undefined })}>
        <option value="">所有镜头</option>
        {source.shots.map(shot => <option key={shot.shotId} value={shot.shotId}>{shot.name}</option>)}
      </select></label>
      <label>角色<select disabled={!scopedShot} value={activeLayerId ?? ''} onChange={event => setScope({ ...scope,
        layerIds: event.target.value ? [event.target.value] : undefined, dialogueIds: undefined, overwritePerformanceIds: undefined })}>
        <option value="">所有角色</option>
        {scopedShot?.layers.filter(layer => layer.source.kind === 'character').map(layer =>
          <option key={layer.id} value={layer.id}>{layer.name}</option>)}
      </select></label>
      <label>对白<select disabled={!scopedShot} value={scope?.dialogueIds?.[0] ?? ''} onChange={event => setScope({ ...scope,
        dialogueIds: event.target.value ? [event.target.value] : undefined, overwritePerformanceIds: undefined })}>
        <option value="">全部对白</option>
        {dialogueOptions.map(({ line, triggerOnly }) => <option key={line.id} value={line.id}>
          {line.text}{triggerOnly ? '（触发此角色表演）' : ''}
        </option>)}
      </select></label>
      <label>属性<select value={scope?.properties?.[0] ?? ''} onChange={event => setScope({ ...scope,
        properties: event.target.value ? [event.target.value] : undefined, overwritePerformanceIds: undefined })}>
        <option value="">全部属性</option>
        {properties.map(property => <option key={property} value={property}>{({
          dialogue: '对白', camera: '运镜', position: '位置', scale: '缩放', opacity: '不透明度', expression: '表情',
          'character-action': '动作', flip: '翻转', visibility: '可见性',
        } as Record<string, string>)[property] ?? property}</option>)}
      </select></label>
      <label>开始（毫秒）<input type="number" min={0} value={windowStart} onChange={event => setRange(event.target.value, windowEnd)} /></label>
      <label>结束（毫秒）<input type="number" min={1} value={windowEnd} onChange={event => setRange(windowStart, event.target.value)} /></label>
      {!validScope && <p>至少选择一项范围；时间段需要完整且结束晚于开始。</p>}
    </fieldset>}
    {source?.reworkReceipts?.some(row => row.changes.length > (row.reverted?.length ?? 0)) && <details>
      <summary>撤回已保存的局部返工</summary>
      {[...source.reworkReceipts].reverse().filter(row => row.changes.length > (row.reverted?.length ?? 0))
        .map((row, index) => <button type="button" key={row.id} disabled={busy || disabled}
          onClick={() => reverse(row.id, false)}>预览撤回记录 {index + 1}（{row.changes.length - (row.reverted?.length ?? 0)} 处）</button>)}
      {withdrawal && <p>可撤回 {withdrawal.result.applied} 处，保留 {withdrawal.result.conflicts.length} 处冲突。
        <button type="button" disabled={disabled || busy || withdrawal.snapshot !== snapshot || !withdrawal.result.applied}
          onClick={() => reverse(withdrawal.receiptId, true)}>确认撤回</button></p>}
    </details>}
    {notice && <p role="status">{notice}</p>}
    <div className="auto-scene-toolbar-actions">
      <button type="button" className="auto-scene-secondary-btn" onClick={() => void plan()}
        disabled={disabled || busy || !source || !script.trim() || !validScope}>{stale ? '重新预览差异' : '预览差异'}</button>
      <button type="button" className="auto-scene-primary-btn" onClick={() => void commit()}
        disabled={disabled || busy || stale || !result?.update?.changed}>确认选中的更新</button>
    </div>
    {source && !sourceRevisionMode && <label><input type="checkbox" disabled={busy || disabled}
      checked={request.reestimateDialogueTiming ?? false}
      onChange={event => { setRequest({ ...request, reestimateDialogueTiming: event.target.checked }); scenePreviewStore.clear(); }}
    />重估未配音的自动对白时长</label>}
    {error && <p role="alert">{error}</p>}
    {result?.update && <ul className="auto-scene-issues">
      {rows.map(row => {
        const key = row.key.startsWith('remove:') ? null : mapping(row);
        const removalId = row.key.startsWith('remove:') ? row.targetId : null;
        const options = row.candidates ?? (key?.type === 'blocks' ? source?.shots.map(item => ({ id: item.shotId, label: item.name })) : undefined);
        const selectedKey = row.key;
        const selected = request.selected?.includes(selectedKey) ?? canApply(row);
        return <li key={row.key}>
          <span>{STATUS[row.status]} · {row.label}</span>
          {row.details?.length ? <span>：{row.details.join('；')}</span> : null}
          {row.anchorCoverage && row.anchorCoverage.linked < row.anchorCoverage.total ? (
            <span>：随对白移动 {row.anchorCoverage.linked}/{row.anchorCoverage.total} 项，其余保留原位。</span>
          ) : null}
          {key && options && (row.status === 'ambiguous' || request[key.type]?.[key.key] !== undefined) && <select
            aria-label={`${row.label} 对应项`} disabled={busy}
            value={request[key.type]?.[key.key] === null ? 'new' : request[key.type]?.[key.key] ?? ''}
            onChange={event => {
              const value = event.target.value;
              const entries = { ...request[key.type] };
              if (value === '') delete entries[key.key];
              else entries[key.key] = value === 'new' ? null : value;
              setRequest({ ...request, [key.type]: entries, selected: undefined }); scenePreviewStore.clear();
            }}>
            <option value="">保留，待指定</option>{!scoped && !sourceRevisionMode && <option value="new">新增</option>}
            {options.map(item => <option value={item.id} key={item.id}>{item.label}</option>)}
          </select>}
          {!scoped && !sourceRevisionMode && removalId && (row.status === 'remove-candidate' || row.status === 'remove') && <label><input type="checkbox"
            checked={request.removals?.includes(removalId) ?? false} disabled={busy}
            onChange={event => {
              setRequest({ ...request, selected: undefined, removals: event.target.checked
                ? [...(request.removals ?? []), removalId] : request.removals?.filter(id => id !== removalId) });
              scenePreviewStore.clear();
            }} />纳入删除预览</label>}
          {(canApply(row) || row.status === 'retained' && request.selected !== undefined && !removalId &&
            request[key?.type ?? 'blocks'] !== undefined) && <label><input type="checkbox"
            checked={selected} disabled={busy}
            onChange={event => {
              const keys = new Set(request.selected ?? availableKeys);
              if (event.target.checked) keys.add(selectedKey); else keys.delete(selectedKey);
              setRequest({ ...request, selected: [...keys] }); scenePreviewStore.clear();
            }} />更新此项</label>}
          {scoped && row.kind === 'performance' && row.targetId && scope?.shotIds && scope.layerIds && scope.dialogueIds &&
            scope.properties && scope.window && (row.status === 'conflict' || scope.overwritePerformanceIds?.includes(row.targetId)) &&
            <label><input type="checkbox" disabled={busy} checked={scope.overwritePerformanceIds?.includes(row.targetId) ?? false}
              onChange={event => setScope({ ...scope, overwritePerformanceIds: event.target.checked
                ? [...(scope.overwritePerformanceIds ?? []), row.targetId!]
                : scope.overwritePerformanceIds?.filter(id => id !== row.targetId) })} />仅对此项授权尝试覆盖手工表演</label>}
          {row.shotId && canApply(row) && row.status !== 'remove' && <button type="button" onClick={() => previewShot(row)}
            disabled={stale || disabled}>查看画面</button>}
        </li>;
      })}
    </ul>}
  </section>;
}
