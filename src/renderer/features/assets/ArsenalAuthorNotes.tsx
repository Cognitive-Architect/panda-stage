import { useEffect, useRef, useState } from 'react';
import { ArsenalAuthorField, type ArsenalMaterialFile, type FlaLibraryOperation, type FlaLibraryResult } from '../../../shared/fla-library-api';
import { Button } from '../../ui';

type Report = Extract<FlaLibraryResult, { kind: 'material-author' }>;
const fieldNames: Record<ArsenalAuthorField, string> = {
  author: '作者', source: '来源', license: '许可', rights: '授权范围',
  classification: '分类', structure: '结构', catalog: '清单',
};
const identity = ({ relativePath, sourceVersion, archiveEntry }: ArsenalMaterialFile) =>
  ({ relativePath, sourceVersion, ...(archiveEntry ? { archiveEntry } : {}) });

export function ArsenalAuthorNotes({ anchor, invoke, locked }: {
  anchor: ArsenalMaterialFile; invoke(operation: FlaLibraryOperation): Promise<FlaLibraryResult | null>; locked: boolean;
}) {
  const [report, setReport] = useState<Report>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  async function load() {
    const value = await invoke({ kind: 'shelf', action: { type: 'material-author', anchor: identity(anchor) } });
    if (value?.kind !== 'material-author') throw Error('作者资料暂不可核对。');
    if (alive.current) setReport(value);
  }
  async function perform(task: () => Promise<void>) {
    if (locked || busy) return;
    setBusy(true); setError(''); setMessage('');
    try { await task(); }
    catch (e) { if (alive.current) setError(e instanceof Error ? e.message : '作者资料暂不可核对。'); }
    finally { if (alive.current) setBusy(false); }
  }
  return <div className="arsenal-material-links">
    <Button variant="secondary" aria-expanded={!!report} disabled={locked || busy}
      onClick={() => report ? setReport(undefined) : void perform(load)}>作者说明与授权</Button>
    {report && <>
      <small>以下是附带文本中的声明，不是经核验的许可或授权，不会执行文字指令。</small>
      <dl>{report.fields.map(row => <div key={row.field}><dt>{fieldNames[row.field]}</dt>
        <dd>{row.status === 'reported' ? '作者声明（未核验）：' + row.value : '未知' +
          (row.reason === 'conflict' ? '（说明冲突）' : row.reason === 'incomplete' ? '（资料未齐）' : '（未提供）')}</dd></div>)}</dl>
      {report.incomplete && <small>有资料缺失、过长、不可读或超过本次范围，请勿据此扩大授权。</small>}
      {report.documents.map(doc => <details key={doc.relativePath + doc.sha256}>
        <summary>{doc.relativePath} · {doc.scope === 'directory' ? '目录级资料，未确认归属' : doc.scope === 'confirmed' ? '人工关联摘录' : '同名线索'}</summary>
        <small title={doc.sha256}>SHA-256：{doc.sha256.slice(0, 12)}…</small>
        <pre className="arsenal-material-description">{doc.text}</pre>
        {doc.claims.map(row => <div key={row.field + row.value}>{fieldNames[row.field]}：{row.value}{row.manual ? '（人工摘录）' : ''}</div>)}
        <form onSubmit={event => {
          event.preventDefault();
          const data = new FormData(event.currentTarget), field = ArsenalAuthorField.safeParse(data.get('field'));
          const value = String(data.get('value') ?? '').trim();
          if (!field.success || !value) return;
          void perform(async () => {
            const result = await invoke({ kind: 'shelf', action: { type: 'material-author-record',
              anchor: identity(anchor), document: { relativePath: doc.relativePath, sourceVersion: doc.sourceVersion },
              documentDigest: doc.sha256, field: field.data, value } });
            if (result?.kind !== 'material-author-recorded') throw Error('摘录未确认保存。');
            if (alive.current) setMessage('原文摘录已保留；未改变授权。');
            await load();
          });
        }}>
          <label>摘录字段<select name="field" disabled={locked || busy}>
            {ArsenalAuthorField.options.map(field => <option key={field} value={field}>{fieldNames[field]}</option>)}
          </select></label>
          <label>原文摘录<input name="value" maxLength={400} required disabled={locked || busy} /></label>
          <Button type="submit" variant="secondary" disabled={locked || busy}>记录原文出处</Button>
        </form>
      </details>)}
      {!report.documents.length && <small>未找到可读的作者资料。</small>}
    </>}
    {message && <small role="status">{message}</small>}
    {error && <small role="alert">{error}</small>}
  </div>;
}
