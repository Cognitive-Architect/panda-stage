import { useEffect, useRef, useState } from 'react';
import type { GenesisVisualPlanRequest } from '../../../shared/genesis-visual-api';
import type { SupplementBrief, SupplementReview } from '../../../shared/part-supplement-api';
import { stableReceiptJson } from '../../../domain/scene/stable-receipt-json';
import { minorUnits, simulationCases, settledMicros, provisionMicros, type SupplementJob, type SimulationCase, type SupplementGrant, type SupplementLimits, type SupplementOrders,
  type SupplementOrderCommand } from '../../../shared/supplement-order-api';
import { supplementPurpose } from '../../../domain/services/SupplementScope';
import { Button, useConfirmDialog } from '../../ui';

type Props = { scope: Omit<GenesisVisualPlanRequest,'edit'>; shotId: string; active(): boolean; disabled?: boolean;
  layerId?: string; restore(brief: SupplementBrief): void; current?: { brief: SupplementBrief; data: SupplementReview } };
const caption = { requests: '请求数', images: '总张数', minor: '金额上限' };
const label = { reserved:'已预留', unknown:'待核清', settled:'已核清', released:'已释放' };
const micros = (amount: number) => (amount / 1_000_000).toFixed(6).replace(/0+$/u, '').replace(/\.$/u, '');
const clock = (iso: string) => new Date(iso).toLocaleString();
function Limits({ value, onChange, currency }: { value: SupplementLimits; onChange(value: SupplementLimits): void; currency: string }) {
  return <div className="supplement-row">
    {(['requests','images','minor'] as const).map(key => <label key={key}>{caption[key]}{key === 'minor'
      ? currency === 'USD' ? '（美分）' : '（分）' : ''}
      <input type="number" min={0} max={1000000000} value={value[key]}
        onChange={event => onChange({ ...value, [key]: Number(event.target.value) })}/>
    </label>)}
  </div>;
}

function OrderRow({ row, busy, issue }: { row: SupplementJob; busy: boolean; issue(command: SupplementOrderCommand): Promise<void> }) {
  const { offer } = row.grant;
  const currency = ' ' + offer.currency;
  const simulated = offer.provider === 'simulation', pending = row.state === 'reserved' || row.state === 'unknown';
  const actual = settledMicros(row);
  const reconcile = (simulation?: 'executed'|'not-executed') => void issue({ kind:'reconcile', operationId:row.operationId, simulation });
  return <div>
    <strong>{simulated ? '模拟' : '真实外制'} · {label[row.state]} · 到图 {row.candidateIds.length}/{row.images}</strong>
    {row.cancelled && <p>已取消制作 · 执行费用仍按回执核对</p>}
    {row.reason && <p>{row.reason}</p>}
    <p>{pending ? '预留 ' + micros(provisionMicros(row)) : actual !== undefined ? '单笔实耗 ' + micros(actual)
      : '已释放 ' + micros(row.estimateMicros)}{currency}</p>
    {actual !== undefined && actual > row.estimateMicros &&
      <p role="alert">超预留待核 {micros(actual-row.estimateMicros)}{currency}</p>}
    <details><summary>原单与用量 · {clock(row.createdAt)}</summary>
      <p>{row.grant.brief.must} · {offer.model}</p>
      <p>操作号 {row.operationId}</p><p>客户端 {row.clientId}</p>
      {row.requestId && <p>服务请求 {row.requestId}</p>}
      {row.receiptId && <p>回执 {row.receiptId}</p>}
      <p>估算上限 {micros(row.estimateMicros)}{currency} · 费率日 {offer.rateDate}</p>
      {row.usageMicros !== undefined && <p>按用量 {micros(row.usageMicros)}{currency}</p>}
      {row.usage && <p>{JSON.stringify(row.usage)}</p>}
      {row.bill && <p>{row.bill.scope === 'request' ? '单笔账单' : row.bill.scope === 'project-day' ? '项目全日账单' : '组织账单'}
        {' '}{micros(row.bill.micros)}{currency} · {row.bill.date}</p>}
      {row.candidateIds.map((id,i) => <p key={id}>回图 {i+1} · {id}</p>)}
    </details>
    <div className="supplement-row">
      {pending && !row.cancelled && <Button variant="secondary" disabled={busy}
        onClick={() => void issue({kind:'cancel',operationId:row.operationId})}>取消制作</Button>}
      {row.state === 'unknown' && <>
        <Button variant="secondary" disabled={busy} onClick={() => reconcile(simulated ? 'executed' : undefined)}>
          {simulated ? '模拟已执行回执' : '核对原单回执'}</Button>
        {simulated && !row.received && !row.usage && row.scenario !== 'late' &&
          <Button variant="secondary" disabled={busy} onClick={() => reconcile('not-executed')}>模拟确认未执行</Button>}
      </>}
    </div>
  </div>;
}

export function SupplementOrdersPanel({ scope, shotId, active, disabled, current, layerId, restore }: Props) {
  const { requestConfirm, confirmDialog } = useConfirmDialog();
  const [status, setStatus] = useState<SupplementOrders>();
  const [busy, setBusy] = useState(false), [message, setMessage] = useState('');
  const [scenario, setScenario] = useState<SimulationCase>('ok');
  const [images, setImages] = useState(1), [minutes, setMinutes] = useState(30);
  const [limits, setLimits] = useState<SupplementLimits>(), [episode, setEpisode] = useState<SupplementLimits>();
  const [batch, setBatch] = useState('');
  const serial = useRef(0);
  useEffect(() => () => { serial.current++; }, []);
  const approvalScope = useRef(0);
  useEffect(() => () => { approvalScope.current++; },
    [scope.openInstanceId, scope.baseRevision, shotId, layerId, disabled, current?.data.reviewId]);
  const issue = async (command: SupplementOrderCommand, desktopApproval = false) => {
    if (!active() || busy) return;
    const n = ++serial.current;
    setBusy(true); setMessage('');
    try {
      const reply = await window.pandaStage.assets.supplementShelf({ ...scope, shotId,
        action: { kind: 'order', command, ...(desktopApproval && { desktopApproval: true as const }) } });
      if (serial.current !== n || !active()) return;
      if (!reply.ok || !reply.orders) throw new Error(reply.ok ? '原单暂不可用。' : reply.message);
      setStatus(reply.orders);
    } catch (problem) { if (serial.current === n) setMessage(problem instanceof Error ? problem.message : '请刷新原单。'); }
    finally { if (serial.current === n) setBusy(false); }
  };
  const refresh = () => void issue({ kind: 'history' });
  const tool = current?.brief.target.kind === 'new' ? 'generate' : 'edit';
  const offer = status?.offers.find(row => row.tool === tool);
  const grant = offer && status?.grants.slice().reverse().find(row => !row.revoked &&
    row.reviewId === current?.data.reviewId && stableReceiptJson(row.offer) === stableReceiptJson(offer));
  const episodeId = scope.project.seriesTemplate?.episode?.episodeId;
  const budget = limits ?? grant?.limits ?? { requests: 1, images, minor: minorUnits(images * (offer?.perImageMicros ?? 0)) };
  const available = status?.balances.find(row => row.grantId === grant?.grantId)?.available;
  const mostRecent = status?.jobs.slice().reverse().find(row => row.grant.offer.provider === offer?.provider &&
    stableReceiptJson(row.grant.brief) === stableReceiptJson(current?.brief));
  const unit = offer?.currency === 'USD' ? '美分' : '分';
  const simulation = offer?.provider === 'simulation';
  const credit = status?.account.giftOnly ? '只扣赠额' : '尚未确认仅扣赠额，核实后才能制作';
  const approve = async () => {
    if (!current || !offer || disabled || busy || !active() || minutes < 1 || minutes > 525600) return;
    const batchId = grant?.batchId ?? (batch.trim() || crypto.randomUUID());
    const allowance = { limits: budget, episodeLimits: episodeId ? episode ?? grant?.episodeLimits ?? status?.episodeLimits ?? budget : undefined,
      expiresAt: new Date(Date.now() + minutes * 60000).toISOString(), confirmed: true as const };
    if (!simulation) {
      const before = serial.current, target = approvalScope.current;
      const summary = (cap: SupplementLimits) => `${cap.requests} 次 · ${cap.images} 张 · ${cap.minor} ${unit}`;
      const ok = await requestConfirm({
        title: '允许助手按此图文外发制作？', confirmLabel: '确认实发授权',
        description: <>
          <p>{supplementPurpose[current.brief.purpose]} · {current.brief.must}</p>
          <p>OpenAI Images · {offer.model} · {offer.organization} / {offer.project} · {credit}</p>
          <p>批次 {batchId} · {summary(budget)}</p>
          {allowance.episodeLimits && <p>本集 {episodeId} · {summary(allowance.episodeLimits)}</p>}
          {grant && <p>修改上限会同步调整同批其他授权{allowance.episodeLimits && '，本集上限跨批次共享'}。</p>}
          <p>本单至 {clock(allowance.expiresAt)} 有效。确认时不发送素材。</p>
        </>,
      });
      if (!ok || serial.current !== before || approvalScope.current !== target) return;
    }
    void issue(grant ? { kind: 'revise', grantId: grant.grantId, version: grant.version, ...allowance }
      : { kind: 'authorize', grantId: crypto.randomUUID(), brief: current.brief, reviewId: current.data.reviewId, offer,
         batchId, episodeId, ...allowance }, !simulation);
  };
  const produce = (approval: SupplementGrant) => void issue({ kind: 'produce', grantId: approval.grantId,
    version: approval.version, reviewId: approval.reviewId, operationId: crypto.randomUUID(), previousId: mostRecent?.operationId, images,
    scenario: approval.offer.provider === 'simulation' ? scenario : undefined });
  const approved = grant && (simulation || grant.desktopApproved);
  return <details onToggle={event => { if (event.target === event.currentTarget && event.currentTarget.open) refresh(); }}>
    <summary>制作授权与原单</summary>
    <div className="supplement-draft">
      {status && offer && <>
        <strong>{simulation ? '本机模拟 · 无真实扣费' : 'OpenAI Images'} · {offer.model}</strong>
        <details><summary>Pro 赠额 · {micros(status.account.availableMicros)} {offer.currency}</summary>
          <p>{offer.organization} / {offer.project} · {offer.benefit}</p>
          <p>到期 {clock(status.account.expiresAt)} · {credit}</p>
          <p>并发 {micros(status.account.concurrentMicros)} · 未决 {micros(status.account.pendingMicros)} {offer.currency}</p>
          <p>1024 × 1024 · 中等质量 · PNG</p>
          <p>单张上界 {micros(offer.perImageMicros)} {offer.currency} · {offer.rateDate}</p>
        </details>
        {current && <fieldset disabled={disabled || busy}>
          <div className="supplement-row">
            <label>本次张数<select value={images} onChange={event => setImages(Number(event.target.value))}>
              {[1,2,3].map(count => <option key={count}>{count}</option>)}</select></label>
            <span>预留 {minorUnits(offer.perImageMicros * images)} {unit}</span>
          </div>
          <details open={!approved}>
            <summary>{approved ? '缩小或追加授权' : grant ? '补签原单与共享上限' : '仅限上方图文与用途'}</summary>
            {grant ? <p>批次 {grant.batchId}</p> : <label>批次<input value={batch} placeholder="留空新建"
              onChange={event => setBatch(event.target.value)}/></label>}
            <Limits value={budget} onChange={setLimits} currency={offer.currency}/>
            {episodeId && <><p>本集跨批次上限 · {episodeId}</p>
              <Limits value={episode ?? grant?.episodeLimits ?? status.episodeLimits ?? budget} onChange={setEpisode} currency={offer.currency}/></>}
            <label>自现在起有效（分钟）<input type="number" min={1} max={525600} value={minutes}
              onChange={event => setMinutes(Number(event.target.value))}/></label>
            <Button disabled={minutes < 1 || minutes > 525600} onClick={approve}>{approved ? '确认调整上限与期限' :
              simulation ? '确认模拟授权' : '确认授权此图文'}</Button>
          </details>
          {grant && available && <>
            <p>余 {available.requests} 次 · {available.images} 张 · {available.minor} {unit} · {clock(grant.expiresAt)} 到期</p>
            {approved && <>
              {simulation && <select value={scenario} aria-label="模拟情形" onChange={event => setScenario(event.target.value as SimulationCase)}>
                {Object.entries(simulationCases).map(([key,text]) => <option key={key} value={key}>{text}</option>)}
              </select>}
              <Button disabled={mostRecent?.state === 'unknown' || mostRecent?.state === 'reserved'} onClick={() => produce(grant)}>{mostRecent ? '明确另做一版' : simulation ? '模拟制作' : '确认制作'}</Button>
            </>}
          </>}
        </fieldset>}
      </>}
      {status && !offer && <p role="status">未取得本机服务的{tool === 'generate' ? '新画' : '编辑'}报价，可继续本地试装。</p>}
      {status && <>
        {[...status.grants].reverse().map(row => <details key={row.grantId}>
          <summary>{row.offer.provider === 'simulation' ? '模拟' : '真实外制'} · {supplementPurpose[row.brief.purpose]} · F{row.brief.first}–{row.brief.last} · {row.revoked ? '已撤权' : '授权记录'}</summary>
          <p>{row.brief.must} · {row.offer.model}</p>
          <p>{row.batchId} · {clock(row.expiresAt)} 到期</p>
          {(row.brief.target.kind === 'new' ? !layerId : row.brief.target.kind === 'part' ? row.brief.target.layerId === layerId
            : (row.brief.target.propLayerId ?? row.brief.target.layerId) === layerId) &&
            <Button disabled={busy} variant="secondary" onClick={() => restore(row.brief)}>带回原单范围</Button>}
          {!row.revoked && <Button disabled={busy} variant="secondary" onClick={() => void issue({
            kind: 'revoke', grantId: row.grantId, version: row.version,
          })}>撤回授权</Button>}
        </details>)}
        {[...status.jobs].reverse().map(row => <OrderRow key={row.operationId} row={row} busy={busy} issue={issue}/> )}
      </>}
      <Button disabled={busy} variant="secondary" onClick={refresh}>刷新原单</Button>
      {message && <p role="alert">{message}</p>}
    </div>
    {confirmDialog}
  </details>;
}
