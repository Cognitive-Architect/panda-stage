// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { EditorialCueRetimePanel } from '../../src/renderer/features/shots/EditorialCueRetimePanel';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject, IDS } from './domain/testProject';
import { ProjectSchema } from '../../src/domain/models/project';
import { bindEffectCue, setEffectMarker } from '../../src/domain/services/EffectCueService';
import { editorialClock } from '../../src/domain/selectors/editorialClock';

it('chooses the exact third occurrence including the second replay, previews and withdraws only its native take', async()=>{
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
  const base=buildProject(), sequenceId=crypto.randomUUID();
  const occurrences=[1,.5,.5,.25].map(rate=>({id:crypto.randomUUID(),shotId:IDS.shot,sourceInMs:0,sourceOutMs:1000,rate}));
  const soundId=crypto.randomUUID(), clipId=crypto.randomUUID();
  const project=ProjectSchema.parse({...base, activeEditorialSequenceId:sequenceId,
    assets:[...base.assets,{id:soundId,name:'原声',kind:'audio',mimeType:'audio/wav',durationMs:1000,relativePath:'sound.wav'}],
    shots:base.shots.map(shot=>({...shot,audioClips:[{id:clipId,assetId:soundId,name:'接点声',role:'sfx',startMs:450,endMs:500,volume:1,offsetMs:0}]})),
    editorialSequences:[{id:sequenceId,name:'四次出镜',occurrences}]});
  const marked=setEffectMarker(project, IDS.shot,{name:'接点',timeMs:500});
  const bound=bindEffectCue(marked.project,IDS.shot,{name:'缩脖子',driver:{kind:'marker',id:marked.marker.id},layerIds:[],eventIds:[],audioClipIds:[clipId]});
  editorProjectStore.open('/fixture.pandastage',bound.project);
  const host=document.body.appendChild(document.createElement('div')), root=createRoot(host);
  const render=()=>act(async()=>{const snapshot=editorProjectStore.getSnapshot()!;root.render(createElement(EditorialCueRetimePanel,{
    snapshot,sequence:snapshot.project.editorialSequences![0]!,disabled:false }));});
  const select=async(index:number,value:string)=>act(async()=>{const node=host.querySelectorAll('select')[index]!;
    node.value=value;node.dispatchEvent(new Event('change',{bubbles:true}));});
  const click=(label:string)=>act(async()=>[...host.querySelectorAll('button')].find(button=>button.textContent===label)!.click());
  try {
    await render(); await select(0,occurrences[2]!.id); await select(1,bound.cue.id);
    const before=editorProjectStore.getSnapshot()!;
    await click('核对仅此出镜的改时');
    expect(host.textContent).toContain('成片 F96 → F98 · 源时间 500 → 542 ms');
    expect(editorProjectStore.getSnapshot()).toBe(before);
    await click('取消改时'); expect(editorProjectStore.getSnapshot()).toBe(before);
    await click('核对仅此出镜的改时'); await click('仅采纳此出镜');
    const adopted=editorProjectStore.getSnapshot()!.project;
    expect(editorialClock(adopted).spans.map(row=>row.shot.effectCues?.[0]?.lastDriverMs)).toEqual([500,500,542,500]);
    expect(adopted.shots).toEqual(before.project.shots);
    await render(); await click('仅撤回本次出镜改时');
    expect(editorialClock(editorProjectStore.getSnapshot()!.project).spans.map(row=>row.shot.effectCues?.[0]?.lastDriverMs)).toEqual([500,500,500,500]);
    expect(editorProjectStore.getSnapshot()!.project.shotTakes).toEqual(adopted.shotTakes);
  } finally { await act(async()=>root.unmount());host.remove();editorProjectStore.clear();vi.unstubAllGlobals(); }
});
