import { SupplementOrdersPanel } from './SupplementOrdersPanel';
import { SupplementAssembly, assemblyLabel, type AssemblyEntry } from './SupplementAssembly';
import { SupplementAdoptions, SupplementTrialControls } from './SupplementTrialControls';
import { useContext, useEffect, useRef, useState } from 'react';
import type { Layer, Project, Shot, ImageAsset } from '../../../domain';
import type { CompositionCrop } from '../../../domain/models/compositionCrop';
import { supplementAlternatives, supplementParts, supplementPurpose } from '../../../domain/services/SupplementScope';
import { frameIndexForTimeMs } from '../../../domain/timeline/frame-grid';
import type { SupplementBrief, SupplementReview, SupplementPiece } from '../../../shared/part-supplement-api';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';
import { Button } from '../../ui';
import { AssetReferenceRegionPicker } from '../assets/AssetVideoReference';
import { GenesisScriptContext } from '../shots/GenesisScriptContext';
import { timelineUiStore } from '../timeline/timelineUiStore';
import './supplement-controls.css';

type Props = { project: Project; shot: Shot; layer?: Layer; disabled?: boolean };
type Pick = { asset: ImageAsset; target: Exclude<SupplementBrief['target'], { kind: 'new' }>; name: string };
const full = ({ width, height }: ImageAsset) => ({ x: 0, y: 0, width, height });
const normalize = (asset: ImageAsset, rect: CompositionCrop) => ({
  x: rect.x / asset.width, y: rect.y / asset.height, width: rect.width / asset.width, height: rect.height / asset.height,
});
function pixelBox(asset: ImageAsset, region: CompositionCrop) {
  const x = Math.floor(region.x * asset.width), y = Math.floor(region.y * asset.height);
  return { x, y, width: Math.min(asset.width, Math.ceil((region.x + region.width) * asset.width)) - x,
    height: Math.min(asset.height, Math.ceil((region.y + region.height) * asset.height)) - y };
}

function choices(project: Project, shot: Shot, layer: Layer, frame: number): Pick[] {
  if (layer.source.kind === 'character') {
    const { parts, characterId, skinId } = supplementParts(project, shot.id, layer.id, frame);
    return parts.map(({ part, asset }) => ({ name: part.displayName ?? asset.name, asset, target: {
      kind: 'part', assetId: asset.id, sha256: asset.sha256!, partId: part.partId, skinId, characterId, layerId: layer.id, crop: full(asset),
    } }));
  }
  const prop = layer.localProp;
  const source = layer.source;
  const asset = project.assets.find((row): row is ImageAsset => row.kind === 'image' && source.kind === 'asset' &&
    row.id === (prop?.sourceAssetId ?? source.assetId));
  if (!asset?.sha256) return [];
  return [{ name: asset.name, asset, target: { kind: 'backdrop', assetId: asset.id, sha256: asset.sha256,
    layerId: prop?.backgroundLayerId ?? layer.id, propLayerId: prop && layer.id, crop: prop?.crop ?? full(asset) } }];
}

function MaterialList({ review }: { review: SupplementReview }) {
  const status = { allowed: '允许', restricted: '受限', unknown: '待核' };
  return <section aria-label="实际图文">
    <div className="supplement-images">
      {review.images.map((image, index) => <figure key={index}>
        <img alt={index ? '参考 ' + index : '目标裁片'} src={'data:image/png;base64,' + image.png}/>
        <figcaption>{index ? '参考 ' + index : '裁片'} · 工程{status[image.use]} · 外发{status[image.external]}</figcaption>
      </figure>)}
      {review.mask && <figure><img alt="保护蒙版" src={'data:image/png;base64,' + review.mask}/><figcaption>白色保护</figcaption></figure>}
    </div>
    <p className="supplement-prompt">{review.prompt}</p>
    {review.additions.map(text => <p key={text}>{text}</p>)}
  </section>;
}

export function SupplementControls(props: Props) {
  const actions = useContext(GenesisScriptContext);
  const [open, setOpen] = useState(false);
  const { shot, layer } = props;
  if (!actions?.planVisual || (layer && layer.source.kind !== 'character' && !layer.localProp && shot.backgroundLayerId !== layer.id &&
      !props.project.supplementArtwork?.some(row=>!row.withdrawn && row.layerId===layer.id && row.shotId===shot.id))) return null;
  return <details className="supplement-controls" onToggle={event => event.currentTarget.open && setOpen(true)}>
    <summary>{!layer ? '新画道具' : layer.source.kind === 'character' ? '从当前帧补件' : '局部补画'}</summary>
    {open && <SupplementDraft {...props} key={[editorProjectStore.getProjectInstanceId(), shot.id, layer?.id].join(':')} />}
  </details>;
}

function SupplementDraft({ project, shot, layer, disabled }: Props) {
  const actions = useContext(GenesisScriptContext)!;
  const snapshot = editorProjectStore.getSnapshot();
  const instance = editorProjectStore.getProjectInstanceId();
  const character = layer?.source.kind === 'character';
  const frame = () => frameIndexForTimeMs(timelineUiStore.getSnapshot().currentTimeMs, project.fps);
  const [first, setFirst] = useState(character ? frame : 0);
  const [last, setLast] = useState(character ? frame : Math.max(0,Math.ceil(shot.durationMs * project.fps / 1000)-1));
  const [part, setPart] = useState('');
  const [purpose, setPurpose] = useState<SupplementBrief['purpose']>(character ? 'pose' : layer && !layer.localProp ? 'floor' : 'prop');
  const [must, setMust] = useState(character ? '沿用原件身份、线条、配色和比例透视。保持关节、腕口和握点，透明底，不画道具。'
    : layer ? '沿用原景透视、地面纹理和光影，不画人物。' : '');
  const [free, setFree] = useState('');
  const [area, setArea] = useState<{ assetId: string; sha256: string; region?: CompositionCrop; protect: CompositionCrop[] }>();
  const [protecting, setProtecting] = useState(false);
  const [references, setReferences] = useState<SupplementBrief['references']>([]);
  const [refShotId, setRefShotId] = useState(shot.id);
  const [adding, setAdding] = useState(false);
  const [assembly, setAssembly] = useState<{ project: Project; entries: AssemblyEntry[]; replacing?: number }>();
  const [reviewed, setReviewed] = useState<{ brief: SupplementBrief; data: SupplementReview; project: Project; revision: number }>();
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const serial = useRef(0);
  useEffect(() => () => { serial.current++; }, []);
  if (!snapshot || instance === null || !actions.planVisual) return null;
  const scope = { project, projectRoot: snapshot.projectRoot, baseRevision: snapshot.revision, openInstanceId: instance };
  const active = () => editorProjectStore.getSnapshot()?.project === project && editorProjectStore.getSnapshot()?.revision === scope.baseRevision &&
    editorProjectStore.getProjectInstanceId() === instance && shotStore.getCurrentShotId() === shot.id;
  if (layer && !character && !layer.localProp && shot.backgroundLayerId !== layer.id)
    return <SupplementAdoptions scope={scope} active={active} shotId={shot.id} layerId={layer.id} disabled={disabled}/>;
  let options: Pick[] = [], reason = '';
  try { options = layer ? choices(project, shot, layer, first) : []; }
  catch (problem) { reason = problem instanceof Error ? problem.message : '请选择原生分件。'; }
  const pick = options.find(row => row.target.kind === 'part' && row.target.partId === part) ??
    (!part && character ? options.find(row => row.name === '右手') ?? options[0] : !character ? options[0] : undefined);
  const selected = area && area.assetId === pick?.target.assetId && area.sha256 === pick.target.sha256 ? area : undefined;
  const protect = selected?.protect ?? [];
  const crop = selected?.region ?? (pick?.target.kind === 'part' || layer?.localProp ? pick?.target.crop : undefined);
  const refShot = project.shots.find(row => row.id === refShotId);
  const referenceOptions = adding && refShot ? refShot.layers.flatMap(row => {
    if (row.localProp) return [];
    try { return choices(project, refShot, row, refShot === shot ? first : 0); } catch { return []; }
  }) : [];
  const reset = () => { serial.current++; setBusy(false); setReviewed(undefined); setError(''); };
  const entries = assembly?.project === project ? assembly.entries : [];
  const replacing = assembly?.project === project ? assembly.replacing : undefined;
  const queue = (piece: SupplementPiece) => {
    const entry = { name: assemblyLabel(project, piece), piece, enabled: true };
    const rows = replacing === undefined ? [...entries, entry] : entries.map((old,i) => replacing === i ? entry : old);
    setAssembly({ project, entries: rows });
    reset();
  };
  const restore = (brief: SupplementBrief, replacing?: number) => {
    const { first, last, must, free, target, purpose, references, protect } = brief;
    reset(); setFirst(first); setLast(last); setPurpose(purpose);
    setPart(target.kind === 'part' ? target.partId : '');
    setArea(target.kind === 'new' ? undefined : { assetId: target.assetId, sha256: target.sha256, region: target.crop, protect });
    setProtecting(false); setReferences(references); setMust(must); setFree(free);
    setAssembly({ project, entries, replacing });
  };
  const revise = (index: number) => restore(entries[index]!.piece.brief, index);
  const clearArea = () => { reset(); setArea(undefined); setProtecting(false); };
  const current = reviewed?.project === project && reviewed.revision === scope.baseRevision ? reviewed : undefined;
  const review = async () => {
    if (!active() || (layer && (!pick || !crop))) return;
    const brief: SupplementBrief = { first, last, shotId: shot.id, purpose, must, free, protect, references,
      target: pick && crop ? { ...pick.target, crop } : { kind: 'new' } };
    const n = ++serial.current, navigation = shotStore.getNavigationGeneration();
    setError(''); setBusy(true); setReviewed(undefined);
    try {
      const result = await actions.planVisual!({ ...scope, edit: { kind: 'supplement-review', shotId: shot.id, brief } });
      if (n !== serial.current) return;
      if (!active() || navigation !== shotStore.getNavigationGeneration()) throw new Error('镜头或版本已变，请重新核对。');
      if (!result.ok || !result.supplementReview) throw new Error(result.ok ? '未取得裁片。' : result.message);
      setReviewed({ project, revision: scope.baseRevision, data: result.supplementReview, brief });
    } catch (problem) { if (n === serial.current) setError(problem instanceof Error ? problem.message : '核对失败。'); }
    finally { if (n === serial.current) setBusy(false); }
  };
  const purposes: SupplementBrief['purpose'][] = character ? ['pose','turn','cuff','profile'] : layer ? ['floor','prop'] : ['prop','actor'];
  return <div className="supplement-draft">
    <SupplementAdoptions scope={scope} active={active} shotId={shot.id} layerId={layer?.id} disabled={disabled}/>
    {replacing !== undefined && <Button variant="secondary"
      onClick={() => setAssembly({ project, entries })}>取消替换第 {replacing + 1} 段</Button>}
    <fieldset disabled={busy || disabled}>
      <div className="supplement-row">
        <label>首帧<input type="number" min={0} value={first} onChange={event => {
          reset(); setFirst(event.target.valueAsNumber); }}/></label>
        <label>末帧<input type="number" min={first} value={last} onChange={event => {
          reset(); setLast(event.target.valueAsNumber); }}/></label>
        <Button variant="secondary" onClick={() => { reset(); setFirst(frame()); setLast(frame()); }}>取当前帧</Button>
      </div>
      <div className="supplement-row">
        {character && <select aria-label="补件部位" value={pick?.target.kind === 'part' ? pick.target.partId : ''}
          onChange={event => { clearArea(); setPart(event.target.value); }}>
          {options.map(row => row.target.kind === 'part' && <option key={row.target.partId} value={row.target.partId}>{row.name}</option>)}
        </select>}
        <select aria-label="补件用途" value={purpose} onChange={event => { reset(); setPurpose(event.target.value as typeof purpose); }}>
          {purposes.map(key => <option key={key} value={key}>{supplementPurpose[key]}</option>)}
        </select>
      </div>
      {layer && !pick && <p role="status">{reason || '没有可换原生槽，请保留受保护部件，在原造型处手修。'}</p>}
      {pick && <>
        <details><summary>先查借件与本地加工</summary>{supplementAlternatives(project, pick.asset).map(text => <p key={text}>{text}</p>)}</details>
        <AssetReferenceRegionPicker key={pick.asset.id} asset={pick.asset} projectRoot={scope.projectRoot}
          region={crop && normalize(pick.asset, crop)} protectedRegions={protect.map(rect => normalize(pick.asset, rect))}
          onPickRegion={value => {
            if (busy || disabled) return;
            reset(); const rect = pixelBox(pick.asset, value);
            setArea({ assetId: pick.target.assetId, sha256: pick.target.sha256,
              region: protecting ? selected?.region : rect, protect: protecting ? [...protect, rect].slice(0, 12) : protect });
          }}/>
        <div className="supplement-row">
          <label><input type="checkbox" checked={protecting} onChange={event => setProtecting(event.target.checked)}/>框选保护区</label>
          <Button variant="secondary" onClick={clearArea}>重选范围</Button>
        </div>
      </>}
      <label>必守项<textarea rows={3} maxLength={1000} value={must} placeholder="身份、方向、连接点、前后姿势、剧情标记"
        onChange={event => { reset(); setMust(event.target.value); }}/></label>
      <label>可发挥<input maxLength={1000} value={free} onChange={event => { reset(); setFree(event.target.value); }}/></label>
      {pick && <details onToggle={event => setAdding(event.currentTarget.open)}>
        <summary>参考图 · {references.length}</summary>
        <select aria-label="参考镜头" value={refShotId} onChange={event => setRefShotId(event.target.value)}>
          {project.shots.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
        </select>
        <select aria-label="加入参考" disabled={references.length >= 4} value="" onChange={event => {
          const option = referenceOptions[Number(event.target.value)];
          if (!option || !refShot) return;
          const { target } = option;
          reset(); setReferences(old => [...old, { shotId: refShot.id, frame: refShot === shot ? first : 0,
            layerId: target.layerId, partId: target.kind === 'part' ? target.partId : undefined,
            assetId: target.assetId, sha256: target.sha256, crop: target.crop }]);
        }}>
          <option value="">加入参考</option>
          {referenceOptions.map((row, i) => <option key={i} value={i}>{row.name}</option>)}
        </select>
        {references.map((ref, i) => {
          const image = project.assets.find((asset): asset is ImageAsset => asset.kind === 'image' && asset.id === ref.assetId);
          return <div key={i}>
            {image && <AssetReferenceRegionPicker asset={image} projectRoot={scope.projectRoot} region={normalize(image, ref.crop)}
              onPickRegion={value => { reset(); setReferences(old => old.map((entry, n) => i === n ? { ...entry, crop: pixelBox(image, value) } : entry)); }}/>}
            <Button variant="secondary" onClick={() => { reset(); setReferences(old => old.filter((_, n) => i !== n)); }}>移除参考 {i + 1}</Button>
          </div>;
        })}
      </details>}
    </fieldset>
    <div className="supplement-row">
      <Button disabled={busy || disabled || !must.trim() || Boolean(layer && !crop)} onClick={() => void review()}>预览图文</Button>
      {(busy || reviewed) && <Button variant="secondary" onClick={reset}>取消预览</Button>}
    </div>
    {error && <p role="alert">{error}</p>}
    {reviewed && !current && <p role="status">工程版本已变，请重新核对。</p>}
    {current && <MaterialList review={current.data}/>}
    <SupplementOrdersPanel key={current?.data.reviewId ?? scope.baseRevision} scope={scope}
      active={active} disabled={disabled} shotId={shot.id} layerId={layer?.id} current={current} restore={restore}/>
    {current && (current.brief.target.kind === 'part' || current.brief.target.kind==='new' && current.brief.purpose==='prop'
      || current.brief.purpose==='floor') && <SupplementTrialControls key={current.data.reviewId} brief={current.brief} review={current.data}
      scope={scope} disabled={disabled} active={active} queue={queue} replacing={replacing !== undefined}/>}
    {entries.length > 0 && <SupplementAssembly scope={scope} shot={shot} active={active} entries={entries}
      disabled={disabled} revise={revise} update={rows => setAssembly({ project, entries: rows })}/>}
  </div>;
}
