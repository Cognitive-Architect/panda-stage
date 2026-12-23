// @vitest-environment happy-dom
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Project } from '../../src/domain';

// Integration config normally uses Node. Initialize the same headless Paper
// setup before loading the real GUI commands into this DOM-backed case.
await import('../helpers/paper-geometry-vitest-setup');
const { EnsembleRhythmRehearsalControls } = await import('../../src/renderer/shell/EnsembleRhythmRehearsalControls');
const { planPropHandoff } = await import('../../src/domain/services/PropHandoffService');
const { CharacterEndEffectorLockService } = await import('../../src/domain/services/CharacterEndEffectorLockService');
const { characterEndEffectorLayerStageMatrix } = await import('../../src/domain/character-end-effector-lock');
const { createCharacterPartAnimationClip } = await import('../../src/domain/character-part-animation');
const { evaluateShotAtTime } = await import('../../src/domain/evaluate-shot-at-time');
const { pointThroughContactMatrix } = await import('../../src/domain/services/LayerContactMarkService');
const { handoffFixture } = await import('../helpers/propHandoffFixture');
const { frameTimeMs } = await import('../../src/domain/timeline/frame-grid');
const { ProjectSchema } = await import('../../src/domain');
const { upsertCharacterActionEvent } = await import('../../src/domain/services/CharacterActionEventService');
const { setParticleEmitter } = await import('../../src/domain/services/ParticleEmitterService');
const { DEFAULT_PARTICLE_EMITTER } = await import('../../src/domain/models/particleEmitter');
const { bindEffectCue } = await import('../../src/domain/services/EffectCueService');
const { ProjectService } = await import('../../src/main/services/ProjectService');
const { executeDesktopAutomation } = await import('../../src/renderer/shell/desktopAutomationCommands');
const { editorProjectStore: editor } = await import('../../src/renderer/stores/EditorProjectStore');
const { DesktopAutomationRendererRequestSchema } = await import('../../src/shared/desktop-automation-api');
const { adaptiveCharacterOf } = await import('../helpers/boneTreeFixtures');
const { buildProject } = await import('../unit/domain/testProject');

it('replans an existing generated dual handoff and retains independent fixed support in exact native rhythm candidates', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-rhythm-native-'));
  try {
    const files = new ProjectService(), sourceRoot = path.join(folder, 'old.pandastage'), targetRoot = path.join(folder, 'new.pandastage');
    const source = await files.create(sourceRoot, { name: '原戏' }), target = await files.create(targetRoot, { name: '新戏' });
    await files.save(sourceRoot, { ...buildProject(), id: source.project.id });
    const sourceBytes = await readFile(path.join(sourceRoot, 'project.json'));
    const fixture=handoffFixture({withSupportPart:true});
    const {project:rig,shotId,input:oldInput}=fixture;
    const layerId=oldInput.first.actorId, partnerId=oldInput.second.actorId;
    const mainLayer=rig.shots[0]!.layers.find(row=>row.id===layerId)!;
    if(mainLayer.source.kind!=='character')throw Error('fixture missing actor');
    const characterId=mainLayer.source.characterId;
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
    const tracks = [{ partId: fixture.sleevePart, property: 'transform.rotationDeg', keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' },
      { timeMs: 750, value: 0, interpolationToNext: 'linear' }] }];
    const project = ProjectSchema.parse({ ...rig, id: target.project.id,
      characters: rig.characters.map(row => row.id === characterId ? { ...actor, actions: [{ id: actionId, name: '新演员手修反应', kind: 'layered', tracks }] } : row),
      assets: [...rig.assets, { id: wave, kind: 'audio', name: '新声', relativePath: 'assets/new.wav', mimeType: 'audio/wav', durationMs: 5000, sha256:createHash('sha256').update(wav).digest('hex') }],
      actionRecipes: [{ id: recipeId, name: '已选原节拍', steps: [], ensemble: { roles: [{ id:'lead', label:'主角', kind:'actor' },{id:'partner',label:'同伴',kind:'actor'}],
        markers: [{ id:'setup', label:'铺垫', offsetMs:0 }, { id:'reaction', label:'反应', offsetMs:1000 }],
        steps: [{ id:randomUUID(), slot:'lead', kind:'expression', preferredName:'原表情', offsetMs:1000, durationMs:200 }] } }],
      shots: rig.shots.map(shot => shot.id === shotId ? { ...shot, durationMs:5000,
        camera:{mode:'manual',keys:[{timeMs:0,centerX:500,centerY:300,zoom:1.2,rotationDeg:0,interpolationToNext:'linear'},
          {timeMs:1625,centerX:500,centerY:300,zoom:1.2,rotationDeg:0,interpolationToNext:'linear'}]}, timelineMarkers:[{ id:marker, name:'固定接点', timeMs:500 },{id:randomUUID(),name:'已选原节拍 · 反应',timeMs:2250}],
        layers: shot.layers,
        dialogues:[{ id:dialogueId, text:'三秒半新对白', speakerType:'narrator', subtitleStyleId:shot.defaultSubtitleStyleId, startMs:500,endMs:4000,audioClipId:voice }],
        audioClips:[{ id:voice, assetId:wave, role:'dialogue', name:'新录音', startMs:500,endMs:4000,volume:1,offsetMs:0 },
          ...[{ id:follow, at:1000 },{ id:fixed, at:600 },{ id:anchorSound, at:500 }].map(({id,at}) => ({ id, assetId:wave, role:'sfx', name:'现有音效', startMs:at,endMs:at+120,offsetMs:0,volume:1 }))],
      } : shot),
    });
    const placed = upsertCharacterActionEvent(project, shotId, layerId, { actionId, startMs:1000,endMs:1750 });
    const event = placed.shots.find(row=>row.id===shotId)!.timelineEvents.find(row=>row.type==='character-action' && row.layerId===layerId)!;
    const anchor = bindEffectCue(placed,shotId,{ name:'原固定',driver:{kind:'marker',id:marker},layerIds:[],eventIds:[],audioClipIds:[anchorSound],lockedAudioClipIds:[anchorSound] });
    const partnerCharacterId = randomUUID(), partnerEventId = randomUUID(), partnerVoiceId=randomUUID(), partnerActionId=randomUUID();
    const copiedActor = {...anchor.project.characters.find(row=>row.id===characterId)!, id:partnerCharacterId,name:'同伴角色',defaultVoiceProfileId:partnerVoiceId,actions:[{id:partnerActionId,name:'同伴动作',kind:'layered',tracks}]};
    const pair = ProjectSchema.parse({...anchor.project, characters:[...anchor.project.characters,copiedActor], voiceProfiles:[...anchor.project.voiceProfiles,{id:partnerVoiceId,characterId:partnerCharacterId,name:'同伴音色',locale:'zh-CN',rate:1,pitch:0}],
      shots:anchor.project.shots.map(row=>row.id===shotId?{...row,layers:row.layers.map(layer=>layer.id===partnerId?{...layer,source:{kind:'character',characterId:partnerCharacterId}}:layer)}:row)});
    const pairPlaced=upsertCharacterActionEvent(pair,shotId,partnerId,{actionId:partnerActionId,startMs:1000,endMs:1750},()=>partnerEventId);
    const footId=fixture.supportBone!;
    const footPoint=(p:Project,timeMs:number)=>{
      const shot=p.shots[0]!,layer=evaluateShotAtTime(shot,timeMs,p).layers.find(row=>row.id===partnerId)!;
      const bone=layer.characterBonePose!.find(row=>row.boneId===footId)!.world;
      return pointThroughContactMatrix(characterEndEffectorLayerStageMatrix(layer,createCharacterPartAnimationClip(p,shotId,partnerId).adaptiveBasis.fixedCharacterCenter),{x:bone.tx,y:bone.ty});
    };
    const footTarget=footPoint(pairPlaced,1000);
    const pinned=new CharacterEndEffectorLockService().addLock(pairPlaced,{shotId,layerId:partnerId},
      {boneId:footId,space:'stage',target:footTarget,activeRange:{startMs:0,endMs:4000}});
    const shiftGrip=(grip:typeof oldInput.first)=>({...grip,graspFrame:grip.graspFrame+24,releaseFrame:grip.releaseFrame+24});
    const handoff=planPropHandoff(pinned,shotId,{...oldInput,first:shiftGrip(oldInput.first),second:shiftGrip(oldInput.second),
      leadSwitchFrame:oldInput.leadSwitchFrame!+24,flightEndFrame:oldInput.flightEndFrame+24});
    const moving = bindEffectCue(handoff.project,shotId,{ name:'新演员反应',driver:{kind:'event',id:event.id,edge:'start'},layerIds:[],eventIds:[],audioClipIds:[follow,fixed],lockedAudioClipIds:[fixed] });
    await files.save(targetRoot,moving.project);
    editor.open(targetRoot,(await files.openReadOnly(targetRoot)).project);
    const before=editor.getSnapshot()!, session={sessionId:randomUUID(),projectId:before.project.id,instanceId:editor.getProjectInstanceId()!};
    let preview:Project|undefined;
    const run=(action:unknown)=>executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({sessionId:session.sessionId,requestId:randomUUID(),deadlineMs:Date.now()+5000,appVersion:'test',command:{name:'rehearsal',session,action}}), candidate=>{preview=candidate;return true;});
    const start={kind:'ensemble-rhythm-start',expectedRevision:before.revision,shotId,selection:{recipeId,targetDialogueId:dialogueId,sourceDurationMs:2000,
      markerIds:['setup','reaction'],lockedIntervals:[{fromMarkerId:'setup',toMarkerId:'reaction'}]},anchorCueId:anchor.cue.id,movingCueId:moving.cue.id,actorEventId:event.id};


    const pass=before.project.shots[0]!.layers.find(row=>row.id===oldInput.propId)!.contactPasses![0]!;
    const requested={...start,partner:{eventId:partnerEventId},handoff:{propId:oldInput.propId,startMs:pass.startMs}};
    const begun=run(requested); if(!begun.ok) throw Error(begun.message);
    expect(begun.data.limitations).toEqual([]);
    const candidates=begun.data.candidates as {id:string;version:number;label:string;handoffEvidence?:{firstFrame:number;maxResidual:number}}[];
    expect(candidates).toHaveLength(3);
    for(const [index,row] of candidates.entries()){
      expect(run({kind:'preview',setId:begun.data.setId,candidateId:row.id,shotId,currentCandidate:{version:row.version,revision:before.revision}})).toMatchObject({ok:true});
      const shot=preview!.shots[0]!,original=before.project.shots[0]!, at=[1000,2250,1500][index]!;
      expect(shot.timelineEvents.find(row=>row.id===event.id)).toMatchObject({startMs:at});
      expect(shot.timelineEvents.find(row=>row.id===partnerEventId)).toMatchObject({startMs:at});
      const generated=shot.layers.find(row=>row.id===oldInput.propId)!.contactPasses!;
      expect(generated).toHaveLength(1);
      expect(generated[0]!.handoffTiming?.first.graspFrame).toBe([25,55,37][index]);
      expect(generated[0]!.handoffTiming?.second.graspFrame).toBe([26,56,38][index]);
      expect(generated[0]!.handoffTiming?.flightEndFrame).toBe([38,68,50][index]);
      if(index)expect(row.handoffEvidence?.maxResidual).toBeLessThanOrEqual(.5);
      expect(footPoint(preview!,frameTimeMs([26,56,38][index]!))).toEqual(footTarget);
      expect(shot.audioClips.filter(row=>row.id!==follow)).toEqual(original.audioClips.filter(row=>row.id!==follow));
      expect(shot.camera).toEqual(original.camera);expect(preview!.characters).toEqual(before.project.characters);
    }
    expect(editor.getSnapshot()).toBe(before);
    const combined=run({...requested,cameraFraming:{layerId:partnerId,keyTimeMs:1625}});
    if(!combined.ok)throw Error(combined.message);
    const comboRows=combined.data.candidates as {id:string;version:number;handoffEvidence?:{firstFrame:number;maxResidual:number};
      cameraFraming?:{worldCenter:{x:number;y:number};projectedCenter:{x:number;y:number}}}[];
    expect(comboRows).toHaveLength(2);
    expect(combined.data.limitations).toEqual([expect.stringContaining('动作不覆盖')]);
    const combo=comboRows[1]!;
    expect(combo.handoffEvidence?.firstFrame).toBe(37);
    expect(combo.handoffEvidence?.maxResidual).toBeLessThanOrEqual(.5);
    expect(run({kind:'preview',setId:combined.data.setId,candidateId:combo.id,shotId,currentCandidate:{version:combo.version,revision:before.revision}})).toMatchObject({ok:true});
    const finalShot=preview!.shots[0]!;
    const {measureShotLayerWorldBounds}=await import('../../src/domain/layout/layerAlignDistribute');
    const bounds=measureShotLayerWorldBounds(preview!,finalShot,1625,[partnerId]).measurements.get(partnerId)!.worldBounds;
    expect(combo.cameraFraming?.worldCenter).toEqual({x:bounds.centerX,y:bounds.centerY});
    expect(combo.cameraFraming?.projectedCenter.x).toBeCloseTo(before.project.width/2,4);
    expect(combo.cameraFraming?.projectedCenter.y).toBeCloseTo(before.project.height/2,4);
    expect(footPoint(preview!,frameTimeMs(38))).toEqual(footTarget);
    expect(finalShot.camera?.keys[0]).toEqual(before.project.shots[0]!.camera?.keys[0]);
    expect(run({kind:'release',setId:combined.data.setId})).toMatchObject({ok:true});
    expect(editor.getSnapshot()).toBe(before);
    expect(run({kind:'confirm',setId:begun.data.setId,candidateId:candidates[2]!.id,expectedRevision:before.revision,directorNote:'新交接'})).toMatchObject({ok:true,data:{changed:true}});
    await files.save(targetRoot,editor.getSnapshot()!.project);
    expect((await files.openReadOnly(targetRoot)).project.shots[0]!.layers.find(row=>row.id===oldInput.propId)?.contactPasses?.[0]?.handoffTiming?.first.graspFrame).toBe(37);
    expect(await readFile(path.join(sourceRoot,'project.json'))).toEqual(sourceBytes);
    expect(editor.undo()).toBe(true);expect(editor.getSnapshot()!.project).toEqual(before.project);
    // An edited generated prop key must not be silently rolled back or overwritten.
    const generatedPosition=pass.positions.find(row=>row.keys.some(key=>key.after))!;
    const editedTime=generatedPosition.keys.find(key=>key.after)!.timeMs;
    editor.editProject(project=>ProjectSchema.parse({...project,shots:project.shots.map(shot=>shot.id!==shotId?shot:{...shot,
      layers:shot.layers.map(layer=>layer.id!==oldInput.propId?layer:{...layer,shotMotion:{...layer.shotMotion!,
        tracks:layer.shotMotion!.tracks.map(track=>track.property!==generatedPosition.property?track:{...track,keys:track.keys.map(key=>
          key.timeMs===editedTime?{...key,value:Number(key.value)+5}:key)})}})})}),'手修已生成道具位置');
    const handEdited=editor.getSnapshot()!;
    expect(run({...requested,expectedRevision:handEdited.revision})).toMatchObject({ok:false,message:expect.stringContaining('手修')});
    expect(editor.getSnapshot()).toBe(handEdited);expect(editor.undo()).toBe(true);
    // Unrelated authored effects remain valid, but an external visual
    // attachment follows the recomputed prop/arm despite unchanged keys.
    let emitterId='';
    const makeEmitter=(layerId:string)=>({...DEFAULT_PARTICLE_EMITTER,appearance:{kind:'disc' as const,color:'#ffffff'},
      startMs:1100,anchor:{layerId,target:{kind:'object' as const}}});
    editor.editProject(project=>{
      const placed=setParticleEmitter(project,shotId,{emitter:makeEmitter(project.shots[0]!.backgroundLayerId!)});
      emitterId=placed.layer.id;return placed.project;
    },'独立特效');
    const unrelated=editor.getSnapshot()!;
    const unrelatedPlan=run({...requested,expectedRevision:unrelated.revision});
    if(!unrelatedPlan.ok)throw Error(unrelatedPlan.message);
    expect(unrelatedPlan.data.candidates).toHaveLength(3);
    expect(run({kind:'release',setId:unrelatedPlan.data.setId})).toMatchObject({ok:true});
    for(const targetId of [oldInput.propId,partnerId]){
      editor.editProject(project=>setParticleEmitter(project,shotId,{layerId:emitterId,emitter:makeEmitter(targetId)}).project,'外部粒子锚点');
      const attached=editor.getSnapshot()!;
      expect(run({...requested,expectedRevision:attached.revision})).toMatchObject({ok:false,message:expect.stringContaining('特效')});
      expect(editor.getSnapshot()).toBe(attached);
      expect(editor.undo()).toBe(true);
    }
    editor.editProject(project=>bindEffectCue(project,shotId,{name:'独立粒子但使用交接道具锚点',
      driver:{kind:'marker',id:marker},sourceLayerId:oldInput.propId,anchorLayerId:oldInput.propId,layerIds:[emitterId],eventIds:[],audioClipIds:[]}).project,'绑定特效来源与锚点');
    const burstLink=editor.getSnapshot()!;
    expect(run({...requested,expectedRevision:burstLink.revision})).toMatchObject({ok:false,message:expect.stringContaining('特效')});
    expect(editor.getSnapshot()).toBe(burstLink);expect(editor.undo()).toBe(true);expect(editor.undo()).toBe(true);
    const now=editor.getSnapshot()!;
    const host=document.createElement('div');document.body.append(host);const ui=createRoot(host);
    let pending:Promise<void>|undefined;let selectedGroup:string|undefined;
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
    try {
      const execute=async(action:unknown)=>{const reply=run(action);if(!reply.ok)throw Error(reply.message);
        if((action as {kind:string}).kind==='ensemble-rhythm-start')selectedGroup=String(reply.data.setId);
        return reply.data;};
      await act(()=>ui.render(createElement(EnsembleRhythmRehearsalControls,{project:now.project,shot:now.project.shots[0]!,
        revision:now.revision,blocked:false,dispatch:task=>{pending=task(execute);},release:async id=>{await execute({kind:'release',setId:id});}})));
      const select=(label:string,value:string)=>act(()=>{const node=[...host.querySelectorAll('label')].find(row=>row.textContent?.startsWith(label))!.querySelector('select')!;
        node.value=value;node.dispatchEvent(new Event('change',{bubbles:true}));});
      select('已保存节奏配方',recipeId);select('新对白',dialogueId);select('原第一节拍','setup');select('原第二节拍','reaction');
      select('本镜固定第一接点',anchor.cue.id);select('新演员第二接点',moving.cue.id);select('同伴反应',partnerEventId);
      select('重算双手交接',oldInput.propId+':'+pass.startMs);
      const click=async(label:string,scope:ParentNode=host)=>act(async()=>{const button=[...scope.querySelectorAll('button')].find(row=>row.textContent===label)!;
        expect(button.disabled).toBe(false);button.click();await pending;});
      await click('建立原版／适配版／保帧距版');
      expect(host.textContent).toContain('交接 F37／F38');
      const choice=[...host.querySelectorAll('span')].find(row=>row.textContent==='C · 保留原相邻帧距')!.parentElement!;
      await click('原速带声回看',choice);
      expect(preview!.shots[0]!.layers.find(row=>row.id===oldInput.propId)?.contactPasses?.[0]?.handoffTiming?.first.graspFrame).toBe(37);
      await click('全部不要，保留原戏');
      expect(run({kind:'batch-status',setId:selectedGroup})).toMatchObject({ok:false,code:'NOT_FOUND'});
      expect(editor.getSnapshot()).toBe(now);
    } finally {act(()=>ui.unmount());host.remove();vi.unstubAllGlobals();}
  } finally {editor.clear();await rm(folder,{recursive:true,force:true});}
});
