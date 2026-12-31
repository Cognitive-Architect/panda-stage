import { useContext, useEffect, useRef, useState } from 'react';
import { frameTimeMs } from '../../../domain/timeline/frame-grid';
import type { GenesisVisualPlanRequest, GenesisVisualPlanResponse } from '../../../shared/genesis-visual-api';
import type { SupplementBrief, SupplementCandidate, SupplementPiece, SupplementPropPose, SupplementReview } from '../../../shared/part-supplement-api';
import { shotStore } from '../../stores/shotStore';
import { Button, useConfirmDialog } from '../../ui';
import { supplementPurpose } from '../../../domain/services/SupplementScope';
import { GenesisScriptContext } from '../shots/GenesisScriptContext';

type Props = {
  scope: Omit<GenesisVisualPlanRequest, 'edit'>; active(): boolean; disabled?: boolean;
  brief: SupplementBrief; review: SupplementReview; queue(piece: SupplementPiece): void; replacing: boolean;
};
type Trial = Extract<GenesisVisualPlanResponse, { ok: true }>;

const originLabel = { manual: '手绘', 'local-model': '本地模型', simulation: '模拟', images: '真实外制', stock:'工程库存' };
const description = (item: SupplementCandidate) => [originLabel[item.origin], supplementPurpose[item.brief.purpose],
  'F' + item.brief.first + '–' + item.brief.last, new Date(item.createdAt).toLocaleTimeString()].join(' · ');

export function SupplementAdoptions({ scope, active, shotId, layerId, disabled }:
  Pick<Props, 'scope'|'active'|'disabled'> & { shotId: string; layerId?: string }) {
  const actions = useContext(GenesisScriptContext)!;
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const current = useRef(0);
  useEffect(() => () => { current.current++; }, []);
  const receipts = scope.project.supplementPlacements?.filter(row => row.layerId === layerId && row.shotId === shotId && !row.withdrawn);
  const drawings = scope.project.supplementArtwork?.filter(row => {
    const target = row.applied.target;
    return row.shotId===shotId && !row.withdrawn && (row.layerId===layerId ||
      (target.kind==='new' ? !layerId : target.kind==='backdrop' && (target.propLayerId ?? target.layerId)===layerId));
  }) ?? [];
  if (!receipts?.length && !drawings.length) return null;
  async function withdraw(placementId: string, sourceIndex?: number) {
    if (!active() || !actions.planVisual || !actions.commitVisual || busy) return;
    const n = ++current.current;
    setBusy(true); setMessage('');
    try {
      const planned = await actions.planVisual({ ...scope, edit: { kind: 'supplement-withdraw', shotId, placementId, sourceIndex } });
      if (n !== current.current || !active()) return;
      if (!planned.ok) throw new Error(planned.message);
      const response = await actions.commitVisual({ ...scope, token: planned.token });
      if (!response.ok) throw new Error(response.message);
    } catch (error) { if (n === current.current) setMessage(error instanceof Error ? error.message : '撤回失败。'); }
    finally { if (n === current.current) setBusy(false); }
  }
  return <details><summary>已采用的补件 · {(receipts?.length ?? 0) + drawings.length}</summary>
    {drawings.map(row => <div key={row.id}>
      <strong>{description(row.candidate)}</strong>
      <p>{row.applied.must}</p>
      {row.pose && <p>宽 {row.pose.width} · {row.pose.anchor==='bottom'?'落点':'中心'} {row.pose.x}, {row.pose.y}</p>}
      {row.candidate.operationId && <p>原单 {row.candidate.operationId}</p>}
      <Button disabled={busy || disabled} variant="secondary" onClick={() => void withdraw(row.id)}>撤回这次补件</Button>
    </div>)}
    {receipts?.map(row => <div key={row.id}>
      {row.sources.map(({ candidate, applied, dx, dy }, index) => <div key={index}>
        <strong>{description(candidate)}</strong>
        <p>F{applied.first}–{applied.last} · 偏移 {dx}, {dy} · {applied.must}</p>
        {row.sources.length > 1 && <Button disabled={busy || disabled} variant="secondary"
          onClick={() => void withdraw(row.id, index)}>撤回这一处</Button>}
        {candidate.operationId && <details><summary>制作原单</summary><p>{candidate.operationId}</p></details>}
        {candidate.reviewId && candidate.brief.must !== applied.must && <p>初稿要求 · {candidate.brief.must}</p>}
      </div>)}
      <Button disabled={busy || disabled} variant="secondary" onClick={() => void withdraw(row.id)}>撤回这次补件</Button>
    </div>)}
    {message && <p role="alert">{message}</p>}
  </details>;
}

export function SupplementTrialControls({ scope, active, disabled, brief, review, queue, replacing }: Props) {
  const actions = useContext(GenesisScriptContext)!;
  const prop = brief.target.kind === 'new', hand = brief.target.kind === 'part';
  const [pose, setPose] = useState<SupplementPropPose>({ x:scope.project.width/2, y:scope.project.height*2/3,
    width:160, anchor:'bottom' });
  const [png, setPng] = useState('');
  const [stock, setStock] = useState<NonNullable<SupplementReview['stock']>[number]>();
  const [origin, setOrigin] = useState<'manual'|'local-model'>('manual');
  const [layout, setLayout] = useState<SupplementCandidate['layout']>('native');
  const [use, setUse] = useState(false);
  const [clean, setClean] = useState(false);
  const [feather, setFeather] = useState(0);
  const [trial, setTrial] = useState<Trial>();
  const [saved, setSaved] = useState<SupplementCandidate[]>([]);
  const [selected, setSelected] = useState<SupplementCandidate>();
  const [adapt, setAdapt] = useState(false);
  const [compare, setCompare] = useState(brief.first);
  const { requestConfirm, confirmDialog } = useConfirmDialog();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const serial = useRef(0);
  useEffect(() => () => { serial.current++; }, []);
  const reset = () => { serial.current++; setBusy(false); setTrial(undefined); setMessage(''); };
  const old = selected && selected.reviewId !== review.reviewId;
  const browse = async (item?: SupplementCandidate, remove = false) => {
    if (!active() || busy) return;
    const n = ++serial.current;
    const navigation = shotStore.getNavigationGeneration();
    const live = () => n === serial.current && active() && navigation === shotStore.getNavigationGeneration();
    setBusy(true); setMessage('');
    try {
      if (remove && item && (!await requestConfirm({ title: '清理临时稿', description: '删除未采用的「' + description(item) + '」？',
        confirmLabel: '删除临时稿', danger: true }) || !live())) return;
      const response = await window.pandaStage.assets.supplementShelf({ ...scope, shotId: brief.shotId,
        action: !item ? { kind: 'list' } : remove ? { kind: 'remove', id: item.id, sha256: item.sha256 } : { kind: 'inspect', id: item.id } });
      if (!live()) return;
      if (!response.ok) throw new Error(response.message);
      if (!item) {
        const target = brief.target;
        setSaved(response.candidates.filter(row => {
          const part = row.brief.target;
          if (target.kind === 'part') return part.kind === 'part' && part.layerId === target.layerId && part.partId === target.partId;
          return row.brief.purpose === brief.purpose && (target.kind==='new' ? part.kind==='new'
            : part.kind==='backdrop' && part.layerId===target.layerId && part.propLayerId===target.propLayerId);
        }));
        if (response.skipped) setMessage('已跳过 ' + response.skipped + ' 件损坏的临时稿。');
      } else if (remove) {
        setSaved(items => items.filter(row => row.id !== item.id));
        if (selected?.id === item.id || trial?.supplementCandidates?.some(row => row.id === item.id)) {
          setTrial(undefined); setPng(''); setSelected(undefined);
        }
      } else if (response.png) {
        setTrial(undefined); setSelected(item); setStock(undefined); setAdapt(false);
        setPng(response.png); setUse(false); setClean(false);
      }
    } catch (error) { if (live()) setMessage(error instanceof Error ? error.message : '临时稿不可用。'); }
    finally { if (n === serial.current) setBusy(false); }
  };
  const save = async () => {
    if (!active() || busy || !trial || !actions.commitVisual) return;
    setBusy(true); setMessage('');
    try {
      const result = await actions.commitVisual({ ...scope, token: trial.token });
      if (!result.ok) throw new Error(result.message);
    } catch (error) { setMessage(error instanceof Error ? error.message : '保存失败，已保留候选。'); }
    finally { setBusy(false); }
  };
  const load = (file?: File) => {
    reset(); setSelected(undefined); setStock(undefined); setPng(''); setClean(false); setUse(false);
    if (!file) return;
    if (file.size > 64 * 1024 * 1024) { setMessage('请选择 64 MB 以内的 PNG。'); return; }
    const reader = new FileReader(), n = serial.current;
    reader.onload = () => { if (n === serial.current && active()) setPng(String(reader.result).split(',')[1] ?? ''); };
    reader.onerror = () => { if (n === serial.current) setMessage('无法读取所选 PNG。'); };
    reader.readAsDataURL(file);
  };
  const prepare = async () => {
    if (busy || !active() || (!png && !stock) || !actions.planVisual) return;
    const n = ++serial.current, navigation = shotStore.getNavigationGeneration();
    const piece: SupplementPiece = { brief, reviewId: review.reviewId, useConfirmed: use, includesProp: hand && !clean,
      pose: prop ? pose : undefined,
      feather, dx: 0, dy: 0, input: selected ? { kind: 'candidate', id: selected.id, adapt } : stock
        ? {kind:'stock',assetId:stock.assetId,sha256:stock.sha256} : { kind: 'import', layout, origin, png } };
    setBusy(true); setMessage('');
    try {
      const reply = await actions.planVisual({ ...scope, edit: { kind: 'supplement-try', shotId: brief.shotId, pieces: [piece] } });
      if (n !== serial.current || !active() || navigation !== shotStore.getNavigationGeneration()) return;
      if (!reply.ok) throw new Error(reply.message);
      setTrial(reply);
      const source = reply.supplementCandidates?.[0];
      if (source) setSelected(source);
    } catch (error) { if (n === serial.current) setMessage(error instanceof Error ? error.message : '试装失败。'); }
    finally { if (n === serial.current) setBusy(false); }
  };
  const show = (original: boolean, play: boolean) => {
    if (!trial || !active()) return;
    const { project } = scope;
    if (!actions.preview(original ? project : trial.project, brief.shotId, 'shot', {
      width: project.width, height: project.height, fit: 'contain',
      startTimeMs: play ? 0 : frameTimeMs(compare, project.fps), startPaused: !play,
    })) setMessage('请先关闭正在打开的预演。');
  };
  return <section className="supplement-draft" aria-label="本地试装">
    <details onToggle={event => { if (event.currentTarget.open) void browse(); }}>
      <summary>临时稿</summary>
      {!busy && !saved.length && <p>这个部位暂无候选</p>}
      {Object.entries(originLabel).map(([key,title]) => {
        const group = saved.filter(item => item.origin === key);
        return group.length ? <section key={key} aria-label={title + '候选'}>
          <strong>{title} · {group.length}</strong>
          {group.map(item => <div className="supplement-row" key={item.id}>
        <Button disabled={busy} variant="secondary" onClick={() => void browse(item)}>{description(item)}</Button>
        {!scope.project.supplementPlacements?.some(receipt => receipt.sources.some(source => source.candidate.id === item.id)) &&
          !scope.project.supplementArtwork?.some(receipt => receipt.candidate.id === item.id) &&
          <Button disabled={busy} variant="secondary" onClick={() => void browse(item, true)}>清理</Button>}
          </div>)}
        </section> : null;
      })}
    </details>
    {confirmDialog}
    <fieldset disabled={busy || disabled}>
      {hand && Boolean(review.stock?.length) && <label>先查工程库存（同尺寸，需试装）
        <select aria-label="工程库存补件" value={stock?.assetId ?? ''} onChange={event=>{
          const next=review.stock?.find(row=>row.assetId===event.target.value);
          reset(); setSelected(undefined); setPng(''); setUse(false); setClean(false); setStock(next);
        }}>
          <option value="">选择已有图</option>
          {review.stock?.map(row=><option key={row.assetId} value={row.assetId}
            disabled={row.use!=='allowed'||row.adaptation!=='allowed'}>{row.name}{row.use==='allowed'&&row.adaptation==='allowed'
              ? ' · 可试装' : ' · 许可待核或受限'}</option>)}
        </select>
      </label>}
      <label>导入补件 PNG<input type="file" accept="image/png" onChange={event => load(event.target.files?.[0])}/></label>
      {(png || stock) && <>
        {png && <div className="supplement-images"><img alt={hand?'待试装手稿':prop?'待试摆道具':'待试补片'} src={'data:image/png;base64,' + png}/></div>}
        {selected ? <p>{description(selected)}</p> : stock ? <p>{stock.name} · 同尺寸像素试装，原槽与动作不变</p> : <div className="supplement-row">
          <select aria-label="补件来源" value={origin} onChange={event => { reset(); setOrigin(event.target.value as typeof origin); }}>
            <option value="manual">手绘或绘图软件</option><option value="local-model">本地模型</option>
          </select>
          <select aria-label="回图尺寸" value={layout} onChange={event => { reset(); setLayout(event.target.value as typeof layout); }}>
            <option value="native">同原图尺寸</option><option value="padded">1024 加边裁片</option>
          </select>
        </div>}
        {old && <><p>旧版 · {selected.brief.must}</p>
          <label><input type="checkbox" checked={adapt} onChange={event => { reset(); setAdapt(event.target.checked); }}/>适配当前版本</label></>}
        {prop ? <>
          <div className="supplement-row">
            {(['x','y','width'] as const).map(key => <label key={key}>{key==='width'?'可见宽度':key.toUpperCase()}
              <input type="number" value={pose[key]} onChange={event => {
                reset(); setPose({ ...pose,[key]:Number(event.target.value) });
              }}/></label>)}
          </div>
          <select aria-label="道具接触位置" value={pose.anchor} onChange={event => {
            reset(); setPose({ ...pose,anchor:event.target.value as SupplementPropPose['anchor'] });
          }}>
            <option value="bottom">底边落点</option>
            <option value="center">道具中心</option>
          </select>
        </> : <label>区内软边（像素）<input type="number" min={0} max={16} value={feather}
          onChange={event => { reset(); setFeather(event.target.valueAsNumber); }}/></label>}
        <label><input type="checkbox" checked={use} onChange={event => { reset(); setUse(event.target.checked); }}/>获准在本工程使用</label>
        {hand && <label><input type="checkbox" checked={clean} onChange={event => { reset(); setClean(event.target.checked); }}/>已核对没有夹带碗等道具</label>}
        {!trial && <Button disabled={!use || hand && !clean || Boolean(old && !adapt)} onClick={() => void prepare()}>
          {hand?'装回原槽试演':prop?'放回本镜试摆':'原位试补'}</Button>}
      </>}
    </fieldset>
    {trial && <>
      <div className="supplement-row">
        <label>对照帧<input type="number" min={0} value={compare} onChange={event => setCompare(event.target.valueAsNumber)}/></label>
        <Button variant="secondary" onClick={() => setCompare(brief.first)}>异常首帧</Button>
        <Button variant="secondary" onClick={() => setCompare(brief.last)}>异常末帧</Button>
      </div>
      <div className="supplement-row">
      <Button variant="secondary" onClick={() => show(true, false)}>原件</Button>
      <Button variant="secondary" onClick={() => show(false, false)}>{hand?'试装':prop?'试摆':'看补片'}</Button>
      <Button onClick={() => show(false, true)}>原速连看</Button>
      </div>
      {hand && <p>助手提示 · 核对腕口、握点、透明边与松手时的跳闪</p>}
      <div className="supplement-row">
        {hand && selected && <Button disabled={busy || disabled} variant="secondary" onClick={() => queue({
          brief, reviewId: review.reviewId, useConfirmed: use, includesProp: !clean,
          feather, dx: 0, dy: 0, input: { kind: 'candidate', id: selected.id, adapt },
        })}>{replacing ? '替换这一段' : '加入拼装'}</Button>}
        {!replacing && <Button disabled={busy || disabled} onClick={() => void save()}>采用并保存</Button>}
        <Button disabled={busy} variant="secondary" onClick={reset}>拒绝本版</Button>
      </div>
    </>}
    {busy && !trial && <Button variant="secondary" onClick={reset}>取消试装</Button>}
    {message && <p role="alert">{message}</p>}
  </section>;
}
