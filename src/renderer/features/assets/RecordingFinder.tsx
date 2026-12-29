import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { readAuditionPcm, type SoundTrait } from '../../../shared/audio-recording-window';
import { recordingPermission } from '../../../domain/services/EventSoundService';
import { recordPartSourceEvidence } from '../../../domain/services/PartSourceEvidenceService';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { Button } from '../../ui';
import { EventSoundEditor, useSoundDrag, type SoundDrop } from './EventSoundEditor';
import { searchRecordings, readRecording, type RecordingReport, type Match } from './recordingSearch';
import type { MediaControls, MediaItem } from './ArsenalMedia';

type Access = Pick<MediaControls,'invoke'|'locked'>&{
  search:string; open(item:MediaItem):void;
  reference?:{version:string;relativePath:string;range:{startMs:number;endMs:number}};
};

const traits:Record<SoundTrait,string>={ any:'不限特征',impact:'撞击',sustained:'持续',bright:'清脆',low:'低沉' };
const permissions={ unknown:'许可待核',restricted:'受限',allowed:'已准使用',preview:'本地试听' };
export function RecordingFinder({library}:{library?:Access}) {
  const snapshot=useSyncExternalStore(editorProjectStore.subscribePresentation,editorProjectStore.getSnapshot,editorProjectStore.getSnapshot);
  const [scope,setScope]=useState<'project'|'selected'|'library'>(library?'selected':'project');
  const [only,setOnly]=useState('');
  const [purpose,setPurpose]=useState('');
  const [trait,setTrait]=useState<SoundTrait>('impact');
  const [reference,setReference]=useState(library?.reference?'library':'');
  const [start,setStart]=useState(0),[end,setEnd]=useState(2000);
  const [report,setReport]=useState<RecordingReport>();
  const [selected,setSelected]=useState<Match & { drop?:SoundDrop }>();
  const drag=useSoundDrag();
  const [busy,setBusy]=useState(false),[count,setCount]=useState(0);
  const [issue,setIssue]=useState('');
  const serial=useRef(0);
  const [permissionId,setPermissionId]=useState(''),[basis,setBasis]=useState('');
  const invalidate=()=>{serial.current++;setReport(undefined);setSelected(undefined);setIssue('');setBusy(false);};
  useEffect(()=>{invalidate();return ()=>{serial.current++;};},
    [snapshot?.project.id,snapshot?.project.partSourceEvidence,library?.search,library?.reference?.version,library?.reference?.range.startMs,
      library?.reference?.range.endMs,library?.invoke,scope,trait,reference,start,end,purpose,only]);
  const assets=snapshot?.project.assets.filter(a=>a.kind==='audio')??[];
  if(!snapshot||(!library&&!assets.length)) return null;
  const session=snapshot;
  const pinned=assets.find(a=>a.id===permissionId);
  const write=(decision:'restricted'|'allowed')=>{
    if(!pinned?.sha256||!basis.trim()||session!==editorProjectStore.getSnapshot()) return;
    try {
      editorProjectStore.editProject(project=>recordPartSourceEvidence(project,pinned.id,pinned.sha256!,{
        decision,use:'project-use',basis:basis.trim(),
      }),'记录录音许可');
      invalidate();setBasis('');
    } catch(error) {setIssue(error instanceof Error?error.message:'许可记录失败。');}
  };
  const find=async()=>{
    const token=++serial.current;
    const live=()=>serial.current===token&&editorProjectStore.getSnapshot()===session;
    setCount(0);setBusy(true);setIssue('');setReport(undefined);setSelected(undefined);
    try {
      const local=assets.find(row=>row.id===reference);
      const pin=reference==='library'?library?.reference:undefined;
      const sample=library && pin ? await library.invoke({kind:'media-preview',relativePath:pin.relativePath,
        sourceVersion:pin.version,verifyAudio:true,auditionRange:pin.range}):undefined;
      const pcm=pin && sample?.kind==='media-preview' && sample.audioSourceVersion===pin.version && sample.audioBase64 &&
        sample.previewRange?.startMs===pin.range.startMs && sample.previewRange.endMs===pin.range.endMs ?
        readAuditionPcm(Uint8Array.from(atob(sample.audioBase64),ch=>ch.charCodeAt(0))) : undefined;
      if (reference==='library' && !pcm) throw Error('参考录音已变化，请重选。');
      if (reference && reference!=='library' && !local?.sha256) throw Error('请重新指定参考录音。');
      const result=await searchRecordings(session,{trait,purpose,assetIds:only?[only]:undefined,
        ...(local?.sha256?{reference:{assetId:local.id,version:local.sha256,range:{startMs:start,endMs:end}}}:{})},
      {live,read:asset=>readRecording(session,asset),progress:setCount,
        library:library&&(scope!=='project'||pcm)?{invoke:library.invoke,onlyReference:scope==='project',search:scope==='library'?'':library.search,
          ...(pcm&&library.reference?{reference:{pcm,relativePath:library.reference.relativePath}}:{})}:undefined});
      if(live()) setReport(result);
    } catch(error) {if(token===serial.current) setIssue(error instanceof Error?error.message:'查找未完成。');}
    finally {if(token===serial.current)setBusy(false);}
  };
  const block=busy||library?.locked;
  return <details className="recording-finder" onToggle={e=>{if(e.target===e.currentTarget&&!e.currentTarget.open) invalidate();}}>
    <summary>{library?.reference?'用选段找声音':'查录音中段'}</summary>
    <div>
      <input type="search" placeholder="用途或名称" aria-label="录音用途" value={purpose} maxLength={260} disabled={block}
        onChange={e=>setPurpose(e.target.value)}/>
      <select value={trait} aria-label="声音特征" onChange={e=>setTrait(e.target.value as SoundTrait)} disabled={block}>
        {Object.entries(traits).map(([value,label])=><option key={value} value={value}>{label}</option>)}
      </select>
      {library&&<select aria-label="查找范围" value={scope} disabled={block} onChange={e=>setScope(e.target.value as typeof scope)}>
        <option value="project">工程</option><option value="selected">工程和当前筛选</option>
        <option value="library">扩至当前授权库</option>
      </select>}
      {!!assets.length&&<select value={only} aria-label="指定工程录音" disabled={block} onChange={e=>setOnly(e.target.value)}>
        <option value="">全部工程录音</option>
        {assets.map(row=><option key={row.id} value={row.id}>{row.name}</option>)}
      </select>}
      <select value={reference} aria-label="参考录音" disabled={block} onChange={e=>setReference(e.target.value)}>
        <option value="">不用参考</option>
        {library?.reference&&<option value="library">当前试听选段</option>}
        {assets.map(row=><option key={row.id} value={row.id}>{row.name}</option>)}
      </select>
      {reference&&reference!=='library'&&<>
        <input type="number" aria-label="参考起点毫秒" min={0} value={start} disabled={block} onChange={e=>setStart(Number(e.target.value))}/>
        <input type="number" aria-label="参考终点毫秒" min={0} value={end} disabled={block} onChange={e=>setEnd(Number(e.target.value))}/>
      </>}
      <Button disabled={library?.locked} onClick={()=>busy?invalidate():void find()}>{busy?'停止查找 · '+count:'查找选段'}</Button>
    </div>
    {report&&<>
      <details>
        <summary>候选 {report.matches.length} · 核过 {report.checked.length} {report.complete?'':'· 有未查项'}</summary>
        {report.checked.map(row=><small key={JSON.stringify(row.source)} title={row.version}>
          {row.name} · {row.version?.slice(-8)} · {permissions[row.permission]} · {row.checkedMs}/{row.durationMs??'?'} ms {row.reason}
        </small>)}
        {!!report.skipped&&<small>另有 {report.skipped} 项目录记录未能读取</small>}
      </details>
      {report.matches.map(hit=><Button key={JSON.stringify(hit.source)} variant="secondary" disabled={block}
        {...(hit.source.kind==='project' && !block && drag(drop=>setSelected({...hit,drop})))}
        title={'响度 '+hit.rms.toFixed(3)+' · 过零率 '+hit.crossingRate.toFixed(3)}
        onClick={()=>{ if(hit.source.kind==='library'&&library) library.open({kind:'audio',relativePath:hit.source.relativePath,
          sourceVersion:hit.version.split(':sha256:')[0]!,audioMatch:{sourceVersion:hit.version,range:hit.range}});
          else setSelected(hit); }}>
        {hit.source.kind==='project'?'工程':'库'} · {hit.name} · {hit.range.startMs/1000}–{hit.range.endMs/1000} s
      </Button>)}
    </>}
    {selected?.source.kind==='project'&&<EventSoundEditor key={JSON.stringify(selected)} assetId={selected.source.assetId}
      version={selected.version} range={selected.range} sourceMs={selected.sourceMs} disabled={block} initial={selected.drop}/>}
    {!!assets.length&&!library&&<details>
      <summary>核对工程使用许可</summary>
      <select aria-label="核对录音版本" value={permissionId} disabled={busy}
        onChange={e=>{setPermissionId(e.target.value);setBasis('');}}>
        <option value="">选录音</option>
        {assets.map(row=><option key={row.id} value={row.id}>{row.name} · {row.sha256?.slice(0,8)}</option>)}
      </select>
      {pinned&&<>
        <small>{permissions[recordingPermission(session.project,pinned)]}</small>
        <input aria-label="许可依据" value={basis} maxLength={1000} onChange={e=>setBasis(e.target.value)}/>
        <Button disabled={busy||!basis.trim()} variant="secondary" onClick={()=>write('restricted')}>记录受限</Button>
        <Button disabled={busy||!basis.trim()} variant="secondary" onClick={()=>write('allowed')}>记录允许</Button>
      </>}
    </details>}
    {issue&&<small role="alert">{issue}</small>}
  </details>;
}
