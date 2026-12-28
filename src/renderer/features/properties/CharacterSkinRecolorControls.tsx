import { useContext, useEffect, useRef, useState } from 'react';
import type { Project, Shot, Layer, ImageAsset } from '../../../domain';
import type { ActionReferenceRegion } from '../../../domain/models/actionReference';
import { canApplyRecoloredSkin, previewRecoloredSkin, skinRecolorParts, skinTrialEditKey, type SkinRecolorEdit } from '../../../domain/services/CharacterSkinRecolorService';
import { GenesisVisualEditSchema, LocalTrialBudget, type GenesisVisualCommitRequest, type GenesisVisualEdit } from '../../../shared/genesis-visual-api';
import { z } from 'zod';
import { AssetReferenceRegionPicker } from '../assets/AssetVideoReference';
import { GenesisScriptContext } from '../shots/GenesisScriptContext';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { Button } from '../../ui';

type SkinPlan = {request:GenesisVisualCommitRequest; project:Project; skinId:string; note?:string; trialEdit?: SkinRecolorEdit};
type Trial = { plan: SkinPlan; edit: SkinRecolorEdit };
const TrialRecord = z.strictObject({ batch: z.uuid(), budget: LocalTrialBudget.optional(),
  edits: z.array(GenesisVisualEditSchema).max(3), pending: z.boolean(), pendingEdit: GenesisVisualEditSchema.optional() });
type TrialRecord = z.infer<typeof TrialRecord>;
const sameTrialEdit = (left: GenesisVisualEdit | undefined, right: SkinRecolorEdit) => left?.kind === 'skin-recolor' &&
  skinTrialEditKey(left) === skinTrialEditKey(right);
const trialStorageKey = (scope: string) => 'panda-stage:local-skin-trial:'+scope;
function readTrialRecord(scope: string): TrialRecord | 'unavailable' | undefined {
  try {
    const raw=window.localStorage.getItem(trialStorageKey(scope));
    if(raw===null)return undefined;
    const saved=TrialRecord.parse(JSON.parse(raw));
    const seen = new Set<string>();
    return {...saved, edits: saved.edits.filter(edit => {
      if (edit.kind !== 'skin-recolor') return false;
      const key=skinTrialEditKey(edit);
      if (seen.has(key)) return false;
      seen.add(key); return true;
    })};
  } catch {return 'unavailable';}
}

type Props={project: Project; shot: Shot; layer: Layer; sourceSkinId: string | null; timeMs: number; disabled: boolean};

export function CharacterSkinRecolorControls(props: Props) {
  const snapshot=editorProjectStore.getSnapshot();
  const {project,shot,layer,sourceSkinId}=props;
  // Scope the persisted pointer to the exact project location and source
  // occurrence, never to the transient React mount or editor instance.
  const scope=JSON.stringify([snapshot?.projectRoot,project.id,shot.id,layer.id,sourceSkinId]);
  return <SkinRecolorControls key={scope} {...props} trialScope={scope}/>;
}

function SkinRecolorControls({project, shot, layer, sourceSkinId, timeMs, disabled,trialScope}: Props & {trialScope:string}) {
  const actions = useContext(GenesisScriptContext);
  const [open,setOpen]=useState(false);
  const [partId,setPartId]=useState('');
  const [region,setRegion]=useState<ActionReferenceRegion>();
  const [protecting,setProtecting]=useState(false);
  const [protectedRegions,setProtectedRegions]=useState<ActionReferenceRegion[]>([]);
  const [referenceId,setReferenceId]=useState('');
  const [reference,setReference]=useState<{ assetId: string; sha256: string; x: number; y: number }>();
  const [applyTo,setApplyTo]=useState<NonNullable<SkinRecolorEdit['applyTo']>>([]);
  const [from,setFrom]=useState('#ff0000');
  const [to,setTo]=useState('#0000ff');
  const [tolerance,setTolerance]=useState(12);
  const [replacement,setReplacement]=useState('');
  const [name,setName]=useState('');
  const [edits,setEdits]=useState<SkinRecolorEdit['parts']>([]);
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState('');
  const [plan,setPlan]=useState<SkinPlan>();
  const [record,setRecord]=useState(()=>readTrialRecord(trialScope));
  const [trials,setTrials]=useState<Trial[]>([]);
  // Only the durable receipt is restored on mount. Ordinary editing is the
  // default; resuming a saved batch is a separate, explicit edit-mode choice.
  const [trialActive,setTrialActive]=useState(false);
  const ordinaryDraft=useRef<{edits:SkinRecolorEdit['parts'];name:string;applyTo:NonNullable<SkinRecolorEdit['applyTo']>}>(undefined);
  const savedBatch=record && record!=='unavailable' ? record.batch : undefined;
  const batch=trialActive ? savedBatch : undefined;
  const trialBudget=record && record!=='unavailable' ? record.budget : undefined;
  function saveRecord(next: TrialRecord) {
    // Never dispatch a new trial without a recoverable pointer.
    window.localStorage.setItem(trialStorageKey(trialScope),JSON.stringify(TrialRecord.parse(next)));
    setRecord(next);
  }
  const [samples,setSamples]=useState(() => [0,1,2].map(() => ({shotId:shot.id,layerId:layer.id,timeMs})));
  const serial=useRef(0);
  useEffect(()=>()=>{serial.current++;},[]);
  const snapshot=editorProjectStore.getSnapshot();
  const instance=editorProjectStore.getProjectInstanceId();
  const liveTrials=trials.filter(row=>row.edit.localTrialBatch===batch && row.plan.request.project===project && row.plan.request.baseRevision===snapshot?.revision &&
    row.plan.request.openInstanceId===instance);
  const current=plan?.request.project===project && plan.request.baseRevision===snapshot?.revision &&
    plan.request.openInstanceId===instance ? plan : undefined;
  let parts: ReturnType<typeof skinRecolorParts> = [];
  try { parts=skinRecolorParts(project,shot.id,layer.id,sourceSkinId); } catch { /* existing native controls handle other character types */ }
  if (!actions?.planVisual || !actions.commitVisual || !snapshot || instance===null || !parts.length || layer.source.kind!=='character') return null;
  const characterId=layer.source.characterId;
  const selected=parts.find(row=>row.part.partId===partId);
  const referenceAssets=project.assets.filter((row): row is ImageAsset => row.kind==='image' && row.mimeType==='image/png' && Boolean(row.sha256));
  const referenceAsset=referenceAssets.find(row=>row.id===referenceId);
  const sampledReference=reference?.assetId===referenceAsset?.id && reference?.sha256===referenceAsset?.sha256 ? reference : undefined;
  const targets=project.shots.flatMap(item=>item.layers.filter(row=>row.source.kind==='character' &&
    row.source.characterId===characterId).map(row=>({shot:item,layer:row})));
  const eligible=targets.filter(row=>canApplyRecoloredSkin(project,row.shot.id,row.layer.id,characterId,sourceSkinId));
  const clearPlan=()=>{serial.current++;setPlan(undefined);setMessage('');setBusy(false);};
  const enterTrial=()=>{
    ordinaryDraft.current={edits,name,applyTo};
    clearPlan();setEdits([]);setName('');setApplyTo([]);setTrialActive(true);
  };
  const exitTrial=()=>{
    clearPlan();setTrialActive(false);
    const draft=ordinaryDraft.current;
    setEdits(draft?.edits??[]);setName(draft?.name??'');setApplyTo(draft?.applyTo??[]);
    ordinaryDraft.current=undefined;
  };
  const updatePart=(operation: SkinRecolorEdit['parts'][number]['operation'])=>{
    if (!selected?.asset.sha256) return;
    clearPlan();
    const row={partId,sourceAssetId:selected.asset.id,sourceSha256:selected.asset.sha256,operation};
    setEdits(old=>[...old.filter(item=>item.partId!==partId),row]);
  };
  async function prepare(previous?: SkinRecolorEdit) {
    if (!snapshot || instance===null || !actions?.planVisual) return;
    const n=++serial.current;
    const scope={project:snapshot.project,projectRoot:snapshot.projectRoot,baseRevision:snapshot.revision,openInstanceId:instance};
    setBusy(true);setPlan(undefined);setMessage('');
    try {
      const edit: SkinRecolorEdit=previous??{kind:'skin-recolor',shotId:shot.id,layerId:layer.id,sourceSkinId,skinName:name.trim(),parts:edits,...(batch ? {localTrialBatch:batch} : {}),...(applyTo.length ? { applyTo } : {})};
      if(edit.localTrialBatch && record && record!=='unavailable' && record.pending &&
        !sameTrialEdit(record.pendingEdit,edit)) throw new Error('请先核对上次试装请求，或明确暂不恢复。');
      const trialRecord = record && record!=='unavailable' && edit.localTrialBatch ? record : undefined;
      const recoverOnly = Boolean(previous || trialRecord?.edits.some(row=>sameTrialEdit(row,edit)) ||
        (trialRecord?.pending && sameTrialEdit(trialRecord.pendingEdit,edit)));
      const minimumConsumed = trialRecord?.budget?.consumed ?? 0;
      if(trialRecord)saveRecord({...trialRecord,pending:true,pendingEdit:edit});
      const result=await actions.planVisual({...scope,edit,...(trialRecord ? {localTrialContext:{recoverOnly,minimumConsumed}} : {})});
      if (serial.current!==n || editorProjectStore.getSnapshot()!==snapshot || editorProjectStore.getProjectInstanceId()!==instance) return;
      if (trialRecord) {
        const budget=result.localTrialBudget;
        if (!budget || budget.consumed < minimumConsumed) {
          // The last verified count and all candidate pointers stay intact
          // when the batch itself cannot be checked.
          setMessage(result.ok ? '原试装组额度待核对，未接受候选。' : result.message);
          return;
        }
        const old=trialRecord.edits;
        const next=result.ok && !old.some(row=>sameTrialEdit(row,edit)) ? [...old,edit] : old;
        const stale = !result.ok && (result.localTrialVersionConflict || result.uncertain);
        saveRecord({...trialRecord,budget,edits:next,pending:Boolean(stale),pendingEdit:stale?edit:undefined});
      }
      if (!result.ok) {setMessage(result.message);return;}
      if (!result.skinId) throw new Error('缺少造型候选。');
      const next={request:{...scope,token:result.token},project:result.project,skinId:result.skinId,note:result.note,
        ...(edit.localTrialBatch ? {trialEdit:edit} : {})};
      setPlan(next);
      if (edit.localTrialBatch) {
        setEdits(edit.parts);setName(edit.skinName);setApplyTo(edit.applyTo??[]);
        setTrials(old=>[...old.filter(row=>row.plan.skinId!==next.skinId),{plan:next,edit}]);
      }
    } catch(error) {if(serial.current===n)setMessage(error instanceof Error?error.message:'改色预演失败。');}
    finally {if(serial.current===n)setBusy(false);}
  }
  function show(sample: typeof samples[number],candidate:boolean) {
    if (!current || !actions) return;
    try {
      const chosen=candidate?previewRecoloredSkin(current.project,sample.shotId,sample.layerId,sample.timeMs,sourceSkinId,current.skinId):project;
      if (!actions.preview(chosen,sample.shotId,'shot',{width:project.width,height:project.height,fit:'contain',startTimeMs:sample.timeMs,startPaused:true}))
        setMessage('请先关闭正在打开的预演。');
    } catch(error) {setMessage(error instanceof Error?error.message:'试装失败。');}
  }
  async function apply() {
    if (!current || !actions?.commitVisual || !actions.planVisual) return;
    const n=++serial.current;setBusy(true);
    try {
      if(current.trialEdit) {
        // The finite Main plan window may have evicted this exact candidate
        // since it was shown. Restore its settled token, never a new trial.
        const {project,projectRoot,baseRevision,openInstanceId}=current.request;
        const fresh=await actions.planVisual({project,projectRoot,baseRevision,openInstanceId,edit:current.trialEdit,
          localTrialContext:{recoverOnly:true,minimumConsumed:trialBudget?.consumed??0}});
        if(serial.current!==n || editorProjectStore.getSnapshot()!==snapshot || editorProjectStore.getProjectInstanceId()!==instance)return;
        if(!fresh.ok || fresh.token!==current.request.token || !fresh.localTrialBudget ||
          fresh.localTrialBudget.consumed < (trialBudget?.consumed??0)) {
          setPlan(undefined);
          setMessage(!fresh.ok ? fresh.message : '原候选或额度待核对，请重新恢复。');
          if(record && record!=='unavailable')saveRecord({...record,pending:true,pendingEdit:current.trialEdit});
          return;
        }
        if(record && record!=='unavailable')saveRecord({...record,budget:fresh.localTrialBudget});
      }
      const result=await actions.commitVisual(current.request);
      if(serial.current!==n)return;
      if(!result.ok){setMessage(result.message);return;}
      setPlan(undefined);setEdits([]);setApplyTo([]);setTrials([]);setMessage(applyTo.length ? '新造型已应用到选定实例，其他实例不变。' : '新造型已保存。需要使用时，请在指定新镜头中选择该皮肤；旧镜不变。');
    } catch(error) {if(serial.current===n)setMessage(error instanceof Error?error.message:'保存失败。');}
    finally{if(serial.current===n)setBusy(false);}
  }
  return <section aria-label="跨姿势服饰改色">
    <Button variant="secondary" disabled={disabled || busy} onClick={()=>{clearPlan();setOpen(!open);}}>服饰选区改色与试装</Button>
    {open && <>
      <p>仅修改框选内接近原色的像素，保留明暗、透明度及其他颜色；同色花纹或皮肤需排除在选区外或添加保护区。袖口补件须已有绑定的部件槽。</p>
      <label>部件<select value={partId} disabled={busy} onChange={event=>{clearPlan();setPartId(event.target.value);setRegion(undefined);setProtectedRegions([]);setProtecting(false);setReplacement('');}}>
        <option value="">选择服饰部件</option>{parts.map(row=><option key={row.part.partId} value={row.part.partId}>{row.part.displayName??row.asset.name}</option>)}
      </select></label>
      {selected && <>
        <AssetReferenceRegionPicker key={selected.asset.id+selected.asset.sha256} asset={selected.asset} projectRoot={snapshot.projectRoot} region={region} protectedRegions={protectedRegions}
          onPickRegion={value=>{if(!busy) {
            if(protecting) setProtectedRegions(old=>old.length<12?[...old,value]:old); else setRegion(value);
          }}} />
        <label><input type="checkbox" checked={protecting} disabled={busy}
          onChange={event=>setProtecting(event.target.checked)} />框选保护区（{protectedRegions.length}/12）</label>
        {!!protectedRegions.length && <Button variant="secondary" disabled={busy} onClick={()=>{setProtectedRegions([]);setProtecting(false);}}>清除保护区</Button>}
        <label>原色<input type="color" value={from} disabled={busy} onChange={event=>setFrom(event.target.value)} /></label>
        <label>目标配色参考<select value={referenceId} disabled={busy} onChange={event=>{setReferenceId(event.target.value);setReference(undefined);}}>
          <option value="">手动指定新色</option>{referenceAssets.map(row=><option key={row.id} value={row.id}>{row.name}</option>)}
        </select></label>
        {referenceAsset?.sha256 ? <>
          <AssetReferenceRegionPicker key={referenceAsset.id+referenceAsset.sha256} asset={referenceAsset} projectRoot={snapshot.projectRoot} pickedPixel={sampledReference}
            onPickPixel={point=>{if(!busy && referenceAsset.sha256)setReference({assetId:referenceAsset.id,sha256:referenceAsset.sha256,...point});}} />
          <p>{sampledReference?'已取色，生成候选查看效果。':'点击参考原图不透明、非纯黑纯白的色块。'}</p>
        </> : <label>新色<input type="color" value={to} disabled={busy} onChange={event=>setTo(event.target.value)} /></label>}
        <label>色相容差<input type="number" min={0} max={45} value={tolerance} disabled={busy} onChange={event=>setTolerance(event.target.valueAsNumber)} /></label>
        <Button disabled={busy || !region || Boolean(referenceId && !sampledReference) || !Number.isFinite(tolerance) || tolerance<0 || tolerance>45} onClick={()=>{
          if(!region)return;
          const toCrop=(value:ActionReferenceRegion)=>{
            const x=Math.floor(value.x*selected.asset.width),y=Math.floor(value.y*selected.asset.height);
            const right=Math.min(selected.asset.width,Math.ceil((value.x+value.width)*selected.asset.width));
            const bottom=Math.min(selected.asset.height,Math.ceil((value.y+value.height)*selected.asset.height));
            return {x,y,width:right-x,height:bottom-y};
          };
          updatePart({kind:'recolor',crop:toCrop(region),sourceColor:from,...(sampledReference ? {reference:sampledReference} : {targetColor:to}),
            ...(protectedRegions.length ? {protectedCrops:protectedRegions.map(toCrop)} : {}),tolerance});
        }}>加入选区改色</Button>
        <label>补件（同尺寸 PNG）<select value={replacement} disabled={busy} onChange={event=>setReplacement(event.target.value)}>
          <option value="">选择已有图片</option>{project.assets.filter(asset=>asset.kind==='image' && asset.mimeType==='image/png' && asset.sha256 &&
            asset.width===selected.asset.width && asset.height===selected.asset.height && asset.id!==selected.asset.id).map(asset=>
            <option key={asset.id} value={asset.id}>{asset.name}</option>)}</select></label>
        <Button disabled={busy || !replacement} onClick={()=>{const asset=project.assets.find(row=>row.id===replacement);
          if(asset?.sha256)updatePart({kind:'replace',assetId:asset.id,sha256:asset.sha256});}}>加入同槽补件</Button>
      </>}
      {edits.map(row=><div key={row.partId}>{parts.find(item=>item.part.partId===row.partId)?.part.displayName??row.partId} · {row.operation.kind==='recolor'?'改色':'补件'}
        <Button disabled={busy} variant="secondary" onClick={()=>{clearPlan();setEdits(old=>old.filter(item=>item.partId!==row.partId));}}>移除</Button></div>)}
      <label>新造型名称<input value={name} disabled={busy} onChange={event=>{clearPlan();setName(event.target.value);}} /></label>
      <details><summary>应用到同一演员的指定镜头图层（已选 {applyTo.length}）</summary>
        <p>同一镜头图层的剪辑出场共享此次换色。已定稿、含留存方案或有独立换肤事件的镜头图层仅可另存造型；不改默认皮肤。</p>
        {eligible.map(row=>{
          const checked=applyTo.some(item=>item.shotId===row.shot.id && item.layerId===row.layer.id);
          return <label key={`${row.shot.id}:${row.layer.id}`}><input type="checkbox" disabled={busy || (!checked && applyTo.length>=64)}
            checked={checked} onChange={event=>{
              const selected=event.target.checked;
              clearPlan();setApplyTo(old=>selected?[...old,{shotId:row.shot.id,layerId:row.layer.id}]:old.filter(item=>item.shotId!==row.shot.id || item.layerId!==row.layer.id));
            }} />{row.shot.name} · {row.layer.name}</label>;
        })}
      </details>
      {record==='unavailable' ? <p role="alert">本地试装组记录不可读，未开启新的额度。普通选区改色仍可使用。</p> : !savedBatch ?
        <Button variant="secondary" disabled={busy} onClick={()=>{try{saveRecord({batch:crypto.randomUUID(),budget:{limit:3,consumed:0,known:0},edits:[],pending:false});enterTrial();setTrials([]);}catch{setMessage('不能保存试装组，未启动试装。');}}}>开始本地三次试装</Button> : <>
        <p>本组本地同槽补件试装：{trialBudget ? `最近回执 ${trialBudget.consumed}/3 次，已结算 ${trialBudget.known} 次` : '当前额度待核对'}{record?.pending?'；上次请求结果待核对':''}。不调用外部生成；已计数的同一候选不会重复执行。</p>
        {!trialActive ? <Button variant="secondary" disabled={busy} onClick={enterTrial}>继续原本地试装组</Button> : <>
        <Button variant="secondary" disabled={busy} onClick={exitTrial}>退出本地试装（保留同组额度）</Button>
        <Button variant="secondary" disabled={busy} onClick={()=>{clearPlan();setEdits([]);setApplyTo([]);}}>清空本次选择（保留同组额度）</Button>
        <Button variant="secondary" disabled={busy} onClick={()=>{try{saveRecord({batch:crypto.randomUUID(),budget:{limit:3,consumed:0,known:0},edits:[],pending:false});clearPlan();setTrials([]);setEdits([]);setApplyTo([]);}catch{setMessage('不能保存新的试装组。');}}}>明确开始另一组本地三次试装</Button>
        {record?.pending && <Button variant="secondary" disabled={busy} onClick={()=>{try{saveRecord({...record,pending:false,pendingEdit:undefined});}catch{setMessage('试装组记录不可写。');}}}>暂不恢复上次请求（保留同组额度）</Button>}
        {record?.pendingEdit?.kind==='skin-recolor' && record.pendingEdit.localTrialBatch===batch && record.pendingEdit.shotId===shot.id && record.pendingEdit.layerId===layer.id && record.pendingEdit.sourceSkinId===sourceSkinId && <Button variant="secondary" disabled={busy} onClick={()=>{if(record.pendingEdit?.kind==='skin-recolor')void prepare(record.pendingEdit);}}>核对上次试装</Button>}
        {record?.edits.flatMap((saved,index)=>saved.kind==='skin-recolor' && saved.localTrialBatch===batch && saved.shotId===shot.id && saved.layerId===layer.id && saved.sourceSkinId===sourceSkinId &&
          !liveTrials.some(row=>sameTrialEdit(saved,row.edit)) ? [<Button key={index} variant="secondary" disabled={busy || record?.pending}
          onClick={()=>void prepare(saved)}>恢复候选：{saved.skinName}</Button>] : [])}
        {liveTrials.map(trial=><div key={trial.plan.skinId}>
          <Button variant="secondary" disabled={busy || record?.pending} onClick={()=>void prepare(trial.edit)}>查看候选：{trial.edit.skinName}</Button>
          {trial.edit.parts.map(row=><Button key={row.partId} variant="secondary" disabled={busy} onClick={()=>{clearPlan();setEdits(old=>[...old.filter(item=>item.partId!==row.partId),row]);}}>
            取用 {parts.find(item=>item.part.partId===row.partId)?.part.displayName??row.partId}（{project.assets.find(asset=>row.operation.kind==='replace' && asset.id===row.operation.assetId)?.name??row.partId}）
          </Button>)}
        </div>)}
        </>}
      </>}
      <Button disabled={disabled || busy || Boolean(batch && record && record!=='unavailable' && record.pending) || !name.trim() || !edits.length || Boolean(batch && edits.some(row=>row.operation.kind!=='replace'))} onClick={()=>void prepare()}>生成试装候选</Button>
      {current && <>
        <p>{current.note} 同镜局部手修优先，不覆盖单姿势例外。</p>
        {samples.map((sample,index)=><fieldset key={index}>
          <legend>{['站立','侧身','抬手'][index]}（选择实际镜头与时点）</legend>
          <select aria-label={`试装镜头 ${index+1}`} value={`${sample.shotId}:${sample.layerId}`} onChange={event=>{
            const target=targets.find(item=>`${item.shot.id}:${item.layer.id}`===event.target.value);
            if(target)setSamples(old=>old.map((row,i)=>i===index?{shotId:target.shot.id,layerId:target.layer.id,timeMs:0}:row));
          }}>{targets.map(item=><option key={`${item.shot.id}:${item.layer.id}`} value={`${item.shot.id}:${item.layer.id}`}>{item.shot.name} · {item.layer.name}</option>)}</select>
          <label>时点（ms）<input type="number" min={0} value={sample.timeMs} onChange={event=>{
            const value=event.target.valueAsNumber;if(Number.isFinite(value))setSamples(old=>old.map((row,i)=>i===index?{...row,timeMs:value}:row));
          }} /></label>
          <Button variant="secondary" disabled={busy} onClick={()=>show(sample,false)}>原造型</Button>
          <Button variant="secondary" disabled={busy} onClick={()=>show(sample,true)}>新造型</Button>
        </fieldset>)}
        <Button disabled={disabled || busy} onClick={()=>void apply()}>{applyTo.length?'保存并应用到所选实例':'保存新造型（不替换旧镜）'}</Button>
        <Button disabled={busy} variant="secondary" onClick={clearPlan}>取消候选</Button>
      </>}
    </>}
    {message && <p role="status">{message}</p>}
  </section>;
}
