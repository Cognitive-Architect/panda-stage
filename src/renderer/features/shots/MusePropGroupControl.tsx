import { useContext, useState } from 'react';
import type { GenesisScriptSource } from '../../../domain/models/genesisScriptSource';
import { MusePropRevisionRequestSchema, type MuseCausalReview, type MusePropRevisionReceipt, type MusePropRevisionReview } from '../../../domain/models/museAdaptation';
import type { Project } from '../../../domain/models/project';
import { planMusePropRevision } from '../../../domain/scene/musePropRevision';
import { musePropVersions } from '../../../domain/scene/musePropVersions';
import { editorialClock, editorialView } from '../../../domain/selectors/editorialClock';
import { frameIndexForTimeMs } from '../../../domain/timeline/frame-grid';
import { Button } from '../../ui';
import { GenesisScriptContext } from './GenesisScriptContext';

type Grip = { markId: string; x: number; y: number; action: 'unfold' | 'fold' | 'roll' | 'keep'; startFrame: number; endFrame: number; preserve?: boolean };
type Plan = ReturnType<typeof planMusePropRevision>;

export function MusePropGroupControl({ project, source, review, baseVersion, anchorId, compare, replacementAssetId, adopt, current, unknown }: {
  project: Project; source: GenesisScriptSource; review: MuseCausalReview; baseVersion?: string; anchorId: string;
  compare: MusePropRevisionReview['compare']; replacementAssetId: string; adopt: (receipt: MusePropRevisionReceipt) => void;
  current: () => boolean; unknown: boolean;
}) {
  const viewer = useContext(GenesisScriptContext);
  const spans = editorialClock(editorialView(project, review.sequenceId)).spans;
  const [grips, setGrips] = useState<Record<string, Grip>>({});
  const [reason, setReason] = useState('');
  const [material, setMaterial] = useState('');
  const [error, setError] = useState('');
  const [plan, setPlan] = useState<Plan>();
  const anchor = source.causalBindings?.find(row => row.request.operationId === anchorId);
  const versions = musePropVersions(project, source, review.sequenceId, compare);
  const items = review.affectedOccurrenceIds.map(id => {
    const span = spans.find(row => row.occurrence?.id === id)!;
    const available = source.causalBindings?.filter(row => row.request.sequenceId === review.sequenceId &&
      row.request.binding.occurrenceId === id && row.request.binding.role === 'prop' &&
      row.pictureAsset?.assetId === anchor?.pictureAsset?.assetId) ?? [];
    const selected = id === anchor?.request.binding.occurrenceId ? anchor : available.length === 1 ? available[0] : undefined;
    const layer = span.shot.layers.find(row => row.id === selected?.request.binding.targetId);
    const marks = layer?.contactMarks?.filter(row => row.kind === 'grip') ?? [];
    const mark = marks.length === 1 ? marks[0] : undefined;
    const grip = grips[id] ?? { markId: mark?.id ?? '', x: mark?.start.x ?? 0, y: mark?.start.y ?? 0,
      action: 'keep' as const, startFrame: Math.ceil(span.sourceInMs * project.fps / 1000),
      endFrame: Math.max(0, frameIndexForTimeMs(span.sourceOutMs) - 1) };
    const version = versions.find(item => item.operationId === selected?.request.operationId);
    const spin = layer?.shotMotion?.tracks.find(track => track.target.kind === 'layer' &&
      track.property === 'transform.rotationDeg')?.keys;
    return { id, span, selected, marks, grip, version, spin };
  }).sort((a,b) => Number(b.selected === anchor) - Number(a.selected === anchor));
  const play = (candidate: Project) => {
    const span = [...items].sort((a,b) => a.span.index - b.span.index)[0]!.span;
    if (!current() || !viewer?.preview(editorialView(candidate, review.sequenceId), span.shot.id, 'project', {
      width: project.width, height: project.height, fit: 'contain', startTimeMs: span.startMs, readOnlySource: project,
    })) setError('请关闭其他试播后再试。');
  };
  const final = items.some(item => project.shotFinals?.some(entry => entry.shotId === item.span.shot.id));
  const preview = (retain = false) => {
    try {
      if (!anchor?.pictureAsset || !current()) throw Error('请重新比较。');
      const group = items.map(({ selected, span, marks, grip }) => {
        if (!selected) throw Error(span.shot.name + ' · 找不到唯一已确认的同源绑定，请核实或明确缩选。');
        if (!retain && marks.length && (!grip.markId || !material.trim())) throw Error('请选择握点与新件材质。');
        return { bindingOperationId: selected.request.operationId, reason, keepGripEdits: grip.preserve || undefined,
          ...(marks.length && (!retain || grip.preserve) && { grip: { markId: grip.markId, point: { x: grip.x, y: grip.y }, material: material || '原件',
            ...(grip.action !== 'keep' && { motion: { action: grip.action, startFrame: grip.startFrame, endFrame: grip.endFrame } }) } }) };
      });
      const parsed = MusePropRevisionRequestSchema.safeParse({ sourceId: source.id, operationId: crypto.randomUUID(), group,
        reviewOnly: retain ? 'retain' : final ? 'candidate' : undefined,
        review: { causalReview: review, compare, baseVersion, targetId: anchor.request.binding.targetId,
          occurrenceId: anchor.request.binding.occurrenceId, sourceAssetId: anchor.pictureAsset.assetId, replacementAssetId } });
      if (!parsed.success) throw Error('请检查握点和动作帧段。');
      setPlan(planMusePropRevision(project, parsed.data));
      setError('');
    } catch (failure) { setPlan(undefined); setError(failure instanceof Error ? failure.message : '整组保留原版。'); }
  };
  return <section aria-label="绑定道具组">
    <div onChange={() => { setPlan(undefined); setError(''); }}>
      {items.map(({ id, selected, span, marks, grip, version, spin }) => {
        const update = (patch: Partial<Grip>) => setGrips({ ...grips, [id]: { ...grip, ...patch } });
        return <details key={id}><summary>{span.shot.name} · {version ? version.version + ' · ' + version.status : '绑定待核'}</summary>
          {selected && <p>信息落点 · {selected.atMs}ms</p>}
          {!!marks.length && <>
            {version?.manual && <label><input type="checkbox" checked={!!grip.preserve} onChange={event => update({
              preserve: event.target.checked, x: version.point?.x ?? grip.x, y: version.point?.y ?? grip.y, action: 'keep',
            })} />保留手修 · 握点 {version.previous?.point?.x}, {version.previous?.point?.y} → {version.point?.x}, {version.point?.y}
              · 位置 {version.previous?.x}, {version.previous?.y} → {span.shot.layers.find(row => row.id === selected?.request.binding.targetId)?.x},
              {span.shot.layers.find(row => row.id === selected?.request.binding.targetId)?.y}</label>}
            <fieldset disabled={grip.preserve}>
            <label>握点<select value={grip.markId} onChange={event => {
              const mark = marks.find(item => item.id === event.target.value);
              if (mark) update({ markId: mark.id, x: mark.start.x, y: mark.start.y });
            }}><option value="" disabled>选择握点</option>{marks.map(mark => <option key={mark.id} value={mark.id}>{mark.name}</option>)}</select></label>
            <label>新件 X<input type="number" value={grip.x} onChange={event => update({ x: Number(event.target.value) })} /></label>
            <label>新件 Y<input type="number" value={grip.y} onChange={event => update({ y: Number(event.target.value) })} /></label>
            <label>动作<select value={grip.action} onChange={event => {
              const action = event.target.value as Grip['action'];
              update(action === 'roll' && spin?.length ? { action, startFrame: frameIndexForTimeMs(spin[0]!.timeMs),
                endFrame: frameIndexForTimeMs(spin.at(-1)!.timeMs) } : { action });
            }}>
              <option value="keep">保留</option><option value="unfold">展开</option><option value="fold">折叠</option>
              {spin && spin.length > 1 && <option value="roll">按新半径滚动</option>}
            </select></label>
            {grip.action !== 'keep' && <>
              <label>起帧<input type="number" min={0} value={grip.startFrame} onChange={event => update({ startFrame: Number(event.target.value) })} /></label>
              <label>止帧<input type="number" min={1} value={grip.endFrame} onChange={event => update({ endFrame: Number(event.target.value) })} /></label>
            </>}
            </fieldset>
          </>}
        </details>;
      })}
      {items.some(item => item.marks.length) && <label>新件形状与材质<input maxLength={120} value={material} onChange={event => setMaterial(event.target.value)} /></label>}
      <label>本次理由<input maxLength={500} value={reason} onChange={event => setReason(event.target.value)} /></label>
    </div>
    <Button disabled={!reason.trim()} onClick={() => preview()}>预演所选 {items.length} 镜{final && ' · 定稿仅候选'}</Button>
    <Button variant="secondary" disabled={!reason.trim()} onClick={() => preview(true)}>保留所选旧版</Button>
    {plan && <>
      <Button variant="secondary" disabled={!viewer} onClick={() => play(project)}>原版连看</Button>
      {plan.receipt.request.reviewOnly !== 'retain' && <Button variant="secondary" disabled={!viewer}
        onClick={() => play('projection' in plan ? plan.projection : plan.project)}>新版连看</Button>}
      <Button disabled={unknown} onClick={() => adopt(plan.receipt)}>{plan.receipt.request.reviewOnly === 'retain'
        ? '确认保留旧版' : (final ? '另存候选 ' : '整组采用 ') + compare.version}</Button>
      <Button variant="secondary" onClick={() => setPlan(undefined)}>取消换件</Button>
    </>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
