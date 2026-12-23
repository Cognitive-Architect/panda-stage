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
const { animatedContactPoints } = await import('../../src/domain/services/AnimatedContactComparisonService');
const { frameIndexForTimeMs } = await import('../../src/domain/timeline/frame-grid');
const { ProjectSchema } = await import('../../src/domain');
const { upsertCharacterActionEvent } = await import('../../src/domain/services/CharacterActionEventService');
const { bindEffectCue } = await import('../../src/domain/services/EffectCueService');
const { ProjectService } = await import('../../src/main/services/ProjectService');
const { executeDesktopAutomation } = await import('../../src/renderer/shell/desktopAutomationCommands');
const { editorProjectStore: editor } = await import('../../src/renderer/stores/EditorProjectStore');
const { DesktopAutomationRendererRequestSchema } = await import('../../src/shared/desktop-automation-api');
const { buildBoneFixture, adaptiveCharacterOf } = await import('../helpers/boneTreeFixtures');
const { IDS, buildProject } = await import('../unit/domain/testProject');

it('retimes an explicit second actor event with each new rhythm and measures native contact before adoption', async () => {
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
      shots: rig.shots.map(shot => shot.id === shotId ? { ...shot, durationMs:5000,
        camera:{mode:'manual',keys:[{timeMs:0,centerX:500,centerY:300,zoom:1.2,rotationDeg:0,interpolationToNext:'linear'},
          {timeMs:1625,centerX:500,centerY:300,zoom:1.2,rotationDeg:0,interpolationToNext:'linear'}]}, timelineMarkers:[{ id:marker, name:'固定接点', timeMs:500 },{id:randomUUID(),name:'已选原节拍 · 反应',timeMs:2250}],
        layers: shot.layers.map(layer => layer.id === layerId ? {...layer, scaleX:1.4, scaleY:1.4} : layer),
        dialogues:[{ id:dialogueId, text:'三秒半新对白', speakerType:'narrator', subtitleStyleId:shot.defaultSubtitleStyleId, startMs:500,endMs:4000,audioClipId:voice }],
        audioClips:[{ id:voice, assetId:wave, role:'dialogue', name:'新录音', startMs:500,endMs:4000,volume:1,offsetMs:0 },
          ...[{ id:follow, at:1000 },{ id:fixed, at:600 },{ id:anchorSound, at:500 }].map(({id,at}) => ({ id, assetId:wave, role:'sfx', name:'现有音效', startMs:at,endMs:at+120,offsetMs:0,volume:1 }))],
      } : shot),
    });
    const placed = upsertCharacterActionEvent(project, shotId, layerId, { actionId, startMs:1000,endMs:1250 });
    const event = placed.shots.find(row=>row.id===shotId)!.timelineEvents.find(row=>row.type==='character-action' && row.layerId===layerId)!;
    const anchor = bindEffectCue(placed,shotId,{ name:'原固定',driver:{kind:'marker',id:marker},layerIds:[],eventIds:[],audioClipIds:[anchorSound],lockedAudioClipIds:[anchorSound] });
    const partnerId = randomUUID(), partnerCharacterId = randomUUID(), partnerEventId = randomUUID(), partnerVoiceId=randomUUID(), partnerActionId=randomUUID();
    const copiedActor = {...anchor.project.characters.find(row=>row.id===characterId)!, id:partnerCharacterId,name:'同伴角色',defaultVoiceProfileId:partnerVoiceId,actions:[{id:partnerActionId,name:'同伴动作',kind:'layered',tracks}]};
    const copyLayer = {...anchor.project.shots[0]!.layers.find(row=>row.id===layerId)!, id:partnerId, name:'同伴', x:100,
      source:{kind:'character',characterId:partnerCharacterId}};
    const pair = ProjectSchema.parse({...anchor.project, characters:[...anchor.project.characters,copiedActor], voiceProfiles:[...anchor.project.voiceProfiles,{id:partnerVoiceId,characterId:partnerCharacterId,name:'同伴音色',locale:'zh-CN',rate:1,pitch:0}],
      shots:anchor.project.shots.map(row=>row.id===shotId?{...row,layers:[...row.layers,copyLayer]}:row)});
    const pairPlaced=upsertCharacterActionEvent(pair,shotId,partnerId,{actionId:partnerActionId,startMs:1125,endMs:1375},()=>partnerEventId);
    const moving = bindEffectCue(pairPlaced,shotId,{ name:'新演员反应',driver:{kind:'event',id:event.id,edge:'start'},layerIds:[],eventIds:[],audioClipIds:[follow,fixed],lockedAudioClipIds:[fixed] });
    await files.save(targetRoot,moving.project);
    editor.open(targetRoot,(await files.openReadOnly(targetRoot)).project);
    const before=editor.getSnapshot()!, session={sessionId:randomUUID(),projectId:before.project.id,instanceId:editor.getProjectInstanceId()!};
    let preview:Project|undefined;
    const run=(action:unknown)=>executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({sessionId:session.sessionId,requestId:randomUUID(),deadlineMs:Date.now()+5000,appVersion:'test',command:{name:'rehearsal',session,action}}), candidate=>{preview=candidate;return true;});
    const start={kind:'ensemble-rhythm-start',expectedRevision:before.revision,shotId,selection:{recipeId,targetDialogueId:dialogueId,sourceDurationMs:2000,
      markerIds:['setup','reaction'],lockedIntervals:[{fromMarkerId:'setup',toMarkerId:'reaction'}]},anchorCueId:anchor.cue.id,movingCueId:moving.cue.id,actorEventId:event.id};

    const originalShot=before.project.shots.find(row=>row.id===shotId)!;
    const actorPoint=animatedContactPoints(before.project,originalShot,layerId,1125)[0]!;
    const partnerPoint=animatedContactPoints(before.project,originalShot,partnerId,1125)[0]!;
    expect(actorPoint).toBeDefined(); expect(partnerPoint).toBeDefined();
    const contact={offsetFrames:0,actorPartId:actorPoint.partId,partnerPartId:partnerPoint.partId,actorX:.5,actorY:.5,partnerX:.5,partnerY:.5};
    const requested = {...start, partner:{eventId:partnerEventId,contact}};
    const begun=run(requested); if(!begun.ok) throw Error(begun.message);
    expect(begun.data.limitations).toEqual([]);
    const candidates=begun.data.candidates as {id:string;version:number;label:string;partnerEvidence:{offsetMs:number;contact:{frame:number;gapPx:number}}}[];
    expect(candidates).toHaveLength(3);
    for(const [index,row] of candidates.entries()){
      expect(run({kind:'preview',setId:begun.data.setId,candidateId:row.id,shotId,currentCandidate:{version:row.version,revision:before.revision}})).toMatchObject({ok:true});
      const shot=preview!.shots.find(row=>row.id===shotId)!, original=before.project.shots.find(row=>row.id===shotId)!;
      const at=[1000,2250,1500][index]!;
      expect(row.partnerEvidence.offsetMs).toBe(125);
      expect(row.partnerEvidence.contact.frame).toBe(frameIndexForTimeMs(at+125,before.project.fps));
      expect(row.partnerEvidence.contact.gapPx).toBeGreaterThan(100);
      expect(row.partnerEvidence.contact.gapPx).toBeCloseTo(candidates[0]!.partnerEvidence.contact.gapPx,5);
      expect(shot.timelineEvents.find(row=>row.id===event.id)).toMatchObject({startMs:at});
      expect(shot.timelineEvents.find(row=>row.id===partnerEventId)).toMatchObject({startMs:at+125,endMs:at+375});
      expect(shot.audioClips.filter(row=>row.id!==follow)).toEqual(original.audioClips.filter(row=>row.id!==follow));
      expect(shot.camera).toEqual(original.camera);
      expect(preview!.characters).toEqual(before.project.characters);
    }
    expect(editor.getSnapshot()).toBe(before);
    // Final framing must sample the already-retimed partner, not the old
    // actor pose. Only C covers this authored camera key.
    const combined=run({...requested,cameraFraming:{layerId:partnerId,keyTimeMs:1625}});
    if(!combined.ok)throw Error(combined.message);
    const comboRows=combined.data.candidates as {id:string;version:number;partnerEvidence:{reactionStartMs:number;contact:{gapPx:number}};
      cameraFraming?:{worldCenter:{x:number;y:number};projectedCenter:{x:number;y:number}}}[];
    expect(comboRows).toHaveLength(2);
    expect(combined.data.limitations).toEqual([expect.stringContaining('动作不覆盖')]);
    const combo=comboRows[1]!;
    expect(combo.partnerEvidence.reactionStartMs).toBe(1625);
    expect(run({kind:'preview',setId:combined.data.setId,candidateId:combo.id,shotId,currentCandidate:{version:combo.version,revision:before.revision}})).toMatchObject({ok:true});
    const comboShot=preview!.shots.find(row=>row.id===shotId)!;
    const {measureShotLayerWorldBounds}=await import('../../src/domain/layout/layerAlignDistribute');
    const bounds=measureShotLayerWorldBounds(preview!,comboShot,1625,[partnerId]).measurements.get(partnerId)!.worldBounds;
    expect(combo.cameraFraming?.worldCenter).toEqual({x:bounds.centerX,y:bounds.centerY});
    expect(combo.cameraFraming?.projectedCenter.x).toBeCloseTo(before.project.width/2,4);
    expect(combo.cameraFraming?.projectedCenter.y).toBeCloseTo(before.project.height/2,4);
    expect(combo.partnerEvidence.contact.gapPx).toBeCloseTo(candidates[2]!.partnerEvidence.contact.gapPx,5);
    expect(comboShot.camera?.keys[0]).toEqual(originalShot.camera?.keys[0]);
    expect(run({kind:'release',setId:combined.data.setId})).toMatchObject({ok:true});
    expect(editor.getSnapshot()).toBe(before);
    expect(run({kind:'confirm',setId:begun.data.setId,candidateId:candidates[2]!.id,expectedRevision:before.revision,directorNote:'同伴同步'})).toMatchObject({ok:true,data:{changed:true}});
    await files.save(targetRoot,editor.getSnapshot()!.project);
    expect((await files.openReadOnly(targetRoot)).project.shots[0]!.timelineEvents.find(row=>row.id===partnerEventId)).toMatchObject({startMs:1625});
    expect(await readFile(path.join(sourceRoot,'project.json'))).toEqual(sourceBytes);
    expect(editor.undo()).toBe(true);expect(editor.getSnapshot()!.project).toEqual(before.project);
    const current=editor.getSnapshot()!;
    expect(run({...requested,expectedRevision:current.revision,partner:{eventId:partnerEventId,contact:{...contact,partnerPartId:'missing'}}})).toMatchObject({ok:false});
    editor.editProject(project=>({...project,shots:project.shots.map(shot=>({...shot,layers:shot.layers.map(layer=>layer.id===partnerId?{...layer,locked:true}:layer)}))}),'锁定同伴');
    const locked=editor.getSnapshot()!;
    expect(run({...requested,expectedRevision:locked.revision})).toMatchObject({ok:false});
    expect(editor.getSnapshot()).toBe(locked);
    expect(editor.undo()).toBe(true);
    const skinId=randomUUID();
    editor.editProject(project=>ProjectSchema.parse({...project,
      characters:project.characters.map(row=>row.id===partnerCharacterId?{...row,skins:[{id:skinId,name:'换画',partImages:{
        [partIds[0]!]:{kind:'image',assetId:IDS.assetChar2,imageMapping:{sourceWidth:640,sourceHeight:640,crop:{x:0,y:0,width:640,height:640},exportScale:1}}
      }}]}:row),shots:project.shots.map(shot=>shot.id===shotId?{...shot,timelineEvents:[...shot.timelineEvents,
        {id:randomUUID(),layerId:partnerId,type:'character-skin',skinId,startMs:2000,endMs:2000}]}:shot)}),'同伴后半段换画');
    const changedArt=editor.getSnapshot()!;
    const changedShot=changedArt.project.shots.find(row=>row.id===shotId)!;
    const selectedOriginal=animatedContactPoints(changedArt.project,changedShot,partnerId,1125).find(row=>row.partId===contact.partnerPartId);
    const selectedChanged=animatedContactPoints(changedArt.project,changedShot,partnerId,2375).find(row=>row.partId===contact.partnerPartId);
    expect(selectedOriginal?.assetId).toBe(IDS.assetChar);
    expect(selectedChanged?.assetId).toBe(IDS.assetChar2);
    const rejected=run({...requested,expectedRevision:changedArt.revision});
    if(!rejected.ok)throw Error(rejected.message);
    expect(rejected.data.candidates).toHaveLength(2);
    expect(rejected.data.limitations).toEqual([expect.stringContaining('接点画稿')]);
    expect(editor.getSnapshot()).toBe(changedArt);
    expect(run({kind:'release',setId:rejected.data.setId})).toMatchObject({ok:true});
    expect(editor.undo()).toBe(true);
    const now=editor.getSnapshot()!;
    expect(run({...requested,expectedRevision:now.revision,partner:{eventId:event.id}})).toMatchObject({ok:false});
    // R008-H: stage-coordinate coincidence does not establish contact on different depth planes.
    const originalA = animatedContactPoints(now.project, now.project.shots[0]!, layerId, 1125)[0]!.point(.5,.5);
    const originalB = animatedContactPoints(now.project, now.project.shots[0]!, partnerId, 1125)[0]!.point(.5,.5);
    const desired = { x: now.project.width / 2 + 240, y: now.project.height / 2 };
    editor.editProject(project => ProjectSchema.parse({...project,shots:project.shots.map(row=>row.id===shotId?{
      ...row,camera:{mode:'manual',keys:[{timeMs:0,centerX:project.width/2,centerY:project.height/2,zoom:2,rotationDeg:0,interpolationToNext:'linear'},
        {timeMs:1625,centerX:project.width/2,centerY:project.height/2,zoom:2,rotationDeg:0,interpolationToNext:'linear'}]},
      layers:row.layers.map(layer=>layer.id===layerId?{...layer,depth:0,x:layer.x+desired.x-originalA.x,y:layer.y+desired.y-originalA.y}:
        layer.id===partnerId?{...layer,depth:500,x:layer.x+desired.x-originalB.x,y:layer.y+desired.y-originalB.y}:layer)}:row)}),'不同层深');
    const depthSnapshot=editor.getSnapshot()!;
    const depthRun=run({...requested,expectedRevision:depthSnapshot.revision});
    if(!depthRun.ok)throw Error(depthRun.message);
    const depthRows=depthRun.data.candidates as {id:string;partnerEvidence:{contact:{gapPx:number;gapSpace:string;screenGapPx:number|null;sameDepth:boolean}}}[];
    expect(depthRows).toHaveLength(3);
    expect(depthRows[0]!.partnerEvidence.contact.gapPx).toBeCloseTo(0,5);
    expect(depthRows[0]!.partnerEvidence.contact).toMatchObject({gapSpace:'stage',sameDepth:false});
    // At zoom 2, the same stage x=centre+240 projects to centre+480 and centre+360.
    expect(depthRows[0]!.partnerEvidence.contact.screenGapPx).toBeCloseTo(120,5);
    const framed=run({...requested,expectedRevision:depthSnapshot.revision,cameraFraming:{layerId:partnerId,keyTimeMs:1625}});
    if(!framed.ok)throw Error(framed.message);
    const framedRows=framed.data.candidates as typeof depthRows;
    expect(framedRows).toHaveLength(2);
    expect(framedRows[1]!.partnerEvidence.contact.screenGapPx).not.toBeCloseTo(depthRows[2]!.partnerEvidence.contact.screenGapPx!,5);
    expect(framedRows[1]!.partnerEvidence.contact.sameDepth).toBe(false);
    expect(editor.getSnapshot()).toBe(depthSnapshot);
    expect(run({kind:'release',setId:depthRun.data.setId})).toMatchObject({ok:true});
    expect(run({kind:'release',setId:framed.data.setId})).toMatchObject({ok:true});
    expect(editor.undo()).toBe(true);

    // R008-I: distinct placed actors may legally share one adaptive character definition.
    editor.editProject(project=>ProjectSchema.parse({...project,shots:project.shots.map(row=>row.id===shotId?{...row,
      layers:row.layers.map(layer=>layer.id===partnerId?{...layer,source:{kind:'character',characterId}}:layer),
      timelineEvents:row.timelineEvents.map(row=>row.id===partnerEventId?{...row,actionId}:row)}:row)}),'同定义独立演员');
    const shared=editor.getSnapshot()!;
    const sharedRun=run({...start,expectedRevision:shared.revision,partner:{eventId:partnerEventId}});
    if(!sharedRun.ok)throw Error(sharedRun.message);
    const sharedRows=sharedRun.data.candidates as {id:string;version:number}[];
    expect(sharedRows).toHaveLength(3);
    expect(run({kind:'preview',setId:sharedRun.data.setId,candidateId:sharedRows[2]!.id,shotId,currentCandidate:{version:sharedRows[2]!.version,revision:shared.revision}})).toMatchObject({ok:true});
    expect(preview!.characters).toEqual(shared.project.characters);
    expect(preview!.shots[0]!.timelineEvents.find(row=>row.id===partnerEventId)).toMatchObject({startMs:1625,actionId});
    expect(run({kind:'confirm',setId:sharedRun.data.setId,candidateId:sharedRows[2]!.id,expectedRevision:shared.revision,directorNote:'同定义独立演员'})).toMatchObject({ok:true,data:{changed:true}});
    expect(editor.getSnapshot()!.project.characters).toEqual(shared.project.characters);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(shared.project);
    expect(editor.undo()).toBe(true);
    const restored=editor.getSnapshot()!;
    // Formal GUI selection uses the same action; no contact inferred for an ordinary reaction.
    const host=document.createElement('div');document.body.append(host);const ui=createRoot(host);
    let pending:Promise<void>|undefined;let selectedGroup:string|undefined;
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
    try {
      const execute=async(action:unknown)=>{const reply=run(action);if(!reply.ok)throw Error(reply.message);
        if((action as {kind:string}).kind==='ensemble-rhythm-start')selectedGroup=String(reply.data.setId);
        return reply.data;};
      await act(()=>ui.render(createElement(EnsembleRhythmRehearsalControls,{project:restored.project,shot:restored.project.shots[0]!,
        revision:restored.revision,blocked:false,dispatch:task=>{pending=task(execute);},release:async id=>{await execute({kind:'release',setId:id});}})));
      const select=(label:string,value:string)=>act(()=>{const node=[...host.querySelectorAll('label')].find(row=>row.textContent?.startsWith(label))!.querySelector('select')!;
        node.value=value;node.dispatchEvent(new Event('change',{bubbles:true}));});
      select('已保存节奏配方',recipeId);select('新对白',dialogueId);select('原第一节拍','setup');select('原第二节拍','reaction');
      select('本镜固定第一接点',anchor.cue.id);select('新演员第二接点',moving.cue.id);select('同伴反应',partnerEventId);
      const click=async(label:string,scope:ParentNode=host)=>act(async()=>{const button=[...scope.querySelectorAll('button')].find(row=>row.textContent===label)!;
        expect(button.disabled).toBe(false);button.click();await pending;});
      await click('建立原版／适配版／保帧距版');
      expect(host.textContent).toContain('同伴反应 1625 ms');
      const choice=[...host.querySelectorAll('span')].find(row=>row.textContent==='C · 保留原相邻帧距')!.parentElement!;
      await click('原速带声回看',choice);
      expect(preview!.shots[0]!.timelineEvents.find(row=>row.id===partnerEventId)).toMatchObject({startMs:1625});
      await click('全部不要，保留原戏');
      expect(run({kind:'batch-status',setId:selectedGroup})).toMatchObject({ok:false,code:'NOT_FOUND'});
      expect(editor.getSnapshot()).toBe(restored);
    } finally {act(()=>ui.unmount());host.remove();vi.unstubAllGlobals();}
  } finally {editor.clear();await rm(folder,{recursive:true,force:true});}
});
