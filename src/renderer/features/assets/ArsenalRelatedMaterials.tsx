import { useEffect, useRef, useState } from 'react';
import type { ArsenalMaterialFile, FlaLibraryOperation, FlaLibraryResult } from '../../../shared/fla-library-api';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';
import { Button } from '../../ui';

type Report = Extract<FlaLibraryResult, { kind: 'material-related' }>;
type Author = Extract<FlaLibraryResult, { kind: 'material-author' }>;
const labels = { author: '作者原文列出', suggestion: '待试搭配（推测）', used: '已保存同镜头共用' };
const leaf = (path: string) => path.split('/').pop() || path;
const fileOf = ({ relativePath, sourceVersion, archiveEntry }: ArsenalMaterialFile) => ({ relativePath, sourceVersion,
  ...(archiveEntry ? { archiveEntry } : {}) });

export function ArsenalRelatedMaterials({ anchor, invoke, locked }: {
  anchor: ArsenalMaterialFile; invoke(operation: FlaLibraryOperation): Promise<FlaLibraryResult | null>; locked: boolean;
}) {
  const [report, setReport] = useState<Report>();
  const [docs, setDocs] = useState<Author>();
  const [target, setTarget] = useState<ArsenalMaterialFile>();
  const [relativePath, setPath] = useState('');
  const [kind, setKind] = useState<keyof typeof labels>('suggestion');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const alive = useRef(true);
  const anchorKey = JSON.stringify(fileOf(anchor));
  const context = useRef({ anchorKey, invoke });
  if (context.current.anchorKey !== anchorKey || context.current.invoke !== invoke) context.current = { anchorKey, invoke };
  const entered = context.current;
  const active = () => alive.current && context.current === entered;
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    setReport(undefined); setDocs(undefined); setTarget(undefined); setPath('');
    setBusy(false); setError('');
  }, [anchorKey, invoke]);
  const request = (action: Extract<FlaLibraryOperation, { kind: 'shelf' }>['action']) => invoke({ kind: 'shelf', action });
  async function load() {
    if (!active()) return;
    setReport(undefined);
    const result = await request({ type: 'material-related', anchor: fileOf(anchor) });
    if (result?.kind !== 'material-related') throw Error('配套记录暂不可核对。');
    if (active()) setReport(result);
  }
  async function perform(task: () => Promise<void>) {
    if (locked || busy) return;
    setBusy(true); setError('');
    try { await task(); }
    catch (e) { if (active()) setError(e instanceof Error ? e.message : '配套资料暂不可用。'); }
    finally { if (active()) setBusy(false); }
  }
  return <div className="arsenal-material-links">
    <Button variant="secondary" aria-expanded={!!report} disabled={locked || busy}
      onClick={() => report ? setReport(undefined) : void perform(load)}>配套素材</Button>
    {report && <>
      <Button variant="secondary" title="按同名作者说明中的明确名单核对，不自动采用" disabled={locked || busy} onClick={() => void perform(async () => {
        setReport(undefined);
        const result = await request({ type: 'material-related-discover', anchor: fileOf(anchor) });
        if (result?.kind !== 'material-related') throw Error('自动发现配套暂不可用。');
        if (active()) setReport(result);
      })}>发现并保存配套线索</Button>
      {report.items.map(row => <div key={row.id} className="arsenal-material-link">
        <strong>{leaf(row.target.relativePath)}</strong>
        <small>{labels[row.origin]} · {row.status === 'available' ? '已核对来源' : row.status === 'rejected' ? '已拒绝推荐' : '来源待找回或换版'}</small>
        {row.author && <small>{leaf(row.author.relativePath)}：{row.author.quote}</small>}
        {row.reason && <small>{row.reason}</small>}
        {row.use && <small>不等于原速看片验收</small>}
        <details>
          <summary>来源详情</summary>
          <small>{row.target.relativePath}{row.target.archiveEntry && ' · ' + row.target.archiveEntry} · 素材版本：{row.target.sourceVersion}</small>
          {row.author && <small>{row.author.relativePath} · 说明版本：{row.author.sourceVersion}</small>}
          {row.use && <small>工程 {row.use.projectId} · 镜头 {row.use.shotId} · 修订 {row.use.revision}</small>}
        </details>
        {row.origin !== 'used' && row.status !== 'unavailable' && <Button variant="secondary" disabled={locked || busy}
          onClick={() => void perform(async () => {
            const result = await request({ type: 'material-related-reject', anchor: fileOf(anchor), id: row.id, rejected: row.status !== 'rejected' });
            if (result?.kind !== 'material-related-recorded') throw Error('配套更正未确认。');
            await load();
          })}>{row.status === 'rejected' ? '恢复待试' : '拒绝推荐'}</Button>}
      </div>)}
      {report.incomplete && <small>部分关系尚不可核对。</small>}
      {!report.items.length && <small>尚无明确配套记录，不凭同名猜测。</small>}
      <label>配套素材相对路径<input value={relativePath} disabled={locked || busy}
        onChange={event => { setPath(event.target.value); setTarget(undefined); }} /></label>
      <Button variant="secondary" disabled={locked || busy || !relativePath.trim()} onClick={() => void perform(async () => {
        setTarget(undefined);
        const result = await request({ type: 'material-related-target', anchor: fileOf(anchor), relativePath: relativePath.trim() });
        if (result?.kind !== 'material-related-target') throw Error('配套原件不可用。');
        if (active()) setTarget(result.target);
      })}>核对配套原件</Button>
      {target && <form onSubmit={event => {
        event.preventDefault();
        const data = new FormData(event.currentTarget), value = String(data.get('value') ?? '').trim();
        void perform(async () => {
          let origin: Extract<Extract<FlaLibraryOperation, { kind: 'shelf' }>['action'], { type: 'material-related-add' }>['origin'];
          if (kind === 'author') {
            const doc = docs?.documents.find(row => row.relativePath === data.get('document'));
            if (!doc || !value) throw Error('请选择作者说明并摘录原文。');
            origin = { kind, document: { relativePath: doc.relativePath, sourceVersion: doc.sourceVersion }, documentDigest: doc.sha256, quote: value };
          } else if (kind === 'suggestion') {
            if (!value) throw Error('请说明待试理由。');
            origin = { kind, reason: value };
          } else {
            const snapshot = editorProjectStore.getSnapshot(), instance = editorProjectStore.getProjectInstanceId(), shotId = shotStore.getCurrentShotId();
            if (!snapshot?.projectRoot || instance === null || !shotId) throw Error('请先选择已保存的镜头。');
            origin = { kind, scope: { projectRoot: snapshot.projectRoot, projectId: snapshot.project.id,
              openInstanceId: instance, revision: snapshot.revision, shotId } };
          }
          const result = await request({ type: 'material-related-add', anchor: fileOf(anchor), target: fileOf(target), origin });
          if (result?.kind !== 'material-related-recorded') throw Error('配套记录未确认保存。');
          if (active()) { setTarget(undefined); setPath(''); await load(); }
        });
      }}>
        <strong>{target.relativePath}（版本已核对）</strong>
        <label>配套依据<select value={kind} disabled={locked || busy} onChange={event => {
          const next = event.target.value as keyof typeof labels; setKind(next);
          if (next === 'author') void perform(async () => {
            const result = await request({ type: 'material-author', anchor: fileOf(anchor) });
            if (result?.kind !== 'material-author') throw Error('未能读取作者说明。');
            if (active()) setDocs(result);
          });
        }}>{Object.entries(labels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
        {kind === 'author' && <><label>作者说明<select name="document" disabled={locked || busy} required>
          {docs?.documents.map(row => <option value={row.relativePath} key={row.relativePath}>{row.relativePath}</option>)}
        </select></label>{docs?.documents.map(row => <details key={row.relativePath}><summary>{row.relativePath}</summary>
          <pre className="arsenal-material-description">{row.text}</pre></details>)}</>}
        {kind !== 'used' && <label>{kind === 'author' ? '作者原文摘录' : '推测搭配理由'}<input name="value" maxLength={400} required disabled={locked || busy} /></label>}
        {kind === 'used' && <small>只核对此已保存镜头中的确切原件 SHA 和入镜/入轨对象，不自动判断创作效果。</small>}
        <Button type="submit" variant="secondary" disabled={locked || busy}>保存配套依据</Button>
      </form>}
    </>}
    {error && <small role="alert">{error}</small>}
  </div>;
}
