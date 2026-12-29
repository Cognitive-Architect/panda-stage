import { randomUUID,hash } from 'node:crypto';
import { expect,it } from 'vitest';
import { buildProject,IDS } from '../unit/domain/testProject';
import { ProjectSchema,type Project } from '../../src/domain';
import { AudioClipService } from '../../src/domain/services/AudioClipService';
import { setEffectMarker, followEffectCues } from '../../src/domain/services/EffectCueService';
import { planEventSound } from '../../src/domain/services/EventSoundService';
import { planSoundMix, removeSoundMarker } from '../../src/domain/services/ShotSoundMixService';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';

function fixture() {
  const base=buildProject();
  const assets=['瓷碗','手修撞击','环境','木碗','铜碗'].map(name=>({name,id:randomUUID(),kind:'audio' as const,
    sha256:hash('sha256',name),durationMs:6000,relativePath:'assets/'+name+'.wav',mimeType:'audio/wav'}));
  let project=ProjectSchema.parse({...base,assets:[...base.assets,...assets],
    shots:base.shots.map((s,i)=>i?s:{...s,durationMs:6500,audioClips:[],dialogues:[]})});
  const shotId=project.shots[0]!.id, marker=setEffectMarker(project,shotId,{name:'碗碰桌',timeMs:3000});
  const target={kind:'marker' as const,id:marker.marker.id};
  project=marker.project;
  const source=(i:number)=>({assetId:assets[i]!.id,version:assets[i]!.sha256,range:{startMs:100,endMs:2100},sourceMs:600});
  const ids:string[]=[];
  for(const mode of ['follow','fixed','relative'] as const) {
    const row=planEventSound(project,shotId,{...source(0),mode,target,offsetMs:mode==='relative'?83:0});
    ids.push(row.receipt.clipId);project=row.project;
  }
  project=new AudioClipService().createMany(project,shotId,[{assetId:assets[1]!.id,role:'sfx',startMs:3500,endMs:4000,offsetMs:100,volume:0.72},
    {assetId:assets[2]!.id,role:'bgm',startMs:0,endMs:6000,volume:0.4}]);
  return {project,shotId,target,ids,source};
}
const starts=(p:Project)=>p.shots[0]!.audioClips.map(c=>c.startMs);

it('follows the exact driver, leaves fixed and authored clips alone, and only reconnects explicitly',()=>{
  const {project,shotId,target,ids}=fixture();
  const moved=followEffectCues(project,setEffectMarker(project,shotId,{id:target.id,name:'碗碰桌',timeMs:2700}).project);
  expect(starts(moved)).toEqual([2200,2500,2283,3500,0]);
  const removed=removeSoundMarker(moved,shotId,target.id);
  const next=setEffectMarker(removed,shotId,{name:'碗碰桌',timeMs:3100});
  const opened=ProjectSchema.parse(JSON.parse(JSON.stringify(next.project)));
  expect(starts(opened)).toEqual(starts(moved));
  const lost=opened.shots[0]!.audioClips[2]!.missingSoundEvent;
  expect(lost).toMatchObject({driverId:target.id,offsetMs:83});
  const clipId=ids[2]!;
  const mix=planSoundMix(opened,shotId,{a:[{clipId,timing:{driver:{kind:'marker',id:next.marker.id},mode:'relative',offsetMs:83}}],
    b:[],pick:[{clipId,take:'a'}]});
  expect(starts(mix.project)).toEqual([2200,2500,2683,3500,0]);
  expect(mix.project.shots[0]!.audioClips[2]!.missingSoundEvent).toBeUndefined();
  expect(mix.project.shots[0]!.effectCues?.[0]?.driver.id).toBe(next.marker.id);
});

it('monitors isolated takes, commits a cross-take choice once and preserves other clips and revisions',()=>{
  const {project,shotId,ids,source}=fixture();
  const a=ids[0]!,b=ids[2]!;
  const plan=planSoundMix(project,shotId,{a:[{clipId:a,source:source(3)}],b:[{clipId:b,source:source(4)}],
    pick:[{clipId:a,take:'a'},{clipId:b,take:'b'}],solo:'sfx',mute:[a]});
  const before=project.shots[0]!.audioClips;
  const monitored=plan.audition.variants.at(-1)!.project.shots[0]!.audioClips;
  expect(monitored.map(c=>!!c.muted)).toEqual([true,false,false,false,true]);
  const after=plan.project.shots[0]!.audioClips;
  expect(after.map(c=>c.assetId)).toEqual([source(3).assetId,before[1]!.assetId,source(4).assetId,before[3]!.assetId,before[4]!.assetId]);
  expect(after.map(c=>!!c.muted)).toEqual([false,false,false,false,false]);
  expect(after.slice(3)).toEqual(before.slice(3));
  expect(plan.project.shots[0]!.effectCues).toEqual(project.shots[0]!.effectCues);
  editorProjectStore.open('P:/sound',project);
  try {
    editorProjectStore.editProject(()=>plan.project,'整组采用声案');
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()?.project.shots[0]!.audioClips).toEqual(before);
    expect(editorProjectStore.redo()).toBe(true);
    const opened=ProjectSchema.parse(JSON.parse(JSON.stringify(editorProjectStore.getSnapshot()?.project)));
    expect(opened.shots[0]!.audioClips).toEqual(after);
  } finally {editorProjectStore.clear();}
});

it('loses a deleted motion without moving a cue and ignores a broken unselected alternative on adoption',()=>{
  const f=fixture(),id=randomUUID();
  const withMove=ProjectSchema.parse({...f.project,shots:f.project.shots.map(shot=>shot.id!==f.shotId?shot:{...shot,
    timelineEvents:[...shot.timelineEvents,{id,type:'move',layerId:IDS.layerChar,startMs:2500,endMs:3000,
      from:{x:620,y:600},to:{x:650,y:600},easing:'linear'}]})});
  const target={kind:'event' as const,id,edge:'start' as const},clipId=f.ids[2]!;
  const request={a:[{clipId,timing:{driver:target,mode:'relative' as const,offsetMs:83}}],
    b:[{clipId,source:{...f.source(1),version:'f'.repeat(64)}}],pick:[{clipId,take:'a' as const}]};
  expect(()=>planSoundMix(withMove,f.shotId,request)).toThrow(/版本/);
  const adopted=planSoundMix(withMove,f.shotId,request,false);
  expect(adopted.receipts[0]?.impactMs).toBe(2583);
  const lost=ProjectSchema.parse({...adopted.project,shots:adopted.project.shots.map(shot=>({...shot,
    timelineEvents:shot.timelineEvents.filter(row=>row.id!==id)}))});
  expect(lost.shots[0]?.audioClips[2]).toMatchObject({startMs:2083,endMs:4083,missingSoundEvent:{driverId:id,offsetMs:83}});
});
