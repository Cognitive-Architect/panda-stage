import { useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';
import { effectDrivers } from '../../../domain/services/EffectCueService';
import { recordingPermission } from '../../../domain/models/eventSound';
import type { Shot } from '../../../domain/models';
import type { ShotSoundMix, SoundChoice } from '../../../domain/models/shotSoundMix';
import { GenesisScriptContext } from '../shots/GenesisScriptContext';
import { removeEventMarker, stageEventSound } from '../../shell/desktopEventSound';
import { Button } from '../../ui';
import './recording-finder.css';

type Side='a'|'b';
const empty=():ShotSoundMix=>({a:[],b:[],pick:[]});
const flip=(items:string[],id:string)=>items.includes(id)?items.filter(row=>row!==id):[...items,id];

export function ShotSoundMixer({snapshot}:{snapshot:EditorProjectSnapshot}) {
  const shotId=useSyncExternalStore(shotStore.subscribe,shotStore.getCurrentShotId,shotStore.getCurrentShotId);
  const shot=snapshot.project.shots.find(row=>row.id===shotId);
  if (!shot?.audioClips.length) return null;
  return <Mixer key={shot.id+':'+snapshot.revision} snapshot={snapshot} shot={shot}/>;
}

function Mixer({snapshot,shot}:{snapshot:EditorProjectSnapshot;shot:Shot}) {
  const actions=useContext(GenesisScriptContext);
  const [mix,setMix]=useState<ShotSoundMix>(empty);
  const [side,setSide]=useState<Side>('a');
  const [clipId,setClipId]=useState(shot.audioClips.find(row=>row.role==='sfx')?.id??shot.audioClips[0]!.id);
  const [busy,setBusy]=useState(false);
  const [notice,setNotice]=useState('');
  const active=useRef(0);
  useEffect(()=>()=>{active.current++;},[]);
  if(!actions) return null;
  const clip=shot.audioClips.find(row=>row.id===clipId)!;
  const assets=snapshot.project.assets.filter(row=>row.kind==='audio' && row.durationMs && row.sha256 &&
    recordingPermission(snapshot.project,row)!=='restricted');
  const cue=shot.effectCues?.find(row=>row.audioClipIds.includes(clip.id));
  const lost=clip.missingSoundEvent;
  const ownOffset=clip.startMs+(clip.syncPointSourceMs??clip.offsetMs)-clip.offsetMs-(cue?.lastDriverMs??0);
  const authored=cue?{driver:cue.driver,offsetMs:ownOffset,
    mode:cue.lockedAudioClipIds?.includes(clipId)?'fixed' as const:ownOffset?'relative' as const:'follow' as const}:undefined;
  const markers=effectDrivers(shot).filter(row=>row.driver.kind!=='audio');
  const selected=mix[side].find(row=>row.clipId===clipId);
  const timing=selected?.timing??authored;
  const source=selected?.source;
  const duration=clip.endMs-clip.startMs;
  const original=snapshot.project.assets.find(row=>row.id===clip.assetId);
  const environment=mix.environment??shot.audioClips.filter(row=>row.role==='bgm').map(row=>row.id);
  const focus=mix.focus??timing?.driver;
  const currentEvent=markers.find(row=>JSON.stringify(row.driver)===JSON.stringify(focus));
  const marker=currentEvent?.driver.kind==='marker'?shot.timelineMarkers?.find(row=>row.id===currentEvent.driver.id):undefined;
  const clear=()=>{active.current++;setMix(empty());setNotice('');setBusy(false);};
  const change=(patch:Partial<SoundChoice>)=>{
    const candidate={...selected,...patch,clipId};
    const edits=mix[side].filter(row=>row.clipId!==clipId);
    const pick=mix.pick.filter(row=>row.clipId!==clipId);
    if(candidate.source||candidate.timing||candidate.volume!==undefined) {
      edits.push(candidate);
      pick.push({clipId,take:side});
    }
    setMix({...mix,[side]:edits,pick});
    setNotice('');
  };
  const audition=async(apply:boolean,initial:ShotSoundMix['initial'])=>{
    const token=active.current;
    setBusy(true);setNotice('');
    try {
      await stageEventSound(snapshot,shot.id,{...mix,focus,initial},apply,actions.preview,()=>active.current===token);
    } catch(error) {if(token===active.current)setNotice(error instanceof Error?error.message:'试音未完成。');}
    finally {if(token===active.current)setBusy(false);}
  };
  const editable=clip.role!=='dialogue'&&!shot.dialogues.some(line=>line.audioClipId===clipId);
  const edits=[...new Set([...mix.a,...mix.b].map(row=>row.clipId))];
  return <details className="recording-finder" onToggle={e=>{if(e.target===e.currentTarget&&!e.currentTarget.open)clear();}}>
    <summary>同镜声案</summary>
    <div>
      <select aria-label="试听事件" value={JSON.stringify(focus)??''} disabled={busy}
        onChange={e=>setMix({...mix,focus:markers.find(row=>JSON.stringify(row.driver)===e.target.value)?.driver})}>
        <option value="">按所选声音</option>
        {markers.map(row=><option key={JSON.stringify(row.driver)} value={JSON.stringify(row.driver)}>
          {row.label} · {row.timeMs} ms
        </option>)}
      </select>
      <select aria-label="分轨监听" disabled={busy} value={mix.solo??''}
        onChange={e=>setMix({...mix,solo:(e.target.value||undefined) as ShotSoundMix['solo']})}>
        <option value="">全部声音</option><option value="environment">独听环境</option>
        <option value="dialogue">独听对白</option><option value="sfx">独听音效</option>
        <option value="bgm">独听配乐轨</option>
      </select>
    </div>
    <div>
      <select aria-label="试音片段" value={clipId} disabled={busy} onChange={e=>{setClipId(e.target.value);setNotice('');}}>
        {shot.audioClips.map(row=><option key={row.id} value={row.id}>
          {row.name} · {row.startMs} ms{row.missingSoundEvent?' · 待重绑':''}
        </option>)}
      </select>
      <label><input type="checkbox" checked={mix.mute?.includes(clipId)??false} disabled={busy}
        onChange={()=>setMix({...mix,mute:flip(mix.mute??[],clipId)})}/>临时静音</label>
      {editable&&<label><input type="checkbox" checked={environment.includes(clipId)} disabled={busy}
        onChange={()=>setMix({...mix,environment:flip(environment,clipId)})}/>环境声</label>}
    </div>
    {editable&&<>
      <div>
        {(['a','b'] as const).map(key=><Button key={key} aria-pressed={side===key} disabled={busy}
          variant={side===key?undefined:'secondary'} onClick={()=>setSide(key)}>{key==='a'?'改甲案':'改乙案'}</Button>)}
        <select aria-label="候选原声" disabled={busy} value={source?.assetId??''} onChange={e=>{
          const asset=assets.find(row=>row.id===e.target.value);
          if(asset?.kind!=='audio'||!asset.durationMs||!asset.sha256){change({source:undefined});return;}
          const length=Math.min(duration,asset.durationMs);
          const start=clip.offsetMs+length<=asset.durationMs?clip.offsetMs:0;
          const lead=Math.max(0,Math.min(length-1,(clip.syncPointSourceMs??clip.offsetMs)-clip.offsetMs));
          change({source:{assetId:asset.id,version:asset.sha256,sourceMs:start+lead,range:{startMs:start,endMs:start+length}}});
        }}>
          <option value="">保留原声 · {original?.name}</option>
          {assets.map(a=><option key={a.id} value={a.id}>{a.name} · {a.sha256?.slice(0,7)}</option>)}
        </select>
      </div>
      {source&&<div>
        <label>从 <input aria-label="换声起点" type="number" value={source.range.startMs} disabled={busy}
          onChange={e=>change({source:{...source,range:{...source.range,startMs:Number(e.target.value)}}})}/></label>
        <label>到 <input aria-label="换声终点" type="number" value={source.range.endMs} disabled={busy}
          onChange={e=>change({source:{...source,range:{...source.range,endMs:Number(e.target.value)}}})}/></label>
        <label>响点 <input aria-label="换声响点" type="number" value={source.sourceMs} disabled={busy}
          onChange={e=>change({source:{...source,sourceMs:Number(e.target.value)}})}/> ms</label>
      </div>}
      {lost&&<small>待重绑 · 上次事件 {lost.lastDriverMs} ms · 错开 {lost.offsetMs} ms</small>}
      <div>
        <select aria-label="关联画面事件" value={JSON.stringify(timing?.driver)??''} disabled={busy} onChange={e=>{
          const driver=markers.find(row=>JSON.stringify(row.driver)===e.target.value)?.driver;
          const offsetMs=lost?.offsetMs??timing?.offsetMs??0;
          change({timing:driver?{driver,offsetMs,mode:lost?.fixed?'fixed':offsetMs?'relative':'follow'}:undefined});
        }}>
          <option value="">{cue?'恢复原关联':lost?'待重绑':'手动加入'}</option>
          {markers.map(row=><option key={JSON.stringify(row.driver)} value={JSON.stringify(row.driver)}>
            {row.label} · {row.timeMs} ms
          </option>)}
        </select>
        {timing&&<>
          <select aria-label="跟随方式" value={timing.mode} disabled={busy}
            onChange={e=>change({timing:{...timing,mode:e.target.value as typeof timing.mode}})}>
            <option value="follow">跟随事件</option><option value="fixed">固定时间</option><option value="relative">保留偏移</option>
          </select>
          {timing.mode==='relative'&&<label>错开 <input type="number" value={timing.offsetMs} aria-label="声案相对偏移" disabled={busy}
            onChange={e=>change({timing:{...timing,offsetMs:Number(e.target.value)}})}/> ms</label>}
        </>}
        <label>音量 <input aria-label="声案音量" type="number" min="0" max="200" disabled={busy}
          value={Math.round((selected?.volume??clip.volume)*100)} onChange={e=>change({volume:Number(e.target.value)/100})}/>%</label>
      </div>
    </>}
    {edits.map(id=><label key={id}>{shot.audioClips.find(row=>row.id===id)?.name} ·
      <select disabled={busy} aria-label={'拼选 '+shot.audioClips.find(row=>row.id===id)?.name}
        value={mix.pick.find(row=>row.clipId===id)?.take??''} onChange={e=>{
          const pick=mix.pick.filter(row=>row.clipId!==id);
          if(e.target.value)pick.push({clipId:id,take:e.target.value as Side});
          setMix({...mix,pick});
        }}>
        <option value="">保留原轨</option>
        {mix.a.some(row=>row.clipId===id)&&<option value="a">取甲</option>}
        {mix.b.some(row=>row.clipId===id)&&<option value="b">取乙</option>}
      </select>
    </label>)}
    <div>
      <Button variant="secondary" disabled={busy} onClick={()=>void audition(false,'mix')}>声案循环</Button>
      <Button variant="secondary" disabled={busy} onClick={clear}>取消拼选</Button>
      <Button disabled={busy||!mix.pick.length} onClick={()=>void audition(true,'mix')}>整组采用</Button>
    </div>
    {marker&&!marker.footContact&&!marker.comicInstance&&<details>
      <summary>标记 · {marker.name}</summary>
      <Button disabled={busy} variant="secondary" onClick={()=>{
        try {removeEventMarker(snapshot,shot.id,marker.id);}
        catch(e){setNotice(e instanceof Error?e.message:'无法移除标记。');}
      }}>移除标记，保留声音</Button>
    </details>}
    {notice&&<small role="alert">{notice}</small>}
  </details>;
}
