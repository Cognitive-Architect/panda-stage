// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { ArsenalCard, FlaLibraryResult } from '../../src/shared/fla-library-api';
import type { Invoke } from '../../src/renderer/features/assets/FlaPictureGrid';
import { ArsenalShelf } from '../../src/renderer/features/assets/ArsenalShelf';

it('samples exact handoff frames on both source clocks, leaves unavailable samples blank and locates the true observed frame', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('IntersectionObserver', undefined);
  const batchId = crypto.randomUUID(), digest = ['a'.repeat(64), 'b'.repeat(64)];
  const cards: ArsenalCard[] = ['甲','乙'].map((libraryItemName,i) => ({
    id: crypto.randomUUID(), source:'agent', candidate:{ libraryItemName, relativePath:i ? 'b.fla' : 'a.fla', sourceVersion:'v' + i, code:'AAAA000' + i },
    frameIndex:0, frameCount:i ? 5 : 3, originalSize:{width:120,height:120},
    decision:'keep', approved:false, favorite:false, note:'', tags:[],
  }));
  let missing = false, transparent = false, hold = false;
  let finishSample: (() => void) | undefined;
  const opaque = new Uint8ClampedArray(4 * 4 * 4).fill(255), clear = new Uint8ClampedArray(4 * 4 * 4);
  let imageSource = '';
  const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    drawImage: (image: HTMLImageElement) => { imageSource = image.src; },
    getImageData: () => ({ data: imageSource.endsWith('AAAA') ? clear : opaque }),
  } as unknown as CanvasRenderingContext2D);
  const invoke = vi.fn<Invoke>(async op => {
    if (op.kind === 'inspection-handoff') return { kind:'inspection-handoff', batchId, ...(op.coverId && { cover:{cardId:op.coverId,pngBase64:'AQID'} }),
      rows:cards.map((card,i) => ({id:card.id,status:'retained',card,sourceDigest:digest[i]!})) };
    if (op.kind === 'motion-compare') {
      const frame = (index: number): Extract<FlaLibraryResult,{kind:'motion'}> => ({kind:'motion', frameIndex:op.candidates[index]!.frameIndex,
        frameCount:op.candidates[index]!.frameCount, fps:index ? 24 : 12, pngBase64:index ? (transparent ? 'AAAA' : 'BAUG') : 'AQID', originalSize:{width:120,height:120}});
      const response = {kind:'motion-compare' as const,samples:[missing ? null : frame(0),frame(1)] as
        [Extract<FlaLibraryResult,{kind:'motion'}> | null, Extract<FlaLibraryResult,{kind:'motion'}>]};
      if (hold) return new Promise(resolve => { finishSample = () => resolve(response); });
      return response;
    }
    if (op.kind === 'shelf' && op.action.type === 'list') return {kind:'shelf',items:cards,next:null};
    return null;
  });
  const onPick = vi.fn(), onGap = vi.fn();
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  const button = (text: string) => [...host.querySelectorAll<HTMLButtonElement>('button')].find(b=>b.textContent === text)!;
  const select = (label: string) => host.querySelector<HTMLSelectElement>('select[aria-label="' + label + '"]')!;
  async function field(label: string, value: string) {
    const input = host.querySelector<HTMLInputElement>('input[aria-label="' + label + '"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,value);
      input.dispatchEvent(new Event('input',{bubbles:true})); input.dispatchEvent(new Event('change',{bubbles:true}));
    });
  }
  const images = () => [...host.querySelectorAll<HTMLImageElement>('.arsenal-shelf-item img')];
  const grounds = () => [...host.querySelectorAll<HTMLElement>('.arsenal-shelf-ground-line')];
  const resets = () => [...host.querySelectorAll('button')].filter(button => button.textContent === '重置该卡地面');
  async function measure() {
    await act(async () => {
      for (const image of images()) {
        Object.defineProperties(image, { naturalWidth:{value:4,configurable:true}, naturalHeight:{value:4,configurable:true} });
        image.getBoundingClientRect = () => ({x:0,y:0,top:0,left:0,right:100,bottom:100,width:100,height:100,toJSON:() => ({})});
        image.dispatchEvent(new Event('load',{bubbles:true}));
      }
    });
  }
  try {
    await act(async()=>root.render(createElement(ArsenalShelf,{query:'',invoke,onPick,onGap,isSelected:()=>false,locked:false,revision:0})));
    const input = host.querySelector<HTMLInputElement>('input[aria-label="助手精查批次 ID"]')!;
    input.value=batchId;
    await act(async()=>input.form!.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})));
    await measure();
    await act(async()=>button('标记静帧地面').click());
    await act(async()=>{
      const items=host.querySelectorAll('.arsenal-shelf-item');
      items[0]!.dispatchEvent(new MouseEvent('click',{bubbles:true,clientX:50,clientY:60,detail:1}));
      items[1]!.dispatchEvent(new MouseEvent('click',{bubbles:true,clientX:50,clientY:80,detail:1}));
    });
    expect(resets()).toHaveLength(2);
    expect(grounds()).toHaveLength(2);
    await act(async()=>button('开始精确逐帧抽查').click());
    expect(grounds()).toHaveLength(0);
    expect(resets()).toHaveLength(2); // manual review did not erase the still markings
    await measure();
    expect(images().map(image=>image.style.position)).toEqual(['absolute','absolute']);
    expect(host.textContent).toContain('源帧率 12');
    expect(host.textContent).toContain('源帧率 24');
    expect(host.textContent).toContain('本次缩略 PNG 字节不同');
    hold = true;
    await act(async()=>button('下一同步帧').click());
    expect(images()).toHaveLength(0);
    expect(grounds()).toHaveLength(0);
    expect(host.textContent).toContain('暂不显示旧帧');
    hold = false;
    await act(async()=>finishSample!());
    // New frame IDs haven't loaded: any earlier peer dimensions are invalid.
    expect(images().map(image=>image.style.position)).toEqual(['','']);
    await measure();
    expect(images().map(image=>image.style.position)).toEqual(['absolute','absolute']);
    expect(invoke).toHaveBeenLastCalledWith({kind:'motion-compare',candidates:[
      {relativePath:'a.fla',sourceVersion:'v0',libraryItemName:'甲',expectedDigest:digest[0],frameIndex:1,frameCount:3},
      {relativePath:'b.fla',sourceVersion:'v1',libraryItemName:'乙',expectedDigest:digest[1],frameIndex:1,frameCount:5},
    ]});
    await act(async()=>{select('逐帧对照方式').value='time';select('逐帧对照方式').dispatchEvent(new Event('change',{bubbles:true}));});
    await field('共同有效时点','125');
    transparent = true;
    await act(async()=>button('核对同一时点').click());
    await measure();
    expect(images()).toHaveLength(2);
    expect(images().map(image=>image.style.position)).toEqual(['','']); // transparent peer has no valid bounds
    expect(grounds()).toHaveLength(0);
    expect(invoke).toHaveBeenLastCalledWith({kind:'motion-compare',candidates:[
      expect.objectContaining({ frameIndex:1, expectedDigest:digest[0] }),
      expect.objectContaining({ frameIndex:3, expectedDigest:digest[1] }),
    ]});
    missing=true; transparent=false;
    await act(async()=>{select('逐帧对照方式').value='individual';select('逐帧对照方式').dispatchEvent(new Event('change',{bubbles:true}));});
    await field('候选2帧号','5');
    await act(async()=>button('核对指定帧').click());
    const rendered=host.querySelectorAll('.arsenal-shelf-item');
    expect(rendered[0]!.textContent).toContain('抽查帧未显示');
    expect(rendered[0]!.querySelector('img')).toBeNull();
    expect(rendered[1]!.textContent).toContain('抽查 · 第 5 帧');
    await measure();
    expect(images()).toHaveLength(1);
    expect(images()[0]!.style.position).toBe(''); // missing peer does not reuse its previous measurement
    expect(host.textContent).toContain('没有用封面冒充');
    await act(async()=>button('精查候选2此帧').click());
    expect(onGap).toHaveBeenCalledWith(cards[1]!.candidate,4,digest[1]);
    await measure();
    expect(resets()).toHaveLength(2);
    expect(grounds()).toHaveLength(2);
    expect(onPick).not.toHaveBeenCalled();
    expect(invoke.mock.calls.some(([op])=>op.kind==='shelf' && ['reconnect','keep','edit','batch'].includes(op.action.type))).toBe(false);
  } finally { await act(async()=>root.unmount()); host.remove(); context.mockRestore(); vi.unstubAllGlobals(); }
});

it('only samples visible paged handoff pairs and stops the old pair when exchanging pages', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
  vi.stubGlobal('IntersectionObserver',undefined);
  const batchId=crypto.randomUUID();
  const cards:ArsenalCard[]=Array.from({length:4},(_,i)=>({id:crypto.randomUUID(),source:'agent',
    candidate:{libraryItemName:'Actor '+i,relativePath:i+'.fla',sourceVersion:'v'+i,code:'AAAA000'+i},
    frameIndex:0,frameCount:3,originalSize:{width:120,height:120},decision:'keep',approved:false,favorite:false,note:'',tags:[]}));
  const invoke=vi.fn<Invoke>(async op=>{
    if(op.kind==='inspection-handoff') return {kind:'inspection-handoff',batchId,
      ...(op.presentationPins && {presentationBasis:'retained-receipt-metadata-only' as const}),
      ...(op.coverId && {cover:{cardId:op.coverId,pngBase64:'AQID'}}),
      rows:cards.map((card,i)=>({id:card.id,status:'retained',card,sourceDigest:String(i+1).repeat(64)}))};
    if(op.kind==='motion-compare') return {kind:'motion-compare',samples:op.candidates.map(c=>({kind:'motion',frameIndex:c.frameIndex,
      frameCount:c.frameCount,fps:24,pngBase64:'AQID',originalSize:{width:120,height:120}})) as
      [Extract<FlaLibraryResult,{kind:'motion'}>,Extract<FlaLibraryResult,{kind:'motion'}>]};
    if(op.kind==='shelf' && op.action.type==='list') return {kind:'shelf',items:cards,next:null};
    return null;
  });
  const host=document.body.appendChild(document.createElement('div')),root=createRoot(host);
  const button=(label:string)=>[...host.querySelectorAll('button')].find(row=>row.textContent===label)!;
  const paths=()=>invoke.mock.calls.filter(([op])=>op.kind==='motion-compare').map(([op])=>op.kind==='motion-compare' && op.candidates.map(c=>c.relativePath));
  try {
    await act(async()=>root.render(createElement(ArsenalShelf,{query:'',invoke,onPick:vi.fn(),onGap:vi.fn(),isSelected:()=>false,locked:false,revision:0})));
    const entry=host.querySelector<HTMLInputElement>('input[aria-label="助手精查批次 ID"]')!;entry.value=batchId;
    await act(async()=>entry.form!.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})));
    const count=host.querySelector<HTMLSelectElement>('select[aria-label="每组候选数量"]')!;
    await act(async()=>{count.value='2';count.dispatchEvent(new Event('change',{bubbles:true}));});
    expect(host.querySelector<HTMLSelectElement>('select[aria-label="逐帧抽查候选对"]')!.options).toHaveLength(1);
    await act(async()=>button('开始精确逐帧抽查').click());
    expect(paths()).toEqual([['0.fla','1.fla']]);
    await act(async()=>button('下一组').click());
    expect(button('结束逐帧抽查')).toBeUndefined();
    expect(button('开始精确逐帧抽查')).toBeTruthy();
    expect(host.querySelector<HTMLSelectElement>('select[aria-label="逐帧抽查候选对"]')!.options).toHaveLength(1);
    await act(async()=>button('开始精确逐帧抽查').click());
    expect(paths()).toEqual([['0.fla','1.fla'],['2.fla','3.fla']]);
  }finally{await act(async()=>root.unmount());host.remove();vi.unstubAllGlobals();}
});
