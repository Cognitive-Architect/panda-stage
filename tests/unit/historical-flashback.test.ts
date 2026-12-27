import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { buildBoneFixture, adaptiveCharacterOf } from '../helpers/boneTreeFixtures';
import { IDS } from './domain/testProject';
import { createCharacterPartAnimationClip, ProjectSchema, upsertCharacterSkin, assignCharacterSkinToTargets, resolveCharacterPartVisualSource, evaluateShotAtTime, resolveLayerVisualParts } from '../../src/domain';
import { buildHistoricalFlashbackSource } from '../../src/domain/services/HistoricalFlashbackService';

it('captures the selected old named appearance and exact action frames, independently of the original and unused current skin',()=>{
  const f=buildBoneFixture();
  const actor=adaptiveCharacterOf(f.project,f.characterId);
  const part=actor.parts[0]!, visual=resolveCharacterPartVisualSource(part);
  if(visual.kind!=='image')throw Error('bitmap expected');
  const skinId=randomUUID(), actionId=randomUUID(), eventId=randomUUID();
  const look=upsertCharacterSkin(f.project,actor.id,{id:skinId,name:'旧衣服',partImages:{[part.partId]:{...visual,assetId:IDS.assetChar2}}});
  const posed=assignCharacterSkinToTargets(look,[{shotId:f.shotId,layerId:f.layerId}],skinId).project;
  const source=ProjectSchema.parse({...posed,characters:posed.characters.map(row=>row.id===actor.id?{...row,actions:[{
    id:actionId,name:'见蛇',kind:'layered',tracks:[{partId:part.partId,property:'transform.rotationDeg',keys:[
      {timeMs:0,value:0,interpolationToNext:'linear'},{timeMs:500,value:50,interpolationToNext:'linear'},
      {timeMs:1000,value:100,interpolationToNext:'linear'}]}]}]}:row),
    shots:posed.shots.map(row=>row.id===f.shotId?{...row,timelineEvents:[{id:eventId,type:'character-action',layerId:f.layerId,actionId,startMs:500,endMs:1500}]}:row)});
  const layer = source.shots.find(row => row.id === f.shotId)!.layers.find(row => row.id === f.layerId)!;
  const rig = createCharacterPartAnimationClip(source, f.shotId, f.layerId);
  const joint = rig.adaptiveBasis.parts.find(row => row.target.partId === part.partId)!;
  joint.pivot = { space: 'target-local', x: 15, y: 6 };
  layer.shotMotion = rig;
  const before=JSON.stringify(source);
  const range={seriesId:'s',resourceRecordId:'r',shotId:f.shotId,layerId:f.layerId,eventId,startMs:750,endMs:1250};
  const projected=buildHistoricalFlashbackSource(source,range,'第一集',randomUUID);
  expect(projected.sourceSkinName).toBe('旧衣服');
  expect(projected.durationMs).toBe(500);
  const copy=projected.project;
  expect(copy.shots[0]!.audioClips).toEqual([]);
  expect(copy.shots[0]!.layers).toHaveLength(1);
  expect(copy.shots[0]!.timelineMarkers?.map(row=>row.name).join(' ')).toContain(eventId);
  const selected=adaptiveCharacterOf(copy,actor.id);
  expect(resolveCharacterPartVisualSource(selected.parts[0]!)).toMatchObject({assetId:IDS.assetChar2});
  expect(selected.actions?.[0]).toMatchObject({tracks:[{keys:[{timeMs:0,value:25},{timeMs:250,value:50},{timeMs:500,value:75}]}]});
  const oldShot=source.shots.find(row=>row.id===f.shotId)!;
  const newShot=copy.shots[0]!;
  for(const time of [0,250,458]){
    const oldLayer=evaluateShotAtTime(oldShot,range.startMs+time,source).layers.find(row=>row.id===f.layerId)!;
    const newLayer=evaluateShotAtTime(newShot,time,copy).layers.find(row=>row.id===f.layerId)!;
    const visible = (row: { imageTransform?: unknown; assetId?: string | null }) => [row.imageTransform, row.assetId];
    expect(resolveLayerVisualParts(copy,newShot,newLayer,time).parts.map(visible))
      .toEqual(resolveLayerVisualParts(source,oldShot,oldLayer,range.startMs+time).parts.map(visible));
  }
  expect(JSON.stringify(source)).toBe(before);
  const restored = newShot.layers[0]!.shotMotion!.adaptiveBasis!.parts.find(row => row.target.partId === part.partId)!;
  expect(restored.visualSource).toMatchObject({ kind: 'image', assetId: IDS.assetChar2 });
  expect(restored.pivot).toEqual(joint.pivot);
  rig.tracks.push({ target: joint.target, property: 'transform.offsetX', keys: [
    { timeMs: 500, value: 2, interpolationToNext: 'linear' }, { timeMs: 1000, value: 7, interpolationToNext: 'linear' },
  ] });
  expect(() => buildHistoricalFlashbackSource(source, range, '第一集', randomUUID)).toThrow('叠加');
});

it('rejects a continuous-clock cut that would place a step at a non-grid key instead of snapping 41ms to 42ms',()=>{
  const f=buildBoneFixture(),actor=adaptiveCharacterOf(f.project,f.characterId);
  const part=actor.parts[0]!,actionId=randomUUID(),eventId=randomUUID();
  const source=ProjectSchema.parse({...f.project,characters:f.project.characters.map(row=>row.id===actor.id?{...row,actions:[{
    id:actionId,name:'阶跃旧动作',kind:'layered',tracks:[{partId:part.partId,property:'transform.rotationDeg',keys:[
      {timeMs:0,value:0,interpolationToNext:'step'},{timeMs:42,value:40,interpolationToNext:'linear'},
      {timeMs:83,value:60,interpolationToNext:'linear'},{timeMs:500,value:90,interpolationToNext:'step'},
      {timeMs:1000,value:90,interpolationToNext:'step'}]}]}]}:row),
    shots:f.project.shots.map(row=>row.id===f.shotId?{...row,timelineEvents:[{id:eventId,type:'character-action',layerId:f.layerId,actionId,startMs:42,endMs:1042}]}:row)});
  const range={seriesId:'s',resourceRecordId:'r',shotId:f.shotId,layerId:f.layerId,eventId,startMs:83,endMs:583};
  const oldShot=source.shots.find(row=>row.id===f.shotId)!;
  const matrix=(time:number)=>{
    const layer=evaluateShotAtTime(oldShot,time,source).layers.find(row=>row.id===f.layerId)!;
    return resolveLayerVisualParts(source,oldShot,layer,time).parts.map(row=>row.imageTransform);
  };
  // Formal legacy playback samples 41ms at old Shot t=83, still before
  // the step at 42ms. At t=84 it steps. The receiving grid has no key at
  // 1ms, so it must refuse rather than borrow the t=84 posture at zero.
  expect(matrix(83)).not.toEqual(matrix(84));
  expect(()=>buildHistoricalFlashbackSource(source,range,'第一集',randomUUID)).toThrow('非帧网格关键帧');
  const bad=ProjectSchema.parse({...source,shots:source.shots.map(row=>({...row,timelineEvents:row.timelineEvents.map(event=>
    event.id===eventId?{...event,startMs:41}:event)}))});
  expect(()=>buildHistoricalFlashbackSource(bad,range,'第一集',randomUUID)).toThrow('帧网格');
});


it('ignores expired half-open mouth poses but preserves overlap, persistent point state and actual skin switches',()=>{
  const f=buildBoneFixture(), actor=adaptiveCharacterOf(f.project,f.characterId);
  const part=actor.parts[0]!, visual=resolveCharacterPartVisualSource(part);
  if(visual.kind!=='image')throw Error('bitmap expected');
  const actionId=randomUUID(), eventId=randomUUID(), skinId=randomUUID(), poseId=randomUUID();
  const skin=upsertCharacterSkin(f.project, actor.id, {id:skinId,name:'旧衣服',partImages:{[part.partId]:{...visual,assetId:IDS.assetChar2}}});
  const source=ProjectSchema.parse({...skin,characters:skin.characters.map(row=>row.id===actor.id?{...row,
    mouthPoseSet:{driveMode:'mouth-poses',restPoseId:poseId,poses:[{id:poseId,name:'静止',source:{kind:'image',assetId:IDS.assetChar},target:{kind:'mouth',partId:part.partId}}],
      analyzerMapping:{rest:poseId,open:poseId,round:poseId,wide:poseId,closed:poseId}},
    actions:[{id:actionId,name:'见蛇',kind:'layered',tracks:[{partId:part.partId,property:'transform.rotationDeg',
      keys:[{timeMs:0,value:0,interpolationToNext:'linear'},{timeMs:1000,value:100,interpolationToNext:'linear'}]}]}]}:row),
    shots:skin.shots.map(row=>row.id===f.shotId?{...row,timelineEvents:[
      {id:eventId,type:'character-action',layerId:f.layerId,actionId,startMs:500,endMs:1500},
      {id:randomUUID(),type:'character-skin',layerId:f.layerId,skinId,startMs:500,endMs:500}]}:row)});
  const range={seriesId:'s',resourceRecordId:'r',shotId:f.shotId,layerId:f.layerId,eventId,startMs:750,endMs:1250};
  const extra=(event: import('../../src/domain/models/timeline-event').TimelineEvent)=>ProjectSchema.parse({...source,shots:source.shots.map(row=>row.id===f.shotId?{...row,timelineEvents:[...row.timelineEvents,event]}:row)});
  const mouth={id:randomUUID(),type:'mouth-pose' as const,layerId:f.layerId,poseId,origin:'manual' as const,startMs:0,endMs:250};
  for(const endMs of [250,750]){
    const original=extra({...mouth,endMs});
    const before=JSON.stringify(original);
    const projected=buildHistoricalFlashbackSource(original,range,'第一集',randomUUID);
    expect(projected.sourceSkinName).toBe('旧衣服');
    expect(projected.project.shots[0]!.timelineEvents).toEqual([expect.objectContaining({type:'character-action',startMs:0,endMs:500})]);
    expect(JSON.stringify(original)).toBe(before);
  }
  const reject=(event: Parameters<typeof extra>[0])=>expect(()=>buildHistoricalFlashbackSource(extra(event),range,'第一集',randomUUID)).toThrow('叠加');
  reject({...mouth,endMs:792});
  reject({...mouth,startMs:750,endMs:792});
  const shake={id:randomUUID(),type:'shake' as const,layerId:f.layerId,startMs:250,endMs:500,amplitudeX:2,amplitudeY:2,frequencyHz:1};
  expect(buildHistoricalFlashbackSource(extra(shake),range,'第一集',randomUUID).durationMs).toBe(500);
  reject({...shake,endMs:750});
  reject({id:randomUUID(),type:'move',layerId:f.layerId,startMs:0,endMs:250,from:{x:0,y:0},to:{x:50,y:50},easing:'linear'});
  // A zero-duration point cue holds its state and must not be considered expired.
  reject({id:randomUUID(),type:'mouth-cue',layerId:f.layerId,state:'open',startMs:250,endMs:250});
  reject({id:randomUUID(),type:'character-skin',layerId:f.layerId,skinId:null,startMs:1000,endMs:1000});
});
