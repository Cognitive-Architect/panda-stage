import type { AudioClip, Project, Shot } from '../models';
import { effectDriverTime, type EffectDriver } from '../models/effectCue';
import { ShotSoundMixSchema, type ShotSoundMix, type SoundChoice } from '../models/shotSoundMix';
import { assertShotEditable } from '../models/shotFinal';
import { validateProjectEdit } from '../editor-project-edit';
import { bindEffectCue, setEffectCueAudioTiming } from './EffectCueService';
import { requireRecording } from './EventSoundService';
import type { OccurrenceSoundAuditionPlan } from './EditorialCueRetimeService';

function currentShot(project:Project,shotId:string) {
  const shot=project.shots.find(row=>row.id===shotId);
  if (!shot) throw Error('找不到指定镜头。');
  return shot;
}
function changeShot(project:Project,shot:Shot):Project {
  return validateProjectEdit(project,{...project,shots:project.shots.map(row=>row.id===shot.id?shot:row)});
}

export function removeSoundMarker(project:Project,shotId:string,markerId:string) {
  assertShotEditable(project,shotId);
  const shot=currentShot(project,shotId);
  const marker=shot.timelineMarkers?.find(row=>row.id===markerId);
  if (!marker || marker.footContact || marker.comicInstance) throw Error('请选择普通时间标记。');
  const affectsPicture=shot.effectCues?.some(cue=>cue.driver.kind==='marker'&&cue.driver.id===markerId&&
    (cue.layerIds.length||cue.eventIds.length||cue.cameraKeyTimes?.length||cue.parentKeys?.length||cue.dialogueIds?.length));
  if (affectsPicture) throw Error('此标记还控制画面或对白，请先核对相应关联。');
  return changeShot(project,{...shot,timelineMarkers:shot.timelineMarkers?.filter(row=>row.id!==markerId)});
}

function sameDriver(a:EffectDriver,b:EffectDriver) {
  return a.kind===b.kind && a.id===b.id && (!('edge' in a) || ('edge' in b && a.edge===b.edge));
}
const impact=(clip:AudioClip)=>clip.startMs+(clip.syncPointSourceMs??clip.offsetMs)-clip.offsetMs;

function chooseSound(project:Project,shotId:string,edit:SoundChoice) {
  const {clipId,source,timing,volume}=edit;
  const shot=currentShot(project,shotId);
  const clip=shot.audioClips.find(row=>row.id===clipId);
  if (!clip||clip.role==='dialogue'||shot.dialogues.some(line=>line.audioClipId===clipId))
    throw Error('请选择本镜独立声音。对白可在监听中单独听。');
  const owner=shot.effectCues?.find(cue=>cue.audioClipIds.includes(clipId));
  const next={...clip};
  if (volume!==undefined) next.volume=volume;
  let at=impact(clip);
  if (source) {
    const {range,version,sourceMs,assetId}=source;
    const asset=requireRecording(project,assetId,version);
    if (sourceMs<range.startMs||sourceMs>=range.endMs||range.endMs>asset.durationMs!)
      throw Error('响点超出新录音选段。');
    next.assetId=assetId;
    next.offsetMs=range.startMs;
    next.syncPointSourceMs=sourceMs;
  }
  if (timing) {
    const event=effectDriverTime(shot,timing.driver);
    if (event===undefined) throw Error('画面事件已失联，请重新指定。');
    if (timing.mode!=='fixed') at=event+(timing.mode==='relative'?timing.offsetMs:0);
    next.syncPointSourceMs??=next.offsetMs;
  }
  const duration=source?source.range.endMs-source.range.startMs:clip.endMs-clip.startMs;
  next.startMs=at-((next.syncPointSourceMs??next.offsetMs)-next.offsetMs);
  next.endMs=next.startMs+duration;
  if (next.startMs<0||next.endMs>shot.durationMs) throw Error('该段的前奏或余音超出本镜，请调整选段。');
  if (shot.effectCues?.some(cue=>cue.driver.kind==='audio' && cue.driver.id===clipId &&
      (cue.driver.edge==='start'?next.startMs!==clip.startMs:next.endMs!==clip.endMs)))
    throw Error('这段声音还驱动画面，请保留它的触发时刻。');
  if (timing&&!source) {
    const original=project.assets.find(row=>row.id===next.assetId);
    requireRecording(project,next.assetId,original?.sha256??'');
  }
  const same=timing&&owner&&sameDriver(timing.driver,owner.driver);
  let result=changeShot(project,{...shot,audioClips:shot.audioClips.map(row=>row.id===clipId?next:row)});
  if (!timing) return result;
  const driver=timing.driver, fixed=timing.mode==='fixed';
  const offsetMs=at-effectDriverTime(shot,driver)!;
  const sync={clipId,offsetMs};
  if (same && owner) {
    result=setEffectCueAudioTiming(result,shotId,owner.id,clipId,fixed?'lock':'follow');
    const revised=currentShot(result,shotId);
    return changeShot(result,{...revised,effectCues:revised.effectCues?.map(cue=>cue.id!==owner.id?cue:{
      ...cue,audioSyncOffsets:[...(cue.audioSyncOffsets??[]).filter(row=>row.clipId!==clipId),sync],
    })});
  }
  if (owner) result=setEffectCueAudioTiming(result,shotId,owner.id,clipId,'detach');
  return bindEffectCue(result,shotId,{name:clip.name,driver,layerIds:[],eventIds:[],audioClipIds:[clipId],
    ...(fixed?{lockedAudioClipIds:[clipId]}:{}),audioSyncOffsets:[sync]}).project;
}

function monitor(project:Project,shotId:string,input:ShotSoundMix) {
  if (!input.solo&&!input.mute?.length) return project;
  const shot=currentShot(project,shotId);
  const audioClips=shot.audioClips.map(row=>{
    const environment=input.environment?.includes(row.id)??row.role==='bgm';
    const included=!input.solo || (input.solo==='environment'?environment:
      input.solo==='sfx'?row.role==='sfx'&&!environment:row.role===input.solo);
    return included&&!input.mute?.includes(row.id)?row:{...row,muted:true as const};
  });
  return {...project,shots:project.shots.map(row=>row.id!==shotId?row:{...shot,audioClips})};
}

export function planSoundMix(project:Project,shotId:string,raw:ShotSoundMix,reviewAll=true) {
  assertShotEditable(project,shotId);
  const input=ShotSoundMixSchema.parse(raw);
  const shot=currentShot(project,shotId);
  const selected=input.pick.map(({clipId,take})=>{
    const change=input[take].find(row=>row.clipId===clipId);
    if (!change) throw Error('选用的声案里没有这段改动。');
    return change;
  });
  const compose=(edits:SoundChoice[])=>edits.reduce((base,row)=>chooseSound(base,shotId,row),project);
  const mixed=compose(selected);
  const versions=[{id:'original',label:'原混音',project},
    ...(reviewAll ? [{id:'a',label:'甲',project:compose(input.a)},{id:'b',label:'乙',project:compose(input.b)}]:[]),
    {id:'mix',label:'拼选',project:mixed}];
  const sounds=new Set<string>();
  const edits=reviewAll?[...input.a,...input.b]:selected;
  const affected=new Set(edits.map(row=>row.clipId));
  const focus=input.focus&&effectDriverTime(shot,input.focus);
  if (input.focus&&focus===undefined) throw Error('试听事件已失联。');
  const bounds:number[]=focus===undefined?[]:[focus];
  for (const variant of versions) for(const clip of currentShot(variant.project,shotId).audioClips) {
    if(!affected.has(clip.id)) continue;
    if (variant.id!=='original' && edits.some(row=>row.source?.assetId===clip.assetId ||
        (row.clipId===clip.id && row.timing&& !row.source))) sounds.add(clip.assetId);
    if (focus===undefined||Math.abs(impact(clip)-focus)<=1500) bounds.push(clip.startMs,clip.endMs);
  }
  const startMs=Math.max(0,(bounds.length?Math.min(...bounds):0)-500);
  const endMs=Math.min(shot.durationMs,(bounds.length?Math.max(...bounds):shot.durationMs)+500);
  const audition:OccurrenceSoundAuditionPlan={kind:'shot-audio',window:{startMs,endMs},initialTakeId:input.initial??'mix',
    reason:'同镜声案',variants:versions.map(row=>({...row,project:monitor(row.project,shotId,input)}))};
  const result=currentShot(mixed,shotId);
  const receipts=selected.map(({clipId})=>{
    const clip=result.audioClips.find(c=>c.id===clipId)!;
    const cue=result.effectCues?.find(row=>row.audioClipIds.includes(clipId));
    return {clipId,assetId:clip.assetId,startMs:clip.startMs,endMs:clip.endMs,impactMs:impact(clip),
      sourceMs:clip.syncPointSourceMs,driver:cue?.driver,offsetMs:cue?impact(clip)-cue.lastDriverMs:undefined,
      fixed:cue?.lockedAudioClipIds?.includes(clipId)??false};
  });
  return {project:mixed,audition,verify:[...sounds],receipts};
}
