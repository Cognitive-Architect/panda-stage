import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowDown, ArrowUp, Copy, X } from 'lucide-react';
import type { Layer, Project } from '../../../domain';
import { evaluatedLayerWorldMatrix } from '../../../domain/layer-parent-space';
import type { GraphicWorkshopRequest as Request, GraphicWorkshopStep as Step } from '../../../domain/models/graphicWorkshop';
import { captureGraphicWorkshop, workshopAttachments, workshopDefinition } from '../../../domain/services/GraphicWorkshopPiece';
import { currentWorkshopRequest, type WorkshopTarget } from '../../../domain/services/GraphicWorkshopService';
import { prepareShotCamera } from '../../../domain/shot-camera';
import { evaluateExportShotAtTime } from '../../../export-renderer/evaluateExportShotAtTime';
import { createGraphicPaletteSession } from '../../shell/graphicPaletteSource';
import { buildProductPreviewImagePlan } from '../../shell/productPreviewModel';
import { useProductPreviewImages } from '../../shell/productPreviewImages';
import { CanvasStage } from '../../stage/CanvasStage';
import type { EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { Button, DecorativeIcon, IconButton } from '../../ui';
import { PartSourceEvidenceDetails } from '../assets/PartSourceEvidenceDetails';
import { useWorkshopBatch } from './useWorkshopBatch';
import { trapDialogTabKey } from '../../ui/dialogFocus';
import { timelineUiStore } from '../timeline/timelineUiStore';
import './graphicPaletteDialog.css';
import './graphicWorkshop.css';

type Preview = Awaited<ReturnType<ReturnType<typeof createGraphicPaletteSession>['workshop']>>;
type Props = { snapshot: EditorProjectSnapshot; shotId: string; layer: Layer; partId?: string };

export function GraphicWorkshopButton({ snapshot, shotId, layer, partId }: Props) {
  const [opened, setOpened] = useState<{ snapshot: EditorProjectSnapshot; target: WorkshopTarget; partId?: string }>();
  const opener = useRef<HTMLButtonElement>(null);
  const definition = workshopDefinition(snapshot.project, layer);
  if (!definition) return null;
  return <>
    <Button variant="secondary" ref={opener} disabled={layer.locked}
      onClick={() => setOpened({ snapshot, target: { layerId: layer.id, shotId, animationId: definition.id }, partId })}>加工配方</Button>
    {layer.source.kind === 'asset' && <PartSourceEvidenceDetails project={snapshot.project}
      projectRoot={snapshot.projectRoot} source={{ kind: 'image', assetId: layer.source.assetId }} />}
    {opened && <WorkshopDialog {...opened} stale={opened.snapshot !== snapshot} close={() => {
      setOpened(undefined);
      requestAnimationFrame(() => opener.current?.focus({ preventScroll: true }));
    }} />}
  </>;
}

function WorkshopFrame({ project, target, time, local, root }: {
  project: Project; target: WorkshopTarget; time: number; local: boolean; root: string;
}) {
  const shot = project.shots.find(row => row.id === target.shotId)!;
  const evaluated = useMemo(() => evaluateExportShotAtTime(project, shot, time), [project, shot, time]);
  const imagePlan = useMemo(() => buildProductPreviewImagePlan(project, shot, evaluated), [project, shot, evaluated]);
  const assets = useProductPreviewImages(root, project, imagePlan);
  const camera = useMemo(() => prepareShotCamera(project, shot, 'static'), [project, shot]);
  const owner = evaluated.layers.find(row => row.id === target.layerId);
  const center = local && owner && evaluatedLayerWorldMatrix(owner);
  const [failed, setFailed] = useState<typeof evaluated>();
  if (assets.status === 'error' || assets.status === 'degraded' || failed === evaluated) return <p role="alert">当前帧素材未完整显示</p>;
  if (assets.status !== 'ready') return <p role="status">载入中…</p>;
  return <CanvasStage project={project} evaluatedShot={evaluated} assetUrls={assets.urls} caption={null} showStageLabel={false}
    camera={center ? { centerX: center.tx, centerY: center.ty, zoom: 2.5 } : camera(time)}
    onError={() => setFailed(evaluated)} onImageResourceFailure={() => setFailed(evaluated)} />;
}

function WorkshopDialog({ snapshot, target, partId, stale, close }: {
  snapshot: EditorProjectSnapshot; target: WorkshopTarget; partId?: string; stale: boolean; close(): void;
}) {
  const { project, projectRoot } = snapshot;
  const dialog = useRef<HTMLDialogElement>(null);
  const [session] = useState(() => createGraphicPaletteSession(snapshot, window.pandaStage.assets));
  const [request, setRequest] = useState(() => currentWorkshopRequest(project, target, Math.round(timelineUiStore.getSnapshot().currentTimeMs)));
  const [time, setTime] = useState(request.timeMs ?? 0);
  const [local, setLocal] = useState(false);
  const [view, setView] = useState<'原件'|'上次结果'|'当前手修'|'预演'>('预演');
  const [draft, setDraft] = useState<{ input: Request; preview: Preview }>();
  const [active, setActive] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const preview = draft?.input === request ? draft.preview : undefined;
  const batch = useWorkshopBatch(project, target, session, request, setRequest, () => setView('预演'), busy || stale, partId);
  const activePreview = batch.open ? batch.preview : preview;
  const shot = project.shots.find(row => row.id === batch.target.shotId)!;
  const step = request.steps[active];
  const choices = useMemo(() => project.shots.flatMap(shot => shot.layers.flatMap(layer => {
    if (layer.id === target.layerId && shot.id === target.shotId) return [];
    const source = workshopDefinition(project, layer);
    if (!source) return [];
    const patch = 'derivedSource' in source && !!source.derivedSource?.gapPatch;
    return [{ label: shot.name + ' · ' + layer.name, layer, patch,
      target: { layerId: layer.id, shotId: shot.id, animationId: source.id } }];
  })), [project, target]);
  const anchors = useMemo(() => {
    try { return workshopAttachments(project, target, request.timeMs ?? 0); }
    catch { return []; }
  }, [project, target, request.timeMs]);
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  useEffect(() => {
    let cancelled = false;
    setError('');
    if (!request.steps.length || !request.name.trim() || stale) return;
    const timer = window.setTimeout(() => {
      void session.workshop(target, request, 'workbench').then(preview => {
        if (!cancelled) setDraft({ input: request, preview });
      }).catch(reason => { if (!cancelled) setError(reason instanceof Error ? reason.message : '不能预览。'); });
    }, 100);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [request, session, target, stale]);
  async function apply() {
    if (!activePreview || busy || stale || batch.busy) return;
    setBusy(true);
    try {
      const commit = await session.verifyWorkshop(activePreview);
      commit();
      close();
    } catch (reason) { setError(reason instanceof Error ? reason.message : '请重新预览。'); }
    finally { setBusy(false); }
  }
  function edit(patch: Partial<Request>) {
    setRequest({ ...request, acceptPartial: undefined, conflicts: undefined, ...patch });
    setView('预演');
  }
  function modify(value: Partial<Step>) {
    edit({ steps: request.steps.map((row, i) => i === active ? { ...row, ...value } : row) });
  }
  function append(row: Omit<Step, 'id'>, prefix: string) {
    let index = request.steps.length + 1;
    while (request.steps.some(step => step.id === prefix + index)) index++;
    edit({ steps: [...request.steps, { ...row, id: prefix + index }] });
    setActive(request.steps.length);
  }
  function move(index: number) {
    const rows = [...request.steps];
    rows.splice(index, 0, rows.splice(active, 1)[0]!);
    edit({ steps: rows });
    setActive(index);
  }
  const sourceList = (replace: boolean) => <select aria-label={replace ? '更换部件' : '添加部件'} value=""
    onChange={event => {
      const donor = choices[Number(event.target.value)];
      if (!donor) return;
      const kind = donor.patch ? 'patch' : 'assembly';
      const piece = { ...(replace ? step?.piece : {}), shotId: donor.target.shotId, layerId: donor.layer.id, version: undefined, kind } as NonNullable<Step['piece']>;
      if (replace) modify({ piece });
      else append({ piece }, donor.patch ? '补片' : '装配');
    }}><option value="" disabled>{replace ? '换源' : '添加装配或补片'}</option>
    {choices.map((row, i) => row.layer.source.kind !== 'character' && <option key={i} value={i}>{row.label}</option>)}</select>;
  const picture = batch.open ? (view === '预演' ? batch.preview?.project : project) :
    preview && ({ 原件: preview.baseline, 上次结果: preview.prior, 当前手修: project, 预演: preview.project })[view];
  return createPortal(<dialog ref={dialog} className="graphic-palette graphic-workshop" aria-label="加工配方"
    onCancel={e => { e.preventDefault(); if (!busy) close(); }}
    onKeyDown={event => { event.stopPropagation(); trapDialogTabKey(dialog.current, event); }}>
    <header>
      <strong>加工配方</strong>
      <input aria-label="配方名" maxLength={100} value={request.name} onChange={e => edit({ name: e.target.value })} />
      <select aria-label="套用来源" value="" onChange={event => {
        if (event.target.value === 'current') {
          const input = captureGraphicWorkshop(project, target, time);
          edit({ name: input.name, source: input.source, steps: input.steps, timeMs: time });
          setActive(0);
          return;
        }
        const donor = choices[Number(event.target.value)];
        if (!donor) return;
        const input = currentWorkshopRequest(project, donor.target, time);
        edit({ name: input.name, source: input.source, steps: input.steps, timeMs: time });
        setActive(0);
      }}><option value="" disabled>套用来源</option><option value="current">从当前图层读取</option>
        {choices.map((row, i) => <option key={i} value={i}>{row.label}</option>)}</select>
      <IconButton aria-label="关闭" disabled={busy} onClick={close} icon={<DecorativeIcon icon={X} />} />
    </header>
    <div className="graphic-palette-body">
      <div className="workshop-comparison">
        <div className="workshop-row">{(['原件', '上次结果', '当前手修', '预演'] as const).map(mode =>
          <Button key={mode} aria-pressed={view === mode} disabled={batch.open && (mode === '原件' || mode === '上次结果')}
            variant={view === mode ? 'primary' : 'secondary'} onClick={() => setView(mode)}>{mode}</Button>)}
          <Button variant="secondary" aria-pressed={local} onClick={() => setLocal(!local)}>{local ? '全景' : '放大局部'}</Button>
        </div>
        <div className="workshop-frame" style={{ aspectRatio: project.width / project.height }}>
          <WorkshopFrame target={batch.target} root={projectRoot} time={Math.min(time, shot.durationMs - 1)} local={local} project={picture ?? project} />
        </div>
        <div className="workshop-row">
          <input aria-label="查看时刻" type="range" min={0} max={shot.durationMs - 1} value={time} onChange={e => setTime(Number(e.target.value))} />
          <span>{time} ms</span><Button variant="secondary" onClick={() => edit({ timeMs: time })}>用这格对位</Button>
        </div>
      </div>
      <section className="graphic-palette-tools" aria-label="加工步骤">
        {batch.panel}
        <div className="workshop-row">{sourceList(false)}
          <Button variant="secondary" onClick={() => append({ look: { colors: [{ from: '#ffffff', to: '#000000' }] } }, '配色')}>加配色</Button>
        </div>
        <div className="workshop-steps">
          {request.steps.map((row, i) => {
            const result = preview?.report.steps[i];
            const piece = row.piece && choices.find(option => option.target.shotId === row.piece?.shotId && option.layer.id === row.piece.layerId);
            return <button key={row.id} aria-pressed={i === active} onClick={() => setActive(i)}>
              <span>{row.id}{piece ? ' · ' + piece.layer.name : ''}</span>
              <span>{result?.reason ?? (result?.status === 'ready' ? '已就绪' : !row.enabled && row.enabled !== undefined ? '停用' : '')}</span>
            </button>;
          })}
        </div>
        {step && <>
          <div className="workshop-row">
            <label><input type="checkbox" checked={step.enabled !== false} onChange={e => modify({ enabled: e.target.checked })} />启用</label>
            <IconButton aria-label="上移" onClick={() => move(active - 1)} disabled={!active} icon={<DecorativeIcon icon={ArrowUp} />} />
            <IconButton aria-label="下移" onClick={() => move(active + 1)} disabled={active >= request.steps.length - 1} icon={<DecorativeIcon icon={ArrowDown} />} />
            <IconButton aria-label="复制步骤" onClick={() => append(step, '副本')} icon={<DecorativeIcon icon={Copy} />} />
          </div>
          {step.piece && <>
            {sourceList(true)}
            <select aria-label="挂点" value={step.piece.attachment ?? 'auto'} onChange={e =>
              modify({ piece: { ...step.piece!, attachment: e.target.value === 'auto' ? undefined : e.target.value } })}>
              <option value="auto">自动对位</option><option value="">图层中心</option>
              {anchors.map(row => <option value={row.key} key={row.key}>{row.label}</option>)}
            </select>
            <div className="workshop-offsets">{(['offsetX', 'offsetY', 'scaleX', 'scaleY', 'rotationDeg'] as const).map((field, i) =>
              <label key={field}>{['横移','纵移','宽度','高度','角度'][i]}
                <input type="number" step={field.startsWith('scale') ? 0.05 : 1}
                  value={step.piece![field] ?? (field.startsWith('scale') ? 1 : 0)}
                  onChange={e => modify({ piece: { ...step.piece!, [field]: Number(e.target.value) } })} /></label>)}</div>
          </>}
          {step.look && <LookControls look={step.look} set={look => modify({ look })} />}
          {request.steps.length > 1 && <details><summary>依赖步骤</summary>{request.steps.filter(row => row !== step).map(row => (
            <label key={row.id}><input type="checkbox" checked={!!step.dependsOn?.includes(row.id)} onChange={e => modify({
              dependsOn: e.target.checked ? [...(step.dependsOn ?? []), row.id] : step.dependsOn?.filter(id => id !== row.id),
            })} />{row.id}</label>
          ))}</details>}
        </>}
        {preview?.report.conflicts.map(row => <label key={row.key}>{row.name}
          <select aria-label={'冲突 ' + row.name} value={row.choice ?? ''} onChange={e => setRequest({ ...request,
            conflicts: { ...request.conflicts, [row.key]: e.target.value as 'keep'|'replace' } })}>
            <option value="" disabled>选择处理</option><option value="keep">留手修</option><option value="replace">重算</option>
          </select></label>)}
      </section>
    </div>
    <footer>
      <div>{(stale || error) && <span role="alert">{stale ? '工程已变化，请重新打开。' : error}</span>}
        {preview?.report.partial && <label><input type="checkbox" checked={!!request.acceptPartial}
          onChange={e => setRequest({ ...request, acceptPartial: e.target.checked || undefined })} />只采用成功部分</label>}
      </div>
      <input aria-label="另存方案" placeholder="另存方案名" value={request.saveAsTake ?? ''}
        onChange={event => setRequest({ ...request, saveAsTake: event.target.value || undefined })} />
      <Button variant="secondary" disabled={busy} onClick={close}>取消</Button>
      <Button variant="primary" disabled={busy || batch.busy || stale || !activePreview?.report.canApply}
        onClick={() => void apply()}>{batch.open ? batch.label : request.saveAsTake ? '另存并采用' : '采用'}</Button>
    </footer>
  </dialog>, document.body);
}

type Look = NonNullable<Step['look']>;
function LookControls({ look, set }: { look: Look; set(look: Look): void }) {
  return <>
    {look.extraction && (['offsetX', 'offsetY'] as const).map(key => <label key={key}>{key === 'offsetX' ? '横移' : '纵移'}
      <input type="number" value={look.extraction![key]} onChange={e => set({ ...look, extraction: { ...look.extraction!, [key]: Number(e.target.value) } })} /></label>)}
    {look.colors.length > 0 && <input aria-label="目标部位" placeholder="全部部位" value={look.layerNames?.join('、') ?? ''}
      onChange={event => set({ ...look, layerNames: event.target.value ? event.target.value.split('、') : undefined })} />}
    {look.colors.map((row, i) => <div className="workshop-row" key={i}>{(['from', 'to'] as const).map(key => <label key={key}>
      {key === 'from' ? '原色' : '新色'}<input type="color" value={row[key]} onChange={event =>
        set({ ...look, colors: look.colors.map((item, n) => n === i ? { ...item, [key]: event.target.value } : item) })} /></label>)}</div>)}
    {look.visibility?.map((row, i) => <label key={i}><input type="checkbox" checked={row.visible}
      onChange={e => set({ ...look, visibility: look.visibility!.map((item, n) => i === n ? { ...item, visible: e.target.checked } : item) })} />{row.name}</label>)}
  </>;
}
