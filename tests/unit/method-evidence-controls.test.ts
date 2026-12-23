// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { MethodEvidenceControls } from '../../src/renderer/shell/MethodEvidenceControls';
import type { SeriesRetainedMethod } from '../../src/shared/desktop-automation-series-api';

it('requires a new comparison and explicit director confirmation without changing the retained prose', async () => {
  const scope={kind:'series' as const};
  const method:SeriesRetainedMethod={resourceRecordId:'old',sourceEpisodeId:'old-e',scope,text:'保留文字',sourceEvidence:'unavailable',methodRef:'a'.repeat(64)};
  const evidence=[{resourceRecordId:'positive',usage:'example',status:'verified',reason:'新例',conditions:'一般戏'},
    {resourceRecordId:'counter',usage:'counterexample',status:'verified',reason:'新反例',conditions:'赶工不适用'}];
  const run=vi.fn(async(command:Parameters<Parameters<typeof MethodEvidenceControls>[0]['run']>[0])=>{
    if(command.action==='inspect-method-evidence')return {status:'linked',evidence:[{resourceRecordId:'old-other',usage:'example',status:'withdrawn'}]};
    if(command.action==='preview-method-evidence')return {status:'review-ready',token:'b'.repeat(64),evidence};
    return {status:'linked',evidence};
  });
  const host=document.body.appendChild(document.createElement('div')), root=createRoot(host);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
  try{
    await act(()=>root.render(createElement(MethodEvidenceControls,{method,disabled:false,run,
      positives:[{resourceRecordId:'positive',episodeId:'new',approval:{scope,note:'新例'}},{resourceRecordId:'wrong',episodeId:'other',approval:{scope:{kind:'work',episodeId:'other'}}}],
      counters:[{resourceRecordId:'counter',episodeId:'counter-e',approval:{scope,note:'反例'}}]})));
    const btn=(label:string)=>[...host.querySelectorAll('button')].find(row=>row.textContent===label)!;
    const click=async(label:string)=>act(async()=>{expect(btn(label).disabled).toBe(false);btn(label).click();await Promise.resolve();});
    const choose=(label:string,value:string)=>act(()=>{const node=[...host.querySelectorAll('label')].find(row=>row.textContent?.startsWith(label))!.querySelector('select')!;
      node.value=value;node.dispatchEvent(new Event('change',{bubbles:true}));});
    await click('检查已关联例片');expect(host.textContent).toContain('已撤回认可');
    expect(btn('确认仅更新正反例关联')).toBeUndefined();expect(host.textContent).not.toContain('wrong');
    choose('新正例','positive');choose('新反例','counter');await click('比较新例片与适用条件');
    expect(run).toHaveBeenLastCalledWith({action:'preview-method-evidence',resourceRecordId:'old',methodRef:method.methodRef,positiveId:'positive',counterexampleId:'counter'});
    expect(host.textContent).toContain('赶工不适用');expect(btn('确认仅更新正反例关联').disabled).toBe(true);
    const director=host.querySelector('input')!;
    act(()=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(director,'导演');director.dispatchEvent(new Event('input',{bubbles:true}));});
    await click('确认仅更新正反例关联');
    expect(run).toHaveBeenLastCalledWith({action:'confirm-method-evidence',resourceRecordId:'old',methodRef:method.methodRef,positiveId:'positive',counterexampleId:'counter',director:'导演',expectedToken:'b'.repeat(64)});
    expect(host.textContent).toContain('原文字、原作和借用许可不变');
  }finally{act(()=>root.unmount());host.remove();vi.unstubAllGlobals();}
});
