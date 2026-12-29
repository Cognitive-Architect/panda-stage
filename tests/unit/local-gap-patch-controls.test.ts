// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { LocalGapPatchControls } from '../../src/renderer/features/properties/LocalGapPatchControls';
import { LayerService } from '../../src/domain';
import { GenesisVisualEditSchema } from '../../src/shared/genesis-visual-api';
import { buildProject, IDS } from './domain/testProject';

it('lists only the registered hidden PNG and requires explicit inferred provenance after the source check', async () => {
  const base = buildProject();
  const original = base.assets.find(row => row.id === IDS.assetBg);
  if (original?.kind !== 'image') throw Error('fixture');
  const a = { ...original, sha256: 'a'.repeat(64), mimeType: 'image/png' };
  const donor = { ...a, id: crypto.randomUUID(), name: '隐藏原件', sha256: 'b'.repeat(64) };
  const other = {...a,id:crypto.randomUUID(),name:'源画格二',sha256:'c'.repeat(64)};
  const animationId=crypto.randomUUID(),animationSha256='d'.repeat(64),width=a.width,height=a.height;
  const head = { ...base, assets: [...base.assets.filter(row => row.id !== a.id), a, donor, other],
    animations:[...base.animations,{id:animationId,name:'序列原画',source:{frameNames:['a.png','b.png'],basename:'frames',sha256:animationSha256,
      renderTargetId:'frames',targetKind:'image-sequence' as const,targetName:'frames',startFrameIndex:0,endFrameIndex:1,
      sourceFps:10,canvas:{width,height},anchor:{x:0,y:0},documentCanvas:{width,height}},durationMs:200,
      frames:[donor,other].map((asset,i)=>({ordinal:i,sourceFrameIndex:i,assetId:asset.id,sha256:asset.sha256,
        sourceViewport:{x:0,y:0,width,height},offset:{x:0,y:0},startMs:i*100,durationMs:100,createdBySequenceImport:true}))}] };
  const service = new LayerService();
  const placed = service.createFromAsset(head, IDS.shot, { type: 'asset-image', version: 2, assetId: a.id, position: { x: 500, y: 400 } });
  const hidden = service.createFromAsset(placed.project, IDS.shot, { type: 'asset-image', version: 2, assetId: donor.id, position: { x: 500, y: 400 } });
  const hiddenProject = service.updateLayerAppearance(hidden.project, IDS.shot, hidden.layer.id, { visible: false });
  const sequence=service.createFromAnimation(hiddenProject,IDS.shot,{animationId,position:{x:500,y:400},startTimeMs:0});
  const project=service.updateLayerAppearance(sequence.project,IDS.shot,sequence.layer.id,{visible:false});
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const preview = vi.fn();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const button = (label: string) => [...container.querySelectorAll('button')].find(row => row.textContent === label)!;
  const select = (label: string) => container.querySelector<HTMLSelectElement>(`[aria-label="${label}"]`)!;
  try {
    await act(async () => root.render(createElement(LocalGapPatchControls, { project,
      shotId: IDS.shot, layer: placed.layer, busy: false, preview, invalidate() {} })));
    await act(async () => { const details = container.querySelector('details')!; details.open = true; details.dispatchEvent(new Event('toggle')); });
    expect(select('隐藏原画来源').options.length).toBe(2);
    await act(async () => {
      for (const [label, value] of [['左', '1'], ['上', '2'], ['宽', '3'], ['高', '4']]) {
        const field = container.querySelector<HTMLInputElement>(`[aria-label="缺口${label}"]`)!;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
        field.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });
    await act(async () => { select('隐藏原画来源').value = hidden.layer.id; select('隐藏原画来源').dispatchEvent(new Event('change', { bubbles: true })); });
    await act(async () => button('预演独立缺口补片').click());
    expect(GenesisVisualEditSchema.parse(preview.mock.calls.at(-1)?.[0])).toMatchObject({ kind: 'gap-patch',
      fill: { kind: 'registered-hidden', layerId: hidden.layer.id, sourceSha256: donor.sha256 } });
    await act(async()=>{select('登记序列源画格').value=select('登记序列源画格').options[2]!.value;select('登记序列源画格').dispatchEvent(new Event('change',{bubbles:true}));});
    await act(async()=>{select('补片依据').value='registered-frame';select('补片依据').dispatchEvent(new Event('change',{bubbles:true}));});
    await act(async()=>button('预演独立缺口补片').click());
    expect(GenesisVisualEditSchema.parse(preview.mock.calls.at(-1)?.[0])).toMatchObject({kind:'gap-patch',
      fill:{kind:'registered-frame',layerId:sequence.layer.id,animationId,animationSha256,sourceFrameIndex:1,sourceSha256:other.sha256}});
    await act(async () => { select('补片依据').value = 'inferred-color'; select('补片依据').dispatchEvent(new Event('change', { bubbles: true })); });
    expect(button('预演独立缺口补片').disabled).toBe(true);
    await act(async () => container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    await act(async () => {
      const input = container.querySelector<HTMLInputElement>('[aria-label="推测理由"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '没有适用的原画，先临时补色');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => button('预演独立缺口补片').click());
    expect(GenesisVisualEditSchema.parse(preview.mock.calls.at(-1)?.[0])).toMatchObject({ kind: 'gap-patch',
      fill: { kind: 'inferred-color', confirmedNoSuitableOriginal: true, note: '没有适用的原画，先临时补色' } });
    await act(async () => { select('补片依据').value = 'nearby'; select('补片依据').dispatchEvent(new Event('change', { bubbles: true })); });
    await act(async () => button('借右侧').click());
    await act(async () => { select('纹理方向').value = 'mirror-x'; select('纹理方向').dispatchEvent(new Event('change', { bubbles: true })); });
    await act(async () => button('预演独立缺口补片').click());
    expect(GenesisVisualEditSchema.parse(preview.mock.calls.at(-1)?.[0])).toMatchObject({ kind: 'gap-patch',
      fill: { kind: 'nearby', sourceX: 4, sourceY: 2 }, finish: { direction: 'mirror-x' } });
    await act(async () => { select('重看方案').value = '0'; select('重看方案').dispatchEvent(new Event('change', { bubbles: true })); });
    expect(preview.mock.calls.at(-1)?.[0]).toEqual(preview.mock.calls[0]![0]);
  } finally { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); }
});
