import { MethodEvidenceControls } from './MethodEvidenceControls';
import { commitCrossProjectResourceImport } from '../features/assets/projectResourceImportFlow';
import { editorProjectStore } from '../stores/EditorProjectStore';
import { ProjectResourceImportSelectionSchema, type ProjectResourceImportSelection } from '../../shared/project-resource-import-api';
import type { SeriesPerformanceHandoffRef } from '../../shared/desktop-automation-series-api';
import { SeriesPerformanceSearchPanel } from './SeriesPerformanceSearchPanel';
import { SeriesVoicePanel } from './SeriesVoicePanel';
import { SeriesAssemblyPanel } from './SeriesAssemblyPanel';
import { SeriesIdentityPanel } from './SeriesIdentityPanel';
import type { FeedbackDraftState } from './ProductionFeedbackDraft';
import { ProductionFeedbackComparison } from './ProductionFeedbackComparison';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { SeriesPerformanceHandoffPacketSchema } from '../../shared/desktop-automation-series-api';
import type { DesktopSeriesCommand, SeriesRecommendationIntent, SeriesRepetition, SeriesRecommendationEcho, SeriesRecommendationAdjustmentCost, SeriesRetainedMethod, SeriesStyleDecisionView, SeriesStyleSuggestion, WorkbenchPerformanceCommandSchema, WorkbenchPerformanceScope } from '../../shared/desktop-automation-series-api';
import type { z } from 'zod';
import type { QueueReceipt } from '../../shared/export-queue';
import type { CharacterActionEvent } from '../../domain/models';
import type { EditorProjectSnapshot } from '../stores/EditorProjectStore';
import { Button } from '../ui';
import { useConfirmDialog } from '../ui/ConfirmDialog';
import { formatTimecode } from '../features/timeline/timeGeometry';
import './performance-notes-dialog.css';

type HandoffRecipient = { episodeId: string; label: string };
type Selection = { seriesId: string; episodeId: string; label: string; handoffRecipients?: HandoffRecipient[]; habitRecipients?: (HandoffRecipient & {projectId:string})[] };
type Habit = { key: string; status: string; candidates: Recommendation[];
  classifiedHints?: {kind:'genre'|'studio';label:string;usage?:'example'|'counterexample';yielded:boolean;motionAccess:'not-granted'}[]; yielded: { recommendation: Recommendation; reason: string }[] };
type Approval = Extract<DesktopSeriesCommand, { action: 'approve-resource' }>['approval'];
type FinishProof = import('zod').infer<typeof import('../../shared/desktop-automation-series-api').SeriesFinishedPerformanceSchema>;
type DisplayApproval = Approval & { finishedEvidence?: FinishProof; finishedEvidenceSource?: string };
type Recommendation = { resourceRecordId: string; episodeId?: string; sourceDetails?: { episodeLabel: string; shotName: string; layerName: string; actionName: string }; approval: Approval; excludedInCurrentWork?: boolean; repetition?: SeriesRepetition; echoRef?: SeriesRecommendationEcho; cost?: 'unmeasured'; adjustmentCost?: SeriesRecommendationAdjustmentCost;
  usageEvidence?: { scope: 'action-resource'; verifiedCount: number; status: 'recorded-checked' | 'partial' | 'not-recorded' } };
type Review = { resourceRecordId: string; definitionHash: string; performanceHash: string; revision: number; intent: string; finishedJobId: string; sceneContextHash?: string; finishedEvidence?: FinishProof; finishedEvidenceHash?: string };
type RecordRow = { id: string; episodeId: string; resourceId: string; kind: string; selection?: Approval['performance']; approval?: DisplayApproval; scopedApprovals?: DisplayApproval[]; approvalHistory?: (DisplayApproval & { outcome: string })[]; useStatus?: string };
type Removal = { historyHash: string; historyIndex?: number; approvalCount: number; actualUseCount: number; canClear: boolean };

async function send(editor: WorkbenchPerformanceScope, command: z.infer<typeof WorkbenchPerformanceCommandSchema>) {
  // All these operations run against the same Main continuity store as the desktop command.
  const bridge = window.pandaStage.project.seriesPerformance;
  const result = await bridge({ editor, command });
  if (!result.ok) throw new Error(result.message);
  return result.data;
}

function LinkCurrentWork({ editor, name, dirty, seriesChoices, busy, setBusy, onLinked, onError }: {
  editor: WorkbenchPerformanceScope; name: string; dirty: boolean; seriesChoices: { seriesId: string }[];
  busy: boolean; setBusy(value: boolean): void; onLinked(): void; onError(message: string): void;
}) {
  const [series, setSeries] = useState('');
  const [order, setOrder] = useState('');
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const clock = (value: string) => !!value.trim() && Number.isSafeInteger(Number(value)) && Number(value) >= 0;
  const timeError = useId();
  const reversed = clock(start) && clock(end) && Number(start) >= Number(end);
  const ready = !dirty && !busy && !!series.trim() && clock(order) && clock(start) && clock(end) && !reversed;
  async function link() {
    if (!ready) return;
    setBusy(true); onError('');
    try {
      await send(editor, { name: 'series.continuity', action: 'link-episode', seriesId: series.trim(),
        episode: { episodeId: editor.projectId, projectId: editor.projectId, projectRoot: editor.projectRoot,
          label: name, productionOrder: Number(order), story: { start: Number(start), end: Number(end) } } });
      onLinked();
    } catch (error) { onError(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }
  return <section aria-label="关联当前作品">
    <p>当前工程尚未关联系列。关联后可选择同系列作品交接；不会自动共享表演。</p>
    {dirty && <p>请先保存当前工程。</p>}
    <div className="performance-note-row">
      <label>系列<input value={series} maxLength={128} list="performance-series-choices" disabled={busy}
        onChange={event => setSeries(event.target.value)} /></label>
      <datalist id="performance-series-choices">{seriesChoices.map(row => <option key={row.seriesId} value={row.seriesId}/>)}</datalist>
      <label>制作顺序<input type="number" min={0} step={1} value={order} disabled={busy} onChange={event => setOrder(event.target.value)}/></label>
      <label>故事时间起<input type="number" min={0} step={1} value={start} disabled={busy} onChange={event => setStart(event.target.value)}/></label>
      <label>故事时间止（不含）<input type="number" min={1} step={1} value={end} disabled={busy}
        aria-invalid={reversed || undefined} aria-describedby={reversed ? timeError : undefined} onChange={event => setEnd(event.target.value)}/>
        {reversed && <small id={timeError} role="alert">结束时间须晚于开始时间</small>}</label>
      <Button disabled={!ready} onClick={() => void link()}>关联当前已保存作品</Button>
    </div>
  </section>;
}

function CloseoutSuggestions({ editor, seriesId, episodeId, disabled }: { editor: WorkbenchPerformanceScope; seriesId: string; episodeId: string; disabled: boolean }) {
  const [result, setResult] = useState<{ suggestions: { shotId: string; name: string; token: string }[]; retained: number; dismissed: number; otherVersion: number; omitted: number;
    componentSuggestions?: { shotId: string; name: string; token: string; kind: string; timeMs: number }[];
    componentScan?: 'partial' | 'complete'; componentRetained?: number; componentDismissed?: number; componentOtherVersion?: number; componentOmitted?: number }>();
  const [recordedBy, setRecordedBy] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const epoch = useRef(0);
  useEffect(() => () => { epoch.current++; }, []);
  async function refresh(decision?: { shotId: string; token: string; decision: 'keep' | 'dismiss' }) {
    if (disabled || busy || decision && !recordedBy.trim()) return;
    const id = ++epoch.current;
    setBusy(true); setNotice('');
    try {
      const base = { name: 'series.continuity' as const, seriesId, episodeId };
      if (decision) {
        const reply = await send(editor, { ...base, action: 'decide-closeout', ...decision, recordedBy: recordedBy.trim() });
        if (id !== epoch.current) return;
        setNotice(reply.status === 'retained' ? '已保留为待选素材记录，不改镜头，也不自动认可或授予转用许可。'
          : reply.status === 'dismissed' ? '已记录未保留决定，不改成片。' : '已有其他版本，请回场记核对；此次没有覆盖旧记录。');
      }
      const rows = await send(editor, { ...base, action: 'suggest-closeout' });
      if (id === epoch.current) setResult(rows as typeof result);
    } catch (error) { if (id === epoch.current) setNotice(error instanceof Error ? error.message : String(error)); }
    finally { if (id === epoch.current) setBusy(false); }
  }
  return <details><summary>收工建议（当前已定稿镜头）</summary>
    <p>基于已保存的定稿输入记录，不代表影片观感或转用许可。检查不会自动入库。</p>
    <Button variant="secondary" disabled={disabled || busy} onClick={() => void refresh()}>检查收工建议</Button>
    {result && <><p>已留存 {result.retained} · 已拒绝 {result.dismissed} · 既有版本待核对 {result.otherVersion}{result.omitted ? ' · 另有待检查 ' + result.omitted : ''}</p>
      <label>确认人<input maxLength={256} value={recordedBy} onChange={event => setRecordedBy(event.target.value)} /></label>
      {result.suggestions.map(row => <div key={row.shotId}><strong>{row.name}</strong>
        <Button disabled={disabled || busy || !recordedBy.trim()} onClick={() => void refresh({ shotId: row.shotId, token: row.token, decision: 'keep' })}>留存此镜头候选</Button>
        <Button variant="secondary" disabled={disabled || busy || !recordedBy.trim()} onClick={() => void refresh({ shotId: row.shotId, token: row.token, decision: 'dismiss' })}>不留存</Button>
      </div>)}
      {result.componentSuggestions && <><strong>定稿输入中的独立素材引用</strong>
        {result.componentScan === 'partial' && <p role="status">部分长过渡或密集事件仍待核对；这里只显示实际检查到的使用时点，不代表其他素材未登场。</p>}
        <p>已留存 {result.componentRetained} · 已拒绝 {result.componentDismissed} · 既有版本 {result.componentOtherVersion}{result.componentOmitted ? ' · 另有待检查 ' + result.componentOmitted : ''}</p>
        {result.componentSuggestions.map(row => <div key={row.token}>
          <strong>{row.name}</strong> · {({ character: '演员', 'character-skin': '造型', 'character-action': '动作', image: '图片', audio: '音效', 'shared-scene': '场景' } as Record<string, string>)[row.kind] ?? row.kind}
          <small title={row.shotId}> · {row.timeMs} ms</small>
          <Button disabled={disabled || busy || !recordedBy.trim()} onClick={() => void refresh({ shotId: row.shotId, token: row.token, decision: 'keep' })}>留存此素材候选</Button>
          <Button variant="secondary" disabled={disabled || busy || !recordedBy.trim()} onClick={() => void refresh({ shotId: row.shotId, token: row.token, decision: 'dismiss' })}>不留存</Button>
        </div>)}</>}
    </>}
    {notice && <p role="status">{notice}</p>}
  </details>;
}

type HandoffOccurrence = Extract<DesktopSeriesCommand, { action: 'prepare-flashback' }>['occurrence'];
type HandoffRow = { reference: SeriesPerformanceHandoffRef; status: string; reasonCode?: string; reason?: string; reasonAuthor?: string; conditions?: string;
  characterId?: string; editableAction?: boolean; borrowOccurrence?: HandoffOccurrence; mediaIssues?: { assetId: string; health: string; reasonCode?: string }[] };

function PerformanceHandoff({ editor, seriesId, episodeId, selectedId, recipients, disabled }: {
  editor: WorkbenchPerformanceScope; seriesId: string; episodeId: string; selectedId?: string; recipients: HandoffRecipient[]; disabled: boolean;
}) {
  const [output, setOutput] = useState('');
  const [recipientId, setRecipientId] = useState('');
  const recipientValid = !recipientId || recipients.some(row => row.episodeId === recipientId);
  const [incoming, setIncoming] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [rows, setRows] = useState<HandoffRow[]>([]);
  const [prepared, setPrepared] = useState<{ row: HandoffRow; sourceToken: string; selection: ProjectResourceImportSelection }>();
  const epoch = useRef(0);
  useEffect(() => () => { epoch.current++; }, []);
  const stillCurrent = () => {
    const live = editorProjectStore.getSnapshot();
    return !!live && live.projectRoot === editor.projectRoot && live.project.id === editor.projectId && live.revision === editor.revision &&
      editorProjectStore.getProjectInstanceId() === editor.openInstanceId && !live.dirty;
  };
  async function prepare(row: HandoffRow) {
    if (!row.borrowOccurrence || !row.characterId || !row.editableAction || busy || !stillCurrent()) return;
    const serial = ++epoch.current; setBusy(true); setPrepared(undefined); setNotice('');
    try {
      const result = await send(editor, { name: 'series.continuity', seriesId, episodeId, action: 'prepare-flashback',
        occurrence: row.borrowOccurrence, currentCharacterId: row.characterId, handoffReference: row.reference });
      if (serial !== epoch.current || !stillCurrent()) return;
      const selection = ProjectResourceImportSelectionSchema.parse(result.selection);
      if (selection.kind !== 'character-action' || selection.actionTarget?.characterId !== row.characterId ||
          !(result.items as { supported: boolean }[])?.every(item => item.supported)) throw Error('接收角色或动作部件仍有缺项。');
      setPrepared({ row, selection, sourceToken: String(result.sourceToken) });
    } catch (error) { if (serial === epoch.current) setNotice(error instanceof Error ? error.message : String(error)); }
    finally { if (serial === epoch.current) setBusy(false); }
  }
  async function apply() {
    if (!prepared || busy || !stillCurrent()) return;
    const serial = ++epoch.current; setBusy(true);
    try {
      const result = await commitCrossProjectResourceImport({ sourceToken: prepared.sourceToken,
        resources: [prepared.selection], reuseIdenticalAssets: false, historyLabel: '仅借获准交接动作' });
      if (serial !== epoch.current) return;
      if (!result.ok) throw Error(result.message);
      setPrepared(undefined); setRows([]); setNotice('已独立导入可编辑动作，其他未选项及习惯不改变。重新核对后可继续导入下一项。');
    } catch (error) { if (serial === epoch.current) setNotice(error instanceof Error ? error.message : String(error)); }
    finally { if (serial === epoch.current) setBusy(false); }
  }

  async function request(preview: boolean) {
    setBusy(true); setNotice(''); setRows([]); setPrepared(undefined);
    try {
      const base = { name: 'series.continuity' as const, seriesId, episodeId };
      if (preview) {
        const packet = SeriesPerformanceHandoffPacketSchema.parse(JSON.parse(incoming));
        const result = await send(editor, { ...base, action: 'preview-performance-handoff', packet });
        const labels: Record<string, string> = { 'mapping-ready': '身份及版本已核对，可走正式跨工程借入',
          'missing-media': '缺少素材', 'damaged-media': '素材损坏或版本不符', 'unverified-media': '素材未能核对',
          'missing-source': '本机缺原工程', 'missing-target': '目标角色未绑定', 'ambiguous-source': '原工程或场记不唯一',
          'ambiguous-target': '目标身份不唯一', 'stale-or-not-approved': '版本不符或不再获准' };
        const rows = result.rows as HandoffRow[];
        setRows(rows);
        const mediaLabels: Record<string, string> = { missing: '缺失', damaged: '损坏或版本不符', unavailable: '未核对' };
        setNotice(rows.map((row, i) => '第 ' + (i + 1) + ' 项：' + (row.mediaIssues?.map(item =>
          (item.reasonCode === 'missing-historical-digest' ? '缺历史素材摘要，需核对并重新认可当前版本' : mediaLabels[item.health] ?? '未核对') + ' ' + item.assetId).join('、') ?? labels[row.status] ?? row.status)).join('；'));
      } else if (selectedId && recipientValid) {
        const result = await send(editor, { ...base, action: 'prepare-performance-handoff',
          resourceRecordIds: [selectedId], shareMetadata: true, ...(recipientId && { recipientEpisodeId: recipientId }) });
        setOutput(result.packet ? JSON.stringify(result.packet) : '');
        if (!result.packet) setNotice('此片段尚未拥有所选范围的可核验认可和角色身份。');
      }
    } catch (error) { setNotice(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }
  return <details><summary>跨设备表演交接清单</summary>
    <p>只传可核对的版本和身份，不包含素材、路径、理由文字或凭据。预览不会导入或改项目。</p>
    <label>交接范围<select value={recipientId} disabled={disabled || busy} onChange={event => { setRecipientId(event.target.value); setOutput(''); }}>
      <option value="">系列已认可范围</option>
      {!recipientValid && <option value={recipientId} disabled>原作品认可已失效，请重新选择</option>}
      {recipients.map(row => <option key={row.episodeId} value={row.episodeId}>仅作品 {row.label} 的已认可动作</option>)}
    </select></label>
    {recipientId && <p>只向该作品交接动作引用；不提供理由、作者意见、剧情说明或原件。</p>}
    <Button variant="secondary" disabled={disabled || busy || !selectedId || !recipientValid} onClick={() => void request(false)}>整理选中片段的交接清单</Button>
    {output && recipientValid && <label>可复制的交接清单<textarea readOnly value={output}/></label>}
    <label>粘贴交接清单<textarea maxLength={12000} value={incoming} disabled={busy} onChange={e => { epoch.current++; setIncoming(e.target.value); setRows([]); setPrepared(undefined); }}/></label>
    <Button variant="secondary" disabled={disabled || busy || !incoming.trim()} onClick={() => void request(true)}>检查接收方的身份与缺件</Button>
    {rows.map((row, i) => <div key={i}><p>第 {i + 1} 项 {row.status === 'mapping-ready' ? '本地许可已核对' :
      ({ 'unregistered': '接收端未登记场记', 'not-approved': '未获准', 'version-or-identity-mismatch': '旧版或身份不符' } as Record<string, string>)[row.reasonCode ?? ''] ?? row.status}</p>
      {row.reason && <p>本地获准理由：{row.reason}（{row.reasonAuthor}）{row.conditions && ' · ' + row.conditions}</p>}
      {row.editableAction && <Button variant="secondary" disabled={disabled || busy} onClick={() => void prepare(row)}>准备仅导入第 {i + 1} 项动作</Button>}
    </div>)}
    {prepared && <><p>已准备第 {rows.indexOf(prepared.row) + 1} 项。只借动作，不替换当前角色造型、现有镜头或其他项。</p>
      <Button disabled={disabled || busy} onClick={() => void apply()}>确认仅导入此项</Button>
      <Button variant="secondary" disabled={busy} onClick={() => setPrepared(undefined)}>取消准备</Button></>}
    {notice && <p role="status">{notice}</p>}
  </details>;
}

type StyleDecisionCommand = Extract<DesktopSeriesCommand, { action: 'decide-style-suggestion' }>;
type StyleDecisionRow = SeriesStyleDecisionView & { dispositionHash: string; habitRecordStatus?: 'none'|'withdrawn'|'recorded'|'changed' };
type StyleBackupRow = { key: string; title?: string; style: string; originalState: SeriesStyleDecisionView['state']; restoreStatus: 'denied' | 'already-recorded' | 'held-only'; token: string };
type StyleBackupSummary = { backupId: string; ordinal: number; count: number };
type StyleBackupCommand = { action: 'backup-style-decisions'; decisionKeys: string[]; titles: string[] } |
  { action: 'list-style-decision-backups' } | { action: 'preview-style-decision-backup'; backupId: string } |
  { action: 'restore-style-decision-backup'; backupId: string; decisionKey: string; expectedToken: string };

function StyleBackupControls({ decisions, disabled, run, onRestored }: {
  decisions: StyleDecisionRow[]; disabled: boolean;
  run(command: StyleBackupCommand): Promise<Record<string, unknown>>;
  onRestored(): void;
}) {
  const [picked, setPicked] = useState<string[]>([]);
  const [titles, setTitles] = useState<Record<string, string>>({});
  const live = useRef(false);
  useLayoutEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const [backups, setBackups] = useState<StyleBackupSummary[]>();
  const [preview, setPreview] = useState<{ backupId: string; rows: StyleBackupRow[] }>();
  const [selected, setSelected] = useState('');
  const [message, setMessage] = useState('');
  // A legacy unlabeled duplicate is not a safe human selection.
  const identifiable = (row: StyleBackupRow) => !!row.title || !preview?.rows.some(other => other.key !== row.key &&
    !other.title && other.style === row.style && other.originalState === row.originalState);
  const eligible = preview?.rows.find(row => row.key === selected && row.restoreStatus === 'held-only' && identifiable(row));
  const pickedCurrent = picked.filter(key => decisions.some(row => row.key === key));
  const pickedTitles = pickedCurrent.map(key => (titles[key] ?? '').trim());
  const validTitles = pickedTitles.every(title => !!title && title.length <= 80) && new Set(pickedTitles).size === pickedTitles.length;
  const states = { held: '猜想（不生效）', 'local-approved': '局部认可', activated: '长期启用记录', discarded: '已放弃' };
  const statuses = { 'held-only': '可仅恢复历史', 'already-recorded': '当前已有记录', denied: '不可恢复（保留拒绝）' };
  async function perform(command: Parameters<typeof run>[0], apply: (data: Record<string, unknown>) => void) {
    setMessage(''); setPreview(undefined); setSelected('');
    try { const data = await run(command); if (live.current) apply(data); }
    catch (error) { if (live.current) setMessage(error instanceof Error ? error.message : String(error)); }
  }
  return <section aria-label="本作品风格决定备份"><h3>本作品风格决定备份</h3>
    <p>仅备份本作品选中的决定与其历史。恢复只取回一条不生效的历史，不重新授予习惯认可或改变已保存工程。</p>
    {decisions.length > 0 && <>
      <p>此处选择当前查询风格中的已保存决定。请为每条选中决定填写不同的本地识别标题，不填原例片的私有理由或方法。</p>
      {decisions.map(row => <div key={row.key}><label><input type="checkbox" checked={pickedCurrent.includes(row.key)}
        disabled={disabled || (!pickedCurrent.includes(row.key) && pickedCurrent.length >= 24)} onChange={event => {
          const checked = event.target.checked;
          setPicked(keys => checked ? [...keys, row.key] : keys.filter(key => key !== row.key));
        }}/>
        备份：{row.method} · {states[row.state]}</label>
        {pickedCurrent.includes(row.key) && <label>本地识别标题<input maxLength={80} disabled={disabled}
          value={titles[row.key] ?? ''} onChange={event => {
            const value = event.target.value; setTitles(previous => ({ ...previous, [row.key]: value }));
          }}/></label>}</div>)}
      <Button variant="secondary" disabled={disabled || pickedCurrent.length === 0 || !validTitles} onClick={() =>
        void perform({ action: 'backup-style-decisions', decisionKeys: pickedCurrent, titles: pickedTitles }, () => {
          setPicked([]); setTitles({}); setBackups(undefined); setMessage('已备份选中决定，请重新查看本地备份。');
        })}>备份选中决定</Button>
    </>}
    <Button variant="secondary" disabled={disabled} onClick={() => {
      setBackups(undefined);
      void perform({ action: 'list-style-decision-backups' }, data => setBackups(data.backups as StyleBackupSummary[]));
    }}>查看本地备份</Button>
    {backups?.length === 0 && <p>本作品没有本地决定备份。</p>}
    {backups?.map(row => <Button key={row.backupId} variant="secondary" disabled={disabled}
      onClick={() => void perform({ action: 'preview-style-decision-backup', backupId: row.backupId }, data =>
        setPreview({ backupId: row.backupId, rows: data.rows as StyleBackupRow[] }))}>预览备份 {row.ordinal}（{row.count} 条）</Button>)}
    {preview && <>
      <fieldset><legend>选择仅恢复一条历史决定</legend>
        {preview.rows.map((row, i) => <label key={row.key}><input type="radio" name="style-backup-decision" checked={selected === row.key}
          disabled={disabled || row.restoreStatus !== 'held-only' || !identifiable(row)} onChange={() => setSelected(row.key)}/>
          第 {i + 1} 条 · {row.title ?? '旧备份无识别标题'} · {row.style} · {states[row.originalState]} · {statuses[row.restoreStatus]}
          {!identifiable(row) && ' · 同类旧条目无法可靠辨认'}</label>)}
      </fieldset>
      <Button variant="secondary" disabled={disabled || !eligible} onClick={() => {
        if (eligible) void perform({ action: 'restore-style-decision-backup', backupId: preview.backupId, decisionKey: eligible.key, expectedToken: eligible.token },
          data => { if (data.status === 'restored-held') onRestored(); });
      }}>仅恢复选中历史决定</Button>
    </>}
    {message && <p role="status">{message}</p>}
  </section>;
}

function StyleDecisionControls({ suggestion, episodeId, shotId, disabled, submit }: {
  suggestion: SeriesStyleSuggestion; episodeId: string; shotId: string | null; disabled: boolean;
  submit(command: Omit<StyleDecisionCommand, 'name' | 'seriesId' | 'episodeId' | 'action'>): void;
}) {
  const previous = suggestion.disposition;
  const [director, setDirector] = useState(previous?.director ?? '');
  const [method, setMethod] = useState(previous?.method ?? '');
  const [representative, setRepresentative] = useState(previous?.habit?.resourceRecordId ?? '');
  const [key, setKey] = useState(previous?.habit?.scope.key ?? '');
  const [start, setStart] = useState(previous?.habit ? String(previous.habit.scope.story.start) : '');
  const [end, setEnd] = useState(previous?.habit ? String(previous.habit.scope.story.end) : '');
  const [target, setTarget] = useState<'shot'|'work'|'series'|'character'>(previous?.habit?.scope.target.kind === 'genre' || previous?.habit?.scope.target.kind === 'studio' ? 'work' : previous?.habit?.scope.target.kind ?? 'work');
  const [actor, setActor] = useState(previous?.habit?.scope.target.kind === 'character' ? previous.habit.scope.target.identityId : '');
  const ready = !disabled && !!director.trim() && !!method.trim();
  const scopedReady = ready && !!key.trim() && !!start && !!end && Number.isSafeInteger(Number(start)) &&
    Number.isSafeInteger(Number(end)) && Number(start) >= 0 && Number(start) < Number(end) &&
    suggestion.examples.some(row => row.resourceRecordId === representative) &&
    (target !== 'shot' || !!shotId) && (target !== 'character' || !!actor.trim());
  function decide(decision: StyleDecisionCommand['decision']) {
    const common = { recommendationStyle: suggestion.style, reviewToken: suggestion.reviewToken,
      expectedDispositionHash: suggestion.dispositionHash, director: director.trim(), method: method.trim(), decision };
    if (decision === 'hold' || decision === 'discard') submit(common);
    else if (scopedReady) submit({ ...common, representativeResourceId: representative, habitScope: {
      kind: 'habit', key: key.trim(), story: { start: Number(start), end: Number(end) },
      target: target === 'shot' && shotId ? { kind: 'shot', episodeId, shotId } :
        target === 'work' ? { kind: 'work', episodeId } : target === 'character' ? { kind: 'character', identityId: actor.trim() } : { kind: 'series' },
    } });
  }
  return <div className="performance-note-row">
    <p>导演确认的手法（区别于上方原始理由）{previous && ' · ' + ({ held: '待证实猜想', 'local-approved': '局部认可', activated: '明确长期启用', discarded: '已放弃' }[previous.state])}</p>
    <label>确认人<input value={director} maxLength={256} onChange={event => setDirector(event.target.value)}/></label>
    <label>手法 / 猜想<input value={method} maxLength={512} onChange={event => setMethod(event.target.value)}/></label>
    <Button variant="secondary" disabled={!ready} onClick={() => decide('hold')}>保留猜想（不生效）</Button>
    <details><summary>明确认可范围</summary>
      <label>代表例片<select value={representative} onChange={event => setRepresentative(event.target.value)}>
        <option value="">选已核对正例</option>{suggestion.examples.map(row =>
          <option key={row.resourceRecordId} value={row.resourceRecordId}>{row.reason} · {row.episodeId}</option>)}
      </select></label>
      <label>习惯键<input value={key} maxLength={256} onChange={event => setKey(event.target.value)}/></label>
      <label>故事时间起<input type="number" min={0} value={start} onChange={event => setStart(event.target.value)}/></label>
      <label>故事时间止（不含）<input type="number" min={1} value={end} onChange={event => setEnd(event.target.value)}/></label>
      <label>认可范围<select value={target} onChange={event => setTarget(event.target.value as typeof target)}>
        <option value="shot">本镜</option><option value="work">本集</option><option value="character">同系列角色</option><option value="series">系列</option>
      </select></label>
      {target === 'character' && <label>代表例片明确绑定的角色身份 ID<input value={actor} maxLength={128} onChange={event => setActor(event.target.value)}/></label>}
      <Button disabled={!scopedReady || (target !== 'work' && target !== 'shot')} onClick={() => decide('local-approve')}>认可此局部范围</Button>
      <Button disabled={!scopedReady || (target !== 'series' && target !== 'character')} onClick={() => decide('activate')}>明确启用长期习惯</Button>
    </details>
    <Button variant="secondary" disabled={!ready} onClick={() => decide('discard')}>放弃这份决定</Button>
  </div>;
}

export function PerformanceNotesDialog({ snapshot, shotId, openInstanceId, onClose }: {
  snapshot: EditorProjectSnapshot; shotId: string | null; openInstanceId: number; onClose(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const { requestConfirm, confirmDialog } = useConfirmDialog();
  const [draftState, setDraftState] = useState<FeedbackDraftState>('clean');
  const [links, setLinks] = useState<Selection[]>();
  const [seriesChoices, setSeriesChoices] = useState<{ seriesId: string }[]>([]);
  const [contextRefresh, setContextRefresh] = useState(0);
  const [linkIndex, selectLink] = useState(0);
  const [eventId, selectEvent] = useState('');
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [director, setDirector] = useState('');
  const [reason, setReason] = useState('');
  const [reasonAuthor, setReasonAuthor] = useState('');
  const [purpose, setPurpose] = useState('');
  const [conditions, setConditions] = useState('');
  const [comparisonId, setComparisonId] = useState('');
  const [shareScene, setShareScene] = useState(false);
  const [retainMethod, setRetainMethod] = useState(false);
  const [retainCounterexample, setRetainCounterexample] = useState(false);
  const [allowCounterexampleBorrow, setAllowCounterexampleBorrow] = useState(false);
  const [usage, setUsage] = useState<'example' | 'counterexample'>('example');
  const [scope, setScope] = useState<'series' | 'work' | 'style' | 'habit' | 'work-motion'>('series');
  const [motionRecipient, setMotionRecipient] = useState('');
  const [habitKey, setHabitKey] = useState('');
  const [habitTarget, setHabitTarget] = useState<'shot'|'work'|'character'|'series'|'genre'|'studio'>('shot');
  const [habitIdentity, setHabitIdentity] = useState('');
  const [classifiedRecipientContext, setClassifiedRecipientContext] = useState('');
  const [classifiedLabel, setClassifiedLabel] = useState('');
  const [classifiedSelection, setClassifiedSelection] = useState<{ context: string; keys: string[] }>();
  const [habitBindings, setHabitBindings] = useState<{ context: string; choices: {identityId: string; label: string}[] }>();
  const [habitStart, setHabitStart] = useState('');
  const [habitEnd, setHabitEnd] = useState('');
  const [receivingHabit, setReceivingHabit] = useState('');
  const [storyTime, setStoryTime] = useState('');
  const [style, setStyle] = useState('');
  const [stylePurpose, setStylePurpose] = useState('');
  const [styleMotive, setStyleMotive] = useState<'' | 'intentional' | 'constraint'>('');
  const [styleException, setStyleException] = useState('');
  const [receivingStyle, setReceivingStyle] = useState('');
  const [recommendationMode, setRecommendationMode] = useState<Exclude<SeriesRecommendationIntent, 'intentional-echo'>>('balanced');
  const [echoSelection, setEchoSelection] = useState<{ context: string; reference: SeriesRecommendationEcho }>();
  const [records, setRecords] = useState<{ current?: RecordRow; habit?: Habit; recommendations: Recommendation[];
    counterexamples: Recommendation[]; excludedRecommendations: Recommendation[]; styleSuggestions: SeriesStyleSuggestion[]; styleDecisions: StyleDecisionRow[]; retainedMethods: SeriesRetainedMethod[]; retainedNextOffset: number | null; retainedOffset: number; contextKey: string; styleSourceLimit?: boolean; selectionKey?: string; recommendationIncomplete?: boolean; echoUnavailable?: boolean }>();
  const [methodPage, setMethodPage] = useState<{ context: string; offset: number }>();
  const [reviewed, setReviewed] = useState<Review>();
  const [finishedJobId, setFinishedJobId] = useState('');
  const [finishedEntries, setFinishedEntries] = useState<QueueReceipt[]>([]);
  const [finishedOffset, setFinishedOffset] = useState<number | null>(0);
  const [finishedLoading, setFinishedLoading] = useState(false);
  const [finishedUnavailable, setFinishedUnavailable] = useState(false);
  const [removal, setRemoval] = useState<Removal>();
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState('');
  const [refresh, refreshRecords] = useState(0);
  const [permissionEpoch, setPermissionEpoch] = useState(0);
  const link = links?.[linkIndex];
  const shot = snapshot.project.shots.find(item => item.id === shotId);
  const events = shot?.timelineEvents.filter((item): item is CharacterActionEvent => {
    if (item.type !== 'character-action') return false;
    const source = shot.layers.find(layer => layer.id === item.layerId)?.source;
    if (source?.kind !== 'character') return false;
    return snapshot.project.characters.find(actor => actor.id === source.characterId)
      ?.actions?.some(action => action.id === item.actionId && !('instanceScope' in action && action.instanceScope)) ?? false;
  }) ?? [];
  const event = events.find(item => item.id === eventId);
  const startMs = Number(start), endMs = Number(end);
  const valid = !!event && !!start && !!end && Number.isSafeInteger(startMs) && Number.isSafeInteger(endMs) &&
    startMs >= event.startMs && endMs <= event.endMs && startMs < endMs;
  const seriesId = link?.seriesId, episodeId = link?.episodeId;
  const actionId = event?.actionId, layerId = event?.layerId;
  // The ID is scoped to the saved occurrence and selected shared Action. A swap
  // to a different Action is a separate record, not a rewrite of existing proof.
  const selectionKey = valid && shot && event && episodeId
    ? `performance:${bytesToHex(sha256(JSON.stringify([seriesId, episodeId, shot.id, event.layerId, event.id, actionId, startMs, endMs])))}`
    : undefined;
  const legacyKey = selectionKey && event ? `${event.id}:${startMs}:${endMs}` : undefined;
  const currentRecord = selectionKey && records?.selectionKey === selectionKey ? records.current : undefined;
  const resourceRecordId = currentRecord?.id ?? selectionKey;
  const { projectRoot, revision } = snapshot;
  const projectId = snapshot.project.id;
  const effectiveFinishedJobId = scope === 'work-motion' ? '' : finishedJobId.trim();
  const reviewIntent = JSON.stringify([projectRoot, projectId, openInstanceId, resourceRecordId, revision, effectiveFinishedJobId]);
  const latestReviewIntent = useRef(reviewIntent);
  useLayoutEffect(() => { latestReviewIntent.current = reviewIntent; }, [reviewIntent]);
  const reviewCurrent = reviewed?.resourceRecordId === resourceRecordId && reviewed?.revision === revision &&
    reviewed?.finishedJobId === effectiveFinishedJobId && reviewed?.intent === reviewIntent;
  const finishedQueueEpoch = useRef(0);
  useEffect(() => {
    setFinishedEntries([]); setFinishedOffset(0); setFinishedLoading(false); setFinishedUnavailable(false);
    setFinishedJobId(''); setReviewed(undefined);
    return () => { finishedQueueEpoch.current++; };
  }, [projectRoot, projectId, openInstanceId]);
  async function loadFinishedEntries() {
    if (finishedOffset === null || finishedLoading || busy) return;
    const epoch = ++finishedQueueEpoch.current;
    setFinishedLoading(true); setFinishedUnavailable(false);
    try {
      const reply = await window.pandaStage.exportPreparation.queue({ kind: 'list', offset: finishedOffset, limit: 100 });
      if (epoch !== finishedQueueEpoch.current) return;
      if (!reply.ok || !('items' in reply.data)) { setFinishedUnavailable(true); return; }
      const entries = reply.data.items.filter(row => row.projectId === projectId && row.state === 'completed' &&
        row.canReview && !row.sourceJobId && !row.dirty && (row.format === 'mp4' || row.format === 'webm') &&
        !row.actorDelivery && row.deliverySpec?.scope.kind === 'project' && !row.deliverySpec?.composition &&
        !row.deliverySpec?.presentationId && !row.deliverySpec?.audioBus && !row.deliverySpec?.mutedRoles?.length);
      setFinishedEntries(previous => [...previous, ...entries.filter(row => !previous.some(old => old.jobId === row.jobId))]);
      const next = reply.data.offset + reply.data.items.length;
      setFinishedOffset(next < reply.data.total && next > finishedOffset ? next : null);
    } catch { if (epoch === finishedQueueEpoch.current) setFinishedUnavailable(true); }
    finally { if (epoch === finishedQueueEpoch.current) setFinishedLoading(false); }
  }
  const editorScope: WorkbenchPerformanceScope = { projectRoot, projectId, revision, openInstanceId, episodeId };
  const styleTag = scope === 'style' ? style.trim() : '';
  const handoffRecipients = link?.handoffRecipients ?? [];
  const recipientLabels = new Map(handoffRecipients.map(row => [row.episodeId, row.label]));
  const motionRecipientValid = usage === 'example' && handoffRecipients.some(row => row.episodeId === motionRecipient);
  const receivingStyleTag = receivingStyle.trim();
  const habitTimeValid = !!storyTime.trim() && Number.isSafeInteger(Number(storyTime)) && Number(storyTime) >= 0;
  const habitBindingContext = JSON.stringify([projectRoot, projectId, openInstanceId, revision, seriesId, episodeId, layerId, refresh]);
  const habitActors = habitBindings?.context === habitBindingContext ? habitBindings.choices : [];
  const classifiedHabit = habitTarget === 'genre' || habitTarget === 'studio';
  const classifiedSourceContext = JSON.stringify([projectRoot, projectId, openInstanceId, revision, contextRefresh]);
  const classifiedContext = JSON.stringify([classifiedSourceContext, seriesId, episodeId, habitTarget]);
  const classifiedRecipients = classifiedRecipientContext === classifiedSourceContext ? link?.habitRecipients ?? [] : [];
  const memberKey = (row: {episodeId:string;projectId:string}) => JSON.stringify([row.episodeId, row.projectId]);
  const memberKeys = classifiedSelection?.context === classifiedContext ? classifiedSelection.keys : [];
  const classifiedMembers = classifiedRecipients.filter(row => memberKeys.includes(memberKey(row)))
    .map(({episodeId,projectId}) => ({episodeId,projectId}));
  const habitScopeLabel = (scope: Extract<Approval['scope'], {kind:'habit'}>) => {
    const target = scope.target;
    if (target.kind !== 'genre' && target.kind !== 'studio') return scope.key + ' · ' + target.kind;
    const labels = target.members.map(member => classifiedRecipients.find(row => memberKey(row) === memberKey(member))?.label ?? '原授权作品');
    return scope.key + ' · ' + (target.kind === 'genre' ? '题材' : '工作室') + '「' + target.label + '」 · ' + labels.join('、');
  };
  const classifiedValid = !!classifiedLabel.trim() && classifiedMembers.length > 0 &&
    classifiedMembers.length <= 16 && classifiedMembers.length === memberKeys.length &&
    new Set(classifiedMembers.map(row => row.projectId)).size === classifiedMembers.length;
  const habitValid = !!habitKey.trim() && !!habitStart.trim() && !!habitEnd.trim() &&
    Number.isSafeInteger(Number(habitStart)) && Number.isSafeInteger(Number(habitEnd)) &&
    Number(habitStart) >= 0 && Number(habitStart) < Number(habitEnd) &&
    (habitTarget !== 'character' || habitActors.some(actor => actor.identityId === habitIdentity)) &&
    (!classifiedHabit || classifiedValid);
  const echoContext = JSON.stringify([projectRoot, projectId, openInstanceId, seriesId, episodeId, shotId]);
  const echo = echoSelection?.context === echoContext ? echoSelection.reference : undefined;
  const [ignored, setIgnored] = useState<string[]>([]);
  const ignoreKey = (ref: SeriesRecommendationEcho) => JSON.stringify([echoContext, ref.resourceRecordId, ref.version]);
  const recommendationContext = JSON.stringify([projectRoot, projectId, openInstanceId, revision, seriesId, episodeId, receivingStyleTag, receivingHabit, storyTime, shotId, selectionKey, snapshot.dirty, refresh, recommendationMode, echo]);
  const currentRecommendations = records?.contextKey === recommendationContext ? records : undefined;
  const retainedOffset = methodPage?.context === recommendationContext ? methodPage.offset : 0;
  const retainedPage = currentRecommendations?.retainedOffset === retainedOffset ? currentRecommendations : undefined;
  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  useEffect(() => {
    let live = true;
    void send({ projectRoot, projectId, revision, openInstanceId },
      { name: 'series.continuity', action: 'performance-context', seriesId: 'local', projectId })
      .then(data => { if (live) {
        setLinks(data.links as Selection[]);
        setClassifiedRecipientContext(classifiedSourceContext);
        setSeriesChoices((data.seriesChoices ?? []) as { seriesId: string }[]);
      } }, error => { if (live) setIssue(String(error.message ?? error)); });
    return () => { live = false; };
  }, [projectRoot, projectId, revision, openInstanceId, contextRefresh, classifiedSourceContext]);
  useEffect(() => {
    if (!seriesId || !episodeId) return;
    let live = true;
    const work = { projectRoot, projectId, revision, openInstanceId, episodeId };
    const base = { name: 'series.continuity' as const, seriesId, episodeId, action: 'query' as const,
      recommendResources: true as const, retainedOffset, includeMethodReferences: true as const,
      recommendationIntent: echo ? 'intentional-echo' as const : recommendationMode,
      ...(echo && { recommendationEcho: echo }),
      ...(!snapshot.dirty && valid && shotId && layerId && eventId && { recommendationTarget: { shotId, layerId, eventId, startMs, endMs } }),
      ...(shotId && receivingHabit.trim() && habitTimeValid ? { habitKey: receivingHabit.trim(), storyTime: Number(storyTime), openingShotId: shotId } : {}), ...(receivingStyleTag ? { recommendationStyle: receivingStyleTag } : {}) };
    const task = async () => {
      let data = await send(work, { ...base,
        ...(selectionKey ? { resourceRecordId: selectionKey } : {}) });
      let current: RecordRow | undefined = (data.resources as RecordRow[])[0];
      if (!current && legacyKey && legacyKey.length <= 128) {
        // Both lookups return an authoritative publication snapshot for this
        // scope. Never mix the first publication with the later record.
        data = await send(work, { ...base, resourceRecordId: legacyKey });
        current = (data.resources as RecordRow[]).find(row => row.episodeId === episodeId &&
          row.resourceId === actionId && row.kind === 'character-action' && row.selection?.shotId === shotId &&
          row.selection?.layerId === layerId && row.selection?.eventId === eventId &&
          row.selection?.startMs === startMs && row.selection?.endMs === endMs);
      }
      return { data, current };
    };
    void task().then(({ data, current }) => {
      if (!live) return;
      setRecords({ current, habit: data.habit as Habit | undefined, selectionKey, contextKey: recommendationContext,
        recommendations: data.recommendations as Recommendation[], counterexamples: data.counterexamples as Recommendation[],
        excludedRecommendations: data.excludedRecommendations as Recommendation[],
        styleSuggestions: (data.styleSuggestions ?? []) as SeriesStyleSuggestion[], styleDecisions: (data.styleDecisions ?? []) as StyleDecisionRow[], styleSourceLimit: data.styleEvidenceStatus === 'source-limit', retainedMethods: (data.retainedMethods ?? []) as SeriesRetainedMethod[],
        recommendationIncomplete: data.recommendationEvidenceStatus === 'incomplete', echoUnavailable: data.recommendationEchoStatus === 'unavailable',
        retainedOffset, retainedNextOffset: typeof data.retainedNextOffset === 'number' ? data.retainedNextOffset : null });
    }, error => { if (live) setIssue(String(error.message ?? error)); });
    return () => { live = false; };
  }, [seriesId, episodeId, selectionKey, legacyKey, actionId, shotId, layerId, eventId, startMs, endMs, receivingStyleTag, refresh, projectRoot, projectId, revision, openInstanceId, recommendationContext, retainedOffset, receivingHabit, storyTime, habitTimeValid, recommendationMode, echo]);

  useEffect(() => {
    if (scope !== 'habit' || habitTarget !== 'character' || !seriesId || !episodeId || !layerId) return;
    const source = snapshot.project.shots.find(row => row.id === shotId)?.layers.find(row => row.id === layerId)?.source;
    if (source?.kind !== 'character') return;
    let active = true;
    void send({ projectRoot, projectId, revision, openInstanceId, episodeId },
      { name: 'series.continuity', action: 'identity-list', seriesId, episodeId }).then(data => {
        if (!active) return;
        const bindings = (data.bindings as {kind: string; objectId: string; identityId: string; label: string}[])
          .filter(row => row.kind === 'character');
        const specific = bindings.filter(row => row.objectId === layerId);
        const choices = specific.length ? specific : bindings.filter(row => row.objectId === source.characterId);
        setHabitBindings({ context: habitBindingContext, choices });
      }, error => { if (active) setIssue(String(error.message ?? error)); });
    return () => { active = false; };
  }, [scope, habitTarget, seriesId, episodeId, layerId, projectRoot, projectId, revision, openInstanceId, shotId, snapshot.project, habitBindingContext]);

  function choose(id: string) {
    const selected = events.find(item => item.id === id);
    selectEvent(id);
    setStart(selected ? String(selected.startMs) : '');
    setEnd(selected ? String(selected.endMs) : '');
    setRemoval(undefined);
    setReviewed(undefined);
    setShareScene(false);
    setRetainMethod(false); setRetainCounterexample(false); setAllowCounterexampleBorrow(false);
    setRecords(undefined);
  }

  async function changeRepetition(reference: SeriesRecommendationEcho, preference: SeriesRepetition | 'auto' | 'skip') {
    if (!seriesId || !episodeId || busy) return;
    if (preference === 'skip') {
      setIgnored(previous => [...previous, ignoreKey(reference)]);
      return;
    }
    setBusy(true); setIssue('');
    try {
      await send(editorScope, { name: 'series.continuity', seriesId, action: 'set-repetition',
        episodeId, reference, preference, ...(receivingStyleTag && { recommendationStyle: receivingStyleTag }) });
      refreshRecords(value => value + 1);
    } catch (error) { setIssue(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }

  async function toggleRecommendation(id: string, excluded: boolean) {
    if (!seriesId || !episodeId || busy) return;
    setBusy(true); setIssue('');
    try {
      await send(editorScope, { name: 'series.continuity', seriesId, action: 'exclude-resource',
        resourceRecordId: id, scope: { kind: 'work', episodeId }, excluded });
      setPermissionEpoch(value => value + 1);
      refreshRecords(value => value + 1);
    } catch (error) { setIssue(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }

  async function rejectStyleSuggestion(suggestion: SeriesStyleSuggestion) {
    if (!seriesId || !episodeId || busy || suggestion.style !== receivingStyleTag) return;
    setBusy(true); setIssue('');
    try {
      await send(editorScope, { name: 'series.continuity', seriesId, action: 'reject-style-suggestion',
        episodeId, recommendationStyle: suggestion.style, reviewToken: suggestion.reviewToken });
      refreshRecords(value => value + 1);
    } catch (error) { setIssue(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }

  async function decideSuggestion(command: Omit<StyleDecisionCommand, 'name' | 'seriesId' | 'episodeId' | 'action'>) {
    if (!seriesId || !episodeId || busy || snapshot.dirty || command.recommendationStyle !== receivingStyleTag) return;
    setBusy(true); setIssue('');
    try {
      await send(editorScope, { ...command, name: 'series.continuity', seriesId, episodeId, action: 'decide-style-suggestion' });
      setPermissionEpoch(value => value + 1); refreshRecords(value => value + 1);
    } catch (error) { setIssue(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }
  async function withdrawDecision(decision: StyleDecisionRow) {
    if (!seriesId || !episodeId || busy || snapshot.dirty || decision.style !== receivingStyleTag) return;
    setBusy(true); setIssue('');
    try {
      await send(editorScope, { name: 'series.continuity', seriesId, episodeId, action: 'withdraw-style-decision',
        decisionKey: decision.key, expectedReviewToken: decision.reviewToken, expectedDispositionHash: decision.dispositionHash });
      setPermissionEpoch(value => value + 1); refreshRecords(value => value + 1);
    } catch (error) { setIssue(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }

  async function operate(operation: 'use' | 'review' | 'approve' | 'withdraw' | 'preview' | 'clear', previous?: Approval, historyIndex?: number) {
    if (!seriesId || !episodeId || !shot || !event || !resourceRecordId || !valid || busy || snapshot.dirty) return;
    const base = { name: 'series.continuity' as const, seriesId };
    const invoke = (command: z.infer<typeof WorkbenchPerformanceCommandSchema>) => send(editorScope, command);
    setIssue(''); setBusy(true);
    try {
      const selection = { shotId: shot.id, layerId: event.layerId, eventId: event.id, startMs, endMs,
        ...(comparisonId.trim() ? { comparisonId: comparisonId.trim() } : {}) };
      if (operation === 'use' || operation === 'review') {
        await invoke({ ...base, action: 'save-resource',
          resource: { id: resourceRecordId, episodeId, resourceId: event.actionId, kind: 'character-action',
            status: 'unused-candidate', recordedBy: director.trim(), suitability: conditions.trim(), selection } });
      }
      if (operation === 'use') await invoke({ ...base, action: 'record-resource-use', resourceRecordId,
        use: { episodeId, shotId: shot.id, layerId: event.layerId, eventId: event.id } });
      if (operation === 'review') {
        const result = await invoke({ ...base, action: 'review-performance', resourceRecordId, ...(effectiveFinishedJobId && { finishedJobId: effectiveFinishedJobId }) });
        if (latestReviewIntent.current !== reviewIntent) return;
        if (effectiveFinishedJobId && (!(result.finishedEvidence as FinishProof | undefined) ||
            (result.finishedEvidence as FinishProof).jobId !== effectiveFinishedJobId || typeof result.finishedEvidenceHash !== 'string'))
          throw new Error('成片证据不匹配，请重新评审。');
        setReviewed({ resourceRecordId, revision, intent: reviewIntent, finishedJobId: effectiveFinishedJobId, definitionHash: result.definitionHash as string,
          performanceHash: result.performanceHash as string,
          finishedEvidence: result.finishedEvidence as FinishProof | undefined,
          finishedEvidenceHash: result.finishedEvidenceHash as string | undefined,
          sceneContextHash: typeof result.sceneContextHash === 'string' ? result.sceneContextHash : undefined });
        setShareScene(false);
        setRetainMethod(false); setRetainCounterexample(false); setAllowCounterexampleBorrow(false);
      }
      if (operation === 'approve' && reviewed && reviewCurrent && (scope !== 'work-motion' || motionRecipientValid) && (scope !== 'habit' || habitValid)) {
        await invoke({ ...base, action: 'approve-resource', resourceRecordId, expectedDefinitionHash: reviewed.definitionHash,
          expectedPerformanceHash: reviewed.performanceHash,
          ...(reviewed.finishedJobId && reviewed.finishedEvidence && reviewed.finishedEvidenceHash && scope !== 'work-motion' && { finishedJobId: reviewed.finishedJobId, expectedFinishedEvidenceHash: reviewed.finishedEvidenceHash }),
          ...(shareScene && (scope === 'series' || scope === 'work') && reviewed.sceneContextHash
            ? { expectedSceneContextHash: reviewed.sceneContextHash } : {}),
          approval: { director: director.trim(), note: reason.trim(),
            ...(usage === 'counterexample' && (scope === 'series' || scope === 'work') && {
              ...(retainCounterexample && { retainCounterexampleEvidence: true as const }),
              ...(allowCounterexampleBorrow && { allowCounterexampleBorrow: true as const }),
            }),
            ...(retainMethod && scope !== 'habit' && scope !== 'work-motion' && usage === 'example' && (scope !== 'style' || styleMotive !== 'constraint')
              ? { retainMethodText: true as const } : {}),
            scope: scope === 'series' ? { kind: 'series' } : scope === 'work' ? { kind: 'work', episodeId } : scope === 'work-motion' ? { kind: 'work-motion', episodeId: motionRecipient } : scope === 'style' ? { kind: 'style', label: styleTag } :
              { kind: 'habit', key: habitKey.trim(), story: { start: Number(habitStart), end: Number(habitEnd) },
                target: habitTarget === 'shot' ? { kind: 'shot', episodeId, shotId: shot.id } :
                  habitTarget === 'work' ? { kind: 'work', episodeId } : habitTarget === 'character' ?
                    { kind: 'character', identityId: habitIdentity.trim() } : habitTarget === 'genre' || habitTarget === 'studio' ?
                      { kind: habitTarget, label: classifiedLabel.trim(), members: classifiedMembers } : { kind: 'series' } },
            performance: { ...selection, usage, reasonAuthor: reasonAuthor.trim() || director.trim(), conditions: conditions.trim(),
              ...(scope !== 'style' && purpose.trim() ? { purpose: purpose.trim() } : {}),
              ...(scope === 'style' && styleMotive ? { styleChoice: { motive: styleMotive,
                ...(stylePurpose.trim() ? { purpose: stylePurpose.trim() } : {}),
                ...(styleException.trim() ? { exception: styleException.trim() } : {}) } } : {}) },
          } });
      }
      if (operation === 'withdraw') {
        await invoke({ ...base, action: 'withdraw-approval', resourceRecordId,
          ...(previous?.performance ? { approvalScope: previous.scope, performanceUsage: previous.performance.usage } : {}) });
      }
      if (operation === 'approve' || operation === 'withdraw') setPermissionEpoch(value => value + 1);
      if (operation === 'preview') setRemoval(await invoke({ ...base, action: 'preview-performance-removal', resourceRecordId, historyIndex }) as Removal);
      if (operation === 'clear' && removal) {
        // The shared confirmation is portaled to body and must not sit beneath a native modal.
        const notes = dialog.current;
        notes?.close();
        const confirmed = await requestConfirm({ title: '清理历史认可？', danger: true,
          description: `清理 ${removal.approvalCount} 条历史认可，保留 ${removal.actualUseCount} 条正式使用记录，不改旧工程。`,
          confirmLabel: '清理历史' });
        if (notes?.isConnected) notes.showModal();
        if (confirmed && notes?.isConnected) {
          await invoke({ ...base, action: 'clear-performance-history', resourceRecordId, expectedHistoryHash: removal.historyHash, historyIndex: removal.historyIndex });
          setRemoval(undefined);
        }
      }
      refreshRecords(value => value + 1);
    } catch (error) {
      if (operation === 'approve' || operation === 'review') setReviewed(undefined);
      setIssue(error instanceof Error ? error.message : String(error));
    } finally { setBusy(false); }
  }
  async function closeNotes() {
    const notes = dialog.current;
    if (busy || draftState === 'busy' || !notes?.open) return;
    if (draftState === 'dirty') {
      notes.close();
      const discard = await requestConfirm({ title: '放弃未保存的回访私稿？', danger: true,
        description: '关闭后会丢失这次改动，已保存的私稿不受影响。', confirmLabel: '放弃并关闭', cancelLabel: '继续编辑' });
      if (!notes.isConnected || dialog.current !== notes) return;
      if (!discard) { notes.showModal(); return; }
    }
    onClose();
  }
  const ready = !!link && !!event && valid && !!records && records.selectionKey === selectionKey && !busy && !snapshot.dirty;
  const named = ready && !!director.trim();
  const current = currentRecord;
  return <><dialog ref={dialog} className="performance-notes-dialog" aria-labelledby="performance-notes-title"
    onCancel={e => { e.preventDefault(); void closeNotes(); }}>
    <header><h2 id="performance-notes-title">表演场记</h2><Button variant="secondary" disabled={busy || draftState === 'busy'} onClick={() => void closeNotes()}>关闭</Button></header>
    {issue && <p role="alert">{issue}</p>}
    <ProductionFeedbackComparison key={openInstanceId} projectId={projectId} instanceId={openInstanceId}
      onDraftState={setDraftState} />
    {links?.length === 0 && <LinkCurrentWork key={JSON.stringify([projectRoot, projectId, openInstanceId])}
      editor={editorScope} name={snapshot.project.name} dirty={snapshot.dirty} seriesChoices={seriesChoices}
      busy={busy} setBusy={setBusy} onLinked={() => { setLinks(undefined); setContextRefresh(value => value + 1); }} onError={setIssue}/>}
    {link && <>
      {links && links.length > 1 && <label>分集<select value={linkIndex} onChange={e => { selectLink(Number(e.target.value)); setClassifiedSelection(undefined); setMotionRecipient(''); setReviewed(undefined); setRemoval(undefined); setRecords(undefined); }}>
        {links.map((row, index) => <option key={row.seriesId} value={index}>{row.label}</option>)}</select></label>}
      <SeriesPerformanceSearchPanel key={JSON.stringify(['search', seriesId, episodeId, projectId, openInstanceId, revision])}
        editor={editorScope} seriesId={link.seriesId} episodeId={link.episodeId} permissionEpoch={permissionEpoch}
        onSourceInvalidated={() => refreshRecords(value => value + 1)} />
      <SeriesAssemblyPanel key={JSON.stringify([seriesId, episodeId, projectId, openInstanceId, revision, shotId])}
        project={snapshot.project} shotId={shotId} editor={editorScope} seriesId={link.seriesId} episodeId={link.episodeId} dirty={snapshot.dirty} />
      <SeriesIdentityPanel key={JSON.stringify(['identity', seriesId, episodeId, projectId, openInstanceId, revision])}
        editor={editorScope} seriesId={link.seriesId} episodeId={link.episodeId} dirty={snapshot.dirty} />
      <SeriesVoicePanel key={JSON.stringify(['voice', seriesId, episodeId, projectId, openInstanceId, revision])}
        editor={editorScope} seriesId={link.seriesId} episodeId={link.episodeId} dirty={snapshot.dirty} />
      {!!snapshot.project.shotFinals?.length && <CloseoutSuggestions key={JSON.stringify(['closeout', seriesId, episodeId, projectId, openInstanceId, revision])}
        editor={editorScope} seriesId={link.seriesId} episodeId={link.episodeId} disabled={busy || snapshot.dirty} />}
      <PerformanceHandoff key={JSON.stringify([link.seriesId, link.episodeId, openInstanceId, current?.id, revision, permissionEpoch])}
        editor={editorScope} seriesId={link.seriesId} episodeId={link.episodeId} selectedId={current?.id}
        recipients={handoffRecipients.filter(row => current?.scopedApprovals?.some(approval =>
          approval.scope.kind === 'work-motion' && approval.scope.episodeId === row.episodeId && approval.performance?.usage === 'example'))}
        disabled={busy || snapshot.dirty} />
      <label>本集查找的风格（选填）<input maxLength={256} value={receivingStyle}
        onChange={e => setReceivingStyle(e.target.value)} /></label>
      <h3>当前镜头 · {shot?.name}</h3>
      {snapshot.dirty && <p>保存项目后可记录已落盘的表演。</p>}
      <label>动作<select value={eventId} onChange={e => choose(e.target.value)}>
        <option value="">选择时间轴上的一次表演</option>
        {events.map(item => {
          const name = snapshot.project.characters.flatMap(actor => actor.actions ?? []).find(action => action.id === item.actionId)?.name;
          return <option key={item.id} value={item.id}>{name ?? '动作'} · {formatTimecode(item.startMs)}</option>;
        })}
      </select></label>
      {!events.length && <p>表演场记仅支持时间轴上的共享角色动作，不包含实例私有动作。</p>}
      {event && <>
        <div className="performance-note-row">
          <label>起点（毫秒）<input type="number" min={event.startMs} max={event.endMs - 1} value={start} onChange={e => { setStart(e.target.value); setReviewed(undefined); setRemoval(undefined); setRecords(undefined); }}/></label>
          <label>终点（不含）<input type="number" min={event.startMs + 1} max={event.endMs} value={end} onChange={e => { setEnd(e.target.value); setReviewed(undefined); setRemoval(undefined); setRecords(undefined); }}/></label>
          <label>记录人<input maxLength={256} value={director} onChange={e => setDirector(e.target.value)}/></label>
          <Button variant="secondary" disabled={!named} onClick={() => void operate('use')}>记录本镜选用</Button>
        </div>
        <details>
          <summary>明确认可这段表演</summary>
          <div className="performance-note-row">
            <label>理由<input maxLength={512} value={reason} onChange={e => { setReason(e.target.value); setRetainMethod(false); setRetainCounterexample(false); setAllowCounterexampleBorrow(false); }}/></label>
            <label>理由来源 <input maxLength={256} placeholder="留空为记录人" value={reasonAuthor} onChange={e => setReasonAuthor(e.target.value)}/></label>
            <label>对照引用备注（不保存画面）<input maxLength={128} value={comparisonId} onChange={e => setComparisonId(e.target.value)}/></label>
            {scope !== 'style' && <label>剧情用途（选填）<input maxLength={256} value={purpose} onChange={e => setPurpose(e.target.value)}/></label>}
            <label>适用条件<input maxLength={256} value={conditions} onChange={e => { setConditions(e.target.value); setRetainMethod(false); setRetainCounterexample(false); setAllowCounterexampleBorrow(false); }}/></label>
            <label>用途<select value={usage} onChange={e => { setUsage(e.target.value === 'example' ? 'example' : 'counterexample'); setRetainMethod(false); setRetainCounterexample(false); setAllowCounterexampleBorrow(false); setShareScene(false); }}>
              <option value="example">可复用</option><option value="counterexample">反例</option>
            </select></label>
            <label>范围<select value={scope} onChange={e => { if (finishedJobId.trim() && ((scope === 'work-motion') !== (e.target.value === 'work-motion'))) { latestReviewIntent.current = ''; setReviewed(undefined); } setScope(e.target.value === 'work' ? 'work' : e.target.value === 'work-motion' ? 'work-motion' : e.target.value === 'style' ? 'style' : e.target.value === 'habit' ? 'habit' : 'series'); setMotionRecipient(''); setClassifiedSelection(undefined); setRetainMethod(false); setRetainCounterexample(false); setAllowCounterexampleBorrow(false); setShareScene(false); }}>
              <option value="series">本系列</option><option value="work">仅本集</option><option value="style">指定风格</option><option value="habit">定时表演习惯</option>
              {handoffRecipients.length > 0 && <option value="work-motion">另一作品仅借动作</option>}
            </select></label>
            {scope === 'work-motion' && <label>接收作品<select value={motionRecipient} onChange={e => setMotionRecipient(e.target.value)}>
              <option value="">选择接收作品</option>{handoffRecipients.map(row =>
                <option key={row.episodeId} value={row.episodeId}>{row.label}</option>)}
            </select></label>}
            {scope === 'habit' && <>
              <label>习惯键（试演和开镜查询用同一键）<input maxLength={256} value={habitKey} onChange={e => setHabitKey(e.target.value)}/></label>
              <label>适用范围<select value={habitTarget} onChange={e => { setHabitTarget(e.target.value as typeof habitTarget); setClassifiedSelection(undefined); setClassifiedLabel(''); }}>
                <option value="shot">仅本镜</option><option value="work">仅本集</option><option value="character">同系列角色</option><option value="series">系列通用</option>
                {classifiedRecipients.length > 0 && <><option value="genre">指定题材</option><option value="studio">个人工作室</option></>}
              </select></label>
              {habitTarget === 'character' && <label>本段已绑定角色<select value={habitIdentity} onChange={e => setHabitIdentity(e.target.value)}>
                <option value="">请选择</option>{habitActors.map(actor => <option key={actor.identityId} value={actor.identityId}>{actor.label} · {actor.identityId}</option>)}
              </select></label>}
              {classifiedHabit && <>
                <label>{habitTarget === 'genre' ? '题材名称' : '工作室名称'}<input maxLength={256} value={classifiedLabel}
                  onChange={e => setClassifiedLabel(e.target.value)}/></label>
                <fieldset><legend>明确授权经验的作品（最多16部）</legend>
                  {classifiedRecipients.map(row => {
                    const key = memberKey(row);
                    const checked = memberKeys.includes(key);
                    return <label key={key}><input type="checkbox" checked={checked}
                      disabled={!checked && (memberKeys.length >= 16 || classifiedMembers.some(member => member.projectId === row.projectId))}
                      onChange={e => setClassifiedSelection({ context: classifiedContext,
                        keys: e.target.checked ? [...memberKeys, key] : memberKeys.filter(value => value !== key) })}/>
                      {row.label}</label>;
                  })}
                </fieldset>
                <p>题材或工作室名称不会自动授权其他作品；仅向所选作品提供经验提示，不授原动作或私有依据的读取权。</p>
              </>}
              <label>故事时间起（含）<input type="number" min={0} value={habitStart} onChange={e => setHabitStart(e.target.value)}/></label>
              <label>故事时间止（不含）<input type="number" min={1} value={habitEnd} onChange={e => setHabitEnd(e.target.value)}/></label>
              <p>临时例外选“仅本镜”与“反例”；长期转变设置新的故事区间；并列变体使用不同习惯键。</p>
            </>}
            {(scope === 'series' || scope === 'work') && reviewCurrent && !!reviewed?.sceneContextHash &&
              <label><input type="checkbox" checked={shareScene} onChange={e => setShareScene(e.target.checked)}/>
                同时允许在该范围回看已核对整镜及机位、音轨线索</label>}
            {(scope === 'series' || scope === 'work') && usage === 'counterexample' && reviewCurrent && <>
              <label><input type="checkbox" checked={retainCounterexample} onChange={e => setRetainCounterexample(e.target.checked)}/>缺源时仍可查这条反例理由（仅文字）</label>
              <label><input type="checkbox" checked={allowCounterexampleBorrow} onChange={e => setAllowCounterexampleBorrow(e.target.checked)}/>可为明确新用途只借本段动作，不改变原否决</label>
            </>}
            {scope === 'style' && <>
              <label>风格<input maxLength={256} value={style} onChange={e => { setStyle(e.target.value); setRetainMethod(false); setRetainCounterexample(false); setAllowCounterexampleBorrow(false); }}/></label>
              <label>本次选择<input maxLength={256} placeholder="这次要达到的目的（选填）" value={stylePurpose}
                onChange={e => setStylePurpose(e.target.value)}/></label>
              <label>选择依据<select value={styleMotive} onChange={e => { setStyleMotive(e.target.value === 'intentional' ? 'intentional' :
                e.target.value === 'constraint' ? 'constraint' : ''); setRetainMethod(false); setRetainCounterexample(false); setAllowCounterexampleBorrow(false); }}>
                <option value="">未分类</option><option value="intentional">有意采用</option><option value="constraint">受时间或素材限制</option>
              </select></label>
              {styleMotive && <label>例外<input maxLength={256} value={styleException} onChange={e => setStyleException(e.target.value)}/></label>}
            </>}
            {scope !== 'habit' && scope !== 'work-motion' && usage === 'example' && (scope !== 'style' || styleMotive !== 'constraint') && reviewCurrent &&
              <label><input type="checkbox" checked={retainMethod} onChange={e => setRetainMethod(e.target.checked)}/>
                例片失效时仍可在所选范围阅读这条理由</label>}
            {scope !== 'work-motion' && <>
              <label>正式成片（选填）<select value={finishedJobId} disabled={busy}
                onChange={e => { latestReviewIntent.current = ''; setFinishedJobId(e.target.value); setReviewed(undefined); }}>
                <option value="">只评审工程内选段</option>
                {finishedEntries.map(row => <option key={row.jobId} value={row.jobId}>{row.outputPath.split(/[\\/]/u).at(-1)} · {row.completedAt ?? row.capturedAt}</option>)}
              </select></label>
              {finishedOffset !== null && <Button variant="secondary" disabled={busy || finishedLoading} onClick={() => void loadFinishedEntries()}>
                {finishedOffset === 0 ? '查看已完成成片' : '查看更多成片'}</Button>}
              {finishedUnavailable && <p>暂时无法读取正式成片列表；仍可仅评审工程内选段。</p>}
              {finishedOffset === null && !finishedEntries.length && <p>未找到可选的本工程完整成片。</p>}
            </>}
            {reviewCurrent && reviewed?.finishedEvidence && scope !== 'work-motion' && <p>已核对成片帧 {reviewed.finishedEvidence.startFrame}–{reviewed.finishedEvidence.endFrame}（不含终点），与本次保存版本一致。导出运镜：{reviewed.finishedEvidence.cameraMode === 'speaker-focus' ? '讲话人聚焦' : '静态'}；不代表创作观影验收。</p>}
            <Button variant="secondary" disabled={!named} onClick={() => void operate('review')}>确认评审此已保存片段</Button>
            <Button disabled={!named || !reviewCurrent || !reason.trim() || !conditions.trim() || (scope === 'style' && !styleTag) || (scope === 'habit' && !habitValid) || (scope === 'work-motion' && !motionRecipientValid)}
              onClick={() => void operate('approve')}>认可本段</Button>
          </div>
        </details>
        {current && <div className="performance-note-row">
          {(current.scopedApprovals?.length ? current.scopedApprovals : current.approval ? [current.approval] : [])
            .map((approval, index) => <Button key={index} variant="secondary" disabled={!ready}
              onClick={() => void operate('withdraw', approval)}>撤认 · {
                approval.scope.kind === 'habit' ? habitScopeLabel(approval.scope) : approval.scope.kind === 'style' ? approval.scope.label : approval.scope.kind === 'series' ? '系列' : approval.scope.kind === 'work-motion' ? '仅借动作 · ' + (recipientLabels.get(approval.scope.episodeId) ?? '原接收作品') : '本集'} · {
                approval.performance?.usage === 'counterexample' ? '反例' : '可复用'}{approval.finishedEvidence && ' · 成片证据 ' +
                  (approval.finishedEvidenceSource === 'same-saved-version' ? '同保存版本（当前文件未复查）' : '旧版或不可核实')}</Button>)}
        </div>}
        {!!current?.approvalHistory?.length && <details><summary>历史认可</summary>
          <ul>{current.approvalHistory.map((row, index) => <li key={index}>
            {row.note || '未附理由'} · {row.performance?.reasonAuthor ?? row.director} · {
              row.outcome === 'source-replaced' ? '源版本已换' : row.outcome === 'withdrawn' ? '已撤认' : '已更新'}
            {row.finishedEvidence && <span> · 历史成片帧 {row.finishedEvidence.startFrame}–{row.finishedEvidence.endFrame}（不含终点）</span>}
            <Button variant="secondary" disabled={!ready} onClick={() => void operate('preview', undefined, index)}>查看清理影响</Button>
          </li>)}</ul>
        </details>}
        {removal && <p>将清理 {removal.approvalCount} 条历史认可，保留 {removal.actualUseCount} 条正式使用记录，不改旧工程。
          <Button variant="secondary" disabled={!ready || !removal.canClear} onClick={() => void operate('clear')}>清理历史</Button></p>}
      </>}
      <section aria-label="开镜习惯">
        <h3>开镜习惯</h3>
        <label>习惯键<input value={receivingHabit} maxLength={256} onChange={e => setReceivingHabit(e.target.value)}/></label>
        <label>当前故事时间（可输入闪回）<input type="number" min={0} value={storyTime} onChange={e => setStoryTime(e.target.value)}/></label>
        {currentRecommendations?.habit && <>
          <p>{({ recommended: '适用', exception: '局部例外，保留原习惯', conflict: '同级冲突，需人工处理', unverified: '来源未核对', 'no-applicable': '无适用习惯', 'opening-unverified': '开镜未核对' } as Record<string,string>)[currentRecommendations.habit.status]}</p>
          <ul>{currentRecommendations.habit.candidates.map((row, i) => <li key={i}>{row.approval.note} · {row.sourceDetails?.episodeLabel ?? row.episodeId} · {row.sourceDetails?.shotName} · {row.sourceDetails?.layerName} · {row.sourceDetails?.actionName}
              <details><summary>原记录定位（只读）</summary>{row.resourceRecordId} · 镜头 {row.approval.performance?.shotId} · 图层 {row.approval.performance?.layerId} · 事件 {row.approval.performance?.eventId} · {row.approval.performance?.startMs}–{row.approval.performance?.endMs} ms</details></li>)}
            {currentRecommendations.habit.classifiedHints?.map((row,i)=><li key={'classified-'+i}>{row.yielded ? '较低范围让位：' : ''}{row.kind==='genre'?'题材':'工作室'}「{row.label}」 · {row.usage==='counterexample'?'避用提示':'获准经验提示'} · 未授原动作或私有依据的读取权</li>)}
            {currentRecommendations.habit.yielded.map((row, i) => <li key={i}>较低范围让位：{row.recommendation.approval.note} · {row.recommendation.sourceDetails?.episodeLabel ?? row.recommendation.episodeId} · {row.recommendation.sourceDetails?.shotName}</li>)}</ul>
        </>}
      </section>
      {(!!retainedPage?.retainedMethods.length || retainedOffset > 0) && <section aria-label="已认可的文字手法">
        <h3>已认可的文字手法</h3>
        {!!retainedPage?.retainedMethods.length && <ul>{retainedPage.retainedMethods.map((method, index) => <li key={`${method.resourceRecordId}:${index}`}>
          {method.text} · {{
            verified: '已核对例片记录', unavailable: '原工程不可读，例片不能借',
            mismatched: '原工程身份不符，例片不能借', stale: '旧例片已失效',
            excluded: '此范围已停荐例片', withdrawn: '已撤回例片认可', 'not-checked': '例片未核对',
          }[method.sourceEvidence]}
          {method.methodRef && <MethodEvidenceControls key={recommendationContext + ':' + method.methodRef} method={method}
            positives={retainedPage.recommendations} counters={retainedPage.counterexamples} disabled={busy || snapshot.dirty}
            run={async command => {
              if (!seriesId || !episodeId) throw Error('当前分集已变化，请刷新。');
              setBusy(true); setIssue('');
              try { return await send(editorScope, { ...command, name: 'series.continuity', seriesId, episodeId,
                ...(receivingStyleTag && { recommendationStyle: receivingStyleTag }) }); }
              finally { setBusy(false); }
            }} />}
        </li>)}</ul>}
        {retainedPage?.retainedNextOffset != null && <Button variant="secondary" disabled={busy}
          onClick={() => setMethodPage({ context: recommendationContext, offset: retainedPage.retainedNextOffset! })}>下一页说明</Button>}
        {retainedOffset > 0 && <Button variant="secondary" disabled={busy}
          onClick={() => setMethodPage(undefined)}>返回首批说明</Button>}
      </section>}
      {receivingStyleTag && currentRecommendations?.styleSourceLimit && <p>此风格的表演来源超过 24 集，暂不生成归纳建议。</p>}
      {currentRecommendations && currentRecommendations.styleSuggestions.length > 0 && <section aria-label="待确认的风格建议">
        <h3>待确认的风格建议</h3>
        <p>来自重复的明确选择。不会更改本集或长期默认。</p>
        {currentRecommendations.styleSuggestions.map(suggestion => <details key={JSON.stringify([suggestion.style, suggestion.purpose, suggestion.conditions])}>
          <summary>{[...new Set([suggestion.purpose.trim(), suggestion.conditions.trim()].filter(Boolean))].join(' · ')}</summary>
          {([['正例', suggestion.examples], ['反例', suggestion.counterexamples], ['受限选择', suggestion.constraints]] as const)
            .map(([title, evidence]) => evidence.length > 0 && <div key={title}><strong>{title}</strong><ul>
              {evidence.map(row => <li key={row.resourceRecordId}>{row.reason}（{row.reasonAuthor}）{
                row.exception ? ' · 例外：' + row.exception : ''}</li>)}
            </ul></div>)}
          {episodeId && <StyleDecisionControls key={suggestion.reviewToken + (suggestion.dispositionHash ?? '')} suggestion={suggestion}
            episodeId={episodeId} shotId={shotId} disabled={busy || snapshot.dirty || suggestion.style !== receivingStyleTag} submit={command => void decideSuggestion(command)}/>}
          {!suggestion.disposition && <Button variant="secondary" disabled={busy || suggestion.style !== receivingStyleTag}
            onClick={() => void rejectStyleSuggestion(suggestion)}>本集否决这条建议</Button>}
        </details>)}
      </section>}
      {!!currentRecommendations?.styleDecisions.length && <section aria-label="已保存的风格决定"><h3>已保存的风格决定</h3>
        {currentRecommendations.styleDecisions.map(decision => <div key={decision.key}>
          <p>{decision.method} · {decision.director} · {({ held: '猜想（不生效）', 'local-approved': '局部认可', activated: '长期启用记录', discarded: '已放弃' })[decision.state]}</p>
          {(decision.hadHabit || decision.habit) && <p>{decision.habitRecordStatus === 'changed' ? '后来已手工修改' :
            decision.habitRecordStatus === 'withdrawn' ? '原习惯认可已撤回或来源更换' : decision.habit ? '开镜时重新核对来源及适用范围' : '历史习惯来源不再可核对，保留原决定记录'}</p>}
          {([['历史正例', decision.examples], ['历史反例', decision.counterexamples], ['历史受限选择', decision.constraints]] as const)
            .map(([title, evidence]) => evidence.length > 0 && <p key={title}><small>{title}：{evidence.map(row => {
              const status = { verified: '仍有效', excluded: '本次不适用／停荐', withdrawn: '已撤认', stale: '来源或版本失效', unavailable: '来源不可用', 'not-checked': '尚未核对' }[row.evidenceStatus] ?? '历史记录，尚未核对';
              return [status, row.reason, row.reasonAuthor].filter(Boolean).join(' · ');
            }).join('；')}</small></p>)}
          {decision.state !== 'discarded' && <Button variant="secondary" disabled={busy || snapshot.dirty} onClick={() => void withdrawDecision(decision)}>撤回这份决定</Button>}
        </div>)}
      </section>}
      {seriesId && episodeId && <StyleBackupControls key={recommendationContext} decisions={currentRecommendations?.styleDecisions ?? []}
        disabled={busy || snapshot.dirty} run={async command => {
          setBusy(true); setIssue('');
          try { return await send(editorScope, { ...command, name: 'series.continuity', seriesId, episodeId }); }
          finally { setBusy(false); }
        }} onRestored={() => { setIssue('已仅恢复一条历史决定，未重新启用习惯。'); refreshRecords(value => value + 1); }}/>}
      <section aria-label="推荐意图">
        <label>推荐意图<select value={echo ? 'intentional-echo' : recommendationMode}
          onChange={event => { const mode = event.target.value; if (mode === 'intentional-echo') return;
            setEchoSelection(undefined); setRecommendationMode(mode as typeof recommendationMode); }}>
          <option value="balanced">平衡</option><option value="stable">稳定复用</option><option value="explore">探索</option>
          <option value="least-adjustment">少改动</option>
          {echo && <option value="intentional-echo">刻意呼应已选片段</option>}
        </select></label>
        {echo && <Button variant="secondary" onClick={() => setEchoSelection(undefined)}>解除指定呼应</Button>}
        {!echo && currentRecommendations?.recommendations.some(row => row.echoRef && ignored.includes(ignoreKey(row.echoRef))) &&
          <Button variant="secondary" onClick={() => setIgnored([])}>恢复本次略过</Button>}
        {currentRecommendations?.echoUnavailable && <p>指定的呼应片段已不可核对或不再适用，未替换为其他演法。</p>}
        {currentRecommendations?.recommendationIncomplete && <p>部分来源未能核对，本次仅比较已核对的获准候选。</p>}
      </section>
      {currentRecommendations && <section aria-label="可借演法">
        {([['可借演法', currentRecommendations.recommendations.filter(row => echo || !row.echoRef || !ignored.includes(ignoreKey(row.echoRef)))], ['反例', currentRecommendations.counterexamples],
          ['已停荐', currentRecommendations.excludedRecommendations]] as const).map(([title, rows]) =>
          rows.length > 0 && <div key={title}><h3>{title}</h3><ul>{rows.map((row, index) =>
            <li key={`${row.resourceRecordId}:${index}`}>
              {row.approval.note || '未附理由'} · {row.approval.performance?.conditions || row.approval.director}
              {row.sourceDetails && <p><small>{row.sourceDetails.episodeLabel} · {row.sourceDetails.shotName} · {row.sourceDetails.layerName} · {row.sourceDetails.actionName}
                {row.approval.performance && ' · ' + row.approval.performance.startMs + '–' + row.approval.performance.endMs + ' ms'}</small></p>}
              {row.usageEvidence && <p><small>{row.usageEvidence.status === 'not-recorded' ? '没有原生使用回执，历史用量未知' :
                '已核对动作使用 ' + row.usageEvidence.verifiedCount + ' 次' + (row.usageEvidence.status === 'partial' ? '（尚有缺项）' : '（仅已登记回执）')}
                {row.cost === 'unmeasured' && !row.adjustmentCost && ' · 制作成本未测'}</small></p>}
              {row.adjustmentCost && <details><summary>{row.adjustmentCost.estimate.status === 'estimated'
                ? '估计需核对 ' + row.adjustmentCost.estimate.stepCount + ' 类步骤' : '本次调整工作量未知'}</summary>
                {row.adjustmentCost.estimate.status === 'estimated' && <ul>{row.adjustmentCost.estimate.steps.map(step =>
                  <li key={step.kind}>{({ 'review-conditions': '核对认可适用条件', 'fit-duration': '调整片段时长',
                    'review-playback': '核对变速、倒放及源段范围',
                    'check-actor-compatibility': '核对目标演员兼容性', rehearse: '试演并核对实际效果' })[step.kind]}
                    {step.differenceMs !== undefined && '（目标区间相差 ' + step.differenceMs + ' ms）'}
                    {step.mapping === 'unknown' && '（实际造型及部件／骨骼映射工作量未知）'}</li>)}</ul>}
                {row.adjustmentCost.observed.status !== 'unknown' ? <p><small>已核对动作使用整段 {row.adjustmentCost.observed.sampleCount} 次
                  {row.adjustmentCost.observed.status === 'partial' && '（部分回执）'}；与原出场相比，时长不同 {row.adjustmentCost.observed.changedDuration} 次，
                  播放参数不同 {row.adjustmentCost.observed.changedPlayback} 次。
                  {row.adjustmentCost.observed.modifiedBorrow !== undefined && ' 借动作后改动 ' + row.adjustmentCost.observed.modifiedBorrow + ' 次，原样 ' + row.adjustmentCost.observed.asImportedBorrow + ' 次。'}
                  {!!row.adjustmentCost.observed.borrowEvidenceUnknown && ' ' + row.adjustmentCost.observed.borrowEvidenceUnknown + ' 次无明确借用适配凭证。'}</small></p>
                  : <p><small>没有可核对的动作调整记录。</small></p>}
                <small>已测为正式记录差异，不是人工工时；估计步骤不是时长或费用，实际制作耗时未知。</small>
              </details>}
              {title === '可借演法' && row.echoRef && !echo && (
                <select aria-label={'本集复用偏好 · ' + (row.sourceDetails?.actionName ?? row.resourceRecordId)}
                  value={row.repetition ?? 'auto'} disabled={busy}
                  onChange={event => row.echoRef && void changeRepetition(row.echoRef,
                    event.currentTarget.value as SeriesRepetition | 'auto' | 'skip')}>
                  <option value="auto">随推荐排序</option><option value="signature">招牌</option>
                  <option value="occasional">偶用</option><option value="avoid-repeat">避免重复</option>
                  <option value="skip">这次略过</option>
                </select>
              )}
              {title === '可借演法' && row.echoRef && !echo && <Button variant="secondary" disabled={busy}
                onClick={() => row.echoRef && setEchoSelection({ context: echoContext, reference: row.echoRef })}>指定刻意呼应</Button>}
              {title !== '已停荐' || row.excludedInCurrentWork
                ? <Button variant="secondary" disabled={busy} onClick={() => void toggleRecommendation(row.resourceRecordId, title !== '已停荐')}>
                  {title === '已停荐' ? '恢复本集推荐' : '仅在本集停荐'}</Button>
                : <small>由其他适用范围停荐</small>}
            </li>)}</ul></div>)}
      </section>}
    </>}
  </dialog>{confirmDialog}</>;
}
