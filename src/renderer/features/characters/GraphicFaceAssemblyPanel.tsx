import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { composeGraphicFaceExpression, graphicFaceAssemblyChoices, type GraphicFaceAssemblyEdit } from '../../../domain/services/GraphicFaceAssemblyService';
import { resolveCharacterFaceSource } from '../../../domain/selectors/characterFaceSource';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { GraphicFacePreview } from './GraphicFacePicker';
import { Button } from '../../ui';

type Candidate = ReturnType<typeof composeGraphicFaceExpression>;
export function GraphicFaceAssemblyPanel({ characterId, disabled }: { characterId: string; disabled?: boolean }) {
  const snapshot = useSyncExternalStore(editorProjectStore.subscribe, editorProjectStore.getSnapshot, editorProjectStore.getSnapshot);
  const [open,setOpen]=useState(false);
  const [baseId,setBaseId]=useState('');
  const [targetId,setTargetId]=useState('');
  const [donorId,setDonorId]=useState('');
  const [donorNodeId,setDonorNodeId]=useState('');
  const [strength,setStrength]=useState(1);
  const [name,setName]=useState('');
  const [edits,setEdits]=useState<GraphicFaceAssemblyEdit[]>([]);
  const [notice,setNotice]=useState('');
  const [candidate,setCandidate]=useState<{snapshot:EditorProjectSnapshot;instance:number;result:Candidate}>();
  const [ready,setReady]=useState('');
  const instance=editorProjectStore.getProjectInstanceId();
  useEffect(()=>{
    setCandidate(undefined);setReady('');setEdits([]);setBaseId('');setTargetId('');setDonorId('');setDonorNodeId('');setStrength(1);
  },[snapshot,instance,characterId]);
  const choices=useMemo(()=>{
    if(!open || !snapshot)return [];
    const actor=snapshot.project.characters.find(row=>row.id===characterId);
    return (actor?.expressions??[]).flatMap(row=>{
      const choice=graphicFaceAssemblyChoices(snapshot.project,characterId,row.id);
      return choice?[choice]:[];
    });
  },[open,snapshot,characterId]);
  const base=choices.find(row=>row.expression.id===baseId);
  const donors=base?choices.filter(row=>row.width===base.width && row.height===base.height && Boolean(row.expression.flipX)===Boolean(base.expression.flipX)):[];
  const donor=donors.find(row=>row.expression.id===donorId);
  const live=candidate?.snapshot===snapshot && candidate?.instance===instance ? candidate : undefined;
  const preview=useMemo(()=>live?resolveCharacterFaceSource(live.result.project,live.result.source).flaGraphic:undefined,[live]);
  const clearCandidate=()=>{setCandidate(undefined);setReady('');setNotice('');};
  function cancel(){clearCandidate();setEdits([]);setBaseId('');setTargetId('');setDonorId('');setDonorNodeId('');setName('');setStrength(1);setOpen(false);}
  const queueEdit=()=>{
    if(!base?.leaves.some(row=>row.nodeId===targetId) || (donorId && !donor?.leaves.some(row=>row.nodeId===donorNodeId)))return;
    clearCandidate();setEdits(old=>[...old.filter(row=>row.targetNodeId!==targetId),{targetNodeId:targetId,strength,...(donorId?{choice:{expressionId:donorId,nodeId:donorNodeId}}:{})}]);
  };
  function prepare(){
    if(!snapshot || instance===null || !base || disabled)return;
    clearCandidate();
    try {setCandidate({snapshot,instance,result:composeGraphicFaceExpression(snapshot.project,{characterId,baseExpressionId:baseId,name,edits})});}
    catch(error){setNotice(error instanceof Error?error.message:'无法试选表情。');}
  }
  function save(){
    if(!live || ready!==live.result.expressionId || disabled)return;
    try{
      editorProjectStore.editProject(()=>live.result.project,{label:'保存拼合表情',guard:{snapshot:live.snapshot,projectInstanceId:live.instance,onStale:()=>Error('工程已变化，请重新试选。')}});
      cancel();
    }catch(error){setNotice(error instanceof Error?error.message:'无法保存表情。');}
  }
  if(!snapshot || !snapshot.project.characters.some(row=>row.id===characterId && row.expressions?.some(item=>item.visualSource)))return null;
  return <section aria-label="拼合表情">
    <Button variant="secondary" disabled={disabled} onClick={()=>open?cancel():setOpen(true)}>拼合左右表情</Button>
    {open&&<>
      <label>原表情<select disabled={disabled} value={baseId} onChange={event=>{
        clearCandidate();setBaseId(event.target.value);setTargetId('');setDonorId('');setDonorNodeId('');setEdits([]);setStrength(1);
      }}><option value="">选择完整静态分件表情</option>{choices.map(row=><option key={row.expression.id} value={row.expression.id}>{row.expression.name}</option>)}</select></label>
      {!choices.length&&<p role="status">没有可按部件安全拼合的静态 Graphic；复杂遮罩和补间仍用原有编辑工具。</p>}
      {base&&<>
        <GraphicFacePreview source={base.source} flipX={base.expression.flipX} label="原表情" />
        <label>调整部件<select value={targetId} disabled={disabled} onChange={event=>{setTargetId(event.target.value);setDonorId('');setDonorNodeId('');setStrength(1);}}>
          <option value="">选择眼、眉、嘴或饰品</option>{base.leaves.map((row,index)=><option key={row.nodeId} value={row.nodeId}>{index+1}. {row.label}</option>)}
        </select></label>
        {targetId&&<>
          <label>部件取自<select value={donorId} disabled={disabled} onChange={event=>{setDonorId(event.target.value);setDonorNodeId('');}}><option value="">保留原部件</option>
            {donors.map(row=><option key={row.expression.id} value={row.expression.id}>{row.expression.name}</option>)}
          </select></label>
          {donor&&<><GraphicFacePreview source={donor.source} flipX={donor.expression.flipX} label="参考表情" />
            <label>参考部件<select value={donorNodeId} disabled={disabled} onChange={event=>setDonorNodeId(event.target.value)}><option value="">选择部件</option>
              {donor.leaves.map((row,index)=><option key={row.nodeId} value={row.nodeId}>{index+1}. {row.label}</option>)}
            </select></label></>}
          <label>纵向幅度 <input type="range" min={.1} max={2} step={.05} value={strength} disabled={disabled} onChange={event=>setStrength(event.target.valueAsNumber)} /> {Math.round(strength*100)}%</label>
          <Button disabled={disabled || (!donorId&&strength===1) || Boolean(donorId&&!donorNodeId)} onClick={queueEdit}>加入部件调整</Button>
        </>}
        {edits.map(row=><div key={row.targetNodeId}>{base.leaves.find(item=>item.nodeId===row.targetNodeId)?.label} · {Math.round(row.strength*100)}%
          <Button variant="secondary" disabled={disabled} onClick={()=>{clearCandidate();setEdits(old=>old.filter(item=>item.targetNodeId!==row.targetNodeId));}}>移除</Button></div>)}
        <label>新表情名<input maxLength={200} value={name} disabled={disabled} onChange={event=>{clearCandidate();setName(event.target.value);}} /></label>
        <Button disabled={disabled || !edits.length || !name.trim()} onClick={prepare}>试选拼合表情</Button>
        {live&&preview&&<>
          <GraphicFacePreview source={base.source} evaluatedGraphic={preview} flipX={base.expression.flipX} label="拼合候选"
            onResult={(current,result)=>setReady(result==='ready' && current===live.snapshot?live.result.expressionId:'')} />
          <Button disabled={disabled || ready!==live.result.expressionId} onClick={save}>保存为新表情</Button>
        </>}
      </>}
      <Button variant="secondary" onClick={cancel}>取消试选</Button>
      {notice&&<p role="status">{notice}</p>}
    </>}
  </section>;
}
