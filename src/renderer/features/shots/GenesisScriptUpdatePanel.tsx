import { useEffect, useRef, useState } from 'react';
import type { GenesisScriptCommitResponse, GenesisScriptPlanResponse, GenesisScriptUpdateSelection } from '../../../shared/genesis-script-api';
import type { GenesisScriptUpdateRow } from '../../../domain/scene/genesisScriptUpdate';
import type { EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { scenePreviewStore } from '../../stores/scenePreviewStore';
import { shotStore } from '../../stores/shotStore';
import type { GenesisScriptActions } from './GenesisScriptContext';

type Mapping = 'blocks' | 'dialogues' | 'performances';
type Preview = Extract<GenesisScriptPlanResponse, { ok: true }>;
const STATUS: Record<GenesisScriptUpdateRow['status'], string> = {
  noop: '不变', retained: '保留', add: '新增', update: '更新', remove: '删除',
  'remove-candidate': '删除候选', conflict: '冲突，保留当前', ambiguous: '待指定',
};
const canApply = (row: GenesisScriptUpdateRow) => row.status === 'add' || row.status === 'update' || row.status === 'remove';

export function GenesisScriptUpdatePanel({ snapshot, actions, disabled, initialScript, back, done }: {
  snapshot: EditorProjectSnapshot; actions: GenesisScriptActions; disabled: boolean;
  initialScript: string; back: () => void; done: () => void;
}) {
  const [script, setScript] = useState(initialScript);
  const [request, setRequest] = useState<GenesisScriptUpdateSelection>({ sourceId: '' });
  const [preview, setPreview] = useState<{ result: Preview; snapshot: EditorProjectSnapshot; script: string; author: string }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const generation = useRef(0);
  const operation = useRef(false);
  const instanceId = editorProjectStore.getProjectInstanceId();
  const sources = snapshot.project.genesisScriptSources ?? [];
  const source = sources.find(row => row.id === request.sourceId);
  const signature = JSON.stringify(request);
  const stale = Boolean(preview && (snapshot !== preview.snapshot || script !== preview.script || signature !== preview.author));
  const result = preview?.result;
  const rows = result?.update?.rows ?? [];
  const availableKeys = rows.filter(canApply).map(row => row.key);
  useEffect(() => {
    generation.current++;
    return () => { generation.current++; scenePreviewStore.clear(); };
  }, [instanceId]);

  useEffect(() => { if (disabled) scenePreviewStore.clear(); }, [disabled]);

  async function plan() {
    if (operation.current || busy || disabled || !source || instanceId === null || !script.trim()) return;
    const token = ++generation.current;
    operation.current = true;
    setBusy(true); setError('');
    scenePreviewStore.clear();
    try {
      const next = await actions.plan({ projectRoot: snapshot.projectRoot, project: snapshot.project,
        baseRevision: snapshot.revision, openInstanceId: instanceId, script, update: request,
        previousDialogueRows: result ? [...result.plan.dialogueDraftRows] : undefined });
      if (token !== generation.current) return;
      if (!next.ok) { setError(next.message); return; }
      if (editorProjectStore.getProjectInstanceId() !== instanceId || editorProjectStore.getSnapshot() !== snapshot) {
        setError('工程已经变化，请重新预览。'); return;
      }
      setPreview({ result: next, snapshot, script, author: signature });
    } catch (error) {
      if (token === generation.current) setError(error instanceof Error ? error.message : '无法预览差异。');
    } finally {
      if (token === generation.current) { operation.current = false; setBusy(false); }
    }
  }

  async function commit() {
    if (operation.current || busy || disabled || stale || !result?.update?.changed || !source || instanceId === null ||
      editorProjectStore.getSnapshot() !== snapshot || editorProjectStore.getProjectInstanceId() !== instanceId) return;
    operation.current = true;
    setBusy(true); setError('');
    const token = generation.current;
    const live = () => token === generation.current && editorProjectStore.getProjectInstanceId() === instanceId;
    const settled = (response: GenesisScriptCommitResponse) => {
      if (!live() || !operation.current || (!response.ok && response.uncertain)) return;
      operation.current = false;
      setBusy(false);
      if (!response.ok) setError(response.message);
      else if (response.changed === false) setError('没有需要保存的改动。');
      else setPreview(undefined);
    };
    try {
      const response = await actions.commit({ projectRoot: snapshot.projectRoot, project: snapshot.project, script,
        baseRevision: snapshot.revision, openInstanceId: instanceId, token: result.token, allowPartialConfirm: true,
        updateSourceId: source.id,
      }, '增量更新剧本', id => {
        if (!live()) return false;
        scenePreviewStore.clear(); shotStore.select(id); done(); return true;
      }, settled);
      settled(response);
    } catch (error) {
      settled({ ok: false, message: error instanceof Error ? error.message : '无法保存剧本更新。' });
    }
  }

  function previewShot(row: GenesisScriptUpdateRow) {
    const project = result?.plan.candidateProject;
    const index = project?.shots.findIndex(shot => shot.id === row.shotId) ?? -1;
    const shot = project?.shots[index];
    if (!project || !shot || stale || disabled) return;
    scenePreviewStore.setPreview({ previewProject: project, previewShotId: shot.id, previewShotName: shot.name,
      shotIndex: index, shotCount: project.shots.length });
  }
  function mapping(row: GenesisScriptUpdateRow): { type: Mapping; key: string } {
    const [prefix, key] = row.key.split(':');
    if (prefix === 'block') return { type: 'blocks', key: key! };
    if (prefix === 'dialogue') {
      // Ordinal refers only to this incoming draft, never to formal ownership.
      const ordinal = result?.plan.dialogues.find(entry => entry.draftRowId === row.key.slice('dialogue:'.length))?.ordinal;
      return { type: 'dialogues', key: ordinal === undefined ? row.key.slice('dialogue:'.length) : String(ordinal) };
    }
    return { type: 'performances', key: row.key.slice('performance:'.length) };
  }

  return <section className="auto-scene-panel" aria-label="更新已有剧本">
    <div className="auto-scene-toolbar">
      <button className="auto-scene-secondary-btn" type="button" onClick={back} disabled={busy}>返回生成新内容</button>
      <label>作品<select aria-label="选择已有剧本来源" value={request.sourceId} disabled={busy}
        onChange={event => { scenePreviewStore.clear(); setPreview(undefined); setRequest({ sourceId: event.target.value }); }}>
        <option value="">选择此前生成的作品</option>
        {sources.map(item => <option value={item.id} key={item.id}>{item.name} · {item.shots.length} 镜头</option>)}
      </select></label>
    </div>
    <textarea aria-label="更新后的剧本" className="auto-scene-input" rows={8} value={script}
      onChange={event => { if (!operation.current) { scenePreviewStore.clear(); setPreview(undefined); setRequest({ sourceId: request.sourceId }); setScript(event.target.value); } }}
      readOnly={busy || disabled} />
    <div className="auto-scene-toolbar-actions">
      <button type="button" className="auto-scene-secondary-btn" onClick={() => void plan()}
        disabled={disabled || busy || !source || !script.trim()}>{stale ? '重新预览差异' : '预览差异'}</button>
      <button type="button" className="auto-scene-primary-btn" onClick={() => void commit()}
        disabled={disabled || busy || stale || !result?.update?.changed}>确认选中的更新</button>
    </div>
    {source && <label><input type="checkbox" disabled={busy || disabled}
      checked={request.reestimateDialogueTiming ?? false}
      onChange={event => { setRequest({ ...request, reestimateDialogueTiming: event.target.checked }); scenePreviewStore.clear(); }}
    />重估未配音的自动对白时长</label>}
    {error && <p role="alert">{error}</p>}
    {result?.update && <ul className="auto-scene-issues">
      {rows.map(row => {
        const key = row.key.startsWith('remove:') ? null : mapping(row);
        const removalId = row.key.startsWith('remove:') ? row.targetId : null;
        const options = row.candidates ?? (key?.type === 'blocks' ? source?.shots.map(item => ({ id: item.shotId, label: item.name })) : undefined);
        const selectedKey = row.key;
        const selected = request.selected?.includes(selectedKey) ?? canApply(row);
        return <li key={row.key}>
          <span>{STATUS[row.status]} · {row.label}</span>
          {row.details?.length ? <span>：{row.details.join('；')}</span> : null}
          {row.anchorCoverage && row.anchorCoverage.linked < row.anchorCoverage.total ? (
            <span>：随对白移动 {row.anchorCoverage.linked}/{row.anchorCoverage.total} 项，其余保留原位。</span>
          ) : null}
          {key && options && (row.status === 'ambiguous' || request[key.type]?.[key.key] !== undefined) && <select
            aria-label={`${row.label} 对应项`} disabled={busy}
            value={request[key.type]?.[key.key] === null ? 'new' : request[key.type]?.[key.key] ?? ''}
            onChange={event => {
              const value = event.target.value;
              const entries = { ...request[key.type] };
              if (value === '') delete entries[key.key];
              else entries[key.key] = value === 'new' ? null : value;
              setRequest({ ...request, [key.type]: entries, selected: undefined }); scenePreviewStore.clear();
            }}>
            <option value="">保留，待指定</option><option value="new">新增</option>
            {options.map(item => <option value={item.id} key={item.id}>{item.label}</option>)}
          </select>}
          {removalId && (row.status === 'remove-candidate' || row.status === 'remove') && <label><input type="checkbox"
            checked={request.removals?.includes(removalId) ?? false} disabled={busy}
            onChange={event => {
              setRequest({ ...request, selected: undefined, removals: event.target.checked
                ? [...(request.removals ?? []), removalId] : request.removals?.filter(id => id !== removalId) });
              scenePreviewStore.clear();
            }} />纳入删除预览</label>}
          {(canApply(row) || row.status === 'retained' && request.selected !== undefined && !removalId &&
            request[key?.type ?? 'blocks'] !== undefined) && <label><input type="checkbox"
            checked={selected} disabled={busy}
            onChange={event => {
              const keys = new Set(request.selected ?? availableKeys);
              if (event.target.checked) keys.add(selectedKey); else keys.delete(selectedKey);
              setRequest({ ...request, selected: [...keys] }); scenePreviewStore.clear();
            }} />更新此项</label>}
          {row.shotId && canApply(row) && row.status !== 'remove' && <button type="button" onClick={() => previewShot(row)}
            disabled={stale || disabled}>查看画面</button>}
        </li>;
      })}
    </ul>}
  </section>;
}
