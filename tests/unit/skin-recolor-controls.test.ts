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
  AssetReferenceRegionPicker:({onPickRegion}:{onPickRegion(region:{x:number;y:number;width:number;height:number}):void})=>
    createElement('button',{onClick:()=>onPickRegion({x:0,y:0,width:.5,height:.5})},'框选'),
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
