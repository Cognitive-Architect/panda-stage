import { CheckCheck, NotebookPen, Pencil, Plus, Trash2, X } from 'lucide-react';
import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import type { ArsenalNote, ArsenalNoteEdit } from '../../../domain/models/arsenalNote';
import { editArsenalNote, readArsenalNotes } from '../../../domain/services/ArsenalNotes';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { scenePreviewStore } from '../../stores/scenePreviewStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { Button, IconButton } from '../../ui';
import { trapDialogTabKey } from '../../ui/dialogFocus';
import { formatFrameNumber, formatTimecode } from '../timeline/timeGeometry';
import { timelineUiStore } from '../timeline/timelineUiStore';
import './arsenal-notes.css';

type Category = ArsenalNote['category'];
type Entry = ReturnType<typeof readArsenalNotes>[number];
type Draft = Pick<ArsenalNote, 'text' | 'category' | 'timeMs' | 'layerId'> & { original?: Entry };
const categories: Record<Category, string> = {
  choice: '选用', protect: '保留', rejected: '未采用', repair: '修复', missing: '缺件', next: '待办',
};
const changes = { shot: '镜头', assets: '素材', cast: '角色或动画', dialogue: '对白', scene: '布景' };
const repairOutcomes = { unverified: '未验证', 'not-improved': '没有改善', 'director-confirmed': '导演确认改善' };
type RepairDraft = { entry: Entry; snapshot: ReturnType<typeof editorProjectStore.getSnapshot>; solution: string; outcome: keyof typeof repairOutcomes };
const status = { 'outside-shot': '超出镜头', 'missing-layer': '图层已移除', review: '待复核', current: '' };

export function ArsenalNotesDialog({ onBack, onJump }: { onBack(): void; onJump(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [instance] = useState(editorProjectStore.getProjectInstanceId);
  const snapshot = useSyncExternalStore(editorProjectStore.subscribePresentation, editorProjectStore.getSnapshot);
  const project = editorProjectStore.getProjectInstanceId() === instance ? snapshot?.project : undefined;
  const [shotId, setShotId] = useState(() => {
    const active = shotStore.getCurrentShotId();
    return project?.shots.find(s => s.id === active)?.id ?? project?.shots[0]?.id;
  });
  const shot = project?.shots.find(item => item.id === shotId);
  const counts = useMemo(() => {
    const totals = new Map<string, number>();
    for (const { version: { shotId: id } } of project?.arsenalNotes ?? []) totals.set(id, (totals.get(id) ?? 0) + 1);
    return totals;
  }, [project?.arsenalNotes]);
  const other = !counts.has(shotId ?? '') && project?.shots.find(s => counts.has(s.id));
  const entries = useMemo(() => project && shot
    ? readArsenalNotes(project, shot).sort((a, b) => a.timeMs - b.timeMs) : [], [project, shot]);
  const [draft, setDraft] = useState<Draft>();
  const [repairDraft, setRepairDraft] = useState<RepairDraft>();
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const layerName = (id?: string) => id && id === shot?.backgroundLayerId ? '背景' : shot?.layers.find(layer => layer.id === id)?.name;
  const query = search.normalize('NFKC').trim().toLowerCase();
  const visible = entries.filter(entry => [entry.text, categories[entry.category], layerName(entry.layerId), status[entry.status], ...(entry.repairHistory ?? []).flatMap(row => [row.problem, row.solution, repairOutcomes[row.outcome]])]
    .some(value => value?.normalize('NFKC').toLowerCase().includes(query)));
  useLayoutEffect(() => {
    const node = dialog.current!;
    const opener = document.activeElement;
    node.showModal();
    return () => {
      node.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);

  function back() {
    if (repairDraft) { setRepairDraft(undefined); setError(''); return; }
    if (!draft || !shot) onBack();
    else { setDraft(undefined); setError(''); }
  }
  function begin(entry?: Entry) {
    if (!shot) return;
    setError('');
    setRepairDraft(undefined);
    if (entry) {
      setDraft({ original: entry, text: entry.text, category: entry.category, timeMs: entry.timeMs, layerId: entry.layerId });
      return;
    }
    const current = shot.id === shotStore.getCurrentShotId();
    const selected = current ? selectionStore.getSelectedLayerId() : null;
    setDraft({ category: 'choice', text: '', layerId: selected ?? undefined,
      timeMs: current ? Math.min(shot.durationMs - 1, Math.round(timelineUiStore.getSnapshot().currentTimeMs)) : 0 });
  }
  function edit(change: ArsenalNoteEdit) {
    if (!shot || !snapshot || editorProjectStore.getSnapshot() !== snapshot || editorProjectStore.getProjectInstanceId() !== instance) return;
    const original = draft?.original;
    if (original) {
      const current = entries.find(n => n.id === original.id);
      if (!current || current.text !== original.text || current.category !== original.category) {
        if (change.kind === 'remove' && current) {
          begin(current);
          setError('场记已变，请核对新版后再删除。');
        } else setError('原场记已变，请复制新内容后重新打开。');
        return;
      }
    }
    try {
      editorProjectStore.editProject(p => editArsenalNote(p, shot.id, change, 'director').project, '编辑百宝阁场记');
      setError('');
      if (draft) { setDraft(undefined); setSearch(''); }
    } catch (reason) { setError(reason instanceof Error ? reason.message : '无法保存场记。'); }
  }
  function save() {
    if (!draft?.text.trim()) return;
    const { original, category, text, timeMs, layerId } = draft;
    edit(original ? { kind: 'revise', id: original.id, category, text } :
      { kind: 'add', category, text, timeMs, ...(layerId && { layerId }) });
  }
  function jump(entry: Entry) {
    if (!shot || editorProjectStore.getSnapshot() !== snapshot) return;
    scenePreviewStore.clear();
    shotStore.select(shot.id);
    timelineUiStore.seek(entry.timeMs, shot.durationMs);
    if (entry.layerId && entry.status !== 'missing-layer') selectionStore.select(entry.layerId);
    else selectionStore.clear();
    onJump();
  }

  return createPortal(<dialog ref={dialog} aria-label="镜头场记" aria-modal="true" className="arsenal-notes"
    onCancel={event => { event.preventDefault(); back(); }} onKeyDown={event => {
      event.stopPropagation();
      if (event.nativeEvent.isComposing) return;
      trapDialogTabKey(dialog.current, event);
      if (event.key === 'Escape') { event.preventDefault(); back(); }
      if (event.key === 'Enter' && event.ctrlKey && draft) { event.preventDefault(); save(); }
    }}>
    <header>
      <NotebookPen size={18} aria-hidden />
      <strong>镜头场记</strong>
      {project && <select aria-label="场记镜头" disabled={!!draft && !!shot} value={shot?.id ?? ''}
        onChange={event => { setShotId(event.target.value); setSearch(''); setDraft(undefined); setRepairDraft(undefined); setError(''); }}>
        {!shot && <option value="">选择镜头</option>}
        {project.shots.map(s => <option key={s.id} value={s.id}>{s.name}{counts.has(s.id) && ' · ' + counts.get(s.id) + ' 条'}</option>)}
      </select>}
      {!draft && shot && <IconButton aria-label="添加场记" title="添加场记" icon={<Plus size={16} />} onClick={() => begin()} />}
      <IconButton aria-label={draft || repairDraft ? '取消编辑' : '返回资源库'} title={draft || repairDraft ? '取消编辑' : '返回资源库'}
        variant="secondary" icon={<X size={16} />} onClick={back} />
    </header>
    {!project ? <p role="alert">工程已切换，请重新打开资源库。</p> : !shot ? <p>请选择镜头。</p> : draft ?
      <div className="arsenal-note-editor">
        <div className="arsenal-note-tools">
          <select aria-label="场记类型" value={draft.category} onChange={event => setDraft({ ...draft, category: event.target.value as Category })}>
            {Object.entries(categories).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
          <span title={formatTimecode(draft.timeMs)}>{formatFrameNumber(draft.timeMs)}</span>
          {draft.layerId && <span>{layerName(draft.layerId) ?? '图层已移除'}</span>}
          {draft.layerId && !draft.original && <IconButton aria-label="取消关联图层" title="取消关联图层"
            icon={<X size={14} />} variant="secondary" onClick={() => setDraft({ ...draft, layerId: undefined })} />}
        </div>
        <textarea autoFocus rows={5} aria-label="场记内容" maxLength={1000} value={draft.text}
          onChange={event => setDraft({ ...draft, text: event.target.value })} />
        <footer>
          {draft.original && <IconButton aria-label="删除场记" title="删除场记" variant="secondary"
            icon={<Trash2 size={15} />} onClick={() => edit({ kind: 'remove', id: draft.original!.id })} />}
          <Button aria-label="保存场记" title="Ctrl + Enter" disabled={!draft.text.trim()} onClick={save}>保存</Button>
        </footer>
      </div> :
      <>
        {!!entries.length && <input aria-label="搜索场记" type="search" placeholder="搜索场记" value={search} onChange={event => setSearch(event.target.value)} />}
        <ul aria-label="场记列表">
          {visible.map(entry => {
            const frame = formatFrameNumber(entry.timeMs);
            return <li key={entry.id}>
              <Button aria-label={'跳到 ' + frame} title={formatTimecode(entry.timeMs)} variant="secondary"
                disabled={entry.status === 'outside-shot'} onClick={() => jump(entry)}>{frame}</Button>
              <div>
                <div className="arsenal-note-meta">
                  <strong>{categories[entry.category]}</strong>
                  <span>{layerName(entry.layerId)}</span>
                  <span>{entry.source === 'agent' ? 'Agent' : '导演'}</span>
                  {entry.status !== 'current' && <em title={entry.changed.map(key => changes[key]).join('、')}>{status[entry.status]}</em>}
                </div>
                <p>{entry.text}</p>
                {!!entry.repairHistory?.length && <details><summary>修复尝试（{entry.repairHistory.length}）</summary>
                  {entry.repairHistory.map(row => <div key={row.id}>
                    <strong>{repairOutcomes[row.outcome]} · {row.source === 'director' ? '导演' : 'Agent'}</strong>
                    <p>原问题：{row.problem}</p><p>修法：{row.solution}</p>
                    <p>{row.currentInputs ? '修后输入版本与当前一致' : '历史修后输入版本；当前已变化'}；{row.nativeRework ? '已采纳原生改时，未自动留图或验证改善。' : '记录为人工结果，不代表实际画面已复测。'}</p>
                    {row.nativeRework && <>
                      <p>原生接点改时 · 修前 {row.nativeRework.fromMs} ms → 修后 {row.nativeRework.toMs} ms（定位依据）</p>
                      {row.currentInputs && <Button variant="secondary" onClick={() => jump({ ...entry, timeMs: row.nativeRework!.toMs, layerId: row.nativeRework!.layerId })}>回看修后时点</Button>}
                      <p>{row.judgment ? '后续判断：' + repairOutcomes[row.judgment.outcome] + ' · ' + (row.judgment.source === 'director' ? '导演' : 'Agent') + (row.judgment.comment ? ' · ' + row.judgment.comment : '') : '尚未记录后续判断'}</p>
                      {entry.category === 'repair' && row.currentInputs && entry.status !== 'missing-layer' && entry.status !== 'outside-shot' && <>
                        <Button variant="secondary" onClick={() => edit({ kind: 'judge-repair', id: entry.id, attemptId: row.id, outcome: 'not-improved' })}>标记未改善</Button>
                        <Button variant="secondary" onClick={() => edit({ kind: 'judge-repair', id: entry.id, attemptId: row.id, outcome: 'director-confirmed' })}>导演确认改善</Button>
                      </>}
                    </>}
                  </div>)}
                </details>}
                {repairDraft?.entry.id === entry.id && <div className="arsenal-note-editor">
                  <label>修法<textarea aria-label="修法说明" maxLength={1000} value={repairDraft.solution} onChange={event => setRepairDraft({ ...repairDraft, solution: event.target.value })} /></label>
                  <label>结果<select aria-label="修复结果" value={repairDraft.outcome} onChange={event => setRepairDraft({ ...repairDraft, outcome: event.target.value as keyof typeof repairOutcomes })}>
                    {Object.entries(repairOutcomes).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                  </select></label>
                  <Button aria-label="保存修复尝试" disabled={!repairDraft.solution.trim()} onClick={() => {
                    if (!snapshot || snapshot !== repairDraft.snapshot || editorProjectStore.getSnapshot() !== snapshot) { setError('当前工程已变化，请重新打开修复尝试。'); return; }
                    try {
                      editorProjectStore.editProject(p => editArsenalNote(p, shot.id, { kind: 'record-repair', id: entry.id, solution: repairDraft.solution, outcome: repairDraft.outcome }, 'director').project, '记录修复尝试');
                      setRepairDraft(undefined); setError('');
                    } catch (reason) { setError(reason instanceof Error ? reason.message : '无法记录修复尝试。'); }
                  }}>记录尝试</Button>
                  <Button variant="secondary" onClick={() => { setRepairDraft(undefined); setError(''); }}>取消</Button>
                </div>}
              </div>
              <div className="arsenal-note-tools">
                {entry.category === 'repair' && entry.status === 'review' && <Button variant="secondary" aria-label="记录修复尝试" onClick={() => { setError(''); setRepairDraft({ entry, snapshot, solution: '', outcome: 'unverified' }); }}>记录修法</Button>}
                {entry.status === 'review' && <IconButton aria-label="已复核" title="按当前镜头标记已复核" variant="secondary"
                  icon={<CheckCheck size={16} />} onClick={() => edit({ kind: 'recheck', id: entry.id })} />}
                <IconButton aria-label="编辑场记" title="编辑场记" icon={<Pencil size={15} />} variant="secondary" onClick={() => begin(entry)} />
              </div>
            </li>;
          })}
          {!visible.length && <li className="arsenal-notes-empty">
            {entries.length ? '没有匹配的场记' : '这个镜头还没有场记'}
            {other && <Button variant="secondary" onClick={() => { setShotId(other.id); setSearch(''); setError(''); }}>
              查看「{other.name}」的 {counts.get(other.id)} 条场记
            </Button>}
          </li>}
        </ul>
      </>}
    {error && <p role="alert">{error}</p>}
  </dialog>, document.body);
}
