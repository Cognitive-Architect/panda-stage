// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { SupplementTrialControls } from '../../src/renderer/features/properties/SupplementTrialControls';
import { GenesisScriptContext, type GenesisScriptActions } from '../../src/renderer/features/shots/GenesisScriptContext';
import type { SupplementBrief, SupplementReview } from '../../src/shared/part-supplement-api';
import { buildProject, IDS } from './domain/testProject';

it('selects explicit project stock in the existing trial without an import or automatic adoption', async () => {
  const sha256='f'.repeat(64), reviewId='a'.repeat(64), assetId=IDS.assetChar2;
  const brief:SupplementBrief={shotId:IDS.shot,first:0,last:0,purpose:'pose',must:'手型',free:'',references:[],protect:[],
    target:{kind:'part',assetId:IDS.assetChar,sha256:'e'.repeat(64),layerId:IDS.layerChar,characterId:IDS.character,
      skinId:null,partId:crypto.randomUUID(),crop:{x:0,y:0,width:640,height:640}}};
  const review:SupplementReview={called:false,reviewId,prompt:'手型',images:[],additions:[],alternatives:[],
    stock:[{assetId,sha256,name:'已有手型',use:'allowed',adaptation:'allowed'},
      {assetId:IDS.assetBg,sha256,name:'不可用',use:'restricted',adaptation:'allowed'}]};
  const project=buildProject(), planVisual=vi.fn(async()=>({ok:false as const,message:'模拟试装取消'})), commitVisual=vi.fn();
  const actions={planVisual,commitVisual} as unknown as GenesisScriptActions;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
  const host=document.body.appendChild(document.createElement('div')), root=createRoot(host);
  try {
    await act(async()=>root.render(createElement(GenesisScriptContext.Provider,{value:actions},
      createElement(SupplementTrialControls,{scope:{project,projectRoot:'test',openInstanceId:1,baseRevision:0},
        active:()=>true,brief,review,queue:vi.fn(),replacing:false}))));
    const select=host.querySelector<HTMLSelectElement>('select[aria-label="工程库存补件"]')!;
    expect(select.options[2]!.disabled).toBe(true);
    await act(async()=>{select.value=assetId;select.dispatchEvent(new Event('change',{bubbles:true}));});
    const tryButton=()=>[...host.querySelectorAll('button')].find(node=>node.textContent==='装回原槽试演')!;
    expect(tryButton().disabled).toBe(true);
    const checks=host.querySelectorAll<HTMLInputElement>('input[type=checkbox]');
    await act(async()=>checks[0]!.click());
    await act(async()=>checks[1]!.click());
    await act(async()=>tryButton().click());
    expect(planVisual).toHaveBeenCalledWith(expect.objectContaining({edit:{kind:'supplement-try',shotId:IDS.shot,
      pieces:[expect.objectContaining({input:{kind:'stock',assetId,sha256},useConfirmed:true,includesProp:false})]}}));
    expect(commitVisual).not.toHaveBeenCalled();
  } finally {
    await act(async()=>root.unmount());host.remove();vi.unstubAllGlobals();
  }
});
