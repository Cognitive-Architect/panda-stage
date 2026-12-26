// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { EditorialOccurrenceSound } from '../../src/renderer/features/shots/EditorialOccurrenceSound';
import { EditorialCueRetimePanel } from '../../src/renderer/features/shots/EditorialCueRetimePanel';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject, IDS } from './domain/testProject';
import { ProjectSchema } from '../../src/domain/models/project';
import { bindEffectCue, setEffectMarker } from '../../src/domain/services/EffectCueService';
import { editorialClock } from '../../src/domain/selectors/editorialClock';
import { planOccurrenceSound, planEditorialCueRetime, withdrawEditorialCueRetime, type OccurrenceSoundAuditionPlan } from '../../src/domain/services/EditorialCueRetimeService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';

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

it('pins a second occurrence sound while preserving source and follows exact offset after a later cue move, then detaches', async () => {
  const base=buildProject(), sequenceId=crypto.randomUUID();
  const occurrences=[1,1].map(rate=>({id:crypto.randomUUID(),shotId:IDS.shot,sourceInMs:0,sourceOutMs:1000,rate}));
  const dialogueClipId=crypto.randomUUID(), eventId=crypto.randomUUID(), soundId=crypto.randomUUID(), clipId=crypto.randomUUID(), otherId=crypto.randomUUID(), sourceSha256='b'.repeat(64);
  const project=ProjectSchema.parse({...base,activeEditorialSequenceId:sequenceId,
    assets:[...base.assets,{id:soundId,name:'existing sound',kind:'audio',mimeType:'audio/wav',durationMs:1000,relativePath:'sound.wav',sha256:sourceSha256}],
    shots:base.shots.map(shot=>({...shot,dialogues:[
      {id:crypto.randomUUID(),speakerType:'narrator',text:'before',startMs:0,endMs:100,subtitleStyleId:IDS.subtitle,audioClipId:dialogueClipId},
      {id:crypto.randomUUID(),speakerType:'narrator',text:'after',startMs:800,endMs:900,subtitleStyleId:IDS.subtitle}],timelineEvents:[{id:eventId,type:'move',layerId:IDS.layerAsset,startMs:500,endMs:600,from:{x:500,y:600},to:{x:550,y:600},easing:'linear'}],audioClips:[
      {id:clipId,assetId:soundId,name:'hit',role:'sfx',startMs:450,endMs:600,volume:.8,offsetMs:25,syncPointSourceMs:75},
      {id:otherId,assetId:soundId,name:'other',role:'sfx',startMs:100,endMs:200,volume:.5,offsetMs:0},
      {id:dialogueClipId,assetId:soundId,name:'dialogue',role:'dialogue',startMs:0,endMs:100,volume:1,offsetMs:300}]})),
    editorialSequences:[{id:sequenceId,name:'two appearances',occurrences}]});
  const bound=bindEffectCue(project,IDS.shot,{name:'hit',driver:{kind:'event',id:eventId,edge:'start'},layerIds:[],eventIds:[],audioClipIds:[clipId]});
  const input={sequenceId,occurrenceId:occurrences[1]!.id,cueId:bound.cue.id,clipId,takeId:null,sourceSha256,mode:'early-three' as const};
  const adopted=planOccurrenceSound(bound.project,input);
  expect(adopted.project.shots).toEqual(bound.project.shots);
  expect(editorialClock(adopted.project).spans[0]!.shot).toEqual(bound.project.shots[0]);
  const second=editorialClock(adopted.project).spans[1]!.shot;
  expect(second.audioClips[0]).toMatchObject({startMs:325,endMs:475,offsetMs:25,syncPointSourceMs:75,volume:.8});
  expect(second.audioClips.slice(1)).toEqual(bound.project.shots[0]!.audioClips.slice(1));
  expect(second.dialogues).toEqual(bound.project.shots[0]!.dialogues);
  expect(second.effectCues?.[0]?.audioSyncOffsets).toEqual([{clipId,offsetMs:-125}]);
  expect(()=>planOccurrenceSound(adopted.project,input)).toThrow();
  expect(()=>planOccurrenceSound(bound.project,{...input,sourceSha256:'a'.repeat(64)})).toThrow();
  const coOwned=ProjectSchema.parse({...bound.project,shots:bound.project.shots.map(shot=>({...shot,
    effectCues:shot.effectCues?.map(cue=>({...cue,audioClipIds:[clipId,otherId]}))}))});
  expect(()=>planOccurrenceSound(coOwned,input)).toThrow(/其他随动/u);
  const trimmed=ProjectSchema.parse({...bound.project,editorialSequences:bound.project.editorialSequences!.map(sequence=>({...sequence,
    occurrences:sequence.occurrences.map(row=>row.id===input.occurrenceId?{...row,sourceInMs:400}:row)}))});
  expect(()=>planOccurrenceSound(trimmed,input)).toThrow(/范围|区间|对位/u);
  // The source clip is legal inside the crop; only the three-frame lead-in
  // crosses its left edge. Independent on-beat and mute remain valid.
  expect(planOccurrenceSound(trimmed,{...input,mode:'on-beat'}).clip).toMatchObject({startMs:450,endMs:600});
  expect(planOccurrenceSound(trimmed,{...input,mode:'mute'}).clip).toMatchObject({startMs:450,endMs:600,muted:true});
  editorProjectStore.open('/trimmed-episode-fixture',trimmed);
  try {
    const snapshot=editorProjectStore.getSnapshot()!, sessionId=crypto.randomUUID();
    const session={sessionId,projectId:trimmed.id,instanceId:editorProjectStore.getProjectInstanceId()!};
    const run=(action:Record<string,unknown>)=>executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      sessionId,requestId:crypto.randomUUID(),appVersion:'test',deadlineMs:Date.now()+5000,command:{name:'rehearsal',session,action}}),
      ()=>true,soundId);
    const result=run({kind:'occurrence-sound-start',expectedRevision:snapshot.revision,input:{
      sequenceId,occurrenceId:input.occurrenceId,cueId:input.cueId,clipId,takeId:null,sourceSha256,sourceAssetId:soundId}});
    expect(result).toMatchObject({ok:true,data:{status:'occurrence-sound-ready',
      choices:[{mode:'on-beat'},{mode:'mute'}],unavailable:[{mode:'early-three',reason:expect.any(String)}]}});
    if(!result.ok) throw Error(result.message);
    expect(run({kind:'occurrence-sound-find',sequenceId,occurrenceId:input.occurrenceId,expectedRevision:snapshot.revision}))
      .toMatchObject({ok:true,data:{unavailable:[{mode:'early-three',reason:expect.any(String)}]}});
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    expect(run({kind:'release',setId:result.data.setId})).toMatchObject({ok:true});
  } finally { editorProjectStore.clear(); }
  const reopened=ProjectSchema.parse(JSON.parse(JSON.stringify(adopted.project)));
  const moved=planEditorialCueRetime(reopened,{sequenceId,occurrenceId:input.occurrenceId,cueId:input.cueId,deltaFrames:2});
  const later=editorialClock(moved.project).spans[1]!.shot;
  expect(later.audioClips[0]!.startMs+50-later.effectCues![0]!.lastDriverMs).toBe(-125);
  expect(later.audioClips.slice(1)).toEqual(second.audioClips.slice(1));
  expect(later.dialogues).toEqual(second.dialogues);
  expect(later.timelineEvents[0]!.startMs).toBeGreaterThan(500);
  // Existing retime receipt still owns this pin. Another sound action cannot
  // silently erase its formal withdrawal history, even after reopening.
  const movedReopened=ProjectSchema.parse(JSON.parse(JSON.stringify(moved.project)));
  const priorSelection=movedReopened.editorialSequences![0]!.occurrences[1]!.cueRetimeSelection;
  expect(priorSelection).toMatchObject({takeId:moved.takeId,previousTakeId:adopted.takeId});
  for(const mode of ['early-three','on-beat','mute','detach'] as const)
    expect(()=>planOccurrenceSound(movedReopened,{...input,takeId:moved.takeId,mode})).toThrow(/改时/u);
  expect(movedReopened.editorialSequences![0]!.occurrences[1]!.cueRetimeSelection).toEqual(priorSelection);
  const withdrawn=withdrawEditorialCueRetime(movedReopened,sequenceId,input.occurrenceId,moved.takeId);
  expect(editorialClock(withdrawn).spans[1]!.shot).toEqual(second);
  expect(withdrawn.shotTakes).toEqual(movedReopened.shotTakes);
  const detached=planOccurrenceSound(withdrawn,{...input,takeId:adopted.takeId,mode:'detach'});
  const fixed=editorialClock(detached.project).spans[1]!.shot;
  expect(fixed.audioClips).toEqual(second.audioClips);
  expect(fixed.effectCues?.some(cue=>cue.audioClipIds.includes(clipId))).not.toBe(true);
  // Formal renderer dispatch uses the same planner and requires a fresh verified source.
  editorProjectStore.open('/sound-occurrence-fixture',bound.project);
  const snapshot=editorProjectStore.getSnapshot()!, sessionId=crypto.randomUUID();
  const session={sessionId,projectId:bound.project.id,instanceId:editorProjectStore.getProjectInstanceId()!};
  let generation: number | undefined, shown: typeof bound.project | undefined, audition: OccurrenceSoundAuditionPlan | undefined;
  const dispatch=(action: Record<string,unknown>, verified?: string)=>executeDesktopAutomation(
    DesktopAutomationRendererRequestSchema.parse({sessionId,requestId:crypto.randomUUID(),appVersion:'test',deadlineMs:Date.now()+5000,
      command:{name:'rehearsal',session,action}}), (candidate,_shot,_range,geometry)=>{shown=candidate;audition=geometry?.soundAudition;generation=1;return true;},verified,
      undefined,undefined,undefined,'static',()=>generation);
  try {
    const startAction={kind:'occurrence-sound-start',expectedRevision:snapshot.revision,input:{
      sequenceId,occurrenceId:input.occurrenceId,cueId:input.cueId,clipId,takeId:null,sourceSha256,sourceAssetId:soundId}};
    expect(dispatch(startAction).ok).toBe(false);
    const started=dispatch(startAction,soundId);
    if(!started.ok) throw Error(started.message);
    const rows=started.data.choices as Array<{takeId:string;mode:string}>;
    expect(rows.map(row=>row.mode)).toEqual(['early-three','on-beat','mute']);
    const candidateTakeId=rows[0]!.takeId,setId=started.data.setId;
    const target={setId,candidateTakeId,expectedRevision:snapshot.revision,sourceAssetId:soundId};
    const accept={kind:'occurrence-sound-accept',...target,confirm:true};
    expect(dispatch(accept,soundId).ok).toBe(false);
    expect(dispatch({kind:'occurrence-sound-preview',...target},soundId).ok).toBe(true);
    expect(editorialClock(shown!).spans[1]!.shot.audioClips[0]!.startMs).toBe(325);
    expect(audition).toMatchObject({initialTakeId:candidateTakeId,window:{startMs:1000,endMs:2000},
      variants:[{label:'提前三帧'},{label:'正拍'},{label:'指定音效静音'}]});
    expect(audition!.variants.map(row=>editorialClock(row.project).spans[1]!.shot.audioClips[0]!.startMs)).toEqual([325,450,450]);
    expect(audition!.variants.map(row=>editorialClock(row.project).spans[1]!.shot.layers)).toEqual([second.layers,second.layers,second.layers]);
    expect(dispatch(accept,soundId).ok).toBe(false);
    generation=undefined;
    expect(dispatch(accept).ok).toBe(false);
    expect(dispatch(accept,soundId).ok).toBe(true);
    expect(editorialClock(editorProjectStore.getSnapshot()!.project).spans[1]!.shot.audioClips[0]!.startMs).toBe(325);
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(snapshot.project.shots);
    expect(dispatch(accept,soundId).ok).toBe(false);
    const find=()=>dispatch({kind:'occurrence-sound-find',sequenceId,occurrenceId:input.occurrenceId,expectedRevision:editorProjectStore.getSnapshot()!.revision});
    const receipt=find();
    expect(receipt).toMatchObject({ok:true,data:{status:'occurrence-sound-found',accepted:{takeId:candidateTakeId},currentPinMatches:true,recoveryState:'accepted'}});
    expect(editorProjectStore.undo()).toBe(true);
    expect(find()).toMatchObject({ok:true,data:{currentPinMatches:false,recoveryState:'conflict'}});
    expect(dispatch({kind:'release',setId}).ok).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(snapshot.project.shots);
    expect(editorialClock(editorProjectStore.getSnapshot()!.project).spans[1]!.shot.audioClips[0]!.startMs).toBe(450);
    // The GUI issues the same native stage, preview and accept commands.
    const guiSnapshot=editorProjectStore.getSnapshot()!;
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
    let unknown: 'not-sent' | 'accepted' | undefined = 'not-sent';
    let acceptanceToken: string | undefined, acknowledgments = 0, settlementSetId: unknown;
    let waitForClose = false, acceptRequests = 0, failKnownLookup = false, failKnownAck = false;
    let finishPendingLookup: (() => void) | undefined;
    let delayCloseLookup = false, finishCloseLookup: (() => void) | undefined, previewRequests = 0;
    vi.stubGlobal('pandaStage',{desktopAutomation:{rehearsal: async (request: {name:string;action?:Record<string,unknown>}) => {
      if (request.name==='query') return {ok:true,data:{session}};
      if (request.action?.kind==='occurrence-sound-ack') {
        expect(request.action).toMatchObject({setId:settlementSetId,acceptanceReceipt:acceptanceToken});
        if (failKnownAck) {
          failKnownAck=false;
          return {ok:false,code:'UNAVAILABLE',message:'原采纳回执暂不能确认'};
        }
        acceptanceToken=undefined; acknowledgments++; return {ok:true,data:{status:'occurrence-sound-acknowledged'}};
      }
      if (request.action?.kind==='occurrence-sound-accept' && unknown) {
        acceptRequests++;
        acceptanceToken=crypto.randomUUID(); settlementSetId=request.action.setId;
        if (unknown==='accepted') expect(dispatch(request.action,soundId).ok).toBe(true);
        throw Error('transport disconnected');
      }
      if (request.action?.kind==='occurrence-sound-preview') previewRequests++;
      if (request.action?.kind==='occurrence-sound-find' && failKnownLookup) {
        failKnownLookup=false;
        return {ok:false,code:'UNAVAILABLE',outcomeUnknown:true,message:'原响点采纳仍在结算'};
      }
      if (request.action?.kind==='occurrence-sound-find' && delayCloseLookup)
        return new Promise(resolve => { finishCloseLookup = () => resolve(dispatch(request.action!,soundId)); });
      if (request.action?.kind==='occurrence-sound-find' && acceptanceToken && waitForClose)
        return new Promise(resolve => { finishPendingLookup = () => resolve({ok:false,code:'UNAVAILABLE',outcomeUnknown:true,message:'原响点采纳仍在结算'}); });
      const result=dispatch(request.action!,soundId);
      if (request.action?.kind==='occurrence-sound-accept' && !result.ok && !result.outcomeUnknown) {
        acceptRequests++;
        acceptanceToken=crypto.randomUUID(); settlementSetId=request.action.setId;
      }
      if (request.action?.kind==='occurrence-sound-find' && acceptanceToken && result.ok && result.data.setId===settlementSetId)
        return {ok:true,data:{...result.data,acceptanceReceipt:acceptanceToken}};
      return result;
    }}});
    const host=document.body.appendChild(document.createElement('div')),root=createRoot(host);
    const click=async(label:string)=>act(async()=>[...host.querySelectorAll('button')].find(button=>button.textContent===label)!.click());
    try {
      await act(async()=>root.render(createElement(EditorialOccurrenceSound,{snapshot:guiSnapshot,
        span:editorialClock(guiSnapshot.project).spans[1]!,sequenceId,disabled:false})));
      await act(async()=>{const select=host.querySelector('select')!;select.value=input.cueId+':'+clipId;
        select.dispatchEvent(new Event('change',{bubbles:true}));});
      await click('试听三个出场方案');
      expect(host.textContent).toContain('提前三帧');
      // Removing this panel does not release or lose its native proposal.
      await act(async()=>root.render(null));
      await act(async()=>root.render(createElement(EditorialOccurrenceSound,{snapshot:guiSnapshot,
        span:editorialClock(guiSnapshot.project).spans[1]!,sequenceId,disabled:false})));
      // The selected occurrence recovers its original proposal without a manual lookup.
      expect(host.textContent).toContain('提前三帧');
      const opener = [...host.querySelectorAll('button')].find(button=>button.textContent==='试听此出场')!;
      await click('试听此出场');
      await act(async()=>root.render(createElement(EditorialOccurrenceSound,{snapshot:guiSnapshot,
        span:editorialClock(guiSnapshot.project).spans[1]!,sequenceId,disabled:false,previewOpen:true})));
      generation=undefined; delayCloseLookup=true;
      await act(async()=>root.render(createElement(EditorialOccurrenceSound,{snapshot:guiSnapshot,
        span:editorialClock(guiSnapshot.project).spans[1]!,sequenceId,disabled:false,previewOpen:false})));
      // EditorShell restores the same opener on its next animation frame. A
      // slow read must not disable that element, or allow a new preview/write.
      expect(finishCloseLookup).toBeDefined();
      expect(opener.matches(':disabled')).toBe(false);
      expect(opener.getAttribute('aria-disabled')).toBe('true');
      opener.focus(); expect(document.activeElement).toBe(opener);
      await act(async()=>opener.click());
      expect(previewRequests).toBe(1);
      delayCloseLookup=false;
      await act(async()=>finishCloseLookup!());
      expect(document.activeElement).toBe(opener);
      expect(opener.getAttribute('aria-disabled')).toBeNull();
      // A distinct preview generation can already have reopened by the time
      // an acceptance arrives. The native command explicitly rejects it,
      // rather than creating a write with unknown outcome. Other already
      // reviewed choices must survive this rejection and the actual close.
      unknown=undefined;
      const previewButtons = () => [...host.querySelectorAll('button')].filter(button=>button.textContent==='试听此出场');
      const acceptButtons = () => [...host.querySelectorAll('button')].filter(button=>button.textContent==='仅采纳此响点');
      await act(async()=>previewButtons()[1]!.click());
      generation=undefined;
      expect(acceptButtons().slice(0,2).every(button=>!button.disabled)).toBe(true);
      generation=2;
      await act(async()=>acceptButtons()[1]!.click());
      expect(editorProjectStore.getSnapshot()).toBe(guiSnapshot);
      expect(host.textContent).toContain('请先关闭当前预览窗口');
      expect(acceptButtons().slice(0,2).every(button=>!button.disabled)).toBe(true);
      // Exact rejection remains authoritative even if the first recovery
      // lookup fails; manually finding the original receipt after close must
      // not erase the earlier independently reviewed alternative.
      generation=3; failKnownLookup=true;
      await act(async()=>acceptButtons()[0]!.click());
      expect(acceptButtons().every(button=>button.disabled)).toBe(true);
      expect(host.textContent).toContain('原响点采纳仍在结算');
      generation=undefined; failKnownAck=true;
      await click('找回本次试听／采纳结果');
      expect(host.textContent).toContain('原采纳回执暂不能确认');
      expect(acceptButtons().every(button=>button.disabled)).toBe(true);
      await click('找回本次试听／采纳结果');
      expect(host.textContent).toContain('请先关闭当前预览窗口');
      expect(acceptButtons().slice(0,2).every(button=>!button.disabled)).toBe(true);
      expect(editorProjectStore.getSnapshot()).toBe(guiSnapshot);
      unknown='not-sent';
      // Exercise a second close racing an unsettled accept.
      await click('试听此出场');
      await act(async()=>root.render(createElement(EditorialOccurrenceSound,{snapshot:guiSnapshot,
        span:editorialClock(guiSnapshot.project).spans[1]!,sequenceId,disabled:false,previewOpen:true})));
      generation=undefined; waitForClose=true;
      await click('仅采纳此响点');
      expect([...host.querySelectorAll('button')].find(button=>button.textContent==='保留原版／释放试听')!.disabled).toBe(true);
      expect([...host.querySelectorAll('button')].filter(button=>button.textContent==='仅采纳此响点').every(button=>button.disabled)).toBe(true);
      expect(editorProjectStore.getSnapshot()).toBe(guiSnapshot);
      waitForClose=false;
      await act(async()=>root.render(createElement(EditorialOccurrenceSound,{snapshot:guiSnapshot,
        span:editorialClock(guiSnapshot.project).spans[1]!,sequenceId,disabled:false,previewOpen:false})));
      // The close can precede the in-flight lookup reply. Retry only the read.
      expect(finishPendingLookup).toBeDefined();
      await act(async()=>finishPendingLookup!());
      // Unknown transport result is reconciled automatically; this first operation did not execute.
      expect([...host.querySelectorAll('button')].find(button=>button.textContent==='保留原版／释放试听')!.disabled).toBe(false);
      expect([...host.querySelectorAll('button')].filter(button=>button.textContent==='仅采纳此响点').every(button=>button.disabled)).toBe(true);
      await click('试听此出场');
      generation=undefined; unknown='accepted';
      await click('仅采纳此响点');
      await act(async()=>{const snapshot=editorProjectStore.getSnapshot()!;root.render(createElement(EditorialOccurrenceSound,{snapshot,
        span:editorialClock(snapshot.project).spans[1]!,sequenceId,disabled:false}));});
      // The committed operation also recovers automatically, at its new live revision.
      expect([...host.querySelectorAll('button')].find(button=>button.textContent==='释放已结算试听记录')!.disabled).toBe(false);
      expect(editorialClock(editorProjectStore.getSnapshot()!.project).spans[1]!.shot.audioClips[0]!.startMs).toBe(325);
      expect(host.textContent).toContain('当前出场仍引用该演法');
      expect(host.textContent).toContain('已采纳响点');
      expect(acknowledgments).toBe(4);
      expect(acceptRequests).toBe(4); // No write replay by automatic or manual recovery.
      expect(host.textContent).not.toContain(editorProjectStore.getSnapshot()!.project.editorialSequences![0]!.occurrences[1]!.takeId!);
    } finally { await act(async()=>root.unmount()); host.remove(); vi.unstubAllGlobals(); }
  } finally { editorProjectStore.clear(); }

});
