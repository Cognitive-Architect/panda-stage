import { useEffect, useState } from 'react';
import type { z } from 'zod';
import type { WorkbenchPerformanceCommandSchema, WorkbenchPerformanceScope } from '../../shared/desktop-automation-series-api';
import { Button } from '../ui';

type Command = Extract<z.infer<typeof WorkbenchPerformanceCommandSchema>, {
  action: 'identity-list' | 'bind-appearance' | 'preview-identity-split' | 'apply-identity-split' | 'resolve-identity-fact' | 'query';
}>;
type Identity = { identityId: string; label: string };
type Evidence = { shotId: string; layerId: string; timeMs: number };
type Pending = { factId: string; topic: string; choices: { identityId: string; label?: string; available: boolean }[];
  evidence?: Evidence; value?: string };
type Snapshot = {
  identities: Identity[];
  assemblies: { id: string; label: string; occurrences: { shotName: string; layerName: string; layerId: string; shotId: string }[] }[];
  bindings: (Identity & { objectId: string })[]; unresolved: Pending[];
};
type Preview = { expectedImpact: string; impact: { factId: string; topic: string; status: 'move' | 'needs-choice'; evidence?: Evidence; value?: string }[] };
type History = { id: string; context: { identityId: string; episodeId: string; topic: string }; evidenceStatus: string;
  state: { evidence?: Evidence; value?: string } };

async function send(editor: WorkbenchPerformanceScope, command: Command) {
  const result = await window.pandaStage.project.seriesPerformance({ editor, command });
  if (!result.ok) throw new Error(result.message);
  return result.data;
}

export function SeriesIdentityPanel({ editor, seriesId, episodeId, dirty }: {
  editor: WorkbenchPerformanceScope; seriesId: string; episodeId: string; dirty: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [refresh, reload] = useState(0);
  const [data, setData] = useState<Snapshot>();
  const [objectId, setObject] = useState('');
  const [identity, setIdentity] = useState('');
  const [newIdentity, setNewIdentity] = useState('');
  const [preview, setPreview] = useState<{ identityId: string; preview: Preview }>();
  const [history, setHistory] = useState<{ identityId: string; rows: History[]; nextOffset?: number }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { projectRoot, projectId, openInstanceId, revision } = editor;
  const base = { name: 'series.continuity' as const, seriesId, episodeId };
  useEffect(() => {
    if (!open) return;
    let current = true;
    void send({ projectRoot, projectId, openInstanceId, revision, episodeId },
      { name: 'series.continuity', seriesId, episodeId, action: 'identity-list' }).then(result => {
      if (current) setData(result as Snapshot);
    }, error => { if (current) setError(error.message); });
    return () => { current = false; };
  }, [projectRoot, projectId, openInstanceId, revision, episodeId, seriesId, open, refresh]);

  const bound = data?.bindings.find(row => row.objectId === objectId);
  const selected = data?.identities.find(row => row.identityId === identity);
  const spot = (evidence: Evidence) => {
    const occurrence = data?.assemblies.flatMap(row => row.occurrences).find(row =>
      row.shotId === evidence.shotId && row.layerId === evidence.layerId);
    return `${occurrence ? `${occurrence.shotName} / ${occurrence.layerName}` : '保存的出场'} · ${evidence.timeMs} ms`;
  };
  function invalidate(setter: () => void) { setter(); setPreview(undefined); setHistory(undefined); setError(''); }
  async function act(action: 'bind' | 'preview' | 'apply') {
    if (busy || dirty || !objectId || (!selected && !newIdentity.trim())) return;
    setError(''); setBusy(true);
    try {
      const identityId = preview?.identityId ?? selected?.identityId ?? crypto.randomUUID();
      const label = selected?.label ?? newIdentity.trim();
      if (action === 'bind') await send(editor, { ...base, action: 'bind-appearance', objectId, identityId, label });
      if (action !== 'bind' && bound) {
        const correction = { ...base, objectId, fromIdentityId: bound.identityId, toIdentityId: identityId, toLabel: label };
        if (action === 'preview') {
          setPreview({ identityId, preview: await send(editor, { ...correction, action: 'preview-identity-split' }) as Preview });
          return;
        }
        if (preview) await send(editor, { ...correction, action: 'apply-identity-split', expectedImpact: preview.preview.expectedImpact });
      }
      setPreview(undefined); setHistory(undefined); setData(undefined); reload(value => value + 1);
    } catch (error) { setError(error instanceof Error ? error.message : String(error)); setPreview(undefined); }
    finally { setBusy(false); }
  }
  async function readHistory(identityId: string, offset = 0) {
    if (busy) return;
    setBusy(true); setError('');
    try {
      const result = await send(editor, { ...base, action: 'query', recommendResources: true, identityIds: [identityId], offset });
      setHistory({ identityId, rows: result.facts as History[], nextOffset: result.nextOffset as number | undefined });
    } catch (error) { setError(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }
  async function resolve(factId: string, identityId: string) {
    if (dirty || busy || !identityId) return;
    setBusy(true); setError('');
    try {
      await send(editor, { ...base, action: 'resolve-identity-fact', factId, identityId });
      setHistory(undefined); reload(value => value + 1);
    } catch (error) { setError(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }

  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>系列角色身份与装配</summary>
    {error && <p role="alert">{error}</p>}
    {data && <>
      <div className="performance-note-row">
        <label>装配或出场<select value={objectId} disabled={busy} onChange={event => invalidate(() => {
          setObject(event.target.value); setIdentity(''); setNewIdentity('');
        })}><option value="">选已保存的角色</option>
          {data.assemblies.map(assembly => <optgroup label={assembly.label} key={assembly.id}>
            <option value={assembly.id}>整套装配 · {assembly.label}</option>
            {assembly.occurrences.map(occurrence => <option key={occurrence.layerId} value={occurrence.layerId}>
              {occurrence.shotName} / {occurrence.layerName}
            </option>)}
          </optgroup>)}
        </select></label>
        {objectId && <label>{bound ? '改归身份' : '绑定身份'}<select value={identity} disabled={busy} onChange={event =>
          invalidate(() => setIdentity(event.target.value))}><option value="">新身份</option>
          {data.identities.filter(row => row.identityId !== bound?.identityId)
            .map(row => <option key={row.identityId} value={row.identityId}>{row.label}</option>)}
        </select></label>}
        {objectId && !identity && <label>新身份名称<input value={newIdentity} disabled={busy} maxLength={256}
          onChange={event => invalidate(() => setNewIdentity(event.target.value))} /></label>}
        {objectId && <Button type="button" disabled={dirty || busy || (!identity && !newIdentity.trim())}
          onClick={() => void act(bound ? 'preview' : 'bind')}>{bound ? '预览拆绑影响' : '明确绑定'}</Button>}
      </div>
      {bound && <p>现归：{bound.label}。拆绑只更正场记，不重写影片工程。</p>}
      {preview && <>
        {preview.preview.impact.length ? <ul>{preview.preview.impact.map(row => <li key={row.factId}>
          {row.topic} · {row.status === 'move' ? '随此装配转移' : '待明确'}{row.evidence ? ` · ${spot(row.evidence)}` : row.value ? ` · ${row.value}` : ''}
        </li>)}</ul> : <p>没有受影响的历史记录，只更正此绑定。</p>}
        <Button type="button" disabled={busy || dirty} onClick={() => void act('apply')}>确认更正本次绑定</Button>
      </>}
      {data.identities.length > 0 && <label>按身份查历史<select disabled={busy} value={history?.identityId ?? ''} onChange={event => {
        if (event.target.value) void readHistory(event.target.value); else setHistory(undefined);
      }}><option value="">选择系列角色</option>{data.identities.map(row => <option key={row.identityId} value={row.identityId}>{row.label}</option>)}</select></label>}
      {history && <>
        {history.rows.length ? <ul>{history.rows.map(row => <li key={row.id}>
          {row.context.episodeId} · {row.context.topic} · {row.state.evidence ? spot(row.state.evidence) : row.state.value}
          {row.evidenceStatus === 'stale' ? ' · 需重新核证' : ''}
        </li>)}</ul> : <p>没有已归属的记录。</p>}
        {typeof history.nextOffset === 'number' && <Button type="button" variant="secondary" disabled={busy}
          onClick={() => void readHistory(history.identityId, history.nextOffset)}>下一页</Button>}
      </>}
      {data.unresolved.map(row => <label key={row.factId}>待归属 · {row.topic}{row.evidence ? ` · ${spot(row.evidence)}` : row.value ? ` · ${row.value}` : ''}
        <select value="" disabled={busy || dirty} onChange={event => void resolve(row.factId, event.target.value)}>
          <option value="">保留待选择</option>{row.choices.map(choice => <option key={choice.identityId} value={choice.identityId} disabled={!choice.available}>
            {choice.label ?? '未命名身份'}{choice.available ? '' : '（需先绑定本集装配）'}
          </option>)}
        </select>
      </label>)}
    </>}
  </details>;
}
