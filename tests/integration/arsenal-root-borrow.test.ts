import { expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ProjectSchema, evaluateShotAtTime, frameTimeMs, type LayeredCharacterAction } from '../../src/domain';
import { characterEndEffectorLayerStageMatrix } from '../../src/domain/character-end-effector-lock';
import { CharacterEndEffectorLockService } from '../../src/domain/services/CharacterEndEffectorLockService';
import { planSeatSupport } from '../../src/domain/services/SeatSupportService';
import { evaluatedLayerWorldMatrix } from '../../src/domain/layer-parent-space';
import { invertAffineMatrix } from '../../src/shared/affine-matrix';
import { pointThroughContactMatrix } from '../../src/domain/services/LayerContactMarkService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { DesktopAutomationCommandSchema } from '../../src/shared/desktop-automation-api';
import { applyDesktopActionSource } from '../../src/renderer/shell/desktopAutomationActionSource';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { adaptiveCharacterOf, LEG_PAIR_BONE_IDS as ids } from '../helpers/boneTreeFixtures';
import { arsenalRootBorrowFixture } from '../helpers/arsenalRootBorrowFixture';

it('borrows only a selected native root trajectory across two actors, verifying the existing bilateral stage support and undo/reopen', async () => {
  const { f, duration, targetAction, donorAction, sourceId, one, two, duplicated, address } = arsenalRootBorrowFixture();
  const base = two.project, command = {name:'action.source.edit',session:{sessionId:crypto.randomUUID(),projectId:base.id,instanceId:1},expectedRevision:0,
    ...address,expectedActionId:duplicated.actionId,edit:{kind:'keys.borrow-root-translation',sourceCharacterId:sourceId,sourceActionId:donorAction.id,
      translationScale:0.5}} as const;
  const parse=(raw: unknown)=>{const parsed=DesktopAutomationCommandSchema.parse(raw);if(parsed.name!=='action.source.edit')throw Error('bad command');return parsed;};
  expect(()=>applyDesktopActionSource(one.project,parse(command))).toThrow(/双脚/);
  const preview = applyDesktopActionSource(base, parse({...command,edit:{...command.edit,preview:true}}));
  expect(preview.project).toBe(base);
  expect(preview.value.rootBorrow).toMatchObject({basis:'authored-root-translation',physicalCenterOfGravity:'unverified',support:'existing-bilateral-stage-locks-checked-at-native-frames'});
  expect(preview.value.rootBorrow?.samples[6]).toMatchObject({sourceOffset:{y:20},before:{y:0},after:{y:10}});
  const applied=applyDesktopActionSource(base,parse(command));
  expect(applied.value.rootBorrow).toEqual(preview.value.rootBorrow);
  expect(applied.project.shots).toEqual(base.shots);
  const selected=(project: typeof base)=>adaptiveCharacterOf(project,f.characterId).actions!.find(row=>row.id===duplicated.actionId)! as LayeredCharacterAction;
  expect(selected(applied.project).tracks).toEqual(selected(base).tracks);
  expect(selected(applied.project).boneTracks).toMatchObject([{boneId:ids.pelvis,property:'transform.offsetY',
    keys:[{timeMs:0,value:0},{timeMs:frameTimeMs(6),value:10},{timeMs:duration,value:0}]}]);
  expect(adaptiveCharacterOf(applied.project,sourceId)).toEqual(adaptiveCharacterOf(base,sourceId));
  expect(adaptiveCharacterOf(applied.project,f.characterId).actions![0]).toEqual(targetAction);
  expect(()=>applyDesktopActionSource(applied.project,parse(command))).toThrow(/手排根位移/);
  const before=JSON.stringify(base);
  const impossible=ProjectSchema.parse({...base,characters:base.characters.map(row=>row.id!==sourceId?row:{...row,actions:[{...donorAction,
    boneTracks:[{...donorAction.boneTracks![0]!,keys:[{timeMs:0,value:5,interpolationToNext:'linear'},{timeMs:frameTimeMs(6),value:-250,interpolationToNext:'linear'},{timeMs:duration,value:5,interpolationToNext:'linear'}]}]}]})});
  expect(()=>applyDesktopActionSource(impossible,parse(command))).toThrow(/支撑未能核实/);
  expect(JSON.stringify(base)).toBe(before);
  const dir=await mkdtemp(path.join(os.tmpdir(),'panda-root-borrow-'));
  try {
    const root=path.join(dir,'demo.pandastage');await mkdir(root);await writeFile(path.join(root,'project.json'),JSON.stringify(base));
    const editor=new EditorProjectStore();editor.open(root,base);
    editor.updateProject(applied.project,'只借根位移');
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true);expect(editor.getSnapshot()!.project).toEqual(base);
    expect(editor.redo()).toBe(true);
    await new ProjectService().save(root,editor.getSnapshot()!.project,2);
    const reopened=(await new ProjectService().open(root)).project;
    expect(selected(reopened)).toEqual(selected(applied.project));
    const mid=evaluateShotAtTime(reopened.shots[0]!,frameTimeMs(6),reopened).layers.find(row=>row.id===f.layerId)!;
    expect(mid.endEffectorResiduals??[]).toEqual([]);
    expect(mid.characterBonePose?.find(row=>row.boneId===ids.pelvis)?.values.offsetY).toBe(10);
    const originalLayer=reopened.shots[0]!.layers.find(row=>row.id===f.layerId)!;
    const stage=characterEndEffectorLayerStageMatrix(mid,originalLayer.shotMotion!.adaptiveBasis!.fixedCharacterCenter);
    for(const lock of originalLayer.endEffectorLocks!){
      const foot=mid.characterBonePose?.find(row=>row.boneId===lock.boneId)?.world;
      if (!foot) throw Error('Missing native support pose');
      expect(Math.hypot(stage.a*foot.tx+stage.c*foot.ty+stage.tx-lock.target.x,
        stage.b*foot.tx+stage.d*foot.ty+stage.ty-lock.target.y)).toBeLessThan(0.75);
    }
  } finally {await rm(dir,{recursive:true,force:true});}
});


it('recalculates the exact alternating stage support of a marked private step without rewriting its swing keys', () => {
  const { f, duration, donorAction, sourceId, duplicated, address } = arsenalRootBorrowFixture();
  const swing = {boneId:ids.rightShin,property:'transform.rotationDeg' as const,keys:[
    {timeMs:0,value:0,interpolationToNext:'linear' as const},
    {timeMs:frameTimeMs(3),value:-20,interpolationToNext:'linear' as const},
    {timeMs:frameTimeMs(6),value:-12,interpolationToNext:'linear' as const},
    {timeMs:duration,value:-12,interpolationToNext:'linear' as const}]};
  const source = ProjectSchema.parse({...duplicated.project,characters:duplicated.project.characters.map(actor=>actor.id!==f.characterId?actor:{...actor,actions:actor.actions!.map(action=>action.id!==duplicated.actionId?action:{...action,boneTracks:[swing]})})});
  const lockService = new CharacterEndEffectorLockService();
  const first=lockService.pinFromCurrentPose(source,{shotId:f.shotId,layerId:f.layerId,timeMs:0},{boneId:ids.leftFoot,space:'stage',activeRange:{startMs:0,endMs:frameTimeMs(6)}});
  const second=lockService.pinFromCurrentPose(first.project,{shotId:f.shotId,layerId:f.layerId,timeMs:frameTimeMs(6)},{boneId:ids.rightFoot,space:'stage',activeRange:{startMs:frameTimeMs(6),endMs:duration}});
  const base=second.project;
  const command=DesktopAutomationCommandSchema.parse({name:'action.source.edit',session:{sessionId:crypto.randomUUID(),projectId:base.id,instanceId:1},expectedRevision:0,
    ...address,expectedActionId:duplicated.actionId,edit:{kind:'keys.borrow-root-translation',sourceCharacterId:sourceId,sourceActionId:donorAction.id,translationScale:0.25}});
  if(command.name!=='action.source.edit'||command.edit.kind!=='keys.borrow-root-translation')throw Error('bad command');
  const preview=applyDesktopActionSource(base,{...command,edit:{...command.edit,preview:true}});
  expect(preview.project).toBe(base);
  expect(preview.value.rootBorrow?.support).toBe('existing-alternating-stage-locks-checked-at-native-frames');
  const applied=applyDesktopActionSource(base,command);
  expect(applied.project.shots).toEqual(base.shots);
  const action=adaptiveCharacterOf(applied.project,f.characterId).actions!.find(action=>action.id===duplicated.actionId)! as LayeredCharacterAction;
  expect(action.boneTracks?.find(track=>track.boneId===ids.rightShin)).toEqual(swing);
  expect(action.boneTracks?.find(track=>track.boneId===ids.pelvis)?.keys[1]).toMatchObject({timeMs:frameTimeMs(6),value:5});
  for(let index=0;index<12;index++){
    const pose=evaluateShotAtTime(applied.project.shots[0]!,frameTimeMs(index),applied.project).layers.find(layer=>layer.id===f.layerId)!;
    const lock=index<6?first.lock:second.lock;
    const stage=characterEndEffectorLayerStageMatrix(pose,f.clipCenter);
    const foot=pose.characterBonePose!.find(bone=>bone.boneId===lock.boneId)!.world;
    expect(Math.hypot(stage.a*foot.tx+stage.c*foot.ty+stage.tx-lock.target.x,stage.b*foot.tx+stage.d*foot.ty+stage.ty-lock.target.y)).toBeLessThan(0.75);
  }
  expect(()=>applyDesktopActionSource(first.project,command)).toThrow(/支撑|双脚/);
  const gap=ProjectSchema.parse({...base,shots:base.shots.map(shot=>({...shot,layers:shot.layers.map(layer=>layer.id!==f.layerId?layer:{...layer,endEffectorLocks:layer.endEffectorLocks!.map(lock=>lock.id!==first.lock.id?lock:{...lock,activeRange:{startMs:0,endMs:frameTimeMs(5)}})})}))});
  expect(()=>applyDesktopActionSource(gap,command)).toThrow(/没有明确/);
  const editor=new EditorProjectStore();editor.open('/step',base);editor.updateProject(applied.project,'独立借重心');
  expect(editor.history.getSnapshot().undoCount).toBe(1);expect(editor.undo()).toBe(true);expect(editor.getSnapshot()!.project).toEqual(base);
  expect(adaptiveCharacterOf(base,f.characterId).actions!.find(action=>action.id===duplicated.actionId)).toMatchObject({boneTracks:[swing]});
});


it('borrows a seated native root along an exact authored seat/back support without moving the recovered chair or original action', () => {
  const { f, donorAction, sourceId, duplicated, address } = arsenalRootBorrowFixture();
  const raw=duplicated.project, shot=raw.shots[0]!, original=shot.layers.find(layer=>layer.id===f.layerId)!;
  const pose=evaluateShotAtTime(shot,0,raw).layers.find(layer=>layer.id===f.layerId)!;
  const stage=characterEndEffectorLayerStageMatrix(pose,f.clipCenter);
  const pelvis=pose.characterBonePose!.find(row=>row.boneId===ids.pelvis)!.world;
  const hipWorld=pointThroughContactMatrix(stage,{x:pelvis.tx,y:pelvis.ty});
  const inverse=invertAffineMatrix(evaluatedLayerWorldMatrix(pose))!;
  const hip=pointThroughContactMatrix(inverse,hipWorld);
  const backWorld={x:hipWorld.x-20,y:hipWorld.y-60};
  const back=pointThroughContactMatrix(inverse,backWorld);
  const prop=shot.layers.find(row=>row.source.kind==='asset'&&row.id!==shot.backgroundLayerId)!;
  const [seatId,hipId,backId,seatMark,chairBack]=Array.from({length:5},()=>crypto.randomUUID());
  const layer={...original,contactMarks:[{id:hipId!,name:'臀',kind:'grip' as const,start:hip},{id:backId!,name:'背',kind:'grip' as const,start:back}]};
  const chair={...prop,id:seatId!,name:'座椅',x:hipWorld.x,y:hipWorld.y,rotationDeg:0,scaleX:1,scaleY:1,flipX:false,depth:0,shotMotion:undefined,
    contactMarks:[{id:seatMark!,name:'座面',kind:'seat' as const,start:{x:-40,y:0},end:{x:40,y:0}},
      {id:chairBack!,name:'靠背',kind:'ground' as const,start:{x:-60,y:-60},end:{x:20,y:-60}}]};
  const seatedStart=frameTimeMs(1),seatedEnd=frameTimeMs(13);
  const source=ProjectSchema.parse({...raw,characters:raw.characters.map(actor=>actor.id!==sourceId?actor:{...actor,actions:[{...donorAction,boneTracks:[{...donorAction.boneTracks![0]!,property:'transform.offsetX'}]}]}),
    shots:[{...shot,layers:[...shot.layers.map(row=>row.id===f.layerId?layer:row),chair],timelineEvents:shot.timelineEvents.map(event=>event.id===address.eventId?{...event,startMs:seatedStart,endMs:seatedEnd}:event)}]});
  const firstSeat=planSeatSupport(source,{...{shotId:f.shotId,layerId:f.layerId,seatLayerId:seatId!,hipMarkId:hipId!,backMarkId:backId!,seatMarkId:seatMark!,chairBackMarkId:chairBack!},
    approachFrame:0,sitFrame:1,releaseFrame:14,recoveryFrame:20,reaction:'hover',reactionDelayFrames:1}).project;
  const base=planSeatSupport(firstSeat,{...{shotId:f.shotId,layerId:f.layerId,seatLayerId:seatId!,hipMarkId:hipId!,backMarkId:backId!,seatMarkId:seatMark!,chairBackMarkId:chairBack!},
    approachFrame:30,sitFrame:31,releaseFrame:44,recoveryFrame:50,reaction:'hover',reactionDelayFrames:1}).project;
  expect(base.shots[0]!.layers.find(row=>row.id===f.layerId)?.contactPasses).toHaveLength(2);
  const command=DesktopAutomationCommandSchema.parse({name:'action.source.edit',session:{sessionId:crypto.randomUUID(),projectId:base.id,instanceId:1},expectedRevision:0,
    ...address,expectedActionId:duplicated.actionId,edit:{kind:'keys.borrow-root-translation',sourceCharacterId:sourceId,sourceActionId:donorAction.id,translationScale:0.25}});
  if(command.name!=='action.source.edit'||command.edit.kind!=='keys.borrow-root-translation')throw Error('bad command');
  const firstPreview=applyDesktopActionSource(firstSeat,{...command,edit:{...command.edit,preview:true}});
  const preview=applyDesktopActionSource(base,{...command,edit:{...command.edit,preview:true}});
  expect(preview.project).toBe(base);
  expect(preview.value.rootBorrow?.support).toBe('existing-seat-contact-checked-at-native-frames');
  expect(preview.value.rootBorrow).toEqual(firstPreview.value.rootBorrow);
  const applied=applyDesktopActionSource(base,command);
  expect(applied.project.shots).toEqual(base.shots);
  for (let frame=30;frame<=50;frame++) {
    expect(evaluateShotAtTime(applied.project.shots[0]!,frameTimeMs(frame),applied.project))
      .toEqual(evaluateShotAtTime(base.shots[0]!,frameTimeMs(frame),base));
  }
  const overlap=ProjectSchema.parse({...base,shots:base.shots.map(shot=>({...shot,layers:shot.layers.map(layer=>
    layer.id!==f.layerId?layer:{...layer,contactPasses:layer.contactPasses!.map((pass,index)=>
      index===0?pass:{...pass,startMs:frameTimeMs(6)})})}))});
  expect(()=>applyDesktopActionSource(overlap,command)).toThrow(/座面|支撑/);
  const target=adaptiveCharacterOf(applied.project,f.characterId).actions!.find(action=>action.id===duplicated.actionId)! as LayeredCharacterAction;
  expect(target.boneTracks?.[0]?.keys[1]).toMatchObject({timeMs:frameTimeMs(6),value:5});
  for(let index=1;index<13;index++){
    const evaluated=evaluateShotAtTime(applied.project.shots[0]!,frameTimeMs(index),applied.project).layers.find(row=>row.id===f.layerId)!;
    const root=evaluated.characterBonePose!.find(row=>row.boneId===ids.pelvis)!.world;
    const point=pointThroughContactMatrix(characterEndEffectorLayerStageMatrix(evaluated,f.clipCenter),{x:root.tx,y:root.ty});
    expect(point.y).toBeCloseTo(hipWorld.y,2);
    expect(point.x).toBeGreaterThanOrEqual(hipWorld.x-0.1);
    expect(point.x).toBeLessThanOrEqual(hipWorld.x+5.1);
  }
  const refined=applyDesktopActionSource(applied.project,{...command,edit:{kind:'key.upsert',boneId:ids.pelvis,sourceTimeMs:frameTimeMs(6),values:{'transform.offsetX':3}}});
  const refinedAction=adaptiveCharacterOf(refined.project,f.characterId).actions!.find(action=>action.id===duplicated.actionId)! as LayeredCharacterAction;
  expect(refinedAction.boneTracks?.[0]?.keys[1]).toMatchObject({timeMs:frameTimeMs(6),value:3});
  expect(refined.project.shots).toEqual(base.shots);
  const manual=ProjectSchema.parse({...base,shots:base.shots.map(shot=>({...shot,layers:shot.layers.map(layer=>layer.id!==f.layerId?layer:{...layer,parentKeys:layer.parentKeys!.map(key=>key.timeMs!==frameTimeMs(6)?key:{...key,parentSpaceOffset:{...key.parentSpaceOffset!,tx:key.parentSpaceOffset!.tx+1}})})}))});
  expect(()=>applyDesktopActionSource(manual,command)).toThrow(/座面|支撑/);
  const editor=new EditorProjectStore();editor.open('/seat',base);editor.updateProject(applied.project,'独立借重心');
  expect(editor.history.getSnapshot().undoCount).toBe(1);expect(editor.undo()).toBe(true);expect(editor.getSnapshot()!.project).toEqual(base);
  const bad=ProjectSchema.parse({...base,characters:base.characters.map(actor=>actor.id!==sourceId?actor:{...actor,actions:[donorAction]})});
  expect(()=>applyDesktopActionSource(bad,command)).toThrow(/座面|支撑/);
  expect(adaptiveCharacterOf(base,f.characterId).actions!.find(action=>action.id===duplicated.actionId)).not.toHaveProperty('boneTracks');
});
