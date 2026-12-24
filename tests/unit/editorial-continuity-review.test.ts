import { randomUUID } from 'node:crypto';
import { expect,it } from 'vitest';
import { ProjectSchema } from '../../src/domain/models/project';
import { LayerService } from '../../src/domain/services/LayerService';
import { editorialView } from '../../src/domain/selectors/editorialClock';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { EditorialReviewClueSchema, EditorialReviewEvidenceSchema } from '../../src/shared/rehearsal-observation-audit';
import { editorialContinuityEvidence, editorialReviewPosition } from '../../src/shared/rehearsal-editorial-observation';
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
