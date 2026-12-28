import { useEffect, useRef, useState } from 'react';
import { ArsenalDossierCategory, arsenalDossierFields, type ArsenalDossierField, type ArsenalMaterialFile, type FlaLibraryOperation, type FlaLibraryResult } from '../../../shared/fla-library-api';
import { Button } from '../../ui';

type Report = Extract<FlaLibraryResult, { kind: 'material-dossier' }>;
type Uses = Extract<FlaLibraryResult, { kind: 'material-related' }>['items'];
export const categoryNames: Record<ArsenalDossierCategory, string> = {
  scene: '场景', building: '建筑', prop: '道具', mount: '坐骑', effect: '特效', audio: '音效', action: '动作',
};
export const names: Record<ArsenalDossierField, string> = {
  usage: '用途', space: '空间条件', entry: '出入口', structure: '结构', seatHeightPx: '坐面高度（px）',
  support: '支撑/握点', actor: '适用演员/姿势', orientation: '朝向', trigger: '触发条件', durationMs: '时长（ms）',
  conditions: '适用条件', startPose: '起势', endPose: '收势',
};
const orientations = { front: '正面', back: '背面', left: '朝左', right: '朝右', other: '其他' };
const fileOf = ({ relativePath, sourceVersion, archiveEntry }: ArsenalMaterialFile) =>
  ({ relativePath, sourceVersion, ...(archiveEntry ? { archiveEntry } : {}) });
const describe = (record: NonNullable<Report['fields'][number]['current']>) =>
  (record.enteredBy === 'director' ? '导演' : '助手') + (record.basis === 'observed' ? '观察记录' : '报告的试演（未核验创作效果）') +
  (record.useEvidence === 'saved-co-use' ? ' · 有确切已保存共用记录' : record.useEvidence === 'unavailable' ? ' · 共用记录当前不可核实' : '');

export function ArsenalDossier({ anchor, invoke, locked }: {
  anchor: ArsenalMaterialFile; invoke(operation: FlaLibraryOperation): Promise<FlaLibraryResult | null>; locked: boolean;
}) {
  const [category, setCategory] = useState<ArsenalDossierCategory>('prop');
  const [report, setReport] = useState<Report>();
  const [field, setField] = useState<ArsenalDossierField>('seatHeightPx');
  const [basis, setBasis] = useState<'observed' | 'trial-reported'>('observed');
  const [uses, setUses] = useState<Uses>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const request = (action: Extract<FlaLibraryOperation, { kind: 'shelf' }>['action']) => invoke({ kind: 'shelf', action });
  async function load(next: ArsenalDossierCategory = category) {
    const result = await request({ type: 'material-dossier', anchor: fileOf(anchor), category: next });
    if (result?.kind !== 'material-dossier') throw Error('档案尚不可读取。');
    if (alive.current) setReport(result);
  }
  async function perform(task: () => Promise<void>) {
    if (locked || busy) return;
    setBusy(true); setError(''); setMessage('');
    try { await task(); }
    catch (e) { if (alive.current) setError(e instanceof Error ? e.message : '档案尚不可用。'); }
    finally { if (alive.current) setBusy(false); }
  }
  const selected = report?.fields.find(row => row.field === field)?.current;
  return <div className="arsenal-material-links">
    <Button variant="secondary" aria-expanded={!!report} disabled={locked || busy}
      onClick={() => report ? setReport(undefined) : void perform(() => load())}>能力档案</Button>
    {report && <>
      <small>以下仅为人工记录；未知项不会自动推测。共用记录只证明保存的镜头中有确切素材，不证明适配效果。</small>
      <label>档案类别<select value={category} disabled={locked || busy} onChange={event => {
        const next = event.target.value as ArsenalDossierCategory;
        setCategory(next); setField(arsenalDossierFields[next][0]!); setBasis('observed'); setUses([]); setReport(undefined);
        void perform(() => load(next));
      }}>{ArsenalDossierCategory.options.map(row => <option key={row} value={row}>{categoryNames[row]}</option>)}</select></label>
      {report.previousVersionRecords > 0 && <details><summary>有 {report.previousVersionRecords} 条旧版记录，未继承到当前素材。</summary>
        {report.previous.map(row => <div key={row.record.id}>
          旧版 {row.sourceDigest.slice(0, 12)} · {names[row.record.entry.field]}：{String(row.record.entry.value)} · {row.record.note}
        </div>)}
        {report.previous.length < report.previousVersionRecords && <small>仅显示最近 16 条旧版记录。</small>}
      </details>}
      <dl>{report.fields.map(row => <div key={row.field}><dt>{names[row.field]}</dt>
        <dd>{row.current ? <>{row.field === 'orientation' ? orientations[row.current.entry.value as keyof typeof orientations] : String(row.current.entry.value)}
          {' · ' + describe(row.current)}<small> · {row.current.note}</small></> : '未知（未记录）'}
          {row.history.length > 0 && <details><summary>此前依据 · {row.history.length} 条</summary>
            {row.history.map(record => <div key={record.id}>{String(record.entry.value)} · {describe(record)} · {record.note}</div>)}</details>}</dd></div>)}</dl>
      <form key={category + field + (selected?.id ?? '')} onSubmit={event => {
        event.preventDefault();
        const data = new FormData(event.currentTarget), raw = String(data.get('value') ?? '').trim(), note = String(data.get('note') ?? '').trim();
        if (!raw || !note) return;
        const value = field === 'seatHeightPx' || field === 'durationMs' ? Number(raw) : raw;
        const relatedUseId = String(data.get('use') ?? '');
        void perform(async () => {
          const result = await request({ type: 'material-dossier-record', anchor: fileOf(anchor), category, entry: { field, value },
            basis, note, ...(selected && { priorId: selected.id }), ...(basis === 'trial-reported' && relatedUseId && { relatedUseId }) });
          if (result?.kind !== 'material-dossier-recorded') throw Error('记录未确认保存。');
          if (alive.current) setMessage('档案已保存，前次依据仍保留。');
          await load();
        });
      }}>
        <label>记录字段<select value={field} disabled={locked || busy} onChange={event => setField(event.target.value as ArsenalDossierField)}>
          {arsenalDossierFields[category].map(row => <option key={row} value={row}>{names[row]}</option>)}</select></label>
        <label>观察值{field === 'orientation' ? <select name="value" disabled={locked || busy} required>
          {Object.entries(orientations).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select> : <input name="value" required maxLength={400} disabled={locked || busy}
          type={field === 'seatHeightPx' || field === 'durationMs' ? 'number' : 'text'} min={field === 'durationMs' ? 1 : 0}
          step={field === 'seatHeightPx' ? 'any' : '1'} />}</label>
        <label>依据类型<select value={basis} disabled={locked || busy} onChange={event => {
          const next = event.target.value as typeof basis;
          setBasis(next);
          if (next === 'trial-reported') void perform(async () => {
            const result = await request({ type: 'material-related', anchor: fileOf(anchor) });
            if (result?.kind !== 'material-related') throw Error('共用记录暂不可查。');
            if (alive.current) setUses(result.items.filter(row => row.origin === 'used' && row.status === 'available' && row.use));
          });
        }}><option value="observed">人工观察</option><option value="trial-reported">人工报告的试演</option></select></label>
        {basis === 'trial-reported' && <label>附已有共用记录（可空）<select name="use" disabled={locked || busy}>
          <option value="">未附确切共用证明</option>{uses.map(row => <option value={row.id} key={row.id}>{row.target.relativePath}</option>)}
        </select></label>}
        <label>原始依据/条件<input name="note" required maxLength={400} disabled={locked || busy} /></label>
        <Button type="submit" variant="secondary" disabled={locked || busy}>{selected ? '纠正并保留旧依据' : '记录能力依据'}</Button>
      </form>
    </>}
    {message && <small role="status">{message}</small>}
    {error && <small role="alert">{error}</small>}
  </div>;
}
