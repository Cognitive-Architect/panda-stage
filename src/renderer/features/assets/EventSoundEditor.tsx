import { type DragEvent, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { effectDrivers } from '../../../domain/services/EffectCueService';
import { recordingPermission, type EventSound } from '../../../domain/services/EventSoundService';
import { findAudioWindow } from '../../../shared/audio-recording-window';
import { GenesisScriptContext } from '../shots/GenesisScriptContext';
import { stageEventSound } from '../../shell/desktopEventSound';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';
import { timelineUiStore } from '../timeline/timelineUiStore';
import { beginTrialDrag, type TrialDestination } from './arsenalDrag';
import { AssetAudioPreview } from './AssetAudioPreview';
import { readRecording } from './recordingSearch';
import { Button } from '../../ui';
import './recording-finder.css';

function waveform(pcm: Float32Array, start: number, end: number) {
  const step = (end-start)*24/200;
  let path='';
  for (let i=0;i<200;i++) {
    let peak=0;
    for (let p=Math.floor(start*24+i*step); p<Math.min(pcm.length,start*24+(i+1)*step); p++) peak=Math.max(peak,Math.abs(pcm[p]!));
    path+='M'+i+' '+(32-30*peak).toFixed(1)+'V'+(32+30*peak).toFixed(1);
  }
  return path;
}

export type SoundDrop = Extract<TrialDestination,{kind:'timeline'}> & { shotId:string; navigation:number; revision:number; instance:number };
export function useSoundDrag() {
  const stop = useRef<(() => void) | undefined>(undefined);
  useEffect(()=>()=>stop.current?.(),[]);
  return (open:(target:SoundDrop)=>void)=>({
    draggable:true,
    onDragStart(event:DragEvent<HTMLElement>) {
      const instance=editorProjectStore.getProjectInstanceId(), snapshot=editorProjectStore.getSnapshot();
      const shotId=shotStore.getCurrentShotId(), navigation=shotStore.getNavigationGeneration();
      if (!snapshot || !shotId || instance===null) {event.preventDefault();return;}
      const source=event.currentTarget, revision=snapshot.revision;
      stop.current=beginTrialDrag(event.dataTransfer,{projectId:snapshot.project.id,projectRevision:revision,
        projectInstanceId:instance,shotId},destination=>{
        if (!source.isConnected || !source.draggable || snapshot!==editorProjectStore.getSnapshot() ||
          destination.kind!=='timeline' || !destination.sound) return;
        open({...destination,shotId,navigation,revision,instance});
      },'sound');
    },
    onDragEnd:()=>stop.current?.(),
  });
}

export function EventSoundEditor({assetId,version,range,sourceMs,disabled=false,initial}:Pick<EventSound,'assetId'|'version'|'range'> & {
  sourceMs?:number; disabled?:boolean; initial?:SoundDrop;
}) {
  const snapshot=useSyncExternalStore(editorProjectStore.subscribePresentation,editorProjectStore.getSnapshot,editorProjectStore.getSnapshot);
  const shotId=useSyncExternalStore(shotStore.subscribe,shotStore.getCurrentShotId,shotStore.getCurrentShotId);
  const instance=editorProjectStore.getProjectInstanceId();
  const actions=useContext(GenesisScriptContext);
  const [start,setStart]=useState(range.startMs),[end,setEnd]=useState(range.endMs);
  const [hit,setHit]=useState(sourceMs);
  const [offset,setOffset]=useState(0);
  const [pcm,setPcm]=useState<Float32Array>();
  const [playing,setPlaying]=useState(false);
  const [heard,setHeard]=useState('');
  const drag=useSoundDrag();
  const [drop,setDrop]=useState(initial);
  const [target,setTarget]=useState(initial?.sound?.length===1?JSON.stringify(initial.sound[0]):'');
  const [pending,setPending]=useState(!!initial && (initial.sound?.length??0)<2);
  const [notice,setNotice]=useState('');
  const [busy,setBusy]=useState(false);
  const active=useRef(0);
  const asset=snapshot?.project.assets.find(a=>a.id===assetId);
  const shot=snapshot?.project.shots.find(s=>s.id===shotId);
  const permission=snapshot && asset?.kind==='audio' ? recordingPermission(snapshot.project,asset):'unknown';
  const valid=asset?.kind==='audio' && asset.sha256===version && permission!=='restricted';
  useEffect(()=>{
    const token=++active.current;
    setPcm(undefined);
    setPlaying(false);
    if (snapshot && valid) {
      void readRecording(snapshot,asset).then(samples=>{
        if (active.current===token) setPcm(samples);
      }).catch(()=>{if(active.current===token) setNotice('无法读取该版录音。');});
    }
    return ()=>{ active.current++; };
  },[asset,snapshot,instance,shotId,valid]);
  const audio=useMemo(()=>pcm && start>=0 && end>start && end*24<=pcm.length+12 ? {
    path:waveform(pcm,start,end), suggested:findAudioWindow(pcm.subarray(start*24,end*24),start,'impact')?.sourceMs,
  }:undefined,[pcm,start,end]);
  const live=()=>!drop || drop.navigation===shotStore.getNavigationGeneration() && drop.instance===instance &&
    drop.shotId===shotId && drop.revision===snapshot?.revision;
  const startTrial=useRef<(()=>void)|undefined>(undefined);
  useEffect(()=>{
    if (!pending || !audio || disabled || busy) return;
    setPending(false);startTrial.current?.();
  },[audio,pending,disabled,busy]);
  if (!actions || !snapshot || !shot || !asset) return null;
  if (!live()) return <small role="alert">镜头或工程已变化，请重新拖入录音。</small>;
  if (!valid) return <small role="alert">{permission==='restricted'?'此版录音已限制在本工程使用。':'当前版本已变，请重新查找。'}</small>;
  const key=JSON.stringify([assetId,version,start,end]);
  const events=effectDrivers(shot).filter(r=>r.driver.kind!=='audio');
  const event=events.find(r=>JSON.stringify(r.driver)===target);
  const selectedMs=hit??audio?.suggested;
  const point=event?.timeMs??drop?.timeMs??timelineUiStore.getSnapshot().currentTimeMs;
  const planned=selectedMs===undefined?undefined:point+offset-selectedMs+start;
  const block=busy||disabled;
  const run=async(apply:boolean)=>{
    if (!live() || block || selectedMs===undefined || (target&&!event)) return;
    const token=active.current;
    setBusy(true); setPlaying(false);setNotice('');
    try {
      const result=await stageEventSound(snapshot,shot.id,{assetId,version,sourceMs:selectedMs,range:{startMs:start,endMs:end},
        offsetMs:offset,target:event?.driver??{kind:'point',timeMs:point},mode:offset?'relative':'follow'},apply,actions.preview,
        ()=>token===active.current && live());
      if(result.applied) setDrop(undefined);
      setNotice(result.applied?'已放入音效':'');
    } catch(error) {setNotice(error instanceof Error?error.message:'试音失败。');}
    finally {setBusy(false);}
  };
  startTrial.current=()=>void run(false);
  return <section className="recording-editor" aria-label="事件响点">
    <div>
      <strong {...(!block && audio && drag(next=>{
        setDrop(next);setTarget(next.sound?.length===1?JSON.stringify(next.sound[0]):'');
        setPending((next.sound?.length??0)<2);setNotice('');
      }))} title="拖到音效轨、动作或时间尺试听">{asset.name}</strong>
      <small title={version}>{version.slice(0,8)} · {permission==='allowed'?'已准使用':'许可待核'}</small>
    </div>
    <div>
      <label>从 <input aria-label="原声起点毫秒" type="number" min="0" value={start} disabled={block}
        onChange={e=>{setPlaying(false);setStart(Number(e.target.value));setHit(undefined);}} /></label>
      <label>到 <input aria-label="原声终点毫秒" type="number" max={asset.durationMs} value={end} disabled={block}
        onChange={e=>{setPlaying(false);setEnd(Number(e.target.value));setHit(undefined);}} /> ms</label>
    </div>
    {audio && <button type="button" className="recording-wave" aria-label="在波形上标响点" title="点选响点" disabled={block}
      onClick={e=>{
        const box=e.currentTarget.getBoundingClientRect();
        setHit(Math.max(start,Math.min(end-1,Math.round(start+(e.clientX-box.left)/box.width*(end-start)))));
      }}>
      <svg viewBox="0 0 200 64" preserveAspectRatio="none"><path d={audio.path}/></svg>
      {selectedMs!==undefined && <i style={{left:((selectedMs-start)/(end-start)*100)+'%'}}/>}
    </button>}
    <div>
      <label>响点 <input type="number" min={start} max={end-1} value={selectedMs??''} aria-label="原声响点毫秒"
        onChange={e=>setHit(Number(e.target.value))} disabled={block} /></label>
      <Button variant="secondary" disabled={block||audio?.suggested===undefined} onClick={()=>setHit(undefined)}>自动</Button>
      <Button variant="secondary" disabled={block} onClick={()=>setHit(start)}>段首</Button>
    </div>
    <div>
      <select disabled={block} aria-label="画面事件" value={target} onChange={e=>setTarget(e.target.value)}>
        <option value="">{drop?'落点 · '+drop.timeMs+' ms':'播放头'}</option>
        {events.filter(row=>!drop?.sound || drop.sound.length<2 || drop.sound.some(driver=>JSON.stringify(driver)===JSON.stringify(row.driver))).map(row=><option key={JSON.stringify(row.driver)} value={JSON.stringify(row.driver)}>{row.label} · {row.timeMs} ms</option>)}
      </select>
      {drop&&<Button variant="secondary" disabled={block} onClick={()=>{setDrop(undefined);setTarget('');setPending(false);}}>取消落点</Button>}
      <label>错开 <input aria-label="错开毫秒" type="number" min={-60000} max={60000} value={offset} disabled={block}
        onChange={e=>setOffset(Number(e.target.value))}/> ms</label>
    </div>
    {planned!==undefined && <output>起播 {planned} · 响 {point+offset} · 收尾 {planned+end-start} ms</output>}
    {playing?<AssetAudioPreview key={key} projectRoot={snapshot.projectRoot} assetId={assetId} name={asset.name}
      sha256={version} startMs={start} endMs={end} onPlayed={()=>setHeard(key)} onClose={()=>setPlaying(false)} />
      :<div><Button variant="secondary" disabled={block||!audio} onClick={()=>setPlaying(true)}>听选段</Button>
        {heard===key && <small>选段已听完</small>}</div>}
    <div>
      <Button variant="secondary" disabled={block||!audio||selectedMs===undefined} onClick={()=>void run(false)}>原镜循环</Button>
      <Button disabled={block||!audio||selectedMs===undefined} onClick={()=>void run(true)}>采用音效</Button>
    </div>
    {notice&&<small role="status">{notice}</small>}
  </section>;
}
