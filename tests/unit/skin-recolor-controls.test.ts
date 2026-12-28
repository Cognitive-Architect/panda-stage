// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { buildBoneFixture } from '../helpers/boneTreeFixtures';
import { CharacterSkinRecolorControls } from '../../src/renderer/features/properties/CharacterSkinRecolorControls';
import { GenesisScriptContext, type GenesisScriptActions } from '../../src/renderer/features/shots/GenesisScriptContext';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { saveRecoloredSkin, skinRecolorParts } from '../../src/domain/services/CharacterSkinRecolorService';
import type { ImageAsset } from '../../src/domain';
import { GenesisVisualEditSchema } from '../../src/shared/genesis-visual-api';

vi.mock('../../src/renderer/features/assets/AssetVideoReference',()=>({
  AssetReferenceRegionPicker:({onPickRegion,onPickPixel}:{onPickRegion?(region:{x:number;y:number;width:number;height:number}):void;onPickPixel?(point:{x:number;y:number}):void})=>
    onPickPixel?createElement('button',{onClick:()=>onPickPixel({x:1,y:1})},'参考取色'):
      createElement('button',{onClick:()=>onPickRegion?.({x:0,y:0,width:.5,height:.5})},'框选'),
}));

it('uses the formal visual plan, three independent original/candidate clocks, and only confirms the saved-skin token',async()=>{
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
  const fixture=buildBoneFixture();
  const project={...fixture.project,assets:fixture.project.assets.map(row=>row.kind==='image'?{...row,sha256:'a'.repeat(64),mimeType:'image/png'}:row)};
  editorProjectStore.open('/fixture',project);
  const live=editorProjectStore.getSnapshot()!.project;
  const shot=live.shots.find(row=>row.id===fixture.shotId)!;
  const layer=shot.layers.find(row=>row.id===fixture.layerId)!;
  const selected=skinRecolorParts(live,shot.id,layer.id,null)[0]!;
  const token='6c300000-0000-4000-8000-000000000001';
  const image:ImageAsset={...selected.asset,id:'6c300000-0000-4000-8000-000000000002',sha256:'b'.repeat(64)};
  const planVisual=vi.fn<NonNullable<GenesisScriptActions['planVisual']>>(async request=>{
    if(request.edit.kind!=='skin-recolor')throw Error('wrong edit');
    const result=saveRecoloredSkin({...request.project,assets:[...request.project.assets,image]},request.edit,token,[image]);
    return {ok:true,token,skinId:token,shotId:shot.id,layerId:layer.id,project:result.project};
  });
  const commitVisual=vi.fn<NonNullable<GenesisScriptActions['commitVisual']>>(async()=>({ok:false,message:'fixture only'}));
  const preview=vi.fn<GenesisScriptActions['preview']>(()=>true);
  const actions:GenesisScriptActions={plan:vi.fn(),commit:vi.fn(),planVisual,commitVisual,preview};
  const host=document.createElement('div');document.body.append(host);const root=createRoot(host);
  const click=async(label:string)=>act(async()=>[...host.querySelectorAll('button')].find(row=>row.textContent===label)!.click());
  try{
    await act(async()=>root.render(createElement(GenesisScriptContext.Provider,{value:actions},
      createElement(CharacterSkinRecolorControls,{project:live,shot,layer,sourceSkinId:null,timeMs:0,disabled:false}))));
    await click('服饰选区改色与试装');
    await act(async()=>{const select=host.querySelector('select')!;select.value=selected.part.partId;select.dispatchEvent(new Event('change',{bubbles:true}));});
    await click('框选');await click('加入选区改色');
    await act(async()=>{const input=host.querySelector('input:not([type])')!;Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,'新造型');input.dispatchEvent(new Event('input',{bubbles:true}));});
    await click('生成试装候选');
    expect(GenesisVisualEditSchema.parse(planVisual.mock.calls[0]![0].edit)).toMatchObject({kind:'skin-recolor',skinName:'新造型',
      parts:[{sourceAssetId:selected.asset.id,sourceSha256:selected.asset.sha256,partId:selected.part.partId}]});
    expect(host.querySelectorAll('fieldset')).toHaveLength(3);
    for(const [index,field] of [...host.querySelectorAll('fieldset')].entries()){
      await act(async()=>{const input=field.querySelector('input')!;Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,String(index*200));input.dispatchEvent(new Event('input',{bubbles:true}));});
      await act(async()=>field.querySelectorAll('button')[0]!.click());
      await act(async()=>field.querySelectorAll('button')[1]!.click());
      expect(preview.mock.calls.at(-2)?.[0]).toBe(live);
      expect(preview.mock.calls.at(-1)?.[3]).toMatchObject({startTimeMs:index*200,startPaused:true});
    }
    expect(commitVisual).not.toHaveBeenCalled();
    await click('保存新造型（不替换旧镜）');
    expect(commitVisual.mock.calls[0]?.[0]).toMatchObject({token,project:live});
    expect(editorProjectStore.getSnapshot()!.project).toBe(live);
  }finally{await act(async()=>root.unmount());host.remove();editorProjectStore.clear();vi.unstubAllGlobals();}
});


it('passes the exact reference version, protected region and checked same-actor target through the formal preview before adoption',async()=>{
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
  const fixture=buildBoneFixture();
  const project={...fixture.project,assets:fixture.project.assets.map(row=>row.kind==='image'?{...row,sha256:'a'.repeat(64),mimeType:'image/png'}:row)};
  editorProjectStore.open('/fixture',project);
  const live=editorProjectStore.getSnapshot()!.project,shot=live.shots.find(row=>row.id===fixture.shotId)!;
  const layer=shot.layers.find(row=>row.id===fixture.layerId)!,selected=skinRecolorParts(live,shot.id,layer.id,null)[0]!;
  const token='6c300000-0000-4000-8000-000000000001';
  const image:ImageAsset={...selected.asset,id:'6c300000-0000-4000-8000-000000000002',sha256:'b'.repeat(64)};
  const planVisual=vi.fn<NonNullable<GenesisScriptActions['planVisual']>>(async request=>{
    const edit=GenesisVisualEditSchema.parse(request.edit);
    if(edit.kind!=='skin-recolor')throw Error('wrong edit');
    const result=saveRecoloredSkin({...request.project,assets:[...request.project.assets,image]},edit,token,[image]);
    return {ok:true,token,skinId:token,shotId:shot.id,layerId:layer.id,project:result.project};
  });
  const commitVisual=vi.fn<NonNullable<GenesisScriptActions['commitVisual']>>(async()=>({ok:false,message:'fixture'}));
  const actions:GenesisScriptActions={plan:vi.fn(),commit:vi.fn(),planVisual,commitVisual,preview:vi.fn(()=>true)};
  const host=document.createElement('div');document.body.append(host);const root=createRoot(host);
  const click=async(label:string)=>act(async()=>[...host.querySelectorAll('button')].find(row=>row.textContent===label)!.click());
  const choose=async(label:string,value:string)=>act(async()=>{const select=[...host.querySelectorAll('label')].find(row=>row.textContent?.startsWith(label))!.querySelector('select')!;select.value=value;select.dispatchEvent(new Event('change',{bubbles:true}));});
  try{
    await act(async()=>root.render(createElement(GenesisScriptContext.Provider,{value:actions},
      createElement(CharacterSkinRecolorControls,{project:live,shot,layer,sourceSkinId:null,timeMs:0,disabled:false}))));
    await click('服饰选区改色与试装');await choose('部件',selected.part.partId);await click('框选');
    await act(async()=>host.querySelector<HTMLInputElement>('input[type=checkbox]')!.click());await click('框选');
    await choose('目标配色参考',selected.asset.id);await click('参考取色');await click('加入选区改色');
    await act(async()=>{const input=host.querySelector('input:not([type])')!;Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,'参考造型');input.dispatchEvent(new Event('input',{bubbles:true}));});
    await act(async()=>host.querySelector<HTMLInputElement>('details input[type=checkbox]')!.click());
    await click('生成试装候选');
    expect(planVisual.mock.calls[0]![0].edit).toMatchObject({kind:'skin-recolor',applyTo:[{shotId:shot.id,layerId:layer.id}],parts:[{operation:{reference:{assetId:selected.asset.id,sha256:selected.asset.sha256,x:1,y:1},protectedCrops:[{x:0,y:0}]}}]});
    expect(commitVisual).not.toHaveBeenCalled();
    await click('保存并应用到所选实例');
    expect(commitVisual.mock.calls[0]![0]).toMatchObject({token,project:live});
    expect(editorProjectStore.getSnapshot()!.project).toBe(live);
  }finally{await act(async()=>root.unmount());host.remove();editorProjectStore.clear();vi.unstubAllGlobals();}
});

it.each([false,true])('B50 remount preserves the uncertain request and combines only restored choices (unrelated edit: %s)',async(changeProject)=>{
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
  const fixture=buildBoneFixture();
  const initial={...fixture.project,assets:fixture.project.assets.map(row=>row.kind==='image'?{...row,sha256:'a'.repeat(64),mimeType:'image/png'}:row)};
  const shot0=initial.shots.find(row=>row.id===fixture.shotId)!;
  const layer0=shot0.layers.find(row=>row.id===fixture.layerId)!;
  const slots=skinRecolorParts(initial,shot0.id,layer0.id,null).slice(0,2);
  expect(slots).toHaveLength(2);
  const donors=slots.map(({asset},index):ImageAsset=>({...asset,id:crypto.randomUUID(),name:'B50补件'+index,sha256:(index?'c':'b').repeat(64)}));
  const project={...initial,assets:[...initial.assets,...donors]};
  editorProjectStore.open('/fixture-b50',project);
  let live=editorProjectStore.getSnapshot()!.project;
  const shot=live.shots.find(row=>row.id===fixture.shotId)!,layer=shot.layers.find(row=>row.id===fixture.layerId)!;
  const ledger=new Map<string,string>();
  const versions=new Map<string,string>();
  let loseB=true;
  const planVisual=vi.fn<NonNullable<GenesisScriptActions['planVisual']>>(async request=>{
    const edit=GenesisVisualEditSchema.parse(request.edit);
    if(edit.kind!=='skin-recolor')throw Error('wrong edit');
    if (!edit.localTrialBatch) return {ok:false,message:'fixture ordinary preview receipt'};
    const key=JSON.stringify(edit);
    if(!ledger.has(key)){ledger.set(key,crypto.randomUUID());versions.set(key,request.project.name);}
    if(versions.get(key)!==request.project.name)return {ok:false,message:'工程版本已变化，未再次执行',localTrialVersionConflict:true,
      localTrialBudget:{limit:3,consumed:ledger.size,known:ledger.size}};
    const token=ledger.get(key)!;
    if(edit.skinName==='乙' && loseB){loseB=false;throw Error('fixture: lost B response after admission');}
    const images=edit.parts.map(row=>donors.find(asset=>row.operation.kind==='replace'&&asset.id===row.operation.assetId)!);
    const result=saveRecoloredSkin(request.project,edit,token,images);
    return {ok:true,token,skinId:token,shotId:shot.id,layerId:layer.id,project:result.project,localTrialBudget:{limit:3,consumed:ledger.size,known:ledger.size}};
  });
  const commitVisual=vi.fn<NonNullable<GenesisScriptActions['commitVisual']>>(async()=>({ok:false,message:'fixture'}));
  const preview=vi.fn<GenesisScriptActions['preview']>(()=>true);
  const actions:GenesisScriptActions={plan:vi.fn(),commit:vi.fn(),planVisual,commitVisual,preview};
  const host=document.createElement('div');document.body.append(host);let root=createRoot(host);
  const mount=async()=>act(async()=>root.render(createElement(GenesisScriptContext.Provider,{value:actions},
    createElement(CharacterSkinRecolorControls,{project:live,shot,layer,sourceSkinId:null,timeMs:0,disabled:false}))));
  const click=async(label:string)=>act(async()=>[...host.querySelectorAll('button')].find(row=>row.textContent===label)!.click());
  const choose=async(label:string,value:string)=>act(async()=>{const select=[...host.querySelectorAll('label')].find(row=>row.textContent?.startsWith(label))!.querySelector('select')!;select.value=value;select.dispatchEvent(new Event('change',{bubbles:true}));});
  const name=async(value:string)=>act(async()=>{const input=host.querySelector('input:not([type])')!;Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,value);input.dispatchEvent(new Event('input',{bubbles:true}));});
  const add=async(index:number)=>{await choose('部件',slots[index]!.part.partId);await choose('补件',donors[index]!.id);await click('加入同槽补件');};
  try{
    window.localStorage.clear();
    await mount();await click('服饰选区改色与试装');await click('开始本地三次试装');
    await add(0);await name('甲');await click('生成试装候选');
    await click('清空本次选择（保留同组额度）');await add(1);await name('乙');await click('生成试装候选');
    const batch=(planVisual.mock.calls[0]![0].edit as {localTrialBatch:string}).localTrialBatch;
    await act(async()=>root.unmount());root=createRoot(host);
    if(changeProject){
      editorProjectStore.editProject(old=>({...old,name:'无关工程名修改'}));
      live=editorProjectStore.getSnapshot()!.project;
    }
    await mount();await click('服饰选区改色与试装');
    expect(host.textContent).toContain('最近回执 1/3');
    expect(host.textContent).toContain('上次请求结果待核对');
    const recordKey=window.localStorage.key(0)!;
    const pendingBefore=window.localStorage.getItem(recordKey);
    await add(0);await name('普通预演');await click('生成试装候选');
    expect(planVisual.mock.calls.at(-1)![0].edit).not.toHaveProperty('localTrialBatch');
    expect(window.localStorage.getItem(recordKey)).toBe(pendingBefore);
    await click('继续原本地试装组');
    const prior=[...host.querySelectorAll('button')].find(row=>row.textContent==='恢复候选：甲')!;
    expect(prior.disabled).toBe(true);
    await click('恢复候选：甲');
    expect(planVisual).toHaveBeenCalledTimes(3);
    await click('核对上次试装');
    expect(planVisual.mock.calls.at(-1)![0].edit).toMatchObject({localTrialBatch:batch,skinName:'乙'});
    expect(host.textContent).toContain('最近回执 2/3');
    if(changeProject){
      expect(host.textContent).toContain('工程版本已变化，未再次执行');
      expect(host.textContent).toContain('上次请求结果待核对');
      expect([...host.querySelectorAll('button')].find(row=>row.textContent==='恢复候选：甲')?.disabled).toBe(true);
      expect(ledger.size).toBe(2);
      expect(commitVisual).not.toHaveBeenCalled();
      return;
    }
    await click('恢复候选：甲');
    expect(ledger.size).toBe(2);
    await click('清空本次选择（保留同组额度）');
    for(const donor of donors)await act(async()=>[...host.querySelectorAll('button')].find(row=>row.textContent?.startsWith('取用 ')&&row.textContent.includes(donor.name))!.click());
    await name('组合');await click('生成试装候选');
    expect(planVisual.mock.calls.at(-1)![0].edit).toMatchObject({localTrialBatch:batch,skinName:'组合',
      parts:slots.map((slot,index)=>({partId:slot.part.partId,operation:{kind:'replace',assetId:donors[index]!.id}}))});
    expect(ledger.size).toBe(3);
    await click('保存新造型（不替换旧镜）');
    expect(commitVisual).toHaveBeenCalledTimes(1);
    expect(editorProjectStore.getSnapshot()!.project).toBe(live);
  }finally{await act(async()=>root.unmount());host.remove();window.localStorage.clear();editorProjectStore.clear();vi.unstubAllGlobals();}
});

it('allows normal region recolor again after clearing a trial and reopening the controls', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
  const fixture=buildBoneFixture();
  const project={...fixture.project,assets:fixture.project.assets.map(row=>row.kind==='image'?{...row,sha256:'a'.repeat(64),mimeType:'image/png'}:row)};
  editorProjectStore.open('/fixture',project);
  const live=editorProjectStore.getSnapshot()!.project;
  const shot=live.shots.find(row=>row.id===fixture.shotId)!;
  const layer=shot.layers.find(row=>row.id===fixture.layerId)!;
  const selected=skinRecolorParts(live,shot.id,layer.id,null)[0]!;
  const planVisual = vi.fn<NonNullable<GenesisScriptActions['planVisual']>>(async () => ({ ok: false, message: 'fixture only' }));
  const commitVisual=vi.fn<NonNullable<GenesisScriptActions['commitVisual']>>(async()=>({ok:false,message:'fixture only'}));
  const preview=vi.fn<GenesisScriptActions['preview']>(()=>true);
  const actions:GenesisScriptActions={plan:vi.fn(),commit:vi.fn(),planVisual,commitVisual,preview};
  const host=document.createElement('div');document.body.append(host);const root=createRoot(host);
  const click=async(label:string)=>act(async()=>[...host.querySelectorAll('button')].find(row=>row.textContent===label)!.click());
  try{
    window.localStorage.clear();
    await act(async()=>root.render(createElement(GenesisScriptContext.Provider,{value:actions},
      createElement(CharacterSkinRecolorControls,{project:live,shot,layer,sourceSkinId:null,timeMs:0,disabled:false}))));
    await click('服饰选区改色与试装');
    await click('开始本地三次试装');
    await click('清空本次选择（保留同组额度）');
    await act(async () => root.render(null));
    await act(async()=>root.render(createElement(GenesisScriptContext.Provider,{value:actions},
      createElement(CharacterSkinRecolorControls,{project:live,shot,layer,sourceSkinId:null,timeMs:0,disabled:false}))));
    await click('服饰选区改色与试装');
    await act(async()=>{const select=host.querySelector('select')!;select.value=selected.part.partId;select.dispatchEvent(new Event('change',{bubbles:true}));});
    await click('框选');await click('加入选区改色');
    await act(async()=>{const input=host.querySelector('input:not([type])')!;Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,'新造型');input.dispatchEvent(new Event('input',{bubbles:true}));});
    const generate = [...host.querySelectorAll('button')].find(row => row.textContent === '生成试装候选')!;
    expect(generate.disabled).toBe(false);
    await click('生成试装候选');
    expect(planVisual).toHaveBeenCalledOnce();
    expect(planVisual.mock.calls[0]![0].edit).not.toHaveProperty('localTrialBatch');
    const before=window.localStorage.getItem(window.localStorage.key(0)!);
    await click('继续原本地试装组');
    expect(host.textContent).toContain('最近回执 0/3');
    await click('退出本地试装（保留同组额度）');
    expect(window.localStorage.getItem(window.localStorage.key(0)!)).toBe(before);
    expect(generate.disabled).toBe(false);
    await click('生成试装候选');
    expect(planVisual.mock.calls[1]![0].edit).toMatchObject({skinName:'新造型'});
    expect(planVisual.mock.calls[1]![0].edit).not.toHaveProperty('localTrialBatch');
    expect(window.localStorage.getItem(window.localStorage.key(0)!)).toBe(before);

  }finally{await act(async()=>root.unmount());host.remove();window.localStorage.clear();editorProjectStore.clear();vi.unstubAllGlobals();}
});

it('preserves three distinct counted local trial choices when reopening and previewing the last one again',async()=>{
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
  const fixture=buildBoneFixture();
  const initial={...fixture.project,assets:fixture.project.assets.map(row=>row.kind==='image'?{...row,sha256:'a'.repeat(64),mimeType:'image/png'}:row)};
  const shot0=initial.shots.find(row=>row.id===fixture.shotId)!;
  const layer0=shot0.layers.find(row=>row.id===fixture.layerId)!;
  const slots=skinRecolorParts(initial,shot0.id,layer0.id,null).slice(0,2);
  expect(slots).toHaveLength(2);
  const donors=slots.map(({asset},index):ImageAsset=>({...asset,id:crypto.randomUUID(),name:'B50补件'+index,sha256:(index?'c':'b').repeat(64)}));
  const project={...initial,assets:[...initial.assets,...donors]};
  editorProjectStore.open('/fixture-b50',project);
  const live=editorProjectStore.getSnapshot()!.project;
  const shot=live.shots.find(row=>row.id===fixture.shotId)!,layer=shot.layers.find(row=>row.id===fixture.layerId)!;
  const ledger=new Map<string,string>();
  const versions=new Map<string,string>();
  let liveToken: string | undefined;
  let loseReceipts=false;
  const planVisual=vi.fn<NonNullable<GenesisScriptActions['planVisual']>>(async request=>{
    const edit=GenesisVisualEditSchema.parse(request.edit);
    if(edit.kind!=='skin-recolor')throw Error('wrong edit');
    if (!edit.localTrialBatch) return {ok:false,message:'fixture ordinary preview receipt'};
    const key=JSON.stringify(edit);
    if (loseReceipts) return {ok:false,uncertain:true,message:'原试装组凭证待核对'};
    if (request.localTrialContext?.recoverOnly && !ledger.has(key)) throw Error('restoration attempted a new trial');
    if(!ledger.has(key)){ledger.set(key,crypto.randomUUID());versions.set(key,request.project.name);}
    if(versions.get(key)!==request.project.name)return {ok:false,message:'工程版本已变化，未再次执行',localTrialVersionConflict:true,
      localTrialBudget:{limit:3,consumed:ledger.size,known:ledger.size}};
    const token=ledger.get(key)!;
    liveToken=token;
    const images=edit.parts.map(row=>donors.find(asset=>row.operation.kind==='replace'&&asset.id===row.operation.assetId)!);
    const result=saveRecoloredSkin(request.project,edit,token,images);
    return {ok:true,token,skinId:token,shotId:shot.id,layerId:layer.id,project:result.project,localTrialBudget:{limit:3,consumed:ledger.size,known:ledger.size}};
  });
  const commitVisual=vi.fn<NonNullable<GenesisScriptActions['commitVisual']>>(async request=>{
    expect(request.token).toBe(liveToken);
    return {ok:false,message:'fixture'};
  });
  const preview=vi.fn<GenesisScriptActions['preview']>(()=>true);
  const actions:GenesisScriptActions={plan:vi.fn(),commit:vi.fn(),planVisual,commitVisual,preview};
  const host=document.createElement('div');document.body.append(host);let root=createRoot(host);
  const mount=async()=>act(async()=>root.render(createElement(GenesisScriptContext.Provider,{value:actions},
    createElement(CharacterSkinRecolorControls,{project:live,shot,layer,sourceSkinId:null,timeMs:0,disabled:false}))));
  const click=async(label:string)=>act(async()=>[...host.querySelectorAll('button')].find(row=>row.textContent===label)!.click());
  const choose=async(label:string,value:string)=>act(async()=>{const select=[...host.querySelectorAll('label')].find(row=>row.textContent?.startsWith(label))!.querySelector('select')!;select.value=value;select.dispatchEvent(new Event('change',{bubbles:true}));});
  const name=async(value:string)=>act(async()=>{const input=host.querySelector('input:not([type])')!;Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,value);input.dispatchEvent(new Event('input',{bubbles:true}));});
  const add=async(index:number)=>{await choose('部件',slots[index]!.part.partId);await choose('补件',donors[index]!.id);await click('加入同槽补件');};
  try{
    window.localStorage.clear();
    await mount();await click('服饰选区改色与试装');await click('开始本地三次试装');
    for (const [i,label] of ['甲','乙','丙'].entries()) {
      await click('清空本次选择（保留同组额度）');
      await add(i % 2); await name(label); await click('生成试装候选');
    }
    expect(ledger.size).toBe(3);
    const reopen=async()=>{
      await act(async()=>root.unmount());root=createRoot(host);
      await mount();await click('服饰选区改色与试装');await click('继续原本地试装组');
    };
    const choices=()=>[...host.querySelectorAll('button')].filter(row=>row.textContent?.startsWith('恢复候选：')).map(row=>row.textContent).sort();
    await reopen();
    const all=['恢复候选：甲','恢复候选：乙','恢复候选：丙'].sort();
    expect(choices()).toEqual(all);
    // Refuse the missing batch without accepting a zero/lower count;
    // ordinary editing remains available, and the restored batch stays intact.
    loseReceipts=true;
    await click('恢复候选：丙');
    expect(host.textContent).toContain('最近回执 3/3');
    expect(host.textContent).toContain('上次请求结果待核对');
    expect(host.textContent).toContain('原试装组凭证待核对');
    const saved=window.localStorage.getItem(window.localStorage.key(0)!);
    await click('退出本地试装（保留同组额度）');
    await click('继续原本地试装组');
    expect(window.localStorage.getItem(window.localStorage.key(0)!)).toBe(saved);
    loseReceipts=false;
    await click('核对上次试装');
    await click('生成试装候选');
    expect(ledger.size).toBe(3);
    await reopen();
    expect(choices()).toEqual(all);
    await click('恢复候选：甲');
    const tokenA=liveToken;
    await click('恢复候选：乙');
    // Re-select a previously visible candidate after Main evicted its token.
    liveToken=undefined;
    await click('查看候选：甲');
    expect(liveToken).toBe(tokenA);
    expect(planVisual.mock.calls.at(-1)?.[0].localTrialContext).toMatchObject({recoverOnly:true,minimumConsumed:3});
    liveToken=undefined;
    await click('保存新造型（不替换旧镜）');
    expect(liveToken).toBe(tokenA);
    expect(commitVisual).toHaveBeenCalledOnce();
    expect(ledger.size).toBe(3);
  }finally{await act(async()=>root.unmount());host.remove();window.localStorage.clear();editorProjectStore.clear();vi.unstubAllGlobals();}
});
