import { useMemo, useState } from 'react';
import type { GraphicWorkshopRequest } from '../../../domain/models/graphicWorkshop';
import type { Project } from '../../../domain/models/project';
import { listWorkshopTargets } from '../../../domain/services/GraphicWorkshopBatch';
import { readInstancePartSourceEvidence } from '../../../domain/services/PartSourceEvidenceService';
import { timelineUiStore } from '../timeline/timelineUiStore';
import type { WorkshopTarget } from '../../../domain/services/GraphicWorkshopService';
import type { createGraphicPaletteSession } from '../../shell/graphicPaletteSource';
import { Button } from '../../ui';

type Session = ReturnType<typeof createGraphicPaletteSession>;
type Draft = Awaited<ReturnType<Session['batch']>>;

export function useWorkshopBatch(project: Project, target: WorkshopTarget, session: Session,
  request: GraphicWorkshopRequest, change: (request: GraphicWorkshopRequest) => void,
  showPreview: () => void, disabled: boolean, partId?: string) {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<number[]>([]);
  const [withdraw, setWithdraw] = useState('');
  const [index, setIndex] = useState<number>();
  const [trial, setTrial] = useState<{ input: GraphicWorkshopRequest; preview: Draft }>();
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const [focus] = useState(() => {
    if (!partId) return;
    try {
      const source = readInstancePartSourceEvidence(project, { ...target, partId,
        timeMs: Math.round(timelineUiStore.getSnapshot().currentTimeMs) }, 'project-use');
      if ('assetId' in source && 'source' in source) return { assetId: source.assetId, partId, version: source.source?.version };
    } catch { /* A non-bitmap part can still use the full instance recipe. */ }
  });
  const choices = useMemo(() => open ? listWorkshopTargets(project, target, focus) : [], [open, project, target, focus]);
  const batches = project.graphicWorkshopBatches?.filter(row => row.definitionId === target.animationId) ?? [];
  const current = open && index !== undefined ? choices[index]?.selection : undefined;
  const preview = open && trial?.input === request ? trial.preview : undefined;
  const inspect = (i: number) => { setIndex(i); showPreview(); };
  const reset = () => { setTrial(undefined); setProblem(''); };
  async function rehearse() {
    try {
      reset(); setBusy(true);
      const input = withdraw ? { kind: 'withdraw' as const, id: withdraw } : { kind: 'update' as const,
        targets: selected.map(i => choices[i]!.selection), recipe: request, focus };
      const draft = await session.batch(target, input, 'workbench');
      setTrial({ input: request, preview: draft });
      const first = draft.report.items[0]!;
      const next = choices.findIndex(row => row.selection.shotId === first.shotId && row.selection.layerId === first.layerId);
      if (next >= 0) inspect(next);
      if (!draft.report.canApply && !draft.report.items.some(row => row.reason)) setProblem('没有需要更新的内容。');
    } catch (error) { setProblem(error instanceof Error ? error.message : '请重新预演。'); }
    finally { setBusy(false); }
  }
  const available = choices.flatMap((row, i) => row.hidden || row.reason ? [] : [i]);
  const history = batches.find(row => row.id === withdraw);
  const panel = <details onToggle={e => { if (e.target === e.currentTarget) {
    setOpen(e.currentTarget.open); setIndex(undefined); reset(); showPreview();
  } }}>
    <summary>同源镜头返工</summary>
    {open && <fieldset className="workshop-linked" disabled={busy || disabled}>
      {!!batches.length && <select aria-label="按来源撤回" value={withdraw} onChange={e => { setWithdraw(e.target.value); reset(); }}>
        <option value="">更新配方</option>
        {[...batches].reverse().map(row => <option key={row.id} value={row.id}>撤回 · {row.name} · {row.entries.length} 处 · {row.id.slice(0,6)}</option>)}
      </select>}
      {!withdraw && <>
        <input aria-label="修改理由" placeholder="修改理由" maxLength={500} value={request.reason ?? ''}
          onChange={e => change({ ...request, reason: e.target.value || undefined })} />
        <Button variant="secondary" onClick={() => { reset(); setSelected(available); }}>选择全部可用镜头</Button>
      </>}
      {history?.reason && <span>{history.reason}</span>}
      {partId && !focus && <span>未定位部件图片，按角色列出</span>}
      {choices.map(({ name, selection, take, reason, hidden, status, frame }, i) => {
        const matches = (row: { shotId: string; layerId: string }) => row.shotId === selection.shotId && row.layerId === selection.layerId;
        if (history && !history.entries.some(matches)) return null;
        const item = preview?.report.items.find(matches);
        return <div key={selection.shotId + selection.layerId}>
          <div className="workshop-row">
            {!withdraw && <input type="checkbox" aria-label={name} checked={selected.includes(i)} disabled={!!reason}
              onChange={e => { reset(); setSelected(e.target.checked ? [...selected, i] : selected.filter(n => n !== i)); }} />}
            <Button variant="secondary" aria-pressed={current === selection} onClick={() => inspect(i)}>
              {name}{take && ' · ' + take}</Button>
          </div>
          {(item?.reason || reason || hidden || frame !== undefined) && <span>{item?.reason ?? reason ??
            (status === 'occlusion' ? '遮挡待核' : status === 'unchecked' ? '待查' : hidden ? '隐藏' : '第 ' + frame + ' 帧可能入画')}</span>}
          {!withdraw && item?.conflicts?.map(row => <label key={row.key}>{row.name}
            <select value={row.choice ?? ''} onChange={e => change({ ...request,
              conflicts: { ...request.conflicts, [row.key]: e.target.value as 'keep'|'replace' } })}>
              <option value="" disabled>选择处理</option><option value="keep">留手修</option><option value="replace">重算</option>
            </select></label>)}
        </div>;
      })}
      <Button variant="secondary" disabled={!withdraw && (!selected.length || !request.steps.length)}
        onClick={() => void rehearse()}>{withdraw ? '预演撤回' : '预演所选镜头'}</Button>
      {problem && <span role="alert">{problem}</span>}
      {preview?.report.items.filter(item => !choices.some(row => row.selection.layerId === item.layerId &&
        row.selection.shotId === item.shotId)).map(item => <span key={item.layerId} role="alert">{item.reason}</span>)}
    </fieldset>}
  </details>;
  return { panel, open, busy, preview, target: current ? { ...target, layerId: current.layerId, shotId: current.shotId } : target,
    label: withdraw ? '撤回此批' : '采用所选镜头' };
}
