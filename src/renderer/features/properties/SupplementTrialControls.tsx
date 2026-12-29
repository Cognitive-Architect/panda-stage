import { useContext, useEffect, useRef, useState } from 'react';
import { frameTimeMs } from '../../../domain/timeline/frame-grid';
import type { GenesisVisualPlanRequest, GenesisVisualPlanResponse } from '../../../shared/genesis-visual-api';
import type { SupplementBrief, SupplementCandidate, SupplementPiece, SupplementReview } from '../../../shared/part-supplement-api';
import { shotStore } from '../../stores/shotStore';
import { Button } from '../../ui';
import { GenesisScriptContext } from '../shots/GenesisScriptContext';

type Props = {
  scope: Omit<GenesisVisualPlanRequest, 'edit'>; active(): boolean; disabled?: boolean;
  brief: SupplementBrief; review: SupplementReview;
};
type Trial = Extract<GenesisVisualPlanResponse, { ok: true }>;

export function SupplementTrialControls({ scope, active, disabled, brief, review }: Props) {
  const actions = useContext(GenesisScriptContext)!;
  const [png, setPng] = useState('');
  const [origin, setOrigin] = useState<'manual'|'local-model'>('manual');
  const [layout, setLayout] = useState<SupplementCandidate['layout']>('native');
  const [use, setUse] = useState(false);
  const [clean, setClean] = useState(false);
  const [feather, setFeather] = useState(0);
  const [trial, setTrial] = useState<Trial>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const serial = useRef(0);
  useEffect(() => () => { serial.current++; }, []);
  const reset = () => { serial.current++; setBusy(false); setTrial(undefined); setMessage(''); };
  const load = (file?: File) => {
    reset(); setPng(''); setClean(false); setUse(false);
    if (!file) return;
    if (file.size > 64 * 1024 * 1024) { setMessage('请选择 64 MB 以内的 PNG。'); return; }
    const reader = new FileReader(), n = serial.current;
    reader.onload = () => { if (n === serial.current && active()) setPng(String(reader.result).split(',')[1] ?? ''); };
    reader.onerror = () => { if (n === serial.current) setMessage('无法读取所选 PNG。'); };
    reader.readAsDataURL(file);
  };
  const prepare = async () => {
    if (busy || !active() || !png || !actions.planVisual) return;
    const n = ++serial.current, navigation = shotStore.getNavigationGeneration();
    const piece: SupplementPiece = { brief, reviewId: review.reviewId, useConfirmed: use, includesProp: !clean,
      feather, dx: 0, dy: 0, input: { kind: 'import', layout, origin, png } };
    setBusy(true); setMessage('');
    try {
      const reply = await actions.planVisual({ ...scope, edit: { kind: 'supplement-try', shotId: brief.shotId, pieces: [piece] } });
      if (n !== serial.current || !active() || navigation !== shotStore.getNavigationGeneration()) return;
      if (!reply.ok) throw new Error(reply.message);
      setTrial(reply);
    } catch (error) { if (n === serial.current) setMessage(error instanceof Error ? error.message : '试装失败。'); }
    finally { if (n === serial.current) setBusy(false); }
  };
  const show = (original: boolean, play: boolean) => {
    if (!trial || !active()) return;
    const { project } = scope;
    if (!actions.preview(original ? project : trial.project, brief.shotId, 'shot', {
      width: project.width, height: project.height, fit: 'contain',
      startTimeMs: play ? 0 : frameTimeMs(brief.first, project.fps), startPaused: !play,
    })) setMessage('请先关闭正在打开的预演。');
  };
  return <section className="supplement-draft" aria-label="本地试装">
    <fieldset disabled={busy || disabled}>
      <label>导入补件 PNG<input type="file" accept="image/png" onChange={event => load(event.target.files?.[0])}/></label>
      {png && <>
        <div className="supplement-images"><img alt="待试装手稿" src={'data:image/png;base64,' + png}/></div>
        <div className="supplement-row">
          <select aria-label="补件来源" value={origin} onChange={event => { reset(); setOrigin(event.target.value as typeof origin); }}>
            <option value="manual">手绘或绘图软件</option><option value="local-model">本地模型</option>
          </select>
          <select aria-label="回图尺寸" value={layout} onChange={event => { reset(); setLayout(event.target.value as typeof layout); }}>
            <option value="native">同原图尺寸</option><option value="padded">1024 加边裁片</option>
          </select>
        </div>
        <label>区内软边（像素）<input type="number" min={0} max={16} value={feather}
          onChange={event => { reset(); setFeather(event.target.valueAsNumber); }}/></label>
        <label><input type="checkbox" checked={use} onChange={event => { reset(); setUse(event.target.checked); }}/>获准在本工程使用</label>
        <label><input type="checkbox" checked={clean} onChange={event => { reset(); setClean(event.target.checked); }}/>已核对没有夹带碗等道具</label>
        {!trial && <Button disabled={!use || !clean} onClick={() => void prepare()}>装回原槽试演</Button>}
      </>}
    </fieldset>
    {trial && <div className="supplement-row">
      <Button variant="secondary" onClick={() => show(true, false)}>原件</Button>
      <Button variant="secondary" onClick={() => show(false, false)}>试装</Button>
      <Button onClick={() => show(false, true)}>原速连看</Button>
    </div>}
    {(trial || busy) && <Button variant="secondary" onClick={reset}>拒绝本版</Button>}
    {message && <p role="alert">{message}</p>}
  </section>;
}
