import { useEffect, useRef, useState } from 'react';
import type { ArsenalNote } from '../../domain/models/arsenalNote';
import { restoreArsenalNotes } from '../../domain/services/ArsenalNotes';
import type { RecoveryHistoricalNotesRequest } from '../../shared/recovery-api';
import { editorProjectStore, type EditorProjectStaleGuard } from '../stores/EditorProjectStore';
import { Button } from '../ui';

const statuses = {
  eligible: '可恢复',
  'already-present': '已经存在，跳过',
  conflict: '同一条场记已修改，保留当前',
  'missing-location': '镜头、图层或时间已不存在，跳过',
  'missing-source': '旧稿缺少记录，跳过',
};

interface Preview {
  notes: ArsenalNote[];
  guard: EditorProjectStaleGuard;
}

export function HistoricalNoteRecovery({ target, disabled }: {
  target: RecoveryHistoricalNotesRequest;
  disabled: boolean;
}) {
  const [preview, setPreview] = useState<Preview | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [working, setWorking] = useState(false);
  const [message, setMessage] = useState('');
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const read = async () => {
    if (!window.pandaStage.recovery.historicalNotes) throw new Error('此版本不支持局部场记恢复。');
    const result = await window.pandaStage.recovery.historicalNotes(target);
    if (!result.ok) throw new Error(result.error.message);
    return result.notes;
  };
  const inspect = async () => {
    if (working || disabled) return;
    setWorking(true);
    setMessage('');
    setPreview(null);
    setSelected([]);
    try {
      const snapshot = editorProjectStore.getSnapshot();
      if (!snapshot || snapshot.projectRoot !== target.projectRoot || snapshot.project.id !== target.projectId) throw new Error('当前工程已切换。');
      const guard: EditorProjectStaleGuard = { snapshot, projectInstanceId: editorProjectStore.getProjectInstanceId(),
        onStale: () => new Error('当前工程已变化，请重新预览。') };
      const notes = await read();
      if (!mounted.current) return;
      editorProjectStore.assertSnapshotCurrent(guard);
      setPreview({ notes, guard });
    } catch (error) {
      if (mounted.current) setMessage(String(error instanceof Error ? error.message : error));
    } finally {
      if (mounted.current) setWorking(false);
    }
  };
  const apply = async () => {
    if (!preview || !selected.length || working || disabled) return;
    setWorking(true);
    try {
      // The exact old file/digest is checked again after user selection; a fresh
      // current snapshot is not substituted when today's work has changed.
      const notes = await read();
      if (!mounted.current) return;
      if (JSON.stringify(notes) !== JSON.stringify(preview.notes)) throw new Error('旧稿已变化，请重新预览。');
      const result = editorProjectStore.editProjectWithResult(project => restoreArsenalNotes(project, notes, selected),
        { label: '局部恢复历史场记', guard: preview.guard });
      setMessage('已恢复 ' + result.value.filter(row => row.status === 'eligible').length + ' 条场记，其余未改动。');
    } catch (error) {
      if (mounted.current) setMessage(String(error instanceof Error ? error.message : error));
    } finally {
      if (mounted.current) { setPreview(null); setSelected([]); setWorking(false); }
    }
  };
  const rows = preview ? restoreArsenalNotes(preview.guard.snapshot.project, preview.notes, preview.notes.map(note => note.id)).value : [];
  return <div className="recovery-historical-notes">
    <Button type="button" variant="secondary" disabled={disabled || working} onClick={() => void inspect()}>预览局部场记恢复</Button>
    {preview && <>
      <p>只恢复选中的缺失场记，不覆盖今日记录，不恢复原素材或镜头内容。</p>
      {!rows.length && <span>这个快照没有场记。</span>}
      {preview.notes.map((note, index) => {
        const status = rows[index]!.status;
        const existing = preview.guard.snapshot.project.arsenalNotes?.find(item => item.id === note.id);
        return <div key={note.id}>
          <label>
            <input type="checkbox" disabled={disabled || working || status !== 'eligible'} checked={selected.includes(note.id)}
              onChange={event => setSelected(previous => event.target.checked ? [...previous, note.id] : previous.filter(id => id !== note.id))} />
            旧稿：{note.text} · {statuses[status]}
          </label>
          {existing && <span>当前：{existing.text}</span>}
        </div>;
      })}
      <Button type="button" variant="secondary" disabled={disabled || working || !selected.length} onClick={() => void apply()}>恢复所选场记</Button>
    </>}
    {message && <span role="status">{message}</span>}
  </div>;
}
