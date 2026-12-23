// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { Project } from '../../src/domain';
import { multiplyAffineMatrices } from '../../src/shared/affine-matrix';
import { frameTimeMs, frameIndexForTimeMs } from '../../src/domain/timeline/frame-grid';

await import('../helpers/paper-geometry-vitest-setup');
const { ProjectSchema, evaluateShotAtTime, characterEndEffectorLayerStageMatrix } = await import('../../src/domain');
const { EnsembleRhythmRehearsalControls } = await import('../../src/renderer/shell/EnsembleRhythmRehearsalControls');
const { upsertCharacterActionEvent } = await import('../../src/domain/services/CharacterActionEventService');
const { bindEffectCue, setFootContactMarker } = await import('../../src/domain/services/EffectCueService');
const { editLayerContactMark, pointThroughContactMatrix } = await import('../../src/domain/services/LayerContactMarkService');
const { ProjectService } = await import('../../src/main/services/ProjectService');
const { executeDesktopAutomation } = await import('../../src/renderer/shell/desktopAutomationCommands');
const { editorProjectStore: editor } = await import('../../src/renderer/stores/EditorProjectStore');
const { DesktopAutomationRendererRequestSchema } = await import('../../src/shared/desktop-automation-api');
const { buildLegPairFixture, adaptiveCharacterOf, LEG_PAIR_BONE_IDS } = await import('../helpers/boneTreeFixtures');
const { IDS } = await import('../unit/domain/testProject');

it('recomputes an explicitly selected current foot cycle against native remapped pose and a drawn ground line', async () => {
  const dir=await mkdtemp(path.join(tmpdir(),'panda-rhythm-foot-')), root=path.join(dir,'foot.pandastage');
  try {
    const fixture=buildLegPairFixture(), {shotId,layerId,characterId}=fixture, {leftFoot,leftShin,rightFoot,pelvis}=LEG_PAIR_BONE_IDS;
    const actor=adaptiveCharacterOf(fixture.project,characterId), actionId=randomUUID(), recipeId=randomUUID(), dialogueId=randomUUID(), fixedMarker=randomUUID();
    const wavId=randomUUID(), fixed=randomUUID(), follow=randomUUID();
    const files=new ProjectService(), created=await files.create(root,{name:'独立足部重算'});
    const wav=Buffer.alloc(44+48000*5*2);
    wav.write('RIFF');wav.writeUInt32LE(wav.length-8,4);wav.write('WAVEfmt ',8);wav.writeUInt32LE(16,16);
    wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);wav.writeUInt32LE(48000,24);wav.writeUInt32LE(96000,28);
    wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);wav.write('data',36);wav.writeUInt32LE(wav.length-44,40);
    await writeFile(path.join(root,'assets','step.wav'),wav);
    const project=ProjectSchema.parse({...fixture.project,id:created.project.id,
      characters:fixture.project.characters.map(row=>row.id===characterId?{...actor,actions:[{id:actionId,kind:'layered',name:'原有本演员动作',tracks:[],boneTracks:[
        {boneId:rightFoot,property:'transform.rotationDeg',keys:[{timeMs:0,value:0,interpolationToNext:'linear'},{timeMs:frameTimeMs(35),value:40,interpolationToNext:'linear'}]},
        {boneId:leftShin,property:'transform.rotationDeg',keys:[{timeMs:0,value:18,interpolationToNext:'linear'},{timeMs:frameTimeMs(35),value:18,interpolationToNext:'linear'}]}
      ]}]}:row),
      assets:[...fixture.project.assets,{id:wavId,kind:'audio',name:'脚步',relativePath:'assets/step.wav',mimeType:'audio/wav',durationMs:5000,sha256:createHash('sha256').update(wav).digest('hex')}],
      actionRecipes:[{id:recipeId,name:'旧节拍',steps:[],ensemble:{roles:[{id:'lead',label:'主角',kind:'actor'},{id:'partner',label:'同伴',kind:'actor'}],
        markers:[{id:'setup',label:'固定',offsetMs:0},{id:'reaction',label:'抬脚',offsetMs:1000}],
        steps:[{id:randomUUID(),slot:'lead',kind:'expression',preferredName:'原反应',offsetMs:1000,durationMs:200}]}}],
      shots:fixture.project.shots.map(shot=>({...shot,durationMs:5000,
        camera:{mode:'manual',keys:[{timeMs:0,centerX:500,centerY:300,zoom:1.2,rotationDeg:0,interpolationToNext:'linear'},
          {timeMs:frameTimeMs(60),centerX:500,centerY:300,zoom:1.2,rotationDeg:0,interpolationToNext:'linear'}]},
        timelineMarkers:[{id:fixedMarker,name:'固定点',timeMs:500}],
        layers:shot.layers.map(layer=>layer.id!==layerId?layer:{...layer,shotMotion:{...layer.shotMotion!,tracks:[...layer.shotMotion!.tracks,
          {target:{kind:'layer',layerId},property:'transform.offsetX',keys:[{timeMs:0,value:0,interpolationToNext:'linear'},{timeMs:1000,value:0,interpolationToNext:'linear'},
            {timeMs:1250,value:40,interpolationToNext:'linear'}]}]}}),
        dialogues:[{id:dialogueId,text:'新对白',speakerType:'narrator',subtitleStyleId:shot.defaultSubtitleStyleId,startMs:500,endMs:4000}],
        audioClips:[{id:fixed,assetId:wavId,name:'固定',role:'sfx',startMs:500,endMs:600,volume:1,offsetMs:0},
          {id:follow,assetId:wavId,name:'跟随',role:'sfx',startMs:0,endMs:100,volume:1,offsetMs:0}]}))});
    const placed=upsertCharacterActionEvent(project,shotId,layerId,{actionId,startMs:0,endMs:frameTimeMs(35)});
    const actorEvent=placed.shots[0]!.timelineEvents.find(row=>row.type==='character-action'&&row.actionId===actionId)!;
    const matrix=(candidate:Project,frame:number,boneId:string=leftFoot)=>{
      const layer=evaluateShotAtTime(candidate.shots[0]!,frameTimeMs(frame),candidate).layers.find(row=>row.id===layerId)!;
      return multiplyAffineMatrices(characterEndEffectorLayerStageMatrix(layer,fixture.clipCenter),layer.characterBonePose!.find(row=>row.boneId===boneId)!.world);
    };
    const heel={x:-10,y:0}, toe={x:32,y:0}, at=matrix(placed,5), land=matrix(placed,15);
    const toeWorld=pointThroughContactMatrix(at,toe);
    const source={version:'现有手标参考',frame:5,fps:24};
    const lifted=setFootContactMarker(placed,shotId,{layerId,side:'left',occurrence:1,phase:'heel-lift',origin:'manual',source,frame:5,
      heel:pointThroughContactMatrix(at,heel),forefoot:toeWorld,range:{first:0,last:119}});
    const landed=setFootContactMarker(lifted.project,shotId,{layerId,side:'left',occurrence:1,phase:'landing',origin:'manual',source:{...source,frame:15},
      frame:15,forefoot:pointThroughContactMatrix(land,toe),range:{first:0,last:119}});
    const unrelated=setFootContactMarker(landed.project,shotId,{layerId,side:'right',occurrence:2,phase:'landing',origin:'manual',source:{...source,frame:110},
      frame:110,range:{first:0,last:119}});
    const grounded=editLayerContactMark(unrelated.project,shotId,IDS.layerBg,{kind:'contact.mark',timeMs:frameTimeMs(5),
      mark:{kind:'ground',name:'明确地面线',start:{x:toeWorld.x-100,y:toeWorld.y},end:{x:toeWorld.x+140,y:toeWorld.y}}});
    const ground=grounded.shots[0]!.layers.find(row=>row.id===IDS.layerBg)!.contactMarks![0]!;
    const anchor=bindEffectCue(grounded,shotId,{name:'固定',driver:{kind:'marker',id:fixedMarker},layerIds:[],eventIds:[],audioClipIds:[fixed],lockedAudioClipIds:[fixed]});
    const moving=bindEffectCue(anchor.project,shotId,{name:'落脚',driver:{kind:'event',id:actorEvent.id,edge:'start'},layerIds:[],eventIds:[],audioClipIds:[follow]});
    await files.save(root,moving.project);editor.open(root,(await files.openReadOnly(root)).project);
    const before=editor.getSnapshot()!, session={sessionId:randomUUID(),projectId:before.project.id,instanceId:editor.getProjectInstanceId()!};
    let preview:Project|undefined;
    const run=(action:unknown)=>executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({sessionId:session.sessionId,requestId:randomUUID(),deadlineMs:Date.now()+10000,appVersion:'test',command:{name:'rehearsal',session,action}}),candidate=>{preview=candidate;return true;});
    const start={kind:'ensemble-rhythm-start',expectedRevision:before.revision,shotId,selection:{recipeId,targetDialogueId:dialogueId,sourceDurationMs:2000,
      markerIds:['setup','reaction'],lockedIntervals:[{fromMarkerId:'setup',toMarkerId:'reaction'}]},anchorCueId:anchor.cue.id,movingCueId:moving.cue.id,actorEventId:actorEvent.id,
      foot:{markerId:lifted.marker.id,landingMarkerId:landed.marker.id,footBoneId:leftFoot,supportLayerId:IDS.layerBg,supportMarkId:ground.id,heelLiftDeg:10,delayFrames:2}};
    const begun=run(start);if(!begun.ok)throw Error(begun.message);expect(begun.data.limitations).toEqual([]);
    const candidates=begun.data.candidates as {id:string;version:number}[];expect(candidates).toHaveLength(3);
    for(const [index,row] of candidates.slice(1).entries()){
      expect(run({kind:'preview',setId:begun.data.setId,candidateId:row.id,shotId,currentCandidate:{version:row.version,revision:before.revision}})).toMatchObject({ok:true});
      const delta=frameIndexForTimeMs([2250,1500][index]!), shot=preview!.shots[0]!;
      const heelMark=shot.timelineMarkers!.find(row=>row.id===lifted.marker.id)!;
      expect(heelMark).toMatchObject({timeMs:frameTimeMs(5+delta),footContact:{origin:'inferred',source}});
      expect(heelMark.footContact!.forefoot!.x).toBeCloseTo(toeWorld.x+40,4);
      const held=matrix(preview!,8+delta);
      expect(Math.hypot(held.tx+32*held.a-(toeWorld.x+40),held.ty+32*held.b-toeWorld.y)).toBeLessThan(.75);
      expect(Math.atan2(held.b,held.a)-Math.atan2(at.b,at.a)).toBeCloseTo(10*Math.PI/180,2);
      expect(shot.timelineMarkers!.find(row=>row.id===unrelated.marker.id)).toEqual(unrelated.marker);
      expect(shot.layers).toEqual(before.project.shots[0]!.layers);
      expect(matrix(preview!,8+delta,rightFoot).a).toBeCloseTo(matrix(before.project,8,rightFoot).a,8);
      expect(matrix(preview!,8+delta,pelvis).tx).toBeCloseTo(matrix(before.project,8,pelvis).tx+40,8);
      expect(shot.dialogues).toEqual(before.project.shots[0]!.dialogues);
    }
    expect(editor.getSnapshot()).toBe(before);
    const combined=run({...start,cameraFraming:{layerId,keyTimeMs:frameTimeMs(60)}});
    if(!combined.ok)throw Error(combined.message);
    expect(combined.data.limitations).toEqual([]);
    const options=combined.data.candidates as {id:string;version:number;
      cameraFraming?:{worldCenter:{x:number;y:number};projectedCenter:{x:number;y:number}}}[];
    expect(options).toHaveLength(3);
    for(const [index,row] of options.slice(1).entries()){
      expect(run({kind:'preview',setId:combined.data.setId,candidateId:row.id,shotId,currentCandidate:{version:row.version,revision:before.revision}})).toMatchObject({ok:true});
      const {measureShotLayerWorldBounds}=await import('../../src/domain/layout/layerAlignDistribute');
      const finalShot=preview!.shots[0]!, bounds=measureShotLayerWorldBounds(preview!,finalShot,frameTimeMs(60),[layerId]).measurements.get(layerId)!.worldBounds;
      expect(row.cameraFraming?.worldCenter).toEqual({x:bounds.centerX,y:bounds.centerY});
      expect(row.cameraFraming?.projectedCenter.x).toBeCloseTo(before.project.width/2,4);
      expect(row.cameraFraming?.projectedCenter.y).toBeCloseTo(before.project.height/2,4);
      const delta=frameIndexForTimeMs([2250,1500][index]!);
      const held=matrix(preview!,8+delta);
      expect(Math.hypot(held.tx+32*held.a-(toeWorld.x+40),held.ty+32*held.b-toeWorld.y)).toBeLessThan(.75);
      expect(finalShot.camera?.keys[0]).toEqual(before.project.shots[0]!.camera?.keys[0]);
      const {assertEnsembleRhythmFootUnchanged}=await import('../../src/domain/services/EnsembleRhythmFootService');
      const footSolved=preview!;
      expect(()=>assertEnsembleRhythmFootUnchanged(footSolved,footSolved,shotId,actorEvent.id,start.foot)).not.toThrow();
      const movedGeometry=ProjectSchema.parse({...footSolved,shots:footSolved.shots.map(shot=>shot.id!==shotId?shot:{...shot,
        layers:shot.layers.map(row=>row.id!==layerId?row:{...row,x:row.x+2})})});
      expect(()=>assertEnsembleRhythmFootUnchanged(footSolved,movedGeometry,shotId,actorEvent.id,start.foot)).toThrow('腿链支撑');
    }
    expect(run({kind:'release',setId:combined.data.setId})).toMatchObject({ok:true});
    expect(editor.getSnapshot()).toBe(before);
    const picked=candidates[2]!;
    expect(run({kind:'confirm',setId:begun.data.setId,candidateId:picked.id,expectedRevision:before.revision,directorNote:'保留明确地面支撑',authorizeSharedImpact:true})).toMatchObject({ok:true,data:{changed:true}});
    await files.save(root,editor.getSnapshot()!.project);
    expect((await files.openReadOnly(root)).project.shots[0]!.timelineMarkers).toEqual(editor.getSnapshot()!.project.shots[0]!.timelineMarkers);
    expect(editor.undo()).toBe(true);expect(editor.getSnapshot()!.project).toEqual(before.project);
    const live=editor.getSnapshot()!;
    expect(run({...start,expectedRevision:live.revision,foot:{...start.foot,footBoneId:rightFoot}})).toMatchObject({ok:true,data:{candidates:[expect.any(Object)],limitations:[expect.stringContaining('左右脚不符'),expect.stringContaining('左右脚不符')]}});
    expect(editor.getSnapshot()).toBe(live);
    const host=document.createElement('div');document.body.append(host);const ui=createRoot(host);
    let pending:Promise<void>|undefined;vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
    try {
      const execute=async(action:unknown)=>{const reply=run(action);if(!reply.ok)throw Error(reply.message);return reply.data;};
      await act(()=>ui.render(createElement(EnsembleRhythmRehearsalControls,{project:live.project,shot:live.project.shots[0]!,revision:live.revision,
        blocked:false,dispatch:task=>{pending=task(execute);},release:async id=>{await execute({kind:'release',setId:id});}})));
      const input=(label:string)=>[...host.querySelectorAll('label')].find(row=>row.textContent?.startsWith(label))!;
      const select=(label:string,value:string)=>act(()=>{const node=input(label).querySelector('select')!;node.value=value;node.dispatchEvent(new Event('change',{bubbles:true}));});
      select('已保存节奏配方',recipeId);select('新对白',dialogueId);select('原第一节拍','setup');select('原第二节拍','reaction');
      select('本镜固定第一接点',anchor.cue.id);select('新演员第二接点',moving.cue.id);
      select('选定抬跟与落地',lifted.marker.id);select('对应侧足骨',leftFoot);select('实际支撑地面线',IDS.layerBg+':'+ground.id);
      const click=async(label:string,scope:ParentNode=host)=>act(async()=>{const button=[...scope.querySelectorAll('button')].find(row=>row.textContent===label)!;expect(button.disabled).toBe(false);button.click();await pending;});
      await click('建立原版／适配版／保帧距版');
      const choice=[...host.querySelectorAll('span')].find(row=>row.textContent==='C · 保留原相邻帧距')!.parentElement!;
      await click('原速带声回看',choice);
      act(()=>{const node=input('采纳理由').querySelector('input')!;Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(node,'采用本次足部');node.dispatchEvent(new Event('input',{bubbles:true}));});
      act(()=>input('同意新增当前实例').querySelector('input')!.click());
      await click('采纳此版',choice);
      expect(editor.getSnapshot()!.project.shots[0]!.timelineMarkers!.find(row=>row.id===lifted.marker.id)?.timeMs).toBe(frameTimeMs(5+frameIndexForTimeMs(1500)));
      expect(editor.undo()).toBe(true);expect(editor.getSnapshot()!.project).toEqual(before.project);
    }finally{act(()=>ui.unmount());host.remove();vi.unstubAllGlobals();}
    editor.editProject(current=>setFootContactMarker(current,shotId,{layerId,side:'right',occurrence:3,phase:'landing',origin:'manual',
      source:{...source,frame:8},frame:8,range:{first:0,last:119}}).project,'另一只脚已有手标');
    const overlapping=editor.getSnapshot()!;
    expect(run({...start,expectedRevision:overlapping.revision})).toMatchObject({ok:true,data:{candidates:[expect.any(Object)],
      limitations:[expect.stringContaining('另有受本次移拍影响'),expect.stringContaining('另有受本次移拍影响')]}});
    expect(editor.getSnapshot()).toBe(overlapping);expect(editor.undo()).toBe(true);
    editor.editProject(current=>editLayerContactMark(current,shotId,IDS.layerBg,{kind:'contact.mark',timeMs:frameTimeMs(5),
      mark:{id:ground.id,kind:'ground',name:'移开的地面',start:{x:toeWorld.x-100,y:toeWorld.y+100},end:{x:toeWorld.x+140,y:toeWorld.y+100}}}),'移动地面');
    const unreachable=editor.getSnapshot()!;
    expect(run({...start,expectedRevision:unreachable.revision})).toMatchObject({ok:true,data:{candidates:[expect.any(Object)],limitations:[expect.any(String),expect.any(String)]}});
    expect(editor.getSnapshot()).toBe(unreachable);
  }finally{editor.clear();await rm(dir,{recursive:true,force:true});}
});
