import { CharacterService, ProjectSchema, frameTimeMs, type LayeredCharacterAction } from '../../src/domain';
import { CharacterEndEffectorLockService } from '../../src/domain/services/CharacterEndEffectorLockService';
import { duplicateCharacterActionForInstance } from '../../src/domain/services/CharacterActionCopyService';
import { upsertCharacterActionEvent } from '../../src/domain/services/CharacterActionEventService';
import { adaptiveCharacterOf, buildLegPairFixture, LEG_PAIR_BONE_IDS as ids, withBones } from './boneTreeFixtures';

export function arsenalRootBorrowFixture() {
  const f = buildLegPairFixture(), duration = frameTimeMs(12);
  const targetAction: LayeredCharacterAction = { id: crypto.randomUUID(), name: '原表演', kind:'layered', tracks:[{
    partId:f.partIds[0]!, property:'transform.rotationDeg', keys:[{timeMs:0,value:0,interpolationToNext:'linear'},
      {timeMs:duration,value:3,interpolationToNext:'linear'}]}] };
  const semantic = withBones(f.project,f.characterId,adaptiveCharacterOf(f.project,f.characterId).bones!.map(bone =>
    bone.id===ids.pelvis?{...bone,semanticSlot:'hips'}:bone.id===ids.leftFoot?{...bone,semanticSlot:'foot.L'}:
      bone.id===ids.rightFoot?{...bone,semanticSlot:'foot.R'}:bone));
  const withAction = ProjectSchema.parse({...semantic,characters:semantic.characters.map(row=>row.id===f.characterId?{...row,actions:[targetAction]}:row)});
  const taller = new CharacterService().createAdaptiveParts(withAction,{ name:'另一位演员',parts:adaptiveCharacterOf(withAction,f.characterId).parts.map(part=>({...part,partId:crypto.randomUUID(), restTransform:{...part.restTransform, a:1.2,d:1.2,tx:part.restTransform.tx*1.2,ty:part.restTransform.ty*1.2}})) });
  const sourceId = taller.characters.at(-1)!.id, sourceBoneId = crypto.randomUUID();
  const donorRig = withBones(taller,sourceId,[{id:sourceBoneId,parentBoneId:null,semanticSlot:'hips',restLocal:{x:0,y:0,rotationDeg:0},length:150}]);
  const donorAction: LayeredCharacterAction = {id:crypto.randomUUID(),name:'根位移往返',kind:'layered',tracks:[],boneTracks:[{boneId:sourceBoneId,
    property:'transform.offsetY',keys:[{timeMs:0,value:5,interpolationToNext:'linear'},{timeMs:frameTimeMs(6),value:25,interpolationToNext:'linear'},
      {timeMs:duration,value:5,interpolationToNext:'linear'}]}]};
  const authored = ProjectSchema.parse({...donorRig,characters:donorRig.characters.map(row=>row.id===sourceId?{...row,actions:[donorAction]}:row)});
  const placed = upsertCharacterActionEvent(authored,f.shotId,f.layerId,{actionId:targetAction.id,startMs:0,endMs:duration});
  const eventId = placed.shots[0]!.timelineEvents.at(-1)!.id, address={shotId:f.shotId,layerId:f.layerId,eventId};
  const duplicated = duplicateCharacterActionForInstance(placed,address);
  const service = new CharacterEndEffectorLockService();
  const one = service.pinFromCurrentPose(duplicated.project,{shotId:f.shotId,layerId:f.layerId,timeMs:0},{boneId:ids.leftFoot,space:'stage'});
  const two = service.pinFromCurrentPose(one.project,{shotId:f.shotId,layerId:f.layerId,timeMs:0},{boneId:ids.rightFoot,space:'stage'});
  return { f, duration, targetAction, donorAction, sourceId, one, two, duplicated, address };
}
