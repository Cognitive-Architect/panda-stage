import { randomUUID } from 'node:crypto';
import { expect,it } from 'vitest';
import { ProjectSchema } from '../../src/domain/models/project';
import { LayerMotionService } from '../../src/domain/services/LayerMotionService';
import { LayerService } from '../../src/domain/services/LayerService';
import { editorialView } from '../../src/domain/selectors/editorialClock';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { EditorialReviewClueSchema, EditorialReviewEvidenceSchema } from '../../src/shared/rehearsal-observation-audit';
import { editorialContinuityChoices, editorialContinuityDetailChoices, editorialContinuityEvidence, editorialReviewPosition, locateLiveEditorialReview } from '../../src/shared/rehearsal-editorial-observation';
import { handoffFixture } from '../helpers/propHandoffFixture';

it('compares exact neighboring occurrence hand and prop clocks without claiming contact or listening',()=>{
  const {project,shotId,input}=handoffFixture();
  const layerService=new LayerService(), held=layerService.setParent(project,shotId,input.propId,input.first.actorId,0);
  const sequenceId=randomUUID(),left=randomUUID(),right=randomUUID(),other=randomUUID();
  const cut=frameTimeMs(6);
  const native=ProjectSchema.parse({...held,assets:held.assets.map(row=>({...row,sha256:'a'.repeat(64)})),
    editorialSequences:[{id:sequenceId,name:'three appearances',occurrences:[
      {id:left,shotId,sourceInMs:0,sourceOutMs:cut},
      {id:right,shotId,sourceInMs:cut,sourceOutMs:frameTimeMs(12)},
      {id:other,shotId,sourceInMs:0,sourceOutMs:cut},
    ]}]});
  const local={shotId,takeId:null,actorLayerId:input.first.actorId,boneId:input.first.handId,
    prop:{layerId:input.propId,gripMarkId:input.first.markId}};
  const clue=EditorialReviewClueSchema.parse({occurrenceId:right,frame:6,category:'binding',expectation:'hold across cut',note:'explicit hand and grip',
    continuity:{left:{...local,occurrenceId:left},right:{...local,occurrenceId:right},tolerancePx:100}});
  const view=editorialView(native,sequenceId);
  const choices=editorialContinuityChoices(view,right,6,local.actorLayerId);
  expect(choices.some(row=>row.value.left.occurrenceId===left&&row.value.right.occurrenceId===right&&
    row.value.left.actorLayerId===local.actorLayerId&&row.value.left.boneId===local.boneId)).toBe(true);
  expect(editorialContinuityChoices(view,right,7,local.actorLayerId)).toEqual([]);
  expect(editorialContinuityChoices(view,other,12,local.actorLayerId).every(row=>row.value.left.occurrenceId===right&&
    row.value.right.occurrenceId===other)).toBe(true);
  const seamChoice=choices.find(row=>row.value.left.actorLayerId===local.actorLayerId&&row.value.left.boneId===local.boneId)!;
  const detailChoices=editorialContinuityDetailChoices(view,seamChoice.value,6);
  const gripChoice=detailChoices.props.find(row=>row.left.layerId===local.prop.layerId&&row.left.gripMarkId===local.prop.gripMarkId)!;
  const headChoice=detailChoices.heads.find(row=>row.left===local.boneId)!;
  const targetChoice=detailChoices.targets.find(row=>row.left===local.prop.layerId)!;
  expect(gripChoice.label).toContain('第一握点');
  expect(headChoice.label).toContain('右手');
  expect(targetChoice.right).toBe(local.prop.layerId);
  const guiCommand=EditorialReviewClueSchema.parse({...clue,continuity:{
    left:{...seamChoice.value.left,prop:{...gripChoice.left,expectedOwner:'selected-actor'},
      gaze:{headBoneId:headChoice.left,targetLayerId:targetChoice.left,axisDeg:0}},
    right:{...seamChoice.value.right,prop:{...gripChoice.right,expectedOwner:'unowned'},
      gaze:{headBoneId:headChoice.right,targetLayerId:targetChoice.right,axisDeg:180}},
  }});
  expect(editorialContinuityEvidence(view,guiCommand)).toMatchObject({status:'difference',
    left:{prop:{expectedOwner:'selected-actor'},gaze:{basis:'calibrated-head-axis-not-eye-pixels'}},
    right:{prop:{expectedOwner:'unowned'},gaze:{basis:'calibrated-head-axis-not-eye-pixels'}}});
  expect(editorialContinuityDetailChoices(view,seamChoice.value,7)).toEqual({props:[],heads:[],targets:[]});
  const report=editorialContinuityEvidence(view,clue)!;
  expect(report).toMatchObject({status:'within-tolerance',evidence:'authored-stage-world-seam',leftFrame:5,rightFrame:6,
    left:{occurrenceId:left,frame:5,sourceTimeMs:frameTimeMs(5),prop:{owner:'selected-actor'}},
    right:{occurrenceId:right,frame:6,sourceTimeMs:cut,prop:{owner:'selected-actor'}},
    jointDistancePx:expect.any(Number),propDistancePx:expect.any(Number),gripOffsetDeltaPx:expect.any(Number)});
  expect(EditorialReviewEvidenceSchema.safeParse({...editorialReviewPosition(view,shotId,clue),
    continuity:report,picture:'retained',sound:'retained-not-listened'}).success).toBe(true);
  const detached=layerService.setParentKey(native,shotId,input.propId,cut,null);
  const lost=editorialContinuityEvidence(editorialView(detached,sequenceId),clue)!;
  expect(lost).toMatchObject({status:'difference',left:{prop:{owner:'selected-actor'}},right:{prop:{owner:'unowned'}}});
  const explicit={...clue,continuity:{...clue.continuity!,intentionalJump:{metric:'ownership' as const,reason:'导演明确故意跳切'}}};
  expect(editorialContinuityEvidence(editorialView(detached,sequenceId),explicit)).toMatchObject({
    status:'intentional-jump',differences:[],exempted:{metric:'ownership'},right:{prop:{owner:'unowned'}}});
  const released={...clue,continuity:{...clue.continuity!,right:{...clue.continuity!.right,
    prop:{...local.prop,expectedOwner:'unowned' as const}}}};
  expect(editorialContinuityEvidence(editorialView(detached,sequenceId),released)).toMatchObject({
    status:'within-tolerance',right:{prop:{owner:'unowned',expectedOwner:'unowned'}}});
  const exactRepeat={...explicit,occurrenceId:other,frame:12,continuity:{...explicit.continuity,
    left:{...local,occurrenceId:right},right:{...local,occurrenceId:other},intentionalJump:undefined}};
  expect(editorialContinuityEvidence(editorialView(detached,sequenceId),exactRepeat)).toMatchObject({status:'difference',differences:expect.arrayContaining(['ownership'])});
  const withTightTolerance={...explicit,continuity:{...explicit.continuity,tolerancePx:.00001}};
  const jumped=new LayerMotionService().applyTransform(detached,{shotId,layerId:local.prop.layerId,timeMs:cut,autoKey:true},{x:1500});
  const measured=editorialContinuityEvidence(editorialView(jumped,sequenceId),withTightTolerance)!;
  expect(measured).toMatchObject({status:'difference',differences:expect.arrayContaining(['prop-displacement']),exempted:{metric:'ownership'}});
  const gaze={headBoneId:local.boneId,targetLayerId:local.prop.layerId,axisDeg:0};
  const look={...clue,continuity:{...clue.continuity!,left:{...clue.continuity!.left,gaze},
    right:{...clue.continuity!.right,gaze},gazeToleranceDeg:.001}};
  // This synthetic head-axis calibration is explicitly bound to a fixture bone;
  // neither a measured heading nor a claimed exemption infers eye pixels.
  const heading=editorialContinuityEvidence(view,look)!;
  expect(heading.left?.gaze).toMatchObject({basis:'calibrated-head-axis-not-eye-pixels',headingErrorDeg:expect.any(Number)});
  const reversedLook={...look,continuity:{...look.continuity,right:{...look.continuity.right,gaze:{...gaze,axisDeg:180}}}};
  const reversed=editorialContinuityEvidence(view,reversedLook)!;
  expect(reversed.right?.gaze?.headingErrorDeg).toBeCloseTo(180-heading.right!.gaze!.headingErrorDeg);
  expect(EditorialReviewEvidenceSchema.safeParse({...editorialReviewPosition(view,shotId,clue),
    continuity:reversed,picture:'retained',sound:'not-captured'}).success).toBe(true);
  expect(editorialContinuityEvidence(view,{...look,continuity:{...look.continuity,right:{...look.continuity.right,
    gaze:{...gaze,targetLayerId:randomUUID()}}}})).toMatchObject({status:'unavailable'});
  const live=editorialView(detached,sequenceId);
  expect(locateLiveEditorialReview(live,sequenceId,shotId,{...clue,occurrenceId:left,frame:5,continuity:undefined,
    layerId:local.actorLayerId},null)).toMatchObject({occurrenceId:left,frame:5});
  expect(locateLiveEditorialReview(live,sequenceId,shotId,{...clue,occurrenceId:other,frame:5,continuity:undefined,
    layerId:local.actorLayerId},null)).toBeUndefined();
  const activeId=randomUUID(),replacementId=randomUUID();
  const implicit=ProjectSchema.parse({...live,shotTakes:[{shotId,activeId,takes:[
    {id:activeId,name:'当前',overrides:[]},{id:replacementId,name:'另一演法',overrides:[]}]}]});
  const earlierClue={...clue,occurrenceId:left,frame:5,continuity:undefined,layerId:local.actorLayerId};
  expect(locateLiveEditorialReview(implicit,sequenceId,shotId,earlierClue,null)).toMatchObject({occurrenceId:left});
  expect(locateLiveEditorialReview(implicit,sequenceId,shotId,earlierClue,activeId)).toBeUndefined();
  const seamLocator=editorialContinuityChoices(implicit,right,6,local.actorLayerId).find(row=>row.value.left.boneId===local.boneId)!;
  expect(seamLocator.value.left.takeId).toBe(activeId);
  expect(locateLiveEditorialReview(implicit,sequenceId,shotId,earlierClue,activeId,'effective')).toMatchObject({occurrenceId:left,takeId:activeId});
  expect(locateLiveEditorialReview(implicit,sequenceId,shotId,earlierClue,null,'effective')).toBeUndefined();
  const replaced=ProjectSchema.parse({...implicit,shotTakes:implicit.shotTakes!.map(set=>({...set,activeId:replacementId}))});
  expect(locateLiveEditorialReview(replaced,sequenceId,shotId,earlierClue,activeId,'effective')).toBeUndefined();
  expect(locateLiveEditorialReview(replaced,sequenceId,shotId,earlierClue,null)).toMatchObject({occurrenceId:left});
  const shifted=ProjectSchema.parse({...native,shots:native.shots.map(shot=>({...shot,layers:shot.layers.map(layer=>
    layer.id===input.propId?{...layer,visible:false}:layer)}))});
  expect(editorialContinuityEvidence(editorialView(shifted,sequenceId),clue)).toMatchObject({status:'unavailable'});
  const wrongTake={...clue,continuity:{...clue.continuity!,right:{...clue.continuity!.right,takeId:randomUUID()}}};
  expect(editorialContinuityEvidence(view,wrongTake)).toMatchObject({status:'unavailable'});
  const wrongOccurrence={...clue,continuity:{...clue.continuity!,left:{...clue.continuity!.left,occurrenceId:other}}};
  expect(editorialContinuityEvidence(view,wrongOccurrence)).toMatchObject({status:'unavailable'});
  const wrongGrip={...clue,continuity:{...clue.continuity!,right:{...clue.continuity!.right,prop:{...local.prop,gripMarkId:input.second.markId}}}};
  expect(editorialContinuityEvidence(view,wrongGrip)).toMatchObject({status:'unavailable'});
  const wrongFrame={...clue,frame:7};
  expect(editorialContinuityEvidence(view,wrongFrame)).toMatchObject({status:'unavailable'});
});
