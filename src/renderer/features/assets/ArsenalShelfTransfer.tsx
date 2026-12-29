import { useState } from 'react';
import { ArrowLeft, ArchiveRestore, FolderSync, Save } from 'lucide-react';
import type { ArsenalVisualDevicePreference, ArsenalVisualWorkload, ResourceLibraryNativeRequest, ResourceLibraryNativeResponse } from '../../../shared/resource-library-api';
import { Button, IconButton } from '../../ui';
import { categoryNames, names as fieldNames } from './ArsenalDossier';
import { orientations } from '../../../shared/arsenal-dossier-labels';

type Request = Extract<ResourceLibraryNativeRequest, { kind: 'shelf-transfer' }>;
type Mode = Request['mode'];
type Plan = Extract<ResourceLibraryNativeResponse, { status: 'shelf-transfer' }> & { mode: Mode; ids: string[]; includeKnowledge: boolean; knowledgeOnly: boolean; knowledgeDossierIds?: string[]; knowledgeHandoff?: boolean };
const sameSelection = (a: string[], b: string[]) => a.length === b.length && a.every(id => b.includes(id));
const labels = { backup: '备份', restore: '恢复', relocate: '迁移' };
const errors = { conflicts: '冲突', missing: '缺件', changed: '已变化', unverified: '待核对' };
const pairReasons = { 'link-state': '关联与解除记录冲突', 'link-notes': '配图备注不一致', 'link-local': '本机有其他版本的决定', 'dossier-local': '用途档案历史冲突', 'author-local': '作者摘录或解除决定冲突' };
const cardReasons = { 'incoming-actor': '同批演员冲突', 'target-actor': '本机演员冲突', 'existing-actor': '同帧演员冲突', 'duplicate-frame': '重复画格' };
function size(n: number) {
  return n < 1024 * 1024 ? (n / 1024).toFixed(1) + ' KB' : (n / 1024 / 1024).toFixed(1) + ' MB';
}

export function ArsenalShelfTransfer({ libraryToken, offline, onOpen, onClose, onRestore }: {
  libraryToken: string; offline: boolean; onOpen?(plan: string): void; onClose(): void; onRestore(): void;
}) {
  const [current, setCurrent] = useState<Plan>();
  const [done, setDone] = useState(false);
  const [needsPreview, setNeedsPreview] = useState(false);
  const [chosen, setChosen] = useState<string[]>([]);
  const [includeKnowledge, setIncludeKnowledge] = useState(false);
  const [knowledgeOnly, setKnowledgeOnly] = useState(false);
  const [dossiers, setDossiers] = useState<string[]>();
  const [offset, setOffset] = useState(0);
  const [issue, setIssue] = useState(0);
  const [sourceOffset, setSourceOffset] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [cache, setCache] = useState<Extract<ResourceLibraryNativeResponse, { status: 'arsenal-cache' }>>();
  const report = current?.report;
  const handoff = current?.knowledgeHandoff === true;
  const total = report ? Math.max(0, report.total - (current?.mode === 'restore' && current.ids.length ? 0 : report.damaged)) : 0;
  const handoffRows = report?.knowledgeDossiers?.samples, handoffIds = current?.knowledgeDossierIds;
  const handoffReviewed = !handoff || !!handoffIds?.length && !!handoffRows &&
    sameSelection(handoffRows.map(row => row.id), handoffIds) &&
    handoffRows.every(row => row.handoffValues !== undefined &&
      (!row.handoffValues.length || row.handoffValues.length === row.records));
  const previewReady = !!current && handoffReviewed && !needsPreview && sameSelection(current.ids, chosen) && current.includeKnowledge === includeKnowledge && current.knowledgeOnly === knowledgeOnly &&
    (dossiers === undefined ? current.knowledgeDossierIds === undefined : !!dossiers.length &&
      !!current.knowledgeDossierIds && sameSelection(current.knowledgeDossierIds, dossiers));

  async function request(mode: Mode, submit: boolean | 'adopt' = false, sampleOffset = 0, issueOffset = 0, ids = current?.ids ?? [], knowledgeDossierIds = current?.knowledgeDossierIds, knowledgeSourceOffset = 0, knowledgeHandoff = handoff) {
    const apply = !!submit;
    const withKnowledge = knowledgeHandoff || includeKnowledge;
    const onlyKnowledge = knowledgeHandoff || knowledgeOnly;
    if (onlyKnowledge) ids = [];
    if (!((mode === 'restore' || knowledgeHandoff) && onlyKnowledge && withKnowledge) || !knowledgeDossierIds?.length) knowledgeDossierIds = undefined;
    setBusy(true);
    setError('');
    try {
      const reply = await window.pandaStage.projectResourceImport.library!({
        kind: 'shelf-transfer', mode, libraryToken, plan: current?.plan, apply, sampleOffset, issueOffset, knowledgeSourceOffset, ...(withKnowledge ? { includeKnowledge: true } : {}), ...(onlyKnowledge ? { knowledgeOnly: true } : {}),
        ...(knowledgeHandoff ? { knowledgeHandoff: true } : {}),
        ...(submit === 'adopt' && { adoptDossier: comparison!.priorId }),
        ...(ids.length ? { ids } : {}), ...(knowledgeDossierIds?.length ? { knowledgeDossierIds } : {}),
      });
      if (reply.status === 'error') throw Error(reply.message);
      if (reply.status !== 'shelf-transfer') { if (current) setNeedsPreview(true); return; }
      setNeedsPreview(false);
      setCurrent({ ...reply, mode, ids: [...ids], includeKnowledge: withKnowledge, knowledgeOnly: onlyKnowledge, knowledgeDossierIds, knowledgeHandoff });
      if (knowledgeHandoff && !current?.knowledgeHandoff) {
        setIncludeKnowledge(true); setKnowledgeOnly(true); setDossiers([]);
      }
      setOffset(sampleOffset);
      setIssue(issueOffset);
      setSourceOffset(knowledgeSourceOffset);
      setDone(apply);
      if (apply && mode === 'restore') onRestore();
    } catch (e) {
      if (current) setNeedsPreview(true);
      setError(e instanceof Error ? e.message : '请重新选择文件。');
    } finally { setBusy(false); }
  }
  async function cacheOperation(action: Extract<ResourceLibraryNativeRequest, { kind: 'arsenal-cache' }>['action'], budgetMiB?: number, visualWorkload?: ArsenalVisualWorkload, visualDevicePreference?: ArsenalVisualDevicePreference) {
    setBusy(true);
    setError('');
    try {
      const reply = await window.pandaStage.projectResourceImport.library!({ kind: 'arsenal-cache', action, budgetMiB, libraryToken, ...(visualWorkload ? { visualWorkload } : {}), ...(visualDevicePreference ? { visualDevicePreference } : {}) });
      if (reply.status === 'error') throw Error(reply.message);
      if (reply.status === 'arsenal-cache') setCache(reply);
    } catch (e) { setError(e instanceof Error ? e.message : '无法保存缓存设置。'); }
    finally { setBusy(false); }
  }

  const knowledge = report?.knowledge;
  const knowledgeCount = knowledge ? knowledge.actorHistory + knowledge.taxonomy + knowledge.links + knowledge.trials + knowledge.suggestions + (knowledge.dossiers ?? 0) + (knowledge.authorNotes ?? 0) : 0;
  const actionableKnowledge = knowledgeCount - (knowledge?.pending ?? 0) - (knowledge?.conflicts ?? 0);
  const selected = !done && previewReady && current?.mode === 'restore' && dossiers?.length === 1
    ? report?.knowledgeDossiers?.samples.find(row => row.id === dossiers[0]) : undefined;
  const comparison = selected?.comparison;
  const displayValue = (value: string | number) => selected?.field === 'orientation'
    ? orientations[value as keyof typeof orientations] ?? value : value;
  const canOpen = current?.mode === 'relocate' && done && onOpen && report && (report.added + report.filters + report.existing + (knowledge?.added ?? 0) + (knowledge?.existing ?? 0) > 0);
  return <div className="arsenal-transfer" onKeyDown={event => {
    if (event.key === 'Escape') { event.stopPropagation(); if (!busy) onClose(); }
  }}>
    <div className="arsenal-transfer-tools">
      <IconButton icon={<ArrowLeft size={16} />} aria-label="返回选集" title="返回选集" variant="secondary" disabled={busy} onClick={onClose} />
      <strong>{current ? current.label : '备份与迁移'}</strong>
    </div>
    {!done && !handoff && <label title="只附带选中卡片的修正记录；全部选集另含词表、用途档案、作者摘录、已核对的配套关系与历史试演。">
      <input type="checkbox" aria-label="附带辅助知识" checked={includeKnowledge} disabled={busy} onChange={event => { setIncludeKnowledge(event.target.checked); if (!event.target.checked) { setKnowledgeOnly(false); setDossiers(undefined); } }} />
      附带辅助知识
    </label>}
    {!done && !handoff && includeKnowledge && <label title="只传输不依赖选集卡片的辅助知识；不含卡片、演员修正与筛选。">
      <input type="checkbox" aria-label="仅辅助知识" disabled={busy} checked={knowledgeOnly} onChange={event => { setKnowledgeOnly(event.target.checked); setChosen([]); setDossiers(undefined); }} />仅辅助知识
    </label>}
    {!current ? <div className="arsenal-transfer-tools">
      <Button variant="secondary" disabled={busy} onClick={() => void request('backup')}><Save size={16} />备份选集</Button>
      <Button variant="secondary" disabled={busy || offline} onClick={() => void request('backup', false, 0, 0, [], undefined, 0, true)}>知识交接包</Button>
      {!offline && <Button variant="secondary" disabled={busy} onClick={() => void request('restore')}><ArchiveRestore size={16} />恢复选集</Button>}
      <Button variant="secondary" disabled={busy} onClick={() => void request('relocate')}><FolderSync size={16} />整库搬家</Button>
      <Button variant="secondary" disabled={busy} onClick={() => void cacheOperation('status')}>资料存放与缓存</Button>
    </div> : report && <>
      <div className="arsenal-transfer-stats" role="status">
        <strong>{current.knowledgeOnly ? (done ? '已' + labels[current.mode] + ' ' + (knowledge?.added ?? 0) + ' 条辅助知识' : '仅辅助知识') : done ? '已' + labels[current.mode] + ' ' + report.added + ' 项' : report.total + ' 项'}</strong>
        {!!report.bytes && (!handoff || !!current.knowledgeDossierIds?.length) && <span>{current.mode === 'restore' && '备份文件 '}{size(report.bytes)}</span>}
        {!!report.filters && !current.ids.length && <span>筛选 {report.filters}</span>}
        {!!report.existing && <span>已有 {report.existing}</span>}
        {!!report.detached && <span>仅封面 {report.detached}</span>}
        {!!report.damaged && <span>损坏 {report.damaged}</span>}
        {current.mode === 'relocate' && !done && <span>可迁 {report.matched}</span>}
        {current.mode !== 'relocate' && !done && <span>不含原件</span>}
      </div>
      <p>{handoff ? '仅保存明确选定且核对过原件的用途档案。保留更正链，隐藏私人备注；不附原件、缓存或使用权。' : <>{current.knowledgeOnly ? '知识备份（无原件）' : current.ids.length ? '所选资源的封面与本地记录（非可编辑资源包）' : '选集与本地记录迁移（非完整工程迁移包）'}。仅供本机恢复或个人设备搬迁，可能包含私人批注与试演反馈，不是对外交接包；不自动转移使用权。</>}</p>
      {!knowledge && <span>仅选集、小图与筛选；未附辅助知识。</span>}
      {knowledge && <details open>
        <summary>辅助知识 · {knowledgeCount} 条</summary>
        <div>演员修正 {knowledge.actorHistory} · 词表 {knowledge.taxonomy} · 关联 {knowledge.links + knowledge.suggestions} · 历史试演 {knowledge.trials} · 用途档案 {knowledge.dossiers ?? 0} · 作者摘录 {knowledge.authorNotes ?? 0}</div>
        <div>已处理 {knowledge.added} · 已有或重复 {knowledge.existing} · 待原件 {knowledge.pending} · 冲突 {knowledge.conflicts} · 损坏 {knowledge.damaged}</div>
        {current.ids.length > 0 && <span>所选范围仅附演员修正。</span>}
        <span>不含原件、缓存、助手授权、作品绑定、已入镜凭证及其关联档案。接收方须另行核对使用权；用途档案和作者摘录恢复时须核实原件。</span>
        {current.knowledgeOnly && <span>不含选集卡片、演员修正和筛选。</span>}
      </details>}
      {!!report.knowledgeSources?.total && <details>
        <summary>知识来源 · {report.knowledgeSources.total} 项（使用权须另核）</summary>
        {report.knowledgeSources.samples.map(row => <div key={JSON.stringify([row.relativePath, row.archiveEntry])}>{[row.relativePath, row.archiveEntry].filter(Boolean).join(' / ')}
          {' · '}{row.availability === 'verified' ? '本次已核对原件版本' : row.availability === 'pending' ? '缺件或版本待查' : '原件待核对'}</div>)}
        {!done && <div className="arsenal-transfer-tools">
          {sourceOffset > 0 && <Button variant="secondary" disabled={busy} onClick={() => void request(current.mode, false, offset, issue, current.ids, current.knowledgeDossierIds, sourceOffset - 48)}>上一批知识来源</Button>}
          {sourceOffset + report.knowledgeSources.samples.length < report.knowledgeSources.total && <Button variant="secondary" disabled={busy} onClick={() => void request(current.mode, false, offset, issue, current.ids, current.knowledgeDossierIds, sourceOffset + 48)}>下一批知识来源</Button>}
        </div>}
      </details>}
      {!done && (current.mode === 'restore' || handoff) && current.knowledgeOnly && knowledgeOnly && report.knowledgeDossiers && <details open>
        <summary>用途档案更正链 · {report.knowledgeDossiers.total} 组</summary>
        {dossiers === undefined && !handoff ? <Button variant="secondary" disabled={busy || !report.knowledgeDossiers.total}
          onClick={() => setDossiers([])}>只恢复选中的用途档案</Button> : <>
          <div>已选 {dossiers?.length ?? 0} / 48 组；每组包含完整更正历史，不{handoff ? '交接' : '恢复'}其他知识。</div>
          <div className="arsenal-transfer-samples">
            {report.knowledgeDossiers.samples.map(row => <label key={row.id}>
              <input type="checkbox" disabled={busy || (!dossiers?.includes(row.id) && (dossiers?.length ?? 0) >= 48)}
                checked={dossiers?.includes(row.id) ?? false} onChange={() => setDossiers(existing => existing?.includes(row.id)
                  ? existing.filter(id => id !== row.id) : [...(existing ?? []), row.id])} />
              <span>{categoryNames[row.category as keyof typeof categoryNames] ?? row.category} · {fieldNames[row.field as keyof typeof fieldNames] ?? row.field} · {row.records} 条历史</span>
              <small>{[row.relativePath, row.archiveEntry].filter(Boolean).join(' / ')} · 原件版本 {row.sourceDigest.slice(0, 12)}</small>
              {handoff && row.handoffValues !== undefined && (row.handoffValues.length ? row.handoffValues.map((entry, index) =>
                <small key={index}>第 {index + 1} 条 · {entry.enteredBy === 'director' ? '导演' : '助手'} · {entry.basis === 'observed' ? '观察' : '试演'} · {new Date(entry.recordedAt).toLocaleString()} · {entry.value}</small>)
                : <small>本组未纳入交接包</small>)}
            </label>)}
          </div>
          {current.knowledgeDossierIds && <Button variant="secondary" disabled={busy}
            onClick={() => void request(current.mode, false, 0, 0, [], [])}>浏览全部档案</Button>}
          {!handoff && <Button variant="secondary" disabled={busy} onClick={() => {
            setDossiers(undefined); setNeedsPreview(true);
          }}>改为预览全部辅助知识</Button>}
        </>}
      </details>}
      {comparison && <div className="arsenal-transfer-issue" role="group" aria-label="核对用途档案">
        <strong>本机 · {displayValue(comparison.local)}</strong>
        <span>来件 · {comparison.incoming.map(displayValue).join(' → ')}</span>
      </div>}
      {!comparison && !!report.issues.length && <details open={done || report.conflicts > 0 || !!knowledge?.conflictingPairs}>
        <summary>待处理 · {report.changed + report.missing + report.conflicts + report.unverified + (knowledge?.conflictingPairs ?? 0)}</summary>
        {report.issues.map((row, i) => 'companionPath' in row
          ? <div className="arsenal-transfer-issue" key={'pair-' + (issue + i)}>
            <span>{row.conflict === 'dossier-local' ? '用途档案' : row.conflict === 'author-local' ? '作者摘录' : '配图'}</span>
            <span>{[row.relativePath, row.archiveEntry].filter(Boolean).join(' / ')} ↔ {row.companionPath}
              <br />{pairReasons[row.conflict]}，{row.records} 条{done ? '未导入' : '不导入'}。{row.conflict === 'dossier-local' || row.conflict === 'author-local' ? '保留本机记录，请核对历史依据。' : '请在配图中确认是否解除关联。'}</span>
          </div>
          : <div className="arsenal-transfer-issue" key={row.id + '-' + row.reason}
          title={[row.relativePath, row.archiveEntry].filter(Boolean).join(' / ')}>
          <span>{row.conflict ? cardReasons[row.conflict] : errors[row.reason]}</span>
          <span>{row.name}{row.frameIndex !== undefined && ' · 第 ' + (row.frameIndex + 1) + ' 帧'} · {row.relativePath}
            {row.conflict === 'existing-actor' && <> · 传入「{row.incomingActor ?? '未标注'}」，保留本机「{row.localActor ?? '未标注'}」</>}</span>
        </div>)}
        {!done && <div className="arsenal-transfer-tools">
          {issue > 0 && <Button variant="secondary" disabled={busy}
            onClick={() => void request(current.mode, false, offset, issue - 48)}>上一批异常</Button>}
          {report.next !== null && <Button variant="secondary" disabled={busy}
            onClick={() => void request(current.mode, false, offset, report.next!)}>下一批异常</Button>}
        </div>}
      </details>}
      {!done && !knowledgeOnly && !!report.samples.length && <div className="arsenal-transfer-samples">
        {report.samples.map(row => <label key={row.id} title={row.relativePath}>
          <input type="checkbox" checked={chosen.includes(row.id)} disabled={busy} onChange={() =>
            setChosen(existing => existing.includes(row.id) ? existing.filter(id => id !== row.id) : [...existing, row.id])} />
          <span>{row.name} · 第 {row.frameIndex + 1} 帧</span>
          <small>{row.relativePath}</small>
        </label>)}
      </div>}
      <div className="arsenal-transfer-tools">
        {canOpen && <Button onClick={() => onOpen(current.plan)}>打开新选集</Button>}
        {!done && <>
          {offset > 0 && <Button variant="secondary" disabled={busy}
            onClick={() => void request(current.mode, false, offset - 48, issue)}>上一页</Button>}
          {(current.knowledgeOnly ? offset + (report.knowledgeDossiers?.samples.length ?? 0) < (report.knowledgeDossiers?.total ?? 0) : offset + report.samples.length < total) && <Button variant="secondary" disabled={busy}
            onClick={() => void request(current.mode, false, offset + 48, issue)}>下一页</Button>}
          {comparison ? <>
            <Button disabled={busy} onClick={onClose}>保留本机</Button>
            <Button variant="secondary" disabled={busy} onClick={() => void request('restore', 'adopt')}>采用来件并保留历史</Button>
          </> : !previewReady ? <Button disabled={busy || dossiers?.length === 0} onClick={() => void request(current.mode, false, 0, 0, chosen, dossiers ?? [])}>
            {dossiers !== undefined ? '预览所选 ' + dossiers.length + ' 组档案' : needsPreview && sameSelection(current.ids, chosen) ? '重新预览' : knowledgeOnly ? '预览仅辅助知识' : chosen.length ? '预览所选 ' + chosen.length + ' 项' : '预览全部'}
          </Button> : <Button disabled={busy || !(report.matched + report.filters + report.detached +
            (current.mode === 'relocate' ? report.existing : 0) + actionableKnowledge)} onClick={() => void request(current.mode, true, 0, 0, chosen, dossiers ?? [])}>
            {(handoff ? '确认并保存交接' : labels[current.mode]) + (dossiers !== undefined ? '所选 ' + dossiers.length + ' 组档案' : knowledgeOnly ? '辅助知识' : chosen.length ? ' ' + chosen.length + ' 项' : '全部')}
          </Button>}
          {!knowledgeOnly && !!current.ids.length && <Button variant="secondary" disabled={busy} onClick={() => {
            setChosen([]); void request(current.mode, false, 0, 0, []);
          }}>浏览全部</Button>}
          <Button variant="secondary" disabled={busy} onClick={() => {
            setCurrent(undefined); setChosen([]); setDossiers(undefined); setNeedsPreview(false); setError('');
            if (handoff) { setIncludeKnowledge(false); setKnowledgeOnly(false); }
          }}>重选</Button>
        </>}
      </div>
    </>}
    {!current && cache && <div>
      <strong>可重建缓存</strong>
      <div title={cache.cacheDirectory}>{cache.cacheDirectory}</div>
      <div>知识与选集：{cache.knowledgeDirectory}</div>
      <div className="arsenal-transfer-tools">
        <Button variant="secondary" disabled={busy} onClick={() => void cacheOperation('choose-knowledge')}>选择知识位置</Button>
        {cache.knowledgePending && <Button variant="secondary" disabled={busy} onClick={() => void cacheOperation('cancel-knowledge')}>取消知识搬迁</Button>}
      </div>
      {cache.knowledgeQueueInitializationAvailable && <Button variant="secondary" disabled={busy} onClick={() => void cacheOperation('initialize-knowledge-queue')}>确认首次使用精查</Button>}
      {cache.knowledgeQueueRecoveryAvailable && <Button variant="secondary" disabled={busy} onClick={() => void cacheOperation('recover-knowledge-queue')}>确认找回原精查队列</Button>}
      {cache.knowledgePending && !cache.knowledgeFailure && <div role="status">待搬迁：{cache.knowledgePending}（重启时复制，保留原件）</div>}
      {cache.knowledgeUnavailable && <div role="alert">{cache.knowledgeFailure ?? '当前知识位置不可用；不会切换到旧副本。'}{cache.knowledgeResidual && <div>未完成副本：{cache.knowledgeResidual}</div>}</div>}
      {cache.resultDirectory && <>
        <div>本库制作成果：{cache.resultDirectory}</div>
        <div className="arsenal-transfer-tools">
          <Button variant="secondary" disabled={busy} onClick={() => void cacheOperation('choose-results')}>选择成果位置</Button>
          {cache.resultPending && <Button variant="secondary" disabled={busy} onClick={() => void cacheOperation('cancel-results')}>取消成果搬迁</Button>}
        </div>
        {cache.resultPending && !cache.resultFailure && <div role="status">待搬迁：{cache.resultPending}（重启时复制，保留原件）</div>}
        {cache.resultUnavailable && <div role="alert">{cache.resultFailure ?? '当前成果位置不可用；不会切换到旧副本。'}{cache.resultResidual && <div>未完成副本：{cache.resultResidual}</div>}</div>}
      </>}
      <label>SQLite 新增写入预算 <select value={cache.budgetMiB} disabled={busy}
        onChange={e => void cacheOperation('configure', Number(e.target.value))}>
        {[...new Set([16, 32, 64, 128, 192, cache.budgetMiB])].sort((a, b) => a - b)
          .map(size => <option key={size} value={size}>{size} MiB</option>)}
      </select></label>
      {cache.visualWorkload && <>
        <label>识图工作量 <select value={cache.visualWorkload} disabled={busy}
          onChange={e => void cacheOperation('configure', undefined, e.target.value as ArsenalVisualWorkload)}>
          <option value="normal">正常（默认每批 1000 件）</option>
          <option value="light">少量（每批最多 100 件）</option>
          <option value="paused">暂停（仍可按名称查找）</option>
        </select></label>
        <label>识图设备 <select value={cache.visualDevicePreference ?? 'cpu'} disabled={busy}
          onChange={e => void cacheOperation('configure', undefined, undefined, e.target.value as ArsenalVisualDevicePreference)}>
          <option value="cpu">CPU</option>
          <option value="gpu-preferred">优先尝试显卡（DirectML）</option>
        </select></label>
        <div>{cache.visualDevicePreference === 'gpu-preferred' ? '实际后端见本次识图结果；不可用时回退 CPU，不安装驱动。' : '使用 CPU；下次识图应用设备设置。'}</div>
        {cache.diskAvailableBytes !== undefined && cache.diskAvailableBytes !== null && <div>缓存与临时盘可用空间：{size(cache.diskAvailableBytes)}</div>}
        {cache.diskPressure === 'low' ? <span role="status">可用空间不足，暂缓识图和新增缓存；名称查找仍可用。</span>
          : cache.diskPressure === 'unknown' ? <span role="status">可用空间待核对。</span> : null}
      </>}
      <div>现有 SQLite 索引：{cache.existingBytes === null ? '待核对' : size(cache.existingBytes)}</div>
      {cache.overBudget && <span role="status">已有索引超过单项预算；调低上限不释放旧空间，可在清理后重建。</span>}
      <div className="arsenal-transfer-tools">
        <Button variant="secondary" disabled={busy} onClick={() => void cacheOperation('choose')}>选择新位置</Button>
        <Button variant="secondary" disabled={busy || cache.clearPending} onClick={() => void cacheOperation('clear')}>清除当前缓存</Button>
      </div>
      {cache.clearPending && <div className="arsenal-transfer-tools">
        <span>待清理：{cache.clearDirectory}</span>
        <Button variant="secondary" disabled={busy} onClick={() => void cacheOperation('cancel-clear')}>取消待清理</Button>
      </div>}
      {cache.restartRequired && <div role="status">重启后生效（换位置保留原数据）。当前缓存：{cache.activeDirectory} ({cache.activeBudgetMiB} MiB)</div>}
      {cache.unavailable && <div role="alert">缓存位置或清理暂不可用；选集与原件不受影响。</div>}
    </div>}
    {busy && <span role="status">处理中…</span>}
    {error && <span role="alert">{error}</span>}
  </div>;
}
