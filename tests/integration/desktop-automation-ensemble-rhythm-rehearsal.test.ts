// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { Project } from '../../src/domain';

// Integration config normally uses Node. Initialize the same headless Paper
// setup before loading the real GUI commands into this DOM-backed case.
await import('../helpers/paper-geometry-vitest-setup');
const { EnsembleRhythmRehearsalControls } = await import('../../src/renderer/shell/EnsembleRhythmRehearsalControls');
const { ProjectSchema } = await import('../../src/domain');
const { upsertCharacterActionEvent } = await import('../../src/domain/services/CharacterActionEventService');
const { bindEffectCue, unbindEffectCue } = await import('../../src/domain/services/EffectCueService');
const { ProjectService } = await import('../../src/main/services/ProjectService');
const { LayerService } = await import('../../src/domain/services/LayerService');
const { executeDesktopAutomation } = await import('../../src/renderer/shell/desktopAutomationCommands');
const { editorProjectStore: editor } = await import('../../src/renderer/stores/EditorProjectStore');
const { DesktopAutomationRendererRequestSchema } = await import('../../src/shared/desktop-automation-api');
const { buildBoneFixture, adaptiveCharacterOf } = await import('../helpers/boneTreeFixtures');
const { buildProject } = await import('../unit/domain/testProject');

it('compares the new actor original, 3.5-second adaptation and held 1-second gap on the native event and current sounds', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-rhythm-native-'));
  try {
    const files = new ProjectService(), sourceRoot = path.join(folder, 'old.pandastage'), targetRoot = path.join(folder, 'new.pandastage');
    const source = await files.create(sourceRoot, { name: '原戏' }), target = await files.create(targetRoot, { name: '新戏' });
    await files.save(sourceRoot, { ...buildProject(), id: source.project.id });
    const sourceBytes = await readFile(path.join(sourceRoot, 'project.json'));
    const { project: rig, characterId, layerId, partIds, shotId } = buildBoneFixture(2);
    const actor = adaptiveCharacterOf(rig, characterId), actionId = randomUUID(), dialogueId = randomUUID();
    const wave = randomUUID(), voice = randomUUID(), follow = randomUUID(), fixed = randomUUID(), anchorSound = randomUUID();
    const recipeId = randomUUID(), marker = randomUUID();
    const wav = Buffer.alloc(44 + 48000 * 5 * 2);
    wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16,16); wav.writeUInt16LE(1,20); wav.writeUInt16LE(1,22); wav.writeUInt32LE(48000,24);
    wav.writeUInt32LE(96000,28); wav.writeUInt16LE(2,32); wav.writeUInt16LE(16,34); wav.write('data',36);
    wav.writeUInt32LE(wav.length-44,40);
    for(let offset=44;offset<wav.length;offset+=2) wav.writeInt16LE(Math.round(1000*Math.sin((offset-44)/96)),offset);
    await writeFile(path.join(targetRoot,'assets','new.wav'),wav);
    const tracks = [{ partId: partIds[0]!, property: 'transform.rotationDeg', keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' },
      { timeMs: 250, value: 35, interpolationToNext: 'linear' }] }];
    const project = ProjectSchema.parse({ ...rig, id: target.project.id,
      characters: rig.characters.map(row => row.id === characterId ? { ...actor, actions: [{ id: actionId, name: '新演员手修反应', kind: 'layered', tracks }] } : row),
      assets: [...rig.assets, { id: wave, kind: 'audio', name: '新声', relativePath: 'assets/new.wav', mimeType: 'audio/wav', durationMs: 5000, sha256:createHash('sha256').update(wav).digest('hex') }],
      actionRecipes: [{ id: recipeId, name: '已选原节拍', steps: [], ensemble: { roles: [{ id:'lead', label:'主角', kind:'actor' },{id:'partner',label:'同伴',kind:'actor'}],
        markers: [{ id:'setup', label:'铺垫', offsetMs:0 }, { id:'reaction', label:'反应', offsetMs:1000 }],
        steps: [{ id:randomUUID(), slot:'lead', kind:'expression', preferredName:'原表情', offsetMs:1000, durationMs:200 }] } }],
      shots: rig.shots.map(shot => shot.id === shotId ? { ...shot, durationMs:5000, timelineMarkers:[{ id:marker, name:'固定接点', timeMs:500 },{id:randomUUID(),name:'已选原节拍 · 反应',timeMs:2250}],
        layers: shot.layers.map(layer => layer.id === layerId ? {...layer, scaleX:1.4, scaleY:1.4} : layer),
        dialogues:[{ id:dialogueId, text:'三秒半新对白', speakerType:'narrator', subtitleStyleId:shot.defaultSubtitleStyleId, startMs:500,endMs:4000,audioClipId:voice }],
        audioClips:[{ id:voice, assetId:wave, role:'dialogue', name:'新录音', startMs:500,endMs:4000,volume:1,offsetMs:0 },
          ...[{ id:follow, at:1000 },{ id:fixed, at:600 },{ id:anchorSound, at:500 }].map(({id,at}) => ({ id, assetId:wave, role:'sfx', name:'现有音效', startMs:at,endMs:at+120,offsetMs:0,volume:1 }))],
      } : shot),
    });
    const placed = upsertCharacterActionEvent(project, shotId, layerId, { actionId, startMs:1000,endMs:1250 });
    const event = placed.shots.find(row=>row.id===shotId)!.timelineEvents.find(row=>row.type==='character-action' && row.layerId===layerId)!;
    const anchor = bindEffectCue(placed,shotId,{ name:'原固定',driver:{kind:'marker',id:marker},layerIds:[],eventIds:[],audioClipIds:[anchorSound],lockedAudioClipIds:[anchorSound] });
    const moving = bindEffectCue(anchor.project,shotId,{ name:'新演员反应',driver:{kind:'event',id:event.id,edge:'start'},layerIds:[],eventIds:[],audioClipIds:[follow,fixed],lockedAudioClipIds:[fixed] });
    await files.save(targetRoot,moving.project);
    editor.open(targetRoot,(await files.openReadOnly(targetRoot)).project);
    const before=editor.getSnapshot()!, session={sessionId:randomUUID(),projectId:before.project.id,instanceId:editor.getProjectInstanceId()!};
    let preview:Project|undefined;
    const run=(action:unknown)=>executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({sessionId:session.sessionId,requestId:randomUUID(),deadlineMs:Date.now()+5000,appVersion:'test',command:{name:'rehearsal',session,action}}), candidate=>{preview=candidate;return true;});
    const start={kind:'ensemble-rhythm-start',expectedRevision:before.revision,shotId,selection:{recipeId,targetDialogueId:dialogueId,sourceDurationMs:2000,
      markerIds:['setup','reaction'],lockedIntervals:[{fromMarkerId:'setup',toMarkerId:'reaction'}]},anchorCueId:anchor.cue.id,movingCueId:moving.cue.id,actorEventId:event.id};
    const exerciseUi = async (adopt: boolean) => {
      const initial = editor.getSnapshot()!;
      const host=document.createElement('div'); document.body.append(host);const ui=createRoot(host);
      let pending:Promise<void>|undefined, setId:string|undefined;
      const releases:string[]=[];
      const execute=async(action:unknown)=>{const answer=run(action);if(!answer.ok)throw Error(answer.message);
        if ((action as {kind:string}).kind==='ensemble-rhythm-start') setId=String(answer.data.setId);
        return answer.data;};
      const render=()=>{const live=editor.getSnapshot()!;ui.render(createElement(EnsembleRhythmRehearsalControls,{key:live.revision,
        project:live.project,shot:live.project.shots.find(row=>row.id===shotId)!,revision:live.revision,blocked:false,
        dispatch:task=>{pending=task(execute);},release:async id=>{releases.push(id);await execute({kind:'release',setId:id});}}));};
      const unsubscribe = editor.subscribe(()=>flushSync(render));
      vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
      try {
        await act(render);
        const select=(label:string,value:string)=>act(()=>{const node=[...host.querySelectorAll('label')].find(row=>row.textContent?.startsWith(label))!.querySelector('select')!;
          node.value=value;node.dispatchEvent(new Event('change',{bubbles:true}));});
        select('已保存节奏配方',recipeId);select('新对白',dialogueId);select('原第一节拍','setup');select('原第二节拍','reaction');
        select('本镜固定第一接点',anchor.cue.id);select('新演员第二接点',moving.cue.id);
        const click=async(label:string, scope:ParentNode=host)=>act(async()=>{const button=[...scope.querySelectorAll('button')].find(row=>row.textContent===label)!;
          expect(button.disabled).toBe(false);button.click();await pending;});
        await click('建立原版／适配版／保帧距版');
        expect(host.textContent).toContain('B · 按新对白适配');expect(host.textContent).toContain('C · 保留原相邻帧距');
        if(adopt){
          const candidate=[...host.querySelectorAll('span')].find(row=>row.textContent==='C · 保留原相邻帧距')!.parentElement!;
          await click('原速带声回看',candidate);
          const note=[...host.querySelectorAll('label')].find(row=>row.textContent?.startsWith('采纳理由'))!.querySelector('input')!;
          act(()=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(note,'选保帧距');note.dispatchEvent(new Event('input',{bubbles:true}));});
          await click('采纳此版',candidate);
          expect(editor.getSnapshot()!.revision).not.toBe(initial.revision);
          expect(editor.getSnapshot()!.project.shots.find(row=>row.id===shotId)?.timelineEvents.find(row=>row.id===event.id)).toMatchObject({startMs:1500});
        }else{await click('全部不要，保留原戏');expect(editor.getSnapshot()).toBe(initial);}
        expect(releases).toEqual([setId]);
        expect(run({kind:'batch-status',setId})).toMatchObject({ok:false,code:'NOT_FOUND'});
      } finally {unsubscribe();act(()=>ui.unmount());host.remove();vi.unstubAllGlobals();}
    };
    await exerciseUi(false);
    expect(run({...start,actorEventId:randomUUID()})).toMatchObject({ok:false});
    const begun=run(start); if(!begun.ok)throw Error(begun.message);
    expect(begun.data.limitations).toEqual([]);
    const candidates=begun.data.candidates as {id:string;version:number;label:string}[];
    expect(candidates).toHaveLength(3);
    for (const [index,row] of candidates.entries()) {
      expect(run({kind:'preview',setId:begun.data.setId,candidateId:row.id,shotId,currentCandidate:{version:row.version,revision:before.revision}})).toMatchObject({ok:true});
      const shot=preview!.shots.find(row=>row.id===shotId)!, original=before.project.shots.find(row=>row.id===shotId)!;
      const at=[1000,2250,1500][index]!;
      expect(shot.timelineEvents.find(row=>row.id===event.id)).toMatchObject({startMs:at,endMs:at+250,actionId});
      expect(shot.audioClips.find(row=>row.id===follow)).toMatchObject({startMs:at,endMs:at+120});
      expect(shot.audioClips.filter(row=>row.id!==follow)).toEqual(original.audioClips.filter(row=>row.id!==follow));
      expect(shot.dialogues).toEqual(original.dialogues);expect(shot.camera).toEqual(original.camera);
      expect(shot.layers).toEqual(original.layers);expect(preview!.characters).toEqual(before.project.characters);
    }
    expect(editor.getSnapshot()).toBe(before);
    expect(run({kind:'confirm',setId:begun.data.setId,candidateId:candidates[2]!.id,expectedRevision:before.revision,directorNote:'保留原停顿'})).toMatchObject({ok:true,data:{changed:true}});
    const adopted=editor.getSnapshot()!.project;
    await files.save(targetRoot,adopted);
    expect((await files.openReadOnly(targetRoot)).project.shots.find(row=>row.id===shotId)?.timelineEvents.find(row=>row.id===event.id)).toMatchObject({startMs:1500,actionId});
    expect(await readFile(path.join(sourceRoot,'project.json'))).toEqual(sourceBytes);
    expect(editor.undo()).toBe(true);expect(editor.getSnapshot()!.project).toEqual(before.project);
    await exerciseUi(true);
    expect(editor.undo()).toBe(true);
    // A distinct prop is natively attached to the new actor's part; moving
    // just the actor event would alter that grip path without re-solving it.
    const prop = before.project.shots.find(row=>row.id===shotId)!.layers.find(row=>row.source.kind==='asset' && row.id!==before.project.shots.find(s=>s.id===shotId)!.backgroundLayerId)!;
    editor.editProject(current=>new LayerService().setParent(current,shotId,prop.id,layerId,0,{kind:'character-part',partId:partIds[0]!}),'另一个道具握点');
    const dependent=editor.getSnapshot()!;
    expect(run({...start,expectedRevision:dependent.revision})).toMatchObject({ok:false});expect(editor.getSnapshot()).toBe(dependent);
    expect(editor.undo()).toBe(true);
    editor.editProject(current=>({...current,shots:current.shots.map(shot=>shot.id===shotId?{...shot,layers:shot.layers.map(layer=>layer.id===layerId?{...layer,locked:true}:layer)}:shot)}),'锁定原演员');
    const locked=editor.getSnapshot()!;
    expect(run({...start,expectedRevision:locked.revision})).toMatchObject({ok:false});expect(editor.getSnapshot()).toBe(locked);
  } finally {editor.clear();await rm(folder,{recursive:true,force:true});}
});

it('replans an explicitly selected new actor grip at each remapped clock while preserving fixed foot support', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-rhythm-grip-'));
  const root = path.join(folder, 'grip.pandastage');
  try {
    const { characterReachFixture, REACH_HAND, GRIP_LAYER, GRIP_MARK } = await import('../helpers/characterReachFixture');
    const { FOOT } = await import('../helpers/seatSupportFixture');
    const { frameIndexForTimeMs } = await import('../../src/domain/timeline/frame-grid');
    const fixture = characterReachFixture({ x: -30, y: 50 });
    const { shotId, layerId, sourceEventId } = fixture.input;
    const files = new ProjectService(), created = await files.create(root, { name: '新演员握点' });
    const dialogueId = randomUUID(), recipeId = randomUUID(), marker = randomUUID(), wave = randomUUID();
    const anchorSound = randomUUID(), follow = randomUUID();
    const wav = Buffer.alloc(44+48000*5*2);
    wav.write('RIFF'); wav.writeUInt32LE(wav.length-8,4);wav.write('WAVEfmt ',8);wav.writeUInt32LE(16,16);
    wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);wav.writeUInt32LE(48000,24);wav.writeUInt32LE(96000,28);
    wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);wav.write('data',36);wav.writeUInt32LE(wav.length-44,40);
    await writeFile(path.join(root,'assets','grip.wav'),wav);
    const project = ProjectSchema.parse({ ...fixture.project, id: created.project.id,
      assets:[...fixture.project.assets,{id:wave,kind:'audio',name:'节拍',relativePath:'assets/grip.wav',mimeType:'audio/wav',durationMs:5000,sha256:createHash('sha256').update(wav).digest('hex')}],
      actionRecipes: [{ id: recipeId, name: '原节拍', steps: [], ensemble: { roles: [{id:'lead', label:'主角', kind:'actor'},{id:'partner',label:'同伴',kind:'actor'}],
        markers:[{id:'setup', label:'起点', offsetMs:0},{id:'reaction',label:'反应',offsetMs:1000}],
        steps:[{id:randomUUID(),slot:'lead',kind:'expression',preferredName:'原反应',offsetMs:1000,durationMs:200}] } }],
      shots: fixture.project.shots.map(shot => ({ ...shot, durationMs:5000, timelineMarkers:[{id:marker, name:'固定接点',timeMs:500}],
        dialogues:[{id:dialogueId,text:'新对白',speakerType:'narrator',subtitleStyleId:shot.defaultSubtitleStyleId,startMs:500,endMs:4000}],
        audioClips:[{id:anchorSound,assetId:wave,role:'sfx',name:'固定',startMs:500,endMs:600,volume:1,offsetMs:0},
          {id:follow,assetId:wave,role:'sfx',name:'跟随',startMs:0,endMs:100,volume:1,offsetMs:0}] })) });
    const anchor = bindEffectCue(project,shotId,{name:'固定',driver:{kind:'marker',id:marker},layerIds:[],eventIds:[],audioClipIds:[anchorSound],lockedAudioClipIds:[anchorSound]});
    const moving = bindEffectCue(anchor.project,shotId,{name:'演员握点',driver:{kind:'event',id:sourceEventId,edge:'start'},layerIds:[],eventIds:[],audioClipIds:[follow]});
    await files.save(root,moving.project);
    editor.open(root,(await files.openReadOnly(root)).project);
    const original=editor.getSnapshot()!, session={sessionId:randomUUID(),projectId:original.project.id,instanceId:editor.getProjectInstanceId()!};
    let preview:Project|undefined;
    const run=(action:unknown)=>executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({sessionId:session.sessionId,requestId:randomUUID(),deadlineMs:Date.now()+10000,appVersion:'test',command:{name:'rehearsal',session,action}}), candidate=>{preview=candidate;return true;});
    const start={kind:'ensemble-rhythm-start',expectedRevision:original.revision,shotId, selection:{recipeId,targetDialogueId:dialogueId,sourceDurationMs:2000,
      markerIds:['setup','reaction'],lockedIntervals:[{fromMarkerId:'setup',toMarkerId:'reaction'}]},anchorCueId:anchor.cue.id,movingCueId:moving.cue.id,actorEventId:sourceEventId,
      grip:{handBoneId: REACH_HAND,targetLayerId:GRIP_LAYER,gripMarkId:GRIP_MARK,approachOffsetFrames:2,contactOffsetFrames:6,recoveryOffsetFrames:10}};
    const answer=run(start); if(!answer.ok)throw Error(answer.message);
    expect(answer.data.limitations).toEqual([]);
    const candidates=answer.data.candidates as {id:string;version:number;label:string}[];
    expect(candidates).toHaveLength(3);
    for (const [index, row] of candidates.slice(1).entries()) {
      expect(run({kind:'preview',setId:answer.data.setId,candidateId:row.id,shotId,currentCandidate:{version:row.version,revision:original.revision}})).toMatchObject({ok:true});
      const at = [2250,1500][index]!, frame=frameIndexForTimeMs(at,preview!.fps)+6;
      const hand=fixture.sample(preview!,frame), foot=fixture.sample(preview!,frame,FOOT);
      expect(hand.x).toBeCloseTo(fixture.hand.x-30,0);expect(hand.y).toBeCloseTo(fixture.hand.y+50,0);
      expect(foot).toEqual(fixture.foot);
      expect(preview!.shots[0]!.layers).toEqual(original.project.shots[0]!.layers);
      expect(preview!.shots[0]!.timelineEvents.find(e=>e.id===sourceEventId)).toMatchObject({startMs:at});
      expect(preview!.characters.flatMap(c=>c.mode==='adaptive-parts'?c.actions??[]:[])).toEqual(expect.arrayContaining([expect.objectContaining({instanceScope:{layerId}})]));
    }
    expect(editor.getSnapshot()).toBe(original);
    const confirm={kind:'confirm',setId:answer.data.setId,candidateId:candidates[2]!.id,expectedRevision:original.revision,directorNote:'保持新演员接点'};
    expect(run({kind:'retain',setId:answer.data.setId,candidateId:candidates[2]!.id,expectedRevision:original.revision})).toMatchObject({ok:false});
    expect(run(confirm)).toMatchObject({ok:true,data:{status:'authorization-required'}});
    expect(run({...confirm,authorizeSharedImpact:true})).toMatchObject({ok:true,data:{changed:true}});
    await files.save(root,editor.getSnapshot()!.project);
    const reopened=(await files.openReadOnly(root)).project;
    expect(fixture.sample(reopened,frameIndexForTimeMs(1500,reopened.fps)+6).x).toBeCloseTo(fixture.hand.x-30,0);
    expect(editor.undo()).toBe(true);expect(editor.getSnapshot()!.project).toEqual(original.project);
    const uiScope = editor.getSnapshot()!;
    const host=document.createElement('div');document.body.append(host);const ui=createRoot(host);
    let pending:Promise<void>|undefined;
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
    try {
      const execute=async(action:unknown)=>{const reply=run(action);if(!reply.ok)throw Error(reply.message);return reply.data;};
      await act(()=>ui.render(createElement(EnsembleRhythmRehearsalControls,{project:uiScope.project,shot:uiScope.project.shots[0]!,
        revision:uiScope.revision,blocked:false,dispatch:task=>{pending=task(execute);},release:async id=>{await execute({kind:'release',setId:id});}})));
      const input=(label:string)=>[...host.querySelectorAll('label')].find(row=>row.textContent?.startsWith(label))!;
      const select=(label:string,value:string)=>act(()=>{const node=input(label).querySelector('select')!;node.value=value;
        node.dispatchEvent(new Event('change',{bubbles:true}));});
      const setNumber=(label:string,value:string)=>act(()=>{const node=input(label).querySelector('input')!;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(node,value);node.dispatchEvent(new Event('input',{bubbles:true}));});
      select('已保存节奏配方',recipeId);select('新对白',dialogueId);select('原第一节拍','setup');select('原第二节拍','reaction');
      select('本镜固定第一接点',anchor.cue.id);select('新演员第二接点',moving.cue.id);
      select('重算新演员手骨',REACH_HAND);select('新戏道具握点',GRIP_LAYER+':'+GRIP_MARK);
      setNumber('自新动作起点接近帧','2');setNumber('自新动作起点握点帧','6');setNumber('自新动作起点恢复帧','10');
      const click=async(label:string,scope:ParentNode=host)=>act(async()=>{const button=[...scope.querySelectorAll('button')].find(row=>row.textContent===label)!;
        expect(button.disabled).toBe(false);button.click();await pending;});
      await click('建立原版／适配版／保帧距版');
      const choice=[...host.querySelectorAll('span')].find(row=>row.textContent==='C · 保留原相邻帧距')!.parentElement!;
      await click('原速带声回看',choice);
      setNumber('采纳理由','明确采用本次握点');
      const accept=[...choice.querySelectorAll('button')].find(row=>row.textContent==='采纳此版')!;
      expect(accept.disabled).toBe(true);
      act(()=>input('同意新增当前实例').querySelector('input')!.click());
      await click('采纳此版',choice);
      expect(editor.getSnapshot()!.project.shots[0]!.timelineEvents.find(row=>row.id===sourceEventId)).toMatchObject({startMs:1500});
      expect(editor.undo()).toBe(true);expect(editor.getSnapshot()!.project).toEqual(original.project);
    } finally {act(()=>ui.unmount());host.remove();vi.unstubAllGlobals();}
    // Another native same-actor event or actor root-key follower expands the
    // moved clock beyond the selected grip's support-proof interval.
    const another = randomUUID();
    let expandedCueId = '';
    editor.editProject(current => {
      const source = current.shots[0]!.timelineEvents.find(row=>row.id===sourceEventId);
      if (source?.type !== 'character-action') throw Error('fixture action missing');
      const expanded = upsertCharacterActionEvent(unbindEffectCue(current,shotId,moving.cue.id),shotId,layerId,
        {actionId:source.actionId,startMs:2500,endMs:2600},()=>another);
      const cue = bindEffectCue(expanded,shotId,{name:'握点和额外本演员动作',driver:moving.cue.driver,
        layerIds:[],eventIds:[another],audioClipIds:[follow]});
      expandedCueId=cue.cue.id;return cue.project;
    },'关联本演员另一个动作');
    const expanded = editor.getSnapshot()!;
    expect(run({...start,expectedRevision:expanded.revision,movingCueId:expandedCueId})).toMatchObject({ok:false,code:'INVALID_REQUEST',message:expect.stringContaining('选中动作以外')});
    expect(editor.getSnapshot()).toBe(expanded);
    expect(editor.undo()).toBe(true);
    editor.editProject(current => {
      const cue = bindEffectCue(unbindEffectCue(current,shotId,moving.cue.id),shotId,{name:'握点和演员根键',driver:moving.cue.driver,
        layerIds:[layerId],eventIds:[],audioClipIds:[follow]});
      expandedCueId=cue.cue.id;return cue.project;
    },'关联本演员图层');
    const expandedLayer = editor.getSnapshot()!;
    expect(run({...start,expectedRevision:expandedLayer.revision,movingCueId:expandedCueId})).toMatchObject({ok:false,code:'INVALID_REQUEST',message:expect.stringContaining('选中动作以外')});
    expect(editor.getSnapshot()).toBe(expandedLayer);
    expect(editor.undo()).toBe(true);
    editor.editProject(current=>({...current,shots:current.shots.map(shot=>({...shot,layers:shot.layers.map(layer=>layer.id===GRIP_LAYER?{...layer,x:layer.x+700}:layer)}))}),'移动握点至不可达');
    const far=editor.getSnapshot()!;
    expect(run({...confirm,expectedRevision:far.revision,authorizeSharedImpact:true})).toMatchObject({ok:false,code:'REVISION_CONFLICT'});
    const blocked=run({...start,expectedRevision:far.revision});
    expect(blocked).toMatchObject({ok:true,data:{candidates:[expect.objectContaining({label:'A · 保留新戏原版'})],limitations:[expect.stringContaining('无法到达'),expect.stringContaining('无法到达')]}});
    expect(editor.getSnapshot()).toBe(far);
  } finally {editor.clear();await rm(folder,{recursive:true,force:true});}
});

it('replans a selected native seat and foot-support pass at each new actor rhythm without moving the chair', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-rhythm-seat-'));
  const root = path.join(folder, 'seat.pandastage');
  try {
    const { characterReachFixture, REACH_HAND, GRIP_LAYER, GRIP_MARK } = await import('../helpers/characterReachFixture');
    const { FOOT, FLOOR, FOOT_REST, SEAT } = await import('../helpers/seatSupportFixture');
    const { planSeatSupport } = await import('../../src/domain/services/SeatSupportService');
    const { frameTimeMs, frameIndexForTimeMs } = await import('../../src/domain/timeline/frame-grid');
    const { resolveLayerParentBindingAtTime } = await import('../../src/domain/layer-parent-space');
    const fixture = characterReachFixture({ x: -30, y: 50 });
    const { shotId, layerId, sourceEventId } = fixture.input;
    const files = new ProjectService(), created = await files.create(root, { name: '座椅支撑' });
    const dialogueId=randomUUID(), recipeId=randomUUID(), marker=randomUUID(), wave=randomUUID(), follow=randomUUID(), fixed=randomUUID();
    const wav=Buffer.alloc(44+48000*5*2);
    wav.write('RIFF');wav.writeUInt32LE(wav.length-8,4);wav.write('WAVEfmt ',8);wav.writeUInt32LE(16,16);
    wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);wav.writeUInt32LE(48000,24);wav.writeUInt32LE(96000,28);
    wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);wav.write('data',36);wav.writeUInt32LE(wav.length-44,40);
    await writeFile(path.join(root,'assets','seat.wav'),wav);
    const project=ProjectSchema.parse({...fixture.project,id:created.project.id,
      assets:[...fixture.project.assets,{id:wave,kind:'audio',name:'节拍',relativePath:'assets/seat.wav',mimeType:'audio/wav',durationMs:5000,sha256:createHash('sha256').update(wav).digest('hex')}],
      actionRecipes:[{id:recipeId,name:'旧节拍',steps:[],ensemble:{roles:[{id:'lead',label:'主角',kind:'actor'},{id:'partner',label:'同伴',kind:'actor'}],
        markers:[{id:'setup',label:'固定',offsetMs:0},{id:'reaction',label:'入座',offsetMs:1000}],
        steps:[{id:randomUUID(),slot:'lead',kind:'expression',preferredName:'原反应',offsetMs:1000,durationMs:200}]}}],
      shots:fixture.project.shots.map(shot=>({...shot,durationMs:5000,
        camera:{mode:'manual',keys:[{timeMs:0,centerX:500,centerY:300,zoom:1.2,rotationDeg:0,interpolationToNext:'linear'},
          {timeMs:frameTimeMs(57),centerX:500,centerY:300,zoom:1.2,rotationDeg:0,interpolationToNext:'linear'}]},
        timelineMarkers:[{id:marker,name:'固定点',timeMs:500}],
        layers:shot.layers.map(layer=>layer.id===SEAT?{...layer,shotMotion:undefined}:layer.id===layerId?{...layer,endEffectorLocks:undefined}:layer),
        dialogues:[{id:dialogueId,text:'新对白',speakerType:'narrator',subtitleStyleId:shot.defaultSubtitleStyleId,startMs:500,endMs:4000}],
        audioClips:[{id:fixed,assetId:wave,name:'固定',role:'sfx',startMs:500,endMs:600,volume:1,offsetMs:0},
          {id:follow,assetId:wave,name:'跟随',role:'sfx',startMs:0,endMs:100,volume:1,offsetMs:0}]}))});
    const seated=planSeatSupport(project,{...fixture.seat,limbs:[{boneId:FOOT,layerId:FLOOR,markId:FOOT_REST,phase:'seated'}]}).project;
    const anchor=bindEffectCue(seated,shotId,{name:'固定',driver:{kind:'marker',id:marker},layerIds:[],eventIds:[],audioClipIds:[fixed],lockedAudioClipIds:[fixed]});
    const moving=bindEffectCue(anchor.project,shotId,{name:'入座',driver:{kind:'event',id:sourceEventId,edge:'start'},layerIds:[],eventIds:[],audioClipIds:[follow]});
    await files.save(root,moving.project);editor.open(root,(await files.openReadOnly(root)).project);
    const original=editor.getSnapshot()!, originalShot=original.project.shots[0]!, originalActor=originalShot.layers.find(row=>row.id===layerId)!;
    const session={sessionId:randomUUID(),projectId:original.project.id,instanceId:editor.getProjectInstanceId()!};
    let preview:Project|undefined;
    const run=(action:unknown)=>executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({sessionId:session.sessionId,requestId:randomUUID(),deadlineMs:Date.now()+10000,appVersion:'test',command:{name:'rehearsal',session,action}}), candidate=>{preview=candidate;return true;});
    const start={kind:'ensemble-rhythm-start',expectedRevision:original.revision,shotId,selection:{recipeId,targetDialogueId:dialogueId,sourceDurationMs:2000,
      markerIds:['setup','reaction'],lockedIntervals:[{fromMarkerId:'setup',toMarkerId:'reaction'}]},anchorCueId:anchor.cue.id,movingCueId:moving.cue.id,actorEventId:sourceEventId,
      seatStartMs:originalActor.contactPasses![0]!.startMs};
    const answer=run(start);if(!answer.ok)throw Error(answer.message);
    expect(answer.data.limitations).toEqual([]);
    const candidates=answer.data.candidates as {id:string;version:number;label:string}[];
    expect(candidates).toHaveLength(3);
    for(const [index,candidate] of candidates.slice(1).entries()){
      expect(run({kind:'preview',setId:answer.data.setId,candidateId:candidate.id,shotId,currentCandidate:{version:candidate.version,revision:original.revision}})).toMatchObject({ok:true});
      const after=preview!.shots[0]!, actor=after.layers.find(row=>row.id===layerId)!;
      const delta=frameIndexForTimeMs([2250,1500][index]!,preview!.fps);
      expect(actor.contactPasses).toHaveLength(1);
      expect(actor.contactPasses![0]).toMatchObject({startMs:frameTimeMs(fixture.seat.approachFrame+delta),endMs:frameTimeMs(fixture.seat.recoveryFrame+delta)});
      expect(resolveLayerParentBindingAtTime(actor,frameTimeMs(fixture.seat.sitFrame+delta)).parentLayerId).toBe(SEAT);
      expect(resolveLayerParentBindingAtTime(actor,frameTimeMs(fixture.seat.sitFrame)).parentLayerId).toBeUndefined();
      expect(actor.endEffectorLocks).toHaveLength(1);
      for(let frame=fixture.seat.sitFrame+delta;frame<fixture.seat.releaseFrame+delta;frame++){
        const actual=fixture.sample(preview!,frame,FOOT);
        expect(Math.hypot(actual.x-fixture.foot.x,actual.y-fixture.foot.y)).toBeLessThanOrEqual(.75);
      }
      expect(after.layers.filter(row=>row.id!==layerId)).toEqual(originalShot.layers.filter(row=>row.id!==layerId));
      expect(after.camera).toEqual(originalShot.camera);expect(after.dialogues).toEqual(originalShot.dialogues);
    }
    // The same candidate can also explicitly solve a hand grip during the
    // seated interval, rather than making both native replan options exclusive.
    const both=run({...start,cameraFraming:{layerId,keyTimeMs:frameTimeMs(57)},grip:{handBoneId:REACH_HAND,targetLayerId:GRIP_LAYER,gripMarkId:GRIP_MARK,
      approachOffsetFrames:2,contactOffsetFrames:6,recoveryOffsetFrames:10}});
    if(!both.ok)throw Error(both.message);
    expect(both.data.limitations).toEqual([]);
    const combined=(both.data.candidates as {id:string;version:number;cameraFraming?:{projectedCenter:{x:number;y:number}}}[])[2]!;
    expect(combined.cameraFraming?.projectedCenter.x).toBeCloseTo(original.project.width/2,4);
    expect(combined.cameraFraming?.projectedCenter.y).toBeCloseTo(original.project.height/2,4);
    expect(run({kind:'preview',setId:both.data.setId,candidateId:combined.id,shotId,currentCandidate:{version:combined.version,revision:original.revision}})).toMatchObject({ok:true});
    const frameDelta=frameIndexForTimeMs(1500), actualHand=fixture.sample(preview!,frameDelta+6);
    expect(Math.hypot(actualHand.x-(fixture.hand.x-30),actualHand.y-(fixture.hand.y+50))).toBeLessThanOrEqual(.75);
    for(let frame=fixture.seat.sitFrame+frameDelta;frame<fixture.seat.releaseFrame+frameDelta;frame++){
      const actual=fixture.sample(preview!,frame,FOOT);
      expect(Math.hypot(actual.x-fixture.foot.x,actual.y-fixture.foot.y)).toBeLessThanOrEqual(.75);
    }
    expect(run({kind:'release',setId:both.data.setId})).toMatchObject({ok:true});
    expect(editor.getSnapshot()).toBe(original);
    expect(run({kind:'confirm',setId:answer.data.setId,candidateId:candidates[2]!.id,expectedRevision:original.revision,directorNote:'保留原入座时距'})).toMatchObject({ok:true,data:{changed:true}});
    await files.save(root,editor.getSnapshot()!.project);
    const opened=(await files.openReadOnly(root)).project;
    expect(opened.shots[0]!.layers.find(row=>row.id===layerId)?.contactPasses).toEqual(editor.getSnapshot()!.project.shots[0]!.layers.find(row=>row.id===layerId)?.contactPasses);
    expect(editor.undo()).toBe(true);expect(editor.getSnapshot()!.project).toEqual(original.project);
    const uiScope=editor.getSnapshot()!, host=document.createElement('div');document.body.append(host);const ui=createRoot(host);
    let pending:Promise<void>|undefined;
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
    try{
      const execute=async(action:unknown)=>{const reply=run(action);if(!reply.ok)throw Error(reply.message);return reply.data;};
      await act(()=>ui.render(createElement(EnsembleRhythmRehearsalControls,{project:uiScope.project,shot:uiScope.project.shots[0]!,
        revision:uiScope.revision,blocked:false,dispatch:task=>{pending=task(execute);},release:async id=>{await execute({kind:'release',setId:id});}})));
      const input=(label:string)=>[...host.querySelectorAll('label')].find(row=>row.textContent?.startsWith(label))!;
      const select=(label:string,value:string)=>act(()=>{const node=input(label).querySelector('select')!;node.value=value;
        node.dispatchEvent(new Event('change',{bubbles:true}));});
      select('已保存节奏配方',recipeId);select('新对白',dialogueId);select('原第一节拍','setup');select('原第二节拍','reaction');
      select('本镜固定第一接点',anchor.cue.id);select('新演员第二接点',moving.cue.id);
      select('随节奏重算入座',String(start.seatStartMs));
      const click=async(label:string,scope:ParentNode=host)=>act(async()=>{const button=[...scope.querySelectorAll('button')].find(row=>row.textContent===label)!;
        expect(button.disabled).toBe(false);button.click();await pending;});
      await click('建立原版／适配版／保帧距版');
      const choice=[...host.querySelectorAll('span')].find(row=>row.textContent==='C · 保留原相邻帧距')!.parentElement!;
      await click('原速带声回看',choice);
      act(()=>{const node=input('采纳理由').querySelector('input')!;Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(node,'保留原入座时距');
        node.dispatchEvent(new Event('input',{bubbles:true}));});
      await click('采纳此版',choice);
      expect(editor.getSnapshot()!.project.shots[0]!.layers.find(row=>row.id===layerId)?.contactPasses?.[0]?.startMs)
        .toBe(frameTimeMs(fixture.seat.approachFrame+frameIndexForTimeMs(1500)));
      expect(editor.undo()).toBe(true);expect(editor.getSnapshot()!.project).toEqual(original.project);
    }finally{act(()=>ui.unmount());host.remove();vi.unstubAllGlobals();}
    // A distinct seated actor's limb is supported by a mark on the moving
    // performer. Its generated lock belongs to the other actor, not this
    // layer; looking at lock ownership alone misses the inbound dependency.
    const inboundMark=randomUUID();
    editor.editProject(current=>{
      const performer=current.shots[0]!.layers.find(row=>row.id===layerId)!;
      if(performer.source.kind!=='character')throw Error('fixture');
      const createdActor=new LayerService().createFromAdaptiveCharacter(current,shotId,performer.source.characterId,{x:performer.x,y:performer.y});
      const staged=ProjectSchema.parse({...createdActor.project,shots:createdActor.project.shots.map(shot=>({...shot,
        layers:shot.layers.map(row=>row.id===layerId?{...row,contactMarks:[...(row.contactMarks??[]),{id:inboundMark,kind:'grip',name:'另一演员脚支撑',start:{x:-60,y:160}}]}:
          row.id===createdActor.layer.id?{...row,depth:0,scaleX:1,scaleY:1,contactMarks:performer.contactMarks}:row)}))});
      return planSeatSupport(staged,{...fixture.seat,layerId:createdActor.layer.id,approachFrame:28,sitFrame:32,releaseFrame:39,recoveryFrame:46,
        limbs:[{boneId:FOOT,layerId,markId:inboundMark,phase:'seated'}]}).project;
    },'另一个演员脚支撑使用本演员标记');
    const inbound=editor.getSnapshot()!;
    expect(inbound.project.shots[0]!.layers.some(row=>row.id!==layerId&&row.contactPasses?.some(pass=>pass.seatTiming?.limbs?.some(limb=>limb.layerId===layerId)))).toBe(true);
    expect(run({...start,expectedRevision:inbound.revision})).toMatchObject({ok:false,code:'INVALID_REQUEST'});
    expect(editor.getSnapshot()).toBe(inbound);expect(editor.undo()).toBe(true);
    editor.editProject(current=>new LayerService().setParentKey(current,shotId,layerId,frameTimeMs(fixture.seat.sitFrame),null),'手修入座键');
    const edited=editor.getSnapshot()!;
    expect(run({...start,expectedRevision:edited.revision})).toMatchObject({ok:false,code:'INVALID_REQUEST',message:expect.stringContaining('已手修')});
    expect(editor.getSnapshot()).toBe(edited);expect(editor.undo()).toBe(true);
    editor.editProject(current=>({...current,shots:current.shots.map(shot=>({...shot,layers:shot.layers.map(row=>row.id===layerId?{
      ...row,contactPasses:row.contactPasses?.map(pass=>({...pass,seatTiming:undefined}))}:row)}))}),'旧版无入座依据');
    const legacy=editor.getSnapshot()!;
    expect(run({...start,expectedRevision:legacy.revision})).toMatchObject({ok:false,code:'INVALID_REQUEST',message:expect.stringContaining('旧版无依据')});
    expect(editor.getSnapshot()).toBe(legacy);
  }finally{editor.clear();await rm(folder,{recursive:true,force:true});}
});
