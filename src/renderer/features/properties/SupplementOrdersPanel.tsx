import { useEffect, useRef, useState } from 'react';
import type { GenesisVisualPlanRequest } from '../../../shared/genesis-visual-api';
import type { SupplementBrief, SupplementReview } from '../../../shared/part-supplement-api';
import { minorUnits, type SupplementGrant, type SupplementLimits, type SupplementOrders,
  type SupplementOrderCommand } from '../../../shared/supplement-order-api';
import { supplementPurpose } from '../../../domain/services/SupplementScope';
import { Button } from '../../ui';

type Props = { scope: Omit<GenesisVisualPlanRequest,'edit'>; shotId: string; active(): boolean; disabled?: boolean;
  current?: { brief: SupplementBrief; data: SupplementReview } };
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

export function SupplementOrdersPanel({ scope, shotId, active, disabled, current }: Props) {
  const [status, setStatus] = useState<SupplementOrders>();
  const [busy, setBusy] = useState(false), [message, setMessage] = useState('');
  const [images, setImages] = useState(1), [minutes, setMinutes] = useState(30);
  const [limits, setLimits] = useState<SupplementLimits>(), [episode, setEpisode] = useState<SupplementLimits>();
  const [batch, setBatch] = useState('');
  const serial = useRef(0);
  useEffect(() => () => { serial.current++; }, []);
  const issue = async (command: SupplementOrderCommand) => {
    if (!active() || busy) return;
    const n = ++serial.current;
    setBusy(true); setMessage('');
    try {
      const reply = await window.pandaStage.assets.supplementShelf({ ...scope, shotId, action: { kind: 'order', command } });
      if (serial.current !== n || !active()) return;
      if (!reply.ok || !reply.orders) throw new Error(reply.ok ? '原单暂不可用。' : reply.message);
      setStatus(reply.orders);
    } catch (problem) { if (serial.current === n) setMessage(problem instanceof Error ? problem.message : '请刷新原单。'); }
    finally { if (serial.current === n) setBusy(false); }
  };
  const refresh = () => void issue({ kind: 'history' });
  const tool = current?.brief.target.kind === 'new' ? 'generate' : 'edit';
  const offer = status?.offers.find(row => row.tool === tool);
  const grant = status?.grants.slice().reverse().find(row => !row.revoked && row.reviewId === current?.data.reviewId);
  const episodeId = scope.project.seriesTemplate?.episode?.episodeId;
  const budget = limits ?? grant?.limits ?? { requests: 1, images, minor: minorUnits(images * (offer?.perImageMicros ?? 0)) };
  const available = status?.balances.find(row => row.grantId === grant?.grantId)?.available;
  const mostRecent = status?.jobs.slice().reverse().find(row => row.grant.grantId === grant?.grantId);
  const approve = () => {
    if (!current || !offer || minutes < 1 || minutes > 525600) return;
    const allowance = { limits: budget, episodeLimits: episodeId ? episode ?? grant?.episodeLimits ?? status?.episodeLimits ?? budget : undefined,
      expiresAt: new Date(Date.now() + minutes * 60000).toISOString(), confirmed: true as const };
    void issue(grant ? { kind: 'revise', grantId: grant.grantId, version: grant.version, ...allowance }
      : { kind: 'authorize', grantId: crypto.randomUUID(), brief: current.brief, reviewId: current.data.reviewId, offer,
        batchId: batch.trim() || crypto.randomUUID(), episodeId, ...allowance });
  };
  const produce = (approval: SupplementGrant) => void issue({ kind: 'produce', grantId: approval.grantId,
    version: approval.version, reviewId: approval.reviewId, operationId: crypto.randomUUID(), previousId: mostRecent?.operationId, images });
  const unit = offer?.currency === 'USD' ? '美分' : '分';
  const simulation = offer?.provider === 'simulation';
  return <details onToggle={event => { if (event.target === event.currentTarget && event.currentTarget.open) refresh(); }}>
    <summary>制作授权与原单</summary>
    <div className="supplement-draft">
      {status && offer && <>
        <strong>{simulation ? '本机模拟 · 无真实扣费' : 'OpenAI Images'} · {offer.model}</strong>
        <details><summary>Pro 赠额 · {micros(status.account.availableMicros)} {offer.currency}</summary>
          <p>{offer.organization} / {offer.project} · {offer.benefit}</p>
          <p>到期 {clock(status.account.expiresAt)} · {status.account.giftOnly ? '只扣赠额' : '未确认仅扣赠额'}</p>
          <p>并发 {micros(status.account.concurrentMicros)} · 未决 {micros(status.account.pendingMicros)} {offer.currency}</p>
          <p>单张上界 {micros(offer.perImageMicros)} {offer.currency} · {offer.rateDate}</p>
        </details>
        {current && <fieldset disabled={disabled || busy}>
          <div className="supplement-row">
            <label>本次张数<select value={images} onChange={event => setImages(Number(event.target.value))}>
              {[1,2,3].map(count => <option key={count}>{count}</option>)}</select></label>
            <span>预留 {minorUnits(offer.perImageMicros * images)} {unit}</span>
          </div>
          <details open={!grant}>
            <summary>{grant ? '缩小或追加授权' : '仅限上方图文与用途'}</summary>
            {grant ? <p>批次 {grant.batchId}</p> : <label>批次<input value={batch} placeholder="留空新建"
              onChange={event => setBatch(event.target.value)}/></label>}
            <Limits value={budget} onChange={setLimits} currency={offer.currency}/>
            {episodeId && <><p>本集跨批次上限 · {episodeId}</p>
              <Limits value={episode ?? grant?.episodeLimits ?? status.episodeLimits ?? budget} onChange={setEpisode} currency={offer.currency}/></>}
            <label>自现在起有效（分钟）<input type="number" min={1} max={525600} value={minutes}
              onChange={event => setMinutes(Number(event.target.value))}/></label>
            <Button disabled={minutes < 1 || minutes > 525600} onClick={approve}>{grant ? '确认调整上限与期限' :
              simulation ? '确认模拟授权' : '确认授权此图文'}</Button>
          </details>
          {grant && available && <>
            <p>余 {available.requests} 次 · {available.images} 张 · {available.minor} {unit} · {clock(grant.expiresAt)} 到期</p>
            <Button onClick={() => produce(grant)}>{mostRecent ? '明确另做一版' : simulation ? '模拟制作' : '确认制作'}</Button>
          </>}
        </fieldset>}
        {[...status.grants].reverse().map(row => <details key={row.grantId}>
          <summary>{supplementPurpose[row.brief.purpose]} · F{row.brief.first}–{row.brief.last} · {row.revoked ? '已撤权' : '授权记录'}</summary>
          <p>{row.brief.must} · {row.offer.model}</p>
          <p>{row.batchId} · {clock(row.expiresAt)} 到期</p>
          {!row.revoked && <Button disabled={busy} variant="secondary" onClick={() => void issue({
            kind: 'revoke', grantId: row.grantId, version: row.version,
          })}>撤回授权</Button>}
        </details>)}
        {[...status.jobs].reverse().map(row => <div key={row.operationId}>
          <strong>{row.grant.offer.provider === 'simulation' ? '模拟' : '真实外制'} · {label[row.state]} · {row.images} 张</strong>
          <p>{row.operationId}</p>
          {row.reason && <p>{row.reason}</p>}
        </div>)}
      </>}
      <Button disabled={busy} variant="secondary" onClick={refresh}>刷新原单</Button>
      {message && <p role="alert">{message}</p>}
    </div>
  </details>;
}
