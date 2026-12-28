import { expect, it } from 'vitest';
import { ProjectSchema, evaluateShotAtTime } from '../../src/domain';
import { characterEndEffectorLayerStageMatrix } from '../../src/domain/character-end-effector-lock';
import { planSeatSupport } from '../../src/domain/services/SeatSupportService';
import { evaluatedLayerWorldMatrix } from '../../src/domain/layer-parent-space';
import { invertAffineMatrix } from '../../src/shared/affine-matrix';
import { pointThroughContactMatrix } from '../../src/domain/services/LayerContactMarkService';
import { DesktopAutomationCommandSchema } from '../../src/shared/desktop-automation-api';
import { applyDesktopActionSource } from '../../src/renderer/shell/desktopAutomationActionSource';
import { LEG_PAIR_BONE_IDS as ids } from '../helpers/boneTreeFixtures';
import { arsenalRootBorrowFixture } from '../helpers/arsenalRootBorrowFixture';
it('retains bilateral support on the early clip when the actor sits later', () => {
  const { f, donorAction, sourceId, duplicated, address, two } = arsenalRootBorrowFixture();
  const raw=two.project, shot=raw.shots[0]!, original=shot.layers.find(layer=>layer.id===f.layerId)!;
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
  const layer={...original,endEffectorLocks:original.endEffectorLocks!.map(lock=>({...lock,activeRange:{startMs:0,endMs:500}})),contactMarks:[{id:hipId!,name:'臀',kind:'grip' as const,start:hip},{id:backId!,name:'背',kind:'grip' as const,start:back}]};
  const chair={...prop,id:seatId!,name:'座椅',x:hipWorld.x,y:hipWorld.y,rotationDeg:0,scaleX:1,scaleY:1,flipX:false,depth:0,shotMotion:undefined,
    contactMarks:[{id:seatMark!,name:'座面',kind:'seat' as const,start:{x:-40,y:0},end:{x:40,y:0}},
      {id:chairBack!,name:'靠背',kind:'ground' as const,start:{x:-60,y:-60},end:{x:20,y:-60}}]};
  const before=ProjectSchema.parse({...raw,shots:[{...shot,layers:[...shot.layers.map(row=>row.id===f.layerId?layer:row),chair]}]});
  const base=planSeatSupport(before,{...{shotId:f.shotId,layerId:f.layerId,seatLayerId:seatId!,hipMarkId:hipId!,backMarkId:backId!,seatMarkId:seatMark!,chairBackMarkId:chairBack!},
    approachFrame:30,sitFrame:31,releaseFrame:44,recoveryFrame:50,reaction:'hover',reactionDelayFrames:1}).project;
  const command=DesktopAutomationCommandSchema.parse({name:'action.source.edit',session:{sessionId:crypto.randomUUID(),projectId:base.id,instanceId:1},expectedRevision:0,
    ...address,expectedActionId:duplicated.actionId,edit:{kind:'keys.borrow-root-translation',sourceCharacterId:sourceId,sourceActionId:donorAction.id,translationScale:0.25}});
  if(command.name!=='action.source.edit'||command.edit.kind!=='keys.borrow-root-translation')throw Error('bad command');
  const firstPreview=applyDesktopActionSource(before,{...command,edit:{...command.edit,preview:true}});
  expect(firstPreview.value.rootBorrow?.support).toBe('existing-bilateral-stage-locks-checked-at-native-frames');
  const preview=applyDesktopActionSource(base,{...command,edit:{...command.edit,preview:true}});
  expect(preview.value.rootBorrow).toEqual(firstPreview.value.rootBorrow);
  const applied=applyDesktopActionSource(base,command);
  expect(applied.project.shots).toEqual(base.shots);
});
