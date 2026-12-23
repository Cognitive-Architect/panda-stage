import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import type { MuseRecordedAdaptation } from '../../../domain/models/museAdaptation';
import { DesktopMuseReadingArchiveSchema } from '../../../shared/desktop-automation-api';
import { MuseReadingLocationSchema, type MuseReadingAction } from '../../../shared/muse-reading-archive';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { Button } from '../../ui';

const replySchema = z.object({
  workId: z.uuid(), version: z.string(), title: z.string().nullable(), revision: z.int(), count: z.int(),
  readThrough: MuseReadingLocationSchema.nullable(), nextOffset: z.int().nullable().optional(),
  rows: z.array(z.object({ key: z.string(), at: MuseReadingLocationSchema, retain: z.enum(['excerpt', 'citation']) })).optional(),
});
type ArchiveView = z.infer<typeof replySchema>;

export function MuseReadingArchiveControl({ snapshot, source, disabled }: {
  snapshot: EditorProjectSnapshot; source: MuseRecordedAdaptation; disabled: boolean;
}) {
  const [version, setVersion] = useState(source.version);
  const [view, setView] = useState<ArchiveView>();
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [selection, setSelection] = useState('');
  const [location, setLocation] = useState({ volume: '', chapter: '', scene: '' });
  const [retain, setRetain] = useState<'excerpt' | 'citation'>('excerpt');
  const [text, setText] = useState('');
  const [citationEnd, setCitationEnd] = useState('');
  const [authorized, setAuthorized] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const epoch = useRef(0);
  const instance = editorProjectStore.getProjectInstanceId();
  useEffect(() => () => { epoch.current++; }, [instance, snapshot.project.id]);
  const start = (view?.readThrough?.end ?? 0) + 1;
  const end = retain === 'excerpt' ? start + Array.from(text).length - 1 : Number(citationEnd);
  async function call(action: MuseReadingAction) {
    if (busy || disabled || !instance || editorProjectStore.getSnapshot() !== snapshot) return;
    const id = ++epoch.current;
    setError(''); setBusy(true); setSelection('');
    try {
      const bridge = window.pandaStage.desktopAutomation;
      const current = await bridge.rehearsal({ name: 'query', target: { kind: 'project' } });
      if (!current.ok) throw Error(current.message);
      const command = DesktopMuseReadingArchiveSchema.parse({ name: 'source.archive', session: current.data.session,
        expectedRevision: snapshot.revision, workId: source.workId, version, action });
      if (id !== epoch.current || editorProjectStore.getSnapshot() !== snapshot ||
        editorProjectStore.getProjectInstanceId() !== instance || command.session.projectId !== snapshot.project.id ||
        command.session.instanceId !== instance) throw Error('工程已经切换，请重新打开原著记录。');
      const result = await bridge.rehearsal(command);
      if (!result.ok) throw Error(result.message);
      if (id !== epoch.current || editorProjectStore.getSnapshot() !== snapshot ||
        editorProjectStore.getProjectInstanceId() !== instance) return;
      const next = replySchema.parse(result.data);
      if (next.workId !== source.workId || next.version !== command.version) throw Error('原著版本回执不匹配。');
      if (action.kind === 'select') {
        setSelection(JSON.stringify({ workId: next.workId, version: next.version, title: next.title,
          readThrough: next.readThrough, excerpts: result.data.excerpts, citations: result.data.citations }, null, 2));
      } else {
        setView(next); if (action.kind === 'append') { setText(''); setCitationEnd(''); setAuthorized(false); setSelected([]); }
      }
    } catch (failure) { if (id === epoch.current) setError(failure instanceof Error ? failure.message : '无法核对已读原著。'); }
    finally { if (id === epoch.current) setBusy(false); }
  }
  return <details><summary>原著长篇分段续读（本机）</summary>
    <p>本机只存明确获准段落。目录不会向外返回整份原文；受限段仅留获准引用。跨版本重新开始，未读未知。</p>
    <label>阅读原著版本<input maxLength={120} value={version} disabled={busy || disabled} onChange={event => {
      epoch.current++; setVersion(event.currentTarget.value); setView(undefined); setSelected([]); setSelection(''); setAuthorized(false);
    }} /></label>
    <label>本页查找<input maxLength={120} value={search} onChange={event => { setSearch(event.currentTarget.value); setView(undefined); setSelected([]); setSelection(''); }} disabled={busy || disabled} /></label>
    <Button variant="secondary" disabled={busy || disabled || !version.trim()} onClick={() =>
      void call({ kind: 'list', offset: 0, limit: 16, ...(search.trim() && { search }) })}>查看目录</Button>
    {view && <>
      <p>已保存 {view.count} 段，版本 {view.version}，{view.readThrough ? '已读至 ' + view.readThrough.chapter + ' / 位置 ' + view.readThrough.end : '尚未读取'}，后文未知。</p>
      <ul>{view.rows?.map(row => <li key={row.key}><label>
        <input type="checkbox" checked={selected.includes(row.key)} disabled={busy || disabled || (!selected.includes(row.key) && selected.length >= 24)}
          onChange={event => { setSelection(''); setSelected(old => event.target.checked ? [...old, row.key] : old.filter(key => key !== row.key)); }} />
        {[row.at.volume, row.at.chapter, row.at.scene].filter(Boolean).join(' / ')} · {row.at.start}–{row.at.end} · {row.retain === 'excerpt' ? '获准摘录' : '仅获准引用'}
      </label></li>)}</ul>
      {view.nextOffset !== null && view.nextOffset !== undefined && <Button variant="secondary" disabled={busy || disabled}
        onClick={() => void call({ kind: 'list', offset: view.nextOffset!, limit: 16, ...(search.trim() && { search }) })}>继续查下一页</Button>}
      <Button variant="secondary" disabled={busy || disabled || !selected.length}
        onClick={() => void call({ kind: 'select', keys: selected })}>取所选 {selected.length} 段</Button>
      {selection && <textarea aria-label="所选原著依据" readOnly rows={6} value={selection} />}
      <details><summary>续读下一段（起点 {start}）</summary>
        {(['volume', 'chapter', 'scene'] as const).map((key, index) => <label key={key}>{['卷（可选）', '章', '场景（可选）'][index]}
          <input maxLength={120} value={location[key]} disabled={busy || disabled}
            onChange={e => { const value = e.currentTarget.value; setLocation(old => ({ ...old, [key]: value })); setAuthorized(false); }} /></label>)}
        <label>获准范围<select value={retain} disabled={busy || disabled} onChange={event => {
          setRetain(event.target.value as 'excerpt' | 'citation'); setText(''); setCitationEnd(''); setAuthorized(false);
        }}><option value="excerpt">保存所选原文</option><option value="citation">只留引用</option></select></label>
        <label>{retain === 'excerpt' ? '此段获准原文' : '获准引用，不填原文'}<textarea maxLength={retain === 'excerpt' ? 5000 : 500}
          value={text} disabled={busy || disabled} onChange={event => { setText(event.target.value); setAuthorized(false); }} /></label>
        {retain === 'citation' ? <label>该段原著末位置<input inputMode="numeric" value={citationEnd} disabled={busy || disabled}
          onChange={event => { setCitationEnd(event.target.value); setAuthorized(false); }} /></label> : <p>此段末位置 {end}（Unicode 字符位置）</p>}
        <label><input type="checkbox" checked={authorized} disabled={busy || disabled} onChange={event => setAuthorized(event.target.checked)} />确认本段允许按所选范围保存</label>
        <Button disabled={busy || disabled || !authorized || !location.chapter.trim() || !text.trim() || !Number.isSafeInteger(end) || end < start || end - start >= 5000}
          onClick={() => {
            const at = { chapter: location.chapter, ...(location.volume.trim() && { volume: location.volume }),
              ...(location.scene.trim() && { scene: location.scene }), start, end };
            void call({ kind: 'append', expectedRevision: view.revision, title: source.title, segment: retain === 'excerpt'
              ? { retain, at, authorized: true, text } : { retain, at, authorized: true, citation: text } });
          }}>保存此段并推进已读边界</Button>
      </details>
    </>}
    {error && <p role="alert">{error}</p>}
  </details>;
}
